import type { DomainValue } from './types.ts';
// Canonical proof identity for the paid X-post faucet. Only actual X/Twitter post URLs and bare
const X_POST_HOSTS = new Set(['x.com', 'twitter.com', 'mobile.twitter.com']);

const normalizeId = (id: DomainValue) => {
  if (!id) return null;
  const canonicalId = BigInt(id).toString();
  return canonicalId === '0' ? null : { provider: 'x', id: canonicalId };
};

export function normalizeSocialPostProof(proof: DomainValue) {
  const raw = String(proof || '').trim();
  let id = /^\d{8,25}$/.test(raw) ? raw : null;
  if (!id) {
    let parsed: DomainValue;
    try {
      const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(raw);
      parsed = new URL(hasScheme ? raw : `https://${raw}`);
    } catch { return null; }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!X_POST_HOSTS.has(host)) return null;
    id = parsed.pathname.match(/\/status(?:es)?\/(\d{8,25})(?:\/|$)/i)?.[1] || null;
  }
  return normalizeId(id);
}

export function normalizeLegacySocialPostProof(proof: DomainValue) {
  const raw = String(proof || '').trim();
  const pathId = raw.match(/status(?:es)?\/(\d{8,25})/i)?.[1];
  const bareId = raw.match(/^(\d{8,25})$/)?.[1];
  return normalizeId(pathId || bareId);
}

export const normalizeLegacyPaidSocialPostProof = normalizeLegacySocialPostProof;
