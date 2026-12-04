import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL, 'Disposable fixture only');
const legalEnv = {
  LEGAL_OPERATOR_NAME: 'CI Test Operator',
  LEGAL_POSTAL_ADDRESS: '123 Fixture Street, Test City',
  PRIVACY_CONTACT_EMAIL: 'privacy@example.test',
  DMCA_AGENT_NAME: 'CI Test Agent',
  DMCA_AGENT_EMAIL: 'copyright@example.test',
  DMCA_AGENT_ADDRESS: '123 Fixture Street, Test City',
  DMCA_AGENT_PHONE: '+1 202 555 0100',
  DMCA_AGENT_REGISTERED: 'true',
  PAYMENT_REFUND_POLICY: 'Test fixture policy; not a production policy.',
};
const prev = Object.fromEntries(Object.keys(legalEnv).map((k) => [k, process.env[k]]));
Object.assign(process.env, legalEnv);

const app = await buildServer();
const inviteHtml = fs.readFileSync(new URL('../public/invite.html', import.meta.url), 'utf8');
let browser;
const capDir = process.env.OMERTA_PARITY_CAPTURE || '';
if (capDir) fs.mkdirSync(capDir, { recursive: true });

try {
  await app.pool.query("INSERT INTO accounts (id, auth_provider, auth_subject) VALUES ('parity-deed-acct','guest','parity-deed-subj')");
  await app.pool.query("INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id) VALUES ('parity-deed-acct','Foundry Lane','foundry lane','foundry','77001')");

  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const executablePath = [process.env.CHROMIUM_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));
  assert(executablePath, 'Chromium binary required');
  browser = await chromium.launch({ executablePath, headless: true });

  const routes = [
    { name: 'sale', url: origin + '/sale', heading: 'THE FIRST' },
    { name: 'deed', url: origin + '/deed/77001', heading: 'Foundry Lane' },
    { name: 'deed-missing', url: origin + '/deed/999999', heading: 'A Street of OMERTÀ' },
    { name: 'legal-terms', url: origin + '/terms', heading: 'Payment terms' },
    { name: 'legal-privacy', url: origin + '/privacy', heading: 'Privacy policy' },
    { name: 'legal-dmca', url: origin + '/dmca', heading: 'Copyright notices' },
    { name: 'legal-resources', url: origin + '/resources', heading: 'Scripts, fonts and service providers' },
    { name: '404', url: origin + '/this-street-does-not-exist', heading: 'This street ends here.', expectStatus: 404 },
    { name: 'invite', url: origin + '/_parity-invite', heading: 'You’re invited' },
    { name: 'consigliere', url: origin + '/consigliere', heading: 'OMERTA' },
  ];

  for (const width of [390, 1440]) {
    const context = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 960 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    await context.route(origin + '/_parity-invite', (route) => route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: inviteHtml,
    }));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    for (const r of routes) {
      const resp = await page.goto(r.url, { waitUntil: 'domcontentloaded' });
      assert.equal(resp.status(), r.expectStatus || 200, `${r.name} status at ${width}px`);
      await page.locator('h1').filter({ hasText: r.heading }).waitFor();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
      assert.equal(overflow, true, `${r.name} must not overflow horizontally at ${width}px`);
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor + ' ' + getComputedStyle(document.body).backgroundImage);
      assert(!/rgb\(255,\s*255,\s*255\)/.test(bg), `${r.name} must not render white fallback at ${width}px`);
      await page.keyboard.press('Tab');
      if (r.name === 'sale') {
        const brick = page.locator('[data-deed-district="brick"]');
        await brick.click();
        assert.equal(await brick.getAttribute('aria-pressed'), 'true');
        assert.equal(await page.locator('#deed-district').textContent(), 'BRICK YARDS');
      }
      if (capDir && ['sale', 'deed', 'legal-terms', '404', 'invite', 'consigliere'].includes(r.name)) {
        await page.screenshot({ path: `${capDir}/${r.name}-${width}.png`, animations: 'disabled' });
      }
    }

    // Deliberately retained parity checks: Classic fallback + operator routes stay safe & functional
    await page.goto(origin + '/?ui=classic', { waitUntil: 'domcontentloaded' });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.omertaSkin || ''), '', '/?ui=classic keeps retro skin off');
    await page.goto(origin + '/admin', { waitUntil: 'domcontentloaded' });
    assert.equal(await page.evaluate(() => document.title.length > 0), true, '/admin deliberately retained operator console responds');
    const deployResp = await page.goto(origin + '/genesis-deploy', { waitUntil: 'domcontentloaded' });
    assert.equal(deployResp.status(), 200, '/genesis-deploy deliberately retained dormant signer responds');

    assert.deepEqual(errors, [], `No pageerrors across parity checks at ${width}px`);
    await context.close();
  }
  console.log('Batch 7 parity: PASS — /sale, /deed/:id, /terms, /privacy, /dmca, /resources, 404, invite template, /consigliere, classic, /admin, /genesis-deploy verified at 390px and 1440px');
} finally {
  await browser?.close();
  await app.close();
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
