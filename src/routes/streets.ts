import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Streets PvP, Intel, Bounties, Contracts, Feuds, Bodyguards, Vanity & Escrowed Exchange routes.
import * as G from '../game.ts';
import * as S from '../social.ts';
import * as V from '../vanity.ts';
import * as PlayerIntel from '../playerintel.ts';
import * as Rivals from '../rivals.ts';
import * as People from '../people.ts';
import * as Syndicate from '../syndicate.ts';
import { rescueQuote } from '../rescue-quote.ts';
import { feudTierOf } from '../rules.ts';
import { assertKnownExcludingOwnBounty } from '../social/contracts.ts';
import { dismissBodyguard } from '../social/defense.ts';
import { collectVictimDeathExternalCharIds } from '../social/estate.ts';

interface StreetsRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  closeSocketsOnKill: (result: unknown, victimCharId: string) => Promise<void>;
  bountyRefundLockHooks: (targetId: string, rawKind: unknown, accountId: string) => Record<string, unknown>;
}

type RouteReq = FastifyRequest<{
  Params: Record<string, string>;
  Querystring: Record<string, string | undefined>;
  Body?: Record<string, unknown>;
}>;

interface TypedRouteApp {
  get(path: string, handler: (req: RouteReq) => unknown): unknown;
  get(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  delete(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

export function register(rawApp: FastifyInstance, { pool, auth, closeSocketsOnKill, bountyRefundLockHooks }: StreetsRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;

  // ── M3: The Streets (§5.2) ──
  app.get('/v1/streets', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => PlayerIntel.playerIntelBoard(client, ch)));
  app.get('/v1/streets/:targetId/rescue-quote', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      await assertKnownExcludingOwnBounty(client, ch, req.params.targetId, h.owned?.gangId);
      const target = (await client.query('SELECT alive, jail_until FROM characters WHERE id=$1', [req.params.targetId])).rows[0];
      if (!target) throw new G.GameError('no_target', 'That player is gone.');
      return rescueQuote(ch, target);
    }));
  app.post('/v1/streets/:targetId/meet', { preHandler: auth }, async (req) =>
    G.withTwoCharacters(pool, subOf(req), req.params.targetId, PlayerIntel.meetPlayer, { requireKnown: true }));
  app.post('/v1/intel/share/:recipientId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      PlayerIntel.sharePlayerIntel(ch, req.params.recipientId, req.body?.targetId, client, h)));
  app.post('/v1/streets/:targetId/jump', { preHandler: auth }, async (req) =>
    G.withTwoCharacters(pool, subOf(req), req.params.targetId, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.jump(ch, victim, client, h, req.body?.intent), { requireKnown: true }));
  app.post('/v1/streets/:targetId/steal', { preHandler: auth }, async (req) =>
    G.withTwoCharacters(pool, subOf(req), req.params.targetId, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.stealCar(ch, victim, client, h), { requireKnown: true }));
  app.post('/v1/streets/:targetId/trunk', { preHandler: auth }, async (req) =>
    G.withTwoCharacters(pool, subOf(req), req.params.targetId, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.robTrunk(ch, victim, client, h), { requireKnown: true }));
  app.post('/v1/streets/:targetId/boat', { preHandler: auth }, async (req) =>
    G.withTwoCharacters(pool, subOf(req), req.params.targetId, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.stealBoat(ch, victim, client, h), { requireKnown: true }));
  app.post('/v1/streets/:targetId/sabotage', { preHandler: auth }, async (req) =>
    G.withTwoCharacters(pool, subOf(req), req.params.targetId, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.sabotage(ch, victim, client, h), { requireKnown: true }));
  app.get('/v1/rivals', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Rivals.rivalsBoard(client, ch.account_id)));
  app.get('/v1/people', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => People.peopleBoard(client, ch)));
  app.get('/v1/people/history/:characterId', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => People.pairHistory(client, ch, req.params.characterId)));
  app.get('/v1/paper', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => People.paperBoard(client, ch)));
  app.post('/v1/paper/read', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => People.foldPaper(client, ch)));

  // ── Bounties & Sabotage Contracts ──
  app.post('/v1/streets/:targetId/bounty', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const rawHooks = bountyRefundLockHooks(req.params.targetId, req.body?.kind, sub) as {
      beforeCharacterLock?: (client: PoolClientLike) => Promise<unknown>;
      prelockedCharIds?: Set<string> | null;
    };
    const hasNativeSet = Boolean(rawHooks && Object.prototype.hasOwnProperty.call(rawHooks, 'prelockedCharIds'));
    let localPrelocked: Set<string> | null = null;
    const hooks = hasNativeSet
      ? rawHooks
      : {
          beforeCharacterLock: async (client: PoolClientLike) => {
            const rawKind = req.body?.kind;
            if (rawKind != null && rawKind !== 'kill' && rawKind !== 'hospitalize') {
              localPrelocked = new Set<string>();
              return;
            }
            const kind = rawKind || 'kill';
            const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [sub])).rows[0];
            const prePot = (await client.query(
              'SELECT expires_at FROM bounties WHERE target_character=$1 AND kind=$2',
              [req.params.targetId, kind],
            )).rows[0];
            const funderIds = prePot && prePot.expires_at && new Date(prePot.expires_at).getTime() <= Date.now() + 5000
              ? (await client.query(
                "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND NOT funder_gang AND contributor <> 'HOUSE'",
                [req.params.targetId, kind],
              )).rows.map((r: { contributor?: unknown }) => String(r.contributor))
              : [];
            const ids = [...new Set([meRow?.id, ...funderIds].filter(Boolean).map(String))].sort();
            for (const cid of ids) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
            localPrelocked = new Set(ids);
          },
        };
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.postBounty(ch, req.params.targetId, req.body?.amount, client, h,
      { kind: req.body?.kind, reason: req.body?.reason, hours: req.body?.hours, anon: req.body?.anon,
        hitman: req.body?.hitman, exclusiveHours: req.body?.exclusiveHours,
        prelockedCharIds: hasNativeSet ? (rawHooks.prelockedCharIds || null) : localPrelocked }),
    hooks);
  });
  app.get('/v1/contracts', { preHandler: auth }, async () => ({ contracts: await S.listContracts(pool) }));
  app.post('/v1/contracts/peek', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.peekContracts(ch, client, h)));
  app.post('/v1/contracts/:targetId/:kind/cancel', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.cancelBounty(ch, req.params.targetId, req.params.kind, client, h)));
  app.post('/v1/contracts/:kind/buyout', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    let prelockedCharIds: Set<string> | null = null;
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.buyoutContract(ch, req.params.kind, client, h, { prelockedCharIds }), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        const k = req.params.kind || 'kill';
        if (k !== 'kill' && k !== 'hospitalize') {
          prelockedCharIds = new Set<string>();
          return;
        }
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [sub])).rows[0];
        if (!meRow) {
          prelockedCharIds = new Set<string>();
          return;
        }
        const funderRows = (await client.query(
          "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND NOT funder_gang AND contributor <> 'HOUSE'",
          [meRow.id, k],
        )).rows;
        const ids = [...new Set([meRow.id, ...funderRows.map((r) => r.contributor)].filter(Boolean).map(String))].sort();
        for (const cid of ids) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        prelockedCharIds = new Set(ids);
      },
    });
  });
  app.get('/v1/contracts/sabotage', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.sabotageBoard(client, ch.id, h.owned?.gangId),
    ).then((r: Record<string, unknown>) => { const { character: _c, ...rest } = r; return rest; }));
  app.post('/v1/contracts/sabotage', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.postSabotageContract(ch, {
        targetKind: req.body?.targetKind,
        targetId: req.body?.targetId,
        reward: req.body?.reward,
        hours: req.body?.hours,
        fromTreasury: req.body?.fromTreasury,
      }, client, h)));
  app.post('/v1/contracts/sabotage/:id/cancel', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      S.cancelSabotageContract(ch, req.params.id, client, h)));

  // ── Feuds, Combat Hits, Safehouse, Bodyguards, Vanity & Search/Fire/Bust ──
  app.get('/v1/feud/:characterId', { preHandler: auth }, async (req) => {
    const myAcct = subOf(req);
    const theirs = (await pool.query('SELECT account_id, name FROM characters WHERE id=$1', [req.params.characterId])).rows[0];
    if (!theirs) throw new G.GameError('unknown_player', 'Meet them or hear about them before investigating.');
    const count = async (killer: unknown, victim: unknown) => Number((await pool.query(
      'SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1 AND victim_account=$2', [killer, victim])).rows[0].n);
    const oursDown = await count(theirs.account_id, myAcct);
    const theirsDown = await count(myAcct, theirs.account_id);
    const vend = async (a: unknown, b: unknown) => (await pool.query(
      'SELECT sworn, expires_at, kills FROM vendettas WHERE avenger_account=$1 AND target_account=$2 AND expires_at > now() AND NOT COALESCE(concealed, false)', [a, b])).rows[0] || null;
    const mineV = await vend(myAcct, theirs.account_id);
    const theirsV = await vend(theirs.account_id, myAcct);
    if (String(theirs.account_id) !== String(myAcct) && oursDown === 0 && theirsDown === 0 && !mineV && !theirsV) {
      const me = (await pool.query('SELECT id, account_id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [myAcct])).rows[0] as CharacterRecord | undefined;
      if (!me) throw new G.GameError('unknown_player', 'Meet them or hear about them before investigating.');
      const myGangId = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [me.id])).rows[0]?.gang_id || null;
      await assertKnownExcludingOwnBounty(pool, me, req.params.characterId, myGangId);
    }
    const offer = async (from: unknown, to: unknown) => !!(await pool.query('SELECT 1 FROM feud_peace_offers WHERE from_account=$1 AND target_account=$2', [from, to])).rows[0];
    const trib = async (from: unknown, to: unknown) => Number((await pool.query('SELECT tribute_cash FROM feud_tribute_escrow WHERE from_account=$1 AND target_account=$2', [from, to])).rows[0]?.tribute_cash || 0);
    return {
      bloodline: theirs.name, kills: { ours: theirsDown, theirs: oursDown },
      bloodOwed: oursDown - theirsDown,
      myVendetta: mineV ? {
        sworn: mineV.sworn, kills: Number(mineV.kills), tier: feudTierOf(mineV.kills).name,
        expiresSeconds: Math.max(0, Math.ceil((new Date(String(mineV.expires_at)).getTime() - Date.now()) / 1000)),
      } : null,
      theirVendetta: theirsV ? { kills: Number(theirsV.kills), tier: feudTierOf(theirsV.kills).name } : null,
      peace: {
        iOffered: await offer(myAcct, theirs.account_id),
        theyOffered: await offer(theirs.account_id, myAcct),
        myTribute: await trib(myAcct, theirs.account_id),
        theirTribute: await trib(theirs.account_id, myAcct),
      },
    };
  });
  app.post('/v1/feud/:targetId/peace', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.proposePeace(ch, req.params.targetId, client, h, { tributeCash: req.body?.tributeCash })));
  app.post('/v1/feud/:targetId/peace/accept', { preHandler: auth }, async (req) => {
    const rawExpected = req.body?.expectedTributeCash;
    let expectedTributeCash: number | undefined;
    if (rawExpected !== undefined && rawExpected !== null) {
      if (typeof rawExpected === 'number') {
        if (!Number.isSafeInteger(rawExpected) || rawExpected < 0) {
          throw new G.GameError('invalid_input', 'expectedTributeCash must be a non-negative whole dollar figure.');
        }
        expectedTributeCash = rawExpected;
      } else if (typeof rawExpected === 'string' && /^\d+$/.test(rawExpected.trim())) {
        const parsed = Number(rawExpected.trim());
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new G.GameError('invalid_input', 'expectedTributeCash must be a non-negative whole dollar figure.');
        }
        expectedTributeCash = parsed;
      } else {
        throw new G.GameError('invalid_input', 'expectedTributeCash must be a non-negative whole dollar figure.');
      }
    }
    return G.withCharacter(pool, subOf(req), async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const targetRow = (await client.query(
        `SELECT c.id, c.account_id, c.alive, a.status AS account_status
           FROM characters c
           LEFT JOIN accounts a ON a.id = c.account_id
          WHERE c.id = $1`,
        [req.params.targetId],
      )).rows[0] as { id?: string; account_id?: string; alive?: boolean; account_status?: string } | undefined;
      if (!targetRow) throw new G.GameError('no_target', 'Nobody by that name.');
      if (targetRow.account_status === 'banned') {
        throw new G.GameError('banned', 'That bloodline has been barred from the city — their offers are void.');
      }
      const livingProposer = targetRow.alive
        ? targetRow
        : (await client.query(
          'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
          [targetRow.account_id],
        )).rows[0];
      if (!livingProposer) {
        throw new G.GameError('no_target', 'No living bloodline member stands behind that peace offer.');
      }
      return S.acceptPeace(
        ch,
        req.params.targetId,
        client,
        h,
        expectedTributeCash !== undefined ? { expectedTributeCash } : {},
      );
    });
  });

  const combatKillLockHooks = (targetId: string) => {
    let hookRan = false;
    let prelockedCharIds = new Set<string>();
    let prelockedAcctIds = new Set<string>();
    return {
      beforeCharacterLock: async (client: PoolClientLike, myId: string, lockedTargetId: string) => {
        hookRan = true;
        const tid = String(lockedTargetId || targetId);
        const vic = (await client.query(
          'SELECT guarded_by FROM characters WHERE id=$1 AND alive LIMIT 1',
          [tid],
        )).rows[0];
        const deathExternal = await collectVictimDeathExternalCharIds(client, tid);
        const extraCharIds = [...new Set([
          vic?.guarded_by,
          ...deathExternal,
        ].filter(Boolean).map(String))];
        const allCharIds = [...new Set([String(myId), tid, ...extraCharIds])];
        prelockedCharIds = new Set(allCharIds);
        const acctRows = (await client.query(
          'SELECT DISTINCT account_id FROM characters WHERE id = ANY($1::text[]) AND alive',
          [allCharIds],
        )).rows;
        prelockedAcctIds = new Set(acctRows.map((r: { account_id?: string | null }) => String(r.account_id)).filter(Boolean));
        return { extraCharIds };
      },
      assertLocked: async (client: PoolClientLike, ch: CharacterRecord, victim: CharacterRecord) => {
        if (!hookRan) return { prelockedCharIds: null as Set<string> | null, prelockedAcctIds: null as Set<string> | null };
        const lockedIds = new Set<string>([String(ch.id), String(victim.id), ...prelockedCharIds]);
        if (victim.guarded_by && victim.guarded_until && new Date(String(victim.guarded_until)).getTime() > Date.now() && !lockedIds.has(String(victim.guarded_by))) {
          throw new G.GameError('contention', 'The street shifted — try again.');
        }
        const liveExternal = await collectVictimDeathExternalCharIds(client, String(victim.id));
        if (liveExternal.some((cid) => !lockedIds.has(cid))) {
          throw new G.GameError('contention', 'The street shifted — try again.');
        }
        return { prelockedCharIds: lockedIds, prelockedAcctIds };
      },
    };
  };

  app.post('/v1/streets/:targetId/npchit', { preHandler: auth }, async (req) => {
    const lock = combatKillLockHooks(req.params.targetId);
    const r = await G.withTwoCharacters(pool, subOf(req), req.params.targetId, async (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const { prelockedCharIds, prelockedAcctIds } = await lock.assertLocked(client, ch, victim);
      return S.npcHit(ch, victim, client, h, req.body?.tier, { prelockedCharIds, prelockedAcctIds });
    }, { meet: false, requireKnown: true, beforeCharacterLock: lock.beforeCharacterLock });
    await closeSocketsOnKill(r, req.params.targetId);
    return r;
  });
  app.post('/v1/safehouse', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.enterSafehouse(ch, client, h)));
  app.get('/v1/bodyguards', { preHandler: auth }, async (req) =>
    G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => S.bodyguardBoard(client, ch.id)));
  app.post('/v1/bodyguard/offer', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.offerBodyguard(ch, req.body?.price, client, h)));
  app.post('/v1/bodyguard/hire/:guardId', { preHandler: auth }, async (req) => {
    const offered = (await pool.query(
      'SELECT 1 FROM characters WHERE id=$1 AND alive AND guard_price IS NOT NULL AND guard_price > 0',
      [req.params.guardId],
    )).rows.length > 0;
    return G.withTwoCharacters(pool, subOf(req), req.params.guardId, (ch: CharacterRecord, guard: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.hireBodyguard(ch, guard, client, h, { hazardBonus: req.body?.hazardBonus }), { requireKnown: !offered });
  });
  app.delete('/v1/bodyguard', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => dismissBodyguard(ch, client, h)));
  app.post('/v1/vanity/name', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      V.changeName(ch, req.body?.name, client, h, { rookieFree: Boolean(req.body?.rookieFree) })));
  app.post('/v1/vanity/title', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => V.setTitle(ch, req.body?.title, client, h)));
  app.post('/v1/vanity/plate/:carId', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => V.setPlate(ch, req.params.carId, req.body?.plate, client, h)));
  app.post('/v1/streets/:targetId/search', { preHandler: auth }, async (req) => {
    const res = await G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.startSearch(ch, req.params.targetId, client, h));
    if (res?.ok) {
      const targetRow = (await pool.query('SELECT account_id FROM characters WHERE id=$1 AND alive', [req.params.targetId])).rows[0];
      if (targetRow?.account_id) {
        await Syndicate.emitAgentWakeup(pool, {
          accountId: targetRow.account_id,
          topic: 'manhunt.tail_detected',
          payload: { warning: 'active_tail' },
        }, G.bus).catch(() => {});
      }
    }
    return res;
  });
  app.delete('/v1/streets/search', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.callOffSearch(ch, client, h)));
  app.post('/v1/streets/:targetId/fire', { preHandler: auth }, async (req) => {
    const lock = combatKillLockHooks(req.params.targetId);
    const r = await G.withTwoCharacters(pool, subOf(req), req.params.targetId, async (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const { prelockedCharIds, prelockedAcctIds } = await lock.assertLocked(client, ch, victim);
      return S.fire(ch, victim, client, h, req.body?.rounds, { prelockedCharIds, prelockedAcctIds });
    }, { requireKnown: true, beforeCharacterLock: lock.beforeCharacterLock });
    await closeSocketsOnKill(r, req.params.targetId);
    return r;
  });
  app.post('/v1/streets/:targetId/rescue', { preHandler: auth }, async (req) =>
    G.withTwoCharacters(pool, subOf(req), req.params.targetId, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.rescue(ch, victim, client, h), { meet: false }));
  app.post('/v1/streets/sleep', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.enterSleepWindow(ch, client, h), { keepSleep: true }));
  app.post('/v1/streets/:targetId/bust', { preHandler: auth }, async (req) =>
    G.withTwoCharacters(pool, subOf(req), req.params.targetId, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.bust(ch, victim, client, h), { requireKnown: true }));

  // ── M3: The Exchange (§5.4, escrowed order book) ──
  app.get('/v1/exchange', async (req) => {
    const hasPaging = req.query?.limit !== undefined || req.query?.offset !== undefined;
    const rawLimit = Number(req.query?.limit);
    const rawOffset = Number(req.query?.offset);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 200;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.min(1_000_000, Math.floor(rawOffset)) : 0;
    const total = Number((await pool.query('SELECT COUNT(*)::int AS n FROM listings')).rows[0]?.n || 0);
    const r = await pool.query(
      'SELECT l.*, c.name AS seller_name FROM listings l JOIN characters c ON c.id = l.seller_character ORDER BY l.created_at LIMIT $1 OFFSET $2',
      [limit, offset],
    );
    const page = r.rows.map((l) => ({
      id: l.id, seller: l.seller_name, kind: l.item_kind,
      itemId: l.item_id, qty: Number(l.qty), unitPrice: Number(l.unit_price),
    }));
    if (!hasPaging && total <= 200) return { listings: page };
    return { listings: page, pagination: { total, limit, offset, hasMore: offset + page.length < total } };
  });
  app.post('/v1/exchange/list', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.listItem(ch, req.body?.kind, req.body?.itemId, req.body?.qty, req.body?.unitPrice, client, h)));
  app.delete('/v1/exchange/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.cancelListing(ch, req.params.id, client, h)));
  app.post('/v1/exchange/:id/buy', { preHandler: auth }, async (req) => {
    const l = (await pool.query('SELECT seller_character FROM listings WHERE id=$1', [req.params.id])).rows[0];
    if (!l) throw new G.GameError('gone', 'Too slow — someone else took that lot.');
    return G.withTwoCharacters(pool, subOf(req), String(l.seller_character),
      (ch: CharacterRecord, seller: CharacterRecord, client: PoolClientLike, h: ActionContext) => S.buyListing(ch, seller, client, h, req.params.id));
  });
}
