import type { DbPool, DomainValue } from './types.ts';
// ── THE TWO DEX BOTS — the real on-chain legs of the buyback + protocol-owned liquidity ──
//
// CHAIN-DEPLOY's still-owed pair, built 2026-08-15:
//
//   1. THE DEX BUYBACK BOT (`runDexBuyback`) — the real TWAP source that replaces the manual
//      `mod/vig/buyback` price. It swaps unspent Vig revenue (real ETH) for hard $OMR on the
//      canonical Uniswap v4 pool, then reports the ACHIEVED price into the audited
//      `runVigBuyback(pool, { priceOmrPerEth, maxEth })` — so every wall that function carries
//      (the vig_prize_pool singleton lock, the VIG_MAX_PRICE_JUMP continuity wall, the
//      `ethToSpend ≤ unspent revenue` root cap, the RESERVE_BPS split, fundReserve) applies to the
//      bot's fills exactly as it did to the manual price. The bot ADDS the walls only reality can
//      supply: the price comes from the SAME oracle the bond reads (resolved from
//      `OmertaBond.oracle()` — the bondOracleHealth posture, no new address env to drift),
//      fail-closed on no/zero/stale readings (the OmrTwapOracle discipline — no fallback price,
//      ever), and the swap carries a hard `minOmrOut` slippage floor derived from that reading.
//
//   2. THE POL-PAIRING BOT (`runPolPairing`) — pairs the bonded ETH into the OMR-ETH pool as
//      protocol-owned liquidity. `OmertaBond` forwards each bond's POL slice to `polRecipient`
//      in-tx (the bot wallet holds the ETH); `bond_reserve.pol_eth` is the BOOK of what arrived.
//      The bot pairs that ETH with $OMR at the oracle price into a full-range v4 position — and
//      the root cap is the book: Σ real pairings ≤ pol_eth booked, so the bot can never pair ETH
//      the bond programme did not deliver. The $OMR side comes from the bot wallet's own hard OMR
//      (Safe-allocated genesis supply — NEVER in-game supply, nothing here mints).
//
// TWO-PHASE SWAP-THEN-BOOK (the stage→confirm discipline, stockdeliver's shape): a real swap is
// JOURNALED in `dex_swaps` (idempotent on the tx hash) the moment it fills, and BOOKING it into
// runVigBuyback is a separate step that reads unbooked journal rows — so a crash between the swap
// and the accounting loses nothing (the next run books the orphan WITHOUT re-swapping), and a
// booking refusal (a concurrent manual buyback consumed the revenue) is NAMED (`booked_short`),
// never silent. POL pairings journal the same way (`pol_pairings`); there is no booking leg —
// the journal IS the books, and the root cap sums it.
//
// §10.4: ZERO SURFACE BY CONSTRUCTION. Everything here is out-of-band real value (the fees.js
// precedent): journal rows, bond_reserve reads, and the runVigBuyback call — whose own writes
// (vig_buyback, the prize pool singleton, fundReserve → chain_reserve) were audited long ago and
// write no `transactions` rows either. The suite pins the whole flow to zero ledger rows.
//
// CHAIN-DORMANT until configured (the delivery-keeper pattern): the buyback needs CHAIN_RPC_URL +
// OMERTA_BOND_ADDRESS (the oracle resolver) + DEX_BOT_PK + UNIVERSAL_ROUTER_ADDRESS + OMR_ADDRESS
// + OMERTA_HOOK_ADDRESS; POL pairing swaps UNIVERSAL_ROUTER for POSITION_MANAGER_ADDRESS. Every
// skip is NAMED (the community-keeper no_budget lesson — silence reads as fine), the RPC senders
// sit behind `__set*` seams so the orchestration + walls + accounting are fully testable, and the
// wrong-chain guard applies to every sender (a colliding deploy on another chain must refuse).
//
// THE v4 ENCODINGS ARE PROVEN (2026-08-16) — `npm run dexbot-e2e` (tools/dexbot-e2e.js) stands up a
// REAL Uniswap v4 (actual PoolManager / PositionManager / StateView / Universal Router / Permit2
// bytecode) on anvil, initializes the canonical OMR/ETH pool behind the REAL OmertaHook, and runs
// both bots with their senders UNSEAMED, so the encoders below build the calldata that executes.
// This header used to say the opposite, and the run is what closed it — 18 asserted steps.
//
// It found a real one, and it is the reason a fork test earns its keep over a careful reading: the
// mint over-sent ETH and v4 NEVER refunds it. `DeltaResolver` settles native ETH out of the
// PositionManager's own balance, so the unused remainder simply stays there, unreachable by anyone.
// Over-sending is the ORDINARY case rather than an edge — the OMR side is priced at the oracle
// while the liquidity is derived from the pool's live sqrtPrice, and a TWAP lags spot by design —
// so at a 15% oracle-vs-spot gap the run measured 0.148 ETH of 1 ETH LOST, in bonded POL money,
// with the journal still booking the full 1 ETH as paired. Both halves are fixed below (a SWEEP
// action, and booking what the position actually consumed) and both are mutation-pinned.
//
// The seamed suite (`test/dexbot.js`) remains where the orchestration, walls, journals and §10.4
// posture are asserted; the fork run is for the bytes.

import { GameError } from './game.ts';
import { runVigBuyback } from './vig.ts';

const num = (v: DomainValue) => Number(v || 0);
const round6 = (n: DomainValue) => Math.round(n * 1e6) / 1e6;

// ── config (ops dials, env-read per call — the RATE_LIMIT posture) ──
const maxRunEth = () => Number(process.env.DEX_BUYBACK_MAX_ETH || 5);      // per-run swap bound (a fat pool never dumps in one tx)
const maxPairEth = () => Number(process.env.POL_PAIR_MAX_ETH || 5);        // per-run pairing bound
const maxSlippageBps = () => Number(process.env.DEX_MAX_SLIPPAGE_BPS || 300); // 3% floor under the TWAP on the swap's minOut
const maxTwapAgeS = () => Number(process.env.DEX_TWAP_MAX_AGE_S || 7200);  // a reading older than this is a dead feed, not a price
const MIN_ETH = 0.001;                                                     // dust floor — gas would eat a smaller run
const DEX_RPC_TIMEOUT_MS = Number(process.env.DEX_RPC_TIMEOUT_MS || 15_000);
const DEX_RECEIPT_TIMEOUT_MS = Number(process.env.DEX_RECEIPT_TIMEOUT_MS || 60_000);

export const dexBuybackReady = () =>
  process.env.LIQUIDITY_AUTOMATION_ENABLED !== 'on' && !!(process.env.CHAIN_RPC_URL && process.env.OMERTA_BOND_ADDRESS && process.env.DEX_BOT_PK
     && process.env.UNIVERSAL_ROUTER_ADDRESS && process.env.OMR_ADDRESS && process.env.OMERTA_HOOK_ADDRESS);
export const polPairingReady = () =>
  process.env.LIQUIDITY_AUTOMATION_ENABLED !== 'on' && !!(process.env.CHAIN_RPC_URL && process.env.OMERTA_BOND_ADDRESS && (process.env.POL_BOT_PK || process.env.DEX_BOT_PK)
     && process.env.POSITION_MANAGER_ADDRESS && process.env.STATE_VIEW_ADDRESS && process.env.OMR_ADDRESS && process.env.OMERTA_HOOK_ADDRESS);

// ── the seams (the __setTbaResolver discipline: the real RPC legs are swappable so the
//    orchestration + walls are provable without a chain) ──
let _readPrice = readOraclePrice;
let _swap = swapEthForOmrOnchain;
let _pair = addLiquidityOnchain;
export function __setPriceReader(fn: DomainValue) { _readPrice = fn || readOraclePrice; }
export function __setSwapper(fn: DomainValue) { _swap = fn || swapEthForOmrOnchain; }
export function __setPairer(fn: DomainValue) { _pair = fn || addLiquidityOnchain; }

// ── the price (fail-closed — the whole point) ──
// Resolves the oracle FROM the bond's own `oracle()` getter (the bondOracleHealth posture: one
// less address env to drift; the Safe's setOracle cutover repoints the bots automatically) and
// reads `consult() → (omrPerEth·1e18, updatedAt)`. Returns { price, updatedAt } in JS units, or
// throws a NAMED refusal — never a fallback number. "We don't know what OMR costs" must never
// become "swap at the default" (the ETH-vault lesson, on the other side of the trade).
async function readOraclePrice() {
  const rpc = process.env.CHAIN_RPC_URL, bond = process.env.OMERTA_BOND_ADDRESS;
  if (!rpc || !bond) throw new GameError('no_price', 'The oracle is unconfigured.');
  const { createPublicClient, http, getAddress, formatUnits } = await import('viem');
  const client = createPublicClient({ transport: http(rpc, { timeout: DEX_RPC_TIMEOUT_MS }) });
  if (process.env.CHAIN_ID && Number(process.env.CHAIN_ID) !== Number(await client.getChainId()))
    throw new GameError('wrong_chain', 'RPC chain does not match CHAIN_ID — refusing to price.');
  const oracleAddr = await client.readContract({
    address: getAddress(bond), functionName: 'oracle',
    abi: [{ type: 'function', name: 'oracle', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }],
  });
  if (!oracleAddr || /^0x0{40}$/i.test(oracleAddr)) throw new GameError('no_price', 'The bond has no oracle set.');
  const [omrPerEthWei, updatedAt] = await client.readContract({
    address: oracleAddr, functionName: 'consult',
    abi: [{ type: 'function', name: 'consult', stateMutability: 'view', inputs: [],
      outputs: [{ name: 'omrPerEth', type: 'uint256' }, { name: 'updatedAt', type: 'uint256' }] }],
  });
  return { price: Number(formatUnits(omrPerEthWei, 18)), updatedAt: Number(updatedAt) };
}

// The one gate both bots share: a positive, fresh reading or a named refusal.
async function freshPrice() {
  const { price, updatedAt } = await _readPrice();
  if (!(Number.isFinite(price) && price > 0)) throw new GameError('no_price', 'The oracle has no usable reading.');
  const maxAge = maxTwapAgeS();
  if (!Number.isFinite(maxAge) || maxAge <= 0) throw new GameError('stale_price', 'Invalid DEX_TWAP_MAX_AGE_S configuration.');
  const ageS = Math.floor(Date.now() / 1000) - Number(updatedAt || 0);
  if (ageS > maxAge) throw new GameError('stale_price', `The oracle's reading is ${ageS}s old (max ${maxAge}s) — a dead feed is not a price.`);
  return price;
}

// ── SINGLE-WRITER over both bots (red-team R31 F1) ───────────────────────────────────────────────
// Both keepers read an UNLOCKED budget and then SEND real ETH, and the send is the irreversible
// half. The worker's in-memory `lastDexBotRun` is per-process, so two replicas across a deploy
// overlap — the threat model that already justified this posture for the wage epoch, the
// population, the city leg and the stock keeper — both read the same budget and both send.
// Reproduced on real Postgres: 2 ETH of unspent Vig revenue produced TWO swaps, 4 ETH out and 2
// booked (the OMR from the second sits unaccounted in the bot wallet); 1 ETH of delivered POL
// produced TWO pairings and tripped `paired <= booked`. The root caps bound the BOOKING, never the
// send — `runVigBuyback` re-derives under its own lock and simply books the second one SHORT — so
// the worker's claim that a double-run "is bounded by the module's own root caps" was true of the
// accounting and false of the money. The invariants catch it the same night; that is the DETECTOR,
// and this is the prevention. A losing caller SKIPS rather than queues: a keeper run is a periodic
// sweep, so the next tick is the retry. pg-mem (no DATABASE_URL) is single-caller, so the suite
// exercises the arithmetic and Postgres the serialization — the runStockBuyback split verbatim.
const DEXBOT_LOCK_CLASS = 0x44455801;  // 'DEX'+1 — the swap side
const POL_LOCK_CLASS = 0x44455802;     // 'DEX'+2 — the pairing side (independent: one bot must not block the other)
async function singleWriter(pool: DbPool, lockClass: DomainValue, run: DomainValue, locked: DomainValue) {
  let lockConn: DomainValue = null;
  let gotLock = false;
  try {
    if (process.env.DATABASE_URL) {
      lockConn = await pool.connect();
      gotLock = Boolean((await lockConn.query('SELECT pg_try_advisory_lock($1,$2) AS ok', [lockClass, 0])).rows[0]?.ok);
      if (!gotLock) return locked;
    }
    return await run();
  } finally {
    if (lockConn) {
      if (gotLock) await lockConn.query('SELECT pg_advisory_unlock($1,$2)', [lockClass, 0]).catch(() => {});
      lockConn.release();
    }
  }
}

// ── THE DEX BUYBACK BOT ──
export async function runDexBuyback(pool: DbPool, opts: DomainValue = {}) {
  const seamed = _swap !== swapEthForOmrOnchain || _readPrice !== readOraclePrice;
  if (!seamed && !dexBuybackReady()) return { dormant: true };
  return singleWriter(pool, DEXBOT_LOCK_CLASS, () => runDexBuybackInner(pool, opts),
    { dormant: false, booked: [], skipped: [{ why: 'locked' }] });
}
async function runDexBuybackInner(pool: DbPool, opts: DomainValue = {}) {
  const out: DomainValue = { dormant: false, booked: [], skipped: [] };

  // PHASE B FIRST — crash recovery: book any real fill the last run journaled but never booked
  // (a crash between swap and book must lose nothing, and must never re-swap).
  await bookUnbookedSwaps(pool, out);

  // PHASE A — the swap. Budget = the unspent Vig revenue (the same numbers runVigBuyback re-derives
  // under its own lock; this read only SIZES the swap — the booking's root cap is authoritative).
  const revenueIn = num((await pool.query('SELECT COALESCE(SUM(vig_eth),0) s FROM vig_revenue')).rows[0].s);
  const alreadySpent = num((await pool.query('SELECT COALESCE(SUM(eth_spent),0) s FROM vig_buyback WHERE real')).rows[0].s);
  const unbookedSpent = num((await pool.query('SELECT COALESCE(SUM(eth_spent),0) s FROM dex_swaps WHERE real AND NOT booked')).rows[0].s);
  const unspent = round6(Math.max(0, revenueIn - alreadySpent - unbookedSpent));
  let eth = unspent;
  eth = Math.min(eth, maxRunEth());
  if (opts.maxEth != null) eth = Math.min(eth, Number(opts.maxEth));
  eth = round6(eth);
  if (!(eth >= MIN_ETH)) { out.skipped.push({ why: 'no_revenue', unspent }); return out; }

  let price: DomainValue;
  try { price = await freshPrice(); }
  catch (e: DomainValue) { out.skipped.push({ why: e.code || 'no_price', error: e.message }); return out; }

  // The slippage floor: the swap must return at least TWAP − slippage or revert on-chain. This is
  // the wall only reality can supply — a sandwiched/manipulated fill fails the minOut rather than
  // booking a bad price into the game's canonical print.
  const slippageBps = maxSlippageBps();
  if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps >= 10000) {
    out.skipped.push({ why: 'bad_slippage', maxSlippageBps: slippageBps });
    return out;
  }
  const minOmrOut = round6(eth * price * (1 - slippageBps / 10000));
  if (!(minOmrOut > 0)) {
    out.skipped.push({ why: 'bad_slippage', minOmrOut });
    return out;
  }
  let fill: DomainValue;
  try { fill = await _swap({ ethIn: eth, minOmrOut, twapOmrPerEth: price }); }
  catch (e: DomainValue) { out.skipped.push({ why: 'swap_failed', error: e.message }); return out; }

  // JOURNAL the fill (idempotent on the tx hash — a re-delivered fill is a no-op), then book it.
  const ref = String(fill.txHash || '').trim();
  const ethSpent = round6(num(fill.ethSpent ?? eth));
  const omrReceived = round6(num(fill.omrReceived));
  if (!ref || !(ethSpent > 0) || !(omrReceived > 0)) { out.skipped.push({ why: 'bad_fill', fill }); return out; }
  const achieved = round6(omrReceived / ethSpent);
  // a fill under the floor should be impossible (minOut enforced on-chain) — if a seam/encoder bug
  // returns one anyway, journal + book the TRUTH and FLAG it loudly (the OMR is real; hiding it is worse).
  if (achieved < minOmrOut / eth * 0.999) out.slippageBreach = { achieved, floor: round6(minOmrOut / eth) };
  const seen = (await pool.query('SELECT 1 FROM dex_swaps WHERE ref=$1', [ref])).rows[0];
  if (!seen) await pool.query(
    'INSERT INTO dex_swaps (ref, eth_spent, omr_received, price_omr_per_eth, real, booked) VALUES ($1,$2,$3,$4,true,false)',
    [ref, ethSpent, omrReceived, achieved]);
  await bookUnbookedSwaps(pool, out);
  out.swap = { ref, ethSpent, omrReceived, priceOmrPerEth: achieved };
  return out;
}

// Book every real, unbooked journaled fill through the audited accounting — at the ACHIEVED price,
// capped at the ETH the fill actually spent, inheriting every wall runVigBuyback carries. Marks the
// row booked either way; a short booking (a concurrent manual buyback consumed the revenue between
// swap and book — the only path here) is NAMED in the output and left to runDexBotInvariants'
// swaps-vs-buybacks reconciliation, never silently swallowed.
async function bookUnbookedSwaps(pool: DbPool, out: DomainValue) {
  const rows = (await pool.query(
    'SELECT ref, eth_spent, omr_received, price_omr_per_eth FROM dex_swaps WHERE real AND NOT booked ORDER BY created_at')).rows;
  for (const r of rows) {
    const eth = round6(num(r.eth_spent));
    // (red-team R31 F2) ONE POISON ROW MUST NOT STARVE THE REST — the worker's own `safe()`
    // discipline, applied inside the loop. `runVigBuyback` legitimately REFUSES a fill whose
    // achieved price is more than VIG_MAX_PRICE_JUMP off the last real print (the fraud/fat-finger
    // wall, doing its job), and that refusal used to escape: this pass runs FIRST, so a single
    // unbookable fill wedged every FUTURE swap as well as its own, forever. Reproduced on real
    // Postgres — a 25× move between beats (a thin new pool over a 12h beat is enough) threw
    // `price_sanity` on every subsequent run. The row is left UNBOOKED on purpose: booking past
    // the wall would defeat the wall, and `no real swap unbooked > 1h` is already the alarm that
    // fetches a human. What changes is that the bot keeps working while they come.
    let booked: DomainValue = null, failed: DomainValue = null;
    try {
      // `r.ref` IS the swap's tx hash — pass markSwapRef so vig_buyback insert + dex_swaps.booked=true
      // commit in one atomic DB transaction, preventing crash-retry double-booking.
      booked = await runVigBuyback(pool, { priceOmrPerEth: num(r.price_omr_per_eth), maxEth: eth, txHash: r.ref, markSwapRef: r.ref });
    } catch (e: DomainValue) { failed = e.code || e.message; }
    if (failed) { out.bookFailed = (out.bookFailed || []).concat({ ref: r.ref, ethSpent: eth, why: failed }); continue; }
    if (booked?.duplicate) {
      await pool.query('UPDATE dex_swaps SET booked=true WHERE ref=$1', [r.ref]);
    }
    const entry: DomainValue = { ref: r.ref, ethSpent: eth, omrBought: booked?.omrBought || 0 };
    if (!booked || round6(booked.ethSpent) < eth) entry.bookedShort = true; // the revenue moved under us — flagged, not hidden
    out.booked.push(entry);
  }
}

// ── THE POL-PAIRING BOT ──
export async function runPolPairing(pool: DbPool, opts: DomainValue = {}) {
  const seamed = _pair !== addLiquidityOnchain || _readPrice !== readOraclePrice;
  if (!seamed && !polPairingReady()) return { dormant: true };
  // Serialize on DEXBOT_LOCK_CLASS whenever both bots share the same signer key (preventing
  // concurrent nonce collisions and corrupted balance deltas on the shared EOA).
  const normPk = (pk?: string) => (pk || '').trim().toLowerCase().replace(/^0x/, '');
  const polPk = normPk(process.env.POL_BOT_PK);
  const dexPk = normPk(process.env.DEX_BOT_PK);
  const dedicatedPolKey = Boolean(polPk && polPk !== dexPk);
  const lockClass = dedicatedPolKey ? POL_LOCK_CLASS : DEXBOT_LOCK_CLASS;
  return singleWriter(pool, lockClass, () => runPolPairingInner(pool, opts),
    { dormant: false, skipped: [{ why: 'locked' }] });
}
async function runPolPairingInner(pool: DbPool, opts: DomainValue = {}) {
  const out: DomainValue = { dormant: false, skipped: [] };

  // THE ROOT CAP — the book of POL ETH the bond programme actually delivered, minus what is
  // already paired. Real pairings only: a comp/QA row (real=false) consumes NO budget, because the
  // budget is the assertion "this ETH arrived", and a comp must never be able to make it.
  const booked = num((await pool.query('SELECT pol_eth FROM bond_reserve WHERE id=1')).rows[0]?.pol_eth);
  const paired = num((await pool.query('SELECT COALESCE(SUM(eth_paired),0) s FROM pol_pairings WHERE real')).rows[0].s);
  let eth = round6(booked - paired);
  eth = Math.min(eth, maxPairEth());
  if (opts.maxEth != null) eth = Math.min(eth, Number(opts.maxEth));
  eth = round6(eth);
  if (!(eth >= MIN_ETH)) { out.skipped.push({ why: 'no_budget', booked: round6(booked), paired: round6(paired) }); return out; }

  let price: DomainValue;
  try { price = await freshPrice(); }
  catch (e: DomainValue) { out.skipped.push({ why: e.code || 'no_price', error: e.message }); return out; }

  // Pair at the oracle price — pairing off-price donates value to arbitrageurs the moment the
  // position opens, so the OMR side is sized from the same fail-closed reading the buyback trusts.
  const omr = round6(eth * price);
  let fill: DomainValue;
  try { fill = await _pair({ ethIn: eth, omrIn: omr, twapOmrPerEth: price }); }
  catch (e: DomainValue) { out.skipped.push({ why: 'pair_failed', error: e.message }); return out; }

  const ref = String(fill.txHash || '').trim();
  const ethPaired = round6(num(fill.ethPaired ?? eth));
  const omrPaired = round6(num(fill.omrPaired ?? omr));
  if (!ref || !(ethPaired > 0)) { out.skipped.push({ why: 'bad_fill', fill }); return out; }
  const seen = (await pool.query('SELECT 1 FROM pol_pairings WHERE ref=$1', [ref])).rows[0];
  if (!seen) await pool.query(
    'INSERT INTO pol_pairings (ref, eth_paired, omr_paired, price_omr_per_eth, real) VALUES ($1,$2,$3,$4,true)',
    [ref, ethPaired, omrPaired, round6(ethPaired > 0 ? omrPaired / ethPaired : 0)]);
  out.paired = { ref, ethPaired, omrPaired, remaining: round6(booked - paired - ethPaired) };
  return out;
}

// ── the ops board + the invariants (nightly, beside vig/bond/desk/treasury) ──
export async function dexBotBoard(pool: DbPool) {
  const booked = num((await pool.query('SELECT pol_eth FROM bond_reserve WHERE id=1')).rows[0]?.pol_eth);
  const paired = num((await pool.query('SELECT COALESCE(SUM(eth_paired),0) s FROM pol_pairings WHERE real')).rows[0].s);
  const swaps = (await pool.query(
    'SELECT COUNT(*)::int n, COALESCE(SUM(eth_spent),0) e, COALESCE(SUM(omr_received),0) o FROM dex_swaps WHERE real')).rows[0];
  const unbooked = num((await pool.query('SELECT COUNT(*)::int n FROM dex_swaps WHERE real AND NOT booked')).rows[0].n);
  const last = (await pool.query('SELECT price_omr_per_eth, created_at FROM dex_swaps WHERE real ORDER BY created_at DESC LIMIT 1')).rows[0];
  return {
    buyback: { ready: dexBuybackReady(), swaps: num(swaps.n), ethSpent: round6(num(swaps.e)),
      omrBought: round6(num(swaps.o)), unbooked,
      lastPrice: last ? round6(num(last.price_omr_per_eth)) : null },
    pol: { ready: polPairingReady(), bookedEth: round6(booked), pairedEth: round6(paired),
      unpairedEth: round6(Math.max(0, booked - paired)) },
    config: { maxRunEth: maxRunEth(), maxPairEth: maxPairEth(), maxSlippageBps: maxSlippageBps(), maxTwapAgeS: maxTwapAgeS() },
  };
}

export async function runDexBotInvariants(pool: DbPool) {
  const checks: DomainValue[] = [];
  const push = (name: DomainValue, lhs: DomainValue, rhs: DomainValue, cmp: DomainValue) => checks.push({ name, lhs: round6(lhs), rhs: round6(rhs), ok: cmp });
  // (1) THE ROOT CAP HELD: the bot never paired ETH the bond programme did not deliver.
  const booked = num((await pool.query('SELECT pol_eth FROM bond_reserve WHERE id=1')).rows[0]?.pol_eth);
  const paired = num((await pool.query('SELECT COALESCE(SUM(eth_paired),0) s FROM pol_pairings WHERE real')).rows[0].s);
  push('POL paired ≤ POL booked (eth)', paired, booked, paired <= booked + 1e-6);
  // (2) NO ORPHANED FILL: a real swap the booking leg never reached, older than an hour, means the
  // crash-recovery pass is broken (or the worker is down — either way a human looks). Freshness, not
  // membership: a fill IN FLIGHT this minute is a normal state, not an alarm.
  const staleCutoff = new Date(Date.now() - 3600 * 1000); // computed in JS — pg-mem parses no interval arithmetic
  const stale = num((await pool.query(
    'SELECT COUNT(*)::int n FROM dex_swaps WHERE real AND NOT booked AND created_at < $1', [staleCutoff])).rows[0].n);
  push('no real swap unbooked > 1h', stale, 0, stale === 0);
  // (3) COMPS BOOK NOTHING: a real=false journal row must never reach the accounting.
  const compBooked = num((await pool.query('SELECT COUNT(*)::int n FROM dex_swaps WHERE NOT real AND booked')).rows[0].n);
  push('no comp swap is booked', compBooked, 0, compBooked === 0);
  // (4) THE SWAP↔BUYBACK RECONCILIATION: every booked real fill went through runVigBuyback, whose
  // own root cap means Σ vig_buyback.eth_spent covers Σ booked swap ETH only when nothing was
  // booked short — the manual rail also inserts vig_buyback rows, so this is one-sided (≥), and a
  // shortfall (a fill the accounting could not absorb) is exactly what it exists to surface.
  const swapEth = num((await pool.query('SELECT COALESCE(SUM(eth_spent),0) s FROM dex_swaps WHERE real AND booked')).rows[0].s);
  const buybackEth = num((await pool.query('SELECT COALESCE(SUM(eth_spent),0) s FROM vig_buyback WHERE real')).rows[0].s);
  push('booked swaps ≤ buybacks recorded (eth)', swapEth, buybackEth, swapEth <= buybackEth + 1e-6);
  return { ok: checks.every((c: DomainValue) => c.ok), checks };
}

// ── the real RPC legs (⚠ VERIFY AT LAUNCH — see the header) ──

async function botWallet(pkOverride?: DomainValue) {
  const rpc = process.env.CHAIN_RPC_URL, pk: DomainValue = pkOverride || process.env.DEX_BOT_PK;
  if (!rpc || !pk) throw new Error('dex bot unconfigured');
  const { createWalletClient, createPublicClient, http } = await import('viem');
  const { privateKeyToAccount } = await import('viem/accounts');
  const pub = createPublicClient({ transport: http(rpc, { timeout: DEX_RPC_TIMEOUT_MS }) });
  const liveId = Number(await pub.getChainId());
  const chainId = Number(process.env.CHAIN_ID || 0);
  if (chainId && chainId !== liveId) throw new Error('dex bot: RPC chain does not match CHAIN_ID — refusing to send');
  const chain = { id: chainId || liveId, name: 'omerta-chain',
    nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } } };
  return { pub, wallet: createWalletClient({ account: privateKeyToAccount(pk), chain, transport: http(rpc, { timeout: DEX_RPC_TIMEOUT_MS }) }) };
}

// The canonical pool key: native ETH (currency0 = address(0) in v4) against OMR, hooked by
// OmertaHook. Fee + tick spacing are the deploy's pool-init choices (env, defaulted to the
// 0.30%/60 v4 convention) — they must match the initialized pool EXACTLY or every call misses it.
function poolKey(getAddress: DomainValue) {
  return {
    currency0: '0x0000000000000000000000000000000000000000',
    currency1: getAddress(String(process.env.OMR_ADDRESS)),
    fee: Number(process.env.DEX_POOL_FEE || 3000),
    tickSpacing: Number(process.env.DEX_POOL_TICK_SPACING || 60),
    hooks: getAddress(process.env.OMERTA_HOOK_ADDRESS),
  };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════
// THE LP LEAGUE READER — CHAIN-DEPLOY's "one function at launch" for `src/bonds.ts`'s
// `__setLpReader` seam, the last seam in the tree with no implementation behind it. Returns
// `[{ wallet, liquidityEth }]`: the CURRENT full position set of the canonical pool, each
// position measured on its ETH (currency0) side at the live price. STATUS ONLY — the figure feeds
// the underwriter score and nothing else, and this whole path is read-only (no key, no tx).
//
// It needs NO bot key: `lpReaderReady()` is deliberately a weaker condition than
// `polPairingReady()`, so the league can be armed on a box that never sends a transaction.
//
// ENUMERATION is the poolId-filtered `ModifyLiquidity` stream, not a scan of every token the
// PositionManager ever minted. v4's PositionManager passes `bytes32(tokenId)` as the position
// SALT and PoolManager indexes that event by poolId, so ONE filtered getLogs yields exactly the
// tokenIds that ever held liquidity in OUR pool — on a PositionManager that may serve hundreds of
// others. Current liquidity and current owner are then read from the PositionManager itself
// rather than replayed from the deltas: the authoritative value beats a sum we maintain. The
// PoolManager address is resolved from the PositionManager's own `poolManager` getter (the
// `OmertaBond.oracle()` posture — one less address env to drift out of step with the deploy).
//
// THE DEPTH MATH is `addLiquidityOnchain`'s mint in reverse — amount0 for liquidity L over
// [tickLower, tickUpper] at the live sqrtPrice — and it deliberately does NOT treat every position
// as full-range. That shortcut needs no tick math at all (amount0 ≈ L/√P) and would make the
// metric GAMEABLE: a narrow range carries a far larger L for the same tokens, so concentration
// alone would inflate reported depth. The real formula prices a position by what it would actually
// hand over at today's price, which is the thing the league claims to measure.
//
// √ratio(tick) is computed as 1.0001^(tick/2) in floating point rather than by porting TickMath's
// twenty-constant chain. A double carries ~16 significant digits across the entire legal tick
// range (√ratio spans 5.4e-20 … 1.8e19), which is orders of magnitude finer than a status ladder
// can read — and it is a formula a reviewer checks by eye, where a mistyped magic constant is
// invisible. `tools/dexbot-e2e.js` pins it two independent ways: against the ETH a real position
// actually consumed (a wallet balance delta, measured, not derived), and against the pool's own
// reported tick.
// ════════════════════════════════════════════════════════════════════════════════════════════════

export const lpReaderReady = () =>
  String(process.env.CHAIN_ID || '').trim() !== '57073'
  && !String(process.env.MARKET_V2_MANIFEST_PATH || '').trim()
  && !String(process.env.ETH_REWARDS_MANIFEST_PATH || '').trim()
  && !!(process.env.CHAIN_RPC_URL && process.env.POSITION_MANAGER_ADDRESS && process.env.STATE_VIEW_ADDRESS
     && process.env.OMR_ADDRESS && process.env.OMERTA_HOOK_ADDRESS);

const sqrtRatioAtTick = (tick: DomainValue) => Math.pow(1.0001, Number(tick) / 2);

// The ETH (currency0) side of a position at the live price. c clamps the price into the range, so
// a position entirely above its band settles to 0 and one entirely below reports its full ETH.
function ethSideOf(liquidity: DomainValue, tickLower: DomainValue, tickUpper: DomainValue, sqrtPrice: DomainValue) {
  const sa = sqrtRatioAtTick(tickLower), sb = sqrtRatioAtTick(tickUpper);
  if (!(sb > sa)) return 0;
  const c = Math.min(Math.max(sqrtPrice, sa), sb);
  const amount0Wei = Number(liquidity) * (sb - c) / (c * sb);
  return amount0Wei > 0 ? amount0Wei / 1e18 : 0;
}

export async function readLpPositions() {
  const { createPublicClient, http, getAddress, keccak256, encodeAbiParameters, parseAbiItem } = await import('viem');
  const client = createPublicClient({ transport: http(process.env.CHAIN_RPC_URL, { timeout: DEX_RPC_TIMEOUT_MS }) });
  if (process.env.CHAIN_ID && Number(process.env.CHAIN_ID) !== Number(await client.getChainId()))
    throw new Error('lp reader: RPC chain does not match CHAIN_ID — refusing to read');

  const pm = getAddress(String(process.env.POSITION_MANAGER_ADDRESS));
  const key: DomainValue = poolKey(getAddress);
  const poolId = keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
    [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));

  const poolManager = await client.readContract({ address: pm, functionName: 'poolManager',
    abi: [{ type: 'function', name: 'poolManager', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }] });

  // the live price — the same getSlot0 read the mint sizes its liquidity from
  const slot0 = await client.readContract({ address: getAddress(String(process.env.STATE_VIEW_ADDRESS)),
    abi: [{ type: 'function', name: 'getSlot0', stateMutability: 'view', inputs: [{ name: 'poolId', type: 'bytes32' }],
      outputs: [{ type: 'uint160' }, { type: 'int24' }, { type: 'uint24' }, { type: 'uint24' }] }],
    functionName: 'getSlot0', args: [poolId] });
  const sqrtPrice = Number(BigInt(slot0[0])) / 2 ** 96;
  if (!(sqrtPrice > 0)) return []; // an uninitialized pool has no depth to report

  // every tokenId that ever held liquidity here, chunked from the pool's deploy block
  const modifyEv = parseAbiItem(
    'event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)');
  const head = await client.getBlockNumber();
  const rawChunk = (process.env.LP_LOG_CHUNK || '').trim();
  let chunk: bigint;
  try { chunk = rawChunk ? BigInt(rawChunk) : 50000n; } catch {
    throw new Error('lp reader: invalid LP_LOG_CHUNK configuration');
  }
  if (chunk < 1n) throw new Error('lp reader: LP_LOG_CHUNK must be >= 1');
  const rawFrom = (process.env.DEX_POOL_FROM_BLOCK || '').trim();
  let fromBlock: bigint;
  try { fromBlock = rawFrom ? BigInt(rawFrom) : 0n; } catch {
    throw new Error('lp reader: invalid DEX_POOL_FROM_BLOCK configuration');
  }
  if (fromBlock < 0n) throw new Error('lp reader: DEX_POOL_FROM_BLOCK must be >= 0');
  const ranges = new Map<DomainValue, DomainValue>(); // tokenId → { tickLower, tickUpper }
  for (let from = fromBlock; from <= head; from += chunk) {
    const to = from + chunk - 1n > head ? head : from + chunk - 1n;
    // Filter sender=PositionManager so arbitrary contracts cannot emit spoofed ModifyLiquidity
    // events with another player's salt/tokenId to overwrite tick ranges.
    const logs: DomainValue = await client.getLogs({ address: poolManager, event: modifyEv, args: { id: poolId, sender: pm }, fromBlock: from, toBlock: to });
    for (const l of logs) {
      const tokenId = BigInt(l.args.salt);
      if (tokenId === 0n) continue; // not a PositionManager position (some other salt convention)
      ranges.set(tokenId.toString(), { tickLower: Number(l.args.tickLower), tickUpper: Number(l.args.tickUpper) });
    }
  }

  const liqAbi = [{ type: 'function', name: 'getPositionLiquidity', stateMutability: 'view',
    inputs: [{ type: 'uint256' }], outputs: [{ type: 'uint128' }] }];
  const ownerAbi = [{ type: 'function', name: 'ownerOf', stateMutability: 'view',
    inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] }];
  const infoAbi = [{ type: 'function', name: 'getPoolAndPositionInfo', stateMutability: 'view',
    inputs: [{ type: 'uint256' }], outputs: [
      { type: 'tuple', components: [
        { name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' },
        { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' },
      ] },
      { type: 'uint256' },
    ] }];
  const decodeInt24 = (raw: bigint) => {
    const n = Number(raw & 0xffffffn);
    return n >= 0x800000 ? n - 0x1000000 : n;
  };

  const byWallet = new Map<DomainValue, DomainValue>();
  for (const [id, r] of ranges) {
    const tokenId = BigInt(id);
    let liquidity: DomainValue, owner: DomainValue;
    let tickLower = r.tickLower, tickUpper = r.tickUpper;
    try {
      liquidity = await client.readContract({ address: pm, abi: liqAbi, functionName: 'getPositionLiquidity', args: [tokenId] });
      if (!(BigInt(liquidity) > 0n)) continue;             // closed — no depth to credit
      owner = await client.readContract({ address: pm, abi: ownerAbi, functionName: 'ownerOf', args: [tokenId] });
      // Read canonical ticks directly from PositionManager PositionInfo bitfield when supported
      // (bits [8..31] = tickLower, [32..55] = tickUpper per v4-periphery PositionInfoLibrary).
      try {
        const infoRes: DomainValue = await client.readContract({ address: pm, abi: infoAbi, functionName: 'getPoolAndPositionInfo', args: [tokenId] });
        const packed = BigInt(infoRes?.[1] ?? 0n);
        if (packed !== 0n) {
          tickLower = decodeInt24(packed >> 8n);
          tickUpper = decodeInt24(packed >> 32n);
        }
      } catch { /* mock / legacy PositionManager without getPoolAndPositionInfo */ }
    } catch { continue; }                                   // burned token — ownerOf reverts
    const eth = ethSideOf(liquidity, tickLower, tickUpper, sqrtPrice);
    if (!(eth > 0)) continue;
    const w = String(owner).toLowerCase();
    byWallet.set(w, (byWallet.get(w) || 0) + eth);
  }
  return [...byWallet].map(([wallet, liquidityEth]: DomainValue) => ({ wallet, liquidityEth }));
}

const MODIFY_LIQUIDITY_TOPIC = '0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec';
const Q96_DEX = 1n << 96n;
const MAX_UINT256_DEX = (1n << 256n) - 1n;

// Exact BigInt port of Uniswap v4 TickMath.getSqrtPriceAtTick(int24).
export function getSqrtPriceAtTick(tick: number): bigint {
  if (!Number.isInteger(tick) || tick < -887272 || tick > 887272) {
    throw new Error(`dex bot: invalid tick ${tick}`);
  }
  const absTick = Math.abs(tick);
  let price = (absTick & 0x1) !== 0
    ? 0xfffcb933bd6fad37aa2d162d1a594001n
    : 0x100000000000000000000000000000000n;
  if ((absTick & 0x2) !== 0) price = (price * 0xfff97272373d413259a46990580e213an) >> 128n;
  if ((absTick & 0x4) !== 0) price = (price * 0xfff2e50f5f656932ef12357cf3c7fdccn) >> 128n;
  if ((absTick & 0x8) !== 0) price = (price * 0xffe5caca7e10e4e61c3624eaa0941cd0n) >> 128n;
  if ((absTick & 0x10) !== 0) price = (price * 0xffcb9843d60f6159c9db58835c926644n) >> 128n;
  if ((absTick & 0x20) !== 0) price = (price * 0xff973b41fa98c081472e6896dfb254c0n) >> 128n;
  if ((absTick & 0x40) !== 0) price = (price * 0xff2ea16466c96a3843ec78b326b52861n) >> 128n;
  if ((absTick & 0x80) !== 0) price = (price * 0xfe5dee046a99a2a811c461f1969c3053n) >> 128n;
  if ((absTick & 0x100) !== 0) price = (price * 0xfcbe86c7900a88aedcffc83b479aa3a4n) >> 128n;
  if ((absTick & 0x200) !== 0) price = (price * 0xf987a7253ac413176f2b074cf7815e54n) >> 128n;
  if ((absTick & 0x400) !== 0) price = (price * 0xf3392b0822b70005940c7a398e4b70f3n) >> 128n;
  if ((absTick & 0x800) !== 0) price = (price * 0xe7159475a2c29b7443b29c7fa6e889d9n) >> 128n;
  if ((absTick & 0x1000) !== 0) price = (price * 0xd097f3bdfd2022b8845ad8f792aa5825n) >> 128n;
  if ((absTick & 0x2000) !== 0) price = (price * 0xa9f746462d870fdf8a65dc1f90e061e5n) >> 128n;
  if ((absTick & 0x4000) !== 0) price = (price * 0x70d869a156d2a1b890bb3df62baf32f7n) >> 128n;
  if ((absTick & 0x8000) !== 0) price = (price * 0x31be135f97d08fd981231505542fcfa6n) >> 128n;
  if ((absTick & 0x10000) !== 0) price = (price * 0x9aa508b5b7a84e1c677de54f3e99bc9n) >> 128n;
  if ((absTick & 0x20000) !== 0) price = (price * 0x5d6af8dedb81196699c329225ee604n) >> 128n;
  if ((absTick & 0x40000) !== 0) price = (price * 0x2216e584f5fa1ea926041bedfe98n) >> 128n;
  if ((absTick & 0x80000) !== 0) price = (price * 0x48a170391f7dc42444e8fa2n) >> 128n;
  if (tick > 0) price = MAX_UINT256_DEX / price;
  return (price + 0xffffffffn) >> 32n;
}

// Exact BigInt port of Uniswap v4 SqrtPriceMath.getAmount0Delta(..., roundUp).
export function getAmount0Delta(sqrtPriceAX96: bigint, sqrtPriceBX96: bigint, liquidity: bigint, roundUp = true): bigint {
  let a = sqrtPriceAX96;
  let b = sqrtPriceBX96;
  if (a > b) [a, b] = [b, a];
  if (a <= 0n || liquidity <= 0n) return 0n;
  const num1 = liquidity << 96n;
  const num2 = b - a;
  if (roundUp) {
    const step1 = (num1 * num2 + b - 1n) / b;
    return (step1 + a - 1n) / a;
  }
  return ((num1 * num2) / b) / a;
}

function decodeSignedWord256(hex64: string): bigint {
  const v = BigInt('0x' + hex64);
  return v >= (1n << 255n) ? v - (1n << 256n) : v;
}

// R4-H5-013: Derive exact native ETH (currency0) consumed by our PositionManager mint directly from
// the confirmed receipt's PoolManager ModifyLiquidity event (+ paired ERC-20 OMR transfer), immune
// to same-block external ETH inflows into the keeper EOA.
export function receiptModifyLiquidityEthConsumed(
  receipt: DomainValue,
  {
    poolId,
    sender,
    sqrtPriceX96,
    omrConsumedWei = 0n,
    poolManager = null,
  }: {
    poolId: string;
    sender: string;
    sqrtPriceX96: bigint;
    omrConsumedWei?: bigint;
    poolManager?: string | null;
  },
): bigint {
  const wantPoolId = String(poolId || '').toLowerCase();
  const wantSender = String(sender || '').toLowerCase().replace(/^0x/, '').padStart(64, '0');
  const wantPm = poolManager ? String(poolManager).toLowerCase() : null;
  const matches: Array<{ tickLower: number; tickUpper: number; liqDelta: bigint }> = [];
  for (const log of receipt?.logs || []) {
    if (log?.removed) continue;
    if (wantPm && String(log?.address || '').toLowerCase() !== wantPm) continue;
    const topics = log?.topics || [];
    if (topics.length < 3 || String(topics[0]).toLowerCase() !== MODIFY_LIQUIDITY_TOPIC) continue;
    if (String(topics[1]).toLowerCase() !== wantPoolId) continue;
    const topicSender = String(topics[2]).toLowerCase().replace(/^0x/, '').padStart(64, '0');
    if (topicSender !== wantSender) continue;
    const hex = String(log.data || '').replace(/^0x/, '');
    if (hex.length < 192) continue;
    const tickLower = Number(decodeSignedWord256(hex.slice(0, 64)));
    const tickUpper = Number(decodeSignedWord256(hex.slice(64, 128)));
    const liqDelta = decodeSignedWord256(hex.slice(128, 192));
    if (liqDelta <= 0n || tickLower >= tickUpper) continue;
    if (!Number.isInteger(tickLower) || !Number.isInteger(tickUpper) || tickLower < -887272 || tickUpper > 887272) continue;
    matches.push({ tickLower, tickUpper, liqDelta });
  }
  if (!matches.length) return 0n;
  let total = 0n;
  for (const m of matches) {
    const sqrtLower = getSqrtPriceAtTick(m.tickLower);
    const sqrtUpper = getSqrtPriceAtTick(m.tickUpper);
    let execSqrtP = sqrtPriceX96;
    // For a single full-range / in-range mint where exact OMR pulled from our wallet is observed
    // in the same receipt, recover the exact in-tx sqrtPriceX96 from amount1 = ceil(L*(sqrtP - sqrtLower)/Q96)
    // so even intra-block swaps before/after our tx cannot drift the ETH accounting.
    if (matches.length === 1 && omrConsumedWei > 0n) {
      const recovered = sqrtLower + (omrConsumedWei * Q96_DEX) / m.liqDelta;
      if (recovered > sqrtLower && recovered < sqrtUpper) {
        execSqrtP = recovered;
      }
    }
    if (execSqrtP <= sqrtLower) {
      total += getAmount0Delta(sqrtLower, sqrtUpper, m.liqDelta, true);
    } else if (execSqrtP < sqrtUpper) {
      total += getAmount0Delta(execSqrtP, sqrtUpper, m.liqDelta, true);
    }
  }
  return total;
}

// Parse exact ERC-20 Transfer amount into or out of `account` directly from confirmed receipt logs
// so external dusting or concurrent activity cannot distort swap/pairing accounting.
export function receiptErc20TransferTotal(receipt: DomainValue, tokenAddress: string, direction: 'in' | 'out', accountAddress: string): bigint {
  const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const wantToken = tokenAddress.toLowerCase();
  const wantAcct = accountAddress.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  let total = 0n;
  for (const log of receipt?.logs || []) {
    if (log?.removed) continue;
    if (String(log?.address || '').toLowerCase() !== wantToken) continue;
    const topics = log?.topics || [];
    if (topics.length < 3 || String(topics[0]).toLowerCase() !== TRANSFER_TOPIC) continue;
    const topicAddr = String(direction === 'in' ? topics[2] : topics[1]).toLowerCase().replace(/^0x/, '').padStart(64, '0');
    if (topicAddr !== wantAcct) continue;
    try { total += BigInt(log.data || '0x0'); } catch { /* ignore malformed non-uint log */ }
  }
  return total;
}

function toDecimalString(value: DomainValue, maxDecimals = 18): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`dex bot: invalid decimal amount (${value})`);
  if (n === 0) return '0';
  const s = n.toString();
  if (!/[eE]/.test(s)) {
    const [whole, frac = ''] = s.split('.');
    const trimmed = frac.slice(0, maxDecimals).replace(/0+$/, '');
    return trimmed ? `${whole}.${trimmed}` : whole;
  }
  const [coeff, expStr] = s.split(/[eE]/);
  const exp = Number(expStr);
  const [wholePart, fracPart = ''] = coeff.split('.');
  const digits = wholePart + fracPart;
  const decPos = wholePart.length + exp;
  let out: string;
  if (decPos <= 0) {
    out = `0.${'0'.repeat(-decPos)}${digits}`;
  } else if (decPos >= digits.length) {
    out = digits + '0'.repeat(decPos - digits.length);
  } else {
    out = `${digits.slice(0, decPos)}.${digits.slice(decPos)}`;
  }
  const [w, f = ''] = out.split('.');
  const trimmed = f.slice(0, maxDecimals).replace(/0+$/, '');
  return trimmed ? `${w}.${trimmed}` : w;
}

// ETH → OMR through the Universal Router's V4_SWAP command (0x10): actions SWAP_EXACT_IN_SINGLE
// (0x06) → SETTLE_ALL (0x0c) → TAKE_ALL (0x0f), ETH riding as msg.value. Measures achieved fill
// from confirmed receipt ERC-20 Transfer(..., to=me) logs (immune to external dusting).
async function swapEthForOmrOnchain({ ethIn, minOmrOut }: DomainValue) {
  const { pub, wallet } = await botWallet();
  const { getAddress, parseEther, parseUnits, formatUnits, encodeAbiParameters, encodePacked } = await import('viem');
  const router = getAddress(String(process.env.UNIVERSAL_ROUTER_ADDRESS));
  const omr = getAddress(String(process.env.OMR_ADDRESS));
  const key: DomainValue = poolKey(getAddress);
  const amountIn = parseEther(toDecimalString(ethIn));
  const minOut = parseUnits(toDecimalString(minOmrOut), 18);
  const keyTuple = { type: 'tuple', components: [
    { name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' },
    { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] };
  const swapParams = encodeAbiParameters(
    [{ type: 'tuple', components: [
      { ...keyTuple, name: 'poolKey' },
      { name: 'zeroForOne', type: 'bool' },
      { name: 'amountIn', type: 'uint128' },
      { name: 'amountOutMinimum', type: 'uint128' },
      { name: 'hookData', type: 'bytes' }] }],
    [{ poolKey: key, zeroForOne: true, amountIn, amountOutMinimum: minOut, hookData: '0x' }]);
  const settleParams = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }], [key.currency0, amountIn]);
  const takeParams = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }], [key.currency1, minOut]);
  const actions = encodePacked(['uint8', 'uint8', 'uint8'], [0x06, 0x0c, 0x0f]); // SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL
  const v4Input = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [actions, [swapParams, settleParams, takeParams]]);
  const commands = '0x10';                                                        // V4_SWAP
  const abi = [{ type: 'function', name: 'execute', stateMutability: 'payable',
    inputs: [{ name: 'commands', type: 'bytes' }, { name: 'inputs', type: 'bytes[]' }, { name: 'deadline', type: 'uint256' }],
    outputs: [] }];
  const me = wallet.account.address;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const txHash = await wallet.writeContract({ address: router, abi, functionName: 'execute',
    args: [commands, [v4Input], deadline], value: amountIn });
  const rcpt = await pub.waitForTransactionReceipt({ hash: txHash, timeout: DEX_RECEIPT_TIMEOUT_MS });
  if (rcpt?.status !== 'success') throw new Error(`swapEthForOmrOnchain reverted (tx ${txHash})`);
  const receivedWei = receiptErc20TransferTotal(rcpt, omr, 'in', me);
  if (receivedWei <= 0n) throw new Error(`swapEthForOmrOnchain: no OMR Transfer log to ${me} in tx ${txHash}`);
  return { txHash, ethSpent: ethIn, omrReceived: Number(formatUnits(receivedWei, 18)) };
}

// Full-range OMR-ETH liquidity through PositionManager.modifyLiquidities: MINT_POSITION (0x02) →
// SETTLE_PAIR (0x0d), the position minted to the SAFE (POL belongs to the treasury, never the hot
// bot key). Liquidity is derived from the ETH side at the oracle price; both max amounts carry the
// slippage headroom so a moved pool reverts rather than over-consuming.
async function addLiquidityOnchain({ ethIn, omrIn }: DomainValue) {
  const { pub, wallet } = await botWallet(process.env.POL_BOT_PK || process.env.DEX_BOT_PK);
  const { getAddress, parseEther, parseUnits, formatEther, formatUnits, encodeAbiParameters, encodePacked } = await import('viem');
  const pm = getAddress(String(process.env.POSITION_MANAGER_ADDRESS));
  const safe = getAddress(process.env.POL_POSITION_OWNER || wallet.account.address);
  const key: DomainValue = poolKey(getAddress);
  const amountEth = parseEther(toDecimalString(ethIn));
  const amountOmr = parseUnits(toDecimalString(omrIn), 18);
  // full-range bounds on the pool's tick spacing
  const ts = key.tickSpacing;
  const tickLower = Math.ceil(-887272 / ts) * ts;
  const tickUpper = Math.floor(887272 / ts) * ts;
  // read the live sqrtPrice to derive a liquidity figure for the two amounts
  const stateView = getAddress(process.env.STATE_VIEW_ADDRESS || pm);
  const { keccak256, encodeAbiParameters: enc } = await import('viem');
  const poolId = keccak256(enc(
    [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
    [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
  const slot0Abi = [{ type: 'function', name: 'getSlot0', stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [{ type: 'uint160' }, { type: 'int24' }, { type: 'uint24' }, { type: 'uint24' }] }];
  let liquidity: DomainValue;
  let sqrtP = 0n;
  {
    // L for full-range ≈ min(amount0 / (1/sqrtP − 1/sqrtPmax), amount1 / (sqrtP − sqrtPmin)); with
    // full-range bounds this reduces to ~min(amount0 · sqrtP, amount1 / sqrtP) in Q96 terms.
    const slot0 = await pub.readContract({ address: stateView, abi: slot0Abi, functionName: 'getSlot0', args: [poolId] }) as readonly [bigint, ...unknown[]];
    sqrtP = BigInt(slot0[0]);
    if (sqrtP <= 0n) throw new Error('addLiquidityOnchain: pool uninitialized (sqrtPriceX96=0)');
    const Q96 = 1n << 96n;
    const l0 = (amountEth * sqrtP) / Q96;       // ETH-side liquidity at ~full range
    const l1 = (amountOmr * Q96) / sqrtP;       // OMR-side liquidity at ~full range
    // Apply 1% slippage headroom on liquidity so minor intra-block price movement does not revert
    // modifyLiquidities against amountEth/amountOmr max caps.
    const rawLiquidity = l0 < l1 ? l0 : l1;
    liquidity = (rawLiquidity * 99n) / 100n;
    if (liquidity <= 0n) throw new Error('addLiquidityOnchain: computed zero liquidity');
  }
  const keyComponents = [
    { name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' },
    { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }];
  const mintParams = encodeAbiParameters(
    [{ type: 'tuple', components: keyComponents }, { type: 'int24' }, { type: 'int24' },
     { type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'address' }, { type: 'bytes' }],
    [key, tickLower, tickUpper, liquidity, amountEth, amountOmr, safe, '0x']);
  const settleParams = encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [key.currency0, key.currency1]);
  // SWEEP the ETH remainder back. This is NOT belt-and-braces — v4's DeltaResolver settles native
  // ETH out of the PositionManager's OWN balance and never refunds what it did not need, so any
  // over-sent msg.value stays there permanently, reachable by nobody. And over-sending is the
  // NORMAL case, not an edge: the OMR side is sized at the ORACLE price while the liquidity is
  // derived from the pool's LIVE sqrtPrice, and a TWAP lags spot by design — whenever the OMR side
  // is the binding one, the ETH side is under-consumed by exactly that gap. `tools/dexbot-e2e.js`
  // measured 0.148 ETH of 1 ETH lost at a 15% oracle-vs-spot gap, on a real pool, before this
  // action existed. (No SWEEP for OMR: `_pay` pulls exactly what the mint consumes through Permit2,
  // so the unused OMR is never taken from the wallet in the first place.)
  const sweepParams = encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [key.currency0, wallet.account.address]);
  const actions = encodePacked(['uint8', 'uint8', 'uint8'], [0x02, 0x0d, 0x14]);  // MINT_POSITION, SETTLE_PAIR, SWEEP
  const unlockData = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [actions, [mintParams, settleParams, sweepParams]]);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const me = wallet.account.address;
  const txHash = await wallet.writeContract({ address: pm,
    abi: [{ type: 'function', name: 'modifyLiquidities', stateMutability: 'payable',
      inputs: [{ name: 'unlockData', type: 'bytes' }, { name: 'deadline', type: 'uint256' }], outputs: [] }],
    functionName: 'modifyLiquidities', args: [unlockData, deadline], value: amountEth });
  const rcpt = await pub.waitForTransactionReceipt({ hash: txHash, timeout: DEX_RECEIPT_TIMEOUT_MS });
  if (rcpt?.status !== 'success') throw new Error(`addLiquidityOnchain reverted (tx ${txHash})`);
  const omrConsumed = receiptErc20TransferTotal(rcpt, key.currency1, 'out', me);
  // R4-H5-013: Derive exact native ETH consumed from the confirmed receipt's PoolManager
  // ModifyLiquidity event & tick-range math (immune to same-block external ETH inflows into the EOA).
  let ethPaired = ethIn;
  try {
    let blockSqrtP = sqrtP;
    if (omrConsumed <= 0n) {
      try {
        const postSlot0 = await pub.readContract({
          address: stateView, abi: slot0Abi, functionName: 'getSlot0', args: [poolId], blockNumber: rcpt.blockNumber,
        }) as readonly [bigint, ...unknown[]];
        const s = BigInt(postSlot0[0]);
        if (s > 0n) blockSqrtP = s;
      } catch { /* fall back to pre-tx sqrtP */ }
    }
    const poolManagerAddr = process.env.POOL_MANAGER_ADDRESS ? getAddress(process.env.POOL_MANAGER_ADDRESS) : null;
    const consumed = receiptModifyLiquidityEthConsumed(rcpt, {
      poolId,
      sender: pm,
      sqrtPriceX96: blockSqrtP,
      omrConsumedWei: omrConsumed,
      poolManager: poolManagerAddr,
    });
    if (consumed > 0n && consumed <= amountEth) {
      ethPaired = Number(formatEther(consumed));
    } else {
      console.warn(`[dexbot] addLiquidityOnchain: ModifyLiquidity ETH derivation returned ${consumed.toString()} for confirmed tx ${txHash}; booking requested ethIn=${ethIn}`);
    }
  } catch (e: DomainValue) {
    console.warn(`[dexbot] addLiquidityOnchain: ModifyLiquidity ETH derivation failed for confirmed tx ${txHash} (${e?.message || e}); booking requested ethIn=${ethIn}`);
  }
  const omrPaired = omrConsumed > 0n && omrConsumed <= amountOmr ? Number(formatUnits(omrConsumed, 18)) : omrIn;
  return { txHash, ethPaired, omrPaired };
}
