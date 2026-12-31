// Audit Fix G10 Regression Suite (`G10_FRONTEND_UI_CSP_PARITY`)
// Verifies all owned frontend/shell/SSR fixes:
//   D10-001, D10-002, D10-003, D10-005 (frontend/legal/path-pages), D10-006,
//   D10-007, D10-008, D10-011, D10-012, D10-013, D10-016, D10-017, D10-018, D10-019.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import vm from 'node:vm';
import { chromium } from 'playwright-core';
import { prepareClientShell } from '../src/client-shell.ts';
import { legalPage } from '../src/legal.ts';
import { renderPathQuizPage, renderPathResultPage } from '../src/path-pages.ts';
import { buildServer } from './server-fixture.js';

const read = (p) => fs.readFileSync(p, 'utf8');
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
assert.ok(executablePath, 'Set CHROMIUM_PATH to an installed Chromium browser.');

let browser;
try {
  // ── 1. D10-019: All 6 frontend esc() helpers escape single quotes (') ──────────────────────────
  await check('D10-019: all 6 frontend esc() helpers escape &, <, >, ", and single quote', () => {
    const sample = `a'b"<>&`;
    const expected = 'a&#39;b&quot;&lt;&gt;&amp;';

    // JS module helpers
    for (const [file, exportName] of [
      ['public/ui-hubs.js', 'OmertaUiHubs'],
      ['public/ux-interconnect.js', 'OmertaInterconnect'],
      ['public/screens/start-helpers.js', 'OmertaStartHelpers'],
    ]) {
      const src = read(file);
      assert.match(src, /&#39;/, `${file} escapes single quote`);
      const fnMatch = src.match(/function escHtml\(v\)[\s\S]*?\n  \}/);
      assert.ok(fnMatch, `${file} defines escHtml`);
      const escFn = vm.runInNewContext(`(${fnMatch[0]})`);
      assert.equal(escFn(sample), expected, `${file} escHtml escapes all 5 HTML characters`);
      // Also confirm syntax of full module
      new vm.Script(src, { filename: file });
      assert.ok(src.includes(exportName));
    }

    // Inline HTML helpers
    const arenaSrc = read('public/arena.html');
    const arenaEscLine = arenaSrc.match(/const esc = [^\n]+/)[0];
    assert.equal(vm.runInNewContext(`${arenaEscLine}; esc(${JSON.stringify(sample)})`), expected, 'arena.html esc()');

    const blotterSrc = read('public/blotter.html');
    const blotterEscMatch = blotterSrc.match(/var esc = function \(s\) \{[\s\S]*?\};/)[0];
    assert.equal(vm.runInNewContext(`${blotterEscMatch} esc(${JSON.stringify(sample)})`), expected, 'blotter.html esc()');

    const feeSrc = read('public/fee-flows.html');
    const feeEscLine = feeSrc.match(/function esc\(s\)\{[^\n]+\}/)[0];
    assert.equal(vm.runInNewContext(`${feeEscLine} esc(${JSON.stringify(sample)})`), expected, 'fee-flows.html esc()');
  });

  // ── 2. D10-011: /sale & /defi static prose aligns with canonical Ink Route B (60M / 20 ETH) ────
  await check('D10-011: public/sale.html and public/defi.html static copy matches canonical Ink Route B (60M OMR / 20 ETH)', () => {
    const sale = read('public/sale.html');
    assert.match(sale, /60 million OMR/, 'sale.html static prose states 60 million OMR');
    assert.match(sale, /graduation minimum is 20 ETH/, 'sale.html static prose states 20 ETH graduation minimum');
    assert.doesNotMatch(sale, /40 million OMR|minimum is 10 ETH/, 'sale.html no longer has stale 40M/10 ETH static prose');
    assert.match(sale, /60_000_000/, 'sale.html JS fallback retains 60M OMR');
    assert.match(sale, /20 ETH min \/ 60M OMR/, 'sale.html JS fallback retains Ink Route B floor text');

    const defi = read('public/defi.html');
    const termsMatch = defi.match(/<section class="section" id="market-terms"[\s\S]*?<\/section>/);
    assert.ok(termsMatch, 'defi.html has #market-terms section');
    const terms = termsMatch[0];
    assert.match(terms, /Route B public ETH\/OMR auction on Ink/, 'defi.html names Ink Route B');
    assert.match(terms, /60M OMR for the public auction/, 'defi.html states 60M OMR auction allocation');
    assert.match(terms, /30\.001M OMR/, 'defi.html states canonical 30.001M OMR LP reserve');
    assert.match(terms, /graduation minimum is 20 ETH/, 'defi.html states 20 ETH graduation minimum');
    assert.doesNotMatch(terms, /40M for the sale|minimum is 10 ETH/, 'defi.html no longer has stale 40M/10 ETH terms');
  });

  // ── 3. D10-005 (SSR helpers): legal.ts & path-pages.ts stamp CSP nonces when supplied ──────────
  await check('D10-005: src/legal.ts and src/path-pages.ts stamp CSP nonces on inline style/script tags', () => {
    const legal = legalPage('privacy', { nonce: 'nonce-legal-123' });
    assert.equal(legal.ready, true);
    assert.ok(legal.html.includes('<style nonce="nonce-legal-123">'), 'legalPage stamps style nonce');
    assert.equal((legal.html.match(/<(?:style|script)(?=\s|>)(?![^>]*\bnonce=)/gi) || []).length, 0);

    const quizHtml = renderPathQuizPage({ baseUrl: 'https://www.omerta.fun', nonce: 'nonce-quiz-456' });
    assert.ok(quizHtml.includes('<style nonce="nonce-quiz-456">:root'), 'path quiz stamps head style nonce');
    assert.ok(quizHtml.includes('<style nonce="nonce-quiz-456">\n'), 'path quiz stamps main style nonce');
    assert.ok(quizHtml.includes('<script nonce="nonce-quiz-456">\n'), 'path quiz stamps executable script nonce');

    const resultHtml = renderPathResultPage('gun', { baseUrl: 'https://www.omerta.fun', nonce: 'nonce-res-789' });
    assert.ok(resultHtml.includes('<style nonce="nonce-res-789">:root'), 'path result stamps head style nonce');
    assert.ok(resultHtml.includes('<script nonce="nonce-res-789">\n'), 'path result stamps executable script nonce');
  });

  // ── 4. D10-006: Zero inline HTML event handlers in client-shell, index, start-helpers, admin, sw
  await check('D10-006: zero inline onclick/onload/onerror attributes remain in owned templates & shell', () => {
    const indexSrc = read('public/index.html');
    const shell = prepareClientShell(indexSrc, (asset) => {
      try { return fs.readFileSync('public' + asset); } catch { return null; }
    });
    assert.doesNotMatch(shell.html, /\s(?:onclick|onload|onerror)\s*=/i, 'prepared landing shell has zero inline event handlers');
    assert.match(shell.html, /<script src="\/landing-loader\.js\?v=[a-f0-9]+" defer id="omerta-landing-loader"><\/script>/);
    assert.ok(shell.html.includes('id="client-load-reload"'), 'reload failure button uses id + addEventListener');

    for (const file of ['public/index.html', 'public/admin.html', 'public/screens/start-helpers.js', 'public/sw.js', 'src/client-shell.ts']) {
      const text = read(file);
      assert.doesNotMatch(text, /\s(?:onclick|onload|onerror)\s*=/i, `${file} has zero inline HTML event handler attributes`);
    }
  });

  // ── 5. D10-012: Collect All Passive unwraps res.body.totalCash / res.body.kitchenBatches ───────
  await check('D10-012: #start-collect-all handler unwraps act() wrapper { code, body: { totalCash, kitchenBatches } }', async () => {
    const indexSrc = read('public/index.html');
    const startIdx = indexSrc.indexOf("const collectAllBtn = t.querySelector('#start-collect-all');");
    assert.ok(startIdx >= 0, '#start-collect-all handler found');
    const block = indexSrc.slice(startIdx, indexSrc.indexOf('const briefSweep =', startIdx));

    const toasts = [];
    let refreshed = 0;
    const btn = { disabled: false, isConnected: true, onclick: null };
    const runWith = async (actResult) => {
      toasts.length = 0;
      refreshed = 0;
      vm.runInNewContext(block, {
        t: { querySelector: () => btn },
        act: async () => actResult,
        toast: (msg) => toasts.push(msg),
        fmt: (n) => Number(n).toLocaleString('en-US'),
        renderStart: async () => { refreshed++; },
      });
      await btn.onclick();
    };

    await runWith({ code: 200, body: { ok: true, totalCash: 4250, kitchenBatches: 2 } });
    assert.equal(toasts.length, 1, 'shows confirmation toast on unwrapped body');
    assert.match(toasts[0], /Collected \$4,250 \+ 2 batches\./);
    assert.equal(refreshed, 1);

    await runWith({ code: 400, body: { error: 'jailed', totalCash: 999 } });
    assert.equal(toasts.length, 0, 'does not show success toast on >=400 error wrapper');
  });

  // ── 6. D10-017: /blotter labels non-warrant links accurately ───────────────────────────────────
  await check('D10-017: /blotter uses route-aware link labels (caper, case, rivalry, warrant, dispatch)', () => {
    const blotterHtml = read('public/blotter.html');
    const script = blotterHtml.match(/<script>([\s\S]*?)<\/script>/)[1];
    const fnMatch = script.match(/function linkLabel\(item\) \{[\s\S]*?\n  \}/);
    assert.ok(fnMatch, 'blotter.html defines linkLabel()');
    const linkLabel = vm.runInNewContext(`(${fnMatch[0]})`);
    assert.equal(linkLabel({ href: '/caper/2026-12-31' }), 'Open caper ↗');
    assert.equal(linkLabel({ href: '/case/abc' }), 'Open case ↗');
    assert.equal(linkLabel({ href: '/rivalry/a/b' }), 'Open rivalry ↗');
    assert.equal(linkLabel({ href: '/beef/a/b' }), 'Open rivalry ↗');
    assert.equal(linkLabel({ href: '/warrant/w-1' }), 'Open warrant ↗');
    assert.equal(linkLabel({ href: '/wire' }), 'Open dispatch ↗');
    assert.equal(linkLabel({ href: '/caper/x', ctaLabel: 'Custom CTA ↗' }), 'Custom CTA ↗');
  });

  // ── 7. D10-018: Dead territory/business tab references cleaned up safely ───────────────────────
  await check('D10-018: dead territory/business tab handlers removed while preserving setTab("business") -> empire redirect', () => {
    const strat = read('public/strategy-command.js');
    assert.ok(!strat.includes("currentTab === 'territory'"), 'strategy-command removes dead territory tab check');
    assert.ok(!strat.includes('tab-territory'), 'strategy-command removes dead #tab-territory target');

    const noir = read('public/noir-shell.js');
    assert.ok(!noir.includes("business: 'Enterprise Desk'"), 'noir-shell removes dead business label');

    const index = read('public/index.html');
    assert.ok(!index.includes('async function renderBusiness('), 'index.html removes unreachable renderBusiness()');
    assert.ok(!index.includes('destroyBusinessDesk'), 'index.html removes unused destroyBusinessDesk()');
    assert.ok(index.includes("if (id === 'business') id = 'empire';"), 'setTab("business") redirect preserved');
  });

  // ── 8. D10-002 (unit): No dead /v1/content/* POST mutations & progression routes to fieldwork ──
  await check('D10-002: frontend removes dead /v1/content/* POST endpoints and routes case goals to fieldwork', () => {
    const index = read('public/index.html');
    const quests = read('public/ux-quests.js');
    assert.doesNotMatch(index, /\/v1\/content\/[^'"`\s]+\/(?:instances|join|act|consent|leave|claim|release|notes|quality|exchange\/list)/);
    assert.doesNotMatch(quests, /\/v1\/content\/[^'"`\s]+\/(?:instances|join|act|consent|leave|claim|release|notes|quality|exchange\/list)/);

    const ctx = vm.createContext({ window: {}, document: {}, location: { search: '' }, localStorage: { getItem: () => null, setItem: () => {} } });
    vm.runInContext(read('public/ux-progression.js'), ctx);
    const model = ctx.window.OmertaProgressionModel;
    const gs = model.goals({ trades: [] }, {
      content: { instances: [{ id: 'inst-1', title: 'Dockside Ledger', status: 'active' }] },
    });
    const caseGoal = gs.find((g) => g.id === 'case:inst-1');
    assert.ok(caseGoal, 'case goal emitted');
    assert.equal(caseGoal.tab, 'fieldwork', 'pinned case goal routes to fieldwork tab');
    const st = model.goalStatus(caseGoal, {}, { content: { instances: [{ id: 'inst-1', status: 'active' }] } });
    assert.match(st.text, /Fieldwork/i);
  });

  // ── 9. Real Chromium browser proofs: D10-001, D10-002 (ux-quests), D10-003, D10-005, D10-006,
  //       D10-007, D10-008, D10-013, D10-016 under enforced nonced CSP ──────────────────────────
  browser = await chromium.launch({ executablePath, headless: true });

  await check('D10-001, D10-007, D10-013: world-fieldwork unwraps { operation }, sends { optionId } to /choices/:nodeId, enforces $100 exchange min', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const fwSrc = read('public/world-fieldwork.js');
    await page.route('http://localhost/fw', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body><div id="host"></div><script src="/world-fieldwork.js"></script></body></html>' }));
    await page.route('http://localhost/world-fieldwork.js', (r) => r.fulfill({ status: 200, contentType: 'application/javascript', body: fwSrc }));
    await page.goto('http://localhost/fw', { waitUntil: 'load' });

    const result = await page.evaluate(async () => {
      const actCalls = [];
      const mountRes = window.OmertaFieldwork.mount(document.getElementById('host'), {
        character: { id: 'char-1', name: 'Sal' },
        initialView: 'operations',
        confirm: async () => true,
        api: async (_method, path) => {
          if (path === '/v1/worldgraph/inventory') {
            return { code: 200, body: { stacks: [{ templateId: 'material:salvaged_steel', qty: 4 }], items: [] } };
          }
          if (path === '/v1/market/wg') return { code: 200, body: { listings: [] } };
          if (path === '/v1/worldgraph/recipes') return { code: 200, body: { recipes: [] } };
          if (path === '/v1/worldgraph/mysteries') {
            return { code: 200, body: { mysteries: [{ graphId: 'district-docks-story', instanceId: 'inst-1', title: 'Docks Story', status: 'active' }] } };
          }
          if (path === '/v1/worldgraph/mysteries/district-docks-story') {
            return {
              code: 200,
              body: {
                status: 'active',
                nodes: [{
                  id: 'docks-choice',
                  type: 'choice',
                  title: 'Choose Approach',
                  status: 'available',
                  options: [{ id: 'quiet', title: 'Slip past guards' }],
                }],
              },
            };
          }
          if (path === '/v1/worldgraph/operations') {
            return { code: 200, body: { catalog: [], operations: [{ operationId: 'op-1', title: 'The Quiet Pier Run', status: 'forming' }] } };
          }
          if (path === '/v1/worldgraph/operations/op-1') {
            // Exact wrapped shape returned by src/routes/worldgraph.ts:189
            return {
              code: 200,
              body: {
                operation: {
                  operationId: 'op-1',
                  title: 'The Quiet Pier Run',
                  status: 'forming',
                  roles: [{ roleId: 'lookout', title: 'Lookout', filled: false, contributions: 0 }],
                  nodes: [{ id: 'step-1', title: 'Watch the pier', status: 'available' }],
                  progress: { completed: 0, total: 1 },
                  uiActions: [],
                },
              },
            };
          }
          if (path === '/v1/worldgraph/operations/op-1/role') {
            return { code: 404, body: { error: 'operation_unavailable' } };
          }
          return { code: 404, body: { error: 'not_found' } };
        },
        act: async (method, path, body) => {
          actCalls.push({ method, path, body });
          return { code: 200, body: { ok: true } };
        },
      });
      await new Promise((r) => setTimeout(r, 40));

      // D10-001 assertions on Operations pane
      const opPaneError = document.querySelector('.fieldwork-pane-error')?.textContent || '';
      const opHeading = document.querySelector('.fieldwork-case h2')?.textContent || '';
      const claimBtn = document.querySelector('[data-fieldwork-role="lookout"] [data-fieldwork-action]');
      const claimDisabled = claimBtn ? claimBtn.disabled : true;

      // D10-007 assertions on Mystery choice fallback
      mountRes.selectView('mysteries');
      await new Promise((r) => setTimeout(r, 20));
      const choiceBtn = document.querySelector('[data-fieldwork-node="docks-choice"] [data-fieldwork-action]');
      choiceBtn?.click();
      await new Promise((r) => setTimeout(r, 30));
      const choiceCall = actCalls[actCalls.length - 1] || null;

      // D10-013 assertions on Materials Exchange min="100"
      mountRes.selectView('inventory');
      await new Promise((r) => setTimeout(r, 20));
      const priceInput = document.querySelector('[data-fieldwork-wg-list-form] input[name="price"]');
      const minAttr = priceInput?.getAttribute('min');
      const maxAttr = priceInput?.getAttribute('max');
      const callsBefore = actCalls.length;
      priceInput.value = '50';
      document.querySelector('[data-fieldwork-wg-list-form]').dispatchEvent(new Event('submit', { cancelable: true }));
      await new Promise((r) => setTimeout(r, 20));
      const rejected50 = actCalls.length === callsBefore;
      const notice50 = document.querySelector('.fieldwork-notice--error')?.textContent || '';

      const freshPriceInput = document.querySelector('[data-fieldwork-wg-list-form] input[name="price"]');
      freshPriceInput.value = '100';
      document.querySelector('[data-fieldwork-wg-list-form]').dispatchEvent(new Event('submit', { cancelable: true }));
      await new Promise((r) => setTimeout(r, 20));
      const listCall = actCalls[actCalls.length - 1] || null;

      mountRes.destroy();
      return { opPaneError, opHeading, claimDisabled, choiceCall, minAttr, maxAttr, rejected50, notice50, listCall };
    });

    assert.equal(result.opPaneError, '', 'Operations pane loads wrapped { operation } with zero error');
    assert.equal(result.opHeading, 'The Quiet Pier Run', 'Operations detail renders title');
    assert.equal(result.claimDisabled, false, 'Operations action buttons stay enabled');

    assert.ok(result.choiceCall, 'Mystery choice fallback fires action');
    assert.equal(result.choiceCall.path, '/v1/worldgraph/mysteries/district-docks-story/choices/docks-choice');
    assert.deepEqual(result.choiceCall.body, { optionId: 'quiet' });

    assert.equal(result.minAttr, '100', 'Materials Exchange price input sets min="100"');
    assert.equal(result.maxAttr, '50000000', 'Materials Exchange price input sets max="50000000"');
    assert.equal(result.rejected50, true, 'Price $50 blocked client-side before API call');
    assert.match(result.notice50, /\$100/);
    assert.equal(result.listCall?.path, '/v1/market/wg/list');
    assert.deepEqual(result.listCall?.body, { templateId: 'material:salvaged_steel', qty: 1, price: 100 });
    await context.close();
  });

  await check('D10-008: ux-world unwraps { operation } cache and renders Crew Operations on investigation layer', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setContent('<!doctype html><html><body><div id="tabs"></div><div id="tab-map"></div></body></html>');
    await page.addScriptTag({ path: 'public/ux-world.js' });

    const out = await page.evaluate(() => {
      const store = new Map();
      const workspace = {
        get: (k, d) => store.get(k) || d,
        set: (k, v) => store.set(k, v),
        status: () => ({ state: 'local' }),
        subscribe: () => () => {},
      };
      const world = window.createOmertaWorld({
        getState: () => ({ session: { accountId: 'acc-1' }, me: { id: 'char-1', loc: 'docks', trades: [] }, currentTab: 'map', tabs: { map: 'Map', fieldwork: 'Fieldwork' }, venues: [] }),
        read: async () => ({ code: 200, body: {} }),
        navigate: () => {},
        notify: () => {},
        workspace,
      });
      world.observe('/v1/map', { districts: [{ id: 'docks', name: 'The Docks', state: 'open', neighbours: [] }] });
      world.observe('/v1/worldgraph/operations/op-99', {
        operation: { operationId: 'op-99', title: 'The Quiet Pier Run', status: 'active', nodes: [{ id: 's1' }, { id: 's2' }] },
      });
      world.render();
      const select = document.querySelector('[data-world-layer]');
      select.value = 'investigation';
      select.dispatchEvent(new Event('change'));
      const html = document.querySelector('.ux-world-panel')?.innerHTML || '';
      world.destroy();
      return html;
    });

    assert.ok(out.includes('The Quiet Pier Run'), 'World Map investigation layer renders unwrapped Crew Operation');
    assert.ok(out.includes('data-world-op="op-99"'), 'World Map links directly to operation op-99');
    assert.ok(out.includes('2 steps'), 'World Map displays operation step count');
    await context.close();
  });

  await check('D10-002 (DOM): ux-quests opens cases via live /v1/worldgraph/mysteries/:id/start and omits 404 shared handoff POST form', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setContent('<!doctype html><html><body><div id="tab-desk"></div></body></html>');
    await page.addScriptTag({ path: 'public/ux-quests.js' });

    const out = await page.evaluate(async () => {
      const actions = [];
      const navs = [];
      const fwEvents = [];
      document.addEventListener('omerta:fieldwork-navigate', (e) => fwEvents.push(e.detail));
      const quests = window.createOmertaQuests({
        getState: () => ({ session: { accountId: 'acc-1' }, me: { id: 'char-1', loc: 'docks' }, currentTab: 'desk' }),
        read: async (path) => {
          if (path === '/v1/content') {
            return {
              code: 200,
              body: {
                experiences: [{
                  namespace: 'district-docks-story',
                  graphId: 'district-docks-story',
                  title: 'The Docks Story',
                  scopes: ['solo'],
                  roles: [{ id: 'investigator', title: 'Lead Investigator' }],
                  eligible: true,
                  blockedBy: [],
                  linkHint: { tab: 'fieldwork', view: 'mysteries', graphId: 'district-docks-story', apiPath: '/v1/worldgraph/mysteries/district-docks-story/start' },
                }],
                instances: [{
                  id: 'inst-solo-1',
                  namespace: 'district-docks-story',
                  graphId: 'district-docks-story',
                  title: 'Active Docks Case',
                  status: 'active',
                  scopeKind: 'solo',
                  nodes: [],
                  actions: [],
                }],
                lobbies: [],
              },
            };
          }
          return { code: 200, body: {} };
        },
        action: async (method, path, body) => {
          actions.push({ method, path, body });
          return { code: 200, body: { ok: true } };
        },
        navigate: (tab) => navs.push(tab),
        notify: () => {},
      });

      quests.render();
      await new Promise((r) => setTimeout(r, 40));
      // Active solo instance is selected first: verify no dead shared handoff form and Fieldwork CTA present
      const hasSharedHandoffBtn = [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Post shared handoff'));
      const hasContinueBtn = [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Continue this case in Fieldwork'));

      // Switch picker to the experience prospectus and submit
      const picker = document.querySelector('#ux-quests select');
      picker.value = 'case:district-docks-story';
      picker.dispatchEvent(new Event('change'));
      await new Promise((r) => setTimeout(r, 20));
      const form = document.querySelector('#ux-quests form.quest-form');
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await new Promise((r) => setTimeout(r, 40));

      quests.destroy();
      return { hasSharedHandoffBtn, hasContinueBtn, actions, navs, fwEvents };
    });

    assert.equal(out.hasSharedHandoffBtn, false, 'solo WorldGraph instance does not show dead 404 shared handoff form');
    assert.equal(out.hasContinueBtn, true, 'active case renders Fieldwork continuation button');
    assert.equal(out.actions.length, 1);
    assert.equal(out.actions[0].path, '/v1/worldgraph/mysteries/district-docks-story/start');
    assert.deepEqual(out.actions[0].body, {});
    assert.ok(out.navs.includes('fieldwork'), 'opening case navigates to fieldwork');
    assert.equal(out.fwEvents[0]?.graphId, 'district-docks-story');
    await context.close();
  });

  await check('D10-016: /admin panels escape all server-supplied metadata and bind data-build-tx without inline onclick', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const xssFired = [];
    const adminErrors = [];
    page.on('dialog', async (d) => { xssFired.push(d.message()); await d.dismiss(); });
    page.on('pageerror', (err) => adminErrors.push(err.message));
    await page.exposeFunction('__recordXss', (m) => xssFired.push(m));
    await page.route('http://localhost/**', async (route) => {
      const url = new URL(route.request().url()).pathname;
      if (url === '/admin') return route.fulfill({ status: 200, contentType: 'text/html', body: read('public/admin.html') });
      if (url.endsWith('.css')) return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
      const poison = `<img src=x onerror="__recordXss('xss')">&'"`;
      if (url === '/v1/mod/overview') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            economy: { ammPrice: 1, omrSupply: 100, omrStaked: 0, ammCash: 100, ammOmr: 100, taxPool: 0, eventFund: 0, stakePool: 0, den: { profit: 0, distributed: 0 }, gangTreasury: 0, gangCount: 0, charWealth: 0 },
            players: { active24h: 1, accounts: 1, alive: 1, dead: 0, jailed: 0, indicted: 0 },
            top: [],
            backups: { state: 'failing', lastArchivedWal: poison, lastFailedWal: poison, archivedCount: 1, failedCount: 1, secondsSinceArchived: 10, secondsSinceFailed: 5 },
            social: { mode: poison, rewardsLive: false, posts: false, x: false },
            alerting: { webhook: false },
          }),
        });
      }
      if (url === '/v1/mod/chain/params') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            configured: true,
            rows: [{ key: `bond.cap${poison}`, label: 'Cap', contract: 'Vault', setter: 'setCap', args: [`amt${poison}`], live: '10', why: 'test', wall: 'max' }],
          }),
        });
      }
      if (url === '/v1/mod/integrations') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            integrations: [{ name: poison, kind: poison, live: false, why: poison, needs: [poison], steps: poison, caveat: poison }],
            capacity: { poolMax: 20, declared: true, aboveCliff: false, note: poison },
          }),
        });
      }
      if (url === '/v1/mod/funnel') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            characters: { alive: 5 },
            levels: { lvl_1_4: 5, lvl_5_9: 0, lvl_10_19: 0, lvl_20_plus: 0 },
            progression: {},
            firstWeek: { capstone: 0 },
            career: { started: 1, cashPaid: 100, reached: { [poison]: 1 }, completed: { [poison]: 0 }, tasks: { [poison]: 0 } },
          }),
        });
      }
      if (url === '/v1/mod/engagement') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            window: 7,
            players: { humans: 1, agents: 0, activeInWindow: 1, neverActive: 0 },
            retention: { d1: { rate: null, pending: 1 }, d7: { rate: null, pending: 1 }, medianActiveDays: 1 },
            systems: [{ system: poison, accounts: 1, events: 1 }],
            dead: [poison],
            untracked: [poison],
            uncatalogued: [],
          }),
        });
      }
      if (url === '/v1/mod/chain/tx') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ to: '0x1111111111111111111111111111111111111111', data: '0xdeadbeef', next: 'Sign in Safe' }),
        });
      }
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    });

    await page.goto('http://localhost/admin', { waitUntil: 'domcontentloaded' });
    await page.fill('#mkey', 'test-mod-key');
    await page.click('#enter');
    await page.locator('#p-chainparams [data-build-tx]').waitFor({ timeout: 5000 });
    await new Promise((r) => setTimeout(r, 80));

    const checkDom = await page.evaluate(() => ({
      imgCount: document.querySelectorAll('#dash img').length,
      inlineOnclickCount: document.querySelectorAll('#dash [onclick]').length,
      hasBuildTxBtn: document.querySelectorAll('#p-chainparams [data-build-tx]').length,
    }));
    assert.deepEqual(adminErrors, [], `Zero admin page errors: ${JSON.stringify(adminErrors)}`);
    assert.equal(xssFired.length, 0, 'XSS payload never executed in /admin');
    assert.equal(checkDom.imgCount, 0, 'Zero unescaped <img> nodes injected across all 6 /admin panels');
    assert.equal(checkDom.inlineOnclickCount, 0, 'Zero inline onclick attributes in /admin');
    assert.equal(checkDom.hasBuildTxBtn, 1, 'Delegated [data-build-tx] button rendered');

    await page.click('#p-chainparams [data-build-tx]');
    await page.locator('#p-chainparams textarea').waitFor({ timeout: 3000 });
    assert.equal(await page.locator('#p-chainparams textarea').inputValue(), '0xdeadbeef', 'data-build-tx listener invokes buildTx cleanly');
    await context.close();
  });

  // ── 10. Live Enforced Nonced CSP Browser Proof: D10-003, D10-005 (site-analytics.js), D10-006 ──
  await check('D10-003 + D10-005 + D10-006 (Chromium live): enforced nonced CSP boots game via landing-loader & site-analytics without CSP violations', async () => {
    const prevEnforce = process.env.CSP_ENFORCE;
    const prevNonce = process.env.CSP_NONCE;
    const prevRate = process.env.RATE_LIMIT;
    process.env.CSP_ENFORCE = 'on';
    process.env.CSP_NONCE = 'on';
    process.env.RATE_LIMIT = 'off';

    const reservation = net.createServer();
    await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
    const port = reservation.address().port;
    await new Promise((resolve) => reservation.close(resolve));
    const prevPub = process.env.PUBLIC_URL;
    process.env.PUBLIC_URL = `http://127.0.0.1:${port}`;
    const base = process.env.PUBLIC_URL;

    const app = await buildServer();
    try {
      await app.listen({ port, host: '127.0.0.1' });
      const context = await browser.newContext({ reducedMotion: 'reduce' });
      const page = await context.newPage();
      const cspViolations = [];
      const pageErrors = [];
      await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', (e) => {
          window.__cspViolations.push({
            directive: e.violatedDirective,
            effective: e.effectiveDirective,
            blockedURI: e.blockedURI,
          });
        });
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const resp = await page.goto(base, { waitUntil: 'networkidle' });
      const cspHeader = resp.headers()['content-security-policy'] || '';
      assert.match(cspHeader, /'nonce-[^']+'/, 'Enforced Content-Security-Policy header contains nonce');

      // Wait briefly to confirm site-analytics.js style injection and landing transport caused zero CSP errors
      await page.waitForSelector('#site-analytics-choices');
      const analyticsStyleNonce = await page.evaluate(() => {
        const styles = [...document.head.querySelectorAll('style')];
        const analytics = styles.find((s) => s.textContent.includes('#site-analytics-choices'));
        return analytics ? Boolean(analytics.nonce) : false;
      });
      assert.equal(analyticsStyleNonce, true, 'site-analytics.js propagates CSP nonce onto injected <style>');

      // Click Play as Guest to trigger landing-loader.js dynamic runtime injection under enforced nonced CSP!
      await page.locator('#btn-guest').click();
      await page.waitForFunction(() => window.OmertaGameReady === true, { timeout: 15000 });
      await page.locator('#screen-create:not(.hidden)').waitFor({ timeout: 15000 });

      const runtimeViolations = await page.evaluate(() => window.__cspViolations);
      for (const v of runtimeViolations) {
        // Inline style="..." attributes emit style-src-attr until server.ts adds style-src-attr 'unsafe-inline' (G8 handoff).
        if (v.effective === 'style-src-attr') continue;
        cspViolations.push(v);
      }
      assert.deepEqual(pageErrors, [], `Zero page errors under enforced nonced CSP: ${JSON.stringify(pageErrors)}`);
      assert.deepEqual(cspViolations, [], `Zero script/style-element CSP violations under enforced nonced CSP: ${JSON.stringify(cspViolations)}`);
      await context.close();
    } finally {
      await app.close();
      if (prevEnforce === undefined) delete process.env.CSP_ENFORCE; else process.env.CSP_ENFORCE = prevEnforce;
      if (prevNonce === undefined) delete process.env.CSP_NONCE; else process.env.CSP_NONCE = prevNonce;
      if (prevRate === undefined) delete process.env.RATE_LIMIT; else process.env.RATE_LIMIT = prevRate;
      if (prevPub === undefined) delete process.env.PUBLIC_URL; else process.env.PUBLIC_URL = prevPub;
    }
  });

  console.log(`✅ audit-fix-g10: ${passed} test groups passed`);
} finally {
  await browser?.close();
}
