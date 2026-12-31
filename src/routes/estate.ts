import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Estate — the compound, the staff, the gala and the auction block
import * as Estate from '../estate.ts';
import * as Made from '../made.ts';
import * as G from '../game.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/made', { preHandler: auth }, async (req: DomainValue) =>
      G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Made.madeBoard(ch, h)));
    app.post('/v1/made', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Made.payDues(ch, client, h)));
    app.get('/v1/estate', { preHandler: auth }, async (req: DomainValue) =>
      G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Estate.estateBoard(ch, client, h)));
    app.post('/v1/estate/upgrade', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Estate.upgradeEstate(ch, client, h, req.body?.currency)));
    app.post('/v1/estate/feature/:id', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Estate.unlockFeature(ch, req.params.id, client, h, req.body?.currency)));
    app.post('/v1/estate/name', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Estate.nameEstate(ch, req.body?.name, client, h, req.body?.currency)));
    app.post('/v1/estate/staff/:id', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Estate.hireStaff(ch, req.params.id, client, h, req.body?.currency)));
    app.delete('/v1/estate/staff/:id', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Estate.dismissStaff(ch, req.params.id, client, h)));
    app.post('/v1/estate/wages', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Estate.payStaffWages(ch, client, h, req.body?.currency)));
    app.post('/v1/estate/gala', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Estate.throwGala(ch, client, h, req.body?.currency)));
    app.post('/v1/estate/gala/attend', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Estate.attendGala(ch, req.body?.hostId, client, h)));
}
