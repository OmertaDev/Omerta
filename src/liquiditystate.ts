import type { DomainValue } from './types.ts';
// Process-local read model, refreshed from the durable, deployment-bound keeper observation.
let current: DomainValue = null;
export function setLiquidityObservation(value: DomainValue) { current = value ? { ...value } : null; }
export function automaticLiquidityPhase(now = Date.now()) {
  if (!current || current.expiresAt <= now || current.observedAt > now) return 'oracle_warmup';
  return current.phase;
}
