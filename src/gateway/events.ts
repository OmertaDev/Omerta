import type { DomainRow, DomainValue } from '../types.ts';
import crypto from 'node:crypto';
import { isValidIsoDateTime } from './security.ts';
import * as G from '../game.ts';
import { CONSTANTS, MISSIONS } from '../rules.ts';
import { missionReadiness } from '../growth.ts';
import { missionPuzzle } from '../task-puzzle-jobs.ts';
import { passBoard } from '../pass.ts';
import { seasonBoard } from '../season.ts';
import { myStanding } from '../standing.ts';

interface EventTopicDef {
  readonly scope: string;
  readonly scopes?: readonly string[];
  readonly source: string;
  readonly types?: readonly string[];
  readonly coverage: string;
}

const TOPICS: Readonly<Record<string, EventTopicDef>> = Object.freeze({
  'crew.request.created': { scope: 'omerta.social.read', source: 'notifications', types: ['crew_request'], coverage: 'Requests to join the current crew, visible to its current leader.' },
  'family.operation.available': { scope: 'omerta.social.read', source: 'family_ops', coverage: 'Live crew/family world operations and ready territory special operations for your current organization.' },
  'mystery.clue.discovered': { scope: 'omerta.mysteries.read', source: 'notifications', types: ['clue_found'], coverage: 'Personal clue-scroll discoveries.' },
  'mystery.state.changed': { scope: 'omerta.mysteries.read', source: 'mysteries', coverage: 'Personal mystery instance, discovered node, and committed choice transitions.' },
  'player.notification': { scope: 'omerta.player.read', source: 'notifications', types: ['attack', 'attempt', 'whacked', 'busted', 'raid'], coverage: 'Personal combat and law notification signals; notification payloads remain private.' },
  'economy.notification': { scope: 'omerta.economy.read', source: 'notifications', types: ['sale', 'market_outbid', 'order_filled', 'market_sold', 'order_expired', 'market_reserve', 'market_won'], coverage: 'Personal market notification signals.' },
  'world.event.resolved': { scope: 'omerta.world.read', source: 'world', coverage: 'Published city event results.' },
  'territory.control.changed': { scope: 'omerta.world.read', source: 'territory', coverage: 'Public district control seizures and sovereignty structure deployments (never sealed bids).' },
  'mission.available': { scope: 'omerta.player.read', scopes: ['omerta.player.read', 'omerta.economy.read'], source: 'missions', coverage: 'Ready family missions whose requirements and cooldowns are currently satisfied.' },
  'season.milestone.near': { scope: 'omerta.player.read', scopes: ['omerta.player.read', 'omerta.economy.read'], source: 'season', coverage: 'Claimable Season Pass tiers, approaching season phase changes, and nearby City Standing rank milestones.' },
});

export const EVENT_TOPICS_SUMMARY = Object.freeze(
  Object.entries(TOPICS).map(([topic, def]) => Object.freeze({
    topic,
    scope: def.scope,
    scopes: def.scopes ? [...def.scopes] : [def.scope],
    source: def.source,
    coverage: def.coverage,
  })),
);

const UNSUPPORTED = Object.freeze([
  'territory.attacked',
  'crafting.requirements.met',
  'operation.ready',
  'trade.proposed',
  'world.event.started',
  'player.resource.requested',
]);

const SOURCES = ['notifications', 'world', 'family_ops', 'territory', 'mysteries', 'missions', 'season'] as const;
const SUB_CURSORS = ['season_pass', 'season_phase', 'season_standing'] as const;
const POSITION_KEYS = [...SOURCES, ...SUB_CURSORS] as const;
const POSITION_KEY_SET = new Set<string>(POSITION_KEYS);
const STANDING_THRESHOLDS = [40, 120, 240, 360, 480] as const;

const padNum = (n: unknown, width = 4): string => {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  return String(v).padStart(width, '0');
};

const missionNumericOrder = (missionId: string): number => {
  const m = /^m(\d+)$/.exec(missionId);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
};

const topicScopes = (topicName: string): readonly string[] => {
  const def = TOPICS[topicName];
  if (!def) return [];
  return def.scopes || [def.scope];
};

const hasTopicScopes = (grantedScopes: readonly string[], topicName: string): boolean =>
  topicScopes(topicName).every((s) => grantedScopes.includes(s));

const normalizeMicros = (value: string | Date | number): string => {
  if (typeof value === 'string') {
    const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(value);
    if (m) return `${m[1]}.${(m[2] || '').padEnd(6, '0')}Z`;
  }
  const d = value instanceof Date ? value : new Date(value);
  return d.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
};

const afterPosition = (cursorAt: string, id: string, pos: { at: string; id: string }): boolean => {
  const a = normalizeMicros(cursorAt);
  const b = normalizeMicros(pos.at);
  return a > b || (a === b && id > pos.id);
};
const MAX_SCAN = 100;
const MAX_SUBSCRIPTIONS = 20;
const fail = (code: DomainValue, statusCode = 400): never => { throw Object.assign(new Error(code), { code, statusCode }); };
const iso = (value: DomainValue) => new Date(value).toISOString();
const isObj = (value: DomainValue) => value !== null && typeof value === 'object' && !Array.isArray(value);
const parseObject = (value: DomainValue) => { try { const parsed = JSON.parse(value); return isObj(parsed) ? parsed : {}; } catch { return {}; } };
const textId = (value: DomainValue): value is string => typeof value === 'string' && value.length > 0 && value.length <= 160 && /^[\w:.-]+$/.test(value);
const emptyPosition = () => ({ at: '1970-01-01T00:00:00.000Z', id: '' });
const emptyState = (): { rackets: Record<string, string>; missions: string[] } => ({ rackets: {}, missions: [] });
const cursorColumn = (column: DomainValue) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function isValidCursorTimestamp(at: unknown): at is string {
  return typeof at === 'string' && at.length <= 40
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(at)
    && isValidIsoDateTime(at);
}

function isValidPosition(position: DomainValue): boolean {
  return isObj(position) && isValidCursorTimestamp(position.at)
    && typeof position.id === 'string' && (position.id === '' || textId(position.id));
}

function decodeCursor(after: DomainValue, identity: DomainValue) {
  if (!after) {
    return {
      positions: Object.fromEntries(POSITION_KEYS.map((key: DomainValue) => [key, emptyPosition()])),
      state: emptyState(),
    };
  }
  if (typeof after !== 'string' || after.length > 3000 || !/^[\w-]+$/.test(after)) fail('invalid_event_cursor');
  let value: DomainValue;
  try { value = JSON.parse(Buffer.from(after, 'base64url').toString('utf8')); } catch { fail('invalid_event_cursor'); }
  if (!isObj(value) || value.version !== 1 || value.connection !== identity.connectionId
      || value.subscription !== identity.subscriptionId || !isObj(value.positions)) fail('invalid_event_cursor');
  if (Object.keys(value).some((k) => !['version', 'connection', 'subscription', 'positions', 'state'].includes(k))) {
    fail('invalid_event_cursor');
  }
  if (Object.keys(value.positions).some((k) => !POSITION_KEY_SET.has(k))) fail('invalid_event_cursor');
  for (const source of SOURCES) {
    if (!isValidPosition(value.positions[source])) fail('invalid_event_cursor');
  }
  for (const sub of SUB_CURSORS) {
    if (value.positions[sub] !== undefined && !isValidPosition(value.positions[sub])) fail('invalid_event_cursor');
  }
  const state = emptyState();
  if (value.state !== undefined) {
    if (!isObj(value.state)) fail('invalid_event_cursor');
    if (Object.keys(value.state).some((k) => !['rackets', 'missions'].includes(k))) fail('invalid_event_cursor');
    if (value.state.rackets !== undefined) {
      if (!isObj(value.state.rackets)) fail('invalid_event_cursor');
      const entries = Object.entries(value.state.rackets);
      if (entries.length > 20) fail('invalid_event_cursor');
      for (const [dist, ts] of entries) {
        if (!textId(dist) || !isValidCursorTimestamp(ts)) fail('invalid_event_cursor');
        state.rackets[dist] = String(ts);
      }
    }
    if (value.state.missions !== undefined) {
      if (!Array.isArray(value.state.missions) || value.state.missions.length > 100) fail('invalid_event_cursor');
      const seen = new Set<string>();
      for (const mid of value.state.missions) {
        if (!textId(mid) || seen.has(mid)) fail('invalid_event_cursor');
        seen.add(mid);
        state.missions.push(String(mid));
      }
    }
  }
  const positions = Object.fromEntries(POSITION_KEYS.map((key: DomainValue) => [
    key,
    value.positions[key] ? { at: value.positions[key].at, id: value.positions[key].id } : emptyPosition(),
  ]));
  return { positions, state };
}

function encodeCursor(positions: DomainValue, identity: DomainValue, state?: { rackets: Record<string, string>; missions: string[] }) {
  const cleanState = state && (Object.keys(state.rackets).length > 0 || state.missions.length > 0)
    ? {
      ...(Object.keys(state.rackets).length > 0 ? { rackets: state.rackets } : {}),
      ...(state.missions.length > 0 ? { missions: state.missions } : {}),
    }
    : undefined;
  return Buffer.from(JSON.stringify({
    version: 1,
    connection: identity.connectionId,
    subscription: identity.subscriptionId,
    positions,
    ...(cleanState ? { state: cleanState } : {}),
  })).toString('base64url');
}

function topicList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > Object.keys(TOPICS).length
      || value.some((topic: unknown) => typeof topic !== 'string' || !Object.hasOwn(TOPICS, topic))) fail('unsupported_event_topic');
  return [...new Set(value as string[])].sort();
}

function publicSubscription(row: DomainValue) {
  return { id: row.id, topics: JSON.parse(row.topics_json), createdAt: iso(row.created_at), active: !row.revoked_at };
}

export function createEventGateway({ pool, authorize, bus, heartbeatMs = 30_000 }: DomainValue = {}) {
  if (!pool || typeof authorize !== 'function') throw new TypeError('Event gateway requires a pool and fresh authorization');
  if (!Number.isInteger(heartbeatMs) || heartbeatMs < 1000) throw new TypeError('Invalid event heartbeat');
  const streams = new Map<DomainValue, DomainValue>();
  const check = async (principal: DomainValue) => {
    const fresh = await authorize(principal);
    if (!fresh || !textId(fresh.accountId) || !textId(fresh.connectionId) || !Array.isArray(fresh.scopes)) fail('agent_auth_required', 401);
    return fresh;
  };
  const requireTopics = (fresh: { scopes: string[] }, topics: string[]) => {
    if (topics.some((topic) => !hasTopicScopes(fresh.scopes, topic))) fail('agent_scope_required', 403);
  };
  const currentCharacter = async (fresh: { accountId: string }) => (await pool.query(
    'SELECT id FROM characters WHERE account_id=$1 AND alive=true', [fresh.accountId])).rows[0]?.id || null;
  const currentMembership = async (accountId: string, characterId: string | null) => {
    const crewIds: string[] = [];
    const crewRows = (await pool.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [accountId])).rows as Array<{ crew_id: string }>;
    for (const r of crewRows) crewIds.push(String(r.crew_id));
    let gangId: string | null = null;
    if (characterId) {
      const gangRow = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1 LIMIT 1', [characterId])).rows[0] as { gang_id?: string } | undefined;
      if (gangRow?.gang_id) {
        gangId = String(gangRow.gang_id);
        crewIds.push(`family:${gangId}`);
      }
    }
    return { crewIds, gangId };
  };
  async function ownedSubscription(fresh: DomainValue, id: DomainValue) {
    if (!textId(id)) fail('event_subscription_unavailable', 404);
    const row = (await pool.query(`SELECT * FROM agent_gateway_subscriptions
      WHERE id=$1 AND connection_id=$2 AND account_id=$3 AND revoked_at IS NULL`,
    [id, fresh.connectionId, fresh.accountId])).rows[0];
    if (!row) fail('event_subscription_unavailable', 404);
    const topics = topicList(JSON.parse(row.topics_json));
    requireTopics(fresh, topics);
    return { row, topics };
  }
  async function project(row: Record<string, unknown>, fresh: { accountId: string }, topics: string[], characterId: string | null) {
    if (row.source === 'notifications') {
      const topic = topics.find((candidate) => TOPICS[candidate]?.types?.includes(String(row.type)));
      if (!topic) return null;
      if (topic === 'crew.request.created') {
        const payload = parseObject(row.payload);
        if (!textId(payload.crewId)) return null;
        const member = (await pool.query(`SELECT c.id FROM crews c
          JOIN crew_members m ON m.crew_id=c.id AND m.account_id=$1
          WHERE c.id=$2 AND c.leader_account=$1`, [fresh.accountId, payload.crewId])).rows[0];
        if (!member) return null;
        return { topic, data: { crewId: member.id, kind: 'join_request' } };
      }
      if (!characterId || row.character_id !== characterId) return null;
      return { topic, data: topic === 'mystery.clue.discovered' ? { kind: 'clue_scroll' } : { kind: row.type } };
    }
    if (row.source === 'world') {
      return { topic: 'world.event.resolved', data: { kind: row.kind, headline: row.headline, winner: row.winner_name || null } };
    }
    if (row.source === 'family_ops') {
      if (!topics.includes('family.operation.available')) return null;
      if (row.op_kind === 'world_operation') {
        const { crewIds } = await currentMembership(fresh.accountId, characterId);
        if (!crewIds.includes(String(row.crew_id))) return null;
        return {
          topic: 'family.operation.available',
          data: {
            kind: 'world_operation',
            operationId: row.operation_id,
            graphId: row.graph_id,
            status: row.status,
            crewId: row.crew_id,
          },
        };
      }
      if (row.op_kind === 'territory_operation') {
        const { gangId } = await currentMembership(fresh.accountId, characterId);
        if (!gangId || gangId !== String(row.owner_gang)) return null;
        return {
          topic: 'family.operation.available',
          data: {
            kind: 'territory_operation',
            district: row.district_id,
            opId: row.op_id,
            familyId: gangId,
          },
        };
      }
      return null;
    }
    if (row.source === 'territory') {
      if (!topics.includes('territory.control.changed')) return null;
      if (row.change_kind === 'sovereignty_structure') {
        return {
          topic: 'territory.control.changed',
          data: {
            kind: 'sovereignty_structure',
            district: row.district_id,
            holderFamilyId: row.gang_id,
            holderFamilyName: row.gang_name || null,
            tier: Number(row.tier || 1),
          },
        };
      }
      return {
        topic: 'territory.control.changed',
        data: {
          kind: 'district_seized',
          district: row.district_id,
          holderFamilyId: row.holder_gang || null,
          holderFamilyName: row.gang_name || null,
          holderFamilyTag: row.gang_tag || null,
        },
      };
    }
    if (row.source === 'mysteries') {
      if (!topics.includes('mystery.state.changed')) return null;
      if (!characterId || String(row.owner_id) !== characterId || String(row.authority_account_id) !== fresh.accountId) return null;
      if (row.change_kind === 'mystery_choice') {
        return {
          topic: 'mystery.state.changed',
          data: { kind: 'mystery_choice', graphId: row.graph_id, instanceId: row.instance_id, nodeId: row.node_id, choiceId: row.choice_id },
        };
      }
      if (row.change_kind === 'mystery_node') {
        return {
          topic: 'mystery.state.changed',
          data: { kind: 'mystery_node', graphId: row.graph_id, instanceId: row.instance_id, nodeId: row.node_id, state: row.state },
        };
      }
      return {
        topic: 'mystery.state.changed',
        data: { kind: 'mystery_instance', graphId: row.graph_id, instanceId: row.instance_id, status: row.status },
      };
    }
    if (row.source === 'missions') {
      if (!topics.includes('mission.available')) return null;
      if (!characterId || String(row.character_id) !== characterId) return null;
      return {
        topic: 'mission.available',
        data: {
          kind: 'mission_ready',
          missionId: row.mission_id,
          title: row.title,
          puzzleRequired: Boolean(row.puzzle_required),
        },
      };
    }
    if (row.source === 'season') {
      if (!topics.includes('season.milestone.near')) return null;
      return {
        topic: 'season.milestone.near',
        data: row.milestone_data as Record<string, unknown>,
      };
    }
    return null;
  }
  async function read(principal: DomainValue, { subscriptionId, after, limit = 50 }: DomainValue = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('invalid_event_limit');
    const fresh = await check(principal);
    const { topics } = await ownedSubscription(fresh, subscriptionId);
    const identity = { connectionId: fresh.connectionId, subscriptionId };
    const decoded = decodeCursor(after, identity);
    const positions = decoded.positions;
    const cursorState = decoded.state;
    const emittedMissions = new Set<string>(cursorState.missions);
    const characterId = await currentCharacter(fresh);
    const queries: Array<Promise<Array<Record<string, unknown>>>> = [];
    if (characterId && topics.some((topic: string) => TOPICS[topic]?.source === 'notifications')) {
      const types = [...new Set(topics.flatMap((topic: string) => TOPICS[topic]?.types || []))];
      const p = positions.notifications;
      queries.push(pool.query(`SELECT id, character_id, type, payload, created_at, ${cursorColumn('created_at')} AS cursor_at
        FROM notifications WHERE character_id=$1 AND type IN (${types.map((_: string, index: number) => `$${index + 5}`).join(',')})
        AND (created_at>$2 OR (created_at=$2 AND id>$3)) ORDER BY created_at,id LIMIT $4`,
      [characterId, p.at, p.id, MAX_SCAN, ...types]).then((result: { rows: Array<Record<string, unknown>> }) => result.rows.map((row) => ({ ...row, source: 'notifications', at: row.created_at }))));
    }
    if (topics.includes('world.event.resolved')) {
      const p = positions.world;
      queries.push(pool.query(`SELECT id, kind, headline, winner_name, resolved_at, ${cursorColumn('resolved_at')} AS cursor_at
        FROM event_results WHERE resolved_at>$1 OR (resolved_at=$1 AND id>$2)
        ORDER BY resolved_at,id LIMIT $3`, [p.at, p.id, MAX_SCAN])
        .then((result: { rows: Array<Record<string, unknown>> }) => result.rows.map((row) => ({ ...row, source: 'world', at: row.resolved_at }))));
    }
    if (topics.includes('family.operation.available')) {
      const p = positions.family_ops;
      queries.push((async () => {
        const { crewIds, gangId } = await currentMembership(fresh.accountId, characterId);
        const out: Array<Record<string, unknown>> = [];
        if (crewIds.length > 0) {
          const ops = (await pool.query(
            `SELECT id, graph_id, crew_id, status, updated_at, ${cursorColumn('updated_at')} AS cursor_at
               FROM world_operations
              WHERE crew_id = ANY($1::text[])
                AND status IN ('forming', 'active')
                AND (updated_at > $2 OR (updated_at = $2 AND ('op:' || id) > $3))
              ORDER BY updated_at ASC, id ASC
              LIMIT $4`,
            [crewIds, p.at, p.id, MAX_SCAN],
          )).rows as Array<Record<string, unknown>>;
          for (const op of ops) {
            out.push({
              id: `op:${String(op.id)}`.slice(0, 160),
              source: 'family_ops',
              op_kind: 'world_operation',
              operation_id: op.id,
              graph_id: op.graph_id,
              crew_id: op.crew_id,
              status: op.status,
              at: op.updated_at,
              cursor_at: op.cursor_at,
            });
          }
        }
        if (gangId) {
          const nowMs = Date.now();
          const rackets = (await pool.query(
            `SELECT district_id, owner_gang, kind, specialist, upkeep_at, op_at, last_income_at
               FROM territory_rackets
              WHERE owner_gang = $1 AND specialist IS NOT NULL
              ORDER BY district_id ASC
              LIMIT 20`,
            [gangId],
          )).rows as Array<Record<string, unknown>>;
          for (const r of rackets) {
            const cold = r.upkeep_at ? nowMs - new Date(String(r.upkeep_at)).getTime() >= CONSTANTS.TERRITORY_UPKEEP_COLD_MS : false;
            const onCd = r.op_at ? nowMs - new Date(String(r.op_at)).getTime() < CONSTANTS.TERRITORY_OP_CD_MS : false;
            if (cold || onCd) continue;
            const distId = String(r.district_id);
            const id = `racket:${distId}`.slice(0, 160);
            const readyDate = r.op_at
              ? new Date(new Date(String(r.op_at)).getTime() + CONSTANTS.TERRITORY_OP_CD_MS)
              : new Date(String(r.last_income_at || new Date(nowMs).toISOString()));
            const readyIso = normalizeMicros(readyDate);
            const prevReady = cursorState.rackets[distId];
            if (prevReady && readyIso <= normalizeMicros(prevReady)) continue;
            out.push({
              id,
              source: 'family_ops',
              cursor_kind: 'racket',
              racket_district: distId,
              op_kind: 'territory_operation',
              owner_gang: r.owner_gang,
              district_id: r.district_id,
              op_id: r.kind === 'protection' ? 'show_of_force' : r.kind === 'smuggling' ? 'ghost_route' : 'cook_books',
              at: readyDate.toISOString(),
              cursor_at: readyIso,
            });
          }
        }
        out.sort((a, b) => normalizeMicros(String(a.cursor_at)).localeCompare(normalizeMicros(String(b.cursor_at)))
          || String(a.id).localeCompare(String(b.id)));
        return out.slice(0, MAX_SCAN);
      })());
    }
    if (topics.includes('territory.control.changed')) {
      const p = positions.territory;
      queries.push((async () => {
        const [distRes, sovRes] = await Promise.all([
          pool.query(
            `SELECT d.id AS district_id, d.holder_gang, d.seized_at, g.name AS gang_name, g.tag AS gang_tag,
                    ${cursorColumn('d.seized_at')} AS cursor_at
               FROM districts d
               LEFT JOIN gangs g ON g.id = d.holder_gang
              WHERE d.seized_at IS NOT NULL
                AND (d.seized_at > $1 OR (d.seized_at = $1 AND ('district:' || d.id) > $2))
              ORDER BY d.seized_at ASC, d.id ASC
              LIMIT $3`,
            [p.at, p.id, MAX_SCAN],
          ),
          pool.query(
            `SELECT s.district_id, s.gang_id, s.tier, s.built_at, g.name AS gang_name, g.tag AS gang_tag,
                    ${cursorColumn('s.built_at')} AS cursor_at
               FROM sov_structures s
               LEFT JOIN gangs g ON g.id = s.gang_id
              WHERE s.built_at > $1 OR (s.built_at = $1 AND ('sov:' || s.district_id) > $2)
              ORDER BY s.built_at ASC, s.district_id ASC
              LIMIT $3`,
            [p.at, p.id, MAX_SCAN],
          ),
        ]);
        const out: Array<Record<string, unknown>> = [
          ...(distRes.rows as Array<Record<string, unknown>>).map((row) => ({
            ...row,
            id: `district:${String(row.district_id)}`.slice(0, 160),
            source: 'territory',
            change_kind: 'district_seized',
            at: row.seized_at,
          })),
          ...(sovRes.rows as Array<Record<string, unknown>>).map((row) => ({
            ...row,
            id: `sov:${String(row.district_id)}`.slice(0, 160),
            source: 'territory',
            change_kind: 'sovereignty_structure',
            at: row.built_at,
          })),
        ];
        out.sort((a, b) => normalizeMicros(String(a.cursor_at)).localeCompare(normalizeMicros(String(b.cursor_at)))
          || String(a.id).localeCompare(String(b.id)));
        return out.slice(0, MAX_SCAN);
      })());
    }
    if (characterId && topics.includes('mystery.state.changed')) {
      const p = positions.mysteries;
      queries.push((async () => {
        const [instRes, nodeRes, choiceRes] = await Promise.all([
          pool.query(
            `SELECT id AS instance_id, graph_id, owner_id, authority_account_id, status, updated_at,
                    ${cursorColumn('updated_at')} AS cursor_at
               FROM mystery_instances
              WHERE owner_scope = 'character' AND owner_id = $1 AND authority_account_id = $2
                AND (updated_at > $3 OR (updated_at = $3 AND ('inst:' || id) > $4))
              ORDER BY updated_at ASC, id ASC
              LIMIT $5`,
            [characterId, fresh.accountId, p.at, p.id, MAX_SCAN],
          ),
          pool.query(
            `SELECT s.instance_id, s.node_id, s.state,
                    GREATEST(s.updated_at, COALESCE(s.completed_at, s.updated_at), COALESCE(s.failed_at, s.updated_at)) AS effective_at,
                    i.graph_id, i.owner_id, i.authority_account_id,
                    ${cursorColumn('GREATEST(s.updated_at, COALESCE(s.completed_at, s.updated_at), COALESCE(s.failed_at, s.updated_at))')} AS cursor_at
               FROM mystery_node_state s
               JOIN mystery_instances i ON i.id = s.instance_id
              WHERE i.owner_scope = 'character' AND i.owner_id = $1 AND i.authority_account_id = $2
                AND (GREATEST(s.updated_at, COALESCE(s.completed_at, s.updated_at), COALESCE(s.failed_at, s.updated_at)) > $3
                     OR (GREATEST(s.updated_at, COALESCE(s.completed_at, s.updated_at), COALESCE(s.failed_at, s.updated_at)) = $3
                         AND ('node:' || s.instance_id || ':' || s.node_id) > $4))
              ORDER BY effective_at ASC, s.instance_id ASC, s.node_id ASC
              LIMIT $5`,
            [characterId, fresh.accountId, p.at, p.id, MAX_SCAN],
          ),
          pool.query(
            `SELECT c.instance_id, c.node_id, c.choice_id, c.committed_at, i.graph_id, i.owner_id, i.authority_account_id,
                    ${cursorColumn('c.committed_at')} AS cursor_at
               FROM mystery_choices c
               JOIN mystery_instances i ON i.id = c.instance_id
              WHERE i.owner_scope = 'character' AND i.owner_id = $1 AND i.authority_account_id = $2
                AND (c.committed_at > $3 OR (c.committed_at = $3 AND ('choice:' || c.instance_id || ':' || c.node_id) > $4))
              ORDER BY c.committed_at ASC, c.instance_id ASC, c.node_id ASC
              LIMIT $5`,
            [characterId, fresh.accountId, p.at, p.id, MAX_SCAN],
          ),
        ]);
        const out: Array<Record<string, unknown>> = [
          ...(instRes.rows as Array<Record<string, unknown>>).map((row) => ({
            ...row,
            id: `inst:${String(row.instance_id)}`.slice(0, 160),
            source: 'mysteries',
            change_kind: 'mystery_instance',
            at: row.updated_at,
          })),
          ...(nodeRes.rows as Array<Record<string, unknown>>).map((row) => ({
            ...row,
            id: `node:${String(row.instance_id)}:${String(row.node_id)}`.slice(0, 160),
            source: 'mysteries',
            change_kind: 'mystery_node',
            at: row.effective_at,
          })),
          ...(choiceRes.rows as Array<Record<string, unknown>>).map((row) => ({
            ...row,
            id: `choice:${String(row.instance_id)}:${String(row.node_id)}`.slice(0, 160),
            source: 'mysteries',
            change_kind: 'mystery_choice',
            at: row.committed_at,
          })),
        ];
        out.sort((a, b) => normalizeMicros(String(a.cursor_at)).localeCompare(normalizeMicros(String(b.cursor_at)))
          || String(a.id).localeCompare(String(b.id)));
        return out.slice(0, MAX_SCAN);
      })());
    }
    if (characterId && topics.includes('mission.available')) {
      queries.push((async () => {
        const ch = (await pool.query('SELECT * FROM characters WHERE id=$1 AND alive=true', [characterId])).rows[0];
        if (!ch) return [];
        const [owned, doneRes] = await Promise.all([
          G.loadOwned(pool, ch),
          pool.query('SELECT mission_id FROM missions_done WHERE character_id=$1', [ch.id]),
        ]);
        const done = new Set((doneRes.rows as Array<{ mission_id: string }>).map((r) => String(r.mission_id)));
        const readyBase = ch.mission_at && new Date(ch.mission_at).getTime() <= Date.now()
          ? ch.mission_at
          : (ch.created_at || new Date().toISOString());
        const readyIso = normalizeMicros(readyBase);
        const out: Array<Record<string, unknown>> = [];
        for (const m of MISSIONS) {
          if (done.has(m.id)) continue;
          if (emittedMissions.has(m.id)) continue;
          const readiness = missionReadiness(ch, m, owned);
          if (!readiness.available) continue;
          const id = `mission:${String(ch.id)}:${m.id}`.slice(0, 160);
          out.push({
            id,
            source: 'missions',
            cursor_kind: 'mission',
            character_id: ch.id,
            mission_id: m.id,
            title: m.name,
            puzzle_required: Boolean(missionPuzzle(m.id)),
            at: readyBase,
            cursor_at: readyIso,
          });
        }
        out.sort((a, b) => normalizeMicros(String(a.cursor_at)).localeCompare(normalizeMicros(String(b.cursor_at)))
          || (missionNumericOrder(String(a.mission_id)) - missionNumericOrder(String(b.mission_id)))
          || String(a.id).localeCompare(String(b.id)));
        return out.slice(0, MAX_SCAN);
      })());
    }
    if (characterId && topics.includes('season.milestone.near')) {
      const pPass = positions.season_pass;
      const pPhase = positions.season_phase;
      const pStanding = positions.season_standing;
      queries.push((async () => {
        const [chRow, pass, sb, standing] = await Promise.all([
          pool.query('SELECT created_at FROM characters WHERE id=$1 AND alive=true', [characterId]),
          passBoard(pool, fresh.accountId),
          seasonBoard(pool, 1),
          myStanding(pool, fresh.accountId),
        ]);
        const charCreated = chRow.rows[0]?.created_at || new Date().toISOString();
        const out: Array<Record<string, unknown>> = [];
        const dayStart = new Date();
        dayStart.setUTCHours(0, 0, 0, 0);
        const dayIso = normalizeMicros(dayStart);

        if (pass.active && !pass.complete && (pass.claimable || Number(pass.cooldownSeconds || 0) <= 3600)) {
          const id = `pass:${padNum(sb.season)}:${padNum(pass.tier + 1)}`.slice(0, 160);
          const cursorAt = normalizeMicros(charCreated);
          if (afterPosition(cursorAt, id, pPass)) {
            out.push({
              id,
              source: 'season',
              cursor_key: 'season_pass',
              at: charCreated,
              cursor_at: cursorAt,
              milestone_data: {
                kind: 'season_pass_tier',
                season: sb.season,
                nextTier: pass.tier + 1,
                of: pass.of,
                claimable: Boolean(pass.claimable),
                cooldownSeconds: Number(pass.cooldownSeconds || 0),
              },
            });
          }
        }
        if (Number(sb.daysLeft) <= 14 || Number(sb.phase?.daysLeft) <= 7) {
          const id = `phase:${padNum(sb.season)}:${String(sb.phase?.id || 'phase')}`.slice(0, 160);
          if (afterPosition(dayIso, id, pPhase)) {
            out.push({
              id,
              source: 'season',
              cursor_key: 'season_phase',
              at: dayStart.toISOString(),
              cursor_at: dayIso,
              milestone_data: {
                kind: 'season_clock',
                season: sb.season,
                phase: sb.phase?.id || null,
                phaseDaysLeft: Number(sb.phase?.daysLeft || 0),
                seasonDaysLeft: Number(sb.daysLeft || 0),
              },
            });
          }
        }
        const curStanding = Number(standing.standing || 0);
        const nextThreshold = STANDING_THRESHOLDS.find((t) => t > curStanding) || null;
        if (curStanding > 0 && nextThreshold !== null && nextThreshold - curStanding <= 30) {
          const id = `standing:${padNum(sb.season)}:${padNum(nextThreshold)}`.slice(0, 160);
          const cursorAt = normalizeMicros(charCreated);
          if (afterPosition(cursorAt, id, pStanding)) {
            out.push({
              id,
              source: 'season',
              cursor_key: 'season_standing',
              at: charCreated,
              cursor_at: cursorAt,
              milestone_data: {
                kind: 'standing_milestone',
                season: sb.season,
                standing: curStanding,
                nextThreshold,
                pointsNeeded: nextThreshold - curStanding,
                rank: standing.rank,
                of: standing.of,
              },
            });
          }
        }
        out.sort((a, b) => normalizeMicros(String(a.cursor_at)).localeCompare(normalizeMicros(String(b.cursor_at)))
          || String(a.id).localeCompare(String(b.id)));
        return out.slice(0, MAX_SCAN);
      })());
    }
    const batches = await Promise.all(queries);
    const rows = batches.flat().sort((a, b) => {
      const atA = normalizeMicros(typeof a.cursor_at === 'string' ? a.cursor_at : iso(a.at));
      const atB = normalizeMicros(typeof b.cursor_at === 'string' ? b.cursor_at : iso(b.at));
      if (atA !== atB) return atA < atB ? -1 : 1;
      const srcDiff = SOURCES.indexOf(a.source as typeof SOURCES[number]) - SOURCES.indexOf(b.source as typeof SOURCES[number]);
      if (srcDiff !== 0) return srcDiff;
      if (a.source === 'missions' && b.source === 'missions') {
        const mDiff = missionNumericOrder(String(a.mission_id || '')) - missionNumericOrder(String(b.mission_id || ''));
        if (mDiff !== 0) return mDiff;
      }
      const idA = String(a.id);
      const idB = String(b.id);
      return idA < idB ? -1 : idA > idB ? 1 : 0;
    });
    const events: DomainValue[] = [];
    let scanned = 0;
    for (const row of rows) {
      if (events.length >= limit || scanned >= MAX_SCAN) break;
      scanned++;
      const rowCursorAt = typeof row.cursor_at === 'string' ? row.cursor_at : iso(row.cursor_at);
      if (row.cursor_kind === 'racket' && typeof row.racket_district === 'string') {
        cursorState.rackets[row.racket_district] = rowCursorAt;
      } else if (row.cursor_kind === 'mission' && typeof row.mission_id === 'string') {
        if (!emittedMissions.has(row.mission_id)) {
          emittedMissions.add(row.mission_id);
          cursorState.missions.push(row.mission_id);
        }
      } else {
        const posKey = typeof row.cursor_key === 'string' ? row.cursor_key : String(row.source);
        positions[posKey] = { at: rowCursorAt, id: String(row.id) };
      }
      const projected = await project(row, fresh, topics, characterId);
      if (!projected) continue;
      events.push({ id: `${row.source}:${row.id}`, ...projected, occurredAt: iso(row.at),
        source: row.source, cursor: encodeCursor(positions, identity, cursorState) });
    }
    const latest = await check(principal);
    requireTopics(latest, topics);
    await ownedSubscription(latest, subscriptionId);
    if (await currentCharacter(latest) !== characterId) fail('event_character_changed', 409);
    return { events, nextCursor: encodeCursor(positions, identity, cursorState),
      hasMore: scanned < rows.length || batches.some((batch: DomainValue) => batch.length === MAX_SCAN),
      delivery: 'timestamp_cursor_replay' };
  }
  async function subscribe(principal: DomainValue, { topics: input }: DomainValue = {}) {
    const fresh = await check(principal), topics = topicList(input);
    requireTopics(fresh, topics);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [fresh.accountId]);
      const prior = (await client.query(`SELECT * FROM agent_gateway_subscriptions
        WHERE connection_id=$1 AND account_id=$2 AND revoked_at IS NULL ORDER BY created_at,id`,
      [fresh.connectionId, fresh.accountId])).rows;
      const existing = prior.find((row: DomainValue) => row.topics_json === JSON.stringify(topics));
      if (existing) { await client.query('COMMIT'); return publicSubscription(existing); }
      if (prior.length >= MAX_SUBSCRIPTIONS) fail('event_subscription_limit', 429);
      const row = (await client.query(`INSERT INTO agent_gateway_subscriptions
        (id,connection_id,account_id,topics_json) VALUES ($1,$2,$3,$4) RETURNING *`,
      [crypto.randomUUID(), fresh.connectionId, fresh.accountId, JSON.stringify(topics)])).rows[0];
      await client.query('COMMIT');
      return publicSubscription(row);
    } catch (error: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
  async function stream(principal: DomainValue, { subscriptionId, after, onEvent, onHeartbeat, onClose }: DomainValue = {}) {
    if (typeof onEvent !== 'function') throw new TypeError('Event delivery callback required');
    const fresh = await check(principal);
    await ownedSubscription(fresh, subscriptionId);
    const active = streams.get(fresh.accountId) || new Set();
    if (active.size >= 4) fail('event_stream_limit', 429);
    const marker: DomainRow = {}; active.add(marker); streams.set(fresh.accountId, active);
    let timer: DomainValue, wakeTimer: DomainValue, closed = false, running = false, pending = false, cursor = after;
    const listeners: DomainValue[] = [];
    const close = (reason = 'closed') => {
      if (closed) return;
      closed = true; clearInterval(timer); clearTimeout(wakeTimer);
      for (const [name, handler] of listeners) bus?.off(name, handler);
      active.delete(marker); if (!active.size) streams.delete(fresh.accountId);
      Promise.resolve().then(() => onClose?.(reason)).catch(() => {});
    };
    let characterId: DomainValue;
    const wake = () => {
      if (closed || wakeTimer) return;
      wakeTimer = setTimeout(() => { wakeTimer = null; void drain(); }, 50);
      wakeTimer.unref?.();
    };
    const drain = async () => {
      if (closed) return;
      if (running) { pending = true; return; }
      running = true;
      try {
        for (let batch = 0; batch < 5 && !closed; batch++) {
          const page = await read(principal, { subscriptionId, after: cursor, limit: 50 });
          for (const event of page.events) {
            if (closed) break;
            const latest = await check(principal);
            const { topics } = await ownedSubscription(latest, subscriptionId);
            requireTopics(latest, topics);
            if (await currentCharacter(latest) !== characterId) { close('event_character_changed'); break; }
            if (event.topic === 'crew.request.created' && !(await pool.query(`SELECT c.id FROM crews c
              JOIN crew_members m ON m.crew_id=c.id AND m.account_id=$1
              WHERE c.id=$2 AND c.leader_account=$1`, [latest.accountId, event.data.crewId])).rows.length) continue;
            if (event.topic === 'family.operation.available') {
              const { crewIds, gangId } = await currentMembership(latest.accountId, characterId);
              if (event.data.kind === 'world_operation' && !crewIds.includes(String(event.data.crewId))) continue;
              if (event.data.kind === 'territory_operation' && (!gangId || gangId !== String(event.data.familyId))) continue;
            }
            if (await onEvent(event) === false) { close('backpressure'); break; }
            cursor = event.cursor;
          }
          if (!closed) cursor = page.nextCursor;
          if (!page.hasMore) break;
        }
        if (!closed) await onHeartbeat?.({ cursor });
      } catch (error: DomainValue) { close(error.code || 'event_stream_failed'); }
      finally { running = false; if (pending && !closed) { pending = false; wake(); } }
    };
    try {
      characterId = await currentCharacter(fresh);
      for (const name of [characterId && `me:${characterId}`, 'streets'].filter(Boolean)) {
        if (bus) { bus.on(name, wake); listeners.push([name, wake]); }
      }
      timer = setInterval(() => void drain(), heartbeatMs); timer.unref?.();
      await drain();
      return { close, poll: drain, get closed() { return closed; } };
    } catch (error: DomainValue) { close('event_stream_failed'); throw error; }
  }
  return Object.freeze({
    async catalog(principal: DomainValue) {
      const fresh = await check(principal);
      return {
        topics: Object.entries(TOPICS).filter(([name]) => hasTopicScopes(fresh.scopes, name))
          .map(([topic, value]) => ({
            topic,
            scope: value.scope,
            ...(value.scopes ? { scopes: [...value.scopes] } : {}),
            source: value.source,
            coverage: value.coverage,
            available: true,
          })),
        unavailable: UNSUPPORTED.map((topic: string) => ({ topic, reason: 'No authoritative durable transition source is integrated.' })),
        transport: ['cursor', 'sse'], heartbeatSeconds: heartbeatMs / 1000,
        delivery: 'timestamp_cursor_replay', maxPageSize: 100,
      };
    },
    subscribe, read, stream,
    async subscriptions(principal: DomainValue) {
      const fresh = await check(principal);
      const rows = (await pool.query(`SELECT * FROM agent_gateway_subscriptions
        WHERE connection_id=$1 AND account_id=$2 AND revoked_at IS NULL ORDER BY created_at,id LIMIT $3`,
      [fresh.connectionId, fresh.accountId, MAX_SUBSCRIPTIONS])).rows;
      return { subscriptions: rows.map(publicSubscription) };
    },
    async unsubscribe(principal: DomainValue, id: DomainValue) {
      const fresh = await check(principal);
      if (!textId(id)) fail('event_subscription_unavailable', 404);
      const result = await pool.query(`UPDATE agent_gateway_subscriptions SET revoked_at=now()
        WHERE id=$1 AND connection_id=$2 AND account_id=$3 AND revoked_at IS NULL RETURNING id`,
      [id, fresh.connectionId, fresh.accountId]);
      if (!result.rows.length) fail('event_subscription_unavailable', 404);
      return { id, active: false };
    },
  });
}
