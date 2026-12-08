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
      if (closed || pubQueueDepth >= MAX_PUB_QUEUE) return Promise.resolve(false);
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

  const transport = customTransport || createPostgresNotifyTransport(connectionString);
  const remotePeers = new Map<DomainValue, DomainValue>(); // peerId -> { seenAt, seq, totalChunks, chunks: Map<idx, Array>, accounts: Map<accountId, obj> }
  let closed = false;
  let presenceSeq = 0;
  let presenceDebounce: DomainValue = null;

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
    if (all.length === 0) {
      sendEnvelope({ kind: 'presence', seq, idx: 0, total: 1, accounts: [] });
      return;
    }
    const total = Math.ceil(all.length / PRESENCE_CHUNK_SIZE);
    for (let i = 0; i < total; i++) {
      const slice = all.slice(i * PRESENCE_CHUNK_SIZE, (i + 1) * PRESENCE_CHUNK_SIZE);
      sendEnvelope({ kind: 'presence', seq, idx: i, total, accounts: slice });
    }
  }

  function schedulePresenceBroadcast() {
    if (closed || presenceDebounce) return;
    presenceDebounce = setTimeout(() => {
      presenceDebounce = null;
      broadcastPresenceNow();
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
        mode: customTransport ? 'custom' : 'postgres-notify',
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
