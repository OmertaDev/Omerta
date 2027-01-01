/* OMERTÀ service worker — WEB PUSH + PWA app shell.
   Two jobs: (1) receive push events and show a notification (learn while away); (2) make the game an
   installable app that opens instantly and survives a flaky connection — WITHOUT ever serving stale game
   code. The whole game is one HTML file that changes on every deploy, so navigations are NETWORK-FIRST
   (you always get the latest client online; cached pages are only offline fallbacks). The shared stylesheet
   also follows the network so installed players receive visual fixes. Icons and art are cache-first.
   The API (/v1/*, the websocket) is NEVER cached. */
const CACHE = 'omerta-shell-v18';
const ART_CACHE = 'omerta-art-v1';
const MAX_ART_ENTRIES = 60;
const MAX_ART_BYTES = 512 * 1024;
const STATIC_SHELL_ASSET_RE = /^\/(?:manifest\.(?:json|webmanifest)|favicon\.ico|apple-touch-icon\.png|icon-[a-z0-9-]+\.png|site-share\.png)$/i;
// Never precache the private console: cache.addAll ignores its no-store response header.
const SHELL = ['/omerta-ui.css', '/noir-ui.css', '/noir-landing.css', '/noir-shell.js', '/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];
const OFFLINE_ROOT_HTML = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Offline · OMERTÀ</title><body style="margin:0;background:#0c0b0d;color:#e9e3d6;font-family:Georgia,serif;display:grid;place-items:center;min-height:100vh;padding:24px;text-align:center"><main style="max-width:440px"><h1 style="color:#c9a24a;margin:0 0 12px">OMERTÀ is offline</h1><p style="color:#a89e90;line-height:1.5">Your connection dropped before the live city could load. Reconnect and reload to re-enter the streets.</p><a href="/" style="display:inline-block;margin-top:12px;padding:10px 18px;border:1px solid #c9a24a;background:#1a1714;color:#e9e3d6;text-decoration:none;cursor:pointer">Retry</a></main></body></html>';
const matchCached = async (cache, req, pathname) => (await cache.match(req))
  || (await cache.match(req, { ignoreSearch: true }))
  || (pathname ? await cache.match(pathname) : null);
const cacheable = (res) => res && res.status === 200 && !res.redirected
  && (res.type === 'basic' || res.type === 'default')
  && !/(?:^|,)\s*(?:no-store|private)(?:\s|,|=|$)/i.test(res.headers.get('cache-control') || '');
const artCacheable = (res) => {
  if (!cacheable(res)) return false;
  const ct = String(res.headers.get('content-type') || '').toLowerCase();
  if (ct.startsWith('video/') || ct.startsWith('audio/')) return false;
  const cl = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(cl) && cl > MAX_ART_BYTES) return false;
  return true;
};
const trimCache = async (cache, maxEntries) => {
  if (typeof cache.keys !== 'function' || typeof cache.delete !== 'function') return;
  try {
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    await Promise.all(keys.slice(0, keys.length - maxEntries).map((k) => cache.delete(k)));
  } catch {}
};

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => (k.startsWith('omerta-shell-') && k !== CACHE) || (k.startsWith('omerta-art-') && k !== ART_CACHE))
        .map((k) => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('range') || req.headers.has('authorization')) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // third-party → passthrough
  // NEVER cache the live game surface — API, websocket, health, OpenAPI slices, docs, dynamic cards/badges, or SW itself.
  if (url.pathname.startsWith('/v1/')
    || url.pathname === '/health'
    || url.pathname === '/metrics'
    || url.pathname === '/openapi.json'
    || url.pathname.startsWith('/openapi/')
    || url.pathname === '/agents'
    || url.pathname === '/AGENTS.md'
    || url.pathname === '/llms.txt'
    || url.pathname === '/robots.txt'
    || url.pathname === '/sitemap.xml'
    || url.pathname.startsWith('/card/')
    || url.pathname.startsWith('/badge/')
    || url.pathname === '/sw.js'
    || url.pathname === '/genesis-snapshot-rpc.js') return;

  // Content-hashed immutable bundles under /dist/ → CACHE-FIRST
  if (url.pathname.startsWith('/dist/')) {
    event.respondWith(
      caches.open(CACHE).then((cache) => cache.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (cacheable(res)) {
          const copy = res.clone();
          event.waitUntil(cache.put(req, copy).catch(() => {}));
        }
        return res;
      })))
    );
    return;
  }

  const isNav = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
  if (isNav || /\.(?:js|css)$/i.test(url.pathname) || url.pathname === '/art/grand-strategy/scene-library.json') {
    // NETWORK-FIRST: a Codex visit belongs to its own URL, never the root game's offline slot.
    // Only a root navigation (including a referral query) may fall back to the canonical root shell.
    event.respondWith(
      fetch(req).then((res) => {
        if (cacheable(res)) {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}));
        }
        return res;
      }).catch(async () => {
        const cache = await caches.open(CACHE);
        const hit = await matchCached(cache, req, url.search ? url.pathname : null);
        if (hit) return hit;
        if (isNav && url.pathname === '/') {
          const rootShell = await cache.match('/');
          return rootShell || new Response(OFFLINE_ROOT_HTML, {
            status: 503,
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          });
        }
        return Response.error();
      })
    );
    return;
  }
  // /art/* images → isolated LRU-capped CACHE-FIRST (skip video/audio & >512KB to protect iOS storage quota)
  if (url.pathname.startsWith('/art/')) {
    event.respondWith(
      caches.open(ART_CACHE).then((cache) => cache.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (artCacheable(res)) {
          const copy = res.clone();
          event.waitUntil(cache.put(req, copy).then(() => trimCache(cache, MAX_ART_ENTRIES)).catch(() => {}));
        }
        return res;
      }).catch(async () => (await matchCached(cache, req, url.search ? url.pathname : null)) || Response.error())))
    );
    return;
  }
  // Explicitly allowlisted static shell icons & manifest → CACHE-FIRST; all other dynamic paths pass straight through to the network.
  if (!STATIC_SHELL_ASSET_RE.test(url.pathname)) return;
  event.respondWith(
    caches.open(CACHE).then((cache) => cache.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (cacheable(res)) {
        const copy = res.clone();
        event.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}));
      }
      return res;
    }).catch(async () => (await matchCached(cache, req, url.search ? url.pathname : null)) || Response.error())))
  );
});

/* ── WEB PUSH ── */
self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { title: 'OMERTÀ', body: '' }; }
  if (!d || typeof d !== 'object') d = {};
  const title = d.title || 'OMERTÀ';
  event.waitUntil(self.registration.showNotification(title, {
    body: d.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: d.url || '/' },
    tag: d.tag || title,          // collapse repeats of the same kind
    renotify: false,
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = (event.notification.data && event.notification.data.url) || '/';
  let targetUrl = new URL('/', self.location.origin).href;
  try {
    const parsed = new URL(String(rawUrl), self.location.origin);
    if (parsed.origin === self.location.origin) targetUrl = parsed.href;
  } catch {}
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const w of wins) {
        if ('focus' in w) {
          const nav = typeof w.navigate === 'function' && w.url !== targetUrl
            ? w.navigate(targetUrl).catch(() => {})
            : Promise.resolve();
          return nav.then(() => w.focus());
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
