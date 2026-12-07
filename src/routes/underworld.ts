import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Underworld — the fixers, gifts, penance, favors and errands
import * as G from '../game.ts';
import * as Underworld from '../underworld.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/underworld', { preHandler: auth }, async (req: DomainValue) =>
      G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Underworld.underworldBoard(ch, client, h)));
    app.post('/v1/underworld/discharge', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Underworld.discharge(ch, client, h)));
    app.post('/v1/underworld/gun/:gunId/sell', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Underworld.sellGunBack(ch, req.params.gunId, client, h)));
    app.post('/v1/underworld/:npc/gift', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Underworld.giftNpc(ch, req.params.npc, client, h)));
    app.post('/v1/underworld/:npc/penance', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Underworld.payPenance(ch, req.params.npc, client, h)));
    app.post('/v1/underworld/:npc/favor', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Underworld.claimFavor(ch, req.params.npc, client, h)));
    app.post('/v1/underworld/:npc/errand', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Underworld.startErrand(ch, req.params.npc, client, h)));
}
