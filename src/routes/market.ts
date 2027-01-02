import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
import * as G from '../game.ts';
import * as Market from '../market.ts';
import { wgMarketEmptyBodySchema, wgMarketListBodySchema, wgMaterialFillBodySchema, wgMaterialOrderBodySchema, wgToolListBodySchema } from '../schemas.ts';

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
    const flooredLimit = Math.floor(rawLimit);
    const limit = Number.isFinite(rawLimit) && flooredLimit >= 1 ? Math.min(500, flooredLimit) : 200;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.min(1_000_000, Math.floor(rawOffset)) : 0;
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
  app.get('/v1/market/wg', { preHandler: auth }, async (req: DomainValue) => {
    const rawLimit = Number(req.query?.limit);
    const rawOffset = Number(req.query?.offset);
    const flooredLimit = Math.floor(rawLimit);
    const limit = Number.isFinite(rawLimit) && flooredLimit >= 1 ? Math.min(200, flooredLimit) : 100;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.min(1_000_000, Math.floor(rawOffset)) : 0;
    const templateId = typeof req.query?.templateId === 'string' ? req.query.templateId : null;
    return Market.wgMaterialMarketBoard(pool, { templateId, limit, offset });
  });
  app.post('/v1/market/wg/list', { preHandler: auth, schema: { body: wgMarketListBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      Market.listWgMaterial(ch, (req.body || {}) as Record<string, unknown>, client)));
  app.post('/v1/market/wg/:id/buy', { preHandler: auth, schema: { body: wgMarketEmptyBodySchema } }, async (req: DomainValue) => {
    const prelocked = new Set<string>();
    return G.withCharacter(
      pool,
      req.user.sub,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Market.buyWgMaterial(ch, String(req.params.id), client, h, prelocked),
      {
        beforeCharacterLock: async (client: PoolClientLike) => {
          prelocked.clear();
          const callerId = (await client.query<{ id: string }>(
            'SELECT id FROM characters WHERE account_id=$1 AND alive',
            [req.user.sub],
          )).rows[0]?.id;
          const row = (await client.query<{ seller_character_id: string }>(
            'SELECT seller_character_id FROM wg_market_listings WHERE id=$1',
            [req.params.id],
          )).rows[0];
          const sellerCharId = row?.seller_character_id
            ? (await client.query<{ id: string }>(
                'SELECT id FROM characters WHERE id=$1 AND alive LIMIT 1',
                [row.seller_character_id],
              )).rows[0]?.id
            : null;
          const ids = [...new Set([callerId, sellerCharId].filter(Boolean).map(String))].sort();
          for (const id of ids) {
            await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [id]);
            prelocked.add(id);
          }
        },
      },
    );
  });
  app.post('/v1/market/wg/:id/cancel', { preHandler: auth, schema: { body: wgMarketEmptyBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      Market.cancelWgMaterial(ch, String(req.params.id), client)));
  app.post('/v1/market/wg/order', { preHandler: auth, schema: { body: wgMaterialOrderBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Market.postWgMaterialOrder(ch, { templateId: req.body?.templateId, qty: req.body?.qty, unitPrice: req.body?.unitPrice }, client, h)));
  app.post('/v1/market/wg/orders/:id/fill', { preHandler: auth, schema: { body: wgMaterialFillBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Market.fillWgMaterialOrder(ch, String(req.params.id), req.body?.qty, client, h)));
  app.post('/v1/market/wg/orders/:id/cancel', { preHandler: auth, schema: { body: wgMarketEmptyBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Market.cancelWgMaterialOrder(ch, String(req.params.id), client, h)));
  app.post('/v1/market/wg/tools/list', { preHandler: auth, schema: { body: wgToolListBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      Market.listWgTool(ch, (req.body || {}) as Record<string, unknown>, client)));
  app.post('/v1/market/wg/tools/:id/buy', { preHandler: auth, schema: { body: wgMarketEmptyBodySchema } }, async (req: DomainValue) => {
    const prelocked = new Set<string>();
    return G.withCharacter(
      pool,
      req.user.sub,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Market.buyWgTool(ch, String(req.params.id), client, h, prelocked),
      {
        beforeCharacterLock: async (client: PoolClientLike) => {
          prelocked.clear();
          const callerId = (await client.query<{ id: string }>(
            'SELECT id FROM characters WHERE account_id=$1 AND alive',
            [req.user.sub],
          )).rows[0]?.id;
          const row = (await client.query<{ seller_character_id: string }>(
            'SELECT seller_character_id FROM wg_tool_listings WHERE id=$1',
            [req.params.id],
          )).rows[0];
          const sellerCharId = row?.seller_character_id
            ? (await client.query<{ id: string }>(
                'SELECT id FROM characters WHERE id=$1 AND alive LIMIT 1',
                [row.seller_character_id],
              )).rows[0]?.id
            : null;
          const ids = [...new Set([callerId, sellerCharId].filter(Boolean).map(String))].sort();
          for (const id of ids) {
            await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [id]);
            prelocked.add(id);
          }
        },
      },
    );
  });
  app.post('/v1/market/wg/tools/:id/cancel', { preHandler: auth, schema: { body: wgMarketEmptyBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      Market.cancelWgTool(ch, String(req.params.id), client)));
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
