import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Commission, Public Paper, Referendum & Landmarks routes.
import * as G from '../game.ts';
import * as Commission from '../commission.ts';
import * as Landmarks from '../landmarks.ts';
import { cityPaperBoard } from '../arena.ts';
import { invalidateCityBoardCache } from '../agentturn.ts';
import { referendumBoard, castReferendumVote } from '../referendum.ts';
import { publicCacheTtlMs, sendCachedJson } from '../public-cache.ts';
import { dayOf, cityEventOf, cityLawEventOf } from '../rules.ts';

interface CommissionRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  verifyJwtOnce: (req: FastifyRequest) => Promise<void>;
}

type RouteReq = FastifyRequest<{ Params: Record<string, string>; Body?: Record<string, unknown> }>;

interface TypedRouteApp {
  get(path: string, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  get(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

export function register(rawApp: FastifyInstance, { pool, auth, verifyJwtOnce }: CommissionRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;

  app.get('/v1/commission', async (req, reply) =>
    sendCachedJson(req, reply, {
      key: 'v1:commission',
      ttlMs: publicCacheTtlMs(15_000),
      cacheControl: 'public, max-age=15, stale-while-revalidate=60',
      compute: () => Commission.commissionBoard(pool),
    }));
  app.get('/v1/paper/public', async () => {
    const today = dayOf();
    const [paper, commission, bountyRes] = await Promise.all([
      cityPaperBoard(pool).catch(() => ({ day: today, generatedAt: new Date().toISOString(), headline: '', total: 0, sections: [] })),
      Commission.commissionBoard(pool).catch(() => ({ seats: [], families: [], chair: null })),
      pool.query(
        `SELECT c.name AS target_name, b.kind, b.amount
           FROM bounties b
           JOIN characters c ON c.id = b.target_character AND c.alive
          WHERE b.amount > 0 AND (b.expires_at IS NULL OR b.expires_at > now())
          ORDER BY b.amount DESC
          LIMIT 5`,
      ).catch(() => ({ rows: [] })),
    ]);
    return {
      paper,
      commission,
      mostWanted: (bountyRes.rows || []).map((r) => ({
        targetName: String(r.target_name || 'Marked'),
        kind: String(r.kind || 'kill'),
        pot: Number(r.amount || 0),
      })),
      conditions: {
        cityEvent: cityEventOf(today),
        lawEvent: cityLawEventOf(today),
      },
    };
  });
  app.post('/v1/commission/vote', { preHandler: auth }, async (req) => {
    const out = await G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Commission.castVote(ch, req.body?.decree, client, h));
    invalidateCityBoardCache(pool);
    return out;
  });
  app.post('/v1/commission/veto', { preHandler: auth }, async (req) => {
    const out = await G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Commission.vetoDecree(ch, client, h));
    invalidateCityBoardCache(pool);
    return out;
  });
  app.post('/v1/commission/propose', { preHandler: auth }, async (req) => {
    const out = await G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Commission.proposeDecree(ch, req.body?.decree, client, h));
    invalidateCityBoardCache(pool);
    return out;
  });
  app.post('/v1/commission/override', { preHandler: auth }, async (req) => {
    const out = await G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Commission.overrideVeto(ch, client, h));
    invalidateCityBoardCache(pool);
    return out;
  });
  app.get('/v1/commission/ticker', async () => Commission.tickerBallotBoard(pool));
  app.post('/v1/commission/ticker', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Commission.castTickerVote(ch, req.body?.ticker, client, h)));
  app.get('/v1/commission/ordinances', { preHandler: auth }, async () => Commission.ordinanceBoard(pool));
  app.post('/v1/commission/ordinances/vote', { preHandler: auth }, async (req) => {
    const out = await G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Commission.castOrdinanceVote(ch, req.body?.ordinance, client, h));
    invalidateCityBoardCache(pool, 'commission:ordinance');
    return out;
  });
  app.get('/v1/commission/lobby', { preHandler: auth }, async () => Commission.lobbyBoard(pool));
  app.post('/v1/commission/lobby', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Commission.postLobbyPot(ch, {
        motionKind: req.body?.motionKind,
        motionId: req.body?.motionId,
        decree: req.body?.decree,
        ordinance: req.body?.ordinance,
        amount: req.body?.amount,
        fromTreasury: req.body?.fromTreasury,
      }, client, h)));
  app.post('/v1/commission/stipend', { preHandler: auth }, async (req) => {
    const out = await G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Commission.payCommissionStipend(ch, req.body?.amount, client, h));
    invalidateCityBoardCache(pool, 'commission:seats');
    return out;
  });

  app.get('/v1/referendum', async (req, reply) => {
    let accountId: string | null = null;
    try { await verifyJwtOnce(req); accountId = subOf(req) || null; } catch { accountId = null; }
    if (!accountId) {
      return sendCachedJson(req, reply, {
        key: 'v1:referendum:public',
        ttlMs: publicCacheTtlMs(15_000),
        cacheControl: 'public, max-age=15, stale-while-revalidate=60',
        compute: () => referendumBoard(pool, null),
      });
    }
    return referendumBoard(pool, accountId);
  });
  app.post('/v1/referendum/vote', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      castReferendumVote(ch, { proposalId: req.body?.proposalId, choice: req.body?.choice }, client, h)));

  app.get('/v1/landmarks', async (req, reply) =>
    sendCachedJson(req, reply, {
      key: 'v1:landmarks',
      ttlMs: publicCacheTtlMs(15_000),
      cacheControl: 'public, max-age=15, stale-while-revalidate=60',
      compute: () => Landmarks.landmarkBoard(pool),
    }));
  app.post('/v1/landmarks/:districtId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Landmarks.dedicateLandmark(ch, req.params.districtId, req.body?.amount, client, h)));
}
