// Regression suite for Round 2 Fixer F3 — Gangs, Commission, Territory, Season, War, Crew, Heists & Flashpoints
// Covers: R2-H1-006, R2-H1-007, R2-H1-008, R2-H1-009, R2-H1-010, R2-H1-012,
//         R2-H4-003, R2-H4-010, R2-H6-006, R2-H6-012, R2-H6-013,
//         plus R2-H3-007 (gang cash stipend), R2-H5-006 (solitary inHole), R2-H3-008 (bleeding join),
//         and §10.4 zero-drift ledger invariants.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.SEASON_MOD = 'dead_quiet';
process.env.SEASON_PHASE = 'regular';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import {
  COMMISSION,
  COMMISSION_STIPEND,
  FAMILY_CHARTER_CASH_REFOUND,
  HOT_LOOT_CONFIG,
  PACING,
  SEASON_LEN,
  districtNeighbours,
  flashpointOf,
  seasonActOf,
  turfPayrollDueOf,
  weekOf,
  weeklyOpsThemeOf,
} from '../src/rules.ts';
import { activeOrdinance } from '../src/commission.ts';
import { sweepTurfPayrollAndCartels } from '../src/territory.ts';
import { weeklyOperationsCupBoard, settleWeeklyOperationsCup } from '../src/season.ts';
import { createFlashpointCoopLockHooks } from '../src/flashpoints.ts';
import { serviceGangWarBonds, settleWars } from '../src/social/gangs.ts';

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

const mk = async (name, { respect = PACING.LEVEL_DIVISOR * 25 * 25, cash = 0, agent = false } = {}) => {
  const g = await call('POST', '/v1/auth/guest');
  assert.equal(g.code, 200);
  const token = g.body.token;
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  if (respect > 0) {
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [me.id, respect]);
  }
  if (agent) {
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [accountId]);
  }
  if (cash > 0) {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [me.id, cash]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
      [crypto.randomUUID(), me.id, cash],
    );
  }
  return { token, id: me.id, accountId, name };
};

const foundGang = async (player, name, tag, tributeAmt = 0) => {
  const res = await call('POST', '/v1/gangs', { token: player.token, body: { name, tag } });
  assert.equal(res.code, 200, `foundGang(${name}): ${JSON.stringify(res.body)}`);
  const gangId = res.body.gangId;
  if (tributeAmt > 0) {
    const tr = await call('POST', '/v1/gangs/tribute', { token: player.token, body: { amount: tributeAmt } });
    assert.equal(tr.code, 200, `tribute(${name}): ${JSON.stringify(tr.body)}`);
  }
  return gangId;
};

try {
  // ── 1. R2-H1-006 & R2-H1-007: Commission Stipends (Vote/Ordinance/Override Weight + Account Cap & Statecraft Latch) ──
  {
    const alphaBoss = await mk('Alpha StipBoss', { cash: 10_000_000 });
    const betaBoss = await mk('Beta StipBoss', { cash: 12_000_000 });
    const gAlpha = await foundGang(alphaBoss, 'Alpha Commission', 'ALC', 6_000_000);
    const gBeta = await foundGang(betaBoss, 'Beta Commission', 'BTC', 4_500_000);

    // Beta (Seat 2, base weight 4) pays $1.5M stipend -> +3 weight bonus -> total weight 7 (beats Alpha's 5)
    const stip1 = await call('POST', '/v1/commission/stipend', {
      token: betaBoss.token,
      body: { amount: 1_500_000 },
    });
    assert.equal(stip1.code, 200, JSON.stringify(stip1.body));
    assert.equal(stip1.body.weightBonus, 3);
    assert.equal(stip1.body.statecraftGained, 75);

    const comm = (await call('GET', '/v1/commission')).body;
    const betaSeat = comm.seats.find((s) => s.tag === 'BTC');
    assert.ok(betaSeat, 'Beta seated on Commission');
    assert.equal(betaSeat.stipendVoteBonus, 3);
    assert.equal(betaSeat.weight, 7, 'GET /v1/commission weight includes stipendVoteBonus (4 + 3 = 7)');

    // (a) castVote returns stipend-inclusive weight matching /v1/commission
    const vBeta = await call('POST', '/v1/commission/vote', { token: betaBoss.token, body: { decree: 'amnesty' } });
    assert.equal(vBeta.code, 200, JSON.stringify(vBeta.body));
    assert.equal(vBeta.body.weight, 7, 'R2-H1-006: castVote returned weight includes stipendVoteBonus');
    assert.equal(vBeta.body.stipendVoteBonus, 3);

    // (b) Ordinance vote + activeOrdinance includes stipendVoteBonus (Beta 7 beats Alpha 5)
    const ordAlpha = await call('POST', '/v1/commission/ordinances/vote', {
      token: alphaBoss.token,
      body: { ordinance: 'prohibition_crackdown' },
    });
    assert.equal(ordAlpha.code, 200, JSON.stringify(ordAlpha.body));
    assert.equal(ordAlpha.body.weight, 5);

    const ordBeta = await call('POST', '/v1/commission/ordinances/vote', {
      token: betaBoss.token,
      body: { ordinance: 'open_skies' },
    });
    assert.equal(ordBeta.code, 200, JSON.stringify(ordBeta.body));
    assert.equal(ordBeta.body.weight, 7, 'R2-H1-006: castOrdinanceVote returned weight includes stipendVoteBonus');
    assert.equal(ordBeta.body.stipendVoteBonus, 3);

    const winnerOrd = await activeOrdinance(pool);
    assert.equal(winnerOrd?.id, 'open_skies', 'R2-H1-006: activeOrdinance counts stipendVoteBonus (Beta 7 > Alpha 5)');

    // (c) Veto override includes stipendVoteBonus (Beta 7 >= OVERRIDE_WEIGHT 7 -> restored: true)
    const prevWeek = weekOf() - 1;
    await pool.query(
      'INSERT INTO commission_votes (week, gang_id, decree, standing) VALUES ($1,$2,$3,$4)',
      [prevWeek, gAlpha, 'pax', 1_000_000],
    );
    const veto = await call('POST', '/v1/commission/veto', { token: alphaBoss.token });
    assert.equal(veto.code, 200, JSON.stringify(veto.body));
    const ov = await call('POST', '/v1/commission/override', { token: betaBoss.token });
    assert.equal(ov.code, 200, JSON.stringify(ov.body));
    assert.equal(ov.body.weight, 7, 'R2-H1-006: overrideWeightOf includes stipendVoteBonus');
    assert.equal(ov.body.restored, true, 'R2-H1-006: Seat 2 with +3 stipend bonus overrides veto alone (7 >= 7)');

    // R2-H1-007: Finish $2M weekly cap, dissolve & refound, verify cap + statecraft cannot be bypassed
    const stip2 = await call('POST', '/v1/commission/stipend', {
      token: betaBoss.token,
      body: { amount: 500_000 },
    });
    assert.equal(stip2.code, 200, JSON.stringify(stip2.body));
    assert.equal(stip2.body.accountWeekAmount, COMMISSION_STIPEND.MAX_CASH);
    assert.equal(stip2.body.statecraftGained, 25);

    const stateBeforeDissolve = Number(
      (await pool.query('SELECT statecraft FROM account_persistent WHERE account_id=$1', [betaBoss.accountId])).rows[0].statecraft,
    );
    assert.equal((await call('POST', '/v1/gangs/leave', { token: betaBoss.token })).code, 200);
    await foundGang(betaBoss, 'Beta Refound', 'BTR', 2_500_000);

    const bypassStip = await call('POST', '/v1/commission/stipend', {
      token: betaBoss.token,
      body: { amount: 100_000 },
    });
    assert.equal(bypassStip.code, 400, 'R2-H1-007: dissolve-refound blocked by per-account $2M/week stipend cap');
    assert.equal(bypassStip.body.error, 'cap');
    const stateAfterBypass = Number(
      (await pool.query('SELECT statecraft FROM account_persistent WHERE account_id=$1', [betaBoss.accountId])).rows[0].statecraft,
    );
    assert.equal(stateAfterBypass, stateBeforeDissolve, 'R2-H1-007: zero extra statecraft farmed after cap');

    // Clean up commission rows so later tests start uncluttered
    await call('POST', '/v1/gangs/leave', { token: betaBoss.token });
    await call('POST', '/v1/gangs/leave', { token: alphaBoss.token });
    await pool.query('DELETE FROM commission_votes');
    await pool.query('DELETE FROM commission_vetoes');
    await pool.query('DELETE FROM commission_overrides');
    await pool.query('DELETE FROM commission_ordinance_votes');
    console.log('✓ R2-H1-006 & R2-H1-007 verified');
  }

  // ── 2. R2-H1-008 & R2-H1-009: Turf Payroll 24h Grace Period + Act III/IV Cartel Counter-Raids ──
  {
    const turfBoss = await mk('Turf Grace Boss', { cash: 5_000_000 });
    const gTurf = await foundGang(turfBoss, 'Grace Family', 'GRC', 10_000);

    // Newly acquired 2nd district with turf_payroll_at IS NULL must get 24h grace (0 payroll, 0 decay)
    await pool.query(
      "UPDATE districts SET holder_gang=$1, npc_holder=NULL, garrison=30000, contest_until=NULL, cartel_raid_day=0 WHERE id IN ('docks','neon')",
      [gTurf],
    );
    await pool.query('UPDATE gangs SET turf_payroll_at=NULL WHERE id=$1', [gTurf]);

    // Use an Act I day (day % SEASON_LEN === 5) so cartel counter-raids are also off
    const act1Day = Math.floor(Date.now() / 86400000) - (Math.floor(Date.now() / 86400000) % SEASON_LEN) + 5;
    assert.equal(seasonActOf(act1Day).id, 'act1_opening');
    const graceSweep = await sweepTurfPayrollAndCartels(pool, { day: act1Day });
    assert.equal(graceSweep.payrollPaid, 0, 'R2-H1-009: newly 2-district gang not immediately billed');
    assert.equal(graceSweep.delinquentDecayed, 0, 'R2-H1-009: newly 2-district gang not immediately decayed');
    assert.equal(graceSweep.cartelChipped, 0, 'Act I does not run cartel counter-raids');
    const stamped = (await pool.query('SELECT turf_payroll_at FROM gangs WHERE id=$1', [gTurf])).rows[0].turf_payroll_at;
    assert.ok(stamped, 'R2-H1-009: initial sweep stamps turf_payroll_at to start 24h grace clock');
    const docksAfterGrace = Number((await pool.query("SELECT garrison FROM districts WHERE id='docks'")).rows[0].garrison);
    assert.equal(docksAfterGrace, 30000, 'R2-H1-009: garrison stays intact during initial 24h grace');

    // R2-H1-008: Verify Act III ('act3_the_squeeze') and Act IV ('act4_reckoning') both trigger Cartel Counter-Raids
    const docksNb = districtNeighbours('docks').find((d) => d !== 'neon') || 'foundry';
    await pool.query("UPDATE districts SET holder_gang=NULL, npc_holder='zappa', garrison=50000 WHERE id=$1", [docksNb]);

    const act3Day = Math.floor(Date.now() / 86400000) - (Math.floor(Date.now() / 86400000) % SEASON_LEN) + 50;
    assert.equal(seasonActOf(act3Day).id, 'act3_the_squeeze');
    const act3Raid = await sweepTurfPayrollAndCartels(pool, { day: act3Day });
    assert.ok(act3Raid.cartelChipped >= 1, 'R2-H1-008: Act III (act3_the_squeeze) runs Cartel Counter-Raids');
    const docksAfterAct3 = Number((await pool.query("SELECT garrison FROM districts WHERE id='docks'")).rows[0].garrison);
    assert.equal(docksAfterAct3, 28500, 'R2-H1-008: docks garrison chipped 5% (30000 -> 28500)');

    // Second sweep on same Act III day must NOT double-chip (cartel_raid_day guard)
    const act3Repeat = await sweepTurfPayrollAndCartels(pool, { day: act3Day });
    assert.equal(act3Repeat.cartelChipped, 0, 'R2-H1-008: cartel_raid_day prevents double-chip on same day');

    // Act IV ('act4_reckoning') on a new day also runs Cartel Counter-Raids
    const act4Day = Math.floor(Date.now() / 86400000) - (Math.floor(Date.now() / 86400000) % SEASON_LEN) + 80;
    assert.equal(seasonActOf(act4Day).id, 'act4_reckoning');
    const act4Raid = await sweepTurfPayrollAndCartels(pool, { day: act4Day });
    assert.ok(act4Raid.cartelChipped >= 1, 'R2-H1-008: Act IV (act4_reckoning) runs Cartel Counter-Raids');
    const docksAfterAct4 = Number((await pool.query("SELECT garrison FROM districts WHERE id='docks'")).rows[0].garrison);
    assert.ok(docksAfterAct4 < docksAfterAct3, 'R2-H1-008: Act IV chipped garrison further');

    // Verify backdating turf_payroll_at > 24h DOES bill payroll once funded
    await call('POST', '/v1/gangs/tribute', { token: turfBoss.token, body: { amount: 500_000 } });
    await pool.query("UPDATE gangs SET turf_payroll_at = now() - interval '25 hours' WHERE id=$1", [gTurf]);
    const billed = await sweepTurfPayrollAndCartels(pool, { day: act1Day });
    assert.equal(billed.payrollPaid, 1);
    assert.equal(billed.payrollBurned, turfPayrollDueOf(2));

    await call('POST', '/v1/gangs/leave', { token: turfBoss.token });
    console.log('✓ R2-H1-008 & R2-H1-009 verified');
  }

  // ── 3. R2-H1-010: Cash Family Charter Re-Found Blocked During Pending War Truce Offer ──
  {
    const b1 = await mk('CharterTruce A', { cash: 3_000_000 });
    const b2 = await mk('CharterTruce B', { cash: 3_000_000 });
    const g1 = await foundGang(b1, 'Charter Fam A', 'CFA', 1_500_000);
    const g2 = await foundGang(b2, 'Charter Fam B', 'CFB', 500_000);

    // Adopt initial free charter, backdate charter_at past cooldown
    assert.equal((await call('POST', '/v1/gangs/charter/syndicate', { token: b1.token, body: {} })).code, 200);
    await pool.query("UPDATE gangs SET charter_at = now() - interval '8 days' WHERE id=$1", [g1]);

    // Declare war and propose 20% reparations truce
    assert.equal((await call('POST', `/v1/gangs/war/${g2}`, { token: b1.token, body: {} })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/war/truce', {
      token: b1.token,
      body: { action: 'propose', reparationsBps: 2000 },
    })).code, 200);

    // Cash charter re-found MUST be rejected with truce_pending
    const blocked = await call('POST', '/v1/gangs/charter/outfit', {
      token: b1.token,
      body: { currency: 'cash' },
    });
    assert.equal(blocked.code, 400, 'R2-H1-010: cash charter re-found blocked while truce offer pending');
    assert.equal(blocked.body.error, 'truce_pending');

    // Withdraw truce offer -> cash charter re-found succeeds
    assert.equal((await call('POST', '/v1/gangs/war/truce', { token: b1.token, body: { action: 'withdraw' } })).code, 200);
    const allowed = await call('POST', '/v1/gangs/charter/outfit', {
      token: b1.token,
      body: { currency: 'cash' },
    });
    assert.equal(allowed.code, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.cashCost, FAMILY_CHARTER_CASH_REFOUND);

    // Clean up war
    await call('POST', '/v1/gangs/leave', { token: b1.token });
    await call('POST', '/v1/gangs/leave', { token: b2.token });
    console.log('✓ R2-H1-010 verified');
  }

  // ── 4. R2-H1-012: Weekly Operations Cup (Separate Human/Agent Partition, Wash-Cancel Exclusion, Civic Stipend, Pity Cap) ──
  {
    const baseWeek = weekOf();
    const findWeekForTheme = (themeId) => {
      for (let w = baseWeek + 20; w < baseWeek + 30; w++) {
        if (weeklyOpsThemeOf(w).id === themeId) return w;
      }
      throw new Error(`No week found for theme ${themeId}`);
    };

    // (a) cartel_bounties: 31 agents with $100k world:raid + 1 human with $5k world:raid + 1 wash-canceller with 5x $1M bounty post/refund
    const bountyWeek = findWeekForTheme('cartel_bounties');
    const bountyMidTs = new Date(bountyWeek * 7 * 86400_000 + 3600_000);
    const legitHuman = await mk('Legit Human Cup');
    const washHuman = await mk('Wash Canceller Cup');

    // Insert 31 autonomous agents with $100k each
    for (let i = 0; i < 31; i++) {
      const ag = await mk(`CupAgent ${i}`, { agent: true });
      await pool.query(
        "INSERT INTO transactions (id, at, character_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',100000,'world:raid')",
        [crypto.randomUUID(), bountyMidTs, ag.id],
      );
      await pool.query('UPDATE characters SET cash = cash + 100000 WHERE id=$1', [ag.id]);
    }
    // 1 legit human with $5k world:raid
    await pool.query(
      "INSERT INTO transactions (id, at, character_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',5000,'world:raid')",
      [crypto.randomUUID(), bountyMidTs, legitHuman.id],
    );
    await pool.query('UPDATE characters SET cash = cash + 5000 WHERE id=$1', [legitHuman.id]);

    // 1 wash-canceller posting & cancelling 5x $1M bounties (net $0)
    for (let i = 0; i < 5; i++) {
      await pool.query(
        "INSERT INTO transactions (id, at, character_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',-1000000,'bounty:post')",
        [crypto.randomUUID(), bountyMidTs, washHuman.id],
      );
      await pool.query(
        "INSERT INTO transactions (id, at, character_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',1000000,'bounty:refund')",
        [crypto.randomUUID(), bountyMidTs, washHuman.id],
      );
    }

    const bountyBoard = await weeklyOperationsCupBoard(pool, bountyWeek);
    assert.equal(bountyBoard.leaders.agents.length, 3, 'R2-H1-012: agent podium populated');
    assert.equal(bountyBoard.leaders.humans.length, 1, 'R2-H1-012: human not starved by 31 higher-volume agents');
    assert.equal(bountyBoard.leaders.humans[0].characterId, legitHuman.id, 'R2-H1-012: legit human takes #1 over wash-canceller');
    assert.ok(!bountyBoard.leaders.humans.some((h) => h.characterId === washHuman.id), 'R2-H1-012: wash-canceller scores 0 and is excluded');

    // (b) contraband_run: B2B post + refund wash nets to 0
    const contraWeek = findWeekForTheme('contraband_run');
    const contraTs = new Date(contraWeek * 7 * 86400_000 + 3600_000);
    for (let i = 0; i < 3; i++) {
      await pool.query(
        "INSERT INTO transactions (id, at, character_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',-500000,'b2b:post')",
        [crypto.randomUUID(), contraTs, washHuman.id],
      );
      await pool.query(
        "INSERT INTO transactions (id, at, character_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',500000,'b2b:refund')",
        [crypto.randomUUID(), contraTs, washHuman.id],
      );
    }
    const contraBoard = await weeklyOperationsCupBoard(pool, contraWeek);
    assert.ok(!contraBoard.leaders.humans.some((h) => h.characterId === washHuman.id), 'R2-H1-012: B2B wash-cancel excluded');

    // (c) civic_concrete: commission:stipend (character_id IS NULL, account_id populated) scores cleanly!
    const civicWeek = findWeekForTheme('civic_concrete');
    const civicTs = new Date(civicWeek * 7 * 86400_000 + 3600_000);
    const civicBoss = await mk('Civic StipBoss', { cash: 3_000_000 });
    const gCivic = await foundGang(civicBoss, 'Civic Syndicate', 'CVC', 2_000_000);
    const cStip = await call('POST', '/v1/commission/stipend', { token: civicBoss.token, body: { amount: 1_000_000 } });
    assert.equal(cStip.code, 200, JSON.stringify(cStip.body));
    // Shift ONLY the commission:stipend ledger timestamp into civicWeek so we verify stipend attribution alone
    await pool.query(
      "UPDATE transactions SET at=$1 WHERE reason='commission:stipend' AND counterparty=$2",
      [civicTs, gCivic],
    );
    const civicBoard = await weeklyOperationsCupBoard(pool, civicWeek);
    assert.ok(
      civicBoard.leaders.humans.some((h) => h.characterId === civicBoss.id && h.score >= 1000),
      `R2-H1-012: commission:stipend credited in civic_concrete week (${JSON.stringify(civicBoard.leaders.humans)})`,
    );

    // (d) settleWeeklyOperationsCup clamps hot_loot_pity at HOT_LOOT_CONFIG.PITY_MAX
    await pool.query(
      'INSERT INTO character_tactical_state (actor_id, hot_loot_pity) VALUES ($1, $2) ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity=$2',
      [legitHuman.id, HOT_LOOT_CONFIG.PITY_MAX],
    );
    const cupSettle = await settleWeeklyOperationsCup(pool, bountyWeek);
    assert.equal(cupSettle.settled, true);
    const pityAfter = Number((await pool.query('SELECT hot_loot_pity FROM character_tactical_state WHERE actor_id=$1', [legitHuman.id])).rows[0].hot_loot_pity);
    assert.equal(pityAfter, HOT_LOOT_CONFIG.PITY_MAX, 'R2-H1-012: settleWeeklyOperationsCup clamps pity to HOT_LOOT_CONFIG.PITY_MAX');

    await call('POST', '/v1/gangs/leave', { token: civicBoss.token });
    console.log('✓ R2-H1-012 verified');
  }

  // ── 5. R2-H4-003: Flashpoints Co-op Canonical Lock Order (advisory_xact_lock -> characters) ──
  {
    const fp = flashpointOf();
    const fpUser = await mk('FP Lock User');
    await pool.query('UPDATE characters SET loc=$2, nerve=50 WHERE id=$1', [fpUser.id, fp.districtId]);

    // Trace exact SQL acquisition order of createFlashpointCoopLockHooks
    const lockOrder = [];
    const hooks = createFlashpointCoopLockHooks(fpUser.accountId, fp.slot);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const tracingClient = {
        query: async (sql, params) => {
          const s = String(sql);
          if (s.includes('pg_advisory_xact_lock')) lockOrder.push('advisory');
          if (s.includes('FROM characters') && s.includes('FOR UPDATE')) lockOrder.push('characters');
          return client.query(sql, params);
        },
      };
      await hooks.beforeCharacterLock(tracingClient, fpUser.accountId);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    assert.equal(lockOrder[0], 'advisory', `R2-H4-003: advisory lock acquired FIRST (order=${JSON.stringify(lockOrder)})`);
    assert.equal(lockOrder[1], 'characters', `R2-H4-003: characters lock acquired SECOND (order=${JSON.stringify(lockOrder)})`);

    // Live HTTP join also succeeds cleanly with canonical hooks
    const joinRes = await call('POST', '/v1/flashpoints/coop/join', {
      token: fpUser.token,
      body: { roleId: 'lookout' },
    });
    assert.equal(joinRes.code, 200, JSON.stringify(joinRes.body));
    console.log('✓ R2-H4-003 verified');
  }

  // ── 6. R2-H4-010 & R2-H6-006: serviceGangWarBonds prelockedCharIds Enforcement + 7-Day Pro-Rating + season_tribute Decrement ──
  {
    const bondBoss = await mk('WarBond Boss', { cash: 3_000_000 });
    const bondHolder = await mk('WarBond Buyer', { cash: 1_000_000 });
    const gBond = await foundGang(bondBoss, 'Bond Maturity Fam', 'BMF', 1_000_000);

    // Issue $100,000 bond @ 35% yield (repay_cap = $135,000), 30% rev-share
    const iss = await call('POST', '/v1/gangs/bonds', {
      token: bondBoss.token,
      body: { principal: 100_000, yieldBps: 3500, revShareBps: 3000 },
    });
    assert.equal(iss.code, 200, JSON.stringify(iss.body));
    const bondId = iss.body.bondId;
    assert.equal((await call('POST', `/v1/gangs/bonds/${bondId}/buy`, { token: bondHolder.token })).code, 200);

    // (a) R2-H4-010: Passing prelockedCharIds that omits bondHolder rejects with retryable contention
    const cTest = await pool.connect();
    try {
      await cTest.query('BEGIN');
      await assert.rejects(
        () => serviceGangWarBonds(cTest, gBond, 100_000, undefined, null, new Set([bondBoss.id])),
        (err) => err?.code === 'contention',
        'R2-H4-010: serviceGangWarBonds fails closed when bondholder is missing from prelockedCharIds',
      );
      await cTest.query('ROLLBACK');
    } finally {
      cTest.release();
    }

    // (b) R2-H6-006 day-0: massive $1,000,000 inflow at minute 0 MUST cap at principal ($100,000 gross / $95,000 net), NOT $135,000!
    const holderBefore0 = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [bondHolder.id])).rows[0].cash);
    const cDay0 = await pool.connect();
    let diverted0 = 0;
    try {
      await cDay0.query('BEGIN');
      await cDay0.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [bondHolder.id]);
      diverted0 = await serviceGangWarBonds(cDay0, gBond, 1_000_000, undefined, null, new Set([bondHolder.id]));
      await cDay0.query('COMMIT');
    } finally {
      cDay0.release();
    }
    assert.ok(diverted0 <= 100_500, `R2-H6-006: day-0 automatic service capped at principal (~$100k), got ${diverted0}`);
    const holderAfter0 = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [bondHolder.id])).rows[0].cash);
    assert.ok(holderAfter0 - holderBefore0 < 100_000, 'R2-H6-006: holder cannot extract instant day-0 yield profit via automatic service');
    const b0Row = (await pool.query('SELECT status, repaid FROM gang_war_bonds WHERE id=$1', [bondId])).rows[0];
    assert.equal(b0Row.status, 'repaid');

    // (c) R2-H6-006 day-7 matured bond: pays full yield AND decrements gangs.season_tribute & lifetime_tribute by yieldPaid
    const iss2 = await call('POST', '/v1/gangs/bonds', {
      token: bondBoss.token,
      body: { principal: 100_000, yieldBps: 3500, revShareBps: 3000 },
    });
    assert.equal(iss2.code, 200);
    const bondId2 = iss2.body.bondId;
    assert.equal((await call('POST', `/v1/gangs/bonds/${bondId2}/buy`, { token: bondHolder.token })).code, 200);
    await pool.query("UPDATE gang_war_bonds SET funded_at = now() - interval '8 days' WHERE id=$1", [bondId2]);

    const tribBefore = Number((await pool.query('SELECT season_tribute FROM gangs WHERE id=$1', [gBond])).rows[0].season_tribute);
    const cDay7 = await pool.connect();
    let diverted7 = 0;
    try {
      await cDay7.query('BEGIN');
      await cDay7.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [bondHolder.id]);
      diverted7 = await serviceGangWarBonds(cDay7, gBond, 1_000_000, undefined, null, new Set([bondHolder.id]));
      await cDay7.query('COMMIT');
    } finally {
      cDay7.release();
    }
    assert.equal(diverted7, 135_000, 'R2-H6-006: 7-day matured bond services full $135,000');
    const tribAfter = Number((await pool.query('SELECT season_tribute FROM gangs WHERE id=$1', [gBond])).rows[0].season_tribute);
    assert.equal(tribBefore - tribAfter, 35_000, 'R2-H6-006: serviceGangWarBonds decrements season_tribute by yieldPaid ($35,000)');

    await call('POST', '/v1/gangs/leave', { token: bondBoss.token });
    console.log('✓ R2-H4-010 & R2-H6-006 verified');
  }

  // ── 7. R2-H6-012: Heist Leader Self-Rat Block & Standby Family Teammate Protection ──
  {
    const hBoss = await mk('Traitor HeistBoss', { cash: 500_000 });
    const hStandby = await mk('Standby Ally', { cash: 100_000 });
    const hOpenJoiner = await mk('Open Joiner', { cash: 100_000 });
    const gTraitor = await foundGang(hBoss, 'Traitor Fam', 'TRT', 0);
    assert.equal((await call('POST', `/v1/gangs/${gTraitor}/join`, { token: hStandby.token })).code, 200);
    assert.equal((await call('POST', '/v1/heists/standby', { token: hStandby.token, body: { ready: true } })).code, 200);

    // Plan payroll ($10k stake), draft standby family ally, attempt leader self-rat -> BLOCKED
    const p1 = await call('POST', '/v1/heists/plan', { token: hBoss.token, body: { job: 'payroll', role: 'muscle' } });
    assert.equal(p1.code, 200, JSON.stringify(p1.body));
    const hid1 = p1.body.id;
    const rec = await call('POST', `/v1/heists/${hid1}/recruit-standby`, { token: hBoss.token, body: {} });
    assert.equal(rec.code, 200, JSON.stringify(rec.body));
    assert.equal(rec.body.recruitedId, hStandby.id);

    const selfRat = await call('POST', `/v1/heists/${hid1}/rat`, { token: hBoss.token });
    assert.equal(selfRat.code, 400, 'R2-H6-012: leader cannot self-rat heist with standby teammate');
    assert.equal(selfRat.body.error, 'leader_rat');

    // Standby teammate / any member cannot rat a standby-drafted heist either
    const standbyRat = await call('POST', `/v1/heists/${hid1}/rat`, { token: hStandby.token });
    assert.equal(standbyRat.code, 400, 'R2-H6-012: standby-drafted heist is rat-protected');
    assert.equal(standbyRat.body.error, 'standby_protected');
    assert.equal((await call('POST', `/v1/heists/${hid1}/leave`, { token: hBoss.token })).code, 200);

    // Open-board joiner protection: leader cannot self-rat once another real player joins
    const p2 = await call('POST', '/v1/heists/plan', { token: hBoss.token, body: { job: 'payroll', role: 'muscle' } });
    assert.equal(p2.code, 200);
    const hid2 = p2.body.id;
    assert.equal((await call('POST', `/v1/heists/${hid2}/join`, { token: hOpenJoiner.token })).code, 200);
    const leaderOpenRat = await call('POST', `/v1/heists/${hid2}/rat`, { token: hBoss.token });
    assert.equal(leaderOpenRat.code, 400, 'R2-H6-012: leader cannot self-rat open-board heist with real joiner');
    assert.equal(leaderOpenRat.body.error, 'leader_rat');
    // Non-leader joiner on non-standby heist CAN still rat (preserves test/heists.js:148)
    const joinerRat = await call('POST', `/v1/heists/${hid2}/rat`, { token: hOpenJoiner.token });
    assert.equal(joinerRat.code, 200, 'non-leader normal joiner can still rat');
    assert.equal((await call('POST', `/v1/heists/${hid2}/leave`, { token: hBoss.token })).code, 200);

    // Pre-ratting alone blocks real joiners from walking into a leader-ratted trap
    const p3 = await call('POST', '/v1/heists/plan', { token: hBoss.token, body: { job: 'payroll', role: 'muscle' } });
    assert.equal(p3.code, 200);
    const hid3 = p3.body.id;
    assert.equal((await call('POST', `/v1/heists/${hid3}/rat`, { token: hBoss.token })).code, 200);
    const walkInTrap = await call('POST', `/v1/heists/${hid3}/join`, { token: hOpenJoiner.token });
    assert.equal(walkInTrap.code, 400);
    assert.equal(walkInTrap.body.error, 'heist_ratted', 'R2-H6-012: joinHeist refuses leader-ratted trap');
    assert.equal((await call('POST', `/v1/heists/${hid3}/leave`, { token: hBoss.token })).code, 200);

    await call('POST', '/v1/gangs/leave', { token: hStandby.token });
    await call('POST', '/v1/gangs/leave', { token: hBoss.token });
    console.log('✓ R2-H6-012 verified');
  }

  // ── 8. R2-H6-013: resolveLockedWarPair Anti-Shell-Gang Guard & Boss-Account 72h War Truce ──
  {
    const farmBoss = await mk('WarFarm Alpha', { cash: 1_000_000 });
    const shellBoss = await mk('Shell Gang Boss', { cash: 500_000 });
    const gFarm = await foundGang(farmBoss, 'WarFarm Cartel', 'WFC', 500_000);
    const gShell = await foundGang(shellBoss, 'Fresh Shell', 'FSH', 0);

    const steelBefore = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [farmBoss.id])).rows[0].shipment || 0);
    const prestBefore = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [farmBoss.accountId])).rows[0].prestige || 0);

    assert.equal((await call('POST', `/v1/gangs/war/${gShell}`, { token: farmBoss.token, body: {} })).code, 200);
    await pool.query(
      "UPDATE gangs SET war_score_us=1, war_score_them=0, war_until = now() - interval '1 minute' WHERE id=$1",
      [gFarm],
    );
    await pool.query(
      "UPDATE gangs SET war_score_us=0, war_score_them=1, war_until = now() - interval '1 minute' WHERE id=$1",
      [gShell],
    );
    const settled = await settleWars(pool);
    assert.ok(settled.settled >= 1);

    const farmGangRow = (await pool.query('SELECT wars_won, season_wars FROM gangs WHERE id=$1', [gFarm])).rows[0];
    assert.equal(Number(farmGangRow.wars_won), 0, 'R2-H6-013: shell gang war expiry grants 0 wars_won');
    assert.equal(Number(farmGangRow.season_wars), 0, 'R2-H6-013: shell gang war expiry grants 0 season_wars');
    const steelAfter = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [farmBoss.id])).rows[0].shipment || 0);
    const prestAfter = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [farmBoss.accountId])).rows[0].prestige || 0);
    assert.equal(steelAfter, steelBefore, 'R2-H6-013: shell gang war expiry grants 0 Cut Swiss Steel');
    assert.equal(prestAfter, prestBefore, 'R2-H6-013: shell gang war expiry grants 0 Prestige');

    // Dissolve & refound shell gang under same boss account -> STILL blocked by 72h boss-account war truce!
    assert.equal((await call('POST', '/v1/gangs/leave', { token: shellBoss.token })).code, 200);
    const gShell2 = await foundGang(shellBoss, 'Fresh Shell Two', 'FS2', 0);
    const reDecl = await call('POST', `/v1/gangs/war/${gShell2}`, { token: farmBoss.token, body: {} });
    assert.equal(reDecl.code, 400, 'R2-H6-013: dissolve-refound shell gang cannot bypass 72h post-war truce');
    assert.equal(reDecl.body.error, 'war_truce');

    // Legitimate war (rival with >= $100k lifetime tribute) DOES award wars_won, season_wars, +2 Steel, +10 Prestige
    const realRival = await mk('Real Rival Boss', { cash: 1_000_000 });
    const gReal = await foundGang(realRival, 'Real Rival Fam', 'RRF', 200_000);
    assert.equal((await call('POST', `/v1/gangs/war/${gReal}`, { token: farmBoss.token, body: {} })).code, 200);
    await pool.query(
      "UPDATE gangs SET war_score_us=2, war_score_them=0, war_until = now() - interval '1 minute' WHERE id=$1",
      [gFarm],
    );
    await pool.query(
      "UPDATE gangs SET war_score_us=0, war_score_them=2, war_until = now() - interval '1 minute' WHERE id=$1",
      [gReal],
    );
    await settleWars(pool);
    const farmRow2 = (await pool.query('SELECT wars_won, season_wars FROM gangs WHERE id=$1', [gFarm])).rows[0];
    assert.equal(Number(farmRow2.wars_won), 1, 'R2-H6-013: mature/funded rival war awards wars_won');
    assert.equal(Number(farmRow2.season_wars), 1, 'R2-H6-013: mature/funded rival war awards season_wars');
    const steelLegit = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [farmBoss.id])).rows[0].shipment || 0);
    const prestLegit = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [farmBoss.accountId])).rows[0].prestige || 0);
    assert.equal(steelLegit, steelBefore + 2, 'R2-H6-013: legitimate war awards +2 Cut Swiss Steel');
    assert.equal(prestLegit, prestBefore + 10, 'R2-H6-013: legitimate war awards +10 Prestige');

    await call('POST', '/v1/gangs/leave', { token: shellBoss.token });
    await call('POST', '/v1/gangs/leave', { token: realRival.token });
    await call('POST', '/v1/gangs/leave', { token: farmBoss.token });
    console.log('✓ R2-H6-013 verified');
  }

  // ── 9. R2-H3-007 (Gang Cash Stipend Guards): Post-Death Heir Lockout, Cooldown, and Daily Cap ──
  {
    const sBoss = await mk('Stipend WashBoss', { cash: 5_000_000 });
    const sHeir = await mk('Fresh Heir Wash', { respect: 0 });
    const sVet = await mk('Vet Member', { respect: PACING.LEVEL_DIVISOR * 10 * 10 }); // Lv10 -> $250k daily cap
    const gStip = await foundGang(sBoss, 'Stipend Guard Fam', 'SGF', 3_000_000);
    assert.equal((await call('POST', `/v1/gangs/${gStip}/join`, { token: sHeir.token })).code, 200);
    assert.equal((await call('POST', `/v1/gangs/${gStip}/join`, { token: sVet.token })).code, 200);

    // Fresh post-death heir (bloodline row within 24h) is blocked
    await pool.query(
      "INSERT INTO bloodline (account_id, generation, name, died_at, cause, level) VALUES ($1, 1, 'Dead Gen1', now(), 'whacked', 30)",
      [sHeir.accountId],
    );
    const heirBlocked = await call('POST', '/v1/gangs/stipend/cash', {
      token: sBoss.token,
      body: { characterId: sHeir.id, amount: 50_000 },
    });
    assert.equal(heirBlocked.code, 400, 'R2-H3-007: fresh post-death heir blocked from family cash stipends for 24h');
    assert.equal(heirBlocked.body.error, 'heir_cooldown');

    // Level-10 vet member: over daily cap ($250k) blocked with 'cap'
    const overCap = await call('POST', '/v1/gangs/stipend/cash', {
      token: sBoss.token,
      body: { characterId: sVet.id, amount: 300_000 },
    });
    assert.equal(overCap.code, 400);
    assert.equal(overCap.body.error, 'cap', 'R2-H3-007: daily stipend cap enforced per recipient');

    // Valid first stipend succeeds, immediate back-to-back call blocked by 1h cooldown
    const okStip = await call('POST', '/v1/gangs/stipend/cash', {
      token: sBoss.token,
      body: { characterId: sVet.id, amount: 100_000 },
    });
    assert.equal(okStip.code, 200, JSON.stringify(okStip.body));
    const cdStip = await call('POST', '/v1/gangs/stipend/cash', {
      token: sBoss.token,
      body: { characterId: sVet.id, amount: 50_000 },
    });
    assert.equal(cdStip.code, 400);
    assert.equal(cdStip.body.error, 'cooldown', 'R2-H3-007: back-to-back stipend calls blocked by cooldown');

    await call('POST', '/v1/gangs/leave', { token: sHeir.token });
    await call('POST', '/v1/gangs/leave', { token: sVet.token });
    await call('POST', '/v1/gangs/leave', { token: sBoss.token });
    console.log('✓ R2-H3-007 (gang cash stipend guards) verified');
  }

  // ── 10. R2-H5-006 (Solitary Confinement inHole) & R2-H3-008 (Bleeding Join Guards) ──
  {
    const inmate = await mk('Solitary Inmate', { cash: 300_000 });
    const gSolo = await foundGang(inmate, 'Hole Test Fam', 'HTF', 0);

    // Put inmate in solitary confinement (jail_until + hole_until active)
    await pool.query(
      "UPDATE characters SET jail_until = now() + interval '30 minutes', hole_until = now() + interval '30 minutes' WHERE id=$1",
      [inmate.id],
    );

    const holeCrew = await call('POST', '/v1/crew', { token: inmate.token, body: { name: 'Hole Crew' } });
    assert.equal(holeCrew.code, 400);
    assert.equal(holeCrew.body.error, 'hole', 'R2-H5-006: POST /v1/crew blocked in solitary');

    const holeLeave = await call('POST', '/v1/gangs/leave', { token: inmate.token });
    assert.equal(holeLeave.code, 400);
    assert.equal(holeLeave.body.error, 'hole', 'R2-H5-006: POST /v1/gangs/leave blocked in solitary');

    const holeStandby = await call('POST', '/v1/heists/standby', { token: inmate.token, body: { ready: true } });
    assert.equal(holeStandby.code, 400);
    assert.equal(holeStandby.body.error, 'hole', 'R2-H5-006: POST /v1/heists/standby blocked in solitary');

    // Release inmate from solitary, form crew, re-enter solitary -> leave/invite/recruiting all blocked
    await pool.query('UPDATE characters SET jail_until=NULL, hole_until=NULL WHERE id=$1', [inmate.id]);
    const mkCrew = await call('POST', '/v1/crew', { token: inmate.token, body: { name: 'Hole Crew Live' } });
    assert.equal(mkCrew.code, 200, JSON.stringify(mkCrew.body));
    const crewId = mkCrew.body.id;

    // R2-H3-008: While inmate is bleeding out, outsiders cannot join inmate's gang or accept crew invite
    const outsider = await mk('Bleed Joiner');
    assert.equal((await call('POST', '/v1/crew/invite', { token: inmate.token, body: { name: outsider.name } })).code, 200);
    await pool.query(
      "INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, expires_at) VALUES ($1, $2, $3, $4, $5, '{}', 'bleeding', now() + interval '2 minutes')",
      [inmate.id, inmate.accountId, outsider.id, outsider.accountId, outsider.name],
    );
    const bleedGangJoin = await call('POST', `/v1/gangs/${gSolo}/join`, { token: outsider.token });
    assert.equal(bleedGangJoin.code, 400);
    assert.equal(bleedGangJoin.body.error, 'bleeding', 'R2-H3-008: joinGang blocked while member is bleeding out');

    const bleedCrewAcc = await call('POST', `/v1/crew/accept/${crewId}`, { token: outsider.token });
    assert.equal(bleedCrewAcc.code, 400);
    assert.equal(bleedCrewAcc.body.error, 'bleeding', 'R2-H3-008: crew acceptInvite blocked while member is bleeding out');

    await pool.query('DELETE FROM bleed_outs WHERE victim_id=$1', [inmate.id]);
    await pool.query(
      "UPDATE characters SET jail_until = now() + interval '30 minutes', hole_until = now() + interval '30 minutes' WHERE id=$1",
      [inmate.id],
    );
    const holeCrewLeave = await call('POST', '/v1/crew/leave', { token: inmate.token });
    assert.equal(holeCrewLeave.code, 400);
    assert.equal(holeCrewLeave.body.error, 'hole', 'R2-H5-006: POST /v1/crew/leave blocked in solitary');

    await pool.query('UPDATE characters SET jail_until=NULL, hole_until=NULL WHERE id=$1', [inmate.id]);
    await call('POST', '/v1/crew/leave', { token: inmate.token });
    await call('POST', '/v1/gangs/leave', { token: inmate.token });
    console.log('✓ R2-H5-006 & R2-H3-008 verified');
  }

  // ── 11. §10.4 Zero-Drift Ledger Invariants ──
  {
    const inv = await runLedgerInvariants(pool, { alert: false });
    const bad = inv.checks.filter((c) => !c.ok);
    assert.deepEqual(bad, [], `§10.4 invariant drift detected: ${JSON.stringify(bad)}`);
    console.log(`✓ §10.4 ledger invariants passed (${inv.checks.length} checks, 0 drift)`);
  }

  console.log('🎉 ALL ROUND 2 FIXER F3 REGRESSION TESTS PASSED (12+ fixes + §10.4 zero drift)');
} finally {
  await app.close();
}
