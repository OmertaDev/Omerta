import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Family, Roster, District Turf & War Bond routes.
import * as G from '../game.ts';
import * as S from '../social.ts';
import * as V from '../vanity.ts';
import * as Exchange from '../exchange.ts';
import * as Territory from '../territory.ts';
import * as World from '../world.ts';
import { createWarBookLockHooks } from '../social/gangs.ts';
import { getCachedValue, publicCacheTtlMs, sendCachedJson } from '../public-cache.ts';
import {
  CHARTERS,
  DISTRICTS,
  FAMILY_CHARTER,
  M3,
  districtNeighbours,
  familyCharterOf,
  foundationBleedMult,
  foundationBustMult,
  foundationOf,
  hospitalized,
  jailed,
  liberationCost,
  safeHoused,
  sealOf,
  syndicateOf,
  territoryRankOf,
  witproActive,
  worldNpcOf,
} from '../rules.ts';

interface GangsRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  closeAccountSockets: (accountId: string, code: number, reason: string) => void;
  bountyRefundLockHooks: (targetId: string, rawKind: unknown, accountId: string) => Record<string, unknown>;
}

type RouteReq = FastifyRequest<{
  Params: Record<string, string>;
  Querystring: Record<string, string | undefined>;
  Body?: Record<string, unknown>;
}>;

interface TypedRouteApp {
  get(path: string, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  get(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  delete(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

function assertGangRouteActor(ch: CharacterRecord, verb: string) {
  if (jailed(ch)) throw new G.GameError('jailed', `Cannot ${verb} from lockup.`);
  if (hospitalized(ch)) throw new G.GameError('hosp', `Recover from the hospital before you ${verb}.`);
  if (safeHoused(ch)) throw new G.GameError('safe', `Surface from the safehouse before you ${verb}.`);
  if (witproActive(ch)) throw new G.GameError('witpro', `Cannot ${verb} under witness protection.`);
}

export function register(rawApp: FastifyInstance, { pool, auth, closeAccountSockets, bountyRefundLockHooks }: GangsRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;

  // ── M3: family (§5.5) ──
  app.post('/v1/gangs', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.createGang(ch, req.body?.name, req.body?.tag, client, h)));
  app.post('/v1/gangs/:id/join', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.joinGang(ch, req.params.id, client, h)));
  app.post('/v1/gangs/recruiting', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.setGangRecruiting(ch, req.body?.openJoin, client, h, { probationJoin: req.body?.probationJoin })));
  app.post('/v1/gangs/armory/draw', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.drawArmory(ch, req.body?.rounds, client, h)));
  app.post('/v1/gangs/locker/donate', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.donateGangMaterial(ch, { templateId: req.body?.templateId, qty: req.body?.qty }, client, h)));
  app.post('/v1/gangs/locker/forge-ammo', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.forgeGangAmmo(ch, { steelQty: req.body?.steelQty, qty: req.body?.qty }, client, h)));
  app.post('/v1/gangs/invite', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.inviteGangMember(ch, req.body, client, h)));
  app.post('/v1/gangs/leave', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const r = await G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.leaveGang(ch, client, h));
    closeAccountSockets(sub, 4009, 'gang_changed');
    return r;
  });
  app.post('/v1/gangs/kick', { preHandler: auth }, async (req) => {
    const r = await G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.kickMember(ch, req.body?.characterId, client, h));
    try {
      const tid = req.body?.characterId;
      if (tid) {
        const acc = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [tid])).rows[0];
        if (acc) closeAccountSockets(String(acc.account_id), 4009, 'gang_changed');
      }
    } catch (e: unknown) {
      const errCode = (e as { code?: unknown } | null)?.code;
      console.error('kick socket-close (post-commit, non-fatal)', errCode || e);
    }
    return r;
  });
  app.post('/v1/gangs/promote', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.promoteMember(ch, req.body?.characterId, req.body?.role, client, h)));
  app.post('/v1/gangs/tribute', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const hooks = createWarBookLockHooks(sub);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.tribute(ch, req.body?.amount, client, h, hooks.prelocked, hooks.prelockedAccounts), hooks);
  });
  app.post('/v1/gangs/tribute/omr', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.tributeOmr(ch, req.body?.amount, client, h)));
  app.get('/v1/gangs/bonds', { preHandler: auth }, async (req) =>
    S.warBondsBoard(pool, req.query?.gangId || null, subOf(req) || null));
  app.post('/v1/gangs/bonds', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.issueWarBond(ch, { principal: req.body?.principal, amount: req.body?.amount, yieldBps: req.body?.yieldBps, revShareBps: req.body?.revShareBps }, client, h)));
  app.post('/v1/gangs/bonds/:id/buy', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.buyWarBond(ch, req.params.id, client, h)));
  app.post('/v1/gangs/bonds/:id/repay', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const meRow = (await pool.query(
      `SELECT c.id, gm.gang_id, gm.role
         FROM characters c
         LEFT JOIN gang_members gm ON gm.character_id = c.id
        WHERE c.account_id=$1 AND c.alive
        LIMIT 1`,
      [sub],
    )).rows[0] as { id?: string; gang_id?: string | null; role?: string | null } | undefined;
    if (!meRow?.id) throw new G.GameError('no_character', 'No living street.');
    if (!meRow.gang_id) throw new G.GameError('no_gang', 'You are not in a family.');
    if (meRow.role !== 'boss' && meRow.role !== 'underboss') {
      throw new G.GameError('rank', 'Only the boss or underboss repays family war bonds.');
    }
    const bond = (await pool.query(
      'SELECT status, holder_account, holder_character FROM gang_war_bonds WHERE id=$1 AND gang_id=$2',
      [req.params.id, meRow.gang_id],
    )).rows[0] as { status?: string; holder_account?: string | null; holder_character?: string | null } | undefined;
    if (!bond) throw new G.GameError('no_bond', 'No such war bond on your family books.');
    if (bond.status !== 'active') throw new G.GameError('not_active', 'Only an active funded war bond can be repaid.');
    const holder = bond.holder_character
      ? (await pool.query('SELECT id FROM characters WHERE id=$1 AND alive', [bond.holder_character])).rows[0]
      : (bond.holder_account
        ? (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [bond.holder_account])).rows[0]
        : null);
    if (!holder || holder.id === meRow.id) {
      return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        S.repayWarBond(ch, req.params.id, req.body?.amount, client, h));
    }
    return G.withTwoCharacters(pool, sub, String(holder.id), (ch: CharacterRecord, lockedHolder: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.repayWarBond(ch, req.params.id, req.body?.amount, client, h, lockedHolder), { meet: false });
  });
  app.post('/v1/gangs/stipend/cash', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const targetId = req.body?.characterId ? String(req.body.characterId) : null;
    const amount = req.body?.amount;
    const meRow = (await pool.query(
      `SELECT c.id, gm.gang_id, gm.role
         FROM characters c
         LEFT JOIN gang_members gm ON gm.character_id = c.id
        WHERE c.account_id=$1 AND c.alive
        LIMIT 1`,
      [sub],
    )).rows[0] as { id?: string; gang_id?: string | null; role?: string | null } | undefined;
    if (!meRow?.id) throw new G.GameError('no_character', 'No living street.');
    if (!meRow.gang_id) throw new G.GameError('no_gang', 'You are not in a family.');
    if (meRow.role !== 'boss' && meRow.role !== 'underboss') {
      throw new G.GameError('rank', 'Only the boss or underboss pays family stipends.');
    }
    const recipientId = targetId || String(meRow.id);
    if (recipientId === String(meRow.id)) {
      return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.distributeCashStipend(ch, ch, amount, client, h));
    }
    const memberRow = (await pool.query(
      'SELECT 1 FROM gang_members WHERE gang_id=$1 AND character_id=$2',
      [meRow.gang_id, recipientId],
    )).rows[0];
    if (!memberRow) {
      throw new G.GameError('no_member', 'Stipends only go to made members of your own family.');
    }
    return G.withTwoCharacters(pool, sub, recipientId, (ch: CharacterRecord, recipient: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.distributeCashStipend(ch, recipient, amount, client, h), { meet: false });
  });
  app.post('/v1/gangs/stipend', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const targetId = req.body?.characterId ? String(req.body.characterId) : null;
    const meRow = (await pool.query(
      `SELECT c.id, gm.gang_id, gm.role
         FROM characters c
         LEFT JOIN gang_members gm ON gm.character_id = c.id
        WHERE c.account_id=$1 AND c.alive
        LIMIT 1`,
      [sub],
    )).rows[0] as { id?: string; gang_id?: string | null; role?: string | null } | undefined;
    if (!meRow?.id) throw new G.GameError('no_character', 'Create a character first.');
    if (!meRow.gang_id) throw new G.GameError('no_gang', 'You are not in a family.');
    if (meRow.role !== 'boss' && meRow.role !== 'underboss') {
      throw new G.GameError('rank', 'Only the boss or underboss can issue a family stipend.');
    }
    const rawAmount = req.body?.amount;
    if (
      (typeof rawAmount !== 'number' && typeof rawAmount !== 'string')
      || (typeof rawAmount === 'number' && !Number.isFinite(rawAmount))
      || (typeof rawAmount === 'string' && !/^\s*[+-]?\d+(?:\.\d+)?\s*$/.test(rawAmount))
    ) {
      throw new G.GameError('amount', 'Invalid $OMR stipend amount.');
    }
    if (!targetId || targetId === String(meRow.id)) {
      return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        assertGangRouteActor(ch, 'issue a family stipend');
        return Exchange.redeemGangStipend(ch, ch, req.body?.amount, client, h);
      });
    }
    const memberRow = (await pool.query(
      'SELECT 1 FROM gang_members WHERE gang_id=$1 AND character_id=$2',
      [meRow.gang_id, targetId],
    )).rows[0];
    if (!memberRow) {
      throw new G.GameError('not_member', 'Recipient is not in your family.');
    }
    return G.withTwoCharacters(pool, sub, targetId, (ch: CharacterRecord, recipient: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertGangRouteActor(ch, 'issue a family stipend');
      return Exchange.redeemGangStipend(ch, recipient, req.body?.amount, client, h);
    }, { meet: false, requireKnown: false });
  });
  app.post('/v1/gangs/war/truce', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const hooks = createWarBookLockHooks(sub);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.proposeOrAcceptWarTruce(ch, client, h, { action: req.body?.action, reparationsBps: req.body?.reparationsBps }, hooks.prelocked, hooks.prelockedAccounts), hooks);
  });
  app.post('/v1/gangs/war/:targetGangId', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const hooks = createWarBookLockHooks(sub, [req.params.targetGangId]);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.declareWar(ch, req.params.targetGangId, client, h, { mode: req.body?.mode }, hooks.prelocked, hooks.prelockedAccounts), hooks);
  });
  app.post('/v1/districts/:id/seize', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.seizeDistrict(ch, req.params.id, client, h)));
  app.post('/v1/districts/:id/watch', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.setWatch(ch, req.params.id, req.body?.hour, client, h)));
  app.get('/v1/roster', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.rosterOf(client, h.owned.gangId)));
  app.post('/v1/roster/:post', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.assignPost(ch, req.body?.memberId, req.params.post, client, h)));
  app.delete('/v1/roster/:post', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.vacatePost(ch, req.params.post, client, h)));
  app.post('/v1/districts/:id/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.stakeClaim(ch, req.params.id, req.body?.amount, client, h)));
  app.post('/v1/districts/:id/skirmish', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Territory.skirmishDistrict(ch, req.params.id, client, h)));
  app.post('/v1/districts/:id/coalition-contribute', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.contributeCoalitionTurf(ch, req.params.id, req.body?.leadGangId ? { amount: req.body?.amount, leadGangId: req.body?.leadGangId } : req.body?.amount, client, h)));

  // ── Family contracts & vanity ──
  app.post('/v1/gangs/contract/:targetId', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const hooks = bountyRefundLockHooks(req.params.targetId, req.body?.kind, sub) as Record<string, unknown> & { prelockedCharIds?: Set<string> };
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.postFamilyContract(ch, req.params.targetId, req.body?.amount, client, h,
      { kind: req.body?.kind, reason: req.body?.reason, hours: req.body?.hours, anon: req.body?.anon, prelockedCharIds: hooks.prelockedCharIds || null }),
    hooks);
  });
  app.post('/v1/gangs/contract/:targetId/:kind/cancel', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      assertGangRouteActor(ch, 'cancel a family contract');
      return S.cancelFamilyContract(ch, req.params.targetId, req.params.kind, client, h);
    }));
  app.post('/v1/gangs/vanity/color', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      V.recolorGang(ch, req.body?.color, client, h)));
  app.post('/v1/gangs/vanity/name', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      V.renameGang(ch, req.body?.name, req.body?.tag, client, h)));
  app.post('/v1/gangs/vanity/seal', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      V.buySeal(ch, client, h, req.body?.currency)));
  app.post('/v1/gangs/foundation', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      V.buyFoundation(ch, client, h, req.body?.currency)));
  app.post('/v1/gangs/charter/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.chooseCharter(ch, req.params.id, client, h, { currency: req.body?.currency })));

  // ── Public Family & District Boards ──
  app.get('/v1/gangs', async (req, reply) => {
    const hasPaging = req.query?.limit !== undefined || req.query?.offset !== undefined;
    const rawLimit = Number(req.query?.limit);
    const rawOffset = Number(req.query?.offset);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 200;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
    const ttlMs = publicCacheTtlMs(15_000);
    const loadAllGangs = () => getCachedValue({
      key: 'v1:gangs:dataset',
      ttlMs,
      compute: async () => {
        const [r, counts] = await Promise.all([
          pool.query('SELECT id, name, tag, seal, foundation, charter, treasury, wars_won, lifetime_tribute, npc_flag, open_join FROM gangs ORDER BY (COALESCE(lifetime_tribute,0) + 10000 * COALESCE(wars_won,0)) DESC, id ASC'),
          pool.query('SELECT gang_id, COUNT(*) n FROM gang_members GROUP BY gang_id'),
        ]);
        const members = Object.fromEntries(counts.rows.map((c) => [String(c.gang_id), Number(c.n)]));
        return r.rows.map((g) => ({
          id: g.id, name: g.name, tag: g.tag,
          openJoin: g.open_join !== false,
          seal: sealOf(g.seal)?.name || null, foundation: foundationOf(g.foundation)?.name || null,
          charter: familyCharterOf(g.charter)?.name || null,
          members: members[String(g.id)] || 0, warsWon: Number(g.wars_won),
          npc: !!g.npc_flag,
          standing: Number(g.lifetime_tribute) + 10000 * Number(g.wars_won),
        }));
      },
    });
    // Cache only the single canonical 'v1:gangs:all' JSON response in the shared 256-entry
    // response cache; parameterized limit/offset queries slice the single cached dataset in memory.
    return sendCachedJson(req, reply, {
      key: 'v1:gangs:all',
      ttlMs: hasPaging ? 0 : ttlMs,
      cacheControl: 'public, max-age=15, stale-while-revalidate=60',
      compute: async () => {
        const all = await loadAllGangs();
        if (!hasPaging && all.length <= 200) return { gangs: all };
        const page = all.slice(offset, offset + limit);
        return { gangs: page, pagination: { total: all.length, limit, offset, hasMore: offset + page.length < all.length } };
      },
    });
  });

  app.get('/v1/gangs/:id', async (req) => {
    const client = await pool.connect();
    try { // war state resolves lazily on read
      await client.query('BEGIN');
      await S.resolveWarIfDue(client, req.params.id);
      const g = (await client.query('SELECT * FROM gangs WHERE id=$1', [req.params.id])).rows[0];
      if (!g) { await client.query('COMMIT'); return { gang: null }; }
      const members = (await client.query(
        'SELECT m.character_id, m.role, c.name FROM gang_members m JOIN characters c ON c.id = m.character_id WHERE m.gang_id=$1', [req.params.id])).rows;
      const held = (await client.query('SELECT id FROM districts WHERE holder_gang=$1', [req.params.id])).rows.map((d) => d.id);
      const territory = await Territory.territoryOf(client, req.params.id); // Phase 3 productive operations
      const roster = await S.rosterOf(client, req.params.id);
      const materialLocker = await S.gangMaterialLockerBoard(client, req.params.id);
      const policyRow = (await client.query('SELECT probation_join FROM family_policies WHERE gang_id=$1', [req.params.id])).rows[0];
      let warOps: Record<string, unknown> | null = null;
      if (g.war_with) {
        const [wa, wb] = [String(g.id), String(g.war_with)].sort();
        const opRow = (await client.query('SELECT * FROM family_war_ops WHERE war_id=$1', [`${wa}:${wb}`])).rows[0];
        if (opRow) {
          warOps = {
            mode: opRow.mode,
            infraUs: String(g.id) === wa ? Number(opRow.pts_a || 0) : Number(opRow.pts_b || 0),
            infraThem: String(g.id) === wa ? Number(opRow.pts_b || 0) : Number(opRow.pts_a || 0),
            truceBy: opRow.truce_by || null,
            truceBps: opRow.truce_bps != null ? Number(opRow.truce_bps) : null,
          };
        }
      }
      const overextension = await Territory.empireOverextensionOf(client, g.id);
      await client.query('COMMIT');
      return {
        roster,
        gang: {
          id: g.id, name: g.name, tag: g.tag, color: g.color || null,
          openJoin: g.open_join !== false,
          probationJoin: Boolean(policyRow?.probation_join),
          charter: g.charter ? { ...familyCharterOf(g.charter), changeOmr: FAMILY_CHARTER.CHANGE_OMR } : null,
          charters: CHARTERS,
          seal: sealOf(g.seal)?.name || null, sealTier: Number(g.seal || 0),
          nextSeal: sealOf(Number(g.seal || 0) + 1) || null,
          foundation: foundationOf(g.foundation)?.name || null, foundationTier: Number(g.foundation || 0),
          foundationBustMult: foundationBustMult(Number(g.foundation || 0)),
          foundationBleedMult: foundationBleedMult(Number(g.foundation || 0)),
          nextFoundation: foundationOf(Number(g.foundation || 0) + 1) || null,
          treasury: Math.floor(Number(g.treasury)),
          ammoBank: Number(g.ammo_bank), omrReserve: Number(g.omr_reserve), warsWon: Number(g.wars_won),
          materialLocker,
          overextension,
          war: g.war_with ? { with: g.war_with, until: g.war_until, us: g.war_score_us, them: g.war_score_them, ...(warOps ? { ops: warOps } : {}) } : null,
          weekly: { week: g.weekly_week, progress: Number(g.weekly_progress), done: g.weekly_done },
          members: members.map((m) => ({ id: m.character_id, name: m.name, role: m.role })), held, territory,
          empire: { earned: Math.floor(Number(g.territory_earned || 0)), rank: territoryRankOf(g.territory_earned || 0).name },
          syndicate: syndicateOf(territory),
        },
      };
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { client.release(); }
  });

  app.get('/v1/districts', async (req, reply) =>
    sendCachedJson(req, reply, {
      key: 'v1:districts',
      ttlMs: publicCacheTtlMs(15_000),
      cacheControl: 'public, max-age=15, stale-while-revalidate=60',
      compute: async () => {
        const r = await pool.query('SELECT d.id, d.holder_gang, d.garrison, d.npc_holder, d.watch_hour, d.contest_until, g.name AS gang_name, g.tag FROM districts d LEFT JOIN gangs g ON g.id = d.holder_gang');
        const bidCounts = new Map<string, number>();
        for (const b of (await pool.query('SELECT district_id FROM district_bids')).rows)
          bidCounts.set(String(b.district_id), (bidCounts.get(String(b.district_id)) || 0) + 1);
        const momentumByDistrict = new Map<string, Array<{ gangId: string; name: string; tag: string; points: number; bonusPct: number }>>();
        try {
          const mRows = (await pool.query(
            `SELECT m.district_id, m.gang_id, m.points, g.name, g.tag
               FROM turf_contest_momentum m
               JOIN gangs g ON g.id = m.gang_id
              WHERE m.points > 0
              ORDER BY m.points DESC`,
          )).rows;
          for (const m of mRows) {
            const list = momentumByDistrict.get(String(m.district_id)) || [];
            const pts = Number(m.points || 0);
            list.push({ gangId: String(m.gang_id), name: String(m.name), tag: String(m.tag), points: pts, bonusPct: Math.min(30, pts) });
            momentumByDistrict.set(String(m.district_id), list);
          }
        } catch { /* pre-migration safe */ }
        const out: Array<Record<string, unknown>> = [];
        for (const d of r.rows) {
          const base: Record<string, unknown> = {
            id: d.id, perk: DISTRICTS.find((x: { id: string; perk?: unknown }) => x.id === d.id)?.perk,
            holder: d.holder_gang ? { gangId: d.holder_gang, name: d.gang_name, tag: d.tag } : null,
            garrison: Math.floor(Number(d.garrison)),
            neighbours: districtNeighbours(d.id),
          };
          const activeContest = d.contest_until && new Date(String(d.contest_until)).getTime() > Date.now()
            ? {
                resolvesSeconds: Math.max(0, Math.round((new Date(String(d.contest_until)).getTime() - Date.now()) / 1000)),
                families: bidCounts.get(String(d.id)) || 0,
                momentum: momentumByDistrict.get(String(d.id)) || [],
              }
            : null;
          if (d.holder_gang) {
            base.watch = {
              hour: d.watch_hour == null ? null : Number(d.watch_hour),
              windowH: M3.WATCH_WINDOW_H, open: S.onWatch(d), surpriseMult: S.watchMult(d),
            };
            base.claimFloor = (await S.turfQuote(pool, { respect: 0 }, d, null)).cost;
            base.contest = activeContest;
          } else if (activeContest) {
            base.claimFloor = (await S.turfQuote(pool, { respect: 0 }, d, null)).cost;
            base.contest = activeContest;
          }
          if (d.npc_holder) {
            const fx = worldNpcOf(d.npc_holder);
            const frac = await World.outfitStrengthFrac(pool, fx);
            base.occupiedBy = { npc: d.npc_holder, name: fx?.name || d.npc_holder, strengthPct: Math.round(frac * 100) };
            base.liberationCost = liberationCost(fx, frac);
          }
          out.push(base);
        }
        return { districts: out };
      },
    }));
}
