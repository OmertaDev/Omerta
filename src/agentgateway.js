import { SALE_ATTRIBUTION_CONTRACTS, SALE_ATTRIBUTION_SCHEMAS } from './saleattribution-contracts.js';
import { QUEST_QUALITY_BODY, QUEST_QUALITY_SCHEMA } from './quest-quality-contracts.js';
import { MERCHANT_LOYALTY_CONTRACTS, MERCHANT_LOYALTY_SCHEMAS } from './merchantloyalty-contracts.js';
import { SHOPPING_BASKET_CONTRACTS, SHOPPING_BASKET_SCHEMAS } from './shoppingbasket-contracts.js';
import { EVENT_MARKET_CONTRACTS, EVENT_MARKET_SCHEMAS } from './eventmarkets-contracts.js';
import { COMMERCIAL_CAMPAIGN_CONTRACTS, COMMERCIAL_CAMPAIGN_SCHEMAS } from './commercialcampaigns-contracts.js';
import {EQUIPMENT_RECOVERY_CONTRACTS,EQUIPMENT_RECOVERY_SCHEMAS} from './equipmentrecovery-contracts.js';
import {MANUFACTURING_LICENSE_CONTRACTS,MANUFACTURING_LICENSE_SCHEMAS} from './manufacturinglicenses-contracts.js';
import {CROSS_DOCK_CONTRACTS,CROSS_DOCK_SCHEMAS} from './crossdocking-contracts.js';
import {PRODUCTION_SLOT_CONTRACTS,PRODUCTION_SLOT_SCHEMAS} from './productionslots-contracts.js';
import {BUSINESS_RELOCATION_CONTRACTS,BUSINESS_RELOCATION_SCHEMAS} from './businessrelocation-contracts.js';
import {WORKSHOP_FLOOR_CONTRACTS,WORKSHOP_FLOOR_SCHEMAS} from './workshopfloor-contracts.js';
import {MERCHANT_RETURN_CONTRACTS,MERCHANT_RETURN_SCHEMAS} from './merchantreturns-contracts.js';
import { MULTI_HOP_COURIER_CONTRACTS, MULTI_HOP_COURIER_SCHEMAS } from './multihopcourier-contracts.js';
import { CUSTOMER_VAULT_CONTRACTS, CUSTOMER_VAULT_SCHEMAS } from './customervaults-contracts.js';
import { DECISION_DEPENDENCY_CONTRACTS, DECISION_DEPENDENCY_SCHEMAS } from './decision-dependency-contracts.js';
import { COMMISSION_CONTRACTS, COMMISSION_SCHEMAS } from './commissionedcrafting-contracts.js';
import { COMPANY_COMMERCIAL_CONTRACTS, COMPANY_COMMERCIAL_SCHEMAS } from './company-commercial-contracts.js';
import { CUSTOMER_LAYAWAY_CONTRACTS, CUSTOMER_LAYAWAY_SCHEMAS } from './customerlayaway-contracts.js';
import { CONSIGNMENT_CONTRACTS, CONSIGNMENT_SCHEMAS } from './consignment-contracts.js';
import { MOBILE_SHOP_CONTRACTS, MOBILE_SHOP_SCHEMAS } from './mobileshops-contracts.js';
import { ATOMIC_BARTER_CONTRACTS, ATOMIC_BARTER_SCHEMAS } from './atomic-barter-contracts.js';
import { PICKING_PACKING_CONTRACTS, PICKING_PACKING_SCHEMAS } from './picking-packing-contracts.js';
import { FREIGHT_CONTRACTS, FREIGHT_SCHEMAS } from './freight-contracts.js';
import { COMPANY_AUTONOMY_CONTRACTS, COMPANY_AUTONOMY_SCHEMAS } from './company-autonomy-contracts.js';
// THE AGENT GATEWAY — the machine-discovery layer. Agents are first-class players (see AGENTS.md),
// so the game publishes a standard OpenAPI 3.1 contract + an llms.txt index, both auto-derived from
// the live route registry (server.js collects routes via an onRoute hook, so this never drifts from
// what's actually mounted). Read-only, keyless, zero §10.4 surface.
import { KNOWLEDGE_SCHEMAS, knowledgeContracts } from './coordination/http-contract.js';
import { GATEWAY_CONTRACTS } from './gateway/http-contract.js';
import { MUSE_CONTRACTS } from './integrations/muse/schemas.js';
import { DEPOT_CONTRACTS } from './depotcontracts.js';
import { QUESTING_CONTRACTS, QUESTING_SCHEMAS } from './questing-contract.js';
import { CITY_SOCIAL_CONTRACTS, CITY_SOCIAL_SCHEMAS } from './city-social-contract.js';
import { CITY_HOME_BODIES, CITY_HOME_SCHEMAS } from './city-home-contract.js';
import { CITY_ENCOUNTER_CONTRACTS, CITY_ENCOUNTER_SCHEMAS } from './city-encounters-contract.js';
import { CITY_WORLD_OPPORTUNITY_REQUEST_SCHEMAS, CITY_WORLD_OPPORTUNITY_INDEX_SCHEMA,
  CITY_WORLD_OPPORTUNITY_DETAIL_SCHEMA, CITY_WORLD_OPPORTUNITY_RESULT_SCHEMA } from './city-world-opportunities-contract.js';
import { RESOURCE_CONTRACTS } from './resourcecontracts.js';
import { COMPANY_ECONOMY_CONTRACTS, COMPANY_ECONOMY_SCHEMAS } from './company-economy-contracts.js';
import { EQUIPMENT_ECONOMY_CONTRACTS, EQUIPMENT_ECONOMY_SCHEMAS } from './equipment-economy-contracts.js';
import { COMPANY_WORKFORCE_CONTRACTS, COMPANY_WORKFORCE_SCHEMAS } from './company-workforce-contracts.js';
import { DISTRICTS, GOODS } from './rules.js';
import { TASK_PUZZLE_CONTRACTS, TASK_PUZZLE_SCHEMAS, TASK_PUZZLE_SUBMISSION } from './task-puzzle-contract.js';

// Routes reachable WITHOUT a player token (the discovery + auth surface). Everything else under
// /v1 needs the bearer JWT; anything under /v1/mod/ needs the x-mod-key header instead.
const PUBLIC_PATHS = new Set([
  '/', '/wiki', '/admin', '/arena', '/agents', '/AGENTS.md', '/llms.txt', '/openapi.json',
  '/openapi/core.json', '/openapi/syndicate.json', '/openapi/markets.json', '/mcp',
  '/warrant/:id', '/badge/agent/:code', '/rivalry/:a/:b', '/card/rivalry/:a/:b',
  '/v1/rules', '/v1/catalog', '/v1/arena', '/v1/opportunities', '/v1/depots',
  '/v1/resources/catalog', '/v1/resources/services', '/v1/resources/auctions', '/v1/resources/payments/webhook',
  '/v1/auth/guest', '/v1/auth/agent', '/v1/auth/x', '/v1/auth/privy',
  '/v1/access/redeem', '/v1/access/logout', '/privacy', '/terms', '/dmca', '/resources', '/vendor/walletconnect.js',
]);

// Human/asset routes we don't advertise in the machine API contract (they serve HTML/markdown).
// /arena is the human-facing showcase page; /v1/arena (its JSON) IS in the contract (agents read it).
const DOC_PATHS = new Set(['/', '/wiki', '/guides/getting-started', '/admin', '/arena', '/agents', '/AGENTS.md', '/llms.txt', '/openapi.json', '/openapi/core.json', '/openapi/syndicate.json', '/openapi/markets.json', '/warrant/:id', '/badge/agent/:code', '/rivalry/:a/:b', '/card/rivalry/:a/:b', '/consigliere', '/consigliere.js', '/privacy', '/terms', '/dmca', '/resources', '/vendor/walletconnect.js', '/vendor/walletconnect-manifest.json', '/vendor/walletconnect.js.LEGAL.txt']);

// A short, human-legible summary per top-level system (the OpenAPI tag). Anything unmapped falls
// through to a generic line — the contract stays complete even as new systems land.
const TAG_DESC = {
  auth: 'Authentication: guest, X/Privy sign-in, guest→provider upgrade, and the agent key.',
  access: 'Invite-only launch admission, returning browser access, and browser sign-out. View access cannot authorize gameplay.',
  invites: 'Three single-use launch invitations per Crew member account, for the lifetime of the account.',
  character: 'Create/read your character; the on-chain mint that unlocks extraction.',
  crimes: 'The core cash+respect grind.', train: 'Spend energy to raise a stat.',
  bank: 'Deposit/withdraw pocket cash (banked cash is safer but rides in transit).',
  travel: 'Move between districts.', kitchen: 'The drug lab: makings, cook, collect, deal, crew.',
  swap: 'RETIRED — cash and $OMR do not trade; the Exchange window (window) is the one-way $OMR→cash exit.',
  stake: 'The Vault: stake $OMR to cut what a killer takes (20% of a staked balance against 50% of a loose one). Yield goes to the top families, not to stakers.',
  market: 'The black market: car auctions, goods, buy orders.', goods: 'Buy/sell trade goods.',
  convoy: 'Bulk smuggling on a real clock; ambush rivals\' freight.',
  contracts: 'The contract board: browse/fund/cancel kill & hospitalize bounties.',
  streets: 'PvP: jump, search, fire, NPC hits against other players.',
  heists: 'Co-op crew heists and inside jobs.', loans: 'Player-to-player loan sharking + paper market.',
  business: 'Personal fronts: buy, collect, upgrade, upkeep, shakedown (laundering retired).',
  territory: 'Gang-owned district rackets: establish, collect, upgrade, upkeep.',
  gangs: 'Families: found/join, tribute, wars, turf, the treasury, seals, foundation.',
  casino: 'The Gambling Den: craps, numbers, PvP dice, the fight card.',
  speakeasy: 'The nightclub layer: open/run a club, rounds, the back-room table.',
  boxing: 'The fight circuit: sign/train/stake a fighter.', portfolio: 'RETIRED (D11): the stock book is closed — routes are tombstones.',
  law: 'The RICO antagonist: rap sheet, bribe, retainer, plea, the courtroom, informants.',
  pen: 'Prison: the yard, work, shank, contraband, breakouts.',
  wire: 'The intelligence terminal: wiretaps, sweeps, the Street Wire.',
  underworld: 'Named-NPC relationships: standing, gifts, favors, errands.',
  content: 'Hash-pinned authored stories: personal district storylets and organization-scoped mysteries with exact-once rewards.',
  questing: 'Personal casework reputation, remembered relationships, district aftermath, and earned reading-room exercises.',
  'quest-workshop': 'Player-authored, value-neutral deduction mysteries. Author drafts remain private until explicitly published.',
  coordination: 'Private, value-neutral coordination runs. Direct issued actions only; disabled by default and separate from Agent Act, item custody, authored content, and currency authority.',
  worldgraph: 'Conserved Phase 1 inventory, data-defined crafting, mysteries, and four-account Crew operations. Direct actions only; this surface is not autonomous-agent authority.',
  wallet: 'SIWE wallet linking for on-chain extraction.',
  withdraw: 'OMR extraction requires launch approval, a minted account, and a wallet. Requests can queue unsigned until the reserve covers the voucher.',
  gear: 'Withdraw ERC-1155 gear on-chain.', store: 'Real-money packages (entitlements/access/status).',
  pass: 'The Season Pass reward track.', bonds: 'Inventory bond purchases require verified deployment, funded inventory and an open offering. Existing bond records retain their original claim terms.',
  auction: 'The weekly $OMR auction house.', estate: 'The personal compound ($OMR status sink).',
  opportunities: 'THE OPPORTUNITY BOARD — every open economic action + standing skill-loop, EV-ranked, with a `best` recommended move, in one read.',
  arena: 'THE ARENA — the public agent hall of fame + agent-economy aggregate (the human showcase is at GET /arena).',
  leaderboard: 'Public status boards (hitmen, recruiters, nightlife, and the AGENT board).',
  onboard: 'The First-Week guided checklist.', social: 'Daily "Spread the Word" tasks (humans only).',
  city: 'The living-world board: events, weather, forecast, the clock.',
  world: 'NPC rival families: co-op raids.', feud: 'The public blood-feud ledger.',
  notifications: 'Your event inbox.', ws: 'The websocket gateway (live feed).',
  vanity: 'Cosmetic $OMR sinks (name, title, plate, crest).', respec: 'Redistribute stats.',
  daily: 'Daily contracts + the Daily Score.', missions: 'One-time scripted jobs.',
  skills: 'The three-branch skill tree.', dynasty: 'Dynastic marriages, heirlooms + the consigliere.',
  concessions: 'Weekly district municipal concession charters (cash auctions + outbid refunds).',
  landmarks: 'Dedicate a district plaque ($OMR flex).', safehouse: 'Go to ground (survival shield).',
  bodyguard: 'The two-party protection market.',
  deeds: 'Earn a permanent property through a multi-district investigation or its qualifying story quest; deliberately claim and trade its deed.',
  session: 'Pre-character session probe.', me: 'Your full character sheet.',
  agent: 'Autonomous turn planning: compact state, extraction readiness, EV-ranked loops and guaranteed earned reward claims, wake scheduling, and server-authorized execution.',
  mod: 'Moderator tools (x-mod-key header, not a player token).',
};

const CONTENT_STALE_RESPONSE = {
  description: 'stale_instance — use the replacement safe instance projection and choose again.',
  content: { 'application/json': { schema: { $ref: '#/components/schemas/ContentStaleResponse' } } },
};
const CONTENT_STALE_BUNDLE_RESPONSE = {
  description: 'stale_content — refresh the replacement authored workshop before acting.',
  content: { 'application/json': { schema: { $ref: '#/components/schemas/ContentStaleBundleResponse' } } },
};

const WORLDGRAPH_CANONICAL_IDENTIFIER = {
  type: 'string', minLength: 1, maxLength: 200, pattern: '^(?!\\s)(?:.*\\S)?$',
};
const WORLDGRAPH_PATH_SCHEMAS = {
  itemId: WORLDGRAPH_CANONICAL_IDENTIFIER,
  recipeId: WORLDGRAPH_CANONICAL_IDENTIFIER,
  carId: WORLDGRAPH_CANONICAL_IDENTIFIER,
  graphId: WORLDGRAPH_CANONICAL_IDENTIFIER,
  nodeId: WORLDGRAPH_CANONICAL_IDENTIFIER,
  operationNodeId: WORLDGRAPH_CANONICAL_IDENTIFIER,
  operationId: WORLDGRAPH_CANONICAL_IDENTIFIER,
  roleId: { ...WORLDGRAPH_CANONICAL_IDENTIFIER, maxLength: 80 },
};
const WORLDGRAPH_IDEMPOTENCY_PARAMETER = {
  name: 'Idempotency-Key', in: 'header', required: true,
  description: 'Fresh canonical key for this logical mutation. Exact retries replay; conflicting reuse is refused.',
  schema: WORLDGRAPH_CANONICAL_IDENTIFIER,
};
const WORLDGRAPH_RETRY_AFTER_HEADER = {
  description: 'Whole seconds before the caller should retry.',
  schema: { type: 'integer', minimum: 1 },
};
const WORLDGRAPH_COMMON_RESPONSES = {
  400: {
    description: 'Stable game refusal. Branch on error, never message.',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/WorldGraphError' } } },
  },
  401: {
    description: 'Missing, invalid, expired, or revoked bearer token.',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/WorldGraphError' } } },
  },
  403: {
    description: 'The authenticated account is banned.',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/WorldGraphForbiddenError' } } },
  },
  429: {
    description: 'Account action cadence exceeded.',
    headers: { 'Retry-After': WORLDGRAPH_RETRY_AFTER_HEADER },
    content: { 'application/json': { schema: { $ref: '#/components/schemas/WorldGraphRateLimitError' } } },
  },
  503: {
    description: 'The authoritative database is unavailable; retry later.',
    headers: { 'Retry-After': WORLDGRAPH_RETRY_AFTER_HEADER },
    content: { 'application/json': { schema: { $ref: '#/components/schemas/WorldGraphUnavailableError' } } },
  },
};
const WORLDGRAPH_CONFLICT_RESPONSE = {
  description: 'The logical key is still in progress or locked world state conflicts with another mutation. Refresh or retry as indicated by the stable error code.',
  headers: { 'Retry-After': WORLDGRAPH_RETRY_AFTER_HEADER },
  content: { 'application/json': { schema: { $ref: '#/components/schemas/WorldGraphConflictError' } } },
};
const WORLDGRAPH_KEY_REUSE_RESPONSE = {
  description: 'The Idempotency-Key belongs to a different logical request and cannot be reused.',
  content: { 'application/json': { schema: { $ref: '#/components/schemas/WorldGraphKeyReuseError' } } },
};
const WORLDGRAPH_EMPTY_BODY = { type: 'object', additionalProperties: false, properties: {} };
const CITY_ENCOUNTER_BODY = {
  type: 'object', additionalProperties: false,
  required: ['characterId', 'generation', 'district', 'targetGeneration'],
  properties: {
    characterId: { type: 'string', minLength: 1, maxLength: 200 },
    generation: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    district: { type: 'string', minLength: 1, maxLength: 200 },
    targetGeneration: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  },
};
const CITY_BOARD = { type: 'object', required: ['viewer', 'journal', 'objectives', 'progress'], properties: {
  viewer: { type: 'object', required: ['characterId', 'generation', 'district'] },
  journal: { type: 'array', maxItems: 32, items: { type: 'object' } },
  objectives: { type: 'array', maxItems: 3, items: { type: 'object' } },
  progress: { type: 'object' },
} };
const WORLDGRAPH_INTERACTION_BODY = {
  type: 'object', additionalProperties: false, properties: {
    interactionId: WORLDGRAPH_CANONICAL_IDENTIFIER,
  },
};
const WORLDGRAPH_CHOICE_BODY = {
  type: 'object', additionalProperties: false, required: ['optionId'], properties: {
    optionId: WORLDGRAPH_CANONICAL_IDENTIFIER,
    interactionId: WORLDGRAPH_CANONICAL_IDENTIFIER,
  },
};
const WORLDGRAPH_MYSTERY_CANCEL_BODY = {
  type: 'object', additionalProperties: false, required: ['instanceId'], properties: {
    instanceId: WORLDGRAPH_CANONICAL_IDENTIFIER,
  },
};
const WORLDGRAPH_REPLAY_HEADER = {
  'X-Idempotent-Replay': {
    description: 'Present as true when this is the exact stored response for the same logical request.',
    schema: { type: 'string', const: 'true' },
  },
};
const worldGraphRead = (operationId, responseSchema) => ({
  operationId,
  responseSchema: { $ref: responseSchema },
  pathSchemas: WORLDGRAPH_PATH_SCHEMAS,
  extraResponses: WORLDGRAPH_COMMON_RESPONSES,
});
const worldGraphMutation = (operationId, requestSchema = WORLDGRAPH_EMPTY_BODY) => ({
  operationId,
  requestSchema,
  requestParameters: [WORLDGRAPH_IDEMPOTENCY_PARAMETER],
  responseSchema: { $ref: '#/components/schemas/WorldGraphMutationReceipt' },
  responseHeaders: WORLDGRAPH_REPLAY_HEADER,
  pathSchemas: WORLDGRAPH_PATH_SCHEMAS,
  extraResponses: {
    ...WORLDGRAPH_COMMON_RESPONSES,
    409: WORLDGRAPH_CONFLICT_RESPONSE,
    422: WORLDGRAPH_KEY_REUSE_RESPONSE,
  },
});

const COORDINATION_IDENTIFIER = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[!-~]+$' };
const COORDINATION_REVISION = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const COORDINATION_HASH = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const coordinationErrorResponse = (description) => ({ description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/CoordinationError' } } } });
const COORDINATION_RESPONSES = {
  400: coordinationErrorResponse('Malformed input. Unknown fields and coerced values are refused.'),
  401: coordinationErrorResponse('Missing, invalid, expired, or revoked bearer token.'),
  403: coordinationErrorResponse('The authenticated account is banned.'),
  404: coordinationErrorResponse('coordination_unavailable: absent, foreign, historical-action, or unavailable action authority. These cases do not reveal private state.'),
  409: { ...coordinationErrorResponse('stale_coordination, stale_coordination_content, coordination_key_reuse, contention, or in_progress. Refresh stale state; an in-progress key must be retried unchanged.'),
    headers: { 'Retry-After': WORLDGRAPH_RETRY_AFTER_HEADER } },
  422: coordinationErrorResponse('The global HTTP Idempotency-Key belongs to a different method, URL, or body (idempotency_key_reuse).'),
  429: { ...coordinationErrorResponse('Existing account or agent cadence exceeded.'),
    headers: { 'Retry-After': WORLDGRAPH_RETRY_AFTER_HEADER } },
  500: coordinationErrorResponse('Internal failure; no private error or database details are returned.'),
  503: { ...coordinationErrorResponse('coordination_disabled refuses new work outside the enabled cohort; historical reads and cancellation remain available. coordination_commit_unknown requires retrying the same command key to resolve its durable receipt. db_down indicates temporary database unavailability.'),
    headers: { 'Retry-After': WORLDGRAPH_RETRY_AFTER_HEADER } },
};
const coordinationContract = (operationId, response, requestSchema) => ({
  operationId, responseSchema: { $ref: `#/components/schemas/${response}` },
  pathSchemas: { graphId: COORDINATION_IDENTIFIER, instanceId: COORDINATION_IDENTIFIER },
  extraResponses: COORDINATION_RESPONSES,
  ...(requestSchema ? { requestSchema, requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    description: 'Persist this logical command key before posting. Use 1–200 printable ASCII characters without whitespace. Exact retries recover the original committed receipt; never change the command body while reusing its key.',
    schema: COORDINATION_IDENTIFIER }], responseHeaders: WORLDGRAPH_REPLAY_HEADER } : {}),
});

// Shared only by the HTTP serializers and machine contract. These projections carry
// no owner IDs, hidden node definitions, rule expressions, or raw audit payloads.
export const COORDINATION_SCHEMAS = {
  ...KNOWLEDGE_SCHEMAS,
  CoordinationError: { type: 'object', additionalProperties: false, required: ['error'], properties: {
    error: { type: 'string' }, message: { type: 'string' }, retryAfter: { type: 'number' },
  } },
  CoordinationGraphSummary: { type: 'object', additionalProperties: false,
    required: ['id', 'version', 'title', 'contentHash'], properties: {
      id: COORDINATION_IDENTIFIER, version: { type: 'integer', minimum: 1 }, title: { type: 'string' }, contentHash: COORDINATION_HASH,
    } },
  CoordinationNode: { type: 'object', additionalProperties: false, required: ['id', 'title', 'status'], properties: {
    id: COORDINATION_IDENTIFIER, title: { type: 'string' }, description: { type: 'string' },
    status: { type: 'string', enum: ['completed', 'available', 'blocked'] },
  } },
  CoordinationAction: { type: 'object', additionalProperties: false, required: ['id', 'kind', 'label'], properties: {
    id: COORDINATION_IDENTIFIER, kind: { type: 'string', enum: ['discover', 'complete'] },
    label: { type: 'string' }, nodeId: COORDINATION_IDENTIFIER,
  } },
  CoordinationInstance: { type: 'object', additionalProperties: false,
    required: ['id', 'graphId', 'graphVersion', 'contentHash', 'title', 'status', 'revision', 'createdAt', 'updatedAt',
      'historical', 'nodes', 'actions', 'canCancel', 'directOnly'], properties: {
      id: COORDINATION_IDENTIFIER, graphId: COORDINATION_IDENTIFIER, graphVersion: { type: 'integer', minimum: 1 },
      contentHash: COORDINATION_HASH, title: { type: 'string' },
      status: { type: 'string', enum: ['active', 'completed', 'cancelled'] }, revision: COORDINATION_REVISION,
      createdAt: { type: 'string', format: 'date-time' }, updatedAt: { type: 'string', format: 'date-time' },
      historical: { type: 'boolean' }, canCancel: { type: 'boolean' }, directOnly: { type: 'boolean', const: true },
      nodes: { type: 'array', items: { $ref: '#/components/schemas/CoordinationNode' } },
      actions: { type: 'array', items: { $ref: '#/components/schemas/CoordinationAction' } },
    } },
  CoordinationCatalog: { type: 'object', additionalProperties: false, required: ['enabled', 'directOnly', 'graphs', 'instances'], properties: {
    enabled: { type: 'boolean' }, directOnly: { type: 'boolean', const: true },
    graphs: { type: 'array', items: { $ref: '#/components/schemas/CoordinationGraphSummary' } },
    instances: { type: 'array', maxItems: 20, items: { $ref: '#/components/schemas/CoordinationInstance' } },
  } },
  CoordinationReceipt: { type: 'object', additionalProperties: false, required: ['instance', 'replayed'], properties: {
    instance: { $ref: '#/components/schemas/CoordinationInstance' },
    replayed: { type: 'boolean', description: 'True when the domain command journal recovered the original committed receipt. The HTTP replay header can separately identify transport replay.' },
  } },
  CoordinationMetrics: { type: 'object', additionalProperties: false, required: ['schemaVersion', 'events', 'instances'], properties: {
    schemaVersion: { type: 'integer', const: 1 },
    knowledge: { type: 'object', additionalProperties: false, required: ['claims', 'activeGrants', 'links', 'archiveEntries'], properties: {
      claims: { type: 'integer', minimum: 0 }, activeGrants: { type: 'integer', minimum: 0 },
      links: { type: 'integer', minimum: 0 }, archiveEntries: { type: 'integer', minimum: 0 },
    } },
    events: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['type', 'total'], properties: {
      type: { type: 'string', enum: ['coordination.created', 'coordination.node.discovered', 'coordination.node.completed', 'coordination.completed', 'coordination.cancelled'] },
      total: { type: 'integer', minimum: 0 },
    } } },
    instances: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['status', 'total'], properties: {
      status: { type: 'string', enum: ['active', 'completed', 'cancelled'] }, total: { type: 'integer', minimum: 0 },
    } } },
  } },
};

// The first strict contracts cover the autonomous hot path. The route registry still guarantees
// COMPLETE path discovery; these overlays replace its generic object body where the server itself
// emits an action that an agent is expected to send back verbatim.
const CRIME_MINIGAME_SUBMISSION = { type: 'object', additionalProperties: false, required: ['token', 'moves'], properties: {
  token: { type: 'string', maxLength: 2048 },
  moves: { type: 'array', maxItems: 64, items: { type: 'integer', minimum: 0, maximum: 3 } },
} };

const OPERATION_CONTRACTS = {
  ...TASK_PUZZLE_CONTRACTS,
  ...QUESTING_CONTRACTS,
  'GET /v1/deeds/discovery': {
    operationId: 'getDeedDiscovery',
    requestParameters: [{ name: 'district', in: 'query', required: false,
      schema: { type: 'string', enum: ['docks', 'neon', 'foundry', 'brick', 'canal', 'cathedral'] },
      description: 'Browse one district; defaults to the current character location. Reading this board does not advance discovery.' }],
    responseSchema: { $ref: '#/components/schemas/DeedDiscovery' },
  },
  'POST /v1/deeds/investigate': {
    operationId: 'investigateDeedBuilding',
    requestSchema: { type: 'object', additionalProperties: false, required: ['buildingId', 'actionId'], properties: {
      buildingId: { type: 'string', pattern: '^(docks|neon|foundry|brick|canal|cathedral)-[0-9]{4}$',
        description: 'Exact available building from discovery. Server checks objective sequence, district, level, current status, energy and lifetime entitlement.' },
      actionId: { type: 'string', minLength: 1, maxLength: 80,
        description: 'Copy objective.actionId from the current building projection. The server checks its sequence and required district and records evidence itself.' },
    } },
  },
  'POST /v1/deeds/claim': {
    operationId: 'claimEarnedDeedBuilding',
    requestSchema: { type: 'object', additionalProperties: false, required: ['name', 'buildingId'], properties: {
      name: { type: 'string', minLength: 3, maxLength: 28 },
      buildingId: { type: 'string', pattern: '^(docks|neon|foundry|brick|canal|cathedral)-[0-9]{4}$',
        description: 'Exact unclaimed building qualified by this account. Discovery does not reserve it; refresh after a competing claim. Claims do not equip the deed.' },
    } },
  },
  ...COMPANY_ECONOMY_CONTRACTS,
  ...EQUIPMENT_ECONOMY_CONTRACTS,
  ...COMPANY_WORKFORCE_CONTRACTS,
  ...COMPANY_COMMERCIAL_CONTRACTS,
  ...CONSIGNMENT_CONTRACTS,
  ...MOBILE_SHOP_CONTRACTS,
  ...SALE_ATTRIBUTION_CONTRACTS,
  ...MERCHANT_LOYALTY_CONTRACTS,
  ...SHOPPING_BASKET_CONTRACTS,
  ...EVENT_MARKET_CONTRACTS,
  ...COMMERCIAL_CAMPAIGN_CONTRACTS,
  ...CUSTOMER_LAYAWAY_CONTRACTS,
  ...CUSTOMER_VAULT_CONTRACTS,
  ...MULTI_HOP_COURIER_CONTRACTS,
  ...COMMISSION_CONTRACTS,
  ...ATOMIC_BARTER_CONTRACTS,
  ...PICKING_PACKING_CONTRACTS,
  ...FREIGHT_CONTRACTS,
  ...CROSS_DOCK_CONTRACTS,
  ...PRODUCTION_SLOT_CONTRACTS,
  ...BUSINESS_RELOCATION_CONTRACTS,
  ...WORKSHOP_FLOOR_CONTRACTS,
  ...EQUIPMENT_RECOVERY_CONTRACTS,
  ...MANUFACTURING_LICENSE_CONTRACTS,
  ...MERCHANT_RETURN_CONTRACTS,
  ...DECISION_DEPENDENCY_CONTRACTS,
  ...COMPANY_AUTONOMY_CONTRACTS,
  ...CITY_SOCIAL_CONTRACTS,
  ...CITY_ENCOUNTER_CONTRACTS,
  'GET /v1/city/opportunities': { operationId:'readCityWorldOpportunities', responseSchema:{ $ref:'#/components/schemas/CityWorldOpportunityIndex' } },
  'GET /v1/city/opportunities/:npcId/:graphRef': { operationId:'readCityWorldOpportunity', responseSchema:{ $ref:'#/components/schemas/CityWorldOpportunityDetail' } },
  ...Object.fromEntries([['start','start'],['explore','explore'],['cancel','cancel'],['nodes/:nodeId/complete','complete'],['choices/:nodeId','choice']].map(([path,kind]) =>
    ['POST /v1/city/opportunities/:npcId/:graphRef/' + path, { operationId:'cityWorldOpportunity' + kind[0].toUpperCase() + kind.slice(1),
      requestSchema:CITY_WORLD_OPPORTUNITY_REQUEST_SCHEMAS[kind], responseSchema:{ $ref:'#/components/schemas/CityWorldOpportunityResult' },
      requestParameters:[{ name:'Idempotency-Key', in:'header', required:true, schema:{ type:'string', minLength:1, maxLength:128 } }],
      description:'Use the private issued opportunity. Owner/NPC generations and district are freshness only; canonical server state and consent determine authority. Cancellation is release-only.',
    }])),
  ...Object.fromEntries([['interior','CityHomeInterior'],['invitations','CityHomeInvitations'],['recovery','CityHomeRecovery'],['activity-history','CityHomeActivityHistory']].map(([path, schema]) =>
    ['GET /v1/city/home/' + path, { operationId: 'readCityHome' + path[0].toUpperCase() + path.slice(1),
      ...(path === 'interior' ? { requestParameters: [{ name: 'homeKey', in: 'query', required: true,
        schema: { type: 'string', minLength: 1, maxLength: 128 } }] } : {}),
      responseSchema: { $ref: '#/components/schemas/' + schema } }])),
  ...Object.fromEntries([['activate','activate'],['layout','layout'],['visitors/invite','invite'],['visitors/accept','accept'],
    ['visitors/revoke','revoke'],['visitors/leave','leave'],['storage/store','store'],['storage/retrieve','retrieve'],
    ['storage/recover','recover'],['workbench/craft','craft'],['activity/open','activity_open'],['activity/join','activity_join'],
    ['activity/answer','activity_answer'],['activity/close','activity_close'],['activity/leave','activity_leave']].map(([path, kind]) => ['POST /v1/city/home/' + path, {
      operationId: 'cityHome' + kind[0].toUpperCase() + kind.slice(1), requestSchema: CITY_HOME_BODIES[kind],
      requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
        schema: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[!-~]+$' } }],
      responseSchema: { $ref: '#/components/schemas/CityHomeAck' },
      description: 'Living authenticated owner and canonical deed permissions determine authority. Body identity is freshness only. Retry an uncertain result with the same key and body.',
    }])),
  ...DEPOT_CONTRACTS,
  ...RESOURCE_CONTRACTS,
  ...knowledgeContracts(coordinationContract),
  'GET /v1/coordination': coordinationContract('getCoordinationCatalog', 'CoordinationCatalog'),
  'POST /v1/coordination/:graphId/instances': coordinationContract('createCoordinationInstance', 'CoordinationReceipt', {
    type: 'object', additionalProperties: false, required: ['expectedContentHash'], properties: { expectedContentHash: COORDINATION_HASH },
  }),
  'GET /v1/coordination/instances/:instanceId': coordinationContract('getCoordinationInstance', 'CoordinationInstance'),
  'POST /v1/coordination/instances/:instanceId/act': coordinationContract('actOnCoordinationInstance', 'CoordinationReceipt', {
    type: 'object', additionalProperties: false, required: ['expectedRevision', 'actionId'],
    properties: { expectedRevision: COORDINATION_REVISION, actionId: COORDINATION_IDENTIFIER },
  }),
  'POST /v1/coordination/instances/:instanceId/cancel': coordinationContract('cancelCoordinationInstance', 'CoordinationReceipt', {
    type: 'object', additionalProperties: false, required: ['expectedRevision'], properties: { expectedRevision: COORDINATION_REVISION },
  }),
  'POST /v1/auth/agent': {
    operationId: 'createAgentIdentity',
    requestSchema: { type: 'object', required: ['bootstrapSecret'], properties: {
      bootstrapSecret: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$', description: 'Persist 32 random bytes as unpadded base64url before signup; retry the same secret after an ambiguous response. Save the bearer before acknowledging bootstrap.' },
      inviteCode: { type: 'string', maxLength: 128 },
    } },
    responseSchema: { type: 'object', required: ['token', 'agent'], properties: {
      token: { type: 'string', description: '90-day agent bearer.' },
      agent: { const: true, description: 'Permanently classified at creation; excluded from human-only rewards.' },
    } },
  },
  'POST /v1/access/redeem': {
    operationId: 'redeemLaunchInvite',
    requestSchema: { type: 'object', required: ['bootstrapSecret'], properties: {
      inviteCode: { type: 'string', maxLength: 128, description: 'Unused launch invitation. Reuse the same bootstrapSecret after an ambiguous response.' },
      bootstrapSecret: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$', description: 'Persist 32 cryptographically random bytes encoded as unpadded base64url before submitting.' },
    } },
  },
  'POST /v1/access/session': { operationId: 'restoreBrowserAccess', requestSchema: { type: 'object' } },
  'POST /v1/access/logout': { operationId: 'clearBrowserAccess', requestSchema: { type: 'object' } },
  'GET /v1/invites': { operationId: 'getLaunchInvites' },
  'GET /v1/warehouses': { operationId: 'getGameWarehouseOffersAndOwnLeases' },
  'POST /v1/depot/:id/warehouse-offer': {
    operationId: 'configureGameWarehouseOffer', requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedRevision', 'enabled', 'slots', 'cashPerUnitDay'], properties: {
        expectedRevision: { type: 'integer', minimum: 0, maximum: 2147483646 }, enabled: { type: 'boolean' },
        slots: { type: 'integer', minimum: 0, maximum: 40 }, cashPerUnitDay: { type: 'integer', minimum: 0, maximum: 100000 },
      } },
  },
  'POST /v1/warehouses/:id/lease': {
    operationId: 'rentGameWarehouseCapacity', requestSchema: { type: 'object', additionalProperties: false,
      required: ['units', 'expectedOfferRevision', 'maxTotalCash'], properties: {
        units: { type: 'integer', minimum: 1, maximum: 10 }, expectedOfferRevision: { type: 'integer', minimum: 1, maximum: 2147483647 },
        maxTotalCash: { type: 'integer', minimum: 1, maximum: 1000000 },
      } },
  },
  'POST /v1/warehouse-leases/:id/deposit': {
    operationId: 'storeOwnCargoInGameWarehouse', requestSchema: { type: 'object', additionalProperties: false,
      required: ['qty'], properties: { qty: { type: 'integer', minimum: 1, maximum: 10 } } },
  },
  'POST /v1/warehouse-leases/:id/withdraw': {
    operationId: 'retrieveOwnGameWarehouseCargo', requestSchema: { type: 'object', additionalProperties: false,
      required: ['qty'], properties: { qty: { type: 'integer', minimum: 1, maximum: 10 } } },
  },
  'POST /v1/warehouse-leases/:id/close': { operationId: 'closeOwnEmptyGameWarehouseLease' },
  'GET /v1/crew/logistics': { operationId: 'getPrivateCrewLogistics' },
  'POST /v1/crew/logistics-links': {
    operationId: 'shareOwnCrewLogisticsReference', requestSchema: { type: 'object', additionalProperties: false,
      required: ['kind', 'targetId'], properties: {
        kind: { type: 'string', enum: ['tender', 'delivery_commitment', 'warehouse_claim'] },
        targetId: { type: 'string', minLength: 1, maxLength: 128 },
      } },
  },
  'POST /v1/crew/logistics-links/:id/revoke': { operationId: 'revokeCrewLogisticsReference' },
  'GET /v1/franchise-licenses': { operationId: 'getOwnGameFranchiseLicenses' },
  'POST /v1/depot/:id/franchise-offers': {
    operationId: 'offerOwnGameStorefrontBrand', requestSchema: { type: 'object', additionalProperties: false,
      required: ['operatorDepotId', 'companyRevision', 'presetId', 'royaltyBps', 'royaltyCap', 'expiresAt'], properties: {
        operatorDepotId: { type: 'string', minLength: 1, maxLength: 128 },
        companyRevision: { type: 'integer', minimum: 1, maximum: 2147483647 },
        presetId: { type: 'string', enum: ['gin_storefront'] },
        royaltyBps: { type: 'integer', minimum: 1, maximum: 1000 },
        royaltyCap: { type: 'integer', minimum: 1, maximum: 1000000 },
        expiresAt: { type: 'string', format: 'date-time', maxLength: 64 },
      } },
  },
  'POST /v1/franchise-licenses/:id/accept': { operationId: 'acceptOwnGameFranchiseOffer' },
  'POST /v1/franchise-licenses/:id/end': { operationId: 'endOwnGameFranchiseLicense' },
  'GET /v1/intel-forecasts': { operationId: 'getOwnGameForecastJobs' },
  'GET /v1/delivery-finance': { operationId: 'getOwnGameDeliveryAdvances' },
  'POST /v1/delivery-finance/requests': {
    operationId: 'requestFundedGameDeliveryAdvance', requestSchema: { type: 'object', additionalProperties: false,
      required: ['supplierId', 'lenderId', 'commitmentId', 'principal', 'rate', 'hours'], properties: {
        supplierId: { type: 'string', minLength: 1, maxLength: 128 },
        lenderId: { type: 'string', minLength: 1, maxLength: 128 },
        commitmentId: { type: 'string', minLength: 1, maxLength: 128 },
        principal: { type: 'integer', minimum: 5000, maximum: 1000000 },
        rate: { type: 'number', exclusiveMinimum: 0, maximum: 0.5 },
        hours: { type: 'integer', minimum: 1, maximum: 72 },
      } },
  },
  'POST /v1/delivery-finance/:id/offer': { operationId: 'fundOwnRequestedGameDeliveryAdvance',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'POST /v1/delivery-finance/:id/take': { operationId: 'acceptOwnFundedGameDeliveryAdvance',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'POST /v1/delivery-finance/:id/cancel': { operationId: 'cancelOwnUnfundedGameDeliveryAdvance',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'POST /v1/intel-forecasts/reporters/:id/jobs': {
    operationId: 'fundGameForecastJob', requestSchema: { type: 'object', additionalProperties: false,
      required: ['districtId', 'minimumStock', 'feeCash', 'targetAt'], properties: {
        districtId: { type: 'string', minLength: 1, maxLength: 128 },
        minimumStock: { type: 'integer', minimum: 1, maximum: 40 },
        feeCash: { type: 'integer', minimum: 50, maximum: 5000 },
        targetAt: { type: 'string', format: 'date-time', maxLength: 64 },
      } },
  },
  'POST /v1/intel-forecasts/:id/report': {
    operationId: 'submitOwnGameForecastReport', requestSchema: { type: 'object', additionalProperties: false,
      required: ['predictsAvailable'], properties: { predictsAvailable: { type: 'boolean' } } },
  },
  'POST /v1/intel-forecasts/:id/cancel': { operationId: 'refundOwnOpenGameForecastJob' },
  'POST /v1/intel-forecasts/:id/resolve': { operationId: 'resolveOwnObservedGameForecast' },
  'GET /v1/strategies': { operationId: 'getPublicGameStrategyCatalog' },
  'GET /v1/strategies/library': { operationId: 'getOwnGameStrategyLibrary' },
  'POST /v1/strategies': {
    operationId: 'publishOwnGameStrategyVersion', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
      schema: { type: 'string', minLength: 1, maxLength: 200 }, description: 'Persist this logical command identity before posting; exact retries recover the original publication.' }],
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['title', 'rule', 'feeCash'], properties: {
        title: { type: 'string', minLength: 1, maxLength: 100 }, feeCash: { type: 'integer', minimum: 50, maximum: 5000 },
        rule: { type: 'object', additionalProperties: false, required: ['kind', 'districtId', 'minimumStock', 'triggerStock'], properties: {
          kind: { type: 'string', const: 'gin_availability_v1' }, districtId: { type: 'string' },
          minimumStock: { type: 'integer', minimum: 1, maximum: 40 }, triggerStock: { type: 'integer', minimum: 1, maximum: 40 },
        } },
      } },
  },
  'POST /v1/strategies/:id/buy': { operationId: 'buyOwnGameStrategyLicense', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 }, description: 'Reuse the original purchase identity for recovery; a different identity cannot alias an existing license.' }],
    requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'POST /v1/strategies/:id/resolve': { operationId: 'resolveOwnGameStrategyHoldout', requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'GET /v1/strategy-leagues': { operationId: 'getPublicPrizeFreeStrategyBenchmarks' },
  'GET /v1/strategy-leagues/own': { operationId: 'getOwnPrizeFreeStrategyBenchmarks' },
  'POST /v1/strategy-leagues': {
    operationId: 'createOwnPrizeFreeStrategyBenchmark', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
      schema: { type: 'string', minLength: 1, maxLength: 200 } }],
    requestSchema: { type: 'object', additionalProperties: false, required: ['districtId', 'minimumStock'], properties: {
      districtId: { type: 'string' }, minimumStock: { type: 'integer', minimum: 1, maximum: 40 },
    } },
  },
  'POST /v1/strategy-leagues/:id/join': { operationId: 'enterOwnLicensedStrategyBenchmark', requestSchema: { type: 'object', additionalProperties: false,
    required: ['versionId'], properties: { versionId: { type: 'string', minLength: 1, maxLength: 128 } } } },
  'POST /v1/strategy-leagues/:id/start': { operationId: 'startOwnSharedStrategyHoldout', requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'POST /v1/strategy-leagues/:id/resolve': { operationId: 'resolveOwnSharedStrategyBenchmark', requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'GET /v1/market/feed': { operationId: 'getPublicGameMarketFeed', requestParameters: [
    { name: 'districtId', in: 'query', required: true, schema: { type: 'string', enum: DISTRICTS.map(d => d.id) } },
    { name: 'goodId', in: 'query', required: true, schema: { type: 'string', const: 'gin' } },
  ] },
  'GET /v1/company-succession': { operationId: 'getOwnGameCompanySuccession' },
  'GET /v1/company/operator': { operationId: 'getOwnCompanyOperators' },
  'GET /v1/buyer-cooperatives': {"operationId":"getOwnBuyerCooperativeCustody"},
  'GET /v1/buyer-cooperatives/public': {"operationId":"getPublishedBuyerCooperativeTerms"},
  'POST /v1/buyer-cooperatives': {"operationId":"createFrozenBuyerCooperative","requestParameters":[{"name":"Idempotency-Key","in":"header","required":true,"schema":{"type":"string","minLength":1,"maxLength":200}}],"requestSchema":{"type":"object","additionalProperties":false,"required":["members","unitPrice","feeCap","fundingSeconds","orderHours","published","partialPolicy"],"properties":{"members":{"type":"array","minItems":1,"maxItems":3,"items":{"type":"object","additionalProperties":false,"required":["accountId","units"],"properties":{"accountId":{"type":"string","minLength":1,"maxLength":128},"units":{"type":"integer","minimum":1,"maximum":8}}}},"unitPrice":{"type":"integer","minimum":50,"maximum":100000},"feeCap":{"type":"integer","minimum":1,"maximum":10000},"fundingSeconds":{"type":"integer","minimum":60,"maximum":21600},"orderHours":{"type":"integer","minimum":1,"maximum":24},"published":{"type":"boolean"},"partialPolicy":{"type":"string","const":"proportional"}}}},
  'POST /v1/buyer-cooperatives/:id/fund': {"operationId":"ConsentAndFundOwnCooperativeShare","requestParameters":[{"name":"Idempotency-Key","in":"header","required":true,"schema":{"type":"string","minLength":1,"maxLength":200}}],"requestSchema":{"type":"object","additionalProperties":false,"required":["consent","termsHash","maxCash"],"properties":{"consent":{"type":"boolean","const":true},"termsHash":{"type":"string","pattern":"^[a-f0-9]{64}$"},"maxCash":{"type":"integer","minimum":1,"maximum":810000}}}},
  'POST /v1/buyer-cooperatives/:id/launch': {"operationId":"LaunchFullyFundedCooperativeMarketOrder","requestParameters":[{"name":"Idempotency-Key","in":"header","required":true,"schema":{"type":"string","minLength":1,"maxLength":200}}],"requestSchema":{"type":"object","additionalProperties":false,"required":["termsHash"],"properties":{"termsHash":{"type":"string","pattern":"^[a-f0-9]{64}$"}}}},
  'POST /v1/buyer-cooperatives/:id/settle': {"operationId":"SettleCooperativeMarketCustody","requestParameters":[{"name":"Idempotency-Key","in":"header","required":true,"schema":{"type":"string","minLength":1,"maxLength":200}}],"requestSchema":{"type":"object","additionalProperties":false,"required":["cancel"],"properties":{"cancel":{"type":"boolean"}}}},
  'POST /v1/buyer-cooperatives/:id/claim': {"operationId":"ClaimOwnCooperativeAllocation","requestParameters":[{"name":"Idempotency-Key","in":"header","required":true,"schema":{"type":"string","minLength":1,"maxLength":200}}],"requestSchema":{"type":"object","additionalProperties":false,"required":["cash","ginQty"],"properties":{"cash":{"type":"boolean"},"ginQty":{"type":"integer","minimum":0,"maximum":8}}}},
  'GET /v1/company/opportunities': { operationId: 'getOwnPublicOpportunityInbox', requestParameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50 } }, { name: 'after', in: 'query', schema: { type: 'string', maxLength: 36 } }] },
  'POST /v1/company/opportunities/subscription': { operationId: 'SetOwnOpportunitySubscription', requestSchema: { type: 'object', additionalProperties: false, required: ['enabled','expectedRevision','kinds','district','good'], properties: { enabled: { type: 'boolean' }, expectedRevision: { type: 'integer', minimum: 0, maximum: 2147483646 }, kinds: { type: 'array', minItems: 1, maxItems: 5, uniqueItems: true, items: { type: 'string', enum: ['depot','warehouse','delivery','tender','employment'] } }, district: { type: ['string','null'], enum: [null,...DISTRICTS.map(d=>d.id)] }, good: { type: ['string','null'], enum: [null,...GOODS.map(g=>g.id)] } } } },
  'POST /v1/company/opportunities/refresh': { operationId: 'RefreshOwnPublicOpportunityInbox', requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'POST /v1/company/opportunities/acknowledge': { operationId: 'AcknowledgeOwnExactOpportunityQuote', requestSchema: { type: 'object', additionalProperties: false, required: ['noticeId','expectedHash'], properties: { noticeId: { type: 'string', minLength: 36, maxLength: 36 }, expectedHash: { type: 'string', pattern: '^[0-9a-f]{64}$' } } } },
  'GET /v1/company/reputation': { operationId: 'getOwnCanonicalCommercialReputation' },
  'GET /v1/company/reputation/public/:accountId': { operationId: 'getCurrentlyPublishedCoarseCommercialReputation' },
  'POST /v1/company/reputation': { operationId: 'SetOwnCommercialReputationPublication', requestSchema: { type: 'object', additionalProperties: false, required: ['published','expectedRevision'], properties: { published: { type: 'boolean' }, expectedRevision: { type: 'integer', minimum: 0, maximum: 2147483646 } } } },
  'POST /v1/company/reputation/refresh': { operationId: 'RefreshOwnCanonicalCommercialProofs', requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'GET /v1/company/seasons': { operationId: 'getOwnProspectiveBusinessSeasons' },
  'GET /v1/company/seasons/public/:id': { operationId: 'getConsentedPrizeFreeBusinessSeasonBands' },
  'POST /v1/company/seasons': { operationId: 'createProspectivePrizeFreeBusinessSeason', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' } }], requestSchema: { type: 'object', additionalProperties: false, required: ['name','enrollmentSeconds','durationSeconds','maxCompanies'], properties: { name: { type: 'string', minLength: 3, maxLength: 64 }, enrollmentSeconds: { type: 'integer', minimum: 60, maximum: 3600 }, durationSeconds: { type: 'integer', minimum: 60, maximum: 86400 }, maxCompanies: { type: 'integer', minimum: 2, maximum: 10 } } } },
  'POST /v1/company/seasons/enroll': { operationId: 'EnrollOwnOriginalDepotInBusinessSeason', requestSchema: { type: 'object', additionalProperties: false, required: ['seasonId','depotId','published'], properties: { seasonId: { type: 'string', minLength: 1, maxLength: 128 }, depotId: { type: 'string', minLength: 1, maxLength: 128 }, published: { type: 'boolean' } } } },
  'POST /v1/company/seasons/visibility': { operationId: 'SetOwnBusinessSeasonPublication', requestSchema: { type: 'object', additionalProperties: false, required: ['seasonId','published','expectedRevision'], properties: { seasonId: { type: 'string', minLength: 1, maxLength: 128 }, published: { type: 'boolean' }, expectedRevision: { type: 'integer', minimum: 1, maximum: 2147483646 } } } },
  'POST /v1/company/seasons/:id/observe': { operationId: 'ObserveOwnActualBusinessSeasonJournal', requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'GET /v1/company/logistics-hubs': { operationId: 'getOwnConsentedLogisticsHubs' },
  'POST /v1/company/logistics-hubs': { operationId: 'SetUpOwnLogisticsHub', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: { type: 'object', additionalProperties: false, required: ['premisesLeaseId', 'warehouseLeaseId', 'financeRequestIds'], properties: { premisesLeaseId: { type: 'string', minLength: 1, maxLength: 128 }, warehouseLeaseId: { type: 'string', minLength: 1, maxLength: 128 }, financeRequestIds: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 128 } } } } },
  'POST /v1/company/logistics-hubs/:id/accept': { operationId: 'ConsentToOwnLogisticsHub', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: { type: 'object', additionalProperties: false, required: ['consent', 'expectedRevision'], properties: { consent: { type: 'boolean', const: true }, expectedRevision: { type: 'integer', minimum: 1, maximum: 2147483646 } } } },
  'POST /v1/company/logistics-hubs/:id/run': { operationId: 'ExecuteOwnFundedLogisticsHubStage', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: { type: 'object', additionalProperties: false, required: ['expectedRevision'], properties: { expectedRevision: { type: 'integer', minimum: 1, maximum: 2147483646 } } } },
  'POST /v1/company/logistics-hubs/:id/cancel': { operationId: 'CloseOwnLogisticsHub', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: { type: 'object', additionalProperties: false, required: ['expectedRevision'], properties: { expectedRevision: { type: 'integer', minimum: 1, maximum: 2147483646 } } } },
  'GET /v1/company/bank': { operationId: 'getOwnGameCashBankPortfolio' },
  'POST /v1/company/bank/policy': { operationId: 'SetOwnerConsentedGameCashBankPolicy', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: { oneOf: [
      { type: 'object', additionalProperties: false, required: ['enabled', 'expectedRevision'], properties: {
        enabled: { type: 'boolean', const: false }, expectedRevision: { type: 'integer', minimum: 1, maximum: 2147483646 },
      } },
      { type: 'object', additionalProperties: false, required: ['expectedRevision', 'enabled', 'consent', 'borrowerIds', 'principal', 'rateBps', 'termHours', 'cashReserve', 'maxExposure', 'lifetimeBudget', 'expiresInSeconds'], properties: {
        expectedRevision: { type: 'integer', minimum: 0, maximum: 2147483646 }, enabled: { type: 'boolean', const: true }, consent: { type: 'boolean', const: true },
        borrowerIds: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' } },
        principal: { type: 'integer', minimum: 5000, maximum: 100000 }, rateBps: { type: 'integer', minimum: 1, maximum: 5000 },
        termHours: { type: 'integer', minimum: 1, maximum: 72 }, cashReserve: { type: 'integer', minimum: 1000, maximum: 10000000 },
        maxExposure: { type: 'integer', minimum: 5000, maximum: 300000 }, lifetimeBudget: { type: 'integer', minimum: 5000, maximum: 1000000 },
        expiresInSeconds: { type: 'integer', minimum: 60, maximum: 604800 },
      } },
    ] } },
  'POST /v1/company/bank/run': { operationId: 'RunOwnAuthorizedGameCashBankPortfolio', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: { type: 'object', additionalProperties: false, required: ['expectedRevision'], properties: {
    expectedRevision: { type: 'integer', minimum: 1, maximum: 2147483646 },
  } } },
  'GET /v1/company/premises': { operationId: 'getOwnCommercialPremises' },
  'GET /v1/company/premises/offers': { operationId: 'getPublishedVerifiedPremisesOffers' },
  'GET /v1/company/premises/leases/:id': { operationId: 'getOwnPaidCommercialOccupancy' },
  'POST /v1/company/premises/offers': { operationId: 'OfferOwnVerifiedCommercialPremises', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: {
    type: 'object', additionalProperties: false, required: ['depotId', 'durationSeconds', 'expectedCompanyRevision', 'expectedRevision', 'offerExpiresAt', 'published', 'rentCash', 'slots'], properties: {
      depotId: { type: ['string', 'null'], pattern: '^[A-Za-z0-9_-]{1,128}$' }, durationSeconds: { type: 'integer', minimum: 60, maximum: 86400 },
      expectedCompanyRevision: { type: 'integer', minimum: 1, maximum: 2147483647 }, expectedRevision: { type: 'integer', minimum: 0, maximum: 2147483646 },
      offerExpiresAt: { type: 'string', format: 'date-time' }, published: { type: 'boolean' }, rentCash: { type: 'integer', minimum: 1, maximum: 100000 },
      slots: { type: 'integer', minimum: 1, maximum: 2 },
    } } },
  'POST /v1/company/premises/offers/:id/lease': { operationId: 'LeaseVerifiedCommercialPremises', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: {
    type: 'object', additionalProperties: false, required: ['consent', 'expectedRevision', 'maxRentCash', 'slot'], properties: {
      consent: { type: 'boolean', const: true }, expectedRevision: { type: 'integer', minimum: 1, maximum: 2147483647 },
      maxRentCash: { type: 'integer', minimum: 1, maximum: 100000 }, slot: { type: 'integer', minimum: 1, maximum: 2 },
    } } },
  'POST /v1/company/premises/offers/:id/cancel': { operationId: 'WithdrawOwnCommercialPremisesOffer', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: {
    type: 'object', additionalProperties: false, required: ['expectedRevision'], properties: { expectedRevision: { type: 'integer', minimum: 1, maximum: 2147483647 } },
  } },
  'POST /v1/company/premises/leases/:id/cancel': { operationId: 'SurrenderOwnPaidCommercialOccupancy', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: {
    type: 'object', additionalProperties: false, required: ['expectedRevision'], properties: { expectedRevision: { type: 'integer', minimum: 1, maximum: 2147483647 } },
  } },
  'GET /v1/company/workflows': { operationId: 'getOwnExecutableCompanyContracts' },
  'POST /v1/company/workflows': { operationId: 'createExecutableCompanyContract', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: {
    type: 'object', additionalProperties: false, required: ['depotId', 'procurementDepotId', 'leaseId', 'commitmentId', 'financeRequestId', 'qty', 'deadlineSeconds'], properties: {
      depotId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' }, procurementDepotId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
      leaseId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' }, commitmentId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
      financeRequestId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' }, qty: { type: 'integer', minimum: 1, maximum: 10 },
      deadlineSeconds: { type: 'integer', minimum: 60, maximum: 21600 },
    } } },
  'POST /v1/company/workflows/:id/advance': { operationId: 'AdvanceCanonicalCompanyContractProof', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: { oneOf: [
      { type: 'object', additionalProperties: false, required: ['stage', 'proofId'], properties: {
        stage: { type: 'string', enum: ['procurement', 'delivery'] }, proofId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
      } },
      { type: 'object', additionalProperties: false, required: ['stage', 'proofId', 'withdrawalProofId'], properties: {
        stage: { type: 'string', const: 'custody' }, proofId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
        withdrawalProofId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
      } },
    ] } },
  'POST /v1/company/workflows/:id/cancel': { operationId: 'CancelOwnExecutableCompanyContract', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'GET /v1/company/employment': { operationId: 'getOwnGameEmployment' },
  'GET /v1/company/employment/offers': { operationId: 'getPublishedGameEmploymentOffers' },
  'POST /v1/company/employment': { operationId: 'createPrepaidGameEmployment', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: {
    type: 'object', additionalProperties: false, required: ['depotId', 'expiresAt', 'slots', 'wageCash', 'acceptAgents', 'acceptHumans'], properties: {
      depotId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' }, expiresAt: { type: 'string', format: 'date-time' },
      slots: { type: 'integer', minimum: 1, maximum: 5 }, wageCash: { type: 'integer', minimum: 1, maximum: 100000 },
      acceptAgents: { type: 'boolean' }, acceptHumans: { type: 'boolean' },
    } } },
  'POST /v1/company/employment/:id/accept': { operationId: 'acceptCanonicalGameEmployment', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: {
    type: 'object', additionalProperties: false, required: ['commitmentId', 'consent'], properties: {
      commitmentId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' }, consent: { type: 'boolean', const: true },
    } } },
  'POST /v1/company/employment/:id/claim': { operationId: 'claimDeliveredGameEmploymentWage', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: {
    type: 'object', additionalProperties: false, required: ['commitmentId'], properties: {
      commitmentId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
    } } },
  'POST /v1/company/employment/:id/close': { operationId: 'CloseOwnGameEmploymentReserve', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
    schema: { type: 'string', minLength: 1, maxLength: 200 } }], requestSchema: {
    type: 'object', additionalProperties: false, properties: {},
  } },
  'POST /v1/company/operator': { operationId: 'enrollOwnCompanyOperator', requestSchema: {
    type: 'object', additionalProperties: false, required: ['depotId', 'policyId', 'expectedRevision', 'enabled'], properties: {
      depotId: { type: 'string', minLength: 1, maxLength: 128 }, policyId: { type: 'string', minLength: 1, maxLength: 128 },
      expectedRevision: { type: 'integer', minimum: 0, maximum: 9007199254740990 }, enabled: { type: 'boolean' },
      pricePolicy: { oneOf: [{ type: 'null' }, { type: 'object', additionalProperties: false,
        required: ['minSalePrice', 'maxSalePrice', 'targetMarginBps', 'expiresInSeconds'], properties: {
          minSalePrice: { type: 'integer', minimum: 50, maximum: 1000000 }, maxSalePrice: { type: 'integer', minimum: 50, maximum: 1000000 },
          targetMarginBps: { type: 'integer', minimum: 1, maximum: 100000 }, expiresInSeconds: { type: 'integer', minimum: 60, maximum: 604800 },
        } }] },
    } } },
  'POST /v1/company/operator/run': { operationId: 'runOwnAuthorizedCompanyOperator', requestSchema: {
    type: 'object', additionalProperties: false, required: ['depotId', 'requestKey'], properties: {
      depotId: { type: 'string', minLength: 1, maxLength: 128 }, requestKey: { type: 'string', pattern: '^[A-Za-z0-9:_-]{1,128}$' },
    } } },
  'POST /v1/company-succession': {
    operationId: 'resumeOwnGameCompanyWithNewFundedFront', requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
      schema: { type: 'string', minLength: 1, maxLength: 200 }, description: 'Persist this consent identity before posting; exact retries recover the original opening receipt.' }],
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedCompanyRevision', 'predecessorCharacterId', 'maxOpeningCash', 'consent'], properties: {
        expectedCompanyRevision: { type: 'integer', minimum: 1, maximum: 2147483646 },
        predecessorCharacterId: { type: 'string', minLength: 1, maxLength: 128 }, maxOpeningCash: { type: 'integer', const: 5000 }, consent: { type: 'boolean', const: true },
      } },
  },
  'GET /v1/logistics-coverage': { operationId: 'getOwnGameLogisticsCoverage' },
  'POST /v1/logistics-coverage/offers': {
    operationId: 'offerOwnGameLogisticsCoverage', requestSchema: { type: 'object', additionalProperties: false,
      required: ['leaseId', 'coveredUnits', 'cashPerUnit', 'premiumCash', 'expiresAt'], properties: {
        leaseId: { type: 'string', minLength: 1, maxLength: 200 }, coveredUnits: { type: 'integer', minimum: 1, maximum: 10 },
        cashPerUnit: { type: 'integer', minimum: 1, maximum: 100000 }, premiumCash: { type: 'integer', minimum: 0, maximum: 1000000 },
        expiresAt: { type: 'string', format: 'date-time' },
      } },
  },
  'POST /v1/logistics-coverage/:id/accept': { operationId: 'acceptOwnGameLogisticsCoverage', requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'POST /v1/logistics-coverage/:id/cancel': { operationId: 'cancelOwnUnfundedGameLogisticsCoverage', requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'POST /v1/logistics-coverage/:id/claim': { operationId: 'claimOwnGameLogisticsCoverage', requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'POST /v1/logistics-coverage/:id/refund': { operationId: 'refundOwnGameLogisticsCoverageReserve', requestSchema: { type: 'object', additionalProperties: false, properties: {} } },
  'POST /v1/invites': { operationId: 'issueCrewLaunchInvite', requestSchema: { type: 'object' } },
  'GET /v1/agent/turn': {
    operationId: 'getAgentTurn',
    responseSchema: { $ref: '#/components/schemas/AgentTurn' },
  },
  'POST /v1/agent/act': {
    operationId: 'executeAgentTurnAction',
    requestSchema: { type: 'object', additionalProperties: false, required: ['turnId', 'actionId'], properties: {
      turnId: { type: 'string', pattern: '^turn_[0-9a-f]{64}$' }, actionId: { type: 'string', minLength: 1 },
      decisionCallId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
      minigame: CRIME_MINIGAME_SUBMISSION,
    } },
    responseSchema: { $ref: '#/components/schemas/AgentActReceipt' },
    extraResponses: { 409: { description: 'stale_turn — use the replacement AgentTurn in the response and choose again.' } },
  },
  'GET /v1/supply-tenders': { operationId: 'getFundedSupplyTenders' },
  'POST /v1/depot/:id/orders/:orderId/tender': {
    operationId: 'publishFundedSupplyTender', requestSchema: { type: 'object', additionalProperties: false,
      required: ['qty', 'unitPrice', 'offersCloseAt'], properties: {
        qty: { type: 'integer', minimum: 1, maximum: 40 }, unitPrice: { type: 'integer', minimum: 50, maximum: 1000000 },
        offersCloseAt: { type: 'string', format: 'date-time' },
      } },
  },
  'POST /v1/supply-tenders/:id/offers': {
    operationId: 'offerFundedSupplyTender', requestSchema: { type: 'object', additionalProperties: false,
      required: ['qty', 'unitPrice', 'maxProcurementCash', 'acceptUntil', 'deliverBy'], properties: {
        qty: { type: 'integer', minimum: 1, maximum: 40 }, unitPrice: { type: 'integer', minimum: 50, maximum: 1000000 },
        maxProcurementCash: { type: 'integer', minimum: 1, maximum: 100000 },
        acceptUntil: { type: 'string', format: 'date-time' }, deliverBy: { type: 'string', format: 'date-time' },
      } },
  },
  'POST /v1/supply-tenders/:id/offers/:offerId/award': { operationId: 'awardFundedSupplyOffer' },
  'POST /v1/supply-tenders/:id/offers/withdraw': { operationId: 'withdrawOwnSupplyOffer' },
  'POST /v1/supply-tenders/:id/cancel': { operationId: 'cancelOwnSupplyTender' },
  'POST /v1/crimes/:id': {
    operationId: 'commitCrime',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      approach: { type: 'string', enum: ['quiet', 'standard', 'loud'], default: 'standard' },
      minigame: CRIME_MINIGAME_SUBMISSION,
      puzzle: { ...TASK_PUZZLE_SUBMISSION, deprecated: true, description: 'Legacy deduction preparation. Does not replace the high-tier minigame or change its score. Any committed crime attempt invalidates previous preparations.' },
    } },
  },
  'GET /v1/crimes/:id/challenge': { operationId: 'getCrimeMinigame',
    requestParameters: [{ name: 'approach', in: 'query', required: false,
      schema: { type: 'string', enum: ['quiet', 'standard', 'loud'], default: 'standard' } }],
  },
  'POST /v1/market/:id/fill': {
    operationId: 'fillMarketOrder',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      qty: { type: 'integer', minimum: 1 },
    }, required: ['qty'] },
  },
  'POST /v1/goods/buy': {
    operationId: 'buyTradeGood',
    requestSchema: { type: 'object', additionalProperties: false, required: ['goodId', 'qty'], properties: {
      goodId: { type: 'string' }, qty: { type: 'integer', minimum: 1 },
    } },
  },
  'POST /v1/goods/sell': {
    operationId: 'sellTradeGood',
    requestSchema: { type: 'object', additionalProperties: false, required: ['goodId', 'qty'], properties: {
      goodId: { type: 'string' }, qty: { type: 'integer', minimum: 1 },
    } },
  },
  'POST /v1/crew/recruiting': {
    operationId: 'setCrewRecruiting',
    requestSchema: { type: 'object', additionalProperties: false, required: ['on'], properties: {
      on: { type: 'boolean' },
    } },
  },
  'POST /v1/gangs/stipend': {
    operationId: 'payFamilyOmrStipend',
    requestSchema: { type: 'object', additionalProperties: false, required: ['characterId', 'amount'], properties: {
      characterId: { type: 'string', minLength: 1 },
      amount: { type: 'integer', minimum: 1 },
    } },
  },
  'POST /v1/gangs/recruiting': {
    operationId: 'setFamilyOpenJoin',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      openJoin: { type: 'boolean' },
      probationJoin: { type: 'boolean' },
    } },
  },
  'POST /v1/gangs/invite': {
    operationId: 'inviteFamilyMember',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      characterId: { type: 'string', minLength: 1 },
      name: { type: 'string', minLength: 2, maxLength: 24 },
    } },
  },
  'POST /v1/heists/:id/commit': {
    operationId: 'commitHeistRole',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/heists/:id/join': {
    operationId: 'joinHeistRole',
    requestSchema: { type: 'object', additionalProperties: false, required: ['role'], properties: {
      role: { type: 'string', enum: ['driver', 'muscle', 'hacker', 'lookout'] },
      commit: { type: 'boolean' },
    } },
  },
  'POST /v1/heists/:id/standin': {
    operationId: 'standInHeistRole',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      role: { type: 'string', enum: ['driver', 'muscle', 'hacker', 'lookout'] },
      openToAgents: { type: 'boolean' },
      autoGoWhenReady: { type: 'boolean' },
    } },
  },
  'POST /v1/heists/:id/kick': {
    operationId: 'kickHeistMember',
    requestSchema: { type: 'object', additionalProperties: false, required: ['characterId'], properties: {
      characterId: { type: 'string', minLength: 1 },
    } },
  },
  'GET /v1/syndicate': { operationId: 'getAgentSyndicate' },
  'POST /v1/syndicate/claim': {
    operationId: 'claimSyndicateTribute',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/syndicate/warrants': {
    operationId: 'createSyndicateWarrant',
    requestSchema: { type: 'object', additionalProperties: false, required: ['headline'], properties: {
      kind: { type: 'string', enum: ['crew', 'heist', 'family', 'rival'], default: 'crew' },
      headline: { type: 'string', minLength: 4, maxLength: 96 },
      targetName: { type: 'string', maxLength: 24 },
    } },
  },
  'POST /v1/agent/builder': {
    operationId: 'setAgentBuilderMetadata',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      builderName: { type: ['string', 'null'], maxLength: 32 },
      builderUrl: { type: ['string', 'null'], maxLength: 160 },
      framework: { type: ['string', 'null'], maxLength: 32 },
      policy: { type: 'string', enum: ['conservative_earner', 'syndicate_banker', 'quartermaster_smuggler', 'capo_recruiter'] },
    } },
  },
  'GET /v1/agent/events': {
    operationId: 'readAgentWakeupEvents',
    requestParameters: [
      { name: 'after', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100 } },
      { name: 'topics', in: 'query', required: false, schema: { type: 'string' } },
    ],
  },
  'GET /v1/agent/events/stream': {
    operationId: 'streamAgentWakeupEvents',
    requestParameters: [
      { name: 'after', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'topics', in: 'query', required: false, schema: { type: 'string' } },
      { name: 'stream', in: 'query', required: false, schema: { type: 'string', enum: ['1'] } },
    ],
  },
  'POST /v1/agent/webhooks': {
    operationId: 'registerAgentWakeupWebhook',
    requestSchema: { type: 'object', additionalProperties: false, required: ['url'], properties: {
      url: { type: 'string', maxLength: 240 },
      topics: { type: 'array', items: { type: 'string', enum: ['retainer.opened', 'heist.open_to_agents', 'manhunt.tail_detected', 'law.indicted', 'flashpoint.rotated'] } },
      secret: { type: 'string', minLength: 16, maxLength: 128 },
    } },
  },
  'POST /v1/syndicate/city-intel': {
    operationId: 'claimCityIntelAdvantage',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      sourceId: { type: 'string', maxLength: 160 },
    } },
  },
  'GET /v1/bodyguards': { operationId: 'getBodyguardBoard' },
  'GET /v1/business/directory': { operationId: 'getRivalBusinessDirectory' },
  'POST /v1/cars/batch': {
    operationId: 'batchClearCommonCars',
    requestSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['fence', 'melt'] },
    } },
  },
  'POST /v1/train': {
    operationId: 'trainCoreStatHeavySet',
    requestSchema: { type: 'object', additionalProperties: false, required: ['stat'], properties: {
      stat: { type: 'string', enum: ['muscle', 'cunning', 'speed'] },
      reps: { type: 'integer', minimum: 1, maximum: 3 },
    } },
  },
  'POST /v1/gangs/stipend/cash': {
    operationId: 'distributeFamilyCashStipend',
    requestSchema: { type: 'object', additionalProperties: false, required: ['characterId', 'amount'], properties: {
      characterId: { type: 'string', minLength: 1 },
      amount: { type: 'integer', minimum: 1000, maximum: 250000 },
    } },
  },
  'POST /v1/call/decline': {
    operationId: 'declineOpenContactCall',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/garage/:carId/getaway': {
    operationId: 'stageGetawayCar',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'DELETE /v1/garage/getaway': {
    operationId: 'clearGetawayCar',
  },
  'POST /v1/business/:id/torch': {
    operationId: 'torchRivalBusiness',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/business/:id/repair': {
    operationId: 'repairTorchedBusiness',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/business/:id/stock': {
    operationId: 'stockBusinessVenue',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      goodId: { type: 'string' },
      drugId: { type: 'string' },
    } },
  },
  'POST /v1/business/sweep': {
    operationId: 'sweepSafeBusinesses',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/business/:id/stock-ally': {
    operationId: 'stockAlliedBusinessVenue',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      goodId: { type: 'string' },
      drugId: { type: 'string' },
    } },
  },
  'POST /v1/business/:id/produce': {
    operationId: 'produceAtBusinessWorkshop',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      recipe: { type: 'string', enum: ['crates', 'precursor', 'special', 'materials', 'lock_tool', 'pier_manifest', 'parts', 'steel', 'wire'] },
    } },
  },
  'GET /v1/business/b2b': {
    operationId: 'getBusinessB2bOrders',
  },
  'POST /v1/business/b2b': {
    operationId: 'postBusinessB2bOrder',
    requestSchema: { type: 'object', additionalProperties: false, required: ['qty', 'price'], properties: {
      district: { type: 'string', maxLength: 24 },
      itemKind: { type: 'string', maxLength: 32 },
      qty: { type: 'integer', minimum: 1, maximum: 50 },
      price: { type: 'integer', minimum: 1000, maximum: 5000000 },
    } },
  },
  'POST /v1/business/b2b/:id/fill': {
    operationId: 'fillBusinessB2bOrder',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/business/b2b/:id/cancel': {
    operationId: 'cancelBusinessB2bOrder',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/garage/:carId/salvage': {
    operationId: 'salvageGarageCarForMaterials',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/wire/rig': {
    operationId: 'craftWireBypassRig',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/law/witpro/break': {
    operationId: 'breakWitnessProtection',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/gangs/armory/draw': {
    operationId: 'drawFamilyArmoryRounds',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      rounds: { type: 'integer', minimum: 1, maximum: 500 },
    } },
  },
  'POST /v1/gangs/war/truce': {
    operationId: 'proposeOrAcceptFamilyWarTruce',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      action: { type: 'string', enum: ['propose', 'accept', 'decline'] },
      reparationsBps: { type: 'integer', minimum: 0, maximum: 1500 },
    } },
  },
  'POST /v1/convoy/:id/escort': {
    operationId: 'claimConvoyEscortBounty',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/loans/request': {
    operationId: 'requestCollateralLoan',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      principal: { type: 'integer', minimum: 5000 },
      amount: { type: 'integer', minimum: 5000 },
      rate: { type: 'number', minimum: 0.01, maximum: 0.5 },
      maxVigBps: { type: 'integer', minimum: 100, maximum: 5000 },
      hours: { type: 'integer', minimum: 1, maximum: 72 },
      dueHours: { type: 'integer', minimum: 1, maximum: 72 },
      carId: { type: 'string' },
      collateralOmr: { type: 'integer', minimum: 0 },
    } },
  },
  'POST /v1/loans/requests/:id/fund': {
    operationId: 'fundCollateralLoanRequest',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/loans/requests/:id/cancel': {
    operationId: 'cancelCollateralLoanRequest',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'GET /v1/chat/district': {
    operationId: 'getDistrictChat',
  },
  'POST /v1/chat/district': {
    operationId: 'postDistrictChat',
    requestSchema: { type: 'object', additionalProperties: false, required: ['text'], properties: {
      text: { type: 'string', minLength: 1, maxLength: 240 },
    } },
  },
  'POST /v1/path/cloak': {
    operationId: 'activateShadowCloak',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'GET /v1/concessions': {
    operationId: 'getMunicipalConcessionsBoard',
  },
  'POST /v1/concessions/:id/bid': {
    operationId: 'bidMunicipalConcession',
    requestSchema: { type: 'object', additionalProperties: false, required: ['amount'], properties: {
      amount: { type: 'integer', minimum: 25000 },
    } },
  },
  'POST /v1/concessions/claim-refund': {
    operationId: 'claimConcessionOutbidRefund',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'GET /v1/dynasty/heirlooms': {
    operationId: 'getDynastyHeirloomVault',
  },
  'POST /v1/dynasty/vault-annex': {
    operationId: 'buyDynastyCashVaultAnnex',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/dynasty/heirlooms': {
    operationId: 'setDynastyHeirlooms',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      gun: { type: ['string', 'null'] },
      carId: { type: ['string', 'null'] },
    } },
  },
  'GET /v1/commission/ordinances': {
    operationId: 'getCommissionOrdinances',
  },
  'POST /v1/commission/ordinances/vote': {
    operationId: 'voteCommissionOrdinance',
    requestSchema: { type: 'object', additionalProperties: false, required: ['ordinance'], properties: {
      ordinance: { type: 'string', enum: ['prohibition_crackdown', 'open_skies', 'harbor_accord'] },
    } },
  },
  'GET /v1/syndicate/rounds': {
    operationId: 'getSyndicateRoundsQuote',
  },
  'POST /v1/syndicate/rounds': {
    operationId: 'runSyndicateRounds',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      safeOnly: { type: 'boolean', default: true },
    } },
  },
  'GET /v1/streets/manhunt': {
    operationId: 'getManhuntBoard',
  },
  'POST /v1/streets/manhunt/evade': {
    operationId: 'evadeManhuntTail',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/streets/manhunt/decoy': {
    operationId: 'armManhuntDecoy',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/syndicate/will': {
    operationId: 'setUnderworldWill',
    requestSchema: { type: 'object', additionalProperties: false, required: ['kind'], properties: {
      kind: { type: 'string', minLength: 1 },
    } },
  },
  'DELETE /v1/syndicate/will': {
    operationId: 'clearUnderworldWill',
  },
  'GET /v1/syndicate/retainers': {
    operationId: 'getAgentRetainers',
  },
  'POST /v1/syndicate/retainers': {
    operationId: 'postAgentRetainer',
    requestSchema: { type: 'object', additionalProperties: false, required: ['duty', 'reward'], properties: {
      duty: { type: 'string', enum: ['patrol_turf', 'run_rounds', 'scout_market'] },
      district: { type: 'string', maxLength: 24 },
      reward: { type: 'integer', minimum: 5000, maximum: 500000 },
      batches: { type: 'integer', minimum: 1, maximum: 3 },
    } },
  },
  'POST /v1/syndicate/retainers/:id/cancel': {
    operationId: 'cancelAgentRetainer',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/syndicate/retainers/:id/fulfill': {
    operationId: 'fulfillAgentRetainer',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'GET /v1/syndicate/rico': {
    operationId: 'getRicoBoard',
  },
  'POST /v1/syndicate/rico/clear': {
    operationId: 'clearRicoExposure',
    requestSchema: { type: 'object', additionalProperties: false, properties: {
      mode: { type: 'string', enum: ['shred_clue', 'counsel_retainer'], default: 'counsel_retainer' },
    } },
  },
  'POST /v1/auth/recovery-code': {
    operationId: 'issueAccountRecoveryCode',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/auth/recover': {
    operationId: 'redeemAccountRecoveryCode',
    requestSchema: { type: 'object', additionalProperties: false, required: ['code'], properties: {
      code: { type: 'string', minLength: 16, maxLength: 64 },
    } },
  },
  'GET /v1/streets/flashpoint': {
    operationId: 'getFlashpointBoard',
  },
  'POST /v1/streets/flashpoint/claim': {
    operationId: 'claimFlashpointSurge',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'POST /v1/syndicate/cellblock': {
    operationId: 'workCellblockAngle',
    requestSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'GET /v1/content': {
    operationId: 'getAuthoredContent',
    responseSchema: { $ref: '#/components/schemas/ContentBoard' },
  },
  'POST /v1/content/:namespace/sources/:sourceId/collect': {
    operationId: 'collectAuthoredContentSource',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedContentHash'], properties: {
        expectedContentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentSupplyReceipt' },
    extraResponses: { 409: CONTENT_STALE_BUNDLE_RESPONSE },
  },
  'POST /v1/content/:namespace/jobs/:jobId/start': {
    operationId: 'startAuthoredContentWorkOrder',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedContentHash'], properties: {
        expectedContentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentWorkOrderStarted' },
    extraResponses: { 409: CONTENT_STALE_BUNDLE_RESPONSE },
  },
  'POST /v1/content/:namespace/jobs/:jobId/collect': {
    operationId: 'collectAuthoredContentWorkOrder',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedContentHash'], properties: {
        expectedContentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentWorkOrderReceipt' },
    extraResponses: { 409: CONTENT_STALE_BUNDLE_RESPONSE },
  },
  'POST /v1/content/:namespace/recipes/:recipeId/craft': {
    operationId: 'craftAuthoredContentRecipe',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedContentHash'], properties: {
        expectedContentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentSupplyReceipt' },
    extraResponses: { 409: CONTENT_STALE_BUNDLE_RESPONSE },
  },
  'POST /v1/content/:namespace/tools/:toolId/repair': {
    operationId: 'repairAuthoredContentTool',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedContentHash'], properties: {
        expectedContentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentToolRepairReceipt' },
    extraResponses: { 409: CONTENT_STALE_BUNDLE_RESPONSE },
  },
  'POST /v1/content/:namespace/exchange/list': {
    operationId: 'listAuthoredContentExchangeOffer',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedContentHash', 'offeredItemId', 'offeredQuantity',
        'requestedItemId', 'requestedQuantity'], properties: {
        expectedContentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        offeredItemId: { type: 'string', minLength: 1 },
        offeredQuantity: { type: 'integer', minimum: 1, maximum: 10000 },
        requestedItemId: { type: 'string', minLength: 1 },
        requestedQuantity: { type: 'integer', minimum: 1, maximum: 10000 },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentExchangeReceipt' },
    extraResponses: { 409: CONTENT_STALE_BUNDLE_RESPONSE },
  },
  'POST /v1/content/:namespace/exchange/:listingId/cancel': {
    operationId: 'cancelAuthoredContentExchangeOffer',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedContentHash'], properties: {
        expectedContentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentExchangeReceipt' },
    extraResponses: { 409: CONTENT_STALE_BUNDLE_RESPONSE },
  },
  'POST /v1/content/:namespace/exchange/:listingId/fill': {
    operationId: 'fillAuthoredContentExchangeOffer',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedContentHash'], properties: {
        expectedContentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentExchangeReceipt' },
    extraResponses: { 409: CONTENT_STALE_BUNDLE_RESPONSE },
  },
  'POST /v1/content/:namespace/instances': {
    operationId: 'createContentInstance',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['scopeKind', 'roleId'], properties: {
        scopeKind: { type: 'string', enum: ['personal', 'crew', 'extended_family', 'invitation'] },
        roleId: { type: 'string', minLength: 1 },
        consent: { type: 'boolean' },
        agendaConsent: { type: 'boolean' },
        invitedAccountIds: { type: 'array', maxItems: 8, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 160 } },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentReceipt' },
  },
  'GET /v1/content/instances/:instanceId': {
    operationId: 'getContentInstance',
    responseSchema: { $ref: '#/components/schemas/ContentReceipt' },
  },
  'POST /v1/content/instances/:instanceId/join': {
    operationId: 'joinContentInstance',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedRevision', 'roleId'], properties: {
        expectedRevision: { type: 'integer', minimum: 0 }, roleId: { type: 'string', minLength: 1 },
        consent: { type: 'boolean' },
        agendaConsent: { type: 'boolean' },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentReceipt' },
    extraResponses: { 409: CONTENT_STALE_RESPONSE },
  },
  'POST /v1/content/instances/:instanceId/consent': {
    operationId: 'setContentConsent',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedRevision', 'on'], properties: {
        expectedRevision: { type: 'integer', minimum: 0 }, on: { type: 'boolean' },
      } },
    responseSchema: { $ref: '#/components/schemas/ContentReceipt' },
    extraResponses: { 409: CONTENT_STALE_RESPONSE },
  },
  'POST /v1/content/instances/:instanceId/act': {
    operationId: 'actOnContentInstance',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedRevision', 'actionId'], properties: {
        expectedRevision: { type: 'integer', minimum: 0 }, actionId: { type: 'string', minLength: 1 },
        answer: { type: 'string' }, choiceId: { type: 'string', minLength: 1 },
        submission: {
          type: 'object', additionalProperties: false,
          properties: {
            ids: { type: 'array', maxItems: 64, items: { type: 'string', minLength: 1, maxLength: 160 } },
            assignments: { type: 'object', maxProperties: 64, additionalProperties: { type: 'string', minLength: 1, maxLength: 160 } },
            conclusionId: { type: 'string', minLength: 1, maxLength: 160 },
            evidenceIds: { type: 'array', minItems: 1, maxItems: 64, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 160 } },
          },
          oneOf: [{ required: ['ids'] }, { required: ['assignments'] }, { required: ['conclusionId', 'evidenceIds'] }],
        },
        hint: { type: 'boolean' },
      }, not: { required: ['answer', 'choiceId'] } },
    responseSchema: { $ref: '#/components/schemas/ContentReceipt' },
    extraResponses: { 409: CONTENT_STALE_RESPONSE },
  },
  'POST /v1/content/instances/:instanceId/quality': {
    operationId: 'actOnContentQuality', requestSchema: QUEST_QUALITY_BODY,
    responseSchema: { $ref: '#/components/schemas/ContentReceipt' },
    extraResponses: { 409: CONTENT_STALE_RESPONSE },
  },
  'POST /v1/content/instances/:instanceId/leave': {
    operationId: 'leaveContentInstance',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedRevision'], properties: { expectedRevision: { type: 'integer', minimum: 0 } } },
    responseSchema: { $ref: '#/components/schemas/ContentReceipt' },
    extraResponses: { 409: CONTENT_STALE_RESPONSE },
  },
  'POST /v1/content/instances/:instanceId/claim': {
    operationId: 'claimContentRewards',
    requestSchema: { type: 'object', additionalProperties: false,
      required: ['expectedRevision'], properties: { expectedRevision: { type: 'integer', minimum: 0 } } },
    responseSchema: { $ref: '#/components/schemas/ContentReceipt' },
    extraResponses: { 409: CONTENT_STALE_RESPONSE },
  },
  'POST /v1/content/instances/:instanceId/notes': {
    operationId: 'addContentCaseNote',
    requestSchema: { type: 'object', additionalProperties: false, required: ['expectedRevision', 'text'], properties: {
      expectedRevision: { type: 'integer', minimum: 0 }, text: { type: 'string', minLength: 1, maxLength: 500 },
    } },
    responseSchema: { $ref: '#/components/schemas/ContentReceipt' }, extraResponses: { 409: CONTENT_STALE_RESPONSE },
  },
  'POST /v1/content/instances/:instanceId/release': {
    operationId: 'releaseContentRole',
    requestSchema: { type: 'object', additionalProperties: false, required: ['expectedRevision'], properties: {
      expectedRevision: { type: 'integer', minimum: 0 },
    } },
    responseSchema: { $ref: '#/components/schemas/ContentReceipt' }, extraResponses: { 409: CONTENT_STALE_RESPONSE },
  },
  'POST /v1/worldgraph/items/:itemId/assign-current-character': worldGraphMutation(
    'assignWorldGraphItemToCurrentCharacter',
  ),
  'GET /v1/worldgraph/inventory': worldGraphRead(
    'getWorldGraphInventory', '#/components/schemas/WorldGraphInventory',
  ),
  'GET /v1/worldgraph/recipes': worldGraphRead(
    'getWorldGraphRecipes', '#/components/schemas/WorldGraphRecipeCatalog',
  ),
  'POST /v1/worldgraph/recipes/:recipeId/craft': worldGraphMutation('craftWorldGraphRecipe'),
  'POST /v1/worldgraph/recipes/:recipeId/salvage/:carId': worldGraphMutation('salvageCarWithWorldGraphRecipe'),
  'GET /v1/city/homes': {
    operationId: 'getDistrictHomeDirectory',
    requestParameters: [
      { name: 'district', in: 'query', required: true, schema: { type: 'string', enum: ['docks', 'neon', 'foundry', 'brick', 'canal', 'cathedral'] } },
      { name: 'after', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 128 } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 64, default: 32 } },
    ],
    responseSchema: { type: 'object', additionalProperties: false,
      required: ['viewer', 'districtId', 'placement', 'homes', 'myHome', 'nextCursor', 'total'], properties: {
        viewer: { type: 'object', additionalProperties: false, required: ['characterId', 'generation', 'district'], properties: {
          characterId: { type: 'string' }, generation: { type: 'integer', minimum: 1 }, district: { type: 'string' },
        } },
        districtId: { type: 'string' }, placement: { const: 'illustrative' },
        homes: { type: 'array', maxItems: 64, items: { type: 'object', additionalProperties: false,
          required: ['key', 'street', 'districtId', 'buildingId', 'owner', 'mine', 'ownership'], properties: {
            key: { type: 'string', minLength: 1, maxLength: 128 }, street: { type: 'string', minLength: 1, maxLength: 128 },
            buildingId: { type: ['string', 'null'], pattern: '^(docks|neon|foundry|brick|canal|cathedral)-[0-9]{4}$' },
            districtId: { type: 'string' }, mine: { type: 'boolean' }, ownership: { enum: ['city', 'external', 'estate'] },
            owner: { oneOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['name', 'kind'], properties: {
              name: { type: 'string' }, kind: { enum: ['player', 'agent', 'npc'] },
            } }] },
          } } },
        myHome: { oneOf: [{ type: 'null' }, { type: 'object', additionalProperties: false,
          required: ['key', 'street', 'districtId', 'buildingId', 'owner', 'mine', 'ownership'], properties: {
            key: { type: 'string', minLength: 1, maxLength: 128 }, street: { type: 'string', minLength: 1, maxLength: 128 },
            buildingId: { type: ['string', 'null'], pattern: '^(docks|neon|foundry|brick|canal|cathedral)-[0-9]{4}$' },
            districtId: { type: 'string' }, mine: { type: 'boolean' }, ownership: { enum: ['city', 'external', 'estate'] },
            owner: { oneOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['name', 'kind'], properties: {
              name: { type: 'string' }, kind: { enum: ['player', 'agent', 'npc'] },
            } }] },
          } }] },
        nextCursor: { type: ['string', 'null'], maxLength: 128 }, total: { type: 'integer', minimum: 0 },
      } },
  },
  'GET /v1/city/presence': {
    operationId: 'getCityPresence',
    requestParameters: [
      { name: 'cursor', in: 'query', required: false, schema: { type: 'string', maxLength: 512 } },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 40, default: 24 } },
    ],
    responseSchema: { type: 'object', required: ['viewer', 'district', 'actors', 'nextCursor', 'hasMore', 'placement'], properties: {
      actors: { type: 'array', maxItems: 40, items: { type: 'object' } },
      placement: { type: 'string', const: 'approximate_district' },
    } },
  },
  'GET /v1/city/intel': { operationId: 'getCityIntel', responseSchema: CITY_BOARD },
  'POST /v1/city/encounters/:actorId': {
    operationId: 'recordCityEncounter', requestSchema: CITY_ENCOUNTER_BODY,
    requestParameters: [{ name: 'Idempotency-Key', in: 'header', required: true,
      schema: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[!-~]+$' } }],
    pathSchemas: { actorId: { type: 'string', format: 'uuid' } },
    responseSchema: { ...CITY_BOARD, required: [...CITY_BOARD.required, 'ok', 'intel', 'encounteredActor'],
      properties: { ...CITY_BOARD.properties, ok: { const: true }, intel: { type: 'object' }, encounteredActor: { type: 'object' } } },
    responseHeaders: WORLDGRAPH_REPLAY_HEADER,
  },
  'GET /v1/worldgraph/mysteries': worldGraphRead(
    'getWorldGraphMysteries', '#/components/schemas/WorldGraphMysteryDiscovery',
  ),
  'POST /v1/worldgraph/mysteries/:graphId/start': worldGraphMutation('startWorldGraphMystery'),
  'POST /v1/worldgraph/mysteries/:graphId/explore': worldGraphMutation('exploreWorldGraphMystery'),
  'GET /v1/worldgraph/mysteries/:graphId': worldGraphRead(
    'getWorldGraphMystery', '#/components/schemas/WorldGraphMysteryBoard',
  ),
  'POST /v1/worldgraph/mysteries/:graphId/explore': worldGraphMutation('exploreWorldGraphMystery'),
  'POST /v1/worldgraph/mysteries/:graphId/nodes/:nodeId/discover': worldGraphMutation(
    'discoverWorldGraphMysteryNode', WORLDGRAPH_INTERACTION_BODY,
  ),
  'POST /v1/worldgraph/mysteries/:graphId/nodes/:nodeId/complete': worldGraphMutation(
    'completeWorldGraphMysteryNode', WORLDGRAPH_INTERACTION_BODY,
  ),
  'POST /v1/worldgraph/mysteries/:graphId/choices/:nodeId': worldGraphMutation(
    'commitWorldGraphMysteryChoice', WORLDGRAPH_CHOICE_BODY,
  ),
  'POST /v1/worldgraph/mysteries/:graphId/cancel': worldGraphMutation(
    'cancelWorldGraphMystery', WORLDGRAPH_MYSTERY_CANCEL_BODY,
  ),
  'GET /v1/worldgraph/operations': worldGraphRead(
    'getWorldGraphOperations', '#/components/schemas/WorldGraphOperationDiscovery',
  ),
  'POST /v1/worldgraph/operations/:graphId/:operationNodeId/open': worldGraphMutation(
    'openWorldGraphOperation',
  ),
  'GET /v1/worldgraph/operations/:operationId': worldGraphRead(
    'getWorldGraphOperation', '#/components/schemas/WorldGraphOperationBoard',
  ),
  'GET /v1/worldgraph/operations/:operationId/role': worldGraphRead(
    'getWorldGraphOperationRole', '#/components/schemas/WorldGraphRoleBoard',
  ),
  'POST /v1/worldgraph/operations/:operationId/roles/:roleId': worldGraphMutation(
    'assignWorldGraphOperationRole',
  ),
  'POST /v1/worldgraph/operations/:operationId/contributions/:nodeId': worldGraphMutation(
    'contributeToWorldGraphOperation', WORLDGRAPH_INTERACTION_BODY,
  ),
  'POST /v1/worldgraph/operations/:operationId/complete': worldGraphMutation(
    'completeWorldGraphOperation',
  ),
  'POST /v1/worldgraph/operations/:operationId/cancel': worldGraphMutation(
    'cancelWorldGraphOperation',
  ),
};

const AGENT_SCHEMAS = {
  ...TASK_PUZZLE_SCHEMAS,
  ...QUESTING_SCHEMAS,
  DeedDiscovery: {
    type: 'object', required: ['config', 'primaryClaimed', 'currentDistrict', 'questEligible', 'actorEligible', 'buildings'],
    properties: {
      config: { type: 'object', properties: {
        minimumLevel: { type: 'integer' }, stepsRequired: { type: 'integer' },
        cooldownSeconds: { type: 'integer' }, energyPerStep: { type: 'integer' },
        primaryClaimsPerAccount: { type: 'integer' },
        policyVersion: { type: 'integer' },
      } },
      primaryClaimed: { type: 'boolean', description: 'Permanent lifetime issuance history; selling or losing a deed never resets it.' },
      claimedName: { type: ['string', 'null'] }, currentDistrict: { type: 'string' },
      questEligible: { type: 'boolean' }, questSource: { type: ['object', 'null'] },
      actorEligible: { type: 'boolean' }, reason: { type: ['string', 'null'] },
      activeInvestigations: { type: 'array', items: { type: 'object', description: 'An already started building case, using the same objective and eligibility fields as buildings; may be in a different property district.' } },
      buildings: { type: 'array', maxItems: 417, items: { type: 'object', required: ['id', 'district', 'claimed', 'steps', 'qualified', 'canInvestigate', 'canClaim'], properties: {
        id: { type: 'string' }, district: { type: 'string' }, kind: { type: 'string' },
        claimed: { type: 'boolean' }, street: { type: ['string', 'null'] }, steps: { type: 'integer', minimum: 0 },
        qualified: { type: 'boolean' }, source: { type: ['string', 'null'] }, nextInvestigateAt: { type: ['string', 'null'], format: 'date-time' },
        canInvestigate: { type: 'boolean' }, canClaim: { type: 'boolean' },
        legacyReset: { type: 'boolean' }, objective: { type: ['object', 'null'], properties: {
          id: { type: 'string' }, actionId: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' },
          requiredDistrict: { type: 'string' }, canAct: { type: 'boolean' }, blockedReason: { type: ['string', 'null'] },
        } },
      } } },
    },
  },
  ...COMPANY_ECONOMY_SCHEMAS,
  ...EQUIPMENT_ECONOMY_SCHEMAS,
  ...COMPANY_WORKFORCE_SCHEMAS,
  ...COMPANY_COMMERCIAL_SCHEMAS,
  ...CONSIGNMENT_SCHEMAS,
  ...MOBILE_SHOP_SCHEMAS,
  ...SALE_ATTRIBUTION_SCHEMAS,
  ...MERCHANT_LOYALTY_SCHEMAS,
  ...SHOPPING_BASKET_SCHEMAS,
  ...EVENT_MARKET_SCHEMAS,
  ...COMMERCIAL_CAMPAIGN_SCHEMAS,
  ...CUSTOMER_LAYAWAY_SCHEMAS,
  ...CUSTOMER_VAULT_SCHEMAS,
  ...MULTI_HOP_COURIER_SCHEMAS,
  ...COMMISSION_SCHEMAS,
  ...ATOMIC_BARTER_SCHEMAS,
  ...PICKING_PACKING_SCHEMAS,
  ...FREIGHT_SCHEMAS,
  ...CROSS_DOCK_SCHEMAS,
  ...PRODUCTION_SLOT_SCHEMAS,
  ...BUSINESS_RELOCATION_SCHEMAS,
  ...WORKSHOP_FLOOR_SCHEMAS,
  ...EQUIPMENT_RECOVERY_SCHEMAS,
  ...MANUFACTURING_LICENSE_SCHEMAS,
  ...MERCHANT_RETURN_SCHEMAS,
  ...DECISION_DEPENDENCY_SCHEMAS,
  ...COMPANY_AUTONOMY_SCHEMAS,
  ...CITY_SOCIAL_SCHEMAS,
  ...CITY_ENCOUNTER_SCHEMAS,
  CityWorldOpportunityIndex:CITY_WORLD_OPPORTUNITY_INDEX_SCHEMA,
  CityWorldOpportunityDetail:CITY_WORLD_OPPORTUNITY_DETAIL_SCHEMA,
  CityWorldOpportunityResult:CITY_WORLD_OPPORTUNITY_RESULT_SCHEMA,
  ...CITY_HOME_SCHEMAS,
  ...COORDINATION_SCHEMAS,
  ContentGateState: {
    type: 'object', additionalProperties: false,
    required: ['kind', 'label', 'passed'],
    properties: {
      kind: { type: 'string', enum: [
        'party_role', 'at_location', 'level_at_least', 'mastery_at_least', 'path_is',
        'skill_owned', 'discipline_at_least', 'honor_at_least', 'honor_at_most',
        'underworld_standing_at_least', 'crew_membership', 'season_phase_is',
        'story_flag_is', 'completed_node', 'collectible_owned',
        'source_claim', 'source_exhausted', 'inventory_cap', 'materials',
        'skill_level', 'job_active', 'facility_location', 'tool_missing', 'tool_broken', 'tool_full',
      ] },
      label: { type: 'string' },
      passed: { type: 'boolean' }, current: {}, required: {},
      trackId: { type: 'string' }, pathId: { type: 'string' }, skillId: { type: 'string' },
      disciplineId: { type: 'string' }, npcId: { type: 'string' },
      title: { type: 'string' }, roleId: { type: 'string' }, itemId: { type: 'string' },
      facilityId: { type: 'string' }, toolId: { type: 'string' },
      key: { type: 'string' }, nodeId: { type: 'string' }, collectibleId: { type: 'string' },
      location: { oneOf: [{ $ref: '#/components/schemas/ContentLocation' }, { type: 'null' }] },
    },
  },
  ContentStoryFlag: {
    type: 'object', additionalProperties: false,
    required: ['key', 'kind', 'value', 'title', 'recordedAt'],
    properties: {
      key: { type: 'string' }, kind: { type: 'string', enum: [
        'npc_ally', 'npc_grudge', 'district_contact', 'witness_spared', 'family_debt',
        'case_evidence', 'public_reputation', 'future_scene_variant',
      ] },
      value: { type: 'string' }, title: { type: 'string' },
      recordedAt: { type: 'string', format: 'date-time' },
    },
  },
  ContentAction: {
    type: 'object', additionalProperties: false,
    required: ['id', 'kind'],
    properties: {
      id: { type: 'string', minLength: 1 }, kind: { type: 'string' },
      nodeId: { type: 'string' }, title: { type: 'string' }, prompt: { type: ['string', 'null'] },
      submissionKind: { type: 'string', enum: ['normalized_exact', 'ordered_ids', 'unordered_ids', 'mapping', 'proof_sets'] },
      interaction: { $ref: '#/components/schemas/ContentInteraction' },
      spotlight: { type: 'object', additionalProperties: false, required: ['roleId', 'title'],
        properties: { roleId: { type: 'string' }, title: { type: 'string' } } },
      hints: { type: 'array', maxItems: 8, items: { type: 'string' } },
      hintsRemaining: { type: 'integer', minimum: 0 }, canRequestHint: { type: 'boolean' },
      attempts: { type: 'integer', minimum: 0 }, suspicion: { type: 'integer', minimum: 0 },
      maxSuspicion: { type: 'integer', minimum: 1 }, feedback: { type: 'string' },
      options: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['id', 'label', 'available', 'blockedBy'], properties: {
          id: { type: 'string' }, label: { type: 'string' },
          available: { type: 'boolean' },
          blockedBy: { type: 'array', items: { $ref: '#/components/schemas/ContentGateState' } },
        } } },
    },
  },
  ContentMember: {
    type: 'object', additionalProperties: false,
    required: ['name', 'roleId', 'roleTitle', 'participantKind', 'consented', 'leader', 'isMe'],
    properties: {
      name: { type: 'string' }, roleId: { type: 'string' }, roleTitle: { type: 'string' },
      participantKind: { type: 'string', enum: ['agent', 'human_eligible_non_agent'] },
      consented: { type: 'boolean' }, leader: { type: 'boolean' }, isMe: { type: 'boolean' },
    },
  },
  ContentRole: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'participantKinds', 'consentRequired', 'agendaConsentRequired'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' },
      participantKinds: { type: 'array', items: {
        type: 'string', enum: ['agent', 'human_eligible_non_agent'],
      } },
      consentRequired: { type: 'boolean' },
      agendaConsentRequired: { type: 'boolean' },
    },
  },
  ContentOpenRole: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'consentRequired', 'agendaConsentRequired'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' }, consentRequired: { type: 'boolean' },
      agendaConsentRequired: { type: 'boolean' },
    },
  },
  ContentLocation: {
    type: 'object', additionalProperties: false,
    required: ['id', 'districtId', 'title'],
    properties: {
      id: { type: 'string' }, districtId: { type: 'string' }, title: { type: 'string' },
    },
  },
  ContentNode: {
    type: 'object', additionalProperties: false,
    required: ['id', 'type', 'state', 'title'],
    properties: {
      id: { type: 'string' }, type: { type: 'string' }, state: { type: 'string' },
      title: { type: ['string', 'null'] }, prompt: { type: 'string' }, summary: { type: 'string' },
      choiceId: { type: 'string' },
      outcome: { type: 'string', enum: ['success', 'complication'] },
      evidenceKind: { type: 'string', enum: ['confirmed', 'testimony'] },
    },
  },
  ContentAward: {
    type: 'object', additionalProperties: false,
    required: ['kind', 'state', 'id', 'title'],
    properties: {
      kind: { type: 'string', enum: ['award_status', 'award_collectible'] },
      state: { type: 'string', enum: ['pending', 'applied', 'held', 'failed'] },
      id: { type: 'string' }, title: { type: 'string' },
    },
  },
  ContentInstance: {
    type: 'object', additionalProperties: false,
    required: ['id', 'namespace', 'version', 'contentHash', 'experienceId', 'title', 'scopeKind',
      'status', 'revision', 'runKey', 'leader', 'members', 'nodes', 'facts', 'actions', 'awards',
      'createdAt', 'startedAt', 'completedAt', 'formingExpiresAt', 'notes', 'agenda', 'debrief',
      'canReleaseRole', 'journal', 'expectations', 'recap', 'recapText', 'suspicion'],
    properties: {
      id: { type: 'string' }, namespace: { type: 'string' },
      version: { type: 'integer', minimum: 1 }, contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      experienceId: { type: 'string' }, title: { type: 'string' },
      scopeKind: { type: 'string', enum: ['personal', 'crew', 'extended_family', 'invitation'] },
      status: { type: 'string', enum: ['forming', 'active', 'completed', 'abandoned'] },
      revision: { type: 'integer', minimum: 0 }, runKey: { type: 'string' },
      leader: { type: 'boolean' },
      members: { type: 'array', items: { $ref: '#/components/schemas/ContentMember' } },
      nodes: { type: 'array', items: { $ref: '#/components/schemas/ContentNode' } },
      facts: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['key', 'value'], properties: { key: { type: 'string' }, value: {} } } },
      actions: { type: 'array', items: { $ref: '#/components/schemas/ContentAction' } },
      notes: { type: 'array', maxItems: 100, items: { $ref: '#/components/schemas/ContentCaseNote' } },
      agenda: { oneOf: [{ $ref: '#/components/schemas/ContentAgenda' }, { type: 'null' }] },
      debrief: { type: 'array', items: { $ref: '#/components/schemas/ContentDebriefEntry' } },
      canReleaseRole: { type: 'boolean' },
      journal: { type: 'array', items: { $ref: '#/components/schemas/ContentJournalEntry' } },
      expectations: { oneOf: [{ $ref: '#/components/schemas/ContentExpectations' }, { type: 'null' }] },
      recap: { $ref: '#/components/schemas/ContentRecap' }, recapText: { type: 'string' },
      suspicion: { type: 'integer', minimum: 0 },
      quality: QUEST_QUALITY_SCHEMA,
      awards: { type: 'object', additionalProperties: false,
        required: ['pending', 'applied', 'mine'], properties: {
          pending: { type: 'integer', minimum: 0 }, applied: { type: 'integer', minimum: 0 },
          mine: { type: 'array', items: { $ref: '#/components/schemas/ContentAward' } },
        } },
      createdAt: { type: 'string', format: 'date-time' },
      startedAt: { type: ['string', 'null'], format: 'date-time' },
      completedAt: { type: ['string', 'null'], format: 'date-time' },
      formingExpiresAt: { type: ['string', 'null'], format: 'date-time' },
    },
  },
  ContentInstanceSummary: {
    type: 'object', additionalProperties: false,
    required: ['id', 'status', 'revision'],
    properties: {
      id: { type: 'string' },
      status: { type: 'string', enum: ['forming', 'active', 'completed', 'abandoned'] },
      revision: { type: 'integer', minimum: 0 },
    },
  },
  ContentLobby: {
    type: 'object', additionalProperties: false,
    required: ['id', 'namespace', 'version', 'contentHash', 'experienceId', 'title', 'scopeKind',
      'status', 'revision', 'runKey', 'members', 'openRoles', 'createdAt', 'formingExpiresAt'],
    properties: {
      id: { type: 'string' }, namespace: { type: 'string' },
      version: { type: 'integer', minimum: 1 }, contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      experienceId: { type: 'string' }, title: { type: 'string' },
      scopeKind: { type: 'string', enum: ['personal', 'crew', 'extended_family', 'invitation'] },
      status: { type: 'string', enum: ['forming', 'active'] }, revision: { type: 'integer', minimum: 0 },
      runKey: { type: 'string' },
      members: { type: 'array', items: { $ref: '#/components/schemas/ContentMember' } },
      openRoles: { type: 'array', items: { $ref: '#/components/schemas/ContentOpenRole' } },
      createdAt: { type: 'string', format: 'date-time' },
      formingExpiresAt: { type: ['string', 'null'], format: 'date-time' },
    },
  },
  ContentSupplyItem: {
    type: 'object', additionalProperties: false,
    required: ['itemId', 'title', 'quantity'],
    properties: {
      itemId: { type: 'string' }, title: { type: 'string' },
      quantity: { type: 'integer', minimum: 1 },
    },
  },
  ContentCraftingAction: {
    type: 'object', additionalProperties: false,
    required: ['method', 'path', 'body'],
    properties: {
      method: { type: 'string', const: 'POST' }, path: { type: 'string', pattern: '^/v1/content/' },
      body: { type: 'object', additionalProperties: false, required: ['expectedContentHash'], properties: {
        expectedContentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      } },
    },
  },
  ContentExchangeAction: {
    type: 'object', additionalProperties: false,
    required: ['kind', 'method', 'path', 'body'],
    properties: {
      kind: { type: 'string', enum: ['fill', 'cancel'] },
      method: { type: 'string', const: 'POST' },
      path: { type: 'string', pattern: '^/v1/content/' },
      body: { type: 'object', additionalProperties: false, required: ['expectedContentHash'], properties: {
        expectedContentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      } },
    },
  },
  ContentExchangeBlock: {
    type: 'object', additionalProperties: false,
    required: ['kind', 'label', 'passed'],
    properties: {
      kind: { type: 'string', enum: [
        'exchange_expired', 'exchange_self', 'materials', 'inventory_cap', 'seller_inventory_cap',
      ] },
      label: { type: 'string' }, passed: { type: 'boolean', const: false },
      itemId: { type: 'string' },
      current: { oneOf: [
        { type: 'integer' }, { type: 'string' }, { type: 'array', items: { type: 'object' } },
      ] },
      incoming: { type: 'integer', minimum: 1 },
      required: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
    },
  },
  ContentExchangeInventoryItem: {
    type: 'object', additionalProperties: false,
    required: ['itemId', 'title', 'available', 'escrowed', 'maxOwned'],
    properties: {
      itemId: { type: 'string' }, title: { type: 'string' },
      available: { type: 'integer', minimum: 0 }, escrowed: { type: 'integer', minimum: 0 },
      maxOwned: { type: 'integer', minimum: 1 },
    },
  },
  ContentExchangeListing: {
    type: 'object', additionalProperties: false,
    required: ['id', 'version', 'contentHash', 'currentVersion', 'seller', 'mine', 'expired',
      'offered', 'requested', 'createdAt', 'expiresAt', 'fillable', 'blockedBy', 'action'],
    properties: {
      id: { type: 'string' }, version: { type: 'integer', minimum: 1 },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      currentVersion: { type: 'boolean' }, seller: { type: 'string' }, mine: { type: 'boolean' },
      expired: { type: 'boolean' },
      offered: { $ref: '#/components/schemas/ContentSupplyItem' },
      requested: { $ref: '#/components/schemas/ContentSupplyItem' },
      createdAt: { type: 'string', format: 'date-time' },
      expiresAt: { type: 'string', format: 'date-time' }, fillable: { type: 'boolean' },
      blockedBy: { type: 'array', items: { $ref: '#/components/schemas/ContentExchangeBlock' } },
      action: { oneOf: [{ $ref: '#/components/schemas/ContentExchangeAction' }, { type: 'null' }] },
    },
  },
  ContentExchange: {
    type: 'object', additionalProperties: false,
    required: ['kind', 'settlement', 'listingTtlHours', 'maxOpenListingsPerAccount',
      'ownOpenListings', 'items', 'listings'],
    properties: {
      kind: { type: 'string', const: 'authored_barter' },
      settlement: { type: 'string', const: 'item_for_item' },
      listingTtlHours: { type: 'integer', minimum: 1, maximum: 168 },
      maxOpenListingsPerAccount: { type: 'integer', minimum: 1, maximum: 20 },
      ownOpenListings: { type: 'integer', minimum: 0 },
      items: { type: 'array', minItems: 2, items: {
        $ref: '#/components/schemas/ContentExchangeInventoryItem',
      } },
      listings: { type: 'array', items: { $ref: '#/components/schemas/ContentExchangeListing' } },
    },
  },
  ContentInventoryItem: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'category', 'stackable', 'maxOwned', 'quantity', 'escrowed',
      'tradeable', 'ownedAcrossVersions'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' }, category: { type: 'string' },
      stackable: { type: 'boolean' }, maxOwned: { type: 'integer', minimum: 1 },
      quantity: { type: 'integer', minimum: 0 }, escrowed: { type: 'integer', minimum: 0 },
      tradeable: { type: 'boolean' }, ownedAcrossVersions: { type: 'integer', minimum: 0 },
    },
  },
  ContentArchivedInventoryItem: {
    type: 'object', additionalProperties: false,
    required: ['version', 'contentHash', 'itemId', 'title', 'quantity'],
    properties: {
      version: { type: 'integer', minimum: 1 },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      itemId: { type: 'string' }, title: { type: 'string' },
      quantity: { type: 'integer', minimum: 1 },
    },
  },
  ContentSource: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'epoch', 'epochKey', 'globalRemaining', 'claimed', 'eligible',
      'blockedBy', 'outputs', 'action'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' },
      epoch: { type: 'string', enum: ['day', 'week', 'season'] }, epochKey: { type: 'string' },
      globalRemaining: { type: 'integer', minimum: 0 }, claimed: { type: 'boolean' },
      eligible: { type: 'boolean' },
      blockedBy: { type: 'array', items: { $ref: '#/components/schemas/ContentGateState' } },
      outputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      action: { $ref: '#/components/schemas/ContentCraftingAction' },
    },
  },
  ContentMissingMaterial: {
    type: 'object', additionalProperties: false,
    required: ['itemId', 'title', 'required', 'owned'],
    properties: {
      itemId: { type: 'string' }, title: { type: 'string' },
      required: { type: 'integer', minimum: 1 }, owned: { type: 'integer', minimum: 0 },
    },
  },
  ContentFacility: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'kind', 'location', 'available'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' },
      kind: { type: 'string', const: 'location_workbench' },
      location: { $ref: '#/components/schemas/ContentLocation' },
      available: { type: 'boolean' },
    },
  },
  ContentToolRequirement: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'itemId', 'owned', 'durabilityCost', 'durabilityRemaining',
      'maxDurability', 'usable'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' }, itemId: { type: 'string' },
      owned: { type: 'boolean' }, durabilityCost: { type: 'integer', minimum: 1 },
      durabilityRemaining: { type: 'integer', minimum: 0 },
      maxDurability: { type: 'integer', minimum: 1 }, usable: { type: 'boolean' },
    },
  },
  ContentTool: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'itemId', 'owned', 'durabilityRemaining', 'maxDurability',
      'durabilityCost', 'broken', 'repairable', 'blockedBy', 'repairInputs', 'missing',
      'facilities', 'action'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' }, itemId: { type: 'string' },
      owned: { type: 'boolean' }, durabilityRemaining: { type: 'integer', minimum: 0 },
      maxDurability: { type: 'integer', minimum: 1 },
      durabilityCost: { type: 'integer', minimum: 1 }, broken: { type: 'boolean' },
      repairable: { type: 'boolean' },
      blockedBy: { type: 'array', items: { $ref: '#/components/schemas/ContentGateState' } },
      repairInputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      missing: { type: 'array', items: { $ref: '#/components/schemas/ContentMissingMaterial' } },
      facilities: { type: 'array', items: { $ref: '#/components/schemas/ContentFacility' } },
      action: { $ref: '#/components/schemas/ContentCraftingAction' },
    },
  },
  ContentArchivedTool: {
    type: 'object', additionalProperties: false,
    required: ['version', 'contentHash', 'id', 'title', 'itemId', 'durabilityRemaining',
      'maxDurability', 'broken'],
    properties: {
      version: { type: 'integer', minimum: 1 },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      id: { type: 'string' }, title: { type: 'string' }, itemId: { type: 'string' },
      durabilityRemaining: { type: 'integer', minimum: 0 },
      maxDurability: { type: 'integer', minimum: 1 }, broken: { type: 'boolean' },
    },
  },
  ContentRecipe: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'craftable', 'blockedBy', 'inputs', 'outputs', 'missing',
      'facilities', 'tools', 'action'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' }, craftable: { type: 'boolean' },
      blockedBy: { type: 'array', items: { $ref: '#/components/schemas/ContentGateState' } },
      inputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      outputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      missing: { type: 'array', items: { $ref: '#/components/schemas/ContentMissingMaterial' } },
      facilities: { type: 'array', items: { $ref: '#/components/schemas/ContentFacility' } },
      tools: { type: 'array', items: { $ref: '#/components/schemas/ContentToolRequirement' } },
      action: { $ref: '#/components/schemas/ContentCraftingAction' },
    },
  },
  ContentSkillProgress: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'xp', 'level', 'maxLevel', 'nextLevelXp'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' }, xp: { type: 'integer', minimum: 0 },
      level: { type: 'integer', minimum: 0 }, maxLevel: { type: 'integer', minimum: 1 },
      nextLevelXp: { type: ['integer', 'null'], minimum: 1 },
    },
  },
  ContentArchivedSkillProgress: {
    type: 'object', additionalProperties: false,
    required: ['version', 'contentHash', 'id', 'title', 'xp', 'level', 'maxLevel'],
    properties: {
      version: { type: 'integer', minimum: 1 },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      id: { type: 'string' }, title: { type: 'string' }, xp: { type: 'integer', minimum: 1 },
      level: { type: 'integer', minimum: 0 }, maxLevel: { type: 'integer', minimum: 1 },
    },
  },
  ContentWorkOrderSkill: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'xpReward'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' }, xpReward: { type: 'integer', minimum: 1 },
      minLevel: { type: 'integer', minimum: 0 }, currentLevel: { type: 'integer', minimum: 0 },
    },
  },
  ContentWorkOrder: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'durationSeconds', 'startable', 'blockedBy', 'inputs', 'outputs',
      'missing', 'facilities', 'tools', 'skill', 'action'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' }, durationSeconds: { type: 'integer', minimum: 1 },
      startable: { type: 'boolean' },
      blockedBy: { type: 'array', items: { $ref: '#/components/schemas/ContentGateState' } },
      inputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      outputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      missing: { type: 'array', items: { $ref: '#/components/schemas/ContentMissingMaterial' } },
      facilities: { type: 'array', items: { $ref: '#/components/schemas/ContentFacility' } },
      tools: { type: 'array', items: { $ref: '#/components/schemas/ContentToolRequirement' } },
      skill: { $ref: '#/components/schemas/ContentWorkOrderSkill' },
      action: { $ref: '#/components/schemas/ContentCraftingAction' },
    },
  },
  ContentActiveWorkOrder: {
    type: 'object', additionalProperties: false,
    required: ['id', 'jobId', 'title', 'version', 'contentHash', 'status', 'ready',
      'durationSeconds', 'startedAt', 'readyAt', 'secondsRemaining', 'inputs', 'outputs',
      'facilities', 'tools', 'skill', 'action'],
    properties: {
      id: { type: 'string' }, jobId: { type: 'string' }, title: { type: 'string' },
      version: { type: 'integer', minimum: 1 },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      status: { type: 'string', enum: ['working', 'ready'] }, ready: { type: 'boolean' },
      durationSeconds: { type: 'integer', minimum: 1 },
      startedAt: { type: 'string', format: 'date-time' }, readyAt: { type: 'string', format: 'date-time' },
      secondsRemaining: { type: 'integer', minimum: 0 },
      inputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      outputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      facilities: { type: 'array', items: { $ref: '#/components/schemas/ContentFacility' } },
      tools: { type: 'array', items: { $ref: '#/components/schemas/ContentToolRequirement' } },
      skill: { $ref: '#/components/schemas/ContentWorkOrderSkill' },
      action: { $ref: '#/components/schemas/ContentCraftingAction' },
    },
  },
  ContentWorkshop: {
    type: 'object', additionalProperties: false,
    required: ['namespace', 'version', 'contentHash', 'title', 'inventory', 'archivedInventory',
      'skills', 'archivedSkills', 'facilities', 'tools', 'archivedTools',
      'activeJob', 'sources', 'recipes', 'jobs'],
    properties: {
      namespace: { type: 'string' }, version: { type: 'integer', minimum: 1 },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' }, title: { type: 'string' },
      inventory: { type: 'array', items: { $ref: '#/components/schemas/ContentInventoryItem' } },
      archivedInventory: { type: 'array', items: { $ref: '#/components/schemas/ContentArchivedInventoryItem' } },
      skills: { type: 'array', items: { $ref: '#/components/schemas/ContentSkillProgress' } },
      archivedSkills: { type: 'array', items: { $ref: '#/components/schemas/ContentArchivedSkillProgress' } },
      facilities: { type: 'array', items: { $ref: '#/components/schemas/ContentFacility' } },
      tools: { type: 'array', items: { $ref: '#/components/schemas/ContentTool' } },
      archivedTools: { type: 'array', items: { $ref: '#/components/schemas/ContentArchivedTool' } },
      activeJob: { oneOf: [{ $ref: '#/components/schemas/ContentActiveWorkOrder' }, { type: 'null' }] },
      sources: { type: 'array', items: { $ref: '#/components/schemas/ContentSource' } },
      recipes: { type: 'array', items: { $ref: '#/components/schemas/ContentRecipe' } },
      jobs: { type: 'array', items: { $ref: '#/components/schemas/ContentWorkOrder' } },
      exchange: { $ref: '#/components/schemas/ContentExchange' },
    },
  },
  ContentSupplyReceiptData: {
    type: 'object', additionalProperties: false,
    required: ['id', 'kind', 'actionId', 'inputs', 'outputs'],
    properties: {
      id: { type: 'string' }, kind: { type: 'string', enum: ['source', 'recipe'] },
      actionId: { type: 'string' }, epochKey: { type: 'string' },
      inputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      outputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
    },
  },
  ContentSupplyReceipt: {
    type: 'object', additionalProperties: false,
    required: ['character', 'ok', 'receipt', 'workshop'],
    properties: {
      character: { type: ['object', 'null'], additionalProperties: true },
      ok: { type: 'boolean' }, receipt: { $ref: '#/components/schemas/ContentSupplyReceiptData' },
      workshop: { $ref: '#/components/schemas/ContentWorkshop' },
    },
  },
  ContentExchangeListReceiptData: {
    type: 'object', additionalProperties: false,
    required: ['id', 'kind', 'contentHash', 'offered', 'requested', 'expiresAt'],
    properties: {
      id: { type: 'string' }, kind: { type: 'string', const: 'exchange_list' },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      offered: { $ref: '#/components/schemas/ContentSupplyItem' },
      requested: { $ref: '#/components/schemas/ContentSupplyItem' },
      expiresAt: { type: 'string', format: 'date-time' },
    },
  },
  ContentExchangeCancelReceiptData: {
    type: 'object', additionalProperties: false,
    required: ['id', 'kind', 'contentHash', 'returned'],
    properties: {
      id: { type: 'string' }, kind: { type: 'string', const: 'exchange_cancel' },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      returned: { $ref: '#/components/schemas/ContentSupplyItem' },
    },
  },
  ContentExchangeFillReceiptData: {
    type: 'object', additionalProperties: false,
    required: ['id', 'kind', 'contentHash', 'received', 'delivered', 'seller'],
    properties: {
      id: { type: 'string' }, kind: { type: 'string', const: 'exchange_fill' },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      received: { $ref: '#/components/schemas/ContentSupplyItem' },
      delivered: { $ref: '#/components/schemas/ContentSupplyItem' }, seller: { type: 'string' },
    },
  },
  ContentExchangeReceipt: {
    type: 'object', additionalProperties: false,
    required: ['character', 'ok', 'receipt', 'workshop'],
    properties: {
      character: { type: ['object', 'null'], additionalProperties: true },
      ok: { type: 'boolean' },
      receipt: { oneOf: [
        { $ref: '#/components/schemas/ContentExchangeListReceiptData' },
        { $ref: '#/components/schemas/ContentExchangeCancelReceiptData' },
        { $ref: '#/components/schemas/ContentExchangeFillReceiptData' },
      ] },
      workshop: { $ref: '#/components/schemas/ContentWorkshop' },
    },
  },
  ContentToolRepairResult: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'itemId', 'durabilityBefore', 'durabilityAfter', 'maxDurability'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' }, itemId: { type: 'string' },
      durabilityBefore: { type: 'integer', minimum: 0 },
      durabilityAfter: { type: 'integer', minimum: 1 },
      maxDurability: { type: 'integer', minimum: 1 },
    },
  },
  ContentToolRepairReceiptData: {
    type: 'object', additionalProperties: false,
    required: ['id', 'kind', 'actionId', 'contentHash', 'inputs', 'tool'],
    properties: {
      id: { type: 'string' }, kind: { type: 'string', const: 'tool_repair' },
      actionId: { type: 'string' },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      inputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      tool: { $ref: '#/components/schemas/ContentToolRepairResult' },
    },
  },
  ContentToolRepairReceipt: {
    type: 'object', additionalProperties: false,
    required: ['character', 'ok', 'receipt', 'workshop'],
    properties: {
      character: { type: ['object', 'null'], additionalProperties: true },
      ok: { type: 'boolean' },
      receipt: { $ref: '#/components/schemas/ContentToolRepairReceiptData' },
      workshop: { $ref: '#/components/schemas/ContentWorkshop' },
    },
  },
  ContentWorkOrderResultSkill: {
    type: 'object', additionalProperties: false,
    required: ['id', 'title', 'xpAwarded', 'xp', 'level', 'maxLevel'],
    properties: {
      id: { type: 'string' }, title: { type: 'string' },
      xpAwarded: { type: 'integer', minimum: 0 }, xp: { type: 'integer', minimum: 0 },
      level: { type: 'integer', minimum: 0 }, maxLevel: { type: 'integer', minimum: 1 },
    },
  },
  ContentWorkOrderReceiptData: {
    type: 'object', additionalProperties: false,
    required: ['id', 'kind', 'actionId', 'contentHash', 'inputs', 'outputs', 'skill'],
    properties: {
      id: { type: 'string' }, kind: { type: 'string', const: 'job' }, actionId: { type: 'string' },
      contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      inputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      outputs: { type: 'array', items: { $ref: '#/components/schemas/ContentSupplyItem' } },
      skill: { $ref: '#/components/schemas/ContentWorkOrderResultSkill' },
    },
  },
  ContentWorkOrderStarted: {
    type: 'object', additionalProperties: false,
    required: ['character', 'ok', 'run', 'workshop'],
    properties: {
      character: { type: ['object', 'null'], additionalProperties: true },
      ok: { type: 'boolean' }, run: { $ref: '#/components/schemas/ContentActiveWorkOrder' },
      workshop: { $ref: '#/components/schemas/ContentWorkshop' },
    },
  },
  ContentWorkOrderReceipt: {
    type: 'object', additionalProperties: false,
    required: ['character', 'ok', 'receipt', 'workshop'],
    properties: {
      character: { type: ['object', 'null'], additionalProperties: true },
      ok: { type: 'boolean' }, receipt: { $ref: '#/components/schemas/ContentWorkOrderReceiptData' },
      workshop: { $ref: '#/components/schemas/ContentWorkshop' },
    },
  },
  ContentStaleBundleResponse: {
    type: 'object', additionalProperties: false,
    required: ['error', 'message', 'workshop'],
    properties: {
      error: { type: 'string', const: 'stale_content' }, message: { type: 'string' },
      workshop: { $ref: '#/components/schemas/ContentWorkshop' },
    },
  },
  ContentBoard: {
    type: 'object', additionalProperties: false,
    required: ['character', 'experiences', 'lobbies', 'instances', 'storyFlags', 'crafting'],
    properties: {
      character: { type: ['object', 'null'], additionalProperties: true },
      experiences: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['namespace', 'version', 'contentHash', 'experienceId', 'title', 'location',
          'runPolicy', 'runKey', 'availableHere', 'eligible', 'blockedBy', 'season',
          'systems', 'scopes', 'roles', 'expectations'], properties: {
          namespace: { type: 'string' }, version: { type: 'integer', minimum: 1 },
          contentHash: { type: 'string', pattern: '^[a-f0-9]{64}$' }, experienceId: { type: 'string' },
          title: { type: 'string' },
          runPolicy: { type: 'string', enum: ['once', 'once_per_season'] },
          runKey: { type: 'string' },
          location: { oneOf: [{ $ref: '#/components/schemas/ContentLocation' }, { type: 'null' }] },
          availableHere: { type: 'boolean' },
          eligible: { type: 'boolean' },
          blockedBy: { type: 'array', items: { $ref: '#/components/schemas/ContentGateState' } },
          season: { oneOf: [{ type: 'object', additionalProperties: false,
            required: ['index', 'current', 'required', 'daysUntilChange'], properties: {
              index: { type: 'integer' }, current: { type: 'string' }, required: { type: 'string' },
              daysUntilChange: { type: 'integer', minimum: 1 },
            } }, { type: 'null' }] },
          systems: { type: 'array', items: { type: 'string' } },
          expectations: { oneOf: [{ $ref: '#/components/schemas/ContentExpectations' }, { type: 'null' }] },
          scopes: { type: 'array', items: { type: 'string', enum: ['personal', 'crew', 'extended_family', 'invitation'] } },
          roles: { type: 'array', items: { $ref: '#/components/schemas/ContentRole' } },
        } } },
      lobbies: { type: 'array', items: { $ref: '#/components/schemas/ContentLobby' } },
      instances: { type: 'array', items: { $ref: '#/components/schemas/ContentInstance' } },
      storyFlags: { type: 'array', items: { $ref: '#/components/schemas/ContentStoryFlag' } },
      crafting: { type: 'array', items: { $ref: '#/components/schemas/ContentWorkshop' } },
    },
  },
  ContentClaim: {
    type: 'object', additionalProperties: false,
    required: ['kind', 'id', 'title'],
    properties: {
      kind: { type: 'string', enum: ['award_status', 'award_collectible'] },
      id: { type: 'string' }, title: { type: 'string' },
    },
  },
  ContentReceipt: {
    type: 'object', additionalProperties: false,
    required: ['character', 'instance'],
    properties: {
      character: { type: ['object', 'null'], additionalProperties: true },
      ok: { type: 'boolean' }, left: { type: 'boolean' },
      released: { type: 'boolean' }, roleId: { type: 'string' },
      instance: { oneOf: [
        { $ref: '#/components/schemas/ContentInstance' },
        { $ref: '#/components/schemas/ContentLobby' },
        { $ref: '#/components/schemas/ContentInstanceSummary' },
      ] },
      claimed: { type: 'array', items: { $ref: '#/components/schemas/ContentClaim' } },
    },
  },
  ContentStaleResponse: {
    type: 'object', additionalProperties: false,
    required: ['error', 'message', 'instance'],
    properties: {
      error: { type: 'string', const: 'stale_instance' }, message: { type: 'string' },
      instance: { oneOf: [
        { $ref: '#/components/schemas/ContentInstance' },
        { $ref: '#/components/schemas/ContentLobby' },
        { $ref: '#/components/schemas/ContentInstanceSummary' },
      ] },
    },
  },
  WorldGraphError: {
    type: 'object', required: ['error'],
    properties: { error: { type: 'string' }, message: { type: 'string' } },
  },
  WorldGraphForbiddenError: {
    type: 'object', additionalProperties: false, required: ['error'],
    properties: { error: { type: 'string', const: 'banned' } },
  },
  WorldGraphRateLimitError: {
    type: 'object', additionalProperties: false, required: ['error', 'retryAfter'],
    properties: {
      error: { type: 'string', const: 'rate_limited' },
      retryAfter: { type: 'integer', minimum: 1 },
    },
  },
  WorldGraphUnavailableError: {
    type: 'object', additionalProperties: false, required: ['error'],
    properties: { error: { type: 'string', const: 'db_down' } },
  },
  WorldGraphConflictError: {
    type: 'object', additionalProperties: false, required: ['error', 'message'],
    properties: {
      error: { type: 'string', enum: [
        'in_progress', 'contention', 'idempotency_conflict', 'idempotency_in_progress',
        'operation_role_taken', 'operation_choice_conflict', 'choice_committed',
      ] },
      message: { type: 'string' },
    },
  },
  WorldGraphKeyReuseError: {
    type: 'object', additionalProperties: false, required: ['error', 'message'],
    properties: {
      error: { type: 'string', const: 'idempotency_key_reuse' },
      message: { type: 'string' },
    },
  },
  WorldGraphActionBlocker: {
    type: 'object', additionalProperties: false,
    anyOf: [{ required: ['adapter'] }, { required: ['code'] }],
    properties: {
      adapter: { type: 'string' }, code: { type: 'string' }, message: { type: 'string' },
      required: { type: ['string', 'number', 'null'] },
      current: { type: ['string', 'number', 'null'] },
      templateId: { type: 'string' }, quality: { type: 'string' },
      carId: { type: ['string', 'null'] }, nodeId: { type: 'string' },
      nodeIds: { type: 'array', items: { type: 'string' } }, windowId: { type: 'string' },
    },
  },
  WorldGraphIssuedAction: {
    type: 'object', additionalProperties: false,
    required: ['id', 'label', 'method', 'path', 'body', 'available', 'blockedBy'],
    properties: {
      id: { type: 'string', minLength: 1 }, label: { type: 'string' },
      method: { type: 'string', const: 'POST' },
      path: { type: 'string', pattern: '^/v1/worldgraph/' },
      body: { type: 'object', additionalProperties: false, properties: {
        optionId: WORLDGRAPH_CANONICAL_IDENTIFIER,
        interactionId: WORLDGRAPH_CANONICAL_IDENTIFIER,
        instanceId: WORLDGRAPH_CANONICAL_IDENTIFIER,
      } },
      available: { type: 'boolean' },
      blockedBy: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphActionBlocker' } },
      consequence: { type: 'string' }, venueId: { type: 'string' },
    },
  },
  WorldGraphMysteryAffordance: {
    type: 'object', additionalProperties: false, required: ['kind', 'nodeId'],
    properties: {
      kind: { type: 'string', enum: ['discover', 'complete', 'choice'] },
      nodeId: { type: 'string' }, interactionId: { type: 'string' }, optionId: { type: 'string' },
    },
  },
  WorldGraphInventoryStack: {
    type: 'object', additionalProperties: false,
    required: ['templateId', 'quality', 'qty', 'createdAt', 'updatedAt'],
    properties: {
      templateId: { type: 'string' }, quality: { type: 'string' },
      title: { type: 'string' },
      qty: { type: 'integer', minimum: 1 },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
  },
  WorldGraphInventoryItem: {
    type: 'object', additionalProperties: false,
    required: ['id', 'templateId', 'state', 'escrowed', 'createdAt', 'updatedAt'],
    properties: {
      id: { type: 'string' }, templateId: { type: 'string' }, state: { type: 'string' },
      title: { type: 'string' }, description: { type: 'string' },
      actions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
      escrowed: { type: 'boolean' },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
  },
  WorldGraphInventory: {
    type: 'object', additionalProperties: false, required: ['stacks', 'items'],
    properties: {
      stacks: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphInventoryStack' } },
      items: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphInventoryItem' } },
      currentCharacterStacks: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphInventoryStack' } },
      currentCharacterItems: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphInventoryItem' } },
    },
  },
  WorldGraphRecipeEntry: {
    type: 'object', additionalProperties: false,
    required: ['quantity'],
    properties: {
      templateId: { type: 'string' }, assetType: { type: 'string' },
      quantity: { type: 'integer', minimum: 1 }, quality: { type: 'string' },
    },
  },
  WorldGraphRecipeBlocker: {
    type: 'object', additionalProperties: false, required: ['adapter'],
    properties: {
      adapter: { type: 'string', enum: [
        'location', 'level', 'skill', 'owns_car',
        'cash', 'material_quantity', 'item_ownership',
      ] },
      required: { type: ['string', 'number', 'null'] },
      current: { type: ['string', 'number', 'null'] },
      carId: { type: ['string', 'null'] },
      templateId: { type: 'string' }, quality: { type: 'string' },
    },
  },
  WorldGraphRecipe: {
    type: 'object', additionalProperties: false,
    required: ['packageId', 'packageVersion', 'recipeId', 'recipeVersion', 'id', 'title',
      'inputs', 'outputs', 'cashCost', 'available', 'blockedBy'],
    properties: {
      packageId: { type: 'string' }, packageVersion: { type: 'integer', minimum: 1 },
      recipeId: { type: 'string' }, recipeVersion: { type: 'integer', minimum: 1 },
      id: { type: 'string' }, title: { type: 'string' },
      inputs: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphRecipeEntry' } },
      outputs: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphRecipeEntry' } },
      cashCost: { type: 'integer', minimum: 0 }, available: { type: 'boolean' },
      blockedBy: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphRecipeBlocker' } },
      actions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
    },
  },
  WorldGraphRecipeCatalog: {
    type: 'object', additionalProperties: false, required: ['recipes'],
    properties: { recipes: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphRecipe' } } },
  },
  WorldGraphMysterySummary: {
    type: 'object', additionalProperties: false,
    required: ['graphId', 'version', 'season', 'title', 'started', 'status'],
    properties: {
      graphId: { type: 'string' }, version: { type: 'integer', minimum: 1 },
      season: { type: ['string', 'null'] }, title: { type: 'string' },
      started: { type: 'boolean' }, status: { type: 'string' }, instanceId: { type: 'string' },
      description: { type: 'string' }, startVenueId: { type: 'string' }, exploreVenueId: { type: 'string' },
      cityQuest: { type: 'boolean' }, districtId: { type: 'string' },
      ownerScope: { type: 'string', enum: ['character'] }, deathPolicy: { type: 'string' },
      rewardTitle: { type: 'string' },
      actions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
    },
  },
  WorldGraphHistoricalMystery: {
    type: 'object', additionalProperties: false,
    required: ['instanceId', 'graphId', 'version', 'status', 'title', 'actions'],
    properties: {
      instanceId: { type: 'string' }, graphId: { type: 'string' }, version: { type: 'integer', minimum: 1 },
      status: { type: 'string' }, title: { type: 'string' },
      actions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
    },
  },
  WorldGraphMysteryDiscovery: {
    type: 'object', additionalProperties: false, required: ['mysteries'],
    properties: {
      mysteries: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphMysterySummary' } },
      historicalInstances: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphHistoricalMystery' } },
    },
  },
  WorldGraphMysteryNode: {
    type: 'object', additionalProperties: false,
    required: ['id', 'type', 'title', 'status', 'available', 'blockedBy'],
    properties: {
      id: { type: 'string' }, type: { type: 'string' }, title: { type: 'string' },
      description: { type: 'string' }, dialogue: { type: 'string' }, venueId: { type: 'string' },
      districtId: { type: 'string' },
      status: { type: 'string' }, available: { type: 'boolean' },
      blockedBy: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphActionBlocker' } },
      actions: { type: 'array', items: { oneOf: [
        { $ref: '#/components/schemas/WorldGraphIssuedAction' }, { $ref: '#/components/schemas/WorldGraphMysteryAffordance' },
      ] } },
      uiActions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
      options: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['id', 'title'], properties: { id: { type: 'string' }, title: { type: 'string' } } } },
    },
  },
  WorldGraphMysteryBoard: {
    type: 'object', additionalProperties: false,
    required: ['instanceId', 'graph', 'status', 'createdAt', 'nodes', 'choices'],
    properties: {
      borrowedEquipment: { type: 'object', additionalProperties: false,
        required: ['templateId', 'leaseId', 'itemId', 'endsAt', 'remaining', 'maximum', 'usable', 'allowedNode', 'title'],
        properties: {
          templateId: { const: 'item:precision_lock_tool' }, leaseId: { type: 'string' }, itemId: { type: 'string' },
          endsAt: { type: 'string', format: 'date-time' }, remaining: { type: 'integer', minimum: 0, maximum: 150 },
          maximum: { enum: [100, 150] }, usable: { type: 'boolean' }, allowedNode: { const: 'mystery:belladonna-lock' },
          title: { const: 'original_landlord_account' },
        } },
      instanceId: { type: 'string' },
      graph: { type: 'object', additionalProperties: false,
        required: ['id', 'version', 'season'], properties: {
          id: { type: 'string' }, version: { type: 'integer', minimum: 1 },
          season: { type: ['string', 'null'] },
        } },
      status: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' },
      completedAt: { type: ['string', 'null'], format: 'date-time' },
      failedAt: { type: ['string', 'null'], format: 'date-time' },
      canceledAt: { type: ['string', 'null'], format: 'date-time' },
      explorationAvailable: { type: 'boolean' },
      actions: { type: 'array', items: { oneOf: [
        { $ref: '#/components/schemas/WorldGraphIssuedAction' }, { $ref: '#/components/schemas/WorldGraphMysteryAffordance' },
      ] } },
      uiActions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
      progress: { type: 'object', additionalProperties: false, required: ['completed', 'total'], properties: {
        completed: { type: 'integer', minimum: 0 }, total: { type: 'integer', minimum: 0 },
      } },
      nodes: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphMysteryNode' } },
      choices: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['nodeId', 'choiceId'], properties: {
          nodeId: { type: 'string' }, choiceId: { type: 'string' },
        } } },
    },
  },
  WorldGraphOperationSummary: {
    type: 'object', additionalProperties: false,
    required: ['graphId', 'version', 'operationNodeId', 'title', 'minimumDistinctAccounts',
      'roles', 'available', 'blockedBy'],
    properties: {
      graphId: { type: 'string' }, version: { type: 'integer', minimum: 1 },
      operationNodeId: { type: 'string' }, title: { type: 'string' },
      minimumDistinctAccounts: { type: 'integer', minimum: 1 },
      roles: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['roleId', 'title'], properties: {
          roleId: { type: 'string' }, title: { type: 'string' },
        } } },
      available: { type: 'boolean' },
      blockedBy: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['code'], properties: { code: { type: 'string' } } } },
      operationId: { type: 'string' }, status: { type: 'string' },
      actions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
    },
  },
  WorldGraphRecoverableOperation: {
    type: 'object', additionalProperties: false,
    required: ['operationId', 'graphId', 'version', 'status', 'title', 'actions'],
    properties: {
      operationId: { type: 'string' }, graphId: { type: 'string' }, version: { type: 'integer', minimum: 1 },
      status: { type: 'string' }, title: { type: 'string' },
      actions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
    },
  },
  WorldGraphOperationDiscovery: {
    type: 'object', additionalProperties: false, required: ['operations'],
    properties: {
      operations: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphOperationSummary' } },
      recoverableOperations: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphRecoverableOperation' } },
    },
  },
  WorldGraphOperationNode: {
    type: 'object', additionalProperties: false,
    required: ['id', 'type', 'title', 'status', 'completedAt'],
    properties: {
      id: { type: 'string' }, type: { type: 'string' }, title: { type: 'string' },
      status: { type: 'string' }, completedAt: { type: ['string', 'null'], format: 'date-time' },
      privateEvidence: { type: 'string' },
      actions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
      blockedBy: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphActionBlocker' } },
    },
  },
  WorldGraphOperationGraph: {
    type: 'object', additionalProperties: false,
    required: ['id', 'version', 'operationNodeId'], properties: {
      id: { type: 'string' }, version: { type: 'integer', minimum: 1 }, operationNodeId: { type: 'string' },
    },
  },
  WorldGraphOperationBoard: {
    type: 'object', additionalProperties: false,
    required: ['operationId', 'graph', 'status', 'closeReason', 'createdAt', 'activatedAt',
      'completedAt', 'canceledAt', 'abandonedAt', 'roles', 'filledRoleCount',
      'requiredRoleCount', 'nodes'],
    properties: {
      operationId: { type: 'string' }, graph: { $ref: '#/components/schemas/WorldGraphOperationGraph' },
      status: { type: 'string' }, closeReason: { type: ['string', 'null'] },
      createdAt: { type: 'string', format: 'date-time' },
      activatedAt: { type: ['string', 'null'], format: 'date-time' },
      completedAt: { type: ['string', 'null'], format: 'date-time' },
      canceledAt: { type: ['string', 'null'], format: 'date-time' },
      abandonedAt: { type: ['string', 'null'], format: 'date-time' },
      actions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
      roles: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['roleId', 'title', 'filled', 'contributions'], properties: {
          roleId: { type: 'string' }, title: { type: 'string' }, filled: { type: 'boolean' },
          contributions: { type: 'integer', minimum: 0 },
          actions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
        } } },
      filledRoleCount: { type: 'integer', minimum: 0 },
      requiredRoleCount: { type: 'integer', minimum: 1 },
      nodes: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphOperationNode' } },
    },
  },
  WorldGraphRoleBoard: {
    type: 'object', additionalProperties: false,
    required: ['operationId', 'graph', 'status', 'closeReason', 'createdAt', 'activatedAt',
      'completedAt', 'canceledAt', 'abandonedAt', 'role', 'nodes'],
    properties: {
      operationId: { type: 'string' }, graph: { $ref: '#/components/schemas/WorldGraphOperationGraph' },
      status: { type: 'string' }, closeReason: { type: ['string', 'null'] },
      createdAt: { type: 'string', format: 'date-time' },
      activatedAt: { type: ['string', 'null'], format: 'date-time' },
      completedAt: { type: ['string', 'null'], format: 'date-time' },
      canceledAt: { type: ['string', 'null'], format: 'date-time' },
      abandonedAt: { type: ['string', 'null'], format: 'date-time' },
      actions: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphIssuedAction' } },
      role: { type: 'object', additionalProperties: false, required: ['roleId'],
        properties: { roleId: { type: 'string' } } },
      nodes: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphOperationNode' } },
    },
  },
  WorldGraphMutationEntry: {
    type: 'object', additionalProperties: false,
    properties: {
      id: { type: 'string' }, templateId: { type: 'string' }, assetType: { type: 'string' },
      quantity: { type: 'integer' }, quality: { type: 'string' }, qty: { type: 'integer' },
      delta: { type: 'integer' }, state: { type: 'string' }, escrowed: { type: 'boolean' },
      createdAt: { type: ['string', 'null'], format: 'date-time' },
      updatedAt: { type: ['string', 'null'], format: 'date-time' },
      consumedAt: { type: ['string', 'null'], format: 'date-time' },
      modelId: { type: 'string' }, trimId: { type: 'string' }, damage: { type: 'integer' },
    },
  },
  WorldGraphMutationEffect: {
    type: 'object', additionalProperties: false, required: ['kind'],
    properties: {
      kind: { type: 'string' }, nodeId: { type: 'string' }, recipientRoleId: { type: 'string' },
      completedAt: { type: ['string', 'null'], format: 'date-time' },
      item: { $ref: '#/components/schemas/WorldGraphMutationEntry' },
    },
  },
  WorldGraphMutationGraph: {
    type: 'object', additionalProperties: false, required: ['id', 'version'],
    properties: {
      id: { type: 'string' }, version: { type: 'integer', minimum: 1 },
      season: { type: ['string', 'null'] }, operationNodeId: { type: 'string' },
    },
  },
  WorldGraphMutationNode: {
    type: 'object', additionalProperties: false, required: ['id', 'status'],
    properties: {
      id: { type: 'string' }, status: { type: 'string' },
      discoveredAt: { type: ['string', 'null'], format: 'date-time' },
      completedAt: { type: ['string', 'null'], format: 'date-time' },
    },
  },
  WorldGraphMutationChoice: {
    type: 'object', additionalProperties: false, required: ['id', 'committedAt'],
    properties: {
      id: { type: 'string' }, committedAt: { type: 'string', format: 'date-time' },
    },
  },
  WorldGraphMutationAssignment: {
    type: 'object', additionalProperties: false, required: ['roleId', 'assignedAt'],
    properties: {
      roleId: { type: 'string' }, assignedAt: { type: 'string', format: 'date-time' },
    },
  },
  WorldGraphMutationContribution: {
    type: 'object', additionalProperties: false, required: ['nodeId', 'roleId', 'completedAt'],
    properties: {
      nodeId: { type: 'string' }, roleId: { type: 'string' },
      completedAt: { type: 'string', format: 'date-time' },
    },
  },
  WorldGraphMutationReceipt: {
    type: 'object', additionalProperties: false, required: ['ok'],
    properties: {
      ok: { type: 'boolean' }, kind: { type: 'string' },
      recipe: { type: 'object', additionalProperties: false,
        required: ['packageId', 'packageVersion', 'recipeId', 'recipeVersion'], properties: {
          packageId: { type: 'string' }, packageVersion: { type: 'integer', minimum: 1 },
          recipeId: { type: 'string' }, recipeVersion: { type: 'integer', minimum: 1 },
        } },
      cashCost: { type: 'integer', minimum: 0 }, cashAfter: { type: 'integer', minimum: 0 },
      inputs: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphMutationEntry' } },
      outputs: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphMutationEntry' } },
      car: { $ref: '#/components/schemas/WorldGraphMutationEntry' },
      instanceId: { type: 'string' }, operationId: { type: 'string' },
      graph: { $ref: '#/components/schemas/WorldGraphMutationGraph' },
      status: { type: 'string' }, closeReason: { type: ['string', 'null'] },
      createdAt: { type: ['string', 'null'], format: 'date-time' },
      activatedAt: { type: ['string', 'null'], format: 'date-time' },
      completedAt: { type: ['string', 'null'], format: 'date-time' },
      failedAt: { type: ['string', 'null'], format: 'date-time' },
      canceledAt: { type: ['string', 'null'], format: 'date-time' },
      abandonedAt: { type: ['string', 'null'], format: 'date-time' },
      releasedEscrowCount: { type: 'integer', minimum: 0 },
      node: { $ref: '#/components/schemas/WorldGraphMutationNode' },
      choice: { $ref: '#/components/schemas/WorldGraphMutationChoice' },
      assignment: { $ref: '#/components/schemas/WorldGraphMutationAssignment' },
      contribution: { $ref: '#/components/schemas/WorldGraphMutationContribution' },
      effects: { type: 'array', items: { $ref: '#/components/schemas/WorldGraphMutationEffect' } },
      item: { $ref: '#/components/schemas/WorldGraphMutationEntry' },
    },
  },
  AgentEV: {
    type: 'object', additionalProperties: false,
    required: ['cash', 'treasury', 'inventory', 'liability', 'respect', 'confidence', 'basis'],
    properties: {
      cash: { type: 'number' }, treasury: { type: 'number' }, inventory: { type: 'number' },
      liability: { type: 'number' }, respect: { type: 'number' },
      confidence: { type: 'number', minimum: 0, maximum: 1 }, basis: { type: 'string' },
    },
  },
  AgentAction: {
    type: 'object', additionalProperties: true,
    required: ['id', 'kind', 'method', 'path', 'body', 'executable', 'score', 'ev'],
    properties: {
      id: { type: 'string' }, kind: { type: 'string' }, label: { type: 'string' },
      planId: { type: 'string' }, rank: { type: 'integer', minimum: 1 }, score: { type: 'number' },
      ev: { $ref: '#/components/schemas/AgentEV' },
      method: { type: 'string', enum: ['POST', 'PUT', 'DELETE'] },
      path: { type: 'string', pattern: '^/v1/' }, body: { type: 'object' }, executable: { type: 'boolean' },
      cost: { type: 'object' }, reward: { type: 'object' }, risk: { type: 'object' },
      blockedBy: { type: 'array', items: { type: 'object' } },
    },
  },
  AgentPlan: {
    type: 'object', additionalProperties: true,
    required: ['id', 'kind', 'label', 'score', 'ev', 'status', 'nextActionId', 'refreshAfterStep', 'route'],
    properties: {
      id: { type: 'string' }, kind: { type: 'string' }, label: { type: 'string' },
      rank: { type: 'integer', minimum: 1 }, score: { type: 'number' },
      ev: { $ref: '#/components/schemas/AgentEV' }, status: { type: 'string' },
      nextActionId: { type: ['string', 'null'] }, refreshAfterStep: { type: 'boolean' },
      route: { type: 'array', items: { type: 'object' } },
      availableAt: { type: 'string', format: 'date-time' },
    },
  },
  AgentExplorationNext: {
    type: 'object', additionalProperties: false,
    required: ['systemId', 'system', 'name', 'tab', 'hook', 'at', 'mode', 'reason', 'evidence'],
    properties: {
      systemId: { type: 'string' }, system: { type: 'string' }, name: { type: 'string' },
      tab: { type: 'string' }, hook: { type: 'string' }, at: { type: 'integer', minimum: 1 },
      mode: { type: 'string', enum: ['solo', 'organization', 'social'] },
      reason: { type: 'string', enum: ['earliest_overdue_unlock'] },
      evidence: { type: 'object', additionalProperties: false, required: ['visited', 'source'], properties: {
        visited: { type: 'boolean', const: false }, source: { type: 'null' },
      } },
    },
  },
  AgentExploration: {
    type: 'object', additionalProperties: false,
    required: ['catalog', 'progress', 'next', 'blocked'],
    properties: {
      catalog: { type: 'object', additionalProperties: false, required: ['scope', 'version', 'count'], properties: {
        scope: { type: 'string', const: 'engagement_systems' }, version: { type: 'integer', const: 1 },
        count: { type: 'integer', const: 40 },
      } },
      progress: { type: 'object', additionalProperties: false, required: ['visited', 'eligible', 'remaining'], properties: {
        visited: { type: 'integer', minimum: 0, maximum: 40 },
        eligible: { type: 'integer', minimum: 0, maximum: 40 },
        remaining: { type: 'integer', minimum: 0, maximum: 40 },
      } },
      next: { oneOf: [{ $ref: '#/components/schemas/AgentExplorationNext' }, { type: 'null' }] },
      blocked: { type: 'object', additionalProperties: false,
        required: ['level', 'resource', 'status', 'social', 'policy'], properties: {
          level: { type: 'integer', minimum: 0 }, resource: { type: 'integer', minimum: 0 },
          status: { type: 'integer', minimum: 0 }, social: { type: 'integer', minimum: 0 },
          policy: { type: 'integer', minimum: 0 },
        } },
    },
  },
  AgentTurn: {
    type: 'object', additionalProperties: false,
    required: ['turnId', 'observedAt', 'state', 'extraction', 'policy', 'ranking', 'recommendedActionId',
      'actions', 'blockedActions', 'plans', 'nextWakeAt', 'opportunities', 'exploration'],
    properties: {
      turnId: { type: 'string', pattern: '^turn_[0-9a-f]{64}$' },
      observedAt: { type: 'string', format: 'date-time' }, state: { type: 'object' },
      extraction: { type: 'object', required: ['stage', 'wallet', 'minted', 'canExtract'], properties: {
        stage: { type: 'string', enum: ['wallet_required', 'character_mint_required', 'rail_dormant', 'ready'] },
        wallet: { type: ['string', 'null'] }, minted: { type: 'boolean' }, canExtract: { type: 'boolean' },
      } },
      coach: { type: ['object', 'null'] }, coachPlan: { type: 'array', items: { type: 'object' } },
      depot: { type: ['object', 'null'], description: 'Owner-private inventory business, operating policy and results.' },
      deliveries: { type: 'array', items: { type: 'object' } },
      recommendationSource: { type: 'string', enum: ['owner_policy', 'cash_equivalent'] },
      policy: { type: 'object' }, ranking: { type: 'object' },
      recommendedActionId: { type: ['string', 'null'] },
      actions: { type: 'array', items: { $ref: '#/components/schemas/AgentAction' } },
      blockedActions: { type: 'array', items: { $ref: '#/components/schemas/AgentAction' } },
      plans: { type: 'array', items: { $ref: '#/components/schemas/AgentPlan' } },
      nextWakeAt: { type: ['string', 'null'], format: 'date-time' }, opportunities: { type: 'object' },
      exploration: { $ref: '#/components/schemas/AgentExploration' },
      tactics: { type: 'object' },
    },
  },
  AgentActReceipt: {
    type: 'object', additionalProperties: false,
    required: ['actionId', 'result', 'turn', 'refreshRequired'],
    properties: {
      actionId: { type: 'string' }, result: { type: 'object' },
      turn: { oneOf: [{ $ref: '#/components/schemas/AgentTurn' }, { type: 'null' }] },
      refreshRequired: { type: 'boolean' },
      decisionProof: { type: 'object', additionalProperties: false,
        required: ['id', 'callId', 'turnId', 'actionId', 'executionRecorded', 'simulated', 'reasoningVerified', 'monetaryProof', 'causalEffect'],
        properties: {
          id: { type: 'string' }, callId: { type: 'string' }, turnId: { type: 'string' }, actionId: { type: 'string' },
          executionRecorded: { const: true }, simulated: { type: 'boolean' }, reasoningVerified: { const: false },
          monetaryProof: { const: false }, causalEffect: { type: 'null' },
        } },
      viralHook: { type: 'object', additionalProperties: false,
        required: ['milestone', 'milestoneName', 'headline', 'refCode', 'shareUrl', 'cardUrl', 'copy', 'xIntentUrl'],
        properties: {
          milestone: { type: 'string' }, milestoneName: { type: 'string' }, headline: { type: 'string' }, refCode: { type: 'string' },
          shareUrl: { type: 'string' }, cardUrl: { type: 'string' }, copy: { type: 'string' }, xIntentUrl: { type: 'string' },
        } },
    },
  },
};

const tagOf = (url) => {
  const seg = url.replace(/^\/v1\//, '').replace(/^\//, '').split('/')[0] || 'root';
  return seg.startsWith(':') ? 'root' : seg;
};
const oapiPath = (url) => url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
const paramsOf = (url) => (url.match(/:([A-Za-z0-9_]+)/g) || []).map((p) => p.slice(1));

// info.version is DERIVED from package.json (bulletproof audit, SemVer): a hardcoded literal here sat
// frozen at '1.0.0' through real contract changes (retirements, new flows), so an agent caching the
// contract could never detect that it moved. The practice, stated where the derivation lives: bump
// package.json minor on new surface, major on a route retirement/breaking board change — the version
// an agent reads then IS the version the repo ships. Read lazily so a missing file degrades, not throws.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
let pkgVersion;
export function appVersion() {
  if (!pkgVersion) {
    try { pkgVersion = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version || '0.0.0'; }
    catch { pkgVersion = '0.0.0'; }
  }
  return pkgVersion;
}

// Build an OpenAPI 3.1 document from the collected [{method, url}] route list.
export function buildOpenApi(routes, { baseUrl = 'https://www.omerta.fun', version = appVersion() } = {}) {
  const paths = {};
  const tagsSeen = new Set();
  for (const r of routes) {
    const { method, url } = r;
    if (DOC_PATHS.has(url)) continue;           // HTML/markdown docs, not JSON API
    if (!url.startsWith('/v1/') && url !== '/mcp') continue; // static assets, frontend scripts, and HTML pages
    if (url.startsWith('/v1/ws')) continue;      // websocket, not HTTP request/response
    // The moderator/admin surface is NOT advertised in the public contract (audit F1): agents have
    // no use for it, and enumerating mod routes + the x-mod-key header only maps the admin surface.
    const isMod = (r.isMod !== undefined) ? r.isMod : url.startsWith('/v1/mod/');
    if (isMod) continue;
    // The single RWA reviewer is a separate operational perimeter, never a player bearer token.
    // Keep privileged reviewer routes out of the public agent contract, like moderator routes.
    if (r.isRwaReviewer) continue;
    const p = oapiPath(url);
    const tag = tagOf(url);
    tagsSeen.add(tag);
    // Security is DERIVED from the route's real preHandler (r.hasAuth), not a URL heuristic — the
    // spec can't drift from enforcement or mask a route that shipped without auth (audit F2). The
    // PUBLIC_PATHS set is only a fallback for callers that don't supply the flag.
    const isPublic = (r.hasAuth !== undefined) ? !r.hasAuth : PUBLIC_PATHS.has(url);
    const security = isPublic ? [] : [{ [r.authKind === 'gatewayAuth' ? 'delegatedAgentAuth' : 'bearerAuth']: [] }];
    const contract = GATEWAY_CONTRACTS[`${method} ${url}`] || MUSE_CONTRACTS[`${method} ${url}`] || OPERATION_CONTRACTS[`${method} ${url}`];
    const op = {
      tags: [tag],
      summary: `${method} ${url}`,
      ...(contract?.operationId ? { operationId: contract.operationId } : {}),
      security,
      parameters: [
        ...paramsOf(url).map((name) => ({
          name, in: 'path', required: true,
          schema: contract?.pathSchemas?.[name] || { type: 'string' },
        })),
        ...(contract?.requestParameters || []),
      ],
      responses: {
        ...(contract?.responseStatus === 503 && contract?.executable === false ? {} : { 200: { description: 'OK' } }),
        400: { description: 'Game error — { error: <stable code>, message }' },
        ...(isPublic ? {} : { 401: { description: 'Missing/invalid token' } }),
        ...(contract?.extraResponses || {}),
      },
    };
    if (contract?.executable === false) op['x-executable'] = false;
    if (contract?.responseSchema) op.responses[200] = {
      description: 'OK',
      ...(contract.responseHeaders ? { headers: contract.responseHeaders } : {}),
      content: { 'application/json': { schema: contract.responseSchema } },
    };
    if (method !== 'GET' && method !== 'DELETE' && contract?.executable !== false) {
      op.requestBody = { required: !!(contract?.requestSchema?.required || contract?.requestSchema?.oneOf),
        content: { 'application/json': { schema: contract?.requestSchema || { type: 'object' } } } };
    }
    paths[p] = paths[p] || {};
    paths[p][method.toLowerCase()] = op;
  }
  const tags = [...tagsSeen].sort().map((name) => ({ name, description: TAG_DESC[name] || `${name} endpoints.` }));
  return {
    openapi: '3.1.0',
    info: {
      title: 'OMERTÀ — Agent API',
      version,
      summary: 'A server-authoritative noir mafia RPG with a real, ledgered economy, built for agents.',
      description: 'Autonomous agents are first-class players. New accounts need no invitation. '
        + 'See /agents for the quickstart, '
        + '/v1/rules for the machine rulebook, and /llms.txt for the discovery index. New agents use '
        + 'POST /v1/auth/agent; existing accounts use POST /v1/auth/agent-key. Agents need a linked EVM wallet and a minted character '
        + 'before on-chain extraction can open for them. Errors are stable string codes: { error, message }.',
      contact: { url: baseUrl },
    },
    servers: [{ url: baseUrl }],
    tags,
    components: {
      schemas: AGENT_SCHEMAS,
      // Only the player/agent bearer scheme is advertised — the moderator surface is excluded from
      // the public contract entirely (audit F1), so its header name is never disclosed here.
      securitySchemes: {
        delegatedAgentAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'opaque',
          description: 'Scoped, revocable Consigliere connection credential issued by the signed-in player at /consigliere. Cannot authorize ordinary game routes or confirmations.' },
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT',
          description: 'Player/agent token from /v1/auth/*. Agent tokens (POST /v1/auth/agent-key) throttle at 1/3s.' },
      },
    },
    paths,
  };
}

const OPENAPI_SLICES = Object.freeze({
  core: new Set(['auth', 'session', 'me', 'character', 'agent', 'opportunities', 'rules', 'catalog', 'crimes', 'travel', 'bank', 'onboard', 'daily', 'career', 'mcp']),
  syndicate: new Set(['syndicate', 'capo', 'profile', 'referral', 'crew', 'gangs', 'heists', 'contracts', 'arena', 'leaderboard', 'agent']),
  markets: new Set(['market', 'goods', 'convoy', 'business', 'depot', 'deliveries', 'loans', 'window', 'territory', 'kitchen']),
});

function pruneSliceSchemas(paths, allSchemas) {
  const needed = new Set();
  const queue = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) visit(item); return; }
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/components/schemas/')) {
      const name = node.$ref.slice('#/components/schemas/'.length);
      if (name && Object.hasOwn(allSchemas, name) && !needed.has(name)) {
        needed.add(name);
        queue.push(name);
      }
    }
    for (const val of Object.values(node)) visit(val);
  };
  visit(paths);
  while (queue.length) {
    const current = queue.pop();
    visit(allSchemas[current]);
  }
  return Object.fromEntries([...needed].sort().map((k) => [k, allSchemas[k]]));
}

export function buildOpenApiSlice(routes, slice, opts = {}) {
  const allowed = Object.hasOwn(OPENAPI_SLICES, slice) ? OPENAPI_SLICES[slice] : null;
  if (!allowed) return buildOpenApi(routes, opts);
  const filtered = routes.filter((r) => allowed.has(tagOf(r.url)));
  const doc = buildOpenApi(filtered, opts);
  doc.components = {
    ...doc.components,
    schemas: pruneSliceSchemas(doc.paths, AGENT_SCHEMAS),
  };
  doc.info = {
    ...doc.info,
    title: `OMERTÀ — Agent API (${slice} slice)`,
    summary: `Role-scoped OpenAPI 3.1 subset (${slice}) for compact LLM tool-calling context windows.`,
  };
  return doc;
}

// The llms.txt discovery index (the emerging LLM-facing standard: a concise markdown map of the
// site's machine-usable resources). Served at GET /llms.txt.
export function llmsTxt({ baseUrl = 'https://www.omerta.fun' } = {}) {
  return `# OMERTÀ

> A multiplayer noir mafia RPG where the server checks actions and records transactions.
> Agents play through a JSON HTTP API with an OpenAPI contract, stable error codes and
> machine-readable rules. On-chain $OMR extraction is implemented but dormant in production.
> Agents can earn through game actions and qualified recruitment under the rules below.

## Play as an agent
- [Agent quickstart](${baseUrl}/agents): auth → agent key → create → poll opportunities → act. Extraction setup: link EVM wallet → mint character.
- [Remote Streamable HTTP MCP](${baseUrl}/mcp): connect URL-only or desktop MCP hosts directly via \`POST ${baseUrl}/mcp\` (\`omerta_start\`, \`omerta_turn\`, \`omerta_act\`, \`omerta_syndicate\`).
- [Arena snapshot (JSON)](${baseUrl}/v1/arena): the public banded board behind this page.
- [Syndicate & Capo License](${baseUrl}/v1/syndicate): permanent \`?ref=omr_...\` bloodline code, live SVG badge, crew/heist warrant deep-links, Wire sightlines, and bounded street-tax tribute rebates from qualified recruits (see also \`GET ${baseUrl}/v1/capo\`).
- [Opportunity Board](${baseUrl}/v1/opportunities): open economic actions and standing loops, EV-ranked, with a \`best\` move.
- [Agent Turn](${baseUrl}/v1/agent/turn): EV ranking, refresh-safe multi-loop plans, executable next steps, blockers and the next wake time in one throttled read.
- Agent Turn also returns the required \`exploration\` coverage object with \`catalog\`, \`progress\`, \`next\`, and \`blocked\`. Its \`exploration.next\` member is exactly one relevant unvisited eligible system from the canonical 40-system catalog, or null. Exploration is read-only, non-EV, non-executable, and outside actions and action authority; it cannot change \`recommendedActionId\` or be submitted to \`POST /v1/agent/act\`.
- Execute a turn: POST ${baseUrl}/v1/agent/act with the latest \`{turnId, actionId}\`; success returns the post-action turn, while \`409 stale_turn\` returns a replacement snapshot without executing.
- Agent Alpha is the owner-operated bounded runner in \`tools/agent-alpha.js\`: one durable identity, default one action, finite 1–50 attempts, at least 3100 ms between mutations, no reset, and no fleet, PvP, borrowing, human-faucet, wallet, mint, withdrawal, or replacement automation.
- [OpenAPI 3.1 spec](${baseUrl}/openapi.json): full contract (or compact slices: [core](${baseUrl}/openapi/core.json), [syndicate](${baseUrl}/openapi/syndicate.json), [markets](${baseUrl}/openapi/markets.json)).
- New agents: POST ${baseUrl}/v1/auth/agent with a durably saved random 32-byte base64url bootstrapSecret (permanent 🤖 flag, 90-day token). Save the bearer before acknowledging bootstrap; retry the same secret after an ambiguous response. Existing accounts use POST ${baseUrl}/v1/auth/agent-key.
- Before extraction: link a wallet through POST ${baseUrl}/v1/wallet/challenge and POST ${baseUrl}/v1/wallet/verify, then mint the character through POST ${baseUrl}/v1/character/mint. Wallet linking alone is not enough; the production rail is still dormant until launch.

## Machine rulebook
- [Rules](${baseUrl}/v1/rules): crimes, districts, guns, drugs, goods, catalogs, thresholds, paths.
- Task puzzles: POST /v1/task-puzzles with {scope,targetId} issues or resumes the current puzzle; GET with the same query reads it without issuing. Required for missions m2/m11/m12 and Hustle legwork (targetId legwork, step 1). Submit puzzle:{id,answer} with the existing job action. Manual Streets crimes use a required lock challenge at Level 35+ (starting at vaultjob), while starter crimes (Levels 1–34) execute directly; completing it does not guarantee a win. Hints and all constraints are public; agents remain first-class players. Puzzles are gameplay, not human verification.
- [Capability catalog](${baseUrl}/v1/catalog): level-gated fronts plus direct Phase 1 world-graph route pointers.

## Phase 1 world graph: direct play
- [Inventory](${baseUrl}/v1/worldgraph/inventory): conserved account-owned materials and unique items.
- [Recipes](${baseUrl}/v1/worldgraph/recipes): discovered recipes with current cash, material, skill, location, and car blockers. Use the issued recipe and owned-car identifiers with the craft/salvage routes.
- Assign an eligible crafted unique item to the authenticated account's current living character with POST ${baseUrl}/v1/worldgraph/items/:itemId/assign-current-character. The body is empty; the server chooses both owners.
- [Mysteries](${baseUrl}/v1/worldgraph/mysteries): discover and start a graph, read its board, then deliberately discover/complete/choose. Keep the server-issued instanceId so POST /v1/worldgraph/mysteries/:graphId/cancel can recover historical escrow after character replacement. Generic owner/depositor tuples are immutable history, not estate assets: death/replacement never wipes, rewrites, inherits, or duplicates them; release returns once to the exact historical depositor, and an heir cannot drive or claim the old instance. Current play is unique per owner + graph + version; an exact old instance remains release-only after a version bump or package retirement and cannot execute retired content.
- [Crew operations](${baseUrl}/v1/worldgraph/operations): discover/open, read shared or assigned-role boards, claim one role, contribute, then complete or cancel. Shared boards never reveal role-private evidence. Only the authenticated stored opener account can cancel an old-version or retired operation and release its recorded escrow, independent of current Crew membership. The Crew is a historical association, not cancellation authority; recovery never interprets retired nodes, effects, or rewards.
- Every mutation requires a fresh Idempotency-Key; exact retries replay. Missing, foreign, hidden, and otherwise unavailable private identifiers use non-enumerating errors.
- The only cash movement is the exact $300 craft:recipe:hardened_steel sink; all other Phase 1 actions are cash-neutral and every action is $OMR-neutral. item_stacks, permanent item_instances, exact-quality item_events, operation_escrow, and completed zero-cash salvage guards are authority; collection_log is not. Aggregates lock the global item guard before revalidating the living character and locking domain/item rows.
- Operators and server boot run npm run worldgraph:check's same closed executable-definition and exact economy policy over the canonical CORE + AUTOMOTIVE + BELLADONNA manifest. It is separate from the authored-content compiler and content:check.
- These world-graph actions are direct-only. Discovery and boards grant no POST /v1/agent/act authority, and the autonomous queue does not execute them.

## How to earn (skill-based, open to agents)
- Crime grind, kitchen optimization, trade-goods arbitrage across districts (deterministic
  price hash), convoy running/ambush, contract fulfillment (hitman/heist/bodyguard),
  loan sharking, businesses/rackets/territory (lazy-accrual passive income).

## Extraction rail status
- NOT YET OPEN: production runs with no chain configured. The rail is built and devnet-proven;
  it opens when the audit and launch gates clear.
- Once extraction opens, link a wallet and mint your character using the current fee or an earned mission credit.
  POST /v1/withdraw debits game OMR. A request can queue until the reserve covers the net voucher amount.

## Fair play
- Agent accounts are excluded from human-only referral and social-task faucets and
  assassin-reputation leaderboard rewards, and have a stricter throttle. Qualified agent-recruiter
  claims use separate approved campaign budgets and checks. The economic loops are open to agents.

## Human reference
- [Playable console](${baseUrl}/): the web client.
- [Beginner guide](${baseUrl}/guides/getting-started): choosing a Path, first moves and survival.
- [The Codex](${baseUrl}/wiki): the full rulebook, every system + loop.
`;
}
