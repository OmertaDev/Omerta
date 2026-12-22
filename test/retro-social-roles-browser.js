import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL, 'Use disposable social role data.');
Object.assign(process.env, { INVITE_MODE: 'off', RATE_LIMIT: 'off' });
const executablePath = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium'
].find((f) => f && fs.existsSync(f));
assert(executablePath, 'Chromium binary required');

const app = await buildServer();
let browser;
try {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const api = async (method, url, token, payload) => {
    const r = await app.inject({ method, url, headers: token ? { authorization: 'Bearer ' + token } : {}, payload });
    return { code: r.statusCode, body: r.json() };
  };
  browser = await chromium.launch({ executablePath, headless: true });

  for (const width of [390, 1440]) {
    const mk = async (name) => {
      const g = await api('POST', '/v1/auth/guest');
      assert.equal(g.code, 200);
      const t = g.body.token;
      assert.equal((await api('POST', '/v1/character', t, { name })).code, 200);
      const id = (await api('GET', '/v1/me', t)).body.character.id;
      await app.pool.query('UPDATE characters SET respect=60000, cash=500000 WHERE id=$1', [id]);
      return { token: t, id, name };
    };
    const boss = await mk('Don ' + width);
    const soldier = await mk('Button ' + width);
    const openSession = async (token) => {
      const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 1000 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
      await context.route('**/*', (r) => (r.request().url().startsWith(origin + '/') ? r.continue() : r.abort()));
      await context.addInitScript((tok) => {
        localStorage.setItem('omerta_token', tok);
        localStorage.setItem('omerta_tour2', '1');
        localStorage.setItem('omerta_welcomed', '1');
      }, token);
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const open = async (tab) => {
        const dir = page.locator('#retro-city-directory');
        await dir.locator('summary').waitFor();
        for (let i = 0; i < 2; i++) {
          const m = page.locator('.modal-bg[data-managed-dialog]:visible').first();
          if (await m.count()) await page.keyboard.press('Escape');
          await page.waitForTimeout(60);
        }
        await dir.locator('summary').click();
        await dir.locator('[data-retro-tab="' + tab + '"]').click();
      };
      return { context, page, errors, open };
    };

    // Boss founds family via UI and sees boss-only controls
    const bSess = await openSession(boss.token);
    await bSess.page.goto(origin + '/?ui=retro');
    await bSess.open('family');
    await bSess.page.locator('#g-name').fill('Saints ' + width);
    await bSess.page.locator('#g-tag').fill('S' + String(width).slice(0, 3));
    const foundResp = bSess.page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/v1/gangs');
    await bSess.page.locator('#g-found').click();
    assert.equal((await foundResp).status(), 200);
    await bSess.page.locator('#tab-family [data-do="POST /v1/territory/collect"]').waitFor();
    assert.equal(await bSess.page.locator('#tab-family [data-do="POST /v1/gangs/foundation"]').count(), 1);
    assert.equal(await bSess.page.locator('#tab-family #fam-rename-go').count(), 1);
    const cap = process.env.OMERTA_SOCIAL_CAPTURE;
    if (cap) await bSess.page.screenshot({ path: cap + '-family-boss-' + width + '.png', animations: 'disabled' });
    assert.equal(await bSess.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    assert.deepEqual(bSess.errors, []);
    await bSess.context.close();

    const gangId = (await api('GET', '/v1/me', boss.token)).body.character.gang.id;

    // Soldier joins via UI, sees tribute, MUST NOT see boss-only buttons, and server blocks boss routes
    const sSess = await openSession(soldier.token);
    await sSess.page.goto(origin + '/?ui=retro');
    await sSess.open('family');
    const joinBtn = sSess.page.locator('[data-join="' + gangId + '"]');
    await joinBtn.waitFor();
    const joinResp = sSess.page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/v1/gangs/' + gangId + '/join');
    await joinBtn.click();
    assert.equal((await joinResp).status(), 200);
    await sSess.page.locator('#tab-family').getByText('you are soldier', { exact: false }).waitFor();
    assert.equal(await sSess.page.locator('#tab-family [data-do="POST /v1/territory/collect"]').count(), 0);
    assert.equal(await sSess.page.locator('#tab-family [data-do="POST /v1/gangs/foundation"]').count(), 0);
    assert.equal(await sSess.page.locator('#tab-family #fam-rename-go').count(), 0);
    await sSess.page.locator('#tab-family [data-sect="fam-war"] > summary').click();
    await sSess.page.locator('#tab-family').getByText("wars and turf are the boss’s to call", { exact: false }).waitFor();
    const denied = await api('POST', '/v1/gangs/foundation', soldier.token, {});
    assert(denied.code >= 400, 'Soldier cannot endow foundation on server');
    assert.equal(await sSess.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    assert.deepEqual(sSess.errors, []);

    // Verify public share pages (/u/:name and /beef/:a/:b) render with retro steel skin and zero overflow
    await sSess.page.goto(origin + '/u/' + encodeURIComponent(boss.name) + '?ui=retro');
    await sSess.page.locator('html[data-omerta-skin="retro"] body.share-page--profile').waitFor();
    await sSess.page.locator('.share-cta').waitFor();
    assert.equal(await sSess.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    if (cap && width === 1440) await sSess.page.screenshot({ path: cap + '-profile-' + width + '.png', animations: 'disabled' });

    await sSess.page.goto(origin + '/beef/' + encodeURIComponent(boss.name) + '/' + encodeURIComponent(soldier.name) + '?ui=retro');
    await sSess.page.locator('html[data-omerta-skin="retro"] body.share-page--beef').waitFor();
    await sSess.page.locator('.share-cta').waitFor();
    assert.equal(await sSess.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    if (cap && width === 1440) await sSess.page.screenshot({ path: cap + '-beef-' + width + '.png', animations: 'disabled' });

    await sSess.context.close();
    console.log('Batch 5 social roles & share pages ' + width + 'px verified.');
  }
} finally {
  await browser?.close();
  await app.close();
}
