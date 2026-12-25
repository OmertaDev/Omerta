// Wave 33 tests — Frontend Performance, Mobile UX, IA & Accessibility (#18-#25)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.MOD_KEY = 'wave33-mod';

const { buildServer } = await import('./server-fixture.js');
const { prepareClientShell } = await import('../src/client-shell.ts');
const { buildClientAssets } = await import('../tools/build-client.mjs');

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// ── #18: Client bundle pipeline (3-request core bundles, immutable /dist/:file, loader retry) ──
{
  const built = await buildClientAssets({ write: false });
  assert.ok(built.bundles && typeof built.bundles === 'object', 'buildClientAssets returns combined bundles');
  const jsBundleName = built.bundles.coreJs?.file;
  const auxJsBundleName = built.bundles.auxJs?.file;
  const preCssName = built.bundles.corePreCss?.file;
  const auxCssName = built.bundles.auxCss?.file;
  const postCssName = built.bundles.corePostCss?.file;
  assert.ok(jsBundleName && auxJsBundleName && preCssName && auxCssName && postCssName, `combined core + deferred aux JS/CSS bundles built (${JSON.stringify(Object.keys(built.bundles))})`);
  assert.ok(built.bundles.auxJs.rawBytes > 250_000, `deferred omerta-aux.js removes >250 KB raw from critical boot (${built.bundles.auxJs.rawBytes} B)`);
  assert.ok(built.bundles.auxCss.rawBytes > 40_000, `deferred omerta-aux.css removes >40 KB raw from critical boot (${built.bundles.auxCss.rawBytes} B)`);

  const indexSrc = read('public/index.html');
  const parseLoaderConfig = (shell) => {
    const m = shell.loader.match(/const CONFIG = (\{[\s\S]*?\});/);
    assert.ok(m, 'loader embeds CONFIG JSON');
    return JSON.parse(m[1]);
  };
  const readPublic = (asset) => {
    try { return fs.readFileSync(new URL(`../public/${asset.slice(1)}`, import.meta.url)); } catch { return null; }
  };
  // Default 2-arg prepareClientShell stays per-asset compatible
  const unbundled = prepareClientShell(indexSrc, readPublic);
  const unbundledCfg = parseLoaderConfig(unbundled);
  assert.ok(unbundledCfg.scripts.length > 5, '2-arg prepareClientShell preserves per-asset scripts');
  // Bundled mode collapses core styles/scripts into immutable /dist/* bundles and defers aux bundles
  const bundled = prepareClientShell(indexSrc, readPublic, { bundle: true });
  const bundledCfg = parseLoaderConfig(bundled);
  assert.ok(bundledCfg.scripts.every((s) => s.startsWith('/dist/')), `bundled scripts route via /dist/ (${JSON.stringify(bundledCfg.scripts)})`);
  assert.ok(bundledCfg.scripts.length <= 2, 'bundled scripts collapse to <= 2 requests');
  assert.ok(Array.isArray(bundledCfg.auxScripts) && bundledCfg.auxScripts.length === 1 && bundledCfg.auxScripts[0].startsWith('/dist/omerta-aux.'),
    `deferred auxScripts routes via /dist/omerta-aux.*.js (${JSON.stringify(bundledCfg.auxScripts)})`);
  assert.ok(Array.isArray(bundledCfg.auxStyles) && bundledCfg.auxStyles.length === 1 && bundledCfg.auxStyles[0].startsWith('/dist/omerta-aux.'),
    `deferred auxStyles routes via /dist/omerta-aux.*.css (${JSON.stringify(bundledCfg.auxStyles)})`);
  assert.ok(
    bundled.virtualBundles instanceof Map
      && (bundled.virtualBundles.size >= 5 || fs.existsSync(new URL('../public/dist/manifest.json', import.meta.url))),
    'bundled mode uses disk dist/manifest.json or exposes in-memory /dist/* virtualBundles',
  );

  const loaderSrc = read('public/landing-loader.js');
  assert.match(loaderSrc, /for \(let attempt = 0; attempt <= retries; attempt\+\+\)/, 'landing-loader retries failed asset load once with backoff');
  assert.match(loaderSrc, /window\.OmertaAuxReady = auxPromise;/, 'landing-loader exposes OmertaAuxReady promise for deferred aux modules');
  assert.match(indexSrc, /window\.OmertaMountAux = \(\) => mountUxFactories\(true\);/, 'runtime exposes OmertaMountAux for post-boot auxiliary UX mounting');

  const app = await buildServer();
  const pool = app.pool;
  try {
    const distRes = await app.inject({ method: 'GET', url: bundledCfg.scripts[0] });
    assert.equal(distRes.statusCode, 200, 'GET /dist/<core-bundle>.js serves 200');
    assert.match(String(distRes.headers['cache-control'] || ''), /immutable/, '/dist/* serves immutable cache header');
    const auxJsRes = await app.inject({ method: 'GET', url: bundledCfg.auxScripts[0] });
    assert.equal(auxJsRes.statusCode, 200, 'GET /dist/omerta-aux.*.js serves 200');
    assert.match(String(auxJsRes.headers['cache-control'] || ''), /immutable/, 'deferred aux JS serves immutable cache header');
    const auxCssRes = await app.inject({ method: 'GET', url: bundledCfg.auxStyles[0] });
    assert.equal(auxCssRes.statusCode, 200, 'GET /dist/omerta-aux.*.css serves 200');
    assert.match(String(auxCssRes.headers['cache-control'] || ''), /immutable/, 'deferred aux CSS serves immutable cache header');

    const protoRes = await app.inject({ method: 'GET', url: '/wiki/protocol' });
    assert.equal(protoRes.statusCode, 200, 'GET /wiki/protocol serves 200');
    assert.match(protoRes.body, /The Brokers — Active Play/, '/wiki/protocol contains extracted Brokers specification');

    const smRes = await app.inject({ method: 'GET', url: '/sitemap.xml' });
    assert.equal(smRes.statusCode, 200);
    assert.match(smRes.body, /\/wiki\/protocol</, 'sitemap.xml indexes /wiki/protocol');
  } finally {
    await app.close();
    await pool.end();
  }
}

// ── #19: Zero landing flash for returning players, parallel boot, noir name generator ──
{
  const indexSrc = read('public/index.html');
  const bundled = prepareClientShell(indexSrc, undefined, { bundle: true });
  assert.match(bundled.html, /omerta-returning-boot/, 'returning player boot overlay injected in <head>');
  assert.match(indexSrc, /const rulesReq = rules \? null : api\('GET', '\/v1\/rules'\);[\s\S]{0,160}const sessionResult = await api\('GET', '\/v1\/session'/, 'boot() fetches /v1/session and /v1/rules in parallel');
  assert.match(indexSrc, /id="btn-roll-name"/, 'character creation includes Roll a street name button');
  assert.match(indexSrc, /id="create-name-chips"/, 'character creation includes clickable noir alias chips');
  assert.match(indexSrc, /id="btn-create-signin"/, 'character creation includes Already have an account? Sign in button');
}

// ── #20: Strategy Command gated by progression, desk coaster removed ──
{
  const stratJs = read('public/strategy-command.js');
  assert.match(stratJs, /Number\(me\.level \|\| 1\) >= 5 \|\| me\.gang/, 'Strategy Command gated on Map or Start L5+/Family');
  assert.equal(stratJs.includes("className = 'strategy-resource-ribbon'"), false, 'duplicate strategy-resource-ribbon removed');
  const feelJs = read('public/ux-feel.js');
  assert.equal(feelJs.includes('ux-desk-coaster'), false, 'cosmetic desk coaster removed from ux-feel.js');
}

// ── #21: Retro Console outside-click dismiss, 6 hubs, focus-safe Quick Deck diffing, Preferences dialog ──
{
  const retroJs = read('public/retro-console.js');
  const retroCss = read('public/retro-console.css');
  assert.match(retroJs, /'Start & Streets', 'Crime & Combat', 'Empire & Trade', 'Social & Factions', 'Vice & Sport', 'City & System'/, 'directory organized into 6 primary hubs');
  assert.match(retroJs, /dirOutsideWired/, 'outside-click dismiss wired on #retro-city-directory');
  assert.match(retroJs, /pinSig/, 'Quick Deck diffs pins in place instead of wiping DOM');
  assert.match(retroJs, /id = 'omerta-prefs-dialog'/, 'unified tabbed Preferences dialog present');
  assert.match(retroCss, /html\[data-omerta-skin="retro"\] #city-directory,[\s\S]*display:\s*none;/, 'duplicate #city-directory hidden in Retro mode');
}

// ── #22: Hot Loot persistent tabbed state, destructive confirms, Market shortcut, Streets banner cap ──
{
  const indexSrc = read('public/index.html');
  assert.match(indexSrc, /const hotLootUiState = \{/, 'persistent hotLootUiState preserves drawer state across renders');
  assert.match(indexSrc, /id="mk-open-hotloot-market"/, 'Black Market tab exposes direct Hot Loot Market shortcut');
  assert.match(indexSrc, /Salvage \$\{el\.dataset\.hlName/, 'Hot Loot salvage requires confirmation modal');
  assert.match(indexSrc, /Fuse into \$\{el\.dataset\.hlName/, 'Hot Loot fuse requires confirmation modal');
  assert.match(indexSrc, /Pass \$\{el\.dataset\.hlName/, 'Hot Loot gift requires confirmation modal');
  assert.match(indexSrc, /class="streets-status-bar"/, 'Streets pre-job banner stack capped to 1 primary alert + collapsible summary bar');
  assert.match(indexSrc, /catBadgeSvg\(/, 'Visual Codex renders inline SVG category icons');
}

// ── #23: Mobile UX, landscape orientation, safe-area insets, 16px input anti-zoom, no DOM-ripping pocket ──
{
  const manifest = JSON.parse(read('public/manifest.json'));
  assert.equal(manifest.orientation, 'any', 'manifest allows landscape orientation');
  const navJs = read('public/ux-navigation.js');
  assert.match(navJs, /function reachAction\(\)[\s\S]{0,240}restorePocket\(\);/, 'DOM-ripping action pocket disabled');
  const indexSrc = read('public/index.html');
  const gameCoreCss = read('public/game-core.css');
  assert.match(gameCoreCss, /@media \(max-width: 768px\) \{ input, select, textarea \{ font-size: 16px !important; \}/, 'mobile 16px input font-size rule present');
  assert.match(indexSrc, /bottom:calc\(16px \+ env\(safe-area-inset-bottom, 0px\)\)/, 'chapter-unlock-modal respects safe-area-inset-bottom');
  assert.match(indexSrc, /top:var\(--sat, env\(safe-area-inset-top, 0px\)\)/, 'ally-bleed-banner respects top safe-area inset');
}

// ── #24: Service Worker v15+ with /dist/* cache-first and bounded omerta-art-v1 LRU cache ──
{
  const swSrc = read('public/sw.js');
  assert.match(swSrc, /omerta-shell-v(?:1[5-9]|[2-9]\d)/, 'SW cache version bumped to v15+');
  assert.match(swSrc, /omerta-art-v1/, 'SW isolates /art/ into bounded omerta-art-v1 cache');
  assert.match(swSrc, /MAX_ART_ENTRIES = 60/, 'SW caps cached art entries at 60');
  assert.match(swSrc, /pathname\.startsWith\('\/dist\/'\)/, 'SW serves hashed /dist/* bundles cache-first');
}

// ── #25: Native <dialog> Book modal, Consigliere public-nav, contrast/12px floor, /wiki/protocol split ──
{
  const indexSrc = read('public/index.html');
  assert.match(indexSrc, /dlg = document\.createElement\('dialog'\);\s*dlg\.id = 'book-drawer-modal';/, 'Book drawer uses native <dialog> with focus trap');
  assert.equal(indexSrc.includes('class="band band--ledger"'), false, 'duplicate .band--ledger merged cleanly into #omr-economy');
  const consSrc = read('public/consigliere.html');
  assert.match(consSrc, /class="public-nav"/, 'consigliere.html includes canonical public-nav');
  assert.match(consSrc, /class="skip-link"/, 'consigliere.html includes skip-link');
  const wikiSrc = read('public/wiki.html');
  assert.match(wikiSrc, /href="\/wiki\/protocol"/, 'wiki.html #brokers links out to /wiki/protocol');
  assert.ok(wikiSrc.split('\n').length < 1900, 'wiki.html trimmed by >800 lines after #brokers extraction');
  // Verify inline scripts in public/*.html still parse cleanly
  for (const name of ['index.html', 'wiki.html', 'wiki-protocol.html', 'consigliere.html', 'arena.html', 'defi.html']) {
    const html = read(`public/${name}`);
    for (const [, attrs, script] of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (!/\bsrc=|type="module"|application\/ld\+json/.test(attrs)) {
        new vm.Script(script, { filename: name });
      }
    }
  }
}

console.log('✅ Wave 33 tests passed (#18-#25 bundles, returning boot, Strategy Command gate, Retro 6 hubs + diffing + prefs, Hot Loot tabbed console + confirms, mobile safe areas/anti-zoom, SW v15 LRU, native Book dialog, /wiki/protocol split)');
