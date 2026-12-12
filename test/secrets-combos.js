// E2 — Planted Hidden Combos (SECRET_COMBOS in data/rules.js + boostCar in src/economy.ts).
// Verifies:
//   1. SECRET_COMBOS is NOT leaked in GET /v1/rules.
//   2. Daytime boost does NOT fire night-only secret combos.
//   3. Nighttime boost in matching district fires the secret combo ONCE-EVER, logs to collection_log
//      ('secrets'), grants title if empty, writes ZERO ledger rows, and does not fire a second time.
process.env.SEARCH_MS = '0';
process.env.SEASON_MOD = 'dead_quiet';
process.env.SEASON_PHASE = 'long_game';

import assert from 'node:assert';
import { buildServer } from './server-fixture.js';
import { SECRET_COMBOS, cityHourOf, curatorPerkOf } from '../src/rules.ts';
import { runLedgerInvariants } from '../src/invariants.ts';

const app = await buildServer();
const pool = app.pool;
const call = async (method, url, { token, body } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: body,
  });
  return { code: res.statusCode, body: res.json() };
};
const meOf = async (token) => (await call('GET', '/v1/me', { token })).body.character;
const mk = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', { token, body: { name } });
  const ch = await meOf(token);
  return { token, id: ch.id };
};

// 1. Not leaked in /v1/rules + zero-cash curator milestones
assert.ok(Array.isArray(SECRET_COMBOS) && SECRET_COMBOS.length >= 3, 'SECRET_COMBOS has discoverable entries');
const perk = curatorPerkOf('secrets');
assert.equal(perk.cash50, 0, 'secrets collection 50% milestone pays zero cash');
assert.equal(perk.cash100, 0, 'secrets collection 100% milestone pays zero cash');

const rulesRes = await call('GET', '/v1/rules');
assert.equal(rulesRes.code, 200);
const rulesStr = JSON.stringify(rulesRes.body);
assert.equal(rulesRes.body.secretCombos, undefined, '/v1/rules does not expose secretCombos');
assert.equal(rulesRes.body.SECRET_COMBOS, undefined, '/v1/rules does not expose SECRET_COMBOS');
for (const combo of SECRET_COMBOS) {
  assert.ok(!rulesStr.includes(combo.id), `/v1/rules does not leak secret combo id ${combo.id}`);
}

// Helper to pin wall clock to a specific UTC hour (day=15:00 UTC, night=03:00 UTC)
const realDateNow = Date.now;
const dayMs = Date.UTC(2026, 5, 15, 15, 0, 0);
const nightMs = Date.UTC(2026, 5, 15, 3, 0, 0);
assert.equal(cityHourOf(dayMs).phase, 'day');
assert.equal(cityHourOf(nightMs).phase, 'night');

// Also pin Math.random so boost always succeeds (chance is capped at 0.90; 0.01 < 0.90)
const realRandom = Math.random;

try {
  const p = await mk('Night Wheelman');
  // High speed + cunning so boost chance is 0.90; loc='docks' matches docks_midnight_heist (carClass: 'any')
  await pool.query(
    "UPDATE characters SET speed=60, cunning=60, energy=100, loc='docks', title=NULL, gta_at=NULL WHERE id=$1",
    [p.id],
  );

  const txBefore = Number((await pool.query('SELECT COUNT(*) n FROM transactions')).rows[0].n);
  const invBefore = await runLedgerInvariants(pool);

  // 2. Daytime boost — must NOT trigger night combo
  Date.now = () => dayMs;
  Math.random = () => 0.05;
  const dayRes = await call('POST', '/v1/garage/boost', { token: p.token, body: {} });
  assert.equal(dayRes.code, 200, `day boost succeeded: ${JSON.stringify(dayRes.body)}`);
  assert.equal(dayRes.body.success, true);
  assert.equal(dayRes.body.secretCombo, undefined, 'daytime boost does not trigger night secret combo');

  // Clear gta_at cooldown for next boost
  await pool.query('UPDATE characters SET gta_at=NULL, energy=100 WHERE id=$1', [p.id]);

  // 3. Nighttime boost in docks — MUST trigger docks_midnight_heist
  Date.now = () => nightMs;
  const nightRes1 = await call('POST', '/v1/garage/boost', { token: p.token, body: {} });
  assert.equal(nightRes1.code, 200, `night boost succeeded: ${JSON.stringify(nightRes1.body)}`);
  assert.equal(nightRes1.body.success, true);
  assert.ok(nightRes1.body.secretCombo, 'nighttime boost in docks triggers secretCombo');
  assert.equal(nightRes1.body.secretCombo.id, 'docks_midnight_heist');
  assert.equal(nightRes1.body.secretCombo.title, 'Midnight Pier Runner');
  assert.ok(nightRes1.body.secretCombo.beat.length > 10);

  // Verify collection_log + title
  const chRow = (await pool.query('SELECT account_id, title FROM characters WHERE id=$1', [p.id])).rows[0];
  assert.equal(chRow.title, 'Midnight Pier Runner', 'secret combo granted title to untitled character');
  const colRows = (await pool.query(
    "SELECT item_id FROM collection_log WHERE account_id=$1 AND category='secrets'",
    [chRow.account_id],
  )).rows;
  assert.equal(colRows.length, 1);
  assert.equal(colRows[0].item_id, 'docks_midnight_heist');

  // 4. Second nighttime boost in docks — must NOT fire again (once-ever latch)
  await pool.query('UPDATE characters SET gta_at=NULL, energy=100 WHERE id=$1', [p.id]);
  const nightRes2 = await call('POST', '/v1/garage/boost', { token: p.token, body: {} });
  assert.equal(nightRes2.code, 200);
  assert.equal(nightRes2.body.success, true);
  assert.equal(nightRes2.body.secretCombo, undefined, 'secret combo fires only once per account');

  // 5. Zero ledger effect
  const txAfter = Number((await pool.query('SELECT COUNT(*) n FROM transactions')).rows[0].n);
  assert.equal(txAfter, txBefore, 'secret combo writes zero ledger rows');
  const invAfter = await runLedgerInvariants(pool);
  assert.equal(invAfter.cashDrift, invBefore.cashDrift);
  assert.equal(invAfter.omrDrift, invBefore.omrDrift);
} finally {
  Date.now = realDateNow;
  Math.random = realRandom;
}

console.log('secrets-combos: PASS');
await app.close();
process.exit(0);
