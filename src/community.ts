import type { DbPool, DomainRow, DomainValue, PoolClientLike } from './types.ts';
// ── THE COMMUNITY EARMARK + THE FAMILY BUYBACK — Phase 1 of the treasury→family split ────────────
// ── THE §10.4 SHAPE, and the decision behind it ─────────────────────────────────────────────────
import crypto from 'node:crypto';
import { COMMUNITY } from './rules.ts';
import { GameError } from './game.ts';
import { fundFamilyYield } from './exchange.ts';

const round6 = (n: DomainValue) => Math.round(n * 1e6) / 1e6;
const num = (v: DomainValue) => Number(v || 0);
const canonicalCurrency = (raw: DomainValue) => {
  const trimmed = String(raw || 'eth').trim() || 'eth';
  return trimmed.toLowerCase() === 'eth' ? 'eth' : trimmed.toUpperCase();
};

// ── the inflow ledger ────────────────────────────────────────────────────────────────────────────
export async function recordCommunityRevenue(client: PoolClientLike, { source, ref, currency = 'eth', gross, amount }: DomainValue) {
  const amt = round6(num(amount));
  const grossVal = round6(num(gross));
  if (!Number.isFinite(amt) || !(amt > 0) || !Number.isFinite(grossVal)) return { recorded: false };
  const key = String(ref);
  if ((await client.query('SELECT 1 FROM community_revenue WHERE source=$1 AND ref=$2', [source, key])).rows[0])
    return { recorded: false, duplicate: true };
  await client.query(
    'INSERT INTO community_revenue (source, ref, currency, gross, amount) VALUES ($1,$2,$3,$4,$5)',
    [source, key, canonicalCurrency(currency), grossVal, amt]);
  return { recorded: true, amount: amt };
}

// ── the keeper ───────────────────────────────────────────────────────────────────────────────────
export async function runFamilyBuyback(pool: DbPool, { currency = 'eth', priceOmr, maxSpend, txHash = null, bootstrap = false }: DomainValue = {}) {
  const price = Number(priceOmr);
  if (!(Number.isFinite(price) && price > 0)) throw new GameError('price', 'A family buyback needs a positive $OMR price per unit.');
  let maxSpendCap: number | null = null;
  if (maxSpend != null) {
    maxSpendCap = Number(maxSpend);
    if (!(Number.isFinite(maxSpendCap) && maxSpendCap > 0)) throw new GameError('max_spend', 'maxSpend must be a positive finite number.');
  }
  const ccy = canonicalCurrency(currency);
  const txRef = txHash == null ? null : String(txHash).trim() || null;
  const real = !!txRef;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT balance FROM family_yield_pool WHERE id=1 FOR UPDATE');
    if (txRef) {
      const dup = (await client.query(
        'SELECT 1 FROM family_buybacks WHERE lower(tx_hash) = lower($1) LIMIT 1',
        [txRef],
      )).rows[0];
      if (dup) throw new GameError('duplicate_tx', 'That buyback transaction has already been booked.');
    }
    const known = [...new Set((await client.query('SELECT DISTINCT currency FROM community_revenue')).rows
      .map((r: DomainValue) => canonicalCurrency(r.currency)))];
    const rev = num((await client.query(
      'SELECT COALESCE(SUM(amount),0) s FROM community_revenue WHERE lower(currency)=lower($1)', [ccy])).rows[0].s);
    const spent = num((await client.query(
      'SELECT COALESCE(SUM(spent),0) s FROM family_buybacks WHERE lower(currency)=lower($1)', [ccy])).rows[0].s);
    let toSpend = round6(rev - spent);
    if (maxSpendCap != null) toSpend = round6(Math.min(toSpend, maxSpendCap));
    if (!(toSpend > 0)) {
      await client.query('COMMIT');
      return { currency: ccy, spent: 0, omrBought: 0, real, bought: false,
        reason: rev > 0 ? 'budget_spent' : 'no_budget', revenue: rev, alreadySpent: spent, currencies: known };
    }
    const jump = Number(process.env.FAMILY_MAX_PRICE_JUMP) || 10;
    let ref = num((await client.query(
      'SELECT price_omr FROM family_buybacks WHERE lower(currency)=lower($1) AND real ORDER BY created_at DESC LIMIT 1',
      [ccy])).rows[0]?.price_omr);
    let anchor = ref > 0 ? 'family' : null;
    if (!(ref > 0) && ccy.toLowerCase() === 'eth') {
      ref = num((await client.query(
        'SELECT price_omr_per_eth FROM vig_buyback WHERE real ORDER BY created_at DESC LIMIT 1')).rows[0]?.price_omr_per_eth);
      if (ref > 0) anchor = 'vig';
    }
    if (ref > 0 && (price > ref * jump || price < ref / jump))
      throw new GameError('price_sanity', `Price ${price} is more than ${jump}x away from the last ${anchor} price (${ref}).`);
    if (!(ref > 0) && real && !bootstrap)
      throw new GameError('price_unanchored',
        `No prior real buy in ${ccy} and no canonical price to check ${price} against — pass bootstrap:true to seed the reference deliberately.`);
    const omrNotional = round6(toSpend * price);
    if (!Number.isFinite(omrNotional)) throw new GameError('price', 'Buyback notional exceeds safe numeric bounds.');
    if (!(omrNotional > 0)) {
      await client.query('COMMIT');
      return { currency: ccy, spent: 0, omrBought: 0, real, bought: false,
        reason: 'dust', revenue: rev, alreadySpent: spent, currencies: known };
    }
    const spentBooked = real ? toSpend : 0;
    const boughtBooked = real ? omrNotional : 0;
    await client.query(
      'INSERT INTO family_buybacks (id, currency, spent, price_omr, omr_bought, tx_hash, real) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [crypto.randomUUID(), ccy, spentBooked, price, boughtBooked, txRef, real]);
    if (real && boughtBooked > 0) {
      await fundFamilyYield(client, boughtBooked);
      await client.query(
        'INSERT INTO transactions (id, character_id, account_id, currency, amount, reason, counterparty) VALUES ($1,NULL,NULL,$2,$3,$4,NULL)',
        [crypto.randomUUID(), 'omr', boughtBooked, 'yield:buyback']);
    }
    await client.query('COMMIT');
    return { currency: ccy, spent: spentBooked, price, omrBought: boughtBooked, real, bought: true, anchor,
      quote: { toSpend, omrNotional } };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

// ── the real-value invariant (the runBankInvariants twin) ────────────────────────────────────────
export async function runFamilyBuybackInvariants(pool: DbPool) {
  const checks: DomainValue[] = [];
  const push = (name: DomainValue, ok: DomainValue, detail: DomainValue = {}) => checks.push({ name, ok, ...detail });
  const eps = 1e-6;

  const fold = (rows: DomainValue) => {
    const out: DomainRow = {};
    for (const r of rows) {
      const key = canonicalCurrency(r.currency);
      out[key] = round6((out[key] || 0) + num(r.s));
    }
    return out;
  };
  const revenue = fold((await pool.query(
    'SELECT currency, COALESCE(SUM(amount),0) s FROM community_revenue GROUP BY currency')).rows);
  const spent = fold((await pool.query(
    'SELECT currency, COALESCE(SUM(spent),0) s FROM family_buybacks WHERE real GROUP BY currency')).rows);

  for (const ccy of new Set([...Object.keys(revenue), ...Object.keys(spent)]))
    push(`spend <= revenue (${ccy})`, (spent[ccy] || 0) <= (revenue[ccy] || 0) + eps,
      { spent: spent[ccy] || 0, revenue: revenue[ccy] || 0 });

  const credited = num((await pool.query(
    "SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE currency='omr' AND reason='yield:buyback'")).rows[0].s);
  const directFees = num((await pool.query('SELECT COALESCE(SUM(primary_booked),0) s FROM liquidity_settlements WHERE stream=2 AND eth_wei=0')).rows[0].s);
  const bought = num((await pool.query(
    'SELECT COALESCE(SUM(omr_bought),0) s FROM family_buybacks WHERE real')).rows[0].s) + directFees;
  push('buyback credited == bought', Math.abs(credited - bought) <= eps, { credited, bought });

  const comp = (await pool.query(
    'SELECT COALESCE(SUM(spent),0) s, COALESCE(SUM(omr_bought),0) b FROM family_buybacks WHERE NOT real')).rows[0];
  push('comps buy nothing', num(comp.s) === 0 && num(comp.b) === 0, { compSpent: num(comp.s), compBought: num(comp.b) });

  return { ok: checks.every((c: DomainValue) => c.ok), checks,
    summary: { revenue, spent, bought: round6(bought),
      walletMustHold: round6(bought) } };
}
