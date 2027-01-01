// Regression suite for Audit Fix Group G1 (G1_GANGS_WAR_GOV) — all 24 verified findings
// (D1-001..D1-004, D1-006, D1-007, D1-009..D1-026) + §10.4 zero-drift ledger invariants.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.SEASON_MOD = 'dead_quiet';
process.env.SEASON_PHASE = 'regular';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { COMMISSION, PACING, weekOf } from '../src/rules.ts';
import { commissionStandingOf } from '../src/commission.ts';
import { activeReferendumEffects, referendumCycleOf } from '../src/referendum.ts';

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

const mk = async (name, { respect = PACING.LEVEL_DIVISOR * 15 * 15, cash = 0 } = {}) => {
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
  // ── D1-001: War Truce Bait-and-Switch Treasury Drain via Missing assertNoPendingTruceOffer ──
  {
    const b1 = await mk('TruceBoss One', { cash: 3_000_000 });
    const b2 = await mk('TruceBoss Two', { cash: 3_000_000 });
    const npcFounder = await mk('NpcVassal Host', { cash: 100_000 });
    const g1 = await foundGang(b1, 'Truce Fam One', 'TR1', 2_000_000);
    const g2 = await foundGang(b2, 'Truce Fam Two', 'TR2', 500_000);
    const npcG = await foundGang(npcFounder, 'Truce Npc Out', 'TN1', 0);
    await pool.query('UPDATE gangs SET npc_flag=true WHERE id=$1', [npcG]);

    const decl = await call('POST', `/v1/gangs/war/${g2}`, { token: b1.token, body: {} });
    assert.equal(decl.code, 200, JSON.stringify(decl.body));

    const prop = await call('POST', '/v1/gangs/war/truce', {
      token: b1.token,
      body: { action: 'propose', reparationsBps: 2000 },
    });
    assert.equal(prop.code, 200, JSON.stringify(prop.body));

    // All owned treasury-spending routes must reject with truce_pending
    const lob = await call('POST', '/v1/commission/lobby', {
      token: b1.token,
      body: { motionKind: 'decree', motionId: 'pax', amount: 100_000, fromTreasury: true },
    });
    assert.equal(lob.code, 400);
    assert.equal(lob.body.error, 'truce_pending', 'D1-001: postLobbyPot blocks spend during pending truce');

    const dec = await call('POST', '/v1/commission/propose', {
      token: b1.token,
      body: { decree: 'pax' },
    });
    assert.equal(dec.code, 400);
    assert.equal(dec.body.error, 'truce_pending', 'D1-001: proposeDecree blocks spend during pending truce');

    const wa = await call('POST', '/v1/gangs/war/action', {
      token: b1.token,
      body: { actionId: 'precinct_tipoff' },
    });
    assert.equal(wa.code, 400);
    assert.equal(wa.body.error, 'truce_pending', 'D1-001: executeWarAction blocks spend during pending truce');

    const nw = await call('POST', `/v1/npcfamily/${npcG}/war`, { token: b1.token });
    assert.equal(nw.code, 400);
    assert.equal(nw.body.error, 'truce_pending', 'D1-001: declareNpcWar blocks spend during pending truce');

    // D1-014: Accept truce -> enforces 72h post-war truce cooldown & cleans up family_war_contributions
    const wid = [g1, g2].sort().join(':');
    await pool.query(
      'INSERT INTO family_war_contributions (war_id, gang_id, character_id, points) VALUES ($1,$2,$3,5)',
      [wid, g1, b1.id],
    );
    const acc = await call('POST', '/v1/gangs/war/truce', { token: b2.token, body: { action: 'accept' } });
    assert.equal(acc.code, 200, JSON.stringify(acc.body));
    assert.ok(acc.body.reparations > 300_000, `D1-001: full reparations paid (${acc.body.reparations})`);
    assert.ok(acc.body.truceUntil, 'D1-014: truce settlement returns truceUntil');

    const staleContribs = Number((await pool.query(
      'SELECT COUNT(*) n FROM family_war_contributions WHERE war_id=$1',
      [wid],
    )).rows[0].n);
    assert.equal(staleContribs, 0, 'D1-014: family_war_contributions cleared on negotiated war truce');

    const reDecl = await call('POST', `/v1/gangs/war/${g2}`, { token: b1.token, body: {} });
    assert.equal(reDecl.code, 400);
    assert.equal(reDecl.body.error, 'war_truce', 'D1-014: 72h post-war truce blocks immediate re-declaration');

    // Clean up b1/b2 gangs so later tests have clean Commission seats
    await call('POST', '/v1/gangs/leave', { token: b1.token });
    await call('POST', '/v1/gangs/leave', { token: b2.token });
    await call('POST', '/v1/gangs/leave', { token: npcFounder.token });
    console.log('✓ D1-001 & D1-014 verified');
  }

  // ── D1-002 & D1-018: Commission Dissolve-Refound Farming & Provisional Ordinance Flip ──
  {
    const farmer = await mk('CommFarmer', { cash: 3_000_000 });
    const g1 = await foundGang(farmer, 'Farm One', 'FM1', 500_000);
    const rep0 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [farmer.id])).rows[0].respect);
    const sc0 = Number((await pool.query('SELECT statecraft FROM account_persistent WHERE account_id=$1', [farmer.accountId])).rows[0].statecraft);

    const v1 = await call('POST', '/v1/commission/vote', { token: farmer.token, body: { decree: 'pax' } });
    assert.equal(v1.code, 200, JSON.stringify(v1.body));
    assert.equal(v1.body.statesmanRespectGained, 35);

    const o1 = await call('POST', '/v1/commission/ordinances/vote', { token: farmer.token, body: { ordinance: 'prohibition_crackdown' } });
    assert.equal(o1.code, 200, JSON.stringify(o1.body));
    assert.equal(o1.body.statesmanRespectGained, 25);

    const p1 = await call('POST', '/v1/commission/propose', { token: farmer.token, body: { decree: 'pax' } });
    assert.equal(p1.code, 200, JSON.stringify(p1.body));

    const repAfter1 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [farmer.id])).rows[0].respect);
    const scAfter1 = Number((await pool.query('SELECT statecraft FROM account_persistent WHERE account_id=$1', [farmer.accountId])).rows[0].statecraft);
    assert.ok(repAfter1 > rep0, 'first vote/ordinance grants respect');
    assert.equal(scAfter1, sc0 + COMMISSION.STATECRAFT_VOTE + 1 + COMMISSION.STATECRAFT_PROPOSE);

    // Dissolve and re-found in the same week
    await call('POST', '/v1/gangs/leave', { token: farmer.token });
    await foundGang(farmer, 'Farm Two', 'FM2', 500_000);

    const v2 = await call('POST', '/v1/commission/vote', { token: farmer.token, body: { decree: 'open_season' } });
    assert.equal(v2.code, 200, JSON.stringify(v2.body));
    assert.equal(v2.body.statesmanRespectGained, 0, 'D1-002: second decree vote after dissolve-refound earns 0 respect');

    // D1-018: switching provisional ordinance after dissolve-refound is blocked by 12h per-account cooldown
    const oFlip = await call('POST', '/v1/commission/ordinances/vote', { token: farmer.token, body: { ordinance: 'open_skies' } });
    assert.equal(oFlip.code, 400);
    assert.equal(oFlip.body.error, 'cooldown', 'D1-018: provisional ordinance flip blocked across dissolve-refound');

    // Re-voting the SAME ordinance is allowed but grants 0 extra respect/statecraft
    const oSame = await call('POST', '/v1/commission/ordinances/vote', { token: farmer.token, body: { ordinance: 'prohibition_crackdown' } });
    assert.equal(oSame.code, 200, JSON.stringify(oSame.body));
    assert.equal(oSame.body.statesmanRespectGained, 0, 'D1-002: second ordinance vote after dissolve-refound earns 0 respect');

    const p2 = await call('POST', '/v1/commission/propose', { token: farmer.token, body: { decree: 'open_season' } });
    assert.equal(p2.code, 200, JSON.stringify(p2.body));

    const repAfter2 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [farmer.id])).rows[0].respect);
    const scAfter2 = Number((await pool.query('SELECT statecraft FROM account_persistent WHERE account_id=$1', [farmer.accountId])).rows[0].statecraft);
    assert.equal(repAfter2, repAfter1, 'D1-002: zero extra Respect farmed via dissolve-refound');
    assert.equal(scAfter2, scAfter1, 'D1-002: zero extra Statecraft farmed via dissolve-refound');

    // Settle open proposals cleanly before leaving (no dangling commission escrow drift)
    await call('POST', '/v1/gangs/leave', { token: farmer.token });
    await pool.query('DELETE FROM commission_ordinance_votes');
    await pool.query('DELETE FROM commission_votes');
    assert.ok(g1);
    console.log('✓ D1-002 & D1-018 verified');
  }

  // ── D1-003: NPC Family Empire Immunity Shield ──
  {
    const npcHost = await mk('Npc Boss Man', { cash: 3_000_000 });
    const mole = await mk('Npc Mole Player', { respect: PACING.LEVEL_DIVISOR * 25 * 25, cash: 3_000_000 });
    const npcGang = await foundGang(npcHost, 'Lombardo Test', 'LMB', 2_000_000);
    await pool.query('UPDATE gangs SET npc_flag=true WHERE id=$1', [npcGang]);

    assert.equal((await call('POST', `/v1/gangs/${npcGang}/join`, { token: mole.token })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/promote', {
      token: mole.token,
      body: { characterId: mole.id, role: 'underboss' },
    })).code, 200);

    // Every empire mutation must be blocked with error:'npc'
    for (const [method, url, body] of [
      ['POST', '/v1/gangs/recruiting', { openJoin: false }],
      ['POST', '/v1/districts/brick/seize', {}],
      ['POST', '/v1/districts/canal/seize', {}],
      ['POST', '/v1/gangs/war/cartel', { factionId: 'los_muertos' }],
      ['POST', '/v1/gangs/bonds', { principal: 100_000, yieldBps: 2000, revShareBps: 1500 }],
      ['POST', '/v1/gangs/stipend/cash', { characterId: mole.id, amount: 10_000 }],
      ['POST', '/v1/sov/canal/build', { windowHour: 1 }],
      ['POST', '/v1/territory/canal/establish', { kind: 'numbers' }],
    ]) {
      const r = await call(method, url, { token: mole.token, body });
      assert.equal(r.code, 400, `D1-003 ${method} ${url} should fail, got ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, 'npc', `D1-003 ${method} ${url} expected 'npc', got ${JSON.stringify(r.body)}`);
    }

    await call('POST', '/v1/gangs/leave', { token: mole.token });
    await call('POST', '/v1/gangs/leave', { token: npcHost.token });
    console.log('✓ D1-003 verified');
  }

  // ── D1-004: Throwaway-Gang Dissolve-Forfeit wars_won & Commission Standing Taper ──
  {
    const farmer = await mk('WarFarmer Boss', { cash: 500_000 });
    const feeder = await mk('WarFeeder Boss', { cash: 500_000 });
    const gFarm = await foundGang(farmer, 'WarFarm Crew', 'WFC', 200_000);
    const gFeed = await foundGang(feeder, 'Throwaway One', 'TH1', 0);

    const decl = await call('POST', `/v1/gangs/war/${gFeed}`, { token: farmer.token, body: {} });
    assert.equal(decl.code, 200, JSON.stringify(decl.body));
    const lv = await call('POST', '/v1/gangs/leave', { token: feeder.token });
    assert.equal(lv.code, 200);

    const row = (await pool.query('SELECT wars_won, season_wars FROM gangs WHERE id=$1', [gFarm])).rows[0];
    assert.equal(Number(row.wars_won), 0, 'D1-004: instant throwaway dissolve awards 0 wars_won');
    assert.equal(Number(row.season_wars), 0, 'D1-004: instant throwaway dissolve awards 0 season_wars');

    // Verify commissionStandingOf tapers season_wars above 5
    const s5 = commissionStandingOf(0, 5);
    const s100 = commissionStandingOf(0, 100);
    assert.equal(s5, 50_000);
    assert.ok(s100 < 200_000, `D1-004: 100 season wars heavily tapered (${s100} << 1,000,000)`);

    await call('POST', '/v1/gangs/leave', { token: farmer.token });
    console.log('✓ D1-004 verified');
  }

  // ── D1-006, D1-012, D1-015, D1-022: War Bonds (Dissolve Block, Pro-Rata Yield, Vig -> street_tax, Pre-Auth) ──
  {
    const boss = await mk('Bond Boss', { cash: 12_000_000 });
    const investor = await mk('Bond Investor', { cash: 26_000_000 });
    const outsider = await mk('NoGang Probe', { cash: 50_000 });
    const gBond = await foundGang(boss, 'Bond Syndicate', 'BDS', 10_500_000);

    // Issue $1M bond at 3500 bps yield -> repay_cap = $1,350,000
    const iss = await call('POST', '/v1/gangs/bonds', {
      token: boss.token,
      body: { principal: 1_000_000, yieldBps: 3500, revShareBps: 2000 },
    });
    assert.equal(iss.code, 200, JSON.stringify(iss.body));
    const bondId = iss.body.bondId;

    const buy = await call('POST', `/v1/gangs/bonds/${bondId}/buy`, { token: investor.token, body: {} });
    assert.equal(buy.code, 200, JSON.stringify(buy.body));

    // D1-006: Last member cannot voluntarily leave/dissolve while active war bond exists
    const rug = await call('POST', '/v1/gangs/leave', { token: boss.token });
    assert.equal(rug.code, 400);
    assert.equal(rug.body.error, 'active_bonds', 'D1-006: voluntary dissolve blocked while active bonds exist');

    // D1-022: Outsider probing /stipend/cash, /stipend, and /bonds/:id/repay gets no_gang before touching victim
    for (const [url, body] of [
      ['/v1/gangs/stipend/cash', { characterId: boss.id, amount: 1000 }],
      ['/v1/gangs/stipend/cash', { characterId: 'nonexistent-char-id', amount: 1000 }],
      ['/v1/gangs/stipend', { characterId: boss.id, amount: 10 }],
      [`/v1/gangs/bonds/${bondId}/repay`, { amount: 1000 }],
    ]) {
      const pr = await call('POST', url, { token: outsider.token, body });
      assert.equal(pr.code, 400);
      assert.equal(pr.body.error, 'no_gang', `D1-022: ${url} pre-auth returns no_gang consistently`);
    }
    // Boss targeting non-member (real alive vs nonexistent) gets identical no_member (no alive-character oracle)
    const oracleReal = await call('POST', '/v1/gangs/stipend/cash', { token: boss.token, body: { characterId: outsider.id, amount: 1000 } });
    const oracleFake = await call('POST', '/v1/gangs/stipend/cash', { token: boss.token, body: { characterId: 'nonexistent-char-id', amount: 1000 } });
    assert.equal(oracleReal.body.error, 'no_member');
    assert.equal(oracleFake.body.error, 'no_member', 'D1-022: no alive-character oracle on stipend/cash');

    // D1-015: Automatic serviceGangWarBonds credits 5% vig into street_tax.pool
    await pool.query("UPDATE districts SET holder_gang=$1, npc_holder=NULL WHERE id='foundry'", [gBond]);
    const est = await call('POST', '/v1/territory/foundry/establish', { token: boss.token, body: { kind: 'numbers' } });
    assert.equal(est.code, 200, JSON.stringify(est.body));
    await pool.query("UPDATE territory_rackets SET last_income_at = now() - interval '6 hours' WHERE district_id='foundry'");
    const taxBefore = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
    const col = await call('POST', '/v1/territory/collect', { token: boss.token });
    assert.equal(col.code, 200, JSON.stringify(col.body));
    assert.ok(col.body.bondServiced > 0, 'D1-015: territory collect serviced active war bond');
    const expectedVig = Math.ceil(col.body.bondServiced * 0.05);
    const taxAfter = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
    assert.equal(taxAfter - taxBefore, expectedVig, 'D1-015: automatic war-bond coupon vig credited to street_tax.pool');

    // D1-012: Immediate manual early repayment caps yield pro-rata (no +35% instant treasury dump!)
    const invCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [investor.id])).rows[0].cash);
    const rep = await call('POST', `/v1/gangs/bonds/${bondId}/repay`, { token: boss.token, body: { amount: 'all' } });
    assert.equal(rep.code, 200, JSON.stringify(rep.body));
    assert.equal(rep.body.status, 'repaid');
    assert.ok(rep.body.paid <= 1_005_000, `D1-012: instant early buyback capped near principal (${rep.body.paid}), not $1.35M`);
    const invCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [investor.id])).rows[0].cash);
    assert.ok(invCashAfter - invCashBefore < 1_000_000, 'D1-012: outsider cannot extract net positive treasury cash on instant buyback');

    // Now that bond is repaid, voluntary leave succeeds!
    const leaveOk = await call('POST', '/v1/gangs/leave', { token: boss.token });
    assert.equal(leaveOk.code, 200, 'D1-006: leave succeeds once active war bonds are repaid');
    console.log('✓ D1-006, D1-012, D1-015, D1-022 verified');
  }

  // ── D1-007, D1-019, D1-024, D1-026: SOV Cooldown Preservation, Breach Fortify, Self-Contest, Dissolved-Holder Contest ──
  {
    const bA = await mk('Sov Boss A', { cash: 5_000_000 });
    const bB = await mk('Sov Boss B', { cash: 5_000_000 });
    const gA = await foundGang(bA, 'Sov Family A', 'SVA', 3_000_000);
    const gB = await foundGang(bB, 'Sov Family B', 'SVB', 3_000_000);

    await pool.query("UPDATE districts SET holder_gang=$1, npc_holder=NULL, garrison=350000, contest_until=NULL WHERE id='brick'", [gB]);
    const curHr = new Date().getUTCHours();

    // D1-024 part 1: Holder cannot open a self-contest on own uncontested district
    const selfClaim = await call('POST', '/v1/districts/brick/claim', { token: bB.token, body: { amount: 500_000 } });
    assert.equal(selfClaim.code, 400);
    assert.equal(selfClaim.body.error, 'not_contested', 'D1-024: holder cannot open self-contest on uncontested district');

    // Build Tier-1 Outpost on brick (uncontested) -> siege & raze it -> cooldown must persist!
    const bld = await call('POST', '/v1/sov/brick/build', { token: bB.token, body: { windowHour: curHr } });
    assert.equal(bld.code, 200, JSON.stringify(bld.body));

    // D1-019: Active War Citadel Breach blocks fortifySov
    await pool.query("UPDATE sov_structures SET breach_until = now() + interval '8 hours', breach_gang=$1, siege_cd_until=NULL WHERE district_id='brick'", [gA]);
    const fortBreach = await call('POST', '/v1/sov/brick/fortify', { token: bB.token, body: {} });
    assert.equal(fortBreach.code, 400);
    assert.equal(fortBreach.body.error, 'breached', 'D1-019: fortifySov rejected during active War Citadel Breach');
    await pool.query("UPDATE sov_structures SET breach_until=NULL, breach_gang=NULL WHERE district_id='brick'");

    // D1-007: Razing Tier-1 outpost preserves attacker's 24h siege cooldown
    await pool.query("UPDATE characters SET loc='brick', energy=100, health=100 WHERE id=$1", [bA.id]);
    process.env.SOV_SIEGE_P = '1';
    const sg1 = await call('POST', '/v1/sov/brick/siege', { token: bA.token });
    assert.equal(sg1.code, 200, JSON.stringify(sg1.body));
    assert.equal(sg1.body.razed, true);

    // Rebuild Tier-1 outpost -> second instant siege by gA MUST fail with cooldown!
    const bld2 = await call('POST', '/v1/sov/brick/build', { token: bB.token, body: { windowHour: curHr } });
    assert.equal(bld2.code, 200);
    const sg2 = await call('POST', '/v1/sov/brick/siege', { token: bA.token });
    delete process.env.SOV_SIEGE_P;
    assert.equal(sg2.code, 400);
    assert.equal(sg2.body.error, 'cooldown', 'D1-007: Tier-1 raze preserves attacker 24h siege cooldown');

    // D1-024 part 2: Cannot build/upgrade/fortify SOV mid-contest
    await pool.query("DELETE FROM sov_structures WHERE district_id='brick'");
    const clm = await call('POST', '/v1/districts/brick/claim', { token: bA.token, body: { amount: 900_000 } });
    assert.equal(clm.code, 200, JSON.stringify(clm.body));
    const bldMid = await call('POST', '/v1/sov/brick/build', { token: bB.token, body: { windowHour: curHr } });
    assert.equal(bldMid.code, 400);
    assert.equal(bldMid.body.error, 'contested', 'D1-024: buildSov blocked during active turf contest');

    // D1-026: Defending holder dissolves mid-contest -> GET /v1/districts still exposes active contest metadata
    await call('POST', '/v1/gangs/leave', { token: bB.token });
    const dists = (await call('GET', '/v1/districts')).body.districts;
    const brick = dists.find((d) => d.id === 'brick');
    assert.equal(brick.holder, null);
    assert.ok(brick.contest && brick.contest.resolvesSeconds > 0 && brick.contest.families === 1,
      `D1-026: GET /v1/districts exposes active contest after holder dissolves: ${JSON.stringify(brick)}`);

    // Settle contest cleanly to keep escrow reconciled
    await pool.query("UPDATE districts SET contest_until = now() - interval '1 minute' WHERE id='brick'");
    const { sweepContests } = await import('../src/social/gangs.ts');
    await sweepContests(pool);
    await call('POST', '/v1/gangs/leave', { token: bA.token });
    console.log('✓ D1-007, D1-019, D1-024, D1-026 verified');
  }

  // ── D1-009, D1-021, D1-025: Territory Probation/Jail/Scrutiny Spam, Capo Treasury Cap, Specialist Jail/Hosp ──
  {
    const boss = await mk('Terr Boss', { cash: 5_000_000 });
    const capo = await mk('Terr Capo', { cash: 100_000 });
    const mole = await mk('Terr Assoc', { cash: 100_000 });
    const gT = await foundGang(boss, 'Terr Syndicate', 'TRS', 3_000_000);
    assert.equal((await call('POST', '/v1/gangs/recruiting', { token: boss.token, body: { openJoin: true, probationJoin: true } })).code, 200);
    assert.equal((await call('POST', `/v1/gangs/${gT}/join`, { token: capo.token })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/promote', { token: boss.token, body: { characterId: capo.id, role: 'capo' } })).code, 200);
    assert.equal((await call('POST', `/v1/gangs/${gT}/join`, { token: mole.token })).code, 200);

    await pool.query("UPDATE districts SET holder_gang=$1, npc_holder=NULL WHERE id IN ('canal','docks','neon')", [gT]);
    for (const [d, k] of [['canal', 'numbers'], ['docks', 'smuggling'], ['neon', 'protection']]) {
      assert.equal((await call('POST', `/v1/territory/${d}/establish`, { token: boss.token, body: { kind: k } })).code, 200);
    }

    // D1-021: Capo cannot spend family treasury on rackets
    const capoFort = await call('POST', '/v1/territory/canal/fortify', { token: capo.token, body: {} });
    assert.equal(capoFort.code, 400);
    assert.equal(capoFort.body.error, 'rank', 'D1-021: capo blocked from spending family treasury on fortifyRacket');
    const capoUp = await call('POST', '/v1/territory/canal/upgrade', { token: capo.token, body: {} });
    assert.equal(capoUp.code, 400);
    assert.equal(capoUp.body.error, 'rank', 'D1-021: capo blocked from upgradeRacket');

    // D1-009: Probationary associate (and jailed player) blocked from collectTerritory; rapid collects don't spike +5 scrutiny
    await pool.query("UPDATE territory_rackets SET last_income_at = now() - interval '5 seconds', scrutiny=0, scrutiny_at=now() WHERE owner_gang=$1", [gT]);
    const moleCol = await call('POST', '/v1/territory/collect', { token: mole.token });
    assert.equal(moleCol.code, 400);
    assert.equal(moleCol.body.error, 'probation', 'D1-009: probationary associate blocked from collectTerritory');

    await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour' WHERE id=$1", [boss.id]);
    const jailCol = await call('POST', '/v1/territory/collect', { token: boss.token });
    assert.equal(jailCol.code, 400);
    assert.equal(jailCol.body.error, 'jailed', 'D1-009: jailed member blocked from collectTerritory');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [boss.id]);

    // Rapid 5-second collect on a 3-racket Syndicate adds proportional tiny scrutiny, not flat +5
    const fastCol = await call('POST', '/v1/territory/collect', { token: boss.token });
    assert.equal(fastCol.code, 200, JSON.stringify(fastCol.body));
    const scrNow = Number((await pool.query("SELECT scrutiny FROM territory_rackets WHERE district_id='canal'")).rows[0].scrutiny);
    assert.ok(scrNow < 0.5, `D1-009: 5s syndicate collect scrutiny proportional (${scrNow} < 0.5), not flat +5`);

    // D1-025: specialistLive respects jail_until and hosp_until
    const asg = await call('POST', '/v1/territory/docks/specialist', { token: boss.token, body: { memberId: capo.id } });
    assert.equal(asg.code, 200, JSON.stringify(asg.body));
    await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour' WHERE id=$1", [capo.id]);
    const opJailed = await call('POST', '/v1/territory/docks/op', { token: boss.token });
    assert.equal(opJailed.code, 400);
    assert.equal(opJailed.body.error, 'specialist_unavailable', 'D1-025: jailed specialist disabled');
    await pool.query("UPDATE characters SET jail_until=NULL, hosp_until = now() + interval '1 hour' WHERE id=$1", [capo.id]);
    const opHosp = await call('POST', '/v1/territory/docks/op', { token: boss.token });
    assert.equal(opHosp.code, 400);
    assert.equal(opHosp.body.error, 'specialist_unavailable', 'D1-025: hospitalized specialist disabled');
    await pool.query('UPDATE characters SET hosp_until=NULL WHERE id=$1', [capo.id]);

    await call('POST', '/v1/gangs/leave', { token: mole.token });
    await call('POST', '/v1/gangs/leave', { token: capo.token });
    await call('POST', '/v1/gangs/leave', { token: boss.token });
    console.log('✓ D1-009, D1-021, D1-025 verified');
  }

  // ── D1-011: declareWar Rejects Rival's Active Cartel Proxy War & Preserves Self-Override Cooldown/Cleanup ──
  {
    const runner = await mk('Cartel Runner', { cash: 1_000_000 });
    const griefer = await mk('Cartel Griefer', { cash: 1_000_000 });
    const gRun = await foundGang(runner, 'Cartel Runners', 'CRN', 500_000);
    const gGrf = await foundGang(griefer, 'Cartel Griefers', 'CGR', 500_000);

    const cw = await call('POST', '/v1/gangs/war/cartel', { token: runner.token, body: { factionId: 'los_muertos' } });
    assert.equal(cw.code, 200, JSON.stringify(cw.body));
    const cartelWarId = cw.body.warId;
    await call('POST', '/v1/gangs/war/action', { token: runner.token, body: { actionId: 'precinct_tipoff' } });

    // Griefer cannot wipe rival's active Cartel Proxy War for $10k
    const grief = await call('POST', `/v1/gangs/war/${gRun}`, { token: griefer.token, body: {} });
    assert.equal(grief.code, 400);
    assert.equal(grief.body.error, 'at_war', 'D1-011: declareWar cannot wipe rival active Cartel Proxy War');

    // Caller self-override still works, sets 24h cartel cooldown, and cleans up family_war_contributions
    const selfOver = await call('POST', `/v1/gangs/war/${gGrf}`, { token: runner.token, body: {} });
    assert.equal(selfOver.code, 200, JSON.stringify(selfOver.body));
    const gRunRow = (await pool.query('SELECT cartel_war_id, cartel_war_cooldown_until FROM gangs WHERE id=$1', [gRun])).rows[0];
    assert.equal(gRunRow.cartel_war_id, null);
    assert.ok(gRunRow.cartel_war_cooldown_until && new Date(gRunRow.cartel_war_cooldown_until).getTime() > Date.now(),
      'D1-011: self-override sets cartel_war_cooldown_until');
    const leaked = Number((await pool.query('SELECT COUNT(*) n FROM family_war_contributions WHERE war_id=$1', [cartelWarId])).rows[0].n);
    assert.equal(leaked, 0, 'D1-011: cartel war contributions cleaned up on self-override');

    await call('POST', '/v1/gangs/leave', { token: runner.token });
    await call('POST', '/v1/gangs/leave', { token: griefer.token });
    console.log('✓ D1-011 verified');
  }

  // ── D1-013: Referendum Anti-Sybil Level Floor & Banned Account Exclusion ──
  {
    const lvl1 = await mk('Sybil Guest', { respect: 0 });
    const vLow = await call('POST', '/v1/referendum/vote', {
      token: lvl1.token,
      body: { proposalId: 'caper_double_draft', choice: 'yes' },
    });
    assert.equal(vLow.code, 400);
    assert.equal(vLow.body.error, 'level', 'D1-013: Level-1 unminted guest cannot stuff Street Referendum');

    const sybils = [];
    for (let i = 0; i < 5; i++) {
      const u = await mk(`RefVoter ${i}`, { respect: 250 });
      const v = await call('POST', '/v1/referendum/vote', {
        token: u.token,
        body: { proposalId: 'caper_double_draft', choice: 'yes' },
      });
      assert.equal(v.code, 200, JSON.stringify(v.body));
      sybils.push(u);
    }
    let board = (await call('GET', '/v1/referendum')).body;
    assert.equal(board.proposals.find((p) => p.id === 'caper_double_draft').yes, 5);

    // Ban all 5 voters -> live board & activeReferendumEffects immediately exclude their votes!
    await pool.query(
      "UPDATE accounts SET status='banned' WHERE id = ANY($1::text[])",
      [sybils.map((s) => s.accountId)],
    );
    board = (await call('GET', '/v1/referendum')).body;
    const caperProp = board.proposals.find((p) => p.id === 'caper_double_draft');
    assert.equal(caperProp.yes, 0, 'D1-013: banned accounts excluded from referendumBoard cur_tallies');
    assert.equal(caperProp.passing, false);

    // Also test prior-cycle activeReferendumEffects excludes banned accounts
    const prevCycle = Math.max(0, referendumCycleOf() - 1);
    for (const s of sybils) {
      await pool.query(
        `INSERT INTO city_referendum_votes (cycle, proposal_id, account_id, character_name, choice)
         VALUES ($1, 'caper_double_draft', $2, $3, 'yes') ON CONFLICT DO NOTHING`,
        [prevCycle, s.accountId, s.name],
      );
    }
    const eff = await activeReferendumEffects(pool);
    assert.equal(eff.caperDoubleDraft, false, 'D1-013: banned accounts excluded from activeReferendumEffects');
    console.log('✓ D1-013 verified');
  }

  // ── D1-017: joinCoalition Enforces oathbroken(us) ──
  {
    const bDom = await mk('Dom Hegemon', { cash: 500_000 });
    const bC1 = await mk('Coal Founder', { cash: 500_000 });
    const bOath = await mk('Oath Breaker', { cash: 500_000 });
    const gDom = await foundGang(bDom, 'Hegemon Fam', 'HGM', 300_000);
    await pool.query("UPDATE districts SET holder_gang=$1, npc_holder=NULL WHERE id IN ('canal','docks')", [gDom]);
    const gC1 = await foundGang(bC1, 'Coalition One', 'CL1', 50_000);
    const gOath = await foundGang(bOath, 'Oath Fam', 'OTH', 50_000);

    // Sign pact then break it -> gOath becomes oathbroken
    assert.equal((await call('POST', `/v1/diplomacy/pact/${gDom}`, { token: bOath.token })).code, 200);
    assert.equal((await call('POST', `/v1/diplomacy/pact/${gOath}/accept`, { token: bDom.token })).code, 200);
    assert.equal((await call('DELETE', `/v1/diplomacy/pact/${gDom}`, { token: bOath.token })).code, 200);

    const coal = await call('POST', `/v1/diplomacy/coalition/${gDom}`, { token: bC1.token });
    assert.equal(coal.code, 200, JSON.stringify(coal.body));
    const joinTry = await call('POST', `/v1/diplomacy/coalition/${coal.body.id}/join`, { token: bOath.token });
    assert.equal(joinTry.code, 400);
    assert.equal(joinTry.body.error, 'oathbreaker', 'D1-017: oathbreaker cannot join coalition');

    await call('POST', '/v1/gangs/leave', { token: bOath.token });
    await call('POST', '/v1/gangs/leave', { token: bC1.token });
    await call('POST', '/v1/gangs/leave', { token: bDom.token });
    assert.ok(gC1);
    console.log('✓ D1-017 verified');
  }

  // ── D1-020: Commission rankedBallots Excludes Unseated & Uses True Seat Weights ──
  {
    const fams = [];
    for (let i = 1; i <= 6; i++) {
      const b = await mk(`SeatBoss ${i}`, { cash: 500_000 });
      const gid = await foundGang(b, `Seat Family ${i}`, `S${i}F`, (7 - i) * 50_000);
      fams.push({ ...b, gid });
    }
    const wk = weekOf();
    await pool.query('DELETE FROM commission_votes');
    // Insert a stale ballot from 6th-place unseated family for week - 1
    await pool.query(
      "INSERT INTO commission_votes (week, gang_id, decree, standing) VALUES ($1, $2, 'open_season', 999999)",
      [wk - 1, fams[5].gid],
    );
    const boardUnseated = (await call('GET', '/v1/commission')).body;
    assert.equal(boardUnseated.decree, null, 'D1-020: unseated 6th family ballot does NOT enact decree');

    // Seat #5 voting alone gets weight 1 (NOT inflated to weight 5), so Seat #4 + #5 (weight 2+1=3) < Seat #1 (weight 5)
    await pool.query('DELETE FROM commission_votes');
    await pool.query(
      "INSERT INTO commission_votes (week, gang_id, decree, standing) VALUES ($1, $2, 'pax', 100), ($1, $3, 'open_season', 999999), ($1, $4, 'open_season', 999998)",
      [wk - 1, fams[0].gid, fams[3].gid, fams[4].gid],
    );
    const boardTrueWeight = (await call('GET', '/v1/commission')).body;
    assert.equal(boardTrueWeight.decree?.id, 'pax', 'D1-020: Seat #1 (weight 5) beats stale high-standing Seat #4+#5 (2+1=3)');

    for (const f of fams) await call('POST', '/v1/gangs/leave', { token: f.token });
    console.log('✓ D1-020 verified');
  }

  // ── D1-010 & D1-023: State-Gate Enforcement (jailed/hospitalized/safeHoused/witproActive) ──
  {
    const boss = await mk('Gate Boss', { cash: 2_000_000 });
    const rival = await mk('Gate Rival', { cash: 500_000 });
    const gBoss = await foundGang(boss, 'Gate Fam One', 'GT1', 1_000_000);
    const gRival = await foundGang(rival, 'Gate Fam Two', 'GT2', 200_000);
    await pool.query("UPDATE districts SET holder_gang=$1, npc_holder=NULL WHERE id='canal'", [gBoss]);
    await call('POST', '/v1/territory/canal/establish', { token: boss.token, body: { kind: 'numbers' } });
    await call('POST', '/v1/sov/canal/build', { token: boss.token, body: { windowHour: 1 } });
    await pool.query('UPDATE gangs SET ammo_bank=200, omr_reserve=100 WHERE id=$1', [gBoss]);

    // Hospitalized blocks ALL economic & governance routes
    await pool.query("UPDATE characters SET hosp_until = now() + interval '1 hour' WHERE id=$1", [boss.id]);
    const hospCases = [
      ['POST', '/v1/gangs/tribute', { amount: 5000 }],
      ['POST', '/v1/gangs/tribute/omr', { amount: 10 }],
      ['POST', '/v1/gangs/armory/draw', { rounds: 10 }],
      ['POST', '/v1/gangs/stipend', { characterId: boss.id, amount: 10 }],
      ['POST', '/v1/gangs/bonds', { principal: 50_000 }],
      ['POST', '/v1/territory/upkeep', {}],
      ['POST', '/v1/territory/collect', {}],
      ['POST', '/v1/territory/canal/fortify', {}],
      ['POST', '/v1/territory/canal/policy', { protectionBps: 500 }],
      ['POST', '/v1/sov/upkeep', {}],
      ['POST', '/v1/sov/collect', {}],
      ['POST', '/v1/sov/canal/fortify', {}],
      ['POST', '/v1/commission/lobby', { motionKind: 'decree', motionId: 'pax', amount: 25_000 }],
      ['POST', '/v1/commission/vote', { decree: 'pax' }],
      ['POST', '/v1/referendum/vote', { proposalId: 'caper_double_draft', choice: 'yes' }],
      ['POST', `/v1/diplomacy/pact/${gRival}`, {}],
      ['POST', '/v1/districts/canal/watch', { hour: 2 }],
      ['POST', '/v1/roster/capo', { memberId: boss.id }],
      ['POST', '/v1/gangs/vanity/color', { color: '#ff0000' }],
    ];
    for (const [method, url, body] of hospCases) {
      const r = await call(method, url, { token: boss.token, body });
      assert.equal(r.code, 400, `D1-010/D1-023 hosp ${method} ${url} should reject, got ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, 'hosp', `D1-010/D1-023 hosp ${method} ${url} expected 'hosp', got ${JSON.stringify(r.body)}`);
    }

    // Jailed blocks tribute, armory, diplomacy, commission, referendum, territory/sov upkeep
    await pool.query("UPDATE characters SET hosp_until=NULL, jail_until = now() + interval '1 hour' WHERE id=$1", [boss.id]);
    for (const [method, url, body] of [
      ['POST', '/v1/gangs/tribute', { amount: 5000 }],
      ['POST', '/v1/gangs/armory/draw', { rounds: 10 }],
      ['POST', '/v1/territory/upkeep', {}],
      ['POST', '/v1/sov/upkeep', {}],
      ['POST', `/v1/diplomacy/pact/${gRival}`, {}],
      ['POST', '/v1/commission/vote', { decree: 'pax' }],
      ['POST', '/v1/referendum/vote', { proposalId: 'caper_double_draft', choice: 'yes' }],
    ]) {
      const r = await call(method, url, { token: boss.token, body });
      assert.equal(r.code, 400);
      assert.equal(r.body.error, 'jailed', `D1-010/D1-023 jailed ${method} ${url} expected 'jailed', got ${JSON.stringify(r.body)}`);
    }
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [boss.id]);

    // Zero ammo_bank/omr_reserve back so manual SQL seed doesn't pollute §10.4
    await pool.query('UPDATE gangs SET ammo_bank=0, omr_reserve=0 WHERE id=$1', [gBoss]);
    await call('POST', '/v1/gangs/leave', { token: boss.token });
    await call('POST', '/v1/gangs/leave', { token: rival.token });
    console.log('✓ D1-010 & D1-023 verified');
  }

  // ── D1-016: Static + Wiring Proof of Canonical Lock Hooks ──
  {
    const gangsRouteSrc = fs.readFileSync('src/routes/gangs.ts', 'utf8');
    const terrRouteSrc = fs.readFileSync('src/routes/territory.ts', 'utf8');
    const warRoomSrc = fs.readFileSync('src/routes/war-room.ts', 'utf8');
    assert.ok(gangsRouteSrc.includes('createWarBookLockHooks'), 'D1-016: routes/gangs.ts wires createWarBookLockHooks');
    assert.ok(terrRouteSrc.includes('createGangWarBondLockHooks'), 'D1-016: routes/territory.ts wires createGangWarBondLockHooks');
    assert.ok(warRoomSrc.includes('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE'),
      'D1-016: routes/war-room.ts prelocks account_persistent for cartel MVPs');
    console.log('✓ D1-016 canonical lock-hook wiring verified');
  }

  // ── §10.4 Zero-Drift Ledger Invariants Check ──
  {
    const { settleProposals } = await import('../src/commission.ts');
    await settleProposals(pool, { week: weekOf() + 1 });
    const inv = await runLedgerInvariants(pool, { alert: false });
    const failed = inv.checks.filter((c) => !c.ok);
    assert.deepEqual(failed, [], `Expected 0 invariant drift across all G1 tests, got: ${JSON.stringify(failed)}`);
    console.log(`✓ §10.4 ledger invariants passed (${inv.checks.length} checks, 0 drift)`);
  }

  console.log('🎉 ALL AUDIT FIX G1 REGRESSION TESTS PASSED (24/24 findings + §10.4 zero drift)');
} finally {
  await app.close();
}
