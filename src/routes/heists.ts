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
    delete safeAutoRes.hotLootBonus;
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

function hasNulByte(val: unknown): boolean {
  if (typeof val === 'string') return val.includes('\0');
  if (Array.isArray(val)) return val.some(hasNulByte);
  if (val && typeof val === 'object') return Object.values(val).some(hasNulByte);
  return false;
}

async function rejectNulInput(req: { params?: unknown; query?: unknown; body?: unknown }): Promise<void> {
  if (hasNulByte(req.params) || hasNulByte(req.query) || hasNulByte(req.body)) {
    throw new G.GameError('bad_request', 'Invalid control character in input.');
  }
}

export function register(app: DomainValue, { pool, auth }: DomainValue) {
    const authed = [auth, rejectNulInput];
    app.get('/v1/heists', { preHandler: authed }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      if (!cid) throw new G.GameError('no_character', 'Create a character first.');
      return Heists.heistBoard(pool, cid);
    });
    app.post('/v1/heists/plan', { preHandler: authed }, async (req: DomainValue) => {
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
    app.post('/v1/heists/:id/join', { preHandler: authed }, async (req: DomainValue) => {
      const commit = parseOptionalBoolean(req.body?.commit, 'commit');
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Heists.joinHeist(ch, req.params.id, req.body?.role, client, h, { commit }));
      if (res?.ok && commit === true) {
        return withAutoExecution(pool, req.user.sub, req.params.id, res);
      }
      return res;
    });
    app.post('/v1/heists/:id/leave', { preHandler: authed }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.leaveHeist(ch, req.params.id, client, h)));
    app.post('/v1/heists/:id/fill', { preHandler: authed }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.fillHeist(ch, req.params.id, req.body?.role, client, h));
      if (res?.ok) {
        return withAutoExecution(pool, req.user.sub, req.params.id, res);
      }
      return res;
    });
    app.post('/v1/heists/:id/standin', { preHandler: authed }, async (req: DomainValue) => {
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
      if (res?.ok && (res.standinHired || res.autoGoPending)) {
        return withAutoExecution(pool, req.user.sub, req.params.id, res);
      }
      return res;
    });
    app.post('/v1/heists/:id/family-backup', { preHandler: authed }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Heists.familyBackupHeist(ch, req.params.id, { role: req.body?.role }, client, h));
      if (res?.ok) {
        return withAutoExecution(pool, req.user.sub, req.params.id, res);
      }
      return res;
    });
    app.post('/v1/heists/standby', { preHandler: authed }, async (req: DomainValue) => {
      const ready = parseOptionalBoolean(req.body?.ready, 'ready');
      if (ready === undefined) throw new G.GameError('invalid_input', 'ready must be a boolean.');
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) =>
        Heists.setHeistStandby(ch, ready, client));
    });
    app.post('/v1/heists/:id/recruit-standby', { preHandler: authed }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Heists.recruitFamilyStandbyHeist(ch, req.params.id, { role: req.body?.role }, client, h));
      if (res?.ok) {
        return withAutoExecution(pool, req.user.sub, req.params.id, res);
      }
      return res;
    });
    app.post('/v1/heists/:id/case', { preHandler: authed }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.caseJob(ch, req.params.id, client, h)));
    app.post('/v1/heists/:id/commit', { preHandler: authed }, async (req: DomainValue) => {
      const res = await G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.commitHeistRole(ch, req.params.id, client, h));
      if (res?.ok) {
        return withAutoExecution(pool, req.user.sub, req.params.id, res);
      }
      return res;
    });
    app.post('/v1/heists/:id/kick', { preHandler: authed }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.kickHeistMember(ch, req.params.id, req.body?.characterId, client, h)));
    app.post('/v1/heists/:id/rat', { preHandler: authed }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.ratHeist(ch, req.params.id, client, h)));
    app.post('/v1/heists/:id/execute', { preHandler: authed }, async (req: DomainValue) => {
      const hid = String(req.params.id || '');
      const lockHooks = {
        beforeCharacterLock: async (client: PoolClientLike, accountId: DomainValue) => {
          if (!hid || hid.includes('\0')) return { chars: new Set<string>(), accts: new Set<string>() };
          const me = (await client.query('SELECT id, account_id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
          const mems = (await client.query(
            'SELECT m.character_id, c.account_id FROM crew_heist_members m LEFT JOIN characters c ON c.id = m.character_id AND c.alive WHERE m.heist_id=$1',
            [hid],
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
          return { chars: new Set(charIds), accts: new Set(acctIds) };
        },
        afterAccountLock: async (client: PoolClientLike, _accountId: DomainValue, ch: CharacterRecord, prelocked: DomainValue) => {
          if (!hid || hid.includes('\0')) return;
          const heist = (await client.query("SELECT id FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [hid])).rows[0];
          if (!heist) return;
          const current = (await client.query(
            'SELECT m.character_id, c.account_id FROM crew_heist_members m LEFT JOIN characters c ON c.id = m.character_id AND c.alive WHERE m.heist_id=$1',
            [hid],
          )).rows;
          const lockedChars = prelocked?.chars instanceof Set ? prelocked.chars : new Set<string>();
          const lockedAccts = prelocked?.accts instanceof Set ? prelocked.accts : new Set<string>();
          if (
            !lockedChars.has(String(ch.id))
            || current.some((r: DomainValue) => !lockedChars.has(String(r.character_id)) || (r.account_id && !lockedAccts.has(String(r.account_id))))
          ) {
            throw new G.GameError('contention', 'The heist crew shifted while lining up — try again.');
          }
        },
      };
      return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.executeHeist(ch, req.params.id, client, h), lockHooks);
    });
    app.post('/v1/heists/fence', { preHandler: authed }, async (req: DomainValue) =>
      G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Heists.fenceLoot(ch, client, h)));
}
