import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL, 'Use disposable in-memory fixture.');
process.env.INVITE_MODE = 'off';
process.env.RATE_LIMIT = 'off';

const executablePath = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
].find(file => file && fs.existsSync(file));

const shotsDir = process.env.RETRO_POLISH_SHOTS || '';
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

const app = await buildServer();
let browser;
try {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const api = async (method, url, token, payload) => {
    const r = await app.inject({ method, url, headers: token ? { authorization: 'Bearer ' + token } : {}, payload });
    assert.equal(r.statusCode, 200, url + ' returned ' + r.statusCode);
    return r.json();
  };
  browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true });

  // ── 1440px Desktop: LED vitals, Quick Deck + Readiness Dock, Chords, ? Dialog, Windowshade, 3 Themes, Blocker Remedy ──
  {
    const { token } = await api('POST', '/v1/auth/guest');
    await api('POST', '/v1/character', token, { name: 'Xbox Winamp' });
    const character = (await api('GET', '/v1/me', token)).character;
    await app.pool.query('UPDATE characters SET cash=2500, bank=400, nerve=10, heat=22 WHERE id=$1', [character.id]);

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    await context.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort());
    await context.addInitScript(t => {
      localStorage.setItem('omerta_token', t);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
    }, token);

    const page = await context.newPage();
    const errors = [];
    page.setDefaultTimeout(12000);
    page.on('pageerror', e => errors.push(e.message));

    await page.goto(origin + '/?ui=retro', { waitUntil: 'domcontentloaded' });
    await page.locator('#screen-main:not(.hidden)').waitFor();
    await page.locator('#vitals .retro-led-bar').first().waitFor({ state: 'attached' });
    await page.locator('#tabbodies .tab.on').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.omertaSkin), 'retro');

    // Segmented LED vitals mounted on all 4 meters with 10 segments each
    const leds = await page.locator('#vitals .retro-led-bar').evaluateAll(bars => bars.map(b => ({
      segs: b.children.length,
      lit: b.querySelectorAll('i.on').length,
      tone: b.dataset.tone,
    })));
    assert.equal(leds.length, 4, 'All 4 vitals carry 10-segment LED bars');
    for (const led of leds) assert.equal(led.segs, 10);

    // Unified Winamp Command Dock inline on desktop with zero horizontal overflow
    const dock = page.locator('#retro-command-dock');
    await dock.waitFor({ state: 'visible' });
    assert.equal(await dock.locator('.retro-pin-btn').count(), 4, '4 Quick Deck pins mounted');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, 'Zero desktop horizontal overflow');

    // Keyboard chord: G then S -> Streets
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await page.locator('#tab-streets.on').waitFor({ state: 'visible' });
    await page.locator('#tab-streets .retro-street-wire .retro-rack-bar').waitFor({ state: 'visible' });
    assert.match(await page.locator('#tab-streets .retro-street-wire .retro-rack-ch').textContent(), /CH-01/);
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'desktop-xbox-streets.png') });

    // Windowshade collapse (_) on Street Wire + persistence across reload
    const shadeBtn = page.locator('#tab-streets .retro-street-wire .retro-shade-btn');
    await shadeBtn.click();
    assert.equal(await page.locator('#tab-streets .retro-street-wire.is-shaded').count(), 1);
    assert.equal(await shadeBtn.getAttribute('aria-expanded'), 'false');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#screen-main:not(.hidden)').waitFor();
    await page.locator('#vitals .retro-led-bar').first().waitFor({ state: 'attached' });
    await page.locator('#tabbodies .tab.on').waitFor({ state: 'visible' });
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await page.locator('#tab-streets.on .retro-street-wire.is-shaded').waitFor({ state: 'visible' });
    await page.locator('#tab-streets.on .retro-street-wire .retro-shade-btn').click();
    assert.equal(await page.locator('#tab-streets .retro-street-wire.is-shaded').count(), 0);

    // Pin current tab ('family') via G then F + star button, persists across reload
    await page.keyboard.press('g');
    await page.keyboard.press('f');
    await page.locator('#tab-family.on').waitFor({ state: 'visible' });
    await page.locator('#retro-command-dock [data-retro-pin-current="family"]').click();
    assert.equal(await page.locator('#retro-command-dock [data-retro-pin-slot="1"]').getAttribute('data-retro-pin-tab'), 'family');
    await page.keyboard.press('2');
    await page.locator('#tab-streets.on').waitFor({ state: 'visible' });
    await page.keyboard.press('1');
    await page.locator('#tab-family.on').waitFor({ state: 'visible' });

    // Keyboard shortcuts legend via '?' and Escape close
    await page.keyboard.press('?');
    await page.locator('#retro-keys-dialog:not(.hidden)').waitFor({ state: 'visible' });
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'desktop-shortcuts.png') });
    await page.keyboard.press('Escape');
    await page.locator('#retro-keys-dialog.hidden').waitFor({ state: 'attached' });

    // Shortcuts never fire while typing in an input
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await page.locator('#tab-streets.on').waitFor({ state: 'visible' });
    await page.locator('#tab-streets [data-feel-loading]').waitFor({ state: 'hidden', timeout: 10000 });
    await page.locator('#tab-streets.on #bank-amt').waitFor({ state: 'visible' });
    await page.locator('#bank-amt').fill('');
    await page.locator('#bank-amt').focus();
    await page.keyboard.type('125');
    assert.equal(await page.locator('#tab-streets.on').count(), 1, 'Digit keys inside input must not switch pinned tabs');
    assert.equal(await page.locator('#bank-amt').inputValue(), '125');

    // Live delta flash on real cash change (deposit $125 -> pocket cash drops -$125)
    const depositDone = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/v1/bank/deposit');
    await page.locator('#bank-dep').click();
    assert.equal((await depositDone).status(), 200);
    await page.locator('#vitals .v-cash .retro-delta').waitFor({ state: 'visible', timeout: 5000 });
    assert.match(await page.locator('#vitals .v-cash .retro-delta').textContent(), /-\$125/);

    // Switch Console Finish theme: Winamp Steel & CRT Amber + reload persistence
    await page.locator('#game-menu > summary').click();
    await page.locator('#retro-theme-picker [data-retro-theme-choice="winamp"]').click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.retroTheme), 'winamp');
    await page.locator('#game-menu > summary').click();
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'desktop-winamp-streets.png') });

    await page.locator('#game-menu > summary').click();
    await page.locator('#retro-theme-picker [data-retro-theme-choice="amber"]').click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.retroTheme), 'amber');
    await page.locator('#game-menu > summary').click();
    await page.keyboard.press('g');
    await page.keyboard.press('m');
    await page.locator('#tab-map.on .retro-atlas').waitFor({ state: 'visible' });
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'desktop-amber-atlas.png') });

    // Theme persists across full reload before console boots
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('#screen-main:not(.hidden)').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.retroTheme), 'amber');

    // Inline blocker remedy bar when nerve = 0 on Streets
    await app.pool.query('UPDATE characters SET nerve=0, last_accrued_at=now() WHERE id=$1', [character.id]);
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('#screen-main:not(.hidden)').waitFor();
    await page.locator('#vitals .retro-led-bar').first().waitFor({ state: 'attached' });
    await page.locator('#tabbodies .tab.on').waitFor({ state: 'visible' });
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await page.locator('#tab-streets.on .retro-remedy-bar').first().waitFor({ state: 'visible' });
    assert.match(await page.locator('#tab-streets.on .retro-remedy-bar').first().textContent(), /Need \d+ more Nerve/);

    assert.deepEqual(errors, []);
    await context.close();
  }

  // ── 390px Phone: Zero overflow, Directory Quick Deck, Theme switcher, Classic fallback clean ──
  {
    const { token } = await api('POST', '/v1/auth/guest');
    await api('POST', '/v1/character', token, { name: 'Mobile Retro' });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    await context.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort());
    await context.addInitScript(t => {
      localStorage.setItem('omerta_token', t);
      localStorage.setItem('omerta_tour2', '1');
      localStorage.setItem('omerta_welcomed', '1');
    }, token);
    const page = await context.newPage();
    const errors = [];
    page.setDefaultTimeout(12000);
    page.on('pageerror', e => errors.push(e.message));

    await page.goto(origin + '/?ui=retro#tab=streets', { waitUntil: 'domcontentloaded' });
    await page.locator('#tab-streets.on .retro-street-wire .retro-rack-bar').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#retro-command-dock').isVisible(), false, 'Desktop command dock stays hidden on 390px phone');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, 'Zero 390px horizontal overflow');
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'mobile-390-streets.png') });

    await page.locator('#retro-city-directory > summary').click();
    await page.locator('#retro-dir-dock .retro-pin-btn').first().waitFor({ state: 'visible' });
    assert.equal(await page.locator('#retro-dir-dock .retro-pin-btn').count(), 4);

    // Classic fallback keeps zero retro hardware chrome
    await page.goto(origin + '/?ui=classic', { waitUntil: 'domcontentloaded' });
    await page.locator('#screen-main:not(.hidden)').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.omertaSkin || ''), '');
    assert.equal(await page.locator('#retro-command-dock, #retro-theme-picker, .retro-rack-bar').count(), 0);
    assert.deepEqual(errors, []);
    await context.close();
  }

  console.log('Retro hardware polish (1440px & 390px): LED vitals, delta flashes, Quick Deck, chords, ? shortcuts, Winamp rack titlebars + Windowshade, 3 themes, blocker remedies, Classic isolation PASS.');
} finally {
  if (browser) await browser.close();
  await app.close();
}
