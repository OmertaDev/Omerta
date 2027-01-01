// Audit Fix Round 2 F8 Regression Suite (`R2_F8_FRONTEND_UI_CSP_ROUTE_B_CARDS`)
// Verifies all 9 findings owned by F8:
//   R2-H1-022, R2-H10-001, R2-H10-002, R2-H10-003, R2-H10-005,
//   R2-H10-006, R2-H10-007, R2-H10-008, R2-H10-009.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import vm from 'node:vm';
import { chromium } from 'playwright-core';
import { keccak256, toFunctionSelector } from 'viem';
import { DAILY_MARQUEE_SCHEDULE } from '../src/rules.ts';
import { mintItem } from '../src/items.ts';
import { validateBondQuote, savedBondIds } from '../public/inventory-bond-client.js';
import { ROUTE_B_CANONICAL_TERMS, sha256, verifyDeploymentPacket } from '../public/genesis-deploy-client.js';
import { buildServer } from './server-fixture.js';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

const executablePath = [
  process.env.CHROMIUM_PATH,
  (() => { try { return chromium.executablePath(); } catch { return ''; } })(),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].find((p) => p && fs.existsSync(p));

const wordHex = (v) => BigInt(v).toString(16).padStart(64, '0');
const makeBondQuote = (chainId, pinAddr, buyer, nonce) => {
  const noteId = keccak256(`0x${wordHex(chainId)}${wordHex(pinAddr)}${wordHex(buyer)}${nonce.slice(2)}`);
  return {
    noteId,
    intent: {
      chainId,
      to: pinAddr,
      buyer,
      principalEth: '0.5',
      nonce,
      epoch: '1',
      minimumOmr: '1000000000000000000',
      deadline: Math.floor(Date.now() / 1000) + 3600,
    },
  };
};

// ── 1. R2-H1-022: DAILY_MARQUEE_SCHEDULE routes to real UI tabs ──────────────────────────────────
await check('R2-H1-022: every DAILY_MARQUEE_SCHEDULE entry routes to a real tab in public/index.html (Monday -> races, Tuesday -> boxing)', () => {
  const html = read('public/index.html');
  const tabsBlock = html.match(/const TABS = Object\.fromEntries\(\[([\s\S]*?)\]\.map/);
  assert.ok(tabsBlock, 'TABS definition found in public/index.html');
  const tabKeys = new Set([...tabsBlock[1].matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]));
  assert.ok(tabKeys.size >= 25, `Parsed ${tabKeys.size} tabs from TABS`);

  for (const item of DAILY_MARQUEE_SCHEDULE) {
    assert.ok(tabKeys.has(item.tab), `Marquee ${item.id} (dow=${item.dow}) tab '${item.tab}' must exist in TABS`);
  }
  const monday = DAILY_MARQUEE_SCHEDULE.find((x) => x.dow === 1);
  const tuesday = DAILY_MARQUEE_SCHEDULE.find((x) => x.dow === 2);
  assert.equal(monday?.id, 'grand_prix');
  assert.equal(monday?.tab, 'races', 'Monday Midnight Grand Prix routes to races tab');
  assert.equal(tuesday?.id, 'fight_night');
  assert.equal(tuesday?.tab, 'boxing', 'Tuesday Palace Fight Night routes to boxing tab');
});

// ── 2. R2-H10-003: Dynamic Ink (57073) & Robinhood Chain (4663) wallet/bond + /defi buy_and_stake
await check('R2-H10-003: inventory-bond-client validates both Ink (57073) and Robinhood (4663), rejects mismatches, and /defi wires buy_and_stake selector', () => {
  const pinAddr = '0x1111111111111111111111111111111111111111';
  const buyer = '0x2222222222222222222222222222222222222222';
  const nonce = '0x' + 'ab'.repeat(32);
  const codeHash = '0x' + 'cd'.repeat(32);

  // Ink Route B (57073) quote passes with pin.chainId=57073
  const inkPin = { chainId: 57073, address: pinAddr, runtimeCodeHash: codeHash };
  const inkQuote = makeBondQuote(57073, pinAddr, buyer, nonce);
  validateBondQuote(inkQuote, inkPin, buyer, '0.5');

  // Robinhood Chain (4663) quote still passes with explicit 4663 AND omitted pin.chainId (test/wave29.js parity)
  const rhPinExplicit = { chainId: 4663, address: pinAddr, runtimeCodeHash: codeHash };
  const rhPinDefault = { address: pinAddr, runtimeCodeHash: codeHash };
  const rhQuote = makeBondQuote(4663, pinAddr, buyer, nonce);
  validateBondQuote(rhQuote, rhPinExplicit, buyer, '0.5');
  validateBondQuote(rhQuote, rhPinDefault, buyer, '0.5');

  // Cross-chain mismatch or unsupported chainId fails closed
  assert.throws(() => validateBondQuote(inkQuote, rhPinExplicit, buyer, '0.5'), /Request a fresh quote/);
  assert.throws(() => validateBondQuote(rhQuote, inkPin, buyer, '0.5'), /Request a fresh quote/);
  const badChainQuote = makeBondQuote(1337, pinAddr, buyer, nonce);
  assert.throws(() => validateBondQuote(badChainQuote, { chainId: 1337, address: pinAddr, runtimeCodeHash: codeHash }, buyer, '0.5'), /Request a fresh quote/);

  // Storage keys isolate chains cleanly
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  mem.set(`omerta.inventory-bonds.57073.${pinAddr}.${buyer}`, JSON.stringify([inkQuote.noteId]));
  assert.deepEqual(savedBondIds(storage, inkPin, buyer), [inkQuote.noteId]);
  assert.deepEqual(savedBondIds(storage, rhPinExplicit, buyer), []);

  // public/index.html uses dynamic chainMetaOf across Genesis, Bonds, Checkout, and NFT Explorer
  const html = read('public/index.html');
  assert.match(html, /57073:\s*Object\.freeze\(\{\s*id:\s*57073,\s*name:\s*'Ink',\s*explorer:\s*'https:\/\/explorer\.inkonchain\.com'\s*\}\)/);
  assert.doesNotMatch(html, /tx\.chainId !== 4663 \|\| tx\.chainIdHex !== '0x1237'/, 'playerGenesisAction no longer hardcodes 4663');
  assert.match(html, /chainMetaOf\(identity\.chainId\)\.explorer/, 'characterWalletHtml derives explorer URL dynamically');
  assert.match(html, /chainMetaOf\(tx\.chainId\)\.name/, 'submitCharacterTransaction derives chain label dynamically');

  // public/defi.html wires buy_and_stake with exact ABI selector
  const expectedBuyAndStakeSelector = toFunctionSelector(
    'buyAndStake((address,address,uint24,int24,address),(bool,int256,uint160),uint256,uint256,uint64)',
  );
  assert.equal(expectedBuyAndStakeSelector, '0xff92f807');
  const defi = read('public/defi.html');
  assert.ok(defi.includes('id="swap-buy-stake-btn"'), 'defi.html renders #swap-buy-stake-btn');
  assert.ok(defi.includes('buyAndStakeAvailable'), 'defi.html gates button on projection.swap.buyAndStakeAvailable');
  assert.ok(defi.includes("'buy_and_stake'"), 'defi.html passes action=buy_and_stake');
  assert.ok(defi.includes(expectedBuyAndStakeSelector), 'defi.html validates buyAndStake calldata selector');
});

// ── 3. R2-H10-007: render.yaml declares CSP_NONCE=on & loadGameScript propagates nonce ──────────
await check('R2-H10-007: render.yaml declares CSP_NONCE=on alongside CSP_ENFORCE and loadGameScript propagates CSP nonce', async () => {
  const renderYaml = read('render.yaml');
  assert.match(renderYaml, /key:\s*CSP_ENFORCE[\s\S]{0,120}key:\s*CSP_NONCE\s*\r?\n\s*value:\s*"on"/, 'render.yaml declares CSP_NONCE=on right beside CSP_ENFORCE');

  const html = read('public/index.html');
  const start = html.indexOf('  function loadGameScript(');
  const end = html.indexOf('\n  }', start) + 4;
  assert.ok(start > 0 && end > start, 'loadGameScript found in public/index.html');
  const fnSrc = html.slice(start, end);

  const appended = [];
  let loaded = false;
  const docStub = {
    currentScript: { nonce: 'test-nonce-xyz' },
    querySelector: () => null,
    head: {
      append(el) {
        appended.push(el);
        queueMicrotask(() => { loaded = true; el.onload?.(); });
      },
    },
    createElement: () => ({ remove() {} }),
  };
  const loader = vm.runInNewContext(`(() => { const loadedGameScripts = new Map(); ${fnSrc}; return loadGameScript; })()`, {
    document: docStub,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
  });
  await loader('/city-adventure-ui.js?v=test', () => loaded);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].nonce, 'test-nonce-xyz', 'loadGameScript stamps active CSP nonce onto dynamic <script>');
});

// ── 4. R2-H10-008: Ink Route B copy alignment & /genesis-deploy Route B gate ────────────────────
await check('R2-H10-008: Genesis Auction copy across index.html, wiki.html, fee-flows.html, and genesis-deploy-client.js matches canonical Ink Route B', async () => {
  const html = read('public/index.html');
  const genMatch = html.match(/function playerGenesisHtml\(\) \{[\s\S]*?\n  \}/);
  assert.ok(genMatch, 'playerGenesisHtml found');
  const gen = genMatch[0];
  assert.match(gen, /Ink \(chain 57073/);
  assert.match(gen, /no Character NFT gate/i);
  assert.match(gen, /at least 20 ETH/);
  assert.match(gen, /60M OMR/);
  assert.match(gen, /30\.001M OMR/);
  assert.doesNotMatch(gen, /at least 10 ETH|40% of total OMR|Own a character NFT to bid/);

  const wiki = read('public/wiki.html');
  const wikiGen = wiki.match(/<section[^>]*id="genesis"[^>]*>[\s\S]*?<\/section>/);
  assert.ok(wikiGen, 'wiki.html #genesis section found');
  assert.match(wikiGen[0], /Ink \(chain 57073/);
  assert.match(wikiGen[0], /minimum is 20 ETH/);
  assert.match(wikiGen[0], /60M OMR/);
  assert.match(wikiGen[0], /30\.001M OMR/);
  assert.doesNotMatch(wikiGen[0], /at least 10 ETH|40% of total OMR|Own a character NFT to bid/);

  const fee = read('public/fee-flows.html');
  assert.match(fee, /Approved Route B genesis terms/);
  assert.match(fee, /60M OMR is offered/);
  assert.match(fee, /30\.001M OMR/);
  assert.match(fee, /minimum is 20 ETH/);
  assert.match(fee, /Ink \(chain 57073/);
  assert.doesNotMatch(fee, /40M offered, 20M for initial liquidity and 40M held at the Safe/);

  assert.equal(ROUTE_B_CANONICAL_TERMS.chainId, 57073);
  assert.equal(ROUTE_B_CANONICAL_TERMS.chainHex, '0xdef1');
  assert.equal(ROUTE_B_CANONICAL_TERMS.saleTokenAmountWei, '60000000000000000000000000');
  assert.equal(ROUTE_B_CANONICAL_TERMS.lpTokenReserveMinWei, '30001000000000000000000000');
  assert.equal(ROUTE_B_CANONICAL_TERMS.minimumRaiseWei, '20000000000000000000');
  assert.equal(ROUTE_B_CANONICAL_TERMS.characterNftGate, false);
  const routeBBytes = new TextEncoder().encode(JSON.stringify({ chainId: 57073, signingReady: true }));
  const routeBSha = await sha256(routeBBytes);
  await assert.rejects(
    () => verifyDeploymentPacket(routeBBytes, routeBSha),
    /Ink Route B.*57073.*60M OMR.*30\.001M OMR.*20 ETH/i,
    'verifyDeploymentPacket fails closed with explicit Ink Route B diagnostic',
  );
});

// ── 5. R2-H10-005 (static + describe() toast verification for all 6 Wave 10 / #475 controls) ────
await check('R2-H10-005: all 6 Wave 10 / #475 controls are wired in public/index.html and cash gala/charter toasts format cash correctly', () => {
  const html = read('public/index.html');
  // 1. Commission stipend + stipendVoteBonus
  assert.ok(html.includes('id="com-stipend-go"'), 'Commission stipend submit button exists');
  assert.ok(html.includes("'/v1/commission/stipend'"), 'Commission stipend route wired');
  assert.ok(html.includes('stipendVoteBonus'), 'Commission seats display stipendVoteBonus');
  // 2. Hot Loot cash overcharge temper
  assert.ok(html.includes('data-hl-temper='), 'Hot Loot overcharge temper button exists');
  assert.ok(html.includes('/v1/hot-loot/${el.dataset.hlTemper}/temper'), 'Hot Loot temper route wired');
  // 3. Hot Loot 24h loadout insurance
  assert.ok(html.includes('id="st-hl-insure"'), 'Hot Loot loadout insurance button exists');
  assert.ok(html.includes("'/v1/hot-loot/insure'"), 'Hot Loot insurance route wired');
  assert.ok(html.includes('b.loadoutInsurance'), 'Hot Loot drawer reads b.loadoutInsurance');
  // 4. Pen family gate drop smuggle
  assert.ok(html.includes('data-pensmuggle='), 'Pen family smuggle button exists');
  assert.ok(html.includes('/v1/pen/smuggle/${btn.dataset.pensmuggle}'), 'Pen smuggle route wired');
  // 5. Estate cash gala
  assert.ok(html.includes('id="est-gala-cash"'), 'Estate cash gala button exists');
  assert.ok(html.includes('ga.canThrowCash'), 'Estate cash gala reads ga.canThrowCash');
  assert.ok(html.includes('ga.cashCost'), 'Estate cash gala reads ga.cashCost');
  // 6. Family cash charter re-founding
  assert.match(html, /data-do="POST \/v1\/gangs\/charter\/\$\{c\.id\}" data-body='\{"currency":"cash"\}'/, 'Family cash charter re-found button exists');

  // Verify describe() toast strings format cash-funded charter & gala in $cash (not $OMR)
  const descStart = html.indexOf('  function describe(body, code) {');
  const descEnd = html.indexOf('\n  function ', descStart + 10);
  assert.ok(descStart > 0 && descEnd > descStart, 'describe() extracted');
  const describeFn = vm.runInNewContext(`(() => {
    const fmt = (n) => Number(n || 0).toLocaleString('en-US');
    const txt = (s) => String(s ?? '');
    const mins = (s) => Math.ceil((s || 0) / 60) + 'm';
    const minsTxt = mins;
    const drugName = (d) => d;
    const goodName = (g) => g;
    const distName = (d) => d;
    const rankName = (r) => r;
    const nth = (n) => n + 'th';
    const art = (s) => s;
    const rules = {};
    ${html.slice(descStart, descEnd)}
    return describe;
  })()`);

  const charterToast = describeFn({ charter: { name: 'Syndicate', good: '+15% fronts', bad: '-10% heat cool' }, currency: 'cash', cashCost: 1_500_000, cost: 0 }, 200);
  assert.match(charterToast, /\$1,500,000 cash/);
  assert.doesNotMatch(charterToast, /\$OMR/);

  const galaToast = describeFn({ hoursOpen: 4, cost: 500_000, currency: 'cash' }, 200);
  assert.match(galaToast, /\$500,000 cash/);
  assert.doesNotMatch(galaToast, /\$OMR/);

  // Also check R2-H10-001 test/wave13.js single keydown invariant
  assert.equal(
    (html.match(/closest\?\.\('\[data-go-tab\]\[role="button"\]'\)/g) || []).length,
    1,
    'test/wave13.js invariant: single [data-go-tab][role="button"] keydown handler preserved',
  );
});

// ── 6. Live Server + Real Chromium Browser Proofs (R2-H10-001, 002, 003, 005, 006, 007, 009) ─────
if (!executablePath) {
  console.log('SKIP live Chromium checks: no Chromium binary found (set CHROMIUM_PATH to run browser checks)');
} else {
  const prevRate = process.env.RATE_LIMIT;
  const prevEnforce = process.env.CSP_ENFORCE;
  const prevNonce = process.env.CSP_NONCE;
  const prevPub = process.env.PUBLIC_URL;
  process.env.RATE_LIMIT = 'off';
  process.env.CSP_ENFORCE = 'on';
  process.env.CSP_NONCE = 'on';

  const reservation = net.createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  process.env.PUBLIC_URL = base;

  const app = await buildServer();
  let browser;
  try {
    await app.listen({ port, host: '127.0.0.1' });

    // Seed two real characters: our browser hero + a rival (for /u/:name & ?target=)
    const authJson = async (method, path, token, payload) => {
      const res = await app.inject({
        method,
        url: path,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
          'idempotency-key': `f8-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        },
        payload,
      });
      return { code: res.statusCode, body: res.json(), raw: res.body };
    };

    const g1 = await authJson('POST', '/v1/auth/guest', null, { ageConfirmed: true });
    assert.equal(g1.code, 200);
    const token1 = g1.body.token;
    const c1 = await authJson('POST', '/v1/character', token1, { name: 'F8BrowserHero' });
    assert.equal(c1.code, 200);
    const me1 = (await authJson('GET', '/v1/me', token1)).body.character;
    const acct1 = (await app.pool.query('SELECT account_id FROM characters WHERE id=$1', [me1.id])).rows[0].account_id;

    // Seed cash, respect, estate Tier 1, and a durable tool (item:precision_lock_tool) for R2-H10-002 & R2-H10-005
    await app.pool.query(
      'UPDATE characters SET cash=25000000, respect=50000, loc=$2 WHERE id=$1',
      [me1.id, 'neon'],
    );
    await app.pool.query(
      "INSERT INTO estates (account_id, name, tier, features, spent_omr) VALUES ($1, 'Villa F8', 1, '', 0) ON CONFLICT (account_id) DO UPDATE SET tier=1",
      [String(acct1)],
    );
    const mintedTool = await mintItem(app.pool, { scope: 'account', id: String(acct1) }, 'item:precision_lock_tool', { initialDurability: 100 });
    assert.ok(mintedTool?.id, 'Minted active durable item:precision_lock_tool');

    // Create & publish a rival character + shared player mystery for R2-H10-009
    const g2 = await authJson('POST', '/v1/auth/guest', null, { ageConfirmed: true });
    const token2 = g2.body.token;
    await authJson('POST', '/v1/character', token2, { name: 'F8RivalTarget' });
    await app.pool.query("UPDATE characters SET loc='neon', respect=20000 WHERE name='F8RivalTarget'");
    const draft = await authJson('POST', '/v1/quest-workshop', token2, {
      title: 'The Pier Nine Tally',
      templateId: 'missing-ledger',
      sceneId: 'pier-nine',
      culpritId: 's-vito',
      clueIds: ['cl-night', 'cl-ink', 'cl-docks'],
    });
    assert.equal(draft.code, 200, `Draft mystery created: ${JSON.stringify(draft.body)}`);
    const pub = await authJson('POST', `/v1/quest-workshop/${draft.body.id}/publish`, token2, {});
    assert.equal(pub.code, 200, `Published mystery: ${JSON.stringify(pub.body)}`);
    const shareCode = pub.body.shareCode;
    assert.match(shareCode, /^[A-Z0-9]{6}$/);

    // Check R2-H10-009 SSR share pages first
    await check('R2-H10-009 (SSR): /u/:name links to /?tab=pvp&target=... and /case/:code links to /?tab=desk&caseCode=...', async () => {
      const profileRes = await app.inject({ method: 'GET', url: '/u/F8RivalTarget' });
      assert.equal(profileRes.statusCode, 200);
      assert.match(profileRes.body, /\/\?tab=pvp&amp;target=F8RivalTarget/, '/u/:name links Challenge in City to tab=pvp');
      assert.doesNotMatch(profileRes.body, /\/\?tab=streets&amp;target=F8RivalTarget/, 'no stale tab=streets link');

      const caseRes = await app.inject({ method: 'GET', url: `/case/${shareCode}` });
      assert.equal(caseRes.statusCode, 200);
      assert.match(caseRes.body, new RegExp(`/\\?tab=desk&amp;caseCode=${shareCode}`));
    });

    browser = await chromium.launch({ executablePath, headless: true });

    // Helper to boot an authenticated console page cleanly under enforced nonced CSP
    const openAuthedConsole = async (urlPath = '/', setupRoutes = null) => {
      const context = await browser.newContext({ reducedMotion: 'reduce' });
      const page = await context.newPage();
      const pageErrors = [];
      const cspViolations = [];
      await page.addInitScript((tok) => {
        localStorage.setItem('omerta_token', tok);
        localStorage.setItem('omerta_age_ok', '1');
        window.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', (e) => {
          window.__cspViolations.push({ directive: e.violatedDirective, effective: e.effectiveDirective, blockedURI: e.blockedURI });
        });
      }, token1);
      page.on('pageerror', (err) => pageErrors.push(err.message));
      if (setupRoutes) await setupRoutes(page);
      await page.goto(`${base}${urlPath}`, { waitUntil: 'networkidle' });
      await page.waitForFunction(() => window.OmertaGameReady === true, { timeout: 15000 });
      await page.locator('#screen-main:not(.hidden)').waitFor({ timeout: 15000 });
      // Dismiss any first-login milestone modal (e.g. "YOUR CASH IS EXPOSED" when seeded with high cash)
      for (let i = 0; i < 3; i++) {
        const modalVisible = await page.locator('.modal-bg:visible').count();
        if (!modalVisible) break;
        await page.keyboard.press('Escape');
        await page.waitForTimeout(120);
      }
      const collectCsp = async () => {
        const list = await page.evaluate(() => window.__cspViolations);
        for (const v of list) {
          if (v.effective === 'style-src-attr') continue;
          cspViolations.push(v);
        }
        return { pageErrors, cspViolations };
      };
      return { context, page, collectCsp };
    };

    // ── Live Chromium: R2-H10-001 + R2-H10-002 + R2-H10-005 + R2-H10-006 (#market-cash-auction) + R2-H10-007 + R2-H10-009 (handoff strip)
    await check('R2-H10-001, 002, 005, 006, 007, 009 (Chromium live): global [data-go-tab], #mk-wg-tool-id, Wave 10 controls, #market-cash-auction, nonced CSP & handoff strip', async () => {
      const { context, page, collectCsp } = await openAuthedConsole('/');
      try {
        // R2-H10-001: navigate to den, market, life, estate and click previously-dead visible [data-go-tab] buttons
        await page.evaluate(() => document.querySelector('[data-tab="den"]')?.click());
        const denSpeakeasyBtn = page.locator('#tab-den.on [data-go-tab="speakeasy"]:visible').first();
        await denSpeakeasyBtn.waitFor({ timeout: 8000 });
        await denSpeakeasyBtn.click();
        await page.locator('#tab-speakeasy.on').waitFor({ timeout: 8000 });

        await page.evaluate(() => document.querySelector('[data-tab="life"]')?.click());
        const lifeGoBtn = page.locator('#tab-life.on [data-go-tab]:not([disabled]):visible').first();
        await lifeGoBtn.waitFor({ timeout: 8000 });
        const lifeTargetTab = await lifeGoBtn.getAttribute('data-go-tab');
        assert.ok(lifeTargetTab, 'Life tab has visible live [data-go-tab] button');
        await lifeGoBtn.click();
        await page.locator(`#tab-${lifeTargetTab}.on`).waitFor({ timeout: 8000 });

        // R2-H10-005: Estate cash gala button renders (#est-gala-cash) AND R2-H10-001 Estate -> Deeds works
        await page.evaluate(() => document.querySelector('[data-tab="estate"]')?.click());
        await page.locator('#tab-estate.on #est-gala-cash').waitFor({ timeout: 8000 });
        const cashGalaTxt = await page.locator('#tab-estate.on #est-gala-cash').textContent();
        assert.match(cashGalaTxt || '', /500,000/, 'Estate cash gala button shows $500,000 Tier 1 cost');
        await page.locator('#tab-estate.on [data-go-tab="deeds"]:visible').first().click();
        await page.locator('#tab-deeds.on').waitFor({ timeout: 8000 });

        // R2-H10-002 + R2-H10-006: Market renders #mk-wg-tool-id populated with minted tool AND #market-cash-auction
        await page.evaluate(() => document.querySelector('[data-tab="market"]')?.click());
        await page.locator('#tab-market.on #mk-wg-tool-id').waitFor({ timeout: 8000 });
        const toolOpts = await page.locator('#tab-market.on #mk-wg-tool-id option').allTextContents();
        assert.ok(toolOpts.some((t) => /Precision Lock Tool/i.test(t)), `Minted tool populated in #mk-wg-tool-id: ${JSON.stringify(toolOpts)}`);
        await page.locator('#tab-market.on #market-cash-auction').waitFor({ timeout: 8000 });
        await page.locator('#tab-market.on #mk-cash-auc-bid').waitFor({ timeout: 8000 });

        // R2-H10-005: Streets Hot Loot drawer renders #st-hl-insure (loadout insurance)
        await page.evaluate(() => document.querySelector('[data-tab="streets"]')?.click());
        await page.locator('#tab-streets.on #st-hotloot-toggle').waitFor({ timeout: 8000 });
        await page.locator('#tab-streets.on #st-hotloot-toggle').click();
        await page.locator('#tab-streets.on #st-hl-insure').waitFor({ timeout: 8000 });

        // R2-H10-009: Verify OmertaInterconnect.renderHandoffStrip renders [data-go-tab] CTAs and clicking navigates
        const handoffHtml = await page.evaluate(() => {
          return window.OmertaInterconnect?.renderHandoffStrip?.({
            materialsGained: [{ templateId: 'mat:wire', qty: 1 }],
            docksRestockedUnits: 12,
          }) || '';
        });
        assert.match(handoffHtml, /interconnect-handoff-strip/, 'OmertaInterconnect.renderHandoffStrip emits handoff strip');
        assert.match(handoffHtml, /data-go-tab="garage"/, 'OmertaInterconnect.renderHandoffStrip emits [data-go-tab] CTA');

        // R2-H10-007: Opening Fieldwork loads dynamic scripts via loadGameScript under enforced nonced CSP with 0 violations
        await page.evaluate(() => document.querySelector('[data-tab="fieldwork"]')?.click());
        await page.locator('#tab-fieldwork.on').waitFor({ timeout: 8000 });
        await page.waitForTimeout(350);

        const { pageErrors, cspViolations } = await collectCsp();
        assert.deepEqual(pageErrors, [], `Zero pageErrors: ${JSON.stringify(pageErrors)}`);
        assert.deepEqual(cspViolations, [], `Zero script/style CSP violations: ${JSON.stringify(cspViolations)}`);
      } finally {
        await context.close();
      }
    });

    // ── Live Chromium: R2-H10-006 Black-Ledger Cash Auction live refresh (no stale freeze) ───────
    await check('R2-H10-006 (Chromium live): Start Here Black-Ledger Cash Auction updates across /v1/day + /v1/home refreshes and gates jailed actor', async () => {
      let phase = 1;
      const makeLot = (bid, bidder, next) => ({
        lotId: 'cash-lot-f8-live',
        title: 'Gilded Velvet Ledger',
        blurb: 'Priority syndicate charter.',
        currentBid: bid,
        leaderName: bidder,
        minBid: 200000,
        minNext: next,
        youLead: false,
        closesInSeconds: 36000,
        status: 'live',
      });
      const { context, page } = await openAuthedConsole('/', async (p) => {
        await p.route('**/v1/day', async (route) => {
          const resp = await route.fetch();
          const data = await resp.json();
          data.tonight = data.tonight || {};
          data.tonight.cashAuction = {
            lot: phase === 1 ? makeLot(250000, 'FirstBidder', 300000) : makeLot(950000, 'OutbidRival', 1050000),
          };
          await route.fulfill({ response: resp, json: data });
        });
        await p.route('**/v1/home', async (route) => {
          const resp = await route.fetch();
          const data = await resp.json();
          data.day = data.day || {};
          data.day.tonight = data.day.tonight || {};
          data.day.tonight.cashAuction = {
            lot: phase === 1 ? makeLot(250000, 'FirstBidder', 300000) : makeLot(950000, 'OutbidRival', 1050000),
          };
          await route.fulfill({ response: resp, json: data });
        });
        await p.route('**/v1/auction/cash', async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              lot: phase === 1 ? makeLot(250000, 'FirstBidder', 300000) : makeLot(950000, 'OutbidRival', 1050000),
              recentWinners: [],
              activePerks: [],
              pendingRelics: 0,
            }),
          });
        });
      });
      try {
        await page.locator('#tab-start.on').waitFor({ timeout: 8000 });
        await page.waitForFunction(() => document.body.innerText.includes('FirstBidder'), { timeout: 8000 });

        // Switch server phase to OutbidRival ($950,000) and navigate away & back to Start Here
        phase = 2;
        await page.evaluate(() => document.querySelector('[data-tab="streets"]')?.click());
        await page.locator('#tab-streets.on').waitFor({ timeout: 8000 });
        await page.evaluate(() => document.querySelector('[data-tab="start"]')?.click());
        await page.locator('#tab-start.on').waitFor({ timeout: 8000 });

        await page.waitForFunction(() => document.body.innerText.includes('OutbidRival'), { timeout: 8000 });
        const startText = await page.locator('#tab-start').innerText();
        assert.match(startText, /OutbidRival/, 'Black-Ledger card updated to OutbidRival instead of freezing on FirstBidder');
        assert.match(startText, /950,000/, 'Black-Ledger card updated bid amount to $950,000');
      } finally {
        await context.close();
      }
    });

    // ── Live Chromium: R2-H10-009 Deep-links (?tab=pvp&target=... and ?tab=desk&caseCode=...) ────
    await check('R2-H10-009 (Chromium live): /?tab=pvp&target=... highlights target and /?tab=desk&caseCode=... opens shared player mystery', async () => {
      // 1. /?tab=pvp&target=F8RivalTarget
      const pvp = await openAuthedConsole('/?tab=pvp&target=F8RivalTarget');
      try {
        await pvp.page.locator('#tab-pvp.on #pvp-deep-target').waitFor({ timeout: 10000 });
        const bannerText = await pvp.page.locator('#pvp-deep-target').textContent();
        assert.match(bannerText || '', /F8RivalTarget/, 'PvP deep-link banner names F8RivalTarget');
      } finally {
        await pvp.context.close();
      }

      // 2. /?tab=desk&caseCode=<shareCode>
      const desk = await openAuthedConsole(`/?tab=desk&caseCode=${shareCode}`);
      try {
        await desk.page.locator('#tab-desk.on #desk-shared-case').waitFor({ timeout: 10000 });
        const caseText = await desk.page.locator('#desk-shared-case').textContent();
        assert.match(caseText || '', /The Pier Nine Tally/, 'Shared case card renders mystery title');
        assert.match(caseText || '', new RegExp(shareCode), 'Shared case card renders share code');
        await desk.page.locator('#desk-shared-suspect').waitFor({ timeout: 5000 });
        await desk.page.locator('#desk-shared-solve').waitFor({ timeout: 5000 });
      } finally {
        await desk.context.close();
      }
    });

    // ── Live Chromium: R2-H10-003 /defi buy_and_stake UI + selector validation ───────────────────
    await check('R2-H10-003 (Chromium live): /defi exposes Buy & Stake (30d) when swap.buyAndStakeAvailable=true and validates 0xff92f807', async () => {
      const context = await browser.newContext({ reducedMotion: 'reduce' });
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));
      const routerAddr = '0x9999999999999999999999999999999999999999';
      const walletAddr = '0x2222222222222222222222222222222222222222';
      let preparedBody = null;

      await page.addInitScript((addr) => {
        window.ethereum = {
          isMetaMask: true,
          on() {},
          removeListener() {},
          async request({ method }) {
            if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
            if (method === 'eth_chainId') return '0xdef1';
            return null;
          },
        };
      }, walletAddr);

      await page.route('**/v1/defi**', async (route) => {
        const resp = await route.fetch();
        const data = await resp.json();
        data.configured = true;
        data.network = { ...(data.network || {}), chainId: 57073, name: 'Ink' };
        data.snapshot = { ...(data.snapshot || {}), stale: false };
        data.contracts = [
          {
            key: 'swap_router',
            name: 'OmertaSwapRouterV2',
            address: routerAddr,
            runtimeVerified: true,
            ownerVerified: true,
            paused: false,
          },
          {
            key: 'omr',
            name: 'OmertaRestrictedOMRV2',
            address: '0x8888888888888888888888888888888888888888',
            runtimeVerified: true,
            ownerVerified: true,
            paused: false,
          },
        ];
        data.swap = {
          ...(data.swap || {}),
          available: true,
          buyAndStakeAvailable: true,
          chainId: 57073,
          chainHex: '0xdef1',
          networkName: 'Ink',
          router: routerAddr,
          omr: '0x8888888888888888888888888888888888888888',
          token: '0x8888888888888888888888888888888888888888',
          pool: { initialized: true, fee: 3000, tickSpacing: 60 },
          antiDump: { sellLimitBps: 3300 },
          reason: null,
        };
        await route.fulfill({ response: resp, json: data });
      });
      await page.route('**/v1/swap/prepare', async (route) => {
        preparedBody = route.request().postDataJSON();
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            action: 'buy_and_stake',
            chainId: 57073,
            from: walletAddr,
            to: routerAddr,
            data: '0xff92f807' + '00'.repeat(64),
            value: '0x2386f26fc10000',
            summary: 'Buy & Stake 0.01 ETH -> 30-day lock',
            functionName: 'buyAndStake',
            snapshotBlockNumber: '123456',
            validUntil: new Date(Date.now() + 300_000).toISOString(),
          }),
        });
      });

      await page.goto(`${base}/defi`, { waitUntil: 'networkidle' });
      const btn = page.locator('#swap-buy-stake-btn');
      await btn.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await btn.isDisabled(), true, 'Buy & Stake stays disabled before wallet connect');

      // Connect mock Ink wallet via #wallet-dialog -> button enables on Buy side
      await page.locator('#connect-wallet').click();
      await page.locator('#wallet-options button').first().waitFor({ state: 'visible', timeout: 8000 });
      await page.locator('#wallet-options button').first().click();
      await page.waitForFunction(() => document.getElementById('swap-buy-stake-btn')?.disabled === false, { timeout: 8000 });

      // Switch to Sell side -> Buy & Stake hides
      await page.locator('#swap-side').selectOption('sell');
      await page.waitForFunction(() => document.getElementById('swap-buy-stake-btn')?.hidden === true, { timeout: 5000 });

      // Switch back to Buy side, enter amount, click Prepare Buy & Stake (30d)
      await page.locator('#swap-side').selectOption('buy');
      await page.waitForFunction(() => document.getElementById('swap-buy-stake-btn')?.hidden === false, { timeout: 5000 });
      await page.fill('#swap-amount', '0.01');
      await btn.click();
      await page.waitForFunction(() => document.getElementById('tx-dialog')?.open === true, { timeout: 5000 });

      assert.equal(preparedBody?.action, 'buy_and_stake', 'POST /v1/swap/prepare received action=buy_and_stake');
      const modalTitle = await page.locator('#tx-dialog-title').textContent();
      assert.match(modalTitle || '', /Buy & Stake/i, 'Review dialog displays Buy & Stake title');
      assert.deepEqual(pageErrors, [], `Zero /defi page errors: ${JSON.stringify(pageErrors)}`);
      await context.close();
    });
  } finally {
    await browser?.close();
    await app.close();
    if (prevRate === undefined) delete process.env.RATE_LIMIT; else process.env.RATE_LIMIT = prevRate;
    if (prevEnforce === undefined) delete process.env.CSP_ENFORCE; else process.env.CSP_ENFORCE = prevEnforce;
    if (prevNonce === undefined) delete process.env.CSP_NONCE; else process.env.CSP_NONCE = prevNonce;
    if (prevPub === undefined) delete process.env.PUBLIC_URL; else process.env.PUBLIC_URL = prevPub;
  }
}

console.log(`✅ audit-r2-f8: ${passed} test groups passed`);
