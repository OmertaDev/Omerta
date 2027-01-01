import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Street Races — the circuit, the strip, pink slips, nitrous and the Grand Prix
import * as G from '../game.ts';
import * as Races from '../races.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/races', { preHandler: auth }, async (req: DomainValue) =>
      G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Races.raceBoard(ch, client, h)));
    app.post('/v1/races/npc', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Races.raceNpc(ch, req.body?.car, req.body?.tier, req.body?.nos === true, client, h)));
    app.post('/v1/races/tune/:carId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Races.tuneCar(ch, req.params.carId, client, h)));
    app.post('/v1/races/nos/:carId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Races.buyNos(ch, req.params.carId, client, h)));
    app.post('/v1/races/list/:carId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Races.listRace(ch, req.params.carId, req.body?.limit, client, h)));
    app.post('/v1/races/unlist/:carId', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Races.unlistRace(ch, req.params.carId, client, h)));
    app.post('/v1/races/pinkslip/:carId', { preHandler: auth }, async (req: DomainValue) => {
      if (req.body?.on !== undefined && typeof req.body.on !== 'boolean') {
        throw new G.GameError('bad_input', 'The on flag must be a boolean.');
      }
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Races.pinkSlipList(ch, req.params.carId, req.body?.on, client, h));
    });
    app.post('/v1/races/challenge/:ownerId', { preHandler: auth }, async (req: DomainValue) =>
      G.withTwoCharacters(pool, req.user.sub, req.params.ownerId, (ch: CharacterRecord, opponent: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Races.raceChallenge(ch, opponent, { ...(req.body || {}), myCar: req.body?.myCar, theirCar: req.body?.theirCar, wager: req.body?.wager, nos: req.body?.nos === true }, client, h)));
    app.post('/v1/races/pinks/:ownerId', { preHandler: auth }, async (req: DomainValue) =>
      G.withTwoCharacters(pool, req.user.sub, req.params.ownerId, (ch: CharacterRecord, opponent: DomainValue, client: PoolClientLike, h: ActionContext) =>
        Races.pinkSlipRace(ch, opponent, { ...(req.body || {}), myCar: req.body?.myCar, theirCar: req.body?.theirCar, nos: req.body?.nos === true }, client, h)));
    app.post('/v1/races/gp', { preHandler: auth }, async (req: DomainValue) => {
      if (req.body?.nos !== undefined && typeof req.body.nos !== 'boolean') {
        throw new G.GameError('bad_input', 'The nos flag must be a boolean.');
      }
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Races.enterGrandPrix(ch, req.body?.car, client, h, req.body?.nos));
    });
}
