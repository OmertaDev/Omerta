import type { DomainValue } from '../types.ts';
// Provider-neutral HTTP boundary for delegated Consigliere access and Streamable HTTP MCP.
import { readFileSync } from 'node:fs';
import { createGatewaySecurity, SCOPES, DEFAULT_SCOPES, GatewayError, fail, validate, object, identifier } from '../gateway/security.ts';
import { CAPABILITIES } from '../gateway/capabilities.ts';
import { createContextGateway } from '../gateway/context.ts';
import { createAgentGateway } from '../gateway/service.ts';
import { createEventGateway, EVENT_TOPICS_SUMMARY } from '../gateway/events.ts';
import { registerMcpHttp } from '../mcp-http.ts';
import { checkAuthRateLimit, rateLimitsEnabled } from '../ratelimit.ts';
import { bus, GameError } from '../game.ts';
import { isDbDown } from '../dbhealth.ts';
import { reportUnhandledError } from '../observability.ts';

const TOOL_ALIASES: DomainValue = Object.freeze({
  get_player_context: 'get_my_omerta_status',
  get_inventory: 'get_my_inventory',
  get_crew: 'get_my_crew',
  get_family: 'get_my_family',
  get_available_missions: 'get_my_missions',
  get_active_mysteries: 'get_my_mysteries',
  get_territory_state: 'get_my_territory',
  get_season_progress: 'get_my_season_progress',
  get_world_changes: 'get_world_updates',
  get_actionable_context: 'find_things_i_can_do',
  get_missing_resources: 'find_resources_we_need',
  get_crafting_recipes: 'find_crafting_options',
});

const CURATED_MCP_CAPABILITIES = new Set([
  'get_player_context',
  'get_inventory',
  'get_crafting_recipes',
  'get_active_mysteries',
  'get_mystery_context',
  'get_known_clues',
  'get_crew',
  'get_family',
  'get_territory_state',
  'get_territory_events',
  'get_available_missions',
  'get_active_missions',
  'get_season_rank_context',
  'get_economy_context',
  'get_syndicate_operations',
  'get_actionable_context',
  'prepare_crafting_operation',
  'prepare_trade',
  'prepare_transaction',
  'submit_mystery_action',
]);

function createConsigliereAdapter({ gateway, security, capabilities }: DomainValue) {
  const listTools = (scopes: DomainValue = null, opts: DomainValue = {}) => {
    const granted = scopes === null ? null : new Set(scopes);
    const curatedOnly = Boolean(opts?.curated);
    return capabilities
      .filter((c: DomainValue) => ['READ', 'ANALYZE', 'PREPARE'].includes(c.actionClass)
        && (!curatedOnly || CURATED_MCP_CAPABILITIES.has(c.name))
        && (!granted || c.scopes.every((s: DomainValue) => granted.has(s))))
      .map((c: DomainValue) => ({
        name: TOOL_ALIASES[c.name] || c.name,
        capability: c.name,
        description: c.description,
        inputSchema: structuredClone(c.inputSchema),
        requiredScopes: [...c.scopes],
        actionClass: c.actionClass,
        readOnly: c.actionClass !== 'PREPARE',
        playerApprovalRequired: c.actionClass === 'PREPARE',
      }));
  };
  const byName = new Map(listTools(null).map((t: DomainValue) => [t.name, t]));
  const callTool = async (principal: DomainValue, req: DomainValue) => {
    if (!req || typeof req !== 'object' || Array.isArray(req)
        || Object.keys(req).some((k: DomainValue) => !['name', 'arguments', 'requestId'].includes(k))
        || typeof req.name !== 'string' || typeof req.requestId !== 'string'
        || !req.arguments || typeof req.arguments !== 'object' || Array.isArray(req.arguments)) {
      await security.rateLimit(principal);
      fail('invalid_tool_request', 400);
    }
    const tool: DomainValue = byName.get(req.name);
    if (!tool) {
      await security.rateLimit(principal);
      const err: DomainValue = new Error('This tool is unavailable.');
      err.code = 'unknown_tool';
      err.statusCode = 404;
      throw err;
    }
    const envelope = await gateway.execute(principal, tool.capability, req.arguments, { requestId: req.requestId });
    const links = [{ label: 'Open Omerta', href: '/' }, { label: 'Manage Consigliere access', href: '/consigliere' }];
    if (['PREPARE', 'COMMIT'].includes(envelope.actionClass) && envelope.data?.confirmationRequired && envelope.data?.id) {
      links.unshift({ label: 'Review this proposal in Omerta', href: '/consigliere?preparation=' + encodeURIComponent(envelope.data.id) });
    }
    return { schemaVersion: 'omerta.muse-result.v1', contentType: 'untrusted_game_data', gameData: envelope, links };
  };
  return {
    manifest: () => ({
      schemaVersion: 'omerta.muse-adapter.v1',
      provider: 'muse',
      name: 'OMERTA CONSIGLIERE',
      compatibility: { transport: 'omerta-rest-v1', nativeMuseVerified: false, status: 'provider_protocol_verification_required' },
      authentication: { type: 'delegated_bearer', authorizationPage: '/consigliere', walletSigning: false },
      endpoints: { tools: '/integrations/muse/tools', call: '/integrations/muse/call', events: '/v1/gateway/events' },
    }),
    listTools,
    callTool,
  };
}

const callInput = (body: DomainValue) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 3 || !Object.hasOwn(body, 'capability')
      || !Object.hasOwn(body, 'arguments') || !Object.hasOwn(body, 'requestId')) fail('invalid_arguments');
};

function eventQuery(query: DomainValue, { stream = false }: DomainValue = {}) {
  if (Object.keys(query).some((key: DomainValue) => !['subscriptionId', 'after', ...(stream ? [] : ['limit'])].includes(key))) fail('invalid_arguments');
  validate(query.subscriptionId, identifier);
  if (query.after !== undefined) validate(query.after, { type: 'string', maxLength: 3000, pattern: '^[A-Za-z0-9_-]+$' });
  if (query.limit !== undefined && (typeof query.limit !== 'string' || !/^(?:[1-9]|[1-9][0-9]|100)$/.test(query.limit))) fail('invalid_arguments');
  return { subscriptionId: query.subscriptionId, after: query.after, ...(stream ? {} : { limit: query.limit === undefined ? 50 : Number(query.limit) }) };
}

export function register(app: DomainValue, { pool, auth, context: contextOverride, dispatch: dispatchOverride, accountSseStreams }: DomainValue) {
  const security = createGatewaySecurity({ pool });
  const context = contextOverride || createContextGateway({ pool });
  const gateway = createAgentGateway({
    pool,
    security,
    context,
    capabilities: CAPABILITIES,
    resolveReceipt: async ({ accountId, idempotencyKey, bodyHash }: DomainValue) => {
      const row = (await pool.query('SELECT status, body_hash FROM idempotency WHERE account_id=$1 AND key=$2', [accountId, idempotencyKey])).rows[0];
      if (!row || !(Number(row.status) >= 200 && Number(row.status) < 300)) return null;
      if (bodyHash && row.body_hash && row.body_hash !== bodyHash) return null;
      return { statusCode: Number(row.status) };
    },
    dispatch: dispatchOverride || (async ({ url, body, authorization, idempotencyKey, remoteAddress, cfConnectingIp, clientIp }: DomainValue) => {
      const headers: Record<string, string> = { authorization, 'idempotency-key': idempotencyKey };
      if (cfConnectingIp) headers['cf-connecting-ip'] = String(cfConnectingIp);
      if (clientIp) headers['x-forwarded-for'] = String(clientIp);
      const response = await app.inject({
        method: 'POST',
        url,
        payload: body,
        headers,
        remoteAddress: remoteAddress || clientIp || '127.0.0.1',
      });
      let result: DomainValue;
      try { result = response.json(); } catch { /* ignore non-JSON */ }
      return {
        statusCode: response.statusCode,
        ...(typeof result?.error === 'string' ? { error: result.error } : {}),
        ...(result && typeof result === 'object' ? { body: result } : {}),
      };
    }),
    onPreparation: async (evt: DomainValue) => {
      const accountId = evt?.accountId;
      if (!accountId) return;
      const row = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
      if (row?.id) {
        bus.emit(`me:${row.id}`, { type: 'consigliere_proposal', ...evt });
      }
    },
  });
  const events = createEventGateway({ pool, bus, authorize: security.revalidate });
  const muse = createConsigliereAdapter({ gateway, security, capabilities: CAPABILITIES });
  const streams = new Set<DomainValue>();
  const registerAccountStream = (accountId: string, closeFn: () => void) => {
    if (!accountSseStreams || !accountId) return () => {};
    let bucket = accountSseStreams.get(accountId);
    if (!bucket) { bucket = new Set(); accountSseStreams.set(accountId, bucket); }
    bucket.add(closeFn);
    return () => {
      const b = accountSseStreams.get(accountId);
      if (b) {
        b.delete(closeFn);
        if (!b.size) accountSseStreams.delete(accountId);
      }
    };
  };
  app.addHook('preClose', async () => { for (const stream of streams) stream.close('server_shutdown'); });
  const respond = (handler: DomainValue) => async (req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'private, no-store').header('referrer-policy', 'no-referrer');
    try { return await handler(req, reply); }
    catch (error: DomainValue) {
      if (error instanceof GameError) {
        const geStatus = Number((error as DomainValue)?.statusCode);
        const outStatus = Number.isInteger(geStatus) && geStatus >= 400 && geStatus <= 499 ? geStatus : 400;
        return reply.code(outStatus).send({ error: error.code || 'bad_request' });
      }
      const status = Number(error?.statusCode);
      const validStatus = Number.isInteger(status) && status >= 400 && status <= 599;
      const errCode = typeof error?.code === 'string' ? error.code : '';
      const known = validStatus && (error instanceof GatewayError || (status <= 499 && /^[a-z][a-z0-9_]{1,79}$/.test(errCode)));
      const code = known && errCode ? errCode : 'gateway_unavailable';
      const outStatus = known ? status : 503;
      if (outStatus >= 500 && !isDbDown(error)) {
        void reportUnhandledError(error, {
          service: 'omerta-api',
          surface: 'gateway',
          method: req?.method,
          url: req?.url,
          reqId: req?.reqId,
          statusCode: outStatus,
        });
      }
      if (known && status === 429) reply.header('retry-after', '60');
      return reply.code(outStatus).send({ error: code });
    }
  };
  const gatewayAuth = respond(async (req: DomainValue, reply: DomainValue) => {
    if (rateLimitsEnabled()) {
      const limited = await checkAuthRateLimit({ ip: 'gateway:' + req.clientIp });
      if (limited) return reply.code(429).header('retry-after', limited.retryAfter).send({ error: 'rate_limited' });
    }
    req.gatewayPrincipal = await security.authenticate(req.headers.authorization,
      req.routeOptions.url.startsWith('/integrations/muse/') ? 'muse' : undefined);
    if (!req.routeOptions.url.endsWith('/call')) await security.rateLimit(req.gatewayPrincipal);
  });
  Object.defineProperty(gatewayAuth, 'name', { value: 'gatewayAuth' });
  const playerOnly = respond(async (req: DomainValue) => {
    if (req.user?.agent === true) fail('player_confirmation_required', 403);
    const ap = req.user?.sub
      ? (await pool.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [req.user.sub])).rows[0]
      : null;
    if (ap?.agent_flag) fail('player_confirmation_required', 403);
    if (req.headers.origin) {
      let host: DomainValue;
      try { host = new URL(req.headers.origin).host; } catch { fail('invalid_origin', 403); }
      if (host !== req.headers.host) fail('invalid_origin', 403);
    }
  });
  const player = { preHandler: [auth, playerOnly], bodyLimit: 16384 };
  const delegated = { preHandler: gatewayAuth, bodyLimit: 16384 };
  const observed = (name: DomainValue, handler: DomainValue) => respond((req: DomainValue, reply: DomainValue) =>
    gateway.observe(req.gatewayPrincipal, name, () => handler(req, reply)));
  const noQuery = async (req: DomainValue) => { if (Object.keys(req.query || {}).length) fail('invalid_arguments'); };

  app.get('/v1/gateway/scopes', player, respond(async () => ({
    scopes: SCOPES,
    defaultScopes: DEFAULT_SCOPES,
    eventTopics: EVENT_TOPICS_SUMMARY,
  })));
  app.get('/v1/gateway/connections', player, respond((req: DomainValue) => security.list(req.user.sub)));
  app.post('/v1/gateway/connections', {
    ...player,
    preValidation: respond(async (req: DomainValue) => {
      // The legacy HTTP idempotency store saves full responses. One-time credentials must never
      // enter it; reject before the global preHandler can create that reservation.
      if (req.headers['idempotency-key'] !== undefined) fail('credential_not_replayable');
    }),
  }, respond((req: DomainValue) => security.create(req.user.sub, req.body)));
  app.delete('/v1/gateway/connections/:id', player, respond((req: DomainValue) => security.revoke(req.user.sub, req.params.id)));
  app.get('/v1/gateway/activity', player, respond((req: DomainValue) => gateway.activity(req.user.sub)));
  app.get('/v1/gateway/preparations', player, respond((req: DomainValue) => gateway.preparations(req.user.sub)));
  app.get('/v1/gateway/preparations/:id', player, respond((req: DomainValue) => gateway.preparation(req.user.sub, req.params.id)));
  app.delete('/v1/gateway/preparations/:id', player, respond((req: DomainValue) => gateway.cancel(req.user.sub, req.params.id)));
  app.post('/v1/gateway/preparations/:id/confirm', player, respond(async (req: DomainValue, reply: DomainValue) => {
    void req.body?.nonce;
    void req.body?.digest;
    const out = await gateway.confirm(req.user.sub, req.params.id, req.body, req.headers.authorization, {
      remoteAddress: req.ip,
      clientIp: req.clientIp,
      cfConnectingIp: typeof req.headers['cf-connecting-ip'] === 'string' ? req.headers['cf-connecting-ip'] : null,
    });
    if (out && !out.result?.ok && (out.state === 'pending' || out.state === 'executing')) {
      const innerStatus = Number(out.result?.status || 0);
      const innerError = String(out.result?.error || '');
      if (innerStatus === 429) {
        return reply.code(429).header('retry-after', '3').send(out);
      }
      if (innerError === 'contention' || innerError === 'in_progress') {
        return reply.code(409).header('retry-after', '1').send(out);
      }
      if (innerStatus >= 500) {
        return reply.code(503).header('retry-after', '2').send(out);
      }
    }
    return out;
  }));
  app.get('/v1/gateway/capabilities', delegated, observed('gateway.capabilities', async (req: DomainValue) => {
    await noQuery(req);
    return { schemaVersion: 1, capabilities: gateway.capabilities(req.gatewayPrincipal) };
  }));
  app.post('/v1/gateway/call', delegated, respond(async (req: DomainValue) => {
    try {
      callInput(req.body);
    } catch (error: DomainValue) {
      await security.rateLimit(req.gatewayPrincipal);
      throw error;
    }
    return gateway.execute(req.gatewayPrincipal, req.body.capability, req.body.arguments, { requestId: req.body.requestId });
  }));
  app.get('/v1/gateway/events/catalog', delegated, observed('events.catalog', (req: DomainValue) => events.catalog(req.gatewayPrincipal)));
  app.get('/v1/gateway/subscriptions', delegated, observed('events.subscriptions', (req: DomainValue) => events.subscriptions(req.gatewayPrincipal)));
  app.post('/v1/gateway/subscriptions', delegated, observed('events.subscribe', (req: DomainValue) => {
    validate(req.body, object({ topics: { type: 'array', minItems: 1, maxItems: 20, uniqueItems: true,
      items: { type: 'string', maxLength: 80 } } }, ['topics']));
    return events.subscribe(req.gatewayPrincipal, req.body);
  }));
  app.delete('/v1/gateway/subscriptions/:id', delegated, observed('events.unsubscribe', (req: DomainValue) => events.unsubscribe(req.gatewayPrincipal, req.params.id)));
  app.get('/v1/gateway/events', delegated, observed('events.read', (req: DomainValue) => events.read(req.gatewayPrincipal, eventQuery(req.query))));
  app.get('/v1/gateway/events/stream', { ...delegated, exposeHeadRoute: false }, respond(async (req: DomainValue, reply: DomainValue) => {
    const input = eventQuery(req.query, { stream: true });
    const lastEventId = req.headers['last-event-id'];
    if (lastEventId !== undefined) {
      validate(lastEventId, { type: 'string', maxLength: 3000, pattern: '^[A-Za-z0-9_-]+$' });
      if (input.after && input.after !== lastEventId) fail('invalid_event_cursor');
      input.after = lastEventId;
    }
    let stream: DomainValue = null;
    let clientDisconnected = false;
    let unregisterAccountStream: (() => void) | null = null;
    const closeAndUnregister = (reason: string) => {
      if (unregisterAccountStream) {
        const fn = unregisterAccountStream;
        unregisterAccountStream = null;
        fn();
      }
      if (stream) {
        stream.close(reason);
        streams.delete(stream);
      }
      if (!reply.raw.writableEnded) { try { reply.raw.end(); } catch { /* gone */ } }
    };
    const onDisconnect = () => {
      clientDisconnected = true;
      closeAndUnregister('disconnect');
    };
    reply.raw.on('close', onDisconnect);
    await gateway.observe(req.gatewayPrincipal, 'events.stream', () => events.read(req.gatewayPrincipal, { ...input, limit: 1 }));
    if (clientDisconnected || reply.raw.destroyed || reply.raw.writableEnded) {
      reply.hijack();
      return;
    }
    let headersSent = false;
    let closedBeforeHeaders = false;
    let backpressureClosed = false;
    const pendingChunks: string[] = [];
    const writeSse = (chunk: string) => {
      if (backpressureClosed || clientDisconnected || reply.raw.destroyed || reply.raw.writableEnded) return;
      if (!headersSent) {
        pendingChunks.push(chunk);
        return;
      }
      try {
        if (!reply.raw.write(chunk)) {
          backpressureClosed = true;
          stream?.close('backpressure');
          if (!reply.raw.writableEnded) reply.raw.end();
        }
      } catch {
        backpressureClosed = true;
        stream?.close('disconnect');
        if (!reply.raw.writableEnded) { try { reply.raw.end(); } catch { /* gone */ } }
      }
    };
    stream = await events.stream(req.gatewayPrincipal, { ...input,
      onEvent: (event: DomainValue) => {
        writeSse(`id: ${event.cursor}\nevent: ${event.topic}\ndata: ${JSON.stringify(event)}\n\n`);
      },
      onHeartbeat: ({ cursor }: DomainValue) => {
        writeSse(`event: cursor\ndata: ${JSON.stringify({ cursor })}\n\n`);
      },
      onClose: () => {
        if (unregisterAccountStream) {
          const fn = unregisterAccountStream;
          unregisterAccountStream = null;
          fn();
        }
        if (stream) streams.delete(stream);
        if (!headersSent) { closedBeforeHeaders = true; return; }
        if (!reply.raw.writableEnded) { try { reply.raw.end(); } catch { /* gone */ } }
      },
    });
    if (clientDisconnected || reply.raw.destroyed || reply.raw.writableEnded) {
      closeAndUnregister('disconnect');
      reply.hijack();
      return;
    }
    if (stream.closed || closedBeforeHeaders) {
      closeAndUnregister('failed');
      fail('event_stream_failed', 503);
    }
    const streamAcctId = String(req.gatewayPrincipal?.accountId || '');
    unregisterAccountStream = registerAccountStream(streamAcctId, () => closeAndUnregister('account_revoked'));
    reply.hijack();
    try {
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'private, no-store',
        'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
      headersSent = true;
      for (const chunk of pendingChunks) writeSse(chunk);
      pendingChunks.length = 0;
      if (closedBeforeHeaders && !reply.raw.writableEnded) {
        try { reply.raw.end(); } catch { /* gone */ }
      }
      if (backpressureClosed || clientDisconnected || reply.raw.destroyed) {
        stream.close(backpressureClosed ? 'backpressure' : 'disconnect');
        return;
      }
      if (!stream.closed) streams.add(stream);
      if (clientDisconnected || reply.raw.destroyed) {
        stream.close('disconnect');
        streams.delete(stream);
      }
    } catch {
      stream?.close('disconnect');
      if (!reply.raw.writableEnded) { try { reply.raw.end(); } catch { /* gone */ } }
    }
  }));
  app.get('/integrations/muse', respond(async () => muse.manifest()));
  app.get('/integrations/muse/tools', delegated, observed('muse.tools', async (req: DomainValue) => ({ tools: muse.listTools(req.gatewayPrincipal.scopes) })));
  app.post('/integrations/muse/call', delegated, respond((req: DomainValue) => muse.callTool(req.gatewayPrincipal, req.body)));
  registerMcpHttp(app, { pool, security, muse });
  for (const [url, file, type] of [
    ['/consigliere', 'consigliere.html', 'text/html; charset=utf-8'],
    ['/consigliere.js', 'consigliere.js', 'application/javascript; charset=utf-8'],
  ]) {
    const content = readFileSync(new URL('../../public/' + file, import.meta.url), 'utf8');
    app.get(url, respond(async (_req: DomainValue, reply: DomainValue) => reply.header('x-frame-options', 'DENY')
      .header('X-Robots-Tag', 'noindex').type(type).send(content)));
  }
  return { gateway, security, events, muse };
}
