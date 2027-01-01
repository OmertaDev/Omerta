// Round 3 Audit Remediation — F9 regression suite:
//   - R3-H9-001: GET /v1/genesis-auction/public + /sale live sync, endsAt, bidding CTA, no dormant 503/401 spam
//   - R3-H9-002: /defi swap desk quote invalidation & async race guards (accountsChanged, Change wallet, amount, slippage, post-approve)
//   - R3-H9-003: WalletConnect v2 optionalChains always includes canonical Ink (57073) on /defi and /
//   - R3-H9-004: public/sw.js (v18) never caches dynamic non-/v1/ endpoints (/health, /openapi/*, /agents, /llms.txt, /card/*, /badge/*)
//   - R3-H9-005: /defi prepareSwap() enforces strict hex value, exact buy/buy_and_stake wei, approve spender+amount, runtimeVerified, validUntil
//   - R3-H9-006: /consigliere human-readable agent 403 notice (not raw code / #signed-out) + bounded exponential-backoff WS reconnect
//   - Shield Ledger Prep: 5 claim controls in public/index.html gated with groundOff / toGround
process.env.RATE_LIMIT = 'off';
process.env.INVITE_MODE = 'off';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import Fastify from 'fastify';
import { chromium } from 'playwright-core';
import { keccak256, toBytes } from 'viem';
import { buildServer } from './server-fixture.js';
import { register as registerGenesisAuction } from '../src/routes/genesisauction.ts';

if (process.env.DATABASE_URL) {
  throw new Error('test/audit-r3-f9.js requires disposable pg-mem; clear DATABASE_URL.');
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
assert.ok(executablePath, 'Chromium/Chrome executable required for R3-F9 browser verification');

const checks = [];
async function check(name, fn) {
  await fn();
  checks.push(name);
  console.log(`  ✓ ${name}`);
}

const app = await buildServer();
let browser;

try {
  // ── 1. R3-H9-001 (HTTP): GET /v1/genesis-auction/public dormant + live verified Route B ──────
  await check('R3-H9-001 (HTTP): /v1/genesis-auction/public works unauthenticated without ?account= and strips per-wallet fields', async () => {
    // 1a. Dormant server: public summary returns 200 pending (no 401/503 spam); authed route stays 401/503.
    const dormantApp = Fastify();
    registerGenesisAuction(dormantApp, {
      env: {},
      auth: async (req, reply) => {
        if (req.headers.authorization !== 'Bearer ok') return reply.code(401).send({ error: 'unauthorized' });
      },
    });
    const pubDormant = await dormantApp.inject({ method: 'GET', url: '/v1/genesis-auction/public' });
    assert.equal(pubDormant.statusCode, 200);
    assert.equal(pubDormant.headers['cache-control'], 'no-store');
    const pubBody = pubDormant.json();
    assert.equal(pubBody.configured, false);
    assert.equal(pubBody.live, false);
    assert.equal(pubBody.status, 'pending');
    assert.equal(pubBody.endsAt, null);
    assert.equal(pubBody.auctionUrl, null);
    assert.equal('account' in pubBody, false);
    assert.equal('bid' in pubBody, false);
    // Authed endpoint remains locked down
    const authedDenied = await dormantApp.inject({ method: 'GET', url: '/v1/genesis-auction' });
    assert.equal(authedDenied.statusCode, 401);
    await dormantApp.close();

    // 1b. Live verified Route B manifest on Ink (57073) with mock RPC client
    const addr = (hexByte) => '0x' + hexByte.repeat(20);
    const codeFor = (tag) => '0x' + Buffer.from(tag, 'utf8').toString('hex');
    const hashFor = (tag) => keccak256(codeFor(tag));
    const SAFE = '0x1000000000000000000000000000000000000001';
    const DEV = '0xA87b7A7eEcB6f4c771445f5cBa5bb0d4b29E5ceD';
    const RWA = '0x2000000000000000000000000000000000000002';
    const COMM = '0x3000000000000000000000000000000000000003';
    const POL = '0x4000000000000000000000000000000000000004';
    const REW_RECIP = '0x5000000000000000000000000000000000000005';
    const contracts = {
      auction: { address: addr('a1'), runtimeCodeHash: hashFor('auction-code') },
      coordinator: { address: addr('a2'), runtimeCodeHash: hashFor('coord-code') },
      omr: { address: addr('a3'), runtimeCodeHash: hashFor('omr-code') },
      ethRewards: { address: REW_RECIP, runtimeCodeHash: hashFor('rewards-code') },
      ethStaking: { address: addr('a5'), runtimeCodeHash: hashFor('staking-code') },
    };
    const dependencies = {
      poolManager: { address: addr('b1'), runtimeCodeHash: hashFor('pm-code') },
      positionManager: { address: addr('b2'), runtimeCodeHash: hashFor('posm-code') },
      permit2: { address: addr('b3'), runtimeCodeHash: hashFor('p2-code') },
      hook: { address: addr('b4'), runtimeCodeHash: hashFor('hook-code') },
    };
    const saleAmount = 60_000_000n * 10n ** 18n;
    const minRaise = 20n * 10n ** 18n;
    const ceilFloor = ((minRaise << 96n) + saleAmount - 1n) / saleAmount;
    const tickSpacing = (ceilFloor + 99n) / 100n;
    const floorPrice = tickSpacing * 100n;
    const clearingPrice = floorPrice * 2n;
    const blockHash = '0x' + 'cc'.repeat(32);
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const revPolicy = keccak256(toBytes('OMERTA_RESTRICTED_LP_REVENUE_V2_350_BASE_50_ETH_STAKERS_BOTH_DIRECTIONS'));
    const codeByAddr = new Map([
      [contracts.auction.address.toLowerCase(), codeFor('auction-code')],
      [contracts.coordinator.address.toLowerCase(), codeFor('coord-code')],
      [contracts.omr.address.toLowerCase(), codeFor('omr-code')],
      [contracts.ethRewards.address.toLowerCase(), codeFor('rewards-code')],
      [contracts.ethStaking.address.toLowerCase(), codeFor('staking-code')],
      [dependencies.poolManager.address.toLowerCase(), codeFor('pm-code')],
      [dependencies.positionManager.address.toLowerCase(), codeFor('posm-code')],
      [dependencies.permit2.address.toLowerCase(), codeFor('p2-code')],
      [dependencies.hook.address.toLowerCase(), codeFor('hook-code')],
    ]);
    const manifest = {
      chainId: 57073,
      route: 'route-b',
      contracts,
      dependencies,
      policy: {
        totalSupplyWei: (100_000_000n * 10n ** 18n).toString(),
        decimals: 18,
        saleTokenAmountWei: saleAmount.toString(),
        lpTokenAmountWei: (30_001_000n * 10n ** 18n).toString(),
        minimumRaiseWei: minRaise.toString(),
        lpProceedsBps: 5000,
        claimsAtAuctionEnd: true,
        familySafe: SAFE,
        liquidityOwner: SAFE,
        unsoldRecipient: SAFE,
      },
      hookPolicy: {
        baseTradeBps: 350, rewardsTradeBps: 50, totalTradeBps: 400, maxSurgeBps: 50,
        developerBps: 127, rwaBps: 51, communityBps: 76, polBps: 96,
        rewardsRecipient: contracts.ethRewards.address,
        recipients: [DEV, RWA, COMM, POL, contracts.ethRewards.address],
      },
    };
    const mockClient = {
      getChainId: async () => 57073,
      getBlock: async () => ({ number: 1000n, hash: blockHash, timestamp: nowSec }),
      getCode: async ({ address }) => codeByAddr.get(String(address).toLowerCase()) || '0x',
      readContract: async ({ address, functionName, args = [] }) => {
        const a = String(address).toLowerCase();
        if (a === contracts.auction.address.toLowerCase()) {
          const map = {
            token: contracts.omr.address,
            currency: '0x0000000000000000000000000000000000000000',
            validationHook: '0x0000000000000000000000000000000000000000',
            launchGate: contracts.coordinator.address,
            fundsRecipient: contracts.coordinator.address,
            launchGateCodeHash: contracts.coordinator.runtimeCodeHash,
            tokensRecipient: SAFE,
            totalSupply: saleAmount,
            requiredCurrencyRaised: minRaise,
            launchChainId: 57073n,
            blockNumberish: 1000n,
            startBlock: 900n,
            endBlock: 4600n, // +3600 blocks (~1h on Ink)
            claimBlock: 4600n,
            floorPrice,
            MAX_BID_PRICE: floorPrice * 1000n,
            tickSpacing,
            isGraduated: true,
            currencyRaised: 25n * 10n ** 18n,
            clearingPrice,
          };
          return map[functionName];
        }
        if (a === contracts.coordinator.address.toLowerCase()) {
          const map = {
            auction: contracts.auction.address,
            omr: contracts.omr.address,
            auctionCodeHash: contracts.auction.runtimeCodeHash,
            treasury: SAFE,
            liquidityOwner: SAFE,
            vig: SAFE,
            founder: DEV,
            publicOnly: true,
            tokenReserve: 30_001_000n * 10n ** 18n,
            poolManager: dependencies.poolManager.address,
            positionManager: dependencies.positionManager.address,
            permit2: dependencies.permit2.address,
            poolKey: ['0x0000000000000000000000000000000000000000', contracts.omr.address, 3000, 60, dependencies.hook.address],
            hookCodeHash: dependencies.hook.runtimeCodeHash,
            chainId: 57073n,
            playerMigrationSucceeded: false,
            playerClaimsOpen: false,
            playerPriceX96: 0n,
            liquidityPriceX96: 0n,
            genesisBidsOpen: true,
          };
          return map[functionName];
        }
        if (a === contracts.omr.address.toLowerCase()) {
          if (functionName === 'totalSupply') return 100_000_000n * 10n ** 18n;
          if (functionName === 'decimals') return 18;
          if (functionName === 'settlementManager') return dependencies.poolManager.address;
          if (functionName === 'isOperator') return true;
          if (functionName === 'isRecipient') return false;
        }
        if (a === dependencies.positionManager.address.toLowerCase() && functionName === 'poolManager') {
          return dependencies.poolManager.address;
        }
        if (a === dependencies.hook.address.toLowerCase()) {
          if (functionName === 'BASE_SELL_BPS') return 350;
          if (functionName === 'MAX_SURGE_BPS') return 50;
          if (functionName === 'REWARDS_BPS') return 50;
          if (functionName === 'rewardsRecipient') return contracts.ethRewards.address;
          if (functionName === 'managerCollectsRevenue') return true;
          if (functionName === 'recipients') return manifest.hookPolicy.recipients[Number(args[0])];
        }
        if (a === dependencies.poolManager.address.toLowerCase()) {
          if (functionName === 'rewardsRecipient') return contracts.ethRewards.address;
          if (functionName === 'revenuePolicyId') return revPolicy;
          if (functionName === 'TRADE_FEE_BPS') return 400;
          if (functionName === 'omr') return contracts.omr.address;
          if (functionName === 'developerRecipient') return DEV;
          if (functionName === 'rwaRecipient') return RWA;
          if (functionName === 'communityRecipient') return COMM;
          if (functionName === 'polRecipient') return POL;
        }
        if (a === contracts.ethRewards.address.toLowerCase()) {
          const map = {
            safe: SAFE,
            omr: contracts.omr.address,
            rewardVault: contracts.ethStaking.address,
            rewardVaultRuntimeHash: contracts.ethStaking.runtimeCodeHash,
            omrRuntimeHash: contracts.omr.runtimeCodeHash,
            manager: dependencies.poolManager.address,
            managerRuntimeHash: dependencies.poolManager.runtimeCodeHash,
            canonicalHookRuntimeHash: dependencies.hook.runtimeCodeHash,
            poolKey: ['0x0000000000000000000000000000000000000000', contracts.omr.address, 3000, 60, dependencies.hook.address],
          };
          return map[functionName];
        }
        if (a === contracts.ethStaking.address.toLowerCase()) {
          const map = {
            omr: contracts.omr.address,
            owner: SAFE,
            governanceSafe: SAFE,
            distributor: contracts.ethRewards.address,
            distributorRuntimeHash: contracts.ethRewards.runtimeCodeHash,
            EPOCH_DURATION: 2592000n,
            LOCK_DURATION: 2592000n,
          };
          return map[functionName];
        }
        throw new Error(`Unexpected readContract ${a}.${functionName}`);
      },
    };
    const liveApp = Fastify();
    registerGenesisAuction(liveApp, {
      manifest,
      client: mockClient,
      env: { PUBLIC_URL: 'https://www.omerta.fun' },
      auth: async (req, reply) => {
        if (req.headers.authorization !== 'Bearer ok') return reply.code(401).send({ error: 'unauthorized' });
      },
    });
    const res = await liveApp.inject({ method: 'GET', url: '/v1/genesis-auction/public' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers['cache-control'], 'no-store');
    const body = res.json();
    assert.equal(body.configured, true);
    assert.equal(body.live, true);
    assert.equal(body.status, 'live');
    assert.equal(body.phase, 'auction');
    assert.equal(body.chainId, 57073);
    assert.equal(body.auction.acceptedEthWei, (25n * 10n ** 18n).toString());
    assert.ok(Number.isFinite(Date.parse(body.endsAt)), `endsAt should be valid ISO timestamp, got ${body.endsAt}`);
    assert.equal(body.auctionUrl, 'https://www.omerta.fun/?tab=portfolio#player-genesis-card');
    assert.equal('account' in body, false, 'public summary must omit per-wallet account');
    assert.equal('nftOwned' in body, false, 'public summary must omit per-wallet nftOwned');
    assert.equal('walletRegistered' in body, false, 'public summary must omit per-wallet walletRegistered');
    assert.equal('bid' in body, false, 'public summary must omit per-wallet bid');
    await liveApp.close();
  });

  // ── 2. R3-H9-004 (VM + real Fastify): sw.js v18 bypasses dynamic non-/v1/ endpoints ──────────
  await check('R3-H9-004 (VM + live Fastify): public/sw.js v18 never caches /health, /openapi/*, /agents, /llms.txt, /card/*, /badge/*', async () => {
    const swCode = fs.readFileSync('public/sw.js', 'utf8');
    assert.match(swCode, /const CACHE = 'omerta-shell-v18';/, 'sw.js bumped to omerta-shell-v18');

    const origin = 'https://omerta.test';
    const keyOf = (req) => new URL(typeof req === 'string' ? req : req.url, origin).href;
    const stores = new Map([['omerta-shell-v17', new Map([[keyOf('/health'), new Response('stale health')]])]]);
    const listeners = new Map();
    const fetchCalls = [];
    const caches = {
      async open(name) {
        if (!stores.has(name)) stores.set(name, new Map());
        const entries = stores.get(name);
        return {
          async match(req) { return entries.get(keyOf(req))?.clone(); },
          async put(req, res) { entries.set(keyOf(req), res.clone()); },
          async addAll(urls) { for (const u of urls) entries.set(keyOf(u), new Response('precached:' + u)); },
          async keys() { return [...entries.keys()].map((url) => ({ url })); },
          async delete(req) { return entries.delete(keyOf(req)); },
        };
      },
      async keys() { return [...stores.keys()]; },
      async delete(name) { return stores.delete(name); },
    };
    const fetchImpl = async (req) => {
      const u = new URL(keyOf(req));
      fetchCalls.push(u.pathname);
      const r = await app.inject({ method: 'GET', url: u.pathname + u.search });
      const headers = new Headers();
      for (const [k, v] of Object.entries(r.headers)) {
        if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      }
      return new Response(r.rawPayload, { status: r.statusCode, headers });
    };
    vm.runInNewContext(swCode, {
      URL, Response, Headers, caches,
      fetch: fetchImpl,
      self: {
        location: { origin },
        skipWaiting: async () => {},
        clients: { claim: async () => {} },
        addEventListener: (type, fn) => listeners.set(type, fn),
      },
    });
    const dispatch = async (type, request) => {
      const waits = [];
      let response;
      listeners.get(type)({ request, respondWith: (p) => { response = p; }, waitUntil: (p) => waits.push(p) });
      const result = await response;
      await Promise.all(waits);
      return result;
    };
    await dispatch('install');
    await dispatch('activate');
    assert.equal(stores.has('omerta-shell-v17'), false, 'v18 activate evicts polluted omerta-shell-v17');

    const dynamicPaths = [
      '/health',
      '/openapi/core.json',
      '/agents',
      '/AGENTS.md',
      '/llms.txt',
      '/robots.txt',
      '/sitemap.xml',
      '/card/wire.png',
      '/badge/agent/AuditVito.svg',
      '/unknown-dynamic-endpoint',
    ];
    for (const p of dynamicPaths) {
      const before = fetchCalls.length;
      const res = await dispatch('fetch', {
        url: new URL(p, origin).href,
        mode: 'cors',
        method: 'GET',
        headers: new Headers({ accept: '*/*' }),
      });
      assert.equal(res, undefined, `${p} must pass through to network without SW caching`);
      assert.equal(fetchCalls.length, before, `${p} did not invoke SW cache fetch handler`);
    }
    const shellStore = stores.get('omerta-shell-v18');
    for (const p of dynamicPaths) {
      assert.equal(shellStore.has(keyOf(p)), false, `${p} is absent from omerta-shell-v18`);
    }
    // Explicit static shell asset (/icon-192.png) remains cache-first
    const iconBefore = fetchCalls.length;
    const iconRes = await dispatch('fetch', {
      url: new URL('/icon-192.png', origin).href,
      mode: 'cors',
      method: 'GET',
      headers: new Headers({ accept: 'image/png' }),
    });
    assert.ok(iconRes, '/icon-192.png is served from SW shell cache');
    assert.equal(fetchCalls.length, iconBefore, '/icon-192.png hits precache cache-first');
  });

  // ── 3. Shield Ledger Prep (public/index.html) ────────────────────────────────────────────────
  await check('Shield Ledger Prep: all 5 claim buttons in public/index.html gate on groundOff/toGround', async () => {
    const indexHtml = fs.readFileSync('public/index.html', 'utf8');
    assert.match(indexHtml, /data-do="POST \/v1\/bulletin\/claim"\$\{groundOff\(/, 'Bulletin claim button carries groundOff');
    assert.match(indexHtml, /data-crclaim="\$\{k\.id\}"\$\{groundOff\(/, 'Career claim button carries groundOff');
    assert.match(indexHtml, /data-colcat="\$\{esc\(c\.id\)\}" data-coltier="\$\{m\.tier\}"\$\{groundOff\(/, 'Collection milestone claim button carries groundOff');
    assert.match(indexHtml, /data-claim-chapter="\$\{esc\(ch\.id\)\}"\$\{groundOff\(/, 'Book chapter claim button carries groundOff');
    assert.match(indexHtml, /querySelectorAll\('\[data-diary-claim\]'\)\.forEach\(\(btn\) => \{[\s\S]{0,300}toGround\(\)/, 'Skill diary claim buttons check toGround()');
    assert.match(indexHtml, /const optionalChains = \[\.\.\.new Set\(\[1, Number\(cfg\.chainId\) \|\| 57073, 57073, 4663\]/, 'public/index.html WalletConnect optionalChains includes canonical Ink 57073');
  });

  // ── Start live HTTP server & launch Chromium for browser verifications ───────────────────────
  await app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  browser = await chromium.launch({ executablePath, headless: true });

  // ── 4. R3-H9-001 (Chromium live): /sale dormant signed-in + live anonymous + live unlinked ──
  await check('R3-H9-001 (Chromium live): /sale suppresses dormant 503 spam and renders live public auction metrics, close date, and CTA', async () => {
    // 4a. Signed-in user on dormant server: ZERO requests to /v1/genesis-auction*
    const guest = (await app.inject({ method: 'POST', url: '/v1/auth/guest' })).json();
    await app.inject({
      method: 'POST',
      url: '/v1/character',
      headers: { authorization: `Bearer ${guest.token}` },
      payload: { name: 'SaleDormantTester' },
    });
    const dormantCtx = await browser.newContext({ reducedMotion: 'reduce' });
    await dormantCtx.addInitScript((t) => localStorage.setItem('omerta_token', t), guest.token);
    const dormantPage = await dormantCtx.newPage();
    const dormantErrors = [];
    const dormantRequests = [];
    dormantPage.on('pageerror', (e) => dormantErrors.push(e.message));
    dormantPage.on('request', (req) => {
      if (req.url().includes('/v1/genesis-auction')) dormantRequests.push(req.url());
    });
    await dormantPage.goto(`${base}/sale`, { waitUntil: 'networkidle' });
    assert.deepEqual(dormantRequests, [], `Signed-in dormant /sale must not probe /v1/genesis-auction*, saw ${JSON.stringify(dormantRequests)}`);
    assert.equal(await dormantPage.locator('#auction-status').getAttribute('data-status'), 'pending');
    assert.equal(await dormantPage.locator('#auction-link').isHidden(), true);
    assert.deepEqual(dormantErrors, []);
    await dormantCtx.close();

    // 4b. Anonymous visitor + live configured auction -> hits /v1/genesis-auction/public (zero 401), populates #auction-ends and unhides #auction-link
    const liveCtx = await browser.newContext({ reducedMotion: 'reduce' });
    const livePage = await liveCtx.newPage();
    const liveErrors = [];
    const auctionUrlsHit = [];
    const expectedEndsAt = '2027-06-15T18:00:00.000Z';
    const expectedAuctionUrl = 'https://www.omerta.fun/?tab=portfolio#player-genesis-card';
    const clearingPriceX96 = ((1n << 96n) / 1_000_000n).toString();
    livePage.on('pageerror', (e) => liveErrors.push(e.message));
    livePage.on('request', (req) => {
      if (req.url().includes('/v1/genesis-auction')) auctionUrlsHit.push(new URL(req.url()).pathname + new URL(req.url()).search);
    });
    await livePage.route('**/v1/defi**', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        configured: true,
        network: { name: 'Ink', chainId: 57073, explorerBaseUrl: 'https://explorer.inkonchain.com' },
        status: { ready: true, phase: 'live', reason: null },
        reserve: { availableOmr: 500000, reserveRatio: 2.0 },
        feeRouting: { tradeFeeBps: 400, lpFeeBps: 30, routes: [] },
        contracts: [{ key: 'street_deed', name: 'StreetDeed', address: '0x' + '55'.repeat(20), runtimeVerified: true, ownerVerified: true }],
        deeds: { mintedIdentities: 142, opensAt: '2027-06-01T12:00:00.000Z', mintUrl: 'https://www.omerta.fun/?tab=empire#deeds' },
        market: { oracle: { omrPerEthWei: null } },
        evidence: { warnings: [] },
      }),
    }));
    await livePage.route('**/v1/desk', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ genesis: { phase: 'auction', note: 'Ink Genesis Live' } }),
    }));
    await livePage.route('**/v1/genesis-auction/public', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        configured: true,
        live: true,
        status: 'live',
        phase: 'auction',
        chainId: 57073,
        endsAt: expectedEndsAt,
        auctionUrl: expectedAuctionUrl,
        snapshot: { blockNumber: '888888', timestamp: '1813000000' },
        auction: {
          acceptedEthWei: (25n * 10n ** 18n).toString(),
          clearingPriceX96,
          floorPriceX96: clearingPriceX96,
          graduated: true,
        },
        policy: {
          saleTokenAmountWei: (60_000_000n * 10n ** 18n).toString(),
          minimumRaiseWei: (20n * 10n ** 18n).toString(),
        },
        migration: { succeeded: false, claimsOpen: false },
      }),
    }));
    await livePage.goto(`${base}/sale`, { waitUntil: 'networkidle' });
    await livePage.waitForFunction(() => document.getElementById('auction-raised')?.textContent === '25 ETH', { timeout: 8000 });
    assert.deepEqual(auctionUrlsHit, ['/v1/genesis-auction/public'], 'Anonymous live /sale calls ONLY /v1/genesis-auction/public');
    assert.equal(await livePage.locator('#auction-status').getAttribute('data-status'), 'live');
    assert.match(await livePage.locator('#auction-cleared').textContent() || '', /25,000,000 OMR/);
    const endsText = await livePage.locator('#auction-ends').textContent();
    assert.notEqual(endsText, 'To be announced', `#auction-ends must display close time, got "${endsText}"`);
    assert.match(endsText || '', /2027/, `#auction-ends formats endsAt date: ${endsText}`);
    assert.equal(await livePage.locator('#auction-link').isHidden(), false, '#auction-link must be visible when live');
    assert.equal(await livePage.locator('#auction-link').getAttribute('href'), expectedAuctionUrl);
    assert.equal(await livePage.locator('#auction-pending').isHidden(), true, '#auction-pending hides once CTA link is live');
    assert.equal(await livePage.locator('#deed-minted').textContent(), '142');
    assert.equal(await livePage.locator('#deed-link').isHidden(), false);
    assert.equal(await livePage.locator('#deed-link').getAttribute('href'), 'https://www.omerta.fun/?tab=empire#deeds');
    assert.deepEqual(liveErrors, []);
    await liveCtx.close();
  });

  // ── 5. R3-H9-002 + R3-H9-005 + R3-H9-003 (Chromium live on /defi) ───────────────────────────
  await check('R3-H9-002, R3-H9-003 & R3-H9-005 (Chromium live): /defi swap invalidation, race guards, strict tx checks, and Ink 57073 WalletConnect optionalChains', async () => {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    const routerAddr = '0x9999999999999999999999999999999999999999';
    const omrAddr = '0x8888888888888888888888888888888888888888';
    const badSpender = '0x7777777777777777777777777777777777777777';
    const walletA = '0x1111111111111111111111111111111111111111';
    const walletB = '0x2222222222222222222222222222222222222222';
    const walletC = '0x3333333333333333333333333333333333333333';
    const defiAddressesFetched = [];
    let routerVerified = true;
    let nextQuoteMode = 'walletA-needs-approve';
    let nextPrepareMode = 'valid-approve';
    let holdQuoteResolve = null;
    let holdPrepareResolve = null;

    await page.addInitScript(({ addrA }) => {
      const listeners = {};
      let currentAccounts = [addrA];
      window.__mockProvider = {
        isMetaMask: true,
        on(ev, fn) { (listeners[ev] ||= []).push(fn); },
        removeListener(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); },
        emit(ev, val) {
          if (ev === 'accountsChanged') currentAccounts = val;
          for (const fn of listeners[ev] || []) fn(val);
        },
        async request({ method }) {
          if (method === 'eth_requestAccounts' || method === 'eth_accounts') return currentAccounts;
          if (method === 'eth_chainId') return '0xdef1';
          if (method === 'wallet_switchEthereumChain') return null;
          if (method === 'eth_sendTransaction') return '0x' + 'ab'.repeat(32);
          return null;
        },
      };
      window.ethereum = window.__mockProvider;
      window.__wcInitOpts = null;
      window.__wcProvider = {
        on() {},
        async connect() {},
        async disconnect() {},
        async request({ method }) {
          if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addrA];
          if (method === 'eth_chainId') return '0xdef1';
          return null;
        },
      };
    }, { addrA: walletA });

    await page.route('**/v1/rules', async (route) => {
      const resp = await route.fetch();
      const data = await resp.json();
      data.walletConnect = { projectId: 'test-wc-project', chainId: 4663 };
      await route.fulfill({ response: resp, json: data });
    });
    await page.route('**/vendor/walletconnect.js', (route) => route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: 'export const EthereumProvider = { init: async (opts) => { window.__wcInitOpts = opts; return window.__wcProvider; } };',
    }));
    await page.route('**/v1/defi**', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('address')) defiAddressesFetched.push(url.searchParams.get('address'));
      const resp = await route.fetch();
      const data = await resp.json();
      data.configured = true;
      data.network = { ...(data.network || {}), chainId: 57073, name: 'Ink' };
      data.snapshot = { ...(data.snapshot || {}), stale: false };
      data.contracts = [
        { key: 'swap_router', name: 'OmertaSwapRouterV2', address: routerAddr, runtimeVerified: routerVerified, ownerVerified: true, paused: false },
        { key: 'omr', name: 'OmertaRestrictedOMRV2', address: omrAddr, runtimeVerified: true, ownerVerified: true, paused: false },
      ];
      data.swap = {
        available: true,
        buyAndStakeAvailable: true,
        chainId: 57073,
        chainHex: '0xdef1',
        networkName: 'Ink',
        router: routerAddr,
        omr: omrAddr,
        token: omrAddr,
        pool: { initialized: true, fee: 3000, tickSpacing: 60 },
        antiDump: { sellLimitBps: 3300 },
        reason: null,
      };
      await route.fulfill({ response: resp, json: data });
    });

    const padAddr = (a) => a.slice(2).toLowerCase().padStart(64, '0');
    const padU256 = (n) => n.toString(16).padStart(64, '0');

    await page.route('**/v1/swap/quote**', async (route) => {
      if (nextQuoteMode === 'delayed') {
        await new Promise((r) => { holdQuoteResolve = r; });
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            available: true,
            expectedOutWei: (5n * 10n ** 18n).toString(),
            minOutWei: (49n * 10n ** 17n).toString(),
            protocolFeeBps: 400, lpFeeBps: 30, priceImpactBps: 10, blockNumber: '999999',
            wallet: { needsApproval: false, sellQuota: { remainingSellableWei: (3300n * 10n ** 18n).toString(), maxSellableWei: (3300n * 10n ** 18n).toString(), limitBps: 3300 } },
          }),
        });
      }
      const needsApproval = nextQuoteMode === 'walletA-needs-approve';
      const remWei = nextQuoteMode === 'walletA-needs-approve' ? (3300n * 10n ** 18n).toString() : (100n * 10n ** 18n).toString();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          available: true,
          expectedOutWei: (1n * 10n ** 18n).toString(),
          minOutWei: (99n * 10n ** 16n).toString(),
          protocolFeeBps: 400, lpFeeBps: 30, priceImpactBps: 12, blockNumber: '123456',
          wallet: { needsApproval, sellQuota: { remainingSellableWei: remWei, maxSellableWei: remWei, limitBps: 3300 } },
        }),
      });
    });

    await page.route('**/v1/swap/prepare', async (route) => {
      const reqBody = route.request().postDataJSON();
      const futureIso = new Date(Date.now() + 300_000).toISOString();
      if (nextPrepareMode === 'delayed') {
        await new Promise((r) => { holdPrepareResolve = r; });
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({
            action: 'swap', chainId: 57073, from: reqBody.wallet, to: routerAddr,
            data: '0x1293c428' + '00'.repeat(64), value: '0x' + (5n * 10n ** 16n).toString(16),
            summary: 'Delayed buy', functionName: 'swap', snapshotBlockNumber: '123456', validUntil: futureIso,
          }),
        });
      }
      const payloads = {
        'valid-approve': {
          action: 'approve', chainId: 57073, from: reqBody.wallet, to: omrAddr,
          data: '0x095ea7b3' + padAddr(routerAddr) + padU256(100n * 10n ** 18n),
          value: '0x0', summary: 'Approve 100 OMR', functionName: 'approve', snapshotBlockNumber: '123456', validUntil: futureIso,
        },
        'bad-approve-spender': {
          action: 'approve', chainId: 57073, from: reqBody.wallet, to: omrAddr,
          data: '0x095ea7b3' + padAddr(badSpender) + padU256(100n * 10n ** 18n),
          value: '0x0', summary: 'Bad spender', functionName: 'approve', snapshotBlockNumber: '123456', validUntil: futureIso,
        },
        'bad-approve-amount': {
          action: 'approve', chainId: 57073, from: reqBody.wallet, to: omrAddr,
          data: '0x095ea7b3' + padAddr(routerAddr) + 'f'.repeat(64),
          value: '0x0', summary: 'Max uint256', functionName: 'approve', snapshotBlockNumber: '123456', validUntil: futureIso,
        },
        'malformed-value': {
          action: 'swap', chainId: 57073, from: reqBody.wallet, to: routerAddr,
          data: '0x1293c428' + '00'.repeat(64), value: 'not-hex',
          summary: 'Malformed value', functionName: 'swap', snapshotBlockNumber: '123456', validUntil: futureIso,
        },
        'wrong-buy-value': {
          action: 'swap', chainId: 57073, from: reqBody.wallet, to: routerAddr,
          data: '0x1293c428' + '00'.repeat(64), value: '0xde0b6b3a7640000', // 1 ETH instead of 0.05 ETH
          summary: 'Wrong ETH value', functionName: 'swap', snapshotBlockNumber: '123456', validUntil: futureIso,
        },
        'expired-valid-until': {
          action: 'swap', chainId: 57073, from: reqBody.wallet, to: routerAddr,
          data: '0x1293c428' + '00'.repeat(64), value: '0x' + (5n * 10n ** 16n).toString(16),
          summary: 'Expired', functionName: 'swap', snapshotBlockNumber: '123456', validUntil: '2020-01-01T00:00:00.000Z',
        },
        'valid-buy': {
          action: 'swap', chainId: 57073, from: reqBody.wallet, to: routerAddr,
          data: '0x1293c428' + '00'.repeat(64), value: '0x' + (5n * 10n ** 16n).toString(16),
          summary: 'Buy 0.05 ETH', functionName: 'swap', snapshotBlockNumber: '123456', validUntil: futureIso,
        },
      };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payloads[nextPrepareMode]) });
    });

    await page.goto(`${base}/defi`, { waitUntil: 'networkidle' });

    // R3-H9-003: Verify WalletConnect init receives canonical Ink (57073) even when /v1/rules chainId is 4663
    await page.locator('#connect-wallet').click();
    await page.locator('#wallet-options .wallet-option').filter({ hasText: 'WalletConnect' }).waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('#wallet-options .wallet-option').filter({ hasText: 'WalletConnect' }).click();
    await page.waitForFunction(() => Boolean(window.__wcInitOpts), { timeout: 8000 });
    const wcOpts = await page.evaluate(() => window.__wcInitOpts);
    assert.ok(wcOpts.optionalChains.includes(57073), `WalletConnect optionalChains must include Ink 57073, got ${JSON.stringify(wcOpts.optionalChains)}`);
    assert.ok(wcOpts.optionalChains.includes(4663), `WalletConnect optionalChains must include 4663, got ${JSON.stringify(wcOpts.optionalChains)}`);
    assert.ok(wcOpts.optionalChains.includes(1), `WalletConnect optionalChains must include 1, got ${JSON.stringify(wcOpts.optionalChains)}`);

    // Switch to injected Browser wallet (Wallet A) for swap tests
    await page.locator('#disconnect-wallet').click();
    await page.locator('#connect-wallet').click();
    await page.locator('#wallet-options .wallet-option').filter({ hasText: 'Browser wallet' }).click();
    await page.waitForFunction((a) => document.getElementById('wallet-address')?.textContent === a, walletA, { timeout: 8000 });

    // R3-H9-002 & R3-H9-005 on Sell + Approve flow
    await page.locator('#swap-side').selectOption('sell');
    await page.fill('#swap-amount', '100');
    await page.locator('#swap-quote-btn').click();
    await page.waitForFunction(() => document.getElementById('swap-approve-btn')?.hidden === false, { timeout: 5000 });
    assert.equal(await page.locator('#swap-prepare-btn').isDisabled(), true, 'Sell stays disabled while needsApproval=true');
    assert.equal(await page.locator('#swap-max-sell-btn').isHidden(), false);

    // R3-H9-005: Reject approve with wrong spender
    nextPrepareMode = 'bad-approve-spender';
    await page.locator('#swap-approve-btn').click();
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.getElementById('tx-dialog')?.open), false, 'Wrong approve spender must not open tx-dialog');

    // R3-H9-005: Reject approve with wrong amount (uint256.max)
    nextPrepareMode = 'bad-approve-amount';
    await page.locator('#swap-approve-btn').click();
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.getElementById('tx-dialog')?.open), false, 'Wrong approve amount must not open tx-dialog');

    // R3-H9-005 + R3-H9-002: Valid approve opens dialog, and submitting it clears lastSwapQuote & re-enables #swap-prepare-btn!
    nextPrepareMode = 'valid-approve';
    await page.locator('#swap-approve-btn').click();
    await page.waitForFunction(() => document.getElementById('tx-dialog')?.open === true, { timeout: 5000 });
    await page.locator('#send-transaction').click();
    await page.waitForFunction(() => document.getElementById('tx-dialog')?.open === false, { timeout: 5000 });
    assert.equal(await page.locator('#swap-approve-btn').isHidden(), true, 'Post-approve hides #swap-approve-btn');
    assert.equal(await page.locator('#swap-prepare-btn').isDisabled(), false, 'Post-approve re-enables #swap-prepare-btn');
    assert.equal(await page.locator('#swap-quote-output').textContent(), '', 'Post-approve clears stale quote text');

    // R3-H9-002: accountsChanged clears Wallet A quote/quota immediately and re-fetches /v1/defi?address=walletB
    await page.locator('#swap-quote-btn').click();
    await page.waitForFunction(() => (document.getElementById('swap-quote-output')?.textContent || '').includes('3,300 OMR'), { timeout: 5000 });
    await page.evaluate((b) => window.__mockProvider.emit('accountsChanged', [b]), walletB);
    await page.waitForFunction((b) => document.getElementById('wallet-address')?.textContent === b, walletB, { timeout: 5000 });
    assert.equal(await page.locator('#swap-quote-output').textContent(), '', 'accountsChanged clears stale quote text immediately');
    assert.equal(await page.locator('#swap-max-sell-btn').isHidden(), true, 'accountsChanged hides Wallet A max-sell quota button');
    assert.equal(await page.locator('#swap-approve-btn').isHidden(), true, 'accountsChanged hides Wallet A approve button');
    await page.waitForFunction(() => true);
    await page.waitForTimeout(100);
    assert.ok(defiAddressesFetched.includes(walletB), 'accountsChanged re-fetches /v1/defi for Wallet B');

    // R3-H9-002: Editing #swap-amount or #swap-slippage clears #swap-quote-output
    nextQuoteMode = 'walletB-ready';
    await page.locator('#swap-quote-btn').click();
    await page.waitForFunction(() => (document.getElementById('swap-quote-output')?.textContent || '').includes('100 OMR'), { timeout: 5000 });
    await page.fill('#swap-amount', '50');
    assert.equal(await page.locator('#swap-quote-output').textContent(), '', 'Editing #swap-amount clears stale quote output');

    await page.locator('#swap-quote-btn').click();
    await page.waitForFunction(() => (document.getElementById('swap-quote-output')?.textContent || '').includes('100 OMR'), { timeout: 5000 });
    await page.fill('#swap-slippage', '250');
    assert.equal(await page.locator('#swap-quote-output').textContent(), '', 'Editing #swap-slippage clears stale quote output');

    // R3-H9-005: Buy side strict checks (malformed value, wrong ETH value, expired validUntil, unverified router)
    await page.locator('#swap-side').selectOption('buy');
    await page.fill('#swap-amount', '0.05');
    for (const mode of ['malformed-value', 'wrong-buy-value', 'expired-valid-until']) {
      nextPrepareMode = mode;
      await page.locator('#swap-prepare-btn').click();
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => document.getElementById('tx-dialog')?.open), false, `Mode ${mode} must be rejected`);
    }

    // R3-H9-005: Unverified router contract in projection.contracts must be rejected
    routerVerified = false;
    await page.locator('#refresh').click();
    await page.waitForTimeout(200);
    nextPrepareMode = 'valid-buy';
    await page.locator('#swap-prepare-btn').click();
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.getElementById('tx-dialog')?.open), false, 'Unverified router must be rejected');
    routerVerified = true;
    await page.locator('#refresh').click();
    await page.waitForTimeout(200);

    // R3-H9-002: Async race guards on slow fetchSwapQuote() and slow prepareSwap() across accountsChanged
    nextQuoteMode = 'delayed';
    await page.locator('#swap-quote-btn').click();
    await page.waitForFunction(() => (document.getElementById('swap-quote-output')?.textContent || '').includes('Quoting'), { timeout: 3000 });
    await page.evaluate((c) => window.__mockProvider.emit('accountsChanged', [c]), walletC);
    await page.waitForFunction((c) => document.getElementById('wallet-address')?.textContent === c, walletC, { timeout: 5000 });
    holdQuoteResolve?.();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#swap-quote-output').textContent(), '', 'Stale slow fetchSwapQuote from Wallet B must not overwrite Wallet C');

    nextPrepareMode = 'delayed';
    await page.locator('#swap-prepare-btn').click();
    await page.waitForTimeout(100);
    await page.evaluate((a) => window.__mockProvider.emit('accountsChanged', [a]), walletA);
    await page.waitForFunction((a) => document.getElementById('wallet-address')?.textContent === a, walletA, { timeout: 5000 });
    holdPrepareResolve?.();
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.getElementById('tx-dialog')?.open), false, 'Stale slow prepareSwap from Wallet C must not open tx-dialog under Wallet A');

    assert.deepEqual(pageErrors, [], `Zero /defi page errors: ${JSON.stringify(pageErrors)}`);
    await context.close();
  });

  // ── 6. R3-H9-006 (Chromium live on /consigliere): agent 403 notice + bounded WS reconnect ───
  await check('R3-H9-006 (Chromium live): /consigliere shows human-readable agent notice and reconnects WebSocket with backoff (stopping on 4001/4008)', async () => {
    // 6a. Authenticated agent account -> human-readable notice, #signed-out stays hidden, no raw snake_case
    const bootSecret = crypto.randomBytes(32).toString('base64url');
    const agentAuth = (await app.inject({
      method: 'POST',
      url: '/v1/auth/agent',
      payload: { bootstrapSecret: bootSecret },
    })).json();
    assert.ok(agentAuth.token, 'Agent bootstrap token issued');

    const agentCtx = await browser.newContext({ reducedMotion: 'reduce' });
    await agentCtx.addInitScript((t) => localStorage.setItem('omerta_token', t), agentAuth.token);
    const agentPage = await agentCtx.newPage();
    const agentErrors = [];
    agentPage.on('pageerror', (e) => agentErrors.push(e.message));
    await agentPage.goto(`${base}/consigliere`, { waitUntil: 'networkidle' });
    await agentPage.locator('#agent-account-notice:not([hidden])').waitFor({ timeout: 8000 });
    assert.equal(await agentPage.locator('#signed-out').isHidden(), true, 'Agent account must not see misleading #signed-out prompt');
    assert.equal(await agentPage.locator('#workspace').isHidden(), true);
    const statusText = await agentPage.locator('#status').textContent();
    assert.ok(!statusText.includes('player_confirmation_required'), `Status must not expose raw snake_case code, got "${statusText}"`);
    assert.match(statusText || '', /human player accounts/i);
    assert.equal(await agentPage.locator('#retry-load').count(), 0, 'Agent 403 must not show pointless Retry button');
    assert.deepEqual(agentErrors, []);
    await agentCtx.close();

    // 6b. Human player WebSocket bounded reconnect on unexpected close (1006), stops on auth-revoked 4001/4008
    const humanAuth = (await app.inject({ method: 'POST', url: '/v1/auth/guest' })).json();
    await app.inject({
      method: 'POST',
      url: '/v1/character',
      headers: { authorization: `Bearer ${humanAuth.token}` },
      payload: { name: 'ConsigWsHuman' },
    });
    const wsCtx = await browser.newContext({ reducedMotion: 'reduce' });
    await wsCtx.addInitScript((t) => {
      localStorage.setItem('omerta_token', t);
      window.__wsSockets = [];
      const OrigSetTimeout = window.setTimeout.bind(window);
      window.__scheduledDelays = [];
      window.setTimeout = (fn, delay, ...args) => {
        if (typeof delay === 'number' && delay >= 1000 && delay <= 30000) {
          window.__scheduledDelays.push(delay);
          return OrigSetTimeout(fn, 25, ...args);
        }
        return OrigSetTimeout(fn, delay, ...args);
      };
      class MockWS {
        constructor(url, protocols) {
          this.url = url;
          this.protocols = protocols;
          this.readyState = 1;
          window.__wsSockets.push(this);
        }
        close(code = 1000) {
          this.readyState = 3;
          this.onclose?.({ code });
        }
        simulateClose(code) {
          this.readyState = 3;
          this.onclose?.({ code });
        }
      }
      window.WebSocket = MockWS;
    }, humanAuth.token);
    const wsPage = await wsCtx.newPage();
    const wsErrors = [];
    wsPage.on('pageerror', (e) => wsErrors.push(e.message));
    await wsPage.goto(`${base}/consigliere`, { waitUntil: 'networkidle' });
    await wsPage.waitForFunction(() => window.__wsSockets.length === 1, { timeout: 8000 });

    // Trigger two consecutive unexpected closes (1006) -> exponential backoff 2000ms, then 4000ms
    await wsPage.evaluate(() => window.__wsSockets[0].simulateClose(1006));
    await wsPage.waitForFunction(() => window.__wsSockets.length === 2, { timeout: 5000 });
    await wsPage.evaluate(() => window.__wsSockets[1].simulateClose(1006));
    await wsPage.waitForFunction(() => window.__wsSockets.length === 3, { timeout: 5000 });
    const delays = await wsPage.evaluate(() => window.__scheduledDelays);
    assert.deepEqual(delays.slice(0, 2), [2000, 4000], `Expected exponential backoff [2000, 4000], got ${JSON.stringify(delays)}`);

    // Now simulate auth-revoked close 4001 -> must NOT reconnect
    await wsPage.evaluate(() => window.__wsSockets[2].simulateClose(4001));
    await wsPage.waitForTimeout(150);
    assert.equal(await wsPage.evaluate(() => window.__wsSockets.length), 3, 'Auth-revoked close code 4001 must stop WS reconnects');

    // Also test 4008 on a fresh page
    const wsPage2 = await wsCtx.newPage();
    await wsPage2.goto(`${base}/consigliere`, { waitUntil: 'networkidle' });
    await wsPage2.waitForFunction(() => window.__wsSockets.length === 1, { timeout: 8000 });
    await wsPage2.evaluate(() => window.__wsSockets[0].simulateClose(4008));
    await wsPage2.waitForTimeout(150);
    assert.equal(await wsPage2.evaluate(() => window.__wsSockets.length), 1, 'Auth-revoked close code 4008 must stop WS reconnects');

    assert.deepEqual(wsErrors, []);
    await wsCtx.close();
  });

  console.log(`\n✅ audit-r3-f9: ALL ${checks.length} CHECKS PASSED`);
} finally {
  await browser?.close();
  await app.close();
}
