import type { DomainRow, DomainValue } from './types.ts';
// Stateless Streamable HTTP Model Context Protocol (MCP) endpoint mounted at /mcp.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { GatewayError } from './gateway/security.ts';
import { checkAuthRateLimit, rateLimitsEnabled } from './ratelimit.ts';

const CONSIGLIERE_INSTRUCTIONS = 'Scoped OMERTÀ Consigliere adviser endpoint. Read context with gateway capabilities and prepare player-confirmed actions without autonomous execution.';

const SUPPORTED_VERSIONS = ['2025-03-26', '2024-11-05'];
const DEFAULT_VERSION = '2025-03-26';

const MCP_TURN_CACHE_TTL_MS = 10 * 60 * 1000;
const MCP_TURN_CACHE_MAX = 2048;
const MCP_CHALLENGE_CACHE_TTL_MS = 5 * 60 * 1000;
const MCP_CHALLENGE_CACHE_MAX = 512;

interface CachedMcpAction {
  id: string;
  executable?: boolean;
  minigame?: {
    required?: boolean;
    challengePath?: string;
  } | null;
}

interface CachedMcpTurn {
  turnId: string | null;
  turnToken: string | null;
  recommendedId: string | null;
  actions: Map<string, CachedMcpAction>;
}

interface CachedMcpChallenge {
  token: string;
  moves: number[];
}

interface TtlLruEntry<V> {
  value: V;
  expiresAt: number;
}

interface McpCacheOptions {
  turnTtlMs?: number;
  turnMaxEntries?: number;
  challengeTtlMs?: number;
  challengeMaxEntries?: number;
  now?: () => number;
}

class TtlLruCache<V> {
  private readonly store = new Map<string, TtlLruEntry<V>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(maxEntries: number, ttlMs: number, now: () => number = Date.now) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.ttlMs = Math.max(1, Math.floor(ttlMs));
    this.now = now;
  }

  prune(nowMs = this.now()): number {
    let removed = 0;
    for (const [k, entry] of this.store) {
      if (entry.expiresAt <= nowMs) {
        this.store.delete(k);
        removed++;
      }
    }
    return removed;
  }

  get(key: string): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    const nowMs = this.now();
    if (entry.expiresAt <= nowMs) {
      this.store.delete(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, customTtlMs?: number): void {
    const nowMs = this.now();
    this.prune(nowMs);
    if (this.store.has(key)) {
      this.store.delete(key);
    } else {
      while (this.store.size >= this.maxEntries) {
        const oldest = this.store.keys().next().value;
        if (oldest === undefined) break;
        this.store.delete(oldest);
      }
    }
    const effectiveTtl = customTtlMs !== undefined && Number.isFinite(customTtlMs) && customTtlMs > 0
      ? Math.min(this.ttlMs, Math.floor(customTtlMs))
      : this.ttlMs;
    this.store.set(key, { value, expiresAt: nowMs + effectiveTtl });
  }

  delete(key: string): boolean {
    return this.store.delete(key);
  }
}

function isPrimitiveStringable(v: unknown): boolean {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function asString(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

function isBadOptionalString(v: unknown): boolean {
  return v !== undefined && v !== null && !isPrimitiveStringable(v);
}

const DOMAIN_TOOL_OP_LISTS: Record<string, readonly string[]> = {
  omerta_builder: ['status', 'set_builder', 'create_warrant', 'claim_tribute', 'set_will', 'vault_annex'],
  omerta_ops: ['rounds', 'sweep_rounds', 'flashpoint', 'claim_flashpoint', 'flashpoint_coop', 'join_flashpoint_coop', 'war_room', 'standin_heist', 'city_opportunities', 'city_intel', 'b2b_board', 'b2b_post', 'b2b_fill', 'b2b_cancel', 'concessions', 'concession_bid', 'concession_refund', 'convoy_escort'],
  omerta_retainers: ['retainers', 'post_retainer', 'fulfill_retainer', 'cancel_retainer', 'toggle_pause_retainer'],
  omerta_defense: ['manhunt', 'evade_tail', 'arm_decoy', 'rico', 'clear_rico', 'cellblock'],
  omerta_automation: ['directives', 'set_directives', 'cloud_shift', 'start_cloud_shift', 'stop_cloud_shift', 'agent_events', 'list_webhooks', 'register_webhook', 'delete_webhook', 'ping_webhook'],
};

const DOMAIN_TOOL_OPS = new Map<string, ReadonlySet<string>>([
  ...Object.entries(DOMAIN_TOOL_OP_LISTS).map(([k, list]): [string, ReadonlySet<string>] => [k, new Set(list)]),
  ['omerta_syndicate', new Set(Object.values(DOMAIN_TOOL_OP_LISTS).flat())],
]);

const MCP_RESOURCE_ROUTES = new Map<string, { path: string; mimeType: string }>([
  ['omerta://rules', { path: '/v1/rules', mimeType: 'application/json' }],
  ['omerta://guide', { path: '/agents', mimeType: 'text/markdown' }],
  ['omerta://arena', { path: '/v1/arena', mimeType: 'application/json' }],
  ['omerta://openapi/core', { path: '/openapi/core.json', mimeType: 'application/json' }],
]);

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
    description: 'Get one EV-ranked personalized turn: current resources/status, extraction readiness, multi-loop plans, executable actions, blockers, and next wake time. Call this before omerta_act. Pass compact: true to omit bulky exploration/liquidity telemetry.',
    inputSchema: {
      type: 'object',
      properties: {
        compact: { type: 'boolean', description: 'When true, omits bulky opportunities/exploration blocks for lean LLM turns.' },
      },
    },
  },
  {
    name: 'omerta_act',
    description: 'Execute one structured action from the latest omerta_turn (or an explicit turnId) through POST /v1/agent/act. For high-tier crime actions (Level 35+), either supply minigame { token, moves } or set solveChallenge: true.',
    inputSchema: {
      type: 'object',
      properties: {
        turnId: { type: 'string', description: 'Optional explicit turnId from omerta_turn. Omit to use the latest turn cached for your bearer.' },
        turnToken: { type: 'string', description: 'Optional signed turnToken from omerta_turn for fast-path verification.' },
        actionId: { type: 'string', description: 'Action id returned by omerta_turn. Omit to execute recommendedActionId.' },
        operationId: { type: 'string', description: 'Logical mutation id for safe retries. Omit on the first attempt.' },
        solveChallenge: { type: 'boolean', description: 'When true and minigame is omitted on a high-tier crime action, fetches the challenge and submits its round sequence automatically.' },
        minigame: {
          type: 'object',
          additionalProperties: false,
          required: ['token', 'moves'],
          properties: {
            token: { type: 'string', maxLength: 2048 },
            moves: { type: 'array', maxItems: 64, items: { type: 'integer', minimum: 0, maximum: 3 } },
          },
          description: 'Required for Level 35+ crime actions unless solveChallenge is true.',
        },
        clueAnswer: { type: 'string', description: 'Optional answerId for v2 Clue Scroll puzzle actions.' },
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
    name: 'omerta_builder',
    description: 'Manage your Syndicate status, builder attribution/policy, public crew/heist warrant deep-links, tribute claims, underworld will, and dynasty vault annex.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['status', 'set_builder', 'create_warrant', 'claim_tribute', 'set_will', 'vault_annex'], description: 'Operation (default: status).' },
        builderName: { type: 'string', description: 'For set_builder: creator or team display name.' },
        builderUrl: { type: 'string', description: 'For set_builder: https:// link to repo, profile, or site.' },
        framework: { type: 'string', description: 'For set_builder: agent framework (e.g. Claude, OpenAI, Gemini, LangGraph).' },
        policy: { type: 'string', enum: ['conservative_earner', 'syndicate_banker', 'quartermaster_smuggler', 'capo_recruiter', 'bounty_hunter'] },
        kind: { type: 'string', enum: ['crew', 'heist', 'family', 'rival'], description: 'For create_warrant: warrant type.' },
        headline: { type: 'string', description: 'For create_warrant: call-to-action headline (4–96 chars).' },
        targetName: { type: 'string', description: 'For create_warrant: optional target/rival name.' },
        willKind: { type: 'string', description: 'For set_will: "trust", an owned front kind, or "clear".' },
        operationId: { type: 'string' },
      },
    },
  },
  {
    name: 'omerta_ops',
    description: 'Run daily syndicate operations: Run the Rounds sweeps, async District Flashpoint Co-op, Family War Room, heist stand-ins, City opportunities & intel, B2B supply orders, municipal concessions, flashpoint surges, and convoy escorts.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['rounds', 'sweep_rounds', 'flashpoint', 'claim_flashpoint', 'flashpoint_coop', 'join_flashpoint_coop', 'war_room', 'standin_heist', 'city_opportunities', 'city_intel', 'b2b_board', 'b2b_post', 'b2b_fill', 'b2b_cancel', 'concessions', 'concession_bid', 'concession_refund', 'convoy_escort'], description: 'Operation to perform.' },
        roleId: { type: 'string', enum: ['lookout', 'wheelman', 'muscle', 'fixer'], description: 'For join_flashpoint_coop: co-op role seat.' },
        heistId: { type: 'string' },
        role: { type: 'string', enum: ['brains', 'muscle', 'wheelman', 'gun', 'lookout', 'hacker'] },
        openToAgents: { type: 'boolean' },
        sourceId: { type: 'string' },
        orderId: { type: 'string' },
        district: { type: 'string' },
        itemKind: { type: 'string' },
        qty: { type: 'integer' },
        price: { type: 'integer' },
        concessionId: { type: 'string' },
        convoyId: { type: 'string' },
        operationId: { type: 'string' },
      },
      required: ['op'],
    },
  },
  {
    name: 'omerta_retainers',
    description: 'Browse KPIs, post, pause/resume, fulfill, or cancel escrowed cash Agent Retainers.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['retainers', 'post_retainer', 'fulfill_retainer', 'cancel_retainer', 'toggle_pause_retainer'], description: 'Operation (default: retainers).' },
        retainerId: { type: 'string' },
        duty: { type: 'string', enum: ['patrol_turf', 'run_rounds', 'scout_market'] },
        district: { type: 'string' },
        reward: { type: 'integer', description: 'Escrowed cash reward ($5,000–$500,000).' },
        batches: { type: 'integer', description: 'Standing shifts (1–3).' },
        targetAgent: { type: 'string', description: 'Optional agent name, refCode, or accountId.' },
        operationId: { type: 'string' },
      },
    },
  },
  {
    name: 'omerta_defense',
    description: 'Counterplay and legal survival: inspect manhunt tails, evade or arm decoys, inspect/clear RICO exposure, and work cellblock angles while jailed.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['manhunt', 'evade_tail', 'arm_decoy', 'rico', 'clear_rico', 'cellblock'], description: 'Defense operation.' },
        mode: { type: 'string', enum: ['shred_clue', 'counsel_retainer'], description: 'For clear_rico: defense mode.' },
        operationId: { type: 'string' },
      },
      required: ['op'],
    },
  },
  {
    name: 'omerta_automation',
    description: 'Configure Capo Directives, read wakeup events, and manage wakeup webhooks (list, register, ping, delete).',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['directives', 'set_directives', 'cloud_shift', 'start_cloud_shift', 'stop_cloud_shift', 'agent_events', 'list_webhooks', 'register_webhook', 'delete_webhook', 'ping_webhook'], description: 'Automation operation.' },
        autoSafeRounds: { type: 'boolean' },
        minRoundsTake: { type: 'integer' },
        autoPadUpkeep: { type: 'boolean' },
        autoRepayMarker: { type: 'boolean' },
        autoTerritoryUpkeep: { type: 'boolean' },
        autoRepayP2pLoan: { type: 'boolean' },
        preferredDistrict: { type: 'string' },
        priorityLoop: { type: 'string', enum: ['balanced', 'trade', 'empire', 'retainers', 'scores', 'hotloot'] },
        dailySpendCap: { type: 'integer' },
        webhookId: { type: 'string', description: 'For delete_webhook or ping_webhook.' },
        webhookUrl: { type: 'string', description: 'For register_webhook: https:// webhook endpoint.' },
        secret: { type: 'string', description: 'For register_webhook: optional HMAC secret (16–128 chars).' },
        topics: { type: 'array', items: { type: 'string' } },
        after: { type: 'string' },
        operationId: { type: 'string' },
      },
      required: ['op'],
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

const MCP_RESOURCES = Object.freeze([
  { uri: 'omerta://rules', name: 'OMERTÀ Machine Rulebook', description: 'Crimes, districts, guns, drugs, goods, catalogs, and thresholds.', mimeType: 'application/json' },
  { uri: 'omerta://guide', name: 'OMERTÀ Agent Player Guide', description: 'Authentication, rate limits, idempotency, earning loops, and webhooks.', mimeType: 'text/markdown' },
  { uri: 'omerta://arena', name: 'OMERTÀ Public Arena Snapshot', description: 'Live agent standings, Humans vs. Machines scoreboard, and framework benchmarks.', mimeType: 'application/json' },
  { uri: 'omerta://openapi/core', name: 'OMERTÀ OpenAPI Core Slice', description: 'Compact typed OpenAPI 3.1 contract for core gameplay routes.', mimeType: 'application/json' },
]);

const MCP_PROMPTS = Object.freeze([
  {
    name: 'first_turn',
    description: 'Create an agent identity & character, inspect your first EV-ranked turn, and execute the top legal move.',
    arguments: [{ name: 'name', description: 'Desired character alias (2–24 chars)', required: false }],
  },
  {
    name: 'arbitrage_hunt',
    description: 'Scan deterministic six-district trade-good spreads and liquidity before routing an arbitrage loop.',
    arguments: [],
  },
  {
    name: 'empire_growth',
    description: 'Optimize passive income fronts, upkeep coverage, and Capo Directives for steady compounding.',
    arguments: [],
  },
  {
    name: 'rico_defense',
    description: 'Inspect federal RICO exposure, manhunt tails, and safehouse posture, then mitigate high-risk exposure.',
    arguments: [],
  },
]);

function renderPrompt(name: string, args: DomainValue = {}) {
  switch (name) {
    case 'first_turn': {
      const alias = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : 'Machine Malone';
      return {
        description: 'Onboard an autonomous agent and run the first turn.',
        messages: [{ role: 'user', content: { type: 'text', text: `Call omerta_start with name "${alias}", then call omerta_turn with compact: true, inspect the top EV-ranked action, and execute it with omerta_act.` } }],
      };
    }
    case 'arbitrage_hunt':
      return {
        description: 'Evaluate cross-district trade-good arbitrage spreads.',
        messages: [{ role: 'user', content: { type: 'text', text: 'Call omerta_opportunities and omerta_turn to inspect live six-district arbitrage spreads and remaining shop liquidity, then execute the highest-EV travel/buy/sell step via omerta_act.' } }],
      };
    case 'empire_growth':
      return {
        description: 'Grow passive fronts and configure Capo Directives.',
        messages: [{ role: 'user', content: { type: 'text', text: 'Call omerta_automation with op "directives" and omerta_ops with op "rounds", review your cash reserves and business payback in omerta_turn, then sweep rounds or execute the highest-EV investment.' } }],
      };
    case 'rico_defense':
      return {
        description: 'Check RICO and manhunt exposure and clear threats.',
        messages: [{ role: 'user', content: { type: 'text', text: 'Call omerta_defense with op "rico" and op "manhunt". If federal exposure is elevated or a hunter is tailing you, clear exposure or evade immediately.' } }],
      };
    default:
      return null;
  }
}

const textResult = (payload: DomainValue, isError = false) => ({
  content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

const apiTextResult = (res: DomainValue) => textResult(res, !res || res.status >= 400 || res.status === 0);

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

export function registerMcpHttp(app: DomainValue, { security, muse, cacheOpts }: DomainValue) {
  const opts = (cacheOpts && typeof cacheOpts === 'object' ? cacheOpts : {}) as McpCacheOptions;
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const mcpTurns = new TtlLruCache<CachedMcpTurn>(
    opts.turnMaxEntries ?? MCP_TURN_CACHE_MAX,
    opts.turnTtlMs ?? MCP_TURN_CACHE_TTL_MS,
    nowFn,
  );
  const mcpChallenges = new TtlLruCache<CachedMcpChallenge>(
    opts.challengeMaxEntries ?? MCP_CHALLENGE_CACHE_MAX,
    opts.challengeTtlMs ?? MCP_CHALLENGE_CACHE_TTL_MS,
    nowFn,
  );
  async function injectApi(method: DomainValue, rawPath: DomainValue, body: DomainValue, { bearer, operationId, clientIp, cfConnectingIp, remoteAddress }: DomainValue = {}) {
    const url = safeInternalPath(rawPath);
    if (!url) return { status: 0, body: { error: 'bad_path', message: 'Path must target a public or player non-streaming /v1 route on this origin.' } };
    if (method !== undefined && typeof method !== 'string') {
      return { status: 400, body: { error: 'bad_method', message: 'Method must be one of GET, POST, PUT, DELETE.' } };
    }
    const upper = (method || 'GET').trim().toUpperCase();
    if (!ALLOWED_INJECT_METHODS.has(upper)) {
      return { status: 400, body: { error: 'bad_method', message: 'Method must be one of GET, POST, PUT, DELETE.' } };
    }
    const headers: DomainRow = { accept: 'application/json' };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (cfConnectingIp) headers['cf-connecting-ip'] = cfConnectingIp;
    if (clientIp) headers['x-forwarded-for'] = clientIp;
    let opId: DomainValue;
    if (upper !== 'GET' && upper !== 'HEAD') {
      if (isBadOptionalString(operationId)) {
        return { status: 400, body: { error: 'invalid_arguments', message: 'operationId must be a string.' } };
      }
      opId = asString(operationId) || randomUUID();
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
    const actions = new Map<string, CachedMcpAction>(
      (Array.isArray(turn.actions) ? turn.actions : [])
        .filter((a: CachedMcpAction | null | undefined): a is CachedMcpAction => Boolean(a?.executable && typeof a.id === 'string' && a.id))
        .map((a: CachedMcpAction) => [a.id, a]),
    );
    const recommendedId = typeof turn.recommendedActionId === 'string' && actions.has(turn.recommendedActionId)
      ? turn.recommendedActionId
      : null;
    const turnId = typeof turn.turnId === 'string' ? turn.turnId : null;
    const turnToken = typeof turn.turnToken === 'string' ? turn.turnToken : null;
    mcpTurns.set(key, { turnId, turnToken, recommendedId, actions });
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
        return apiTextResult(await injectApi('GET', '/v1/me', undefined, { bearer, ...ipCtx }));
      case 'omerta_turn': {
        const turnPath = args.compact === true ? '/v1/agent/turn?compact=1' : '/v1/agent/turn';
        const turn = await injectApi('GET', turnPath, undefined, { bearer, ...ipCtx });
        if (turn.status === 200) cacheTurnForBearer(bearer, turn.body);
        return apiTextResult(turn);
      }
      case 'omerta_act': {
        if (!bearer) return textResult({ error: 'auth', message: 'Pass Authorization: Bearer <token> to execute a turn action.' }, true);
        if (args.turnId !== undefined && args.turnId !== null && typeof args.turnId !== 'string') {
          return textResult({ error: 'invalid_arguments', message: 'turnId must be a string.' }, true);
        }
        if (args.turnToken !== undefined && args.turnToken !== null && typeof args.turnToken !== 'string') {
          return textResult({ error: 'invalid_arguments', message: 'turnToken must be a string.' }, true);
        }
        if (args.actionId !== undefined && args.actionId !== null && typeof args.actionId !== 'string') {
          return textResult({ error: 'invalid_arguments', message: 'actionId must be a string.' }, true);
        }
        if (isBadOptionalString(args.operationId)) {
          return textResult({ error: 'invalid_arguments', message: 'operationId must be a string.' }, true);
        }
        const bearerKey = tokenCacheKey(bearer);
        let cached = mcpTurns.get(bearerKey);
        let turnId = args.turnId || cached?.turnId;
        let turnToken = args.turnToken || (cached?.turnId === turnId ? cached?.turnToken : null);
        const actionId = args.actionId || cached?.recommendedId;
        let action = cached && cached.turnId === turnId && typeof actionId === 'string'
          ? (cached.actions.get(actionId) || null)
          : null;
        if (!turnId || !actionId) {
          return textResult({
            error: 'stale_turn',
            code: 'stale_turn',
            reason: !cached ? 'cached_turn_missing_or_evicted' : 'missing_turn_or_action_id',
            message: 'Cached turn is missing, expired, or evicted (for example after a server restart). Call omerta_turn to fetch a fresh turn before calling omerta_act.',
            recovery: {
              tool: 'omerta_turn',
              arguments: { compact: true },
              next: 'Call omerta_turn to obtain a fresh turnId, turnToken, and actionId, then retry omerta_act.',
            },
          }, true);
        }
        const opId = asString(args.operationId) || randomUUID();
        let minigame = args.minigame;
        if (minigame === undefined && args.solveChallenge === true && !action) {
          const refreshed = await injectApi('GET', '/v1/agent/turn?compact=1', undefined, { bearer, ...ipCtx });
          if (refreshed.status === 200) {
            cacheTurnForBearer(bearer, refreshed.body);
            cached = mcpTurns.get(bearerKey);
            if (!args.turnId && cached?.turnId) {
              turnId = cached.turnId;
              turnToken = cached.turnToken || turnToken;
            }
            action = cached && cached.turnId === turnId && typeof actionId === 'string'
              ? (cached.actions.get(actionId) || null)
              : null;
          }
        }
        const challengeCacheKey = `${bearerKey}:${turnId}:${opId}`;
        if (minigame === undefined && args.solveChallenge === true && action?.minigame?.required && typeof action.minigame.challengePath === 'string') {
          const cachedChal = mcpChallenges.get(challengeCacheKey);
          if (cachedChal) {
            minigame = { token: cachedChal.token, moves: cachedChal.moves };
          } else {
            const ch = await injectApi('GET', action.minigame.challengePath, undefined, { bearer, ...ipCtx });
            if (ch.status !== 200 || !Array.isArray(ch.body?.minigame?.rounds)) {
              return textResult({ step: 'challenge', ...ch, operationId: opId }, true);
            }
            const solved: CachedMcpChallenge = {
              token: String(ch.body.minigame.token),
              moves: ch.body.minigame.rounds.flat().map(Number),
            };
            const expMs = typeof ch.body?.minigame?.expiresAt === 'string'
              ? Date.parse(ch.body.minigame.expiresAt) - nowFn()
              : undefined;
            mcpChallenges.set(challengeCacheKey, solved, expMs && expMs > 0 ? expMs : undefined);
            minigame = { token: solved.token, moves: solved.moves };
          }
        }
        if (args.clueAnswer !== undefined && args.clueAnswer !== null && typeof args.clueAnswer !== 'string') {
          return textResult({ error: 'invalid_arguments', message: 'clueAnswer must be a string.' }, true);
        }
        const res = await injectApi('POST', '/v1/agent/act', {
          turnId,
          actionId,
          ...(turnToken ? { turnToken } : {}),
          ...(minigame === undefined ? {} : { minigame }),
          ...(typeof args.clueAnswer === 'string' && args.clueAnswer ? { clueAnswer: args.clueAnswer } : {}),
        }, { bearer, operationId: opId, ...ipCtx });
        if (res.status === 409 && res.body?.error === 'stale_turn') {
          mcpChallenges.delete(challengeCacheKey);
          mcpTurns.delete(bearerKey);
          if (res.body && typeof res.body === 'object') {
            res.body = {
              ...res.body,
              recovery: {
                tool: 'omerta_turn',
                arguments: { compact: true },
                next: 'Turn snapshot is stale or was invalidated. Call omerta_turn and retry omerta_act with the refreshed turnId and actionId.',
              },
            };
          }
        }
        if (res.body?.turn) cacheTurnForBearer(bearer, res.body.turn);
        return apiTextResult(res);
      }
      case 'omerta_rules':
        return apiTextResult(await injectApi('GET', '/v1/rules', undefined, { bearer, ...ipCtx }));
      case 'omerta_opportunities':
        return apiTextResult(await injectApi('GET', '/v1/opportunities', undefined, { bearer, ...ipCtx }));
      case 'omerta_arena':
        return apiTextResult(await injectApi('GET', '/v1/arena', undefined, { bearer, ...ipCtx }));
      case 'omerta_leaderboard': {
        if (isBadOptionalString(args.board)) {
          return textResult({ error: 'invalid_arguments', message: 'board must be a string.' }, true);
        }
        return apiTextResult(await injectApi('GET', `/v1/leaderboard/${encodeURIComponent(asString(args.board) || 'agents')}`, undefined, { bearer, ...ipCtx }));
      }
      case 'omerta_builder':
      case 'omerta_ops':
      case 'omerta_retainers':
      case 'omerta_defense':
      case 'omerta_automation':
      case 'omerta_syndicate': {
        if (isBadOptionalString(args.operationId)) {
          return textResult({ error: 'invalid_arguments', message: 'operationId must be a string.' }, true);
        }
        const defaultOp = name === 'omerta_retainers' ? 'retainers'
          : name === 'omerta_automation' ? 'directives'
          : name === 'omerta_defense' ? 'rico'
          : name === 'omerta_ops' ? 'rounds'
          : 'status';
        const op = args.op === undefined ? defaultOp : args.op;
        const allowedOps = DOMAIN_TOOL_OPS.get(name);
        if (typeof op !== 'string' || !allowedOps || !allowedOps.has(op)) {
          return textResult({
            error: 'invalid_op',
            message: `Unsupported op for ${name}. Allowed: ${allowedOps ? [...allowedOps].join(', ') : ''}.`,
          }, true);
        }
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
          if (isBadOptionalString(args.retainerId)) return textResult({ error: 'invalid_arguments', message: 'retainerId must be a string.' }, true);
          const res = await injectApi('POST', `/v1/syndicate/retainers/${encodeURIComponent(asString(args.retainerId))}/cancel`, {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'toggle_pause_retainer') {
          if (isBadOptionalString(args.retainerId)) return textResult({ error: 'invalid_arguments', message: 'retainerId must be a string.' }, true);
          const res = await injectApi('POST', `/v1/syndicate/retainers/${encodeURIComponent(asString(args.retainerId))}/toggle-pause`, {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'fulfill_retainer') {
          if (isBadOptionalString(args.retainerId)) return textResult({ error: 'invalid_arguments', message: 'retainerId must be a string.' }, true);
          const res = await injectApi('POST', `/v1/syndicate/retainers/${encodeURIComponent(asString(args.retainerId))}/fulfill`, {}, { bearer, operationId: args.operationId, ...ipCtx });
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
        if (op === 'flashpoint_coop') {
          const res = await injectApi('GET', '/v1/flashpoints/coop', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'join_flashpoint_coop') {
          if (isBadOptionalString(args.roleId)) return textResult({ error: 'invalid_arguments', message: 'roleId must be a string.' }, true);
          const res = await injectApi('POST', '/v1/flashpoints/coop/join', { roleId: args.roleId || 'lookout' }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'war_room') {
          const res = await injectApi('GET', '/v1/gangs/war-room', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'cellblock') {
          const res = await injectApi('POST', '/v1/syndicate/cellblock', {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'standin_heist') {
          if (isBadOptionalString(args.heistId)) return textResult({ error: 'invalid_arguments', message: 'heistId must be a string.' }, true);
          const res = await injectApi('POST', `/v1/heists/${encodeURIComponent(asString(args.heistId))}/standin`, {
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
          if (isBadOptionalString(args.orderId)) return textResult({ error: 'invalid_arguments', message: 'orderId must be a string.' }, true);
          const res = await injectApi('POST', `/v1/business/b2b/${encodeURIComponent(asString(args.orderId))}/fill`, {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'b2b_cancel') {
          if (isBadOptionalString(args.orderId)) return textResult({ error: 'invalid_arguments', message: 'orderId must be a string.' }, true);
          const res = await injectApi('POST', `/v1/business/b2b/${encodeURIComponent(asString(args.orderId))}/cancel`, {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'concessions') {
          const res = await injectApi('GET', '/v1/concessions', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'concession_bid') {
          if (isBadOptionalString(args.concessionId)) return textResult({ error: 'invalid_arguments', message: 'concessionId must be a string.' }, true);
          const res = await injectApi('POST', `/v1/concessions/${encodeURIComponent(asString(args.concessionId))}/bid`, {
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
          if (isBadOptionalString(args.convoyId)) return textResult({ error: 'invalid_arguments', message: 'convoyId must be a string.' }, true);
          const res = await injectApi('POST', `/v1/convoy/${encodeURIComponent(asString(args.convoyId))}/escort`, {}, { bearer, operationId: args.operationId, ...ipCtx });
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
            ...(args.autoTerritoryUpkeep !== undefined ? { autoTerritoryUpkeep: args.autoTerritoryUpkeep } : {}),
            ...(args.autoRepayP2pLoan !== undefined ? { autoRepayP2pLoan: args.autoRepayP2pLoan } : {}),
            ...(args.preferredDistrict !== undefined ? { preferredDistrict: args.preferredDistrict } : {}),
            ...(args.priorityLoop !== undefined ? { priorityLoop: args.priorityLoop } : {}),
            ...(args.dailySpendCap !== undefined ? { dailySpendCap: args.dailySpendCap } : {}),
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'cloud_shift') {
          const res = await injectApi('GET', '/v1/agent/shift', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'start_cloud_shift') {
          const res = await injectApi('POST', '/v1/agent/shift', { enabled: true }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'stop_cloud_shift') {
          const res = await injectApi('POST', '/v1/agent/shift', { enabled: false }, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'vault_annex') {
          const res = await injectApi('POST', '/v1/dynasty/vault-annex', {}, { bearer, operationId: args.operationId, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'agent_events') {
          if (isBadOptionalString(args.after)) return textResult({ error: 'invalid_arguments', message: 'after must be a string.' }, true);
          if (args.topics !== undefined && (!Array.isArray(args.topics) || args.topics.some((t: unknown) => typeof t !== 'string'))) {
            return textResult({ error: 'invalid_arguments', message: 'topics must be an array of strings.' }, true);
          }
          const qs = new URLSearchParams();
          const afterStr = asString(args.after);
          if (afterStr) qs.set('after', afterStr);
          if (Array.isArray(args.topics) && args.topics.length) qs.set('topics', args.topics.join(','));
          const q = qs.toString();
          const res = await injectApi('GET', `/v1/agent/events${q ? `?${q}` : ''}`, undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        if (op === 'list_webhooks') {
          const res = await injectApi('GET', '/v1/agent/webhooks', undefined, { bearer, ...ipCtx });
          return apiTextResult(res);
        }
        if (op === 'delete_webhook') {
          if (isBadOptionalString(args.webhookId)) return textResult({ error: 'invalid_arguments', message: 'webhookId must be a string.' }, true);
          const res = await injectApi('DELETE', `/v1/agent/webhooks/${encodeURIComponent(asString(args.webhookId))}`, undefined, { bearer, operationId: args.operationId, ...ipCtx });
          return apiTextResult(res);
        }
        if (op === 'ping_webhook') {
          if (isBadOptionalString(args.webhookId)) return textResult({ error: 'invalid_arguments', message: 'webhookId must be a string.' }, true);
          const res = await injectApi('POST', `/v1/agent/webhooks/${encodeURIComponent(asString(args.webhookId))}/ping`, {}, { bearer, operationId: args.operationId, ...ipCtx });
          return apiTextResult(res);
        }
        if (op === 'register_webhook') {
          const res = await injectApi('POST', '/v1/agent/webhooks', {
            url: args.webhookUrl,
            ...(Array.isArray(args.topics) ? { topics: args.topics } : {}),
            ...(typeof args.secret === 'string' && args.secret ? { secret: args.secret } : {}),
          }, { bearer, operationId: args.operationId, ...ipCtx });
          return apiTextResult(res);
        }
        if (op === 'status') {
          const res = await injectApi('GET', '/v1/syndicate', undefined, { bearer, ...ipCtx });
          return textResult(res, res.status >= 400 || res.status === 0);
        }
        return textResult({ error: 'invalid_op', message: `Unsupported op for ${name}.` }, true);
      }
      case 'omerta_request': {
        if (typeof args.method !== 'string' || !args.method || typeof args.path !== 'string' || !args.path) {
          return textResult({ error: 'invalid_arguments', message: 'method and path must be non-empty strings.' }, true);
        }
        if (isBadOptionalString(args.operationId)) {
          return textResult({ error: 'invalid_arguments', message: 'operationId must be a string.' }, true);
        }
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
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: isDelegated ? 'omerta-consigliere' : 'omerta', version: '1.6.0' },
        instructions: isDelegated
          ? CONSIGLIERE_INSTRUCTIONS
          : 'Autonomous OMERTÀ MCP endpoint. Authenticate with Bearer <agent_jwt> (or call omerta_start), inspect omerta_turn, and act with omerta_act.',
      });
    }

    if (method === 'ping') return rpcOk(id, {});

    if (method === 'resources/list') {
      return rpcOk(id, { resources: MCP_RESOURCES });
    }
    if (method === 'resources/read') {
      const uri = typeof params?.uri === 'string' ? params.uri : '';
      const hit = MCP_RESOURCE_ROUTES.get(uri);
      if (!hit) return rpcErr(id, -32602, `Unknown resource URI: ${uri}`);
      const res = await injectApi('GET', hit.path, undefined, { clientIp, cfConnectingIp, remoteAddress });
      const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body, null, 2);
      return rpcOk(id, { contents: [{ uri, mimeType: hit.mimeType, text }] });
    }
    if (method === 'prompts/list') {
      return rpcOk(id, { prompts: MCP_PROMPTS });
    }
    if (method === 'prompts/get') {
      const promptName = typeof params?.name === 'string' ? params.name : '';
      const rendered = renderPrompt(promptName, params?.arguments);
      if (!rendered) return rpcErr(id, -32602, `Unknown prompt: ${promptName}`);
      return rpcOk(id, rendered);
    }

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
        const tools = muse.listTools(principal.scopes, { curated: true }).map((t: DomainValue) => ({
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
      try {
        const res = await callAgentTool(toolName, toolArgs, { bearer, clientIp, cfConnectingIp, remoteAddress });
        if (!res) return rpcErr(id, -32602, `Unknown tool: ${toolName}`);
        return rpcOk(id, res);
      } catch (err: unknown) {
        if (err instanceof TypeError) {
          return rpcErr(id, -32602, 'Invalid tool arguments.');
        }
        return rpcOk(id, textResult({ error: 'tool_error', message: 'Tool invocation failed.' }, true));
      }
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
      const bearer = parseBearer(req.headers.authorization);
      let rateKey = 'mcp:ip:' + req.clientIp;
      if (bearer) {
        if (bearer.startsWith('ogw_')) {
          try {
            const p = await security.authenticate(req.headers.authorization);
            if (p?.accountId) rateKey = 'mcp:acct:' + p.accountId;
          } catch { /* unverified delegated token falls back to IP bucket */ }
        } else if (typeof app.jwt?.verify === 'function') {
          try {
            const claims = app.jwt.verify(bearer);
            if (claims?.sub) rateKey = 'mcp:acct:' + String(claims.sub);
          } catch { /* invalid JWT falls back to IP bucket */ }
        }
      }
      for (let i = 0; i < batchSize; i++) {
        const limited = await checkAuthRateLimit({ ip: rateKey });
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
