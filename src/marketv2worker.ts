import type { DbPool } from './types.ts';
// Market V2 core upkeep scheduler (lp_regenerate, manager_claim, hook_claim, funding_flush,
// lp_collect/claim/finalize/deploy/recover, turf_checkpoint, bond_proceeds, arb_claim, refresh).
// Dormant unless MARKET_V2_AUTOMATION_ENABLED=on with a SHA-256 verified manifest.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { validateMarketV2Manifest, makeMarketV2Clients, runMarketV2, approvedManifestTargets } from './marketv2keeper.ts';
import { withKeeperAddressMutex, KEEPER_PUBLIC_STATES, KEEPER_PUBLIC_CODES } from './keepertransactions.ts';
import { alertDrift } from './invariants.ts';
import { reportUnhandledError } from './observability.ts';
import {
  checkEthRewardsHealthLease,
  ethRewardsAutomationEnabled,
  ethRewardsWorkerConfig,
  HEALTH_LEASE_ALERT_REMINDER_MS,
  stopEthRewardsWorkers,
} from './ethrewardsworker.ts';

const INTERVAL_MS = 60_000;

interface KeeperError extends Error {
  keeperCode?: string;
}

const problem = (code: string): KeeperError => Object.assign(new Error(code), { keeperCode: code });

const PUBLIC_CODES = new Set([
  ...KEEPER_PUBLIC_CODES,
  'disabled', 'market_v2_manifest_required', 'market_v2_manifest_sha_required',
  'market_v2_manifest_unavailable', 'market_v2_manifest_sha_mismatch', 'market_v2_manifest_invalid',
  'market_v2_manifest_no_core_jobs', 'rpc_required', 'keeper_key_required',
  'runtime_mismatch', 'snapshot_reorg', 'stale_block',
]);

const PUBLIC_STATES = new Set([
  ...KEEPER_PUBLIC_STATES,
  'disabled', 'busy', 'broadcast', 'planned', 'pending',
]);

const safeCode = (code: unknown) => (typeof code === 'string' && PUBLIC_CODES.has(code) ? code : 'market_v2_upkeep_unavailable');

export function marketV2AutomationEnabled(): boolean {
  return process.env.MARKET_V2_AUTOMATION_ENABLED === 'on';
}

export function marketV2WorkerConfig(opts: { readFile?: (p: string) => Buffer } = {}) {
  const readFile = opts.readFile ?? fs.readFileSync;
  if (!marketV2AutomationEnabled()) return { enabled: false as const, reason: 'disabled' };
  const file = process.env.MARKET_V2_MANIFEST_PATH;
  const expected = process.env.MARKET_V2_MANIFEST_SHA256;
  if (typeof file !== 'string' || !file.trim()) throw problem('market_v2_manifest_required');
  if (!/^[a-f\d]{64}$/i.test(expected || '')) throw problem('market_v2_manifest_sha_required');
  let bytes: Buffer;
  try { bytes = readFile(file); } catch { throw problem('market_v2_manifest_unavailable'); }
  if (createHash('sha256').update(bytes).digest('hex') !== expected!.toLowerCase()) {
    throw problem('market_v2_manifest_sha_mismatch');
  }
  let manifest: ReturnType<typeof validateMarketV2Manifest>;
  try { manifest = validateMarketV2Manifest(JSON.parse(bytes.toString())); } catch { throw problem('market_v2_manifest_invalid'); }
  const coreJobs = (manifest.jobs || []).filter((j: { kind?: string }) => typeof j.kind === 'string' && !j.kind.startsWith('eth_'));
  if (!coreJobs.length) throw problem('market_v2_manifest_no_core_jobs');
  if (!/^postgres(?:ql)?:\/\//.test(process.env.DATABASE_URL || '')) throw problem('postgres_required');
  const filteredManifest = process.env.ETH_REWARDS_AUTOMATION_ENABLED === 'on'
    ? { ...manifest, jobs: coreJobs }
    : manifest;
  return { enabled: true as const, manifest: filteredManifest };
}

export function marketV2WorkerCredentials() {
  return {
    rpcUrl: process.env.MARKET_V2_RPC_URL,
    privateKey: process.env.MARKET_V2_KEEPER_KEY,
  };
}

interface WorkerDeps {
  enabled?: () => boolean;
  ethAutomationEnabled?: () => boolean;
  config?: () => ReturnType<typeof marketV2WorkerConfig>;
  peerConfig?: () => ReturnType<typeof ethRewardsWorkerConfig>;
  credentials?: () => { rpcUrl?: string; privateKey?: string };
  makeClients?: typeof makeMarketV2Clients;
  run?: typeof runMarketV2;
  postgres?: () => boolean;
  schedule?: typeof setInterval;
  cancel?: typeof clearInterval;
  now?: () => number;
  report?: (summary: Record<string, unknown>) => void;
}

export function createMarketV2KeeperWorker(pool: DbPool, deps: WorkerDeps = {}) {
  const enabled = deps.enabled ?? marketV2AutomationEnabled;
  const ethEnabled = deps.ethAutomationEnabled ?? ethRewardsAutomationEnabled;
  const config = deps.config ?? marketV2WorkerConfig;
  const peerConfig = deps.peerConfig ?? ethRewardsWorkerConfig;
  const credentials = deps.credentials ?? marketV2WorkerCredentials;
  const makeClients = deps.makeClients ?? makeMarketV2Clients;
  const run = deps.run ?? runMarketV2;
  const postgres = deps.postgres ?? (() => true);
  const schedule = deps.schedule ?? setInterval;
  const cancel = deps.cancel ?? clearInterval;
  const now = deps.now ?? Date.now;
  const report = deps.report ?? ((summary) => {
    console[summary.alert ? 'error' : 'log']('market v2 upkeep', summary);
    if (summary?.alert) {
      void alertDrift(pool, [{
        name: `market_v2_keeper:${String(summary.state || 'blocked')}`,
        reason: String(summary.reason || 'alert'),
        note: JSON.stringify(summary),
      }], 'market-v2').catch(() => {});
      reportUnhandledError(new Error(`market_v2_keeper:${String(summary.state)}:${String(summary.reason || 'alert')}`), {
        service: 'omerta-worker',
        surface: 'market-v2-worker',
        job: String(summary.state || 'blocked'),
      });
    }
  });

  let inFlight = false;
  let activeTick: Promise<unknown> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastNotice: string | null = null;
  let lastLeaseAlertStatus: string | null = null;
  let lastLeaseAlertAt = 0;
  let stopped = false;

  const publish = (value: { state?: string; reason?: string | null; alert?: boolean } | null | undefined) => {
    const summary = {
      state: value?.state && PUBLIC_STATES.has(value.state) ? value.state : 'blocked',
      reason: value?.reason ? safeCode(value.reason) : null,
      alert: Boolean(value?.alert),
    };
    const notice = JSON.stringify(summary);
    if (notice !== lastNotice) {
      lastNotice = notice;
      try { report(summary); } catch { /* logging must not strand scheduler */ }
    }
    return summary;
  };

  const sharedPeerTargets = (manifest: { chainId?: number; keeper?: string }) => {
    try {
      const peer = peerConfig();
      if (!peer?.enabled || !peer.manifest) return null;
      if (peer.manifest.chainId !== manifest.chainId || peer.manifest.keeper !== manifest.keeper) return null;
      const targets = approvedManifestTargets(peer.manifest);
      return Object.keys(targets).length ? targets : null;
    } catch {
      return null;
    }
  };

  const tick = async () => {
    if (inFlight) return { state: 'busy', reason: null, alert: false };
    if (stopped) return { state: 'disabled', reason: 'disabled', alert: false };
    inFlight = true;
    const work = (async () => {
      try {
        const current = config();
        if (!current.enabled) return publish({ state: 'disabled', reason: current.reason, alert: false });
        if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function' || !postgres()) {
          throw problem('postgres_required');
        }
        const access = credentials();
        const clients = makeClients(current.manifest, {
          rpcUrl: access.rpcUrl,
          privateKey: access.privateKey,
          signing: true,
        });
        if (!ethEnabled()) {
          const nowMs = now();
          const lease = await checkEthRewardsHealthLease(current.manifest, clients, Math.floor(nowMs / 1000));
          if (lease.checked) {
            if (!lease.alert) {
              lastLeaseAlertStatus = null;
              lastLeaseAlertAt = 0;
            } else if (lease.status !== lastLeaseAlertStatus || (nowMs - lastLeaseAlertAt) >= HEALTH_LEASE_ALERT_REMINDER_MS) {
              lastLeaseAlertStatus = lease.status;
              lastLeaseAlertAt = nowMs;
              try {
                report({
                  state: 'health_lease',
                  reason: lease.status,
                  remainingSeconds: lease.remainingSeconds,
                  healthValidUntil: lease.healthValidUntil,
                  alert: true,
                });
              } catch { /* non-fatal */ }
            }
          }
        }
        const peerTargets = sharedPeerTargets(current.manifest);
        const runOpts = peerTargets ? { dryRun: false, extraAllowedTargets: peerTargets } : { dryRun: false };
        const mutexKey = `${current.manifest.chainId}:${String(current.manifest.keeper || '').toLowerCase()}`;
        const res = await withKeeperAddressMutex(mutexKey, () => run(pool, current.manifest, clients, runOpts)) as { state?: string; reason?: string; alert?: boolean };
        return publish(res);
      } catch (error) {
        const code = (error as KeeperError | undefined)?.keeperCode;
        return publish({ state: 'blocked', reason: safeCode(code), alert: true });
      } finally {
        inFlight = false;
        activeTick = null;
      }
    })();
    activeTick = work;
    return work;
  };

  const start = () => {
    if (timer !== null) return { state: 'scheduled', intervalMs: INTERVAL_MS };
    if (!enabled()) return publish({ state: 'disabled', reason: 'disabled', alert: false });
    stopped = false;
    timer = schedule(() => { void tick(); }, INTERVAL_MS);
    timer?.unref?.();
    void tick();
    return { state: 'scheduled', intervalMs: INTERVAL_MS };
  };

  const stop = () => {
    stopped = true;
    if (timer !== null) cancel(timer);
    timer = null;
  };

  const drain = async () => {
    stop();
    if (activeTick) await activeTick.catch(() => {});
  };

  return { tick, start, stop, drain };
}

const activeMarketV2Workers = new Set<ReturnType<typeof createMarketV2KeeperWorker>>();

export function startMarketV2KeeperWorker(pool: DbPool, deps?: WorkerDeps) {
  const controller = createMarketV2KeeperWorker(pool, deps);
  const origStop = controller.stop;
  controller.stop = () => {
    activeMarketV2Workers.delete(controller);
    origStop();
  };
  activeMarketV2Workers.add(controller);
  controller.start();
  return controller;
}

export async function stopMarketV2Workers() {
  const workers = [...activeMarketV2Workers];
  activeMarketV2Workers.clear();
  for (const w of workers) w.stop();
  await Promise.allSettled([
    stopEthRewardsWorkers(),
    ...workers.map((w) => w.drain()),
  ]);
}
