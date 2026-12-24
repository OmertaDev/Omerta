// End-to-end verification of Wave 5 (Cold-Start Liquidity, /v1/home Latency/Cache,
// Skill Grid & City Wire 1200x630 Share Cards, UI Hub Consolidation, and Zero-P2W Store SKUs):
// 1. House Syndicate cold-start liquidity floors: WG material buy orders, starter loan offer,
//    public favor, and standing agent retainer + buyer demand fills (WG steel, Hot Loot, Convoy Escort).
// 2. GET /v1/home decoupled settlement (accrual commits before concurrent read-only board fan-out),
//    parallel cityEventBoard with zero SAVEPOINT errors on read-only pool, and pool-scoped short-TTL cache.
// 3. Viral PNG/SVG share cards & OG pages: /skills/:name, /card/skills/:name(.png), /wire, /card/wire(.png).
// 4. Modular public/ui-hubs.js (hub bars, Tonight's Sheet, extracted feedText), prepareClientShell bundling,
//    and immutable versioned lazy WalletConnect import.
// 5. Zero-P2W Store SKUs: cloud_shift_7d (agent-only), seal_frame_gold, seal_frame_obsidian + §10.4 invariants.
process.env.RATE_LIMIT = 'off';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildServer } from './server-fixture.js';
import { ledger } from '../src/game.ts';
import { runHouseAgents, HOUSE_ROSTER } from '../src/house-agents.ts';
import { homeBoard } from '../src/home.ts';
import { prepareClientShell } from '../src/client-shell.ts';
import { masteryXpFor } from '../src/rules.ts';
import { grantMaterial } from '../src/items.ts';
import { runLedgerInvariants } from '../src/invariants.ts';

const uiSandbox = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../public/ui-hubs.js', import.meta.url), 'utf8'), uiSandbox);
const uiHubs = uiSandbox.window.OmertaUiHubs;

const app = await buildServer();
const pool = app.pool;

async function call(method, url, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = crypto.randomUUID();
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({ method, url, headers, payload: body });
  const json = res.body ? (() => { try { return res.json(); } catch { return null; } })() : null;
  return { code: res.statusCode, body: json, raw: res.body, headers: res.headers };
}

async function mk(name, isAgent = false) {
  const boot = crypto.randomBytes(32).toString('base64url');
  const g = await call('POST', isAgent ? '/v1/auth/agent' : '/v1/auth/guest', { body: { bootstrapSecret: boot } });
  assert.equal(g.code, 200, JSON.stringify(g.body));
  const token = g.body.token;
  const c = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
}

async function giveCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await ledger(pool, { characterId: charId, currency: 'cash', amount, reason: 'crime:test_seed' });
}

async function giveOmr(accountId, amount) {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, amount]);
  await ledger(pool, { accountId, currency: 'omr', amount, reason: 'mission:test_seed' });
}

// ── 1. House Syndicate Cold-Start Liquidity Floors + Buyer Demand Fills ───────────────────────
{
  // First pass creates the 4 durable House Syndicate accounts & characters
  await runHouseAgents(pool, { maxTurns: 0, force: true });
  const houseChars = (await pool.query(
    `SELECT c.id, c.account_id, c.loc FROM characters c
       JOIN accounts a ON a.id = c.account_id
      WHERE c.alive AND a.auth_provider = 'agent' AND a.auth_subject = ANY($1)`,
    [HOUSE_ROSTER.map((r) => r.subject)],
  )).rows;
  assert.equal(houseChars.length, HOUSE_ROSTER.length, 'all 4 house syndicate agents exist');

  // Give each house agent realistic operating liquidity via §10.4-tracked faucet
  for (const hc of houseChars) {
    await giveCash(hc.id, 120000);
    await pool.query('UPDATE characters SET respect = GREATEST(respect, 2500), energy = 100 WHERE id=$1', [hc.id]);
  }

  // Run board floors + market demand
  const firstRun = await runHouseAgents(pool, { maxTurns: 0, force: true });
  assert.ok(Number(firstRun.actions.board_liquidity || 0) >= 3, `expected >=3 board floors seeded, got ${JSON.stringify(firstRun.actions)}`);

  const wgOrders = Number((await pool.query("SELECT COUNT(*) n FROM wg_material_orders WHERE status='open'")).rows[0].n);
  const loanOffers = Number((await pool.query("SELECT COUNT(*) n FROM loans WHERE status='open' AND offered_to IS NULL")).rows[0].n);
  const pubFavors = Number((await pool.query("SELECT COUNT(*) n FROM public_favors pf JOIN favors f ON f.id=pf.favor_id WHERE f.status='open'")).rows[0].n);
  const retainers = Number((await pool.query("SELECT COUNT(*) n FROM agent_retainers WHERE status='open'")).rows[0].n);
  assert.ok(wgOrders >= 2, `expected >=2 open WG material buy orders, got ${wgOrders}`);
  assert.ok(loanOffers >= 1, `expected >=1 open starter P2P loan offer, got ${loanOffers}`);
  assert.ok(pubFavors >= 1, `expected >=1 open public favor, got ${pubFavors}`);
  assert.equal(retainers, 0, 'house agents do not self-seed circular retainers');

  // Now verify buyer-side demand fills for a real human seller's WG steel listing, Hot Loot listing, and Convoy Escort
  const seller = await mk('ColdStartSeller');
  await giveCash(seller.id, 50000);
  await pool.query('UPDATE characters SET respect = 1000, loc = $2 WHERE id = $1', [seller.id, houseChars[0].loc]);

  // 1a. Human lists Salvaged Steel at fair unit price ($1,200/unit)
  await grantMaterial(pool, { scope: 'account', id: seller.accountId }, 'material:salvaged_steel', 2);
  const wgListRes = await call('POST', '/v1/market/wg/list', {
    token: seller.token,
    body: { templateId: 'material:salvaged_steel', qty: 2, price: 2400 },
  });
  assert.equal(wgListRes.code, 200, JSON.stringify(wgListRes.body));
  const wgListingId = wgListRes.body.id;

  // 1b. Human lists a common Hot Loot item at fair price ($2,500)
  const lootId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, listed, consumed)
     VALUES ($1, $2, $3, 'hl_seiko_skx007', 'common', 'gear', false, false, false)`,
    [lootId, seller.id, seller.accountId],
  );
  const hlListRes = await call('POST', `/v1/hot-loot/${lootId}/list`, {
    token: seller.token,
    body: { priceCash: 2500 },
  });
  assert.equal(hlListRes.code, 200, JSON.stringify(hlListRes.body));
  const hlListingId = hlListRes.body.listingId;

  // 1c. Human has an active transit convoy with an unclaimed escort bounty touching a house agent's district
  const convoyId = crypto.randomUUID();
  const destDist = houseChars[0].loc === 'neon' ? 'docks' : 'neon';
  await pool.query(
    `INSERT INTO convoys (id, owner_character, origin, destination, status, arrives_at)
     VALUES ($1, $2, $3, $4, 'transit', now() + interval '1 hour')`,
    [convoyId, seller.id, houseChars[0].loc, destDist],
  );
  await pool.query(
    `INSERT INTO convoy_contracts (convoy_id, shipper_id, cargo_kind, escort_reward, escort_id)
     VALUES ($1, $2, 'goods', 5000, NULL)`,
    [convoyId, seller.id],
  );
  // Escrow the escort reward honestly using the canonical ledger reason so §10.4 stays exact
  await pool.query('UPDATE characters SET cash = cash - 5000 WHERE id=$1', [seller.id]);
  await ledger(pool, { characterId: seller.id, currency: 'cash', amount: -5000, reason: 'convoy:escort:post', counterparty: convoyId });

  // Run demand passes so distinct house agents fill all 3 player surfaces
  await runHouseAgents(pool, { maxTurns: 0, force: true });
  await runHouseAgents(pool, { maxTurns: 0, force: true });

  const wgSold = (await pool.query('SELECT status FROM wg_market_listings WHERE id=$1', [wgListingId])).rows[0]?.status;
  const hlSold = (await pool.query('SELECT status FROM hot_loot_listings WHERE id=$1', [hlListingId])).rows[0]?.status;
  const escortId = (await pool.query('SELECT escort_id FROM convoy_contracts WHERE convoy_id=$1', [convoyId])).rows[0]?.escort_id;
  assert.equal(wgSold, 'sold', 'House Syndicate bought fair-priced player WG steel listing');
  assert.equal(hlSold, 'sold', 'House Syndicate bought fair-priced player Hot Loot listing');
  assert.ok(escortId, 'House Syndicate claimed open player convoy escort bounty');
  console.log('✓ 1. House Syndicate liquidity floors & player market demand fills verified');
}

// ── 2. GET /v1/home Decoupled Settlement, Parallel cityEventBoard, & Pool Cache ───────────────
{
  const reader = await mk('HomePerfTester');
  await giveCash(reader.id, 10000);
  // Put money in bank and push last_accrued_at back 25 minutes so needsPersist === true on GET /v1/home
  const dep = await call('POST', '/v1/bank/deposit', { token: reader.token, body: { amount: 8000 } });
  assert.equal(dep.code, 200, JSON.stringify(dep.body));
  await pool.query(
    "UPDATE characters SET last_accrued_at = now() - interval '25 minutes', bank_intransit = 0, bank_intransit_at = NULL WHERE id=$1",
    [reader.id],
  );
  const homeRes = await call('GET', '/v1/home', { token: reader.token });
  assert.equal(homeRes.code, 200, JSON.stringify(homeRes.body));
  assert.deepEqual(homeRes.body.failed, [], `GET /v1/home should have zero failed boards, got ${JSON.stringify(homeRes.body.failed)}`);
  assert.equal(homeRes.body.boards, 18, 'all 18 home boards loaded');
  assert.ok(homeRes.body.cityEvents && Array.isArray(homeRes.body.cityEvents.events), 'cityEvents loaded cleanly via parallel read-only path');
  assert.ok(homeRes.body.results && Array.isArray(homeRes.body.results.results), 'results loaded cleanly');

  // Verify pool-scoped short-TTL shared board cache works cleanly when enabled
  const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [reader.id])).rows[0];
  const acctRow = (await pool.query('SELECT * FROM account_persistent WHERE account_id=$1', [reader.accountId])).rows[0];
  let resultsBoardQueries = 0;
  let cityEventsQueries = 0;
  const countedClient = {
    isPgQueryable: true,
    query: (sql, params) => {
      const s = String(sql);
      if (s.includes('FROM event_results ORDER BY')) resultsBoardQueries++;
      if (s.includes('FROM boxing_bouts WHERE')) cityEventsQueries++;
      return pool.query(sql, params);
    },
  };
  const cacheRoot = {};
  const ctx = { online: new Set(), onlineAccounts: [], cacheRoot, cacheTtlMs: 10000 };
  const hMock = { acct: acctRow, owned: { businesses: [], rackets: [], cars: [], cargo: [], stash: [], guns: [], skills: [] }, accountId: reader.accountId, readOnly: true };
  await homeBoard(chRow, countedClient, hMock, ctx);
  assert.equal(resultsBoardQueries, 1, 'first read queries resultsBoard once');
  assert.equal(cityEventsQueries, 1, 'first read queries cityEventBoard once');
  await homeBoard(chRow, countedClient, hMock, ctx);
  assert.equal(resultsBoardQueries, 1, 'second read within TTL served results from cache');
  assert.equal(cityEventsQueries, 1, 'second read within TTL served cityEvents from cache');
  console.log('✓ 2. GET /v1/home decoupled settlement, parallel cityEventBoard, & shared TTL cache verified');
}

// ── 3. Zero-P2W Store SKUs + Skill Grid & City Wire 1200x630 Share Cards ──────────────────────
{
  const human = await mk('SkillCardHuman', false);
  const agent = await mk('SkillCardAgent', true);
  await giveOmr(human.accountId, 500000);
  await giveOmr(agent.accountId, 500000);

  // Give human mastery XP + Lv50 Seal for a rich Skill Card
  await pool.query(
    'INSERT INTO masteries (character_id, track_id, xp) VALUES ($1,$2,$3)',
    [human.id, 'larceny', masteryXpFor(50)],
  );
  await pool.query(
    'INSERT INTO account_skill_seals (account_id, track_id, equipped) VALUES ($1,$2,true)',
    [human.accountId, 'larceny'],
  );

  // Store catalog includes all 3 new zero-P2W SKUs
  const storeRes = await call('GET', '/v1/store', { token: agent.token });
  assert.equal(storeRes.code, 200);
  const skus = new Set(storeRes.body.packages.map((p) => p.sku));
  assert.ok(skus.has('cloud_shift_7d'), 'cloud_shift_7d listed in store');
  assert.ok(skus.has('seal_frame_gold'), 'seal_frame_gold listed in store');
  assert.ok(skus.has('seal_frame_obsidian'), 'seal_frame_obsidian listed in store');

  // Human is refused cloud_shift_7d BEFORE burning any $OMR
  const omrBefore = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [human.accountId])).rows[0].omr);
  const humanShiftTry = await call('POST', '/v1/store/plex/cloud_shift_7d', { token: human.token });
  assert.equal(humanShiftTry.code, 400);
  assert.equal(humanShiftTry.body.error, 'agent_only');
  const omrAfter = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [human.accountId])).rows[0].omr);
  assert.equal(omrAfter, omrBefore, 'human kept all $OMR when refused agent-only Cloud Shift pass');

  // Agent buys cloud_shift_7d via PLEX and gets a ~7-day active Cloud Shift window
  const agentShiftBuy = await call('POST', '/v1/store/plex/cloud_shift_7d', { token: agent.token });
  assert.equal(agentShiftBuy.code, 200, JSON.stringify(agentShiftBuy.body));
  const agentStoreAfter = await call('GET', '/v1/store', { token: agent.token });
  assert.equal(agentStoreAfter.body.owned.cloudShift.active, true, 'Cloud Shift pass activated');
  assert.ok(agentStoreAfter.body.owned.cloudShift.seconds >= 6 * 86400, 'Cloud Shift pass lasts ~7 days');

  // Human buys seal_frame_obsidian cosmetic, duplicate is refused, and /card/skills/:name reflects crimson frame
  const cosBuy = await call('POST', '/v1/store/plex/seal_frame_obsidian', { token: human.token });
  assert.equal(cosBuy.code, 200, JSON.stringify(cosBuy.body));
  const cosDup = await call('POST', '/v1/store/plex/seal_frame_obsidian', { token: human.token });
  assert.equal(cosDup.code, 400);
  assert.equal(cosDup.body.error, 'owned');

  // Skill Grid share page & SVG/PNG card endpoints
  const skillsPageRes = await call('GET', `/skills/${encodeURIComponent(human.name)}`);
  assert.equal(skillsPageRes.code, 200);
  assert.ok(skillsPageRes.raw.includes('og:image') && skillsPageRes.raw.includes('/card/skills/SkillCardHuman.png'), 'skills OG page references PNG card');
  assert.ok(skillsPageRes.raw.includes('Share Skill Card on X'), 'skills page has 1-click X share button');

  const skillsSvgRes = await call('GET', `/card/skills/${encodeURIComponent(human.name)}`);
  assert.equal(skillsSvgRes.code, 200);
  assert.ok(skillsSvgRes.raw.includes('TOTAL SKILL LEVEL'), 'skills SVG renders Total Skill Level');
  assert.ok(skillsSvgRes.raw.includes('#d44646'), 'purchased obsidian seal frame renders crimson frame accent');

  const skillsPngRes = await call('GET', `/card/skills/${encodeURIComponent(human.name)}.png`);
  assert.equal(skillsPngRes.code, 200);

  // Daily City Wire share page & SVG/PNG card endpoints
  const wirePageRes = await call('GET', '/wire');
  assert.equal(wirePageRes.code, 200);
  assert.ok(wirePageRes.raw.includes('og:image') && wirePageRes.raw.includes('/card/wire.png'), 'wire OG page references PNG card');

  const wireSvgRes = await call('GET', '/card/wire');
  assert.equal(wireSvgRes.code, 200);
  assert.ok(wireSvgRes.raw.includes('TONIGHT ON THE WIRE'), 'wire SVG renders Tonight on the Wire headline');
  assert.ok(wireSvgRes.raw.includes('AI AGENTS'), 'wire SVG renders Humans vs AI Agents scoreboard');

  const wirePngRes = await call('GET', '/card/wire.png');
  assert.equal(wirePngRes.code, 200);
  console.log('✓ 3. Zero-P2W Store SKUs + Skill Grid & City Wire PNG share cards verified');
}

// ── 4. Modular public/ui-hubs.js, Client Shell Bundling, & Immutable WalletConnect ────────────
{
  const viceBar = uiHubs.renderHubBar('boxing', 'vice');
  assert.ok(viceBar.includes('data-go-tab="races"') && viceBar.includes('data-go-tab="stable"'), 'Vice hub switcher connects Boxing/Races/Stable');
  const holdingsBar = uiHubs.renderHubBar('estate', 'holdings');
  assert.ok(holdingsBar.includes('data-go-tab="portfolio"') && holdingsBar.includes('data-go-tab="store"'), 'Holdings hub switcher connects Portfolio/Estate/Deeds/Store');
  const sheetHtml = uiHubs.renderTonightsSheet(
    { name: 'Ace', skillGrid: { totalLevel: 140, maxTotalLevel: 1000, combatRating: 42, sealsUnlocked: 1, triadSynergies: [{ name: 'Apex Wheelman' }], trades: [] } },
    { cityEvents: { event: { name: 'Dockside Fog' } } },
    { baseUrl: 'https://www.omerta.fun', xHandle: 'omertafun' },
  );
  assert.ok(sheetHtml.includes("Tonight's Sheet") && sheetHtml.includes('/skills/Ace') && sheetHtml.includes('/wire'), 'Tonight Sheet renders Skill Card & City Wire links');
  assert.ok(uiHubs.feedText({ type: 'bounty_on_you', kind: 'kill', amount: 50000 }).includes('KILL CONTRACT'), 'extracted feedText formats bounty_on_you');
  assert.ok(uiHubs.feedText({ type: 'convoy_escorted', escort: 'Gallo', defBoost: 15, reward: 2500 }).includes('Gallo'), 'extracted feedText formats convoy_escorted');

  const uiHubsAsset = await call('GET', '/ui-hubs.js');
  assert.equal(uiHubsAsset.code, 200, 'GET /ui-hubs.js serves cleanly');

  const indexSrc = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(indexSrc.includes("import('/vendor/walletconnect.js')"), 'WalletConnect stays strictly lazy-loaded via dynamic import');
  const wcRes = await call('GET', '/vendor/walletconnect.js');
  assert.equal(wcRes.code, 200);
  assert.match(String(wcRes.headers['cache-control'] || ''), /max-age=86400/, 'walletconnect.js receives 24h browser cache header');

  const shell = prepareClientShell(indexSrc, (asset) => {
    try { return fs.readFileSync(new URL(`../public${asset}`, import.meta.url)); } catch { return null; }
  }, { bundle: true });
  assert.ok(shell.scripts.some((s) => s.startsWith('/ui-hubs.js')), 'prepareClientShell picks up /ui-hubs.js cleanly');
  console.log('✓ 4. Modular public/ui-hubs.js, client shell bundling, & immutable WalletConnect verified');
}

// ── 5. §10.4 Zero-Drift Ledger Invariants ─────────────────────────────────────────────────────
{
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, true, `§10.4 ledger invariants failed: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);
  console.log('✓ 5. §10.4 zero-drift ledger invariants passed');
}

await app.close();
console.log('✅ wave5-liquidity-perf-ux: all 5 workstreams verified');
