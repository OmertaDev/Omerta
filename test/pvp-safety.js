// Track A1 & A2: Human Rookie Shield (L<5 off-limits to humans + agents across jump/fire/search/bounty/shank,
// with WANTED/rat/NPC exemptions) and Level-Gap Bully Penalty (0 rep, +heat, 30m revenge window).
process.env.SEARCH_MS = '0';
process.env.SHOOT_CD_MS = '0';
process.env.BLEED_OUT_MS = '0';
import assert from 'node:assert';
import { buildServer } from './server-fixture.js';
import { recordPlayerIntel } from '../src/playerintel.ts';
import { M3 } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;
const call = async (method, url, { token, body } = {}) => {
  const res = await app.inject({ method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body });
  return { code: res.statusCode, body: res.json() };
};
const mk = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', { token, body: { name } });
  const me = (await call('GET', '/v1/me', { token })).body.character;
  return { token, id: me.id, name };
};
const seed = (id, sql) => pool.query(`UPDATE characters SET ${sql} WHERE id='${id}'`);
const acctOf = async (id) => (await pool.query('SELECT account_id a FROM characters WHERE id=$1', [id])).rows[0].a;

const know = async (obs, tgt) => recordPlayerIntel(pool, await acctOf(obs.id), { id: tgt.id, account_id: await acctOf(tgt.id), name: tgt.name, loc: 'docks' });

// /v1/rules exposes pvp safety rules
const rulesR = await call('GET', '/v1/rules');
assert.equal(rulesR.body.pvp?.rookieShieldLevel, M3.ROOKIE_SHIELD_LVL);
assert.equal(rulesR.body.pvp?.levelGapMax, M3.LEVEL_GAP_MAX);

// ════════════ A1 · HUMAN ROOKIE SHIELD ════════════
const vet = await mk('VetHitter');
const rookie = await mk('FreshRookie');
await seed(vet.id, "respect=9000, cash=500000, energy=100, ammo=500, health=100, muscle=400, loc='docks'");
await seed(rookie.id, "respect=10, cash=5000, energy=100, health=100, loc='docks'");
await know(vet, rookie);

assert.equal((await call('POST', `/v1/streets/${rookie.id}/jump`, { token: vet.token })).body.error, 'rookie_shield', 'human cannot jump L<5 rookie');
assert.equal((await call('POST', `/v1/streets/${rookie.id}/search`, { token: vet.token })).body.error, 'rookie_shield', 'human cannot search L<5 rookie');
assert.equal((await call('POST', `/v1/streets/${rookie.id}/bounty`, { token: vet.token, body: { kind: 'kill', amount: 5000 } })).body.error, 'rookie_shield', 'cannot bounty L<5 rookie');

// WANTED overrides rookie shield
await seed(rookie.id, "wanted_until = now() + interval '1 hour'");
const wantedJump = await call('POST', `/v1/streets/${rookie.id}/jump`, { token: vet.token });
assert.notEqual(wantedJump.body.error, 'rookie_shield', 'WANTED rookie is not shielded');
await seed(rookie.id, 'wanted_until = NULL, hosp_until = NULL, health = 100');

// ════════════ A2 · LEVEL-GAP PENALTY & REVENGE WINDOW ════════════
const bully = await mk('BigBully');
const mid = await mk('MidTarget');
// bully = L31 (respect 9000), mid = L10 (respect 810) -> gap = 21 > LEVEL_GAP_MAX (15)
await seed(bully.id, "respect=9000, cash=100000, energy=100, ammo=500, health=100, muscle=500, heat=0, loc='docks', jump_at=NULL");
await seed(mid.id, "respect=810, cash=10000, energy=100, ammo=500, health=100, muscle=50, loc='docks', jump_at=NULL");
await know(bully, mid);
await know(mid, bully);

const bullyRepBefore = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [bully.id])).rows[0].respect);
const jR = await call('POST', `/v1/streets/${mid.id}/jump`, { token: bully.token });
assert.equal(jR.code, 200, `bully jump: ${JSON.stringify(jR.body)}`);
assert.equal(jR.body.zeroRep, true, 'level-gap bully gets zeroRep=true');
assert.equal(jR.body.rep, 0, 'level-gap bully earns 0 respect');
assert(jR.body.revengeWindowSeconds > 0, 'revenge window opened');
const bullyRow = (await pool.query('SELECT respect, heat FROM characters WHERE id=$1', [bully.id])).rows[0];
assert.equal(Number(bullyRow.respect), bullyRepBefore, 'bully respect unchanged');
assert(Number(bullyRow.heat) >= M3.LEVEL_GAP_HEAT, 'bully gained level-gap heat');

// Mid target gets free revenge window: even with jump_at recently set, cooldown is bypassed
await seed(mid.id, "hosp_until=NULL, health=100, energy=100, ammo=100, jump_at=now()");
const revR = await call('POST', `/v1/streets/${bully.id}/jump`, { token: mid.token });
assert.equal(revR.code, 200, `revenge jump bypasses cooldown: ${JSON.stringify(revR.body)}`);
assert.equal(revR.body.revengeWindow, true, 'revengeWindow flag set on counter-jump');

console.log('✓ pvp-safety (A1 human rookie shield + WANTED override, A2 level-gap 0 rep / +heat / revenge window) passed');
await app.close();
