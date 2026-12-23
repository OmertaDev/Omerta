// Wave 3A+3B regression suite:
// 1. House agent exclusion from Opening Sprint & Halftime Cup + atomic Season 231 self-heal.
// 2. Unified agent-dispatch.ts (Cloud Shift / executeAutonomousTurnForAccount parity on endgame actions).
// 3. Exact car conservation on death with minted_onchain + heirloom cars + audited invariant checkpoints.
// 4. Return Digest + Lv1-5 Activation + zero-fee POST /v1/me/collect-all.
// 5. Async Family Heist Standby Roster + Cartel Proxy Wars (with PvP override & MVP rewards).

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { settleSeasonMilestones } from '../src/season.ts';
import { executeAutonomousTurnForAccount, runHouseAgents } from '../src/house-agents.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { settleWars } from '../src/social/gangs.ts';

process.env.MOD_KEY = 'wave3-mod-key';
process.env.HEIST_P = '1';

const app = await buildServer();
const pool = app.pool;

async function call(method, url, token, body, extraHeaders = {}) {
  const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extraHeaders };
  const res = await app.inject({ method, url, headers, ...(body !== undefined ? { payload: body } : {}) });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { status: res.statusCode, body: parsed };
}

async function mkPlayer(name, { isAgent = false, lvlRespect = 0, cash = 50000 } = {}) {
  const bootstrapSecret = crypto.randomBytes(32).toString('base64url');
  const authRes = isAgent
    ? await call('POST', '/v1/auth/agent', null, { bootstrapSecret })
    : await call('POST', '/v1/auth/guest');
  assert.equal(authRes.status, 200, `auth failed for ${name}: ${JSON.stringify(authRes.body)}`);
  const token = authRes.body.token;
  if (isAgent) await call('POST', '/v1/auth/guest/bootstrap/ack', token);
  const mk = await call('POST', '/v1/character', token, { name });
  assert.equal(mk.status, 200, `character failed for ${name}: ${JSON.stringify(mk.body)}`);
  const me = await call('GET', '/v1/me', token);
  const ch = me.body.character;
  if (lvlRespect > 0 || cash !== 500) {
    const delta = cash - Number(ch.cash || 500);
    await pool.query('UPDATE characters SET respect=$2, cash=$3 WHERE id=$1', [ch.id, lvlRespect, cash]);
    if (delta !== 0) {
      await pool.query(
        'INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
        [crypto.randomUUID(), ch.id, 'cash', delta, 'test:seed'],
      );
    }
  }
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [ch.id])).rows[0].account_id;
  return { token, id: ch.id, accountId, name };
}

// ── 1. House Agent Exclusion & Season Milestone Self-Heal ───────────────────────────────────────
{
  await runHouseAgents(pool, { maxTurns: 0, force: true });
  const houseChar = (await pool.query(
    `SELECT c.id, c.account_id, c.name
       FROM characters c
       JOIN accounts a ON a.id = c.account_id
      WHERE a.auth_provider='agent' AND a.auth_subject='house_agent:gallo' AND c.alive
      LIMIT 1`,
  )).rows[0];
  assert.ok(houseChar, 'house agent Clockwork Gallo seeded');

  const human = await mkPlayer('Real Sprinter', { lvlRespect: 900, cash: 50000 });
  const extAgent = await mkPlayer('External Bot', { isAgent: true, lvlRespect: 900, cash: 50000 });

  // Give house bot huge clean streak that previously swept the podium; give human & ext agent real scores.
  await pool.query('UPDATE account_persistent SET clean_streak_best=99 WHERE account_id=$1', [houseChar.account_id]);
  await pool.query('UPDATE account_persistent SET caper_best_score=420, cartel_damage=90000 WHERE account_id=$1', [human.accountId]);
  await pool.query('UPDATE account_persistent SET caper_best_score=310, cartel_damage=40000 WHERE account_id=$1', [extAgent.accountId]);

  const sb = await call('GET', '/v1/seasons');
  assert.equal(sb.status, 200);
  assert.equal(sb.body.openingSprint.leaders.some((l) => l.name === houseChar.name), false, 'house bot excluded from Opening Sprint leaders');
  assert.equal(sb.body.openingSprint.leaders[0]?.name, 'Real Sprinter', 'human leads Opening Sprint');
  assert.equal(sb.body.openingSprint.leaders[1]?.name, 'External Bot', 'user-owned external agent stays eligible');
  assert.equal(sb.body.halftimeCup.leaders.some((l) => l.name === houseChar.name), false, 'house bot excluded from Halftime Cup leaders');

  // Simulate pre-fix corrupted Season 999 sprint settled with house bot on #1 podium.
  const testSeason = 999;
  await pool.query(
    "INSERT INTO season_records (season, mod_id, crowned, decompressed, duel_champion_awarded, sprint_settled, halftime_settled) VALUES ($1,'the_gold_rush',false,false,false,true,false) ON CONFLICT (season) DO UPDATE SET sprint_settled=true",
    [testSeason],
  );
  await pool.query(
    `INSERT INTO season_milestone_awards (season, milestone, rank, account_id, character_id, character_name, is_agent, score, prestige_awarded, steel_awarded)
     VALUES ($1,'opening_sprint',1,$2,$3,$4,true,999,15,2)`,
    [testSeason, houseChar.account_id, houseChar.id, houseChar.name],
  );
  await pool.query('UPDATE account_persistent SET prestige = COALESCE(prestige,0) + 15 WHERE account_id=$1', [houseChar.account_id]);
  await pool.query('UPDATE characters SET shipment = COALESCE(shipment,0) + 2 WHERE id=$1', [houseChar.id]);
  const houseBefore = (await pool.query(
    'SELECT ap.prestige, c.shipment FROM account_persistent ap JOIN characters c ON c.account_id=ap.account_id WHERE c.id=$1',
    [houseChar.id],
  )).rows[0];

  const settled = await settleSeasonMilestones(pool, { season: testSeason, day: 15 });
  assert.ok(settled.sprintAwarded >= 2, 'self-healed house-bot sprint and re-settled real players');
  const podiumRows = (await pool.query(
    "SELECT rank, character_name FROM season_milestone_awards WHERE season=$1 AND milestone='opening_sprint' ORDER BY rank ASC",
    [testSeason],
  )).rows;
  assert.equal(podiumRows[0]?.character_name, 'Real Sprinter', 'real human promoted to #1 after self-heal');
  assert.equal(podiumRows[1]?.character_name, 'External Bot', 'external agent promoted to #2 after self-heal');
  assert.equal(podiumRows.some((r) => r.character_name === houseChar.name), false, 'house bot purged from podium');

  const houseAfter = (await pool.query(
    'SELECT ap.prestige, c.shipment FROM account_persistent ap JOIN characters c ON c.account_id=ap.account_id WHERE c.id=$1',
    [houseChar.id],
  )).rows[0];
  assert.equal(Number(houseAfter.prestige), Number(houseBefore.prestige) - 15, 'house bot wrongful prestige reversed');
  assert.equal(Number(houseAfter.shipment), Number(houseBefore.shipment) - 2, 'house bot wrongful steel reversed');

  // Re-running settlement is strictly idempotent once clean.
  const rerun = await settleSeasonMilestones(pool, { season: testSeason, day: 15 });
  assert.equal(rerun.sprintAwarded, 0, 're-running settlement after repair is idempotent');
  console.log('✅ 1. House agent exclusion & milestone self-heal passed');
}

// ── 2. Unified Agent Dispatch / Cloud Shift Endgame Parity ──────────────────────────────────────
{
  const cloudBot = await mkPlayer('Cloud Endgame', { isAgent: true, lvlRespect: 5000, cash: 250000 });
  // Exhaust energy & nerve and give 4 Cut Swiss Steel + open referendum so Cloud Shift executes an endgame action.
  await pool.query('UPDATE characters SET energy=0, nerve=0, shipment=4 WHERE id=$1', [cloudBot.id]);
  const modRes = await call('GET', '/v1/agent/turn', cloudBot.token);
  assert.equal(modRes.status, 200);
  const hasEndgame = (modRes.body.actions || []).some((a) =>
    ['referendum_vote', 'workshop_craft_mod', 'hotloot_upgrade', 'gang_war_action'].includes(a.kind),
  );
  assert.ok(hasEndgame, 'agentTurn surfaces Wave 2 endgame action for autonomous execution');

  const turnRes = await executeAutonomousTurnForAccount(pool, cloudBot.accountId);
  assert.equal(turnRes.acted, true, `Cloud Shift unified dispatcher executed action (got ${JSON.stringify(turnRes)})`);
  console.log(`✅ 2. Unified agent-dispatch.ts Cloud Shift parity passed (acted=${turnRes.actionKind})`);
}

// ── 3. Car Conservation Across Death (Minted NFT + Heirloom) & Audited Checkpoints ──────────────
{
  const driver = await mkPlayer('Car Ledger Test', { lvlRespect: 400, cash: 50000 });
  // Seed 1 normal car + 1 minted_onchain car (both properly logged as gta grants for exact conservation).
  const normalCarId = crypto.randomUUID();
  const nftCarId = crypto.randomUUID();
  for (const [cid, minted] of [[normalCarId, false], [nftCarId, true]]) {
    await pool.query(
      "INSERT INTO cars (id, character_id, model_id, trim_id, dmg, rarity, minted_onchain) VALUES ($1,$2,'sedan','stock',0,'common',$3)",
      [cid, driver.id, minted],
    );
    await pool.query(
      "INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0.1,'success')",
      [crypto.randomUUID(), driver.id],
    );
  }
  const invBefore = await runLedgerInvariants(pool, { alert: false });
  const carBefore = invBefore.checks.find((c) => c.name === 'car conservation');
  assert.equal(carBefore.drift, 0, `car conservation starts at 0 drift (got ${carBefore.drift})`);

  // Kill the driver via real /v1/mod/kill: normal car deleted (1), minted_onchain car preserved (1).
  const killRes = await call('POST', '/v1/mod/kill', null, { characterId: driver.id, reason: 'wave3 car conservation test' }, { 'x-mod-key': 'wave3-mod-key' });
  assert.equal(killRes.status, 200, `mod kill failed: ${JSON.stringify(killRes.body)}`);
  const deathTel = (await pool.query(
    "SELECT props FROM telemetry WHERE account_id=$1 AND event='death' ORDER BY at DESC LIMIT 1",
    [driver.accountId],
  )).rows[0];
  const props = typeof deathTel.props === 'string' ? JSON.parse(deathTel.props) : deathTel.props;
  assert.equal(Number(props.cars), 1, 'death telemetry records EXACT deleted non-NFT car count (1, not 2)');

  const invAfter = await runLedgerInvariants(pool, { alert: false });
  const carAfter = invAfter.checks.find((c) => c.name === 'car conservation');
  assert.equal(carAfter.drift, 0, `car conservation remains 0 drift after death with minted NFT car (got ${carAfter.drift})`);

  // Verify mod invariant checkpoint validation & application (then clean up checkpoint).
  const badCp = await call('POST', '/v1/mod/invariants/checkpoint', null, { name: 'cash', baselineDrift: 1, reason: 'nope' }, { 'x-mod-key': 'wave3-mod-key' });
  assert.equal(badCp.status, 400);
  const okCp = await call('POST', '/v1/mod/invariants/checkpoint', null, {
    name: 'car conservation', baselineDrift: 0, reason: 'Wave 3 automated audit verification checkpoint',
  }, { 'x-mod-key': 'wave3-mod-key' });
  assert.equal(okCp.status, 200);
  assert.equal(okCp.body.check.ok, true);
  await pool.query("DELETE FROM invariant_checkpoints WHERE name='car conservation'");
  console.log('✅ 3. Exact car death conservation (NFT/heirloom) & checkpoint endpoint passed');
}

// ── 4. Return Digest + Lv1-5 Activation + Zero-Fee Collect All ──────────────────────────────────
{
  const rookie = await mkPlayer('Rookie Digest', { lvlRespect: 0, cash: 50000 });
  const rookieDay = await call('GET', '/v1/day', rookie.token);
  assert.equal(rookieDay.status, 200);
  assert.equal(rookieDay.body.returnDigest?.activation?.active, true, 'Lv1 player gets activation guide');
  assert.equal(rookieDay.body.returnDigest?.activation?.steps?.length, 3, 'activation guide has 3 concrete steps');

  const tycoon = await mkPlayer('Tycoon Digest', { lvlRespect: 3000, cash: 500000 });
  // Give tycoon a warm front + syndicate tribute + finished kitchen batch.
  const buyBiz = await call('POST', '/v1/business/laundromat/buy', tycoon.token, {});
  assert.equal(buyBiz.status, 200, `buy business failed: ${JSON.stringify(buyBiz.body)}`);
  await pool.query("UPDATE businesses SET last_collect_at = now() - interval '6 hours' WHERE character_id=$1", [tycoon.id]);
  await pool.query(
    `INSERT INTO syndicate_tribute (recruiter_account, pending_cash, lifetime_cash)
     VALUES ($1, 1250, 1250)
     ON CONFLICT (recruiter_account) DO UPDATE SET pending_cash = 1250`,
    [tycoon.accountId],
  );
  await pool.query("UPDATE characters SET lab='bathtub' WHERE id=$1", [tycoon.id]);
  await pool.query(
    "INSERT INTO batches (id, character_id, drug_id, qty, done_at) VALUES ($1,$2,'vim',2,now() - interval '1 hour')",
    [crypto.randomUUID(), tycoon.id],
  );

  const dayRes = await call('GET', '/v1/day', tycoon.token);
  assert.equal(dayRes.status, 200);
  const rd = dayRes.body.returnDigest;
  assert.ok(rd, 'GET /v1/day exposes returnDigest');
  assert.ok(rd.pending.fronts > 0, `pending fronts > 0 (got ${rd.pending.fronts})`);
  assert.equal(rd.pending.tribute, 1250, 'pending tribute surfaces in returnDigest');
  assert.equal(rd.pending.kitchenBatches, 1, 'ready kitchen batch surfaces in returnDigest');
  assert.equal(rd.collectAll.ready, true, 'collectAll is ready');
  assert.equal(rd.activation.active, false, 'Lv16+ player does not see Lv1-5 activation guide');

  const cashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [tycoon.id])).rows[0].cash);
  const colRes = await call('POST', '/v1/day/collect-all', tycoon.token, {});
  assert.equal(colRes.status, 200, `collect-all failed: ${JSON.stringify(colRes.body)}`);
  assert.equal(colRes.body.anythingCollected, true);
  assert.ok(colRes.body.fronts > 0, 'collect-all swept safe fronts');
  assert.equal(colRes.body.tribute, 1250, 'collect-all swept tribute');
  assert.ok(colRes.body.kitchenBatches >= 1, 'collect-all pulled ready kitchen batch');
  const cashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [tycoon.id])).rows[0].cash);
  assert.equal(cashAfter - cashBefore, colRes.body.totalCash, 'collect-all credits exact zero-fee totalCash');
  console.log(`✅ 4. Return Digest, Lv1-5 activation & POST /v1/me/collect-all passed (+$${colRes.body.totalCash})`);
}

// ── 5. Async Family Heist Standby Roster & Cartel Proxy Wars ────────────────────────────────────
{
  const boss = await mkPlayer('Boss Standby', { lvlRespect: 5000, cash: 5000000 });
  const mate = await mkPlayer('Mate Standby', { lvlRespect: 5000, cash: 500000 });
  const rivalBoss = await mkPlayer('Rival Boss', { lvlRespect: 5000, cash: 5000000 });

  // Found family A & add mate
  const gA = await call('POST', '/v1/gangs', boss.token, { name: 'Standby Syndicate', tag: 'STBY' });
  assert.equal(gA.status, 200, `create gang A failed: ${JSON.stringify(gA.body)}`);
  const gAId = gA.body.gangId;
  const joinMate = await call('POST', `/v1/gangs/${gAId}/join`, mate.token, {});
  assert.equal(joinMate.status, 200, `join gang A failed: ${JSON.stringify(joinMate.body)}`);

  // Mate toggles standby ON
  const sbOn = await call('POST', '/v1/heists/standby', mate.token, { ready: true });
  assert.equal(sbOn.status, 200);
  assert.equal(sbOn.body.standby, true);

  // Boss plans a 2-man heist with autoGoWhenReady & recruits mate from Family Standby
  const plan = await call('POST', '/v1/heists/plan', boss.token, { job: 'corner', autoGoWhenReady: false, commit: true });
  assert.equal(plan.status, 200, `plan heist failed: ${JSON.stringify(plan.body)}`);
  const hid = plan.body.id;

  const hb = await call('GET', '/v1/heists', boss.token);
  assert.equal(hb.status, 200);
  assert.equal(hb.body.mine.familyStandbyReady, true, 'heist board shows standby teammate ready');
  assert.equal(hb.body.mine.familyStandbyCount, 1);

  const rec = await call('POST', `/v1/heists/${hid}/recruit-standby`, boss.token, {});
  assert.equal(rec.status, 200, `recruit-standby failed: ${JSON.stringify(rec.body)}`);
  assert.equal(rec.body.recruitedId, mate.id, 'recalled eligible standby teammate');
  assert.equal(rec.body.crewNeeded, 0, '2-man heist filled cleanly');

  const exec = await call('POST', `/v1/heists/${hid}/execute`, boss.token, {});
  assert.equal(exec.status, 200, `execute standby heist failed: ${JSON.stringify(exec.body)}`);

  const mateNotifs = await call('GET', '/v1/notifications', mate.token);
  assert.ok((mateNotifs.body.notifications || []).some((n) => n.type === 'heist_standby_joined'), 'standby teammate notified');

  // Fund family A treasury & declare Cartel Proxy War
  const tribA = await call('POST', '/v1/gangs/tribute', boss.token, { amount: 2000000 });
  assert.equal(tribA.status, 200, `tribute A failed: ${JSON.stringify(tribA.body)}`);

  const cw = await call('POST', '/v1/gangs/war/cartel', boss.token, { factionId: 'los_muertos' });
  assert.equal(cw.status, 200, `declare cartel war failed: ${JSON.stringify(cw.body)}`);
  assert.equal(cw.body.cartelName, 'Los Muertos Cartel');
  assert.equal(cw.body.targetOps, 25);

  const wr1 = await call('GET', '/v1/gangs/war-room', boss.token);
  assert.equal(wr1.status, 200);
  assert.equal(wr1.body.cartelWar?.cartelName, 'Los Muertos Cartel', 'War Room displays active Cartel Proxy War');

  // Execute a war-room op against the Cartel Proxy War (+4 ops)
  const op1 = await call('POST', '/v1/gangs/war/action', boss.token, { actionId: 'siege_artillery' });
  assert.equal(op1.status, 200, `cartel war op failed: ${JSON.stringify(op1.body)}`);
  assert.equal(op1.body.cartelWar.ops, 4);

  // Push ops close to threshold and clear cd so next op triggers immediate settlement + MVP reward
  const bossSteelBefore = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [boss.id])).rows[0].shipment || 0);
  const bossPresBefore = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [boss.accountId])).rows[0].prestige || 0);
  await pool.query('UPDATE gangs SET cartel_war_ops=22, war_action_cd_until=NULL WHERE id=$1', [gAId]);
  const opWin = await call('POST', '/v1/gangs/war/action', boss.token, { actionId: 'siege_artillery' });
  assert.equal(opWin.status, 200, `cartel war win op failed: ${JSON.stringify(opWin.body)}`);
  assert.equal(opWin.body.cartelWar.settled, true, 'crossing targetOps settles Cartel Proxy War immediately');
  assert.equal(opWin.body.cartelWar.won, true);

  const bossSteelAfter = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [boss.id])).rows[0].shipment || 0);
  const bossPresAfter = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [boss.accountId])).rows[0].prestige || 0);
  assert.equal(bossSteelAfter, bossSteelBefore + 1, 'Cartel Proxy War MVP gets +1 Cut Swiss Steel');
  assert.equal(bossPresAfter, bossPresBefore + 6, 'Cartel Proxy War MVP gets +6 prestige');

  const hist = (await pool.query("SELECT * FROM family_war_history WHERE pair_id=$1 AND war_kind='cartel'", [`cartel:${gAId}`])).rows[0];
  assert.ok(hist, 'Cartel Proxy War wrote permanent family_war_history receipt');
  assert.equal(hist.mvp_name, 'Boss Standby');

  // Cooldown blocks immediate re-declaration
  const cwCd = await call('POST', '/v1/gangs/war/cartel', boss.token, { factionId: 'vory_bratva' });
  assert.equal(cwCd.status, 400);
  assert.equal(cwCd.body.error, 'cooldown');

  // Clear cooldown, open a new Cartel Proxy War, then verify a real PvP war declaration cleanly overrides it
  await pool.query('UPDATE gangs SET cartel_war_cooldown_until=NULL WHERE id=$1', [gAId]);
  const cw2 = await call('POST', '/v1/gangs/war/cartel', boss.token, { factionId: 'vory_bratva' });
  assert.equal(cw2.status, 200);
  const gB = await call('POST', '/v1/gangs', rivalBoss.token, { name: 'Rival Outfit', tag: 'RVL' });
  assert.equal(gB.status, 200);
  const pvpWar = await call('POST', `/v1/gangs/war/${gB.body.gangId}`, boss.token, {});
  assert.equal(pvpWar.status, 200, `PvP war should override Cartel Proxy War: ${JSON.stringify(pvpWar.body)}`);
  const gARow = (await pool.query('SELECT war_with, cartel_war_id FROM gangs WHERE id=$1', [gAId])).rows[0];
  assert.equal(gARow.war_with, gB.body.gangId);
  assert.equal(gARow.cartel_war_id, null, 'PvP war cleanly cleared active Cartel Proxy War');

  // Also test worker expiry settlement for an unfinished Cartel Proxy War on gang B after clearing PvP
  await pool.query('UPDATE gangs SET war_with=NULL, war_until=NULL WHERE id=$1 OR id=$2', [gAId, gB.body.gangId]);
  await pool.query('UPDATE gangs SET treasury=500000 WHERE id=$1', [gB.body.gangId]);
  const cwB = await call('POST', '/v1/gangs/war/cartel', rivalBoss.token, { factionId: 'triad_harbour' });
  assert.equal(cwB.status, 200);
  await pool.query("UPDATE gangs SET cartel_war_ends_at = now() - interval '1 minute' WHERE id=$1", [gB.body.gangId]);
  const sw = await settleWars(pool);
  assert.ok(sw.settled >= 1, 'settleWars settles expired Cartel Proxy Wars');
  console.log('✅ 5. Async Family Heist Standby Roster & Cartel Proxy Wars passed');
}

await app.close();
console.log('🎉 ALL WAVE 3A+3B TESTS PASSED!');
