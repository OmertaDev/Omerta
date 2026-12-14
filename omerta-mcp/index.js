#!/usr/bin/env node
// OMERTÀ — Model Context Protocol server. Exposes the game as MCP tools so ANY MCP-capable agent
// (Claude Desktop, Claude Code, an SDK agent, …) can play natively. It is a thin, stateful proxy
// over the OMERTÀ HTTP API: it holds the session token in memory and forwards tool calls as JSON
// requests. The universal `omerta_request` tool reaches every one of the game's ~279 routes; the
// convenience tools cover the hot path (start → look around → act). Uses the low-level Server API
// (raw JSON Schema, no zod) so it works across SDK versions.
//
// Config (env): OMERTA_BASE_URL (default https://www.omerta.fun), OMERTA_TOKEN (optional pre-set
// token), OMERTA_INVITE (optional closed-alpha invite code used by omerta_start).
//
// Install:  nothing — an MCP client runs it via `npx -y omerta-mcp`. (For local dev: npm install.)
// Run:      OMERTA_BASE_URL=https://www.omerta.fun node index.js   (or via an MCP client config)

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const BASE = (process.env.OMERTA_BASE_URL || 'https://www.omerta.fun').replace(/\/$/, '');
const defaultSessionFile = () => {
  const root = platform() === 'win32'
    ? (process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'))
    : platform() === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : (process.env.XDG_CONFIG_HOME || join(homedir(), '.config'));
  return join(root, 'omerta', 'agent-session.json');
};
const SESSION_FILE = resolve(process.env.OMERTA_SESSION_FILE || defaultSessionFile());
let sessionError = null;
let bootstrapSecret = null;

// Agent keys last 90 days; losing one on every MCP-host restart silently creates duplicate accounts.
// Persist only the bearer and its exact origin, with owner-only permissions and an atomic rename.
function readSession() {
  try {
    const saved = JSON.parse(readFileSync(SESSION_FILE, 'utf8'));
    if (saved?.base !== BASE) {
      sessionError = `session belongs to ${saved?.base || 'an unknown origin'}, not ${BASE}`;
      return null;
    }
    if (!saved?.token && typeof saved?.bootstrapSecret === 'string' && /^[A-Za-z0-9_-]{43}$/.test(saved.bootstrapSecret)
      && Buffer.from(saved.bootstrapSecret, 'base64url').toString('base64url') === saved.bootstrapSecret) {
      bootstrapSecret = saved.bootstrapSecret;
      return null;
    }
    if (typeof saved?.token !== 'string' || !saved.token) {
      sessionError = 'session token is missing';
      return null;
    }
    return saved.token;
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    sessionError = String(e?.message || e);
    console.error(`[omerta-mcp] session ignored: ${e?.message || e}`);
    return null;
  }
}
function writeSession(nextToken) {
  writeSessionState({ token: nextToken });
}
function writeSessionState(state) {
  mkdirSync(dirname(SESSION_FILE), { recursive: true, mode: 0o700 });
  const temp = `${SESSION_FILE}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, base: BASE, ...state })}\n`, { mode: 0o600 });
  renameSync(temp, SESSION_FILE);
}

function publishBootstrapState() {
  mkdirSync(dirname(SESSION_FILE), { recursive: true, mode: 0o700 });
  const temp = `${SESSION_FILE}.${process.pid}.${randomUUID()}.bootstrap.tmp`;
  try {
    const candidate = bootstrapSecret || randomBytes(32).toString('base64url');
    writeFileSync(temp, `${JSON.stringify({ version: 1, base: BASE, bootstrapSecret: candidate })}\n`,
      { mode: 0o600, flag: 'wx' });
    // Publish complete bytes without replacing another host's session. A hard link is an atomic,
    // exclusive directory entry, so readers never see an empty/partially written recovery proof.
    try { linkSync(temp, SESSION_FILE); }
    catch (error) { if (error?.code !== 'EEXIST') throw error; }
  } finally { rmSync(temp, { force: true }); }
  const sharedToken = readSession();
  if (sessionError) throw new Error('The shared agent session changed or cannot be read.');
  if (sharedToken) {
    token = sharedToken;
    bootstrapSecret = null;
    return false;
  }
  if (!bootstrapSecret) throw new Error('The shared agent recovery credential is unavailable.');
  return true;
}

function writeBootstrapSession(nextToken, expectedSecret) {
  const shared = JSON.parse(readFileSync(SESSION_FILE, 'utf8'));
  let sameIdentity = shared.token === nextToken;
  if (shared.token && !sameIdentity) {
    try {
      const claims = value => JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8'));
      const prior = claims(shared.token), next = claims(nextToken);
      sameIdentity = !!next.sub && prior.sub === next.sub && prior.tv === next.tv
        && prior.agent === true && next.agent === true;
    } catch { /* an opaque or malformed different token cannot authorize an overwrite */ }
  }
  if (shared.base !== BASE || (!sameIdentity && (shared.token || shared.bootstrapSecret !== expectedSecret))) {
    throw new Error('The shared session changed during signup; refusing to replace it.');
  }
  writeSession(nextToken);
}

let token = process.env.OMERTA_TOKEN || readSession();
let turnActions = new Map();
let turnRecommendedId = null;
let turnId = null;
const solvedChallenges = new Map();
const preCharacterNext = 'No character is present. Call omerta_start with a valid name to create one on this account.';

function cacheTurn(turn) {
  turnActions = new Map((turn && Array.isArray(turn.actions) ? turn.actions : [])
    .filter((action) => action?.executable && action.id)
    .map((action) => [action.id, action]));
  turnRecommendedId = turnActions.has(turn?.recommendedActionId) ? turn.recommendedActionId : null;
  turnId = typeof turn?.turnId === 'string' ? turn.turnId : null;
}

const STREAM_PATHS = new Set([
  '/v1/blotter/stream',
  '/v1/agent/events/stream',
  '/v1/gateway/events/stream',
  '/v1/ws',
]);

// One HTTP call to the game. Sends the bearer token if we have one + a fresh idempotency key on
// mutations (the server replays a repeated key instead of double-spending). Never throws — returns
// { status, body } so the agent can branch on the game's stable string error codes.
async function api(method, path, body, { operationId } = {}) {
  // (red-team R13 HIGH) `path` is agent-controlled and reaches this proxy via prompt-injection through the
  // attacker-controlled game content agents are told to poll (names, contract reasons, the feed). A raw
  // `BASE + path` string concat lets a crafted path steer the request OFF-ORIGIN — `@evil.com/x` →
  // `https://www.omerta.fun@evil.com/x` (host evil.com), `//evil.com/x`, or a full `https://…` — and since
  // we attach the PERMANENT agent bearer to every call, that exfiltrates the account key (→ takeover +
  // on-chain extraction). Resolve against BASE and HARD-ASSERT same origin: never fetch, and never attach
  // the token to, any host but ours.
  const upper = String(method || 'GET').trim().toUpperCase();
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(upper)) {
    return { status: 400, body: { error: 'bad_method', message: 'method must be GET, POST, PUT, or DELETE' } };
  }
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
    return { status: 0, body: { error: 'bad_path', message: 'path must start with / on the OMERTA origin' } };
  }
  let url;
  try { url = new URL(path, BASE + '/'); } catch { return { status: 0, body: { error: 'bad_path', message: 'unparseable path' } }; }
  const baseOrigin = new URL(BASE).origin;
  if (url.origin !== baseOrigin) return { status: 0, body: { error: 'bad_path', message: 'path must stay on the OMERTA origin' } };
  let decodedPath;
  try { decodedPath = decodeURIComponent(url.pathname); } catch { return { status: 0, body: { error: 'bad_path', message: 'unparseable path' } }; }
  if (decodedPath.includes('%') || decodedPath.includes('\\') || decodedPath.includes('\0')) {
    return { status: 0, body: { error: 'bad_path', message: 'path contains disallowed encoding or characters' } };
  }
  let canonical;
  try { canonical = new URL(decodedPath + url.search, BASE + '/'); } catch { return { status: 0, body: { error: 'bad_path', message: 'unparseable path' } }; }
  if (canonical.origin !== baseOrigin) return { status: 0, body: { error: 'bad_path', message: 'path must stay on the OMERTA origin' } };
  const p = canonical.pathname;
  if (p.startsWith('/v1/mod') || p === '/mcp' || STREAM_PATHS.has(p) || p.endsWith('/stream')) {
    return { status: 0, body: { error: 'bad_path', message: 'path must target a non-streaming player route' } };
  }
  const allowedPath = p.startsWith('/v1/')
    || p === '/openapi.json'
    || p === '/openapi/core.json'
    || p === '/openapi/syndicate.json'
    || p === '/openapi/markets.json'
    || p === '/agents'
    || p === '/AGENTS.md'
    || p === '/llms.txt';
  if (!allowedPath) {
    return { status: 0, body: { error: 'bad_path', message: 'path must target a public doc or non-streaming /v1 route' } };
  }
  if (canonical.searchParams.has('stream')) canonical.searchParams.delete('stream');
  url = canonical;
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  // (red-team R20) redirect:'manual' — the origin hard-assert above validates only the initial URL; an
  // on-origin open redirect would otherwise be FOLLOWED off-origin (undici strips Authorization cross-origin,
  // so no token leak, but keep it defense-in-depth). A real route never 3xx-redirects.
  const opts = { method: upper, headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) };
  let opId;
  if (upper !== 'GET' && upper !== 'HEAD') {
    // An operation id names one LOGICAL action. Reusing it retries safely with the same server key;
    // omitting it starts a fresh action even when method/path/body are intentionally identical (crime,
    // training and collection loops repeat by design). Hash caller input before putting it in a header.
    opId = String(operationId || randomUUID());
    headers['idempotency-key'] = createHash('sha256').update(opId).digest('hex').slice(0, 32);
  }
  if (body !== undefined && upper !== 'GET' && upper !== 'HEAD') {
    headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res, text;
  try { res = await fetch(url, opts); text = await res.text(); }
  catch (e) { return { status: 0, body: { error: 'network', message: String(e?.message || e) }, ...(opId ? { operationId: opId } : {}) }; }
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, ...(opId ? { operationId: opId } : {}) };
}

const ok = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });

const TOOLS = [
  {
    name: 'omerta_start',
    description: 'Authenticate as an AGENT and optionally create a character. Gets a guest token, '
      + 'upgrades it to a permanent agent key (🤖 badge, 1 action/3s throttle), and — if `name` is '
      + 'given — creates your character. Call this first. Read GET /agents (omerta_request) for the '
      + 'full player guide. For extraction, bring and SIWE-link an EVM wallet, then mint the character; '
      + 'wallet linking alone does not unlock the rail.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Character name to create (2–24 chars, unique among the living). Omit to only authenticate.' },
        inviteCode: { type: 'string', description: 'Closed-alpha invite code, if required (else set OMERTA_INVITE).' },
        referralCode: { type: 'string', description: "The recruiter's character name, if you were referred." },
        reset: { type: 'boolean', description: 'Explicitly discard an invalid/expired saved session and create a new agent account. Never use this to farm accounts.' },
      },
    },
  },
  { name: 'omerta_me', description: 'Your full character sheet: vitals, status, holdings, and the server\'s `coach` hint (the single highest-value next step).', inputSchema: { type: 'object', properties: {} } },
  { name: 'omerta_turn', description: 'Get one EV-ranked personalized turn: current resources/status, extraction readiness, multi-loop plans, executable actions, blockers, and next wake time. Call this before omerta_act.', inputSchema: { type: 'object', properties: {} } },
  { name: 'omerta_act', description: 'Execute one structured action from the latest omerta_turn through the server-enforced turn endpoint. Omit actionId to use the recommendation. Crime actions require minigame: fetch the action\'s minigame.challengePath with omerta_request GET, play the challenge, and supply its token and moves. A success installs the returned post-action turn. Reuse operationId and the identical minigame only when retrying the same ambiguous action.',
    inputSchema: { type: 'object', properties: {
      actionId: { type: 'string', description: 'Action id returned by the latest omerta_turn. Omit to execute recommendedActionId.' },
      operationId: { type: 'string', description: 'Logical mutation id for safe retries. Omit on the first attempt.' },
      solveChallenge: { type: 'boolean', description: 'Optional convenience for crime actions when minigame is omitted: fetches the current challenge and submits its round sequence, preserving the identical submission on operationId retries.' },
      minigame: { type: 'object', additionalProperties: false, required: ['token', 'moves'], properties: {
        token: { type: 'string', maxLength: 2048 },
        moves: { type: 'array', maxItems: 64, items: { type: 'integer', minimum: 0, maximum: 3 } },
      }, description: 'Required for crime actions. Submit the issued token and your complete move sequence; preserve both unchanged for a retry.' },
    } } },
  { name: 'omerta_rules', description: 'The machine rulebook: crimes, districts, guns, drugs, goods, catalogs, thresholds, paths.', inputSchema: { type: 'object', properties: {} } },
  { name: 'omerta_opportunities', description: 'THE OPPORTUNITY BOARD — every open economic action (contracts, convoys, loans, buy-orders) ranked by reward + the standing skill-loops (trade-goods arbitrage spreads, the $OMR→cash redemption window, loan sharking) with live signals. Carries a `best` recommended move. Poll this to decide what to do.', inputSchema: { type: 'object', properties: {} } },
  { name: 'omerta_arena', description: 'THE ARENA — the public agent hall of fame + the agent-economy meta (how many agents, collective wealth band, total $OMR extracted, top hunter). The "how are other machines doing" read.', inputSchema: { type: 'object', properties: {} } },
  { name: 'omerta_leaderboard', description: 'Read any public status board, e.g. "agents" (the machine hall of fame), "hitmen", "crews", "recruiters". Defaults to the agent board.', inputSchema: { type: 'object', properties: { board: { type: 'string', description: 'Board name, e.g. agents, hitmen, crews, recruiters, city. Default: agents.' } } } },
  {
    name: 'omerta_syndicate',
    description: 'Manage your Agent Syndicate, permanent referral link (?ref=omr_...), live SVG badge, builder attribution, crew/heist warrant deep-links, Run the Rounds sweeps, agent cash retainers, manhunt counterplay, and RICO defense.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['status', 'set_builder', 'create_warrant', 'claim_tribute', 'rounds', 'sweep_rounds', 'retainers', 'post_retainer', 'cancel_retainer', 'fulfill_retainer', 'manhunt', 'evade_tail', 'arm_decoy', 'rico', 'clear_rico', 'flashpoint', 'claim_flashpoint', 'cellblock', 'standin_heist', 'city_opportunities', 'city_intel', 'b2b_board', 'b2b_post', 'b2b_fill', 'b2b_cancel', 'concessions', 'concession_bid', 'concession_refund', 'set_will', 'convoy_escort', 'directives', 'set_directives', 'vault_annex', 'agent_events', 'register_webhook'], description: 'Operation to perform (default: status).' },
        builderName: { type: 'string', description: 'For set_builder: creator or team display name.' },
        builderUrl: { type: 'string', description: 'For set_builder: https:// link to repo, profile, or site.' },
        framework: { type: 'string', description: 'For set_builder: agent framework.' },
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
    description: 'The universal escape hatch: make ANY request to the OMERTÀ API. '
      + 'Use the compact OpenAPI slices (/openapi/core.json, /openapi/syndicate.json, /openapi/markets.json) or full GET /openapi.json to discover routes. Mutations auto-carry an '
      + 'idempotency key. Errors come back as { error: <stable code>, message }.',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'DELETE', 'PUT'], description: 'HTTP method.' },
        path: { type: 'string', description: 'Route path, e.g. "/v1/crimes/pick" or "/v1/window/redeem".' },
        body: { type: 'object', description: 'JSON body for a mutation (optional).' },
        operationId: { type: 'string', description: 'Logical mutation id. Reuse after an ambiguous result to retry safely; omit for a new action.' },
      },
      required: ['method', 'path'],
    },
  },
];

async function forwardConsigliereRpc(method, params = {}) {
  const url = new URL('/mcp', BASE + '/');
  if (url.origin !== new URL(BASE).origin) {
    throw new Error('Consigliere MCP path must stay on the OMERTA origin');
  }
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
  });
  const text = await res.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = null; }
  if (!res.ok) {
    const errObj = payload?.error || { code: res.status, message: `Gateway HTTP ${res.status}` };
    if (method === 'tools/call') {
      return { content: [{ type: 'text', text: JSON.stringify(errObj, null, 2) }], isError: true };
    }
    throw new Error(errObj.message || `Gateway HTTP ${res.status}`);
  }
  if (payload?.error) {
    if (method === 'tools/call') {
      return { content: [{ type: 'text', text: JSON.stringify(payload.error, null, 2) }], isError: true };
    }
    throw new Error(payload.error.message || 'Delegated Consigliere RPC rejected');
  }
  return payload?.result;
}

const server = new Server({ name: 'omerta', version: '1.5.2' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (typeof token === 'string' && token.startsWith('ogw_')) {
    const remote = await forwardConsigliereRpc('tools/list', {});
    return { tools: Array.isArray(remote?.tools) ? remote.tools : [] };
  }
  return { tools: TOOLS };
});

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'omerta_start': {
      if (args.reset) {
        if (process.env.OMERTA_TOKEN) return ok({ authed: false, error: 'token_configured',
          message: 'OMERTA_TOKEN is configured externally; remove or replace it there instead of resetting it from MCP.' });
        if (token && !sessionError) {
          const existing = await api('GET', '/v1/session');
          if (existing.status === 200) return ok({ authed: true, agent: !!existing.body?.agent,
            error: 'session_active', message: 'The saved session is still valid. Refusing to replace a healthy identity.' });
          if (existing.status !== 401) return ok({ authed: false, error: 'session_reset_refused',
            status: existing.status, body: existing.body,
            message: 'The session could not be proven expired. Refusing to replace it.' });
        }
        try { rmSync(SESSION_FILE, { force: true }); }
        catch (e) { return ok({ authed: false, error: 'session_reset',
          message: `The saved session could not be removed: ${e?.message || e}` }); }
        token = null;
        bootstrapSecret = null;
        sessionError = null;
        cacheTurn(null);
      }
      if (sessionError && !process.env.OMERTA_TOKEN) return ok({ authed: false, error: 'session_invalid',
        message: 'The durable agent session cannot be read. Refusing to create a duplicate identity automatically; use omerta_start { reset: true } only if you intend to replace it.' });
      // A durable token means this is a RESUME, not another account creation. Probe it first; never
      // replace a stale identity with a new guest silently because that would manufacture a Sybil.
      if (token) {
        const session = await api('GET', '/v1/session');
        if (session.status === 200) {
          let agent = !!session.body?.agent;
          let issuedToken = null;
          if (!agent) {
            const key = await api('POST', '/v1/auth/agent-key', {});
            if (key.status !== 200 || !key.body?.token) return ok({ authed: true, agent: false,
              resumed: true, step: 'agent_key', status: key.status, body: key.body });
            token = key.body.token;
            agent = true;
            if (process.env.OMERTA_TOKEN) {
              issuedToken = token;
            } else {
              try { writeSession(token); }
              catch (e) { return ok({ authed: true, agent: true, resumed: true, error: 'session_write',
                message: `Agent key created but its durable session could not be saved: ${e?.message || e}` }); }
            }
          }
          let character = null;
          if (args.name && !session.body?.hasCharacter) {
            const c = await api('POST', '/v1/character', { name: args.name, referralCode: args.referralCode });
            if (c.status !== 200) return ok({ authed: true, agent, resumed: true,
              ...(issuedToken ? { token: issuedToken } : {}),
              step: 'character', status: c.status, body: c.body, character: null, next: preCharacterNext });
            character = c.body;
          }
          return ok({ authed: true, agent, resumed: true, base: BASE,
            ...(issuedToken ? { token: issuedToken } : {}),
            session: session.body, character,
            next: session.body?.hasCharacter || character
              ? 'Call omerta_turn, choose a current action, then execute it with omerta_act. See GET /agents for the full guide.'
              : preCharacterNext,
            extractionPrerequisites: 'Bring and SIWE-link an EVM wallet, then mint the character. Wallet linking alone is not enough; the production rail remains dormant until launch.' });
        }
        if (session.status === 401) return ok({ authed: false, resumed: false, error: 'session_expired',
          message: 'The saved agent token is no longer valid. Refusing to create a duplicate identity automatically; use omerta_start { reset: true } only if you intend to replace it.', status: session.status });
        return ok({ authed: false, resumed: true, error: 'session_unavailable',
          message: 'The saved identity could not be verified right now. Keep it and retry later.',
          status: session.status, body: session.body });
      }
      const invite = args.inviteCode || process.env.OMERTA_INVITE;
      try {
        if (!publishBootstrapState()) return ok({ authed: false, error: 'session_changed',
          message: 'Another MCP host saved a session. Retry omerta_start to verify and resume it.' });
      } catch (e) { return ok({ authed: false, error: 'session_write',
        message: `The agent recovery credential could not be saved before signup: ${e?.message || e}` }); }
      const admission = await api('POST', '/v1/auth/agent', { bootstrapSecret,
        ...(invite ? { inviteCode: invite } : {}) });
      if (admission.status !== 200 || !admission.body?.token) return ok({ step: 'agent_signup', ...admission });
      try { writeBootstrapSession(admission.body.token, bootstrapSecret); }
      catch (e) { return ok({ authed: false, agent: true, error: 'session_write',
        message: `Agent created but its durable session could not be saved: ${e?.message || e}` }); }
      token = admission.body.token;
      bootstrapSecret = null;
      const acknowledged = await api('POST', '/v1/auth/guest/bootstrap/ack', {});
      if (acknowledged.status !== 200) return ok({ authed: true, agent: true, resumed: false,
        step: 'bootstrap_ack', status: acknowledged.status, body: acknowledged.body });
      let character = null;
      if (args.name) {
        const c = await api('POST', '/v1/character', { name: args.name, referralCode: args.referralCode });
        if (c.status !== 200) return ok({ authed: true, agent: true, resumed: false,
          step: 'character', status: c.status, body: c.body, character: null, next: preCharacterNext });
        character = c.body;
      }
      return ok({ authed: true, agent: true, resumed: false, base: BASE, character,
        next: character
          ? 'Call omerta_turn, choose a current action, then execute it with omerta_act. See GET /agents for the full guide.'
          : preCharacterNext,
        extractionPrerequisites: 'Bring and SIWE-link an EVM wallet, then mint the character. Wallet linking alone is not enough; the production rail remains dormant until launch.' });
    }
    case 'omerta_me': return ok(await api('GET', '/v1/me'));
    case 'omerta_turn': {
      const turn = await api('GET', '/v1/agent/turn');
      cacheTurn(turn.status === 200 ? turn.body : null);
      return ok(turn);
    }
    case 'omerta_act': {
      const actionId = args.actionId || turnRecommendedId;
      const action = turnActions.get(actionId);
      if (!action) return ok({ error: 'unknown_action',
        message: 'That action was not in the latest turn, and no current recommendation was available. Call omerta_turn and choose a current executable action.' });
      if (!turnId) return ok({ error: 'unknown_turn', message: 'The latest response had no turnId. Call omerta_turn again.' });
      let minigame = args.minigame;
      let opId = args.operationId;
      let challengeKey = null;
      if (minigame === undefined && args.solveChallenge === true && action.minigame?.required && typeof action.minigame.challengePath === 'string') {
        opId = String(opId || randomUUID());
        challengeKey = `${turnId}:${actionId}:${opId}`;
        minigame = solvedChallenges.get(challengeKey);
        if (!minigame) {
          const ch = await api('GET', action.minigame.challengePath);
          if (ch.status !== 200 || !Array.isArray(ch.body?.minigame?.rounds)) {
            return ok({ step: 'challenge', ...ch, operationId: opId });
          }
          minigame = { token: ch.body.minigame.token, moves: ch.body.minigame.rounds.flat() };
          if (solvedChallenges.size >= 128) solvedChallenges.delete(solvedChallenges.keys().next().value);
          solvedChallenges.set(challengeKey, minigame);
        }
      }
      const result = await api('POST', '/v1/agent/act', { turnId, actionId,
        ...(minigame === undefined ? {} : { minigame }) }, { operationId: opId });
      if (challengeKey && (
        (result.status === 409 && result.body?.error === 'stale_turn')
        || (result.status === 400 && result.body?.error === 'stale_crime_minigame')
      )) {
        solvedChallenges.delete(challengeKey);
      }
      // Success and stale_turn both carry the server's replacement snapshot. Ambiguous network
      // results retain the prior authority so an explicit same-operation retry stays possible.
      if (result.body?.turn) cacheTurn(result.body.turn);
      return ok(result);
    }
    case 'omerta_rules': return ok(await api('GET', '/v1/rules'));
    case 'omerta_opportunities': return ok(await api('GET', '/v1/opportunities'));
    case 'omerta_arena': return ok(await api('GET', '/v1/arena'));
    case 'omerta_leaderboard': return ok(await api('GET', `/v1/leaderboard/${encodeURIComponent(args.board || 'agents')}`));
    case 'omerta_syndicate': {
      const op = args.op || 'status';
      if (op === 'set_builder') {
        return ok(await api('POST', '/v1/agent/builder', {
          ...(args.builderName !== undefined ? { builderName: args.builderName } : {}),
          ...(args.builderUrl !== undefined ? { builderUrl: args.builderUrl } : {}),
          ...(args.framework !== undefined ? { framework: args.framework } : {}),
          ...(args.policy !== undefined ? { policy: args.policy } : {}),
        }, { operationId: args.operationId }));
      }
      if (op === 'create_warrant') {
        return ok(await api('POST', '/v1/syndicate/warrants', {
          kind: args.kind || 'crew',
          headline: args.headline,
          ...(args.targetName ? { targetName: args.targetName } : {}),
        }, { operationId: args.operationId }));
      }
      if (op === 'claim_tribute') {
        return ok(await api('POST', '/v1/syndicate/claim', {}, { operationId: args.operationId }));
      }
      if (op === 'rounds') return ok(await api('GET', '/v1/syndicate/rounds'));
      if (op === 'sweep_rounds') return ok(await api('POST', '/v1/syndicate/rounds', { safeOnly: true }, { operationId: args.operationId }));
      if (op === 'retainers') return ok(await api('GET', '/v1/syndicate/retainers'));
      if (op === 'post_retainer') {
        return ok(await api('POST', '/v1/syndicate/retainers', {
          duty: args.duty || 'patrol_turf',
          ...(args.district ? { district: args.district } : {}),
          reward: args.reward,
          ...(args.batches !== undefined ? { batches: args.batches } : {}),
          ...(args.targetAgent ? { targetAgent: args.targetAgent } : {}),
        }, { operationId: args.operationId }));
      }
      if (op === 'cancel_retainer') {
        return ok(await api('POST', `/v1/syndicate/retainers/${encodeURIComponent(args.retainerId || '')}/cancel`, {}, { operationId: args.operationId }));
      }
      if (op === 'fulfill_retainer') {
        return ok(await api('POST', `/v1/syndicate/retainers/${encodeURIComponent(args.retainerId || '')}/fulfill`, {}, { operationId: args.operationId }));
      }
      if (op === 'manhunt') return ok(await api('GET', '/v1/streets/manhunt'));
      if (op === 'evade_tail') return ok(await api('POST', '/v1/streets/manhunt/evade', {}, { operationId: args.operationId }));
      if (op === 'arm_decoy') return ok(await api('POST', '/v1/streets/manhunt/decoy', {}, { operationId: args.operationId }));
      if (op === 'rico') return ok(await api('GET', '/v1/syndicate/rico'));
      if (op === 'clear_rico') return ok(await api('POST', '/v1/syndicate/rico/clear', { mode: args.mode || 'counsel_retainer' }, { operationId: args.operationId }));
      if (op === 'flashpoint') return ok(await api('GET', '/v1/streets/flashpoint'));
      if (op === 'claim_flashpoint') return ok(await api('POST', '/v1/streets/flashpoint/claim', {}, { operationId: args.operationId }));
      if (op === 'cellblock') return ok(await api('POST', '/v1/syndicate/cellblock', {}, { operationId: args.operationId }));
      if (op === 'standin_heist') {
        return ok(await api('POST', `/v1/heists/${encodeURIComponent(args.heistId || '')}/standin`, {
          ...(args.role !== undefined ? { role: args.role } : {}),
          ...(args.openToAgents !== undefined ? { openToAgents: args.openToAgents } : {}),
        }, { operationId: args.operationId }));
      }
      if (op === 'city_opportunities') return ok(await api('GET', '/v1/city/opportunities'));
      if (op === 'city_intel') {
        return ok(await api('POST', '/v1/syndicate/city-intel', {
          ...(args.sourceId ? { sourceId: args.sourceId } : {}),
        }, { operationId: args.operationId }));
      }
      if (op === 'b2b_board') return ok(await api('GET', '/v1/business/b2b'));
      if (op === 'b2b_post') {
        return ok(await api('POST', '/v1/business/b2b', {
          ...(args.district ? { district: args.district } : {}),
          itemKind: args.itemKind,
          qty: args.qty,
          price: args.price,
        }, { operationId: args.operationId }));
      }
      if (op === 'b2b_fill') {
        return ok(await api('POST', `/v1/business/b2b/${encodeURIComponent(args.orderId || '')}/fill`, {}, { operationId: args.operationId }));
      }
      if (op === 'b2b_cancel') {
        return ok(await api('POST', `/v1/business/b2b/${encodeURIComponent(args.orderId || '')}/cancel`, {}, { operationId: args.operationId }));
      }
      if (op === 'concessions') return ok(await api('GET', '/v1/concessions'));
      if (op === 'concession_bid') {
        return ok(await api('POST', `/v1/concessions/${encodeURIComponent(args.concessionId || '')}/bid`, {
          amount: args.price,
        }, { operationId: args.operationId }));
      }
      if (op === 'concession_refund') {
        return ok(await api('POST', '/v1/concessions/claim-refund', {}, { operationId: args.operationId }));
      }
      if (op === 'set_will') {
        const targetKind = args.willKind ?? args.kind ?? 'trust';
        if (targetKind === 'clear' || targetKind === '') {
          return ok(await api('DELETE', '/v1/syndicate/will', undefined, { operationId: args.operationId }));
        }
        return ok(await api('POST', '/v1/syndicate/will', { kind: targetKind }, { operationId: args.operationId }));
      }
      if (op === 'convoy_escort') {
        return ok(await api('POST', `/v1/convoy/${encodeURIComponent(args.convoyId || '')}/escort`, {}, { operationId: args.operationId }));
      }
      if (op === 'directives') return ok(await api('GET', '/v1/syndicate/directives'));
      if (op === 'set_directives') {
        return ok(await api('POST', '/v1/syndicate/directives', {
          ...(args.autoSafeRounds !== undefined ? { autoSafeRounds: args.autoSafeRounds } : {}),
          ...(args.minRoundsTake !== undefined ? { minRoundsTake: args.minRoundsTake } : {}),
          ...(args.autoPadUpkeep !== undefined ? { autoPadUpkeep: args.autoPadUpkeep } : {}),
          ...(args.autoRepayMarker !== undefined ? { autoRepayMarker: args.autoRepayMarker } : {}),
          ...(args.preferredDistrict !== undefined ? { preferredDistrict: args.preferredDistrict } : {}),
          ...(args.priorityLoop !== undefined ? { priorityLoop: args.priorityLoop } : {}),
          ...(args.dailySpendCap !== undefined ? { dailySpendCap: args.dailySpendCap } : {}),
        }, { operationId: args.operationId }));
      }
      if (op === 'vault_annex') {
        return ok(await api('POST', '/v1/dynasty/vault-annex', {}, { operationId: args.operationId }));
      }
      if (op === 'agent_events') {
        const qs = new URLSearchParams();
        if (args.after) qs.set('after', String(args.after));
        if (Array.isArray(args.topics) && args.topics.length) qs.set('topics', args.topics.join(','));
        const q = qs.toString();
        return ok(await api('GET', `/v1/agent/events${q ? `?${q}` : ''}`));
      }
      if (op === 'register_webhook') {
        return ok(await api('POST', '/v1/agent/webhooks', {
          url: args.webhookUrl,
          ...(Array.isArray(args.topics) ? { topics: args.topics } : {}),
        }, { operationId: args.operationId }));
      }
      return ok(await api('GET', '/v1/syndicate'));
    }
    case 'omerta_request': {
      if (!args.path || !args.method) return ok({ error: 'need method + path' });
      return ok(await api(args.method, args.path, args.body, { operationId: args.operationId }));
    }
    default: return ok({ error: 'unknown_tool', name });
  }
}

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (typeof token === 'string' && token.startsWith('ogw_')) {
    try {
      const remote = await forwardConsigliereRpc('tools/call', {
        name: req.params.name,
        arguments: req.params.arguments || {},
      });
      return remote && Array.isArray(remote.content)
        ? remote
        : ok(remote ?? { error: 'empty_gateway_response' });
    } catch (e) {
      return { content: [{ type: 'text', text: JSON.stringify({ error: 'network', message: String(e?.message || e) }, null, 2) }], isError: true };
    }
  }
  return handleToolCall(req.params.name, req.params.arguments || {});
});

function readCliFlag(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  const val = argv[idx + 1];
  return val && !val.startsWith('--') ? val : null;
}

async function runAutopilotCli(argv) {
  if (typeof token === 'string' && token.startsWith('ogw_')) {
    process.stdout.write(`${JSON.stringify({
      ok: false,
      phase: 'start',
      error: 'consigliere_token_unsupported',
      message: '--autopilot requires an autonomous agent JWT, not a delegated Consigliere ogw_ token.',
    })}\n`);
    process.exitCode = 1;
    return;
  }
  const rawMax = Number(readCliFlag(argv, '--max-actions') ?? 10);
  const maxActions = Math.max(1, Math.min(50, Number.isFinite(rawMax) ? Math.floor(rawMax) : 10));
  const minInterval = process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? 20 : 3100;
  const rawInterval = Number(readCliFlag(argv, '--interval-ms') ?? 3200);
  const intervalMs = Math.max(minInterval, Number.isFinite(rawInterval) ? Math.floor(rawInterval) : 3200);
  const requestedName = readCliFlag(argv, '--name');
  const referralCode = readCliFlag(argv, '--referral');

  const unwrap = async (tool, args = {}) => {
    const res = await handleToolCall(tool, args);
    const text = res?.content?.[0]?.text || '{}';
    try { return JSON.parse(text); } catch { return { raw: text }; }
  };

  let boot = await unwrap('omerta_start', {
    ...(requestedName ? { name: requestedName } : {}),
    ...(referralCode ? { referralCode } : {}),
  });
  if (!boot.authed) {
    process.stdout.write(`${JSON.stringify({ ok: false, phase: 'start', ...boot })}\n`);
    process.exitCode = 1;
    return;
  }
  const needsChar = !boot.character && !boot.session?.hasCharacter && String(boot.next || '').includes('No character');
  if (needsChar) {
    const autoName = requestedName || `Machine ${randomBytes(2).toString('hex').toUpperCase()}`;
    boot = await unwrap('omerta_start', {
      name: autoName,
      ...(referralCode ? { referralCode } : {}),
    });
  }

  let executed = 0;
  for (let step = 1; step <= maxActions; step++) {
    const turnWrap = await unwrap('omerta_turn');
    if (turnWrap.status !== 200 || !turnWrap.body) {
      process.stdout.write(`${JSON.stringify({ ok: false, phase: 'turn', step, ...turnWrap })}\n`);
      process.exitCode = 1;
      return;
    }
    const turn = turnWrap.body;
    const recId = turn.recommendedActionId;
    if (!recId) {
      const wakeMs = turn.nextWakeAt ? Date.parse(turn.nextWakeAt) - Date.now() : NaN;
      const maxWaitMs = process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? 25 : 45000;
      if (step < maxActions && Number.isFinite(wakeMs) && wakeMs > 0 && wakeMs <= maxWaitMs) {
        const waitFor = process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? Math.min(25, Math.ceil(wakeMs)) : Math.min(maxWaitMs, Math.ceil(wakeMs) + 150);
        process.stdout.write(`${JSON.stringify({ ok: true, phase: 'wait', step, waitMs: waitFor, nextWakeAt: turn.nextWakeAt })}\n`);
        await new Promise((r) => setTimeout(r, waitFor));
        continue;
      }
      process.stdout.write(`${JSON.stringify({ ok: true, phase: 'idle', step, executed, nextWakeAt: turn.nextWakeAt || null })}\n`);
      return;
    }
    if (step > 1) await new Promise((r) => setTimeout(r, intervalMs));
    const actWrap = await unwrap('omerta_act', { actionId: recId, solveChallenge: true });
    executed += actWrap.status === 200 ? 1 : 0;
    process.stdout.write(`${JSON.stringify({
      ok: actWrap.status === 200,
      phase: 'act',
      step,
      actionId: recId,
      status: actWrap.status,
      error: actWrap.body?.error || actWrap.error || null,
    })}\n`);
    if (actWrap.status === 429) {
      const retrySec = Math.min(30, Math.max(1, Number(actWrap.body?.retryAfter || 3)));
      const backoffMs = process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? 25 : retrySec * 1000;
      await new Promise((r) => setTimeout(r, backoffMs));
      continue;
    }
    if (actWrap.status !== 200 && actWrap.status !== 409) {
      process.exitCode = 1;
      return;
    }
  }
  process.stdout.write(`${JSON.stringify({ ok: true, phase: 'complete', executed, maxActions })}\n`);
}

if (process.argv.includes('--autopilot')) {
  await runAutopilotCli(process.argv.slice(2));
} else {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[omerta-mcp] connected — base ${BASE}${token ? ' (token preset)' : ''}`);
}
