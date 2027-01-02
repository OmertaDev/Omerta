import type { DbPool, DomainValue } from './types.ts';
// ── THE TOKEN-HEALTH BOARD — five KPIs, each with the threshold that would make you act ──────────
import { DESK, DESK_RECYCLE_REASON, recyclesToDesk } from './rules.ts';

// ── SIGNIFICANCE FLOORS — the sample below which a rate is one player's behaviour, not the city's.
const MIN_ACTIVE = 10;
const MIN_FLOAT = 1000;

const round6 = (n: DomainValue) => Math.round(n * 1e6) / 1e6;
const round2 = (n: DomainValue) => Math.round(n * 100) / 100;
const num = (v: DomainValue) => Number(v || 0);
const pct = (n: DomainValue) => Math.round(n * 1000) / 10;

const kpi = (key: DomainValue, label: DomainValue, value: DomainValue, unit: DomainValue, state: DomainValue, reads: DomainValue, threshold: DomainValue, why: DomainValue) =>
  ({ key, label, value, unit, state, reads, threshold, why });

export async function tokenHealth(pool: DbPool, { days = 7, now = Date.now() }: DomainValue = {}) {
  const windowDays = Math.max(1, Math.min(90, Number(days) || 7));
  const since = new Date(now - windowDays * 24 * 3600 * 1000);
  const one = async (sql: DomainValue, args: DomainValue = []) => num((await pool.query(sql, args)).rows[0]?.s);

  // ── THE FLOAT (aligned with canonical OMR buckets in src/invariants.ts) ───────────────────────
  const liquid = await one('SELECT COALESCE(SUM(omr),0) s FROM account_persistent');
  const staked = await one('SELECT COALESCE(SUM(staked),0) s FROM account_persistent');
  const unbonding = await one('SELECT COALESCE(SUM(unbonding),0) s FROM account_persistent');
  const gangReserves = await one('SELECT COALESCE(SUM(omr_reserve),0) s FROM gangs');
  const loanCollateral = await one("SELECT COALESCE(SUM(collateral_omr),0) s FROM loans WHERE status='active'")
    + await one("SELECT COALESCE(SUM(collateral_omr),0) s FROM collateral_loan_requests WHERE status='open'");
  const auctionEscrow = await one("SELECT COALESCE(SUM(current_bid),0) s FROM auctions WHERE status='live'")
    + await one("SELECT COALESCE(SUM(current_bid),0) s FROM auction_consignments WHERE status='live'");
  const escrowed = round6(loanCollateral + auctionEscrow);
  const committed = round6(staked + unbonding);
  const playerFloat = round6(liquid + committed + gangReserves + escrowed);

  const shelf = await one('SELECT COALESCE(SUM(balance),0) s FROM desk_inventory');
  const familyPot = await one('SELECT COALESCE(SUM(balance),0) s FROM family_yield_pool');
  const eventFund = await one('SELECT COALESCE(SUM(fund),0) s FROM street_tax');
  const devFund = await one('SELECT COALESCE(SUM(omr),0) s FROM dev_fund');
  const stakePool = await one('SELECT COALESCE(SUM(balance),0) s FROM stake_pool');
  const ammPool = await one('SELECT COALESCE(SUM(omr_reserve),0) s FROM amm_pool');
  const rwaDividendPool = await one('SELECT COALESCE(SUM(pool),0) s FROM rwa_dividend_pool');
  const rwaFamilyDividendPool = await one('SELECT COALESCE(SUM(pool),0) s FROM rwa_family_dividend_pool');
  const vigPrizePool = await one('SELECT COALESCE(SUM(balance),0) s FROM vig_prize_pool');
  const bankCityPool = await one('SELECT COALESCE(SUM(balance),0) s FROM bank_city_pool');
  const systemPools = round6(
    shelf + familyPot + eventFund + devFund + stakePool + ammPool
    + rwaDividendPool + rwaFamilyDividendPool + vigPrizePool + bankCityPool,
  );

  // ── SINK VOLUME ───────────────────────────────────────────────────────────────────────────────
  const recycled = await one(
    "SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE currency='omr' AND reason=$1 AND at > $2",
    [DESK_RECYCLE_REASON, since]);
  const notRecycled = DESK.NOT_RECYCLED || ['withdraw:omr'];
  let withdrawn = 0;
  for (const r of notRecycled) {
    if (r === 'withdraw:omr') {
      // R4-H5-011: Count real on-chain extraction volume from signed/claimed OMR vouchers only
      // (excluding queued, cancelled, and expired/reclaimed vouchers). Also include any legacy or
      // synthetic unlinked withdraw:omr debits (counterparty IS NULL) that have no corresponding
      // voucher row in the window.
      const voucherWithdrawn = await one(
        "SELECT COALESCE(SUM(amount),0) s FROM vouchers WHERE kind='omr' AND (status='signed' OR claimed_onchain) AND created_at > $1",
        [since]);
      const rawUnlinked = await one(
        "SELECT COALESCE(SUM(-amount),0) s FROM transactions WHERE currency='omr' AND reason='withdraw:omr' AND amount < 0 AND counterparty IS NULL AND at > $1",
        [since]);
      let legacyUnlinked = 0;
      if (rawUnlinked > 0) {
        const unlinkedVouchers = await one(
          `SELECT COALESCE(SUM(v.amount),0) s FROM vouchers v
            WHERE v.kind='omr' AND v.created_at > $1
              AND NOT EXISTS (
                SELECT 1 FROM transactions t
                 WHERE t.currency='omr' AND t.reason='withdraw:omr' AND t.amount < 0 AND t.counterparty = v.id
              )`,
          [since]);
        legacyUnlinked = Math.max(0, round6(rawUnlinked - unlinkedVouchers));
      }
      withdrawn = round6(withdrawn + voucherWithdrawn + legacyUnlinked);
    } else {
      withdrawn = round6(withdrawn + await one(
        "SELECT COALESCE(SUM(-amount),0) s FROM transactions WHERE currency='omr' AND reason=$1 AND amount < 0 AND at > $2",
        [r, since]));
    }
  }
  const sinkVolume = round6(recycled + withdrawn);

  // ── WHO IS SPENDING — the agent-vs-human composition (the review's angle 5) ────────────────────
  const byReason = (await pool.query(
    `SELECT t.reason, ap.agent_flag, COALESCE(SUM(-t.amount),0) s
       FROM transactions t JOIN account_persistent ap ON ap.account_id = t.account_id
      WHERE t.currency='omr' AND t.amount < 0 AND t.at > $1
      GROUP BY t.reason, ap.agent_flag`, [since])).rows;
  const cohort = { human: 0, agent: 0 };
  const reasons = new Map<DomainValue, DomainValue>();
  for (const r of byReason) {
    if (!recyclesToDesk(r.reason)) continue;          // sinks only — a transfer out is not spend
    const who = r.agent_flag ? 'agent' : 'human';
    cohort[who] = round6(cohort[who] + num(r.s));
    const e = reasons.get(r.reason) || { reason: r.reason, human: 0, agent: 0 };
    e[who] = round6(e[who] + num(r.s));
    reasons.set(r.reason, e);
  }
  const topSinks = [...reasons.values()]
    .sort((a: DomainValue, b: DomainValue) => (b.human + b.agent) - (a.human + a.agent)).slice(0, 12);

  // ── ACTIVE PLAYERS ────────────────────────────────────────────────────────────────────────────
  const activeHumans = await one(
    `SELECT COUNT(*) s FROM characters c JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.alive AND NOT c.is_npc AND NOT ap.agent_flag AND c.last_accrued_at > $1`, [since]);
  const activeAgents = await one(
    `SELECT COUNT(*) s FROM characters c JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.alive AND NOT c.is_npc AND ap.agent_flag AND c.last_accrued_at > $1`, [since]);
  const active = activeHumans + activeAgents;

  // ── THE DESK'S CLEARANCE ──────────────────────────────────────────────────────────────────────
  const auctions = (await pool.query(
    "SELECT qty_omr, sold_omr FROM desk_auctions WHERE status='closed' AND closes_at > $1", [since])).rows;
  const offered = round6(auctions.reduce((a: DomainValue, r: DomainValue) => a + num(r.qty_omr), 0));
  const sold = round6(auctions.reduce((a: DomainValue, r: DomainValue) => a + num(r.sold_omr), 0));

  // ── THE WITHDRAWAL QUEUE ──────────────────────────────────────────────────────────────────────
  const { reserveStatus } = await import('./chain.ts');
  const reserve = await reserveStatus(pool);

  // ── THE FIVE ─────────────────────────────────────────────────────────────────────────────────
  const perYear = 365 / windowDays;
  const enoughFloat = playerFloat >= MIN_FLOAT;
  const enoughPlayers = active >= MIN_ACTIVE;
  const thinFloat = `too thin to judge — a ${round6(playerFloat)} $OMR player float (needs ${MIN_FLOAT})`;
  const thinHeads = `too thin to judge — ${active} active player(s) (needs ${MIN_ACTIVE})`;
  const velocity = enoughFloat ? round2(sinkVolume * perYear / playerFloat) : null;
  const perPlayerDay = enoughPlayers ? round2(sinkVolume / active / windowDays) : null;
  const clearance = offered > 0 ? sold / offered : null;
  const committedShare = enoughFloat ? committed / playerFloat : null;

  const kpis = [
    kpi('velocity', 'return velocity', velocity, 'turns/year',
      velocity === null ? 'dormant' : velocity < 2 ? 'act' : velocity < 4 ? 'watch' : 'ok',
      (enoughFloat ? null : thinFloat) || `${round6(sinkVolume)} $OMR of sinks over ${windowDays}d against a ${round6(playerFloat)} $OMR player float`,
      'watch under 4 turns/year · act under 2',
      'Revenue is sink volume x price, so this IS the revenue engine expressed per token held. Low '
      + 'velocity means the float is idle: the shelf starves, the auction has nothing to sell, and the '
      + 'business is thin however many tokens exist. Read it beside the float split — idle-because-'
      + 'committed and idle-because-disengaged are different problems with different fixes.'),

    kpi('sinkPerPlayer', 'sink volume per active player', perPlayerDay, '$OMR/player/day',
      perPlayerDay === null ? 'dormant' : perPlayerDay < 0.5 ? 'act' : perPlayerDay < 2 ? 'watch' : 'ok',
      enoughPlayers ? `${round6(sinkVolume)} $OMR over ${windowDays}d across ${active} active (${activeHumans} human, ${activeAgents} agent)` : thinHeads,
      'watch under 2 $OMR/player/day · act under 0.5',
      'What multiplies by headcount into revenue. This is the number to multiply out before believing '
      + 'any revenue target: target ÷ this = the DAU required. If it is low while velocity is fine, '
      + 'the economy is running on a few whales rather than a population.'),

    kpi('clearance', 'desk clearance rate', clearance === null ? null : pct(clearance), '%',
      clearance === null ? 'dormant' : clearance < 0.25 ? 'act' : clearance < 0.6 ? 'watch' : 'ok',
      offered > 0 ? `${round6(sold)} of ${round6(offered)} $OMR offered cleared over ${windowDays}d`
                  : 'no auction has closed in the window (pre-market, or the anchor is unavailable)',
      'watch under 60% cleared · act under 25%',
      'The desk collects every sink and sells it back for ETH; if it does not clear, recycled supply '
      + 'is not converting to revenue and the shelf grows without bound. A low rate means either the '
      + 'reserve (the band) sits above what the market will pay, or there is no demand at any price — '
      + 'the shelf balance beside it tells you which.'),

    kpi('committedShare', 'float committed (staked + unbonding)',
      committedShare === null ? null : pct(committedShare), '% of player float',
      committedShare === null ? 'dormant' : committedShare > 0.8 ? 'watch' : committedShare < 0.15 ? 'watch' : 'ok',
      enoughFloat ? `${round6(committed)} committed of ${round6(playerFloat)} held (${round6(liquid)} liquid, ${round6(gangReserves)} in family reserves)` : thinFloat,
      'watch above 80% (holding wins, the shelf starves) or below 15% (nothing is at stake)',
      'THE CONTRADICTION MADE VISIBLE: the made ladder, the loot tiers and the family yield pay '
      + 'players to lock $OMR, while the revenue model needs them to spend it. Neither extreme is '
      + 'healthy. If holding runs away the dial is OMR_LOOT_COMMITTED (raise it and a staked hoard '
      + 'stops being a shelter) or the ladder rung heights; if nothing is committed, the ladder is '
      + 'not worth climbing at current prices.'),

    kpi('queue', 'withdrawal queue vs reserve', round6(reserve.queuedOmr),
      '$OMR queued, unsigned',
      reserve.fundedOmr <= 0 && reserve.queuedOmr <= 0 ? 'dormant'
        : reserve.queuedOmr > reserve.fundedOmr ? 'act' : reserve.queuedOmr > 0 ? 'watch' : 'ok',
      `${round6(reserve.queuedOmr)} queued · ${round6(reserve.committedOutstanding)} committed of ${round6(reserve.fundedOmr)} funded`
        + (reserve.reserveRatio !== null ? ` · backing ${round2(reserve.reserveRatio)}x` : ''),
      'watch on any standing queue · act when queued exceeds the whole funded reserve',
      'The full-reserve rail turns a demand shock into a QUEUE rather than insolvency, which makes '
      + 'the queue the shock gauge. A standing queue is extraction demand outrunning what the Vig and '
      + 'community buybacks fund — the answer is funding cadence, never signing past the reserve.'),
  ];

  const worst = kpis.some((k: DomainValue) => k.state === 'act') ? 'act'
    : kpis.some((k: DomainValue) => k.state === 'watch') ? 'watch'
    : kpis.every((k: DomainValue) => k.state === 'dormant') ? 'dormant' : 'ok';

  return {
    window: { days: windowDays, since: since.toISOString() },
    verdict: worst,
    kpis,
    float: {
      player: { liquid: round6(liquid), staked: round6(staked), unbonding: round6(unbonding),
        gangReserves: round6(gangReserves), escrowed, total: playerFloat },
      system: { shelf: round6(shelf), familyPot: round6(familyPot), eventFund: round6(eventFund),
        devFund: round6(devFund), stakePool: round6(stakePool), ammPool: round6(ammPool),
        rwaDividendPool: round6(rwaDividendPool), rwaFamilyDividendPool: round6(rwaFamilyDividendPool),
        vigPrizePool: round6(vigPrizePool), bankCityPool: round6(bankCityPool), total: systemPools },
    },
    sinks: { windowVolume: sinkVolume, recycled: round6(recycled), withdrawn: round6(withdrawn),
      byCohort: cohort, topSinks },
    players: { active, humans: activeHumans, agents: activeAgents },
    desk: { offered, sold, shelf: round6(shelf) },
    reserve,
  };
}
