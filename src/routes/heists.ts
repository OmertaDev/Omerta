import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Crew heists — the big score, the roles, the rat and the inside job
import * as G from '../game.ts';
import * as Heists from '../heists.ts';
import * as Syndicate from '../syndicate.ts';

function parseOptionalBoolean(val: DomainValue, field: string): boolean | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'boolean') throw new G.GameError('invalid_input', `${field} must be a boolean.`);
  return val;
}

const sanitizeAutoExecution = (autoRes: DomainValue, callerCharacterId?: DomainValue) => {
  if (!autoRes || typeof autoRes !== 'object') return autoRes;
  const isLeader = Boolean(
    callerCharacterId && autoRes.character?.id && String(autoRes.character.id) === String(callerCharacterId),
  );
  const safeAutoRes = { ...autoRes };
  delete safeAutoRes.character;
  if (!isLeader) {
    delete safeAutoRes.share;
    delete safeAutoRes.hot;
    delete safeAutoRes.stakeRebate;
  }
  return safeAutoRes;
};

async function withAutoExecution(pool: DomainValue, accountId: DomainValue, heistId: DomainValue, res: DomainValue) {
  const autoRes = await Heists.maybeAutoExecuteHeist(pool, heistId).catch(() => null);
  if (!autoRes?.ok) return res;
  const refreshed = await G.readCharacter(pool, accountId, () => ({})).catch(() => null);
  const callerCharacterId = refreshed?.character?.id ?? res?.character?.id;
  const nextRes = { ...res, autoExecuted: true, execution: sanitizeAutoExecution(autoRes, callerCharacterId) };
  if (refreshed?.character) nextRes.character = refreshed.character;
  else delete nextRes.character;
  return nextRes;
}

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    app.get('/v1/heists', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      if (!cid) throw new G.GameError('no_character', 'Create a character first.');
      return Heists.heistBoard(pool, cid);
    });
    app.post('/v1/heists/plan', { preHandler: auth }, async (req: DomainValue) => {
      const fence = parseOptionalBoolean(req.body?.fence, 'fence');
      const openToAgents = parseOptionalBoolean(req.body?.openToAgents, 'openToAgents');
      const autoGoWhenReady = parseOptionalBoolean(req.body?.autoGoWhenReady, 'autoGoWhenReady');
      const commit = parseOptionalBoolean(req.body?.commit, 'commit');
      const asyncWindow = parseOptionalBoolean(req.body?.asyncWindow, 'asyncWindow');
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Heists.planHeist(ch, req.body?.job, {
          role: req.body?.role, businessId: req.body?.businessId, fence,
          openToAgents, autoGoWhenReady, commit,
          asyncWindow,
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
      const commit = parseOptionalBoolean(req.body?.commit, 'commit');
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Heists.joinHeist(ch, req.params.id, req.body?.role, client, h, { commit }));
      if (res?.ok && commit === true) {
        return withAutoExecution(pool, req.user.sub, req.params.id, res);
      }
      return res;
    });
    app.post('/v1/heists/:id/leave', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.leaveHeist(ch, req.params.id, client, h)));
    app.post('/v1/heists/:id/fill', { preHandler: auth }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.fillHeist(ch, req.params.id, req.body?.role, client, h));
      if (res?.ok) {
        return withAutoExecution(pool, req.user.sub, req.params.id, res);
      }
      return res;
    });
    app.post('/v1/heists/:id/standin', { preHandler: auth }, async (req: DomainValue) => {
      const openToAgents = parseOptionalBoolean(req.body?.openToAgents, 'openToAgents');
      const autoGoWhenReady = parseOptionalBoolean(req.body?.autoGoWhenReady, 'autoGoWhenReady');
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Heists.standInHeist(ch, req.params.id, {
          role: req.body?.role, openToAgents, autoGoWhenReady,
        }, client, h));
      if (res?.openToAgents === true) {
        await Syndicate.emitAgentWakeup(pool, {
          topic: 'heist.open_to_agents',
          payload: { heistId: res.id, job: res.job, name: res.name },
        }, G.bus).catch(() => {});
      }
      if (res?.ok) {
        return withAutoExecution(pool, req.user.sub, req.params.id, res);
      }
      return res;
    });
    app.post('/v1/heists/:id/case', { preHandler: auth }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.caseJob(ch, req.params.id, client, h)));
    app.post('/v1/heists/:id/commit', { preHandler: auth }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.commitHeistRole(ch, req.params.id, client, h));
      if (res?.ok) {
        return withAutoExecution(pool, req.user.sub, req.params.id, res);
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
