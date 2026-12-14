import type { DomainRow, DomainValue } from '../types.ts';
import crypto from 'node:crypto';
import { isValidIsoDateTime } from './security.ts';

const TOPICS: DomainValue = Object.freeze({
  'crew.request.created': { scope: 'omerta.social.read', source: 'notifications', types: ['crew_request'], coverage: 'Requests to join the current crew, visible to its current leader.' },
  'mystery.clue.discovered': { scope: 'omerta.mysteries.read', source: 'notifications', types: ['clue_found'], coverage: 'Personal clue-scroll discoveries.' },
  'player.notification': { scope: 'omerta.player.read', source: 'notifications', types: ['attack', 'attempt', 'whacked', 'busted', 'raid'], coverage: 'Personal combat and law notification signals; notification payloads remain private.' },
  'economy.notification': { scope: 'omerta.economy.read', source: 'notifications', types: ['sale', 'market_outbid', 'order_filled', 'market_sold', 'order_expired', 'market_reserve', 'market_won'], coverage: 'Personal market notification signals.' },
  'world.event.resolved': { scope: 'omerta.world.read', source: 'world', coverage: 'Published city event results.' },
});

const UNSUPPORTED = Object.freeze([
  'family.operation.available', 'territory.attacked', 'territory.control.changed',
  'mystery.state.changed', 'crafting.requirements.met', 'mission.available',
  'operation.ready', 'trade.proposed', 'season.milestone.near',
  'world.event.started', 'player.resource.requested',
]);

const SOURCES = ['notifications', 'world'];
const MAX_SCAN = 100;
const MAX_SUBSCRIPTIONS = 20;
const fail = (code: DomainValue, statusCode = 400) => { throw Object.assign(new Error(code), { code, statusCode }); };
const iso = (value: DomainValue) => new Date(value).toISOString();
const isObj = (value: DomainValue) => value !== null && typeof value === 'object' && !Array.isArray(value);
const parseObject = (value: DomainValue) => { try { const parsed = JSON.parse(value); return isObj(parsed) ? parsed : {}; } catch { return {}; } };
const textId = (value: DomainValue) => typeof value === 'string' && value.length > 0 && value.length <= 160 && /^[\w:.-]+$/.test(value);
const emptyPosition = () => ({ at: '1970-01-01T00:00:00.000Z', id: '' });
const cursorColumn = (column: DomainValue) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function decodeCursor(after: DomainValue, identity: DomainValue) {
  if (!after) return Object.fromEntries(SOURCES.map((key: DomainValue) => [key, emptyPosition()]));
  if (typeof after !== 'string' || after.length > 3000 || !/^[\w-]+$/.test(after)) fail('invalid_event_cursor');
  let value: DomainValue;
  try { value = JSON.parse(Buffer.from(after, 'base64url').toString('utf8')); } catch { fail('invalid_event_cursor'); }
  if (!isObj(value) || value.version !== 1 || value.connection !== identity.connectionId
      || value.subscription !== identity.subscriptionId || !isObj(value.positions)) fail('invalid_event_cursor');
  for (const source of SOURCES) {
    const position = value.positions[source];
    if (!isObj(position) || typeof position.at !== 'string' || position.at.length > 40
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(position.at) || !isValidIsoDateTime(position.at)
        || typeof position.id !== 'string' || (position.id !== '' && !textId(position.id))) fail('invalid_event_cursor');
  }
  return Object.fromEntries(SOURCES.map((key: DomainValue) => [key, value.positions[key]]));
}

function encodeCursor(positions: DomainValue, identity: DomainValue) {
  return Buffer.from(JSON.stringify({ version: 1, connection: identity.connectionId,
    subscription: identity.subscriptionId, positions })).toString('base64url');
}

function topicList(value: DomainValue) {
  if (!Array.isArray(value) || !value.length || value.length > Object.keys(TOPICS).length
      || value.some((topic: DomainValue) => typeof topic !== 'string' || !Object.hasOwn(TOPICS, topic))) fail('unsupported_event_topic');
  return [...new Set(value)].sort();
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
  const requireTopics = (fresh: DomainValue, topics: DomainValue) => {
    if (topics.some((topic: DomainValue) => !fresh.scopes.includes(TOPICS[topic].scope))) fail('agent_scope_required', 403);
  };
  const currentCharacter = async (fresh: DomainValue) => (await pool.query(
    'SELECT id FROM characters WHERE account_id=$1 AND alive=true', [fresh.accountId])).rows[0]?.id || null;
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
  async function project(row: DomainValue, fresh: DomainValue, topics: DomainValue, characterId: DomainValue) {
    if (row.source === 'notifications') {
      const topic = topics.find((candidate: DomainValue) => TOPICS[candidate].types?.includes(row.type));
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
    return { topic: 'world.event.resolved', data: { kind: row.kind, headline: row.headline, winner: row.winner_name || null } };
  }
  async function read(principal: DomainValue, { subscriptionId, after, limit = 50 }: DomainValue = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('invalid_event_limit');
    const fresh = await check(principal);
    const { topics } = await ownedSubscription(fresh, subscriptionId);
    const identity = { connectionId: fresh.connectionId, subscriptionId };
    const positions = decodeCursor(after, identity);
    const characterId = await currentCharacter(fresh);
    const queries: DomainValue[] = [];
    if (characterId && topics.some((topic: DomainValue) => TOPICS[topic].source === 'notifications')) {
      const types = [...new Set(topics.flatMap((topic: DomainValue) => TOPICS[topic].types || []))];
      const p = positions.notifications;
      queries.push(pool.query(`SELECT id, character_id, type, payload, created_at, ${cursorColumn('created_at')} AS cursor_at
        FROM notifications WHERE character_id=$1 AND type IN (${types.map((_: DomainValue, index: DomainValue) => `$${index + 5}`).join(',')})
        AND (created_at>$2 OR (created_at=$2 AND id>$3)) ORDER BY created_at,id LIMIT $4`,
      [characterId, p.at, p.id, MAX_SCAN, ...types]).then((result: DomainValue) => result.rows.map((row: DomainValue) => ({ ...row, source: 'notifications', at: row.created_at }))));
    }
    if (topics.includes('world.event.resolved')) {
      const p = positions.world;
      queries.push(pool.query(`SELECT id, kind, headline, winner_name, resolved_at, ${cursorColumn('resolved_at')} AS cursor_at
        FROM event_results WHERE resolved_at>$1 OR (resolved_at=$1 AND id>$2)
        ORDER BY resolved_at,id LIMIT $3`, [p.at, p.id, MAX_SCAN])
        .then((result: DomainValue) => result.rows.map((row: DomainValue) => ({ ...row, source: 'world', at: row.resolved_at }))));
    }
    const batches = await Promise.all(queries);
    const rows = batches.flat().sort((a: DomainValue, b: DomainValue) => new Date(a.at).getTime() - new Date(b.at).getTime()
      || SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source));
    const events: DomainValue[] = [];
    let scanned = 0;
    for (const row of rows) {
      if (events.length >= limit || scanned >= MAX_SCAN) break;
      scanned++;
      positions[row.source] = { at: typeof row.cursor_at === 'string' ? row.cursor_at : iso(row.cursor_at), id: row.id };
      const projected = await project(row, fresh, topics, characterId);
      if (!projected) continue;
      events.push({ id: `${row.source}:${row.id}`, ...projected, occurredAt: iso(row.at),
        source: row.source, cursor: encodeCursor(positions, identity) });
    }
    const latest = await check(principal);
    requireTopics(latest, topics);
    await ownedSubscription(latest, subscriptionId);
    if (await currentCharacter(latest) !== characterId) fail('event_character_changed', 409);
    return { events, nextCursor: encodeCursor(positions, identity),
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
        topics: Object.entries(TOPICS).filter(([, topic]: DomainValue) => fresh.scopes.includes(topic.scope))
          .map(([topic, value]: DomainValue) => ({ topic, scope: value.scope, source: value.source, coverage: value.coverage, available: true })),
        unavailable: UNSUPPORTED.map((topic: DomainValue) => ({ topic, reason: 'No authoritative durable transition source is integrated.' })),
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
