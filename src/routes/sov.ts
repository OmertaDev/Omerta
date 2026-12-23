import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Sovereignty — strongholds, vulnerability windows and sieges
import * as G from '../game.ts';
import * as Sov from '../sov.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/sov', { preHandler: auth }, async (req: DomainValue) =>
      G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Sov.sovBoard(client, h)));
    app.post('/v1/sov/:district/build', { preHandler: auth }, async (req: DomainValue) => {
      const raw = req.body?.windowHour;
      const windowHour = (typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '')) ? raw : NaN;
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Sov.buildSov(ch, req.params.district, windowHour, client, h));
    });
    app.post('/v1/sov/:district/upgrade', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Sov.upgradeSov(ch, req.params.district, client, h)));
    app.post('/v1/sov/:district/fortify', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Sov.fortifySov(ch, req.params.district, client, h, { useLocker: req.body?.useLocker === true })));
    app.post('/v1/sov/upkeep', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Sov.paySovUpkeep(ch, client, h)));
    app.post('/v1/sov/:district/siege', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Sov.siegeSov(ch, req.params.district, client, h)));
    app.post('/v1/sov/collect', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Sov.collectSov(ch, client, h)));
}
