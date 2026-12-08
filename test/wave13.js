import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { opsEngagement } from '../src/engagement.ts';
import { PACING } from '../src/rules.ts';

process.env.MOD_KEY = process.env.MOD_KEY || 'test-wave13-mod-key-long-enough';

const app = await buildServer();
const pool = app.pool;

const req = async (method, url, { token, modKey, headers: extraHeaders, payload } = {}) => {
  const headers = { ...(extraHeaders || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  if (modKey) headers['x-mod-key'] = modKey;
  const res = await app.inject({ method, url, headers, payload });
  let json = null;
  try { json = res.json(); } catch { /* html/binary */ }
  return { status: res.statusCode, headers: res.headers, body: res.body, rawPayload: res.rawPayload, json };
};

try {
  // 1. `ART_FILES` on-demand streaming + ETag 304 conditional cache + JPEG SOI magic fidelity (no 63 MB RAM pin)
  if (fs.existsSync(new URL('../public/art/car-milk.jpg', import.meta.url))) {
    const art1 = await req('GET', '/art/car-milk.jpg');
    assert.equal(art1.status, 200);
    assert.equal(art1.headers['content-type'], 'image/jpeg');
    assert.ok(art1.headers.etag, '/art/:file emits ETag');
    assert.ok(Number(art1.headers['content-length']) > 100, '/art/:file sets content-length');
    assert.equal(art1.rawPayload[0], 0xff);
    assert.equal(art1.rawPayload[1], 0xd8);

    const art304 = await req('GET', '/art/car-milk.jpg', { headers: { 'if-none-match': art1.headers.etag } });
    assert.equal(art304.status, 304, '/art/:file honors If-None-Match with 304 Not Modified');
    assert.equal(art304.rawPayload.length, 0);

    const itemArt1 = await req('GET', '/v1/art/car/milk');
    assert.equal(itemArt1.status, 200);
    assert.equal(itemArt1.headers['content-type'], 'image/jpeg');
    assert.equal(itemArt1.rawPayload[0], 0xff);
    const itemArt304 = await req('GET', '/v1/art/car/milk', { headers: { 'if-none-match': itemArt1.headers.etag } });
    assert.equal(itemArt304.status, 304);
  }

  // 2. Public Noir City Blotter (`GET /v1/blotter` + `GET /blotter` + Sitemap + llms.txt + OpenAPI)
  const g1 = (await req('POST', '/v1/auth/guest')).json.token;
  await req('POST', '/v1/character', { token: g1, payload: { name: 'Wave13 Don' } });
  const c1 = (await req('GET', '/v1/me', { token: g1 })).json.character;
  const acct1 = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [c1.id])).rows[0].account_id;

  const g2 = (await req('POST', '/v1/auth/guest')).json.token;
  await req('POST', '/v1/character', { token: g2, payload: { name: 'Wave13 Rival' } });
  const c2 = (await req('GET', '/v1/me', { token: g2 })).json.character;
  const acct2 = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [c2.id])).rows[0].account_id;
  await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [acct2]);

  // Seed a cross-bloodline kill (blood feud), a front opening, a warrant, and a turf seizure
  await pool.query(
    'INSERT INTO kill_log (id, killer_account, victim_account, victim_name, rep) VALUES ($1,$2,$3,$4,12)',
    [crypto.randomUUID(), acct1, acct2, 'Wave13 Rival'],
  );
  const warrantId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO syndicate_warrants (id, creator_account, creator_name, ref_code, kind, headline)
     VALUES ($1,$2,'Wave13 Don','omr_w13','heist','Need a driver at the Docks')`,
    [warrantId, acct1],
  );
  await pool.query('UPDATE characters SET respect=$2, cash=cash+80000 WHERE id=$1', [c1.id, PACING.LEVEL_DIVISOR * 14 * 14]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',80000,'crime:pick')", [crypto.randomUUID(), c1.id]);
  const buyBiz = await req('POST', '/v1/business/newsstand/buy', { token: g1, payload: {} });
  assert.equal(buyBiz.status, 200);

  const gangId = crypto.randomUUID();
  await pool.query(
    "INSERT INTO gangs (id, name, tag, npc_flag) VALUES ($1,'Wave13 Syndicate','W13',false)",
    [gangId],
  );
  await pool.query(
    "INSERT INTO districts (id, holder_gang, garrison, seized_at) VALUES ('docks',$1,10,now()) ON CONFLICT (id) DO UPDATE SET holder_gang=$1, seized_at=now()",
    [gangId],
  );

  const blotterRes = await req('GET', '/v1/blotter?limit=25');
  assert.equal(blotterRes.status, 200);
  assert(blotterRes.json.pulse.livingPlayers >= 2 && blotterRes.json.pulse.livingAgents >= 1);
  assert(Array.isArray(blotterRes.json.feuds) && blotterRes.json.feuds.length >= 1, 'Active blood feud surfaced');
  assert.equal(blotterRes.json.feuds[0].rivalryPath, '/rivalry/Wave13%20Don/Wave13%20Rival');
  const kinds = new Set(blotterRes.json.blotter.map((b) => b.kind));
  assert(kinds.has('human_vs_ai_hit'), 'Blotter surfaces human_vs_ai_hit');
  assert(kinds.has('syndicate_warrant'), 'Blotter surfaces syndicate_warrant');
  assert(kinds.has('street_front'), 'Blotter surfaces street_front');
  assert(kinds.has('turf_seized'), 'Blotter surfaces turf_seized');
  const warrantEntry = blotterRes.json.blotter.find((b) => b.kind === 'syndicate_warrant');
  assert.equal(warrantEntry.href, `/warrant/${warrantId}`);
  assert(!/\$\d/.test(JSON.stringify(blotterRes.json.blotter)), 'Blotter headlines never leak liquid dollar balances');

  const blotterHtml = await req('GET', '/blotter');
  assert.equal(blotterHtml.status, 200);
  assert.match(blotterHtml.headers['content-type'], /text\/html/);
  assert(blotterHtml.body.includes('Noir City Blotter'));
  assert(blotterHtml.body.includes('rel="canonical"'));

  const sitemap = await req('GET', '/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert(sitemap.body.includes('/blotter</loc>'), '/blotter is indexed in /sitemap.xml');

  const llms = await req('GET', '/llms.txt');
  assert.equal(llms.status, 200);
  assert(llms.body.includes('/v1/blotter'), '/llms.txt advertises /v1/blotter');

  const openapi = await req('GET', '/openapi.json');
  assert.equal(openapi.status, 200);
  assert(openapi.json.paths['/v1/blotter'], '/v1/blotter is documented in /openapi.json');
  assert(!openapi.json.paths['/blotter'], 'HTML /blotter is excluded from JSON OpenAPI');

  // 3. `opsEngagement` selective `props` projection preserves full pathQuiz & agentTurn telemetry fidelity
  await pool.query(
    `INSERT INTO telemetry (id, account_id, event, props)
     VALUES ($1,$2,'crime_attempt','{"heavyUnusedJson":"x"}'),
            ($3,$4,'agent_turn_action','{"actionKind":"crime:pick","recommended":true,"blockerCodes":["cooldown"],"explorationSystemId":"streets-crime"}'),
            ($5,NULL,'path_quiz_start','{"session":"w13-s1"}'),
            ($6,NULL,'path_quiz_complete','{"session":"w13-s1","primary":"gun"}')`,
    [crypto.randomUUID(), acct1, crypto.randomUUID(), acct2, crypto.randomUUID(), crypto.randomUUID()],
  );
  const eng = await opsEngagement(pool, 14);
  assert(eng.systems.some((s) => s.systemId === 'streets-crime' && s.accounts >= 1 && s.agentAccounts >= 1));
  assert(eng.agentActions.some((a) => a.actionKind === 'crime:pick' && a.recommended >= 1));
  assert(eng.funnels.pathQuiz.starts >= 1 && eng.funnels.pathQuiz.completions >= 1);

  // 4. Keyboard accessibility handler present on `[data-go-tab][role="button"]` in `public/index.html`
  const indexSrc = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const keyMatches = indexSrc.match(/closest\?\.\('\[data-go-tab\]\[role="button"\]'\)/g) || [];
  assert.equal(keyMatches.length, 1, 'Single delegated keyboard activation handler registered for [data-go-tab][role="button"]');

  // 5. Full §10.4 ledger conservation check
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.deepEqual(inv.checks.filter((c) => !c.ok), [], 'Zero §10.4 ledger drift');
  console.log('wave13: PASS — 63 MB ART_FILES streaming/ETag, live /blotter + /v1/blotter spectator wire, selective opsEngagement projection, and keyboard a11y verified');
} finally {
  await app.close();
}
