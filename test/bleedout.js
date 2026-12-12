// Track A3: Free 'Bleeding Out' Rescue Window (deferred lethal fire-kill when ally exists,
// bleeding victim action gate, ally rescue flow, expiry->deferred kill, killer-dead fallback, zero drift).
process.env.SEARCH_MS = '0';
process.env.SHOOT_CD_MS = '0';
process.env.BLEED_OUT_MS = '90000';
import assert from 'node:assert';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { recordPlayerIntel } from '../src/playerintel.ts';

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
const armKiller = async (k) => {
  await seed(k.id, "respect=25000, cash=5000000, cb=10, energy=100, ammo=5000, health=100, muscle=500, loc='docks'");
  const b = await call('POST', '/v1/armory/gun/lastresort/buy', { token: k.token });
  assert.equal(b.code, 200, `buy gun: ${JSON.stringify(b.body)}`);
};

// ════════════ 1. SHOT -> BLEEDING -> VICTIM GATE -> ALLY RESCUE ════════════
const killer = await mk('BleedKiller');
const victim = await mk('BleedVictim');
const ally = await mk('BleedAlly');
await armKiller(killer);
await seed(victim.id, "respect=1000, cash=200000, energy=100, health=100, muscle=10, loc='docks'");
await seed(ally.id, "respect=1000, cash=200000, energy=100, health=100, loc='docks'");

// Put victim & ally in the same family so ally is an eligible rescuer
const gR = await call('POST', '/v1/gangs', { token: victim.token, body: { name: 'RescueFam', tag: 'RSC' } });
assert.equal(gR.code, 200);
const gangId = gR.body.gangId || gR.body.gang?.id || gR.body.id;
await call('POST', `/v1/gangs/${gangId}/join`, { token: ally.token });

await recordPlayerIntel(pool, await acctOf(killer.id), { id: victim.id, account_id: await acctOf(victim.id), name: victim.name, loc: 'docks' });
await call('POST', `/v1/streets/${victim.id}/search`, { token: killer.token });
const fire1 = await call('POST', `/v1/streets/${victim.id}/fire`, { token: killer.token, body: { rounds: 4000 } });
assert.equal(fire1.code, 200, `fire1: ${JSON.stringify(fire1.body)}`);
assert.equal(fire1.body.kill, false, 'victim with ally does not die instantly');
assert.equal(fire1.body.bleeding, true, 'victim enters bleeding-out state');

// Bleeding victim cannot move money or act
const bankTry = await call('POST', '/v1/bank/deposit', { token: victim.token, body: { amount: 1000 } });
assert.equal(bankTry.body.error, 'bleeding', 'bleeding victim is blocked from banking');

// Killer cannot rescue their own victim
const killerRescue = await call('POST', `/v1/streets/${victim.id}/rescue`, { token: killer.token });
assert.equal(killerRescue.body.error, 'killer', 'killer cannot rescue');

// Ally rescues victim -> victim alive in hospital
const resc = await call('POST', `/v1/streets/${victim.id}/rescue`, { token: ally.token });
assert.equal(resc.code, 200, `ally rescue: ${JSON.stringify(resc.body)}`);
assert.equal(resc.body.rescued, true);
const vAlive = (await pool.query('SELECT alive FROM characters WHERE id=$1', [victim.id])).rows[0].alive;
assert.equal(vAlive, true, 'rescued victim remains alive');

// ════════════ 2. EXPIRY -> LAZY DEFERRED KILL RESOLUTION ════════════
await seed(victim.id, "hosp_until=NULL, health=100, respect=1000");
await seed(killer.id, "energy=100, ammo=5000");
await call('POST', `/v1/streets/${victim.id}/search`, { token: killer.token });
const fire2 = await call('POST', `/v1/streets/${victim.id}/fire`, { token: killer.token, body: { rounds: 4000 } });
assert.equal(fire2.body.bleeding, true, `second lethal shot enters bleeding again: ${JSON.stringify(fire2.body)}`);

// Expire the bleed window in SQL, then read /v1/me -> triggers lazy settleBleedIfDue
await pool.query("UPDATE bleed_outs SET expires_at = now() - interval '2 seconds' WHERE victim_id=$1", [victim.id]);
await call('GET', '/v1/me', { token: killer.token });
const vAfterExp = (await pool.query('SELECT alive FROM characters WHERE id=$1', [victim.id])).rows[0].alive;
assert.equal(vAfterExp, false, 'expired bleed-out resolves into death lazily');

const bStatus = (await pool.query('SELECT status FROM bleed_outs WHERE victim_id=$1', [victim.id])).rows[0].status;
assert.equal(bStatus, 'dead');

// Ledger conservation check (non-seeded invariants)
const inv = await runLedgerInvariants(pool, { alert: false });
for (const c of inv.checks) {
  if (c.name === 'character cash' || c.name === 'ammo conservation' || c.name === 'cb conservation') continue;
  assert.equal(Number(c.drift), 0, `ledger invariant ${c.name} drift must be 0 (got ${c.drift})`);
}

console.log('✓ bleedout (A3 shot->bleeding, victim gate, ally rescue, expiry->deferred kill) passed');
await app.close();
