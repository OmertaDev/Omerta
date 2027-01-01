// Audit Fix G3 regression suite:
// Verifies all 23 G3 bugs (D2-012, D3-001..D3-011, D3-013, D3-015..D3-018, D3-020..D3-024, D5-002)
// plus Wave 1 cross-group hooks (D4-001, D4-004, D4-008, D6-010, D6-018, D6-026) and §10.4 zero-drift invariants.
process.env.MOD_KEY = 'test-mod-key';
process.env.RATE_LIMIT = 'off';
process.env.POPULATION_OFF = 'on';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { grantMaterial, mintItem } from '../src/items.ts';
import { DEED_UPGRADES, PACING, dayOf } from '../src/rules.ts';
import { collectVictimDeathExternalCharIds, retireElder, acceptPeace } from '../src/social/estate.ts';
import { districtStandingOf } from '../src/worldgraph.ts';
import { withCharacter } from '../src/game.ts';

const app = await buildServer();
const pool = app.pool;

let seq = 0;
const lvlRespect = (lvl) => PACING.LEVEL_DIVISOR * (lvl - 1) * (lvl - 1) + 10;

async function req(method, url, token, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    if (!headers['idempotency-key']) headers['idempotency-key'] = crypto.randomUUID();
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({
    method,
    url,
    headers,
    ...(body !== undefined ? { payload: body } : {}),
  });
  let json = null;
  try { json = res.json(); } catch { json = null; }
  return { status: res.statusCode, json, body: res.body };
}

async function seedCash(charId, delta) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, delta]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason)
     VALUES ($1, $2, 'cash', $3, 'mission:test_seed')`,
    [crypto.randomUUID(), charId, delta],
  );
}

async function seedOmr(accountId, delta) {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, delta]);
  await pool.query(
    `INSERT INTO transactions (id, account_id, currency, amount, reason)
     VALUES ($1, $2, 'omr', $3, 'mission:test_seed')`,
    [crypto.randomUUID(), accountId, delta],
  );
}

async function mkPlayer(base, { cash = 50000, respect = 0, loc = 'docks', omr = 0 } = {}) {
  const name = `${base}${(seq++).toString(36)}`;
  const g = await req('POST', '/v1/auth/guest');
  assert.equal(g.status, 200, JSON.stringify(g.json));
  const token = g.json.token;
  const c = await req('POST', '/v1/character', token, { name });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  const ch = (await req('GET', '/v1/me', token)).json.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [ch.id])).rows[0].account_id;
  if (cash > Number(ch.cash)) await seedCash(ch.id, cash - Number(ch.cash));
  if (omr > 0) await seedOmr(accountId, omr);
  if (respect > 0 || loc !== ch.loc) {
    await pool.query('UPDATE characters SET respect=$2, loc=$3 WHERE id=$1', [ch.id, respect, loc]);
  }
  const me = (await req('GET', '/v1/me', token)).json.character;
  return { token, ch: me, id: me.id, accountId, name };
}

async function mkCarLedgered(charId, model = 'pigeon', trim = 'stock') {
  const id = crypto.randomUUID();
  await pool.query(
    'INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,$3,$4,0)',
    [id, charId, model, trim],
  );
  await pool.query(
    `INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1, $2, 'gta', 0, 'success')`,
    [crypto.randomUUID(), charId],
  );
  return id;
}

try {
  // ── 1. D2-012: syndicate_tribute.pending_cash forfeited on permadeath ────────────────────────
  {
    const rec = await mkPlayer('SynRec');
    await pool.query(
      'INSERT INTO syndicate_tribute (recruiter_account, pending_cash, lifetime_cash) VALUES ($1, 88888, 88888)',
      [rec.accountId],
    );
    const kill = await req('POST', '/v1/mod/kill', null, { characterId: rec.id, reason: 'd2-012' }, { 'x-mod-key': 'test-mod-key' });
    assert.equal(kill.status, 200, JSON.stringify(kill.json));
    const claim = await req('POST', '/v1/syndicate/claim', rec.token, {});
    assert.equal(claim.status, 400, JSON.stringify(claim.json));
    assert.equal(claim.json.error, 'nothing', 'D2-012: heir cannot claim dead character pending_cash');
    const row = (await pool.query('SELECT pending_cash FROM syndicate_tribute WHERE recruiter_account=$1', [rec.accountId])).rows[0];
    assert.equal(Number(row.pending_cash), 0);
  }

  // ── 2. D3-001, D3-005, D3-006, D3-007, D3-010 (ops): Quiet Pier Run hardening ────────────────
  {
    const solo = await mkPlayer('SoloOp', { loc: 'docks' });
    const soloOpen = await req('POST', '/v1/worldgraph/operations/quiet-pier-run/open', solo.token, { roleId: 'lookout' });
    assert.equal(soloOpen.status, 400);
    assert.equal(soloOpen.json.error, 'no_crew', 'D3-001/D3-006: solo account cannot open 3-person crew op');

    const p1 = await mkPlayer('OpOne', { loc: 'cathedral' });
    const p2 = await mkPlayer('OpTwo', { loc: 'docks' });
    const p3 = await mkPlayer('OpThree', { loc: 'docks' });
    const p4 = await mkPlayer('OpFour', { loc: 'docks', respect: lvlRespect(25) - 50 }); // crosses L25 on +150
    // Seed deed for p4 to verify D3-010 on operation completion
    await pool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district, corner_at) VALUES ($1, 'OpFour Row', 'opfour row', 'docks', now() - interval '3 hours')",
      [p4.accountId],
    );

    const crewId = crypto.randomUUID();
    await pool.query('INSERT INTO crews (id, name, leader_account) VALUES ($1, $2, $3)', [crewId, 'G3Crew', p1.accountId]);
    for (const p of [p1, p2, p3, p4]) {
      await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1, $2, $3)', [crewId, p.accountId, p.name]);
    }

    // Wrong district rejected on open
    const wrongLoc = await req('POST', '/v1/worldgraph/operations/quiet-pier-run/open', p1.token, { roleId: 'lookout' });
    assert.equal(wrongLoc.status, 400);
    assert.equal(wrongLoc.json.error, 'location', 'D3-001/D3-006: must be in docks to open quiet-pier-run');

    // D3-006: Family scope selector when player is in BOTH a crew and a family
    const famId = crypto.randomUUID();
    const famOnly = await mkPlayer('FamOnly', { loc: 'docks' });
    await pool.query('INSERT INTO gangs (id, name, tag) VALUES ($1, $2, $3)', [famId, 'G3Fam', 'G3F']);
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,'boss'),($1,$3,'soldier')", [famId, p1.id, famOnly.id]);
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [p1.id]);

    const famOpen = await req('POST', '/v1/worldgraph/operations/quiet-pier-run/open', p1.token, { roleId: 'lookout', scope: 'family' });
    assert.equal(famOpen.status, 200, JSON.stringify(famOpen.json));
    const famSee = await req('GET', `/v1/worldgraph/operations/${famOpen.json.operationId}`, famOnly.token);
    assert.equal(famSee.status, 200, 'D3-006: familymate sees family-scoped op even when opener is in a separate crew');
    assert.equal((await req('POST', `/v1/worldgraph/operations/${famOpen.json.operationId}/cancel`, p1.token, {})).status, 200);

    // Crew op + D3-005 kicked member + D3-001 <3 accounts + D3-007 heir reward + D3-010 deed eligibility + daily cap
    const opOpen = await req('POST', '/v1/worldgraph/operations/quiet-pier-run/open', p1.token, { roleId: 'lookout', scope: 'crew' });
    assert.equal(opOpen.status, 200, JSON.stringify(opOpen.json));
    const opId = opOpen.json.operationId;
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId}/roles/dockhand/claim`, p2.token, {})).status, 200);

    // Complete all 4 steps with only 2 accounts -> /complete must fail with insufficient_crew!
    const energyBefore = Number((await pool.query('SELECT energy FROM characters WHERE id=$1', [p1.id])).rows[0].energy);
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId}/steps/plan/contribute`, p1.token, {})).status, 200);
    const energyAfter = Number((await pool.query('SELECT energy FROM characters WHERE id=$1', [p1.id])).rows[0].energy);
    assert.equal(energyAfter, energyBefore - 5, 'D3-001: contributing step consumes 5 energy');
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId}/steps/watch/contribute`, p1.token, {})).status, 200);
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId}/steps/execute/contribute`, p2.token, {})).status, 200);
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId}/steps/escape/contribute`, p2.token, {})).status, 200);
    const tooFew = await req('POST', `/v1/worldgraph/operations/${opId}/complete`, p1.token, {});
    assert.equal(tooFew.status, 400);
    assert.equal(tooFew.json.error, 'insufficient_crew', 'D3-001/D3-006: cannot complete with fewer than 3 distinct accounts');

    // D3-005: p2 leaves crew -> blocked from /role, /contribute, /complete; p3 can reclaim vacated dockhand!
    await pool.query('DELETE FROM crew_members WHERE crew_id=$1 AND account_id=$2', [crewId, p2.accountId]);
    assert.equal((await req('GET', `/v1/worldgraph/operations/${opId}/role`, p2.token)).status, 404, 'D3-005: departed member loses /role');
    const kickedComp = await req('POST', `/v1/worldgraph/operations/${opId}/complete`, p2.token, {});
    assert.equal(kickedComp.status, 400);
    assert.equal(kickedComp.json.error, 'operation_unavailable', 'D3-005: departed member blocked from /complete');

    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId}/roles/dockhand/claim`, p3.token, {})).status, 200, 'D3-005: active crewmate reclaims vacated role');
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId}/roles/wheelman/claim`, p4.token, {})).status, 200);

    // D3-007: p1 dies mid-operation -> heir completes op and receives +150 respect!
    const killP1 = await req('POST', '/v1/mod/kill', null, { characterId: p1.id, reason: 'd3-007' }, { 'x-mod-key': 'test-mod-key' });
    assert.equal(killP1.status, 200);
    const heirId = killP1.json.heirId;
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [heirId]);
    const heirRepBefore = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [heirId])).rows[0].respect);
    const doneOp = await req('POST', `/v1/worldgraph/operations/${opId}/complete`, p1.token, {});
    assert.equal(doneOp.status, 200, JSON.stringify(doneOp.json));
    const heirRepAfter = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [heirId])).rows[0].respect);
    assert.ok(heirRepAfter >= heirRepBefore + 150, `D3-007: heir received +150 respect (${heirRepBefore} -> ${heirRepAfter})`);
    assert.ok(doneOp.json.rewards.some((r) => r.characterId === heirId && r.respect === 150), 'D3-007: reward receipt cites living heir');

    // D3-010: p4 crossed L25 via SQL respect update -> street_deed_benefit_eligibility row exists immediately!
    const p4Elig = (await pool.query('SELECT eligible_at FROM street_deed_benefit_eligibility WHERE character_id=$1', [p4.id])).rows[0];
    assert.ok(p4Elig, 'D3-010: completeWorldGraphOperation recorded deed benefit eligibility on L25 crossing');

    // D3-001: 2nd run can still /open (preserving depth-wave-3-worker-a cancel check), but /complete is blocked by daily_cap!
    const opOpen2 = await req('POST', '/v1/worldgraph/operations/quiet-pier-run/open', p1.token, { roleId: 'lookout', scope: 'crew' });
    assert.equal(opOpen2.status, 200, 'D3-001: second /open stays allowed for cancel test');
    const opId2 = opOpen2.json.operationId;
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId2}/roles/dockhand/claim`, p3.token, {})).status, 200);
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId2}/roles/wheelman/claim`, p4.token, {})).status, 200);
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId2}/steps/plan/contribute`, p1.token, {})).status, 200);
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId2}/steps/watch/contribute`, p1.token, {})).status, 200);
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId2}/steps/execute/contribute`, p3.token, {})).status, 200);
    assert.equal((await req('POST', `/v1/worldgraph/operations/${opId2}/steps/escape/contribute`, p4.token, {})).status, 200);
    const repeatComplete = await req('POST', `/v1/worldgraph/operations/${opId2}/complete`, p1.token, {});
    assert.equal(repeatComplete.status, 400);
    assert.equal(repeatComplete.json.error, 'daily_cap', 'D3-001: same-day repeat completion blocked by daily_cap');

    // D3-005: departed opener cannot cancel active crew op
    await pool.query('DELETE FROM crew_members WHERE crew_id=$1 AND account_id=$2', [crewId, p1.accountId]);
    const departedCancel = await req('POST', `/v1/worldgraph/operations/${opId2}/cancel`, p1.token, {});
    assert.equal(departedCancel.status, 400);
    assert.equal(departedCancel.json.error, 'operation_unavailable', 'D3-005: departed opener cannot cancel crew op');
  }

  // ── 3. D3-002, D3-010 (home), D3-020 (jailed host), D3-023 (locality/wall_safe/guest leak) ──
  {
    const host = await mkPlayer('HomeHost', { loc: 'docks', respect: lvlRespect(25) - 30 });
    const g1 = await mkPlayer('HomeG1', { loc: 'docks' });
    const g2 = await mkPlayer('HomeG2', { loc: 'docks' });
    const g3 = await mkPlayer('HomeG3', { loc: 'docks' });
    await pool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district, corner_at) VALUES ($1, 'G3 Loft', 'g3 loft', 'docks', now() - interval '4 hours')",
      [host.accountId],
    );
    assert.equal((await req('POST', '/v1/city/home/activate', host.token, {
      furnishings: ['cipher_desk', 'workbench', 'wall_safe', 'liquor_cabinet', 'trophy_case'],
    })).status, 200);

    // D3-023: store & layout reject cross-district owner, wall_safe removal rejects over-capacity
    const items = [];
    for (let i = 0; i < 4; i++) {
      items.push(await mintItem(pool, { scope: 'account', id: host.accountId }, 'item:precision_lock_tool'));
    }
    await pool.query("UPDATE characters SET loc='cathedral' WHERE id=$1", [host.id]);
    const remoteStore = await req('POST', '/v1/city/home/store', host.token, { itemId: items[0].id });
    assert.equal(remoteStore.status, 400);
    assert.equal(remoteStore.json.error, 'location', 'D3-023: storeHomeItem requires deed district');
    const remoteLayout = await req('POST', '/v1/city/home/layout', host.token, { furnishings: ['cipher_desk', 'trophy_case'] });
    assert.equal(remoteLayout.status, 400);
    assert.equal(remoteLayout.json.error, 'location', 'D3-023: updateHomeLayout requires deed district');

    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [host.id]);
    for (const it of items) {
      assert.equal((await req('POST', '/v1/city/home/store', host.token, { itemId: it.id })).status, 200);
    }
    const overCapLayout = await req('POST', '/v1/city/home/layout', host.token, {
      furnishings: ['cipher_desk', 'workbench', 'liquor_cabinet', 'trophy_case'],
    });
    assert.equal(overCapLayout.status, 400);
    assert.equal(overCapLayout.json.error, 'storage_over_capacity', 'D3-023: cannot remove wall_safe when storedCount > new capacity');

    // Invite g1, g2, g3
    for (const g of [g1, g2, g3]) {
      const inv = await req('POST', '/v1/city/home/invitations', host.token, { guestCharacterId: g.id });
      assert.equal(inv.status, 200);
      assert.equal((await req('POST', `/v1/city/home/invitations/${inv.json.id}/respond`, g.token, { accept: true })).status, 200);
    }

    // D3-023: invited guest in wrong district cannot view remote home interior
    await pool.query("UPDATE characters SET loc='cathedral' WHERE id=$1", [g1.id]);
    const remoteGuestView = await req('GET', '/v1/city/home/interior?homeKey=g3%20loft', g1.token);
    assert.equal(remoteGuestView.status, 400);
    assert.equal(remoteGuestView.json.error, 'location', 'D3-023: guest cannot inspect room layout cross-district');
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [g1.id]);
    assert.equal((await req('GET', '/v1/city/home/interior?homeKey=g3%20loft', g1.token)).status, 200);

    // D3-002 + D3-010: first solve rewards host & guest and records host L25 deed eligibility
    await pool.query('UPDATE characters SET energy=10, nerve=1 WHERE id IN ($1,$2)', [host.id, g1.id]);
    const h1 = await req('POST', '/v1/city/home/host', host.token, { puzzleId: 'evening-notebook' });
    assert.equal(h1.status, 200);
    const s1 = await req('POST', `/v1/city/home/activities/${h1.json.activityId}/solve`, g1.token, { answer: 'cipher_desk' });
    assert.equal(s1.status, 200, JSON.stringify(s1.json));
    assert.equal(s1.json.respectGained, 25);
    assert.equal(s1.json.hostReward?.respectGained, 65);
    const hostElig = (await pool.query('SELECT eligible_at FROM street_deed_benefit_eligibility WHERE character_id=$1', [host.id])).rows[0];
    assert.ok(hostElig, 'D3-010: solveHomeActivity recorded deed benefit eligibility on host L25 crossing');

    // D3-002: re-host & re-solve with same guest -> ZERO rewards to both guest & host!
    const hostRepMid = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [host.id])).rows[0].respect);
    const g1RepMid = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [g1.id])).rows[0].respect);
    const h2 = await req('POST', '/v1/city/home/host', host.token, { puzzleId: 'evening-notebook' });
    assert.equal(h2.status, 200);
    const s2 = await req('POST', `/v1/city/home/activities/${h2.json.activityId}/solve`, g1.token, { answer: 'cipher_desk' });
    assert.equal(s2.status, 200);
    assert.equal(s2.json.respectGained, undefined, 'D3-002: repeat solve grants 0 guest trophy_case respect');
    assert.equal(s2.json.hostReward, undefined, 'D3-002: re-host with same guest grants 0 host reward');
    assert.equal(Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [host.id])).rows[0].respect), hostRepMid);
    assert.equal(Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [g1.id])).rows[0].respect), g1RepMid);

    // D3-020: jailed host receives NO rewards even from fresh guest g2!
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [host.id]);
    const sJailed = await req('POST', `/v1/city/home/activities/${h2.json.activityId}/solve`, g2.token, { answer: 'cipher_desk' });
    assert.equal(sJailed.status, 200);
    assert.equal(sJailed.json.hostReward, undefined, 'D3-020: jailed host receives no home puzzle rewards');
    await pool.query('UPDATE characters SET jail_until = NULL WHERE id=$1', [host.id]);

    // D3-002: 2nd fresh guest (g3) gets host slot 2/2, then a 4th fresh guest gets 0 host reward (daily cap 2)
    const g4 = await mkPlayer('HomeG4', { loc: 'docks' });
    const inv4 = await req('POST', '/v1/city/home/invitations', host.token, { guestCharacterId: g4.id });
    await req('POST', `/v1/city/home/invitations/${inv4.json.id}/respond`, g4.token, { accept: true });
    const s3 = await req('POST', `/v1/city/home/activities/${h2.json.activityId}/solve`, g3.token, { answer: 'cipher_desk' });
    assert.equal(s3.json.hostReward?.respectGained, 65, 'host slot 2/2 succeeds');
    const s4 = await req('POST', `/v1/city/home/activities/${h2.json.activityId}/solve`, g4.token, { answer: 'cipher_desk' });
    assert.equal(s4.json.hostReward, undefined, 'D3-002: host daily reward cap (2/day) blocks 3rd payout');
  }

  // ── 4. D3-003 / D4-001 + D3-015 / D6-018: Elder retire auction bid shelter & state gates ────
  {
    const elder = await mkPlayer('ElderTax', { respect: lvlRespect(41), omr: 10000 });
    const seller = await mkPlayer('ConsSeller', { respect: lvlRespect(10) });

    // Seed live auction consignment with Elder holding 9,999 $OMR bid (ledgered auction:bid)
    const consId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO auction_consignments (id, seller_account, trophy_lot_id, archetype, name, serial, reserve, current_bid, bidder, status, closes_at)
       VALUES ($1, $2, $3, 'art', 'Test Relic', '#01', 10000, 9999, $4, 'live', now() + interval '1 day')`,
      [consId, seller.accountId, `lot-${consId}`, elder.accountId],
    );
    await pool.query('UPDATE account_persistent SET omr = omr - 9999 WHERE account_id=$1', [elder.accountId]);
    await pool.query(
      `INSERT INTO transactions (id, account_id, currency, amount, reason)
       VALUES ($1, $2, 'omr', -9999, 'auction:bid')`,
      [crypto.randomUUID(), elder.accountId],
    );

    // D3-015 / D6-018: safeHoused, witproActive, and open booked boxing_bouts block retireElder (HTTP & direct)
    await pool.query("UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id=$1", [elder.id]);
    assert.equal((await req('POST', '/v1/dynasty/retire', elder.token, {})).json.error, 'safe');
    await assert.rejects(
      withCharacter(pool, elder.accountId, (ch, client, h) => retireElder(ch, {}, client, h)),
      (err) => err.code === 'safe',
    );
    await pool.query("UPDATE characters SET safe_until = NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [elder.id]);
    assert.equal((await req('POST', '/v1/dynasty/retire', elder.token, {})).json.error, 'witpro');
    await assert.rejects(
      withCharacter(pool, elder.accountId, (ch, client, h) => retireElder(ch, {}, client, h)),
      (err) => err.code === 'witpro',
    );
    await pool.query('UPDATE characters SET witpro_until = NULL WHERE id=$1', [elder.id]);

    const boutId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO boxing_bouts (id, a_char, a_fighter, a_name, b_char, b_fighter, b_name, status, resolves_at)
       VALUES ($1, $2, 'fA', $3, $4, 'fB', $5, 'booked', now() + interval '1 hour')`,
      [boutId, elder.id, elder.name, seller.id, seller.name],
    );
    await assert.rejects(
      withCharacter(pool, elder.accountId, (ch, client, h) => retireElder(ch, {}, client, h)),
      (err) => err.code === 'booked',
      'D6-018: direct retireElder blocks booked boxing_bouts',
    );
    // D6-026: collectVictimDeathExternalCharIds includes booked boxing_bets bettors
    const bettor = await mkPlayer('BoxBettor');
    await pool.query(
      `INSERT INTO boxing_bets (bout_id, bettor_char, fighter, amount) VALUES ($1, $2, 'fA', 500)`,
      [boutId, bettor.id],
    );
    const extChars = await collectVictimDeathExternalCharIds(pool, elder.id);
    assert.ok(extChars.includes(bettor.id), 'D6-026: collectVictimDeathExternalCharIds includes boxing_bets bettors');
    await pool.query('DELETE FROM boxing_bets WHERE bout_id=$1', [boutId]);
    await pool.query('DELETE FROM boxing_bouts WHERE id=$1', [boutId]);

    // D3-003 / D4-001: retiring refunds the 9,999 $OMR consignment bid BEFORE computing 10% tribute (1,000 $OMR)!
    const ret = await req('POST', '/v1/dynasty/retire', elder.token, { heirName: 'ElderTax II' });
    assert.equal(ret.status, 200, JSON.stringify(ret.json));
    assert.equal(ret.json.retireOmrDuty, 1000, 'D3-003/D4-001: 10% tribute taxed refunded consignment bid too');
    const finalOmr = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [elder.accountId])).rows[0].omr);
    assert.equal(finalOmr, 9000, 'D3-003/D4-001: final $OMR is 9,000 after refund + 1,000 tribute');
    const consAfter = (await pool.query('SELECT current_bid, bidder FROM auction_consignments WHERE id=$1', [consId])).rows[0];
    assert.equal(Number(consAfter.current_bid), 0);
    assert.equal(consAfter.bidder, null);
  }

  // ── 5. D3-004, D3-008, D3-011: Mysteries XP latch, permanent choice lock, NPC death, cancel gates ─
  {
    const sleuth = await mkPlayer('MysSleuth', { loc: 'foundry', respect: lvlRespect(10) });

    // D3-004a: Espionage XP latched permanently per (account_id, graph_id, node_id)
    const bs1 = await req('POST', '/v1/worldgraph/mysteries/belladonna-demo/start', sleuth.token, {});
    assert.equal(bs1.status, 200);
    const instId = bs1.json.instanceId;
    assert.equal((await req('POST', '/v1/worldgraph/mysteries/belladonna-demo/nodes/mystery:belladonna-trace/complete', sleuth.token, { interactionId: 'inspect_belladonna_stamp' })).status, 200);
    const xp1 = Number((await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='espionage'", [sleuth.id])).rows[0]?.xp || 0);
    assert.ok(xp1 > 0, 'first completion grants espionage XP');

    // D3-011: jailed & bleeding-out cannot cancel live mystery; characterless guest cannot cancel
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [sleuth.id]);
    const jailCancel = await req('POST', '/v1/worldgraph/mysteries/belladonna-demo/cancel', sleuth.token, { instanceId: instId });
    assert.equal(jailCancel.status, 400);
    assert.equal(jailCancel.json.error, 'jailed', 'D3-011: jailed actor cannot cancel mystery');
    await pool.query('UPDATE characters SET jail_until = NULL WHERE id=$1', [sleuth.id]);

    const bleedKiller = await mkPlayer('BleedK');
    await pool.query(
      `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'fire', 'bleeding', now() + interval '5 minutes')`,
      [sleuth.id, sleuth.accountId, bleedKiller.id, bleedKiller.accountId, bleedKiller.name],
    );
    const bleedCancel = await req('POST', '/v1/worldgraph/mysteries/belladonna-demo/cancel', sleuth.token, { instanceId: instId });
    assert.equal(bleedCancel.status, 400);
    assert.equal(bleedCancel.json.error, 'bleeding', 'D3-011: bleeding-out actor cannot cancel mystery');
    await pool.query('DELETE FROM bleed_outs WHERE victim_id=$1', [sleuth.id]);

    // Characterless guest cannot call cancel
    const bareGuest = (await req('POST', '/v1/auth/guest')).json.token;
    const bareCancel = await req('POST', '/v1/worldgraph/mysteries/belladonna-demo/cancel', bareGuest, { instanceId: instId });
    assert.equal(bareCancel.status, 400);
    assert.equal(bareCancel.json.error, 'no_character', 'D3-011: characterless guest cannot hit mystery cancel');

    // Clean cancel + restart -> node remains completed & espionage XP does NOT increase
    assert.equal((await req('POST', '/v1/worldgraph/mysteries/belladonna-demo/cancel', sleuth.token, { instanceId: instId })).status, 200);
    assert.equal((await req('POST', '/v1/worldgraph/mysteries/belladonna-demo/start', sleuth.token, {})).status, 200);
    assert.equal((await req('POST', '/v1/worldgraph/mysteries/belladonna-demo/nodes/mystery:belladonna-trace/complete', sleuth.token, { interactionId: 'inspect_belladonna_stamp' })).status, 200);
    const xp2 = Number((await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='espionage'", [sleuth.id])).rows[0]?.xp || 0);
    assert.equal(xp2, xp1, 'D3-004: cancel+restart grants 0 extra espionage mastery XP');

    // D3-004b: Permanent choice survives cancel+restart (cannot flip loud -> quiet)
    await pool.query("UPDATE characters SET loc='docks', heat=0 WHERE id=$1", [sleuth.id]);
    const ds = await req('POST', '/v1/worldgraph/mysteries/district-docks-story/start', sleuth.token, {});
    assert.equal(ds.status, 200);
    assert.equal((await req('POST', '/v1/worldgraph/mysteries/district-docks-story/nodes/mystery:district-docks-lead/complete', sleuth.token, { interactionId: 'district_docks_lead' })).status, 200);
    assert.equal((await req('POST', '/v1/worldgraph/mysteries/district-docks-story/choices/choice:district-docks-approach', sleuth.token, { optionId: 'loud', interactionId: 'district_docks_approach' })).status, 200);
    assert.equal((await req('POST', '/v1/worldgraph/mysteries/district-docks-story/cancel', sleuth.token, { instanceId: ds.json.instanceId })).status, 200);
    assert.equal((await req('POST', '/v1/worldgraph/mysteries/district-docks-story/start', sleuth.token, {})).status, 200);
    const flipChoice = await req('POST', '/v1/worldgraph/mysteries/district-docks-story/choices/choice:district-docks-approach', sleuth.token, { optionId: 'quiet', interactionId: 'district_docks_approach' });
    assert.equal(flipChoice.status, 400);
    assert.equal(flipChoice.json.error, 'choice_locked', 'D3-004: cancel+restart cannot undo committed permanent choice');

    // D3-008: Living NPC binding enforced when npc_character_id IS NOT NULL
    const npcChar = await mkPlayer('FoundryNpc', { loc: 'foundry' });
    const npcId = npcChar.id;
    await pool.query('UPDATE account_persistent SET npc_flag=true WHERE account_id=$1', [npcChar.accountId]);
    await pool.query('UPDATE characters SET is_npc=true WHERE id=$1', [npcId]);
    await pool.query("UPDATE characters SET loc='foundry' WHERE id=$1", [sleuth.id]);
    const fs = await req('POST', '/v1/worldgraph/mysteries/district-foundry-story/start', sleuth.token, {});
    assert.equal(fs.status, 200);
    const boundRow = (await pool.query('SELECT npc_character_id FROM mystery_instances WHERE id=$1', [fs.json.instanceId])).rows[0];
    assert.equal(boundRow.npc_character_id, npcId, 'D3-008: district story bound living resident NPC');
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [npcId]);
    const deadNpcStep = await req('POST', '/v1/worldgraph/mysteries/district-foundry-story/nodes/mystery:district-foundry-lead/complete', sleuth.token, { interactionId: 'district_foundry_lead' });
    assert.equal(deadNpcStep.status, 400);
    assert.equal(deadNpcStep.json.error, 'npc_gone', 'D3-008: advancing case fails once bound NPC dies');

    // D3-011: Dead-character historical mystery escrow recovery STILL succeeds after death!
    const histPlayer = await mkPlayer('HistEsc', { loc: 'foundry' });
    const hs = await req('POST', '/v1/worldgraph/mysteries/belladonna-demo/start', histPlayer.token, {});
    const escItem = await mintItem(pool, { scope: 'account', id: histPlayer.accountId }, 'item:precision_lock_tool');
    await pool.query("UPDATE item_instances SET owner_scope='operation', owner_id=$2, state='escrowed' WHERE id=$1", [escItem.id, hs.json.instanceId]);
    await pool.query("INSERT INTO operation_escrow (item_id, operation_id, depositor_scope, depositor_id) VALUES ($1,$2,'character',$3)", [escItem.id, hs.json.instanceId, histPlayer.id]);
    await req('POST', '/v1/mod/kill', null, { characterId: histPlayer.id, reason: 'hist-test' }, { 'x-mod-key': 'test-mod-key' });
    const histCancel = await req('POST', '/v1/worldgraph/mysteries/belladonna-demo/cancel', histPlayer.token, { instanceId: hs.json.instanceId });
    assert.equal(histCancel.status, 200, `D3-011: historical dead-char recovery must remain allowed: ${JSON.stringify(histCancel.json)}`);
    assert.equal(histCancel.json.releasedItems?.[0]?.ownerScope, 'account');
  }

  // ── 6. D3-009, D3-013, D3-017: Deeds shakedown griefing, state gates, on-chain upgrade renown ─
  {
    const owner = await mkPlayer('DeedOwn', { loc: 'neon', respect: lvlRespect(26), cash: 500000, omr: 5000 });
    const failer = await mkPlayer('DeedFail', { loc: 'neon', respect: lvlRespect(26), cash: 500000 });
    const rival = await mkPlayer('DeedRiv', { loc: 'neon', respect: lvlRespect(26), cash: 500000 });
    await pool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district, corner_at) VALUES ($1, 'G3 Neon Ave', 'g3 neon ave', 'neon', now() - interval '6 hours')",
      [owner.accountId],
    );
    await pool.query(
      'INSERT INTO street_deed_benefit_eligibility (character_id, eligible_at) VALUES ($1, now() - interval \'6 hours\')',
      [owner.id],
    );

    // D3-009: Failed shakedown locks out failer, NOT rival!
    process.env.DEEDS_SHAKE_P = '0';
    const f1 = await req('POST', `/v1/deeds/shakedown/${owner.id}`, failer.token, {});
    assert.equal(f1.status, 200);
    assert.equal(f1.json.won, false);
    const fRetry = await req('POST', `/v1/deeds/shakedown/${owner.id}`, failer.token, {});
    assert.equal(fRetry.status, 400);
    assert.equal(fRetry.json.error, 'cooldown', 'D3-009: same attacker gets per-attacker fail cooldown');
    process.env.DEEDS_SHAKE_P = '1';
    const rWin = await req('POST', `/v1/deeds/shakedown/${owner.id}`, rival.token, {});
    assert.equal(rWin.status, 200, `D3-009: rival NOT locked out by accomplice failure: ${JSON.stringify(rWin.json)}`);
    assert.equal(rWin.json.won, true);
    delete process.env.DEEDS_SHAKE_P;
    // Lapse rival hold so owner can test D3-013 state gates
    await pool.query("UPDATE street_deeds SET controller_account=NULL, control_until=NULL WHERE account_id=$1", [owner.accountId]);

    // D3-013: State gates on collectCorner, list/unlist/buy, offers, upgradeDeed
    const bidder = await mkPlayer('DeedBid', { loc: 'neon', cash: 500000 });
    const postOffer = await req('POST', '/v1/deeds/offers', bidder.token, { streetName: 'G3 Neon Ave', amount: 50000 });
    assert.equal(postOffer.status, 200, JSON.stringify(postOffer.json));
    const offerId = postOffer.json.id;

    // Jailed blocks collectCorner, cancelDeedOffer, upgradeDeed
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id IN ($1,$2)", [owner.id, bidder.id]);
    assert.equal((await req('POST', '/v1/deeds/corner', owner.token, {})).json.error, 'jailed');
    assert.equal((await req('POST', `/v1/deeds/offers/${offerId}/cancel`, bidder.token, {})).json.error, 'jailed');
    assert.equal((await req('POST', '/v1/deeds/upgrade', owner.token, { deedName: 'G3 Neon Ave', expectedLevel: 0 })).json.error, 'jailed');
    await pool.query('UPDATE characters SET jail_until = NULL WHERE id IN ($1,$2)', [owner.id, bidder.id]);

    // Hospitalized blocks collectCorner, list, unlist, postOffer, cancelOffer, acceptOffer, buy, upgradeDeed
    assert.equal((await req('POST', '/v1/deeds/list', owner.token, { price: 60000 })).status, 200);
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id IN ($1,$2)", [owner.id, bidder.id]);
    assert.equal((await req('POST', '/v1/deeds/corner', owner.token, {})).status, 400);
    assert.equal((await req('POST', '/v1/deeds/list', owner.token, { price: 60000 })).status, 400);
    assert.equal((await req('POST', '/v1/deeds/unlist', owner.token, {})).status, 400);
    assert.equal((await req('POST', `/v1/deeds/buy/${owner.id}`, bidder.token, {})).status, 400);
    assert.equal((await req('POST', '/v1/deeds/offers', bidder.token, { streetName: 'G3 Neon Ave', amount: 55000 })).status, 400);
    assert.equal((await req('POST', `/v1/deeds/offers/${offerId}/cancel`, bidder.token, {})).status, 400);
    assert.equal((await req('POST', `/v1/deeds/offers/${offerId}/accept`, owner.token, {})).status, 400);
    assert.equal((await req('POST', '/v1/deeds/upgrade', owner.token, { deedName: 'G3 Neon Ave', expectedLevel: 0 })).status, 400);
    await pool.query('UPDATE characters SET hosp_until = NULL WHERE id IN ($1,$2)', [owner.id, bidder.id]);

    // Safehoused blocks unlist, cancelOffer, upgradeDeed
    await pool.query("UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id IN ($1,$2)", [owner.id, bidder.id]);
    assert.equal((await req('POST', '/v1/deeds/unlist', owner.token, {})).json.error, 'safe');
    assert.equal((await req('POST', `/v1/deeds/offers/${offerId}/cancel`, bidder.token, {})).json.error, 'safe');
    assert.equal((await req('POST', '/v1/deeds/upgrade', owner.token, { deedName: 'G3 Neon Ave', expectedLevel: 0 })).json.error, 'safe');
    await pool.query('UPDATE characters SET safe_until = NULL WHERE id IN ($1,$2)', [owner.id, bidder.id]);
    assert.equal((await req('POST', '/v1/deeds/unlist', owner.token, {})).status, 200);
    assert.equal((await req('POST', `/v1/deeds/offers/${offerId}/cancel`, bidder.token, {})).status, 200);

    // D3-017: On-chain deed upgrade renown checks current on-chain owner accountId, NOT stale extractor d.account_id
    const ocOrig = await mkPlayer('OcOrig', { omr: 5000 });
    const ocNew = await mkPlayer('OcNew', { omr: 5000 });
    await pool.query("UPDATE account_persistent SET wallet_address='0xocnew111111111111111111111111111111111111' WHERE account_id=$1", [ocNew.accountId]);
    await pool.query(
      `INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account, onchain_owner)
       VALUES ($1, 'Onchain G3 Row', 'onchain g3 row', 'neon', '9901', $1, '0xocnew111111111111111111111111111111111111')`,
      [ocOrig.accountId],
    );
    await pool.query("INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1,$2,'crime',200),($1,$2,'jump',20),($1,$2,'heist',5)", [ocNew.accountId, dayOf()]);
    // Orig has 30 renown, New has 0 -> New MUST be rejected with not_enough_renown!
    for (let i = 0; i < 30; i++) {
      await pool.query("INSERT INTO street_deed_history (account_id, kind, detail) VALUES ($1, 'claim', 'orig renown')", [ocOrig.accountId]);
    }
    const upgDenied = await req('POST', '/v1/deeds/upgrade', ocNew.token, { deedName: 'Onchain G3 Row', expectedLevel: 0 });
    assert.equal(upgDenied.status, 400);
    assert.equal(upgDenied.json.error, 'not_enough_renown', 'D3-017: 0-renown on-chain buyer cannot inherit stale extractor renown');

    // Now give New enough renown and strip Orig -> New MUST succeed!
    await pool.query('DELETE FROM street_deed_history WHERE account_id=$1', [ocOrig.accountId]);
    for (let i = 0; i < DEED_UPGRADES[0].minRenown; i++) {
      await pool.query("INSERT INTO street_deed_history (account_id, kind, detail) VALUES ($1, 'claim', 'new owner renown')", [ocNew.accountId]);
    }
    const upgOk = await req('POST', '/v1/deeds/upgrade', ocNew.token, { deedName: 'Onchain G3 Row', expectedLevel: 0 });
    assert.equal(upgOk.status, 200, `D3-017: high-renown on-chain buyer upgrades cleanly: ${JSON.stringify(upgOk.json)}`);
    assert.equal(upgOk.json.level, 1);
  }

  // ── 7. D3-018, D3-024, D3-010 (favors): State gates, departed family poster, L25 eligibility ─
  {
    const fPost = await mkPlayer('FavPost', { loc: 'docks', cash: 100000, respect: lvlRespect(25) - 10 });
    const fRun = await mkPlayer('FavRun', { loc: 'docks', cash: 100000 });
    await pool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district, corner_at) VALUES ($1, 'FavPost Row', 'favpost row', 'docks', now() - interval '3 hours')",
      [fPost.accountId],
    );

    // D3-018: hospitalized & witpro block postFavor; all 4 block cancelFavor
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [fPost.id]);
    assert.equal((await req('POST', '/v1/favors', fPost.token, { goodId: 'gin', qty: 1, pay: 2000 })).json.error, 'hosp');
    await pool.query("UPDATE characters SET hosp_until = NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [fPost.id]);
    assert.equal((await req('POST', '/v1/favors', fPost.token, { goodId: 'gin', qty: 1, pay: 2000 })).json.error, 'witpro');
    await pool.query('UPDATE characters SET witpro_until = NULL WHERE id=$1', [fPost.id]);

    const f1 = await req('POST', '/v1/favors', fPost.token, { goodId: 'gin', qty: 1, pay: 2000, public: true });
    assert.equal(f1.status, 200);
    for (const [col, code] of [['jail_until', 'jailed'], ['hosp_until', 'hosp'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await pool.query(`UPDATE characters SET ${col} = now() + interval '10 minutes' WHERE id=$1`, [fPost.id]);
      const c = await req('DELETE', `/v1/favors/${f1.json.id}`, fPost.token);
      assert.equal(c.status, 400);
      assert.equal(c.json.error, code, `D3-018: cancelFavor gated by ${code}`);
      await pool.query(`UPDATE characters SET ${col} = NULL WHERE id=$1`, [fPost.id]);
    }
    assert.equal((await req('DELETE', `/v1/favors/${f1.json.id}`, fPost.token)).status, 200);

    // D3-024 + D3-010: Family favor after poster leaves gang vs while still in gang
    const gangId = crypto.randomUUID();
    await pool.query('INSERT INTO gangs (id, name, tag) VALUES ($1, $2, $3)', [gangId, 'FavFam', 'FVF']);
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,'soldier'),($1,$3,'boss')", [gangId, fPost.id, fRun.id]);
    await pool.query("INSERT INTO contacts (owner_account, contact_account, how) VALUES ($1,$2,'met')", [fRun.accountId, fPost.accountId]);
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'gin',2)", [fRun.id]);

    // Post family favor #1, then poster leaves gang -> runner runs via contact, must NOT grant familyRespect!
    const ff1 = await req('POST', '/v1/favors', fPost.token, { goodId: 'gin', qty: 1, pay: 2000, family: true });
    assert.equal(ff1.status, 200);
    await pool.query('DELETE FROM gang_members WHERE character_id=$1', [fPost.id]);
    const runDeparted = await req('POST', `/v1/favors/${ff1.json.id}/run`, fRun.token, {});
    assert.equal(runDeparted.status, 200, JSON.stringify(runDeparted.json));
    assert.equal(runDeparted.json.family, undefined, 'D3-024: departed poster favor loses family tag');
    assert.equal(runDeparted.json.familyRespect, undefined, 'D3-024: no familyRespect awarded after poster leaves gang');

    // Rejoin gang -> post family favor #2 -> runner runs it -> poster crosses L25 -> D3-010 records eligibility!
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,'soldier')", [gangId, fPost.id]);
    const ff2 = await req('POST', '/v1/favors', fPost.token, { goodId: 'gin', qty: 1, pay: 2000, family: true });
    assert.equal(ff2.status, 200);
    const runActive = await req('POST', `/v1/favors/${ff2.json.id}/run`, fRun.token, {});
    assert.equal(runActive.status, 200);
    assert.equal(runActive.json.family, true);
    assert.ok(runActive.json.posterRespect > 0);
    const favElig = (await pool.query('SELECT eligible_at FROM street_deed_benefit_eligibility WHERE character_id=$1', [fPost.id])).rows[0];
    assert.ok(favElig, 'D3-010: runFavor recorded deed benefit eligibility on poster L25 crossing');
  }

  // ── 8. D3-020 (estate safehouse + jailed gala host) ─────────────────────────────────────────
  {
    const baron = await mkPlayer('EstBaron', { cash: 500000, omr: 5000 });
    const galaGuest = await mkPlayer('GalaG');
    // Upgrade to tier 2, hire butler, throw gala
    assert.equal((await req('POST', '/v1/estate/upgrade', baron.token, {})).status, 200);
    assert.equal((await req('POST', '/v1/estate/upgrade', baron.token, {})).status, 200);
    assert.equal((await req('POST', '/v1/estate/staff/butler', baron.token, {})).status, 200);

    // Safehoused blocks all estate management mutations
    await pool.query("UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id=$1", [baron.id]);
    assert.equal((await req('POST', '/v1/estate/upgrade', baron.token, {})).json.error, 'safe');
    assert.equal((await req('POST', '/v1/estate/feature/wine_cellar', baron.token, {})).json.error, 'safe');
    assert.equal((await req('POST', '/v1/estate/name', baron.token, { name: 'Bunker Manor' })).json.error, 'safe');
    assert.equal((await req('POST', '/v1/estate/staff/groundskeeper', baron.token, {})).json.error, 'safe');
    assert.equal((await req('DELETE', '/v1/estate/staff/butler', baron.token)).json.error, 'safe');
    assert.equal((await req('POST', '/v1/estate/wages', baron.token, {})).json.error, 'safe');
    await pool.query('UPDATE characters SET safe_until = NULL WHERE id=$1', [baron.id]);

    // Throw gala, then jail host -> attendGala rejected with host_unavailable!
    assert.equal((await req('POST', '/v1/estate/gala', baron.token, {})).status, 200);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [baron.id]);
    const jailGala = await req('POST', '/v1/estate/gala/attend', galaGuest.token, { hostId: baron.id });
    assert.equal(jailGala.status, 400);
    assert.equal(jailGala.json.error, 'host_unavailable', 'D3-020: jailed host gala cannot be attended');
    const estBoard = await req('GET', '/v1/estate', galaGuest.token);
    assert.ok(!estBoard.json.gala.parties.some((p) => p.hostId === baron.id), 'D3-020: jailed host gala hidden from parties');
    await pool.query('UPDATE characters SET jail_until = NULL WHERE id=$1', [baron.id]);
    assert.equal((await req('POST', '/v1/estate/gala/attend', galaGuest.token, { hostId: baron.id })).status, 200);
  }

  // ── 9. D3-021: Stored district keepsake keeps District Standing score ───────────────────────
  {
    const keeper = await mkPlayer('StandKeep', { loc: 'docks' });
    await pool.query("INSERT INTO street_deeds (account_id, name, name_lc, district) VALUES ($1, 'Keepers Row', 'keepers row', 'docks')", [keeper.accountId]);
    assert.equal((await req('POST', '/v1/city/home/activate', keeper.token, {})).status, 200);
    const ks = await mintItem(pool, { scope: 'account', id: keeper.accountId }, 'item:district_docks_keepsake');

    const beforeStand = (await req('GET', '/v1/city/standing', keeper.token)).json.districts.find((d) => d.district === 'docks');
    assert.equal(beforeStand.hasKeepsake, true);
    assert.equal((await req('POST', '/v1/city/home/store', keeper.token, { itemId: ks.id })).status, 200);

    const afterStand = (await req('GET', '/v1/city/standing', keeper.token)).json.districts.find((d) => d.district === 'docks');
    assert.equal(afterStand.hasKeepsake, true, 'D3-021: stored keepsake still counts on districtStandingBoard');
    assert.equal(afterStand.score, beforeStand.score, 'D3-021: storing keepsake never drops standing score');
    const keeperDbRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [keeper.id])).rows[0];
    const singleStand = await districtStandingOf(pool, keeperDbRow, 'docks');
    assert.equal(singleStand.hasKeepsake, true, 'D3-021: stored keepsake counts in districtStandingOf');
  }

  // ── 10. D3-022: Reinforced lock tool repairs to 125 & requires workshop/workbench ───────────
  {
    const smith = await mkPlayer('ToolSmith', { loc: 'foundry', cash: 50000 });
    await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'material:hardened_steel', 1);
    await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'mat:wire', 3);
    const crafted = await req('POST', '/v1/worldgraph/recipes/recipe:reinforced_precision_lock_tool/craft', smith.token, {});
    assert.equal(crafted.status, 200, JSON.stringify(crafted.json));
    const toolId = crafted.json.items[0].id;

    // Wear to 105 -> remote repair in cathedral fails (location), foundry repair succeeds to 125!
    await pool.query('UPDATE item_durability_states SET remaining=105 WHERE item_id=$1', [toolId]);
    await pool.query("UPDATE characters SET loc='cathedral' WHERE id=$1", [smith.id]);
    const remoteRep = await req('POST', `/v1/worldgraph/items/${toolId}/repair`, smith.token, {});
    assert.equal(remoteRep.status, 400);
    assert.equal(remoteRep.json.error, 'location', 'D3-022: cannot repair remotely from cathedral');

    await pool.query("UPDATE characters SET loc='foundry' WHERE id=$1", [smith.id]);
    const rep105 = await req('POST', `/v1/worldgraph/items/${toolId}/repair`, smith.token, {});
    assert.equal(rep105.status, 200, `D3-022: 105/125 reinforced tool is repairable: ${JSON.stringify(rep105.json)}`);
    assert.equal(rep105.json.receipt.tool.durabilityAfter, 125);
    assert.equal(rep105.json.receipt.tool.maxDurability, 125);

    // Wear below 100 (to 80) -> still repairs back to 125, NOT downgraded to 100!
    await pool.query('UPDATE item_durability_states SET remaining=80 WHERE item_id=$1', [toolId]);
    const rep80 = await req('POST', `/v1/worldgraph/items/${toolId}/repair`, smith.token, {});
    assert.equal(rep80.status, 200, JSON.stringify(rep80.json));
    assert.equal(rep80.json.receipt.tool.durabilityAfter, 125, 'D3-022: reinforced tool repairs to 125 even from 80');
  }

  // ── 11. D3-016 & D5-002: Blood-money peace hospitalized gate + bait-and-switch fix ──────────
  {
    const a = await mkPlayer('FeudA', { cash: 300000 });
    const b = await mkPlayer('FeudB', { cash: 100000 });
    await pool.query(
      "INSERT INTO vendettas (avenger_account, target_account, sworn, expires_at, kills) VALUES ($1,$2,'Old Blood', now() + interval '5 days', 1)",
      [b.accountId, a.accountId],
    );

    // D3-016: hospitalized blocks proposePeace(tribute>0) and acceptPeace
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [a.id]);
    assert.equal((await req('POST', `/v1/feud/${b.id}/peace`, a.token, { tributeCash: 5000 })).json.error, 'hosp');
    await pool.query('UPDATE characters SET hosp_until = NULL WHERE id=$1', [a.id]);

    // D5-002: Offer $100,000 -> cannot reduce in place -> withdraw with 0 deletes offer -> accept fails -> cooldown blocks instant $0 re-offer
    const pOffer = await req('POST', `/v1/feud/${b.id}/peace`, a.token, { tributeCash: 100000 });
    assert.equal(pOffer.status, 200, JSON.stringify(pOffer.json));

    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [b.id]);
    assert.equal((await req('POST', `/v1/feud/${a.id}/peace/accept`, b.token, {})).json.error, 'hosp', 'D3-016: hospitalized cannot accept peace');
    await pool.query('UPDATE characters SET hosp_until = NULL WHERE id=$1', [b.id]);

    const reduceInPlace = await req('POST', `/v1/feud/${b.id}/peace`, a.token, { tributeCash: 1000 });
    assert.equal(reduceInPlace.status, 400);
    assert.equal(reduceInPlace.json.error, 'offer_locked', 'D5-002: cannot reduce standing blood-money offer in place');

    // Direct acceptPeace expectedTributeCash mismatch guard
    await assert.rejects(
      withCharacter(pool, b.accountId, (ch, client, h) => acceptPeace(ch, a.id, client, h, { expectedTributeCash: 200000 })),
      (err) => err.code === 'offer_changed',
      'D5-002: acceptPeace rejects mismatched expectedTributeCash',
    );

    const withdraw = await req('POST', `/v1/feud/${b.id}/peace`, a.token, { tributeCash: 0 });
    assert.equal(withdraw.status, 200, JSON.stringify(withdraw.json));
    assert.equal(withdraw.json.withdrawn, true);
    assert.equal(withdraw.json.refunded, 100000);

    const baitAccept = await req('POST', `/v1/feud/${a.id}/peace/accept`, b.token, {});
    assert.equal(baitAccept.status, 400);
    assert.equal(baitAccept.json.error, 'no_offer', 'D5-002: withdrawing tribute deletes peace offer so victim cannot accept $0');

    const instantLowReoffer = await req('POST', `/v1/feud/${b.id}/peace`, a.token, { tributeCash: 0 });
    assert.equal(instantLowReoffer.status, 400);
    assert.equal(instantLowReoffer.json.error, 'cooldown', 'D5-002: withdrawal cooldown prevents instant lower re-offer race');
  }

  // ── 12. D4-004, D4-008, D6-010: Convoy escort death guards + car salvage locks ──────────────
  {
    const shipper = await mkPlayer('ConvShip', { loc: 'foundry', cash: 100000 });
    const escort = await mkPlayer('ConvEsc', { loc: 'foundry', cash: 100000 });
    await pool.query('UPDATE characters SET muscle=120, speed=120 WHERE id=$1', [escort.id]);

    const convoyCar = await mkCarLedgered(shipper.id);
    const gpCar = await mkCarLedgered(shipper.id);
    const convoyId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO convoys (id, owner_character, origin, destination, guards, status, arrives_at)
       VALUES ($1, $2, 'docks', 'foundry', 50, 'transit', now() + interval '30 minutes')`,
      [convoyId, shipper.id],
    );
    await pool.query(
      `INSERT INTO convoy_contracts (convoy_id, shipper_id, cargo_kind, lead_car_id, escort_reward, escort_id)
       VALUES ($1, $2, 'goods', $3, 0, $4)`,
      [convoyId, shipper.id, convoyCar, escort.id],
    );

    // D4-008: Salvaging active convoy lead_car_id blocked
    const salvConv = await req('POST', `/v1/worldgraph/recipes/recipe:car_salvage_basic/salvage/${convoyCar}`, shipper.token, {});
    assert.equal(salvConv.status, 400);
    assert.equal(salvConv.json.error, 'convoy_locked', 'D4-008: cannot salvage car on active convoy');

    // D4-004: Escort dies -> escort_id cleared, convoys.guards stays 50 (NO legacy escortDefBoost subtraction!)
    const killEsc = await req('POST', '/v1/mod/kill', null, { characterId: escort.id, reason: 'd4-004' }, { 'x-mod-key': 'test-mod-key' });
    assert.equal(killEsc.status, 200);
    const convAfter = (await pool.query('SELECT guards FROM convoys WHERE id=$1', [convoyId])).rows[0];
    const ccAfter = (await pool.query('SELECT escort_id FROM convoy_contracts WHERE convoy_id=$1', [convoyId])).rows[0];
    assert.equal(Number(convAfter.guards), 50, 'D4-004: escort death must NOT subtract legacy escortDefBoost from convoys.guards');
    assert.equal(ccAfter.escort_id, null, 'D4-004: escort death clears convoy_contracts.escort_id');

    // D6-010: Salvaging car entered in open Grand Prix blocked
    const gpId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO grand_prix (id, status, resolves_at, pool)
       VALUES ($1, 'open', now() + interval '1 day', 0)`,
      [gpId],
    );
    await pool.query(
      'INSERT INTO grand_prix_state (id, current) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET current=EXCLUDED.current',
      [gpId],
    );
    await pool.query(
      `INSERT INTO telemetry (id, account_id, event, props) VALUES ($1, $2, 'gp_car', '{}')`,
      [`gp_car:${gpId}:${gpCar}`, shipper.accountId],
    );
    const salvGp = await req('POST', `/v1/worldgraph/recipes/recipe:car_salvage_basic/salvage/${gpCar}`, shipper.token, {});
    assert.equal(salvGp.status, 400);
    assert.equal(salvGp.json.error, 'unavailable', 'D6-010: cannot salvage car entered in open Grand Prix');
  }

  // ── 13. §10.4 Full Ledger & WorldGraph Conservation Invariants (0 drift) ────────────────────
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = inv.checks.filter((c) => !c.ok);
  assert.equal(failed.length, 0, `§10.4 ledger invariants failed: ${JSON.stringify(failed)}`);

  console.log('✅ Audit Fix G3 suite passed — all 23 G3 bugs + D4-001/D4-004/D4-008/D6-010/D6-018/D6-026 hooks + §10.4 drift-0 verified.');
} finally {
  await app.close();
}
