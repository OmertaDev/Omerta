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
}

type RouteReq = FastifyRequest<{ Params: Record<string, string>; Body?: Record<string, unknown> }>;

interface TypedRouteApp {
  get(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  delete(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

export function register(rawApp: FastifyInstance, { pool, auth }: CrewRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;

  // ── THE CELLPHONE — inbox + player-to-player DMs ──
  app.get('/v1/phone', { preHandler: auth }, async (req) => Phone.phoneBoard(pool, subOf(req)));
  app.get('/v1/phone/thread/:characterId', { preHandler: auth }, async (req) =>
    Phone.readThread(pool, subOf(req), req.params.characterId));
  app.post('/v1/phone/dm/:characterId', { preHandler: auth }, async (req) =>
    Phone.sendDm(pool, subOf(req), req.params.characterId, req.body?.text));
  app.post('/v1/phone/block/:characterId', { preHandler: auth }, async (req) =>
    Phone.blockLine(pool, subOf(req), req.params.characterId));
  app.delete('/v1/phone/block/:characterId', { preHandler: auth }, async (req) =>
    Phone.unblockLine(pool, subOf(req), req.params.characterId));

  // ── CONTACTS & FAVORS ──
  app.get('/v1/contacts', { preHandler: auth }, async (req) => Contacts.contactsBoard(pool, subOf(req)));
  app.get('/v1/leaderboard/contacts', { preHandler: auth }, async () => Contacts.contactsLeaderboard(pool));
  app.post('/v1/call/fulfill', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const me = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [sub])).rows[0];
    if (!me) throw new G.GameError('no_character', 'No living street.');
    const call = (await pool.query('SELECT npc_character FROM contact_calls WHERE character_id=$1', [me.id])).rows[0];
    if (!call) throw new G.GameError('no_call', 'Nobody is waiting on you.');
    return G.withTwoCharacters(pool, sub, String(call.npc_character), (ch: CharacterRecord, npc: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Contacts.fulfillCall(ch, npc, client, h));
  });
  app.post('/v1/call/decline', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Contacts.declineCall(ch, client)));
  app.get('/v1/favors', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Favors.favorBoard(ch, client, h)));
  app.post('/v1/favors', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Favors.postFavor(ch, {
      goodId: req.body?.goodId, qty: req.body?.qty, pay: req.body?.pay,
      district: req.body?.district, note: req.body?.note, public: req.body?.public, family: req.body?.family,
    }, client, h)));
  app.post('/v1/favors/:id/run', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Favors.runFavor(ch, req.params.id, client, h), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [sub])).rows[0];
        const favRow = (await client.query('SELECT poster_character FROM favors WHERE id=$1', [req.params.id])).rows[0];
        const ids = [...new Set([meRow?.id, favRow?.poster_character].filter(Boolean))].sort();
        for (const cid of ids) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
      },
    });
  });
  app.delete('/v1/favors/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Favors.cancelFavor(ch, req.params.id, client, h)));

  // ── THE CREW & INVITES ──
  app.get('/v1/crew', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Crew.crewBoard(ch, client)));
  app.get('/v1/invites', { preHandler: auth }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return Invites.inviteBoard(pool, subOf(req));
  });
  app.post('/v1/invites', { preHandler: auth }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Invites.issueCrewInvite(ch, client), Crew.CREW_FIRST_CHARACTER_LOCKS);
  });
  app.post('/v1/crew', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.createCrew(ch, req.body?.name, client, h)));
  app.post('/v1/crew/invite', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.inviteToCrew(ch, req.body?.name, client, h),
      Crew.CREW_FIRST_CHARACTER_LOCKS));
  app.post('/v1/crew/accept/:crewId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.acceptInvite(ch, req.params.crewId, client, h), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        await client.query('SELECT id FROM crews WHERE id=$1 FOR UPDATE', [req.params.crewId]);
      },
    }));
  app.post('/v1/crew/decline/:crewId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Crew.declineInvite(ch, req.params.crewId, client)));
  app.post('/v1/crew/leave', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.leaveCrew(ch, client, h),
      Crew.CREW_FIRST_CHARACTER_LOCKS));
  app.delete('/v1/crew/member/:characterId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.kickMember(ch, req.params.characterId, client, h),
      Crew.CREW_FIRST_CHARACTER_LOCKS));
  app.post('/v1/crew/target', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.setCrewTarget(ch, req.body?.name, req.body?.kind, client, h)));
  app.delete('/v1/crew/target', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.clearCrewTarget(ch, client, h)));
  app.post('/v1/crew/recruiting', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.setRecruiting(ch, req.body?.on, client, h),
      Crew.CREW_FIRST_CHARACTER_LOCKS));
  app.post('/v1/crew/autoinvite', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req),
      (ch: CharacterRecord, client: PoolClientLike) => Crew.setCrewAutoinvite(ch, req.body?.on, client)));
  app.post('/v1/crew/ai-starter', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.joinAiStarterCrew(ch, client, h)));
  app.get('/v1/callbacks/dilemma', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Callbacks.dilemmaState(client, ch)));
  app.post('/v1/callbacks/dilemma', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Callbacks.chooseDilemma(ch, req.body?.choice, client, h)));
  app.post('/v1/crew/request/:crewId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.requestJoin(ch, req.params.crewId, client, h), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        await client.query('SELECT id FROM crews WHERE id=$1 FOR UPDATE', [req.params.crewId]);
      },
    }));
  app.post('/v1/crew/request/:characterId/accept', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.acceptRequest(ch, req.params.characterId, client, h),
      Crew.CREW_FIRST_CHARACTER_LOCKS));
  app.delete('/v1/crew/request/:characterId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.declineRequest(ch, req.params.characterId, client, h)));
  app.get('/v1/leaderboard/crews', { preHandler: auth }, async () => Crew.crewLeaderboard(pool));
  app.post('/v1/crew/objective/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.claimObjective(ch, client, h)));
  app.post('/v1/crew/objective/pivot', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Crew.pivotCrewObjective(ch, { kind: req.body?.kind }, client, h),
    Crew.CREW_FIRST_CHARACTER_LOCKS));
  app.post('/v1/crew/sap/:districtId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Crew.sapHegemonTurf(ch, req.params.districtId, client, h)));
}
