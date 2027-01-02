// Round 4 Audit Remediation — F8 regression suite (Frontend Multi-Page HTML, Modular JS & Wave 11 UI):
//   - R4-H8-001: #btn-logout unsubscribes Web Push before clearing auth, scopes omerta_push_endpoint by account, clears handoff storage
//   - R4-H8-002: /play agent-launcher preserves 90-day JWT on transient 503/429/network errors and PvP death (hasCharacter: false), clears only on 401/403
//   - R4-H8-003: Wave 11 Turf Skirmish human UI button in renderMap() (dossier + card) wired to POST /v1/districts/:id/skirmish
//   - R4-H8-004: Fieldwork Materials Exchange checks sellerAccountId & sellerId so Cancel Listing persists across rename and heir respawn
//   - R4-H8-005: /arena Black-Ledger Auction CTA links to /?tab=market#market-cash-auction (plus /?tab=auction backward-compat alias)
//   - R4-H8-006: Daily Caper deep link (/?caperAuto=1&caper=...) lands returning Lv5+ players on start tab with Caper opened
//   - R4-H8-007: renderPortfolio() gates GET /v1/identity/readiness on chain availability (zero 400 console spam when dormant)
//   - R4-H8-008: OmertaUiHubs.feedText() removes duplicate boxing_main_result/gp_result/stakes_result keys so personal & broadcast payloads format cleanly
//   - R4-H8-009: AAA Noir Shell aligns People (discover) under Syndicate and Big Scores (scores) under Empire without pillar jump / pill vanish
//   - R4-H8-010: public/agent-launcher.js catches network errors (zero uncaught promise rejections) and reverts #live-policy-select on builder failure
//   - R4-H8-011: #btn-create-instant disabled + in-flight guard prevents duplicate POST /v1/character on rapid double-tap
//   - R4-H8-012: OmertaFlavor.line() stops HTML-entity-escaping plain-text punctuation (apostrophes/ampersands) while stripping raw HTML tags
//   - R4-H8-013: Agent sessions on / skip polling human-only GET /v1/gateway/preparations (zero 403 console errors) and hide Consigliere buttons
//   - R4-H8-014: Black-Ledger Cash Auction UI displays pendingRelicCrates and Claim Pending Relic Crate button (POST /v1/auction/cash/claim-relic)
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.INVITE_MODE = 'off';
process.env.CSP_ENFORCE = 'on';
process.env.CLUE_DROP_P = '0';
process.env.CHAIN_RPC_URL = '';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';
import { PACING } from '../src/rules.ts';
import { dailyCaperSeedOf } from '../src/caper.ts';
import { dayOf } from '../src/rules.ts';

if (process.env.DATABASE_URL) {
  throw new Error('test/audit-r4-f8.js requires disposable in-memory/PGlite DB; clear DATABASE_URL.');
}

function resolveBrowser() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  try {
    const p = chromium.executablePath();
    if (p && fs.existsSync(p)) return p;
  } catch { /* ignore */ }
  const caches = [...new Set([
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright'),
    process.env.HOME && path.join(process.env.HOME, '.cache', 'ms-playwright'),
  ].filter(Boolean))];
  for (const cache of caches) {
    let versions;
    try { versions = fs.readdirSync(cache).filter((entry) => entry.startsWith('chromium')).sort().reverse(); }
    catch { continue; }
    for (const version of versions) {
      for (const rel of [
        'chrome-win64/chrome.exe', 'chrome-win/chrome.exe',
        'chrome-headless-shell-win64/headless_shell.exe', 'chrome-headless-shell-win/headless_shell.exe',
        'chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-linux/headless_shell',
        'chrome-headless-shell-linux64/headless_shell',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      ]) {
        const candidate = path.join(cache, version, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
  ].find((candidate) => fs.existsSync(candidate));
}

const executablePath = resolveBrowser();
assert.ok(executablePath, 'Chromium/Chrome executable required for R4-F8 browser verification');

const checks = [];
async function check(name, fn) {
  await fn();
  checks.push(name);
  console.log(`  ✓ ${name}`);
}

const app = await buildServer();
const pool = app.pool;
let browser;

const api = async (method, url, { token, body } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method !== 'GET' ? { 'idempotency-key': crypto.randomUUID() } : {}),
    },
    payload: body,
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

const mkUser = async (name, { agent = false, level = 1, cash = 0, ammo = 0, energy = 100 } = {}) => {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const a = await api('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
    assert.equal(a.code, 200, JSON.stringify(a.body));
    token = a.body.token;
    await api('POST', '/v1/auth/guest/bootstrap/ack', { token, body: {} });
  } else {
    const g = await api('POST', '/v1/auth/guest', { body: {} });
    assert.equal(g.code, 200, JSON.stringify(g.body));
    token = g.body.token;
  }
  const c = await api('POST', '/v1/character', { token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = (await api('GET', '/v1/me', { token })).body.character;
  const acctId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  if (level > 1) {
    const respect = Math.ceil(PACING.LEVEL_DIVISOR * level * level + 20);
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [me.id, respect]);
  }
  if (cash > 0) {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [me.id, cash]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
      [crypto.randomUUID(), me.id, cash],
    );
  }
  if (ammo > 0) {
    await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [me.id, ammo]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'ammo',$3,'ammo:buy')",
      [crypto.randomUUID(), me.id, ammo],
    );
  }
  if (energy !== 100) {
    await pool.query('UPDATE characters SET energy=$2 WHERE id=$1', [me.id, energy]);
  }
  return { token, id: me.id, accountId: acctId, name };
};

const dismissOverlayModals = async (page) => {
  for (let i = 0; i < 4; i++) {
    const visible = await page.locator('.modal-bg:not(.hidden)').count();
    if (!visible) break;
    await page.keyboard.press('Escape');
    const closeBtn = page.locator('.modal-bg:not(.hidden) button').filter({ hasText: /close|dismiss|later|continue|got it|stay/i }).first();
    if (await closeBtn.count()) await closeBtn.click().catch(() => {});
    await page.waitForTimeout(120);
  }
};

const attachErrorCollectors = (page) => {
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));
  return { consoleErrors, pageErrors };
};

try {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  browser = await chromium.launch({ executablePath, headless: true });

  // ── 1. R4-H8-001: Logout unsubscribes Web Push + scopes endpoint + clears handoff storage ────
  await check('R4-H8-001: #btn-logout unsubscribes Web Push before clearing auth, scopes omerta_push_endpoint, clears handoff storage', async () => {
    const alice = await mkUser('PushAlice');
    const bob = await mkUser('PushBob');
    const sharedEp = 'https://push.example/shared-browser-device-r4';
    const subPayload = {
      endpoint: sharedEp,
      keys: {
        p256dh: crypto.randomBytes(65).toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url'),
      },
    };
    const subRes = await api('POST', '/v1/push/subscribe', { token: alice.token, body: { subscription: subPayload } });
    assert.equal(subRes.code, 200, JSON.stringify(subRes.body));

    const ctx = await browser.newContext({ reducedMotion: 'reduce' });
    await ctx.addInitScript(({ token, accountId, ep, subObj }) => {
      if (!window.name) {
        window.name = 'r4_logout_seeded';
        localStorage.setItem('omerta_token', token);
        localStorage.setItem('omerta_tour2', '1');
        localStorage.setItem('omerta_welcomed', '1');
        localStorage.setItem('omerta_push', '1');
        localStorage.setItem('omerta_push_endpoint', ep);
        localStorage.setItem('omerta_push_endpoint:' + accountId, ep);
        localStorage.setItem('omerta_push_asked', '1');
        localStorage.setItem('omerta_recent_tabs', '["streets"]');
        localStorage.setItem('omerta_ref', 'SomeRef');
        sessionStorage.setItem('omerta_hire_agent', 'SomeArenaBot');
        sessionStorage.setItem('omerta_pvp_target', 'OldRival');
        sessionStorage.setItem('omerta_auto_alias_caper', '1');
        sessionStorage.setItem('omerta_caper_first_play', 'loud');
        sessionStorage.setItem('omerta_post_guest_tab', 'market');
      }
      window.__pushUnsubCalled = false;
      const fakeSub = {
        endpoint: ep,
        toJSON: () => subObj,
        unsubscribe: async () => { window.__pushUnsubCalled = true; return true; },
      };
      const fakeReg = {
        pushManager: {
          getSubscription: async () => fakeSub,
          subscribe: async () => fakeSub,
        },
      };
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
          register: async () => fakeReg,
          getRegistration: async () => fakeReg,
          ready: Promise.resolve(fakeReg),
        },
      });
    }, { token: alice.token, accountId: alice.accountId, ep: sharedEp, subObj: subPayload });

    const page = await ctx.newPage();
    const { consoleErrors, pageErrors } = attachErrorCollectors(page);
    const order = [];
    page.on('request', (req) => {
      const p = new URL(req.url()).pathname;
      if (p === '/v1/push/unsubscribe' || p === '/v1/access/logout') {
        order.push(`${req.method()} ${p} auth=${Boolean(req.headers().authorization)}`);
      }
    });
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.locator('#screen-main:not(.hidden)').waitFor({ timeout: 15000 });
    await page.locator('#game-menu > summary').click();
    await page.locator('#btn-logout').click();
    // Confirm the guest "Burn the papers?" modal
    const yesBtn = page.locator('.modal-bg:not(.hidden) button.act.risk, .modal-bg:not(.hidden) button.act.prime, .modal-bg:not(.hidden) [data-ok], .modal-bg:not(.hidden) button').filter({ hasText: /lose this street|sign out here/i }).first();
    await yesBtn.waitFor({ timeout: 5000 });
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      yesBtn.click(),
    ]);

    assert.ok(order.length >= 2, `Expected unsubscribe + logout requests, got ${JSON.stringify(order)}`);
    assert.equal(order[0], 'POST /v1/push/unsubscribe auth=true', 'Push unsubscribe must fire with auth BEFORE access/logout');
    assert.ok(order.some((x) => x.startsWith('POST /v1/access/logout')), 'Access logout fired after unsubscribe');

    const storageAfter = await page.evaluate((acctId) => ({
      token: localStorage.getItem('omerta_token'),
      push: localStorage.getItem('omerta_push'),
      epLegacy: localStorage.getItem('omerta_push_endpoint'),
      epScoped: localStorage.getItem('omerta_push_endpoint:' + acctId),
      asked: localStorage.getItem('omerta_push_asked'),
      recent: localStorage.getItem('omerta_recent_tabs'),
      ref: localStorage.getItem('omerta_ref'),
      hire: sessionStorage.getItem('omerta_hire_agent'),
      pvp: sessionStorage.getItem('omerta_pvp_target'),
      autoCaper: sessionStorage.getItem('omerta_auto_alias_caper'),
      caperPlay: sessionStorage.getItem('omerta_caper_first_play'),
      postGuest: sessionStorage.getItem('omerta_post_guest_tab'),
    }), alice.accountId);
    for (const [k, v] of Object.entries(storageAfter)) {
      assert.equal(v, null, `Storage key ${k} must be cleared after sign-out (got ${JSON.stringify(v)})`);
    }

    // Verify Account A's push_subscriptions row was deleted so Account B can now subscribe cleanly
    const dbRows = (await pool.query('SELECT account_id FROM push_subscriptions WHERE endpoint=$1', [sharedEp])).rows;
    assert.equal(dbRows.length, 0, 'Account A push_subscriptions row deleted on sign-out');
    const bobSub = await api('POST', '/v1/push/subscribe', { token: bob.token, body: { subscription: subPayload } });
    assert.equal(bobSub.code, 200, `Account B should now subscribe cleanly on shared endpoint: ${JSON.stringify(bobSub.body)}`);

    assert.deepEqual(pageErrors, [], `Zero pageerrors during logout flow: ${pageErrors}`);
    assert.deepEqual(consoleErrors, [], `Zero console.errors during logout flow: ${consoleErrors}`);
    await ctx.close();
  });

  // ── 2. R4-H8-002 & R4-H8-010: /play launcher preserves JWT on 503/429/network/death + zero uncaught rejections + policy revert ──
  await check('R4-H8-002 & R4-H8-010: /play preserves 90-day JWT on 503/429/network/PvP-death, catches rejections, reverts #live-policy-select', async () => {
    const ctx = await browser.newContext({ reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    const { pageErrors } = attachErrorCollectors(page);

    await page.goto(`${base}/play`, { waitUntil: 'domcontentloaded' });
    await page.locator('#launchpad-root:not([hidden])').waitFor({ timeout: 10000 });
    await page.locator('#launch-name').fill('Quartz R4Bot');
    await page.locator('#btn-launch-agent').click();
    await page.locator('#launcher-live:not([hidden])').waitFor({ timeout: 15000 });
    // Stop browser autopilot so background ticks don't race our route mocks
    const toggleBtn = page.locator('#btn-toggle-autopilot');
    if (/Pause/i.test(await toggleBtn.textContent())) await toggleBtn.click();

    const savedRaw = await page.evaluate(() => localStorage.getItem('omerta_agent_launcher_v1'));
    assert.ok(savedRaw, 'Agent launcher saved session in localStorage');
    const saved = JSON.parse(savedRaw);
    assert.ok(saved.token, 'Saved session contains 90-day JWT');

    // (a) Simulate transient HTTP 503 on GET /v1/session -> JWT MUST stay intact + retry banner shown
    await page.route('**/v1/session', (route) => route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'db_down', message: 'Restarting database.' }),
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#launcher-resume-banner').waitFor({ timeout: 10000 });
    const after503 = await page.evaluate(() => JSON.parse(localStorage.getItem('omerta_agent_launcher_v1') || 'null'));
    assert.equal(after503?.token, saved.token, 'HTTP 503 must NEVER wipe 90-day agent JWT');
    assert.equal(await page.locator('#btn-retry-resume').isVisible(), true, 'Retry connection button visible on 503');

    // (b) Simulate HTTP 429 on GET /v1/session -> JWT MUST stay intact
    await page.unroute('**/v1/session');
    await page.route('**/v1/session', (route) => route.fulfill({
      status: 429,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'rate_limit', message: 'Slow down.' }),
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#launcher-resume-banner').waitFor({ timeout: 10000 });
    const after429 = await page.evaluate(() => JSON.parse(localStorage.getItem('omerta_agent_launcher_v1') || 'null'));
    assert.equal(after429?.token, saved.token, 'HTTP 429 must NEVER wipe 90-day agent JWT');

    // (c) Simulate network abort on GET /v1/session -> JWT intact + ZERO uncaught promise rejections
    await page.unroute('**/v1/session');
    await page.route('**/v1/session', (route) => route.abort('failed'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#launcher-resume-banner').waitFor({ timeout: 10000 });
    const afterAbort = await page.evaluate(() => JSON.parse(localStorage.getItem('omerta_agent_launcher_v1') || 'null'));
    assert.equal(afterAbort?.token, saved.token, 'Network failure must NEVER wipe 90-day agent JWT');

    // (d) Simulate PvP death (authed: true, hasCharacter: false) -> JWT intact + respawn prompt shown
    await page.unroute('**/v1/session');
    await page.route('**/v1/session', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ authed: true, accountId: 'acc-dead', agent: true, hasCharacter: false }),
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#launcher-setup:not([hidden])').waitFor({ timeout: 10000 });
    const afterDeath = await page.evaluate(() => JSON.parse(localStorage.getItem('omerta_agent_launcher_v1') || 'null'));
    assert.equal(afterDeath?.token, saved.token, 'PvP death (hasCharacter: false) must NEVER wipe 90-day agent JWT');
    assert.match(await page.locator('#launcher-error').textContent(), /respawn|no living character/i);
    assert.match(await page.locator('#btn-launch-agent').textContent(), /RESPAWN/i);

    // (e) Restore real /v1/session -> verify switchArchetype & toggleCloudShift catch network abort + revert #live-policy-select
    await page.unroute('**/v1/session');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#launcher-live:not([hidden])').waitFor({ timeout: 10000 });
    await page.route('**/v1/agent/builder', (route) => route.abort('failed'));
    await page.locator('#live-policy-select').selectOption('quartermaster_smuggler');
    await page.waitForTimeout(250);
    assert.equal(await page.locator('#live-policy-select').inputValue(), 'conservative_earner',
      '#live-policy-select must revert to prior state.policy when /v1/agent/builder fails');
    assert.equal(await page.locator('#live-policy-select').isDisabled(), false, '#live-policy-select re-enabled after failure');

    await page.route('**/v1/agent/shift', (route) => route.abort('failed'));
    await page.locator('#btn-toggle-shift').click();
    await page.waitForTimeout(250);
    assert.equal(await page.locator('#btn-toggle-shift').isDisabled(), false, '#btn-toggle-shift re-enabled after failure');
    await page.unroute('**/v1/agent/builder');
    await page.unroute('**/v1/agent/shift');

    // (f) Explicit 401 revoked token -> DOES clear localStorage['omerta_agent_launcher_v1']
    await page.route('**/v1/session', (route) => route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'token_revoked', message: 'Revoked.' }),
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#launcher-setup:not([hidden])').waitFor({ timeout: 10000 });
    const after401 = await page.evaluate(() => localStorage.getItem('omerta_agent_launcher_v1'));
    assert.equal(after401, null, 'Explicit 401 must clear invalid saved session');

    assert.deepEqual(pageErrors, [], `Zero uncaught promise rejections / pageerrors on /play: ${pageErrors}`);
    await ctx.close();
  });

  // ── 3. R4-H8-003: Turf Skirmish human UI button in renderMap() + /arena CTA ──────────────────
  await check('R4-H8-003: Turf Skirmish button renders in renderMap() for Lv20+ humans, executes skirmish, disables on cooldown & for rookies', async () => {
    const holderBoss = await mkUser('Holder Don', { level: 35, cash: 1_500_000 });
    const gangRes = await api('POST', '/v1/gangs', { token: holderBoss.token, body: { name: 'Dockside Kings', tag: 'DSK' } });
    assert.equal(gangRes.code, 200, JSON.stringify(gangRes.body));
    const gangId = gangRes.body.gangId;
    await pool.query('UPDATE gangs SET treasury = treasury + 500000 WHERE id=$1', [gangId]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,NULL,'cash',500000,'territory:income',$2)",
      [crypto.randomUUID(), gangId],
    );
    await pool.query("UPDATE districts SET holder_gang=$1, npc_holder=NULL, garrison=12000 WHERE id='docks'", [gangId]);

    const skirmisher = await mkUser('Turf Human', { level: 25, cash: 20_000, ammo: 30, energy: 100 });
    const rookie = await mkUser('Rookie Atlas', { level: 1, cash: 1000, ammo: 20, energy: 100 });

    // Verify /arena CTA points to /?tab=map
    const arenaCtx = await browser.newContext({ reducedMotion: 'reduce' });
    const arenaPage = await arenaCtx.newPage();
    await arenaPage.goto(`${base}/arena`, { waitUntil: 'networkidle' });
    const skirmHref = await arenaPage.locator('a.hire-pill', { hasText: /Run Turf Skirmish/i }).getAttribute('href');
    assert.ok(skirmHref && skirmHref.startsWith('/?tab=map'), `/arena Turf Skirmish CTA must link to /?tab=map (got ${skirmHref})`);
    await arenaCtx.close();

    // Rookie sees disabled skirmish button explaining Lv20 unlock
    const rookieCtx = await browser.newContext({ reducedMotion: 'reduce' });
    await rookieCtx.addInitScript((tok) => {
      localStorage.setItem('omerta_token', tok);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
      localStorage.setItem('omerta_alltabs', '1');
    }, rookie.token);
    const rookiePage = await rookieCtx.newPage();
    await rookiePage.goto(`${base}/?tab=map&district=docks`, { waitUntil: 'domcontentloaded' });
    await rookiePage.locator('#tab-map.on [data-skirmish-district="docks"]').first().waitFor({ timeout: 15000 });
    const rookieBtn = rookiePage.locator('#city-atlas-dossier [data-skirmish-district="docks"]');
    assert.equal(await rookieBtn.isDisabled(), true, 'Level 1 rookie must see Turf Skirmish button disabled');
    assert.match(await rookieBtn.getAttribute('title') || '', /Level 20/i);
    await rookieCtx.close();

    // Lv25 human clicks Turf Skirmish button -> executes real POST /v1/districts/docks/skirmish!
    process.env.TURF_SKIRMISH_P = '1';
    const ctx = await browser.newContext({ reducedMotion: 'reduce' });
    await ctx.addInitScript((tok) => {
      localStorage.setItem('omerta_token', tok);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
    }, skirmisher.token);
    const page = await ctx.newPage();
    const { consoleErrors, pageErrors } = attachErrorCollectors(page);
    await page.goto(`${base}/?tab=map&district=docks`, { waitUntil: 'domcontentloaded' });
    const btn = page.locator('#city-atlas-dossier [data-skirmish-district="docks"]');
    await btn.waitFor({ timeout: 15000 });
    await dismissOverlayModals(page);
    assert.equal(await btn.isDisabled(), false, 'Lv25 human with 100 en & 30 ammo sees enabled Turf Skirmish button');
    assert.match(await btn.textContent(), /Turf Skirmish.*\$5,000/);

    const [skirmResp] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/v1/districts/docks/skirmish') && r.request().method() === 'POST'),
      btn.click(),
    ]);
    assert.equal(skirmResp.status(), 200, 'Turf skirmish button executed POST /v1/districts/docks/skirmish -> 200');
    const body = await skirmResp.json();
    assert.equal(body.op, 'turf_skirmish');
    assert.equal(body.won, true);

    // After re-render, button disables for cooldown
    await page.waitForFunction(() => {
      const b = document.querySelector('#city-atlas-dossier [data-skirmish-district="docks"]');
      return Boolean(b && b.disabled && /CD/.test(b.textContent || ''));
    }, { timeout: 10000 });

    delete process.env.TURF_SKIRMISH_P;
    assert.deepEqual(pageErrors, [], `Zero pageerrors on Turf Skirmish UI: ${pageErrors}`);
    assert.deepEqual(consoleErrors, [], `Zero console.errors on Turf Skirmish UI: ${consoleErrors}`);
    await ctx.close();
  });

  // ── 4. R4-H8-004: Fieldwork Materials Exchange ownership across rename & heir respawn ────────
  await check('R4-H8-004: Materials Exchange shows Cancel Listing after rookie rename AND after heir respawn', async () => {
    const trader = await mkUser('OldRookieAlias', { level: 2, cash: 5000 });
    // Grant 2x material:salvaged_steel to account inventory directly
    await pool.query(
      `INSERT INTO item_stacks (owner_scope, owner_id, template_id, quality, quantity)
       VALUES ('account', $1, 'material:salvaged_steel', 'standard', 2)
       ON CONFLICT (owner_scope, owner_id, template_id, quality) DO UPDATE SET quantity = item_stacks.quantity + 2, updated_at = now()`,
      [trader.accountId],
    );
    const listRes = await api('POST', '/v1/market/wg/list', {
      token: trader.token,
      body: { templateId: 'material:salvaged_steel', qty: 1, price: 500 },
    });
    assert.equal(listRes.code, 200, JSON.stringify(listRes.body));
    const listingId = listRes.body.id;

    // Free rookie rename
    const renameRes = await api('POST', '/v1/vanity/name', { token: trader.token, body: { name: 'RealStreetName', rookieFree: true } });
    assert.equal(renameRes.code, 200, JSON.stringify(renameRes.body));

    const ctx = await browser.newContext({ reducedMotion: 'reduce' });
    await ctx.addInitScript((tok) => {
      localStorage.setItem('omerta_token', tok);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
      localStorage.setItem('omerta_alltabs', '1');
    }, trader.token);
    const page = await ctx.newPage();
    const { consoleErrors, pageErrors } = attachErrorCollectors(page);
    await page.goto(`${base}/?tab=fieldwork`, { waitUntil: 'domcontentloaded' });
    const card = page.locator(`[data-fieldwork-wg-listing="${listingId}"]`);
    await card.waitFor({ timeout: 15000 });
    assert.match(await card.textContent(), /Cancel Listing/, 'Renamed character sees Cancel Listing on own escrowed material');
    assert.doesNotMatch(await card.textContent(), /Buy \(\$500\)/, 'Renamed character must NOT see Buy on own listing');

    // Now simulate PvP death + heir respawn (new character ID & name on same accountId)
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [trader.id]);
    const heirRes = await api('POST', '/v1/character', { token: trader.token, body: { name: 'HeirStreetName' } });
    assert.equal(heirRes.code, 200, JSON.stringify(heirRes.body));

    await page.goto(`${base}/?tab=fieldwork`, { waitUntil: 'domcontentloaded' });
    await card.waitFor({ timeout: 15000 });
    assert.match(await card.textContent(), /Cancel Listing/, 'Respawned heir on same accountId still sees Cancel Listing');

    assert.deepEqual(pageErrors, [], `Zero pageerrors on Fieldwork exchange: ${pageErrors}`);
    assert.deepEqual(consoleErrors, [], `Zero console.errors on Fieldwork exchange: ${consoleErrors}`);
    await ctx.close();
  });

  // ── 5. R4-H8-005 & R4-H8-006 & R4-H8-007 & R4-H8-009 & R4-H8-014 (Returning Veteran Session) ──
  await check('R4-H8-005, 006, 007, 009, 014: /arena auction CTA, Caper deep link for Lv5+, dormant portfolio zero 400s, Noir Shell People/Big Scores, pendingRelicCrates claim', async () => {
    const vet = await mkUser('Don Veteran', { level: 30, cash: 500_000 });
    // Mark onboarding done so login hook doesn't artificially push to start
    await pool.query(
      "UPDATE account_persistent SET onboard = '{\"done\":[\"ob_crime\",\"ob_train\",\"ob_travel\",\"ob_car\",\"ob_front\",\"ob_family\",\"ob_market\"]}' WHERE account_id=$1",
      [vet.accountId],
    );
    // Seed 1 pending Black-Ledger relic crate
    await pool.query(
      "INSERT INTO telemetry (id, account_id, event, props) VALUES ($1,$2,'cash_auction_pending_relic',$3)",
      [crypto.randomUUID(), vet.accountId, JSON.stringify({ lotId: 'lot-r4', title: 'Immortal Relic Crate' })],
    );

    // (a) R4-H8-005: /arena Black-Ledger CTA href is /?tab=market#market-cash-auction
    const arenaCtx = await browser.newContext({ reducedMotion: 'reduce' });
    const arenaPage = await arenaCtx.newPage();
    await arenaPage.goto(`${base}/arena`, { waitUntil: 'networkidle' });
    const aucHref = await arenaPage.locator('a.hire-pill', { hasText: /Inspect Black Ledger/i }).getAttribute('href');
    assert.equal(aucHref, '/?tab=market#market-cash-auction', '/arena Black-Ledger CTA must point to /?tab=market#market-cash-auction');
    await arenaCtx.close();

    const ctx = await browser.newContext({ reducedMotion: 'reduce' });
    await ctx.addInitScript((tok) => {
      localStorage.setItem('omerta_token', tok);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
    }, vet.token);
    const page = await ctx.newPage();
    const { consoleErrors, pageErrors } = attachErrorCollectors(page);
    const badResponses = [];
    const identityRequests = [];
    page.on('response', (res) => {
      const p = new URL(res.url()).pathname;
      if (p === '/v1/identity/readiness') identityRequests.push(res.status());
      if (res.status() >= 400 && p.startsWith('/v1/')) badResponses.push(`${res.status()} ${p}`);
    });

    // (b) R4-H8-005 + R4-H8-014: Visiting legacy /?tab=auction lands on tab-market with #market-cash-auction AND pendingRelicCrates claim button
    await page.goto(`${base}/?tab=auction`, { waitUntil: 'domcontentloaded' });
    await page.locator('#tab-market.on #market-cash-auction').waitFor({ timeout: 15000 });
    await dismissOverlayModals(page);
    const claimBtn = page.locator('#mk-cash-auc-claim-relic');
    await claimBtn.waitFor({ timeout: 10000 });
    assert.match(await page.locator('#mk-pending-relics').textContent(), /1 PENDING RELIC CRATE/i);
    const [claimResp] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/v1/auction/cash/claim-relic') && r.request().method() === 'POST'),
      claimBtn.click(),
    ]);
    assert.equal(claimResp.status(), 200);
    const claimBody = await claimResp.json();
    assert.equal(claimBody.claimed, 1, 'Claim Pending Relic Crate claimed 1 deferred crate');
    await page.locator('#mk-cash-auc-claim-relic').waitFor({ state: 'detached', timeout: 10000 });

    // (c) R4-H8-007: Opening Going Legit (/?tab=portfolio) on dormant server fires ZERO /v1/identity/readiness requests & zero 400s
    await page.goto(`${base}/?tab=portfolio`, { waitUntil: 'domcontentloaded' });
    await page.locator('#tab-portfolio.on #capital-overview').waitFor({ timeout: 15000 });
    await page.waitForTimeout(300);
    assert.deepEqual(identityRequests, [], 'Dormant server must not poll /v1/identity/readiness on portfolio load');
    assert.match(await page.locator('#tab-portfolio').textContent(), /Character wallet checkout is currently unavailable/i);

    // (d) R4-H8-006: Returning Lv30 veteran visiting /?caperAuto=1&caper=<seed> (no tab= param) lands on start with Caper opened
    const todaySeed = dailyCaperSeedOf(dayOf());
    await page.goto(`${base}/?caperAuto=1&caper=${encodeURIComponent(todaySeed)}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#tab-start.on [data-ux-progression="caper"]').waitFor({ timeout: 15000 });
    await page.waitForFunction(() => {
      const cap = document.querySelector('#tab-start.on [data-ux-progression="caper"]');
      return Boolean(cap && /Stop 1\/5|Start Case|Quiet/i.test(cap.textContent || ''));
    }, { timeout: 15000 });

    // (e) R4-H8-009: AAA Noir Shell pillar consistency for People (discover) & Big Scores (scores)
    await dismissOverlayModals(page);
    await page.locator('#noir-primary-nav [data-noir-tab="family"]').click();
    await page.locator('#tab-family.on').waitFor({ timeout: 10000 });
    const familyPills = await page.locator('#aaa-hub-rail .aaa-hub-pill').allTextContents();
    assert.deepEqual(familyPills, ['Family', 'Crew', 'People'], 'Syndicate hub rail omits duplicate Big Scores and includes People');
    await page.locator('#aaa-hub-rail [data-hub-tab="discover"]').click();
    await page.locator('#tab-discover.on').waitFor({ timeout: 10000 });
    const activePillarAfterPeople = await page.locator('#noir-primary-nav .noir-nav-item.is-active').getAttribute('data-noir-tab');
    assert.equal(activePillarAfterPeople, 'family', 'Clicking People stays on Syndicate pillar');
    assert.equal(await page.locator('#aaa-hub-rail [data-hub-tab="discover"].is-active').count(), 1, 'People pill stays visible and active');

    await page.locator('#noir-primary-nav [data-noir-tab="empire"]').click();
    await page.locator('#tab-empire.on').waitFor({ timeout: 10000 });
    await page.locator('#aaa-hub-rail [data-hub-tab="scores"]').click();
    await page.locator('#tab-scores.on').waitFor({ timeout: 10000 });
    const activePillarAfterScores = await page.locator('#noir-primary-nav .noir-nav-item.is-active').getAttribute('data-noir-tab');
    assert.equal(activePillarAfterScores, 'empire', 'Clicking Big Scores stays on Empire pillar');
    assert.equal(await page.locator('#aaa-hub-rail [data-hub-tab="scores"].is-active').count(), 1, 'Big Scores pill stays active');

    assert.deepEqual(badResponses, [], `Zero 4xx/5xx API responses across veteran flows: ${JSON.stringify(badResponses)}`);
    assert.deepEqual(pageErrors, [], `Zero pageerrors across veteran flows: ${pageErrors}`);
    assert.deepEqual(consoleErrors, [], `Zero console.errors across veteran flows: ${consoleErrors}`);
    await ctx.close();
  });

  // ── 6. R4-H8-008 & R4-H8-012: Live Chromium verification of OmertaUiHubs.feedText & OmertaFlavor ──
  await check('R4-H8-008 & R4-H8-012: OmertaUiHubs.feedText formats personal & broadcast payloads; OmertaFlavor avoids double-escaping', async () => {
    const u = await mkUser('Formatter Check');
    const ctx = await browser.newContext({ reducedMotion: 'reduce' });
    await ctx.addInitScript((tok) => {
      localStorage.setItem('omerta_token', tok);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
    }, u.token);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.locator('#screen-main:not(.hidden)').waitFor({ timeout: 15000 });

    const out = await page.evaluate(() => {
      const ft = window.OmertaUiHubs.feedText;
      const fl = window.OmertaFlavor.line;
      const fb = window.createOmertaFeedback;
      let flavorLine = '';
      for (let i = 0; i < 20; i++) {
        const candidate = fl('success', { mark: "O'Malley & Sons", crimeId: 'pick', seed: String(i) });
        if (candidate.includes("O'Malley")) { flavorLine = candidate; break; }
      }
      const xssLines = Array.from({ length: 20 }, (_, i) => fl('success', { mark: '<img src=x onerror=alert(1)>', crimeId: 'pick', seed: String(i) }));
      const receiptHtml = fb.receiptMarkup({
        id: '1', label: 'Pickpocket', at: '12:00', atIso: new Date().toISOString(),
        state: 'success', outcome: true, summary: 'Clean score', delta: 'cash +$100',
        flavour: flavorLine,
        feedback: { verified: true, changes: [{ key: 'cash', delta: 100 }], trades: [], milestones: [], netCash: 100 },
      });
      const tmp = document.createElement('div');
      tmp.innerHTML = receiptHtml;
      return {
        boxLoss: ft({ type: 'boxing_main_result', won: false, card: 'Iron Joe v Kid Glass', belt: false, purse: 0 }),
        boxWin: ft({ type: 'boxing_main_result', won: true, card: 'Iron Joe v Kid Glass', belt: true, purse: 50000 }),
        boxPub: ft({ type: 'boxing_main_result', card: 'Iron Joe v Kid Glass', winner: 'Iron Joe', belt: true }),
        stakesPers: ft({ type: 'stakes_result', place: 1, of: 6, payout: 50000, racer: 'Midnight Express' }),
        stakesPub: ft({ type: 'stakes_result', winner: 'Midnight Express', pool: 50000, runners: 6 }),
        gpPers: ft({ type: 'gp_result', place: 2, of: 8, payout: 12000 }),
        gpPub: ft({ type: 'gp_result', winner: 'Vince', pool: 25000, runners: 8 }),
        flavorLine,
        xssLines,
        receiptFlavourText: tmp.querySelector('.ux-receipt-flavour')?.textContent || '',
      };
    });

    assert.match(out.boxLoss, /Iron Joe v Kid Glass.*your man lost it/i);
    assert.doesNotMatch(out.boxLoss, /took the win/i);
    assert.match(out.boxWin, /YOUR MAN TOOK IT.*THE BELT.*\$50,000/);
    assert.match(out.boxPub, /Iron Joe took the win and the belt/);
    assert.match(out.stakesPers, /Midnight Express ran 1 of 6 in the Stakes — \$50,000/);
    assert.match(out.stakesPub, /Midnight Express took the \$50,000 purse/);
    assert.match(out.gpPers, /finished 2 of 8.*\$12,000/);
    assert.match(out.gpPub, /Vince took the \$25,000 pool/);

    assert.ok(out.flavorLine.includes("O'Malley & Sons"), `Plain-text flavor line preserves apostrophe & ampersand: ${out.flavorLine}`);
    assert.ok(!out.flavorLine.includes('&#39;') && !out.flavorLine.includes('&amp;'), `No HTML entities in plain-text flavor line: ${out.flavorLine}`);
    for (const xl of out.xssLines) {
      assert.ok(!xl.includes('<img') && !xl.includes('>'), `Raw HTML tags stripped cleanly: ${xl}`);
    }
    assert.equal(out.receiptFlavourText, out.flavorLine, 'receiptMarkup escapes once at HTML sink without double-escaping');
    await ctx.close();
  });

  // ── 7. R4-H8-011: #btn-create-instant double-tap guard prevents duplicate POST /v1/character ──
  await check('R4-H8-011: #btn-create-instant disables immediately and blocks duplicate POST /v1/character under latency', async () => {
    const g = await api('POST', '/v1/auth/guest', { body: {} });
    assert.equal(g.code, 200);
    const ctx = await browser.newContext({ reducedMotion: 'reduce' });
    await ctx.addInitScript((tok) => {
      localStorage.setItem('omerta_token', tok);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
    }, g.body.token);
    const page = await ctx.newPage();
    const { consoleErrors, pageErrors } = attachErrorCollectors(page);
    let postCount = 0;
    await page.route('**/v1/character', async (route) => {
      if (route.request().method() === 'POST') {
        postCount++;
        await new Promise((r) => setTimeout(r, 300));
      }
      await route.continue();
    });

    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.locator('#screen-create:not(.hidden)').waitFor({ timeout: 15000 });
    // Clear the expected initial 404 /v1/projections/player (no_character) that routes to #screen-create
    consoleErrors.length = 0;
    await page.locator('#btn-create-instant').click();
    const statesAfter1st = await page.evaluate(() => ({
      instantDisabled: document.getElementById('btn-create-instant')?.disabled,
      submitDisabled: document.getElementById('btn-create')?.disabled,
      rollDisabled: document.getElementById('btn-roll-name')?.disabled,
    }));
    assert.equal(statesAfter1st.instantDisabled, true, '#btn-create-instant must be disabled immediately on 1st click');
    assert.equal(statesAfter1st.submitDisabled, true, '#btn-create must be disabled immediately on 1st click');
    assert.equal(statesAfter1st.rollDisabled, true, '#btn-roll-name must be disabled while creating');

    // Attempt a rapid second activation via JS dispatch AND click force
    await page.evaluate(() => {
      document.getElementById('btn-create-instant')?.click();
      document.getElementById('character-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await page.locator('#screen-main:not(.hidden)').waitFor({ timeout: 15000 });
    assert.equal(postCount, 1, `Expected exactly 1 POST /v1/character under double-tap, got ${postCount}`);
    assert.deepEqual(pageErrors, [], `Zero pageerrors on instant create: ${pageErrors}`);
    assert.deepEqual(consoleErrors, [], `Zero console.errors on instant create: ${consoleErrors}`);
    await ctx.close();
  });

  // ── 8. R4-H8-013: Agent session on / skips GET /v1/gateway/preparations (zero 403s) ──────────
  await check('R4-H8-013: Agent session loading / never polls GET /v1/gateway/preparations and hides Consigliere controls', async () => {
    const bot = await mkUser('BotTester R4', { agent: true, level: 5 });
    const ctx = await browser.newContext({ reducedMotion: 'reduce' });
    await ctx.addInitScript((tok) => {
      localStorage.setItem('omerta_token', tok);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
    }, bot.token);
    const page = await ctx.newPage();
    const { consoleErrors, pageErrors } = attachErrorCollectors(page);
    const prepHits = [];
    page.on('request', (req) => {
      if (new URL(req.url()).pathname.startsWith('/v1/gateway/')) prepHits.push(req.url());
    });

    await page.goto(`${base}/?tab=start`, { waitUntil: 'domcontentloaded' });
    await page.locator('#tab-start.on').waitFor({ timeout: 15000 });
    await page.waitForTimeout(400);

    assert.deepEqual(prepHits, [], `Agent session must never poll /v1/gateway/* (saw ${JSON.stringify(prepHits)})`);
    assert.equal(await page.locator('#btn-consigliere-drawer').evaluate((el) => el.classList.contains('hidden')), true,
      '#btn-consigliere-drawer must be hidden for agent sessions');
    assert.equal(await page.locator('#btn-menu-consigliere').evaluate((el) => el.classList.contains('hidden')), true,
      '#btn-menu-consigliere must be hidden for agent sessions');
    assert.deepEqual(pageErrors, [], `Zero pageerrors on agent session boot: ${pageErrors}`);
    assert.deepEqual(consoleErrors, [], `Zero console.errors (no 403s) on agent session boot: ${consoleErrors}`);
    await ctx.close();
  });

  console.log(`\naudit-r4-f8: PASS (${checks.length} checks covering all 14 findings R4-H8-001..R4-H8-014)`);
} finally {
  await browser?.close();
  await app.close();
}
