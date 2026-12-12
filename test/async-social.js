// Track D: Async Social & Cold Start (D1 starter crew offer, D2 async heist 48h window,
// D3 family-scoped favors with capped respect, D4 leaderboard-in-the-middle, D5 mentor welcome envelope).
process.env.SEARCH_MS = '0';
process.env.SHOOT_CD_MS = '0';
process.env.JUMP_CD_MS = '0';
import assert from 'node:assert';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { offerStarterCrew, setRecruiting } from '../src/crew.ts';
import { sweepStaleHeists } from '../src/heists.ts';
import { CREW, FAVOR, MENTOR, HEIST_PLAN_TTL_MS, HEIST_ASYNC_TTL_MS } from '../src/rules.ts';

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

// ════════════ D1 · STARTER CREW OFFER ════════════
{
  const leader = await mk('CrewCapo');
  const farLeader = await mk('HighCapo');
  const newcomer = await mk('NewBlood');
  const optOutKid = await mk('LoneWolf');

  // Level 5 = respect 160; Level 20 = respect 3610 (outside ±3 band)
  await seed(leader.id, 'respect=200');
  await seed(farLeader.id, 'respect=4000');
  await seed(newcomer.id, 'respect=160');
  await seed(optOutKid.id, 'respect=160');

  let r = await call('POST', '/v1/crew', { token: leader.token, body: { name: 'Dock Rats' } });
  assert.equal(r.code, 200);
  r = await call('POST', '/v1/crew/recruiting', { token: leader.token, body: { on: true } });
  assert.equal(r.code, 200);

  r = await call('POST', '/v1/crew', { token: farLeader.token, body: { name: 'Old Guard' } });
  assert.equal(r.code, 200);
  await call('POST', '/v1/crew/recruiting', { token: farLeader.token, body: { on: true } });

  // Opt-out blocks starter offer
  r = await call('POST', '/v1/crew/autoinvite', { token: optOutKid.token, body: { on: false } });
  assert.equal(r.code, 200);
  assert.equal(r.body.autoinvite, false);
  const optRes = await offerStarterCrew(pool, await acctOf(optOutKid.id));
  assert.equal(optRes.offered, 0, 'opted-out player receives no starter invites');

  // Newcomer in level band receives Dock Rats (not Old Guard)
  const offerRes = await offerStarterCrew(pool, await acctOf(newcomer.id));
  assert.equal(offerRes.offered, 1, 'exactly 1 in-band recruiting crew offered');
  const board = (await call('GET', '/v1/crew', { token: newcomer.token })).body;
  assert.equal(board.invites.length, 1);
  assert.equal(board.invites[0].name, 'Dock Rats');
  assert.equal(board.invites[0].from, 'The City');
  assert.equal(board.autoinvite, true);
}

// ════════════ D2 · ASYNC HEIST 48H WINDOW ════════════
{
  const boss = await mk('AsyncBoss');
  await seed(boss.id, 'respect=2500, cash=500000, energy=100, nerve=100');
  const r = await call('POST', '/v1/heists/plan', { token: boss.token, body: { job: 'payroll', asyncWindow: true } });
  assert.equal(r.code, 200, `plan async heist: ${JSON.stringify(r.body)}`);
  const heistId = r.body.heist?.id || r.body.id;
  assert(heistId, 'heist id returned');

  // Age the heist 8 hours (past normal 6h HEIST_PLAN_TTL_MS, well within 48h HEIST_ASYNC_TTL_MS)
  await pool.query("UPDATE crew_heists SET created_at = now() - interval '8 hours' WHERE id = $1", [heistId]);
  const b1 = (await call('GET', '/v1/heists', { token: boss.token })).body;
  assert.equal(b1.mine?.id, heistId, 'async heist still mine at 8h');
  assert.equal(b1.mine?.expired, false, 'async heist survives past 6h normal TTL');
  assert.equal((await sweepStaleHeists(pool)).swept, 0, 'sweep does not reap async heist at 8h');

  // Age past 48h -> goes stale and is swept
  assert(HEIST_ASYNC_TTL_MS > HEIST_PLAN_TTL_MS);
  await pool.query("UPDATE crew_heists SET created_at = now() - interval '50 hours' WHERE id = $1", [heistId]);
  const b2 = (await call('GET', '/v1/heists', { token: boss.token })).body;
  assert.equal(b2.mine?.expired, true, 'async heist marked expired past 48h');
  assert.equal((await sweepStaleHeists(pool)).swept, 1, 'sweep reaps expired async heist');
}

// ════════════ D3 · FAMILY FAVORS ════════════
{
  const don = await mk('DonFavor');
  const bro = await mk('BroFavor');
  const outsider = await mk('OutsiderFavor');
  await seed(don.id, "respect=2500, cash=500000, loc='docks'");
  await seed(bro.id, "respect=2500, cash=500000, loc='docks'");
  await seed(outsider.id, "respect=2500, cash=500000, loc='docks'");

  // Form family & add bro
  let r = await call('POST', '/v1/gangs', { token: don.token, body: { name: 'FavorFam', tag: 'FVR' } });
  assert.equal(r.code, 200, `create gang: ${JSON.stringify(r.body)}`);
  const gangId = r.body.gangId || r.body.gang?.id || r.body.id || r.body.character?.gang?.id;
  assert(gangId, `gangId returned: ${JSON.stringify(r.body)}`);
  const jR = await call('POST', `/v1/gangs/${gangId}/join`, { token: bro.token });
  assert.equal(jR.code, 200, `bro joins gang: ${JSON.stringify(jR.body)}`);

  // Give bro & outsider cargo of 'gin'
  const addCargo = async (charId) => {
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'gin',10) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=10", [charId]);
  };
  await addCargo(bro.id);
  await addCargo(outsider.id);

  const postR = await call('POST', '/v1/favors', {
    token: don.token,
    body: { goodId: 'gin', qty: 2, pay: 5000, district: 'docks', family: true },
  });
  assert.equal(postR.code, 200, `post family favor: ${JSON.stringify(postR.body)}`);
  const favorId = postR.body.favor?.id || postR.body.id;

  // Outsider cannot run it
  const outRun = await call('POST', `/v1/favors/${favorId}/run`, { token: outsider.token });
  assert.equal(outRun.body.error, 'private', 'outsider refused on family favor');

  // Family member sees and fills it; both earn FAVOR.FAMILY_RESPECT
  const donBefore = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [don.id])).rows[0].respect);
  const broBefore = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [bro.id])).rows[0].respect);
  const broRun = await call('POST', `/v1/favors/${favorId}/run`, { token: bro.token });
  assert.equal(broRun.code, 200, `bro fills family favor: ${JSON.stringify(broRun.body)}`);
  const donAfter = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [don.id])).rows[0].respect);
  const broAfter = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [bro.id])).rows[0].respect);
  assert(donAfter >= donBefore + FAVOR.FAMILY_RESPECT, 'poster gained family favor respect');
  assert(broAfter >= broBefore + FAVOR.FAMILY_RESPECT, 'runner gained family favor respect');
}

// ════════════ D4 · LEADERBOARD IN THE MIDDLE ════════════
{
  const me = await mk('MidBoard');
  await seed(me.id, 'respect=1000');
  const r = await call('GET', '/v1/leaderboard/city', { token: me.token });
  assert.equal(r.code, 200);
  assert(Array.isArray(r.body.around), 'around array present');
  assert(Array.isArray(r.body.family), 'family array present');
  assert(Array.isArray(r.body.board), 'global board still present');
}

// ════════════ D5 · MENTOR WELCOME ENVELOPE ════════════
{
  const vet = await mk('WelcomeVet');
  const kid = await mk('WelcomeKid');
  await seed(vet.id, 'respect=4000, cash=50000');
  await seed(kid.id, 'respect=160, cash=1000');
  await call('POST', '/v1/mentor/seeking', { token: kid.token, body: { on: true } });
  await call('POST', `/v1/mentor/offer/${kid.id}`, { token: vet.token });
  await call('POST', `/v1/mentor/accept/${vet.id}`, { token: kid.token });

  const vetRepBefore = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [vet.id])).rows[0].respect);
  const w1 = await call('POST', `/v1/mentor/welcome/${kid.id}`, { token: vet.token });
  assert.equal(w1.code, 200, `mentor welcome: ${JSON.stringify(w1.body)}`);
  const vetRepAfter = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [vet.id])).rows[0].respect);
  assert(vetRepAfter >= vetRepBefore + MENTOR.WELCOME_RESPECT, 'mentor gained welcome respect');

  // Once per mentorship
  const w2 = await call('POST', `/v1/mentor/welcome/${kid.id}`, { token: vet.token });
  assert.notEqual(w2.code, 200, 'second welcome envelope refused');
}

// Ledger conservation across all D1-D5 flows (favor escrow exact 0; seeded cash drift doesn't move)
const inv = await runLedgerInvariants(pool, { alert: false });
const escrow = inv.checks.find((x) => x.name === 'favor escrow');
assert(escrow && Number(escrow.drift) === 0, `favor escrow drift must be 0 (got ${escrow?.drift})`);

console.log('✓ async-social (D1 starter crew, D2 async heist, D3 family favors, D4 around/family board, D5 mentor welcome) passed');
await app.close();
