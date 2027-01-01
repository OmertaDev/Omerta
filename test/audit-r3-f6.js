// Round 3 Audit Remediation Regression Suite — Fixer F6
// Covers ALL 18 findings: R3-H5-001 through R3-H5-018
//   R3-H5-001: NPC solvent player-loan 24h cap (taken time + account scope + loan:take tx)
//   R3-H5-002: NPC freight passes { isAgent: true } (protects 40-unit human reserve & human_bought) + slippage quote
//   R3-H5-003: pairHistory gates live target status behind fresh intel/wiretap & checks sleepWindowActive
//   R3-H5-004: Wire witpro blocks, disinfo masking in placeTap (preserving informant pierce), watch inHole/witpro/exactDecimalGte
//   R3-H5-005: retireResident canonical lock order (districts -> gangs -> removeMember BEFORE bounties/sabotage/boxing)
//   R3-H5-006: Vanity setPlate FOR UPDATE + ownership/listed/pledged/minted + personal vanity actor state gates
//   R3-H5-007: Provenance pre-opens_at sealing (still claimable post-closes_at), SQL scarcity aggregate, exactDecimalAdd
//   R3-H5-008: Actor state gates on claimBookChapter/claimCollectionMilestone/claimSkillDiary/claimCareer/claimBulletin/dedicateLandmark/payDues
//   R3-H5-009: Street Referendum excludes house_agent:* & snapshots closed-cycle quorum against mid-week signup drift
//   R3-H5-010: fulfillCall preserves Resident Favor (+5%..+15%) multiplier on freight payout ceiling
//   R3-H5-011: dedicateLandmark serializes first-time unclaimed district dedications (no unhandled PG 23505)
//   R3-H5-012: Megaproject completing across phase milestone awards phasePrestigeAwarded
//   R3-H5-013: Opportunities consignment reserve minNext, publicView masking, convoy_escort p2pDemand district, L30 arb filter
//   R3-H5-014: /v1/day gates alert actionPaths on street status & exposes /v1/daily/checkin actionPath when streak claimed
//   R3-H5-015: NPC population excludes GP/unavailable cars from pink_slip, L30 goods at L1, active event entrants, witpro/bleeding
//   R3-H5-016: Larceny Skill Seal rejects !jailed without burning cooldown & cleans pen_break_members on breakout
//   R3-H5-017: Explore gates jailed/hosp/safe/witpro on streetLife/wire/landmark/megaproject/made/vanity, legacy sub-floor, MAX_PER_ACCOUNT, sleep/sameCrew
//   R3-H5-018: Banned accounts excluded from honor/collection/builder/vouch boards & counts (with LEFT JOIN preserving synthetic vouchers)
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.PRIME_TIME_LIVE = 'off';
process.env.CLUE_DROP_P = '0';
process.env.FAT_ENVELOPE_P = '0';
process.env.MOD_KEY = 'r3-f6-mod-key';
process.env.JWT_SECRET = 'r3-f6-jwt-secret-0123456789abcdef0123456789abcdef';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { adultAuthFixture } from './auth-fixture.js';
import { buildServer } from './server-fixture.js';
import {
  GOODS,
  LANDMARKS,
  MEGAPROJECT,
  PACING,
  POPULATION,
  WIRE,
  goodMinLevelOf,
  priceBlock,
} from '../src/rules.ts';
import {
  retireResident,
  residentAct,
  runPopulation,
  runResidentBehaviour,
  settleResidentBorrowerLoans,
  spawnResident,
} from '../src/population.ts';
import { GOODS_MARKET } from '../src/goodsmarket.ts';
import { goodsBuyQuote } from '../src/goodsquote.ts';
import { sweepStandingWatches, sweepWireAlerts } from '../src/wire.ts';
import * as Vanity from '../src/vanity.ts';
import { activeReferendumEffects, referendumCycleOf } from '../src/referendum.ts';
import { generateContactCalls } from '../src/contacts.ts';
import { systemCoverage } from '../src/explore.ts';
import { vouchCounts } from '../src/vouch.ts';
import { recordPlayerIntel } from '../src/playerintel.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, mod = false, key = crypto.randomUUID() } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (mod) headers['x-mod-key'] = process.env.MOD_KEY;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = key;
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({ method, url, headers, payload: body });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

const respectFor = (lvl) => PACING.LEVEL_DIVISOR * (lvl - 1) * (lvl - 1);

const mk = async (name, { loc = 'docks', level = 1, cash = 0, omr = 0, agent = false } = {}) => {
  const auth = agent
    ? await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } })
    : await call('POST', '/v1/auth/guest', { body: adultAuthFixture() });
  assert.equal(auth.code, 200, JSON.stringify(auth.body));
  const token = auth.body.token;
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  const respect = respectFor(level);
  await pool.query('UPDATE characters SET loc=$2, respect=$3, cash=cash+$4 WHERE id=$1', [me.id, loc, respect, cash]);
  if (omr > 0) {
    await pool.query('UPDATE account_persistent SET omr=omr+$2 WHERE account_id=$1', [acct, omr]);
  }
  return { token, id: me.id, acct, name };
};

const runNpcAct = async (npcId) => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const row = (await c.query(
      'SELECT id, cash, loc, respect, npc_seed, guard_price, fade_limit, duel_limit FROM characters WHERE id=$1 FOR UPDATE',
      [npcId],
    )).rows[0];
    const act = await residentAct(c, row);
    await c.query('COMMIT');
    return act;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
};

const bossBand = POPULATION.BANDS.find((b) => b.id === 'boss');
const cornerBand = POPULATION.BANDS.find((b) => b.id === 'corner');

// ═════════════════════════════════════════════════════════════════════════════
// 1. R3-H5-001: NPC solvent player-loan demand 24h cap uses taken time + account scope
// ═════════════════════════════════════════════════════════════════════════════
{
  const shark = await mk('Loan Farmer', { level: 15, cash: 200_000 });
  const loanIds = [];
  for (let i = 0; i < 5; i++) {
    const r = await call('POST', '/v1/loans', {
      token: shark.token,
      body: { amount: 25_000, rate: 0.15, hours: 12 },
    });
    assert.equal(r.code, 200, JSON.stringify(r.body));
    loanIds.push(r.body.id);
  }
  // Age all 5 offers to 25h old (still live within 48h TTL, outside naive offered_at 24h check)
  await pool.query(
    "UPDATE loans SET offered_at = now() - interval '25 hours' WHERE id = ANY($1::text[])",
    [loanIds],
  );
  const npcs = [];
  for (let i = 0; i < 5; i++) {
    const c = await pool.connect();
    await c.query('BEGIN');
    const r = await spawnResident(c, { band: bossBand, marks: {} });
    await c.query('UPDATE characters SET cash=200000, npc_seed=100000, guard_price=1000, fade_limit=1000, duel_limit=1000 WHERE id=$1', [r.id]);
    await c.query('COMMIT');
    c.release();
    npcs.push(r.id);
  }
  let borrowedFirstWave = 0;
  for (const nid of npcs) {
    if (await runNpcAct(nid) === 'borrowed') borrowedFirstWave++;
  }
  assert.equal(borrowedFirstWave, 2, `R3-H5-001: aged 25h offers capped at 2 NPC borrows per 24h (got ${borrowedFirstWave})`);

  // Even after settling those 2 loans immediately (with backdated due_at), the next wave still cannot bypass 2/24h
  await pool.query("UPDATE loans SET due_at = now() - interval '1 minute' WHERE id = ANY($1::text[]) AND status='active'", [loanIds]);
  const repaid = await settleResidentBorrowerLoans(pool);
  assert.equal(repaid, 2, 'first 2 loans repaid');
  let borrowedSecondWave = 0;
  for (const nid of npcs.slice(2)) {
    if (await runNpcAct(nid) === 'borrowed') borrowedSecondWave++;
  }
  assert.equal(borrowedSecondWave, 0, `R3-H5-001: 24h cap still holds after repayment (got ${borrowedSecondWave})`);
  // Clean up remaining open offers so they don't interfere with later NPC tests
  await pool.query("UPDATE loans SET status='cancelled' WHERE id = ANY($1::text[]) AND status='open'", [loanIds]);
  console.log('✓ R3-H5-001 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 2. R3-H5-002: NPC freight passes { isAgent: true } (preserves 40-unit human reserve & human_bought)
// ═════════════════════════════════════════════════════════════════════════════
{
  const blk = priceBlock();
  const maxAgentUnits = GOODS_MARKET.STOCK_PER_BLOCK - GOODS_MARKET.HUMAN_RESERVE_UNITS;
  for (const g of GOODS) {
    await pool.query(
      `INSERT INTO goods_market_liquidity (good_id, district, price_block, bought, sold, human_bought, human_sold, updated_at)
       VALUES ($1, 'foundry', $2, $3, 0, 0, 0, now())
       ON CONFLICT (good_id, district) DO UPDATE SET price_block=$2, bought=$3, sold=0, human_bought=0, human_sold=0, updated_at=now()`,
      [g.id, blk, maxAgentUnits],
    );
  }
  const c = await pool.connect();
  await c.query('BEGIN');
  const npc = await spawnResident(c, { band: bossBand, marks: {} });
  await c.query(
    "UPDATE characters SET loc='foundry', cash=200000, npc_seed=100000, guard_price=1000, fade_limit=1000, duel_limit=1000 WHERE id=$1",
    [npc.id],
  );
  await c.query(
    "INSERT INTO loans (id, lender_character, principal, rate, hours, status) VALUES ($1,$2,1000,0.1,24,'open')",
    [`r3f6-loan-${npc.id}`, npc.id],
  );
  await c.query(
    "INSERT INTO market_listings (id, seller_character, kind, good_id, qty, district, price, expires_at) VALUES ($1,$2,'order',$3,1,'foundry',1,now()+interval '1 day')",
    [`r3f6-ord-${npc.id}`, npc.id, GOODS[0].id],
  );
  await c.query('COMMIT');
  c.release();

  const actRes = await runNpcAct(npc.id);
  assert.notEqual(actRes, 'freighted', 'R3-H5-002: NPC must not buy into the 40-unit human reserve');
  const liqFoundry = (await pool.query(
    "SELECT good_id, bought, human_bought FROM goods_market_liquidity WHERE district='foundry' AND price_block=$1",
    [blk],
  )).rows;
  for (const row of liqFoundry) {
    assert.equal(Number(row.bought), maxAgentUnits, `R3-H5-002: ${row.good_id} human 40-unit reserve untouched`);
    assert.equal(Number(row.human_bought), 0, `R3-H5-002: ${row.good_id} human_bought untouched by NPC`);
  }

  // Now test partially depleted shop (bought=100, human_bought=0): NPC succeeds, pays slippage, leaves human_bought=0
  const g0 = GOODS[0].id;
  await pool.query(
    `INSERT INTO goods_market_liquidity (good_id, district, price_block, bought, sold, human_bought, human_sold, updated_at)
     VALUES ($1, 'canal', $2, 100, 0, 0, 0, now())
     ON CONFLICT (good_id, district) DO UPDATE SET price_block=$2, bought=100, sold=0, human_bought=0, human_sold=0, updated_at=now()`,
    [g0, blk],
  );
  await pool.query("UPDATE characters SET loc='canal', cash=200000 WHERE id=$1", [npc.id]);
  const origRandom = Math.random;
  Math.random = () => 0;
  try {
    const cashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [npc.id])).rows[0].cash);
    const act2 = await runNpcAct(npc.id);
    assert.equal(act2, 'freighted');
    const cargo = (await pool.query('SELECT good_id, qty FROM character_cargo WHERE character_id=$1', [npc.id])).rows[0];
    const cashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [npc.id])).rows[0].cash);
    const expectedQuote = goodsBuyQuote(cargo.good_id, 'canal', Number(cargo.qty), {}, blk, { depletedUnits: 100 });
    assert.equal(cashBefore - cashAfter, expectedQuote.total, 'R3-H5-002: NPC pays slippage-adjusted quote matching depletedUnits');
    const liqRow = (await pool.query(
      "SELECT bought, human_bought FROM goods_market_liquidity WHERE good_id=$1 AND district='canal'",
      [cargo.good_id],
    )).rows[0];
    assert.equal(Number(liqRow.human_bought), 0, 'R3-H5-002: NPC freight never increments human_bought');
  } finally {
    Math.random = origRandom;
  }
  console.log('✓ R3-H5-002 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 3. R3-H5-003: pairHistory stops leaking live safehouse/witpro/jail/hosp/sleep without fresh intel
// ═════════════════════════════════════════════════════════════════════════════
{
  const viewer = await mk('Oracle Viewer', { level: 12, cash: 50_000 });
  const target = await mk('Oracle Target', { level: 12, cash: 50_000 });
  await pool.query(
    "INSERT INTO contacts (owner_account, contact_account, how, met_at) VALUES ($1,$2,'met',now())",
    [viewer.acct, target.acct],
  );
  // Without wiretap or fresh intel, private live states MUST NOT flip canPvp / canDuel
  const freeHist = (await call('GET', `/v1/people/history/${target.id}`, { token: viewer.token })).body;
  assert.equal(freeHist.actions.canPvp, true);
  assert.equal(freeHist.actions.canDuel, true);

  await pool.query("UPDATE characters SET safe_until = now() + interval '2 hours' WHERE id=$1", [target.id]);
  const safeHist = (await call('GET', `/v1/people/history/${target.id}`, { token: viewer.token })).body;
  assert.equal(safeHist.actions.canPvp, true, 'R3-H5-003: no safehouse oracle leak without intel');
  assert.equal(safeHist.actions.canDuel, true);

  await pool.query("UPDATE characters SET safe_until=NULL, witpro_until = now() + interval '2 hours' WHERE id=$1", [target.id]);
  const wpHist = (await call('GET', `/v1/people/history/${target.id}`, { token: viewer.token })).body;
  assert.equal(wpHist.actions.canPvp, true, 'R3-H5-003: no witpro oracle leak without intel');
  assert.equal(wpHist.actions.canWire, true, 'R3-H5-003: canWire does not leak witpro without intel');

  // With fresh intel, live sleepWindowActive and witpro ARE accurately reflected
  await pool.query("UPDATE characters SET witpro_until=NULL, sleep_until = now() + interval '4 hours' WHERE id=$1", [target.id]);
  const targetRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [target.id])).rows[0];
  await recordPlayerIntel(pool, viewer.acct, targetRow, { source: 'encounter', sourceName: viewer.name });
  const sleepIntelHist = (await call('GET', `/v1/people/history/${target.id}`, { token: viewer.token })).body;
  assert.equal(sleepIntelHist.actions.canPvp, false, 'R3-H5-003: fresh intel reflects sleepWindowActive on canPvp');
  assert.equal(sleepIntelHist.actions.canDuel, false, 'R3-H5-003: fresh intel reflects sleepWindowActive on canDuel');

  await pool.query('UPDATE characters SET sleep_until=NULL WHERE id=$1', [target.id]);
  const awakeIntelHist = (await call('GET', `/v1/people/history/${target.id}`, { token: viewer.token })).body;
  assert.equal(awakeIntelHist.actions.canPvp, true);
  assert.equal(awakeIntelHist.actions.canDuel, true);
  console.log('✓ R3-H5-003 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 4. R3-H5-004: Wire witpro blocking, disinfo masking in placeTap (informant pierces), standing watch guards
// ═════════════════════════════════════════════════════════════════════════════
{
  const spy = await mk('Wire Spy', { level: 20, cash: 100_000, omr: 2000 });
  const witness = await mk('Protected Witness', { loc: 'cathedral', level: 12, cash: 50_000 });
  const decoyer = await mk('Disinfo Mark', { loc: 'neon', level: 12, cash: 50_000, omr: 500 });
  await pool.query(
    "INSERT INTO contacts (owner_account, contact_account, how) VALUES ($1,$2,'met'),($1,$3,'met')",
    [spy.acct, witness.acct, decoyer.acct],
  );
  // Subscribe Tier 2 for standing watches
  assert.equal((await call('POST', '/v1/wire/subscribe', { token: spy.token, body: { tier: 2 } })).code, 200);

  // Witness enters witpro -> OMR tap, informant, and watch MUST all fail with 'witpro'
  await pool.query("UPDATE characters SET witpro_until = now() + interval '2 hours' WHERE id=$1", [witness.id]);
  assert.equal((await call('POST', `/v1/wire/tap/${witness.id}`, { token: spy.token, body: {} })).body.error, 'witpro');
  assert.equal((await call('POST', `/v1/wire/informant/${witness.id}`, { token: spy.token, body: {} })).body.error, 'witpro');
  assert.equal((await call('POST', `/v1/wire/watch/${witness.id}`, { token: spy.token, body: {} })).body.error, 'witpro');

  // Pre-existing tap/informant/watch placed BEFORE witpro -> hidden from wireBoard, alerts suppressed, watch paused
  await pool.query('UPDATE characters SET witpro_until=NULL WHERE id=$1', [witness.id]);
  assert.equal((await call('POST', `/v1/wire/watch/${witness.id}`, { token: spy.token, body: {} })).code, 200);
  assert.equal((await call('POST', `/v1/wire/informant/${witness.id}`, { token: spy.token, body: {} })).code, 200);
  await pool.query("UPDATE characters SET witpro_until = now() + interval '2 hours', wanted_until = now() + interval '2 hours' WHERE id=$1", [witness.id]);
  const wbWitpro = (await call('GET', '/v1/wire', { token: spy.token })).body;
  assert.equal(wbWitpro.taps.some((t) => t.target === witness.id), false, 'R3-H5-004: wireBoard omits witpro tap');
  assert.equal(wbWitpro.informants.some((i) => i.target === witness.id), false, 'R3-H5-004: wireBoard omits witpro informant');
  const alertsWitpro = await sweepWireAlerts(pool);
  assert.equal(alertsWitpro.fired, 0, 'R3-H5-004: sweepWireAlerts skips witpro targets');

  // Standing watch renewal paused on witpro target AND when watcher is inHole
  await pool.query("UPDATE wiretaps SET expires_at = now() + interval '5 minutes' WHERE watcher_character=$1 AND target_character=$2", [spy.id, witness.id]);
  const omrBeforeSweep = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [spy.acct])).rows[0].omr);
  const sw1 = await sweepStandingWatches(pool);
  assert.equal(sw1.renewed, 0, 'R3-H5-004: watch paused on witpro target');
  assert.equal(Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [spy.acct])).rows[0].omr), omrBeforeSweep);

  await pool.query('UPDATE characters SET witpro_until=NULL WHERE id=$1', [witness.id]);
  await pool.query("UPDATE characters SET jail_until = now() + interval '2 hours', hole_until = now() + interval '2 hours' WHERE id=$1", [spy.id]);
  const sw2 = await sweepStandingWatches(pool);
  assert.equal(sw2.renewed, 0, 'R3-H5-004: watch paused while watcher is inHole');
  assert.equal(Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [spy.acct])).rows[0].omr), omrBeforeSweep);
  await pool.query('UPDATE characters SET jail_until=NULL, hole_until=NULL WHERE id=$1', [spy.id]);

  // Disinfo masks true district in placeTap (both player_intel and wireBoard), while informant STILL pierces disinfo
  assert.equal((await call('POST', '/v1/wire/disinfo', { token: decoyer.token, body: {} })).code, 200);
  await pool.query('DELETE FROM player_intel WHERE owner_account=$1 AND target_character=$2', [spy.acct, decoyer.id]);
  assert.equal((await call('POST', `/v1/wire/tap/${decoyer.id}`, { token: spy.token, body: {} })).code, 200);
  const piAfterTap = (await pool.query('SELECT facts FROM player_intel WHERE owner_account=$1 AND target_character=$2', [spy.acct, decoyer.id])).rows[0];
  assert.notEqual(piAfterTap?.facts?.loc, 'neon', 'R3-H5-004: placeTap does not leak true disinfo loc into player_intel');
  const tapView = (await call('GET', '/v1/wire', { token: spy.token })).body.taps.find((t) => t.target === decoyer.id);
  assert.notEqual(tapView.loc, 'neon', 'R3-H5-004: scrambleTap masks true loc under disinfo');

  assert.equal((await call('POST', `/v1/wire/informant/${decoyer.id}`, { token: spy.token, body: {} })).code, 200);
  const infoView = (await call('GET', '/v1/wire', { token: spy.token })).body.informants.find((i) => i.target === decoyer.id);
  assert.equal(infoView.loc, 'neon', 'R3-H5-004: informant intentionally pierces disinfo');
  console.log('✓ R3-H5-004 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 5. R3-H5-005: retireResident acquires districts -> gangs -> removeMember BEFORE bounties/sabotage/boxing
// ═════════════════════════════════════════════════════════════════════════════
{
  const c0 = await pool.connect();
  await c0.query('BEGIN');
  const bossNpc = await spawnResident(c0, { band: bossBand, marks: { fighter: true } });
  const gangId = `gang-retire-${crypto.randomUUID().slice(0, 8)}`;
  await c0.query("INSERT INTO gangs (id, name, tag, npc_flag) VALUES ($1, 'Retire Test Fam', 'RTF', true)", [gangId]);
  await c0.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'boss')", [gangId, bossNpc.id]);
  await c0.query("UPDATE districts SET holder_gang=$1 WHERE id='brick'", [gangId]);
  await c0.query(
    "INSERT INTO bounties (target_character, kind, amount, posted_by) VALUES ($1, 'kill', 5000, 'HOUSE')",
    [bossNpc.id],
  );
  await c0.query('COMMIT');
  c0.release();

  const lockOrder = [];
  const c = await pool.connect();
  const origQuery = c.query.bind(c);
  c.query = async (sql, params) => {
    const text = typeof sql === 'string' ? sql : String(sql?.text || '');
    if (/FOR UPDATE/i.test(text)) {
      const m = /\bFROM\s+([a-z_]+)/i.exec(text);
      if (m) lockOrder.push(m[1].toLowerCase());
    }
    return origQuery(sql, params);
  };
  await c.query('BEGIN');
  await retireResident(c, bossNpc.id);
  await c.query('COMMIT');
  c.release();

  const lastDistrictIdx = lockOrder.lastIndexOf('districts');
  const lastGangIdx = lockOrder.lastIndexOf('gangs');
  const firstBountyIdx = lockOrder.indexOf('bounties');
  const firstBoxingIdx = lockOrder.indexOf('boxing_bouts');
  assert(lastDistrictIdx >= 0 && lastGangIdx >= 0, `expected districts & gangs locks in ${JSON.stringify(lockOrder)}`);
  assert(lastDistrictIdx < lastGangIdx, `districts must lock before gangs: ${JSON.stringify(lockOrder)}`);
  if (firstBountyIdx >= 0) assert(lastGangIdx < firstBountyIdx, `gangs must lock before bounties: ${JSON.stringify(lockOrder)}`);
  if (firstBoxingIdx >= 0) assert(lastGangIdx < firstBoxingIdx, `gangs must lock before boxing_bouts: ${JSON.stringify(lockOrder)}`);
  console.log('✓ R3-H5-005 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 6. R3-H5-006: Vanity setPlate lock + ownership/listed/pledged/minted + personal vanity actor state gates
// ═════════════════════════════════════════════════════════════════════════════
{
  const van = await mk('Vanity Guy', { level: 10, cash: 50_000, omr: 500 });
  const buyer = await mk('Car Buyer', { level: 10, cash: 50_000 });
  const carListed = `car-list-${crypto.randomUUID().slice(0, 8)}`;
  const carPledged = `car-pldg-${crypto.randomUUID().slice(0, 8)}`;
  const carRace = `car-race-${crypto.randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO cars (id, character_id, model_id, trim_id, listed, pledged, plate)
     VALUES ($1,$4,'vitesse','stock',true,false,'ORIG1'),
            ($2,$4,'vitesse','stock',false,true,'ORIG2'),
            ($3,$4,'vitesse','stock',false,false,'ORIG3')`,
    [carListed, carPledged, carRace, van.id],
  );

  // Actor state gates on name, title, plate
  await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour', hole_until = now() + interval '1 hour' WHERE id=$1", [van.id]);
  assert.equal((await call('POST', '/v1/vanity/name', { token: van.token, body: { name: 'Hole Name' } })).body.error, 'hole');
  assert.equal((await call('POST', '/v1/vanity/title', { token: van.token, body: { title: 'Hole Title' } })).body.error, 'hole');
  assert.equal((await call('POST', `/v1/vanity/plate/${carRace}`, { token: van.token, body: { plate: 'HOLE1' } })).body.error, 'hole');

  await pool.query("UPDATE characters SET jail_until=NULL, hole_until=NULL, safe_until = now() + interval '1 hour' WHERE id=$1", [van.id]);
  assert.equal((await call('POST', '/v1/vanity/name', { token: van.token, body: { name: 'Safe Name' } })).body.error, 'safe');
  assert.equal((await call('POST', '/v1/vanity/title', { token: van.token, body: { title: 'Safe Title' } })).body.error, 'safe');
  assert.equal((await call('POST', `/v1/vanity/plate/${carRace}`, { token: van.token, body: { plate: 'SAFE1' } })).body.error, 'safe');
  await pool.query('UPDATE characters SET safe_until=NULL WHERE id=$1', [van.id]);

  // Listed and pledged cars rejected without burning $OMR
  const omrBefore = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [van.acct])).rows[0].omr);
  assert.equal((await call('POST', `/v1/vanity/plate/${carListed}`, { token: van.token, body: { plate: 'BAD1' } })).body.error, 'listed');
  assert.equal((await call('POST', `/v1/vanity/plate/${carPledged}`, { token: van.token, body: { plate: 'BAD2' } })).body.error, 'pledged');
  assert.equal(Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [van.acct])).rows[0].omr), omrBefore);

  // Cross-owner race: transfer carRace to buyer, then invoke Vanity.setPlate with stale seller h.owned.cars
  await pool.query('UPDATE cars SET character_id=$2 WHERE id=$1', [carRace, buyer.id]);
  const c = await pool.connect();
  await c.query('BEGIN');
  const chRow = (await c.query('SELECT * FROM characters WHERE id=$1 FOR UPDATE', [van.id])).rows[0];
  const staleH = {
    accountId: van.acct,
    acct: { omr: '500' },
    owned: { cars: [{ id: carRace, model_id: 'vitesse', plate: 'ORIG3' }] },
    ledger: async () => { throw new Error('must not debit OMR on cross-owner race'); },
  };
  await assert.rejects(
    () => Vanity.setPlate(chRow, carRace, 'STOLEN', c, staleH),
    (err) => err?.code === 'no_car',
    'R3-H5-006: cross-owner plate overwrite blocked',
  );
  await c.query('ROLLBACK');
  c.release();
  assert.equal((await pool.query('SELECT plate FROM cars WHERE id=$1', [carRace])).rows[0].plate, 'ORIG3');
  console.log('✓ R3-H5-006 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 7. R3-H5-007: Provenance window gate (closed pre-opens_at, open post-closes_at), SQL scarcity, exactDecimalAdd
// ═════════════════════════════════════════════════════════════════════════════
{
  const dropUser = await mk('Drop Tester', { level: 5 });
  const W1 = '0x' + 'a1'.repeat(20);
  const W2 = '0x' + 'b2'.repeat(20);
  const W3 = '0x' + 'c3'.repeat(20);
  await pool.query('UPDATE drop_state SET opens_at=NULL, closes_at=NULL WHERE id=1');
  await pool.query('UPDATE account_persistent SET wallet_address=$2, omr=0.1 WHERE account_id=$1', [dropUser.acct, W1]);
  await call('POST', '/v1/mod/drop/load', {
    mod: true,
    body: {
      rows: [
        { wallet: W1, omr: 0.2, freeMint: false, communities: [1, 4] },
        { wallet: W2, omr: 10, freeMint: false, communities: [1] },
        { wallet: W3, omr: 10, freeMint: false, communities: [1] },
      ],
    },
  });

  // Before window is announced -> provenance sealed
  const preBoard = (await call('GET', '/v1/provenance', { token: dropUser.token })).body;
  assert.equal(preBoard.eligible, false, 'R3-H5-007: provenance board sealed before opens_at');
  assert.deepEqual(preBoard.wards, []);
  assert.equal((await call('POST', '/v1/provenance', { token: dropUser.token, body: {} })).body.error, 'closed');

  // Future opens_at -> sealed with not_yet
  await call('POST', '/v1/mod/drop/window', {
    mod: true,
    body: { opensAt: new Date(Date.now() + 3600_000).toISOString(), closesAt: new Date(Date.now() + 7200_000).toISOString() },
  });
  assert.equal((await call('GET', '/v1/provenance', { token: dropUser.token })).body.eligible, false);
  assert.equal((await call('POST', '/v1/provenance', { token: dropUser.token, body: {} })).body.error, 'not_yet');

  // Open window -> claim fractional 0.2 OMR onto 0.1 OMR balance (exactDecimalAdd -> '0.3', no IEEE-754 drift)
  await call('POST', '/v1/mod/drop/window', {
    mod: true,
    body: { opensAt: new Date(Date.now() - 3600_000).toISOString(), closesAt: new Date(Date.now() + 3600_000).toISOString() },
  });
  const dc = await call('POST', '/v1/drop/claim', { token: dropUser.token, body: {} });
  assert.equal(dc.code, 200, JSON.stringify(dc.body));
  const omrStr = String((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [dropUser.acct])).rows[0].omr);
  assert.equal(omrStr, '0.3', `R3-H5-007: exactDecimalAdd prevents 0.1+0.2 float drift (got ${omrStr})`);

  // After closes_at -> provenance REMAINS claimable (test/drop.js contract) and picks scarcest community (4 < 1)
  await call('POST', '/v1/mod/drop/window', {
    mod: true,
    body: { opensAt: new Date(Date.now() - 7200_000).toISOString(), closesAt: new Date(Date.now() - 60_000).toISOString() },
  });
  const postBoard = (await call('GET', '/v1/provenance', { token: dropUser.token })).body;
  assert.equal(postBoard.eligible, true, 'R3-H5-007: provenance remains eligible after closes_at');
  const pc = await call('POST', '/v1/provenance', { token: dropUser.token, body: {} });
  assert.equal(pc.code, 200, JSON.stringify(pc.body));
  assert.equal(pc.body.pick, 4, 'R3-H5-007: SQL scarcity aggregate picks scarcest community 4');
  console.log('✓ R3-H5-007 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 8. R3-H5-008: Actor state gates on all 7 progression / status endpoints
// ═════════════════════════════════════════════════════════════════════════════
{
  const gater = await mk('State Gater', { level: 10, cash: 50_000, omr: 1000 });
  await pool.query("UPDATE characters SET path='gun' WHERE id=$1", [gater.id]);

  // Solitary confinement blocks all 5 progression claims + landmark + made
  await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour', hole_until = now() + interval '1 hour' WHERE id=$1", [gater.id]);
  assert.equal((await call('POST', '/v1/book/chapters/ch1_street_thug/claim', { token: gater.token, body: {} })).body.error, 'hole');
  assert.equal((await call('POST', '/v1/collection/crimes/claim', { token: gater.token, body: { tier: 50 } })).body.error, 'hole');
  assert.equal((await call('POST', '/v1/diaries/docks/easy/claim', { token: gater.token, body: {} })).body.error, 'hole');
  assert.equal((await call('POST', '/v1/career/ca_path', { token: gater.token, body: {} })).body.error, 'hole');
  assert.equal((await call('POST', '/v1/bulletin/claim', { token: gater.token, body: {} })).body.error, 'hole');
  assert.equal((await call('POST', '/v1/landmarks/docks', { token: gater.token, body: { amount: LANDMARKS.MIN_DEDICATE } })).body.error, 'hole');
  assert.equal((await call('POST', '/v1/made', { token: gater.token, body: {} })).body.error, 'hole');

  // Safehouse blocks all 7
  await pool.query("UPDATE characters SET jail_until=NULL, hole_until=NULL, safe_until = now() + interval '1 hour' WHERE id=$1", [gater.id]);
  assert.equal((await call('POST', '/v1/book/chapters/ch1_street_thug/claim', { token: gater.token, body: {} })).body.error, 'safe');
  assert.equal((await call('POST', '/v1/collection/crimes/claim', { token: gater.token, body: { tier: 50 } })).body.error, 'safe');
  assert.equal((await call('POST', '/v1/diaries/docks/easy/claim', { token: gater.token, body: {} })).body.error, 'safe');
  assert.equal((await call('POST', '/v1/career/ca_path', { token: gater.token, body: {} })).body.error, 'safe');
  assert.equal((await call('POST', '/v1/bulletin/claim', { token: gater.token, body: {} })).body.error, 'safe');
  assert.equal((await call('POST', '/v1/landmarks/docks', { token: gater.token, body: { amount: LANDMARKS.MIN_DEDICATE } })).body.error, 'safe');
  assert.equal((await call('POST', '/v1/made', { token: gater.token, body: {} })).body.error, 'safe');

  // Hospital and witpro block payDues
  await pool.query("UPDATE characters SET safe_until=NULL, hosp_until = now() + interval '1 hour' WHERE id=$1", [gater.id]);
  assert.equal((await call('POST', '/v1/made', { token: gater.token, body: {} })).body.error, 'hosp');
  await pool.query("UPDATE characters SET hosp_until=NULL, witpro_until = now() + interval '1 hour' WHERE id=$1", [gater.id]);
  assert.equal((await call('POST', '/v1/made', { token: gater.token, body: {} })).body.error, 'witpro');
  await pool.query('UPDATE characters SET witpro_until=NULL WHERE id=$1', [gater.id]);
  console.log('✓ R3-H5-008 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 9. R3-H5-009: Street Referendum excludes house_agent:* & snapshots closed-cycle quorum
// ═════════════════════════════════════════════════════════════════════════════
{
  const houseBot = await mk('House Bot', { level: 10, agent: true });
  await pool.query(
    "UPDATE accounts SET auth_provider='agent', auth_subject='house_agent:test-bot-1' WHERE id=$1",
    [houseBot.acct],
  );
  const hv = await call('POST', '/v1/referendum/vote', {
    token: houseBot.token,
    body: { proposalId: 'caper_double_draft', choice: 'yes' },
  });
  assert.equal(hv.code, 400);
  assert.equal(hv.body.error, 'house_agent', 'R3-H5-009: house_agent:* blocked from voting');

  // Snapshot closed-cycle quorum: simulate a fresh small city (2 active players) voting in prevCycle
  const prevCycle = Math.max(0, referendumCycleOf() - 1);
  await pool.query('DELETE FROM city_referendum_votes WHERE cycle=$1', [prevCycle]);
  await pool.query('DELETE FROM telemetry WHERE id=$1', [`referendum_quorum:${prevCycle}`]);
  // Temporarily hide other living non-NPC characters to simulate 2-player population at cycle close
  const v1 = await mk('Voter One', { level: 10 });
  const v2 = await mk('Voter Two', { level: 10 });
  const otherLiving = (await pool.query(
    'SELECT id FROM characters WHERE alive AND NOT is_npc AND id NOT IN ($1,$2)',
    [v1.id, v2.id],
  )).rows.map((r) => r.id);
  if (otherLiving.length) {
    await pool.query('UPDATE characters SET alive=false WHERE id = ANY($1::text[])', [otherLiving]);
  }
  await pool.query(
    `INSERT INTO city_referendum_votes (cycle, proposal_id, account_id, character_name, choice)
     VALUES ($1, 'caper_double_draft', $2, 'Voter One', 'yes'),
            ($1, 'caper_double_draft', $3, 'Voter Two', 'yes'),
            ($1, 'caper_double_draft', $4, 'House Bot', 'no')`,
    [prevCycle, v1.acct, v2.acct, houseBot.acct],
  );
  const effBefore = await activeReferendumEffects(pool);
  assert.equal(effBefore.caperDoubleDraft, true, 'R3-H5-009: closed cycle passed with 2/2 human YES (house agent NO ignored)');

  // Restore other living players + add 18 new human signups -> closed cycle MUST NOT flip!
  if (otherLiving.length) {
    await pool.query('UPDATE characters SET alive=true WHERE id = ANY($1::text[])', [otherLiving]);
  }
  for (let i = 0; i < 18; i++) {
    await mk(`Midweek Signup ${i}`, { level: 2 });
  }
  const effAfter = await activeReferendumEffects(pool);
  assert.equal(effAfter.caperDoubleDraft, true, 'R3-H5-009: closed-cycle outcome stays PASSED despite mid-week signup surge');
  const boardAfter = (await call('GET', '/v1/referendum')).body;
  assert.equal(boardAfter.activeEffects.caperDoubleDraft, true, 'R3-H5-009: referendumBoard agrees with snapshotted closed-cycle quorum');
  console.log('✓ R3-H5-009 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 10. R3-H5-010: fulfillCall honors Resident Favor (+5%..+15%) multiplier on freight calls
// ═════════════════════════════════════════════════════════════════════════════
{
  const runner = await mk('Favor Runner', { loc: 'docks', level: 10, cash: 50_000 });
  const c = await pool.connect();
  await c.query('BEGIN');
  const npc = await spawnResident(c, { band: bossBand, marks: {} });
  await c.query("UPDATE characters SET loc='docks', cash=50000 WHERE id=$1", [npc.id]);
  const npcAcct = (await c.query('SELECT account_id FROM characters WHERE id=$1', [npc.id])).rows[0].account_id;
  await c.query("INSERT INTO contacts (owner_account, contact_account, how) VALUES ($1,$2,'met')", [runner.acct, npcAcct]);
  await c.query(
    `INSERT INTO city_npc_favors (owner_character_id, owner_generation, npc_character_id, npc_generation, favor)
     VALUES ($1, 1, $2, 1, 3)`,
    [runner.id, npc.id],
  );
  await c.query('COMMIT');
  c.release();

  const gen = await generateContactCalls(pool, { characterId: runner.id, npcCharacterId: npc.id, kind: 'freight', goodId: 'gin', qty: 8 });
  assert.equal(gen.placed, 1);
  const callRow = (await pool.query('SELECT pay, good_id, qty FROM contact_calls WHERE character_id=$1', [runner.id])).rows[0];
  const advertisedPay = Number(callRow.pay);
  await pool.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [runner.id, callRow.good_id, Number(callRow.qty)]);

  const cashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [runner.id])).rows[0].cash);
  const ful = await call('POST', '/v1/call/fulfill', { token: runner.token, body: {} });
  assert.equal(ful.code, 200, JSON.stringify(ful.body));
  const cashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [runner.id])).rows[0].cash);
  assert.equal(cashAfter - cashBefore, advertisedPay, 'R3-H5-010: fulfillCall pays full advertised +15% Resident Favor bonus');
  console.log('✓ R3-H5-010 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 11. R3-H5-011: dedicateLandmark serializes first-time district dedications (no 23505 HTTP 500)
// ═════════════════════════════════════════════════════════════════════════════
{
  const d1 = await mk('Plaque One', { level: 12, omr: 500 });
  const d2 = await mk('Plaque Two', { level: 12, omr: 500 });
  await pool.query("DELETE FROM landmarks WHERE district_id='canal'");
  const [r1, r2] = await Promise.all([
    call('POST', '/v1/landmarks/canal', { token: d1.token, body: { amount: LANDMARKS.MIN_DEDICATE } }),
    call('POST', '/v1/landmarks/canal', { token: d2.token, body: { amount: LANDMARKS.MIN_DEDICATE } }),
  ]);
  const codes = [r1.code, r2.code].sort((a, b) => a - b);
  assert.deepEqual(codes, [200, 400], `R3-H5-011: concurrent first dedication returns 200+400, never 500 (got ${JSON.stringify([r1, r2])})`);
  const loser = r1.code === 400 ? r1 : r2;
  assert.equal(loser.body.error, 'outbid');
  console.log('✓ R3-H5-011 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 12. R3-H5-012: Megaproject completing across phase milestone awards phasePrestigeAwarded
// ═════════════════════════════════════════════════════════════════════════════
{
  const builder = await mk('Monument Finisher', { level: 30, cash: 2_500_000 });
  await pool.query('DELETE FROM megaproject_contributions');
  await pool.query('DELETE FROM megaprojects');
  const firstMon = MEGAPROJECT.MONUMENTS[0];
  const target = Number(firstMon.target);
  const startProgress = Math.floor(target * 0.70); // below 75% milestone
  await pool.query(
    "INSERT INTO megaprojects (id, monument, seq, target, progress, status) VALUES ($1,$2,0,$3,$4,'building')",
    [`${firstMon.id}:0`, firstMon.id, target, startProgress],
  );
  const prestigeBefore = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [builder.acct])).rows[0].prestige || 0);
  const fin = await call('POST', '/v1/megaproject/cash', {
    token: builder.token,
    body: { amount: target - startProgress },
  });
  assert.equal(fin.code, 200, JSON.stringify(fin.body));
  assert.equal(fin.body.completed, true);
  assert.ok(Array.isArray(fin.body.phasesCrossed) && fin.body.phasesCrossed.length >= 1, 'R3-H5-012: 75% phase milestone recorded on completion');
  assert.ok(Number(fin.body.phasePrestigeAwarded || 0) > 0, 'R3-H5-012: phasePrestigeAwarded > 0 on completion');
  const prestigeAfter = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [builder.acct])).rows[0].prestige || 0);
  assert.equal(prestigeAfter - prestigeBefore, Number(fin.body.phasePrestigeAwarded), 'R3-H5-012: prestige credited to account_persistent');
  console.log('✓ R3-H5-012 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 13. R3-H5-013: Opportunities reserve minNext, publicView masking, convoy_escort district, L30 arb filter
// ═════════════════════════════════════════════════════════════════════════════
{
  const seller = await mk('Opp Seller', { level: 20, cash: 100_000 });
  const lowbie = await mk('Opp Lowbie', { level: 1, cash: 50_000 });
  const csId = `cs-${crypto.randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO auction_consignments (id, seller_account, trophy_lot_id, archetype, name, serial, reserve, current_bid, status, closes_at)
     VALUES ($1, $2, 'lot1', 'relic', 'Test Relic', '#001', 500, 0, 'live', now() + interval '4 hours')`,
    [csId, seller.acct],
  );
  const wgOrdId = `wgo-${crypto.randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO wg_material_orders (id, buyer_account_id, buyer_character_id, buyer_name, template_id, qty, filled_qty, unit_price, escrow_remaining, status)
     VALUES ($1, $2, $3, 'Secret Buyer Name', 'mat:wire', 5, 0, 2000, 10000, 'open')`,
    [wgOrdId, seller.acct, seller.id],
  );
  const mktOrdId = `mko-${crypto.randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO market_listings (id, seller_character, kind, good_id, qty, district, price, status, expires_at)
     VALUES ($1, $2, 'order', 'gin', 5, 'docks', 500, 'live', now() + interval '4 hours')`,
    [mktOrdId, seller.id],
  );
  const cvId = `cv-${crypto.randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO convoys (id, owner_character, origin, destination, status, arrives_at)
     VALUES ($1, $2, 'docks', 'neon', 'transit', now() + interval '2 hours')`,
    [cvId, seller.id],
  );
  await pool.query(
    `INSERT INTO convoy_contracts (convoy_id, shipper_id, escort_reward)
     VALUES ($1, $2, 12000)`,
    [cvId, seller.id],
  );

  const pubOpp = (await call('GET', '/v1/opportunities')).body;
  const csItem = pubOpp.opportunities.find((o) => o.consignment && o.name === 'Test Relic');
  assert.ok(csItem, 'consignment listed');
  assert.equal(csItem.minNext, 500, 'R3-H5-013: zero-bid consignment minNext respects seller reserve');

  const wgItem = pubOpp.opportunities.find((o) => o.type === 'wg_material_order');
  assert.ok(wgItem, 'wg_material_order listed');
  assert.equal(wgItem.buyerName, null, 'R3-H5-013: publicView masks buyerName on wg_material_order');
  assert.equal(wgItem.note.includes('Secret Buyer Name'), false, 'R3-H5-013: publicView note omits buyerName');

  const mktOrder = pubOpp.opportunities.find((o) => o.type === 'order');
  assert.ok(mktOrder, 'market order listed');
  assert.equal(mktOrder.listingId, null, 'R3-H5-013: publicView masks listingId on order');
  assert.equal(mktOrder.endpoint, 'POST /v1/market/:id/fill', 'R3-H5-013: publicView masks order endpoint');

  const escortP2p = pubOpp.p2pDemand.find((d) => d.kind === 'convoy_escort');
  assert.ok(escortP2p, 'convoy_escort in p2pDemand');
  assert.equal(escortP2p.district, 'docks', 'R3-H5-013: p2pDemand reads o.from for convoy_escort district');

  // Remove discrete rewards temporarily to verify low-level topArb never recommends L30 bearer
  await pool.query('DELETE FROM convoy_contracts WHERE convoy_id=$1', [cvId]);
  await pool.query('DELETE FROM convoys WHERE id=$1', [cvId]);
  await pool.query('DELETE FROM wg_material_orders WHERE id=$1', [wgOrdId]);
  await pool.query("UPDATE market_listings SET status='cancelled' WHERE status='live'");
  await pool.query('DELETE FROM bounties');
  await pool.query('DELETE FROM auction_consignments WHERE id=$1', [csId]);

  const lowOpp = (await call('GET', '/v1/opportunities', { token: lowbie.token })).body;
  if (lowOpp.best?.kind === 'arbitrage') {
    assert.equal(lowOpp.best.endpoint.includes('bearer'), false, 'R3-H5-013: L1 player never recommended L30 bearer');
  }
  console.log('✓ R3-H5-013 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 14. R3-H5-014: /v1/day gates alert actionPaths on street status & keeps checkin actionPath after streak
// ═════════════════════════════════════════════════════════════════════════════
{
  const planner = await mk('Day Triage', { loc: 'docks', level: 10, cash: 50_000 });
  const hunter = await mk('Day Hunter', { loc: 'docks', level: 10 });
  await pool.query('INSERT INTO searches (hunter, target) VALUES ($1,$2)', [hunter.id, planner.id]);
  await pool.query(
    "INSERT INTO batches (id, character_id, drug_id, qty, done_at) VALUES ($1, $2, 'gin', 5, now() - interval '1 minute')",
    [`batch-${planner.id}`, planner.id],
  );
  // Claim streak directly (without /v1/daily/checkin)
  assert.equal((await call('POST', '/v1/streak/claim', { token: planner.token, body: {} })).code, 200);

  // Free: streak item stays state='done' AND exposes /v1/daily/checkin actionPath
  const freeDay = (await call('GET', '/v1/day', { token: planner.token })).body;
  const freeStreak = freeDay.items.find((i) => i.id === 'streak');
  assert.equal(freeStreak.state, 'done', 'R3-H5-014: streak item preserves state=done (test/day.js contract)');
  assert.equal(freeStreak.unifiedAvailable, true);
  assert.equal(freeStreak.actionPath, '/v1/daily/checkin', 'R3-H5-014: streak exposes /v1/daily/checkin when unifiedAvailable');

  // Safehoused: manhunt CTA suppressed & kitchen/will alerts emit NO actionPath
  await pool.query("UPDATE characters SET safe_until = now() + interval '1 hour' WHERE id=$1", [planner.id]);
  const safeDay = (await call('GET', '/v1/day', { token: planner.token })).body;
  assert.equal(safeDay.alerts.some((a) => a.id === 'manhunt'), false, 'R3-H5-014: manhunt Go-to-Ground suppressed when already safehoused');
  const kitAlert = safeDay.alerts.find((a) => a.id === 'kitchen_ready');
  assert.ok(kitAlert);
  assert.equal(kitAlert.actionPath, undefined, 'R3-H5-014: kitchen_ready omits actionPath while safehoused');
  const willAlert = safeDay.alerts.find((a) => a.id === 'will_unsealed');
  assert.ok(willAlert);
  assert.equal(willAlert.actionPath, undefined, 'R3-H5-014: will_unsealed omits actionPath while safehoused');

  // Jailed: debt alert omits actionPath
  await pool.query("UPDATE characters SET safe_until=NULL, jail_until = now() + interval '1 hour' WHERE id=$1", [planner.id]);
  await pool.query(
    "INSERT INTO loans (id, lender_character, borrower_character, principal, rate, hours, status, due_at) VALUES ($1,'HOUSE',$2,1000,0.1,12,'active',now() + interval '2 hours')",
    [`debt-${planner.id}`, planner.id],
  );
  const jailDay = (await call('GET', '/v1/day', { token: planner.token })).body;
  const debtAlert = jailDay.alerts.find((a) => a.id === 'debt');
  assert.ok(debtAlert);
  assert.equal(debtAlert.actionPath, undefined, 'R3-H5-014: debt alert omits repay actionPath while jailed');
  await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [planner.id]);
  console.log('✓ R3-H5-014 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 15. R3-H5-015: NPC pink-slip GP exclusion, L1 goods level filter, NOT_ON_A_JOB, witpro/bleeding skip
// ═════════════════════════════════════════════════════════════════════════════
{
  // (a) GP car excluded from pink_slip flagging
  await pool.query('UPDATE cars SET pink_slip=false');
  const c = await pool.connect();
  await c.query('BEGIN');
  const gpNpc = await spawnResident(c, { band: bossBand, marks: {} });
  const gpCarId = `gpcar-${crypto.randomUUID().slice(0, 8)}`;
  const gpId = `gp-${crypto.randomUUID().slice(0, 8)}`;
  await c.query('UPDATE characters SET cash=500000, npc_seed=200000 WHERE id=$1', [gpNpc.id]);
  await c.query("INSERT INTO cars (id, character_id, model_id, trim_id, race_limit, pink_slip) VALUES ($1,$2,'vitesse','stock',5000,false)", [gpCarId, gpNpc.id]);
  await c.query("INSERT INTO grand_prix (id, status, resolves_at, pool) VALUES ($1,'open',now()+interval '1 hour',5000)", [gpId]);
  await c.query('INSERT INTO grand_prix_entries (gp_id, character_id, buyin, power) VALUES ($1,$2,5000,50)', [gpId, gpNpc.id]);
  await c.query("INSERT INTO telemetry (id, event, props) VALUES ($1, 'gp_car', '{}')", [`gp_car:${gpId}:${gpCarId}`]);
  // Ensure no other living NPC car is pink-slipped or eligible except GP car, then run residentAct on gpNpc
  await c.query('UPDATE cars SET listed=true WHERE id<>$1', [gpCarId]);
  await c.query('COMMIT');
  c.release();

  await runNpcAct(gpNpc.id);
  const gpCarPink = (await pool.query('SELECT pink_slip FROM cars WHERE id=$1', [gpCarId])).rows[0].pink_slip;
  assert.equal(Boolean(gpCarPink), false, 'R3-H5-015: open GP car is NEVER flagged pink_slip=true');

  // (b) Level 1 corner-band NPC never buys or orders L30 bearer
  const c2 = await pool.connect();
  await c2.query('BEGIN');
  const l1Npc = await spawnResident(c2, { band: cornerBand, level: 1, marks: {} });
  await c2.query(
    "UPDATE characters SET respect=0, cash=500000, npc_seed=100000, loc='docks', guard_price=1000, fade_limit=1000, duel_limit=1000 WHERE id=$1",
    [l1Npc.id],
  );
  await c2.query(
    "INSERT INTO loans (id, lender_character, principal, rate, hours, status) VALUES ($1,$2,1000,0.1,24,'open')",
    [`l1-loan-${l1Npc.id}`, l1Npc.id],
  );
  await c2.query('COMMIT');
  c2.release();
  const origRandom = Math.random;
  Math.random = () => 0.999999; // would pick last catalog good ('bearer', minLevel 30) if unfiltered!
  try {
    await runNpcAct(l1Npc.id); // posts order
    await runNpcAct(l1Npc.id); // buys freight
  } finally {
    Math.random = origRandom;
  }
  const l1Orders = (await pool.query("SELECT good_id FROM market_listings WHERE seller_character=$1 AND kind='order'", [l1Npc.id])).rows;
  for (const o of l1Orders) {
    assert.ok(goodMinLevelOf(o.good_id) <= 1, `R3-H5-015: L1 NPC order ${o.good_id} must be <= L1`);
  }
  const l1Cargo = (await pool.query('SELECT good_id FROM character_cargo WHERE character_id=$1', [l1Npc.id])).rows;
  for (const cg of l1Cargo) {
    assert.ok(goodMinLevelOf(cg.good_id) <= 1, `R3-H5-015: L1 NPC cargo ${cg.good_id} must be <= L1`);
  }

  // (c) runResidentBehaviour skips witpro and bleeding NPCs
  const c3 = await pool.connect();
  await c3.query('BEGIN');
  const wpNpc = await spawnResident(c3, { band: bossBand, marks: {} });
  const bleedNpc = await spawnResident(c3, { band: bossBand, marks: {} });
  const wpAcct = (await c3.query('SELECT account_id FROM characters WHERE id=$1', [wpNpc.id])).rows[0].account_id;
  const bleedAcct = (await c3.query('SELECT account_id FROM characters WHERE id=$1', [bleedNpc.id])).rows[0].account_id;
  await c3.query("UPDATE characters SET witpro_until = now() + interval '2 hours' WHERE id=$1", [wpNpc.id]);
  await c3.query(
    `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, expires_at)
     VALUES ($1,$2,$3,$4,'Test Killer','street','bleeding',now() + interval '1 hour')`,
    [bleedNpc.id, bleedAcct, wpNpc.id, wpAcct],
  );
  // Queue ONLY wpNpc and bleedNpc in population_state.behaviour_turn for current hour
  const curHour = Math.floor(Date.now() / 3600000);
  await c3.query(
    'UPDATE population_state SET behaviour_turn=$1 WHERE id=1',
    [JSON.stringify({ hour: curHour, pending: [wpNpc.id, bleedNpc.id] })],
  );
  await c3.query('COMMIT');
  c3.release();
  const behRes = await runResidentBehaviour(pool, { force: true });
  assert.equal(behRes.acted, 0, 'R3-H5-015: witpro and bleeding NPCs take zero turns in runResidentBehaviour');

  // (d) NOT_ON_A_JOB protects GP entrant from turnover retirement
  await pool.query('UPDATE characters SET generation=999 WHERE id=$1', [gpNpc.id]);
  await runPopulation(pool, { force: true });
  const gpNpcAlive = (await pool.query('SELECT alive FROM characters WHERE id=$1', [gpNpc.id])).rows[0].alive;
  assert.equal(Boolean(gpNpcAlive), true, 'R3-H5-015: active Grand Prix entrant protected from turnover retirement');
  console.log('✓ R3-H5-015 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 16. R3-H5-016: Larceny Skill Seal requires jailed(ch) & cleans pen_break_members on breakout
// ═════════════════════════════════════════════════════════════════════════════
{
  const thief = await mk('Master Thief', { level: 30 });
  await pool.query("INSERT INTO masteries (character_id, track_id, xp) VALUES ($1,'larceny',150000) ON CONFLICT (character_id, track_id) DO UPDATE SET xp=150000", [thief.id]);
  // Free player -> must fail with not_jailed and NOT burn daily cooldown
  const freeAct = await call('POST', '/v1/mastery/seal/larceny/activate', { token: thief.token, body: {} });
  assert.equal(freeAct.code, 400);
  assert.equal(freeAct.body.error, 'not_jailed', 'R3-H5-016: Larceny seal refuses when not jailed');

  // Now jail player + enroll in pen_break_members -> seal succeeds, clears jail_until, removes pen_break_members row
  await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour' WHERE id=$1", [thief.id]);
  await pool.query("INSERT INTO pen_break_members (break_id, character_id) VALUES ('brk-test-1', $1)", [thief.id]);
  const jailAct = await call('POST', '/v1/mastery/seal/larceny/activate', { token: thief.token, body: {} });
  assert.equal(jailAct.code, 200, JSON.stringify(jailAct.body));
  const jailAfter = (await pool.query('SELECT jail_until FROM characters WHERE id=$1', [thief.id])).rows[0].jail_until;
  assert.equal(jailAfter, null, 'R3-H5-016: Larceny seal clears jail_until');
  const pbCount = Number((await pool.query('SELECT COUNT(*) n FROM pen_break_members WHERE character_id=$1', [thief.id])).rows[0].n);
  assert.equal(pbCount, 0, 'R3-H5-016: Larceny seal deletes orphaned pen_break_members row');
  console.log('✓ R3-H5-016 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 17. R3-H5-017: Explore status gates, legacy sub-floor landmarks, MAX_PER_ACCOUNT, sleepWindow & sameCrew
// ═════════════════════════════════════════════════════════════════════════════
{
  const exp = await mk('Explore Tester', { level: 30, cash: 500_000, omr: 15 });
  // Seed legacy sub-floor landmarks (10 OMR) across all districts
  await pool.query('DELETE FROM landmarks');
  for (const d of Object.keys(LANDMARKS.PLACES)) {
    await pool.query("INSERT INTO landmarks (district_id, holder_account, holder_name, amount) VALUES ($1,'other-acct','Old Guard',10)", [d]);
  }
  const chExp = (await pool.query('SELECT * FROM characters WHERE id=$1', [exp.id])).rows[0];
  const acctExp = (await pool.query('SELECT * FROM account_persistent WHERE account_id=$1', [exp.acct])).rows[0];
  const engSystems = (await import('../src/engagement.ts')).SYSTEMS;
  const markVisitedExcept = async (keepSystem) => {
    await pool.query('DELETE FROM telemetry WHERE account_id=$1', [exp.acct]);
    for (const [sys, evs] of Object.entries(engSystems)) {
      if (sys === keepSystem) continue;
      if (evs[0]) {
        await pool.query(
          "INSERT INTO telemetry (id, account_id, event, props) VALUES ($1,$2,$3,'{}')",
          [`exp-vis-${crypto.randomUUID()}`, exp.acct, evs[0]],
        );
      }
    }
  };

  // With 15 OMR vs legacy 10 OMR plaques (MIN_DEDICATE=100), landmark is NOT eligible
  await markVisitedExcept('landmarks');
  const expLegacy = (await call('GET', '/v1/explore', { token: exp.token })).body;
  assert.equal(expLegacy.next, null, 'R3-H5-017: legacy sub-floor plaque does not bypass MIN_DEDICATE');

  // With MAX_PER_ACCOUNT held at 500 OMR and 150 OMR in pocket (other districts open), landmark is NOT eligible
  await pool.query('DELETE FROM landmarks');
  const distKeys = Object.keys(LANDMARKS.PLACES);
  await pool.query('INSERT INTO landmarks (district_id, holder_account, holder_name, amount) VALUES ($1,$3,$4,500),($2,$3,$4,500)', [distKeys[0], distKeys[1], exp.acct, exp.name]);
  await pool.query('UPDATE account_persistent SET omr=150 WHERE account_id=$1', [exp.acct]);
  const capBoard = (await call('GET', '/v1/explore', { token: exp.token })).body;
  assert.equal(capBoard.next, null, 'R3-H5-017: MAX_PER_ACCOUNT prevents recommending new districts when capped');

  // Jailed actor with open favor, OMR, cash -> street-life, wire, landmarks, megaproject, made-man, vanity all blocked
  const jailedCh = { ...chExp, jail_until: new Date(Date.now() + 3600_000) };
  const richAcct = { ...acctExp, omr: 5000 };
  const checkBlocked = async (sysName, liveOverrides = {}) => {
    const allEvents = Object.values(engSystems).flat();
    const targetEvents = new Set(engSystems[sysName]);
    const visitedEvents = allEvents.filter((e) => !targetEvents.has(e)).map((event) => ({ event }));
    const res = await systemCoverage(
      { query: async () => ({ rows: visitedEvents }) },
      jailedCh,
      richAcct,
      { cars: [{ id: 'c1', listed: false, pledged: false, minted_onchain: false }] },
      { live: liveOverrides },
    );
    assert.equal(res.next, null, `R3-H5-017: jailed actor must not get ${sysName} recommended`);
  };
  await checkBlocked('street life', { favorBoard: { open: [], mine: [{ id: 'f1' }] }, favorCanCancel: false });
  // Also verify live GET /v1/explore with a real open favor + jailed actor does not emit street-life
  await markVisitedExcept('street life');
  await pool.query(
    "INSERT INTO favors (id, poster_character, good_id, qty, district, pay, status, expires_at) VALUES ($1,$2,'gin',1,'docks',500,'open',now()+interval '4 hours')",
    [`fav-jail-${exp.id}`, exp.id],
  );
  await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour' WHERE id=$1", [exp.id]);
  const liveJailedExplore = (await call('GET', '/v1/explore', { token: exp.token })).body;
  assert.equal(liveJailedExplore.next, null, 'R3-H5-017: live GET /v1/explore blocks jailed favor:cancel');
  await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [exp.id]);
  await pool.query('DELETE FROM favors WHERE id=$1', [`fav-jail-${exp.id}`]);
  await checkBlocked('the wire', { wireBoard: { costs: { sub: WIRE.SUB_OMR }, subTiers: WIRE.SUB_TIERS, watches: [{ target: 'x' }] } });
  await checkBlocked('landmarks', { landmarkMinDedicate: LANDMARKS.MIN_DEDICATE });
  await checkBlocked('the megaproject', { megaBoard: { current: { remaining: 10000 } } });
  await checkBlocked('the made man');
  await checkBlocked('vanity');

  // Sleep window & sameCrew excluded from wet-work and dueling-ladder
  const sleeper = { id: 't1', characterId: 't1', accountId: 'a-sleep', respect: respectFor(25), cash: 50000, duel_limit: 5000, sleep_until: new Date(Date.now() + 3600_000) };
  const crewMate = { id: 't2', characterId: 't2', accountId: 'a-crew', respect: respectFor(25), cash: 50000, duel_limit: 5000, crewId: 'crew-1' };
  const eng = (await import('../src/engagement.ts')).SYSTEMS;
  const eventsExcept = (name) => Object.entries(eng).filter(([k]) => k !== name).flatMap(([, evs]) => evs).map((event) => ({ event }));
  const covJump = await systemCoverage(
    { query: async () => ({ rows: eventsExcept('wet work') }) },
    { ...chExp, health: 100, energy: 100, ammo: 100 },
    richAcct,
    { crewId: 'crew-1' },
    { live: { socialTargets: [sleeper, crewMate] } },
  );
  assert.equal(covJump.next, null, 'R3-H5-017: sleeping & sameCrew targets excluded from wet-work');
  const covDuel = await systemCoverage(
    { query: async () => ({ rows: eventsExcept('the dueling ladder') }) },
    { ...chExp, cash: 50000 },
    richAcct,
    { crewId: 'crew-1' },
    { live: { socialTargets: [sleeper, crewMate] } },
  );
  assert.equal(covDuel.next, null, 'R3-H5-017: sleeping & sameCrew targets excluded from dueling-ladder');
  console.log('✓ R3-H5-017 verified');
}

// ═════════════════════════════════════════════════════════════════════════════
// 18. R3-H5-018: Banned accounts excluded from honor, collection, builder, and vouch leaderboards/boards
// ═════════════════════════════════════════════════════════════════════════════
{
  const cheater = await mk('Banned Cheater', { level: 30, cash: 100_000 });
  const friend = await mk('Vouched Friend', { level: 10, cash: 10_000 });
  await pool.query(
    "UPDATE account_persistent SET honor_peak=999, honor_low=-999, monument_built=99999999, dynasty_name='CheaterHouse' WHERE account_id=$1",
    [cheater.acct],
  );
  await pool.query("INSERT INTO collection_log (account_id, category, item_id) VALUES ($1,'cars','vitesse') ON CONFLICT DO NOTHING", [cheater.acct]);
  assert.equal((await call('POST', `/v1/vouch/${friend.id}`, { token: cheater.token, body: {} })).code, 200);

  // Ban the cheater (accounts.status = 'banned', characters.alive = false)
  const ban = await call('POST', '/v1/mod/ban', { mod: true, body: { accountId: cheater.acct, reason: 'exploit' } });
  assert.equal(ban.code, 200, JSON.stringify(ban.body));

  const honorLb = (await call('GET', '/v1/leaderboard/honor', { token: friend.token })).body;
  assert.ok(Array.isArray(honorLb.menOfHonor));
  assert.equal(honorLb.menOfHonor.some((r) => r.name.includes('Cheater')), false, 'R3-H5-018: banned excluded from menOfHonor');
  assert.equal(honorLb.mostFeared.some((r) => r.name.includes('Cheater')), false, 'R3-H5-018: banned excluded from mostFeared');

  const collLb = (await call('GET', '/v1/leaderboard/collection', { token: friend.token })).body;
  assert.ok(Array.isArray(collLb.collectors));
  assert.equal(collLb.collectors.some((r) => r.name.includes('Cheater')), false, 'R3-H5-018: banned excluded from collectionLeaderboard');

  const buildLb = (await call('GET', '/v1/leaderboard/builders', { token: friend.token })).body;
  assert.ok(Array.isArray(buildLb.builders));
  assert.equal(buildLb.builders.some((r) => r.name.includes('Cheater')), false, 'R3-H5-018: banned excluded from builderLeaderboard');

  const vBoard = (await call('GET', '/v1/vouches', { token: friend.token })).body;
  assert.equal(vBoard.vouchedBy, 0, 'R3-H5-018: vouchedBy excludes banned voucher');
  assert.equal(vBoard.vouchers.length, 0, 'R3-H5-018: vouchers excludes banned voucher');

  const vLbRes = (await call('GET', '/v1/leaderboard/vouches', { token: friend.token })).body;
  const vLbRows = Array.isArray(vLbRes) ? vLbRes : (vLbRes.board || vLbRes.vouches || []);
  assert.equal(vLbRows.some((r) => r.id === friend.id), false, 'R3-H5-018: vouchLeaderboard excludes vouches from banned account');

  // Verify synthetic voucher with no `accounts` row (test/people.js compatibility) still counts via LEFT JOIN
  await pool.query("INSERT INTO vouches (voucher_account, target_account, from_name) VALUES ('synthetic-voucher-f6', $1, 'Synthetic Friend')", [friend.acct]);
  const vcMap = await vouchCounts(pool, [friend.id]);
  assert.equal(vcMap.get(friend.id), 1, 'R3-H5-018: LEFT JOIN preserves synthetic voucher rows without accounts entry');
  console.log('✓ R3-H5-018 verified');
}

console.log('✅ audit-r3-f6: ALL 18 findings (R3-H5-001..018) passed');
await app.close();
process.exit(0);
