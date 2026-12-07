import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Fight Circuit — the stable, the exhibition, the belt and the main event
import * as Boxing from '../boxing.ts';
import * as G from '../game.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/boxing', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      return Boxing.boxingBoard(pool, cid || '');
    });
    app.post('/v1/boxing/recruit', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.recruitFighter(ch, req.body?.name, client, h)));
    app.post('/v1/boxing/train', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.trainFighter(ch, req.body?.fighter, req.body?.stat, client, h)));
    app.post('/v1/boxing/list', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.listBout(ch, req.body?.fighter, req.body?.stake, client, h)));
    app.post('/v1/boxing/exhibition', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.exhibitionBout(ch, req.body?.fighter, req.body?.tier, client, h)));
    app.post('/v1/boxing/fight/:opponentId', { preHandler: auth }, async (req: DomainValue) =>
      G.withTwoCharacters(pool, req.user.sub, req.params.opponentId, (ch: CharacterRecord, opponent: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Boxing.fightBout(ch, opponent, req.body, client, h)));
    app.post('/v1/boxing/announce/:opponentId', { preHandler: auth }, async (req: DomainValue) =>
      G.withTwoCharacters(pool, req.user.sub, req.params.opponentId, (ch: CharacterRecord, opponent: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Boxing.announceMainEvent(ch, opponent, req.body, client, h)));
    app.post('/v1/boxing/bout/:id/bet', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.placeBoutBet(ch, req.params.id, req.body, client, h)));
    app.post('/v1/boxing/callout/:fighterId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.callOutChamp(ch, req.params.fighterId, client, h)));
    app.post('/v1/boxing/callout/accept', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Boxing.acceptCallout(ch, client, h)));
}
