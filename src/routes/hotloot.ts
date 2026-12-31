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

  app.post('/v1/hot-loot/salvage-bulk', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.salvageBulkHotLoot(ch, { maxTier: req.body?.maxTier }, client, h)));

  app.post('/v1/hot-loot/:id/salvage', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.salvageHotLoot(ch, req.params.id, client, h)));

  app.post('/v1/hot-loot/milestones/:level/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.claimRoadMilestone(ch, req.params.level, client, h)));

  app.post('/v1/hot-loot/codex/:count/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.claimCodexMilestone(ch, req.params.count, client, h)));

  app.post('/v1/hot-loot/:id/gift', { preHandler: auth }, async (req: DomainValue) => {
    const targetCharacterId = req.body?.targetCharacterId ? String(req.body.targetCharacterId).trim() : '';
    return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.giftHotLoot(ch, req.params.id, targetCharacterId, client, h), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        const callerId = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
        const ids = [...new Set([callerId, targetCharacterId].filter(Boolean).map(String))].sort();
        for (const id of ids) {
          await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [id]);
        }
      },
    });
  });

  app.post('/v1/hot-loot/:id/upgrade', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.upgradeHotLoot(ch, req.params.id, {
        catalystLootId: req.body?.catalystLootId || null,
        useMaterials: req.body?.useMaterials === true,
      }, client, h)));

  app.post('/v1/hot-loot/:id/temper', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.temperHotLoot(ch, req.params.id, client, h)));

  app.post('/v1/hot-loot/insure', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.insureLoadout(ch, client, h)));

  app.get('/v1/hot-loot/market', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      HL.getHotLootMarket(ch, { tier: req.query?.tier, category: req.query?.category, q: req.query?.q }, client)));

  app.post('/v1/hot-loot/:id/list', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      HL.listHotLootOnMarket(ch, req.params.id, req.body?.priceCash, client, h)));

  const lockHotLootListingParticipants = (listingId: DomainValue, accountId: DomainValue) => {
    const prelocked = new Set<string>();
    return {
      beforeCharacterLock: async (client: PoolClientLike) => {
        prelocked.clear();
        const callerId = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0]?.id;
        const row = (await client.query('SELECT seller_character_id FROM hot_loot_listings WHERE id=$1', [listingId])).rows[0];
        const ids = [...new Set([callerId, row?.seller_character_id].filter(Boolean).map(String))].sort();
        for (const id of ids) {
          await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [id]);
          prelocked.add(id);
        }
      },
      assertParticipantsLocked: async (client: PoolClientLike) => {
        const row = (await client.query('SELECT seller_character_id FROM hot_loot_listings WHERE id=$1', [listingId])).rows[0];
        if (row?.seller_character_id && !prelocked.has(String(row.seller_character_id))) {
          throw new G.GameError('again', 'The board moved — try again.');
        }
      },
    };
  };

  app.post('/v1/hot-loot/market/:listingId/buy', { preHandler: auth }, async (req: DomainValue) => {
    const lock = lockHotLootListingParticipants(req.params.listingId, req.user.sub);
    return G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      await lock.assertParticipantsLocked(client);
      return HL.buyHotLootListing(ch, req.params.listingId, client, h);
    }, { beforeCharacterLock: lock.beforeCharacterLock });
  });

  app.post('/v1/hot-loot/market/:listingId/cancel', { preHandler: auth }, async (req: DomainValue) => {
    const lock = lockHotLootListingParticipants(req.params.listingId, req.user.sub);
    return G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      await lock.assertParticipantsLocked(client);
      return HL.cancelHotLootListing(ch, req.params.listingId, client, h);
    }, { beforeCharacterLock: lock.beforeCharacterLock });
  });
}
