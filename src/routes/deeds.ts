import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Street Deeds — the map as property (the Monopoly layer). Phase 1: claim a named deed mapped to a
import * as Deeds from '../deeds.ts';
import * as G from '../game.ts';
import { buildingAtlas } from '../deedbuildings.ts';
import { deedDiscoveryBoard, investigateDeed } from '../deeddiscovery.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
  app.get('/v1/deeds/buildings', { preHandler: auth }, async (req: DomainValue) => {
    const district = req.query?.district;
    if (district !== undefined && typeof district !== 'string') {
      throw new G.GameError('bad_district', 'Unknown property-atlas district');
    }
    try {
      return await buildingAtlas(pool, { district });
    } catch (err: DomainValue) {
      if (!(err instanceof G.GameError) && err?.message === 'Unknown property-atlas district') {
        throw new G.GameError('bad_district', err.message);
      }
      throw err;
    }
  });
  app.get('/v1/deeds/discovery', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      deedDiscoveryBoard(client, ch, { district: req.query?.district })));
  app.post('/v1/deeds/investigate', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      investigateDeed(ch, { buildingId: req.body?.buildingId, actionId: req.body?.actionId }, client, h)));
  app.get('/v1/deeds', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Deeds.deedBoard(ch, client, h)));
  app.post('/v1/deeds/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Deeds.claimDeed(ch, { name: req.body?.name, district: req.body?.district, buildingId: req.body?.buildingId }, client, h)));
  app.post('/v1/deeds/corner', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Deeds.collectCorner(ch, client, h)));
  app.post('/v1/deeds/shakedown/:targetCharacterId', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Deeds.shakedownCorner(ch, req.params.targetCharacterId, client, h)));
  app.post('/v1/deeds/list', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Deeds.listDeed(ch, req.body?.price, client, h)));
  app.post('/v1/deeds/unlist', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Deeds.unlistDeed(ch, client, h)));
  app.post('/v1/deeds/buy/:sellerCharacterId', { preHandler: auth }, async (req: DomainValue) =>
    G.withTwoCharacters(pool, req.user.sub, req.params.sellerCharacterId, (ch: CharacterRecord, seller: DomainValue, client: PoolClientLike, h: ActionContext) =>
      Deeds.buyDeed(ch, seller, client, h)));
  app.post('/v1/deeds/offers', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Deeds.postDeedOffer(ch, { streetName: req.body?.streetName, amount: req.body?.amount }, client, h)));
  app.post('/v1/deeds/offers/:offerId/cancel', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Deeds.cancelDeedOffer(ch, req.params.offerId, client, h)));
  app.post('/v1/deeds/offers/:offerId/accept', { preHandler: auth }, async (req: DomainValue) => {
    const pre = (await pool.query(
      "SELECT buyer_character FROM street_deed_offers WHERE id=$1 AND status='open'",
      [String(req.params.offerId || '')],
    )).rows[0];
    if (!pre?.buyer_character) {
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Deeds.acceptDeedOffer(ch, req.params.offerId, client, h));
    }
    const buyerAlive = (await pool.query('SELECT id FROM characters WHERE id=$1 AND alive', [pre.buyer_character])).rows[0];
    if (!buyerAlive) {
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Deeds.acceptDeedOffer(ch, req.params.offerId, client, h));
    }
    return G.withTwoCharacters(pool, req.user.sub, pre.buyer_character, (ch: CharacterRecord, buyer: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Deeds.acceptDeedOffer(ch, req.params.offerId, client, h, buyer), { meet: false });
  });
  app.get('/v1/deeds/vault/:sellerCharacterId', { preHandler: auth }, async (req: DomainValue) => {
    const rec = await G.readCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike) => {
      const seller = (await client.query(
        'SELECT id FROM characters WHERE id=$1 AND alive',
        [req.params.sellerCharacterId],
      )).rows[0];
      if (!seller) throw new G.GameError('gone', 'That street has no living steward.');
      return Deeds.deedVaultRecord(client, ch, req.params.sellerCharacterId);
    });
    return { ...rec, live: await Deeds.deedVaultLive(rec.street) };
  });
}
