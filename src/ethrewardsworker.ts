import type { DbPool, DomainValue } from './types.ts';
// Existing-worker native ETH upkeep clock. Public policy is checked before any credential/client.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {validateMarketV2Manifest,makeMarketV2Clients,runMarketV2,approvedManifestTargets} from './marketv2keeper.ts';
import {withKeeperAddressMutex,KEEPER_PUBLIC_STATES,KEEPER_PUBLIC_CODES} from './keepertransactions.ts';
import {alertDrift} from './invariants.ts';
import {reportUnhandledError} from './observability.ts';
import {marketV2WorkerConfig} from './marketv2worker.ts';
const INTERVAL_MS=60000;
export const ETH_REWARDS_HEALTH_WARN_SECONDS = 48 * 3600;
export const ETH_REWARDS_HEALTH_CRIT_SECONDS = 24 * 3600;
export const HEALTH_LEASE_ALERT_REMINDER_MS = 4 * 3600 * 1000;
const HEALTH_LEASE_ABI = [
  { name: 'healthValidUntil', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint64' }] },
  {
    name: 'policy',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      {
        name: '',
        type: 'tuple',
        components: [
          { name: 'maxOmrPerCall', type: 'uint256' },
          { name: 'maxOmrPerDay', type: 'uint256' },
          { name: 'maxNativePerCall', type: 'uint256' },
          { name: 'maxNativePerDay', type: 'uint256' },
          { name: 'maxSlippageBps', type: 'uint16' },
          { name: 'maxStressBps', type: 'uint16' },
          { name: 'maxMarketAge', type: 'uint64' },
          { name: 'maxDeadlineDelay', type: 'uint64' },
          { name: 'maxHealthLease', type: 'uint64' },
          { name: 'recoveryGrace', type: 'uint64' },
        ],
      },
    ],
  },
] as const;

export interface HealthLeaseWatchResult {
  checked: boolean;
  status: 'ok' | 'warn_48h' | 'crit_24h' | 'expired' | 'unconfigured' | 'read_error';
  alert: boolean;
  remainingSeconds: number | null;
  healthValidUntil: string | null;
  maxHealthLeaseSeconds?: number | null;
}

export function evaluateHealthLease(
  healthValidUntilSec: number,
  nowSec = Math.floor(Date.now() / 1000),
  maxHealthLeaseSec?: number | null,
): HealthLeaseWatchResult {
  const leaseCap = maxHealthLeaseSec != null && Number.isFinite(maxHealthLeaseSec) && maxHealthLeaseSec > 0
    ? Math.floor(maxHealthLeaseSec)
    : null;
  if (!Number.isFinite(healthValidUntilSec) || healthValidUntilSec <= 0) {
    return { checked: true, status: 'expired', alert: true, remainingSeconds: 0, healthValidUntil: null, ...(leaseCap ? { maxHealthLeaseSeconds: leaseCap } : {}) };
  }
  const remaining = Math.floor(healthValidUntilSec - nowSec);
  const iso = new Date(healthValidUntilSec * 1000).toISOString();
  if (remaining <= 0) {
    return { checked: true, status: 'expired', alert: true, remainingSeconds: 0, healthValidUntil: iso, ...(leaseCap ? { maxHealthLeaseSeconds: leaseCap } : {}) };
  }
  // Scale thresholds proportionally for shorter lease policies (e.g. 1h–72h); preserve 48h/24h for >=72h leases.
  const useScaled = leaseCap != null && leaseCap < 72 * 3600;
  const critSec = useScaled ? Math.max(1, Math.min(ETH_REWARDS_HEALTH_CRIT_SECONDS, Math.floor(leaseCap * 0.15))) : ETH_REWARDS_HEALTH_CRIT_SECONDS;
  const warnSec = useScaled ? Math.max(critSec + 1, Math.min(ETH_REWARDS_HEALTH_WARN_SECONDS, Math.floor(leaseCap * 0.33))) : ETH_REWARDS_HEALTH_WARN_SECONDS;
  if (remaining <= critSec) {
    return { checked: true, status: 'crit_24h', alert: true, remainingSeconds: remaining, healthValidUntil: iso, ...(leaseCap ? { maxHealthLeaseSeconds: leaseCap } : {}) };
  }
  if (remaining <= warnSec) {
    return { checked: true, status: 'warn_48h', alert: true, remainingSeconds: remaining, healthValidUntil: iso, ...(leaseCap ? { maxHealthLeaseSeconds: leaseCap } : {}) };
  }
  return { checked: true, status: 'ok', alert: false, remainingSeconds: remaining, healthValidUntil: iso, ...(leaseCap ? { maxHealthLeaseSeconds: leaseCap } : {}) };
}

export async function checkEthRewardsHealthLease(
  manifest: { contracts?: Record<string, { address?: string; artifact?: string }> } | null | undefined,
  clients: { publicClient?: unknown } | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<HealthLeaseWatchResult> {
  const entry = Object.values(manifest?.contracts || {}).find((c) => c?.artifact === 'OmertaEthRewardsV2' && c?.address);
  const pub = clients?.publicClient as { readContract?: (args: { address: string; abi: typeof HEALTH_LEASE_ABI; functionName: 'healthValidUntil' | 'policy' }) => Promise<unknown> } | undefined;
  if (!entry?.address || typeof pub?.readContract !== 'function') {
    return { checked: false, status: 'unconfigured', alert: false, remainingSeconds: null, healthValidUntil: null };
  }
  try {
    const [raw, policyRaw] = await Promise.all([
      pub.readContract({ address: entry.address, abi: HEALTH_LEASE_ABI, functionName: 'healthValidUntil' }),
      pub.readContract({ address: entry.address, abi: HEALTH_LEASE_ABI, functionName: 'policy' }).catch(() => null),
    ]);
    const policyObj = policyRaw as Record<string, unknown> | unknown[] | null;
    const maxLeaseRaw = policyObj
      ? (Array.isArray(policyObj) ? policyObj[8] : (policyObj as Record<string, unknown>).maxHealthLease)
      : null;
    const maxLeaseSec = maxLeaseRaw != null && Number.isFinite(Number(maxLeaseRaw)) && Number(maxLeaseRaw) > 0
      ? Number(maxLeaseRaw)
      : null;
    return evaluateHealthLease(Number(raw), nowSec, maxLeaseSec);
  } catch {
    return { checked: false, status: 'read_error', alert: false, remainingSeconds: null, healthValidUntil: null };
  }
}

const problem=(code: DomainValue)=>Object.assign(Error(code),{keeperCode:code});
const publicCodes=new Set([...KEEPER_PUBLIC_CODES,'disabled','eth_manifest_disabled','eth_manifest_required','eth_manifest_sha_required','eth_manifest_unavailable',
  'eth_manifest_sha_mismatch','eth_manifest_invalid','eth_manifest_domain_mismatch','rpc_required','keeper_key_required',
  'runtime_mismatch','snapshot_reorg','stale_block']);
const publicStates=new Set([...KEEPER_PUBLIC_STATES,'disabled','busy','broadcast','planned','pending']);
const safeCode=(code: DomainValue)=>publicCodes.has(code)?code:'eth_upkeep_unavailable';

export function ethRewardsAutomationEnabled(){return process.env.ETH_REWARDS_AUTOMATION_ENABLED==='on';}

export function ethRewardsWorkerConfig({readFile=fs.readFileSync}: DomainValue={}){
  if(!ethRewardsAutomationEnabled())return{enabled:false,reason:'disabled'};
  const file=process.env.ETH_REWARDS_MANIFEST_PATH,expected: DomainValue=process.env.ETH_REWARDS_MANIFEST_SHA256;
  if(typeof file!=='string'||!file.trim())throw problem('eth_manifest_required');
  if(!/^[a-f\d]{64}$/i.test(expected||''))throw problem('eth_manifest_sha_required');
  let bytes: DomainValue;
  try{bytes=readFile(file);}catch{throw problem('eth_manifest_unavailable');}
  if(createHash('sha256').update(bytes).digest('hex')!==expected.toLowerCase())throw problem('eth_manifest_sha_mismatch');
  let manifest: DomainValue;
  try{manifest=validateMarketV2Manifest(JSON.parse(bytes.toString()));}catch{throw problem('eth_manifest_invalid');}
  const ethJobs=manifest.jobs.filter((j: {kind?: string})=>typeof j.kind==='string'&&j.kind.startsWith('eth_'));
  if(![1,4663,57073].includes(manifest.chainId)||!ethJobs.length)throw problem('eth_manifest_domain_mismatch');
  if(!manifest.ethAutomation?.enabled||!manifest.ethAutomation?.productionEnabled)return{enabled:false,reason:'eth_manifest_disabled'};
  if(!/^postgres(?:ql)?:\/\//.test(process.env.DATABASE_URL||''))throw problem('postgres_required');
  return{enabled:true,manifest:{...manifest,jobs:ethJobs}};
}

export function ethRewardsWorkerCredentials(){
  return{rpcUrl:process.env.MARKET_V2_RPC_URL,privateKey:process.env.ETH_REWARDS_KEEPER_KEY||process.env.MARKET_V2_KEEPER_KEY};
}

export function createEthRewardsWorker(pool: DbPool,{enabled=ethRewardsAutomationEnabled,config=ethRewardsWorkerConfig,
  peerConfig=marketV2WorkerConfig,credentials=ethRewardsWorkerCredentials,makeClients=makeMarketV2Clients,run=runMarketV2,
  postgres=()=>true,schedule=setInterval,cancel=clearInterval,now=Date.now,report}: DomainValue={}){
  const emitReport=report??((summary: DomainValue)=>{
    console[summary.alert?'error':'log']('native ETH upkeep',summary);
    if(summary?.alert){
      void alertDrift(pool,[{
        name:`eth_rewards_keeper:${String(summary.state||'blocked')}`,
        reason:String(summary.reason||'alert'),
        note:JSON.stringify(summary),
      }],'eth-rewards').catch(()=>{});
      reportUnhandledError(new Error(`eth_rewards_keeper:${String(summary.state)}:${String(summary.reason||'alert')}`),{
        service:'omerta-worker',surface:'eth-rewards-worker',job:String(summary.state||'blocked'),
      });
    }
  });
  let inFlight=false,activeTick: Promise<unknown> | null=null,timer: DomainValue=null,lastNotice: DomainValue=null,stopped=false;
  let lastLeaseAlertStatus: string | null = null;
  let lastLeaseAlertAt = 0;
  const publish=(value: DomainValue)=>{
    const summary={state:publicStates.has(value?.state)?value.state:'blocked',reason:value?.reason?safeCode(value.reason):null,alert:Boolean(value?.alert)};
    const notice=JSON.stringify(summary);
    if(notice!==lastNotice){lastNotice=notice;try{emitReport(summary);}catch{/* Logging cannot strand the scheduler. */}}
    return summary;
  };
  const sharedPeerTargets=(manifest: {chainId?: number; keeper?: string})=>{
    try{
      const peer=peerConfig();
      if(!peer?.enabled||!peer.manifest)return null;
      if(peer.manifest.chainId!==manifest.chainId||peer.manifest.keeper!==manifest.keeper)return null;
      const targets=approvedManifestTargets(peer.manifest);
      return Object.keys(targets).length?targets:null;
    }catch{return null;}
  };
  const tick=async()=>{
    if(inFlight)return{state:'busy',reason:null,alert:false};
    if(stopped)return{state:'disabled',reason:'disabled',alert:false};
    inFlight=true;
    const work=(async()=>{
      try{
        const current=config();
        if(!current.enabled)return publish({state:'disabled',reason:current.reason,alert:false});
        if(!pool||typeof pool.query!=='function'||typeof pool.connect!=='function'||!postgres())throw problem('postgres_required');
        const access=credentials();
        const clients=makeClients(current.manifest,{rpcUrl:access.rpcUrl,privateKey:access.privateKey,signing:true});
        const nowMs = Number(now());
        const lease = await checkEthRewardsHealthLease(current.manifest, clients, Math.floor(nowMs / 1000));
        if (lease.checked) {
          if (!lease.alert) {
            lastLeaseAlertStatus = null;
            lastLeaseAlertAt = 0;
          } else if (lease.status !== lastLeaseAlertStatus || (nowMs - lastLeaseAlertAt) >= HEALTH_LEASE_ALERT_REMINDER_MS) {
            lastLeaseAlertStatus = lease.status;
            lastLeaseAlertAt = nowMs;
            try {
              emitReport({
                state: 'health_lease',
                reason: lease.status,
                remainingSeconds: lease.remainingSeconds,
                healthValidUntil: lease.healthValidUntil,
                alert: true,
              });
            } catch { /* Watchdog log failure cannot block upkeep. */ }
          }
        }
        const peerTargets=sharedPeerTargets(current.manifest);
        const runOpts=peerTargets?{dryRun:false,extraAllowedTargets:peerTargets}:{dryRun:false};
        const mutexKey=`${current.manifest.chainId}:${String(current.manifest.keeper||'').toLowerCase()}`;
        return publish(await withKeeperAddressMutex(mutexKey,()=>run(pool,current.manifest,clients,runOpts)));
      }catch(error: DomainValue){return publish({state:'blocked',reason:safeCode(error?.keeperCode),alert:true});}
      finally{inFlight=false;activeTick=null;}
    })();
    activeTick=work;
    return work;
  };
  const start=()=>{
    if(timer!==null)return{state:'scheduled',intervalMs:INTERVAL_MS};
    if(!enabled())return publish({state:'disabled',reason:'disabled',alert:false});
    stopped=false;
    timer=schedule(()=>{void tick();},INTERVAL_MS);
    timer?.unref?.();
    void tick();
    return{state:'scheduled',intervalMs:INTERVAL_MS};
  };
  const stop=()=>{stopped=true;if(timer!==null)cancel(timer);timer=null;};
  const drain=async()=>{stop();if(activeTick)await activeTick.catch(()=>{});};
  return{tick,start,stop,drain};
}

const activeEthRewardsWorkers=new Set<ReturnType<typeof createEthRewardsWorker>>();

export function startEthRewardsWorker(pool: DbPool,dependencies?: DomainValue){
  const controller=createEthRewardsWorker(pool,dependencies);
  const origStop=controller.stop;
  controller.stop=()=>{activeEthRewardsWorkers.delete(controller);origStop();};
  activeEthRewardsWorkers.add(controller);
  controller.start();
  return controller;
}

export async function stopEthRewardsWorkers(){
  const workers=[...activeEthRewardsWorkers];
  activeEthRewardsWorkers.clear();
  for(const w of workers)w.stop();
  await Promise.allSettled(workers.map(w=>w.drain()));
}
