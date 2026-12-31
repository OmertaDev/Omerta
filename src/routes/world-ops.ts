import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Bulletin, Megaproject, Duels, Clues, Living World Cartel Raids & NPC Family War routes.
import * as G from '../game.ts';
import * as Mega from '../megaproject.ts';
import * as Duels from '../duels.ts';
import * as Clues from '../clues.ts';
import * as World from '../world.ts';
import * as NpcWar from '../npcwar.ts';
import { bulletinBoard, bulletinPublic, claimBulletin } from '../bulletin.ts';

interface WorldOpsRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

type RouteReq = FastifyRequest<{ Params: Record<string, string>; Body?: Record<string, unknown> }>;
interface TypedRouteApp {
  get(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  delete(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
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

export function register(rawApp: FastifyInstance, { pool, auth }: WorldOpsRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;
  const authed = [auth, rejectNulInput];
  app.get('/v1/bulletin', { preHandler: authed }, async (req) => {
    const sub = subOf(req);
    const ch = (await pool.query('SELECT account_id FROM characters WHERE account_id=$1 AND alive', [sub])).rows[0];
    if (!ch) return bulletinPublic();
    return bulletinBoard(pool, sub);
  });
  app.post('/v1/bulletin/claim', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => claimBulletin(ch, client, h)));

  // ── THE MEGAPROJECT ──
  app.get('/v1/megaproject', { preHandler: authed }, async (req) => Mega.megaBoard(pool, subOf(req)));
  app.post('/v1/megaproject/cash', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mega.giveCash(ch, req.body?.amount, client, h)));
  app.post('/v1/megaproject/goods', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mega.giveGoods(ch, req.body?.goodId, req.body?.qty, client, h)));
  app.post('/v1/megaproject/omr', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mega.giveOmr(ch, req.body?.amount, client, h)));
  app.post('/v1/megaproject/treasury', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mega.giveTreasury(ch, req.body?.amount, client, h)));
  app.post('/v1/megaproject/materials', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Mega.giveMaterials(ch, { templateId: req.body?.templateId, qty: req.body?.qty }, client, h)));

  // ── THE DUELING LADDER ──
  app.get('/v1/duels', { preHandler: authed }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Duels.duelBoard(client, ch)));
  app.post('/v1/duels/list', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Duels.listDuel(ch, req.body?.limit, client)));
  app.post('/v1/duels/style', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Duels.pickStyle(ch, req.body?.style, client)));
  app.post('/v1/duels/:targetId', { preHandler: authed }, async (req) =>
    G.withTwoCharacters(pool, subOf(req), req.params.targetId,
      (ch: CharacterRecord, opponent: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Duels.challenge(ch, opponent, req.body?.amount, client, h, { style: req.body?.style })));

  // ── CLUES & LIVING WORLD ──
  app.get('/v1/clues', { preHandler: authed }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Clues.clueBoard(client, ch, h.acct)));
  app.post('/v1/clues/dig', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Clues.dig(ch, client, h)));
  app.post('/v1/clues/answer', { preHandler: authed, bodyLimit: 1024 }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Clues.answer(ch, req.body, client, h)));
  app.get('/v1/world', { preHandler: authed }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.worldBoard(client, ch, h)));
  app.post('/v1/world/:npcId/raid', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.raidNpc(ch, req.params.npcId, client, h)));
  app.get('/v1/npcfamily', { preHandler: authed }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => NpcWar.warBoard(client, ch)));
  app.post('/v1/npcfamily/:gangId/raid', { preHandler: authed }, async (req) => {
    const sub = subOf(req);
    const gangId = String(req.params.gangId || '');
    const hooks = NpcWar.createNpcRaidLockHooks(sub, gangId);
    return G.withCharacter(
      pool,
      sub,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        NpcWar.raidFamily(ch, gangId, client, h, hooks.prelockedAccounts),
      hooks,
    );
  });
  app.post('/v1/npcfamily/collect', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => NpcWar.collectFamilyTribute(ch, client, h)));
  app.post('/v1/npcfamily/:gangId/war', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => NpcWar.declareNpcWar(ch, req.params.gangId, client, h)));
  app.get('/v1/world/raids', { preHandler: authed }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => World.raidBoard(client, ch.id)));
  app.post('/v1/world/:npcId/plan', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.planRaid(ch, req.params.npcId, client, h)));
  app.post('/v1/world/raids/:id/join', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.joinRaid(ch, req.params.id, client, h)));
  app.post('/v1/world/raids/:id/hire', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.hireRaid(ch, req.params.id, client, h)));
  app.post('/v1/world/raids/:id/dismiss', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.dismissGun(ch, req.params.id, client, h)));
  app.post('/v1/world/raids/:id/leave', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.leaveRaid(ch, req.params.id, client, h)));
  app.post('/v1/world/raids/:id/go', { preHandler: authed }, async (req) => {
    const sub = subOf(req);
    const raidId = String(req.params.id || '');
    if (raidId.includes('\0')) throw new G.GameError('bad_request', 'Invalid control character in input.');
    let prelockedMemberIds: string[] = [];
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.executeRaid(ch, raidId, client, h, prelockedMemberIds), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [sub])).rows[0];
        const memberRows = (await client.query(
          'SELECT character_id FROM world_raid_members WHERE raid_id=$1',
          [raidId],
        )).rows as Array<{ character_id?: string }>;
        const ids = [...new Set([meRow?.id, ...memberRows.map((r) => r.character_id)].filter(Boolean).map(String))].sort();
        prelockedMemberIds = ids;
        const acctIds: string[] = [sub];
        for (const cid of ids) {
          const row = (await client.query('SELECT account_id FROM characters WHERE id=$1 FOR UPDATE', [cid])).rows[0];
          if (row?.account_id) acctIds.push(String(row.account_id));
        }
        for (const aid of [...new Set(acctIds)].sort()) {
          await client.query('SELECT 1 FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
        }
      },
    });
  });
  app.post('/v1/world/collect', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.collectFrontier(ch, client, h)));
  app.post('/v1/world/:npcId/invade', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.invadeOutpost(ch, req.params.npcId, client, h)));
  app.post('/v1/world/:npcId/reinforce', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.reinforceOutpost(ch, req.params.npcId, req.body?.amount, client, h)));
}
