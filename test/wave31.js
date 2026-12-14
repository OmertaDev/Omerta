import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { adultAuthFixture } from './auth-fixture.js';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.MOD_KEY = 'wave31-mod-key';

const { buildServer } = await import('./server-fixture.js');
const { enhancePage } = await import('../src/site-seo.ts');
const { sweepExpiredHotLootListings } = await import('../src/hotloot.ts');
const { runLedgerInvariants } = await import('../src/invariants.ts');
const { HOT_LOOT_CONFIG } = await import('../src/rules.ts');

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, key = crypto.randomUUID(), headers = {} } = {}) => {
  const res = await app.inject({
    method,
    url,
    payload: body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'idempotency-key': key,
      ...headers,
    },
  });
  let json = null;
  try { json = res.json(); } catch { /* non-json */ }
  return { code: res.statusCode, body: json, raw: res.body, headers: res.headers };
};

let ipSeq = 1;
const mk = async (name) => {
  const authRes = await call('POST', '/v1/auth/guest', { body: adultAuthFixture() });
  assert.equal(authRes.code, 200);
  const token = authRes.body.token;
  const chRes = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(chRes.code, 200);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  const ip = `2001:db8:3131::${(++ipSeq).toString(16)}`;
  await pool.query("UPDATE accounts SET created_ip=$2, last_ip=$2, created_ip_authority='direct_socket_v1' WHERE id=$1", [accountId, ip]);
  return { token, id: me.id, accountId, name };
};

try {
  // ── #1: Public /v1/paper/public, paper.html sections, landing wireTicker & dynamic OG cards ──
  const target = await mk('Marked Sal');
  const poster = await mk('Poster Paul');
  await pool.query(
    `INSERT INTO bounties (target_character, kind, amount, posted_by, expires_at)
     VALUES ($1, 'kill', 45000, $2, now() + interval '1 day')`,
    [target.id, poster.id],
  );
  const pubPaper = await call('GET', '/v1/paper/public');
  assert.equal(pubPaper.code, 200);
  assert.ok(pubPaper.body.paper && Array.isArray(pubPaper.body.paper.sections), '/v1/paper/public returns paper.sections');
  assert.ok(pubPaper.body.conditions?.cityEvent?.name, '/v1/paper/public returns live cityEvent');
  assert.ok(pubPaper.body.conditions?.lawEvent?.name, '/v1/paper/public returns live lawEvent');
  assert.equal(pubPaper.body.mostWanted[0]?.targetName, 'Marked Sal', '/v1/paper/public returns sanitized Most Wanted without auth');
  assert.equal(pubPaper.body.mostWanted[0]?.pot, 45000);
  assert.equal(pubPaper.body.mostWanted[0]?.accountId, undefined, 'Most Wanted leaks no private fields');
  await pool.query('DELETE FROM bounties WHERE target_character=$1', [target.id]);

  const paperCard = await call('GET', '/card/paper/today');
  assert.equal(paperCard.code, 200);
  assert.ok(paperCard.raw.includes('THE OMERTÀ CHRONICLE'), '/card/paper renders chronicle SVG');
  const blotterCard = await call('GET', '/card/blotter/today');
  assert.equal(blotterCard.code, 200);
  assert.ok(blotterCard.raw.includes('CITY BLOTTER'), '/card/blotter renders live blotter SVG');

  const paperHtml = fs.readFileSync('public/paper.html', 'utf8');
  assert.ok(paperHtml.includes('/v1/paper/public') && paperHtml.includes('paper.sections'), 'paper.html reads /v1/paper/public and paper.sections');
  assert.ok(paperHtml.includes('/card/paper/today.png'), 'paper.html declares dynamic paper OG card');
  const indexHtml = fs.readFileSync('public/index.html', 'utf8');
  assert.ok(indexHtml.includes('Array.isArray(data?.blotter)'), 'wireTicker reads /v1/blotter data.blotter');

  // ── #2: Unified SFX engine & volume/mute normalization ──
  assert.ok(indexHtml.includes('window.OmertaAudio = api'), 'index.html exposes unified window.OmertaAudio');
  assert.ok(indexHtml.includes("v !== 'off' && v !== '0'"), 'SFX treats both off and 0 as muted');
  assert.ok(!indexHtml.includes('setTimeout(() => { try { ctx.close(); } catch {} }, 800)'), 'inline Hot Loot AudioContext removed');
  const retroJs = fs.readFileSync('public/retro-console.js', 'utf8');
  assert.ok(retroJs.includes("'omerta_feedback'"), 'retroSfx reads omerta_feedback volume');

  // ── #3: 4-skin switcher honors localStorage.omerta_ui_mode = 'classic' on entry ──
  {
    const root = { dataset: { omertaSkin: 'retro' } };
    const w = {};
    vm.runInNewContext(retroJs, {
      window: w,
      document: { documentElement: root },
      URLSearchParams,
      location: { search: '' },
      localStorage: { getItem: (k) => (k === 'omerta_ui_mode' ? 'classic' : null), setItem: () => {} },
    });
    const inst = w.createOmertaRetroConsole({ getState: () => ({}), navigate: () => {} });
    inst.render();
    assert.equal(root.dataset.omertaSkin, undefined, 'saved Classic Noir preference is not overwritten to retro');
  }
  const enhancedWiki = enhancePage('<html><head><title>Test</title></head><body></body></html>', { baseUrl: 'https://www.omerta.fun', path: '/wiki' });
  assert.ok(enhancedWiki.includes('id="omerta-skin-ref-boot"') && enhancedWiki.includes('omerta_ref') && enhancedWiki.includes('omerta_ui_mode'),
    'enhancePage injects shared skin + ?ref= bootstrapper on public pages');

  // ── #4: /play Python & Node starters persist JWT instead of re-calling /auth/agent ──
  const playHtml = fs.readFileSync('public/play.html', 'utf8');
  assert.ok(playHtml.includes('TOKEN_FILE') && playHtml.includes('0o600') && playHtml.includes('result?.ok'),
    '/play starters persist 90-day JWT with 0600 permissions and read result.ok');

  // ── #5: Arena Hire on Retainer sends targetAgent ──
  assert.ok(indexHtml.includes('id="ret-agent"') && indexHtml.includes('payload.targetAgent = targetAgent'),
    'Profile retainer form renders agentRoster picker and submits targetAgent');

  // ── #6: Viral share pipeline (no double-origin Warrant X URL; ?by= forwarded on whacked card) ──
  assert.ok(!indexHtml.includes('xIntent(w.headline, `${location.origin}${w.url}`)'), 'double-origin warrant X URL bug eliminated');
  const whackedPage = await call('GET', `/u/${encodeURIComponent(target.name)}?card=whacked&by=Tony`);
  assert.equal(whackedPage.code, 200);
  assert.ok(whackedPage.raw.includes('?by=Tony'), '/u/:name?card=whacked forwards ?by= into og:image');
  const whackedSvg = await call('GET', `/card/whacked/${encodeURIComponent(target.name)}?by=Tony`);
  assert.equal(whackedSvg.code, 200);
  assert.ok(whackedSvg.raw.includes('put in the ground by Tony'), '/card/whacked renders killer name from ?by=');

  // ── #7: Phantom 14% APY off-chain staking rewards no longer accrue ──
  await pool.query('UPDATE account_persistent SET staked=100, rewards=0 WHERE account_id=$1', [poster.accountId]);
  await pool.query("UPDATE characters SET last_accrued_at = now() - interval '90 days' WHERE id=$1", [poster.id]);
  const meAfterYear = (await call('GET', '/v1/me', { token: poster.token })).body.character;
  assert.equal(meAfterYear.rewards, 0, 'GET /v1/me reports 0 phantom staking rewards');
  const dbRewards = Number((await pool.query('SELECT rewards FROM account_persistent WHERE account_id=$1', [poster.accountId])).rows[0].rewards);
  assert.equal(dbRewards, 0, 'accrue() does not increment retired acct.rewards');
  await pool.query('UPDATE account_persistent SET staked=0 WHERE account_id=$1', [poster.accountId]);

  // ── #8: Hot Loot overflow protection, Immortal market lock, minLvl equip gate, Codex anti-wash-trade, fee->street_tax, dead seller guard ──
  const seller = await mk('Loot Larry');
  const buyer = await mk('Buyer Benny');
  await pool.query("UPDATE characters SET cash = cash + 50000 WHERE id=$1", [buyer.id]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', 50000, 'crime:seed')", [crypto.randomUUID(), buyer.id]);

  // minLvl equip gate: L1 cannot equip L15 hl_rolex_daydate
  const highLvlId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, expires_at)
     VALUES ($1, $2, $3, 'hl_rolex_daydate', 'epic', 'gear', false, false, now() + interval '48 hours')`,
    [highLvlId, buyer.id, buyer.accountId],
  );
  const eqBlocked = await call('POST', `/v1/hot-loot/${highLvlId}/equip`, { token: buyer.token });
  assert.equal(eqBlocked.code, 400);
  assert.equal(eqBlocked.body.error, 'level_locked', 'equipHotGear enforces def.minLvl');

  // Soulbound Immortal Relic cannot be listed on marketplace
  const immId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed)
     VALUES ($1, $2, $3, 'hl_hope_diamond', 'immortal', 'gear', false, false)`,
    [immId, seller.id, seller.accountId],
  );
  const listImm = await call('POST', `/v1/hot-loot/${immId}/list`, { token: seller.token, body: { priceCash: 5000 } });
  assert.equal(listImm.code, 400);
  assert.equal(listImm.body.error, 'immortal_bound', 'Immortal Relics cannot be listed on marketplace');

  // Marketplace trade: routes 5% fee into street_tax & does NOT inflate buyer Codex
  const tradeItemId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, expires_at)
     VALUES ($1, $2, $3, 'hl_knuckles', 'uncommon', 'gear', false, false, now() + interval '12 hours')`,
    [tradeItemId, seller.id, seller.accountId],
  );
  const listOk = await call('POST', `/v1/hot-loot/${tradeItemId}/list`, { token: seller.token, body: { priceCash: 10000 } });
  assert.equal(listOk.code, 200, JSON.stringify(listOk.body));
  const taxBefore = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
  const buyOk = await call('POST', `/v1/hot-loot/market/${listOk.body.listingId}/buy`, { token: buyer.token, body: {} });
  assert.equal(buyOk.code, 200, JSON.stringify(buyOk.body));
  assert.equal(buyOk.body.fee, 500);
  const taxAfter = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
  assert.equal(taxAfter - taxBefore, 250, '50% of Hot Loot marketplace fee feeds street_tax');
  const buyerCodex = (await pool.query("SELECT 1 FROM collection_log WHERE account_id=$1 AND category='hotloot' AND item_id='hl_knuckles'", [buyer.accountId])).rows;
  assert.equal(buyerCodex.length, 0, 'buying on marketplace does not grant Codex wash-trade credit');

  // Dead seller listing cannot be bought & gets swept
  const deadItemId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, expires_at)
     VALUES ($1, $2, $3, 'hl_knuckles', 'uncommon', 'gear', false, false, now() + interval '12 hours')`,
    [deadItemId, seller.id, seller.accountId],
  );
  const listDead = await call('POST', `/v1/hot-loot/${deadItemId}/list`, { token: seller.token, body: { priceCash: 2000 } });
  assert.equal(listDead.code, 200);
  await pool.query('UPDATE characters SET alive=false WHERE id=$1', [seller.id]);
  const buyDead = await call('POST', `/v1/hot-loot/market/${listDead.body.listingId}/buy`, { token: buyer.token, body: {} });
  assert.equal(buyDead.code, 400);
  assert.equal(buyDead.body.error, 'seller_dead', 'dead seller listing refuses purchase');
  const swept = await sweepExpiredHotLootListings(pool);
  assert.equal(swept.cancelled, 1, 'sweepExpiredHotLootListings cancels dead-seller open listing');

  // Overflow trim preserves older Epic +5 over newer Common +0 and credits salvage pity
  const trimP = await mk('Trim Tony');
  const epicId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, upgrade_level, equipped, consumed, obtained_at, expires_at)
     VALUES ($1, $2, $3, 'hl_rolex_daydate', 'epic', 'gear', 5, false, false, now() - interval '10 hours', now() + interval '48 hours')`,
    [epicId, trimP.id, trimP.accountId],
  );
  for (let i = 0; i < HOT_LOOT_CONFIG.MAX_INVENTORY; i++) {
    await pool.query(
      `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, upgrade_level, equipped, consumed, obtained_at, expires_at)
       VALUES ($1, $2, $3, 'hl_switchblade', 'common', 'gear', 0, false, false, now() - interval '1 minute', now() + interval '6 hours')`,
      [crypto.randomUUID(), trimP.id, trimP.accountId],
    );
  }
  await pool.query('UPDATE characters SET nerve=80, energy=100, cunning=200, speed=200, street_action_at=NULL WHERE id=$1', [trimP.id]);
  process.env.HOT_LOOT_DROP_P = '1';
  process.env.HOT_LOOT_TIER_ROLL = '0.01';
  const origRandom = Math.random;
  Math.random = () => 0.05;
  try {
    const dropRes = await call('POST', '/v1/crimes/pick', { token: trimP.token, body: { approach: 'loud' } });
    assert.equal(dropRes.code, 200);
    const epicStillThere = (await pool.query('SELECT id FROM character_hot_loot WHERE id=$1', [epicId])).rows;
    assert.equal(epicStillThere.length, 1, 'overflow trim spares older Epic +5 and trims Common +0 first');
  } finally {
    Math.random = origRandom;
    delete process.env.HOT_LOOT_DROP_P;
    delete process.env.HOT_LOOT_TIER_ROLL;
  }

  // ── #45 (part 1): Idempotency replay with gzip enabled works without gunzipSync ──
  const idemKey = crypto.randomUUID();
  const r1 = await call('POST', '/v1/crimes/pick', {
    token: buyer.token,
    body: { approach: 'standard' },
    key: idemKey,
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(r1.code, 200);
  const r2 = await call('POST', '/v1/crimes/pick', {
    token: buyer.token,
    body: { approach: 'standard' },
    key: idemKey,
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(r2.code, 200);
  assert.equal(r2.headers['x-idempotent-replay'], 'true', 'idempotent replay works cleanly after compression reorder');

  // Ledger invariants stay 0-drift
  const inv = await runLedgerInvariants(pool, { alert: false });
  for (const c of inv.checks) {
    assert.equal(Number(c.drift), 0, `ledger invariant ${c.name} drift must be 0 (got ${c.drift})`);
  }

  console.log('✓ wave31 PASS (#1-#8 & #45 gzip/idempotency reorder verified)');
} finally {
  await app.close();
}
