import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Smuggling convoys — loading, guards, insurance, the road and the ambush
import * as Convoy from '../convoy.ts';
import * as G from '../game.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.post('/v1/convoy', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.openConvoy(ch, req.body?.to, req.body?.goodId, req.body?.qty, client, h,
        { cargoKind: req.body?.cargoKind, drugId: req.body?.drugId })));
    app.post('/v1/convoy/load', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.loadConvoy(ch, req.body?.goodId, req.body?.qty, client, h)));
    app.post('/v1/convoy/depart', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.departConvoy(ch, req.body?.guards, !!req.body?.insure, client, h,
        { leadCarId: req.body?.leadCarId, escortReward: req.body?.escortReward })));
    app.post('/v1/convoy/:id/escort', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.claimConvoyEscort(ch, req.params.id, client, h)));
    app.post('/v1/convoy/cancel', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.cancelConvoy(ch, client, h)));
    app.post('/v1/convoy/:id/ambush', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.ambushConvoy(ch, req.params.id, client, h)));
    app.post('/v1/convoy/:id/collect', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.collectConvoy(ch, req.params.id, client, h)));
    // ── CONVOYS → Tier 4 ──
    app.post('/v1/convoy/rig/:kind', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.buyRig(ch, req.params.kind, client, h)));
    app.post('/v1/convoy/rig/upgrade', { preHandler: auth }, async (req: DomainValue) => {
      const track = req.body?.track;
      if (track !== 'engine' && track !== 'armor') {
        throw new G.GameError('bad_track', "Upgrade 'engine' or 'armor'.");
      }
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Convoy.upgradeRig(ch, track, client, h));
    });
}
