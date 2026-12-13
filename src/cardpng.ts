import type { DomainValue } from './types.ts';
import { createHash } from 'node:crypto';
// ── src/cardpng.js — rasterize a BROADCAST card SVG → PNG for social unfurls ──

let _loadPromise: Promise<DomainValue> | null = null; // cached load promise (shared across concurrent cold-start calls)
function loadResvg() {
  if (!_loadPromise) {
    _loadPromise = (async () => {
      try {
        const m = await import('@resvg/resvg-js');
        if (typeof m.renderAsync === 'function') return async (svg: DomainValue, opts: DomainValue) => (await m.renderAsync(svg, opts)).asPng();
        if (m.Resvg) return async (svg: DomainValue, opts: DomainValue) => new m.Resvg(svg, opts).render().asPng();
        return null;
      } catch {
        return null; /* optional dep absent — degrade to SVG */
      }
    })();
  }
  return _loadPromise;
}

function keyOf(svg: string) {
  return createHash('sha256').update(svg).digest('hex');
}

const CACHE = new Map<DomainValue, DomainValue>();          // key → { png: Buffer, at: ms }
const TTL_MS = 5 * 60 * 1000;     // an OG re-crawl within 5 min serves the cached PNG
const CAP = 256;                  // bounded — evict oldest

export async function renderPng(svg: DomainValue) {
  if (typeof svg !== 'string' || !svg) return null;
  const now = Date.now();
  const key = keyOf(svg);
  const hit = CACHE.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.png;
  const render = await loadResvg();
  if (!render) return null;
  let png: DomainValue;
  try {
    png = await render(svg, { fitTo: { mode: 'width', value: 1200 }, font: { loadSystemFonts: true } });
  } catch { return null; }        // a malformed SVG must never crash the route
  CACHE.delete(key);
  CACHE.set(key, { png, at: now });
  if (CACHE.size > CAP) CACHE.delete(CACHE.keys().next().value);   // evict oldest
  return png;
}

export async function pngAvailable() { return !!(await loadResvg()); }
