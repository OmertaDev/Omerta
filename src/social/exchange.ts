import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The escrowed Exchange (§5.4) — cb and ammo listed between players.
import { GameError, assertStreetActor } from '../game.ts';
import { CONSUMABLES, usd } from '../rules.ts';
import { takeHouse, uid } from './shared.ts';

// ═══════════════════ THE EXCHANGE (§5.4 — escrowed order book) ═══════════════════
const KIND_OK = ['cb', 'ammo', 'item'];
const MAX_EXCHANGE_LISTINGS = 10;
const EXCHANGE_MAX_UNIT_PRICE_AMMO = 250;
const EXCHANGE_MAX_UNIT_PRICE_CB = 10_000;
const EXCHANGE_ITEM_PRICE_MULT = 5;
const EXCHANGE_ITEM_PRICE_FLOOR_CAP = 2_000;

function parseStrictPositiveInt(raw: DomainValue): number | null {
  if (typeof raw === 'boolean' || Array.isArray(raw) || (typeof raw !== 'number' && typeof raw !== 'string')) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function maxExchangeUnitPriceOf(kind: DomainValue, itemDef: DomainValue): number {
  if (kind === 'ammo') return EXCHANGE_MAX_UNIT_PRICE_AMMO;
  if (kind === 'cb') return EXCHANGE_MAX_UNIT_PRICE_CB;
  return Math.max(EXCHANGE_ITEM_PRICE_FLOOR_CAP, Math.floor(Number(itemDef?.cost || 200) * EXCHANGE_ITEM_PRICE_MULT));
}

const lotName = (kind: DomainValue, itemId: DomainValue) => kind === 'ammo' ? 'rounds'
  : kind === 'cb' ? 'crates'
  : (CONSUMABLES.find((c: DomainValue) => c.id === itemId)?.name || itemId);

export async function listItem(ch: CharacterRecord, kind: DomainValue, itemId: DomainValue, qty: DomainValue, unitPrice: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No dealing on the Exchange from lockup.',
    safe: 'No listing on the Exchange from a safehouse — come out first.',
    witpro: "You're in protective custody — keep off the Exchange.",
    hosp: 'Finish recovering before listing on the Exchange.',
  } });
  if (!KIND_OK.includes(kind)) throw new GameError('bad_kind', 'Sellable: cb, ammo, item. Product moves on the street, not the board.');
  const n = parseStrictPositiveInt(qty);
  if (n === null) throw new GameError('qty', 'Say how many you are selling.');
  const itemDef = kind === 'item' ? CONSUMABLES.find((c: DomainValue) => c.id === itemId) : null;
  if (kind === 'item' && !itemDef) throw new GameError('bad_item', 'No such item.');
  const maxUnitPrice = maxExchangeUnitPriceOf(kind, itemDef);
  const price = parseStrictPositiveInt(unitPrice);
  if (price === null || price > maxUnitPrice || !Number.isSafeInteger(price * n)) {
    throw new GameError('price', `Unit price must be between $1 and ${usd(maxUnitPrice)} for ${lotName(kind, itemId)}.`);
  }
  const openCount = Number((await client.query<{ n: string | number }>(
    'SELECT COUNT(*)::int AS n FROM listings WHERE seller_character=$1',
    [ch.id],
  )).rows[0]?.n || 0);
  if (openCount >= MAX_EXCHANGE_LISTINGS) {
    throw new GameError('max_listings', `You can hold at most ${MAX_EXCHANGE_LISTINGS} active listings on the Exchange.`);
  }
  const have = kind === 'cb' ? Number(ch.cb) : kind === 'ammo' ? Number(ch.ammo) : (h.owned.items[itemId] || 0);
  if (have < n) throw new GameError('short', "You can't sell what you don't have.");
  if (kind === 'cb') { ch.cb = Number(ch.cb) - n; }
  else if (kind === 'ammo') { ch.ammo = Number(ch.ammo) - n; }
  else {
    const left = (h.owned.items[itemId] || 0) - n;
    h.owned.items[itemId] = left;
    await client.query('DELETE FROM character_items WHERE character_id=$1 AND item_id=$2', [ch.id, itemId]);
    if (left > 0) await client.query('INSERT INTO character_items (character_id, item_id, qty) VALUES ($1,$2,$3)', [ch.id, itemId, left]);
  }
  const id = uid();
  await client.query('INSERT INTO listings (id, seller_character, item_kind, item_id, qty, unit_price) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, ch.id, kind, kind === 'item' ? itemId : kind, n, price]);
  return { ok: true, exchange: 'listed', listingId: id, kind, qty: n, unitPrice: price, total: price * n, itemName: lotName(kind, itemId) };
}

export async function cancelListing(ch: CharacterRecord, listingId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No pulling Exchange listings from lockup.',
    safe: 'No pulling Exchange listings from a safehouse — come out first.',
    witpro: "You're in protective custody — keep off the Exchange.",
    hosp: 'Finish recovering before pulling Exchange listings.',
  } });
  const l = (await client.query('SELECT * FROM listings WHERE id=$1 FOR UPDATE', [listingId])).rows[0];
  if (!l || l.seller_character !== ch.id) throw new GameError('no_listing', 'Not your listing.');
  await client.query('DELETE FROM listings WHERE id=$1', [listingId]);
  await returnEscrow(ch, l, client, h);
  return { ok: true, exchange: 'pulled', kind: l.item_kind, qty: Number(l.qty), itemName: lotName(l.item_kind, l.item_id) };
}

async function returnEscrow(ch: CharacterRecord, l: DomainValue, client: PoolClientLike, h: ActionContext) {
  const n = Number(l.qty);
  if (l.item_kind === 'cb') { ch.cb = Number(ch.cb) + n; }
  else if (l.item_kind === 'ammo') { ch.ammo = Number(ch.ammo) + n; }
  else {
    const cur = (await client.query('SELECT qty FROM character_items WHERE character_id=$1 AND item_id=$2', [ch.id, l.item_id])).rows[0];
    const total = Number(cur?.qty || 0) + n;
    await client.query('DELETE FROM character_items WHERE character_id=$1 AND item_id=$2', [ch.id, l.item_id]);
    await client.query('INSERT INTO character_items (character_id, item_id, qty) VALUES ($1,$2,$3)', [ch.id, l.item_id, total]);
    h.owned.items[l.item_id] = total;
  }
}

export async function buyListing(ch: CharacterRecord, seller: DomainValue, client: PoolClientLike, h: ActionContext, listingId: DomainValue) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No buying on the Exchange from lockup.',
    safe: 'No buying on the Exchange from a safehouse — come out first.',
    witpro: "You're in protective custody — keep off the Exchange.",
    hosp: 'Finish recovering before buying on the Exchange.',
  } });
  const l = (await client.query('SELECT * FROM listings WHERE id=$1 FOR UPDATE', [listingId])).rows[0];
  if (!l) throw new GameError('gone', 'Too slow — someone else took that lot.');
  if (l.seller_character !== seller.id) throw new GameError('bad_seller', 'Listing/seller mismatch.');
  const total = Number(l.unit_price) * Number(l.qty);
  if (Number(ch.cash) < total) throw new GameError('cash', `That lot costs ${usd(total)}.`);
  const fee = Math.ceil(total * 0.01), tax = Math.ceil(total * 0.01);
  const net = Math.max(0, total - fee - tax);
  const poolTax = Math.min(tax, total - net);
  await client.query('DELETE FROM listings WHERE id=$1', [listingId]);
  ch.cash = Number(ch.cash) - total;
  seller.cash = Number(seller.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -total, reason: 'exchange:buy', counterparty: seller.id });
  await h.ledger(client, { characterId: seller.id, currency: 'cash', amount: net, reason: 'exchange:sale', counterparty: ch.id });
  await takeHouse(client, poolTax);
  const n = Number(l.qty);
  if (l.item_kind === 'cb') { ch.cb = Number(ch.cb) + n; }
  else if (l.item_kind === 'ammo') { ch.ammo = Number(ch.ammo) + n; }
  else {
    const cur = (await client.query('SELECT qty FROM character_items WHERE character_id=$1 AND item_id=$2', [ch.id, l.item_id])).rows[0];
    const totalQty = Number(cur?.qty || 0) + n;
    await client.query('DELETE FROM character_items WHERE character_id=$1 AND item_id=$2', [ch.id, l.item_id]);
    await client.query('INSERT INTO character_items (character_id, item_id, qty) VALUES ($1,$2,$3)', [ch.id, l.item_id, totalQty]);
    h.owned.items[l.item_id] = totalQty;
  }
  await h.bumpDaily(client, ch.id, 'trade');
  await h.notify(client, seller.id, 'sale', { what: `${n}× ${l.item_id}`, amt: net, to: ch.name });
  return { ok: true, exchange: 'bought', qty: n, paid: total, kind: l.item_kind, itemName: lotName(l.item_kind, l.item_id) };
}

