import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Pen — the yard, the commissary, the shank, the hole and the breakout
import * as G from '../game.ts';
import * as Pen from '../pen.ts';
import { collectVictimDeathExternalCharIds } from '../social/estate.ts';

function penKillLockHooks(targetId: string, includeGuard = false) {
  let hookRan = false;
  let prelockedCharIds = new Set<string>();
  let prelockedAcctIds = new Set<string>();
  return {
    beforeCharacterLock: async (client: PoolClientLike, myId: string, lockedTargetId: string) => {
      hookRan = true;
      const tid = String(lockedTargetId || targetId);
      const external = await collectVictimDeathExternalCharIds(client, tid);
      let guardId: string | null = null;
      if (includeGuard) {
        const vic = (await client.query(
          'SELECT guarded_by FROM characters WHERE id=$1 AND alive LIMIT 1',
          [tid],
        )).rows[0];
        if (vic?.guarded_by) guardId = String(vic.guarded_by);
      }
      const extraCharIds = [...new Set([...(guardId ? [guardId] : []), ...external].filter(Boolean).map(String))];
      const allCharIds = [...new Set([String(myId), tid, ...extraCharIds])];
      prelockedCharIds = new Set(allCharIds);
      const acctRows = (await client.query(
        'SELECT DISTINCT account_id FROM characters WHERE id = ANY($1::text[]) AND alive',
        [allCharIds],
      )).rows;
      prelockedAcctIds = new Set(acctRows.map((r: DomainValue) => String(r.account_id)).filter(Boolean));
      return { extraCharIds };
    },
    assertLocked: async (client: PoolClientLike, ch: CharacterRecord, victim: CharacterRecord) => {
      if (!hookRan) return { prelockedCharIds: null as Set<string> | null, prelockedAcctIds: null as Set<string> | null };
      const lockedIds = new Set<string>([String(ch.id), String(victim.id), ...prelockedCharIds]);
      if (includeGuard && victim.guarded_by && victim.guarded_until && new Date(String(victim.guarded_until)).getTime() > Date.now() && !lockedIds.has(String(victim.guarded_by))) {
        throw new G.GameError('contention', 'The yard shifted — try again.');
      }
      const liveExternal = await collectVictimDeathExternalCharIds(client, String(victim.id));
      if (liveExternal.some((cid) => !lockedIds.has(cid))) {
        throw new G.GameError('contention', 'The yard shifted — try again.');
      }
      return { prelockedCharIds: lockedIds, prelockedAcctIds };
    },
  };
}

export function register(app: DomainValue, { pool, auth, closeSocketsOnKill }: DomainValue) {
    app.get('/v1/pen', { preHandler: auth }, async (req: DomainValue) =>
      G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.penBoard(ch, client, h)));
    app.post('/v1/pen/work', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.workYard(ch, client, h)));
    app.post('/v1/pen/buy/:item', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.buyContraband(ch, req.params.item, client, h)));
    app.post('/v1/pen/protection', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.payProtection(ch, client, h)));
    app.post('/v1/pen/bribe', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.bribeGuard(ch, req.body?.seconds, client, h)));
    app.post('/v1/pen/break', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.attemptBreak(ch, client, h)));
    app.get('/v1/pen/breaks', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      if (!cid) throw new G.GameError('no_character', 'Create a character first.');
      return Pen.breakBoard(pool, cid);
    });
    app.post('/v1/pen/break/plan', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.planBreak(ch, client, h)));
    app.post('/v1/pen/break/:id/join', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.joinBreak(ch, req.params.id, client, h, req.body)));
    app.post('/v1/pen/break/:id/leave', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.leaveBreak(ch, req.params.id, client, h)));
    app.post('/v1/pen/break/:id/go', { preHandler: auth }, async (req: DomainValue) => {
      let prelockedAcctIds: Set<string> | null = null;
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Pen.executeBreak(ch, req.params.id, client, h, { prelockedAcctIds }), {
        beforeCharacterLock: async (client: PoolClientLike, accountId: DomainValue) => {
          const me = (await client.query('SELECT id, account_id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
          const mems = (await client.query(
            'SELECT m.character_id, c.account_id FROM pen_break_members m LEFT JOIN characters c ON c.id = m.character_id AND c.alive WHERE m.break_id=$1',
            [req.params.id],
          )).rows;
          const charIds = [...new Set([
            ...(me ? [String(me.id)] : []),
            ...mems.map((r: DomainValue) => String(r.character_id)),
          ])].sort();
          for (const cid of charIds) {
            await client.query('SELECT id FROM characters WHERE id=$1 AND alive FOR UPDATE', [cid]);
          }
          const acctIds = [...new Set([
            ...(me?.account_id ? [String(me.account_id)] : []),
            ...mems.map((r: DomainValue) => (r.account_id ? String(r.account_id) : '')).filter(Boolean),
          ])].sort();
          for (const aid of acctIds) {
            await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
          }
          prelockedAcctIds = new Set(acctIds);
          return { chars: new Set(charIds), accts: prelockedAcctIds };
        },
        afterAccountLock: async (client: PoolClientLike, _accountId: DomainValue, ch: CharacterRecord, prelocked: DomainValue) => {
          const brk = (await client.query('SELECT id FROM pen_breaks WHERE id=$1 AND status=$2 FOR UPDATE', [req.params.id, 'planning'])).rows[0];
          if (!brk) return;
          const current = (await client.query(
            'SELECT m.character_id, c.account_id FROM pen_break_members m LEFT JOIN characters c ON c.id = m.character_id AND c.alive WHERE m.break_id=$1',
            [req.params.id],
          )).rows;
          const lockedChars = prelocked?.chars instanceof Set ? prelocked.chars : new Set<string>();
          const lockedAccts = prelocked?.accts instanceof Set ? prelocked.accts : new Set<string>();
          if (
            !lockedChars.has(String(ch.id))
            || current.some((r: DomainValue) => !lockedChars.has(String(r.character_id)) || (r.account_id && !lockedAccts.has(String(r.account_id))))
          ) {
            throw new G.GameError('contention', 'The breakout crew shifted while lining up — try again.');
          }
        },
      });
    });
    app.post('/v1/pen/shank/:targetId', { preHandler: auth }, async (req: DomainValue) => {
      const lock = penKillLockHooks(String(req.params.targetId), false);
      const r = await G.withTwoCharacters(pool, req.user.sub, req.params.targetId, async (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        const { prelockedCharIds } = await lock.assertLocked(client, ch, victim);
        return Pen.shank(ch, victim, client, h, { prelockedCharIds });
      }, { requireKnown: false, beforeCharacterLock: lock.beforeCharacterLock });
      await closeSocketsOnKill(r, req.params.targetId);
      return r;
    });
    app.post('/v1/pen/burner/:targetId', { preHandler: auth }, async (req: DomainValue) => {
      const lock = penKillLockHooks(String(req.params.targetId), true);
      const r = await G.withTwoCharacters(pool, req.user.sub, req.params.targetId, async (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        const { prelockedCharIds, prelockedAcctIds } = await lock.assertLocked(client, ch, victim);
        return Pen.burnerHit(ch, victim, client, h, req.body?.tier, { prelockedCharIds, prelockedAcctIds });
      }, { meet: false, requireKnown: true, beforeCharacterLock: lock.beforeCharacterLock });
      await closeSocketsOnKill(r, req.params.targetId);
      return r;
    });
    app.post('/v1/pen/faction/:id', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.joinFaction(ch, req.params.id, client, h)));
    app.post('/v1/pen/faction', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.leaveFaction(ch, client, h)));
    app.post('/v1/pen/break/:id/rat', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.ratBreak(ch, req.params.id, client, h)));
    app.post('/v1/pen/workout/:id', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.yardWorkout(ch, req.params.id, client, h)));
    app.post('/v1/pen/cards', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Pen.yardCards(ch, client, h, { risk: req.body?.risk, stake: req.body?.stake })));
    app.post('/v1/pen/talk', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.yardTalk(ch, client, h)));
    app.post('/v1/pen/smuggle/:targetId', { preHandler: auth }, async (req: DomainValue) =>
      G.withTwoCharacters(pool, req.user.sub, req.params.targetId,
        (ch: CharacterRecord, inmate: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Pen.smuggleCutkit(ch, inmate, client, h),
        { meet: false, requireKnown: false }));
}
