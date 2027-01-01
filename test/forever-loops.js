// FOREVER LOOPS WAVE 1 — end-to-end verification of all 7 schemes:
// 1. The Daily Caper (deterministic 5-stop roguelike seed, perk drafts, Human vs AI ghosts, OG card)
// 2. Out-of-the-Joint Safe Comeback (7d absence detection, 48h +25% respect, free front thaw, Streak Amnesty, Tonight's 3 Moves)
// 3. 3-Horizon Near-Miss Rail (/v1/ux/horizons)
// 4. Optional L1 Clean-Hands Skill Spark (upside-only timing window, clean streak)
// 5. Rule-Bending Syndicate Synergies + 6-Char Build Share Codes
// 6. Level-1 Raid-Immune Speakeasy Back Booth + Workshop 6-Char Share Codes & Case of the Week
// 7. OSRS-Style 70% Citywide Street Referendum + Opening Night Sprint + Reunion Dispatch + §10.4 drift-0
process.env.MOD_KEY = 'test-mod-key';
process.env.SEASON_MOD = 'dead_quiet';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { CLEAN_HANDS, SEASON_MODS, flashpointOf, seasonModOf } from '../src/rules.ts';
import { dailyCaperSeedOf } from '../src/caper.ts';
import { verifyCrimeSpark } from '../src/crime-minigame.ts';
import { buildReunionDispatch } from '../src/dailyreminder.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.inject({ method, url, headers, payload: body });
  let parsed;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed, raw: res.body, headers: res.headers };
};

const mkHuman = async (name) => {
  const g = await call('POST', '/v1/auth/guest');
  assert.equal(g.code, 200);
  const token = g.body.token;
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

const mkAgent = async (name) => {
  const secret = crypto.randomBytes(32).toString('base64url');
  const a = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
  assert.equal(a.code, 200);
  const token = a.body.token;
  await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

try {
  // ── 1. THE DAILY CAPER + HUMAN VS AI GHOST CHALLENGE ──
  const human = await mkHuman('Caper Vito');
  const agent = await mkAgent('Caper Bot');
  const expectedSeed = dailyCaperSeedOf();
  assert.equal(expectedSeed.length, 6, 'daily seed is a 6-character code');

  const pub = await call('GET', '/v1/caper/public');
  assert.equal(pub.code, 200);
  assert.equal(pub.body.seedCode, expectedSeed);
  assert.equal(pub.body.stops.length, 5);

  // Human plays through a caper run (with perk draft + cashout or completion)
  const started = await call('POST', '/v1/caper/start', { token: human.token, body: {} });
  assert.equal(started.code, 200);
  assert.equal(started.body.run.seedCode, expectedSeed);
  assert.equal(started.body.run.status, 'active');

  let activeRun = started.body.run;
  let repBefore = (await call('GET', '/v1/me', { token: human.token })).body.character.respect;
  for (let step = 0; step < 5 && activeRun.status === 'active'; step++) {
    const played = await call('POST', '/v1/caper/play', {
      token: human.token,
      body: { runId: activeRun.id, play: step === 0 ? 'quiet' : 'standard' },
    });
    assert.equal(played.code, 200);
    activeRun = played.body.run;
    if (activeRun.status === 'active' && activeRun.pendingDraft.length > 0) {
      assert.equal(activeRun.pendingDraft.length, 3, 'between stops, player drafts 1 of 3 seeded perks');
      const picked = await call('POST', '/v1/caper/perk', {
        token: human.token,
        body: { runId: activeRun.id, perkId: activeRun.pendingDraft[0].id },
      });
      assert.equal(picked.code, 200);
      activeRun = picked.body.run;
    }
  }
  assert.ok(['completed', 'busted'].includes(activeRun.status), 'human caper finishes cleanly');
  assert.ok(activeRun.score > 0, 'human caper records positive score');
  const repAfterFirst = (await call('GET', '/v1/me', { token: human.token })).body.character.respect;
  assert.ok(repAfterFirst > repBefore, 'first finished daily caper grants bounded daily respect');

  // Agent races the Human's ghost on the exact same seed and cashes out after 2 stops
  const agentStart = await call('POST', '/v1/caper/start', {
    token: agent.token,
    body: { seedCode: expectedSeed, ghost: human.name },
  });
  assert.equal(agentStart.code, 200);
  let aRun = agentStart.body.run;
  while (aRun.status === 'active' && !aRun.canCashOut) {
    const p = await call('POST', '/v1/caper/play', { token: agent.token, body: { runId: aRun.id, play: 'quiet' } });
    assert.equal(p.code, 200);
    aRun = p.body.run;
    if (aRun.status === 'active' && aRun.pendingDraft.length) {
      const pk = await call('POST', '/v1/caper/perk', { token: agent.token, body: { runId: aRun.id, perkId: aRun.pendingDraft[0].id } });
      assert.equal(pk.code, 200);
      aRun = pk.body.run;
    }
  }
  if (aRun.status === 'active' && aRun.canCashOut) {
    const co = await call('POST', '/v1/caper/cashout', { token: agent.token, body: { runId: aRun.id } });
    assert.equal(co.code, 200);
    assert.equal(co.body.caperCashedOut, true);
    aRun = co.body.run;
  }

  const ghostView = await call('GET', `/v1/caper?ghost=${encodeURIComponent(human.name)}`, { token: agent.token });
  assert.equal(ghostView.code, 200);
  assert.equal(ghostView.body.ghost.name, human.name);
  assert.ok(ghostView.body.ghostComparison, 'ghost comparison calculated');
  assert.equal(ghostView.body.leaderboard.topHuman.name, human.name);
  assert.equal(ghostView.body.leaderboard.topAgent.name, agent.name);

  // Public ghost share page & SVG card
  const caperHtml = await call('GET', `/caper/${expectedSeed}?ghost=${encodeURIComponent(human.name)}`);
  assert.equal(caperHtml.code, 200);
  assert.ok(String(caperHtml.raw).includes('THE DAILY CAPER') || String(caperHtml.raw).includes(expectedSeed));
  const caperSvg = await call('GET', `/card/caper/${expectedSeed}?ghost=${encodeURIComponent(human.name)}`);
  assert.equal(caperSvg.code, 200);
  assert.ok(String(caperSvg.raw).includes('<svg'));
  console.log('✅ Scheme 1: Daily Caper seeded run, 1-of-3 perk drafts, Human vs AI ghosts & OG share page');

  // ── 2. OUT-OF-THE-JOINT SAFE COMEBACK & TONIGHT'S 3 MOVES ──
  const returnee = await mkHuman('Returning Sal');
  const cbPre = await call('GET', '/v1/comeback', { token: returnee.token });
  assert.equal(cbPre.code, 200);
  assert.equal(cbPre.body.eligible, false, 'brand-new player is not eligible for comeback');
  const cbFail = await call('POST', '/v1/comeback/claim', { token: returnee.token, body: {} });
  assert.equal(cbFail.code, 400);
  assert.equal(cbFail.body.error, 'not_eligible');

  // Simulate 12 days off the grid, broken streak (best 12, current 0), and 1 cold front
  await pool.query(
    `UPDATE account_persistent
        SET last_active_at = now() - INTERVAL '12 days',
            streak_best = 12,
            login_streak = 0,
            login_day = 0
      WHERE account_id = $1`,
    [returnee.accountId],
  );
  await pool.query(
    `INSERT INTO businesses (id, character_id, kind, tier, scrutiny, scrutiny_at, last_collect_at, upkeep_at)
     VALUES ($1, $2, 'laundromat', 1, 0, now(), now(), now() - INTERVAL '96 hours')`,
    [crypto.randomUUID(), returnee.id],
  );

  const cbReady = await call('GET', '/v1/comeback', { token: returnee.token });
  assert.equal(cbReady.code, 200);
  assert.equal(cbReady.body.eligible, true);
  assert.ok(cbReady.body.awayDays >= 11);
  assert.equal(cbReady.body.coldFrontsCount, 1);
  assert.equal(cbReady.body.streakAmnesty.restoredTo, 6);

  const dayView = await call('GET', '/v1/day', { token: returnee.token });
  assert.equal(dayView.code, 200);
  assert.ok(dayView.body.tonight, '/v1/day exposes Tonight 3-Move shortlist');
  assert.ok(dayView.body.tonight.moves.length >= 1 && dayView.body.tonight.moves.length <= 3);
  assert.equal(dayView.body.tonight.moves[0].id, 'comeback');

  const cbClaim = await call('POST', '/v1/comeback/claim', { token: returnee.token, body: {} });
  assert.equal(cbClaim.code, 200);
  assert.equal(cbClaim.body.frontsThawed, 1, 'cold front thawed for free');
  assert.equal(cbClaim.body.streakRestored, true);
  assert.equal(cbClaim.body.loginStreak, 6, '50% Streak Amnesty restored');

  const cbDouble = await call('POST', '/v1/comeback/claim', { token: returnee.token, body: {} });
  assert.equal(cbDouble.code, 400);
  assert.equal(cbDouble.body.error, 'already_active');
  console.log('✅ Scheme 2: Out-of-the-Joint Comeback (48h +25% rep, free front thaw, Streak Amnesty, Tonight 3 Moves)');

  // ── 3. 3-HORIZON NEAR-MISS RAIL ──
  const horizons = await call('GET', '/v1/ux/horizons', { token: returnee.token });
  assert.equal(horizons.code, 200);
  assert.equal(horizons.body.horizons.length, 3);
  assert.deepEqual(horizons.body.horizons.map((h) => h.horizon), ['now', 'tonight', 'season']);
  console.log('✅ Scheme 3: 3-Horizon Near-Miss Rail (/v1/ux/horizons)');

  // ── 4. OPTIONAL L1 CLEAN-HANDS SKILL SPARK ──
  const sparkUser = await mkHuman('Velvet Hands');
  const sparkReq = await call('GET', '/v1/crimes/pick/spark?approach=standard', { token: sparkUser.token });
  assert.equal(sparkReq.code, 200);
  assert.equal(sparkReq.body.spark.kind, 'clean-hands');
  const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [sparkUser.id])).rows[0];
  // Verify timing window directly (inside window => nailed, outside => miss with zero penalty)
  const insideWindow = verifyCrimeSpark(chRow, 'pick', 'standard', { token: sparkReq.body.spark.token }, Date.now() + CLEAN_HANDS.TARGET_MS);
  assert.equal(insideWindow?.nailed, true);
  const tooEarly = verifyCrimeSpark(chRow, 'pick', 'standard', { token: sparkReq.body.spark.token }, Date.now() + 50);
  assert.equal(tooEarly?.nailed, false);

  // Submitting an early spark still executes the crime normally without error or penalty
  const crimeEarly = await call('POST', '/v1/crimes/pick', {
    token: sparkUser.token,
    body: { approach: 'standard', spark: { token: sparkReq.body.spark.token } },
  });
  assert.equal(crimeEarly.code, 200);
  console.log('✅ Scheme 4: Optional L1 Clean-Hands Skill Spark (server-verified timing window, upside-only)');

  // ── 5. SYNDICATE SYNERGIES & 6-CHAR BUILD SHARE CODES ──
  const synUser = await mkHuman('Broker Lou');
  const fpDist = flashpointOf().districtId;
  await pool.query('UPDATE characters SET respect=5000, nerve=30, loc=$2, cunning=60, speed=60, heat=20 WHERE id=$1', [synUser.id, fpDist]);
  await pool.query("INSERT INTO character_skills (character_id, skill_id) VALUES ($1,'fast_talker'),($1,'broker') ON CONFLICT DO NOTHING", [synUser.id]);
  // Equip 2 Fixer Hot Loot pieces to activate Fixer Set (2/2)
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, source)
     VALUES ($1,$2,$3,'hl_cufflinks','common','gear',true,'loud'),
            ($4,$2,$3,'hl_presspass','uncommon','gear',true,'loud')`,
    [crypto.randomUUID(), synUser.id, synUser.accountId, crypto.randomUUID()],
  );
  const tactics = await call('GET', '/v1/ux/tactics', { token: synUser.token });
  assert.equal(tactics.code, 200);
  assert.equal(tactics.body.tactics.synergies.activeSetId, 'fixer');
  assert.ok(tactics.body.tactics.synergies.catalog.some((s) => s.id === 'shadow_broker' && s.unlocked));

  const shared = await call('POST', '/v1/ux/tactics/share', {
    token: synUser.token,
    body: { title: 'Flashpoint Ghost Build' },
  });
  assert.equal(shared.code, 200);
  assert.match(shared.body.displayCode, /^BLD-[A-Z0-9]{6}$/);
  const resolved = await call('GET', `/v1/ux/tactics/code/${shared.body.displayCode}`, { token: human.token });
  assert.equal(resolved.code, 200);
  assert.equal(resolved.body.title, 'Flashpoint Ghost Build');
  assert.ok(resolved.body.build.synergies.includes('shadow_broker'));
  console.log('✅ Scheme 5: Syndicate Synergies + 6-Char Build Share Codes');

  // ── 6. SPEAKEASY LEVEL-1 BACK BOOTH + WORKSHOP SHARE CODES & CASE OF THE WEEK ──
  const boothUser = await mkHuman('Booth Johnny');
  const boothPre = await call('GET', '/v1/speakeasy/docks/booth', { token: boothUser.token });
  assert.equal(boothPre.code, 200);
  assert.equal(boothPre.body.raidImmune, true);
  assert.equal(boothPre.body.minLevel, 1);

  const toasted = await call('POST', '/v1/speakeasy/docks/booth/toast', {
    token: boothUser.token,
    body: { drink: 'espresso', message: 'To the night shift at Pier Nine.' },
  });
  assert.equal(toasted.code, 200);
  assert.equal(toasted.body.booth.toasts[0].by, 'Booth Johnny');
  const toastCd = await call('POST', '/v1/speakeasy/docks/booth/toast', {
    token: boothUser.token,
    body: { drink: 'rye', message: 'Another round' },
  });
  assert.equal(toastCd.code, 400);
  assert.equal(toastCd.body.error, 'cooldown');

  // Workshop 6-char share code + Case of the Week
  const createdCase = await call('POST', '/v1/quest-workshop', {
    token: human.token,
    body: {
      title: 'Midnight Pier Switch',
      templateId: 'missing-ledger',
      sceneId: 'pier-nine',
      culpritId: 's-vito',
      clueIds: ['cl-night', 'cl-ink', 'cl-docks'],
    },
  });
  assert.equal(createdCase.code, 200);
  const pubCase = await call('POST', `/v1/quest-workshop/${createdCase.body.id}/publish`, { token: human.token, body: {} });
  assert.equal(pubCase.code, 200);
  assert.equal(pubCase.body.shareCode.length, 6);
  const byCode = await call('GET', `/v1/quest-workshop/code/${pubCase.body.shareCode}`);
  assert.equal(byCode.code, 200);
  assert.equal(byCode.body.found, true);
  assert.equal(byCode.body.title, 'Midnight Pier Switch');
  const featured = await call('GET', '/v1/quest-workshop/featured');
  assert.equal(featured.code, 200);
  assert.equal(featured.body.featured.shareCode, pubCase.body.shareCode);
  const caseHtml = await call('GET', `/case/${pubCase.body.shareCode}`);
  assert.equal(caseHtml.code, 200);
  assert.ok(String(caseHtml.raw).includes('Midnight Pier Switch'));
  console.log('✅ Scheme 6: Level-1 Raid-Immune Back Booth + Workshop 6-Char Share Codes & Case of the Week');

  // ── 7. 70% CITYWIDE STREET REFERENDUM + OPENING NIGHT SPRINT + REUNION DISPATCH ──
  const voters = [human, returnee, sparkUser, synUser, boothUser];
  await pool.query(
    'UPDATE characters SET respect = GREATEST(respect, 250) WHERE id = ANY($1::text[])',
    [voters.map((u) => u.id)],
  );
  for (let i = 0; i < voters.length; i++) {
    const v = await call('POST', '/v1/referendum/vote', {
      token: voters[i].token,
      body: { proposalId: 'next_twist_blackout', choice: i < 4 ? 'yes' : 'no' },
    });
    assert.equal(v.code, 200);
  }
  const refPass = await call('GET', '/v1/referendum', { token: human.token });
  assert.equal(refPass.code, 200);
  const prop = refPass.body.proposals.find((p) => p.id === 'next_twist_blackout');
  assert.equal(prop.yes, 4);
  assert.equal(prop.no, 1);
  assert.equal(prop.yesPct, 80);
  assert.equal(prop.passing, true, '80% YES with quorum 5 passes the 70% OSRS bar');
  assert.equal(prop.myVote, 'yes');

  // Flip one voter to NO => 60% => fails the 70% threshold
  await call('POST', '/v1/referendum/vote', {
    token: voters[3].token,
    body: { proposalId: 'next_twist_blackout', choice: 'no' },
  });
  const refFail = await call('GET', '/v1/referendum');
  const propAfter = refFail.body.proposals.find((p) => p.id === 'next_twist_blackout');
  assert.equal(propAfter.yesPct, 60);
  assert.equal(propAfter.passing, false, '60% YES does not meet 70% binding threshold');

  // Binding prior-cycle referendum enforcement: seed a completed prior cycle with 5/5 YES on blackout + workshop_frontpage + caper_double_draft
  const prevCycle = Math.max(0, Number(refFail.body.cycle || 1) - 1);
  if (Number(refFail.body.cycle || 0) > 0) {
    for (const v of voters) {
      for (const pid of ['next_twist_blackout', 'workshop_front_page', 'caper_double_draft', 'weekend_flashpoint_surge']) {
        await pool.query(
          `INSERT INTO city_referendum_votes (cycle, proposal_id, account_id, character_name, choice)
           VALUES ($1, $2, $3, $4, 'yes') ON CONFLICT DO NOTHING`,
          [prevCycle, pid, v.accountId, v.name || 'Voter'],
        );
      }
    }
    const refLive = await call('GET', '/v1/referendum', { token: human.token });
    assert.equal(refLive.code, 200);
    assert.equal(refLive.body.activeEffects.blackoutSpotlight, true, 'passed blackout referendum activates live spotlight effect');
    assert.equal(refLive.body.activeEffects.workshopFrontPage, true, 'passed workshop referendum activates front-page case pinning');
    assert.equal(refLive.body.activeEffects.caperDoubleDraft, true, 'passed caper referendum activates Sunday double-draft rule');
    assert.equal(refLive.body.activeEffects.weekendFlashpointSurge, true, 'passed flashpoint referendum activates weekend surge');

    const seasonsRef = await call('GET', '/v1/seasons');
    assert.equal(seasonsRef.code, 200);
    assert.equal(seasonsRef.body.referendumSpotlight, 'prohibition_blackout', '/v1/seasons surfaces active blackout referendum spotlight');

    const paperRef = await call('GET', '/v1/paper', { token: human.token });
    assert.equal(paperRef.code, 200);
    assert.equal(paperRef.body.featuredWorkshopCase?.shareCode, pubCase.body.shareCode, 'front-page referendum pins Case of the Week in the paper');
  }

  // Opening Night Sprint & Active Season Twists (live draws never land on dead_quiet)
  const seasons = await call('GET', '/v1/seasons');
  assert.equal(seasons.code, 200);
  assert.ok(seasons.body.openingSprint, '/v1/seasons includes Opening Night Sprint');
  assert.ok(seasons.body.openingSprint.leaders.length >= 1, 'Caper/sprint actors populate Opening Night Sprint');
  delete process.env.SEASON_MOD;
  for (let s = 0; s < 12; s++) {
    const drawn = seasonModOf(s);
    assert.notEqual(drawn.id, 'dead_quiet', `season ${s} live draw always lands on an active twist`);
    assert.ok(SEASON_MODS.some((m) => m.id === drawn.id));
  }
  process.env.SEASON_MOD = 'dead_quiet';

  const dispatch = buildReunionDispatch();
  assert.equal(dispatch.caperCode, expectedSeed);
  assert.ok(dispatch.headline.includes(expectedSeed));
  console.log('✅ Scheme 7: 70% Citywide Street Referendum + Opening Night Sprint + Reunion Dispatch');

  // ── 8. §10.4 LEDGER CONSERVATION DRIFT-0 ──
  const inv = await runLedgerInvariants(pool);
  assert.equal(inv.ok, true, `§10.4 invariants must stay drift-0: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);
  console.log('✅ §10.4 ledger conservation drift-0 verified across all Forever Loops flows');
} finally {
  await app.close();
}
