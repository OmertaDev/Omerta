import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { makeDb } from '../src/db.ts';
import { createEventGateway } from '../src/gateway/events.ts';

const pool = await makeDb();
const bus = new EventEmitter();
const scopes = ['omerta.player.read', 'omerta.social.read', 'omerta.mysteries.read', 'omerta.world.read', 'omerta.economy.read'];
const connections = new Map([
  ['ca', { accountId: 'a', connectionId: 'ca', scopes: [...scopes] }],
  ['ca2', { accountId: 'a', connectionId: 'ca2', scopes: [...scopes] }],
  ['cb', { accountId: 'b', connectionId: 'cb', scopes: [...scopes] }],
]);
const authorize = async (principal) => {
  const fresh = connections.get(principal.connectionId);
  if (!fresh || fresh.revoked) throw Object.assign(Error('revoked'), { code: 'agent_connection_revoked' });
  const account = (await pool.query('SELECT status FROM accounts WHERE id=$1', [fresh.accountId])).rows[0];
  if (account?.status !== 'active') throw Object.assign(Error('banned'), { code: 'agent_account_unavailable' });
  return { ...fresh, scopes: [...fresh.scopes] };
};
const a = { connectionId: 'ca' }, a2 = { connectionId: 'ca2' }, b = { connectionId: 'cb' };
const gateway = () => createEventGateway({ pool, bus, authorize });
let api = gateway();
const denied = (promise, code) => assert.rejects(promise, (error) => error.code === code);
const at = (second) => `2026-09-21T12:00:${String(second).padStart(2, '0')}.000Z`;
const notify = (id, character, type, payload = {}, second = 1) => pool.query(
  'INSERT INTO notifications (id,character_id,type,payload,created_at) VALUES ($1,$2,$3,$4,$5)',
  [id, character, type, JSON.stringify(payload), at(second)],
);
try {
  for (const id of ['a', 'b']) {
    await pool.query("INSERT INTO accounts(id, auth_provider, auth_subject) VALUES ($1, 'test', $1)", [id]);
    await pool.query('INSERT INTO account_persistent(account_id) VALUES ($1)', [id]);
    await pool.query('INSERT INTO characters(id,account_id,name,season) VALUES ($1,$2,$3,1)', [`ch-${id}`, id, `Name-${id}`]);
  }
  for (const [id, conn] of connections.entries()) {
    await pool.query(
      "INSERT INTO agent_gateway_connections(id, account_id, provider, label, token_hash, scopes_json, token_version, expires_at) VALUES ($1, $2, 'muse', 'Test', $1, '[]', 0, now() + interval '1 day')",
      [id, conn.accountId],
    );
  }
  await pool.query("INSERT INTO crews(id,name,leader_account) VALUES ('crew-a','Crew A','a')");
  await pool.query("INSERT INTO crew_members(crew_id,account_id,name) VALUES ('crew-a','a','Name-a')");
  await notify('n-a-1', 'ch-a', 'clue_found', { riddle: 'discovered riddle', salt: 'never disclose', answer: 'hidden' }, 1);
  await notify('n-a-2', 'ch-a', 'crew_request', { crewId: 'crew-a', from: 'Player', privateMemberIds: ['secret'] }, 1);
  await notify('n-b', 'ch-b', 'clue_found', { answer: 'foreign secret' }, 1);
  await notify('n-unsupported', 'ch-a', 'secret_family_report', { privateData: 'never disclose' }, 2);
  await notify('n-economy', 'ch-a', 'market_sold', { net: 900, privateData: 'never disclose' }, 3);
  await pool.query('INSERT INTO event_results (id, kind, icon, headline, winner_name, detail, resolved_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    ['w-one', 'boxing', '🥊', 'Title fight settled', 'Winner', '{"secret":"internal detail"}', at(4)]);

  const topics = ['crew.request.created', 'mystery.clue.discovered', 'economy.notification', 'world.event.resolved'];
  const subscription = await api.subscribe(a, { topics });
  assert.equal((await api.subscribe(a, { topics: [...topics].reverse() })).id, subscription.id, 'Duplicate registration is stable');
  api = gateway();
  assert.equal((await api.subscriptions(a)).subscriptions[0].id, subscription.id, 'Subscriptions survive gateway recreation');
  await denied(api.read(b, { subscriptionId: subscription.id }), 'event_subscription_unavailable');
  await denied(api.read(a2, { subscriptionId: subscription.id }), 'event_subscription_unavailable');
  let page = await api.read(a, { subscriptionId: subscription.id, limit: 1 });
  assert.equal(page.events.length, 1);
  const events = [...page.events];
  for (let i = 0; i < 10 && page.hasMore; i++) {
    page = await api.read(a, { subscriptionId: subscription.id, after: page.nextCursor, limit: 1 });
    events.push(...page.events);
  }
  assert.deepEqual(events.map((event) => event.topic), [
    'mystery.clue.discovered', 'crew.request.created', 'economy.notification', 'world.event.resolved',
  ]);
  assert.equal(new Set(events.map((event) => event.id)).size, 4, 'Timestamp ties paginate without repeats');
  const output = JSON.stringify(events);
  for (const secret of ['never disclose', 'foreign', 'hidden', 'privateMemberIds', 'internal detail']) {
    assert(!output.includes(secret), `No secret ${secret}`);
  }
  assert.equal((await pool.query('SELECT delivered FROM notifications WHERE id=$1', ['n-a-1'])).rows[0].delivered, false,
    'Agent reads never consume the player inbox');
  await denied(api.read(a, { subscriptionId: subscription.id, after: 'not-a-cursor' }), 'invalid_event_cursor');
  await denied(api.read(a, { subscriptionId: subscription.id, limit: 101 }), 'invalid_event_limit');
  await denied(api.subscribe(a, { topics: ['operation.ready'] }), 'unsupported_event_topic');
  connections.get('ca').scopes = ['omerta.player.read'];
  await denied(api.read(a, { subscriptionId: subscription.id }), 'agent_scope_required');
  const catalog = await api.catalog(a);
  assert.deepEqual(catalog.topics.map((topic) => topic.topic), ['player.notification']);
  assert(catalog.unavailable.some((topic) => topic.topic === 'operation.ready'));
  connections.get('ca').scopes = [...scopes];
  await pool.query("DELETE FROM crew_members WHERE account_id='a'");
  assert(!(await api.read(a, { subscriptionId: subscription.id })).events.some((event) => event.topic === 'crew.request.created'),
    'Historical crew notification is hidden after membership changes');
  await pool.query("INSERT INTO crew_members(crew_id,account_id,name) VALUES ('crew-a','a','Name-a')");
  const delivered = [], closes = [];
  const stream = await api.stream(a, { subscriptionId: subscription.id, after: page.nextCursor,
    onEvent: (event) => delivered.push(event), onClose: (reason) => closes.push(reason) });
  assert.equal(bus.listenerCount('me:ch-a'), 1);
  bus.emit('me:ch-a', { type: 'clue_found', payload: { answer: 'uncommitted or rolled-back content' } });
  await stream.poll();
  assert.equal(delivered.length, 0, 'Uncommitted emitter payloads are never delivered');
  await notify('n-live', 'ch-a', 'clue_found', {}, 5);
  await stream.poll();
  assert.equal(delivered.length, 1, 'Committed durable event is delivered');
  connections.get('ca').revoked = true;
  await notify('n-revoked', 'ch-a', 'clue_found', {}, 6);
  await stream.poll();
  assert.equal(stream.closed, true);
  assert.equal(delivered.length, 1, 'Revocation prevents further delivery');
  assert.equal(bus.listenerCount('me:ch-a'), 0);
  assert.equal(bus.listenerCount('streets'), 0);
  connections.get('ca').revoked = false;
  const pressure = await api.stream(a, { subscriptionId: subscription.id, onEvent: () => false });
  assert.equal(pressure.closed, true, 'Slow consumers close without unbounded buffering');
  const live = [];
  for (let i = 0; i < 4; i++) live.push(await api.stream(a, { subscriptionId: subscription.id, after: page.nextCursor, onEvent: () => true }));
  await denied(api.stream(a, { subscriptionId: subscription.id, after: page.nextCursor, onEvent: () => true }), 'event_stream_limit');
  for (const item of live) item.close();
  await pool.query("UPDATE accounts SET status='banned' WHERE id='a'");
  await denied(api.read(a, { subscriptionId: subscription.id }), 'agent_account_unavailable');
  await pool.query("UPDATE accounts SET status='active' WHERE id='a'");
  await api.unsubscribe(a, subscription.id);
  await denied(api.read(a, { subscriptionId: subscription.id }), 'event_subscription_unavailable');
  assert.deepEqual((await api.subscriptions(a)).subscriptions, []);
  console.log('gateway events: durable subscriptions, scoped replay, discovery isolation, membership changes, revocation and bounded streams passed');
} finally {
  await pool.end();
}
