import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL, 'Disposable fixture only');
process.env.RATE_LIMIT = 'off';
const app = await buildServer();
let browser;
try {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const executablePath = [
    process.env.CHROMIUM_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/chromium',
  ].find((p) => p && fs.existsSync(p));
  assert(executablePath, 'Chromium required');
  browser = await chromium.launch({ executablePath, headless: true });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  await context.route('**/*', (route) => (
    route.request().url().startsWith(origin + '/') ? route.continue() : route.abort()
  ));
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });

  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  const initialWrites = [];
  let trackInitialWrites = true;
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (req) => {
    if (trackInitialWrites && !['GET', 'HEAD'].includes(req.method())) initialWrites.push(req.url());
  });

  // 1. Fresh visit has zero writes & zero horizontal overflow
  await page.goto(origin + '/play');
  await page.locator('#launch-name').waitFor({ state: 'visible' });
  assert.deepEqual(initialWrites, [], 'passive /play load performs zero POST writes');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'no horizontal overflow');

  // 2. Pick name + Smuggler archetype and click Launch in 1 click
  trackInitialWrites = false;
  await page.fill('#launch-name', 'Chrome Capo');
  await page.locator('input[name="launch-policy"][value="quartermaster_smuggler"]').check({ force: true });
  await page.click('#btn-launch-agent');

  // 3. Live Agent Console opens with Cloud Shift armed and executes at least 1 real turn
  await page.locator('#launcher-live').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.getElementById('live-agent-name')?.textContent === 'Chrome Capo');
  await page.waitForFunction(() => /CLOUD SHIFT: ARMED/.test(document.getElementById('live-shift-pill')?.textContent || ''));
  await page.waitForFunction(() => document.querySelectorAll('#agent-wire-list .wire-entry--ok').length >= 2, { timeout: 12000 });

  // Pause live tab cleanly
  await page.click('#btn-toggle-autopilot');
  await page.waitForFunction(() => /LIVE TAB: PAUSED/.test(document.getElementById('live-autopilot-pill')?.textContent || ''));

  // 4. Switch playstyle live via dropdown
  await page.selectOption('#live-policy-select', 'syndicate_banker');
  await page.waitForFunction(() => /Banker/.test(document.getElementById('live-agent-meta')?.textContent || ''));

  // 5. Verify handoff tabs (Cursor deeplink, ChatGPT /mcp, Backup Key masked by default)
  await page.click('[data-handoff-tab="cursor"]');
  const cursorHref = await page.locator('#handoff-cursor-deeplink').getAttribute('href');
  assert.match(cursorHref || '', /^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?name=omerta&config=/);
  await page.click('[data-handoff-tab="chatgpt"]');
  assert.equal((await page.locator('#handoff-mcp-url').textContent())?.trim(), origin + '/mcp');
  await page.click('[data-handoff-tab="backup"]');
  assert.match((await page.locator('#handoff-token-display').textContent()) || '', /••••/);

  // 6. Reloading /play auto-resumes the saved agent cleanly with read-only GETs only
  const reloadWrites = [];
  page.on('request', (req) => {
    if (!['GET', 'HEAD'].includes(req.method())) reloadWrites.push(req.url());
  });
  await page.reload();
  await page.locator('#launcher-live').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.getElementById('live-agent-name')?.textContent === 'Chrome Capo');
  await page.waitForFunction(() => /CLOUD SHIFT: ARMED/.test(document.getElementById('live-shift-pill')?.textContent || ''));
  assert.deepEqual(reloadWrites, [], 'revisit auto-resume uses read-only GET requests only');
  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);

  await context.close();
  console.log('✅ agent-launcher-browser: PASS — 1-click launch, live autopilot, Cloud Shift, archetype switch, handoff tabs & read-only resume verified');
} finally {
  await browser?.close();
  await app.close();
}
