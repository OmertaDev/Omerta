import type { DbPool, DomainValue, Queryable } from './types.ts';
// LIVE-OPS overview + activity aggregation for the mod dashboard (public/admin.html). Pure read

import { POPULATION, MINT_TRANCHES, mintTierOf } from './rules.ts';
import { seededToday } from './population.ts';
import { archiverHealth } from './dbhealth.ts';
import { socialProviders } from './verify.ts';
import { socialRewardsLive } from './growth.ts';

const num = (v: DomainValue) => Number(v || 0);
const safeParse = (p: DomainValue) => { try { return typeof p === 'string' ? JSON.parse(p) : (p || {}); } catch { return {}; } };

export async function opsOverview(pool: DbPool) {
  const one = async (q: DomainValue, p: DomainValue = []) => num((await pool.query(q, p)).rows[0]?.n);
  const row = async (q: DomainValue, p: DomainValue = []) => (await pool.query(q, p)).rows[0] || {};
  const rows = async (q: DomainValue, p: DomainValue = []) => (await pool.query(q, p)).rows;

  const players = {
    accounts: await one('SELECT COUNT(*) n FROM accounts WHERE auth_provider <> $1', ['npc']),
    banned: await one("SELECT COUNT(*) n FROM accounts WHERE status='banned'"),
    total: await one('SELECT COUNT(*) n FROM characters WHERE NOT is_npc'),
    alive: await one('SELECT COUNT(*) n FROM characters WHERE alive AND NOT is_npc'),
    dead: await one('SELECT COUNT(*) n FROM characters WHERE NOT alive AND NOT is_npc'),
    active24h: await one("SELECT COUNT(*) n FROM characters WHERE alive AND NOT is_npc AND last_accrued_at > now() - interval '24 hours'"),
    agents: await one('SELECT COUNT(*) n FROM account_persistent WHERE agent_flag'),
    residents: await one('SELECT COUNT(*) n FROM characters WHERE alive AND is_npc'),
    residentTurnoverToday: await one('SELECT retired n FROM population_state WHERE id=1'),
    residentTurnoverCap: POPULATION.TURNOVER.PER_DAY,
    residentSeedToday: await seededToday(pool),
    jailed: await one('SELECT COUNT(*) n FROM characters WHERE alive AND NOT is_npc AND jail_until > now()'),
    indicted: await one('SELECT COUNT(*) n FROM characters WHERE alive AND NOT is_npc AND indicted_at IS NOT NULL'),
  };

  const amm = await row('SELECT cash_reserve, omr_reserve FROM amm_pool WHERE id=1');
  const tax = await row('SELECT pool, fund, last_buyback FROM street_tax WHERE id=1');
  const stake = await row('SELECT balance, lifetime_funded, lifetime_paid FROM stake_pool WHERE id=1');
  const den = await row('SELECT total, profit, distributed FROM den_volume WHERE id=1');
  const ammPrice = num(amm.omr_reserve) > 0 ? num(amm.cash_reserve) / num(amm.omr_reserve) : 0;

  const omrSupply = await one('SELECT COALESCE(SUM(omr+staked+unbonding),0) n FROM account_persistent')
    + num(amm.omr_reserve) + num(tax.fund)
    + await one('SELECT COALESCE(SUM(omr_reserve),0) n FROM gangs')
    + num(stake.balance)
    + await one("SELECT COALESCE(SUM(current_bid),0) n FROM auctions WHERE status='live'");

  const topPlayers = await rows('SELECT name, respect, cash, bank FROM characters WHERE alive ORDER BY respect DESC LIMIT 8');
  const topGangs = await rows('SELECT name, tag, treasury, wars_won FROM gangs ORDER BY treasury DESC LIMIT 8');

  return {
    at: null, // stamped by the client on receipt (Date.now() is unavailable server-side in some paths)
    backups: await archiverHealth(pool),
    social: { ...socialProviders(), rewardsLive: socialRewardsLive() },
    alerting: { webhook: !!process.env.INVARIANT_WEBHOOK_URL },
    mintTier: await (async () => {
      const minted = await one('SELECT COUNT(*) n FROM account_persistent WHERE minted AND NOT drop_free_mint');
      const t = mintTierOf(minted);
      const liveEth = Number(process.env.MINT_FEE_ETH || 0.01);
      return {
        minted, tier: t.tier, of: MINT_TRANCHES.length, through: t.flat ? null : t.through,
        priceEth: t.eth, priceOmr: null, flat: t.flat, liveEth, liveOmr: null,
        offSchedule: Math.abs(liveEth - t.eth) > 1e-9,
      };
    })(),
    players,
    economy: {
      ammPrice: Math.round(ammPrice * 100) / 100,
      ammCash: Math.floor(num(amm.cash_reserve)), ammOmr: Math.round(num(amm.omr_reserve) * 100) / 100,
      taxPool: Math.floor(num(tax.pool)), eventFund: Math.round(num(tax.fund) * 100) / 100, lastBuyback: tax.last_buyback || null,
      stakePool: Math.round(num(stake.balance) * 1000) / 1000, stakeFunded: Math.round(num(stake.lifetime_funded) * 1000) / 1000, stakePaid: Math.round(num(stake.lifetime_paid) * 1000) / 1000,
      den: { total: Math.floor(num(den.total)), profit: Math.floor(num(den.profit)), distributed: Math.floor(num(den.distributed)) },
      gangCount: await one('SELECT COUNT(*) n FROM gangs'),
      gangTreasury: await one('SELECT COALESCE(SUM(treasury),0) n FROM gangs'),
      charWealth: await one('SELECT COALESCE(SUM(cash+bank),0) n FROM characters'),
      omrSupply: Math.round(omrSupply * 1000) / 1000,
      omrStaked: Math.round(await one('SELECT COALESCE(SUM(staked),0) n FROM account_persistent') * 1000) / 1000,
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
    { id: 'wallet_connect', name: 'WalletConnect (mobile chain)', kind: 'chain',
      live: has('WALLETCONNECT_PROJECT_ID'),
      why: 'Mobile wallet linking for on-chain $OMR extraction (mainnet-gated — lower priority until the chain is live).',
      needs: ['WALLETCONNECT_PROJECT_ID'],
      steps: 'Grab a free public project id from dashboard.reown.com, set WALLETCONNECT_PROJECT_ID (public/client-embedded by design).' },
  ], capacity: capacityPosture() };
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
  const rungs = new Map<DomainValue, DomainValue>();
  let surveyed = 0, silent = 0;
  for (const ch of chars) {
    try {
      const acct = acctMap.get(String(ch.account_id)) || {};
      const owned = await loadOwned(pool, ch);
      const coach = view(ch, acct, owned).coach;
      surveyed++;
      if (!coach) { silent++; continue; }
      let r = rungs.get(coach.label);
      if (!r) { r = { label: coach.label, tab: coach.tab, count: 0, players: [] }; rungs.set(coach.label, r); }
      r.count++;
      if (r.players.length < 5) r.players.push(ch.name);
    } catch { /* one broken row must not blind the census — the worker safe() posture */ }
  }
  return {
    surveyed, silent, activeWindowDays: 7,
    rungs: [...rungs.values()].sort((a: DomainValue, b: DomainValue) => b.count - a.count),
  };
}
