// THE BLACK MARKET (design: omerta-market-design.md). P2P trade: cars by AUCTION (one standing
// bid, min-raise, optional buy-now), trade goods FIXED-PRICE with DISTRICT-PINNED pickup — the
// buyer stands at the listing's dock with trunk space, so the market creates demand without
// teleporting freight past the convoy game. Items escrow at list (cars: `cars.listed` flag —
// the row stays, car conservation counts rows; goods: qty deducted from the trunk into the
// listing). Cash escrow is the standing bid.
//
// §10.4 (`market:` vocabulary + the `market escrow` check): `list` fee is a plain sink; `bid`
// escrows in; `refund`/`sale`/`take`/`death` leave the escrow — standing bids on live listings
// reconcile as posted − refunded − sales − takes − deaths. The 2% take is carved FROM the
// hammer (half street tax, half burns — one character_id-NULL `market:take` row), never minted
// on top. Car transfers are conservation-neutral; goods are ownership, not currency.
//
// Locks: actor (withCharacter) → counterparty character read-UNLOCKED then locked then
// re-verified under the listing lock (the heist-execute pattern — a stale read retries clean)
// → market_listings (pot class) → street_tax singleton. Acyclic vs the global order; residual
// races fall back to the 40P01→contention mapping.
import crypto from 'node:crypto';
const assertMobileShopMarketAdmission = async (...args) => (await import('./mobileshops.js')).assertMobileShopMarketAdmission(...args);
const retireMobileShopSource = async (...args) => (await import('./mobileshops.js')).retireMobileShopSource(...args);
export const mobileShopHookRevision = 'mobile_shop_market_v1';
import { assertCommercialDisputeAccess } from './commercialdisputes.js';
import { assertEstateResolutionScope } from './social/estate.js';
import { assertDeliveryFinanceDelivery } from './deliveryfinance.js';
import { closeDepotsAtDeath, refundDepotOrder } from './depotbook.js';
import { reservedQuantity, closeDeliveriesAtDeath } from './deliverybook.js';
import { GameError, bus, ledger, notify, skillMult, trunkCap, npcTier, bumpStanding, bumpMastery, masteryFx } from './game.js';
import { BLACK_MARKET as MARKET, GOODS, SKILLS, UNDERWORLD , drugOf, jailed, safeHoused, usd, carOf , districtName } from './rules.js';
import { logCarCollect } from './collection.js';
import { buyerCooperativeOrderBinding, settleBuyerCooperativeOrder } from './buyercooperativecustody.js';

const uid = () => crypto.randomUUID();
const expired = (l) => new Date(l.expires_at) <= new Date();
const cargoCount = (cargo) => Object.values(cargo).reduce((a, n) => a + (n || 0), 0);

async function setCargo(client, charId, goodId, qty) {
  await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [charId, goodId]);
  if (qty > 0) await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [charId, goodId, qty]);
}
async function takeHouse(client, tax) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}
const listFee = (ask) => Math.max(MARKET.LIST_FEE_MIN, Math.ceil(ask * MARKET.LIST_FEE_BPS / 10000));
export function orderCashQuote(qty, price, h) {
  const escrow = qty * price;
  const fee = Math.max(MARKET.LIST_FEE_MIN, Math.floor(listFee(escrow) * skillMult(h, 'broker', SKILLS.FX.BROKER_FEE_MULT) * masteryFx(h, 'commerce')));
  return { escrow, fee, total: escrow + fee };
}
// BIG TUNA (underworld): T2 lets YOUR listings run the long TTL, T3 adds a listing slot —
// both are per-seller reads of the poster's standing, sign-off levers.
const maxTtlH = (h) => (npcTier(h, 'harbor') >= 2 ? UNDERWORLD.FX.TTL_H : MARKET.MAX_TTL_H);
export const maxListings = (h) => MARKET.MAX_LISTINGS + (npcTier(h, 'harbor') >= 3 ? UNDERWORLD.FX.EXTRA_LISTING : 0);

// settle the money side of a sale: seller nets hammer − take; take half → street tax, half
// burns — the NULL `market:take` row is what closes the §10.4 escrow identity exactly.
// `inMemoryCh`: when the payee IS the transaction's actor (an order FILL pays the seller who is
// the withCharacter subject), credit in-memory — a SQL write would be clobbered by persist.
async function paySeller(client, h, sellerId, hammer, { reason = 'market:sale', inMemoryCh = null, takeOverride = null, taxOverride = null } = {}) {
  const take = takeOverride ?? Math.ceil(hammer * MARKET.TAKE_BPS / 10000);
  const net = hammer - take;
  if (inMemoryCh && inMemoryCh.id === sellerId) inMemoryCh.cash = Number(inMemoryCh.cash) + net;
  else await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [sellerId, net]);
  await h.ledger(client, { characterId: sellerId, currency: 'cash', amount: net, reason });
  await h.ledger(client, { currency: 'cash', amount: -take, reason: 'market:take' });
  await takeHouse(client, taxOverride ?? Math.floor(take / 2));
  return { net, take };
}

// ── LIST — escrow the item, pay the fee, put it on the block ──
export async function listItem(ch, opts, client, h) {
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from lockup.');
  const live = Number((await client.query(
    "SELECT COUNT(*) n FROM market_listings WHERE seller_character=$1 AND (status='live' OR (kind='order' AND filled_qty > 0))", [ch.id])).rows[0].n); // audit #2: a cancelled order still holding warehouse goods keeps its slot
  if (live >= maxListings(h)) throw new GameError('max_listings', `The Market floors you at ${maxListings(h)} live listings.`);
  const hours = Math.min(maxTtlH(h), Math.max(1, Math.floor(Number(opts.hours) || MARKET.MAX_TTL_H)));
  const expiresAt = new Date(Date.now() + hours * 3600 * 1000);
  const id = uid();

  if (opts.carId) { // ── a car goes to AUCTION ──
    const hlRow = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0];
    if (hlRow?.heirloom_car_id && String(hlRow.heirloom_car_id) === String(opts.carId)) {
      throw new GameError('heirloom', 'That car is sealed in your Dynasty Vault as an heirloom — unmark it before listing.');
    }
    const car = h.owned.cars.find((c) => c.id === opts.carId);
    if (!car) throw new GameError('no_car', 'Not your iron.');
    if (car.listed) throw new GameError('listed', "It's already on the block.");
    if (car.pledged) throw new GameError('pledged', "That car's pledged as loan collateral — square the debt first."); // Loan step 2
    // NOTE: a race-flagged car MAY be listed — the transfer sinks clear race_limit/pink_slip on sale
    // (races step-two, the buyer gets a clean car), so no flag-time reject here (test/races.js:191).
    const minBid = Math.floor(Number(opts.minBid) || 0);
    if (minBid < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)}.`);
    const buyNow = opts.buyNow != null ? Math.floor(Number(opts.buyNow)) : null;
    if (buyNow != null && buyNow < minBid) throw new GameError('bad_buy_now', 'Buy-now under the minimum bid makes no sense.');
    // step two: an optional HIDDEN reserve — bids under it never hammer (the auction lapses and
    // the seller reclaims). Must sit between the minimum bid and buy-now to be coherent.
    const reserve = opts.reserve != null ? Math.floor(Number(opts.reserve)) : null;
    if (reserve != null && (reserve < minBid || (buyNow != null && reserve > buyNow)))
      throw new GameError('bad_reserve', 'A reserve sits between the minimum bid and buy-now.');
    const fee = Math.max(MARKET.LIST_FEE_MIN, Math.floor(listFee(buyNow ?? reserve ?? minBid) * skillMult(h, 'broker', SKILLS.FX.BROKER_FEE_MULT) * masteryFx(h, 'commerce'))); // BROKER (skills) + TRADES stack; the floor re-asserts
    if (Number(ch.cash) < fee) throw new GameError('cash', `Listing runs ${usd(fee)} (1% of the ask).`);
    ch.cash = Number(ch.cash) - fee;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'market:list' });
    await client.query('UPDATE cars SET listed=true WHERE id=$1', [opts.carId]);
    car.listed = true; // keep the in-memory fleet honest (persist doesn't own car rows, but the view does)
    await client.query(
      'INSERT INTO market_listings (id, seller_character, kind, car_id, price, buy_now, reserve, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, ch.id, 'car', opts.carId, minBid, buyNow, reserve, expiresAt]);
    await bumpStanding(client, h, ch, 'harbor', 1, { action: 'list' }); // moving iron through the docks
    await h.track(client, ch.account_id, 'market_list', { kind: 'car' });
    return { ok: true, id, kind: 'car', minBid, buyNow, reserve, fee, expiresSeconds: hours * 3600 };
  }

  const CONTRABAND_LOT_BOOK = 2500;
  if (opts.kind === 'precursor' || (opts.drugId && !opts.goodId)) {
    const drug = drugOf(opts.drugId || opts.goodId);
    if (!drug) throw new GameError('bad_drug', 'No such precursor line.');
    const have = Number(h.owned.makings?.[drug.id] || 0);
    const qty = Math.floor(Number(opts.qty) || 0);
    if (qty < 1 || qty > have) throw new GameError('qty', 'Not that many precursors on your shelf.');
    const price = Math.floor(Number(opts.price) || 0);
    if (price < 1) throw new GameError('min_price', 'Unit price must be at least $1.');
    if (qty * price < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)} an ask.`);
    const fee = Math.max(MARKET.LIST_FEE_MIN, Math.floor(listFee(qty * price) * skillMult(h, 'broker', SKILLS.FX.BROKER_FEE_MULT) * masteryFx(h, 'commerce')));
    if (Number(ch.cash) < fee) throw new GameError('cash', `Listing runs ${usd(fee)} (1% of the ask).`);
    ch.cash = Number(ch.cash) - fee;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'market:list' });
    h.owned.makings[drug.id] = have - qty;
    await client.query(
      'INSERT INTO market_listings (id, seller_character, kind, good_id, qty, district, price, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, ch.id, 'precursor', drug.id, qty, ch.loc, price, expiresAt],
    );
    await bumpStanding(client, h, ch, 'harbor', 1, { action: 'list' });
    await h.track(client, ch.account_id, 'market_list', { kind: 'precursor', drug: drug.id });
    return { ok: true, id, kind: 'precursor', drug: drug.id, drugName: drug.name, qty, price, district: ch.loc, fee, expiresSeconds: hours * 3600 };
  }

  if (opts.kind === 'contraband') {
    const curBook = Math.floor(Number(ch.contraband || 0));
    const haveLots = Math.floor(curBook / CONTRABAND_LOT_BOOK);
    const qty = Math.floor(Number(opts.qty) || 0);
    if (qty < 1 || qty > haveLots) {
      throw new GameError('qty', `Each bonded contraband lot represents ${usd(CONTRABAND_LOT_BOOK)} book value (${haveLots} lots available).`);
    }
    const price = Math.floor(Number(opts.price) || 0);
    if (price < 1) throw new GameError('min_price', 'Lot price must be at least $1.');
    if (qty * price < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)} an ask.`);
    const fee = Math.max(MARKET.LIST_FEE_MIN, Math.floor(listFee(qty * price) * skillMult(h, 'broker', SKILLS.FX.BROKER_FEE_MULT) * masteryFx(h, 'commerce')));
    if (Number(ch.cash) < fee) throw new GameError('cash', `Listing runs ${usd(fee)} (1% of the ask).`);
    ch.cash = Number(ch.cash) - fee;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'market:list' });
    const nextBook = curBook - qty * CONTRABAND_LOT_BOOK;
    ch.contraband = nextBook;
    await client.query('UPDATE characters SET contraband=$2 WHERE id=$1', [ch.id, nextBook]);
    await client.query(
      'INSERT INTO market_listings (id, seller_character, kind, good_id, qty, district, price, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, ch.id, 'contraband', 'contraband', qty, ch.loc, price, expiresAt],
    );
    await bumpStanding(client, h, ch, 'harbor', 1, { action: 'list' });
    await h.track(client, ch.account_id, 'market_list', { kind: 'contraband', qty });
    return { ok: true, id, kind: 'contraband', qty, lotBookValue: CONTRABAND_LOT_BOOK, price, district: ch.loc, fee, expiresSeconds: hours * 3600 };
  }

  // ── goods go FIXED-PRICE, pinned to this dock ──
  await assertMobileShopMarketAdmission(client, { action: 'list_good' });
  if (!GOODS.find((g) => g.id === opts.goodId)) throw new GameError('bad_good', 'No such good.');
  const have = h.owned.cargo[opts.goodId] || 0;
  const qty = Math.floor(Number(opts.qty) || 0);
  if (qty < 1 || qty > have) throw new GameError('qty', 'Not that much in the trunk.');
  const price = Math.floor(Number(opts.price) || 0);
  if (price < 1) throw new GameError('min_price', 'Unit price must be at least $1.');
  if (qty * price < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)} an ask.`);
  const fee = Math.max(MARKET.LIST_FEE_MIN, Math.floor(listFee(qty * price) * skillMult(h, 'broker', SKILLS.FX.BROKER_FEE_MULT) * masteryFx(h, 'commerce')));
  if (Number(ch.cash) < fee) throw new GameError('cash', `Listing runs ${usd(fee)} (1% of the ask).`);
  ch.cash = Number(ch.cash) - fee;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'market:list' });
  h.owned.cargo[opts.goodId] = have - qty; // escrow OUT of the trunk (frees space — priced by the fee, bounded by MAX_LISTINGS)
  await setCargo(client, ch.id, opts.goodId, have - qty);
  await client.query(
    'INSERT INTO market_listings (id, seller_character, kind, good_id, qty, district, price, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [id, ch.id, 'good', opts.goodId, qty, ch.loc, price, expiresAt]);
  await bumpStanding(client, h, ch, 'harbor', 1, { action: 'list' }); // moving freight through the docks
  await h.track(client, ch.account_id, 'market_list', { kind: 'good' });
  return { ok: true, id, kind: 'good', good: opts.goodId, qty, price, district: ch.loc, fee, expiresSeconds: hours * 3600 };
}

// ── BID (cars) — one standing bid; the outbid player is refunded on the spot ──
export async function bidListing(ch, listingId, amount, client, h) {
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from lockup.');
  const amt = Math.floor(Number(amount) || 0);
  // read UNLOCKED to learn the counterparty, lock THEIR character row, then the listing, then
  // re-verify — the heist-execute pattern (characters before pots, stale reads retry clean)
  const pre = (await client.query("SELECT * FROM market_listings WHERE id=$1 AND status='live'", [listingId])).rows[0];
  if (!pre || pre.kind !== 'car') throw new GameError('no_listing', 'Nothing on the block by that number.');
  if (pre.seller_character === ch.id) throw new GameError('own', "Bidding up your own iron? The Market isn't blind.");
  const prevBidder = pre.bidder && pre.bidder !== ch.id ? pre.bidder : null;
  if (prevBidder) {
    const alive = (await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive FOR UPDATE', [prevBidder])).rows[0];
    if (!alive) throw new GameError('again', 'The board moved — bid again.'); // estate is clearing their bid
  }
  const l = (await client.query("SELECT * FROM market_listings WHERE id=$1 AND status='live' FOR UPDATE", [listingId])).rows[0];
  if (!l || expired(l)) throw new GameError('no_listing', 'That auction is over.');
  if ((l.bidder || null) !== (pre.bidder || null)) throw new GameError('again', 'The board moved — bid again.');
  const floor = l.bid != null
    ? Math.ceil(Number(l.bid) * (1 + MARKET.MIN_RAISE_BPS / 10000))
    : Number(l.price);
  if (amt < floor) throw new GameError('low', `The book wants ${usd(floor)} or better.`);
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Your pocket is lighter than your mouth.');

  // refund whoever held it (self-raise refunds in-memory — never SQL-touch the actor's own row)
  if (l.bidder && Number(l.bid) > 0) {
    if (l.bidder === ch.id) ch.cash = Number(ch.cash) + Number(l.bid);
    else await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [l.bidder, Number(l.bid)]);
    await h.ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
    if (l.bidder !== ch.id) await h.notify(client, l.bidder, 'market_outbid', { listing: l.id, bid: amt });
  }
  ch.cash = Number(ch.cash) - amt;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'market:bid' });
  await client.query('UPDATE market_listings SET bid=$2, bidder=$3 WHERE id=$1', [listingId, amt, ch.id]);
  // step two — ANTI-SNIPE soft close: a GENUINE outbid inside the last window resets the clock
  // to a full window, so the last word goes to whoever wants it most, not whoever times the
  // buzzer. A self-raise by the current high bidder does NOT extend (audit M2: it's pointless
  // griefing — there's no snipe to guard against when you already hold the lead).
  let extended = false;
  if ((l.bidder || null) !== ch.id && new Date(l.expires_at).getTime() - Date.now() < MARKET.SNIPE_WINDOW_MS) {
    await client.query('UPDATE market_listings SET expires_at=$2 WHERE id=$1',
      [listingId, new Date(Date.now() + MARKET.SNIPE_WINDOW_MS)]);
    extended = true;
  }
  // The bid named neither WHAT was bid on nor that the money had LEFT the pocket. The iron is the
  // server's to name — the client has no listing catalog and the reply carried only an opaque
  // listing UUID, so three car lots read three identical lines (both auction siblings send a name).
  // `carName`, never a bare `name`: a bare one is the shape the auction bids already use. The
  // `market` marker is what the line keys on — absence is not a discriminator.
  const cm = (await client.query('SELECT model_id FROM cars WHERE id=$1', [l.car_id])).rows[0];
  // `reserveMet` rides so the receipt can state the THIRD way the money comes back: a bid under an
  // unmet hidden reserve can never take the lot, and cancelListing lets the seller pull it out from
  // under exactly that bid (audit #5) — a receipt saying "held until outbid or the hammer" was
  // withholding a supported refund path. The board already publishes reserveMet (never the amount),
  // so this leaks nothing new; null = no reserve on the lot.
  return { ok: true, market: 'bid', id: listingId, carName: cm ? (carOf(cm.model_id)?.name || cm.model_id) : null, bid: amt, extended,
    reserveMet: l.reserve != null ? amt >= Number(l.reserve) : null };
}

// ── STEP TWO: standing BUY ORDERS (WTB) — the inverted listing ──
// The buyer escrows cash at THEIR dock; sellers standing there fill it from the trunk and are
// paid on the spot; the goods wait in the order's WAREHOUSE until the buyer claims them into
// trunk space. Lock shape is the simplest on the board: a fill touches ONLY the actor (seller,
// in-memory) and the order row — the buyer's character is never locked (their cash left at post).
export async function postOrder(ch, opts, client, h) {
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from lockup.');
  // audit #1(b): posting a buy-order parks liquid in escrow — an extraction-prep act, so it's
  // blocked from a safehouse (the D2 discipline: a safehouse is a shield, not a money bunker).
  if (safeHoused(ch)) throw new GameError('safe', "No parking cash on the docks from a safehouse — come out first.");
  const live = Number((await client.query(
    "SELECT COUNT(*) n FROM market_listings WHERE seller_character=$1 AND (status='live' OR (kind='order' AND filled_qty > 0))", [ch.id])).rows[0].n); // audit #2: a cancelled order still holding warehouse goods keeps its slot
  if (live >= maxListings(h)) throw new GameError('max_listings', `The Market floors you at ${maxListings(h)} live listings.`);
  if (!GOODS.find((g) => g.id === opts.goodId)) throw new GameError('bad_good', 'No such good.');
  const qty = Math.floor(Number(opts.qty) || 0);
  const price = Math.floor(Number(opts.price) || 0);
  if (qty < 1) throw new GameError('qty', 'Order at least one unit.');
  // audit #2: cap the order size — an unbounded qty made the warehouse infinite off-trunk storage
  if (qty > MARKET.ORDER_MAX_QTY) throw new GameError('qty', `An order tops out at ${MARKET.ORDER_MAX_QTY} units.`);
  if (price < 1) throw new GameError('min_price', 'Unit price must be at least $1.');
  const escrow = qty * price;
  if (escrow < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)} an ask.`);
  const { fee } = orderCashQuote(qty, price, h);
  if (Number(ch.cash) < escrow + fee) throw new GameError('cash', `The order escrows ${usd(escrow)} plus a ${usd(fee)} fee.`);
  const hours = Math.min(maxTtlH(h), Math.max(1, Math.floor(Number(opts.hours) || MARKET.MAX_TTL_H)));
  ch.cash = Number(ch.cash) - fee;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'market:list' });
  ch.cash = Number(ch.cash) - escrow;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -escrow, reason: 'market:order' });
  const id = uid();
  await client.query(
    'INSERT INTO market_listings (id, seller_character, kind, good_id, qty, district, price, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [id, ch.id, 'order', opts.goodId, qty, ch.loc, price, new Date(Date.now() + hours * 3600 * 1000)]);
  await bumpStanding(client, h, ch, 'harbor', 1, { action: 'list' }); // standing paper at the docks is still dock business
  await h.track(client, ch.account_id, 'market_list', { kind: 'order' });
  return { ok: true, id, kind: 'order', good: opts.goodId, wanted: qty, price, district: ch.loc, escrow, fee, expiresSeconds: hours * 3600 };
}

// FILL — a seller at the dock delivers into the order and is paid from its escrow, minus the take.
export async function fillOrder(ch, listingId, qty, client, h, { commitmentId = null } = {}) {
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from lockup.');
  const l = (await client.query(
    "SELECT * FROM market_listings WHERE id=$1 AND kind='order' AND status='live' FOR UPDATE", [listingId])).rows[0];
  if (!l || expired(l)) throw new GameError('no_order', 'No such order on the board.');
  if (l.seller_character === ch.id) throw new GameError('own', 'Filling your own order is just feeding the house 2%.');
  if (ch.loc !== l.district) throw new GameError('district', `Delivery is at ${districtName(l.district)} — be there.`, { district: l.district });
  let commitment = null;
  if (commitmentId) {
    commitment = (await client.query("SELECT * FROM delivery_commitments WHERE id=$1 AND order_id=$2 AND supplier_character=$3 AND status='accepted' AND deadline>now() FOR UPDATE", [commitmentId, l.id, ch.id])).rows[0];
    if (!commitment || new Date(commitment.deadline) <= new Date() || commitment.buyer_character !== l.seller_character || commitment.district !== l.district
        || commitment.good_id !== l.good_id || Number(commitment.unit_price) !== Number(l.price))
      throw new GameError('no_commitment', 'No current delivery commitment with these terms.');
  }
  const available = commitment ? Number(commitment.remaining) : Number(l.qty) - await reservedQuantity(client, l.id);
  if (commitment) await assertDeliveryFinanceDelivery(client, ch, commitment.id);
  await assertCommercialDisputeAccess(client, { orderId: l.id, commitmentId: commitment?.id || null, action: 'fill' });
  const have = h.owned.cargo[l.good_id] || 0;
  const n = Math.min(Math.max(1, Math.floor(Number(qty) || have)), Number(l.qty), available, have);
  if (n <= 0) throw new GameError('qty', 'Nothing to deliver.');
  const gross = n * Number(l.price);
  h.owned.cargo[l.good_id] = have - n; // trunk → the order's warehouse
  await setCargo(client, ch.id, l.good_id, have - n);
  const completed = commitment ? Number(commitment.quantity) - Number(commitment.remaining) : 0;
  const takeOverride = commitment ? Math.ceil((completed + n) * Number(l.price) * Number(commitment.take_bps) / 10000)
    - Math.ceil(completed * Number(l.price) * Number(commitment.take_bps) / 10000) : null;
  const previousTake = commitment ? Math.ceil(completed * Number(l.price) * Number(commitment.take_bps) / 10000) : 0;
  const taxOverride = commitment ? Math.floor((previousTake + takeOverride) / 2) - Math.floor(previousTake / 2) : null;
  const { net, take } = await paySeller(client, h, ch.id, gross, { reason: 'market:fill', inMemoryCh: ch, takeOverride, taxOverride });
  await bumpMastery(client, h, ch, 'commerce', 'fill', { units: n });
  // absolute writes (the pg-mem INT quirk); the row stays live at qty=0 until the buyer claims
  await client.query('UPDATE market_listings SET qty=$2, filled_qty=$3 WHERE id=$1',
    [listingId, Number(l.qty) - n, Number(l.filled_qty) + n]);
  if (commitment) await client.query('UPDATE delivery_commitments SET remaining=$2,status=$3 WHERE id=$1',
    [commitment.id, Number(commitment.remaining) - n, Number(commitment.remaining) === n ? 'delivered' : 'accepted']);
  await h.notify(client, l.seller_character, 'order_filled', { listing: l.id, good: l.good_id, qty: n });
  await h.track(client, ch.account_id, 'market_fill', { good: l.good_id, qty: n });
  bus.emit('streets', { type: 'market_sale', kind: 'order' });
  // WAVE 80: `earned` is NET of the house take, so a filler reading a $400/unit board and banking
  // $1,176 on three units had no reason for the $24. The gross and the take ride so the line can say.
  return { ok: true, delivered: n, earned: net, gross, take, remaining: Number(l.qty) - n, good: l.good_id };
}

// CLAIM — the buyer collects delivered goods from the warehouse, at the dock, into trunk space.
// Claimable even after cancel/expiry (the goods were bought and paid for — they never vanish
// while the street lives; they scatter only with the estate).
export async function claimOrder(ch, listingId, client, h) {
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from lockup.');
  const l = (await client.query(
    "SELECT * FROM market_listings WHERE id=$1 AND kind='order' AND seller_character=$2 FOR UPDATE", [listingId, ch.id])).rows[0];
  if (!l) throw new GameError('no_order', 'Not your order.');
  if (await buyerCooperativeOrderBinding(client, l.id)) throw new GameError('cooperative_order', 'Collect shared inventory through its buyer cooperative.');
  if (l.depot_id) throw new GameError('business_order', 'Receive this inventory through its depot.');
  if (ch.loc !== l.district) throw new GameError('district', `The warehouse is at ${districtName(l.district)} — be there.`, { district: l.district });
  const avail = Number(l.filled_qty);
  if (avail <= 0) throw new GameError('empty', 'Nothing delivered yet.');
  const space = Math.max(0, trunkCap(h) - cargoCount(h.owned.cargo));
  const n = Math.min(avail, space);
  if (n <= 0) throw new GameError('cargo', 'No room in the trunk.');
  h.owned.cargo[l.good_id] = (h.owned.cargo[l.good_id] || 0) + n;
  await setCargo(client, ch.id, l.good_id, h.owned.cargo[l.good_id]);
  const left = avail - n;
  await client.query('UPDATE market_listings SET filled_qty=$2 WHERE id=$1', [listingId, left]);
  if (l.status === 'live' && Number(l.qty) === 0 && left === 0)
    await client.query("UPDATE market_listings SET status='sold' WHERE id=$1", [listingId]);
  return { ok: true, claimed: n, awaiting: left, good: l.good_id };
}

// ── BUY — cars at buy-now (instant settle); goods at the dock (partial, trunk-clamped) ──
export async function buyListing(ch, listingId, qty, client, h) {
  await assertMobileShopMarketAdmission(client, { action: 'buy_good', listingId });
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from lockup.');
  const pre = (await client.query("SELECT * FROM market_listings WHERE id=$1 AND status='live'", [listingId])).rows[0];
  if (!pre) throw new GameError('no_listing', 'Nothing on the block by that number.');
  if (pre.seller_character === ch.id) throw new GameError('own', "It's already yours.");
  // lock the counterparties first (seller always; a standing bidder too on buy-now), sorted
  const toLock = [pre.seller_character, ...(pre.kind === 'car' && pre.bidder && pre.bidder !== ch.id ? [pre.bidder] : [])]
    .filter((id) => id !== ch.id).sort();
  for (const cid of toLock) {
    const alive = (await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive FOR UPDATE', [cid])).rows[0];
    if (!alive) throw new GameError('again', 'The board moved — try again.');
  }
  const l = (await client.query("SELECT * FROM market_listings WHERE id=$1 AND status='live' FOR UPDATE", [listingId])).rows[0];
  if (!l || expired(l)) throw new GameError('no_listing', 'That listing is gone.');
  if ((l.bidder || null) !== (pre.bidder || null)) throw new GameError('again', 'The board moved — try again.');

  if (l.kind === 'car') {
    if (l.buy_now == null) throw new GameError('no_buy_now', 'That one goes to the hammer — bid.');
    const price = Number(l.buy_now);
    if (Number(ch.cash) < price) throw new GameError('cash', `Buy-now is ${usd(price)}.`);
    const car = (await client.query('SELECT id FROM cars WHERE id=$1', [l.car_id])).rows[0];
    if (!car) throw new GameError('again', 'The board moved — try again.');
    // refund the standing bidder — their auction just got bought out from over them
    if (l.bidder && Number(l.bid) > 0) {
      if (l.bidder === ch.id) ch.cash = Number(ch.cash) + Number(l.bid);
      else await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [l.bidder, Number(l.bid)]);
      await h.ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
      if (l.bidder !== ch.id) await h.notify(client, l.bidder, 'market_outbid', { listing: l.id, buyNow: true });
    }
    ch.cash = Number(ch.cash) - price;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'market:bid' });
    const { net } = await paySeller(client, h, l.seller_character, price);
    // clear the seller's RACE flags on transfer — a bought car must not arrive still on the strip for a
    // wager/pinks without the BUYER's consent (RED-TEAM: race_limit/pink_slip survived ownership change).
    await client.query('UPDATE cars SET character_id=$2, listed=false, race_limit=NULL, pink_slip=false, nos=0 WHERE id=$1', [l.car_id, ch.id]);
    await logCarCollect(client, ch.id, l.car_id); // THE COLLECTION
    const row = (await client.query('SELECT * FROM cars WHERE id=$1', [l.car_id])).rows[0];
    if (row) h.owned.cars.push(row); // the buyer's view sees the new iron this response
    await client.query("UPDATE market_listings SET status='sold', bid=NULL, bidder=NULL WHERE id=$1", [listingId]);
    await h.notify(client, l.seller_character, 'market_sold', { listing: l.id, kind: 'car', net });
    await h.track(client, ch.account_id, 'market_buy', { kind: 'car', paid: price });
    bus.emit('streets', { type: 'market_sale', kind: 'car' });
    return { ok: true, bought: 'car', carId: l.car_id, paid: price };
  }

  if (l.kind === 'precursor' || l.kind === 'contraband') {
    if (ch.loc !== l.district) throw new GameError('district', `Pickup is at ${districtName(l.district)} — be there.`, { district: l.district });
    const want = Math.max(1, Math.floor(Number(qty) || Number(l.qty)));
    const n = Math.min(want, Number(l.qty));
    if (n <= 0) throw new GameError('qty', 'Nothing left on that lot.');
    const gross = n * Number(l.price);
    if (Number(ch.cash) < gross) throw new GameError('cash', `${n} lots run ${usd(gross)}.`);
    ch.cash = Number(ch.cash) - gross;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -gross, reason: 'market:bid' });
    const { net } = await paySeller(client, h, l.seller_character, gross);
    if (l.kind === 'precursor') {
      h.owned.makings[l.good_id] = (h.owned.makings[l.good_id] || 0) + n;
    } else {
      const addBook = n * 2500;
      const nextBook = Math.floor(Number(ch.contraband || 0)) + addBook;
      ch.contraband = nextBook;
      await client.query('UPDATE characters SET contraband=$2 WHERE id=$1', [ch.id, nextBook]);
    }
    const left = Number(l.qty) - n;
    if (left > 0) await client.query('UPDATE market_listings SET qty=$2 WHERE id=$1', [listingId, left]);
    else await client.query("UPDATE market_listings SET qty=0, status='sold' WHERE id=$1", [listingId]);
    const isPrecursor = l.kind === 'precursor';
    const saleKind = isPrecursor ? 'precursor' : 'contraband';
    const bought = isPrecursor ? l.good_id : 'contraband';
    const boughtName = isPrecursor ? `${drugOf(l.good_id)?.name || l.good_id} Precursor` : 'Bonded Contraband Lot';
    const kindName = isPrecursor ? 'Precursor Lot' : 'Bonded Contraband Lot';
    await h.notify(client, l.seller_character, 'market_sold', { listing: l.id, kind: saleKind, qty: n, net });
    await h.track(client, ch.account_id, 'market_buy', { kind: saleKind, drug: l.good_id, qty: n, paid: gross });
    bus.emit('streets', { type: 'market_sale', kind: saleKind });
    return {
      ok: true,
      bought,
      boughtName,
      listingKind: saleKind,
      kindName,
      qty: n,
      ...(isPrecursor ? { precursorBonusReady: true } : { contrabandBookAdded: n * 2500 }),
      paid: gross,
      remaining: left,
    };
  }

  // ONLY sale listings (kind='good') can be bought here. A buy-ORDER (kind='order') carries a
  // qty of units WANTED backed by cash escrow, not goods — falling through to the goods branch
  // would pay the order's poster AND mint the buyer un-escrowed units (audit C1). Orders are
  // filled at the dock via fillOrder, never bought.
  if (l.kind !== 'good') throw new GameError('not_for_sale', "That's a buy-order — fill it at the dock, you don't buy it.");
  // goods: stand at the dock, take what your trunk holds, pay unit price
  if (ch.loc !== l.district) throw new GameError('district', `Pickup is at ${districtName(l.district)} — be there.`, { district: l.district });
  const want = Math.max(1, Math.floor(Number(qty) || Number(l.qty)));
  const space = Math.max(0, trunkCap(h) - cargoCount(h.owned.cargo));
  const n = Math.min(want, Number(l.qty), space);
  if (n <= 0) throw new GameError('cargo', 'No room in the trunk.');
  const gross = n * Number(l.price);
  if (Number(ch.cash) < gross) throw new GameError('cash', `${n} units run ${usd(gross)}.`);
  ch.cash = Number(ch.cash) - gross;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -gross, reason: 'market:bid' });
  const { net } = await paySeller(client, h, l.seller_character, gross);
  h.owned.cargo[l.good_id] = (h.owned.cargo[l.good_id] || 0) + n;
  await setCargo(client, ch.id, l.good_id, h.owned.cargo[l.good_id]);
  const left = Number(l.qty) - n; // absolute write — the pg-mem INT quirk
  if (left > 0) await client.query('UPDATE market_listings SET qty=$2 WHERE id=$1', [listingId, left]);
  else await client.query("UPDATE market_listings SET qty=0, status='sold' WHERE id=$1", [listingId]);
  if (left === 0) await retireMobileShopSource(client, listingId, 'sold');
  await h.notify(client, l.seller_character, 'market_sold', { listing: l.id, kind: 'good', good: l.good_id, qty: n, net });
  await h.track(client, ch.account_id, 'market_buy', { kind: 'good', qty: n, paid: gross });
  bus.emit('streets', { type: 'market_sale', kind: 'good' });
  return { ok: true, bought: l.good_id, qty: n, paid: gross, remaining: left };
}

// ── CANCEL / RECLAIM — poster only, never over a standing bid; goods need trunk space;
// an order refunds its REMAINING escrow (delivered goods stay claimable — they're paid for) ──
export async function cancelListing(ch, listingId, client, h) {
  await assertMobileShopMarketAdmission(client, { action: 'cancel_good', listingId });
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from lockup.');
  const l = (await client.query(
    "SELECT * FROM market_listings WHERE id=$1 AND status IN ('live','expired') FOR UPDATE", [listingId])).rows[0];
  if (l?.depot_id) throw new GameError('business_order', 'Cancel this procurement through its depot.');
  if (l && await buyerCooperativeOrderBinding(client, l.id)) throw new GameError('cooperative_order', 'Settle shared procurement through its buyer cooperative.');
  if (l?.kind === 'order') await assertCommercialDisputeAccess(client, { orderId: l.id, action: 'cancel_order' });
  if (l && await reservedQuantity(client, l.id)) throw new GameError('committed_order', 'Accepted supplier quantities cannot be cancelled.');
  if (!l || l.seller_character !== ch.id) throw new GameError('no_listing', 'Not your listing.');
  // audit #5 (reserve-lock grief): a standing bid holds the hammer — EXCEPT a bid that can never
  // clear an unmet hidden reserve, which was only ever a lock on your iron. That one you can pull
  // out from under (the bidder is refunded), so a $50 min-bid can't freeze a reserved car for the
  // whole TTL. A bid that CAN win (no reserve, or ≥ reserve) still blocks — the hammer decides.
  const belowUnmetReserve = l.kind === 'car' && l.reserve != null && l.bidder && Number(l.bid) < Number(l.reserve);
  if (l.bidder && !belowUnmetReserve) throw new GameError('bid_standing', 'Someone holds a bid that can take it — the hammer decides now.');
  if (l.kind === 'car') {
    if (l.bidder && Number(l.bid) > 0) { // refund the locked-out under-reserve bidder (third party → SQL)
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [l.bidder, Number(l.bid)]);
      await h.ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
      await notify(client, l.bidder, 'market_outbid', { listing: l.id, cancelled: true });
    }
    await client.query('UPDATE cars SET listed=false WHERE id=$1', [l.car_id]);
    const car = h.owned.cars.find((c) => c.id === l.car_id);
    if (car) car.listed = false;
  } else if (l.kind === 'order') {
    // the poster IS the actor — refund the un-filled escrow in-memory (only 'live' still holds
    // escrow; an 'expired' order was already refunded by the sweep)
    const remaining = l.status === 'live' ? Number(l.qty) * Number(l.price) : 0;
    if (remaining > 0) {
      ch.cash = Number(ch.cash) + remaining;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: remaining, reason: 'market:refund' });
    }
    await client.query("UPDATE market_listings SET qty=0, status='cancelled' WHERE id=$1", [listingId]);
    return { ok: true, cancelled: l.id, refunded: remaining, awaiting: Number(l.filled_qty), good: l.good_id };
  } else if (l.kind === 'precursor') {
    h.owned.makings[l.good_id] = (h.owned.makings[l.good_id] || 0) + Number(l.qty);
  } else if (l.kind === 'contraband') {
    const nextBook = Math.floor(Number(ch.contraband || 0)) + Number(l.qty) * 2500;
    ch.contraband = nextBook;
    await client.query('UPDATE characters SET contraband=$2 WHERE id=$1', [ch.id, nextBook]);
  } else {
    const back = (h.owned.cargo[l.good_id] || 0) + Number(l.qty);
    if (cargoCount(h.owned.cargo) + Number(l.qty) > trunkCap(h))
      throw new GameError('cargo', 'The trunk cannot take it all back — sell or make room first.');
    h.owned.cargo[l.good_id] = back;
    await setCargo(client, ch.id, l.good_id, back);
  }
  await client.query("UPDATE market_listings SET status='cancelled', bid=NULL, bidder=NULL WHERE id=$1", [listingId]);
  await retireMobileShopSource(client, listingId, 'cancelled');
  // name what came back: a car listing is the iron, a goods lot is the freight. 'what was on it'
  // is the line a player got either way, and the row has known which all along.
  const cn = l.kind === 'car' ? (await client.query('SELECT model_id FROM cars WHERE id=$1', [l.car_id])).rows[0] : null;
  return { ok: true, cancelled: l.id,
    ...(l.kind === 'good' || l.kind === 'precursor' || l.kind === 'contraband' ? { good: l.good_id, kind: l.kind, qty: Number(l.qty) }
      : { car: l.car_id, carName: cn ? (carOf(cn.model_id)?.name || cn.model_id) : null }) };
}

// ── The board — public; car listings show the iron, goods show the dock ──
// Two flat queries (pg-mem can't parse correlated subqueries — the /v1/gangs precedent).
export async function marketBoard(pool) {
  const rows = (await pool.query(
    `SELECT l.*, c.name AS seller FROM market_listings l JOIN characters c ON c.id = l.seller_character
      WHERE l.status='live' ORDER BY l.expires_at ASC LIMIT 100`)).rows;
  const carRows = (await pool.query('SELECT id, model_id, trim_id, dmg, plate FROM cars WHERE listed = true')).rows;
  const carOfId = Object.fromEntries(carRows.map((c) => [c.id, c]));
  const reservations = (await pool.query("SELECT order_id,remaining FROM delivery_commitments WHERE status='accepted' AND deadline>now()")).rows;
  const heldFor = (id) => reservations.filter((r) => r.order_id === id).reduce((n, r) => n + Number(r.remaining), 0);
  return {
    levers: { minPrice: MARKET.MIN_PRICE, minRaiseBps: MARKET.MIN_RAISE_BPS, takeBps: MARKET.TAKE_BPS,
      listFeeBps: MARKET.LIST_FEE_BPS, maxTtlH: MARKET.MAX_TTL_H, maxListings: MARKET.MAX_LISTINGS },
    listings: rows.filter((l) => !expired(l)).map((l) => ({
      id: l.id, kind: l.kind, seller: l.seller, sellerId: l.seller_character,
      ...(l.kind === 'car' ? {
        car: carOfId[l.car_id]
          ? { model: carOfId[l.car_id].model_id, trim: carOfId[l.car_id].trim_id,
              dmg: Number(carOfId[l.car_id].dmg || 0), plate: carOfId[l.car_id].plate || null }
          : null,
        minBid: Number(l.price), buyNow: l.buy_now != null ? Number(l.buy_now) : null,
        bid: l.bid != null ? Number(l.bid) : null, // the standing bid is PUBLIC; the bidder is not
        // the reserve AMOUNT stays hidden — the board only says whether the hammer would fall
        reserveMet: l.reserve == null ? null : (l.bid != null && Number(l.bid) >= Number(l.reserve)),
      } : {}),
      ...(l.kind === 'good' ? { good: l.good_id, qty: Number(l.qty), unitPrice: Number(l.price), district: l.district } : {}),
      ...(l.kind === 'precursor' ? { drug: l.good_id, drugName: drugOf(l.good_id)?.name || l.good_id, qty: Number(l.qty), unitPrice: Number(l.price), district: l.district } : {}),
      ...(l.kind === 'contraband' ? { lotBookValue: 2500, qty: Number(l.qty), unitPrice: Number(l.price), district: l.district } : {}),
      ...(l.kind === 'order' ? { good: l.good_id, wanted: Math.max(0, Number(l.qty) - heldFor(l.id)), reserved: heldFor(l.id), unitPrice: Number(l.price), district: l.district, depotId: l.depot_id || null } : {}),
      expiresAt: new Date(l.expires_at).toISOString(),
      expiresSeconds: Math.max(0, Math.ceil((new Date(l.expires_at) - Date.now()) / 1000)),
    })),
  };
}

// Explore needs an exact actor-scoped answer, not a second public board. The UI's 100-row window is
// deliberately unchanged; these existence reads range over every still-live candidate while
// projecting only booleans. Candidate ids, sellers, prices, and hidden auction state never leave
// this helper. Each predicate mirrors a public mutation gate that can be decided before its lock.
export async function marketExactAvailability(pool, ch, h = {}) {
  const none = { canFillOrder: false, canBuyGood: false, canBuyCar: false, canBidCar: false };
  if (jailed(ch)) return none;
  const cash = Number(ch.cash || 0);
  const load = cargoCount(h.owned?.cargo || {});
  const space = Math.max(0, trunkCap(h) - load);
  const fillCandidates = (await pool.query(
      `SELECT l.id,l.qty FROM market_listings l
         JOIN character_cargo cargo ON cargo.character_id=$1
          AND cargo.good_id=l.good_id AND cargo.qty > 0
        WHERE l.status='live' AND l.expires_at > now() AND l.kind='order'
          AND l.seller_character <> $1 AND l.district=$2 AND l.qty > 0`, [ch.id, ch.loc])).rows;
  const committed = (await pool.query("SELECT order_id,remaining FROM delivery_commitments WHERE status='accepted' AND deadline>now()")).rows;
  const canFillOrder = fillCandidates.some((order) => Number(order.qty) > committed.filter((c) => c.order_id === order.id)
    .reduce((n, c) => n + Number(c.remaining), 0));
  const canBuyGood = space > 0 && !!(await pool.query(
    `SELECT 1 FROM market_listings l JOIN characters seller ON seller.id=l.seller_character AND seller.alive
      WHERE l.status='live' AND l.expires_at > now() AND l.kind='good'
        AND l.seller_character <> $1 AND l.district=$2 AND l.qty > 0 AND l.price <= $3
      LIMIT 1`, [ch.id, ch.loc, cash])).rows[0];
  const canBuyCar = !!(await pool.query(
    `SELECT 1 FROM market_listings l
       JOIN characters seller ON seller.id=l.seller_character AND seller.alive
       JOIN cars car ON car.id=l.car_id
       LEFT JOIN characters bidder ON bidder.id=l.bidder
      WHERE l.status='live' AND l.expires_at > now() AND l.kind='car'
        AND l.seller_character <> $1 AND l.buy_now IS NOT NULL AND l.buy_now <= $2
        AND (l.bidder IS NULL OR l.bidder=$1 OR bidder.alive)
      LIMIT 1`, [ch.id, cash])).rows[0];
  const canBidCar = !!(await pool.query(
    `SELECT 1 FROM market_listings l LEFT JOIN characters bidder ON bidder.id=l.bidder
      WHERE l.status='live' AND l.expires_at > now() AND l.kind='car'
        AND l.seller_character <> $1
        AND ((l.bid IS NULL AND l.price <= $2)
          OR (l.bid IS NOT NULL AND l.bid * $3 <= $2 * 10000))
        AND (l.bidder IS NULL OR l.bidder=$1 OR bidder.alive)
      LIMIT 1`, [ch.id, cash, 10000 + MARKET.MIN_RAISE_BPS])).rows[0];
  // Preserve the reviewed exploration reader's byte seal: private business
  // orders are excluded here rather than extending its row projection.
  const personal = (await pool.query("SELECT * FROM market_listings WHERE seller_character=$1 AND depot_id IS NULL AND (status IN ('live','expired') OR (kind='order' AND filled_qty>0))", [ch.id])).rows;
  const own = marketAvailability(ch, h, {}, personal);
  return { canFillOrder, canBuyGood, canBuyCar, canBidCar, canClaim: own.canClaim, canCancel: own.canCancel };
}

// Minimal, authoritative action parity for callers that need to answer "can this street use the
// Market now?" without replaying a mutation. `ownRows` is the actor-scoped warehouse/slot slice (it
// includes cancelled/expired orders that still hold delivered goods); public listings stay on the
// existing board. No identifiers from either input are returned by Explore.
export function marketAvailability(ch, h = {}, board = {}, ownRows = [], exact = null) {
  const owned = h.owned || {};
  const listings = board.listings || [];
  const cash = Number(ch.cash || 0);
  const load = cargoCount(owned.cargo || {});
  const space = Math.max(0, trunkCap(h) - load);
  // The actor-scoped rows are authoritative for the listing cap. The public board is deliberately
  // bounded to 100 city-wide rows and therefore cannot prove how many slots this seller uses.
  const liveCount = ownRows.filter((row) => row.status === 'live'
    || (row.kind === 'order' && Number(row.filled_qty || row.filledQty || 0) > 0)).length;
  const hasSlot = liveCount < maxListings(h);
  const representativeFee = Math.max(MARKET.LIST_FEE_MIN,
    Math.floor(listFee(MARKET.MIN_PRICE) * skillMult(h, 'broker', SKILLS.FX.BROKER_FEE_MULT) * masteryFx(h, 'commerce')));

  // cancelListing shares the common jail gate. Goods also have to fit back in the trunk, while a car
  // with a standing winning bid stays under the hammer (an unmet hidden reserve is the one exception).
  const canCancel = exact?.canCancel ?? (!jailed(ch) && ownRows.some((row) => {
    if (row.depot_id) return false;
    if (!['live', 'expired'].includes(row.status)) return false;
    if (row.kind === 'order' || row.kind === 'precursor' || row.kind === 'contraband') return true;
    if (row.kind === 'good') return load + Number(row.qty || 0) <= trunkCap(h);
    if (row.kind !== 'car') return false;
    const bidder = row.bidder != null;
    return !bidder || (row.reserve != null && Number(row.bid || 0) < Number(row.reserve));
  }));
  const canClaim = exact?.canClaim ?? (!jailed(ch) && space > 0 && ownRows.some((row) => row.kind === 'order'
    && !row.depot_id && row.seller_character === ch.id && row.district === ch.loc && Number(row.filled_qty || row.filledQty || 0) > 0));
  const canList = !jailed(ch) && hasSlot && cash >= representativeFee
    && ((owned.cars || []).some((car) => !car.listed && !car.pledged)
      || Object.values(owned.cargo || {}).some((qty) => Number(qty) > 0));
  const canPostOrder = !jailed(ch) && !safeHoused(ch) && hasSlot
    && cash >= MARKET.MIN_PRICE + representativeFee;
  const canFillOrder = exact && Object.hasOwn(exact, 'canFillOrder') ? !!exact.canFillOrder
    : !jailed(ch) && listings.some((listing) => listing.kind === 'order'
    && listing.sellerId !== ch.id && listing.district === ch.loc && Number(listing.wanted || 0) > 0
    && Number(owned.cargo?.[listing.good] || 0) > 0);
  const canBuyGood = exact && Object.hasOwn(exact, 'canBuyGood') ? !!exact.canBuyGood
    : !jailed(ch) && space > 0 && listings.some((listing) => listing.kind === 'good'
    && listing.sellerId !== ch.id && listing.district === ch.loc && Number(listing.qty || 0) > 0
    && cash >= Number(listing.unitPrice || Infinity));
  const canBuyCar = exact && Object.hasOwn(exact, 'canBuyCar') ? !!exact.canBuyCar
    : !jailed(ch) && listings.some((listing) => listing.kind === 'car'
    && listing.sellerId !== ch.id && listing.buyNow != null && cash >= Number(listing.buyNow));
  const canBidCar = exact && Object.hasOwn(exact, 'canBidCar') ? !!exact.canBidCar
    : !jailed(ch) && listings.some((listing) => {
    if (listing.kind !== 'car' || listing.sellerId === ch.id) return false;
    const floor = listing.bid == null ? Number(listing.minBid || Infinity)
      : Math.ceil(Number(listing.bid) * (1 + Number(board.levers?.minRaiseBps || MARKET.MIN_RAISE_BPS) / 10000));
    return cash >= floor;
  });
  const ready = canCancel || canClaim || canList || canPostOrder || canFillOrder || canBuyGood || canBuyCar || canBidCar;
  return { ready, blocker: ready ? null : jailed(ch) ? 'status' : 'resource',
    canCancel, canClaim, canList, canPostOrder, canFillOrder, canBuyGood, canBuyCar, canBidCar };
}

// ── Worker sweep — settle expired car auctions; unlist everything else past its clock ──
// Per-listing txn: counterparty characters sorted FOR UPDATE → the listing (chars before pots).
export async function sweepMarket(pool) {
  const client = await pool.connect();
  let settled = 0, lapsed = 0;
  try {
    const due = (await client.query(
      "SELECT id, kind, seller_character, bidder, depot_id FROM market_listings WHERE status='live' AND expires_at <= now()")).rows;
    for (const d of due) {
      await client.query('BEGIN');
      try {
        for (const cid of [d.seller_character, d.bidder].filter(Boolean).sort())
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        if (d.depot_id) await client.query('SELECT id FROM business_depots WHERE id=$1 FOR UPDATE', [d.depot_id]);
        const l = (await client.query(
          "SELECT * FROM market_listings WHERE id=$1 AND status='live' AND expires_at <= now() FOR UPDATE", [d.id])).rows[0];
        if (!l) { await client.query('COMMIT'); continue; } // raced a buy/cancel — nothing to do
        const h = { ledger, notify };
        if (l.kind === 'order') {
          await assertCommercialDisputeAccess(client, { orderId: l.id, action: 'cancel_order' });
          if (await buyerCooperativeOrderBinding(client, l.id)) {
            await settleBuyerCooperativeOrder(client, l.id, ledger, { cancel: true });
            await client.query('COMMIT');
            lapsed++;
            continue;
          }
          // an expired order refunds its un-filled escrow to a LIVING poster (a dead poster's
          // escrow already burned in the estate — this is only a race guard); deliveries stay
          // claimable, so the row flips to 'expired' rather than vanishing.
          const remaining = Number(l.qty) * Number(l.price);
          if (remaining > 0) {
            const poster = (await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive', [l.seller_character])).rows[0];
            if (poster) {
              if (l.depot_id) await refundDepotOrder(client, l, remaining);
              else await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [l.seller_character, remaining]);
              await ledger(client, { characterId: l.depot_id ? null : l.seller_character, currency: 'cash', amount: remaining, reason: 'market:refund' });
            } else await ledger(client, { currency: 'cash', amount: -remaining, reason: 'market:death' });
          }
          await client.query("UPDATE market_listings SET qty=0, status='expired' WHERE id=$1", [l.id]);
          await notify(client, l.seller_character, 'order_expired', { listing: l.id, refunded: remaining, awaiting: Number(l.filled_qty) });
          lapsed++;
        } else if (l.kind === 'car' && l.bidder && Number(l.bid) > 0 &&
                   l.reserve != null && Number(l.bid) < Number(l.reserve)) {
          // step two: the RESERVE was never met — the hammer stays up; the bidder is refunded
          // (or burned if the estate is racing us) and the seller reclaims via cancel.
          const bidderAlive = (await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive', [l.bidder])).rows[0];
          if (bidderAlive) {
            await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [l.bidder, Number(l.bid)]);
            await ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
            await notify(client, l.bidder, 'market_reserve', { listing: l.id, bid: Number(l.bid) });
          } else await ledger(client, { currency: 'cash', amount: -Number(l.bid), reason: 'market:death' });
          await client.query("UPDATE market_listings SET status='expired', bid=NULL, bidder=NULL WHERE id=$1", [l.id]);
          await notify(client, l.seller_character, 'market_reserve', { listing: l.id, seller: true });
          lapsed++;
        } else if (l.kind === 'car' && l.bidder && Number(l.bid) > 0) {
          // the hammer falls: highest bid wins
          const seller = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [l.seller_character])).rows[0];
          const winner = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [l.bidder])).rows[0];
          const car = (await client.query('SELECT id FROM cars WHERE id=$1', [l.car_id])).rows[0];
          if (seller && winner && car) {
            const bid = Number(l.bid);
            await paySeller(client, h, l.seller_character, bid);
            await client.query('UPDATE cars SET character_id=$2, listed=false, race_limit=NULL, pink_slip=false, nos=0 WHERE id=$1', [l.car_id, l.bidder]); // clear race flags on transfer (buyer consent)
            await logCarCollect(client, l.bidder, l.car_id); // THE COLLECTION
            await client.query("UPDATE market_listings SET status='sold', bid=NULL, bidder=NULL WHERE id=$1", [l.id]);
            await notify(client, l.seller_character, 'market_sold', { listing: l.id, kind: 'car', net: bid - Math.ceil(bid * MARKET.TAKE_BPS / 10000) });
            await notify(client, l.bidder, 'market_won', { listing: l.id, carId: l.car_id, bid });
            settled++;
          } else {
            // a party or the iron died since — refund a living winner, void the listing
            if (winner) {
              await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [l.bidder, Number(l.bid)]);
              await ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
            } else if (Number(l.bid) > 0) {
              await ledger(client, { currency: 'cash', amount: -Number(l.bid), reason: 'market:death' });
            }
            if (car) await client.query('UPDATE cars SET listed=false WHERE id=$1', [l.car_id]);
            await client.query("UPDATE market_listings SET status='cancelled', bid=NULL, bidder=NULL WHERE id=$1", [l.id]);
            lapsed++;
          }
        } else {
          // no bid (or goods): flip to 'expired' — the seller reclaims via cancel (goods are
          // space-gated there; cars could auto-unlist but one pull-based path keeps it simple)
          await client.query("UPDATE market_listings SET status='expired' WHERE id=$1", [l.id]);
          lapsed++;
        }
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); console.error('market sweep: listing failed', d.id, e?.code || e); }
    }
    return { settled, lapsed };
  } finally { client.release(); }
}

// runEstate hooks (called with the estate's client, chars already locked):
// the dead man's LISTINGS die — standing bids refunded (killer-as-bidder threads in-memory via
// killerCh, the refundPot discipline); goods scatter, cars fall with the fleet wipe anyway.
export async function voidListingsAtDeath(client, victimId, killerCh, lootRate = 0, estateScope = null) {
  await assertEstateResolutionScope(client, victimId, estateScope);
  await closeDepotsAtDeath(client, victimId, ledger);
  await client.query('SELECT id FROM market_listings WHERE seller_character=$1 ORDER BY id FOR UPDATE', [victimId]);
  await closeDeliveriesAtDeath(client, victimId, estateScope);
  let selfRefund = 0, looted = 0;
  const rows = (await client.query(
    "SELECT * FROM market_listings WHERE seller_character=$1 AND status IN ('live','expired') AND id NOT IN (SELECT order_id FROM buyer_cooperative_orders) FOR UPDATE", [victimId])).rows;
  for (const l of rows) {
    if (l.kind === 'order') {
      await assertCommercialDisputeAccess(client, { orderId: l.id, action: 'estate' }, { victimId, scope: estateScope });
      // the dead poster's un-filled escrow leaves the market. On a PLAYER fire-kill (lootRate > 0)
      // the killer takes CASH_LOOT_RATE of it — liquid parked in a WTB is lootable like pocket
      // cash (audit #1: else it was a loot-proof vault). The rest BURNS (the dead-funder
      // precedent); undelivered warehouse goods scatter with the row. NPC/mod kills don't loot.
      const remaining = l.status === 'live' ? Number(l.qty) * Number(l.price) : 0;
      if (remaining > 0) {
        const loot = killerCh && lootRate > 0 ? Math.floor(remaining * lootRate) : 0;
        if (loot > 0) {
          killerCh.cash = Number(killerCh.cash) + loot; // the killer is the in-memory actor — never SQL (persist clobber)
          looted += loot;
          await ledger(client, { characterId: killerCh.id, currency: 'cash', amount: loot, reason: 'whack:loot', counterparty: victimId });
          await ledger(client, { currency: 'cash', amount: -loot, reason: 'market:loot', counterparty: victimId }); // escrow-side outflow
        }
        const burn = remaining - loot;
        if (burn > 0) await ledger(client, { currency: 'cash', amount: -burn, reason: 'market:death', counterparty: victimId });
      }
    } else if (l.bidder && Number(l.bid) > 0) {
      if (killerCh && l.bidder === killerCh.id) selfRefund += Number(l.bid);
      else await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [l.bidder, Number(l.bid)]);
      await ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
      await notify(client, l.bidder, 'market_outbid', { listing: l.id, voided: true });
    }
  }
  await client.query("DELETE FROM market_listings WHERE seller_character=$1 AND id NOT IN (SELECT order_id FROM buyer_cooperative_orders)", [victimId]);
  for (const listing of rows) await retireMobileShopSource(client, listing.id, 'estate_scattered', estateScope);
  return { selfRefund, looted };
}
// the dead man's standing BIDS burn (the dead-funder precedent) — the auctions reopen.
export async function burnBidsAtDeath(client, victimId) {
  const rows = (await client.query(
    "SELECT id, bid FROM market_listings WHERE bidder=$1 AND status='live' FOR UPDATE", [victimId])).rows;
  for (const l of rows) {
    if (Number(l.bid) > 0) await ledger(client, { currency: 'cash', amount: -Number(l.bid), reason: 'market:death' });
    await client.query('UPDATE market_listings SET bid=NULL, bidder=NULL WHERE id=$1', [l.id]);
  }
  return { burned: rows.length };
}
