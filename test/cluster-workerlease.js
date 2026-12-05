import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WORKER_JOB_LOCK_CLASS, workerJobLockKey, withWorkerJobLease } from '../src/workerlease.js';
import { createClusterCoordinator, createPostgresNotifyTransport, isRemoteBusEvent } from '../src/cluster.js';
import { postCityWire, __setDeliver } from '../src/citywire.js';

// 1. Worker job lease: same-pool overlap + PostgreSQL session advisory lock & discard discipline
{
  const pool = {};
  let active = 0, ran = 0;
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });

  const first = withWorkerJobLease(pool, 'buyback', async () => {
    active++;
    ran++;
    await gate;
    active--;
    return 'ok-1';
  }, { onLocked: 'skipped' });

  const second = await withWorkerJobLease(pool, 'buyback', async () => {
    ran++;
    return 'ok-2';
  }, { onLocked: 'skipped' });

  assert.equal(second, 'skipped', 'overlapping same-pool tick skips cleanly');
  assert.equal(active, 1);
  releaseFirst();
  assert.equal(await first, 'ok-1');
  assert.equal(ran, 1);

  const third = await withWorkerJobLease(pool, 'buyback', async () => 'ok-3', { onLocked: 'skipped' });
  assert.equal(third, 'ok-3', 'lease releases in finally for the next tick');
}

{
  const calls = [];
  let releasedWith = 'not-called';
  const mockPool = {
    async connect() {
      return {
        async query(sql, params) {
          calls.push({ sql, params });
          return { rows: [{ ok: true }] };
        },
        release(discard) { releasedWith = discard; },
      };
    },
  };
  const key = workerJobLockKey('liquidity automation');
  const out = await withWorkerJobLease(mockPool, 'liquidity automation', async () => ({ state: 'ok', alert: false }), {
    forceAdvisory: true,
    onLocked: { state: 'locked', alert: false, skipped: 'locked' },
  });
  assert.deepEqual(out, { state: 'ok', alert: false });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].params, [WORKER_JOB_LOCK_CLASS, key]);
  assert.deepEqual(calls[1].params, [WORKER_JOB_LOCK_CLASS, key]);
  assert.equal(releasedWith, undefined, 'clean advisory unlock returns session to pool');
}

{
  let innerCalled = false;
  let unlockCalled = false;
  let releasedWith = 'not-called';
  const contendedPool = {
    async connect() {
      return {
        async query(sql) {
          if (sql.includes('pg_advisory_unlock')) unlockCalled = true;
          return { rows: [{ ok: false }] };
        },
        release(discard) { releasedWith = discard; },
      };
    },
  };
  const out = await withWorkerJobLease(contendedPool, 'liquidity automation', async () => {
    innerCalled = true;
    return { state: 'ok' };
  }, {
    forceAdvisory: true,
    onLocked: { state: 'locked', alert: false, skipped: 'locked' },
  });
  assert.equal(innerCalled, false);
  assert.equal(unlockCalled, false);
  assert.deepEqual(out, { state: 'locked', alert: false, skipped: 'locked' });
  assert.equal(releasedWith, undefined);
}

{
  let releasedOnUnlockError = null;
  const brokenUnlockPool = {
    async connect() {
      return {
        async query(sql) {
          if (sql.includes('pg_advisory_unlock')) throw new Error('connection terminated');
          return { rows: [{ ok: true }] };
        },
        release(discard) { releasedOnUnlockError = discard; },
      };
    },
  };
  await withWorkerJobLease(brokenUnlockPool, 'season rollover', async () => 'done', { forceAdvisory: true });
  assert.equal(releasedOnUnlockError, true, 'failed unlock discards session so a held advisory lock never leaks into pool');

  let releasedOnAcquireError = null;
  const brokenAcquirePool = {
    async connect() {
      return {
        async query() { throw new Error('timeout during acquire'); },
        release(discard) { releasedOnAcquireError = discard; },
      };
    },
  };
  await assert.rejects(
    withWorkerJobLease(brokenAcquirePool, 'season rollover', async () => 'done', { forceAdvisory: true }),
    /timeout during acquire/,
  );
  assert.equal(releasedOnAcquireError, true, 'ambiguous lock acquisition discards session');
}

// 2. Multi-instance cluster coordinator: bus fanout, City Wire dedup, presence chunks, WS close, projection hints
{
  const subscribers = new Set();
  const makeHubTransport = () => {
    let handler = null;
    return {
      start(onMessage) {
        handler = onMessage;
        subscribers.add(handler);
      },
      async publish(envelope) {
        for (const sub of [...subscribers]) {
          if (sub !== handler) queueMicrotask(() => sub(structuredClone(envelope)));
        }
        return true;
      },
      async close() {
        if (handler) subscribers.delete(handler);
        handler = null;
      },
    };
  };

  const busA = new EventEmitter();
  const busB = new EventEmitter();
  // Verify cross-process simulation using two coordinators on an in-memory NOTIFY hub.
  // Note ensureBusHook binds one EventEmitter per process (G.bus in production); test both
  // coordinator message ingress/egress and G.bus remote tagging.
  const sharedBus = new EventEmitter();
  const wsClientsA = new Map();
  const wsCoverageA = new Map();
  const wsClientsB = new Map();
  const wsCoverageB = new Map();
  const closedOnB = [];
  const hintsOnB = [];

  const coordA = createClusterCoordinator({
    bus: sharedBus,
    wsClients: wsClientsA,
    wsCoverage: wsCoverageA,
    localCloseSockets: () => {},
    transport: makeHubTransport(),
    nodeId: 'replica-a-00000001',
  });
  const coordB = createClusterCoordinator({
    bus: busB,
    wsClients: wsClientsB,
    wsCoverage: wsCoverageB,
    localCloseSockets: (accountId, code, reason) => closedOnB.push({ accountId, code, reason }),
    onRemoteProjectionHint: (recipients) => hintsOnB.push(...recipients),
    transport: makeHubTransport(),
    nodeId: 'replica-b-00000002',
  });

  // Populate 40 accounts across Node A (exercises multi-chunk presence > 32) and 2 on Node B
  for (let i = 1; i <= 40; i++) {
    const id = `acct-a-${i}`;
    wsClientsA.set(id, new Set([{}]));
    wsCoverageA.set(id, { accountId: id, characterId: `char-a-${i}`, loc: 'docks', gangId: null, agent: false, npc: false });
  }
  wsClientsB.set('acct-b-1', new Set([{}]));
  wsCoverageB.set('acct-b-1', { accountId: 'acct-b-1', characterId: 'char-b-1', loc: 'brick', gangId: null, agent: false, npc: false });

  coordA.onPresenceChanged();
  coordB.onPresenceChanged();
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.equal(coordA.onlineCount(), 41, 'Node A sees 40 local + 1 remote online accounts');
  assert.equal(coordB.onlineCount(), 41, 'Node B reassembles chunked presence from Node A (40 + 1)');
  assert(coordB.onlineIds().includes('acct-a-40'));
  assert(coordA.onlineIds().includes('acct-b-1'));
  assert.equal(coordA.health().peers, 1);

  // Cross-replica agent flag propagation
  coordA.markAgentPresence('acct-b-1');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(wsCoverageB.get('acct-b-1').agent, true, 'agent-key flag propagates to open socket metadata on peer replica');

  // Cross-replica socket close (ban / token_revoked / gang_changed)
  coordA.closeAccountSockets('acct-b-1', 4008, 'token_revoked');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(closedOnB, [{ accountId: 'acct-b-1', code: 4008, reason: 'token_revoked' }]);

  // Cross-replica projection refresh hints
  coordA.publishProjectionHint(['acct-b-1', 'acct-a-1']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(hintsOnB, ['acct-b-1', 'acct-a-1']);

  // Cross-replica bus delivery & City Wire single-delivery dedup
  const seenRemote = [];
  busB.on('streets', (ev) => seenRemote.push(ev));
  const deliveredWebhooks = [];
  const prevUrl = process.env.CITY_WIRE_WEBHOOK_URL;
  process.env.CITY_WIRE_WEBHOOK_URL = 'https://discord.example.test/webhook';
  __setDeliver(async (_url, content) => { deliveredWebhooks.push(content); });
  try {
    const killEvent = { type: 'kill', by: 'Frankie', victim: 'Louie' };
    postCityWire(killEvent);
    sharedBus.emit('streets', killEvent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(seenRemote.length, 1, 'Node B receives streets event emitted on Node A');
    assert.equal(isRemoteBusEvent(seenRemote[0]), true, 'replayed bus event carries non-enumerable remote symbol');
    postCityWire(seenRemote[0]);
    assert.equal(deliveredWebhooks.length, 1, 'City Wire posts once on originating replica and ignores remote bus replay');
  } finally {
    if (prevUrl === undefined) delete process.env.CITY_WIRE_WEBHOOK_URL;
    else process.env.CITY_WIRE_WEBHOOK_URL = prevUrl;
  }

  // Graceful shutdown evicts departing replica's presence immediately
  await coordA.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(coordB.onlineCount(), 1, 'bye frame evicts departing replica presence immediately');
  await coordB.close();
  void busA;
}

// 4. PostgreSQL notify transport serializes concurrent publish() calls on a single pg.Client (no pg@9 overlap)
{
  let maxConcurrent = 0;
  let queriesAfterEnd = 0;
  const payloads = [];
  const transport = createPostgresNotifyTransport('postgres://127.0.0.1:5432/test', {
    createClient: () => {
      const ee = new EventEmitter();
      let inFlight = 0;
      let ended = false;
      ee.connect = async () => { await new Promise((r) => setTimeout(r, 2)); };
      ee.query = async (sql, params) => {
        if (ended) queriesAfterEnd++;
        inFlight++;
        if (inFlight > maxConcurrent) maxConcurrent = inFlight;
        assert.equal(inFlight, 1, 'pg.Client must never execute overlapping queries');
        await new Promise((r) => setTimeout(r, 4));
        if (String(sql).includes('pg_notify')) payloads.push(JSON.parse(params[1]));
        inFlight--;
        return { rows: [] };
      };
      ee.end = async () => {
        assert.equal(inFlight, 0, 'pg.Client must not end while a query is in flight');
        ended = true;
      };
      return ee;
    },
  });

  transport.start(() => {});
  const batch = await Promise.all(
    Array.from({ length: 8 }, (_, idx) => transport.publish({ k: 'bus', seq: idx })),
  );
  assert.deepEqual(batch, Array(8).fill(true), 'all 8 concurrent publish() calls succeed sequentially');
  assert.equal(maxConcurrent, 1, 'publish queue serializes pg_notify calls');
  assert.deepEqual(payloads.map((p) => p.seq), [0, 1, 2, 3, 4, 5, 6, 7]);
  await transport.close();
  assert.equal(queriesAfterEnd, 0, 'no query executes after client.end()');
}

console.log('✓ cluster-workerlease: advisory job leases, discard-on-ambiguous-unlock, chunked presence, bus fanout, City Wire dedup, serialized pg_notify, and cross-replica WS revocation passed');
