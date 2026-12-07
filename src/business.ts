import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// Business Empire — the PREMIUM, acquired-later personal front layer. Distinct from the flat
import crypto from 'node:crypto';
import { GameError, assertStreetActor, bus, skillMult, trunkCap, bumpMastery, masteryFx } from './game.ts';
import { CONSTANTS, M3, BUSINESSES, SKILLS, BUSINESS_EMPIRE, RIVALS, POPULATION, CRIME_SYNERGY, hasActiveInsideTip, businessOf, businessTierOf, businessMaxTier, businessAssessedValue, launderRankOf, levelOf, effStat, pathFx, isMade, jailed, hospitalized, safeHoused, usd, art , coolLeft, coolWait } from './rules.ts';
import { activeOrdinance } from './commission.ts';
import { recordRival, revengeOwed } from './rivals.ts';
import { bumpHonor } from './honor.ts';
import { denAvailable, denDistribute } from './casino.ts';
import { spendOmr } from './vanity.ts';
import { checkpointCasinoRakeback, casinoRakebackClaim } from './casinorakeback.ts';
import { setCargo } from './economy.ts';

const uid = () => crypto.randomUUID();
const rand = (a: DomainValue, b: DomainValue) => a + Math.floor(Math.random() * (b - a + 1));

export const isTorched = (row: DomainValue, now = Date.now()) =>
  !!(row?.torched_until && new Date(row.torched_until).getTime() > now);

export const STOCKABLE_GOODS = Object.freeze(['gin', 'shine', 'cigars', 'bearer', 'silk', 'coffee']);
export const STOCK_LOT_UNITS = 5;
export const STOCK_DURATION_MS = 12 * 3600 * 1000;
export const STOCK_INCOME_MULT = 1.20;

export const isStocked = (row: DomainValue, now = Date.now()) =>
  !!(row?.launder_at && new Date(row.launder_at).getTime() > now + 1000);

export const stockedSeconds = (row: DomainValue, now = Date.now()) =>
  isStocked(row, now) ? Math.max(0, Math.ceil((new Date(row.launder_at).getTime() - now) / 1000)) : 0;

export function accrued(row: DomainValue) {
  const tier = businessTierOf(row.kind, row.tier);
  if (!tier) return 0;
  const now = Date.now();
  const elapsed = Math.min(now - new Date(row.last_collect_at).getTime(), CONSTANTS.BUSINESS_CAP_MS);
  const mult = (isTorched(row, now) ? 0.5 : 1) * (isStocked(row, now) ? STOCK_INCOME_MULT : 1);
  return Math.floor(tier.incomePerHr * mult * Math.max(0, elapsed) / 3600000);
}

async function creditFrontIncome(ch: CharacterRecord, raw: DomainValue, client: PoolClientLike, h: ActionContext) {
  const income = Math.floor(raw * pathFx(ch, 'frontIncome'));
  if (income > 0) {
    ch.cash = Number(ch.cash) + income;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: income, reason: 'business:income' });
    await client.query('UPDATE account_persistent SET tycoon_earned = tycoon_earned + $1 WHERE account_id=$2', [income, ch.account_id]);
  }
  return income;
}

export const npcPendingScale = (isNpc: DomainValue, pending: DomainValue) =>
  (isNpc ? Math.floor(pending * POPULATION.MARKS.FRONT_INCOME_BPS / 10000) : pending);

export const upkeepBps = (count = 1) =>
  CONSTANTS.BUSINESS_UPKEEP_BPS + CONSTANTS.BUSINESS_UPKEEP_PROG_BPS * Math.max(0, count - 1);

export const effectivePadCount = (rows: DomainValue[] = []) =>
  Math.max(1, rows.filter((r: DomainValue) => (businessOf(r?.kind)?.lvl || 15) >= 15).length);

export const rowPadCount = (row: DomainValue, rows: DomainValue[] = []) =>
  (businessOf(row?.kind)?.lvl || 15) < 15 ? 1 : effectivePadCount(rows);

export const upkeepPerHr = (tier: DomainValue, count = 1) =>
  Math.floor((tier?.incomePerHr || 0) * (upkeepBps(count) / 10000));

export function upkeepOwed(row: DomainValue, count = 1, now = Date.now()) {
  const tier = businessTierOf(row.kind, row.tier);
  if (!tier) return 0;
  const elapsed = Math.min(now - new Date(row.upkeep_at).getTime(), CONSTANTS.BUSINESS_UPKEEP_CAP_MS);
  return Math.floor(tier.incomePerHr * (upkeepBps(count) / 10000) * Math.max(0, elapsed) / 3600000);
}
export const isCold = (row: DomainValue, now = Date.now()) =>
  now - new Date(row.upkeep_at).getTime() >= CONSTANTS.BUSINESS_UPKEEP_COLD_MS;
export const coldSeconds = (row: DomainValue, now = Date.now()) => Math.max(0,
  Math.ceil((new Date(row.upkeep_at).getTime() + CONSTANTS.BUSINESS_UPKEEP_COLD_MS - now) / 1000));

async function takeHouse(client: PoolClientLike, tax: DomainValue) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}

// ── step two: the RISK layer — scrutiny + Bureau raids (lazy, the §7.1 kitchen-raid pattern) ──
const specDecayMult = (row: DomainValue) => (row.spec && BUSINESS_EMPIRE.SPECS[row.spec]?.decayMult) || 1;
export function decayedScrutiny(row: DomainValue, now = Date.now()) {
  const hrs = Math.max(0, now - new Date(row.scrutiny_at).getTime()) / 3600000;
  return Math.max(0, Number(row.scrutiny) - hrs * CONSTANTS.BUSINESS_SCRUTINY_DECAY_HR * specDecayMult(row));
}

async function resolveScrutiny(ch: CharacterRecord, row: DomainValue, client: PoolClientLike, h: ActionContext) {
  const now = Date.now();
  const scr0 = Number(row.scrutiny);
  const elapsedHrs = Math.max(0, now - new Date(row.scrutiny_at).getTime()) / 3600000;
  const scr = Math.max(0, scr0 - elapsedHrs * CONSTANTS.BUSINESS_SCRUTINY_DECAY_HR * specDecayMult(row)); // THE FIXER cools 2×
  if (scr0 >= CONSTANTS.BUSINESS_RAID_THRESHOLD) {
    const hrsAbove = Math.min(elapsedHrs, (scr0 - CONSTANTS.BUSINESS_RAID_THRESHOLD) / CONSTANTS.BUSINESS_SCRUTINY_DECAY_HR);
    const minAbove = Math.min(1440, hrsAbove * 60);
    const p = Number(process.env.BUSINESS_RAID_P ?? CONSTANTS.BUSINESS_RAID_P_PER_MIN);
    const pWindow = 1 - Math.pow(1 - p, minAbove);
    const roll = Math.random();
    if (roll < pWindow) {
      const seized = accrued(row);
      const tier: DomainValue = businessTierOf(row.kind, row.tier);
      const fineMult = (row.spec && BUSINESS_EMPIRE.SPECS[row.spec]?.fineMult) || 1;
      const fine = Math.min(Math.floor(tier.cost * CONSTANTS.BUSINESS_RAID_FINE_RATE * fineMult),
        Math.max(0, Math.floor(Number(ch.cash) + Number(ch.bank))));
      const fromPocket = Math.min(fine, Math.max(0, Math.floor(Number(ch.cash))));
      ch.cash = Number(ch.cash) - fromPocket;
      ch.bank = Number(ch.bank) - (fine - fromPocket);
      row.scrutiny = 0; row.scrutiny_at = new Date(now); row.last_collect_at = new Date(now);
      await client.query('UPDATE businesses SET scrutiny=0, scrutiny_at=now(), last_collect_at=now() WHERE id=$1', [row.id]);
      if (fine > 0) await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fine, reason: 'business:raid' });
      await h.rngLog(client, ch.id, `business:raid:${row.kind}`, roll, `raided (P ${pWindow.toFixed(4)}, seized $${seized}, fined $${fine})`);
      await h.notify(client, ch.id, 'business_raid', { kind: row.kind, kindName: businessOf(row.kind)?.name || row.kind, seized, fine });
      await h.track(client, ch.account_id, 'business_raid', { kind: row.kind, tier: Number(row.tier), seized, fine });
      return { raided: true, kind: row.kind, kindName: businessOf(row.kind)?.name || row.kind, seized, fine };
    }
  }
  row.scrutiny = scr; row.scrutiny_at = new Date(now);
  await client.query('UPDATE businesses SET scrutiny=$2, scrutiny_at=now() WHERE id=$1', [row.id, scr]);
  return { raided: false };
}

async function addIncomeScrutiny(row: DomainValue, banked: DomainValue, client: PoolClientLike, ch: DomainValue = null) {
  const t = businessTierOf(row.kind, row.tier);
  if (!t || banked <= 0) return;
  const specMult = (row.spec && BUSINESS_EMPIRE.SPECS[row.spec]?.scrutinyMult) || 1;
  let favorMult = 1;
  if (ch?.id && ch?.loc) {
    const inner = (await client.query(
      `SELECT 1 FROM city_npc_favors f
         JOIN characters c ON c.id = f.npc_character_id AND c.alive AND c.is_npc AND c.generation = f.npc_generation
        WHERE f.owner_character_id=$1 AND f.owner_generation=$2 AND f.favor >= 3 AND c.loc=$3 LIMIT 1`,
      [ch.id, Math.max(1, Number(ch.generation || 1)), ch.loc],
    )).rows[0];
    if (inner) favorMult = 0.85;
    const arcDone = (await client.query(
      `SELECT 1 FROM mystery_instances
        WHERE owner_scope='character' AND owner_id=$1 AND graph_id=$2 AND status='completed' LIMIT 1`,
      [ch.id, `district-${ch.loc}-story`],
    )).rows[0];
    if (arcDone) favorMult *= 0.90;
  }
  const ordMult = (await activeOrdinance(client))?.scrutinyMult || 1;
  const add = CONSTANTS.BUSINESS_SCRUTINY_PER_INCOME_DAY * (banked / (t.incomePerHr * 24)) * specMult * favorMult * ordMult;
  const ns = Math.min(CONSTANTS.BUSINESS_SCRUTINY_MAX, Number(row.scrutiny) + add);
  row.scrutiny = ns;
  await client.query('UPDATE businesses SET scrutiny=$2, scrutiny_at=now() WHERE id=$1', [row.id, ns]);
  if (ch && Number(row.tier) >= 3 && banked >= 250000 && Number(ch.heat_exposure || 0) < 240) {
    ch.heat_exposure = Math.min(240, Number(ch.heat_exposure || 0) + Math.min(8, Math.floor(banked / 250000)));
  }
}

export async function buyBusiness(ch: CharacterRecord, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  const cat = businessOf(kind);
  if (!cat) throw new GameError('bad_business', 'No such business.');
  if (levelOf(Number(ch.respect)) < cat.lvl) throw new GameError('level', `${art(cat.name, 'The')} opens up at level ${cat.lvl}.`);
  const existing = (await client.query('SELECT id FROM businesses WHERE character_id=$1 AND kind=$2', [ch.id, kind])).rows[0];
  if (existing) throw new GameError('exists', `You already run ${art(cat.name, 'a')} — upgrade it instead.`);
  const tier = cat.tiers[0];
  if (Number(ch.cash) < tier.cost) throw new GameError('cash', `${art(cat.name, 'The')} costs ${usd(tier.cost)} to set up.`);
  ch.cash = Number(ch.cash) - tier.cost;
  const id = uid();
  const rake: DomainValue = kind === 'casino' ? await checkpointCasinoRakeback(client) : null;
  await client.query('INSERT INTO businesses (id, character_id, kind, tier) VALUES ($1,$2,$3,1)', [id, ch.id, kind]);
  if (kind === 'casino') {
    await client.query('UPDATE businesses SET rake_cursor=$2, rake_index_cursor=$3 WHERE id=$1', [id, rake.volume, rake.index]);
  }
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -tier.cost, reason: 'business:buy' });
  h.owned.businesses = await businessesOf(client, ch.id); // keep the returned view fresh
  return { ok: true, id, kind, name: cat.name, tier: 1 };
}

export async function collectBusiness(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (safeHoused(ch)) throw new GameError('safe', "Nobody hands the take to a ghost — collection waits until you surface.");
  const rows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 FOR UPDATE', [ch.id])).rows;
  let padPaid = 0;
  if (isMade(h.acct) && rows.length) padPaid = (await settlePad(ch, rows, client, h)).paid;
  let total = 0, rakeback = 0; const raids: DomainValue[] = [];
  let cold = 0;
  for (const r of rows) {
    const res = await resolveScrutiny(ch, r, client, h);
    if (res.raided) { raids.push(res); continue; }
    if (isCold(r)) { cold++; continue; }
    const inc = accrued(r);
    if (inc > 0) {
      total += inc;
      await client.query('UPDATE businesses SET last_collect_at=now() WHERE id=$1', [r.id]);
      await addIncomeScrutiny(r, inc, client, ch);
    }
    if (r.kind === 'casino') {
      const rake = await checkpointCasinoRakeback(client);
      const { amount: share, paidCursor } = casinoRakebackClaim(r, rake);
      if (share > 0 && (await denAvailable(client)) >= share) {
        rakeback += share;
        await denDistribute(client, share);
        await client.query('UPDATE businesses SET rake_cursor=$2, rake_index_cursor=$3 WHERE id=$1', [r.id, rake.volume, paidCursor]);
      }
    }
  }
  if (total > 0) {
    total = await creditFrontIncome(ch, total, client, h);
  }
  if (rakeback > 0) {
    ch.cash = Number(ch.cash) + rakeback;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: rakeback, reason: 'casino:rakeback' });
  }
  if (total <= 0 && rakeback <= 0 && !raids.length && !cold && !padPaid) return { ok: true, collect: 'business', collected: 0 };
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, collect: 'business', collected: total, businesses: rows.length,
    ...(rakeback > 0 ? { rakeback } : {}), ...(raids.length ? { raids } : {}),
    ...(cold ? { cold } : {}), ...(padPaid > 0 ? { padPaid } : {}) };
}

export async function sweepSafeBusinesses(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, opts: DomainValue) {
  const safeOnly = !opts || opts.safeOnly !== false;
  if (safeHoused(ch)) throw new GameError('safe', "Nobody hands the take to a ghost — collection waits until you surface.");
  const rows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 FOR UPDATE', [ch.id])).rows;
  let padPaid = 0;
  if (isMade(h.acct) && rows.length) padPaid = (await settlePad(ch, rows, client, h)).paid;
  let total = 0, skippedHot = 0, cold = 0; const raids: DomainValue[] = [];
  for (const r of rows) {
    if (safeOnly && (Number(r.scrutiny) >= CONSTANTS.BUSINESS_RAID_THRESHOLD || decayedScrutiny(r) >= CONSTANTS.BUSINESS_RAID_THRESHOLD)) {
      skippedHot++;
      continue;
    }
    const res = await resolveScrutiny(ch, r, client, h);
    if (res.raided) { raids.push(res); continue; }
    if (isCold(r)) { cold++; continue; }
    const inc = accrued(r);
    if (inc > 0) {
      total += inc;
      await client.query('UPDATE businesses SET last_collect_at=now() WHERE id=$1', [r.id]);
      await addIncomeScrutiny(r, inc, client, ch);
    }
  }
  if (total > 0) total = await creditFrontIncome(ch, total, client, h);
  h.owned.businesses = await businessesOf(client, ch.id);
  return { collected: total, skippedHot, cold, padPaid, raids };
}

async function settlePad(ch: CharacterRecord, rows: DomainValue, client: PoolClientLike, h: ActionContext, limits: DomainValue = null) {
  let paid = 0; const settled: DomainValue[] = []; let stillOwed = 0;
  const now = Date.now();
  for (const r of rows) {
    const owed = upkeepOwed(r, rowPadCount(r, rows), now); // starter fronts (< L15) never inflate premier empire pad
    if (owed <= 0) continue;
    if (Number(ch.cash) >= owed) {
      if (limits && (paid + owed > limits.maxCash || Number(ch.cash) - owed < limits.minimumReserve))
        throw new GameError('business_budget', 'Refresh the business upkeep quote before spending beyond its bound.');
      ch.cash = Number(ch.cash) - owed;
      paid += owed;
      const elapsed = Math.min(Math.max(0, now - new Date(r.upkeep_at).getTime()), CONSTANTS.BUSINESS_UPKEEP_CAP_MS);
      const rate = businessTierOf(r.kind, r.tier).incomePerHr * upkeepBps(rowPadCount(r, rows)) / 10000;
      const paidThrough = new Date(Math.min(now, now - elapsed + Math.floor(owed * 3600000 / rate)));
      await client.query('UPDATE businesses SET upkeep_at=$2 WHERE id=$1', [r.id, paidThrough]);
      r.upkeep_at = paidThrough;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -owed, reason: 'business:upkeep' });
      settled.push({ kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, paid: owed });
    } else stillOwed += owed; // couldn't cover this one — it stays owed (and cold if past the window)
  }
  return { paid, settled, stillOwed };
}

export async function payBusinessUpkeep(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, limits: DomainValue = null) {
  if (limits && (!Number.isSafeInteger(limits.maxCash) || limits.maxCash < 0
      || !Number.isSafeInteger(limits.minimumReserve) || limits.minimumReserve < 0))
    throw new GameError('business_budget', 'Use bounded upkeep spending limits.');
  const rows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 FOR UPDATE', [ch.id])).rows;
  if (!rows.length) throw new GameError('none', 'You run no fronts — no pad to pay.');
  const { paid, settled, stillOwed } = await settlePad(ch, rows, client, h, limits);
  if (paid <= 0 && stillOwed <= 0) return { ok: true, upkeep: 'business', paid: 0, message: 'The pad is square.' };
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, upkeep: 'business', paid, fronts: settled, ...(stillOwed > 0 ? { stillOwed } : {}) };
}

export async function shutterBusiness(ch: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't close up from a cell.");
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  if (r.kind === 'casino') await checkpointCasinoRakeback(client);
  const back = Math.floor(businessAssessedValue(r.kind, r.tier) * (CONSTANTS.BUSINESS_SHUTTER_BPS / 10000));
  if (back > 0) {
    ch.cash = Number(ch.cash) + back;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: back, reason: 'business:shutter' });
  }
  await client.query('DELETE FROM businesses WHERE id=$1', [r.id]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, shuttered: businessOf(r.kind)?.name || r.kind, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, back };
}

export async function upgradeBusiness(ch: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't run the books from a cell.");
  if (safeHoused(ch)) throw new GameError('safe', "Nobody hands the take to a ghost — the books wait until you surface.");
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  const cat: DomainValue = businessOf(r.kind);
  const next = businessTierOf(r.kind, Number(r.tier) + 1);
  if (!next) throw new GameError('maxed', `Your ${cat.name} already runs at full strength.`);
  if (isCold(r)) throw new GameError('cold', `${art(cat.name, 'The')} is dark — pay the pad before you pour money into it.`);
  const raid = await resolveScrutiny(ch, r, client, h); // a raid seizes the pending before it banks
  const rawPending = raid.raided ? 0 : accrued(r);
  const pending = Math.floor(rawPending * pathFx(ch, 'frontIncome'));
  if (Number(ch.cash) + pending < next.cost) throw new GameError('cash', `Upgrading ${art(cat.name)} costs ${usd(next.cost)}.`);
  await creditFrontIncome(ch, rawPending, client, h);
  ch.cash = Number(ch.cash) - next.cost;
  if (rawPending > 0) await addIncomeScrutiny(r, rawPending, client, ch);
  await client.query('UPDATE businesses SET tier=$2, last_collect_at=now(), upkeep_at=now() WHERE id=$1', [businessId, next.tier]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -next.cost, reason: 'business:upgrade' });
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, id: businessId, kind: r.kind, name: cat.name, tier: next.tier, collected: pending,
    cost: next.cost, incomePerHr: next.incomePerHr,
    upkeepPerHr: upkeepPerHr(next, rowPadCount(r, h.owned.businesses)),
    ...(raid.raided ? { raid } : {}) };
}

export async function launderAtBusiness(..._rest: DomainValue[]) {
  throw new GameError('retired',
    'There is nothing to wash — cash and $OMR do not trade. Your fronts still earn; $OMR is redeemed for cash at the Exchange window.');
}

// ── step two: SHAKEDOWN — the PvP risk on passive income (runs under withTwoCharacters) ──
async function extortFront(ch: CharacterRecord, victim: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext, verb: DomainValue) {
  const rob = verb === 'rob';
  const energy = rob ? RIVALS.ROB_ENERGY : CONSTANTS.SHAKEDOWN_ENERGY;
  const heat = rob ? RIVALS.ROB_HEAT : CONSTANTS.SHAKEDOWN_HEAT;
  const rate = rob ? RIVALS.ROB_RATE_BPS / 10000 : CONSTANTS.SHAKEDOWN_RATE;
  assertStreetActor(ch, { witpro: false, msgs: {
    safe: "Can't run extortion while you're to ground — a safehouse is a shield, not a bunker.",
    hosp: 'No leaning on anyone from a hospital bed.' } });
  if (Number(ch.health) < M3.JUMP_MIN_HEALTH) throw new GameError('health', "You're in no shape to lean on anyone.");
  if (Number(ch.energy) < energy) throw new GameError('energy', `Need ${energy} energy for that.`);
  if (hospitalized(victim)) throw new GameError('hosp', "They're under the Doc's care. Even we have rules.");
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  if (rob && levelOf(Number(victim.respect)) < RIVALS.VICTIM_MIN_LVL)
    throw new GameError('rookie', 'Nothing worth taking off a corner kid — pick a made mark.');
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [businessId])).rows[0];
  if (!r || r.character_id !== victim.id) throw new GameError('bad_business', 'No such front on them.');
  const visitCool = coolLeft(new Date(r.shakedown_at).getTime() + CONSTANTS.SHAKEDOWN_CD_MS);
  if (visitCool)
    throw new GameError('cooldown', `That front just had a visit — let the dust settle for ${coolWait(visitCool)}.`, { cooldownSeconds: visitCool });
  const kindName = businessOf(r.kind)?.name || r.kind;
  ch.energy = Number(ch.energy) - energy;
  ch.heat = Math.min(100, Number(ch.heat || 0) + heat); // exposure win or lose (clamp 100, audit LOW-2)
  await client.query('UPDATE businesses SET shakedown_at=now() WHERE id=$1', [businessId]);
  const terms = { heat, energy, cooldownSeconds: Math.round(CONSTANTS.SHAKEDOWN_CD_MS / 1000) };

  const revenge = await revengeOwed(client, ch.account_id, victim.account_id);
  const revM = revenge ? RIVALS.REVENGE_ATK_MULT : 1;
  const usedTip = hasActiveInsideTip(ch, victim.loc);
  if (usedTip) {
    await client.query('UPDATE characters SET inside_tip_district=NULL, inside_tip_until=NULL WHERE id=$1', [ch.id]);
    ch.inside_tip_district = null;
    ch.inside_tip_until = null;
  }
  const tipM = usedTip ? CRIME_SYNERGY.INSIDE_TIP_EXTORT_ATK_MULT : 1;
  const eff = (s: DomainValue) => effStat(ch[s], s, h.owned.assets, h.owned.gear);
  const vEff = (s: DomainValue) => effStat(victim[s], s, h.victimOwned.assets, h.victimOwned.gear);
  const atk = (rob
    ? eff('cunning') + eff('speed') * 0.5 + Math.random() * 25
    : (eff('muscle') + eff('cunning') * 0.5) * skillMult(h, 'bruiser', SKILLS.FX.BRUISER_MULT) * skillMult(h, 'made_man', SKILLS.FX.MADE_MAN_MULT)
      * masteryFx(h, 'muscle') + Math.random() * 25) * revM * tipM; // TRADES perk (the shakedown half of the muscle axis)
  const def = rob
    ? vEff('cunning') + vEff('speed') * 0.5 + Math.random() * 25
    : vEff('muscle') + vEff('cunning') * 0.5 + Math.random() * 25;
  await h.rngLog(client, ch.id, `${verb}:${victim.id}`, Math.round(atk * 100) / 100, atk > def ? 'win' : 'loss');

  if (atk > def) {
    const effRate = rob && revenge ? rate * RIVALS.REVENGE_CUT_MULT : rate;
    const pending = npcPendingScale(victim.is_npc, accrued(r));
    const cut = Math.floor(pending * effRate);
    const elapsed = Math.min(Date.now() - new Date(r.last_collect_at).getTime(), CONSTANTS.BUSINESS_CAP_MS);
    await client.query('UPDATE businesses SET last_collect_at=$2 WHERE id=$1',
      [businessId, new Date(Date.now() - Math.floor(Math.max(0, elapsed) * (1 - effRate)))]);
    if (cut > 0) {
      ch.cash = Number(ch.cash) + cut;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cut, reason: rob ? 'business:rob' : 'business:shakedown', counterparty: victim.id });
    }
    await h.notify(client, victim.id, rob ? 'robbed' : 'shakedown', { from: ch.name, kind: r.kind, kindName, cut });
    await recordRival(client, victim.account_id, ch, verb, { kind: r.kind, cut });
    if (revenge) await bumpHonor(client, ch, RIVALS.REVENGE_HONOR); // the code respects settled scores
    if (!rob) await bumpMastery(client, h, ch, 'muscle', 'shakedown'); // THE TRADES — extortion is the protection craft
    bus.emit('streets', { type: verb, by: ch.name, on: victim.name, kind: r.kind });
    return { ok: true, win: true, kind: r.kind, name: kindName, kindName, cut, revenge, ...terms, ...(rob ? { robbed: true } : {}) };
  }
  if (rob) {
    ch.jail_until = new Date(Date.now() + RIVALS.ROB_JAIL_S * 1000);
    await h.notify(client, victim.id, 'rob_failed', { from: ch.name, kind: r.kind, kindName });
    await recordRival(client, victim.account_id, ch, verb, { kind: r.kind, failed: true });
    return { ok: true, win: false, kind: r.kind, name: kindName, kindName, cut: 0, robbed: true, jailedS: RIVALS.ROB_JAIL_S, ...terms };
  }
  const dmg = Math.min(Number(ch.health) - 1, rand(10, 25));
  ch.health = Math.max(1, Number(ch.health) - dmg);
  await h.notify(client, victim.id, 'shakedown_failed', { from: ch.name, kind: r.kind, kindName });
  await recordRival(client, victim.account_id, ch, verb, { kind: r.kind, failed: true });
  return { ok: true, win: false, kind: r.kind, name: kindName, kindName, cut: 0, dmg, ...terms };
}
export async function shakedownBusiness(ch: CharacterRecord, victim: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  return extortFront(ch, victim, businessId, client, h, 'shakedown');
}
export async function robBusiness(ch: CharacterRecord, victim: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  return extortFront(ch, victim, businessId, client, h, 'rob');
}

export async function torchBusiness(ch: CharacterRecord, victim: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const TORCH_ENERGY = 18, TORCH_NERVE = 10, TORCH_AMMO = 120, TORCH_CASH = 15000, TORCH_HEAT = 12;
  const TORCH_MS = 8 * 3600 * 1000, TORCH_SHIELD_MS = 12 * 3600 * 1000;
  assertStreetActor(ch, { energy: TORCH_ENERGY, witpro: false, msgs: {
    safe: "Can't run arson while you're to ground — a safehouse is a shield, not a bunker.",
    hosp: 'No lighting matches from a hospital bed.',
  } });
  if (Number(ch.nerve) < TORCH_NERVE) throw new GameError('nerve', `Arson takes ${TORCH_NERVE} nerve.`);
  if (Number(ch.ammo || 0) < TORCH_AMMO) throw new GameError('ammo', `Need ${TORCH_AMMO} rounds to hold off the night watch.`);
  if (Number(ch.cash) < TORCH_CASH) throw new GameError('cash', `Firebombs and a wheelman cost ${usd(TORCH_CASH)}.`);
  if (hospitalized(victim)) throw new GameError('hosp', "They're under the Doc's care.");
  if (safeHoused(victim)) throw new GameError('safe_target', "They've gone to ground and shuttered the street.");
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  if (victim.loc !== ch.loc) throw new GameError('district', 'Be in their district to torch a front.', { district: victim.loc });
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [businessId])).rows[0];
  if (!r || r.character_id !== victim.id) throw new GameError('bad_business', 'No such front on them.');
  const shieldCool = coolLeft(r.torch_shield_until);
  if (shieldCool) {
    throw new GameError('cooldown', `That front still has fire guards posted for ${coolWait(shieldCool)}.`, { cooldownSeconds: shieldCool });
  }
  const kindName = businessOf(r.kind)?.name || r.kind;
  ch.energy = Number(ch.energy) - TORCH_ENERGY;
  ch.nerve = Number(ch.nerve) - TORCH_NERVE;
  ch.ammo = Number(ch.ammo) - TORCH_AMMO;
  ch.cash = Number(ch.cash) - TORCH_CASH;
  ch.heat = Math.min(100, Number(ch.heat || 0) + TORCH_HEAT);
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: -TORCH_AMMO, reason: 'business:torch' });
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -TORCH_CASH, reason: 'business:torch' });
  const eff = (s: DomainValue) => effStat(ch[s], s, h.owned.assets, h.owned.gear);
  const vEff = (s: DomainValue) => effStat(victim[s], s, h.victimOwned.assets, h.victimOwned.gear);
  const atk = eff('cunning') * 0.8 + eff('muscle') * 0.6 + Math.random() * 25;
  const def = vEff('muscle') * 0.7 + vEff('cunning') * 0.6 + Math.random() * 25;
  const shieldUntil = new Date(Date.now() + TORCH_SHIELD_MS);
  if (atk >= def) {
    const torchedUntil = new Date(Date.now() + TORCH_MS);
    await client.query('UPDATE businesses SET torched_until=$2, torch_shield_until=$3 WHERE id=$1', [businessId, torchedUntil, shieldUntil]);
    await takeHouse(client, TORCH_CASH);
    await h.rngLog(client, ch.id, `torch:${victim.id}`, Math.round(atk * 100) / 100, 'win');
    await h.notify(client, victim.id, 'business_torched', { from: ch.name, kind: r.kind, kindName });
    await recordRival(client, victim.account_id, ch, 'torch', { kind: r.kind });
    bus.emit('streets', { type: 'business_torched', by: ch.name, on: victim.name, kind: r.kind, kindName });
    return {
      ok: true, win: true, kind: r.kind, name: kindName, kindName,
      torchedHours: 8, cost: TORCH_CASH, ammoSpent: TORCH_AMMO,
    };
  }
  await client.query('UPDATE businesses SET torch_shield_until=$2 WHERE id=$1', [businessId, shieldUntil]);
  await takeHouse(client, TORCH_CASH);
  const dmg = Math.min(Math.max(0, Number(ch.health) - 1), rand(10, 22));
  ch.health = Math.max(1, Number(ch.health) - dmg);
  await h.rngLog(client, ch.id, `torch:${victim.id}`, Math.round(atk * 100) / 100, 'loss');
  await h.notify(client, victim.id, 'torch_failed', { from: ch.name, kind: r.kind, kindName });
  await recordRival(client, victim.account_id, ch, 'torch', { kind: r.kind, failed: true });
  return {
    ok: true, win: false, kind: r.kind, name: kindName, kindName,
    dmg, cost: TORCH_CASH, ammoSpent: TORCH_AMMO,
  };
}

export async function repairTorchedBusiness(ch: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't hire contractors from lockup.");
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  const cat = businessOf(r.kind), tier = businessTierOf(r.kind, r.tier);
  if (!isTorched(r)) throw new GameError('clean', `${art(cat?.name || r.kind, 'The')} isn't scorched.`);
  const cost = Math.max(5000, Math.floor((tier?.cost || 50000) * 0.10));
  if (Number(ch.cash) < cost) throw new GameError('cash', `Repairing ${art(cat?.name || r.kind)} costs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  await client.query('UPDATE businesses SET torched_until=NULL WHERE id=$1', [businessId]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'business:repair' });
  await takeHouse(client, cost);
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, repaired: true, id: businessId, kind: r.kind, name: cat?.name || r.kind, kindName: cat?.name || r.kind, cost };
}

export async function specializeBusiness(ch: CharacterRecord, businessId: DomainValue, spec: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!Object.hasOwn(BUSINESS_EMPIRE.SPECS, spec))
    throw new GameError('bad_spec', `Pick one — ${Object.values(BUSINESS_EMPIRE.SPECS).map((s: DomainValue) => s.name).join(', ')}.`);
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  if (Number(r.tier) < businessMaxTier(r.kind)) throw new GameError('not_maxed', 'Only a fully-built front can specialize — max the tier first.');
  await spendOmr(client, h, BUSINESS_EMPIRE.SPEC_OMR, 'business:spec'); // throws 'omr' if short
  await client.query('UPDATE businesses SET spec=$2, spec_at=now() WHERE id=$1', [businessId, spec]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, spec, name: BUSINESS_EMPIRE.SPECS[spec].name, spent: BUSINESS_EMPIRE.SPEC_OMR };
}

export async function stockBusiness(ch: CharacterRecord, businessId: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't stock a venue from lockup.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before running supplies.');
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  if (isCold(r)) throw new GameError('cold', 'Pay the pad before stocking a cold front.');
  let goodUsed: string | null = null;
  const requested = body?.goodId ? String(body.goodId) : null;
  const candidates = requested ? [requested] : STOCKABLE_GOODS;
  for (const gid of candidates) {
    if (!STOCKABLE_GOODS.includes(gid)) continue;
    if ((h.owned.cargo?.[gid] || 0) >= STOCK_LOT_UNITS) {
      goodUsed = gid;
      break;
    }
  }
  let drugEntry: DomainValue = null;
  if (!goodUsed && !requested && Array.isArray(h.owned.stash)) {
    drugEntry = h.owned.stash.find((s: DomainValue) => Number(s.qty) >= STOCK_LOT_UNITS) || null;
  }
  const CONTRABAND_STOCK_BOOK = 2500;
  let usedContraband = false;
  if (!goodUsed && !drugEntry && !requested && Number(ch.contraband || 0) >= CONTRABAND_STOCK_BOOK) {
    usedContraband = true;
  }
  if (!goodUsed && !drugEntry && !usedContraband) {
    throw new GameError('no_stock', `Stocking a venue requires ${STOCK_LOT_UNITS} units of gin, shine, cigars, bearer, silk, coffee, cooked stash, or ${usd(CONTRABAND_STOCK_BOOK)} warehoused contraband.`);
  }
  const raid = await resolveScrutiny(ch, r, client, h);
  const rawPending = raid.raided ? 0 : accrued(r);
  const banked = rawPending > 0 ? await creditFrontIncome(ch, rawPending, client, h) : 0;
  if (rawPending > 0) await addIncomeScrutiny(r, rawPending, client, ch);
  if (goodUsed) {
    const left = (h.owned.cargo[goodUsed] || 0) - STOCK_LOT_UNITS;
    h.owned.cargo[goodUsed] = left;
    await setCargo(client, ch.id, goodUsed, left);
  } else if (drugEntry) {
    drugEntry.qty = Math.max(0, Number(drugEntry.qty) - STOCK_LOT_UNITS);
  } else if (usedContraband) {
    ch.contraband = Math.max(0, Number(ch.contraband || 0) - CONTRABAND_STOCK_BOOK);
    await client.query('UPDATE characters SET contraband=$2 WHERE id=$1', [ch.id, ch.contraband]);
  }
  const stockedUntil = new Date(Date.now() + STOCK_DURATION_MS);
  await client.query('UPDATE businesses SET last_collect_at=now(), launder_at=$2 WHERE id=$1', [businessId, stockedUntil]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return {
    ok: true,
    op: 'business_stock',
    id: businessId,
    kind: r.kind,
    kindName: businessOf(r.kind)?.name || r.kind,
    supplied: goodUsed || drugEntry?.drug_id || 'contraband',
    qty: usedContraband ? CONTRABAND_STOCK_BOOK : STOCK_LOT_UNITS,
    collected: banked,
    stockedHours: Math.round(STOCK_DURATION_MS / 3600000),
    incomeMult: STOCK_INCOME_MULT,
  };
}

async function resetFrontToNewOwner(client: PoolClientLike, businessId: DomainValue, newOwnerId: DomainValue, kind: DomainValue, { preserveSpec = false }: DomainValue = {}) {
  const rake = kind === 'casino' ? await checkpointCasinoRakeback(client) : null;
  const vol = rake?.volume ?? Number((await client.query('SELECT total FROM den_volume WHERE id=1')).rows[0]?.total || 0);
  await client.query(
    `UPDATE businesses SET character_id=$2, tier=tier,
       spec = CASE WHEN $5 THEN spec ELSE NULL END,
       spec_at = CASE WHEN $5 THEN spec_at ELSE NULL END,
       scrutiny=0, scrutiny_at=now(),
       torched_until=NULL, torch_shield_until=NULL,
       last_collect_at=now(), launder_used=0, launder_at=now(), upkeep_at=now(), shakedown_at=NULL, rake_cursor=$3, rake_index_cursor=$4
     WHERE id=$1`, [businessId, newOwnerId, vol, rake?.index ?? null, !!preserveSpec]);
}

export async function takeoverBusiness(ch: CharacterRecord, owner: DomainValue, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { witpro: false, msgs: {
    jailed: 'No moves from lockup.',
    safe: "Can't run a takeover from a safehouse — a shield, not a bunker.",
    hosp: 'No muscle from a hospital bed.' } });
  if (levelOf(ch.respect) < BUSINESS_EMPIRE.TAKEOVER.MIN_LEVEL) throw new GameError('level', `Takeovers open at level ${BUSINESS_EMPIRE.TAKEOVER.MIN_LEVEL}.`);
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [businessId])).rows[0];
  if (!r || r.character_id !== owner.id) throw new GameError('bad_business', 'No such front on them.');
  if ((await client.query('SELECT 1 FROM businesses WHERE character_id=$1 AND kind=$2', [ch.id, r.kind])).rows[0])
    throw new GameError('have_kind', `You already run ${art(businessOf(r.kind).name, 'a')} — you can only hold one.`);
  const takeCool = coolLeft(r.takeover_cd_until);
  if (takeCool)
    throw new GameError('cooldown', `That front just fought off a move — let it settle for ${coolWait(takeCool)}.`, { cooldownSeconds: takeCool });
  const distressed = isCold(r) || isTorched(r) || decayedScrutiny(r) >= 70;
  const atWar = !!(h.owned.gangId && h.victimOwned.gangId && h.owned.gang?.war_with === h.victimOwned.gangId);
  const discounted = distressed || atWar;
  const buyoutMult = distressed ? 0.65 : atWar ? 0.80 : 1;
  const fee = discounted ? Math.floor(BUSINESS_EMPIRE.TAKEOVER.FEE * 0.50) : BUSINESS_EMPIRE.TAKEOVER.FEE;
  const price = Math.floor(businessAssessedValue(r.kind, r.tier) * buyoutMult);
  if (Number(ch.cash) < fee + price) throw new GameError('cash', `A takeover runs ${usd(fee)} fee + ${usd(price)} to buy it out.`);
  ch.cash = Number(ch.cash) - fee;
  ch.heat = Math.min(100, Number(ch.heat || 0) + BUSINESS_EMPIRE.TAKEOVER.HEAT);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'business:takeover' });
  await client.query('UPDATE businesses SET takeover_cd_until=$2 WHERE id=$1',
    [businessId, new Date(Date.now() + BUSINESS_EMPIRE.TAKEOVER.CD_MS)]);

  const eff = (s: DomainValue) => effStat(ch[s], s, h.owned.assets, h.owned.gear);
  const vEff = (s: DomainValue) => effStat(owner[s], s, h.victimOwned.assets, h.victimOwned.gear);
  const atk = (eff('muscle') + eff('cunning') * 0.5) * skillMult(h, 'bruiser', SKILLS.FX.BRUISER_MULT);
  const defBonus = (r.spec && BUSINESS_EMPIRE.SPECS[r.spec]?.defBonus) || 0; // THE FORTRESS
  const def = vEff('muscle') + vEff('cunning') * 0.5 + defBonus;
  const T = BUSINESS_EMPIRE.TAKEOVER;
  let p = Math.max(T.MIN_P, Math.min(T.MAX_P, T.BASE_P + (atk - def) / T.STAT_SCALE));
  if (process.env.BUSINESS_TAKEOVER_P != null) p = Number(process.env.BUSINESS_TAKEOVER_P); // TEST-ONLY (the standover/raid precedent — pins p)
  const roll = Math.random();
  const won = roll < p;
  await h.rngLog(client, ch.id, `business:takeover:${owner.id}`, Math.round(p * 10000) / 10000, won ? 'takeover' : 'repelled');

  if (!won) {
    ch.health = Math.max(1, Number(ch.health) - rand(10, 25));
    await h.notify(client, owner.id, 'takeover_failed', { from: ch.name, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind });
    await recordRival(client, owner.account_id, ch, 'takeover', { kind: r.kind, failed: true });
    return { ok: true, won: false, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, feeBurned: fee };
  }
  await resolveScrutiny(owner, r, client, h);
  const buyFee = Math.ceil(price * 0.01), tax = Math.ceil(price * 0.01), net = price - buyFee - tax;
  ch.cash = Number(ch.cash) - price;
  owner.cash = Number(owner.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'business:buyout', counterparty: owner.id });
  await h.ledger(client, { characterId: owner.id, currency: 'cash', amount: net, reason: 'business:buyout', counterparty: ch.id });
  await resetFrontToNewOwner(client, businessId, ch.id, r.kind, { preserveSpec: discounted }); // distressed/war conquest preserves specialization
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]); // singleton LAST (canonical order)
  h.owned.businesses = await businessesOf(client, ch.id);
  await h.notify(client, owner.id, 'takeover', { from: ch.name, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, net });
  await recordRival(client, owner.account_id, ch, 'takeover', { kind: r.kind });
  bus.emit('streets', { type: 'business_takeover', by: ch.name, from: owner.name, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind });
  return { ok: true, won: true, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, price, net, feeBurned: fee, ...(discounted ? { distressed, atWar } : {}) };
}

export async function businessDirectory(pool: Queryable, viewerId: DomainValue = null, limit = 60) {
  const rows = (await pool.query(
    `SELECT b.*, c.name AS owner_name, c.is_npc AS owner_npc, gm.gang_id AS owner_gang
       FROM businesses b
       JOIN characters c ON c.id = b.character_id AND c.alive
       LEFT JOIN gang_members gm ON gm.character_id = c.id
      WHERE ($1::text IS NULL OR b.character_id <> $1)
      ORDER BY b.tier DESC, b.acquired_at DESC, b.id ASC
      LIMIT $2`,
    [viewerId || null, limit],
  )).rows;
  let viewerGang = null, viewerWarWith = null;
  if (viewerId) {
    const gRow = (await pool.query(
      'SELECT g.id, g.war_with FROM gang_members gm JOIN gangs g ON g.id = gm.gang_id WHERE gm.character_id=$1',
      [viewerId],
    )).rows[0];
    viewerGang = gRow?.id || null;
    viewerWarWith = gRow?.war_with || null;
  }
  return {
    fronts: rows.map((r: DomainValue) => {
      const cat = businessOf(r.kind);
      const assessed = businessAssessedValue(r.kind, r.tier);
      const scr = Math.round(decayedScrutiny(r));
      const distressed = isCold(r) || isTorched(r) || scr >= 70;
      const atWar = !!(viewerGang && r.owner_gang && viewerWarWith === r.owner_gang);
      const discounted = distressed || atWar;
      const buyoutMult = distressed ? 0.65 : atWar ? 0.80 : 1;
      return {
        id: r.id,
        ownerId: r.character_id,
        owner: r.owner_name,
        isNpc: !!r.owner_npc,
        kind: r.kind,
        name: cat?.name || r.kind,
        kindName: cat?.name || r.kind,
        tier: Number(r.tier),
        assessedValue: assessed,
        takeoverFee: discounted ? Math.floor(BUSINESS_EMPIRE.TAKEOVER.FEE * 0.50) : BUSINESS_EMPIRE.TAKEOVER.FEE,
        buyoutPrice: Math.floor(assessed * buyoutMult),
        distressed,
        atWar,
        torched: isTorched(r),
        raidRisk: scr >= CONSTANTS.BUSINESS_RAID_THRESHOLD,
        spec: r.spec || null,
        specName: r.spec ? BUSINESS_EMPIRE.SPECS[r.spec]?.name || r.spec : null,
      };
    }),
  };
}

export async function laundererLeaderboard(pool: DbPool, limit = 20) {
  const rows = (await pool.query(
    `SELECT a.laundered_lifetime, c.name, g.name AS gang, g.tag
       FROM account_persistent a
       JOIN characters c ON c.account_id = a.account_id AND c.alive
       LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
      WHERE a.laundered_lifetime > 0 AND NOT a.agent_flag AND NOT c.is_npc
      ORDER BY a.laundered_lifetime DESC LIMIT $1`, [limit])).rows;
  return rows.map((r: DomainValue, i: DomainValue) => ({ rank: i + 1, name: r.name, gang: r.gang || null, tag: r.tag || null,
    washed: Math.floor(Number(r.laundered_lifetime)), title: launderRankOf(r.laundered_lifetime).name }));
}

export async function businessesOf(pool: DomainValue, characterId: DomainValue) {
  const rows = (await pool.query('SELECT * FROM businesses WHERE character_id=$1 ORDER BY acquired_at', [characterId])).rows;
  return rows.map((r: DomainValue) => {
    const cat = businessOf(r.kind), tier = businessTierOf(r.kind, r.tier);
    const refill = (Date.now() - new Date(r.launder_at).getTime()) / (24 * 3600 * 1000) * (tier?.launderCapDay || 0);
    const usedToday = Math.max(0, Number(r.launder_used) - Math.max(0, refill));
    return {
      id: r.id, kind: r.kind, name: cat?.name || r.kind, tier: Number(r.tier),
      incomePerHr: tier?.incomePerHr || 0, pending: accrued(r),
      upkeepOwed: upkeepOwed(r, rowPadCount(r, rows)), upkeepPerHr: upkeepPerHr(tier, rowPadCount(r, rows)),
      cold: isCold(r), coldSeconds: coldSeconds(r),
      padOutran: upkeepOwed(r, rowPadCount(r, rows)) > accrued(r),
      shutterValue: Math.floor(businessAssessedValue(r.kind, r.tier) * (CONSTANTS.BUSINESS_SHUTTER_BPS / 10000)),
      launderCapDay: tier?.launderCapDay || 0, launderHeadroom: Math.max(0, (tier?.launderCapDay || 0) - usedToday),
      scrutiny: Math.round(decayedScrutiny(r)), raidRisk: decayedScrutiny(r) >= CONSTANTS.BUSINESS_RAID_THRESHOLD,
      raidThreshold: CONSTANTS.BUSINESS_RAID_THRESHOLD, // the territoryOf precedent — the client renders heat against the real line, never a hardcoded 60
      shakedownCdSeconds: r.shakedown_at ? Math.max(0, Math.ceil((new Date(r.shakedown_at).getTime() + CONSTANTS.SHAKEDOWN_CD_MS - Date.now()) / 1000)) : 0,
      nextTier: businessTierOf(r.kind, Number(r.tier) + 1) || null,
      maxed: Number(r.tier) >= businessMaxTier(r.kind), spec: r.spec || null, specName: r.spec ? BUSINESS_EMPIRE.SPECS[r.spec]?.name : null,
      specOmr: BUSINESS_EMPIRE.SPEC_OMR,
      takeoverFee: BUSINESS_EMPIRE.TAKEOVER.FEE, buyoutPrice: businessAssessedValue(r.kind, r.tier),
      takeoverCdSeconds: r.takeover_cd_until ? Math.max(0, Math.ceil((new Date(r.takeover_cd_until).getTime() - Date.now()) / 1000)) : 0,
      torched: isTorched(r),
      torchedSeconds: r.torched_until ? Math.max(0, Math.ceil((new Date(r.torched_until).getTime() - Date.now()) / 1000)) : 0,
      repairCost: isTorched(r) ? Math.max(5000, Math.floor((tier?.cost || 50000) * 0.10)) : 0,
      stocked: isStocked(r),
      stockedSeconds: stockedSeconds(r),
    };
  });
}

export function catalog() {
  return BUSINESSES.map((b: DomainValue) => ({
    kind: b.kind, name: b.name, lvl: b.lvl, tiers: b.tiers,
    upkeepPerHr: upkeepPerHr(b.tiers[0], 1),
    upkeepBps: upkeepBps(1), progBps: CONSTANTS.BUSINESS_UPKEEP_PROG_BPS,
    incomeCapHours: Math.round(CONSTANTS.BUSINESS_CAP_MS / 3600000),
    upkeepCapHours: Math.round(CONSTANTS.BUSINESS_UPKEEP_CAP_MS / 3600000),
    coldHours: Math.round(CONSTANTS.BUSINESS_UPKEEP_COLD_MS / 3600000),
    shutterBps: CONSTANTS.BUSINESS_SHUTTER_BPS,
  }));
}
