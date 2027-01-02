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

export function register(
  rawApp: FastifyInstance,
  { pool, auth, baseUrl, agentSseStreams, agentSseMaxPerAccount }: SyndicateRouteDeps,
) {
  const app = rawApp as unknown as TypedRouteApp;
  const authed = [auth, rejectNulInput];

  app.get('/v1/syndicate', { preHandler: authed }, async (req) =>
    Syndicate.syndicateBoard(pool, subOf(req), { baseUrl }));
  app.post('/v1/syndicate/claim', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.claimSyndicateTribute(ch, client, h)));
  app.post('/v1/syndicate/warrants', { preHandler: authed }, async (req) => {
    const sub = subOf(req);
    return Syndicate.createSyndicateWarrant(pool, sub, req.body || {}, { baseUrl });
  });
  app.post('/v1/agent/builder', { preHandler: authed }, async (req) => {
    const sub = subOf(req);
    return Syndicate.setAgentBuilder(pool, sub, req.body || {});
  });
  app.get('/v1/agent/shift', { preHandler: authed }, async (req) =>
    CloudShift.cloudShiftStatus(pool, subOf(req)));
  app.post('/v1/agent/shift', { preHandler: authed }, async (req) => {
    const sub = subOf(req);
    if (req.body && req.body.enabled === false) {
      return CloudShift.stopCloudShift(pool, sub);
    }
    return CloudShift.startCloudShift(pool, sub, { ip: req.clientIp });
  });
  app.delete('/v1/agent/shift', { preHandler: authed }, async (req) =>
    CloudShift.stopCloudShift(pool, subOf(req)));
  app.get('/v1/syndicate/rounds', { preHandler: authed }, async (req) =>
    Syndicate.syndicateRoundsQuote(pool, subOf(req)));
  app.post('/v1/syndicate/rounds', { preHandler: authed }, async (req) => {
    const hooks = Syndicate.createSyndicateRoundsLockHooks();
    return G.withCharacter(
      pool,
      subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Syndicate.runSyndicateRounds(ch, client, h, req.body || {}, { prelockedCharIds: hooks.prelockedCharIds }),
      hooks,
    );
  });
  app.get('/v1/streets/manhunt', { preHandler: authed }, async (req) =>
    Syndicate.manhuntBoard(pool, subOf(req)));
  app.post('/v1/streets/manhunt/evade', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.evadeManhunt(ch, client, h)));
  app.post('/v1/streets/manhunt/decoy', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.armManhuntDecoy(ch, client, h)));
  app.post('/v1/syndicate/will', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.setUnderworldWill(ch, req.body?.kind, client, h)));
  app.delete('/v1/syndicate/will', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Syndicate.clearUnderworldWill(ch, client)));
  app.get('/v1/syndicate/retainers', { preHandler: authed }, async (req) =>
    Syndicate.retainerBoard(pool, subOf(req)));
  app.post('/v1/syndicate/retainers', { preHandler: authed }, async (req) => {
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
  app.post('/v1/syndicate/retainers/:id/cancel', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.cancelAgentRetainer(ch, req.params.id, client, h)));
  app.post('/v1/syndicate/retainers/:id/toggle-pause', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.togglePauseAgentRetainer(ch, req.params.id, client, h)));
  app.post('/v1/syndicate/retainers/:id/fulfill', { preHandler: authed }, async (req) => {
    const sub = subOf(req);
    const retainerId = String(req.params.id || '');
    if (retainerId.includes('\0')) throw new G.GameError('bad_request', 'Invalid control character in input.');
    const prelocked = new Set<string>();
    return G.withCharacter(
      pool,
      sub,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.fulfillAgentRetainer(ch, retainerId, client, h, prelocked),
      {
        beforeCharacterLock: async (client: PoolClientLike) => {
          prelocked.clear();
          const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [sub])).rows[0];
          const retRow = (await client.query('SELECT employer_account FROM agent_retainers WHERE id=$1', [retainerId])).rows[0];
          const empRow = retRow?.employer_account
            ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive ORDER BY id LIMIT 1', [retRow.employer_account])).rows[0]
            : null;
          const ids = [...new Set([meRow?.id, empRow?.id].filter(Boolean).map(String))].sort();
          for (const cid of ids) {
            await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
            prelocked.add(cid);
          }
        },
      },
    );
  });
  app.get('/v1/syndicate/directives', { preHandler: authed }, async (req) =>
    Syndicate.capoDirectivesBoard(pool, subOf(req)));
  app.post('/v1/syndicate/directives', { preHandler: authed }, async (req) =>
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
  app.get('/v1/syndicate/rico', { preHandler: authed }, async (req) =>
    Syndicate.ricoBoard(pool, subOf(req)));
  app.post('/v1/syndicate/rico/clear', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.clearRicoExposure(ch, req.body?.mode, client, h)));
  app.get('/v1/streets/flashpoint', { preHandler: authed }, async (req) =>
    Syndicate.flashpointBoard(pool, subOf(req)));
  app.post('/v1/streets/flashpoint/claim', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.takeFlashpointSurge(ch, client, h)));
  app.post('/v1/syndicate/cellblock', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.workCellblockAngle(ch, client, h)));
  app.post('/v1/syndicate/rookie-bail', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.useRookieBail(ch, client, h)));
  app.post('/v1/syndicate/city-intel', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.claimCityIntelAdvantage(ch, { sourceId: req.body?.sourceId }, client, h)));
  app.get('/v1/classifieds', { preHandler: authed }, async (req) =>
    Syndicate.classifiedsBoard(pool, subOf(req)));

  // ── Path Cloak & Concessions ──
  app.post('/v1/path/cloak', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike) => Syndicate.activateShadowCloak(ch, client)));
  app.get('/v1/concessions', { preHandler: authed }, async (req) =>
    Syndicate.concessionsBoard(pool, subOf(req)));
  app.post('/v1/concessions/claim-refund', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.claimConcessionRefund(ch, client, h)));
  app.post('/v1/concessions/:id/bid', { preHandler: authed }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Syndicate.bidConcession(ch, req.params.id, req.body?.amount, client, h)));

  // ── Agent Event Feed, SSE Stream & Webhooks ──
  const AGENT_SSE_MAX_GLOBAL = Math.max(10, Number(process.env.AGENT_SSE_MAX || 200));
  const AGENT_SSE_MAX_PER_IP = Math.max(2, Number(process.env.AGENT_SSE_MAX_PER_IP || 8));
  const agentSseReservingByAcct = new Map<string, number>();
  const agentSseByIp = new Map<string, number>();
  let totalAgentSse = 0;

  // Coalesce concurrent broadcast wakeup auth checks into one batched SQL query per microtask tick (R4-H10-003).
  let pendingAuthBatch: {
    ids: Set<string>;
    promise: Promise<Map<string, { status?: string; token_version?: number }>>;
  } | null = null;
  const resolveAccountAuth = async (acctId: string) => {
    if (!pendingAuthBatch) {
      const ids = new Set<string>();
      const promise = new Promise<Map<string, { status?: string; token_version?: number }>>((resolve) => {
        queueMicrotask(async () => {
          pendingAuthBatch = null;
          const list = [...ids];
          if (!list.length) { resolve(new Map()); return; }
          try {
            const rows = (await pool.query(
              'SELECT id, status, token_version FROM accounts WHERE id = ANY($1::text[])',
              [list],
            )).rows as Array<{ id: string; status?: string; token_version?: number }>;
            const map = new Map<string, { status?: string; token_version?: number }>();
            for (const r of rows) map.set(String(r.id), r);
            resolve(map);
          } catch {
            resolve(new Map());
          }
        });
      });
      pendingAuthBatch = { ids, promise };
    }
    pendingAuthBatch.ids.add(acctId);
    const map = await pendingAuthBatch.promise;
    return map.get(acctId) || null;
  };

  app.get('/v1/agent/events', { preHandler: authed }, async (req) =>
    Syndicate.readAgentEvents(pool, subOf(req), {
      after: req.query?.after,
      limit: req.query?.limit ? Number(req.query.limit) : 50,
      topics: req.query?.topics,
    }));
  app.get('/v1/agent/events/stream', { preHandler: authed, exposeHeadRoute: false }, async (req, reply) => {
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
    const ipKey = String(req.clientIp || req.ip || 'unknown');
    const acctCount = (agentSseStreams.get(acctKey)?.size || 0) + (agentSseReservingByAcct.get(acctKey) || 0);
    if (acctCount >= agentSseMaxPerAccount) {
      return reply.code(429).send({ error: 'too_many_streams', message: 'Too many open agent event streams for this account.' });
    }
    if ((agentSseByIp.get(ipKey) || 0) >= AGENT_SSE_MAX_PER_IP) {
      return reply.code(429).send({ error: 'too_many_streams', message: 'Too many open agent event streams from this network.' });
    }
    if (totalAgentSse >= AGENT_SSE_MAX_GLOBAL) {
      return reply.code(503).send({ error: 'busy', message: 'Agent event stream server is at capacity — poll /v1/agent/events instead.' });
    }
    // Pre-await slot reservation (R4-H10-003): reserve account, IP, and global slots before awaiting DB I/O.
    totalAgentSse++;
    agentSseByIp.set(ipKey, (agentSseByIp.get(ipKey) || 0) + 1);
    agentSseReservingByAcct.set(acctKey, (agentSseReservingByAcct.get(acctKey) || 0) + 1);
    let reservationReleased = false;
    const releaseReservation = () => {
      if (reservationReleased) return;
      reservationReleased = true;
      const curRes = (agentSseReservingByAcct.get(acctKey) || 1) - 1;
      if (curRes > 0) agentSseReservingByAcct.set(acctKey, curRes);
      else agentSseReservingByAcct.delete(acctKey);
    };
    let slotReleased = false;
    const releaseGlobalAndIpSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      totalAgentSse = Math.max(0, totalAgentSse - 1);
      const curIp = (agentSseByIp.get(ipKey) || 1) - 1;
      if (curIp > 0) agentSseByIp.set(ipKey, curIp);
      else agentSseByIp.delete(ipKey);
    };

    let abortedEarly = false;
    const onEarlyClose = () => { abortedEarly = true; };
    req.raw.on('close', onEarlyClose);
    let initial: Awaited<ReturnType<typeof Syndicate.readAgentEvents>>;
    try {
      initial = await Syndicate.readAgentEvents(pool, sub, {
        after: req.query?.after,
        limit: 25,
        topics: req.query?.topics,
      });
    } catch (err) {
      req.raw.off('close', onEarlyClose);
      releaseReservation();
      releaseGlobalAndIpSlot();
      throw err;
    }
    req.raw.off('close', onEarlyClose);
    if (abortedEarly || req.raw.destroyed || reply.raw.destroyed) {
      releaseReservation();
      releaseGlobalAndIpSlot();
      return;
    }

    const res = reply.raw;
    let cursor = initial.nextCursor;
    let closed = false;
    let hb: ReturnType<typeof setInterval> | null = null;
    let onWake: ((msg?: { accountId?: string }) => void) | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      releaseReservation();
      releaseGlobalAndIpSlot();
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
    releaseReservation();
    req.raw.on('close', cleanup);
    res.on('close', cleanup);
    try {
      reply.hijack();
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'private, no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
    } catch {
      cleanup();
      return;
    }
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
    const userTv = (req.user as { tv?: number } | undefined)?.tv;
    const tokenExpMs = typeof userExp === 'number' && Number.isFinite(userExp) ? userExp * 1000 : null;
    const isAccountStillAuthorized = async () => {
      const row = await resolveAccountAuth(acctKey);
      if (!row || row.status !== 'active') return false;
      if (userTv !== undefined && Number(row.token_version) !== Number(userTv)) return false;
      return true;
    };
    const writeEvent = (ev: { id?: unknown; topic?: unknown }) => safeWrite(`id: ${ev.id}\nevent: ${ev.topic}\ndata: ${JSON.stringify(ev)}\n\n`);
    if (!safeWrite(': ready\n\n')) return;
    for (const ev of initial.events) { if (!writeEvent(ev)) return; }
    let draining = false;
    let pendingDrain = false;
    const PAGE_LIMIT = 25;
    const MAX_DRAIN_PAGES = 20;
    const drain = async () => {
      if (closed || res.writableEnded) return;
      if (draining) { pendingDrain = true; return; }
      draining = true;
      try {
        do {
          pendingDrain = false;
          for (let pageIdx = 0; pageIdx < MAX_DRAIN_PAGES; pageIdx++) {
            if (closed || res.writableEnded) return;
            if (tokenExpMs && Date.now() >= tokenExpMs) { cleanup(); return; }
            if (!(await isAccountStillAuthorized())) { cleanup(); return; }
            const page = await Syndicate.readAgentEvents(pool, sub, {
              after: cursor,
              limit: PAGE_LIMIT,
              topics: req.query?.topics,
            });
            const prevCursor = cursor;
            cursor = page.nextCursor;
            for (const ev of page.events) { if (!writeEvent(ev)) return; }
            if (page.events.length < PAGE_LIMIT || cursor === prevCursor) break;
          }
        } while (pendingDrain && !closed && !res.writableEnded);
      } catch { /* stream closed or cursor error */ }
      finally { draining = false; }
    };
    onWake = (msg) => {
      if (!msg?.accountId || msg.accountId === sub) void drain();
    };
    G.bus.on('agent:wakeup', onWake);
    if (initial.events.length >= PAGE_LIMIT) {
      void drain();
    }
    hb = setInterval(() => {
      if (tokenExpMs && Date.now() >= tokenExpMs) { cleanup(); return; }
      void isAccountStillAuthorized().then((ok) => {
        if (!ok) { cleanup(); return; }
        safeWrite(`: heartbeat ${Date.now()}\n\n`);
      });
    }, 25000);
    hb.unref?.();
  });
  app.get('/v1/agent/webhooks', { preHandler: authed }, async (req) =>
    Syndicate.listAgentWebhooks(pool, subOf(req)));
  app.post('/v1/agent/webhooks', { preHandler: authed }, async (req) =>
    Syndicate.registerAgentWebhook(pool, subOf(req), {
      url: req.body?.url,
      topics: req.body?.topics,
      secret: req.body?.secret,
    }));
  app.delete('/v1/agent/webhooks/:id', { preHandler: authed }, async (req) =>
    Syndicate.deleteAgentWebhook(pool, subOf(req), req.params.id));
  app.post('/v1/agent/webhooks/:id/ping', { preHandler: authed }, async (req) =>
    Syndicate.pingAgentWebhook(pool, subOf(req), req.params.id));
}
