import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildServer } from '../src/server.ts';
import {
  EXCHANGE,
  FAMILY_WAR,
  PACING,
  TURF_PAYROLL,
  TURF_SKIRMISH,
  flashpointOf,
  levelOf,
} from '../src/rules.ts';
import {
  poolOmrOf,
  windowCashForUnits,
  runExchangeInvariants,
} from '../src/exchange.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { sweepTurfPayrollAndCartels } from '../src/territory.ts';
import {
  CARTEL_WAR_TARGET_OPS,
  recordCartelWarOps,
  recordTurfMomentum,
  settleWars,
} from '../src/social/gangs.ts';
import { sweepNpcAggression } from '../src/npcwar.ts';
import { DEED_BENEFITS_MIN_LEVEL } from '../src/deedbenefits.ts';

process.env.OMERTA_TEST = '1';
process.env.JWT_SECRET = 'r4-f4-audit-secret';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.inject({ method, url, headers, payload: body });
  let parsed;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

// Track direct SQL seed grants so §10.4 ledger invariants reconcile with zero drift.
let seededCash = 0;
let seededOmr = 0;
let seededAmmo = 0;

const mk = async (name, { respect = PACING.LEVEL_DIVISOR * 25 * 25, cash = 0, ammo = 0, omr = 0 } = {}) => {
  const g = await call('POST', '/v1/auth/guest');
  assert.equal(g.code, 200, JSON.stringify(g.body));
  const token = g.body.token;
  const c = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const row = (await pool.query('SELECT account_id, cash, ammo FROM characters WHERE id=$1', [me.id])).rows[0];
  const baseCash = Number(row.cash || 0);
  const baseAmmo = Number(row.ammo || 0);
  const addCash = Math.max(0, cash - baseCash);
  const addAmmo = Math.max(0, ammo - baseAmmo);
  await pool.query(
    'UPDATE characters SET respect=$2, cash=cash+$3, ammo=ammo+$4, energy=100, nerve=100, muscle=120, speed=120, cunning=120 WHERE id=$1',
    [me.id, respect, addCash, addAmmo],
  );
  if (addCash > 0) {
    seededCash += addCash;
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',$4,'crime:pick')",
      [`seed-c-${me.id}`, me.id, row.account_id, addCash],
    );
  }
  if (addAmmo > 0) {
    seededAmmo += addAmmo;
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'ammo',$4,'ammo:buy')",
      [`seed-a-${me.id}`, me.id, row.account_id, addAmmo],
    );
  }
  if (omr > 0) {
    seededOmr += omr;
    await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [row.account_id, omr]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,NULL,$2,'omr',$3,'prize:omr')",
      [`seed-o-${me.id}`, row.account_id, omr],
    );
  }
  return { id: me.id, accountId: row.account_id, token, name };
};

const foundGang = async (boss, name, tag, tribCash = 0, tribOmr = 0) => {
  const r = await call('POST', '/v1/gangs', { token: boss.token, body: { name, tag } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const gangId = r.body.gangId;
  if (tribCash > 0) {
    const t = await call('POST', '/v1/gangs/tribute', { token: boss.token, body: { amount: tribCash } });
    assert.equal(t.code, 200, JSON.stringify(t.body));
  }
  if (tribOmr > 0) {
    const t = await call('POST', '/v1/gangs/tribute/omr', { token: boss.token, body: { amount: tribOmr } });
    assert.equal(t.code, 200, JSON.stringify(t.body));
  }
  return gangId;
};

try {
  // Fund the exchange till via street_tax -> exchange_pool (zero-drift backing)
  await pool.query('UPDATE exchange_pool SET balance=500000, lifetime_funded=500000 WHERE id=1');

  // ════════════════════════════════════════════════════════════════════════
  // 1. R4-H3-001: NPC-Family Mole-Underboss Immunity across F4 Owned Routes
  // ════════════════════════════════════════════════════════════════════════
  {
    const npcHost = await mk('F4 NpcHost', { cash: 3_000_000, omr: 100 });
    const mole = await mk('F4 MolePlayer', { cash: 500_000, ammo: 100 });
    const outpostHolder = await mk('F4 OutpostBoss', { cash: 500_000 });
    const holderGang = await foundGang(outpostHolder, 'Frontier Guard', 'FRG', 100_000);
    const npcGang = await foundGang(npcHost, 'Moretti NPC', 'MNP', 1_000_000, 50);

    // Seed NPC ammo_bank cleanly through ledger-neutral direct test balance (record ammo ledger so §10.4 stays 0-drift)
    await pool.query('UPDATE gangs SET npc_flag=true, ammo_bank=500 WHERE id=$1', [npcGang]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason, counterparty) VALUES ($1,NULL,NULL,'ammo',500,'family:foundry',$2)",
      [`seed-gang-ammo-${npcGang}`, npcGang],
    );
    // Seed a player-held world outpost (kryl) and an NPC-held outpost (dockrats)
    await pool.query(
      `INSERT INTO world_npcs (npc_id, strength, strength_at, held_by_gang, held_since, garrison, tribute_at)
       VALUES ('kryl', 50000, now(), $1, now(), 50000, now())
       ON CONFLICT (npc_id) DO UPDATE SET held_by_gang=$1, garrison=50000, tribute_at=now()`,
      [holderGang],
    );
    await pool.query(
      `INSERT INTO world_npcs (npc_id, strength, strength_at, held_by_gang, held_since, garrison, tribute_at)
       VALUES ('dockrats', 50000, now(), $1, now(), 50000, now())
       ON CONFLICT (npc_id) DO UPDATE SET held_by_gang=$1, garrison=50000, tribute_at=now()`,
      [npcGang],
    );

    assert.equal((await call('POST', `/v1/gangs/${npcGang}/join`, { token: mole.token })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/promote', {
      token: mole.token,
      body: { characterId: mole.id, role: 'underboss' },
    })).code, 200);

    for (const [method, url, body] of [
      ['POST', '/v1/gangs/armory/draw', { rounds: 50 }],
      ['POST', '/v1/gangs/stipend', { characterId: mole.id, amount: 10 }],
      ['POST', '/v1/world/kryl/invade', {}],
      ['POST', '/v1/world/dockrats/reinforce', { amount: 50_000 }],
      ['POST', '/v1/megaproject/treasury', { amount: 100_000 }],
      ['POST', '/v1/npcfamily/collect', {}],
    ]) {
      const r = await call(method, url, { token: mole.token, body });
      assert.equal(r.code, 400, `R4-H3-001 ${method} ${url} must return 400, got ${r.code} ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, 'npc', `R4-H3-001 ${method} ${url} must return error:'npc', got ${JSON.stringify(r.body)}`);
    }

    // verifiedLiveGang excludes npc_flag: mole routing an unheld world cartel does NOT claim it for npcGang
    await pool.query(
      `INSERT INTO world_npcs (npc_id, strength, strength_at, held_by_gang, garrison)
       VALUES ('zappa', 100, now(), NULL, 0)
       ON CONFLICT (npc_id) DO UPDATE SET strength=100, strength_at=now(), held_by_gang=NULL, garrison=0`,
    );
    const prevWorldP = process.env.WORLD_RAID_P;
    process.env.WORLD_RAID_P = '1';
    try {
      const rWorld = await call('POST', '/v1/world/zappa/raid', { token: mole.token });
      assert.equal(rWorld.code, 200, JSON.stringify(rWorld.body));
      const wRow = (await pool.query("SELECT held_by_gang FROM world_npcs WHERE npc_id='zappa'")).rows[0];
      assert.equal(wRow.held_by_gang, null, 'R4-H3-001: mole in NPC family cannot claim frontier outpost for NPC family');
      const gDmg = Number((await pool.query('SELECT season_cartel_damage FROM gangs WHERE id=$1', [npcGang])).rows[0].season_cartel_damage || 0);
      assert.equal(gDmg, 0, 'R4-H3-001: mole raid does not credit season_cartel_damage to NPC family');
    } finally {
      if (prevWorldP === undefined) delete process.env.WORLD_RAID_P; else process.env.WORLD_RAID_P = prevWorldP;
    }

    // raidFamily excludes npc_flag membership: mole routing another NPC family does NOT make it a vassal of npcGang
    const otherNpcHost = await mk('F4 OtherNpc', { cash: 200_000 });
    const otherNpcGang = await foundGang(otherNpcHost, 'Rival NPC Clan', 'RNC');
    await pool.query('UPDATE gangs SET npc_flag=true, war_pool=500, war_pool_at=now(), held_by_gang=NULL WHERE id=$1', [otherNpcGang]);
    const prevFamP = process.env.FAMILY_RAID_P;
    const prevCounter = process.env.FAMILY_COUNTER;
    process.env.FAMILY_RAID_P = '1';
    process.env.FAMILY_COUNTER = 'off';
    try {
      const rFam = await call('POST', `/v1/npcfamily/${otherNpcGang}/raid`, { token: mole.token });
      assert.equal(rFam.code, 200, JSON.stringify(rFam.body));
      assert.equal(rFam.body.conquered, false, 'R4-H3-001: mole in NPC family cannot conquer vassals for NPC family');
      const targetRow = (await pool.query('SELECT held_by_gang FROM gangs WHERE id=$1', [otherNpcGang])).rows[0];
      assert.equal(targetRow.held_by_gang, null, 'R4-H3-001: target NPC family stays unheld');
    } finally {
      if (prevFamP === undefined) delete process.env.FAMILY_RAID_P; else process.env.FAMILY_RAID_P = prevFamP;
      if (prevCounter === undefined) delete process.env.FAMILY_COUNTER; else process.env.FAMILY_COUNTER = prevCounter;
    }

    await pool.query("UPDATE world_npcs SET held_by_gang=NULL, garrison=0 WHERE npc_id IN ('kryl','dockrats')");
    await call('POST', '/v1/gangs/leave', { token: mole.token });
    await call('POST', '/v1/gangs/leave', { token: npcHost.token });
    await call('POST', '/v1/gangs/leave', { token: otherNpcHost.token });
    await call('POST', '/v1/gangs/leave', { token: outpostHolder.token });
    console.log('✓ R4-H3-001 verified (NPC mole shield on armory, stipend, world, megaproject, npcwar)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 2. R4-H3-002: verifiedLiveGang uses FOR NO KEY UPDATE (no FOR SHARE upgrade deadlock)
  // ════════════════════════════════════════════════════════════════════════
  {
    const worldSrc = fs.readFileSync('src/world.ts', 'utf8');
    const vlgMatch = worldSrc.match(/async function verifiedLiveGang[\s\S]*?return row \?/);
    assert.ok(vlgMatch, 'verifiedLiveGang found in src/world.ts');
    assert.match(vlgMatch[0], /FOR NO KEY UPDATE OF g/, 'R4-H3-002: verifiedLiveGang locks gangs FOR NO KEY UPDATE OF g');
    assert.ok(!vlgMatch[0].includes('FOR SHARE OF g'), 'R4-H3-002: FOR SHARE OF g removed from verifiedLiveGang');

    const b = await mk('F4 RaidBoss', { cash: 200_000, ammo: 100 });
    const m = await mk('F4 RaidMate', { cash: 50_000, ammo: 100 });
    const gId = await foundGang(b, 'Cartel Hunters', 'CHU');
    assert.equal((await call('POST', `/v1/gangs/${gId}/join`, { token: m.token })).code, 200);
    await pool.query("UPDATE world_npcs SET strength=200000, strength_at=now(), held_by_gang=NULL WHERE npc_id IN ('zappa','dockrats')");
    const prevP = process.env.WORLD_RAID_P;
    process.env.WORLD_RAID_P = '1';
    try {
      const [r1, r2] = await Promise.all([
        call('POST', '/v1/world/zappa/raid', { token: b.token }),
        call('POST', '/v1/world/dockrats/raid', { token: m.token }),
      ]);
      assert.equal(r1.code, 200, JSON.stringify(r1.body));
      assert.equal(r2.code, 200, JSON.stringify(r2.body));
      const dmg = Number((await pool.query('SELECT season_cartel_damage FROM gangs WHERE id=$1', [gId])).rows[0].season_cartel_damage || 0);
      assert.equal(dmg, r1.body.loot + r2.body.loot, 'R4-H3-002: concurrent same-family raids both commit damage cleanly');
    } finally {
      if (prevP === undefined) delete process.env.WORLD_RAID_P; else process.env.WORLD_RAID_P = prevP;
    }
    await call('POST', '/v1/gangs/leave', { token: m.token });
    await call('POST', '/v1/gangs/leave', { token: b.token });
    console.log('✓ R4-H3-002 verified (FOR NO KEY UPDATE OF g + concurrent cartel raids)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 3. R4-H3-003: settleContest / stakeClaim / seizeDistrict sorted gangs locking
  // ════════════════════════════════════════════════════════════════════════
  {
    const gangsSrc = fs.readFileSync('src/social/gangs.ts', 'utf8');
    const scMatch = gangsSrc.match(/export async function settleContest[\s\S]*?const live = new Map/);
    assert.ok(scMatch, 'settleContest found');
    assert.match(scMatch[0], /d\.holder_gang/, 'R4-H3-003: settleContest includes d.holder_gang in gangIdsToLock');
    assert.match(scMatch[0], /opts\?\.extraGangIds/, 'R4-H3-003: settleContest includes opts.extraGangIds in gangIdsToLock');

    const bHold = await mk('F4 HoldBoss', { cash: 1_500_000 });
    const bWin = await mk('F4 WinBoss', { cash: 2_000_000 });
    const bLate = await mk('F4 LateBoss', { cash: 2_500_000 });
    const gHold = await foundGang(bHold, 'Hold Family', 'HLD', 1_000_000);
    const gWin = await foundGang(bWin, 'Win Family', 'WIN', 1_500_000);
    const gLate = await foundGang(bLate, 'Late Family', 'LAT', 2_000_000);

    // gHold holds 2 districts (canal + brick) with turf_payroll_at set; places NO defensive bid on canal.
    await pool.query("UPDATE districts SET holder_gang=$1, garrison=350000, contest_until=NULL WHERE id IN ('canal','brick')", [gHold]);
    await pool.query('UPDATE gangs SET turf_payroll_at=now() WHERE id=$1', [gHold]);

    // gWin stakes a claim on canal, then contest expires
    const st = await call('POST', '/v1/districts/canal/claim', { token: bWin.token, body: { amount: 600_000 } });
    assert.equal(st.code, 200, JSON.stringify(st.body));
    await pool.query("UPDATE districts SET contest_until = now() - interval '5 minutes' WHERE id='canal'");

    // gLate calls stakeClaim on canal -> triggers inline settleContest with extraGangIds:[gLate], transfers canal to gWin, clears gHold.turf_payroll_at!
    const lateClaim = await call('POST', '/v1/districts/canal/claim', { token: bLate.token, body: { amount: 1_800_000 } });
    assert.equal(lateClaim.code, 200, JSON.stringify(lateClaim.body));
    const canalRow = (await pool.query("SELECT holder_gang FROM districts WHERE id='canal'")).rows[0];
    assert.equal(canalRow.holder_gang, gWin, 'R4-H3-003: expired contest settled cleanly to gWin');
    const holdPayroll = (await pool.query('SELECT turf_payroll_at FROM gangs WHERE id=$1', [gHold])).rows[0].turf_payroll_at;
    assert.equal(holdPayroll, null, 'R4-H3-003: oldHolder turf_payroll_at cleared after dropping below MIN_DISTRICTS');

    // Resolve gLate's contest so district_bids is clean for §10.4
    await pool.query("UPDATE districts SET contest_until = now() - interval '1 minute' WHERE id='canal'");
    const { resolveContest } = await import('../src/social/gangs.ts');
    await resolveContest(pool, 'canal');
    await pool.query("UPDATE districts SET holder_gang=NULL, garrison=0, contest_until=NULL WHERE id IN ('canal','brick')");
    await call('POST', '/v1/gangs/leave', { token: bHold.token });
    await call('POST', '/v1/gangs/leave', { token: bWin.token });
    await call('POST', '/v1/gangs/leave', { token: bLate.token });
    console.log('✓ R4-H3-003 verified (settleContest sorted holder_gang + extraGangIds locking)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 4. R4-H3-004: Unsettled won Cartel Proxy War protected + settled flag accurate
  // ════════════════════════════════════════════════════════════════════════
  {
    const bossB = await mk('F4 CartelBossB', { cash: 1_500_000 });
    const mvpB = await mk('F4 CartelMvpB', { cash: 100_000 });
    const bossA = await mk('F4 RivalBossA', { cash: 1_500_000 });
    const gB = await foundGang(bossB, 'Cartel Victor B', 'CVB', 1_000_000);
    const gA = await foundGang(bossA, 'Cartel Grief A', 'CGA', 1_000_000);
    assert.equal((await call('POST', `/v1/gangs/${gB}/join`, { token: mvpB.token })).code, 200);

    const startCw = await call('POST', '/v1/gangs/war/cartel', { token: bossB.token, body: { factionId: 'los_muertos' } });
    assert.equal(startCw.code, 200, JSON.stringify(startCw.body));
    const cwId = startCw.body.warId;

    // Give mvpB 23 ops contribution (MVP), and push war to 23/25 ops
    await pool.query(
      'INSERT INTO family_war_contributions (war_id, gang_id, character_id, points) VALUES ($1,$2,$3,23)',
      [cwId, gB, mvpB.id],
    );
    await pool.query('UPDATE gangs SET cartel_war_ops=23 WHERE id=$1', [gB]);

    // Simulate non-prelocked recordCartelWarOps pushing ops to 26 >= 25 -> deferred settlement!
    const cDef = await pool.connect();
    let recRes;
    try {
      await cDef.query('BEGIN');
      recRes = await recordCartelWarOps(cDef, gB, 3, bossB.id, null, null);
      await cDef.query('COMMIT');
    } finally {
      cDef.release();
    }
    assert.equal(recRes.settled, false, 'R4-H3-004: remote MVP defers settlement');
    assert.equal(recRes.won, true, 'R4-H3-004: deferred cartel war still reports won:true');

    // Rival Family A tries to declare war on Family B before settleWars -> MUST BE BLOCKED with war_settling!
    const griefDecl = await call('POST', `/v1/gangs/war/${gB}`, { token: bossA.token, body: {} });
    assert.equal(griefDecl.code, 400, `R4-H3-004 rival declareWar must block unsettled cartel war: ${JSON.stringify(griefDecl.body)}`);
    assert.equal(griefDecl.body.error, 'war_settling');

    // Family B tries to start a second Cartel War before settleWars -> MUST BE BLOCKED (no 24h cooldown bypass!)
    const bypassCw = await call('POST', '/v1/gangs/war/cartel', { token: bossB.token, body: { factionId: 'vory_bratva' } });
    assert.equal(bypassCw.code, 400);
    assert.equal(bypassCw.body.error, 'war_settling', 'R4-H3-004: cannot bypass 24h cooldown via unsettled cartel war');

    // Family B tries to declare PvP war on Family A while its own won Cartel War is unsettled -> BLOCKED!
    const selfOverwrite = await call('POST', `/v1/gangs/war/${gA}`, { token: bossB.token, body: {} });
    assert.equal(selfOverwrite.code, 400);
    assert.equal(selfOverwrite.body.error, 'war_settling');

    // Verify contributions were NOT wiped, and settleWars grants mvpB +1 Steel & +6 Prestige + sets 24h cooldown
    const prePrestige = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [mvpB.accountId])).rows[0].prestige || 0);
    const preShip = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [mvpB.id])).rows[0].shipment || 0);
    const sw = await settleWars(pool);
    assert(sw.settled >= 1, 'R4-H3-004: settleWars resolves deferred won cartel war');
    const postPrestige = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [mvpB.accountId])).rows[0].prestige || 0);
    const postShip = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [mvpB.id])).rows[0].shipment || 0);
    assert.equal(postPrestige, prePrestige + 6, 'R4-H3-004: MVP receives +6 prestige on settlement');
    assert.equal(postShip, preShip + 1, 'R4-H3-004: MVP receives +1 Cut Swiss Steel on settlement');

    const cdBlocked = await call('POST', '/v1/gangs/war/cartel', { token: bossB.token, body: { factionId: 'vory_bratva' } });
    assert.equal(cdBlocked.code, 400);
    assert.equal(cdBlocked.body.error, 'cooldown', 'R4-H3-004: 24h cooldown enforced after cartel war settles');

    // Also verify executeCartelWarAction static fix `Boolean(cartelSettled?.settled)`
    const gangsSrc = fs.readFileSync('src/social/gangs.ts', 'utf8');
    assert.match(gangsSrc, /settled:\s*Boolean\(cartelSettled\?\.settled\)/, 'R4-H3-004: executeCartelWarAction reports Boolean(cartelSettled?.settled)');

    await call('POST', '/v1/gangs/leave', { token: mvpB.token });
    await call('POST', '/v1/gangs/leave', { token: bossB.token });
    await call('POST', '/v1/gangs/leave', { token: bossA.token });
    console.log('✓ R4-H3-004 verified (deferred won cartel war shielded + cooldown + settled flag)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 5. R4-H3-005: War & Cartel War MVP prestige survives persistAccount
  // ════════════════════════════════════════════════════════════════════════
  {
    const mvp = await mk('F4 PrestigeMvp', { cash: 2_000_000, omr: 10 });
    const rival = await mk('F4 PrestigeRival', { cash: 1_500_000 });
    const gMvp = await foundGang(mvp, 'Prestige Squad', 'PRS', 1_200_000);
    const gRiv = await foundGang(rival, 'Prestige Foil', 'PRF', 600_000);

    // 5a: Cartel War MVP with matured unbonding forcing persistAccount to write acct
    const cw = await call('POST', '/v1/gangs/war/cartel', { token: mvp.token, body: { factionId: 'los_muertos' } });
    assert.equal(cw.code, 200, JSON.stringify(cw.body));
    await pool.query('UPDATE gangs SET cartel_war_ops=$2 WHERE id=$1', [gMvp, CARTEL_WAR_TARGET_OPS - 2]);
    // Set prestige=20 and matured unbonding=5 (transfer from omr -> unbonding so §10.4 $OMR stays conserved!)
    await pool.query(
      "UPDATE account_persistent SET prestige=20, omr=omr-5, unbonding=unbonding+5, unbond_at=now() - interval '1 hour' WHERE account_id=$1",
      [mvp.accountId],
    );
    const actRes = await call('POST', '/v1/gangs/war/action', { token: mvp.token, body: { actionId: 'precinct_tipoff' } });
    assert.equal(actRes.code, 200, JSON.stringify(actRes.body));
    assert.equal(actRes.body.cartelWar.settled, true);
    const acctAfterCw = (await pool.query('SELECT prestige, unbonding FROM account_persistent WHERE account_id=$1', [mvp.accountId])).rows[0];
    assert.equal(Number(acctAfterCw.unbonding), 0, 'unbonding matured during withCharacter (confirming persistAccount fired)');
    assert.equal(Number(acctAfterCw.prestige), 26, 'R4-H3-005: Cartel War MVP +6 prestige NOT clobbered by persistAccount');

    // 5b: PvP War MVP settled inline via POST /v1/gangs/tribute with matured unbonding
    const dw = await call('POST', `/v1/gangs/war/${gRiv}`, { token: mvp.token, body: {} });
    assert.equal(dw.code, 200, JSON.stringify(dw.body));
    await pool.query(
      "UPDATE gangs SET war_score_us=5, war_score_them=0, war_until=now() - interval '2 minutes' WHERE id=$1",
      [gMvp],
    );
    await pool.query(
      "UPDATE gangs SET war_score_us=0, war_score_them=5, war_until=now() - interval '2 minutes' WHERE id=$1",
      [gRiv],
    );
    await pool.query(
      "UPDATE account_persistent SET omr=omr-5, unbonding=unbonding+5, unbond_at=now() - interval '1 hour' WHERE account_id=$1",
      [mvp.accountId],
    );
    const tribRes = await call('POST', '/v1/gangs/tribute', { token: mvp.token, body: { amount: 5000 } });
    assert.equal(tribRes.code, 200, JSON.stringify(tribRes.body));
    const acctAfterPvp = (await pool.query('SELECT prestige, unbonding FROM account_persistent WHERE account_id=$1', [mvp.accountId])).rows[0];
    assert.equal(Number(acctAfterPvp.unbonding), 0, 'unbonding matured during tribute (confirming persistAccount fired)');
    assert.equal(Number(acctAfterPvp.prestige), 36, 'R4-H3-005: PvP War MVP +10 prestige NOT clobbered by persistAccount');

    await call('POST', '/v1/gangs/leave', { token: mvp.token });
    await call('POST', '/v1/gangs/leave', { token: rival.token });
    console.log('✓ R4-H3-005 verified (Cartel & PvP War MVP prestige preserved across persistAccount)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 6. R4-H3-007: sweepTurfPayrollAndCartels preserves expired contests & avoids double-open
  // ════════════════════════════════════════════════════════════════════════
  {
    const heg = await mk('F4 HegemonBoss', { cash: 200_000 });
    const bidBoss = await mk('F4 BidBoss', { cash: 1_000_000 });
    const gHeg = await foundGang(heg, 'Hegemon Fam', 'HEG', 0);
    const gBid = await foundGang(bidBoss, 'Bidder Fam', 'BID', 600_000);

    // 6a: Expired contest with unsettled bid must NOT be extended by 24h
    const oldSeized = new Date(Date.now() - 36 * 3600 * 1000);
    await pool.query(
      `UPDATE districts SET holder_gang=$1, garrison=15000, seized_at=$2, contest_until=NULL WHERE id IN ('canal','docks','brick')`,
      [gHeg, oldSeized],
    );
    await pool.query("UPDATE districts SET garrison=200000 WHERE id IN ('docks','brick')");
    const expiredAt = new Date(Date.now() - 600_000);
    await pool.query("UPDATE districts SET contest_until=$1 WHERE id='canal'", [expiredAt]);
    await pool.query(
      "INSERT INTO district_bids (district_id, gang_id, amount, at) VALUES ('canal', $1, 500000, now())",
      [gBid],
    );
    await sweepTurfPayrollAndCartels(pool, { force: true });
    const canalAfter = (await pool.query("SELECT contest_until FROM districts WHERE id='canal'")).rows[0];
    assert(
      new Date(canalAfter.contest_until).getTime() <= Date.now(),
      'R4-H3-007: expired contest with unsettled bid MUST NOT be extended by 24h',
    );
    await pool.query("DELETE FROM district_bids WHERE district_id='canal'");

    // 6b: Delinquent 3-district hegemon with canal=15k, brick=200k, docks=200k opens canal once (delinquent) + brick once (overextended)
    await pool.query("DELETE FROM notifications WHERE character_id=$1 AND type='turf_overextended_contest'", [heg.id]);
    await pool.query(
      `UPDATE districts SET holder_gang=$1, garrison=200000, seized_at=$2, contest_until=NULL WHERE id IN ('canal','docks','brick')`,
      [gHeg, oldSeized],
    );
    await pool.query("UPDATE districts SET garrison=15000 WHERE id='canal'");
    const sw2 = await sweepTurfPayrollAndCartels(pool, { force: true });
    assert.equal(sw2.contestsOpened, 2, `R4-H3-007: delinquent opens canal (1) + overextended opens next unfortified district (1) = 2, got ${sw2.contestsOpened}`);
    const openDists = (await pool.query(
      "SELECT id FROM districts WHERE id IN ('canal','docks','brick') AND contest_until IS NOT NULL AND contest_until > now() ORDER BY id",
    )).rows.map((r) => r.id);
    assert.deepEqual(openDists, ['brick', 'canal'], 'R4-H3-007: two distinct districts opened (no double-open on canal)');
    const overNotifs = (await pool.query(
      "SELECT payload FROM notifications WHERE character_id=$1 AND type='turf_overextended_contest'",
      [heg.id],
    )).rows;
    assert.equal(overNotifs.length, 1, 'R4-H3-007: exactly one turf_overextended_contest notification');
    assert.equal(JSON.parse(overNotifs[0].payload).district, 'brick');

    await pool.query("UPDATE districts SET holder_gang=NULL, garrison=0, contest_until=NULL WHERE id IN ('canal','docks','brick')");
    await call('POST', '/v1/gangs/leave', { token: heg.token });
    await call('POST', '/v1/gangs/leave', { token: bidBoss.token });
    console.log('✓ R4-H3-007 verified (expired bids preserved + no stale heldRows double-open)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 7. R4-H3-008: sweepNpcAggression open branch locks gangs FOR UPDATE before INSERT
  // ════════════════════════════════════════════════════════════════════════
  {
    const npcSrc = fs.readFileSync('src/npcwar.ts', 'utf8');
    const openIdx = npcSrc.indexOf('const pairIds = [String(npc.id), String(tgt.id)].sort()');
    const lockIdx = npcSrc.indexOf('FROM gangs WHERE id=$1 FOR UPDATE', openIdx);
    const updIdx = npcSrc.indexOf('UPDATE gangs SET npc_aggro_until=$2 WHERE id=$1', openIdx);
    const insIdx = npcSrc.indexOf('INSERT INTO npc_aggression (npc_gang, target_gang', openIdx);
    assert(openIdx > 0 && lockIdx > openIdx && updIdx > lockIdx && insIdx > updIdx,
      'R4-H3-008: sweepNpcAggression locks sorted gangs FOR UPDATE -> UPDATE gangs -> INSERT npc_aggression');

    const res = await sweepNpcAggression(pool);
    assert.equal(typeof res.opened, 'number');
    console.log('✓ R4-H3-008 verified (sweepNpcAggression canonical gangs -> npc_aggression lock order)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 8. R4-H3-009: SAVEPOINT protection & canonical gangCounts sort
  // ════════════════════════════════════════════════════════════════════════
  {
    const fpSrc = fs.readFileSync('src/flashpoints.ts', 'utf8');
    assert.match(fpSrc, /SAVEPOINT fp_tactical_pity/, 'R4-H3-009: character_tactical_state upsert wrapped in SAVEPOINT');
    assert.match(fpSrc, /SAVEPOINT fp_war_pts/, 'R4-H3-009: recordInfrastructureWarPoints wrapped in SAVEPOINT');
    assert.match(fpSrc, /SAVEPOINT fp_gm_lookup/, 'R4-H3-009: gang_members lookup wrapped in SAVEPOINT');
    assert.ok(!fpSrc.includes('.catch(() => { /* tactical'), 'R4-H3-009: no unsaved .catch() on tactical insert');
    assert.match(fpSrc, /warUpdates\.sort/, 'R4-H3-009: warUpdates sorted canonically by pairId/gangId');

    const gangsSrc = fs.readFileSync('src/social/gangs.ts', 'utf8');
    assert.match(gangsSrc, /SAVEPOINT turf_momentum/, 'R4-H3-009: recordTurfMomentum wrapped in SAVEPOINT');

    // Live transaction sanity check: recordTurfMomentum inside active tx leaves tx healthy
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      const m = await recordTurfMomentum(tx, 'nonexistent-gang', 'nonexistent-district', 5);
      assert.equal(m, 0);
      const okRow = (await tx.query('SELECT 1 AS alive')).rows[0];
      assert.equal(Number(okRow.alive), 1, 'R4-H3-009: enclosing PG transaction remains usable (no 25P02)');
      await tx.query('ROLLBACK');
    } finally {
      tx.release();
    }
    console.log('✓ R4-H3-009 verified (SAVEPOINTs in flashpoints & gangs + canonical warUpdates sort)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 9. R4-H3-010, R4-H4-012, R4-H10-010: Strict numeric input validation
  // ════════════════════════════════════════════════════════════════════════
  {
    const boss1 = await mk('F4 ValBoss1', { cash: 2_000_000, omr: 100 });
    const boss2 = await mk('F4 ValBoss2', { cash: 2_000_000 });
    const buyer = await mk('F4 ValBuyer', { cash: 1_000_000 });
    const g1 = await foundGang(boss1, 'Strict One', 'ST1', 1_000_000, 40);
    const g2 = await foundGang(boss2, 'Strict Two', 'ST2', 1_000_000);

    // 9a: issueWarBond rejects booleans/floats/arrays
    for (const badBody of [
      { principal: true },
      { principal: 50_000.9 },
      { principal: [50_000] },
      { principal: 50_000, yieldBps: true },
      { principal: 50_000, yieldBps: 2000.5 },
      { principal: 50_000, revShareBps: [1500] },
    ]) {
      const r = await call('POST', '/v1/gangs/bonds', { token: boss1.token, body: badBody });
      assert.equal(r.code, 400, `issueWarBond must reject ${JSON.stringify(badBody)}, got ${r.code}`);
    }
    const okBond = await call('POST', '/v1/gangs/bonds', { token: boss1.token, body: { principal: 50_000 } });
    assert.equal(okBond.code, 200, JSON.stringify(okBond.body));
    const bondId = okBond.body.bondId;
    assert.equal((await call('POST', `/v1/gangs/bonds/${bondId}/buy`, { token: buyer.token })).code, 200);

    // 9b: repayWarBond rejects true, 1000.5, [1000], [] while preserving full payoff on omitted/'all'
    for (const badAmt of [true, false, 1000.5, [1000], []]) {
      const r = await call('POST', `/v1/gangs/bonds/${bondId}/repay`, { token: boss1.token, body: { amount: badAmt } });
      assert.equal(r.code, 400, `repayWarBond must reject ${JSON.stringify(badAmt)}, got ${r.code}`);
      assert.equal(r.body.error, 'amount');
    }
    const fullRepay = await call('POST', `/v1/gangs/bonds/${bondId}/repay`, { token: boss1.token, body: { amount: 'all' } });
    assert.equal(fullRepay.code, 200, JSON.stringify(fullRepay.body));
    assert.equal(fullRepay.body.status, 'repaid');

    // 9c: donateGangMaterial & forgeGangAmmo reject booleans/floats/arrays
    for (const badQty of [true, false, 1.5, [1], '']) {
      const rDon = await call('POST', '/v1/gangs/locker/donate', {
        token: boss1.token,
        body: { templateId: 'mat:scrap_steel', qty: badQty },
      });
      assert.equal(rDon.code, 400, `donateGangMaterial must reject ${JSON.stringify(badQty)}`);
      assert.equal(rDon.body.error, 'qty');

      const rForge = await call('POST', '/v1/gangs/locker/forge-ammo', {
        token: boss1.token,
        body: { steelQty: badQty },
      });
      assert.equal(rForge.code, 400, `forgeGangAmmo must reject ${JSON.stringify(badQty)}`);
      assert.equal(rForge.body.error, 'qty');
    }

    // 9d: proposeOrAcceptWarTruce rejects booleans/empty/arrays/floats while null/omitted -> 0
    assert.equal((await call('POST', `/v1/gangs/war/${g2}`, { token: boss1.token, body: {} })).code, 200);
    for (const badBps of [true, false, '', [], [100], 100.5]) {
      const rTruce = await call('POST', '/v1/gangs/war/truce', {
        token: boss1.token,
        body: { action: 'propose', reparationsBps: badBps },
      });
      assert.equal(rTruce.code, 400, `war/truce must reject reparationsBps=${JSON.stringify(badBps)}, got ${rTruce.code}`);
      assert.equal(rTruce.body.error, 'bad_request');
    }
    const okTruce = await call('POST', '/v1/gangs/war/truce', {
      token: boss1.token,
      body: { action: 'propose', reparationsBps: null },
    });
    assert.equal(okTruce.code, 200, JSON.stringify(okTruce.body));
    assert.equal(okTruce.body.reparationsBps, 0);
    assert.equal((await call('POST', '/v1/gangs/war/truce', { token: boss2.token, body: { action: 'accept' } })).code, 200);

    // 9e: contributeCoalitionTurf rejects floats/booleans/arrays
    for (const badAmt of [true, 10_000.9, [10_000], '']) {
      const rCoal = await call('POST', '/v1/districts/docks/coalition-contribute', {
        token: boss1.token,
        body: { amount: badAmt },
      });
      assert.equal(rCoal.code, 400, `coalition-contribute must reject ${JSON.stringify(badAmt)}`);
      assert.equal(rCoal.body.error, 'amount');
    }

    // 9f: reinforceOutpost (R4-H3-010 & R4-H10-010) rejects floats/booleans/arrays
    await pool.query(
      `INSERT INTO world_npcs (npc_id, strength, strength_at, held_by_gang, held_since, garrison, tribute_at)
       VALUES ('kryl', 50000, now(), $1, now(), 50000, now())
       ON CONFLICT (npc_id) DO UPDATE SET held_by_gang=$1, garrison=50000`,
      [g1],
    );
    for (const badAmt of [true, false, 50_000.9, [50_000], {}, '']) {
      const rReinf = await call('POST', '/v1/world/kryl/reinforce', {
        token: boss1.token,
        body: { amount: badAmt },
      });
      assert.equal(rReinf.code, 400, `reinforceOutpost must reject ${JSON.stringify(badAmt)}, got ${rReinf.code}`);
      assert.equal(rReinf.body.error, 'amount');
    }
    await pool.query("UPDATE world_npcs SET held_by_gang=NULL, garrison=0 WHERE npc_id='kryl'");

    // 9g: redeemGangStipend & redeem (R4-H4-012) reject booleans/arrays/objects while allowing valid decimals
    for (const badOmr of [true, false, [10], [], {}, '']) {
      const rStip = await call('POST', '/v1/gangs/stipend', {
        token: boss1.token,
        body: { characterId: boss1.id, amount: badOmr },
      });
      assert.equal(rStip.code, 400, `redeemGangStipend must reject ${JSON.stringify(badOmr)}, got ${rStip.code}`);
      assert.equal(rStip.body.error, 'amount');

      const rRed = await call('POST', '/v1/window/redeem', {
        token: boss1.token,
        body: { amount: badOmr },
      });
      assert.equal(rRed.code, 400, `window/redeem must reject ${JSON.stringify(badOmr)}, got ${rRed.code}`);
      assert.equal(rRed.body.error, 'amount');
    }
    const okStip = await call('POST', '/v1/gangs/stipend', {
      token: boss1.token,
      body: { characterId: boss1.id, amount: 6.5 },
    });
    assert.equal(okStip.code, 200, JSON.stringify(okStip.body));

    await call('POST', '/v1/gangs/leave', { token: boss1.token });
    await call('POST', '/v1/gangs/leave', { token: boss2.token });
    console.log('✓ R4-H3-010, R4-H4-012, R4-H10-010 verified (strict integer & OMR validation on all 8 endpoints)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 10. R4-H3-011: Wave 11 skirmishDistrict proportional bounty ($5k–$24,999)
  // ════════════════════════════════════════════════════════════════════════
  {
    const holder = await mk('F4 SkirmHolder', { cash: 200_000 });
    const atk = await mk('F4 SkirmAtk', { cash: 50_000, ammo: 50 });
    const gHold = await foundGang(holder, 'Cliff Shielders', 'CLF', 12_345);
    await pool.query("UPDATE districts SET holder_gang=$1, garrison=350000, contest_until=NULL WHERE id='docks'", [gHold]);

    const prevSkirmP = process.env.TURF_SKIRMISH_P;
    process.env.TURF_SKIRMISH_P = '1';
    try {
      const s1 = await call('POST', '/v1/districts/docks/skirmish', { token: atk.token });
      assert.equal(s1.code, 200, JSON.stringify(s1.body));
      assert.equal(s1.body.bounty, 12_345, 'R4-H3-011: treasury $12,345 pays proportional $12,345 bounty (no $25k cliff)');
      const treas1 = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [gHold])).rows[0].treasury);
      assert.equal(treas1, 0, 'holder treasury drained cleanly to 0');

      // Below BOUNTY_MIN ($5,000) pays $0
      const topup = await call('POST', '/v1/gangs/tribute', { token: holder.token, body: { amount: 4999 } });
      assert.equal(topup.code, 200);
      await pool.query('UPDATE characters SET skirmish_at=NULL, energy=100 WHERE id=$1', [atk.id]);
      const s2 = await call('POST', '/v1/districts/docks/skirmish', { token: atk.token });
      assert.equal(s2.code, 200, JSON.stringify(s2.body));
      assert.equal(s2.body.bounty, 0, 'R4-H3-011: treasury < $5,000 pays $0');
    } finally {
      if (prevSkirmP === undefined) delete process.env.TURF_SKIRMISH_P; else process.env.TURF_SKIRMISH_P = prevSkirmP;
    }

    await pool.query("UPDATE districts SET holder_gang=NULL, garrison=0 WHERE id='docks'");
    await call('POST', '/v1/gangs/leave', { token: holder.token });
    console.log('✓ R4-H3-011 verified (proportional turf skirmish bounty without $25k cliff)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 11. R4-H3-012: War MVP contribution credit on racket raids & stronghold sieges
  // ════════════════════════════════════════════════════════════════════════
  {
    const bossA = await mk('F4 WarMvpAtk', { cash: 3_000_000 });
    const bossB = await mk('F4 WarMvpDef', { cash: 3_000_000 });
    const gA = await foundGang(bossA, 'Siege Strikers', 'SST', 2_500_000);
    const gB = await foundGang(bossB, 'Siege Target', 'STG', 2_500_000);

    await pool.query("UPDATE districts SET holder_gang=$1, garrison=350000 WHERE id='docks'", [gB]);
    assert.equal((await call('POST', '/v1/territory/docks/establish', { token: bossB.token, body: { kind: 'numbers' } })).code, 200);
    // Backdate last_income_at so racket has pending cash to raid
    await pool.query("UPDATE territory_rackets SET last_income_at = now() - interval '6 hours' WHERE district_id='docks'");
    assert.equal((await call('POST', '/v1/sov/docks/build', { token: bossB.token, body: { windowHour: 0 } })).code, 200);

    assert.equal((await call('POST', `/v1/gangs/war/${gB}`, { token: bossA.token, body: {} })).code, 200);
    await pool.query("UPDATE characters SET loc='docks', energy=100 WHERE id=$1", [bossA.id]);

    const prevRaidP = process.env.TERRITORY_RIVAL_RAID_P;
    const prevSovWin = process.env.SOV_WINDOW_OPEN;
    const prevSovP = process.env.SOV_SIEGE_P;
    process.env.TERRITORY_RIVAL_RAID_P = '1';
    process.env.SOV_WINDOW_OPEN = 'on';
    process.env.SOV_SIEGE_P = '1';
    try {
      const rRaid = await call('POST', '/v1/territory/docks/raid', { token: bossA.token });
      assert.equal(rRaid.code, 200, JSON.stringify(rRaid.body));
      assert.equal(rRaid.body.win, true);

      const rSiege = await call('POST', '/v1/sov/docks/siege', { token: bossA.token });
      assert.equal(rSiege.code, 200, JSON.stringify(rSiege.body));
      assert.equal(rSiege.body.win, true);
    } finally {
      if (prevRaidP === undefined) delete process.env.TERRITORY_RIVAL_RAID_P; else process.env.TERRITORY_RIVAL_RAID_P = prevRaidP;
      if (prevSovWin === undefined) delete process.env.SOV_WINDOW_OPEN; else process.env.SOV_WINDOW_OPEN = prevSovWin;
      if (prevSovP === undefined) delete process.env.SOV_SIEGE_P; else process.env.SOV_SIEGE_P = prevSovP;
    }

    const wid = [gA, gB].sort().join(':');
    const cRow = (await pool.query(
      'SELECT points FROM family_war_contributions WHERE war_id=$1 AND gang_id=$2 AND character_id=$3',
      [wid, gA, bossA.id],
    )).rows[0];
    assert.equal(Number(cRow?.points || 0), 7, 'R4-H3-012: racket raid (+2) + stronghold siege (+5) = 7 War MVP contribution points');

    // Cleanly close war via truce
    assert.equal((await call('POST', '/v1/gangs/war/truce', { token: bossA.token, body: { action: 'propose', reparationsBps: 0 } })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/war/truce', { token: bossB.token, body: { action: 'accept' } })).code, 200);
    await call('POST', '/v1/gangs/leave', { token: bossA.token });
    await call('POST', '/v1/gangs/leave', { token: bossB.token });
    console.log('✓ R4-H3-012 verified (War MVP credit on racket raid +2 and stronghold siege +5)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 12. R4-H3-013: claimFavor enforces hospitalized(ch) state gate
  // ════════════════════════════════════════════════════════════════════════
  {
    const patient = await mk('F4 HospFavor');
    await pool.query(
      `INSERT INTO npc_standing (character_id, npc_id, standing)
       VALUES ($1,'doc',150), ($1,'madame',150)
       ON CONFLICT (character_id, npc_id) DO UPDATE SET standing=150`,
      [patient.id],
    );
    await pool.query("UPDATE characters SET hosp_until = now() + interval '15 minutes', health=40 WHERE id=$1", [patient.id]);
    for (const npc of ['doc', 'madame']) {
      const r = await call('POST', `/v1/underworld/${npc}/favor`, { token: patient.token });
      assert.equal(r.code, 400, `R4-H3-013: hospitalized claimFavor(${npc}) must fail with 400`);
      assert.equal(r.body.error, 'hosp');
    }
    const favors = (await pool.query('SELECT 1 FROM npc_favors WHERE character_id=$1', [patient.id])).rows;
    assert.equal(favors.length, 0, 'R4-H3-013: rejected favor did not burn weekly slot');
    console.log('✓ R4-H3-013 verified (claimFavor blocks hospitalized actors)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 13. R4-H4-011: O(1) poolOmrOf & windowCashForUnits speed + exact inversion
  // ════════════════════════════════════════════════════════════════════════
  {
    const above = EXCHANGE.DYNAMIC_ABOVE ?? 1_000_000;
    const step = EXCHANGE.DYNAMIC_STEP ?? 2_500;
    assert.equal(
      windowCashForUnits(above + step, 1_000_000n),
      windowCashForUnits(above + step - 1, 1_000_000n),
      'R4-H4-011: half-open tier boundary has no upward jump',
    );
    for (const bal of [0, 499, 500, 999_999, 1_000_000, 1_000_001, 1_002_499, 1_002_500, 1_002_501, 3_500_000, 11_000_000, 50_000_000, 200_000_000, 500_000_000]) {
      const omr = poolOmrOf(bal);
      if (bal < EXCHANGE.RATE) {
        assert.equal(omr, 0);
      } else {
        const fit = windowCashForUnits(bal, BigInt(omr) * 1_000_000n);
        const over = windowCashForUnits(bal, BigInt(omr + 1) * 1_000_000n);
        assert(fit <= bal, `R4-H4-011 bal=${bal} omr=${omr} fit=${fit} must be <= bal`);
        assert(over > bal, `R4-H4-011 bal=${bal} omr+1=${omr + 1} over=${over} must be > bal`);
      }
    }
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) {
      const cap = poolOmrOf(200_000_000 + i * 137);
      assert(cap > 10_000);
    }
    const elapsedMs = performance.now() - t0;
    assert(elapsedMs < 50, `R4-H4-011: 50 calls to poolOmrOf($200M) must run in < 50ms (got ${elapsedMs.toFixed(2)}ms)`);
    console.log(`✓ R4-H4-011 verified (O(1) poolOmrOf 50x@$200M in ${elapsedMs.toFixed(2)}ms, exact inversion holds)`);
  }

  // ════════════════════════════════════════════════════════════════════════
  // 14. R4-H7-009: Indicted players blocked from tribute & war bond purchase
  // ════════════════════════════════════════════════════════════════════════
  {
    const rico = await mk('F4 RicoEvader', { cash: 5_000_000 });
    const allyBoss = await mk('F4 AllyBondBoss', { cash: 500_000 });
    await foundGang(rico, 'Rico Shelter', 'RSH');
    await foundGang(allyBoss, 'Rico Bond Co', 'RBC');
    const bRes = await call('POST', '/v1/gangs/bonds', { token: allyBoss.token, body: { principal: 100_000 } });
    assert.equal(bRes.code, 200);

    await pool.query('UPDATE characters SET indicted_at=now() WHERE id=$1', [rico.id]);
    const cashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [rico.id])).rows[0].cash);

    const tEvade = await call('POST', '/v1/gangs/tribute', { token: rico.token, body: { amount: 4_000_000 } });
    assert.equal(tEvade.code, 400, 'R4-H7-009: indicted player blocked from POST /v1/gangs/tribute');
    assert.equal(tEvade.body.error, 'indicted');

    const bEvade = await call('POST', `/v1/gangs/bonds/${bRes.body.bondId}/buy`, { token: rico.token });
    assert.equal(bEvade.code, 400, 'R4-H7-009: indicted player blocked from POST /v1/gangs/bonds/:id/buy');
    assert.equal(bEvade.body.error, 'indicted');

    const cashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [rico.id])).rows[0].cash);
    assert.equal(cashAfter, cashBefore, 'R4-H7-009: indicted cash remains intact for RICO forfeiture');

    await pool.query('UPDATE characters SET indicted_at=NULL WHERE id=$1', [rico.id]);
    await call('POST', '/v1/gangs/leave', { token: rico.token });
    await call('POST', '/v1/gangs/leave', { token: allyBoss.token });
    console.log('✓ R4-H7-009 verified (indicted actors blocked from tribute and war-bond cash shelter)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 15. R4-H2-004: War Book belligerent roster snapshot + joinGang conflict block
  // ════════════════════════════════════════════════════════════════════════
  {
    const bossA = await mk('F4 WbBossA', { cash: 1_500_000 });
    const soldierA = await mk('F4 WbSoldA', { cash: 500_000 });
    const bossB = await mk('F4 WbBossB', { cash: 1_500_000 });
    const outsider1 = await mk('F4 WbOut1', { cash: 500_000 });
    const outsider2 = await mk('F4 WbOut2', { cash: 500_000 });

    const gA = await foundGang(bossA, 'WarBook Alpha', 'WBA', 1_000_000);
    const gB = await foundGang(bossB, 'WarBook Beta', 'WBB', 1_000_000);
    assert.equal((await call('POST', `/v1/gangs/${gA}/join`, { token: soldierA.token })).code, 200);

    const wDecl = await call('POST', `/v1/gangs/war/${gB}`, { token: bossA.token, body: {} });
    assert.equal(wDecl.code, 200, JSON.stringify(wDecl.body));
    const poolId = wDecl.body.warBookPoolId;
    assert.ok(poolId, 'declareWar opened war book pool');

    // Verify snapshot persisted in telemetry (war_book_roster) and bounty_gang_roster (war_book)
    const snapTel = (await pool.query(
      "SELECT 1 FROM telemetry WHERE id=$1 AND event='war_book_roster'",
      [`war_book_roster:${poolId}:${soldierA.accountId}`],
    )).rows[0];
    assert.ok(snapTel, 'R4-H2-004: belligerent account snapshotted in telemetry on declareWar');

    // Bypass attempt 1: soldierA leaves Gang A mid-war -> attempts to bet on opposing Gang B -> BLOCKED!
    assert.equal((await call('POST', '/v1/gangs/leave', { token: soldierA.token })).code, 200);
    const betAfterLeave = await call('POST', `/v1/casino/war-book/${poolId}/bet`, {
      token: soldierA.token,
      body: { side: gB, amount: 50_000 },
    });
    assert.equal(betAfterLeave.code, 400, `R4-H2-004: leaveGang->bet must fail, got ${betAfterLeave.code} ${JSON.stringify(betAfterLeave.body)}`);
    assert.equal(betAfterLeave.body.error, 'conflict');

    // Bypass attempt 2: outsider1 bets on Gang B -> attempts to join Gang A mid-war -> BLOCKED!
    const outBet = await call('POST', `/v1/casino/war-book/${poolId}/bet`, {
      token: outsider1.token,
      body: { side: gB, amount: 50_000 },
    });
    assert.equal(outBet.code, 200, JSON.stringify(outBet.body));
    const joinAfterBet = await call('POST', `/v1/gangs/${gA}/join`, { token: outsider1.token });
    assert.equal(joinAfterBet.code, 400, `R4-H2-004: bet->joinGang must fail, got ${joinAfterBet.code} ${JSON.stringify(joinAfterBet.body)}`);
    assert.equal(joinAfterBet.body.error, 'war_book_conflict');

    // Bypass attempt 3: outsider2 joins Gang A mid-war -> leaves Gang A -> attempts to bet -> BLOCKED!
    assert.equal((await call('POST', `/v1/gangs/${gA}/join`, { token: outsider2.token })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/leave', { token: outsider2.token })).code, 200);
    const midJoinLeaveBet = await call('POST', `/v1/casino/war-book/${poolId}/bet`, {
      token: outsider2.token,
      body: { side: gB, amount: 50_000 },
    });
    assert.equal(midJoinLeaveBet.code, 400);
    assert.equal(midJoinLeaveBet.body.error, 'conflict');

    // Settle war cleanly via truce (refunds outsider1 bet so escrow reconciles)
    assert.equal((await call('POST', '/v1/gangs/war/truce', { token: bossA.token, body: { action: 'propose', reparationsBps: 0 } })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/war/truce', { token: bossB.token, body: { action: 'accept' } })).code, 200);
    await call('POST', '/v1/gangs/leave', { token: bossA.token });
    await call('POST', '/v1/gangs/leave', { token: bossB.token });
    console.log('✓ R4-H2-004 verified (war belligerent snapshot + leave->bet, bet->join, join->leave->bet all blocked)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 16. R4-H5-008: recordDeedBenefitEligibility after direct-SQL respect grants
  // ════════════════════════════════════════════════════════════════════════
  {
    const lv25Threshold = PACING.LEVEL_DIVISOR * (DEED_BENEFITS_MIN_LEVEL - 1) ** 2;
    assert.equal(levelOf(lv25Threshold - 5), DEED_BENEFITS_MIN_LEVEL - 1);
    assert.equal(levelOf(lv25Threshold), DEED_BENEFITS_MIN_LEVEL);

    // 16a: Flashpoint Co-op direct-SQL respect grant for non-active crewmate crossing Lv25
    const fp = flashpointOf();
    const fpCrew = [
      await mk('F4 FpPeer1', { respect: lv25Threshold - 5 }),
      await mk('F4 FpPeer2', { respect: lv25Threshold + 500 }),
      await mk('F4 FpPeer3', { respect: lv25Threshold + 500 }),
      await mk('F4 FpPeer4', { respect: lv25Threshold + 500 }),
    ];
    const roles = ['lookout', 'wheelman', 'muscle', 'fixer'];
    await pool.query('DELETE FROM street_deed_benefit_eligibility WHERE character_id=$1', [fpCrew[0].id]);
    for (let i = 0; i < 4; i++) {
      await pool.query('UPDATE characters SET loc=$2, nerve=100 WHERE id=$1', [fpCrew[i].id, fp.districtId]);
      const j = await call('POST', '/v1/flashpoints/coop/join', { token: fpCrew[i].token, body: { roleId: roles[i] } });
      assert.equal(j.code, 200, JSON.stringify(j.body));
      if (i === 3) assert.equal(j.body.settled, true, '4th role triggers immediate flashpoint settlement');
    }
    const fpElig = (await pool.query(
      'SELECT eligible_at FROM street_deed_benefit_eligibility WHERE character_id=$1',
      [fpCrew[0].id],
    )).rows[0];
    assert.ok(fpElig?.eligible_at, 'R4-H5-008: Flashpoint direct-SQL respect grant recorded street_deed_benefit_eligibility for Lv25 peer');

    // 16b: NPC Blood War direct-SQL respect grant for non-active war participant crossing Lv25
    const bwBoss = await mk('F4 BwBoss', { cash: 1_000_000, ammo: 100 });
    const bwPeer = await mk('F4 BwPeer', { respect: lv25Threshold - 20, cash: 50_000 });
    const bwNpc = await mk('F4 BwNpcBoss', { cash: 200_000 });
    const gBw = await foundGang(bwBoss, 'BloodWar Crew', 'BWC', 600_000);
    const gNpc = await foundGang(bwNpc, 'BloodWar Target', 'BWT');
    assert.equal((await call('POST', `/v1/gangs/${gBw}/join`, { token: bwPeer.token })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/promote', {
      token: bwBoss.token,
      body: { characterId: bwPeer.id, role: 'underboss' },
    })).code, 200);
    await pool.query('UPDATE gangs SET npc_flag=true, war_pool=$2, war_pool_at=now(), held_by_gang=NULL WHERE id=$1', [gNpc, FAMILY_WAR.POOL_MAX]);
    await pool.query('DELETE FROM street_deed_benefit_eligibility WHERE character_id=$1', [bwPeer.id]);

    // bwPeer declares the NPC war (so bwPeer is declared_by participant), bwBoss lands winning raid
    const declNpc = await call('POST', `/v1/npcfamily/${gNpc}/war`, { token: bwPeer.token });
    assert.equal(declNpc.code, 200, JSON.stringify(declNpc.body));
    await pool.query(
      'UPDATE npc_wars SET score=$3 WHERE attacker_gang=$1 AND npc_gang=$2',
      [gBw, gNpc, FAMILY_WAR.WAR.WIN_SCORE - 1],
    );
    const prevFamP = process.env.FAMILY_RAID_P;
    const prevCounter = process.env.FAMILY_COUNTER;
    process.env.FAMILY_RAID_P = '1';
    process.env.FAMILY_COUNTER = 'off';
    try {
      const winRaid = await call('POST', `/v1/npcfamily/${gNpc}/raid`, { token: bwBoss.token });
      assert.equal(winRaid.code, 200, JSON.stringify(winRaid.body));
      assert.equal(winRaid.body.warWon, true, 'NPC blood war won via rout');
    } finally {
      if (prevFamP === undefined) delete process.env.FAMILY_RAID_P; else process.env.FAMILY_RAID_P = prevFamP;
      if (prevCounter === undefined) delete process.env.FAMILY_COUNTER; else process.env.FAMILY_COUNTER = prevCounter;
    }
    const bwElig = (await pool.query(
      'SELECT eligible_at FROM street_deed_benefit_eligibility WHERE character_id=$1',
      [bwPeer.id],
    )).rows[0];
    assert.ok(bwElig?.eligible_at, 'R4-H5-008: NPC Blood War direct-SQL respect grant recorded street_deed_benefit_eligibility for Lv25 participant');

    await call('POST', '/v1/gangs/leave', { token: bwPeer.token });
    await call('POST', '/v1/gangs/leave', { token: bwBoss.token });
    await call('POST', '/v1/gangs/leave', { token: bwNpc.token });
    console.log('✓ R4-H5-008 verified (recordDeedBenefitEligibility called in Flashpoints & NPC Blood War)');
  }

  // ════════════════════════════════════════════════════════════════════════
  // 17. §10.4 Zero-Drift Ledger & Exchange Invariants
  // ════════════════════════════════════════════════════════════════════════
  {
    const exInv = await runExchangeInvariants(pool);
    assert.equal(exInv.ok, true, `Exchange invariants drifted: ${JSON.stringify(exInv.checks)}`);
    const ledInv = await runLedgerInvariants(pool, { alert: false });
    const failing = ledInv.checks.filter((c) => !c.ok);
    assert.equal(failing.length, 0, `§10.4 ledger invariants drifted (seededCash=${seededCash}, seededOmr=${seededOmr}, seededAmmo=${seededAmmo}): ${JSON.stringify(failing)}`);
    console.log('✓ §10.4 zero-drift ledger & exchange invariants verified');
  }

  console.log('\n✅ test/audit-r4-f4.js PASSED — all 14 primary findings + 4 extra slices + §10.4 invariants verified!');
} finally {
  await app.close();
}
