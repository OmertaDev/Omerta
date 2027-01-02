import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// ═══ FIVE PILLARS #3 — SOVEREIGNTY (the EVE layer): turf you fight to KEEP ═══
import { GameError, bus, effectiveStat, notify } from './game.ts';
import { SOV, sovRankOf, cityHourOf, DISTRICTS, jailed, hospitalized, safeHoused, witproActive, usd, art , coolLeft, coolWait, seasonActFx } from './rules.ts';
import { assertNoPendingTruceOffer, consumeGangLockerMaterial, recordInfrastructureWarPoints } from './social/shared.ts';
import { ALLIANCE_DEFENSE_BONUS, alliesOf, coalitionDiscountActive, pactActive, sharedActiveCoalition } from './diplomacy.ts';
import { rollActivityHotLoot } from './hotloot.ts';

export const SOV_SIEGE_ENERGY = 10;
export const SOV_SIEGE_HEAT = 8;
export const SOV_FORTIFY_MS = 6 * 3600 * 1000;
export const SOV_FORTIFY_RESIST_PCT = 25;
export const SOV_COALITION_SIEGE_BONUS = 0.10;
export const SOV_SEASON_CHAMPION_UPKEEP_MULT = 0.90;

const isFortified = (s: { siege_cd_until?: unknown } | null | undefined, now = Date.now()): boolean =>
  Boolean(s?.siege_cd_until && new Date(String(s.siege_cd_until)).getTime() > now);
const isBreached = (s: { breach_until?: unknown } | null | undefined, now = Date.now()): boolean =>
  Boolean(s?.breach_until && new Date(String(s.breach_until)).getTime() > now);

const canCommand = (h: ActionContext) => h.owned.gangRole === 'boss' || h.owned.gangRole === 'underboss';
const isCommandRole = (role: string | null) => role === 'boss' || role === 'underboss';
async function liveGangRole(client: PoolClientLike, gangId: DomainValue, characterId: DomainValue): Promise<string | null> {
  const row = (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [gangId, characterId],
  )).rows[0];
  return row ? String(row.role) : null;
}
const tierOf = (s: DomainValue) => SOV.TIERS[Number(s.tier) - 1];
const crumbling = (s: DomainValue, now = Date.now()) => now - new Date(s.upkeep_at).getTime() > SOV.CRUMBLE_MS;
const scheduledWindowOpen = (s: DomainValue, now = Date.now()) => {
  if (process.env.SOV_WINDOW_OPEN === 'on') return true;   // TEST-ONLY (the SEARCH_MS knob precedent)
  const hr = cityHourOf(now).hour;
  const start = Number(s.window_hour);
  return ((hr - start + 24) % 24) < SOV.WINDOW_H;
};
export const windowOpen = (s: DomainValue, now = Date.now()) =>
  scheduledWindowOpen(s, now) || isBreached(s, now);

async function overextMult(client: PoolClientLike, gangId: DomainValue) {
  const held = Number((await client.query('SELECT COUNT(*) c FROM districts WHERE holder_gang=$1', [gangId])).rows[0].c);
  return 1 + (SOV.OVEREXT_BPS / 10000) * Math.max(0, held - 1);
}

async function championUpkeepMult(client: PoolClientLike, gangId: DomainValue): Promise<number> {
  if (!gangId) return 1;
  const row = (await client.query('SELECT COALESCE(season_crowns, 0) AS season_crowns FROM gangs WHERE id=$1', [gangId])).rows[0];
  return Number(row?.season_crowns || 0) > 0 ? SOV_SEASON_CHAMPION_UPKEEP_MULT : 1;
}

function upkeepOwed(s: DomainValue, mult: DomainValue, now = Date.now()) {
  const elapsed = Math.min(Math.max(0, now - new Date(s.upkeep_at).getTime()), SOV.UPKEEP_CAP_MS);
  return Math.floor(tierOf(s).upkeepPerDay * (elapsed / 86400000) * mult);
}
function incomeOwed(s: DomainValue, now = Date.now()) {
  if (crumbling(s)) return 0;
  const elapsed = Math.min(Math.max(0, now - new Date(s.income_at).getTime()), SOV.INCOME_CAP_MS);
  return Math.floor(tierOf(s).incomePerDay * (elapsed / 86400000));
}

export async function sovGarrisonBonus(client: Queryable, districtId: DomainValue) {
  const s = (await client.query('SELECT * FROM sov_structures WHERE district_id=$1', [districtId])).rows[0];
  if (!s || crumbling(s)) return 0;
  const base = Number(tierOf(s).garrison);
  return isFortified(s) ? Math.round(base * (1 + SOV_FORTIFY_RESIST_PCT / 100)) : base;
}

export async function razeSov(client: PoolClientLike, districtId: DomainValue) {
  const r = await client.query('DELETE FROM sov_structures WHERE district_id=$1', [districtId]);
  await client.query('DELETE FROM sov_siege_cooldowns WHERE district_id=$1 AND cd_until <= now()', [districtId]);
  return r.rowCount > 0;
}
export async function dissolveSov(client: PoolClientLike, gangId: DomainValue) {
  await client.query('DELETE FROM sov_structures WHERE gang_id=$1', [gangId]);
  await client.query('DELETE FROM sov_siege_cooldowns WHERE gang_id=$1', [gangId]);
}

export async function buildSov(ch: CharacterRecord, districtId: DomainValue, windowHour: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Sovereignty is family business.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss raises walls.');
  if (jailed(ch)) throw new GameError('jailed', 'Not from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't raise walls from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You can't raise walls from witness protection.");
  if (!DISTRICTS.find((d: DomainValue) => d.id === districtId)) throw new GameError('bad_district', 'No such district.');
  const wh = Number(windowHour);
  if (!Number.isInteger(wh) || wh < 0 || wh > 23) throw new GameError('bad_window', 'Pick the vulnerability hour (0–23 UTC).');
  const d = (await client.query('SELECT holder_gang, contest_until FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not raise player strongholds.');
  if (!isCommandRole(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss raises walls.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  if (d?.holder_gang !== h.owned.gangId) throw new GameError('not_yours', 'You can only build on turf your family holds.');
  if (d?.contest_until && new Date(d.contest_until).getTime() > Date.now()) {
    throw new GameError('contested', 'Cannot raise a stronghold while a turf contest is running on that district.');
  }
  const existing = (await client.query('SELECT 1 FROM sov_structures WHERE district_id=$1', [districtId])).rows[0];
  if (existing) throw new GameError('exists', 'A stronghold already stands there.');
  const cost = SOV.TIERS[0].cost;
  if (Number(g.treasury) < cost) throw new GameError('treasury', `${art(SOV.TIERS[0].name, 'An')} takes ${usd(cost)} from the treasury.`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [g.id, cost]);
  await client.query('INSERT INTO sov_structures (district_id, gang_id, tier, window_hour) VALUES ($1,$2,1,$3)',
    [districtId, g.id, wh]);
  await h.ledger(client, { currency: 'cash', amount: -cost, reason: 'sov:build', counterparty: g.id });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - cost;
  await h.track(client, ch.account_id, 'sov_build', { district: districtId, tier: 1, windowHour: wh, cost });
  bus.emit('streets', { type: 'sov_built', gang: g.name, district: districtId });
  return { ok: true, district: districtId, tier: 1, name: SOV.TIERS[0].name, windowHour: wh, cost };
}

export async function upgradeSov(ch: CharacterRecord, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || !canCommand(h)) throw new GameError('rank', 'Only the boss or underboss raises walls.');
  if (jailed(ch)) throw new GameError('jailed', 'Not from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't run the family's books from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You can't run the family's books from witness protection.");
  const d = (await client.query('SELECT holder_gang, contest_until FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not upgrade player strongholds.');
  if (!isCommandRole(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss raises walls.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const s = (await client.query('SELECT * FROM sov_structures WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!s || s.gang_id !== h.owned.gangId) throw new GameError('not_yours', 'No stronghold of yours there.');
  if (d?.contest_until && new Date(d.contest_until).getTime() > Date.now()) {
    throw new GameError('contested', 'Cannot upgrade a stronghold while a turf contest is running on that district.');
  }
  if (crumbling(s)) throw new GameError('crumbling', 'The walls are crumbling — settle the upkeep first.');
  const tier = Number(s.tier);
  if (tier >= SOV.TIERS.length) throw new GameError('maxed', 'The citadel is as tall as walls go.');
  const cost = SOV.TIERS[tier].cost;
  const mult = (await overextMult(client, g.id)) * (await championUpkeepMult(client, g.id));
  const oldUpkeep = upkeepOwed(s, mult);
  const oldIncome = incomeOwed(s);
  const treasuryAfterSettle = Number(g.treasury) + oldIncome - oldUpkeep;
  if (treasuryAfterSettle < cost) {
    throw new GameError('treasury', `${art(SOV.TIERS[tier].name, 'A')} takes ${usd(cost)} from the treasury (after settling ${usd(oldUpkeep)} upkeep).`);
  }
  const nextTreasury = treasuryAfterSettle - cost;
  await client.query('UPDATE gangs SET treasury=$2 WHERE id=$1', [g.id, nextTreasury]);
  await client.query('UPDATE sov_structures SET tier=$2, income_at=now(), upkeep_at=now() WHERE district_id=$1', [districtId, tier + 1]);
  if (oldIncome > 0) await h.ledger(client, { currency: 'cash', amount: oldIncome, reason: 'sov:income', counterparty: g.id });
  if (oldUpkeep > 0) await h.ledger(client, { currency: 'cash', amount: -oldUpkeep, reason: 'sov:upkeep', counterparty: g.id });
  await h.ledger(client, { currency: 'cash', amount: -cost, reason: 'sov:upgrade', counterparty: g.id });
  if (h.owned.gang) h.owned.gang.treasury = nextTreasury;
  await h.track(client, ch.account_id, 'sov_upgrade', { district: districtId, tier: tier + 1, cost });
  return { ok: true, district: districtId, tier: tier + 1, name: SOV.TIERS[tier].name, cost, settledIncome: oldIncome, settledUpkeep: oldUpkeep };
}

export async function fortifySov(
  ch: CharacterRecord,
  districtId: string,
  client: PoolClientLike,
  h: ActionContext,
  opts: { useLocker?: boolean } = {},
) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Sovereignty is family business.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss fortifies the walls.');
  if (jailed(ch)) throw new GameError('jailed', 'Not from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't fortify walls from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You can't fortify walls from witness protection.");
  if (!DISTRICTS.find((d: { id: string }) => d.id === districtId)) throw new GameError('bad_district', 'No such district.');
  const d = (await client.query('SELECT holder_gang, contest_until FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not fortify player strongholds.');
  if (!isCommandRole(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss fortifies the walls.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const s = (await client.query('SELECT * FROM sov_structures WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!s || s.gang_id !== h.owned.gangId) throw new GameError('not_yours', 'No stronghold of yours there.');
  if (crumbling(s)) throw new GameError('crumbling', 'The walls are crumbling — settle the upkeep first.');
  const nowMs = Date.now();
  if (d?.contest_until && new Date(d.contest_until).getTime() > nowMs) {
    throw new GameError('contested', 'Cannot fortify a stronghold while a turf contest is running on that district.');
  }
  if (isBreached(s, nowMs)) {
    throw new GameError('breached', 'The walls are actively breached from war — you cannot fortify until the breach closes.');
  }
  const fortCool = s.siege_cd_until ? coolLeft(s.siege_cd_until, nowMs) : 0;
  if (fortCool) {
    throw new GameError('cooldown', `Those walls are already fortified — reinforce again in ${coolWait(fortCool)}.`, { cooldownSeconds: fortCool });
  }
  const tier = Number(s.tier);
  const tierCfg = tierOf(s);
  const useLocker = opts?.useLocker === true;
  const baseCost = Math.max(1, Math.round(Number(tierCfg.upkeepPerDay) * 0.5));
  const cost = useLocker ? Math.max(1, Math.round(baseCost * 0.65)) : baseCost;
  if (Number(g.treasury) < cost) {
    throw new GameError('treasury', `Fortifying the ${tierCfg.name} takes ${usd(cost)} from the treasury.`);
  }
  if (useLocker) {
    await consumeGangLockerMaterial(client, String(g.id), 'material:hardened_steel', 2);
    await consumeGangLockerMaterial(client, String(g.id), 'mat:wire', 2);
  }
  const durationMs = useLocker ? SOV_FORTIFY_MS + 2 * 3600 * 1000 : SOV_FORTIFY_MS;
  const until = new Date(nowMs + durationMs);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [g.id, cost]);
  await client.query('UPDATE sov_structures SET siege_cd_until=$2 WHERE district_id=$1', [districtId, until]);
  await h.ledger(client, { currency: 'cash', amount: -cost, reason: 'sov:fortify', counterparty: g.id });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - cost;
  await h.track(client, ch.account_id, 'sov_fortify', {
    district: districtId,
    tier,
    cost,
    useLocker,
    fortifiedUntil: until.toISOString(),
  });
  bus.emit('streets', { type: 'sov_fortified', gang: g.name, district: districtId, tier });
  return {
    ok: true,
    fortified: true,
    district: districtId,
    tier,
    name: tierCfg.name,
    cost,
    ...(useLocker ? { lockerReinforced: true, costSaved: baseCost - cost } : {}),
    resistPct: SOV_FORTIFY_RESIST_PCT,
    fortifiedUntil: until.toISOString(),
    fortifiedSeconds: Math.round(durationMs / 1000),
  };
}

export async function paySovUpkeep(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || !canCommand(h)) throw new GameError('rank', 'Only the boss or underboss settles the pad.');
  if (jailed(ch)) throw new GameError('jailed', 'Not from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't settle stronghold upkeep from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You can't settle stronghold upkeep from witness protection.");
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own strongholds.');
  if (!isCommandRole(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss settles the pad.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const rows = (await client.query('SELECT * FROM sov_structures WHERE gang_id=$1 ORDER BY district_id FOR UPDATE', [g.id])).rows;
  if (!rows.length) throw new GameError('nothing', 'No walls to keep.');
  const rawOverext = await overextMult(client, g.id);
  const champMult = await championUpkeepMult(client, g.id);
  const mult = rawOverext * champMult;
  let treasury = Number(g.treasury), paid = 0; const settled: DomainValue[] = [];
  for (const s of rows) {
    const owed = upkeepOwed(s, mult);
    if (owed <= 0 || owed > treasury) continue;
    treasury -= owed; paid += owed;
    await client.query('UPDATE sov_structures SET upkeep_at=now() WHERE district_id=$1', [s.district_id]);
    settled.push({ district: s.district_id, paid: owed });
  }
  const championDiscountPct = champMult < 1 ? Math.round((1 - champMult) * 100) : 0;
  if (!paid) return { ok: true, paid: 0, overextension: Math.round((rawOverext - 1) * 100), championDiscountPct, settled: [] };
  await client.query('UPDATE gangs SET treasury=$2 WHERE id=$1', [g.id, treasury]);
  await h.ledger(client, { currency: 'cash', amount: -paid, reason: 'sov:upkeep', counterparty: g.id });
  if (h.owned.gang) h.owned.gang.treasury = treasury;
  return { ok: true, paid, overextension: Math.round((rawOverext - 1) * 100), championDiscountPct, settled };
}

export async function collectSov(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Sovereignty is family business.');
  if (jailed(ch)) throw new GameError('jailed', 'Not from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't run the family's books from a safehouse."); // D2
  if (witproActive(ch)) throw new GameError('witpro', "You can't run the family's books from witness protection.");
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (!(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('no_gang', 'Sovereignty is family business.');
  }
  const rows = (await client.query('SELECT * FROM sov_structures WHERE gang_id=$1 ORDER BY district_id FOR UPDATE', [g.id])).rows;
  if (!rows.length) throw new GameError('nothing', 'No strongholds to draw tribute from.');
  let total = 0; const banked: DomainValue[] = [];
  for (const s of rows) {
    const owed = incomeOwed(s);
    if (owed <= 0) continue;
    total += owed;
    await client.query('UPDATE sov_structures SET income_at=now() WHERE district_id=$1', [s.district_id]);
    banked.push({ district: s.district_id, income: owed });
  }
  if (!total) return { ok: true, income: 0, banked: [] };
  await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [g.id, total]);
  await h.ledger(client, { currency: 'cash', amount: total, reason: 'sov:income', counterparty: g.id });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) + total;
  await h.track(client, ch.account_id, 'sov_income', { total, strongholds: banked.length });
  return { ok: true, income: total, banked };
}

export async function siegeSov(ch: CharacterRecord, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'A siege takes a family behind you.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss orders a siege.');
  if (jailed(ch)) throw new GameError('jailed', 'Not from lockup.');
  if (hospitalized(ch)) throw new GameError('hospitalized', "You're in no shape to lead a siege.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't run a siege from a safehouse.");  // P1.3
  if (witproActive(ch)) throw new GameError('witpro', "You can't run a siege from witness protection.");
  if (ch.loc !== districtId) throw new GameError('district', 'You lead a siege from their block, not from a barstool.', { district: districtId });
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not besiege player strongholds.');
  if (!isCommandRole(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss orders a siege.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const s = (await client.query('SELECT * FROM sov_structures WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!s) throw new GameError('no_structure', 'Nothing stands there to tear down.');
  if (s.gang_id === h.owned.gangId) throw new GameError('own', 'Those are YOUR walls.');
  if (s.gang_id && h.owned.gangId && s.gang_id !== h.owned.gangId
    && await pactActive(client, h.owned.gangId, s.gang_id)) {
    throw new GameError('pact', 'A sworn family treaty bars besieging their stronghold — break the pact first.');
  }
  const nowPre = Date.now();
  const defenderGangPre = s.gang_id ? String(s.gang_id) : null;
  const breachedNow = isBreached(s, nowPre);
  const normalWin = scheduledWindowOpen(s, nowPre);
  const sharedBreachCoalition = Boolean(
    breachedNow && defenderGangPre && s.breach_gang && (
      String(s.breach_gang) === String(g.id)
      || Boolean(await sharedActiveCoalition(client, g.id, s.breach_gang, defenderGangPre))
    ),
  );
  const warBreachEntry = !normalWin && (sharedBreachCoalition || (breachedNow && !s.breach_gang));
  if (!normalWin && !warBreachEntry) {
    throw new GameError(
      'window',
      breachedNow
        ? 'That war breach belongs to the victorious family and its coalition allies.'
        : 'The walls only crack in their vulnerability window.',
    );
  }
  const cd = (await client.query(
    'SELECT cd_until FROM sov_siege_cooldowns WHERE district_id=$1 AND gang_id=$2 FOR UPDATE', [districtId, g.id])).rows[0];
  const wallCool = cd ? coolLeft(cd.cd_until) : 0;
  if (wallCool) throw new GameError('cooldown', `Your family already moved on those walls — ${coolWait(wallCool)} before the next.`, { cooldownSeconds: wallCool });
  if (Number(ch.energy) < SOV_SIEGE_ENERGY) {
    throw new GameError('energy', `Leading a siege takes ${SOV_SIEGE_ENERGY} energy.`);
  }
  const tier = Number(s.tier);
  const tierCost = Number((SOV.TIERS[tier - 1] || SOV.TIERS[0]).cost);
  const siegeCost = Math.max(SOV.SIEGE_COST, Math.floor(tierCost * SOV.SIEGE_COST_BPS / 10000));
  if (Number(g.treasury) < siegeCost) throw new GameError('treasury', `A siege on those walls takes a ${usd(siegeCost)} war chest.`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [g.id, siegeCost]);
  await h.ledger(client, { currency: 'cash', amount: -siegeCost, reason: 'sov:siege', counterparty: g.id });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - siegeCost;
  ch.energy = Number(ch.energy) - SOV_SIEGE_ENERGY;
  ch.heat = Math.min(100, Number(ch.heat || 0) + SOV_SIEGE_HEAT);
  const nowMs = Date.now();
  const fortified = isFortified(s, nowMs);
  const defenderGang = s.gang_id ? String(s.gang_id) : null;
  const defenderAllies = defenderGang ? await alliesOf(client, defenderGang) : [];
  const coalitionAssist = Boolean(
    defenderGang && (
      await coalitionDiscountActive(client, g.id, defenderGang)
      || (sharedBreachCoalition && s.breach_gang && String(s.breach_gang) !== String(g.id))
    ),
  );
  const defenderRow = defenderGang
    ? (await client.query('SELECT name FROM gangs WHERE id=$1', [defenderGang])).rows[0]
    : null;
  const defenderName = String(defenderRow?.name || 'your ally');
  const atk = effectiveStat(ch, 'muscle', h.owned) + effectiveStat(ch, 'cunning', h.owned) * 0.5;
  const rawP = (SOV.SIEGE_BASE_P + atk / SOV.SIEGE_STAT_SCALE - (tier - 1) * SOV.SIEGE_TIER_P)
    * (coalitionAssist ? (1 + SOV_COALITION_SIEGE_BONUS) : 1);
  let defMult = 1;
  if (fortified) defMult *= (1 - SOV_FORTIFY_RESIST_PCT / 100);
  if (defenderAllies.length > 0) defMult *= (1 - ALLIANCE_DEFENSE_BONUS);
  const p = Math.max(SOV.SIEGE_MIN_P, Math.min(SOV.SIEGE_MAX_P, rawP * defMult));
  const pEff = process.env.SOV_SIEGE_P != null ? Number(process.env.SOV_SIEGE_P) : p; // TEST-ONLY roll knob
  const roll = Math.random();
  const win = roll < pEff;
  await h.rngLog(
    client,
    ch.id,
    `sov:siege:${districtId}`,
    roll,
    `${win ? 'breached' : 'repelled'} (P ${pEff.toFixed(3)}, tier ${tier}${coalitionAssist ? ', coalition' : ''}${warBreachEntry ? ', war_breach' : ''})`,
  );
  const cdUntil = new Date(nowMs + SOV.SIEGE_CD_MS);
  await client.query(
    `INSERT INTO sov_siege_cooldowns (district_id, gang_id, cd_until) VALUES ($1,$2,$3)
       ON CONFLICT (district_id, gang_id) DO UPDATE SET cd_until=$3`, [districtId, g.id, cdUntil]);
  if (defenderGang) {
    bus.emit(`gang:${defenderGang}`, {
      type: 'sov_sieged',
      attacker: g.name,
      district: districtId,
      win,
      razed: win && tier <= 1,
      newTier: win ? tier - 1 : tier,
    });
    const defMembers = (await client.query(
      'SELECT c.id FROM gang_members m JOIN characters c ON c.id=m.character_id AND c.alive AND NOT c.is_npc WHERE m.gang_id=$1',
      [defenderGang],
    )).rows;
    for (const mem of defMembers) {
      await notify(client, mem.id, 'sov_sieged', {
        attacker: g.name,
        district: districtId,
        win,
        razed: win && tier <= 1,
        newTier: win ? tier - 1 : tier,
      });
    }
    for (const ally of defenderAllies) {
      bus.emit(`gang:${ally.gangId}`, {
        type: 'ally_sov_sieged',
        ally: defenderName,
        attacker: g.name,
        district: districtId,
        win,
        razed: win && tier <= 1,
      });
      const allyMembers = (await client.query(
        'SELECT c.id FROM gang_members m JOIN characters c ON c.id=m.character_id AND c.alive AND NOT c.is_npc WHERE m.gang_id=$1',
        [ally.gangId],
      )).rows;
      for (const mem of allyMembers) {
        await notify(client, mem.id, 'ally_sov_sieged', {
          ally: defenderName,
          attacker: g.name,
          district: districtId,
          win,
          razed: win && tier <= 1,
        });
      }
    }
  }
  if (win) {
    const points = Math.round((SOV.SOV_POINTS[tier] || 0) * seasonActFx('sovPointsMult'));
    await client.query('UPDATE gangs SET sov_points=$2 WHERE id=$1', [g.id, Number(g.sov_points || 0) + points]);
    if (tier <= 1) {
      await client.query('DELETE FROM sov_structures WHERE district_id=$1', [districtId]);
      await client.query('DELETE FROM sov_siege_cooldowns WHERE district_id=$1 AND cd_until <= now()', [districtId]);
    } else {
      await client.query('UPDATE sov_structures SET tier=$2, income_at=now(), siege_cd_until=NULL, breach_until=NULL, breach_gang=NULL WHERE district_id=$1', [districtId, tier - 1]);
    }
    if (defenderGang) await recordInfrastructureWarPoints(client, g.id, defenderGang, 5, ch.id);
    let hotLootDrop: Record<string, unknown> | null = null;
    await client.query('SAVEPOINT sov_siege_hl');
    try {
      const hl = await rollActivityHotLoot(client, h, ch, {
        source: 'sov_siege',
        dropChance: 0.45,
        pityDelta: 1,
        isHuman: !h.acct?.agent_flag,
      });
      hotLootDrop = (hl.drop as Record<string, unknown> | null) || null;
      await client.query('RELEASE SAVEPOINT sov_siege_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT sov_siege_hl').catch(() => {});
    }
    await h.track(client, ch.account_id, 'sov_siege', {
      district: districtId,
      win: true,
      tier,
      razed: tier <= 1,
      cost: siegeCost,
      fortified,
      alliedDefense: defenderAllies.length > 0,
    });
    bus.emit('streets', { type: 'sov_breached', gang: g.name, district: districtId, razed: tier <= 1 });
    return { ok: true, win: true, district: districtId, razed: tier <= 1, newTier: tier - 1,
      sovPoints: points, cost: siegeCost, coalitionAssist, warBreach: warBreachEntry, ...(hotLootDrop ? { hotLootDrop } : {}) };
  }
  ch.health = Math.max(1, Number(ch.health) - SOV.SIEGE_FAIL_DMG);
  await h.track(client, ch.account_id, 'sov_siege', {
    district: districtId,
    win: false,
    tier,
    cost: siegeCost,
    fortified,
    alliedDefense: defenderAllies.length > 0,
    coalitionAssist,
    warBreach: warBreachEntry,
  });
  return { ok: true, win: false, district: districtId, dmg: SOV.SIEGE_FAIL_DMG, cost: siegeCost,
    fortified, alliedDefense: defenderAllies.length > 0, coalitionAssist, warBreach: warBreachEntry };
}

export async function sovBoard(client: PoolClientLike, h: ActionContext) {
  const rows = (await client.query(
    `SELECT s.*, g.name AS gang_name, g.tag AS gang_tag FROM sov_structures s
       LEFT JOIN gangs g ON g.id = s.gang_id ORDER BY s.district_id`)).rows;
  const rawOverext = h.owned.gangId ? await overextMult(client, h.owned.gangId) : 1;
  const champMult = h.owned.gangId ? await championUpkeepMult(client, h.owned.gangId) : 1;
  const mult = rawOverext * champMult;
  const myGang = h.owned.gangId
    ? (await client.query('SELECT sov_points, COALESCE(season_crowns, 0) AS season_crowns FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0] : null;
  const myCd = h.owned.gangId ? Object.fromEntries((await client.query(
    'SELECT district_id, cd_until FROM sov_siege_cooldowns WHERE gang_id=$1', [h.owned.gangId])).rows
    .map((r: DomainValue) => [r.district_id, r.cd_until])) : {};
  return {
    structures: rows.map((s: DomainValue) => {
      const tier = Number(s.tier);
      const t = tierOf(s);
      const cd = myCd[s.district_id];
      const fort = isFortified(s);
      const breached = isBreached(s);
      const effGarrison = fort ? Math.round(Number(t.garrison) * (1 + SOV_FORTIFY_RESIST_PCT / 100)) : t.garrison;
      return {
        district: s.district_id, gang: s.gang_name, tag: s.gang_tag, holderTag: s.gang_tag,
        mine: s.gang_id === h.owned.gangId,
        tier, name: t.name, tierName: t.name, garrison: effGarrison, garrisonBonus: effGarrison,
        fortified: fort,
        fortifiedSeconds: fort ? Math.max(0, Math.floor((new Date(String(s.siege_cd_until)).getTime() - Date.now()) / 1000)) : 0,
        fortifyCost: Math.max(1, Math.round(Number(t.upkeepPerDay) * 0.5)),
        resistPct: fort ? SOV_FORTIFY_RESIST_PCT : 0,
        breached,
        breachSeconds: breached ? Math.max(0, Math.floor((new Date(String(s.breach_until)).getTime() - Date.now()) / 1000)) : 0,
        breachGang: breached ? (s.breach_gang || null) : null,
        windowHour: Number(s.window_hour), windowH: SOV.WINDOW_H,
        windowOpen: windowOpen(s), vulnerable: windowOpen(s), crumbling: crumbling(s),
        nextTier: tier < SOV.TIERS.length ? { name: SOV.TIERS[tier].name, cost: SOV.TIERS[tier].cost } : null,
        upkeepOwed: s.gang_id === h.owned.gangId ? upkeepOwed(s, mult) : undefined,
        incomePerDay: t.incomePerDay,   // TIER-4 §C
        incomeOwed: s.gang_id === h.owned.gangId ? incomeOwed(s) : undefined,
        siegeCost: Math.max(SOV.SIEGE_COST, Math.floor(Number(t.cost) * SOV.SIEGE_COST_BPS / 10000)),
        siegeCdSeconds: cd && new Date(cd) > new Date() ? Math.floor((new Date(cd).getTime() - Date.now()) / 1000) : 0,
      };
    }),
    family: myGang ? { points: Number(myGang.sov_points || 0), rank: sovRankOf(myGang.sov_points || 0).name, seasonCrowns: Number(myGang.season_crowns || 0) } : null,
    tiers: SOV.TIERS, siegeCost: SOV.SIEGE_COST, buildCost: SOV.TIERS[0].cost,
    overextensionPct: Math.round((rawOverext - 1) * 100),
    championUpkeepDiscountPct: champMult < 1 ? Math.round((1 - champMult) * 100) : 0,
  };
}

export async function sovLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    'SELECT name, tag, sov_points FROM gangs WHERE sov_points > 0 ORDER BY sov_points DESC LIMIT 20')).rows;
  return { families: rows.map((g: DomainValue) => ({ name: g.name, tag: g.tag, points: Number(g.sov_points), rank: sovRankOf(g.sov_points).name })) };
}
