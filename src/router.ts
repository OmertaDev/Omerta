import type { DbPool, DomainRow, DomainValue, Queryable } from './types.ts';
// ── THE MONEY ROUTER — one declared waterfall over every real-value inflow ────────────────────────
import { STORE, BONDS, SELL_TAX, TAX, TREASURY, DESK_AUCTION, COMMUNITY, withdrawTaxBps } from './rules.ts';
import { VIG_BPS } from './vig.ts';
import { bankRevenueByAsset } from './treasury.ts';

const round6 = (n: DomainValue) => Math.round(n * 1e6) / 1e6;

export function waterfall() {
  const feeTreasury = TREASURY.FEE_TREASURY_BPS();
  const commFee = COMMUNITY.FEE_BPS();
  const commTax = SELL_TAX.BPS > 0 ? Math.round(COMMUNITY.TAX_BPS() / SELL_TAX.BPS * 10000) : 0;
  const commHarvest = COMMUNITY.HARVEST_BPS();
  const polfeesVig = COMMUNITY.POLFEES_VIG_BPS();
  return [
    { id: 'mint', name: 'Character creation mint (OmertaFees)', currency: 'eth', totalBps: 10000,
      splits: [{ dest: 'operations', bps: 10000, lands: 'DEV_WALLET (OmertaFees.feeRecipient)', implicit: true }] },
    { id: 'fee', name: 'Gameplay fees (respawn / reroll — OmertaFees; lifetime includes legacy mint splits)', currency: 'eth', totalBps: 10000,
      splits: [
        { dest: 'vig', bps: VIG_BPS, lands: "vig_revenue source='fee'" },
        { dest: 'treasury', bps: feeTreasury, lands: "rwa_revenue source='fee'" },
        ...(commFee > 0 ? [{ dest: 'community', bps: commFee, lands: "community_revenue source='fee' (→ family buyback)" }] : []),
        { dest: 'operations', bps: 10000 - VIG_BPS - feeTreasury - commFee, lands: 'dev wallet (on-chain, implicit remainder)', implicit: true },
      ] },
    { id: 'store', name: 'ETH packages through FeeRevenueRouter', currency: 'eth', totalBps: 10000,
      splits: [
        { dest: 'vig', bps: STORE.SPLIT_BPS.buyback, lands: "vig_revenue source='store'" },
        { dest: 'treasury', bps: STORE.SPLIT_BPS.rwa, lands: "rwa_revenue source='store'" },
        { dest: 'community', bps: STORE.SPLIT_BPS.community, lands: "community_revenue source='store' (→ family buyback)" },
        { dest: 'operations', bps: STORE.SPLIT_BPS.founder, lands: 'dev wallet (on-chain, implicit remainder)', implicit: true },
      ] },
    { id: 'bond', name: 'Reserve Bonds (ETH principal)', currency: 'eth', totalBps: 10000,
      splits: [
        { dest: 'pol', bps: BONDS.POL_BPS, lands: 'bond_reserve.pol_eth' },
        { dest: 'vig', bps: BONDS.VIG_BPS, lands: "vig_revenue source='bond'" },
        { dest: 'treasury', bps: BONDS.RWA_BPS, lands: "bond_reserve.rwa_eth + rwa_revenue source='bond'" },
        { dest: 'operations', bps: BONDS.DEV_BPS, lands: 'bond_reserve.dev_eth' },
      ] },
    { id: 'tax', name: `DEX sell tax (${SELL_TAX.BPS} bps of every OMR sell)`, currency: 'eth', totalBps: SELL_TAX.BPS > 0 ? 10000 : 0,
      splits: SELL_TAX.BPS > 0 ? [
        { dest: 'operations', bps: Math.round(SELL_TAX.DEV_BPS / SELL_TAX.BPS * 10000), lands: 'sell_tax_events.dev_eth' },
        { dest: 'treasury', bps: Math.round(SELL_TAX.RWA_BPS / SELL_TAX.BPS * 10000), lands: "sell_tax_events.rwa_eth + rwa_revenue source='tax'" },
        ...(commTax > 0 ? [{ dest: 'community', bps: commTax, lands: "sell_tax_events.community_eth + community_revenue source='tax'" }] : []),
        { dest: 'pol', bps: 10000 - Math.round(SELL_TAX.DEV_BPS / SELL_TAX.BPS * 10000) - Math.round(SELL_TAX.RWA_BPS / SELL_TAX.BPS * 10000) - commTax,
          lands: 'sell_tax_events.lp_eth (the remainder rule sits on LP)' },
      ] : [] },
    { id: 'trade', name: 'Swap trade fee — RETIRED (the sell tax is the canonical pool’s one hook)',
      currency: 'eth', totalBps: 10000, retired: true,
      splits: [{ dest: 'vig', bps: 10000, lands: "vig_revenue source='trade' (historical only)" }] },
    { id: 'auction', name: "The Desk's daily Dutch auction (ETH proceeds)", currency: 'eth', totalBps: 10000,
      splits: [
        { dest: 'pol', bps: DESK_AUCTION.ETH_POL_BPS, lands: 'desk_sales.pol_eth' },
        { dest: 'operations', bps: 10000 - DESK_AUCTION.ETH_POL_BPS, lands: 'desk_sales.founder_eth (remainder)' },
      ] },
    { id: 'polfees', name: 'POL trading fees (the LP position earns)', currency: 'eth', totalBps: 10000,
      splits: [
        { dest: 'desk-buyback', bps: 10000 - polfeesVig, lands: `pol_fees (the buyback budget${polfeesVig > 0 ? '' : ' — exclusively'})` },
        ...(polfeesVig > 0 ? [{ dest: 'vig', bps: polfeesVig, lands: "vig_revenue source='polfees'" }] : []),
      ] },
    { id: 'harvest', name: `THE BANK — harvest performance fee (${BANK_HARVEST_FEE_BPS} bps of yield that serviced debt)`,
      currency: 'usd', totalBps: 10000,
      splits: [
        { dest: 'treasury', bps: 10000 - commHarvest, lands: "bank_revenue source='harvest' (in the market's underlying; also the city leg's budget)" },
        ...(commHarvest > 0 ? [{ dest: 'community', bps: commHarvest, lands: "community_revenue source='harvest' (in the underlying → family buyback)" }] : []),
      ] },
    { id: 'toll', name: `$OMR exit toll (${withdrawTaxBps()} bps) + early-exit surcharge`, currency: 'omr', totalBps: 10000,
      splits: [
        { dest: 'operations', bps: TAX.DEV_BPS, lands: "dev_fund (ledger reason tax:dev)" },
        { dest: 'community', bps: 10000 - TAX.DEV_BPS, lands: "family_yield_pool (ledger reason tax:buyback)" },
      ] },
  ];
}

export const VIG_SOURCES = ['fee', 'store', 'bond', 'trade', 'polfees'];
export const TREASURY_SOURCES = ['fee', 'store', 'tax', 'bond'];
export const BANK_SOURCES = ['harvest'];
export const COMMUNITY_SOURCES = ['fee', 'store', 'tax', 'harvest'];
export const BANK_HARVEST_FEE_BPS = 2000;

for (const src of waterfall()) {
  const sum = src.splits.reduce((a: DomainValue, s: DomainValue) => a + s.bps, 0);
  if (sum !== src.totalBps) throw new Error(`money router: source '${src.id}' splits sum to ${sum}, not ${src.totalBps}`);
  for (const s of src.splits) {
    if (!(s.bps >= 0)) throw new Error(`money router: source '${src.id}' slice '${s.dest}' is ${s.bps} bps — a negative slice means a carve exceeded the share it comes out of, and the sum check cannot see it.`);
  }
}

export async function runRouterInvariants(pool: DbPool) {
  const checks: DomainValue[] = [];
  const push = (name: DomainValue, ok: DomainValue, detail: DomainValue) => checks.push({ name, ok, ...(ok ? {} : { detail }) });
  const num = (r: DomainValue) => Number(r || 0);

  const bad = waterfall().filter((s: DomainValue) => s.splits.reduce((a: DomainValue, x: DomainValue) => a + x.bps, 0) !== s.totalBps);
  push('waterfall splits sum exact', bad.length === 0, bad.map((s: DomainValue) => s.id).join(','));

  const vigUnknown = (await pool.query(
    `SELECT DISTINCT source FROM vig_revenue WHERE source NOT IN (${VIG_SOURCES.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',')})`,
    VIG_SOURCES)).rows.map((r: DomainValue) => r.source);
  push('vig_revenue sources are declared', vigUnknown.length === 0, `unknown: ${vigUnknown.join(',')}`);
  const treUnknown = (await pool.query(
    `SELECT DISTINCT source FROM rwa_revenue WHERE source NOT IN (${TREASURY_SOURCES.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',')})`,
    TREASURY_SOURCES)).rows.map((r: DomainValue) => r.source);
  push('treasury (rwa_revenue) sources are declared', treUnknown.length === 0, `unknown: ${treUnknown.join(',')}`);

  const feeRows = (await pool.query(
    'SELECT amount_wei FROM fee_payments WHERE tx_hash IS NOT NULL AND NOT mint_dev_only')).rows;
  const feeGross = feeRows.reduce((a: DomainValue, r: DomainValue) => { try { return a + Number(BigInt(r.amount_wei)) / 1e18; } catch { return a; } }, 0);
  const feeTol = 2e-6 * (feeRows.length + 1);
  const feeVig = num((await pool.query("SELECT COALESCE(SUM(vig_eth),0) s FROM vig_revenue WHERE source='fee'")).rows[0].s);
  push('fee → vig mirror matches the declared split', Math.abs(feeVig - feeGross * VIG_BPS / 10000) <= feeTol,
    `booked ${feeVig} vs declared ${round6(feeGross * VIG_BPS / 10000)}`);
  const feeTre = num((await pool.query("SELECT COALESCE(SUM(rwa_eth),0) s FROM rwa_revenue WHERE source='fee'")).rows[0].s);
  push('fee → treasury mirror matches the declared split', Math.abs(feeTre - feeGross * TREASURY.FEE_TREASURY_BPS() / 10000) <= feeTol,
    `booked ${feeTre} vs declared ${round6(feeGross * TREASURY.FEE_TREASURY_BPS() / 10000)}`);
  const mintRevenueRows = (await pool.query(`
    SELECT r.ref FROM vig_revenue r JOIN fee_payments f
      ON r.ref = CAST(f.nonce AS TEXT) WHERE r.source='fee' AND f.mint_dev_only
    UNION ALL
    SELECT r.ref FROM rwa_revenue r JOIN fee_payments f
      ON r.ref = CAST(f.nonce AS TEXT) WHERE r.source='fee' AND f.mint_dev_only
    UNION ALL
    SELECT r.ref FROM community_revenue r JOIN fee_payments f
      ON r.ref = CAST(f.nonce AS TEXT) WHERE r.source='fee' AND f.mint_dev_only`)).rows.length;
  push('character mint belongs entirely to DEV_WALLET', mintRevenueRows === 0,
    `${mintRevenueRows} non-DEV revenue rows reference a DEV-only mint`);

  const storeDrift = (await pool.query(`
    SELECT CAST(p.nonce AS TEXT) nonce FROM store_payments p
    LEFT JOIN vig_revenue v ON v.source='store' AND v.ref=CAST(p.nonce AS TEXT)
    LEFT JOIN rwa_revenue t ON t.source='store' AND t.ref=CAST(p.nonce AS TEXT)
    LEFT JOIN community_revenue c ON c.source='store' AND c.ref=CAST(p.nonce AS TEXT)
    WHERE (p.revenue_split IS NULL AND p.tx_hash IS NOT NULL AND p.amount_wei <> '0' AND (v.ref IS NULL OR t.ref IS NULL))
    OR (p.revenue_split IS NOT NULL AND (
      v.ref IS NULL OR t.ref IS NULL OR
      v.gross_eth * 1000000000000000000 <> CAST(p.amount_wei AS NUMERIC) OR
      v.vig_eth <> CAST(p.revenue_split->>'vig' AS NUMERIC) OR
      t.rwa_eth <> CAST(p.revenue_split->>'treasury' AS NUMERIC) OR
      COALESCE(c.amount,0) <> CAST(p.revenue_split->>'community' AS NUMERIC)))
    UNION ALL
    SELECT r.ref FROM (
      SELECT ref FROM vig_revenue WHERE source='store' UNION
      SELECT ref FROM rwa_revenue WHERE source='store' UNION
      SELECT ref FROM community_revenue WHERE source='store'
    ) r LEFT JOIN store_payments p ON r.ref=CAST(p.nonce AS TEXT)
    WHERE p.tx_hash IS NULL OR p.amount_wei = '0'`)).rows;
  push('store mirrors match payment receipts', storeDrift.length === 0,
    `mismatched payment nonces: ${storeDrift.map((r: DomainValue) => r.nonce).join(',')}`);

  const trFresh = Number((await pool.query(
    "SELECT COUNT(*) n FROM vig_revenue WHERE source='trade' AND created_at > now() - interval '1 day'")).rows[0].n);
  push('trade fee retired (nothing new books it)', trFresh === 0, `${trFresh} fresh source='trade' row(s)`);

  const bankUnknown = (await pool.query(
    `SELECT DISTINCT source FROM bank_revenue WHERE source NOT IN (${BANK_SOURCES.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',')})`,
    BANK_SOURCES)).rows.map((r: DomainValue) => r.source);
  push('bank_revenue sources are declared', bankUnknown.length === 0, `unknown: ${bankUnknown.join(',')}`);

  const commUnknown = (await pool.query(
    `SELECT DISTINCT source FROM community_revenue WHERE source NOT IN (${COMMUNITY_SOURCES.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',')})`,
    COMMUNITY_SOURCES)).rows.map((r: DomainValue) => r.source);
  push('community_revenue sources are declared', commUnknown.length === 0, `unknown: ${commUnknown.join(',')}`);

  const commOver = (await pool.query(
    'SELECT source, ref FROM community_revenue WHERE amount > gross + 0.000001')).rows;
  push('community slice never exceeds its payment', commOver.length === 0,
    `over: ${commOver.map((r: DomainValue) => `${r.source}/${r.ref}`).join(',')}`);
  const commTaxLedger = num((await pool.query(
    "SELECT COALESCE(SUM(amount),0) s FROM community_revenue WHERE source='tax'")).rows[0].s);
  const commTaxEvents = num((await pool.query(
    'SELECT COALESCE(SUM(community_eth),0) s FROM sell_tax_events WHERE real')).rows[0].s);
  push('tax → community slice reached the ledger', Math.abs(commTaxLedger - commTaxEvents) <= 0.000002,
    `ledger ${commTaxLedger} vs events ${commTaxEvents}`);

  const df = (await pool.query('SELECT omr, lifetime FROM dev_fund WHERE id=1')).rows[0] || { omr: 0, lifetime: 0 };
  const devIn = num((await pool.query("SELECT COALESCE(SUM(-amount),0) s FROM transactions WHERE reason='tax:dev'")).rows[0].s);
  const devOut = num((await pool.query("SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE reason='tax:dev:claim'")).rows[0].s);
  push('dev fund balance == ledger (tax:dev − claims)', Math.abs(num(df.omr) - (devIn - devOut)) < 0.000002,
    `bucket ${df.omr} vs ledger ${round6(devIn - devOut)}`);
  push('dev fund lifetime == Σ tax:dev', Math.abs(num(df.lifetime) - devIn) < 0.000002,
    `lifetime ${df.lifetime} vs ledger ${round6(devIn)}`);

  return { ok: checks.every((c: DomainValue) => c.ok), checks };
}

export async function routerBoard(pool: DbPool) {
  const num = (r: DomainValue) => Number(r || 0);
  const one = async (q: DomainValue, p: DomainValue = []) => num((await pool.query(q, p)).rows[0]?.s);
  const wf = waterfall();
  const lifetime: DomainRow = {};

  const mintRows = (await pool.query('SELECT amount_wei FROM fee_payments WHERE tx_hash IS NOT NULL AND mint_dev_only')).rows;
  const mintGross = mintRows.reduce((a: DomainValue, r: DomainValue) => { try { return a + Number(BigInt(r.amount_wei)) / 1e18; } catch { return a; } }, 0);
  lifetime.mint = { gross: round6(mintGross), operations: round6(mintGross), vig: 0, treasury: 0, community: 0 };
  const feeRows = (await pool.query('SELECT amount_wei FROM fee_payments WHERE tx_hash IS NOT NULL AND NOT mint_dev_only')).rows;
  const feeGross = feeRows.reduce((a: DomainValue, r: DomainValue) => { try { return a + Number(BigInt(r.amount_wei)) / 1e18; } catch { return a; } }, 0);
  lifetime.fee = { gross: round6(feeGross),
    vig: await one("SELECT COALESCE(SUM(vig_eth),0) s FROM vig_revenue WHERE source='fee'"),
    treasury: await one("SELECT COALESCE(SUM(rwa_eth),0) s FROM rwa_revenue WHERE source='fee'"),
    community: await one("SELECT COALESCE(SUM(amount),0) s FROM community_revenue WHERE source='fee'") };
  lifetime.fee.operations = round6(Math.max(0, feeGross - lifetime.fee.vig - lifetime.fee.treasury - lifetime.fee.community));

  const storeRows = (await pool.query('SELECT amount_wei FROM store_payments WHERE tx_hash IS NOT NULL')).rows;
  const storeGross = storeRows.reduce((a: DomainValue, r: DomainValue) => { try { return a + Number(BigInt(r.amount_wei)) / 1e18; } catch { return a; } }, 0);
  lifetime.store = { gross: round6(storeGross),
    vig: await one("SELECT COALESCE(SUM(vig_eth),0) s FROM vig_revenue WHERE source='store'"),
    treasury: await one("SELECT COALESCE(SUM(rwa_eth),0) s FROM rwa_revenue WHERE source='store'"),
    community: await one("SELECT COALESCE(SUM(amount),0) s FROM community_revenue WHERE source='store'") };
  lifetime.store.operations = round6(Math.max(0, storeGross - lifetime.store.vig - lifetime.store.treasury - lifetime.store.community));

  const br = (await pool.query('SELECT pol_eth, dev_eth, rwa_eth FROM bond_reserve WHERE id=1')).rows[0] || {};
  lifetime.bond = { pol: num(br.pol_eth), operations: num(br.dev_eth), treasury: num(br.rwa_eth),
    vig: await one("SELECT COALESCE(SUM(vig_eth),0) s FROM vig_revenue WHERE source='bond'") };
  lifetime.bond.gross = round6(lifetime.bond.pol + lifetime.bond.operations + lifetime.bond.treasury + lifetime.bond.vig);

  lifetime.tax = { gross: await one('SELECT COALESCE(SUM(gross_eth),0) s FROM sell_tax_events WHERE real'),
    operations: await one('SELECT COALESCE(SUM(dev_eth),0) s FROM sell_tax_events WHERE real'),
    treasury: await one('SELECT COALESCE(SUM(rwa_eth),0) s FROM sell_tax_events WHERE real'),
    community: await one('SELECT COALESCE(SUM(community_eth),0) s FROM sell_tax_events WHERE real'),
    pol: await one('SELECT COALESCE(SUM(lp_eth),0) s FROM sell_tax_events WHERE real') };

  lifetime.trade = { gross: await one("SELECT COALESCE(SUM(gross_eth),0) s FROM vig_revenue WHERE source='trade'"),
    vig: await one("SELECT COALESCE(SUM(vig_eth),0) s FROM vig_revenue WHERE source='trade'") };

  lifetime.auction = { gross: await one('SELECT COALESCE(SUM(eth),0) s FROM desk_sales WHERE real'),
    pol: await one('SELECT COALESCE(SUM(pol_eth),0) s FROM desk_sales WHERE real'),
    operations: await one('SELECT COALESCE(SUM(founder_eth),0) s FROM desk_sales WHERE real') };

  lifetime.harvest = { byAsset: await bankRevenueByAsset(pool) };
  for (const r of (await pool.query(
    "SELECT currency, COALESCE(SUM(amount),0) s FROM community_revenue WHERE source='harvest' GROUP BY currency")).rows)
    (lifetime.harvest.community ??= {})[r.currency] = round6(num(r.s));

  const polFeesNet = await one('SELECT COALESCE(SUM(eth),0) s FROM pol_fees WHERE real');
  const polFeesVig = await one("SELECT COALESCE(SUM(vig_eth),0) s FROM vig_revenue WHERE source='polfees'");
  lifetime.polfees = { gross: round6(polFeesNet + polFeesVig),
    spent: await one('SELECT COALESCE(SUM(eth_spent),0) s FROM desk_buys WHERE real'),
    vig: polFeesVig };

  const df = (await pool.query('SELECT omr, lifetime FROM dev_fund WHERE id=1')).rows[0] || { omr: 0, lifetime: 0 };
  lifetime.toll = { operations: num(df.lifetime), operationsUnclaimed: num(df.omr),
    community: await one("SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE reason='tax:buyback' AND amount < 0") * -1 };

  return { waterfall: wf, lifetime, invariants: await runRouterInvariants(pool) };
}
