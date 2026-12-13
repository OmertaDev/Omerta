import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
import * as G from '../game.ts';
import * as Market from '../market.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
  const lockListingBidder = (listingId: DomainValue, accountId: DomainValue) => ({
    beforeCharacterLock: async (client: PoolClientLike) => {
      const callerId = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0]?.id;
      const bidderId = (await client.query('SELECT bidder FROM market_listings WHERE id=$1', [listingId])).rows[0]?.bidder;
      const ids = [...new Set([callerId, bidderId].filter(Boolean).map(String))].sort();
      for (const id of ids) {
        await client.query('SELECT id FROM characters WHERE id=$1 AND alive FOR UPDATE', [id]);
      }
    },
  });
  app.get('/v1/market', async () => Market.marketBoard(pool));
  app.post('/v1/market', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.listItem(ch, {
      kind: req.body?.kind, carId: req.body?.carId, boatId: req.body?.boatId, gunId: req.body?.gunId,
      minBid: req.body?.minBid, reserve: req.body?.reserve,
      goodId: req.body?.goodId, drugId: req.body?.drugId,
      qty: req.body?.qty, price: req.body?.price, buyNow: req.body?.buyNow, ask: req.body?.ask, hours: req.body?.hours,
    }, client, h)));
  app.post('/v1/market/:id/bid', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.bidListing(ch, req.params.id, req.body?.amount, client, h), lockListingBidder(req.params.id, req.user.sub)));
  app.post('/v1/market/:id/buy', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.buyListing(ch, req.params.id, req.body?.qty, client, h)));
  app.post('/v1/market/:id/cancel', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.cancelListing(ch, req.params.id, client, h), lockListingBidder(req.params.id, req.user.sub)));
  app.post('/v1/market/order', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.postOrder(ch, req.body || {}, client, h)));
  app.post('/v1/market/:id/fill', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.fillOrder(ch, req.params.id, req.body?.qty, client, h)));
  app.post('/v1/market/:id/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Market.claimOrder(ch, req.params.id, client, h)));
}
