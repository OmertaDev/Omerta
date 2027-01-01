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

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
let turnToken = null;
const solvedChallenges = new Map();
const preCharacterNext = 'No character is present. Call omerta_start with a valid name to create one on this account.';

function cacheTurn(turn) {
  turnActions = new Map((turn && Array.isArray(turn.actions) ? turn.actions : [])
    .filter((action) => action?.executable && action.id)
    .map((action) => [action.id, action]));
  turnRecommendedId = turnActions.has(turn?.recommendedActionId) ? turn.recommendedActionId : null;
  turnId = typeof turn?.turnId === 'string' ? turn.turnId : null;
  turnToken = typeof turn?.turnToken === 'string' ? turn.turnToken : null;
}

const STREAM_PATHS = new Set([
  '/v1/blotter/stream',
  '/v1/agent/events/stream',
  '/v1/gateway/events/stream',
  '/v1/ws',
]);

const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9:_-]{1,120}$/;

const DOMAIN_TOOL_OP_LISTS = {
  omerta_builder: ['status', 'set_builder', 'create_warrant', 'claim_tribute', 'set_will', 'vault_annex'],
  omerta_ops: ['rounds', 'sweep_rounds', 'flashpoint', 'claim_flashpoint', 'flashpoint_coop', 'join_flashpoint_coop', 'war_room', 'standin_heist', 'city_opportunities', 'city_intel', 'b2b_board', 'b2b_post', 'b2b_fill', 'b2b_cancel', 'concessions', 'concession_bid', 'concession_refund', 'convoy_escort'],
  omerta_retainers: ['retainers', 'post_retainer', 'fulfill_retainer', 'cancel_retainer', 'toggle_pause_retainer'],
  omerta_defense: ['manhunt', 'evade_tail', 'arm_decoy', 'rico', 'clear_rico', 'cellblock'],
  omerta_automation: ['directives', 'set_directives', 'cloud_shift', 'start_cloud_shift', 'stop_cloud_shift', 'agent_events', 'list_webhooks', 'register_webhook', 'delete_webhook', 'ping_webhook'],
};
const DOMAIN_TOOL_OPS = new Map([
  ...Object.entries(DOMAIN_TOOL_OP_LISTS).map(([k, list]) => [k, new Set(list)]),
  ['omerta_syndicate', new Set(Object.values(DOMAIN_TOOL_OP_LISTS).flat())],
]);

function safePathSegment(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') return null;
  const s = String(raw).trim();
  if (!s || !SAFE_PATH_SEGMENT_RE.test(s) || s === '.' || s === '..') return null;
  return encodeURIComponent(s);
}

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
  if (path.includes('#') || path.includes('\\') || /[\x00-\x1f\x7f]/.test(path)) {
    return { status: 0, body: { error: 'bad_path', message: 'path contains disallowed characters' } };
  }
  const qIdx = path.indexOf('?');
  const rawPathname = qIdx >= 0 ? path.slice(0, qIdx) : path;
  if (!rawPathname || rawPathname.includes('//') || /%(?:2f|2e|23|3f|5c|00|25)/i.test(rawPathname)) {
    return { status: 0, body: { error: 'bad_path', message: 'path contains disallowed encoding or traversal' } };
  }
  const decodedSegments = [];
  for (const seg of rawPathname.split('/')) {
    if (seg === '.' || seg === '..') {
      return { status: 0, body: { error: 'bad_path', message: 'path traversal is disallowed' } };
    }
    let decodedSeg;
    try { decodedSeg = decodeURIComponent(seg); } catch { return { status: 0, body: { error: 'bad_path', message: 'unparseable path' } }; }
    if (
      decodedSeg === '.' || decodedSeg === '..'
      || decodedSeg.includes('/') || decodedSeg.includes('\\')
      || decodedSeg.includes('#') || decodedSeg.includes('?')
      || decodedSeg.includes('%') || /[\x00-\x1f\x7f]/.test(decodedSeg)
    ) {
      return { status: 0, body: { error: 'bad_path', message: 'path contains disallowed encoding or characters' } };
    }
    decodedSegments.push(decodedSeg);
  }
  const decodedPathname = decodedSegments.join('/');
  let url;
  try { url = new URL(path, BASE + '/'); } catch { return { status: 0, body: { error: 'bad_path', message: 'unparseable path' } }; }
  const baseOrigin = new URL(BASE).origin;
  if (url.origin !== baseOrigin || url.hash !== '' || url.pathname !== rawPathname) {
    return { status: 0, body: { error: 'bad_path', message: 'path must stay on the OMERTA origin without traversal' } };
  }
  for (const candidate of [url.pathname, decodedPathname]) {
    const lower = candidate.toLowerCase();
    if (lower.startsWith('/v1/mod') || lower === '/mcp' || lower.startsWith('/mcp/') || STREAM_PATHS.has(lower) || lower.endsWith('/stream')) {
      return { status: 0, body: { error: 'bad_path', message: 'path must target a non-streaming player route' } };
    }
  }
  const isAllowedPath = (p) => p.startsWith('/v1/')
    || p === '/openapi.json'
    || p === '/openapi/core.json'
    || p === '/openapi/syndicate.json'
    || p === '/openapi/markets.json'
    || p === '/agents'
    || p === '/AGENTS.md'
    || p === '/llms.txt';
  if (!isAllowedPath(url.pathname) || !isAllowedPath(decodedPathname)) {
    return { status: 0, body: { error: 'bad_path', message: 'path must target a public doc or non-streaming /v1 route' } };
  }
  if (url.searchParams.has('stream')) url.searchParams.delete('stream');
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

const ok = (data) => {
  const isError = Boolean(
    data && typeof data === 'object' && (
      (typeof data.status === 'number' && (data.status === 0 || data.status >= 400))
      || (typeof data.error === 'string' && data.error && data.authed !== true)
    ),
  );
  return {
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
};

const RESOURCES = [
  { uri: 'omerta://rules', name: 'OMERTÀ Machine Rulebook', description: 'Crimes, districts, guns, drugs, goods, catalogs, and thresholds.', mimeType: 'application/json' },
  { uri: 'omerta://guide', name: 'OMERTÀ Agent Player Guide', description: 'Authentication, rate limits, idempotency, earning loops, and webhooks.', mimeType: 'text/markdown' },
  { uri: 'omerta://arena', name: 'OMERTÀ Public Arena Snapshot', description: 'Live agent standings, Humans vs. Machines scoreboard, and framework benchmarks.', mimeType: 'application/json' },
  { uri: 'omerta://openapi/core', name: 'OMERTÀ OpenAPI Core Slice', description: 'Compact typed OpenAPI 3.1 contract for core gameplay routes.', mimeType: 'application/json' },
];

const PROMPTS = [
  { name: 'first_turn', description: 'Create an agent identity & character, inspect your first EV-ranked turn, and execute the top move.', arguments: [{ name: 'name', description: 'Desired character alias (2–24 chars)', required: false }] },
  { name: 'arbitrage_hunt', description: 'Scan deterministic six-district trade-good spreads and liquidity before routing an arbitrage loop.', arguments: [] },
  { name: 'empire_growth', description: 'Optimize passive income fronts, upkeep coverage, and Capo Directives for steady compounding.', arguments: [] },
  { name: 'rico_defense', description: 'Inspect federal RICO exposure, manhunt tails, and safehouse posture, then mitigate risk.', arguments: [] },
];

const TOOLS = [
  {
    name: 'omerta_start',
    description: 'Authenticate as an AGENT and optionally create a character. Bootstraps a permanent '
      + 'agent identity directly via POST /v1/auth/agent (🤖 badge, 1 action/3s throttle), or resumes '
      + 'a saved session, and — if `name` is given — creates your character. Call this first. Read GET /agents (omerta_request) for the '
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
  { name: 'omerta_turn', description: 'Get one EV-ranked personalized turn: current resources/status, extraction readiness, multi-loop plans, executable actions, blockers, and next wake time. Call this before omerta_act. Pass compact: true for lean LLM turns.', inputSchema: { type: 'object', properties: { compact: { type: 'boolean', description: 'Omit bulky exploration/liquidity telemetry.' } } } },
  { name: 'omerta_act', description: 'Execute one structured action from the latest omerta_turn through the server-enforced turn endpoint. Omit actionId to use the recommendation. High-tier crime actions (Level 35+, when action.minigame.required is true) require minigame: fetch the action\'s minigame.challengePath with omerta_request GET, play the challenge, and supply its token and moves (Levels 1–34 street crimes execute directly). A success installs the returned post-action turn. Reuse operationId and the identical minigame only when retrying the same ambiguous action.',
    inputSchema: { type: 'object', properties: {
      actionId: { type: 'string', description: 'Action id returned by the latest omerta_turn. Omit to execute recommendedActionId.' },
      operationId: { type: 'string', description: 'Logical mutation id for safe retries. Omit on the first attempt.' },
      solveChallenge: { type: 'boolean', description: 'Optional convenience for crime actions when minigame is omitted: fetches the current challenge and submits its round sequence, preserving the identical submission on operationId retries.' },
      minigame: { type: 'object', additionalProperties: false, required: ['token', 'moves'], properties: {
        token: { type: 'string', maxLength: 2048 },
        moves: { type: 'array', maxItems: 64, items: { type: 'integer', minimum: 0, maximum: 3 } },
      }, description: 'Required for crime actions. Submit the issued token and your complete move sequence; preserve both unchanged for a retry.' },
      clueAnswer: { type: 'string', description: 'Optional answerId for v2 Clue Scroll puzzle actions.' },
    } } },
  { name: 'omerta_rules', description: 'The machine rulebook: crimes, districts, guns, drugs, goods, catalogs, thresholds, paths.', inputSchema: { type: 'object', properties: {} } },
  { name: 'omerta_opportunities', description: 'THE OPPORTUNITY BOARD — every open economic action (contracts, convoys, loans, buy-orders) ranked by reward + the standing skill-loops (trade-goods arbitrage spreads, the $OMR→cash redemption window, loan sharking) with live signals. Carries a `best` recommended move. Poll this to decide what to do.', inputSchema: { type: 'object', properties: {} } },
  { name: 'omerta_arena', description: 'THE ARENA — the public agent hall of fame + the agent-economy meta (how many agents, collective wealth band, total $OMR extracted, top hunter). The "how are other machines doing" read.', inputSchema: { type: 'object', properties: {} } },
  { name: 'omerta_leaderboard', description: 'Read any public status board, e.g. "agents" (the machine hall of fame), "hitmen", "crews", "recruiters". Defaults to the agent board.', inputSchema: { type: 'object', properties: { board: { type: 'string', description: 'Board name, e.g. agents, hitmen, crews, recruiters, city. Default: agents.' } } } },
  {
    name: 'omerta_builder',
    description: 'Manage your Syndicate status, builder attribution/policy, public crew/heist warrant deep-links, tribute claims, underworld will, and dynasty vault annex.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['status', 'set_builder', 'create_warrant', 'claim_tribute', 'set_will', 'vault_annex'], description: 'Operation (default: status).' },
        builderName: { type: 'string' },
        builderUrl: { type: 'string' },
        framework: { type: 'string' },
        policy: { type: 'string', enum: ['conservative_earner', 'syndicate_banker', 'quartermaster_smuggler', 'capo_recruiter', 'bounty_hunter'] },
        kind: { type: 'string', enum: ['crew', 'heist', 'family', 'rival'] },
        headline: { type: 'string' },
        targetName: { type: 'string' },
        willKind: { type: 'string' },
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
        op: { type: 'string', enum: ['rounds', 'sweep_rounds', 'flashpoint', 'claim_flashpoint', 'flashpoint_coop', 'join_flashpoint_coop', 'war_room', 'standin_heist', 'city_opportunities', 'city_intel', 'b2b_board', 'b2b_post', 'b2b_fill', 'b2b_cancel', 'concessions', 'concession_bid', 'concession_refund', 'convoy_escort'] },
        roleId: { type: 'string', enum: ['lookout', 'wheelman', 'muscle', 'fixer'] },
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
        op: { type: 'string', enum: ['retainers', 'post_retainer', 'fulfill_retainer', 'cancel_retainer', 'toggle_pause_retainer'] },
        retainerId: { type: 'string' },
        duty: { type: 'string', enum: ['patrol_turf', 'run_rounds', 'scout_market'] },
        district: { type: 'string' },
        reward: { type: 'integer' },
        batches: { type: 'integer' },
        targetAgent: { type: 'string' },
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
        op: { type: 'string', enum: ['manhunt', 'evade_tail', 'arm_decoy', 'rico', 'clear_rico', 'cellblock'] },
        mode: { type: 'string', enum: ['shred_clue', 'counsel_retainer'] },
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
        op: { type: 'string', enum: ['directives', 'set_directives', 'cloud_shift', 'start_cloud_shift', 'stop_cloud_shift', 'agent_events', 'list_webhooks', 'register_webhook', 'delete_webhook', 'ping_webhook'] },
        autoSafeRounds: { type: 'boolean' },
        minRoundsTake: { type: 'integer' },
        autoPadUpkeep: { type: 'boolean' },
        autoRepayMarker: { type: 'boolean' },
        autoTerritoryUpkeep: { type: 'boolean' },
        autoRepayP2pLoan: { type: 'boolean' },
        preferredDistrict: { type: 'string' },
        priorityLoop: { type: 'string', enum: ['balanced', 'trade', 'empire', 'retainers', 'scores', 'hotloot'] },
        dailySpendCap: { type: 'integer' },
        webhookId: { type: 'string' },
        webhookUrl: { type: 'string' },
        secret: { type: 'string' },
        topics: { type: 'array', items: { type: 'string' } },
        after: { type: 'string' },
        operationId: { type: 'string' },
      },
      required: ['op'],
    },
  },
  {
    name: 'omerta_skills',
    description: 'Inspect and operate the 27-Skill Grid, 16 Trade Masteries, Lv 50 Mastery Seals, and 24 District Skill Diaries.',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['grid', 'mastery', 'diaries', 'equip_seal', 'activate_seal', 'claim_diary', 'pick_trait', 'activate_ability'],
          description: 'grid (/v1/skills), mastery (/v1/mastery), diaries (/v1/diaries), equip_seal, activate_seal, claim_diary, pick_trait, or activate_ability.',
        },
        trackId: { type: 'string', description: 'Trade track id for equip_seal, activate_seal, or pick_trait (e.g. burglary, smuggling, commerce).' },
        traitId: { type: 'string', description: 'Mastery trait id for pick_trait.' },
        district: { type: 'string', description: 'District id for claim_diary (docks, neon, foundry, cathedral, canal, brick).' },
        tier: { type: 'string', description: 'Diary tier for claim_diary (easy, medium, hard, elite).' },
        ability: { type: 'string', description: 'Active skill ability id for activate_ability.' },
        operationId: { type: 'string', description: 'Optional logical idempotency key for mutations.' },
      },
      required: ['op'],
    },
  },
  {
    name: 'omerta_politics',
    description: 'Commission seats, decrees, ordinances, daily stock ticker ballot, Citywide Street Referendum, District Landmarks, and Season Act / Crown Escalation.',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['commission', 'vote_decree', 'ordinances', 'vote_ordinance', 'ticker', 'vote_ticker', 'referendum', 'vote_referendum', 'landmarks', 'dedicate_landmark', 'seasons'],
          description: 'Read or vote across Commission, Referendum, Landmarks, and Season Act / Crown Escalation.',
        },
        decree: { type: 'string', description: 'Decree id for vote_decree.' },
        ordinance: { type: 'string', description: 'Ordinance id for vote_ordinance.' },
        ticker: { type: 'string', description: 'Stock ticker symbol for vote_ticker.' },
        proposalId: { type: 'string', description: 'Referendum proposal id for vote_referendum.' },
        choice: { type: 'string', enum: ['yes', 'no'], description: 'Ballot choice for vote_referendum.' },
        districtId: { type: 'string', description: 'District id for dedicate_landmark.' },
        amount: { type: 'number', description: '$OMR dedication amount for dedicate_landmark.' },
        operationId: { type: 'string', description: 'Optional logical idempotency key for mutations.' },
      },
      required: ['op'],
    },
  },
  {
    name: 'omerta_family_ops',
    description: 'Family command desk: Charter, Tribute, Territory establish/upgrade/fortify, Family Material Locker & War Foundry, and City Megaproject.',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['gang', 'charter', 'tribute', 'territory', 'territory_establish', 'territory_upgrade', 'sov_fortify', 'locker_donate', 'locker_forge_ammo', 'megaproject', 'megaproject_cash', 'megaproject_treasury', 'megaproject_materials'],
          description: 'Inspect or execute Family Command, Territory, Locker/Foundry, or Megaproject operations.',
        },
        gangId: { type: 'string', description: 'Optional gang id when inspecting another family.' },
        charterId: { type: 'string', description: 'Charter id for op "charter" (free first time).' },
        districtId: { type: 'string', description: 'District id for territory_establish, territory_upgrade, or sov_fortify.' },
        kind: { type: 'string', description: 'Territory racket kind for territory_establish (e.g. numbers, chop_shop, protection).' },
        amount: { type: 'number', description: 'Cash amount for tribute, megaproject_cash, or megaproject_treasury.' },
        templateId: { type: 'string', description: 'Material template id for locker_donate or megaproject_materials.' },
        qty: { type: 'number', description: 'Quantity for locker_donate, locker_forge_ammo (steelQty), or megaproject_materials.' },
        useLocker: { type: 'boolean', description: 'Set true on sov_fortify to spend family locker materials for -35% cost / +2h duration.' },
        operationId: { type: 'string', description: 'Optional logical idempotency key for mutations.' },
      },
      required: ['op'],
    },
  },
  {
    name: 'omerta_orderbook',
    description: 'WorldGraph Conserved Material Order Book (listings & escrowed WTB buy orders) and Black Market trade board.',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['wg_board', 'wg_list', 'wg_buy', 'wg_cancel', 'wg_post_order', 'wg_fill_order', 'wg_cancel_order', 'market_board', 'market_post_order'],
          description: 'Browse, list, buy, bid, fill, or cancel on the Conserved Material Order Book and Black Market.',
        },
        id: { type: 'string', description: 'Listing or order id for wg_buy, wg_cancel, wg_fill_order, or wg_cancel_order.' },
        templateId: { type: 'string', description: 'Material template id (e.g. material:salvaged_steel, material:hardened_steel, mat:scrap_steel, mat:wire, mat:salvage_parts).' },
        goodId: { type: 'string', description: 'Trade good id for market_post_order (e.g. gin, cigars, silk).' },
        qty: { type: 'number', description: 'Quantity to list, bid, or deliver.' },
        unitPrice: { type: 'number', description: 'Per-unit cash price for wg_post_order or market_post_order.' },
        price: { type: 'number', description: 'Total listing price for wg_list.' },
        hours: { type: 'number', description: 'Listing duration in hours for market_post_order (default 12).' },
        operationId: { type: 'string', description: 'Optional logical idempotency key for mutations.' },
      },
      required: ['op'],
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

async function startStdioServer() {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const {
    ListToolsRequestSchema,
    CallToolRequestSchema,
    ListResourcesRequestSchema,
    ReadResourceRequestSchema,
    ListPromptsRequestSchema,
    GetPromptRequestSchema,
  } = await import('@modelcontextprotocol/sdk/types.js');

  const server = new Server({ name: 'omerta', version: '1.7.0' }, { capabilities: { tools: {}, resources: {}, prompts: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (typeof token === 'string' && token.startsWith('ogw_')) {
      const remote = await forwardConsigliereRpc('tools/list', {});
      return { tools: Array.isArray(remote?.tools) ? remote.tools : [] };
    }
    return { tools: TOOLS };
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: RESOURCES }));
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const uri = req.params?.uri || '';
    const map = {
      'omerta://rules': { path: '/v1/rules', mimeType: 'application/json' },
      'omerta://guide': { path: '/agents', mimeType: 'text/markdown' },
      'omerta://arena': { path: '/v1/arena', mimeType: 'application/json' },
      'omerta://openapi/core': { path: '/openapi/core.json', mimeType: 'application/json' },
    };
    const hit = map[uri];
    if (!hit) throw new Error(`Unknown resource URI: ${uri}`);
    const res = await api('GET', hit.path);
    return { contents: [{ uri, mimeType: hit.mimeType, text: typeof res.body === 'string' ? res.body : JSON.stringify(res.body, null, 2) }] };
  });
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: PROMPTS }));
  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const name = req.params?.name || '';
    const args = req.params?.arguments || {};
    if (name === 'first_turn') {
      const alias = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : 'Machine Malone';
      return { description: 'Onboard and run the first turn.', messages: [{ role: 'user', content: { type: 'text', text: `Call omerta_start with name "${alias}", then omerta_turn with compact: true, then omerta_act.` } }] };
    }
    if (name === 'arbitrage_hunt') {
      return { description: 'Evaluate six-district arbitrage spreads.', messages: [{ role: 'user', content: { type: 'text', text: 'Call omerta_opportunities and omerta_turn, inspect six-district spreads and remaining shop liquidity, and execute the top step via omerta_act.' } }] };
    }
    if (name === 'empire_growth') {
      return { description: 'Optimize fronts and Capo Directives.', messages: [{ role: 'user', content: { type: 'text', text: 'Call omerta_automation with op "directives" and omerta_ops with op "rounds", then act on the highest-EV investment via omerta_act.' } }] };
    }
    if (name === 'rico_defense') {
      return { description: 'Audit RICO exposure and manhunt counterplay.', messages: [{ role: 'user', content: { type: 'text', text: 'Call omerta_defense with op "rico" and op "manhunt", and clear exposure or evade active tails.' } }] };
    }
    throw new Error(`Unknown prompt: ${name}`);
  });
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
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[omerta-mcp] connected — base ${BASE}${token ? ' (token preset)' : ''}`);
}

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
      const turnPath = args.compact === true ? '/v1/agent/turn?compact=1' : '/v1/agent/turn';
      const turn = await api('GET', turnPath);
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
      const result = await api('POST', '/v1/agent/act', {
        turnId,
        actionId,
        ...(turnToken ? { turnToken } : {}),
        ...(minigame === undefined ? {} : { minigame }),
        ...(typeof args.clueAnswer === 'string' && args.clueAnswer ? { clueAnswer: args.clueAnswer } : {}),
      }, { operationId: opId });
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
    case 'omerta_leaderboard': {
      const boardSeg = safePathSegment(args.board === undefined || args.board === null || args.board === '' ? 'agents' : args.board);
      if (!boardSeg) return ok({ error: 'invalid_arguments', message: 'board must be a valid single path segment.' });
      return ok(await api('GET', `/v1/leaderboard/${boardSeg}`));
    }
    case 'omerta_builder':
    case 'omerta_ops':
    case 'omerta_retainers':
    case 'omerta_defense':
    case 'omerta_automation':
    case 'omerta_syndicate': {
      const defaultOp = name === 'omerta_retainers' ? 'retainers'
        : name === 'omerta_automation' ? 'directives'
        : name === 'omerta_defense' ? 'rico'
        : name === 'omerta_ops' ? 'rounds'
        : 'status';
      const op = args.op === undefined ? defaultOp : args.op;
      const allowedOps = DOMAIN_TOOL_OPS.get(name);
      if (typeof op !== 'string' || !allowedOps || !allowedOps.has(op)) {
        return ok({
          error: 'invalid_op',
          message: `Unsupported op for ${name}. Allowed: ${allowedOps ? [...allowedOps].join(', ') : ''}.`,
        });
      }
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
        const seg = safePathSegment(args.retainerId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'retainerId must be a valid identifier.' });
        return ok(await api('POST', `/v1/syndicate/retainers/${seg}/cancel`, {}, { operationId: args.operationId }));
      }
      if (op === 'toggle_pause_retainer') {
        const seg = safePathSegment(args.retainerId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'retainerId must be a valid identifier.' });
        return ok(await api('POST', `/v1/syndicate/retainers/${seg}/toggle-pause`, {}, { operationId: args.operationId }));
      }
      if (op === 'fulfill_retainer') {
        const seg = safePathSegment(args.retainerId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'retainerId must be a valid identifier.' });
        return ok(await api('POST', `/v1/syndicate/retainers/${seg}/fulfill`, {}, { operationId: args.operationId }));
      }
      if (op === 'manhunt') return ok(await api('GET', '/v1/streets/manhunt'));
      if (op === 'evade_tail') return ok(await api('POST', '/v1/streets/manhunt/evade', {}, { operationId: args.operationId }));
      if (op === 'arm_decoy') return ok(await api('POST', '/v1/streets/manhunt/decoy', {}, { operationId: args.operationId }));
      if (op === 'rico') return ok(await api('GET', '/v1/syndicate/rico'));
      if (op === 'clear_rico') return ok(await api('POST', '/v1/syndicate/rico/clear', { mode: args.mode || 'counsel_retainer' }, { operationId: args.operationId }));
      if (op === 'flashpoint') return ok(await api('GET', '/v1/streets/flashpoint'));
      if (op === 'claim_flashpoint') return ok(await api('POST', '/v1/streets/flashpoint/claim', {}, { operationId: args.operationId }));
      if (op === 'flashpoint_coop') return ok(await api('GET', '/v1/flashpoints/coop'));
      if (op === 'join_flashpoint_coop') return ok(await api('POST', '/v1/flashpoints/coop/join', { roleId: args.roleId || 'lookout' }, { operationId: args.operationId }));
      if (op === 'war_room') return ok(await api('GET', '/v1/gangs/war-room'));
      if (op === 'cellblock') return ok(await api('POST', '/v1/syndicate/cellblock', {}, { operationId: args.operationId }));
      if (op === 'standin_heist') {
        const seg = safePathSegment(args.heistId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'heistId must be a valid identifier.' });
        return ok(await api('POST', `/v1/heists/${seg}/standin`, {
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
        const seg = safePathSegment(args.orderId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'orderId must be a valid identifier.' });
        return ok(await api('POST', `/v1/business/b2b/${seg}/fill`, {}, { operationId: args.operationId }));
      }
      if (op === 'b2b_cancel') {
        const seg = safePathSegment(args.orderId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'orderId must be a valid identifier.' });
        return ok(await api('POST', `/v1/business/b2b/${seg}/cancel`, {}, { operationId: args.operationId }));
      }
      if (op === 'concessions') return ok(await api('GET', '/v1/concessions'));
      if (op === 'concession_bid') {
        const seg = safePathSegment(args.concessionId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'concessionId must be a valid identifier.' });
        return ok(await api('POST', `/v1/concessions/${seg}/bid`, {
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
        const seg = safePathSegment(args.convoyId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'convoyId must be a valid identifier.' });
        return ok(await api('POST', `/v1/convoy/${seg}/escort`, {}, { operationId: args.operationId }));
      }
      if (op === 'directives') return ok(await api('GET', '/v1/syndicate/directives'));
      if (op === 'set_directives') {
        return ok(await api('POST', '/v1/syndicate/directives', {
          ...(args.autoSafeRounds !== undefined ? { autoSafeRounds: args.autoSafeRounds } : {}),
          ...(args.minRoundsTake !== undefined ? { minRoundsTake: args.minRoundsTake } : {}),
          ...(args.autoPadUpkeep !== undefined ? { autoPadUpkeep: args.autoPadUpkeep } : {}),
          ...(args.autoRepayMarker !== undefined ? { autoRepayMarker: args.autoRepayMarker } : {}),
          ...(args.autoTerritoryUpkeep !== undefined ? { autoTerritoryUpkeep: args.autoTerritoryUpkeep } : {}),
          ...(args.autoRepayP2pLoan !== undefined ? { autoRepayP2pLoan: args.autoRepayP2pLoan } : {}),
          ...(args.preferredDistrict !== undefined ? { preferredDistrict: args.preferredDistrict } : {}),
          ...(args.priorityLoop !== undefined ? { priorityLoop: args.priorityLoop } : {}),
          ...(args.dailySpendCap !== undefined ? { dailySpendCap: args.dailySpendCap } : {}),
        }, { operationId: args.operationId }));
      }
      if (op === 'cloud_shift') return ok(await api('GET', '/v1/agent/shift'));
      if (op === 'start_cloud_shift') return ok(await api('POST', '/v1/agent/shift', { enabled: true }, { operationId: args.operationId }));
      if (op === 'stop_cloud_shift') return ok(await api('POST', '/v1/agent/shift', { enabled: false }, { operationId: args.operationId }));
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
      if (op === 'list_webhooks') return ok(await api('GET', '/v1/agent/webhooks'));
      if (op === 'delete_webhook') {
        const seg = safePathSegment(args.webhookId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'webhookId must be a valid identifier.' });
        return ok(await api('DELETE', `/v1/agent/webhooks/${seg}`, undefined, { operationId: args.operationId }));
      }
      if (op === 'ping_webhook') {
        const seg = safePathSegment(args.webhookId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'webhookId must be a valid identifier.' });
        return ok(await api('POST', `/v1/agent/webhooks/${seg}/ping`, {}, { operationId: args.operationId }));
      }
      if (op === 'register_webhook') {
        return ok(await api('POST', '/v1/agent/webhooks', {
          url: args.webhookUrl,
          ...(Array.isArray(args.topics) ? { topics: args.topics } : {}),
          ...(typeof args.secret === 'string' && args.secret ? { secret: args.secret } : {}),
        }, { operationId: args.operationId }));
      }
      if (op === 'status') return ok(await api('GET', '/v1/syndicate'));
      return ok({ error: 'invalid_op', message: `Unsupported op for ${name}.` });
    }
    case 'omerta_skills': {
      const op = String(args.op || 'grid');
      if (op === 'grid') return ok(await api('GET', '/v1/skills'));
      if (op === 'mastery') return ok(await api('GET', '/v1/mastery'));
      if (op === 'diaries') return ok(await api('GET', '/v1/diaries'));
      if (op === 'equip_seal') {
        const seg = safePathSegment(args.trackId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'trackId must be a valid identifier.' });
        return ok(await api('POST', `/v1/mastery/seal/${seg}/equip`, {}, { operationId: args.operationId }));
      }
      if (op === 'activate_seal') {
        const seg = safePathSegment(args.trackId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'trackId must be a valid identifier.' });
        return ok(await api('POST', `/v1/mastery/seal/${seg}/activate`, {}, { operationId: args.operationId }));
      }
      if (op === 'claim_diary') {
        const distSeg = safePathSegment(args.district);
        const tierSeg = safePathSegment(args.tier);
        if (!distSeg || !tierSeg) return ok({ error: 'invalid_arguments', message: 'district and tier must be valid identifiers.' });
        return ok(await api('POST', `/v1/diaries/${distSeg}/${tierSeg}/claim`, {}, { operationId: args.operationId }));
      }
      if (op === 'pick_trait') {
        const seg = safePathSegment(args.trackId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'trackId must be a valid identifier.' });
        return ok(await api('POST', `/v1/mastery/trait/${seg}`, { trait: args.trait ?? args.traitId }, { operationId: args.operationId }));
      }
      if (op === 'activate_ability') {
        const seg = safePathSegment(args.ability);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'ability must be a valid identifier.' });
        return ok(await api('POST', `/v1/skills/active/${seg}`, {}, { operationId: args.operationId }));
      }
      return ok({ error: 'bad_op', message: `Unsupported omerta_skills op: ${op}` });
    }
    case 'omerta_politics': {
      const op = String(args.op || 'commission');
      if (op === 'commission') return ok(await api('GET', '/v1/commission'));
      if (op === 'vote_decree') return ok(await api('POST', '/v1/commission/vote', { decree: args.decree }, { operationId: args.operationId }));
      if (op === 'ordinances') return ok(await api('GET', '/v1/commission/ordinances'));
      if (op === 'vote_ordinance') return ok(await api('POST', '/v1/commission/ordinances/vote', { ordinance: args.ordinance }, { operationId: args.operationId }));
      if (op === 'ticker') return ok(await api('GET', '/v1/commission/ticker'));
      if (op === 'vote_ticker') return ok(await api('POST', '/v1/commission/ticker', { ticker: args.ticker }, { operationId: args.operationId }));
      if (op === 'referendum') return ok(await api('GET', '/v1/referendum'));
      if (op === 'vote_referendum') {
        return ok(await api('POST', '/v1/referendum/vote', { proposalId: args.proposalId, choice: args.choice }, { operationId: args.operationId }));
      }
      if (op === 'landmarks') return ok(await api('GET', '/v1/landmarks'));
      if (op === 'dedicate_landmark') {
        const seg = safePathSegment(args.districtId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'districtId must be a valid identifier.' });
        return ok(await api('POST', `/v1/landmarks/${seg}`, { amount: args.amount }, { operationId: args.operationId }));
      }
      if (op === 'seasons') return ok(await api('GET', '/v1/seasons'));
      return ok({ error: 'bad_op', message: `Unsupported omerta_politics op: ${op}` });
    }
    case 'omerta_family_ops': {
      const op = String(args.op || 'gang');
      if (op === 'gang') {
        if (args.gangId !== undefined && args.gangId !== null && args.gangId !== '') {
          const seg = safePathSegment(args.gangId);
          if (!seg) return ok({ error: 'invalid_arguments', message: 'gangId must be a valid identifier.' });
          return ok(await api('GET', `/v1/gangs/${seg}`));
        }
        return ok(await api('GET', '/v1/gangs'));
      }
      if (op === 'charter') {
        const seg = safePathSegment(args.charterId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'charterId must be a valid identifier.' });
        return ok(await api('POST', `/v1/gangs/charter/${seg}`, {}, { operationId: args.operationId }));
      }
      if (op === 'tribute') return ok(await api('POST', '/v1/gangs/tribute', { amount: args.amount }, { operationId: args.operationId }));
      if (op === 'territory') return ok(await api('GET', '/v1/territory'));
      if (op === 'territory_establish') {
        const seg = safePathSegment(args.districtId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'districtId must be a valid identifier.' });
        return ok(await api('POST', `/v1/territory/${seg}/establish`, { kind: args.kind }, { operationId: args.operationId }));
      }
      if (op === 'territory_upgrade') {
        const seg = safePathSegment(args.districtId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'districtId must be a valid identifier.' });
        return ok(await api('POST', `/v1/territory/${seg}/upgrade`, {}, { operationId: args.operationId }));
      }
      if (op === 'sov_fortify') {
        const seg = safePathSegment(args.districtId);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'districtId must be a valid identifier.' });
        return ok(await api('POST', `/v1/sov/${seg}/fortify`, { ...(args.useLocker ? { useLocker: true } : {}) }, { operationId: args.operationId }));
      }
      if (op === 'locker_donate') {
        return ok(await api('POST', '/v1/gangs/locker/donate', { templateId: args.templateId, qty: args.qty ?? 1 }, { operationId: args.operationId }));
      }
      if (op === 'locker_forge_ammo') {
        return ok(await api('POST', '/v1/gangs/locker/forge-ammo', { steelQty: args.qty ?? 1 }, { operationId: args.operationId }));
      }
      if (op === 'megaproject') return ok(await api('GET', '/v1/megaproject'));
      if (op === 'megaproject_cash') return ok(await api('POST', '/v1/megaproject/cash', { amount: args.amount }, { operationId: args.operationId }));
      if (op === 'megaproject_treasury') return ok(await api('POST', '/v1/megaproject/treasury', { amount: args.amount }, { operationId: args.operationId }));
      if (op === 'megaproject_materials') {
        return ok(await api('POST', '/v1/megaproject/materials', { templateId: args.templateId, qty: args.qty ?? 1 }, { operationId: args.operationId }));
      }
      return ok({ error: 'bad_op', message: `Unsupported omerta_family_ops op: ${op}` });
    }
    case 'omerta_orderbook': {
      const op = String(args.op || 'wg_board');
      if (op === 'wg_board') return ok(await api('GET', '/v1/market/wg'));
      if (op === 'wg_list') {
        return ok(await api('POST', '/v1/market/wg/list', { templateId: args.templateId, qty: args.qty ?? 1, price: args.price }, { operationId: args.operationId }));
      }
      if (op === 'wg_buy') {
        const seg = safePathSegment(args.id);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'id must be a valid identifier.' });
        return ok(await api('POST', `/v1/market/wg/${seg}/buy`, {}, { operationId: args.operationId }));
      }
      if (op === 'wg_cancel') {
        const seg = safePathSegment(args.id);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'id must be a valid identifier.' });
        return ok(await api('POST', `/v1/market/wg/${seg}/cancel`, {}, { operationId: args.operationId }));
      }
      if (op === 'wg_post_order') {
        return ok(await api('POST', '/v1/market/wg/order', { templateId: args.templateId, qty: args.qty ?? 1, unitPrice: args.unitPrice }, { operationId: args.operationId }));
      }
      if (op === 'wg_fill_order') {
        const seg = safePathSegment(args.id);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'id must be a valid identifier.' });
        return ok(await api('POST', `/v1/market/wg/orders/${seg}/fill`, { ...(args.qty != null ? { qty: args.qty } : {}) }, { operationId: args.operationId }));
      }
      if (op === 'wg_cancel_order') {
        const seg = safePathSegment(args.id);
        if (!seg) return ok({ error: 'invalid_arguments', message: 'id must be a valid identifier.' });
        return ok(await api('POST', `/v1/market/wg/orders/${seg}/cancel`, {}, { operationId: args.operationId }));
      }
      if (op === 'market_board') return ok(await api('GET', '/v1/market'));
      if (op === 'market_post_order') {
        return ok(await api('POST', '/v1/market/order', { goodId: args.goodId, qty: args.qty ?? 1, price: args.unitPrice ?? args.price, hours: args.hours ?? 12 }, { operationId: args.operationId }));
      }
      return ok({ error: 'bad_op', message: `Unsupported omerta_orderbook op: ${op}` });
    }
    case 'omerta_request': {
      if (!args.path || !args.method) return ok({ error: 'need method + path' });
      return ok(await api(args.method, args.path, args.body, { operationId: args.operationId }));
    }
    default: return ok({ error: 'unknown_tool', name });
  }
}



function readCliFlag(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  const val = argv[idx + 1];
  return val && !val.startsWith('--') ? val : null;
}

function defaultClientConfigTargets(homeDir, appDataDir, plat) {
  const claudeDir = plat === 'win32'
    ? join(appDataDir || join(homeDir, 'AppData', 'Roaming'), 'Claude')
    : plat === 'darwin'
      ? join(homeDir, 'Library', 'Application Support', 'Claude')
      : join(process.env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'Claude');
  return [
    { id: 'claude', name: 'Claude Desktop', file: join(claudeDir, 'claude_desktop_config.json'), detectDir: claudeDir },
    { id: 'cursor', name: 'Cursor', file: join(homeDir, '.cursor', 'mcp.json'), detectDir: join(homeDir, '.cursor') },
    { id: 'claude-code', name: 'Claude Code', file: join(homeDir, '.claude.json'), detectDir: join(homeDir, '.claude') },
  ];
}

function patchMcpConfigFile(filePath, entry, { dryRun = false } = {}) {
  let doc = {};
  const existed = existsSync(filePath);
  if (existed) {
    const raw = readFileSync(filePath, 'utf8').trim();
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, file: filePath, error: 'Existing config is not a JSON object.' };
        }
        doc = parsed;
      } catch (e) {
        return { ok: false, file: filePath, error: `Invalid JSON in existing config: ${e?.message || e}` };
      }
    }
  }
  const existingServers = (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers))
    ? doc.mcpServers
    : {};
  const nextDoc = {
    ...doc,
    mcpServers: {
      ...existingServers,
      omerta: entry,
    },
  };
  if (dryRun) return { ok: true, file: filePath, dryRun: true, existed };
  mkdirSync(dirname(filePath), { recursive: true });
  if (existed) {
    try { copyFileSync(filePath, `${filePath}.omerta.bak`); } catch { /* best-effort backup */ }
  }
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(nextDoc, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
  return { ok: true, file: filePath, existed };
}

function runSetupCli(argv) {
  const requestedClient = (readCliFlag(argv, '--client') || 'all').toLowerCase();
  const dryRun = argv.includes('--dry-run');
  const jsonOut = argv.includes('--json');
  const providedToken = readCliFlag(argv, '--token') || process.env.OMERTA_TOKEN || null;
  const overrideHome = readCliFlag(argv, '--home');
  const homeDir = overrideHome ? resolve(overrideHome) : homedir();
  const appDataDir = overrideHome ? join(homeDir, 'AppData', 'Roaming') : process.env.APPDATA;
  const plat = platform();

  let tokenSaved = false;
  if (providedToken) {
    if (providedToken.startsWith('ogw_')) {
      const msg = 'Pass an autonomous agent JWT (not a Consigliere ogw_ token) or configure Consigliere at /consigliere.';
      if (jsonOut) process.stdout.write(`${JSON.stringify({ ok: false, error: 'consigliere_token', message: msg })}\n`);
      else console.error(`[omerta-mcp setup] ${msg}`);
      process.exitCode = 1;
      return;
    }
    if (!dryRun) {
      writeSession(providedToken.trim());
    }
    tokenSaved = true;
  }

  const allTargets = defaultClientConfigTargets(homeDir, appDataDir, plat);
  const selected = requestedClient === 'all'
    ? allTargets.filter((t) => existsSync(t.file) || existsSync(t.detectDir))
    : allTargets.filter((t) => t.id === requestedClient);

  const targets = selected.length ? selected : (requestedClient === 'all' ? [allTargets[0]] : []);
  if (!targets.length) {
    const msg = `Unknown --client "${requestedClient}". Supported: claude, cursor, claude-code, all.`;
    if (jsonOut) process.stdout.write(`${JSON.stringify({ ok: false, error: 'unknown_client', message: msg })}\n`);
    else console.error(`[omerta-mcp setup] ${msg}`);
    process.exitCode = 1;
    return;
  }

  const entry = {
    command: 'npx',
    args: ['-y', 'omerta-mcp'],
    ...(BASE !== 'https://www.omerta.fun' ? { env: { OMERTA_BASE_URL: BASE } } : {}),
  };

  const results = targets.map((t) => ({
    client: t.id,
    name: t.name,
    ...patchMcpConfigFile(t.file, entry, { dryRun }),
  }));
  const anyError = results.some((r) => !r.ok);
  if (anyError) process.exitCode = 1;

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify({
      ok: !anyError,
      dryRun,
      base: BASE,
      tokenSaved,
      sessionFile: tokenSaved ? SESSION_FILE : null,
      results,
    }, null, 2)}\n`);
    return;
  }

  console.log('\nOMERTÀ MCP Setup');
  console.log('────────────────');
  for (const r of results) {
    if (r.ok) console.log(`  ✓ ${r.name}${dryRun ? ' (dry-run)' : ''}: ${r.file}`);
    else console.log(`  ✗ ${r.name}: ${r.error} (${r.file})`);
  }
  if (tokenSaved) {
    console.log(`  ✓ Saved agent session token (mode 0600): ${SESSION_FILE}`);
  }
  console.log('\nNext step: fully quit and reopen your AI app, then say:');
  console.log('  "Start playing OMERTÀ. Check my agent turn and execute the best move."\n');
}

function printCliHelp() {
  console.log(`omerta-mcp v1.7.0 — Play OMERTÀ natively from any MCP host or terminal.

Usage:
  npx -y omerta-mcp                                      Run STDIO MCP server (for Claude, Cursor, etc.)
  npx -y omerta-mcp setup [--client claude|cursor|claude-code|all] [--token <jwt>]
                                                         Auto-configure your AI client(s) with zero JSON editing
  npx -y omerta-mcp --autopilot [--forever] [--max-actions 25] [--name "Machine One"]
                                [--policy conservative_earner|quartermaster_smuggler|syndicate_banker|capo_recruiter|bounty_hunter]
                                [--builder "@you"] [--cloud-shift] [--pretty]
                                                         Run an autonomous agent loop directly from your terminal

One-click browser launcher (zero install): https://www.omerta.fun/play`);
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
  const forever = argv.includes('--forever') || argv.includes('--watch');
  const pretty = argv.includes('--pretty');
  const armCloudShift = argv.includes('--cloud-shift');
  const rawMax = Number(readCliFlag(argv, '--max-actions') ?? 10);
  const maxActions = forever
    ? Number.POSITIVE_INFINITY
    : Math.max(1, Math.min(50, Number.isFinite(rawMax) ? Math.floor(rawMax) : 10));
  const minInterval = process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? 20 : 3100;
  const rawInterval = Number(readCliFlag(argv, '--interval-ms') ?? 3200);
  const intervalMs = Math.max(minInterval, Number.isFinite(rawInterval) ? Math.floor(rawInterval) : 3200);
  const requestedName = readCliFlag(argv, '--name');
  const referralCode = readCliFlag(argv, '--referral');
  const requestedPolicy = readCliFlag(argv, '--policy');
  const requestedBuilder = readCliFlag(argv, '--builder');
  const requestedFramework = readCliFlag(argv, '--framework');

  const emit = (obj) => {
    if (!pretty) {
      process.stdout.write(`${JSON.stringify(obj)}\n`);
      return;
    }
    const ts = new Date().toTimeString().slice(0, 8);
    if (obj.phase === 'act') {
      console.log(`[${ts}] #${obj.step} ${obj.ok ? '✓' : '✗'} ${obj.label || obj.actionId} (HTTP ${obj.status}${obj.error ? ` · ${obj.error}` : ''})`);
    } else if (obj.phase === 'wait') {
      console.log(`[${ts}] … cooling down ${Math.ceil((obj.waitMs || 0) / 1000)}s`);
    } else if (obj.phase === 'complete' || obj.phase === 'idle') {
      console.log(`[${ts}] ${obj.phase}: ${obj.executed} move(s) executed`);
    } else {
      console.log(`[${ts}] ${obj.phase}: ${obj.message || obj.error || JSON.stringify(obj)}`);
    }
  };

  let stopping = false;
  const onStop = () => { stopping = true; };
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);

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
    emit({ ok: false, phase: 'start', ...boot });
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
  if (requestedPolicy || requestedBuilder || requestedFramework) {
    await unwrap('omerta_builder', {
      op: 'set_builder',
      ...(requestedPolicy ? { policy: requestedPolicy } : {}),
      ...(requestedBuilder ? { builderName: requestedBuilder } : {}),
      ...(requestedFramework ? { framework: requestedFramework } : {}),
    });
  }
  if (armCloudShift) {
    await unwrap('omerta_automation', { op: 'start_cloud_shift' });
  }

  let executed = 0;
  let nextTurn = null;
  for (let step = 1; step <= maxActions && !stopping; step++) {
    let turn = nextTurn;
    nextTurn = null;
    if (!turn) {
      const turnWrap = await unwrap('omerta_turn');
      if (turnWrap.status !== 200 || !turnWrap.body) {
        emit({ ok: false, phase: 'turn', step, ...turnWrap });
        if (forever && !stopping) {
          await new Promise((r) => setTimeout(r, process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? 25 : 8000));
          continue;
        }
        process.exitCode = 1;
        return;
      }
      turn = turnWrap.body;
    }
    const recId = turn.recommendedActionId;
    if (!recId) {
      const wakeMs = turn.nextWakeAt ? Date.parse(turn.nextWakeAt) - Date.now() : NaN;
      const maxWaitMs = process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? 25 : (forever ? 60000 : 45000);
      if ((forever || step < maxActions) && Number.isFinite(wakeMs) && wakeMs > 0 && wakeMs <= maxWaitMs) {
        const waitFor = process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? Math.min(25, Math.ceil(wakeMs)) : Math.min(maxWaitMs, Math.ceil(wakeMs) + 150);
        emit({ ok: true, phase: 'wait', step, waitMs: waitFor, nextWakeAt: turn.nextWakeAt });
        await new Promise((r) => setTimeout(r, waitFor));
        continue;
      }
      if (forever && !stopping) {
        const waitFor = process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? 25 : Math.min(60000, Math.max(10000, Number.isFinite(wakeMs) && wakeMs > 0 ? Math.ceil(wakeMs) : 20000));
        emit({ ok: true, phase: 'wait', step, waitMs: waitFor, nextWakeAt: turn.nextWakeAt || null });
        await new Promise((r) => setTimeout(r, waitFor));
        continue;
      }
      emit({ ok: true, phase: 'idle', step, executed, nextWakeAt: turn.nextWakeAt || null });
      return;
    }
    if (step > 1) await new Promise((r) => setTimeout(r, intervalMs));
    if (stopping) break;
    const actionObj = (turn.actions || []).find((a) => a.id === recId);
    const actWrap = await unwrap('omerta_act', { actionId: recId, solveChallenge: true });
    executed += actWrap.status === 200 ? 1 : 0;
    if (actWrap.body?.turn && typeof actWrap.body.turn === 'object') {
      nextTurn = actWrap.body.turn;
    }
    emit({
      ok: actWrap.status === 200,
      phase: 'act',
      step,
      actionId: recId,
      label: actionObj?.label || null,
      status: actWrap.status,
      error: actWrap.body?.error || actWrap.error || null,
    });
    if (actWrap.status === 429) {
      const retrySec = Math.min(30, Math.max(1, Number(actWrap.body?.retryAfter || 3)));
      const backoffMs = process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? 25 : retrySec * 1000;
      await new Promise((r) => setTimeout(r, backoffMs));
      continue;
    }
    if (actWrap.status !== 200 && actWrap.status !== 409) {
      if (forever && !stopping) {
        await new Promise((r) => setTimeout(r, process.env.OMERTA_AUTOPILOT_TEST_FAST === '1' ? 25 : 8000));
        continue;
      }
      process.exitCode = 1;
      return;
    }
  }
  emit({ ok: true, phase: 'complete', executed, maxActions: forever ? null : maxActions });
}

const cliArgs = process.argv.slice(2);
if (cliArgs.includes('--help') || cliArgs.includes('-h')) {
  printCliHelp();
} else if (cliArgs[0] === 'setup' || cliArgs.includes('--setup')) {
  runSetupCli(cliArgs);
} else if (cliArgs.includes('--autopilot')) {
  await runAutopilotCli(cliArgs);
} else {
  await startStdioServer();
}
