// §11 chain-event sync test (audit F2/F3): the cursor + confirmation-depth + idempotency core,
// driven by a MOCK source (no live chain). Proves: downtime backfill credits missed fees; the
// sync never processes inside the confirmation window; a reorg-then-replay doesn't double-apply;
// and the cursor advances so events are processed exactly once.
import fs from 'node:fs/promises';
import assert from 'node:assert';
process.env.MOD_KEY = 'test-mod-key';
process.env.CHAIN_CONFIRMATIONS = '3';
process.env.VIG_BPS = '2500';

const { makeDb } = await import('../src/db.ts');
const { buildServer } = await import('./server-fixture.js');
const { syncFeeEvents, syncClaimedEvents, getCursor } = await import('../src/watcher.ts');

const app = await buildServer();
const pool = app.pool;

// a linked account so fee payments attribute + credit on ingest
const wallet = '0x2222222222222222222222222222222222222222';
const call = async (m, u, o = {}) => {
  const res = await app.inject({ method: m, url: u, payload: o.body, headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.headers || {}) } });
  let j; try { j = res.json(); } catch { j = null; } return { code: res.statusCode, body: j };
};
const { body: { token } } = await call('POST', '/v1/auth/guest');
await call('POST', '/v1/character', { token, body: { name: 'Sync Sam' } });
const accId = (await pool.query(`SELECT account_id FROM characters WHERE name='Sync Sam'`)).rows[0].account_id;
await pool.query(`UPDATE account_persistent SET wallet_address='${wallet}' WHERE account_id='${accId}'`);
const respawnTokens = async () => Number((await pool.query(`SELECT respawn_tokens FROM account_persistent WHERE account_id='${accId}'`)).rows[0].respawn_tokens);
const mintCredits = async () => Number((await pool.query(`SELECT mint_credits FROM account_persistent WHERE account_id='${accId}'`)).rows[0].mint_credits);

// ── mock chain source: a growing log of fee events at known block heights ──
let head = 0;
const feeLog = []; // { block, kind, nonce, payer, amount }
const claimedLog = []; // { block, nonce }
const source = {
  head: async () => head,
  feeLogs: async (from, to) => feeLog.filter((l) => l.block >= from && l.block <= to)
    .map((l) => ({ kind: l.kind, nonce: l.nonce, payer: l.payer, amount: l.amount, txHash: '0x' + l.nonce.toString(16).padStart(64, '0') })),
  claimedLogs: async (from, to) => claimedLog.filter((l) => l.block >= from && l.block <= to).map((l) => ({ nonce: l.nonce })),
};
const wei = (eth) => (BigInt(Math.round(eth * 1000)) * (10n ** 15n)).toString();

// A payment lands at block 10; head is only 11 → inside the 3-confirmation window, so NOT yet processed.
feeLog.push({ block: 10, kind: 'respawn', nonce: 1, payer: wallet, amount: wei(0.10) });
head = 11;
let r = await syncFeeEvents(pool, source, { startBlock: 0 });
assert.equal(r.processed, 0, 'nothing processed inside the confirmation window (head-conf < block)');
assert.equal(await respawnTokens(), 0, 'no premature credit');

// head advances past the confirmation depth → the payment is now safe and gets credited (backfill)
head = 15; // safeHead = 12 ≥ block 10
r = await syncFeeEvents(pool, source, { startBlock: 0 });
assert.equal(r.processed, 1, 'payment credited once head clears confirmations');
assert.equal(await respawnTokens(), 1, 'respawn token granted from the synced fee');
assert.equal(await getCursor(pool, 'fees'), 12, 'cursor advanced to safeHead (12)');

// re-poll with no new blocks → idempotent no-op (cursor already past it)
r = await syncFeeEvents(pool, source, { startBlock: 0 });
assert.equal(r.processed, 0, 'no reprocessing of already-synced blocks');
assert.equal(await respawnTokens(), 1, 'still exactly one token (idempotent)');

// downtime backfill: two fees fired while "down" (blocks 13,14); worker wakes at head 20 → both caught
feeLog.push({ block: 13, kind: 'mint', nonce: 2, payer: wallet, amount: wei(0.01) });
feeLog.push({ block: 14, kind: 'respawn', nonce: 3, payer: wallet, amount: wei(0.10) });
head = 20;
r = await syncFeeEvents(pool, source, { startBlock: 0 });
assert.equal(r.processed, 2, 'backfilled both fees missed during downtime');
assert.equal(await mintCredits(), 1, 'mint credit backfilled');
assert.equal(await respawnTokens(), 2, 'second respawn token backfilled');

// idempotency across an overlapping re-scan (simulate a crash that re-ran the same window):
// re-ingesting the same nonces via the raw record path must not double-credit
r = await syncFeeEvents(pool, source, { startBlock: 0 }); // no new blocks
assert.equal(await respawnTokens(), 2, 'overlap re-scan does not double-credit (nonce PK idempotent)');

// ── Claimed sync: a claim at block 21 is held until confirmations clear, then frees reserve ──
// seed a signed voucher (nonce 99) directly so markClaimed has something to flip
await pool.query(`INSERT INTO vouchers (id, account_id, kind, amount, nonce, to_address, deadline, status) VALUES ('v99','${accId}','omr',5,99,'${wallet}',9999999999,'signed')`);
claimedLog.push({ block: 21, nonce: 99 });
head = 22; // inside window
r = await syncClaimedEvents(pool, source, { startBlock: 0 });
assert.equal(r.processed, 0, 'claim not processed inside the confirmation window (reorg-safe)');
assert.equal((await pool.query(`SELECT claimed_onchain FROM vouchers WHERE nonce=99`)).rows[0].claimed_onchain, false, 'voucher not yet freed');
head = 26; // safeHead 23 ≥ 21
r = await syncClaimedEvents(pool, source, { startBlock: 0 });
assert.equal(r.processed, 1, 'claim processed once confirmations clear');
assert.equal((await pool.query(`SELECT claimed_onchain FROM vouchers WHERE nonce=99`)).rows[0].claimed_onchain, true, 'reserve freed after confirmations');

// ── Tier B: the trade-fee stream is RETIRED (founder-directed 2026-08-11) ──
// It never fired in production, so what is worth asserting is not that it books correctly but that
// it CANNOT BOOK AT ALL — the emission.js "the printer is off" shape. A payer left dormant behind a
// flag is one env var from live, so all four ways it could come back are pinned: the module export,
// the source adapter, the worker wiring, and the ledger.
{
  const watcherMod = await import('../src/watcher.ts');
  const vigMod = await import('../src/vig.ts');
  assert.equal(watcherMod.syncTradeFees, undefined, 'syncTradeFees must be DELETED, not left dormant');
  assert.equal(vigMod.recordTradeFee, undefined, 'recordTradeFee must be DELETED, not left dormant');
  const wsrc = await fs.readFile(new URL('../src/watcher.ts', import.meta.url), 'utf8');
  assert.ok(!/tradeFeeLogs|TradeFeePaid/.test(wsrc), 'the viem adapter must not still fetch trade-fee logs');
  const worker = await fs.readFile(new URL('../src/worker.ts', import.meta.url), 'utf8');
  assert.ok(!/syncTradeFees|TRADE_FEE_HOOK_ADDRESS/.test(worker), 'the worker must not still poll a retired stream');
  // The HISTORY half, and it is the half that is easy to get wrong: 'trade' stays a declared
  // VIG_SOURCE forever. Deleting a retired source from membership would make its historical rows
  // read as the router's loudest alarm — an unknown source — which is the opposite of the truth.
  const { VIG_SOURCES } = await import('../src/router.ts');
  assert.ok(VIG_SOURCES.includes('trade'), "'trade' stays a declared source so history reconciles");
}

// ── Tier C: the RESERVE BOND stream (OmertaBond `Bonded`) — the on-chain event is AUTHORITATIVE. The
// watcher books the event's ACTUAL payout + POL/Vig split (recordBond's onchain path), NOT a re-derivation
// (the event carries no price/discount), and BYPASSES the off-chain tranche cap (the contract already
// enforced its own), so a real bond can never stall the cursor. Idempotent on nonce; real-ETH accounting. ──
const { syncBondEvents } = await import('../src/watcher.ts');
const bondLog = []; // { block, nonce, payer, principalEth, payoutOmr, polEth, devEth, rwaEth, vigEth }
source.bondLogs = async (from, to) => bondLog.filter((l) => l.block >= from && l.block <= to)
  .map((l) => ({ nonce: l.nonce, payer: l.payer, principalEth: l.principalEth, payoutOmr: l.payoutOmr,
    polEth: l.polEth, devEth: l.devEth, rwaEth: l.rwaEth, vigEth: l.vigEth, txHash: '0xbond' + l.nonce }));
const bondRow = async (n) => (await pool.query(`SELECT * FROM bonds WHERE nonce=${n}`)).rows[0];
const reserveOf = async (col) => Number((await pool.query(`SELECT ${col} FROM bond_reserve WHERE id=1`)).rows[0][col]);

// a bond lands at block 43; head 44 → inside the 3-conf window, not yet booked (reorg-safe)
bondLog.push({ block: 43, nonce: 700, payer: wallet, principalEth: 1.0, payoutOmr: 2200, polEth: 0.5, devEth: 0.15, rwaEth: 0.25, vigEth: 0.1 });
head = 44;
r = await syncBondEvents(pool, source, { startBlock: 40 });
assert.equal(r.processed, 0, 'bond not booked inside the confirmation window (reorg-safe)');
assert.equal(await bondRow(700), undefined, 'no premature bond');

// head clears confirmations → the bond is booked with the EVENT'S authoritative values (the tranche is
// UNFUNDED here — capacity 0 — yet the real bond books, proving the on-chain cap-bypass: the watcher can
// never stall on a legit bond; the treasury keeps capacity funded to match, runBondInvariants flags a gap).
head = 47; // safeHead 44 ≥ 43
r = await syncBondEvents(pool, source, { startBlock: 40 });
assert.equal(r.processed, 1, 'bond booked once head clears confirmations');
const b = await bondRow(700);
assert.equal(Number(b.payout_omr), 2200, 'payout booked from the on-chain event (NOT re-derived from a price)');
assert.equal(Number(b.principal_eth), 1.0, 'principal recorded');
assert.equal(Number(b.oracle_price), 2200, 'oracle_price stored as the effective rate payout/eth');
assert.equal(b.account_id, accId, 'attributed to the linked wallet');
assert(b.tx_hash, 'a real on-chain bond carries the tx hash');
assert.equal(await reserveOf('committed_omr'), 2200, 'committed advanced by the on-chain payout (tranche cap bypassed on the real-event path)');
assert.equal(await reserveOf('pol_eth'), 0.5, "the event's toPol deepened POL");
assert.equal(await reserveOf('dev_eth'), 0.15, "the event's toDev landed as founder revenue");
assert.equal(Number((await pool.query(`SELECT vig_eth FROM vig_revenue WHERE source='bond' AND ref='700'`)).rows[0].vig_eth), 0.1, "the event's toVig fed the Vig buyback basis (real-ETH accounting)");
// (CHAIN-DEPLOY §0.5) THE FOURTH SLICE. The contract used to split ETH three ways and emit no `toRwa`,
// so `recordBond`'s on-chain branch booked rwa_eth = 0 on every REAL bond and the whole remainder landed
// as Vig — and NEITHER bond invariant could see it (check (4) sums because the Vig remainder absorbs the
// missing slice exactly; the mirror check compares 0 to 0). This asserts the event's own toRwa reaches
// BOTH the accumulator and the bucket the buy bot actually draws on.
assert.equal(await reserveOf('rwa_eth'), 0.25, "the event's toRwa landed on the float accumulator");
assert.equal(Number((await pool.query(`SELECT rwa_eth FROM rwa_revenue WHERE source='bond' AND ref='700'`)).rows[0].rwa_eth), 0.25,
  'and was mirrored into rwa_revenue — the bucket the float actually spends');
assert.equal(await getCursor(pool, 'bonds'), 44, 'bonds cursor advanced to safeHead (independent of the other streams)');

// idempotent re-scan (a reorg-replay of the same nonce) does not double-book
r = await syncBondEvents(pool, source, { startBlock: 40 });
assert.equal((await pool.query(`SELECT COUNT(*)::int c FROM bonds WHERE nonce=700`)).rows[0].c, 1, 'exactly one bond row (nonce UNIQUE idempotent)');
assert.equal(await reserveOf('committed_omr'), 2200, 'committed unchanged on the idempotent re-scan');


// ═══ THE ON-CHAIN STORE (PackagePaid → recordStorePurchase) — the paywall leg delivers ═══
const { syncStorePaidEvents, syncDynastyMintEvents, syncDynastyTransferEvents } = await import('../src/watcher.ts');
const { skuChainId } = await import('../src/store.ts');
const storeLog = []; // { block, nonce, payer, skuId, amount }
source.storePaidLogs = async (from, to) => storeLog.filter((l) => l.block >= from && l.block <= to)
  .map((l) => ({ nonce: l.nonce, payer: l.payer, skuId: l.skuId, amount: l.amount, txHash: '0xstore' + l.nonce, routing: { route: 'simulation' } }));

// a LIVE sku (revive_3 → 3 respawn tokens) paid on-chain: the numeric sku is keccak(skuString) — the
// StreetDeed tokenId convention — and the watcher reverses it with NO registry to keep in lockstep
storeLog.push({ block: 50, nonce: 900, payer: wallet, skuId: skuChainId('revive_3'), amount: wei(0.25) });
head = 60; // safeHead 57 ≥ 50
const tokensBefore = await respawnTokens();
r = await syncStorePaidEvents(pool, source, { startBlock: 45 });
assert.equal(r.processed, 1, 'the package payment was recorded');
assert.equal(await respawnTokens(), tokensBefore + 3, 'the sku resolved through the keccak map and the entitlement landed (+3 revives)');
assert.equal(await getCursor(pool, 'store'), 57, 'store cursor advanced (its own stream)');
r = await syncStorePaidEvents(pool, source, { startBlock: 45 });
assert.equal(await respawnTokens(), tokensBefore + 3, 'idempotent on nonce — a re-scan grants nothing twice');

// a RETIRED sku (made_man) with REAL money HOLDS the cursor — the recorded ingest posture: the game
// must neither keep the ETH quietly nor grant a bound-bypassing credit; a human looks.
storeLog.push({ block: 58, nonce: 901, payer: wallet, skuId: skuChainId('made_man'), amount: wei(0.01) });
head = 65; // safeHead 62 ≥ 58
await assert.rejects(() => syncStorePaidEvents(pool, source, { startBlock: 45 }),
  (e) => e?.code === 'retired', 'a retired-sku payment throws BY NAME');
assert.equal(await getCursor(pool, 'store'), 57, 'the cursor did NOT advance past the retired payment (a human looks)');
// an UNKNOWN numeric sku id gets the same held posture
storeLog[storeLog.length - 1] = { block: 58, nonce: 902, payer: wallet, skuId: '12345', amount: wei(0.01) };
await assert.rejects(() => syncStorePaidEvents(pool, source, { startBlock: 45 }),
  (e) => e?.code === 'unknown_sku', 'an unknown sku id throws BY NAME');
assert.equal(await getCursor(pool, 'store'), 57, 'the cursor held on the unknown sku too');
storeLog.pop(); // the human resolved it — the stream resumes
r = await syncStorePaidEvents(pool, source, { startBlock: 45 });
assert.equal(await getCursor(pool, 'store'), 62, 'the stream resumes once the poison payment is resolved');

// ═══ THE DYNASTY TOKEN REGISTRY (Minted + Transfer) — the portrait FREEZES at first sale ═══
// Exercise the actual RPC fee adapter: an immutable on-chain split must agree before
// any payment can be decoded into ledger revenue, including the sibling store stream.
{
  const { createServer } = await import('node:http');
  const { makeViemSource } = await import('../src/watcher.ts');
  const { VIG_BPS } = await import('../src/vig.ts');
  const { toFunctionSelector } = await import('viem');
  const mintSelector = toFunctionSelector('mintDevBps()');
  const savedRpc = process.env.CHAIN_RPC_URL, savedFees = process.env.OMERTA_FEES_ADDRESS;
  let onchainBps = VIG_BPS === 2500 ? 6000 : 2500, logReads = 0;
  let mintDevBps = null;
  const rpc = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const q = JSON.parse(raw);
    let result;
    if (q.method === 'eth_call') {
      const isMint = q.params[0].data === mintSelector;
      result = isMint && mintDevBps === null ? '0x'
        : '0x' + BigInt(isMint ? mintDevBps : onchainBps).toString(16).padStart(64, '0');
    }
    else if (q.method === 'eth_getLogs') { result = []; logReads++; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result }));
  });
  await new Promise((resolve) => rpc.listen(0, '127.0.0.1', resolve));
  try {
    process.env.CHAIN_RPC_URL = `http://127.0.0.1:${rpc.address().port}`;
    process.env.OMERTA_FEES_ADDRESS = wallet;
    const adapter = await makeViemSource();
    await assert.rejects(() => adapter.feeLogs(0, 10), /Vig split differs/);
    await assert.rejects(() => adapter.storePaidLogs(0, 10), /Vig split differs/);
    assert.equal(logReads, 0, 'a mismatched split cannot reach payment ingestion');
    onchainBps = VIG_BPS;
    await assert.rejects(() => adapter.feeLogs(0, 10), /mintDevBps is unavailable/);
    await assert.rejects(() => adapter.storePaidLogs(0, 10), /mintDevBps is unavailable/);
    mintDevBps = 7500;
    await assert.rejects(() => adapter.feeLogs(0, 10), /not 100% DEV_WALLET/);
    await assert.rejects(() => adapter.storePaidLogs(0, 10), /not 100% DEV_WALLET/);
    assert.equal(logReads, 0, 'missing or wrong mint allocation cannot advance either payment stream');
    mintDevBps = 10000;
    assert.deepEqual(await adapter.feeLogs(0, 10), []);
    assert.equal(logReads, 3, 'correcting the split resumes normal fee decoding');
  } finally {
    await new Promise((resolve) => rpc.close(resolve));
    if (savedRpc === undefined) delete process.env.CHAIN_RPC_URL; else process.env.CHAIN_RPC_URL = savedRpc;
    if (savedFees === undefined) delete process.env.OMERTA_FEES_ADDRESS; else process.env.OMERTA_FEES_ADDRESS = savedFees;
  }
}

// Backfill two routes from one block. Each package is paired to its route by transaction,
// OmertaFees emitter and nonce, and the router's split is recorded at wei precision.
{
  const { makeViemSource } = await import('../src/watcher.ts');
  const { encodeEventTopics, encodeAbiParameters, parseAbiItem, formatEther } = await import('viem');
  const fees = '0x' + '11'.repeat(20), router = '0x' + '33'.repeat(20);
  const binding = parseAbiItem('event NonMintFeeRouted(uint256 indexed nonce, address indexed router, uint256 gross)');
  const distribution = parseAbiItem('event RevenueRouted(uint256 indexed nonce, uint256 gross, address dev, uint256 toDev, address vig, uint256 toVig, address treasury, uint256 toTreasury, address community, uint256 toCommunity)');
  const direct = parseAbiItem('event FeeSplit(uint256 indexed nonce, uint256 toDev, uint256 toVig)');
  const log = (address, event, args) => {
    const data = event.inputs.filter((i) => !i.indexed);
    return { address, topics: encodeEventTopics({ abi: [event], args }),
      data: encodeAbiParameters(data, data.map((i) => args[i.name])) };
  };
  const blockHash = '0x' + '99'.repeat(32);
  const transactionHash = '0x' + '42'.repeat(32);
  const nonce = 903n, amount = 19n;
  const packages = [nonce, nonce + 1n].map((n) => ({ blockHash, transactionHash,
    args: { nonce: n, sku: BigInt(skuChainId('revive_3')), payer: wallet, amount } }));
  const legs = { nonce, gross: amount, dev: wallet, vig: wallet, treasury: wallet, community: wallet,
    toDev: 12n, toVig: 4n, toTreasury: 1n, toCommunity: 2n };
  const receipt = { blockHash, transactionHash, status: 'success', logs: [
    log(fees, binding, { nonce, router, gross: amount }),
    log(wallet, distribution, legs), // a recipient cannot attest for the designated router
    log(fees, direct, { nonce: nonce + 1n, toDev: 15n, toVig: 4n }),
  ] };
  const priorFees = process.env.OMERTA_FEES_ADDRESS;
  process.env.OMERTA_FEES_ADDRESS = fees;
  try {
    const adapter = await makeViemSource({ publicClient: {
      readContract: ({ functionName }) => functionName === 'vigBps' ? 2500n : 10000n,
      getBlockNumber: () => 70n, getLogs: () => packages, getTransactionReceipt: () => receipt,
    } });
    const before = await respawnTokens();
    await assert.rejects(() => syncStorePaidEvents(pool, adapter), /does not match its router/);
    assert.equal(await getCursor(pool, 'store'), 62);
    receipt.logs.push(log(router, distribution, { ...legs, toDev: 11n, toTreasury: 2n }));
    await assert.rejects(() => syncStorePaidEvents(pool, adapter), /routing amounts differ/);
    assert.equal(await getCursor(pool, 'store'), 62);
    receipt.logs.pop();
    receipt.logs.push(log(router, distribution, legs));
    assert.equal((await syncStorePaidEvents(pool, adapter)).processed, 2);
    assert.equal(await respawnTokens(), before + 6);
    const snapshots = (await pool.query('SELECT revenue_split FROM store_payments WHERE nonce IN (903,904) ORDER BY nonce')).rows;
    assert.deepEqual(snapshots.map((r) => r.revenue_split), [
      { route: router, dev: formatEther(12n), vig: formatEther(4n), treasury: formatEther(1n), community: formatEther(2n) },
      { route: 'direct', dev: formatEther(15n), vig: formatEther(4n), treasury: '0', community: '0' },
    ]);
    assert.equal(Number((await pool.query("SELECT amount FROM community_revenue WHERE source='store' AND ref='903'")).rows[0].amount), 2e-18);
    assert.equal((await pool.query("SELECT ref FROM community_revenue WHERE source='store' AND ref='904'")).rowCount, 0);
    await pool.query("UPDATE chain_cursor SET last_block=62 WHERE stream='store'");
    await syncStorePaidEvents(pool, adapter);
    assert.equal(await respawnTokens(), before + 6, 'overlapping scans book and grant both orders exactly once');
  } finally {
    if (priorFees === undefined) delete process.env.OMERTA_FEES_ADDRESS; else process.env.OMERTA_FEES_ADDRESS = priorFees;
  }
}

const dynMintLog = [];  // { block, nonce, minter, tokenId }
const dynXferLog = [];  // { block, from, to, tokenId }
source.dynastyMintedLogs = async (from, to) => dynMintLog.filter((l) => l.block >= from && l.block <= to)
  .map((l) => ({ nonce: l.nonce, minter: l.minter, tokenId: l.tokenId }));
source.dynastyTransferLogs = async (from, to) => dynXferLog.filter((l) => l.block >= from && l.block <= to)
  .map((l) => ({ from: l.from, to: l.to, tokenId: l.tokenId, blockNumber: l.block, logIndex: l.logIndex ?? 0 }));
const ZERO = '0x0000000000000000000000000000000000000000';
const STRANGER = '0xB0B0000000000000000000000000000000000b0b';

// the mint: Minted + the mint Transfer (0x0 → the linked wallet) — a row, NO freeze
dynMintLog.push({ block: 63, nonce: 1, minter: wallet, tokenId: '7' });
dynXferLog.push({ block: 63, from: ZERO, to: wallet, tokenId: '7' });
head = 70; // safeHead 67 ≥ 63
r = await syncDynastyMintEvents(pool, source, { startBlock: 60 });
assert.equal(r.processed, 1, 'the identity mint was recorded');
await syncDynastyTransferEvents(pool, source, { startBlock: 60 });
let dtok = (await pool.query("SELECT * FROM dynasty_tokens WHERE token_id='7'")).rows[0];
assert.equal(dtok.account_id, accId, "the minter's SIWE wallet resolved the account");
assert.equal(dtok.frozen, false, 'a mint transfer does NOT freeze — the portrait lives while the minter holds it');

// the tokenId form of the identity routes serves the LIVE bloodline while unfrozen
const liveMeta = await call('GET', '/v1/identity/7');
assert.equal(liveMeta.code, 200, 'the tokenId metadata form serves');
assert.ok(liveMeta.body.name.startsWith('Sync Sam'), 'unfrozen: the live bloodline renders');

// THE SALE — the first owner→owner transfer FREEZES the portrait (the snapshot is taken NOW)
const levelBefore = liveMeta.body.attributes.find((a) => a.trait_type === 'Rank')?.value;
dynXferLog.push({ block: 68, from: wallet, to: STRANGER, tokenId: '7' });
head = 75; // safeHead 72 ≥ 68
r = await syncDynastyTransferEvents(pool, source, { startBlock: 60 });
assert.equal(r.processed, 1, 'the sale transfer processed');
dtok = (await pool.query("SELECT * FROM dynasty_tokens WHERE token_id='7'")).rows[0];
assert.equal(dtok.frozen, true, 'the first owner→owner transfer froze the token');
assert.equal(String(dtok.owner_address), STRANGER.toLowerCase(), 'the new owner recorded lowercased');
assert.ok(dtok.snapshot, 'the freeze captured a snapshot of the bloodline as it stood');

// A SOLD PORTRAIT IS A PHOTOGRAPH: the seller's later play must NOT re-render the buyer's asset.
// Level the seller up hard and assert the frozen metadata shows the OLD facts.
await pool.query(`UPDATE characters SET respect=respect+2000000 WHERE account_id='${accId}' AND alive`);
const frozenMeta = await call('GET', '/v1/identity/7');
assert.equal(frozenMeta.code, 200, 'frozen metadata serves');
assert.ok(/frozen when its first transfer was confirmed and indexed/i.test(frozenMeta.body.description),
  'metadata states observation-time freezing, without claiming historical reconstruction');
const levelAfter = frozenMeta.body.attributes.find((a) => a.trait_type === 'Rank')?.value;
assert.equal(levelAfter, levelBefore, "a sold portrait is a PHOTOGRAPH — the seller's later play changed nothing");
// the PRECONDITION, guaranteed rather than assumed (the recorded flake discipline): the live
// bloodline's rank genuinely moved, so the frozen equality above cannot pass by coincidence
const chId = (await pool.query(`SELECT id FROM characters WHERE account_id='${accId}' AND alive`)).rows[0].id;
const liveNow = await call('GET', '/v1/identity/' + chId);
assert.notEqual(liveNow.body.attributes.find((a) => a.trait_type === 'Rank')?.value, levelBefore,
  'the live rank moved — the frozen check is measuring a real difference');

// replay-safe + one-way: a re-scanned sale changes nothing, and a buy-back does NOT unfreeze
r = await syncDynastyTransferEvents(pool, source, { startBlock: 60 });
dynXferLog.push({ block: 73, from: STRANGER, to: wallet, tokenId: '7' });
head = 80;
await syncDynastyTransferEvents(pool, source, { startBlock: 60 });
dtok = (await pool.query("SELECT * FROM dynasty_tokens WHERE token_id='7'")).rows[0];
assert.equal(dtok.frozen, true, 'the freeze is ONE-WAY — a buy-back does not resurrect a living portrait');
assert.equal(String(dtok.owner_address), wallet.toLowerCase(), 'though the owner is tracked back');
// A cursor rewind must replay historical transfers without rolling a later owner back.
const { recordDynastyTransfer } = await import('../src/chain.ts');
let oldTransfer = await recordDynastyTransfer(pool, {
  tokenId: '7', from: wallet, to: STRANGER, blockNumber: 68, logIndex: 0,
});
assert.equal(oldTransfer.stale, true);
assert.equal((await pool.query("SELECT owner_address FROM dynasty_tokens WHERE token_id='7'")).rows[0].owner_address,
  wallet.toLowerCase(), 'an older sale cannot overwrite the buy-back');
await recordDynastyTransfer(pool, { tokenId: '7', from: wallet, to: STRANGER, blockNumber: 73, logIndex: 2 });
oldTransfer = await recordDynastyTransfer(pool, { tokenId: '7', from: STRANGER, to: wallet, blockNumber: 73, logIndex: 1 });
assert.equal(oldTransfer.stale, true, 'within one block, log index determines order');
// Transfer-first delivery is retryable and holds its stream cursor until Minted establishes provenance.
dynXferLog.push({ block: 78, from: ZERO, to: wallet, tokenId: '99' });
head = 84;
const heldCursor = await getCursor(pool, 'dynasty_transfer');
await assert.rejects(() => syncDynastyTransferEvents(pool, source, { startBlock: 60 }), /Minted provenance is pending/);
assert.equal(await getCursor(pool, 'dynasty_transfer'), heldCursor);
dynMintLog.push({ block: 78, nonce: 99, minter: wallet, tokenId: '99' });
await syncDynastyMintEvents(pool, source, { startBlock: 60 });
await syncDynastyTransferEvents(pool, source, { startBlock: 60 });
assert.equal(await getCursor(pool, 'dynasty_transfer'), 81, 'mint indexing lets the held stream resume');

// ── red-team R31 F3: A MALFORMED LOG MUST NOT WEDGE A STREAM ────────────────────────────────────
// `isolate` skips a DETERMINISTIC data fault so the cursor advances past it, and re-throws anything
// transient so it does not. That rule is only as good as the POISON list — which had been grown once,
// for the stream that prompted it, while `syncHarvestFees`' own comment already promised the
// protection. Reproduced: a dust harvest whose fee rounds to zero threw `amount` on every tick, the
// cursor never left 0, the GOOD fee queued behind it was never booked, and the Bank's revenue (which
// IS the city leg's budget) stopped permanently with nothing but a repeating log line.
{
  const { syncHarvestFees } = await import('../src/watcher.ts');
  let hHead = 0;
  const hLogs = [];
  const hSource = {
    head: async () => hHead,
    harvestFeeLogs: async (from, to) => hLogs.filter((l) => l.block >= from && l.block <= to),
  };
  const booked = async () => Number((await pool.query(
    "SELECT COALESCE(SUM(amount),0) s FROM bank_revenue WHERE source='harvest'")).rows[0].s);

  hLogs.push({ block: 10, ref: '0xh1:0', asset: 'DNR', amount: 5, txHash: '0xh1' });
  hLogs.push({ block: 11, ref: '0xh2:0', asset: 'DNR', amount: 0, txHash: '0xh2' });  // the dust harvest
  hLogs.push({ block: 12, ref: '0xh3:0', asset: 'DNR', amount: 7, txHash: '0xh3' });
  hHead = 30;

  let r = null, wedged = null;
  try { r = await syncHarvestFees(pool, hSource, { startBlock: 0, confirmations: 5 }); }
  catch (e) { wedged = e.code || e.message; }
  assert.equal(wedged, null,
    `a malformed log ('${wedged}') re-threw out of the stream. It can never succeed, so the cursor `
    + 'never advances and every good event behind it is stuck FOREVER — classify it in watcher.js\'s '
    + 'POISON set (test/gates.js enumerates what each recorder can throw)');
  assert.equal(r.processed, 2, 'the two GOOD fees are booked; the malformed one is skipped, not fatal');
  assert.equal(await booked(), 12,
    'the fee QUEUED BEHIND the bad log is booked — that is the whole point: one bad row must not '
    + 'strand the revenue behind it');
  assert.ok(await getCursor(pool, 'harvest') >= 12,
    'and the cursor moved past it, so the stream is not re-scanning the same poison forever');
  // idempotent on a re-poll, exactly like every other stream
  assert.equal((await syncHarvestFees(pool, hSource, { startBlock: 0, confirmations: 5 })).processed, 0);
  assert.equal(await booked(), 12, 'no double-booking on the re-poll');
}

// zero §10.4 surface across the whole registry + store stream (out-of-band real value / status)
// ── THE MARKET'S DECIMALS COME FROM THE CHAIN, NOT FROM CONFIG (red team #6) ────────────────────
// `ALCHEMIST_ASSET_DECIMALS` was an off-chain COPY of a number both Bank contracts read off the token
// in their own constructors, defaulting to 6. Deploy an 18-decimal market without setting it and every
// harvest fee books 1e12 too large; the family-buyback keeper's per-currency budget inherits the same
// wrong unit, so the ledger stays internally consistent while disagreeing with reality — a config
// error no invariant can see, because every figure it compares is in the same wrong unit. The knob is
// gone. What replaces it is asserted here rather than trusted, on a stub client (the real path needs
// a deployed market, which is what `tools/*-e2e.js` is for).
{
  const { makeAssetDecimals } = await import('../src/watcher.ts');
  const reads = [];
  const stub = (dec) => ({ readContract: async ({ functionName }) => {
    reads.push(functionName);
    return functionName === 'asset' ? '0xToken' : dec;
  } });

  const six = makeAssetDecimals(stub(6), '0xAlch');
  assert.equal(await six(), 6, 'the decimals are resolved from the CHAIN — asset() then decimals()');
  assert.deepEqual(reads, ['asset', 'decimals'], 'via the Alchemist\'s own asset(), not a configured address');
  await six(); await six();
  assert.equal(reads.length, 2,
    'and cached: the value is immutable on-chain, so an idle-but-busy market must not pay an RPC round trip per log batch');

  // an 18dp market resolves to 18 — the case the deleted default got wrong by a factor of a trillion
  assert.equal(await makeAssetDecimals(stub(18), '0xAlch')(), 18, 'an 18-decimal underlying reads as 18, not as the old default');

  // THE LOAD-BEARING HALF: a read failure must PROPAGATE. A fallback here would reintroduce exactly
  // the guessed number being removed, and it would do it silently — the throw is transient by the
  // `isolate` contract, so the tick stops and the cursor holds rather than booking an unknown unit.
  const dead = makeAssetDecimals({ readContract: async () => { throw new Error('rpc down'); } }, '0xAlch');
  await assert.rejects(() => dead(), /rpc down/,
    'a failed read THROWS — it must never fall back to a guessed decimals');

  // and a value the market could not have been constructed against is refused (the contracts' own
  // `require(d <= 18)`), rather than silently producing an amount nobody can interpret
  await assert.rejects(() => makeAssetDecimals(stub(19), '0xAlch')(), /19 decimals/,
    'a token outside the contracts\' own range is refused, not booked');
  assert.equal(process.env.ALCHEMIST_ASSET_DECIMALS, undefined,
    'the knob is deleted, not merely defaulted — nothing in the tree reads it');
}

// ── Wave 7: per-tick head-block cache & HTTP 429 RPC rate-limit classification ───────────────────
{
  const { createTickSource, isRpcRateLimitError } = await import('../src/watcher.ts');
  let headCalls = 0;
  let shouldFail = false;
  const raw = {
    head: async () => {
      headCalls++;
      if (shouldFail) throw { code: 429, details: 'Rate Limit Hit, limit will reset in 60 seconds' };
      return 12345n;
    },
    feeLogs: async () => [],
  };
  const tick = createTickSource(raw);
  const results = await Promise.all([tick.head(), tick.head(), tick.head(), tick.head(), tick.head()]);
  assert.deepEqual(results, [12345n, 12345n, 12345n, 12345n, 12345n], 'all calls resolve to the shared tick head');
  assert.equal(headCalls, 1, 'createTickSource coalesces all head() calls in one tick to 1 eth_blockNumber RPC');

  shouldFail = true;
  const retryTick = createTickSource(raw);
  await assert.rejects(() => retryTick.head());
  shouldFail = false;
  assert.equal(await retryTick.head(), 12345n, 'a rejected head() clears the cache so the next attempt can recover');

  assert.equal(isRpcRateLimitError({ code: 429, message: 'RPC Request failed.' }), true);
  assert.equal(isRpcRateLimitError({ cause: { code: 429, message: 'Rate Limit Hit' } }), true);
  assert.equal(isRpcRateLimitError({ details: 'Too Many Requests' }), true);
  assert.equal(isRpcRateLimitError({ code: 500, message: 'internal server error' }), false);
  assert.equal(isRpcRateLimitError(null), false);
}

const txn = Number((await pool.query('SELECT COUNT(*) n FROM transactions')).rows[0].n);
assert.ok(Number.isFinite(txn), 'countable'); // (the store/dynasty rails write zero ledger rows by design — proven in test/store.js; here the streams simply must not throw on it)

console.log('✅ watcher test passed — confirmation-depth gating (reorg-safe), downtime backfill, cursor advance and idempotent reprocessing for the fee + Claimed + reserve-bond + PackagePaid + Dynasty streams; the retired-sku payment holds its cursor for a human while a MALFORMED log is skipped so it can never wedge a stream; and a sold Dynasty portrait is a PHOTOGRAPH (frozen at first transfer, one-way)');
await app.close();
