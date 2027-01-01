import type { AccountPersistentRecord, ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// ═══ THE TREASURY — the ETH vault, and (since 2026-08-10) the stock reserve beside it ═══
import crypto from 'node:crypto';
import { GameError } from './game.ts';
import { spendOmr } from './vanity.ts';
import { recordCommunityRevenue } from './community.ts';
import { BONDS, PORTFOLIO, SELL_TAX, TREASURY, COMMUNITY, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';
import { readPrimaryOracle } from './oracle.ts';

const round6 = (n: DomainValue) => Math.round(n * 1e6) / 1e6;
const floor6 = (n: DomainValue) => Math.floor(n * 1e6) / 1e6;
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
const MAX_SAFE_BOOK_AMOUNT = 1e15;
const isBoundedPositive = (raw: number, rounded: number) =>
  Number.isFinite(raw) && Number.isFinite(rounded) && raw > 0 && rounded > 0 && rounded <= MAX_SAFE_BOOK_AMOUNT;

// ── THE PRICE (primary on-chain TWAP oracle with vig_buyback fallback) ──
async function ethPrice(db: Queryable) {
  const oracle = await readPrimaryOracle(db, { maxAgeMs: TREASURY.ORACLE_MAX_AGE_MS });
  if (oracle.stale || !(oracle.omrPerEth && oracle.omrPerEth > 0)) {
    return {
      spot: oracle.omrPerEth,
      price: null,
      stale: true,
      reason: oracle.reason || 'no_price',
      ...(oracle.ageMs != null ? { ageMs: oracle.ageMs } : {}),
      ...(oracle.source ? { source: oracle.source } : {}),
    };
  }
  return {
    spot: oracle.omrPerEth,
    price: round6(oracle.omrPerEth * (1 + TREASURY.CLAIM_PREMIUM_BPS / 10000)),
    stale: false,
    reason: null as string | null,
    ageMs: oracle.ageMs ?? 0,
    source: oracle.source,
  };
}

async function heldAndAllocated(db: Queryable) {
  const held = Number((await db.query('SELECT COALESCE(SUM(rwa_eth),0) s FROM rwa_revenue')).rows[0].s);
  const allocated = Number((await db.query('SELECT COALESCE(SUM(eth),0) s FROM eth_vault')).rows[0].s);
  const spent = Number((await db.query('SELECT COALESCE(SUM(eth_spent),0) s FROM stock_buys WHERE real')).rows[0].s);
  return { held: round6(held), allocated: round6(allocated), spentOnStock: round6(spent),
    available: round6(Math.max(0, held - allocated - spent)) };
}

// ── THE STOCK RESERVE — per-ticker units, held vs owed (brokers §3.2 wall 1) ──
async function stockPerTicker(db: Queryable) {
  const byTicker = new Map<DomainValue, DomainValue>();
  const at = (t: DomainValue) => {
    if (!byTicker.has(t)) byTicker.set(t, { ticker: t, held: 0, allocated: 0 });
    return byTicker.get(t);
  };
  for (const r of (await db.query('SELECT ticker, SUM(units) u FROM stock_buys WHERE real GROUP BY ticker')).rows)
    at(r.ticker).held = round6(Number(r.u));
  for (const r of (await db.query('SELECT ticker, SUM(units) u FROM stock_allocations GROUP BY ticker')).rows)
    at(r.ticker).allocated = round6(Number(r.u));
  for (const t of byTicker.values()) t.available = round6(Math.max(0, t.held - t.allocated));
  return [...byTicker.values()].sort((a: DomainValue, b: DomainValue) => a.ticker.localeCompare(b.ticker));
}

export async function stockBudget(db: Queryable) {
  const { held, allocated, spentOnStock, available } = await heldAndAllocated(db);
  return { heldEth: held, allocatedEth: allocated, spentEth: spentOnStock, spendableEth: available };
}

export async function recordStockBuy(pool: DbPool, { ref, ticker, units, ethSpent, txHash = null, bootstrap = false, checkBudget = false }: DomainValue = {}) {
  const key = String(ref || '').trim();
  const tk = String(ticker || '').trim().toUpperCase();
  if (!key) throw new GameError('ref', 'A fill needs a ref (txHash:logIndex).');
  if (!tk) throw new GameError('ticker', 'A fill needs a ticker.');
  const u = parseStrictFiniteNumber(units);
  const eth = parseStrictFiniteNumber(ethSpent);
  const uRounded = round6(u);
  const ethRounded = round6(eth);
  if (!isBoundedPositive(u, uRounded)) throw new GameError('amount', 'units must be a positive finite number within safe bounds.');
  if (!isBoundedPositive(eth, ethRounded)) throw new GameError('amount', 'ethSpent must be a positive finite number within safe bounds.');
  const rate = round6(ethRounded / uRounded);
  if (!(Number.isFinite(rate) && rate > 0 && rate <= MAX_SAFE_BOOK_AMOUNT)) throw new GameError('price_sanity', 'price per unit must be > 0');
  const real = !!txHash;
  const bookedUnits = real ? uRounded : 0;
  const bookedEth = real ? ethRounded : 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (real && bookedEth > 0 && process.env.DATABASE_URL) {
      await client.query('SELECT pg_advisory_xact_lock($1)', [0x45544856]); // serialize with claimVaulted ('ETHV')
    }
    if ((await client.query('SELECT 1 FROM stock_buys WHERE ref=$1', [key])).rows[0]) {
      await client.query('COMMIT');
      return { recorded: false, duplicate: true };
    }
    // ── WALL 3 LIVES HERE TOO (inside txn after lock to eliminate TOCTOU) ────────────────────────
    {
      const jump = Number(process.env.STOCK_MAX_PRICE_JUMP) || 10;
      const ref0 = Number((await client.query(
        'SELECT price_eth_per_unit p FROM stock_buys WHERE ticker=$1 AND real ORDER BY created_at DESC LIMIT 1',
        [tk])).rows[0]?.p || 0);
      if (ref0 > 0 && (rate > ref0 * jump || rate < ref0 / jump))
        throw new GameError('price_sanity',
          `${rate} ETH/unit is outside ${jump}x of the last real ${tk} print (${ref0}). Units bought are the ceiling on what may be delivered — check the fill.`);
      if (!(ref0 > 0) && real && !bootstrap)
        throw new GameError('price_unanchored',
          `No prior real ${tk} print to check this rate against. Seed the first fill deliberately with bootstrap:true.`);
    }
    if (checkBudget && real && bookedEth > 0) {
      const { available } = await heldAndAllocated(client);
      if (bookedEth > available + 1e-6) {
        throw new GameError('budget', `Only ${available} ETH is available in the treasury — cannot book ${bookedEth} ETH stock buy.`);
      }
    }
    await client.query(
      'INSERT INTO stock_buys (ref, ticker, units, eth_spent, price_eth_per_unit, tx_hash, real) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [key, tk, bookedUnits, bookedEth, rate, txHash, real]);
    await client.query('COMMIT');
    return { recorded: true, ticker: tk, units: bookedUnits, ethSpent: bookedEth, real };
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    if (e?.code === '23505') return { recorded: false, duplicate: true };
    throw e;
  } finally { client.release(); }
}

const KEEPER_LOCK_CLASS = 0x53544b01;  // 'STK'+1 — the SPEND side; allocateStock's 0x53544b00 is the OWED side
export async function runStockBuyback(pool: DbPool, opts: DomainValue = {}) {
  let lockConn: DomainValue = null;
  let acquisitionKnown = !process.env.DATABASE_URL;
  let locked = false;
  try {
    if (process.env.DATABASE_URL) {
      lockConn = await pool.connect();
      const got = (await lockConn.query('SELECT pg_try_advisory_lock($1,$2) AS ok', [KEEPER_LOCK_CLASS, 0])).rows[0]?.ok;
      acquisitionKnown = true;
      if (!got) return { bought: false, reason: 'locked' };
      locked = true;
    }
    return await runStockBuybackInner(pool, opts);
  } finally {
    if (lockConn) {
      let discard = !acquisitionKnown;
      if (locked) {
        try {
          const unlocked = await lockConn.query('SELECT pg_advisory_unlock($1,$2) AS unlocked', [KEEPER_LOCK_CLASS, 0]);
          if (unlocked?.rows?.[0]?.unlocked === false) discard = true;
        } catch {
          discard = true;
        }
      }
      lockConn.release(discard || undefined);
    }
  }
}
async function runStockBuybackInner(pool: DbPool, { ticker, priceEthPerUnit, maxEth, ref, txHash = null }: DomainValue = {}) {
  const tk = String(ticker || '').trim().toUpperCase();
  if (!tk) throw new GameError('ticker', 'A buy needs a ticker.');
  const price = parseStrictFiniteNumber(priceEthPerUnit);
  if (!(Number.isFinite(price) && price > 0 && price <= MAX_SAFE_BOOK_AMOUNT)) throw new GameError('price', 'priceEthPerUnit must be > 0.');

  // ── WALL 4: the root cap. Read the budget, never a looser number derived from `held` alone. ──
  const { spendableEth } = await stockBudget(pool);
  let capEth = spendableEth;
  if (maxEth !== undefined && maxEth !== null && maxEth !== '') {
    const want = parseStrictFiniteNumber(maxEth);
    const wantRounded = round6(want);
    if (!isBoundedPositive(want, wantRounded)) {
      throw new GameError('amount', 'maxEth must be a positive finite number.');
    }
    capEth = Math.min(wantRounded, spendableEth);
  }
  const eth = round6(capEth);
  if (!(eth > 0)) return { bought: false, reason: 'budget', spendableEth };

  // ── WALL 3: continuity against the last REAL print for THIS ticker. ──
  const last = (await pool.query(
    'SELECT price_eth_per_unit p, created_at FROM stock_buys WHERE ticker=$1 AND real ORDER BY created_at DESC LIMIT 1',
    [tk])).rows[0];
  if (!last) return { bought: false, reason: 'no_print', ticker: tk };
  const ageMs = Date.now() - new Date(last.created_at).getTime();
  if (ageMs > TREASURY.KEEPER_MAX_PRICE_AGE_MS)
    return { bought: false, reason: 'stale_price', ticker: tk, ageDays: round6(ageMs / 86400000) };
  const ref0 = Number(last.p);
  const ceiling = round6(ref0 * TREASURY.KEEPER_MAX_PRICE_JUMP);
  const floor = round6(ref0 * TREASURY.KEEPER_MIN_PRICE_FRAC);
  if (price > ceiling) return { bought: false, reason: 'price_high', ticker: tk, price, lastPrint: ref0, ceiling };
  if (price < floor) return { bought: false, reason: 'price_low', ticker: tk, price, lastPrint: ref0, floor };

  const units = round6(eth / price);
  if (!(units > 0)) return { bought: false, reason: 'dust', ticker: tk };
  const rec = await recordStockBuy(pool, { ref: ref || `keeper:${tk}:${crypto.randomUUID()}`, ticker: tk, units, ethSpent: eth, txHash, checkBudget: true });
  return { bought: rec.recorded, ...rec, ticker: tk, price, lastPrint: ref0, spendableEth };
}

export async function allocateStock(client: PoolClientLike, { epochId, accountId, ticker, units }: DomainValue) {
  const tk = String(ticker || '').trim().toUpperCase();
  const want = Number(units);
  if (!(Number.isFinite(want) && want > 0)) throw new GameError('amount', 'units must be > 0');
  if (process.env.DATABASE_URL) await client.query('SELECT pg_advisory_xact_lock($1)', [0x53544b00]); // 'STK'
  const held = Number((await client.query(
    'SELECT COALESCE(SUM(units),0) u FROM stock_buys WHERE real AND ticker=$1', [tk])).rows[0].u);
  const owed = Number((await client.query(
    'SELECT COALESCE(SUM(units),0) u FROM stock_allocations WHERE ticker=$1', [tk])).rows[0].u);
  const free = round6(Math.max(0, held - owed));
  const give = round6(Math.min(want, free));
  if (!(give > 0)) return { units: 0, clamped: true, available: free };
  const upd = await client.query(
    'UPDATE stock_allocations SET units = units + $4, delivered=false WHERE epoch_id=$1 AND account_id=$2 AND ticker=$3',
    [epochId, accountId, tk, give]);
  if (!upd.rowCount) {
    await client.query(
      'INSERT INTO stock_allocations (epoch_id, account_id, ticker, units) VALUES ($1,$2,$3,$4)',
      [epochId, accountId, tk, give]);
  }
  return { units: give, clamped: give < want, available: round6(free - give) };
}

// ── THE DEX SELL TAX ingest (tokenomics v2 §5/§6) ──
// ── THE PRICE WALL, and why the ingest has to own it (2026-08-12) ────────────────────────────────
export async function recordSellTax(pool: DbPool, { ref, omrTaxed, priceOmrPerEth, txHash = null, bootstrap = false }: DomainValue = {}) {
  if (SELL_TAX.BPS === 0) throw new GameError('tax_disabled', 'Sell tax is disabled; no tax revenue can be booked.');
  const key = String(ref || '').trim();
  if (!key) throw new GameError('ref', 'A tax episode needs a ref (txHash:logIndex).');
  const omr = parseStrictFiniteNumber(omrTaxed);
  const omrRounded = round6(omr);
  const price = parseStrictFiniteNumber(priceOmrPerEth);
  if (!isBoundedPositive(omr, omrRounded)) {
    throw new GameError('amount', 'omrTaxed must be a positive finite number within safe bounds.');
  }
  if (!(Number.isFinite(price) && price > 0 && price <= MAX_SAFE_BOOK_AMOUNT)) {
    throw new GameError('price', 'priceOmrPerEth must be > 0 (mainnet: the TWAP the bot realized).');
  }
  const real = !!txHash;
  {
    const jump = Number(process.env.TAX_MAX_PRICE_JUMP) || 10;
    let ref0 = Number((await pool.query(
      'SELECT price_omr_per_eth p FROM sell_tax_events WHERE real ORDER BY created_at DESC LIMIT 1')).rows[0]?.p || 0);
    let anchor = ref0 > 0 ? 'tax' : null;
    if (!(ref0 > 0)) {
      ref0 = Number((await pool.query(
        'SELECT price_omr_per_eth p FROM vig_buyback WHERE real ORDER BY created_at DESC LIMIT 1')).rows[0]?.p || 0);
      if (ref0 > 0) anchor = 'vig';
    }
    if (ref0 > 0 && (price > ref0 * jump || price < ref0 / jump))
      throw new GameError('price_sanity',
        `priceOmrPerEth ${price} is outside ${jump}x of the last ${anchor} print (${ref0}). A tax episode's price decides how much ETH the treasury is recorded as receiving — check the feed.`);
    if (!(ref0 > 0) && real && !bootstrap)
      throw new GameError('price_unanchored',
        'No prior real print to check this price against. Seed the first episode deliberately with bootstrap:true.');
  }
  const grossEth = round6(omrRounded / price);
  if (!(Number.isFinite(grossEth) && grossEth > 0 && grossEth <= MAX_SAFE_BOOK_AMOUNT)) {
    throw new GameError('amount', 'Sell tax gross ETH must be a positive finite amount within safe bounds.');
  }
  const devEth = real ? floor6(grossEth * SELL_TAX.DEV_BPS / SELL_TAX.BPS) : 0;
  const rwaEth = real ? floor6(grossEth * SELL_TAX.RWA_BPS / SELL_TAX.BPS) : 0;
  const communityEth = real ? floor6(grossEth * COMMUNITY.TAX_BPS() / SELL_TAX.BPS) : 0;
  const lpEth = real ? round6(grossEth - devEth - rwaEth - communityEth) : 0;
  if (![devEth, rwaEth, communityEth, lpEth].every((v) => Number.isFinite(v) && v >= 0 && v <= MAX_SAFE_BOOK_AMOUNT)) {
    throw new GameError('amount', 'Sell tax split exceeds safe numeric bounds.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if ((await client.query('SELECT 1 FROM sell_tax_events WHERE ref=$1', [key])).rows[0]) {
      await client.query('COMMIT');
      return { recorded: false, duplicate: true }; // a re-delivered log is a clean no-op
    }
    await client.query(
      'INSERT INTO sell_tax_events (ref, omr_taxed, price_omr_per_eth, gross_eth, dev_eth, rwa_eth, lp_eth, community_eth, tx_hash, real) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [key, omrRounded, price, grossEth, devEth, rwaEth, lpEth, communityEth, txHash, real]);
    if (real && rwaEth > 0)
      await client.query("INSERT INTO rwa_revenue (source, ref, rwa_eth) VALUES ('tax',$1,$2)", [key, rwaEth]);
    if (real && communityEth > 0)
      await recordCommunityRevenue(client, { source: 'tax', ref: key, currency: 'eth', gross: grossEth, amount: communityEth });
    await client.query('COMMIT');
    return { recorded: true, grossEth, devEth, rwaEth, lpEth, communityEth, real };
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    if (e?.code === '23505') return { recorded: false, duplicate: true };
    throw e;
  } finally { client.release(); }
}

// ── THE BANK'S HARVEST FEE ingest (founder-directed 2026-08-11) ──
export async function recordHarvestFee(pool: DbPool, { ref, asset, amount, payer = null, txHash = null }: DomainValue = {}) {
  const key = String(ref || '').trim();
  if (!key) throw new GameError('ref', 'A harvest fee needs a ref (txHash:logIndex).');
  const sym = String(asset || '').trim().toUpperCase();
  if (!sym) throw new GameError('asset', 'A harvest fee needs the asset it was taken in.');
  const amt = parseStrictFiniteNumber(amount);
  const amtRounded = round6(amt);
  if (!isBoundedPositive(amt, amtRounded)) {
    throw new GameError('amount', 'amount must be a positive finite number within safe bounds.');
  }
  const real = !!txHash;
  const commAmt = real ? round6(amtRounded * COMMUNITY.HARVEST_BPS() / 10000) : 0;
  const treAmt = real ? round6(amtRounded - commAmt) : 0;   // treasury keeps the exact remainder
  if (![commAmt, treAmt].every((v) => Number.isFinite(v) && v >= 0 && v <= MAX_SAFE_BOOK_AMOUNT)) {
    throw new GameError('amount', 'Harvest fee split exceeds safe numeric bounds.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if ((await client.query('SELECT 1 FROM bank_revenue WHERE source=$1 AND ref=$2', ['harvest', key])).rows[0]) {
      await client.query('COMMIT');
      return { recorded: false, duplicate: true };
    }
    await client.query(
      'INSERT INTO bank_revenue (source, ref, asset, amount, payer, tx_hash, real) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      ['harvest', key, sym, treAmt, payer, txHash, real]);
    if (commAmt > 0)
      await recordCommunityRevenue(client, { source: 'harvest', ref: key, currency: sym, gross: amtRounded, amount: commAmt });
    await client.query('COMMIT');
    return { recorded: true, asset: sym, amount: treAmt, communityAmount: commAmt, real };
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    if (e?.code === '23505') return { recorded: false, duplicate: true };
    throw e;
  } finally { client.release(); }
}

export async function bankRevenueByAsset(db: Queryable) {
  const out: DomainRow = {};
  for (const r of (await db.query(
    'SELECT asset, COALESCE(SUM(amount),0) s FROM bank_revenue WHERE real GROUP BY asset')).rows)
    out[r.asset] = round6(Number(r.s));
  return out;
}

// ── the ops board: what the treasury holds, what it owes, and where the ETH came from ──
export async function treasuryStatus(pool: DbPool) {
  const bySource: DomainRow = {};
  for (const s of (await pool.query('SELECT source, SUM(rwa_eth) s FROM rwa_revenue GROUP BY source')).rows)
    bySource[s.source] = round6(Number(s.s));
  const { held, allocated, spentOnStock, available } = await heldAndAllocated(pool);
  const stock = await stockPerTicker(pool);
  return { holds: 'eth+stock', totalEth: held, allocatedEth: allocated, spentOnStockEth: spentOnStock,
    availableEth: available, safeMustHold: allocated, bySource,
    ethClaimRailStatus: 'dormant_prelaunch', onchainPayoutLive: false,
    stock, safeMustHoldUnits: Object.fromEntries(stock.map((s: DomainValue) => [s.ticker, s.allocated])) };
}

// ── THE CLAIM — the player rail (withCharacter; char + account rows held) ──
export function vaultSpentToday(acct: AccountPersistentRecord, now: DomainValue) {
  const at = acct?.vault_at ? new Date(acct.vault_at).getTime() : 0;
  const refill = at ? Math.max(0, now - at) / TREASURY.CLAIM_WINDOW_MS * TREASURY.CLAIM_DAILY_OMR : TREASURY.CLAIM_DAILY_OMR;
  return Math.max(0, Number(acct?.vault_used || 0) - refill);
}
export const vaultHeadroomOf = (acct: DomainValue, now: DomainValue) =>
  Math.floor(Math.max(0, TREASURY.CLAIM_DAILY_OMR - vaultSpentToday(acct, now)));
export function vaultRefillSeconds(acct: AccountPersistentRecord, now: DomainValue) {
  const need = TREASURY.CLAIM_MIN_OMR - vaultHeadroomOf(acct, now);
  if (need <= 0) return 0;
  return Math.max(1, Math.ceil(need / TREASURY.CLAIM_DAILY_OMR * TREASURY.CLAIM_WINDOW_MS / 1000));
}

export const ethVaultPayoutLive = () => {
  const flag = String(process.env.ETH_VAULT_PAYOUT_LIVE || '').trim().toLowerCase();
  return flag === 'on' || flag === 'true' || flag === '1';
};

export async function claimVaulted(ch: CharacterRecord, omr: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!ethVaultPayoutLive())
    throw new GameError('vault_dormant', 'The ETH vault payout rail is dormant pre-launch — no $OMR was burned.');
  if (jailed(ch))
    throw new GameError('jailed', "You can't move money into the vault from a cell.");
  if (hospitalized(ch))
    throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (witproActive(ch))
    throw new GameError('witpro', "You're in protective custody — keep away from the vault.");
  if (!h.acct.minted)
    throw new GameError('mint', 'The vault only opens to a made man — mint your character first.');
  const amt = Math.floor(Number(omr));
  if (!(Number.isFinite(amt) && amt >= TREASURY.CLAIM_MIN_OMR))
    throw new GameError('amount', `Claims start at ${TREASURY.CLAIM_MIN_OMR} $OMR.`);
  const now = Date.now();
  const dailyUsed = vaultSpentToday(h.acct, now);
  if (dailyUsed + amt > TREASURY.CLAIM_DAILY_OMR) {
    const left = vaultHeadroomOf(h.acct, now);
    throw new GameError('daily_cap', left >= TREASURY.CLAIM_MIN_OMR
      ? `The vault takes ${TREASURY.CLAIM_DAILY_OMR} $OMR a day per house and you have ${left} left today — ask for that or less.`
      : `The vault takes ${TREASURY.CLAIM_DAILY_OMR} $OMR a day per house. It refills as the day runs — ${Math.ceil(vaultRefillSeconds(h.acct, now) / 60)}m until you can claim again.`,
    { headroomOmr: left, dailyCapOmr: TREASURY.CLAIM_DAILY_OMR, refillSeconds: vaultRefillSeconds(h.acct, now) });
  }
  const refill = ch.rwa_at
    ? (Date.now() - new Date(ch.rwa_at).getTime()) / PORTFOLIO.SCRUTINY_WINDOW_MS * PORTFOLIO.SCRUTINY_MIN_OMR
    : PORTFOLIO.SCRUTINY_MIN_OMR;
  const windowUsed = Math.max(0, Number(ch.rwa_used || 0) - Math.max(0, refill));
  if (process.env.DATABASE_URL) await client.query('SELECT pg_advisory_xact_lock($1)', [0x45544856]); // 'ETHV'
  const { available } = await heldAndAllocated(client);
  if (available <= 1e-9)
    throw new GameError('vault_dry', 'No recorded ETH revenue is available for an allocation.');
  const { price: perEth, stale, reason } = await ethPrice(client);
  if (stale) throw new GameError(reason === 'stale_price' ? 'stale_price' : 'no_price',
    reason === 'stale_price'
      ? 'The vault is closed — the ETH price is stale, and it will not guess one.'
      : 'The vault is closed — no ETH price has printed yet, and it will not guess one.');
  if (!perEth) throw new GameError('no_price', 'The vault is closed — no ETH price has printed yet, and it will not guess one.');
  // Floor ETH output down to 6dp (never round up) and ceiling clamped $OMR cost (capped at amt)
  // so rounding always favors vault solvency; evaluate scrutiny against the finalized charge.
  const wanted = Math.floor((amt / perEth) * 1e6) / 1e6;
  const eth = Math.min(wanted, available);
  if (!(eth > 0))
    throw new GameError('amount', `ETH runs ${perEth} $OMR — that ask buys none of it.`);
  const charge = eth < wanted ? Math.min(amt, Math.max(1, Math.ceil(eth * perEth))) : amt;
  const scrutiny = windowUsed + charge >= PORTFOLIO.SCRUTINY_MIN_OMR;
  if (scrutiny && safeHoused(ch))
    throw new GameError('safe', "You can't move big money into the vault while you're to ground.");
  await spendOmr(client, h, charge, 'rwa:vault'); // gates balance, debits, ledgers the burn (rwa:% — audited vocabulary)
  const cur = (await client.query('SELECT eth, cost_omr FROM eth_vault WHERE account_id=$1', [ch.account_id])).rows[0];
  const total = round6(Number(cur?.eth || 0) + eth);
  const cost = Number(cur?.cost_omr || 0) + charge;
  if (cur) await client.query('UPDATE eth_vault SET eth=$2, cost_omr=$3, updated_at=now() WHERE account_id=$1',
    [ch.account_id, total, cost]);
  else await client.query('INSERT INTO eth_vault (account_id, eth, cost_omr) VALUES ($1,$2,$3)',
    [ch.account_id, total, cost]);
  await client.query('UPDATE account_persistent SET vault_used=$2, vault_at=now() WHERE account_id=$1',
    [ch.account_id, dailyUsed + charge]);
  ch.rwa_used = windowUsed + charge; ch.rwa_at = new Date(); // the SHARED graduation window (persist carries it)
  if (scrutiny) ch.heat = Math.min(100, Number(ch.heat || 0) + PORTFOLIO.SCRUTINY_HEAT);
  await h.track(client, ch.account_id, 'eth_vault_claim', { omr: charge, eth });
  return { ok: true, eth, totalEth: total, spent: charge, omrPerEth: perEth,
    clamped: eth < wanted, scrutiny };
}

// ── the public board (keyless-safe read; folded into the Going Legit screen) ──
export async function vaultBoard(db: Queryable, accountId: DomainValue) {
  const { held, allocated, spentOnStock, available } = await heldAndAllocated(db);
  const bySource: DomainRow = {};
  for (const s of (await db.query('SELECT source, SUM(rwa_eth) s FROM rwa_revenue GROUP BY source')).rows)
    bySource[s.source] = round6(Number(s.s));
  const mine = accountId
    ? (await db.query('SELECT eth, cost_omr FROM eth_vault WHERE account_id=$1', [accountId])).rows[0]
    : null;
  const acct = accountId
    ? (await db.query('SELECT vault_used, vault_at FROM account_persistent WHERE account_id=$1', [accountId])).rows[0]
    : null;
  const px = await ethPrice(db);
  const live = ethVaultPayoutLive();
  return {
    heldEth: held, allocatedEth: allocated, availableEth: available,
    spentOnStockEth: spentOnStock,
    omrPerEth: px.price, spotOmrPerEth: px.spot, priceStale: px.stale,
    open: live && !px.stale && available > 0, premiumBps: TREASURY.CLAIM_PREMIUM_BPS,
    ethClaimRailStatus: live ? 'live' : 'dormant_prelaunch',
    onchainPayoutLive: live,
    warning: live
      ? 'ETH vault claims burn game $OMR on the internal ledger for recorded ETH treasury allocations.'
      : 'Pre-launch protection active: recording an eth_vault allocation burns game $OMR on the internal ledger and does not send on-chain ETH to your wallet yet, so claims are closed until ETH payout rails activate.',
    mine: { eth: round6(Number(mine?.eth || 0)), costOmr: Number(mine?.cost_omr || 0) },
    claimMin: TREASURY.CLAIM_MIN_OMR, claimDailyOmr: TREASURY.CLAIM_DAILY_OMR,
    claimHeadroomOmr: accountId ? vaultHeadroomOf(acct, Date.now()) : null,
    funding: { bySource, sellTaxBps: SELL_TAX.RWA_BPS, bondBps: BONDS.RWA_BPS },
    note: 'This ledger tracks recorded ETH revenue and your allocation. Verifying the treasury wallet balance requires a separate check. Recording an allocation spends game OMR and sends no ETH to your wallet.',
  };
}

// ── the real-value invariant (the runVigInvariants / runBondInvariants twin) ──
export async function runTreasuryInvariants(pool: DbPool) {
  const checks: DomainValue[] = [];
  const push = (name: DomainValue, lhs: DomainValue, rhs: DomainValue, cmp = 'eq') => checks.push({
    name, lhs: round6(lhs), rhs: round6(rhs),
    ok: cmp === 'lte' ? lhs <= rhs + 1e-6 : Math.abs(lhs - rhs) < 1e-6 });
  const { held, allocated, spentOnStock } = await heldAndAllocated(pool);
  push('allocated <= held (ETH)', allocated, held, 'lte');
  push('allocated + spent <= held (ETH)', allocated + spentOnStock, held, 'lte');
  for (const s of await stockPerTicker(pool))
    push(`allocated <= held (${s.ticker}, units)`, s.allocated, s.held, 'lte');
  {
    const alloc = new Map((await pool.query('SELECT ticker, COALESCE(SUM(units),0) u FROM stock_allocations GROUP BY ticker')).rows
      .map((r: DomainValue) => [String(r.ticker).toUpperCase(), Number(r.u)]));
    for (const r of (await pool.query("SELECT ticker, COALESCE(SUM(units),0) u FROM stock_deliveries WHERE status='delivered' GROUP BY ticker")).rows)
      push(`delivered <= allocated (${String(r.ticker).toUpperCase()}, units)`, Number(r.u), alloc.get(String(r.ticker).toUpperCase()) || 0, 'lte');
    const done = new Map((await pool.query(
      'SELECT ticker, COALESCE(SUM(delivered_units),0) u FROM stock_allocations GROUP BY ticker')).rows
      .map((r: DomainValue) => [String(r.ticker).toUpperCase(), Number(r.u)]));
    const tickers = new Set([...done.keys()]);
    for (const r of (await pool.query("SELECT ticker, COALESCE(SUM(units),0) u FROM stock_deliveries WHERE status='delivered' GROUP BY ticker")).rows)
      tickers.add(String(r.ticker).toUpperCase());
    const sent = new Map((await pool.query("SELECT ticker, COALESCE(SUM(units),0) u FROM stock_deliveries WHERE status='delivered' GROUP BY ticker")).rows
      .map((r: DomainValue) => [String(r.ticker).toUpperCase(), Number(r.u)]));
    for (const t of [...tickers].sort())
      push(`allocation delivery ledger agrees (${t}, units)`, done.get(t) || 0, sent.get(t) || 0);
  }
  const tax = (await pool.query(
    'SELECT COALESCE(SUM(gross_eth),0) g, COALESCE(SUM(dev_eth),0) d, COALESCE(SUM(rwa_eth),0) r, COALESCE(SUM(lp_eth),0) l, COALESCE(SUM(community_eth),0) c FROM sell_tax_events WHERE real')).rows[0];
  const taxMirror = Number((await pool.query("SELECT COALESCE(SUM(rwa_eth),0) s FROM rwa_revenue WHERE source='tax'")).rows[0].s);
  push('sell-tax split == gross', Number(tax.d) + Number(tax.r) + Number(tax.l) + Number(tax.c), Number(tax.g));
  push('sell-tax treasury slice == recorded', Number(tax.r), taxMirror);
  const status = await treasuryStatus(pool);
  return { ok: checks.every((c: DomainValue) => c.ok), checks, ...status };
}

export const _uid = () => crypto.randomUUID();
