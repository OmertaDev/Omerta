import type { DbPool, DomainValue } from './types.ts';
import { startEthRewardsWorker } from './ethrewardsworker.ts';
import { startMarketV2KeeperWorker, stopMarketV2Workers } from './marketv2worker.ts';
import { formatUnits } from 'viem';
import { recordTwapOracle } from './oracle.ts';
import { runHouseAgents, runHouseAgentRingTurns, runMarqueePromoter } from './house-agents.ts';
import { runCloudShiftAgents } from './cloud-shift.ts';
import crypto from 'node:crypto';
import { withWorkerJobLease } from './workerlease.ts';
import { makeDb } from './db.ts';
import { preflight, testOnlyLeaks, legacyV1EnvConflicts } from './preflight.ts';
import { reportUnhandledError } from './observability.ts';
import { closeRateLimiter } from './ratelimit.ts';
import { pingDb, archiverHealth } from './dbhealth.ts';
import { levelOf, dayOf, seasonIdxOf, seasonModOf, CONSTANTS, DUELS, COMMISSION, POPULATION, FAMILY_YIELD, M4, recapTitleOf, flashpointOf } from './rules.ts';
import { ledger } from './game.ts';
import { recordReckoning, applySeasonDecompression, settleSeasonMilestones, settleWeeklyOperationsCup } from './season.ts';
import { runLedgerInvariants, alertDrift } from './invariants.ts';
import { runEconomyMonitor } from './economy-monitor.ts';
import { runVigInvariants, chainParity, fundEventPoolFromPrizes } from './vig.ts';
import { carveExchange, mergeLegacyYieldPools, payFamilyYield, runExchangeInvariants } from './exchange.ts';
import { runRouterInvariants } from './router.ts';
import { runFamilyBuybackInvariants } from './community.ts';
import { runBondInvariants, syncLpDepth, __setLpReader } from './bonds.ts';
import { runCityLeg, runBankInvariants } from './bank.ts';
import { runTreasuryInvariants } from './treasury.ts';
import { openAuction, closeExpired, runDeskInvariants } from './desk.ts';
import { sweepExpiredBounties, sweepExpiredBodyguardEscrow, sweepExpiredSabotage, sweepBleedOuts, settleWars, huntWanted, sweepContests } from './social.ts';
import { sweepOverextendedTurf, sweepTurfPayrollAndCartels } from './territory.ts';
import { emitAgentWakeup, sweepCapoDirectives, sweepDueConcessions } from './syndicate.ts';
import { snapshotWeeklyBulletin } from './bulletin.ts';
import { sweepExpiredDeedOffers } from './deeds.ts';
import { sweepStaleWorldGraphOperations } from './worldgraph.ts';
import { sweepExpiredHotLootListings } from './hotloot.ts';
import { sweepUncreditedFees } from './fees.ts';
import { sweepGrandReferrals } from './game.ts';
import { sweepSocialClaims, sweepCapoLicense } from './growth.ts';
import { sweepUncreditedStore } from './store.ts';
import { sweepPassStipends } from './pass.ts';
import { sweepStaleHeists } from './heists.ts';
import { settleClosedFlashpoints } from './flashpoints.ts';
import { sweepStaleBreaks } from './pen.ts';
import { sweepStaleRaids, sweepUprisings } from './world.ts';
import { sweepFamilyAggro, sweepNpcWars, sweepNpcAggression } from './npcwar.ts';
import { sweepWire, sweepWireAlerts, sweepStandingWatches } from './wire.ts';
import { reclaimExpiredVouchers, sweepReimports, sweepDeedReimports, sweepDeedVouchers, assertChainId, bondOracleHealth } from './chain.ts';
import { sweepMarket } from './market.ts';
import { sweepDiplomacy, sweepNpcDiplomacy } from './diplomacy.ts';
import { settleProposals, activeDecree, seatedGangs, sweepTickerBallot } from './commission.ts';
import { sweepSecrets } from './secrets.ts';
import { sweepRivals } from './rivals.ts';
import { generateContactCalls, sweepCalls } from './contacts.ts';
import { sweepFavors } from './favors.ts';
import { sweepCrewInvites } from './crew.ts';
import { sweepMentorOffers } from './mentor.ts';
import { settlePrimeTime } from './primetime.ts';
import { initPush, sweepPush } from './push.ts';
import { sweepDispatch } from './dispatch.ts';
import { sweepPaymentReceipts } from './payment-receipts.ts';
import { spawnNpcConvoys, despawnArrivedNpc, sweepConvoyHauls } from './convoy.ts';
import { runPopulation, runResidentBehaviour } from './population.ts';
import { sweepLaw } from './law.ts';
import { sweepLoans } from './loans.ts';
import { sweepAuctions, sweepConsignments, sweepCashAuctions } from './auction.ts';
import { sweepMainEvents, enforceBeltDefense } from './boxing.ts';
import { sweepTournaments, sweepTrackEntries, sweepFuturity, sweepExpiredCasinoTickets } from './casino.ts';
import { SYSTEM_IDS, SYSTEMS as ENGAGEMENT_SYSTEMS } from './engagement.ts';
import { stampFairness } from './fairness.ts';
import { sweepRingTables } from './ring.ts';
import { sweepGrandPrix } from './races.ts';
import { sweepStakes } from './stable.ts';
import { syncFeeEvents, syncClaimedEvents, syncOmrDepositEvents, syncBondEvents, syncHarvestFees, syncRedeemedEvents, syncDeedExtractedEvents, syncDeedRedeemedEvents, syncDeedTransferEvents, syncStockDeliveredEvents, syncStorePaidEvents, syncDynastyMintEvents, syncDynastyTransferEvents, makeViemSource, createTickSource, isRpcRateLimitError, DEFAULT_CONFIRMATIONS } from './watcher.ts';
import { runStockDeliveryKeeper, deliveryKeeperReady } from './stockdeliver.ts';
import { allocateEpoch } from './brokers.ts';
import { syncApprovedStockTokenCatalog, stockTokenCatalogReady } from './stockcatalog.ts';
import { runDexBuyback, runPolPairing, runDexBotInvariants, dexBuybackReady, polPairingReady,
  readLpPositions, lpReaderReady } from './dexbot.ts';
import { runV4OracleKeeper, v4OracleKeeperReady } from './v4oraclekeeper.ts';
import { runLiquidityAutomationCycle } from './liquidityautomation.ts';
import { liquidityKeeperConfig, makeLiquidityKeeperClients } from './liquiditykeeper.ts';

if (lpReaderReady()) __setLpReader(readLpPositions);

const BUYBACK_PERIOD_MS = 12 * 3600 * 1000;

export async function runBuyback(pool: DbPool, opts: DomainValue = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const peek = (await client.query('SELECT pool, last_buyback FROM street_tax WHERE id=1')).rows[0];
    if (!peek || Number(peek.pool) <= 0 || (!opts.force && (now.getTime() - new Date(peek.last_buyback).getTime()) < BUYBACK_PERIOD_MS)) {
      await client.query('COMMIT');
      return null;
    }
    const tax = (await client.query(
      'SELECT pool, last_buyback FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
    if (!tax || Number(tax.pool) <= 0 || (!opts.force && (now.getTime() - new Date(tax.last_buyback).getTime()) < BUYBACK_PERIOD_MS)) {
      await client.query('COMMIT');
      return null;
    }
    const { funded: toWindow, burned } = await carveExchange(client, Number(tax.pool));
    if (toWindow <= 0 && burned <= 0) { await client.query('COMMIT'); return null; }
    await client.query('UPDATE street_tax SET last_buyback=$1 WHERE id=1', [now]);
    await client.query('COMMIT');
    return { toWindow, burned };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

export async function mergeLegacyPools(pool: DbPool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const moved = await mergeLegacyYieldPools(client);
    if (moved <= 0) { await client.query('COMMIT'); return null; }
    await client.query('COMMIT');
    return { merged: moved };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

export async function refillEventFund(pool: DbPool) {
  const target = Number(M4.EVENT_FUND_TARGET_OMR || 300);
  let fromDev = 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const df = (await client.query('SELECT omr FROM dev_fund WHERE id=1 FOR UPDATE')).rows[0];
    const st = (await client.query('SELECT fund FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
    const deficit = Math.round((target - Number(st?.fund || 0)) * 1e6) / 1e6;
    const avail = Math.round(Number(df?.omr || 0) * 0.5 * 1e6) / 1e6;
    fromDev = Math.round(Math.min(Math.max(0, deficit), Math.max(0, avail)) * 1e6) / 1e6;
    if (fromDev > 0) {
      await client.query('UPDATE dev_fund SET omr = omr - $1 WHERE id=1', [fromDev]);
      await client.query('UPDATE street_tax SET fund = fund + $1 WHERE id=1', [fromDev]);
      await ledger(client, { currency: 'omr', amount: fromDev, reason: 'tax:dev:claim', counterparty: 'event_fund' });
    }
    await client.query('COMMIT');
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
  const prize = await fundEventPoolFromPrizes(pool, target);
  const total = Math.round((fromDev + Number(prize?.moved || 0)) * 1e6) / 1e6;
  return total > 0 ? { moved: total, fromDev, fromPrizes: Number(prize?.moved || 0) } : null;
}

export const TELEMETRY_KEEP_EVENTS = [
  'death',
  'first_week_step',
  'broadcast_share',
  'screen_open',
  'referral_claim_late',
  'cash_auction_pending_relic',
  'welsher_inherited',
  'megaproject_gang_contrib',
  'referendum_quorum_snapshot',
  'item_max_durability',
  'fighter_style',
  'racer_tactic',
  'invariant_checkpoint_audit',
  'war_book_roster',
];
const EXPLORATION_EVENT_NAMES: string[] = [];
const EXPLORATION_SYSTEM_IDS: string[] = [];
for (const [sysName, events] of Object.entries(ENGAGEMENT_SYSTEMS)) {
  const sysId = SYSTEM_IDS[sysName];
  if (!sysId || !Array.isArray(events)) continue;
  for (const ev of events) {
    EXPLORATION_EVENT_NAMES.push(String(ev));
    EXPLORATION_SYSTEM_IDS.push(String(sysId));
  }
}
export async function sweepTelemetry(pool: DbPool) {
  const cutoff = new Date(Date.now() - 180 * 86400000);
  // R4-H9-008: Snapshot any 40-system exploration coverage from rows about to be pruned so
  // long-lived players and agents never lose historical exploration completion after 180 days.
  if (EXPLORATION_EVENT_NAMES.length > 0) {
    await pool.query(
      `INSERT INTO account_explored_systems (account_id, system_id)
       SELECT DISTINCT t.account_id, m.system_id
         FROM telemetry t
         JOIN unnest($2::text[], $3::text[]) AS m(event, system_id) ON m.event = t.event
        WHERE t.at < $1 AND t.account_id IS NOT NULL
       ON CONFLICT DO NOTHING`,
      [cutoff, EXPLORATION_EVENT_NAMES, EXPLORATION_SYSTEM_IDS],
    );
  }
  const inList = TELEMETRY_KEEP_EVENTS.map((_: DomainValue, i: DomainValue) => `$${i + 2}`).join(',');
  return chunkedDelete(
    pool,
    'telemetry',
    `at < $1 AND event NOT IN (${inList})`,
    [cutoff, ...TELEMETRY_KEEP_EVENTS],
  );
}

// §10.4 car conservation sums all-time gta/npc:car/worldgraph:salvage rows from rng_audit against
// unpruned transactions & death telemetry, so rolling 90-day retention must keep those action types.
export const RNG_AUDIT_KEEP_ACTIONS = ['gta', 'npc:car', 'worldgraph:salvage', 'wallet_forge'];
export async function sweepRngAudit(pool: DbPool, nowMs = Date.now()) {
  const inList = RNG_AUDIT_KEEP_ACTIONS.map((_: DomainValue, i: DomainValue) => `$${i + 2}`).join(',');
  return chunkedDelete(
    pool,
    'rng_audit',
    `at < $1 AND action NOT IN (${inList})`,
    [new Date(nowMs - 90 * 86400000), ...RNG_AUDIT_KEEP_ACTIONS],
  );
}

export async function runTimedWorkerJob<T>(
  label: DomainValue,
  fn: () => Promise<T>,
  {
    timeoutMs = Number(process.env.WORKER_JOB_TIMEOUT_MS || 180_000),
    slowWarnMs = Number(process.env.WORKER_JOB_SLOW_MS || 10_000),
  }: { timeoutMs?: number; slowWarnMs?: number } = {},
): Promise<T> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const out = timeoutMs > 0
      ? await Promise.race([
        fn(),
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`worker job '${String(label)}' timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ])
      : await fn();
    const elapsedMs = Date.now() - started;
    if (slowWarnMs > 0 && elapsedMs >= slowWarnMs) {
      console.warn(JSON.stringify({ level: 'warn', msg: 'slow_worker_job', job: String(label), elapsedMs }));
    }
    return out;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runSeasonRollover(pool: DbPool, opts: DomainValue = {}) {
  const current = opts.season ?? seasonIdxOf(); // single source of truth: 90-day (3-month) season clock
  let converted = 0;
  const s0 = await pool.connect();
  let rows: DomainValue;
  let hasPriorGangs = false;
  try {
    // Exclude NPC residents from rollover resets so they keep their band levels and never pollute season_recaps/prestige.
    rows = (await s0.query('SELECT id FROM characters WHERE alive AND NOT is_npc AND season < $1 ORDER BY id', [current])).rows;
    hasPriorGangs = (await s0.query('SELECT 1 FROM gangs WHERE season < $1 LIMIT 1', [current])).rows.length > 0;
  } finally { s0.release(); }
  await pool.query('UPDATE characters SET season=$1 WHERE alive AND is_npc AND season < $1', [current]);
  let reckoning: DomainValue = null;
  const pendingSeasons = (await pool.query(
    'SELECT season FROM season_records WHERE NOT crowned AND season < $1 ORDER BY season', [current])).rows
    .map((row: DomainValue) => Number(row.season));
  if (rows.length && current > 0 && !pendingSeasons.includes(current - 1)) pendingSeasons.push(current - 1);
  for (const season of pendingSeasons) {
    try { reckoning = await recordReckoning(pool, season) || reckoning; }
    catch (e: DomainValue) {
      console.error('reckoning:', e.message);
      const saved = (await pool.query('SELECT season FROM season_records WHERE season=$1 AND crowned', [season])).rows[0];
      if (!saved) throw e;
    }
  }
  // Ensure the per-season record exists with decompressed=false BEFORE converting characters so a crash
  // mid-rollover cannot cause decompression/snapshots to be permanently skipped on retry.
  if (rows.length > 0 || hasPriorGangs) {
    await pool.query(
      'INSERT INTO season_records (season, mod_id, crowned, decompressed, duel_champion_awarded) VALUES ($1, $2, false, false, false) ON CONFLICT (season) DO NOTHING',
      [current, seasonModOf(current).id],
    );
  }
  // Per-season duel champion latch: exclude NPCs & agents, require actual duel activity (> ELO_START + won a duel),
  // and guarantee at most one champion award per rollover.
  let champId: DomainValue = null;
  if (rows.length > 0) {
    const champRec = (await pool.query(
      'SELECT duel_champion_awarded FROM season_records WHERE season=$1',
      [current],
    )).rows[0];
    if (champRec && !champRec.duel_champion_awarded) {
      const champ = (await pool.query(
        `SELECT c.id
           FROM characters c
           JOIN account_persistent ap ON ap.account_id = c.account_id
          WHERE c.alive AND NOT c.is_npc AND NOT ap.agent_flag
            AND c.season < $1 AND c.duel_limit IS NOT NULL AND c.duel_elo > $2
            AND EXISTS (
              SELECT 1 FROM duels d
               WHERE d.winner_account = c.account_id
                 AND d.at >= now() - interval '90 days'
            )
          ORDER BY c.duel_elo DESC, c.id ASC LIMIT 1`,
        [current, DUELS.ELO_START],
      )).rows[0];
      champId = champ ? champ.id : null;
      if (champId === null) {
        await pool.query(
          'UPDATE season_records SET duel_champion_awarded=true WHERE season=$1 AND NOT duel_champion_awarded',
          [current],
        );
      }
    }
  }
  for (const { id } of rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ch = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive AND NOT is_npc FOR UPDATE', [id])).rows[0];
      if (!ch || ch.season >= current) { await client.query('ROLLBACK'); continue; }
      const seasonLevel = levelOf(Number(ch.respect));
      // 90-day Seasonal Wealth Compression: balances above $10M compress progressively
      // (50% of $10M–$100M, 75% above $100M) into legacy Prestige (+1 per $10M compressed, cap +25).
      const cashNow = Math.max(0, Number(ch.cash || 0));
      const bankNow = Math.max(0, Number(ch.bank || 0));
      const totalLiquid = Math.floor(cashNow + bankNow);
      let wealthCompressed = 0;
      let nextCash = cashNow;
      let nextBank = bankNow;
      let nextInTransit = Number(ch.bank_intransit || 0);
      if (totalLiquid > 10_000_000) {
        const bracket1 = Math.min(totalLiquid, 100_000_000) - 10_000_000;
        const bracket2 = Math.max(0, totalLiquid - 100_000_000);
        wealthCompressed = Math.floor(bracket1 * 0.50) + Math.floor(bracket2 * 0.75);
        if (wealthCompressed > 0) {
          const fromPocket = Math.min(wealthCompressed, Math.floor(cashNow));
          const fromBank = Math.min(wealthCompressed - fromPocket, Math.floor(bankNow));
          wealthCompressed = fromPocket + fromBank;
          nextCash = cashNow - fromPocket;
          nextBank = bankNow - fromBank;
          nextInTransit = Math.max(0, Math.min(nextInTransit, nextBank));
        }
      }
      const compressionPrestige = wealthCompressed > 0 ? Math.min(25, Math.floor(wealthCompressed / 10_000_000)) : 0;
      const legacy = Math.floor(seasonLevel / 2) + compressionPrestige;
      await client.query(
        `INSERT INTO season_recaps (account_id, season, level, kills, prestige_gained, title)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (account_id, season) DO NOTHING`,
        [ch.account_id, current - 1, seasonLevel, Number(ch.season_kills || 0), legacy, recapTitleOf(seasonLevel)]);
      if (id === champId) {
        const champLatch = await client.query(
          'UPDATE season_records SET duel_champion_awarded=true WHERE season=$1 AND NOT duel_champion_awarded RETURNING season',
          [current],
        );
        if (champLatch.rowCount) {
          await client.query('UPDATE account_persistent SET duel_titles = duel_titles + 1 WHERE account_id=$1', [ch.account_id]);
          await client.query('INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
            [crypto.randomUUID(), id, 'duel_champion', JSON.stringify({ season: Math.max(0, current - 1), elo: Number(ch.duel_elo) })]);
        }
      }
      if (wealthCompressed > 0) {
        await client.query(
          'UPDATE characters SET respect=0, season_kills=0, duel_elo=$3, duel_limit=NULL, season=$2, cash=$4, bank=$5, bank_intransit=$6 WHERE id=$1',
          [id, current, DUELS.ELO_START, nextCash, nextBank, nextInTransit],
        );
        await ledger(client, { characterId: id, currency: 'cash', amount: -wealthCompressed, reason: 'season:compression' });
      } else {
        await client.query('UPDATE characters SET respect=0, season_kills=0, duel_elo=$3, duel_limit=NULL, season=$2 WHERE id=$1', [id, current, DUELS.ELO_START]);
      }
      await client.query('UPDATE account_persistent SET season_sunk=0, season_revives_used=0 WHERE account_id=$1', [ch.account_id]);
      if (legacy > 0)
        await client.query('UPDATE account_persistent SET prestige = prestige + $2 WHERE account_id=$1', [ch.account_id, legacy]);
      await client.query('INSERT INTO telemetry (id, account_id, event, props) VALUES ($1,$2,$3,$4)',
        [crypto.randomUUID(), ch.account_id, 'season_convert', JSON.stringify({ season: current, legacy, ...(wealthCompressed > 0 ? { wealthCompressed, compressionPrestige } : {}) })]);
      await client.query('COMMIT');
      converted++;
    } catch (e: DomainValue) {
      console.error('season rollover character failed:', id, e?.message || e);
      await client.query('ROLLBACK').catch(() => {});
    } // poison row skipped, batch continues
    finally { client.release(); }
  }
  // Canonical lock isolation: reset account_persistent, run decompression (districts -> gangs -> street_tax -> landmarks),
  // and reset gangs in separate transactions so no transaction ever inverts account_persistent -> districts -> gangs.
  const sa = await pool.connect();
  try {
    await sa.query('BEGIN');
    // Reset seasonal revive usage and collector sunk totals for accounts whose characters all belong to prior seasons (including dead heirs).
    await sa.query(
      `UPDATE account_persistent ap
          SET season_revives_used = 0, season_sunk = 0
        WHERE (ap.season_revives_used > 0 OR ap.season_sunk > 0)
          AND NOT EXISTS (SELECT 1 FROM characters c WHERE c.account_id = ap.account_id AND c.season >= $1)`,
      [current],
    );
    await sa.query('COMMIT');
  } catch (e: DomainValue) {
    await sa.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { sa.release(); }

  const pendingDecomp = (await pool.query(
    'SELECT 1 FROM season_records WHERE season=$1 AND NOT decompressed',
    [current],
  )).rows.length > 0;
  if (rows.length > 0 || hasPriorGangs || pendingDecomp) {
    const sd = await pool.connect();
    try {
      await sd.query('BEGIN');
      await applySeasonDecompression(sd, current);
      await sd.query('COMMIT');
    } catch (e: DomainValue) {
      await sd.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { sd.release(); }
  }

  const sg = await pool.connect();
  try {
    await sg.query('BEGIN');
    const gs = (await sg.query('SELECT id FROM gangs WHERE season < $1 ORDER BY id FOR UPDATE', [current])).rows;
    for (const { id } of gs)
      await sg.query('UPDATE gangs SET season_tribute=0, season_wars=0, season_monument_built=0, season_cartel_damage=0, season=$1 WHERE id=$2 AND season < $1', [current, id]);
    await sg.query('COMMIT');
  } catch (e: DomainValue) {
    await sg.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { sg.release(); }
  return { season: current, converted, reckoning };
}

export async function chunkedDelete(
  pool: DbPool,
  table: string,
  whereSql: string,
  params: DomainValue[] = [],
  { batchSize = 5000, maxBatches = 20 }: { batchSize?: number; maxBatches?: number } = {},
) {
  if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new Error(`chunkedDelete: invalid table ${table}`);
  const limitParam = `$${params.length + 1}`;
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const res = await pool.query(
      `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE ${whereSql} LIMIT ${limitParam})`,
      [...params, batchSize],
    );
    const n = Number(res.rowCount || 0);
    total += n;
    if (n < batchSize) break;
  }
  return total;
}

export async function syncObservedTwapOracle(pool: DbPool, observation: unknown): Promise<boolean> {
  if (!observation || typeof observation !== 'object') return false;
  const obs = observation as Record<string, unknown>;
  if (obs.bondOracleMismatch) return false;
  if (['dormant', 'rpc_down', 'misconfigured', 'unset', 'reorg_requires_review'].includes(String(obs.state || ''))) {
    return false;
  }
  const rawPrice = obs.priceAverage;
  const lastUpdateS = Number(obs.lastUpdateS || 0);
  if (rawPrice == null || !/^\d+$/.test(String(rawPrice)) || !(Number.isFinite(lastUpdateS) && lastUpdateS > 0)) {
    return false;
  }
  const priceWei = BigInt(String(rawPrice));
  if (priceWei <= 0n) return false;
  const omrPerEth = Number(formatUnits(priceWei, 18));
  if (!(Number.isFinite(omrPerEth) && omrPerEth > 0)) return false;
  const parsedBlock = obs.blockNumber != null && /^\d+$/.test(String(obs.blockNumber))
    ? Number(obs.blockNumber)
    : null;
  const blockNumber = parsedBlock != null && Number.isSafeInteger(parsedBlock) ? parsedBlock : null;
  try {
    await recordTwapOracle(pool, {
      omrPerEth,
      source: 'v4_twap',
      blockNumber,
      observedAt: new Date(lastUpdateS * 1000),
    });
    return true;
  } catch (err) {
    console.warn('worker: failed to record v4 TWAP oracle observation:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

export async function runBounded<T>(tasks: Array<() => Promise<T>>, concurrency = 4): Promise<T[]> {
  const limit = Math.max(1, Math.min(concurrency, tasks.length || 1));
  const out = new Array<T>(tasks.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < tasks.length) {
      const idx = next++;
      out[idx] = await tasks[idx]();
    }
  }));
  return out;
}

if (process.argv[1] && /worker\.[jt]s$/.test(process.argv[1])) {
  const _leaks = testOnlyLeaks();
  if (_leaks.length) {
    console.error('Refusing to start worker — test-only roll/timer overrides are set in a real deployment '
      + '(they pin money rolls to always-win and collapse pacing timers): ' + _leaks.join(', '));
    process.exit(1);
  }
  const _legacyConflicts = legacyV1EnvConflicts();
  if (_legacyConflicts.length) {
    console.error('Refusing to start worker — retired V1 legacy chain variables are set alongside Market V2 / Ink (57073): '
      + _legacyConflicts.join(', '));
    process.exit(1);
  }
  const _pf = preflight();
  if (_pf.warnings.length) {
    for (const w of _pf.warnings) console.warn(`[worker preflight] ${w}`);
  }
  const pool = await makeDb();
  console.log('OMERTÀ worker up — hourly: buyback + season check; daily: §10.4 invariant sweep.');
  let lastInvariantDay = -1;
  let shuttingDown = false;
  const scheduledTimers: ReturnType<typeof setInterval>[] = [];
  const trackInterval = (fn: () => void, ms: number) => {
    const t = setInterval(fn, ms);
    scheduledTimers.push(t);
    return t;
  };
  const activeJobs = new Map<string, number>();
  const lockSkipCounts = new Map<string, number>();
  const safe = async (label: DomainValue, fnRaw: DomainValue, opts?: DomainValue) => {
    if (shuttingDown) return null;
    const jobKey = String(label);
    const timeoutMs = Number(opts?.timeoutMs ?? process.env.WORKER_JOB_TIMEOUT_MS ?? 180_000);
    const slowWarnMs = Number(opts?.slowWarnMs ?? process.env.WORKER_JOB_SLOW_MS ?? 10_000);
    const lockedSentinel = Symbol('worker_job_locked');
    activeJobs.set(jobKey, (activeJobs.get(jobKey) || 0) + 1);
    const started = Date.now();
    try {
      const out = await withWorkerJobLease(pool, jobKey, fnRaw, {
        ...opts,
        onLocked: lockedSentinel,
        timeoutMs,
      });
      if (out === lockedSentinel) {
        const skips = (lockSkipCounts.get(jobKey) || 0) + 1;
        lockSkipCounts.set(jobKey, skips);
        if (skips >= 3) {
          console.warn(JSON.stringify({ level: 'warn', msg: 'worker_job_locked_repeatedly', job: jobKey, consecutiveSkips: skips }));
        }
        return opts && Object.hasOwn(opts, 'onLocked') ? opts.onLocked : null;
      }
      lockSkipCounts.delete(jobKey);
      const elapsedMs = Date.now() - started;
      if (slowWarnMs > 0 && elapsedMs >= slowWarnMs) {
        console.warn(JSON.stringify({ level: 'warn', msg: 'slow_worker_job', job: jobKey, elapsedMs }));
      }
      return out;
    } catch (e: DomainValue) {
      console.error(`worker: ${jobKey} failed`, e);
      void reportUnhandledError(e, { service: 'omerta-worker', surface: 'worker', job: jobKey });
      return null;
    } finally {
      const nextCount = (activeJobs.get(jobKey) || 0) - 1;
      if (nextCount <= 0) activeJobs.delete(jobKey);
      else activeJobs.set(jobKey, nextCount);
    }
  };
  let dbDownTicks = 0;
  let archiverAlerted = false;
  let oracleKeeperAlerted = false; // the bond-oracle keeper watchdog, same latch discipline
  let liquidityAlerted = false;
  let chainParityAlerted = false;  // the contract-vs-lever split check, same latch discipline
  let chainParityDormantLogged = false;
  let deskDarkAlerted = false;     // the desk's anchor went stale — same latch, same reason
  const tick = async () => {
    const health = await pingDb(pool);
    if (!health.ok) {
      dbDownTicks++;
      console.error(`worker: database unreachable (${health.error}) — skipping this tick; ${dbDownTicks} tick(s) so far`);
      return;
    }
    if (dbDownTicks) { console.log(`worker: database back after ${dbDownTicks} skipped tick(s) — resuming`); dbDownTicks = 0; }
    await safe('heartbeat', () => pool.query('UPDATE worker_heartbeat SET beat_at = now() WHERE id = 1'));
    await safe('fair draw stamp', () => stampFairness(pool));
    const r = await safe('buyback', () => runBuyback(pool));
    if (r) console.log(`🔁 street take: window +$${Math.round(r.toWindow)}`);
    const lm = await safe('legacy pools', () => mergeLegacyPools(pool));
    if (lm) console.log(`🔁 legacy yield pools merged: ${lm.merged.toFixed(3)} $OMR → the family pot`);
    const ef = await safe('event fund', () => refillEventFund(pool));
    if (ef) console.log(`🔁 event fund topped up: +${ef.moved.toFixed(3)} $OMR`);
    await safe('desk auction close', () => closeExpired(pool));
    const da = await safe('desk auction', () => openAuction(pool));
    if (da?.opened) console.log(`🔨 the desk opens: ${da.qty} $OMR from ${da.open} down to ${da.reserve} ETH each`);
    else if (da && da.reason !== 'already') console.log(`🔨 no auction today (${da.reason})`);
    const deskDark = da && !da.opened && da.reason === 'stale_price';
    if (da && !da.opened && da.reason === 'no_price') console.log('the desk is dormant (no $OMR price print yet — expected pre-mainnet)');
    if (deskDark && !deskDarkAlerted) {
      deskDarkAlerted = true;
      console.error(`🚨 THE DESK IS DARK (${da.reason}) — no usable $OMR anchor, so it can neither sell nor buy back. Check that the Vig buyback is still printing a price.`);
      await safe('desk dark alert', () => alertDrift(pool, [{
        name: `desk anchor ${da.reason}`, reason: da.reason,
        note: 'The daily auction cannot open and the band buyback refuses: no fresh price print to anchor on. Revenue is stopped until it returns.',
      }], 'desk'));
    } else if (da && (da.opened || da.reason === 'no_lot' || da.reason === 'already') && deskDarkAlerted) {
      deskDarkAlerted = false;
      console.log('✅ the desk is trading again — the anchor is fresh');
    }
    const fy = await safe('family yield', () => payFamilyYield(pool));
    if (fy?.paid > 0) console.log(`👑 family yield: ${fy.paid} $OMR split across ${fy.families.length} famil${fy.families.length === 1 ? 'y' : 'ies'}`);
    const sw = await safe('bounty sweep', () => sweepExpiredBounties(pool));
    if (sw?.pots > 0) console.log(`📜 contracts: refunded ${sw.pots} expired pot(s) → $${sw.refunded}`);
    await safe('bodyguard escrow sweep', () => sweepExpiredBodyguardEscrow(pool));
    await safe('bleed-out sweep', () => sweepBleedOuts(pool));
    await safe('sabotage sweep', () => sweepExpiredSabotage(pool));
    await safe('deed offer sweep', () => sweepExpiredDeedOffers(pool));
    await safe('hot loot listing sweep', () => sweepExpiredHotLootListings(pool));
    await safe('family pvp war settle', () => settleWars(pool));
    await safe('capo directives', () => sweepCapoDirectives(pool));
    await safe('flashpoint webhook broadcast', async () => {
      const fp = flashpointOf();
      const prev = (await pool.query("SELECT after_key FROM worker_sweep_cursors WHERE sweep_key='last_flashpoint_slot'")).rows[0]?.after_key;
      const curSlot = String(fp.slot);
      if (String(prev || '') !== curSlot) {
        await pool.query(
          `INSERT INTO worker_sweep_cursors (sweep_key, after_key, upper_key, updated_at)
             VALUES ('last_flashpoint_slot', $1, $1, now())
           ON CONFLICT (sweep_key) DO UPDATE
             SET after_key=EXCLUDED.after_key, upper_key=EXCLUDED.upper_key, updated_at=now()`,
          [curSlot],
        );
        if (prev) {
          await emitAgentWakeup(pool, {
            topic: 'flashpoint.rotated',
            payload: {
              slot: fp.slot,
              districtId: fp.districtId,
              districtName: fp.districtName,
              title: fp.title,
              endsAt: fp.endsAt,
            },
          });
        }
      }
    });
    const cs = await safe('concession sweep', () => sweepDueConcessions(pool));
    if (cs?.settled > 0) console.log(`🏛️  concessions: settled ${cs.settled} expired charter auction(s)`);
    const wgOps = await safe('worldgraph ops sweep', () => sweepStaleWorldGraphOperations(pool));
    if (wgOps?.swept > 0) console.log(`🕸️  worldgraph ops: swept ${wgOps.swept} stale op(s), released ${wgOps.releasedItems || 0} item(s)`);
    await safe('weekly bulletin snapshot', () => snapshotWeeklyBulletin(pool));
    const fs = await safe('fee reconcile', () => sweepUncreditedFees(pool));
    if (fs?.credited > 0) console.log(`💳 fees: reconciled ${fs.credited} stranded payment(s) to linked wallets`);
    const st = await safe('store reconcile', () => sweepUncreditedStore(pool));
    if (st?.granted > 0) console.log(`🛒 store: granted ${st.granted} stranded purchase(s) to linked wallets`);
    const ps = await safe('pass stipend sweep', () => sweepPassStipends(pool));
    if (ps?.paid > 0) console.log(`🎟  pass: paid ${ps.paid} $OMR of owed Ledger stipend`);
    // Wave 35 (#43 & #48): Chunked retention deletes (LIMIT 5000 ctid batches) + rolling rng_audit/activity_log retention,
    // executed with bounded concurrency (4) so retention never head-of-line blocks settlements or hits statement_timeout.
    const nowMs = Date.now();
    await runBounded([
      () => safe('vendetta prune', () => chunkedDelete(pool, 'vendettas', 'expires_at <= now()')),
      () => safe('troll box retention', () => chunkedDelete(pool, 'chat_messages', 'at < $1', [new Date(nowMs - 7 * 86400000)])),
      () => safe('cellphone retention', () => chunkedDelete(pool, 'dm_messages', 'at < $1', [new Date(nowMs - 30 * 86400000)])),
      () => safe('results retention', () => chunkedDelete(pool, 'event_results', 'resolved_at < $1', [new Date(nowMs - 7 * 86400000)])),
      () => safe('duel log retention', () => chunkedDelete(pool, 'duels', 'at < $1', [new Date(nowMs - 100 * 86400000)])),
      () => safe('gala guest retention', () => chunkedDelete(pool, 'gala_guests', 'at < $1', [new Date(nowMs - 7 * 86400000)])),
      () => safe('telemetry retention', () => sweepTelemetry(pool)),
      () => safe('site analytics retention', () => chunkedDelete(pool, 'telemetry', "event='website_count' AND at < $1",
        [new Date(nowMs - 89 * 86400000).toISOString().slice(0, 10)])),
      () => safe('oauth state sweep', () => chunkedDelete(pool, 'oauth_states', 'created_at < $1', [new Date(nowMs - 30 * 60000)])),
      () => safe('notifications retention', () => chunkedDelete(
        pool, 'notifications', "(delivered AND created_at < now() - interval '30 days') OR created_at < now() - interval '60 days'")),
      () => safe('email auth code retention', () => chunkedDelete(
        pool, 'email_auth_codes', "expires_at < now() - interval '1 day'")),
      () => safe('rng audit retention', () => sweepRngAudit(pool, nowMs)),
      () => safe('activity log retention', () => chunkedDelete(
        pool, 'activity_log', 'day < $1', [dayOf() - 120])),
      () => safe('agent wakeup retention', () => chunkedDelete(
        pool, 'agent_wakeup_events', 'created_at < $1', [new Date(nowMs - 14 * 86400000)])),
      () => safe('gateway request retention', () => chunkedDelete(
        pool, 'agent_gateway_requests', 'created_at < $1', [new Date(nowMs - 30 * 86400000)])),
      () => safe('gateway preparation retention', () => chunkedDelete(
        pool, 'agent_gateway_preparations',
        "(state IN ('completed','canceled','refused') AND created_at < $1) OR (state IN ('pending','executing') AND expires_at < $2)",
        [new Date(nowMs - 30 * 86400000), new Date(nowMs - 7 * 86400000)])),
    ], 4);
    const gr = await safe('grand-referral reconcile', () => sweepGrandReferrals(pool));
    if (gr?.paid > 0) console.log(`🌳 referral: reconciled ${gr.paid} tier-2 fee(s)`);
    await safe('social claims sweep', () => sweepSocialClaims(pool)); // drop spent Spread-the-Word rows (housekeeping)
    await safe('capo license', () => sweepCapoLicense(pool));
    if (stockTokenCatalogReady())
      await safe('stock token catalog', () => syncApprovedStockTokenCatalog(pool));
    const tb = await safe('ticker ballot', () => sweepTickerBallot(pool));
    if (tb?.resolved) console.log(`[worker] ticker ballot: day ${tb.day} → ${tb.ticker} (${tb.decidedBy})`);
    const be = await safe('broker epoch', () => allocateEpoch(pool));
    if (be && !be.already) console.log(`[worker] broker epoch: ${be.startDay}–${be.endDay}, ${be.holders} eligible holder(s)`);
    await safe('diplomacy sweep', () => sweepDiplomacy(pool));
    const nd = await safe('npc diplomacy', () => sweepNpcDiplomacy(pool));
    if (nd && (nd.signed > 0 || nd.allied > 0)) console.log(`🕊️ npc diplomacy: signed ${nd.signed} peace, ${nd.allied} alliance(s)`);
    await safe('secrets sweep', () => sweepSecrets(pool)); // unpaid demands blow at the deadline; stale dirt reaped
    await safe('rivals sweep', () => sweepRivals(pool)); // grudges older than RETENTION_D fade off the ledger
    await safe('contact calls sweep', () => sweepCalls(pool));
    const cc = await safe('contact calls', () => generateContactCalls(pool));
    if (cc?.placed > 0) console.log(`📞 contacts: ${cc.placed} call(s) placed`);
    const ct = await safe('turf contest sweep', () => sweepContests(pool));
    if (ct?.resolved > 0) console.log(`🏙  turf: resolved ${ct.resolved} contest(s), ${ct.seized} district(s) changed hands`);
    const fv = await safe('favor sweep', () => sweepFavors(pool));
    if (fv?.refunded > 0) console.log(`🤝 favors: ${fv.refunded} expired, escrow refunded to the posters`);
    const cw = await safe('crew invite sweep', () => sweepCrewInvites(pool));
    if (cw?.swept > 0) console.log(`👥 crew: swept ${cw.swept} stale invite(s)`);
    await safe('mentor offer sweep', () => sweepMentorOffers(pool));
    const pt = await safe('prime time settle', () => settlePrimeTime(pool));  // pay closed value-rally nights at final turnout
    if (pt?.paid > 0) console.log(`🌃 prime time: paid ${pt.paid} answerer(s) the turnout-scaled rally reward`);
    await safe('web push', () => sweepPush(pool));  // push URGENT undelivered notifications to away players (dormant unless VAPID configured)
    await safe('payment receipt sweep', () => sweepPaymentReceipts(pool));
    await safe('email digest sweep', () => sweepDispatch(pool));  // THE DISPATCH — daily cash reminders + email digest for lapsed opted-in players
    const hs = await safe('heist sweep', () => sweepStaleHeists(pool));
    if (hs?.swept > 0) console.log(`🗺  heists: swept ${hs.swept} stale plan(s), stakes refunded to living leaders`);
    const fps = await safe('flashpoint coop settle', () => settleClosedFlashpoints(pool));
    if (fps && fps > 0) console.log(`🔥 flashpoints: settled ${fps} closed co-op window(s)`);
    const pb = await safe('pen break sweep', () => sweepStaleBreaks(pool));
    if (pb?.swept > 0) console.log(`🔓 pen: swept ${pb.swept} stale break plan(s), cutkits returned to living leaders`);
    const wrd = await safe('world raid sweep', () => sweepStaleRaids(pool));
    if (wrd?.swept > 0) console.log(`🗡  world: swept ${wrd.swept} stale co-op raid plan(s)`);
    const upr = await safe('world uprising sweep', () => sweepUprisings(pool));
    if (upr?.resolved > 0) console.log(`🔥 world: resolved ${upr.resolved} cartel uprising(s)`);
    const bwh = await safe('blood war manhunt', () => sweepFamilyAggro(pool));
    if (bwh?.struck > 0) console.log(`🩸 blood war: ${bwh.struck} raider(s) hunted down`);
    const fw = await safe('family war sweep', () => sweepNpcWars(pool));
    if (fw?.lapsed > 0) console.log(`⚔️ family war: ${fw.lapsed} campaign(s) lapsed`);
    const off = await safe('npc offensive', () => sweepNpcAggression(pool));
    if (off && (off.opened > 0 || off.struck > 0)) console.log(`🎯 npc offensive: opened ${off.opened}, struck ${off.struck}, lapsed ${off.lapsed}`);
    const mk = await safe('market sweep', () => sweepMarket(pool));
    if (mk && (mk.settled > 0 || mk.lapsed > 0)) console.log(`🔨 market: hammered ${mk.settled} auction(s), lapsed ${mk.lapsed}`);
    const npcGone = await safe('npc convoy despawn', () => despawnArrivedNpc(pool));
    const npcNew = await safe('npc convoy spawn', () => spawnNpcConvoys(pool));
    if ((npcGone?.despawned > 0) || (npcNew?.spawned > 0)) console.log(`🚚 convoy: NPC trucks −${npcGone?.despawned || 0} +${npcNew?.spawned || 0}`);
    await safe('convoy hauls sweep', () => sweepConvoyHauls(pool)); // Tier-4: drop stale Road-Boss/Teamster haul-log rows
    if ((process.env.POPULATION_OFF || 'off') !== 'on') {
      const pop = await safe('population', () => runPopulation(pool));
      if (pop && (pop.spawned > 0 || pop.retired > 0))
        console.log(`🏙️  population: +${pop.spawned} −${pop.retired} residents (${pop.drained} picked clean; ${pop.population} on the streets, ${pop.turnoverLeft} replacements left today)`);
      if (pop && pop.turnoverLeft <= 0 && pop.drained === 0)
        console.log('🏙️  population: the day\'s replacement allowance is spent — picked-clean residents stay put until it rolls');
      const beh = await safe('resident behaviour', () => runResidentBehaviour(pool));
      if (beh && beh.acted > 0)
        console.log(`🏙️  residents: ${Object.entries(beh.actions).map(([k, v]: DomainValue) => `${v} ${k}`).join(', ')}`);
      const ha = await safe('house agents', () => runHouseAgents(pool));
      if (ha && ha.acted > 0)
        console.log(`🤖 house agents: ${Object.entries(ha.actions).map(([k, v]: DomainValue) => `${v} ${k}`).join(', ')}`);
    }
    const cp = await safe('commission proposals', () => settleProposals(pool));
    if (cp && (cp.refunded || cp.forfeited)) console.log(`\u2696\ufe0f commission: settled proposals (${cp.refunded} refunded, ${cp.forfeited} forfeited)`);
    const auc = await safe('auction sweep', () => sweepAuctions(pool));
    if (auc && auc.settled > 0) console.log(`🎩 auction: settled ${auc.settled} lot(s), burned ${auc.burned} $OMR`);
    const cashAuc = await safe('cash auction sweep', () => sweepCashAuctions(pool));
    if (cashAuc && cashAuc.settled > 0) console.log(`💎 black-ledger auction: settled ${cashAuc.settled} lot(s), burned $${cashAuc.burned.toLocaleString()}`);
    const con = await safe('consignment sweep', () => sweepConsignments(pool));
    if (con && con.sold > 0) console.log(`🔨 consignments: ${con.sold} sold, ${con.burned} $OMR taken`);
    const me = await safe('main event sweep', () => sweepMainEvents(pool));
    if (me && me.resolved > 0) console.log(`🥊 boxing: resolved ${me.resolved} main event(s)`);
    const rng2 = await safe('ring sweep', () => sweepRingTables(pool));
    if (rng2 && (rng2.resolvedStalls || rng2.foldedTables)) console.log(`\u2660\ufe0f ring: ${rng2.resolvedStalls} stall(s) resolved, ${rng2.foldedTables} idle table(s) folded up`);
    const trn = await safe('tournament sweep', () => sweepTournaments(pool));
    if (trn && trn.resolved > 0) console.log(`🃏 den: settled ${trn.resolved} poker tournament(s)`);
    const trk = await safe('track entries sweep', () => sweepTrackEntries(pool));
    if (trk && trk.settled > 0) console.log(`🏇 track: settled ${trk.settled} card entr${trk.settled === 1 ? 'y' : 'ies'}`);
    await safe('casino ticket expiry', () => sweepExpiredCasinoTickets(pool));
    const fut = await safe('futurity sweep', () => sweepFuturity(pool));
    if (fut && fut.resolved > 0) console.log(`🏆 futurity: settled ${fut.resolved} race(s)`);
    const gp = await safe('grand prix sweep', () => sweepGrandPrix(pool));
    if (gp && gp.resolved > 0) console.log(`🏁 races: settled ${gp.resolved} grand prix`);
    const stk = await safe('stakes sweep', () => sweepStakes(pool));
    if (stk && stk.resolved > 0) console.log(`🐎 stable: settled ${stk.resolved} stakes race(s)`);
    const bd = await safe('belt defense', () => enforceBeltDefense(pool));
    if (bd && bd.stripped) console.log(`🥊 boxing: stripped an inactive champion (${bd.fighter})`);
    const wr = await safe('wire sweep', () => sweepWire(pool));
    if (wr?.swept > 0) console.log(`📡 wire: swept ${wr.swept} expired wiretap(s)`);
    const wa = await safe('wire alerts', () => sweepWireAlerts(pool));
    if (wa?.fired > 0) console.log(`📡 wire: fired ${wa.fired} watchdog alert(s)`);
    const ww = await safe('wire watches', () => sweepStandingWatches(pool));
    if (ww?.renewed > 0 || ww?.paused > 0) console.log(`📡 wire: renewed ${ww.renewed} standing watch(es), paused ${ww.paused}`);
    const law = await safe('law sweep', () => sweepLaw(pool));
    if (law && law.cases > 0) console.log(`⚖️  law: tried ${law.cases} case(s) — ${law.convicted} convicted ($${Math.round(law.seized)} seized), ${law.acquitted} walked`);
    const ln = await safe('loan sweep', () => sweepLoans(pool));
    if (ln && (ln.refunded > 0 || ln.welshed > 0 || ln.forfeited > 0)) console.log(`💵 loans: refunded ${ln.refunded} stale offer(s), flagged ${ln.welshed} welsher(s), forfeited ${ln.forfeited} collateral car(s)`);
    const hw = await safe('wanted hunt', () => huntWanted(pool));
    if (hw && (hw.killed > 0 || hw.absorbed > 0 || hw.revived > 0)) console.log(`🎯 wanted: ${hw.killed} whacked, ${hw.absorbed} guarded, ${hw.revived} revived (${hw.marks} marked)`);
    const vr = await safe('voucher reclaim', () => reclaimExpiredVouchers(pool));
    if (vr && (vr.omrReclaimed > 0 || vr.gearRestored > 0)) console.log(`♻️  vouchers: reclaimed ${vr.omrReclaimed.toFixed(3)} $OMR + restored ${vr.gearRestored} gear from expired claims`);
    const rir = await safe('reimport sweep', () => sweepReimports(pool));
    if (rir && rir.applied > 0) console.log(`🔁 re-import: brought ${rir.applied} burned NFT(s) back into play`);
    const dre = await safe('deed reimport sweep', () => sweepDeedReimports(pool));
    if (dre && dre.applied > 0) console.log(`🏙️  deed re-import: brought ${dre.applied} street(s) back into the city`);
    const dvs = await safe('deed voucher sweep', () => sweepDeedVouchers(pool));
    if (dvs && (dvs.cleared > 0 || dvs.extracted > 0)) console.log(`♻️  deed vouchers: ${dvs.cleared} cleared, ${dvs.extracted} reconciled on-chain`);
    const arch = await safe('archiver health', () => archiverHealth(pool));
    const archBad = arch && (arch.state === 'failing' || arch.state === 'off');
    if (arch && arch.state !== 'unsupported') {
      if (archBad && !archiverAlerted) {
        archiverAlerted = true;
        const detail = arch.state === 'off'
          ? 'archive_mode is OFF — this database has NO point-in-time recovery.'
          : `Last success: ${arch.lastArchivedWal || 'never'} (${arch.secondsSinceArchived ?? '?'}s ago); last failure: ${arch.lastFailedWal} (${arch.secondsSinceFailed}s ago), ${arch.failedCount} total.`;
        console.error(`🚨 BACKUPS ARE NOT RUNNING (${arch.state}) — ${detail} TAKE A MANUAL DUMP (npm run backup) and raise it with your database host.`);
        await safe('archiver alert', () => alertDrift(pool, [{
          name: `wal archiving ${arch.state}`, archiveMode: arch.archiveMode,
          lastArchivedWal: arch.lastArchivedWal, lastFailedWal: arch.lastFailedWal,
          secondsSinceArchived: arch.secondsSinceArchived, failedCount: arch.failedCount,
          note: 'Backups are not being shipped. The database is fine; RESTORING it may not be. Take a manual dump.',
        }, ], 'backup'));
      } else if (!archBad && archiverAlerted) {
        archiverAlerted = false;
        console.log(`✅ WAL archiving recovered — last shipped ${arch.lastArchivedWal} (${arch.secondsSinceArchived}s ago)`);
      }
    }
    const oh = await safe('oracle keeper health', () => bondOracleHealth(pool));
    if (oh) await syncObservedTwapOracle(pool, oh);
    if (oh && oh.state !== 'dormant') {
      const ohBad = oh.alert === true;
      if (ohBad && !oracleKeeperAlerted) {
        oracleKeeperAlerted = true;
        console.error(`🚨 BOND ORACLE ${oh.state.toUpperCase()} — ${oh.note || ''} (age ${oh.ageS ?? '?'}s, elapsed window ${oh.elapsedS ?? '?'}s, period ${oh.periodS ?? '?'}s).`);
        await safe('oracle alert', () => alertDrift(pool, [{
          name: `bond oracle ${oh.state}`, oracle: oh.oracleAddress, ageSeconds: oh.ageS,
          elapsedSeconds: oh.elapsedS, periodSeconds: oh.periodS, lateAfterSeconds: oh.lateAfterS,
          maxWindowSeconds: oh.maxWindowS,
          note: oh.note || 'The v4 TWAP keeper is unhealthy. Bonding remains fail-closed.',
        }], 'oracle'));
      } else if (!ohBad && oracleKeeperAlerted) {
        oracleKeeperAlerted = false;
        console.log(`✅ bond oracle recovered — ${oh.state} (price age ${oh.ageS ?? 'unpublished'}s, window ${oh.elapsedS ?? '?'}s/${oh.periodS ?? '?'}s)`);
      }
    }
    const sp = await safe('chain parity', () => chainParity());
    if (sp && sp.state === 'mismatch' && !chainParityAlerted) {
      chainParityAlerted = true;
      const lines = sp.mismatches.map((m: DomainValue) => `${m.what} on-chain ${m.onchain} vs backend ${m.backend}`).join('; ');
      console.error(`🚨 CHAIN PARITY — ${lines}. The chain and the backend disagree about a value the chain holds.`);
      await safe('chain parity alert', () => alertDrift(pool, [{
        name: 'chain parity', mismatches: sp.mismatches,
        note: 'Check the named parameters against the active deployment. Keep API and worker configuration '
          + 'in lockstep with the chain. Bond split bps are immutable; fee prices and sell tax are settable.',
      }], 'split'));
    } else if (sp && sp.state === 'ok') {
      if (chainParityAlerted) {
        chainParityAlerted = false;
        console.log('✅ chain parity restored — the chain and the levers agree');
      }
      if (sp.sellTaxDormant && !chainParityDormantLogged) {
        chainParityDormantLogged = true;
        console.log('ℹ️ chain parity: OMR/OmertaHook sell tax is dormant at 0 bps on-chain (sync render.yaml SELL_TAX_*=0 to make backend explicit)');
      }
    }
    const today = dayOf();
    if (today !== lastInvariantDay) {
      await safe('idempotency prune (completed)', () => chunkedDelete(pool, 'idempotency', "status <> 0 AND created_at < now() - interval '24 hours'"));
      await safe('idempotency prune (orphan reservations)', () => chunkedDelete(pool, 'idempotency', "status = 0 AND created_at < now() - interval '7 days'"));
      const inv = await safe('§10.4 invariants', () => runLedgerInvariants(pool));
      if (inv) console.log(inv.ok ? '✅ §10.4 ledger invariants hold' : '🚨 §10.4 DRIFT — see alert above');
      const vinv = await safe('vig invariants', () => runVigInvariants(pool));
      if (vinv && !vinv.ok) await safe('vig alert', () => alertDrift(pool, vinv.checks.filter((c: DomainValue) => !c.ok), 'vig'));
      const binv = await safe('bond invariants', () => runBondInvariants(pool));
      if (binv && !binv.ok) await safe('bond alert', () => alertDrift(pool, binv.checks.filter((c: DomainValue) => !c.ok), 'bond'));
      const tinv = await safe('treasury invariants', () => runTreasuryInvariants(pool));
      if (tinv && !tinv.ok) await safe('treasury alert', () => alertDrift(pool, tinv.checks.filter((c: DomainValue) => !c.ok), 'treasury'));
      const dinv = await safe('desk invariants', () => runDeskInvariants(pool));
      if (dinv && !dinv.ok) await safe('desk alert', () => alertDrift(pool, dinv.checks.filter((c: DomainValue) => !c.ok), 'desk'));
      // ── THE CITY LEG — the Bank's profit, distributed to the players who played.
      const cityLeg = await safe('city leg', () => runCityLeg(pool));
      const kinv = await safe('bank invariants', () => runBankInvariants(pool));
      if (kinv && !kinv.ok) await safe('bank alert', () => alertDrift(pool, kinv.checks.filter((c: DomainValue) => !c.ok), 'bank'));
      const einv = await safe('exchange invariants', () => runExchangeInvariants(pool));
      if (einv && !einv.ok) await safe('exchange alert', () => alertDrift(pool, einv.checks.filter((c: DomainValue) => !c.ok), 'exchange'));
      const rinv = await safe('router invariants', () => runRouterInvariants(pool));
      if (rinv && !rinv.ok) await safe('router alert', () => alertDrift(pool, rinv.checks.filter((c: DomainValue) => !c.ok), 'router'));
      const finv = await safe('family buyback invariants', () => runFamilyBuybackInvariants(pool));
      if (finv && !finv.ok) await safe('family buyback alert', () => alertDrift(pool, finv.checks.filter((c: DomainValue) => !c.ok), 'familybuyback'));
      const xinv = await safe('dex bot invariants', () => runDexBotInvariants(pool));
      if (xinv && !xinv.ok) await safe('dex bot alert', () => alertDrift(pool, xinv.checks.filter((c: DomainValue) => !c.ok), 'dexbot'));
      if (vinv && binv) console.log((vinv.ok && binv.ok) ? '✅ vig + bond (real-value) invariants hold' : '🚨 VIG/BOND DRIFT — see alert above');
      if (inv && cityLeg && cityLeg.skipped !== 'locked') {
        lastInvariantDay = today;
      }
    }
  };
  let ticking = false;
  const guardedTick = async () => {
    if (shuttingDown) return;
    if (ticking) { console.warn('worker: previous tick still running — skipping this interval'); return; }
    ticking = true;
    const started = Date.now();
    const HANG_WARN_MS = 10 * 60 * 1000;
    const HANG_EXIT_WARNINGS = 3;
    let hangWarnings = 0;
    const watchdog = setInterval(() => {
      hangWarnings++;
      console.error(`🚨 worker: this tick has been running ${Math.round((Date.now() - started) / 60000)}m`
        + (activeJobs.size ? `, active jobs: [${[...activeJobs.keys()].join(', ')}]` : '')
        + ' — every timed settlement and every alarm is blocked behind it, and /health reports the '
        + 'heartbeat stale. Restart the worker service.');
      if (hangWarnings >= HANG_EXIT_WARNINGS) {
        console.error('🚨 worker: the tick has not returned in '
          + `${Math.round(HANG_WARN_MS * HANG_EXIT_WARNINGS / 60000)}m — exiting so the platform `
          + 'restarts us. Every sweep is idempotent and each job is its own transaction (tools/chaos.js '
          + 'proves a mid-sweep kill resumes exactly once), so this costs repeated work, never money.');
        process.exit(1);
      }
    }, HANG_WARN_MS);
    watchdog.unref?.();
    try { await tick(); } finally { clearInterval(watchdog); ticking = false; }
  };
  trackInterval(guardedTick, 3600 * 1000);

  // Wave 35 (#48): Independent 60s heartbeat timer so /health never reports stale while an hourly sweep runs.
  const pulseHeartbeat = async () => {
    if (shuttingDown) return;
    try { await pool.query('UPDATE worker_heartbeat SET beat_at = now() WHERE id = 1'); } catch { /* non-fatal; /health reports db status */ }
  };
  trackInterval(() => { void pulseHeartbeat(); }, 60_000).unref?.();
  void pulseHeartbeat();

  // Wave 35 (#48): Graceful SIGTERM/SIGINT drain so deploys never hard-kill an in-flight worker job.
  const gracefulDrain = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker] ${sig} received — stopping timers and draining ${activeJobs.size} active job(s)`);
    for (const t of scheduledTimers) clearInterval(t);
    let keepersDrained = false;
    void stopMarketV2Workers().finally(() => { keepersDrained = true; });
    const drainDeadline = Date.now() + Math.max(1000, Number(process.env.DRAIN_MS || 25_000));
    while ((activeJobs.size > 0 || !keepersDrained) && Date.now() < drainDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (activeJobs.size > 0 || !keepersDrained) {
      console.warn(`[worker] drain timeout with ${activeJobs.size} active job(s): [${[...activeJobs.keys()].join(', ')}]${keepersDrained ? '' : ' + market-v2/eth-rewards keeper'}`);
    }
    await Promise.allSettled([pool.end(), closeRateLimiter()]);
    process.exit(0);
  };
  process.once('SIGTERM', () => { void gracefulDrain('SIGTERM'); });
  process.once('SIGINT', () => { void gracefulDrain('SIGINT'); });

  let houseAgentTicking = false;
  const guardedHouseAgentsTick = async () => {
    if (shuttingDown || houseAgentTicking || (process.env.POPULATION_OFF || 'off') === 'on') return;
    houseAgentTicking = true;
    try {
      const ha = await safe('house agents', () => runHouseAgents(pool));
      if (ha && ha.acted > 0)
        console.log(`🤖 house agents: ${Object.entries(ha.actions).map(([k, v]: DomainValue) => `${v} ${k}`).join(', ')}`);
    } finally { houseAgentTicking = false; }
  };
  trackInterval(guardedHouseAgentsTick, 90000);

  let cloudShiftTicking = false;
  const guardedCloudShiftTick = async () => {
    if (shuttingDown || cloudShiftTicking || (process.env.CLOUD_SHIFT_OFF || 'off') === 'on') return;
    cloudShiftTicking = true;
    try {
      const cs = await safe('cloud shift agents', () => runCloudShiftAgents(pool));
      if (cs && cs.acted > 0)
        console.log(`🤖 cloud shift: ${cs.acted}/${cs.checked} agent(s) acted (${Object.entries(cs.actions).map(([k, v]: DomainValue) => `${v} ${k}`).join(', ')})`);
    } finally { cloudShiftTicking = false; }
  };
  trackInterval(guardedCloudShiftTick, 45000);

  let houseRingTicking = false;
  const guardedHouseRingTick = async () => {
    if (shuttingDown || houseRingTicking || (process.env.POPULATION_OFF || 'off') === 'on') return;
    houseRingTicking = true;
    try {
      await safe('house ring', () => runHouseAgentRingTurns(pool), { timeoutMs: 30_000 });
    } finally {
      houseRingTicking = false;
    }
  };
  trackInterval(guardedHouseRingTick, 15000);

  let marqueeTicking = false;
  const guardedMarqueeTick = async () => {
    if (shuttingDown || marqueeTicking || (process.env.POPULATION_OFF || 'off') === 'on') return;
    marqueeTicking = true;
    try {
      const mp = await safe('marquee promoter', () => runMarqueePromoter(pool));
      const settledCount = mp?.settled
        ? Object.values(mp.settled).reduce((sum: number, n: DomainValue) => sum + Number(n || 0), 0)
        : 0;
      if (mp && (mp.promoted || Number(mp.entrantsFilled || 0) > 0 || settledCount > 0))
        console.log(`🏟️ marquee promoter: promoted=${mp.promoted || 'none'}, entrants=${mp.entrantsFilled || 0}, settled=${settledCount}`);
    } finally { marqueeTicking = false; }
  };
  trackInterval(guardedMarqueeTick, 60000);
  startEthRewardsWorker(pool);
  startMarketV2KeeperWorker(pool);

  initPush(); // Arm Web Push VAPID signing inside omerta-worker so sweepPush delivers browser push notifications.
  let pushTicking = false;
  const guardedPushTick = async () => {
    if (shuttingDown || pushTicking) return;
    pushTicking = true;
    try {
      const pu = await safe('web push', () => sweepPush(pool));
      if (pu && pu > 0) console.log(`🔔 push: ${pu} alert(s) delivered`);
    } finally { pushTicking = false; }
  };
  trackInterval(guardedPushTick, 2 * 60 * 1000);

  let economyTicking = false;
  const guardedEconomyTick = async () => {
    if (shuttingDown || economyTicking) return;
    economyTicking = true;
    try {
      const summary = await safe('economy monitor', () => runEconomyMonitor(pool, { alert: alertDrift }));
      if (summary) console.log('[economy monitor]', JSON.stringify(summary));
    } catch (error: DomainValue) {
      console.error('worker: economy monitor failed', error);
    } finally { economyTicking = false; }
  };
  trackInterval(guardedEconomyTick, 5 * 60 * 1000);
  void guardedEconomyTick();

  // ── THE SEASON CLOCK ────────────────────────────────────────────────────────────────────────
  const seasonPeriodMs = 3600 * 1000;
  let seasonTicking = false;
  const guardedSeasonTick = async () => {
    if (shuttingDown || seasonTicking) return;
    seasonTicking = true;
    try {
      const s = await safe('season rollover', () => runSeasonRollover(pool));
      if (s?.converted > 0) console.log(`📅 season ${s.season}: converted ${s.converted} characters`);
      if (s?.reckoning) console.log(`🏆 season ${s.reckoning.season} closed — ${s.reckoning.champion || 'nobody'} took the city` +
        (s.reckoning.family ? `, ${s.reckoning.family} held ${s.reckoning.districts} district(s)` : '') +
        (Array.isArray(s.reckoning.arenaCups) && s.reckoning.arenaCups.length ? ` · ${s.reckoning.arenaCups.length} Arena cups archived` : ''));
      const ms = await safe('season milestones', () => settleSeasonMilestones(pool));
      if (ms && (ms.sprintAwarded > 0 || ms.halftimeAwarded > 0)) {
        console.log(`🏅 season ${ms.season} milestones settled — sprint=${ms.sprintAwarded}, halftime=${ms.halftimeAwarded}`);
      }
      const woc = await safe('weekly operations cup', () => settleWeeklyOperationsCup(pool));
      if (woc && woc.settled) {
        console.log(`🏆 weekly operations cup week ${woc.week} (${woc.theme}) settled — ${woc.awarded} podium award(s)`);
      }
      const oe = await safe('overextended turf', () => sweepOverextendedTurf(pool));
      if (oe && oe.chipped > 0) {
        console.log(`🏴 overextended turf: chipped garrison on ${oe.chipped} unfortified district(s), notified ${oe.notified} boss(es)`);
      }
      const tp = await safe('turf payroll & cartel raids', () => sweepTurfPayrollAndCartels(pool));
      if (tp && (tp.payrollPaid > 0 || tp.delinquentDecayed > 0 || tp.cartelChipped > 0)) {
        console.log(`🛡️ turf payroll: paid=${tp.payrollPaid} ($${tp.payrollBurned.toLocaleString()} burned), delinquent=${tp.delinquentDecayed}, contests=${tp.contestsOpened}, cartelChipped=${tp.cartelChipped}`);
      }
    } finally {
      seasonTicking = false;
    }
  };
  trackInterval(guardedSeasonTick, seasonPeriodMs);

  void guardedSeasonTick();

  void guardedTick().catch((e: DomainValue) => {
    console.error('🚨 worker: the first tick threw — exiting so the platform restarts us', e);
    process.exit(1);
  });

  if (process.env.LIQUIDITY_AUTOMATION_ENABLED === 'on') {
    let liquidityTicking = false;
    const guardedLiquidityTick = async () => {
      if (shuttingDown || liquidityTicking) return;
      liquidityTicking = true;
      try {
        const automation = await safe('liquidity automation', () => runLiquidityAutomationCycle(pool),
          { onLocked: { state: 'locked', alert: false, skipped: 'locked' } });
        if ((!automation || automation?.alert) && !liquidityAlerted) {
          liquidityAlerted = true;
          await safe('liquidity automation alert', () => alertDrift(pool, [{
            name: 'liquidity automation requires attention', reason: automation?.reason || 'cycle_unavailable',
            note: 'Inspect the pinned keeper status. New commitments close when the health observation expires.',
          }], 'liquidity'));
        } else if (automation && !automation?.alert && automation?.state !== 'indexing' && automation?.state !== 'locked' && liquidityAlerted) {
          liquidityAlerted = false;
          console.log('liquidity automation recovered');
        }
      } finally { liquidityTicking = false; }
    };
    trackInterval(guardedLiquidityTick, 30000);
    void guardedLiquidityTick();
  }

  let source: DomainValue = null, watcherPublicClient: DomainValue = null;
  const automatedWatcher = process.env.LIQUIDITY_AUTOMATION_ENABLED === 'on';
  if (automatedWatcher) {
    try {
      watcherPublicClient = makeLiquidityKeeperClients(liquidityKeeperConfig(), { signing: false }).publicClient;
      source = await makeViemSource({ publicClient: watcherPublicClient });
    } catch (error: DomainValue) {
      console.error('CHAIN SYNC DISABLED — liquidity RPC configuration invalid', error.keeperCode || 'liquidity_configuration_unavailable');
    }
  } else source = await makeViemSource();
  if (source) {
    let chainOk = true;
    try { if (!automatedWatcher) await assertChainId(); }
    catch (e: DomainValue) { chainOk = false; console.error('🚨 CHAIN SYNC DISABLED — ', e.message); }
    if (chainOk) {
      const startBlock = process.env.CHAIN_START_BLOCK ? Number(process.env.CHAIN_START_BLOCK) : undefined;
      let lastDexBotRun = 0;                     // the DEX bots' cadence gate (pacing — the root caps are the safety)
      let rateLimitUntilMs = 0;
      let consecutiveRateLimits = 0;
      const syncTick = async () => {
        if (Date.now() < rateLimitUntilMs) return;
        const tickSource = createTickSource(source);
        let rateLimitedThisTick = false;
        const syncSafe = async (label: string, fn: () => Promise<DomainValue>) => {
          if (rateLimitedThisTick) return null;
          return safe(label, async () => {
            try {
              return await fn();
            } catch (err: unknown) {
              if (isRpcRateLimitError(err)) {
                rateLimitedThisTick = true;
                const backoffMs = Math.min(15 * 60 * 1000, 65_000 * (2 ** Math.min(4, consecutiveRateLimits)));
                consecutiveRateLimits++;
                rateLimitUntilMs = Date.now() + backoffMs;
                if (consecutiveRateLimits === 1 || consecutiveRateLimits % 3 === 0) {
                  console.warn(`⏳ chain sync: RPC rate-limited (429) on ${label} (#${consecutiveRateLimits}) — pausing chain sync for ${Math.round(backoffMs / 1000)}s`);
                }
                return null;
              }
              throw err;
            }
          });
        };
        try {
          if (automatedWatcher) await assertChainId({ publicClient: watcherPublicClient });
          if (process.env.OMERTA_FEES_ADDRESS) {
            const f = await syncSafe('fee sync', () => syncFeeEvents(pool, tickSource, { startBlock }));
            if (f?.processed) console.log(`💰 fee sync: credited ${f.processed} payment(s) (blocks ${f.from}–${f.to})`);
            const sp = await syncSafe('store sync', () => syncStorePaidEvents(pool, tickSource, { startBlock }));
            if (sp?.processed) console.log(`🛒 store sync: recorded ${sp.processed} package payment(s) (blocks ${sp.from}–${sp.to})`);
          }
          if (process.env.VOUCHER_CLAIM_ADDRESS || process.env.OMR_CUSTODY_ADDRESS) {
            const c = await syncSafe('claimed sync', () => syncClaimedEvents(pool, tickSource, { startBlock }));
            if (c?.processed) console.log(`👁  claimed sync: freed ${c.processed} voucher(s) (blocks ${c.from}–${c.to})`);
          }
          if (process.env.OMR_CUSTODY_ADDRESS || process.env.VOUCHER_CLAIM_ADDRESS) {
            const od = await syncSafe('omr deposit sync', () => syncOmrDepositEvents(pool, tickSource, { startBlock }));
            if (od?.processed || od?.parked) console.log(`💎 omr deposit sync: credited ${od.processed || 0}, parked ${od.parked || 0} (blocks ${od.from}–${od.to})`);
          }
          if (process.env.ALCHEMIST_ADDRESS) {
            const hv = await syncSafe('bank harvest sync', () => syncHarvestFees(pool, tickSource, { startBlock }));
            if (hv?.processed) console.log(`🏛  bank sync: booked ${hv.processed} harvest fee(s) to the treasury (blocks ${hv.from}–${hv.to})`);
          }
          if (process.env.OMERTA_BOND_ADDRESS) {
            const b = await syncSafe('bond sync', () => syncBondEvents(pool, tickSource, { startBlock }));
            if (b?.processed) console.log(`🏦 bond sync: booked ${b.processed} bond(s) → reserve/POL/Vig (blocks ${b.from}–${b.to})`);
          }
          if (v4OracleKeeperReady()) {
            const ok = await syncSafe('v4 oracle keeper', () => runV4OracleKeeper(pool));
            if (ok?.health) await syncObservedTwapOracle(pool, ok.health);
            if (ok?.action === 'confirmed')
              console.log(`🔭 v4 oracle keeper: update confirmed (${ok.txHash}); state ${ok.health?.state}`);
            else if (['failed', 'reverted'].includes(ok?.action))
              console.error(`🔭 v4 oracle keeper: ${ok.action} — ${ok.health?.note || 'update did not confirm'}`);
          }
          if (process.env.GEARVAULT_ADDRESS) {
            const rd = await syncSafe('gear re-import sync', () => syncRedeemedEvents(pool, tickSource, { startBlock }));
            if (rd?.processed) console.log(`🔁 re-import sync: processed ${rd.processed} Redeemed event(s) (blocks ${rd.from}–${rd.to})`);
          }
          if (process.env.STREET_DEED_ADDRESS) {
            const de = await syncSafe('deed extracted sync', () => syncDeedExtractedEvents(pool, tickSource, { startBlock }));
            if (de?.processed) console.log(`🏙️  deed sync: ${de.processed} street(s) extracted on-chain (blocks ${de.from}–${de.to})`);
            const dt = await syncSafe('deed transfer sync', () => syncDeedTransferEvents(pool, tickSource, { startBlock, maxBlockFromCursor: 'deed_extracted' }));
            if (dt?.processed) console.log(`deed transfers: ${dt.processed} ownership move(s) recorded`);
            const dr = await syncSafe('deed redeemed sync', () => syncDeedRedeemedEvents(pool, tickSource, { startBlock }));
            if (dr?.processed) console.log(`🏙️  deed sync: ${dr.processed} street(s) burned back to the city (blocks ${dr.from}–${dr.to})`);
          }
          if (process.env.STOCK_VAULT_ADDRESS) {
            const sd = await syncSafe('stock delivered sync', () => syncStockDeliveredEvents(pool, tickSource, { startBlock }));
            if (sd?.processed) console.log(`📈 stock delivery: confirmed ${sd.processed} delivery(ies) into deed TBAs (blocks ${sd.from}–${sd.to})`);
            if (deliveryKeeperReady()) {
              const dk = await syncSafe('stock delivery keeper', () => runStockDeliveryKeeper(pool));
              if (dk?.sent?.length) console.log(`📦 delivery keeper: sent ${dk.sent.length} StockVault.deliver tx(s)`);
              for (const s of dk?.skipped || []) if (s.why === 'no_token_address' || s.why === 'send_failed')
                console.error(`📦 delivery keeper: skipped ${s.ticker || s.deliveryId} — ${s.why}${s.error ? ` (${s.error})` : ''}`);
            }
          }
          if (process.env.DYNASTY_NFT_ADDRESS) {
            const dm = await syncSafe('dynasty mint sync', () => syncDynastyMintEvents(pool, tickSource, { startBlock }));
            if (dm?.processed) console.log(`👤 dynasty sync: ${dm.processed} identity mint(s) recorded (blocks ${dm.from}–${dm.to})`);
            const dtx = await syncSafe('dynasty transfer sync', () => syncDynastyTransferEvents(pool, tickSource, { startBlock }));
            if (dtx?.processed) console.log(`👤 dynasty sync: ${dtx.processed} transfer(s) — portraits freeze at first sale (blocks ${dtx.from}–${dtx.to})`);
          }
          if (!rateLimitedThisTick && Date.now() - lastDexBotRun >= Number(process.env.DEX_BOT_EVERY_MS || 12 * 3600 * 1000)) {
            lastDexBotRun = Date.now();
            const lp = await syncSafe('lp depth sync', () => syncLpDepth(pool));
            if (lp?.touched) console.log(`💧 lp league: depth-time accrued for ${lp.touched} wallet(s)`);
            if (dexBuybackReady()) {
              const bb = await syncSafe('dex buyback', () => runDexBuyback(pool));
              if (bb?.swap) console.log(`💱 dex buyback: swapped ${bb.swap.ethSpent} ETH → ${bb.swap.omrReceived} OMR @ ${bb.swap.priceOmrPerEth}`);
              for (const s of bb?.skipped || []) if (s.why !== 'no_revenue')
                console.error(`💱 dex buyback: skipped — ${s.why}${s.error ? ` (${s.error})` : ''}`);
              for (const f of bb?.bookFailed || [])
                console.error(`💱 dex buyback: fill ${f.ref} (${f.ethSpent} ETH) could NOT be booked — ${f.why}`);
              for (const b of bb?.booked || []) if (b.bookedShort)
                console.error(`💱 dex buyback: fill ${b.ref} booked SHORT — the revenue moved under it`);
            }
            if (polPairingReady()) {
              const pp = await syncSafe('pol pairing', () => runPolPairing(pool));
              if (pp?.paired) console.log(`💧 pol pairing: paired ${pp.paired.ethPaired} ETH + ${pp.paired.omrPaired} OMR into the pool (${pp.paired.remaining} ETH left to pair)`);
              for (const s of pp?.skipped || []) if (s.why !== 'no_budget')
                console.error(`💧 pol pairing: skipped — ${s.why}${s.error ? ` (${s.error})` : ''}`);
            }
          }
          if (!rateLimitedThisTick) consecutiveRateLimits = 0;
        } catch (e: DomainValue) {
          if (isRpcRateLimitError(e)) {
            const backoffMs = Math.min(15 * 60 * 1000, 65_000 * (2 ** Math.min(4, consecutiveRateLimits)));
            consecutiveRateLimits++;
            rateLimitUntilMs = Date.now() + backoffMs;
            if (consecutiveRateLimits === 1 || consecutiveRateLimits % 3 === 0) {
              console.warn(`⏳ chain sync: RPC rate-limited (429) (#${consecutiveRateLimits}) — pausing chain sync for ${Math.round(backoffMs / 1000)}s`);
            }
          } else {
            console.error('chain sync error', automatedWatcher ? e.keeperCode || 'chain_rpc_unavailable' : e.message);
          }
        }
      };
      let syncing = false;
      const guardedSync = async () => {
        if (shuttingDown || syncing) return;
        syncing = true;
        try { await syncTick(); } finally { syncing = false; }
      };
      const defaultChainPollMs = process.env.VOUCHER_SIGNER_PK ? 60_000 : 120_000;
      const chainPollMs = Number(process.env.CHAIN_POLL_MS || defaultChainPollMs);
      trackInterval(guardedSync, chainPollMs);
      console.log(`⛓  chain sync polling every ${chainPollMs / 1000}s, ${DEFAULT_CONFIRMATIONS} confirmations behind head`);
      await guardedSync();
    }
  }

}
