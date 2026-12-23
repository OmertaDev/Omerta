import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Syndicate Ops, Cloud Shift, Retainers, Directives, Manhunt, Concessions & Agent Events/Webhooks routes.
import * as G from '../game.ts';
import * as Syndicate from '../syndicate.ts';
import * as CloudShift from '../cloud-shift.ts';

interface SyndicateRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  baseUrl: string;
  syndicateRoundsLockHooks: Record<string, unknown>;
  agentSseStreams: Map<string, Set<() => void>>;
  agentSseMaxPerAccount: number;
}

type RouteReq = FastifyRequest<{
  Params: Record<string, string>;
  Querystring: Record<string, string | undefined>;
  Body?: Record<string, unknown>;
}> & { clientIp?: string };

interface TypedRouteApp {
  get(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  delete(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

export function register(
  rawApp: FastifyInstance,
  { pool, auth, baseUrl, syndicateRoundsLockHooks, agentSseStreams, agentSseMaxPerAccount }: SyndicateRouteDeps,
) {
  const app = rawApp as unknown as TypedRouteApp;

  app.get('/v1/syndicate', { preHandler: auth }, async (req) =>
    Syndicate.syndicateBoard(pool, subOf(req), { baseUrl }));
  app.post('/v1/syndicate/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.claimSyndicateTribute(ch, client, h)));
  app.post('/v1/syndicate/warrants', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    return Syndicate.createSyndicateWarrant(pool, sub, req.body || {}, { baseUrl });
  });
  app.post('/v1/agent/builder', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    return Syndicate.setAgentBuilder(pool, sub, req.body || {});
  });
  app.get('/v1/agent/shift', { preHandler: auth }, async (req) =>
    CloudShift.cloudShiftStatus(pool, subOf(req)));
  app.post('/v1/agent/shift', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    if (req.body && req.body.enabled === false) {
      return CloudShift.stopCloudShift(pool, sub);
    }
    return CloudShift.startCloudShift(pool, sub, { ip: req.clientIp });
  });
  app.delete('/v1/agent/shift', { preHandler: auth }, async (req) =>
    CloudShift.stopCloudShift(pool, subOf(req)));
  app.get('/v1/syndicate/rounds', { preHandler: auth }, async (req) =>
    Syndicate.syndicateRoundsQuote(pool, subOf(req)));
  app.post('/v1/syndicate/rounds', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.runSyndicateRounds(ch, client, h, req.body || {}), syndicateRoundsLockHooks));
  app.get('/v1/streets/manhunt', { preHandler: auth }, async (req) =>
    Syndicate.manhuntBoard(pool, subOf(req)));
  app.post('/v1/streets/manhunt/evade', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.evadeManhunt(ch, client, h)));
  app.post('/v1/streets/manhunt/decoy', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.armManhuntDecoy(ch, client, h)));
  app.post('/v1/syndicate/will', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.setUnderworldWill(ch, req.body?.kind, client, h)));
  app.delete('/v1/syndicate/will', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Syndicate.clearUnderworldWill(ch, client)));
  app.get('/v1/syndicate/retainers', { preHandler: auth }, async (req) =>
    Syndicate.retainerBoard(pool, subOf(req)));
  app.post('/v1/syndicate/retainers', { preHandler: auth }, async (req) => {
    const res = await G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Syndicate.postAgentRetainer(ch, {
        ...(req.body || {}),
        duty: req.body?.duty,
        district: req.body?.district,
        reward: req.body?.reward,
        batches: req.body?.batches,
        targetAgent: req.body?.targetAgent,
      }, client, h));
    if (res?.ok && res?.id) {
      await Syndicate.emitAgentWakeup(pool, {
        accountId: res.targetAgentAccount || null,
        topic: 'retainer.opened',
        payload: { retainerId: res.id, duty: res.dutyId, district: res.districtId, reward: res.reward, batches: res.batches, directed: Boolean(res.targetAgentAccount) },
      }, G.bus).catch(() => {});
    }
    return res;
  });
  app.post('/v1/syndicate/retainers/:id/cancel', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.cancelAgentRetainer(ch, req.params.id, client, h)));
  app.post('/v1/syndicate/retainers/:id/toggle-pause', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.togglePauseAgentRetainer(ch, req.params.id, client, h)));
  app.post('/v1/syndicate/retainers/:id/fulfill', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    return G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.fulfillAgentRetainer(ch, req.params.id, client, h), {
      beforeCharacterLock: async (client: PoolClientLike) => {
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [sub])).rows[0];
        const retRow = (await client.query('SELECT employer_account FROM agent_retainers WHERE id=$1', [req.params.id])).rows[0];
        const empRow = retRow?.employer_account
          ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [retRow.employer_account])).rows[0]
          : null;
        const ids = [...new Set([meRow?.id, empRow?.id].filter(Boolean))].sort();
        for (const cid of ids) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
      },
    });
  });
  app.get('/v1/syndicate/directives', { preHandler: auth }, async (req) =>
    Syndicate.capoDirectivesBoard(pool, subOf(req)));
  app.post('/v1/syndicate/directives', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Syndicate.setCapoDirectives(ch, {
        ...(req.body || {}),
        autoSafeRounds: req.body?.autoSafeRounds,
        minRoundsTake: req.body?.minRoundsTake,
        autoPadUpkeep: req.body?.autoPadUpkeep,
        autoRepayMarker: req.body?.autoRepayMarker,
        preferredDistrict: req.body?.preferredDistrict,
        priorityLoop: req.body?.priorityLoop,
        dailySpendCap: req.body?.dailySpendCap,
      }, client, h)));
  app.get('/v1/syndicate/rico', { preHandler: auth }, async (req) =>
    Syndicate.ricoBoard(pool, subOf(req)));
  app.post('/v1/syndicate/rico/clear', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.clearRicoExposure(ch, req.body?.mode, client, h)));
  app.get('/v1/streets/flashpoint', { preHandler: auth }, async (req) =>
    Syndicate.flashpointBoard(pool, subOf(req)));
  app.post('/v1/streets/flashpoint/claim', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.takeFlashpointSurge(ch, client, h)));
  app.post('/v1/syndicate/cellblock', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.workCellblockAngle(ch, client, h)));
  app.post('/v1/syndicate/rookie-bail', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.useRookieBail(ch, client, h)));
  app.post('/v1/syndicate/city-intel', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.claimCityIntelAdvantage(ch, { sourceId: req.body?.sourceId }, client, h)));
  app.get('/v1/classifieds', { preHandler: auth }, async (req) =>
    Syndicate.classifiedsBoard(pool, subOf(req)));

  // ── Path Cloak & Concessions ──
  app.post('/v1/path/cloak', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Syndicate.activateShadowCloak(ch, client)));
  app.get('/v1/concessions', { preHandler: auth }, async (req) =>
    Syndicate.concessionsBoard(pool, subOf(req)));
  app.post('/v1/concessions/claim-refund', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.claimConcessionRefund(ch, client, h)));
  app.post('/v1/concessions/:id/bid', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.bidConcession(ch, req.params.id, req.body?.amount, client, h)));

  // ── Agent Event Feed, SSE Stream & Webhooks ──
  app.get('/v1/agent/events', { preHandler: auth }, async (req) =>
    Syndicate.readAgentEvents(pool, subOf(req), {
      after: req.query?.after,
      limit: req.query?.limit ? Number(req.query.limit) : 50,
      topics: req.query?.topics,
    }));
  app.get('/v1/agent/events/stream', { preHandler: auth, exposeHeadRoute: false }, async (req, reply) => {
    const sub = subOf(req);
    const wantsSse = String(req.headers.accept || '').includes('text/event-stream')
      || String(req.query?.stream || '') === '1';
    if (!wantsSse) {
      const snap = await Syndicate.readAgentEvents(pool, sub, {
        after: req.query?.after,
        limit: 25,
        topics: req.query?.topics,
      });
      return {
        ...snap,
        streamAvailable: true,
        sseHeader: 'Accept: text/event-stream',
      };
    }
    const acctKey = String(sub);
    const existingSet = agentSseStreams.get(acctKey);
    if ((existingSet?.size || 0) >= agentSseMaxPerAccount) {
      return reply.code(429).send({ error: 'too_many_streams', message: 'Too many open agent event streams for this account.' });
    }
    let abortedEarly = false;
    const onEarlyClose = () => { abortedEarly = true; };
    req.raw.on('close', onEarlyClose);
    const initial = await Syndicate.readAgentEvents(pool, sub, {
      after: req.query?.after,
      limit: 25,
      topics: req.query?.topics,
    });
    req.raw.off('close', onEarlyClose);
    if (abortedEarly || req.raw.destroyed || reply.raw.destroyed) return;
    if ((agentSseStreams.get(acctKey)?.size || 0) >= agentSseMaxPerAccount) {
      return reply.code(429).send({ error: 'too_many_streams', message: 'Too many open agent event streams for this account.' });
    }
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    let cursor = initial.nextCursor;
    let closed = false;
    let hb: ReturnType<typeof setInterval> | null = null;
    let onWake: ((msg?: { accountId?: string }) => void) | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (hb) clearInterval(hb);
      if (onWake) G.bus.off('agent:wakeup', onWake);
      const bucket = agentSseStreams.get(acctKey);
      if (bucket) {
        bucket.delete(cleanup);
        if (!bucket.size) agentSseStreams.delete(acctKey);
      }
      if (!res.writableEnded) { try { res.end(); } catch { /* gone */ } }
    };
    let bucket = agentSseStreams.get(acctKey);
    if (!bucket) { bucket = new Set(); agentSseStreams.set(acctKey, bucket); }
    bucket.add(cleanup);
    req.raw.on('close', cleanup);
    res.on('close', cleanup);
    const safeWrite = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) { cleanup(); return false; }
      try {
        if (!res.write(chunk)) { cleanup(); return false; }
        return true;
      } catch {
        cleanup();
        return false;
      }
    };
    const userExp = (req.user as { exp?: number } | undefined)?.exp;
    const tokenExpMs = typeof userExp === 'number' && Number.isFinite(userExp) ? userExp * 1000 : null;
    const writeEvent = (ev: { id?: unknown; topic?: unknown }) => safeWrite(`id: ${ev.id}\nevent: ${ev.topic}\ndata: ${JSON.stringify(ev)}\n\n`);
    if (!safeWrite(': ready\n\n')) return;
    for (const ev of initial.events) { if (!writeEvent(ev)) return; }
    let draining = false;
    let pendingDrain = false;
    const drain = async () => {
      if (closed || res.writableEnded) return;
      if (draining) { pendingDrain = true; return; }
      draining = true;
      try {
        do {
          pendingDrain = false;
          if (closed || res.writableEnded) return;
          if (tokenExpMs && Date.now() >= tokenExpMs) { cleanup(); return; }
          const page = await Syndicate.readAgentEvents(pool, sub, {
            after: cursor,
            limit: 25,
            topics: req.query?.topics,
          });
          cursor = page.nextCursor;
          for (const ev of page.events) { if (!writeEvent(ev)) return; }
        } while (pendingDrain && !closed && !res.writableEnded);
      } catch { /* stream closed or cursor error */ }
      finally { draining = false; }
    };
    onWake = (msg) => {
      if (!msg?.accountId || msg.accountId === sub) void drain();
    };
    G.bus.on('agent:wakeup', onWake);
    hb = setInterval(() => {
      if (tokenExpMs && Date.now() >= tokenExpMs) { cleanup(); return; }
      safeWrite(`: heartbeat ${Date.now()}\n\n`);
    }, 25000);
    hb.unref?.();
  });
  app.get('/v1/agent/webhooks', { preHandler: auth }, async (req) =>
    Syndicate.listAgentWebhooks(pool, subOf(req)));
  app.post('/v1/agent/webhooks', { preHandler: auth }, async (req) =>
    Syndicate.registerAgentWebhook(pool, subOf(req), {
      url: req.body?.url,
      topics: req.body?.topics,
      secret: req.body?.secret,
    }));
  app.delete('/v1/agent/webhooks/:id', { preHandler: auth }, async (req) =>
    Syndicate.deleteAgentWebhook(pool, subOf(req), req.params.id));
  app.post('/v1/agent/webhooks/:id/ping', { preHandler: auth }, async (req) =>
    Syndicate.pingAgentWebhook(pool, subOf(req), req.params.id));
}
