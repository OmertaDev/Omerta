import type { DbPool, DomainValue, Queryable } from './types.ts';
// LIVE-OPS overview + activity aggregation for the mod dashboard (public/admin.html). Pure read

import { POPULATION, MINT_TRANCHES, mintTierOf } from './rules.ts';
import { seededToday } from './population.ts';
import { archiverHealth } from './dbhealth.ts';
import { socialProviders } from './verify.ts';
import { socialRewardsLive } from './growth.ts';
import { cspViolationSummary, observabilityStatus } from './observability.ts';

const num = (v: DomainValue) => Number(v || 0);
const safeParse = (p: DomainValue) => { try { return typeof p === 'string' ? JSON.parse(p) : (p || {}); } catch { return {}; } };

export async function opsOverview(pool: DbPool) {
  const row = async (q: DomainValue, p: DomainValue = []) => (await pool.query(q, p)).rows[0] || {};
  const rows = async (q: DomainValue, p: DomainValue = []) => (await pool.query(q, p)).rows;

  const [
    acctAgg,
    charAgg,
    apAgg,
    gangAgg,
    popState,
    resSeedToday,
    amm,
    tax,
    stake,
    den,
    deskRow,
    devFundRow,
    famYieldRow,
    rwaDivRow,
    rwaFamDivRow,
    loanCollatRow,
    loanReqCollatRow,
    aucBidRow,
    consignBidRow,
    topPlayers,
    topGangs,
    backups,
  ] = await Promise.all([
    row(
      `SELECT COUNT(*) FILTER (WHERE auth_provider <> 'npc') AS accounts,
              COUNT(*) FILTER (WHERE status = 'banned') AS banned
         FROM accounts`,
    ),
    row(
      `SELECT COUNT(*) FILTER (WHERE NOT is_npc) AS total,
              COUNT(*) FILTER (WHERE alive AND NOT is_npc) AS alive,
              COUNT(*) FILTER (WHERE NOT alive AND NOT is_npc) AS dead,
              COUNT(*) FILTER (WHERE alive AND NOT is_npc AND last_accrued_at > now() - interval '24 hours') AS active24h,
              COUNT(*) FILTER (WHERE alive AND is_npc) AS residents,
              COUNT(*) FILTER (WHERE alive AND NOT is_npc AND jail_until > now()) AS jailed,
              COUNT(*) FILTER (WHERE alive AND NOT is_npc AND indicted_at IS NOT NULL) AS indicted,
              COALESCE(SUM(cash + bank), 0) AS char_wealth
         FROM characters`,
    ),
    row(
      `SELECT COUNT(*) FILTER (WHERE agent_flag) AS agents,
              COUNT(*) FILTER (WHERE minted AND NOT drop_free_mint) AS paid_minted,
              COALESCE(SUM(omr + staked + unbonding), 0) AS omr_held,
              COALESCE(SUM(staked), 0) AS omr_staked
         FROM account_persistent`,
    ),
    row(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(treasury), 0) AS treasury,
              COALESCE(SUM(omr_reserve), 0) AS omr_reserve
         FROM gangs`,
    ),
    row('SELECT retired n FROM population_state WHERE id=1'),
    seededToday(pool),
    row('SELECT cash_reserve, omr_reserve FROM amm_pool WHERE id=1'),
    row('SELECT pool, fund, last_buyback FROM street_tax WHERE id=1'),
    row('SELECT balance, lifetime_funded, lifetime_paid FROM stake_pool WHERE id=1'),
    row('SELECT total, profit, distributed FROM den_volume WHERE id=1'),
    row('SELECT COALESCE(SUM(balance),0) n FROM desk_inventory'),
    row('SELECT COALESCE(SUM(omr),0) n FROM dev_fund'),
    row('SELECT COALESCE(SUM(balance),0) n FROM family_yield_pool'),
    row('SELECT COALESCE(SUM(pool),0) n FROM rwa_dividend_pool'),
    row('SELECT COALESCE(SUM(pool),0) n FROM rwa_family_dividend_pool'),
    row("SELECT COALESCE(SUM(collateral_omr),0) n FROM loans WHERE status='active'"),
    row("SELECT COALESCE(SUM(collateral_omr),0) n FROM collateral_loan_requests WHERE status='open'"),
    row("SELECT COALESCE(SUM(current_bid),0) n FROM auctions WHERE status='live'"),
    row("SELECT COALESCE(SUM(current_bid),0) n FROM auction_consignments WHERE status='live'"),
    rows('SELECT name, respect, cash, bank FROM characters WHERE alive ORDER BY respect DESC LIMIT 8'),
    rows('SELECT name, tag, treasury, wars_won FROM gangs ORDER BY treasury DESC LIMIT 8'),
    archiverHealth(pool),
  ]);

  const players = {
    accounts: num(acctAgg.accounts),
    banned: num(acctAgg.banned),
    total: num(charAgg.total),
    alive: num(charAgg.alive),
    dead: num(charAgg.dead),
    active24h: num(charAgg.active24h),
    agents: num(apAgg.agents),
    residents: num(charAgg.residents),
    residentTurnoverToday: num(popState.n),
    residentTurnoverCap: POPULATION.TURNOVER.PER_DAY,
    residentSeedToday: resSeedToday,
    jailed: num(charAgg.jailed),
    indicted: num(charAgg.indicted),
  };

  const ammPrice = num(amm.omr_reserve) > 0 ? num(amm.cash_reserve) / num(amm.omr_reserve) : 0;
  const omrSupply = num(apAgg.omr_held)
    + num(amm.omr_reserve) + num(tax.fund)
    + num(gangAgg.omr_reserve)
    + num(stake.balance)
    + num(deskRow.n)
    + num(devFundRow.n)
    + num(famYieldRow.n)
    + num(rwaDivRow.n)
    + num(rwaFamDivRow.n)
    + num(loanCollatRow.n)
    + num(loanReqCollatRow.n)
    + num(aucBidRow.n)
    + num(consignBidRow.n);

  const minted = num(apAgg.paid_minted);
  const t = mintTierOf(minted);
  const liveEth = Number(process.env.MINT_FEE_ETH || 0.01);

  return {
    at: null, // stamped by the client on receipt (Date.now() is unavailable server-side in some paths)
    backups,
    social: { ...socialProviders(), rewardsLive: socialRewardsLive() },
    alerting: { webhook: !!process.env.INVARIANT_WEBHOOK_URL },
    mintTier: {
      minted, tier: t.tier, of: MINT_TRANCHES.length, through: t.flat ? null : t.through,
      priceEth: t.eth, priceOmr: null, flat: t.flat, liveEth, liveOmr: null,
      offSchedule: Math.abs(liveEth - t.eth) > 1e-9,
    },
    players,
    economy: {
      ammPrice: Math.round(ammPrice * 100) / 100,
      ammCash: Math.floor(num(amm.cash_reserve)), ammOmr: Math.round(num(amm.omr_reserve) * 100) / 100,
      taxPool: Math.floor(num(tax.pool)), eventFund: Math.round(num(tax.fund) * 100) / 100, lastBuyback: tax.last_buyback || null,
      stakePool: Math.round(num(stake.balance) * 1000) / 1000, stakeFunded: Math.round(num(stake.lifetime_funded) * 1000) / 1000, stakePaid: Math.round(num(stake.lifetime_paid) * 1000) / 1000,
      den: { total: Math.floor(num(den.total)), profit: Math.floor(num(den.profit)), distributed: Math.floor(num(den.distributed)) },
      gangCount: num(gangAgg.cnt),
      gangTreasury: num(gangAgg.treasury),
      charWealth: num(charAgg.char_wealth),
      omrSupply: Math.round(omrSupply * 1000) / 1000,
      omrStaked: Math.round(num(apAgg.omr_staked) * 1000) / 1000,
    },
    top: {
      players: topPlayers.map((p: DomainValue) => ({ name: p.name, respect: num(p.respect), netWorth: Math.floor(num(p.cash) + num(p.bank)) })),
      gangs: topGangs.map((g: DomainValue) => ({ name: g.name, tag: g.tag, treasury: Math.floor(num(g.treasury)), warsWon: num(g.wars_won) })),
    },
  };
}

export async function opsActivity(pool: DbPool, limit = 50) {
  const n = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
  const rows = (await pool.query("SELECT event, props, at FROM telemetry WHERE event <> 'website_count' ORDER BY at DESC LIMIT $1", [n])).rows;
  return { events: rows.map((r: DomainValue) => ({ event: r.event, at: r.at, props: safeParse(r.props) })) };
}

export function integrationsStatus() {
  const has = (k: DomainValue) => !!(process.env[k] && String(process.env[k]).trim());
  const baseUrl = process.env.PUBLIC_URL || process.env.SOCIAL_GAME_URL;
  return { integrations: [
    { id: 'push', name: 'Web Push', kind: 'retention',
      live: has('VAPID_PUBLIC_KEY') && has('VAPID_PRIVATE_KEY'),
      why: 'Wakes returning players — for a lazy-accrual game where things happen to you while you\'re gone, this is the single highest-ROI retention primitive.',
      needs: ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT (optional, mailto:)'],
      steps: 'Run `npm run vapid` ONCE, then set the SAME VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY on BOTH the API (serves the public key, stores subscriptions) and the WORKER (signs and sends) — render.yaml keeps them in the shared env group for exactly that reason. Keep the private one secret; redeploy. The 🔔 then appears in-client.',
      caveat: 'Reads env presence on THIS process (the API). A worker missing the pair, or holding a different one, still reads LIVE — set it in the shared env group, never per-service.' },
    { id: 'x_oauth', name: 'X one-click sign-in', kind: 'funnel',
      live: has('X_CLIENT_ID') && !!baseUrl,
      why: 'One-tap signup removes the friction at the top of the funnel — without it, X users must paste a token (developers only), which nobody does.',
      needs: ['X_CLIENT_ID', 'X_CLIENT_SECRET', 'PUBLIC_URL'],
      steps: 'Register an X app, set X_CLIENT_ID/X_CLIENT_SECRET + PUBLIC_URL, and register the callback URL PUBLIC_URL + /v1/auth/x/callback on the X app.' },
    { id: 'city_wire', name: 'Discord city wire', kind: 'funnel',
      live: has('CITY_WIRE_WEBHOOK_URL'),
      why: 'Posts city drama (kills, wars, monuments) to your community Discord — the genre audience shares beef, so every server war becomes free organic reach.',
      needs: ['CITY_WIRE_WEBHOOK_URL'],
      steps: 'Create a Discord CHANNEL webhook (a PUBLIC community channel, distinct from the private INVARIANT_WEBHOOK_URL ops alarm), set CITY_WIRE_WEBHOOK_URL on the API.' },
    { id: 'x_social_verify', name: 'X post verification (Overdrives & Spread the Word)', kind: 'funnel',
      live: socialRewardsLive(),
      why: 'Verifies player X posts so Growth-Tweet Overdrives (debut/buzz/brag) and Spread-the-Word rewards pay out under SOCIAL_VERIFY_MODE=live.',
      needs: ['X_BEARER_TOKEN', 'X_TARGET_USER_ID (optional follow check)', 'SOCIAL_VERIFY_MODE=live'],
      steps: 'Set X_BEARER_TOKEN (and optionally X_TARGET_USER_ID) in the shared env group alongside SOCIAL_VERIFY_MODE=live.' },
    { id: 'email_digest', name: 'Lapsed-player email digest (The Dispatch)', kind: 'retention',
      live: has('EMAIL_API_KEY') && has('LEGAL_POSTAL_ADDRESS'),
      why: 'Sends opt-in 36-hour lapsed players a personalized "while you were gone" city digest to recover D1/D2 churn.',
      needs: ['EMAIL_API_KEY', 'LEGAL_POSTAL_ADDRESS', 'EMAIL_FROM (optional)'],
      steps: 'Set EMAIL_API_KEY (Resend/Postmark compatible) and LEGAL_POSTAL_ADDRESS on BOTH API and worker via the shared env group.' },
    { id: 'ops_webhook', name: 'Invariant & ops alarm webhook', kind: 'ops',
      live: has('INVARIANT_WEBHOOK_URL'),
      why: 'Pages your private ops Slack/Discord channel immediately on §10.4 ledger drift, stale worker heartbeat, or WAL archiver failures.',
      needs: ['INVARIANT_WEBHOOK_URL'],
      steps: 'Set INVARIANT_WEBHOOK_URL to a PRIVATE ops Slack/Discord webhook in the shared env group.' },
    { id: 'wallet_connect', name: 'WalletConnect (mobile chain)', kind: 'chain',
      live: has('WALLETCONNECT_PROJECT_ID'),
      why: 'Mobile wallet linking for on-chain $OMR extraction (mainnet-gated — lower priority until the chain is live).',
      needs: ['WALLETCONNECT_PROJECT_ID'],
      steps: 'Grab a free public project id from dashboard.reown.com, set WALLETCONNECT_PROJECT_ID (public/client-embedded by design).' },
    { id: 'error_telemetry', name: 'Sentry / Ops 5xx error reporting', kind: 'ops',
      live: has('SENTRY_DSN') || has('OPS_ERROR_WEBHOOK_URL'),
      why: 'Captures unhandled API 5xx exceptions and worker job crashes with request IDs and redacted headers.',
      needs: ['SENTRY_DSN (optional)', 'OPS_ERROR_WEBHOOK_URL (optional)'],
      steps: 'Set SENTRY_DSN and/or OPS_ERROR_WEBHOOK_URL in the shared omerta-secrets group.' },
  ], capacity: capacityPosture(), observability: observabilityStatus(), csp: cspViolationSummary() };
}

// ── CAPACITY POSTURE — the one deploy setting that fails as an OUTAGE rather than as a slowdown ──
export function capacityPosture() {
  const declared = Number(process.env.PG_POOL_MAX || 0) || null;
  const pool = declared || 20;                  // the src/db.js default, restated (ops must not import db)
  return {
    poolMax: pool,
    declared: !!declared,                       // false ⇒ running the default because nobody said otherwise
    aboveCliff: pool >= 30,
    note: declared
      ? null
      : 'PG_POOL_MAX is not set, so this is the built-in default of 20 — measured at 30 req/s with '
        + 'nine 503s under 30 concurrent players. Declare it in render.yaml (40) and redeploy.',
  };
}

// ── THE COACH CENSUS — where the coach has every ACTIVE player standing, live ────────────────────
export async function opsCoach(pool: DbPool) {
  const { loadOwned, view } = await import('./game.ts');
  const { BOOK } = await import('./rules.ts');
  const chars = (await pool.query(
    `SELECT * FROM characters
      WHERE alive AND NOT is_npc AND last_accrued_at > now() - interval '7 days'
      ORDER BY last_accrued_at DESC LIMIT 200`)).rows;
  const acctIds = [...new Set(chars.map((c: DomainValue) => c.account_id).filter(Boolean))];
  const acctMap = new Map<string, DomainValue>(acctIds.length
    ? (await pool.query(
        `SELECT * FROM account_persistent WHERE account_id IN (${acctIds.map((_, i) => `$${i + 1}`).join(',')})`,
        acctIds)).rows.map((row: DomainValue) => [String(row.account_id), row])
    : []);
  const COACH_CONCURRENCY = 4;
  const coachSlots = new Array<DomainValue>(chars.length);
  let nextCoachIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(COACH_CONCURRENCY, chars.length) }, async () => {
      while (nextCoachIdx < chars.length) {
        const idx = nextCoachIdx++;
        const ch = chars[idx];
        try {
          const acct = acctMap.get(String(ch.account_id)) || {};
          const owned = await loadOwned(pool, ch);
          const v = view(ch, acct, owned);
          coachSlots[idx] = { ok: true, name: ch.name, coach: v.coach, book: v.book };
        } catch {
          coachSlots[idx] = { ok: false };
        }
      }
    }),
  );
  const rungs = new Map<DomainValue, DomainValue>();
  const chapterCounts = (BOOK.CHAPTERS || []).map((c: DomainValue) => ({
    id: c.id, name: c.name, current: 0, reached: 0,
  }));
  let surveyed = 0, silent = 0, withMission = 0;
  for (const slot of coachSlots) {
    if (!slot || !slot.ok) continue;
    surveyed++;
    const bk = slot.book;
    if (bk?.mission) withMission++;
    const chIdx = Number(bk?.chapter?.idx ?? 0);
    if (chIdx >= 0 && chIdx < chapterCounts.length) {
      chapterCounts[chIdx].current++;
      for (let i = 0; i <= chIdx; i++) chapterCounts[i].reached++;
    }
    const coach = slot.coach;
    if (!coach) { silent++; continue; }
    let r = rungs.get(coach.label);
    if (!r) { r = { label: coach.label, tab: coach.tab, count: 0, players: [] }; rungs.set(coach.label, r); }
    r.count++;
    if (r.players.length < 5) r.players.push(slot.name);
  }
  const [bleedRow, sleepRow, crownRow, asyncHeistRow, famFavorRow] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status='rescued') AS rescued,
         COUNT(*) FILTER (WHERE status='dead') AS died,
         COUNT(*) FILTER (WHERE status='bleeding' AND expires_at > now()) AS active
         FROM bleed_outs
        WHERE started_at > now() - interval '7 days'`,
    ).then((r: DomainValue) => r.rows[0] || {}).catch(() => ({})),
    pool.query(
      `SELECT COUNT(*) AS n FROM telemetry WHERE event='sleep_window' AND at > now() - interval '7 days'`,
    ).then((r: DomainValue) => r.rows[0] || {}).catch(() => ({})),
    pool.query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(-amount), 0) AS burned
         FROM transactions WHERE reason='dynasty:crown' AND currency='cash'`,
    ).then((r: DomainValue) => r.rows[0] || {}).catch(() => ({})),
    pool.query(
      `SELECT COUNT(*) AS n FROM crew_heists
        WHERE created_at > now() - interval '7 days' AND COALESCE(async_window, FALSE)`,
    ).then((r: DomainValue) => r.rows[0] || {}).catch(() => ({})),
    pool.query(
      `SELECT COUNT(*) AS n FROM family_favors ff JOIN favors f ON f.id = ff.favor_id
        WHERE f.posted_at > now() - interval '7 days'`,
    ).then((r: DomainValue) => r.rows[0] || {}).catch(() => ({})),
  ]);
  const rescued = Number(bleedRow.rescued || 0);
  const died = Number(bleedRow.died || 0);
  const resolved = rescued + died;
  return {
    surveyed, silent, activeWindowDays: 7,
    rungs: [...rungs.values()].sort((a: DomainValue, b: DomainValue) => b.count - a.count || String(a.label).localeCompare(String(b.label))),
    book: {
      withMission,
      pctWithMission: surveyed ? Math.round((100 * withMission) / surveyed) : 0,
      chapters: chapterCounts,
    },
    kpis: {
      bleedOuts: {
        rescued,
        died,
        active: Number(bleedRow.active || 0),
        rescueRatePct: resolved ? Math.round((100 * rescued) / resolved) : 0,
      },
      sleepWindows7d: Number(sleepRow.n || 0),
      asyncHeists7d: Number(asyncHeistRow.n || 0),
      familyFavors7d: Number(famFavorRow.n || 0),
      dynastyCrowns: {
        count: Number(crownRow.n || 0),
        cashBurned: Number(crownRow.burned || 0),
      },
    },
  };
}
