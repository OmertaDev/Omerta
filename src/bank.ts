import type { DbPool, DomainRow, DomainValue, PoolClientLike } from './types.ts';
// THE CITY LEG — protocol profit buys $OMR, and the players who PLAY receive it.
// ── THE TWO RULES, AND WHY EACH IS A CHECK RATHER THAN A POLICY ─────────────────────────────────
// ── LINEAR AND UNCAPPED, WHICH IS NOT A PREFERENCE ─────────────────────────────────────────────
// ── §10.4 ──────────────────────────────────────────────────────────────────────────────────────
import crypto from 'node:crypto';
import { ledger, GameError } from './game.ts';
import { drainQueue, fundReserveInTx } from './chain.ts';
import { ACTIVITY, activityScore, activityQualifies, dayOf } from './rules.ts';

const num = (x: DomainValue) => Number(x || 0);
const round6 = (x: DomainValue) => Math.round(x * 1e6) / 1e6;
function parseStrictFiniteNumber(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : Number.NaN;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return Number.NaN;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}
const MAX_BANK_AMOUNT = 1e15;

export const CITY_EPOCH_DAYS = 1;

async function poolRow(client: PoolClientLike) {
  await client.query('INSERT INTO bank_city_pool (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
  return (await client.query('SELECT * FROM bank_city_pool WHERE id=1 FOR UPDATE')).rows[0];
}

export async function revenueByAsset(client: PoolClientLike) {
  const out: DomainRow = {};
  for (const r of (await client.query(
    "SELECT asset, COALESCE(SUM(amount),0) s FROM bank_revenue WHERE real GROUP BY asset")).rows) {
    out[r.asset] = round6(num(r.s));
  }
  return out;
}
async function spentByAsset(client: PoolClientLike) {
  const out: DomainRow = {};
  for (const r of (await client.query(
    'SELECT asset, COALESCE(SUM(spent),0) s FROM bank_buys WHERE real GROUP BY asset')).rows) {
    out[r.asset] = round6(num(r.s));
  }
  return out;
}

export async function recordBankBuy(pool: DbPool, { ref, asset = 'USDC', spent, omrBought, txHash = null, bootstrap = false }: DomainValue = {}) {
  if (!ref) throw new GameError('ref', 'Every buy needs a reference.');
  const assetNorm = String(asset || 'USDC').trim().toUpperCase() || 'USDC';
  const sp = parseStrictFiniteNumber(spent); const got = parseStrictFiniteNumber(omrBought);
  const spBooked = round6(sp); const gotBooked = round6(got);
  if (!Number.isFinite(sp) || !Number.isFinite(spBooked) || !(spBooked >= 1e-6) || spBooked > MAX_BANK_AMOUNT) {
    throw new GameError('spent', 'Positive amounts only.');
  }
  if (!Number.isFinite(got) || !Number.isFinite(gotBooked) || !(gotBooked >= 1e-6) || gotBooked > MAX_BANK_AMOUNT) {
    throw new GameError('bought', 'Positive amounts only.');
  }
  const real = !!txHash;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pool0 = await poolRow(client);
    if ((await client.query('SELECT 1 FROM bank_buys WHERE ref=$1', [ref])).rows[0]) {
      await client.query('COMMIT');
      return { already: true, ref };
    }
    if (real) {
      const rev = (await revenueByAsset(client))[assetNorm] || 0;
      const already = (await spentByAsset(client))[assetNorm] || 0;
      const nextSpent = round6(already + spBooked);
      if (!Number.isFinite(nextSpent) || nextSpent > rev + 1e-9) {
        await client.query('ROLLBACK');
        throw new GameError('budget', `Only ${round6(Math.max(0, rev - already))} ${assetNorm} of protocol profit has arrived.`);
      }
      const price = round6(gotBooked / spBooked);
      if (!Number.isFinite(price) || !(price > 0)) {
        await client.query('ROLLBACK');
        throw new GameError('price_sanity', 'Buy price is outside safe numeric bounds.');
      }
      const jump = Number(process.env.BANK_MAX_PRICE_JUMP) || 10;
      const lastRow = (await client.query(
        'SELECT spent, omr_bought FROM bank_buys WHERE asset=$1 AND real AND spent > 0 ORDER BY created_at DESC LIMIT 1',
        [assetNorm])).rows[0];
      const ref0 = lastRow ? round6(num(lastRow.omr_bought) / num(lastRow.spent)) : 0;
      if (ref0 > 0 && (price > ref0 * jump || price < ref0 / jump)) {
        await client.query('ROLLBACK');
        throw new GameError('price_sanity',
          `${price} $OMR per ${assetNorm} is more than ${jump}x away from the last real buy (${ref0}).`);
      }
      if (!(ref0 > 0) && !bootstrap) {
        await client.query('ROLLBACK');
        throw new GameError('price_unanchored',
          `No prior real buy in ${assetNorm} to check ${price} $OMR per ${assetNorm} against — pass bootstrap:true to seed the reference deliberately.`);
      }
    }
    const booked = real ? gotBooked : 0;
    const spentStored = real ? spBooked : 0;
    const p = pool0; // already locked above — re-reading would drop the row lock's whole point
    const nextBalance = round6(num(p.balance) + booked);
    const nextBought = round6(num(p.bought_total) + booked);
    if (!Number.isFinite(nextBalance) || !Number.isFinite(nextBought) || nextBalance > MAX_BANK_AMOUNT || nextBought > MAX_BANK_AMOUNT) {
      await client.query('ROLLBACK');
      throw new GameError('bought', 'City pool balance exceeds safe numeric bounds.');
    }
    const ins = await client.query(
      'INSERT INTO bank_buys (ref, asset, spent, omr_bought, tx_hash, real) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (ref) DO NOTHING RETURNING ref',
      [ref, assetNorm, spentStored, booked, txHash, real]);
    if (!ins.rowCount) {
      await client.query('COMMIT');
      return { already: true, ref };
    }
    await client.query(
      'UPDATE bank_city_pool SET balance = $1, bought_total = $2 WHERE id=1',
      [nextBalance, nextBought]);
    await client.query('COMMIT');
    return { ref, asset: assetNorm, spent: spentStored, omrBought: booked, real };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

async function gainsByAccount(client: PoolClientLike, startDay: DomainValue, endDay: DomainValue) {
  const rows = (await client.query(
    'SELECT account_id, tag, SUM(n) AS n FROM activity_log WHERE day >= $1 AND day <= $2 GROUP BY account_id, tag',
    [startDay, endDay])).rows;
  const by = new Map<DomainValue, DomainValue>();
  for (const r of rows) {
    if (!by.has(r.account_id)) by.set(r.account_id, {});
    by.get(r.account_id)[r.tag] = Number(r.n);
  }
  return by;
}

const CITY_LOCK_CLASS = 0x424b;  // 'BK' — distinct from the wage epoch's, the population's, NW and ND
export async function runCityLeg(pool: DbPool, opts: DomainValue = {}) {
  let lockConn: DomainValue = null, acquisitionKnown = false, acquired = false;
  try {
    if (process.env.DATABASE_URL) {
      lockConn = await pool.connect();
      acquired = (await lockConn.query('SELECT pg_try_advisory_lock($1,$2) AS ok', [CITY_LOCK_CLASS, 0])).rows[0].ok;
      acquisitionKnown = true;
      if (!acquired) return { skipped: 'locked' };
    }
    return await runCityLegInner(pool, opts);
  } finally {
    if (lockConn) {
      let discard = !acquisitionKnown;
      if (acquired) {
        try { await lockConn.query('SELECT pg_advisory_unlock($1,$2)', [CITY_LOCK_CLASS, 0]); }
        catch { discard = true; }
      }
      lockConn.release(discard || undefined);
    }
  }
}

async function runCityLegInner(pool: DbPool, { endDay = dayOf() - 1, days = CITY_EPOCH_DAYS }: DomainValue = {}) {
  if (!Number.isSafeInteger(endDay) || endDay >= dayOf()) {
    throw new GameError('unclosed_day', 'Wait until the UTC day closes before settling the City Leg epoch.');
  }
  const startDay = endDay - (days - 1);
  const client = await pool.connect();
  let funded = 0;
  try {
    await client.query('BEGIN');
    const existing = (await client.query(
      'SELECT id, paid_omr FROM bank_epochs WHERE start_day=$1 AND end_day=$2', [startDay, endDay])).rows[0];
    if (existing) {
      await client.query('COMMIT');
      return { epochId: existing.id, already: true, paid: round6(num(existing.paid_omr)) };
    }

    const p = await poolRow(client);
    const poolOmr = round6(num(p.balance));

    if (!(poolOmr > 0)) {
      await client.query('COMMIT');
      return { startDay, endDay, paid: 0, skipped: 'empty' };
    }

    const acctMeta = new Map<string, { agent: boolean }>((await client.query(
      `SELECT ap.account_id, COALESCE(ap.agent_flag, false) AS agent_flag, COALESCE(ap.npc_flag, false) AS npc_flag,
              COALESCE(a.auth_subject, '') AS auth_subject, COALESCE(a.status, 'active') AS status
         FROM account_persistent ap
         LEFT JOIN accounts a ON a.id = ap.account_id`)).rows
      .filter((r: DomainValue) => !(ACTIVITY.EXCLUDE_AGENTS && r.agent_flag) && !(ACTIVITY.EXCLUDE_NPC && r.npc_flag)
        && !String(r.auth_subject || '').startsWith('house_agent:')
        && String(r.status || 'active') !== 'banned')
      .map((r: DomainValue) => [String(r.account_id), { agent: !!r.agent_flag }]));

    const by = await gainsByAccount(client, startDay, endDay);
    const runners: DomainValue[] = [];
    let humanScore = 0, agentScore = 0;
    for (const [accountId, gains] of by) {
      const meta = acctMeta.get(accountId);
      if (!meta) continue;
      if (!activityQualifies(gains)) continue;
      const score = activityScore(gains);
      if (!(score > 0)) continue;
      runners.push({ accountId, score, effScore: score, agent: meta.agent });
      if (meta.agent) agentScore += score;
      else humanScore += score;
    }
    const humanRunners = runners.filter((r) => !r.agent).length;
    const agentRunners = runners.filter((r) => r.agent).length;
    // Population-proportional AI pool cap: bounded in [20%, 50%] when humans qualify so a lone 24/7 bot
    // cannot capture half the city's epoch against a crowd of human players.
    const AGENT_MAX_SHARE = humanRunners > 0
      ? Math.min(0.50, Math.max(0.20, agentRunners / (humanRunners + agentRunners)))
      : 0.50;
    let totalScore = humanScore + agentScore;
    let distributablePool = poolOmr;
    if (humanScore === 0 && agentScore > 0) {
      // Zero-human epoch: agents remain capped at 50% of the pool; the unspent 50% rolls forward.
      distributablePool = round6(poolOmr * AGENT_MAX_SHARE);
    } else if (humanScore > 0 && agentScore > 0 && agentScore / totalScore > AGENT_MAX_SHARE) {
      const targetAgentTotal = (humanScore * AGENT_MAX_SHARE) / (1 - AGENT_MAX_SHARE);
      const agentScale = targetAgentTotal / agentScore;
      totalScore = 0;
      for (const r of runners) {
        if (r.agent) r.effScore = r.score * agentScale;
        totalScore += r.effScore;
      }
    }
    runners.sort((x: DomainValue, y: DomainValue) => (x.accountId < y.accountId ? -1 : x.accountId > y.accountId ? 1 : 0));

    const epochId = crypto.randomUUID();
    let paid = 0;
    const dustAllowance = round6(runners.length * 1e-6);
    if (totalScore > 0 && distributablePool > 0) {
      for (let i = 0; i < runners.length; i++) {
        const r = runners[i];
        const exactShare = round6(distributablePool * (r.effScore / totalScore));
        const remaining = round6(distributablePool - paid);
        const want = i === runners.length - 1
          ? Math.min(remaining, round6(exactShare + dustAllowance))
          : exactShare;
        const omr = Math.min(want, remaining);
        if (!(omr > 0)) continue;
        const acct = (await client.query(
          'SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [r.accountId])).rows[0];
        if (!acct) continue;                       // vanished between the read and the pay
        await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [r.accountId, omr]);
        await ledger(client, { accountId: r.accountId, currency: 'omr', amount: omr, reason: 'prize:omr' });
        await client.query(
          'INSERT INTO bank_payouts (epoch_id, account_id, score, omr) VALUES ($1,$2,$3,$4)',
          [epochId, r.accountId, r.score, omr]);
        r.omr = omr;
        paid = round6(paid + omr);
      }
    }

    await client.query(
      `INSERT INTO bank_epochs (id, start_day, end_day, pool_omr, total_score, players, paid_omr)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [epochId, startDay, endDay, poolOmr, totalScore, runners.filter((r: DomainValue) => r.omr > 0).length, paid]);
    await client.query(
      'UPDATE bank_city_pool SET balance = $1, paid_total = paid_total + $2 WHERE id=1',
      [round6(num(p.balance) - paid), paid]);
    if (paid > 0) await fundReserveInTx(client, paid);
    await client.query('COMMIT');
    funded = paid;
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }

  if (funded > 0) await drainQueue(pool);
  return { startDay, endDay, paid: funded };
}

function dormantView(extra: DomainValue = {}) {
  return { dormant: true, market: 'Denari', linked: false, wallet: null,
    collateral: null, debt: null, borrowable: null, ltvBps: null,
    payoffDays: null, liquidation: 'none', ...extra };
}

export async function bankPosition(
  pool: DbPool,
  accountId: DomainValue,
  opts: { annualYieldBps?: number | null } = {},
) {
  const addr = process.env.ALCHEMIST_ADDRESS;
  if (!process.env.CHAIN_RPC_URL || !addr) return dormantView();
  const { createPublicClient, http, isAddress, getAddress } = await import('viem');
  if (!isAddress(addr)) return dormantView({ note: 'misconfigured address' });

  const w = accountId ? (await pool.query(
    'SELECT wallet_address FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] : null;
  const wallet = w?.wallet_address;
  if (!wallet || !isAddress(wallet)) return dormantView({ dormant: false });

  const client = createPublicClient({ transport: http(process.env.CHAIN_RPC_URL) });
  if (process.env.CHAIN_ID) {
    try {
      if (Number(process.env.CHAIN_ID) !== Number(await client.getChainId())) {
        return dormantView({ note: 'wrong chain' });
      }
    } catch { return dormantView({ note: 'unreachable' }); }
  }
  const address = getAddress(addr); const user = getAddress(wallet);
  const u256 = (name: string) => ({ type: 'function', name, stateMutability: 'view',
    inputs: [{ name: 'user', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] } as const);
  const nullary = (name: string, out: 'uint16' | 'uint256') => ({ type: 'function', name, stateMutability: 'view', inputs: [], outputs: [{ name: '', type: out }] } as const);
  const abi = [u256('collateralOf'), u256('debtOf'), u256('maxDebtOf'),
    nullary('ltvBps', 'uint16'), nullary('scale', 'uint256'), nullary('harvestFeeBps', 'uint16')];
  try {
    const [collateral, debt, maxDebt, ltvBps, scale, harvestFeeBps] = await Promise.all([
      client.readContract({ address, abi, functionName: 'collateralOf', args: [user] }),
      client.readContract({ address, abi, functionName: 'debtOf', args: [user] }),
      client.readContract({ address, abi, functionName: 'maxDebtOf', args: [user] }),
      client.readContract({ address, abi, functionName: 'ltvBps' }),
      client.readContract({ address, abi, functionName: 'scale' }),
      client.readContract({ address, abi, functionName: 'harvestFeeBps' }).catch(() => 0n),
    ]);
    return positionView({
      wallet: user,
      collateral: collateral as bigint,
      debt: debt as bigint,
      maxDebt: maxDebt as bigint,
      ltvBps: ltvBps as bigint | number,
      scale: scale as bigint,
      annualYieldBps: opts.annualYieldBps ?? null,
      harvestFeeBps: harvestFeeBps as bigint | number,
    });
  } catch { return dormantView({ note: 'unreachable' }); }
}

export function positionView({
  wallet,
  collateral,
  debt,
  maxDebt,
  ltvBps,
  scale,
  annualYieldBps,
  harvestFeeBps,
}: {
  wallet: string;
  collateral: bigint | number | string;
  debt: bigint | number | string;
  maxDebt: bigint | number | string;
  ltvBps: bigint | number | string;
  scale?: bigint | number | string | null;
  annualYieldBps?: number | null;
  harvestFeeBps?: bigint | number | string | null;
}) {
  const n = (x: bigint | number | string) => Number(x) / 1e18;                    // DEBT units — DNR is 18dp, always
  const asset = (x: bigint | number | string) => (scale ? Number(x) * Number(scale) / 1e18 : n(x));
  const collateralVal = asset(collateral);
  const debtVal = n(debt);
  const rawAnnualBps = Number(annualYieldBps ?? 0);
  const feeBps = Math.max(0, Math.min(10000, Number(harvestFeeBps ?? 0) || 0));
  const netAnnualBps = Number.isFinite(rawAnnualBps) && rawAnnualBps > 0
    ? rawAnnualBps * (10000 - feeBps) / 10000
    : 0;
  const payoffDays = debtVal > 0 && collateralVal > 0 && netAnnualBps > 0
    ? Math.max(1, Math.ceil((debtVal * 10000 * 365) / (collateralVal * netAnnualBps)))
    : null;
  return {
    dormant: false, market: 'Denari', linked: true, wallet,
    collateral: collateralVal, debt: debtVal,
    borrowable: Math.max(0, n(maxDebt) - debtVal),
    ltvBps: Number(ltvBps),
    payoffDays,
    liquidation: 'none',
  };
}

export async function bankBoard(pool: DomainValue, accountId: DomainValue) {
  const p = (await pool.query('SELECT * FROM bank_city_pool WHERE id=1')).rows[0] || {};
  const epochs = (await pool.query(
    'SELECT id, start_day, end_day, pool_omr, players, paid_omr FROM bank_epochs ORDER BY end_day DESC LIMIT 10')).rows;
  const mine = accountId ? (await pool.query(
    `SELECT p.epoch_id, p.score, p.omr, e.end_day FROM bank_payouts p
       JOIN bank_epochs e ON e.id = p.epoch_id
      WHERE p.account_id=$1 ORDER BY e.end_day DESC LIMIT 10`, [accountId])).rows : [];

  let today: DomainValue = null;
  if (accountId) {
    const day = dayOf();
    const rows = (await pool.query(
      'SELECT tag, n FROM activity_log WHERE account_id=$1 AND day=$2', [accountId, day])).rows;
    const gains = Object.fromEntries(rows.map((r: DomainValue) => [r.tag, Number(r.n)]));
    today = {
      score: activityScore(gains),
      qualifies: activityQualifies(gains),
      minScore: ACTIVITY.MIN_SCORE,
      minTracks: ACTIVITY.MIN_TRACKS,
    };
  }
  return {
    what: 'Borrowers pay to use the Bank. That profit buys $OMR on the open market, and it goes to '
        + 'the people who play — pro-rata on what you actually did, with no cap and no cut for '
        + 'holding anything.',
    pool: { balance: round6(num(p.balance)), boughtTotal: round6(num(p.bought_total)), paidTotal: round6(num(p.paid_total)) },
    epochs: epochs.map((e: DomainValue) => ({
      id: e.id, endDay: e.end_day, poolOmr: round6(num(e.pool_omr)),
      players: Number(e.players), paidOmr: round6(num(e.paid_omr)),
    })),
    you: { today, payouts: mine.map((m: DomainValue) => ({ endDay: m.end_day, score: round6(num(m.score)), omr: round6(num(m.omr)) })) },
    tags: ACTIVITY.TAGS,
  };
}

export async function runBankInvariants(pool: DbPool) {
  const checks: DomainValue[] = [];
  const push = (name: DomainValue, ok: DomainValue, detail: DomainValue) => checks.push({ name, ok: !!ok, detail });
  const eps = 1e-6;

  const p = (await pool.query('SELECT * FROM bank_city_pool WHERE id=1')).rows[0] || {};
  const balance = round6(num(p.balance));
  const bought = round6(num(p.bought_total));
  const paidTotal = round6(num(p.paid_total));
  const boughtRows = round6(num((await pool.query('SELECT COALESCE(SUM(omr_bought),0) s FROM bank_buys')).rows[0].s));
  const paidRows = round6(num((await pool.query('SELECT COALESCE(SUM(omr),0) s FROM bank_payouts')).rows[0].s));

  push('distributed ≤ bought', paidTotal <= bought + eps, { paidTotal, bought });
  push('city pool balance exact', Math.abs(balance - (bought - paidTotal)) <= eps, { balance, bought, paidTotal });
  push('bought == Σ buys', Math.abs(bought - boughtRows) <= eps, { bought, boughtRows });
  push('paid == Σ payouts', Math.abs(paidTotal - paidRows) <= eps, { paidTotal, paidRows });
  const client = await pool.connect();
  let rev: DomainValue, spent: DomainValue;
  try { rev = await revenueByAsset(client); spent = await spentByAsset(client); }
  finally { client.release(); }
  const over = Object.entries(spent).filter(([a, s]: DomainValue) => s > (rev[a] || 0) + eps).map(([a]: DomainValue) => a);
  push('spend ≤ revenue', over.length === 0, { spent, revenue: rev, over });

  const ok = checks.every((c: DomainValue) => c.ok);
  return { ok, checks, summary: { balance, bought, paidTotal } };
}
