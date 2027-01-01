import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
import * as G from '../game.ts';
import { publicCacheTtlMs, sendCachedJson } from '../public-cache.ts';
import { dayOf } from '../rules.ts';
import {
  caperBoard,
  cashOutCaper,
  pickCaperPerk,
  playCaperStop,
  publicCaperSeedBoard,
  startCaperRun,
} from '../caper.ts';

type AuthPreHandler = (req: FastifyRequest, reply: unknown) => Promise<unknown> | unknown;
type AuthedReq = FastifyRequest & {
  user: { sub: string };
  query?: Record<string, unknown>;
  params?: Record<string, string>;
  body?: Record<string, unknown>;
};

const stripChar = <T extends Record<string, unknown>>(r: T) => {
  const { character: _c, ...rest } = r;
  return rest;
};

export function register(app: FastifyInstance, { pool, auth }: { pool: DbPool; auth: AuthPreHandler }) {
  app.get('/v1/caper/public', async (req: FastifyRequest, reply: FastifyReply) => {
    const q = (req.query || {}) as Record<string, unknown>;
    const code = String(q.code || q.seedCode || '').trim().toUpperCase().slice(0, 16);
    const ghost = String(q.ghost || '').trim().slice(0, 48);
    // Only cache the canonical daily board in the shared 256-entry public cache so
    // arbitrary user-controlled ?code= / ?ghost= permutations cannot evict hot global routes.
    const isCanonical = !code && !ghost;
    return sendCachedJson(req, reply, {
      key: `v1:caper:public:${dayOf()}`,
      ttlMs: isCanonical ? publicCacheTtlMs(15_000) : 0,
      cacheControl: 'public, max-age=15, stale-while-revalidate=60',
      compute: () => publicCaperSeedBoard(pool, q.code || q.seedCode, q.ghost),
    });
  });

  app.get('/v1/caper/seed/:code', async (req: FastifyRequest) => {
    const params = (req.params || {}) as Record<string, string>;
    const q = (req.query || {}) as Record<string, unknown>;
    return publicCaperSeedBoard(pool, params.code, q.ghost);
  });

  app.get('/v1/caper', { preHandler: auth as never }, async (req: FastifyRequest) => {
    const r = req as AuthedReq;
    const out = await G.readCharacter(pool, r.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      caperBoard(client, ch, r.query || {}),
    );
    return stripChar(out as Record<string, unknown>);
  });

  app.post('/v1/caper/start', { preHandler: auth as never }, async (req: FastifyRequest) => {
    const r = req as AuthedReq;
    const out = await G.withCharacter(pool, r.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      startCaperRun(ch, r.body || {}, client, h),
    );
    return stripChar(out as Record<string, unknown>);
  });

  app.post('/v1/caper/play', { preHandler: auth as never }, async (req: FastifyRequest) => {
    const r = req as AuthedReq;
    const out = await G.withCharacter(pool, r.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      playCaperStop(ch, r.body || {}, client, h),
    );
    return stripChar(out as Record<string, unknown>);
  });

  app.post('/v1/caper/perk', { preHandler: auth as never }, async (req: FastifyRequest) => {
    const r = req as AuthedReq;
    const out = await G.withCharacter(pool, r.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
      pickCaperPerk(ch, r.body || {}, client),
    );
    return stripChar(out as Record<string, unknown>);
  });

  app.post('/v1/caper/cashout', { preHandler: auth as never }, async (req: FastifyRequest) => {
    const r = req as AuthedReq;
    const out = await G.withCharacter(pool, r.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      cashOutCaper(ch, r.body || {}, client, h),
    );
    return stripChar(out as Record<string, unknown>);
  });
}
