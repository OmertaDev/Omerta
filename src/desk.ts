import type { DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// ── src/desk.js — THE DESK (economy v3 steps 2–4: where a spent $OMR goes, and how it comes back) ──
// ── THE SALE IS A TRANSFER, NOT A MINT ──────────────────────────────────────────────────────────
// ── THE VEST IS ALREADY BUILT, AND THAT IS THE POINT ────────────────────────────────────────────
// ── WHY THE FILL COMES IN THROUGH AN INGEST ────────────────────────────────────────────────────
// ── STEP 4 IS THE OTHER EDGE OF THE BAND ───────────────────────────────────────────────────────
// ── LOCK ORDER: accounts → desk_inventory → desk_auctions ──────────────────────────────────────
import crypto from 'node:crypto';
import { GameError } from './game.ts';
import { drainQueue } from './chain.ts';
import { BAND, DESK, DESK_AUCTION, DESK_BUYBACK, DESK_SURGE, DESK_RECYCLE_REASON, COMMUNITY, auctionPriceAt, dayOf } from './rules.ts';
import { assertExistingDeskFillOpen, genesisLaunchStatus } from './genesislaunch.ts';
import { readPrimaryOracle } from './oracle.ts';

const round6 = (n: DomainValue) => Math.round(n * 1e6) / 1e6;
const round8 = (n: DomainValue) => Math.round(n * 1e8) / 1e8;
const MAX_SAFE_BOOK_AMOUNT = 1e15;
const isBoundedPositive6 = (raw: number, rounded: number) =>
  Number.isFinite(raw) && Number.isFinite(rounded) && raw > 0 && rounded > 0 && rounded <= MAX_SAFE_BOOK_AMOUNT;
const DESK_SALE_REASON = 'desk:sale';
const DESK_BUYBACK_REASON = 'desk:buyback';

export async function deskInventory(client: Queryable) {
  return (await client.query('SELECT balance, lifetime_in, lifetime_sold, lifetime_bought FROM desk_inventory WHERE id=1')).rows[0]
    || { balance: 0, lifetime_in: 0, lifetime_sold: 0, lifetime_bought: 0 };
}

// ── THE ANCHOR (primary on-chain TWAP oracle with vig_buyback fallback) ──
export async function bandAnchor(db: Queryable, now = Date.now()) {
  const oracle = await readPrimaryOracle(db, { now, maxAgeMs: DESK_AUCTION.ORACLE_MAX_AGE_MS });
  if (oracle.stale || !(oracle.omrPerEth && oracle.omrPerEth > 0)) {
    return {
      anchor: null,
      stale: true,
      reason: oracle.reason || 'no_price',
      ...(oracle.ageMs != null ? { ageMs: oracle.ageMs } : {}),
      ...(oracle.omrPerEth != null ? { omrPerEth: oracle.omrPerEth } : {}),
      ...(oracle.source ? { source: oracle.source } : {}),
    };
  }
  const anchor = round8(1 / oracle.omrPerEth);
  if (!(Number.isFinite(anchor) && anchor > 0)) {
    return {
      anchor: null,
      stale: true,
      reason: 'anchor_underflow',
      ...(oracle.ageMs != null ? { ageMs: oracle.ageMs } : {}),
      ...(oracle.omrPerEth != null ? { omrPerEth: oracle.omrPerEth } : {}),
      ...(oracle.source ? { source: oracle.source } : {}),
    };
  }
  return {
    anchor,
    omrPerEth: oracle.omrPerEth,
    stale: false,
    reason: null as string | null,
    ageMs: oracle.ageMs ?? 0,
    windowDays: BAND.ANCHOR_DAYS,
    source: oracle.source,
  };
}

export async function floatOmr(db: Queryable) {
  const held = Number((await db.query(
    'SELECT COALESCE(SUM(omr+staked+unbonding),0) s FROM account_persistent')).rows[0].s);
  const family = Number((await db.query('SELECT COALESCE(SUM(omr_reserve),0) s FROM gangs')).rows[0].s);
  return round6(held + family);
}

// ── THE UPPER LEG (NetNet rec H) — sell more into GENUINE euphoria, by formula ─────────────────
export async function deskSurge(db: Queryable, now = Date.now()) {
  const oracle = await readPrimaryOracle(db, { now, maxAgeMs: DESK_AUCTION.ORACLE_MAX_AGE_MS });
  if (!oracle.stale && !oracle.fallback && oracle.twap24h && oracle.twap7d) {
    const premiumBps = Math.round((oracle.twap7d / oracle.twap24h) * 10000);
    if (premiumBps < DESK_SURGE.START_BPS) {
      return { surge: 1, premiumBps, prints: DESK_SURGE.MIN_PRINTS, reason: 'inside_band', source: oracle.source };
    }
    return {
      surge: Math.min(DESK_SURGE.MAX_X, premiumBps / 10000),
      premiumBps,
      prints: DESK_SURGE.MIN_PRINTS,
      reason: null,
      source: oracle.source,
    };
  }
  const since = new Date(now - BAND.ANCHOR_DAYS * 86400000);
  const rows = (await db.query(
    'SELECT price_omr_per_eth, eth_spent, created_at FROM vig_buyback WHERE real AND created_at >= $1 ORDER BY created_at DESC',
    [since])).rows;
  const prints = rows.length;
  if (prints < DESK_SURGE.MIN_PRINTS) return { surge: 1, premiumBps: null, prints, reason: 'thin_window' };
  const latestMs = new Date(rows[0].created_at).getTime();
  const spotCutoff = Number.isFinite(latestMs) ? latestMs - 12 * 3600000 : now - 12 * 3600000;
  let refNum = 0, refDen = 0, spotNum = 0, spotDen = 0;
  for (const r of rows) {
    const p = Number(r.price_omr_per_eth);
    if (!(p > 0)) continue;
    const w = Math.max(1e-6, Number(r.eth_spent || 0));
    refNum += p * w;
    refDen += w;
    const t = new Date(r.created_at).getTime();
    if (!Number.isFinite(t) || t >= spotCutoff) {
      spotNum += p * w;
      spotDen += w;
    }
  }
  const spot = spotDen > 0 ? spotNum / spotDen : Number(rows[0].price_omr_per_eth);
  const ref = refDen > 0 ? refNum / refDen : 0;
  if (!(spot > 0) || !(ref > 0)) return { surge: 1, premiumBps: null, prints, reason: 'no_price' };
  const premiumBps = Math.round((ref / spot) * 10000);
  if (premiumBps < DESK_SURGE.START_BPS) return { surge: 1, premiumBps, prints, reason: 'inside_band' };
  return { surge: Math.min(DESK_SURGE.MAX_X, premiumBps / 10000), premiumBps, prints, reason: null };
}

export async function lotSize(db: Queryable, now = Date.now()) {
  const since = new Date(now - 24 * 3600000);
  const returned = Number((await db.query(
    `SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE currency='omr' AND reason=$1 AND at >= $2`,
    [DESK_RECYCLE_REASON, since])).rows[0].s);
  const float = await floatOmr(db);
  const s = await deskSurge(db, now);
  const capBps = Math.min(DESK_AUCTION.FLOAT_CAP_BPS * s.surge, DESK_SURGE.FLOAT_CAP_MAX_BPS);
  const floatCap = Math.max(DESK_AUCTION.FLOAT_CAP_MIN_OMR, float * capBps / 10000);
  const shelf = Number((await deskInventory(db)).balance);
  return {
    qty: round6(Math.max(0, Math.min(returned * s.surge, floatCap, shelf))),
    returned: round6(returned), float, floatCap: round6(floatCap), shelf: round6(shelf),
    surge: s.surge, surgePremiumBps: s.premiumBps, surgeReason: s.reason,
  };
}

// ── OPEN (the worker, once a day) ──
export async function openAuction(pool: DbPool, now = Date.now()) {
  if (process.env.LIQUIDITY_AUTOMATION_ENABLED === 'on')
    await (await import('./liquiditypolicy.ts')).assertLiquidityMarketReady(pool);
  const genesis = genesisLaunchStatus();
  if (!genesis.deskAuctionsOpen) return { opened: false, reason: 'genesis_launch', phase: genesis.phase };
  const day = dayOf(now);
  if ((await pool.query('SELECT 1 FROM desk_auctions WHERE day=$1', [day])).rows[0]) return { opened: false, reason: 'already' };
  const band: DomainValue = await bandAnchor(pool, now);
  if (band.stale) return { opened: false, reason: band.reason };  // fail-closed: no price, no auction
  const lot = await lotSize(pool, now);
  if (lot.qty < DESK_AUCTION.MIN_LOT) return { opened: false, reason: 'no_lot', ...lot };
  const open = round8(band.anchor * DESK_AUCTION.OPEN_BPS / 10000);
  const reserve = round8(band.anchor * BAND.UPPER_BPS / 10000);   // the reserve IS the band's sell edge
  if (!(Number.isFinite(open) && open > 0 && Number.isFinite(reserve) && reserve > 0)) {
    return { opened: false, reason: 'anchor_underflow' };
  }
  const id = crypto.randomUUID();
  try {
    await pool.query(
      `INSERT INTO desk_auctions (id, day, qty_omr, anchor_eth_per_omr, open_price, reserve_price, opens_at, closes_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, day, lot.qty, band.anchor, open, reserve, new Date(now), new Date(now + DESK_AUCTION.DURATION_MS)]);
  } catch (e: DomainValue) {
    if (e.code === '23505') return { opened: false, reason: 'already' };  // a concurrent worker won
    throw e;
  }
  return { opened: true, id, day, qty: lot.qty, anchor: band.anchor, open, reserve };
}

export async function closeExpired(pool: DbPool, now = Date.now()) {
  const { rowCount } = await pool.query(
    "UPDATE desk_auctions SET status='closed' WHERE status='live' AND closes_at <= $1", [new Date(now)]);
  return { closed: rowCount || 0 };
}

// ── THE FILL ──
export async function recordAuctionBuy(pool: DbPool, { ref, accountId, omr, txHash = null, now = Date.now() }: DomainValue = {}) {
  if (process.env.LIQUIDITY_AUTOMATION_ENABLED === 'on')
    await (await import('./liquiditypolicy.ts')).refreshLiquidityObservation(pool);
  assertExistingDeskFillOpen();
  const key = String(ref || '').trim();
  if (!key) throw new GameError('ref', 'A fill needs a ref (mainnet: txHash:logIndex).');
  if (typeof omr === 'boolean') throw new GameError('amount', 'omr must be a positive finite number.');
  const want = Number(omr);
  const wantRounded = round6(want);
  if (!isBoundedPositive6(want, wantRounded)) throw new GameError('amount', 'omr must be a positive finite number within safe bounds.');
  if (!accountId) throw new GameError('account', 'A fill needs a buyer.');
  const real = !!txHash;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if ((await client.query('SELECT 1 FROM desk_sales WHERE ref=$1', [key])).rows[0]) {
      await client.query('COMMIT');
      return { filled: false, duplicate: true };
    }
    const acct = (await client.query(
      'SELECT account_id, omr FROM account_persistent WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0];
    if (!acct) throw new GameError('account', 'No such buyer.');
    const shelf = (await client.query('SELECT balance FROM desk_inventory WHERE id=1 FOR UPDATE')).rows[0];
    const a = (await client.query(
      "SELECT * FROM desk_auctions WHERE status='live' AND opens_at <= $1 AND closes_at > $1 FOR UPDATE",
      [new Date(now)])).rows[0];
    if (!a) throw new GameError('closed', 'No auction is running. The desk sells once a day, and only above the band.');
    const left = Number(a.qty_omr) - Number(a.sold_omr);
    const take = round6(Math.min(want, left, Number(shelf.balance)));
    if (!(take > 0)) throw new GameError('sold_out', 'That lot is gone. The desk opens a fresh one tomorrow.');
    const price = auctionPriceAt(a, now);
    if (!(Number.isFinite(price) && price > 0)) {
      throw new GameError('price', 'Auction price is invalid or underflowed.');
    }
    const eth = round8(take * price);
    if (!(Number.isFinite(eth) && eth > 0 && eth <= MAX_SAFE_BOOK_AMOUNT)) {
      throw new GameError('amount', 'Auction ETH value rounds to zero or exceeds safe numeric bounds.');
    }
    const polEth = real ? round8(eth * DESK_AUCTION.ETH_POL_BPS / 10000) : 0;
    const founderEth = real ? round8(eth - polEth) : 0;

    await client.query('UPDATE desk_inventory SET balance = balance - $1, lifetime_sold = lifetime_sold + $1 WHERE id=1', [take]);
    await client.query('UPDATE account_persistent SET omr = omr + $1 WHERE account_id=$2', [take, accountId]);
    await client.query('UPDATE desk_auctions SET sold_omr = sold_omr + $1, eth_taken = eth_taken + $2 WHERE id=$3',
      [take, real ? eth : 0, a.id]);
    await client.query(
      `INSERT INTO desk_sales (ref, auction_id, account_id, omr, price_eth_per_omr, eth, pol_eth, founder_eth, tx_hash, real)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [key, a.id, accountId, take, price, real ? eth : 0, polEth, founderEth, txHash, real]);
    await client.query(
      'INSERT INTO transactions (id, account_id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5,$6)',
      [crypto.randomUUID(), accountId, 'omr', take, DESK_SALE_REASON, 'desk']);
    await client.query('COMMIT');
    return { filled: true, omr: take, price, eth: real ? eth : 0, polEth, founderEth, real, auctionId: a.id,
      partial: take < want };
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '23505') return { filled: false, duplicate: true };  // concurrent re-delivery
    throw e;
  } finally { client.release(); }
}

// ══ THE BUY SIDE (economy v3 step 4) ═════════════════════════════════════════════════════════
export async function recordPolFees(pool: DbPool, { ref, eth, txHash = null }: DomainValue = {}) {
  const key = String(ref || '').trim();
  if (!key) throw new GameError('ref', 'A fee episode needs a ref (mainnet: the collect txHash).');
  if (typeof eth === 'boolean') throw new GameError('amount', 'eth must be a positive finite number.');
  const amt = Number(eth);
  const amtRounded = round6(amt);
  if (!isBoundedPositive6(amt, amtRounded)) {
    throw new GameError('amount', 'eth must be a positive finite number within safe bounds.');
  }
  const real = !!txHash;
  const vigShare = real ? round6(amtRounded * COMMUNITY.POLFEES_VIG_BPS() / 10000) : 0;
  const netEth = real ? round6(amtRounded - vigShare) : 0;
  if (![vigShare, netEth].every((v) => Number.isFinite(v) && v >= 0 && v <= MAX_SAFE_BOOK_AMOUNT)) {
    throw new GameError('amount', 'POL fee split exceeds safe numeric bounds.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      'INSERT INTO pol_fees (ref, eth, tx_hash, real) VALUES ($1,$2,$3,$4) ON CONFLICT (ref) DO NOTHING RETURNING ref',
      [key, netEth, txHash, real],
    );
    if (!ins.rowCount) {
      await client.query('COMMIT');
      return { recorded: false, duplicate: true };
    }
    if (vigShare > 0 && !(await client.query(
      "SELECT 1 FROM vig_revenue WHERE source='polfees' AND ref=$1", [key])).rows[0]) {
      await client.query(
        "INSERT INTO vig_revenue (source, ref, kind, gross_eth, vig_eth) VALUES ('polfees',$1,'polfees',$2,$3)",
        [key, amtRounded, vigShare],
      );
    }
    await client.query('COMMIT');
    return { recorded: true, eth: netEth, vigEth: vigShare, real };
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '23505') return { recorded: false, duplicate: true };
    throw e;
  } finally { client.release(); }
}

export async function polBudget(db: Queryable) {
  const earned = Number((await db.query('SELECT COALESCE(SUM(eth),0) s FROM pol_fees WHERE real')).rows[0].s);
  const spent = Number((await db.query('SELECT COALESCE(SUM(eth_spent),0) s FROM desk_buys WHERE real')).rows[0].s);
  return { earned: round6(earned), spent: round6(spent), left: round6(Math.max(0, earned - spent)) };
}

export async function runDeskBuyback(pool: DbPool, { ref, ethToSpend, priceEthPerOmr, txHash = null, now = Date.now() }: DomainValue = {}) {
  const key = String(ref || '').trim();
  if (!key) throw new GameError('ref', 'A buyback needs a ref (mainnet: the swap txHash).');
  const real = !!txHash;   // marks a genuine on-chain swap — see the reserve gate below
  if (typeof ethToSpend === 'boolean' || typeof priceEthPerOmr === 'boolean') {
    throw new GameError('amount', 'ethToSpend and priceEthPerOmr must be positive finite numbers.');
  }
  const eth = Number(ethToSpend), price = Number(priceEthPerOmr);
  const ethRounded = round6(eth);
  if (!(Number.isFinite(eth) && Number.isFinite(ethRounded) && eth >= DESK_BUYBACK.MIN_ETH && ethRounded <= MAX_SAFE_BOOK_AMOUNT)) {
    throw new GameError('amount', `Spend at least ${DESK_BUYBACK.MIN_ETH} ETH within safe bounds.`);
  }
  if (!(Number.isFinite(price) && price > 0 && price <= MAX_SAFE_BOOK_AMOUNT)) {
    throw new GameError('price', 'priceEthPerOmr must be > 0 (mainnet: what the bot executed at).');
  }
  const band: DomainValue = await bandAnchor(pool, now);
  if (band.stale) throw new GameError(band.reason, 'No usable anchor — the desk does not trade blind, in either direction.');
  const buyBelow = round8(band.anchor * BAND.LOWER_BPS / 10000);
  if (price > buyBelow) throw new GameError('band', `The desk buys below ${buyBelow} ETH per $OMR; the market is at ${price}.`);
  const floor = round8(band.anchor * DESK_BUYBACK.PRICE_FLOOR_BPS / 10000);
  if (price < floor) throw new GameError('price', `That execution (${price}) is below the sanity floor ${floor} — the desk refuses rather than guessing.`);

  const client = await pool.connect();
  let spentBooked = 0, omrBooked = 0;
  try {
    await client.query('BEGIN');
    if ((await client.query('SELECT 1 FROM desk_buys WHERE ref=$1', [key])).rows[0]) {
      await client.query('COMMIT');
      return { bought: false, duplicate: true };
    }
    await client.query('SELECT 1 FROM desk_inventory WHERE id=1 FOR UPDATE');
    const budget = await polBudget(client);
    if (eth > budget.left + 1e-9) throw new GameError('budget', `The buyback has ${budget.left} ETH of POL fees left; it never spends more than the pool earned.`);
    const omr = round6(ethRounded / price);
    if (!(Number.isFinite(omr) && omr > 0 && omr <= MAX_SAFE_BOOK_AMOUNT)) {
      throw new GameError('amount', 'Buyback output is zero or exceeds safe numeric bounds.');
    }

    spentBooked = real ? ethRounded : 0;
    omrBooked = real ? omr : 0;
    await client.query(
      `INSERT INTO desk_buys (ref, eth_spent, omr_bought, price_eth_per_omr, anchor_eth_per_omr, tx_hash, real)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [key, spentBooked, omrBooked, price, band.anchor, txHash, real]);
    if (omrBooked > 0) {
      await client.query('UPDATE desk_inventory SET balance = balance + $1, lifetime_bought = lifetime_bought + $1 WHERE id=1', [omrBooked]);
      await client.query('UPDATE chain_reserve SET funded_omr = funded_omr + $1, last_funded_at = now() WHERE id=1', [omrBooked]);
      await client.query(
        'INSERT INTO transactions (id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5)',
        [crypto.randomUUID(), 'omr', omrBooked, DESK_BUYBACK_REASON, 'pol_fees']);
    }
    await client.query('COMMIT');
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '23505') return { bought: false, duplicate: true };
    throw e;
  } finally { client.release(); }
  if (omrBooked > 0) {
    try { await drainQueue(pool); } catch { /* the next fund or withdrawal drains it */ }
  }
  return { bought: true, omr: omrBooked, eth: spentBooked, price, anchor: band.anchor, buyBelow, real };
}

export async function liveAuction(db: Queryable, now = Date.now()) {
  return (await db.query(
    "SELECT * FROM desk_auctions WHERE status='live' AND opens_at <= $1 AND closes_at > $1", [new Date(now)])).rows[0] || null;
}

// ── THE REAL-VALUE INVARIANT (the ETH side, the vig/bond/treasury twin) ──
export async function runDeskInvariants(pool: DbPool) {
  const checks: DomainValue[] = [];
  const push = (name: DomainValue, actual: DomainValue, expected: DomainValue, tol = 0.000001, extra: DomainValue = {}) =>
    checks.push({ name, actual: round8(actual), expected: round8(expected),
      drift: round8(actual - expected), ok: Math.abs(actual - expected) <= tol, ...extra });

  const sold = Number((await pool.query('SELECT COALESCE(SUM(sold_omr),0) s FROM desk_auctions')).rows[0].s);
  const fills = Number((await pool.query('SELECT COALESCE(SUM(omr),0) s FROM desk_sales')).rows[0].s);
  push('auction books', fills, sold, 0.000001);

  const eth = Number((await pool.query('SELECT COALESCE(SUM(eth),0) s FROM desk_sales')).rows[0].s);
  const split = Number((await pool.query(
    'SELECT COALESCE(SUM(pol_eth),0) + COALESCE(SUM(founder_eth),0) s FROM desk_sales')).rows[0].s);
  push('eth split reconciles', split, eth, 0.000001);

  const fake = Number((await pool.query(
    'SELECT COALESCE(SUM(eth),0) s FROM desk_sales WHERE real = false')).rows[0].s);
  push('comps book no revenue', fake, 0, 0.000001);

  // ── THE BUY SIDE (step 4) ──
  const budget = await polBudget(pool);
  push('spend ≤ POL fees', budget.spent, Math.min(budget.spent, budget.earned), 0.000001,
    { earned: budget.earned, spent: budget.spent });
  const buybackMinted = Number((await pool.query(
    `SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE currency='omr' AND reason='desk:buyback'`)).rows[0].s);
  const directFees = Number((await pool.query('SELECT COALESCE(SUM(primary_booked),0) s FROM liquidity_settlements WHERE stream=1 AND eth_wei=0')).rows[0].s);
  const hardBought = Number((await pool.query('SELECT COALESCE(SUM(omr_bought),0) s FROM desk_buys')).rows[0].s) + directFees;
  push('buyback backed by a real purchase', buybackMinted, hardBought, 0.000001, { hardBought });
  const desk = await deskInventory(pool);
  push('desk books the buyback', Number(desk.lifetime_bought), hardBought, 0.000001);

  return { ok: checks.every((c: DomainValue) => c.ok), checks,
    sold: round6(sold), eth: round8(eth), bought: round6(hardBought), budget };
}

export async function deskBoard(pool: DbPool, now = Date.now()) {
  if (process.env.LIQUIDITY_AUTOMATION_ENABLED === 'on')
    await (await import('./liquiditypolicy.ts')).refreshLiquidityObservation(pool);
  const genesis = genesisLaunchStatus();
  const d = await deskInventory(pool);
  const since = new Date(now - 24 * 3600000);
  const recycledToday = Number((await pool.query(
    `SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE currency='omr' AND reason=$1 AND at >= $2`,
    [DESK_RECYCLE_REASON, since])).rows[0].s);
  const band = await bandAnchor(pool, now);
  const a = await liveAuction(pool, now);
  const auction = a ? {
    day: a.day,
    lot: round6(Number(a.qty_omr)),
    sold: round6(Number(a.sold_omr)),
    left: round6(Number(a.qty_omr) - Number(a.sold_omr)),
    priceEthPerOmr: auctionPriceAt(a, now),
    openPrice: round8(Number(a.open_price)),
    reservePrice: round8(Number(a.reserve_price)),
    anchor: round8(Number(a.anchor_eth_per_omr)),
    closesSeconds: Math.max(0, Math.round((new Date(a.closes_at).getTime() - now) / 1000)),
  } : null;
  const budget = await polBudget(pool);
  const surgeNow = await deskSurge(pool, now);
  return {
    genesis,
    inventory: Number(d.balance),
    lifetimeIn: Number(d.lifetime_in),
    lifetimeSold: Number(d.lifetime_sold),
    lifetimeBought: Number(d.lifetime_bought),
    recycledToday,
    auction,
    buyback: {
      budgetEth: budget.left, earnedEth: budget.earned, spentEth: budget.spent,
      buyBelow: band.anchor === null ? null : round8(band.anchor * BAND.LOWER_BPS / 10000),
      fundedBy: 'POL trading fees — never by minting',
    },
    closed: auction ? null
      : (!genesis.deskAuctionsOpen ? 'genesis_launch' : (band.stale ? band.reason : 'between_auctions')),
    band: {
      anchorEthPerOmr: band.anchor,
      windowDays: BAND.ANCHOR_DAYS,
      sellAbove: band.anchor === null ? null : round8(band.anchor * BAND.UPPER_BPS / 10000),
      buyBelow: band.anchor === null ? null : round8(band.anchor * BAND.LOWER_BPS / 10000),
      stale: band.stale, reason: band.stale ? band.reason : null,
    },
    surge: {
      x: surgeNow.surge, premiumBps: surgeNow.premiumBps, prints: surgeNow.prints,
      asleep: surgeNow.reason, startBps: DESK_SURGE.START_BPS, maxX: DESK_SURGE.MAX_X,
      floatCapMaxBps: DESK_SURGE.FLOAT_CAP_MAX_BPS,
    },
    schedule: {
      durationMs: DESK_AUCTION.DURATION_MS,
      openBps: DESK_AUCTION.OPEN_BPS,
      floatCapBps: DESK_AUCTION.FLOAT_CAP_BPS,
    },
    sinks: DESK.SINK_REASONS.filter((r: DomainValue) => !DESK.NOT_RECYCLED.includes(r)),
    notRecycled: DESK.NOT_RECYCLED,
    note: 'Every $OMR a sink takes lands on the desk and goes back up for sale the next day, in a '
      + 'descending auction that will not clear below the band. Nothing is printed: what you buy here '
      + 'is somebody else\'s spent chips. Withdrawing to the chain is the one spend that does NOT '
      + 'come back — that token leaves the game rather than coming to the house.',
  };
}
