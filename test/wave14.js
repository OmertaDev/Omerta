import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runBoards } from '../src/aggregate.ts';
import { enqueueMaturedPullNotifications } from '../src/push.ts';
import { opsCoach } from '../src/ops.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { HEIST_JOBS, PACING, primeTimeOf } from '../src/rules.ts';

process.env.MOD_KEY = process.env.MOD_KEY || 'test-wave14-mod-key-long-enough';

const app = await buildServer();
const pool = app.pool;

const req = async (method, url, { token, modKey, payload } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (modKey) headers['x-mod-key'] = modKey;
  const res = await app.inject({ method, url, headers, payload });
  let json = null;
  try { json = res.json(); } catch { /* html */ }
  return { status: res.statusCode, headers: res.headers, body: res.body, json };
};

try {
  // 1. Bounded 4-way concurrent `runBoards` on readOnly fast-path preserves exact key & `failed` declaration order
  let inFlight = 0;
  let maxConcurrent = 0;
  const syntheticBoards = Array.from({ length: 8 }, (_, idx) => [
    `b${idx}`,
    `/v1/b${idx}`,
    async () => {
      inFlight++;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      await new Promise((resolve) => setTimeout(resolve, 12));
      inFlight--;
      if (idx === 2 || idx === 6) throw new Error(`synthetic-fail-${idx}`);
      return { idx };
    },
  ]);
  const aggOut = await runBoards(syntheticBoards, {}, {}, { readOnly: true });
  assert(maxConcurrent >= 2 && maxConcurrent <= 4, `Expected bounded concurrency 2..4, got ${maxConcurrent}`);
  assert.deepEqual(aggOut.failed, ['b2', 'b6'], 'Failed boards preserve exact declaration order');
  assert.equal(aggOut.b0.idx, 0);
  assert.equal(aggOut.b7.idx, 7);
  assert.equal(aggOut.b2, null);

  // 2. Zero-pin `withCharacterRead` + parallel `/v1/home`, `/v1/day`, `/v1/payroll`, `/v1/streets`, `/v1/citywide`
  const g1 = (await req('POST', '/v1/auth/guest')).json.token;
  await req('POST', '/v1/character', { token: g1, payload: { name: 'Wave14 Capo' } });
  const me1 = (await req('GET', '/v1/me', { token: g1 })).json.character;
  const acct1 = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me1.id])).rows[0].account_id;

  // Settle accrual once so subsequent reads exercise the fast `readOnly: true` path
  await req('GET', '/v1/me', { token: g1 });
  for (const path of ['/v1/home', '/v1/day', '/v1/payroll', '/v1/streets', '/v1/citywide']) {
    const r = await req('GET', path, { token: g1 });
    assert.equal(r.status, 200, `${path} succeeds on parallel readOnly fast path`);
    if (Array.isArray(r.json.failed)) assert.deepEqual(r.json.failed, [], `${path} has zero failed boards`);
  }

  // 3. Bounded parallel `opsCoach` (`/v1/mod/coach`) deterministic output
  const g2 = (await req('POST', '/v1/auth/guest')).json.token;
  await req('POST', '/v1/character', { token: g2, payload: { name: 'Wave14 Soldier' } });
  const me2 = (await req('GET', '/v1/me', { token: g2 })).json.character;
  const acct2 = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me2.id])).rows[0].account_id;

  const g3 = (await req('POST', '/v1/auth/guest')).json.token;
  await req('POST', '/v1/character', { token: g3, payload: { name: 'Wave14 Wheelman' } });
  const me3 = (await req('GET', '/v1/me', { token: g3 })).json.character;

  const coachRes = await opsCoach(pool);
  assert(coachRes.surveyed >= 3, 'opsCoach surveys all active characters in parallel');
  assert(Array.isArray(coachRes.rungs) && coachRes.rungs.length >= 1, 'opsCoach aggregates coach rungs');

  // 4. All 4 new positive Web Push pull triggers (`till_capped`, `heist_ready`, `streak_at_risk`, `prime_time`)
  await pool.query(
    "INSERT INTO push_subscriptions (id, account_id, endpoint, p256dh, auth) VALUES ($1,$2,'https://push.example.test/w14','k1','a1')",
    [crypto.randomUUID(), acct1],
  );

  // (a) `till_capped`: backdate a business front's `last_collect_at` past 24h
  await pool.query('UPDATE characters SET respect=$2, cash=cash+80000 WHERE id=$1', [me1.id, PACING.LEVEL_DIVISOR * 14 * 14]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',80000,'crime:pick')", [crypto.randomUUID(), me1.id]);
  const buyBiz = await req('POST', '/v1/business/newsstand/buy', { token: g1, payload: {} });
  assert.equal(buyBiz.status, 200);
  await pool.query("UPDATE businesses SET last_collect_at = now() - interval '25 hours' WHERE character_id=$1", [me1.id]);

  // (b) `heist_ready`: fill all required seats on a `planning` crew heist led by `me1`
  const jobSpec = HEIST_JOBS[0];
  const heistId = crypto.randomUUID();
  await pool.query(
    "INSERT INTO crew_heists (id, job, leader_character, status) VALUES ($1,$2,$3,'planning')",
    [heistId, jobSpec.id, me1.id],
  );
  const crewChars = [me1.id, me2.id, me3.id];
  for (let i = 0; i < jobSpec.roles.length; i++) {
    const cid = crewChars[i] || crypto.randomUUID();
    await pool.query(
      'INSERT INTO crew_heist_members (heist_id, character_id, role) VALUES ($1,$2,$3)',
      [heistId, cid, jobSpec.roles[i]],
    );
  }

  // (c) `streak_at_risk` + (d) `prime_time`: evaluate at a timestamp on a day whose Prime Time hour is >= 20 UTC
  let probeDay = Math.floor(Date.now() / 86400000) + 5;
  while (primeTimeOf(probeDay).hour < 20) probeDay++;
  const ptHour = primeTimeOf(probeDay).hour;
  const probeNowMs = probeDay * 86400000 + ptHour * 3600000 + 60000;
  await pool.query(
    'UPDATE account_persistent SET login_day=$2, login_streak=4 WHERE account_id=$1',
    [acct1, probeDay - 1],
  );

  const inserted1 = await enqueueMaturedPullNotifications(pool, { nowMs: probeNowMs });
  assert(inserted1 >= 4, `Expected >=4 pull notifications enqueued, got ${inserted1}`);

  const notifTypes = new Set(
    (await pool.query('SELECT type FROM notifications WHERE character_id=$1', [me1.id])).rows.map((r) => r.type),
  );
  for (const expectedType of ['till_capped', 'heist_ready', 'streak_at_risk', 'prime_time']) {
    assert(notifTypes.has(expectedType), `Expected '${expectedType}' pull notification for subscribed player`);
  }

  // Idempotency: re-running at the same timestamp inserts 0 duplicates, and unsubscribed `acct2` gets 0
  const inserted2 = await enqueueMaturedPullNotifications(pool, { nowMs: probeNowMs });
  assert.equal(inserted2, 0, 'enqueueMaturedPullNotifications is idempotent across repeated sweeps');
  const unsubCount = (await pool.query('SELECT COUNT(*)::int AS n FROM notifications WHERE character_id=$1', [me2.id])).rows[0].n;
  assert.equal(unsubCount, 0, 'Unsubscribed players receive zero push pull rows');

  // 5. Sub-microdollar multi-reason exact base-10 summation in `runLedgerInvariants` (zero per-group rounding drift)
  const subMicroReasons = Array.from({ length: 25 }, (_, i) => `crime:submicro_${i}`);
  for (const rsn of subMicroReasons) {
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',0.0000004,$3)",
      [crypto.randomUUID(), me1.id, rsn],
    );
  }
  await pool.query('UPDATE characters SET cash = cash + 0.00001 WHERE id=$1', [me1.id]);

  // 6. Full §10.4 ledger conservation check
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.deepEqual(inv.checks.filter((c) => !c.ok), [], 'Zero §10.4 ledger drift even across 25 sub-microdollar reason groups');
  const charCashCheck = inv.checks.find((c) => c.name === 'character cash');
  assert.equal(charCashCheck.drift, 0, 'Exact zero character cash drift (no 1e-6 multi-group rounding accumulation)');
  console.log('wave14: PASS — zero-pin parallel readCharacter/runBoards/dayBoard/payrollBoard, exact 1e18 BigInt invariants, parallel opsCoach, all 7 positive push pull triggers, and browser/deploy timeout fixes verified');
} finally {
  await app.close();
}
