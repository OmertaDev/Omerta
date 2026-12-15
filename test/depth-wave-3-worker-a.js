// Depth Wave 3 Worker A verification suite:
//   1. Branching/evidence WorldGraph mysteries (neighborhood-initiation, district stories,
//      property-investigation docks -> neon -> foundry -> docks) + 6-district TIMED_CASE_ROTATION
//   2. Live WorldGraph Crew Operations ("The Quiet Pier Run" open, claim, private /role,
//      sequential plan->watch->execute->escape contribute, complete rewards, opener-only cancel + escrow)
//   3. Hardened steel Foundry recipes (reinforced durability 125) + keepsake bonuses helper
//   4. Deed Home storage (3 base / 6 with wall_safe, post-sale recovery), 6 furnishing bonuses
//      (including workbench crafting), host & guest puzzle solve rewards + decoupled city_drill_sharp_until
//   5. Black Market WorldGraph material trading (item_stacks escrow, 5% fee -> street_tax.pool, cancel)
//   6. Differentiated & stat-scaled City 1.5 PvE district drills + first daily win rewards & decoupled buff
//   7. Full §10.4 ledger & stack conservation invariants (drift 0)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { grantMaterial, mintItem } from '../src/items.ts';
import {
  DISTRICT_DRILLS,
  HOME_FURNISHING_BONUSES,
  TIMED_CASE_ROTATION,
  homeFurnishingBonusesOf,
  worldGraphKeepsakeBonusesOf,
} from '../src/worldgraph.ts';

const app = await buildServer();
const pool = app.pool;

async function req(method, url, token, payload, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const res = await app.inject({ method, url, headers, payload });
  let json = null;
  try { json = res.json(); } catch { json = null; }
  return { status: res.statusCode, json, body: res.body, headers: res.headers };
}

function wgReq(method, url, token, payload) {
  return req(method, url, token, payload, { 'idempotency-key': crypto.randomUUID() });
}

async function mkPlayer(name, { cash = 50000, respect = 0, loc = 'docks' } = {}) {
  const g = await req('POST', '/v1/auth/guest');
  assert.equal(g.status, 200, JSON.stringify(g.json));
  const token = g.json.token;
  const c = await req('POST', '/v1/character', token, { name });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  const me0 = await req('GET', '/v1/me', token);
  const ch = me0.json.character;
  if (cash > Number(ch.cash)) {
    const delta = cash - Number(ch.cash);
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [ch.id, delta]);
    await pool.query(
      `INSERT INTO transactions (id, character_id, currency, amount, reason)
       VALUES ($1, $2, 'cash', $3, 'mission:test_seed')`,
      [crypto.randomUUID(), ch.id, delta],
    );
  }
  if (respect > 0 || loc !== ch.loc) {
    await pool.query('UPDATE characters SET respect=$2, loc=$3 WHERE id=$1', [ch.id, respect, loc]);
  }
  const me = await req('GET', '/v1/me', token);
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [ch.id])).rows[0].account_id;
  return { token, ch: me.json.character, accountId };
}

async function moveLoc(chId, loc) {
  await pool.query('UPDATE characters SET loc=$2 WHERE id=$1', [chId, loc]);
}

try {
  // ── 1. All-6-District TIMED_CASE_ROTATION ─────────────────────────────────────────────────────
  assert.equal(TIMED_CASE_ROTATION.length, 6, 'TIMED_CASE_ROTATION expanded to 6 cases');
  const timedDistricts = new Set(TIMED_CASE_ROTATION.map((c) => c.district));
  for (const d of ['docks', 'neon', 'foundry', 'brick', 'canal', 'cathedral']) {
    assert.ok(timedDistricts.has(d), `TIMED_CASE_ROTATION covers district ${d}`);
  }

  // ── 2. Authored Branching/Evidence Mysteries ──────────────────────────────────────────────────
  const sleuth = await mkPlayer('W3A Sleuth', { cash: 60000, respect: 50000, loc: 'neon' });

  // 2a. neighborhood-initiation: listen vs ask branching, exclusion, evidence, requiresAny synthesis
  const nbStart = await wgReq('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/start', sleuth.token);
  assert.equal(nbStart.status, 200, JSON.stringify(nbStart.json));
  const tipNode = nbStart.json.nodes.find((n) => n.id === 'mystery:neighborhood-fixer');
  assert.ok(tipNode?.district === 'neon' && tipNode?.venueId && tipNode?.dialogue && tipNode?.prompt,
    'loadMysteryProjection emits district, venueId, dialogue, prompt');

  const nbTip = await wgReq('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/nodes/mystery:neighborhood-fixer/complete', sleuth.token, { interactionId: 'meet_neighborhood_fixer' });
  assert.equal(nbTip.status, 200, JSON.stringify(nbTip.json));
  const choiceNode = nbTip.json.nodes.find((n) => n.id === 'choice:neighborhood-approach');
  assert.equal(choiceNode?.type, 'choice');
  assert.equal(choiceNode?.options?.length, 2, 'choice node exposes both listen & ask options');

  const nbChoose = await wgReq('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/choices/choice:neighborhood-approach', sleuth.token, { optionId: 'listen', interactionId: 'choose_neighborhood_approach' });
  assert.equal(nbChoose.status, 200, JSON.stringify(nbChoose.json));
  assert.equal(nbChoose.json.op, 'worldgraph_mystery_choice');
  assert.equal(nbChoose.json.nodes.find((n) => n.id === 'mystery:neighborhood-ask')?.status, 'excluded', 'opposite branch excluded');

  // Cannot complete excluded branch
  const exclRes = await wgReq('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/nodes/mystery:neighborhood-ask/complete', sleuth.token, { interactionId: 'inspect_neighborhood_delivery' });
  assert.equal(exclRes.status, 400);
  assert.equal(exclRes.json.error, 'mystery_node_unavailable');

  // Complete listen -> grants evidence:neighborhood-timing -> synthesize (requiresAny) -> mints item:neighborhood_notebook
  const nbListen = await wgReq('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/nodes/mystery:neighborhood-listen/complete', sleuth.token, { interactionId: 'inspect_neighborhood_watch' });
  assert.equal(nbListen.status, 200, JSON.stringify(nbListen.json));
  const timingEv = nbListen.json.nodes.find((n) => n.id === 'evidence:neighborhood-timing');
  assert.equal(timingEv?.status, 'completed', 'evidence discovered & completed on listen');
  assert.ok(Array.isArray(timingEv?.privateEvidence) && timingEv.privateEvidence.length > 0, 'evidence node emits privateEvidence');

  const nbSynth = await wgReq('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/nodes/mystery:neighborhood-newsroom/complete', sleuth.token, { interactionId: 'publish_neighborhood_note' });
  assert.equal(nbSynth.status, 200, JSON.stringify(nbSynth.json));
  assert.equal(nbSynth.json.status, 'completed');

  const bonusesNotebookOnly = await worldGraphKeepsakeBonusesOf(pool, sleuth.accountId);
  assert.equal(bonusesNotebookOnly.hasNeighborhoodNotebook, true);
  assert.equal(bonusesNotebookOnly.hasBelladonnaArtifact, false);
  assert.ok(bonusesNotebookOnly.travelFareMult < 1, 'neighborhood_notebook reduces travel fare');
  assert.ok(bonusesNotebookOnly.hustleMult > 1, 'neighborhood_notebook boosts hustle payout');

  // 2b. District story branching: loud (+6 heat) & skill check (bruiser / pack_mule / fast_talker)
  await moveLoc(sleuth.ch.id, 'docks');
  const dockStart = await wgReq('POST', '/v1/worldgraph/mysteries/district-docks-story/start', sleuth.token);
  assert.equal(dockStart.status, 200, JSON.stringify(dockStart.json));
  const dockLead = await wgReq('POST', '/v1/worldgraph/mysteries/district-docks-story/nodes/mystery:district-docks-lead/complete', sleuth.token, { interactionId: 'district_docks_lead' });
  assert.equal(dockLead.status, 200, JSON.stringify(dockLead.json));
  const dockChoiceNode = dockLead.json.nodes.find((n) => n.id === 'choice:district-docks-approach');
  assert.ok(dockChoiceNode?.options?.some((o) => o.skillCheck?.alias === 'mule'), 'docks choice surfaces Pack Mule skillCheck');

  // Skill-gated option fails before learning pack_mule
  const noSkill = await wgReq('POST', '/v1/worldgraph/mysteries/district-docks-story/choices/choice:district-docks-approach', sleuth.token, { optionId: 'mule', interactionId: 'district_docks_approach' });
  assert.equal(noSkill.status, 400);
  assert.equal(noSkill.json.error, 'skill');

  // Loud option adds +6 heat and unlocks evidence
  const heatBefore = Number((await pool.query('SELECT heat FROM characters WHERE id=$1', [sleuth.ch.id])).rows[0].heat);
  const dockLoud = await wgReq('POST', '/v1/worldgraph/mysteries/district-docks-story/choices/choice:district-docks-approach', sleuth.token, { optionId: 'loud', interactionId: 'district_docks_approach' });
  assert.equal(dockLoud.status, 200, JSON.stringify(dockLoud.json));
  assert.equal(dockLoud.json.heatAdded, 6);
  const heatAfter = Number((await pool.query('SELECT heat FROM characters WHERE id=$1', [sleuth.ch.id])).rows[0].heat);
  assert.equal(heatAfter, Math.min(100, heatBefore + 6), 'loud branch applies +6 heat consequence');
  assert.equal(dockLoud.json.nodes.find((n) => n.id === 'evidence:district-docks-clue')?.status, 'completed');

  const dockClose = await wgReq('POST', '/v1/worldgraph/mysteries/district-docks-story/nodes/mystery:district-docks-close/complete', sleuth.token, { interactionId: 'district_docks_close' });
  assert.equal(dockClose.status, 200, JSON.stringify(dockClose.json));
  assert.equal(dockClose.json.status, 'completed');

  // Test skill-gated option succeeds when player holds the required skill (brick -> bruiser)
  await moveLoc(sleuth.ch.id, 'brick');
  await pool.query('INSERT INTO character_skills (character_id, skill_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [sleuth.ch.id, 'bruiser']);
  const bStart = await wgReq('POST', '/v1/worldgraph/mysteries/district-brick-story/start', sleuth.token);
  assert.equal(bStart.status, 200, JSON.stringify(bStart.json));
  await wgReq('POST', '/v1/worldgraph/mysteries/district-brick-story/nodes/mystery:district-brick-lead/complete', sleuth.token, { interactionId: 'district_brick_lead' });
  const bSkillChoice = await wgReq('POST', '/v1/worldgraph/mysteries/district-brick-story/choices/choice:district-brick-approach', sleuth.token, { optionId: 'bruiser', interactionId: 'district_brick_approach' });
  assert.equal(bSkillChoice.status, 200, JSON.stringify(bSkillChoice.json));
  assert.equal(bSkillChoice.json.choiceId, 'bruiser');

  // 2c. property-investigation spans docks -> neon -> foundry -> docks
  await moveLoc(sleuth.ch.id, 'docks');
  const pStart = await wgReq('POST', '/v1/worldgraph/mysteries/property-investigation/start', sleuth.token);
  assert.equal(pStart.status, 200, JSON.stringify(pStart.json));
  assert.equal((await wgReq('POST', '/v1/worldgraph/mysteries/property-investigation/nodes/mystery:property-briefing/complete', sleuth.token, { interactionId: 'property_briefing' })).status, 200);
  assert.equal((await wgReq('POST', '/v1/worldgraph/mysteries/property-investigation/nodes/mystery:property-ledger/complete', sleuth.token, { interactionId: 'property_inspect_ledger' })).status, 200);
  const pChoice = await wgReq('POST', '/v1/worldgraph/mysteries/property-investigation/choices/choice:property-approach', sleuth.token, { optionId: 'witness', interactionId: 'property_choose_approach' });
  assert.equal(pChoice.status, 200, JSON.stringify(pChoice.json));
  assert.equal(pChoice.json.nodes.find((n) => n.id === 'mystery:property-witness')?.district, 'neon', 'property-investigation witness step moves to neon');
  await moveLoc(sleuth.ch.id, 'neon');
  assert.equal((await wgReq('POST', '/v1/worldgraph/mysteries/property-investigation/nodes/mystery:property-witness/complete', sleuth.token, { interactionId: 'property_interview_witness' })).status, 200);
  const pAddr = await wgReq('POST', '/v1/worldgraph/mysteries/property-investigation/nodes/mystery:property-address/complete', sleuth.token, { interactionId: 'property_confirm_address' });
  assert.equal(pAddr.status, 200, JSON.stringify(pAddr.json));
  assert.equal(pAddr.json.nodes.find((n) => n.id === 'mystery:property-survey')?.district, 'foundry', 'property-investigation survey step moves to foundry');
  await moveLoc(sleuth.ch.id, 'foundry');
  assert.equal((await wgReq('POST', '/v1/worldgraph/mysteries/property-investigation/nodes/mystery:property-survey/complete', sleuth.token, { interactionId: 'property_inspect_survey' })).status, 200);
  assert.equal((await wgReq('POST', '/v1/worldgraph/mysteries/property-investigation/nodes/mystery:property-boundary/complete', sleuth.token, { interactionId: 'property_mark_boundary' })).status, 200);
  await moveLoc(sleuth.ch.id, 'docks');
  const pVerify = await wgReq('POST', '/v1/worldgraph/mysteries/property-investigation/nodes/mystery:property-verify-title/complete', sleuth.token, { interactionId: 'property_verify_title' });
  assert.equal(pVerify.status, 200, JSON.stringify(pVerify.json));
  assert.equal(pVerify.json.status, 'completed', 'property-investigation completes across docks -> neon -> foundry -> docks');

  // ── 3. Live WorldGraph Crew Operations ("The Quiet Pier Run") ─────────────────────────────────
  const op1 = await mkPlayer('W3A Lookout', { cash: 60000, respect: 0, loc: 'docks' });
  const op2 = await mkPlayer('W3A Dockhand', { cash: 60000, respect: 0, loc: 'docks' });
  const op3 = await mkPlayer('W3A Wheelman', { cash: 60000, respect: 0, loc: 'docks' });

  // Nonexistent IDs still return 404 operation_unavailable
  const missOp = await req('GET', '/v1/worldgraph/operations/nonexistent-op', op1.token);
  assert.equal(missOp.status, 404);
  assert.equal(missOp.json.error, 'operation_unavailable');
  const missRole = await req('GET', '/v1/worldgraph/operations/nonexistent-op/role', op1.token);
  assert.equal(missRole.status, 404);
  assert.equal(missRole.json.error, 'operation_unavailable');

  // Put all 3 players into the same Crew so they share the operation board
  const crewId = crypto.randomUUID();
  await pool.query('INSERT INTO crews (id, name, leader_account) VALUES ($1, $2, $3)', [crewId, 'Pier Syndicate', op1.accountId]);
  for (const p of [op1, op2, op3]) {
    await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1, $2, $3)', [crewId, p.accountId, p.ch.name]);
  }

  const opsList0 = await req('GET', '/v1/worldgraph/operations', op1.token);
  assert.equal(opsList0.status, 200, JSON.stringify(opsList0.json));
  assert.ok(opsList0.json.catalog?.some((c) => c.graphId === 'quiet-pier-run'), 'operations catalog advertises quiet-pier-run');

  const opened = await wgReq('POST', '/v1/worldgraph/operations/quiet-pier-run/open', op1.token, { roleId: 'lookout' });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  assert.equal(opened.json.op, 'worldgraph_op_open');
  const opId = opened.json.operationId;
  assert.equal(opened.json.operation.status, 'forming');

  const claim2 = await wgReq('POST', `/v1/worldgraph/operations/${opId}/roles/dockhand/claim`, op2.token, {});
  assert.equal(claim2.status, 200, JSON.stringify(claim2.json));
  assert.equal(claim2.json.op, 'worldgraph_op_claim_role');
  const claim3 = await wgReq('POST', `/v1/worldgraph/operations/${opId}/roles/wheelman/claim`, op3.token, {});
  assert.equal(claim3.status, 200, JSON.stringify(claim3.json));

  // Shared board MUST NEVER leak privateEvidence
  const shared = await req('GET', `/v1/worldgraph/operations/${opId}`, op1.token);
  assert.equal(shared.status, 200, JSON.stringify(shared.json));
  assert.ok(!JSON.stringify(shared.json).includes('privateEvidence'), 'shared operation board never leaks privateEvidence');

  // Each role's /role view returns only its own privateEvidence
  const role1 = await req('GET', `/v1/worldgraph/operations/${opId}/role`, op1.token);
  const role2 = await req('GET', `/v1/worldgraph/operations/${opId}/role`, op2.token);
  const role3 = await req('GET', `/v1/worldgraph/operations/${opId}/role`, op3.token);
  assert.equal(role1.status, 200);
  assert.equal(role2.status, 200);
  assert.equal(role3.status, 200);
  assert.equal(role1.json.role.roleId, 'lookout');
  assert.equal(role2.json.role.roleId, 'dockhand');
  assert.equal(role3.json.role.roleId, 'wheelman');
  assert.ok(role1.json.privateEvidence.length >= 2 && role2.json.privateEvidence.length >= 2 && role3.json.privateEvidence.length >= 2);
  assert.notDeepEqual(role1.json.privateEvidence, role2.json.privateEvidence);
  assert.notDeepEqual(role2.json.privateEvidence, role3.json.privateEvidence);

  // Out-of-order step contribution rejected
  const badOrder = await wgReq('POST', `/v1/worldgraph/operations/${opId}/steps/execute/contribute`, op2.token, {});
  assert.equal(badOrder.status, 400);
  assert.equal(badOrder.json.error, 'operation_step_locked');

  // Contribute plan -> watch -> execute -> escape
  const cPlan = await wgReq('POST', `/v1/worldgraph/operations/${opId}/steps/plan/contribute`, op1.token, {});
  assert.equal(cPlan.status, 200, JSON.stringify(cPlan.json));
  assert.equal(cPlan.json.op, 'worldgraph_op_contribute');
  assert.equal(cPlan.json.operation.status, 'active', 'first contribution transitions forming -> active');

  assert.equal((await wgReq('POST', `/v1/worldgraph/operations/${opId}/steps/watch/contribute`, op1.token, {})).status, 200);
  assert.equal((await wgReq('POST', `/v1/worldgraph/operations/${opId}/steps/execute/contribute`, op2.token, {})).status, 200);
  assert.equal((await wgReq('POST', `/v1/worldgraph/operations/${opId}/steps/escape/contribute`, op3.token, {})).status, 200);

  const repBefore = await Promise.all([op1, op2, op3].map(async (p) => Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [p.ch.id])).rows[0].respect)));
  const doneOp = await wgReq('POST', `/v1/worldgraph/operations/${opId}/complete`, op1.token, {});
  assert.equal(doneOp.status, 200, JSON.stringify(doneOp.json));
  assert.equal(doneOp.json.op, 'worldgraph_op_complete');
  assert.equal(doneOp.json.operation.status, 'completed');
  assert.equal(doneOp.json.rewards.length, 3, 'all 3 roles rewarded on completion');

  for (let i = 0; i < 3; i++) {
    const p = [op1, op2, op3][i];
    const repNow = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [p.ch.id])).rows[0].respect);
    assert.ok(repNow >= repBefore[i] + 150, `participant ${i + 1} gained +150 respect`);
    const inv = await req('GET', '/v1/worldgraph/inventory', p.token);
    assert.ok(inv.json.items.some((it) => it.templateId === 'item:quiet_pier_manifest'), `participant ${i + 1} received item:quiet_pier_manifest`);
  }

  // Second run: test opener-only cancel releasing escrowed item
  const opened2 = await wgReq('POST', '/v1/worldgraph/operations/quiet-pier-run/open', op1.token, {});
  assert.equal(opened2.status, 200, JSON.stringify(opened2.json));
  const opId2 = opened2.json.operationId;
  // Seed an escrowed item tied to opId2
  const escItem = await mintItem(pool, { scope: 'account', id: op1.accountId }, 'item:precision_lock_tool');
  await pool.query(`UPDATE item_instances SET owner_scope='operation', owner_id=$2, state='escrowed' WHERE id=$1`, [escItem.id, opId2]);
  await pool.query(
    `INSERT INTO operation_escrow (item_id, operation_id, depositor_scope, depositor_id)
     VALUES ($1, $2, 'account', $3)`,
    [escItem.id, opId2, op1.accountId],
  );
  // Non-opener cannot cancel
  const badCancel = await wgReq('POST', `/v1/worldgraph/operations/${opId2}/cancel`, op2.token, {});
  assert.equal(badCancel.status, 400);
  assert.equal(badCancel.json.error, 'operation_unavailable');
  // Opener cancels & releases escrowed item
  const goodCancel = await wgReq('POST', `/v1/worldgraph/operations/${opId2}/cancel`, op1.token, {});
  assert.equal(goodCancel.status, 200, JSON.stringify(goodCancel.json));
  assert.equal(goodCancel.json.op, 'worldgraph_op_cancel');
  assert.equal(goodCancel.json.status, 'canceled');
  assert.equal(goodCancel.json.releasedItems?.length, 1);
  const escRowAfter = (await pool.query('SELECT state, owner_scope, owner_id FROM item_instances WHERE id=$1', [escItem.id])).rows[0];
  assert.equal(escRowAfter.state, 'active');
  assert.equal(escRowAfter.owner_scope, 'account');
  assert.equal(escRowAfter.owner_id, op1.accountId);

  // ── 4. Hardened Steel Foundry Recipes + Keepsake Bonuses ──────────────────────────────────────
  const smith = await mkPlayer('W3A Smith', { cash: 60000, respect: 0, loc: 'foundry' });
  await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'material:salvaged_steel', 2);
  await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'mat:wire', 1);

  const refineRes = await wgReq('POST', '/v1/worldgraph/recipes/recipe:refine_hardened_steel/craft', smith.token, {});
  assert.equal(refineRes.status, 200, JSON.stringify(refineRes.json));
  assert.equal(refineRes.json.op, 'worldgraph_craft');

  const forgeRes = await wgReq('POST', '/v1/worldgraph/recipes/recipe:reinforced_precision_lock_tool/craft', smith.token, {});
  assert.equal(forgeRes.status, 200, JSON.stringify(forgeRes.json));
  assert.equal(forgeRes.json.items.length, 1);
  const forgedId = forgeRes.json.items[0].id;
  assert.equal(forgeRes.json.items[0].durability, 125);
  const durRow = (await pool.query('SELECT remaining FROM item_durability_states WHERE item_id=$1', [forgedId])).rows[0];
  assert.equal(Number(durRow.remaining), 125, 'reinforced precision_lock_tool seeded with durability 125');

  // Verify worldGraphKeepsakeBonusesOf with Belladonna artifact + Notebook combined
  await mintItem(pool, { scope: 'account', id: sleuth.accountId }, 'item:belladonna_artifact');
  const bonusesBoth = await worldGraphKeepsakeBonusesOf(pool, sleuth.accountId);
  assert.equal(bonusesBoth.hasBelladonnaArtifact, true);
  assert.equal(bonusesBoth.hasNeighborhoodNotebook, true);
  assert.ok(bonusesBoth.respectMult > 1);
  assert.ok(bonusesBoth.extraHotLootPity >= 1);
  assert.ok(bonusesBoth.travelFareMult < 1);
  assert.ok(bonusesBoth.hustleMult > 1);

  // ── 5. Deed Home Storage, 6 Furnishings, Workbench Crafting & Host Rewards ────────────────────
  const host = await mkPlayer('W3A Host', { cash: 100000, respect: 0, loc: 'docks' });
  const guest = await mkPlayer('W3A Guest', { cash: 50000, respect: 0, loc: 'docks' });

  // Seed canonical deed for host in docks
  const deedName = 'Pier Nine Loft';
  const deedKey = deedName.toLowerCase();
  await pool.query(
    `INSERT INTO street_deeds (name, name_lc, district, account_id, claimed_at)
     VALUES ($1, $2, 'docks', $3, now())`,
    [deedName, deedKey, host.accountId],
  );
  const actHome = await req('POST', '/v1/city/home/activate', host.token, {
    furnishings: ['cipher_desk', 'workbench', 'liquor_cabinet'],
  });
  assert.equal(actHome.status, 200, JSON.stringify(actHome.json));

  const interior1 = await req('GET', '/v1/city/home/interior', host.token);
  assert.equal(interior1.status, 200);
  assert.equal(interior1.json.catalog.furnishingDetails.length, 6, 'all 6 furnishings have bonus metadata');
  assert.equal(Object.keys(HOME_FURNISHING_BONUSES).length, 6);
  assert.equal(interior1.json.room.storageCapacity, 3, 'base storage capacity is 3 without wall_safe');
  assert.equal(interior1.json.room.bonuses.crimePuzzleClarityBonus, 0.02);
  assert.equal(interior1.json.room.bonuses.homeWorkbenchUnlocked, true);
  assert.equal(interior1.json.room.bonuses.guestSolveEnergyBonus, 4);

  // Home workbench allows crafting a Foundry recipe while standing in docks!
  await grantMaterial(pool, { scope: 'account', id: host.accountId }, 'material:salvaged_steel', 2);
  const wbRecipes = await req('GET', '/v1/worldgraph/recipes', host.token);
  assert.ok(wbRecipes.json.recipes.find((r) => r.id === 'recipe:refine_hardened_steel')?.homeWorkbench === true, 'workbench tags home crafting');
  const wbCraft = await wgReq('POST', '/v1/worldgraph/recipes/recipe:refine_hardened_steel/craft', host.token, {});
  assert.equal(wbCraft.status, 200, JSON.stringify(wbCraft.json));
  assert.equal(wbCraft.json.craftedAtHomeWorkbench, true);

  // Store 3 items (fills base capacity 3), 4th fails with home_storage_full
  const homeItems = [];
  for (let i = 0; i < 4; i++) {
    homeItems.push(await mintItem(pool, { scope: 'account', id: host.accountId }, 'item:precision_lock_tool'));
  }
  for (let i = 0; i < 3; i++) {
    const st = await req('POST', '/v1/city/home/store', host.token, { itemId: homeItems[i].id });
    assert.equal(st.status, 200, JSON.stringify(st.json));
    assert.equal(st.json.op, 'city_home_store');
    assert.equal(st.json.storedCount, i + 1);
  }
  const stFull = await req('POST', '/v1/city/home/store', host.token, { itemId: homeItems[3].id });
  assert.equal(stFull.status, 400);
  assert.equal(stFull.json.error, 'home_storage_full');

  // Place wall_safe + map_table + trophy_case -> capacity expands to 6, 4th item stores cleanly
  const layoutUpd = await req('POST', '/v1/city/home/layout', host.token, {
    furnishings: ['cipher_desk', 'workbench', 'wall_safe', 'liquor_cabinet', 'map_table', 'trophy_case'],
  });
  assert.equal(layoutUpd.status, 200, JSON.stringify(layoutUpd.json));
  const hostBonuses = await homeFurnishingBonusesOf(pool, host.accountId);
  assert.equal(hostBonuses.storageCapacity, 6);
  assert.equal(hostBonuses.heistPrepBonus, 0.01);
  assert.equal(hostBonuses.solveRespectBonus, 25);

  const st4 = await req('POST', '/v1/city/home/store', host.token, { itemId: homeItems[3].id });
  assert.equal(st4.status, 200, JSON.stringify(st4.json));
  assert.equal(st4.json.storageCapacity, 6);
  assert.equal(st4.json.storedCount, 4);

  // Recovery lists all 4 stored items
  const rec0 = await req('GET', '/v1/city/home/recovery', host.token);
  assert.equal(rec0.status, 200);
  assert.equal(rec0.json.archivedCount, 4);

  // Host puzzle, invite guest, guest accepts & solves -> host & guest bonuses + decoupled buff!
  const hosted = await req('POST', '/v1/city/home/host', host.token, { puzzleId: 'evening-notebook' });
  assert.equal(hosted.status, 200, JSON.stringify(hosted.json));
  const invOut = await req('POST', '/v1/city/home/invitations', host.token, { guestCharacterId: guest.ch.id });
  assert.equal(invOut.status, 200, JSON.stringify(invOut.json));
  const invAcc = await req('POST', `/v1/city/home/invitations/${invOut.json.id}/respond`, guest.token, { accept: true });
  assert.equal(invAcc.status, 200, JSON.stringify(invAcc.json));

  // Seed guest nerve=1, energy=10, and a distinct regimen drill_sharp_until; seed host energy=10
  const sentinelSharp = '2030-06-15T12:00:00.000Z';
  await pool.query('UPDATE characters SET nerve=1, energy=10, drill_sharp_until=$2 WHERE id=$1', [guest.ch.id, sentinelSharp]);
  await pool.query('UPDATE characters SET energy=10 WHERE id=$1', [host.ch.id]);
  const hostRepBefore = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [host.ch.id])).rows[0].respect);
  const guestRepBefore = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [guest.ch.id])).rows[0].respect);

  const solved = await req('POST', `/v1/city/home/activities/${hosted.json.activityId}/solve`, guest.token, { answer: 'cipher_desk' });
  assert.equal(solved.status, 200, JSON.stringify(solved.json));
  assert.equal(solved.json.nerveGained, 4);
  assert.equal(solved.json.energyGained, 4, 'liquor_cabinet grants guest +4 energy');
  assert.equal(solved.json.respectGained, 25, 'trophy_case grants guest +25 respect');
  assert.equal(solved.json.hostReward?.respectGained, 65, 'host earns 40 base + 25 trophy_case respect');
  assert.equal(solved.json.hostReward?.energyGained, 6, 'host earns +6 energy');
  assert.equal(solved.json.hostReward?.hotLootPityAdded, 1, 'host earns +1 Hot Loot pity');

  const guestAfter = (await pool.query('SELECT respect, energy, drill_sharp_until, city_drill_sharp_until FROM characters WHERE id=$1', [guest.ch.id])).rows[0];
  assert.equal(Number(guestAfter.respect), guestRepBefore + 25);
  assert.equal(new Date(guestAfter.drill_sharp_until).toISOString(), sentinelSharp, 'home solve never overwrites regimen drill_sharp_until');
  assert.ok(guestAfter.city_drill_sharp_until !== null, 'home solve sets city_drill_sharp_until');

  const hostAfter = (await pool.query('SELECT respect, energy FROM characters WHERE id=$1', [host.ch.id])).rows[0];
  assert.equal(Number(hostAfter.respect), hostRepBefore + 65);
  assert.equal(Number(hostAfter.energy), 16);
  const hostNote = (await pool.query(
    `SELECT type, payload FROM notifications WHERE character_id=$1 AND type='home_puzzle_host_reward'`,
    [host.ch.id],
  )).rows[0];
  assert.ok(hostNote, 'host received home_puzzle_host_reward notification');

  // Guest interior shows map_table +1% heist prep bonus (0.06) while keeping crimeOddsBonus 0.05
  const guestInterior = await req('GET', '/v1/city/home/interior', guest.token);
  assert.equal(guestInterior.json.prepBuff?.crimeOddsBonus, 0.05);
  assert.equal(guestInterior.json.prepBuff?.heistOddsBonus, 0.06, 'map_table adds +1% heist prep');

  // Transfer deed away from host -> host can STILL retrieve stored item!
  await pool.query('UPDATE street_deeds SET account_id=$2 WHERE name_lc=$1', [deedKey, guest.accountId]);
  const retRes = await req('POST', '/v1/city/home/retrieve', host.token, { itemId: homeItems[0].id });
  assert.equal(retRes.status, 200, JSON.stringify(retRes.json));
  assert.equal(retRes.json.op, 'city_home_retrieve');
  assert.equal(retRes.json.item.state, 'active');
  assert.equal(retRes.json.storedCount, 3);

  // ── 6. Black Market WorldGraph Material Trading ───────────────────────────────────────────────
  const seller = await mkPlayer('W3A MatSeller', { cash: 20000, loc: 'foundry' });
  const buyer = await mkPlayer('W3A MatBuyer', { cash: 50000, loc: 'docks' });
  await grantMaterial(pool, { scope: 'account', id: seller.accountId }, 'mat:scrap_steel', 5);
  await grantMaterial(pool, { scope: 'account', id: seller.accountId }, 'material:hardened_steel', 2);

  // List & cancel -> escrow deducted and refunded cleanly
  const list1 = await req('POST', '/v1/market/wg/list', seller.token, { templateId: 'mat:scrap_steel', qty: 3, price: 2000 });
  assert.equal(list1.status, 200, JSON.stringify(list1.json));
  assert.equal(list1.json.op, 'market_wg_list');
  const sellerStackMid = Number((await pool.query(
    `SELECT quantity FROM item_stacks WHERE owner_scope='account' AND owner_id=$1 AND template_id='mat:scrap_steel'`,
    [seller.accountId],
  )).rows[0].quantity);
  assert.equal(sellerStackMid, 2, 'listing deducts qty into escrow');

  const wgBoard1 = await req('GET', '/v1/market/wg', buyer.token);
  assert.equal(wgBoard1.status, 200);
  assert.ok(wgBoard1.json.listings.some((l) => l.id === list1.json.id));
  const fullMarket = await req('GET', '/v1/market');
  assert.ok(fullMarket.json.materials.some((l) => l.id === list1.json.id), 'GET /v1/market surfaces materials');

  const cancel1 = await req('POST', `/v1/market/wg/${list1.json.id}/cancel`, seller.token, {});
  assert.equal(cancel1.status, 200, JSON.stringify(cancel1.json));
  assert.equal(cancel1.json.op, 'market_wg_cancel');
  const sellerStackAfterCancel = Number((await pool.query(
    `SELECT quantity FROM item_stacks WHERE owner_scope='account' AND owner_id=$1 AND template_id='mat:scrap_steel'`,
    [seller.accountId],
  )).rows[0].quantity);
  assert.equal(sellerStackAfterCancel, 5, 'cancel refunds full stack');

  // List & buy -> 5% fee goes to street_tax.pool, seller gets 95%, buyer gets stack
  const list2 = await req('POST', '/v1/market/wg/list', seller.token, { templateId: 'material:hardened_steel', qty: 2, price: 4000 });
  assert.equal(list2.status, 200, JSON.stringify(list2.json));
  const taxBefore = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
  const sellerCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [seller.ch.id])).rows[0].cash);
  const buyerCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [buyer.ch.id])).rows[0].cash);

  const buy2 = await req('POST', `/v1/market/wg/${list2.json.id}/buy`, buyer.token, {});
  assert.equal(buy2.status, 200, JSON.stringify(buy2.json));
  assert.equal(buy2.json.op, 'market_wg_buy');
  assert.equal(buy2.json.fee, 200, 'exact 5% fee on $4000 = $200');
  assert.equal(buy2.json.sellerNet, 3800);

  const taxAfter = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
  const sellerCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [seller.ch.id])).rows[0].cash);
  const buyerCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [buyer.ch.id])).rows[0].cash);
  assert.equal(taxAfter - taxBefore, 200, 'street_tax.pool received exact 5% fee');
  assert.equal(sellerCashAfter - sellerCashBefore, 3800);
  assert.equal(buyerCashBefore - buyerCashAfter, 4000);
  const buyerStack = Number((await pool.query(
    `SELECT quantity FROM item_stacks WHERE owner_scope='account' AND owner_id=$1 AND template_id='material:hardened_steel'`,
    [buyer.accountId],
  )).rows[0].quantity);
  assert.equal(buyerStack, 2, 'buyer received 2x hardened_steel');

  // ── 7. Differentiated & Scaled City 1.5 PvE District Drills + Decoupled Buff ──────────────────
  assert.equal(DISTRICT_DRILLS.length, 6);
  assert.equal(new Set(DISTRICT_DRILLS.map((d) => d.styleName)).size, 6, 'all 6 drills have distinct styleName');
  assert.equal(new Set(DISTRICT_DRILLS.map((d) => d.enemyHp)).size, 6, 'all 6 drills have distinct base enemyHp');

  const rookie = await mkPlayer('W3A Rookie', { cash: 10000, respect: 0, loc: 'foundry' });
  const veteran = await mkPlayer('W3A Veteran', { cash: 10000, respect: 80000, loc: 'foundry' });
  await pool.query('UPDATE characters SET muscle=90, cunning=80, speed=85 WHERE id=$1', [veteran.ch.id]);

  const rookieDrill = await req('POST', '/v1/city/encounters/start', rookie.token, { drillId: 'foundry-patrol' });
  const vetDrill = await req('POST', '/v1/city/encounters/start', veteran.token, { drillId: 'foundry-patrol' });
  assert.equal(rookieDrill.status, 200);
  assert.equal(vetDrill.status, 200);
  assert.equal(vetDrill.json.encounter.styleName, 'Iron Haymaker');
  assert.ok(vetDrill.json.encounter.player.maxHp > rookieDrill.json.encounter.player.maxHp, 'player drill HP scales with level + effectiveStat');
  assert.ok(vetDrill.json.encounter.player.strikeBonus > rookieDrill.json.encounter.player.strikeBonus, 'player strikeBonus scales with level + effectiveStat');
  assert.ok(vetDrill.json.encounter.enemy.maxHp > rookieDrill.json.encounter.enemy.maxHp, 'enemy drill HP scales smoothly');

  // Seed regimen drill_sharp_until on veteran and win the drill on first daily win
  const regimenSentinel = '2031-03-01T00:00:00.000Z';
  await pool.query('UPDATE characters SET drill_sharp_until=$2 WHERE id=$1', [veteran.ch.id, regimenSentinel]);
  const encId = vetDrill.json.encounter.id;
  const rawModel = JSON.parse((await pool.query('SELECT model_json FROM city_encounters WHERE id=$1', [encId])).rows[0].model_json);
  rawModel.enemyHp = 1;
  await pool.query('UPDATE city_encounters SET model_json=$2 WHERE id=$1', [encId, JSON.stringify(rawModel)]);

  const vetRepBefore = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [veteran.ch.id])).rows[0].respect);
  const winRes = await req('POST', `/v1/city/encounters/${encId}/act`, veteran.token, { move: 'strike' });
  assert.equal(winRes.status, 200, JSON.stringify(winRes.json));
  assert.equal(winRes.json.encounter.status, 'won');
  assert.equal(winRes.json.rewards?.respectGained, 40);
  assert.equal(winRes.json.rewards?.masteryTrack, 'fists');
  assert.equal(winRes.json.rewards?.masteryXp, 2);
  assert.equal(winRes.json.rewards?.material?.templateId, 'mat:scrap_steel');
  assert.equal(winRes.json.rewards?.material?.quantity, 1);
  assert.equal(winRes.json.rewards?.residentFavor, 1);
  assert.ok(winRes.json.rewards?.cityDrillSharpUntil);

  const vetAfter = (await pool.query('SELECT respect, drill_sharp_until, city_drill_sharp_until FROM characters WHERE id=$1', [veteran.ch.id])).rows[0];
  assert.ok(Number(vetAfter.respect) >= vetRepBefore + 40, 'veteran gained at least +40 respect on first daily drill win');
  assert.equal(new Date(vetAfter.drill_sharp_until).toISOString(), regimenSentinel, 'City 1.5 drill win NEVER overwrites regimen drill_sharp_until');
  assert.ok(vetAfter.city_drill_sharp_until !== null, 'City 1.5 drill win writes city_drill_sharp_until');

  const fistXp = Number((await pool.query(`SELECT xp FROM masteries WHERE character_id=$1 AND track_id='fists'`, [veteran.ch.id])).rows[0]?.xp || 0);
  assert.equal(fistXp, 2, 'first daily drill win awards +2 combat (fists) mastery XP');
  const vetMat = Number((await pool.query(
    `SELECT quantity FROM item_stacks WHERE owner_scope='account' AND owner_id=$1 AND template_id='mat:scrap_steel'`,
    [veteran.accountId],
  )).rows[0]?.quantity || 0);
  assert.equal(vetMat, 1, 'first daily drill win grants 1x district material');

  // ── 8. §10.4 Full Ledger & WorldGraph Stack Conservation Invariants ───────────────────────────
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failedChecks = inv.checks.filter((c) => !c.ok);
  assert.equal(inv.ok, true, `§10.4 invariant drift detected: ${JSON.stringify(failedChecks)}`);

  console.log('✅ Depth Wave 3 Worker A suite passed — mysteries, Quiet Pier Run, hardened_steel/keepsakes, Deed Home storage/furnishings/host rewards, Black Market WG materials, scaled City 1.5 drills, and §10.4 drift-0 verified.');
} finally {
  await app.close();
}
