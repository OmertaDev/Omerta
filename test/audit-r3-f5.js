// Round 3 Audit Remediation Regression Suite — Fixer F5
// Covers: R3-H1-005 (mystery_node_state.updated_at), R3-H4-001 (Caper CSPRNG/HMAC),
//         R3-H4-003 (on-chain deed renown & cross-deed spoofing), R3-H4-004 (concurrent openWorldGraphOperation),
//         R3-H4-005 (Caper stopsCleared vs stop_index, missed draft & busted City Handoff),
//         R3-H4-006 (HotLoot auto-trim market level-lock pity & MAX_INVENTORY buy cap),
//         R3-H4-007 (living leader cancel with dead ancestor operation_escrow),
//         R3-H4-008 (items.ts wearItemDurability minRequired),
//         R3-H4-009 (home_prep_snap furnishings snapshot vs updateHomeLayout),
//         R3-H4-010 (HotLoot editions burner scaling, dynamic desc & hl_smugglercoat archetype),
//         R3-H4-011 (nextSlotLevel L15-44 & Codex sub-L20 gating),
//         R3-H4-012 (repairDurableTool by templateId prefers worn Reinforced tool),
//         plus §10.4 zero-drift ledger invariants.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.PRIME_TIME_LIVE = 'off';
process.env.CLUE_DROP_P = '0';
process.env.FAT_ENVELOPE_P = '0';
process.env.MOD_KEY = 'r3-f5-mod-key';
process.env.JWT_SECRET = 'r3-f5-jwt-secret-0123456789abcdef0123456789abcdef';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { adultAuthFixture } from './auth-fixture.js';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import {
  DEED_UPGRADES,
  HOT_LOOT_BY_ID,
  HOT_LOOT_CATALOG,
  HOT_LOOT_CONFIG,
  PACING,
  dayOf,
  hash01,
  hotLootArchetypeOf,
  hotLootItemOf,
} from '../src/rules.ts';
import { caperStopsForSeed, dailyCaperSeedOf, perkDraftForStop } from '../src/caper.ts';
import { grantHotLootItem } from '../src/hotloot.ts';
import { grantMaterial, mintItem, wearItemDurability } from '../src/items.ts';
import { activeHomePrepBuffOf, openWorldGraphOperation } from '../src/worldgraph.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, key = crypto.randomUUID() } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = key;
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({ method, url, headers, payload: body });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

let ipSeq = 1;
const mk = async (name, { loc = 'docks', respect = 0, cash = 0, omr = 0, agent = false } = {}) => {
  const auth = agent
    ? await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } })
    : await call('POST', '/v1/auth/guest', { body: adultAuthFixture() });
  assert.equal(auth.code, 200, JSON.stringify(auth.body));
  const token = auth.body.token;
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  const ip = `2001:db8:f5::${(++ipSeq).toString(16)}`;
  await pool.query("UPDATE accounts SET created_ip=$2, last_ip=$2, created_ip_authority='direct_socket_v1' WHERE id=$1", [accountId, ip]);
  await pool.query('UPDATE characters SET loc=$2, respect=$3 WHERE id=$1', [me.id, loc, respect]);
  if (cash > 0) {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [me.id, cash]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
      [crypto.randomUUID(), me.id, cash],
    );
  }
  if (omr > 0) {
    await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, omr]);
    await pool.query(
      "INSERT INTO transactions (id, account_id, currency, amount, reason) VALUES ($1,$2,'omr',$3,'prize:omr')",
      [crypto.randomUUID(), accountId, omr],
    );
  }
  return { token, id: me.id, accountId, name };
};

const lvlRespect = (lvl) => Math.ceil(PACING.LEVEL_DIVISOR * Math.pow(Math.max(0, lvl - 1), 2)) + 10;

try {
  // ══════════════════════════════════════════════════════════════════════════
  // 1. R3-H1-005: mystery_node_state.updated_at bumps on completion/exclusion
  // ══════════════════════════════════════════════════════════════════════════
  {
    const sleuth = await mk('F5 Sleuth', { loc: 'neon' });
    const started = await call('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/start', { token: sleuth.token });
    assert.equal(started.code, 200, JSON.stringify(started.body));
    const instId = started.body.instanceId;
    assert.ok(instId, JSON.stringify(started.body));

    // Backdate discovered root node so we can observe updated_at bump on completion
    const pastIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    await pool.query(
      'UPDATE mystery_node_state SET updated_at=$3 WHERE instance_id=$1 AND node_id=$2',
      [instId, 'mystery:neighborhood-fixer', pastIso],
    );
    const comp1 = await call('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/nodes/mystery:neighborhood-fixer/complete', {
      token: sleuth.token,
      body: { interactionId: 'meet_neighborhood_fixer' },
    });
    assert.equal(comp1.code, 200, JSON.stringify(comp1.body));
    const fixerRow = (await pool.query(
      'SELECT state, updated_at FROM mystery_node_state WHERE instance_id=$1 AND node_id=$2',
      [instId, 'mystery:neighborhood-fixer'],
    )).rows[0];
    assert.equal(fixerRow.state, 'completed');
    assert.ok(new Date(fixerRow.updated_at).getTime() > Date.parse(pastIso) + 60_000, 'completeMysteryNode bumps updated_at on DO UPDATE');

    // Backdate choice node + an already-discovered node that will be excluded by the choice
    await pool.query(
      `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at, updated_at)
       VALUES ($1, 'mystery:neighborhood-ask', 'discovered', $2, $2)
       ON CONFLICT (instance_id, node_id) DO UPDATE SET updated_at=$2`,
      [instId, pastIso],
    );
    await pool.query(
      'UPDATE mystery_node_state SET updated_at=$3 WHERE instance_id=$1 AND node_id=$2',
      [instId, 'choice:neighborhood-approach', pastIso],
    );
    const chose = await call('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/choices/choice:neighborhood-approach', {
      token: sleuth.token,
      body: { optionId: 'listen', interactionId: 'choose_neighborhood_approach' },
    });
    assert.equal(chose.code, 200, JSON.stringify(chose.body));
    const choiceRow = (await pool.query(
      'SELECT state, updated_at FROM mystery_node_state WHERE instance_id=$1 AND node_id=$2',
      [instId, 'choice:neighborhood-approach'],
    )).rows[0];
    const exclRow = (await pool.query(
      'SELECT state, updated_at FROM mystery_node_state WHERE instance_id=$1 AND node_id=$2',
      [instId, 'mystery:neighborhood-ask'],
    )).rows[0];
    assert.equal(choiceRow.state, 'completed');
    assert.ok(new Date(choiceRow.updated_at).getTime() > Date.parse(pastIso) + 60_000, 'chooseMysteryOption bumps choice updated_at');
    assert.equal(exclRow.state, 'excluded');
    assert.ok(new Date(exclRow.updated_at).getTime() > Date.parse(pastIso) + 60_000, 'chooseMysteryOption bumps excluded node updated_at');

    // Backdate evidence node before completing mystery:neighborhood-listen (which grants evidence:neighborhood-timing)
    await pool.query(
      `INSERT INTO mystery_node_state (instance_id, node_id, state, discovered_at, updated_at)
       VALUES ($1, 'evidence:neighborhood-timing', 'discovered', $2, $2)
       ON CONFLICT (instance_id, node_id) DO UPDATE SET updated_at=$2`,
      [instId, pastIso],
    );
    const comp2 = await call('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/nodes/mystery:neighborhood-listen/complete', {
      token: sleuth.token,
      body: { interactionId: 'inspect_neighborhood_watch' },
    });
    assert.equal(comp2.code, 200, JSON.stringify(comp2.body));
    const evRow = (await pool.query(
      'SELECT state, updated_at FROM mystery_node_state WHERE instance_id=$1 AND node_id=$2',
      [instId, 'evidence:neighborhood-timing'],
    )).rows[0];
    assert.equal(evRow.state, 'completed');
    assert.ok(new Date(evRow.updated_at).getTime() > Date.parse(pastIso) + 60_000, 'grantsEvidence DO UPDATE bumps updated_at');
    console.log('✓ R3-H1-005 mystery_node_state.updated_at bumped on all DO UPDATE paths');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 2. R3-H4-001: Daily Caper CSPRNG stop rolls + secret-keyed perk drafts
  // ══════════════════════════════════════════════════════════════════════════
  {
    const seed = dailyCaperSeedOf();
    const stopsA = caperStopsForSeed(seed);
    const stopsB = caperStopsForSeed(seed);
    assert.deepEqual(stopsA, stopsB, 'caperStopsForSeed remains deterministic for shared daily route');

    // Perk drafts differ across distinct runIds (server-secret HMAC, not unkeyed seedCode hash01)
    const draftA = perkDraftForStop(seed, 1, [], 'run-alpha-1111').map((p) => p.id);
    const draftB = perkDraftForStop(seed, 1, [], 'run-beta-2222').map((p) => p.id);
    const draftC = perkDraftForStop(seed, 1, [], 'run-gamma-3333').map((p) => p.id);
    assert.equal(draftA.length, 3);
    const distinctDrafts = new Set([draftA.join(','), draftB.join(','), draftC.join(',')]);
    assert.ok(distinctDrafts.size >= 2, `perkDraftForStop keys per runId with server secret: ${[...distinctDrafts]}`);

    // Live stop rolls in rng_audit must NOT equal unkeyed hash01(caper-roll:runId:...)
    const rngPlayer = await mk('F5 CaperRng');
    let matchesUnkeyed = 0;
    const totalSamples = 8;
    for (let i = 0; i < totalSamples; i++) {
      const p = i < 4 ? rngPlayer : await mk(`F5 CaperRng ${i}`);
      const st = await call('POST', '/v1/caper/start', { token: p.token, body: {} });
      assert.equal(st.code, 200, JSON.stringify(st.body));
      const runId = st.body.run.id;
      const playRes = await call('POST', '/v1/caper/play', { token: p.token, body: { runId, play: 'standard' } });
      assert.equal(playRes.code, 200, JSON.stringify(playRes.body));
      const auditRow = (await pool.query(
        "SELECT roll FROM rng_audit WHERE character_id=$1 AND action LIKE 'caper:%' ORDER BY at DESC LIMIT 1",
        [p.id],
      )).rows[0];
      const predictedUnkeyed = Math.round(hash01(`caper-roll:${runId}:0:standard:0:`) * 1e4) / 1e4;
      if (Math.abs(Number(auditRow.roll) - predictedUnkeyed) < 1e-4) matchesUnkeyed++;
      await pool.query("UPDATE daily_caper_runs SET status='completed', finished_at=now() WHERE id=$1", [runId]);
    }
    assert.ok(matchesUnkeyed < totalSamples, `CSPRNG rolls defeated unkeyed hash01 predictor (${matchesUnkeyed}/${totalSamples} matched)`);
    console.log('✓ R3-H4-001 Daily Caper uses CSPRNG stop rolls + secret-keyed perk drafts');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 3. R3-H4-005: Caper tracks actual stopsCleared (no 0-cleared cashout,
  //    no missed-stop perk draft, no City Handoff on busted runs)
  // ══════════════════════════════════════════════════════════════════════════
  {
    const pZero = await mk('F5 CaperZero');
    const st0 = await call('POST', '/v1/caper/start', { token: pZero.token, body: {} });
    assert.equal(st0.code, 200);
    const r0Id = st0.body.run.id;
    // Seed 2 missed stops (stop_index=2, stopsCleared=0)
    const twoMissed = [
      { stopIndex: 0, title: 'S0', districtId: 'docks', play: 'loud', outcome: 'missed', pointsDelta: 0, heatDelta: 32, heatAfter: 32, nerveAfter: 2, streakAfter: 0, note: 'Alarm' },
      { stopIndex: 1, title: 'S1', districtId: 'neon', play: 'loud', outcome: 'missed', pointsDelta: 0, heatDelta: 36, heatAfter: 68, nerveAfter: 1, streakAfter: 0, note: 'Alarm' },
    ];
    await pool.query(
      'UPDATE daily_caper_runs SET stop_index=2, score=0, heat=68, nerve_left=1, history_json=$2 WHERE id=$1',
      [r0Id, JSON.stringify(twoMissed)],
    );
    const b0 = await call('GET', '/v1/caper', { token: pZero.token });
    assert.equal(b0.code, 200);
    assert.equal(b0.body.activeRun.stopIndex, 2);
    assert.equal(b0.body.activeRun.stopsCleared, 0);
    assert.equal(b0.body.activeRun.canCashOut, false, '0 cleared stops cannot cash out');
    const co0 = await call('POST', '/v1/caper/cashout', { token: pZero.token, body: { runId: r0Id } });
    assert.equal(co0.code, 400);
    assert.equal(co0.body.error, 'too_early', '0-cleared cashout rejected with too_early');

    // Seed 1 clean + 1 missed (stop_index=2, stopsCleared=1) -> STILL cannot cash out
    const oneCleanOneMissed = [
      { stopIndex: 0, title: 'S0', districtId: 'docks', play: 'loud', outcome: 'clean', pointsDelta: 250, heatDelta: 22, heatAfter: 22, nerveAfter: 3, streakAfter: 1, note: 'Clean' },
      { stopIndex: 1, title: 'S1', districtId: 'neon', play: 'loud', outcome: 'missed', pointsDelta: 0, heatDelta: 36, heatAfter: 58, nerveAfter: 2, streakAfter: 0, note: 'Alarm' },
    ];
    await pool.query(
      'UPDATE daily_caper_runs SET stop_index=2, score=250, heat=58, nerve_left=2, history_json=$2 WHERE id=$1',
      [r0Id, JSON.stringify(oneCleanOneMissed)],
    );
    const co1 = await call('POST', '/v1/caper/cashout', { token: pZero.token, body: { runId: r0Id } });
    assert.equal(co1.code, 400);
    assert.equal(co1.body.error, 'too_early', '1-cleared cashout rejected with too_early');

    // Force a bust on Stop 2 via high heat (heat=95 -> any play pushes heat >= 100 -> busted with stop_index=3)
    await pool.query('UPDATE daily_caper_runs SET heat=95 WHERE id=$1', [r0Id]);
    const bustPlay = await call('POST', '/v1/caper/play', { token: pZero.token, body: { runId: r0Id, play: 'loud' } });
    assert.equal(bustPlay.code, 200, JSON.stringify(bustPlay.body));
    assert.equal(bustPlay.body.run.status, 'busted');
    assert.equal(bustPlay.body.run.stopIndex, 3);
    assert.equal(bustPlay.body.summary.handoff.materialsDropped.length, 0, 'busted run gets 0 City Handoff materials');
    assert.equal(bustPlay.body.summary.handoff.tacticalFavorAdded, 0, 'busted run gets 0 tactical favor');
    assert.equal(bustPlay.body.summary.handoff.hotLootPityAdded, 0, 'busted run gets 0 Hot Loot pity');

    // Even a run that cleared 3 stops cleanly and THEN busted on Stop 4 must NOT get City Handoff
    const pGreedy = await mk('F5 CaperGreedy');
    const stG = await call('POST', '/v1/caper/start', { token: pGreedy.token, body: {} });
    const rGId = stG.body.run.id;
    const threeClean = [0, 1, 2].map((idx) => ({
      stopIndex: idx, title: `S${idx}`, districtId: 'docks', play: 'loud', outcome: 'clean',
      pointsDelta: 300, heatDelta: 25, heatAfter: 25 * (idx + 1), nerveAfter: 3, streakAfter: idx + 1, note: 'Clean',
    }));
    await pool.query(
      'UPDATE daily_caper_runs SET stop_index=3, score=900, heat=95, nerve_left=3, history_json=$2 WHERE id=$1',
      [rGId, JSON.stringify(threeClean)],
    );
    const greedyBust = await call('POST', '/v1/caper/play', { token: pGreedy.token, body: { runId: rGId, play: 'loud' } });
    assert.equal(greedyBust.code, 200);
    assert.equal(greedyBust.body.run.status, 'busted');
    assert.equal(greedyBust.body.summary.handoff.materialsDropped.length, 0, 'busted 3-clear run gets 0 City Handoff materials');
    assert.equal(greedyBust.body.summary.handoff.tacticalFavorAdded, 0);
    assert.equal(greedyBust.body.summary.handoff.hotLootPityAdded, 0);

    // Leaderboard reports actual stopsCleared (not attempted stop_index)
    const lb = await call('GET', '/v1/caper/public');
    const zeroEntry = lb.body.leaderboard.overall.find((e) => e.name === pZero.name);
    assert.ok(zeroEntry, 'pZero appears on public leaderboard');
    assert.ok(zeroEntry.stopsCleared <= 2, `leaderboard stopsCleared reflects actual clears (${zeroEntry.stopsCleared}), not stop_index=3`);

    // Missed non-busted stop does NOT offer a perk draft (stop 3 loud + double_down at heat=40 -> heatAfter=84 < 100, ~62% miss odds)
    let observedMissNoDraft = false;
    for (let k = 0; k < 20 && !observedMissNoDraft; k++) {
      const mp = await mk(`F5 MissCheck ${k}`);
      const ms = await call('POST', '/v1/caper/start', { token: mp.token, body: {} });
      await pool.query(
        `UPDATE daily_caper_runs SET stop_index=3, heat=40, nerve_left=3, perks_json='["double_down"]' WHERE id=$1`,
        [ms.body.run.id],
      );
      const mpRes = await call('POST', '/v1/caper/play', { token: mp.token, body: { runId: ms.body.run.id, play: 'loud' } });
      assert.equal(mpRes.code, 200);
      if (mpRes.body.step.outcome === 'missed' && mpRes.body.run.status === 'active') {
        assert.equal(mpRes.body.run.pendingDraft.length, 0, 'missed stop must NOT offer a 3-perk draft');
        observedMissNoDraft = true;
      }
    }
    assert.equal(observedMissNoDraft, true, 'verified missed stop suppresses perk draft');
    console.log('✓ R3-H4-005 Caper stopsCleared tracking, cashout gate, missed-draft suppression & busted City Handoff gate');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 4. R3-H4-003: Extracted on-chain deed renown unblocked + cross-deed spoofing
  //    blocked + sold deed never inherits seller renown
  // ══════════════════════════════════════════════════════════════════════════
  {
    const today = dayOf();
    const orig = await mk('F5 DeedOrig', { omr: 5000 });
    const origWallet = '0x5550100000000000000000000000000000000001';
    await pool.query('UPDATE account_persistent SET wallet_address=$2 WHERE account_id=$1', [orig.accountId, origWallet]);
    await pool.query(
      "INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1,$2,'crime',200),($1,$2,'jump',20),($1,$2,'heist',5)",
      [orig.accountId, today],
    );
    // Real extracted deed stored under 'onchain:55501' with 20 renown rows on 'onchain:55501' and 0 under orig.accountId
    await pool.query(
      `INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account, onchain_owner)
       VALUES ('onchain:55501', 'F5 OnChain Ave', 'f5 onchain ave', 'neon', '55501', $1, $2)`,
      [orig.accountId, origWallet],
    );
    for (let i = 0; i < 20; i++) {
      await pool.query("INSERT INTO street_deed_history (account_id, kind, detail) VALUES ('onchain:55501', 'claim', 'earned pre-extract')");
    }
    const upgOrig = await call('POST', '/v1/deeds/upgrade', { token: orig.token, body: { deedName: 'F5 OnChain Ave', expectedLevel: 0 } });
    assert.equal(upgOrig.code, 200, `extracted deed held by original extractor upgrades cleanly: ${JSON.stringify(upgOrig.body)}`);
    assert.equal(upgOrig.body.level, 1);

    // Cross-deed spoofing blocked: 0-renown extracted deed 'onchain:55502' cannot borrow renown from extractor's new off-chain deed
    const spoofer = await mk('F5 DeedSpoof', { omr: 5000 });
    const spoofWallet = '0x5550200000000000000000000000000000000002';
    await pool.query('UPDATE account_persistent SET wallet_address=$2 WHERE account_id=$1', [spoofer.accountId, spoofWallet]);
    await pool.query(
      "INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1,$2,'crime',200),($1,$2,'jump',20),($1,$2,'heist',5)",
      [spoofer.accountId, today],
    );
    await pool.query(
      `INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account, onchain_owner)
       VALUES ('onchain:55502', 'F5 Zero OnChain', 'f5 zero onchain', 'neon', '55502', $1, $2)`,
      [spoofer.accountId, spoofWallet],
    );
    await pool.query(
      `INSERT INTO street_deeds (account_id, name, name_lc, district)
       VALUES ($1, 'F5 OffChain Rich', 'f5 offchain rich', 'docks')`,
      [spoofer.accountId],
    );
    for (let i = 0; i < 30; i++) {
      await pool.query("INSERT INTO street_deed_history (account_id, kind, detail) VALUES ($1, 'claim', 'offchain renown')", [spoofer.accountId]);
    }
    const spoofTry = await call('POST', '/v1/deeds/upgrade', { token: spoofer.token, body: { deedName: 'F5 Zero OnChain', expectedLevel: 0 } });
    assert.equal(spoofTry.code, 400);
    assert.equal(spoofTry.body.error, 'not_enough_renown', '0-renown on-chain deed cannot spoof unrelated off-chain deed renown');

    // Secondary buyer of sold on-chain deed cannot inherit pre-sale renown on 'onchain:55503'
    const seller = await mk('F5 DeedSeller', { omr: 1000 });
    const buyer = await mk('F5 DeedBuyer', { omr: 5000 });
    const buyerWallet = '0x5550300000000000000000000000000000000003';
    await pool.query('UPDATE account_persistent SET wallet_address=$2 WHERE account_id=$1', [buyer.accountId, buyerWallet]);
    await pool.query(
      "INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1,$2,'crime',200),($1,$2,'jump',20),($1,$2,'heist',5)",
      [buyer.accountId, today],
    );
    await pool.query(
      `INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account, onchain_owner)
       VALUES ('onchain:55503', 'F5 Sold Row', 'f5 sold row', 'neon', '55503', $1, $2)`,
      [seller.accountId, buyerWallet],
    );
    for (let i = 0; i < 30; i++) {
      await pool.query("INSERT INTO street_deed_history (account_id, kind, detail) VALUES ('onchain:55503', 'claim', 'seller renown')");
    }
    await pool.query("INSERT INTO street_deed_history (account_id, kind, detail) VALUES ('onchain:55503', 'sold', 'sold on-chain')");
    const buyerZero = await call('POST', '/v1/deeds/upgrade', { token: buyer.token, body: { deedName: 'F5 Sold Row', expectedLevel: 0 } });
    assert.equal(buyerZero.code, 400);
    assert.equal(buyerZero.body.error, 'not_enough_renown', 'secondary buyer cannot inherit seller pre-sale renown');

    // Post-sale renown earned AFTER the 'sold' event DOES qualify the secondary buyer
    for (let i = 0; i < DEED_UPGRADES[0].minRenown; i++) {
      await pool.query("INSERT INTO street_deed_history (account_id, kind, detail) VALUES ('onchain:55503', 'claim', 'post-sale renown')");
    }
    const buyerPost = await call('POST', '/v1/deeds/upgrade', { token: buyer.token, body: { deedName: 'F5 Sold Row', expectedLevel: 0 } });
    assert.equal(buyerPost.code, 200, `secondary buyer upgrades with post-sale renown: ${JSON.stringify(buyerPost.body)}`);
    assert.equal(buyerPost.body.level, 1);
    console.log('✓ R3-H4-003 On-chain deed renown unblocked, cross-deed spoofing blocked & sold-deed isolation preserved');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 5. R3-H4-004: Concurrent openWorldGraphOperation serialized (no 23505 500)
  // ══════════════════════════════════════════════════════════════════════════
  {
    const c1 = await mk('F5 OpRace1', { loc: 'docks', cash: 100_000, respect: 2500 });
    const c2 = await mk('F5 OpRace2', { loc: 'docks' });
    const gangRes = await call('POST', '/v1/gangs', { token: c1.token, body: { name: 'RaceFam', tag: 'RCF' } });
    assert.equal(gangRes.code, 200, JSON.stringify(gangRes.body));
    const gid = gangRes.body.gangId || gangRes.body.gang?.id || gangRes.body.id;
    assert.equal((await call('POST', `/v1/gangs/${gid}/join`, { token: c2.token, body: {} })).code, 200);

    // Trace locks during open to confirm gangs FOR UPDATE + pg_advisory_xact_lock execute before SELECT world_operations
    const origConnect = pool.connect.bind(pool);
    const seenLocks = [];
    pool.connect = async (...args) => {
      const client = await origConnect(...args);
      const origQ = client.query.bind(client);
      client.query = async (sql, params) => {
        const s = String(typeof sql === 'string' ? sql : sql?.text || '');
        if (/FROM gangs .*FOR UPDATE/i.test(s)) seenLocks.push('gang_lock');
        if (/pg_advisory_xact_lock/i.test(s)) seenLocks.push('advisory_lock');
        if (/FROM world_operations/i.test(s) && /FOR UPDATE/i.test(s)) seenLocks.push('op_lock');
        return origQ(sql, params);
      };
      return client;
    };
    let rA, rB;
    try {
      [rA, rB] = await Promise.all([
        call('POST', '/v1/worldgraph/operations/quiet-pier-run/open', { token: c1.token, body: { scope: 'family' } }),
        call('POST', '/v1/worldgraph/operations/quiet-pier-run/open', { token: c2.token, body: { scope: 'family' } }),
      ]);
    } finally {
      pool.connect = origConnect;
    }
    assert.equal(rA.code, 200, JSON.stringify(rA.body));
    assert.equal(rB.code, 200, JSON.stringify(rB.body));
    assert.equal(rA.body.operationId, rB.body.operationId, 'concurrent opens converge on the same live operationId');
    assert.ok(seenLocks.includes('gang_lock'), `locked gangs row FOR UPDATE: ${seenLocks}`);
    assert.ok(seenLocks.includes('advisory_lock'), `acquired advisory xact lock: ${seenLocks}`);
    assert.ok(seenLocks.indexOf('gang_lock') < seenLocks.indexOf('op_lock'), 'gang lock precedes world_operations check');

    // Simulated raw PG 23505 on INSERT maps cleanly to GameError('operation_already_open') (HTTP 400, never 500)
    const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [c1.id])).rows[0];
    const fakeClient = {
      query: async (sql, params) => {
        const s = String(typeof sql === 'string' ? sql : sql?.text || '');
        if (/INSERT INTO world_operations/i.test(s)) {
          const e = new Error('duplicate key value violates unique constraint "world_operation_identity"');
          e.code = '23505';
          throw e;
        }
        if (/FROM world_operations\s+WHERE crew_id=/i.test(s) && /status IN/i.test(s)) {
          return { rows: [], rowCount: 0 };
        }
        return pool.query(sql, params);
      },
    };
    await assert.rejects(
      () => openWorldGraphOperation(fakeClient, c1.accountId, chRow, 'quiet-pier-run', { scope: 'family' }),
      (err) => err?.code === 'operation_already_open',
      'PG 23505 maps cleanly to 400 operation_already_open instead of 500',
    );
    // Clean up op
    assert.equal((await call('POST', `/v1/worldgraph/operations/${rA.body.operationId}/cancel`, { token: c1.token, body: {} })).code, 200);
    console.log('✓ R3-H4-004 Concurrent openWorldGraphOperation serialized & 23505 handled cleanly');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 6. R3-H4-006: Hot-Loot market buy MAX_INVENTORY + auto-trim level-lock pity
  // ══════════════════════════════════════════════════════════════════════════
  {
    const seller = await mk('F5 HL Seller', { respect: lvlRespect(85), cash: 10_000 });
    const buyer = await mk('F5 HL BuyerL1', { respect: 0, cash: 500_000 });
    const sellerCh = (await pool.query('SELECT * FROM characters WHERE id=$1', [seller.id])).rows[0];
    const epicDef = hotLootItemOf('hl_bugatti_eb110');
    assert.ok(epicDef && epicDef.minLvl >= 80, 'hl_bugatti_eb110 is L80 Epic');

    // Buy up to MAX_INVENTORY (24) in batches (seller has MAX_LISTINGS_PER_CHAR=8 at a time)
    for (let i = 0; i < HOT_LOOT_CONFIG.MAX_INVENTORY; i++) {
      const item = await grantHotLootItem(pool, sellerCh, epicDef, { source: 'loud' });
      const listed = await call('POST', `/v1/hot-loot/${item.id}/list`, { token: seller.token, body: { priceCash: 500 } });
      assert.equal(listed.code, 200, `list #${i + 1}: ${JSON.stringify(listed.body)}`);
      const bought = await call('POST', `/v1/hot-loot/market/${listed.body.listingId}/buy`, { token: buyer.token, body: {} });
      assert.equal(bought.code, 200, `buy #${i + 1}: ${JSON.stringify(bought.body)}`);
    }

    // 25th market purchase MUST be blocked by MAX_INVENTORY
    const extraItem = await grantHotLootItem(pool, sellerCh, epicDef, { source: 'loud' });
    const extraList = await call('POST', `/v1/hot-loot/${extraItem.id}/list`, { token: seller.token, body: { priceCash: 500 } });
    assert.equal(extraList.code, 200);
    const overBuy = await call('POST', `/v1/hot-loot/market/${extraList.body.listingId}/buy`, { token: buyer.token, body: {} });
    assert.equal(overBuy.code, 400);
    assert.equal(overBuy.body.error, 'inventory_full', 'buyHotLootListing enforces MAX_INVENTORY');
    // Cancel seller's extra listing cleanly
    assert.equal((await call('POST', `/v1/hot-loot/market/${extraList.body.listingId}/cancel`, { token: seller.token, body: {} })).code, 200);

    // Trigger auto-trim by granting a Go Loud drop while buyer holds 24 market-bought L80 Epics
    await pool.query(
      `INSERT INTO character_tactical_state (actor_id, hot_loot_pity) VALUES ($1, 0)
       ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity = 0`,
      [buyer.id],
    );
    const buyerCh = (await pool.query('SELECT * FROM characters WHERE id=$1', [buyer.id])).rows[0];
    const dropRes = await grantHotLootItem(pool, buyerCh, hotLootItemOf('hl_switchblade'), { source: 'loud' });
    assert.ok(Array.isArray(dropRes.trimmed) && dropRes.trimmed.length >= 1, 'overflow auto-trimmed a market Epic');
    assert.equal(dropRes.trimmedPity, 0, 'auto-trim awards ZERO pity for level-locked market-bought Epic');
    const pityAfter = Number((await pool.query('SELECT hot_loot_pity FROM character_tactical_state WHERE actor_id=$1', [buyer.id])).rows[0]?.hot_loot_pity || 0);
    assert.equal(pityAfter, 0, 'buyer hot_loot_pity remains 0 after auto-trimming level-locked market gear');

    // Contrast: auto-trimming an eligible loud drop still awards normal pity
    const dropRes2 = await grantHotLootItem(pool, buyerCh, hotLootItemOf('hl_cufflinks'), { source: 'loud' });
    // hl_switchblade (common, source='loud') sorts ahead of epics and gets trimmed for +1 pity
    assert.ok(dropRes2.trimmed?.some((t) => t.itemId === 'hl_switchblade'), 'common loud item trimmed ahead of epics');
    assert.equal(dropRes2.trimmedPity, 1, 'eligible loud item auto-trim still awards +1 pity');
    console.log('✓ R3-H4-006 HotLoot buyHotLootListing MAX_INVENTORY cap + auto-trim level-lock pity block');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 7. R3-H4-007: Living Crew/Family Leader cancels op even when dead ancestor
  //    holds operation_escrow
  // ══════════════════════════════════════════════════════════════════════════
  {
    const boss = await mk('F5 EscBoss', { loc: 'docks', cash: 100_000, respect: 2500 });
    const opener = await mk('F5 EscOpener', { loc: 'docks' });
    const gRes = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'EscrowFam', tag: 'ESF' } });
    assert.equal(gRes.code, 200);
    const gid = gRes.body.gangId || gRes.body.gang?.id || gRes.body.id;
    assert.equal((await call('POST', `/v1/gangs/${gid}/join`, { token: opener.token, body: {} })).code, 200);

    const openRes = await call('POST', '/v1/worldgraph/operations/quiet-pier-run/open', {
      token: opener.token,
      body: { roleId: 'lookout', scope: 'family' },
    });
    assert.equal(openRes.code, 200, JSON.stringify(openRes.body));
    const opId = openRes.body.operationId;

    // Seed a dead Gen-1 ancestor of Boss holding an item in operation_escrow for this op
    const deadAncId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO characters (id, account_id, name, loc, alive, generation, season)
       VALUES ($1, $2, 'Dead Boss Gen1', 'docks', false, 1, (SELECT season FROM characters WHERE id=$3))`,
      [deadAncId, boss.accountId, boss.id],
    );
    const escItem = await mintItem(pool, { scope: 'account', id: boss.accountId }, 'item:precision_lock_tool');
    await pool.query(
      "UPDATE item_instances SET owner_scope='operation', owner_id=$2, state='escrowed' WHERE id=$1",
      [escItem.id, opId],
    );
    await pool.query(
      `INSERT INTO operation_escrow (item_id, operation_id, item_state, depositor_scope, depositor_id)
       VALUES ($1, $2, 'escrowed', 'character', $3)`,
      [escItem.id, opId, deadAncId],
    );

    // Living Family Boss MUST be authorized to cancel and recover the dead ancestor's escrowed item
    const cancelRes = await call('POST', `/v1/worldgraph/operations/${opId}/cancel`, { token: boss.token, body: {} });
    assert.equal(cancelRes.code, 200, `living Family Boss cancels op with dead ancestor escrow: ${JSON.stringify(cancelRes.body)}`);
    assert.equal(cancelRes.body.status, 'canceled');
    const released = (await pool.query('SELECT state, owner_scope, owner_id FROM item_instances WHERE id=$1', [escItem.id])).rows[0];
    assert.equal(released.state, 'active');
    assert.equal(released.owner_scope, 'account', 'dead ancestor item released safely to Boss account scope');
    assert.equal(released.owner_id, boss.accountId);
    console.log('✓ R3-H4-007 Living Family/Crew Leader cancels operation despite dead ancestor escrow');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 8. R3-H4-008 (items.ts half): wearItemDurability enforces optional minRequired
  // ══════════════════════════════════════════════════════════════════════════
  {
    const holder = await mk('F5 DurMin', { loc: 'foundry' });
    const acctTool = await mintItem(pool, { scope: 'account', id: holder.accountId }, 'item:precision_lock_tool', { initialDurability: 10 });
    const charTool = await mintItem(pool, { scope: 'character', id: holder.id }, 'item:precision_lock_tool', { initialDurability: 100 });

    // With minRequired=20, the 10-durability account tool is skipped so caller falls back to 100-durability char tool
    const tryAcct = await wearItemDurability(pool, { scope: 'account', id: holder.accountId }, 'item:precision_lock_tool', 20, 100, 20);
    assert.equal(tryAcct.worn, false, 'minRequired=20 skips 10-durability account tool');
    const acctRem = Number((await pool.query('SELECT remaining FROM item_durability_states WHERE item_id=$1', [acctTool.id])).rows[0].remaining);
    assert.equal(acctRem, 10, '10-durability account tool remained untouched');

    const tryChar = await wearItemDurability(pool, { scope: 'character', id: holder.id }, 'item:precision_lock_tool', 20, 100, 20);
    assert.equal(tryChar.worn, true);
    assert.equal(tryChar.remaining, 80, '100-durability character tool worn to 80');

    // Backwards compatibility: omitting minRequired still wears the 10-durability account tool to 0
    const compat = await wearItemDurability(pool, { scope: 'account', id: holder.accountId }, 'item:precision_lock_tool', 20);
    assert.equal(compat.worn, true);
    assert.equal(compat.remaining, 0);
    assert.ok(charTool.id);
    console.log('✓ R3-H4-008 (items.ts) wearItemDurability minRequired enforcement & backwards compat');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 9. R3-H4-009: home_prep_snap snapshots furnishings so updateHomeLayout
  //    cannot retroactively nerf or inflate an earned guest prep buff
  // ══════════════════════════════════════════════════════════════════════════
  {
    const host = await mk('F5 HomeHost', { loc: 'docks', respect: 5000 });
    const guest1 = await mk('F5 HomeGuest1', { loc: 'docks' });
    const guest2 = await mk('F5 HomeGuest2', { loc: 'docks' });
    const streetLc = 'f5 prep lane';
    await pool.query(
      `INSERT INTO street_deeds (account_id, name, name_lc, district, corner_at, home_authority_token)
       VALUES ($1, 'F5 Prep Lane', $2, 'docks', now(), $3)`,
      [host.accountId, streetLc, crypto.randomUUID()],
    );

    assert.equal((await call('POST', '/v1/city/home/activate', {
      token: host.token,
      body: { homeKey: streetLc, furnishings: ['cipher_desk', 'map_table'] },
    })).code, 200);
    const inv1 = await call('POST', '/v1/city/home/invitations', { token: host.token, body: { homeKey: streetLc, guestCharacterId: guest1.id } });
    assert.equal(inv1.code, 200);
    assert.equal((await call('POST', `/v1/city/home/invitations/${inv1.body.invitation?.id || inv1.body.id}/respond`, {
      token: guest1.token,
      body: { accept: true },
    })).code, 200);
    const hostAct = await call('POST', '/v1/city/home/host', { token: host.token, body: { homeKey: streetLc, puzzleId: 'evening-notebook' } });
    assert.equal(hostAct.code, 200);
    const actId = hostAct.body.activityId;
    assert.equal((await call('POST', `/v1/city/home/activities/${actId}/solve`, { token: guest1.token, body: { answer: 'cipher_desk' } })).code, 200);

    const g1Before = await activeHomePrepBuffOf(pool, guest1.id, guest1.accountId);
    assert.equal(g1Before.active, true);
    assert.equal(g1Before.heistOddsBonus, 0.06, 'earned buff includes map_table (+1%) -> 0.06');

    // Host removes map_table while keeping cipher_desk -> guest1 buff MUST stay 0.06!
    assert.equal((await call('POST', '/v1/city/home/layout', {
      token: host.token,
      body: { homeKey: streetLc, furnishings: ['cipher_desk', 'wall_safe'] },
    })).code, 200);
    const g1AfterRemove = await activeHomePrepBuffOf(pool, guest1.id, guest1.accountId);
    assert.equal(g1AfterRemove.heistOddsBonus, 0.06, 'removing map_table does NOT retroactively shrink guest1 buff');
    assert.ok(g1AfterRemove.furnishings.includes('map_table'), 'snapshotted furnishings preserved');

    // Symmetric check: guest2 solves WITHOUT map_table (0.05), then host adds map_table -> guest2 stays 0.05!
    const inv2 = await call('POST', '/v1/city/home/invitations', { token: host.token, body: { homeKey: streetLc, guestCharacterId: guest2.id } });
    assert.equal(inv2.code, 200);
    assert.equal((await call('POST', `/v1/city/home/invitations/${inv2.body.invitation?.id || inv2.body.id}/respond`, {
      token: guest2.token,
      body: { accept: true },
    })).code, 200);
    assert.equal((await call('POST', `/v1/city/home/activities/${actId}/solve`, { token: guest2.token, body: { answer: 'cipher_desk' } })).code, 200);
    const g2Before = await activeHomePrepBuffOf(pool, guest2.id, guest2.accountId);
    assert.equal(g2Before.heistOddsBonus, 0.05);

    assert.equal((await call('POST', '/v1/city/home/layout', {
      token: host.token,
      body: { homeKey: streetLc, furnishings: ['cipher_desk', 'map_table'] },
    })).code, 200);
    const g2AfterAdd = await activeHomePrepBuffOf(pool, guest2.id, guest2.accountId);
    assert.equal(g2AfterAdd.heistOddsBonus, 0.05, 'adding map_table later does NOT retroactively inflate guest2 buff');
    console.log('✓ R3-H4-009 home_prep_snap snapshots furnishings against post-solve updateHomeLayout');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 10. R3-H4-010: Hot-Loot editions burner scaling, dynamic desc & smugglercoat
  // ══════════════════════════════════════════════════════════════════════════
  {
    const editions = HOT_LOOT_CATALOG.filter((x) => String(x.id).includes('__'));
    assert.ok(editions.length >= 4000, `checked ${editions.length} edition items`);
    let strictlyWorse = 0;
    let staleDesc = 0;
    for (const ed of editions) {
      const baseId = String(ed.id).split('__')[0];
      const base = HOT_LOOT_BY_ID.get(baseId);
      assert.ok(base, `base exists for ${ed.id}`);
      const sameFx = JSON.stringify(ed.fx) === JSON.stringify(base.fx);
      if (sameFx && Number(ed.minLvl) > Number(base.minLvl)) strictlyWorse++;
      const d = String(ed.desc || '');
      if (ed.fx.muscle && !d.includes(`+${Math.round(ed.fx.muscle)} Muscle`)) staleDesc++;
      if (ed.fx.cunning && !d.includes(`+${Math.round(ed.fx.cunning)} Cunning`)) staleDesc++;
      if (ed.fx.speed && !d.includes(`+${Math.round(ed.fx.speed)} Speed`)) staleDesc++;
      if (ed.fx.cool && !d.includes(`-${Math.round(ed.fx.cool)} heat`)) staleDesc++;
      if (ed.fx.nerve && !d.includes(`+${Math.round(ed.fx.nerve)} nerve`)) staleDesc++;
      if (ed.fx.loudSuccessBonus && !d.includes(`+${Math.round(ed.fx.loudSuccessBonus * 100)}% Go Loud odds`)) staleDesc++;
      if (ed.fx.crimeSuccessBonus && !d.includes(`+${Math.round(ed.fx.crimeSuccessBonus * 100)}% crime odds`)) staleDesc++;
      if (ed.fx.heatMult && ed.fx.heatMult < 1 && !d.includes(`-${Math.round((1 - ed.fx.heatMult) * 100)}% heat`)) staleDesc++;
      if (ed.fx.jailMult && ed.fx.jailMult < 1 && !d.includes(`-${Math.round((1 - ed.fx.jailMult) * 100)}% jail`)) staleDesc++;
      if (ed.fx.crateMult && ed.fx.crateMult > 1 && !d.includes(`+${Math.round((ed.fx.crateMult - 1) * 100)}% crate odds`)) staleDesc++;
      if (ed.fx.repMult && ed.fx.repMult > 1 && !d.includes(`+${Math.round((ed.fx.repMult - 1) * 100)}% respect`)) staleDesc++;
    }
    assert.equal(strictlyWorse, 0, 'zero strictly-worse higher-minLvl edition clones');
    assert.equal(staleDesc, 0, 'zero stale edition descriptions across entire catalog');

    const alibiBase = hotLootItemOf('hl_alibistub');
    const alibiEmb = hotLootItemOf('hl_alibistub__embossed');
    assert.ok(alibiEmb.fx.cool > alibiBase.fx.cool && alibiEmb.fx.nerve > alibiBase.fx.nerve, 'burner edition scales cool & nerve');
    assert.equal(hotLootArchetypeOf(hotLootItemOf('hl_smugglercoat')), 'smuggler');
    for (const slug of ['midnight', 'cashmere', 'bespoke']) {
      assert.equal(
        hotLootArchetypeOf(hotLootItemOf(`hl_smugglercoat__${slug}`)),
        'smuggler',
        `hl_smugglercoat__${slug} classifies as smuggler`,
      );
    }
    console.log('✓ R3-H4-010 HotLoot editions: 0 strictly-worse clones, 0 stale descriptions, smugglercoat editions fixed');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 11. R3-H4-011: nextSlotLevel for L15-44 + Codex sub-L20 gating
  // ══════════════════════════════════════════════════════════════════════════
  {
    const p10 = await mk('F5 SlotL10', { respect: lvlRespect(10) });
    const p20 = await mk('F5 SlotL20', { respect: lvlRespect(20) });
    const p45 = await mk('F5 SlotL45', { respect: lvlRespect(45) });

    const b10 = await call('GET', '/v1/hot-loot', { token: p10.token });
    assert.equal(b10.body.slots.max, 1);
    assert.equal(b10.body.slots.nextSlotLevel, HOT_LOOT_CONFIG.SLOT2_MIN_LVL);

    const b20 = await call('GET', '/v1/hot-loot', { token: p20.token });
    assert.equal(b20.body.slots.max, 2);
    assert.equal(b20.body.slots.nextSlotLevel, HOT_LOOT_CONFIG.SLOT3_MIN_LVL, 'L20 reports nextSlotLevel=45');

    const b45 = await call('GET', '/v1/hot-loot', { token: p45.token });
    assert.equal(b45.body.slots.max, 3);
    assert.equal(b45.body.slots.nextSlotLevel, null, 'L45 reports nextSlotLevel=null');

    // Across 10 L10 players claiming Codex 25 (expiring Rare), EVERY granted gear is equippable at L10
    for (let i = 0; i < 10; i++) {
      const c10 = await mk(`F5 Codex10 ${i}`, { respect: lvlRespect(10) });
      for (const item of HOT_LOOT_CATALOG.slice(0, 26)) {
        await pool.query(
          "INSERT INTO collection_log (account_id, category, item_id) VALUES ($1, 'hotloot', $2) ON CONFLICT DO NOTHING",
          [c10.accountId, item.id],
        );
      }
      const claim = await call('POST', '/v1/hot-loot/codex/25/claim', { token: c10.token, body: {} });
      assert.equal(claim.code, 200, JSON.stringify(claim.body));
      const mainGear = claim.body.granted.find((g) => g.kind === 'gear');
      assert.ok(mainGear, 'Codex 25 grants Rare gear');
      const def = hotLootItemOf(mainGear.itemId);
      assert.ok(Number(def.minLvl || 1) <= 10, `L10 Codex 25 reward ${def.id} has minLvl=${def.minLvl} <= 10`);
      const eq = await call('POST', `/v1/hot-loot/${mainGear.id}/equip`, { token: c10.token, body: {} });
      assert.equal(eq.code, 200, `L10 equips Codex 25 reward immediately: ${JSON.stringify(eq.body)}`);
    }

    // Across 5 L15 players claiming Codex 50 (expiring Epic), EVERY granted gear is equippable at L15
    for (let i = 0; i < 5; i++) {
      const c15 = await mk(`F5 Codex15 ${i}`, { respect: lvlRespect(15) });
      for (const item of HOT_LOOT_CATALOG.slice(0, 52)) {
        await pool.query(
          "INSERT INTO collection_log (account_id, category, item_id) VALUES ($1, 'hotloot', $2) ON CONFLICT DO NOTHING",
          [c15.accountId, item.id],
        );
      }
      const claim = await call('POST', '/v1/hot-loot/codex/50/claim', { token: c15.token, body: {} });
      assert.equal(claim.code, 200, JSON.stringify(claim.body));
      const mainGear = claim.body.granted.find((g) => g.kind === 'gear');
      assert.ok(mainGear, 'Codex 50 grants Epic gear');
      const def = hotLootItemOf(mainGear.itemId);
      assert.ok(Number(def.minLvl || 1) <= 15, `L15 Codex 50 reward ${def.id} has minLvl=${def.minLvl} <= 15`);
      const eq = await call('POST', `/v1/hot-loot/${mainGear.id}/equip`, { token: c15.token, body: {} });
      assert.equal(eq.code, 200, `L15 equips Codex 50 reward immediately: ${JSON.stringify(eq.body)}`);
    }
    console.log('✓ R3-H4-011 nextSlotLevel L15-44=45 & Codex 25/50 sub-L20 equippability');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 12. R3-H4-012: repairDurableTool by templateId repairs worn Reinforced
  //     tool (105/125) even when holding pristine standard tool (100/100)
  // ══════════════════════════════════════════════════════════════════════════
  {
    const smith = await mk('F5 ToolSmith', { loc: 'foundry', cash: 50_000 });
    // Pristine standard tool (100/100, remaining=NULL) created FIRST
    const stdTool = await mintItem(pool, { scope: 'account', id: smith.accountId }, 'item:precision_lock_tool');
    // Worn Reinforced tool (105/125) created SECOND
    const reinfTool = await mintItem(pool, { scope: 'account', id: smith.accountId }, 'item:precision_lock_tool', { initialDurability: 125 });
    await pool.query(
      "INSERT INTO telemetry (id, account_id, event, props, at) VALUES ($1, $2, 'item_max_dur', $3, now())",
      [`item_max_dur:${reinfTool.id}`, smith.accountId, JSON.stringify({ maxDurability: 125 })],
    );
    await pool.query('UPDATE item_durability_states SET remaining=105 WHERE item_id=$1', [reinfTool.id]);
    await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'material:salvaged_steel', 5);
    await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'mat:wire', 5);

    // Repair by template ID MUST pick the worn Reinforced tool (105/125) instead of failing tool_full on stdTool (100/100)
    const rep = await call('POST', '/v1/worldgraph/items/item:precision_lock_tool/repair', { token: smith.token, body: {} });
    assert.equal(rep.code, 200, `repair by templateId repairs worn Reinforced tool: ${JSON.stringify(rep.body)}`);
    assert.equal(rep.body.receipt.tool.id, reinfTool.id);
    assert.equal(rep.body.receipt.tool.durabilityBefore, 105);
    assert.equal(rep.body.receipt.tool.durabilityAfter, 125);

    // Now that both stdTool (100/100) and reinfTool (125/125) are pristine, repairing again rejects with tool_full
    const repFull = await call('POST', '/v1/worldgraph/items/item:precision_lock_tool/repair', { token: smith.token, body: {} });
    assert.equal(repFull.code, 400);
    assert.equal(repFull.body.error, 'tool_full', 'all matching tools pristine -> tool_full');
    assert.ok(stdTool.id);
    console.log('✓ R3-H4-012 repairDurableTool by templateId selects worn Reinforced tool');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 13. §10.4 Zero-Drift Ledger Invariants
  // ══════════════════════════════════════════════════════════════════════════
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, true, `§10.4 ledger invariants failed: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);
  console.log('✓ §10.4 zero-drift ledger invariants OK');
  console.log('✅ audit-r3-f5 PASS (all 12 F5 findings + R3-H1-005 verified)');
} finally {
  await app.close();
}
