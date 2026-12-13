import type { DomainValue } from './types.ts';
// A TTL + single-flight memo for SERVER-WIDE reads — boards whose answer is identical for every
export function memo(compute: DomainValue, ttlMs: DomainValue) {
  let at = 0, value: DomainValue = null, inFlight: DomainValue = null, epoch = 0;
  const fn = async (...args: DomainValue[]) => {
    const ttl = ttlMs();
    if (value !== null && ttl > 0 && Date.now() - at < ttl) return value;
    if (!inFlight) {
      const myEpoch = epoch;
      inFlight = Promise.resolve(compute(...args))
        .then((v: DomainValue) => {
          if (myEpoch === epoch) { value = v; at = Date.now(); }
          return v;
        })
        .finally(() => {
          if (myEpoch === epoch) inFlight = null;
        });
    }
    return inFlight;
  };
  fn.clear = () => { epoch += 1; at = 0; value = null; inFlight = null; };
  return fn;
}
