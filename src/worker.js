import { startEthRewardsWorker } from './ethrewardsworker.js';
import { runManagementTeams } from './managementteamautonomy.js';
import { runStrategyLaboratories } from './strategylaboratories.js';
import { runHouseAgents } from './house-agents.js';
// §7.12 buyback worker. Every 12h the accumulated street tax buys $OMR through the
// same AMM curve as player swaps: 50% → event fund, 50% split pro-rata across the
// top-25 families by standing (lifetime tribute + 10,000 per war won) into their
// omr_reserve; the undistributed remainder rolls to the fund.
//
// Run standalone: `node src/worker.js` (checks hourly, fires when a cycle is due).
// The hourly tick also runs, once a day, the §10.4 ledger-invariant sweep. The §8
// season rollover keeps its OWN hourly clock: it is the one job whose cost is linear
// in the population (~2m at 50,000, tools/workercost.js), and safe() isolates a job's
// ERRORS but never its LATENCY — inline, it held every alarm on this tick behind it.
// All three are exported, so the tests drive them directly rather than via a tick.
import crypto from 'node:crypto';
import { withWorkerJobLease } from './workerlease.js';
import { createConfiguredDirector } from './director/config.js';
import { coreProgressionContent } from './content/core-progression.js';
import { makeDb } from './db.js';
import { testOnlyLeaks } from './preflight.js';
import { pingDb, archiverHealth } from './dbhealth.js';
import { levelOf, dayOf, CONSTANTS, DUELS, COMMISSION, POPULATION, FAMILY_YIELD, M4, recapTitleOf } from './rules.js';
import { ledger } from './game.js';
import { recordReckoning } from './season.js';
import { runLedgerInvariants, alertDrift } from './invariants.js';
import { runEconomyMonitor } from './economy-monitor.js';
import { runVigInvariants, chainParity, fundEventPoolFromPrizes } from './vig.js';
import { carveExchange, mergeLegacyYieldPools, payFamilyYield, runExchangeInvariants } from './exchange.js';
import { runRouterInvariants } from './router.js';
import { runFamilyBuybackInvariants } from './community.js';
import { runBondInvariants, syncLpDepth, __setLpReader } from './bonds.js';
import { runCityLeg, runBankInvariants } from './bank.js';
import { runTreasuryInvariants } from './treasury.js';
import { openAuction, closeExpired, runDeskInvariants } from './desk.js';
import { sweepExpiredBounties, huntWanted, sweepContests } from './social.js';
import { sweepUncreditedFees } from './fees.js';
import { sweepGrandReferrals } from './game.js';
import { sweepSocialClaims, sweepCapoLicense } from './growth.js';
import { sweepUncreditedStore } from './store.js';
import { sweepPassStipends } from './pass.js';
import { sweepStaleHeists } from './heists.js';
import { sweepStaleBreaks } from './pen.js';
import { sweepStaleRaids, sweepUprisings } from './world.js';
import { sweepFamilyAggro, sweepNpcWars, sweepNpcAggression } from './npcwar.js';
import { sweepWire, sweepWireAlerts, sweepStandingWatches } from './wire.js';
import { reclaimExpiredVouchers, sweepReimports, sweepDeedReimports, sweepDeedVouchers, assertChainId, bondOracleHealth } from './chain.js';
import { sweepMarket } from './market.js';
import { sweepDiplomacy, sweepNpcDiplomacy } from './diplomacy.js';
import { settleProposals, activeDecree, seatedGangs, sweepTickerBallot } from './commission.js';
import { sweepSecrets } from './secrets.js';
import { sweepRivals } from './rivals.js';
import { generateContactCalls, sweepCalls } from './contacts.js';
import { sweepFavors } from './favors.js';
import { expireIntelForecastJobs } from './intelforecastjobs.js';
import { sweepCrewInvites } from './crew.js';
import { sweepMentorOffers } from './mentor.js';
import { settlePrimeTime } from './primetime.js';
import { sweepPush } from './push.js';
import { sweepDispatch } from './dispatch.js';
import { sweepPaymentReceipts } from './payment-receipts.js';
import { sendDailyCashReminders } from './dailyreminder.js';
import { spawnNpcConvoys, despawnArrivedNpc, sweepConvoyHauls } from './convoy.js';
import { runPopulation, runResidentBehaviour } from './population.js';
import { runCompanyOperators } from './companyoperatorrunner.js';
import { runTerritoryEconomics } from './territoryeconomics.js';
import { runCompanyWorkflows } from './companyworkflowrunner.js';
import { runServiceSubscriptions } from './servicesubscriptions.js';
import { runCompanyOpportunities } from './companyopportunityrunner.js';
import { runBusinessSeasons } from './businessseasonrunner.js';
import { runCompanyBankPortfolios } from './companybankportfoliorunner.js';
import { expireBuyerCooperativeFunding } from './buyercooperativerunner.js';
import { sweepLaw } from './law.js';
import { sweepLoans } from './loans.js';
import { sweepAuctions, sweepConsignments } from './auction.js';
import { sweepMainEvents, enforceBeltDefense } from './boxing.js';
import { sweepTournaments, sweepTrackEntries, sweepFuturity } from './casino.js';
import { stampFairness } from './fairness.js';
import { sweepRingTables } from './ring.js';
import { sweepGrandPrix } from './races.js';
import { sweepStakes } from './stable.js';
import { syncFeeEvents, syncClaimedEvents, syncBondEvents, syncHarvestFees, syncRedeemedEvents, syncDeedExtractedEvents, syncDeedRedeemedEvents, syncDeedTransferEvents, syncStockDeliveredEvents, syncStorePaidEvents, syncDynastyMintEvents, syncDynastyTransferEvents, makeViemSource, DEFAULT_CONFIRMATIONS } from './watcher.js';
import { runStockDeliveryKeeper, deliveryKeeperReady } from './stockdeliver.js';
import { allocateEpoch } from './brokers.js';
import { syncApprovedStockTokenCatalog, stockTokenCatalogReady } from './stockcatalog.js';
import { publishResolvedStockBallot, resolvedBallotPublisherReady } from './rwastockkeeper.js';
import { sweepRwaHealth } from './rwahealthsweep.js';
import { runDexBuyback, runPolPairing, runDexBotInvariants, dexBuybackReady, polPairingReady,
  readLpPositions, lpReaderReady } from './dexbot.js';
import { runV4OracleKeeper, v4OracleKeeperReady } from './v4oraclekeeper.js';
import { runLiquidityAutomationCycle } from './liquidityautomation.js';
import { liquidityKeeperConfig, makeLiquidityKeeperClients } from './liquiditykeeper.js';

// THE LP LEAGUE reader — installed once at boot, and on a WEAKER condition than the bots: it is a
// read-only path that needs no bot key, so a box that never sends a transaction can still accrue
// the league's depth-time. Without the pool config `syncLpDepth` stays dormant (status only, so a
// dormant league costs a score, never money).
if (lpReaderReady()) __setLpReader(readLpPositions);

const BUYBACK_PERIOD_MS = 12 * 3600 * 1000;

// Returns null when nothing was due, else a summary of the executed buyback.
// `opts.force` ignores the 12h timer (tests); `opts.now` overrides the clock.
export async function runBuyback(pool, opts = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // cheap unlocked due-check so a not-due tick locks nothing. The authoritative pool value is
    // re-read under the lock below, so a take landing between the peek and the lock is not lost.
    const peek = (await client.query('SELECT pool, last_buyback FROM street_tax WHERE id=1')).rows[0];
    const dueMs = now.getTime() - new Date(peek.last_buyback).getTime();
    if (Number(peek.pool) <= 0 || (!opts.force && dueMs < BUYBACK_PERIOD_MS)) {
      await client.query('COMMIT');
      return null;
    }
    // Now the singleton, authoritative under lock — and BOTH halves are re-read, not just the pool.
    // The peek above is a cheap not-due exit; it is not a decision. Two overlapping workers (the
    // deploy-overlap threat model) both clear the unlocked peek, then queue here in turn, and the
    // second one carves a SECOND time inside one 12h period. Re-checking `last_buyback` under the
    // lock is what makes the timer a timer. This is inert at the shipped `EXCHANGE.FUND_BPS` (10000
    // drains the pool, so the loser's take rounds to nothing and it returns on the guard below) —
    // which is exactly the shape to fix rather than rely on: the wall is a founder lever, and at any
    // value under 10000 the second carve lands (measured 51,000 funded against a 30,000 period at
    // 3000 bps). A cadence gate that only holds at one setting of an unrelated lever is not a gate.
    const tax = (await client.query(
      'SELECT pool, last_buyback FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
    if (!opts.force && now.getTime() - new Date(tax.last_buyback).getTime() < BUYBACK_PERIOD_MS) {
      await client.query('COMMIT');
      return null;
    }
    // THE WINDOW takes the take. With the AMM retired (tokenomics v2 step 2) there is no longer any
    // way to convert cash into $OMR, so this tick no longer buys anything — the street tax's only
    // destination is the redemption window, and `EXCHANGE.FUND_BPS` is 10000 so the whole take goes
    // across. Every cut the house takes in the city is what the window pays out.
    //
    // Gone with the AMM: the $OMR the buyback used to acquire, and therefore the event-fund share,
    // the top-25 family split, the Phase-4 `stake_pool` carve and the protocol-owned-liquidity
    // carve. The family split's successor is the FAMILY YIELD (`payFamilyYield`), which pays $OMR
    // that reaches the pot through the exit toll and the RWA invest slice instead of through a market.
    const { funded: toWindow, burned } = await carveExchange(client, Number(tax.pool));
    if (toWindow <= 0 && burned <= 0) { await client.query('COMMIT'); return null; }
    await client.query('UPDATE street_tax SET last_buyback=$1 WHERE id=1', [now]);
    await client.query('COMMIT');
    return { toWindow, burned };
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}

// THE LEGACY POOL MERGE (design §3, "merge into"). `stake_pool` (Phase-4 backed staking yield) and
// `rwa_dividend_pool` (the personal Dynasty dividend) paid INDIVIDUALS. Both payouts retired in step
// 2, and nothing refills either, so whatever they still hold belongs to the family pot.
//
// (red-team A1) This ran INSIDE runBuyback, which returns early unless `street_tax.pool > 0` AND the
// 12h buyback is due — so a $OMR migration was gated behind an unrelated CASH condition. Those two
// pools now have no other drain at all (`claimDividend` is retired and `payStakeRewards` went with
// it), so on a server whose take happens to be quiet the merge would never run and real,
// player-earned $OMR would sit stranded forever. Nothing would alarm: both pools are inside
// `omrBuckets`, so conservation stays exact the whole time it is unreachable. It gets its own tick
// step, which is also what it always should have been — it is not the buyback's business.
//
// Deliberately a DRAIN, not a one-shot migration: draining an empty pool is a no-op, so running it
// every tick is idempotent by construction — no migration flag to get wrong, no way to double-apply,
// and it self-heals if a balance somehow lands in an old pool later. All three singletons are inside
// `omrBuckets`, so this is a bucket-to-bucket TRANSFER: no ledger row, conservation untouched.
//
// Locks stake_pool → rwa_dividend_pool → family_yield_pool. Nothing else locks the first two (their
// only other reader retired with them), and every other family_yield_pool writer takes it LAST, so
// there is no cycle with payFamilyYield (gangs → pot) or the toll credit (account → pot).
export async function mergeLegacyPools(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const moved = await mergeLegacyYieldPools(client);
    if (moved <= 0) { await client.query('COMMIT'); return null; }
    await client.query('COMMIT');
    return { merged: moved };
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}

// Replenish street_tax.fund (backing daily:all and family:weekly $OMR awards) up to
// M4.EVENT_FUND_TARGET_OMR using accrued exit-toll dev_fund OMR (via tax:dev:claim)
// plus backed Vig prize headroom. Pure §10.4 transfers/backed-mints; zero unbacked supply.
export async function refillEventFund(pool) {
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
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
  const prize = await fundEventPoolFromPrizes(pool, target);
  const total = Math.round((fromDev + Number(prize?.moved || 0)) * 1e6) / 1e6;
  return total > 0 ? { moved: total, fromDev, fromPrizes: Number(prize?.moved || 0) } : null;
}

// (bulletproof audit) TELEMETRY retention — the one unbounded high-write table (a row per tracked
// action, forever). SELECTIVE by construction, never blanket: some event types are LEDGER inputs
// or lifetime analytics, and pruning those silently breaks a check or a founder dashboard —
//   · 'death'                → invariants.js car conservation SUMS every death's fleet size (§10.4)
//   · 'first_week_step', 'broadcast_share', 'screen_open', 'referral_claim_late'
//                            → funnelStats reads LIFETIME tallies of exactly these (growth.js)
// Everything else (per-action engagement noise) is read only through windows — engagement 30d,
// capo RETAIN_DAYS 14d, push-skip minutes, /v1/online 15m, dispatch lapse 30d — so 180 days is
// comfortably past every reader. Exported so the keep-list is TESTED, not promised.
export const TELEMETRY_KEEP_EVENTS = ['death', 'first_week_step', 'broadcast_share', 'screen_open', 'referral_claim_late'];
export async function sweepTelemetry(pool) {
  const inList = TELEMETRY_KEEP_EVENTS.map((_, i) => `$${i + 2}`).join(',');
  const r = await pool.query(
    `DELETE FROM telemetry WHERE at < $1 AND event NOT IN (${inList})`,
    [new Date(Date.now() - 180 * 86400000), ...TELEMETRY_KEEP_EVENTS]);
  return r.rowCount || 0;
}

// §8 SEASON ROLLOVER — seasons are 28-day windows from the epoch. Characters
// stamped with an older season convert level → prestige (floor(level/2), the
// §7.9 formula) and reset respect. Batched; each character is row-locked.
export async function runSeasonRollover(pool, opts = {}) {
  const current = opts.season ?? Math.floor(dayOf() / 28); // MUST match rules.js seasonIdxOf (the same 28-day clock)
  let converted = 0;
  // (D11 2026-08-05: the SPCX season prize retired with the Portfolio — the rollover keeps
  // converting level → prestige; the dueling belt below is the season's surviving crown.)
  const s0 = await pool.connect();
  let rows;
  try {
    rows = (await s0.query('SELECT id FROM characters WHERE alive AND season < $1 ORDER BY id', [current])).rows;
  } finally { s0.release(); }
  // THE RECKONING — close the books on the season that just ENDED (current − 1) before anything is
  // reset, so the record reads the city as it stood. Idempotent on the season PK; run only when a
  // population actually lived through it (a fresh boot in season 100 should not invent a record for
  // 99). A durable uncrowned record must also finish after all characters have converted.
  let reckoning = null;
  const pendingSeasons = (await pool.query(
    'SELECT season FROM season_records WHERE NOT crowned AND season < $1 ORDER BY season', [current])).rows
    .map(row => Number(row.season));
  if (rows.length && current > 0 && !pendingSeasons.includes(current - 1)) pendingSeasons.push(current - 1);
  for (const season of pendingSeasons) {
    try { reckoning = await recordReckoning(pool, season) || reckoning; }
    catch (e) {
      console.error('reckoning:', e.message);
      // Once the chosen standings are saved, individual conversion can continue
      // and the pending crown is retried next tick. If no record was written,
      // preserve the pre-conversion standings for the next attempt.
      const saved = (await pool.query('SELECT season FROM season_records WHERE season=$1', [season])).rows[0];
      if (!saved) throw e;
    }
  }
  // THE DUELING BELT — the season CHAMPION (highest-ELO active LISTED duelist rolling over this season)
  // is crowned into the account-level `duel_titles` legend (survives death, the boxing-belt precedent).
  // Snapshot the id here (a read, order-independent); the bump runs UNDER the champ's own char lock below.
  const champ = (await pool.query(
    `SELECT id FROM characters WHERE alive AND season < $1 AND duel_limit IS NOT NULL
      ORDER BY duel_elo DESC, id ASC LIMIT 1`, [current])).rows[0];
  const champId = champ ? champ.id : null;
  // R22 (worker-sweep-isolation lens): ONE txn per character — the monolithic single-txn rollover was
  // the lone value-moving sweep without per-row isolation, so a single persistently-throwing row would
  // roll back the WHOLE batch every tick and stall the season for EVERYONE. Per-char txn matches every
  // sibling sweep: a poison row is skipped (logged), the rest convert; the `season < current` marker +
  // per-row FOR UPDATE re-check keep it idempotent + resumable (partial progress persists across a crash).
  for (const { id } of rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ch = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [id])).rows[0];
      if (!ch || ch.season >= current) { await client.query('ROLLBACK'); continue; }
      const seasonLevel = levelOf(Number(ch.respect));
      const legacy = Math.floor(seasonLevel / 2);
      // THE SEASON RECAP — the individual's "your season" keepsake, captured BEFORE the reset zeroes
      // respect/season_kills. Account-keyed (survives death), idempotent on the PK. Pure status, no
      // §10.4. Records the just-CLOSED season (current − 1), matching the reckoning.
      await client.query(
        `INSERT INTO season_recaps (account_id, season, level, kills, prestige_gained, title)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (account_id, season) DO NOTHING`,
        [ch.account_id, current - 1, seasonLevel, Number(ch.season_kills || 0), legacy, recapTitleOf(seasonLevel)]);
      // THE DUELING BELT: crown the season champion into their lifetime titles BEFORE the elo reset
      if (id === champId) {
        await client.query('UPDATE account_persistent SET duel_titles = duel_titles + 1 WHERE account_id=$1', [ch.account_id]);
        await client.query('INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
          [crypto.randomUUID(), id, 'duel_champion', JSON.stringify({ season: current, elo: Number(ch.duel_elo) })]);
      }
      // THE DUELING LADDER: the elo race resets with the season (a fresh 28-day climb)
      await client.query('UPDATE characters SET respect=0, season_kills=0, duel_elo=$3, season=$2 WHERE id=$1', [id, current, DUELS.ELO_START]);
      // THE ESTATE/AUCTION Tier-4: the PATRON crown is seasonal — the account's this-season prestige
      // spend resets with the character's season (account-level, but zeroed here under the char lock,
      // gated by season<current so it's idempotent — the same account write the prestige/title bumps use).
      await client.query('UPDATE account_persistent SET season_sunk=0 WHERE account_id=$1', [ch.account_id]);
      if (legacy > 0)
        await client.query('UPDATE account_persistent SET prestige = prestige + $2 WHERE account_id=$1', [ch.account_id, legacy]);
      await client.query('INSERT INTO telemetry (id, account_id, event, props) VALUES ($1,$2,$3,$4)',
        [crypto.randomUUID(), ch.account_id, 'season_convert', JSON.stringify({ season: current, legacy })]);
      await client.query('COMMIT');
      converted++;
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); } // poison row skipped, batch continues
    finally { client.release(); }
  }
  // econ pass: the COMMISSION ladder is seasonal — a new season re-contests the chamber. gangs.season
  // is the lazy marker (the character-conversion pattern above), so the reset is idempotent per season
  // and a fresh gang (season 0) is stamped current on its first sweep. Own txn (isolated from the loop).
  const sg = await pool.connect();
  try {
    // (R35 concurrency lens) reset each gang in SORTED id order via one autocommit UPDATE apiece, NOT a
    // single set-based statement. The set-based `UPDATE … WHERE season < $1` acquires gang row-locks in
    // scan order (ctid), which at a season boundary — when every active gang matches — could AB-BA with a
    // war op that locks two gangs in sorted id order (declareWar/resolveWar, social.js). Per-gang autocommit
    // UPDATEs hold at most ONE gang lock at a time, so the reset can't be a party to any lock cycle; and
    // `season < $1` keeps each idempotent (a re-run after a crash skips the already-stamped gangs).
    const gs = (await sg.query('SELECT id FROM gangs WHERE season < $1 ORDER BY id', [current])).rows;
    for (const { id } of gs)
      await sg.query('UPDATE gangs SET season_tribute=0, season_wars=0, season=$1 WHERE id=$2 AND season < $1', [current, id]);
  } finally { sg.release(); }
  return { season: current, converted, reckoning };
}

if (process.argv[1] && process.argv[1].endsWith('worker.js')) {
  // BLUE-TEAM M1: the worker never ran preflight, so a TEST_ONLY roll/timer knob set only on the
  // worker's env would reach production unseen and drive the kill sweeps (WANTED_HUNT_P) / force-bust
  // (LAW_BUST_P) at call time. Refuse to start if any is set in a real deployment.
  const _leaks = testOnlyLeaks();
  if (_leaks.length) {
    console.error('Refusing to start worker — test-only roll/timer overrides are set in a real deployment '
      + '(they pin money rolls to always-win and collapse pacing timers): ' + _leaks.join(', '));
    process.exit(1);
  }
  const pool = await makeDb();
  const director = createConfiguredDirector(pool, coreProgressionContent());
  if (director && !['DIRECTOR_DISABLED', 'INTERNAL_SIMULATION'].includes(director.mode)) {
    let evaluatingDirector = false;
    const directorTick = async () => {
      if (evaluatingDirector) return;
      evaluatingDirector = true;
      try {
        await withWorkerJobLease(pool, 'director', () => director.tick());
        // Fixed aggregate fields only: no audiences, object IDs, accounts or facts.
        console.log('[director]', JSON.stringify(director.metrics()));
      } catch (error) {
        console.error('[director]', JSON.stringify({ errors: director.metrics().errors,
          code: ['director_capacity', 'director_history_limit', 'director_history_gap', 'director_definition_changed']
            .includes(error?.code) ? error.code : 'evaluation_failed' }));
      } finally { evaluatingDirector = false; }
    };
    setInterval(directorTick, 300000);
    void directorTick();
  }
  console.log('OMERTÀ worker up — hourly: buyback + season check; daily: §10.4 invariant sweep.');
  let lastInvariantDay = -1;
  // Each job is individually transactional, so a failure in one must NOT starve the others —
  // above all the nightly §10.4 drift monitor (a non-technical founder relies on that alarm).
  // Isolate every job in its own try/catch so a poison row can't take the whole tick down.
  // WHICH job the tick is inside, for the watchdog below. A hung tick is the failure this ordering
  // exists to survive (see the startup block), and "a tick has been running 14 minutes" leaves the
  // reader to guess which of 121 jobs — measured in production on 2026-08-29, where the heartbeat
  // (job 1) and the fair-draw stamp (job 2) both landed and nothing after them ever did. The label is
  // what turns that into a module to open. Cleared on return so a finished tick names nothing.
  let currentJob = null;
  const safe = async (label, fnRaw, opts) => {
    currentJob = label;
    const fn = () => withWorkerJobLease(pool, label, fnRaw, opts);
    try { return await fn(); } catch (e) { console.error(`worker: ${label} failed`, e); return null; }
    finally { currentJob = null; }
  };
  // How many consecutive ticks have found the database unreachable — used only to keep the log honest
  // (say it once, then say how long it has been going on) rather than to change what we do about it.
  let dbDownTicks = 0;
  // latched so a still-broken archive doesn't re-alert every hour; cleared on recovery so the NEXT
  // episode alerts again (two separate outages in one day is exactly the pattern that matters).
  let archiverAlerted = false;
  let oracleKeeperAlerted = false; // the bond-oracle keeper watchdog, same latch discipline
  let liquidityAlerted = false;
  let chainParityAlerted = false;  // the contract-vs-lever split check, same latch discipline
  let deskDarkAlerted = false;     // the desk's anchor went stale — same latch, same reason
  const tick = async () => {
    // A tick fans out to ~60 independent jobs. `safe()` isolates them so one poison row cannot starve
    // the §10.4 drift monitor — but when the DATABASE is what is unreachable, every one of those 60
    // fails identically and dumps a stack trace, so an outage buries its own cause under a wall of
    // noise. That is precisely what made 2026-07-25 hard to read. Check reachability once up front and,
    // if the database is gone, say so in ONE line and come back next tick. Nothing here is urgent to
    // the minute; every sweep is idempotent and catches up on the next run.
    const health = await pingDb(pool);
    if (!health.ok) {
      dbDownTicks++;
      console.error(`worker: database unreachable (${health.error}) — skipping this tick; ${dbDownTicks} tick(s) so far`);
      return;
    }
    if (dbDownTicks) { console.log(`worker: database back after ${dbDownTicks} skipped tick(s) — resuming`); dbDownTicks = 0; }
    // BLUE-TEAM C2: stamp the liveness beat now that the DB is reachable this tick — /health and the ops
    // dashboard read its age so a monitor can catch the worker going dark (it is the sole alarm source).
    await safe('heartbeat', () => pool.query('UPDATE worker_heartbeat SET beat_at = now() WHERE id = 1'));
    // THE FAIR DRAW (NetNet rec F) — stamp today's draw commitment early in the tick, so the server's
    // own record of "the draw was fixed before your ticket" exists from the day's first minutes even
    // if nobody has read the board yet. Idempotent (day-PK, SELECT-then-INSERT); a re-run stamps nothing.
    await safe('fair draw stamp', () => stampFairness(pool));
    const r = await safe('buyback', () => runBuyback(pool));
    if (r) console.log(`🔁 street take: window +$${Math.round(r.toWindow)}`);
    // the legacy-pool merge is its OWN step, not the buyback's: gating a $OMR migration behind the
    // cash pool being non-empty is how it never runs on a quiet server (red-team A1).
    const lm = await safe('legacy pools', () => mergeLegacyPools(pool));
    if (lm) console.log(`🔁 legacy yield pools merged: ${lm.merged.toFixed(3)} $OMR → the family pot`);
    const ef = await safe('event fund', () => refillEventFund(pool));
    if (ef) console.log(`🔁 event fund topped up: +${ef.moved.toFixed(3)} $OMR`);
    // THE DESK'S DAILY AUCTION (economy v3 step 3). Closing first is deliberate: an expired lot must
    // stop being sellable before a fresh one opens, and both are idempotent (the day is a unique key,
    // the close is a predicated UPDATE), so running them every hourly tick is how the auction survives
    // worker downtime — the first tick of a new day opens it, whenever that tick happens to be.
    await safe('desk auction close', () => closeExpired(pool));
    const da = await safe('desk auction', () => openAuction(pool));
    if (da?.opened) console.log(`🔨 the desk opens: ${da.qty} $OMR from ${da.open} down to ${da.reserve} ETH each`);
    else if (da && da.reason !== 'already') console.log(`🔨 no auction today (${da.reason})`);
    // THE DESK GOING DARK IS A REVENUE OUTAGE, and it must reach a human (AUDIT-desk F1 — the
    // archiver/oracle-keeper watchdogs' third sibling). The anchor is fail-closed on purpose: no
    // price print, or one past ORACLE_MAX_AGE_MS, and no auction opens, in EITHER direction. That is
    // correct, and it is also the desk's entire revenue mechanism stopping — "revenue ≈ sink volume
    // × price" goes to zero — while every §10.4 check stays green, because nothing is wrong with
    // conservation when nothing trades. It reached an hourly log line and nowhere else, and a line
    // repeated every hour forever fails the same way silence does: nobody reads it. `no_lot` and
    // `already` are NORMAL (a quiet sink day, a second tick inside the day) and never alarm.
    // Only `stale_price` is an OUTAGE worth a human: a price WAS printing and then aged out. `no_price`
    // means the Vig buyback has NEVER printed — the pre-mainnet DORMANT state, expected and permanent
    // until the chain goes live — so it is a quiet log line, not a Discord alarm every worker restart.
    // A watchdog that cries wolf pre-launch is the "alarm nobody reads" failure this system warns about.
    const deskDark = da && !da.opened && da.reason === 'stale_price';
    if (da && !da.opened && da.reason === 'no_price') console.log('the desk is dormant (no $OMR price print yet — expected pre-mainnet)');
    if (deskDark && !deskDarkAlerted) {
      deskDarkAlerted = true;
      console.error(`🚨 THE DESK IS DARK (${da.reason}) — no usable $OMR anchor, so it can neither sell nor buy back. Check that the Vig buyback is still printing a price.`);
      await safe('desk dark alert', () => alertDrift(pool, [{
        name: `desk anchor ${da.reason}`, reason: da.reason,
        note: 'The daily auction cannot open and the band buyback refuses: no fresh price print to anchor on. Revenue is stopped until it returns.',
      }], 'desk'));
    } else if (da?.opened && deskDarkAlerted) {
      deskDarkAlerted = false;
      console.log('✅ the desk is trading again — the anchor is fresh');
    }
    // TOKENOMICS v2 — THE FAMILY YIELD. A no-op on an empty pot, so this is safe to run every tick
    // and is live the moment FAMILY_YIELD.FUND_BPS is turned up (design §3).
    const fy = await safe('family yield', () => payFamilyYield(pool));
    if (fy?.paid > 0) console.log(`👑 family yield: ${fy.paid} $OMR split across ${fy.families.length} famil${fy.families.length === 1 ? 'y' : 'ies'}`);
    // THE SEASON ROLLOVER MOVED TO ITS OWN CLOCK (see guardedSeasonTick, below). It is the only job
    // on this worker whose cost is LINEAR IN THE POPULATION — ~2.3ms per character, ~7s at 3,000 and
    // ~2 minutes at 50,000 (tools/workercost.js) — and `safe()` isolates a job's ERRORS but never its
    // LATENCY, so on rollover night the heartbeat, the nightly §10.4 drift monitor, the backup and
    // oracle watchdogs and every sweep below this line all ran that late, once. Nothing here waits
    // on it now.
    // (economy v3 step 1: the daily street-wage epoch ran here. The faucet is retired — the game
    // prints no $OMR at all now, so there is nothing for a worker tick to pay. See src/emission.js.)
    const sw = await safe('bounty sweep', () => sweepExpiredBounties(pool));
    if (sw?.pots > 0) console.log(`📜 contracts: refunded ${sw.pots} expired pot(s) → $${sw.refunded}`);
    const fs = await safe('fee reconcile', () => sweepUncreditedFees(pool));
    if (fs?.credited > 0) console.log(`💳 fees: reconciled ${fs.credited} stranded payment(s) to linked wallets`);
    // THE STORE: grant any ETH-package purchases whose wallet linked after the payment landed
    const st = await safe('store reconcile', () => sweepUncreditedStore(pool));
    if (st?.granted > 0) console.log(`🛒 store: granted ${st.granted} stranded purchase(s) to linked wallets`);
    // THE LEDGER: pay down any owed Season Pass stipend as the prize pool funds (backed, pool-bounded)
    const ps = await safe('pass stipend sweep', () => sweepPassStipends(pool));
    if (ps?.paid > 0) console.log(`🎟  pass: paid ${ps.paid} $OMR of owed Ledger stipend`);
    // lapsed vendettas grant nothing (reads filter on expires_at); this is just row hygiene
    await safe('vendetta prune', () => pool.query('DELETE FROM vendettas WHERE expires_at <= now()'));
    await safe('troll box retention', () => pool.query('DELETE FROM chat_messages WHERE at < $1',
      [new Date(Date.now() - 7 * 86400000)])); // 7-day chat retention — talk is ephemeral, not a ledger
    await safe('cellphone retention', () => pool.query('DELETE FROM dm_messages WHERE at < $1',
      [new Date(Date.now() - 30 * 86400000)])); // 30-day DM retention — a phone, not an archive
    await safe('results retention', () => pool.query('DELETE FROM event_results WHERE resolved_at < $1',
      [new Date(Date.now() - 7 * 86400000)])); // 7-day results retention — a board of last night's outcomes, not a ledger
    await safe('duel log retention', () => pool.query('DELETE FROM duels WHERE at < $1',
      [new Date(Date.now() - 60 * 86400000)])); // the pair K-decay reads only TODAY — old rows are noise
    await safe('gala guest retention', () => pool.query('DELETE FROM gala_guests WHERE at < $1',
      [new Date(Date.now() - 7 * 86400000)])); // (red-team LOW) a gala is a 4h window — old guest lists are noise
    // selective telemetry retention (bulletproof audit) — the sweep + its keep-list live beside the
    // season rollover as exported functions so test/hardening.js drives them rather than restating the query
    await safe('telemetry retention', () => sweepTelemetry(pool));
    await safe('site analytics retention', () => pool.query("DELETE FROM telemetry WHERE event='website_count' AND at < $1",
      [new Date(Date.now() - 89 * 86400000).toISOString().slice(0, 10)]));
    await safe('oauth state sweep', () => pool.query('DELETE FROM oauth_states WHERE created_at < $1',
      [new Date(Date.now() - 30 * 60000)])); // single-use PKCE states die in 30 min regardless
    // §7.13 tier-2 reconcile: pay the "family tree" fee the post-commit hook couldn't (grandrecruiter
    // had no living character at the qualifying instant); idempotent, pays A once A has a living heir
    const gr = await safe('grand-referral reconcile', () => sweepGrandReferrals(pool));
    if (gr?.paid > 0) console.log(`🌳 referral: reconciled ${gr.paid} tier-2 fee(s)`);
    await safe('social claims sweep', () => sweepSocialClaims(pool)); // drop spent Spread-the-Word rows (housekeeping)
    // THE CAPO'S LICENSE — recompute each agent's minted+retained+levelled recruit count (the perk
    // gate the throttle + wire board read). Retention is a moving window, so this must re-run.
    await safe('capo license', () => sweepCapoLicense(pool));
    // THE STOCK TOKEN CATALOG — mirror the Safe-owned Robinhood Chain registry into Postgres BEFORE
    // resolving the ballot. Voting stays fast/local; a dead RPC preserves the last-known-good list.
    if (stockTokenCatalogReady())
      await safe('stock token catalog', () => syncApprovedStockTokenCatalog(pool));
    // THE TICKER BALLOT — resolve yesterday's chamber vote into the permanent record the Phase-B
    // buy keeper consumes (idempotent on the day PK; deadlock/silence records the DEFAULT ticker).
    const tb = await safe('ticker ballot', () => sweepTickerBallot(pool));
    if (tb?.resolved) console.log(`[worker] ticker ballot: day ${tb.day} → ${tb.ticker} (${tb.decidedBy})`);
    // Commit the frozen family result to the registry. The buy keeper can then name only the day;
    // RwaStockBuyer resolves the Safe-approved token itself. Chain-dormant unless its key is wired.
    if (resolvedBallotPublisherReady()) {
      const rp = await safe('RWA ballot publish', () => publishResolvedStockBallot(pool));
      if (rp?.published) console.log(`[worker] RWA ballot on-chain: day ${rp.day} → ${rp.ticker} (${rp.txHash})`);
    }
    // THE ACTIVITY SNAPSHOT — freeze the completed seven-day play window before any later stock buy
    // can select its distribution weights. Safe every hourly tick: allocateEpoch is idempotent on
    // (start_day,end_day), so restarts and overlapping workers cannot publish a second epoch.
    const be = await safe('broker epoch', () => allocateEpoch(pool));
    if (be && !be.already) console.log(`[worker] broker epoch: ${be.startDay}–${be.endDay}, ${be.holders} eligible holder(s)`);
    // FIVE PILLARS #2: lapsed coalitions dissolve (reads filter on expires_at — row hygiene)
    await safe('diplomacy sweep', () => sweepDiplomacy(pool));
    // NPC-FAMILY DIPLOMACY: NPC families accept a player's peace offer (ending their OFFENSIVE) + form
    // alliances among themselves (flavor). §10.4-neutral — status rows only.
    const nd = await safe('npc diplomacy', () => sweepNpcDiplomacy(pool));
    if (nd && (nd.signed > 0 || nd.allied > 0)) console.log(`🕊️ npc diplomacy: signed ${nd.signed} peace, ${nd.allied} alliance(s)`);
    await safe('secrets sweep', () => sweepSecrets(pool)); // unpaid demands blow at the deadline; stale dirt reaped
    await safe('rivals sweep', () => sweepRivals(pool)); // grudges older than RETENTION_D fade off the ledger
    // THE CALL (STREET LIFE): NPC contacts ring the players who know them with paid requests —
    // paid from the CONTACT'S OWN pocket at fulfilment (recycle-only, zero new faucet); lapsed
    // requests fade. Bounded GEN_PER_TICK placements a tick, one open call per street (the PK).
    await safe('contact calls sweep', () => sweepCalls(pool));
    const cc = await safe('contact calls', () => generateContactCalls(pool));
    if (cc?.placed > 0) console.log(`📞 contacts: ${cc.placed} call(s) placed`);
    // THE FAVOR: nobody ran it before the TTL, so the escrowed pay goes home (per-favor txn,
    // characters-before-favors lock order — the loan/bounty sweep posture).
    // THE SEALED BID: a closed contest is resolved by the worker — single-writer, one txn per
    // district (districts → gangs, the seizeDistrict order), so no player action races the outcome.
    const ct = await safe('turf contest sweep', () => sweepContests(pool));
    if (ct?.resolved > 0) console.log(`🏙  turf: resolved ${ct.resolved} contest(s), ${ct.seized} district(s) changed hands`);
    const fv = await safe('favor sweep', () => sweepFavors(pool));
    if (fv?.refunded > 0) console.log(`🤝 favors: ${fv.refunded} expired, escrow refunded to the posters`);
    await safe('intel forecast refund sweep', () => expireIntelForecastJobs(pool));
    const cw = await safe('crew invite sweep', () => sweepCrewInvites(pool));
    if (cw?.swept > 0) console.log(`👥 crew: swept ${cw.swept} stale invite(s)`);
    await safe('mentor offer sweep', () => sweepMentorOffers(pool));
    const pt = await safe('prime time settle', () => settlePrimeTime(pool));  // pay closed value-rally nights at final turnout
    if (pt?.paid > 0) console.log(`🌃 prime time: paid ${pt.paid} answerer(s) the turnout-scaled rally reward`);
    await safe('web push sweep', () => sweepPush(pool));  // push URGENT undelivered notifications to away players (dormant unless VAPID configured)
    await safe('daily cash reminders', () => sendDailyCashReminders(pool));
    await safe('payment receipt sweep', () => sweepPaymentReceipts(pool));
    await safe('email digest sweep', () => sweepDispatch(pool));  // THE DISPATCH — email lapsed opted-in players a "while you were gone" digest (dormant unless EMAIL_API_KEY configured)
    const hs = await safe('heist sweep', () => sweepStaleHeists(pool));
    if (hs?.swept > 0) console.log(`🗺  heists: swept ${hs.swept} stale plan(s), stakes refunded to living leaders`);
    // THE PEN co-op breakout: stale break plans abandoned, a living leader's staked cutkit refunded
    const pb = await safe('pen break sweep', () => sweepStaleBreaks(pool));
    if (pb?.swept > 0) console.log(`🔓 pen: swept ${pb.swept} stale break plan(s), cutkits returned to living leaders`);
    // THE FRONTIER co-op raids: stale raid plans cleared off the board (no stake — nothing to refund)
    const wrd = await safe('world raid sweep', () => sweepStaleRaids(pool));
    if (wrd?.swept > 0) console.log(`🗡  world: swept ${wrd.swept} stale co-op raid plan(s)`);
    // THE UPRISING (step six): materialize today's cartel uprising + resolve any past-day reckoning
    const upr = await safe('world uprising sweep', () => sweepUprisings(pool));
    if (upr?.resolved > 0) console.log(`🔥 world: resolved ${upr.resolved} cartel uprising(s)`);
    // THE MANHUNT (blood war step three): NPC families hunt down raiders who escaped the scene counter
    const bwh = await safe('blood war manhunt', () => sweepFamilyAggro(pool));
    if (bwh?.struck > 0) console.log(`🩸 blood war: ${bwh.struck} raider(s) hunted down`);
    // THE FAMILY WAR (formal): close expired campaigns (a win was granted on the crossing; this lapses the rest)
    const fw = await safe('family war sweep', () => sweepNpcWars(pool));
    if (fw?.lapsed > 0) console.log(`⚔️ family war: ${fw.lapsed} campaign(s) lapsed`);
    // THE OFFENSIVE (blood war step four): NPC families open hostilities on player families unprompted —
    // open up to TARGET, strike on cadence (a shield-honouring family_aggro hit), lapse the expired.
    const off = await safe('npc offensive', () => sweepNpcAggression(pool));
    if (off && (off.opened > 0 || off.struck > 0)) console.log(`🎯 npc offensive: opened ${off.opened}, struck ${off.struck}, lapsed ${off.lapsed}`);
    const mk = await safe('market sweep', () => sweepMarket(pool));
    if (mk && (mk.settled > 0 || mk.lapsed > 0)) console.log(`🔨 market: hammered ${mk.settled} auction(s), lapsed ${mk.lapsed}`);
    // CONVOY step three: NPC TRUCKING — despawn arrived NPC trucks, then top the road back up to TARGET
    const npcGone = await safe('npc convoy despawn', () => despawnArrivedNpc(pool));
    const npcNew = await safe('npc convoy spawn', () => spawnNpcConvoys(pool));
    if ((npcGone?.despawned > 0) || (npcNew?.spawned > 0)) console.log(`🚚 convoy: NPC trucks −${npcGone?.despawned || 0} +${npcNew?.spawned || 0}`);
    await safe('convoy hauls sweep', () => sweepConvoyHauls(pool)); // Tier-4: drop stale Road-Boss/Teamster haul-log rows
    // THE POPULATION: keep the city inhabited — top headcount up to TARGET and retire old bloodlines.
    // Dormant when POPULATION_OFF is set (the deploy switch for a server with real players).
    if ((process.env.POPULATION_OFF || 'off') !== 'on') {
      const pop = await safe('population', () => runPopulation(pool));
      if (pop && (pop.spawned > 0 || pop.retired > 0))
        console.log(`🏙️  population: +${pop.spawned} −${pop.retired} residents (${pop.drained} picked clean; ${pop.population} on the streets, ${pop.turnoverLeft} replacements left today)`);
      // step three: the turnover cap is a ceiling, not a rate — say so plainly when it binds, since
      // a city full of drained residents looks like a bug if the operator can't see why.
      if (pop && pop.turnoverLeft <= 0 && pop.drained === 0)
        console.log('🏙️  population: the day\'s replacement allowance is spent — picked-clean residents stay put until it rolls');
      // step two: the city ACTS — consent limits, secured loan offers, standing buy orders, drift.
      // Pure recycling of cash they already hold, so no new faucet (design doc §"the one rule").
      const beh = await safe('resident behaviour', () => runResidentBehaviour(pool));
      if (beh && beh.acted > 0)
        console.log(`🏙️  residents: ${Object.entries(beh.actions).map(([k, v]) => `${v} ${k}`).join(', ')}`);
      const ha = await safe('house agents', () => runHouseAgents(pool));
      if (ha && ha.acted > 0)
        console.log(`🤖 house agents: ${Object.entries(ha.actions).map(([k, v]) => `${v} ${k}`).join(', ')}`);
    }
    // THE COMMISSION (step three): settle frozen-week proposals — the enacted motion refunds, the rest forfeit
    const cp = await safe('commission proposals', () => settleProposals(pool));
    if (cp && (cp.refunded || cp.forfeited)) console.log(`\u2696\ufe0f commission: settled proposals (${cp.refunded} refunded, ${cp.forfeited} forfeited)`);
    // THE AUCTION HOUSE: settle last week's lots — the top bidder wins the trophy, the winning bid burns
    const auc = await safe('auction sweep', () => sweepAuctions(pool));
    if (auc && auc.settled > 0) console.log(`🎩 auction: settled ${auc.settled} lot(s), burned ${auc.burned} $OMR`);
    // Tier-4 THE BLOCK — RESALE: settle expired player consignments (reserve met → buyer takes the trophy,
    // the cut burns as the house take; reserve unmet → the top bidder refunded, the trophy returns)
    const con = await safe('consignment sweep', () => sweepConsignments(pool));
    if (con && con.sold > 0) console.log(`🔨 consignments: ${con.sold} sold, ${con.burned} $OMR taken`);
    // THE FIGHT CIRCUIT (step three): resolve any past-window MAIN EVENT card — roll the fight + pay the crowd
    const me = await safe('main event sweep', () => sweepMainEvents(pool));
    if (me && me.resolved > 0) console.log(`🥊 boxing: resolved ${me.resolved} main event(s)`);
    // THE GAMBLING DEN (step four): settle any poker TOURNAMENT past its registration window — deal + pay
    // RING POKER: fold out stalled hands (the never-wedge rule) + fold up idle tables (stacks cash out)
    const rng2 = await safe('ring sweep', () => sweepRingTables(pool));
    if (rng2 && (rng2.resolvedStalls || rng2.foldedTables)) console.log(`\u2660\ufe0f ring: ${rng2.resolvedStalls} stall(s) resolved, ${rng2.foldedTables} idle table(s) folded up`);
    const trn = await safe('tournament sweep', () => sweepTournaments(pool));
    if (trn && trn.resolved > 0) console.log(`🃏 den: settled ${trn.resolved} poker tournament(s)`);
    // THE TRACK (step three): the day after, bank each entered racer's card result (status only)
    const trk = await safe('track entries sweep', () => sweepTrackEntries(pool));
    if (trk && trk.settled > 0) console.log(`🏇 track: settled ${trk.settled} card entr${trk.settled === 1 ? 'y' : 'ies'}`);
    // THE FUTURITY (Track step four): settle any futurity past its window — race the field + pay the crowd
    const fut = await safe('futurity sweep', () => sweepFuturity(pool));
    if (fut && fut.resolved > 0) console.log(`🏆 futurity: settled ${fut.resolved} race(s)`);
    // STREET RACES (step three): settle any GRAND PRIX past its window — race the grid + pay the top places
    const gp = await safe('grand prix sweep', () => sweepGrandPrix(pool));
    if (gp && gp.resolved > 0) console.log(`🏁 races: settled ${gp.resolved} grand prix`);
    // THE STABLE (step two): settle any STAKES race past its window — race the field + pay the top places
    const stk = await safe('stakes sweep', () => sweepStakes(pool));
    if (stk && stk.resolved > 0) console.log(`🐎 stable: settled ${stk.resolved} stakes race(s)`);
    // THE FIGHT CIRCUIT (step four): strip an inactive champion who hasn't defended the belt in time
    const bd = await safe('belt defense', () => enforceBeltDefense(pool));
    if (bd && bd.stripped) console.log(`🥊 boxing: stripped an inactive champion (${bd.fighter})`);
    // THE WIRE: expire stale wiretaps (row hygiene — reads already filter expires_at)
    const wr = await safe('wire sweep', () => sweepWire(pool));
    if (wr?.swept > 0) console.log(`📡 wire: swept ${wr.swept} expired wiretap(s)`);
    // THE WIRE step four THE WATCHDOG: push alerts to subscribers when a tapped mark turns hot
    const wa = await safe('wire alerts', () => sweepWireAlerts(pool));
    if (wa?.fired > 0) console.log(`📡 wire: fired ${wa.fired} watchdog alert(s)`);
    // THE WIRE step five THE STANDING WATCH: auto-renew enrolled taps from the watcher's $OMR
    const ww = await safe('wire watches', () => sweepStandingWatches(pool));
    if (ww?.renewed > 0 || ww?.paused > 0) console.log(`📡 wire: renewed ${ww.renewed} standing watch(es), paused ${ww.paused}`);
    // THE LAW: force the RICO bust on an indicted player past the grace window (reaches the offline whale)
    const law = await safe('law sweep', () => sweepLaw(pool));
    if (law && law.cases > 0) console.log(`⚖️  law: tried ${law.cases} case(s) — ${law.convicted} convicted ($${Math.round(law.seized)} seized), ${law.acquitted} walked`);
    // LOAN SHARKING: refund expired offers to the lender; mark overdue borrowers welshers
    const ln = await safe('loan sweep', () => sweepLoans(pool));
    if (ln && (ln.refunded > 0 || ln.welshed > 0 || ln.forfeited > 0)) console.log(`💵 loans: refunded ${ln.refunded} stale offer(s), flagged ${ln.welshed} welsher(s), forfeited ${ln.forfeited} collateral car(s)`);
    // LOAN step 4 — NPC bounty hunters come for WANTED defaulters (a landed hit runs the estate)
    const hw = await safe('wanted hunt', () => huntWanted(pool));
    if (hw && (hw.killed > 0 || hw.absorbed > 0 || hw.revived > 0)) console.log(`🎯 wanted: ${hw.killed} whacked, ${hw.absorbed} guarded, ${hw.revived} revived (${hw.marks} marked)`);
    // §11: reverse expired-unclaimed withdrawal vouchers — refund the burned $OMR (freeing the
    // otherwise-permanently-committed reserve capacity) and restore optimistically-removed gear.
    const vr = await safe('voucher reclaim', () => reclaimExpiredVouchers(pool));
    if (vr && (vr.omrReclaimed > 0 || vr.gearRestored > 0)) console.log(`♻️  vouchers: reclaimed ${vr.omrReclaimed.toFixed(3)} $OMR + restored ${vr.gearRestored} gear from expired claims`);
    // NFT RE-IMPORT (Option A): apply any burned-back car/boat NFTs that were WAITING for the burner to
    // have a living character (unlinked wallet / dead street when the Redeemed event landed).
    const rir = await safe('reimport sweep', () => sweepReimports(pool));
    if (rir && rir.applied > 0) console.log(`🔁 re-import: brought ${rir.applied} burned NFT(s) back into play`);
    // STREET DEEDS on-chain: apply deed re-imports WAITING for a linked/deedless burner, and clear any
    // signed-but-never-claimed deed voucher's inert flag (or reconcile a missed Extracted). Dormant
    // unless the deed chain is configured (both are no-ops with no signed deed vouchers / pending rows).
    const dre = await safe('deed reimport sweep', () => sweepDeedReimports(pool));
    if (dre && dre.applied > 0) console.log(`🏙️  deed re-import: brought ${dre.applied} street(s) back into the city`);
    const dvs = await safe('deed voucher sweep', () => sweepDeedVouchers(pool));
    if (dvs && (dvs.cleared > 0 || dvs.extracted > 0)) console.log(`♻️  deed vouchers: ${dvs.cleared} cleared, ${dvs.extracted} reconciled on-chain`);
    // ARE THE BACKUPS ACTUALLY RUNNING? Checked EVERY tick, not nightly, because this is the one
    // failure that is invisible from inside the game: the database serves perfectly while its
    // point-in-time-recovery chain rots. It broke twice on 2026-07-25 and the only evidence was in
    // the hosting provider's log stream, where nobody was looking. Now the game watches its own
    // backups and shouts through the SAME channel as a §10.4 drift (telemetry + the founder webhook),
    // once per episode — a healed-then-broken-again outage alerts again, a still-broken one does not
    // re-nag every hour.
    const arch = await safe('archiver health', () => archiverHealth(pool));
    // BOTH bad states alarm — `off` (archive_mode disabled: no recovery chain exists at all) as well
    // as `failing`. `off` is arguably the worse of the two precisely because it looks calm: zero
    // failures forever, because nothing is even being attempted.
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
    // IS THE ORACLE KEEPER ALIVE? (AUDIT-oracle.md's one open flag — the archiver watchdog's
    // chain-side twin.) The TWAP only moves when someone pokes update(), and a silent keeper halt
    // is indistinguishable from low demand right up until bonds start refusing — which is also
    // exactly the F2 attack window. Checked hourly, dormant without a bond chain, latched per
    // episode. RPC failure and bad configuration alarm explicitly: a read failure is itself an
    // inability to prove that the bond feed remains safe.
    const oh = await safe('oracle keeper health', () => bondOracleHealth(pool));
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
    // CHAIN PARITY (red team #9 F1, widened by #10) — every value the chain holds authoritatively
    // against the copy the backend restates: the two splits, the two fee prices, the withdrawal
    // daily cap and the sell tax on both layers. Same hourly cadence and latch as the oracle
    // watchdog; dormant/unreachable never alarm. The immutable half can only fire once per deploy
    // (the contract side cannot move), and that once is the whole point — an immutable typo is
    // permanent, and every other check sums either way because they all descend from the same
    // restated number. The settable half (fees, cap, tax) can drift at any Safe transaction, which
    // is why it is checked hourly rather than at boot.
    const sp = await safe('chain parity', () => chainParity());
    if (sp && sp.state === 'mismatch' && !chainParityAlerted) {
      chainParityAlerted = true;
      const lines = sp.mismatches.map((m) => `${m.what} on-chain ${m.onchain} vs backend ${m.backend}`).join('; ');
      console.error(`🚨 CHAIN PARITY — ${lines}. The chain and the backend disagree about a value the chain holds.`);
      await safe('chain parity alert', () => alertDrift(pool, [{
        name: 'chain parity', mismatches: sp.mismatches,
        note: 'Check the named parameters against the active deployment. Keep API and worker configuration '
          + 'in lockstep with the chain. Bond split bps are immutable; fee prices and sell tax are settable.',
      }], 'split'));
    } else if (sp && sp.state === 'ok' && chainParityAlerted) {
      chainParityAlerted = false;
      console.log('✅ chain parity restored — the chain and the levers agree');
    }
    if (dayOf() !== lastInvariantDay) {
      lastInvariantDay = dayOf();
      // (red-team R15 F1) Prune on TWO horizons. COMPLETED rows (status<>0, holding a stored response)
      // prune at 24h — the replay window. ORPHAN reservations (status=0) prune at a MUCH longer 7-day
      // horizon: a status=0 row is ambiguous between "handler never committed" (safe to reclaim) and
      // "handler COMMITTED value but the onSend store never landed" (a crash, or a swallowed store-UPDATE
      // failure). Reclaiming the LATTER lets a same-key retry re-execute the already-committed action (a
      // double-spend). Keeping status=0 rows for a week means that key keeps 409'ing long past any real
      // client retry, while a genuinely-dead reservation is still eventually reclaimed (never 409s forever).
      await safe('idempotency prune (completed)', () => pool.query("DELETE FROM idempotency WHERE status <> 0 AND created_at < now() - interval '24 hours'"));
      await safe('idempotency prune (orphan reservations)', () => pool.query("DELETE FROM idempotency WHERE status = 0 AND created_at < now() - interval '7 days'"));
      const inv = await safe('§10.4 invariants', () => runLedgerInvariants(pool));
      if (inv) console.log(inv.ok ? '✅ §10.4 ledger invariants hold' : '🚨 §10.4 DRIFT — see alert above');
      // (red-team R6 A) also run the real-VALUE invariants nightly and route drift through the SAME
      // founder alarm — they self-alert nowhere and were only reachable behind mod routes, so a live
      // unbacked withdrawal reserve or over-committed bond tranche would drift SILENTLY until poked.
      const vinv = await safe('vig invariants', () => runVigInvariants(pool));
      if (vinv && !vinv.ok) await safe('vig alert', () => alertDrift(pool, vinv.checks.filter((c) => !c.ok), 'vig'));
      const binv = await safe('bond invariants', () => runBondInvariants(pool));
      if (binv && !binv.ok) await safe('bond alert', () => alertDrift(pool, binv.checks.filter((c) => !c.ok), 'bond'));
      // THE VAULT's wall — `allocated <= held`, in ETH on both sides. It was stated in code from the
      // day the vault was backed with ETH but watched by nobody, which is the same failure mode as a
      // §10.4 drift alarm firing into an unread log: the check exists and the breach still ships.
      const tinv = await safe('treasury invariants', () => runTreasuryInvariants(pool));
      if (tinv && !tinv.ok) await safe('treasury alert', () => alertDrift(pool, tinv.checks.filter((c) => !c.ok), 'treasury'));
      // THE DESK's ETH side (economy v3 step 3). §10.4 reconciles the $OMR the auction handed over;
      // this reconciles the money it took for it, and asserts a comp booked none — same reason as
      // the three above, and the same alarm channel, because a check nobody reads is not a check.
      const dinv = await safe('desk invariants', () => runDeskInvariants(pool));
      if (dinv && !dinv.ok) await safe('desk alert', () => alertDrift(pool, dinv.checks.filter((c) => !c.ok), 'desk'));
      // ── THE CITY LEG — the Bank's profit, distributed to the players who played.
      //
      // The distribution is INERT until protocol profit actually exists: `runCityLeg` SKIPS a window
      // whose pool is empty rather than closing it, so nothing fires until the Bank is deployed and
      // earning — and, more importantly, a tick landing at 00:05 before the day's buy cannot spend
      // that day's only chance (`UNIQUE (start_day, end_day)`) on an empty pot. Idempotent on the
      // window, so a second tick over the same day is a no-op rather than a second payout.
      //
      // Then RULE 1 — `Σ distributed ≤ Σ bought`. The design calls this "an identity the nightly
      // runner can assert" rather than a policy, and this is the runner. On the same alarm channel
      // as its four siblings, because the one thing every one of them has taught is that a check
      // reaching an unread log is worse than no check: it manufactures confidence.
      await safe('city leg', () => runCityLeg(pool));
      const kinv = await safe('bank invariants', () => runBankInvariants(pool));
      if (kinv && !kinv.ok) await safe('bank alert', () => alertDrift(pool, kinv.checks.filter((c) => !c.ok), 'bank'));
      // BLUE-TEAM M7: THE REDEMPTION WINDOW's backing proof (paid ≤ funded — "redistribution, not
      // inflation"). It was reachable only via GET /v1/mod/exchange — the pre-R6-A state the vig/bond
      // checks were pulled OUT of. The exchange_pool cash buffer is OUTSIDE §10.4's counted buckets, so
      // this is the ONLY automated check that the window can't mint cash — now on the same nightly alarm.
      const einv = await safe('exchange invariants', () => runExchangeInvariants(pool));
      if (einv && !einv.ok) await safe('exchange alert', () => alertDrift(pool, einv.checks.filter((c) => !c.ok), 'exchange'));
      // THE MONEY ROUTER — the cross-source layer over every real-value inflow (source membership,
      // the fee/store mirrors, the trade-fee declaration, the dev-fund identity). The five runners
      // above each prove their OWN system; this proves the MAP is complete and nothing is routed
      // outside it — same alarm channel, same reason as all of them.
      const rinv = await safe('router invariants', () => runRouterInvariants(pool));
      if (rinv && !rinv.ok) await safe('router alert', () => alertDrift(pool, rinv.checks.filter((c) => !c.ok), 'router'));
      // THE FAMILY BUYBACK (src/community.js) — the treasury→family split's real-value runner:
      // spend ≤ community revenue per currency, the pool credit backed by a real purchase, comps
      // buying nothing. Same alarm channel as every sibling — a check nobody reads is the recorded
      // failure mode this block exists to prevent.
      const finv = await safe('family buyback invariants', () => runFamilyBuybackInvariants(pool));
      if (finv && !finv.ok) await safe('family buyback alert', () => alertDrift(pool, finv.checks.filter((c) => !c.ok), 'familybuyback'));
      // THE TWO DEX BOTS (src/dexbot.js) — the POL root cap, the orphan-fill freshness check, the
      // comps-book-nothing rule, and the swaps↔buybacks reconciliation. Same alarm channel.
      const xinv = await safe('dex bot invariants', () => runDexBotInvariants(pool));
      if (xinv && !xinv.ok) await safe('dex bot alert', () => alertDrift(pool, xinv.checks.filter((c) => !c.ok), 'dexbot'));
      if (vinv && binv) console.log((vinv.ok && binv.ok) ? '✅ vig + bond (real-value) invariants hold' : '🚨 VIG/BOND DRIFT — see alert above');
    }
  };
  // (red-team R14 F3) setInterval does NOT wait for an async callback — if a tick runs long
  // (a big season rollover, a slow DB), the next interval fires while it's still going, so two
  // ticks run concurrently in-process (a self-inflicted double-worker: double buyback, racing
  // sweeps). Guard with an in-flight flag so a slow tick just skips the next fire, not overlaps it.
  let ticking = false;
  const guardedTick = async () => {
    if (ticking) { console.warn('worker: previous tick still running — skipping this interval'); return; }
    ticking = true;
    // A HUNG tick is the one failure this process cannot report on its own: safe() catches throws,
    // never hangs, and every alarm in the game lives on this tick — so when it stops, the thing that
    // would tell you has stopped too. The watchdog is the only voice left. It is unref'd so it can
    // never itself be what keeps a dead worker alive.
    const started = Date.now();
    // THREE WARNINGS, THEN WE RESTART OURSELVES. The ordering below keeps the SCHEDULE alive through a
    // hang, and that is ALL it does: the hourly interval fires, the in-flight guard skips it, and the
    // worker does nothing forever — louder, but still dark. Production supplied the other half on
    // 2026-08-29: `/health` reported `stale: true` for 14.6 hours with nobody polling it, which is this
    // codebase's own alarm-into-nothing shape. A log line is not a remedy when the only reader is asleep.
    //
    // Exiting is safe because it is already the TESTED posture, not a new bet: every job is its own
    // transaction, every sweep is idempotent, and tools/chaos.js SIGKILLs this process mid-sweep
    // precisely to prove the resumed run pays exactly once. A dying connection rolls its transaction
    // back. So the cost of a wrong restart is repeated idempotent work; the cost of not restarting is
    // every timed settlement and every alarm in the game, indefinitely.
    //
    // The bound is three warning periods (30 min), and the sizing is not a guess: NOTHING BOUNDED CAN
    // REACH IT. The pool sets statement_timeout 15s, lock_timeout 8s and idle_in_transaction 30s
    // (src/db.js), and every outbound fetch on this tick carries AbortSignal.timeout(10s) — so no
    // query, no lock wait and no HTTP call can hang half an hour. The largest tick ever MEASURED is
    // the season rollover at ~2 minutes for 50,000 players (tools/workercost.js), and it is many small
    // bounded transactions rather than one long one. A 30-minute tick is therefore not a slow tick; it
    // is an await that will never settle, which is the one shape with no other remedy. Three periods
    // rather than one so an operator reading logs sees the stuck job NAMED three times first.
    const HANG_WARN_MS = 10 * 60 * 1000;
    const HANG_EXIT_WARNINGS = 3;
    let hangWarnings = 0;
    const watchdog = setInterval(() => {
      hangWarnings++;
      console.error(`🚨 worker: this tick has been running ${Math.round((Date.now() - started) / 60000)}m`
        + (currentJob ? `, stuck in '${currentJob}'` : '')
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
  // ORDER IS LOAD-BEARING (measured in production 2026-08-29, 14h dark): registering the hourly
  // schedule AFTER `await guardedTick()` means a first tick that never returns leaves NO SCHEDULE AT
  // ALL — not a skipped tick, no interval object, ever — and the process stays alive on the pending
  // await, so the platform sees a healthy process and never restarts it. The only outward sign is a
  // heartbeat frozen at boot+8s. Registered FIRST, the same hang instead announces itself hourly
  // through the in-flight guard's own warning above. The health clock hoists for the same reason.
  setInterval(guardedTick, 3600 * 1000);

  // Owner-consented game operations have their own bounded clock, independent
  // of network/RPC work on the hourly tick. Register before its first invocation.
  let companyTicking = false;
  const guardedCompanyTick = async () => {
    if (companyTicking || (process.env.DEPOT_PILOT || 'off') !== 'on') return;
    companyTicking = true;
    try {
      const hasCompanyWork = await safe('company operations peek', async () => (await pool.query(
        `SELECT 1 FROM company_operators WHERE enabled
         UNION ALL SELECT 1 FROM management_team_autonomy_grants WHERE enabled = true AND consumed = false
         UNION ALL SELECT 1 FROM strategy_laboratories WHERE state = 'active' AND allow_autonomous = true
         UNION ALL SELECT 1 FROM territory_economics_profiles WHERE state = 'active' AND enabled = true
         UNION ALL SELECT 1 FROM company_workflows WHERE status = 'active'
         UNION ALL SELECT 1 FROM service_subscriptions WHERE state = 'active'
         UNION ALL SELECT 1 FROM company_bank_portfolios WHERE enabled = true
         UNION ALL SELECT 1 FROM buyer_cooperatives WHERE status = 'funding'
         UNION ALL SELECT 1 FROM company_opportunity_subscriptions WHERE enabled
         UNION ALL SELECT 1 FROM business_season_entries WHERE final_result IS NULL
         LIMIT 1`,
      )).rowCount > 0);
      if (hasCompanyWork === false) return;
      await safe('company operators', () => runCompanyOperators(pool, 20));
      await safe('management teams', () => runManagementTeams(pool, 20));
      await safe('strategy laboratories', () => runStrategyLaboratories(pool, 20));
      await safe('territory economics', () => runTerritoryEconomics(pool, 20));
      await safe('company workflows', () => runCompanyWorkflows(pool, 20));
      await safe('service subscriptions', () => runServiceSubscriptions(pool, 20));
      await safe('company bank portfolios', () => runCompanyBankPortfolios(pool, 20));
      await safe('buyer cooperative funding expiry', () => expireBuyerCooperativeFunding(pool, 20));
      await safe('company opportunities', () => runCompanyOpportunities(pool, 25));
      await safe('business seasons', () => runBusinessSeasons(pool, 25));
    }
    finally { companyTicking = false; }
  };
  setInterval(guardedCompanyTick, 30000);
  let houseAgentTicking = false;
  const guardedHouseAgentsTick = async () => {
    if (houseAgentTicking || (process.env.POPULATION_OFF || 'off') === 'on') return;
    houseAgentTicking = true;
    try {
      const ha = await safe('house agents', () => runHouseAgents(pool));
      if (ha && ha.acted > 0)
        console.log(`🤖 house agents: ${Object.entries(ha.actions).map(([k, v]) => `${v} ${k}`).join(', ')}`);
    } finally { houseAgentTicking = false; }
  };
  setInterval(guardedHouseAgentsTick, 90000);
  let npcConvoyTicking = false;
  const guardedNpcConvoyTick = async () => {
    if (npcConvoyTicking) return;
    npcConvoyTicking = true;
    try {
      await safe('npc convoy despawn', () => despawnArrivedNpc(pool));
      await safe('npc convoy spawn', () => spawnNpcConvoys(pool));
    } finally { npcConvoyTicking = false; }
  };
  setInterval(guardedNpcConvoyTick, 15 * 60 * 1000);
  startEthRewardsWorker(pool);
  void guardedCompanyTick();

  // A bounded economic window runs independently of the hourly settlements and daily full sweep.
  // Register first, so a failed initial sample cannot prevent later observations. The monitor owns
  // durable episode suppression; this guard keeps slow database/webhook work from overlapping here.
  let economyTicking = false;
  const guardedEconomyTick = async () => {
    if (economyTicking) return;
    economyTicking = true;
    try {
      const summary = await safe('economy monitor', () => runEconomyMonitor(pool, { alert: alertDrift }));
      if (summary) console.log('[economy monitor]', JSON.stringify(summary));
    } catch (error) {
      console.error('worker: economy monitor failed', error);
    } finally { economyTicking = false; }
  };
  setInterval(guardedEconomyTick, 5 * 60 * 1000);
  void guardedEconomyTick();

  // H1 operational health is its own fixed five-minute clock. JavaScript time chooses only when to
  // wake; sweepRwaHealth derives every authoritative slot/timestamp from PostgreSQL. Recomputing the
  // next wall boundary after each run avoids completion-relative drift, and the local guard prevents
  // one slow fetch/apply from overlapping itself. The database locks remain the cross-replica guard.
  const healthPeriodMs = 5 * 60 * 1000;
  let healthTicking = false;
  const guardedHealthTick = async () => {
    if (healthTicking) return;
    healthTicking = true;
    try { await safe('RWA health', () => sweepRwaHealth(pool)); }
    finally { healthTicking = false; }
  };
  const scheduleHealthBoundary = () => {
    const delay = healthPeriodMs - (Date.now() % healthPeriodMs);
    setTimeout(async () => {
      await guardedHealthTick();
      scheduleHealthBoundary();
    }, delay);
  };
  scheduleHealthBoundary();

  // ── THE SEASON CLOCK ────────────────────────────────────────────────────────────────────────
  // The rollover is the one job whose cost grows with the playerbase, and it used to sit INLINE on
  // the main tick, so once every 28 days it made every job below it that late — including the
  // drift monitor, whose whole purpose is to be heard on the night something is wrong. It runs on
  // its own hourly clock now, so a long rollover delays only itself.
  //
  // Isolated with safe(), like every other job in this file. It does cost the one thing a job on a
  // CONCURRENT clock costs: safe() writes the shared `currentJob` the hang watchdog names, so a
  // rollover can clobber the name of whatever the main tick is doing, or clear it mid-flight. That
  // is a narrow window mis-naming a job in a WARNING LINE and never behaviour, and the health clock
  // above already carries it — so the precedent is followed rather than a second isolation shape
  // invented for one job, which is how two of them come to disagree about what isolation means.
  //
  // Plain setInterval rather than a wall-boundary chain: the season boundary derives from dayOf(),
  // never from when we wake, so drift buys nothing. And no watchdog of its own — the main tick has
  // one because a hang THERE is a system-wide outage; a hang here blocks only itself, the in-flight
  // guard skips its own later fires, and the job is resumable by construction (one transaction per
  // character, each re-checking `season < current` under FOR UPDATE), so a restart loses nothing.
  const seasonPeriodMs = 3600 * 1000;
  let seasonTicking = false;
  const guardedSeasonTick = async () => {
    if (seasonTicking) return;
    seasonTicking = true;
    try {
      const s = await safe('season rollover', () => runSeasonRollover(pool));
      if (s?.converted > 0) console.log(`📅 season ${s.season}: converted ${s.converted} characters`);
      if (s?.reckoning) console.log(`🏆 season ${s.reckoning.season} closed — ${s.reckoning.champion || 'nobody'} took the city` +
        (s.reckoning.family ? `, ${s.reckoning.family} held ${s.reckoning.districts} district(s)` : ''));
    } finally {
      seasonTicking = false;
    }
  };
  setInterval(guardedSeasonTick, seasonPeriodMs);

  // The season clock fires at boot too — not awaited, so a slow rollover can never hold up the
  // first main tick, and a fresh deploy does not sit on a due season for up to an hour.
  void guardedSeasonTick();

  // THE FIRST TICK IS FIRED HERE, NOT AWAITED, and both halves of that are deliberate. HERE, because
  // all three schedules it could starve (the hourly interval, the health clock, the season clock) are
  // already registered and nothing that can hang sits above it — makeViemSource() below awaits an
  // RPC. NOT AWAITED, because
  // awaiting it is what let a hung tick swallow every registration after it. The in-flight guard makes
  // it safe against the hourly fire. The explicit catch keeps the old crash-and-restart semantics: a
  // first tick that THROWS ends the process, so the platform brings it back.
  void guardedTick().catch((e) => {
    console.error('🚨 worker: the first tick threw — exiting so the platform restarts us', e);
    process.exit(1);
  });

  // Register independently of the legacy single-RPC watcher. Its startup chain check and
  // unrelated log backfills cannot suppress the pinned liquidity RPC fallback or its alarms.
  // A pending cycle skips only its own next fire; signed work resumes from the shared journal.
  if (process.env.LIQUIDITY_AUTOMATION_ENABLED === 'on') {
    let liquidityTicking = false;
    const guardedLiquidityTick = async () => {
      if (liquidityTicking) return;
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
    setInterval(guardedLiquidityTick, 30000);
    void guardedLiquidityTick();
  }

  // §11 chain-event sync (audit F2/F3): POLL getLogs over a persisted block cursor, staying
  // CHAIN_CONFIRMATIONS behind head — so worker downtime backfills (no lost fee credits) and a
  // shallow reorg is never acted on (no premature reserve free). Idempotent, so overlapping
  // reprocessing on restart is harmless. Dormant (source=null) without CHAIN_RPC_URL. Seed
  // CHAIN_START_BLOCK to the contracts' deploy block so the first run doesn't scan from genesis.
  let source = null, watcherPublicClient = null;
  const automatedWatcher = process.env.LIQUIDITY_AUTOMATION_ENABLED === 'on';
  if (automatedWatcher) {
    try {
      // Only this worker's existing read-only event sources share the approved fallback.
      // Invalid pins close those sources; the independent liquidity clock reports the issue.
      watcherPublicClient = makeLiquidityKeeperClients(liquidityKeeperConfig(), { signing: false }).publicClient;
      source = await makeViemSource({ publicClient: watcherPublicClient });
    } catch (error) {
      console.error('CHAIN SYNC DISABLED — liquidity RPC configuration invalid', error.keeperCode || 'liquidity_configuration_unavailable');
    }
  } else source = await makeViemSource();
  if (source) {
    // deploy hardening (audit): a wrong-but-nonzero CHAIN_ID would sign every voucher under the wrong
    // EIP-712 domain. AUDIT-full-system-v2 B-L8: a mismatch DISABLES the chain sync (fail-closed — never
    // sync under the wrong domain) but must NOT crash the worker, or a poison chain config takes down the
    // nightly §10.4 drift monitor + buyback + sweeps with it. Wrap it; on mismatch, skip chain sync only.
    let chainOk = true;
    try { if (!automatedWatcher) await assertChainId(); }
    catch (e) { chainOk = false; console.error('🚨 CHAIN SYNC DISABLED — ', e.message); }
    if (chainOk) {
      const startBlock = process.env.CHAIN_START_BLOCK ? Number(process.env.CHAIN_START_BLOCK) : undefined;
      let lastDexBotRun = 0;                     // the DEX bots' cadence gate (pacing — the root caps are the safety)
      const syncTick = async () => {
        try {
          // Re-probe before every automated watcher pass, before any log can be consumed.
          // A temporary endpoint failure retries next poll instead of disabling inflow sync
          // for the process lifetime; a wrong chain never reaches a watcher.
          if (automatedWatcher) await assertChainId({ publicClient: watcherPublicClient });
          if (process.env.OMERTA_FEES_ADDRESS) {
            const f = await safe('fee sync', () => syncFeeEvents(pool, source, { startBlock }));
            if (f?.processed) console.log(`💰 fee sync: credited ${f.processed} payment(s) (blocks ${f.from}–${f.to})`);
            // THE ON-CHAIN STORE (PackagePaid → recordStorePurchase): the paywall leg finally
            // delivers — same contract, its own cursor. A retired/unknown sku HOLDS the cursor by
            // design (real money for a package we no longer sell → a human looks).
            const sp = await safe('store sync', () => syncStorePaidEvents(pool, source, { startBlock }));
            if (sp?.processed) console.log(`🛒 store sync: recorded ${sp.processed} package payment(s) (blocks ${sp.from}–${sp.to})`);
          }
          if (process.env.VOUCHER_CLAIM_ADDRESS) {
            const c = await safe('claimed sync', () => syncClaimedEvents(pool, source, { startBlock }));
            if (c?.processed) console.log(`👁  claimed sync: freed ${c.processed} voucher(s) (blocks ${c.from}–${c.to})`);
          }
          // THE BANK (Alchemist): HarvestFeeTaken → recordHarvestFee. Dormant unless ALCHEMIST_ADDRESS
          // is set. Booked in the market's underlying — see recordHarvestFee for why not in ETH.
          if (process.env.ALCHEMIST_ADDRESS) {
            const hv = await safe('bank harvest sync', () => syncHarvestFees(pool, source, { startBlock }));
            if (hv?.processed) console.log(`🏛  bank sync: booked ${hv.processed} harvest fee(s) to the treasury (blocks ${hv.from}–${hv.to})`);
          }
          // THE RESERVE BOND (OmertaBond): Bonded → recordBond (POL + the Vig buyback basis). Dormant
          // unless OMERTA_BOND_ADDRESS is set; the on-chain event is authoritative + idempotent on nonce.
          if (process.env.OMERTA_BOND_ADDRESS) {
            const b = await safe('bond sync', () => syncBondEvents(pool, source, { startBlock }));
            if (b?.processed) console.log(`🏦 bond sync: booked ${b.processed} bond(s) → reserve/POL/Vig (blocks ${b.from}–${b.to})`);
          }
          // THE v4 ORACLE KEEPER — permissionless update(), driven from the oracle's own baseline
          // rather than swap-event timing. The hook has already retained the full tick path, so this
          // poll closes one complete window and the durable journal makes process/deploy overlap send
          // the same signed transaction, never two independently-priced attempts.
          if (v4OracleKeeperReady()) {
            const ok = await safe('v4 oracle keeper', () => runV4OracleKeeper(pool));
            if (ok?.action === 'confirmed')
              console.log(`🔭 v4 oracle keeper: update confirmed (${ok.txHash}); state ${ok.health?.state}`);
            else if (['failed', 'reverted'].includes(ok?.action))
              console.error(`🔭 v4 oracle keeper: ${ok.action} — ${ok.health?.note || 'update did not confirm'}`);
          }
          // NFT RE-IMPORT (Option A): GearVault Redeemed → re-create the burned car/boat in-game.
          // Dormant unless GEARVAULT_ADDRESS is set; idempotent on the log ref; applies now or waits.
          if (process.env.GEARVAULT_ADDRESS) {
            const rd = await safe('gear re-import sync', () => syncRedeemedEvents(pool, source, { startBlock }));
            if (rd?.processed) console.log(`🔁 re-import sync: processed ${rd.processed} Redeemed event(s) (blocks ${rd.from}–${rd.to})`);
          }
          // STREET DEEDS (StreetDeed): Extracted → free the extractor (deed genuinely on-chain);
          // Redeemed → re-import the burned deed. Dormant unless STREET_DEED_ADDRESS is set.
          if (process.env.STREET_DEED_ADDRESS) {
            const de = await safe('deed extracted sync', () => syncDeedExtractedEvents(pool, source, { startBlock }));
            if (de?.processed) console.log(`🏙️  deed sync: ${de.processed} street(s) extracted on-chain (blocks ${de.from}–${de.to})`);
            const dr = await safe('deed redeemed sync', () => syncDeedRedeemedEvents(pool, source, { startBlock }));
            const dt = await safe('deed transfer sync', () => syncDeedTransferEvents(pool, source, { startBlock }));
            if (dt?.processed) log(`deed transfers: ${dt.processed} ownership move(s) recorded`);
            if (dr?.processed) console.log(`🏙️  deed sync: ${dr.processed} street(s) burned back to the city (blocks ${dr.from}–${dr.to})`);
          }
          // STOCK DELIVERY (StockVault Delivered → confirm a staged delivery into a deed's TBA, flip
          // the allocation). Brokers §3.4. Dormant unless STOCK_VAULT_ADDRESS is set.
          if (process.env.STOCK_VAULT_ADDRESS) {
            const sd = await safe('stock delivered sync', () => syncStockDeliveredEvents(pool, source, { startBlock }));
            if (sd?.processed) console.log(`📈 stock delivery: confirmed ${sd.processed} delivery(ies) into deed TBAs (blocks ${sd.from}–${sd.to})`);
            // THE DELIVERY KEEPER — the tx sender the rail was missing: stage + claim + send
            // StockVault.deliver for every planned allocation; the Delivered sync above confirms on a
            // later tick. Needs the keeper key too (STOCK_KEEPER_PK) — sync-only deploys stay read-only.
            if (deliveryKeeperReady()) {
              const dk = await safe('stock delivery keeper', () => runStockDeliveryKeeper(pool));
              if (dk?.sent?.length) console.log(`📦 delivery keeper: sent ${dk.sent.length} StockVault.deliver tx(s)`);
              for (const s of dk?.skipped || []) if (s.why === 'no_token_address' || s.why === 'send_failed')
                console.error(`📦 delivery keeper: skipped ${s.ticker || s.deliveryId} — ${s.why}${s.error ? ` (${s.error})` : ''}`);
            }
          }
          // THE DYNASTY TOKEN REGISTRY (DynastyNFT Minted + Transfer → the portrait freeze). Dormant
          // unless DYNASTY_NFT_ADDRESS is set.
          if (process.env.DYNASTY_NFT_ADDRESS) {
            const dm = await safe('dynasty mint sync', () => syncDynastyMintEvents(pool, source, { startBlock }));
            if (dm?.processed) console.log(`👤 dynasty sync: ${dm.processed} identity mint(s) recorded (blocks ${dm.from}–${dm.to})`);
            const dtx = await safe('dynasty transfer sync', () => syncDynastyTransferEvents(pool, source, { startBlock }));
            if (dtx?.processed) console.log(`👤 dynasty sync: ${dtx.processed} transfer(s) — portraits freeze at first sale (blocks ${dtx.from}–${dtx.to})`);
          }
          // THE TWO DEX BOTS (src/dexbot.js) — real-money keepers on their own cadence (the Vig's
          // 12h buyback beat, not the 30s poll). Both dormant unless their env is set; every skip
          // is named inside the module. `lastDexBotRun` is IN-MEMORY, so it paces THIS process and
          // nothing else — safety across a deploy overlap is the advisory lock each keeper takes
          // inside the module (red-team R31 F1). This comment used to claim the root caps covered
          // it; they bound the BOOKING, never the send, which is the irreversible half.
          if (Date.now() - lastDexBotRun >= Number(process.env.DEX_BOT_EVERY_MS || 12 * 3600 * 1000)) {
            lastDexBotRun = Date.now();
            // THE LP LEAGUE (src/bonds.js) — accrue depth-time off the PositionManager reader
            // installed at boot above. Dormant without the pool config; status-only, so a missed
            // tick just delays a score, never money.
            const lp = await safe('lp depth sync', () => syncLpDepth(pool));
            if (lp?.touched) console.log(`💧 lp league: depth-time accrued for ${lp.touched} wallet(s)`);
            if (dexBuybackReady()) {
              // (red-team R31 F2) safe()-wrapped like the lp sync above it: the two bots are
              // independent real-money keepers, and one throwing must not stop the other. It used
              // to — a fill the price wall refused to book took the POL pairing down with it on
              // every tick, so bond-delivered ETH silently stopped reaching the pool.
              const bb = await safe('dex buyback', () => runDexBuyback(pool));
              if (bb?.swap) console.log(`💱 dex buyback: swapped ${bb.swap.ethSpent} ETH → ${bb.swap.omrReceived} OMR @ ${bb.swap.priceOmrPerEth}`);
              for (const s of bb?.skipped || []) if (s.why !== 'no_revenue')
                console.error(`💱 dex buyback: skipped — ${s.why}${s.error ? ` (${s.error})` : ''}`);
              // a fill the accounting REFUSED (the price wall) stays unbooked and alarms nightly —
              // it must also be loud here, or the first anyone hears of it is the invariant.
              for (const f of bb?.bookFailed || [])
                console.error(`💱 dex buyback: fill ${f.ref} (${f.ethSpent} ETH) could NOT be booked — ${f.why}`);
              for (const b of bb?.booked || []) if (b.bookedShort)
                console.error(`💱 dex buyback: fill ${b.ref} booked SHORT — the revenue moved under it`);
            }
            if (polPairingReady()) {
              const pp = await safe('pol pairing', () => runPolPairing(pool));
              if (pp?.paired) console.log(`💧 pol pairing: paired ${pp.paired.ethPaired} ETH + ${pp.paired.omrPaired} OMR into the pool (${pp.paired.remaining} ETH left to pair)`);
              for (const s of pp?.skipped || []) if (s.why !== 'no_budget')
                console.error(`💧 pol pairing: skipped — ${s.why}${s.error ? ` (${s.error})` : ''}`);
            }
          }
        } catch (e) { console.error('chain sync error', automatedWatcher ? e.keeperCode || 'chain_rpc_unavailable' : e.message); }
      };
      // (red-team R14 F3) same re-entrancy guard as the hourly tick — a slow getLogs sweep (a big
      // backfill after downtime) must not overlap the next 30s poll and double-process a block range.
      let syncing = false;
      const guardedSync = async () => {
        if (syncing) return;
        syncing = true;
        try { await syncTick(); } finally { syncing = false; }
      };
      // same ordering rule as the hourly tick above: register the poll FIRST, so a first sweep that
      // hangs (a big backfill against a slow RPC) costs one sweep rather than the whole schedule.
      setInterval(guardedSync, Number(process.env.CHAIN_POLL_MS || 30000));
      console.log(`⛓  chain sync polling every ${Number(process.env.CHAIN_POLL_MS || 30000) / 1000}s, ${DEFAULT_CONFIRMATIONS} confirmations behind head`);
      await guardedSync();
    }
  }

}
