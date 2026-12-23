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

export function register(rawApp: FastifyInstance, { pool, auth }: WorldOpsRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;
  app.get('/v1/bulletin', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const ch = (await pool.query('SELECT account_id FROM characters WHERE account_id=$1 AND alive', [sub])).rows[0];
    if (!ch) return bulletinPublic();
    return bulletinBoard(pool, sub);
  });
  app.post('/v1/bulletin/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => claimBulletin(ch, client, h)));

  // ── THE MEGAPROJECT ──
  app.get('/v1/megaproject', { preHandler: auth }, async (req) => Mega.megaBoard(pool, subOf(req)));
  app.post('/v1/megaproject/cash', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mega.giveCash(ch, req.body?.amount, client, h)));
  app.post('/v1/megaproject/goods', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mega.giveGoods(ch, req.body?.goodId, req.body?.qty, client, h)));
  app.post('/v1/megaproject/omr', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mega.giveOmr(ch, req.body?.amount, client, h)));
  app.post('/v1/megaproject/treasury', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Mega.giveTreasury(ch, req.body?.amount, client, h)));
  app.post('/v1/megaproject/materials', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Mega.giveMaterials(ch, { templateId: req.body?.templateId, qty: req.body?.qty }, client, h)));

  // ── THE DUELING LADDER ──
  app.get('/v1/duels', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Duels.duelBoard(client, ch)));
  app.post('/v1/duels/list', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Duels.listDuel(ch, req.body?.limit, client)));
  app.post('/v1/duels/style', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Duels.pickStyle(ch, req.body?.style, client)));
  app.post('/v1/duels/:targetId', { preHandler: auth }, async (req) =>
    G.withTwoCharacters(pool, subOf(req), req.params.targetId,
      (ch: CharacterRecord, opponent: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Duels.challenge(ch, opponent, req.body?.amount, client, h, { style: req.body?.style })));

  // ── CLUES & LIVING WORLD ──
  app.get('/v1/clues', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Clues.clueBoard(client, ch, h.acct)));
  app.post('/v1/clues/dig', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Clues.dig(ch, client, h)));
  app.post('/v1/clues/answer', { preHandler: auth, bodyLimit: 1024 }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Clues.answer(ch, req.body, client, h)));
  app.get('/v1/world', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.worldBoard(client, ch, h)));
  app.post('/v1/world/:npcId/raid', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.raidNpc(ch, req.params.npcId, client, h)));
  app.get('/v1/npcfamily', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => NpcWar.warBoard(client, ch)));
  app.post('/v1/npcfamily/:gangId/raid', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => NpcWar.raidFamily(ch, req.params.gangId, client, h), {
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
        if (!meRow) return null;
        const myGang = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1 LIMIT 1', [meRow.id])).rows[0]?.gang_id || null;
        if (!myGang) return null;
        const warRow = (await client.query(
          'SELECT declared_by FROM npc_wars WHERE attacker_gang=$1 AND npc_gang=$2 AND NOT resolved AND ends_at > now() LIMIT 1',
          [myGang, req.params.gangId],
        )).rows[0];
        if (!warRow?.declared_by || String(warRow.declared_by) === String(meRow.id)) return null;
        const decRow = (await client.query('SELECT account_id FROM characters WHERE id=$1', [warRow.declared_by])).rows[0];
        if (!decRow?.account_id || String(decRow.account_id) === String(accountId)) return null;
        const liveDec = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [decRow.account_id])).rows[0];
        const charIds = [...new Set([meRow.id, warRow.declared_by, liveDec?.id].filter(Boolean).map(String))].sort();
        for (const cid of charIds) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        }
        const acctIds = [String(accountId), String(decRow.account_id)].sort();
        for (const aid of acctIds) {
          await client.query('SELECT 1 FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
        }
        return null;
      },
    }));
  app.post('/v1/npcfamily/collect', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => NpcWar.collectFamilyTribute(ch, client, h)));
  app.post('/v1/npcfamily/:gangId/war', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => NpcWar.declareNpcWar(ch, req.params.gangId, client, h)));
  app.get('/v1/world/raids', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => World.raidBoard(client, ch.id)));
  app.post('/v1/world/:npcId/plan', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.planRaid(ch, req.params.npcId, client, h)));
  app.post('/v1/world/raids/:id/join', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.joinRaid(ch, req.params.id, client, h)));
  app.post('/v1/world/raids/:id/hire', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.hireRaid(ch, req.params.id, client, h)));
  app.post('/v1/world/raids/:id/dismiss', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.dismissGun(ch, req.params.id, client, h)));
  app.post('/v1/world/raids/:id/leave', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.leaveRaid(ch, req.params.id, client, h)));
  app.post('/v1/world/raids/:id/go', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    let prelockedMemberIds: string[] = [];
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.executeRaid(ch, req.params.id, client, h, prelockedMemberIds), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [sub])).rows[0];
        const memberRows = (await client.query(
          'SELECT character_id FROM world_raid_members WHERE raid_id=$1',
          [req.params.id],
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
  app.post('/v1/world/collect', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.collectFrontier(ch, client, h)));
  app.post('/v1/world/:npcId/invade', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.invadeOutpost(ch, req.params.npcId, client, h)));
  app.post('/v1/world/:npcId/reinforce', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => World.reinforceOutpost(ch, req.params.npcId, req.body?.amount, client, h)));
}
