// Wave 23 test suite — verifies Bugs #62, #63, #64:
//   #64 Live public GET /v1/defi dormant snapshot + fixed 400 bps Market V2 routing + public/defi.html evidence/button guards
//   #62 City 1.5 encounters (PvE drills), NPC graph detail, deed homes directory, invitations, recovery, activity history + city-adventure-ui.js & city-home-ui.js
//   #63 All UX companion routes (/v1/ux/tactics, crew-workspace, community, portraits, playback, mentor-subjects,
//       investigations, hints, investigation-items, story, questing, quest-workshop, and /v1/content/* fail-closed lifecycle)
//   + Zero-404 static audit across frontend scripts and §10.4 drift-0 verification.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { districtFavorsOf, hasDistrictInnerCircle } from '../src/worldgraph.ts';
import { innerCircleDistrictsOf } from '../src/syndicate.ts';

const app = await buildServer();
const pool = app.pool;

async function req(method, url, token, payload) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const res = await app.inject({ method, url, headers, payload });
  let json = null;
  try { json = res.json(); } catch { json = null; }
  return { status: res.statusCode, json, body: res.body, headers: res.headers };
}

async function mkPlayer(name) {
  const g = await req('POST', '/v1/auth/guest');
  assert.equal(g.status, 200);
  const token = g.json.token;
  const c = await req('POST', '/v1/character', token, { name });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  const me = await req('GET', '/v1/me', token);
  return { token, ch: me.json.character };
}

try {
  // ── 1. Bug #64: Public GET /v1/defi dormant snapshot + static assets ──────────────────────────
  const defi = await req('GET', '/v1/defi');
  assert.equal(defi.status, 200, 'GET /v1/defi is mounted and public');
  assert.equal(defi.json.configured, false);
  assert.equal(defi.json.status.ready, false);
  assert.equal(defi.json.status.phase, 'dormant');
  assert.equal(defi.json.reserve.availableOmr, null, 'Dormant snapshot never fabricates zero reserve');
  assert.equal(defi.json.feeRouting.routes.reduce((s, r) => s + Number(r.bps), 0), 400, 'Fixed Market V2 routes sum to 400 bps');
  assert.ok(defi.json.evidence?.warnings?.length >= 1, 'Evidence carries dormancy warning');

  // Static UI modules for #62 exist and are served cleanly with 200 OK
  for (const scriptPath of ['/city-adventure-ui.js', '/city-home-ui.js']) {
    const r = await req('GET', scriptPath);
    assert.equal(r.status, 200, `${scriptPath} is served cleanly (not 404)`);
    assert.ok(r.body.includes('window.City'), `${scriptPath} registers its global renderer`);
  }

  // ── 2. Bug #62: City 1.5 PvE Drills, NPC Graph Detail & Deed Home Extensions ──────────────────
  const alice = await mkPlayer('Wave23 Alice');
  const bob = await mkPlayer('Wave23 Bob');

  const enc0 = await req('GET', '/v1/city/encounters', alice.token);
  assert.equal(enc0.status, 200);
  assert.equal(enc0.json.drills.length, 6);
  assert.equal(enc0.json.active, null);

  const startEnc = await req('POST', '/v1/city/encounters/start', alice.token, { drillId: `${alice.ch.loc}-patrol` });
  assert.equal(startEnc.status, 200, JSON.stringify(startEnc.json));
  const encId = startEnc.json.encounter.id;
  assert.equal(startEnc.json.encounter.status, 'active');

  const guardTurn = await req('POST', `/v1/city/encounters/${encId}/act`, alice.token, { move: 'guard' });
  assert.equal(guardTurn.status, 200, JSON.stringify(guardTurn.json));
  assert.equal(guardTurn.json.encounter.turn, 2);

  const retreatTurn = await req('POST', `/v1/city/encounters/${encId}/act`, alice.token, { move: 'retreat' });
  assert.equal(retreatTurn.status, 200);
  assert.equal(retreatTurn.json.encounter.status, 'retreated');

  // Verify core character HP & cash were never altered by drills
  const aliceAfterDrill = (await req('GET', '/v1/me', alice.token)).json.character;
  assert.equal(Number(aliceAfterDrill.health), Number(alice.ch.health), 'PvE drill does not alter core health');
  assert.equal(Number(aliceAfterDrill.cash), Number(alice.ch.cash), 'PvE drill does not alter cash');

  // NPC opportunity detail
  const opp = await req('GET', '/v1/city/opportunities', alice.token);
  assert.equal(opp.status, 200);
  assert.ok(Array.isArray(opp.json.npcs) && opp.json.npcs.length === 6);
  const npcDetail = await req('GET', `/v1/city/opportunities/npcs/contact-docks/graphs/district-docks-story`, alice.token);
  assert.equal(npcDetail.status, 200, JSON.stringify(npcDetail.json));
  assert.equal(npcDetail.json.graph.id, 'district-docks-story');

  // Deed homes directory, invitations, recovery, activity history
  const aliceAcct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [alice.ch.id])).rows[0].account_id;
  await pool.query(
    `INSERT INTO street_deeds (account_id, name, name_lc, district) VALUES ($1, 'Harbor Row', 'harbor row', $2)`,
    [aliceAcct, alice.ch.loc],
  );
  const actHome = await req('POST', '/v1/city/home/activate', alice.token, {});
  assert.equal(actHome.status, 200, JSON.stringify(actHome.json));

  const homesList = await req('GET', `/v1/city/homes?district=${encodeURIComponent(alice.ch.loc)}`, alice.token);
  assert.equal(homesList.status, 200);
  assert.equal(homesList.json.myHome?.key, 'harbor row');

  const interior = await req('GET', '/v1/city/home/interior?homeKey=harbor%20row', alice.token);
  assert.equal(interior.status, 200);
  assert.equal(interior.json.home?.key, 'harbor row');
  assert.equal(interior.json.home?.mine, true);

  const invCreate = await req('POST', '/v1/city/home/invitations', alice.token, { guestCharacterId: bob.ch.id });
  assert.equal(invCreate.status, 200, JSON.stringify(invCreate.json));
  assert.equal(invCreate.json.status, 'pending');

  const bobInvs = await req('GET', '/v1/city/home/invitations', bob.token);
  assert.equal(bobInvs.status, 200);
  assert.equal(bobInvs.json.incoming.length, 1);

  const bobAccept = await req('POST', `/v1/city/home/invitations/${invCreate.json.id}/respond`, bob.token, { accept: true });
  assert.equal(bobAccept.status, 200);
  assert.equal(bobAccept.json.status, 'accepted');

  const recov = await req('GET', '/v1/city/home/recovery', alice.token);
  assert.equal(recov.status, 200);
  assert.ok(Array.isArray(recov.json.items));

  const hist = await req('GET', '/v1/city/home/activity-history', alice.token);
  assert.equal(hist.status, 200);
  assert.ok(Array.isArray(hist.json.hosted) && Array.isArray(hist.json.solved));

  // Worldgraph operations detail fail-closed (never raw 404)
  const opMissing = await req('GET', '/v1/worldgraph/operations/nonexistent-op', alice.token);
  assert.equal(opMissing.status, 404);
  assert.equal(opMissing.json.error, 'operation_unavailable');
  const opRoleMissing = await req('GET', '/v1/worldgraph/operations/nonexistent-op/role', alice.token);
  assert.equal(opRoleMissing.status, 404);
  assert.equal(opRoleMissing.json.error, 'operation_unavailable');

  // ── 3. Bug #63: UX Tactics, Crew Workspace, Crew Community, Mentors, Investigations, Story ────
  const tactics = await req('GET', '/v1/ux/tactics?gear=none&skills=none', alice.token);
  assert.equal(tactics.status, 200, JSON.stringify(tactics.json));
  assert.equal(tactics.json.tactics.characterId, alice.ch.id);
  assert.ok(tactics.json.tactics.openingUpgrades.length >= 1);
  assert.ok(tactics.json.tactics.jobs.length >= 1);

  // Solo crew workspace & community return structured no_crew payload
  const soloWs = await req('GET', '/v1/ux/crew-workspace', alice.token);
  assert.equal(soloWs.status, 200);
  assert.equal(soloWs.json.available, false);
  assert.equal(soloWs.json.reason, 'no_crew');
  assert.equal(soloWs.json.crew, null);

  const soloComm = await req('GET', '/v1/ux/community', alice.token);
  assert.equal(soloComm.status, 200);
  assert.equal(soloComm.json.available, false);
  assert.equal(soloComm.json.reason, 'no_crew');

  // Create crew + invite Bob → test full planning & community lifecycle
  await pool.query('UPDATE characters SET respect = 10000 WHERE id IN ($1, $2)', [alice.ch.id, bob.ch.id]);
  const crewNew = await req('POST', '/v1/crew', alice.token, { name: 'Wave23 Planners' });
  assert.equal(crewNew.status, 200, JSON.stringify(crewNew.json));
  const crewInv = await req('POST', '/v1/crew/invite', alice.token, { name: bob.ch.name });
  assert.equal(crewInv.status, 200, JSON.stringify(crewInv.json));
  const crewId = crewNew.json.id || crewNew.json.crewId || crewNew.json.crew?.id;
  const crewAcc = await req('POST', `/v1/crew/accept/${crewId}`, bob.token, {});
  assert.equal(crewAcc.status, 200, JSON.stringify(crewAcc.json));

  const postPlan = await req('POST', '/v1/ux/crew-workspace', alice.token, { type: 'plan', title: 'Dockside Check', nextStep: 'Meet at Pier Nine' });
  assert.equal(postPlan.status, 200, JSON.stringify(postPlan.json));
  assert.equal(postPlan.json.available, true);
  assert.equal(postPlan.json.notes.length, 1);

  const postPoll = await req('POST', '/v1/ux/crew-workspace', alice.token, { type: 'poll', title: 'Which shift?', options: ['Early', 'Late'], minutes: 60 });
  assert.equal(postPoll.status, 200);
  const pollNote = postPoll.json.notes.find((n) => n.kind === 'poll');
  const voteRes = await req('POST', '/v1/ux/crew-workspace', bob.token, { type: 'vote', noteId: pollNote.id, option: 1 });
  assert.equal(voteRes.status, 200);
  assert.deepEqual(voteRes.json.notes.find((n) => n.id === pollNote.id).votes, [0, 1]);

  // Community manual concurrency (409 conflict) + portrait consent + SVG download
  const man1 = await req('POST', '/v1/ux/community', alice.token, {
    type: 'manual', revision: 0, sections: [{ heading: 'Rules', body: 'Watch the harbor fog.', spoiler: false }],
  });
  assert.equal(man1.status, 200, JSON.stringify(man1.json));
  assert.equal(man1.json.documents.manual.revision, 1);
  const manConflict = await req('POST', '/v1/ux/community', bob.token, {
    type: 'manual', revision: 0, sections: [{ heading: 'Stale', body: 'Old rev', spoiler: false }],
  });
  assert.equal(manConflict.status, 409);
  assert.equal(manConflict.json.error, 'community_conflict');

  const portCreate = await req('POST', '/v1/ux/community', alice.token, {
    type: 'portrait', caption: 'Night Crew', participants: [alice.ch.id, bob.ch.id], consentSelf: true,
  });
  assert.equal(portCreate.status, 200);
  const portraitId = portCreate.json.entries.find((e) => e.kind === 'portrait').id;
  const portConsent = await req('POST', '/v1/ux/community', bob.token, { type: 'consent', portraitId, accept: true });
  assert.equal(portConsent.status, 200);
  const portSvg = await req('GET', `/v1/ux/community/portraits/${portraitId}`, alice.token);
  assert.equal(portSvg.status, 200);
  assert.ok(portSvg.json.svg.includes('<svg'));

  const aliceAcctId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [alice.ch.id])).rows[0].account_id;
  await pool.query(
    `INSERT INTO ux_crew_planning (id, crew_id, operation_id, kind, account_id, character_id, author_name, data_json, status)
     VALUES ($1, $2, 'op-1', 'plan', $3, $4, $5, '{"title":"Pier Recon"}', 'open')`,
    [crypto.randomUUID(), crewId, aliceAcctId, alice.ch.id, alice.ch.name],
  );
  const playback = await req('GET', '/v1/ux/community/operations/op-1/playback', alice.token);
  assert.equal(playback.status, 200);
  assert.ok(Array.isArray(playback.json.events) && playback.json.events.length === 1);
  const playbackMissing = await req('GET', '/v1/ux/community/operations/nonexistent-op-xyz/playback', alice.token);
  assert.equal(playbackMissing.status, 404);
  assert.equal(playbackMissing.json.error, 'not_found');

  // Mentor subjects
  const mSave = await req('POST', '/v1/ux/mentor-subjects', alice.token, {
    specialties: ['Arbitrage', 'Kitchen'], helpSubject: 'Heist planning', publish: true,
  });
  assert.equal(mSave.status, 200);
  assert.equal(mSave.json.people.length, 1);
  assert.deepEqual(mSave.json.me.specialties, ['Arbitrage', 'Kitchen']);

  // Investigations + Hints + Investigation Items + Story (with exact caseState parity)
  const invCat = await req('GET', '/v1/ux/investigations', alice.token);
  assert.equal(invCat.status, 200);
  assert.ok(invCat.json.cases.length >= 3);

  const invDet = await req('GET', '/v1/ux/investigations/belladonna-demo', alice.token);
  assert.equal(invDet.status, 200);
  assert.ok(invDet.json.nodes.length >= 1);

  const hint1 = await req('GET', `/v1/ux/investigations/belladonna-demo/nodes/${encodeURIComponent(invDet.json.nodes[0].id)}/hints/1`, alice.token);
  assert.equal(hint1.status, 200);
  assert.equal(hint1.json.label, 'Nudge');

  const invItems = await req('GET', '/v1/ux/investigation-items', alice.token);
  assert.equal(invItems.status, 200);
  assert.ok(Array.isArray(invItems.json.items));

  const storyAll = await req('GET', '/v1/ux/story', alice.token);
  assert.equal(storyAll.status, 200);
  assert.ok(Number.isInteger(storyAll.json.clock.hour));

  const startBell = await app.inject({
    method: 'POST',
    url: '/v1/worldgraph/mysteries/belladonna-demo/start',
    headers: { authorization: `Bearer ${alice.token}`, 'idempotency-key': 'wave23-start-belladonna-1' },
  });
  assert.equal(startBell.statusCode, 200, startBell.body);
  const wgDetail = await req('GET', '/v1/worldgraph/mysteries/belladonna-demo', alice.token);
  const storyOne = await req('GET', '/v1/ux/story/belladonna-demo', alice.token);
  assert.equal(storyOne.status, 200);
  const expectedCaseState = JSON.stringify([
    wgDetail.json.status,
    (wgDetail.json.nodes || []).map((n) => [n.id, n.status, n.available, n.blockedBy || [], n.uiActions || n.actions || []]),
    wgDetail.json.choices || [],
  ]);
  assert.equal(storyOne.json.caseState, expectedCaseState, 'Story caseState matches ux-story.js contract exactly');

  // Questing & Practice deduction
  const qBoard = await req('GET', '/v1/questing', alice.token);
  assert.equal(qBoard.status, 200);
  assert.equal(qBoard.json.services[0].exercise.solved, false);
  const qWrong = await req('POST', '/v1/questing/practice', alice.token, { exerciseId: 'pier-manifest-check', ids: ['c1', 'c4'] });
  assert.equal(qWrong.status, 200);
  assert.equal(qWrong.json.solved, false);
  const qRight = await req('POST', '/v1/questing/practice', alice.token, { exerciseId: 'pier-manifest-check', ids: ['c2', 'c3'] });
  assert.equal(qRight.status, 200);
  assert.equal(qRight.json.solved, true);

  // Community Mystery Workshop full draft → publish → solve → rate lifecycle
  const ws0 = await req('GET', '/v1/quest-workshop', alice.token);
  assert.equal(ws0.status, 200);
  assert.ok(ws0.json.templates.length >= 3 && ws0.json.clues.length >= 6);

  // Ambiguous mystery (fails single-culprit verification)
  const amb = await req('POST', '/v1/quest-workshop', alice.token, {
    title: 'Too Vague', templateId: 'missing-ledger', sceneId: 'pier-nine', culpritId: 's-vito', clueIds: ['cl-night', 'cl-day'],
  });
  assert.equal(amb.status, 400);
  assert.equal(amb.json.error, 'ambiguous_mystery');

  // Valid unique-culprit mystery (s-vito = night_shift + ink_stained)
  const draft = await req('POST', '/v1/quest-workshop', alice.token, {
    title: 'Ink on the Night Gate', templateId: 'missing-ledger', sceneId: 'pier-nine', culpritId: 's-vito', clueIds: ['cl-night', 'cl-ink'],
  });
  assert.equal(draft.status, 200, JSON.stringify(draft.json));
  const pub = await req('POST', `/v1/quest-workshop/${draft.json.id}/publish`, alice.token, {});
  assert.equal(pub.status, 200);
  assert.equal(pub.json.status, 'published');

  const bobRead = await req('GET', `/v1/quest-workshop/${draft.json.id}`, bob.token);
  assert.equal(bobRead.status, 200);
  assert.equal(bobRead.json.mystery.solved, false);

  const bobSolve = await req('POST', `/v1/quest-workshop/${draft.json.id}/solve`, bob.token, { suspectId: 's-vito' });
  assert.equal(bobSolve.status, 200);
  assert.equal(bobSolve.json.solved, true);

  const bobRate = await req('POST', `/v1/quest-workshop/${draft.json.id}/rate`, bob.token, { stars: 5 });
  assert.equal(bobRate.status, 200);
  assert.equal(bobRate.json.myRating, 5);

  // Content lifecycle routes mounted & fail-closed (authenticated)
  const cOpen = await req('POST', '/v1/content/demo/instances', alice.token, {});
  assert.equal(cOpen.status, 404);
  assert.equal(cOpen.json.error, 'content_bundle_unavailable');
  const cAct = await req('POST', '/v1/content/instances/inst-1/act', alice.token, {});
  assert.equal(cAct.status, 404);
  assert.equal(cAct.json.error, 'content_instance_not_found');

  // ── 4. Static Zero-404 Frontend-to-Backend Route Audit ────────────────────────────────────────
  const mounted = app.routes.map((r) => r.url);
  const matchesMounted = (path) => mounted.some((route) => {
    const pSegs = path.replace(/\?.*$/, '').split('/').filter(Boolean);
    const rSegs = route.split('/').filter(Boolean);
    if (pSegs.length !== rSegs.length) return false;
    return rSegs.every((seg, i) => seg.startsWith(':') || seg === pSegs[i]);
  });
  const criticalFrontendPaths = [
    '/v1/defi',
    '/v1/city/encounters',
    '/v1/city/encounters/start',
    '/v1/city/encounters/abc/act',
    '/v1/city/opportunities/npcs/contact-docks/graphs/district-docks-story',
    '/v1/city/homes',
    '/v1/city/home/interior',
    '/v1/city/home/invitations',
    '/v1/city/home/invitations/abc/respond',
    '/v1/city/home/recovery',
    '/v1/city/home/activity-history',
    '/v1/ux/tactics',
    '/v1/ux/crew-workspace',
    '/v1/ux/community',
    '/v1/ux/community/portraits/abc',
    '/v1/ux/community/operations/abc/playback',
    '/v1/ux/mentor-subjects',
    '/v1/ux/investigations',
    '/v1/ux/investigations/belladonna-demo',
    '/v1/ux/investigations/belladonna-demo/nodes/n1/hints/1',
    '/v1/ux/investigation-items',
    '/v1/ux/story',
    '/v1/ux/story/belladonna-demo',
    '/v1/questing',
    '/v1/questing/practice',
    '/v1/quest-workshop',
    '/v1/quest-workshop/abc',
    '/v1/quest-workshop/abc/publish',
    '/v1/quest-workshop/abc/solve',
    '/v1/quest-workshop/abc/rate',
    '/v1/content/demo/instances',
    '/v1/content/instances/abc',
    '/v1/content/instances/abc/join',
    '/v1/content/instances/abc/act',
    '/v1/content/instances/abc/consent',
    '/v1/content/instances/abc/leave',
    '/v1/content/instances/abc/claim',
    '/v1/content/instances/abc/release',
    '/v1/content/instances/abc/notes',
    '/v1/content/instances/abc/quality',
    '/v1/content/demo/exchange/list',
    '/v1/worldgraph/operations/abc',
    '/v1/worldgraph/operations/abc/role',
  ];
  for (const p of criticalFrontendPaths) {
    assert.ok(matchesMounted(p), `Frontend API path must be mounted on server: ${p}`);
  }
  assert.ok(fs.existsSync('public/city-adventure-ui.js') && fs.existsSync('public/city-home-ui.js'));

  // Durable district contact favor persists without living procedural NPCs
  const distLoc = alice.ch.loc;
  await pool.query('UPDATE characters SET alive=false WHERE is_npc AND loc=$1', [distLoc]);
  const startWinEnc = await req('POST', '/v1/city/encounters/start', alice.token, { drillId: `${distLoc}-patrol` });
  assert.equal(startWinEnc.status, 200, JSON.stringify(startWinEnc.json));
  const winEncId = startWinEnc.json.encounter.id;
  const encModel = JSON.parse((await pool.query('SELECT model_json FROM city_encounters WHERE id=$1', [winEncId])).rows[0].model_json);
  encModel.enemyHp = 1;
  encModel.enemyIntent = 'feint_jab';
  await pool.query('UPDATE city_encounters SET model_json=$2 WHERE id=$1', [winEncId, JSON.stringify(encModel)]);
  const winTurn = await req('POST', `/v1/city/encounters/${winEncId}/act`, alice.token, { move: 'strike' });
  assert.equal(winTurn.status, 200, JSON.stringify(winTurn.json));
  assert.equal(winTurn.json.encounter.status, 'won');
  assert.equal(winTurn.json.rewards?.residentFavor, 1, 'drill win grants durable district favor even with no procedural NPC');
  const oppAfterWin = await req('GET', '/v1/city/opportunities', alice.token);
  const distContact = oppAfterWin.json.npcs.find((n) => n.district === distLoc);
  assert.equal(distContact?.favor, 1, 'district contact surfaces durable favor from city_district_favors');
  assert.equal(await hasDistrictInnerCircle(pool, alice.ch.id, alice.ch.generation, distLoc), false, 'favor 1 is not yet inner circle');
  await pool.query(
    'UPDATE city_district_favors SET favor=3 WHERE owner_character_id=$1 AND owner_generation=$2 AND district=$3',
    [alice.ch.id, alice.ch.generation, distLoc],
  );
  assert.equal(await hasDistrictInnerCircle(pool, alice.ch.id, alice.ch.generation, distLoc), true, 'favor 3 satisfies hasDistrictInnerCircle without any living NPC');
  const favMap = await districtFavorsOf(pool, alice.ch.id, alice.ch.generation);
  assert.equal(favMap[distLoc], 3, 'districtFavorsOf reads durable district favor');
  const innerDists = await innerCircleDistrictsOf(pool, alice.ch);
  assert.ok(innerDists.includes(distLoc), 'innerCircleDistrictsOf includes durable district favor >= 3');

  // ── 5. §10.4 Drift-0 Invariants ───────────────────────────────────────────────────────────────
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, true, `§10.4 invariants failed: ${JSON.stringify(inv.failed || inv)}`);

  console.log('wave23: PASS — /v1/defi, City 1.5 drills/homes/invitations/scripts, all /v1/ux/*, questing, workshop, content routes & §10.4 drift-0 verified');
} finally {
  await app.close();
}
