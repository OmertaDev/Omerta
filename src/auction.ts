import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE AUCTION HOUSE ("the sit-down") — the COMPETITIVE, RECURRING $OMR sink. Weekly server-drawn lots
import crypto from 'node:crypto';
import { GameError, assertAccountNotBleeding, assertNotBleeding, assertStreetActor, bus, ledger, notify } from './game.ts';
import { AUCTION, CASH_AUCTION, activeGearOf, auctionLotsOf, cashAuctionCycleOf, cashAuctionLotOf, gearOf, houseAgentSqlCondition, weekOf, collectionSetsOf, collectorRankOf, hospitalized, jailed, safeHoused, usd, witproActive } from './rules.ts';
import { spendOmr } from './vanity.ts';
import { bumpPrestige, estateBonusesOf, patronOfSeason } from './estate.ts';
import { grantHotLootItem, pickHotLootItemFromRoll } from './hotloot.ts';

function parseStrictInt(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? n : null;
    }
  }
  return null;
}

function mapAuctionLot(l: DomainValue, byLot: Record<string, DomainValue>, accountId: DomainValue) {
  const r = byLot[l.id];
  const bid = r ? Number(r.current_bid) : 0;
  const minNext = bid > 0 ? Math.ceil(bid * (1 + AUCTION.MIN_RAISE_BPS / 10000)) : l.min;
  return {
    id: l.id, name: l.name, serial: l.serial, blurb: l.blurb, minBid: l.min, rarity: l.rarity || null,
    currentBid: bid, minNext, youLead: !!(r && r.bidder === accountId), status: r?.status || 'open',
  };
}

function mapConsignmentLot(c: DomainValue, accountId: DomainValue) {
  const bid = Number(c.current_bid);
  return {
    id: c.id,
    gearId: c.gear_id || null,
    name: c.name,
    serial: c.serial,
    currentBid: bid,
    minNext: bid > 0 ? Math.ceil(bid * (1 + AUCTION.CONSIGN.MIN_RAISE_BPS / 10000)) : AUCTION.CONSIGN.MIN_RESERVE,
    reserveMet: c.bidder ? bid >= Number(c.reserve) : false,
    youLead: c.bidder === accountId,
    mine: c.seller_account === accountId,
    closesSeconds: Math.max(0, Math.ceil((new Date(c.closes_at).getTime() - Date.now()) / 1000)),
  };
}

export async function auctionBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const week = weekOf();
  const lots = auctionLotsOf(week);
  const rows = (await client.query("SELECT lot_id, current_bid, bidder, status FROM auctions WHERE week=$1", [week])).rows;
  const byLot = Object.fromEntries(rows.map((r: DomainValue) => [r.lot_id, r]));
  const board = lots.map((l: DomainValue) => mapAuctionLot(l, byLot, ch.account_id));
  const winRows = (await client.query('SELECT lot_id, archetype, name, serial, price, listed, won_at FROM auction_wins WHERE account_id=$1 ORDER BY won_at DESC', [ch.account_id])).rows;
  const wins = winRows.map((w: DomainValue) => ({ lot: w.lot_id, name: w.name, serial: w.serial, price: Math.floor(Number(w.price)),
    archetype: w.archetype, listed: !!w.listed }));
  const consignments = (await client.query(
    "SELECT id, seller_account, gear_id, name, serial, reserve, current_bid, bidder, closes_at FROM auction_consignments WHERE status='live' ORDER BY closes_at")).rows
    .map((c: DomainValue) => mapConsignmentLot(c, ch.account_id));
  const sunk = Number(h.acct?.prestige_sunk || 0);
  return { week, closesInSeconds: Math.max(0, (week + 1) * 7 * 86400 - Math.floor(Date.now() / 1000)),
    lots: board, wins, consignments, sets: collectionSetsOf(winRows), patron: await patronOfSeason(client),
    collector: { sunk: Math.floor(sunk), rank: collectorRankOf(sunk).name, seasonSunk: Math.floor(Number(h.acct?.season_sunk || 0)) },
    consign: AUCTION.CONSIGN, omr: Number(h.acct.omr || 0) };
}

export async function bidAuction(
  ch: CharacterRecord,
  lotId: DomainValue,
  amount: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelockedAccounts?: Set<string>,
) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No dealing from a cell.',
    safe: 'No bidding at the sit-down from a safehouse — come out first.',
    witpro: "You're in protective custody — keep away from the sit-down.",
    hosp: 'Finish recovering before bidding at the sit-down.',
  } });
  await assertNotBleeding(client, ch.id, "You're bleeding out — get patched up before bidding at the sit-down.");
  const week = weekOf();
  const lot = auctionLotsOf(week).find((l: DomainValue) => l.id === lotId);
  if (!lot) throw new GameError('lot', "That lot isn't on this week's block.");
  const amt = parseStrictInt(amount);
  if (amt === null || amt <= 0) throw new GameError('amount', 'Name a real number.');
  await client.query(
    `INSERT INTO auctions (lot_id, week, archetype, current_bid, bidder)
     VALUES ($1,$2,$3,0,NULL) ON CONFLICT (lot_id) DO NOTHING`,
    [lotId, week, lot.archetype],
  );
  // Pre-read current bidder and lock involved account_persistent rows in canonical sorted order
  // when not already pre-locked via withCharacter({ beforeCharacterLock }).
  let preBidder: string | null = null;
  if (!prelockedAccounts) {
    const preRow = (await client.query('SELECT bidder FROM auctions WHERE lot_id=$1', [lotId])).rows[0];
    preBidder = preRow?.bidder || null;
    if (preBidder && preBidder !== ch.account_id) {
      for (const acctId of [String(ch.account_id), String(preBidder)].sort()) {
        await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [acctId]);
      }
    }
  }
  const row = (await client.query('SELECT * FROM auctions WHERE lot_id=$1 FOR UPDATE', [lotId])).rows[0];
  if (row && row.status !== 'live') throw new GameError('closed', 'That lot already went under the hammer.');
  if (row?.bidder && row.bidder !== ch.account_id
    && (prelockedAccounts ? !prelockedAccounts.has(String(row.bidder)) : row.bidder !== preBidder)) {
    throw new GameError('contention', 'Another bid just landed on that lot — try again.');
  }
  const curBid = row ? Number(row.current_bid) : 0;
  const curBidder = row ? row.bidder : null;
  const minBid = curBidder ? Math.ceil(curBid * (1 + AUCTION.MIN_RAISE_BPS / 10000)) : lot.min;
  if (amt < minBid) throw new GameError('low', `The bid to beat is ${minBid} $OMR.`);
  const need = curBidder === ch.account_id ? Math.max(0, amt - curBid) : amt;
  if (Number(h.acct.omr) < need) throw new GameError('omr', `You're ${need - Math.floor(Number(h.acct.omr))} $OMR short.`);
  h.acct.omr = Number(h.acct.omr) - amt;
  await ledger(client, { accountId: ch.account_id, currency: 'omr', amount: -amt, reason: 'auction:bid' });
  if (curBidder && curBid > 0) {
    if (curBidder === ch.account_id) h.acct.omr = Number(h.acct.omr) + curBid;
    else {
      await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [curBidder, curBid]);
      const ob = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [curBidder])).rows[0];
      if (ob) await notify(client, ob.id, 'outbid', { name: lot.name, by: amt });
    }
    await ledger(client, { accountId: curBidder, currency: 'omr', amount: curBid, reason: 'auction:refund' });
  }
  await client.query('UPDATE auctions SET current_bid=$2, bidder=$3 WHERE lot_id=$1', [lotId, amt, ch.account_id]);
  await h.track(client, ch.account_id, 'auction_bid', { lot: lotId, amt });
  return { ok: true, lot: lotId, name: lot.name, bid: amt,
    minNext: Math.ceil(amt * (1 + AUCTION.MIN_RAISE_BPS / 10000)), youLead: true };
}

export async function refundOpenAuctionBidsAtDeath(client: PoolClientLike, accountId: DomainValue, acct: DomainValue) {
  const liveAucs = (await client.query(
    "SELECT lot_id, current_bid FROM auctions WHERE status='live' AND week >= $2 AND bidder=$1 AND current_bid > 0 ORDER BY lot_id FOR UPDATE",
    [accountId, weekOf()],
  )).rows;
  let refunded = 0;
  for (const a of liveAucs) {
    const bid = Number(a.current_bid || 0);
    await client.query('UPDATE auctions SET current_bid=0, bidder=NULL WHERE lot_id=$1', [a.lot_id]);
    if (bid > 0) {
      acct.omr = Number(acct.omr) + bid;
      refunded += bid;
      await ledger(client, { accountId, currency: 'omr', amount: bid, reason: 'auction:refund' });
    }
  }
  const liveCons = (await client.query(
    "SELECT id, current_bid FROM auction_consignments WHERE status='live' AND (closes_at > now() OR current_bid < reserve) AND bidder=$1 AND current_bid > 0 ORDER BY id FOR UPDATE",
    [accountId],
  )).rows;
  for (const c of liveCons) {
    const bid = Number(c.current_bid || 0);
    await client.query('UPDATE auction_consignments SET current_bid=0, bidder=NULL WHERE id=$1', [c.id]);
    if (bid > 0) {
      acct.omr = Number(acct.omr) + bid;
      refunded += bid;
      await ledger(client, { accountId, currency: 'omr', amount: bid, reason: 'auction:refund' });
    }
  }
  return refunded;
}

export async function sweepAuctions(pool: DbPool) {
  const cur = weekOf();
  const due = (await pool.query("SELECT lot_id FROM auctions WHERE status='live' AND week < $1 ORDER BY lot_id", [cur])).rows;
  let settled = 0, burned = 0;
  for (const { lot_id } of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const preRow = (await client.query("SELECT bidder FROM auctions WHERE lot_id=$1 AND status='live'", [lot_id])).rows[0];
      if (!preRow) { await client.query('ROLLBACK'); continue; }
      if (preRow.bidder) {
        await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [preRow.bidder]);
      }
      const row = (await client.query("SELECT * FROM auctions WHERE lot_id=$1 AND status='live' FOR UPDATE", [lot_id])).rows[0];
      if (!row || row.bidder !== preRow.bidder) { await client.query('ROLLBACK'); continue; }
      const bid = Number(row.current_bid);
      if (row.bidder && bid > 0) {
        const bidderStatus = (await client.query('SELECT status FROM accounts WHERE id=$1', [row.bidder])).rows[0]?.status;
        const bidderBanned = String(bidderStatus || 'active') === 'banned';
        const lot = auctionLotsOf(row.week).find((l: DomainValue) => l.id === lot_id) || { name: row.archetype, serial: '' };
        await ledger(client, { accountId: row.bidder, currency: 'omr', amount: -bid, reason: 'auction:win' });
        if (!bidderBanned) {
          const winEstate = await estateBonusesOf(client, String(row.bidder));
          const prestigeCredit = Math.round(bid * Math.max(1, Number(winEstate.marketPrestigeMult || 1)));
          await bumpPrestige(client, row.bidder, prestigeCredit); // THE COLLECTOR legend — the winner sank the bid (+Gallery prestige bonus)
          await client.query('INSERT INTO auction_wins (account_id, lot_id, archetype, name, serial, price) VALUES ($1,$2,$3,$4,$5,$6)',
            [row.bidder, lot_id, row.archetype, lot.name, lot.serial, bid]);
          const wc = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [row.bidder])).rows[0];
          if (wc) await notify(client, wc.id, 'auction_won', { name: lot.name, serial: lot.serial, price: bid });
        }
        burned += bid;
      }
      await client.query("UPDATE auctions SET status='settled' WHERE lot_id=$1", [lot_id]);
      await client.query('COMMIT');
      settled++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepAuctions] lot', lot_id, e?.message || e); } // observability (B-L9): a poison lot no longer settles silently
    finally { client.release(); }
  }
  return { settled, burned };
}

// ══════════ TIER-4 — THE BLOCK (RESALE): PLAYER CONSIGNMENT ══════════

export async function consignTrophy(ch: CharacterRecord, lotId: DomainValue, reserve: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No dealing from a cell.',
    safe: 'No consigning trophies from a safehouse — come out first.',
    witpro: "You're in protective custody — keep away from the sit-down.",
    hosp: 'Finish recovering before consigning trophies.',
  } });
  const res = parseStrictInt(reserve);
  if (res === null || res < AUCTION.CONSIGN.MIN_RESERVE || res > AUCTION.CONSIGN.MAX_RESERVE)
    throw new GameError('reserve', `Set a reserve between ${AUCTION.CONSIGN.MIN_RESERVE} and ${AUCTION.CONSIGN.MAX_RESERVE} $OMR.`);
  const w = (await client.query('SELECT * FROM auction_wins WHERE account_id=$1 AND lot_id=$2 FOR UPDATE', [ch.account_id, lotId])).rows[0];
  if (!w) throw new GameError('not_owned', "That trophy isn't in your collection.");
  if (w.listed) throw new GameError('listed', "That trophy is already on the block.");
  const live = Number((await client.query("SELECT COUNT(*) n FROM auction_consignments WHERE seller_account=$1 AND status='live'", [ch.account_id])).rows[0].n);
  if (live >= AUCTION.CONSIGN.MAX_LIVE) throw new GameError('max_live', `You can only run ${AUCTION.CONSIGN.MAX_LIVE} lots at once.`);
  await spendOmr(client, h, AUCTION.CONSIGN.FEE_OMR, 'auction:consign:fee'); // the listing fee BURNS
  const cEstate = await estateBonusesOf(client, String(ch.account_id));
  await bumpPrestige(client, ch.account_id, Math.round(AUCTION.CONSIGN.FEE_OMR * Math.max(1, Number(cEstate.marketPrestigeMult || 1)))); // the fee counts toward the Collector legend (+Gallery bonus)
  await client.query('UPDATE auction_wins SET listed=true WHERE account_id=$1 AND lot_id=$2', [ch.account_id, lotId]);
  const id = crypto.randomUUID();
  const closesAt = new Date(Date.now() + AUCTION.CONSIGN.MS); // JS-computed (pg-mem interval arithmetic is dicey)
  await client.query(
    `INSERT INTO auction_consignments (id, seller_account, trophy_lot_id, archetype, name, serial, reserve, closes_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, ch.account_id, lotId, w.archetype, w.name, w.serial, res, closesAt]);
  await h.track(client, ch.account_id, 'auction_consign', { lot: lotId, reserve: res });
  return { ok: true, consign: 'listed', id, name: w.name, serial: w.serial, reserve: res, fee: AUCTION.CONSIGN.FEE_OMR,
    closesHours: Math.round(AUCTION.CONSIGN.MS / 3600000) };
}

export async function consignGear(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No dealing from a cell.',
    safe: 'No consigning gear from a safehouse — come out first.',
    witpro: "You're in protective custody — keep away from the sit-down.",
    hosp: 'Finish recovering before consigning gear.',
  } });
  const gearId = String(body?.gearId ?? body?.id ?? '').trim();
  const gSpec = gearOf(gearId);
  if (!gearId || !gSpec) throw new GameError('bad_gear', 'No such gear piece.');
  const res = parseStrictInt(body?.reserve);
  if (res === null || res < AUCTION.CONSIGN.MIN_RESERVE || res > AUCTION.CONSIGN.MAX_RESERVE) {
    throw new GameError('reserve', `Set a reserve between ${AUCTION.CONSIGN.MIN_RESERVE} and ${AUCTION.CONSIGN.MAX_RESERVE} $OMR.`);
  }
  const ag = (await client.query(
    'SELECT * FROM account_gear WHERE account_id=$1 AND gear_id=$2 FOR UPDATE',
    [ch.account_id, gearId],
  )).rows[0];
  if (!ag) throw new GameError('not_owned', "You don't hold that gear piece.");
  if (ag.minted_onchain) throw new GameError('extracted', 'On-chain gear cannot be consigned in the city auction house.');
  if (ag.listed) throw new GameError('listed', 'That gear piece is already on the block.');
  const live = Number((await client.query("SELECT COUNT(*) n FROM auction_consignments WHERE seller_account=$1 AND status='live'", [ch.account_id])).rows[0].n);
  if (live >= AUCTION.CONSIGN.MAX_LIVE) throw new GameError('max_live', `You can only run ${AUCTION.CONSIGN.MAX_LIVE} lots at once.`);

  await spendOmr(client, h, AUCTION.CONSIGN.FEE_OMR, 'auction:consign:fee');
  const gEstate = await estateBonusesOf(client, String(ch.account_id));
  await bumpPrestige(client, ch.account_id, Math.round(AUCTION.CONSIGN.FEE_OMR * Math.max(1, Number(gEstate.marketPrestigeMult || 1))));
  await client.query('UPDATE account_gear SET listed=true WHERE account_id=$1 AND gear_id=$2', [ch.account_id, gearId]);
  if (Array.isArray(h.owned?.gear)) {
    h.owned.gear = h.owned.gear.filter((g: DomainValue) => g !== gearId);
  }
  if (ch.gear_loadout) {
    let scrubbed: string[] | null = null;
    try {
      const parsed = typeof ch.gear_loadout === 'string' ? JSON.parse(ch.gear_loadout) : ch.gear_loadout;
      if (Array.isArray(parsed)) scrubbed = parsed.filter((x: DomainValue) => String(x) !== gearId).map(String);
    } catch { scrubbed = null; }
    if (scrubbed !== null) {
      const nextLoadout = scrubbed.length ? JSON.stringify(scrubbed) : null;
      ch.gear_loadout = nextLoadout;
      await client.query('UPDATE characters SET gear_loadout=$2 WHERE id=$1', [ch.id, nextLoadout]);
    }
  }
  if (h.owned) {
    h.owned.equippedGear = activeGearOf(h.owned.gear || [], ch.gear_loadout, 3);
  }
  const id = crypto.randomUUID();
  const closesAt = new Date(Date.now() + AUCTION.CONSIGN.MS);
  const trophyLotId = 'gear:' + gearId;
  const serial = `${String(gSpec.stat || '').toUpperCase()} +${gSpec.boost}`;
  await client.query(
    `INSERT INTO auction_consignments (id, seller_account, trophy_lot_id, gear_id, archetype, name, serial, reserve, closes_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, ch.account_id, trophyLotId, gearId, 'gear', gSpec.name, serial, res, closesAt],
  );
  await h.track(client, ch.account_id, 'auction_consign', { gearId, reserve: res });
  return {
    ok: true,
    op: 'auction_consign_gear',
    consign: 'listed',
    id,
    gearId,
    name: gSpec.name,
    serial,
    reserve: res,
    fee: AUCTION.CONSIGN.FEE_OMR,
    closesHours: Math.round(AUCTION.CONSIGN.MS / 3600000),
  };
}

export async function bidConsignment(
  ch: CharacterRecord,
  id: DomainValue,
  amount: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelockedAccounts?: Set<string>,
) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No dealing from a cell.',
    safe: 'No bidding at the sit-down from a safehouse — come out first.',
    witpro: "You're in protective custody — keep away from the sit-down.",
    hosp: 'Finish recovering before bidding at the sit-down.',
  } });
  await assertNotBleeding(client, ch.id, "You're bleeding out — get patched up before bidding at the sit-down.");
  const amt = parseStrictInt(amount);
  if (amt === null || amt <= 0) throw new GameError('amount', 'Name a real number.');
  let preBidder: string | null = null;
  if (!prelockedAccounts) {
    const preRow = (await client.query('SELECT bidder FROM auction_consignments WHERE id=$1', [id])).rows[0];
    preBidder = preRow?.bidder || null;
    if (preBidder && preBidder !== ch.account_id) {
      for (const acctId of [String(ch.account_id), String(preBidder)].sort()) {
        await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [acctId]);
      }
    }
  }
  const row = (await client.query('SELECT * FROM auction_consignments WHERE id=$1 FOR UPDATE', [id])).rows[0];
  if (!row) throw new GameError('lot', "That lot isn't on the block.");
  if (row.status !== 'live' || new Date(row.closes_at) <= new Date()) throw new GameError('closed', 'That lot already closed.');
  if (row.bidder && row.bidder !== ch.account_id
    && (prelockedAccounts ? !prelockedAccounts.has(String(row.bidder)) : row.bidder !== preBidder)) {
    throw new GameError('contention', 'Another bid just landed on that lot — try again.');
  }
  if (row.seller_account === ch.account_id) throw new GameError('own', "You can't bid on your own consignment.");
  await assertAccountNotBleeding(client, row.seller_account, "The consignor is bleeding out — wait until the street settles.");
  const sellerCohortRow = (await client.query(
    `SELECT ap.agent_flag, COALESCE(a.status, 'active') AS account_status
       FROM account_persistent ap
       LEFT JOIN accounts a ON a.id = ap.account_id
      WHERE ap.account_id=$1`,
    [row.seller_account],
  )).rows[0];
  if (sellerCohortRow?.account_status === 'banned') {
    throw new GameError('closed', 'That lot is no longer available.');
  }
  if (Boolean(sellerCohortRow?.agent_flag) !== Boolean(h.acct?.agent_flag)) {
    throw new GameError('agent_market', 'Consignment auctions cannot settle across Human and Agent cohorts.');
  }
  if (row.gear_id) {
    const hasGear = (await client.query('SELECT 1 FROM account_gear WHERE account_id=$1 AND gear_id=$2', [ch.account_id, row.gear_id])).rows[0];
    if (hasGear) throw new GameError('owned', 'You already hold that gear piece.');
  }
  const curBid = Number(row.current_bid), curBidder = row.bidder;
  const minBid = curBidder ? Math.ceil(curBid * (1 + AUCTION.CONSIGN.MIN_RAISE_BPS / 10000)) : Math.max(AUCTION.CONSIGN.MIN_RESERVE, 1);
  if (amt < minBid) throw new GameError('low', `The bid to beat is ${minBid} $OMR.`);
  const need = curBidder === ch.account_id ? Math.max(0, amt - curBid) : amt;
  if (Number(h.acct.omr) < need) throw new GameError('omr', `You're ${need - Math.floor(Number(h.acct.omr))} $OMR short.`);
  h.acct.omr = Number(h.acct.omr) - amt;
  await ledger(client, { accountId: ch.account_id, currency: 'omr', amount: -amt, reason: 'auction:bid' });
  if (curBidder && curBid > 0) {
    if (curBidder === ch.account_id) h.acct.omr = Number(h.acct.omr) + curBid; // self-raise refunds standing escrow in-memory
    else {
      await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [curBidder, curBid]);
      const ob = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [curBidder])).rows[0];
      if (ob) await notify(client, ob.id, 'outbid', { name: row.name, by: amt });
    }
    await ledger(client, { accountId: curBidder, currency: 'omr', amount: curBid, reason: 'auction:refund' });
  }
  await client.query('UPDATE auction_consignments SET current_bid=$2, bidder=$3 WHERE id=$1', [id, amt, ch.account_id]);
  await h.track(client, ch.account_id, 'auction_consign_bid', { id, amt });
  return { ok: true, id, name: row.name, bid: amt, minNext: Math.ceil(amt * (1 + AUCTION.CONSIGN.MIN_RAISE_BPS / 10000)), youLead: true };
}

export async function reclaimConsignment(
  ch: CharacterRecord,
  id: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelockedAccounts?: Set<string>,
) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No dealing from a cell.',
    safe: 'No pulling consignments from a safehouse — come out first.',
    witpro: "You're in protective custody — keep away from the sit-down.",
    hosp: 'Finish recovering before pulling consignments.',
  } });
  let preBidder: string | null = null;
  if (!prelockedAccounts) {
    const preRow = (await client.query('SELECT bidder FROM auction_consignments WHERE id=$1', [id])).rows[0];
    preBidder = preRow?.bidder || null;
    if (preBidder && preBidder !== ch.account_id) {
      for (const acctId of [String(ch.account_id), String(preBidder)].sort()) {
        await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [acctId]);
      }
    }
  }
  const row = (await client.query('SELECT * FROM auction_consignments WHERE id=$1 FOR UPDATE', [id])).rows[0];
  if (!row) throw new GameError('lot', 'No such consignment.');
  if (row.seller_account !== ch.account_id) throw new GameError('not_yours', "That's not your lot.");
  if (row.status !== 'live') throw new GameError('closed', 'That lot already closed.');
  if (row.bidder && row.bidder !== ch.account_id
    && (prelockedAccounts ? !prelockedAccounts.has(String(row.bidder)) : row.bidder !== preBidder)) {
    throw new GameError('contention', 'Another bid just landed on that lot — try again.');
  }
  const curBid = Number(row.current_bid || 0);
  const reserve = Number(row.reserve || 0);
  if (row.bidder && curBid > 0 && curBid >= reserve) {
    throw new GameError('has_bid', "There's a bid on it — you can't pull it now.");
  }
  let refundedBid = 0;
  if (row.bidder && curBid > 0 && curBid < reserve) {
    if (row.bidder === ch.account_id) {
      h.acct.omr = Number(h.acct.omr) + curBid;
    } else {
      await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [row.bidder, curBid]);
      const ob = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [row.bidder])).rows[0];
      if (ob) await notify(client, ob.id, 'consign_lost', { name: row.name, cancelled: true });
    }
    await ledger(client, { accountId: row.bidder, currency: 'omr', amount: curBid, reason: 'auction:refund' });
    refundedBid = curBid;
  }
  await client.query("UPDATE auction_consignments SET status='cancelled', current_bid=0, bidder=NULL WHERE id=$1", [id]);
  if (row.gear_id) {
    await client.query('UPDATE account_gear SET listed=false WHERE account_id=$1 AND gear_id=$2', [ch.account_id, row.gear_id]);
    if (Array.isArray(h.owned?.gear) && !h.owned.gear.includes(row.gear_id)) h.owned.gear.push(row.gear_id);
    if (h.owned) h.owned.equippedGear = activeGearOf(h.owned.gear || [], ch.gear_loadout, 3);
  } else {
    await client.query('UPDATE auction_wins SET listed=false WHERE account_id=$1 AND lot_id=$2', [ch.account_id, row.trophy_lot_id]);
  }
  return {
    ok: true,
    consign: 'pulled',
    id,
    name: row.name,
    ...(row.gear_id ? { gearId: row.gear_id } : {}),
    ...(refundedBid > 0 ? { refundedBid } : {}),
  };
}

export async function sweepConsignments(pool: DbPool) {
  const due = (await pool.query("SELECT id FROM auction_consignments WHERE status='live' AND closes_at <= now() ORDER BY id")).rows;
  let sold = 0, unsold = 0, burned = 0;
  for (const { id } of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const preRow = (await client.query("SELECT seller_account, bidder FROM auction_consignments WHERE id=$1 AND status='live'", [id])).rows[0];
      if (!preRow) { await client.query('ROLLBACK'); continue; }
      for (const acctId of [...new Set([preRow.seller_account, preRow.bidder].filter(Boolean).map(String))].sort()) {
        await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [acctId]);
      }
      const row = (await client.query("SELECT * FROM auction_consignments WHERE id=$1 AND status='live' FOR UPDATE", [id])).rows[0];
      if (!row || row.bidder !== preRow.bidder || row.seller_account !== preRow.seller_account) { await client.query('ROLLBACK'); continue; }
      const bid = Number(row.current_bid);
      const met = row.bidder && bid >= Number(row.reserve);
      let cohortOrBanBlocked = false;
      let sellerBanned = false;
      if (met) {
        const partyRows = (await client.query(
          `SELECT ap.account_id, ap.agent_flag, COALESCE(a.status, 'active') AS status
             FROM account_persistent ap
             LEFT JOIN accounts a ON a.id = ap.account_id
            WHERE ap.account_id = ANY($1::text[])`,
          [[String(row.seller_account), String(row.bidder)]],
        )).rows;
        const sRow = partyRows.find((r: DomainValue) => String(r.account_id) === String(row.seller_account));
        const bRow = partyRows.find((r: DomainValue) => String(r.account_id) === String(row.bidder));
        sellerBanned = String(sRow?.status || 'active') === 'banned';
        const bidderBanned = String(bRow?.status || 'active') === 'banned';
        if (Boolean(sRow?.agent_flag) !== Boolean(bRow?.agent_flag) || sellerBanned || bidderBanned) {
          cohortOrBanBlocked = true;
        }
      }
      if (met && cohortOrBanBlocked) {
        await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [row.bidder, bid]);
        await ledger(client, { accountId: row.bidder, currency: 'omr', amount: bid, reason: 'auction:refund' });
        if (row.gear_id) {
          await client.query('UPDATE account_gear SET listed=false WHERE account_id=$1 AND gear_id=$2', [row.seller_account, row.gear_id]);
        } else {
          await client.query('UPDATE auction_wins SET listed=false WHERE lot_id=$1 AND account_id=$2', [row.trophy_lot_id, row.seller_account]);
        }
        await client.query('UPDATE auction_consignments SET status=$2 WHERE id=$1', [id, sellerBanned ? 'cancelled' : 'unsold']);
        const rb = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [row.bidder])).rows[0];
        if (rb) await notify(client, rb.id, 'consign_lost', { name: row.name, cancelled: sellerBanned });
        unsold++;
      } else if (met) {
        if (row.gear_id) {
          const sellerGear = (await client.query(
            'SELECT minted_onchain FROM account_gear WHERE account_id=$1 AND gear_id=$2 FOR UPDATE',
            [row.seller_account, row.gear_id],
          )).rows[0];
          const winnerHas = (await client.query(
            'SELECT 1 FROM account_gear WHERE account_id=$1 AND gear_id=$2',
            [row.bidder, row.gear_id],
          )).rows[0];
          if (!sellerGear || sellerGear.minted_onchain || winnerHas) {
            await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [row.bidder, bid]);
            await ledger(client, { accountId: row.bidder, currency: 'omr', amount: bid, reason: 'auction:refund' });
            if (sellerGear) {
              await client.query('UPDATE account_gear SET listed=false WHERE account_id=$1 AND gear_id=$2', [row.seller_account, row.gear_id]);
            }
            const nextStatus = !sellerGear || sellerGear.minted_onchain ? 'cancelled' : 'unsold';
            await client.query('UPDATE auction_consignments SET status=$2 WHERE id=$1', [id, nextStatus]);
            const rb = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [row.bidder])).rows[0];
            if (rb) await notify(client, rb.id, 'consign_lost', { name: row.name });
            unsold++;
          } else {
            const net = Math.floor(bid * (1 - AUCTION.CONSIGN.TAKE_BPS / 10000));
            const take = bid - net;
            await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [row.seller_account, net]);
            await ledger(client, { accountId: row.seller_account, currency: 'omr', amount: net, reason: 'auction:consign' });
            if (take > 0) await ledger(client, { accountId: row.bidder, currency: 'omr', amount: -take, reason: 'auction:take' });
            await client.query('DELETE FROM account_gear WHERE account_id=$1 AND gear_id=$2 AND NOT minted_onchain', [row.seller_account, row.gear_id]);
            await client.query('INSERT INTO account_gear (account_id, gear_id, listed) VALUES ($1, $2, false)', [row.bidder, row.gear_id]);
            if (take > 0) await bumpPrestige(client, row.bidder, take);
            const bc = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [row.bidder])).rows[0];
            if (bc) await notify(client, bc.id, 'consign_won', { name: row.name, gearId: row.gear_id, serial: row.serial, price: bid });
            const sc = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [row.seller_account])).rows[0];
            if (sc) await notify(client, sc.id, 'consign_sold', { name: row.name, gearId: row.gear_id, net });
            await client.query("UPDATE auction_consignments SET status='sold' WHERE id=$1", [id]);
            burned += take; sold++;
          }
        } else {
          const net = Math.floor(bid * (1 - AUCTION.CONSIGN.TAKE_BPS / 10000));
          const take = bid - net;
          await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [row.seller_account, net]);
          await ledger(client, { accountId: row.seller_account, currency: 'omr', amount: net, reason: 'auction:consign' });
          if (take > 0) await ledger(client, { accountId: row.bidder, currency: 'omr', amount: -take, reason: 'auction:take' });
          await client.query('UPDATE auction_wins SET account_id=$1, listed=false WHERE lot_id=$2 AND account_id=$3',
            [row.bidder, row.trophy_lot_id, row.seller_account]);
          if (take > 0) await bumpPrestige(client, row.bidder, take); // credit only the actually burned house take (blocks 20x wash-trading)
          const bc = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [row.bidder])).rows[0];
          if (bc) await notify(client, bc.id, 'consign_won', { name: row.name, serial: row.serial, price: bid });
          const sc = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [row.seller_account])).rows[0];
          if (sc) await notify(client, sc.id, 'consign_sold', { name: row.name, net });
          await client.query("UPDATE auction_consignments SET status='sold' WHERE id=$1", [id]);
          burned += take; sold++;
        }
      } else {
        if (row.bidder && bid > 0) {
          await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [row.bidder, bid]);
          await ledger(client, { accountId: row.bidder, currency: 'omr', amount: bid, reason: 'auction:refund' });
          const rb = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [row.bidder])).rows[0];
          if (rb) await notify(client, rb.id, 'consign_lost', { name: row.name });
        }
        if (row.gear_id) {
          await client.query('UPDATE account_gear SET listed=false WHERE account_id=$1 AND gear_id=$2', [row.seller_account, row.gear_id]);
        } else {
          await client.query('UPDATE auction_wins SET listed=false WHERE lot_id=$1 AND account_id=$2', [row.trophy_lot_id, row.seller_account]);
        }
        await client.query("UPDATE auction_consignments SET status='unsold' WHERE id=$1", [id]);
        unsold++;
      }
      await client.query('COMMIT');
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepConsignments]', id, e?.message || e); }
    finally { client.release(); }
  }
  return { sold, unsold, burned };
}

// ══════════ WAVE 10 — 72-HOUR HIGH-ROLLER CASH-ONLY BLACK-LEDGER AUCTION ══════════

async function ensureCurrentCashAuction(db: PoolClientLike | DbPool) {
  const spec = cashAuctionLotOf();
  await db.query(
    `INSERT INTO cash_auctions (lot_id, cycle_id, perk_id, title, blurb, min_bid, current_bid, status, closes_at)
     VALUES ($1, $2, $3, $4, $5, $6, 0, 'live', $7)
     ON CONFLICT (lot_id) DO NOTHING`,
    [spec.lotId, spec.cycleId, spec.perkId, spec.title, spec.blurb, spec.minBid, spec.closesAt],
  );
  return spec;
}

export interface ActiveCashAuctionPerks {
  perks: string[];
  districtTaxCharter: boolean;
  crimeTakeMult: number;
  crimeRespectMult: number;
  armoredConvoyPermit: boolean;
  convoyTimeMult: number;
  convoyEvasionBonus: number;
  cityHallProclamation: boolean;
  prestigeMult: number;
  hotLootLuckMult: number;
}

export async function activeCashAuctionPerksOf(
  db: PoolClientLike | DbPool,
  accountId: string | null | undefined,
): Promise<ActiveCashAuctionPerks> {
  if (!accountId) {
    return {
      perks: [],
      districtTaxCharter: false,
      crimeTakeMult: 1,
      crimeRespectMult: 1,
      armoredConvoyPermit: false,
      convoyTimeMult: 1,
      convoyEvasionBonus: 0,
      cityHallProclamation: false,
      prestigeMult: 1,
      hotLootLuckMult: 1,
    };
  }
  let rows: Array<{ perk_id?: string }> = [];
  try {
    rows = (await db.query(
      'SELECT perk_id FROM cash_auction_perks WHERE account_id=$1 AND expires_at > now()',
      [String(accountId)],
    )).rows as Array<{ perk_id?: string }>;
  } catch {
    rows = [];
  }
  const perkSet = new Set(rows.map((r) => String(r.perk_id || '')).filter(Boolean));
  const districtTaxCharter = perkSet.has('district_tax_charter');
  const armoredConvoyPermit = perkSet.has('armored_convoy_permit');
  const cityHallProclamation = perkSet.has('city_hall_proclamation');
  return {
    perks: [...perkSet],
    districtTaxCharter,
    crimeTakeMult: districtTaxCharter ? 1.05 : 1,
    crimeRespectMult: districtTaxCharter ? 1.05 : 1,
    armoredConvoyPermit,
    convoyTimeMult: armoredConvoyPermit ? 0.80 : 1,
    convoyEvasionBonus: armoredConvoyPermit ? 0.20 : 0,
    cityHallProclamation,
    prestigeMult: cityHallProclamation ? 1.10 : 1,
    hotLootLuckMult: cityHallProclamation ? 1.15 : 1,
  };
}

export async function settleCashAuctionBidsAtDeath(
  client: PoolClientLike,
  victim: DomainValue,
  h: DomainValue,
  killerCh: DomainValue = null,
  lootRate = 0,
): Promise<{ refunded: number; looted: number }> {
  let liveLots: Array<{ lot_id: string; current_bid: string | number }> = [];
  try {
    liveLots = (await client.query(
      `SELECT lot_id, current_bid
         FROM cash_auctions
        WHERE status='live' AND (bidder_character=$1 OR bidder_account=$2) AND current_bid > 0
        ORDER BY lot_id ASC
        FOR UPDATE`,
      [victim.id, victim.account_id],
    )).rows as Array<{ lot_id: string; current_bid: string | number }>;
  } catch {
    return { refunded: 0, looted: 0 };
  }
  let refunded = 0;
  let looted = 0;
  const ledgerFn = typeof h?.ledger === 'function' ? h.ledger : ledger;
  for (const lot of liveLots) {
    const bid = Math.max(0, Math.floor(Number(lot.current_bid || 0)));
    await client.query(
      'UPDATE cash_auctions SET current_bid=0, bidder_account=NULL, bidder_character=NULL, bidder_name=NULL WHERE lot_id=$1',
      [lot.lot_id],
    );
    if (bid <= 0) continue;
    victim.cash = Number(victim.cash) + bid;
    refunded += bid;
    await ledgerFn(client, {
      characterId: victim.id,
      currency: 'cash',
      amount: bid,
      reason: 'cash_auction:refund',
      counterparty: lot.lot_id,
    });
    if (killerCh && lootRate > 0) {
      const cut = Math.floor(bid * lootRate);
      if (cut > 0) {
        victim.cash = Number(victim.cash) - cut;
        killerCh.cash = Number(killerCh.cash) + cut;
        looted += cut;
        await ledgerFn(client, {
          characterId: killerCh.id,
          currency: 'cash',
          amount: cut,
          reason: 'whack:loot',
          counterparty: victim.id,
        });
        await ledgerFn(client, {
          characterId: victim.id,
          currency: 'cash',
          amount: -cut,
          reason: 'whack:loot',
          counterparty: killerCh.id,
        });
      }
    }
  }
  return { refunded, looted };
}

export async function claimPendingCashAuctionRelics(
  client: PoolClientLike,
  ch: CharacterRecord,
  isHuman: boolean,
): Promise<{ claimed: number; items: Array<{ id: string; name: string; tier: string }> }> {
  let pending: Array<{ id: string; props: DomainValue }> = [];
  try {
    pending = (await client.query(
      `SELECT id, props
         FROM telemetry
        WHERE account_id=$1 AND event='cash_auction_pending_relic'
        ORDER BY at ASC, id ASC
        FOR UPDATE`,
      [ch.account_id],
    )).rows as Array<{ id: string; props: DomainValue }>;
  } catch {
    return { claimed: 0, items: [] };
  }
  const items: Array<{ id: string; name: string; tier: string }> = [];
  for (const row of pending) {
    const relicDef = pickHotLootItemFromRoll({ isHuman, minTier: 'epic' });
    if (!relicDef) continue;
    const granted = await grantHotLootItem(client, ch, relicDef, { source: 'cash_auction' });
    await client.query('DELETE FROM telemetry WHERE id=$1', [row.id]);
    items.push({ id: String(granted?.id || ''), name: String(relicDef.name || relicDef.id), tier: String(relicDef.tier || 'epic') });
    await notify(client, ch.id, 'cash_auction_relic_claimed', {
      name: String(relicDef.name || relicDef.id),
      tier: String(relicDef.tier || 'epic'),
    });
  }
  return { claimed: items.length, items };
}

export async function cashAuctionBoard(db: PoolClientLike | DbPool, accountId: string | null = null) {
  const spec = cashAuctionLotOf();
  const row = (await db.query('SELECT * FROM cash_auctions WHERE lot_id=$1', [spec.lotId])).rows[0];
  const curBid = Number(row?.current_bid || 0);
  const minNext = curBid > 0 ? Math.ceil(curBid * (1 + CASH_AUCTION.MIN_RAISE_BPS / 10000)) : Number(row?.min_bid || spec.minBid);
  const closesAt = row?.closes_at ? new Date(row.closes_at) : spec.closesAt;
  const recent = (await db.query(
    `SELECT lot_id, title, perk_id, current_bid, bidder_name, settled_at
       FROM cash_auctions
      WHERE status = 'settled' AND current_bid > 0 AND bidder_name IS NOT NULL
      ORDER BY settled_at DESC
      LIMIT 5`,
  )).rows;
  const activePerks = accountId
    ? (await db.query(
      'SELECT perk_id, label, expires_at FROM cash_auction_perks WHERE account_id=$1 AND expires_at > now() ORDER BY expires_at DESC',
      [accountId],
    )).rows
    : [];
  const pendingRelicCrates = accountId
    ? Number((await db.query(
      "SELECT COUNT(*)::int AS n FROM telemetry WHERE account_id=$1 AND event='cash_auction_pending_relic'",
      [accountId],
    ).catch(() => ({ rows: [{ n: 0 }] }))).rows[0]?.n || 0)
    : 0;
  return {
    lot: {
      lotId: String(row?.lot_id || spec.lotId),
      cycleId: Number(row?.cycle_id ?? spec.cycleId),
      perkId: String(row?.perk_id || spec.perkId),
      title: String(row?.title || spec.title),
      blurb: String(row?.blurb || spec.blurb),
      minBid: Number(row?.min_bid || spec.minBid),
      currentBid: curBid,
      minNext,
      leaderName: row?.bidder_name ? String(row.bidder_name) : null,
      youLead: Boolean(accountId && row?.bidder_account && String(row.bidder_account) === String(accountId)),
      status: String(row?.status || 'live'),
      closesAt: closesAt.toISOString(),
      closesInSeconds: Math.max(0, Math.ceil((closesAt.getTime() - Date.now()) / 1000)),
    },
    activePerks: activePerks.map((p: DomainValue) => ({
      perkId: String(p.perk_id),
      label: String(p.label),
      expiresAt: new Date(p.expires_at).toISOString(),
    })),
    pendingRelicCrates,
    recentWinners: recent.map((w: DomainValue) => ({
      lotId: String(w.lot_id),
      title: String(w.title),
      perkId: String(w.perk_id),
      winningBid: Math.floor(Number(w.current_bid || 0)),
      winner: w.bidder_name ? String(w.bidder_name) : null,
      settledAt: w.settled_at ? new Date(w.settled_at).toISOString() : null,
    })),
  };
}

export async function bidCashAuction(
  ch: CharacterRecord,
  rawAmount: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelockedChars?: Set<string>,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No bidding the Black Ledger from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No bidding the Black Ledger from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse before bidding the Black Ledger.');
  if (witproActive(ch)) throw new GameError('witpro', 'No Black Ledger auctions under witness protection.');
  if (ch.indicted_at) throw new GameError('indicted', 'Cannot escrow cash in the Black Ledger auction while under federal RICO indictment — settle your case first.');
  await assertNotBleeding(client, ch.id, "You're bleeding out — get patched up before bidding the Black Ledger.");

  const houseRow = (await client.query(
    `SELECT 1 FROM accounts a WHERE a.id=$1 AND ${houseAgentSqlCondition('a')} LIMIT 1`,
    [ch.account_id],
  )).rows[0];
  if (houseRow) {
    throw new GameError('house_agent', 'House Syndicate benchmark agents do not bid on the Black-Ledger Cash Auction.');
  }

  const spec = await ensureCurrentCashAuction(client);
  const amt = parseStrictInt(rawAmount);
  if (amt === null || amt <= 0) throw new GameError('amount', 'Enter a positive cash bid.');

  const row = (await client.query('SELECT * FROM cash_auctions WHERE lot_id=$1 FOR UPDATE', [spec.lotId])).rows[0];
  if (!row || row.status !== 'live' || new Date(row.closes_at).getTime() <= Date.now()) {
    throw new GameError('closed', 'That Black-Ledger lot has closed.');
  }
  const curBid = Math.floor(Number(row.current_bid || 0));
  const prevCharId = row.bidder_character ? String(row.bidder_character) : null;
  const prevAcctId = row.bidder_account ? String(row.bidder_account) : null;
  if (prevCharId && prevCharId !== String(ch.id) && prelockedChars && !prelockedChars.has(prevCharId)) {
    throw new GameError('contention', 'Another bid just landed on the Black Ledger — retry.');
  }
  const minBid = curBid > 0 ? Math.ceil(curBid * (1 + CASH_AUCTION.MIN_RAISE_BPS / 10000)) : Number(row.min_bid || spec.minBid);
  if (amt < minBid) throw new GameError('low', `The bid to beat is ${usd(minBid)}.`);

  const sameChar = prevCharId === String(ch.id);
  const netNeeded = sameChar ? Math.max(0, amt - curBid) : amt;
  if (Number(ch.cash || 0) < netNeeded) {
    throw new GameError('cash', `Need ${usd(netNeeded)} in pocket cash to take the lead.`);
  }

  ch.cash = Number(ch.cash) - amt;
  await ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'cash_auction:bid', counterparty: spec.lotId });

  if (curBid > 0 && prevCharId) {
    if (sameChar) {
      ch.cash = Number(ch.cash) + curBid;
      await ledger(client, { characterId: ch.id, currency: 'cash', amount: curBid, reason: 'cash_auction:refund', counterparty: spec.lotId });
    } else {
      // Never redirect a dead bidder's cash to a living heir (R2-H1-001 / R2-H1-002), and never SQL-UPDATE ch.id.
      const refunded = await client.query(
        'UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id',
        [prevCharId, curBid],
      );
      if (refunded.rowCount) {
        await ledger(client, { characterId: prevCharId, currency: 'cash', amount: curBid, reason: 'cash_auction:refund', counterparty: spec.lotId });
        const closesInSeconds = Math.max(0, Math.ceil((new Date(row.closes_at).getTime() - Date.now()) / 1000));
        await notify(client, prevCharId, 'cash_auction_outbid', { title: row.title, by: amt, bidder: ch.name, closesInSeconds });
      } else {
        await ledger(client, { currency: 'cash', amount: -curBid, reason: 'cash_auction:win', counterparty: prevAcctId || spec.lotId });
      }
    }
  }

  await client.query(
    `UPDATE cash_auctions
        SET current_bid=$2, bidder_account=$3, bidder_character=$4, bidder_name=$5
      WHERE lot_id=$1`,
    [spec.lotId, amt, ch.account_id, ch.id, ch.name],
  );
  bus.emit('streets', { type: 'cash_auction_bid', lot: row.title, bidder: ch.name, bid: amt });
  await h.track(client, ch.account_id, 'cash_auction_bid', { lotId: spec.lotId, bid: amt });
  return {
    ok: true,
    op: 'cash_auction_bid',
    lotId: spec.lotId,
    title: String(row.title),
    bid: amt,
    minNext: Math.ceil(amt * (1 + CASH_AUCTION.MIN_RAISE_BPS / 10000)),
    youLead: true,
  };
}

export async function sweepCashAuctions(pool: DbPool, opts: { forceCycleId?: number } = {}) {
  const due = opts.forceCycleId != null
    ? (await pool.query("SELECT lot_id FROM cash_auctions WHERE status='live' AND cycle_id=$1 ORDER BY lot_id", [opts.forceCycleId])).rows
    : (await pool.query("SELECT lot_id FROM cash_auctions WHERE status='live' AND closes_at <= now() ORDER BY lot_id")).rows;
  let settled = 0;
  let burned = 0;
  let deferredRelics = 0;
  for (const { lot_id } of due) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const client = await pool.connect();
      let retry = false;
      try {
        await client.query('BEGIN');
        // Canonical lock order (R2-H4-002): characters -> account_persistent -> cash_auctions
        const preRow = (await client.query(
          "SELECT bidder_account, bidder_character, perk_id FROM cash_auctions WHERE lot_id=$1 AND status='live'",
          [lot_id],
        )).rows[0];
        if (!preRow) { await client.query('COMMIT'); break; }
        const preAcct = preRow.bidder_account ? String(preRow.bidder_account) : null;
        let winChar: CharacterRecord | null = null;
        let acctRow: { agent_flag?: boolean } | null = null;
        let acctStatus = 'active';
        if (preAcct) {
          const liveCharPeek = (await client.query(
            'SELECT id FROM characters WHERE account_id=$1 AND alive ORDER BY id LIMIT 1',
            [preAcct],
          )).rows[0];
          if (liveCharPeek?.id) {
            winChar = ((await client.query(
              'SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE',
              [liveCharPeek.id],
            )).rows[0] as CharacterRecord | undefined) || null;
          }
          acctRow = ((await client.query(
            'SELECT account_id, agent_flag, prestige FROM account_persistent WHERE account_id=$1 FOR UPDATE',
            [preAcct],
          )).rows[0] as { agent_flag?: boolean } | undefined) || null;
          const statusRow = (await client.query(
            'SELECT status FROM accounts WHERE id=$1',
            [preAcct],
          )).rows[0] as { status?: string } | undefined;
          acctStatus = String(statusRow?.status || 'active');
        }
        const row = (await client.query(
          "SELECT * FROM cash_auctions WHERE lot_id=$1 AND status='live' FOR UPDATE",
          [lot_id],
        )).rows[0];
        if (!row) { await client.query('COMMIT'); break; }
        const curAcct = row.bidder_account ? String(row.bidder_account) : null;
        if (curAcct !== preAcct) {
          await client.query('ROLLBACK');
          retry = true;
          continue;
        }
        const bid = Math.floor(Number(row.current_bid || 0));
        const isBanned = acctStatus === 'banned';
        if (curAcct && bid > 0) {
          await ledger(client, { currency: 'cash', amount: -bid, reason: 'cash_auction:win', counterparty: curAcct });
          burned += bid;
          if (!isBanned) {
            const expiresAt = new Date(Date.now() + CASH_AUCTION.PERK_DAYS * 24 * 3600 * 1000);
            await client.query(
              `INSERT INTO cash_auction_perks (account_id, perk_id, label, lot_id, expires_at, granted_at)
               VALUES ($1, $2, $3, $4, $5, now())
               ON CONFLICT (account_id, perk_id) DO UPDATE
                 SET label = EXCLUDED.label, lot_id = EXCLUDED.lot_id, expires_at = GREATEST(cash_auction_perks.expires_at, EXCLUDED.expires_at), granted_at = now()`,
              [curAcct, row.perk_id, row.title, row.lot_id, expiresAt],
            );
            await client.query(
              'UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + 50 WHERE account_id=$1',
              [curAcct],
            );
            if (row.perk_id === 'immortal_relic_crate') {
              if (winChar) {
                const relicDef = pickHotLootItemFromRoll({ isHuman: !acctRow?.agent_flag, minTier: 'epic' });
                if (relicDef) {
                  await grantHotLootItem(client, winChar, relicDef, { source: 'cash_auction' });
                }
              } else {
                // Winner has no living character yet: defer the relic drop so it is never silently dropped (R2-H1-004).
                await client.query(
                  `INSERT INTO telemetry (id, account_id, event, props, at)
                   VALUES ($1, $2, 'cash_auction_pending_relic', $3, now())
                   ON CONFLICT (id) DO NOTHING`,
                  [
                    `cash_auction_pending_relic:${row.lot_id}`,
                    curAcct,
                    JSON.stringify({ lotId: row.lot_id, title: row.title, bid }),
                  ],
                );
                deferredRelics++;
              }
            }
            if (winChar) {
              await notify(client, winChar.id, 'cash_auction_won', { title: row.title, bid, perkId: row.perk_id });
            }
            bus.emit('streets', { type: 'cash_auction_won', title: row.title, winner: row.bidder_name || 'High Roller', bid });
          }
        }
        if (isBanned) {
          await client.query(
            "UPDATE cash_auctions SET status='settled', settled_at=now(), bidder_name=NULL WHERE lot_id=$1",
            [lot_id],
          );
        } else {
          await client.query("UPDATE cash_auctions SET status='settled', settled_at=now() WHERE lot_id=$1", [lot_id]);
        }
        await client.query('COMMIT');
        settled++;
      } catch (e: DomainValue) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('[sweepCashAuctions]', lot_id, e?.message || e);
      } finally {
        client.release();
      }
      if (!retry) break;
    }
  }
  await ensureCurrentCashAuction(pool).catch(() => {});
  return { settled, burned, deferredRelics, cycleId: cashAuctionCycleOf() };
}

// Mod-ban cleanup helper (R4-H7-012): cancels banned account's open consignments (refunding innocent bidders)
// and clears/burns open $OMR & cash auction bids with §10.4 zero-drift ledger rows.
export async function voidAuctionsAtBan(
  client: PoolClientLike,
  accountId: DomainValue,
  charId: DomainValue = null,
) {
  const acctStr = String(accountId);
  // 1. Cancel open consignments posted by the banned seller (refunding any living bidder cleanly).
  const sellerLots = (await client.query(
    "SELECT * FROM auction_consignments WHERE seller_account=$1 AND status='live' ORDER BY id FOR UPDATE",
    [acctStr],
  )).rows;
  for (const c of sellerLots) {
    const bid = Number(c.current_bid || 0);
    if (c.bidder && bid > 0) {
      await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [c.bidder, bid]);
      await ledger(client, { accountId: c.bidder, currency: 'omr', amount: bid, reason: 'auction:refund' });
      const ob = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [c.bidder])).rows[0];
      if (ob) await notify(client, ob.id, 'consign_lost', { name: c.name, cancelled: true });
    }
    if (c.gear_id) {
      await client.query('UPDATE account_gear SET listed=false WHERE account_id=$1 AND gear_id=$2', [acctStr, c.gear_id]);
    } else {
      await client.query('UPDATE auction_wins SET listed=false WHERE account_id=$1 AND lot_id=$2', [acctStr, c.trophy_lot_id]);
    }
    await client.query("UPDATE auction_consignments SET status='cancelled', current_bid=0, bidder=NULL WHERE id=$1", [c.id]);
  }
  // 2. Burn banned account's live $OMR weekly auction bids (so banned account never wins a 1-of-1 lot).
  const liveAucs = (await client.query(
    "SELECT lot_id, current_bid FROM auctions WHERE status='live' AND bidder=$1 AND current_bid > 0 ORDER BY lot_id FOR UPDATE",
    [acctStr],
  )).rows;
  for (const a of liveAucs) {
    const bid = Number(a.current_bid || 0);
    await client.query('UPDATE auctions SET current_bid=0, bidder=NULL WHERE lot_id=$1', [a.lot_id]);
    if (bid > 0) {
      await ledger(client, { accountId: acctStr, currency: 'omr', amount: -bid, reason: 'auction:win' });
    }
  }
  // 3. Clear banned account's standing bids on other players' open consignments (refund to frozen banned acct -> 0-drift).
  const liveConsBids = (await client.query(
    "SELECT id, current_bid FROM auction_consignments WHERE status='live' AND bidder=$1 AND current_bid > 0 ORDER BY id FOR UPDATE",
    [acctStr],
  )).rows;
  for (const c of liveConsBids) {
    const bid = Number(c.current_bid || 0);
    await client.query('UPDATE auction_consignments SET current_bid=0, bidder=NULL WHERE id=$1', [c.id]);
    if (bid > 0) {
      await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [acctStr, bid]);
      await ledger(client, { accountId: acctStr, currency: 'omr', amount: bid, reason: 'auction:refund' });
    }
  }
  // 4. Burn banned account's live 72h Cash Auction lead bid (so banned account never wins the cash auction perk).
  const liveCashAucs = (await client.query(
    "SELECT lot_id, current_bid FROM cash_auctions WHERE status='live' AND (bidder_account=$1 OR ($2::text IS NOT NULL AND bidder_character=$2::text)) AND current_bid > 0 ORDER BY lot_id FOR UPDATE",
    [acctStr, charId ? String(charId) : null],
  )).rows;
  for (const ca of liveCashAucs) {
    const bid = Math.floor(Number(ca.current_bid || 0));
    await client.query(
      'UPDATE cash_auctions SET current_bid=0, bidder_account=NULL, bidder_character=NULL, bidder_name=NULL WHERE lot_id=$1',
      [ca.lot_id],
    );
    if (bid > 0) {
      await ledger(client, { currency: 'cash', amount: -bid, reason: 'cash_auction:win', counterparty: acctStr });
    }
  }
}
