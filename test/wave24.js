import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

const indexHtml = read('public/index.html');
const swJs = read('public/sw.js');
const inviteHtml = read('public/invite.html');
const consigliereJs = read('public/consigliere.js');
const retroJs = read('public/retro-console.js');
const retroCss = read('public/retro-console.css');
const blotterHtml = read('public/blotter.html');
const feeFlowsHtml = read('public/fee-flows.html');
const adminHtml = read('public/admin.html');
const arenaHtml = read('public/arena.html');
const uxToolsJs = read('public/ux-tools.js');
const uxTaskPuzzlesJs = read('public/ux-task-puzzles.js');
const uxNavJs = read('public/ux-navigation.js');
const uxCoordJs = read('public/ux-coordination.js');
const uxCommJs = read('public/ux-community.js');
const uxWorldJs = read('public/ux-world.js');

// ── #65: invite.html malformed </option> + duplicate session calls + consigliere.js approval reset ──
assert.ok(inviteHtml.includes('<option value="omerta">OMERTÀ account token</option><option value="privy">Privy token</option>'),
  '#65 invite.html must render a valid <option value="privy"> element');
assert.ok(!inviteHtml.includes('</option value="privy">'), '#65 malformed </option value="privy"> removed');
assert.equal((inviteHtml.match(/\/v1\/access\/session/g) || []).length, 1,
  '#65 invite.html should call /v1/access/session only once inside enter()');
assert.ok(consigliereJs.includes("$('approve').hidden = false;")
  && consigliereJs.includes("$('approval-kind').textContent = 'Proposed action';")
  && consigliereJs.includes("$('approval-payload').open = false;"),
  '#65 consigliere.js loadPreparation() resets approval button & receipt headings');

// ── #85: Service Worker v13, Network-First gameplay scripts, ?v= precache match, offline fallback & push navigate ──
const swCacheVer = swJs.match(/const CACHE = 'omerta-shell-v(\d+)'/);
assert.ok(swCacheVer && Number(swCacheVer[1]) >= 13, '#85 sw.js bumped to omerta-shell-v13+');
{
  const origin = 'https://omerta.test';
  const keyOf = (req) => new URL(typeof req === 'string' ? req : req.url, origin).href;
  const stores = new Map();
  const listeners = new Map();
  let network = async (req) => new Response(`net:${new URL(keyOf(req)).pathname}`);
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return {
        async match(req, opts) {
          const full = keyOf(req);
          if (entries.has(full)) return entries.get(full).clone();
          if (opts?.ignoreSearch) {
            const p = new URL(full).pathname;
            for (const [k, v] of entries) if (new URL(k).pathname === p) return v.clone();
          }
          return undefined;
        },
        async put(req, res) { entries.set(keyOf(req), res.clone()); },
        async addAll(urls) { for (const u of urls) entries.set(keyOf(u), await network(u)); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
  };
  let navigatedTo = null;
  let focused = false;
  vm.runInNewContext(swJs, {
    URL, Response, caches,
    fetch: (req) => network(req),
    self: {
      location: { origin },
      skipWaiting: async () => {},
      clients: {
        claim: async () => {},
        matchAll: async () => [{
          url: origin + '/',
          navigate: async (u) => { navigatedTo = u; },
          focus: async () => { focused = true; },
        }],
        openWindow: async () => {},
      },
      addEventListener: (type, fn) => listeners.set(type, fn),
    },
  });
  const dispatch = async (type, eventObj) => {
    const waits = [];
    let res;
    listeners.get(type)({ ...eventObj, respondWith: (p) => { res = p; }, waitUntil: (p) => waits.push(p) });
    const out = await res;
    await Promise.all(waits);
    return out;
  };
  await dispatch('install', {});
  await dispatch('activate', {});
  // Network-First for all active gameplay scripts
  for (const asset of ['/ux-quests.js', '/ux-clues.js', '/ux-task-puzzles.js', '/ux-crime-minigame.js', '/eth-staking.js', '/city-adventure-ui.js', '/city-home-ui.js']) {
    network = async () => new Response(`v1:${asset}`);
    await dispatch('fetch', { request: { url: origin + asset, mode: 'cors', method: 'GET', headers: new Headers() } });
    network = async () => new Response(`v2:${asset}`);
    const r2 = await dispatch('fetch', { request: { url: origin + asset, mode: 'cors', method: 'GET', headers: new Headers() } });
    assert.equal(await r2.text(), `v2:${asset}`, `#85 ${asset} uses Network-First`);
  }
  // Offline ?v= query hits precached unversioned shell CSS
  network = async () => { throw new Error('offline'); };
  const cssHit = await dispatch('fetch', { request: { url: origin + '/noir-ui.css?v=20260999', mode: 'cors', method: 'GET', headers: new Headers() } });
  assert.equal(await cssHit.text(), 'net:/noir-ui.css', '#85 versioned ?v= asset hits unversioned precache offline');
  // Offline root without cached '/' returns clean 503 HTML fallback (not Response.error)
  const rootOff = await dispatch('fetch', { request: { url: origin + '/', mode: 'navigate', method: 'GET', headers: new Headers({ accept: 'text/html' }) } });
  assert.equal(rootOff.status, 503, '#85 offline root returns clean offline fallback HTML when / is uncached');
  assert.ok((await rootOff.text()).includes('OMERTÀ is offline'), '#85 offline root HTML renders friendly message');
  // Uncached non-root page still returns Response.error()
  const nonRoot = await dispatch('fetch', { request: { url: origin + '/uncached', mode: 'navigate', method: 'GET', headers: new Headers({ accept: 'text/html' }) } });
  assert.equal(nonRoot.type, 'error', '#85 uncached non-root page still fails closed');
  // notificationclick navigates existing window to target url before focus
  await dispatch('notificationclick', { notification: { close() {}, data: { url: '/?tab=pvp' } } });
  assert.equal(navigatedTo, origin + '/?tab=pvp', '#85 notificationclick navigates existing client window to data.url');
  assert.equal(focused, true, '#85 notificationclick focuses client window');
}

// ── #86: showStory modal buttons & confirm prompts on PvP + NFT withdrawal ──
assert.ok(/function sheetModal[\s\S]{0,400}return \{ bg, close \};/.test(indexHtml),
  '#86 sheetModal returns { bg, close }');
assert.ok(indexHtml.includes('const { bg: storyBg, close: closeStory } = sheetModal(`YOU & ${name || h.them?.name || \'THEM\'}`'),
  '#86 showStory avoids double-escaping title and captures { bg, close }');
assert.ok(indexHtml.includes("storyBg.querySelector('#story-open-pvp')") && indexHtml.includes('closeStory(); setTab(\'pvp\')'),
  '#86 showStory buttons query inside modal and close cleanly');
assert.ok(indexHtml.includes("confirmRisk(b, 'Boost their car?')")
  && indexHtml.includes("confirmRisk(b, 'Rob their front?')")
  && indexHtml.includes("confirmRisk(b, 'Steal their boat?')")
  && indexHtml.includes("ask('Take item on-chain?', b.dataset.confirm"),
  '#86 irreversible PvP and NFT withdrawal handlers confirm via ask()');

// ── #87: Retro rack channel priority & 5 enterprise class names aligned between JS and CSS ──
for (const cls of ['retro-score-ops', 'retro-market-exchange', 'retro-estate-register', 'retro-front-office', 'retro-capital-account']) {
  assert.ok(retroJs.includes(`'${cls}'`), `#87 retro-console.js RACK_CHANNELS includes ${cls}`);
  assert.ok(retroCss.includes(`.${cls} dd`), `#87 retro-console.css styles .${cls} dd`);
}
const rackBlock = retroJs.slice(retroJs.indexOf('const RACK_CHANNELS = ['), retroJs.indexOf('const CHORD_ROUTES = {'));
for (const specific of ['retro-score-ops', 'retro-case-docket', 'retro-pen-intake', 'retro-dossier']) {
  assert.ok(rackBlock.indexOf(specific) < rackBlock.indexOf('retro-harbor-control'),
    `#87 ${specific} must match before shared base class retro-harbor-control`);
}

// ── #88: Wave 15-18 player features wired in public/index.html ──
for (const needle of [
  '/v1/auth/email/start',
  '/v1/auth/email/verify',
  '/v1/crimes/push-luck',
  'seasonRevivesUsed',
  'seasonRevivesCap',
  'standingEfficiencyPct',
  '/v1/daily/checkin',
  '/v1/alerts/channels',
  '/v1/leaderboard/flagship',
]) {
  assert.ok(indexHtml.includes(needle), `#88 index.html wires ${needle}`);
}

// ── #89: Tablet #bnav (<=1000px), dynamic single aria-current in setTab, retro #status-strips ──
const gameCoreCss = read('public/game-core.css');
assert.ok(gameCoreCss.includes('@media (max-width: 1000px) {\n    #bnav { position: fixed;')
  || gameCoreCss.includes('@media (max-width: 1000px) {\r\n    #bnav { position: fixed;'),
  '#89 #bnav fixed rule applies up to 1000px for tablets');
assert.ok(indexHtml.includes('const activeBtn = groupBtn || bnavBtns.find((b) => b.hasAttribute(\'data-more\')) || null;'),
  '#89 setTab computes a single active #bnav button dynamically');
assert.ok(retroCss.includes('#status-strips .city-pulse-strip') && retroCss.includes('flex: 1 1 160px;'),
  '#89 retro-console.css prevents .city-pulse-strip from crushing #retro-command-dock');

// ── #90: t_world inside I18N.en, #btn-refresh works on every tab, #btn-alerts label + permission check ──
assert.ok(indexHtml.includes("t_map: 'The Map', t_world: 'Command Center'"), '#90 t_world defined directly inside I18N.en');
assert.ok(!indexHtml.includes("&& navigation === navigationRevision && currentTab === 'map'"),
  '#90 #btn-refresh no longer skips non-map tabs');
assert.ok(indexHtml.includes("btn.textContent = on ? '🔔 Alerts on' : '🔕 Alerts';")
  && indexHtml.includes("$('#btn-alerts').onclick = () => (isPushActive() ? disablePush() : enablePush());"),
  '#90 #btn-alerts preserves readable label and checks live Notification permission');

// ── #91: WS fatal codes, unauthorized DOM wipe, registerPWA guard, async seq guards & renderPortfolio finally ──
assert.ok(indexHtml.includes('FATAL_WS_CLOSE_CODES = new Set([4001, 4003, 4004, 4008])')
  && indexHtml.includes('wsRetryTimer = setTimeout'),
  '#91 connectWs tracks timer and stops retrying on fatal close codes');
assert.ok(indexHtml.includes('if (pwaRegistered) return;\n    pwaRegistered = true;')
  || indexHtml.includes('if (pwaRegistered) return;\r\n    pwaRegistered = true;'),
  '#91 registerPWA runs once per document');
for (const seqVar of ['_discoverRenderSeq', '_profileRenderSeq', '_pvpRenderSeq', '_lawRenderSeq', '_empireRenderSeq']) {
  assert.ok(indexHtml.includes(seqVar), `#91 async sequence guard ${seqVar} present`);
}
assert.ok(indexHtml.includes("if (navigationRevision === revision) t.setAttribute('aria-busy', 'false');"),
  '#91 renderPortfolio resets aria-busy in finally');

// ── #92: / guard, retro keys focus trap, .ph-thread keyboard a11y, blotter SSE backoff, fee-flows vars, admin preserve + Wave 17 ──
assert.ok(indexHtml.includes("if (!token || !me || $('#screen-main')?.classList.contains('hidden')) return;")
  && indexHtml.includes('#retro-keys-dialog:not(.hidden)'),
  '#92 / shortcut guards logged-out screen and open shortcuts dialog');
assert.ok(retroJs.includes('let keysReturnFocus = null;') && retroJs.includes("if (event.key === 'Tab')"),
  '#92 retro-console.js #retro-keys-dialog traps focus and restores previous focus');
assert.ok(indexHtml.includes('class="ph-thread" role="button" tabindex="0"'),
  '#92 Phone threads are keyboard-focusable');
assert.ok(blotterHtml.includes('scheduleReconnect') && blotterHtml.includes("addEventListener('pagehide', closeStream)") && blotterHtml.includes('sameDispatch'),
  '#92 blotter.html reconnects SSE with backoff, closes on pagehide, and dedupes dispatches');
assert.ok(feeFlowsHtml.includes('--d-war-chest:') && feeFlowsHtml.includes('--d-turf-families:'),
  '#92 fee-flows.html defines --d-war-chest and --d-turf-families');
assert.ok(adminHtml.includes('savedInputs[inp.id]') && adminHtml.includes('savedOutputs[box.id]')
  && adminHtml.includes('observabilityLine(') && adminHtml.includes('/v1/mod/actions?limit=30'),
  '#92 admin.html preserves Chain Params inputs/calldata and renders observability, CSP, and mod audit log');

// ── #93: UX modules null/array/date/catch/destroy hardening ──
assert.ok(uxToolsJs.includes("(node.textContent || node.getAttribute('aria-label') || node.value || '').trim()")
  && uxToolsJs.includes('destroy() { ac?.abort();'),
  '#93 ux-tools.js null-safe control label and AbortController destroy()');
assert.ok(uxTaskPuzzlesJs.includes('if (!Array.isArray(v.draft?.path)) v.draft = blank(p);'),
  '#93 ux-task-puzzles.js guards route draft path array');
assert.ok(uxNavJs.includes('data-ux-clock-id="${esc(c.id)}"') && uxNavJs.includes('c.id === b.dataset.uxClockId'),
  '#93 ux-navigation.js keys activity clocks by unique clock id');
assert.ok(uxCoordJs.includes('if (!Number.isFinite(ms))') && uxCoordJs.includes('destroy() {') && uxCoordJs.includes('ac?.abort();'),
  '#93 ux-coordination.js validates availability dates, catches share rejections, and supports destroy()');
assert.ok(uxCommJs.includes('The portrait download could not be completed.') && uxCommJs.includes('finally { if (btn?.isConnected) btn.disabled = false; }'),
  '#93 ux-community.js wraps portrait download & playback load in try/catch/finally');
assert.ok(uxWorldJs.includes('const fmtAt =') && uxWorldJs.includes("notify('City records could not be refreshed right now. Try again.', true)") && uxWorldJs.includes('destroy() { ac?.abort();'),
  '#93 ux-world.js guards dates, catches refreshFacts rejections, and supports destroy()');

// ── #100 frontend: arena.html finally, ?hireAgent=, SPOT.portfolio #wallet-link, Discover checkboxes ──
assert.ok(arenaHtml.includes('arenaLoading = false;') && /finally\s*\{[\s\S]{0,300}arenaLoading = false;/.test(arenaHtml),
  '#100 arena.html clears arenaLoading in finally');
assert.ok(indexHtml.includes("sessionStorage.setItem('omerta_hire_agent'") && indexHtml.includes('Retaining Arena Runner:'),
  '#100 index.html honors ?hireAgent= on Profile retainers');
assert.ok(indexHtml.includes("portfolio: '#wallet-link, #wallet-connect'"),
  '#100 SPOT.portfolio targets real #wallet-link selector');
assert.ok(indexHtml.includes('id="disc-nofam"') && indexHtml.includes('id="disc-online"'),
  '#100 Discover renders #disc-nofam and #disc-online filter checkboxes');

console.log('✅ wave24 test passed — all 11 Wave 24 UI, Retro Console, secondary page, UX module & SW fixes verified.');
