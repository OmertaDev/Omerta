import type { DbPool, DomainValue, PoolClientLike } from './types.ts';
// §11 chain-event sync — the reliable replacement for raw `watchEvent` (audit F2/F3).
//
// Two failure modes it closes: (F3) a fee paid while the worker was down was never credited
// because watchEvent starts at head with no memory — a player loses real ETH; (F2) a reorged
// `Claimed` freed reserve the backend then over-signed against, because watchEvent has no
// confirmation depth. This module instead POLLS getLogs over a persisted block cursor, always
// staying `confirmations` behind head, so downtime backfills and a shallow reorg is never acted
// on. recordFeePayment / markClaimed are idempotent (nonce / claimed PK), so reprocessing an
// overlapping range on restart is a harmless no-op — the cursor advance need not be atomic.
//
// The chain specifics (viem getLogs + ABI decode) live in a `source` adapter the caller passes,
// so the cursor / confirmation / idempotency logic here is unit-testable with a mock source.
import { recordFeePayment } from './fees.ts';
import { recordStorePurchase, skuFromChainId } from './store.ts';
import { recordBond } from './bonds.ts';
import { recordHarvestFee } from './treasury.ts';
import { confirmStockDelivered, tokenDecimals } from './stockdeliver.ts';
import { markClaimed, reimportItem, markDeedExtracted, reimportDeed, recordDeedTransfer, recordDynastyMint, recordDynastyTransfer, recordOmrDeposit } from './chain.ts';
import { alertDrift } from './invariants.ts';
import { reportUnhandledError } from './observability.ts';

const rawDefaultConfirmations = process.env.CHAIN_CONFIRMATIONS;
const parsedDefaultConfirmations = rawDefaultConfirmations == null || String(rawDefaultConfirmations).trim() === ''
  ? 5
  : Number(rawDefaultConfirmations);
export const DEFAULT_CONFIRMATIONS = Number.isSafeInteger(parsedDefaultConfirmations) && parsedDefaultConfirmations >= 0
  ? parsedDefaultConfirmations
  : 5;

export function isRpcRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as Record<string, unknown>;
  const cause = (e.cause && typeof e.cause === 'object' ? e.cause : null) as Record<string, unknown> | null;
  if (Number(e.code) === 429 || Number(e.status) === 429) return true;
  if (cause && (Number(cause.code) === 429 || Number(cause.status) === 429)) return true;
  const text = `${String(e.details || '')} ${String(e.shortMessage || '')} ${String(e.message || '')} ${String(cause?.message || '')}`;
  return /rate\s*limit|too many requests|\b429\b/i.test(text);
}

// Wrap a watcher source for one worker syncTick so all 13 event streams share a single
// eth_blockNumber RPC call instead of issuing 13 redundant head reads back-to-back.
export function createTickSource<T extends { head: () => Promise<bigint | number> }>(source: T): T {
  let pendingHead: Promise<bigint | number> | null = null;
  const cachedHead = () => {
    if (!pendingHead) {
      pendingHead = Promise.resolve()
        .then(() => source.head())
        .catch((err) => {
          pendingHead = null;
          throw err;
        });
    }
    return pendingHead;
  };
  return Object.assign(Object.create(Object.getPrototypeOf(source)), source, { head: cachedHead }) as T;
}

// (red-team R14 F2) Per-log isolation. recordFeePayment throws on a DETERMINISTIC data fault
// (bad_fee_kind / bad_payer / bad_nonce) BEFORE its idempotency txn — a single malformed log
// would then throw every tick, the cursor would never advance, and every legit fee behind it
// would be permanently stuck (a DoS on the whole fee pipeline). Skip a poison log (it can never
// succeed) but RE-THROW a transient error (a DB timeout / serialization failure) so the cursor
// does NOT advance and the block window re-scans idempotently next tick — never losing a real fee.
// (red-team R31 F3) The set is the CLASS, not one stream's list — and it had only ever been grown
// for the stream that prompted it. `syncHarvestFees`' own comment already promised this protection
// ("a deterministically poison log is skipped so the cursor is not stalled forever by one bad row")
// while `recordHarvestFee`'s codes sat outside the set, so the promise was false: reproduced with a
// dust harvest whose fee rounds to zero — `amount` re-threw every tick, the cursor never moved off
// 0, the GOOD fee behind it was never booked, and the Bank's revenue (which is the city leg's
// budget) stopped permanently with nothing but a repeating log line. Every code below is a fault in
// the LOG's own data: it cannot succeed on any retry, so re-scanning forever only blocks the good
// events queued behind it. `test/audit-r3-f2.js` enforces that every pre-tx GameError code thrown
// by a watcher recorder is explicitly classified below as poison, quarantined, or fail-closed waiver.
export const WATCHER_POISON_CODES: ReadonlySet<string> = new Set([
  'bad_fee_kind', 'bad_payer', 'bad_nonce', 'bad_amount',   // recordFeePayment / recordStorePurchase
  'min', 'discount', 'payout', 'tx_hash',                   // recordBond
  'ref', 'asset', 'amount',                                 // recordHarvestFee
  'delivery_id', 'tx', 'units',                             // confirmStockDelivered
  'bad_deposit_ref', 'bad_depositor', 'bad_deposit_amount', // recordOmrDeposit (unlinked deposits park for reconcile)
]);

// Deterministic routing anomalies on real-ETH payments are quarantined durably via alertDrift +
// Sentry before advancing the cursor so neither paid routing errors nor subsequent legit fees are lost.
export const WATCHER_QUARANTINE_CODES: ReadonlySet<string> = new Set([
  'bad_routing', // recordFeePayment
]);

// Codes that intentionally hold the cursor fail-closed for human review or are mod/simulate-only.
export const WATCHER_FAIL_CLOSED_WAIVERS: ReadonlySet<string> = new Set([
  'retired', 'bad_sku', 'unknown_sku', // syncStorePaidEvents / recordStorePurchase
  'price', 'over_capacity',            // recordBond (mod/simulate-only; bypassed on watcher onchainPayout path)
]);

async function isolate(label: DomainValue, apply: DomainValue) {
  try { await apply(); return true; }
  catch (e: DomainValue) {
    if (WATCHER_POISON_CODES.has(e?.code)) { console.error(`watcher: skipping poison ${label} log (${e.code})`, e.message); return false; }
    throw e; // transient — stop the tick, do NOT advance the cursor
  }
}

// ── THE MARKET'S DECIMALS COME FROM THE CHAIN, NOT FROM CONFIG ───────────────────────────────────
// `ALCHEMIST_ASSET_DECIMALS` used to supply this and defaulted to 6. Both Bank contracts derive their
// own `scale` by reading `decimals()` off the token in their CONSTRUCTORS — so an env value was a
// second, unchecked copy of a number the chain already knows, and the failure it enables is silent:
// an 18-decimal market deployed without setting it books every harvest fee 1e12 too large, the
// family-buyback keeper's per-currency budget inherits the same wrong unit, and the ledger stays
// internally consistent while disagreeing with reality. No invariant can see that, because every
// figure it compares is denominated in the same wrong unit. It is the `DEX_POOL_FEE` class — a
// config error no prover can catch — and the answer to that class is to DELETE THE CONFIG.
//
// Resolved once and cached (the value is immutable on-chain: `Alchemist.asset` and the token's own
// decimals are both fixed at deploy). A read failure THROWS rather than falling back, and that is
// the load-bearing half: a fallback would reintroduce exactly the guessed number being removed. The
// throw is transient by the `isolate` contract, so the tick stops and the cursor holds — booking
// nothing beats booking an amount in a unit we could not confirm.
const ASSET_ABI = [{ type: 'function', name: 'asset', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }];
const DECIMALS_ABI = [{ type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] }];
export function makeAssetDecimals(client: DomainValue, alchemistAddress: DomainValue) {
  let cached: DomainValue = null;
  return async () => {
    if (cached !== null) return cached;
    const asset = await client.readContract({ address: alchemistAddress, abi: ASSET_ABI, functionName: 'asset' });
    const d = Number(await client.readContract({ address: asset, abi: DECIMALS_ABI, functionName: 'decimals' }));
    // mirrors the contracts' own `require(d <= 18)`: a token outside that range is one whose `scale`
    // the market could not have been constructed against, so the amount is not interpretable.
    if (!Number.isInteger(d) || d < 0 || d > 18) {
      throw new Error(`alchemist asset reports ${d} decimals — refusing to book a harvest fee in a unit we cannot trust`);
    }
    cached = d;
    return cached;
  };
}

export async function getCursor(pool: DbPool, stream: DomainValue, initIfMissing: DomainValue) {
  const row = (await pool.query('SELECT last_block FROM chain_cursor WHERE stream=$1', [stream])).rows[0];
  if (row) return Number(row.last_block);
  const seed = Number(initIfMissing || 0);
  await pool.query('INSERT INTO chain_cursor (stream, last_block) VALUES ($1,$2)', [stream, seed]);
  return seed;
}
async function setCursor(pool: DbPool, stream: DomainValue, block: DomainValue) {
  await pool.query(
    `INSERT INTO chain_cursor (stream, last_block) VALUES ($1,$2)
       ON CONFLICT (stream) DO UPDATE SET last_block=$2`, [stream, Math.floor(block)]);
}

// Compute the [from,to] window to scan this tick: everything after the cursor, up to
// `confirmations` blocks behind head and bounded by MAX_LOG_CHUNK so L2 RPC block-range limits
// never wedge ingestion after downtime. Returns null when there's nothing safe to process yet.
const MAX_LOG_CHUNK = Math.max(1, Number(process.env.WATCHER_MAX_LOG_CHUNK || 2000));
async function windowFor(
  pool: DbPool,
  source: DomainValue,
  stream: DomainValue,
  confirmations: DomainValue,
  startBlock: DomainValue,
  maxChunk = MAX_LOG_CHUNK,
  maxBlock: number | null = null,
) {
  const head = Number(await source.head());
  const conf = confirmations == null
    ? 0
    : (typeof confirmations === 'string' && confirmations.trim() === '' ? NaN : Number(confirmations));
  if (!Number.isSafeInteger(conf) || conf < 0) return null;
  const rawSafeHead = head - conf;
  if (!Number.isFinite(rawSafeHead) || rawSafeHead < 0) return null;
  const safeHead = maxBlock != null ? Math.min(rawSafeHead, maxBlock) : rawSafeHead;
  if (!Number.isFinite(safeHead) || safeHead < 0) return null;
  // first run with no cursor: seed at startBlock when configured (scanning from startBlock + 1),
  // or at safeHead when unset so a fresh deploy starts from chain tip.
  const explicitStart = startBlock != null ? Math.max(0, Math.floor(Number(startBlock))) : null;
  const seed = explicitStart != null ? explicitStart : safeHead;
  const cursor = await getCursor(pool, stream, seed);
  const from = cursor + 1;
  if (safeHead < from) return null;
  const rawChunk: unknown = maxChunk ?? MAX_LOG_CHUNK;
  const chunk = typeof rawChunk === 'string' && rawChunk.trim() === '' ? NaN : Math.floor(Number(rawChunk));
  if (!Number.isSafeInteger(chunk) || chunk < 1) throw new Error('watcher: invalid maxChunk');
  const to = Math.min(safeHead, from + chunk - 1);
  return { from, to, head };
}

// Sync fee payments: MintFeePaid / RespawnFeePaid → recordFeePayment (idempotent on nonce).
// `source.feeLogs(from,to)` returns normalized [{ kind:'mint'|'respawn', nonce, payer, amount, txHash, routing? }].
export async function syncFeeEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'fees', confirmations, opts.startBlock, opts.maxChunk);
  if (!w) return { processed: 0 };
  const logs = await source.feeLogs(w.from, w.to);
  let processed = 0;
  let quarantined = 0;
  for (const l of logs) {
    let ok = false;
    try {
      ok = await isolate('fee', () => recordFeePayment(pool, {
        nonce: l.nonce, kind: l.kind, payer: l.payer, amountWei: l.amount, txHash: l.txHash, routing: l.routing ?? null,
      }));
    } catch (e: unknown) {
      const code = (e as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && WATCHER_QUARANTINE_CODES.has(code)) {
        const safeRouting = l.routing != null
          ? JSON.parse(JSON.stringify(l.routing, (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)))
          : null;
        await alertDrift(pool, [{
          name: 'fee_routing_anomaly',
          reason: code,
          nonce: l.nonce,
          kind: l.kind,
          payer: l.payer,
          amountWei: l.amount != null ? String(l.amount) : null,
          txHash: l.txHash ?? null,
          routing: safeRouting,
          error: e instanceof Error ? e.message : String(e),
        }], 'fees');
        reportUnhandledError(e instanceof Error ? e : new Error(String(e)), {
          service: 'omerta-worker',
          surface: 'watcher-fees',
          job: 'syncFeeEvents',
        });
        quarantined++;
        continue;
      }
      throw e;
    }
    if (ok) processed++;
  }
  await setCursor(pool, 'fees', w.to);
  return quarantined ? { processed, quarantined, from: w.from, to: w.to } : { processed, from: w.from, to: w.to };
}

// Sync Claimed(nonce,…) → markClaimed (idempotent), staying `confirmations` behind head so a
// reorged claim can't prematurely free reserve. `source.claimedLogs(from,to)` → [{ nonce }].
export async function syncClaimedEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'claimed', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.claimedLogs(w.from, w.to);
  let processed = 0;
  // (red-team R19 F3) per-log isolation symmetry with syncFeeEvents — a deterministic-poison log is
  // skipped (can never succeed) while a transient error re-throws so the cursor doesn't advance past a
  // good log. markClaimed has little deterministic-throw surface today, but this closes the asymmetry.
  for (const l of logs) { if (await isolate('claimed', () => markClaimed(pool, Number(l.nonce)))) processed++; }
  await setCursor(pool, 'claimed', w.to);
  return { processed, from: w.from, to: w.to };
}

// Sync inbound ERC-20 $OMR deposits into the VoucherClaim reserve contract → recordOmrDeposit.
// `source.omrDepositLogs(from,to)` → [{ ref, sender, amount, txHash }].
export async function syncOmrDepositEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  if (typeof source?.omrDepositLogs !== 'function') return { processed: 0 };
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'omr_deposits', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.omrDepositLogs(w.from, w.to);
  let processed = 0, parked = 0;
  for (const l of logs) {
    let res: DomainValue = null;
    const ok = await isolate('omr_deposit', async () => {
      res = await recordOmrDeposit(pool, { ref: l.ref, sender: l.sender, amountWei: l.amount, txHash: l.txHash });
    });
    if (ok) {
      if (res?.parked) parked++;
      else processed++;
    }
  }
  await setCursor(pool, 'omr_deposits', w.to);
  return { processed, parked, from: w.from, to: w.to };
}

// Sync GearVault Redeemed(from, tokenId, amount) → reimportItem (Option A, NFT re-import). Stays
// `confirmations` behind head so a reorged burn can't leave a live in-game row behind (§3 guard). The
// event carries no nonce, so the ref is txHash:logIndex (the harvest-fee discipline); reimportItem is
// idempotent on it. `source.redeemedLogs(from,to)` → [{ ref, from, tokenId, amount, txHash }]. Dormant
// unless GEARVAULT_ADDRESS is set. Per-log isolation: a malformed/undecodable event is handled inside
// reimportItem (logged, no throw → cursor advances); a real DB fault re-throws → cursor holds, re-scan.
export async function syncRedeemedEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'redeemed', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.redeemedLogs(w.from, w.to);
  let processed = 0;
  for (const l of logs) {
    if (await isolate('redeemed', () => reimportItem(pool, { ref: l.ref, from: l.from, tokenId: l.tokenId, amount: l.amount }))) processed++;
  }
  await setCursor(pool, 'redeemed', w.to);
  return { processed, from: w.from, to: w.to };
}

// Sync StreetDeed Extracted(nonce, to, tokenId, name, district) → markDeedExtracted (deed minted
// on-chain: state 2→3, free the extractor to claim a new street). Idempotent (re-key by state). Its OWN
// cursor stream + address (STREET_DEED_ADDRESS), distinct from the OMR VoucherClaim `claimed` stream.
// Dormant unless STREET_DEED_ADDRESS is set. `source.deedExtractedLogs(from,to)` → [{ nonce, tokenId }].
export async function syncDeedExtractedEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'deed_extracted', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.deedExtractedLogs(w.from, w.to);
  let processed = 0;
  for (const l of logs) {
    if (await isolate('deed_extracted', () => markDeedExtracted(pool, { nonce: l.nonce, tokenId: l.tokenId }))) processed++;
  }
  await setCursor(pool, 'deed_extracted', w.to);
  return { processed, from: w.from, to: w.to };
}

// Sync StreetDeed Redeemed(from, tokenId) → reimportDeed (a deed burned back into the game: state 3→1
// on the burner's deedless account). The burn is the ownership proof (no server signature); the ref is
// txHash:logIndex (reimportDeed is idempotent on it). Its own cursor stream + address. Stays
// `confirmations` behind head (a reorged burn must not leave a live in-game deed). Dormant unless
// STREET_DEED_ADDRESS is set. `source.deedRedeemedLogs(from,to)` → [{ ref, from, tokenId }].
export async function syncDeedRedeemedEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'deed_redeemed', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.deedRedeemedLogs(w.from, w.to);
  let processed = 0;
  for (const l of logs) {
    if (await isolate('deed_redeemed', () => reimportDeed(pool, { ref: l.ref, from: l.from, tokenId: l.tokenId }))) processed++;
  }
  await setCursor(pool, 'deed_redeemed', w.to);
  return { processed, from: w.from, to: w.to };
}

// Sync StreetDeed Transfer(from, to, tokenId) → recordDeedTransfer (the SECONDARY MARKET stream:
// keep `onchain_owner` current so a deed sold on a marketplace stops being its extractor's stock
// delivery target, and put the sale on the deed's public legend). Its own cursor; recordDeedTransfer
// is replay-safe (IS DISTINCT FROM), so a re-scanned window is a no-op. Burns are skipped inside the
// recorder (the Redeemed stream owns them). Dormant unless STREET_DEED_ADDRESS is set.
// `source.deedTransferLogs(from,to)` → [{ from, to, tokenId }].
export async function syncDeedTransferEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  let maxBlock: number | null = null;
  if (opts.maxBlock != null) {
    const m = Math.floor(Number(opts.maxBlock));
    if (!Number.isSafeInteger(m) || m < 0) return { processed: 0 };
    maxBlock = m;
  } else {
    const cursorStream = opts.maxBlockFromCursor || (opts.clampToExtractedCursor ? 'deed_extracted' : null);
    if (cursorStream) {
      const curRow = (await pool.query('SELECT last_block FROM chain_cursor WHERE stream=$1', [String(cursorStream)])).rows[0];
      if (!curRow) return { processed: 0 };
      const m = Math.floor(Number(curRow.last_block));
      if (!Number.isSafeInteger(m) || m < 0) return { processed: 0 };
      maxBlock = m;
    }
  }
  const w = await windowFor(pool, source, 'deed_transfer', confirmations, opts.startBlock, opts.maxChunk, maxBlock);
  if (!w) return { processed: 0 };
  const logs = await source.deedTransferLogs(w.from, w.to);
  let processed = 0;
  for (const l of logs) {
    if (await isolate('deed_transfer', () => recordDeedTransfer(pool, {
      tokenId: l.tokenId, to: l.to, from: l.from, blockNumber: l.blockNumber, logIndex: l.logIndex,
    }))) processed++;
  }
  await setCursor(pool, 'deed_transfer', w.to);
  return { processed, from: w.from, to: w.to };
}

// Sync OmertaFees PackagePaid(payer, nonce, sku, amount) → recordStorePurchase (idempotent on nonce —
// the recordFeePayment twin, so the on-chain Store leg finally DELIVERS: a paid package credits its
// non-§10.4 entitlement, or parks for reconcileStore at SIWE link). The numeric sku reverses through
// skuFromChainId (uint256(keccak256(skuString)) — the StreetDeed tokenId convention). DELIBERATE
// cursor posture, per the recorded ingest decision: a RETIRED sku, an UNKNOWN sku id, or any other
// deterministic refusal on a REAL payment is NOT poison-skipped — the throw holds the cursor so a
// human looks (real money arrived for a package we no longer sell; the game must neither keep the
// ETH quietly nor grant a bound-bypassing credit). The cost — later payments queue behind it — is
// the accepted price of that alarm. Dormant unless OMERTA_FEES_ADDRESS is set.
// `source.storePaidLogs(from,to)` → [{ nonce, payer, skuId, amount, txHash }].
export async function syncStorePaidEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'store', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.storePaidLogs(w.from, w.to);
  let processed = 0;
  for (const l of logs) {
    if (await isolate('store', () => {
      const sku = skuFromChainId(l.skuId);
      if (!sku) { const e: DomainValue = new Error(`PackagePaid for an unknown sku id ${l.skuId} — held for a human`); e.code = 'unknown_sku'; throw e; }
      return recordStorePurchase(pool, { nonce: l.nonce, sku, payer: l.payer, amountWei: l.amount, txHash: l.txHash, routing: l.routing });
    })) processed++;
  }
  await setCursor(pool, 'store', w.to);
  return { processed, from: w.from, to: w.to };
}

// Sync DynastyNFT Minted(nonce, minter, tokenId) → recordDynastyMint (the token registry row; the
// account resolves from the minter's SIWE wallet). Idempotent on token_id. Dormant unless
// DYNASTY_NFT_ADDRESS is set. `source.dynastyMintedLogs(from,to)` → [{ nonce, minter, tokenId }].
export async function syncDynastyMintEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'dynasty_minted', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.dynastyMintedLogs(w.from, w.to);
  let processed = 0;
  for (const l of logs) {
    if (await isolate('dynasty_minted', () => recordDynastyMint(pool, { nonce: l.nonce, minter: l.minter, tokenId: l.tokenId }))) processed++;
  }
  await setCursor(pool, 'dynasty_minted', w.to);
  return { processed, from: w.from, to: w.to };
}

// Sync DynastyNFT Transfer(from, to, tokenId) → recordDynastyTransfer — THE PORTRAIT FREEZE stream:
// the first owner→owner transfer snapshots the bloodline's portrait row, so a sold portrait is a
// photograph rather than a window onto the seller's later play (the identity-NFT design's 2026-08-10
// correction). Replay-safe (owner compare + the frozen latch). Its own cursor. Dormant unless
// DYNASTY_NFT_ADDRESS is set. `source.dynastyTransferLogs(from,to)` → [{ from, to, tokenId }].
export async function syncDynastyTransferEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'dynasty_transfer', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.dynastyTransferLogs(w.from, w.to);
  let processed = 0;
  for (const l of logs) {
    if (await isolate('dynasty_transfer', () => recordDynastyTransfer(pool, {
      tokenId: l.tokenId, from: l.from, to: l.to, blockNumber: l.blockNumber, logIndex: l.logIndex,
    }))) processed++;
  }
  await setCursor(pool, 'dynasty_transfer', w.to);
  return { processed, from: w.from, to: w.to };
}

// (The afterSwap→Vig trade-fee stream is RETIRED — founder-directed 2026-08-11. Two hooks wanted
// one canonical pool and the four-slice sell tax won; the payer is deleted rather than dormant.
// See the retirement note in rules.tail.js. `'trade'` stays a declared VIG_SOURCE for history.)

// Sync THE BANK's HarvestFeeTaken(user, recipient, amount) → recordHarvestFee (source='harvest',
// idempotent on the log key, real-only). The event carries no nonce, so the ref is txHash:logIndex —
// the sell-tax discipline. Booked in the market's UNDERLYING, never mirrored into the ETH ledger:
// `rwa_revenue`'s sum IS the vault's `held` wall, so a USDC amount landing there would inflate the
// one number that bounds what players may be owed. Dormant unless ALCHEMIST_ADDRESS is set.
export async function syncHarvestFees(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'harvest', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.harvestFeeLogs(w.from, w.to);
  let processed = 0;
  // per-log isolation, symmetric with the fee/bond streams (red-team R19 F3): a deterministically
  // poison log is skipped so the cursor is not stalled forever by one bad row; a transient error
  // re-throws so the cursor does not advance past a good one.
  for (const l of logs) {
    if (await isolate('harvest', () => recordHarvestFee(pool, {
      ref: l.ref, asset: l.asset, amount: l.amount, payer: l.payer, txHash: l.txHash,
    }))) processed++;
  }
  await setCursor(pool, 'harvest', w.to);
  return { processed, from: w.from, to: w.to };
}

// Sync StockVault Delivered(deliveryId, token, to, units) → confirmStockDelivered (brokers §3.4): a
// staged stock delivery into a player's Street Deed TBA is now confirmed on-chain, so flip the row to
// 'delivered' + flip the allocation. The event carries only deliveryId (the reverse-map to
// epoch/account/ticker is the pre-staged row), so a Delivered log for a delivery this backend never
// staged (an out-of-band send) is a clean no-op. Idempotent on the deliveryId. Same cursor +
// confirmation-depth + per-log isolation. Dormant unless STOCK_VAULT_ADDRESS is set.
// `source.stockDeliveredLogs(from,to)` → [{ deliveryId, txHash }].
export async function syncStockDeliveredEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'stock_delivered', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.stockDeliveredLogs(w.from, w.to);
  let processed = 0;
  for (const l of logs) {
    if (await isolate('stock_delivered', () => confirmStockDelivered(pool, {
      deliveryId: l.deliveryId,
      txHash: l.txHash,
      ...(l.units !== undefined ? { units: l.units } : {}),
      ...(l.to !== undefined ? { to: l.to } : {}),
      ...(l.token !== undefined ? { token: l.token } : {}),
    }))) processed++;
  }
  await setCursor(pool, 'stock_delivered', w.to);
  return { processed, from: w.from, to: w.to };
}

// Sync Bonded(bondId, payer, nonce, principal, payout, toPol, toDev, toRwa, toVig) → recordBond (idempotent on
// nonce), booking the on-chain-AUTHORITATIVE payout + the FOUR-WAY split (the event carries no price/discount, so the
// watcher books what the contract actually did — the `onchainPayout` path in recordBond). Same cursor +
// confirmation-depth + per-log isolation discipline as the fee stream. Dormant unless OMERTA_BOND_ADDRESS
// is set. `source.bondLogs(from,to)` → [{ nonce, payer, principalEth, payoutOmr, polEth, devEth, rwaEth, vigEth, txHash }].
export async function syncBondEvents(pool: DbPool, source: DomainValue, opts: DomainValue = {}) {
  const confirmations = opts.confirmations ?? DEFAULT_CONFIRMATIONS;
  const w = await windowFor(pool, source, 'bonds', confirmations, opts.startBlock);
  if (!w) return { processed: 0 };
  const logs = await source.bondLogs(w.from, w.to);
  let processed = 0;
  // (red-team R19 F3) per-log isolation symmetry with syncFeeEvents — a deterministic-poison bond log
  // (bad_payer/bad_nonce/min/discount/payout) is skipped; a transient error re-throws so the cursor
  // doesn't advance past a good log. recordBond's tranche cap is BYPASSED on the on-chain path (the
  // chain already enforced it), so a real bond is never rejected here — the cursor can't stall on it.
  for (const l of logs) {
    if (await isolate('bond', () => recordBond(pool, {
      nonce: l.nonce, payer: l.payer, principalEth: l.principalEth,
      onchainPayout: l.payoutOmr, onchainPol: l.polEth, onchainDev: l.devEth, onchainRwa: l.rwaEth,
      onchainVig: l.vigEth, txHash: l.txHash,
    }))) processed++;
  }
  await setCursor(pool, 'bonds', w.to);
  return { processed, from: w.from, to: w.to };
}

// Build the viem-backed source adapter used in production (kept thin: the tested logic is above).
// Returns null unless a real RPC + the relevant contract addresses are configured.
export async function makeViemSource({ publicClient }: DomainValue = {}) {
  if (!publicClient && !process.env.CHAIN_RPC_URL) return null;
  const { createPublicClient, http, parseAbiItem, parseEventLogs, formatUnits } = await import('viem');
  const rpcTimeoutMs = Number.isFinite(Number(process.env.CHAIN_RPC_TIMEOUT_MS)) && Number(process.env.CHAIN_RPC_TIMEOUT_MS) > 0
    ? Number(process.env.CHAIN_RPC_TIMEOUT_MS)
    : 15_000;
  const client = publicClient || createPublicClient({ transport: http(process.env.CHAIN_RPC_URL, { timeout: rpcTimeoutMs }) });
  const feesAddr = process.env.OMERTA_FEES_ADDRESS;
  const claimAddr = process.env.VOUCHER_CLAIM_ADDRESS;
  const custodyAddr = process.env.OMR_CUSTODY_ADDRESS || claimAddr;
  const bondAddr = process.env.OMERTA_BOND_ADDRESS;    // the OmertaBond contract (Bonded events)
  const gearVaultAddr = process.env.GEARVAULT_ADDRESS; // GearVault (Redeemed events — NFT re-import)
  const streetDeedAddr = process.env.STREET_DEED_ADDRESS; // StreetDeed (Extracted/Redeemed — the deed NFT)
  const dynastyAddr = process.env.DYNASTY_NFT_ADDRESS;    // DynastyNFT (Minted/Transfer — the identity trophy)
  const alchAddr = process.env.ALCHEMIST_ADDRESS;      // THE BANK's Alchemist (HarvestFeeTaken)
  const stockVaultAddr = process.env.STOCK_VAULT_ADDRESS; // StockVault (Delivered — stock into a deed TBA)
  const alchAsset = process.env.ALCHEMIST_ASSET || 'USDC';       // the market's underlying symbol
  // The DECIMALS are read off the chain, not configured — see `makeAssetDecimals`. The SYMBOL stays
  // config because it is only a LABEL (the per-currency key the family-buyback budget is grouped by):
  // getting it wrong mislabels a bucket, where getting decimals wrong corrupts every amount in it.
  const alchDecimals = makeAssetDecimals(client, alchAddr);
  const mintEv = parseAbiItem('event MintFeePaid(address indexed payer, uint256 indexed nonce, uint256 amount)');
  const respawnEv = parseAbiItem('event RespawnFeePaid(address indexed payer, uint256 indexed nonce, uint256 amount)');
  const rerollEv = parseAbiItem('event RerollFeePaid(address indexed payer, uint256 indexed nonce, uint256 amount)');
  const claimedEv = parseAbiItem('event Claimed(uint256 indexed nonce, address indexed to, uint8 kind, uint256 amount, uint256 gearId)');
  const omrDepositedEv = parseAbiItem('event Deposited(address indexed payer, uint256 amount)');
  const packagePaidEv = parseAbiItem('event PackagePaid(address indexed payer, uint256 indexed nonce, uint256 indexed sku, uint256 amount)');
  const feeSplitEv = parseAbiItem('event FeeSplit(uint256 indexed nonce, uint256 toDev, uint256 toVig)');
  const nonMintRoutedEv = parseAbiItem('event NonMintFeeRouted(uint256 indexed nonce, address indexed router, uint256 gross)');
  const revenueRoutedEv = parseAbiItem('event RevenueRouted(uint256 indexed nonce, uint256 gross, address dev, uint256 toDev, address vig, uint256 toVig, address treasury, uint256 toTreasury, address community, uint256 toCommunity)');
  const harvestEv = parseAbiItem('event HarvestFeeTaken(address indexed user, address indexed recipient, uint256 assets)');
  const bondEv = parseAbiItem('event Bonded(uint256 indexed bondId, address indexed payer, uint256 indexed nonce, uint256 principal, uint256 payout, uint256 toPol, uint256 toDev, uint256 toRwa, uint256 toVig)');
  const redeemedEv = parseAbiItem('event Redeemed(address indexed from, uint256 indexed tokenId, uint256 amount)');
  const deedExtractedEv = parseAbiItem('event Extracted(uint256 indexed nonce, address indexed to, uint256 indexed tokenId, string name, string district)');
  const deedRedeemedEv = parseAbiItem('event Redeemed(address indexed from, uint256 indexed tokenId)');
  const erc721TransferEv = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)');
  const dynastyMintedEv = parseAbiItem('event Minted(uint256 indexed nonce, address indexed minter, uint256 indexed tokenId)');
  const deliveredEv = parseAbiItem('event Delivered(uint256 indexed deliveryId, address indexed token, address indexed to, uint256 units)');
  const range = (from: DomainValue, to: DomainValue) => ({ fromBlock: BigInt(from), toBlock: BigInt(to) });
  // wei / 1e18-decimal-OMR → ETH / in-game $OMR units, via viem's decimal-exact formatter (Number() alone
  // on a >2^53 wei bigint loses low-order digits; formatUnits keeps full precision, then recordBond round6's).
  const w18 = (v: DomainValue) => Number(formatUnits(v, 18));
  // FeeSplit is immutable on OmertaFees. Refuse ingestion before any cursor can advance
  // if the ledger would book a different Vig share from the ETH actually forwarded.
  let feeSplitChecked = false;
  const checkFeeSplit = async () => {
    if (feeSplitChecked) return;
    const { VIG_BPS } = await import('./vig.ts');
    const bps = await client.readContract({ address: feesAddr,
      abi: [{ type: 'function', name: 'vigBps', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] }],
      functionName: 'vigBps' });
    if (BigInt(VIG_BPS) !== bps) throw new Error('OmertaFees Vig split differs from VIG_BPS; fee indexing held for configuration correction.');
    let mintDevBps: DomainValue;
    try {
      mintDevBps = await client.readContract({ address: feesAddr,
        abi: [{ type: 'function', name: 'mintDevBps', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] }],
        functionName: 'mintDevBps' });
    } catch {
      throw new Error('OmertaFees mintDevBps is unavailable; fee indexing requires the 100% DEV_WALLET mint contract.');
    }
    if (mintDevBps !== 10000n) throw new Error('OmertaFees mint allocation is not 100% DEV_WALLET; fee indexing held for contract correction.');
    feeSplitChecked = true;
  };
  // A router can change between payments, even within one block. Use only the receipt for this
  // PackagePaid and the router address identified by OmertaFees for this particular nonce.
  const packageRouting = async (payment: DomainValue) => {
    const receipt = await client.getTransactionReceipt({ hash: payment.transactionHash });
    if (receipt.status !== 'success' || receipt.blockHash !== payment.blockHash || receipt.transactionHash !== payment.transactionHash)
      throw new Error('Package payment receipt is unavailable or changed block');
    const matching = (address: DomainValue, abi: DomainValue) => parseEventLogs({
      abi, logs: receipt.logs.filter((l: DomainValue) => l.address.toLowerCase() === address.toLowerCase()),
    }).filter((l: DomainValue) => l.args.nonce === payment.args.nonce);
    const bindings = matching(feesAddr, [feeSplitEv, nonMintRoutedEv]);
    if (bindings.length !== 1) throw new Error('Package receipt has missing or ambiguous fee routing');
    const [binding]: DomainValue = bindings;
    if (binding.eventName === 'FeeSplit') return { route: 'direct', toDev: binding.args.toDev, toVig: binding.args.toVig };
    const { router, gross } = binding.args;
    const legs: DomainValue = matching(router, [revenueRoutedEv]);
    if (legs.length !== 1 || gross !== payment.args.amount || legs[0].args.gross !== gross)
      throw new Error('Package receipt does not match its router distribution');
    return { route: router, ...legs[0].args };
  };
  return {
    head: () => client.getBlockNumber(),
    feeLogs: async (from: DomainValue, to: DomainValue) => {
      if (!feesAddr) return [];
      await checkFeeSplit();
      const [mints, respawns, rerolls] = await Promise.all([
        client.getLogs({ address: feesAddr, event: mintEv, ...range(from, to) }),
        client.getLogs({ address: feesAddr, event: respawnEv, ...range(from, to) }),
        client.getLogs({ address: feesAddr, event: rerollEv, ...range(from, to) }),
      ]);
      const out: DomainValue[] = mints.map((l: DomainValue) => ({
        kind: 'mint', nonce: Number(l.args.nonce), payer: l.args.payer,
        amount: l.args.amount?.toString(), txHash: l.transactionHash, routing: null,
      }));
      for (const [kind, rows] of [['respawn', respawns], ['reroll', rerolls]] as const) {
        for (const l of rows) {
          const routing = typeof client.getTransactionReceipt === 'function' ? await packageRouting(l) : null;
          out.push({
            kind, nonce: Number(l.args.nonce), payer: l.args.payer,
            amount: l.args.amount?.toString(), txHash: l.transactionHash, routing,
          });
        }
      }
      return out;
    },
    storePaidLogs: async (from: DomainValue, to: DomainValue) => {
      if (!feesAddr) return [];
      await checkFeeSplit();
      const logs = await client.getLogs({ address: feesAddr, event: packagePaidEv, ...range(from, to) });
      // sku is uint256(keccak256(skuString)) — far beyond 2^53, so it stays a decimal string for the
      // skuFromChainId reverse map (the deliveryId/tokenId discipline).
      const payments: DomainValue[] = [];
      for (const l of logs) {
        payments.push({ nonce: Number(l.args.nonce), payer: l.args.payer, skuId: l.args.sku.toString(),
          amount: l.args.amount.toString(), txHash: l.transactionHash, routing: await packageRouting(l) });
      }
      return payments;
    },
    claimedLogs: async (from: DomainValue, to: DomainValue) => {
      const targets: string[] = [];
      if (claimAddr) targets.push(claimAddr);
      if (custodyAddr && (!claimAddr || custodyAddr.toLowerCase() !== claimAddr.toLowerCase())) {
        targets.push(custodyAddr);
      }
      if (!targets.length) return [];
      const seen = new Set<number>();
      const out: Array<{ nonce: number }> = [];
      for (const addr of targets) {
        const logs = await client.getLogs({ address: addr, event: claimedEv, ...range(from, to) });
        for (const l of logs) {
          const nonce = Number(l.args.nonce);
          if (!seen.has(nonce)) {
            seen.add(nonce);
            out.push({ nonce });
          }
        }
      }
      return out;
    },
    omrDepositLogs: async (from: DomainValue, to: DomainValue) => {
      if (!custodyAddr) return [];
      const logs = await client.getLogs({ address: custodyAddr, event: omrDepositedEv, ...range(from, to) });
      return logs.map((l: DomainValue) => ({
        ref: `${l.transactionHash}:${l.logIndex}`,
        sender: l.args.payer,
        amount: l.args.amount?.toString(),
        txHash: l.transactionHash,
      }));
    },
    harvestFeeLogs: async (from: DomainValue, to: DomainValue) => {
      if (!alchAddr) return [];
      const logs = await client.getLogs({ address: alchAddr, event: harvestEv, ...range(from, to) });
      if (!logs.length) return []; // resolve nothing on a quiet market — no RPC call per idle tick
      // The event carries no nonce, so the ref is the log key. The market's underlying is not always
      // 18 decimals, and reading a 6-decimal USDC amount as 18 understates the fee by a factor of a
      // trillion — the sort of thing that looks like "no revenue yet" rather than like a bug.
      const dec = await alchDecimals();
      return logs.map((l: DomainValue) => ({
        ref: `${l.transactionHash}:${l.logIndex}`,
        asset: alchAsset,
        // `l.args.assets` — the parameter NAME the contract declares. viem decodes positionally, so
        // the old `amount` spelling worked; it worked only because both sides were wrong together,
        // which is the drift THE ABI LEDGER (test/gates.js) now refuses. Rename one without the
        // other and this reads `undefined` → NaN, and every harvest fee books as a bad amount.
        amount: Number(formatUnits(l.args.assets, dec)),
        payer: l.args.user,
        txHash: l.transactionHash,
      }));
    },
    bondLogs: async (from: DomainValue, to: DomainValue) => {
      if (!bondAddr) return [];
      const logs = await client.getLogs({ address: bondAddr, event: bondEv, ...range(from, to) });
      return logs.map((l: DomainValue) => ({
        nonce: Number(l.args.nonce), payer: l.args.payer,
        principalEth: w18(l.args.principal), payoutOmr: w18(l.args.payout),
        polEth: w18(l.args.toPol), devEth: w18(l.args.toDev), rwaEth: w18(l.args.toRwa), vigEth: w18(l.args.toVig),
        txHash: l.transactionHash,
      }));
    },
    stockDeliveredLogs: async (from: DomainValue, to: DomainValue) => {
      if (!stockVaultAddr) return [];
      const logs = await client.getLogs({ address: stockVaultAddr, event: deliveredEv, ...range(from, to) });
      // deliveryId can exceed 2^53 (it is a keccak) — keep it a decimal string, exactly as it was
      // stored at stage time (`deliveryIdFor`), so the reverse-map lookup matches.
      // Convert raw on-chain units using the token's actual decimals() so <6dp tokens never over-credit
      // off-chain allocations, and forward `token` + `to` so custody reconciles to the real recipient.
      const out: Array<{ deliveryId: string | undefined; txHash: string; token?: string; to?: string; units?: number }> = [];
      for (const l of logs) {
        let units: number | undefined;
        if (l.args.token && l.args.units != null) {
          const dec = await tokenDecimals(client, l.args.token);
          units = Number(formatUnits(BigInt(l.args.units), dec));
        }
        out.push({
          deliveryId: l.args.deliveryId?.toString(),
          txHash: l.transactionHash,
          ...(l.args.token ? { token: String(l.args.token) } : {}),
          ...(l.args.to ? { to: String(l.args.to) } : {}),
          ...(units !== undefined ? { units } : {}),
        });
      }
      return out;
    },
    redeemedLogs: async (from: DomainValue, to: DomainValue) => {
      if (!gearVaultAddr) return [];
      const logs = await client.getLogs({ address: gearVaultAddr, event: redeemedEv, ...range(from, to) });
      // no nonce → ref is the log key (the harvest-fee discipline). amount is small (a car/boat count),
      // so Number() is exact; tokenId can exceed 2^53, so keep it a string.
      return logs.map((l: DomainValue) => ({ ref: `${l.transactionHash}:${l.logIndex}`, from: l.args.from,
        tokenId: l.args.tokenId?.toString(), amount: Number(l.args.amount), txHash: l.transactionHash }));
    },
    deedExtractedLogs: async (from: DomainValue, to: DomainValue) => {
      if (!streetDeedAddr) return [];
      const logs = await client.getLogs({ address: streetDeedAddr, event: deedExtractedEv, ...range(from, to) });
      // nonce fits in 2^53 (a monotonic counter); tokenId is keccak(name) > 2^53 → keep it a string.
      return logs.map((l: DomainValue) => ({ nonce: Number(l.args.nonce), tokenId: l.args.tokenId?.toString() }));
    },
    deedRedeemedLogs: async (from: DomainValue, to: DomainValue) => {
      if (!streetDeedAddr) return [];
      const logs = await client.getLogs({ address: streetDeedAddr, event: deedRedeemedEv, ...range(from, to) });
      return logs.map((l: DomainValue) => ({ ref: `${l.transactionHash}:${l.logIndex}`, from: l.args.from,
        tokenId: l.args.tokenId?.toString(), txHash: l.transactionHash }));
    },
    deedTransferLogs: async (from: DomainValue, to: DomainValue) => {
      if (!streetDeedAddr) return [];
      const logs = await client.getLogs({ address: streetDeedAddr, event: erc721TransferEv, ...range(from, to) });
      return logs.map((l: DomainValue) => ({
        from: l.args.from, to: l.args.to, tokenId: l.args.tokenId?.toString(),
        blockNumber: l.blockNumber?.toString(), logIndex: l.logIndex,
      }));
    },
    dynastyMintedLogs: async (from: DomainValue, to: DomainValue) => {
      if (!dynastyAddr) return [];
      const logs = await client.getLogs({ address: dynastyAddr, event: dynastyMintedEv, ...range(from, to) });
      // nonce is a monotonic counter (2^53-safe); tokenId is sequential today but stays a string for
      // uniformity with every other token-id in the tree.
      return logs.map((l: DomainValue) => ({ nonce: Number(l.args.nonce), minter: l.args.minter, tokenId: l.args.tokenId?.toString() }));
    },
    dynastyTransferLogs: async (from: DomainValue, to: DomainValue) => {
      if (!dynastyAddr) return [];
      const logs = await client.getLogs({ address: dynastyAddr, event: erc721TransferEv, ...range(from, to) });
      return logs.map((l: DomainValue) => ({ from: l.args.from, to: l.args.to, tokenId: l.args.tokenId?.toString(),
        blockNumber: l.blockNumber?.toString(), logIndex: l.logIndex }));
    },
  };
}
