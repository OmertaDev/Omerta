import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
import * as G from '../game.ts';
import { currentFlashpointSlot, flashpointCoopBoard, joinFlashpointCoop } from '../flashpoints.ts';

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
    const slot = currentFlashpointSlot();
    return G.withCharacter(
      pool,
      accountId,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => joinFlashpointCoop(ch, roleId, client, h),
      {
        beforeCharacterLock: async (client: PoolClientLike) => {
          await client.query("SELECT pg_advisory_xact_lock(hashtext('flashpoint_coop:' || $1::text))", [String(slot)]);
          const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
          const peerRows = (await client.query(
            'SELECT character_id FROM flashpoint_contributions WHERE slot=$1 AND NOT settled',
            [slot],
          )).rows as Array<{ character_id?: string }>;
          const ids = [...new Set([meRow?.id, ...peerRows.map((r) => r.character_id)].filter((x): x is string => Boolean(x)))].sort();
          for (const cid of ids) {
            await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          }
          return { lockedIds: ids };
        },
      },
    );
  });
}
