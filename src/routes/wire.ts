import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
import * as G from '../game.ts';
import { WIRE } from '../rules.ts';
import * as Wire from '../wire.ts';

export function register(app: DomainValue, { pool, auth }: DomainValue) {
  app.get('/v1/wire', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Wire.wireBoard(ch, client, h)));
  app.post('/v1/wire/tap/:targetId', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Wire.placeTap(ch, req.params.targetId, client, h, { currency: req.body?.currency })));
  app.post('/v1/wire/sweep', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Wire.sweepBugs(ch, client, h, { currency: req.body?.currency })));
  app.post('/v1/wire/subscribe', { preHandler: auth }, async (req: DomainValue) => {
    const rawTier = req.body?.tier;
    let tier: number | undefined;
    if (rawTier !== undefined && rawTier !== null) {
      if ((typeof rawTier !== 'number' && typeof rawTier !== 'string') || (typeof rawTier === 'string' && !/^\d+$/.test(rawTier.trim()))) {
        throw new G.GameError('bad_tier', 'Invalid Street Wire subscription tier.');
      }
      const parsed = Number(rawTier);
      if (!Number.isSafeInteger(parsed) || !WIRE.SUB_TIERS.some((t: DomainValue) => t.tier === parsed)) {
        throw new G.GameError('bad_tier', 'Invalid Street Wire subscription tier.');
      }
      tier = parsed;
    }
    return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Wire.subscribeWire(ch, tier, client, h));
  });
  app.post('/v1/wire/watch/:targetId', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Wire.enrollWatch(ch, req.params.targetId, client, h)));
  app.delete('/v1/wire/watch/:targetId', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Wire.cancelWatch(ch, req.params.targetId, client, h)));
  app.post('/v1/wire/trace', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Wire.traceBugs(ch, client, h)));
  app.post('/v1/wire/dossier/:targetId', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Wire.pullDossier(ch, req.params.targetId, client, h)));
  app.post('/v1/wire/disinfo', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Wire.plantDisinfo(ch, client, h)));
  app.post('/v1/wire/informant/:targetId', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Wire.recruitInformant(ch, req.params.targetId, client, h)));
  app.post('/v1/wire/rig', { preHandler: auth }, async (req: DomainValue) =>
    Wire.craftWireBypassRig(pool, req.user.sub, req.headers['idempotency-key']));
}
