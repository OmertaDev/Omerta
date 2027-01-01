import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// Risk-to-Earn Phase 2 — THE VIG: the real-revenue redistribution engine (off-chain core).
import crypto from 'node:crypto';
import { parseEther } from 'viem';
import { GameError, ledger } from './game.ts';
import { exactDecimalGte, exactDecimalSub } from './vanity.ts';
import { genesisOmrFor, BONDS, SELL_TAX, COMMUNITY, M4, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';
import { drainQueue, fundReserveInTx, onchainParams } from './chain.ts';
import { readPrimaryOracle } from './oracle.ts';

const uid = () => crypto.randomUUID();
const num = (x: DomainValue) => Number(x || 0);
const round6 = (x: DomainValue) => Math.round(x * 1e6) / 1e6;
const MAX_SAFE_BOOK_AMOUNT = 1e15;

// ── config (env-overridable, like chain.js; all founder sim + sign-off levers) ──
export const VIG_BPS = Number(process.env.VIG_BPS || 6000);         // 60% to the Vig (exported: the router derives the waterfall from the LIVE constant)
export const RESERVE_BPS = Number(process.env.VIG_RESERVE_BPS || 5000); // 50% of bought $OMR to the reserve (exported for the router)
// ── THE PLEX BRIDGE — THE MINT IS ETH ONLY, EVERYTHING ELSE IS PAYABLE IN EARNED $OMR ───────────
const MINT_FEE_ETH = Number(process.env.MINT_FEE_ETH || 0.01);
const RESPAWN_FEE_ETH = Number(process.env.RESPAWN_FEE_ETH || 0.10);
const PLEX_PREMIUM_BPS = Number(process.env.PLEX_PREMIUM_BPS || 10000); // 1.0× the ETH-equivalent
export const PLEX_RESPAWN_OMR = Number(process.env.PLEX_RESPAWN_OMR
  || genesisOmrFor(RESPAWN_FEE_ETH, PLEX_PREMIUM_BPS));

export async function plexQuote(db: Queryable, kind: DomainValue) {
  if (kind !== 'respawn') return null;
  const reading = await readPrimaryOracle(db);
  const oracle = !reading.stale && reading.omrPerEth && reading.omrPerEth > 0 ? reading.omrPerEth : null;
  if (!oracle) return { price: PLEX_RESPAWN_OMR, oracle: null };
  const price = Math.max(PLEX_RESPAWN_OMR, round6(RESPAWN_FEE_ETH * oracle * PLEX_PREMIUM_BPS / 10000));
  return { price, oracle, source: reading.source };
}

export async function payPlex(ch: CharacterRecord, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (kind === 'mint') throw new GameError('retired',
    'The mint is ETH only. Pay the fee on-chain, or earn the credit — the mission ladder grants one outright.');
  if (kind !== 'respawn') throw new GameError('bad_kind', "PLEX pays a 'respawn'.");
  if (jailed(ch)) throw new GameError('jailed', 'No buying revives from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No buying revives from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const quote = await plexQuote(client, kind);
  if (!quote) throw new GameError('no_price', 'PLEX quote is unavailable.');
  const { price } = quote; // market-linked: fee-ETH × latest buyback price × premium
  if (!exactDecimalGte(h.acct.omr, price)) throw new GameError('omr', `That costs ${price} $OMR at the current rate — earn it, or pay the ETH fee.`);
  h.acct.omr = exactDecimalSub(h.acct.omr, price);
  await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: -price, reason: `plex:${kind}` });
  h.acct.respawn_tokens = Number(h.acct.respawn_tokens || 0) + 1;
  await h.track(client, ch.account_id, 'plex', { kind, omr: price });
  return { ok: true, kind, omrSpent: price,
    mintCredits: Number(h.acct.mint_credits || 0), respawnTokens: Number(h.acct.respawn_tokens || 0) };
}

// ── revenue ingestion (called inside recordFeePayment's txn; idempotent on source+ref) ──
export async function recordVigRevenue(client: PoolClientLike, { source, ref, kind, amountWei, bps }: DomainValue) {
  if (source === 'fee' && kind === 'mint') return { recorded: false };
  let grossEth = 0;
  try { grossEth = Number(BigInt(amountWei ?? '0')) / 1e18; } catch { grossEth = 0; }
  if (!(grossEth > 0)) return { recorded: false };
  const vigEth = round6(grossEth * (bps ?? VIG_BPS) / 10000);
  const seen = (await client.query('SELECT 1 FROM vig_revenue WHERE source=$1 AND ref=$2', [source, String(ref)])).rows[0];
  if (seen) return { recorded: false, duplicate: true };
  await client.query(
    'INSERT INTO vig_revenue (source, ref, kind, gross_eth, vig_eth) VALUES ($1,$2,$3,$4,$5)',
    [source, String(ref), kind || null, round6(grossEth), vigEth]);
  return { recorded: true, vigEth };
}

const sumEth = async (pool: DomainValue, table: DomainValue, col: DomainValue, where = '') =>
  Number((await pool.query(`SELECT COALESCE(SUM(${col}),0) s FROM ${table} ${where}`)).rows[0].s);

// ── the buyback (the bot's accounting half) ──
export async function runVigBuyback(pool: DbPool, { priceOmrPerEth, maxEth, txHash, markSwapRef = null }: DomainValue = {}) {
  if (typeof priceOmrPerEth === 'boolean') throw new GameError('price', 'A buyback needs a positive $OMR/ETH price.');
  const price = Number(priceOmrPerEth);
  const normTxHash = txHash ? String(txHash).trim() : null;
  const real = !!normTxHash;
  if (!(Number.isFinite(price) && price > 0 && price <= MAX_SAFE_BOOK_AMOUNT)) {
    throw new GameError('price', 'A buyback needs a positive finite $OMR/ETH price within safe bounds.');
  }
  let maxEthCap: number | null = null;
  if (maxEth != null) {
    if (typeof maxEth === 'boolean') throw new GameError('max_eth', 'maxEth must be a positive finite number.');
    maxEthCap = Number(maxEth);
    const roundedCap = round6(maxEthCap);
    if (!Number.isFinite(maxEthCap) || !Number.isFinite(roundedCap) || !(roundedCap > 0) || roundedCap > MAX_SAFE_BOOK_AMOUNT) {
      throw new GameError('max_eth', 'maxEth must be a positive finite number within safe bounds.');
    }
    maxEthCap = roundedCap;
  }
  const client = await pool.connect();
  let spentBooked = 0, boughtBooked = 0, reserveBooked = 0, prizeBooked = 0;
  try {
    await client.query('BEGIN');
    await client.query('SELECT balance FROM vig_prize_pool WHERE id=1 FOR UPDATE');
    if (normTxHash) {
      const dup = (await client.query(
        'SELECT eth_spent, omr_bought, to_reserve, to_prize, real FROM vig_buyback WHERE lower(tx_hash)=lower($1) LIMIT 1',
        [normTxHash],
      )).rows[0];
      if (dup) {
        if (markSwapRef) await client.query('UPDATE dex_swaps SET booked=true WHERE ref=$1', [String(markSwapRef)]);
        await client.query('COMMIT');
        return {
          duplicate: true,
          ethSpent: num(dup.eth_spent),
          omrBought: num(dup.omr_bought),
          toReserve: num(dup.to_reserve),
          toPrize: num(dup.to_prize),
          real: !!dup.real,
        };
      }
    }
    const jump = Number(process.env.VIG_MAX_PRICE_JUMP) || 10;
    const last = Number((await client.query('SELECT price_omr_per_eth FROM vig_buyback WHERE real ORDER BY created_at DESC LIMIT 1')).rows[0]?.price_omr_per_eth || 0);
    if (last > 0 && (price > last * jump || price < last / jump))
      throw new GameError('price_sanity', `Buyback price ${price} is more than ${jump}× off the last (${last}) — refusing (set VIG_MAX_PRICE_JUMP to override).`);
    const revenueIn = await sumEth(client, 'vig_revenue', 'vig_eth');
    const alreadySpent = await sumEth(client, 'vig_buyback', 'eth_spent', 'WHERE real');
    let ethToSpend = round6(revenueIn - alreadySpent);           // only ever spend money that came in
    if (maxEthCap != null) ethToSpend = round6(Math.min(ethToSpend, maxEthCap));
    if (!(ethToSpend > 0)) {
      if (markSwapRef) await client.query('UPDATE dex_swaps SET booked=true WHERE ref=$1', [String(markSwapRef)]);
      await client.query('COMMIT');
      return null;
    }
    const omrBought = round6(ethToSpend * price);
    if (!Number.isFinite(omrBought) || omrBought > MAX_SAFE_BOOK_AMOUNT) {
      throw new GameError('amount', 'Buyback output exceeds safe numeric bounds.');
    }
    if (!(omrBought > 0)) {
      if (markSwapRef) await client.query('UPDATE dex_swaps SET booked=true WHERE ref=$1', [String(markSwapRef)]);
      await client.query('COMMIT');
      return null;
    }
    const toReserve = round6(omrBought * RESERVE_BPS / 10000);
    const toPrize = round6(omrBought - toReserve);
    if (![toReserve, toPrize].every((v) => Number.isFinite(v) && v >= 0 && v <= MAX_SAFE_BOOK_AMOUNT)) {
      throw new GameError('amount', 'Buyback split exceeds safe numeric bounds.');
    }
    spentBooked = real ? ethToSpend : 0;
    boughtBooked = real ? omrBought : 0;
    reserveBooked = real ? toReserve : 0;
    prizeBooked = real ? toPrize : 0;
    await client.query(
      'INSERT INTO vig_buyback (id, eth_spent, omr_bought, price_omr_per_eth, to_reserve, to_prize, tx_hash, real) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [uid(), spentBooked, boughtBooked, price, reserveBooked, prizeBooked, normTxHash, real]);
    if (prizeBooked > 0) await client.query('UPDATE vig_prize_pool SET balance = balance + $1 WHERE id=1', [prizeBooked]);
    if (reserveBooked > 0) await fundReserveInTx(client, reserveBooked);
    if (markSwapRef) await client.query('UPDATE dex_swaps SET booked=true WHERE ref=$1', [String(markSwapRef)]);
    await client.query('COMMIT');
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
  if (reserveBooked > 0) {
    try { await drainQueue(pool); } catch (e) { console.error('[runVigBuyback] drainQueue', e instanceof Error ? e.message : e); }
  }
  return { ethSpent: spentBooked, omrBought: boughtBooked, toReserve: reserveBooked, toPrize: prizeBooked, real };
}

// ── the PLEX bridge (pay a real-money fee in earned $OMR instead of ETH) ──
// ── season prize payout (from the prize pool, through the withdrawal rail) ──
export async function payPrizes(pool: DbPool, winners: DomainValue) {
  const client = await pool.connect();
  let paid = 0, toReserve = 0, paidWinners = 0;
  try {
    await client.query('BEGIN');
    const pp = (await client.query('SELECT balance FROM vig_prize_pool WHERE id=1 FOR UPDATE')).rows[0];
    let balance = num(pp?.balance);
    const orderedWinners = [...(winners || [])].sort((a: DomainValue, b: DomainValue) =>
      String(a?.accountId || '').localeCompare(String(b?.accountId || '')));
    for (const w of orderedWinners) {
      if (!w?.accountId || typeof w.omr === 'boolean') continue;
      const rawOmr = Number(w.omr);
      const omr = round6(rawOmr);
      if (!Number.isFinite(rawOmr) || !Number.isFinite(omr) || !(omr > 0) || omr > MAX_SAFE_BOOK_AMOUNT || omr > balance) continue; // never overpay the pool
      const acct = (await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [w.accountId])).rows[0];
      if (!acct) continue;
      await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [w.accountId, omr]);
      await ledger(client, { accountId: w.accountId, currency: 'omr', amount: omr, reason: 'prize:omr' }); // in-game faucet, backed below
      balance = round6(balance - omr);
      paid = round6(paid + omr); toReserve = round6(toReserve + omr);
      paidWinners++;
    }
    await client.query('UPDATE vig_prize_pool SET balance=$1, paid_total = paid_total + $2 WHERE id=1', [balance, paid]);
    if (toReserve > 0) await fundReserveInTx(client, toReserve);
    await client.query('COMMIT');
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
  if (toReserve > 0) {
    try { await drainQueue(pool); } catch (e) { console.error('[payPrizes] drainQueue', e instanceof Error ? e.message : e); } // drain queued withdrawals once funded_omr commits
  }
  return { paid, winners: paidWinners };
}

export async function fundEventPoolFromPrizes(pool: DbPool, maxOmr = M4.EVENT_FUND_TARGET_OMR) {
  const client = await pool.connect();
  let moved = 0;
  try {
    await client.query('BEGIN');
    const pp = (await client.query('SELECT balance FROM vig_prize_pool WHERE id=1 FOR UPDATE')).rows[0];
    const st = (await client.query('SELECT fund FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
    const target = Math.max(0, Number(maxOmr || 0));
    const deficit = round6(target - num(st?.fund));
    const avail = round6(num(pp?.balance) * 0.25);
    moved = round6(Math.min(Math.max(0, deficit), Math.max(0, avail)));
    if (!(moved > 0)) { await client.query('COMMIT'); return { moved: 0 }; }
    await client.query('UPDATE vig_prize_pool SET balance = balance - $1, paid_total = paid_total + $1 WHERE id=1', [moved]);
    await client.query('UPDATE street_tax SET fund = fund + $1 WHERE id=1', [moved]);
    await ledger(client, { currency: 'omr', amount: moved, reason: 'prize:omr', counterparty: 'event_fund' });
    await fundReserveInTx(client, moved);
    await client.query('COMMIT');
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
  if (moved > 0) {
    try { await drainQueue(pool); } catch (e) { console.error('[fundEventPoolFromPrizes] drainQueue', e instanceof Error ? e.message : e); }
  }
  return { moved };
}

// ── read model ──
export async function vigStatus(pool: DbPool) {
  const revenueIn = await sumEth(pool, 'vig_revenue', 'vig_eth');
  const grossIn = await sumEth(pool, 'vig_revenue', 'gross_eth');
  const ethSpent = await sumEth(pool, 'vig_buyback', 'eth_spent', 'WHERE real');
  const omrBought = await sumEth(pool, 'vig_buyback', 'omr_bought', 'WHERE real');
  const toReserve = await sumEth(pool, 'vig_buyback', 'to_reserve', 'WHERE real');
  const pp = (await pool.query('SELECT balance, paid_total FROM vig_prize_pool WHERE id=1')).rows[0] || {};
  return {
    grossRevenueEth: round6(grossIn), vigRevenueEth: round6(revenueIn),
    devRevenueEth: round6(grossIn - revenueIn),
    ethSpent: round6(ethSpent), unspentEth: round6(revenueIn - ethSpent),
    omrBought: round6(omrBought), toReserveTotal: round6(toReserve),
    prizePool: round6(num(pp.balance)), prizePaid: round6(num(pp.paid_total)),
    config: { vigBps: VIG_BPS, reserveBps: RESERVE_BPS,
      plexMintOmr: null, plexRespawnOmr: null, mintOmrPerEth: null, respawnOmrPerEth: null },
  };
}

// ── the extraction ≤ inflow invariant (the second §10.4, on the REAL-value side) ──
// ─────────────────────────────────────────────────────────────────────────────────────────────────
let paramsReader: DomainValue = null;   // tests inject the on-chain side; production reads the chain
export function __setChainParamsReader(fn: DomainValue) { paramsReader = fn; }
export async function chainParity() {
  const chain = await (paramsReader || onchainParams)();
  if (chain.state !== 'ok') return { state: chain.state, note: chain.note, mismatches: [] };
  const mismatches: DomainValue[] = [];
  const cmp = (what: DomainValue, onchain: DomainValue, backend: DomainValue) => {
    if (onchain === undefined || onchain === null) return;
    if (Number(onchain) !== Number(backend)) mismatches.push({ what, onchain: Number(onchain), backend: Number(backend) });
  };
  cmp('OmertaFees.vigBps', chain.feeVigBps, VIG_BPS);
  if (chain.feeVigBps !== undefined || chain.feeMintDevBps !== undefined) {
    if (chain.feeMintDevBps === undefined || chain.feeMintDevBps === null)
      mismatches.push({ what: 'OmertaFees.mintDevBps', onchain: null, backend: 10000 });
    else cmp('OmertaFees.mintDevBps', chain.feeMintDevBps, 10000);
  }
  cmp('OmertaBond.polBps', chain.bondPolBps, BONDS.POL_BPS);
  cmp('OmertaBond.devBps', chain.bondDevBps, BONDS.DEV_BPS);
  cmp('OmertaBond.rwaBps', chain.bondRwaBps, BONDS.RWA_BPS);

  const wei = (eth: DomainValue) => parseEther(String(eth));
  const cmpWei = (what: DomainValue, onchainWei: DomainValue, backendEth: DomainValue) => {
    if (onchainWei === undefined || onchainWei === null) return;
    if (BigInt(onchainWei) !== wei(backendEth))
      mismatches.push({ what, onchain: String(onchainWei), backend: String(wei(backendEth)) });
  };
  cmpWei('OmertaFees.mintFee', chain.mintFeeWei, MINT_FEE_ETH);
  cmpWei('OmertaFees.respawnFee', chain.respawnFeeWei, RESPAWN_FEE_ETH);

  if (chain.claimDailyCapWei !== undefined && chain.claimDailyCapWei !== null) {
    const backendCap = String(process.env.DAILY_CAP_OMR || '0').trim() || '0';
    if (!/^\d+$/.test(backendCap) || BigInt(chain.claimDailyCapWei) !== BigInt(backendCap))
      mismatches.push({ what: 'VoucherClaim.dailyCapOMR', onchain: String(chain.claimDailyCapWei), backend: backendCap });
  }

  const taxGetters = ['omr', 'hook'].flatMap((prefix) => [
    chain[`${prefix}SellTaxBps`],
    chain[`${prefix}TaxDevBps`],
    chain[`${prefix}TaxRwaBps`],
    chain[`${prefix}TaxCommunityBps`],
  ]).filter((v) => v !== undefined && v !== null);
  const onchainTaxDormantZero = taxGetters.length > 0 && taxGetters.every((v) => Number(v) === 0);
  const backendTaxExplicitlyArmed = process.env.SELL_TAX_BPS !== undefined && Number(process.env.SELL_TAX_BPS) > 0;
  const sellTaxDormant = onchainTaxDormantZero && !backendTaxExplicitlyArmed && SELL_TAX.BPS > 0;

  if (!sellTaxDormant) {
    for (const [prefix, label] of [['omr', 'OMR'], ['hook', 'OmertaHook']]) {
      cmp(`${label}.sellTaxBps`, chain[`${prefix}SellTaxBps`], SELL_TAX.BPS);
      cmp(`${label}.taxDevBps`, chain[`${prefix}TaxDevBps`], SELL_TAX.DEV_BPS);
      cmp(`${label}.taxRwaBps`, chain[`${prefix}TaxRwaBps`], SELL_TAX.RWA_BPS);
      cmp(`${label}.taxCommunityBps`, chain[`${prefix}TaxCommunityBps`], COMMUNITY.TAX_BPS());
    }
  }
  return { state: mismatches.length ? 'mismatch' : 'ok', mismatches, ...(sellTaxDormant ? { sellTaxDormant: true } : {}), chain };
}

export async function runVigInvariants(pool: DbPool) {
  const checks: DomainValue[] = [];
  const push = (name: DomainValue, ok: DomainValue, detail: DomainValue = {}) => checks.push({ name, ok, ...detail });

  const revenueIn = round6(await sumEth(pool, 'vig_revenue', 'vig_eth'));
  const ethSpent = round6(await sumEth(pool, 'vig_buyback', 'eth_spent', 'WHERE real'));
  const omrBought = round6(await sumEth(pool, 'vig_buyback', 'omr_bought', 'WHERE real'));
  const boughtToReserve = round6(await sumEth(pool, 'vig_buyback', 'to_reserve', 'WHERE real'));
  const boughtToPrize = round6(await sumEth(pool, 'vig_buyback', 'to_prize', 'WHERE real'));
  const directVig = (await pool.query('SELECT COALESCE(SUM(primary_booked),0) reserve,COALESCE(SUM(secondary_booked),0) prize FROM liquidity_settlements WHERE stream=0 AND eth_wei=0')).rows[0];
  const toReserve = round6(boughtToReserve + num(directVig.reserve));
  const toPrize = round6(boughtToPrize + num(directVig.prize));
  const pp = (await pool.query('SELECT balance, paid_total FROM vig_prize_pool WHERE id=1')).rows[0] || {};
  const prizePaid = round6(num(pp.paid_total));
  const prizeBalance = round6(num(pp.balance));
  const funded = round6(Number((await pool.query('SELECT funded_omr FROM chain_reserve WHERE id=1')).rows[0].funded_omr));
  const extracted = round6(Number((await pool.query(
    "SELECT COALESCE(SUM(amount),0) s FROM vouchers WHERE kind='omr' AND (status='signed' OR claimed_onchain)")).rows[0].s));

  const directDesk = num((await pool.query('SELECT COALESCE(SUM(primary_booked),0) s FROM liquidity_settlements WHERE stream=1 AND eth_wei=0')).rows[0].s);
  const deskToReserve = round6(await sumEth(pool, 'desk_buys', 'omr_bought', 'WHERE real') + directDesk);
  const cityPaid = round6(num((await pool.query(
    'SELECT COALESCE(paid_total,0) s FROM bank_city_pool WHERE id=1')).rows[0]?.s));
  const playerDeposited = round6(await sumEth(pool, 'omr_deposits', 'amount', 'WHERE real AND account_id IS NOT NULL'));

  const eps = 1e-6;
  push('spend ≤ revenue', ethSpent <= revenueIn + eps, { ethSpent, revenueIn });
  push('buyback split exact', Math.abs((boughtToReserve + boughtToPrize) - omrBought) <= eps, { toReserve: boughtToReserve, toPrize: boughtToPrize, omrBought });
  push('reserve fully backed', funded <= toReserve + prizePaid + deskToReserve + cityPaid + playerDeposited + eps,
    { funded, toReserve, prizePaid, deskToReserve, cityPaid, playerDeposited });
  push('reserve not under-funded', funded >= toReserve + prizePaid + deskToReserve + cityPaid + playerDeposited - eps,
    { funded, toReserve, prizePaid, deskToReserve, cityPaid, playerDeposited });
  push('extraction ≤ reserve', extracted <= funded + eps, { extracted, funded });
  push('prizes ≤ bought', prizePaid + prizeBalance <= toPrize + eps, { prizePaid, prizeBalance, toPrize });

  const ok = checks.every((c: DomainValue) => c.ok);
  return { ok, checks, summary: { revenueIn, ethSpent, omrBought, funded, extracted, prizePaid } };
}
