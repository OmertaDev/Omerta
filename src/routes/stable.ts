import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Stable — owning the dogs and the ponies
import * as G from '../game.ts';
import * as Stable from '../stable.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/stable', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      return Stable.stableBoard(pool, cid || '');
    });
    app.post('/v1/stable/buy', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Stable.buyRacer(ch, req.body?.kind, req.body?.name, client, h)));
    app.post('/v1/stable/train/:racerId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Stable.trainRacer(ch, req.params.racerId, req.body?.stat, client, h)));
    app.post('/v1/stable/list/:racerId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Stable.listRacer(ch, req.params.racerId, req.body?.limit, client, h, req.body?.tactic)));
    app.post('/v1/stable/circuit/:racerId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Stable.raceCircuit(ch, req.params.racerId, req.body?.meet, client, h, req.body?.tactic, req.body?.useTonic === true)));
    app.post('/v1/stable/match/:opponentId', { preHandler: auth }, async (req: DomainValue) =>
      G.withTwoCharacters(pool, req.user.sub, req.params.opponentId, (ch: CharacterRecord, opponent: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Stable.matchRace(ch, opponent, { myRacer: req.body?.myRacer, theirRacer: req.body?.theirRacer, stake: req.body?.stake, tactic: req.body?.tactic }, client, h)));
    app.post('/v1/stable/breed', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Stable.breedRacers(ch, req.body?.sire, req.body?.dam, req.body?.name, client, h)));
    app.post('/v1/stable/stud/:racerId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Stable.setStudFee(ch, req.params.racerId, req.body?.fee, client, h)));
    app.post('/v1/stable/stud/:ownerId/breed', { preHandler: auth }, async (req: DomainValue) =>
      G.withTwoCharacters(pool, req.user.sub, req.params.ownerId, (ch: CharacterRecord, sireOwner: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Stable.breedWithStud(ch, sireOwner, { sire: req.body?.sire, sireId: req.body?.sireId, dam: req.body?.dam, damId: req.body?.damId, myRacer: req.body?.myRacer, theirRacer: req.body?.theirRacer, studId: req.body?.studId, name: req.body?.name, foalName: req.body?.foalName }, client, h), { meet: false }));
    app.post('/v1/stable/stakes/:racerId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Stable.enterStakes(ch, req.params.racerId, client, h, req.body?.tactic)));
}
