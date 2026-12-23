import type { CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE SEASON HAS AN ENDING — the arc over the 90-day (3-month) season.
import { SEASON_LEN, SEASON_PHASES, SEASON_ACTS, HALFTIME_CUP_DAY, OPENING_SPRINT_DAYS, seasonPhaseOf, seasonPhaseLeft, seasonActOf, seasonActLeft, seasonDayOf, seasonDaysLeft,
         seasonIdxOf, seasonModOf, DISTRICTS, M3, LANDMARKS, HOT_LOOT_CATALOG, houseAgentSqlCondition, nonHouseAgentSqlFilter, worldNpcOf } from './rules.ts';
import { seasonStanding, captureSeasonSnapshots } from './standing.ts';
import { clearArenaCache, computeSeasonCupWinners, type SeasonCupWinner } from './arena.ts';
import { activeReferendumEffects } from './referendum.ts';
import { grantHotLootItem } from './hotloot.ts';
import { empireOverextensionOf } from './territory.ts';
import crypto from 'node:crypto';

export interface CrownEscalationView {
  active: boolean;
  actId: string;
  actName: string;
  cartelTarget: {
    npcId: string;
    name: string;
    district: string;
    strength: number;
    maxStrength: number;
    hitPrestigeBonus: number;
    routPrestigeBonus: number;
    endpoint: string;
  } | null;
  hegemonTarget: {
    gangId: string;
    name: string;
    tag: string | null;
    districtsHeld: number;
    exposedDistrict: string | null;
    overextended: boolean;
    claimDiscountPct: number;
    endpoint: string;
  } | null;
}

// Wave 4: Act II-IV "Target the Crown" escalation — highlights the strongest untouched NPC Cartel
// (+25% Halftime cartel damage & +1 rout prestige) and the #1 hegemon family's most exposed district.
export async function activeCrownEscalation(
  db: Queryable,
  opts: { forceActive?: boolean } = {},
): Promise<CrownEscalationView> {
  const act = seasonActOf();
  const active = Boolean(opts.forceActive || act.id !== 'act1');
  if (!active) {
    return { active: false, actId: act.id, actName: act.name, cartelTarget: null, hegemonTarget: null };
  }
  let cartelTarget: CrownEscalationView['cartelTarget'] = null;
  try {
    const cRows = (await db.query(
      `SELECT d.id AS district_id, d.npc_holder, COALESCE(w.strength, 0) AS strength
         FROM districts d
         LEFT JOIN world_npcs w ON w.npc_id = d.npc_holder
        WHERE d.npc_holder IS NOT NULL
        ORDER BY COALESCE(w.strength, 0) DESC, d.id ASC
        LIMIT 3`,
    )).rows as Array<{ district_id?: string; npc_holder?: string; strength?: number | string }>;
    for (const r of cRows) {
      const fixture = worldNpcOf(r.npc_holder);
      if (!fixture) continue;
      cartelTarget = {
        npcId: String(fixture.id),
        name: String(fixture.name),
        district: String(r.district_id),
        strength: Math.max(0, Math.floor(Number(r.strength || fixture.max || 0))),
        maxStrength: Math.max(1, Math.floor(Number(fixture.max || 1))),
        hitPrestigeBonus: 1,
        routPrestigeBonus: 2,
        endpoint: `POST /v1/world/${fixture.id}/raid`,
      };
      break;
    }
  } catch { /* optional escalation read */ }

  let hegemonTarget: CrownEscalationView['hegemonTarget'] = null;
  try {
    const coreIds = DISTRICTS.map((d: DomainValue) => String(d.id));
    const hRow = (await db.query(
      `SELECT d.holder_gang AS gang_id, g.name, g.tag, COUNT(*)::int AS cnt
         FROM districts d
         JOIN gangs g ON g.id = d.holder_gang AND NOT COALESCE(g.npc_flag, false)
        WHERE d.holder_gang IS NOT NULL AND d.id = ANY($1::text[])
        GROUP BY d.holder_gang, g.name, g.tag, g.treasury
       HAVING COUNT(*) >= 2
        ORDER BY COUNT(*) DESC, g.treasury DESC, d.holder_gang ASC
        LIMIT 1`,
      [coreIds],
    )).rows[0] as { gang_id?: string; name?: string; tag?: string | null; cnt?: number } | undefined;
    if (hRow?.gang_id) {
      const overext = await empireOverextensionOf(db, hRow.gang_id);
      const heldFirst = (await db.query(
        'SELECT id FROM districts WHERE holder_gang=$1 ORDER BY garrison ASC, id ASC LIMIT 1',
        [hRow.gang_id],
      )).rows[0] as { id?: string } | undefined;
      const exposedDistrict = overext.unfortifiedDistricts[0] || (heldFirst?.id ? String(heldFirst.id) : null);
      const claimDiscountPct = overext.overextended && exposedDistrict && overext.unfortifiedDistricts.includes(exposedDistrict)
        ? Math.round((1 - overext.claimDiscountMult) * 100)
        : 0;
      hegemonTarget = {
        gangId: String(hRow.gang_id),
        name: String(hRow.name || 'Hegemon'),
        tag: hRow.tag ? String(hRow.tag) : null,
        districtsHeld: Number(hRow.cnt || 0),
        exposedDistrict,
        overextended: overext.overextended,
        claimDiscountPct,
        endpoint: exposedDistrict ? `POST /v1/districts/${exposedDistrict}/claim` : 'GET /v1/districts',
      };
    }
  } catch { /* optional hegemon read */ }

  return { active: true, actId: act.id, actName: act.name, cartelTarget, hegemonTarget };
}

interface MilestoneAwardRow {
  milestone: string;
  rank: number | string;
  account_id: string;
  character_id: string;
  character_name: string;
  is_agent: boolean;
  score: number | string;
  prestige_awarded: number | string;
  steel_awarded: number | string;
  settled_at: string | Date;
}

function pickMilestoneGear(tierId: string) {
  const catalog = Array.isArray(HOT_LOOT_CATALOG) ? HOT_LOOT_CATALOG : [];
  const matches = catalog.filter((it: DomainValue) => it && it.kind === 'gear' && String(it.tier) === tierId);
  const pool = matches.length ? matches : catalog.filter((it: DomainValue) => it && it.kind === 'gear');
  if (!pool.length) return null;
  return pool[Math.floor(Math.random() * pool.length)];
}

// ── THE CLOCK, published ──────────────────────────────────────────────────────────────────────
export async function seasonBoard(pool: DbPool, limit = 12) {
  const season = seasonIdxOf();
  const phase = seasonPhaseOf();
  const mod = seasonModOf();
  const past = (await pool.query(
    'SELECT * FROM season_records WHERE crowned ORDER BY season DESC LIMIT $1', [limit])).rows;
  const curDay = seasonDayOf() + 1;
  const sprintActive = curDay <= OPENING_SPRINT_DAYS;
  const sprintDaysLeft = Math.max(0, OPENING_SPRINT_DAYS - curDay + 1);
  let sprintLeaders: Array<{ name: string; isAgent: boolean; sprintScore: number; kills: number; bestCaper: number }> = [];
  try {
    const sRows = (await pool.query(
      `SELECT c.name, COALESCE(ap.agent_flag, false) AS is_agent,
              COALESCE(c.season_kills, 0) AS season_kills,
              COALESCE(ap.caper_best_score, 0) AS caper_best_score,
              COALESCE(ap.caper_streak, 0) AS caper_streak,
              COALESCE(ap.clean_streak_best, 0) AS clean_streak_best
         FROM characters c
         JOIN account_persistent ap ON ap.account_id = c.account_id
         JOIN accounts a ON a.id = c.account_id
        WHERE c.alive AND NOT COALESCE(c.is_npc, false) AND NOT COALESCE(ap.npc_flag, false)
          AND COALESCE(a.status, 'active') <> 'banned' AND ${nonHouseAgentSqlFilter('a')}
        ORDER BY (COALESCE(ap.caper_best_score, 0) + COALESCE(c.season_kills, 0) * 180 + COALESCE(ap.clean_streak_best, 0) * 45 + COALESCE(ap.caper_streak, 0) * 60) DESC,
                 c.name ASC
        LIMIT 10`,
    )).rows as Array<{
      name: string;
      is_agent: boolean;
      season_kills: number;
      caper_best_score: number;
      caper_streak: number;
      clean_streak_best: number;
    }>;
    sprintLeaders = sRows
      .map((r) => {
        const kills = Number(r.season_kills || 0);
        const bestCaper = Number(r.caper_best_score || 0);
        const sprintScore = bestCaper + kills * 180 + Number(r.clean_streak_best || 0) * 45 + Number(r.caper_streak || 0) * 60;
        return { name: r.name, isAgent: Boolean(r.is_agent), sprintScore, kills, bestCaper };
      })
      .filter((r) => r.sprintScore > 0);
  } catch {
    sprintLeaders = [];
  }
  const refEffects = await activeReferendumEffects(pool);
  const act = seasonActOf();
  const crownEscalation = await activeCrownEscalation(pool);
  let halftimeLeaders: Array<{
    name: string;
    isAgent: boolean;
    score: number;
    kills: number;
    heists: number;
    cartelDamage: number;
    caperBest: number;
    retiredElders: number;
    monumentBuilt: number;
  }> = [];
  try {
    const hRows = (await pool.query(
      `SELECT c.name, COALESCE(ap.agent_flag, false) AS is_agent,
              COALESCE(c.season_kills, 0) AS season_kills,
              COALESCE(ap.heists_pulled, 0) AS heists_pulled,
              COALESCE(ap.cartel_damage, 0) AS cartel_damage,
              COALESCE(ap.caper_best_score, 0) AS caper_best_score,
              COALESCE(ap.caper_streak, 0) AS caper_streak,
              COALESCE(ap.retired_elders, 0) AS retired_elders,
              (ap.bloodline_doctrine IS NOT NULL) AS has_doctrine,
              COALESCE(ap.monument_built, 0) AS monument_built
         FROM characters c
         JOIN account_persistent ap ON ap.account_id = c.account_id
         JOIN accounts a ON a.id = c.account_id
        WHERE c.alive AND NOT COALESCE(c.is_npc, false) AND NOT COALESCE(ap.npc_flag, false)
          AND COALESCE(a.status, 'active') <> 'banned' AND ${nonHouseAgentSqlFilter('a')}
        ORDER BY (
          COALESCE(c.season_kills, 0) * 200
          + COALESCE(ap.heists_pulled, 0) * 120
          + FLOOR(SQRT(GREATEST(0, COALESCE(ap.cartel_damage, 0)))) * 2
          + FLOOR(GREATEST(0, COALESCE(ap.caper_best_score, 0)) / 10.0)
          + COALESCE(ap.caper_streak, 0) * 25
          + COALESCE(ap.retired_elders, 0) * 150
          + (CASE WHEN ap.bloodline_doctrine IS NOT NULL THEN 100 ELSE 0 END)
          + FLOOR(SQRT(GREATEST(0, COALESCE(ap.monument_built, 0)) / 1000.0)) * 5
        ) DESC,
                 c.name ASC
        LIMIT 10`,
    )).rows as Array<{
      name: string;
      is_agent: boolean;
      season_kills: number;
      heists_pulled: number;
      cartel_damage: number;
      caper_best_score: number;
      caper_streak: number;
      retired_elders: number;
      has_doctrine: boolean;
      monument_built: number;
    }>;
    halftimeLeaders = hRows
      .map((r) => {
        const kills = Number(r.season_kills || 0);
        const heists = Number(r.heists_pulled || 0);
        const cartelDamage = Number(r.cartel_damage || 0);
        const caperBest = Number(r.caper_best_score || 0);
        const caperStreak = Number(r.caper_streak || 0);
        const retiredElders = Number(r.retired_elders || 0);
        const monumentBuilt = Number(r.monument_built || 0);
        const score = kills * 200
          + heists * 120
          + Math.floor(Math.sqrt(Math.max(0, cartelDamage))) * 2
          + Math.floor(Math.max(0, caperBest) / 10)
          + caperStreak * 25
          + retiredElders * 150
          + (r.has_doctrine ? 100 : 0)
          + Math.floor(Math.sqrt(Math.max(0, monumentBuilt) / 1000)) * 5;
        return { name: r.name, isAgent: Boolean(r.is_agent), score, kills, heists, cartelDamage, caperBest, retiredElders, monumentBuilt };
      })
      .filter((r) => r.score > 0);
  } catch {
    halftimeLeaders = [];
  }
  let sprintPodium: Array<{ rank: number; name: string; isAgent: boolean; score: number; prestigeAwarded: number; steelAwarded: number; settledAt: string | Date }> = [];
  let halftimePodium: Array<{ rank: number; name: string; isAgent: boolean; score: number; prestigeAwarded: number; steelAwarded: number; settledAt: string | Date }> = [];
  let sprintSettledFlag = false;
  let halftimeSettledFlag = false;
  try {
    const sr = (await pool.query(
      'SELECT sprint_settled, halftime_settled FROM season_records WHERE season=$1',
      [season],
    )).rows[0] as { sprint_settled?: boolean; halftime_settled?: boolean } | undefined;
    sprintSettledFlag = Boolean(sr?.sprint_settled);
    halftimeSettledFlag = Boolean(sr?.halftime_settled);
    const awRows = (await pool.query(
      `SELECT milestone, rank, account_id, character_id, character_name, is_agent, score, prestige_awarded, steel_awarded, settled_at
         FROM season_milestone_awards
        WHERE season=$1
        ORDER BY milestone ASC, rank ASC`,
      [season],
    )).rows as MilestoneAwardRow[];
    for (const r of awRows) {
      const entry = {
        rank: Number(r.rank),
        name: String(r.character_name),
        isAgent: Boolean(r.is_agent),
        score: Number(r.score || 0),
        prestigeAwarded: Number(r.prestige_awarded || 0),
        steelAwarded: Number(r.steel_awarded || 0),
        settledAt: r.settled_at,
      };
      if (r.milestone === 'opening_sprint') sprintPodium.push(entry);
      else if (r.milestone === 'halftime_cup') halftimePodium.push(entry);
    }
  } catch {
    sprintPodium = [];
    halftimePodium = [];
  }
  return {
    season,
    day: curDay, of: SEASON_LEN,
    daysLeft: seasonDaysLeft(),
    twist: { id: mod.id, name: mod.name, blurb: mod.blurb },
    referendumSpotlight: refEffects.blackoutSpotlight ? 'prohibition_blackout' : null,
    activeReferendums: refEffects.activeProposalIds,
    phase: { id: phase.id, name: phase.name, blurb: phase.blurb, daysLeft: seasonPhaseLeft() },
    act: {
      id: act.id,
      name: act.name,
      blurb: act.blurb,
      daysLeft: seasonActLeft(),
      cartelRoutPityBonus: act.cartelRoutPityBonus,
      cartelRoutDropBonus: act.cartelRoutDropBonus,
      uprisingDefBonus: act.uprisingDefBonus,
      highTierExposureMult: act.highTierExposureMult,
      sovPointsMult: act.sovPointsMult,
    },
    acts: SEASON_ACTS.map((a) => ({ id: a.id, name: a.name, from: a.from + 1, to: a.to + 1, blurb: a.blurb })),
    halftimeCup: {
      day: HALFTIME_CUP_DAY,
      active: curDay > OPENING_SPRINT_DAYS && curDay <= HALFTIME_CUP_DAY,
      settled: halftimeSettledFlag || halftimePodium.length > 0 || curDay > HALFTIME_CUP_DAY,
      daysUntil: Math.max(0, HALFTIME_CUP_DAY - curDay),
      blurb: 'Day-45 mid-season showdown scored on kills, crew heists, cartel routs, Daily Caper runs, Elder retirements, Bloodline Doctrines, and City Monument builds. Top 3 earn prestige, Cut Swiss Steel & Hot Gear.',
      leaders: halftimeLeaders,
      podium: halftimePodium,
    },
    crownEscalation,
    openingSprint: {
      active: sprintActive,
      settled: sprintSettledFlag || sprintPodium.length > 0 || !sprintActive,
      sprintDays: OPENING_SPRINT_DAYS,
      daysLeft: sprintDaysLeft,
      blurb: 'Fair Day-1 seasonal sprint scored on Daily Caper bests, Clean-Hands streaks, and seasonal kills — zero legacy treasury advantage.',
      leaders: sprintLeaders,
      podium: sprintPodium,
    },
    reckoning: phase.id === 'reckoning' ? {
      contestMsMult: phase.contestMsMult, floorMult: phase.floorMult, watchWindowMult: phase.watchWindowMult,
    } : null,
    phases: SEASON_PHASES.map((p: DomainValue) => ({ id: p.id, name: p.name, from: p.from + 1, blurb: p.blurb })),
    roll: past.map((r: DomainValue) => ({
      season: r.season, twist: r.mod_id,
      champion: r.champion_name ? { name: r.champion_name, standing: r.champion_standing } : null,
      family: r.family_name ? { name: r.family_name, tag: r.family_tag, districts: r.family_districts } : null,
      at: r.at,
    })),
  };
}

// ── THE SEASON RECAP (per-account) ──────────────────────────────────────────────────────────────
export async function seasonRecaps(pool: DbPool, accountId: DomainValue, limit = 8) {
  const rows = (await pool.query(
    'SELECT season, level, kills, prestige_gained, title, at FROM season_recaps WHERE account_id=$1 ORDER BY season DESC LIMIT $2',
    [accountId, limit])).rows;
  return {
    season: seasonIdxOf(),
    recaps: rows.map((r: DomainValue) => ({ season: r.season, level: r.level, kills: r.kills,
      prestigeGained: r.prestige_gained, title: r.title, at: r.at })),
  };
}

// ── THE RECKONING ─────────────────────────────────────────────────────────────────────────────
export async function recordReckoning(pool: DbPool, season: DomainValue) {
  const top = (await seasonStanding(pool, Number(season), 1))[0] || null;
  let championAccount: DomainValue = top?.accountId || null;
  if (top && !championAccount) {
    const r = (await pool.query(
      'SELECT account_id FROM characters WHERE name=$1 AND alive LIMIT 1', [top.name])).rows[0];
    championAccount = r ? r.account_id : null;
  }

  const coreIds = DISTRICTS.map((d: DomainValue) => d.id);
  const held = (await pool.query('SELECT id, holder_gang FROM districts WHERE holder_gang IS NOT NULL')).rows
    .filter((d: DomainValue) => coreIds.includes(d.id));
  const byGang = new Map<DomainValue, DomainValue>();
  for (const d of held) byGang.set(d.holder_gang, (byGang.get(d.holder_gang) || 0) + 1);
  let fam: DomainValue = null;
  if (byGang.size) {
    const gangs = (await pool.query('SELECT id, name, tag, season_tribute, season_wars FROM gangs WHERE NOT npc_flag')).rows;
    const ranked = gangs
      .filter((g: DomainValue) => byGang.has(g.id))
      .map((g: DomainValue) => ({ ...g, districts: byGang.get(g.id),
        standing: Number(g.season_tribute || 0) + 10000 * Number(g.season_wars || 0) }))
      .sort((a: DomainValue, b: DomainValue) => b.districts - a.districts || b.standing - a.standing || (a.id < b.id ? -1 : 1));
    fam = ranked[0] || null;
  }

  const cupWinners: SeasonCupWinner[] = await computeSeasonCupWinners(pool);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO season_records (season, mod_id, champion_account, champion_name, champion_standing,
                                   family_gang, family_name, family_tag, family_districts, crowned, at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,false,now())
       ON CONFLICT (season) DO UPDATE SET
         mod_id = EXCLUDED.mod_id,
         champion_account = EXCLUDED.champion_account,
         champion_name = EXCLUDED.champion_name,
         champion_standing = EXCLUDED.champion_standing,
         family_gang = EXCLUDED.family_gang,
         family_name = EXCLUDED.family_name,
         family_tag = EXCLUDED.family_tag,
         family_districts = EXCLUDED.family_districts,
         at = now()
       WHERE NOT season_records.crowned`,
      [season, seasonModOf(season).id, championAccount, top?.name || null, top?.standing || null,
       fam?.id || null, fam?.name || null, fam?.tag || null, fam?.districts || null]);
    const claim = (await client.query(
      `UPDATE season_records SET crowned = true WHERE season=$1 AND NOT crowned
       RETURNING champion_account, champion_name, champion_standing, family_gang, family_name, family_districts`, [season])).rows[0];
    if (!claim) { await client.query('COMMIT'); return null; }

    if (claim.champion_account) {
      await client.query('UPDATE account_persistent SET season_crowns = season_crowns + 1 WHERE account_id=$1', [claim.champion_account]);
      const liv = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [claim.champion_account])).rows[0];
      if (liv) await client.query('INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
        [crypto.randomUUID(), liv.id, 'season_crown', JSON.stringify({ season, standing: claim.champion_standing })]);
    }
    const familyGang = claim.family_gang || fam?.id || null;
    if (familyGang) {
      await client.query('UPDATE gangs SET season_crowns = season_crowns + 1 WHERE id=$1', [familyGang]);
    }
    const settledCups: Array<{ cupId: string; cupName: string; winnerName: string | null; framework: string | null; metricLabel: string }> = [];
    for (const cup of cupWinners) {
      const insCup = await client.query(
        `INSERT INTO arena_season_cups (
           season, cup_id, cup_name, winner_account_id, winner_character_id,
           winner_name, framework, metric_label, metric_value, settled_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
         ON CONFLICT (season, cup_id) DO NOTHING
         RETURNING cup_id`,
        [
          Number(season),
          cup.cupId,
          cup.cupName,
          cup.winnerAccountId,
          cup.winnerCharacterId,
          cup.winnerName,
          cup.framework,
          cup.metricLabel,
          cup.metricValue,
        ],
      );
      settledCups.push({
        cupId: cup.cupId,
        cupName: cup.cupName,
        winnerName: cup.winnerName,
        framework: cup.framework,
        metricLabel: cup.metricLabel,
      });
      if (insCup.rowCount && cup.winnerAccountId) {
        let notifyCharId = cup.winnerCharacterId;
        if (!notifyCharId) {
          const liv = (await client.query(
            'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
            [cup.winnerAccountId],
          )).rows[0] as { id?: string } | undefined;
          notifyCharId = liv?.id || null;
        }
        if (notifyCharId) {
          await client.query(
            'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
            [
              crypto.randomUUID(),
              notifyCharId,
              'arena_cup_won',
              JSON.stringify({
                season: Number(season),
                cupId: cup.cupId,
                cupName: cup.cupName,
                winnerName: cup.winnerName,
                framework: cup.framework,
                metricLabel: cup.metricLabel,
              }),
            ],
          );
        }
      }
    }
    await client.query('COMMIT');
    clearArenaCache(pool);
    return {
      season,
      champion: claim.champion_name,
      family: claim.family_name,
      districts: claim.family_districts,
      arenaCups: settledCups,
    };
  } catch (error: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}

const CHARTER_EXEMPT_TREASURY = 10_000_000;
const CHARTER_TAX_RATE = 0.15;

export async function applySeasonDecompression(client: PoolClientLike, season: number) {
  const nextSeason = Math.floor(Number(season));
  // Atomic once-per-season latch so a retried rollover can NEVER re-tax gangs or re-halve garrisons/landmarks.
  await client.query(
    'INSERT INTO season_records (season, mod_id, crowned, decompressed) VALUES ($1, $2, false, false) ON CONFLICT (season) DO NOTHING',
    [nextSeason, seasonModOf(nextSeason).id],
  );
  const latch = await client.query(
    'UPDATE season_records SET decompressed=true WHERE season=$1 AND NOT decompressed RETURNING season',
    [nextSeason],
  );
  if (!latch.rowCount) {
    return {
      season: nextSeason,
      alreadyDecompressed: true,
      garrisonsDecayed: 0,
      gangsTaxed: 0,
      totalCharterTax: 0,
      landmarksDecayed: 0,
      snapshotsCaptured: 0,
    };
  }
  const base = Number(M3.SEIZE_BASE || 350_000);
  // Lock districts BEFORE gangs per canonical lock order.
  const heldDistricts = (await client.query(
    'SELECT id, garrison FROM districts WHERE holder_gang IS NOT NULL ORDER BY id FOR UPDATE',
  )).rows;
  let garrisonsDecayed = 0;
  for (const d of heldDistricts) {
    const curGarrison = Number(d.garrison || 0);
    if (curGarrison > base) {
      const decayed = Math.max(base, Math.floor((curGarrison + base) / 2));
      await client.query('UPDATE districts SET garrison=$2 WHERE id=$1', [d.id, decayed]);
      garrisonsDecayed++;
    }
  }

  const richGangs = (await client.query(
    'SELECT id, treasury FROM gangs WHERE NOT npc_flag AND treasury > $1 ORDER BY id FOR UPDATE',
    [CHARTER_EXEMPT_TREASURY],
  )).rows;
  let gangsTaxed = 0;
  let totalCharterTax = 0;
  if (richGangs.length) {
    await client.query('SELECT 1 FROM street_tax WHERE id=1 FOR UPDATE');
    for (const g of richGangs) {
      const tax = Math.floor((Number(g.treasury) - CHARTER_EXEMPT_TREASURY) * CHARTER_TAX_RATE);
      if (tax <= 0) continue;
      await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [g.id, tax]);
      await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
      await client.query(
        `INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty)
         VALUES ($1, NULL, 'cash', $2, 'season:charter', $3)`,
        [crypto.randomUUID(), -tax, g.id],
      );
      gangsTaxed++;
      totalCharterTax += tax;
    }
  }

  const landmarkRows = (await client.query(
    'SELECT district_id, amount FROM landmarks ORDER BY district_id FOR UPDATE',
  )).rows;
  let landmarksDecayed = 0;
  let landmarksExpired = 0;
  for (const lm of landmarkRows) {
    const curAmt = Number(lm.amount || 0);
    if (curAmt < Number(LANDMARKS.MIN_DEDICATE)) {
      // Expire legacy sub-floor plaques on season rollover so legacy monopolies release cleanly.
      await client.query('DELETE FROM landmarks WHERE district_id=$1', [lm.district_id]);
      landmarksExpired++;
    } else if (curAmt > Number(LANDMARKS.MIN_DEDICATE)) {
      const nextAmt = Math.max(Number(LANDMARKS.MIN_DEDICATE), Math.floor(curAmt * 0.5));
      await client.query('UPDATE landmarks SET amount=$2 WHERE district_id=$1', [lm.district_id, nextAmt]);
      landmarksDecayed++;
    }
  }

  const snapshots = await captureSeasonSnapshots(client, nextSeason);
  return {
    season: nextSeason,
    garrisonsDecayed,
    gangsTaxed,
    totalCharterTax,
    landmarksDecayed,
    landmarksExpired,
    snapshotsCaptured: snapshots.captured,
  };
}

// ── OPENING SPRINT (DAY 7) & HALFTIME CUP (DAY 45) ATOMIC SETTLEMENT ──────────────────────────
const MILESTONE_REWARD_TIERS = {
  opening_sprint: [
    { rank: 1, prestige: 15, steel: 2, gearTier: 'rare' as string | null, label: 'Opening Sprint Champion' },
    { rank: 2, prestige: 8, steel: 1, gearTier: null, label: 'Opening Sprint Runner-Up' },
    { rank: 3, prestige: 5, steel: 1, gearTier: null, label: 'Opening Sprint Podium' },
  ],
  halftime_cup: [
    { rank: 1, prestige: 30, steel: 3, gearTier: 'epic' as string | null, label: 'Halftime Cup Champion' },
    { rank: 2, prestige: 18, steel: 2, gearTier: 'rare' as string | null, label: 'Halftime Cup Runner-Up' },
    { rank: 3, prestige: 10, steel: 1, gearTier: null, label: 'Halftime Cup Podium' },
  ],
};

export async function settleSeasonMilestones(
  pool: DbPool,
  opts: { season?: number; day?: number } = {},
) {
  const season = opts.season !== undefined ? Math.floor(Number(opts.season)) : seasonIdxOf();
  const curDay = opts.day !== undefined ? Math.floor(Number(opts.day)) : (seasonDayOf() + 1);
  const dueSprint = curDay > OPENING_SPRINT_DAYS;
  const dueHalftime = curDay > HALFTIME_CUP_DAY;
  if (!dueSprint && !dueHalftime) {
    return { season, day: curDay, sprintAwarded: 0, halftimeAwarded: 0 };
  }

  let sprintAwarded = 0;
  let halftimeAwarded = 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO season_records (season, mod_id, crowned, decompressed, duel_champion_awarded) VALUES ($1, $2, false, false, false) ON CONFLICT (season) DO NOTHING',
      [season, seasonModOf(season).id],
    );

    const settleOne = async (
      milestone: 'opening_sprint' | 'halftime_cup',
      latchCol: 'sprint_settled' | 'halftime_settled',
      candidates: Array<{ id: string; account_id: string; name: string; is_agent: boolean; score: number }>,
    ) => {
      const latch = await client.query(
        `UPDATE season_records SET ${latchCol}=true WHERE season=$1 AND NOT ${latchCol} RETURNING season`,
        [season],
      );
      if (!latch.rowCount) return 0;
      const tiers = MILESTONE_REWARD_TIERS[milestone];
      let awarded = 0;
      for (let i = 0; i < Math.min(tiers.length, candidates.length); i++) {
        const w = candidates[i];
        const tier = tiers[i];
        if (!w || w.score <= 0) continue;
        const ins = await client.query(
          `INSERT INTO season_milestone_awards
             (season, milestone, rank, account_id, character_id, character_name, is_agent, score, prestige_awarded, steel_awarded, settled_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())
           ON CONFLICT (season, milestone, rank) DO NOTHING
           RETURNING rank`,
          [season, milestone, tier.rank, w.account_id, w.id, w.name, Boolean(w.is_agent), w.score, tier.prestige, tier.steel],
        );
        if (!ins.rowCount) continue;
        if (tier.prestige > 0) {
          await client.query(
            'UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + $2 WHERE account_id=$1',
            [w.account_id, tier.prestige],
          );
        }
        if (tier.steel > 0) {
          await client.query(
            'UPDATE characters SET shipment = COALESCE(shipment, 0) + $2 WHERE id=$1 AND alive',
            [w.id, tier.steel],
          );
        }
        let gearName: string | null = null;
        if (tier.gearTier) {
          const itemDef = pickMilestoneGear(tier.gearTier);
          if (itemDef) {
            await client.query('SAVEPOINT milestone_gear');
            try {
              await grantHotLootItem(client, { id: w.id, account_id: w.account_id } as CharacterRecord, itemDef, { source: milestone });
              gearName = String(itemDef.name || itemDef.id);
              await client.query('RELEASE SAVEPOINT milestone_gear');
            } catch {
              await client.query('ROLLBACK TO SAVEPOINT milestone_gear').catch(() => {});
            }
          }
        }
        await client.query(
          'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
          [
            crypto.randomUUID(),
            w.id,
            'season_milestone_won',
            JSON.stringify({
              season,
              milestone,
              rank: tier.rank,
              label: tier.label,
              score: w.score,
              prestige: tier.prestige,
              steel: tier.steel,
              ...(gearName ? { gearName } : {}),
            }),
          ],
        );
        awarded++;
      }
      return awarded;
    };

    const repairHouseAgentMilestone = async (
      milestone: 'opening_sprint' | 'halftime_cup',
      latchCol: 'sprint_settled' | 'halftime_settled',
    ) => {
      const hasHouse = (await client.query(
        `SELECT 1
           FROM season_milestone_awards m
           JOIN accounts a ON a.id = m.account_id
          WHERE m.season=$1 AND m.milestone=$2 AND ${houseAgentSqlCondition('a')}
          LIMIT 1`,
        [season, milestone],
      )).rows.length > 0;
      if (!hasHouse) return 0;
      const allExisting = (await client.query(
        `SELECT account_id, character_id, prestige_awarded, steel_awarded
           FROM season_milestone_awards
          WHERE season=$1 AND milestone=$2
          ORDER BY rank ASC
          FOR UPDATE`,
        [season, milestone],
      )).rows as Array<{ account_id: string; character_id: string; prestige_awarded: number; steel_awarded: number }>;
      for (const row of allExisting) {
        const p = Number(row.prestige_awarded || 0);
        const s = Number(row.steel_awarded || 0);
        if (p > 0) {
          await client.query(
            'UPDATE account_persistent SET prestige = GREATEST(0, COALESCE(prestige, 0) - $2) WHERE account_id=$1',
            [row.account_id, p],
          );
        }
        if (s > 0) {
          await client.query(
            'UPDATE characters SET shipment = GREATEST(0, COALESCE(shipment, 0) - $2) WHERE id=$1 AND alive',
            [row.character_id, s],
          );
        }
      }
      await client.query(
        'DELETE FROM season_milestone_awards WHERE season=$1 AND milestone=$2',
        [season, milestone],
      );
      await client.query(
        `UPDATE season_records SET ${latchCol}=false WHERE season=$1`,
        [season],
      );
      return allExisting.length;
    };

    if (dueSprint) {
      await repairHouseAgentMilestone('opening_sprint', 'sprint_settled');
      const sRows = (await client.query(
        `SELECT c.id, c.account_id, c.name, COALESCE(ap.agent_flag, false) AS is_agent,
                (COALESCE(ap.caper_best_score, 0) + COALESCE(c.season_kills, 0) * 180 + COALESCE(ap.clean_streak_best, 0) * 45 + COALESCE(ap.caper_streak, 0) * 60) AS score
           FROM characters c
           JOIN account_persistent ap ON ap.account_id = c.account_id
           JOIN accounts a ON a.id = c.account_id
          WHERE c.alive AND NOT COALESCE(c.is_npc, false) AND NOT COALESCE(ap.npc_flag, false)
            AND COALESCE(a.status, 'active') <> 'banned' AND ${nonHouseAgentSqlFilter('a')}
          ORDER BY score DESC, c.name ASC
          LIMIT 3`,
      )).rows as Array<{ id: string; account_id: string; name: string; is_agent: boolean; score: number | string }>;
      sprintAwarded = await settleOne(
        'opening_sprint',
        'sprint_settled',
        sRows.map((r) => ({ ...r, score: Math.floor(Number(r.score || 0)) })).filter((r) => r.score > 0),
      );
    }

    if (dueHalftime) {
      await repairHouseAgentMilestone('halftime_cup', 'halftime_settled');
      const hRows = (await client.query(
        `SELECT c.id, c.account_id, c.name, COALESCE(ap.agent_flag, false) AS is_agent,
                (
                  COALESCE(c.season_kills, 0) * 200
                  + COALESCE(ap.heists_pulled, 0) * 120
                  + FLOOR(SQRT(GREATEST(0, COALESCE(ap.cartel_damage, 0)))) * 2
                  + FLOOR(GREATEST(0, COALESCE(ap.caper_best_score, 0)) / 10.0)
                  + COALESCE(ap.caper_streak, 0) * 25
                  + COALESCE(ap.retired_elders, 0) * 150
                  + (CASE WHEN ap.bloodline_doctrine IS NOT NULL THEN 100 ELSE 0 END)
                  + FLOOR(SQRT(GREATEST(0, COALESCE(ap.monument_built, 0)) / 1000.0)) * 5
                ) AS score
           FROM characters c
           JOIN account_persistent ap ON ap.account_id = c.account_id
           JOIN accounts a ON a.id = c.account_id
          WHERE c.alive AND NOT COALESCE(c.is_npc, false) AND NOT COALESCE(ap.npc_flag, false)
            AND COALESCE(a.status, 'active') <> 'banned' AND ${nonHouseAgentSqlFilter('a')}
          ORDER BY score DESC, c.name ASC
          LIMIT 3`,
      )).rows as Array<{ id: string; account_id: string; name: string; is_agent: boolean; score: number | string }>;
      halftimeAwarded = await settleOne(
        'halftime_cup',
        'halftime_settled',
        hRows.map((r) => ({ ...r, score: Math.floor(Number(r.score || 0)) })).filter((r) => r.score > 0),
      );
    }

    await client.query('COMMIT');
    if (sprintAwarded > 0 || halftimeAwarded > 0) clearArenaCache(pool);
    return { season, day: curDay, sprintAwarded, halftimeAwarded };
  } catch (error: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
