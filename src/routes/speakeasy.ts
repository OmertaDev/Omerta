import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Speakeasy — the club, the back-room table, the buyout and the standover
import * as G from '../game.ts';
import * as Speakeasy from '../speakeasy.ts';

class OwnerChangedError extends Error {}

async function withClub(
  pool: DomainValue,
  accountId: DomainValue,
  districtId: DomainValue,
  opts: { requireForSale?: boolean; meet?: boolean },
  fn: (ch: CharacterRecord, owner: DomainValue, client: PoolClientLike, h: ActionContext) => Promise<DomainValue>,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const [clubRes, meRes] = await Promise.all([
      pool.query('SELECT owner_character, sale_price FROM speakeasies WHERE district_id=$1', [districtId]),
      pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [accountId]),
    ]);
    const club = clubRes.rows[0];
    if (!club) throw new G.GameError('no_club', "There's no club in that district.");
    if (opts.requireForSale && club.sale_price == null) throw new G.GameError('not_for_sale', "That club isn't on the market.");
    const myId = meRes.rows[0]?.id;
    const run = async (ch: CharacterRecord, owner: DomainValue, client: PoolClientLike, h: ActionContext) => {
      const locked = (await client.query('SELECT owner_character, sale_price FROM speakeasies WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
      if (!locked) throw new G.GameError('no_club', "There's no club in that district.");
      if (locked.owner_character !== owner.id) throw new OwnerChangedError();
      if (opts.requireForSale && locked.sale_price == null) throw new G.GameError('not_for_sale', "That club isn't on the market.");
      return fn(ch, owner, client, h);
    };
    try {
      if (myId && myId === club.owner_character) {
        throw new G.GameError('self', 'Your own club is off-limits.');
      }
      if (opts.meet === false) {
        return await G.withTwoCharacters(pool, accountId, club.owner_character, run, { meet: false });
      }
      return await G.withTwoCharacters(pool, accountId, club.owner_character, run);
    } catch (err) {
      if (err instanceof OwnerChangedError || (err instanceof G.GameError && err.code === 'no_target')) continue;
      throw err;
    }
  }
  throw new G.GameError('contention', 'The club just changed hands. Try again.');
}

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
    app.post('/v1/speakeasy/:districtId/round', { preHandler: auth }, async (req: DomainValue) =>
      withClub(pool, req.user.sub, req.params.districtId, {}, (ch: CharacterRecord, owner: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Speakeasy.visitSpeakeasy(ch, owner, req.params.districtId, req.body?.round, client, h)));
    app.post('/v1/speakeasy/:districtId/table', { preHandler: auth }, async (req: DomainValue) =>
      withClub(pool, req.user.sub, req.params.districtId, {}, (ch: CharacterRecord, owner: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Speakeasy.playTable(ch, owner, req.params.districtId, req.body?.bet, client, h, req.body?.betType)));
    app.post('/v1/speakeasy/list', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.listSpeakeasy(ch, req.body?.price, client, h)));
    app.post('/v1/speakeasy/unlist', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.unlistSpeakeasy(ch, client, h)));
    app.post('/v1/speakeasy/:districtId/buy', { preHandler: auth }, async (req: DomainValue) =>
      withClub(pool, req.user.sub, req.params.districtId, { requireForSale: true, meet: false }, (ch: CharacterRecord, seller: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Speakeasy.buySpeakeasy(ch, seller, req.params.districtId, client, h)));
    app.post('/v1/speakeasy/decor', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Speakeasy.applyDecor(ch, req.body?.style, client, h)));
    app.post('/v1/speakeasy/:districtId/standover', { preHandler: auth }, async (req: DomainValue) =>
      withClub(pool, req.user.sub, req.params.districtId, { meet: false }, (ch: CharacterRecord, owner: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Speakeasy.standoverSpeakeasy(ch, owner, req.params.districtId, client, h)));
    app.get('/v1/speakeasy/:districtId/booth', { preHandler: auth }, async (req: DomainValue) =>
      Speakeasy.speakeasyBackBooth(pool, String(req.params.districtId || '')));
    app.post('/v1/speakeasy/:districtId/booth/toast', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Speakeasy.toastBackBooth(ch, String(req.params.districtId || ''), (req.body || {}) as Record<string, unknown>, client, h)));
}
