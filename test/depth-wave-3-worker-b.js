// Depth Wave 3 Worker B verification suite:
//   1. UX case speakers (all 6 district stories + all 6 timed world cases), corkboard/case desk
//      projections (commits/consumes/evidence/graphId/operationId), questing nemesis + followupNamespace,
//      and §10.4-cash-neutral 1x/day +15 respect rewards on practice + workshop solves.
//   2. Combat decoupled city_drill_sharp_until (+8% each up to +14% jump def; +11%/+16% fire with
//      single-charge consumption) + game.ts keepsakeBonuses (view, travel, gainRespect, loud pity)
//      + L10+ fieldwork coach nudge.
//   3. Post-L30/L40 progression: ENDGAME_MILESTONES (L40..L125), BOOK Ch 7-9 de-duplication,
//      Mentor post-grad L25/L30 + family-recruit +100 respect bonus, People pairHistory actions,
//      City Map narrative/favor/keepsake/drill enrichment, and SYSTEMS === 40.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.PRIME_TIME_LIVE = 'off';
process.env.CLUE_DROP_P = '0';
process.env.FAT_ENVELOPE_P = '0';
process.env.MOD_KEY = 'wave3-worker-b-mod-key';

const { buildServer } = await import('./server-fixture.js');
const { runLedgerInvariants } = await import('../src/invariants.ts');
const { BOOK, ENDGAME_MILESTONES, MENTOR, MENTOR_GRADUATE_BONUS, ROAD_TO_30_MILESTONES, dayOf, endgameMilestonesOf } = await import('../src/rules.ts');
const { SYSTEMS } = await import('../src/engagement.ts');
const { gainRespect } = await import('../src/game.ts');

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, key = crypto.randomUUID(), headers = {} } = {}) => {
  const res = await app.inject({
    method,
    url,
    payload: body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method !== 'GET' ? { 'idempotency-key': key } : {}),
      ...headers,
    },
  });
  return { code: res.statusCode, body: res.json() };
};

const mk = async (name) => {
  const auth = await call('POST', '/v1/auth/guest');
  assert.equal(auth.code, 200, JSON.stringify(auth.body));
  const token = auth.body.token;
  const ch = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(ch.code, 200, JSON.stringify(ch.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, acct, name };
};

const seedCh = (id, sql) => pool.query(`UPDATE characters SET ${sql} WHERE id=$1`, [id]);
const uid = () => crypto.randomUUID();
const origRandom = Math.random;

try {
  // ── 0. SYSTEMS count pin ─────────────────────────────────────────────────────────────────────
  assert.equal(Object.keys(SYSTEMS).length, 40, 'SYSTEMS catalog must remain exactly 40 systems');

  // ── 1. UX CASE SPEAKERS (all 6 district stories + all 6 timed world cases) ──────────────────
  const alice = await mk('Detective Alice');
  const bob = await mk('Solver Bob');
  await seedCh(alice.id, "respect=2500, cash=200000, loc='docks', energy=100, nerve=80");
  await seedCh(bob.id, "respect=2500, cash=200000, loc='docks', energy=100, nerve=80");

  const expectedDistrictSpeakers = [
    ['docks', 'Irene Bell'],
    ['neon', 'Nico Bellini'],
    ['foundry', 'Marco Ferri'],
    ['brick', 'Sal Romano'],
    ['canal', 'Clara Voss'],
    ['cathedral', 'Father Anselm'],
  ];
  for (const [dist, speaker] of expectedDistrictSpeakers) {
    const graphId = `district-${dist}-story`;
    const det = await call('GET', `/v1/ux/investigations/${graphId}`, { token: alice.token });
    assert.equal(det.code, 200, `${graphId}: ${JSON.stringify(det.body)}`);
    assert.equal(det.body.nodes[0]?.speaker, speaker, `${graphId} maps to ${speaker}`);
    assert.notEqual(det.body.nodes[0]?.speaker, 'District Contact');

    const st = await call('GET', `/v1/ux/story/${graphId}`, { token: alice.token });
    assert.equal(st.code, 200);
    assert.equal(st.body.cast[0]?.name, speaker, `story ${graphId} cast names ${speaker}`);
  }

  // Verify all 6 timed world cases in the 6-slot rotation map to real DISTRICT_CONTACTS
  const baseSlot = Math.floor(Date.now() / (6 * 3600 * 1000)) - 6;
  const timedSpeakersSeen = new Set();
  for (let i = 0; i < 6; i++) {
    const slot = baseSlot + i;
    const det = await call('GET', `/v1/ux/investigations/timed-case-${slot}`, { token: alice.token });
    assert.equal(det.code, 200, `timed-case-${slot}: ${JSON.stringify(det.body)}`);
    const sp = det.body.nodes[0]?.speaker;
    assert.ok(sp && sp !== 'District Contact', `timed-case-${slot} has named speaker (got ${sp})`);
    timedSpeakersSeen.add(sp);
  }
  assert.equal(timedSpeakersSeen.size, 6, `all 6 timed rotation slots map to 6 distinct named contacts: ${[...timedSpeakersSeen].join(', ')}`);

  // ── 2. CORKBOARD PROJECTIONS (commits, consumes, evidence, graphId, operationId) ────────────
  await seedCh(alice.id, "loc='foundry'");
  const startBell = await call('POST', '/v1/worldgraph/mysteries/belladonna-demo/start', { token: alice.token, body: {} });
  assert.equal(startBell.code, 200, JSON.stringify(startBell.body));
  const instId = startBell.body.instanceId;
  assert.ok(instId, 'belladonna-demo instanceId issued');

  // Complete first step to discover second step (which requires mystery:belladonna-trace + item:precision_lock_tool)
  const step1 = await call('POST', '/v1/worldgraph/mysteries/belladonna-demo/nodes/mystery%3Abelladonna-trace/complete', {
    token: alice.token,
    body: { interactionId: 'inspect_belladonna_stamp' },
  });
  assert.equal(step1.code, 200, JSON.stringify(step1.body));

  // Seed a carried precision_lock_tool AND an escrowed item in operation_escrow + an active world_operation
  const toolId = uid();
  await pool.query(
    `INSERT INTO item_instances (id, template_id, owner_scope, owner_id, state)
     VALUES ($1, 'item:precision_lock_tool', 'character', $2, 'active')`,
    [toolId, alice.id],
  );
  const escItemId = uid();
  await pool.query(
    `INSERT INTO item_instances (id, template_id, owner_scope, owner_id, state)
     VALUES ($1, 'item:precision_lock_tool', 'operation', $2, 'escrowed')`,
    [escItemId, instId],
  );
  await pool.query(
    `INSERT INTO operation_escrow (item_id, owner_scope, operation_id, item_state, depositor_scope, depositor_id)
     VALUES ($1, 'operation', $2, 'escrowed', 'account', $3)`,
    [escItemId, instId, alice.acct],
  );
  const opId = uid();
  const crewId = uid();
  await pool.query("INSERT INTO crews (id, name, leader_account) VALUES ($1, 'Pier Watch', $2)", [crewId, alice.acct]);
  await pool.query("INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1, $2, $3)", [crewId, alice.acct, alice.name]);
  await pool.query(
    `INSERT INTO world_operations (id, graph_id, graph_version, operation_node_id, crew_id, opened_by_account_id, status, activated_at)
     VALUES ($1, 'belladonna-demo', 1, 'op:belladonna', $2, $3, 'active', now())`,
    [opId, crewId, alice.acct],
  );

  const bellDet = await call('GET', '/v1/ux/investigations/belladonna-demo', { token: alice.token });
  assert.equal(bellDet.code, 200);
  assert.equal(bellDet.body.instanceId, instId, 'investigationDetail exposes live instanceId');
  assert.equal(bellDet.body.operationId, opId, 'investigationDetail exposes live world_operations operationId');
  const lockNode = bellDet.body.nodes.find((n) => n.id === 'mystery:belladonna-lock');
  assert.ok(lockNode, 'revealed second node present');
  assert.ok(lockNode.evidence.includes('mystery:belladonna-trace'), 'revealed node links prerequisite evidence');
  assert.ok(lockNode.commits.includes('item:precision_lock_tool'), 'revealed node reflects escrowed commits');

  const itemsBoard = await call('GET', '/v1/ux/investigation-items', { token: alice.token });
  assert.equal(itemsBoard.code, 200);
  const escRow = itemsBoard.body.items.find((it) => it.id === escItemId);
  assert.ok(escRow, 'escrowed item surfaces in investigation-items');
  assert.equal(escRow.graphId, 'belladonna-demo', 'escrowed item links graphId');
  assert.equal(escRow.operationId, instId, 'escrowed item links operationId');
  const carriedRow = itemsBoard.body.items.find((it) => it.id === toolId);
  assert.ok(carriedRow, 'carried required tool surfaces in investigation-items');
  assert.equal(carriedRow.graphId, 'belladonna-demo', 'carried tool links active mystery graphId');
  assert.equal(carriedRow.operationId, instId, 'carried tool links active mystery operationId');

  // ── 3. QUESTING LEGACY (districtScenes.followupNamespace + nemesis) & DAILY +15 RESPECT ─────
  // Seed a completed docks story + rival event/vendetta from Bob against Alice
  await pool.query(
    `INSERT INTO mystery_instances (id, owner_scope, owner_id, authority_account_id, graph_id, graph_version, status, completed_at)
     VALUES ($1, 'character', $2, $3, 'property-investigation', 1, 'completed', now())`,
    [uid(), alice.id, alice.acct],
  );
  await pool.query(
    `INSERT INTO rival_events (id, victim_account, aggressor_account, kind, detail)
     VALUES ($1, $2, $3, 'jump', '{"secret":999}')`,
    [uid(), alice.acct, bob.acct],
  );
  await pool.query(
    `INSERT INTO vendettas (avenger_account, target_account, sworn, expires_at)
     VALUES ($1, $2, 'Old Joe', now() + interval '3 days')`,
    [alice.acct, bob.acct],
  );

  const qBoard = await call('GET', '/v1/questing', { token: alice.token });
  assert.equal(qBoard.code, 200);
  assert.ok(qBoard.body.districtScenes.length >= 1, 'districtScenes populated');
  assert.ok(qBoard.body.districtScenes[0].followupNamespace, 'districtScenes followupNamespace populated');
  assert.ok(qBoard.body.nemesis, 'nemesis populated from live vendetta/rival_events');
  assert.equal(qBoard.body.nemesis.name, bob.name, 'nemesis names live rival');
  assert.equal(qBoard.body.nemesis.vendetta, true, 'nemesis reflects active vendetta');
  assert.ok(qBoard.body.nemesis.followupNamespace, 'nemesis carries followupNamespace');
  assert.ok(!JSON.stringify(qBoard.body).includes(bob.acct), 'nemesis never leaks account UUID');

  // Questing Practice: +15 respect 1x/day, zero cash/ledger mutations
  const txBeforePractice = Number((await pool.query('SELECT COUNT(*) n FROM transactions')).rows[0].n);
  const repBeforePractice = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [alice.id])).rows[0].respect);
  const p1 = await call('POST', '/v1/questing/practice', {
    token: alice.token,
    body: { exerciseId: 'pier-manifest-check', ids: ['c2', 'c3'] },
  });
  assert.equal(p1.code, 200);
  assert.equal(p1.body.solved, true);
  assert.equal(p1.body.respectGained, 15, 'practice solve grants +15 respect once per day');
  const repAfterPractice1 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [alice.id])).rows[0].respect);
  assert.equal(repAfterPractice1 - repBeforePractice, 15);
  // Repeat same day -> 0 additional respect
  const p2 = await call('POST', '/v1/questing/practice', {
    token: alice.token,
    body: { exerciseId: 'pier-manifest-check', ids: ['c2', 'c3'] },
  });
  assert.equal(p2.code, 200);
  assert.equal(p2.body.solved, true);
  assert.equal(p2.body.respectGained, undefined, 'practice solve respect capped to 1x/day');
  assert.equal(Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [alice.id])).rows[0].respect), repAfterPractice1);

  // Community Mystery Workshop solve: +15 respect 1x/day, zero cash/ledger mutations
  const wsDraft1 = await call('POST', '/v1/quest-workshop', {
    token: alice.token,
    body: { title: 'Wave3 Case One', templateId: 'missing-ledger', sceneId: 'pier-nine', culpritId: 's-vito', clueIds: ['cl-night', 'cl-ink'] },
  });
  assert.equal(wsDraft1.code, 200);
  await call('POST', `/v1/quest-workshop/${wsDraft1.body.id}/publish`, { token: alice.token, body: {} });
  const wsDraft2 = await call('POST', '/v1/quest-workshop', {
    token: alice.token,
    body: { title: 'Wave3 Case Two', templateId: 'swapped-crate', sceneId: 'mill-three', culpritId: 's-bruno', clueIds: ['cl-day', 'cl-oil'] },
  });
  assert.equal(wsDraft2.code, 200);
  await call('POST', `/v1/quest-workshop/${wsDraft2.body.id}/publish`, { token: alice.token, body: {} });

  const bobRep0 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [bob.id])).rows[0].respect);
  const wsSolve1 = await call('POST', `/v1/quest-workshop/${wsDraft1.body.id}/solve`, {
    token: bob.token,
    body: { suspectId: 's-vito' },
  });
  assert.equal(wsSolve1.code, 200);
  assert.equal(wsSolve1.body.solved, true);
  assert.equal(wsSolve1.body.respectGained, 15, 'workshop solve grants +15 respect once per day');
  const bobRep1 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [bob.id])).rows[0].respect);
  assert.equal(bobRep1 - bobRep0, 15);
  const wsSolve2 = await call('POST', `/v1/quest-workshop/${wsDraft2.body.id}/solve`, {
    token: bob.token,
    body: { suspectId: 's-bruno' },
  });
  assert.equal(wsSolve2.code, 200);
  assert.equal(wsSolve2.body.solved, true);
  assert.equal(wsSolve2.body.respectGained, undefined, 'workshop solve respect capped to 1x/day');
  assert.equal(Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [bob.id])).rows[0].respect), bobRep1);
  assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM transactions')).rows[0].n), txBeforePractice, 'practice + workshop rewards are 100% §10.4-cash-neutral');

  // ── 4. COMBAT DECOUPLED city_drill_sharp_until ──────────────────────────────────────────────
  const shooter = await mk('Sharp Shooter');
  const target = await mk('Sharp Target');
  await seedCh(shooter.id, "respect=2500, energy=100, ammo=500, gun='argument', loc='docks', muscle=20, speed=20");
  await seedCh(target.id, "respect=2500, energy=100, cash=10000, loc='docks', muscle=20, speed=20");
  await pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1, 'argument') ON CONFLICT DO NOTHING", [shooter.id]);

  // Give target BOTH drill_sharp_until and city_drill_sharp_until -> jump breakdown shows both sharp modifiers
  await pool.query(
    `UPDATE characters SET drill_sharp_until = now() + interval '1 hour', city_drill_sharp_until = now() + interval '2 hours' WHERE id=$1`,
    [target.id],
  );
  // Make shooter know target
  await pool.query(
    `INSERT INTO contacts (owner_account, contact_account, how, met_at) VALUES ($1, $2, 'met', now()) ON CONFLICT DO NOTHING`,
    [shooter.acct, target.acct],
  );
  Math.random = () => 0.5;
  const jmp = await call('POST', `/v1/streets/${target.id}/jump`, { token: shooter.token, body: { intent: 'standard' } });
  assert.equal(jmp.code, 200, JSON.stringify(jmp.body));
  const jMods = jmp.body.breakdown?.modifiers || [];
  assert.ok(jMods.includes('defender_drill_sharp'), 'jump reads drill_sharp_until');
  assert.ok(jMods.includes('defender_city_drill_sharp'), 'jump reads city_drill_sharp_until');

  // Fire with BOTH active: drill_sharp_until expires sooner (1h) than city_drill_sharp_until (2h) ->
  // consumes ONLY drill_sharp_until and preserves city_drill_sharp_until intact!
  await seedCh(target.id, 'hosp_until=NULL, health=100');
  await pool.query(
    `UPDATE characters SET drill_sharp_until = now() + interval '1 hour', city_drill_sharp_until = now() + interval '2 hours' WHERE id=$1`,
    [shooter.id],
  );
  await pool.query(
    `INSERT INTO searches (hunter, target, started_at) VALUES ($1, $2, now() - interval '6 hours')
     ON CONFLICT (hunter) DO UPDATE SET target=$2, started_at=now() - interval '6 hours'`,
    [shooter.id, target.id],
  );
  Math.random = () => 0.1; // no jam
  const shot1 = await call('POST', `/v1/streets/${target.id}/fire`, { token: shooter.token, body: { rounds: 50 } });
  assert.equal(shot1.code, 200, JSON.stringify(shot1.body));
  const fMods = shot1.body.breakdown?.modifiers || [];
  assert.ok(fMods.includes('drill_sharp'), 'fire applies regimen drill_sharp');
  assert.ok(fMods.includes('city_drill_sharp'), 'fire applies city_drill_sharp');
  const postShot = (await pool.query('SELECT drill_sharp_until, city_drill_sharp_until FROM characters WHERE id=$1', [shooter.id])).rows[0];
  assert.equal(postShot.drill_sharp_until, null, 'fire consumed only the sooner-expiring drill_sharp_until');
  assert.ok(postShot.city_drill_sharp_until !== null, 'fire preserved city_drill_sharp_until intact');

  // ── 5. KEEPSAKE BONUSES IN game.ts & citymap.ts + FIELDWORK COACH ───────────────────────────
  const keeper = await mk('Keepsake Karl');
  await seedCh(keeper.id, "respect=2500, cash=50000, loc='docks', energy=100, nerve=80, cunning=120, speed=120, muscle=120");
  const meNoKeep = (await call('GET', '/v1/me', { token: keeper.token })).body.character;
  assert.equal(meNoKeep.keepsakeBonuses.hasBelladonnaArtifact, false);
  assert.equal(meNoKeep.keepsakeBonuses.hasNeighborhoodNotebook, false);
  const mapNoKeep = (await call('GET', '/v1/map', { token: keeper.token })).body;

  // Grant Belladonna Artifact + Neighborhood Notebook to account custody
  await pool.query(
    `INSERT INTO item_instances (id, template_id, owner_scope, owner_id, state)
     VALUES ($1, 'item:belladonna_artifact', 'account', $3, 'active'),
            ($2, 'item:neighborhood_notebook', 'account', $3, 'active')`,
    [uid(), uid(), keeper.acct],
  );
  const meKeep = (await call('GET', '/v1/me', { token: keeper.token })).body.character;
  assert.equal(meKeep.keepsakeBonuses.hasBelladonnaArtifact, true);
  assert.equal(meKeep.keepsakeBonuses.hasNeighborhoodNotebook, true);
  assert.equal(meKeep.keepsakeBonuses.respectMult, 1.05);
  assert.equal(meKeep.keepsakeBonuses.travelFareMult, 0.9);
  assert.equal(meKeep.keepsakeBonuses.extraHotLootPity, 1);

  // Travel fare 10% discount matches GET /v1/map travelFee
  const mapKeep = (await call('GET', '/v1/map', { token: keeper.token })).body;
  assert.ok(mapKeep.travelFee < mapNoKeep.travelFee, 'map travelFee reflects -10% Notebook discount');
  const trav = await call('POST', '/v1/travel/foundry', { token: keeper.token });
  assert.equal(trav.code, 200, JSON.stringify(trav.body));
  assert.equal(trav.body.cost, mapKeep.travelFee, 'POST /v1/travel fare matches discounted map travelFee');

  // gainRespect applies keepsake respectMult
  const mockCh = { respect: 1000, energy: 50, nerve: 20 };
  const gained = gainRespect({ owned: { keepsakeBonuses: meKeep.keepsakeBonuses }, acct: {} }, mockCh, 100);
  assert.equal(gained, 105, 'gainRespect applies keepsake respectMult (1.05x)');

  // doCrime Go Loud applies extraHotLootPity (+1 -> total +2 pity on miss)
  process.env.HOT_LOOT_DROP_P = '0';
  Math.random = () => 0.1;
  const loudMiss = await call('POST', '/v1/crimes/pick', { token: keeper.token, body: { approach: 'loud' } });
  assert.equal(loudMiss.code, 200, JSON.stringify(loudMiss.body));
  assert.equal(loudMiss.body.success, true);
  assert.equal(loudMiss.body.hotLootPity?.pity, 2, 'Belladonna artifact adds +1 extraHotLootPity on Go Loud (1 base + 1 keepsake = 2)');

  // Fieldwork coach nudge for L10+ character with no completed district story
  const coachChar = await mk('Midgame Marco');
  await seedCh(coachChar.id, "respect=1500, cash=500, bank=500, path='gun', lab='street', gta_at=now(), lc_crime=1, energy=0, mission_at=now() + interval '1 hour', will_business_kind='laundromat'");
  for (const t of ['ob_crime', 'ob_boost', 'ob_bank', 'ob_path']) {
    await call('POST', `/v1/onboard/${t}/claim`, { token: coachChar.token });
  }
  await pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1, 'pocket22')", [coachChar.id]);
  await pool.query("INSERT INTO character_skills (character_id, skill_id) VALUES ($1, 'bruiser')", [coachChar.id]);
  await pool.query("INSERT INTO masteries (character_id, track_id, xp) VALUES ($1, 'commerce', 5), ($1, 'gambling', 5)", [coachChar.id]);
  await pool.query("UPDATE account_persistent SET heists_pulled=1, boxing_wins=1, race_wins=1, minted=true WHERE account_id=$1", [coachChar.acct]);
  await pool.query("INSERT INTO businesses (id, character_id, kind, tier) VALUES ($1, $2, 'laundromat', 1)", [uid(), coachChar.id]);
  const cGangId = uid();
  await pool.query("INSERT INTO gangs (id, name, tag, treasury) VALUES ($1, 'Coach Crew', 'CCH', 10000)", [cGangId]);
  await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'boss')", [cGangId, coachChar.id]);
  const today = dayOf();
  await pool.query("INSERT INTO hustles (character_id, day, step, baseline) VALUES ($1, $2, 3, '{}')", [coachChar.id, today]);
  await pool.query("INSERT INTO npc_drills (character_id, day, npc) VALUES ($1, $2, 'doc'), ($1, $2, 'fixer')", [coachChar.id, today]);
  for (const lvlReq of [5, 10]) {
    await pool.query('INSERT INTO character_road_milestones (character_id, level_req) VALUES ($1, $2) ON CONFLICT DO NOTHING', [coachChar.id, lvlReq]);
  }
  const cMe1 = (await call('GET', '/v1/me', { token: coachChar.token })).body.character;
  assert.ok(
    cMe1.coachPlan.some((r) => r.tab === 'fieldwork'),
    `L10+ midgame char with no district story gets fieldwork coach nudge: ${JSON.stringify(cMe1.coachPlan)}`,
  );
  // Complete a district story -> fieldwork nudge clears
  await pool.query(
    `INSERT INTO mystery_instances (id, owner_scope, owner_id, authority_account_id, graph_id, graph_version, status, completed_at)
     VALUES ($1, 'character', $2, $3, 'district-docks-story', 1, 'completed', now())`,
    [uid(), coachChar.id, coachChar.acct],
  );
  const cMe2 = (await call('GET', '/v1/me', { token: coachChar.token })).body.character;
  assert.ok(!cMe2.coachPlan.some((r) => r.tab === 'fieldwork'), 'completing a district story clears the fieldwork coach nudge');

  // ── 6. ENDGAME_MILESTONES & BOOK CHAPTER 7-9 DE-DUPLICATION ─────────────────────────────────
  assert.equal(ROAD_TO_30_MILESTONES.length, 6, 'ROAD_TO_30_MILESTONES untouched');
  assert.deepEqual(ENDGAME_MILESTONES.map((m) => m.level), [40, 55, 70, 85, 100, 125]);
  assert.equal(endgameMilestonesOf(20).unlockedCount, 0);
  assert.equal(endgameMilestonesOf(40).currentTitle, 'The Heavyweight');
  assert.equal(endgameMilestonesOf(70).hotLootPityBonus, 1);
  assert.equal(endgameMilestonesOf(125).currentTitle, 'Don of the City');
  assert.equal(endgameMilestonesOf(125).hotLootPityBonus, 2);

  const rulesRes = await call('GET', '/v1/rules');
  assert.equal(rulesRes.code, 200);
  assert.equal(rulesRes.body.book.ENDGAME_MILESTONES.length, 6, '/v1/rules surfaces ENDGAME_MILESTONES');

  await seedCh(keeper.id, `respect=${10 * 70 * 70}`); // L71
  const l71Me = (await call('GET', '/v1/me', { token: keeper.token })).body.character;
  assert.equal(l71Me.endgameMilestones.currentTitle, 'The Architect');
  assert.equal(l71Me.endgameMilestones.hotLootPityBonus, 1);

  const ch7Goals = BOOK.CHAPTERS[6].milestones.flatMap((m) => m.missions.flatMap((x) => x.goals));
  const ch8Goals = BOOK.CHAPTERS[7].milestones.flatMap((m) => m.missions.flatMap((x) => x.goals));
  const ch9Goals = BOOK.CHAPTERS[8].milestones.flatMap((m) => m.missions.flatMap((x) => x.goals));
  assert.equal(ch7Goals.find((g) => g.id === 'g_mast_50')?.at, 35, 'Ch 7 mastery de-duplicated to L35');
  assert.equal(ch7Goals.find((g) => g.id === 'g_skill_10')?.at, 7, 'Ch 7 skills de-duplicated to 7');
  assert.equal(ch7Goals.find((g) => g.id === 'g_ladder_3')?.at, 2, 'Ch 7 ladder set to Rung 2');
  assert.equal(ch8Goals.find((g) => g.id === 'g_mast_75')?.at, 50, 'Ch 8 mastery stays L50');
  assert.equal(ch8Goals.find((g) => g.id === 'g_ladder_5')?.at, 3, 'Ch 8 ladder set to Rung 3');
  assert.equal(ch9Goals.find((g) => g.id === 'g_skill_15')?.at, 10, 'Ch 9 skills stays 10');
  assert.equal(ch9Goals.find((g) => g.id === 'g_ladder_7')?.at, 4, 'Ch 9 ladder stays Rung 4');

  // ── 7. MENTOR POST-GRAD L25/L30 + FAMILY RECRUIT +100 RESPECT BONUS ─────────────────────────
  assert.equal(MENTOR.MILESTONES.length, 4, 'pinned MENTOR.MILESTONES untouched');
  assert.equal(MENTOR_GRADUATE_BONUS.FAMILY_RECRUIT_RESPECT, 100);
  const mentor = await mk('Old Mentor');
  const protege = await mk('Rising Protege');
  await seedCh(mentor.id, 'respect=4000, cash=100000'); // L21
  await seedCh(protege.id, 'respect=160');              // L5
  await call('POST', '/v1/mentor/seeking', { token: protege.token, body: { on: true } });
  await call('POST', `/v1/mentor/offer/${protege.id}`, { token: mentor.token });
  await call('POST', `/v1/mentor/accept/${mentor.id}`, { token: protege.token });

  // Mentor founds a Family and protégé joins it
  const famRes = await call('POST', '/v1/gangs', { token: mentor.token, body: { name: 'Mentor House', tag: 'MNT' } });
  assert.equal(famRes.code, 200);
  const joinRes = await call('POST', `/v1/gangs/${famRes.body.gangId}/join`, { token: protege.token });
  assert.equal(joinRes.code, 200);

  const mBoardBefore = (await call('GET', '/v1/mentor', { token: mentor.token })).body;
  assert.equal(mBoardBefore.graduateBonus.familyRecruitRespect, 100);
  assert.equal(mBoardBefore.proteges[0].inMyFamilyOrCrew, true);
  assert.equal(mBoardBefore.proteges[0].recruitBonusClaimed, false);

  // Protégé reaches L30 and claims -> graduates (L20) + L25/L30 post-grad respect + mentor +100 family recruit respect!
  const mentorRep0 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [mentor.id])).rows[0].respect);
  await seedCh(protege.id, `respect=${10 * 29 * 29}`); // L30
  const claimAll = await call('POST', '/v1/mentor/claim', { token: protege.token });
  assert.equal(claimAll.code, 200, JSON.stringify(claimAll.body));
  assert.equal(claimAll.body.graduated, true);
  assert.deepEqual(claimAll.body.postGradMilestones, [25, 30]);
  assert.equal(claimAll.body.familyRecruitBonus?.respect, 100);
  assert.equal(claimAll.body.familyRecruitBonus?.scope, 'family');
  const mentorRep1 = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [mentor.id])).rows[0].respect);
  // Mentor got: 10*4 (kickback rep) + 50 + 100 (post-grad rep) + 100 (family recruit bonus) = +290 respect
  assert.equal(mentorRep1 - mentorRep0, 290, `mentor gained exact expected respect (got ${mentorRep1 - mentorRep0})`);
  // Re-claiming yields nothing (no double-pay)
  const claimDup = await call('POST', '/v1/mentor/claim', { token: protege.token });
  assert.equal(claimDup.body.error, 'nothing');

  // ── 8. PEOPLE pairHistory() ACTIONS METADATA ────────────────────────────────────────────────
  const bossA = await mk('Boss Alpha');
  const bossB = await mk('Boss Beta');
  await seedCh(bossA.id, 'respect=1000, cash=100000'); // L11
  await seedCh(bossB.id, 'respect=1000, cash=100000'); // L11
  const gA = (await call('POST', '/v1/gangs', { token: bossA.token, body: { name: 'Alpha Family', tag: 'ALP' } })).body.gangId;
  const gB = (await call('POST', '/v1/gangs', { token: bossB.token, body: { name: 'Beta Family', tag: 'BET' } })).body.gangId;
  await pool.query(
    "INSERT INTO contacts (owner_account, contact_account, how, met_at) VALUES ($1, $2, 'met', now())",
    [bossA.acct, bossB.acct],
  );
  const hist1 = await call('GET', `/v1/people/history/${bossB.id}`, { token: bossA.token });
  assert.equal(hist1.code, 200, JSON.stringify(hist1.body));
  assert.deepEqual(hist1.body.actions, {
    canPvp: true,
    canWire: true,
    canDuel: true,
    canPact: true,
    canAlliance: true,
    targetGangId: gB,
    targetGangName: 'Beta Family',
  });
  // Active pact disables canPact and canPvp while keeping canAlliance/canWire/canDuel
  const [gaSort, gbSort] = [gA, gB].sort();
  await pool.query(
    `INSERT INTO gang_relations (gang_a, gang_b, kind, proposed_by, accepted, until)
     VALUES ($1, $2, 'pact', $3, true, now() + interval '5 days')`,
    [gaSort, gbSort, gA],
  );
  const hist2 = await call('GET', `/v1/people/history/${bossB.id}`, { token: bossA.token });
  assert.equal(hist2.body.actions.canPact, false, 'active pact sets canPact=false');
  assert.equal(hist2.body.actions.canPvp, false, 'active pact sets canPvp=false');
  assert.equal(hist2.body.actions.canAlliance, true, 'active pact still allows upgrading to alliance');

  // ── 9. CITY MAP NARRATIVE / FAVOR / KEEPSAKE / DRILL ENRICHMENT ─────────────────────────────
  await pool.query(
    `INSERT INTO city_district_favors (owner_character_id, owner_generation, district, favor)
     VALUES ($1, 1, 'docks', 3)
     ON CONFLICT (owner_character_id, owner_generation, district) DO UPDATE SET favor=3`,
    [coachChar.id],
  );
  await pool.query(
    `INSERT INTO item_instances (id, template_id, owner_scope, owner_id, state)
     VALUES ($1, 'item:district_docks_keepsake', 'account', $2, 'active')`,
    [uid(), coachChar.acct],
  );
  await pool.query(
    `INSERT INTO account_daily_claims (account_id, day, scope, claim_id)
     VALUES ($1, $2, 'drill_favor', 'docks-patrol') ON CONFLICT DO NOTHING`,
    [coachChar.acct, today],
  );
  const mapBoard = (await call('GET', '/v1/map', { token: coachChar.token })).body;
  const docksTile = mapBoard.districts.find((d) => d.id === 'docks');
  const neonTile = mapBoard.districts.find((d) => d.id === 'neon');
  assert.equal(docksTile.storyCompleted, true, 'docks storyCompleted=true');
  assert.equal(docksTile.contactName, 'Irene Bell', 'docks contactName=Irene Bell');
  assert.equal(docksTile.contactFavor, 3, 'docks contactFavor=3');
  assert.equal(docksTile.hasKeepsake, true, 'docks hasKeepsake=true');
  assert.equal(docksTile.drillAvailable, false, 'docks drillAvailable=false after daily claim');
  assert.equal(neonTile.storyCompleted, false);
  assert.equal(neonTile.contactName, 'Nico Bellini');
  assert.equal(neonTile.contactFavor, 0);
  assert.equal(neonTile.hasKeepsake, false);
  assert.equal(neonTile.drillAvailable, true);
  assert.equal(mapBoard.worldGraphProgress.storiesCompleted, 1);
  assert.equal(mapBoard.worldGraphProgress.keepsakesOwned, 1);
  assert.equal(mapBoard.worldGraphProgress.innerCircleDistricts, 1);
  assert.equal(mapBoard.worldGraphProgress.drillsAvailableToday, 5);

  // ── 10. LEDGER INVARIANTS ───────────────────────────────────────────────────────────────────
  const inv = await runLedgerInvariants(pool, { alert: false });
  const vocab = inv.checks.find((c) => c.name === 'reason vocabulary');
  assert.equal(vocab.ok, true, `reason vocabulary clean: ${JSON.stringify(vocab.unknown || [])}`);

  console.log('✓ depth-wave-3-worker-b: ALL CHECKS PASSED');
} finally {
  Math.random = origRandom;
  delete process.env.HOT_LOOT_DROP_P;
  await app.close();
}
