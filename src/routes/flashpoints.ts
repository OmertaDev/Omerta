import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
import * as G from '../game.ts';
import { createFlashpointCoopLockHooks, flashpointCoopBoard, hireFlashpointMerc, joinFlashpointCoop } from '../flashpoints.ts';

interface AuthRequest extends FastifyRequest {
  user: { sub: string };
}

interface FlashpointJoinRequest extends AuthRequest {
  body: { roleId?: unknown } | null | undefined;
}

function hasNulByte(val: unknown): boolean {
  if (typeof val === 'string') return val.includes('\0');
  if (Array.isArray(val)) return val.some(hasNulByte);
  if (val && typeof val === 'object') return Object.values(val).some(hasNulByte);
  return false;
}

async function rejectNulInput(req: FastifyRequest): Promise<void> {
  if (hasNulByte(req.params) || hasNulByte(req.query) || hasNulByte(req.body)) {
    throw new G.GameError('bad_request', 'Invalid control character in input.');
  }
}

export function register(
  app: FastifyInstance,
  { pool, auth }: { pool: DbPool; auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> },
): void {
  const authed = [auth, rejectNulInput];
  app.get('/v1/flashpoints/coop', { preHandler: authed }, async (req: FastifyRequest) => {
    const accountId = (req as AuthRequest).user.sub;
    return G.readCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike) =>
      flashpointCoopBoard(client, ch, accountId));
  });

  app.post('/v1/flashpoints/coop/join', { preHandler: authed }, async (rawReq: FastifyRequest) => {
    const req = rawReq as FlashpointJoinRequest;
    const accountId = req.user.sub;
    const roleId = req.body?.roleId;
    // Canonical lock order via createFlashpointCoopLockHooks: pg_advisory_xact_lock -> sorted characters.
    const hooks = createFlashpointCoopLockHooks(accountId);
    return G.withCharacter(
      pool,
      accountId,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        joinFlashpointCoop(ch, roleId, client, h, { expectedSlot: hooks.slot, prelockedCharIds: hooks.lockedIds }),
      hooks,
    );
  });

  app.post('/v1/flashpoints/coop/merc', { preHandler: authed }, async (rawReq: FastifyRequest) => {
    const req = rawReq as FastifyRequest & { user: { sub: string }; body?: { roleId?: string; settleNow?: boolean } };
    const accountId = req.user.sub;
    const hooks = createFlashpointCoopLockHooks(accountId);
    return G.withCharacter(
      pool,
      accountId,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        hireFlashpointMerc(ch, { roleId: req.body?.roleId, settleNow: Boolean(req.body?.settleNow) }, client, h, { expectedSlot: hooks.slot, prelockedCharIds: hooks.lockedIds }),
      hooks,
    );
  });
}
