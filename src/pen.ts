import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike } from './types.ts';
// THE PEN — the prison meta-game (design omerta-the-pen-design.md). Turns `jail_until` dead time
import crypto from 'node:crypto';
import { GameError, bus, bumpMastery, effectiveStat, loadOwned, accrueAndLedger, persistCharacter, persistKitchen, persistAccountFields } from './game.ts';
import { PEN, CRIME_FAVOR, penContrabandOf, penFactionOf, jailSecondsLeft, penSafe, inHole, levelOf, witproActive, safeHoused, retainerActive,
         yardEventOf, yardEventById, dayOf, yardCharacterOf, MASTERY, disciplineLvlOf, usd , coolLeft, coolWait } from './rules.ts';
import { consumeMaterial, grantMaterial } from './items.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { trainDiscipline, addXp } from './regimen.ts';
import { runEstate, claimBounty, npcHit } from './social.ts';
import { isWanted, rookieShielded } from './social/shared.ts';
import { bumpHonor } from './honor.ts';
import { HONOR , MAX_REVIVES_PER_SEASON, jailed, hospitalized } from './rules.ts';
import { accountDailyClaims, takeAccountDailyClaim } from './accountdaily.ts';
import { pactActive } from './diplomacy.ts';

const uid = () => crypto.randomUUID();
const rand = (a: DomainValue, b: DomainValue) => a + Math.floor(Math.random() * (b - a + 1));
const SMUGGLE_CUTKIT_MAX = 2;
const SMUGGLE_CD_MS = 10 * 60 * 1000;

function parseStrictInt(raw: unknown, code: string, msg: string): number {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw)) return raw;
    throw new GameError(code, msg);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  throw new GameError(code, msg);
}
const insideOnly = (ch: CharacterRecord) => {
  if (!jailed(ch)) throw new GameError('free', "You're on the outside — the Pen is closed to you.");
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no yard, no commissary, no calls.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're on the infirmary cot — recover first.");
};
const activeYardEvent = (day = dayOf()) => process.env.PEN_YARD_EVENT ? yardEventById(process.env.PEN_YARD_EVENT) : yardEventOf(day);

async function contrabandOf(client: PoolClientLike, chId: DomainValue) {
  const rows = (await client.query('SELECT item, qty FROM pen_contraband WHERE character_id=$1 AND qty>0', [chId])).rows;
  return Object.fromEntries(rows.map((r: DomainValue) => [r.item, Number(r.qty)]));
}
async function setContraband(client: PoolClientLike, chId: DomainValue, item: DomainValue, qty: DomainValue) {
  if (qty <= 0) { await client.query('DELETE FROM pen_contraband WHERE character_id=$1 AND item=$2', [chId, item]); return; }
  const upd = await client.query('UPDATE pen_contraband SET qty=$3 WHERE character_id=$1 AND item=$2', [chId, item, qty]);
  if (!upd.rowCount) await client.query('INSERT INTO pen_contraband (character_id, item, qty) VALUES ($1,$2,$3)', [chId, item, qty]);
}

export async function joinFaction(ch: CharacterRecord, factionId: DomainValue, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch);
  const f = penFactionOf(factionId);
  if (!f) throw new GameError('bad_faction', 'No such crew runs this yard.');
  if (ch.pen_faction === f.id) throw new GameError('already', `You already run with ${f.name}.`);
  await client.query('UPDATE characters SET pen_faction=$2 WHERE id=$1', [ch.id, f.id]);
  ch.pen_faction = f.id;
  await h.track(client, ch.account_id, 'pen_faction_join', { faction: f.id });
  return { ok: true, faction: f.id, name: f.name };
}
export async function leaveFaction(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch);
  if (!ch.pen_faction) throw new GameError('none', "You don't run with anybody.");
  const was = ch.pen_faction;
  await client.query('UPDATE characters SET pen_faction=NULL WHERE id=$1', [ch.id]);
  ch.pen_faction = null;
  return { ok: true, left: was };
}
async function factionCover(client: PoolClientLike, target: DomainValue) {
  if (!target.pen_faction) return { cover: 0, mates: 0, shotCaller: false };
  const mates = (await client.query(
    'SELECT season_kills FROM characters WHERE alive AND jail_until > now() AND pen_faction=$1 AND id <> $2',
    [target.pen_faction, target.id])).rows;
  let cover = Math.min(PEN.FACTION_COVER_CAP, mates.length * PEN.FACTION_COVER);
  const vsk = Number(target.season_kills || 0);
  const shotCaller = mates.length > 0 && mates.every((m: DomainValue) => vsk >= Number(m.season_kills || 0));
  if (shotCaller) cover += PEN.SHOTCALLER_COVER;
  return { cover, mates: mates.length, shotCaller };
}

export async function penBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const day = dayOf();
  const held = await contrabandOf(client, ch.id);
  const accountTalked = (await accountDailyClaims(client, ch.account_id, day, 'pen')).has('talk');
  const roster = (await client.query(
    `SELECT c.id, c.name, c.respect, c.pen_faction, c.pen_safe_until, c.hole_until, gm.gang_id FROM characters c
       LEFT JOIN gang_members gm ON gm.character_id = c.id
      WHERE c.alive AND c.jail_until > now() AND c.id <> $1
      ORDER BY c.jail_until ASC LIMIT 30`, [ch.id])).rows
    .map((r: DomainValue) => ({ id: r.id, name: r.name, level: levelOf(Number(r.respect)), gang: r.gang_id || null,
      faction: r.pen_faction ? (penFactionOf(r.pen_faction)?.name || r.pen_faction) : null,
      protected: !!(r.pen_safe_until && new Date(r.pen_safe_until) > new Date()),
      inHole: !!(r.hole_until && new Date(r.hole_until) > new Date()),
      crew: !!(ch.pen_faction && r.pen_faction === ch.pen_faction) }));
  const ev = activeYardEvent(day);
  const myCover = jailed(ch) ? await factionCover(client, ch) : { cover: 0, mates: 0, shotCaller: false };
  return {
    inside: !!jailed(ch),
    sentenceSeconds: jailSecondsLeft(ch),
    protectedSeconds: penSafe(ch) ? Math.max(0, Math.ceil((new Date(ch.pen_safe_until).getTime() - Date.now()) / 1000)) : 0,
    holeSeconds: inHole(ch) ? Math.max(0, Math.ceil((new Date(ch.hole_until).getTime() - Date.now()) / 1000)) : 0,
    contraband: held,
    armed: (held.shiv || 0) > 0,
    commissary: PEN.CONTRABAND.map((c: DomainValue) => ({ id: c.id, name: c.name, cost: c.cost, desc: c.desc })),
    protectionCost: protectionCostOf(ch, ev.protMult || 1), bribePerSecond: Math.round(PEN.BRIBE_PER_S * (ev.bribeMult || 1)),
    shankCooldownSeconds: ch.shank_at && new Date(ch.shank_at) > new Date()
      ? Math.ceil((new Date(ch.shank_at).getTime() - Date.now()) / 1000) : 0,
    incident: { id: ev.id, name: ev.name, desc: ev.desc },
    factions: PEN.FACTIONS.map((f: DomainValue) => ({ id: f.id, name: f.name })),
    faction: ch.pen_faction ? { id: ch.pen_faction, name: penFactionOf(ch.pen_faction)?.name || ch.pen_faction,
      mates: myCover.mates, cover: Math.round(myCover.cover * 100), shotCaller: myCover.shotCaller } : null,
    breakout: { cost: penContrabandOf('cutkit')?.cost || 0, ready: (held.cutkit || 0) > 0,
      blocked: !!ev.shankBlock, fugitiveHours: Math.round(PEN.FUGITIVE_MS / 3600000) },
    yardLife: {
      character: (() => { const c = yardCharacterOf(day); return { name: c.name, line: c.line, effect: c.effect }; })(),
      talked: accountTalked
        || !!(await client.query('SELECT 1 FROM pen_talks WHERE character_id=$1 AND day=$2', [ch.id, day])).rows[0],
      workoutDisciplines: PEN.YARD_DISCIPLINES,
      cardsEnergy: PEN.CARDS_ENERGY,
    },
    yard: roster,
  };
}

export async function workYard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch);
  if (Number(ch.energy) < PEN.WORK_ENERGY) throw new GameError('energy', `Yard duty takes ${PEN.WORK_ENERGY} energy.`);
  ch.energy = Number(ch.energy) - PEN.WORK_ENERGY;
  const pay = rand(PEN.WORK_PAY[0], PEN.WORK_PAY[1]);
  ch.cash = Number(ch.cash) + pay;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: pay, reason: 'pen:work' });
  const cutMs = PEN.WORK_CUT_S * 1000;
  const left = new Date(ch.jail_until).getTime() - Date.now();
  ch.jail_until = new Date(Date.now() + Math.max(0, left - cutMs));
  if (!jailed(ch)) await detachFreedInmateFromBreaks(client, ch.id);
  const cutSeconds = Math.min(PEN.WORK_CUT_S, Math.max(0, Math.round(left / 1000)));
  return { ok: true, pay, cutSeconds, sentenceSeconds: jailSecondsLeft(ch) };
}

// ── STEP SIX — THE YARD LIVES (founder: jail was Work-or-nothing) ── three in-sentence
export async function yardWorkout(ch: CharacterRecord, disciplineId: DomainValue, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch);
  if (!PEN.YARD_DISCIPLINES.includes(disciplineId))
    throw new GameError('bad_discipline', 'The iron pile builds the BODY — stamina, conditioning or composure.');
  const r = await trainDiscipline(ch, disciplineId, client, h, { fromYard: true });
  return { ...r, yard: true };
}

export async function yardCards(
  ch: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  opts?: { risk?: string; stake?: string },
) {
  insideOnly(ch);
  const rawRisk = opts?.risk ?? opts?.stake;
  const risk = rawRisk === undefined || rawRisk === null || rawRisk === '' ? 'safe' : String(rawRisk).trim().toLowerCase();
  if (risk !== 'safe' && risk !== 'high_stakes') {
    throw new GameError('bad_risk', "Choose 'safe' or 'high_stakes' at the blanket.");
  }
  const trackName = MASTERY.TRACKS.find((t: { id: string; name: string }) => t.id === 'gambling')?.name || 'gambling';
  if (risk === 'safe') {
    if (Number(ch.energy) < PEN.CARDS_ENERGY) throw new GameError('energy', `A seat at the blanket takes ${PEN.CARDS_ENERGY} energy.`);
    ch.energy = Number(ch.energy) - PEN.CARDS_ENERGY;
    await bumpMastery(client, h, ch, 'gambling', 'cards');
    return { ok: true, cards: true, risk: 'safe', track: 'gambling', trackName, xp: MASTERY.XP.cards };
  }
  const upfrontEnergy = PEN.CARDS_ENERGY * 2;
  if (Number(ch.energy) < upfrontEnergy) throw new GameError('energy', `High-stakes cards take ${upfrontEnergy} energy up front.`);
  ch.energy = Number(ch.energy) - upfrontEnergy;
  const cunning = effectiveStat(ch, 'cunning', h?.owned, { pvpScale: 1 });
  const winP = process.env.PEN_CARDS_WIN_P != null
    ? Number(process.env.PEN_CARDS_WIN_P)
    : Math.max(0.25, Math.min(0.65, 0.38 + Math.min(0.20, cunning * 0.0015)));
  const roll = Math.random();
  const won = roll < winP;
  await h.rngLog(client, ch.id, 'pen:cards:high_stakes', roll, won ? 'won_pot' : 'busted');
  if (won) {
    await bumpMastery(client, h, ch, 'gambling', 'cards');
    await bumpMastery(client, h, ch, 'gambling', 'cards');
    const prizeItem = Math.random() < 0.30 ? 'cutkit' : 'shiv';
    const held = await contrabandOf(client, ch.id);
    await setContraband(client, ch.id, prizeItem, (held[prizeItem] || 0) + 1);
    return {
      ok: true,
      cards: true,
      risk: 'high_stakes',
      won: true,
      track: 'gambling',
      trackName,
      xp: MASTERY.XP.cards * 2,
      energySpent: upfrontEnergy,
      contrabandWon: prizeItem,
      contrabandName: penContrabandOf(prizeItem)?.name || prizeItem,
    };
  }
  const extraLost = Math.min(Number(ch.energy), PEN.CARDS_ENERGY);
  ch.energy = Math.max(0, Number(ch.energy) - extraLost);
  await bumpMastery(client, h, ch, 'gambling', 'cards');
  return {
    ok: true,
    cards: true,
    risk: 'high_stakes',
    won: false,
    busted: true,
    track: 'gambling',
    trackName,
    xp: MASTERY.XP.cards,
    energySpent: upfrontEnergy + extraLost,
    extraEnergyLost: extraLost,
  };
}

export async function yardTalk(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch);
  const day = dayOf();
  const taken = await client.query('INSERT INTO pen_talks (character_id, day) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ch.id, day]);
  if (!taken.rowCount) throw new GameError('talked', 'You already had that conversation today.');
  if (!await takeAccountDailyClaim(client, ch.account_id, day, 'pen', 'talk'))
    throw new GameError('talked', 'Your bloodline already had that conversation today.');
  const c = yardCharacterOf(day);
  const out = { ok: true, npc: c.name, line: c.line, effect: c.effect };
  if (c.effect === 'wisdom') {
    const total = await addXp(client, ch.id, 'composure', PEN.TALK_WISDOM_XP);
    if (h?.owned?.disciplines) h.owned.disciplines.composure = total;
    Object.assign(out, { xp: PEN.TALK_WISDOM_XP, discipline: 'composure', total, level: disciplineLvlOf(total) });
  } else if (c.effect === 'shortcut') {
    const left = new Date(ch.jail_until).getTime() - Date.now();
    ch.jail_until = new Date(Date.now() + Math.max(0, left - PEN.TALK_CUT_S * 1000));
    if (!jailed(ch)) await detachFreedInmateFromBreaks(client, ch.id);
    Object.assign(out, { cutSeconds: Math.min(PEN.TALK_CUT_S, Math.max(0, Math.round(left / 1000))),
      sentenceSeconds: jailSecondsLeft(ch) });
  } else {
    await bumpMastery(client, h, ch, c.track, 'yardtale');
    Object.assign(out, { track: c.track, trackName: MASTERY.TRACKS.find((t: DomainValue) => t.id === c.track)?.name || c.track, xp: MASTERY.XP.yardtale });
  }
  // Outside-city bridge: daily yard talk slips a street favor lead (or salvage parts if favors are capped).
  let outsideLead: Record<string, unknown> | null = null;
  await client.query('SAVEPOINT yard_talk_lead');
  try {
    const curFavor = Number((await client.query(
      'SELECT favor_jobs_left FROM character_tactical_state WHERE actor_id=$1',
      [String(ch.id)],
    )).rows[0]?.favor_jobs_left || 0);
    if (curFavor < 3) {
      await client.query(
        `INSERT INTO character_tactical_state (actor_id, favor_jobs_left, favor_bonus, favor_max_lvl)
         VALUES ($1, 1, $2, NULL)
         ON CONFLICT (actor_id) DO UPDATE
           SET favor_jobs_left = LEAST(3, COALESCE(character_tactical_state.favor_jobs_left, 0) + 1),
               favor_bonus = GREATEST(COALESCE(character_tactical_state.favor_bonus, 0), $2)`,
        [String(ch.id), CRIME_FAVOR.BONUS],
      );
      if (h?.owned?.tactical) {
        h.owned.tactical.favorJobsLeft = Math.min(3, curFavor + 1);
        h.owned.tactical.favorBonus = Math.max(Number(h.owned.tactical.favorBonus || 0), CRIME_FAVOR.BONUS);
      }
      outsideLead = { kind: 'tactical_favor', bonusPct: Math.round(CRIME_FAVOR.BONUS * 100), note: 'Word from the yard sets up an easier job once you hit the streets.' };
    } else if (ch.account_id) {
      await grantMaterial(client, { scope: 'account', id: String(ch.account_id) }, 'mat:salvage_parts', 1);
      outsideLead = { kind: 'material', templateId: 'mat:salvage_parts', title: 'Salvage Parts', qty: 1, note: 'Smuggled workshop scrap stashed for your release.' };
    }
    await client.query('RELEASE SAVEPOINT yard_talk_lead');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT yard_talk_lead').catch(() => {});
    await client.query('RELEASE SAVEPOINT yard_talk_lead').catch(() => {});
    /* non-blocking outside lead */
  }
  return { ...out, ...(outsideLead ? { outsideLead } : {}) };
}

export async function smuggleCutkit(ch: CharacterRecord, inmate: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no running drops from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'You have to be on the outside to smuggle tools in.');
  if (hospitalized(ch)) throw new GameError('hosp', "Finish recovering before running a prison drop.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before dropping contraband at the gate.');
  if (witproActive(ch)) throw new GameError('witpro', 'No smuggling drops under marshal protection.');
  const ev = activeYardEvent();
  if (ev.commissaryClosed) throw new GameError('toss', "Guards are tearing the block apart — no contraband gets past the gate today.");
  if (ev.shankBlock) throw new GameError('lockdown', "Lockdown — every gate is sealed tight. No smuggling drops today.");
  if (!jailed(inmate)) throw new GameError('free', `${inmate.name} is already on the outside.`);
  if (inHole(inmate)) throw new GameError('hole', `${inmate.name} is in the hole — no drops reach solitary.`);
  if (hospitalized(inmate)) throw new GameError('hosp', `${inmate.name} is in the infirmary — no smuggling drops reach the hospital wing.`);
  if (witproActive(inmate)) throw new GameError('witpro', `${inmate.name} is in protective custody — no drops reach marshal lockup.`);
  if (!h.owned?.gangId || h.victimOwned?.gangId !== h.owned.gangId) {
    throw new GameError('family', 'Only made members of the same family can smuggle a breakout kit inside.');
  }
  const held = await contrabandOf(client, inmate.id);
  if ((held.cutkit || 0) >= SMUGGLE_CUTKIT_MAX) {
    throw new GameError('max_cutkit', `${inmate.name} already has ${SMUGGLE_CUTKIT_MAX} breakout kits stashed — another drop would tip off the guards.`);
  }
  const nowMs = Date.now();
  const smuggleKey = `pen_smuggle_cd:${inmate.id}`;
  const prevRow = (await client.query('SELECT props FROM telemetry WHERE id=$1 FOR UPDATE', [smuggleKey])).rows[0];
  let prevUntil = 0;
  let prevLawyerSentenceEnd = 0;
  if (prevRow?.props) {
    try {
      const parsed = JSON.parse(String(prevRow.props));
      prevUntil = Number(parsed?.until || 0);
      prevLawyerSentenceEnd = Number(parsed?.lawyerSentenceEnd || 0);
    } catch { /* ignore */ }
  }
  const smuggleCool = coolLeft(prevUntil, nowMs);
  if (smuggleCool) {
    throw new GameError('cooldown', `Gate guards are still watching ${inmate.name}'s block — try another drop in ${coolWait(smuggleCool)}.`, { cooldownSeconds: smuggleCool });
  }
  const hasLawyer = retainerActive(ch);
  const cost = hasLawyer ? 750 : 1500;
  if (Number(ch.cash) < cost) throw new GameError('cash', `Greasing the gate guard costs ${usd(cost)} plus 1× Copper Wire.`);
  await consumeMaterial(client, { scope: 'account', id: String(ch.account_id) }, 'mat:wire', 1);
  ch.cash = Number(ch.cash) - cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'pen:smuggle', counterparty: inmate.id });
  await setContraband(client, inmate.id, 'cutkit', (held.cutkit || 0) + 1);
  let legalCutSeconds = 0;
  let nextLawyerSentenceEnd = prevLawyerSentenceEnd;
  const curJailEndMs = inmate.jail_until ? new Date(inmate.jail_until).getTime() : 0;
  const sameSentenceAlreadyTrimmed = prevLawyerSentenceEnd > 0 && curJailEndMs > 0 && curJailEndMs <= prevLawyerSentenceEnd + 1000;
  if (hasLawyer && inmate.jail_until && !sameSentenceAlreadyTrimmed) {
    const leftMs = Math.max(0, curJailEndMs - nowMs);
    const trimMs = Math.min(leftMs, 60 * 1000);
    if (trimMs > 0) {
      const newJailEndMs = nowMs + Math.max(0, leftMs - trimMs);
      inmate.jail_until = new Date(newJailEndMs);
      legalCutSeconds = Math.round(trimMs / 1000);
      nextLawyerSentenceEnd = newJailEndMs;
      if (!jailed(inmate)) await detachFreedInmateFromBreaks(client, inmate.id);
    }
  }
  await client.query(
    `INSERT INTO telemetry (id, account_id, event, props, at)
     VALUES ($1, $2, 'pen_smuggle_cd', $3, now())
     ON CONFLICT (id) DO UPDATE SET props = EXCLUDED.props, at = now()`,
    [smuggleKey, inmate.account_id, JSON.stringify({
      until: nowMs + SMUGGLE_CD_MS,
      lawyerSentenceEnd: nextLawyerSentenceEnd,
    })],
  );
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cost]); // singleton street_tax LAST
  await h.notify(client, inmate.id, 'pen_smuggle_received', {
    by: ch.name,
    item: 'cutkit',
    ...(legalCutSeconds > 0 ? { legalCutSeconds } : {}),
  });
  await h.track(client, ch.account_id, 'pen_smuggle', { to: inmate.id, cost, hasLawyer, legalCutSeconds });
  return {
    ok: true,
    op: 'pen_smuggle',
    inmate: inmate.name,
    item: 'cutkit',
    materialConsumed: 'mat:wire',
    cost,
    lawyerDiscount: hasLawyer,
    legalCutSeconds,
    inmateSentenceSeconds: jailSecondsLeft(inmate),
  };
}

export async function buyContraband(ch: CharacterRecord, itemId: DomainValue, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch);
  if (activeYardEvent().commissaryClosed) throw new GameError('toss', "Guards are tearing the block apart — the guard won't move contraband today.");
  const item = penContrabandOf(itemId);
  if (!item) throw new GameError('bad_item', 'The guard doesn’t move that.');
  if (Number(ch.cash) < item.cost) throw new GameError('cash', `The guard wants ${usd(item.cost)}.`);
  ch.cash = Number(ch.cash) - item.cost;
  const held = await contrabandOf(client, ch.id);
  await setContraband(client, ch.id, itemId, (held[itemId] || 0) + 1);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [item.cost]); // the guard's cut recycles into the pool
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -item.cost, reason: 'pen:commissary' });
  return { ok: true, op: 'commissary', item: itemId, name: item.name, cost: item.cost };
}

export const protectionCostOf = (ch: CharacterRecord, mult = 1) => Math.round(
  Math.max(PEN.PROTECTION_COST,
    Math.floor((Number(ch.cash) + Number(ch.bank)) * PEN.PROTECTION_NW_BPS / 10000)) * mult);

export async function payProtection(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch);
  const cost = protectionCostOf(ch, activeYardEvent().protMult || 1); // a riot puts cover on sale
  if (Number(ch.cash) < cost) throw new GameError('cash', `The yard boss wants ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  const base = penSafe(ch) ? new Date(ch.pen_safe_until).getTime() : Date.now();
  ch.pen_safe_until = new Date(base + PEN.PROTECTION_MS);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cost]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'pen:protection' });
  return { ok: true, cost, protectedSeconds: Math.ceil((new Date(ch.pen_safe_until).getTime() - Date.now()) / 1000) };
}

export async function bribeGuard(ch: CharacterRecord, seconds: DomainValue, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch);
  const left = jailSecondsLeft(ch);
  let cut: DomainValue;
  if (seconds === undefined || seconds === null || seconds === '') cut = left;
  else {
    const n = parseStrictInt(seconds, 'seconds', 'Ask for a positive whole number of seconds to cut.');
    if (n <= 0) throw new GameError('seconds', 'Ask for a positive number of seconds to cut.');
    cut = Math.min(left, n);
  }
  const perSecond = Math.round(PEN.BRIBE_PER_S * (activeYardEvent().bribeMult || 1)); // a visit day, the guard takes less
  const cost = cut * perSecond;
  if (Number(ch.cash) < cost) throw new GameError('cash', `Cutting ${cut}s costs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  ch.jail_until = new Date(new Date(ch.jail_until).getTime() - cut * 1000);
  if (!jailed(ch)) await detachFreedInmateFromBreaks(client, ch.id);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cost]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'pen:bribe' });
  return { ok: true, cost, cutSeconds: cut, sentenceSeconds: jailSecondsLeft(ch) };
}

export async function attemptBreak(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch);
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're in the infirmary — no going over the wall from a hospital cot.");
  const ev = activeYardEvent();
  if (ev.shankBlock) throw new GameError('lockdown', 'Lockdown — guards on every tier, wall to wall. No wall to go over today.');
  const held = await contrabandOf(client, ch.id);
  if (!(held.cutkit > 0)) throw new GameError('no_kit', 'You need a hacksaw and rope — see the guard at the commissary.');
  if (Number(ch.energy) < PEN.BREAK_ENERGY) throw new GameError('energy', `Going over the wall takes ${PEN.BREAK_ENERGY} energy.`);
  const remainingJailSec = jailSecondsLeft(ch);
  ch.energy = Number(ch.energy) - PEN.BREAK_ENERGY;
  await setContraband(client, ch.id, 'cutkit', held.cutkit - 1); // the kit is spent whether you make it or not
  let p: number;
  if (process.env.PEN_BREAK_P != null) {
    p = Number(process.env.PEN_BREAK_P);
  } else {
    const cun = effectiveStat(ch, 'cunning', h?.owned, { pvpScale: 1 });
    const spd = effectiveStat(ch, 'speed', h?.owned, { pvpScale: 1 });
    const cov = await factionCover(client, ch);
    const statEdge = Math.min(0.20, Math.max(0, (cun + spd - 10) * 0.002));
    p = Math.max(0.05, Math.min(0.9, PEN.BREAK_P + (ev.shankAdd || 0) + statEdge + cov.cover * 0.5));
  }
  const roll = Math.random();
  const made = roll < p;
  await h.rngLog(client, ch.id, 'pen:break', roll, made ? 'over the wall' : 'caught at the fence');
  ch.heat = Math.min(100, Number(ch.heat || 0) + PEN.BREAK_HEAT); // the alarm goes up either way
  if (!made) {
    const dmg = rand(PEN.BREAK_FAIL_DMG[0], PEN.BREAK_FAIL_DMG[1]);
    ch.health = Math.max(1, Number(ch.health) - dmg);
    ch.jail_until = new Date(new Date(ch.jail_until).getTime() + PEN.BREAK_CAUGHT_ADD_S * 1000);
    ch.hole_until = new Date(Math.min(Date.now() + PEN.HOLE_MS, new Date(ch.jail_until).getTime()));
    await h.notify(client, ch.id, 'break_failed', { addSeconds: PEN.BREAK_CAUGHT_ADD_S });
    return { ok: true, escaped: false, caught: true, dmg,
      holeSeconds: Math.max(0, Math.ceil((new Date(ch.hole_until).getTime() - Date.now()) / 1000)), sentenceSeconds: jailSecondsLeft(ch) };
  }
  ch.jail_until = null;
  await detachFreedInmateFromBreaks(client, ch.id);
  const wantedMs = process.env.PEN_BREAK_P != null
    ? PEN.FUGITIVE_MS
    : Math.min(PEN.FUGITIVE_MS, Math.max(30 * 60 * 1000, remainingJailSec * 12 * 1000));
  const fug = Date.now() + wantedMs;
  ch.wanted_until = new Date(Math.max(fug, ch.wanted_until ? new Date(ch.wanted_until).getTime() : 0));
  await h.notify(client, ch.id, 'escaped', { wantedHours: Math.max(1, Math.round(wantedMs / 3600000)) });
  bus.emit('streets', { type: 'escape', who: ch.name });
  await client.query('SAVEPOINT break_mastery');
  try {
    await bumpMastery(client, h, ch, 'muscle', 'pen_break');
    await client.query('RELEASE SAVEPOINT break_mastery');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT break_mastery').catch(() => {});
    await client.query('RELEASE SAVEPOINT break_mastery').catch(() => {});
    /* non-blocking */
  }
  let hotLootDrop: Record<string, unknown> | null = null;
  await client.query('SAVEPOINT break_hl');
  try {
    const hl = await rollActivityHotLoot(client, h, ch, {
      source: 'pen_break',
      dropChance: 0.28,
      pityDelta: 1,
      isHuman: !h.acct?.agent_flag,
    });
    hotLootDrop = hl.drop;
    await client.query('RELEASE SAVEPOINT break_hl');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT break_hl').catch(() => {});
    await client.query('RELEASE SAVEPOINT break_hl').catch(() => {});
  }
  await h.track(client, ch.account_id, 'pen_break', { made: true });
  return { ok: true, escaped: true, wantedSeconds: Math.ceil(wantedMs / 1000), fugitiveFenceBonusPct: 10, ...(hotLootDrop ? { hotLootDrop } : {}) };
}

// ── STEP FOUR — THE CO-OP BREAKOUT (the crew-heist pattern, inside) ──
const coopStale = (row: DomainValue) => Date.now() - new Date(row.created_at).getTime() > PEN.COOP_TTL_MS;
async function activeBreak(client: PoolClientLike, chId: DomainValue) {
  return (await client.query(
    `SELECT m.break_id FROM pen_break_members m JOIN pen_breaks b ON b.id = m.break_id
      WHERE m.character_id=$1 AND b.status='planning'`, [chId])).rows[0] || null;
}

export async function detachFreedInmateFromBreaks(client: PoolClientLike, characterId: unknown): Promise<void> {
  const plans = (await client.query(
    `SELECT b.id, b.leader_character FROM pen_break_members m
       JOIN pen_breaks b ON b.id = m.break_id
      WHERE m.character_id=$1 AND b.status='planning'`,
    [characterId],
  )).rows as Array<{ id: string; leader_character: string }>;
  for (const p of plans) {
    if (String(p.leader_character) === String(characterId)) {
      const held = await contrabandOf(client, characterId);
      await setContraband(client, characterId, 'cutkit', (held.cutkit || 0) + 1);
      await client.query("UPDATE pen_breaks SET status='abandoned' WHERE id=$1", [p.id]);
      await client.query('DELETE FROM pen_break_members WHERE break_id=$1', [p.id]);
    } else {
      await client.query('DELETE FROM pen_break_members WHERE break_id=$1 AND character_id=$2', [p.id, characterId]);
    }
  }
}

export async function planBreak(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch);
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're in the infirmary — get patched up before running a break.");
  if (await activeBreak(client, ch.id)) throw new GameError('busy', "You're already in on a break.");
  const held = await contrabandOf(client, ch.id);
  if (!(held.cutkit > 0)) throw new GameError('no_kit', 'A crew break needs a hacksaw & rope — see the commissary.');
  await setContraband(client, ch.id, 'cutkit', held.cutkit - 1); // staked (refunded on disband/stale to a LIVING leader)
  const id = uid();
  await client.query('INSERT INTO pen_breaks (id, leader_character) VALUES ($1,$2)', [id, ch.id]);
  await client.query('INSERT INTO pen_break_members (break_id, character_id) VALUES ($1,$2)', [id, ch.id]);
  await h.track(client, ch.account_id, 'pen_break_plan', {});
  return { ok: true, op: 'breakout', id, crewNeeded: PEN.COOP_MIN - 1, crewMax: PEN.COOP_MAX };
}

export async function joinBreak(ch: CharacterRecord, breakId: DomainValue, client: PoolClientLike, h: ActionContext, body: DomainValue = null) {
  insideOnly(ch);
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're in the infirmary — get patched up before running a break.");
  const row = (await client.query("SELECT * FROM pen_breaks WHERE id=$1 AND status='planning' FOR UPDATE", [breakId])).rows[0];
  if (!row) throw new GameError('no_break', 'That break is gone.');
  if (coopStale(row)) throw new GameError('stale', 'That plan went cold.');
  const rawRecruitNpc = body?.recruitNpc;
  if (rawRecruitNpc !== undefined && typeof rawRecruitNpc !== 'boolean') {
    throw new GameError('bad_request', 'Pass recruitNpc as true or false.');
  }
  if (rawRecruitNpc === true) {
    if (row.leader_character !== ch.id) throw new GameError('not_leader', 'Only the break leader recruits a cellmate.');
    const crew = (await client.query('SELECT character_id FROM pen_break_members WHERE break_id=$1', [breakId])).rows;
    if (crew.length >= PEN.COOP_MAX) throw new GameError('full', 'The crew is set — no room on this one.');
    const npcInmate = (await client.query(
      `SELECT id, name FROM characters
        WHERE is_npc AND alive AND jail_until > now()
          AND (hole_until IS NULL OR hole_until < now())
          AND (hosp_until IS NULL OR hosp_until < now())
          AND id NOT IN (SELECT m.character_id FROM pen_break_members m
                           JOIN pen_breaks b ON b.id = m.break_id WHERE b.status='planning')
        ORDER BY id LIMIT 1
        FOR UPDATE SKIP LOCKED`,
    )).rows[0];
    if (!npcInmate) throw new GameError('no_hand', 'No jailed cellmate on the tier is free to run right now.');
    await client.query('INSERT INTO pen_break_members (break_id, character_id) VALUES ($1,$2)', [breakId, npcInmate.id]);
    await h.track(client, ch.account_id, 'pen_break_recruit_npc', { npc: npcInmate.id });
    return { ok: true, op: 'breakout', id: breakId, recruited: npcInmate.name, crew: crew.length + 1 };
  }
  if (await activeBreak(client, ch.id)) throw new GameError('busy', "You're already in on a break.");
  const crew = (await client.query('SELECT character_id FROM pen_break_members WHERE break_id=$1', [breakId])).rows;
  if (crew.length >= PEN.COOP_MAX) throw new GameError('full', 'The crew is set — no room on this one.');
  await client.query('INSERT INTO pen_break_members (break_id, character_id) VALUES ($1,$2)', [breakId, ch.id]);
  await h.track(client, ch.account_id, 'pen_break_join', {});
  return { ok: true, op: 'breakout', id: breakId, crew: crew.length + 1 };
}

export async function leaveBreak(ch: CharacterRecord, breakId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const row = (await client.query("SELECT * FROM pen_breaks WHERE id=$1 AND status='planning' FOR UPDATE", [breakId])).rows[0];
  if (!row) throw new GameError('no_break', 'That break is gone.');
  const mine = (await client.query('SELECT 1 FROM pen_break_members WHERE break_id=$1 AND character_id=$2', [breakId, ch.id])).rows[0];
  if (!mine) throw new GameError('not_crew', "You're not in on that break.");
  if (row.leader_character === ch.id) {
    const held = await contrabandOf(client, ch.id);
    await setContraband(client, ch.id, 'cutkit', (held.cutkit || 0) + 1); // the staked kit comes back to a living leader
    await client.query("UPDATE pen_breaks SET status='abandoned' WHERE id=$1", [breakId]);
    await client.query('DELETE FROM pen_break_members WHERE break_id=$1', [breakId]);
    return { ok: true, op: 'breakout', disbanded: true, cutkit: 1 };
  }
  await client.query('DELETE FROM pen_break_members WHERE break_id=$1 AND character_id=$2', [breakId, ch.id]);
  return { ok: true, op: 'breakout', left: true };
}

export async function ratBreak(ch: CharacterRecord, breakId: DomainValue, client: PoolClientLike, h: ActionContext) {
  insideOnly(ch); // you tip the guards from inside the yard (consistency with every other break action)
  const row = (await client.query("SELECT * FROM pen_breaks WHERE id=$1 AND status='planning' FOR UPDATE", [breakId])).rows[0];
  if (!row) throw new GameError('no_break', 'That break is gone.');
  if (coopStale(row)) throw new GameError('stale', 'That plan went cold.');
  if (row.leader_character === ch.id) {
    throw new GameError('leader_rat', 'You planned the break — disband it instead of tipping the guards on your own crew.');
  }
  const upd = await client.query('UPDATE pen_break_members SET ratted=true WHERE break_id=$1 AND character_id=$2', [breakId, ch.id]);
  if (!upd.rowCount) throw new GameError('not_crew', "You're not on that break.");
  await h.track(client, ch.account_id, 'pen_break_rat', {});
  return { ok: true, op: 'breakout', ratted: true, relief: true };
}

export async function executeBreak(
  ch: CharacterRecord,
  breakId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  opts?: { prelockedAcctIds?: ReadonlySet<string> | null },
) {
  insideOnly(ch); // the leader must be inside + out of the hole
  const ev = activeYardEvent();
  if (ev.shankBlock) throw new GameError('lockdown', 'Lockdown — guards on every tier. No wall to go over today.');
  if (Number(ch.energy) < PEN.BREAK_ENERGY) throw new GameError('energy', `Going over the wall takes ${PEN.BREAK_ENERGY} energy.`);
  const pre = (await client.query("SELECT * FROM pen_breaks WHERE id=$1 AND status='planning'", [breakId])).rows[0];
  if (!pre) throw new GameError('no_break', 'That break is gone.');
  if (pre.leader_character !== ch.id) throw new GameError('not_leader', 'The one who planned it calls the go.');
  if (coopStale(pre)) throw new GameError('stale', 'That plan went cold — walk away and start fresh.');
  const preIds = (await client.query('SELECT character_id FROM pen_break_members WHERE break_id=$1', [breakId])).rows.map((r: DomainValue) => r.character_id);
  const others: DomainRow = {};
  const staleIds: string[] = [];
  for (const id of preIds.filter((id: DomainValue) => id !== ch.id).sort()) {
    const r = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [id])).rows[0];
    if (!r || !jailed(r)) {
      staleIds.push(String(id));
      continue;
    }
    others[id] = r;
  }
  const row = (await client.query("SELECT * FROM pen_breaks WHERE id=$1 AND status='planning' FOR UPDATE", [breakId])).rows[0];
  if (!row) throw new GameError('no_break', 'That break is gone.');
  const members = (await client.query('SELECT character_id FROM pen_break_members WHERE break_id=$1', [breakId])).rows.map((r: DomainValue) => r.character_id);
  if (members.slice().sort().join() !== [...preIds].sort().join())
    throw new GameError('crew_changed', 'The crew shifted under you — call the go again.');
  if (staleIds.length) {
    for (const sid of staleIds) {
      await client.query('DELETE FROM pen_break_members WHERE break_id=$1 AND character_id=$2', [breakId, sid]);
    }
  }
  const crewRows = [ch, ...Object.values(others)];
  if (crewRows.length < PEN.COOP_MIN) throw new GameError('crew_short', `A break needs at least ${PEN.COOP_MIN} — you have ${crewRows.length}.`);
  for (const m of crewRows) {
    if (!jailed(m)) throw new GameError('crew_free', 'One of the crew already walked — recrew.');
    if (inHole(m)) throw new GameError('crew_hole', "One of the crew is in the hole — nobody moves without them.");
    if (hospitalized(m)) throw new GameError('crew_hurt', 'One of the crew is in the infirmary. Wait for them.');
  }
  ch.energy = Number(ch.energy) - PEN.BREAK_ENERGY;
  const rats = (await client.query('SELECT character_id FROM pen_break_members WHERE break_id=$1 AND ratted', [breakId])).rows.map((r: DomainValue) => r.character_id);
  await client.query("UPDATE pen_breaks SET status='done' WHERE id=$1", [breakId]);
  await client.query('DELETE FROM pen_break_members WHERE break_id=$1', [breakId]);
  const prelockedAcctIds: ReadonlySet<string> | null = opts?.prelockedAcctIds || null;
  // R4-H4-001: Accrue & settle each non-leader crewmate's passive state before applying break damage/status
  // so stale last_accrued_at never instant-heals break injuries on their next request.
  const otherAccrued = new Map<string, { acct: DomainValue; owned: DomainValue }>();
  for (const m of Object.values(others)) {
    if (m.account_id) {
      if (prelockedAcctIds && !prelockedAcctIds.has(String(m.account_id))) {
        throw new GameError('contention', 'The breakout crew shifted while lining up — try again.');
      }
      const mAcct = (await client.query(
        `SELECT * FROM account_persistent WHERE account_id=$1${prelockedAcctIds ? '' : ' FOR UPDATE'}`,
        [m.account_id],
      )).rows[0] || null;
      if (mAcct) {
        const mOwned = await loadOwned(client, m);
        await accrueAndLedger(client, m, mAcct, mOwned);
        otherAccrued.set(String(m.id), { acct: mAcct, owned: mOwned });
      }
    }
  }
  const persistOther = async (m: DomainValue) => {
    const ctx = otherAccrued.get(String(m.id));
    m.last_accrued_at = new Date();
    if (ctx?.acct && ctx?.owned) {
      await persistCharacter(client, m);
      await persistKitchen(client, m, ctx.owned);
      await persistAccountFields(client, m.account_id, ctx.acct, ['omr', 'unbonding', 'unbond_at']);
    } else {
      await client.query(
        'UPDATE characters SET health=$2, jail_until=$3, hole_until=$4, heat=$5, wanted_until=$6, last_accrued_at=now() WHERE id=$1',
        [m.id, m.health, m.jail_until ?? null, m.hole_until ?? null, m.heat ?? 0, m.wanted_until ?? null],
      );
    }
  };
  if (rats.length) {
    let dmgTook = 0;
    for (const m of crewRows) {
      const isRat = rats.includes(m.id);
      const baseJail = new Date(m.jail_until).getTime();
      const newJail = isRat ? new Date(baseJail) // relief-only: dodge the added stretch + beating, but no cut below your own sentence
        : new Date(baseJail + PEN.BREAK_CAUGHT_ADD_S * 1000);
      const hole = new Date(Math.min(Date.now() + PEN.HOLE_MS, newJail.getTime()));
      const health = isRat ? Number(m.health) : Math.max(1, Number(m.health) - rand(PEN.BREAK_FAIL_DMG[0], PEN.BREAK_FAIL_DMG[1]));
      const heat = isRat ? Number(m.heat || 0) : Math.min(100, Number(m.heat || 0) + PEN.BREAK_HEAT);
      if (m.id === ch.id) { dmgTook = Number(m.health) - health; ch.health = health; ch.jail_until = newJail; ch.hole_until = hole; ch.heat = heat; }
      else {
        m.health = health; m.jail_until = newJail; m.hole_until = hole; m.heat = heat;
        await persistOther(m);
        await h.notify(client, m.id, 'break_failed', { reason: 'talked' });
      }
    }
    await h.rngLog(client, ch.id, 'pen:coopbreak', 0, `blown — somebody talked (crew ${crewRows.length})`);
    bus.emit('streets', { type: 'breakout_foiled', crew: crewRows.length });
    await h.track(client, ch.account_id, 'pen_coop_break', { made: false, ratted: true, crew: crewRows.length });
    return { ok: true, escaped: false, blown: true, crew: crewRows.length, dmg: dmgTook,
      holeSeconds: Math.max(0, Math.ceil((new Date(ch.hole_until).getTime() - Date.now()) / 1000)),
      sentenceSeconds: jailSecondsLeft(ch),
      message: 'The guards were waiting at the fence. Somebody talked.' };
  }
  const p = process.env.PEN_BREAK_P != null ? Number(process.env.PEN_BREAK_P)
    : Math.max(0.05, Math.min(PEN.COOP_MAX_P, PEN.COOP_BASE + (crewRows.length - 1) * PEN.COOP_PER_EXTRA + (ev.shankAdd || 0)));
  const roll = Math.random();
  const made = roll < p;
  await h.rngLog(client, ch.id, 'pen:coopbreak', roll, made ? `over the wall (crew ${crewRows.length})` : 'caught at the fence');
  if (made) {
    const fug = Date.now() + PEN.FUGITIVE_MS;
    for (const m of crewRows) {
      const wanted = new Date(Math.max(fug, m.wanted_until ? new Date(m.wanted_until).getTime() : 0));
      const heat = Math.min(100, Number(m.heat || 0) + PEN.BREAK_HEAT);
      if (m.id === ch.id) { ch.jail_until = null; ch.wanted_until = wanted; ch.heat = heat; }
      else if (m.is_npc) {
        m.jail_until = null; m.heat = heat;
        await persistOther(m);
      } else {
        m.jail_until = null; m.wanted_until = wanted; m.heat = heat;
        await persistOther(m);
        await h.notify(client, m.id, 'escaped', { wantedHours: Math.round(PEN.FUGITIVE_MS / 3600000) });
      }
    }
    bus.emit('streets', { type: 'breakout', crew: crewRows.length });
    await h.track(client, ch.account_id, 'pen_coop_break', { made: true, crew: crewRows.length });
    return { ok: true, escaped: true, crew: crewRows.length, wantedSeconds: Math.ceil(PEN.FUGITIVE_MS / 1000) };
  }
  let caughtDmg = 0;
  for (const m of crewRows) {
    const dmg = rand(PEN.BREAK_FAIL_DMG[0], PEN.BREAK_FAIL_DMG[1]);
    const health = Math.max(1, Number(m.health) - dmg);
    const heat = Math.min(100, Number(m.heat || 0) + PEN.BREAK_HEAT);
    const newJail = new Date(new Date(m.jail_until).getTime() + PEN.BREAK_CAUGHT_ADD_S * 1000);
    const hole = new Date(Math.min(Date.now() + PEN.HOLE_MS, newJail.getTime())); // capped at the (extended) sentence
    if (m.id === ch.id) { caughtDmg = Number(m.health) - health; ch.health = health; ch.heat = heat; ch.jail_until = newJail; ch.hole_until = hole; }
    else {
      m.health = health; m.heat = heat; m.jail_until = newJail; m.hole_until = hole;
      await persistOther(m);
      await h.notify(client, m.id, 'break_failed', { addSeconds: PEN.BREAK_CAUGHT_ADD_S });
    }
  }
  await h.track(client, ch.account_id, 'pen_coop_break', { made: false, crew: crewRows.length });
  return { ok: true, escaped: false, caught: true, crew: crewRows.length, dmg: caughtDmg,
    holeSeconds: Math.max(0, Math.ceil((new Date(ch.hole_until).getTime() - Date.now()) / 1000)),
    sentenceSeconds: jailSecondsLeft(ch) };
}

export async function breakBoard(pool: DbPool, characterId: DomainValue) {
  const openRows = (await pool.query(
    `SELECT b.id, b.created_at, c.name AS leader FROM pen_breaks b JOIN characters c ON c.id = b.leader_character
      WHERE b.status='planning' ORDER BY b.created_at DESC LIMIT 30`)).rows;
  const memberRows = (await pool.query(
    "SELECT m.break_id FROM pen_break_members m JOIN pen_breaks b2 ON b2.id = m.break_id AND b2.status='planning'")).rows;
  const countBy: DomainRow = {};
  for (const r of memberRows) countBy[r.break_id] = (countBy[r.break_id] || 0) + 1;
  const open = openRows.filter((r: DomainValue) => Date.now() - new Date(r.created_at).getTime() <= PEN.COOP_TTL_MS)
    .map((r: DomainValue) => ({ id: r.id, leader: r.leader, crew: countBy[r.id] || 0, crewMax: PEN.COOP_MAX }));
  const mineRow = (await pool.query(
    `SELECT b.id, b.leader_character FROM pen_breaks b JOIN pen_break_members m ON m.break_id = b.id
      WHERE m.character_id=$1 AND b.status='planning'`, [characterId])).rows[0] || null;
  let mine: DomainValue = null;
  if (mineRow) {
    const crew = (await pool.query('SELECT c.name FROM pen_break_members m JOIN characters c ON c.id = m.character_id WHERE m.break_id=$1', [mineRow.id])).rows;
    mine = { id: mineRow.id, leader: mineRow.leader_character === characterId, crew: crew.map((c: DomainValue) => c.name) };
  }
  return { open, mine, min: PEN.COOP_MIN, max: PEN.COOP_MAX };
}

export async function sweepStaleBreaks(pool: DbPool) {
  const client = await pool.connect();
  let swept = 0;
  try {
    const staleRows = (await client.query(
      "SELECT id, leader_character FROM pen_breaks WHERE status='planning' AND created_at < now() - $1::interval", [`${Math.floor(PEN.COOP_TTL_MS / 1000)} seconds`])).rows;
    for (const s of staleRows) {
      await client.query('BEGIN');
      try {
        const leader = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive FOR UPDATE', [s.leader_character])).rows[0];
        const again = (await client.query("SELECT 1 FROM pen_breaks WHERE id=$1 AND status='planning' FOR UPDATE", [s.id])).rows[0];
        if (!again) { await client.query('COMMIT'); continue; }
        if (leader) { // refund the staked cutkit to a LIVING leader (a dead leader's kit stays sunk)
          const cur = (await client.query("SELECT qty FROM pen_contraband WHERE character_id=$1 AND item='cutkit'", [s.leader_character])).rows[0];
          const q = Number(cur?.qty || 0) + 1;
          if (cur) await client.query("UPDATE pen_contraband SET qty=$2 WHERE character_id=$1 AND item='cutkit'", [s.leader_character, q]);
          else await client.query("INSERT INTO pen_contraband (character_id, item, qty) VALUES ($1,'cutkit',$2)", [s.leader_character, q]);
        }
        await client.query("UPDATE pen_breaks SET status='abandoned' WHERE id=$1", [s.id]);
        await client.query('DELETE FROM pen_break_members WHERE break_id=$1', [s.id]);
        await client.query('COMMIT');
        swept++;
      } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepStaleBreaks] break', s.id, e?.message || e); } // per-row isolation (AUDIT-full-system-v2 I-LOW): a poison break no longer aborts the rest of the tick
    }
    return { swept };
  } finally { client.release(); }
}

interface PenKillOpts {
  prelockedCharIds?: ReadonlySet<string> | null;
  prelockedAcctIds?: ReadonlySet<string> | null;
}

export async function shank(
  ch: CharacterRecord,
  victim: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  opts?: PenKillOpts,
) {
  insideOnly(ch);
  if (safeHoused(ch)) throw new GameError('safe', "You're off the grid — no shanking from a safehouse.");
  if (penSafe(ch)) throw new GameError('safe', "You're under the yard boss's protection — take it or hunt, not both.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no shanking under marshal cover.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're on the infirmary cot — you're not walking the yard tonight.");
  if (!jailed(victim)) throw new GameError('target_free', "They've walked — you can't reach them out there.");
  if (rookieShielded(victim, h.victimAcct)) {
    throw new GameError('rookie_shield', 'Rookies under level 5 are off-limits unless wanted or flagged as a rat.');
  }
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId && !h.victimAcct.rat && !isWanted(victim))
    throw new GameError('family', "They're family. Even in here.");
  if (h.owned.crewId && h.victimOwned.crewId === h.owned.crewId && !h.victimAcct.rat && !isWanted(victim))
    throw new GameError('crew', "They run with your crew. Not in here either.");
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && !h.victimAcct.rat && !isWanted(victim)
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId)) {
    throw new GameError('pact', 'A sworn family treaty holds even in the yard — break the pact first.');
  }
  if (ch.pen_faction && ch.pen_faction === victim.pen_faction && !h.victimAcct.rat)
    throw new GameError('crew', "They run with your crew. You don't move on your own.");
  if (hospitalized(victim)) throw new GameError('hosp', "They're in the infirmary — out of reach.");
  if (penSafe(victim)) throw new GameError('protected', 'The yard boss has them covered right now.');
  if (inHole(victim)) throw new GameError('segregated', "They're in the hole — nobody reaches them there.");
  if (witproActive(victim)) throw new GameError('witpro', "They're in protective custody — segregated. No reach.");
  const ev = activeYardEvent();
  if (ev.shankBlock) throw new GameError('lockdown', "Lockdown — the guards have every tier. Not today.");
  const held = await contrabandOf(client, ch.id);
  if (!(held.shiv > 0)) throw new GameError('no_shiv', 'You need a shiv for that kind of talk.');
  if (Number(ch.energy) < PEN.SHANK_ENERGY) throw new GameError('energy', `A move like that takes ${PEN.SHANK_ENERGY} energy.`);
  const shankCd = Number(process.env.PEN_SHANK_CD_MS ?? PEN.SHANK_CD_MS);
  const shankCool = coolLeft(ch.shank_at);
  if (shankCool)
    throw new GameError('cooldown', `Too soon — the guards are still watching you. ${coolWait(shankCool)}.`, { cooldownSeconds: shankCool });

  ch.energy = Number(ch.energy) - PEN.SHANK_ENERGY;
  const shankUntil = new Date(Date.now() + shankCd);
  await client.query('UPDATE characters SET shank_at=$2 WHERE id=$1', [ch.id, shankUntil]);
  ch.shank_at = shankUntil;
  await setContraband(client, ch.id, 'shiv', held.shiv - 1); // the shiv is spent whether it lands or not
  const km = effectiveStat(ch, 'muscle', h.owned, { pvpScale: 0.5 });
  const vm = effectiveStat(victim, 'muscle', h.victimOwned, { pvpScale: 0.5 });
  const cov = await factionCover(client, victim);
  const p = process.env.SHANK_P != null ? Number(process.env.SHANK_P)
    : Math.max(PEN.SHANK_MIN, Math.min(PEN.SHANK_MAX, PEN.SHANK_BASE + (km - vm) / PEN.SHANK_SCALE + (ev.shankAdd || 0) - cov.cover)); // a riot makes blood cheap; a crew makes it dear
  const roll = Math.random();
  await h.rngLog(client, ch.id, `shank:${victim.id}`, roll, roll < p ? 'landed' : 'missed');

  if (roll >= p) {
    const dmg = rand(PEN.FAIL_DMG[0], PEN.FAIL_DMG[1]);
    ch.health = Math.max(1, Number(ch.health) - dmg);
    ch.jail_until = new Date(new Date(ch.jail_until).getTime() + PEN.CAUGHT_ADD_S * 1000);
    ch.hole_until = new Date(Math.min(Date.now() + PEN.HOLE_MS, new Date(ch.jail_until).getTime()));
    await h.notify(client, victim.id, 'shank_survived', { from: ch.name });
    return { ok: true, op: 'shank', kill: false, caught: true, dmg, holeSeconds: Math.max(0, Math.ceil((new Date(ch.hole_until).getTime() - Date.now()) / 1000)), sentenceSeconds: jailSecondsLeft(ch) };
  }

  // ── the blade lands ── real-ETH revive insurance still pulls them from the brink (capped per season)
  if (Number(h.victimAcct.respawn_tokens || 0) > 0 && Number(h.victimAcct.season_revives_used || 0) < MAX_REVIVES_PER_SEASON) {
    h.victimAcct.respawn_tokens = Number(h.victimAcct.respawn_tokens) - 1;
    h.victimAcct.season_revives_used = Number(h.victimAcct.season_revives_used || 0) + 1;
    victim.health = 100;
    await h.notify(client, victim.id, 'revived', { from: ch.name });
    await h.notify(client, ch.id, 'target_revived', { victim: victim.name });
    return { ok: true, op: 'shank', kill: false, revived: true };
  }
  await h.notify(client, victim.id, 'shanked', { from: ch.name });
  const { total: bounty } = await claimBounty(client, h, ch, victim.id, ['hospitalize', 'kill']);
  if (!victim.is_npc) {
    await client.query('INSERT INTO kill_log (id, killer_account, victim_account, victim_name, rep) VALUES ($1,$2,$3,$4,0)',
      [crypto.randomUUID(), ch.account_id, victim.account_id, victim.name]);
  }
  const kGangId = h.owned.gangId || null;
  const vGangId = h.victimOwned.gangId || null;
  const estate = await runEstate(client, h, victim, ch.name, {
    killerCh: ch,
    vendetta: true,
    warKillAttackerGangId: (kGangId && vGangId && kGangId !== vGangId) ? kGangId : null,
    warKillVictimGangId: (kGangId && vGangId && kGangId !== vGangId) ? vGangId : null,
    prelockedCharIds: opts?.prelockedCharIds || null,
  });
  const warKill = Boolean(estate.warKill);
  if (!victim.is_npc) {
    await bumpMastery(client, h, ch, 'wetwork', 'shank'); // THE TRADES — a real yard kill is the lethal art
  }
  await bumpHonor(client, ch, HONOR.SHANK); // #1: a shiv in the yard is a coward's kill — the street remembers
  ch.jail_until = new Date(new Date(ch.jail_until).getTime() + PEN.KILL_ADD_S * 1000); // a body means more time
  bus.emit('streets', { type: 'shank', by: ch.name, victim: victim.name });
  await h.track(client, ch.account_id, 'shank', { victim: victim.id, bounty, warKill });
  return { ok: true, op: 'shank', kill: true, bounty, warKill, sentenceSeconds: jailSecondsLeft(ch), estate: { heirId: estate.heirId } };
}

export async function burnerHit(
  ch: CharacterRecord,
  victim: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  tierId: DomainValue,
  opts?: PenKillOpts,
) {
  insideOnly(ch);
  if (penSafe(ch)) throw new GameError('safe', "You're under the yard boss's protection — take it or hunt, not both.");
  if (jailed(victim) && activeYardEvent().shankBlock) throw new GameError('lockdown', "Lockdown — no moves on anybody inside today.");
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && !h.victimAcct?.rat && !isWanted(victim)
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId)) {
    throw new GameError('pact', 'A sworn family treaty bars ordering hits on their people — break the pact first.');
  }
  const held = await contrabandOf(client, ch.id);
  if (!(held.burner > 0)) throw new GameError('no_burner', 'You need a burner phone to reach the outside.');
  const res = await npcHit(ch, victim, client, h, tierId, {
    fromBurner: true,
    prelockedCharIds: opts?.prelockedCharIds || null,
    prelockedAcctIds: opts?.prelockedAcctIds || null,
  }); // jail gate waived for the call
  await setContraband(client, ch.id, 'burner', held.burner - 1); // one call, then you eat the SIM
  return { ...res, ok: true, burner: true };
}
