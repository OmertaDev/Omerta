import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Cellphone, Contacts, Favors, Crew, Invites & Callbacks Dilemma routes.
import * as G from '../game.ts';
import * as Phone from '../phone.ts';
import * as Contacts from '../contacts.ts';
import * as Favors from '../favors.ts';
import * as Crew from '../crew.ts';
import * as Invites from '../invites.ts';
import * as Callbacks from '../callbacks.ts';

interface CrewRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  closeAccountSockets?: (accountId: string, code: number, reason: string) => void;
}

type RouteReq = FastifyRequest<{ Params: Record<string, string>; Body?: Record<string, unknown> }>;

interface TypedRouteApp {
  get(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  delete(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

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

export function register(rawApp: FastifyInstance, { pool, auth, closeAccountSockets }: CrewRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;
  const authed = [auth, rejectNulInput];

  // ── THE CELLPHONE — inbox + player-to-player DMs ──
  app.get('/v1/phone', { preHandler: authed }, async (req) => Phone.phoneBoard(pool, subOf(req)));
  app.get('/v1/phone/thread/:characterId', { preHandler: authed }, async (req) =>
    Phone.readThread(pool, subOf(req), req.params.characterId));
  app.post('/v1/phone/dm/:characterId', { preHandler: authed }, async (req) =>
    Phone.sendDm(pool, subOf(req), req.params.characterId, req.body?.text));
  app.post('/v1/phone/block/:characterId', { preHandler: authed }, async (req) =>
    Phone.blockLine(pool, subOf(req), req.params.characterId));
  app.delete('/v1/phone/block/:characterId', { preHandler: authed }, async (req) =>
    Phone.unblockLine(pool, subOf(req), req.params.characterId));

  // ── CONTACTS & FAVORS ──
  app.get('/v1/contacts', { preHandler: authed }, async (req) => Contacts.contactsBoard(pool, subOf(req)));
  app.get('/v1/leaderboard/contacts', { preHandler: authed }, async () => Contacts.contactsLeaderboard(pool));
  app.post('/v1/call/fulfill', { preHandler: authed }, async (req) => {
    const sub = subOf(req);
    const me = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [sub])).rows[0];
    if (!me) throw new G.GameError('no_character', 'No living street.');
    const call = (await pool.query('SELECT npc_character FROM contact_calls WHERE character_id=$1', [me.id])).rows[0];
    if (!call) throw new G.GameError('no_call', 'Nobody is waiting on you.');
    return G.withTwoCharacters(pool, sub, String(call.npc_character), (ch: CharacterRecord, npc: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Contacts.fulfillCall(ch, npc, client, h));
  });
  app.post('/v1/call/decline', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Contacts.declineCall(ch, client)));
  app.get('/v1/favors', { preHandler: authed }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Favors.favorBoard(ch, client, h)));
  app.post('/v1/favors', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Favors.postFavor(ch, {
      goodId: req.body?.goodId, qty: req.body?.qty, pay: req.body?.pay,
      district: req.body?.district, note: req.body?.note, public: req.body?.public, family: req.body?.family,
    }, client, h)));
  app.post('/v1/favors/:id/run', { preHandler: authed }, async (req) => {
    const sub = subOf(req);
    const favorId = String(req.params.id || '');
    if (favorId.includes('\0')) throw new G.GameError('bad_request', 'Invalid control character in input.');
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Favors.runFavor(ch, favorId, client, h), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [sub])).rows[0];
        const favRow = (await client.query('SELECT poster_character FROM favors WHERE id=$1', [favorId])).rows[0];
        const ids = [...new Set([meRow?.id, favRow?.poster_character].filter(Boolean))].sort();
        for (const cid of ids) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
      },
    });
  });
  app.delete('/v1/favors/:id', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Favors.cancelFavor(ch, req.params.id, client, h)));

  // ── THE CREW & INVITES ──
  app.get('/v1/crew', { preHandler: authed }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Crew.crewBoard(ch, client)));
  app.get('/v1/invites', { preHandler: authed }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return Invites.inviteBoard(pool, subOf(req));
  });
  app.post('/v1/invites', { preHandler: authed }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Invites.issueCrewInvite(ch, client), Crew.CREW_FIRST_CHARACTER_LOCKS);
  });
  app.post('/v1/crew', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.createCrew(ch, req.body?.name, client, h)));
  app.post('/v1/crew/invite', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.inviteToCrew(ch, req.body?.name, client, h),
      Crew.CREW_FIRST_CHARACTER_LOCKS));
  app.post('/v1/crew/accept/:crewId', { preHandler: authed }, async (req) => {
    const crewId = String(req.params.crewId || '');
    if (crewId.includes('\0')) throw new G.GameError('bad_request', 'Invalid control character in input.');
    return G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.acceptInvite(ch, crewId, client, h), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        await client.query('SELECT id FROM crews WHERE id=$1 FOR UPDATE', [crewId]);
      },
    });
  });
  app.post('/v1/crew/decline/:crewId', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Crew.declineInvite(ch, req.params.crewId, client)));
  app.post('/v1/crew/leave', { preHandler: authed }, async (req) => {
    const sub = subOf(req);
    const r = await G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.leaveCrew(ch, client, h),
      Crew.CREW_FIRST_CHARACTER_LOCKS);
    closeAccountSockets?.(sub, 4009, 'crew_changed');
    return r;
  });
  app.delete('/v1/crew/member/:characterId', { preHandler: authed }, async (req) => {
    const r = await G.withCharacter(pool, subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.kickMember(ch, req.params.characterId, client, h),
      Crew.CREW_FIRST_CHARACTER_LOCKS);
    try {
      const tid = req.params.characterId;
      if (tid && closeAccountSockets) {
        const acc = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [tid])).rows[0];
        if (acc?.account_id) closeAccountSockets(String(acc.account_id), 4009, 'crew_changed');
      }
    } catch (e: unknown) {
      const errCode = (e as { code?: unknown } | null)?.code;
      console.error('crew kick socket-close (post-commit, non-fatal)', errCode || e);
    }
    return r;
  });
  app.post('/v1/crew/target', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.setCrewTarget(ch, req.body?.name, req.body?.kind, client, h)));
  app.delete('/v1/crew/target', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.clearCrewTarget(ch, client, h)));
  app.post('/v1/crew/recruiting', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.setRecruiting(ch, req.body?.on, client, h),
      Crew.CREW_FIRST_CHARACTER_LOCKS));
  app.post('/v1/crew/autoinvite', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req),
      (ch: CharacterRecord, client: PoolClientLike) => Crew.setCrewAutoinvite(ch, req.body?.on, client)));
  app.post('/v1/crew/ai-starter', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.joinAiStarterCrew(ch, client, h)));
  app.get('/v1/callbacks/dilemma', { preHandler: authed }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Callbacks.dilemmaState(client, ch)));
  app.post('/v1/callbacks/dilemma', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Callbacks.chooseDilemma(ch, req.body?.choice, client, h)));
  app.post('/v1/crew/request/:crewId', { preHandler: authed }, async (req) => {
    const crewId = String(req.params.crewId || '');
    if (crewId.includes('\0')) throw new G.GameError('bad_request', 'Invalid control character in input.');
    return G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.requestJoin(ch, crewId, client, h), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        await client.query('SELECT id FROM crews WHERE id=$1 FOR UPDATE', [crewId]);
      },
    });
  });
  app.post('/v1/crew/request/:characterId/accept', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.acceptRequest(ch, req.params.characterId, client, h),
      Crew.CREW_FIRST_CHARACTER_LOCKS));
  app.delete('/v1/crew/request/:characterId', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.declineRequest(ch, req.params.characterId, client, h)));
  app.get('/v1/leaderboard/crews', { preHandler: authed }, async () => Crew.crewLeaderboard(pool));
  app.post('/v1/crew/objective/claim', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.claimObjective(ch, client, h)));
  app.post('/v1/crew/objective/pivot', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Crew.pivotCrewObjective(ch, { kind: req.body?.kind }, client, h),
    Crew.CREW_FIRST_CHARACTER_LOCKS));
  app.post('/v1/crew/sap/:districtId', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.sapHegemonTurf(ch, req.params.districtId, client, h)));
}
