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

const CACHE = new Map<string, { png: Buffer; at: number }>();          // key → { png: Buffer, at: ms }
const IN_FLIGHT = new Map<string, Promise<Buffer | null>>();            // key → shared in-flight rasterization
const TTL_MS = 5 * 60 * 1000;     // an OG re-crawl within 5 min serves the cached PNG
const CAP = 64;                   // bounded — evict oldest (<= ~15 MB RSS)
const MAX_CONCURRENT_RENDERS = 2;
const MAX_QUEUED_RENDERS = 8;

let activeRenders = 0;
const renderWaiters: Array<() => void> = [];

async function withRenderSlot<T>(fn: () => Promise<T>): Promise<T | null> {
  if (activeRenders >= MAX_CONCURRENT_RENDERS) {
    if (renderWaiters.length >= MAX_QUEUED_RENDERS) return null; // shed excess burst cleanly to SVG fallback
    await new Promise<void>((resolve) => renderWaiters.push(resolve));
    // Slot ownership was handed off directly by the departing render.
  } else {
    activeRenders++;
  }
  try {
    return await fn();
  } finally {
    const next = renderWaiters.shift();
    if (next) {
      // Hand off slot directly so no interloper can slip in before the waiter's microtask resumes.
      next();
    } else {
      activeRenders = Math.max(0, activeRenders - 1);
    }
  }
}

export async function renderPng(svg: DomainValue) {
  if (typeof svg !== 'string' || !svg) return null;
  const now = Date.now();
  const key = keyOf(svg);
  const hit = CACHE.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.png;
  const inflight = IN_FLIGHT.get(key);
  if (inflight) return inflight;
  const job = (async (): Promise<Buffer | null> => {
    const render = await loadResvg();
    if (!render) return null;
    const png = await withRenderSlot(async () => {
      try {
        return await render(svg, { fitTo: { mode: 'width', value: 1200 }, font: { loadSystemFonts: true } }) as Buffer;
      } catch {
        return null; // a malformed SVG must never crash the route
      }
    });
    if (!png) return null;
    CACHE.delete(key);
    CACHE.set(key, { png, at: Date.now() });
    if (CACHE.size > CAP) {
      const oldest = CACHE.keys().next().value;
      if (oldest !== undefined) CACHE.delete(oldest);
    }
    return png;
  })();
  IN_FLIGHT.set(key, job);
  try {
    return await job;
  } finally {
    if (IN_FLIGHT.get(key) === job) IN_FLIGHT.delete(key);
  }
}

export async function pngAvailable() { return !!(await loadResvg()); }
