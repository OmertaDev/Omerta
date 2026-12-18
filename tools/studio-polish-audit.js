#!/usr/bin/env node
// ── STUDIO POLISH AUDIT & DIRECTOR SCREENSHOT HARNESS (Wave 2 / Stages 3 & 4) ──────────────────
// Boots the real app against disposable in-memory PGlite, drives Chromium across phone (375x667)
// and desktop (1440x900) in both Retro and Classic Noir modes, captures director screenshots when
// --shots <dir> is passed, and verifies concrete 10-Point Studio Polish metrics:
//   1. Zero horizontal overflow on phone and desktop
//   2. First-10-seconds primary CTA visible above the fold on Landing and L1 Start Here
//   3. PR #431 Forever Loops (Daily Caper + 3-Horizon Rail) hydrated from /v1/home and unfolded
//   4. Zero collision between #ux-screen-tools and #noir-screen-heading
//   5. Mobile City Directory touch targets >= 44px & styled tier pills (no flat browser grey)
//   6. Tab-switch DOM mutation churn & JS heap delta telemetry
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

  for (const [mode, qs] of [['retro', '/'], ['classic', '/?ui=classic']]) {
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
      await page.goto(origin + qs, { waitUntil: 'networkidle' });
      await page.locator('#screen-main:not(.hidden)').waitFor();
      await page.locator('#tab-start.on #start-first-job-go').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('#tab-start.on [data-ux-progression="caper"]').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('#tab-start.on [data-ux-progression="horizons"]').waitFor({ state: 'visible', timeout: 10000 });
      await page.waitForTimeout(300);

      if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `start-${mode}-${size}.png`) });

      const startCheck = await page.evaluate(() => {
        const vw = window.innerWidth, vh = window.innerHeight;
        const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const heading = document.getElementById('noir-screen-heading')?.getBoundingClientRect();
        const tools = document.getElementById('ux-screen-tools')?.getBoundingClientRect();
        const toolsOverlapHeading = Boolean(
          heading && tools && tools.height > 0 && heading.height > 0
          && tools.top < heading.bottom - 2 && tools.bottom > heading.top + 2,
        );
        const firstJobBtn = document.getElementById('start-first-job-go')?.getBoundingClientRect();
        const caper = document.querySelector('#tab-start.on [data-ux-progression="caper"]');
        const horizons = document.querySelector('#tab-start.on [data-ux-progression="horizons"]');
        return {
          vw, vh, overflow, toolsOverlapHeading,
          firstJobVisibleInFold: Boolean(firstJobBtn && firstJobBtn.height >= 40 && firstJobBtn.bottom <= vh),
          firstJobBottom: firstJobBtn ? Math.round(firstJobBtn.bottom) : null,
          caperVisible: Boolean(caper && caper.getBoundingClientRect().height > 40 && caper.dataset.noirOpen !== 'false'),
          horizonsVisible: Boolean(horizons && horizons.getBoundingClientRect().height > 40 && horizons.dataset.noirOpen !== 'false'),
        };
      });

      assert.deepEqual(pageErrors, [], `${mode}-${size} uncaught page errors`);
      assert.ok(startCheck.overflow <= 1, `${mode}-${size} horizontal overflow: ${startCheck.overflow}px`);
      assert.equal(startCheck.toolsOverlapHeading, false, `${mode}-${size}: #ux-screen-tools must not overlap #noir-screen-heading`);
      assert.equal(startCheck.firstJobVisibleInFold, true, `${mode}-${size}: Step-1 first job button must be visible above the fold (bottom=${startCheck.firstJobBottom}/${vp.height})`);
      assert.equal(startCheck.caperVisible, true, `${mode}-${size}: Daily Caper must hydrate from /v1/home and stay unfolded on Start`);
      assert.equal(startCheck.horizonsVisible, true, `${mode}-${size}: 3-Horizon Rail must hydrate from /v1/home and stay unfolded on Start`);

      let dirCheck = null;
      if (mode === 'retro' && size === '375') {
        await page.locator('#retro-city-directory > summary').click();
        await page.locator('#retro-dir-dock .retro-tier-pill').first().waitFor({ state: 'visible' });
        await page.waitForTimeout(200);
        if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'directory-retro-375.png') });
        dirCheck = await page.evaluate(() => {
          const pills = [...document.querySelectorAll('#retro-dir-dock .retro-pin-btn, #retro-dir-dock .retro-pin-toggle, #retro-dir-dock .retro-ready-pill, #retro-dir-dock .retro-tier-pill')];
          const minHeight = Math.min(...pills.map((el) => Math.round(el.getBoundingClientRect().height)));
          const inactiveTier = document.querySelector('#retro-dir-dock .retro-tier-pill[aria-pressed="false"]');
          const bg = inactiveTier ? getComputedStyle(inactiveTier).backgroundImage || getComputedStyle(inactiveTier).backgroundColor : '';
          const navRect = document.querySelector('#retro-city-directory > nav')?.getBoundingClientRect();
          const tabBtns = [...document.querySelectorAll('#retro-city-directory button[data-retro-tab]')];
          const visibleInScroll = navRect
            ? tabBtns.filter((b) => { const r = b.getBoundingClientRect(); return r.top >= navRect.top && r.bottom <= navRect.bottom + 4; }).length
            : 0;
          return { pillCount: pills.length, minHeight, inactiveTierBg: bg, visibleInScroll };
        });
        assert.ok(dirCheck.minHeight >= 44, `Phone directory dock touch targets must be >=44px (got ${dirCheck.minHeight}px)`);
        assert.ok(dirCheck.inactiveTierBg && dirCheck.inactiveTierBg !== 'rgb(239, 239, 239)' && dirCheck.inactiveTierBg !== 'rgb(118, 118, 118)',
          `Inactive tier pill must carry retro theme styling, not browser default grey (${dirCheck.inactiveTierBg})`);
        assert.ok(dirCheck.visibleInScroll >= 3, `Phone directory should show >=3 screens without scrolling (got ${dirCheck.visibleInScroll})`);
        await page.locator('#retro-city-directory > summary').click();
      }

      let churn = null;
      if (mode === 'retro' && size === '1440') {
        churn = await page.evaluate(async () => {
          let muts = 0;
          const mo = new MutationObserver((list) => { muts += list.length; });
          mo.observe(document.body, { childList: true, subtree: true, attributes: true });
          const startHeap = performance.memory?.usedJSHeapSize || 0;
          for (const id of ['start', 'streets', 'map', 'family', 'start', 'streets']) {
            const b = document.querySelector(`#retro-city-directory button[data-retro-tab="${id}"]`);
            if (b) b.click();
            await new Promise((r) => setTimeout(r, 350));
          }
          mo.disconnect();
          const endHeap = performance.memory?.usedJSHeapSize || 0;
          return {
            hiddenNoirSidebarBuilt: Boolean(document.getElementById('noir-primary-nav') || document.getElementById('noir-player-card')),
            mutationsAcross6Switches: muts,
            heapDeltaKB: Math.round((endHeap - startHeap) / 1024),
          };
        });
        assert.equal(churn.hiddenNoirSidebarBuilt, false, 'Retro mode must not build hidden noir-shell sidebar DOM');
      }

      results.push({ mode, size, startCheck, ...(dirCheck ? { dirCheck } : {}), ...(churn ? { churn } : {}) });
      await ctx.close();
    }
  }

  if (shotsDir) fs.writeFileSync(path.join(shotsDir, 'studio-audit.json'), JSON.stringify(results, null, 2));
  console.log('✅ Studio Polish Audit PASS (375px phone + 1440px desktop, Retro + Classic):');
  console.log(JSON.stringify(results, null, 2));
} finally {
  if (browser) await browser.close();
  await app.close();
}
