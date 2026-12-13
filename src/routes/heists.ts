import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Crew heists — the big score, the roles, the rat and the inside job
import * as G from '../game.ts';
import * as Heists from '../heists.ts';
import * as Syndicate from '../syndicate.ts';

const sanitizeAutoExecution = (autoRes: DomainValue) => {
  if (!autoRes || typeof autoRes !== 'object') return autoRes;
  const safeAutoRes = { ...autoRes };
  delete safeAutoRes.character;
  return safeAutoRes;
};

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/heists', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      if (!cid) throw new G.GameError('no_character', 'Create a character first.');
      return Heists.heistBoard(pool, cid);
    });
    app.post('/v1/heists/plan', { preHandler: auth }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Heists.planHeist(ch, req.body?.job, {
          role: req.body?.role, businessId: req.body?.businessId, fence: req.body?.fence,
          openToAgents: req.body?.openToAgents, autoGoWhenReady: req.body?.autoGoWhenReady, commit: req.body?.commit,
          asyncWindow: req.body?.asyncWindow,
        }, client, h));
      if (res?.openToAgents === true) {
        await Syndicate.emitAgentWakeup(pool, {
          topic: 'heist.open_to_agents',
          payload: { heistId: res.id, job: res.job, name: res.name },
        }, G.bus).catch(() => {});
      }
      return res;
    });
    app.post('/v1/heists/:id/join', { preHandler: auth }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Heists.joinHeist(ch, req.params.id, req.body?.role, client, h, { commit: req.body?.commit }));
      if (res?.ok && req.body?.commit) {
        const autoRes = await Heists.maybeAutoExecuteHeist(pool, req.params.id).catch(() => null);
        if (autoRes?.ok) return { ...res, autoExecuted: true, execution: sanitizeAutoExecution(autoRes) };
      }
      return res;
    });
    app.post('/v1/heists/:id/leave', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.leaveHeist(ch, req.params.id, client, h)));
    app.post('/v1/heists/:id/fill', { preHandler: auth }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.fillHeist(ch, req.params.id, req.body?.role, client, h));
      if (res?.ok) {
        const autoRes = await Heists.maybeAutoExecuteHeist(pool, req.params.id).catch(() => null);
        if (autoRes?.ok) return { ...res, autoExecuted: true, execution: sanitizeAutoExecution(autoRes) };
      }
      return res;
    });
    app.post('/v1/heists/:id/standin', { preHandler: auth }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Heists.standInHeist(ch, req.params.id, {
          role: req.body?.role, openToAgents: req.body?.openToAgents, autoGoWhenReady: req.body?.autoGoWhenReady,
        }, client, h));
      if (res?.openToAgents === true) {
        await Syndicate.emitAgentWakeup(pool, {
          topic: 'heist.open_to_agents',
          payload: { heistId: res.id, job: res.job, name: res.name },
        }, G.bus).catch(() => {});
      }
      if (res?.ok) {
        const autoRes = await Heists.maybeAutoExecuteHeist(pool, req.params.id).catch(() => null);
        if (autoRes?.ok) return { ...res, autoExecuted: true, execution: sanitizeAutoExecution(autoRes) };
      }
      return res;
    });
    app.post('/v1/heists/:id/case', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.caseJob(ch, req.params.id, client, h)));
    app.post('/v1/heists/:id/commit', { preHandler: auth }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.commitHeistRole(ch, req.params.id, client, h));
      if (res?.ok) {
        const autoRes = await Heists.maybeAutoExecuteHeist(pool, req.params.id).catch(() => null);
        if (autoRes?.ok) return { ...res, autoExecuted: true, execution: sanitizeAutoExecution(autoRes) };
      }
      return res;
    });
    app.post('/v1/heists/:id/kick', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.kickHeistMember(ch, req.params.id, req.body?.characterId, client, h)));
    app.post('/v1/heists/:id/rat', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.ratHeist(ch, req.params.id, client, h)));
    app.post('/v1/heists/:id/execute', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.executeHeist(ch, req.params.id, client, h)));
    app.post('/v1/heists/fence', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.fenceLoot(ch, client, h)));
}
