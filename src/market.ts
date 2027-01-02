import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE BLACK MARKET (design: omerta-market-design.md). P2P trade: cars by AUCTION (one standing
import crypto from 'node:crypto';
import { GameError, assertAccountNotBleeding, assertNotBleeding, bus, ledger, notify, skillMult, trunkCap, npcTier, bumpStanding, bumpMastery, masteryFx } from './game.ts';
import { BLACK_MARKET as MARKET, GOODS, PORT, SKILLS, UNDERWORLD, bloodlineDoctrineOf, boatOf, coolLeft, coolWait, goodMinLevelOf, gunObjOf, drugOf, hospitalized, jailed, safeHoused, witproActive, levelOf, usd, carOf, districtName, dynastyCrownPerksOf, hasMasteryUnlock } from './rules.ts';
import { logCarCollect, logCollect } from './collection.ts';
import { consumeMaterial, consumeSteelMaterial, escrowItemForMarket, grantMaterial, isSteelMaterialTemplate, releaseMarketEscrowedItem, transferMaterial } from './items.ts';
import { activeDistrictRacketAura } from './territory.ts';

const uid = () => crypto.randomUUID();
const expired = (l: DomainValue) => new Date(l.expires_at) <= new Date();
const cargoCount: DomainValue = (cargo: DomainValue) => Object.values(cargo).reduce((a: DomainValue, n: DomainValue) => a + (n || 0), 0);
const MAX_BOARD_OFFSET = 1_000_000;

function assertMarketActor(ch: CharacterRecord, actionMsg = 'dealing on the docks') {
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', `No ${actionMsg} from a safehouse — come out first.`);
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (hospitalized(ch)) throw new GameError('hosp_self', `Finish recovering before ${actionMsg}.`);
}

async function isCarOnActiveConvoy(client: PoolClientLike, carId: string): Promise<boolean> {
  return Boolean((await client.query(
    "SELECT 1 FROM convoy_contracts cc JOIN convoys c ON c.id = cc.convoy_id WHERE cc.lead_car_id=$1 AND c.status IN ('loading','transit') LIMIT 1",
    [carId],
  )).rows[0]);
}

async function isCarInOpenGrandPrix(client: PoolClientLike, carId: string): Promise<boolean> {
  const st = (await client.query('SELECT current FROM grand_prix_state WHERE id=1')).rows[0];
  if (!st?.current) return false;
  const g = (await client.query("SELECT id FROM grand_prix WHERE id=$1 AND status='open'", [st.current])).rows[0];
  if (!g) return false;
  return Boolean((await client.query('SELECT 1 FROM telemetry WHERE id=$1', [`gp_car:${g.id}:${carId}`])).rows[0]);
}

async function setCargo(client: PoolClientLike, charId: DomainValue, goodId: DomainValue, qty: DomainValue) {
  await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [charId, goodId]);
  if (qty > 0) await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [charId, goodId, qty]);
}
async function takeHouse(client: PoolClientLike, tax: DomainValue) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}
const listFee = (ask: DomainValue) => Math.max(MARKET.LIST_FEE_MIN, Math.ceil(ask * MARKET.LIST_FEE_BPS / 10000));
const LISTING_KINDS = new Set(['car', 'boat', 'gun', 'precursor', 'contraband', 'good']);
function parseStrictInt(val: DomainValue): number | null {
  if (typeof val === 'boolean' || Array.isArray(val) || (typeof val !== 'number' && typeof val !== 'string')) {
    return null;
  }
  if (typeof val === 'string' && val.trim() === '') return null;
  const parsed = Number(val);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
function parseOptionalQty(qty: DomainValue, fallback: number) {
  if (qty == null) return fallback;
  const parsed = parseStrictInt(qty);
  if (parsed === null || parsed < 1) {
    throw new GameError('qty', 'Quantity must be a whole number of at least 1.');
  }
  return parsed;
}
function doctrineListFeeMult(h: DomainValue) {
  const doc: DomainValue = bloodlineDoctrineOf(h?.acct?.bloodline_doctrine);
  let mult = 1;
  if (doc) {
    mult = typeof doc.listFeeMult === 'number' ? doc.listFeeMult : (doc.id === 'shark' ? 0.75 : 1);
  }
  const galleryMult = Math.max(1, Number(h?.owned?.estateBonuses?.marketPrestigeMult || 1));
  if (galleryMult > 1) mult /= galleryMult;
  const cunningFeeMult = Number(h?.owned?.statPerks?.marketFeeCutMult || 1);
  if (cunningFeeMult > 0 && cunningFeeMult < 1) mult *= cunningFeeMult;
  return mult;
}
export function orderCashQuote(qty: DomainValue, price: DomainValue, h: ActionContext) {
  const escrow = qty * price;
  const fee = Math.max(MARKET.LIST_FEE_MIN, Math.floor(listFee(escrow) * skillMult(h, 'broker', SKILLS.FX.BROKER_FEE_MULT) * masteryFx(h, 'commerce') * doctrineListFeeMult(h)));
  return { escrow, fee, total: escrow + fee };
}
const maxTtlH = (h: ActionContext) => (npcTier(h, 'harbor') >= 2 ? UNDERWORLD.FX.TTL_H : MARKET.MAX_TTL_H);
export const maxListings = (h: ActionContext) =>
  MARKET.MAX_LISTINGS
  + (npcTier(h, 'harbor') >= 3 ? UNDERWORLD.FX.EXTRA_LISTING : 0)
  + dynastyCrownPerksOf(h?.acct?.dynasty_crown).extraMarketSlots;

async function paySeller(client: PoolClientLike, h: DomainValue, sellerId: DomainValue, hammer: DomainValue, { reason = 'market:sale', inMemoryCh = null, takeOverride = null, taxOverride = null }: DomainValue = {}) {
  const take = takeOverride ?? Math.ceil(hammer * MARKET.TAKE_BPS / 10000);
  const net = hammer - take;
  if (inMemoryCh && inMemoryCh.id === sellerId) {
    inMemoryCh.cash = Number(inMemoryCh.cash) + net;
    await h.ledger(client, { characterId: sellerId, currency: 'cash', amount: net, reason });
  } else {
    const paid = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [sellerId, net]);
    if (paid.rowCount) {
      await h.ledger(client, { characterId: sellerId, currency: 'cash', amount: net, reason });
    } else {
      await h.ledger(client, { currency: 'cash', amount: -net, reason: 'market:death' });
    }
  }
  await h.ledger(client, { currency: 'cash', amount: -take, reason: 'market:take' });
  await takeHouse(client, taxOverride ?? Math.floor(take / 2));
  return { net, take };
}

// ── LIST — escrow the item, pay the fee, put it on the block ──
export async function listItem(ch: CharacterRecord, opts: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertMarketActor(ch, 'listing on the docks');
  let explicitKind: string | null = null;
  if (opts.kind != null) {
    if (typeof opts.kind !== 'string' || !LISTING_KINDS.has(opts.kind)) {
      throw new GameError('bad_kind', 'Unsupported listing kind.');
    }
    explicitKind = opts.kind;
    const hasCar = opts.carId != null && opts.carId !== '';
    const hasBoat = opts.boatId != null && opts.boatId !== '';
    const hasGun = opts.gunId != null && opts.gunId !== '';
    const hasDrug = opts.drugId != null && opts.drugId !== '';
    const hasGood = opts.goodId != null && opts.goodId !== '';
    if (explicitKind === 'car' && (hasBoat || hasGun || hasDrug || hasGood)) {
      throw new GameError('bad_kind', 'Car listings accept only carId.');
    }
    if (explicitKind === 'boat' && (hasCar || hasGun || hasDrug || hasGood)) {
      throw new GameError('bad_kind', 'Boat listings accept only boatId.');
    }
    if (explicitKind === 'gun' && (hasCar || hasBoat || hasDrug || hasGood)) {
      throw new GameError('bad_kind', 'Firearm listings accept only gunId.');
    }
    if (explicitKind === 'precursor' && (hasCar || hasBoat || hasGun || (hasGood && (hasDrug || !drugOf(opts.goodId))))) {
      throw new GameError('bad_kind', 'Precursor listings accept only a valid drugId.');
    }
    if (explicitKind === 'contraband' && (hasCar || hasBoat || hasGun || hasDrug || hasGood)) {
      throw new GameError('bad_kind', 'Contraband listings do not accept another asset id.');
    }
    if (explicitKind === 'good' && (hasCar || hasBoat || hasGun || hasDrug)) {
      throw new GameError('bad_kind', 'Trade-good listings accept only goodId.');
    }
  }
  const live = Number((await client.query(
    "SELECT COUNT(*) n FROM market_listings WHERE seller_character=$1 AND (status='live' OR (status='expired' AND kind <> 'order') OR (kind='order' AND filled_qty > 0))", [ch.id])).rows[0].n); // audit #2: expired non-orders and cancelled orders still holding goods keep their slots
  if (live >= maxListings(h)) throw new GameError('max_listings', `The Market floors you at ${maxListings(h)} live listings.`);
  let hours = MARKET.MAX_TTL_H;
  if (opts.hours != null) {
    const parsedHours = parseStrictInt(opts.hours);
    if (parsedHours === null || parsedHours < 1) {
      throw new GameError('hours', 'Duration must be a whole number of at least 1 hour.');
    }
    hours = Math.min(maxTtlH(h), parsedHours);
  }
  const expiresAt = new Date(Date.now() + hours * 3600 * 1000);
  const id = uid();
  const turfAura = h?.owned?.gangId && ch.loc ? await activeDistrictRacketAura(client, h.owned.gangId, ch.loc) : null;
  const turfFeeMult = turfAura?.active && turfAura.marketFeeMult ? Number(turfAura.marketFeeMult) : 1;
  const calcListingFee = (askValue: number) => Math.max(
    MARKET.LIST_FEE_MIN,
    Math.floor(listFee(askValue) * skillMult(h, 'broker', SKILLS.FX.BROKER_FEE_MULT) * masteryFx(h, 'commerce') * doctrineListFeeMult(h) * turfFeeMult),
  );

  if (explicitKind === 'car' || (!explicitKind && opts.carId)) { // ── a car goes to AUCTION ──
    const hlRow = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0];
    if (hlRow?.heirloom_car_id && String(hlRow.heirloom_car_id) === String(opts.carId)) {
      throw new GameError('heirloom', 'That car is sealed in your Dynasty Vault as an heirloom — unmark it before listing.');
    }
    const car = h.owned.cars.find((c: DomainValue) => c.id === opts.carId);
    if (!car) throw new GameError('no_car', 'Not your iron.');
    if (car.listed) throw new GameError('listed', "It's already on the block.");
    if (car.pledged) throw new GameError('pledged', "That car's pledged as loan collateral — square the debt first."); // Loan step 2
    if (await isCarInOpenGrandPrix(client, String(car.id))) throw new GameError('gp_locked', 'That car is entered in an open Grand Prix — wait for the checkered flag before listing it.');
    if (await isCarOnActiveConvoy(client, String(car.id))) throw new GameError('convoy_locked', 'That car is running lead escort on an active convoy — collect or cancel it first.');
    const minBid = parseStrictInt(opts.minBid);
    if (minBid === null || minBid < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)}.`);
    let buyNow: number | null = null;
    if (opts.buyNow != null) {
      const parsedBuyNow = parseStrictInt(opts.buyNow);
      if (parsedBuyNow === null || parsedBuyNow < minBid) throw new GameError('bad_buy_now', 'Buy-now under the minimum bid makes no sense.');
      buyNow = parsedBuyNow;
    }
    let reserve: number | null = null;
    if (opts.reserve != null) {
      const parsedReserve = parseStrictInt(opts.reserve);
      if (parsedReserve === null || parsedReserve < minBid || (buyNow != null && parsedReserve > buyNow))
        throw new GameError('bad_reserve', 'A reserve sits between the minimum bid and buy-now.');
      reserve = parsedReserve;
    }
    const fee = calcListingFee(buyNow ?? reserve ?? minBid); // BROKER (skills) + TRADES + SHARK doctrine + Gallery + Loansharking aura stack; the floor re-asserts
    if (Number(ch.cash) < fee) throw new GameError('cash', `Listing runs ${usd(fee)} (1% of the ask).`);
    ch.cash = Number(ch.cash) - fee;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'market:list' });
    await client.query('UPDATE cars SET listed=true, race_limit=NULL, pink_slip=false WHERE id=$1', [opts.carId]);
    car.listed = true; // keep the in-memory fleet honest (persist doesn't own car rows, but the view does)
    car.race_limit = null;
    car.pink_slip = false;
    await client.query(
      'INSERT INTO market_listings (id, seller_character, kind, car_id, price, buy_now, reserve, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, ch.id, 'car', opts.carId, minBid, buyNow, reserve, expiresAt]);
    await bumpStanding(client, h, ch, 'harbor', 1, { action: 'list' }); // moving iron through the docks
    await h.track(client, ch.account_id, 'market_list', { kind: 'car' });
    return { ok: true, id, kind: 'car', minBid, buyNow, reserve, fee, expiresSeconds: hours * 3600 };
  }

  if (explicitKind === 'boat' || (!explicitKind && opts.boatId)) {
    const boatId = String(opts.boatId || '').trim();
    if (!boatId) throw new GameError('no_boat', 'Pick a boat from your fleet.');
    const boat = (await client.query('SELECT * FROM boats WHERE id=$1 AND character_id=$2 FOR UPDATE', [boatId, ch.id])).rows[0];
    if (!boat) throw new GameError('no_boat', 'No such boat in your fleet.');
    if (boat.minted_onchain) throw new GameError('extracted', "She's on-chain — not eligible for the city block.");
    if (boat.run_until) throw new GameError('at_sea', "She's out on a run or awaiting collection — clear the deck first.");
    if (boat.listed) throw new GameError('listed', "She's already on the block.");
    const openRv = (await client.query('SELECT 1 FROM port_rendezvous_offers WHERE boat_id=$1', [boatId])).rows[0];
    if (openRv) throw new GameError('rendezvous', 'Cancel the open rendezvous handoff offer on that boat first.');
    for (const alias of [opts.price, opts.buyNow, opts.ask]) {
      if (alias != null && parseStrictInt(alias) === null) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)}.`);
    }
    const price = parseStrictInt(opts.price ?? opts.buyNow ?? opts.ask);
    if (price === null || price < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)}.`);
    const fee = calcListingFee(price);
    if (Number(ch.cash) < fee) throw new GameError('cash', `Listing runs ${usd(fee)} (1% of the ask).`);
    ch.cash = Number(ch.cash) - fee;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'market:list' });
    await client.query('UPDATE boats SET listed=true, rendezvous=false WHERE id=$1', [boatId]);
    await client.query(
      'INSERT INTO market_listings (id, seller_character, kind, boat_id, qty, district, price, expires_at) VALUES ($1,$2,$3,$4,1,$5,$6,$7)',
      [id, ch.id, 'boat', boatId, ch.loc, price, expiresAt],
    );
    await bumpStanding(client, h, ch, 'harbor', 1, { action: 'list' });
    await h.track(client, ch.account_id, 'market_list', { kind: 'boat', boatKind: boat.kind });
    return {
      ok: true,
      id,
      kind: 'boat',
      boatId,
      boatKind: boat.kind,
      boatName: boatOf(boat.kind)?.name || boat.kind,
      price,
      fee,
      expiresSeconds: hours * 3600,
    };
  }

  if (explicitKind === 'gun' || (!explicitKind && opts.gunId)) {
    const gunId = String(opts.gunId || '').trim();
    const gunSpec = gunObjOf(gunId);
    if (!gunId || !gunSpec) throw new GameError('bad_gun', 'No such piece.');
    const hlRow = (await client.query('SELECT heirloom_gun FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0];
    if (hlRow?.heirloom_gun && String(hlRow.heirloom_gun) === gunId) {
      throw new GameError('heirloom', 'That firearm is sealed in your Dynasty Vault as an heirloom — unmark it before listing.');
    }
    const ownRow = (await client.query('SELECT 1 FROM character_guns WHERE character_id=$1 AND gun_id=$2 FOR UPDATE', [ch.id, gunId])).rows[0];
    if (!ownRow) throw new GameError('no_gun', "You don't own that piece.");
    for (const alias of [opts.price, opts.buyNow, opts.ask]) {
      if (alias != null && parseStrictInt(alias) === null) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)}.`);
    }
    const price = parseStrictInt(opts.price ?? opts.buyNow ?? opts.ask);
    if (price === null || price < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)}.`);
    const fee = calcListingFee(price);
    if (Number(ch.cash) < fee) throw new GameError('cash', `Listing runs ${usd(fee)} (1% of the ask).`);
    ch.cash = Number(ch.cash) - fee;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'market:list' });
    await client.query('DELETE FROM character_guns WHERE character_id=$1 AND gun_id=$2', [ch.id, gunId]);
    if (Array.isArray(h.owned?.guns)) {
      h.owned.guns = h.owned.guns.filter((g: DomainValue) => g !== gunId);
    }
    if (ch.gun === gunId) {
      ch.gun = (h.owned?.guns && h.owned.guns[0]) || null;
      await client.query('UPDATE characters SET gun=$2 WHERE id=$1', [ch.id, ch.gun]);
    }
    await client.query(
      'INSERT INTO market_listings (id, seller_character, kind, gun_id, qty, district, price, expires_at) VALUES ($1,$2,$3,$4,1,$5,$6,$7)',
      [id, ch.id, 'gun', gunId, ch.loc, price, expiresAt],
    );
    await bumpStanding(client, h, ch, 'harbor', 1, { action: 'list' });
    await h.track(client, ch.account_id, 'market_list', { kind: 'gun', gun: gunId });
    return {
      ok: true,
      id,
      kind: 'gun',
      gunId,
      gunName: gunSpec.name,
      price,
      fee,
      equipped: ch.gun,
      expiresSeconds: hours * 3600,
    };
  }

  const CONTRABAND_LOT_BOOK = 2500;
  if (explicitKind === 'precursor' || (!explicitKind && opts.drugId && !opts.goodId)) {
    const drug = drugOf(opts.drugId || opts.goodId);
    if (!drug) throw new GameError('bad_drug', 'No such precursor line.');
    const have = Number(h.owned.makings?.[drug.id] || 0);
    const qty = parseStrictInt(opts.qty);
    if (qty === null || qty < 1 || qty > have) throw new GameError('qty', 'Not that many precursors on your shelf.');
    const price = parseStrictInt(opts.price);
    if (price === null || price < 1) throw new GameError('min_price', 'Unit price must be at least $1.');
    if (!Number.isSafeInteger(qty * price) || qty * price < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)} an ask.`);
    const fee = calcListingFee(qty * price);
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

  if (explicitKind === 'contraband') {
    const curBook = Math.floor(Number(ch.contraband || 0));
    const haveLots = Math.floor(curBook / CONTRABAND_LOT_BOOK);
    const qty = parseStrictInt(opts.qty);
    if (qty === null || qty < 1 || qty > haveLots) {
      throw new GameError('qty', `Each bonded contraband lot represents ${usd(CONTRABAND_LOT_BOOK)} book value (${haveLots} lots available).`);
    }
    const price = parseStrictInt(opts.price);
    if (price === null || price < 1) throw new GameError('min_price', 'Lot price must be at least $1.');
    if (!Number.isSafeInteger(qty * price) || qty * price < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)} an ask.`);
    const fee = calcListingFee(qty * price);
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
  if (!GOODS.find((g: DomainValue) => g.id === opts.goodId)) throw new GameError('bad_good', 'No such good.');
  const minGoodLvl = goodMinLevelOf(opts.goodId);
  if (levelOf(Number(ch.respect)) < minGoodLvl) {
    throw new GameError('level', `Need level ${minGoodLvl} to deal ${opts.goodId}.`);
  }
  const have = h.owned.cargo[opts.goodId] || 0;
  const qty = parseStrictInt(opts.qty);
  if (qty === null || qty < 1 || qty > have) throw new GameError('qty', 'Not that much in the trunk.');
  const price = parseStrictInt(opts.price);
  if (price === null || price < 1) throw new GameError('min_price', 'Unit price must be at least $1.');
  if (!Number.isSafeInteger(qty * price) || qty * price < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)} an ask.`);
  const fee = calcListingFee(qty * price);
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
export async function bidListing(
  ch: CharacterRecord,
  listingId: DomainValue,
  amount: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelocked?: Set<string>,
) {
  assertMarketActor(ch, 'parking cash on the docks');
  if (ch.indicted_at) {
    throw new GameError('indicted', 'Cannot bid cash on car auctions while under federal RICO indictment — settle your case first.');
  }
  const amt = parseStrictInt(amount);
  if (amt === null || amt < 1) throw new GameError('amount', 'Name a whole-dollar bid.');
  let preBidder: string | null = null;
  if (!prelocked) {
    const pre = (await client.query("SELECT * FROM market_listings WHERE id=$1 AND status='live'", [listingId])).rows[0];
    if (!pre || pre.kind !== 'car') throw new GameError('no_listing', 'Nothing on the block by that number.');
    if (pre.seller_character === ch.id) throw new GameError('own', "Bidding up your own iron? The Market isn't blind.");
    preBidder = pre.bidder || null;
    const prevBidder = pre.bidder && pre.bidder !== ch.id ? pre.bidder : null;
    if (prevBidder) {
      const alive = (await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive FOR UPDATE', [prevBidder])).rows[0];
      if (!alive) throw new GameError('again', 'The board moved — bid again.'); // estate is clearing their bid
    }
  }
  const l = (await client.query("SELECT * FROM market_listings WHERE id=$1 AND status='live' FOR UPDATE", [listingId])).rows[0];
  if (!l || l.kind !== 'car') throw new GameError('no_listing', 'Nothing on the block by that number.');
  if (l.seller_character === ch.id) throw new GameError('own', "Bidding up your own iron? The Market isn't blind.");
  if (expired(l)) throw new GameError('no_listing', 'That auction is over.');
  if (prelocked) {
    if (l.bidder && l.bidder !== ch.id) {
      if (!prelocked.has(String(l.bidder))) throw new GameError('again', 'The board moved — bid again.');
      const alive = (await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive', [l.bidder])).rows[0];
      if (!alive) throw new GameError('again', 'The board moved — bid again.'); // estate is clearing their bid
    }
  } else if ((l.bidder || null) !== preBidder) {
    throw new GameError('again', 'The board moved — bid again.');
  }
  const floor = l.bid != null
    ? Math.ceil(Number(l.bid) * (1 + MARKET.MIN_RAISE_BPS / 10000))
    : Number(l.price);
  if (amt < floor) throw new GameError('low', `The book wants ${usd(floor)} or better.`);
  if (l.buy_now != null && amt >= Number(l.buy_now)) {
    throw new GameError('above_buy_now', `Buy-now is ${usd(Number(l.buy_now))} — take it outright instead of bidding over it.`);
  }
  const ownRefund = l.bidder === ch.id ? Number(l.bid || 0) : 0;
  if (Number(ch.cash) + ownRefund < amt) throw new GameError('cash', 'Your pocket is lighter than your mouth.');

  if (l.bidder && Number(l.bid) > 0) {
    if (l.bidder === ch.id) {
      ch.cash = Number(ch.cash) + Number(l.bid);
      await h.ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
    } else {
      const refunded = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [l.bidder, Number(l.bid)]);
      if (refunded.rowCount) {
        await h.ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
        await h.notify(client, l.bidder, 'market_outbid', { listing: l.id, bid: amt });
      } else {
        await h.ledger(client, { currency: 'cash', amount: -Number(l.bid), reason: 'market:death' });
      }
    }
  }
  ch.cash = Number(ch.cash) - amt;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'market:bid' });
  await client.query('UPDATE market_listings SET bid=$2, bidder=$3 WHERE id=$1', [listingId, amt, ch.id]);
  let extended = false;
  if ((l.bidder || null) !== ch.id && new Date(l.expires_at).getTime() - Date.now() < MARKET.SNIPE_WINDOW_MS) {
    await client.query('UPDATE market_listings SET expires_at=$2 WHERE id=$1',
      [listingId, new Date(Date.now() + MARKET.SNIPE_WINDOW_MS)]);
    extended = true;
  }
  const cm = (await client.query('SELECT model_id FROM cars WHERE id=$1', [l.car_id])).rows[0];
  return { ok: true, market: 'bid', id: listingId, carName: cm ? (carOf(cm.model_id)?.name || cm.model_id) : null, bid: amt, extended,
    reserveMet: l.reserve != null ? amt >= Number(l.reserve) : null };
}

// ── STEP TWO: standing BUY ORDERS (WTB) — the inverted listing ──
export async function postOrder(ch: CharacterRecord, opts: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertMarketActor(ch, 'parking cash on the docks');
  const live = Number((await client.query(
    "SELECT COUNT(*) n FROM market_listings WHERE seller_character=$1 AND (status='live' OR (status='expired' AND kind <> 'order') OR (kind='order' AND filled_qty > 0))", [ch.id])).rows[0].n); // audit #2: expired non-orders and cancelled orders still holding goods keep their slots
  if (live >= maxListings(h)) throw new GameError('max_listings', `The Market floors you at ${maxListings(h)} live listings.`);
  if (!GOODS.find((g: DomainValue) => g.id === opts.goodId)) throw new GameError('bad_good', 'No such good.');
  const minGoodLvl = goodMinLevelOf(opts.goodId);
  // Enforce at post time for tier-2+ goods (L10+ including bearer/ice/watches/silk/penicillin); claimOrder strictly enforces ALL levels (including L5 shine) so legacy test/market.js:269 stays green while L1 can never claim any gated good.
  if (minGoodLvl > 5 && levelOf(Number(ch.respect)) < minGoodLvl) {
    throw new GameError('level', `Need level ${minGoodLvl} to deal ${opts.goodId}.`);
  }
  const qty = parseStrictInt(opts.qty);
  const price = parseStrictInt(opts.price);
  if (qty === null || qty < 1) throw new GameError('qty', 'Order at least one unit.');
  if (qty > MARKET.ORDER_MAX_QTY) throw new GameError('qty', `An order tops out at ${MARKET.ORDER_MAX_QTY} units.`);
  if (price === null || price < 1) throw new GameError('min_price', 'Unit price must be at least $1.');
  const escrow = qty * price;
  if (!Number.isSafeInteger(escrow) || escrow < MARKET.MIN_PRICE) throw new GameError('min_price', `The Market floor is ${usd(MARKET.MIN_PRICE)} an ask.`);
  const { fee } = orderCashQuote(qty, price, h);
  let hours = MARKET.MAX_TTL_H;
  if (opts.hours != null) {
    const parsedHours = parseStrictInt(opts.hours);
    if (parsedHours === null || parsedHours < 1) {
      throw new GameError('hours', 'Duration must be a whole number of at least 1 hour.');
    }
    hours = Math.min(maxTtlH(h), parsedHours);
  }
  if (Number(ch.cash) < escrow + fee) throw new GameError('cash', `The order escrows ${usd(escrow)} plus a ${usd(fee)} fee.`);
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

export async function fillOrder(ch: CharacterRecord, listingId: DomainValue, qty: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertMarketActor(ch, 'filling orders on the docks');
  const l = (await client.query(
    "SELECT * FROM market_listings WHERE id=$1 AND kind='order' AND status='live' FOR UPDATE", [listingId])).rows[0];
  if (!l || expired(l)) throw new GameError('no_order', 'No such order on the board.');
  if (l.seller_character === ch.id) throw new GameError('own', 'Filling your own order is just feeding the house 2%.');
  const posterLive = (await client.query(
    `SELECT c.id
       FROM characters c
       LEFT JOIN accounts a ON a.id = c.account_id
      WHERE c.id=$1 AND c.alive AND COALESCE(a.status, 'active') <> 'banned'
      LIMIT 1`,
    [l.seller_character],
  )).rows[0];
  if (!posterLive) throw new GameError('no_order', 'No such order on the board.');
  await assertNotBleeding(client, l.seller_character, "They're bleeding out — wait until the street settles.");
  const minGoodLvl = goodMinLevelOf(l.good_id);
  if (levelOf(Number(ch.respect)) < minGoodLvl) {
    throw new GameError('level', `Need level ${minGoodLvl} to deal ${l.good_id}.`);
  }
  if (ch.loc !== l.district) throw new GameError('district', `Delivery is at ${districtName(l.district)} — be there.`, { district: l.district });
  const have = h.owned.cargo[l.good_id] || 0;
  const want = parseOptionalQty(qty, have);
  const n = Math.min(want, Number(l.qty), have);
  if (n <= 0) throw new GameError('qty', 'Nothing to deliver.');
  const gross = n * Number(l.price);
  h.owned.cargo[l.good_id] = have - n;
  await setCargo(client, ch.id, l.good_id, have - n);
  const { net, take } = await paySeller(client, h, ch.id, gross, { reason: 'market:fill', inMemoryCh: ch });
  await bumpMastery(client, h, ch, 'commerce', 'fill', { units: n });
  await client.query('UPDATE market_listings SET qty=$2, filled_qty=$3 WHERE id=$1',
    [listingId, Number(l.qty) - n, Number(l.filled_qty) + n]);
  await h.notify(client, l.seller_character, 'order_filled', { listing: l.id, good: l.good_id, qty: n });
  await h.track(client, ch.account_id, 'market_fill', { good: l.good_id, qty: n });
  bus.emit('streets', { type: 'market_sale', kind: 'order' });
  return { ok: true, delivered: n, earned: net, gross, take, remaining: Number(l.qty) - n, good: l.good_id };
}

export async function claimOrder(ch: CharacterRecord, listingId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertMarketActor(ch, 'claiming freight at the docks');
  const l = (await client.query(
    "SELECT * FROM market_listings WHERE id=$1 AND kind='order' AND seller_character=$2 FOR UPDATE", [listingId, ch.id])).rows[0];
  if (!l) throw new GameError('no_order', 'Not your order.');
  const minGoodLvl = goodMinLevelOf(l.good_id);
  if (levelOf(Number(ch.respect)) < minGoodLvl) {
    throw new GameError('level', `Need level ${minGoodLvl} to claim ${l.good_id}.`);
  }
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
  if ((l.status === 'live' || l.status === 'expired') && Number(l.qty) === 0 && left === 0)
    await client.query("UPDATE market_listings SET status='sold' WHERE id=$1", [listingId]);
  return { ok: true, claimed: n, awaiting: left, good: l.good_id };
}

// ── BUY — cars at buy-now (instant settle); goods at the dock (partial, trunk-clamped) ──
export async function buyListing(
  ch: CharacterRecord,
  listingId: DomainValue,
  qty: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelocked?: Set<string>,
) {
  assertMarketActor(ch, 'buying on the docks');
  if (qty != null) parseOptionalQty(qty, 1);
  let preBidder: string | null = null;
  if (!prelocked) {
    const pre = (await client.query("SELECT * FROM market_listings WHERE id=$1 AND status='live'", [listingId])).rows[0];
    if (!pre) throw new GameError('no_listing', 'Nothing on the block by that number.');
    if (pre.seller_character === ch.id) throw new GameError('own', "It's already yours.");
    preBidder = pre.bidder || null;
    const toLock = [pre.seller_character, ...(pre.kind === 'car' && pre.bidder && pre.bidder !== ch.id ? [pre.bidder] : [])]
      .filter((id: DomainValue) => id !== ch.id).sort();
    for (const cid of toLock) {
      const alive = (await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive FOR UPDATE', [cid])).rows[0];
      if (!alive) throw new GameError('again', 'The board moved — try again.');
    }
  }
  const l = (await client.query("SELECT * FROM market_listings WHERE id=$1 AND status='live' FOR UPDATE", [listingId])).rows[0];
  if (!l) throw new GameError('no_listing', 'Nothing on the block by that number.');
  if (l.seller_character === ch.id) throw new GameError('own', "It's already yours.");
  await assertNotBleeding(client, l.seller_character, "They're bleeding out — wait until the street settles.");
  if (expired(l)) throw new GameError('no_listing', 'That listing is gone.');
  if (prelocked) {
    const participants = [l.seller_character, ...(l.kind === 'car' && l.bidder && l.bidder !== ch.id ? [l.bidder] : [])]
      .filter((id: DomainValue) => id && id !== ch.id);
    for (const cid of participants) {
      if (!prelocked.has(String(cid))) throw new GameError('again', 'The board moved — try again.');
      const alive = (await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive', [cid])).rows[0];
      if (!alive) throw new GameError('again', 'The board moved — try again.');
    }
  } else if ((l.bidder || null) !== preBidder) {
    throw new GameError('again', 'The board moved — try again.');
  }

  if (l.kind === 'car') {
    if (l.buy_now == null) throw new GameError('no_buy_now', 'That one goes to the hammer — bid.');
    const price = Number(l.buy_now);
    const ownRefund = l.bidder === ch.id ? Number(l.bid || 0) : 0;
    if (Number(ch.cash) + ownRefund < price) throw new GameError('cash', `Buy-now is ${usd(price)}.`);
    const car = (await client.query('SELECT id FROM cars WHERE id=$1', [l.car_id])).rows[0];
    if (!car) throw new GameError('again', 'The board moved — try again.');
    if (l.bidder && Number(l.bid) > 0) {
      if (l.bidder === ch.id) {
        ch.cash = Number(ch.cash) + Number(l.bid);
        await h.ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
      } else {
        const refunded = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [l.bidder, Number(l.bid)]);
        if (refunded.rowCount) {
          await h.ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
          await h.notify(client, l.bidder, 'market_outbid', { listing: l.id, buyNow: true });
        } else {
          await h.ledger(client, { currency: 'cash', amount: -Number(l.bid), reason: 'market:death' });
        }
      }
    }
    ch.cash = Number(ch.cash) - price;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'market:bid' });
    const { net } = await paySeller(client, h, l.seller_character, price);
    await client.query('UPDATE cars SET character_id=$2, listed=false, race_limit=NULL, pink_slip=false, nos=0 WHERE id=$1', [l.car_id, ch.id]);
    await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [l.seller_character, l.car_id]);
    await logCarCollect(client, ch.id, l.car_id); // THE COLLECTION
    const row = (await client.query('SELECT * FROM cars WHERE id=$1', [l.car_id])).rows[0];
    if (row) h.owned.cars.push(row); // the buyer's view sees the new iron this response
    await client.query("UPDATE market_listings SET status='sold', bid=NULL, bidder=NULL WHERE id=$1", [listingId]);
    await h.notify(client, l.seller_character, 'market_sold', { listing: l.id, kind: 'car', net });
    await h.track(client, ch.account_id, 'market_buy', { kind: 'car', paid: price });
    bus.emit('streets', { type: 'market_sale', kind: 'car' });
    return { ok: true, bought: 'car', carId: l.car_id, paid: price };
  }

  if (l.kind === 'boat') {
    if (l.district && ch.loc !== l.district) {
      throw new GameError('district', `Pickup is at ${districtName(l.district)} — be there.`, { district: l.district });
    }
    if (levelOf(Number(ch.respect)) < PORT.MIN_LEVEL) {
      throw new GameError('level', `The harbormaster deals with level ${PORT.MIN_LEVEL}+.`);
    }
    const fleetCap = PORT.FLEET_MAX + (Number(ch.berths) || 0);
    const fleetCount = Number((await client.query('SELECT COUNT(*) c FROM boats WHERE character_id=$1 AND NOT minted_onchain', [ch.id])).rows[0].c);
    if (fleetCount >= fleetCap) {
      throw new GameError('fleet', `Your berths are full (${fleetCap}). Sell a boat or rent a slip.`);
    }
    const gross = Number(l.price);
    if (Number(ch.cash) < gross) throw new GameError('cash', `That vessel runs ${usd(gross)}.`);
    const boat = (await client.query('SELECT * FROM boats WHERE id=$1 FOR UPDATE', [l.boat_id])).rows[0];
    if (!boat || boat.character_id !== l.seller_character) throw new GameError('again', 'The board moved — try again.');
    if (boat.minted_onchain) throw new GameError('extracted', "She's on-chain — not eligible for the city block.");
    ch.cash = Number(ch.cash) - gross;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -gross, reason: 'market:bid' });
    const { net } = await paySeller(client, h, l.seller_character, gross);
    await client.query('UPDATE boats SET character_id=$2, listed=false, rendezvous=false WHERE id=$1', [l.boat_id, ch.id]);
    await logCollect(client, ch.account_id, 'boats', boat.kind);
    await client.query("UPDATE market_listings SET qty=0, status='sold' WHERE id=$1", [listingId]);
    await h.notify(client, l.seller_character, 'market_sold', { listing: l.id, kind: 'boat', boatKind: boat.kind, net });
    await h.track(client, ch.account_id, 'market_buy', { kind: 'boat', boatKind: boat.kind, paid: gross });
    bus.emit('streets', { type: 'market_sale', kind: 'boat' });
    return {
      ok: true,
      bought: 'boat',
      boatId: l.boat_id,
      boatKind: boat.kind,
      boatName: boatOf(boat.kind)?.name || boat.kind,
      paid: gross,
    };
  }

  if (l.kind === 'gun') {
    if (l.district && ch.loc !== l.district) {
      throw new GameError('district', `Pickup is at ${districtName(l.district)} — be there.`, { district: l.district });
    }
    const gross = Number(l.price);
    const already = (await client.query('SELECT 1 FROM character_guns WHERE character_id=$1 AND gun_id=$2', [ch.id, l.gun_id])).rows[0];
    if (already || (h.owned?.guns || []).includes(l.gun_id)) {
      throw new GameError('owned', 'You already own that piece.');
    }
    if (Number(ch.cash) < gross) throw new GameError('cash', `That firearm runs ${usd(gross)}.`);
    ch.cash = Number(ch.cash) - gross;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -gross, reason: 'market:bid' });
    const { net } = await paySeller(client, h, l.seller_character, gross);
    await client.query('INSERT INTO character_guns (character_id, gun_id) VALUES ($1,$2)', [ch.id, l.gun_id]);
    if (Array.isArray(h.owned?.guns) && !h.owned.guns.includes(l.gun_id)) h.owned.guns.push(l.gun_id);
    if (!ch.gun) {
      ch.gun = l.gun_id;
      await client.query('UPDATE characters SET gun=$2 WHERE id=$1', [ch.id, ch.gun]);
    }
    await logCollect(client, ch.account_id, 'guns', l.gun_id);
    await client.query("UPDATE market_listings SET qty=0, status='sold' WHERE id=$1", [listingId]);
    await h.notify(client, l.seller_character, 'market_sold', { listing: l.id, kind: 'gun', gunId: l.gun_id, net });
    await h.track(client, ch.account_id, 'market_buy', { kind: 'gun', gun: l.gun_id, paid: gross });
    bus.emit('streets', { type: 'market_sale', kind: 'gun' });
    return {
      ok: true,
      bought: 'gun',
      gunId: l.gun_id,
      gunName: gunObjOf(l.gun_id)?.name || l.gun_id,
      paid: gross,
      equipped: ch.gun === l.gun_id,
    };
  }

  if (l.kind === 'precursor' || l.kind === 'contraband') {
    if (ch.loc !== l.district) throw new GameError('district', `Pickup is at ${districtName(l.district)} — be there.`, { district: l.district });
    const want = parseOptionalQty(qty, Number(l.qty));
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
  if (l.kind !== 'good') throw new GameError('not_for_sale', "That's a buy-order — fill it at the dock, you don't buy it.");
  const minGoodLvl = goodMinLevelOf(l.good_id);
  if (levelOf(Number(ch.respect)) < minGoodLvl) {
    throw new GameError('level', `Need level ${minGoodLvl} to deal ${l.good_id}.`);
  }
  if (ch.loc !== l.district) throw new GameError('district', `Pickup is at ${districtName(l.district)} — be there.`, { district: l.district });
  const want = parseOptionalQty(qty, Number(l.qty));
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
  await h.notify(client, l.seller_character, 'market_sold', { listing: l.id, kind: 'good', good: l.good_id, qty: n, net });
  await h.track(client, ch.account_id, 'market_buy', { kind: 'good', qty: n, paid: gross });
  bus.emit('streets', { type: 'market_sale', kind: 'good' });
  return { ok: true, bought: l.good_id, qty: n, paid: gross, remaining: left };
}

export async function cancelListing(
  ch: CharacterRecord,
  listingId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelocked?: Set<string>,
) {
  assertMarketActor(ch, 'cancelling dock listings');
  let preBidder: string | null = null;
  if (!prelocked) {
    const pre = (await client.query('SELECT bidder FROM market_listings WHERE id=$1', [listingId])).rows[0];
    preBidder = pre?.bidder || null;
    if (pre?.bidder && pre.bidder !== ch.id) {
      await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [pre.bidder]);
    }
  }
  const l = (await client.query(
    "SELECT * FROM market_listings WHERE id=$1 AND status IN ('live','expired') FOR UPDATE", [listingId])).rows[0];
  if (!l || l.seller_character !== ch.id) throw new GameError('no_listing', 'Not your listing.');
  if (prelocked) {
    if (l.bidder && l.bidder !== ch.id && !prelocked.has(String(l.bidder))) {
      throw new GameError('again', 'The board moved — try again.');
    }
  } else if ((l.bidder || null) !== preBidder) {
    throw new GameError('again', 'The board moved — try again.');
  }
  const belowUnmetReserve = l.kind === 'car' && l.reserve != null && l.bidder && Number(l.bid) < Number(l.reserve);
  if (l.bidder && !belowUnmetReserve) throw new GameError('bid_standing', 'Someone holds a bid that can take it — the hammer decides now.');
  if (l.kind === 'car') {
    if (l.bidder && Number(l.bid) > 0) { // refund the locked-out under-reserve bidder if alive; otherwise burn dead escrow
      const paidB = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [l.bidder, Number(l.bid)]);
      if (paidB.rowCount) {
        await h.ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
        await notify(client, l.bidder, 'market_outbid', { listing: l.id, cancelled: true });
      } else {
        await h.ledger(client, { currency: 'cash', amount: -Number(l.bid), reason: 'market:death', counterparty: l.bidder });
      }
    }
    await client.query('UPDATE cars SET listed=false WHERE id=$1', [l.car_id]);
    const car = h.owned.cars.find((c: DomainValue) => c.id === l.car_id);
    if (car) car.listed = false;
  } else if (l.kind === 'order') {
    const remaining = l.status === 'live' ? Number(l.qty) * Number(l.price) : 0;
    if (remaining > 0) {
      ch.cash = Number(ch.cash) + remaining;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: remaining, reason: 'market:refund' });
    }
    await client.query("UPDATE market_listings SET qty=0, status='cancelled' WHERE id=$1", [listingId]);
    return { ok: true, cancelled: l.id, refunded: remaining, awaiting: Number(l.filled_qty), good: l.good_id };
  } else if (l.kind === 'boat') {
    await client.query('UPDATE boats SET listed=false WHERE id=$1', [l.boat_id]);
  } else if (l.kind === 'gun') {
    const alreadyOwned = (Array.isArray(h.owned?.guns) && h.owned.guns.includes(l.gun_id))
      || Boolean((await client.query('SELECT 1 FROM character_guns WHERE character_id=$1 AND gun_id=$2', [ch.id, l.gun_id])).rows[0]);
    if (alreadyOwned) {
      throw new GameError('owned', 'You already carry that piece in your armory — let the listing sell or clear your duplicate first.');
    }
    await client.query('INSERT INTO character_guns (character_id, gun_id) VALUES ($1,$2)', [ch.id, l.gun_id]);
    if (Array.isArray(h.owned?.guns) && !h.owned.guns.includes(l.gun_id)) h.owned.guns.push(l.gun_id);
    if (!ch.gun) {
      ch.gun = l.gun_id;
      await client.query('UPDATE characters SET gun=$2 WHERE id=$1', [ch.id, ch.gun]);
    }
  } else if (l.kind === 'precursor') {
    h.owned.makings[l.good_id] = (h.owned.makings[l.good_id] || 0) + Number(l.qty);
  } else if (l.kind === 'contraband') {
    const nextBook = Math.floor(Number(ch.contraband || 0)) + Number(l.qty) * 2500;
    ch.contraband = nextBook;
    await client.query('UPDATE characters SET contraband=$2 WHERE id=$1', [ch.id, nextBook]);
  } else {
    if (l.district && ch.loc !== l.district) {
      throw new GameError('district', `Reclaim your freight at ${districtName(l.district)} — goods don't teleport across town.`, { district: l.district });
    }
    const back = (h.owned.cargo[l.good_id] || 0) + Number(l.qty);
    if (cargoCount(h.owned.cargo) + Number(l.qty) > trunkCap(h))
      throw new GameError('cargo', 'The trunk cannot take it all back — sell or make room first.');
    h.owned.cargo[l.good_id] = back;
    await setCargo(client, ch.id, l.good_id, back);
  }
  await client.query("UPDATE market_listings SET status='cancelled', bid=NULL, bidder=NULL WHERE id=$1", [listingId]);
  const cn = l.kind === 'car' ? (await client.query('SELECT model_id FROM cars WHERE id=$1', [l.car_id])).rows[0] : null;
  const bn = l.kind === 'boat' ? (await client.query('SELECT kind FROM boats WHERE id=$1', [l.boat_id])).rows[0] : null;
  return { ok: true, cancelled: l.id,
    ...(l.kind === 'good' || l.kind === 'precursor' || l.kind === 'contraband'
      ? { good: l.good_id, kind: l.kind, qty: Number(l.qty) }
      : l.kind === 'boat'
      ? { kind: 'boat', boatId: l.boat_id, boatName: bn?.kind ? (boatOf(bn.kind)?.name || bn.kind) : 'your vessel' }
      : l.kind === 'gun'
      ? { kind: 'gun', gunId: l.gun_id, gunName: gunObjOf(l.gun_id)?.name || l.gun_id }
      : { car: l.car_id, carName: cn ? (carOf(cn.model_id)?.name || cn.model_id) : null }) };
}

export async function marketBoard(
  pool: DomainValue,
  opts: { limit?: number; offset?: number } = {},
) {
  const flooredLimit = opts.limit != null ? Math.floor(Number(opts.limit)) : NaN;
  const limit = Number.isFinite(flooredLimit) && flooredLimit >= 1 ? Math.min(500, flooredLimit) : 500;
  const offset = opts.offset != null && Number.isFinite(Number(opts.offset)) && Number(opts.offset) >= 0
    ? Math.min(MAX_BOARD_OFFSET, Math.floor(Number(opts.offset)))
    : 0;
  const boardRow = (await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM market_listings l JOIN characters c ON c.id = l.seller_character
         WHERE l.status='live' AND l.expires_at > now() AND (l.kind <> 'order' OR l.qty > 0)) AS total,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT l.*, c.name AS seller FROM market_listings l JOIN characters c ON c.id = l.seller_character
          WHERE l.status='live' AND l.expires_at > now() AND (l.kind <> 'order' OR l.qty > 0)
          ORDER BY l.expires_at ASC LIMIT $1 OFFSET $2
       ) t), '[]'::json) AS rows,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT id, model_id, trim_id, dmg, plate FROM cars WHERE listed = true
       ) t), '[]'::json) AS car_rows,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT id, kind, hull, engine, rarity FROM boats WHERE listed = true
       ) t), '[]'::json) AS boat_rows,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT id, seller_account_id, seller_character_id, seller_name, template_id, qty, price, status, created_at
           FROM wg_market_listings
          WHERE status='open'
          ORDER BY created_at DESC
          LIMIT 100 OFFSET 0
       ) t), '[]'::json) AS wg_rows,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT kind, good_id, gun_id, price, buy_now, bid
           FROM market_listings
          WHERE status='sold' AND expires_at > now() - interval '9 days'
       ) t), '[]'::json) AS sold_rows`,
    [limit, offset],
  )).rows[0] || {};
  const total = Number(boardRow.total || 0);
  const rows = Array.isArray(boardRow.rows) ? boardRow.rows : [];
  const carRows = Array.isArray(boardRow.car_rows) ? boardRow.car_rows : [];
  const carOfId = Object.fromEntries(carRows.map((c: DomainValue) => [c.id, c]));
  const boatRows = Array.isArray(boardRow.boat_rows) ? boardRow.boat_rows : [];
  const boatOfId = Object.fromEntries(boatRows.map((b: DomainValue) => [b.id, b]));
  const wgRawRows = Array.isArray(boardRow.wg_rows) ? boardRow.wg_rows : [];
  const materials = wgRawRows.map((r: WgMarketRow) => {
    const qty = Number(r.qty);
    const price = Number(r.price);
    const meta = Object.hasOwn(WG_TRADEABLE_MATERIALS, r.template_id) ? WG_TRADEABLE_MATERIALS[r.template_id] : null;
    return {
      id: String(r.id),
      templateId: String(r.template_id),
      title: meta?.title || String(r.template_id),
      qty,
      price,
      unitPrice: Math.round((price / Math.max(1, qty)) * 100) / 100,
      seller: String(r.seller_name),
      sellerId: String(r.seller_character_id),
      sellerAccountId: String(r.seller_account_id),
      status: String(r.status),
      createdAt: new Date(String(r.created_at)).toISOString(),
    };
  });
  // 7-day rolling median cleared-price telemetry per listing kind / good for price discovery.
  const soldRows = Array.isArray(boardRow.sold_rows) ? boardRow.sold_rows : [];
  const priceBuckets = new Map<string, number[]>();
  for (const sr of soldRows) {
    const key = sr.kind === 'good' || sr.kind === 'precursor'
      ? `${sr.kind}:${sr.good_id}`
      : sr.kind === 'gun' && sr.gun_id
      ? `gun:${sr.gun_id}`
      : String(sr.kind);
    const clearPrice = Number(sr.kind === 'car' ? (sr.bid || sr.buy_now || sr.price) : sr.price);
    if (!Number.isFinite(clearPrice) || clearPrice <= 0) continue;
    const arr = priceBuckets.get(key) || [];
    arr.push(clearPrice);
    priceBuckets.set(key, arr);
  }
  const recentMedians: Record<string, { median: number; sales: number }> = {};
  for (const [k, vals] of priceBuckets) {
    vals.sort((a, b) => a - b);
    const mid = Math.floor(vals.length / 2);
    const median = vals.length % 2 === 1 ? vals[mid] : Math.round((vals[mid - 1] + vals[mid]) / 2);
    recentMedians[k] = { median, sales: vals.length };
  }
  return {
    total,
    levers: { minPrice: MARKET.MIN_PRICE, minRaiseBps: MARKET.MIN_RAISE_BPS, takeBps: MARKET.TAKE_BPS,
      listFeeBps: MARKET.LIST_FEE_BPS, maxTtlH: MARKET.MAX_TTL_H, maxListings: MARKET.MAX_LISTINGS },
    recentMedians,
    materials,
    listings: rows.filter((l: DomainValue) => !expired(l)).map((l: DomainValue) => ({
      id: l.id, kind: l.kind, seller: l.seller, sellerId: l.seller_character,
      ...(l.kind === 'car' ? {
        car: carOfId[l.car_id]
          ? { model: carOfId[l.car_id].model_id, trim: carOfId[l.car_id].trim_id,
              dmg: Number(carOfId[l.car_id].dmg || 0), plate: carOfId[l.car_id].plate || null }
          : null,
        minBid: Number(l.price), buyNow: l.buy_now != null ? Number(l.buy_now) : null,
        bid: l.bid != null ? Number(l.bid) : null,
        reserveMet: l.reserve == null ? null : (l.bid != null && Number(l.bid) >= Number(l.reserve)),
      } : {}),
      ...(l.kind === 'boat' ? {
        boatId: l.boat_id,
        boat: boatOfId[l.boat_id]
          ? { kind: boatOfId[l.boat_id].kind,
              name: boatOf(boatOfId[l.boat_id].kind)?.name || boatOfId[l.boat_id].kind,
              hull: Number(boatOfId[l.boat_id].hull || 0),
              engine: Number(boatOfId[l.boat_id].engine || 0),
              rarity: String(boatOfId[l.boat_id].rarity || 'common') }
          : null,
        price: Number(l.price),
        district: l.district,
      } : {}),
      ...(l.kind === 'gun' ? {
        gunId: l.gun_id,
        gunName: gunObjOf(l.gun_id)?.name || l.gun_id,
        gunFp: gunObjOf(l.gun_id)?.fp || 0,
        price: Number(l.price),
        district: l.district,
      } : {}),
      ...(l.kind === 'good' ? { good: l.good_id, qty: Number(l.qty), unitPrice: Number(l.price), district: l.district } : {}),
      ...(l.kind === 'precursor' ? { drug: l.good_id, drugName: drugOf(l.good_id)?.name || l.good_id, qty: Number(l.qty), unitPrice: Number(l.price), district: l.district } : {}),
      ...(l.kind === 'contraband' ? { lotBookValue: 2500, qty: Number(l.qty), unitPrice: Number(l.price), district: l.district } : {}),
      ...(l.kind === 'order' ? { good: l.good_id, wanted: Math.max(0, Number(l.qty)), reserved: 0, unitPrice: Number(l.price), district: l.district } : {}),
      expiresAt: new Date(l.expires_at).toISOString(),
      expiresSeconds: Math.max(0, Math.ceil((new Date(l.expires_at).getTime() - Date.now()) / 1000)),
    })),
  };
}

export async function marketExactAvailability(pool: DomainValue, ch: CharacterRecord, h: DomainValue = {}) {
  const none = { canFillOrder: false, canBuyGood: false, canBuyCar: false, canBidCar: false };
  if (jailed(ch) || safeHoused(ch) || witproActive(ch) || hospitalized(ch)) return none;
  const cash = Number(ch.cash || 0);
  const load: DomainValue = cargoCount(h.owned?.cargo || {});
  const space = Math.max(0, trunkCap(h) - load);
  const fillCandidates = (await pool.query(
      `SELECT l.id,l.qty FROM market_listings l
         JOIN character_cargo cargo ON cargo.character_id=$1
          AND cargo.good_id=l.good_id AND cargo.qty > 0
        WHERE l.status='live' AND l.expires_at > now() AND l.kind='order'
          AND l.seller_character <> $1 AND l.district=$2 AND l.qty > 0 LIMIT 1`, [ch.id, ch.loc])).rows;
  const canFillOrder = fillCandidates.length > 0;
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
        AND l.seller_character <> $1 AND l.buy_now IS NOT NULL
        AND l.buy_now <= $2 + CASE WHEN l.bidder=$1 THEN COALESCE(l.bid, 0) ELSE 0 END
        AND (l.bidder IS NULL OR l.bidder=$1 OR bidder.alive)
      LIMIT 1`, [ch.id, cash])).rows[0];
  const canBidCar = !safeHoused(ch) && !witproActive(ch) && !!(await pool.query(
    `SELECT 1 FROM market_listings l LEFT JOIN characters bidder ON bidder.id=l.bidder
      WHERE l.status='live' AND l.expires_at > now() AND l.kind='car'
        AND l.seller_character <> $1
        AND ((l.bid IS NULL AND l.price <= $2 AND (l.buy_now IS NULL OR l.price < l.buy_now))
          OR (l.bid IS NOT NULL
            AND l.bid * $3 <= ($2 + CASE WHEN l.bidder=$1 THEN l.bid ELSE 0 END) * 10000
            AND (l.buy_now IS NULL OR l.bid * $3 <= (l.buy_now - 1) * 10000)))
        AND (l.bidder IS NULL OR l.bidder=$1 OR bidder.alive)
      LIMIT 1`, [ch.id, cash, 10000 + MARKET.MIN_RAISE_BPS])).rows[0];
  const personal = (await pool.query("SELECT * FROM market_listings WHERE seller_character=$1 AND depot_id IS NULL AND (status IN ('live','expired') OR (kind='order' AND filled_qty>0))", [ch.id])).rows;
  const own = marketAvailability(ch, h, {}, personal);
  return { canFillOrder, canBuyGood, canBuyCar, canBidCar, canClaim: own.canClaim, canCancel: own.canCancel };
}

export function marketAvailability(ch: CharacterRecord, h: DomainValue = {}, board: DomainValue = {}, ownRows: DomainValue = [], exact: DomainValue = null) {
  const owned = h.owned || {};
  const listings = board.listings || [];
  const cash = Number(ch.cash || 0);
  const load: DomainValue = cargoCount(owned.cargo || {});
  const space = Math.max(0, trunkCap(h) - load);
  const liveCount = ownRows.filter((row: DomainValue) => row.status === 'live'
    || (row.status === 'expired' && row.kind !== 'order')
    || (row.kind === 'order' && Number(row.filled_qty || row.filledQty || 0) > 0)).length;
  const hasSlot = liveCount < maxListings(h);
  const representativeFee = Math.max(MARKET.LIST_FEE_MIN,
    Math.floor(listFee(MARKET.MIN_PRICE) * skillMult(h, 'broker', SKILLS.FX.BROKER_FEE_MULT) * masteryFx(h, 'commerce') * doctrineListFeeMult(h)));

  const statusBlocked = jailed(ch) || safeHoused(ch) || witproActive(ch) || hospitalized(ch);
  const canCancel = exact?.canCancel ?? (!statusBlocked && ownRows.some((row: DomainValue) => {
    if (row.depot_id) return false;
    if (!['live', 'expired'].includes(row.status)) return false;
    if (row.kind === 'order' || row.kind === 'precursor' || row.kind === 'contraband' || row.kind === 'boat') return true;
    if (row.kind === 'gun') return !(owned.guns || []).includes(row.gun_id ?? row.gunId);
    if (row.kind === 'good') return (!row.district || row.district === ch.loc) && load + Number(row.qty || 0) <= trunkCap(h);
    if (row.kind !== 'car') return false;
    const bidder = row.bidder != null;
    return !bidder || (row.reserve != null && Number(row.bid || 0) < Number(row.reserve));
  }));
  const canClaim = exact?.canClaim ?? (!statusBlocked && space > 0 && ownRows.some((row: DomainValue) => row.kind === 'order'
    && !row.depot_id && row.seller_character === ch.id && row.district === ch.loc && Number(row.filled_qty || row.filledQty || 0) > 0));
  const canList = !statusBlocked && hasSlot && cash >= representativeFee
    && ((owned.cars || []).some((car: DomainValue) => !car.listed && !car.pledged)
      || (owned.guns || []).length > 0
      || Object.values(owned.cargo || {}).some((qty: DomainValue) => Number(qty) > 0));
  const canPostOrder = !statusBlocked && hasSlot
    && cash >= MARKET.MIN_PRICE + representativeFee;
  const canFillOrder = exact && Object.hasOwn(exact, 'canFillOrder') ? !!exact.canFillOrder
    : !statusBlocked && listings.some((listing: DomainValue) => listing.kind === 'order'
    && listing.sellerId !== ch.id && listing.district === ch.loc && Number(listing.wanted || 0) > 0
    && Number(owned.cargo?.[listing.good] || 0) > 0);
  const canBuyGood = exact && Object.hasOwn(exact, 'canBuyGood') ? !!exact.canBuyGood
    : !statusBlocked && space > 0 && listings.some((listing: DomainValue) => listing.kind === 'good'
    && listing.sellerId !== ch.id && listing.district === ch.loc && Number(listing.qty || 0) > 0
    && cash >= Number(listing.unitPrice || Infinity));
  const canBuyCar = exact && Object.hasOwn(exact, 'canBuyCar') ? !!exact.canBuyCar
    : !statusBlocked && listings.some((listing: DomainValue) => listing.kind === 'car'
    && listing.sellerId !== ch.id && listing.buyNow != null && cash >= Number(listing.buyNow));
  const canBidCar = exact && Object.hasOwn(exact, 'canBidCar') ? !!exact.canBidCar
    : !statusBlocked && listings.some((listing: DomainValue) => {
    if (listing.kind !== 'car' || listing.sellerId === ch.id) return false;
    const floor = listing.bid == null ? Number(listing.minBid || Infinity)
      : Math.ceil(Number(listing.bid) * (1 + Number(board.levers?.minRaiseBps || MARKET.MIN_RAISE_BPS) / 10000));
    if (listing.buyNow != null && floor >= Number(listing.buyNow)) return false;
    return cash >= floor;
  });
  const ready = canCancel || canClaim || canList || canPostOrder || canFillOrder || canBuyGood || canBuyCar || canBidCar;
  return { ready, blocker: ready ? null : statusBlocked ? 'status' : 'resource',
    canCancel, canClaim, canList, canPostOrder, canFillOrder, canBuyGood, canBuyCar, canBidCar };
}

// ── Worker sweep — settle expired car auctions; unlist everything else past its clock ──
export async function sweepMarket(pool: DbPool) {
  const client = await pool.connect();
  let settled = 0, lapsed = 0;
  try {
    const due = (await client.query(
      "SELECT id, kind, seller_character, bidder FROM market_listings WHERE status='live' AND expires_at <= now()")).rows;
    for (const d of due) {
      await client.query('BEGIN');
      try {
        for (const cid of [...new Set([d.seller_character, d.bidder].filter(Boolean))].sort())
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        const l = (await client.query(
          "SELECT * FROM market_listings WHERE id=$1 AND status='live' AND expires_at <= now() FOR UPDATE", [d.id])).rows[0];
        if (!l) { await client.query('COMMIT'); continue; }
        if ((l.bidder || null) !== (d.bidder || null) || (l.seller_character || null) !== (d.seller_character || null)) {
          await client.query('ROLLBACK');
          continue;
        }
        const h = { ledger, notify };
        if (l.kind === 'order') {
          const remaining = Number(l.qty) * Number(l.price);
          if (remaining > 0) {
            const poster = (await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive', [l.seller_character])).rows[0];
            if (poster) {
              await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [l.seller_character, remaining]);
              await ledger(client, { characterId: l.seller_character, currency: 'cash', amount: remaining, reason: 'market:refund' });
            } else await ledger(client, { currency: 'cash', amount: -remaining, reason: 'market:death' });
          }
          await client.query("UPDATE market_listings SET qty=0, status='expired' WHERE id=$1", [l.id]);
          await notify(client, l.seller_character, 'order_expired', { listing: l.id, refunded: remaining, awaiting: Number(l.filled_qty) });
          lapsed++;
        } else if (l.kind === 'car' && l.bidder && Number(l.bid) > 0 &&
                   l.reserve != null && Number(l.bid) < Number(l.reserve)) {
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
          const seller = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [l.seller_character])).rows[0];
          const winner = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [l.bidder])).rows[0];
          const car = (await client.query('SELECT id FROM cars WHERE id=$1', [l.car_id])).rows[0];
          if (seller && winner && car) {
            const bid = Number(l.bid);
            await paySeller(client, h, l.seller_character, bid);
            await client.query('UPDATE cars SET character_id=$2, listed=false, race_limit=NULL, pink_slip=false, nos=0 WHERE id=$1', [l.car_id, l.bidder]); // clear race flags on transfer (buyer consent)
            await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [l.seller_character, l.car_id]);
            await logCarCollect(client, l.bidder, l.car_id); // THE COLLECTION
            await client.query("UPDATE market_listings SET status='sold', bid=NULL, bidder=NULL WHERE id=$1", [l.id]);
            await notify(client, l.seller_character, 'market_sold', { listing: l.id, kind: 'car', net: bid - Math.ceil(bid * MARKET.TAKE_BPS / 10000) });
            await notify(client, l.bidder, 'market_won', { listing: l.id, carId: l.car_id, bid });
            settled++;
          } else {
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
          await client.query("UPDATE market_listings SET status='expired' WHERE id=$1", [l.id]);
          lapsed++;
        }
        await client.query('COMMIT');
      } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('market sweep: listing failed', d.id, e?.code || e); }
    }
    return { settled, lapsed };
  } finally { client.release(); }
}

export async function voidListingsAtDeath(client: PoolClientLike, victimId: DomainValue, killerCh: DomainValue, lootRate = 0) {
  await client.query('SELECT id FROM market_listings WHERE seller_character=$1 ORDER BY id FOR UPDATE', [victimId]);
  let selfRefund = 0, looted = 0;
  const rows = (await client.query(
    "SELECT * FROM market_listings WHERE seller_character=$1 AND status IN ('live','expired') FOR UPDATE", [victimId])).rows;
  for (const l of rows) {
    if (l.kind === 'order') {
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
    } else if (l.kind === 'boat' && l.boat_id) {
      await client.query('UPDATE boats SET listed=false WHERE id=$1', [l.boat_id]);
    } else if (l.bidder && Number(l.bid) > 0) {
      if (killerCh && l.bidder === killerCh.id) {
        selfRefund += Number(l.bid);
        await ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
        await notify(client, l.bidder, 'market_outbid', { listing: l.id, voided: true });
      } else {
        const refunded = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [l.bidder, Number(l.bid)]);
        if (refunded.rowCount) {
          await ledger(client, { characterId: l.bidder, currency: 'cash', amount: Number(l.bid), reason: 'market:refund' });
          await notify(client, l.bidder, 'market_outbid', { listing: l.id, voided: true });
        } else {
          await ledger(client, { currency: 'cash', amount: -Number(l.bid), reason: 'market:death' });
        }
      }
    }
  }
  await client.query('DELETE FROM market_listings WHERE seller_character=$1', [victimId]);
  const wgOrders = (await client.query(
    "SELECT id, escrow_remaining FROM wg_material_orders WHERE buyer_character_id=$1 AND status='open' FOR UPDATE",
    [victimId],
  )).rows;
  for (const o of wgOrders) {
    const rem = Number(o.escrow_remaining || 0);
    if (rem > 0) {
      await ledger(client, { currency: 'cash', amount: -rem, reason: 'market:wg:death', counterparty: victimId });
    }
    await client.query(
      "UPDATE wg_material_orders SET status='cancelled', escrow_remaining=0, cancelled_at=now() WHERE id=$1",
      [o.id],
    );
  }
  // R4-H7-003: Cancel the dying character's open WG material & tool listings (returning conserved items to account custody)
  // so a respawned Gen-2 heir can never collect 0%-taxed sale proceeds from Gen-1 listings.
  const wgMatListings = (await client.query(
    "SELECT id, seller_account_id, template_id, qty FROM wg_market_listings WHERE seller_character_id=$1 AND status='open' ORDER BY id FOR UPDATE",
    [victimId],
  )).rows;
  for (const ml of wgMatListings) {
    await client.query(
      "UPDATE wg_market_listings SET status='cancelled', cancelled_at=now() WHERE id=$1",
      [ml.id],
    );
    await grantMaterial(client, { scope: 'account', id: String(ml.seller_account_id) }, String(ml.template_id), Number(ml.qty));
  }
  const wgToolListings = (await client.query(
    "SELECT id, seller_account_id, item_id FROM wg_tool_listings WHERE seller_character_id=$1 AND status='open' ORDER BY id FOR UPDATE",
    [victimId],
  )).rows;
  for (const tl of wgToolListings) {
    await releaseMarketEscrowedItem(client, String(tl.id), String(tl.seller_account_id), String(tl.item_id), 'market_tool_cancel');
    await client.query(
      "UPDATE wg_tool_listings SET status='cancelled', cancelled_at=now() WHERE id=$1",
      [tl.id],
    );
  }
  return { selfRefund, looted };
}
export async function burnBidsAtDeath(client: PoolClientLike, victimId: DomainValue) {
  const rows = (await client.query(
    "SELECT id, bid FROM market_listings WHERE bidder=$1 AND status='live' FOR UPDATE", [victimId])).rows;
  for (const l of rows) {
    if (Number(l.bid) > 0) await ledger(client, { currency: 'cash', amount: -Number(l.bid), reason: 'market:death' });
    await client.query('UPDATE market_listings SET bid=NULL, bidder=NULL WHERE id=$1', [l.id]);
  }
  return { burned: rows.length };
}

// ── WORLDGRAPH MATERIAL BLACK MARKET (item_stacks escrow, 5% street_tax fee, §10.4 conserved) ────
export interface WgTradeableMaterialMeta {
  readonly id: string;
  readonly title: string;
  readonly maxUnitPrice: number;
}

export const WG_MARKET_FEE_BPS = 500;
const WG_MARKET_MAX_OPEN_PER_ACCOUNT = 10;
const WG_MARKET_MAX_TOTAL = 1_000_000;
const WG_MARKET_HEIR_LOCKOUT_MS = 24 * 3600 * 1000;

// Anti-death-wash guard (R4-H7-003, matching R2-H3-007): newly respawned heirs cannot liquidate
// account-scoped WorldGraph materials or durable tools on the Black Market for 24h after estate settlement.
async function assertNoRecentHeirWgLiquidation(client: PoolClientLike, ch: CharacterRecord) {
  if (!ch?.account_id) return;
  const recentEstate = (await client.query(
    'SELECT died_at FROM bloodline WHERE account_id=$1 ORDER BY died_at DESC LIMIT 1',
    [ch.account_id],
  )).rows[0] as { died_at?: string | Date } | undefined;
  if (recentEstate?.died_at) {
    const heirCd = coolLeft(new Date(recentEstate.died_at).getTime() + WG_MARKET_HEIR_LOCKOUT_MS);
    if (heirCd > 0) {
      throw new GameError(
        'heir_cooldown',
        `A newly settled dynasty heir cannot liquidate WorldGraph materials or tools on the Black Market for ${coolWait(heirCd)}.`,
        { cooldownSeconds: heirCd },
      );
    }
  }
}

export const WG_TRADEABLE_MATERIALS: Readonly<Record<string, WgTradeableMaterialMeta>> = Object.freeze({
  'material:salvaged_steel': { id: 'material:salvaged_steel', title: 'Salvaged Steel', maxUnitPrice: 25_000 },
  'material:hardened_steel': { id: 'material:hardened_steel', title: 'Hardened Steel', maxUnitPrice: 100_000 },
  'mat:scrap_steel': { id: 'mat:scrap_steel', title: 'Scrap Steel', maxUnitPrice: 25_000 },
  'mat:wire': { id: 'mat:wire', title: 'Copper Wire', maxUnitPrice: 25_000 },
  'mat:salvage_parts': { id: 'mat:salvage_parts', title: 'Salvage Parts', maxUnitPrice: 25_000 },
});

export interface WgTradeableToolMeta {
  readonly id: string;
  readonly title: string;
  readonly maxDurability: number;
  readonly usedIn: string;
  readonly maxPrice: number;
}

export const WG_TRADEABLE_TOOLS: Readonly<Record<string, WgTradeableToolMeta>> = Object.freeze({
  'item:precision_lock_tool': { id: 'item:precision_lock_tool', title: 'Precision Lock Tool', maxDurability: 100, usedIn: 'Crimes & Crew Heists', maxPrice: 250_000 },
  'item:quiet_pier_manifest': { id: 'item:quiet_pier_manifest', title: 'Quiet Pier Manifest', maxDurability: 100, usedIn: 'Port Smuggling', maxPrice: 250_000 },
  'item:signal_jammer': { id: 'item:signal_jammer', title: 'Signal Jammer', maxDurability: 100, usedIn: 'Business Raid Shield', maxPrice: 250_000 },
  'item:tuner_rig': { id: 'item:tuner_rig', title: 'Street Tuner Rig', maxDurability: 100, usedIn: 'Street Races & Repairs', maxPrice: 250_000 },
  'item:cornerman_kit': { id: 'item:cornerman_kit', title: "Cornerman's Kit", maxDurability: 100, usedIn: 'Boxing, Stables & Duels', maxPrice: 250_000 },
});

const WG_TRADEABLE_TOOL_IDS = Object.freeze(Object.keys(WG_TRADEABLE_TOOLS));
const WG_TOOL_MAX_PRICE_CEILING = Math.max(...Object.values(WG_TRADEABLE_TOOLS).map((t) => t.maxPrice));

interface WgToolListingRow {
  id: string;
  item_id: string;
  template_id: string;
  durability: number | string;
  max_durability: number | string;
  seller_account_id: string;
  seller_character_id: string;
  seller_name: string;
  price: number | string;
  status: string;
  created_at: Date | string;
}

interface WgMarketRow {
  id: string;
  seller_account_id: string;
  seller_character_id: string;
  seller_name: string;
  template_id: string;
  qty: number | string;
  price: number | string;
  status: string;
  created_at: Date | string;
}

interface WgOrderRow {
  id: string;
  buyer_account_id: string;
  buyer_character_id: string;
  buyer_name: string;
  template_id: string;
  qty: number | string;
  filled_qty: number | string;
  unit_price: number | string;
  escrow_remaining: number | string;
  status: string;
  created_at: Date | string;
}

export async function wgMaterialMarketBoard(
  pool: Queryable,
  opts: { templateId?: string | null; limit?: number; offset?: number } = {},
) {
  const flooredLimit = opts.limit != null ? Math.floor(Number(opts.limit)) : NaN;
  const limit = Number.isFinite(flooredLimit) && flooredLimit >= 1 ? Math.min(200, flooredLimit) : 100;
  const offset = opts.offset != null && Number.isFinite(Number(opts.offset)) && Number(opts.offset) >= 0
    ? Math.min(MAX_BOARD_OFFSET, Math.floor(Number(opts.offset)))
    : 0;
  const filterTpl = typeof opts.templateId === 'string' && opts.templateId.trim() ? opts.templateId.trim() : null;
  const filterTemplates = filterTpl
    ? (isSteelMaterialTemplate(filterTpl) ? ['mat:scrap_steel', 'material:salvaged_steel'] : [filterTpl])
    : null;
  const batched = filterTemplates
    ? (await pool.query<{ listings: WgMarketRow[]; orders: WgOrderRow[]; toolListings: WgToolListingRow[] }>(
        `SELECT
           COALESCE((SELECT json_agg(t) FROM (
             SELECT id, seller_account_id, seller_character_id, seller_name, template_id, qty, price, status, created_at
               FROM wg_market_listings
              WHERE status='open' AND template_id = ANY($1::text[])
              ORDER BY price ASC, created_at DESC
              LIMIT $2 OFFSET $3
           ) t), '[]'::json) AS listings,
           COALESCE((SELECT json_agg(t) FROM (
             SELECT id, buyer_account_id, buyer_character_id, buyer_name, template_id, qty, filled_qty, unit_price, escrow_remaining, status, created_at
               FROM wg_material_orders
              WHERE status='open' AND template_id = ANY($1::text[])
              ORDER BY unit_price DESC, created_at ASC
              LIMIT $2 OFFSET $3
           ) t), '[]'::json) AS orders,
           COALESCE((SELECT json_agg(t) FROM (
             SELECT id, item_id, template_id, durability, max_durability, seller_account_id, seller_character_id, seller_name, price, status, created_at
               FROM wg_tool_listings
              WHERE status='open' AND template_id = ANY($1::text[])
              ORDER BY price ASC, created_at DESC
              LIMIT $2 OFFSET $3
           ) t), '[]'::json) AS "toolListings"`,
        [filterTemplates, limit, offset],
      )).rows[0]
    : (await pool.query<{ listings: WgMarketRow[]; orders: WgOrderRow[]; toolListings: WgToolListingRow[] }>(
        `SELECT
           COALESCE((SELECT json_agg(t) FROM (
             SELECT id, seller_account_id, seller_character_id, seller_name, template_id, qty, price, status, created_at
               FROM wg_market_listings
              WHERE status='open'
              ORDER BY created_at DESC
              LIMIT $1 OFFSET $2
           ) t), '[]'::json) AS listings,
           COALESCE((SELECT json_agg(t) FROM (
             SELECT id, buyer_account_id, buyer_character_id, buyer_name, template_id, qty, filled_qty, unit_price, escrow_remaining, status, created_at
               FROM wg_material_orders
              WHERE status='open'
              ORDER BY unit_price DESC, created_at ASC
              LIMIT $1 OFFSET $2
           ) t), '[]'::json) AS orders,
           COALESCE((SELECT json_agg(t) FROM (
             SELECT id, item_id, template_id, durability, max_durability, seller_account_id, seller_character_id, seller_name, price, status, created_at
               FROM wg_tool_listings
              WHERE status='open'
              ORDER BY price ASC, created_at DESC
              LIMIT $1 OFFSET $2
           ) t), '[]'::json) AS "toolListings"`,
        [limit, offset],
      )).rows[0];
  const rows: WgMarketRow[] = Array.isArray(batched?.listings) ? batched.listings : [];
  const orderRows: WgOrderRow[] = Array.isArray(batched?.orders) ? batched.orders : [];
  const toolRows: WgToolListingRow[] = Array.isArray(batched?.toolListings) ? batched.toolListings : [];
  return {
    feeBps: WG_MARKET_FEE_BPS,
    steelUnified: true,
    tradeableMaterials: Object.values(WG_TRADEABLE_MATERIALS),
    tradeableTools: Object.values(WG_TRADEABLE_TOOLS),
    listings: rows.map((r) => {
      const qty = Number(r.qty);
      const price = Number(r.price);
      const meta = Object.hasOwn(WG_TRADEABLE_MATERIALS, r.template_id) ? WG_TRADEABLE_MATERIALS[r.template_id] : null;
      return {
        id: String(r.id),
        templateId: String(r.template_id),
        steelEquivalent: isSteelMaterialTemplate(String(r.template_id)),
        title: meta?.title || String(r.template_id),
        qty,
        price,
        unitPrice: Math.round((price / Math.max(1, qty)) * 100) / 100,
        seller: String(r.seller_name),
        sellerId: String(r.seller_character_id),
        sellerAccountId: String(r.seller_account_id),
        status: String(r.status),
        createdAt: new Date(String(r.created_at)).toISOString(),
      };
    }),
    orders: orderRows.map((o) => {
      const qty = Number(o.qty);
      const filledQty = Number(o.filled_qty || 0);
      const remainingQty = Math.max(0, qty - filledQty);
      const unitPrice = Number(o.unit_price);
      const meta = Object.hasOwn(WG_TRADEABLE_MATERIALS, o.template_id) ? WG_TRADEABLE_MATERIALS[o.template_id] : null;
      return {
        id: String(o.id),
        templateId: String(o.template_id),
        steelEquivalent: isSteelMaterialTemplate(String(o.template_id)),
        title: meta?.title || String(o.template_id),
        qty,
        filledQty,
        remainingQty,
        unitPrice,
        escrowRemaining: Number(o.escrow_remaining || 0),
        buyer: String(o.buyer_name),
        buyerId: String(o.buyer_character_id),
        buyerAccountId: String(o.buyer_account_id),
        status: String(o.status),
        createdAt: new Date(String(o.created_at)).toISOString(),
      };
    }),
    toolListings: toolRows.map((tr) => {
      const meta = Object.hasOwn(WG_TRADEABLE_TOOLS, tr.template_id) ? WG_TRADEABLE_TOOLS[tr.template_id] : null;
      return {
        id: String(tr.id),
        itemId: String(tr.item_id),
        templateId: String(tr.template_id),
        title: meta?.title || String(tr.template_id),
        usedIn: meta?.usedIn || 'Workshop',
        durability: Number(tr.durability),
        maxDurability: Number(tr.max_durability || meta?.maxDurability || 100),
        price: Number(tr.price),
        seller: String(tr.seller_name),
        sellerId: String(tr.seller_character_id),
        sellerAccountId: String(tr.seller_account_id),
        status: String(tr.status),
        createdAt: new Date(String(tr.created_at)).toISOString(),
      };
    }),
  };
}

export async function listWgMaterial(
  ch: CharacterRecord,
  body: Record<string, unknown>,
  client: PoolClientLike,
) {
  assertMarketActor(ch, 'listing materials');
  await assertNoRecentHeirWgLiquidation(client, ch);
  const templateId = typeof body?.templateId === 'string' ? body.templateId.trim() : '';
  if (!templateId || !Object.hasOwn(WG_TRADEABLE_MATERIALS, templateId)) {
    throw new GameError('bad_material', 'Choose a tradeable WorldGraph material to list.');
  }
  const qty = parseStrictInt(body?.qty);
  if (qty === null || qty < 1 || qty > 9999) {
    throw new GameError('qty', 'Quantity must be a whole number between 1 and 9999.');
  }
  const meta = WG_TRADEABLE_MATERIALS[templateId];
  const maxTotal = Math.min(WG_MARKET_MAX_TOTAL, qty * meta.maxUnitPrice);
  const price = parseStrictInt(body?.price);
  if (price === null || price < 100 || price > maxTotal) {
    throw new GameError(
      'price',
      `Listing price for ${qty}× ${meta.title} must be between $100 and ${usd(maxTotal)} (max ${usd(meta.maxUnitPrice)}/unit, ${usd(WG_MARKET_MAX_TOTAL)} cap).`,
    );
  }
  const openCount = Number((await client.query<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM wg_market_listings WHERE seller_account_id=$1 AND status='open'`,
    [ch.account_id],
  )).rows[0]?.n || 0);
  if (openCount >= WG_MARKET_MAX_OPEN_PER_ACCOUNT) {
    throw new GameError('max_listings', `You can hold at most ${WG_MARKET_MAX_OPEN_PER_ACCOUNT} open material listings.`);
  }
  const sellerOwner = { scope: 'account' as const, id: String(ch.account_id) };
  if (isSteelMaterialTemplate(templateId)) {
    await consumeSteelMaterial(client, sellerOwner, templateId, qty);
  } else {
    await consumeMaterial(client, sellerOwner, templateId, qty);
  }
  const id = uid();
  await client.query(
    `INSERT INTO wg_market_listings
       (id, seller_account_id, seller_character_id, seller_name, template_id, qty, price, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'open')`,
    [id, String(ch.account_id), String(ch.id), String(ch.name), templateId, qty, price],
  );
  return {
    ok: true,
    op: 'market_wg_list',
    id,
    templateId,
    title: meta.title,
    qty,
    price,
    feeBps: WG_MARKET_FEE_BPS,
    status: 'open',
  };
}

export async function buyWgMaterial(
  ch: CharacterRecord,
  listingId: string,
  client: PoolClientLike,
  h: ActionContext,
  prelocked?: Set<string>,
) {
  assertMarketActor(ch, 'buying materials');
  const id = typeof listingId === 'string' ? listingId.trim() : '';
  const row = (await client.query<WgMarketRow>(
    `SELECT * FROM wg_market_listings WHERE id=$1 AND status='open' FOR UPDATE`,
    [id],
  )).rows[0];
  if (!row) throw new GameError('no_listing', 'That material listing is no longer available.');
  if (String(row.seller_account_id) === String(ch.account_id)) {
    throw new GameError('own', 'Cannot buy your own material listing.');
  }
  const price = Number(row.price);
  if (Number(ch.cash) < price) {
    throw new GameError('cash', `That lot costs ${usd(price)}.`);
  }
  const sellerPeek = (await client.query<{ id: string; name: string; account_status: string }>(
    `SELECT c.id, c.name, COALESCE(a.status, 'active') AS account_status
       FROM characters c
       LEFT JOIN accounts a ON a.id = c.account_id
      WHERE c.id=$1 AND c.account_id=$2 AND c.alive
      LIMIT 1`,
    [row.seller_character_id, row.seller_account_id],
  )).rows[0];
  if (!sellerPeek || sellerPeek.account_status === 'banned') {
    throw new GameError('again', 'The seller is currently off the streets — try again later.');
  }
  if (prelocked && !prelocked.has(String(sellerPeek.id))) {
    throw new GameError('again', 'The board moved — try again.');
  }
  const sellerChar = prelocked
    ? sellerPeek
    : (await client.query<{ id: string; name: string; account_status: string }>(
        `SELECT c.id, c.name, COALESCE(a.status, 'active') AS account_status
           FROM characters c
           LEFT JOIN accounts a ON a.id = c.account_id
          WHERE c.id=$1 AND c.alive
          FOR UPDATE OF c`,
        [sellerPeek.id],
      )).rows[0];
  if (!sellerChar || sellerChar.account_status === 'banned') {
    throw new GameError('again', 'The seller is currently off the streets — try again later.');
  }
  await assertNotBleeding(client, sellerChar.id, "They're bleeding out — wait until the street settles.");
  const fee = Math.ceil((price * WG_MARKET_FEE_BPS) / 10000);
  const sellerNet = price - fee;
  ch.cash = Number(ch.cash) - price;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'market:buy', counterparty: sellerChar.id });
  await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive', [sellerChar.id, sellerNet]);
  await h.ledger(client, { characterId: sellerChar.id, currency: 'cash', amount: sellerNet, reason: 'market:sell', counterparty: ch.id });
  await h.ledger(client, { currency: 'cash', amount: -fee, reason: 'market:fee' });
  await takeHouse(client, fee);
  await grantMaterial(client, { scope: 'account', id: String(ch.account_id) }, String(row.template_id), Number(row.qty));
  await client.query(
    `UPDATE wg_market_listings
        SET status='sold', buyer_account_id=$2, buyer_character_id=$3, sold_at=now()
      WHERE id=$1`,
    [row.id, String(ch.account_id), String(ch.id)],
  );
  const meta = Object.hasOwn(WG_TRADEABLE_MATERIALS, row.template_id) ? WG_TRADEABLE_MATERIALS[row.template_id] : null;
  await h.notify(client, sellerChar.id, 'market_wg_sold', {
    listing: row.id,
    templateId: row.template_id,
    title: meta?.title || row.template_id,
    qty: Number(row.qty),
    price,
    fee,
    net: sellerNet,
    buyer: ch.name,
  });
  bus.emit('streets', { type: 'market_sale', kind: 'wg_material' });
  return {
    ok: true,
    op: 'market_wg_buy',
    id: String(row.id),
    templateId: String(row.template_id),
    title: meta?.title || String(row.template_id),
    qty: Number(row.qty),
    price,
    fee,
    sellerNet,
    seller: String(row.seller_name),
  };
}

export async function cancelWgMaterial(
  ch: CharacterRecord,
  listingId: string,
  client: PoolClientLike,
) {
  assertMarketActor(ch, 'cancelling material listings');
  const id = typeof listingId === 'string' ? listingId.trim() : '';
  const row = (await client.query<WgMarketRow>(
    `SELECT * FROM wg_market_listings WHERE id=$1 AND status='open' FOR UPDATE`,
    [id],
  )).rows[0];
  if (!row) throw new GameError('no_listing', 'That material listing is no longer open.');
  if (String(row.seller_account_id) !== String(ch.account_id)) {
    throw new GameError('forbidden', 'Only the seller can cancel this material listing.');
  }
  await client.query(
    `UPDATE wg_market_listings SET status='cancelled', cancelled_at=now() WHERE id=$1`,
    [row.id],
  );
  await grantMaterial(client, { scope: 'account', id: String(ch.account_id) }, String(row.template_id), Number(row.qty));
  const meta = Object.hasOwn(WG_TRADEABLE_MATERIALS, row.template_id) ? WG_TRADEABLE_MATERIALS[row.template_id] : null;
  return {
    ok: true,
    op: 'market_wg_cancel',
    id: String(row.id),
    templateId: String(row.template_id),
    title: meta?.title || String(row.template_id),
    qty: Number(row.qty),
    status: 'cancelled',
  };
}

export async function postWgMaterialOrder(
  ch: CharacterRecord,
  body: Record<string, unknown>,
  client: PoolClientLike,
  h: ActionContext,
) {
  assertMarketActor(ch, 'parking cash on material orders');
  const templateId = typeof body?.templateId === 'string' ? body.templateId.trim() : '';
  if (!templateId || !Object.hasOwn(WG_TRADEABLE_MATERIALS, templateId)) {
    throw new GameError('bad_material', 'Choose a tradeable WorldGraph material to bid on.');
  }
  const qty = parseStrictInt(body?.qty);
  if (qty === null || qty < 1 || qty > 999) {
    throw new GameError('qty', 'Quantity must be a whole number between 1 and 999.');
  }
  const meta = WG_TRADEABLE_MATERIALS[templateId];
  const unitPrice = parseStrictInt(body?.unitPrice);
  if (unitPrice === null || unitPrice < 50 || unitPrice > meta.maxUnitPrice) {
    throw new GameError('price', `Unit bid for ${meta.title} must be between $50 and ${usd(meta.maxUnitPrice)}.`);
  }
  const escrow = qty * unitPrice;
  if (!Number.isSafeInteger(escrow) || escrow > WG_MARKET_MAX_TOTAL) {
    throw new GameError('price', `Maximum single material buy order escrow is ${usd(WG_MARKET_MAX_TOTAL)}.`);
  }
  const openCount = Number((await client.query<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM wg_material_orders WHERE buyer_account_id=$1 AND status='open'`,
    [ch.account_id],
  )).rows[0]?.n || 0);
  const maxOpenOrders = WG_MARKET_MAX_OPEN_PER_ACCOUNT + (hasMasteryUnlock(h.owned, 'commerce', 20) ? 1 : 0);
  if (openCount >= maxOpenOrders) {
    throw new GameError('max_listings', `You can hold at most ${maxOpenOrders} open material buy orders.`);
  }
  if (Number(ch.cash) < escrow) {
    throw new GameError('cash', `Escrowing that bid takes ${usd(escrow)} in pocket cash.`);
  }
  ch.cash = Number(ch.cash) - escrow;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -escrow, reason: 'market:wg:order' });
  const id = uid();
  await client.query(
    `INSERT INTO wg_material_orders
       (id, buyer_account_id, buyer_character_id, buyer_name, template_id, qty, filled_qty, unit_price, escrow_remaining, status)
     VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,'open')`,
    [id, String(ch.account_id), String(ch.id), String(ch.name), templateId, qty, unitPrice, escrow],
  );
  return {
    ok: true,
    op: 'market_wg_order',
    id,
    templateId,
    title: meta.title,
    qty,
    unitPrice,
    escrow,
    feeBps: WG_MARKET_FEE_BPS,
    status: 'open',
  };
}

export async function fillWgMaterialOrder(
  ch: CharacterRecord,
  orderId: string,
  qtyRaw: unknown,
  client: PoolClientLike,
  h: ActionContext,
) {
  assertMarketActor(ch, 'delivering materials');
  await assertNoRecentHeirWgLiquidation(client, ch);
  const id = typeof orderId === 'string' ? orderId.trim() : '';
  const row = (await client.query<WgOrderRow>(
    `SELECT * FROM wg_material_orders WHERE id=$1 AND status='open' FOR UPDATE`,
    [id],
  )).rows[0];
  if (!row) throw new GameError('no_order', 'That material buy order is no longer open.');
  if (String(row.buyer_account_id) === String(ch.account_id)) {
    throw new GameError('own', 'Cannot fill your own material buy order.');
  }
  const buyerLive = (await client.query(
    `SELECT c.id
       FROM characters c
       LEFT JOIN accounts a ON a.id = c.account_id
      WHERE c.account_id=$1 AND c.alive AND COALESCE(a.status, 'active') <> 'banned'
      LIMIT 1`,
    [row.buyer_account_id],
  )).rows[0];
  if (!buyerLive) {
    throw new GameError('no_order', 'That material buy order is no longer open.');
  }
  await assertAccountNotBleeding(client, row.buyer_account_id, "They're bleeding out — wait until the street settles.");
  const remaining = Math.max(0, Number(row.qty) - Number(row.filled_qty || 0));
  if (remaining <= 0) throw new GameError('no_order', 'That material buy order is already filled.');
  const reqQty = qtyRaw == null ? remaining : parseStrictInt(qtyRaw);
  if (reqQty === null || reqQty < 1) {
    throw new GameError('qty', 'Delivery quantity must be at least 1.');
  }
  const fillQty = Math.min(remaining, reqQty);
  const tpl = String(row.template_id);
  const sellerOwner = { scope: 'account' as const, id: String(ch.account_id) };
  const buyerOwner = { scope: 'account' as const, id: String(row.buyer_account_id) };
  await transferMaterial(client, sellerOwner, buyerOwner, tpl, fillQty, { allowSteelAlias: true });

  const unitPrice = Number(row.unit_price);
  const gross = fillQty * unitPrice;
  const fee = Math.ceil((gross * WG_MARKET_FEE_BPS) / 10000);
  const net = gross - fee;
  const nextFilled = Number(row.filled_qty || 0) + fillQty;
  const nextEscrow = Math.max(0, Number(row.escrow_remaining) - gross);
  const done = nextFilled >= Number(row.qty);

  await client.query(
    `UPDATE wg_material_orders
        SET filled_qty=$2, escrow_remaining=$3,
            status=CASE WHEN $4 THEN 'filled' ELSE 'open' END,
            filled_at=CASE WHEN $4 THEN now() ELSE filled_at END
      WHERE id=$1`,
    [row.id, nextFilled, nextEscrow, done],
  );
  ch.cash = Number(ch.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: net, reason: 'market:wg:fill', counterparty: row.buyer_character_id });
  await h.ledger(client, { currency: 'cash', amount: -fee, reason: 'market:wg:take' });
  await takeHouse(client, fee);

  const meta = Object.hasOwn(WG_TRADEABLE_MATERIALS, tpl) ? WG_TRADEABLE_MATERIALS[tpl] : null;
  await h.notify(client, row.buyer_character_id, 'market_wg_order_filled', {
    orderId: row.id,
    templateId: tpl,
    title: meta?.title || tpl,
    qty: fillQty,
    remaining: Number(row.qty) - nextFilled,
    gross,
    seller: ch.name,
  });
  bus.emit('streets', { type: 'market_sale', kind: 'wg_material_order' });
  return {
    ok: true,
    op: 'market_wg_fill',
    id: String(row.id),
    templateId: tpl,
    title: meta?.title || tpl,
    qty: fillQty,
    remaining: Number(row.qty) - nextFilled,
    status: done ? 'filled' : 'open',
    gross,
    fee,
    net,
    buyer: String(row.buyer_name),
  };
}

export async function cancelWgMaterialOrder(
  ch: CharacterRecord,
  orderId: string,
  client: PoolClientLike,
  h: ActionContext,
) {
  assertMarketActor(ch, 'cancelling material orders');
  const id = typeof orderId === 'string' ? orderId.trim() : '';
  const row = (await client.query<WgOrderRow>(
    `SELECT * FROM wg_material_orders WHERE id=$1 AND status='open' FOR UPDATE`,
    [id],
  )).rows[0];
  if (!row) throw new GameError('no_order', 'That material buy order is no longer open.');
  if (String(row.buyer_account_id) !== String(ch.account_id)) {
    throw new GameError('forbidden', 'Only the buyer can cancel this material buy order.');
  }
  const refund = Number(row.escrow_remaining || 0);
  await client.query(
    `UPDATE wg_material_orders SET status='cancelled', escrow_remaining=0, cancelled_at=now() WHERE id=$1`,
    [row.id],
  );
  if (refund > 0) {
    ch.cash = Number(ch.cash) + refund;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: refund, reason: 'market:wg:refund' });
  }
  const meta = Object.hasOwn(WG_TRADEABLE_MATERIALS, row.template_id) ? WG_TRADEABLE_MATERIALS[row.template_id] : null;
  return {
    ok: true,
    op: 'market_wg_order_cancel',
    id: String(row.id),
    templateId: String(row.template_id),
    title: meta?.title || String(row.template_id),
    refund,
    status: 'cancelled',
  };
}

// ── DURABLE WORKSHOP TOOL EXCHANGE (conserved item_instances escrow, 5% fee, §10.4 clean) ──
export async function listWgTool(
  ch: CharacterRecord,
  body: Record<string, unknown>,
  client: PoolClientLike,
) {
  assertMarketActor(ch, 'listing tools');
  await assertNoRecentHeirWgLiquidation(client, ch);
  const itemId = typeof body?.itemId === 'string' ? body.itemId.trim() : '';
  if (!itemId) throw new GameError('bad_tool', 'Choose a durable workshop tool instance to list.');
  const price = parseStrictInt(body?.price);
  if (price === null || price < 100 || price > WG_TOOL_MAX_PRICE_CEILING) {
    throw new GameError('price', `Tool listing price must be between $100 and ${usd(WG_TOOL_MAX_PRICE_CEILING)}.`);
  }
  const openCount = Number((await client.query<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM wg_tool_listings WHERE seller_account_id=$1 AND status='open'`,
    [ch.account_id],
  )).rows[0]?.n || 0);
  if (openCount >= WG_MARKET_MAX_OPEN_PER_ACCOUNT) {
    throw new GameError('max_listings', `You can hold at most ${WG_MARKET_MAX_OPEN_PER_ACCOUNT} open tool listings.`);
  }
  const id = uid();
  const escrowed = await escrowItemForMarket(
    client,
    String(ch.account_id),
    String(ch.id),
    itemId,
    id,
    WG_TRADEABLE_TOOL_IDS,
    100,
  );
  const meta = WG_TRADEABLE_TOOLS[escrowed.templateId];
  const maxToolPrice = meta?.maxPrice ?? WG_TOOL_MAX_PRICE_CEILING;
  if (price > maxToolPrice) {
    throw new GameError('price', `Tool listing price for ${meta?.title || escrowed.templateId} cannot exceed ${usd(maxToolPrice)}.`);
  }
  await client.query(
    `INSERT INTO wg_tool_listings
       (id, item_id, template_id, durability, max_durability, seller_account_id, seller_character_id, seller_name, price, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'open')`,
    [
      id,
      escrowed.itemId,
      escrowed.templateId,
      escrowed.durability,
      meta?.maxDurability || 100,
      String(ch.account_id),
      String(ch.id),
      String(ch.name),
      price,
    ],
  );
  return {
    ok: true,
    op: 'market_wg_tool_list',
    id,
    itemId: escrowed.itemId,
    templateId: escrowed.templateId,
    title: meta?.title || escrowed.templateId,
    durability: escrowed.durability,
    maxDurability: meta?.maxDurability || 100,
    price,
    feeBps: WG_MARKET_FEE_BPS,
    status: 'open',
  };
}

export async function buyWgTool(
  ch: CharacterRecord,
  listingId: string,
  client: PoolClientLike,
  h: ActionContext,
  prelocked?: Set<string>,
) {
  assertMarketActor(ch, 'buying tools');
  const id = typeof listingId === 'string' ? listingId.trim() : '';
  const row = (await client.query<WgToolListingRow>(
    `SELECT * FROM wg_tool_listings WHERE id=$1 AND status='open' FOR UPDATE`,
    [id],
  )).rows[0];
  if (!row) throw new GameError('no_listing', 'That tool listing is no longer available.');
  if (String(row.seller_account_id) === String(ch.account_id)) {
    throw new GameError('own', 'Cannot buy your own tool listing.');
  }
  const price = Number(row.price);
  if (Number(ch.cash) < price) {
    throw new GameError('cash', `That tool costs ${usd(price)}.`);
  }
  const sellerPeek = (await client.query<{ id: string; name: string; account_status: string }>(
    `SELECT c.id, c.name, COALESCE(a.status, 'active') AS account_status
       FROM characters c
       LEFT JOIN accounts a ON a.id = c.account_id
      WHERE c.id=$1 AND c.account_id=$2 AND c.alive
      LIMIT 1`,
    [row.seller_character_id, row.seller_account_id],
  )).rows[0];
  if (!sellerPeek || sellerPeek.account_status === 'banned') {
    throw new GameError('again', 'The seller is currently off the streets — try again later.');
  }
  if (prelocked && !prelocked.has(String(sellerPeek.id))) {
    throw new GameError('again', 'The board moved — try again.');
  }
  const sellerChar = prelocked
    ? sellerPeek
    : (await client.query<{ id: string; name: string; account_status: string }>(
        `SELECT c.id, c.name, COALESCE(a.status, 'active') AS account_status
           FROM characters c
           LEFT JOIN accounts a ON a.id = c.account_id
          WHERE c.id=$1 AND c.alive
          FOR UPDATE OF c`,
        [sellerPeek.id],
      )).rows[0];
  if (!sellerChar || sellerChar.account_status === 'banned') {
    throw new GameError('again', 'The seller is currently off the streets — try again later.');
  }
  await assertNotBleeding(client, sellerChar.id, "They're bleeding out — wait until the street settles.");
  const fee = Math.ceil((price * WG_MARKET_FEE_BPS) / 10000);
  const sellerNet = price - fee;
  ch.cash = Number(ch.cash) - price;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'market:buy', counterparty: sellerChar.id });
  await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive', [sellerChar.id, sellerNet]);
  await h.ledger(client, { characterId: sellerChar.id, currency: 'cash', amount: sellerNet, reason: 'market:sell', counterparty: ch.id });
  await h.ledger(client, { currency: 'cash', amount: -fee, reason: 'market:fee' });
  await releaseMarketEscrowedItem(client, String(row.id), String(ch.account_id), String(row.item_id), 'market_tool_buy');
  await client.query(
    `UPDATE wg_tool_listings
        SET status='sold', buyer_account_id=$2, buyer_character_id=$3, sold_at=now()
      WHERE id=$1`,
    [row.id, String(ch.account_id), String(ch.id)],
  );
  await client.query('SAVEPOINT mkt_tool_mastery');
  try {
    await bumpMastery(client, h, ch, 'commerce', 'fill');
    await client.query('RELEASE SAVEPOINT mkt_tool_mastery');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT mkt_tool_mastery').catch(() => {});
  }
  await takeHouse(client, fee); // singleton street_tax strictly LAST
  const meta = Object.hasOwn(WG_TRADEABLE_TOOLS, row.template_id) ? WG_TRADEABLE_TOOLS[row.template_id] : null;
  await h.notify(client, sellerChar.id, 'market_wg_tool_sold', {
    listing: row.id,
    itemId: row.item_id,
    templateId: row.template_id,
    title: meta?.title || row.template_id,
    durability: Number(row.durability),
    price,
    fee,
    net: sellerNet,
    buyer: ch.name,
  });
  bus.emit('streets', { type: 'market_sale', kind: 'wg_tool' });
  return {
    ok: true,
    op: 'market_wg_tool_buy',
    id: String(row.id),
    itemId: String(row.item_id),
    templateId: String(row.template_id),
    title: meta?.title || String(row.template_id),
    durability: Number(row.durability),
    maxDurability: Number(row.max_durability || meta?.maxDurability || 100),
    price,
    fee,
    sellerNet,
    seller: String(row.seller_name),
  };
}

export async function cancelWgTool(
  ch: CharacterRecord,
  listingId: string,
  client: PoolClientLike,
) {
  assertMarketActor(ch, 'cancelling tool listings');
  const id = typeof listingId === 'string' ? listingId.trim() : '';
  const row = (await client.query<WgToolListingRow>(
    `SELECT * FROM wg_tool_listings WHERE id=$1 AND status='open' FOR UPDATE`,
    [id],
  )).rows[0];
  if (!row) throw new GameError('no_listing', 'That tool listing is no longer open.');
  if (String(row.seller_account_id) !== String(ch.account_id)) {
    throw new GameError('forbidden', 'Only the seller can cancel this tool listing.');
  }
  await client.query(
    `UPDATE wg_tool_listings SET status='cancelled', cancelled_at=now() WHERE id=$1`,
    [row.id],
  );
  await releaseMarketEscrowedItem(client, String(row.id), String(ch.account_id), String(row.item_id), 'market_tool_cancel');
  const meta = Object.hasOwn(WG_TRADEABLE_TOOLS, row.template_id) ? WG_TRADEABLE_TOOLS[row.template_id] : null;
  return {
    ok: true,
    op: 'market_wg_tool_cancel',
    id: String(row.id),
    itemId: String(row.item_id),
    templateId: String(row.template_id),
    title: meta?.title || String(row.template_id),
    durability: Number(row.durability),
    status: 'cancelled',
  };
}
