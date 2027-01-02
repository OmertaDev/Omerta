// Round 2 Audit Fixer F4 Regression Suite
// Covers: R2-H1-018, R2-H1-019 (+ R2-H10-005 estateBoard gala cash fields), R2-H4-015,
// R2-H6-002, R2-H6-005 (War Book slice), R2-H6-009, R2-H6-010, R2-H6-011 (races/boxing/stable/speakeasy),
// R2-H6-015, R2-H3-008 (marriage slice), R2-H4-005 (dynasty/retire pre-locking), and §10.4 invariants.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.MOD_KEY = 'r2-f4-mod-key';
process.env.CLUE_DROP_P = '0';
process.env.RACE_CD_MS = '0';
process.env.RING_TURN_MS = '60000';
process.env.MAIN_EVENT_MS = '3600000';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { estateBonusesOf } from '../src/estate.ts';
import { reservedBoxingFighterIds, sweepMainEvents } from '../src/boxing.ts';
import { settleWars } from '../src/social.ts';
import { BOXING, CASINO, CONSTANTS, ESTATE, MENTOR, MENTOR_GRADUATE_BONUS, PACING } from '../src/rules.ts';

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
  return { code: res.statusCode, body: parsed };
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
    assert.equal(g.code, 200, JSON.stringify(g.body));
    token = g.body.token;
  }
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

const grantCash = async (charId, amount) => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
    [crypto.randomUUID(), charId, amount],
  );
};

const setLevel = async (charId, lvl) => {
  const respect = Math.ceil(PACING.LEVEL_DIVISOR * Math.max(0, lvl - 1) * Math.max(0, lvl - 1) + 10);
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [charId, respect]);
};

const mkCar = async (charId, model = 'junker') => {
  const id = crypto.randomUUID();
  await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,$3,'stock',0)", [id, charId, model]);
  await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0.1,'success')", [crypto.randomUUID(), charId]);
  return id;
};

try {
  // ── 1. R2-H1-018: Den-Speakeasy Energy Comp Quota & Cellar Stock Consumption ──
  {
    const gambler = await mk('Dice Dan');
    const host = await mk('Club Connie');
    await setLevel(gambler.id, 15);
    await setLevel(host.id, 20);
    await grantCash(gambler.id, 200_000);
    await pool.query("UPDATE characters SET loc='neon', energy=10, nerve=100 WHERE id=$1", [gambler.id]);

    // Roll 10 qualifying dice hands while NO Neon Speakeasy exists
    for (let i = 0; i < 10; i++) {
      await pool.query('UPDATE characters SET energy=10, nerve=100 WHERE id=$1', [gambler.id]);
      const d = await call('POST', '/v1/casino/dice', { token: gambler.token, body: { amount: 2000 } });
      assert.equal(d.code, 200, JSON.stringify(d.body));
      assert.equal(d.body.speakeasyComp, undefined, 'no comp when Neon Speakeasy is closed');
    }
    const claimsClosed = Number((await pool.query(
      "SELECT COUNT(*)::int n FROM account_daily_claims WHERE account_id=$1 AND scope='den_speakeasy_comp'",
      [gambler.accountId],
    )).rows[0].n);
    assert.equal(claimsClosed, 0, 'R2-H1-018: 0 daily comp claims burned while Neon Speakeasy is closed');

    // Open Neon Speakeasy with exactly 1 cellar unit and 0 prestige
    await pool.query(
      `INSERT INTO speakeasies (district_id, owner_character, name, prestige, cellar_units, income_at)
       VALUES ('neon', $1, 'Cellar One', 0, 1, now())
       ON CONFLICT (district_id) DO UPDATE SET owner_character=$1, name='Cellar One', prestige=0, cellar_units=1, shut_until=NULL`,
      [host.id],
    );

    // 1st hand consumes the 1 cellar unit, grants +1 energy, increments prestige 0 -> 1
    await pool.query('UPDATE characters SET energy=10, nerve=100 WHERE id=$1', [gambler.id]);
    const d1 = await call('POST', '/v1/casino/dice', { token: gambler.token, body: { amount: 2000 } });
    assert.equal(d1.code, 200, JSON.stringify(d1.body));
    assert.equal(d1.body.speakeasyComp?.energyGained, 1, 'R2-H1-018: gambler still receives comp once club opens');
    const club1 = (await pool.query("SELECT cellar_units, prestige FROM speakeasies WHERE district_id='neon'")).rows[0];
    assert.equal(Number(club1.cellar_units), 0, 'R2-H1-018: cellar_units decremented from 1 to 0');
    assert.equal(Number(club1.prestige), 1, 'R2-H1-018: prestige incremented once from 0 to 1');

    // Next 4 hands while cellar_units=0 must NOT farm prestige or burn comp quota
    for (let i = 0; i < 4; i++) {
      await pool.query('UPDATE characters SET energy=10, nerve=100 WHERE id=$1', [gambler.id]);
      const d = await call('POST', '/v1/casino/dice', { token: gambler.token, body: { amount: 2000 } });
      assert.equal(d.code, 200);
      assert.equal(d.body.speakeasyComp, undefined, 'no comp when cellar is empty');
    }
    const club2 = (await pool.query("SELECT cellar_units, prestige FROM speakeasies WHERE district_id='neon'")).rows[0];
    assert.equal(Number(club2.prestige), 1, 'R2-H1-018: no prestige farmed with empty cellar');
    const claimsAfterEmpty = Number((await pool.query(
      "SELECT COUNT(*)::int n FROM account_daily_claims WHERE account_id=$1 AND scope='den_speakeasy_comp'",
      [gambler.accountId],
    )).rows[0].n);
    assert.equal(claimsAfterEmpty, 1, 'R2-H1-018: only 1 comp claim consumed total');

    // Restock cellar, set energy to max -> must NOT waste daily comp claim or cellar stock
    await pool.query("UPDATE speakeasies SET cellar_units=5 WHERE district_id='neon'");
    await pool.query('UPDATE characters SET energy=999, nerve=100 WHERE id=$1', [gambler.id]);
    const dFull = await call('POST', '/v1/casino/dice', { token: gambler.token, body: { amount: 2000 } });
    assert.equal(dFull.code, 200);
    assert.equal(dFull.body.speakeasyComp, undefined, 'no comp consumed when already at full energy');
    const clubFull = (await pool.query("SELECT cellar_units, prestige FROM speakeasies WHERE district_id='neon'")).rows[0];
    assert.equal(Number(clubFull.cellar_units), 5, 'cellar stock untouched when gambler at full energy');
    console.log('✓ R2-H1-018 verified');
  }

  // ── 2. R2-H1-019 + R2-H10-005: Estate Cash Gala Crew/Family Buff, Daily Guest Cap & Board Fields ──
  {
    const hostA = await mk('Gala HostA');
    const hostB = await mk('Gala HostB');
    const hostC = await mk('Gala HostC');
    const famMate = await mk('Gala FamMate');
    const crewMate = await mk('Gala CrewMate');
    const guest = await mk('Gala Hopper');
    for (const p of [hostA, hostB, hostC, famMate, crewMate, guest]) {
      await setLevel(p.id, 15);
      await grantCash(p.id, 5_000_000);
    }

    // Put hostA and famMate in same family; hostA and crewMate in same crew
    const gRes = await call('POST', '/v1/gangs', { token: hostA.token, body: { name: 'Gala Family', tag: 'GLA' } });
    assert.equal(gRes.code, 200);
    assert.equal((await call('POST', `/v1/gangs/${gRes.body.gangId}/join`, { token: famMate.token })).code, 200);
    const cRes = await call('POST', '/v1/crew', { token: hostA.token, body: { name: 'Gala Crew' } });
    assert.equal(cRes.code, 200, JSON.stringify(cRes.body));
    const crewId = cRes.body.crew?.id || cRes.body.crewId || cRes.body.id;
    await pool.query("INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [crewId, crewMate.accountId, crewMate.name]);

    // Upgrade HostA/B/C to Tier 1 Estate with cash and check R2-H10-005 estateBoard().gala fields
    for (const h of [hostA, hostB, hostC]) {
      assert.equal((await call('POST', '/v1/estate/upgrade', { token: h.token, body: { currency: 'cash' } })).code, 200);
    }
    const boardA = (await call('GET', '/v1/estate', { token: hostA.token })).body;
    assert.equal(boardA.gala.cashCost, ESTATE.GALA_CASH_PER_TIER, 'R2-H10-005: estateBoard().gala exposes cashCost');
    assert.equal(boardA.gala.canThrowCash, true, 'R2-H10-005: estateBoard().gala exposes canThrowCash=true for Tier 1');
    assert.equal(boardA.gala.canThrow, false, 'OMR gala still requires Tier 2 + Butler');

    // HostA throws Tier-1 Cash Gala -> crewMate AND famMate receive 24h gala buff without attending!
    const gA = await call('POST', '/v1/estate/gala', { token: hostA.token, body: { currency: 'cash' } });
    assert.equal(gA.code, 200, JSON.stringify(gA.body));
    assert.equal(gA.body.crewBuffHours, 24);
    assert.equal((await estateBonusesOf(pool, famMate.accountId)).galaBuffActive, true, 'R2-H1-019: same-family member receives 24h gala buff');
    assert.equal((await estateBonusesOf(pool, crewMate.accountId)).galaBuffActive, true, 'R2-H1-019: same-crew member receives 24h gala buff');
    assert.equal((await estateBonusesOf(pool, guest.accountId)).galaBuffActive, false, 'outsider does not get host gala buff before attending');

    // HostB and HostC also throw Tier-1 Cash Galas
    assert.equal((await call('POST', '/v1/estate/gala', { token: hostB.token, body: { currency: 'cash' } })).code, 200);
    assert.equal((await call('POST', '/v1/estate/gala', { token: hostC.token, body: { currency: 'cash' } })).code, 200);

    // Guest hops 3 galas in one day: first 2 pay rewards, 3rd is capped at 0 energy/nerve/respect/Hot Loot
    await pool.query('UPDATE characters SET energy=10, nerve=10 WHERE id=$1', [guest.id]);
    const att1 = await call('POST', '/v1/estate/gala/attend', { token: guest.token, body: { hostId: hostA.id } });
    assert.equal(att1.code, 200, JSON.stringify(att1.body));
    assert.ok(att1.body.guestReward.respect > 0 && att1.body.guestReward.energy === 15 && att1.body.guestReward.nerve === 10);

    await pool.query('UPDATE characters SET energy=10, nerve=10 WHERE id=$1', [guest.id]);
    const att2 = await call('POST', '/v1/estate/gala/attend', { token: guest.token, body: { hostId: hostB.id } });
    assert.equal(att2.code, 200, JSON.stringify(att2.body));
    assert.ok(att2.body.guestReward.respect > 0 && att2.body.guestReward.energy === 15 && att2.body.guestReward.nerve === 10);

    await pool.query('UPDATE characters SET energy=10, nerve=10 WHERE id=$1', [guest.id]);
    const respBefore3 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [guest.id])).rows[0].respect);
    const att3 = await call('POST', '/v1/estate/gala/attend', { token: guest.token, body: { hostId: hostC.id } });
    assert.equal(att3.code, 200, JSON.stringify(att3.body));
    assert.equal(att3.body.guestReward.capped, true, 'R2-H1-019: 3rd gala attendance is daily reward-capped');
    assert.equal(att3.body.guestReward.energy, 0);
    assert.equal(att3.body.guestReward.nerve, 0);
    assert.equal(att3.body.guestReward.respect, 0);
    assert.equal(att3.body.hotLoot, undefined, 'R2-H1-019: capped gala attendance grants no Hot Loot');
    const respAfter3 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [guest.id])).rows[0].respect);
    assert.equal(respAfter3, respBefore3, 'no respect added on 3rd daily gala');
    console.log('✓ R2-H1-019 + R2-H10-005 verified');
  }

  // ── 3. R2-H6-002: Ring Poker Side-Pot Rake + Same-Family/Crew Seating Block ──
  {
    const famA = await mk('Ring FamA');
    const famB = await mk('Ring FamB');
    const crewB = await mk('Ring CrewB');
    for (const p of [famA, famB, crewB]) {
      await setLevel(p.id, 12);
      await grantCash(p.id, 2_500_000);
      await pool.query("UPDATE characters SET loc='neon' WHERE id=$1", [p.id]);
    }
    const fg = await call('POST', '/v1/gangs', { token: famA.token, body: { name: 'Poker Fam', tag: 'PKF' } });
    assert.equal(fg.code, 200);
    assert.equal((await call('POST', `/v1/gangs/${fg.body.gangId}/join`, { token: famB.token })).code, 200);
    const fc = await call('POST', '/v1/crew', { token: famA.token, body: { name: 'Poker Crew' } });
    assert.equal(fc.code, 200, JSON.stringify(fc.body));
    const fcId = fc.body.crew?.id || fc.body.crewId || fc.body.id;
    await pool.query("INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [fcId, crewB.accountId, crewB.name]);

    const openT = await call('POST', '/v1/casino/ring/open', { token: famA.token, body: { bb: 1000, buyin: 50000 } });
    assert.equal(openT.code, 200);
    assert.equal((await call('POST', `/v1/casino/ring/${openT.body.tableId}/sit`, { token: famB.token, body: { buyin: 50000 } })).body.error,
      'family', 'R2-H6-002: same-family player blocked from sitting at same Ring table');
    assert.equal((await call('POST', `/v1/casino/ring/${openT.body.tableId}/sit`, { token: crewB.token, body: { buyin: 50000 } })).body.error,
      'crew', 'R2-H6-002: same-crew player blocked from sitting at same Ring table');
    await call('POST', `/v1/casino/ring/${openT.body.tableId}/leave`, { token: famA.token });

    // Side-pot chip-dump repro: AnteSeat (short $10k all-in), DumpSeat ($2M, folds post-flop), HumanWhale ($2M)
    // (R4-H7-006 blocks external agents from sitting with humans, so use a same-cohort human fixture to verify R2-H6-002 side-pot rake.)
    const anteSeat = await mk('Ante Seat');
    const dumpBot = await mk('ChipDump Bot');
    const whale = await mk('Human Whale');
    for (const p of [anteSeat, dumpBot, whale]) {
      await setLevel(p.id, 12);
      await grantCash(p.id, 3_000_000);
      await pool.query("UPDATE characters SET loc='neon' WHERE id=$1", [p.id]);
    }
    const tOpen = await call('POST', '/v1/casino/ring/open', { token: anteSeat.token, body: { bb: 10000, buyin: 200_000 } });
    assert.equal(tOpen.code, 200, JSON.stringify(tOpen.body));
    const tid = tOpen.body.tableId;
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/sit`, { token: dumpBot.token, body: { buyin: 2_000_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/sit`, { token: whale.token, body: { buyin: 2_000_000 } })).code, 200);
    // Adjust anteSeat stack to $10,000 cleanly with a balanced ledgered casino:ring:leave row so §10.4 stays 0-drift
    await pool.query('UPDATE poker_ring_seats SET stack=10000 WHERE table_id=$1 AND character_id=$2', [tid, anteSeat.id]);
    await pool.query('UPDATE characters SET cash = cash + 190000 WHERE id=$1', [anteSeat.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,'cash',190000,'casino:ring:leave',$3)",
      [crypto.randomUUID(), anteSeat.id, tid],
    );

    // Deal: anteSeat is all-in for $10,000 ante; dumpBot & whale have $1,990,000 each
    const dealt = await call('POST', `/v1/casino/ring/${tid}/deal`, { token: dumpBot.token });
    assert.equal(dealt.code, 200, JSON.stringify(dealt.body));
    // Preflop: dumpBot raises $1,890,000, whale calls $1,890,000 -> moves to flop
    const r1 = await call('POST', `/v1/casino/ring/${tid}/act`, { token: dumpBot.token, body: { action: 'raise', amount: 1_890_000 } });
    assert.equal(r1.code, 200, JSON.stringify(r1.body));
    const r2 = await call('POST', `/v1/casino/ring/${tid}/act`, { token: whale.token, body: { action: 'call' } });
    assert.equal(r2.code, 200, JSON.stringify(r2.body));
    assert.equal(r2.body.table.street, 'flop');
    // Flop: dumpBot folds! Side pot ($3,780,000) + main pot ($30,000) = $3,810,000 must be fully raked up to cap ($100,000)
    const r3 = await call('POST', `/v1/casino/ring/${tid}/act`, { token: dumpBot.token, body: { action: 'fold' } });
    assert.equal(r3.code, 200, JSON.stringify(r3.body));
    assert.equal(r3.body.table.street, null, 'hand settled automatically after dumpBot folded');
    const expectedRake = CASINO.RING.RAKE_CAP_BB * 10000; // $100,000 (was $900 before fix!)
    assert.equal(r3.body.table.lastResult.rake, expectedRake, `R2-H6-002: side-pot chip dump taxed full cap $${expectedRake} (got ${r3.body.table.lastResult.rake})`);
    for (const p of [anteSeat, dumpBot, whale]) {
      await call('POST', `/v1/casino/ring/${tid}/leave`, { token: p.token });
    }
    const ringInv = (await runLedgerInvariants(pool, { alert: false })).checks.find((c) => c.name === 'ring poker escrow');
    assert.equal(ringInv.drift, 0, 'R2-H6-002: ring poker escrow stays exact 0 drift');
    console.log('✓ R2-H6-002 verified');
  }

  // ── 4. R2-H6-005 (War Book slice): Belligerent Betting Barred & Shell-Gang Dissolve Refunded ──
  {
    const mainBoss = await mk('WB MainBoss');
    const shellBoss = await mk('WB ShellBoss');
    const specA = await mk('WB SpecA');
    const specB = await mk('WB SpecB', { agent: true });
    for (const p of [mainBoss, shellBoss, specA, specB]) {
      await setLevel(p.id, 15);
      await grantCash(p.id, 1_000_000);
    }
    const gMain = (await call('POST', '/v1/gangs', { token: mainBoss.token, body: { name: 'WB Main Fam', tag: 'WBM' } })).body.gangId;
    const gShell = (await call('POST', '/v1/gangs', { token: shellBoss.token, body: { name: 'WB Shell Fam', tag: 'WBS' } })).body.gangId;
    await call('POST', '/v1/gangs/tribute', { token: mainBoss.token, body: { amount: 250_000 } });
    const decl = await call('POST', `/v1/gangs/war/${gShell}`, { token: mainBoss.token, body: { mode: 'skirmish' } });
    assert.equal(decl.code, 200, JSON.stringify(decl.body));
    const poolId = decl.body.warBookPoolId;
    assert.ok(poolId, 'war book pool opened');

    // Belligerent family members cannot bet on EITHER side of their own war
    assert.equal((await call('POST', `/v1/casino/war-book/${poolId}/bet`, { token: mainBoss.token, body: { side: gMain, amount: 5000 } })).body.error,
      'conflict', 'R2-H6-005: belligerent boss blocked from betting on own family');
    assert.equal((await call('POST', `/v1/casino/war-book/${poolId}/bet`, { token: shellBoss.token, body: { side: gShell, amount: 5000 } })).body.error,
      'conflict', 'R2-H6-005: opposing belligerent boss blocked from betting on own family');

    // Neutral spectators bet opposite sides; shell gang dissolves immediately -> settleWars refunds 100%
    const aCash0 = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [specA.id])).rows[0].cash);
    const bCash0 = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [specB.id])).rows[0].cash);
    assert.equal((await call('POST', `/v1/casino/war-book/${poolId}/bet`, { token: specA.token, body: { side: gMain, amount: 5000 } })).code, 200);
    assert.equal((await call('POST', `/v1/casino/war-book/${poolId}/bet`, { token: specB.token, body: { side: gShell, amount: 100_000 } })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/leave', { token: shellBoss.token })).code, 200);

    await settleWars(pool);
    const wbRow = (await pool.query('SELECT status, winner_side FROM war_book_pools WHERE id=$1', [poolId])).rows[0];
    assert.equal(wbRow.status, 'refunded', 'R2-H6-005: immature dissolve voids/refunds War Book pool');
    assert.equal(wbRow.winner_side, null);
    assert.equal(Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [specA.id])).rows[0].cash), aCash0, 'specA got exact refund');
    assert.equal(Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [specB.id])).rows[0].cash), bCash0, 'specB got exact refund (no transfer)');
    console.log('✓ R2-H6-005 (War Book) verified');
  }

  // ── 5. R2-H6-009 + R2-H4-015: Boxing Champion Self-Book Block, No 75% Rake Double-Dip & Reservation Lock Helper ──
  {
    const champMgr = await mk('Champ Mgr');
    const scrubMgr = await mk('Scrub Mgr');
    const contMgr = await mk('Contender Mgr');
    const betA = await mk('Box BetA');
    const betB = await mk('Box BetB');
    for (const p of [champMgr, scrubMgr, contMgr, betA, betB]) {
      await setLevel(p.id, 15);
      await grantCash(p.id, 1_000_000);
    }
    const champF = (await call('POST', '/v1/boxing/recruit', { token: champMgr.token, body: { name: 'Iron Mike' } })).body.id;
    const scrubF = (await call('POST', '/v1/boxing/recruit', { token: scrubMgr.token, body: { name: 'Tomato Can' } })).body.id;
    const contF = (await call('POST', '/v1/boxing/recruit', { token: contMgr.token, body: { name: 'Real Contender' } })).body.id;
    await pool.query('UPDATE fighters SET power=25, chin=25, speed=25, wins=5 WHERE id=$1', [champF]);
    await pool.query('UPDATE fighters SET power=5, chin=5, speed=5, wins=0 WHERE id=$1', [scrubF]);
    await pool.query('UPDATE fighters SET power=10, chin=10, speed=10, wins=3 WHERE id=$1', [contF]);
    await pool.query('UPDATE boxing_title SET holder_fighter=$1, holder_char=$2, holder_name=$3, since=now(), last_defense=now(), defenses=0, callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1',
      [champF, champMgr.id, 'Iron Mike']);
    assert.equal((await call('POST', '/v1/boxing/list', { token: scrubMgr.token, body: { fighter: scrubF, stake: 10000 } })).code, 200);

    // R2-H6-009: Champion cannot unilaterally self-book announceMainEvent against a scrub
    const selfBook = await call('POST', `/v1/boxing/announce/${scrubMgr.id}`, {
      token: champMgr.token,
      body: { myFighter: champF, theirFighter: scrubF },
    });
    assert.equal(selfBook.code, 400);
    assert.equal(selfBook.body.error, 'champ_callout', 'R2-H6-009: champion blocked from self-booking Main Event');

    // Pending callout STILL returns 'callout_reserved' (preserving test/boxing.js:286) + R2-H4-015 reservedBoxingFighterIds
    assert.equal((await call('POST', `/v1/boxing/callout/${contF}`, { token: contMgr.token })).code, 200);
    const duringCallout = await call('POST', `/v1/boxing/announce/${scrubMgr.id}`, {
      token: champMgr.token,
      body: { myFighter: champF, theirFighter: scrubF },
    });
    assert.equal(duringCallout.body.error, 'callout_reserved', 'R2-H6-009: callout_reserved precedence preserved');

    const lockClient = await pool.connect();
    try {
      await lockClient.query('BEGIN');
      const reservedSet = await reservedBoxingFighterIds(lockClient);
      assert.equal(reservedSet.has(champF) && reservedSet.has(contF), true, 'R2-H4-015: reservedBoxingFighterIds includes pending callout pair');
      await lockClient.query('COMMIT');
    } finally { lockClient.release(); }

    // Accept callout -> title Main Event -> verify no 75% rake double-dip when champion wins
    const acc = await call('POST', '/v1/boxing/callout/accept', { token: champMgr.token });
    assert.equal(acc.code, 200, JSON.stringify(acc.body));
    const boutId = acc.body.bout;
    assert.equal((await call('POST', `/v1/boxing/bout/${boutId}/bet`, { token: betA.token, body: { fighter: champF, amount: 250_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/boxing/bout/${boutId}/bet`, { token: betB.token, body: { fighter: contF, amount: 250_000 } })).code, 200);

    const champCashPre = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [champMgr.id])).rows[0].cash);
    await pool.query("UPDATE boxing_bouts SET resolves_at = now() - interval '1 minute' WHERE id=$1", [boutId]);
    const sw = await sweepMainEvents(pool);
    assert.equal(sw.resolved, 1);
    const champCashPost = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [champMgr.id])).rows[0].cash);
    const expectedRake = Math.floor(250_000 * BOXING.BET_RAKE_BPS / 10000); // $20,000
    const expectedPurse = Math.floor(expectedRake / 2); // $10,000 (50% of rake, NOT 75% = $15,000!)
    assert.equal(champCashPost - champCashPre, expectedPurse, `R2-H6-009: winning champ gets 50% rake purse ($${expectedPurse}), no 75% double-dip (got ${champCashPost - champCashPre})`);
    console.log('✓ R2-H6-009 + R2-H4-015 verified');
  }

  // ── 6. R2-H6-010 + R2-H6-011: Convoy Lead-Car Encumbrance, GARAGE_CAP & sleepWindowActive ──
  {
    const shipper = await mk('Convoy Shipper');
    const rival = await mk('Cap Rival');
    const sleeper = await mk('Sleeping Vic');
    for (const p of [shipper, rival, sleeper]) {
      await setLevel(p.id, 15);
      await grantCash(p.id, 6_000_000);
      await pool.query('UPDATE characters SET speed=80 WHERE id=$1', [p.id]);
    }
    const leadCar = await mkCar(shipper.id, 'pigeon');
    const spareCar = await mkCar(shipper.id, 'junker');
    const rivalCar = await mkCar(rival.id, 'pigeon');

    // Attach leadCar to an active in-transit convoy
    const convoyId = crypto.randomUUID();
    await pool.query(
      "INSERT INTO convoys (id, owner_character, origin, destination, status, arrives_at) VALUES ($1,$2,'docks','neon','transit', now() + interval '1 hour')",
      [convoyId, shipper.id],
    );
    await pool.query(
      "INSERT INTO convoy_contracts (convoy_id, shipper_id, lead_car_id) VALUES ($1,$2,$3)",
      [convoyId, shipper.id, leadCar],
    );

    // R2-H6-010: setHeirlooms, pinkSlipList, raceChallenge, pinkSlipRace all block convoy leadCar
    assert.equal((await call('POST', '/v1/dynasty/vault-annex', { token: shipper.token })).code, 200);
    assert.equal((await call('POST', '/v1/dynasty/heirlooms', { token: shipper.token, body: { carId: leadCar } })).body.error,
      'encumbered', 'R2-H6-010: setHeirlooms blocks active convoy lead car');
    assert.equal((await call('POST', `/v1/races/pinkslip/${leadCar}`, { token: shipper.token, body: { on: true } })).body.error,
      'convoy_locked', 'R2-H6-010: pinkSlipList blocks active convoy lead car');

    // Even if pink_slip/race_limit were pre-set before convoy launch, raceChallenge and pinkSlipRace block it
    await pool.query('UPDATE cars SET race_limit=50000, pink_slip=true WHERE id=$1', [leadCar]);
    assert.equal((await call('POST', `/v1/races/challenge/${shipper.id}`, { token: rival.token, body: { myCar: rivalCar, theirCar: leadCar, wager: 5000 } })).body.error,
      'convoy_locked', 'R2-H6-010: raceChallenge blocks active convoy lead car');
    assert.equal((await call('POST', `/v1/races/pinks/${shipper.id}`, { token: rival.token, body: { myCar: rivalCar, theirCar: leadCar } })).body.error,
      'convoy_locked', 'R2-H6-010: pinkSlipRace blocks active convoy lead car');

    // R2-H6-010: pinkSlipRace enforces GARAGE_CAP on winner/challenger
    assert.equal((await call('POST', `/v1/races/pinkslip/${spareCar}`, { token: shipper.token, body: { on: true } })).code, 200);
    while (Number((await pool.query('SELECT COUNT(*)::int n FROM cars WHERE character_id=$1', [rival.id])).rows[0].n) < CONSTANTS.GARAGE_CAP) {
      await mkCar(rival.id, 'junker');
    }
    assert.equal((await call('POST', `/v1/races/pinks/${shipper.id}`, { token: rival.token, body: { myCar: rivalCar, theirCar: spareCar } })).body.error,
      'full', 'R2-H6-010: pinkSlipRace rejects challenger already at GARAGE_CAP');

    // Clean up convoy so invariants stay tidy
    await pool.query("UPDATE convoys SET status='done' WHERE id=$1", [convoyId]);

    // R2-H6-011: sleepWindowActive enforced across raceChallenge, pinkSlipRace, boxing fight/announce, stable match, speakeasy standover
    const slCar = await mkCar(sleeper.id, 'junker');
    assert.equal((await call('POST', `/v1/races/list/${slCar}`, { token: sleeper.token, body: { limit: 20000 } })).code, 200);
    assert.equal((await call('POST', `/v1/races/pinkslip/${slCar}`, { token: sleeper.token, body: { on: true } })).code, 200);
    const slFighter = (await call('POST', '/v1/boxing/recruit', { token: sleeper.token, body: { name: 'Sleepy Joe' } })).body.id;
    const shFighter = (await call('POST', '/v1/boxing/recruit', { token: shipper.token, body: { name: 'Night Owl' } })).body.id;
    assert.equal((await call('POST', '/v1/boxing/list', { token: sleeper.token, body: { fighter: slFighter, stake: 10000 } })).code, 200);
    const slRacer = (await call('POST', '/v1/stable/buy', { token: sleeper.token, body: { kind: 'dog', name: 'Snooze Hound' } })).body.id;
    const shRacer = (await call('POST', '/v1/stable/buy', { token: shipper.token, body: { kind: 'dog', name: 'Midnight Dog' } })).body.id;
    assert.equal((await call('POST', `/v1/stable/list/${slRacer}`, { token: sleeper.token, body: { limit: 10000 } })).code, 200);
    await pool.query(
      `INSERT INTO speakeasies (district_id, owner_character, name, prestige, cellar_units, income_at)
       VALUES ('docks', $1, 'Quiet Lounge', 10, 0, now())
       ON CONFLICT (district_id) DO UPDATE SET owner_character=$1`,
      [sleeper.id],
    );
    await pool.query("UPDATE account_persistent SET made_until = now() + interval '30 days' WHERE account_id=$1", [shipper.accountId]);
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [shipper.id]);
    // Put sleeper into active Off-the-Clock sleep window
    await pool.query("UPDATE characters SET sleep_until = now() + interval '8 hours' WHERE id=$1", [sleeper.id]);

    assert.equal((await call('POST', `/v1/races/challenge/${sleeper.id}`, { token: shipper.token, body: { myCar: spareCar, theirCar: slCar, wager: 5000 } })).body.error,
      'sleeping', 'R2-H6-011: raceChallenge blocks sleeping opponent');
    assert.equal((await call('POST', `/v1/races/pinks/${sleeper.id}`, { token: shipper.token, body: { myCar: spareCar, theirCar: slCar } })).body.error,
      'sleeping', 'R2-H6-011: pinkSlipRace blocks sleeping opponent');
    assert.equal((await call('POST', `/v1/boxing/fight/${sleeper.id}`, { token: shipper.token, body: { myFighter: shFighter, theirFighter: slFighter, stake: 10000 } })).body.error,
      'sleeping', 'R2-H6-011: fightBout blocks sleeping opponent');
    assert.equal((await call('POST', `/v1/boxing/announce/${sleeper.id}`, { token: shipper.token, body: { myFighter: shFighter, theirFighter: slFighter } })).body.error,
      'sleeping', 'R2-H6-011: announceMainEvent blocks sleeping opponent');
    assert.equal((await call('POST', `/v1/stable/match/${sleeper.id}`, { token: shipper.token, body: { myRacer: shRacer, theirRacer: slRacer, stake: 10000 } })).body.error,
      'sleeping', 'R2-H6-011: matchRace blocks sleeping opponent');
    assert.equal((await call('POST', '/v1/speakeasy/docks/standover', { token: shipper.token })).body.error,
      'sleeping', 'R2-H6-011: standoverSpeakeasy blocks sleeping owner');
    console.log('✓ R2-H6-010 + R2-H6-011 verified');
  }

  // ── 7. R2-H6-015: Mentor Recruit Bonus Gated on Graduation (No Level-1 Alt Respect Farming) ──
  {
    const mentor = await mk('Mentor Vet');
    const alt1 = await mk('LevelOne Alt');
    await setLevel(mentor.id, 25);
    await grantCash(mentor.id, 500_000);
    const mg = (await call('POST', '/v1/gangs', { token: mentor.token, body: { name: 'Mentor Fam', tag: 'MFM' } })).body.gangId;
    assert.equal((await call('POST', `/v1/gangs/${mg}/join`, { token: alt1.token })).code, 200);
    assert.equal((await call('POST', '/v1/mentor/seeking', { token: alt1.token, body: { on: true } })).code, 200);
    assert.equal((await call('POST', `/v1/mentor/offer/${alt1.id}`, { token: mentor.token })).code, 200);
    assert.equal((await call('POST', `/v1/mentor/accept/${mentor.id}`, { token: alt1.token })).code, 200);

    // Level-1 alt cannot trigger familyRecruitBonus via claim, welcome, or gift
    const rep0 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [mentor.id])).rows[0].respect);
    assert.equal((await call('POST', '/v1/mentor/claim', { token: alt1.token })).body.error, 'nothing',
      'R2-H6-015: Level-1 protege cannot claim familyRecruitBonus');
    const wel = await call('POST', `/v1/mentor/welcome/${alt1.id}`, { token: mentor.token });
    assert.equal(wel.code, 200, JSON.stringify(wel.body));
    assert.equal(wel.body.familyRecruitBonus, undefined, 'R2-H6-015: mentorWelcome does not award graduation recruit bonus at L1');
    const gft = await call('POST', `/v1/mentor/gift/${alt1.id}`, { token: mentor.token });
    assert.equal(gft.code, 200, JSON.stringify(gft.body));
    assert.equal(gft.body.familyRecruitBonus, undefined, 'R2-H6-015: mentorGift does not award graduation recruit bonus at L1');
    const repAfterL1 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [mentor.id])).rows[0].respect);
    assert.equal(repAfterL1 - rep0, MENTOR.WELCOME_RESPECT, 'mentor only earned welcome respect at L1 (not +100 recruit bonus)');

    // Once protege reaches graduation level (L20), claimMentor awards familyRecruitBonus (+100 respect)
    await setLevel(alt1.id, 20);
    const gradClaim = await call('POST', '/v1/mentor/claim', { token: alt1.token });
    assert.equal(gradClaim.code, 200, JSON.stringify(gradClaim.body));
    assert.equal(gradClaim.body.graduated, true);
    assert.equal(gradClaim.body.familyRecruitBonus?.respect, MENTOR_GRADUATE_BONUS.FAMILY_RECRUIT_RESPECT,
      'R2-H6-015: graduation claim awards familyRecruitBonus (+100 respect)');
    console.log('✓ R2-H6-015 verified');
  }

  // ── 8. R2-H3-008 (Marriage Mid-Bleed Block) & R2-H4-005 (retireElder Pre-Locking) ──
  {
    const prop = await mk('Bleed Proposer');
    const acc = await mk('Bleed Acceptor');
    const attacker = await mk('Bleed Shooter');
    await grantCash(prop.id, 200_000);
    await grantCash(acc.id, 200_000);
    assert.equal((await call('POST', `/v1/dynasty/propose/${acc.id}`, { token: prop.token })).code, 200);

    // Put proposer into active bleed_outs
    await pool.query(
      `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, '{}', 'bleeding', now() + interval '5 minutes')`,
      [prop.id, prop.accountId, attacker.id, attacker.accountId, attacker.name],
    );
    const midBleedAcc = await call('POST', `/v1/dynasty/accept/${prop.accountId}`, { token: acc.token });
    assert.equal(midBleedAcc.code, 400);
    assert.equal(midBleedAcc.body.error, 'bleeding', 'R2-H3-008: acceptMarriage rejects while proposer is bleeding out');
    await pool.query("DELETE FROM bleed_outs WHERE victim_id=$1", [prop.id]);

    // R2-H4-005: POST /v1/dynasty/retire pre-locks external market bidder cleanly and preserves §10.4
    const elder = await mk('Retiring Elder');
    const bidder = await mk('Market Bidder');
    await setLevel(elder.id, 45);
    await setLevel(bidder.id, 15);
    await grantCash(elder.id, 500_000);
    await grantCash(bidder.id, 500_000);
    const carId = await mkCar(elder.id, 'pigeon');
    const ml = await call('POST', '/v1/market', { token: elder.token, body: { carId, minBid: 10000, buyNow: 100000 } });
    assert.equal(ml.code, 200, JSON.stringify(ml.body));
    const bidCash0 = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [bidder.id])).rows[0].cash);
    assert.equal((await call('POST', `/v1/market/${ml.body.id}/bid`, { token: bidder.token, body: { amount: 20000 } })).code, 200);

    const ret = await call('POST', '/v1/dynasty/retire', { token: elder.token, body: { heirName: 'Elder Junior' } });
    assert.equal(ret.code, 200, JSON.stringify(ret.body));
    assert.equal(ret.body.heirName, 'Elder Junior');
    assert.equal(Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [bidder.id])).rows[0].cash), bidCash0,
      'R2-H4-005: pre-locked bidder receives exact refund on Elder retirement');
    console.log('✓ R2-H3-008 + R2-H4-005 verified');
  }

  // ── 9. §10.4 Zero-Drift Ledger Invariant Gate ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, true, `§10.4 ledger invariants failed: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);
  console.log('✅ audit-r2-f4.js PASS (all F4 fixes & §10.4 zero-drift ledger invariants verified)');
} finally {
  await app.close();
}
