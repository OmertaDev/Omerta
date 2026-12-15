import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// ═══ FIVE PILLARS #3 — SOVEREIGNTY (the EVE layer): turf you fight to KEEP ═══
import { GameError, bus } from './game.ts';
import { SOV, sovRankOf, cityHourOf, DISTRICTS, jailed, hospitalized, safeHoused, witproActive, usd, art , coolLeft, coolWait } from './rules.ts';
import { assertNoPendingTruceOffer, recordInfrastructureWarPoints } from './social/shared.ts';
import { pactActive } from './diplomacy.ts';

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
export const windowOpen = (s: DomainValue, now = Date.now()) => {
  if (process.env.SOV_WINDOW_OPEN === 'on') return true;   // TEST-ONLY (the SEARCH_MS knob precedent)
  const hr = cityHourOf(now).hour;
  const start = Number(s.window_hour);
  return ((hr - start + 24) % 24) < SOV.WINDOW_H;
};

async function overextMult(client: PoolClientLike, gangId: DomainValue) {
  const held = Number((await client.query('SELECT COUNT(*) c FROM districts WHERE holder_gang=$1', [gangId])).rows[0].c);
  return 1 + (SOV.OVEREXT_BPS / 10000) * Math.max(0, held - 1);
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
  return tierOf(s).garrison;
}

export async function razeSov(client: PoolClientLike, districtId: DomainValue) {
  const r = await client.query('DELETE FROM sov_structures WHERE district_id=$1', [districtId]);
  await client.query('DELETE FROM sov_siege_cooldowns WHERE district_id=$1', [districtId]);
  return r.rowCount > 0;
}
export async function dissolveSov(client: PoolClientLike, gangId: DomainValue) {
  await client.query(
    `WITH razed AS (DELETE FROM sov_structures WHERE gang_id=$1 RETURNING district_id)
     DELETE FROM sov_siege_cooldowns WHERE gang_id=$1 OR district_id IN (SELECT district_id FROM razed)`,
    [gangId],
  );
}

export async function buildSov(ch: CharacterRecord, districtId: DomainValue, windowHour: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Sovereignty is family business.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss raises walls.');
  if (jailed(ch)) throw new GameError('jailed', 'Not from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', "You can't raise walls from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You can't raise walls from witness protection.");
  if (!DISTRICTS.find((d: DomainValue) => d.id === districtId)) throw new GameError('bad_district', 'No such district.');
  const wh = Number(windowHour);
  if (!Number.isInteger(wh) || wh < 0 || wh > 23) throw new GameError('bad_window', 'Pick the vulnerability hour (0–23 UTC).');
  const d = (await client.query('SELECT holder_gang FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (!isCommandRole(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss raises walls.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  if (d?.holder_gang !== h.owned.gangId) throw new GameError('not_yours', 'You can only build on turf your family holds.');
  const existing = (await client.query('SELECT 1 FROM sov_structures WHERE district_id=$1', [districtId])).rows[0];
  if (existing) throw new GameError('exists', 'A stronghold already stands there.');
  const cost = SOV.TIERS[0].cost;
  if (Number(g.treasury) < cost) throw new GameError('treasury', `${art(SOV.TIERS[0].name, 'An')} takes ${usd(cost)} from the treasury.`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [g.id, cost]);
  await client.query('INSERT INTO sov_structures (district_id, gang_id, tier, window_hour) VALUES ($1,$2,1,$3)',
    [districtId, g.id, wh]);
  await h.ledger(client, { currency: 'cash', amount: -cost, reason: 'sov:build', counterparty: g.id });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - cost;
  bus.emit('streets', { type: 'sov_built', gang: g.name, district: districtId });
  return { ok: true, district: districtId, tier: 1, name: SOV.TIERS[0].name, windowHour: wh, cost };
}

export async function upgradeSov(ch: CharacterRecord, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || !canCommand(h)) throw new GameError('rank', 'Only the boss or underboss raises walls.');
  if (jailed(ch)) throw new GameError('jailed', 'Not from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', "You can't run the family's books from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You can't run the family's books from witness protection.");
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (!isCommandRole(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss raises walls.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const s = (await client.query('SELECT * FROM sov_structures WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!s || s.gang_id !== h.owned.gangId) throw new GameError('not_yours', 'No stronghold of yours there.');
  if (crumbling(s)) throw new GameError('crumbling', 'The walls are crumbling — settle the upkeep first.');
  const tier = Number(s.tier);
  if (tier >= SOV.TIERS.length) throw new GameError('maxed', 'The citadel is as tall as walls go.');
  const cost = SOV.TIERS[tier].cost;
  const mult = await overextMult(client, g.id);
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
  return { ok: true, district: districtId, tier: tier + 1, name: SOV.TIERS[tier].name, cost, settledIncome: oldIncome, settledUpkeep: oldUpkeep };
}

export async function paySovUpkeep(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || !canCommand(h)) throw new GameError('rank', 'Only the boss or underboss settles the pad.');
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (!isCommandRole(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss settles the pad.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const rows = (await client.query('SELECT * FROM sov_structures WHERE gang_id=$1 ORDER BY district_id FOR UPDATE', [g.id])).rows;
  if (!rows.length) throw new GameError('nothing', 'No walls to keep.');
  const mult = await overextMult(client, g.id);
  let treasury = Number(g.treasury), paid = 0; const settled: DomainValue[] = [];
  for (const s of rows) {
    const owed = upkeepOwed(s, mult);
    if (owed <= 0 || owed > treasury) continue;
    treasury -= owed; paid += owed;
    await client.query('UPDATE sov_structures SET upkeep_at=now() WHERE district_id=$1', [s.district_id]);
    settled.push({ district: s.district_id, paid: owed });
  }
  if (!paid) return { ok: true, paid: 0, overextension: Math.round((mult - 1) * 100), settled: [] };
  await client.query('UPDATE gangs SET treasury=$2 WHERE id=$1', [g.id, treasury]);
  await h.ledger(client, { currency: 'cash', amount: -paid, reason: 'sov:upkeep', counterparty: g.id });
  if (h.owned.gang) h.owned.gang.treasury = treasury;
  return { ok: true, paid, overextension: Math.round((mult - 1) * 100), settled };
}

export async function collectSov(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Sovereignty is family business.');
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
  if (!windowOpen(s)) throw new GameError('window', 'The walls only crack in their vulnerability window.');
  const cd = (await client.query(
    'SELECT cd_until FROM sov_siege_cooldowns WHERE district_id=$1 AND gang_id=$2 FOR UPDATE', [districtId, g.id])).rows[0];
  const wallCool = cd ? coolLeft(cd.cd_until) : 0;
  if (wallCool) throw new GameError('cooldown', `Your family already moved on those walls — ${coolWait(wallCool)} before the next.`, { cooldownSeconds: wallCool });
  const tier = Number(s.tier);
  const tierCost = Number((SOV.TIERS[tier - 1] || SOV.TIERS[0]).cost);
  const siegeCost = Math.max(SOV.SIEGE_COST, Math.floor(tierCost * SOV.SIEGE_COST_BPS / 10000));
  if (Number(g.treasury) < siegeCost) throw new GameError('treasury', `A siege on those walls takes a ${usd(siegeCost)} war chest.`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [g.id, siegeCost]);
  await h.ledger(client, { currency: 'cash', amount: -siegeCost, reason: 'sov:siege', counterparty: g.id });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - siegeCost;
  const atk = Number(ch.muscle) + Number(ch.cunning) / 2;
  let p = Math.max(SOV.SIEGE_MIN_P, Math.min(SOV.SIEGE_MAX_P,
    SOV.SIEGE_BASE_P + atk / SOV.SIEGE_STAT_SCALE - (tier - 1) * SOV.SIEGE_TIER_P));
  const pEff = process.env.SOV_SIEGE_P != null ? Number(process.env.SOV_SIEGE_P) : p; // TEST-ONLY roll knob
  const roll = Math.random();
  const win = roll < pEff;
  await h.rngLog(client, ch.id, `sov:siege:${districtId}`, roll, `${win ? 'breached' : 'repelled'} (P ${pEff.toFixed(3)}, tier ${tier})`);
  const cdUntil = new Date(Date.now() + SOV.SIEGE_CD_MS);
  await client.query(
    `INSERT INTO sov_siege_cooldowns (district_id, gang_id, cd_until) VALUES ($1,$2,$3)
       ON CONFLICT (district_id, gang_id) DO UPDATE SET cd_until=$3`, [districtId, g.id, cdUntil]);
  if (win) {
    const defenderGang = s.gang_id;
    const points = SOV.SOV_POINTS[tier] || 0;
    await client.query('UPDATE gangs SET sov_points=$2 WHERE id=$1', [g.id, Number(g.sov_points || 0) + points]);
    if (tier <= 1) {
      await client.query('DELETE FROM sov_structures WHERE district_id=$1', [districtId]);
      await client.query('DELETE FROM sov_siege_cooldowns WHERE district_id=$1', [districtId]);
    } else {
      await client.query('UPDATE sov_structures SET tier=$2, income_at=now() WHERE district_id=$1', [districtId, tier - 1]);
    }
    if (defenderGang) await recordInfrastructureWarPoints(client, g.id, defenderGang, 5);
    bus.emit('streets', { type: 'sov_breached', gang: g.name, district: districtId, razed: tier <= 1 });
    return { ok: true, win: true, district: districtId, razed: tier <= 1, newTier: tier - 1,
      sovPoints: points, cost: siegeCost };
  }
  ch.health = Math.max(1, Number(ch.health) - SOV.SIEGE_FAIL_DMG);
  return { ok: true, win: false, district: districtId, dmg: SOV.SIEGE_FAIL_DMG, cost: siegeCost };
}

export async function sovBoard(client: PoolClientLike, h: ActionContext) {
  const rows = (await client.query(
    `SELECT s.*, g.name AS gang_name, g.tag AS gang_tag FROM sov_structures s
       LEFT JOIN gangs g ON g.id = s.gang_id ORDER BY s.district_id`)).rows;
  const mult = h.owned.gangId ? await overextMult(client, h.owned.gangId) : 1;
  const myGang = h.owned.gangId
    ? (await client.query('SELECT sov_points FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0] : null;
  const myCd = h.owned.gangId ? Object.fromEntries((await client.query(
    'SELECT district_id, cd_until FROM sov_siege_cooldowns WHERE gang_id=$1', [h.owned.gangId])).rows
    .map((r: DomainValue) => [r.district_id, r.cd_until])) : {};
  return {
    structures: rows.map((s: DomainValue) => {
      const tier = Number(s.tier);
      const t = tierOf(s);
      const cd = myCd[s.district_id];
      return {
        district: s.district_id, gang: s.gang_name, tag: s.gang_tag, holderTag: s.gang_tag,
        mine: s.gang_id === h.owned.gangId,
        tier, name: t.name, tierName: t.name, garrison: t.garrison, garrisonBonus: t.garrison,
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
    family: myGang ? { points: Number(myGang.sov_points || 0), rank: sovRankOf(myGang.sov_points || 0).name } : null,
    tiers: SOV.TIERS, siegeCost: SOV.SIEGE_COST, buildCost: SOV.TIERS[0].cost,
    overextensionPct: Math.round((mult - 1) * 100),
  };
}

export async function sovLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    'SELECT name, tag, sov_points FROM gangs WHERE sov_points > 0 ORDER BY sov_points DESC LIMIT 20')).rows;
  return { families: rows.map((g: DomainValue) => ({ name: g.name, tag: g.tag, points: Number(g.sov_points), rank: sovRankOf(g.sov_points).name })) };
}
