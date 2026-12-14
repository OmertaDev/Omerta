import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

process.env.DATABASE_URL = '';
process.env.RATE_LIMIT = 'off';
process.env.JWT_SECRET = 'wave36-test-secret';
process.env.MARKET_SEED = 'omerta-server-seed';
process.env.SEASON_MOD = 'dead_quiet';

const { buildServer } = await import('./server-fixture.js');
const { BUSINESSES, CONSTANTS, EXCHANGE, priceBlock } = await import('../src/rules.ts');
const { BUSINESS_UPKEEP_DISCOUNT_FLOOR, BUSINESS_HOUSE_TAX_BPS, upkeepOwed } = await import('../src/business.ts');
const { GOODS_MARKET, goodsLiquidityBoard } = await import('../src/goodsmarket.ts');
const { poolOmrOf, windowCashForUnits, windowRateOf } = await import('../src/exchange.ts');
const { recordTwapOracle, readPrimaryOracle } = await import('../src/oracle.ts');
const Desk = await import('../src/desk.ts');
const Vig = await import('../src/vig.ts');
const { buildDefiSnapshot, loadMarketV2Params } = await import('../src/routes/defi.ts');
const { evaluateHealthLease, ETH_REWARDS_HEALTH_WARN_SECONDS, ETH_REWARDS_HEALTH_CRIT_SECONDS } = await import('../src/ethrewardsworker.ts');
const { createMarketV2KeeperWorker, marketV2WorkerConfig } = await import('../src/marketv2worker.ts');

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, token, body) => {
  const res = await app.inject({
    method, url, payload: body,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { code: res.statusCode, body: res.json() };
};

try {
  // ── #33 Business Empire Rebalance + Upkeep Scaling + street_tax Routing ──
  const totalT3Cost = BUSINESSES.reduce((acc, b) => acc + b.tiers.reduce((s, t) => s + t.cost, 0), 0);
  const totalT3Daily = BUSINESSES.reduce((acc, b) => acc + b.tiers[b.tiers.length - 1].incomePerHr * 24, 0);
  const cumPaybackDays = totalT3Cost / totalT3Daily;
  assert(cumPaybackDays >= 8 && cumPaybackDays <= 14,
    `rebalanced 6-front T3 payback must be 8–14d (got ${cumPaybackDays.toFixed(2)}d, daily=$${totalT3Daily})`);
  assert.equal(BUSINESS_UPKEEP_DISCOUNT_FLOOR, 0.70, 'upkeep discount floor locked at 0.70x');
  assert.equal(BUSINESS_HOUSE_TAX_BPS, 2500, '25% of business spend routes to street_tax');

  const unstockedRow = { kind: 'laundromat', tier: 1, upkeep_at: new Date(Date.now() - 4 * 3600 * 1000), launder_at: null };
  const stockedRow = { ...unstockedRow, launder_at: new Date(Date.now() + 6 * 3600 * 1000) };
  const basePad = upkeepOwed(unstockedRow, 1, Date.now(), 20, 1);
  const stockedPad = upkeepOwed(stockedRow, 1, Date.now(), 20, 1);
  const ledgerPad = upkeepOwed(unstockedRow, 1, Date.now(), 20, 1.25);
  assert(stockedPad > basePad, 'stocked front owes proportionally higher upkeep');
  assert(ledgerPad > basePad, 'path-boosted front owes proportionally higher upkeep');

  const { body: { token: t33 } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', t33, { name: 'Mogul Tax' });
  const me33 = (await call('GET', '/v1/me', t33)).body.character;
  await pool.query('UPDATE characters SET cash=2000000, respect=50000 WHERE id=$1', [me33.id]);
  const taxBefore = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
  const boughtBiz = await call('POST', '/v1/business/laundromat/buy', t33, {});
  assert.equal(boughtBiz.code, 200, JSON.stringify(boughtBiz.body));
  const taxAfterBuy = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
  assert.equal(taxAfterBuy - taxBefore, Math.floor(250000 * 0.25), 'buyBusiness routes 25% to street_tax');
  const upgBiz = await call('POST', `/v1/business/${boughtBiz.body.id}/upgrade`, t33, {});
  assert.equal(upgBiz.code, 200, JSON.stringify(upgBiz.body));
  const taxAfterUpg = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
  assert.equal(taxAfterUpg - taxAfterBuy, Math.floor(600000 * 0.25), 'upgradeBusiness routes 25% to street_tax');

  // ── #34 Trade-Goods Live Depth Slippage + Agent Reserve / Regen Signals ──
  const { body: { token: t34 } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', t34, { name: 'Slippage Runner' });
  const me34 = (await call('GET', '/v1/me', t34)).body.character;
  await pool.query("UPDATE characters SET cash=5000000, respect=50000, loc='docks' WHERE id=$1", [me34.id]);
  for (const asset of ['beater', 'muscle71', 'hearse', 'tourista', 'super', 'tanker']) {
    await pool.query('INSERT INTO character_assets (character_id, asset_id) VALUES ($1,$2)', [me34.id, asset]);
  }
  const board0 = await goodsLiquidityBoard(pool, priceBlock());
  assert.equal(board0.humanReserveUnits, GOODS_MARKET.HUMAN_RESERVE_UNITS);
  assert.equal(board0.slippageBpsPer100, 500);
  assert.equal(board0.agentDistricts.docks.gin.agentBuyRemaining, GOODS_MARKET.STOCK_PER_BLOCK - GOODS_MARKET.HUMAN_RESERVE_UNITS);

  const b1 = await call('POST', '/v1/goods/buy', t34, { goodId: 'gin', qty: 100 });
  assert.equal(b1.code, 200, JSON.stringify(b1.body));
  const b2 = await call('POST', '/v1/goods/buy', t34, { goodId: 'gin', qty: 100 });
  assert.equal(b2.code, 200, JSON.stringify(b2.body));
  assert(b2.body.unit > b1.body.unit, `second 100u lot must pay depth slippage (b1=${b1.body.unit}, b2=${b2.body.unit})`);
  assert(b2.body.depthImpactBps > b1.body.depthImpactBps, 'depthImpactBps increases as shop stock depletes');
  assert(b2.body.liquidity.nextUnitRegenSeconds >= 1 && b2.body.liquidity.nextUnitRegenSeconds <= 60,
    'nextUnitRegenSeconds reports ~60s intra-block regen clock');
  const overBuy = await call('POST', '/v1/goods/buy', t34, { goodId: 'gin', qty: 200 });
  assert.equal(overBuy.code, 400);
  assert.equal(overBuy.body.error, 'goods_stock');
  assert(overBuy.body.nextUnitRegenSeconds >= 1 && overBuy.body.nextUnitRegenSeconds <= 60,
    'goods_stock refusal includes nextUnitRegenSeconds');

  // ── #35 Exchange Redemption poolOmrOf Exact Inversion + Blended Receipt Rate ──
  const bal = 3_500_000;
  const exactOmr = poolOmrOf(bal);
  assert(exactOmr > 4000, `3.5M till backs >4,000 OMR under tiered integration (got ${exactOmr}, old bug was 2333)`);
  assert(windowCashForUnits(bal, BigInt(exactOmr) * 1000000n) <= bal, 'exactOmr fits inside till balance');
  assert(windowCashForUnits(bal, BigInt(exactOmr + 1) * 1000000n) > bal, 'exactOmr + 1 exceeds till balance');
  await pool.query('UPDATE exchange_pool SET balance=$1, lifetime_funded=$1 WHERE id=1', [bal]);
  const { body: { token: t35 } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', t35, { name: 'Window Auditor' });
  const acct35 = (await pool.query('SELECT account_id FROM characters WHERE name=$1', ['Window Auditor'])).rows[0].account_id;
  await pool.query('UPDATE account_persistent SET omr=1000 WHERE account_id=$1', [acct35]);
  const wBoard = (await call('GET', '/v1/window', t35)).body;
  assert.equal(wBoard.poolOmr, exactOmr, 'exchangeBoard reports exact tier-inverted poolOmr');
  assert(Array.isArray(wBoard.quotePreview) && wBoard.quotePreview.length >= 3, 'exchangeBoard includes quotePreview');
  const red = await call('POST', '/v1/window/redeem', t35, { amount: 200 });
  assert.equal(red.code, 200, JSON.stringify(red.body));
  assert(red.body.marginalRateBefore > red.body.marginalRateAfter, 'large redemption moves down marginal rate tiers');
  assert(red.body.effectiveRate < red.body.marginalRateBefore, 'effectiveRate reflects blended tier payout');
  assert.equal(red.body.rate, red.body.effectiveRate, 'receipt rate matches blended effectiveRate');
  assert(Math.abs(red.body.spent * red.body.effectiveRate - red.body.cash) <= 2, 'spent * effectiveRate matches cash payout');

  // ── #36 Primary TWAP Oracle (market_oracle_state) + Volume-Weighted deskSurge ──
  await pool.query('DELETE FROM vig_buyback');
  await pool.query('DELETE FROM market_oracle_state');
  const emptyAnchor = await Desk.bandAnchor(pool);
  assert.equal(emptyAnchor.stale, true, 'fail-closed with no oracle');
  await recordTwapOracle(pool, { omrPerEth: 1000, twap24h: 800, twap7d: 1200, source: 'v4_twap', blockNumber: 12345 });
  const primaryReading = await readPrimaryOracle(pool, { maxAgeMs: 3600 * 1000 });
  assert.equal(primaryReading.stale, false);
  assert.equal(primaryReading.source, 'v4_twap');
  const twapAnchor = await Desk.bandAnchor(pool);
  assert.equal(twapAnchor.stale, false, 'Desk stays open on fresh TWAP even with 0 vig_buyback prints');
  assert.equal(twapAnchor.omrPerEth, 1000);
  const twapSurge = await Desk.deskSurge(pool);
  assert.equal(twapSurge.premiumBps, 15000, 'TWAP 7d/24h delta computes 1.5x surge');
  assert.equal(twapSurge.surge, 1.5);
  const plex = await Vig.plexQuote(pool, 'respawn');
  assert.equal(plex.oracle, 1000, 'plexQuote reads primary TWAP oracle');

  // Volume-weighted vig_buyback fallback neutralizes 0.001 ETH dust manipulation
  await pool.query('DELETE FROM market_oracle_state');
  const nowMs = Date.now();
  for (let i = 4; i >= 1; i--) {
    await pool.query(
      'INSERT INTO vig_buyback (id, eth_spent, omr_bought, price_omr_per_eth, to_reserve, to_prize, real, created_at) VALUES ($1,$2,$3,$4,0,0,true,$5)',
      [`vw-${i}`, 10, 10000, 1000, new Date(nowMs - i * 86400000)],
    );
  }
  // One real 10 ETH print at 1000 AND one 0.001 ETH dust print at 100 (10x spike attempt) within latest hour
  await pool.query(
    'INSERT INTO vig_buyback (id, eth_spent, omr_bought, price_omr_per_eth, to_reserve, to_prize, real, created_at) VALUES ($1,$2,$3,$4,0,0,true,$5)',
    ['vw-real', 10, 10000, 1000, new Date(nowMs - 60000)],
  );
  await pool.query(
    'INSERT INTO vig_buyback (id, eth_spent, omr_bought, price_omr_per_eth, to_reserve, to_prize, real, created_at) VALUES ($1,$2,$3,$4,0,0,true,$5)',
    ['vw-dust', 0.001, 0.1, 100, new Date(nowMs)],
  );
  const dustSurge = await Desk.deskSurge(pool, nowMs);
  assert.equal(dustSurge.surge, 1, `0.001 ETH dust print cannot trigger surge (got ${dustSurge.surge}, bps=${dustSurge.premiumBps})`);

  // ── #37 Canonical Market V2 Stack, Unified 400 bps Config, Live /v1/defi & /defi UI ──
  const params = loadMarketV2Params();
  assert.equal(params.canonicalStack, 'market-v2');
  assert.equal(params.tradeFeeBps, 400);
  const splitSum = params.splits.developerBps + params.splits.rwaBps + params.splits.communityBps + params.splits.polBps + params.splits.stakingEthRewardsBps;
  assert.equal(splitSum, 400, 'canonical splits sum to exactly 400 bps');
  assert(fs.existsSync('docs/ADR-MARKET-V2-CANONICAL.md'), 'formal Market V2 ADR exists');
  const designMd = fs.readFileSync('omerta-contracts/docs/market/DESIGN.md', 'utf8');
  assert(designMd.includes('400 bps') && !designMd.includes('500 bps on buys and sells'), 'DESIGN.md unified to 400 bps');
  const launchMd = fs.readFileSync('LAUNCH-READINESS.md', 'utf8');
  assert(launchMd.includes('OmertaSwapRouterV2') && !launchMd.includes('Uniswap Labs routing approval for `OmertaHook`'), 'LAUNCH-READINESS Gate 4 aligned to self-routed V2');

  const liveSnap = await buildDefiSnapshot(pool, {
    readLiveRpc: async () => ({
      blockNumber: 987654,
      chainId: 4663,
      contracts: [{ key: 'staking', name: 'OmertaEthStakingV2', address: '0x1111111111111111111111111111111111111111', runtimeVerified: null, ownerVerified: null, paused: false }],
      marketHealth: true,
      staking: {
        rewardCurrency: 'ETH',
        totalStakedWei: '100000000000000000000',
        totalEthFundedWei: '5000000000000000000',
        totalEthClaimedWei: '1000000000000000000',
        active: true,
        paused: false,
        healthReady: true,
        healthValidUntil: new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
        healthExpiresInSeconds: 72 * 3600,
      },
      warnings: [],
    }),
  });
  assert.equal(liveSnap.configured, true);
  assert.equal(liveSnap.canonicalStack, 'market-v2');
  assert.equal(liveSnap.snapshot.blockNumber, 987654);
  assert.equal(liveSnap.market.health, true);
  assert.equal(liveSnap.staking.rewardCurrency, 'ETH');
  assert.equal(liveSnap.feeRouting.tradeFeeBps, 400);

  const defiHtml = fs.readFileSync('public/defi.html', 'utf8');
  assert(defiHtml.includes('0x0ad58d2f') && defiHtml.includes('0x6c68279f') && defiHtml.includes('0xb2fb30cb') && defiHtml.includes('0x4f6ec99b'),
    'public/defi.html uses Market V2 OmertaEthStakingV2 ABI selectors');
  assert(!defiHtml.includes('0x2e17de78') && !defiHtml.includes('0x372500ab'),
    'public/defi.html removed legacy V1 staking ABI selectors');
  assert(defiHtml.includes('function formatEth(') && defiHtml.includes("'ETH Rewards'"),
    'public/defi.html formats native staking rewards in ETH');

  // ── #38 EIP-170 Bytecode Size Gate (<= 22,500 B across all Market V2 contracts) ──
  assert(fs.existsSync('tools/check-contract-sizes.mjs'), 'check-contract-sizes.mjs gate exists');
  assert(fs.readFileSync('.github/workflows/forge.yml', 'utf8').includes('check-contract-sizes.mjs'), 'forge.yml enforces check-contract-sizes.mjs');
  if (fs.existsSync('omerta-contracts/out/OmertaPoolManagerV2.sol/OmertaPoolManagerV2.json')) {
    const sizeOut = execFileSync(process.execPath, ['tools/check-contract-sizes.mjs'], { encoding: 'utf8' });
    assert.match(sizeOut, /PASSED: all 21 Market V2 production contracts <= 22500 B/);
  }

  // ── #39 EIP-7702 & OMR -> ETH Sell Exit Contracts ──
  const omrSol = fs.readFileSync('omerta-contracts/src/market-v2/OmertaRestrictedOMRV2.sol', 'utf8');
  const routerSol = fs.readFileSync('omerta-contracts/src/market-v2/OmertaSwapRouterV2.sol', 'utf8');
  assert(omrSol.includes('0xef0100') && omrSol.includes('_isEip7702Delegation'), 'OmertaRestrictedOMRV2 recognizes EIP-7702 delegation');
  assert(routerSol.includes('if (params.zeroForOne)'), 'OmertaSwapRouterV2 exempts OMR -> ETH sells from isRecipient gate');

  // ── #40 Deploy Scripts, Market V2 Core Keeper Worker & Health Lease Watchdog ──
  for (const ps1 of ['Deploy-MainnetCore.ps1', 'Deploy-MainnetSafe.ps1', 'Deploy-TestnetBank.ps1', 'Deploy-TestnetCore.ps1', 'Deploy-TestnetTwap.ps1', 'Update-TestnetTwap.ps1']) {
    const src = fs.readFileSync(`omerta-contracts/script/${ps1}`, 'utf8');
    assert(!src.includes('solc-0.8.26.exe'), `${ps1} must not hardcode obsolete solc-0.8.26.exe`);
  }
  assert(fs.existsSync('omerta-contracts/script/DeployMarketV2.s.sol'), 'DeployMarketV2.s.sol exists');

  const nowSec = 2_000_000_000;
  assert.equal(evaluateHealthLease(nowSec + ETH_REWARDS_HEALTH_WARN_SECONDS + 3600, nowSec).status, 'ok');
  assert.equal(evaluateHealthLease(nowSec + ETH_REWARDS_HEALTH_WARN_SECONDS - 60, nowSec).status, 'warn_48h');
  assert.equal(evaluateHealthLease(nowSec + ETH_REWARDS_HEALTH_CRIT_SECONDS - 60, nowSec).status, 'crit_24h');
  assert.equal(evaluateHealthLease(nowSec - 1, nowSec).status, 'expired');

  const prevEnabled = process.env.MARKET_V2_AUTOMATION_ENABLED;
  delete process.env.MARKET_V2_AUTOMATION_ENABLED;
  assert.equal(marketV2WorkerConfig().enabled, false, 'Market V2 core worker stays dormant by default');
  const notices = [];
  const workerCtl = createMarketV2KeeperWorker(pool, {
    enabled: () => false,
    report: (s) => notices.push(s),
  });
  const startRes = workerCtl.start();
  assert.equal(startRes.state, 'disabled');
  workerCtl.stop();
  if (prevEnabled !== undefined) process.env.MARKET_V2_AUTOMATION_ENABLED = prevEnabled;

  console.log('✅ Wave 36 tests passed (#33-#40: business rebalance + street_tax, live goods depth slippage + regen/agent reserves, exact exchange poolOmrOf + blended rate, primary TWAP oracle + volume-weighted surge, canonical Market V2 ADR/400bps/defi RPC/V2 UI, <=22500B EIP-170 gate, EIP-7702 exits, solc 0.8.38 scripts + V2 core keeper + 48h/24h health-lease watchdog)');
} finally {
  await app.close();
}
