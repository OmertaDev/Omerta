/* OMERTÀ service worker — WEB PUSH + PWA app shell.
   Two jobs: (1) receive push events and show a notification (learn while away); (2) make the game an
   installable app that opens instantly and survives a flaky connection — WITHOUT ever serving stale game
   code. The whole game is one HTML file that changes on every deploy, so navigations are NETWORK-FIRST
   (you always get the latest client online; cached pages are only offline fallbacks). The shared stylesheet
   also follows the network so installed players receive visual fixes. Icons and art are cache-first.
   The API (/v1/*, the websocket) is NEVER cached. */
const CACHE = 'omerta-shell-v13';
// Never precache the private console: cache.addAll ignores its no-store response header.
const SHELL = ['/omerta-ui.css', '/noir-ui.css', '/noir-landing.css', '/noir-shell.js', '/strategy-command.css', '/strategy-command.js', '/strategy-atmosphere.css', '/strategy-atmosphere.js', '/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];
const OFFLINE_ROOT_HTML = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline · OMERTÀ</title><body style="margin:0;background:#0c0b0d;color:#e9e3d6;font-family:Georgia,serif;display:grid;place-items:center;min-height:100vh;padding:24px;text-align:center"><main style="max-width:440px"><h1 style="color:#c9a24a;margin:0 0 12px">OMERTÀ is offline</h1><p style="color:#a89e90;line-height:1.5">Your connection dropped before the live city could load. Reconnect and reload to re-enter the streets.</p><button type="button" onclick="location.reload()" style="margin-top:12px;padding:10px 18px;border:1px solid #c9a24a;background:#1a1714;color:#e9e3d6;cursor:pointer">Retry</button></main></body></html>';
const matchCached = async (cache, req, pathname) => (await cache.match(req))
  || (await cache.match(req, { ignoreSearch: true }))
  || (pathname ? await cache.match(pathname) : null);
const cacheable = (res) => res && res.status === 200 && !res.redirected
  && (res.type === 'basic' || res.type === 'default')
  && !/(?:^|,)\s*(?:no-store|private)(?:\s|,|=|$)/i.test(res.headers.get('cache-control') || '');

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('omerta-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('range') || req.headers.has('authorization')) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // third-party → passthrough
  // NEVER cache the live game surface — the API, the websocket, the SW itself.
  if (url.pathname.startsWith('/v1/') || url.pathname === '/openapi.json' || url.pathname === '/sw.js'
    || url.pathname === '/genesis-snapshot-rpc.js') return;

  const isNav = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
  if (isNav || url.pathname === '/omerta-ui.css'
    || /^\/retro-console\.(?:js|css)$/.test(url.pathname)
    || /^\/noir-(?:ui|landing|shell)\.(?:js|css)$/.test(url.pathname)
    || /^\/strategy-(?:command|atmosphere)\.(?:js|css)$/.test(url.pathname) || url.pathname === '/vendor/strategy-city-renderer.js'
    || url.pathname === '/art/grand-strategy/scene-library.json'
    || /^\/ux-(?:feedback|progression|social|navigation|workspace|world|investigation|coordination|feel|tools|identity|story|community|quests|clues|task-puzzles|crime-minigame)\.(?:js|css)$/.test(url.pathname)
    || ['/player-experience.js', '/world-fieldwork.js', '/world-fieldwork.css', '/eth-staking.js', '/city-adventure-ui.js', '/city-home-ui.js'].includes(url.pathname)) {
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
  // static assets (icons, /art/*, manifest) → CACHE-FIRST (exact query match so ?v= hashes bust cache online),
  // falling back to ignoreSearch only when offline.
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
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const w of wins) {
        if ('focus' in w) {
          const targetUrl = new URL(url, self.location.origin).href;
          const nav = typeof w.navigate === 'function' && w.url !== targetUrl
            ? w.navigate(targetUrl).catch(() => {})
            : Promise.resolve();
          return nav.then(() => w.focus());
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })
  );
});
