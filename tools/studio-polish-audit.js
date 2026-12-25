#!/usr/bin/env node
// ── STUDIO POLISH AUDIT & AAA DIRECTOR SCREENSHOT HARNESS ───────────────────────────────────────
// Boots the real app against disposable in-memory PGlite, drives Chromium across phone (375x667)
// and desktop (1440x900) in the unified AAA Noir Command UI, captures director screenshots when
// --shots <dir> is passed, and verifies concrete Studio Polish metrics:
//   1. Zero horizontal overflow on phone and desktop across Landing, Start, Streets, Scores, Garage, Map
//   2. First-10-seconds primary CTA visible above the fold on Landing and L1 Start Here
//   3. Forever Loops (Daily Caper + 3-Horizon Rail) hydrated from /v1/home and unfolded
//   4. Zero collision between #ux-screen-tools and #noir-screen-heading
//   5. Living District Stage (#aaa-district-stage) mounted + Level-1 Three.js 3D City on Desktop Map
//   6. Streets primary crime button visible above the fold on BOTH 1440x900 desktop AND 375x667 phone
//   7. Garage primary CTA above the fold on 1440x900 desktop + mobile controls >= 44px
//   8. Tab-switch DOM mutation churn & JS heap delta telemetry
//   9. First-session feel pulse (#start-session-pulse) appears after job #1 and submits cleanly
//
// Usage:
//   npm run studio:audit
//   node tools/studio-polish-audit.js --shots C:/tmp/omerta-studio-shots
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { buildServer } from '../test/server-fixture.js';

assert(!process.env.DATABASE_URL, 'Refuse to run studio-polish-audit with DATABASE_URL set; use disposable in-memory PGlite.');
process.env.INVITE_MODE = 'off';
process.env.RATE_LIMIT = 'off';

function argValue(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function resolveBrowser() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  const candidates = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ];
  return candidates.find((p) => fs.existsSync(p)) || undefined;
}

const shotsDir = argValue('--shots', process.env.STUDIO_AUDIT_SHOTS || '');
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

const app = await buildServer();
let browser;
try {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const api = async (method, url, token, payload) => {
    const res = await app.inject({ method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload });
    assert.equal(res.statusCode, 200, `${method} ${url} returned ${res.statusCode}`);
    return res.json();
  };

  const executablePath = resolveBrowser();
  browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true });

  const { token } = await api('POST', '/v1/auth/guest');
  await api('POST', '/v1/character', token, { name: 'Studio Lead' });

  const results = [];

  // Capture Landing threshold on desktop & mobile
  for (const [size, vp] of [['1440', { width: 1440, height: 900 }], ['375', { width: 375, height: 667 }]]) {
    const ctx = await browser.newContext({ viewport: vp, serviceWorkers: 'block' });
    await ctx.route('**/*', (r) => (r.request().url().startsWith(`${origin}/`) ? r.continue() : r.abort()));
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(origin + '/', { waitUntil: 'networkidle' });
    await page.locator('#btn-guest').waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(250);
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `landing-aaa-${size}.png`) });
    const landCheck = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ctaBottom: Math.round(document.getElementById('btn-guest')?.getBoundingClientRect().bottom || 9999),
      vh: window.innerHeight,
    }));
    assert.deepEqual(pageErrors, [], `landing-${size} uncaught errors`);
    assert.ok(landCheck.overflow <= 1, `landing-${size} overflow: ${landCheck.overflow}px`);
    assert.ok(landCheck.ctaBottom <= vp.height, `landing-${size} guest CTA must sit above fold (${landCheck.ctaBottom}/${vp.height})`);
    results.push({ surface: 'landing', size, landCheck });
    await ctx.close();
  }

  for (const [size, vp] of [['375', { width: 375, height: 667 }], ['1440', { width: 1440, height: 900 }]]) {
    const ctx = await browser.newContext({ viewport: vp, serviceWorkers: 'block' });
    await ctx.route('**/*', (r) => (r.request().url().startsWith(`${origin}/`) ? r.continue() : r.abort()));
    await ctx.addInitScript((t) => {
      localStorage.setItem('omerta_token', t);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
    }, token);

    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(origin + '/', { waitUntil: 'networkidle' });
    await page.locator('#screen-main:not(.hidden)').waitFor();
    await page.locator('#tab-start.on #start-first-job-go').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('#tab-start.on [data-ux-progression="caper"]').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('#tab-start.on [data-ux-progression="horizons"]').waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(300);

    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `start-aaa-${size}.png`) });

    const startCheck = await page.evaluate(() => {
      const vw = window.innerWidth, vh = window.innerHeight;
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const heading = document.getElementById('noir-screen-heading')?.getBoundingClientRect();
      const tools = document.getElementById('ux-screen-tools')?.getBoundingClientRect();
      const toolsOverlapHeading = Boolean(
        heading && tools && tools.height > 0 && heading.height > 0
        && tools.top < heading.bottom - 2 && tools.bottom > heading.top + 2,
      );
      const firstJobBtn = (document.querySelector('#start-novice-focus .act.prime') || document.getElementById('start-first-job-go'))?.getBoundingClientRect();
      const caper = document.querySelector('#tab-start.on [data-ux-progression="caper"]');
      const horizons = document.querySelector('#tab-start.on [data-ux-progression="horizons"]');
      const stageMounted = Boolean(document.getElementById('aaa-district-stage')?.querySelector('.aaa-stage-art')?.style.backgroundImage);
      const gaugesCount = document.querySelectorAll('#vitals .v-i .v-bar').length;
      return {
        vw, vh, overflow, toolsOverlapHeading, stageMounted, gaugesCount,
        firstJobVisibleInFold: Boolean(firstJobBtn && firstJobBtn.height >= 40 && firstJobBtn.bottom <= vh),
        firstJobBottom: firstJobBtn ? Math.round(firstJobBtn.bottom) : null,
        caperVisible: Boolean(caper && caper.getBoundingClientRect().height > 40 && caper.dataset.noirOpen !== 'false'),
        horizonsVisible: Boolean(horizons && horizons.getBoundingClientRect().height > 40 && horizons.dataset.noirOpen !== 'false'),
      };
    });

    assert.deepEqual(pageErrors, [], `aaa-${size} uncaught page errors`);
    assert.ok(startCheck.overflow <= 1, `aaa-${size} horizontal overflow: ${startCheck.overflow}px`);
    assert.equal(startCheck.toolsOverlapHeading, false, `aaa-${size}: #ux-screen-tools must not overlap #noir-screen-heading`);
    assert.equal(startCheck.stageMounted, true, `aaa-${size}: Living District Stage backdrop must be mounted`);
    assert.equal(startCheck.gaugesCount, 4, `aaa-${size}: Tactical HUD must render 4 segmented resource gauges`);
    assert.equal(startCheck.firstJobVisibleInFold, true, `aaa-${size}: Step-1 first job button must be visible above fold (${startCheck.firstJobBottom}/${vp.height})`);
    assert.equal(startCheck.caperVisible, true, `aaa-${size}: Daily Caper must hydrate from /v1/home and stay unfolded on Start`);
    assert.equal(startCheck.horizonsVisible, true, `aaa-${size}: 3-Horizon Rail must hydrate from /v1/home and stay unfolded on Start`);

    const openTab = async (tabId) => {
      await page.locator('#btn-jump').click();
      await page.locator('#jump-q').fill(tabId);
      await page.locator(`#jump-list [data-jump="${tabId}"]`).first().click();
      await page.locator(`#tab-${tabId}.on`).waitFor({ state: 'visible', timeout: 10000 });
      await page.waitForTimeout(350);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(120);
    };

    const coreTabsCheck = {};
    for (const tabId of ['streets', 'map', 'garage', 'scores']) {
      await openTab(tabId);
      if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${tabId}-aaa-${size}.png`) });
      const tabMetrics = await page.evaluate((id) => {
        const panel = document.getElementById(`tab-${id}`);
        const vh = window.innerHeight;
        const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const visibleControls = [...(panel?.querySelectorAll('button:not([disabled]):not(.hidden), a.act, summary') || [])]
          .filter((el) => {
            const s = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          });
        const smallPhoneTargets = visibleControls
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { text: (el.textContent || '').trim().slice(0, 28), w: Math.round(r.width), h: Math.round(r.height), cls: el.className };
          })
          .filter((b) => b.h < 44 || b.w < 44);
        const crimeBtn = id === 'streets' ? panel?.querySelector('.noir-job-card .verbrow .prime')?.getBoundingClientRect() : null;
        const garageBtn = id === 'garage' ? panel?.querySelector('[data-do="POST /v1/garage/boost"]')?.getBoundingClientRect() : null;
        const mapBox = id === 'map'
          ? (panel?.querySelector('#strategy-command') || panel?.querySelector('.city-atlas'))?.getBoundingClientRect()
          : null;
        return {
          overflow,
          smallPhoneTargets,
          crimeBtnBottom: crimeBtn ? Math.round(crimeBtn.bottom) : null,
          crimeBtnInFold: Boolean(crimeBtn && crimeBtn.bottom <= vh),
          garageBtnBottom: garageBtn ? Math.round(garageBtn.bottom) : null,
          garageBtnInFold: Boolean(garageBtn && garageBtn.bottom <= vh),
          mapTop: mapBox ? Math.round(mapBox.top) : null,
          mapAboveFold: Boolean(mapBox && mapBox.top < vh * 0.55),
          has3dCommandOnMap: id === 'map' ? Boolean(panel?.querySelector('#strategy-command')) : undefined,
        };
      }, tabId);
      assert.ok(tabMetrics.overflow <= 1, `aaa-${size} ${tabId} horizontal overflow: ${tabMetrics.overflow}px`);
      if (size === '375') {
        assert.equal(
          tabMetrics.smallPhoneTargets.length,
          0,
          `aaa-375 ${tabId} has sub-44px touch targets: ${JSON.stringify(tabMetrics.smallPhoneTargets)}`,
        );
      }
      if (tabId === 'streets') {
        assert.equal(
          tabMetrics.crimeBtnInFold,
          true,
          `aaa-${size} Streets primary crime button must sit above the fold (bottom=${tabMetrics.crimeBtnBottom}/${vp.height})`,
        );
      }
      if (size === '1440' && tabId === 'garage') {
        assert.equal(
          tabMetrics.garageBtnInFold,
          true,
          `aaa-1440 Garage primary boost button must sit above the fold (bottom=${tabMetrics.garageBtnBottom}/${vp.height})`,
        );
      }
      if (tabId === 'map') {
        assert.equal(
          tabMetrics.mapAboveFold,
          true,
          `aaa-${size} City Map must start in the top half of the viewport (top=${tabMetrics.mapTop}/${vp.height})`,
        );
        if (size === '1440') {
          assert.equal(tabMetrics.has3dCommandOnMap, true, 'aaa-1440 Level-1 Map must mount the Three.js 3D Strategy Command table');
        }
      }
      coreTabsCheck[tabId] = {
        overflow: tabMetrics.overflow,
        smallPhoneTargets: tabMetrics.smallPhoneTargets.length,
        ...(tabId === 'streets' ? { crimeBtnBottom: tabMetrics.crimeBtnBottom, crimeBtnInFold: tabMetrics.crimeBtnInFold } : {}),
        ...(tabId === 'garage' ? { garageBtnBottom: tabMetrics.garageBtnBottom, garageBtnInFold: tabMetrics.garageBtnInFold } : {}),
        ...(tabId === 'map' ? { mapTop: tabMetrics.mapTop, has3dCommandOnMap: tabMetrics.has3dCommandOnMap } : {}),
      };
    }

    let churn = null;
    if (size === '1440') {
      churn = await page.evaluate(async () => {
        let muts = 0;
        const mo = new MutationObserver((list) => { muts += list.length; });
        mo.observe(document.body, { childList: true, subtree: true, attributes: true });
        const startHeap = performance.memory?.usedJSHeapSize || 0;
        for (const id of ['start', 'streets', 'map', 'family', 'start', 'streets']) {
          const b = document.querySelector(`#noir-primary-nav [data-noir-tab="${id}"]`);
          if (b) b.click();
          await new Promise((r) => setTimeout(r, 300));
        }
        mo.disconnect();
        const endHeap = performance.memory?.usedJSHeapSize || 0;
        return {
          mutationsAcross6Switches: muts,
          heapDeltaKB: Math.round((endHeap - startHeap) / 1024),
        };
      });
    }

    results.push({ mode: 'aaa-noir', size, startCheck, coreTabsCheck, ...(churn ? { churn } : {}) });
    await ctx.close();
  }

  // First-session feel pulse verification after pulling 1st job & claiming ob_crime
  for (let attempt = 0; attempt < 6; attempt++) {
    const pick = await api('POST', '/v1/crimes/pick', token, { approach: 'quiet' });
    if (pick?.success) break;
    await app.pool.query('UPDATE characters SET street_action_at = 0, nerve = 10');
  }
  await api('POST', '/v1/onboard/ob_crime/claim', token);
  {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 667 }, serviceWorkers: 'block' });
    await ctx.route('**/*', (r) => (r.request().url().startsWith(`${origin}/`) ? r.continue() : r.abort()));
    await ctx.addInitScript((t) => {
      localStorage.setItem('omerta_token', t);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
    }, token);
    const page = await ctx.newPage();
    await page.goto(origin + '/', { waitUntil: 'networkidle' });
    await page.locator('#tab-start.on #start-session-pulse').waitFor({ state: 'visible', timeout: 10000 });
    const pulseMinH = await page.locator('#start-session-pulse button').evaluateAll(
      (btns) => Math.min(...btns.map((b) => Math.round(b.getBoundingClientRect().height))),
    );
    assert.ok(pulseMinH >= 44, `First-session pulse buttons must be >=44px on phone (got ${pulseMinH}px)`);
    const fbPost = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/v1/feedback');
    await page.locator('#pulse-crisp').click();
    const fbRes = await fbPost;
    assert.equal(fbRes.status(), 200, 'Crisp pulse submits cleanly to POST /v1/feedback');
    await page.locator('#start-session-pulse').waitFor({ state: 'detached', timeout: 5000 });
    results.push({ stage5Pulse: { pulseMinH, submittedStatus: fbRes.status() } });
    await ctx.close();
  }

  if (shotsDir) fs.writeFileSync(path.join(shotsDir, 'studio-audit.json'), JSON.stringify(results, null, 2));
  console.log('✅ AAA Noir Command Studio Polish Audit PASS (375px phone + 1440px desktop):');
  console.log(JSON.stringify(results, null, 2));
} finally {
  if (browser) await browser.close();
  await app.close();
}
