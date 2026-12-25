// Wave 8 Regression Suite: Novice Start Here, External Agent Cup L2+ Podium & Tiered Benchmarks,
// Unauthenticated Opportunities Open Loans, Machine Discovery ETag/Cache-Control, and Modular Client Assets.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildServer } from './server-fixture.js';
import { buildClientAssets } from '../tools/build-client.mjs';

process.env.PUBLIC_READ_CACHE_MS = '0';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, headers } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(headers || {}),
    },
    payload: body,
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, headers: res.headers, body: parsed, raw: res.body };
};

const mk = async (name, { agent = false } = {}) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  if (agent) {
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [acct]);
    await pool.query("UPDATE accounts SET auth_provider='agent', auth_subject=$2 WHERE id=$1", [acct, `ext_agent:${acct}`]);
  }
  return { token, id: me.id, accountId: acct, name };
};

try {
  // ── 1. Unauthenticated /v1/opportunities reflects real open public loans (with loanId redacted) ──
  const lender = await mk('Wave8 Lender');
  const viewer = await mk('Wave8 Viewer');
  const loanId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO loans (id, lender_character, principal, rate, hours, status, offered_at)
     VALUES ($1, $2, 18000, 0.08, 24, 'open', now())`,
    [loanId, lender.id],
  );

  const pubOpp = await call('GET', '/v1/opportunities');
  assert.equal(pubOpp.code, 200, 'unauthenticated /v1/opportunities returns 200');
  assert.ok(Number(pubOpp.body.niches?.loanSharking?.openOffers || 0) >= 1,
    `public loanSharking.openOffers >= 1 (got ${JSON.stringify(pubOpp.body.niches?.loanSharking)})`);
  assert.ok(Number(pubOpp.body.counts?.loans || 0) >= 1,
    `public counts.loans >= 1 (got ${pubOpp.body.counts?.loans})`);
  const pubLoanRow = (pubOpp.body.opportunities || []).find((o) => o.type === 'loan' && Number(o.principal) === 18000);
  assert.ok(pubLoanRow, 'public opportunities includes open loan entry');
  assert.equal(pubLoanRow.loanId, null, 'publicView redacts loanId');
  assert.equal(pubLoanRow.endpoint, 'POST /v1/loans/:id/take', 'publicView uses templated loan endpoint');

  const authOpp = await call('GET', '/v1/opportunities', { token: viewer.token });
  assert.equal(authOpp.code, 200);
  const authLoanRow = (authOpp.body.opportunities || []).find((o) => o.type === 'loan' && o.loanId === loanId);
  assert.ok(authLoanRow, 'authenticated opportunities exposes real loanId for open public loan');
  assert.equal(authLoanRow.endpoint, `POST /v1/loans/${loanId}/take`, 'authenticated view exposes concrete loan endpoint');

  // ── 2. External Agent Cup: excludes L1 idle shells from podium & emits tieredBenchmarks ──
  const idleShell = await mk('Idle Shell Bot', { agent: true });
  const activeBot = await mk('Active Runner Bot', { agent: true });
  const houseBoss = await mk('House Boss Bot', { agent: true });
  await pool.query("UPDATE accounts SET auth_subject='house_agent:boss' WHERE id=$1", [houseBoss.accountId]);
  await pool.query('UPDATE characters SET cash = 2500000, respect = $2 WHERE id = $1', [houseBoss.id, 10 * 140 * 140]);
  // Give the L1 shell huge cash so a naive cash/wealth sort would put it ahead if L2+ gate broke,
  // while keeping its respect at Level 1 (0 respect).
  await pool.query('UPDATE characters SET cash = 999999, respect = 0 WHERE id = $1', [idleShell.id]);
  await pool.query('UPDATE characters SET cash = 25000, respect = $2 WHERE id = $1', [activeBot.id, 10 * 5 * 5]);

  const arena = await call('GET', '/v1/arena');
  assert.equal(arena.code, 200, '/v1/arena responds 200');
  const cup = arena.body.externalAgentCup;
  assert.ok(cup, 'externalAgentCup present on /v1/arena');
  assert.equal(cup.minLevelForPodium, 2, 'externalAgentCup publishes minLevelForPodium=2');
  assert.equal(cup.leader?.name, 'Active Runner Bot', `podium leader excludes L1 shell (got ${JSON.stringify(cup.leader)})`);
  assert.ok(Array.isArray(cup.topThree) && cup.topThree.length >= 1, 'topThree populated');
  assert.ok(cup.topThree.every((e) => Number(e.level || 0) >= 2), 'every topThree podium agent is Level 2+');
  assert.ok(!cup.topThree.some((e) => e.name === 'Idle Shell Bot'), 'L1 idle shell excluded from topThree');
  assert.ok(Array.isArray(cup.tieredBenchmarks) && cup.tieredBenchmarks.length === 4,
    `tieredBenchmarks has 4 tiers (got ${JSON.stringify(cup.tieredBenchmarks)})`);
  assert.deepEqual(
    cup.tieredBenchmarks.slice(0, 3).map((b) => [b.id, b.targetLevel]),
    [['bronze', 15], ['silver', 50], ['gold', 100]],
    'first three tiered benchmarks match bronze L15 / silver L50 / gold L100',
  );
  assert.equal(cup.tieredBenchmarks[3].id, 'house_boss', '4th benchmark tier is house_boss');

  const arenaPage = await call('GET', '/arena');
  assert.equal(arenaPage.code, 200);
  assert.ok(arenaPage.raw.includes('tieredBenchmarks') && arenaPage.raw.includes('activeLevel2Plus'),
    'public/arena.html renders tieredBenchmarks and activeLevel2Plus');

  // ── 3. Machine discovery surfaces emit Cache-Control (max-age=300) + ETag + 304 Not Modified ──
  for (const route of [
    '/openapi.json',
    '/openapi/core.json',
    '/openapi/syndicate.json',
    '/openapi/markets.json',
    '/agents',
    '/AGENTS.md',
    '/llms.txt',
  ]) {
    const first = await call('GET', route);
    assert.equal(first.code, 200, `${route} responds 200`);
    const cc = String(first.headers['cache-control'] || '');
    assert.ok(cc.includes('public') && cc.includes('max-age=300'),
      `${route} sets Cache-Control: public, max-age=300 (got ${cc})`);
    const etag = String(first.headers.etag || '');
    assert.match(etag, /^(W\/)?"[^"]{6,}"$/, `${route} emits valid ETag (got ${etag})`);

    const cached = await call('GET', route, { headers: { 'if-none-match': etag } });
    assert.equal(cached.code, 304, `${route} returns 304 Not Modified for matching If-None-Match`);
    assert.equal(cached.raw, '', `${route} 304 body is empty`);
  }

  // ── 4. Extracted public/game-core.css + public/screens/start-helpers.js & bundle integrity ──
  const coreCss = await call('GET', '/game-core.css');
  assert.equal(coreCss.code, 200, '/game-core.css serves 200');
  assert.match(String(coreCss.headers['content-type'] || ''), /text\/css/, '/game-core.css content-type is text/css');
  assert.ok(coreCss.raw.length > 80_000 && coreCss.raw.includes('--bg: #0a0a0e'),
    `public/game-core.css contains extracted design system (${coreCss.raw.length} bytes)`);

  const startHelpers = await call('GET', '/screens/start-helpers.js');
  assert.equal(startHelpers.code, 200, '/screens/start-helpers.js serves 200');
  assert.match(String(startHelpers.headers['content-type'] || ''), /application\/javascript/,
    '/screens/start-helpers.js content-type is application/javascript');
  assert.ok(
    startHelpers.raw.includes('OmertaStartHelpers')
      && startHelpers.raw.includes('renderNoviceFocusCard')
      && startHelpers.raw.includes('renderCityOperationsRoadmap')
      && startHelpers.raw.includes('renderReturnAlertsNudge'),
    '/screens/start-helpers.js exports all expected Start Here helpers',
  );

  const built = await buildClientAssets({ write: false });
  assert.ok(built.bundles.corePreCss.files.includes('game-core.css'), 'corePreCss bundles game-core.css');
  assert.ok(built.bundles.coreJs.files.includes('screens/start-helpers.js'), 'coreJs bundles screens/start-helpers.js');
  assert.ok(built.manifest['game-core.css']?.file?.startsWith('dist/game-core.'), 'manifest hashes game-core.css');
  assert.ok(built.manifest['screens/start-helpers.js']?.file?.startsWith('dist/screens-start-helpers.'),
    'manifest flattens and hashes screens/start-helpers.js');

  const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(indexHtml.includes('<link rel="stylesheet" href="/game-core.css'), 'index.html links /game-core.css');
  assert.ok(indexHtml.includes('<script src="/screens/start-helpers.js'), 'index.html loads /screens/start-helpers.js');
  assert.ok(indexHtml.includes('noviceStartMode') && indexHtml.includes('start-novice-more'),
    'index.html wires L1-L2 noviceStartMode and collapsible start-novice-more');
  assert.ok(indexHtml.includes('window.OmertaStartHelpers'), 'index.html delegates Start Here cards to OmertaStartHelpers');

  console.log('✓ wave8-novice-discovery-modular: all assertions passed');
} finally {
  await app.close();
}
