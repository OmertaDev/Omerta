import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// Risk-to-Earn Phase 3 — TERRITORY RACKETS: productive, SEIZABLE capital. ONE racket per district,
// owned by whoever holds the turf. Established on your own turf (the treasury pays), income accrues
// to the treasury (lazy, collected on demand, capped at TERRITORY_CAP_MS), and the whole operation
// TRANSFERS to the victor when the district is seized — so wars fight over income streams, not just
// a one-time treasury cut (the audit's B4/B7). §10.4: `territory:establish` is a treasury cash SINK,
// `territory:income` a treasury cash FAUCET — both character_id NULL (gang-level, like gang:war), so
// the character-cash check is untouched and the treasury check reconciles them. The on-chain
// tradeable-NFT layer (minted_onchain) is dormant/deferred, the M6 pattern.
import { postPower } from './roster.ts';
import { GameError, assertStreetActor, bus, effectiveStat, gainRespect, ledger, loadOwned, notify } from './game.ts';
import { DISTRICTS, TERRITORY_RACKETS, TERRITORY_TYPES, TURF_SKIRMISH, territoryTierOf, territoryTypeOf, territoryBuildCost, territoryFortCost, territoryRankOf, syndicateOf, TERRITORY_SYNDICATE_MIN, levelOf, CONSTANTS, rosterMult, charterFx, M3, SOV, jailed, hospitalized, safeHoused, witproActive, usd, art , coolLeft, coolWait, dayOf, districtNeighbours, seasonActOf, TURF_PAYROLL, turfPayrollDueOf, worldNpcOf } from './rules.ts';
import { assertNoPendingTruceOffer, canCommand, recordInfrastructureWarPoints } from './social/shared.ts';
import { claimMatchingSabotage } from './social/contracts.ts';
import { serviceGangWarBonds, recordTurfMomentum } from './social/gangs.ts';
import { ALLIANCE_DEFENSE_BONUS, alliesOf, pactActive } from './diplomacy.ts';
import { addHotLootPity, rollActivityHotLoot } from './hotloot.ts';

async function liveGangRole(client: PoolClientLike, gangId: DomainValue, characterId: DomainValue): Promise<string | null> {
  if (!gangId) return null;
  return (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [gangId, characterId],
  )).rows[0]?.role || null;
}
const isTopCommand = (role: string | null) => role === 'boss' || role === 'underboss';

function assertTerritoryActor(ch: CharacterRecord, verb: string) {
  if (jailed(ch)) throw new GameError('jailed', `Cannot ${verb} from lockup.`);
  if (hospitalized(ch)) throw new GameError('hosp', `Recover from the hospital before you ${verb}.`);
  if (safeHoused(ch)) throw new GameError('safe', `Surface from the safehouse before you ${verb}.`);
  if (witproActive(ch)) throw new GameError('witpro', `Cannot ${verb} under witness protection.`);
}

const ratePerHr = (racket: DomainValue) => (territoryTierOf(racket.tier)?.incomePerHr || 0) * territoryTypeOf(racket.kind).incomeMult;

// STEP FIVE — a specialist's passive fortitude bonus (from the effStat snapshot at assign), and the
// net scrutiny growth-rate net of a specialist's resistance. All defensive/risk — no §10.4.
// Wave 7 / Audit D1-025: a jailed, hospitalized, safehoused or witpro-hidden specialist provides no live cover.
async function specialistLive(client: Queryable, r: DomainValue) {
  if (!r?.specialist) return false;
  const c = (await client.query(
    'SELECT alive, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE id=$1',
    [r.specialist],
  )).rows[0];
  if (!c || !c.alive) return false;
  return !jailed(c) && !hospitalized(c) && !safeHoused(c) && !witproActive(c);
}
const specFort = (r: DomainValue, specActive = true) => (r.specialist && specActive) ? Math.floor(Number(r.spec_power || 0) / CONSTANTS.SPECIALIST_FORT_DIV) : 0;
const scrutinyNet = (r: DomainValue, heatMult = 1, specActive = true) => {
  const mult = (r.specialist && specActive) ? CONSTANTS.SPECIALIST_SCRUTINY_MULT : 1;
  return territoryTypeOf(r.kind).scrutinyPerHr * mult * heatMult - CONSTANTS.TERRITORY_SCRUTINY_DECAY_HR;
};
async function familyMults(client: PoolClientLike, gangId: DomainValue, charter: DomainValue) {
  return {
    heatMult: rosterMult(await postPower(client, gangId, 'capo'), M3.ROSTER_CAPO_SCRUTINY_PER) * charterFx(charter, 'scrutinyMult'),
    padMult: rosterMult(await postPower(client, gangId, 'bagman'), M3.ROSTER_BAGMAN_UPKEEP_PER) * charterFx(charter, 'upkeepMult'),
  };
}
const scrutinyStartMs = (r: DomainValue) => Math.max(new Date(r.scrutiny_at).getTime(), r.op_ghost_until ? new Date(r.op_ghost_until).getTime() : 0);

function accrued(racket: DomainValue, now = Date.now()) {
  if (!territoryTierOf(racket.tier)) return 0;
  const effectiveNow = racket.upkeep_at
    ? Math.min(now, new Date(racket.upkeep_at).getTime() + CONSTANTS.TERRITORY_UPKEEP_COLD_MS)
    : now;
  const elapsed = Math.min(effectiveNow - new Date(racket.last_income_at).getTime(), CONSTANTS.TERRITORY_CAP_MS);
  return Math.floor(ratePerHr(racket) * Math.max(0, elapsed) / 3600000);
}

export const territoryUpkeepScale = (heldCount = 1) =>
  heldCount >= 3 ? 1 + 0.30 * Math.max(0, heldCount - 2) : 1;

export interface EmpireOverextensionStatus {
  heldCount: number;
  builtCount: number;
  requiredBuilt: number;
  unfortifiedDistricts: string[];
  graceDistricts: string[];
  overextended: boolean;
  claimDiscountMult: number;
}

export const OVEREXTENSION_CLAIM_DISCOUNT_MULT = 0.85;
export const OVEREXTENSION_GRACE_MS = 24 * 3600 * 1000;

// Wave 4: Multi-district unfortified overextension — holding 3+ core districts past a 24h consolidation
// grace window without building infrastructure (territory rackets or standing sovereignty strongholds)
// on at least (held - 1) districts exposes unfortified turf to a 15% claim discount and hourly garrison erosion.
export async function empireOverextensionOf(db: Queryable, gangId: DomainValue, nowMs = Date.now()): Promise<EmpireOverextensionStatus> {
  if (!gangId) {
    return { heldCount: 0, builtCount: 0, requiredBuilt: 0, unfortifiedDistricts: [], graceDistricts: [], overextended: false, claimDiscountMult: 1 };
  }
  const coreIds = new Set(DISTRICTS.map((d: DomainValue) => String(d.id)));
  const heldRows = (await db.query(
    'SELECT id, seized_at FROM districts WHERE holder_gang=$1 ORDER BY id ASC',
    [gangId],
  )).rows as Array<{ id?: string; seized_at?: string | Date | null }>;
  const heldDistricts = heldRows.filter((r) => r.id && coreIds.has(String(r.id)));
  const heldCount = heldDistricts.length;
  if (heldCount < 3) {
    return { heldCount, builtCount: 0, requiredBuilt: 0, unfortifiedDistricts: [], graceDistricts: [], overextended: false, claimDiscountMult: 1 };
  }
  const racketRes = await db.query('SELECT district_id FROM territory_rackets WHERE owner_gang=$1', [gangId]);
  const sovRes = await db.query('SELECT district_id, upkeep_at FROM sov_structures WHERE gang_id=$1', [gangId]);
  const fortified = new Set<string>();
  for (const r of racketRes.rows as Array<{ district_id?: string }>) {
    if (r.district_id) fortified.add(String(r.district_id));
  }
  for (const s of sovRes.rows as Array<{ district_id?: string; upkeep_at?: string | Date | null }>) {
    if (!s.district_id || !s.upkeep_at) continue;
    if (nowMs - new Date(s.upkeep_at).getTime() <= SOV.CRUMBLE_MS) {
      fortified.add(String(s.district_id));
    }
  }
  const unfortifiedDistricts: string[] = [];
  const graceDistricts: string[] = [];
  for (const d of heldDistricts) {
    const id = String(d.id);
    if (fortified.has(id)) continue;
    const seizedMs = d.seized_at ? new Date(d.seized_at).getTime() : NaN;
    if (Number.isFinite(seizedMs) && nowMs - seizedMs >= OVEREXTENSION_GRACE_MS) {
      unfortifiedDistricts.push(id);
    } else {
      graceDistricts.push(id);
    }
  }
  const builtCount = heldCount - unfortifiedDistricts.length - graceDistricts.length;
  const requiredBuilt = heldCount - 1;
  const overextended = builtCount < requiredBuilt && unfortifiedDistricts.length > 0;
  return {
    heldCount,
    builtCount,
    requiredBuilt,
    unfortifiedDistricts,
    graceDistricts,
    overextended,
    claimDiscountMult: overextended ? OVEREXTENSION_CLAIM_DISCOUNT_MULT : 1,
  };
}

export async function sweepOverextendedTurf(pool: DbPool) {
  const coreIds = DISTRICTS.map((d: DomainValue) => String(d.id));
  const base = Number(M3.SEIZE_BASE || 350_000);
  const gangs = (await pool.query(
    `SELECT holder_gang AS gang_id, COUNT(*)::int AS cnt
       FROM districts
      WHERE holder_gang IS NOT NULL AND id = ANY($1::text[])
      GROUP BY holder_gang
     HAVING COUNT(*) >= 3`,
    [coreIds],
  )).rows as Array<{ gang_id: string; cnt: number }>;
  let chipped = 0;
  let notified = 0;
  for (const row of gangs) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const status = await empireOverextensionOf(client, row.gang_id);
      if (!status.overextended) {
        await client.query('COMMIT');
        continue;
      }
      const affected: string[] = [];
      let gangChipped = 0;
      let gangNotified = 0;
      for (const distId of [...status.unfortifiedDistricts].sort()) {
        const d = (await client.query(
          'SELECT id, holder_gang, garrison FROM districts WHERE id=$1 FOR UPDATE',
          [distId],
        )).rows[0] as { id?: string; holder_gang?: string | null; garrison?: number | string } | undefined;
        if (!d || String(d.holder_gang || '') !== String(row.gang_id)) continue;
        const curGarrison = Number(d.garrison || 0);
        if (curGarrison > base) {
          const nextGarrison = Math.max(base, Math.floor(base + (curGarrison - base) * 0.95));
          if (nextGarrison < curGarrison) {
            await client.query('UPDATE districts SET garrison=$2 WHERE id=$1', [distId, nextGarrison]);
            gangChipped++;
            affected.push(distId);
          }
        }
      }
      if (affected.length > 0) {
        const boss = (await client.query(
          `SELECT c.id
             FROM gang_members gm
             JOIN characters c ON c.id = gm.character_id AND c.alive
            WHERE gm.gang_id=$1 AND gm.role='boss'
            LIMIT 1`,
          [row.gang_id],
        )).rows[0] as { id?: string } | undefined;
        if (boss?.id) {
          const recent = (await client.query(
            `SELECT 1 FROM notifications
              WHERE character_id=$1 AND type='turf_overextended' AND created_at > now() - interval '24 hours'
              LIMIT 1`,
            [boss.id],
          )).rows[0];
          if (!recent) {
            await notify(client, boss.id, 'turf_overextended', {
              districts: affected,
              builtCount: status.builtCount,
              requiredBuilt: status.requiredBuilt,
            });
            gangNotified++;
          }
        }
      }
      await client.query('COMMIT');
      chipped += gangChipped;
      notified += gangNotified;
    } catch {
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      client.release();
    }
  }
  return { chipped, notified };
}

// Wave 10: Daily quadratic Protection Payroll for multi-district hegemony (2+ districts) + Act II/III/IV Cartel counter-raids.
export async function sweepTurfPayrollAndCartels(pool: DbPool, opts: { force?: boolean; day?: number } = {}) {
  const nowMs = Date.now();
  const today = opts.day !== undefined ? Math.floor(Number(opts.day)) : dayOf();
  let payrollPaid = 0;
  let payrollBurned = 0;
  let delinquentDecayed = 0;
  let contestsOpened = 0;
  let cartelChipped = 0;

  // 1) Quadratic Protection Payroll on families holding 2+ districts (once per 24h)
  const holders = (await pool.query(
    `SELECT d.holder_gang AS gang_id, COUNT(*)::int AS cnt
       FROM districts d
       JOIN gangs g ON g.id = d.holder_gang AND NOT COALESCE(g.npc_flag, false)
      WHERE d.holder_gang IS NOT NULL
      GROUP BY d.holder_gang
     HAVING COUNT(*) >= $1`,
    [TURF_PAYROLL.MIN_DISTRICTS],
  )).rows as Array<{ gang_id: string; cnt: number }>;

  for (const hRow of holders) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Canonical lock order: districts BEFORE gangs (prevents deadlocks with turf contests/seizures).
      const heldRows = (await client.query(
        'SELECT id, garrison, contest_until FROM districts WHERE holder_gang=$1 ORDER BY id FOR UPDATE',
        [hRow.gang_id],
      )).rows;
      if (heldRows.length < TURF_PAYROLL.MIN_DISTRICTS) {
        await client.query('COMMIT');
        continue;
      }
      const g = (await client.query(
        'SELECT id, name, treasury, charter, turf_payroll_at FROM gangs WHERE id=$1 FOR UPDATE',
        [hRow.gang_id],
      )).rows[0];
      if (!g) { await client.query('COMMIT'); continue; }
      const lastMs = g.turf_payroll_at ? new Date(g.turf_payroll_at).getTime() : 0;
      if (!opts.force) {
        if (lastMs === 0) {
          // Newly crossed >= MIN_DISTRICTS: grant initial 24h billing grace period before first payroll/decay.
          await client.query('UPDATE gangs SET turf_payroll_at = now() WHERE id=$1', [g.id]);
          await client.query('COMMIT');
          continue;
        }
        if (nowMs - lastMs < 24 * 3600 * 1000) {
          await client.query('COMMIT');
          continue;
        }
      }
      const due = turfPayrollDueOf(heldRows.length, g.charter);
      const treasury = Math.floor(Number(g.treasury || 0));
      const bidDistRows = (await client.query(
        'SELECT DISTINCT district_id FROM district_bids WHERE district_id = ANY($1::text[])',
        [heldRows.map((d: DomainValue) => String(d.id))],
      )).rows as Array<{ district_id: string }>;
      const districtsWithBids = new Set(bidDistRows.map((r) => String(r.district_id)));
      if (due > 0 && treasury >= due) {
        await client.query('UPDATE gangs SET treasury = treasury - $2, turf_payroll_at = now() WHERE id=$1', [g.id, due]);
        await ledger(client, { currency: 'cash', amount: -due, reason: 'territory:payroll', counterparty: g.id });
        payrollPaid++;
        payrollBurned += due;
      } else if (due > 0) {
        await client.query('UPDATE gangs SET turf_payroll_at = now() WHERE id=$1', [g.id]);
        const affected: string[] = [];
        for (const d of heldRows) {
          const curG = Math.floor(Number(d.garrison || 0));
          const nextG = Math.max(TURF_PAYROLL.FLOOR_GARRISON, Math.floor(curG * (1 - TURF_PAYROLL.DECAY_PCT)));
          const openContest = nextG <= TURF_PAYROLL.CONTEST_TRIGGER_GARRISON
            && d.contest_until == null
            && !districtsWithBids.has(String(d.id));
          if (openContest) {
            const nextContestUntil = new Date(nowMs + TURF_PAYROLL.CONTEST_MS);
            await client.query(
              'UPDATE districts SET garrison=$2, contest_until=$3 WHERE id=$1',
              [d.id, nextG, nextContestUntil],
            );
            d.garrison = nextG;
            d.contest_until = nextContestUntil;
            contestsOpened++;
          } else if (nextG < curG) {
            await client.query('UPDATE districts SET garrison=$2 WHERE id=$1', [d.id, nextG]);
            d.garrison = nextG;
          }
          delinquentDecayed++;
          affected.push(String(d.id));
        }
        const boss = (await client.query(
          `SELECT c.id FROM gang_members gm JOIN characters c ON c.id = gm.character_id AND c.alive
            WHERE gm.gang_id=$1 AND gm.role='boss' LIMIT 1`,
          [g.id],
        )).rows[0];
        if (boss?.id) {
          await notify(client, boss.id, 'turf_payroll_delinquent', { due, treasury, districts: affected });
        }
      }
      // Wave 11: Auto-open a 24h contest on the weakest unfortified district of any overextended 3+ district hegemon.
      if (heldRows.length >= 3) {
        const overext = await empireOverextensionOf(client, g.id, nowMs);
        if (overext.overextended && overext.unfortifiedDistricts.length > 0) {
          const unfortSet = new Set(overext.unfortifiedDistricts);
          const candidate = heldRows
            .filter((d: DomainValue) => unfortSet.has(String(d.id))
              && d.contest_until == null
              && !districtsWithBids.has(String(d.id)))
            .sort((a: DomainValue, b: DomainValue) => Number(a.garrison || 0) - Number(b.garrison || 0)
              || String(a.id).localeCompare(String(b.id)))[0];
          if (candidate) {
            const nextContestUntil = new Date(nowMs + TURF_PAYROLL.CONTEST_MS);
            await client.query(
              'UPDATE districts SET contest_until=$2 WHERE id=$1',
              [candidate.id, nextContestUntil],
            );
            candidate.contest_until = nextContestUntil;
            contestsOpened++;
            const boss = (await client.query(
              `SELECT c.id FROM gang_members gm JOIN characters c ON c.id = gm.character_id AND c.alive
                WHERE gm.gang_id=$1 AND gm.role='boss' LIMIT 1`,
              [g.id],
            )).rows[0];
            if (boss?.id) {
              await notify(client, boss.id, 'turf_overextended_contest', {
                district: String(candidate.id),
                builtCount: overext.builtCount,
                requiredBuilt: overext.requiredBuilt,
              });
            }
          }
        }
      }
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      client.release();
    }
  }

  // 2) Act II / Act III / Act IV Cartel Counter-Raids on adjacent unfortified player districts (1x/day)
  const actId = seasonActOf(today).id;
  if (opts.force || actId === 'act2_cartel_surge' || actId === 'act3_the_squeeze' || actId === 'act4_reckoning') {
    const cartelRows = (await pool.query(
      'SELECT d.id, d.npc_holder, wn.strength FROM districts d LEFT JOIN world_npcs wn ON wn.npc_id = d.npc_holder WHERE d.npc_holder IS NOT NULL',
    )).rows;
    const activeCartelDistricts = new Set<string>();
    for (const cr of cartelRows) {
      const fix = worldNpcOf(cr.npc_holder);
      const maxStr = Math.max(1, Number(fix?.max || 1));
      const str = cr.strength != null ? Number(cr.strength) : maxStr;
      if (str / maxStr >= 0.5) activeCartelDistricts.add(String(cr.id));
    }
    if (activeCartelDistricts.size > 0) {
      const targets = (await pool.query(
        `SELECT d.id, d.cartel_raid_day
           FROM districts d
           JOIN gangs g ON g.id = d.holder_gang AND NOT COALESCE(g.npc_flag, false)
          WHERE d.holder_gang IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM sov_structures s
               WHERE s.district_id = d.id AND s.gang_id = d.holder_gang AND s.upkeep_at > now() - interval '72 hours'
            )`,
      )).rows;
      for (const t of targets) {
        if (!opts.force && Number(t.cartel_raid_day || 0) === today) continue;
        const nbs = districtNeighbours(t.id);
        if (!nbs.some((nb: string) => activeCartelDistricts.has(nb))) continue;
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const dRow = (await client.query(
            'SELECT id, holder_gang, garrison, cartel_raid_day FROM districts WHERE id=$1 FOR UPDATE',
            [t.id],
          )).rows[0];
          if (!dRow || !dRow.holder_gang || (!opts.force && Number(dRow.cartel_raid_day || 0) === today)) {
            await client.query('COMMIT');
            continue;
          }
          const gRow = (await client.query('SELECT npc_flag FROM gangs WHERE id=$1', [dRow.holder_gang])).rows[0];
          if (!gRow || gRow.npc_flag) {
            await client.query('COMMIT');
            continue;
          }
          const hasFort = (await client.query(
            `SELECT 1 FROM sov_structures
              WHERE district_id=$1 AND gang_id=$2 AND upkeep_at > now() - interval '72 hours'
              LIMIT 1`,
            [dRow.id, dRow.holder_gang],
          )).rows[0];
          if (hasFort) {
            await client.query('COMMIT');
            continue;
          }
          const curG = Math.floor(Number(dRow.garrison || 0));
          const nextG = Math.max(TURF_PAYROLL.FLOOR_GARRISON, Math.floor(curG * (1 - TURF_PAYROLL.CARTEL_CHIP_PCT)));
          await client.query(
            'UPDATE districts SET garrison=$2, cartel_raid_day=$3 WHERE id=$1',
            [dRow.id, nextG, today],
          );
          await client.query('COMMIT');
          if (nextG < curG) cartelChipped++;
        } catch {
          await client.query('ROLLBACK').catch(() => {});
        } finally {
          client.release();
        }
      }
    }
  }

  return { payrollPaid, payrollBurned, delinquentDecayed, contestsOpened, cartelChipped };
}

function upkeepOwed(racket: DomainValue, now = Date.now(), padMult = 1, heldCount = 1) {
  if (!territoryTierOf(racket.tier)) return 0;
  const elapsed = Math.min(now - new Date(racket.upkeep_at).getTime(), CONSTANTS.TERRITORY_UPKEEP_CAP_MS);
  return Math.floor(ratePerHr(racket) * (CONSTANTS.TERRITORY_UPKEEP_BPS / 10000) * Math.max(0, elapsed) / 3600000 * padMult * territoryUpkeepScale(heldCount));
}
const isCold = (racket: DomainValue, now = Date.now()) =>
  now - new Date(racket.upkeep_at).getTime() >= CONSTANTS.TERRITORY_UPKEEP_COLD_MS;

function decayedScrutiny(r: DomainValue, now = Date.now(), heatMult = 1, specActive = true) {
  const net = scrutinyNet(r, heatMult, specActive); // step five: a live specialist's resistance folds into the rate
  const hrs = Math.max(0, now - scrutinyStartMs(r)) / 3600000; // …and a ghost window skips its hours entirely
  return Math.max(0, Math.min(CONSTANTS.TERRITORY_SCRUTINY_CAP, Number(r.scrutiny) + net * hrs));
}

async function resolveTerritoryRaid(r: DomainValue, treasury: DomainValue, client: PoolClientLike, h: ActionContext, gangId: DomainValue, actorId: DomainValue, heatMult = 1) {
  const now = Date.now();
  const specActive = await specialistLive(client, r);
  const net = scrutinyNet(r, heatMult, specActive); // step five: a specialist dropping net ≤ 0 means no crackdown
  const stored = Number(r.scrutiny);
  const hrs = Math.max(0, now - scrutinyStartMs(r)) / 3600000;
  const eff = Math.max(0, Math.min(CONSTANTS.TERRITORY_SCRUTINY_CAP, stored + net * hrs));
  if (net > 0 && eff >= CONSTANTS.TERRITORY_RAID_THRESHOLD) {
    const hrsAbove = stored >= CONSTANTS.TERRITORY_RAID_THRESHOLD ? hrs
      : Math.max(0, hrs - (CONSTANTS.TERRITORY_RAID_THRESHOLD - stored) / net);
    const minAbove = Math.min(1440, hrsAbove * 60);
    const p = Number(process.env.TERRITORY_RAID_P ?? CONSTANTS.TERRITORY_RAID_P_PER_MIN);
    const pWindow = 1 - Math.pow(1 - p, minAbove);
    const roll = Math.random();
    if (roll < pWindow) {
      const seized = accrued(r);
      const fine = Math.min(Math.floor(territoryBuildCost(r.tier) * CONSTANTS.TERRITORY_RAID_FINE_RATE), Math.max(0, Math.floor(treasury)));
      await client.query('UPDATE territory_rackets SET scrutiny=0, scrutiny_at=now(), last_income_at=now() WHERE district_id=$1', [r.district_id]);
      if (fine > 0) await h.ledger(client, { currency: 'cash', amount: -fine, reason: 'territory:raid', counterparty: gangId });
      await h.rngLog(client, actorId, `territory:raid:${r.district_id}`, roll, `raided (P ${pWindow.toFixed(4)}, seized $${seized}, fined $${fine})`);
      return { raided: true, district: r.district_id, seized, fine };
    }
  }
  await client.query('UPDATE territory_rackets SET scrutiny=$2, scrutiny_at=now() WHERE district_id=$1', [r.district_id, eff]);
  return { raided: false, fine: 0 };
}

export async function setDistrictPolicy(ch: CharacterRecord, districtId: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss sets district policy.');
  }
  assertTerritoryActor(ch, 'set district policy');
  if (!DISTRICTS.find((x: DomainValue) => x.id === districtId)) throw new GameError('bad_district', 'No such district.');
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  const d = (await client.query('SELECT * FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  const g = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not set player district policy.');
  if (!isTopCommand(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss sets district policy.');
  }
  if (!d || d.holder_gang !== h.owned.gangId) {
    throw new GameError('turf', 'Your family must hold that district to set its policy.');
  }
  const parseStrictInt = (v: DomainValue) => {
    if (typeof v === 'number') return Number.isSafeInteger(v) ? v : NaN;
    if (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v)) {
      const n = Number(v.trim());
      return Number.isSafeInteger(n) ? n : NaN;
    }
    return NaN;
  };
  let nextProtection = Number(d.protection_bps || 0);
  if (body?.protectionBps !== undefined && body?.protectionBps !== null) {
    const p = parseStrictInt(body.protectionBps);
    if (!Number.isSafeInteger(p) || p < 0 || p > 1000) {
      throw new GameError('bad_policy', 'District protection pad must run 0 to 1000 bps (0%–10%).');
    }
    nextProtection = p;
  }
  let nextToll = Number(d.customs_toll_bps ?? 500);
  if (body?.customsTollBps !== undefined && body?.customsTollBps !== null) {
    const t = parseStrictInt(body.customsTollBps);
    if (!Number.isSafeInteger(t) || t < 200 || t > 900) {
      throw new GameError('bad_policy', 'District customs toll must run 200 to 900 bps (2%–9%).');
    }
    nextToll = t;
  }
  let blockadeUntil = d.customs_blockade_until || null;
  if (body?.blockade === true) {
    blockadeUntil = new Date(Date.now() + 12 * 3600 * 1000);
  } else if (body?.blockade === false) {
    blockadeUntil = null;
  }
  await client.query(
    'UPDATE districts SET protection_bps=$2, customs_toll_bps=$3, customs_blockade_until=$4 WHERE id=$1',
    [districtId, nextProtection, nextToll, blockadeUntil],
  );
  const blockadeSeconds = blockadeUntil ? Math.max(0, Math.ceil((new Date(blockadeUntil).getTime() - Date.now()) / 1000)) : 0;
  return {
    ok: true,
    op: 'territory_policy',
    district: districtId,
    protectionBps: nextProtection,
    customsTollBps: nextToll,
    blockadeActive: blockadeSeconds > 0,
    blockadeSeconds,
  };
}

export async function establishRacket(ch: CharacterRecord, districtId: DomainValue, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss runs the rackets.');
  assertTerritoryActor(ch, 'establish a racket');
  if (!DISTRICTS.find((d: DomainValue) => d.id === districtId)) throw new GameError('bad_district', 'No such district.');
  const type = territoryTypeOf(kind);
  if (kind && type.id !== kind) throw new GameError('bad_kind', `Pick a business: ${TERRITORY_TYPES.map((t: DomainValue) => t.name).join(', ')}.`);
  const d = (await client.query('SELECT holder_gang FROM districts WHERE id=$1 FOR UPDATE', [districtId])).rows[0];
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not establish player territory rackets.');
  if (!isTopCommand(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss runs the rackets.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  if (!d || d.holder_gang !== h.owned.gangId) throw new GameError('turf', 'Your family must hold that district first.');
  const existing = (await client.query('SELECT district_id FROM territory_rackets WHERE district_id=$1', [districtId])).rows[0];
  if (existing) throw new GameError('exists', 'An operation already runs there — upgrade it instead.');
  const tier = TERRITORY_RACKETS[0];
  if (Number(g.treasury) < tier.cost) throw new GameError('treasury', `Setting up an operation takes ${usd(tier.cost)} from the treasury.`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, tier.cost]);
  await client.query('INSERT INTO territory_rackets (district_id, owner_gang, tier, kind) VALUES ($1,$2,1,$3)', [districtId, h.owned.gangId, type.id]);
  await h.ledger(client, { currency: 'cash', amount: -tier.cost, reason: 'territory:establish', counterparty: h.owned.gangId });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - tier.cost;
  return { ok: true, district: districtId, tier: 1, kind: type.id, name: `${tier.name} ${type.name}`,
    spent: tier.cost, incomePerHr: Math.floor(tier.incomePerHr * type.incomeMult) };
}

export async function upgradeRacket(
  ch: CharacterRecord,
  districtId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelockedCharIds: ReadonlySet<string> | null = null,
) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss runs the rackets.');
  assertTerritoryActor(ch, 'upgrade a racket');
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not upgrade player territory rackets.');
  if (!isTopCommand(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss runs the rackets.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const r = (await client.query('SELECT * FROM territory_rackets WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!r) throw new GameError('no_racket', 'No operation there to upgrade.');
  if (r.owner_gang !== h.owned.gangId) throw new GameError('not_yours', "That's not your operation.");
  const next = territoryTierOf(Number(r.tier) + 1);
  if (!next) throw new GameError('maxed', 'That operation already runs at full strength.');
  if (isCold(r)) throw new GameError('cold', 'That operation is dark — pay its pad before you pour money into it.');
  const { heatMult, padMult } = await familyMults(client, h.owned.gangId, g.charter);
  const heldCount = Number((await client.query('SELECT COUNT(*) n FROM districts WHERE holder_gang=$1', [h.owned.gangId])).rows[0]?.n || 0);
  const upkeepDue = upkeepOwed(r, Date.now(), padMult, heldCount);
  if (Number(g.treasury) < next.cost + upkeepDue) {
    throw new GameError('treasury', upkeepDue > 0
      ? `${art(next.name, 'The')} takes ${usd(next.cost)} from the treasury plus ${usd(upkeepDue)} unpaid upkeep.`
      : `${art(next.name, 'The')} takes ${usd(next.cost)} from the treasury.`);
  }
  const raid = await resolveTerritoryRaid(r, Number(g.treasury), client, h, h.owned.gangId, ch.id, heatMult);
  let raidFine = 0;
  if (raid.raided) {
    raidFine = raid.fine;
    if (Number(g.treasury) - raidFine < next.cost + upkeepDue) {
      if (raidFine > 0) {
        await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, raidFine]);
        if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - raidFine;
      }
      return {
        ok: true,
        collect: 'territory',
        upgraded: false,
        district: districtId,
        tier: Number(r.tier),
        kind: r.kind,
        raided: [{ district: districtId, seized: raid.seized, fine: raidFine }],
        reason: 'treasury_short_after_raid',
      };
    }
    r.last_income_at = new Date();
  }
  const pending = accrued(r);
  await client.query(
    'UPDATE gangs SET treasury = treasury - $2 - $5 + $3 - $4, territory_earned = territory_earned + $3 WHERE id=$1',
    [h.owned.gangId, next.cost, pending, raidFine, upkeepDue],
  );
  await client.query('UPDATE territory_rackets SET tier=$2, last_income_at=now(), upkeep_at=now() WHERE district_id=$1', [districtId, next.tier]);
  await h.ledger(client, { currency: 'cash', amount: -next.cost, reason: 'territory:establish', counterparty: h.owned.gangId });
  if (upkeepDue > 0) {
    await h.ledger(client, { currency: 'cash', amount: -upkeepDue, reason: 'territory:upkeep', counterparty: h.owned.gangId });
  }
  let bondServiced = 0;
  if (pending > 0) {
    await h.ledger(client, { currency: 'cash', amount: pending, reason: 'territory:income', counterparty: h.owned.gangId });
    bondServiced = await serviceGangWarBonds(client, h.owned.gangId, pending, h.ledger, ch, prelockedCharIds);
  }
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - next.cost - upkeepDue + pending - raidFine - bondServiced;
  return { ok: true, upgraded: true, district: districtId, tier: next.tier, kind: r.kind, name: `${next.name} ${territoryTypeOf(r.kind).name}`, collected: pending,
    spent: next.cost, ...(upkeepDue > 0 ? { upkeepPaid: upkeepDue } : {}), incomePerHr: Math.floor(next.incomePerHr * territoryTypeOf(r.kind).incomeMult),
    ...(raid.raided ? { raided: { seized: raid.seized, fine: raid.fine } } : {}) };
}

export async function collectTerritory(
  ch: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  prelockedCharIds: ReadonlySet<string> | null = null,
) {
  if (!h.owned.gangId) throw new GameError('no_gang', "You're not in a family.");
  if (jailed(ch)) throw new GameError('jailed', 'Cannot collect territory take from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — collection waits until you recover.");
  if (safeHoused(ch))
    throw new GameError('safe', 'The runners report to a man on the street, not a ghost — collection waits until you surface.');
  if (witproActive(ch))
    throw new GameError('witpro', 'Witness protection cuts off the street — collection waits until you surface.');
  if (h.owned.gangRole === 'associate') {
    throw new GameError('probation', 'Probationary associates cannot collect family territory take until made soldier.');
  }
  const g = (await client.query('SELECT treasury, charter FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  const liveRole = await liveGangRole(client, h.owned.gangId, ch.id);
  if (!liveRole) throw new GameError('no_gang', "You're not in a family.");
  if (liveRole === 'associate') {
    throw new GameError('probation', 'Probationary associates cannot collect family territory take until made soldier.');
  }
  const rackets = (await client.query('SELECT * FROM territory_rackets WHERE owner_gang=$1 ORDER BY district_id FOR UPDATE', [h.owned.gangId])).rows;
  const syndicate = syndicateOf(rackets);
  const synActive = Boolean(syndicate);
  let total = 0, cold = 0, fines = 0; const raids: DomainValue[] = [];
  let running = Number(g.treasury);   // the running treasury (for each raid's fine clamp)
  const { heatMult } = await familyMults(client, h.owned.gangId, g.charter);
  const nowMs = Date.now();
  for (const r of rackets) {
    if (isCold(r, nowMs)) { cold++; continue; }
    const raid = await resolveTerritoryRaid(r, running, client, h, h.owned.gangId, ch.id, heatMult);
    if (raid.raided) { fines += raid.fine; running -= raid.fine; raids.push({ district: raid.district, seized: raid.seized, fine: raid.fine }); continue; }
    const rawInc = accrued(r, nowMs);
    const inc = synActive ? Math.floor(rawInc * 1.15) : rawInc;
    if (inc > 0) {
      total += inc;
      running += inc;
      if (synActive) {
        const elapsedMs = Math.max(0, Math.min(nowMs - new Date(r.last_income_at).getTime(), CONSTANTS.TERRITORY_CAP_MS));
        const synScrutinyAdd = Math.min(5, (elapsedMs / 3_600_000) * 5);
        await client.query(
          'UPDATE territory_rackets SET last_income_at=now(), scrutiny = LEAST($2, scrutiny + $3) WHERE district_id=$1',
          [r.district_id, CONSTANTS.TERRITORY_SCRUTINY_CAP, synScrutinyAdd],
        );
      } else {
        await client.query('UPDATE territory_rackets SET last_income_at=now() WHERE district_id=$1', [r.district_id]);
      }
    }
  }
  if (total <= 0 && fines <= 0 && !raids.length) return { ok: true, collect: 'territory', collected: 0, ...(cold ? { cold } : {}) };
  if (total > 0 || fines > 0) {
    await client.query('UPDATE gangs SET treasury = treasury + $2 - $3, territory_earned = territory_earned + $2 WHERE id=$1', [h.owned.gangId, total, fines]);
  }
  let bondServiced = 0;
  if (total > 0) {
    await h.ledger(client, { currency: 'cash', amount: total, reason: 'territory:income', counterparty: h.owned.gangId });
    bondServiced = await serviceGangWarBonds(client, h.owned.gangId, total, h.ledger, ch, prelockedCharIds);
  }
  let kickback = 0;
  if (total > 0) {
    // Cap personal collector kickback at 5% of collected total and $250k per active racket so
    // family treasury collections never act as an uncapped personal cash faucet.
    const kickbackCap = 250_000 * Math.max(1, rackets.length);
    kickback = Math.min(Math.floor(total * 0.05), kickbackCap);
    if (kickback > 0) {
      ch.cash = Number(ch.cash) + kickback;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: kickback, reason: 'territory:kickback', counterparty: h.owned.gangId });
    }
  }
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) + total - fines - bondServiced;
  return {
    ok: true,
    collect: 'territory',
    collected: total,
    kickback,
    rackets: rackets.length,
    ...(synActive ? { syndicateBonus: true } : {}),
    ...(bondServiced > 0 ? { bondServiced } : {}),
    ...(cold ? { cold } : {}),
    ...(raids.length ? { raided: raids } : {}),
  };
}

export async function payTerritoryUpkeep(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss squares the pad.');
  assertTerritoryActor(ch, 'pay territory upkeep');
  const g = (await client.query('SELECT treasury, charter, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own territory rackets.');
  if (!isTopCommand(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss squares the pad.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const rackets = (await client.query('SELECT * FROM territory_rackets WHERE owner_gang=$1 ORDER BY district_id FOR UPDATE', [h.owned.gangId])).rows;
  if (!rackets.length) throw new GameError('none', 'Your family runs no operations — no pad to pay.');
  const { padMult } = await familyMults(client, h.owned.gangId, g.charter);
  const heldCount = Number((await client.query('SELECT COUNT(*) n FROM districts WHERE holder_gang=$1', [h.owned.gangId])).rows[0]?.n || 0);
  let treasury = Number(g.treasury), paid = 0, stillOwed = 0; const settled: DomainValue[] = [];
  for (const r of rackets) {
    const owed = upkeepOwed(r, Date.now(), padMult, heldCount);
    if (owed <= 0) continue;
    if (treasury >= owed) {
      treasury -= owed; paid += owed;
      await client.query('UPDATE territory_rackets SET upkeep_at=now() WHERE district_id=$1', [r.district_id]);
      settled.push({ district: r.district_id, paid: owed });
    } else stillOwed += owed;
  }
  if (paid > 0) {
    await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, paid]);
    await h.ledger(client, { currency: 'cash', amount: -paid, reason: 'territory:upkeep', counterparty: h.owned.gangId });
    if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - paid;
  }
  if (paid <= 0 && stillOwed <= 0)
    return { ok: true, upkeep: 'territory', paid: 0, message: 'The family owes nothing on its operations.' };
  return { ok: true, upkeep: 'territory', paid, operations: settled, ...(stillOwed > 0 ? { stillOwed } : {}) };
}

export async function fortifyRacket(ch: CharacterRecord, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss fortifies the rackets.');
  assertTerritoryActor(ch, 'fortify a racket');
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not fortify player territory rackets.');
  if (!isTopCommand(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss fortifies the rackets.');
  }
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const r = (await client.query('SELECT * FROM territory_rackets WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!r) throw new GameError('no_racket', 'No operation there to fortify.');
  if (r.owner_gang !== h.owned.gangId) throw new GameError('not_yours', "That's not your operation.");
  const level = Number(r.fortitude);
  if (level >= CONSTANTS.TERRITORY_FORT_MAX) throw new GameError('maxed', 'That operation is dug in as deep as it goes.');
  const cost = territoryFortCost(level, Number(r.tier));
  if (Number(g.treasury) < cost) throw new GameError('treasury', `Fortifying to level ${level + 1} takes ${usd(cost)} from the treasury.`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, cost]);
  await client.query('UPDATE territory_rackets SET fortitude=$2 WHERE district_id=$1', [districtId, level + 1]);
  await h.ledger(client, { currency: 'cash', amount: -cost, reason: 'territory:fortify', counterparty: h.owned.gangId });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - cost;
  return { ok: true, district: districtId, fortitude: level + 1, cost, max: CONSTANTS.TERRITORY_FORT_MAX,
    kind: r.kind, name: `${territoryTierOf(Number(r.tier))?.name || '—'} ${territoryTypeOf(r.kind).name}` };
}

export async function raidRivalRacket(ch: CharacterRecord, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'You need a family to bank the take.');
  if (ch.loc !== districtId) throw new GameError('district', "You have to be on their block to muscle in.", { district: districtId });
  assertStreetActor(ch, { hospCode: 'hospitalized', msgs: {
    jailed: 'Not from lockup.',
    hosp: "You're in no shape for muscle work.",
    safe: "You can't run a raid from a safehouse." } });  // P1.3
  if (levelOf(Number(ch.respect)) < CONSTANTS.TERRITORY_RIVAL_MIN_LVL)
    throw new GameError('rookie', `Muscling a rival operation takes level ${CONSTANTS.TERRITORY_RIVAL_MIN_LVL}.`);
  if (Number(ch.energy) < CONSTANTS.TERRITORY_RIVAL_ENERGY) throw new GameError('energy', 'Not enough energy for a raid.');
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (!(await liveGangRole(client, h.owned.gangId, ch.id))) throw new GameError('no_gang', 'You need a family to bank the take.');
  const r = (await client.query('SELECT * FROM territory_rackets WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!r) throw new GameError('no_racket', 'No operation runs there.');
  if (r.owner_gang === h.owned.gangId) throw new GameError('own', "That's your own family's operation.");
  if (r.owner_gang && h.owned.gangId && r.owner_gang !== h.owned.gangId
    && await pactActive(client, h.owned.gangId, r.owner_gang)) {
    throw new GameError('pact', 'A sworn family treaty bars muscling in on their rackets — break the pact first.');
  }
  const now = Date.now();
  if (isCold(r, now)) throw new GameError('cold', 'That operation is dark — nothing running to muscle in on.');
  const alertCool = coolLeft(r.raid_cd_until, now);
  if (alertCool) throw new GameError('cooldown', `That operation is on alert — muscle in again in ${coolWait(alertCool)}.`, { cooldownSeconds: alertCool });
  const pending = accrued(r, now);
  const cut = Math.floor(pending * CONSTANTS.TERRITORY_RIVAL_CUT_BPS / 10000);
  if (pending <= 0 || cut <= 0) throw new GameError('nothing', "There's not enough in the till to make a move worth it.");
  const eff = effectiveStat(ch, 'muscle', h.owned, { pvpScale: 1 }) + effectiveStat(ch, 'cunning', h.owned, { pvpScale: 1 }) / 2;
  const specActive = await specialistLive(client, r);
  const effFort = Number(r.fortitude) + specFort(r, specActive); // step five: a live specialist stiffens the defense on top of bought fortitude
  const ownerAllies = r.owner_gang ? await alliesOf(client, r.owner_gang) : [];
  const allyDefMult = ownerAllies.length > 0 ? (1 - ALLIANCE_DEFENSE_BONUS) : 1;
  const rawP = CONSTANTS.TERRITORY_RIVAL_BASE_P + (eff - 30) / CONSTANTS.TERRITORY_RIVAL_STAT_SCALE - effFort * CONSTANTS.TERRITORY_RIVAL_FORT_DEF;
  const p = Math.max(CONSTANTS.TERRITORY_RIVAL_MIN_P, Math.min(CONSTANTS.TERRITORY_RIVAL_MAX_P, rawP * allyDefMult));
  const pEff = process.env.TERRITORY_RIVAL_RAID_P != null ? Number(process.env.TERRITORY_RIVAL_RAID_P) : p; // TEST-ONLY roll knob
  const roll = Math.random();
  const win = roll < pEff;
  ch.energy = Number(ch.energy) - CONSTANTS.TERRITORY_RIVAL_ENERGY;
  ch.heat = Math.min(100, Number(ch.heat) + CONSTANTS.TERRITORY_RIVAL_HEAT);
  await client.query('UPDATE territory_rackets SET raid_cd_until=$2 WHERE district_id=$1', [districtId, new Date(now + CONSTANTS.TERRITORY_RIVAL_CD_MS)]);
  await h.rngLog(client, ch.id, `territory:raid:${districtId}`, roll, `${win ? 'muscled' : 'repelled'} (P ${pEff.toFixed(3)}, fort ${effFort})`);
  if (!win) {
    ch.health = Math.max(1, Number(ch.health) - CONSTANTS.TERRITORY_RIVAL_FAIL_DMG);
    bus.emit(`gang:${r.owner_gang}`, { type: 'racket_defended', district: districtId });
    await h.track(client, ch.account_id, 'territory_raid', { district: districtId, win: false });
    return { ok: true, op: 'racket', district: districtId, win: false, dmg: CONSTANTS.TERRITORY_RIVAL_FAIL_DMG,
      cooldownSeconds: Math.round(CONSTANTS.TERRITORY_RIVAL_CD_MS / 1000) };
  }
  const rate = ratePerHr(r);
  const remainMs = rate > 0 ? Math.floor((pending - cut) / rate * 3600000) : 0;
  await client.query('UPDATE territory_rackets SET last_income_at=$2 WHERE district_id=$1', [districtId, new Date(now - remainMs)]);
  await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [h.owned.gangId, cut]);
  await h.ledger(client, { currency: 'cash', amount: cut, reason: 'territory:muscle', counterparty: h.owned.gangId });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) + cut;
  await recordInfrastructureWarPoints(client, h.owned.gangId, r.owner_gang, 2, ch.id);
  const turfMom = await recordTurfMomentum(client, h.owned.gangId, districtId, 6);
  const sab = await claimMatchingSabotage(client, ch, h, 'racket', String(districtId), String(districtId));
  await h.bumpDaily(client, ch.id, 'territory', 1);
  let hotLootDrop: Record<string, unknown> | null = null;
  await client.query('SAVEPOINT territory_raid_hl');
  try {
    const hl = await rollActivityHotLoot(client, h, ch, {
      source: 'territory_raid',
      dropChance: 0.30,
      pityDelta: 1,
      isHuman: !h.acct?.agent_flag,
    });
    hotLootDrop = (hl.drop as Record<string, unknown> | null) || null;
    await client.query('RELEASE SAVEPOINT territory_raid_hl');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT territory_raid_hl').catch(() => {});
  }
  bus.emit(`gang:${r.owner_gang}`, { type: 'racket_raided', district: districtId, lost: cut });
  await h.track(client, ch.account_id, 'territory_raid', { district: districtId, win: true, cut });
  return { ok: true, op: 'racket', district: districtId, win: true, cut,
    cooldownSeconds: Math.round(CONSTANTS.TERRITORY_RIVAL_CD_MS / 1000),
    ...(turfMom > 0 ? { turfMomentum: 6 } : {}),
    ...(sab.claimed > 0 ? { sabotageClaimed: sab.paid } : {}),
    ...(hotLootDrop ? { hotLootDrop } : {}) };
}

// ── STEP FIVE — RACKET SPECIALISTS + SPECIAL OPERATIONS ──
export async function assignSpecialist(ch: CharacterRecord, districtId: DomainValue, memberId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss assigns the crew.');
  assertTerritoryActor(ch, 'assign a racket specialist');
  if (!memberId) throw new GameError('member', 'Name a made man to run it.');
  const g = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own territory operations.');
  if (!isTopCommand(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss assigns the crew.');
  }
  const r = (await client.query('SELECT * FROM territory_rackets WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!r || r.owner_gang !== h.owned.gangId) throw new GameError('no_racket', "Your family doesn't run that operation.");
  const m = (await client.query(
    `SELECT c.id, c.account_id, c.muscle, c.cunning, c.respect, c.name, c.gear_loadout FROM characters c
       JOIN gang_members gm ON gm.character_id = c.id
      WHERE c.id=$1 AND c.alive AND gm.gang_id=$2`, [memberId, h.owned.gangId])).rows[0];
  if (!m) throw new GameError('not_member', "That's not one of your made men.");
  if (levelOf(Number(m.respect)) < CONSTANTS.SPECIALIST_MIN_LVL)
    throw new GameError('rookie', `A specialist has to be at least level ${CONSTANTS.SPECIALIST_MIN_LVL}.`);
  const busy = (await client.query('SELECT district_id FROM territory_rackets WHERE owner_gang=$1 AND specialist=$2 AND district_id<>$3',
    [h.owned.gangId, memberId, districtId])).rows[0];
  if (busy) throw new GameError('assigned', `${m.name} is already running the ${busy.district_id} operation.`);
  const memberOwned = String(m.id) === String(ch.id) ? h.owned : await loadOwned(client, m);
  const power = effectiveStat(m, 'muscle', memberOwned) + effectiveStat(m, 'cunning', memberOwned);
  await client.query('UPDATE territory_rackets SET specialist=$2, spec_power=$3 WHERE district_id=$1', [districtId, memberId, power]);
  await h.track(client, ch.account_id, 'territory_specialist', { district: districtId, member: memberId });
  return { ok: true, district: districtId, specialist: m.name, fortBonus: Math.floor(power / CONSTANTS.SPECIALIST_FORT_DIV) };
}

export async function unassignSpecialist(ch: CharacterRecord, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss assigns the crew.');
  assertTerritoryActor(ch, 'unassign a racket specialist');
  const g = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own territory operations.');
  if (!isTopCommand(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss assigns the crew.');
  }
  const r = (await client.query('SELECT owner_gang, specialist FROM territory_rackets WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!r || r.owner_gang !== h.owned.gangId) throw new GameError('no_racket', "Your family doesn't run that operation.");
  if (!r.specialist) throw new GameError('none', 'No specialist runs that operation.');
  const who = (await client.query('SELECT name FROM characters WHERE id=$1', [r.specialist])).rows[0];
  await client.query('UPDATE territory_rackets SET specialist=NULL, spec_power=0 WHERE district_id=$1', [districtId]);
  return { ok: true, district: districtId, specialist: (who && who.name) || null };
}

export async function runTerritoryOp(ch: CharacterRecord, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss calls a special operation.');
  assertTerritoryActor(ch, 'call a special operation');
  const g = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not run player territory operations.');
  if (!isTopCommand(await liveGangRole(client, h.owned.gangId, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss calls a special operation.');
  }
  const r = (await client.query('SELECT * FROM territory_rackets WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!r || r.owner_gang !== h.owned.gangId) throw new GameError('no_racket', "Your family doesn't run that operation.");
  if (isCold(r)) throw new GameError('cold', 'That operation is dark — pay its pad before running a special operation.');
  if (!r.specialist) throw new GameError('no_specialist', 'Assign a specialist to run a special operation.');
  if (!(await specialistLive(client, r))) {
    throw new GameError('specialist_unavailable', 'Your specialist must be active on the street to run a special operation.');
  }
  const now = Date.now();
  const opCool = coolLeft(new Date(r.op_at).getTime() + CONSTANTS.TERRITORY_OP_CD_MS, now);
  if (opCool)
    throw new GameError('cooldown', `That operation just ran a special job — give it ${coolWait(opCool)}.`, { cooldownSeconds: opCool });
  let op: DomainValue, result: DomainValue;
  if (r.kind === 'protection') {
    const lvl = Math.min(CONSTANTS.TERRITORY_FORT_MAX, Number(r.fortitude) + CONSTANTS.TERRITORY_OP_FORT);
    await client.query('UPDATE territory_rackets SET fortitude=$2, op_at=now() WHERE district_id=$1', [districtId, lvl]);
    op = 'show_of_force'; result = { fortitude: lvl };
  } else if (r.kind === 'smuggling') {
    const until = new Date(now + CONSTANTS.TERRITORY_OP_GHOST_MS);
    await client.query('UPDATE territory_rackets SET scrutiny=0, scrutiny_at=now(), op_ghost_until=$2, op_at=now() WHERE district_id=$1', [districtId, until]);
    op = 'ghost_route'; result = { scrutiny: 0, ghostSeconds: Math.ceil(CONSTANTS.TERRITORY_OP_GHOST_MS / 1000) };
  } else { // numbers (or any other) — cook the books: clear the heat
    await client.query('UPDATE territory_rackets SET scrutiny=0, scrutiny_at=now(), op_at=now() WHERE district_id=$1', [districtId]);
    op = 'cook_books'; result = { scrutiny: 0 };
  }
  await h.bumpDaily(client, ch.id, 'territory', 1);
  await h.track(client, ch.account_id, 'territory_op', { district: districtId, op });
  return { ok: true, district: districtId, op, ...result };
}

export async function seizeTerritoryRackets(client: PoolClientLike, districtId: DomainValue, newGang: DomainValue) {
  await client.query('UPDATE territory_rackets SET owner_gang=$2, last_income_at=now(), upkeep_at=now(), scrutiny=0, scrutiny_at=now(), fortitude=0, raid_cd_until=NULL, specialist=NULL, spec_power=0, op_at=NULL, op_ghost_until=NULL WHERE district_id=$1', [districtId, newGang]);
}

export async function releaseTerritoryRackets(client: PoolClientLike, gangId: DomainValue) {
  await client.query('DELETE FROM territory_rackets WHERE owner_gang=$1', [gangId]);
}

export async function territoryLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    'SELECT name, territory_earned FROM gangs WHERE territory_earned > 0 ORDER BY territory_earned DESC LIMIT 15')).rows;
  return { empires: rows.map((r: DomainValue) => ({ family: r.name, earned: Number(r.territory_earned), rank: territoryRankOf(r.territory_earned).name })) };
}

export async function territoryOf(pool: DomainValue, gangId: DomainValue) {
  const rows = (await pool.query(
    `SELECT tr.*, d.protection_bps, d.customs_toll_bps, d.customs_blockade_until
       FROM territory_rackets tr
       LEFT JOIN districts d ON d.id = tr.district_id
      WHERE tr.owner_gang=$1`,
    [gangId],
  )).rows;
  if (!rows.length) return [];
  const g = (await pool.query('SELECT charter FROM gangs WHERE id=$1', [gangId])).rows[0];
  const heldCount = Number((await pool.query('SELECT COUNT(*) n FROM districts WHERE holder_gang=$1', [gangId])).rows[0]?.n || 0);
  const upkeepScale = territoryUpkeepScale(heldCount);
  const { heatMult, padMult } = await familyMults(pool, gangId, g?.charter);
  const allies = await alliesOf(pool, gangId);
  const alliedDefenseBonusPct = allies.length > 0 ? Math.round(ALLIANCE_DEFENSE_BONUS * 100) : 0;
  const specLiveMap: DomainRow = {};
  for (const r of rows) {
    if (r.specialist && !(r.specialist in specLiveMap)) {
      specLiveMap[r.specialist] = await specialistLive(pool, r);
    }
  }
  return rows.map((r: DomainValue) => {
    const t = territoryTierOf(r.tier);
    const type = territoryTypeOf(r.kind);
    const specActive = r.specialist ? !!specLiveMap[r.specialist] : false;
    const nx = territoryTierOf(Number(r.tier) + 1);
    const nowMs = Date.now();
    const scr = decayedScrutiny(r, nowMs, heatMult, specActive);
    return { district: r.district_id, tier: Number(r.tier), kind: type.id, typeName: type.name,
      name: `${t?.name || '—'} ${type.name}`, incomePerHr: Math.floor((t?.incomePerHr || 0) * type.incomeMult), pending: accrued(r),
      upkeepPerHr: Math.floor((t?.incomePerHr || 0) * type.incomeMult * (CONSTANTS.TERRITORY_UPKEEP_BPS / 10000) * padMult * upkeepScale),
      upkeepOwed: upkeepOwed(r, nowMs, padMult, heldCount), cold: isCold(r),
      scrutiny: Math.round(scr), raidThreshold: CONSTANTS.TERRITORY_RAID_THRESHOLD, raidRisk: scr >= CONSTANTS.TERRITORY_RAID_THRESHOLD,
      fortitude: Number(r.fortitude), fortMax: CONSTANTS.TERRITORY_FORT_MAX,
      fortCost: Number(r.fortitude) < CONSTANTS.TERRITORY_FORT_MAX ? territoryFortCost(Number(r.fortitude), Number(r.tier)) : null,
      nextTier: nx ? { tier: nx.tier, name: `${nx.name} ${type.name}`, cost: nx.cost,
        incomePerHr: Math.floor(nx.incomePerHr * type.incomeMult) } : null,
      raidCdSeconds: r.raid_cd_until ? Math.max(0, Math.ceil((new Date(r.raid_cd_until).getTime() - nowMs) / 1000)) : 0,
      specialist: r.specialist || null, specialistActive: specActive, specFortBonus: specFort(r, specActive),
      opId: r.kind === 'protection' ? 'show_of_force' : r.kind === 'smuggling' ? 'ghost_route' : 'cook_books',
      opReady: specActive && !isCold(r) && !(r.op_at && nowMs - new Date(r.op_at).getTime() < CONSTANTS.TERRITORY_OP_CD_MS),
      opCdSeconds: r.op_at ? Math.max(0, Math.ceil((new Date(r.op_at).getTime() + CONSTANTS.TERRITORY_OP_CD_MS - nowMs) / 1000)) : 0,
      ghostSeconds: r.op_ghost_until ? Math.max(0, Math.ceil((new Date(r.op_ghost_until).getTime() - nowMs) / 1000)) : 0,
      protectionBps: Number(r.protection_bps || 0),
      customsTollBps: Number(r.customs_toll_bps ?? 500),
      blockadeSeconds: r.customs_blockade_until ? Math.max(0, Math.ceil((new Date(r.customs_blockade_until).getTime() - nowMs) / 1000)) : 0,
      alliedDefenseBonusPct,
      allies: allies.map((a) => ({ gangId: a.gangId, name: a.name, tag: a.tag })) };
  });
}

export async function territoryExploreBoard(pool: DomainValue, ch: CharacterRecord, gangId: DomainValue = null) {
  const own = gangId ? await territoryOf(pool, gangId) : [];
  let rival: DomainValue = null;
  if (gangId) {
    const row = (await pool.query(
      'SELECT * FROM territory_rackets WHERE district_id=$1 AND owner_gang<>$2', [ch.loc, gangId])).rows[0];
    if (row) rival = {
      district: row.district_id,
      cold: isCold(row),
      pending: accrued(row),
      raidCdSeconds: row.raid_cd_until
        ? Math.max(0, Math.ceil((new Date(row.raid_cd_until).getTime() - Date.now()) / 1000)) : 0,
    };
  }
  return { own, rival };
}

export function territoryAvailability(ch: CharacterRecord, h: DomainValue = {}, board: DomainValue = {}) {
  const owned = h.owned || {};
  if (!owned.gangId) return { ready: false, blocker: 'social' };
  const own = board.own || [];
  const command = canCommand(h);
  const treasury = Number(owned.gang?.treasury || 0);
  const actorReady = !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch);
  const canCollect = actorReady && owned.gangRole !== 'associate' && own.some((racket: DomainValue) => !racket.cold && Number(racket.pending || 0) > 0);
  const canUpkeep = command && actorReady && own.some((racket: DomainValue) => Number(racket.upkeepOwed || 0) > 0
    && treasury >= Number(racket.upkeepOwed));
  const occupied = new Set(own.map((racket: DomainValue) => racket.district));
  const canEstablish = command && actorReady && treasury >= Number(TERRITORY_RACKETS[0]?.cost || Infinity)
    && (owned.held || []).some((district: DomainValue) => !occupied.has(district));
  const canUpgrade = command && actorReady && own.some((racket: DomainValue) => !racket.cold
    && racket.nextTier && treasury >= Number(racket.nextTier.cost) + Number(racket.upkeepOwed || 0));
  const canFortify = command && actorReady && own.some((racket: DomainValue) => racket.fortCost != null
    && treasury >= Number(racket.fortCost));
  const canOperate = command && actorReady && own.some((racket: DomainValue) => racket.opReady);
  const canUnassign = command && actorReady && own.some((racket: DomainValue) => !!racket.specialist);
  const rival = board.rival;
  const canRaid = !!rival && !rival.cold && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch)
    && levelOf(Number(ch.respect)) >= CONSTANTS.TERRITORY_RIVAL_MIN_LVL
    && Number(ch.energy || 0) >= CONSTANTS.TERRITORY_RIVAL_ENERGY
    && Math.floor(Number(rival.pending || 0) * CONSTANTS.TERRITORY_RIVAL_CUT_BPS / 10000) > 0
    && Number(rival.raidCdSeconds || 0) <= 0;
  const ready = canCollect || canUpkeep || canEstablish || canUpgrade || canFortify
    || canOperate || canUnassign || canRaid;
  return {
    ready,
    blocker: ready ? null : (jailed(ch) || hospitalized(ch) || safeHoused(ch) || witproActive(ch)) ? 'status' : 'resource',
    canCollect, canUpkeep, canEstablish, canUpgrade, canFortify, canOperate, canUnassign, canRaid,
    raidDistrict: canRaid ? rival.district : null,
  };
}

export async function territorySyndicate(pool: DbPool, gangId: DomainValue) {
  const rows = (await pool.query('SELECT kind FROM territory_rackets WHERE owner_gang=$1', [gangId])).rows;
  return { syndicate: syndicateOf(rows), syndicateMin: TERRITORY_SYNDICATE_MIN, types: TERRITORY_TYPES };
}

// Wave 7 — District Racket Turf Aura: an active (non-cold) family racket on a district
// buffs personal fronts and convoys operated in that district by family members.
export async function activeDistrictRacketAura(client: Queryable, gangId: DomainValue, districtId: DomainValue) {
  const none = {
    active: false,
    kind: null as string | null,
    tier: 0,
    frontDefBonus: 0,
    scrutinyMult: 1,
    upkeepMult: 1,
    convoyFeeMult: 1,
    incomeMult: 1,
    workshopDiscountMult: 1,
    salvageBonusQty: 0,
    portInterdictMult: 1,
    hotLootBonus: 0,
    marketFeeMult: 1,
    meltTitheBonusRounds: 0,
  };
  if (!gangId || !districtId) return none;
  const r = (await client.query(
    'SELECT * FROM territory_rackets WHERE district_id=$1 AND owner_gang=$2',
    [districtId, gangId],
  )).rows[0];
  if (!r || isCold(r)) return none;
  const tier = Math.max(1, Number(r.tier) || 1);
  if (r.kind === 'protection') {
    return { ...none, active: true, kind: 'protection', tier, frontDefBonus: 10 + 3 * tier, meltTitheBonusRounds: 5 * tier };
  }
  if (r.kind === 'numbers') {
    return { ...none, active: true, kind: 'numbers', tier, scrutinyMult: 0.85, upkeepMult: 0.92, hotLootBonus: 0.05 };
  }
  if (r.kind === 'smuggling') {
    return { ...none, active: true, kind: 'smuggling', tier, convoyFeeMult: 0.75, incomeMult: 1.05, portInterdictMult: 0.90 };
  }
  if (r.kind === 'chop_shop') {
    return { ...none, active: true, kind: 'chop_shop', name: territoryTypeOf(r.kind).name, tier, salvageBonusQty: 1, workshopDiscountMult: 0.80 };
  }
  if (r.kind === 'counterfeiting') {
    return { ...none, active: true, kind: 'counterfeiting', name: territoryTypeOf(r.kind).name, tier, workshopDiscountMult: 0.80, upkeepMult: 0.90, scrutinyMult: 0.92 };
  }
  if (r.kind === 'loansharking') {
    return { ...none, active: true, kind: 'loansharking', name: territoryTypeOf(r.kind).name, tier, marketFeeMult: 0.80, incomeMult: 1.05 };
  }
  return { ...none, active: true, kind: r.kind, name: territoryTypeOf(r.kind).name, tier };
}

// Wave 11 — Non-lethal Turf Skirmish: low-barrier Lv20+ street pressure against a rival-held district.
// Chips garrison, adds turf momentum (+8), and pays a $5k–$25k bounty recycled from the holder's treasury.
// Losses hospitalize for 10m with zero permadeath and fortify the defender's garrison by +500.
export async function skirmishDistrict(
  ch: CharacterRecord,
  districtId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  const distId = String(districtId || '').trim();
  if (!DISTRICTS.some((d: DomainValue) => String(d.id) === distId)) {
    throw new GameError('bad_district', 'No such district on the city map.');
  }
  assertStreetActor(ch, {
    hospCode: 'hosp',
    msgs: {
      jailed: 'You cannot run a turf skirmish from lockup.',
      hosp: 'Patch up at the hospital before running another turf skirmish.',
      safe: 'Surface from the safehouse before probing rival turf.',
      witpro: 'Cannot run a turf skirmish under witness protection.',
    },
  });
  if (levelOf(Number(ch.respect || 0)) < TURF_SKIRMISH.MIN_LVL) {
    throw new GameError('rookie', `Turf skirmishes unlock at level ${TURF_SKIRMISH.MIN_LVL}.`);
  }
  if (Number(ch.energy || 0) < TURF_SKIRMISH.ENERGY) {
    throw new GameError('energy', `Need ${TURF_SKIRMISH.ENERGY} energy to run a turf skirmish.`);
  }
  if (Number(ch.ammo || 0) < TURF_SKIRMISH.AMMO) {
    throw new GameError('ammo', `Need ${TURF_SKIRMISH.AMMO} rounds of ammo to run a turf skirmish.`);
  }
  const now = Date.now();
  const cd = ch.skirmish_at ? coolLeft(new Date(ch.skirmish_at).getTime() + TURF_SKIRMISH.CD_MS, now) : 0;
  if (cd > 0) {
    throw new GameError('cooldown', `Your crew is still cooling off from the last skirmish — wait ${coolWait(cd)}.`, { cooldownSeconds: cd });
  }

  // Canonical lock order: districts BEFORE gangs.
  const d = (await client.query(
    'SELECT id, holder_gang, garrison, contest_until FROM districts WHERE id=$1 FOR UPDATE',
    [distId],
  )).rows[0];
  if (!d || !d.holder_gang) {
    throw new GameError('unheld', 'No family holds that district — nothing to skirmish.');
  }
  if (h.owned.gangId && String(d.holder_gang) === String(h.owned.gangId)) {
    throw new GameError('own', 'You cannot skirmish your own family turf.');
  }
  if (h.owned.gangId && await pactActive(client, h.owned.gangId, d.holder_gang)) {
    throw new GameError('pact', 'A sworn family treaty bars skirmishing their turf — break the pact first.');
  }

  const holderGang = (await client.query(
    'SELECT id, name, treasury, npc_flag FROM gangs WHERE id=$1 FOR UPDATE',
    [d.holder_gang],
  )).rows[0];
  if (!holderGang) {
    throw new GameError('unheld', 'That holding family no longer exists.');
  }

  ch.energy = Number(ch.energy) - TURF_SKIRMISH.ENERGY;
  ch.ammo = Number(ch.ammo) - TURF_SKIRMISH.AMMO;
  const nowDate = new Date(now);
  ch.skirmish_at = nowDate;
  await client.query('UPDATE characters SET skirmish_at=$2 WHERE id=$1', [ch.id, nowDate]);
  await h.ledger(client, {
    characterId: ch.id,
    currency: 'ammo',
    amount: -TURF_SKIRMISH.AMMO,
    reason: 'territory:skirmish',
    counterparty: distId,
  });

  const curG = Math.floor(Number(d.garrison || 0));
  const atkPower = effectiveStat(ch, 'muscle', h.owned, { pvpScale: 1 })
    + effectiveStat(ch, 'speed', h.owned, { pvpScale: 1 }) * 0.6
    + effectiveStat(ch, 'cunning', h.owned, { pvpScale: 1 }) * 0.4;
  const contestedBonus = d.contest_until && new Date(d.contest_until).getTime() > now ? -15 : 0;
  const defPower = 45 + Math.min(180, Math.sqrt(Math.max(0, curG)) * 0.16) + contestedBonus;
  const rawP = 0.50 + (atkPower - defPower) / 260;
  const p = Math.max(0.20, Math.min(0.85, rawP));
  const pEff = process.env.TURF_SKIRMISH_P != null ? Number(process.env.TURF_SKIRMISH_P) : p;
  const roll = Math.random();
  const won = roll < pEff;
  await h.rngLog(client, ch.id, `territory:skirmish:${distId}`, roll, `${won ? 'won' : 'repelled'} (P ${pEff.toFixed(3)}, G ${curG})`);

  const holderBoss = (await client.query(
    `SELECT c.id FROM gang_members gm JOIN characters c ON c.id = gm.character_id AND c.alive
      WHERE gm.gang_id=$1 AND gm.role='boss' LIMIT 1`,
    [holderGang.id],
  )).rows[0] as { id?: string } | undefined;

  if (!won) {
    ch.hosp_until = new Date(now + TURF_SKIRMISH.HOSP_S * 1000);
    await client.query('UPDATE districts SET garrison = garrison + $2 WHERE id=$1', [distId, TURF_SKIRMISH.DEF_FORTIFY]);
    if (holderBoss?.id) {
      await notify(client, holderBoss.id, 'turf_skirmish_repelled', {
        district: distId,
        attacker: ch.name,
        garrisonFortified: TURF_SKIRMISH.DEF_FORTIFY,
      });
    }
    await h.track(client, ch.account_id, 'turf_skirmish', { district: distId, won: false });
    return {
      ok: true,
      op: 'turf_skirmish',
      won: false,
      district: distId,
      holderGang: String(holderGang.name),
      hospSeconds: TURF_SKIRMISH.HOSP_S,
      garrisonFortified: TURF_SKIRMISH.DEF_FORTIFY,
      cooldownSeconds: Math.round(TURF_SKIRMISH.CD_MS / 1000),
    };
  }

  const hasBreachCharge = Number(h.owned?.items?.kit_breach_charge || 0) > 0;
  let breachChargeUsed = false;
  const baseChip = Math.min(
    TURF_SKIRMISH.GARRISON_CHIP_MAX,
    Math.max(TURF_SKIRMISH.GARRISON_CHIP_MIN, Math.floor(curG * TURF_SKIRMISH.GARRISON_CHIP_BPS / 10000)),
  );
  const chipTarget = hasBreachCharge ? Math.floor(baseChip * 1.35) : baseChip;
  if (hasBreachCharge) {
    const nextQty = Math.max(0, Number(h.owned.items.kit_breach_charge || 0) - 1);
    h.owned.items.kit_breach_charge = nextQty;
    if (nextQty <= 0) {
      await client.query('DELETE FROM character_items WHERE character_id=$1 AND item_id=$2', [ch.id, 'kit_breach_charge']);
    } else {
      await client.query('UPDATE character_items SET qty=$3 WHERE character_id=$1 AND item_id=$2', [ch.id, 'kit_breach_charge', nextQty]);
    }
    breachChargeUsed = true;
  }
  const nextG = Math.max(TURF_PAYROLL.FLOOR_GARRISON, curG - chipTarget);
  const garrisonChipped = Math.max(0, curG - nextG);
  const alreadyContested = Boolean(d.contest_until && new Date(d.contest_until).getTime() > now);
  let contestTriggered = false;
  let contestUntilIso: string | null = alreadyContested ? new Date(d.contest_until).toISOString() : null;
  if (!alreadyContested && nextG <= TURF_SKIRMISH.CONTEST_TRIGGER_GARRISON) {
    const contestUntil = new Date(now + TURF_PAYROLL.CONTEST_MS);
    await client.query('UPDATE districts SET garrison=$2, contest_until=$3 WHERE id=$1', [distId, nextG, contestUntil]);
    contestTriggered = true;
    contestUntilIso = contestUntil.toISOString();
    bus.emit('streets', {
      type: 'turf_contest_opened',
      district: distId,
      by: ch.name,
      holder: String(holderGang.name),
      garrison: nextG,
    });
  } else if (garrisonChipped > 0) {
    await client.query('UPDATE districts SET garrison=$2 WHERE id=$1', [distId, nextG]);
  }

  let momentumAdded = 0;
  if (h.owned.gangId) {
    const mom = await recordTurfMomentum(client, h.owned.gangId, distId, TURF_SKIRMISH.MOMENTUM_GAIN);
    if (mom > 0) momentumAdded = TURF_SKIRMISH.MOMENTUM_GAIN;
  }

  // Recycled bounty from holder gang treasury -> attacker cash (zero net cash inflation).
  const bountyTarget = Math.min(
    TURF_SKIRMISH.BOUNTY_MAX,
    Math.max(TURF_SKIRMISH.BOUNTY_MIN, Math.floor(curG * 0.15)),
  );
  const holderTreas = Math.floor(Number(holderGang.treasury || 0));
  const bounty = holderTreas >= TURF_SKIRMISH.BOUNTY_MIN ? Math.min(holderTreas, bountyTarget) : 0;
  if (bounty > 0) {
    await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [holderGang.id, bounty]);
    await h.ledger(client, { currency: 'cash', amount: -bounty, reason: 'territory:skirmish', counterparty: holderGang.id });
    ch.cash = Number(ch.cash) + bounty;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: bounty, reason: 'territory:skirmish', counterparty: holderGang.id });
  }

  gainRespect(h, ch, TURF_SKIRMISH.RESPECT_WIN);
  await addHotLootPity(client, ch.id, 1, h.owned);
  if (holderBoss?.id) {
    await notify(client, holderBoss.id, contestTriggered ? 'turf_contest_opened' : 'turf_skirmish_hit', {
      district: distId,
      attacker: ch.name,
      garrisonChipped,
      bounty,
      ...(contestTriggered ? { contestUntil: contestUntilIso } : {}),
    });
  }
  bus.emit(`gang:${holderGang.id}`, { type: 'turf_skirmish_hit', district: distId, attacker: ch.name, garrisonChipped, bounty, contestTriggered });
  await h.track(client, ch.account_id, 'turf_skirmish', { district: distId, won: true, garrisonChipped, bounty, contestTriggered });
  return {
    ok: true,
    op: 'turf_skirmish',
    won: true,
    district: distId,
    holderGang: String(holderGang.name),
    garrisonChipped,
    garrisonAfter: nextG,
    ...(breachChargeUsed ? { breachChargeUsed: true } : {}),
    contestTriggered,
    ...(contestUntilIso ? { contestUntil: contestUntilIso } : {}),
    bounty,
    momentumAdded,
    respect: TURF_SKIRMISH.RESPECT_WIN,
    cooldownSeconds: Math.round(TURF_SKIRMISH.CD_MS / 1000),
  };
}
