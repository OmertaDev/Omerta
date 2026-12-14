import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
import * as G from '../game.ts';
import * as HL from '../hotloot.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
  app.get('/v1/hot-loot', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.getHotLootBoard(ch, client, h)));

  app.get('/v1/hot-loot/codex', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      HL.getHotLootCodex(ch, {
        tier: req.query?.tier,
        category: req.query?.category,
        q: req.query?.q,
        discovered: req.query?.discovered,
        page: req.query?.page,
        limit: req.query?.limit,
      }, client)));

  app.post('/v1/hot-loot/:id/equip', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.equipHotGear(ch, req.params.id, client, h)));

  app.post('/v1/hot-loot/:id/unequip', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.unequipHotGear(ch, req.params.id, client, h)));

  app.post('/v1/hot-loot/:id/activate', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.activateHotBurner(ch, req.params.id, client, h)));

  app.post('/v1/hot-loot/:id/salvage', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.salvageHotLoot(ch, req.params.id, client, h)));

  app.post('/v1/hot-loot/milestones/:level/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.claimRoadMilestone(ch, req.params.level, client, h)));

  app.post('/v1/hot-loot/codex/:count/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.claimCodexMilestone(ch, req.params.count, client, h)));

  app.post('/v1/hot-loot/:id/gift', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.giftHotLoot(ch, req.params.id, req.body?.targetCharacterId, client, h)));

  app.post('/v1/hot-loot/:id/upgrade', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.upgradeHotLoot(ch, req.params.id, { catalystLootId: req.body?.catalystLootId || null }, client, h)));

  app.get('/v1/hot-loot/market', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      HL.getHotLootMarket(ch, { tier: req.query?.tier, category: req.query?.category, q: req.query?.q }, client)));

  app.post('/v1/hot-loot/:id/list', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.listHotLootOnMarket(ch, req.params.id, req.body?.priceCash, client, h)));

  app.post('/v1/hot-loot/market/:listingId/buy', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.buyHotLootListing(ch, req.params.listingId, client, h)));

  app.post('/v1/hot-loot/market/:listingId/cancel', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.cancelHotLootListing(ch, req.params.listingId, client, h)));
}
