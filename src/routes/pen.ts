import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// The Pen — the yard, the commissary, the shank, the hole and the breakout
import * as G from '../game.ts';
import * as Pen from '../pen.ts';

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
    app.post('/v1/pen/break/:id/go', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.executeBreak(ch, req.params.id, client, h), {
        beforeCharacterLock: async (client: PoolClientLike, accountId: DomainValue) => {
          const me = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
          const mems = (await client.query('SELECT character_id FROM pen_break_members WHERE break_id=$1', [req.params.id])).rows.map((r: DomainValue) => String(r.character_id));
          const ids = [...new Set([...(me ? [String(me.id)] : []), ...mems])].sort();
          for (const cid of ids) {
            await client.query('SELECT id FROM characters WHERE id=$1 AND alive FOR UPDATE', [cid]);
          }
          return new Set(ids);
        },
        afterAccountLock: async (client: PoolClientLike, _accountId: DomainValue, ch: CharacterRecord, prelocked: DomainValue) => {
          const brk = (await client.query('SELECT id FROM pen_breaks WHERE id=$1 AND status=$2 FOR UPDATE', [req.params.id, 'planning'])).rows[0];
          if (!brk) return;
          const current = (await client.query('SELECT character_id FROM pen_break_members WHERE break_id=$1', [req.params.id])).rows.map((r: DomainValue) => String(r.character_id));
          const lockedSet = prelocked instanceof Set ? prelocked : new Set<string>();
          if (!lockedSet.has(String(ch.id)) || current.some((cid: string) => !lockedSet.has(cid))) {
            throw new G.GameError('contention', 'The breakout crew shifted while lining up — try again.');
          }
        },
      }));
    app.post('/v1/pen/shank/:targetId', { preHandler: auth }, async (req: DomainValue) => {
      const r = await G.withTwoCharacters(pool, req.user.sub, req.params.targetId, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.shank(ch, victim, client, h), { requireKnown: false });
      await closeSocketsOnKill(r, req.params.targetId);
      return r;
    });
    app.post('/v1/pen/burner/:targetId', { preHandler: auth }, async (req: DomainValue) => {
      const r = await G.withTwoCharacters(pool, req.user.sub, req.params.targetId, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pen.burnerHit(ch, victim, client, h, req.body?.tier), { meet: false, requireKnown: true });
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
