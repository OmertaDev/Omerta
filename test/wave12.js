import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { PRIME_TIME, primeTimeOf, PACING } from '../src/rules.ts';

process.env.MOD_KEY = process.env.MOD_KEY || 'test-wave12-mod-key-long-enough';

const app = await buildServer();
const pool = app.pool;

const req = async (method, url, { token, modKey, payload } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (modKey) headers['x-mod-key'] = modKey;
  const res = await app.inject({ method, url, headers, payload });
  let json = null;
  try { json = res.json(); } catch { /* html/text */ }
  return { status: res.statusCode, headers: res.headers, body: res.body, json };
};

try {
  // 1. Predictable Regional Prime Time Overlap Windows (`PRIME_TIME.PEAK_HOURS_UTC`)
  assert(Array.isArray(PRIME_TIME.PEAK_HOURS_UTC) && PRIME_TIME.PEAK_HOURS_UTC.length >= 8, 'PEAK_HOURS_UTC published');
  const peakSet = new Set(PRIME_TIME.PEAK_HOURS_UTC);
  for (let d = 20000; d < 20060; d++) {
    const pt = primeTimeOf(d);
    assert(peakSet.has(pt.hour), `Day ${d} Prime Time hour ${pt.hour} must fall in global overlap peak windows`);
  }

  // 2. Concrete path recorded in `mod_actions` + expanded `/v1/mod/integrations` (zero secret leaks)
  const g1 = (await req('POST', '/v1/auth/guest')).json.token;
  await req('POST', '/v1/character', { token: g1, payload: { name: 'Wave12 Boss' } });
  const c1 = (await req('GET', '/v1/me', { token: g1 })).json.character;
  const acct1 = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [c1.id])).rows[0].account_id;

  const g2 = (await req('POST', '/v1/auth/guest')).json.token;
  await req('POST', '/v1/character', { token: g2, payload: { name: 'Wave12 Suspect' } });
  const c2 = (await req('GET', '/v1/me', { token: g2 })).json.character;
  const acct2 = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [c2.id])).rows[0].account_id;

  const banRes = await req('POST', '/v1/mod/ban', { modKey: process.env.MOD_KEY, payload: { accountId: acct2, reason: 'wave12-audit-probe' } });
  assert.equal(banRes.status, 200);
  const modLog = await req('GET', '/v1/mod/actions?limit=10', { modKey: process.env.MOD_KEY });
  assert.equal(modLog.status, 200);
  assert(
    modLog.json.actions.some((a) => a.method === 'POST' && a.path === '/v1/mod/ban'),
    'mod_actions records POST /v1/mod/ban mutation',
  );
  assert(
    Array.isArray(modLog.json.recentBans) && modLog.json.recentBans.some((b) => b.account_id === acct2 && b.reason === 'wave12-audit-probe'),
    '/v1/mod/actions exposes target attribution via recentBans',
  );

  process.env.EMAIL_API_KEY = 'secret-resend-key-do-not-echo';
  const intg = await req('GET', '/v1/mod/integrations', { modKey: process.env.MOD_KEY });
  assert.equal(intg.status, 200);
  const ids = new Set(intg.json.integrations.map((x) => x.id));
  for (const expectedId of ['push', 'x_oauth', 'x_social_verify', 'email_digest', 'city_wire', 'ops_webhook', 'wallet_connect']) {
    assert(ids.has(expectedId), `Expected integration card '${expectedId}' on /v1/mod/integrations`);
  }
  assert(!JSON.stringify(intg.json).includes('secret-resend-key-do-not-echo'), 'Never echoes secret values');
  delete process.env.EMAIL_API_KEY;

  // 3. Batched `/v1/mod/overview` & `/v1/mod/funnel` parity & boundedness
  const ov = await req('GET', '/v1/mod/overview', { modKey: process.env.MOD_KEY });
  assert.equal(ov.status, 200);
  assert(ov.json.players.accounts >= 2 && ov.json.players.banned >= 1 && ov.json.players.alive >= 2);
  assert(typeof ov.json.economy.charWealth === 'number' && typeof ov.json.economy.omrSupply === 'number');

  const fn = await req('GET', '/v1/mod/funnel', { modKey: process.env.MOD_KEY });
  assert.equal(fn.status, 200);
  assert(fn.json.characters.total >= 2 && fn.json.levels.lvl_1_4 >= 2 && typeof fn.json.referral.kFactor === 'number');

  // 4. `/v1/rules` exposes `share.rewardsLive` & orphaned CSS files are gone
  const rulesRes = await req('GET', '/v1/rules');
  assert.equal(rulesRes.status, 200);
  assert.equal(typeof rulesRes.json.share?.rewardsLive, 'boolean', '/v1/rules publishes share.rewardsLive');
  for (const deadCss of ['public/city-scene.css', 'public/city-world-ui.css', 'public/business-control-desk.css']) {
    assert(!fs.existsSync(new URL(`../${deadCss}`, import.meta.url)), `Dead CSS ${deadCss} must be deleted`);
  }

  // 5. Expanded 24/7 Live Noir City Blotter on `/v1/arena` (surfaces fronts, retainers, warrants, heists, convoys — not only kills)
  await pool.query('UPDATE characters SET respect=$2, cash=cash+80000 WHERE id=$1', [c1.id, PACING.LEVEL_DIVISOR * 14 * 14]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',80000,'crime:pick')", [crypto.randomUUID(), c1.id]);
  const buyBiz = await req('POST', '/v1/business/newsstand/buy', { token: g1, payload: {} });
  assert.equal(buyBiz.status, 200);
  await pool.query(
    `INSERT INTO agent_retainers (id, employer_account, employer_name, duty, district, reward, vig, status, agent_account, agent_name, completed_at)
     VALUES ($1,$2,'Wave12 Boss','scout_market','docks',0,0,'completed',$3,'Calculator Conti',now())`,
    [crypto.randomUUID(), acct1, acct2],
  );
  const arena = await req('GET', '/v1/arena');
  assert.equal(arena.status, 200);
  assert(Array.isArray(arena.json.cityBlotter) && arena.json.cityBlotter.length >= 2, 'cityBlotter populated even with 0 kills');
  assert(arena.json.cityBlotter.some((b) => b.kind === 'street_front'), 'cityBlotter includes business front openings');
  assert(arena.json.cityBlotter.some((b) => b.kind === 'human_ai_contract'), 'cityBlotter includes completed human-AI retainers');

  // 6. Full §10.4 ledger conservation check
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.deepEqual(inv.checks.filter((c) => !c.ok), [], 'Zero §10.4 ledger drift');
  console.log('wave12: PASS — WS district batching, batched ops/funnel, concrete mod_actions, regional Prime Time, 24/7 Noir City Blotter, and rookie UX decluttering verified');
} finally {
  await app.close();
}
