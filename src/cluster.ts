import type { DomainValue, DomainRow } from './types.ts';
// Multi-instance API coordination over PostgreSQL LISTEN/NOTIFY (zero external broker required).
import { createHash } from 'node:crypto';
import os from 'node:os';

export const REMOTE_BUS_EVENT = Symbol.for('omerta.cluster.remoteBusEvent');
export const CLUSTER_CHANNEL = 'omerta_realtime';

const MAX_NOTIFY_BYTES = 7400;
const PRESENCE_CHUNK_SIZE = 32;

const patchedBuses = new WeakMap();
let nodeCounter = 0;

export function isRemoteBusEvent(ev: DomainValue) {
  return Boolean(ev && typeof ev === 'object' && ev[REMOTE_BUS_EVENT] === true);
}

function deterministicNodeId() {
  return createHash('sha256')
    .update(`${os.hostname()}:${process.pid}:${process.hrtime.bigint()}:${++nodeCounter}`)
    .digest('hex')
    .slice(0, 16);
}

function attachBusCoordinator(bus: DomainValue, coord: DomainValue) {
  if (!bus) return null;
  let state = patchedBuses.get(bus);
  if (!state) {
    const origEmit = bus.emit.bind(bus);
    const coordinators = new Set<DomainValue>();
    state = { origEmit, coordinators };
    patchedBuses.set(bus, state);
    bus.emit = function clusteredEmit(event: DomainValue, payload: DomainValue, ...rest: DomainValue[]) {
      const result = origEmit(event, payload, ...rest);
      if (!isRemoteBusEvent(payload) && coordinators.size > 0 && typeof event === 'string') {
        for (const entry of coordinators) entry.forwardBusEvent(event, payload);
      }
      return result;
    };
  }
  state.coordinators.add(coord);
  return state;
}

function detachBusCoordinator(bus: DomainValue, coord: DomainValue) {
  const state = bus ? patchedBuses.get(bus) : null;
  if (!state) return;
  state.coordinators.delete(coord);
  if (state.coordinators.size === 0) {
    bus.emit = state.origEmit;
    patchedBuses.delete(bus);
  }
}

export function createPostgresNotifyTransport(connectionString: DomainValue, { createClient = null }: DomainValue = {}) {
  let subClient: DomainValue = null;
  let pubClient: DomainValue = null;
  let closed = false;
  let reconnectTimer: DomainValue = null;
  let subPingTimer: DomainValue = null;
  let subConnecting: DomainValue = null;
  let pubConnecting: DomainValue = null;
  let pubQueue = Promise.resolve();
  let pubQueueDepth = 0;
  const MAX_PUB_QUEUE = 256;
  let listener: DomainValue = null;

  const makeClient = async () => {
    if (typeof createClient === 'function') return createClient(connectionString);
    const { Client } = await import('pg');
    return new Client({
      connectionString,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      connectionTimeoutMillis: 10_000,
      query_timeout: 15_000,
    });
  };

  const clearSubPing = () => {
    if (subPingTimer) {
      clearInterval(subPingTimer);
      subPingTimer = null;
    }
  };

  const clearReconnect = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectSubscriber();
    }, 2000);
    reconnectTimer.unref?.();
  };

  async function dropSubscriber() {
    const c = subClient;
    subClient = null;
    if (c) {
      try { c.removeAllListeners('notification'); } catch {}
      try { await c.end(); } catch {}
    }
  }

  async function connectSubscriber() {
    if (closed || subClient || subConnecting) return subConnecting;
    subConnecting = (async () => {
      let client: DomainValue = null;
      try {
        client = await makeClient();
        if (closed) {
          try { await client.end(); } catch {}
          return;
        }
        client.on('error', () => {
          if (subClient === client) subClient = null;
          try { client.end().catch(() => {}); } catch {}
          scheduleReconnect();
        });
        client.on('end', () => {
          if (subClient === client) {
            subClient = null;
            scheduleReconnect();
          }
        });
        client.on('notification', (msg: DomainValue) => {
          if (msg?.channel !== CLUSTER_CHANNEL || typeof msg.payload !== 'string' || !listener) return;
          try {
            listener(JSON.parse(msg.payload));
          } catch {
          }
        });
        await client.connect();
        if (closed) {
          await client.end().catch(() => {});
          return;
        }
        await client.query('LISTEN omerta_realtime');
        if (closed) {
          await client.end().catch(() => {});
          return;
        }
        subClient = client;
        clearSubPing();
        subPingTimer = setInterval(() => {
          if (closed || subClient !== client) { clearSubPing(); return; }
          void Promise.resolve(client.query('SELECT 1')).catch(() => {
            if (subClient === client) subClient = null;
            clearSubPing();
            try { client.end().catch(() => {}); } catch {}
            scheduleReconnect();
          });
        }, 30_000);
        subPingTimer.unref?.();
      } catch {
        if (client) {
          try { await client.end(); } catch {}
        }
        scheduleReconnect();
      } finally {
        subConnecting = null;
      }
    })();
    return subConnecting;
  }

  async function ensurePublisher() {
    if (closed) return null;
    if (pubClient) return pubClient;
    if (pubConnecting) return pubConnecting;
    pubConnecting = (async () => {
      let client: DomainValue = null;
      try {
        client = await makeClient();
        if (closed) {
          try { await client.end(); } catch {}
          return null;
        }
        client.on('error', () => {
          if (pubClient === client) pubClient = null;
          try { client.end().catch(() => {}); } catch {}
        });
        client.on('end', () => {
          if (pubClient === client) pubClient = null;
        });
        await client.connect();
        if (closed) {
          await client.end().catch(() => {});
          return null;
        }
        pubClient = client;
        return client;
      } catch {
        if (client) {
          try { await client.end(); } catch {}
        }
        return null;
      } finally {
        pubConnecting = null;
      }
    })();
    return pubConnecting;
  }

  return {
    start(onMessage: DomainValue) {
      listener = onMessage;
      void connectSubscriber();
    },
    publish(envelope: DomainValue) {
      const priority = envelope?.kind === 'close_ws' || envelope?.kind === 'bye';
      if (closed || (!priority && pubQueueDepth >= MAX_PUB_QUEUE)) return Promise.resolve(false);
      let raw: string;
      try { raw = JSON.stringify(envelope); } catch { return Promise.resolve(false); }
      if (Buffer.byteLength(raw, 'utf8') > MAX_NOTIFY_BYTES) return Promise.resolve(false);
      pubQueueDepth++;
      const run = async () => {
        try {
          if (closed) return false;
          const client = await ensurePublisher();
          if (!client || closed) return false;
          try {
            await client.query('SELECT pg_notify($1, $2)', [CLUSTER_CHANNEL, raw]);
            return true;
          } catch {
            if (pubClient === client) pubClient = null;
            try { await client.end(); } catch {}
            return false;
          }
        } finally {
          pubQueueDepth = Math.max(0, pubQueueDepth - 1);
        }
      };
      const next = pubQueue.then(run, run);
      pubQueue = next.then(() => undefined, () => undefined);
      return next;
    },
    async close() {
      closed = true;
      listener = null;
      clearReconnect();
      clearSubPing();
      await Promise.allSettled([pubQueue, subConnecting]);
      await dropSubscriber();
      const pub = pubClient;
      pubClient = null;
      if (pub) {
        try { await pub.end(); } catch {}
      }
    },
  };
}

// Wave 35 (#46): Optional Redis Pub/Sub transport activated automatically when REDIS_URL is configured.
// Falls back seamlessly to PostgreSQL LISTEN/NOTIFY when REDIS_URL is unset ($0/mo default).
interface RedisPubSubClient {
  status?: unknown;
  on?: (event: string, fn: (...args: unknown[]) => void) => unknown;
  once?: (event: string, fn: (...args: unknown[]) => void) => unknown;
  off?: (event: string, fn: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, fn: (...args: unknown[]) => void) => unknown;
  subscribe?: (channel: string) => Promise<unknown>;
  unsubscribe?: (channel: string) => Promise<unknown>;
  publish?: (channel: string, payload: string) => Promise<unknown>;
  quit?: () => Promise<unknown>;
  disconnect?: () => unknown;
}

export function createRedisPubSubTransport(redisUrl: string, { createClient = null }: DomainValue = {}) {
  let sub: RedisPubSubClient | null = null;
  let pub: RedisPubSubClient | null = null;
  let listener: ((msg: unknown) => void) | null = null;
  let closed = false;
  let startPromise: Promise<void> | null = null;
  let startAbort: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const RECONNECT_MS = 2000;
  const READY_TIMEOUT_MS = 3000;

  const makeRedis = async (): Promise<RedisPubSubClient> => {
    if (typeof createClient === 'function') return createClient(redisUrl);
    const mod: unknown = await import('ioredis');
    const Redis = ((mod as { default?: unknown }).default || mod) as new (url: string, opts: Record<string, unknown>) => RedisPubSubClient;
    return new Redis(redisUrl, {
      connectTimeout: 2500,
      commandTimeout: 2000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
  };

  const clearReconnect = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const teardownClient = async (client: RedisPubSubClient | null, unsubChannel = false) => {
    if (!client) return;
    if (unsubChannel && typeof client.unsubscribe === 'function') {
      try { await client.unsubscribe(CLUSTER_CHANNEL); } catch { /* ignore */ }
    }
    let quitOk = false;
    if (typeof client.quit === 'function') {
      try {
        await client.quit();
        quitOk = true;
      } catch { /* fall through to disconnect */ }
    }
    if (!quitOk && typeof client.disconnect === 'function') {
      try { client.disconnect(); } catch { /* ignore */ }
    }
  };

  const waitUntilReady = (client: RedisPubSubClient, signal?: AbortSignal): Promise<void> => {
    if (typeof client?.status !== 'string' || client.status === 'ready' || typeof client.once !== 'function') {
      return Promise.resolve();
    }
    if (closed || signal?.aborted) return Promise.reject(new Error('redis transport closed'));
    return new Promise<void>((resolve, reject) => {
      const detach = (event: string, fn: (...args: unknown[]) => void) => {
        if (typeof client.off === 'function') client.off(event, fn);
        else if (typeof client.removeListener === 'function') client.removeListener(event, fn);
      };
      const cleanup = () => {
        clearTimeout(timer);
        detach('ready', onReady);
        detach('error', onError);
        detach('end', onEnd);
        signal?.removeEventListener('abort', onAbort);
      };
      const onReady = () => { cleanup(); resolve(); };
      const onError = (err: unknown) => {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err || 'redis error')));
      };
      const onEnd = () => { cleanup(); reject(new Error('redis connection ended before ready')); };
      const onAbort = () => { cleanup(); reject(new Error('redis transport closed')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error('redis ready timeout')); }, READY_TIMEOUT_MS);
      timer.unref?.();
      client.once!('ready', onReady);
      client.once!('error', onError);
      client.once!('end', onEnd);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed && !sub && !pub) void connect();
    }, RECONNECT_MS);
    reconnectTimer.unref?.();
  };

  const connect = (): Promise<void> => {
    if (closed || sub || pub) return Promise.resolve();
    if (startPromise) return startPromise;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    startAbort = ac;
    let run: Promise<void> | null = null;
    run = (async () => {
      let s: RedisPubSubClient | null = null;
      let p: RedisPubSubClient | null = null;
      try {
        const [sRes, pRes] = await Promise.allSettled([makeRedis(), makeRedis()]);
        if (sRes.status === 'fulfilled') s = sRes.value;
        if (pRes.status === 'fulfilled') p = pRes.value;
        s?.on?.('error', () => {});
        p?.on?.('error', () => {});
        if (sRes.status === 'rejected') throw sRes.reason;
        if (pRes.status === 'rejected') throw pRes.reason;
        if (!s || !p) throw new Error('redis client factory returned empty client');
        if (closed) {
          await Promise.allSettled([teardownClient(s), teardownClient(p)]);
          return;
        }
        await Promise.all([waitUntilReady(s, ac?.signal), waitUntilReady(p, ac?.signal)]);
        if (closed) {
          await Promise.allSettled([teardownClient(s), teardownClient(p)]);
          return;
        }
        s.on?.('message', (channel: unknown, payload: unknown) => {
          if (channel !== CLUSTER_CHANNEL || !listener || closed || typeof payload !== 'string') return;
          try { listener(JSON.parse(payload)); } catch { /* ignore malformed frame */ }
        });
        await s.subscribe?.(CLUSTER_CHANNEL);
        if (closed) {
          await Promise.allSettled([teardownClient(s, true), teardownClient(p)]);
          return;
        }
        sub = s;
        pub = p;
        const onEnded = () => {
          if (closed || (sub !== s && pub !== p)) return;
          sub = null;
          pub = null;
          void Promise.allSettled([teardownClient(s), teardownClient(p)]).then(() => scheduleReconnect());
        };
        s.once?.('end', onEnded);
        p.once?.('end', onEnded);
      } catch {
        await Promise.allSettled([teardownClient(s), teardownClient(p)]);
        scheduleReconnect();
      } finally {
        if (startAbort === ac) startAbort = null;
        if (startPromise === run) startPromise = null;
      }
    })();
    startPromise = run;
    return run;
  };

  return {
    kind: 'redis',
    start(onMessage: DomainValue) {
      listener = onMessage;
      void connect();
    },
    async publish(envelope: DomainValue) {
      if (closed || !pub || typeof pub.publish !== 'function') return false;
      try {
        await pub.publish(CLUSTER_CHANNEL, JSON.stringify(envelope));
        return true;
      } catch {
        return false;
      }
    },
    async close() {
      closed = true;
      listener = null;
      clearReconnect();
      startAbort?.abort();
      if (startPromise) await Promise.allSettled([startPromise]);
      clearReconnect();
      const s = sub, p = pub;
      sub = null; pub = null;
      await Promise.allSettled([
        teardownClient(s, true),
        teardownClient(p),
      ]);
    },
  };
}

export function createClusterCoordinator({
  bus,
  wsClients,
  wsCoverage,
  localCloseSockets,
  onRemoteProjectionHint = null,
  connectionString = process.env.DATABASE_URL,
  transport: customTransport = null,
  enabled = undefined,
  nodeId = deterministicNodeId(),
  heartbeatMs = 15_000,
  peerTtlMs = 45_000,
}: DomainValue = {}) {
  const deterministicHarness = Boolean((globalThis as DomainRow).__rc1Worker) || Date.name === 'LogicalDate';
  const active = enabled !== undefined
    ? Boolean(enabled)
    : Boolean(customTransport || (connectionString && !deterministicHarness));

  if (!active) {
    return {
      active: false,
      nodeId,
      onlineIds: () => [...wsClients.keys()],
      onlineAccounts: () => [...wsCoverage.values()],
      onlineCount: () => wsClients.size,
      closeAccountSockets(accountId: DomainValue, code: DomainValue, reason: DomainValue) {
        localCloseSockets?.(accountId, code, reason);
      },
      publishProjectionHint() {},
      markAgentPresence(accountId: DomainValue) {
        const p = wsCoverage.get(accountId);
        if (p) p.agent = true;
      },
      onPresenceChanged() {},
      health: () => ({
        mode: 'single',
        nodeId: nodeId.slice(0, 8),
        peers: 0,
        localOnline: wsClients.size,
        clusterOnline: wsClients.size,
      }),
      async close() {},
    };
  }

  const redisUrl = String(process.env.REDIS_URL || '').trim();
  const transport = customTransport
    || (redisUrl ? createRedisPubSubTransport(redisUrl) : createPostgresNotifyTransport(connectionString));
  const remotePeers = new Map<DomainValue, DomainValue>(); // peerId -> { seenAt, seq, totalChunks, chunks: Map<idx, Array>, accounts: Map<accountId, obj> }
  let closed = false;
  let presenceSeq = 0;
  let presenceDebounce: DomainValue = null;
  let lastBroadcastSnapshot = new Map<string, string>(); // accountId -> serialized entry for delta presence

  function prunePeers(now = Date.now()) {
    for (const [peerId, peer] of remotePeers) {
      if (now - peer.seenAt > peerTtlMs) remotePeers.delete(peerId);
    }
  }

  function sendEnvelope(body: DomainValue) {
    if (closed) return;
    void transport.publish({ v: 1, src: nodeId, ...body });
  }

  function broadcastPresenceNow() {
    if (closed) return;
    const seq = ++presenceSeq;
    const all = [...wsCoverage.values()];
    const nextSnap = new Map<string, string>();
    for (const entry of all) {
      if (entry && typeof entry.accountId === 'string') {
        nextSnap.set(entry.accountId, JSON.stringify(entry));
      }
    }
    lastBroadcastSnapshot = nextSnap;
    if (all.length === 0) {
      sendEnvelope({ kind: 'presence', seq, idx: 0, total: 1, accounts: [] });
      return;
    }
    const chunks: DomainValue[][] = [];
    let current: DomainValue[] = [];
    for (const entry of all) {
      const candidate = [...current, entry];
      const probe = { v: 1, src: nodeId, kind: 'presence', seq, idx: chunks.length, total: all.length, accounts: candidate };
      let byteLen = MAX_NOTIFY_BYTES + 1;
      try { byteLen = Buffer.byteLength(JSON.stringify(probe), 'utf8'); } catch { byteLen = MAX_NOTIFY_BYTES + 1; }
      if (current.length > 0 && (candidate.length > PRESENCE_CHUNK_SIZE || byteLen > MAX_NOTIFY_BYTES)) {
        chunks.push(current);
        current = [entry];
      } else {
        current = candidate;
      }
    }
    if (current.length > 0) chunks.push(current);
    const total = chunks.length;
    for (let i = 0; i < total; i++) {
      sendEnvelope({ kind: 'presence', seq, idx: i, total, accounts: chunks[i] });
    }
  }

  // Wave 35 (#46): Publish compact presence deltas (HSET/HDEL style) on connect/disconnect instead of
  // re-serializing the entire online roster on every socket transition; full chunks still reconcile on heartbeat.
  function broadcastPresenceDeltaNow() {
    if (closed) return;
    if (lastBroadcastSnapshot.size === 0 && wsCoverage.size > PRESENCE_CHUNK_SIZE) {
      broadcastPresenceNow();
      return;
    }
    const added: DomainValue[] = [];
    const removed: string[] = [];
    const nextSnap = new Map<string, string>();
    for (const entry of wsCoverage.values()) {
      if (!entry || typeof entry.accountId !== 'string') continue;
      const sig = JSON.stringify(entry);
      nextSnap.set(entry.accountId, sig);
      if (lastBroadcastSnapshot.get(entry.accountId) !== sig) added.push(entry);
    }
    for (const prevId of lastBroadcastSnapshot.keys()) {
      if (!nextSnap.has(prevId)) removed.push(prevId);
    }
    if (!added.length && !removed.length) return;
    if (added.length > PRESENCE_CHUNK_SIZE || removed.length > PRESENCE_CHUNK_SIZE * 2) {
      broadcastPresenceNow();
      return;
    }
    const nextSeq = presenceSeq + 1;
    const envelope = { v: 1, src: nodeId, kind: 'presence_delta', seq: nextSeq, added, removed };
    let payloadBytes = MAX_NOTIFY_BYTES + 1;
    try {
      payloadBytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    } catch {
      payloadBytes = MAX_NOTIFY_BYTES + 1;
    }
    if (payloadBytes > MAX_NOTIFY_BYTES) {
      broadcastPresenceNow();
      return;
    }
    presenceSeq = nextSeq;
    lastBroadcastSnapshot = nextSnap;
    void Promise.resolve(transport.publish(envelope)).then((published) => {
      if (published === false && !closed) {
        broadcastPresenceNow();
      }
    }).catch(() => {});
  }

  function schedulePresenceBroadcast() {
    if (closed || presenceDebounce) return;
    presenceDebounce = setTimeout(() => {
      presenceDebounce = null;
      broadcastPresenceDeltaNow();
    }, 25);
    presenceDebounce.unref?.();
  }

  function handleMessage(msg: DomainValue) {
    if (closed || !msg || msg.v !== 1 || typeof msg.src !== 'string' || msg.src === nodeId) return;
    const now = Date.now();
    if (msg.kind === 'bye') {
      remotePeers.delete(msg.src);
      return;
    }
    let peer = remotePeers.get(msg.src);
    if (!peer) {
      peer = { seenAt: now, seq: 0, totalChunks: 0, chunks: new Map(), accounts: new Map() };
      remotePeers.set(msg.src, peer);
    } else {
      peer.seenAt = now;
    }

    if (msg.kind === 'bus' && typeof msg.ch === 'string' && msg.ev && typeof msg.ev === 'object') {
      const clone = Array.isArray(msg.ev) ? [...msg.ev] : { ...msg.ev };
      Object.defineProperty(clone, REMOTE_BUS_EVENT, { value: true, enumerable: false });
      try {
        if (busState) busState.origEmit(msg.ch, clone);
        else bus?.emit(msg.ch, clone);
      } catch {
      }
      return;
    }

    if (msg.kind === 'close_ws' && typeof msg.accountId === 'string') {
      localCloseSockets?.(msg.accountId, msg.code, msg.reason);
      return;
    }

    if (msg.kind === 'proj_hint' && Array.isArray(msg.recipients)) {
      onRemoteProjectionHint?.(msg.recipients.filter((id: DomainValue) => typeof id === 'string'));
      return;
    }

    if (msg.kind === 'flag_agent' && typeof msg.accountId === 'string') {
      const local = wsCoverage.get(msg.accountId);
      if (local) {
        local.agent = true;
        schedulePresenceBroadcast();
      }
      for (const p of remotePeers.values()) {
        const hit = p.accounts.get(msg.accountId);
        if (hit) hit.agent = true;
      }
      return;
    }

    if (msg.kind === 'presence_delta' && Number.isInteger(msg.seq)) {
      if (msg.seq < peer.seq) return;
      peer.seq = msg.seq;
      peer.chunks.clear();
      peer.totalChunks = 0;
      if (Array.isArray(msg.added)) {
        for (const entry of msg.added) {
          if (entry && typeof entry.accountId === 'string') peer.accounts.set(entry.accountId, entry);
        }
      }
      if (Array.isArray(msg.removed)) {
        for (const id of msg.removed) {
          if (typeof id === 'string') peer.accounts.delete(id);
        }
      }
      return;
    }

    if (msg.kind === 'presence' && Array.isArray(msg.accounts) && Number.isInteger(msg.seq)) {
      const total = Math.max(1, Number(msg.total) || 1);
      const idx = Math.max(0, Number(msg.idx) || 0);
      if (msg.seq > peer.seq) {
        peer.seq = msg.seq;
        peer.totalChunks = total;
        peer.chunks.clear();
      }
      if (msg.seq < peer.seq) return;
      peer.chunks.set(idx, msg.accounts);
      if (peer.chunks.size >= peer.totalChunks) {
        const rebuilt = new Map<DomainValue, DomainValue>();
        for (let i = 0; i < peer.totalChunks; i++) {
          for (const entry of peer.chunks.get(i) || []) {
            if (entry && typeof entry.accountId === 'string') {
              rebuilt.set(entry.accountId, entry);
            }
          }
        }
        peer.accounts = rebuilt;
        peer.chunks.clear();
      }
    }
  }

  const internal = {
    forwardBusEvent(channel: DomainValue, payload: DomainValue) {
      if (closed || !payload || typeof payload !== 'object') return;
      sendEnvelope({ kind: 'bus', ch: channel, ev: payload });
    },
  };

  const busState = attachBusCoordinator(bus, internal);
  transport.start(handleMessage);
  broadcastPresenceNow();

  const hbTimer = setInterval(() => {
    prunePeers();
    broadcastPresenceNow();
  }, heartbeatMs);
  hbTimer.unref?.();

  function onlineIds() {
    prunePeers();
    if (remotePeers.size === 0) return [...wsClients.keys()];
    const set = new Set(wsClients.keys());
    for (const peer of remotePeers.values()) {
      for (const accountId of peer.accounts.keys()) set.add(accountId);
    }
    return [...set];
  }

  function onlineAccounts() {
    prunePeers();
    if (remotePeers.size === 0) return [...wsCoverage.values()];
    const merged = new Map(wsCoverage);
    for (const peer of remotePeers.values()) {
      for (const [accountId, info] of peer.accounts) {
        if (!merged.has(accountId)) merged.set(accountId, info);
      }
    }
    return [...merged.values()];
  }

  function onlineCount() {
    prunePeers();
    if (remotePeers.size === 0) return wsClients.size;
    return onlineIds().length;
  }

  return {
    active: true,
    nodeId,
    onlineIds,
    onlineAccounts,
    onlineCount,
    closeAccountSockets(accountId: DomainValue, code: DomainValue, reason: DomainValue) {
      localCloseSockets?.(accountId, code, reason);
      if (accountId) sendEnvelope({ kind: 'close_ws', accountId: String(accountId), code, reason });
    },
    publishProjectionHint(recipients: DomainValue) {
      if (!Array.isArray(recipients) || recipients.length === 0) return;
      for (let i = 0; i < recipients.length; i += 64) {
        sendEnvelope({ kind: 'proj_hint', recipients: recipients.slice(i, i + 64) });
      }
    },
    markAgentPresence(accountId: DomainValue) {
      const p = wsCoverage.get(accountId);
      if (p) p.agent = true;
      if (accountId) sendEnvelope({ kind: 'flag_agent', accountId: String(accountId) });
      if (p) schedulePresenceBroadcast();
    },
    onPresenceChanged() {
      schedulePresenceBroadcast();
    },
    health() {
      prunePeers();
      return {
        mode: customTransport ? 'custom' : (transport.kind === 'redis' ? 'redis' : 'postgres-notify'),
        nodeId: nodeId.slice(0, 8),
        peers: remotePeers.size,
        localOnline: wsClients.size,
        clusterOnline: onlineCount(),
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(hbTimer);
      if (presenceDebounce) {
        clearTimeout(presenceDebounce);
        presenceDebounce = null;
      }
      detachBusCoordinator(bus, internal);
      try {
        await transport.publish({ v: 1, src: nodeId, kind: 'bye' });
      } catch {}
      await transport.close();
      remotePeers.clear();
    },
  };
}
