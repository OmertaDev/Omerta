// Wave 11 Regression Suite: Endgame Balance, Hot-Path Latency, Zero-Drift Ops, Competitive Turf Skirmishes & Live City Pulse.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.MOD_KEY = 'wave11-mod-key';
process.env.CLUE_DROP_P = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { sweepTurfPayrollAndCartels } from '../src/territory.ts';
import { runEconomyMonitor } from '../src/economy-monitor.ts';
import { characterStructuralFingerprint, fastPathResourcesMatch } from '../src/agentturn.ts';
import { dailyCaperSeedOf } from '../src/caper.ts';
import {
  PACING,
  TURF_SKIRMISH,
  VAULT_FATIGUE,
  dayOf,
  vaultFatigueMultOf,
  wealthSinkUtility,
} from '../src/rules.ts';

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
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const a = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
    assert.equal(a.code, 200, JSON.stringify(a.body));
    token = a.body.token;
    await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  } else {
    const g = await call('POST', '/v1/auth/guest');
    assert.equal(g.code, 200);
    token = g.body.token;
  }
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

const grantCash = async (charId, amount, { bank = false, reason = 'crime:pick' } = {}) => {
  if (bank) {
    await pool.query('UPDATE characters SET bank = bank + $2 WHERE id=$1', [charId, amount]);
  } else {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  }
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,$4)",
    [crypto.randomUUID(), charId, amount, reason],
  );
};

const grantTreasury = async (gangId, amount) => {
  await pool.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [gangId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,NULL,'cash',$2,'territory:income',$3)",
    [crypto.randomUUID(), amount, gangId],
  );
};

const grantAmmo = async (charId, amount) => {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'ammo',$3,'ammo:buy')",
    [crypto.randomUUID(), charId, amount],
  );
};

const setLevel = async (charId, lvl) => {
  const respect = Math.ceil(PACING.LEVEL_DIVISOR * lvl * lvl + 10);
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [charId, respect]);
};

try {
  // ── 1. Pure Rules & Formula Verification ──
  assert.equal(vaultFatigueMultOf(0), 1);
  assert.equal(vaultFatigueMultOf(1), 0.75);
  assert.equal(vaultFatigueMultOf(2), 0.50);
  assert.equal(vaultFatigueMultOf(3), 0.30);
  assert.equal(vaultFatigueMultOf(8), 0.30);

  const uLow = wealthSinkUtility(1_000_000, 1_000_000, 1);
  const uMid = wealthSinkUtility(10_000_000, 1_000_000, 1);
  const uHigh = wealthSinkUtility(50_000_000, 1_000_000, 1);
  assert(uMid > uLow, `wealthSinkUtility should scale up at $10M (${uMid} > ${uLow})`);
  assert(uHigh > uMid, `wealthSinkUtility should scale up at $50M (${uHigh} > ${uMid})`);

  assert.equal(TURF_SKIRMISH.MIN_LVL, 20);
  assert.equal(TURF_SKIRMISH.ENERGY, 15);
  assert.equal(TURF_SKIRMISH.AMMO, 10);
  assert.equal(TURF_SKIRMISH.HOSP_S, 600);

  // ── 2. Lv80+ Vault Fatigue Diminishing Returns + Agent Rotation ──
  const vaultGrinder = await mk('Vault Grinder', { agent: true });
  await setLevel(vaultGrinder.id, 110);
  await pool.query(
    'UPDATE characters SET muscle=900, cunning=900, speed=900, nerve=100, energy=100, heat=0 WHERE id=$1',
    [vaultGrinder.id],
  );
  const freshTurn = await call('GET', '/v1/agent/turn', { token: vaultGrinder.token });
  assert.equal(freshTurn.code, 200);
  const freshDep = freshTurn.body.actions.find((a) => a.id === 'crime:depository:standard');
  assert(freshDep, 'fresh Lv110 agent should see depository crime');

  const fatigueMults = [];
  for (let attempts = 0; fatigueMults.length < 4 && attempts < 20; attempts++) {
    await pool.query(
      'UPDATE characters SET nerve=100, heat=0, heat_exposure=0, jail_until=NULL, hosp_until=NULL, street_action_at=NULL WHERE id=$1',
      [vaultGrinder.id],
    );
    const chRes = await call('GET', '/v1/crimes/depository/challenge?approach=quiet', { token: vaultGrinder.token });
    assert.equal(chRes.code, 200, JSON.stringify(chRes.body));
    const moves = chRes.body.minigame.rounds.flat();
    const hit = await call('POST', '/v1/crimes/depository', {
      token: vaultGrinder.token,
      body: { approach: 'quiet', minigame: { token: chRes.body.minigame.token, moves } },
    });
    assert.equal(hit.code, 200, JSON.stringify(hit.body));
    if (!hit.body.success) continue;
    const hitIdx = fatigueMults.length;
    if (hitIdx === 0) {
      assert.equal(hit.body.vaultFatigueMult, undefined, 'first hit in 4h window is unfatigued');
      fatigueMults.push(1);
    } else {
      assert.equal(hit.body.vaultRepeatCount, hitIdx + 1, `repeat count on hit #${hitIdx + 1}`);
      fatigueMults.push(hit.body.vaultFatigueMult);
    }
  }
  assert.deepEqual(fatigueMults, [1, 0.75, 0.5, 0.3], 'Lv80+ depository should step down 1.0 -> 0.75 -> 0.50 -> 0.30');

  // Verify Lv < 80 crime is completely unaffected by vault fatigue
  let lowHit = null;
  for (let tries = 0; tries < 10; tries++) {
    await pool.query('UPDATE characters SET nerve=100, heat=0, jail_until=NULL, street_action_at=NULL WHERE id=$1', [vaultGrinder.id]);
    const r = await call('POST', '/v1/crimes/pick', { token: vaultGrinder.token, body: { approach: 'quiet' } });
    assert.equal(r.code, 200);
    if (r.body.success) { lowHit = r; break; }
  }
  assert(lowHit, 'expected pick to succeed');
  assert.equal(lowHit.body.vaultFatigueMult, undefined, 'Lv < 80 crime must not suffer vault fatigue');

  // Verify agentTurn rotates away from fatigued depository to another crime with lower EV
  await pool.query('UPDATE characters SET nerve=100, heat=0, street_action_at=NULL WHERE id=$1', [vaultGrinder.id]);
  const fatiguedTurn = await call('GET', '/v1/agent/turn', { token: vaultGrinder.token });
  assert.equal(fatiguedTurn.code, 200);
  const rotatedCrime = fatiguedTurn.body.actions.find((a) => a.kind === 'crime');
  assert(rotatedCrime, 'fatigued agent still receives a rotated crime action');
  assert.notEqual(rotatedCrime.id, freshDep.id, `agentTurn should rotate off 30%-fatigued depository (got ${rotatedCrime.id})`);
  assert(
    rotatedCrime.score < freshDep.score,
    `rotated crime score (${rotatedCrime.score}) should be below fresh depository (${freshDep.score})`,
  );

  // ── 3. Unified Wealth-Band Capital Allocator + Free Charter + Open-Seat Stipend ──
  const whaleBoss = await mk('Whale Don', { agent: true });
  await setLevel(whaleBoss.id, 110);
  await grantCash(whaleBoss.id, 40_000_000);
  const gCreate = await call('POST', '/v1/gangs', {
    token: whaleBoss.token,
    body: { name: 'Syndicate Eleven', tag: 'W11' },
  });
  assert.equal(gCreate.code, 200, JSON.stringify(gCreate.body));
  const whaleGangId = gCreate.body.gangId;
  assert(whaleGangId, 'whale gang created');
  await grantTreasury(whaleGangId, 2_000_000);

  const whaleTurn = await call('GET', '/v1/agent/turn', { token: whaleBoss.token });
  assert.equal(whaleTurn.code, 200);
  const charterAct = whaleTurn.body.actions.find((a) => a.kind === 'gang_charter');
  const stipendAct = whaleTurn.body.actions.find((a) => a.kind === 'commission_stipend');
  const crownAct = whaleTurn.body.actions.find((a) => a.kind === 'dynasty_crown');
  const aucAct = whaleTurn.body.actions.find((a) => a.kind === 'cash_auction_bid');
  assert(charterAct, 'boss without charter should be offered free gang_charter');
  assert(stipendAct, 'funded gang with < 5 Commission seats should be offered $100k open-seat commission_stipend');
  assert.equal(stipendAct.body.amount, 100_000, 'open-seat stipend should bid minimum $100k');
  assert(crownAct && aucAct, 'Lv110 $40M whale should see dynasty_crown and cash_auction_bid');
  assert(
    Math.max(crownAct.score, aucAct.score) > rotatedCrime.score,
    `wealth-scaled sink score (${Math.max(crownAct.score, aucAct.score)}) should outrank rotated crime (${rotatedCrime.score})`,
  );

  // ── 4. Accrual-Safe Fast-Path Verification (characterStructuralFingerprint + fastPathResourcesMatch) ──
  const fpChar = {
    id: whaleBoss.id,
    generation: 1,
    loc: 'docks',
    cash: 100_000,
    bank: 500_000,
    nerve: 50,
    energy: 80,
    health: 100,
    heat: 10,
    heat_exposure: 0,
    indicted_at: null,
    muscle: 20,
    cunning: 20,
    speed: 20,
    respect: 1000,
    cb: 0,
    ammo: 25,
    contraband: 0,
    trade_rep: 0,
  };
  const fpCharTicked = { ...fpChar, cash: 100_800, bank: 500_200, nerve: 52, energy: 81, heat: 9 };
  assert.equal(
    characterStructuralFingerprint(fpChar),
    characterStructuralFingerprint(fpCharTicked),
    'passive resource accrual must NOT alter characterStructuralFingerprint',
  );
  const verifiedStub = {
    issuedAt: Date.now() - 3_000,
    resources: {
      cashFloor: 100_000,
      bankFloor: 500_000,
      nerveFloor: 50,
      energyFloor: 80,
      healthFloor: 100,
      heatCeil: 10,
      lawStage: 'clean',
    },
  };
  assert.equal(fastPathResourcesMatch(fpCharTicked, verifiedStub), true, 'bounded passive tick passes fastPathResourcesMatch');
  assert.equal(fastPathResourcesMatch({ ...fpChar, cash: 99_999 }, verifiedStub), false, 'cash drop must invalidate fast path');
  assert.equal(fastPathResourcesMatch({ ...fpChar, cash: 250_000 }, verifiedStub), false, 'large cash spike must invalidate fast path');
  assert.equal(fastPathResourcesMatch(fpCharTicked, { ...verifiedStub, issuedAt: Date.now() - 30_000 }), false, 'expired (>25s) token must invalidate fast path');
  assert.equal(fastPathResourcesMatch({ ...fpChar, indicted_at: new Date() }, verifiedStub), false, 'law stage change must invalidate fast path');

  // End-to-end HTTP test: passive cash + nerve tick between GET /v1/agent/turn and POST /v1/agent/act succeeds (no 409 stale_turn)
  await grantCash(whaleBoss.id, 300, { reason: 'racket:income' });
  await pool.query('UPDATE characters SET nerve = LEAST(100, nerve + 1) WHERE id=$1', [whaleBoss.id]);
  const actCharter = await call('POST', '/v1/agent/act', {
    token: whaleBoss.token,
    body: { turnId: whaleTurn.body.turnId, turnToken: whaleTurn.body.turnToken, actionId: charterAct.id },
  });
  assert.equal(actCharter.code, 200, `expected accrual-safe fast path to execute gang_charter without 409: ${JSON.stringify(actCharter.body)}`);
  assert.equal(actCharter.body.result?.ok, true);

  // ── 5. Car Conservation Checkpoint Migration + Economy Health Telemetry ──
  const cpCountFresh = Number((await pool.query("SELECT COUNT(*) n FROM invariant_checkpoints WHERE name='car conservation'")).rows[0].n);
  assert.equal(cpCountFresh, 0, 'fresh DB must have 0 car conservation checkpoint rows');

  const migSql = fs.readFileSync(new URL('../migrations/0005_car_conservation_checkpoint.sql', import.meta.url), 'utf8');
  const simClient = await pool.connect();
  try {
    await simClient.query('BEGIN');
    await simClient.query(
      "INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,'sedan','stock',0),($3,$2,'sedan','stock',0)",
      [crypto.randomUUID(), whaleBoss.id, crypto.randomUUID()],
    );
    await simClient.query(
      "INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'npc:car',0.5,'retire')",
      [crypto.randomUUID(), whaleBoss.id],
    );
    await simClient.query(migSql);
    const cpRow = (await simClient.query("SELECT baseline_drift, reason FROM invariant_checkpoints WHERE name='car conservation'")).rows[0];
    assert(cpRow, 'migration must insert car conservation checkpoint when historical pruning is evidenced');
    assert.equal(Number(cpRow.baseline_drift), 3, 'checkpoint baseline_drift must equal exact raw drift (2 held - (-1) = 3)');
  } finally {
    await simClient.query('ROLLBACK');
    simClient.release();
  }

  const mon = await runEconomyMonitor(pool);
  assert(mon.flowSummary, 'runEconomyMonitor must emit flowSummary');
  assert.equal(typeof mon.flowSummary.cashCredits, 'number');
  assert.equal(typeof mon.flowSummary.cashDebits, 'number');
  assert(Array.isArray(mon.flowSummary.topFaucets));
  assert(Array.isArray(mon.flowSummary.topSinks));

  const modUnauth = await call('GET', '/v1/mod/economy-health');
  assert(modUnauth.code === 401 || modUnauth.code === 403, `mod economy-health must reject unauth (${modUnauth.code})`);
  const modOk = await call('GET', '/v1/mod/economy-health', { headers: { 'x-mod-key': 'wave11-mod-key' } });
  assert.equal(modOk.code, 200, JSON.stringify(modOk.body));
  assert(modOk.body.window15m && modOk.body.window24h && Array.isArray(modOk.body.invariantCheckpoints), 'economy-health returns 15m/24h windows & checkpoints');

  // ── 6. Non-Lethal Turf Skirmishes, Overextended Hegemon Contest & Agent Parity ──
  // Assign 3 unfortified core districts to whaleGangId, backdated 36h so overextension triggers.
  const oldSeized = new Date(Date.now() - 36 * 3600 * 1000);
  await pool.query(
    `UPDATE districts
        SET holder_gang=$1, garrison=200000, seized_at=$2, contest_until=NULL
      WHERE id IN ('canal', 'docks', 'brick')`,
    [whaleGangId, oldSeized],
  );
  await pool.query('UPDATE districts SET garrison=120000 WHERE id=$1', ['canal']);
  const sweepRes = await sweepTurfPayrollAndCartels(pool, { force: true });
  assert(sweepRes.contestsOpened >= 1, `overextended 3-district hegemon must auto-open a 24h contest: ${JSON.stringify(sweepRes)}`);
  const canalRow = (await pool.query('SELECT contest_until, garrison FROM districts WHERE id=$1', ['canal'])).rows[0];
  assert(canalRow.contest_until && new Date(canalRow.contest_until).getTime() > Date.now(), 'weakest unfortified district (canal) must have active contest_until');

  // Challenger in rival family
  const rival = await mk('Turf Challenger', { agent: false });
  await setLevel(rival.id, 25);
  await grantCash(rival.id, 500_000);
  await pool.query('UPDATE characters SET energy=100, muscle=120, speed=120, cunning=120 WHERE id=$1', [rival.id]);
  await grantAmmo(rival.id, 35);
  const rGang = await call('POST', '/v1/gangs', {
    token: rival.token,
    body: { name: 'Red Hook Rebels', tag: 'RHR' },
  });
  assert.equal(rGang.code, 200, JSON.stringify(rGang.body));

  const treasBefore = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [whaleGangId])).rows[0].treasury);
  const cashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [rival.id])).rows[0].cash);
  const garBefore = Number((await pool.query('SELECT garrison FROM districts WHERE id=$1', ['canal'])).rows[0].garrison);

  // Forced WIN
  process.env.TURF_SKIRMISH_P = '1';
  const winSkirm = await call('POST', '/v1/districts/canal/skirmish', { token: rival.token });
  assert.equal(winSkirm.code, 200, JSON.stringify(winSkirm.body));
  assert.equal(winSkirm.body.op, 'turf_skirmish');
  assert.equal(winSkirm.body.won, true);
  assert(winSkirm.body.garrisonChipped >= TURF_SKIRMISH.GARRISON_CHIP_MIN, 'chipped garrison');
  assert(winSkirm.body.bounty >= TURF_SKIRMISH.BOUNTY_MIN && winSkirm.body.bounty <= TURF_SKIRMISH.BOUNTY_MAX, 'recycled bounty in [$5k,$25k]');
  assert.equal(winSkirm.body.momentumAdded, TURF_SKIRMISH.MOMENTUM_GAIN, '+8 turf momentum added on contested district');
  assert.equal(winSkirm.body.respect, TURF_SKIRMISH.RESPECT_WIN);

  const treasAfter = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [whaleGangId])).rows[0].treasury);
  const cashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [rival.id])).rows[0].cash);
  const garAfter = Number((await pool.query('SELECT garrison FROM districts WHERE id=$1', ['canal'])).rows[0].garrison);
  assert.equal(treasBefore - treasAfter, winSkirm.body.bounty, 'holder treasury debited by exact bounty');
  assert.equal(cashAfter - cashBefore, winSkirm.body.bounty, 'attacker cash credited by exact bounty');
  assert.equal(garBefore - garAfter, winSkirm.body.garrisonChipped, 'district garrison chipped accurately');

  // Cooldown enforced
  const cdRes = await call('POST', '/v1/districts/canal/skirmish', { token: rival.token });
  assert.equal(cdRes.code, 400);
  assert.equal(cdRes.body.error, 'cooldown');

  // Forced LOSS (non-lethal: 10m hospital, zero permadeath, +500 defender garrison)
  await pool.query('UPDATE characters SET skirmish_at=NULL, energy=100 WHERE id=$1', [rival.id]);
  process.env.TURF_SKIRMISH_P = '0';
  const lossSkirm = await call('POST', '/v1/districts/canal/skirmish', { token: rival.token });
  assert.equal(lossSkirm.code, 200, JSON.stringify(lossSkirm.body));
  assert.equal(lossSkirm.body.op, 'turf_skirmish');
  assert.equal(lossSkirm.body.won, false);
  assert.equal(lossSkirm.body.hospSeconds, TURF_SKIRMISH.HOSP_S);
  assert.equal(lossSkirm.body.garrisonFortified, TURF_SKIRMISH.DEF_FORTIFY);
  const rivalState = (await pool.query('SELECT alive, hosp_until FROM characters WHERE id=$1', [rival.id])).rows[0];
  assert.equal(rivalState.alive, true, 'turf skirmish loss must be non-lethal (zero permadeath)');
  assert(rivalState.hosp_until && new Date(rivalState.hosp_until).getTime() > Date.now() + 300_000, 'loss hospitalizes ~10m');
  const garAfterLoss = Number((await pool.query('SELECT garrison FROM districts WHERE id=$1', ['canal'])).rows[0].garrison);
  assert.equal(garAfterLoss - garAfter, TURF_SKIRMISH.DEF_FORTIFY, 'loss fortifies defender garrison by +500');

  // Agent Turn + Agent Act parity for turf_skirmish
  const skirmAgent = await mk('Skirmish Bot', { agent: true });
  await setLevel(skirmAgent.id, 25);
  await pool.query('UPDATE characters SET energy=100 WHERE id=$1', [skirmAgent.id]);
  await grantAmmo(skirmAgent.id, 25);
  process.env.TURF_SKIRMISH_P = '1';
  const sTurn = await call('GET', '/v1/agent/turn', { token: skirmAgent.token });
  assert.equal(sTurn.code, 200);
  const skirmAct = sTurn.body.actions.find((a) => a.kind === 'turf_skirmish');
  assert(skirmAct, 'Lv25 solo agent must be offered turf_skirmish action');
  assert.equal(skirmAct.id, 'turf:skirmish:canal', 'contested overextended district should be prioritized first');
  const sExec = await call('POST', '/v1/agent/act', {
    token: skirmAgent.token,
    body: { turnId: sTurn.body.turnId, turnToken: sTurn.body.turnToken, actionId: skirmAct.id },
  });
  assert.equal(sExec.code, 200, JSON.stringify(sExec.body));
  assert.equal(sExec.body.result?.op, 'turf_skirmish');
  assert.equal(sExec.body.result?.won, true);
  delete process.env.TURF_SKIRMISH_P;

  // ── 7. Live Public City Pulse (GET /v1/pulse) + UI Wiring ──
  const today = dayOf();
  const seed = dailyCaperSeedOf(today);
  await pool.query(
    `INSERT INTO daily_caper_runs
       (id, day, seed_code, account_id, character_id, character_name, is_agent, status, stop_index, score, finished_at)
     VALUES ($1,$2,$3,$4,$5,$6,true,'completed',3,4250,now())`,
    [crypto.randomUUID(), today, seed, skirmAgent.accountId, skirmAgent.id, skirmAgent.name],
  );
  const pulseRes = await call('GET', '/v1/pulse');
  assert.equal(pulseRes.code, 200, JSON.stringify(pulseRes.body));
  assert.equal(pulseRes.body.caper.seedCode, seed);
  assert.equal(pulseRes.body.caper.topAgent?.name, skirmAgent.name);
  assert.equal(pulseRes.body.caper.topAgent?.score, 4250);
  assert(String(pulseRes.body.caper.playUrl || '').startsWith('/?caperAuto=1&caper='), 'playUrl points to 1-click caperAuto drop-in');
  assert(pulseRes.body.cashAuction?.lotId, 'pulse includes live Black-Ledger auction');
  assert(pulseRes.body.marquee?.title, 'pulse includes Tonight Marquee');
  assert.equal(pulseRes.body.turfFlashpoint?.overextendedHegemon?.gangId, whaleGangId, 'pulse surfaces overextended hegemon');
  assert(Array.isArray(pulseRes.body.recentBlotter), 'pulse includes recentBlotter array');

  const arenaHtml = fs.readFileSync(new URL('../public/arena.html', import.meta.url), 'utf8');
  assert(arenaHtml.includes('/v1/pulse') && arenaHtml.includes('city-pulse-grid'), 'arena.html wires Live City Pulse strip');
  const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert(indexHtml.includes("body.op === 'turf_skirmish'"), 'index.html describe() handles turf_skirmish');

  // ── 8. Final §10.4 Zero-Drift Invariant Gate ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  const bad = inv.checks.filter((c) => !c.ok);
  assert.equal(inv.ok, true, `§10.4 drift detected: ${JSON.stringify(bad)}`);
  assert.equal(inv.checks.length, 51, `expected exact 51 §10.4 checks, got ${inv.checks.length}`);

  console.log('wave11-balance-perf-conflict-pulse: OK');
} finally {
  delete process.env.TURF_SKIRMISH_P;
  await app.close();
}
