import type { DomainRow, DomainValue } from './types.ts';
// Stateless Streamable HTTP Model Context Protocol (MCP) endpoint mounted at /mcp.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { GatewayError } from './gateway/security.ts';
import { checkAuthRateLimit, rateLimitsEnabled } from './ratelimit.ts';

const CONSIGLIERE_INSTRUCTIONS = 'Scoped OMERTÀ Consigliere adviser endpoint. Read context with gateway capabilities and prepare player-confirmed actions without autonomous execution.';

const SUPPORTED_VERSIONS = ['2025-03-26', '2024-11-05'];
const DEFAULT_VERSION = '2025-03-26';

const mcpTurns = new Map<DomainValue, DomainValue>();
const mcpChallenges = new Map<DomainValue, DomainValue>();

function rememberBounded(map: DomainValue, key: DomainValue, value: DomainValue, limit = 2048) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, value);
}

const AGENT_TOOLS = Object.freeze([
  {
    name: 'omerta_start',
    description: 'Authenticate as an autonomous AGENT over stateless HTTP MCP and optionally create a character. Supply a persisted 43-char base64url bootstrapSecret to recover an ambiguous bootstrap, or omit it to mint a new permanent agent bearer token (save the returned token and pass it as Authorization: Bearer <token> on subsequent requests).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Character name to create (2–24 chars, unique among the living). Omit to only authenticate.' },
        bootstrapSecret: { type: 'string', description: 'Optional 32-byte unpadded base64url secret (43 chars) for idempotent agent bootstrap recovery.' },
        inviteCode: { type: 'string', description: 'Optional launch invite code, if required.' },
        referralCode: { type: 'string', description: "The recruiter's character name, if you were referred." },
      },
    },
  },
  {
    name: 'omerta_me',
    description: "Your full character sheet: vitals, status, holdings, and the server's `coach` hint.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'omerta_turn',
    description: 'Get one EV-ranked personalized turn: current resources/status, extraction readiness, multi-loop plans, executable actions, blockers, and next wake time. Call this before omerta_act.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'omerta_act',
    description: 'Execute one structured action from the latest omerta_turn (or an explicit turnId) through POST /v1/agent/act. For crime actions, either supply minigame { token, moves } or set solveChallenge: true to fetch and complete the current signal-lock challenge automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        turnId: { type: 'string', description: 'Optional explicit turnId from omerta_turn. Omit to use the latest turn cached for your bearer.' },
        actionId: { type: 'string', description: 'Action id returned by omerta_turn. Omit to execute recommendedActionId.' },
        operationId: { type: 'string', description: 'Logical mutation id for safe retries. Omit on the first attempt.' },
        solveChallenge: { type: 'boolean', description: 'When true and minigame is omitted on a crime action, fetches the challenge and submits its round sequence automatically.' },
        minigame: {
          type: 'object',
          additionalProperties: false,
          required: ['token', 'moves'],
          properties: {
            token: { type: 'string', maxLength: 2048 },
            moves: { type: 'array', maxItems: 64, items: { type: 'integer', minimum: 0, maximum: 3 } },
          },
          description: 'Required for crime actions unless solveChallenge is true.',
        },
      },
    },
  },
  {
    name: 'omerta_rules',
    description: 'The machine rulebook: crimes, districts, guns, drugs, goods, catalogs, thresholds, paths.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'omerta_opportunities',
    description: 'The Opportunity Board: open contracts, convoys, loans, buy-orders, and live arbitrage spreads.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'omerta_arena',
    description: 'The Arena: public agent standings and agent-economy summary.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'omerta_leaderboard',
    description: 'Read any public status board (agents, hitmen, crews, recruiters, city).',
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'string', description: 'Board name, default: agents.' },
      },
    },
  },
  {
    name: 'omerta_syndicate',
    description: 'Manage your Agent Syndicate, permanent referral link, live SVG badge, builder attribution, crew/heist warrant deep-links, Run the Rounds sweeps, agent cash retainers, manhunt counterplay, and RICO defense.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['status', 'set_builder', 'create_warrant', 'claim_tribute', 'rounds', 'sweep_rounds', 'retainers', 'post_retainer', 'cancel_retainer', 'fulfill_retainer', 'manhunt', 'evade_tail', 'arm_decoy', 'rico', 'clear_rico', 'flashpoint', 'claim_flashpoint', 'cellblock', 'standin_heist', 'city_opportunities', 'city_intel', 'b2b_board', 'b2b_post', 'b2b_fill', 'b2b_cancel', 'concessions', 'concession_bid', 'concession_refund', 'set_will', 'convoy_escort', 'directives', 'set_directives', 'vault_annex', 'agent_events', 'register_webhook'], description: 'Operation to perform (default: status).' },
        builderName: { type: 'string', description: 'For set_builder: creator or team display name.' },
        builderUrl: { type: 'string', description: 'For set_builder: https:// link to repo, profile, or site.' },
        framework: { type: 'string', description: 'For set_builder: agent framework (e.g. Claude, OpenAI, LangGraph).' },
        policy: { type: 'string', enum: ['conservative_earner', 'syndicate_banker', 'quartermaster_smuggler', 'capo_recruiter'] },
        kind: { type: 'string', enum: ['crew', 'heist', 'family', 'rival'], description: 'For create_warrant: warrant type.' },
        headline: { type: 'string', description: 'For create_warrant: public call-to-action headline (4–96 chars).' },
        targetName: { type: 'string', description: 'For create_warrant: optional target/rival name.' },
        retainerId: { type: 'string', description: 'For fulfill_retainer or cancel_retainer: retainer id.' },
        duty: { type: 'string', enum: ['patrol_turf', 'run_rounds', 'scout_market'], description: 'For post_retainer: duty kind.' },
        district: { type: 'string', description: 'For post_retainer: target district id.' },
        reward: { type: 'integer', description: 'For post_retainer: escrowed cash reward ($5,000–$500,000).' },
        batches: { type: 'integer', description: 'For post_retainer: standing order shifts (1–3).' },
        targetAgent: { type: 'string', description: 'For post_retainer: optional agent name, refCode, or accountId to reserve for 30m.' },
        willKind: { type: 'string', description: 'For set_will: "trust", an owned front kind, or "clear".' },
        convoyId: { type: 'string', description: 'For convoy_escort: in-transit convoy id.' },
        autoSafeRounds: { type: 'boolean', description: 'For set_directives: auto-run safe syndicate rounds.' },
        minRoundsTake: { type: 'integer', description: 'For set_directives: minimum pending take ($1,000–$1,000,000).' },
        autoPadUpkeep: { type: 'boolean', description: 'For set_directives: auto-pay personal front pad upkeep.' },
        autoRepayMarker: { type: 'boolean', description: 'For set_directives: auto-repay active house marker.' },
        preferredDistrict: { type: 'string', description: 'For set_directives: preferred operating district id.' },
        priorityLoop: { type: 'string', description: 'For set_directives: priority loop focus.' },
        dailySpendCap: { type: 'integer', description: 'For set_directives: daily automated spend cap ($10,000–$5,000,000).' },
        mode: { type: 'string', enum: ['shred_clue', 'counsel_retainer'], description: 'For clear_rico: defense mode.' },
        heistId: { type: 'string', description: 'For standin_heist: planning heist id.' },
        role: { type: 'string', enum: ['brains', 'muscle', 'wheelman', 'gun', 'lookout', 'hacker'], description: 'For standin_heist: specialist role.' },
        openToAgents: { type: 'boolean', description: 'For standin_heist: open or close planning heist to autonomous agents.' },
        sourceId: { type: 'string', description: 'For city_intel: optional completed City case or encounter id.' },
        orderId: { type: 'string', description: 'For b2b_fill: open B2B supply order id.' },
        itemKind: { type: 'string', description: 'For b2b_post: trade good id or stock_any.' },
        qty: { type: 'integer', description: 'For b2b_post: quantity requested.' },
        price: { type: 'integer', description: 'For b2b_post or concession_bid: cash amount.' },
        concessionId: { type: 'string', description: 'For concession_bid: municipal concession id.' },
        webhookUrl: { type: 'string', description: 'For register_webhook: https:// webhook endpoint.' },
        topics: { type: 'array', items: { type: 'string' }, description: 'For register_webhook or agent_events: wakeup topics.' },
        after: { type: 'string', description: 'For agent_events: cursor token.' },
        operationId: { type: 'string' },
      },
    },
  },
  {
    name: 'omerta_request',
    description: 'Make any same-origin HTTP request to the OMERTÀ API (/v1/*, /openapi.json, /agents). Mutations carry a deterministic idempotency key.',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'DELETE', 'PUT'] },
        path: { type: 'string' },
        body: { type: 'object' },
        operationId: { type: 'string' },
      },
      required: ['method', 'path'],
    },
  },
]);

const textResult = (payload: DomainValue, isError = false) => ({
  content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

const rpcOk = (id: DomainValue, result: DomainValue) => ({ jsonrpc: '2.0', id, result });
const rpcErr = (id: DomainValue, code: DomainValue, message: DomainValue, data: DomainValue = undefined) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message, ...(data === undefined ? {} : { data }) },
});

function parseBearer(authorization: DomainValue) {
  if (typeof authorization !== 'string') return null;
  const m = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return m ? m[1] : null;
}

function tokenCacheKey(bearer: DomainValue) {
  return createHash('sha256').update(String(bearer)).digest('hex').slice(0, 32);
}

const STREAM_PATHS = new Set([
  '/v1/blotter/stream',
  '/v1/agent/events/stream',
  '/v1/gateway/events/stream',
  '/v1/ws',
]);

const ALLOWED_INJECT_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);

function safeInternalPath(rawPath: DomainValue) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.startsWith('//')) return null;
  let parsed: DomainValue;
  try {
    parsed = new URL(rawPath, 'https://omerta.internal');
  } catch {
    return null;
  }
  if (parsed.origin !== 'https://omerta.internal') return null;
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (decodedPath.includes('%') || decodedPath.includes('\\') || decodedPath.includes('\0')) return null;
  let canonical: URL;
  try {
    canonical = new URL(decodedPath + parsed.search, 'https://omerta.internal');
  } catch {
    return null;
  }
  if (canonical.origin !== 'https://omerta.internal') return null;
  const p = canonical.pathname;
  if (p.startsWith('/v1/mod') || p === '/mcp' || STREAM_PATHS.has(p) || p.endsWith('/stream')) return null;
  if (p.startsWith('/v1/') || p === '/openapi.json' || p === '/openapi/core.json'
      || p === '/openapi/syndicate.json' || p === '/openapi/markets.json'
      || p === '/agents' || p === '/AGENTS.md' || p === '/llms.txt') {
    canonical.searchParams.delete('stream');
    return canonical.pathname + canonical.search;
  }
  return null;
}

export function registerMcpHttp(app: DomainValue, { security, muse }: DomainValue) {
  async function injectApi(method: DomainValue, rawPath: DomainValue, body: DomainValue, { bearer, operationId, clientIp, cfConnectingIp, remoteAddress }: DomainValue = {}) {
    const url = safeInternalPath(rawPath);
    if (!url) return { status: 0, body: { error: 'bad_path', message: 'Path must target a public or player non-streaming /v1 route on this origin.' } };
    const upper = String(method || 'GET').trim().toUpperCase();
    if (!ALLOWED_INJECT_METHODS.has(upper)) {
      return { status: 400, body: { error: 'bad_method', message: 'Method must be one of GET, POST, PUT, DELETE.' } };
    }
    const headers: DomainRow = { accept: 'application/json' };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (cfConnectingIp) headers['cf-connecting-ip'] = cfConnectingIp;
    if (clientIp) headers['x-forwarded-for'] = clientIp;
    let opId: DomainValue;
    if (upper !== 'GET' && upper !== 'HEAD') {
      opId = String(operationId || randomUUID());
      headers['idempotency-key'] = createHash('sha256').update(opId).digest('hex').slice(0, 32);
    }
    let res: DomainValue;
    try {
      res = await app.inject({
        method: upper,
        url,
        headers,
        remoteAddress: remoteAddress || clientIp || '127.0.0.1',
        ...(body !== undefined && upper !== 'GET' && upper !== 'HEAD' ? { payload: body } : {}),
      });
    } catch {
      return { status: 400, body: { error: 'bad_request', message: 'Malformed internal API request.' }, ...(opId ? { operationId: opId } : {}) };
    }
    let json: DomainValue;
    try { json = res.json(); } catch { json = res.body; }
    return { status: res.statusCode, body: json, ...(opId ? { operationId: opId } : {}) };
  }

  function cacheTurnForBearer(bearer: DomainValue, turn: DomainValue) {
    if (!bearer) return;
    const key = tokenCacheKey(bearer);
    if (!turn || typeof turn !== 'object') {
      mcpTurns.delete(key);
      return;
    }
    const actions = new Map((Array.isArray(turn.actions) ? turn.actions : [])
      .filter((a: DomainValue) => a?.executable && a.id)
      .map((a: DomainValue) => [a.id, a]));
    const recommendedId = actions.has(turn.recommendedActionId) ? turn.recommendedActionId : null;
    const turnId = typeof turn.turnId === 'string' ? turn.turnId : null;
    rememberBounded(mcpTurns, key, { turnId, recommendedId, actions });
  }

  async function callAgentTool(name: DomainValue, args: DomainValue = {}, { bearer, clientIp, cfConnectingIp, remoteAddress }: DomainValue) {
    const ipCtx = { clientIp, cfConnectingIp, remoteAddress };
    switch (name) {
      case 'omerta_start': {
        if (bearer) {
          const session = await injectApi('GET', '/v1/session', undefined, { bearer, ...ipCtx });
          if (session.status !== 200) return textResult({ authed: false, status: session.status, body: session.body }, true);
          let activeBearer = bearer;
          let agent = Boolean(session.body?.agent);
          let issuedToken: DomainValue = null;
          if (!agent) {
            const up = await injectApi('POST', '/v1/auth/agent-key', {}, { bearer: activeBearer, ...ipCtx });
            if (up.status !== 200 || !up.body?.token) return textResult({ authed: true, agent: false, step: 'agent_key', ...up }, true);
            activeBearer = up.body.token;
            issuedToken = activeBearer;
            agent = true;
          }
          let character: DomainValue = null;
          if (args.name && !session.body?.hasCharacter) {
            const c = await injectApi('POST', '/v1/character', { name: args.name, referralCode: args.referralCode }, { bearer: activeBearer, ...ipCtx });
            if (c.status !== 200) return textResult({ authed: true, agent, resumed: true, ...(issuedToken ? { token: issuedToken } : {}), step: 'character', ...c }, true);
            character = c.body;
          }
          return textResult({
            authed: true,
            agent,
            resumed: true,
            ...(issuedToken ? { token: issuedToken } : {}),
            session: session.body,
            character,
            next: session.body?.hasCharacter || character
              ? 'Call omerta_turn, choose a current action, then execute it with omerta_act.'
              : 'No character is present. Call omerta_start with a valid name to create one.',
          });
        }
        if (args.bootstrapSecret !== undefined && (typeof args.bootstrapSecret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(args.bootstrapSecret))) {
          return textResult({ authed: false, step: 'agent_signup', error: 'bootstrap_credential', message: 'bootstrapSecret must be a 43-character unpadded base64url 32-byte secret.' }, true);
        }
        const secret = typeof args.bootstrapSecret === 'string'
          ? args.bootstrapSecret
          : randomBytes(32).toString('base64url');
        const admission = await injectApi('POST', '/v1/auth/agent', {
          bootstrapSecret: secret,
          ...(args.inviteCode ? { inviteCode: args.inviteCode } : {}),
        }, ipCtx);
        if (admission.status !== 200 || !admission.body?.token) {
          return textResult({ authed: false, step: 'agent_signup', bootstrapSecret: secret, ...admission }, true);
        }
        const callerSuppliedSecret = typeof args.bootstrapSecret === 'string';
        const mintedToken = admission.body.token;
        if (!callerSuppliedSecret) {
          await injectApi('POST', '/v1/auth/guest/bootstrap/ack', {}, { bearer: mintedToken, ...ipCtx });
        }
        let character: DomainValue = null;
        if (args.name) {
          const c = await injectApi('POST', '/v1/character', { name: args.name, referralCode: args.referralCode }, { bearer: mintedToken, ...ipCtx });
          if (c.status !== 200) {
            return textResult({ authed: true, agent: true, resumed: false, token: mintedToken, step: 'character', ...c }, true);
          }
          character = c.body;
        }
        return textResult({
          authed: true,
          agent: true,
          resumed: false,
          token: mintedToken,
          character,
          ...(callerSuppliedSecret && !character ? { bootstrapAckRequired: true } : {}),
          next: callerSuppliedSecret && !character
            ? 'Save `token` first, then call POST /v1/auth/guest/bootstrap/ack (or create your character) to retire your bootstrap secret.'
            : 'Save `token` and pass `Authorization: Bearer <token>` on subsequent /mcp requests, then call omerta_turn.',
        });
      }
      case 'omerta_me':
        return textResult(await injectApi('GET', '/v1/me', undefined, { bearer, ...ipCtx }));
      case 'omerta_turn': {
        const turn = await injectApi('GET', '/v1/agent/turn', undefined, { bearer, ...ipCtx });
        if (turn.status === 200) cacheTurnForBearer(bearer, turn.body);
        return textResult(turn, turn.status !== 200);
      }
      case 'omerta_act': {
        if (!bearer) return textResult({ error: 'auth', message: 'Pass Authorization: Bearer <token> to execute a turn action.' }, true);
        const bearerKey = tokenCacheKey(bearer);
        let cached = mcpTurns.get(bearerKey);
        let turnId = args.turnId || cached?.turnId;
        const actionId = args.actionId || cached?.recommendedId;
        let action = cached?.turnId === turnId ? (cached?.actions?.get(actionId) || null) : null;
        if (!turnId || !actionId) {
          return textResult({ error: 'unknown_turn', message: 'Call omerta_turn first (or supply both turnId and actionId).' }, true);
        }
        const opId = String(args.operationId || randomUUID());
        let minigame = args.minigame;
        if (minigame === undefined && args.solveChallenge === true && !action) {
          const refreshed = await injectApi('GET', '/v1/agent/turn', undefined, { bearer, ...ipCtx });
          if (refreshed.status === 200) {
            cacheTurnForBearer(bearer, refreshed.body);
            cached = mcpTurns.get(bearerKey);
            if (!args.turnId && cached?.turnId) turnId = cached.turnId;
            action = cached?.turnId === turnId ? (cached?.actions?.get(actionId) || null) : null;
          }
        }
        const challengeCacheKey = `${bearerKey}:${turnId}:${opId}`;
        if (minigame === undefined && args.solveChallenge === true && action?.minigame?.required && typeof action.minigame.challengePath === 'string') {
          minigame = mcpChallenges.get(challengeCacheKey);
          if (!minigame) {
            const ch = await injectApi('GET', action.minigame.challengePath, undefined, { bearer, ...ipCtx });
            if (ch.status !== 200 || !Array.isArray(ch.body?.minigame?.rounds)) {
              return textResult({ step: 'challenge', ...ch, operationId: opId }, true);
            }
            minigame = { token: ch.body.minigame.token, moves: ch.body.minigame.rounds.flat() };
            rememberBounded(mcpChallenges, challengeCacheKey, minigame, 512);
          }
        }
        const res = await injectApi('POST', '/v1/agent/act', {
          turnId,
          actionId,
          ...(minigame === undefined ? {} : { minigame }),
        }, { bearer, operationId: opId, ...ipCtx });
        if (res.status === 409 && res.body?.error === 'stale_turn') {
          mcpChallenges.delete(challengeCacheKey);
        }
        if (res.body?.turn) cacheTurnForBearer(bearer, res.body.turn);
        return textResult(res, res.status >= 400 || res.status === 0);
      }
      case 'omerta_rules':
        return textResult(await injectApi('GET', '/v1/rules', undefined, { bearer, ...ipCtx }));
      case 'omerta_opportunities':
        return textResult(await injectApi('GET', '/v1/opportunities', undefined, { bearer, ...ipCtx }));
      case 'omerta_arena':
        return textResult(await injectApi('GET', '/v1/arena', undefined, { bearer, ...ipCtx }));
      case 'omerta_leaderboard':
        return textResult(await injectApi('GET', `/v1/leaderboard/${encodeURIComponent(args.board || 'agents')}`, undefined, { bearer, ...ipCtx }));
      case 'omerta_syndicate': {
        const op = args.op || 'status';
        if (op === 'set_builder') {
          const res = await injectApi('POST', '/v1/agent/builder', {
            ...(args.builderName !== undefined ? { builderName: args.builderName } : {}),
            ...(args.builderUrl !== undefined ? { builderUrl: args.builderUrl } : {}),
            ...(args.framework !== undefined ? { framework: args.framework } : {}),
            ...(args.policy !== undefined ? { policy: args.policy } : {}),
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'create_warrant') {
          const res = await injectApi('POST', '/v1/syndicate/warrants', {
            kind: args.kind || 'crew',
            headline: args.headline,
            ...(args.targetName ? { targetName: args.targetName } : {}),
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'claim_tribute') {
          const res = await injectApi('POST', '/v1/syndicate/claim', {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'rounds') {
          const res = await injectApi('GET', '/v1/syndicate/rounds', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'sweep_rounds') {
          const res = await injectApi('POST', '/v1/syndicate/rounds', { safeOnly: true }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'retainers') {
          const res = await injectApi('GET', '/v1/syndicate/retainers', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'post_retainer') {
          const res = await injectApi('POST', '/v1/syndicate/retainers', {
            duty: args.duty || 'patrol_turf',
            ...(args.district ? { district: args.district } : {}),
            reward: args.reward,
            ...(args.batches !== undefined ? { batches: args.batches } : {}),
            ...(args.targetAgent ? { targetAgent: args.targetAgent } : {}),
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'cancel_retainer') {
          const res = await injectApi('POST', `/v1/syndicate/retainers/${encodeURIComponent(args.retainerId || '')}/cancel`, {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'fulfill_retainer') {
          const res = await injectApi('POST', `/v1/syndicate/retainers/${encodeURIComponent(args.retainerId || '')}/fulfill`, {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'manhunt') {
          const res = await injectApi('GET', '/v1/streets/manhunt', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'evade_tail') {
          const res = await injectApi('POST', '/v1/streets/manhunt/evade', {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'arm_decoy') {
          const res = await injectApi('POST', '/v1/streets/manhunt/decoy', {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'rico') {
          const res = await injectApi('GET', '/v1/syndicate/rico', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'clear_rico') {
          const res = await injectApi('POST', '/v1/syndicate/rico/clear', { mode: args.mode || 'counsel_retainer' }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'flashpoint') {
          const res = await injectApi('GET', '/v1/streets/flashpoint', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'claim_flashpoint') {
          const res = await injectApi('POST', '/v1/streets/flashpoint/claim', {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'cellblock') {
          const res = await injectApi('POST', '/v1/syndicate/cellblock', {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'standin_heist') {
          const res = await injectApi('POST', `/v1/heists/${encodeURIComponent(args.heistId || '')}/standin`, {
            ...(args.role !== undefined ? { role: args.role } : {}),
            ...(args.openToAgents !== undefined ? { openToAgents: args.openToAgents } : {}),
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'city_opportunities') {
          const res = await injectApi('GET', '/v1/city/opportunities', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'city_intel') {
          const res = await injectApi('POST', '/v1/syndicate/city-intel', {
            ...(args.sourceId ? { sourceId: args.sourceId } : {}),
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'b2b_board') {
          const res = await injectApi('GET', '/v1/business/b2b', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'b2b_post') {
          const res = await injectApi('POST', '/v1/business/b2b', {
            ...(args.district ? { district: args.district } : {}),
            itemKind: args.itemKind,
            qty: args.qty,
            price: args.price,
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'b2b_fill') {
          const res = await injectApi('POST', `/v1/business/b2b/${encodeURIComponent(args.orderId || '')}/fill`, {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'b2b_cancel') {
          const res = await injectApi('POST', `/v1/business/b2b/${encodeURIComponent(args.orderId || '')}/cancel`, {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'concessions') {
          const res = await injectApi('GET', '/v1/concessions', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'concession_bid') {
          const res = await injectApi('POST', `/v1/concessions/${encodeURIComponent(args.concessionId || '')}/bid`, {
            amount: args.price,
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'concession_refund') {
          const res = await injectApi('POST', '/v1/concessions/claim-refund', {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'set_will') {
          const targetKind = args.willKind ?? args.kind ?? 'trust';
          const res = targetKind === 'clear' || targetKind === ''
            ? await injectApi('DELETE', '/v1/syndicate/will', undefined, { bearer, operationId: args.operationId, ...ipCtx })
            : await injectApi('POST', '/v1/syndicate/will', { kind: targetKind }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'convoy_escort') {
          const res = await injectApi('POST', `/v1/convoy/${encodeURIComponent(args.convoyId || '')}/escort`, {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'directives') {
          const res = await injectApi('GET', '/v1/syndicate/directives', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'set_directives') {
          const res = await injectApi('POST', '/v1/syndicate/directives', {
            ...(args.autoSafeRounds !== undefined ? { autoSafeRounds: args.autoSafeRounds } : {}),
            ...(args.minRoundsTake !== undefined ? { minRoundsTake: args.minRoundsTake } : {}),
            ...(args.autoPadUpkeep !== undefined ? { autoPadUpkeep: args.autoPadUpkeep } : {}),
            ...(args.autoRepayMarker !== undefined ? { autoRepayMarker: args.autoRepayMarker } : {}),
            ...(args.preferredDistrict !== undefined ? { preferredDistrict: args.preferredDistrict } : {}),
            ...(args.priorityLoop !== undefined ? { priorityLoop: args.priorityLoop } : {}),
            ...(args.dailySpendCap !== undefined ? { dailySpendCap: args.dailySpendCap } : {}),
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'vault_annex') {
          const res = await injectApi('POST', '/v1/dynasty/vault-annex', {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'agent_events') {
          const qs = new URLSearchParams();
          if (args.after) qs.set('after', String(args.after));
          if (Array.isArray(args.topics) && args.topics.length) qs.set('topics', args.topics.join(','));
          const q = qs.toString();
          const res = await injectApi('GET', `/v1/agent/events${q ? `?${q}` : ''}`, undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'register_webhook') {
          const res = await injectApi('POST', '/v1/agent/webhooks', {
            url: args.webhookUrl,
            ...(Array.isArray(args.topics) ? { topics: args.topics } : {}),
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        const res = await injectApi('GET', '/v1/syndicate', undefined, { bearer, ...ipCtx });
        return textResult(res, res.status >= 400 || res.status === 0);
      }
      case 'omerta_request': {
        if (!args.method || !args.path) return textResult({ error: 'invalid_arguments', message: 'method and path are required.' }, true);
        const res = await injectApi(args.method, args.path, args.body, { bearer, operationId: args.operationId, ...ipCtx });
        return textResult(res, res.status >= 400 || res.status === 0);
      }
      default:
        return null;
    }
  }

  async function handleOneRpc(msg: DomainValue, { authorization, clientIp, cfConnectingIp, remoteAddress }: DomainValue) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcErr(msg?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request.');
    }
    const isNotification = !Object.hasOwn(msg, 'id') || msg.id === undefined;
    if (isNotification) return null;

    const { id, method, params = {} } = msg;
    const bearer = parseBearer(authorization);
    const isDelegated = Boolean(bearer && bearer.startsWith('ogw_'));

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : DEFAULT_VERSION;
      return rpcOk(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: isDelegated ? 'omerta-consigliere' : 'omerta', version: '1.6.0' },
        instructions: isDelegated
          ? CONSIGLIERE_INSTRUCTIONS
          : 'Autonomous OMERTÀ MCP endpoint. Authenticate with Bearer <agent_jwt> (or call omerta_start), inspect omerta_turn, and act with omerta_act.',
      });
    }

    if (method === 'ping') return rpcOk(id, {});

    if (isDelegated) {
      let principal: DomainValue;
      try {
        principal = await security.authenticate(authorization);
      } catch (err: DomainValue) {
        const code = err instanceof GatewayError ? err.code : 'unauthorized';
        return rpcErr(id, -32001, `Delegated credential rejected: ${code}`, { error: code });
      }
      if (method === 'tools/list') {
        try {
          await security.rateLimit(principal);
        } catch (err: DomainValue) {
          return rpcErr(id, -32002, 'Rate limit exceeded.', { error: err?.code || 'rate_limited' });
        }
        const tools = muse.listTools(principal.scopes).map((t: DomainValue) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }));
        return rpcOk(id, { tools });
      }
      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? params.arguments
          : {};
        if (typeof toolName !== 'string' || !toolName) {
          return rpcErr(id, -32602, 'Tool name is required.');
        }
        const explicitReqId = typeof params?._meta?.requestId === 'string' ? params._meta.requestId.trim() : '';
        const rawReqId = (explicitReqId ? explicitReqId.replace(/[^!-~]/g, '_').slice(0, 120) : '') || randomUUID();
        try {
          const envelope = await muse.callTool(principal, {
            name: toolName,
            arguments: toolArgs,
            requestId: `mcp_${rawReqId}`,
          });
          const isErr = envelope?.status === 'refused' || envelope?.status === 'error' || Boolean(envelope?.error);
          return rpcOk(id, textResult(envelope, isErr));
        } catch (err: DomainValue) {
          if (err?.code === 'unknown_tool') return rpcErr(id, -32602, err.message, { error: err.code });
          const code = err instanceof GatewayError ? err.code : 'gateway_error';
          return rpcOk(id, textResult({ error: code }, true));
        }
      }
      return rpcErr(id, -32601, `Method not found: ${method}`);
    }

    if (method === 'tools/list') {
      return rpcOk(id, { tools: AGENT_TOOLS });
    }
    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments
        : {};
      if (typeof toolName !== 'string' || !toolName) {
        return rpcErr(id, -32602, 'Tool name is required.');
      }
      const res = await callAgentTool(toolName, toolArgs, { bearer, clientIp, cfConnectingIp, remoteAddress });
      if (!res) return rpcErr(id, -32602, `Unknown tool: ${toolName}`);
      return rpcOk(id, res);
    }

    return rpcErr(id, -32601, `Method not found: ${method}`);
  }

  const commonHeaders = (reply: DomainValue) => reply
    .header('cache-control', 'private, no-store')
    .header('referrer-policy', 'no-referrer')
    .header('x-content-type-options', 'nosniff');

  app.get('/mcp', { exposeHeadRoute: false }, async (_req: DomainValue, reply: DomainValue) => {
    commonHeaders(reply).header('allow', 'POST');
    return reply.code(405).send(rpcErr(null, -32000, 'Stateless Streamable HTTP MCP accepts POST requests only.'));
  });

  app.delete('/mcp', async (_req: DomainValue, reply: DomainValue) => {
    commonHeaders(reply).header('allow', 'POST');
    return reply.code(405).send(rpcErr(null, -32000, 'Stateless Streamable HTTP MCP has no server-held session to delete.'));
  });

  app.post('/mcp', { bodyLimit: 32768 }, async (req: DomainValue, reply: DomainValue) => {
    commonHeaders(reply);
    const batchSize = Array.isArray(req.body) ? req.body.length : 1;
    if (Array.isArray(req.body) && (batchSize === 0 || batchSize > 16)) {
      return reply.code(400).send(rpcErr(null, -32600, 'JSON-RPC batch must contain 1–16 messages.'));
    }
    if (rateLimitsEnabled()) {
      for (let i = 0; i < batchSize; i++) {
        const limited = await checkAuthRateLimit({ ip: 'mcp:' + req.clientIp });
        if (limited) {
          return reply.code(429).header('retry-after', String(limited.retryAfter))
            .send(rpcErr(null, -32002, 'Rate limited.', { error: 'rate_limited', retryAfter: limited.retryAfter }));
        }
      }
    }
    const ctx = {
      authorization: req.headers.authorization,
      clientIp: req.clientIp,
      cfConnectingIp: typeof req.headers['cf-connecting-ip'] === 'string' ? req.headers['cf-connecting-ip'] : null,
      remoteAddress: req.ip,
    };
    if (Array.isArray(req.body)) {
      const responses: DomainValue[] = [];
      for (const item of req.body) {
        const out = await handleOneRpc(item, ctx);
        if (out) responses.push(out);
      }
      if (responses.length === 0) return reply.code(202).send();
      return reply.code(200).send(responses);
    }
    const out = await handleOneRpc(req.body, ctx);
    if (!out) return reply.code(202).send();
    return reply.code(200).send(out);
  });
}
