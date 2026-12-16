// Depth Wave 4 Worker C verification suite:
//   1. /sale (public/sale.html) live wiring to /v1/defi, /v1/desk, and /v1/genesis-auction + honest dormant fallback
//   2. /defi (public/defi.html + src/routes/defi.ts) optional ?address= public-readonly viewer, canonical explorerBaseUrl,
//      and optional staking.relock / staking.finalize gating aligned with server-published actions
//   3. src/store.ts oracle reads routed through readPrimaryOracle() (v4_twap primary + vig_buyback fallback) + treasuryHolds:'eth'
//   4. Honest eth_vault pre-launch status (src/treasury.ts), live Bank.positionView payoffDays (src/bank.ts),
//      and Commission tickerBallotBoard executionMode + statesmenLeaderboard agentStatesmen (src/commission.ts)
//   5. Dead mountNativeGarage cleanup + honest vault/tickerBallot UI disclosures in public/index.html
process.env.MOD_KEY = 'test-mod-key';
process.env.RATE_LIMIT = 'off';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { getAddress, keccak256, toBytes } from 'viem';
import { buildServer } from './server-fixture.js';
import { buildDefiSnapshot, invalidateDefiCache } from '../src/routes/defi.ts';
import { plexPackageQuote, storeBoard, revenueStatus } from '../src/store.ts';
import { recordTwapOracle } from '../src/oracle.ts';
import { vaultBoard, treasuryStatus } from '../src/treasury.ts';
import * as Bank from '../src/bank.ts';
import { tickerBallotBoard, statesmenLeaderboard } from '../src/commission.ts';
import { __setStockTokenRegistryReader, syncApprovedStockTokenCatalog } from '../src/stockcatalog.ts';
import { STORE } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.inject({ method, url, headers, payload: body });
  return { code: res.statusCode, body: res.json(), text: res.body };
};

const mkUser = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', { token, body: { name } });
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const aid = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, charId: me.id, aid };
};

function makeSaleDomHarness(html, { fetchImpl, search = '', storedToken = '' }) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const saleScript = scripts[scripts.length - 1];
  assert.ok(saleScript && saleScript.includes('OmertaSale'), 'sale.html must include OmertaSale inline script');
  // Verify clean JS syntax
  new vm.Script(saleScript, { filename: 'public/sale.html' });

  const makeEl = (id, initialText = '') => {
    const attrs = new Map();
    return {
      id,
      textContent: initialText,
      hidden: false,
      disabled: false,
      href: '',
      src: '',
      alt: '',
      dataset: {},
      style: {},
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); if (k === 'href') this.href = ''; },
      addEventListener() {},
    };
  };

  const ids = [
    'auction-status', 'auction-percent', 'auction-progress', 'auction-progress-fill',
    'auction-progress-note', 'auction-cleared', 'auction-allocation', 'auction-raised',
    'auction-ends', 'auction-fees', 'auction-price-reserve', 'auction-pending',
    'auction-link', 'auction-message', 'deed-art', 'deed-district', 'deed-status',
    'deed-minted', 'deed-progress', 'deed-progress-fill', 'deed-progress-note',
    'deed-opens', 'deed-pending', 'deed-link', 'deed-message',
  ];
  const els = Object.fromEntries(ids.map((id) => [id, makeEl(id)]));
  els['auction-pending'].disabled = true;
  els['auction-link'].hidden = true;
  els['deed-pending'].disabled = true;
  els['deed-link'].hidden = true;

  const sandbox = {
    window: {},
    document: {
      getElementById: (id) => els[id] || null,
      querySelectorAll: () => [],
    },
    location: { search },
    localStorage: { getItem: (k) => (k === 'omerta_token' ? storedToken : null) },
    fetch: fetchImpl,
    URL,
    URLSearchParams,
    Intl,
    AbortController,
    setTimeout,
    clearTimeout,
    BigInt,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Math,
    Date,
    Promise,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(saleScript, sandbox);
  return { els, api: sandbox.window.OmertaSale };
}

try {
  // ── 1. Task 1: /sale live wiring & dormant/offline resilience ──────────────────────────────────
  {
    const saleRes = await app.inject({ method: 'GET', url: '/sale' });
    assert.equal(saleRes.statusCode, 200);
    const saleHtml = saleRes.body;

    // 1a. Live dormant /v1/defi + /v1/desk from the running app (no unauthed /v1/genesis-auction call!)
    const seenUrls = [];
    const dormantHarness = makeSaleDomHarness(saleHtml, {
      fetchImpl: async (url) => {
        seenUrls.push(url);
        const r = await app.inject({ method: 'GET', url });
        return { ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, json: async () => r.json() };
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(seenUrls.includes('/v1/defi'), '/sale fetches live /v1/defi');
    assert.ok(seenUrls.includes('/v1/desk'), '/sale fetches live /v1/desk');
    assert.ok(!seenUrls.some((u) => u.startsWith('/v1/genesis-auction')), 'anonymous dormant /sale does not spam 401 /v1/genesis-auction');
    assert.equal(dormantHarness.els['auction-status'].dataset.status, 'pending');
    assert.match(dormantHarness.els['auction-fees'].textContent, /4\.00% ETH-only.*0\.30% LP.*33%\/24h/);
    assert.equal(dormantHarness.els['deed-status'].dataset.status, 'pending');
    assert.equal(dormantHarness.els['deed-pending'].hidden, false);
    assert.equal(dormantHarness.els['deed-link'].hidden, true);
    assert.equal(typeof dormantHarness.api.updateAuction, 'function', 'window.OmertaSale.updateAuction preserved');
    assert.equal(typeof dormantHarness.api.updateDeeds, 'function', 'window.OmertaSale.updateDeeds preserved');
    assert.equal(Object.isFrozen(dormantHarness.api), true);

    // 1b. Live active genesis auction + verified /v1/defi snapshot
    const liveUrls = [];
    const acct = getAddress('0x' + '42'.repeat(20));
    // price = 10 ETH / 40M OMR => 4,000,000 OMR/ETH; at 20 ETH raised => 40M cleared capped (or 5 ETH at 1M OMR/ETH => 5M OMR)
    const clearingPriceX96 = ((1n << 96n) / 1_000_000n).toString();
    const liveHarness = makeSaleDomHarness(saleHtml, {
      search: `?account=${acct}`,
      storedToken: 'test-token',
      fetchImpl: async (url) => {
        liveUrls.push(url);
        if (url === '/v1/defi') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              configured: true,
              network: { name: 'Robinhood Chain', chainId: 4663, explorerBaseUrl: 'https://robinhoodchain.blockscout.com' },
              status: { ready: true, phase: 'live', reason: null },
              reserve: { availableOmr: 125000, reserveRatio: 1.5, onchainClaimBalanceWei: null },
              feeRouting: { tradeFeeBps: 400, lpFeeBps: 30, routes: [] },
              contracts: [{ key: 'street_deed', name: 'StreetDeed', address: acct, runtimeVerified: true, ownerVerified: true }],
              market: { oracle: { omrPerEthWei: null } },
              evidence: { warnings: [] },
            }),
          };
        }
        if (url === '/v1/desk') {
          return { ok: true, status: 200, json: async () => ({ genesis: { phase: 'auction', note: 'Live auction' } }) };
        }
        if (url.startsWith('/v1/genesis-auction')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              phase: 'auction',
              snapshot: { blockNumber: '777777' },
              auction: {
                acceptedEthWei: (12n * 10n ** 18n).toString(),
                clearingPriceX96,
                floorPriceX96: clearingPriceX96,
                graduated: true,
              },
              policy: {
                saleTokenAmountWei: (40_000_000n * 10n ** 18n).toString(),
                minimumRaiseWei: (10n * 10n ** 18n).toString(),
              },
              migration: { succeeded: false, claimsOpen: false },
            }),
          };
        }
        return { ok: false, status: 404, json: async () => null };
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(liveUrls.some((u) => u.startsWith('/v1/genesis-auction?account=')), 'active/authed /sale probes /v1/genesis-auction');
    assert.equal(liveHarness.els['auction-status'].dataset.status, 'live');
    assert.equal(liveHarness.els['auction-allocation'].textContent, '40,000,000 OMR');
    assert.equal(liveHarness.els['auction-raised'].textContent, '12 ETH');
    assert.match(liveHarness.els['auction-cleared'].textContent, /12,000,000 OMR/);
    assert.match(liveHarness.els['auction-fees'].textContent, /Robinhood Chain \(4663\).*4\.00% ETH-only/);
    assert.match(liveHarness.els['auction-price-reserve'].textContent, /OMR \/ ETH.*Reserve 125,000 OMR/);
    assert.equal(liveHarness.els['deed-status'].dataset.status, 'live');

    // 1c. Offline resilience
    const offlineHarness = makeSaleDomHarness(saleHtml, {
      fetchImpl: async () => { throw new Error('network down'); },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(offlineHarness.els['auction-status'].dataset.status, 'pending');
    assert.equal(offlineHarness.els['deed-status'].dataset.status, 'pending');
    console.log('PASS Task 1: /sale live wiring (/v1/defi + /v1/desk + /v1/genesis-auction) and dormant/offline fallbacks');
  }

  // ── 2. Task 2: /v1/defi ?address= viewer, explorerBaseUrl, and public/defi.html action gating ──
  {
    const user = await mkUser('Defi Viewer');
    const walletLower = '0x' + 'ab'.repeat(20);
    const walletChecksum = getAddress(walletLower);
    await pool.query('UPDATE account_persistent SET wallet_address=$1, omr=98765 WHERE account_id=$2', [walletChecksum, user.aid]);

    // Anonymous dormant without address omits viewer
    const bare = await call('GET', '/v1/defi');
    assert.equal(bare.code, 200);
    assert.equal(bare.body.configured, false);
    assert.equal(bare.body.network.explorerBaseUrl, null);
    assert.equal('viewer' in bare.body, false, 'omits viewer when no address query supplied');

    // Valid ?address= returns checksummed public-readonly viewer with ZERO DB account leakage
    const withAddr = await call('GET', `/v1/defi?address=${walletLower}`);
    assert.equal(withAddr.code, 200);
    assert.equal(withAddr.body.configured, false);
    assert.deepEqual(withAddr.body.viewer, { address: walletChecksum, scope: 'public-readonly' });
    assert.equal(JSON.stringify(withAddr.body).includes('98765'), false, 'public /v1/defi must never leak DB OMR balances');
    assert.equal(withAddr.body.account, undefined, 'dormant /v1/defi never synthesizes private account state');

    // Invalid ?address= degrades cleanly without error
    const badAddr = await call('GET', '/v1/defi?address=not-an-address');
    assert.equal(badAddr.code, 200);
    assert.equal('viewer' in badAddr.body, false);

    // Canonical explorerBaseUrl & network name resolution across chains
    const stubStaking = {
      rewardCurrency: 'ETH',
      totalStakedWei: null,
      totalEthFundedWei: null,
      totalEthClaimedWei: null,
      active: null,
      paused: null,
      healthReady: null,
      healthValidUntil: null,
      healthExpiresInSeconds: null,
    };
    const contractStub = [{ key: 'omr', name: 'OmertaRestrictedOMRV2', address: walletChecksum, runtimeVerified: null, ownerVerified: null, paused: null }];
    for (const [chainId, expectedName, expectedUrl] of [
      [1, 'Ethereum', 'https://etherscan.io'],
      [8453, 'Base', 'https://basescan.org'],
      [84532, 'Base Sepolia', 'https://sepolia.basescan.org'],
      [4663, 'Robinhood Chain', 'https://robinhoodchain.blockscout.com'],
      [31337, 'Chain 31337', null],
    ]) {
      invalidateDefiCache();
      const snap = await buildDefiSnapshot(pool, {
        bypassCache: true,
        readLiveRpc: async () => ({
          blockNumber: 123,
          chainId,
          contracts: contractStub,
          marketHealth: null,
          staking: stubStaking,
          warnings: [],
        }),
      });
      assert.equal(snap.network.name, expectedName);
      assert.equal(snap.network.chainId, chainId);
      assert.equal(snap.network.explorerBaseUrl, expectedUrl);
    }

    // public/defi.html marks relock/finalize optional and filters them unless server advertises them
    const defiHtml = fs.readFileSync('public/defi.html', 'utf8');
    assert.match(defiHtml, /id: 'staking\.relock', optional: true/);
    assert.match(defiHtml, /id: 'staking\.finalize', optional: true/);
    assert.match(defiHtml, /ACTIONS\.filter\(\(spec\) => !spec\.optional \|\| Boolean\(actionDescriptor\(spec\.id\)\)\)/);
    console.log('PASS Task 2: /v1/defi ?address= public-readonly viewer, canonical explorerBaseUrl, and /defi optional action gating');
  }

  // ── 3. Task 3: src/store.ts routed through readPrimaryOracle() + treasuryHolds:'eth' ───────────
  {
    const shopper = await mkUser('Oracle Shopper');
    await pool.query('DELETE FROM market_oracle_state');
    await pool.query('DELETE FROM vig_buyback');

    const pkg = STORE.PACKAGES.find((p) => p.sku === 'revive_3');
    assert.ok(pkg, 'revive_3 SKU exists');
    const floor = Math.round(pkg.priceEth * STORE.PLEX_FLOOR_OMR_PER_ETH * 1e6) / 1e6;

    // 3a. Empty oracles -> floor
    const qEmpty = await plexPackageQuote(pool, 'revive_3');
    assert.equal(qEmpty.oracle, null);
    assert.equal(qEmpty.price, floor);

    // 3b. vig_buyback fallback when market_oracle_state is absent
    await pool.query(
      `INSERT INTO vig_buyback (id, eth_spent, omr_bought, price_omr_per_eth, to_reserve, to_prize, real, created_at)
       VALUES ('w4c-vig-1', 1, 300000, 300000, 0, 0, true, now())`,
    );
    const qVig = await plexPackageQuote(pool, 'revive_3');
    assert.equal(qVig.oracle, 300000);
    assert.equal(qVig.source, 'vig_buyback');
    const sbVig = await storeBoard(pool, shopper.aid);
    assert.equal(sbVig.packages.find((p) => p.sku === 'revive_3').plexOmr, qVig.price);

    // 3c. Primary v4_twap oracle takes precedence over vig_buyback
    await recordTwapOracle(pool, { omrPerEth: 500000, twap24h: 490000, twap7d: 510000, source: 'v4_twap', blockNumber: 9001 });
    const qTwap = await plexPackageQuote(pool, 'revive_3');
    assert.equal(qTwap.oracle, 500000);
    assert.equal(qTwap.source, 'v4_twap');
    assert.ok(qTwap.price > qVig.price, 'higher v4_twap oracle raises Store PLEX quote');
    const sbTwap = await storeBoard(pool, shopper.aid);
    assert.equal(sbTwap.packages.find((p) => p.sku === 'revive_3').plexOmr, qTwap.price, 'storeBoard aligns with readPrimaryOracle');

    // 3d. Preserve treasuryHolds === 'eth'
    const rev = await revenueStatus(pool);
    assert.equal(rev.treasuryHolds, 'eth', 'revenueStatus preserves treasuryHolds === eth');
    console.log('PASS Task 3: src/store.ts uses readPrimaryOracle() with vig_buyback fallback and preserves treasuryHolds === eth');
  }

  // ── 4. Task 4: eth_vault honesty, Bank.positionView payoffDays, Commission clarity ─────────────
  {
    // 4a. src/treasury.ts eth_vault status
    const u = await mkUser('Vault Watcher');
    const vb = await vaultBoard(pool, u.aid);
    assert.equal(vb.ethClaimRailStatus, 'dormant_prelaunch');
    assert.equal(vb.onchainPayoutLive, false);
    assert.match(vb.warning, /burns game \$OMR/i);
    assert.match(vb.warning, /does not send on-chain ETH/i);

    const vaultHttp = await call('GET', '/v1/vault', { token: u.token });
    assert.equal(vaultHttp.code, 200);
    assert.equal(vaultHttp.body.ethClaimRailStatus, 'dormant_prelaunch');
    assert.equal(vaultHttp.body.onchainPayoutLive, false);
    assert.ok(vaultHttp.body.warning.length > 20);

    const ts = await treasuryStatus(pool);
    assert.equal(ts.ethClaimRailStatus, 'dormant_prelaunch');
    assert.equal(ts.onchainPayoutLive, false);

    // 4b. src/bank.ts live payoffDays calculation & §3 safety
    const wallet = getAddress('0x' + '55'.repeat(20));
    const E = 10n ** 18n;
    // Without annualYieldBps -> null (preserves test/bank.js:344!)
    const noRate = Bank.positionView({ wallet, collateral: 1000n * E, debt: 500n * E, maxDebt: 500n * E, ltvBps: 5000 });
    assert.strictEqual(noRate.payoffDays, null);
    // With debt === 0 -> null
    const zeroDebt = Bank.positionView({ wallet, collateral: 1000n * E, debt: 0n, maxDebt: 500n * E, ltvBps: 5000, annualYieldBps: 800 });
    assert.strictEqual(zeroDebt.payoffDays, null);
    // 50% LTV (500/1000) @ 800 bps (8%) pre-fee => 6.25 yrs = ceil(2281.25) = 2282 days
    const preFee = Bank.positionView({ wallet, collateral: 1000n * E, debt: 500n * E, maxDebt: 500n * E, ltvBps: 5000, annualYieldBps: 800 });
    assert.equal(preFee.payoffDays, 2282);
    // With 2000 bps (20%) harvest fee => 640 bps net => 7.8125 yrs = ceil(2851.5625) = 2852 days
    const postFee = Bank.positionView({ wallet, collateral: 1000n * E, debt: 500n * E, maxDebt: 500n * E, ltvBps: 5000, annualYieldBps: 800, harvestFeeBps: 2000 });
    assert.equal(postFee.payoffDays, 2852);
    // Zero banned words in returned JSON
    const serialized = JSON.stringify(postFee);
    for (const banned of ['APY', 'apy', 'guaranteed', 'per year', 'per day', 'earn', 'yield']) {
      assert.ok(!serialized.includes(banned), `positionView must not include "${banned}"`);
    }

    // 4c. src/commission.ts tickerBallotBoard executionMode + statesmenLeaderboard agentStatesmen
    const tbBefore = await tickerBallotBoard(pool);
    assert.equal(tbBefore.buying, false);
    assert.equal(tbBefore.executionMode, 'awaiting_stock_registry');
    assert.match(tbBefore.executionNote, /buying=false/);

    __setStockTokenRegistryReader(async () => ([{
      assetKey: keccak256(toBytes('NVDA')),
      robinhoodAssetIdHash: keccak256(toBytes('rh-nvda')),
      ticker: 'NVDA',
      name: 'NVIDIA Stock Token',
      tokenAddress: getAddress('0x' + '66'.repeat(20)),
      active: true,
    }]));
    try {
      await syncApprovedStockTokenCatalog(pool);
      const tbAfter = await tickerBallotBoard(pool);
      assert.equal(tbAfter.buying, false);
      assert.equal(tbAfter.executionMode, 'manual_keeper_execution');
      assert.match(tbAfter.executionNote, /Phase-B keeper/);
    } finally {
      __setStockTokenRegistryReader(null);
    }

    const humanPol = await mkUser('Human Statesman');
    const agentPol = await mkUser('Agent Statesman');
    await pool.query('UPDATE account_persistent SET statecraft=50 WHERE account_id=$1', [humanPol.aid]);
    await pool.query('UPDATE account_persistent SET statecraft=120, agent_flag=true WHERE account_id=$1', [agentPol.aid]);
    const lb = await statesmenLeaderboard(pool);
    assert.ok(lb.statesmen.some((s) => s.name === 'Human Statesman'), 'human statesman appears in statesmen');
    assert.ok(!lb.statesmen.some((s) => s.name === 'Agent Statesman'), 'agent statesman stays out of human statesmen list');
    assert.ok(Array.isArray(lb.agentStatesmen) && lb.agentStatesmen.some((s) => s.name === 'Agent Statesman' && s.statecraft === 120),
      'agentStatesmen breakdown exposes agent political operators');
    const lbHttp = await call('GET', '/v1/leaderboard/statesmen', { token: humanPol.token });
    assert.equal(lbHttp.code, 200);
    assert.ok(Array.isArray(lbHttp.body.agentStatesmen));
    console.log('PASS Task 4: eth_vault pre-launch status, live Bank payoffDays, Commission executionMode & agentStatesmen');
  }

  // ── 5. Task 5: public/index.html dead mountNativeGarage removed + honest disclosures ───────────
  {
    const indexHtml = fs.readFileSync('public/index.html', 'utf8');
    assert.ok(!indexHtml.includes('mountNativeGarage'), 'dead mountNativeGarage function removed from public/index.html');
    assert.ok(!indexHtml.includes('/nativegarage.js'), 'dead /nativegarage.js dynamic import removed from public/index.html');
    assert.ok(indexHtml.includes('PRE-LAUNCH · ON-CHAIN ETH PAYOUT DORMANT'), 'honest eth_vault pre-launch notice present in public/index.html');
    assert.ok(indexHtml.includes('tkb.executionNote'), 'tickerBallot executionNote surfaced in public/index.html');
    console.log('PASS Task 5: dead mountNativeGarage cleaned up and honest vault/tickerBallot notices verified');
  }

  console.log('✅ depth-wave-4-worker-c: ALL CHECKS PASSED');
} finally {
  await app.close();
}
