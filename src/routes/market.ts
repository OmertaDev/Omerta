import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
import * as G from '../game.ts';
import * as Market from '../market.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
  const lockListingParticipants = (listingId: DomainValue, accountId: DomainValue) => {
    const prelocked = new Set<string>();
    return {
      prelocked,
      beforeCharacterLock: async (client: PoolClientLike) => {
        prelocked.clear();
        const callerId = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0]?.id;
        const row = (await client.query('SELECT seller_character, bidder FROM market_listings WHERE id=$1', [listingId])).rows[0];
        const ids = [...new Set([callerId, row?.seller_character, row?.bidder].filter(Boolean).map(String))].sort();
        for (const id of ids) {
          await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [id]);
          prelocked.add(id);
        }
      },
      assertParticipantsLocked: async (client: PoolClientLike) => {
        const row = (await client.query('SELECT seller_character, bidder FROM market_listings WHERE id=$1 FOR UPDATE', [listingId])).rows[0];
        if (!row) return;
        if (row.seller_character && !prelocked.has(String(row.seller_character))) {
          throw new G.GameError('again', 'The board moved — try again.');
        }
        if (row.bidder && !prelocked.has(String(row.bidder))) {
          throw new G.GameError('again', 'The board moved — try again.');
        }
      },
    };
  };
  app.get('/v1/market', async (req: DomainValue) => {
    const hasPaging = req.query?.limit !== undefined || req.query?.offset !== undefined;
    const rawLimit = Number(req.query?.limit);
    const rawOffset = Number(req.query?.offset);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 200;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
    const board = await Market.marketBoard(pool, { limit, offset });
    const listings = Array.isArray(board?.listings) ? board.listings : [];
    const total = Number(board?.total ?? listings.length);
    const { total: _total, ...rest } = board;
    if (!hasPaging && total <= 200) return rest;
    return {
      ...rest,
      listings,
      pagination: { total, limit, offset, hasMore: offset + listings.length < total },
    };
  });
  app.post('/v1/market', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.listItem(ch, {
      kind: req.body?.kind, carId: req.body?.carId, boatId: req.body?.boatId, gunId: req.body?.gunId,
      minBid: req.body?.minBid, reserve: req.body?.reserve,
      goodId: req.body?.goodId, drugId: req.body?.drugId,
      qty: req.body?.qty, price: req.body?.price, buyNow: req.body?.buyNow, ask: req.body?.ask, hours: req.body?.hours,
    }, client, h)));
  app.post('/v1/market/:id/bid', { preHandler: auth }, async (req: DomainValue) => {
    const lock = lockListingParticipants(req.params.id, req.user.sub);
    return G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      await lock.assertParticipantsLocked(client);
      return Market.bidListing(ch, req.params.id, req.body?.amount, client, h, lock.prelocked);
    }, { beforeCharacterLock: lock.beforeCharacterLock });
  });
  app.post('/v1/market/:id/buy', { preHandler: auth }, async (req: DomainValue) => {
    const lock = lockListingParticipants(req.params.id, req.user.sub);
    return G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      await lock.assertParticipantsLocked(client);
      return Market.buyListing(ch, req.params.id, req.body?.qty, client, h, lock.prelocked);
    }, { beforeCharacterLock: lock.beforeCharacterLock });
  });
  app.post('/v1/market/:id/cancel', { preHandler: auth }, async (req: DomainValue) => {
    const lock = lockListingParticipants(req.params.id, req.user.sub);
    return G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      await lock.assertParticipantsLocked(client);
      return Market.cancelListing(ch, req.params.id, client, h, lock.prelocked);
    }, { beforeCharacterLock: lock.beforeCharacterLock });
  });
  app.post('/v1/market/order', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.postOrder(ch, req.body || {}, client, h)));
  app.post('/v1/market/:id/fill', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.fillOrder(ch, req.params.id, req.body?.qty, client, h)));
  app.post('/v1/market/:id/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.claimOrder(ch, req.params.id, client, h)));
}
