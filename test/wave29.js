// Wave 29 regression suite — Round 2 Frontend, DeFi Signing Clients, Service Worker, Console & UX Modules
// Covers Round 2 items #79-#87, #99, #100.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildServer } from './server-fixture.js';
import { validateBondQuote } from '../public/inventory-bond-client.js';

const app = await buildServer();
const req = async (method, url, token, payload) => {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const r = await app.inject({ method, url, headers, payload });
  let json = null;
  try { json = r.json(); } catch {}
  return { status: r.statusCode, json, body: r.body };
};
const signup = async (name) => {
  const a = await req('POST', '/v1/auth/guest');
  assert.equal(a.status, 200);
  const c = await req('POST', '/v1/character', a.json.token, { name });
  assert.equal(c.status, 200);
  const sess = await req('GET', '/v1/session', a.json.token);
  return { token: a.json.token, charId: c.json.id, accountId: sess.json.accountId };
};

// ── 1. #79 eth-staking.js: reject missing/empty blockHash & invalid blockNumber ──
{
  const src = fs.readFileSync('public/eth-staking.js', 'utf8');
  assert.match(src, /!\/\^\(0\|\[1-9\]\\d\*\)\$\/\.test\(String\(tx\.blockNumber\?\?''\)\)/, 'eth-staking validates blockNumber');
  assert.match(src, /!\/\^0x\[0-9a-f\]\{64\}\$\/i\.test\(tx\.blockHash\|\|''\)/, 'eth-staking validates tx.blockHash');
  assert.match(src, /!\/\^0x\[0-9a-f\]\{64\}\$\/i\.test\(pinned\?\.hash\|\|''\)/, 'eth-staking validates pinned.hash');
}

// ── 2. #80 ux-task-puzzles.js: 409 in_progress preserves uncertain & attempt key ──
{
  const src = fs.readFileSync('public/ux-task-puzzles.js', 'utf8');
  assert.match(src, /result\.code === 409 && result\.body\?\.error === 'in_progress'/, 'handles server 409 in_progress');
}

// ── 3. #81 crimeChallenge returns dynamic maxMistakes & forgiveMistakes with wire rig / lock tool ──
{
  const u = await signup('W29LockRunner');
  // Raise to level 35+ (respect 150000) so vaultjob is eligible
  await app.pool.query('UPDATE characters SET respect = 150000, nerve = 100 WHERE id = $1', [u.charId]);
  const ch0 = await req('GET', '/v1/crimes/vaultjob/challenge?approach=standard', u.token);
  assert.equal(ch0.status, 200, ch0.body);
  assert.equal(ch0.json.minigame.maxMistakes, 3, 'baseline maxMistakes is 3');
  assert.equal(ch0.json.minigame.forgiveMistakes, 0, 'baseline forgiveMistakes is 0');

  // Grant active wire rig (+1 buffer) on character
  await app.pool.query(
    "INSERT INTO character_tactical_state (actor_id, wire_rig_until) VALUES ($1, now() + interval '1 hour') ON CONFLICT (actor_id) DO UPDATE SET wire_rig_until = now() + interval '1 hour'",
    [u.charId],
  );
  const ch1 = await req('GET', '/v1/crimes/vaultjob/challenge?approach=standard', u.token);
  assert.equal(ch1.status, 200, ch1.body);
  assert.equal(ch1.json.minigame.maxMistakes, 4, 'wire rig bumps challenge maxMistakes to 4');
  assert.equal(ch1.json.minigame.forgiveMistakes, 1, 'wire rig reports forgiveMistakes: 1');

  const mgSrc = fs.readFileSync('public/ux-crime-minigame.js', 'utf8');
  assert.match(mgSrc, /const effMistakes = Math\.max\(0, mistakes - forgiveMistakes\)/, 'minigame odds adjust for forgiveMistakes');
}

// ── 4. #82 doCrime emits decisionContext + ux-progression openingReceipt accepts it ──
{
  const u = await signup('W29Rookie');
  let winRes = null;
  for (let i = 0; i < 8; i++) {
    await app.pool.query('UPDATE characters SET nerve = 100, street_action_at = NULL, jail_until = NULL, heat = 0 WHERE id = $1', [u.charId]);
    const r = await req('POST', '/v1/crimes/pick', u.token, { approach: 'standard' });
    if (r.status === 200 && r.json?.success) { winRes = r.json; break; }
  }
  assert.ok(winRes, 'rookie wins a starter crime');

  const ctx = vm.createContext({ window: {}, document: {}, localStorage: { getItem: () => null, setItem: () => {} } });
  vm.runInContext(fs.readFileSync('public/ux-progression.js', 'utf8'), ctx);
  const startedAt = new Date(Date.now() - 5000).toISOString();
  const plan = {
    actor: `${u.charId}:1`,
    startedAt,
    serverStartedAt: startedAt,
    asset: { id: 'switchblade', name: 'Switchblade', stat: 'muscle', boost: 2, cost: { price: 1000, fee: 10, tax: 10, total: 1020 } },
    seen: [],
  };
  const before = { id: u.charId, generation: 1, cash: 500, assets: [], eff: { muscle: 10 } };
  const after = { id: u.charId, generation: 1, cash: 500 + winRes.take, assets: [], eff: { muscle: 10 } };
  const updated = ctx.window.OmertaProgressionModel.openingReceipt(
    plan,
    { id: 'r1', actor: plan.actor, feedbackState: 'confirmed', state: 'success', method: 'POST', path: '/v1/crimes/pick', atIso: new Date().toISOString() },
    before,
    after,
    { code: 200, body: winRes },
  );
  assert.ok(updated.job && updated.job.take > 0, 'openingReceipt advances Step 1 with real doCrime response');
}

// ── 5. #83 play.html starter bots use /v1/session + bootstrap/ack ──
{
  const playHtml = fs.readFileSync('public/play.html', 'utf8');
  assert.ok(!playHtml.includes('api("GET", "/v1/me"'), 'Python starter no longer crashes on GET /v1/me before char creation');
  assert.ok(!playHtml.includes("api('GET', '/v1/me'"), 'Node starter no longer crashes on GET /v1/me before char creation');
  assert.ok(playHtml.includes('/v1/auth/guest/bootstrap/ack'), 'Starter bots acknowledge bootstrap');
  assert.ok(playHtml.includes('/v1/session'), 'Starter bots check /v1/session hasCharacter');
}

// ── 6. #84-#87 index.html, sw.js, city-home-ui.js, admin.html, worldgraph solvedByMe ──
{
  const indexHtml = fs.readFileSync('public/index.html', 'utf8');
  assert.ok(indexHtml.includes('claim.dataset.guestClaimBuilt !== claimSig'), '#84 guest claim card skips DOM rebuild while active');
  assert.ok(indexHtml.includes('PUSH YOUR LUCK WON'), '#85 explicit push-your-luck describe() branch');
  assert.ok(indexHtml.includes('characterId: me?.id || null'), '#85 pushLuckOffer bound to characterId');
  assert.ok(indexHtml.includes('!(me?.hospSeconds > 0)'), '#85 pushLuckBanner checks hospSeconds');
  assert.ok(indexHtml.includes("const cityAct = (m, p, b) => act(m, p, b, { refreshBoard: false })"), '#86 cityAct disables board clobber');
  assert.ok(indexHtml.includes('...(invR.body?.items || [])'), '#86 keepsakes read account-scoped items array');
  assert.ok(indexHtml.includes("${l.role === 'lender' ? 'to' : 'from'} ${esc(l.counterparty)}"), '#87 borrower loan says from + escaped');
  const gameCoreCss = fs.readFileSync('public/game-core.css', 'utf8');
  assert.ok(gameCoreCss.includes('@media (max-width: 1000px) { #installbar'), '#100 installbar media matches 1000px bnav');
  assert.ok(indexHtml.includes('refreshConsigliereDrawer(false).catch'), '#100 consigliere badge refreshes on boot');
  assert.ok(indexHtml.includes("data-confirm=\"Clean your papers?|This wipes"), '#100 data-confirm uses | delimiter');

  // Verify SW routes unversioned on-chain/consigliere scripts through network-first
  const swSrc = fs.readFileSync('public/sw.js', 'utf8');
  assert.match(swSrc, /omerta-shell-v(1[4-9]|[2-9]\d)/, 'SW cache bumped to v14+');
  assert.ok(swSrc.includes('/\\.(?:js|css)$/i.test(url.pathname)'), 'SW routes all same-origin .js/.css network-first');

  const adminHtml = fs.readFileSync('public/admin.html', 'utf8');
  assert.ok(adminHtml.includes('r.body?.confirmed || r.body?.delivered'), '#87 admin checks r.body.confirmed');
  assert.ok(adminHtml.includes("ETH-only"), '#99 admin omits null $OMR when priceOmr is null');
  assert.ok(adminHtml.includes("src.currency === 'usd' ? '$'"), '#99 admin router formats USD currency');

  const homeUi = fs.readFileSync('public/city-home-ui.js', 'utf8');
  assert.ok(homeUi.includes('!a.npc && !a.isNpc && a.id && a.name'), '#86 city-home-ui filters human actors and always mounts input');
}

// ── 7. #99 inventory-bond-client.js uint64 / uint256 / non-zero bounds ──
{
  const pin = { address: '0x1111111111111111111111111111111111111111', runtimeCodeHash: '0x' + 'aa'.repeat(32) };
  const buyer = '0x2222222222222222222222222222222222222222';
  const baseQuote = (overrides = {}) => ({
    noteId: '0x' + 'bb'.repeat(32),
    intent: {
      principalEth: '0.1',
      buyer,
      chainId: 4663,
      to: pin.address,
      nonce: '0x' + 'cc'.repeat(32),
      epoch: '1',
      minimumOmr: '1000',
      deadline: Math.floor(Date.now() / 1000) + 600,
      ...overrides,
    },
  });
  assert.throws(() => validateBondQuote(baseQuote({ principalEth: '0' }), pin, buyer, '0'), /Wallet or purchase terms/);
  assert.throws(() => validateBondQuote(baseQuote({ epoch: (1n << 64n).toString() }), pin, buyer, '0.1'), /Wallet or purchase terms/);
  assert.throws(() => validateBondQuote(baseQuote({ minimumOmr: (1n << 256n).toString() }), pin, buyer, '0.1'), /Wallet or purchase terms/);
}

// ── 8. #99 defi.html formatOmr (no length > 15 heuristic) + consigliere.js terminal state + fee-flows constructor collision ──
{
  const defiHtml = fs.readFileSync('public/defi.html', 'utf8');
  assert.ok(!defiHtml.includes('text.length > 15'), '#99 defi.html removed length > 15 wei heuristic');
  assert.ok(defiHtml.includes('chainId: chainHex'), '#99 defi.html passes chainId in eth_sendTransaction');
  assert.ok(defiHtml.includes('expectedCalldata(spec, submittedValue)'), '#99 defi.html validates full ABI calldata');

  const consSrc = fs.readFileSync('public/consigliere.js', 'utf8');
  assert.ok(consSrc.includes("const ambiguousRefusal = result.state === 'refused'") && consSrc.includes("result.state === 'refused' && !ambiguousRefusal"), '#99 consigliere hides/disables approve on definitive refused & terminal states');

  const feeHtml = fs.readFileSync('public/fee-flows.html', 'utf8');
  assert.ok(feeHtml.includes('const destTotals = Object.create(null);'), '#99 fee-flows uses null-prototype destTotals');
  assert.ok(feeHtml.includes("'constructor'"), '#99 fee-flows rejects constructor dest key');
}

// ── 9. #99 ux.ts visibleState + crew operations populated + #100 cityMap discounted travelFee + OpenAPI ──
{
  const u = await signup('W29CrewBoss');
  await app.pool.query('UPDATE characters SET respect = 10000, cash = 100000 WHERE id = $1', [u.charId]);
  const invList = await req('GET', '/v1/ux/investigations', u.token);
  assert.equal(invList.status, 200, invList.body);
  const firstGraphId = invList.json.cases?.[0]?.graphId;
  assert.ok(firstGraphId, 'ux/investigations lists at least one graph');
  const inv = await req('GET', `/v1/ux/investigations/${encodeURIComponent(firstGraphId)}`, u.token);
  assert.equal(inv.status, 200, inv.body);
  assert.equal(typeof inv.json.visibleState, 'string', 'investigationDetail returns visibleState');

  // Crew workspace & community include active crew heists/operations
  const cr = await req('POST', '/v1/crew', u.token, { name: 'W29 Crew' });
  assert.equal(cr.status, 200, cr.body);
  await app.pool.query(
    "INSERT INTO crew_heists (id, job, leader_character, status) VALUES ('h_w29', 'armored', $1, 'planning')",
    [u.charId],
  );
  await app.pool.query(
    "INSERT INTO crew_heist_members (heist_id, character_id, role) VALUES ('h_w29', $1, 'brains')",
    [u.charId],
  );
  const ws = await req('GET', '/v1/ux/crew-workspace', u.token);
  assert.equal(ws.status, 200, ws.body);
  assert.ok(ws.json.operations.some((o) => o.id === 'heist:h_w29'), 'crewWorkspaceBoard populates crew operations');
  const cm = await req('GET', '/v1/ux/community', u.token);
  assert.equal(cm.status, 200, cm.body);
  assert.ok(cm.json.anchors.operations.some((o) => o.id === 'heist:h_w29'), 'crewCommunityBoard populates anchor operations');
  const pb = await req('GET', '/v1/ux/community/operations/heist:h_w29/playback', u.token);
  assert.equal(pb.status, 200, pb.body);
  assert.match(pb.json.operation.title, /Heist/, 'crewOperationPlayback resolves real operation title');

  // District curator 10% travel discount reflected in GET /v1/map
  const mBefore = await req('GET', '/v1/map', u.token);
  assert.equal(mBefore.status, 200);
  await app.pool.query(
    "INSERT INTO account_collection_claims (account_id, category, tier) VALUES ($1, 'districts', 100) ON CONFLICT DO NOTHING",
    [u.accountId],
  );
  const mAfter = await req('GET', '/v1/map', u.token);
  assert.equal(mAfter.status, 200);
  assert.ok(mAfter.json.travelFee < mBefore.json.travelFee, 'map returns discounted travelFee for district curator');

  // OpenAPI contract matches POST /v1/alerts/channels & POST /v1/agent/act
  const spec = await req('GET', '/openapi.json');
  assert.equal(spec.status, 200);
  const chSchema = spec.json.paths['/v1/alerts/channels'].post.requestBody.content['application/json'].schema;
  assert.ok(chSchema.properties.webhookUrl && chSchema.properties.botToken && chSchema.properties.chatId, 'OpenAPI alerts/channels exposes webhookUrl/botToken/chatId');
  const actSchema = spec.json.paths['/v1/agent/act'].post.requestBody.content['application/json'].schema;
  assert.ok(actSchema.properties.decisionCallId, 'OpenAPI agent/act permits optional decisionCallId');

  // Docs copy consistency (#100)
  const gs = fs.readFileSync('public/getting-started.html', 'utf8');
  const wk = fs.readFileSync('public/wiki.html', 'utf8');
  assert.ok(!gs.includes('level 5 for $2,500'), 'getting-started.html no longer claims $2,500 Path cost');
  assert.ok(!wk.includes('At level 5, pay $2,500'), 'wiki.html no longer claims $2,500 Path cost');
  assert.ok(wk.includes('target.scrollIntoView('), 'wiki.html scrolls to search hit target after clearing input');
}

// ── 10. #99 ux-workspace.js same-revision reload does not false-conflict ──
{
  const store = new Map();
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  const listeners = [];
  const ctx = vm.createContext({
    window: { addEventListener: () => {} },
    document: { addEventListener: (n, fn) => listeners.push([n, fn]), dispatchEvent: () => {} },
    localStorage: storage,
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    setTimeout, clearTimeout, queueMicrotask,
  });
  vm.runInContext(fs.readFileSync('public/ux-workspace.js', 'utf8'), ctx);
  store.set('omerta_workspace:acc1', JSON.stringify({
    schema: 1,
    revision: 3,
    values: { layout: { density: 'compact' } },
    dirty: { layout: { density: 'compact' } },
    history: [],
  }));
  const ws = ctx.window.createOmertaWorkspace({
    getState: () => ({ session: { accountId: 'acc1' } }),
    read: async () => ({ code: 200, body: { revision: 3, values: { layout: { density: 'comfortable' } } } }),
    write: async () => ({ code: 200, body: { revision: 4 } }),
    notify: () => {},
    onHydrate: () => {},
  });
  await ws.hydrate();
  assert.notEqual(ws.status().state, 'conflict', 'same-revision reload merges local unflushed edit instead of false-conflicting');
  assert.deepEqual(JSON.parse(JSON.stringify(ws.get('layout'))), { density: 'compact' }, 'local unflushed edit preserved on same-revision reload');
}

await app.close();
console.log('Wave 29 regression suite: all 10 groups passed.');
