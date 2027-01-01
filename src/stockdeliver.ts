import type { DbPool, DomainRow, DomainValue, PoolClientLike } from './types.ts';
// ═══ THE STOCK DELIVERY RAIL — treasury-bought stock lands in the STREET DEED (brokers §3.4) ═══

import { GameError } from './game.ts';
import { getAddress, keccak256, toBytes } from 'viem';
import { approvedStockTokenAddressMap } from './stockcatalog.ts';

const CANONICAL_6551_REGISTRY = '0x000000006551c19487814612e58FE06813775758';
const ZERO_SALT = '0x0000000000000000000000000000000000000000000000000000000000000000';
const num = (n: DomainValue) => Number(n || 0);
const round6 = (n: DomainValue) => Math.round(n * 1e6) / 1e6;
const STOCK_RPC_TIMEOUT_MS = Number(process.env.STOCK_RPC_TIMEOUT_MS || 15_000);
const STOCK_KEEPER_LOCK_CLASS = 0x53544b02; // 'STK'+2 — distinct from allocateStock (0x53544b00) and runStockBuyback (0x53544b01)

function strictChainId(raw: string | undefined = process.env.CHAIN_ID): number | null {
  const s = String(raw ?? '').trim();
  if (!/^[1-9]\d*$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Floor decimal string strictly DOWN to at most `decimals` fractional digits so viem's parseUnits
// never rounds half-up and over-delivers tokens with < 6 decimals.
export function floorDecimalForToken(units: DomainValue, decimals: number): string {
  const dec = Math.max(0, Math.min(6, Math.floor(Number(decimals) || 0)));
  let whole: string;
  let frac: string;
  if (typeof units === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(units)) {
    const [w, f = ''] = units.trim().split('.');
    whole = w.replace(/^0+(?=\d)/, '') || '0';
    frac = f;
  } else {
    const n = Number(units);
    if (!Number.isFinite(n) || n <= 0) return '0';
    const s = n.toString();
    const expIdx = s.search(/[eE]/);
    if (expIdx === -1) {
      [whole, frac = ''] = s.split('.');
    } else {
      const mantissa = s.slice(0, expIdx);
      const exp = Number(s.slice(expIdx + 1));
      const [mw, mf = ''] = mantissa.split('.');
      const digits = mw + mf;
      const dotPos = mw.length + exp;
      if (dotPos <= 0) {
        whole = '0';
        frac = '0'.repeat(-dotPos) + digits;
      } else if (dotPos >= digits.length) {
        whole = digits + '0'.repeat(dotPos - digits.length);
        frac = '';
      } else {
        whole = digits.slice(0, dotPos);
        frac = digits.slice(dotPos);
      }
    }
    whole = whole.replace(/^0+(?=\d)/, '') || '0';
  }
  if (dec === 0) return whole;
  const sliced = frac.slice(0, dec).replace(/0+$/, '');
  return sliced ? `${whole}.${sliced}` : whole;
}

export async function deliveryIdFor(epochId: DomainValue, accountId: DomainValue, ticker: DomainValue, offset = 0) {
  const { keccak256, toBytes } = await import('viem');
  return BigInt(keccak256(toBytes(
    `stockdeliver:${epochId}:${accountId}:${String(ticker).toUpperCase()}:${round6(Number(offset) || 0)}`))).toString();
}

export async function deedTbaFor(pool: DbPool, accountId: DomainValue) {
  const mine = (await deedTargetRows(pool)).filter((r: DomainValue) => r.accountId === accountId);
  if (!mine.length) return null;                          // no on-chain deed follows this account
  const row = mine[0];                                    // most recent (deedTargetRows orders)
  const tba = await resolveTba(row.tokenId);
  return tba ? { tba, deedTokenId: row.tokenId, deedName: row.name } : null;
}

// ── THE TARGET RULE — one predicate, three consumers (deedTbaFor / the plan / the board — the
export async function deedTargetRows(pool: DomainValue) {
  const deeds = (await pool.query(
    `SELECT onchain_token_id, name, extracted_by_account, extracted_at, onchain_owner
       FROM street_deeds WHERE extracted_by_account IS NOT NULL`)).rows
    .filter((d: DomainValue) => d.onchain_token_id != null);
  // Exclude burned / stranded deeds (whose ERC-6551 TBA is frozen until re-imported or recovered).
  const frozenRows = (await pool.query(
    "SELECT token_id FROM deed_reimports WHERE status IN ('pending','superseded')")).rows;
  const frozenIds = new Set(frozenRows.map((r: DomainValue) => String(r.token_id)));
  const wallets = (await pool.query(
    'SELECT account_id, wallet_address FROM account_persistent WHERE wallet_address IS NOT NULL')).rows;
  const byWallet = new Map(wallets.map((w: DomainValue) => [String(w.wallet_address).toLowerCase(), w.account_id]));
  const out: DomainValue[] = [];
  for (const d of deeds) {
    if (frozenIds.has(String(d.onchain_token_id))) continue;
    const accountId = d.onchain_owner
      ? (byWallet.get(String(d.onchain_owner).toLowerCase()) || null)  // sold → the buyer (if linked), never the extractor
      : d.extracted_by_account;                                        // no transfer observed → the extractor
    if (accountId) out.push({
      accountId, tokenId: String(d.onchain_token_id), name: d.name,
      at: d.extracted_at ? new Date(d.extracted_at).getTime() : 0,
    });
  }
  out.sort((a: DomainValue, b: DomainValue) => b.at - a.at);   // most recent first — the pick when an account has several
  return out;
}

let _resolveTba = resolveTbaOnchain;
export function __setTbaResolver(fn: DomainValue) { _resolveTba = fn || resolveTbaOnchain; }
export async function resolveTba(tokenId: DomainValue) { return _resolveTba(tokenId); }

async function resolveTbaOnchain(tokenId: DomainValue) {
  const rpc = process.env.CHAIN_RPC_URL;
  const deedAddr = process.env.STREET_DEED_ADDRESS;
  const impl = process.env.ERC6551_ACCOUNT_IMPL;
  const chainId = strictChainId();
  if (!rpc || !deedAddr || !impl || chainId === null) return null;
  const { createPublicClient, http, isAddress, getAddress } = await import('viem');
  if (!isAddress(deedAddr) || !isAddress(impl)) return null;
  const registry = process.env.ERC6551_REGISTRY || CANONICAL_6551_REGISTRY;
  if (!isAddress(registry)) return null;
  const client = createPublicClient({ transport: http(rpc, { timeout: STOCK_RPC_TIMEOUT_MS }) });
  try {
    if (chainId !== Number(await client.getChainId())) return null;   // wrong-chain guard
    const abi = [{ type: 'function', name: 'account', stateMutability: 'view',
      inputs: [
        { name: 'implementation', type: 'address' }, { name: 'salt', type: 'bytes32' },
        { name: 'chainId', type: 'uint256' }, { name: 'tokenContract', type: 'address' },
        { name: 'tokenId', type: 'uint256' }],
      outputs: [{ name: '', type: 'address' }] }];
    const baseSalt = process.env.ERC6551_SALT || ZERO_SALT;
    let salt = baseSalt;
    try {
      const saltAbi = [{ type: 'function', name: 'tbaSalt', stateMutability: 'view',
        inputs: [{ name: 'tokenId', type: 'uint256' }, { name: 'baseSalt', type: 'bytes32' }],
        outputs: [{ name: '', type: 'bytes32' }] }];
      salt = await client.readContract({
        address: getAddress(deedAddr), abi: saltAbi, functionName: 'tbaSalt',
        args: [BigInt(tokenId), baseSalt as `0x${string}`],
      }) as string;
    } catch (err: unknown) {
      // Only fall back to baseSalt on explicit EVM revert / missing selector (legacy StreetDeed);
      // fail closed (return null) on any RPC/transport/timeout error so gen >= 2 never routes to gen 1.
      const errObj = err as { name?: string; cause?: { name?: string }; shortMessage?: string } | null;
      const isContractRevert = errObj?.name === 'ContractFunctionZeroDataError'
        || errObj?.cause?.name === 'ContractFunctionZeroDataError'
        || errObj?.cause?.name === 'ContractFunctionRevertedError'
        || /reverted|returned no data/i.test(String(errObj?.shortMessage || ''));
      if (!isContractRevert) return null;
    }
    const addr = await client.readContract({
      address: getAddress(registry), abi, functionName: 'account',
      args: [getAddress(impl), salt, BigInt(chainId), getAddress(deedAddr), BigInt(tokenId)] });
    return addr;
  } catch { return null; }
}

// ══ THE VAULT'S RECORD — what a street's token-bound account has RECEIVED (red-team follow-up) ══
export async function vaultHistoryFor(client: PoolClientLike, names: DomainValue = []) {
  const out = new Map<DomainValue, DomainValue>();
  const uniq: DomainValue = [...new Set((names || []).filter(Boolean).map(String))];
  if (!uniq.length) return out;
  const { keccak256, toBytes } = await import('viem');
  const byToken = new Map<DomainValue, DomainValue>();                              // tokenId → the street name that derives it
  for (const n of uniq) byToken.set(BigInt(keccak256(toBytes(n))).toString(), n);
  const ids = [...byToken.keys()];
  const rows = (await client.query(
    `SELECT deed_token_id, ticker, units, tba FROM stock_deliveries
       WHERE status='delivered' AND tx_hash IS NOT NULL AND deed_token_id IN (${ids.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',')})`,
    ids)).rows;
  for (const r of rows) {
    const name = byToken.get(String(r.deed_token_id));
    if (!name) continue;
    const v = out.get(name) || { tokenId: String(r.deed_token_id), tba: null, received: [] };
    if (r.tba && !v.tba) v.tba = r.tba;                   // the recorded TBA — no RPC needed to publish it
    const line = v.received.find((x: DomainValue) => x.ticker === r.ticker);
    if (line) line.units = round6(line.units + num(r.units));
    else v.received.push({ ticker: r.ticker, units: round6(num(r.units)) });
    out.set(name, v);
  }
  for (const v of out.values()) v.received.sort((a: DomainValue, b: DomainValue) => b.units - a.units);
  return out;
}

const DECIMALS_ABI = [{ type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] }];
const decCache = new Map<DomainValue, DomainValue>();
export async function tokenDecimals(client: DomainValue, address: DomainValue) {
  const key = String(address).toLowerCase();
  if (decCache.has(key)) return decCache.get(key);
  const d = Number(await client.readContract({ address, abi: DECIMALS_ABI, functionName: 'decimals' }));
  if (!Number.isInteger(d) || d < 0 || d > 18) {
    throw new Error(`stock token ${address} reports ${d} decimals — refusing to move stock in a unit we cannot trust`);
  }
  decCache.set(key, d);
  return d;
}
export function __clearDecimalsCache() { decCache.clear(); }   // tests only

export async function vaultLiveBalances(name: DomainValue) {
  const { keccak256, toBytes } = await import('viem');
  const tokenId = BigInt(keccak256(toBytes(String(name)))).toString();
  const tba = await resolveTba(tokenId);                  // null when unconfigured/unreachable/wrong-chain
  const tokens = stockTokenAddresses();
  if (!tba || !Object.keys(tokens).length) return { live: false, tokenId, tba: tba || null, holds: [] };
  const { createPublicClient, http, isAddress, getAddress, formatUnits } = await import('viem');
  const client = createPublicClient({ transport: http(process.env.CHAIN_RPC_URL, { timeout: STOCK_RPC_TIMEOUT_MS }) });
  const abi = [{ type: 'function', name: 'balanceOf', stateMutability: 'view',
    inputs: [{ name: 'a', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] }];
  const holds: DomainValue[] = [];
  for (const [ticker, addr] of Object.entries(tokens)) {
    if (!isAddress(addr)) continue;
    try {
      const dec = await tokenDecimals(client, getAddress(addr));
      const bal: DomainValue = await client.readContract({ address: getAddress(addr), abi, functionName: 'balanceOf', args: [tba] });
      const units = Number(formatUnits(bal, dec));
      if (units > 0) holds.push({ ticker, units: round6(units) });
    } catch { holds.push({ ticker, units: null }); }      // unreadable ≠ empty
  }
  holds.sort((a: DomainValue, b: DomainValue) => (b.units || 0) - (a.units || 0));
  return { live: true, tokenId, tba, holds };
}

export async function planStockDeliveries(pool: DbPool) {
  const targets = await deedTargetRows(pool);
  const best = new Map<DomainValue, DomainValue>();
  for (const t of targets) if (!best.has(t.accountId)) best.set(t.accountId, t); // rows arrive most-recent-first
  const rows = (await pool.query(
    'SELECT epoch_id, account_id, ticker, units, delivered_units FROM stock_allocations WHERE units > delivered_units')).rows;
  const seen = new Set<DomainValue>();
  const plan: DomainValue[] = [];
  for (const r of rows) {
    const tgt = best.get(r.account_id);
    if (!tgt) continue;   // owed, but no on-chain deed follows this account — it waits
    const key = `${r.epoch_id}|${r.account_id}|${String(r.ticker).toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const done = round6(num(r.delivered_units));
    const outstanding = round6(num(r.units) - done);
    if (!(outstanding > 0)) continue;
    plan.push({
      epochId: r.epoch_id, accountId: r.account_id, ticker: String(r.ticker).toUpperCase(),
      units: outstanding, deliveredUnits: done, deedTokenId: tgt.tokenId, deedName: tgt.name,
    });
  }
  return plan;
}

export async function stageStockDelivery(pool: DbPool, { epochId, accountId, ticker, units, simulate = false }: DomainValue = {}) {
  const tk = String(ticker || '').trim().toUpperCase();
  if (!tk) throw new GameError('ticker', 'A delivery needs a ticker.');
  const u = num(units);
  if (!(Number.isFinite(u) && u > 0)) throw new GameError('units', 'units must be > 0');
  const tgt = await deedTbaFor(pool, accountId);
  if (!tgt) throw new GameError('no_target',
    'No delivery target: the account has no extracted Street Deed on-chain (or the chain is unconfigured). The allocation waits until a deed is extracted.');
  const alloc = (await pool.query(
    'SELECT units, delivered_units FROM stock_allocations WHERE epoch_id=$1 AND account_id=$2 AND ticker=$3',
    [epochId, accountId, tk])).rows[0];
  if (!alloc) throw new GameError('no_allocation', 'No matching stock allocation exists for this epoch, account, and ticker.');
  const offset = round6(num(alloc.delivered_units));
  const remaining = round6(num(alloc.units) - offset);
  const reqUnits = round6(u);
  if (!(reqUnits > 0) || reqUnits > remaining) {
    throw new GameError('units', `Requested units (${reqUnits}) exceed remaining undelivered allocation (${remaining}).`);
  }
  const deliveryId = await deliveryIdFor(epochId, accountId, tk, offset);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = (await client.query(
      'SELECT status, tba, deed_token_id, sent_at, tx_hash FROM stock_deliveries WHERE delivery_id=$1 FOR UPDATE', [deliveryId])).rows[0];
    if (existing) {
      // Never rewrite tba/deed_token_id once a pending delivery has already been claimed, signed, or sent on-chain.
      const locked = Boolean(existing.sent_at || existing.tx_hash);
      if (existing.status === 'pending' && !locked
        && (String(existing.tba || '') !== String(tgt.tba) || String(existing.deed_token_id || '') !== String(tgt.deedTokenId))) {
        await client.query(
          "UPDATE stock_deliveries SET tba=$2, deed_token_id=$3 WHERE delivery_id=$1 AND status='pending' AND sent_at IS NULL AND tx_hash IS NULL",
          [deliveryId, tgt.tba, tgt.deedTokenId]);
      }
      await client.query('COMMIT');
      return {
        staged: false, duplicate: true, deliveryId, status: existing.status,
        tba: locked ? existing.tba : tgt.tba,
        deedTokenId: locked ? existing.deed_token_id : tgt.deedTokenId,
      };
    }
    const lockedAlloc = (await client.query(
      'SELECT units, delivered_units FROM stock_allocations WHERE epoch_id=$1 AND account_id=$2 AND ticker=$3 FOR UPDATE',
      [epochId, accountId, tk])).rows[0];
    if (!lockedAlloc) throw new GameError('no_allocation', 'No matching stock allocation exists for this epoch, account, and ticker.');
    const lockedOffset = round6(num(lockedAlloc.delivered_units));
    const lockedRemaining = round6(num(lockedAlloc.units) - lockedOffset);
    if (lockedOffset !== offset || reqUnits > lockedRemaining) {
      throw new GameError('units', `Requested units (${reqUnits}) exceed remaining undelivered allocation (${lockedRemaining}).`);
    }
    await client.query(
      `INSERT INTO stock_deliveries (delivery_id, epoch_id, account_id, ticker, units, deed_token_id, tba, tx_hash, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8)`,
      [deliveryId, epochId, accountId, tk, reqUnits, tgt.deedTokenId, tgt.tba, simulate ? 'simulated' : 'pending']);
    await client.query('COMMIT');
    return { staged: true, deliveryId, tba: tgt.tba, deedTokenId: tgt.deedTokenId, units: reqUnits,
      ticker: tk, status: simulate ? 'simulated' : 'pending' };
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    if (e?.code === '23505') return { staged: false, duplicate: true, deliveryId };
    throw e;
  } finally { client.release(); }
}

export async function confirmStockDelivered(pool: DbPool, { deliveryId, txHash, units, to }: DomainValue = {}) {
  const id = String(deliveryId || '').trim();
  if (!id) throw new GameError('delivery_id', 'confirm needs a deliveryId.');
  if (!txHash) throw new GameError('tx', 'confirm needs the on-chain txHash.');
  let parsedUnits: number | null = null;
  if (units !== undefined && units !== null) {
    const u = round6(num(units));
    if (!(Number.isFinite(u) && u > 0)) {
      throw new GameError('units', 'confirm requires positive delivered units.');
    }
    parsedUnits = u;
  }
  const resolvedTo = to !== undefined && to !== null && String(to).trim() !== '' ? String(to).trim() : null;
  let resolvedDeedTokenId: string | null = null;
  if (resolvedTo) {
    const preRow = (await pool.query('SELECT tba, deed_token_id FROM stock_deliveries WHERE delivery_id=$1', [id])).rows[0];
    if (preRow && String(preRow.tba || '').toLowerCase() !== resolvedTo.toLowerCase()) {
      const prior = (await pool.query(
        'SELECT deed_token_id FROM stock_deliveries WHERE lower(tba)=lower($1) LIMIT 1',
        [resolvedTo],
      )).rows[0];
      if (prior?.deed_token_id) {
        resolvedDeedTokenId = String(prior.deed_token_id);
      } else {
        const deeds = (await pool.query(
          'SELECT onchain_token_id FROM street_deeds WHERE onchain_token_id IS NOT NULL',
        )).rows;
        for (const d of deeds) {
          const candidate = await resolveTba(String(d.onchain_token_id));
          if (candidate && String(candidate).toLowerCase() === resolvedTo.toLowerCase()) {
            resolvedDeedTokenId = String(d.onchain_token_id);
            break;
          }
        }
      }
    }
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = (await client.query('SELECT * FROM stock_deliveries WHERE delivery_id=$1 FOR UPDATE', [id])).rows[0];
    if (!row) { await client.query('COMMIT'); return { confirmed: false, unknown: true }; }
    if (row.status === 'delivered') { await client.query('COMMIT'); return { confirmed: false, duplicate: true }; }
    if (row.status !== 'pending') { await client.query('COMMIT'); return { confirmed: false, notPending: true, status: row.status }; }
    const deliveredUnits = parsedUnits ?? round6(num(row.units));
    const finalTba = resolvedTo ?? row.tba;
    const finalDeedTokenId = resolvedDeedTokenId ?? row.deed_token_id;
    await client.query(
      "UPDATE stock_deliveries SET status='delivered', tx_hash=$2, units=$3, tba=$4, deed_token_id=$5 WHERE delivery_id=$1",
      [id, txHash, deliveredUnits, finalTba, finalDeedTokenId]);
    _signedDeliveryById.delete(id);
    const tkU = String(row.ticker).toUpperCase();
    const a = (await client.query(
      'SELECT units, delivered_units FROM stock_allocations WHERE epoch_id=$1 AND account_id=$2 AND ticker=$3 FOR UPDATE',
      [row.epoch_id, row.account_id, tkU])).rows[0];
    if (a) {
      const done = round6(num(a.delivered_units) + deliveredUnits);
      await client.query(
        'UPDATE stock_allocations SET delivered_units=$4, delivered=$5 WHERE epoch_id=$1 AND account_id=$2 AND ticker=$3',
        [row.epoch_id, row.account_id, tkU, done, done >= num(a.units)]);
    }
    await client.query('COMMIT');
    return { confirmed: true, ticker: String(row.ticker).toUpperCase(), units: deliveredUnits, tba: finalTba, deedTokenId: finalDeedTokenId };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

export async function deliverStock(pool: DbPool, { epochId, accountId, ticker, units, txHash = null }: DomainValue = {}) {
  const staged = await stageStockDelivery(pool, { epochId, accountId, ticker, units, simulate: !txHash });
  if (txHash && staged.deliveryId) {
    const c = await confirmStockDelivered(pool, { deliveryId: staged.deliveryId, txHash });
    return { ...staged, ...c };
  }
  return staged;
}

// ═══ THE DELIVERY KEEPER — the tx sender that drives StockVault.deliver (chain-dormant) ═══
const RESEND_MS = 10 * 60 * 1000;                        // a claimed-but-unconfirmed send retries after this

export const DELIVERY_AUTHORIZATION_TYPES = {
  DeliveryAuthorization: [
    { name: 'deliveryId', type: 'uint256' },
    { name: 'epochHash', type: 'bytes32' },
    { name: 'accountHash', type: 'bytes32' },
    { name: 'token', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'units', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
};

export function deliveryAuthorizationMessage({ deliveryId, epochId, accountId, token, to, units, deadline }: DomainValue) {
  return {
    deliveryId: BigInt(deliveryId),
    epochHash: keccak256(toBytes(String(epochId))),
    accountHash: keccak256(toBytes(String(accountId))),
    token: getAddress(token),
    to: getAddress(to),
    units: BigInt(units),
    deadline: BigInt(deadline),
  };
}

let _sendDeliver = sendDeliverOnchain;                   // the test seam (the __setTbaResolver discipline)
export function __setTxSender(fn: DomainValue) { _sendDeliver = fn || sendDeliverOnchain; }

export function stockTokenAddresses() {
  try {
    const raw = JSON.parse(process.env.STOCK_TOKEN_ADDRESSES || '{}');
    const map: DomainRow = {};
    for (const [k, v] of Object.entries(raw || {})) map[String(k).toUpperCase()] = v;
    return map;
  } catch { return {}; }                                 // a malformed env reads as "no addresses" — every ticker skips by name
}
export const deliveryKeeperReady = () =>
  !!(process.env.CHAIN_RPC_URL && process.env.STOCK_VAULT_ADDRESS && process.env.STOCK_KEEPER_PK && strictChainId() !== null);

export async function runStockDeliveryKeeper(pool: DbPool, opts: DomainValue = {}) {
  const seamed = _sendDeliver !== sendDeliverOnchain;
  if (!seamed && !deliveryKeeperReady()) return { dormant: true };
  let lockConn: DomainValue = null, acquisitionKnown = false, acquired = false;
  try {
    if (process.env.DATABASE_URL) {
      lockConn = await pool.connect();
      acquired = (await lockConn.query('SELECT pg_try_advisory_lock($1,$2) AS ok', [STOCK_KEEPER_LOCK_CLASS, 0])).rows[0].ok;
      acquisitionKnown = true;
      if (!acquired) return { dormant: false, sent: [], skipped: [{ why: 'locked' }] };
    }
    const tokens = opts.tokens || await approvedStockTokenAddressMap(pool);
    const plan = await planStockDeliveries(pool);
    const out: DomainRow = { dormant: false, sent: [], skipped: [] };
    let decimalsClient: unknown = opts.publicClient || null;
    if (!decimalsClient && !seamed && process.env.CHAIN_RPC_URL) {
      const { createPublicClient, http } = await import('viem');
      decimalsClient = createPublicClient({ transport: http(process.env.CHAIN_RPC_URL, { timeout: STOCK_RPC_TIMEOUT_MS }) });
    }
    const resolveDecimalsFor = async (ticker: string, tokenAddr: string): Promise<number | null> => {
      if (opts.decimals && typeof opts.decimals === 'object' && ticker in opts.decimals) {
        const d = Number(opts.decimals[ticker]);
        return Number.isInteger(d) && d >= 0 && d <= 18 ? d : null;
      }
      if (decimalsClient) {
        return await tokenDecimals(decimalsClient, getAddress(tokenAddr));
      }
      return null;
    };
    for (const p of plan) {
      const token = tokens[p.ticker];
      if (!token) { out.skipped.push({ ticker: p.ticker, accountId: p.accountId, why: 'no_token_address' }); continue; }
      let deliverableUnits = p.units;
      try {
        const dec = await resolveDecimalsFor(p.ticker, token);
        if (dec !== null) {
          const flooredStr = floorDecimalForToken(p.units, dec);
          const flooredNum = round6(Number(flooredStr));
          if (!(flooredNum > 0)) {
            out.skipped.push({ ticker: p.ticker, accountId: p.accountId, units: p.units, why: 'below_token_unit' });
            continue;
          }
          deliverableUnits = flooredNum;
        }
      } catch (e: unknown) {
        out.skipped.push({ ticker: p.ticker, accountId: p.accountId, why: 'send_failed', error: (e as Error)?.message });
        continue;
      }
      let staged: DomainValue;
      try { staged = await stageStockDelivery(pool, { ...p, units: deliverableUnits }); }
      catch (e: DomainValue) {
        if (e?.code === 'no_target') { out.skipped.push({ ticker: p.ticker, accountId: p.accountId, why: 'no_target' }); continue; }
        throw e;
      }
      const deliveryId = staged.deliveryId;
      const cutoff = new Date(Date.now() - (opts.resendMs ?? RESEND_MS));
      const claimed = await pool.query(
        `UPDATE stock_deliveries SET sent_at=now()
          WHERE delivery_id=$1 AND status='pending' AND (sent_at IS NULL OR sent_at < $2)
          RETURNING tba, units, ticker, deed_token_id, tx_hash`, [deliveryId, cutoff]);
      if (!claimed.rowCount) {
        out.skipped.push({ deliveryId, ticker: p.ticker, why: staged.status === 'simulated' ? 'simulated' : 'in_flight_or_done' });
        continue;
      }
      let signedHash: string | null = claimed.rows[0].tx_hash ? String(claimed.rows[0].tx_hash) : null;
      const onSigned = async ({ txHash: h }: { txHash: string }) => {
        signedHash = h;
        await pool.query(
          "UPDATE stock_deliveries SET tx_hash=$2 WHERE delivery_id=$1 AND status='pending'",
          [deliveryId, h]);
      };
      const onCleared = async () => {
        signedHash = null;
        await pool.query(
          "UPDATE stock_deliveries SET tx_hash=NULL WHERE delivery_id=$1 AND status='pending'",
          [deliveryId]);
      };
      try {
        const txHash = await _sendDeliver({
          deliveryId, token, to: claimed.rows[0].tba,
          units: round6(num(claimed.rows[0].units)), ticker: p.ticker,
          epochId: p.epochId, accountId: p.accountId,
          deedTokenId: claimed.rows[0].deed_token_id,
          existingTxHash: signedHash,
          onSigned,
          onCleared,
        });
        if (txHash && txHash !== signedHash) {
          await pool.query(
            "UPDATE stock_deliveries SET tx_hash=COALESCE(tx_hash, $2) WHERE delivery_id=$1 AND status='pending'",
            [deliveryId, txHash]);
        }
        out.sent.push({ deliveryId, ticker: p.ticker, accountId: p.accountId, units: round6(num(claimed.rows[0].units)), txHash: txHash || null });
      } catch (e: DomainValue) {
        const ambiguous = Boolean(e?.broadcastAmbiguous || signedHash);
        if (ambiguous) {
          const persistedHash = signedHash || (typeof e?.txHash === 'string' ? e.txHash : null);
          if (persistedHash && !signedHash) {
            await pool.query(
              "UPDATE stock_deliveries SET tx_hash=COALESCE(tx_hash, $2) WHERE delivery_id=$1 AND status='pending'",
              [deliveryId, persistedHash]);
          }
          out.skipped.push({ deliveryId, ticker: p.ticker, why: 'broadcast_ambiguous', txHash: persistedHash, error: e?.message });
        } else {
          await pool.query("UPDATE stock_deliveries SET sent_at=NULL WHERE delivery_id=$1 AND status='pending' AND tx_hash IS NULL", [deliveryId]);
          out.skipped.push({ deliveryId, ticker: p.ticker, why: e?.code === 'below_token_unit' ? 'below_token_unit' : 'send_failed', error: e?.message });
        }
      }
    }
    return out;
  } finally {
    if (lockConn) {
      let discard = !acquisitionKnown;
      if (acquired) {
        try { await lockConn.query('SELECT pg_advisory_unlock($1,$2)', [STOCK_KEEPER_LOCK_CLASS, 0]); }
        catch { discard = true; }
      }
      lockConn.release(discard || undefined);
    }
  }
}

const NONCE_CACHE_TTL_MS = 15_000;
let _deliverQueue: Promise<unknown> = Promise.resolve();
const _nextNonceBySigner = new Map<string, { nonce: number; basePending: number; since: number }>();
interface SignedDeliveryEntry {
  rawTx: `0x${string}`;
  txHash: `0x${string}`;
  nonce: number;
  signer: string;
  to: string;
  units: string;
}
const _signedDeliveryById = new Map<string, SignedDeliveryEntry>();
function serializeDelivery<T>(fn: () => Promise<T>): Promise<T> {
  const run = _deliverQueue.then(fn, fn);
  _deliverQueue = run.then(() => {}, () => {});
  return run;
}

const DETERMINISTIC_BROADCAST_REJECT_RE = /insufficient funds|intrinsic gas too low|execution reverted|oversized data|invalid sender|max fee per gas less than block base fee|fee cap less than block base fee/i;
const ALREADY_KNOWN_RE = /already known|known transaction/i;

async function receiptOrNull(pub: { getTransactionReceipt: (args: { hash: `0x${string}` }) => Promise<{ status?: string } | null> }, hash: `0x${string}`) {
  try {
    return await pub.getTransactionReceipt({ hash });
  } catch (err: unknown) {
    if ((err as { name?: string } | null)?.name === 'TransactionReceiptNotFoundError') return null;
    if (/not found|could not be found/i.test(String((err as Error | null)?.message || ''))) return null;
    throw err;
  }
}

async function sendDeliverOnchain({ deliveryId, token, to, units, epochId, accountId, existingTxHash = null, onSigned, onCleared }: DomainValue) {
  return serializeDelivery(async () => {
    const rpc = process.env.CHAIN_RPC_URL;
    const vault = process.env.STOCK_VAULT_ADDRESS;
    const pk: DomainValue = process.env.STOCK_KEEPER_PK;
    const chainId = strictChainId();
    if (!rpc || !vault || !pk) throw new Error('delivery keeper unconfigured');
    if (chainId === null) {
      throw new Error('delivery keeper: CHAIN_ID must be a positive integer — refusing to send');
    }
    const { createWalletClient, createPublicClient, encodeFunctionData, http, parseUnits } = await import('viem');
    const { privateKeyToAccount } = await import('viem/accounts');
    const pub = createPublicClient({ transport: http(rpc, { timeout: STOCK_RPC_TIMEOUT_MS }) });
    const liveChainId = Number(await pub.getChainId());
    if (chainId !== liveChainId)
      throw new Error('delivery keeper: RPC chain does not match CHAIN_ID — refusing to send');
    const chain = { id: chainId, name: 'omerta-chain',
      nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [rpc] } } };
    const account = privateKeyToAccount((pk.startsWith('0x') ? pk : `0x${pk}`) as `0x${string}`);
    const wallet = createWalletClient({ account, chain, transport: http(rpc, { timeout: STOCK_RPC_TIMEOUT_MS }) });
    const signerKey = account.address.toLowerCase();
    const idKey = String(deliveryId);

    // If a signed transaction hash was already persisted for this delivery, reconcile or rebroadcast
    // those exact signed bytes rather than allocating a fresh nonce or targeting a rewritten TBA.
    if (existingTxHash && /^0x[0-9a-f]{64}$/i.test(String(existingTxHash))) {
      const priorHash = String(existingTxHash) as `0x${string}`;
      const existingReceipt = await receiptOrNull(pub, priorHash);
      if (existingReceipt) {
        _signedDeliveryById.delete(idKey);
        if (existingReceipt.status === 'success') return priorHash;
        await onCleared?.();
        throw new Error(`delivery keeper: prior transaction ${priorHash} reverted on-chain`);
      }
      const cachedSigned = _signedDeliveryById.get(idKey);
      if (cachedSigned && cachedSigned.txHash.toLowerCase() === priorHash.toLowerCase()) {
        const minedNonce = Number(await pub.getTransactionCount({ address: account.address, blockTag: 'latest' }));
        if (minedNonce > cachedSigned.nonce) {
          const recheck = await receiptOrNull(pub, priorHash);
          if (recheck?.status === 'success') {
            _signedDeliveryById.delete(idKey);
            return priorHash;
          }
          _signedDeliveryById.delete(idKey);
          await onCleared?.();
          throw new Error(`delivery keeper: nonce ${cachedSigned.nonce} consumed without receipt for ${priorHash}`);
        }
        try {
          await pub.sendRawTransaction({ serializedTransaction: cachedSigned.rawTx });
          return cachedSigned.txHash;
        } catch (err: unknown) {
          const msg = String((err as Error | null)?.message || '');
          if (ALREADY_KNOWN_RE.test(msg)) return cachedSigned.txHash;
          throw Object.assign(err instanceof Error ? err : new Error(msg), {
            broadcastAmbiguous: true,
            txHash: cachedSigned.txHash,
          });
        }
      }
      throw Object.assign(
        new Error(`delivery keeper: persisted transaction ${priorHash} is awaiting confirmation`),
        { broadcastAmbiguous: true, txHash: priorHash },
      );
    }

    const decimals = await tokenDecimals(pub, getAddress(token));
    const flooredStr = floorDecimalForToken(units, decimals);
    const rawUnits = parseUnits(flooredStr, decimals);
    if (rawUnits <= 0n) {
      throw Object.assign(
        new Error(`delivery keeper: floored units ${flooredStr} rounds to zero for ${decimals}-decimal token`),
        { code: 'below_token_unit' },
      );
    }

    const pendingNonce = Number(await pub.getTransactionCount({ address: account.address, blockTag: 'pending' }));
    const now = Date.now();
    const cached = _nextNonceBySigner.get(signerKey);
    let nonce = pendingNonce;
    let basePending = pendingNonce;
    let since = now;
    if (cached && cached.nonce > pendingNonce) {
      if (pendingNonce > cached.basePending) {
        nonce = cached.nonce;
        basePending = pendingNonce;
        since = now;
      } else if (now - cached.since < NONCE_CACHE_TTL_MS) {
        nonce = cached.nonce;
        basePending = cached.basePending;
        since = cached.since;
      } else {
        _nextNonceBySigner.delete(signerKey);
      }
    }

    const allocationPk = process.env.STOCK_ALLOCATION_SIGNER_PK;
    let data: `0x${string}`;
    if (allocationPk) {
      const rawTtl = Number(process.env.STOCK_AUTH_TTL_SEC ?? 900);
      // Cap at 3540s (60s skew headroom below StockVault.MAX_AUTH_TTL = 3600s) and reject NaN.
      const ttl = Math.min(3540, Math.max(60, Number.isFinite(rawTtl) ? Math.floor(rawTtl) : 900));
      const message = deliveryAuthorizationMessage({
        deliveryId, epochId, accountId, token, to, units: rawUnits,
        deadline: BigInt(Math.floor(Date.now() / 1000) + ttl),
      });
      const signature = await privateKeyToAccount((allocationPk.startsWith('0x') ? allocationPk : `0x${allocationPk}`) as `0x${string}`)
        .signTypedData({
          domain: { name: 'OMERTA StockVault', version: '1', chainId: chain.id,
            verifyingContract: getAddress(vault) },
          types: DELIVERY_AUTHORIZATION_TYPES,
          primaryType: 'DeliveryAuthorization',
          message,
        });
      const abi = [{ type: 'function', name: 'deliverAuthorized', stateMutability: 'nonpayable',
        inputs: [
          { name: 'auth', type: 'tuple', components: [
            { name: 'deliveryId', type: 'uint256' }, { name: 'epochHash', type: 'bytes32' },
            { name: 'accountHash', type: 'bytes32' }, { name: 'token', type: 'address' },
            { name: 'to', type: 'address' }, { name: 'units', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
          ] },
          { name: 'signature', type: 'bytes' },
        ], outputs: [] }] as const;
      data = encodeFunctionData({ abi, functionName: 'deliverAuthorized', args: [message, signature] });
    } else {
      const abi = [{ type: 'function', name: 'deliver', stateMutability: 'nonpayable',
        inputs: [{ name: 'deliveryId', type: 'uint256' }, { name: 'token', type: 'address' },
          { name: 'to', type: 'address' }, { name: 'units', type: 'uint256' }], outputs: [] }] as const;
      data = encodeFunctionData({ abi, functionName: 'deliver', args: [BigInt(deliveryId), getAddress(token), getAddress(to), rawUnits] });
    }

    const prepared = await wallet.prepareTransactionRequest({
      account,
      to: getAddress(vault),
      data,
      value: 0n,
      nonce,
    });
    const rawTx = await wallet.signTransaction({ ...prepared, account });
    const txHash = keccak256(rawTx);
    _signedDeliveryById.set(idKey, { rawTx, txHash, nonce, signer: signerKey, to: getAddress(to), units: flooredStr });
    await onSigned?.({ txHash, rawTx, nonce });

    try {
      const sentHash = await pub.sendRawTransaction({ serializedTransaction: rawTx });
      if (sentHash && sentHash.toLowerCase() !== txHash.toLowerCase()) {
        throw Object.assign(new Error(`delivery keeper: RPC returned ${sentHash} for signed ${txHash}`), {
          broadcastAmbiguous: true,
          txHash,
        });
      }
    } catch (e: unknown) {
      const msg = String((e as Error | null)?.message || '');
      if (ALREADY_KNOWN_RE.test(msg)) {
        _nextNonceBySigner.set(signerKey, { nonce: nonce + 1, basePending, since });
        return txHash;
      }
      _nextNonceBySigner.delete(signerKey);
      if (DETERMINISTIC_BROADCAST_REJECT_RE.test(msg)) {
        const rcpt = await receiptOrNull(pub, txHash).catch(() => null);
        if (!rcpt) {
          _signedDeliveryById.delete(idKey);
          await onCleared?.();
          throw e;
        }
      }
      throw Object.assign(e instanceof Error ? e : new Error(msg), {
        broadcastAmbiguous: true,
        txHash,
      });
    }
    _nextNonceBySigner.set(signerKey, { nonce: nonce + 1, basePending, since });
    return txHash;
  });
}

export async function stockDeliveryBoard(pool: DbPool) {
  const owed = (await pool.query('SELECT ticker, COALESCE(SUM(units),0) u FROM stock_allocations GROUP BY ticker')).rows;
  const del = (await pool.query("SELECT ticker, COALESCE(SUM(units),0) u FROM stock_deliveries WHERE status='delivered' GROUP BY ticker")).rows;
  const delByTicker = new Map(del.map((r: DomainValue) => [String(r.ticker).toUpperCase(), num(r.u)]));
  const tickers = owed.map((r: DomainValue) => {
    const t = String(r.ticker).toUpperCase();
    const allocated = round6(num(r.u));
    const delivered = round6(delByTicker.get(t) || 0);
    return { ticker: t, allocated, delivered, pending: round6(Math.max(0, allocated - delivered)) };
  });
  const owedAccts = (await pool.query(
    'SELECT DISTINCT account_id FROM stock_allocations WHERE units > delivered_units')).rows.map((r: DomainValue) => r.account_id);
  const withDeed = new Set((await deedTargetRows(pool)).map((r: DomainValue) => r.accountId));
  const waiting = owedAccts.filter((a: DomainValue) => !withDeed.has(a)).length;
  return { tickers, waitingOnADeed: waiting, chain: !!(process.env.CHAIN_RPC_URL && process.env.STREET_DEED_ADDRESS) };
}
