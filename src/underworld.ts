import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE UNDERWORLD (design: omerta-underworld-design.md). Four NAMED fixtures, one per loop —
import { GameError, npcTier, bumpStanding, bestNpc } from './game.ts';
import { maxEnergyOf } from './estate.ts';
import { isBleedingOut } from './social/shared.ts';
import { UNDERWORLD, npcOf, GUNS, dayOf, weekOf, leadTaskOf, taskLabelOf, levelOf, nerveCapOf, ladderFx , jailed, hospitalized, safeHoused, witproActive, usd } from './rules.ts';

export async function underworldBoard(ch: CharacterRecord, client: Queryable, h: DomainValue) {
  const best = bestNpc(h);
  const lead = best ? {
    npc: best, npcName: npcOf(best)?.name || best,
    task: leadTaskOf(dayOf(), best), taskLabel: taskLabelOf(leadTaskOf(dayOf(), best)),
    bonus: UNDERWORLD.STEP2.LEAD_BONUS,
    done: !!(await client.query('SELECT 1 FROM npc_leads WHERE character_id=$1 AND day=$2', [ch.id, dayOf()])).rowCount,
  } : null;
  const whispers = npcTier(h, 'madame') >= 3
    ? { asking: Number((await client.query('SELECT COUNT(*) n FROM searches WHERE target=$1', [ch.id])).rows[0].n) }
    : undefined;
  const favorTaken = !!(await client.query('SELECT 1 FROM npc_favors WHERE character_id=$1 AND week=$2', [ch.id, weekOf()])).rowCount;
  const er = (await client.query('SELECT * FROM npc_errands WHERE character_id=$1', [ch.id])).rows[0];
  const errand = er ? {
    npc: er.npc_id, npcName: npcOf(er.npc_id)?.name || er.npc_id,
    step: Number(er.step), of: UNDERWORLD.STEP5.CHAIN_STEPS,
    task: leadTaskOf(dayOf(), er.npc_id), taskLabel: taskLabelOf(leadTaskOf(dayOf(), er.npc_id)),
    doneToday: Number(er.last_day ?? -1) === dayOf(),
  } : null;
  return {
    errand,
    thresholds: UNDERWORLD.THRESHOLDS,
    gift: { cost: UNDERWORLD.GIFT_COST, standing: UNDERWORLD.GIFT_STANDING, cap: UNDERWORLD.GIFT_CAP },
    decay: { graceDays: UNDERWORLD.STEP2.DECAY_GRACE_DAYS, perDay: UNDERWORLD.STEP2.DECAY_PER_DAY, floor: UNDERWORLD.STEP2.DECAY_FLOOR },
    penance: UNDERWORLD.STEP4.PENANCE_COST,
    favor: { taken: favorTaken },
    lead, ...(whispers ? { whispers } : {}),
    npcs: UNDERWORLD.NPCS.map((n: DomainValue) => ({
      id: n.id, name: n.name, earn: n.earn, perks: n.perks,
      standing: Number(h.owned.npc[n.id] || 0), tier: npcTier(h, n.id),
      grudge: Number(h.owned.grudges?.[n.id] || 0),
    })),
  };
}

export async function giftNpc(ch: CharacterRecord, npcId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const n = npcOf(npcId);
  if (!n) throw new GameError('bad_npc', 'Nobody by that name works this town.');
  if (jailed(ch)) throw new GameError('jailed', 'No social calls from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before making social calls.");
  if (safeHoused(ch)) throw new GameError('safe', "No social calls while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No social calls under witness protection.');
  const cur = Number(h.owned.npc[npcId] || 0);
  if (cur >= UNDERWORLD.GIFT_CAP)
    throw new GameError('earned', `${n.name} doesn't want your money — the rest is earned.`);
  if (Number(ch.cash) < UNDERWORLD.GIFT_COST) throw new GameError('cash', `A proper gift runs ${usd(UNDERWORLD.GIFT_COST)}.`);
  ch.cash = Number(ch.cash) - UNDERWORLD.GIFT_COST;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -UNDERWORLD.GIFT_COST, reason: 'underworld:gift' });
  const pts = Math.min(UNDERWORLD.GIFT_CAP, cur + UNDERWORLD.GIFT_STANDING) - cur;
  await bumpStanding(client, h, ch, npcId, pts, { business: false });
  await h.track(client, ch.account_id, 'underworld_gift', { npc: npcId });
  return { ok: true, npc: npcId, npcName: n.name, cost: UNDERWORLD.GIFT_COST,
    standing: Number(h.owned.npc[npcId]), tier: npcTier(h, npcId) };
}

export async function discharge(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (await isBleedingOut(client, ch.id)) {
    throw new GameError('bleeding', "You're bleeding out — wait for a rescue or the end.");
  }
  if (jailed(ch)) throw new GameError('jailed', 'The Doc makes no house calls to lockup.');
  const tier = npcTier(h, 'doc');
  if (tier < 2) throw new GameError('standing', 'Doc Moretti signs early papers for friends, not customers.');
  const now = Date.now();
  const until = ch.hosp_until ? new Date(ch.hosp_until).getTime() : 0;
  if (until <= now) throw new GameError('healthy', "You're not in a hospital bed.");
  const remainingMs = until - now;
  const cost = Math.ceil(remainingMs / 60000) * UNDERWORLD.DISCHARGE_PER_MIN;
  if (Number(ch.cash) < cost) throw new GameError('cash', `Doc's discretion runs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  ch.hosp_until = tier >= 3 ? new Date(now) : new Date(now + Math.floor(remainingMs / 2));
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'underworld:discharge' });
  await bumpStanding(client, h, ch, 'doc', 2, { action: 'discharge' });
  await h.track(client, ch.account_id, 'underworld_discharge', { cost, full: tier >= 3 });
  return { ok: true, cost, full: tier >= 3,
    hospSeconds: Math.max(0, Math.ceil((new Date(ch.hosp_until).getTime() - now) / 1000)) };
}

export async function sellGunBack(ch: CharacterRecord, gunId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (npcTier(h, 'armorer') < 3) throw new GameError('standing', 'Bella only buys from family.');
  const g = GUNS.find((x: DomainValue) => x.id === gunId);
  if (!g || !h.owned.guns.includes(gunId)) throw new GameError('none', "You don't own that piece.");
  if (jailed(ch)) throw new GameError('jailed', 'No deals from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — no deals from a hospital bed.");
  if (safeHoused(ch)) throw new GameError('safe', "No selling pieces while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No arms deals under witness protection.');
  const hl = (await client.query(
    'SELECT heirloom_gun FROM dynasty_heirlooms WHERE account_id=$1',
    [ch.account_id],
  )).rows[0];
  if (hl?.heirloom_gun && String(hl.heirloom_gun) === String(gunId)) {
    throw new GameError('heirloom', 'That piece is sealed in your Dynasty Heirloom Vault — unseal it before selling.');
  }
  const price = Math.floor(g.cash * UNDERWORLD.GUN_BUYBACK);
  await client.query('DELETE FROM character_guns WHERE character_id=$1 AND gun_id=$2', [ch.id, gunId]);
  h.owned.guns = h.owned.guns.filter((x: DomainValue) => x !== gunId);
  if (ch.gun === gunId) ch.gun = h.owned.guns[0] || null; // she takes it off your hip
  ch.cash = Number(ch.cash) + price;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: price, reason: 'underworld:gunsale' });
  await bumpStanding(client, h, ch, 'armorer', 1, { action: 'sale' });
  await h.track(client, ch.account_id, 'underworld_gunsale', { gun: gunId, price });
  return { ok: true, sold: gunId, price, carrying: ch.gun };
}

export async function payPenance(ch: CharacterRecord, npcId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const n = npcOf(npcId);
  if (!n) throw new GameError('bad_npc', 'Nobody by that name works this town.');
  if (jailed(ch)) throw new GameError('jailed', 'No making amends from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before making amends.");
  if (safeHoused(ch)) throw new GameError('safe', "No making amends while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No making amends under witness protection.');
  const count = Number(h.owned.grudges?.[npcId] || 0);
  if (!(count > 0)) throw new GameError('clean', `${n.name} holds nothing against you.`);
  const cost = UNDERWORLD.STEP4.PENANCE_COST;
  if (Number(ch.cash) < cost) throw new GameError('cash', `Squaring it with ${n.name} runs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'underworld:penance' });
  await client.query('UPDATE npc_grudges SET count=$3, since=now() WHERE character_id=$1 AND npc_id=$2', [ch.id, npcId, count - 1]);
  if (count - 1 > 0) h.owned.grudges[npcId] = count - 1; else delete h.owned.grudges[npcId];
  await h.track(client, ch.account_id, 'underworld_penance', { npc: npcId, remaining: count - 1 });
  return { ok: true, npc: npcId, npcName: n.name, cost, remaining: count - 1, squared: count - 1 === 0 };
}

export async function claimFavor(ch: CharacterRecord, npcId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const n = npcOf(npcId);
  if (!n) throw new GameError('bad_npc', 'Nobody by that name works this town.');
  if (jailed(ch)) throw new GameError('jailed', 'Nobody owes a man in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before calling in favors.");
  if (safeHoused(ch)) throw new GameError('safe', "You're off the street — nobody delivers favors to a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (npcId === 'fixer') throw new GameError('debts', 'Vinnie deals in debts, not gifts.');
  if (npcTier(h, npcId) < 3) throw new GameError('standing', `${n.name} does favors for the inner circle.`);
  const week = weekOf();
  const taken = (await client.query('SELECT 1 FROM npc_favors WHERE character_id=$1 AND week=$2', [ch.id, week])).rows[0];
  if (taken) throw new GameError('taken', 'One favor a week — nobody likes a moocher.');
  const lvl = levelOf(Number(ch.respect));
  let favor: DomainValue;
  if (npcId === 'doc') {                       // a quiet patch-up, no questions
    ch.health = 100;
    favor = { health: 100 };
  } else if (npcId === 'armorer') {            // her boys fix your worst iron overnight
    const worst = h.owned.cars.filter((c: DomainValue) => !c.listed && !c.pledged).sort((a: DomainValue, b: DomainValue) => Number(b.dmg) - Number(a.dmg))[0];
    if (!worst || !(Number(worst.dmg) > 0)) throw new GameError('nothing', 'Nothing in the garage needs her boys.');
    await client.query('UPDATE cars SET dmg=0 WHERE id=$1', [worst.id]);
    worst.dmg = 0;
    favor = { repaired: worst.id };
  } else if (npcId === 'harbor') {             // dock hands load for you today
    const energyMax = maxEnergyOf(ch, h.acct, h.owned);
    ch.energy = Math.max(Number(ch.energy || 0), energyMax);
    favor = { energy: Math.floor(Number(ch.energy)) };
  } else if (npcId === 'cornerman') {          // the corner patches up your whole stable overnight
    const hurtFighters = Number((await client.query("SELECT COUNT(*) n FROM fighters WHERE character_id=$1 AND injured_until > now()", [ch.id])).rows[0].n);
    const hurtRacers = Number((await client.query("SELECT COUNT(*) n FROM racers WHERE character_id=$1 AND injured_until > now()", [ch.id])).rows[0].n);
    if (hurtFighters === 0 && hurtRacers === 0) throw new GameError('nothing', 'None of your fighters are laid up.'); // never burns the week (the armorer precedent)
    await client.query('UPDATE fighters SET injured_until=NULL WHERE character_id=$1', [ch.id]);
    await client.query('UPDATE racers SET injured_until=NULL WHERE character_id=$1', [ch.id]);
    favor = { healedFighters: hurtFighters, ...(hurtRacers > 0 ? { healedRacers: hurtRacers } : {}) };
  } else {                                     // madame: a night off the clock
    const nerveMax = nerveCapOf(lvl, h.owned?.disciplines, ladderFx(h.acct, 'nerve')) + (h.owned?.curator100?.has?.('crimes') ? 2 : 0);
    ch.nerve = Math.max(Number(ch.nerve || 0), nerveMax);
    favor = { nerve: Math.floor(Number(ch.nerve)) };
  }
  await client.query('INSERT INTO npc_favors (character_id, week, npc_id) VALUES ($1,$2,$3)', [ch.id, week, npcId]);
  await h.track(client, ch.account_id, 'underworld_favor', { npc: npcId, ...favor });
  return { ok: true, op: 'favor', npc: npcId, npcName: n.name, ...favor };
}

export async function startErrand(ch: CharacterRecord, npcId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const n = npcOf(npcId);
  if (!n) throw new GameError('bad_npc', 'Nobody by that name works this town.');
  if (jailed(ch)) throw new GameError('jailed', 'No running errands from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before taking errands.");
  if (safeHoused(ch)) throw new GameError('safe', "No starting errands while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No starting errands under witness protection.');
  if (npcTier(h, npcId) < 1) throw new GameError('stranger', `${n.name} doesn't hand work to strangers.`);
  const existing = (await client.query('SELECT npc_id, step FROM npc_errands WHERE character_id=$1', [ch.id])).rows[0];
  const day = dayOf();
  if (existing) await client.query('UPDATE npc_errands SET npc_id=$2, step=0, started_day=$3, last_day=NULL WHERE character_id=$1', [ch.id, npcId, day]);
  else await client.query('INSERT INTO npc_errands (character_id, npc_id, step, started_day) VALUES ($1,$2,0,$3)', [ch.id, npcId, day]);
  await h.track(client, ch.account_id, 'underworld_errand', { npc: npcId, replaced: existing?.npc_id });
  const task = leadTaskOf(day, npcId);
  return { ok: true, npc: npcId, npcName: n.name, steps: UNDERWORLD.STEP5.CHAIN_STEPS, bonus: UNDERWORLD.STEP5.CHAIN_BONUS,
    task, taskLabel: taskLabelOf(task),
    ...(existing ? { replaced: existing.npc_id, replacedName: npcOf(existing.npc_id)?.name || existing.npc_id } : {}) };
}
