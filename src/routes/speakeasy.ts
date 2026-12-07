import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Speakeasy — the club, the back-room table, the buyout and the standover
import * as G from '../game.ts';
import * as Speakeasy from '../speakeasy.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/speakeasy', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      return Speakeasy.speakeasyBoard(pool, cid || '');
    });
    app.post('/v1/speakeasy/:districtId/open', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.openSpeakeasy(ch, req.params.districtId, client, h)));
    app.post('/v1/speakeasy/collect', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.collectSpeakeasy(ch, client, h)));
    app.post('/v1/speakeasy/upgrade', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.upgradeSpeakeasy(ch, client, h)));
    app.post('/v1/speakeasy/name', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.nameSpeakeasy(ch, req.body?.name, client, h)));
    app.post('/v1/speakeasy/:districtId/bottle', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.bottleService(ch, req.params.districtId, req.body?.bottle, client, h)));
    app.post('/v1/speakeasy/:districtId/stock', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.stockSpeakeasyCellar(ch, req.params.districtId, req.body?.goodId, client, h)));
    app.post('/v1/speakeasy/:districtId/round', { preHandler: auth }, async (req: DomainValue) => {
      const club = (await pool.query('SELECT owner_character FROM speakeasies WHERE district_id=$1', [req.params.districtId])).rows[0];
      if (!club) throw new G.GameError('no_club', "There's no club in that district.");
      return G.withTwoCharacters(pool, req.user.sub, club.owner_character, (ch: CharacterRecord, owner: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Speakeasy.visitSpeakeasy(ch, owner, req.params.districtId, req.body?.round, client, h));
    });
    app.post('/v1/speakeasy/:districtId/table', { preHandler: auth }, async (req: DomainValue) => {
      const club = (await pool.query('SELECT owner_character FROM speakeasies WHERE district_id=$1', [req.params.districtId])).rows[0];
      if (!club) throw new G.GameError('no_club', "There's no club in that district.");
      return G.withTwoCharacters(pool, req.user.sub, club.owner_character, (ch: CharacterRecord, owner: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Speakeasy.playTable(ch, owner, req.params.districtId, req.body?.bet, client, h));
    });
    app.post('/v1/speakeasy/list', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.listSpeakeasy(ch, req.body?.price, client, h)));
    app.post('/v1/speakeasy/unlist', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.unlistSpeakeasy(ch, client, h)));
    app.post('/v1/speakeasy/:districtId/buy', { preHandler: auth }, async (req: DomainValue) => {
      const club = (await pool.query('SELECT owner_character, sale_price FROM speakeasies WHERE district_id=$1', [req.params.districtId])).rows[0];
      if (!club) throw new G.GameError('no_club', "There's no club in that district.");
      if (club.sale_price == null) throw new G.GameError('not_for_sale', "That club isn't on the market.");
      return G.withTwoCharacters(pool, req.user.sub, club.owner_character, (ch: CharacterRecord, seller: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Speakeasy.buySpeakeasy(ch, seller, req.params.districtId, client, h));
    });
    app.post('/v1/speakeasy/decor', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.applyDecor(ch, req.body?.style, client, h)));
    app.post('/v1/speakeasy/:districtId/standover', { preHandler: auth }, async (req: DomainValue) => {
      const club = (await pool.query('SELECT owner_character FROM speakeasies WHERE district_id=$1', [req.params.districtId])).rows[0];
      if (!club) throw new G.GameError('no_club', "There's no club in that district.");
      return G.withTwoCharacters(pool, req.user.sub, club.owner_character, (ch: CharacterRecord, owner: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Speakeasy.standoverSpeakeasy(ch, owner, req.params.districtId, client, h));
    });
}
