import type { DbPool, DomainValue, Queryable } from './types.ts';
// One bounded worker cycle. It observes final receipts before planning another action, and
import { liquidityKeeperConfig, makeLiquidityKeeperClients, runLiquidityKeeper } from './liquiditykeeper.ts';
import { bookConfirmedLiquidityAction } from './liquidityaccounting.ts';
import { buildLiquidityPlanningContext, ensureDailyBondOffering } from './liquiditypolicy.ts';
import { drainLiquidityQueue } from './liquidityqueue.ts';

export async function runLiquidityAutomationCycle(pool: DbPool, { config, clients, dryRun = false }: DomainValue = {}) {
  try {
  config ||= liquidityKeeperConfig();
  if (!config.enabled) return { state: 'disabled', reason: config.reason, alert: false };
  clients ||= makeLiquidityKeeperClients(config, { signing: !dryRun });
  let indexed: DomainValue = null;
  if (!dryRun) {
    const { syncLiquidityReceipts } = await import('./liquidityindexer.ts');
    indexed = await syncLiquidityReceipts(pool, { manifest: config.manifest, clients,
      startBlock: config.manifest.indexing.startL2Block, maxBlocks: config.manifest.indexing.maxBlocks });
    if (indexed?.alert) return { state: 'blocked', reason: 'liquidity_receipt_indexing_held', alert: true, indexed };
    if (!indexed?.caughtUp) return { state: 'indexing', reason: 'liquidity_receipt_backlog', alert: false, indexed };
  }
  let queue: DomainValue = null;
  const result = await runLiquidityKeeper(pool, { config, clients, dryRun,
    onConfirmed: bookConfirmedLiquidityAction,
    planningContext: async (db: Queryable, manifest: DomainValue, snapshot: DomainValue) => {
      if (!dryRun) {
        queue = await drainLiquidityQueue(db, { manifest, clients, indexed, keeperResult: { state: 'idle', alert: false } });
        if (queue.alert) throw Object.assign(new Error(queue.reason), { keeperCode: queue.reason });
      }
      return buildLiquidityPlanningContext(db, manifest, snapshot, { persist: !dryRun });
    } });
  const offering = dryRun || result.alert ? null : await ensureDailyBondOffering(pool, { config });
  return { ...result, indexed, queue, offering };
  } catch (error: DomainValue) {
    return { state: 'blocked', reason: error.keeperCode || 'liquidity_automation_unavailable', alert: true };
  }
}
