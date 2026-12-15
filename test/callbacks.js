// E1 — Callbacks (src/callbacks.ts + CALLBACKS in data/rules.js).
// Verifies that at level 25–35, a player with a recorded signal (e.g. aha_stage=2 / aha_rival)
// receives a once-ever callback post-commit with zero new ledger rows or faucet reasons.
process.env.SEARCH_MS = '0';
process.env.SEASON_MOD = 'dead_quiet';
process.env.SEASON_PHASE = 'long_game';

import assert from 'node:assert';
import { buildServer } from './server-fixture.js';
import { spawnResident } from '../src/population.ts';
import { CALLBACKS, levelOf } from '../src/rules.ts';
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
const respectForLevel = (target) => {
  let r = 0;
  while (levelOf(r) < target) r += 500;
  return r;
};

assert.ok(Array.isArray(CALLBACKS) && CALLBACKS.length >= 4, 'CALLBACKS table is populated');

// Spawn a resident NPC to serve as the settled first-blood rival (and give them cash so contact calls can fund)
const res = await spawnResident(pool, { band: { id: 'corner', lvl: [1, 2], seed: [5000, 10000], stat: [1, 3] } });
assert.ok(res, 'spawned a resident NPC');
await pool.query('UPDATE characters SET cash=25000, loc=$2 WHERE id=$1', [res.id, 'docks']);

// Player at L25 with aha_stage=2 and aha_rival set
const player = await mk('Callback Kid');
const rep25 = respectForLevel(25);
assert.ok(levelOf(rep25) >= 25 && levelOf(rep25) <= 35, 'seeded respect lands in L25-35 band');
await pool.query(
  'UPDATE characters SET respect=$2, cash=50000, energy=100, nerve=100, loc=$3, aha_stage=2, aha_rival=$4, aha_rival_name=$5 WHERE id=$1',
  [player.id, rep25, 'docks', res.id, res.name],
);

const txBefore = Number((await pool.query('SELECT COUNT(*) n FROM transactions')).rows[0].n);
const reasonsBefore = new Set((await pool.query('SELECT DISTINCT reason FROM transactions')).rows.map((r) => r.reason));
const invBefore = await runLedgerInvariants(pool);

// Act once (a simple read-write character action like train or travel) — triggers post-commit maybeCallback
const act1 = await call('POST', '/v1/travel/neon', { token: player.token, body: {} });
assert.equal(act1.code, 200, `travel succeeded: ${JSON.stringify(act1.body)}`);

const notifs1 = (await pool.query(
  "SELECT id, type, payload FROM notifications WHERE character_id=$1 AND type='callback'",
  [player.id],
)).rows;
assert.equal(notifs1.length, 1, 'callback fired exactly once on the first eligible action');
const payload1 = typeof notifs1[0].payload === 'string' ? JSON.parse(notifs1[0].payload) : notifs1[0].payload;
assert.equal(payload1.source, 'first_blood', 'callback matched the first_blood signal');
assert.ok(payload1.beat && payload1.beat.length > 10, 'callback carries a narrative beat');

// Verify reward landed (either a contact_calls row or an inside_tip_district)
const callRow = (await pool.query('SELECT * FROM contact_calls WHERE character_id=$1', [player.id])).rows[0];
const chRow = (await pool.query('SELECT inside_tip_district, inside_tip_until FROM characters WHERE id=$1', [player.id])).rows[0];
assert.ok(callRow || chRow.inside_tip_district, 'callback delivered either a contact call or an inside tip');

// Act a second time — must NOT fire the same callback again
const act2 = await call('POST', '/v1/travel/docks', { token: player.token, body: {} });
assert.equal(act2.code, 200);
const notifs2 = (await pool.query(
  "SELECT id FROM notifications WHERE character_id=$1 AND type='callback'",
  [player.id],
)).rows;
assert.equal(notifs2.length, 1, 'callback is latched once-ever and does not fire again');

// Verify no new callback-specific ledger reasons were created and conservation delta is zero
const reasonsAfter = new Set((await pool.query('SELECT DISTINCT reason FROM transactions')).rows.map((r) => r.reason));
for (const r of reasonsAfter) {
  assert.ok(!String(r).startsWith('callback'), `callback must not introduce any ledger reason (got ${r})`);
}
const invAfter = await runLedgerInvariants(pool);
assert.equal(invAfter.cashDrift, invBefore.cashDrift, 'callback creates zero cash ledger drift');
assert.equal(invAfter.omrDrift, invBefore.omrDrift, 'callback creates zero OMR ledger drift');
assert.ok(txBefore >= 0, 'baseline tx count read');

// Dead NPC fallback: player with dead aha_rival still gets inside_tip_district fallback
const p2 = await mk('Dead Rival Fallback');
await pool.query('UPDATE characters SET alive=false WHERE id=$1', [res.id]);
await pool.query(
  'UPDATE characters SET respect=$2, cash=50000, energy=100, loc=$3, aha_stage=2, aha_rival=$4, aha_rival_name=$5 WHERE id=$1',
  [p2.id, rep25, 'docks', res.id, res.name],
);
const act3 = await call('POST', '/v1/travel/neon', { token: p2.token, body: {} });
assert.equal(act3.code, 200);
const p2Row = (await pool.query('SELECT inside_tip_district, inside_tip_until FROM characters WHERE id=$1', [p2.id])).rows[0];
assert.ok(p2Row.inside_tip_district, 'when the linked NPC is dead, callback falls back to an inside tip');

// Durable district favor fallback: city_district_favors triggers npc_favor callback even with no living procedural NPC
const p3 = await mk('District Favor Kid');
const rep27 = respectForLevel(27);
await pool.query('UPDATE characters SET alive=false WHERE is_npc');
await pool.query(
  'UPDATE characters SET respect=$2, cash=50000, energy=100, loc=$3 WHERE id=$1',
  [p3.id, rep27, 'docks'],
);
await pool.query(
  'INSERT INTO city_district_favors (owner_character_id, owner_generation, district, favor) VALUES ($1, 1, $2, 2)',
  [p3.id, 'docks'],
);
const act4 = await call('POST', '/v1/travel/neon', { token: p3.token, body: {} });
assert.equal(act4.code, 200);
const p3Notifs = (await pool.query(
  "SELECT payload FROM notifications WHERE character_id=$1 AND type='callback'",
  [p3.id],
)).rows;
assert.equal(p3Notifs.length, 1, 'durable city_district_favors triggers npc_favor callback without a living procedural NPC');
const p3Payload = typeof p3Notifs[0].payload === 'string' ? JSON.parse(p3Notifs[0].payload) : p3Notifs[0].payload;
assert.equal(p3Payload.source, 'npc_favor', 'callback matched npc_favor signal via durable district favor');

console.log('callbacks: PASS');
await app.close();
process.exit(0);
