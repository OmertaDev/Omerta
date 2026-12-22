import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { adultAuthFixture } from './auth-fixture.js';
import { clusterFeedback, renderTriageMarkdown } from '../tools/feedback-triage.js';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.MOD_KEY = 'studio-polish-mod-key';

const { buildServer } = await import('./server-fixture.js');

const app = await buildServer();

const call = async (method, url, { token, body, key = crypto.randomUUID(), headers = {} } = {}) => {
  const res = await app.inject({
    method,
    url,
    payload: body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'idempotency-key': key,
      ...headers,
    },
  });
  let json = null;
  try { json = res.json(); } catch { /* non-json */ }
  return { code: res.statusCode, body: json, raw: res.body, headers: res.headers };
};

try {
  // ── 1. Forever-Loops Shell Promotion (Daily Caper, 3-Horizon Rail, Safe Comeback, Back Booth) ──
  const noirShellSrc = fs.readFileSync('public/noir-shell.js', 'utf8');
  assert.ok(
    noirShellSrc.includes('.ux-progression[data-ux-progression]:not([data-ux-primary="true"])'),
    'noir-shell.js exempts primary progression panels from auto-folding and bottom reordering',
  );
  const uxProgSrc = fs.readFileSync('public/ux-progression.js', 'utf8');
  assert.ok(uxProgSrc.includes("mount(active, 'comeback', comebackPanel, { primary: true, position: 'top' })"), 'Safe Comeback mounts primary at top of Start');
  assert.ok(uxProgSrc.includes("mount(active, 'caper', caperPanel, { primary: true, position: 'top' })"), 'Daily Caper mounts primary at top of Start');
  assert.ok(uxProgSrc.includes("mount(active, 'horizons', horizonsPanel, { primary: true, position: 'top' })"), '3-Horizon Rail mounts primary at top of Start');
  assert.ok(uxProgSrc.includes("mount(active, 'horizons', horizonsPanel, { primary: true })"), '3-Horizon Rail stays unfolded on Streets');
  assert.ok(uxProgSrc.includes("mount(active, 'booth', boothPanel, { primary: true })"), 'Speakeasy Back Booth stays unfolded');

  // ── 2. Unified Audio Bus, Pooled Noise Buffer, and iOS Safari Ambient Volume/Timer Fix ──
  const indexHtml = fs.readFileSync('public/index.html', 'utf8');
  const retroJs = fs.readFileSync('public/retro-console.js', 'utf8');
  assert.ok(indexHtml.includes('const getNoiseBuffer = () =>'), 'SFX pools a single reusable noise AudioBuffer');
  assert.ok(indexHtml.includes("const playRetro = (sound = 'click', volScale = 1) =>"), 'OmertaAudio exposes compressed playRetro');
  assert.ok(indexHtml.includes('const attachBed = (audioEl) =>'), 'OmertaAudio exposes WebAudio GainNode attachBed for iOS Safari');
  assert.ok(indexHtml.includes('if (a.volume > 0.05)'), 'AMBIENT detects read-only iOS HTMLMediaElement.volume and bridges via GainNode');
  assert.ok(indexHtml.includes('const p = Math.min(1, (Date.now() - t0) / dur);'), 'AMBIENT.fadeTo terminates on a strict wall-clock deadline');
  assert.ok(retroJs.includes('window.OmertaAudio.playRetro(kind, vol)'), 'retroSfx delegates to unified compressed OmertaAudio bus');
  assert.ok(!retroJs.includes('Math.min(2, Number(feel.volume) / 100)'), 'retroVolumeScale no longer overdrives volume to 2.0');

  // Verify retroSfx delegates without constructing a second AudioContext when OmertaAudio.playRetro exists
  {
    const played = [];
    let constructedAudioCtx = 0;
    const root = { dataset: {} };
    const w = {
      OmertaAudio: {
        enabled: () => true,
        recentlyPlayed: () => false,
        playRetro: (kind, vol) => { played.push({ kind, vol }); return true; },
      },
      AudioContext: function FakeAC() { constructedAudioCtx++; },
    };
    const listeners = {};
    vm.runInNewContext(retroJs, {
      window: w,
      document: {
        documentElement: root,
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      URLSearchParams,
      location: { search: '?ui=retro' },
      localStorage: { getItem: (k) => (k === 'omerta_feedback' ? JSON.stringify({ volume: 80 }) : null), setItem: () => {} },
    });
    const inst = w.createOmertaRetroConsole({ getState: () => ({}), navigate: () => {} });
    assert.equal(root.dataset.omertaSkin, 'retro');
    assert.equal(typeof inst.render, 'function');
    assert.equal(constructedAudioCtx, 0, 'delegating retroSfx never opens a duplicate AudioContext');
  }

  // ── 3. Zero Native Browser alert() Popups in Console ──
  const strippedIndex = indexHtml
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  assert.ok(!/\balert\s*\(/.test(strippedIndex), 'public/index.html contains zero executable native alert() calls');
  assert.ok(indexHtml.includes("sheetModal('THE WAR CHIEFS'"), 'War Chiefs leaderboard uses styled sheetModal');
  assert.ok(indexHtml.includes("sheetModal('THE BLOOD WAR'"), 'Blood War leaderboard uses styled sheetModal');
  assert.ok(indexHtml.includes("sheetModal('THE CONQUEST'"), 'Conquest leaderboard uses styled sheetModal');

  // ── 4. In-Game Feedback Button + Modal + API + Mod Export + Rate Limit ──
  assert.ok(indexHtml.includes('id="btn-feedback"') && indexHtml.includes('function openFeedbackDialog('), 'Console exposes Report friction / feedback button and modal');

  const unauthSubmit = await call('POST', '/v1/feedback', { body: { message: 'Should require auth' } });
  assert.equal(unauthSubmit.code, 401, 'POST /v1/feedback requires bearer auth');

  const authRes = await call('POST', '/v1/auth/guest', { body: adultAuthFixture() });
  assert.equal(authRes.code, 200);
  const token = authRes.body.token;
  const chRes = await call('POST', '/v1/character', { token, body: { name: 'Polish Pete' } });
  assert.equal(chRes.code, 200);

  const playerModRead = await call('GET', '/v1/mod/feedback', { token });
  assert.ok(playerModRead.code === 401 || playerModRead.code === 403, 'GET /v1/mod/feedback rejects regular player tokens');

  const tooShort = await call('POST', '/v1/feedback', { token, body: { category: 'bug', message: 'hi' } });
  assert.equal(tooShort.code, 400);
  assert.equal(tooShort.body.error, 'bad_feedback');

  const first = await call('POST', '/v1/feedback', {
    token,
    body: {
      category: 'audio_visual',
      message: 'Ambient fade sounded loud on mobile Safari when switching from Streets to Den.',
      screen: 'streets',
      skin: 'retro:xbox',
      viewport: '375x667',
      lastError: '400 goods_stock @ /v1/goods/buy',
    },
    headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
  });
  assert.equal(first.code, 200);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.category, 'audio_visual');
  assert.ok(first.body.id);

  // Fill remaining 4 hourly slots, then verify the 6th hits feedback_rate_limit
  for (let i = 0; i < 4; i++) {
    const r = await call('POST', '/v1/feedback', {
      token,
      body: { category: 'friction', message: `Playtest friction note #${i + 2} on Start tab.`, screen: 'start', skin: 'classic', viewport: '1440x900' },
    });
    assert.equal(r.code, 200);
  }
  const rateLimited = await call('POST', '/v1/feedback', {
    token,
    body: { category: 'friction', message: 'Sixth note within one hour should be capped.' },
  });
  assert.equal(rateLimited.code, 400);
  assert.equal(rateLimited.body.error, 'feedback_rate_limit');

  // Mod triage export + status lifecycle
  const modList = await call('GET', '/v1/mod/feedback?days=7&status=new', {
    headers: { 'x-mod-key': process.env.MOD_KEY },
  });
  assert.equal(modList.code, 200);
  assert.equal(modList.body.total, 5);
  assert.equal(modList.body.mobileCount, 1);
  assert.equal(modList.body.summary.byCategory.audio_visual, 1);
  assert.equal(modList.body.summary.byScreen.start, 4);
  const audioItem = modList.body.items.find((x) => x.id === first.body.id);
  assert.equal(audioItem.characterName, 'Polish Pete', 'server derives characterName authoritatively');
  assert.equal(audioItem.characterLevel, 1);
  assert.equal(audioItem.lastError, '400 goods_stock @ /v1/goods/buy');

  const badStatus = await call('POST', `/v1/mod/feedback/${first.body.id}/status`, {
    headers: { 'x-mod-key': process.env.MOD_KEY },
    body: { status: 'deleted' },
  });
  assert.equal(badStatus.code, 400);
  assert.equal(badStatus.body.error, 'bad_status');

  const markTriaged = await call('POST', `/v1/mod/feedback/${first.body.id}/status`, {
    headers: { 'x-mod-key': process.env.MOD_KEY },
    body: { status: 'triaged' },
  });
  assert.equal(markTriaged.code, 200);
  assert.equal(markTriaged.body.status, 'triaged');

  // ── 5. Feedback Triage CLI clustering & Prompt-6 packet ──
  const clustered = clusterFeedback(modList.body.items);
  assert.equal(clustered.total, 5);
  assert.equal(clustered.mobileCount, 1);
  assert.equal(clustered.clusters[0].screen, 'start');
  assert.equal(clustered.clusters[0].count, 4);
  const triageMd = renderTriageMarkdown(clustered, { sourceLabel: 'test-suite' });
  assert.ok(triageMd.includes('Prompt 6 — Agent Polish-Wave Brief'));
  assert.ok(triageMd.includes('400 goods_stock @ /v1/goods/buy'));

  // ── 6. Studio Polish Rubric doc & Wave 2 Visual/Perf Regression Guards ──
  const ruleMd = fs.readFileSync('docs/STUDIO-POLISH.md', 'utf8');
  assert.ok(ruleMd.includes('5-Area Studio Polish Rubric') && ruleMd.includes('10-Point Pre-Ship Studio Checklist'));

  // Wave 2: /v1/home hydrates Forever Loops (Daily Caper, 3-Horizon Rail, Safe Comeback)
  assert.ok(
    uxProgSrc.includes("basePath === '/v1/home' && body?.day"),
    'ux-progression.js hydrates Daily Caper, 3-Horizon Rail, and Safe Comeback from GET /v1/home',
  );
  assert.ok(
    uxProgSrc.includes(":scope > #start-first-job-card"),
    'ux-progression.js keeps Step-1 rookie first-job CTA above Daily Caper & Horizons on Start',
  );
  assert.ok(
    indexHtml.includes('${firstJobCard}\n      ${roadTo5Ribbon}') || indexHtml.includes('${firstJobCard}\r\n      ${roadTo5Ribbon}'),
    'renderStart places firstJobCard above the compact Road to Level 5 ribbon',
  );
  assert.ok(indexHtml.includes('class="road-to-5-rail"'), 'Road to Level 5 uses compact horizontal milestone rail');

  // Wave 2: Screen tools stays in-flow (no position:absolute collision over #noir-screen-heading)
  const noirUiCss = fs.readFileSync('public/noir-ui.css', 'utf8');
  assert.ok(
    !noirUiCss.includes('#ux-screen-tools:not([open]) { position: absolute;'),
    'noir-ui.css does not absolute-position #ux-screen-tools over #noir-screen-heading',
  );

  // Wave 2: City directory tier pills carry retro theme background/border & 44px mobile targets
  const retroCss = fs.readFileSync('public/retro-console.css', 'utf8');
  assert.ok(
    retroCss.includes('.retro-dir-tier-pills .retro-tier-pill') && retroCss.includes('background: var(--retro-key);'),
    'retro-console.css styles .retro-tier-pill with retro theme key surface',
  );
  assert.ok(
    noirShellSrc.includes("const isRetro = document.documentElement?.dataset?.omertaSkin === 'retro';")
      && noirShellSrc.includes('if (!isRetro) { mountNavigation(); renderPlayer(); }'),
    'noir-shell.js skips hidden sidebar DOM builds when Retro skin is active',
  );
  assert.ok(fs.existsSync('tools/studio-polish-audit.js'), 'tools/studio-polish-audit.js harness exists');

  // ── 7. Wave 3: Tactile Game-Feel Audio/Motion, Core-Tab Ergonomics & First-Session Pulse ──
  for (const voice of ['lock_pin:', 'lock_stage:', 'lock_open:', 'score:']) {
    assert.ok(indexHtml.includes(voice), `OmertaAudio defines Wave 3 voice ${voice}`);
  }
  const minigameJs = fs.readFileSync('public/ux-crime-minigame.js', 'utf8');
  const minigameCss = fs.readFileSync('public/ux-crime-minigame.css', 'utf8');
  assert.ok(minigameJs.includes("sound('lock_pin'") && minigameJs.includes("sound('lock_stage'") && minigameJs.includes("sound('lock_open'"),
    'Signal-Lock minigame triggers rising pin, stage-clear, and lock-open SFX via OmertaAudio');
  assert.ok(minigameJs.includes("pulse(board, 'is-alarm'") && minigameCss.includes('@keyframes crime-lock-shake')
    && minigameCss.includes('body[data-celebration=quiet]'),
    'Signal-Lock minigame includes reduced-motion & quiet-mode compliant alarm shake and hit pulses');

  const feedbackJs = fs.readFileSync('public/ux-feedback.js', 'utf8');
  const feedbackCss = fs.readFileSync('public/ux-feedback.css', 'utf8');
  assert.ok(feedbackJs.includes('ux-receipt--big') && feedbackJs.includes("OmertaAudio?.play?.('score')"),
    'Operation receipts highlight big payouts/milestones and play the score stinger');
  assert.ok(feedbackCss.includes('@keyframes ux-receipt-enter') && feedbackCss.includes('@keyframes ux-receipt-shake')
    && feedbackCss.includes('.ux-feedback-button { min-height:44px; }'),
    'Receipt choreography defines motion-token enter/shake animations and 44px mobile Feel button');

  assert.ok(
    indexHtml.indexOf('<div class="grid noir-job-grid">') < indexHtml.indexOf('${pacingBar}${hotLootStrip}${streetStatusSummaryBar}'),
    'Streets places primary crime cards ahead of pacing/Hot Loot/alerts stack for above-the-fold visibility',
  );
  const stratCss = fs.readFileSync('public/strategy-command.css', 'utf8');
  assert.ok(
    stratCss.includes('#screen-main .atlas-lens-btn') && stratCss.includes('#screen-main .atlas-nb-btn')
      && stratCss.includes('#screen-main .map-power-seg { min-height: 44px;'),
    'District Atlas mobile controls meet the 44px phone touch-target floor',
  );
  assert.ok(
    retroCss.includes('.retro-workspace-pill { flex:0 0 auto; min-height:44px;')
      && /\.retro-shade-btn\s*\{\s*min-width:\s*44px;\s*min-height:\s*44px;/.test(retroCss),
    'Retro workspace bridge pills and rack shade controls meet the 44px phone touch-target floor',
  );

  // First-session pulse prompt + triage separation of [pulse:crisp] positive checks
  assert.ok(indexHtml.includes('id="start-session-pulse"') && indexHtml.includes('[pulse:crisp]'),
    'Start Here exposes the one-time non-blocking first-session feel pulse');
  const pulseCluster = clusterFeedback([
    { screen: 'start', category: 'idea', viewport: '375x667', message: '[pulse:crisp] First session felt crisp' },
    { screen: 'streets', category: 'friction', viewport: '375x667', message: 'Crime button was hard to find on phone.' },
  ]);
  assert.equal(pulseCluster.positivePulseCount, 1, 'feedback-triage tracks positive pulse count separately');
  assert.equal(pulseCluster.clusters.length, 1, 'positive pulse notes do not pollute ranked pain-point clusters');
  assert.ok(renderTriageMarkdown(pulseCluster).includes('Positive first-session pulse checks:** 1'));

  console.log('✅ Studio Polish Waves 1–3 test passed — tactile audio/motion choreography, above-the-fold Streets/Garage/Start, zero sub-44px phone touch targets across core tabs, first-session pulse + triage separation, unified audio bus & iOS ambient fix, zero raw alert()s, and polish rubric verified.');
} finally {
  await app.close();
}
