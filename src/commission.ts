import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE COMMISSION (design: omerta-commission-design.md). The top-SEATS families by standing vote
import crypto from 'node:crypto';
import { GameError, bus, gainRespect, ledger } from './game.ts';
import { COMMISSION, COMMISSION_ORDINANCES, COMMISSION_STIPEND, ordinanceOf, decreeOf, weekOf, dayOf, seasonIdxOf, statesmanRankOf, TICKER_BALLOT, jailed, hospitalized, safeHoused, witproActive, usd, coolLeft, coolWait, dynastyCrownPerksOf } from './rules.ts';
import { approvedStockTokenCatalog } from './stockcatalog.ts';
import { referendumBoard } from './referendum.ts';
import { assertNoPendingTruceOffer } from './social/shared.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';

const COMMISSION_VOTE_RESPECT = 35;
const COMMISSION_ORDINANCE_RESPECT = 25;

const ORDINANCE_PROVISIONAL_CHANGE_CD_MS = 12 * 3600 * 1000;

function parseStrictInt(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? n : null;
    }
  }
  return null;
}

function assertCommissionActor(ch: CharacterRecord, verb: string) {
  if (jailed(ch)) throw new GameError('jailed', `Cannot ${verb} from lockup.`);
  if (hospitalized(ch)) throw new GameError('hosp', `Recover from the hospital before you ${verb}.`);
  if (safeHoused(ch)) throw new GameError('safe', `Step out of the safehouse to ${verb}.`);
  if (witproActive(ch)) throw new GameError('witpro', `Cannot ${verb} under witness protection.`);
}

async function lockGangForRole(client: PoolClientLike, ch: CharacterRecord, gangId: DomainValue) {
  const g = (await client.query('SELECT id, treasury, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  const member = (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [gangId, ch.id],
  )).rows[0];
  return { g, role: member?.role || null };
}

const bumpStatecraft = (client: PoolClientLike, accountId: DomainValue, n: DomainValue) =>
  client.query('UPDATE account_persistent SET statecraft = statecraft + $2 WHERE account_id=$1', [accountId, n]);

async function familyCrownVoteBonusMap(db: Queryable, gangIds: readonly string[]): Promise<Record<string, number>> {
  const clean = [...new Set(gangIds.map((g) => String(g || '')).filter(Boolean))];
  if (!clean.length) return {};
  try {
    const rows = (await db.query(
      `SELECT gm.gang_id, COALESCE(MAX(ap.dynasty_crown), 0) AS boss_crown
         FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive
         JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE gm.gang_id = ANY($1::text[]) AND gm.role = 'boss'
        GROUP BY gm.gang_id`,
      [clean],
    )).rows;
    const out: Record<string, number> = {};
    for (const r of rows) {
      const bonus = dynastyCrownPerksOf(r.boss_crown).commissionVoteBonus;
      if (bonus > 0) out[String(r.gang_id)] = bonus;
    }
    return out;
  } catch {
    return {};
  }
}

async function overrideWeightOf(db: Queryable, week: DomainValue) {
  const seats = await seatedGangs(db);
  const vetoGangId = (await db.query('SELECT gang_id FROM commission_vetoes WHERE week=$1', [week])).rows[0]?.gang_id || null;
  const ov = new Set((await db.query('SELECT gang_id FROM commission_overrides WHERE week=$1', [week])).rows.map((r: DomainValue) => String(r.gang_id)));
  if (!ov.size) return 0;
  let w = 0;
  if (seats.length > 0) {
    const stipendMap = Number(week) !== weekOf()
      ? await stipendWeightBonusMap(db, week, seats.map((s) => String(s.id)))
      : null;
    for (let i = 0; i < seats.length; i++) {
      if (vetoGangId && String(seats[i].id) === String(vetoGangId)) continue; // exclude the family that cast the veto
      const stipendBonus = stipendMap ? (stipendMap[String(seats[i].id)] || 0) : Number(seats[i].stipendVoteBonus || 0);
      if (ov.has(String(seats[i].id))) w += (COMMISSION.SEATS - i) + Number(seats[i].crownVoteBonus || 0) + stipendBonus;
    }
    return w;
  }
  // Fallback when season rollover empties live seats: preserve historical override weight from stamped prior-week ballots.
  const priorBallots = await rankedBallots(db, Number(week) - 1);
  for (const b of priorBallots) {
    if (vetoGangId && String(b.gang_id) === String(vetoGangId)) continue;
    if (ov.has(String(b.gang_id))) w += Number(b.weight || 0);
  }
  return w;
}

async function stipendWeightBonusMap(db: Queryable, week: DomainValue, gangIds: readonly string[]): Promise<Record<string, number>> {
  const clean = [...new Set(gangIds.map((g) => String(g || '')).filter(Boolean))];
  if (!clean.length) return {};
  try {
    const rows = (await db.query(
      'SELECT gang_id, weight_bonus FROM commission_stipends WHERE week=$1 AND gang_id = ANY($2::text[]) AND weight_bonus > 0',
      [week, clean],
    )).rows;
    const out: Record<string, number> = {};
    for (const r of rows) out[String(r.gang_id)] = Math.min(COMMISSION_STIPEND.MAX_WEIGHT_BONUS, Math.max(0, Number(r.weight_bonus || 0)));
    return out;
  } catch {
    return {};
  }
}

export async function payCommissionStipend(ch: CharacterRecord, rawAmount: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertCommissionActor(ch, 'pay a Commission stipend');
  if (!h.owned.gangId || (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss')) {
    throw new GameError('rank', 'Only the boss or underboss authorizes Commission lobby stipends.');
  }
  const amount = parseStrictInt(rawAmount);
  if (amount === null || amount < COMMISSION_STIPEND.MIN_CASH || amount > COMMISSION_STIPEND.MAX_CASH) {
    throw new GameError('amount', `Commission stipends run ${usd(COMMISSION_STIPEND.MIN_CASH)}–${usd(COMMISSION_STIPEND.MAX_CASH)}.`);
  }
  const { g, role } = await lockGangForRole(client, ch, h.owned.gangId);
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not lobby the Commission.');
  if (role !== 'boss' && role !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss authorizes Commission lobby stipends.');
  }
  await assertNoPendingTruceOffer(client, g.id);
  if (Number(g.treasury || 0) < amount) {
    throw new GameError('treasury', `Treasury short (${usd(Math.floor(Number(g.treasury || 0)))} on hand; need ${usd(amount)}).`);
  }
  const week = weekOf();
  const season = seasonIdxOf();
  const curRow = (await client.query(
    'SELECT amount FROM commission_stipends WHERE week=$1 AND gang_id=$2 FOR UPDATE',
    [week, g.id],
  )).rows[0];
  const prevAmt = Math.max(0, Math.floor(Number(curRow?.amount || 0)));
  if (prevAmt + amount > COMMISSION_STIPEND.MAX_CASH) {
    throw new GameError('cap', `Weekly stipend cap is ${usd(COMMISSION_STIPEND.MAX_CASH)} (${usd(COMMISSION_STIPEND.MAX_CASH - prevAmt)} remaining this week).`);
  }
  const acctRow = (await client.query(
    "SELECT COALESCE(slot, 0) AS spent FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='commission_stipend_week' AND claim_id='spend' FOR UPDATE",
    [ch.account_id, week],
  )).rows[0];
  const prevAcctAmt = Math.max(0, Math.floor(Number(acctRow?.spent || 0)));
  if (prevAcctAmt + amount > COMMISSION_STIPEND.MAX_CASH) {
    throw new GameError(
      'cap',
      `Weekly account stipend cap is ${usd(COMMISSION_STIPEND.MAX_CASH)} (${usd(Math.max(0, COMMISSION_STIPEND.MAX_CASH - prevAcctAmt))} remaining this week).`,
    );
  }
  const nextAmt = prevAmt + amount;
  const nextAcctAmt = prevAcctAmt + amount;
  const weightBonus = Math.min(COMMISSION_STIPEND.MAX_WEIGHT_BONUS, Math.floor(nextAmt / COMMISSION_STIPEND.STEP_CASH));
  const maxWeeklyStatecraft = Math.floor(COMMISSION_STIPEND.MAX_CASH / 100_000) * 5;
  const prevStatecraftEarned = Math.min(maxWeeklyStatecraft, Math.floor(prevAcctAmt / 100_000) * 5);
  const nextStatecraftEarned = Math.min(maxWeeklyStatecraft, Math.floor(nextAcctAmt / 100_000) * 5);
  const statecraftDelta = Math.max(0, nextStatecraftEarned - prevStatecraftEarned);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [g.id, amount]);
  await ledger(client, { accountId: ch.account_id, currency: 'cash', amount: -amount, reason: 'commission:stipend', counterparty: g.id });
  await client.query(
    `INSERT INTO commission_stipends (week, season, gang_id, amount, weight_bonus, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (week, gang_id) DO UPDATE
       SET amount = $4, weight_bonus = $5, season = $2, updated_at = now()`,
    [week, season, g.id, nextAmt, weightBonus],
  );
  await client.query(
    `INSERT INTO account_daily_claims (account_id, day, scope, claim_id, slot, claimed_at)
     VALUES ($1, $2, 'commission_stipend_week', 'spend', $3, now())
     ON CONFLICT (account_id, day, scope, claim_id) DO UPDATE
       SET slot = $3, claimed_at = now()`,
    [ch.account_id, week, nextAcctAmt],
  );
  if (statecraftDelta > 0) {
    await bumpStatecraft(client, ch.account_id, statecraftDelta);
  }
  await h.track(client, ch.account_id, 'commission_stipend', { gangId: g.id, week, amount, total: nextAmt, weightBonus, statecraftDelta });
  return {
    ok: true,
    op: 'commission_stipend',
    week,
    amount,
    totalWeekAmount: nextAmt,
    accountWeekAmount: nextAcctAmt,
    weightBonus,
    statecraftGained: statecraftDelta,
    treasury: Math.floor(Number(g.treasury || 0)) - amount,
  };
}

export const SEASON_CHAMPION_STANDING_MULT = 1.15;

export const commissionStandingOf = (
  tribute: DomainValue = 0,
  wars: DomainValue = 0,
  districts: DomainValue = 0,
  strongholds: DomainValue = 0,
  seasonCrowns: DomainValue = 0,
  rackets: DomainValue = 0,
  seasonActivity: DomainValue = 0,
  seasonCivic: DomainValue = 0,
) => {
  const t = Math.max(0, Number(tribute) || 0);
  const w = Math.max(0, Number(wars) || 0);
  const d = Math.max(0, Number(districts) || 0);
  const s = Math.max(0, Number(strongholds) || 0);
  const rk = Math.max(0, Number(rackets) || 0);
  const act = Math.max(0, Number(seasonActivity) || 0);
  const civ = Math.max(0, Number(seasonCivic) || 0);
  const taperedTribute = t <= 250000 ? t : 250000 + Math.floor(Math.sqrt(t - 250000) * 500);
  const taperedWars = w <= 5 ? 10000 * w : 50000 + Math.floor(Math.sqrt(w - 5) * 10000);
  const base = taperedTribute + taperedWars + 40000 * d + 20000 * s + 15000 * rk + act + civ;
  return Number(seasonCrowns || 0) > 0 ? Math.round(base * SEASON_CHAMPION_STANDING_MULT) : base;
};

export async function seatedGangs(db: Queryable) {
  const curSeason = seasonIdxOf();
  const rows = (await db.query(
    `SELECT g.id, g.name, g.tag, g.season_tribute, g.season_wars, COALESCE(g.season_crowns, 0) AS season_crowns,
            COALESCE(g.season_monument_built, 0) AS season_monument_built,
            COALESCE(g.season_cartel_damage, 0) AS season_cartel_damage,
            (g.season_tribute + 10000 * g.season_wars)::text AS raw_standing,
            (SELECT COUNT(*) FROM districts d WHERE d.holder_gang = g.id) AS districts_held,
            (SELECT COUNT(*) FROM sov_structures s WHERE s.gang_id = g.id) AS strongholds_held,
            (SELECT COUNT(*) FROM territory_rackets tr WHERE tr.owner_gang = g.id) AS rackets_held,
            COALESCE((
              SELECT SUM(COALESCE(c.season_kills, 0) * 500)
                FROM gang_members gm
                JOIN characters c ON c.id = gm.character_id AND c.alive AND c.season = $1
               WHERE gm.gang_id = g.id
            ), 0) AS season_member_activity,
            CASE WHEN g.season <= $1 THEN COALESCE((
              SELECT SUM(mc.contributed)
                FROM megaproject_contributions mc
                JOIN megaprojects mp ON mp.id = mc.project_id AND mp.status = 'building'
                JOIN characters c ON c.account_id = mc.account_id AND c.alive
                JOIN gang_members gm ON gm.character_id = c.id
               WHERE gm.gang_id = g.id
            ), 0) ELSE 0 END AS active_monument_contrib,
            COALESCE((
              SELECT SUM(cs.amount)
                FROM commission_stipends cs
               WHERE cs.gang_id = g.id AND cs.season = $1
            ), 0) AS season_stipend_cash
       FROM gangs g
      WHERE NOT g.npc_flag`,
    [curSeason],
  )).rows;
  const ranked = rows
    .map((r: DomainValue) => {
      const districts = Number(r.districts_held || 0);
      const strongholds = Number(r.strongholds_held || 0);
      const rackets = Number(r.rackets_held || 0);
      const seasonActivity = Number(r.season_member_activity || 0);
      const seasonMonument = Math.max(
        Number(r.season_monument_built || 0),
        Number(r.active_monument_contrib || 0),
      );
      const seasonCartel = Number(r.season_cartel_damage || 0);
      const seasonStipend = Math.max(0, Math.floor(Number(r.season_stipend_cash || 0)));
      const seasonCivic = (seasonMonument > 0 ? Math.floor(Math.sqrt(seasonMonument / 1000) * 1000) : 0)
        + (seasonCartel > 0 ? Math.floor(Math.sqrt(seasonCartel) * 50) : 0)
        + Math.floor(seasonStipend / 20);
      const seasonCrowns = Math.max(0, Math.floor(Number(r.season_crowns || 0)));
      const rawStanding = String(r.raw_standing ?? r.standing ?? '0').replace(/\..*$/, '');
      const standing = r.season_tribute === undefined && r.standing !== undefined
        ? Number(r.standing)
        : commissionStandingOf(r.season_tribute, r.season_wars, districts, strongholds, seasonCrowns, rackets, seasonActivity, seasonCivic);
      return {
        id: r.id,
        name: r.name,
        tag: r.tag,
        standing,
        rawStanding,
        districts,
        strongholds,
        rackets,
        seasonCivic,
        seasonCrowns,
        championStandingBonus: seasonCrowns > 0,
        crownVoteBonus: 0,
      };
    })
    .filter((r: DomainValue) => r.standing > 0 || BigInt(r.rawStanding || '0') > 0n)
    .sort((a: DomainValue, b: DomainValue) => {
      if (b.standing !== a.standing) return b.standing - a.standing;
      const rawA = BigInt(a.rawStanding || '0');
      const rawB = BigInt(b.rawStanding || '0');
      if (rawB !== rawA) return rawB > rawA ? 1 : -1;
      return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0);
    })
    .slice(0, COMMISSION.SEATS);
  const bonusMap = await familyCrownVoteBonusMap(db, ranked.map((s) => String(s.id)));
  const stipendMap = await stipendWeightBonusMap(db, weekOf(), ranked.map((s) => String(s.id)));
  return ranked.map((s) => ({
    ...s,
    crownVoteBonus: bonusMap[String(s.id)] || 0,
    stipendVoteBonus: stipendMap[String(s.id)] || 0,
  }));
}

interface SeatedGangSummary {
  id: unknown;
  standing: number;
  crownVoteBonus: number;
  stipendVoteBonus?: number;
}

async function rankSeatIntersectedBallots<T extends { gang_id: unknown; standing: number }>(
  db: Queryable,
  rows: readonly T[],
  { isHistorical, seats: preloadedSeats, includeCrownBonus = true, stipendWeek }: { isHistorical: boolean; seats?: readonly SeatedGangSummary[]; includeCrownBonus?: boolean; stipendWeek?: DomainValue },
): Promise<Array<T & { crownVoteBonus: number; stipendVoteBonus: number; weight: number }>> {
  if (!rows.length) return [];
  const seats = preloadedSeats ?? await seatedGangs(db);
  if (seats.length > 0) {
    const stipendMap = stipendWeek !== undefined && Number(stipendWeek) !== weekOf()
      ? await stipendWeightBonusMap(db, stipendWeek, seats.map((s) => String(s.id)))
      : null;
    const seatByGang = new Map<string, { seatIdx: number; standing: number; crownVoteBonus: number; stipendVoteBonus: number; weight: number }>();
    for (let i = 0; i < seats.length; i++) {
      const s = seats[i];
      const crownBonus = includeCrownBonus ? Number(s.crownVoteBonus || 0) : 0;
      const stipendBonus = stipendWeek !== undefined
        ? (stipendMap ? (stipendMap[String(s.id)] || 0) : Number(s.stipendVoteBonus || 0))
        : 0;
      seatByGang.set(String(s.id), {
        seatIdx: i,
        standing: Number(s.standing),
        crownVoteBonus: crownBonus,
        stipendVoteBonus: stipendBonus,
        weight: (COMMISSION.SEATS - i) + crownBonus + stipendBonus,
      });
    }
    return rows
      .filter((r) => seatByGang.has(String(r.gang_id)))
      .map((r) => {
        const seat = seatByGang.get(String(r.gang_id))!;
        return {
          ...r,
          standing: seat.standing,
          crownVoteBonus: seat.crownVoteBonus,
          stipendVoteBonus: seat.stipendVoteBonus,
          weight: seat.weight,
          _seatIdx: seat.seatIdx,
        };
      })
      .sort((a, b) => a._seatIdx - b._seatIdx)
      .map(({ _seatIdx: _drop, ...rest }) => rest as unknown as T & { crownVoteBonus: number; stipendVoteBonus: number; weight: number });
  }
  if (!isHistorical) return [];
  // Season-rollover fallback: when live seats are momentarily empty at the start of a new season,
  // preserve the prior week's enacted ballot order among still-living non-NPC families.
  const gangIds = [...new Set(rows.map((r) => String(r.gang_id)))];
  const liveNonNpc = new Set<string>(
    (await db.query('SELECT id FROM gangs WHERE id = ANY($1::text[]) AND NOT npc_flag', [gangIds])).rows
      .map((g: { id?: unknown }) => String(g.id)),
  );
  const top = rows
    .filter((r) => liveNonNpc.has(String(r.gang_id)))
    .sort((a, b) => b.standing - a.standing || String(a.gang_id).localeCompare(String(b.gang_id)))
    .slice(0, COMMISSION.SEATS);
  const bonusMap = includeCrownBonus ? await familyCrownVoteBonusMap(db, top.map((r) => String(r.gang_id))) : {};
  const stipendMap = stipendWeek !== undefined
    ? await stipendWeightBonusMap(db, stipendWeek, top.map((r) => String(r.gang_id)))
    : {};
  return top.map((r, i) => ({
    ...r,
    crownVoteBonus: bonusMap[String(r.gang_id)] || 0,
    stipendVoteBonus: stipendMap[String(r.gang_id)] || 0,
    weight: (COMMISSION.SEATS - i) + (bonusMap[String(r.gang_id)] || 0) + (stipendMap[String(r.gang_id)] || 0),
  }));
}

async function rankedBallots(db: Queryable, week: DomainValue, seats?: readonly SeatedGangSummary[]) {
  const rows = (await db.query('SELECT gang_id, decree, standing FROM commission_votes WHERE week=$1', [week])).rows
    .map((r: DomainValue) => ({ gang_id: r.gang_id, decree: r.decree, standing: Number(r.standing) }));
  return rankSeatIntersectedBallots(db, rows, { isHistorical: Number(week) < weekOf(), seats, stipendWeek: week });
}

export async function tallyWinner(db: Queryable, week: DomainValue) {
  let ballots = await rankedBallots(db, week);
  const proposed = new Set((await db.query('SELECT decree FROM commission_proposals WHERE week=$1', [week])).rows.map((r: DomainValue) => r.decree));
  if (proposed.size) ballots = ballots.filter((b: DomainValue) => proposed.has(b.decree));
  if (!ballots.length) return null;
  const tally: DomainRow = {};
  for (const b of ballots) tally[b.decree] = (tally[b.decree] || 0) + b.weight;
  const sorted = Object.entries(tally).map(([decree, n]: DomainValue) => ({ decree, n })).sort((a: DomainValue, b: DomainValue) => b.n - a.n);
  if (sorted.length > 1 && sorted[0].n === sorted[1].n) return null; // the Commission deadlocked
  return decreeOf(sorted[0].decree);
}

const PROVISIONAL_NPC_DECREES = Object.freeze(['open_season', 'amnesty', 'lockdown', 'open_roads', 'blood_oath']);

async function provisionalNpcDecree(db: Queryable, voteWeek: DomainValue) {
  // Wave 12: When zero player families cast ballots in voteWeek AND NPC families exist in the city,
  // the three NPC families enact a deterministic weekly provisional decree so the city is never
  // stuck in permanent Deadlock. Any single player ballot (or tie) takes precedence over NPC voting.
  const hasAnyVotes = Boolean((await db.query(
    'SELECT 1 FROM commission_votes WHERE week=$1 LIMIT 1',
    [voteWeek],
  )).rows[0]);
  if (hasAnyVotes) return null;
  const npcCount = Number((await db.query(
    'SELECT COUNT(*)::int AS n FROM gangs WHERE npc_flag',
  )).rows[0]?.n || 0);
  if (npcCount <= 0) return null;
  const w = Math.floor(Number(voteWeek || 0));
  const idx = ((w % PROVISIONAL_NPC_DECREES.length) + PROVISIONAL_NPC_DECREES.length) % PROVISIONAL_NPC_DECREES.length;
  const base = decreeOf(PROVISIONAL_NPC_DECREES[idx]);
  if (!base) return null;
  return {
    ...base,
    provisional: true,
    provisionalBloc: 'NPC Families (Anselmi · Calabrese · Vaccaro)',
  };
}

export async function activeDecree(db: Queryable, week = weekOf()) {
  const winner = (await tallyWinner(db, week - 1)) || (await provisionalNpcDecree(db, week - 1));
  if (!winner) return null;
  if ((await db.query('SELECT 1 FROM commission_vetoes WHERE week=$1', [week])).rows[0]) {
    if ((await overrideWeightOf(db, week)) < COMMISSION.OVERRIDE_WEIGHT) return null;
  }
  return winner;
}

const ordinanceTableConfirmed = new WeakSet<object>();

async function ordinanceVotesTableExists(db: Queryable) {
  if (db && typeof db === 'object' && ordinanceTableConfirmed.has(db)) return true;
  const row = (await db.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='commission_ordinance_votes'")).rows[0];
  if (row && db && typeof db === 'object') ordinanceTableConfirmed.add(db);
  return !!row;
}

function resolveOrdinanceFromBallots(ballots: DomainValue[], { minTotalWeight = 1 }: DomainValue = {}) {
  const totalWeight = ballots.reduce((s: DomainValue, b: DomainValue) => s + b.weight, 0);
  if (!ballots.length || totalWeight < minTotalWeight) return null;
  const tally: DomainRow = {};
  for (const b of ballots) tally[b.ordinance] = (tally[b.ordinance] || 0) + b.weight;
  const sorted = Object.entries(tally).map(([ordinance, n]: DomainValue) => ({ ordinance, n })).sort((a: DomainValue, b: DomainValue) => b.n - a.n);
  if (sorted.length > 1 && sorted[0].n === sorted[1].n) return null;
  return ordinanceOf(sorted[0].ordinance);
}

async function rankedOrdinanceBallots(db: Queryable, week: DomainValue, seats?: readonly SeatedGangSummary[]) {
  if (!(await ordinanceVotesTableExists(db))) return [];
  const rows = (await db.query(
    'SELECT gang_id, ordinance, standing FROM commission_ordinance_votes WHERE week=$1', [week])).rows
    .map((r: DomainValue) => ({ gang_id: r.gang_id, ordinance: r.ordinance, standing: Number(r.standing) }));
  return rankSeatIntersectedBallots(db, rows, { isHistorical: Number(week) < weekOf(), seats, stipendWeek: week });
}

async function tallyOrdinance(db: Queryable, week: DomainValue, { minTotalWeight = 1, seats }: { minTotalWeight?: number; seats?: readonly SeatedGangSummary[] } = {}) {
  return resolveOrdinanceFromBallots(await rankedOrdinanceBallots(db, week, seats), { minTotalWeight });
}

export async function activeOrdinance(db: Queryable, week = weekOf()) {
  if (!(await ordinanceVotesTableExists(db))) return null;
  const rows = (await db.query(
    'SELECT week, gang_id, ordinance, standing FROM commission_ordinance_votes WHERE week IN ($1, $2)',
    [week - 1, week],
  )).rows;
  if (!rows.length) return null;
  const seats = await seatedGangs(db);
  const priorRows = rows
    .filter((r: DomainValue) => Number(r.week) === Number(week) - 1)
    .map((r: DomainValue) => ({ gang_id: r.gang_id, ordinance: r.ordinance, standing: Number(r.standing) }));
  const priorBallots = await rankSeatIntersectedBallots(db, priorRows, { isHistorical: true, seats, stipendWeek: Number(week) - 1 });
  const prior = resolveOrdinanceFromBallots(priorBallots);
  if (prior) return prior;
  const curRows = rows
    .filter((r: DomainValue) => Number(r.week) === Number(week))
    .map((r: DomainValue) => ({ gang_id: r.gang_id, ordinance: r.ordinance, standing: Number(r.standing) }));
  if (!curRows.length) return null;
  const curBallots = await rankSeatIntersectedBallots(db, curRows, { isHistorical: Number(week) < weekOf(), seats, stipendWeek: week });
  const minTotalWeight = seats.length === 1 ? COMMISSION.SEATS : 6;
  return resolveOrdinanceFromBallots(curBallots, { minTotalWeight });
}

export async function castOrdinanceVote(ch: CharacterRecord, ordinanceId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss')) {
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  }
  assertCommissionActor(ch, 'vote on a city ordinance');
  const { role: liveRole } = await lockGangForRole(client, ch, h.owned.gangId);
  if (liveRole !== 'boss' && liveRole !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  }
  const ord = ordinanceOf(ordinanceId);
  if (!ord) throw new GameError('bad_ordinance', 'No such city ordinance before the Commission.');
  const seats = await seatedGangs(client);
  const seatIdx = seats.findIndex((s: DomainValue) => s.id === h.owned.gangId);
  if (seatIdx < 0) {
    throw new GameError('no_seat', `The Commission seats the top ${COMMISSION.SEATS} families. Earn the standing.`);
  }
  const standing = Number(seats[seatIdx].standing);
  const week = weekOf();
  const priorActive = await tallyOrdinance(client, week - 1, { seats });
  const existingOrdVote = (await client.query(
    'SELECT ordinance, updated_at FROM commission_ordinance_votes WHERE week=$1 AND gang_id=$2 FOR UPDATE',
    [week, h.owned.gangId],
  )).rows[0];
  const lastAcctProv = !priorActive
    ? (await client.query(
      `SELECT claim_id, claimed_at
         FROM account_daily_claims
        WHERE account_id=$1 AND day=$2 AND scope='commission_ordinance_prov'
        ORDER BY claimed_at DESC
        LIMIT 1`,
      [ch.account_id, week],
    )).rows[0] as { claim_id?: string; claimed_at?: string | Date } | undefined
    : undefined;
  if (!priorActive && existingOrdVote && existingOrdVote.ordinance !== ord.id && existingOrdVote.updated_at) {
    const cd = coolLeft(new Date(existingOrdVote.updated_at).getTime() + ORDINANCE_PROVISIONAL_CHANGE_CD_MS);
    if (cd > 0) {
      throw new GameError(
        'cooldown',
        `While the provisional city ordinance is active, your family can switch its vote again in ${coolWait(cd)}.`,
        { cooldownSeconds: cd },
      );
    }
  }
  if (!priorActive && lastAcctProv && lastAcctProv.claim_id !== ord.id && lastAcctProv.claimed_at) {
    const cd = coolLeft(new Date(lastAcctProv.claimed_at).getTime() + ORDINANCE_PROVISIONAL_CHANGE_CD_MS);
    if (cd > 0) {
      throw new GameError(
        'cooldown',
        `While the provisional city ordinance is active, you can switch your vote again in ${coolWait(cd)}.`,
        { cooldownSeconds: cd },
      );
    }
  }
  await client.query(
    `INSERT INTO commission_ordinance_votes (week, gang_id, ordinance, standing, updated_at)
     VALUES ($1,$2,$3,$4,now())
     ON CONFLICT (week, gang_id) DO UPDATE SET ordinance=$3, standing=$4, updated_at=now()`,
    [week, h.owned.gangId, ord.id, standing],
  );
  if (!priorActive && (!lastAcctProv || lastAcctProv.claim_id !== ord.id)) {
    await client.query(
      `INSERT INTO account_daily_claims (account_id, day, scope, claim_id, claimed_at)
       VALUES ($1,$2,'commission_ordinance_prov',$3,now())
       ON CONFLICT (account_id, day, scope, claim_id) DO UPDATE SET claimed_at = now()`,
      [ch.account_id, week, ord.id],
    );
  }
  const firstOrdinanceVoteThisWeek = !existingOrdVote
    && await takeAccountDailyClaim(client, ch.account_id, week, 'commission_ordinance_week', 'reward');
  const statesmanRespectGained = firstOrdinanceVoteThisWeek ? COMMISSION_ORDINANCE_RESPECT : 0;
  if (firstOrdinanceVoteThisWeek) {
    await bumpStatecraft(client, ch.account_id, 1);
    gainRespect(h, ch, statesmanRespectGained);
  }
  const minTotalWeight = seats.length === 1 ? COMMISSION.SEATS : 6;
  const provisionalActive = !priorActive && !!(await tallyOrdinance(client, week, { minTotalWeight, seats }));
  bus.emit(`gang:${h.owned.gangId}`, { type: 'ordinance_vote', ordinance: ord.id });
  await h.track(client, ch.account_id, 'ordinance_vote', { ordinance: ord.id, week, standing, statesmanRespectGained });
  const crownVoteBonus = Number(seats[seatIdx].crownVoteBonus || 0);
  const stipendVoteBonus = Number(seats[seatIdx].stipendVoteBonus || 0);
  return {
    ok: true,
    week,
    ordinanceId: ord.id,
    name: ord.name,
    weight: (COMMISSION.SEATS - seatIdx) + crownVoteBonus + stipendVoteBonus,
    ...(crownVoteBonus > 0 ? { crownVoteBonus } : {}),
    ...(stipendVoteBonus > 0 ? { stipendVoteBonus } : {}),
    statesmanRespectGained,
    takesEffectWeek: provisionalActive ? week : week + 1,
  };
}

export async function ordinanceBoard(pool: DbPool) {
  const week = weekOf();
  const ballots = await rankedOrdinanceBallots(pool, week);
  const provisional = Object.fromEntries(ballots.map((b: DomainValue) => [b.gang_id, b.weight]));
  const votes = (await pool.query(
    `SELECT v.ordinance, v.standing, v.gang_id, g.name, g.tag
       FROM commission_ordinance_votes v
       JOIN gangs g ON g.id = v.gang_id
      WHERE v.week=$1`,
    [week],
  )).rows;
  const active = await activeOrdinance(pool, week);
  return {
    week,
    active,
    catalog: COMMISSION_ORDINANCES,
    votes: votes.map((v: DomainValue) => ({
      family: v.name,
      tag: v.tag,
      ordinanceId: v.ordinance,
      name: ordinanceOf(v.ordinance)?.name || v.ordinance,
      standing: Number(v.standing),
      weight: provisional[v.gang_id] || 0,
    })),
    seatsCount: COMMISSION.SEATS,
  };
}

export async function castVote(ch: CharacterRecord, decreeId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss'))
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  assertCommissionActor(ch, 'vote at the Commission');
  const { role: liveRole } = await lockGangForRole(client, ch, h.owned.gangId);
  if (liveRole !== 'boss' && liveRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  if (!decreeOf(decreeId)) throw new GameError('bad_decree', 'No such motion before the Commission.');
  const seats = await seatedGangs(client);
  const seatIdx = seats.findIndex((s: DomainValue) => s.id === h.owned.gangId);
  if (seatIdx < 0)
    throw new GameError('no_seat', `The Commission seats the top ${COMMISSION.SEATS} families. Earn the standing.`);
  const standing = Number(seats[seatIdx].standing);
  const week = weekOf();
  const upd = await client.query('UPDATE commission_votes SET decree=$3, standing=$4 WHERE week=$1 AND gang_id=$2',
    [week, h.owned.gangId, decreeId, standing]);
  let statesmanRespectGained = 0;
  if (!upd.rowCount) {
    try {
      await client.query('INSERT INTO commission_votes (week, gang_id, decree, standing) VALUES ($1,$2,$3,$4)',
        [week, h.owned.gangId, decreeId, standing]);
      if (await takeAccountDailyClaim(client, ch.account_id, week, 'commission_vote_week', 'reward')) {
        await bumpStatecraft(client, ch.account_id, COMMISSION.STATECRAFT_VOTE);
        statesmanRespectGained = COMMISSION_VOTE_RESPECT;
        gainRespect(h, ch, statesmanRespectGained);
      }
    } catch { throw new GameError('again', 'The family just spoke — cast again to change the vote.'); }
  }
  bus.emit(`gang:${h.owned.gangId}`, { type: 'commission_vote', decree: decreeId });
  await h.track(client, ch.account_id, 'commission_vote', { decree: decreeId, week, standing, statesmanRespectGained });
  const crownVoteBonus = Number(seats[seatIdx].crownVoteBonus || 0);
  const stipendVoteBonus = Number(seats[seatIdx].stipendVoteBonus || 0);
  return {
    ok: true,
    week,
    decree: decreeId,
    weight: (COMMISSION.SEATS - seatIdx) + crownVoteBonus + stipendVoteBonus,
    ...(crownVoteBonus > 0 ? { crownVoteBonus } : {}),
    ...(stipendVoteBonus > 0 ? { stipendVoteBonus } : {}),
    statesmanRespectGained,
    takesEffectWeek: week + 1,
  };
}

export async function proposeDecree(ch: CharacterRecord, decreeId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss'))
    throw new GameError('rank', 'Only the boss or underboss moves a motion for the family.');
  assertCommissionActor(ch, 'propose a Commission decree');
  const { g, role: liveRole } = await lockGangForRole(client, ch, h.owned.gangId);
  if (liveRole !== 'boss' && liveRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss moves a motion for the family.');
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  if (!decreeOf(decreeId)) throw new GameError('bad_decree', 'No such motion before the Commission.');
  const seats = await seatedGangs(client);
  if (!seats.some((s: DomainValue) => s.id === h.owned.gangId))
    throw new GameError('no_seat', `The Commission seats the top ${COMMISSION.SEATS} families. Earn the standing.`);
  const week = weekOf();
  const deposit = COMMISSION.PROPOSAL_DEPOSIT;
  if (Number(g.treasury) < deposit)
    throw new GameError('treasury', `A motion takes a ${usd(deposit)} deposit from the treasury.`);
  try {
    await client.query('INSERT INTO commission_proposals (week, gang_id, decree, deposit, proposer_account) VALUES ($1,$2,$3,$4,$5)',
      [week, h.owned.gangId, decreeId, deposit, ch.account_id]);
  } catch { throw new GameError('proposed', 'The family already has a motion on the table this week.'); }
  if (await takeAccountDailyClaim(client, ch.account_id, week, 'commission_propose_week', 'reward')) {
    await bumpStatecraft(client, ch.account_id, COMMISSION.STATECRAFT_PROPOSE);
  }
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, deposit]);
  await h.ledger(client, { currency: 'cash', amount: -deposit, reason: 'commission:proposal', counterparty: h.owned.gangId });
  bus.emit('streets', { type: 'commission_proposal', family: seats.find((s: DomainValue) => s.id === h.owned.gangId)?.name, decree: decreeId, name: decreeOf(decreeId)?.name });
  await h.track(client, ch.account_id, 'commission_proposal', { decree: decreeId, week, deposit });
  return { ok: true, week, decree: decreeId, deposit, takesEffectWeek: week + 1 };
}

export async function settleProposals(pool: DbPool, opts: DomainValue = {}) {
  const now = opts.week ?? weekOf();
  const dueWeeks = [...new Set((await pool.query(
    "SELECT week FROM commission_proposals WHERE status='open' AND week < $1", [now])).rows.map((r: DomainValue) => Number(r.week)))].sort((a, b) => a - b);
  let refunded = 0, forfeited = 0;
  const enacted: DomainValue[] = []; // proposer accounts of motions that ENACTED — bonused POST-COMMIT (own-txn) below
  for (const week of dueWeeks) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Settle week W proposals against the frozen week W election tally (immune to week W+1 veto/override timing races).
      const winner = await tallyWinner(client, week);
      const preRows = (await client.query(
        "SELECT p.gang_id FROM commission_proposals p WHERE p.status='open' AND p.week=$1 ORDER BY p.gang_id", [week])).rows;
      if (!preRows.length) { await client.query('COMMIT'); continue; }
      const liveGang = new Set<DomainValue>();
      for (const gid of [...new Set(preRows.map((r: DomainValue) => r.gang_id))].sort())
        if ((await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [gid])).rows[0]) liveGang.add(gid);
      const rows = (await client.query(
        "SELECT p.week, p.gang_id, p.decree, p.deposit, p.proposer_account FROM commission_proposals p WHERE p.status='open' AND p.week=$1 ORDER BY p.gang_id FOR UPDATE", [week])).rows;
      if (!rows.length) { await client.query('COMMIT'); continue; }
      await client.query('SELECT 1 FROM street_tax WHERE id=1 FOR UPDATE');
      const weekEnacted: DomainValue[] = [];
      let weekRefunded = 0, weekForfeited = 0;
      for (const p of rows) {
        const dep = Number(p.deposit);
        const won = liveGang.has(p.gang_id) && winner && p.decree === winner.id;
        if (won) {
          await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [p.gang_id, dep]);
          await ledger(client, { currency: 'cash', amount: dep, reason: 'commission:refund', counterparty: p.gang_id });
          if (p.proposer_account) weekEnacted.push(p.proposer_account); // political capital, paid post-commit
          weekRefunded++;
        } else {
          await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [dep]);
          await ledger(client, { currency: 'cash', amount: -dep, reason: 'commission:forfeit', counterparty: p.gang_id });
          weekForfeited++;
        }
        await client.query("UPDATE commission_proposals SET status=$3 WHERE week=$1 AND gang_id=$2 AND status='open'",
          [p.week, p.gang_id, won ? 'refunded' : 'forfeited']);
      }
      await client.query('COMMIT');
      refunded += weekRefunded;
      forfeited += weekForfeited;
      enacted.push(...weekEnacted);
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[settleProposals]', week, e?.code || e?.message || e); }
    finally { client.release(); }
  }
  for (const acct of enacted) {
    try { await pool.query('UPDATE account_persistent SET statecraft = statecraft + $2 WHERE account_id=$1', [acct, COMMISSION.STATECRAFT_ENACTED]); }
    catch (e: DomainValue) { console.error('[settleProposals enacted]', acct, e?.message || e); }
  }

  const lobbyCutoff = opts.includeCurrent ? now + 1 : (opts.curWeek != null ? Number(opts.curWeek) : now);
  const lobbyWeeks = [...new Set((await pool.query(
    "SELECT week FROM commission_lobby_pots WHERE status='open' AND week < $1", [lobbyCutoff])).rows.map((r: DomainValue) => Number(r.week)))].sort((a, b) => a - b);
  let lobbyPaid = 0, lobbyRefunded = 0;
  for (const week of lobbyWeeks) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Read unlocked first to discover character/gang IDs, then lock in canonical order:
      // characters -> gangs -> commission_lobby_pots -> street_tax.
      const prePots = (await client.query(
        "SELECT id, funder_character, funder_gang FROM commission_lobby_pots WHERE status='open' AND week=$1 ORDER BY id",
        [week],
      )).rows;
      if (!prePots.length) { await client.query('COMMIT'); continue; }
      const decreeWinner = await tallyWinner(client, week);
      const decreeBallots = await rankedBallots(client, week);
      const ordWinner = await tallyOrdinance(client, week);
      const ordBallots = await rankedOrdinanceBallots(client, week);

      const charIds = [...new Set(prePots.map((p: DomainValue) => p.funder_character).filter(Boolean).map(String))].sort();
      const liveChars = new Set<string>();
      for (const cid of charIds) {
        const cRow = (await client.query('SELECT id, alive FROM characters WHERE id=$1 FOR UPDATE', [cid])).rows[0];
        if (cRow && cRow.alive) liveChars.add(String(cRow.id));
      }

      const gangIds = [...new Set([
        ...prePots.map((p: DomainValue) => p.funder_gang).filter(Boolean).map(String),
        ...decreeBallots.map((b: DomainValue) => String(b.gang_id)),
        ...ordBallots.map((b: DomainValue) => String(b.gang_id)),
      ])].sort();
      const liveGangs = new Set<string>();
      for (const gid of gangIds) {
        if ((await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [gid])).rows[0]) liveGangs.add(gid);
      }
      const pots = (await client.query(
        "SELECT * FROM commission_lobby_pots WHERE status='open' AND week=$1 ORDER BY id FOR UPDATE",
        [week],
      )).rows;
      if (!pots.length) { await client.query('COMMIT'); continue; }
      await client.query('SELECT 1 FROM street_tax WHERE id=1 FOR UPDATE');

      for (const pot of pots) {
        const amt = Number(pot.amount);
        const isDecree = pot.motion_kind === 'decree';
        const didEnact = isDecree
          ? !!(decreeWinner && decreeWinner.id === pot.motion_id)
          : !!(ordWinner && ordWinner.id === pot.motion_id);
        const winningVoters = didEnact
          ? (isDecree
              ? decreeBallots.filter((b: DomainValue) => b.decree === pot.motion_id && liveGangs.has(String(b.gang_id)))
              : ordBallots.filter((b: DomainValue) => b.ordinance === pot.motion_id && liveGangs.has(String(b.gang_id))))
          : [];

        if (didEnact && winningVoters.length > 0) {
          const baseTake = Math.ceil(amt * 0.05);
          const distributable = amt - baseTake;
          const totalStanding = winningVoters.reduce(
            (s: number, b: DomainValue) => s + Math.max(1, Number(b.standing || 0)),
            0,
          );
          let paidOut = 0;
          for (const v of winningVoters) {
            const share = Math.floor(distributable * Math.max(1, Number(v.standing || 0)) / totalStanding);
            if (share > 0) {
              await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [v.gang_id, share]);
              await ledger(client, { characterId: null, currency: 'cash', amount: share, reason: 'lobby:gang:pay', counterparty: v.gang_id });
              paidOut += share;
            }
          }
          const take = amt - paidOut;
          if (take > 0) {
            await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [take]);
            await ledger(client, { characterId: null, currency: 'cash', amount: -take, reason: 'lobby:take' });
          }
          await client.query("UPDATE commission_lobby_pots SET status='paid' WHERE id=$1", [pot.id]);
          lobbyPaid++;
        } else if (pot.funder_character && liveChars.has(String(pot.funder_character))) {
          const take = Math.ceil(amt * 0.05);
          const refundAmt = amt - take;
          if (refundAmt > 0) {
            await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [pot.funder_character, refundAmt]);
            await ledger(client, { characterId: pot.funder_character, currency: 'cash', amount: refundAmt, reason: 'lobby:refund' });
          }
          if (take > 0) {
            await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [take]);
            await ledger(client, { characterId: null, currency: 'cash', amount: -take, reason: 'lobby:take' });
          }
          await client.query("UPDATE commission_lobby_pots SET status='refunded' WHERE id=$1", [pot.id]);
          lobbyRefunded++;
        } else if (pot.funder_gang && liveGangs.has(String(pot.funder_gang))) {
          const take = Math.ceil(amt * 0.05);
          const refundAmt = amt - take;
          if (refundAmt > 0) {
            await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [pot.funder_gang, refundAmt]);
            await ledger(client, { characterId: null, currency: 'cash', amount: refundAmt, reason: 'lobby:gang:refund', counterparty: pot.funder_gang });
          }
          if (take > 0) {
            await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [take]);
            await ledger(client, { characterId: null, currency: 'cash', amount: -take, reason: 'lobby:take' });
          }
          await client.query("UPDATE commission_lobby_pots SET status='refunded' WHERE id=$1", [pot.id]);
          lobbyRefunded++;
        } else {
          if (amt > 0) {
            await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [amt]);
            await ledger(client, { characterId: null, currency: 'cash', amount: -amt, reason: 'lobby:death' });
          }
          await client.query("UPDATE commission_lobby_pots SET status='dead' WHERE id=$1", [pot.id]);
        }
      }
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[settleProposals lobby]', week, e?.code || e?.message || e);
    } finally { client.release(); }
  }
  return { refunded, forfeited, lobbyPaid, lobbyRefunded };
}

const LOBBY_MIN = 25_000;
const LOBBY_MAX = 50_000_000;

export async function postLobbyPot(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertCommissionActor(ch, 'lobby the chamber');
  const motionKind = String(body?.motionKind || '').trim();
  if (motionKind !== 'decree' && motionKind !== 'ordinance')
    throw new GameError('bad_kind', "Motion kind must be 'decree' or 'ordinance'.");
  const rawMotionId = String(body?.motionId ?? body?.decree ?? body?.ordinance ?? '').trim();
  const motion = motionKind === 'decree' ? decreeOf(rawMotionId) : ordinanceOf(rawMotionId);
  if (!motion)
    throw new GameError(motionKind === 'decree' ? 'bad_decree' : 'bad_ordinance', 'No such motion before the Commission.');
  const amt = parseStrictInt(body?.amount);
  if (amt === null || amt < LOBBY_MIN || amt > LOBBY_MAX)
    throw new GameError('amount', `Lobby pots run ${usd(LOBBY_MIN)} to ${usd(LOBBY_MAX)}.`);
  const fromTreasury = !!body?.fromTreasury;
  const week = weekOf();
  const id = crypto.randomUUID();

  if (fromTreasury) {
    const gangId = h.owned.gangId;
    if (!gangId) throw new GameError('no_gang', 'Join or found a family first.');
    if (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss')
      throw new GameError('rank', 'Only the boss or underboss commits the family treasury.');
    const { g, role: liveRole } = await lockGangForRole(client, ch, gangId);
    if (g.npc_flag) throw new GameError('npc', 'NPC families do not fund Commission lobby pots.');
    if (liveRole !== 'boss' && liveRole !== 'underboss')
      throw new GameError('rank', 'Only the boss or underboss commits the family treasury.');
    await assertNoPendingTruceOffer(client, gangId);
    if (Number(g.treasury) < amt) throw new GameError('treasury', 'Not enough in the family treasury.');
    await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [gangId, amt]);
    await client.query(
      `INSERT INTO commission_lobby_pots (id, week, motion_kind, motion_id, funder_character, funder_gang, amount, status)
       VALUES ($1,$2,$3,$4,NULL,$5,$6,'open')`,
      [id, week, motionKind, motion.id, gangId, amt],
    );
    await h.ledger(client, { characterId: null, currency: 'cash', amount: -amt, reason: 'lobby:gang:post', counterparty: gangId });
  } else {
    if (Number(ch.cash) < amt) throw new GameError('cash', 'Not enough pocket cash.');
    ch.cash = Number(ch.cash) - amt;
    await client.query(
      `INSERT INTO commission_lobby_pots (id, week, motion_kind, motion_id, funder_character, funder_gang, amount, status)
       VALUES ($1,$2,$3,$4,$5,NULL,$6,'open')`,
      [id, week, motionKind, motion.id, ch.id, amt],
    );
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'lobby:post' });
  }
  bus.emit('streets', { type: 'commission_lobby', motionKind, motionId: motion.id, name: motion.name, amount: amt });
  return {
    ok: true,
    op: 'commission_lobby',
    id,
    week,
    motionKind,
    motionId: motion.id,
    motionName: motion.name,
    amount: amt,
    fromTreasury,
    settlesWeek: week + 1,
  };
}

export async function lobbyBoard(db: Queryable, week = weekOf()) {
  const rows = (await db.query(
    `SELECT p.id, p.week, p.motion_kind, p.motion_id, p.funder_character, p.funder_gang,
            p.amount, p.status, p.created_at,
            c.name AS char_name, g.name AS gang_name, g.tag AS gang_tag
       FROM commission_lobby_pots p
       LEFT JOIN characters c ON c.id = p.funder_character
       LEFT JOIN gangs g ON g.id = p.funder_gang
      WHERE p.week=$1
      ORDER BY p.amount DESC, p.created_at ASC`,
    [week],
  )).rows;
  const byMotion = new Map<string, { motionKind: string; motionId: string; motionName: string; totalAmount: number; potsCount: number }>();
  const pots = rows.map((r: DomainValue) => {
    const motionName = r.motion_kind === 'decree'
      ? (decreeOf(r.motion_id)?.name || r.motion_id)
      : (ordinanceOf(r.motion_id)?.name || r.motion_id);
    if (r.status === 'open') {
      const key = `${r.motion_kind}:${r.motion_id}`;
      const cur = byMotion.get(key) || { motionKind: r.motion_kind, motionId: r.motion_id, motionName, totalAmount: 0, potsCount: 0 };
      cur.totalAmount += Number(r.amount);
      cur.potsCount += 1;
      byMotion.set(key, cur);
    }
    return {
      id: r.id,
      week: Number(r.week),
      motionKind: r.motion_kind,
      motionId: r.motion_id,
      motionName,
      amount: Number(r.amount),
      status: r.status,
      fromTreasury: !!r.funder_gang,
      funderName: r.gang_name || r.char_name || 'Anonymous Patron',
      funderTag: r.gang_tag || null,
      createdAt: r.created_at,
    };
  });
  const totals = [...byMotion.values()].sort((a, b) => b.totalAmount - a.totalAmount);
  return { week, pots, totals };
}

export async function vetoDecree(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || h.owned.gangRole !== 'boss') throw new GameError('rank', 'The veto is the boss chair speaking — nobody speaks for it.');
  assertCommissionActor(ch, 'veto a Commission decree');
  const { role: liveRole } = await lockGangForRole(client, ch, h.owned.gangId);
  if (liveRole !== 'boss') throw new GameError('rank', 'The veto is the boss chair speaking — nobody speaks for it.');
  const seats = await seatedGangs(client);
  if (!seats.length || seats[0].id !== h.owned.gangId)
    throw new GameError('head', 'Only the head of the table kills a decree.');
  const week = weekOf();
  if ((await client.query('SELECT 1 FROM commission_vetoes WHERE week=$1', [week])).rows[0])
    throw new GameError('vetoed', 'The table already heard a veto this week.');
  const decree = await activeDecree(client, week);
  if (!decree) throw new GameError('no_decree', 'There is nothing in force to kill.');
  try {
    await client.query('INSERT INTO commission_vetoes (week, gang_id, decree) VALUES ($1,$2,$3)', [week, h.owned.gangId, decree.id]);
  } catch { throw new GameError('vetoed', 'The table already heard a veto this week.'); } // race loses cleanly on the week PK
  if (await takeAccountDailyClaim(client, ch.account_id, week, 'commission_veto_week', 'reward')) {
    await bumpStatecraft(client, ch.account_id, COMMISSION.STATECRAFT_VETO); // wielding the veto is political capital
  }
  bus.emit('streets', { type: 'commission_veto', family: seats[0].name, decree: decree.id });
  await h.track(client, ch.account_id, 'commission_veto', { decree: decree.id, week });
  return { ok: true, vetoed: decree.id, name: decree.name, week };
}

export async function overrideVeto(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss'))
    throw new GameError('rank', 'Only the boss or underboss moves the family to override.');
  assertCommissionActor(ch, 'move to override a Commission veto');
  const { role: liveRole } = await lockGangForRole(client, ch, h.owned.gangId);
  if (liveRole !== 'boss' && liveRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss moves the family to override.');
  const week = weekOf();
  const seats = await seatedGangs(client);
  const seatIdx = seats.findIndex((s: DomainValue) => s.id === h.owned.gangId);
  if (seatIdx < 0)
    throw new GameError('no_seat', `The Commission seats the top ${COMMISSION.SEATS} families. Earn the standing.`);
  const veto = (await client.query('SELECT gang_id FROM commission_vetoes WHERE week=$1', [week])).rows[0];
  if (!veto)
    throw new GameError('no_veto', 'There is no veto on the record to override.');
  if (veto.gang_id === h.owned.gangId)
    throw new GameError('head', 'The family that cast the veto cannot vote to override itself.');
  try {
    await client.query('INSERT INTO commission_overrides (week, gang_id) VALUES ($1,$2)', [week, h.owned.gangId]);
  } catch { throw new GameError('again', 'The family has already moved to override this week.'); } // race loses cleanly on the PK
  if (await takeAccountDailyClaim(client, ch.account_id, week, 'commission_override_week', 'reward')) {
    await bumpStatecraft(client, ch.account_id, COMMISSION.STATECRAFT_OVERRIDE);
  }
  const weight = await overrideWeightOf(client, week);
  const restored = weight >= COMMISSION.OVERRIDE_WEIGHT;
  bus.emit('streets', { type: 'commission_override', family: seats[seatIdx].name, restored });
  await h.track(client, ch.account_id, 'commission_override', { week, weight, restored });
  return { ok: true, week, weight, need: COMMISSION.OVERRIDE_WEIGHT, restored };
}

export async function statesmenLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT a.statecraft, c.name FROM account_persistent a JOIN characters c ON c.account_id = a.account_id AND c.alive
      WHERE a.statecraft > 0 AND NOT a.agent_flag AND NOT c.is_npc ORDER BY a.statecraft DESC LIMIT 25`)).rows;
  const agentRows = (await pool.query(
    `SELECT a.statecraft, c.name FROM account_persistent a JOIN characters c ON c.account_id = a.account_id AND c.alive
      WHERE a.statecraft > 0 AND a.agent_flag AND NOT c.is_npc ORDER BY a.statecraft DESC LIMIT 25`)).rows;
  const mapEntry = (r: Record<string, unknown>) => ({
    name: String(r.name),
    statecraft: Number(r.statecraft),
    rank: statesmanRankOf(Number(r.statecraft)).name,
  });
  return {
    statesmen: rows.map(mapEntry),
    agentStatesmen: agentRows.map(mapEntry),
  };
}

async function chamberRecord(pool: DbPool) {
  const cur = weekOf();
  const out: DomainValue[] = [];
  for (let w = cur; w > cur - COMMISSION.RECORD_WEEKS && w > 0; w--) {
    const decree = await activeDecree(pool, w);
    const vetoed = !!(await pool.query('SELECT 1 FROM commission_vetoes WHERE week=$1', [w])).rows[0];
    out.push({ week: w, decree: decree ? decree.id : null, name: decree ? decree.name : (vetoed ? 'Vetoed' : 'Deadlock'), vetoed });
  }
  return out;
}

export async function commissionChair(db: Queryable, seats?: DomainValue[]) {
  const seated = seats || await seatedGangs(db);
  const top = seated[0];
  if (!top) return null;
  const bossRow = (await db.query(
    `SELECT c.name FROM gang_members gm JOIN characters c ON c.id = gm.character_id
      WHERE gm.gang_id = $1 AND gm.role = 'boss' AND c.alive LIMIT 1`,
    [top.id],
  )).rows[0] || null;
  return { family: top.name, tag: top.tag || null, boss: bossRow?.name || null };
}

export async function commissionBoard(pool: DbPool) {
  const week = weekOf();
  const seats = await seatedGangs(pool);
  const chair = await commissionChair(pool, seats);
  const ballots = await rankedBallots(pool, week); // provisional — more casts may still land this week
  const votes = (await pool.query(
    `SELECT v.decree, v.standing, v.gang_id, g.name, g.tag FROM commission_votes v JOIN gangs g ON g.id = v.gang_id WHERE v.week=$1`, [week])).rows;
  const provisional = Object.fromEntries(ballots.map((b: DomainValue) => [b.gang_id, b.weight]));
  const decree = await activeDecree(pool, week);
  const ordinance = await activeOrdinance(pool, week);
  const vetoRow = (await pool.query(
    'SELECT x.decree, g.name FROM commission_vetoes x LEFT JOIN gangs g ON g.id = x.gang_id WHERE x.week=$1', [week])).rows[0] || null;
  const proposals = (await pool.query(
    `SELECT p.decree, p.deposit, g.name, g.tag FROM commission_proposals p LEFT JOIN gangs g ON g.id = p.gang_id
      WHERE p.week=$1 ORDER BY p.at`, [week])).rows
    .map((p: DomainValue) => ({ family: p.name || '(a family now dissolved)', tag: p.tag || null, decree: p.decree, deposit: Number(p.deposit) }));
  const ovWeight = vetoRow ? await overrideWeightOf(pool, week) : 0;
  const record = await chamberRecord(pool);
  const statesmenTop = (await statesmenLeaderboard(pool)).statesmen.slice(0, 5);
  const lobby = await lobbyBoard(pool, week);
  const refSummary = await referendumBoard(pool, null).catch(() => null);
  const lapsesMs = (week + 1) * 7 * 86400000 - dayOf() * 86400000 - (Date.now() % 86400000);
  return {
    chair,
    seats: seats.map((s: DomainValue, i: DomainValue) => ({
      name: s.name,
      tag: s.tag,
      standing: Number(s.standing),
      weight: (COMMISSION.SEATS - i) + Number(s.crownVoteBonus || 0) + Number(s.stipendVoteBonus || 0),
      crownVoteBonus: Number(s.crownVoteBonus || 0),
      stipendVoteBonus: Number(s.stipendVoteBonus || 0),
      seasonCrowns: Number(s.seasonCrowns || 0),
      championStandingBonus: Boolean(s.championStandingBonus),
    })),
    votes: votes.map((v: DomainValue) => ({ family: v.name, tag: v.tag, decree: v.decree, standing: Number(v.standing),
      weight: provisional[v.gang_id] || 0 })), // public — politics is the content
    decree: decree ? { ...decree, lapsesSeconds: Math.max(0, Math.ceil(lapsesMs / 1000)) } : null,
    ordinance: ordinance ? { ...ordinance, lapsesSeconds: Math.max(0, Math.ceil(lapsesMs / 1000)) } : null,
    veto: vetoRow ? { family: vetoRow.name || '(a family now dissolved)', decree: vetoRow.decree } : null,
    override: vetoRow ? { weight: ovWeight, need: COMMISSION.OVERRIDE_WEIGHT, restored: ovWeight >= COMMISSION.OVERRIDE_WEIGHT } : null,
    proposals, proposalDeposit: COMMISSION.PROPOSAL_DEPOSIT,
    lobbyPots: lobby.totals,
    referendum: refSummary ? {
      cycle: refSummary.cycle,
      daysLeft: refSummary.daysLeft,
      minQuorum: refSummary.minQuorum,
      activeProposalIds: refSummary.activeEffects.activeProposalIds,
      proposals: refSummary.proposals.map((p) => ({ id: p.id, title: p.title, yes: p.yes, no: p.no, passing: p.passing })),
    } : null,
    record, statesmenTop, statesmanRanks: COMMISSION.STATESMAN_RANKS,
    book: COMMISSION.DECREES, seatsCount: COMMISSION.SEATS, week,
  };
}

export async function castTickerVote(ch: CharacterRecord, ticker: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss'))
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  assertCommissionActor(ch, 'cast a ticker ballot');
  const { role: liveRole } = await lockGangForRole(client, ch, h.owned.gangId);
  if (liveRole !== 'boss' && liveRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  const t = String(ticker || '').toUpperCase();
  const catalog = await approvedStockTokenCatalog(client);
  if (!catalog.tickers.length)
    throw new GameError('no_tickers', 'The approved Stock Token catalog is temporarily empty. No family pick can be recorded.');
  if (!catalog.tickers.includes(t))
    throw new GameError('bad_ticker', `The chamber buys from its approved list: ${catalog.tickers.join(', ')}.`);
  const seats = await seatedGangs(client);
  const seatIdx = seats.findIndex((s: DomainValue) => s.id === h.owned.gangId);
  if (seatIdx < 0)
    throw new GameError('no_seat', `The Commission seats the top ${COMMISSION.SEATS} families. Earn the standing.`);
  const standing = Number(seats[seatIdx].standing);
  const day = dayOf();
  const upd = await client.query('UPDATE commission_ticker_votes SET ticker=$3, standing=$4 WHERE day=$1 AND gang_id=$2',
    [day, h.owned.gangId, t, standing]);
  if (!upd.rowCount) {
    try {
      await client.query('INSERT INTO commission_ticker_votes (day, gang_id, ticker, standing) VALUES ($1,$2,$3,$4)',
        [day, h.owned.gangId, t, standing]);
    } catch { throw new GameError('again', 'The family just spoke — cast again to change the pick.'); }
  }
  bus.emit(`gang:${h.owned.gangId}`, { type: 'ticker_vote', ticker: t });
  await h.track(client, ch.account_id, 'ticker_vote', { ticker: t, day, standing });
  return { ok: true, day, ticker: t, buysOnDay: day + 1 };
}

export async function tallyTickerDay(db: Queryable, day: DomainValue) {
  const rows = (await db.query('SELECT gang_id, ticker, standing FROM commission_ticker_votes WHERE day=$1', [day])).rows
    .map((r: DomainValue) => ({ gang_id: r.gang_id, ticker: r.ticker, standing: Number(r.standing) }));
  const ranked = await rankSeatIntersectedBallots(db, rows, {
    isHistorical: Number(day) < dayOf(),
    includeCrownBonus: false,
  });
  if (!ranked.length) return null;
  const tally: DomainRow = {};
  for (const b of ranked) tally[b.ticker] = (tally[b.ticker] || 0) + b.weight;
  const sorted = Object.entries(tally).map(([ticker, n]: DomainValue) => ({ ticker, n })).sort((a: DomainValue, b: DomainValue) => b.n - a.n);
  if (sorted.length > 1 && sorted[0].n === sorted[1].n) return null; // the chamber deadlocked
  return { ticker: sorted[0].ticker, votes: ranked.length, weighted: sorted[0].n };
}

export async function sweepTickerBallot(pool: DbPool) {
  const day = dayOf() - 1;
  if (day < 0) return { resolved: false };
  if ((await pool.query('SELECT 1 FROM ticker_ballot_results WHERE day=$1', [day])).rows[0]) return { resolved: false };
  const everVoted = (await pool.query('SELECT 1 FROM commission_ticker_votes WHERE day <= $1 LIMIT 1', [day])).rows[0];
  if (!everVoted) return { resolved: false };
  const won = await tallyTickerDay(pool, day);
  const catalog = await approvedStockTokenCatalog(pool);
  if (!catalog.defaultTicker) return { resolved: false, reason: 'no_tickers' };
  const chamberWon = !!won && catalog.tickers.includes(won.ticker);
  const ticker = chamberWon ? won.ticker : catalog.defaultTicker;
  try {
    await pool.query('INSERT INTO ticker_ballot_results (day, ticker, votes, weighted, decided_by) VALUES ($1,$2,$3,$4,$5)',
      [day, ticker, chamberWon ? won.votes : 0, chamberWon ? won.weighted : 0, chamberWon ? 'chamber' : 'default']);
  } catch { return { resolved: false }; } // a concurrent worker won the PK race — theirs is the record
  bus.emit('streets', { type: 'ticker_ballot', ticker, decidedBy: chamberWon ? 'chamber' : 'default', votes: chamberWon ? won.votes : 0 });
  return { resolved: true, day, ticker, decidedBy: chamberWon ? 'chamber' : 'default' };
}

export async function tickerBallotBoard(db: Queryable) {
  const day = dayOf();
  const catalog = await approvedStockTokenCatalog(db);
  const votes = (await db.query(
    `SELECT v.ticker, v.standing, g.name, g.tag FROM commission_ticker_votes v
       LEFT JOIN gangs g ON g.id = v.gang_id WHERE v.day=$1`, [day])).rows
    .map((r: DomainValue) => ({ ticker: r.ticker, family: r.name || '(a family now dissolved)', tag: r.tag || null, standing: Number(r.standing) }))
    .sort((a: DomainValue, b: DomainValue) => b.standing - a.standing);
  const live = await tallyTickerDay(db, day);
  const last = (await db.query('SELECT day, ticker, decided_by FROM ticker_ballot_results ORDER BY day DESC LIMIT 1')).rows[0];
  const hasSyncedStockTokens = catalog.source === 'robinhood_chain_registry'
    && catalog.assets.some((a: { active?: boolean; tokenAddress?: string | null }) => Boolean(a.active && a.tokenAddress));
  const executionMode = hasSyncedStockTokens ? 'manual_keeper_execution' : 'awaiting_stock_registry';
  const executionNote = hasSyncedStockTokens
    ? 'Approved Stock Token registry is synced; automated buying stays off (buying=false) until the Phase-B keeper executes approved treasury fills.'
    : 'No on-chain Stock Token registry is synced yet; family ballots accrue on the record while automated buying remains off (buying=false).';
  return {
    day, tickers: catalog.tickers, defaultTicker: catalog.defaultTicker,
    candidates: catalog.assets,
    catalog: { source: catalog.source, chainId: catalog.chainId, registryAddress: catalog.registryAddress,
      syncedAt: catalog.syncedAt },
    votes, leading: live ? live.ticker : null,
    lastResult: last ? { day: Number(last.day), ticker: last.ticker, decidedBy: last.decided_by } : null,
    buying: false,
    executionMode,
    executionNote,
  };
}
