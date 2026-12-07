import type { DomainValue } from './types.ts';
// A TTL + single-flight memo for SERVER-WIDE reads — boards whose answer is identical for every
export function memo(compute: DomainValue, ttlMs: DomainValue) {
  let at = 0, value: DomainValue = null, inFlight: DomainValue = null;
  const fn = async (...args: DomainValue[]) => {
    const ttl = ttlMs();
    if (value !== null && ttl > 0 && Date.now() - at < ttl) return value;
    const flight = inFlight ||= Promise.resolve(compute(...args))
      .then((v: DomainValue) => { value = v; at = Date.now(); return v; })
      .finally(() => { inFlight = null; });
    return flight;
  };
  fn.clear = () => { at = 0; value = null; };
  return fn;
}
