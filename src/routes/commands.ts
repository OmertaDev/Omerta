import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Live Command Center projection (/v1/commands and /v1/projections) + server-signed command execution + UI workspace routes.
import * as G from '../game.ts';
import * as E from '../economy.ts';
import * as Business from '../business.ts';
import * as Territory from '../territory.ts';
import * as Kitchen from '../kitchen.ts';
import * as Convoy from '../convoy.ts';
import * as Growth from '../growth.ts';
import * as Career from '../career.ts';
import * as Hustle from '../hustle.ts';
import * as HotLoot from '../hotloot.ts';
import * as WorldGraph from '../worldgraph.ts';
import * as Items from '../items.ts';
import { agentTurn } from '../agentturn.ts';
import { collectWarBondLockHooks, createConvoyCollectLockHooks } from '../agent-dispatch.ts';
import { DISTRICTS, dayOf, jailed, hospitalized, safeHoused, witproActive, levelOf } from '../rules.ts';
import { isDbDown } from '../dbhealth.ts';
import { reportUnhandledError } from '../observability.ts';

type JsonMap = Record<string, unknown>;

interface AuthedReq extends FastifyRequest {
  reqId?: string;
}

function reqSub(req: FastifyRequest): string {
  const user = req.user as { sub?: string } | undefined;
  return String(user?.sub || '');
}

interface RegisterCommandsDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  readPlayer?: (accountId: string) => Promise<JsonMap>;
}

interface VerifiedCommand {
  op: string;
  args: Array<string | number>;
  confirm: boolean;
  nonce: string;
  tokenHash: string;
}

interface DistrictDef {
  id: string;
  name?: string;
}

interface BlockerEntry {
  kind?: string;
  code?: string;
  message?: string;
  label?: string;
  required?: unknown;
  current?: unknown;
  templateId?: string;
  availableAt?: string;
}

interface AgentActionItem {
  id?: string;
  kind?: string;
  label?: string;
  path?: string;
  body?: JsonMap;
  executable?: boolean;
  minigame?: { required?: boolean };
  puzzle?: { required?: boolean };
  cost?: { cash?: number; energy?: number; nerve?: number };
  risk?: { level?: string };
  ev?: { basis?: string };
  blockedBy?: BlockerEntry[];
}

interface MysteryNodeView {
  id: string;
  type?: string;
  title?: string;
  description?: string;
  status?: string;
  available?: boolean;
  blockedBy?: BlockerEntry[];
  options?: Array<{ id: string; title?: string; description?: string; consequence?: string; chosen?: boolean }>;
  actions?: Array<{ available?: boolean; blockedBy?: BlockerEntry[]; body?: { optionId?: string; interactionId?: string } }>;
  completedAt?: string;
}

interface MysteryProjectionView {
  instanceId: string;
  status: string;
  graph: { id: string; title?: string; version?: number };
  nodes?: MysteryNodeView[];
}

interface MysteryCatalogEntry {
  graphId: string;
  title?: string;
  description?: string;
  started?: boolean;
  status?: string;
  instanceId?: string;
  season?: string;
  district?: string;
}

interface RecipeIO {
  templateId?: string;
  quantity?: number;
  title?: string;
}

interface RecipeCatalogItem {
  id: string;
  title: string;
  description?: string;
  cashCost?: number;
  inputs?: RecipeIO[];
  outputs?: RecipeIO[];
  available?: boolean;
  blockedBy?: BlockerEntry[];
}

interface InventoryStack {
  templateId: string;
  qty?: number;
  quality?: string;
}

interface InventoryItem {
  id: string;
  templateId: string;
  state?: string;
}

interface InventoryResult {
  stacks: InventoryStack[];
  items: InventoryItem[];
}

interface CarRow {
  id: string;
  listed?: boolean;
  pledged?: boolean;
  minted_onchain?: boolean;
  race_limit?: unknown;
  pink_slip?: boolean;
}

interface ArbEdge {
  good?: string;
  name?: string;
  buyIn?: string;
  sellIn?: string;
  buyPrice?: number;
  sellPrice?: number;
  spread?: number;
  spreadPct?: number;
  stock?: number;
  buying?: number;
  refreshAt?: string;
}

interface CityOpportunityRaw {
  type?: string;
  note?: string;
  reward?: number | null;
  endpoint?: string;
  targetId?: string;
  convoyId?: string;
  loanId?: string;
  listingId?: string;
  expiresInSeconds?: number;
  arrivesInSeconds?: number;
  risk?: string;
}

interface CommandItem {
  commandId: string;
  commandType: string;
  label: string;
  description: string;
  availability: 'AVAILABLE' | 'BLOCKED' | 'LOCKED' | 'IN_PROGRESS' | 'EXPIRED' | 'COMPLETED';
  blockers: Array<{ kind: string; message: string }>;
  costs: Array<{ quantity: number; kind?: string; templateId?: string }>;
  committedResources: unknown[];
  risk: Array<{ message: string }>;
  subject?: { type: string; id: string };
  confirmation?: { required: boolean; message?: string };
  executionIdentity?: { executionId: string };
  expiresAt?: string;
}

interface OpportunityItem {
  opportunityId: string;
  category: string;
  label: string;
  description: string;
  whyKnown: string;
  whyItMatters: string;
  timeRemainingSeconds?: number | null;
  risk?: string[];
  commandIds: string[];
}

const EPHEMERAL_COMMAND_SECRET = crypto.randomBytes(32).toString('hex');
const COMMAND_TTL_S = 15 * 60;

function commandSecret(): string {
  return process.env.COMMAND_TOKEN_SECRET || process.env.JWT_SECRET || EPHEMERAL_COMMAND_SECRET;
}

function shortHash(value: string): string {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

function districtName(id: unknown): string {
  const key = String(id || '');
  const list = DISTRICTS as unknown as DistrictDef[];
  return list.find((d) => d.id === key)?.name || key || 'Unknown';
}

function signExecutionId(
  accountId: string,
  characterId: string,
  op: string,
  args: Array<string | number> = [],
  confirm = false,
): string | null {
  const exp = Math.floor(Date.now() / 1000) + COMMAND_TTL_S;
  const nonce = crypto.randomBytes(6).toString('base64url');
  const tuple = [shortHash(accountId), shortHash(characterId), exp, confirm ? 1 : 0, nonce, op, ...args];
  const raw = Buffer.from(JSON.stringify(tuple), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', commandSecret()).update(raw).digest('base64url').slice(0, 22);
  const token = `cmd_${raw}.${sig}`;
  // Server HTTP Idempotency-Key max length is 200 chars; Command Center sends executionId as Idempotency-Key.
  return token.length <= 196 ? token : null;
}

function verifyExecutionId(
  token: string,
  accountId: string,
  characterId: string,
): VerifiedCommand | null {
  if (typeof token !== 'string' || !token.startsWith('cmd_') || !token.includes('.')) return null;
  const body = token.slice(4);
  const dot = body.lastIndexOf('.');
  if (dot <= 0) return null;
  const raw = body.slice(0, dot);
  const sig = body.slice(dot + 1);
  const expected = crypto.createHmac('sha256', commandSecret()).update(raw).digest('base64url').slice(0, 22);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length < 6) return null;
    const [accH, chH, exp, confirmFlag, nonce, op, ...args] = parsed as [unknown, unknown, unknown, unknown, unknown, unknown, ...Array<string | number>];
    if (accH !== shortHash(accountId) || chH !== shortHash(characterId)) return null;
    if (!Number.isFinite(Number(exp)) || Number(exp) <= Math.floor(Date.now() / 1000)) return null;
    if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{6,24}$/.test(nonce)) return null;
    if (typeof op !== 'string' || !op) return null;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
    return { op, args, confirm: Number(confirmFlag) === 1, nonce, tokenHash };
  } catch {
    return null;
  }
}

function safeError(error: unknown, req: AuthedReq, reply: FastifyReply) {
  reply.header('cache-control', 'no-store');
  const err = (error && typeof error === 'object' ? error : {}) as { statusCode?: number; code?: string; message?: string };
  if (err.statusCode === 401) return reply.code(401).send({ error: 'unauthorized', message: 'A valid bearer token is required.' });
  if (isDbDown(error)) return reply.code(503).send({ error: 'db_down', message: 'The database is temporarily unavailable.' });
  if (err.code === 'no_character') return reply.code(404).send({ error: 'no_character', message: 'Create a character first.' });
  if (err.code === 'bad_command_request') return reply.code(400).send({ error: 'bad_command_request', message: 'Invalid command request.' });
  if (err.code && ['contention', '40001', '40P01', '55P03'].includes(err.code)) {
    return reply.code(409).send({ error: 'contention', message: 'Refresh before trying again.' });
  }
  if (error instanceof G.GameError) {
    return reply.code(400).send({ error: error.code || 'bad_request', message: error.message || 'Invalid command request.' });
  }
  const status = Number(err.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return reply.code(status).send({
      error: typeof err.code === 'string' && /^[A-Za-z0-9_]+$/.test(err.code) ? err.code : 'bad_request',
      message: err.message || 'Invalid request.',
    });
  }
  void reportUnhandledError(error, {
    service: 'omerta-api',
    surface: 'commands',
    method: req?.method,
    url: req?.url,
    reqId: req?.reqId,
    statusCode: 500,
  });
  return reply.code(500).send({ error: 'internal', message: 'The view could not be loaded.' });
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.ceil(Number(seconds || 0)));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.ceil(s / 60)}m`;
  const h = Math.floor(s / 3600);
  const m = Math.ceil((s % 3600) / 60);
  return m === 60 ? `${h + 1}h` : m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function formatBlockerMessage(b: BlockerEntry | string | null | undefined): string {
  if (!b) return '';
  if (typeof b === 'string') return b.replace(/[_-]+/g, ' ');
  if (b.message) return String(b.message);
  if (b.label) return String(b.label);
  if (b.code === 'location' && b.required) return `Travel to ${districtName(b.required)}`;
  if (b.code === 'level' && b.required) return `Requires level ${String(b.required)}`;
  if (b.code === 'cash' && b.required) return `Requires $${Number(b.required).toLocaleString('en-US')}`;
  if (b.code === 'material_quantity' && b.templateId) {
    const templates = WorldGraph.ITEM_TEMPLATES as Record<string, { title?: string } | undefined>;
    const title = templates[b.templateId]?.title || String(b.templateId).replace(/^[a-z]+:/, '').replace(/_/g, ' ');
    return `Need ${Number(b.required || 1)} ${title} (${Number(b.current || 0)} held)`;
  }
  if (b.code === 'owns_car') return 'Need an unlisted, unpledged garage car';
  if (b.code === 'graph_dependency') return 'Finish the prior case step first';
  if (b.code === 'expired') return 'This timed window has closed';
  if (b.code) return String(b.code).replace(/[_-]+/g, ' ');
  return '';
}

function mapActionToOpcode(action: AgentActionItem): { op: string; args: Array<string | number>; confirm?: boolean } | null {
  if (!action || action.executable === false) return null;
  if (action.minigame?.required || action.puzzle?.required) return null;
  const kind = String(action.kind || '');
  const path = String(action.path || '');
  const tail = (prefix: string) => (path.startsWith(prefix) ? decodeURIComponent(path.slice(prefix.length)) : '');
  switch (kind) {
    case 'crime': {
      const crimeId = tail('/v1/crimes/');
      const approach = String(action.body?.approach || 'standard');
      return crimeId ? { op: 'cr', args: [crimeId, approach] } : null;
    }
    case 'checkin':
      return { op: 'ck', args: [] };
    case 'heal':
    case 'hospital_heal':
      return { op: 'hl', args: [] };
    case 'business_collect':
      return { op: 'bc', args: [] };
    case 'business_upkeep':
      return { op: 'bu', args: [] };
    case 'territory_collect':
      return { op: 'tc', args: [] };
    case 'territory_upkeep':
      return { op: 'tu', args: [] };
    case 'kitchen_collect':
      return { op: 'kc', args: [] };
    case 'daily_claim': {
      const dailyId = tail('/v1/daily/').replace(/\/claim$/, '');
      return dailyId ? { op: 'dl', args: [dailyId] } : null;
    }
    case 'onboard_claim': {
      const taskId = tail('/v1/onboard/').replace(/\/claim$/, '');
      return taskId ? { op: 'ob', args: [taskId] } : null;
    }
    case 'career_claim': {
      const taskId = tail('/v1/career/');
      return taskId ? { op: 'ca', args: [taskId] } : null;
    }
    case 'hotloot_milestone': {
      const m = /^\/v1\/hot-loot\/milestones\/(\d+)\/claim$/.exec(path);
      return m ? { op: 'hlm', args: [Number(m[1])] } : null;
    }
    case 'hustle_advance':
      return { op: 'hs', args: [] };
    case 'travel':
    case 'arbitrage_travel':
    case 'restock_travel':
    case 'convoy_travel':
    case 'hustle_travel':
    case 'flashpoint_travel':
    case 'retainer_travel': {
      const dist = tail('/v1/travel/');
      return dist ? { op: 'tv', args: [dist] } : null;
    }
    case 'goods_buy':
    case 'arbitrage_buy':
    case 'restock_buy': {
      const goodId = String(action.body?.goodId || '');
      const qty = Math.floor(Number(action.body?.qty || 0));
      return goodId && qty > 0 ? { op: 'gb', args: [goodId, qty] } : null;
    }
    case 'goods_sell':
    case 'arbitrage_sell': {
      const goodId = String(action.body?.goodId || '');
      const qty = Math.floor(Number(action.body?.qty || 0));
      return goodId && qty > 0 ? { op: 'gs', args: [goodId, qty] } : null;
    }
    case 'convoy_collect': {
      const convoyId = tail('/v1/convoy/').replace(/\/collect$/, '');
      return convoyId ? { op: 'cv', args: [convoyId] } : null;
    }
    case 'mission': {
      const missionId = tail('/v1/missions/');
      return missionId ? { op: 'ms', args: [missionId] } : null;
    }
    case 'empire_growth': {
      if (path.startsWith('/v1/missions/')) {
        const missionId = tail('/v1/missions/');
        return missionId ? { op: 'ms', args: [missionId] } : null;
      }
      if (path === '/v1/territory/upkeep') {
        return { op: 'tu', args: [] };
      }
      return null;
    }
    case 'train':
    case 'gym_train': {
      const stat = tail('/v1/train/') || String(action.body?.stat || '');
      return ['muscle', 'cunning', 'speed'].includes(stat) ? { op: 'tr', args: [stat] } : null;
    }
    default:
      return null;
  }
}

function summarizeNotification(row: { type?: string; payload?: unknown }): string {
  let payload: JsonMap = {};
  try {
    payload = typeof row.payload === 'string'
      ? (JSON.parse(row.payload || '{}') as JsonMap)
      : ((row.payload && typeof row.payload === 'object' ? row.payload : {}) as JsonMap);
  } catch { /* ignore malformed notification JSON */ }
  const type = String(row.type || 'notice').replace(/[_-]+/g, ' ');
  if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim();
  if (typeof payload.headline === 'string' && payload.headline.trim()) return payload.headline.trim();
  if (typeof payload.detail === 'string' && payload.detail.trim()) return payload.detail.trim();
  if (payload.amount != null && payload.from) return `${type}: $${Number(payload.amount).toLocaleString('en-US')} (${String(payload.from)})`;
  if (payload.attacker) return `${type} involving ${String(payload.attacker)}`;
  return `City notice: ${type}`;
}

async function buildWorldBoard(
  pool: DbPool,
  accountId: string,
  readPlayer: ((accountId: string) => Promise<JsonMap>) | undefined,
  opts: { mysteryGraphId?: string | null; operationId?: string | null } = {},
) {
  const now = Date.now();
  const accId = String(accountId);

  if (readPlayer) {
    const sheet = await readPlayer(accId);
    if (!sheet || typeof sheet !== 'object') {
      throw new G.GameError('no_character', 'Create a character first.');
    }
    const rawChar = (sheet.character && typeof sheet.character === 'object' ? sheet.character : sheet) as JsonMap;
    const character: JsonMap = { ...rawChar, locationId: String(rawChar.locationId || rawChar.loc || 'docks') };
    const gang = character.gang as { id?: string; name?: string; role?: string } | string | null | undefined;
    const family = gang && typeof gang === 'object'
      ? { id: gang.id, name: gang.name, role: gang.role, relations: [] }
      : gang
        ? { id: character.gangId, name: gang, role: character.gangRole, relations: [] }
        : null;
    return {
      schemaVersion: 1,
      commandSchemaVersion: 1,
      asOf: now,
      player: { id: accId, character },
      commands: [],
      commandsTruncated: false,
      opportunities: [],
      opportunityGroups: [],
      waiting: [],
      crew: character.crew && typeof character.crew === 'object' ? character.crew : null,
      family,
      operations: { catalog: [], instances: [], selected: null },
      discovery: { instances: [] },
      knowledge: { claims: [] },
      cases: { catalog: [], selected: null },
      consequences: [],
      situations: [],
      worldObjects: [],
      territories: [],
      recipes: [],
      vehicles: [],
      inventory: { resources: [], items: [] },
    };
  }

  const observed = await G.readCharacter(pool, accId, (ch: CharacterRecord, _client: PoolClientLike, h: ActionContext) => ({
    turnContext: { ch, acct: h.acct, owned: h.owned },
  })) as { character?: JsonMap; turnContext?: { ch: CharacterRecord; acct: ActionContext['acct']; owned: ActionContext['owned'] } };
  if (!observed || !observed.character || !observed.turnContext) {
    throw new G.GameError('no_character', 'Create a character first.');
  }
  const { ch, acct, owned } = observed.turnContext;
  const rawChar = observed.character;
  const character: JsonMap = { ...rawChar, locationId: String(rawChar.locationId || rawChar.loc || ch.loc || 'docks') };
  const charId = String(ch.id);
  const charLevel = levelOf(Number(ch.respect || 0));

  const gang = character.gang as { id?: string; name?: string; role?: string } | string | null | undefined;
  const gangId = (gang && typeof gang === 'object' ? gang.id : (character.gangId as string | undefined) || owned?.gangId) || null;
  const family = gang && typeof gang === 'object'
    ? { id: gang.id, name: gang.name, role: gang.role, relations: [] as unknown[] }
    : gang
      ? { id: gangId, name: gang, role: character.gangRole || owned?.gangRole, relations: [] as unknown[] }
      : null;

  const [
    turn,
    mysteryCatalog,
    acctInv,
    charInv,
    crewRow,
    heldDistricts,
    recentNotifs,
    activeConvoyRow,
  ] = await Promise.all([
    agentTurn(pool, ch, acct, owned, { compact: true }).catch(() => null) as Promise<{
      actions?: AgentActionItem[];
      blockedActions?: AgentActionItem[];
      opportunities?: { niches?: { arbitrage?: ArbEdge[] }; opportunities?: CityOpportunityRaw[] };
    } | null>,
    WorldGraph.mysteryCatalogForCharacter(pool, accId, ch).catch(() => []) as Promise<MysteryCatalogEntry[]>,
    Items.inventoryBoard(pool, { scope: 'account', id: accId }).catch(() => ({ stacks: [], items: [] })) as Promise<InventoryResult>,
    Items.inventoryBoard(pool, { scope: 'character', id: charId }).catch(() => ({ stacks: [], items: [] })) as Promise<InventoryResult>,
    typeof pool?.query === 'function'
      ? pool.query(
        'SELECT c.id, c.name, c.leader_account FROM crew_members m JOIN crews c ON c.id = m.crew_id WHERE m.account_id = $1 LIMIT 1',
        [accId],
      ).then((r) => (r.rows[0] as { id: string; name: string; leader_account: string } | undefined) || null).catch(() => null)
      : Promise.resolve(null),
    gangId && typeof pool?.query === 'function'
      ? pool.query('SELECT id FROM districts WHERE holder_gang = $1 ORDER BY id ASC', [gangId])
        .then((r) => r.rows as Array<{ id: string }>).catch(() => [] as Array<{ id: string }>)
      : Promise.resolve([] as Array<{ id: string }>),
    typeof pool?.query === 'function'
      ? pool.query('SELECT id, type, payload, created_at FROM notifications WHERE character_id = $1 ORDER BY created_at DESC LIMIT 8', [charId])
        .then((r) => r.rows as Array<{ id: string; type: string; payload: unknown; created_at: string | Date }>).catch(() => [])
      : Promise.resolve([] as Array<{ id: string; type: string; payload: unknown; created_at: string | Date }>),
    typeof pool?.query === 'function'
      ? pool.query("SELECT id, origin, destination, status, arrives_at FROM convoys WHERE owner_character = $1 AND status = 'transit' AND arrives_at > now() LIMIT 1", [charId])
        .then((r) => (r.rows[0] as { id: string; origin: string; destination: string; arrives_at: string | Date } | undefined) || null).catch(() => null)
      : Promise.resolve(null),
  ]);

  let crew: JsonMap | null = character.crew && typeof character.crew === 'object' ? { ...(character.crew as JsonMap) } : null;
  if (crewRow) {
    const [membersRows, objRow] = await Promise.all([
      pool.query('SELECT account_id, name FROM crew_members WHERE crew_id = $1 ORDER BY joined_at ASC LIMIT 20', [crewRow.id])
        .then((r) => r.rows as Array<{ account_id: string; name: string }>).catch(() => []),
      pool.query('SELECT kind, target, progress, done FROM crew_objectives WHERE crew_id = $1 AND week = $2 LIMIT 1', [crewRow.id, Math.floor(dayOf() / 7)])
        .then((r) => (r.rows[0] as { kind: string; target: number; progress: number; done: boolean } | undefined) || null).catch(() => null),
    ]);
    crew = {
      id: crewRow.id,
      name: crewRow.name,
      role: crewRow.leader_account === accId ? 'leader' : 'member',
      members: membersRows.map((m) => ({ id: m.account_id, name: m.name })),
      objective: objRow
        ? { kind: objRow.kind, progress: Number(objRow.progress || 0), target: Number(objRow.target || 0), done: Boolean(objRow.done) }
        : null,
    };
  }

  // Load active WorldGraph mystery projections for discovery, knowledge claims, and selected case.
  const activeMysteries = (mysteryCatalog || []).filter((m) => m.started && m.status === 'active');
  const requestedGraphId = typeof opts.mysteryGraphId === 'string' && opts.mysteryGraphId.trim() ? opts.mysteryGraphId.trim() : null;
  const graphIdsToLoad = new Set<string>(activeMysteries.slice(0, 4).map((m) => String(m.graphId)));
  if (requestedGraphId && (mysteryCatalog || []).some((m) => m.graphId === requestedGraphId && m.started)) {
    graphIdsToLoad.add(requestedGraphId);
  }
  const mysteryProjections = new Map<string, MysteryProjectionView>();
  await Promise.all([...graphIdsToLoad].map(async (gid) => {
    try {
      const proj = await WorldGraph.loadMysteryProjection(pool, accId, ch, gid) as MysteryProjectionView;
      mysteryProjections.set(gid, proj);
    } catch { /* ignore unstarted or unavailable mystery */ }
  }));

  const selectedCase = (requestedGraphId && mysteryProjections.get(requestedGraphId))
    || (activeMysteries[0] ? mysteryProjections.get(String(activeMysteries[0].graphId)) || null : null);

  const discoveryInstances = [...mysteryProjections.values()]
    .filter((proj) => proj.status === 'active')
    .map((proj) => ({
      id: proj.instanceId,
      graphId: proj.graph.id,
      title: proj.graph.title,
      status: proj.status,
      nodes: (proj.nodes || []).map((n) => ({
        id: n.id,
        title: n.title,
        description: n.description,
        status: n.status,
      })),
    }));

  const knowledgeClaims: JsonMap[] = [];
  for (const proj of mysteryProjections.values()) {
    for (const node of (proj.nodes || [])) {
      if (node.status === 'completed') {
        knowledgeClaims.push({
          id: `${proj.instanceId}:${node.id}`,
          proposition: node.title || node.id,
          value: { value: node.description || 'Verified case evidence.' },
          domain: proj.graph.title || 'investigation',
          owned: true,
          discoveredAt: node.completedAt || new Date(now).toISOString(),
        });
      }
    }
  }

  // Build live commands list (available moves + waiting/blocked items).
  const commands: CommandItem[] = [];
  const seenCommandIds = new Set<string>();
  const pushCommand = (cmd: CommandItem) => {
    if (!cmd || !cmd.commandId || seenCommandIds.has(cmd.commandId)) return;
    seenCommandIds.add(cmd.commandId);
    commands.push(cmd);
  };

  const turnActions: AgentActionItem[] = Array.isArray(turn?.actions) ? turn.actions : [];
  for (const action of turnActions.slice(0, 10)) {
    const mapped = mapActionToOpcode(action);
    if (!mapped) continue;
    const executionId = signExecutionId(accId, charId, mapped.op, mapped.args, Boolean(mapped.confirm));
    if (!executionId) continue;
    const costs: Array<{ quantity: number; kind?: string; templateId?: string }> = [];
    if (Number(action.cost?.cash || 0) > 0) costs.push({ quantity: Number(action.cost?.cash), kind: 'cash ($)' });
    if (Number(action.cost?.energy || 0) > 0) costs.push({ quantity: Number(action.cost?.energy), kind: 'energy' });
    if (Number(action.cost?.nerve || 0) > 0) costs.push({ quantity: Number(action.cost?.nerve), kind: 'nerve' });
    const risk: Array<{ message: string }> = [];
    if (action.risk?.level && action.risk.level !== 'none') risk.push({ message: `Risk: ${action.risk.level}` });
    pushCommand({
      commandId: String(action.id),
      commandType: String(action.kind),
      label: String(action.label || action.id),
      description: String(action.ev?.basis || ''),
      availability: 'AVAILABLE',
      blockers: [],
      costs,
      committedResources: [],
      risk,
      confirmation: mapped.confirm ? { required: true, message: `Confirm ${String(action.label || action.id)}.` } : { required: false },
      executionIdentity: { executionId },
    });
  }

  const actorBlocked = jailed(ch) || hospitalized(ch) || safeHoused(ch) || witproActive(ch);
  const charStats = (character.stats && typeof character.stats === 'object' ? character.stats : {}) as Record<string, number>;
  // Ensure ready gym training appears if eligible and not already emitted.
  if (!actorBlocked && Number(character.trainSeconds || 0) <= 0 && Number(character.energy || 0) >= 5
    && !commands.some((c) => c.commandType === 'train' || c.commandType === 'gym_train')) {
    const stats: Array<[string, number]> = [
      ['muscle', Number(charStats.muscle ?? ch.muscle ?? 0)],
      ['cunning', Number(charStats.cunning ?? ch.cunning ?? 0)],
      ['speed', Number(charStats.speed ?? ch.speed ?? 0)],
    ];
    stats.sort((a, b) => a[1] - b[1]);
    const lowest = stats[0][0];
    const executionId = signExecutionId(accId, charId, 'tr', [lowest]);
    if (executionId) {
      pushCommand({
        commandId: `train:${lowest}`,
        commandType: 'train',
        label: `Train ${lowest} at the Gym`,
        description: `Spend 5 energy to raise your lowest stat (${lowest}: ${stats[0][1]}).`,
        availability: 'AVAILABLE',
        blockers: [],
        costs: [{ quantity: 5, kind: 'energy' }],
        committedResources: [],
        risk: [],
        confirmation: { required: false },
        executionIdentity: { executionId },
      });
    }
  }

  // Ensure daily check-in appears if available and not already emitted.
  if (!actorBlocked && Boolean(character.canCheckin) && !commands.some((c) => c.commandType === 'checkin')) {
    const executionId = signExecutionId(accId, charId, 'ck', []);
    if (executionId) {
      pushCommand({
        commandId: 'daily:checkin',
        commandType: 'checkin',
        label: 'Claim Daily Check-In',
        description: 'Collect today’s streak payout and keep your check-in run alive.',
        availability: 'AVAILABLE',
        blockers: [],
        costs: [],
        committedResources: [],
        risk: [],
        confirmation: { required: false },
        executionIdentity: { executionId },
      });
    }
  }

  // WorldGraph active mystery steps & startable case files.
  for (const m of (mysteryCatalog || []).slice(0, 6)) {
    const gid = String(m.graphId);
    const graph = WorldGraph.resolveMysteryGraph(gid, now, { allowHistoricalTimed: true }) as {
      id: string;
      season?: string;
      district?: string;
      nodes?: Array<{ id: string; visibility?: string; district?: string; minLevel?: number; interactionId?: string }>;
    } | null;
    if (m.started && m.status === 'active') {
      const proj = mysteryProjections.get(gid);
      const nextNode = (proj?.nodes || []).find(
        (n) => n.status !== 'completed' && n.status !== 'excluded' && n.type !== 'evidence',
      );
      if (nextNode && graph) {
        const nodeIdx = (graph.nodes || []).findIndex((n) => n.id === nextNode.id);
        if (nextNode.type === 'choice' && Array.isArray(nextNode.options) && nextNode.options.length > 0) {
          const optActions = Array.isArray(nextNode.actions) ? nextNode.actions : [];
          for (let optIdx = 0; optIdx < nextNode.options.length; optIdx++) {
            const opt = nextNode.options[optIdx];
            const act = optActions.find((a) => a?.body?.optionId === opt.id) || optActions[optIdx];
            const canChoose = Boolean(act ? act.available : nextNode.available) && !actorBlocked && nodeIdx >= 0;
            const executionId = canChoose ? signExecutionId(accId, charId, 'myc', [gid, nodeIdx, optIdx], true) : null;
            const optBlockers = (act?.blockedBy || nextNode.blockedBy || [])
              .map((b) => ({ kind: 'known', message: formatBlockerMessage(b) }))
              .filter((x) => Boolean(x.message));
            pushCommand({
              commandId: `mystery:choice:${gid}:${nodeIdx}:${opt.id}`,
              commandType: 'discovery.choice',
              label: `Choose: ${opt.title || opt.id}`,
              description: opt.description || nextNode.description || m.title || '',
              availability: canChoose && executionId ? 'AVAILABLE' : 'BLOCKED',
              blockers: optBlockers,
              costs: [],
              committedResources: [],
              risk: opt.consequence ? [{ message: opt.consequence }] : [],
              subject: { type: 'mystery', id: gid },
              confirmation: { required: true, message: opt.consequence || 'This branch choice is permanent for this investigation.' },
              ...(canChoose && executionId ? { executionIdentity: { executionId } } : {}),
            });
          }
        } else if (nextNode.type === 'mystery_step' || !nextNode.type) {
          const canComplete = Boolean(nextNode.available) && !actorBlocked && nodeIdx >= 0;
          const executionId = canComplete ? signExecutionId(accId, charId, 'my1', [gid, nodeIdx]) : null;
          pushCommand({
            commandId: `mystery:step:${gid}:${nodeIdx}`,
            commandType: 'discovery.act',
            label: `Work lead: ${nextNode.title || nextNode.id}`,
            description: nextNode.description || m.title || '',
            availability: canComplete && executionId ? 'AVAILABLE' : 'BLOCKED',
            blockers: (nextNode.blockedBy || []).map((b) => ({ kind: 'known', message: formatBlockerMessage(b) })).filter((x) => Boolean(x.message)),
            costs: [],
            committedResources: [],
            risk: [],
            subject: { type: 'mystery', id: gid },
            confirmation: { required: false },
            ...(canComplete && executionId ? { executionIdentity: { executionId } } : {}),
          });
        }
      }
      if (m.instanceId && !actorBlocked) {
        const cancelExecId = signExecutionId(accId, charId, 'myx', [gid, String(m.instanceId)], true);
        if (cancelExecId) {
          pushCommand({
            commandId: `mystery:cancel:${gid}`,
            commandType: 'mystery.cancel',
            label: `Abandon ${m.title || gid}`,
            description: 'Close this open investigation.',
            availability: 'AVAILABLE',
            blockers: [],
            costs: [],
            committedResources: [],
            risk: [],
            subject: { type: 'mystery', id: gid },
            confirmation: { required: true, message: `Abandoning "${m.title || gid}" closes the current investigation.` },
            executionIdentity: { executionId: cancelExecId },
          });
        }
      }
    } else if (!m.started && m.status !== 'completed') {
      const entryNode = (graph?.nodes || []).find((n) => n.visibility === 'public') || graph?.nodes?.[0] || null;
      const entryDistrict = graph?.district || entryNode?.district || null;
      const isDistrictOrTimed = (gid.startsWith('district-') && gid.endsWith('-story')) || graph?.season === 'timed';
      const blockers: Array<{ kind: string; message: string }> = [];
      if (actorBlocked) blockers.push({ kind: 'known', message: 'Recover from jail or hospital first' });
      if (isDistrictOrTimed && entryDistrict && ch.loc !== entryDistrict) {
        blockers.push({ kind: 'known', message: `Travel to ${districtName(entryDistrict)}` });
      }
      if (isDistrictOrTimed && entryNode?.minLevel && charLevel < Number(entryNode.minLevel)) {
        blockers.push({ kind: 'known', message: `Requires level ${entryNode.minLevel}` });
      }
      const available = blockers.length === 0;
      const executionId = available ? signExecutionId(accId, charId, 'my0', [gid]) : null;
      pushCommand({
        commandId: `mystery:start:${gid}`,
        commandType: 'mystery.start',
        label: `Open case: ${m.title || gid}`,
        description: m.description || '',
        availability: available && executionId ? 'AVAILABLE' : 'LOCKED',
        blockers,
        costs: [],
        committedResources: [],
        risk: [],
        subject: { type: 'mystery', id: gid },
        confirmation: { required: false },
        ...(available && executionId ? { executionIdentity: { executionId } } : {}),
      });
    }
  }

  // WorldGraph crafting & salvage recipes (respecting heirloom, convoy, Grand Prix car locks & Deed Home workbench).
  const ownedCars = (Array.isArray(owned?.cars) ? owned.cars : []) as CarRow[];
  const { heirloomCarId, homeWorkbenchDistrict, lockedCarIds } = await WorldGraph.loadWorkbenchAndCarLocks(
    pool,
    accId,
    ownedCars,
  ).catch(() => ({ heirloomCarId: null, homeWorkbenchDistrict: null, homeBonuses: null, lockedCarIds: new Set<string>() }));
  const recipeViews = WorldGraph.recipeCatalogView(ch, owned, acctInv, heirloomCarId, {
    homeWorkbenchDistrict,
    lockedCarIds,
  }) as RecipeCatalogItem[];
  const recipes = recipeViews.map((r) => ({
    id: r.id,
    title: r.title,
    consumes: r.inputs || [],
    produces: r.outputs || [],
    cashCost: Number(r.cashCost || 0),
  }));
  const eligibleCars = ownedCars.filter((c) =>
    !c.listed && !c.pledged && !c.minted_onchain && c.race_limit == null && !c.pink_slip
    && !lockedCarIds.has(String(c.id)));
  for (const r of recipeViews) {
    const isSalvage = r.id === 'recipe:car_salvage_basic';
    const targetCar = isSalvage ? eligibleCars[0] : null;
    const canRun = Boolean(r.available) && !actorBlocked && (!isSalvage || Boolean(targetCar));
    const executionId = canRun
      ? (isSalvage && targetCar
        ? signExecutionId(accId, charId, 'rs', [String(r.id), String(targetCar.id)], true)
        : signExecutionId(accId, charId, 'rc', [String(r.id)]))
      : null;
    pushCommand({
      commandId: `recipe:${r.id}`,
      commandType: isSalvage ? 'item.salvage' : 'recipe.craft',
      label: r.title,
      description: r.description || '',
      availability: canRun && executionId ? 'AVAILABLE' : 'BLOCKED',
      blockers: (r.blockedBy || []).map((b) => ({ kind: 'known', message: formatBlockerMessage(b) })).filter((x) => Boolean(x.message)),
      costs: [
        ...(Number(r.cashCost || 0) > 0 ? [{ quantity: Number(r.cashCost), kind: 'cash ($)' }] : []),
        ...(r.inputs || []).map((i) => ({ quantity: Number(i.quantity || 1), templateId: i.templateId })),
      ],
      committedResources: [],
      risk: [],
      subject: { type: 'recipe', id: r.id },
      confirmation: isSalvage ? { required: true, message: 'Stripping a garage car destroys the vehicle permanently for salvaged steel.' } : { required: false },
      ...(canRun && executionId ? { executionIdentity: { executionId } } : {}),
    });
  }

  // Build live waiting timers (active cooldowns, jail/hospital, kitchen batch, convoy transit).
  const waiting: Array<{ id: string; kind: string; label: string; secondsRemaining: number; until: string; availableAt: string }> = [];
  const addWait = (id: string, kind: string, label: string, secondsRemaining: number, detail = '') => {
    const sec = Math.max(0, Math.ceil(Number(secondsRemaining || 0)));
    if (sec <= 0) return;
    const untilIso = new Date(now + sec * 1000).toISOString();
    waiting.push({
      id,
      kind,
      label,
      secondsRemaining: sec,
      until: untilIso,
      availableAt: untilIso,
    });
    pushCommand({
      commandId: id,
      commandType: `wait.${kind}`,
      label,
      description: detail || `Ready in ${formatDuration(sec)}.`,
      availability: 'IN_PROGRESS',
      blockers: [{ kind: 'known', message: `Ready in ${formatDuration(sec)}` }],
      costs: [],
      committedResources: [],
      risk: [],
      expiresAt: untilIso,
    });
  };

  addWait('wait:jail', 'jail', 'Jail sentence', Number(character.jailSeconds || 0), 'Locked up — wait out the sentence or pay bail on Law/Pen.');
  addWait('wait:hospital', 'hospital', 'Hospital recovery', Number(character.hospSeconds || 0), 'Recovering in the ward — heal early or wait out the clock.');
  addWait('wait:street', 'street_action', 'Street action cooldown', Number(character.streetActionSeconds || 0), 'The street is cooling down between crimes and deals.');
  addWait('wait:train', 'train', 'Gym training cooldown', Number(character.trainSeconds || 0), 'Recovering between gym sessions.');
  addWait('wait:mission', 'mission', 'Mission cooldown', Number(character.missionSeconds || 0), 'Next family mission opens when the clock clears.');
  addWait('wait:heist', 'heist', 'Heist cooldown', Number(character.heistSeconds || 0), 'Heat is dying down from your last score.');
  addWait('wait:gta', 'gta', 'Garage boost cooldown', Number(character.gtaSeconds || 0), 'Waiting before boosting another car.');
  addWait('wait:safehouse', 'safehouse', 'Safehouse cover', Number(character.safeSeconds || 0), 'Laid low under safehouse protection.');
  const charBatch = character.batch as { readySeconds?: number } | null | undefined;
  if (charBatch && Number(charBatch.readySeconds || 0) > 0) {
    addWait('wait:kitchen', 'kitchen_batch', 'Kitchen batch cooking', Number(charBatch.readySeconds), 'Batch is still cooking in the Kitchen.');
  }
  if (activeConvoyRow?.arrives_at) {
    const sec = Math.max(0, Math.ceil((new Date(activeConvoyRow.arrives_at).getTime() - now) / 1000));
    addWait('wait:convoy', 'convoy', `Convoy ${districtName(activeConvoyRow.origin)} to ${districtName(activeConvoyRow.destination)}`, sec, 'Freight is currently rolling on the highway.');
  }

  // Also project up to 4 blocked actions from agentTurn into "What am I waiting for?".
  for (const blocked of (turn?.blockedActions || []).slice(0, 4)) {
    const blockers = (blocked.blockedBy || [])
      .map((b) => ({ kind: 'known', message: formatBlockerMessage(b) }))
      .filter((x) => Boolean(x.message));
    const availAt = (blocked.blockedBy || []).find((b) => b?.availableAt)?.availableAt || null;
    pushCommand({
      commandId: `blocked:${String(blocked.id || 'item')}`,
      commandType: String(blocked.kind || 'blocked'),
      label: String(blocked.label || blocked.id || 'Blocked action'),
      description: String(blocked.ev?.basis || ''),
      availability: 'BLOCKED',
      blockers: blockers.length ? blockers : [{ kind: 'known', message: 'Requirements not yet met' }],
      costs: [],
      committedResources: [],
      risk: [],
      ...(availAt ? { expiresAt: availAt } : {}),
    });
  }

  // Build live city opportunities (urgent ready collections, arbitrage spreads, city contracts/convoys/orders/loans, cases).
  const opportunities: OpportunityItem[] = [];
  const pushOpp = (opp: OpportunityItem) => {
    if (!opp?.opportunityId || opportunities.some((o) => o.opportunityId === opp.opportunityId)) return;
    opportunities.push(opp);
  };

  for (const cmd of commands) {
    if (cmd.availability !== 'AVAILABLE') continue;
    if (['business_collect', 'territory_collect', 'kitchen_collect', 'convoy_collect', 'daily_claim', 'onboard_claim', 'career_claim', 'hotloot_milestone'].includes(cmd.commandType)) {
      pushOpp({
        opportunityId: `opp:${cmd.commandId}`,
        category: 'URGENT',
        label: cmd.label,
        description: cmd.description || 'Ready to collect now.',
        whyKnown: 'Your operations desk',
        whyItMatters: 'Cash or milestone rewards are ready to claim immediately.',
        commandIds: [cmd.commandId],
      });
    }
  }

  const arbEdges: ArbEdge[] = Array.isArray(turn?.opportunities?.niches?.arbitrage)
    ? turn.opportunities.niches.arbitrage
    : [];
  for (const edge of arbEdges.filter((e) => Number(e.spread || 0) > 0).slice(0, 3)) {
    const matchingCmd = commands.find((c) => c.availability === 'AVAILABLE' && c.commandId.includes(String(edge.good || ''))
      && ['arbitrage_buy', 'arbitrage_sell', 'goods_buy', 'goods_sell'].includes(c.commandType));
    pushOpp({
      opportunityId: `arb:${edge.good || ''}:${edge.buyIn || ''}:${edge.sellIn || ''}`,
      category: 'MARKET',
      label: `${edge.name || edge.good || 'Good'}: ${districtName(edge.buyIn)} → ${districtName(edge.sellIn)}`,
      description: `Buy $${Number(edge.buyPrice || 0).toLocaleString('en-US')} · Sell $${Number(edge.sellPrice || 0).toLocaleString('en-US')} (+$${Number(edge.spread || 0).toLocaleString('en-US')}/unit, ${edge.spreadPct || 0}%).`,
      whyKnown: '4-hour deterministic market block',
      whyItMatters: `${Number(edge.stock || 0)} units in stock at ${districtName(edge.buyIn)}; ${Number(edge.buying || 0)} buyer demand at ${districtName(edge.sellIn)}.`,
      timeRemainingSeconds: edge.refreshAt ? Math.max(0, Math.ceil((new Date(edge.refreshAt).getTime() - now) / 1000)) : null,
      commandIds: matchingCmd ? [matchingCmd.commandId] : [],
    });
  }

  const rawCityOpps: CityOpportunityRaw[] = Array.isArray(turn?.opportunities?.opportunities)
    ? turn.opportunities.opportunities
    : [];
  for (const o of rawCityOpps.slice(0, 6)) {
    const cat = o.type === 'contract' ? 'CONTRACTS'
      : o.type === 'convoy' ? 'CONVOYS'
        : o.type === 'loan' ? 'LOANS'
          : 'MARKET';
    const oppId = `city:${o.type || 'opp'}:${o.targetId || o.convoyId || o.loanId || o.listingId || opportunities.length}`;
    pushOpp({
      opportunityId: oppId,
      category: cat,
      label: o.note || `${o.type || 'City'} opportunity`,
      description: o.reward != null ? `Potential payout: $${Number(o.reward).toLocaleString('en-US')}` : '',
      whyKnown: 'Live city board',
      whyItMatters: o.endpoint ? `Available via ${o.type || 'city'} desk.` : '',
      timeRemainingSeconds: o.expiresInSeconds ?? o.arrivesInSeconds ?? null,
      risk: o.risk && o.risk !== 'none' ? [`Risk: ${o.risk}`] : [],
      commandIds: [],
    });
  }

  for (const m of activeMysteries.slice(0, 2)) {
    const stepCmd = commands.find((c) => c.subject?.type === 'mystery' && c.subject?.id === m.graphId && c.commandType === 'discovery.act');
    pushOpp({
      opportunityId: `case:${m.graphId}`,
      category: 'CASES',
      label: m.title || m.graphId,
      description: m.description || 'Active district investigation.',
      whyKnown: 'Your open case file',
      whyItMatters: stepCmd?.availability === 'AVAILABLE' ? `Next lead ready: ${stepCmd.label}` : 'Review case requirements in Fieldwork or below.',
      commandIds: stepCmd?.availability === 'AVAILABLE' ? [stepCmd.commandId] : [],
    });
  }

  const groupOrder = ['URGENT', 'CASES', 'MARKET', 'CONTRACTS', 'CONVOYS', 'LOANS'];
  const opportunityGroups = groupOrder
    .map((category) => ({
      category,
      opportunityIds: opportunities.filter((o) => o.category === category).map((o) => o.opportunityId),
    }))
    .filter((g) => g.opportunityIds.length > 0);

  const situations: JsonMap[] = [];
  if (character.wanted) {
    situations.push({
      id: 'sit:wanted',
      title: 'Bounty Hunters on Your Trail',
      description: 'You are flagged wanted after defaulting on debt. Square the marker or stay under cover.',
      objective: 'Clear wanted status on the Shylock / Law desk.',
    });
  }
  const charLaw = character.law as { indicted?: boolean } | null | undefined;
  if (charLaw?.indicted) {
    situations.push({
      id: 'sit:indicted',
      title: 'Federal RICO Indictment',
      description: 'The Bureau has an open indictment on your file. Retain counsel or cut a plea on the Law desk.',
      objective: 'Resolve federal charges before sentencing.',
    });
  }
  if (safeHoused(ch) && Number(character.safeSeconds || 0) > 0) {
    situations.push({
      id: 'sit:safehouse',
      title: 'Laid Low in Safehouse',
      description: 'You are shielded from street attacks, while cash collections remain paused until you surface.',
      expiresAt: new Date(now + Number(character.safeSeconds) * 1000).toISOString(),
    });
  }

  const consequences = (recentNotifs || []).map((row) => ({
    id: String(row.id),
    description: summarizeNotification(row),
    whyKnown: 'City wire',
    occurredAt: row.created_at ? new Date(row.created_at).toISOString() : new Date(now).toISOString(),
    remainsActive: false,
    opportunityIds: [],
  }));

  const territories = (heldDistricts || []).map((d) => ({
    id: String(d.id),
    name: districtName(d.id),
  }));

  const vehicles = ownedCars.slice(0, 12).map((c) => ({
    id: String(c.id),
    committed: Boolean(c.listed || c.pledged || c.minted_onchain || c.race_limit != null || c.pink_slip || lockedCarIds.has(String(c.id))),
  }));

  const inventory = {
    resources: (acctInv.stacks || []).map((s) => ({
      templateId: s.templateId,
      quantity: Number(s.qty || 0),
      quality: s.quality || 'standard',
    })),
    items: [...(acctInv.items || []), ...(charInv.items || [])].map((item) => ({
      id: item.id,
      templateId: item.templateId,
      state: item.state || 'active',
      provenance: [],
    })),
  };

  return {
    schemaVersion: 1,
    commandSchemaVersion: 1,
    asOf: now,
    player: { id: accId, character },
    commands,
    commandsTruncated: false,
    opportunities,
    opportunityGroups,
    waiting,
    crew,
    family,
    operations: { catalog: [], instances: [], selected: null },
    discovery: { instances: discoveryInstances },
    knowledge: { claims: knowledgeClaims },
    cases: { catalog: mysteryCatalog || [], selected: selectedCase },
    consequences,
    situations,
    worldObjects: [],
    territories,
    recipes,
    vehicles,
    inventory,
  };
}

async function dispatchSignedCommand(
  pool: DbPool,
  accountId: string,
  verified: VerifiedCommand,
) {
  const { op, args } = verified;
  const strArg = (idx: number) => String(args[idx] ?? '');
  const intArg = (idx: number) => Math.floor(Number(args[idx] ?? 0));

  switch (op) {
    case 'cr':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        G.doCrime(ch, strArg(0), client, h, strArg(1) || 'standard'));
    case 'tr':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        G.train(ch, strArg(0), client, h));
    case 'ck':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        G.checkin(ch, client, h));
    case 'hl':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        G.heal(ch, client, h));
    case 'tv':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        G.travel(ch, strArg(0), client, h));
    case 'hs':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Hustle.advanceHustle(ch, client, h, undefined));
    case 'bc': {
      const hooks = collectWarBondLockHooks({ includeBusinesses: true, includeWelsher: true });
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Business.collectBusiness(ch, client, h, hooks.prelocked || null), hooks);
    }
    case 'bu':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Business.payBusinessUpkeep(ch, client, h));
    case 'tc': {
      const hooks = collectWarBondLockHooks({ includeOwnGang: true, includeWelsher: false });
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Territory.collectTerritory(ch, client, h, hooks.prelocked || null), hooks);
    }
    case 'tu':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Territory.payTerritoryUpkeep(ch, client, h));
    case 'kc':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Kitchen.collect(ch, client, h));
    case 'ms':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Growth.doMission(ch, strArg(0), client, h));
    case 'dl':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Growth.claimDaily(ch, strArg(0), client, h));
    case 'ob': {
      const taskId = strArg(0);
      const preverified = await Growth.prepareOnboardClaim(pool, accountId, taskId);
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Growth.claimOnboard(ch, taskId, client, h, preverified));
    }
    case 'ca':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Career.claimCareer(ch, strArg(0), client, h));
    case 'hlm':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        HotLoot.claimRoadMilestone(ch, intArg(0), client, h));
    case 'gb':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        E.buyGood(ch, strArg(0), intArg(1), client, h));
    case 'gs':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        E.sellGood(ch, strArg(0), intArg(1), client, h));
    case 'cv': {
      const convoyId = strArg(0);
      const hooks = createConvoyCollectLockHooks(convoyId);
      return G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        const ct = (await client.query('SELECT escort_id FROM convoy_contracts WHERE convoy_id=$1', [convoyId])).rows[0] as { escort_id?: string | null } | undefined;
        if (ct?.escort_id && hooks.prelocked && !hooks.prelocked.has(String(ct.escort_id))) {
          throw new G.GameError('contention', 'Convoy escort shifted — retry.');
        }
        return Convoy.collectConvoy(ch, convoyId, client, h);
      }, hooks);
    }
    case 'my0':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike) =>
        WorldGraph.startMysteryInstance(client, accountId, ch, strArg(0)));
    case 'my1': {
      const graphId = strArg(0);
      const nodeIdx = intArg(1);
      const graph = WorldGraph.resolveMysteryGraph(graphId, Date.now(), { allowHistoricalTimed: true }) as {
        nodes?: Array<{ id: string; interactionId?: string }>;
      } | null;
      const node = graph?.nodes?.[nodeIdx];
      if (!graph || !node) throw new G.GameError('command_not_found', 'That case step is no longer available.');
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        WorldGraph.completeMysteryNode(client, accountId, ch, graphId, node.id, node.interactionId, h));
    }
    case 'myc': {
      const graphId = strArg(0);
      const nodeIdx = intArg(1);
      const optIdx = intArg(2);
      const graph = WorldGraph.resolveMysteryGraph(graphId, Date.now(), { allowHistoricalTimed: true }) as {
        nodes?: Array<{ id: string; type?: string; interactionId?: string; options?: Array<{ id: string }> }>;
      } | null;
      const node = graph?.nodes?.[nodeIdx];
      const option = node?.type === 'choice' ? node.options?.[optIdx] : null;
      if (!graph || !node || !option) throw new G.GameError('command_not_found', 'That case choice is no longer available.');
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        WorldGraph.chooseMysteryOption(client, accountId, ch, graphId, node.id, option.id, node.interactionId, h));
    }
    case 'myx':
      return G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike) => {
        const graphId = strArg(0);
        const instanceId = strArg(1);
        const instRow = (await client.query<{ owner_scope: string; owner_id: string }>(
          `SELECT owner_scope, owner_id FROM mystery_instances
            WHERE id=$1 AND authority_account_id=$2 AND graph_id=$3 AND status='active'`,
          [instanceId, accountId, graphId],
        )).rows[0];
        const isHistoricalDeadOwner = Boolean(
          instRow
          && instRow.owner_scope === 'character'
          && String(instRow.owner_id) !== String(ch.id)
          && !(await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive', [instRow.owner_id])).rows[0],
        );
        if (!isHistoricalDeadOwner) {
          G.assertStreetActor(ch, { msgs: { jailed: 'Cannot abandon a mystery from lockup.' } });
        }
        return WorldGraph.cancelMysteryInstance(client, accountId, graphId, instanceId);
      });
    case 'rc':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        WorldGraph.executeCraftRecipe(client, accountId, ch, h, strArg(0)));
    case 'rs':
      return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        WorldGraph.salvageGarageCar(client, accountId, ch, h, strArg(0), strArg(1)));
    default:
      return null;
  }
}

const FORBIDDEN_WORKSPACE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenWorkspaceKey(obj: JsonMap): boolean {
  return Object.hasOwn(obj, '__proto__') || Object.hasOwn(obj, 'constructor') || Object.hasOwn(obj, 'prototype');
}

function decodeWorkspace(row: { revision?: number; payload?: string; updated_at?: unknown } | undefined) {
  let values: JsonMap = {};
  try {
    const parsed: unknown = JSON.parse(row?.payload || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const clean: JsonMap = Object.create(null) as JsonMap;
      for (const [k, v] of Object.entries(parsed as JsonMap)) {
        if (!FORBIDDEN_WORKSPACE_KEYS.has(k)) clean[k] = v;
      }
      values = clean;
    }
  } catch { /* ignore corrupt JSON */ }
  return { ok: true, version: 1, revision: Number(row?.revision || 0), values, updatedAt: row?.updated_at || null };
}

export function register(app: FastifyInstance, { pool, auth, readPlayer }: RegisterCommandsDeps) {
  app.get('/v1/projections/player', { preHandler: auth, errorHandler: safeError }, async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const sub = reqSub(req);
    const result = readPlayer
      ? await readPlayer(sub)
      : await G.readCharacter(pool, sub, async () => ({})) as JsonMap;
    return { schemaVersion: 1, asOf: Date.now(), player: result.character || result };
  });

  app.get('/v1/projections/world', { preHandler: auth, errorHandler: safeError }, async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const q = (req.query && typeof req.query === 'object' ? req.query : {}) as JsonMap;
    return buildWorldBoard(pool, reqSub(req), readPlayer, {
      mysteryGraphId: typeof q.mysteryGraphId === 'string' ? q.mysteryGraphId : null,
      operationId: typeof q.operationId === 'string' ? q.operationId : null,
    });
  });

  app.get('/v1/commands', { preHandler: auth, errorHandler: safeError }, async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const q = (req.query && typeof req.query === 'object' ? req.query : {}) as JsonMap;
    return buildWorldBoard(pool, reqSub(req), readPlayer, {
      mysteryGraphId: typeof q.mysteryGraphId === 'string' ? q.mysteryGraphId : null,
      operationId: typeof q.operationId === 'string' ? q.operationId : null,
    });
  });

  app.post('/v1/commands/observations', { preHandler: auth, errorHandler: safeError }, async (_req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    return { ok: true };
  });

  app.post<{ Body?: { executionId?: unknown; confirmed?: unknown } }>('/v1/commands/execute', { preHandler: auth, errorHandler: safeError }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const executionId = req.body?.executionId;
    const confirmed = req.body?.confirmed;
    if (typeof executionId !== 'string' || !executionId || (confirmed !== undefined && typeof confirmed !== 'boolean')) {
      return reply.code(400).send({ error: 'bad_command_request', message: 'Invalid command request.' });
    }
    const accountId = reqSub(req);
    const current = (readPlayer
      ? await readPlayer(accountId)
      : await G.readCharacter(pool, accountId, async () => ({}))) as { character?: { id?: string }; id?: string };
    const characterId = String(current?.character?.id || current?.id || '');
    if (!characterId) {
      return reply.code(404).send({ error: 'no_character', message: 'Create a character first.' });
    }
    const verified = verifyExecutionId(executionId, accountId, characterId);
    if (!verified) {
      return reply.code(404).send({ error: 'command_not_found', message: 'That move is no longer available.' });
    }
    if (verified.confirm && confirmed !== true) {
      return reply.code(400).send({ error: 'confirmation_required', message: 'Confirm this move before committing.' });
    }
    const claimId = `cmd_used:${verified.tokenHash}`;
    const claimed = await pool.query(
      `INSERT INTO telemetry (id, account_id, event, props)
         VALUES ($1, $2, 'command_execute', $3)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [claimId, accountId, JSON.stringify({ op: verified.op })],
    );
    if (!claimed.rowCount) {
      return reply.code(409).send({
        error: 'command_replayed',
        message: 'That command token has already been used. Refresh the board for a new command.',
      });
    }
    let result: unknown;
    try {
      result = await dispatchSignedCommand(pool, accountId, verified);
      if (!result) {
        await pool.query('DELETE FROM telemetry WHERE id=$1 AND account_id=$2', [claimId, accountId]).catch(() => {});
        return reply.code(404).send({ error: 'command_not_found', message: 'That move is no longer available.' });
      }
    } catch (err) {
      await pool.query('DELETE FROM telemetry WHERE id=$1 AND account_id=$2', [claimId, accountId]).catch(() => {});
      throw err;
    }
    let projection: unknown = null;
    try {
      projection = await buildWorldBoard(pool, accountId, readPlayer, {
        mysteryGraphId: verified.op.startsWith('my') ? String(verified.args[0] || '') : null,
      });
    } catch { /* committed action succeeds even if optional projection refresh fails */ }
    return {
      ok: true,
      replayed: false,
      result,
      feedback: {
        immediateResult: { label: 'Move recorded.' },
        worldChanges: [{ id: verified.op, kind: verified.op }],
        inventoryChanges: ['rc', 'rs', 'gb', 'gs'].includes(verified.op) ? [{ kind: verified.op }] : [],
        mysteryProgression: verified.op.startsWith('my') ? [{ graphId: String(verified.args[0] || '') }] : [],
        refreshRequired: !projection,
      },
      ...(projection ? { projection } : {}),
    };
  });

  app.get('/v1/ux/workspace', { preHandler: auth, errorHandler: safeError }, async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const row = (await pool.query('SELECT revision, payload, updated_at FROM ux_workspaces WHERE account_id=$1', [reqSub(req)])).rows[0] as { revision?: number; payload?: string; updated_at?: unknown } | undefined;
    return decodeWorkspace(row);
  });

  app.put('/v1/ux/workspace', { preHandler: auth, errorHandler: safeError }, async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const body = req.body as JsonMap | null | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Number.isSafeInteger(body.revision) || Number(body.revision) < 0
      || !body.changes || typeof body.changes !== 'object' || Array.isArray(body.changes)
      || hasForbiddenWorkspaceKey(body.changes as JsonMap)) {
      return reply.code(400).send({ error: 'workspace_invalid' });
    }
    const sub = reqSub(req);
    const revision = Number(body.revision);
    const changes = body.changes as JsonMap;
    const row = (await pool.query('SELECT revision, payload, updated_at FROM ux_workspaces WHERE account_id=$1', [sub])).rows[0] as { revision?: number; payload?: string; updated_at?: unknown } | undefined;
    const current = decodeWorkspace(row);
    if (current.revision !== revision) return reply.code(409).send({ error: 'workspace_conflict', ...current });
    const merged = Object.assign(Object.create(null) as JsonMap, current.values, changes);
    const payload = JSON.stringify(merged);
    if (Buffer.byteLength(payload) > 240000) return reply.code(400).send({ error: 'workspace_too_large' });
    const updated = row
      ? await pool.query('UPDATE ux_workspaces SET payload=$2, revision=revision+1, updated_at=now() WHERE account_id=$1 AND revision=$3 RETURNING revision, payload, updated_at', [sub, payload, revision])
      : await pool.query('INSERT INTO ux_workspaces (account_id, payload, revision) VALUES ($1, $2, 1) ON CONFLICT (account_id) DO NOTHING RETURNING revision, payload, updated_at', [sub, payload]);
    if (!updated.rowCount) {
      const latest = (await pool.query('SELECT revision, payload, updated_at FROM ux_workspaces WHERE account_id=$1', [sub])).rows[0] as { revision?: number; payload?: string; updated_at?: unknown } | undefined;
      return reply.code(409).send({ error: 'workspace_conflict', ...decodeWorkspace(latest) });
    }
    return decodeWorkspace(updated.rows[0] as { revision?: number; payload?: string; updated_at?: unknown } | undefined);
  });
}
