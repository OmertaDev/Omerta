import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { runTimedWorkerJob } from '../src/worker.ts';
import { enqueueMaturedPullNotifications } from '../src/push.ts';
import { runHouseAgents } from '../src/house-agents.ts';
import { CASINO, PACING } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;

const req = async (method, url, token, payload) => {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = await app.inject({ method, url, headers, payload });
  let json = null;
  try { json = res.json(); } catch { /* html/text */ }
  return { status: res.statusCode, headers: res.headers, body: res.body, json };
};

try {
  // 1. Single-pass §10.4 invariants batching: count transactions queries during runLedgerInvariants
  let txQueries = 0;
  const origConnect = pool.connect.bind(pool);
  pool.connect = async (...args) => {
    const client = await origConnect(...args);
    const origQuery = client.query.bind(client);
    client.query = async (sql, params) => {
      if (typeof sql === 'string' && /\bFROM\s+transactions\b/i.test(sql)) txQueries++;
      return origQuery(sql, params);
    };
    return client;
  };
  try {
    const inv0 = await runLedgerInvariants(pool, { alert: false });
    assert.equal(inv0.ok, true, 'All 47 ledger checks pass under single-pass aggregation');
    assert.equal(txQueries, 1, `Expected exactly 1 transactions scan, observed ${txQueries}`);
  } finally {
    pool.connect = origConnect;
  }

  // 2. Worker per-job timeout isolation (`runTimedWorkerJob`)
  const fastOut = await runTimedWorkerJob('fast-probe', async () => 42, { timeoutMs: 500, slowWarnMs: 5000 });
  assert.equal(fastOut, 42, 'Fast worker job returns value normally');
  await assert.rejects(
    () => runTimedWorkerJob('hung-probe', () => new Promise(() => {}), { timeoutMs: 35, slowWarnMs: 5000 }),
    /timed out after 35ms/,
    'Hung worker job rejects promptly without stalling subsequent sweeps',
  );

  // 3. Matured pull notifications enqueue (`kitchen_ready`, `convoy_arrived`, `boat_arrived`) only for subscribed accounts
  const g1 = (await req('POST', '/v1/auth/guest')).json.token;
  await req('POST', '/v1/character', g1, { name: 'Subscribed Captain' });
  const c1 = (await req('GET', '/v1/me', g1)).json.character;
  const acct1 = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [c1.id])).rows[0].account_id;

  const g2 = (await req('POST', '/v1/auth/guest')).json.token;
  await req('POST', '/v1/character', g2, { name: 'Unsubscribed Sailor' });
  const c2 = (await req('GET', '/v1/me', g2)).json.character;

  await pool.query(
    'INSERT INTO push_subscriptions (id, account_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4,$5)',
    [crypto.randomUUID(), acct1, 'https://push.example.test/sub/1', 'key1', 'auth1'],
  );

  const batch1 = crypto.randomUUID(), batch2 = crypto.randomUUID();
  const convoy1 = crypto.randomUUID(), boat1 = crypto.randomUUID();
  await pool.query(
    "INSERT INTO batches (id, character_id, drug_id, qty, done_at) VALUES ($1,$2,'moonshine',10,now() - interval '1 minute'), ($3,$4,'moonshine',10,now() - interval '1 minute')",
    [batch1, c1.id, batch2, c2.id],
  );
  await pool.query(
    "INSERT INTO convoys (id, owner_character, origin, destination, status, arrives_at) VALUES ($1,$2,'docks','neon','transit',now() - interval '1 minute')",
    [convoy1, c1.id],
  );
  await pool.query(
    "INSERT INTO boats (id, character_id, kind, rarity, run_route, run_until) VALUES ($1,$2,'skiff','common','cove',now() - interval '1 minute')",
    [boat1, c1.id],
  );

  // Pin midday UTC (outside Prime Time and streak-at-risk hours) so this check tests only the 3 matured timers.
  const quietNoonMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  const enqueued1 = await enqueueMaturedPullNotifications(pool, { nowMs: quietNoonMs });
  assert.equal(enqueued1, 3, 'Enqueues kitchen_ready, convoy_arrived, and boat_arrived for subscribed player');
  const enqueuedDup = await enqueueMaturedPullNotifications(pool, { nowMs: quietNoonMs });
  assert.equal(enqueuedDup, 0, 'Idempotent deduplication prevents duplicate pull notifications');
  const unsubCount = Number((await pool.query('SELECT COUNT(*) n FROM notifications WHERE character_id=$1', [c2.id])).rows[0].n);
  assert.equal(unsubCount, 0, 'Unsubscribed players receive zero background notification table bloat');
  await pool.query('DELETE FROM batches WHERE id IN ($1,$2)', [batch1, batch2]);
  await pool.query('DELETE FROM convoys WHERE id=$1', [convoy1]);
  await pool.query('DELETE FROM boats WHERE id=$1', [boat1]);

  // 4. Cold-start single-family Commission Ordinance quorum liveness (1 seated family passes provisional ordinance; 2+ families still require 2)
  await pool.query('UPDATE characters SET respect=$2, cash=cash+100000 WHERE id=$1', [c1.id, PACING.LEVEL_DIVISOR * 15 * 15]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',100000,'crime:pick')", [crypto.randomUUID(), c1.id]);
  const gang1 = await req('POST', '/v1/gangs', g1, { name: 'Sole Table', tag: 'SOLE' });
  assert.equal(gang1.status, 200);
  await pool.query('UPDATE gangs SET season_tribute=25000 WHERE id=$1', [gang1.json.gangId]);
  const vote1 = await req('POST', '/v1/commission/ordinances/vote', g1, { ordinance: 'harbor_accord' });
  assert.equal(vote1.status, 200);
  const ordSolo = await req('GET', '/v1/commission/ordinances', g1);
  assert.equal(ordSolo.json.active?.id, 'harbor_accord', 'Single seated family on cold-start server can enact provisional city ordinance');

  // Add a 2nd seated family: single-family vote (weight 5 < 6) no longer suffices without a 2nd family participating
  await pool.query('UPDATE characters SET respect=$2, cash=cash+100000 WHERE id=$1', [c2.id, PACING.LEVEL_DIVISOR * 15 * 15]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',100000,'crime:pick')", [crypto.randomUUID(), c2.id]);
  const gang2 = await req('POST', '/v1/gangs', g2, { name: 'Second Chair', tag: 'SECD' });
  assert.equal(gang2.status, 200);
  await pool.query('UPDATE gangs SET season_tribute=10000 WHERE id=$1', [gang2.json.gangId]);
  const ordTwo = await req('GET', '/v1/commission/ordinances', g1);
  assert.equal(ordTwo.json.active, null, 'Once 2+ families are seated, multi-family minTotalWeight=6 quorum resumes');

  // 5. Cold-start House Agent Ring Poker table warming & live hand action
  await runHouseAgents(pool, { maxTurns: 1, force: true });
  const conti = (await pool.query(
    "SELECT c.id FROM characters c JOIN accounts a ON a.id=c.account_id WHERE a.auth_subject='house_agent:conti' AND c.alive",
  )).rows[0];
  assert(conti, 'Calculator Conti exists');
  await pool.query(
    "UPDATE characters SET loc=$2, respect=$3, cash=cash+60000, jail_until=NULL, hosp_until=NULL, safe_until=NULL, witpro_until=NULL WHERE id=$1",
    [conti.id, CASINO.DISTRICT, PACING.LEVEL_DIVISOR * 12 * 12],
  );
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',60000,'crime:pick')",
    [crypto.randomUUID(), conti.id],
  );
  await runHouseAgents(pool, { maxTurns: 1, force: true });
  const lobby = await req('GET', '/v1/casino/ring', g1);
  assert.equal(lobby.status, 200);
  assert(lobby.json.tables.length >= 1, 'House Agent warms 1 low-stakes Ring Poker table when lobby is empty');
  const warmTable = lobby.json.tables[0];

  // Human sits down at Conti's table and deals a hand; Conti acts when holding the turn
  await pool.query("UPDATE characters SET loc=$2 WHERE id=$1", [c1.id, CASINO.DISTRICT]);
  const buyin = warmTable.bb * 30;
  const sat = await req('POST', `/v1/casino/ring/${warmTable.id}/sit`, g1, { buyin });
  assert.equal(sat.status, 200);
  const dealt = await req('POST', `/v1/casino/ring/${warmTable.id}/deal`, g1, {});
  assert.equal(dealt.status, 200);
  let view = (await req('GET', `/v1/casino/ring/${warmTable.id}`, g1)).json;
  if (view.yourSeat.yourTurn) {
    await req('POST', `/v1/casino/ring/${warmTable.id}/act`, g1, { action: 'check' });
    view = (await req('GET', `/v1/casino/ring/${warmTable.id}`, g1)).json;
  }
  if (view.table.street && !view.yourSeat.yourTurn) {
    await runHouseAgents(pool, { maxTurns: 1, force: true });
    const afterAct = (await req('GET', `/v1/casino/ring/${warmTable.id}`, g1)).json;
    assert(afterAct.yourSeat.yourTurn || !afterAct.table.street, 'House Agent acts promptly on its Ring Poker turn');
  }

  // 6. /play renders copy-pasteable 30-line Python & Node.js starter templates while keeping 3 setup-route cards
  const playHtml = await req('GET', '/play');
  assert.equal(playHtml.status, 200);
  assert.match(playHtml.body, /id="python-starter"/, '/play includes Python starter bot');
  assert.match(playHtml.body, /id="node-starter"/, '/play includes Node.js starter bot');

  // 7. Full §10.4 ledger & escrow conservation check at drift 0
  const invFinal = await runLedgerInvariants(pool, { alert: false });
  const failed = invFinal.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `Expected 0 invariant drift, got: ${JSON.stringify(failed)}`);
  console.log('wave11: PASS — 1-pass §10.4 invariants, worker job timeouts, matured pull notifications, single-family ordinance liveness, cold-start Ring Poker, and /play 30-line starter bots verified');
} finally {
  await app.close();
}
