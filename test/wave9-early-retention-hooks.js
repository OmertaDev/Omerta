// Wave 9 Regression Suite: Early-Game Hooks, Novice Start Consolidation, Guest Save,
// Book Ch.1 No-Wallet Gate, 1x Free Rookie Rename, Early L6-12 Callbacks, 48h Quick Comeback,
// D1->D2 Push Triggers, L3/+-10 Starter Crew, Global 3-Window Prime Time & Authoritative Funnel Telemetry.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.MOD_KEY = 'wave9-mod-key';
process.env.CLUE_DROP_P = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { enqueueMaturedPullNotifications, urlForPush } from '../src/push.ts';
import { cityBlotterBoard } from '../src/arena.ts';
import { spawnResident } from '../src/population.ts';
import { offerStarterCrew } from '../src/crew.ts';
import { statusNow } from '../src/primetime.ts';
import { BOOK, CREW, FIRST_SESSION_GRACE, PACING, PRIME_TIME, VANITY, dayOf, primeTimeOf } from '../src/rules.ts';
import { caperMedalOf, caperMedalThresholdsOf, caperStopsForSeed, dailyCaperSeedOf as caperSeedOf } from '../src/caper.ts';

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
  return { code: res.statusCode, headers: res.headers, body: parsed, raw: res.body };
};

const mk = async (name) => {
  const g = await call('POST', '/v1/auth/guest');
  assert.equal(g.code, 200);
  const token = g.body.token;
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

try {
  // ── 1. Client P0/P1 Structural Guards ──
  const startHelpersSrc = fs.readFileSync('public/screens/start-helpers.js', 'utf8');
  assert.ok(!startHelpersSrc.includes('.ux-caper-card') && !startHelpersSrc.includes('.ux-caper-panel'),
    'start-helpers.js no longer queries nonexistent .ux-caper-card/.ux-caper-panel selectors');
  assert.ok(startHelpersSrc.includes('[data-ux-progression=&quot;caper&quot;]') && startHelpersSrc.includes('.ux-fl-caper'),
    'novice Caper button targets real [data-ux-progression="caper"] / .ux-fl-caper node');
  assert.ok(!startHelpersSrc.includes('Pick a Path'),
    'L1->3 novice checklist no longer includes L5-gated Pick a Path');
  assert.ok(startHelpersSrc.includes('renderTonightsThreeMoves') && startHelpersSrc.includes('renderFirstBloodCard'),
    'start-helpers.js exports renderTonightsThreeMoves and renderFirstBloodCard');

  const noirShellSrc = fs.readFileSync('public/noir-shell.js', 'utf8');
  assert.ok(noirShellSrc.includes('state().isSimpleMode') && noirShellSrc.includes('state().isTabUnlocked'),
    'noir-shell.js respects Book Chapter progressive disclosure on sidebar & hub rail');

  const uxProgSrc = fs.readFileSync('public/ux-progression.js', 'utf8');
  assert.ok(uxProgSrc.includes('caperAutoStarted') && uxProgSrc.includes("runPost('/v1/caper/start'"),
    'ux-progression.js auto-starts Daily Caper Stop 1 on caperAuto=1');
  assert.ok(!uxProgSrc.includes("tab === 'start' && number(me.level) <= 5"),
    'ux-progression.js no longer mounts redundant openingPanel on Start Here');

  const indexSrc = fs.readFileSync('public/index.html', 'utf8');
  assert.ok(indexSrc.includes('id="profile-claim-card"') && indexSrc.includes('id="start-guest-save-banner"'),
    'index.html surfaces guest account save on Profile and peak-investment Start Here banner');
  assert.ok(indexSrc.includes('renderTonightsThreeMoves') && indexSrc.includes('id="start-ops-ledger"'),
    'index.html renders Tonight\'s 3 Moves and folds verbose daily ledger cards');
  assert.ok(!indexSrc.includes('id="start-activation-card"'),
    'redundant First 5 Levels activationCard removed from Start Here');

  // ── 2. Book Chapter 1 (`ch1_street_thug`) removes wallet hard-gate ──
  const ch1Def = BOOK.CHAPTERS.find((c) => c.id === 'ch1_street_thug');
  const ch1GoalIds = ch1Def.milestones.flatMap((m) => m.missions.flatMap((ms) => ms.goals.map((g) => g.id)));
  assert.ok(!ch1GoalIds.includes('g_ob_wallet'), 'ch1_street_thug no longer hard-gates completion on linking a crypto wallet');

  const noWallet = await mk('NoWallet Nick');
  await pool.query(
    `UPDATE account_persistent
        SET onboard = '{"ob_crime":true,"ob_boost":true,"ob_bank":true,"ob_path":true,"ob_family":true}'
      WHERE account_id = $1`,
    [noWallet.accountId],
  );
  await pool.query('UPDATE characters SET respect=$2, bank=bank+30000, path=$3 WHERE id=$1', [noWallet.id, PACING.LEVEL_DIVISOR * 81, 'ledger']);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',30000,'crime:pick')", [crypto.randomUUID(), noWallet.id]);
  for (const mId of ['m1', 'm10', 'm2', 'm11', 'm3']) {
    await pool.query('INSERT INTO missions_done (character_id, mission_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [noWallet.id, mId]);
  }
  await pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1,'saturday') ON CONFLICT DO NOTHING", [noWallet.id]);
  await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,'junker','stock',0)", [crypto.randomUUID(), noWallet.id]);
  await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0.1,'success')", [crypto.randomUUID(), noWallet.id]);
  await pool.query("INSERT INTO character_disciplines (character_id, discipline, xp) VALUES ($1,'stamina',10) ON CONFLICT DO NOTHING", [noWallet.id]);
  await pool.query("INSERT INTO character_skills (character_id, skill_id) VALUES ($1,'pack_mule') ON CONFLICT DO NOTHING", [noWallet.id]);
  await pool.query('INSERT INTO hustles (character_id, day, step) VALUES ($1,$2,3) ON CONFLICT (character_id, day) DO UPDATE SET step=3', [noWallet.id, dayOf()]);
  const bookNoWallet = await call('GET', '/v1/book', { token: noWallet.token });
  assert.equal(bookNoWallet.code, 200);
  const ch1View = bookNoWallet.body.chapters.find((c) => c.id === 'ch1_street_thug');
  assert.equal(ch1View.claimable, true, 'non-wallet guest can complete and claim Book Chapter 1');
  const ch1Claim = await call('POST', '/v1/book/chapters/ch1_street_thug/claim', { token: noWallet.token, body: {} });
  assert.equal(ch1Claim.code, 200, JSON.stringify(ch1Claim.body));

  // ── 3. 1x Free Rookie Rename before Level 5 (opt-in rookieFree:true) ──
  const renamer = await mk('AutoAlias 42');
  const profBefore = await call('GET', '/v1/profile', { token: renamer.token });
  assert.equal(profBefore.body.freeRookieRenameAvailable, true, 'L1 human sees free rookie rename available on Profile');
  const freeRen = await call('POST', '/v1/vanity/name', { token: renamer.token, body: { name: 'Real Sal', rookieFree: true } });
  assert.equal(freeRen.code, 200, JSON.stringify(freeRen.body));
  assert.equal(freeRen.body.omr, 0);
  assert.equal(freeRen.body.freeRookieRename, true);
  assert.equal((await call('GET', '/v1/profile', { token: renamer.token })).body.freeRookieRenameAvailable, false);
  const secondFree = await call('POST', '/v1/vanity/name', { token: renamer.token, body: { name: 'Real Sal II', rookieFree: true } });
  assert.equal(secondFree.code, 400);
  assert.equal(secondFree.body.error, 'claimed', 'free rookie rename is strictly 1x per account');

  // Standard rename without rookieFree still requires OMR
  const standardNoOmr = await call('POST', '/v1/vanity/name', { token: renamer.token, body: { name: 'Paid Sal' } });
  assert.equal(standardNoOmr.code, 400);
  assert.equal(standardNoOmr.body.error, 'omr', `standard rename still costs ${VANITY.NAME_CHANGE_OMR} $OMR`);

  // ── 4. Early L6-L12 Narrative Callback from L3 Dockhand Witness Dilemma ──
  const echoKid = await mk('Echo Eddie');
  await pool.query('UPDATE characters SET respect=$2, cash=cash+9500, energy=100 WHERE id=$1', [echoKid.id, PACING.LEVEL_DIVISOR * 4]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',9500,'crime:pick')", [crypto.randomUUID(), echoKid.id]);
  const dPick = await call('POST', '/v1/callbacks/dilemma', { token: echoKid.token, body: { choice: 'spare' } });
  assert.equal(dPick.code, 200, JSON.stringify(dPick.body));
  // Climb to Level 7 and act once
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [echoKid.id, PACING.LEVEL_DIVISOR * 36]);
  const trv = await call('POST', '/v1/travel/neon', { token: echoKid.token, body: {} });
  assert.equal(trv.code, 200);
  const earlyNotes = (await pool.query(
    "SELECT payload FROM notifications WHERE character_id=$1 AND type='callback'",
    [echoKid.id],
  )).rows;
  assert.equal(earlyNotes.length, 1, 'L6-L12 player receives early Dockhand Witness narrative callback');
  const earlyPayload = JSON.parse(earlyNotes[0].payload);
  assert.equal(earlyPayload.id, 'early_dilemma_spare_echo');

  // ── 5. 48h Quick Comeback Tier (2-6 days away) ──
  const quickRet = await mk('Quick Return');
  await pool.query(
    `UPDATE account_persistent
        SET last_active_at = now() - INTERVAL '3 days',
            streak_freezes = 0
      WHERE account_id = $1`,
    [quickRet.accountId],
  );
  const qBoard = await call('GET', '/v1/comeback', { token: quickRet.token });
  assert.equal(qBoard.code, 200);
  assert.equal(qBoard.body.eligible, true, '3 days away qualifies for quick comeback tier');
  assert.equal(qBoard.body.tier, 'quick');
  assert.equal(qBoard.body.buffHours, 24);
  assert.equal(qBoard.body.streakFreezeGranted, true);
  const qClaim = await call('POST', '/v1/comeback/claim', { token: quickRet.token, body: {} });
  assert.equal(qClaim.code, 200, JSON.stringify(qClaim.body));
  assert.equal(qClaim.body.tier, 'quick');
  assert.equal(qClaim.body.buffHours, 24);
  assert.equal(qClaim.body.streakFreezeGranted, true);

  // ── 6. Smooth L5-9 Street CD (15s), L3/+-10 Starter Crew & Global 3-Window Prime Time ──
  assert.equal(FIRST_SESSION_GRACE.STREET_CD_MID_MS, 15_000, 'L5-L9 street CD smoothed to 15s');
  assert.equal(CREW.STARTER_LVL, 3, 'starter crew invites lowered to Level 3');
  assert.equal(CREW.STARTER_BAND, 10, 'starter crew match band widened to +-10 levels');

  const crewBoss = await mk('Boss Eleven');
  const l3Rookie = await mk('Rookie Three');
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [crewBoss.id, PACING.LEVEL_DIVISOR * 100]); // L11
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [l3Rookie.id, PACING.LEVEL_DIVISOR * 4]);  // L3 (diff = 8 <= 10)
  assert.equal((await call('POST', '/v1/crew', { token: crewBoss.token, body: { name: 'Harbor Crew' } })).code, 200);
  assert.equal((await call('POST', '/v1/crew/recruiting', { token: crewBoss.token, body: { on: true } })).code, 200);
  const crewOffer = await offerStarterCrew(pool, l3Rookie.accountId);
  assert.equal(crewOffer.offered, 1, 'L3 rookie matches recruiting crew 8 levels higher within +-10 band');

  const ptToday = primeTimeOf(dayOf());
  assert.equal(ptToday.hours.length, 3, 'Prime Time publishes 3 global daily windows');
  const prevPtEnv = process.env.PRIME_TIME_LIVE;
  delete process.env.PRIME_TIME_LIVE;
  try {
    for (const h of ptToday.hours) {
      const probe = dayOf() * 86_400_000 + h * 3_600_000 + 300_000;
      const st = statusNow(probe);
      assert.equal(st.live, true, `Prime Time is live in global window ${h}:00 UTC`);
    }
  } finally {
    if (prevPtEnv !== undefined) process.env.PRIME_TIME_LIVE = prevPtEnv;
  }

  // ── 7. D1->D2 Push Triggers (`streak_at_risk` >= 1, `nerve_full_rested`, `caper_ghost_beaten`) ──
  const pushRook = await mk('Push Penny');
  const pushRival = await mk('Caper Champ');
  const subRes = await call('POST', '/v1/push/subscribe', {
    token: pushRook.token,
    body: { endpoint: 'https://push.example.test/wave9-rook', keys: { p256dh: 'k_w9', auth: 'a_w9' } },
  });
  assert.equal(subRes.code, 200);

  const today = dayOf();
  const todaySeed = caperSeedOf(today);
  await pool.query(
    'UPDATE account_persistent SET login_day=$2, login_streak=1 WHERE account_id=$1',
    [pushRook.accountId, today - 1],
  );
  await pool.query(
    "UPDATE characters SET last_accrued_at = now() - interval '5 hours', respect = 20 WHERE id=$1",
    [pushRook.id],
  );
  await pool.query(
    `INSERT INTO daily_caper_runs (id, day, seed_code, account_id, character_id, character_name, is_agent, status, stop_index, score, heat, nerve_left, perks_json, history_json, draft_json, started_at, finished_at)
     VALUES ($1,$2,$3,$4,$5,$6,false,'completed',5,400,20,3,'[]','[]','[]', now() - interval '2 hours', now() - interval '1 hour')`,
    [crypto.randomUUID(), today, todaySeed, pushRook.accountId, pushRook.id, pushRook.name],
  );
  await pool.query(
    `INSERT INTO daily_caper_runs (id, day, seed_code, account_id, character_id, character_name, is_agent, status, stop_index, score, heat, nerve_left, perks_json, history_json, draft_json, started_at, finished_at)
     VALUES ($1,$2,$3,$4,$5,$6,false,'completed',5,950,35,2,'[]','[]','[]', now() - interval '20 minutes', now() - interval '10 minutes')`,
    [crypto.randomUUID(), today, todaySeed, pushRival.accountId, pushRival.id, pushRival.name],
  );

  const lateUtcMs = today * 86_400_000 + 21 * 3_600_000 + 60_000;
  const pushed1 = await enqueueMaturedPullNotifications(pool, { nowMs: lateUtcMs });
  assert.ok(pushed1 >= 3, `expected >=3 D1 push pull triggers, got ${pushed1}`);
  const rookTypes = new Set(
    (await pool.query('SELECT type FROM notifications WHERE character_id=$1', [pushRook.id])).rows.map((r) => r.type),
  );
  assert.ok(rookTypes.has('streak_at_risk'), 'Day-1 streak (login_streak=1) fires streak_at_risk before UTC rollover');
  assert.ok(rookTypes.has('nerve_full_rested'), 'L1-L10 idle rookie fires nerve_full_rested');
  assert.ok(rookTypes.has('caper_ghost_beaten'), 'topped Daily Caper score fires caper_ghost_beaten');

  // Idempotent on repeat sweep
  const pushed2 = await enqueueMaturedPullNotifications(pool, { nowMs: lateUtcMs });
  assert.equal(pushed2, 0, 'D1 push pull triggers are idempotent on repeat sweep');

  // ── 8. Authoritative Early Funnel Telemetry in /v1/mod/funnel ──
  const origRand = Math.random;
  Math.random = () => 0.05;
  try {
    const crime1 = await call('POST', '/v1/crimes/pick', { token: pushRival.token, body: { approach: 'standard' } });
    assert.equal(crime1.code, 200);
  } finally {
    Math.random = origRand;
  }
  const funnelRes = await call('GET', '/v1/mod/funnel', { headers: { 'x-mod-key': process.env.MOD_KEY } });
  assert.equal(funnelRes.code, 200);
  const ef7 = funnelRes.body.earlyFunnel?.last7d;
  assert.ok(ef7, 'earlyFunnel.last7d exposed on /v1/mod/funnel');
  assert.ok(ef7.guestCreated >= 2, `guestCreated tracked (got ${ef7.guestCreated})`);
  assert.ok(ef7.charCreated >= 2, `charCreated tracked (got ${ef7.charCreated})`);
  assert.ok(ef7.firstCrime >= 1, `firstCrime tracked (got ${ef7.firstCrime})`);
  assert.ok(ef7.pushEnabled >= 1, `pushEnabled tracked (got ${ef7.pushEnabled})`);

  // ── 9. Wave 10: Zero-Form Caper Entry, Hero X Sign-In, Wordle Scorecard, Admin Funnel, L5 Horizons & Agent Hot Path ──
  {
    assert.ok(indexSrc.includes('id="btn-hero-xoauth"') && indexSrc.includes('autoCreateForCaper'),
      'index.html includes hero X sign-in CTA and zero-form caperAuto character creation');
    const loaderSrc = fs.readFileSync('public/landing-loader.js', 'utf8');
    assert.ok(loaderSrc.includes('#btn-hero-xoauth') && loaderSrc.includes('prefetchCity'),
      'landing-loader.js wires hero X sign-in and intent prefetching');
    assert.ok(uxProgSrc.includes('formatCaperShareText') && uxProgSrc.includes('Challenge on 𝕏')
      && uxProgSrc.includes('#1 Human Spot Open Today') && uxProgSrc.includes('number(me?.level) >= 5'),
      'ux-progression.js provides Wordle-style Caper scorecard, X share, first-human badge, and L5+ Start horizons gate');
    const adminSrc = fs.readFileSync('public/admin.html', 'utf8');
    assert.ok(adminSrc.includes('renderEarlyFunnel(fn.earlyFunnel, fn.cohorts)') && adminSrc.includes('guestToCharPct'),
      'admin.html renders earlyFunnel and cohorts on #p-funnel');

    // Execute OmertaProgressionModel.formatCaperShareText directly
    const sandbox = { window: {}, document: {}, location: { origin: 'https://www.omerta.fun', search: '' }, navigator: {} };
    vm.runInNewContext(uxProgSrc, sandbox);
    const shareText = sandbox.window.OmertaProgressionModel.formatCaperShareText(
      {
        seedCode: 'D5RHG3',
        totalStops: 5,
        score: 1920,
        sharePath: '/caper/D5RHG3?ghost=Lucky%20Sal',
        history: [
          { play: 'standard', outcome: 'clean' },
          { play: 'loud', outcome: 'clean' },
          { play: 'standard', outcome: 'missed' },
          { play: 'quiet', outcome: 'clean' },
          { play: 'loud', outcome: 'busted' },
        ],
      },
      { ghostComparison: { ghostName: 'Whisper Moretti', delta: 68, beatGhost: true } },
      'https://www.omerta.fun',
    );
    assert.ok(shareText.includes('OMERTÀ Daily Caper #D5RHG3'), 'shareText header has seed code');
    assert.ok(shareText.includes('🟩🔥🟨🟩🟥 · 1,920 pts (3/5 clean)'), `shareText grid matches history (got: ${shareText})`);
    assert.ok(shareText.includes('Beat Whisper Moretti by +68 pts'), 'shareText includes ghost comparison delta');
    assert.ok(shareText.includes('https://www.omerta.fun/caper/D5RHG3?ghost=Lucky%20Sal'), 'shareText includes challenge link');

    // Agent Turn + Act fast-path without client echoing turnToken + includeTurn: false + OpenAPI schema
    const openapiRes = await call('GET', '/openapi.json');
    assert.equal(openapiRes.code, 200);
    const actProps = openapiRes.body?.paths?.['/v1/agent/act']?.post?.requestBody?.content?.['application/json']?.schema?.properties || {};
    assert.equal(actProps.turnToken?.maxLength, 32768, 'OpenAPI turnToken maxLength raised to 32768');
    assert.equal(actProps.includeTurn?.type, 'boolean', 'OpenAPI declares includeTurn option on /v1/agent/act');
    assert.equal(actProps.compact?.type, 'boolean', 'OpenAPI declares compact option on /v1/agent/act');

    const fastAgent = await mk('FastPath Bot');
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [fastAgent.accountId]);
    const t1 = await call('GET', '/v1/agent/turn', { token: fastAgent.token });
    assert.equal(t1.code, 200);
    assert.ok(t1.body.turnId && t1.body.turnToken, 'agent/turn returns turnId and signed turnToken');
    const crimeAct = t1.body.actions.find((a) => a.kind === 'crime');
    assert.ok(crimeAct, 'fresh agent has executable crime action');

    // Execute WITHOUT sending turnToken and with includeTurn: false
    const act1 = await call('POST', '/v1/agent/act', {
      token: fastAgent.token,
      body: { turnId: t1.body.turnId, actionId: crimeAct.id, includeTurn: false },
    });
    assert.equal(act1.code, 200, `agent/act fast-path succeeded: ${JSON.stringify(act1.body)}`);
    assert.equal(act1.body.turn, null, 'includeTurn: false skips post-action turn computation');
    assert.equal(act1.body.refreshRequired, true, 'includeTurn: false sets refreshRequired=true');
    const jtiRows = (await pool.query(
      "SELECT id FROM telemetry WHERE account_id=$1 AND event='agent_turn_action' AND id LIKE 'turn_jti:%'",
      [fastAgent.accountId],
    )).rows;
    assert.equal(jtiRows.length, 1, 'cached recentTurnTokens fast-path consumed JTI without client passing turnToken');

    // Immediate replay of consumed turnId must still return 409 stale_turn
    const replay = await call('POST', '/v1/agent/act', {
      token: fastAgent.token,
      body: { turnId: t1.body.turnId, actionId: crimeAct.id },
    });
    assert.equal(replay.code, 409, 'replayed turnId rejected as 409 stale_turn');
    assert.equal(replay.body.error, 'stale_turn');
  }

  // ── 10. Wave 11: O(1) Telemetry Scans, Playable Stop 1 Entry, Arena/Blotter Hygiene & Canonical URLs ──
  {
    const schemaSql = fs.readFileSync('schema.sql', 'utf8');
    assert.ok(schemaSql.includes('ix_telemetry_account_event_at_id'),
      'schema.sql defines composite (account_id, event, at DESC, id DESC) telemetry index');
    const exploreSrc = fs.readFileSync('src/explore.ts', 'utf8');
    assert.ok(exploreSrc.includes('WITH RECURSIVE ev AS') && !exploreSrc.includes('GROUP BY event'),
      'explore.ts uses recursive loose index scan instead of full-history GROUP BY telemetry scan');
    const agentTurnSrc = fs.readFileSync('src/agentturn.ts', 'utf8');
    assert.ok(agentTurnSrc.includes('LEFT JOIN LATERAL') && !agentTurnSrc.includes("SELECT COUNT(*)::int FROM telemetry"),
      'agentturn.ts uses O(1) latest-action seek instead of COUNT(*) scan');
    const playSrc = fs.readFileSync('public/play.html', 'utf8');
    assert.ok(playSrc.includes('/v1/agent/turn?compact=1') && playSrc.includes('turnToken'),
      'play.html starter bots use compact turns and forward turnToken');

    assert.ok(indexSrc.includes('id="hero-caper-stop1"'), 'landing hero exposes Stop 1 direct-play slot');
    const loaderSrc = fs.readFileSync('public/landing-loader.js', 'utf8');
    assert.ok(loaderSrc.includes('heroCaperPlay') && loaderSrc.includes("nextUrl.searchParams.set('caperPlay'"),
      'landing-loader.js mounts Stop 1 approach buttons with caperPlay param');
    assert.ok(uxProgSrc.includes('initialCaperPlay') && uxProgSrc.includes("runPost('/v1/caper/play'"),
      'ux-progression.js auto-executes Stop 1 when arriving with caperPlay');

    const todaySeedNow = caperSeedOf();
    const caperPageRes = await call('GET', `/caper/${todaySeedNow}`);
    assert.equal(caperPageRes.code, 200);
    assert.ok(String(caperPageRes.raw).includes('caperPlay=quiet')
      && String(caperPageRes.raw).includes('caperPlay=standard')
      && String(caperPageRes.raw).includes('caperPlay=loud'),
      '/caper/:code renders direct Stop 1 quiet/standard/loud entry links');

    const arenaHtmlSrc = fs.readFileSync('public/arena.html', 'utf8');
    assert.ok(arenaHtmlSrc.includes('Daily Caper · Zero Gear Gap') && arenaHtmlSrc.includes('c.leader'),
      'arena.html highlights Daily Caper equal-footing cup and omits empty null-leader cups');

    // Seed two distinct AI Caper runs on different seeds -> blotter must cap AI Capers to <= 1
    const aiBot2 = await mk('Caper Spam Bot');
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [aiBot2.accountId]);
    await pool.query(
      `INSERT INTO daily_caper_runs
         (id, day, seed_code, account_id, character_id, character_name, is_agent, status, stop_index, score, heat, nerve_left, perks_json, history_json, draft_json, started_at, finished_at)
       VALUES
         ($1,$2,$3,$4,$5,$6,true,'completed',5,1111,20,3,'[]','[]','[]', now() - interval '5 minutes', now() - interval '4 minutes'),
         ($7,$8,'ALTSEED9',$4,$5,$6,true,'completed',5,999,25,2,'[]','[]','[]', now() - interval '3 minutes', now() - interval '2 minutes')`,
      [crypto.randomUUID(), dayOf(), todaySeedNow, aiBot2.accountId, aiBot2.id, aiBot2.name, crypto.randomUUID(), dayOf() - 1],
    );
    const blotterRes = await call('GET', '/v1/blotter');
    assert.equal(blotterRes.code, 200);
    const aiCaperItems = (blotterRes.body.blotter || []).filter((item) => item.kind === 'machine_caper');
    assert.ok(aiCaperItems.length <= 1, `blotter caps AI Daily Caper spam to <=1 (got ${aiCaperItems.length})`);

    const arenaRes = await call('GET', '/v1/arena');
    assert.equal(arenaRes.code, 200);
    assert.equal(arenaRes.body.dailyCaper?.seedCode, todaySeedNow, '/v1/arena exposes today dailyCaper summary');
    assert.ok(arenaRes.body.dailyCaper?.totalRunners >= 1, '/v1/arena dailyCaper reports active runners');
  }

  // ── 11. Wave 12: Caper Stop/Ghost Split, L1->L3 Bridge, Caper Streak Milestones, Push Deep-Links & Rookie Consolidation ──
  {
    // 11a. Client progression model: caperGhostSplit + formatTimeUntil
    const sandbox12 = { window: {}, document: {}, location: { origin: 'https://www.omerta.fun', search: '' }, navigator: {} };
    vm.runInNewContext(uxProgSrc, sandbox12);
    const split = sandbox12.window.OmertaProgressionModel.caperGhostSplit(
      {
        totalStops: 5,
        score: 520,
        history: [
          { stopIndex: 0, title: 'Dockside Tally Shed', play: 'loud', outcome: 'clean', pointsDelta: 280, heatDelta: 22, note: 'Clean pull' },
          { stopIndex: 1, title: 'Numbers Vault', play: 'standard', outcome: 'clean', pointsDelta: 240, heatDelta: 15, note: 'Clean pull' },
        ],
      },
      {
        name: 'Whisper Moretti',
        isAgent: true,
        history: [
          { pointsDelta: 191 },
          { pointsDelta: 275 },
          { pointsDelta: 0 },
        ],
      },
    );
    assert.equal(split.strip, '🔥🟩⬜⬜⬜', `caperGhostSplit strip matches active history (got ${split.strip})`);
    assert.equal(split.lastStep.title, 'Numbers Vault', 'caperGhostSplit surfaces latest resolved stop');
    assert.equal(split.ghostPace.ghostScoreAtStop, 466, 'ghost cumulative split sums first 2 stops');
    assert.equal(split.ghostPace.delta, 54, 'ghost split delta is +54 ahead');
    assert.equal(split.ghostPace.ahead, true);
    assert.equal(
      sandbox12.window.OmertaProgressionModel.formatTimeUntil('2027-01-01T00:00:00.000Z', Date.parse('2026-12-31T21:15:00.000Z')),
      '2h 45m',
      'formatTimeUntil formats remaining hours and minutes cleanly',
    );
    assert.ok(uxProgSrc.includes('ux-fl-step-result') && uxProgSrc.includes('ux-fl-ghost-split')
      && uxProgSrc.includes('Pull Job #1 (+$500) →') && uxProgSrc.includes('Buzz me if someone beats my score'),
      'ux-progression.js renders live stop outcome, ghost split, and post-Caper Job #1 + alert handoff');

    // 11b. Caper-first L1 -> L3 jump must NOT prematurely trigger First Blood before lc_crime >= 1
    const resident12 = await spawnResident(pool, { band: { id: 'corner', lvl: [1, 2], seed: [200, 400], stat: [1, 3] } });
    assert.ok(resident12, 'spawned nearby resident for First Blood check');
    await pool.query("UPDATE characters SET loc='docks', respect=100 WHERE id=$1", [resident12.id]);

    const caperRook = await mk('Caper First Rook');
    const todayNow = dayOf();
    const seedNow = caperSeedOf(todayNow);
    await pool.query(
      'UPDATE account_persistent SET caper_streak=2, caper_last_day=$2, prestige=0 WHERE account_id=$1',
      [caperRook.accountId, todayNow - 1],
    );
    const start1 = await call('POST', '/v1/caper/start', { token: caperRook.token, body: { seedCode: seedNow } });
    assert.equal(start1.code, 200);
    let run1 = start1.body.run;
    let lastRes1 = start1;
    for (let guard = 0; guard < 12 && run1?.status === 'active'; guard++) {
      if (run1.pendingDraft?.length) {
        lastRes1 = await call('POST', '/v1/caper/perk', { token: caperRook.token, body: { runId: run1.id, perkId: run1.pendingDraft[0].id } });
      } else {
        lastRes1 = await call('POST', '/v1/caper/play', { token: caperRook.token, body: { runId: run1.id, play: 'quiet' } });
      }
      assert.equal(lastRes1.code, 200);
      run1 = lastRes1.body.run;
    }
    assert.ok(run1.status === 'completed' || run1.status === 'busted', `caper finished (${run1.status})`);
    const afterCaperRow = (await pool.query('SELECT respect, lc_crime, aha_stage FROM characters WHERE id=$1', [caperRook.id])).rows[0];
    assert.ok(Number(afterCaperRow.respect) >= 40, `Caper finish promoted rookie to L3+ (respect=${afterCaperRow.respect})`);
    assert.equal(Number(afterCaperRow.lc_crime || 0), 0, 'rookie has 0 street crimes after pure Caper entry');
    assert.equal(Number(afterCaperRow.aha_stage || 0), 0, 'First Blood waits until rookie pulls Job #1 (lc_crime >= 1)');

    // 11c. 3-day & 7-day Caper Streak Milestones (Prestige + Streak Freeze, once-ever, §10.4 neutral)
    assert.equal(lastRes1.body.summary?.caperStreak, 3, 'consecutive Caper day advances caperStreak to 3');
    assert.equal(lastRes1.body.summary?.caperStreakMilestone?.title, 'Caper Regular', '3-day Caper milestone triggers Caper Regular');
    assert.equal(lastRes1.body.summary?.caperStreakMilestone?.prestige, 15, '3-day Caper milestone awards +15 prestige');
    const ap3 = (await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [caperRook.accountId])).rows[0];
    assert.ok(Number(ap3.prestige) >= 15, `prestige credited (got ${ap3.prestige})`);
    const capBoard12 = await call('GET', '/v1/caper', { token: caperRook.token });
    assert.equal(capBoard12.code, 200);
    assert.equal(capBoard12.body.profile?.nextStreakMilestone?.days, 7, 'nextStreakMilestone advances to 7d after unlocking 3d');

    // 7-day Caper Streak Milestone (+35 Prestige + 1 Streak Freeze)
    const caperAce = await mk('Caper Ace Seven');
    await pool.query(
      'UPDATE account_persistent SET caper_streak=6, caper_last_day=$2, prestige=0, streak_freezes=0 WHERE account_id=$1',
      [caperAce.accountId, todayNow - 1],
    );
    const start7 = await call('POST', '/v1/caper/start', { token: caperAce.token, body: { seedCode: seedNow } });
    let run7 = start7.body.run;
    let lastRes7 = start7;
    for (let guard = 0; guard < 12 && run7?.status === 'active'; guard++) {
      if (run7.pendingDraft?.length) {
        lastRes7 = await call('POST', '/v1/caper/perk', { token: caperAce.token, body: { runId: run7.id, perkId: run7.pendingDraft[0].id } });
      } else {
        lastRes7 = await call('POST', '/v1/caper/play', { token: caperAce.token, body: { runId: run7.id, play: 'quiet' } });
      }
      assert.equal(lastRes7.code, 200);
      run7 = lastRes7.body.run;
    }
    assert.equal(lastRes7.body.summary?.caperStreak, 7);
    assert.equal(lastRes7.body.summary?.caperStreakMilestone?.title, 'Syndicate Ace');
    assert.equal(lastRes7.body.summary?.caperStreakMilestone?.streakFreeze, 1);
    const ap7 = (await pool.query('SELECT prestige, streak_freezes FROM account_persistent WHERE account_id=$1', [caperAce.accountId])).rows[0];
    assert.ok(Number(ap7.prestige) >= 50, `3d + 7d milestones award +50 cumulative prestige (got ${ap7.prestige})`);
    assert.equal(Number(ap7.streak_freezes), 1, '7-day Caper milestone grants 1 streak freeze');

    // Now rookie pulls Job #1 -> First Blood activates right after their first street job
    const origRand12 = Math.random;
    Math.random = () => 0.05;
    try {
      const job1 = await call('POST', '/v1/crimes/pick', { token: caperRook.token, body: { approach: 'standard' } });
      assert.equal(job1.code, 200);
    } finally {
      Math.random = origRand12;
    }
    const afterJob1 = (await pool.query('SELECT lc_crime, aha_stage FROM characters WHERE id=$1', [caperRook.id])).rows[0];
    assert.ok(Number(afterJob1.lc_crime) >= 1);
    assert.equal(Number(afterJob1.aha_stage), 1, 'First Blood activates immediately after rookie pulls Job #1');

    // 11d. Push deep-link routing & canonical blotter/digest URLs
    assert.equal(
      urlForPush([{ type: 'daily_caper_reset', payload: JSON.stringify({ seedCode: 'D5RHG3' }) }]),
      '/?tab=start&caper=D5RHG3&caperAuto=1',
      'daily_caper_reset deep-links directly into today seed with caperAuto=1',
    );
    assert.equal(
      urlForPush([{ type: 'caper_ghost_beaten', payload: JSON.stringify({ seedCode: 'D5RHG3' }) }]),
      '/?tab=start&caper=D5RHG3&caperAuto=1',
      'caper_ghost_beaten deep-links directly into challenged seed with caperAuto=1',
    );
    assert.equal(urlForPush([{ type: 'nerve_full_rested', payload: '{}' }]), '/?tab=streets');
    assert.equal(urlForPush([{ type: 'till_capped', payload: '{}' }]), '/?tab=empire');
    assert.equal(urlForPush([{ type: 'kitchen_ready', payload: '{}' }]), '/?tab=kitchen');
    assert.equal(urlForPush([{ type: 'bounty_on_you', payload: '{}' }]), '/?tab=pvp');
    assert.equal(urlForPush([{ type: 'indicted', payload: '{}' }]), '/?tab=law');
    assert.equal(urlForPush([{ type: 'whacked', payload: '{}' }, { type: 'indicted', payload: '{}' }]), '/?tab=start');

    const blotterNorm = await cityBlotterBoard(pool, { baseUrl: 'https://omerta.fun', limit: 3 });
    assert.equal(blotterNorm.links.gazette, 'https://www.omerta.fun/blotter', 'blotter links normalize apex to www');
    const dispatchSrc = fs.readFileSync('src/dispatch.ts', 'utf8');
    assert.ok(dispatchSrc.includes('/?tab=start') && dispatchSrc.includes("raw === 'https://omerta.fun'"),
      'dispatch email CTA deep-links to /?tab=start and normalizes apex to www');

    // 11e. Start Here rookie consolidation & Streets zero-nerve pivot
    assert.ok(indexSrc.includes('!firstJobDone && Number(me?.level || 1) <= 4 ? 1'),
      'firstJobBeat stays visible through L4 for Caper-first rookies');
    assert.ok(indexSrc.includes('(lvlNow <= 2 || !firstJobClaimed) && lvlNow <= 4'),
      'noviceStartMode stays active until Job #1 is claimed');
    assert.ok(indexSrc.includes('!firstJobBeat && lvlNow >= 6 && window.OmertaUiHubs?.renderTonightsSheet'),
      'Tonight Sheet (27-Skill Grid / Order Book) is gated to L6+');
    assert.ok(indexSrc.includes('id="streets-low-nerve-pivot"') && indexSrc.includes('id="st-pivot-caper"')
      && indexSrc.includes('id="st-pivot-second-wind"') && indexSrc.includes('Boost a Car (uses Energy)'),
      'Streets low-nerve pivot exposes 0-nerve Daily Caper, Rookie Second Wind, and Energy car boost');

    // Out-of-nerve coach rule points to Daily Caper / Rookie Second Wind / Garage
    const lowNvRook = await mk('Zero Nerve Rook');
    await pool.query("UPDATE characters SET nerve=0, lc_crime=1, heist_at=now() + interval '1 hour' WHERE id=$1", [lowNvRook.id]);
    await pool.query('UPDATE account_persistent SET onboard=$2 WHERE account_id=$1', [lowNvRook.accountId, JSON.stringify({ ob_crime: true })]);
    const meLowNv = (await call('GET', '/v1/me', { token: lowNvRook.token })).body.character;
    assert.equal(meLowNv.coach?.label, 'Out of nerve', 'coach preserves Out of nerve label');
    assert.ok(/Daily Caper/i.test(meLowNv.coach?.hint || '') && /Second Wind/i.test(meLowNv.coach?.hint || ''),
      `Out of nerve hint points to Daily Caper & Second Wind (got: ${meLowNv.coach?.hint})`);
  }

  // ── 12. Wave 13: Perf Parallelization, Caper Medals, Blotter Spam Caps, 45s TTL & 1-Tap Create Skip ──
  {
    const todaySeed13 = caperSeedOf();
    const pubCaper = await call('GET', '/v1/caper/public');
    assert.equal(pubCaper.code, 200);
    const medals = pubCaper.body.medals;
    assert.ok(medals && medals.bronze >= 800 && medals.silver > medals.bronze && medals.gold > medals.silver,
      `public caper exposes ordered bronze/silver/gold medals (got ${JSON.stringify(medals)})`);
    assert.equal(caperMedalOf(medals.bronze - 1, medals).tier, null);
    assert.equal(caperMedalOf(medals.bronze, medals).tier, 'bronze');
    assert.equal(caperMedalOf(medals.silver, medals).tier, 'silver');
    assert.equal(caperMedalOf(medals.gold, medals).tier, 'gold');

    const sandbox13 = { window: {}, document: {}, location: { origin: 'https://www.omerta.fun', search: '' }, navigator: {} };
    vm.runInNewContext(uxProgSrc, sandbox13);
    const medalShare = sandbox13.window.OmertaProgressionModel.formatCaperShareText(
      {
        seedCode: todaySeed13,
        totalStops: 5,
        score: medals.silver + 25,
        sharePath: `/caper/${todaySeed13}?ghost=Medal%20Kid`,
        history: [
          { play: 'standard', outcome: 'clean' },
          { play: 'standard', outcome: 'clean' },
          { play: 'standard', outcome: 'clean' },
          { play: 'standard', outcome: 'clean' },
          { play: 'standard', outcome: 'clean' },
        ],
      },
      { medals, leaderboard: { topHuman: null } },
      'https://www.omerta.fun',
    );
    assert.ok(medalShare.includes('🥈 Silver'), `formatCaperShareText includes Silver medal badge (got: ${medalShare})`);
    assert.ok(uxProgSrc.includes('ux-fl-medal') && uxProgSrc.includes('Medals today:'),
      'ux-progression.js renders Caper medal benchmarks and earned medal badge');
    const loaderSrc13 = fs.readFileSync('public/landing-loader.js', 'utf8');
    assert.ok(loaderSrc13.includes('data.medals?.silver') && loaderSrc13.includes('🥈 Silver'),
      'landing-loader.js frames Silver medal alongside high-roll AI ghosts');

    // Parallel cornerBoard & hustleBoard over readOnlyClient(pool)
    const cornerRes = await call('GET', '/v1/corner', { token: pushRival.token });
    assert.equal(cornerRes.code, 200);
    assert.ok(Array.isArray(cornerRes.body.tasks) && typeof cornerRes.body.leftToday === 'number',
      'parallel cornerBoard returns tasks and leftToday');
    const hustleRes = await call('GET', '/v1/hustle', { token: pushRival.token });
    assert.equal(hustleRes.code, 200);
    assert.equal(hustleRes.body.of, 3, 'parallel hustleBoard returns 3-stop chain');

    // Blotter AI front spam cap (<= 2 machine_front rows) + 45s cache TTL
    const frontBot = await mk('Front Spam Bot');
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [frontBot.accountId]);
    for (const [idx, kind] of ['newsstand', 'laundromat', 'restaurant', 'nightclub'].entries()) {
      await pool.query(
        `INSERT INTO businesses (id, character_id, kind, tier, acquired_at, last_collect_at, upkeep_at)
         VALUES ($1,$2,$3,2, now() - ($4::int * interval '1 minute'), now(), now())`,
        [crypto.randomUUID(), frontBot.id, kind, idx + 1],
      );
    }
    const cappedBlotter = await cityBlotterBoard(pool, { baseUrl: 'https://www.omerta.fun', limit: 30 });
    const aiFronts = (cappedBlotter.blotter || []).filter((i) => i.kind === 'machine_front');
    assert.ok(aiFronts.length <= 2, `blotter caps machine_front spam to <=2 (got ${aiFronts.length})`);

    const arenaLive = await app.inject({ method: 'GET', url: '/v1/arena' });
    assert.equal(arenaLive.statusCode, 200);
    assert.ok(String(arenaLive.headers['cache-control'] || '').includes('max-age=45'),
      `GET /v1/arena sets max-age=45 (got ${arenaLive.headers['cache-control']})`);
    const blotterLive = await app.inject({ method: 'GET', url: '/v1/blotter' });
    assert.equal(blotterLive.statusCode, 200);
    assert.ok(String(blotterLive.headers['cache-control'] || '').includes('max-age=45'),
      `GET /v1/blotter sets max-age=45 (got ${blotterLive.headers['cache-control']})`);

    // AgentTurn parallelization + expanded fast-path + 1-tap create skip
    const agentTurnSrc13 = fs.readFileSync('src/agentturn.ts', 'utf8');
    assert.ok(agentTurnSrc13.includes('const runGroup = async'),
      'syndicateActions parallelizes independent read queries when running on pool');
    const serverSrc13 = fs.readFileSync('src/server.ts', 'utf8');
    for (const kind of ['arbitrage_travel', 'territory_collect', 'law_bribe', 'estate_upgrade', 'speakeasy_collect']) {
      assert.ok(serverSrc13.includes(`'${kind}'`), `CACHED_FAST_PATH_KINDS includes ${kind}`);
    }
    assert.ok(indexSrc.includes('id="btn-create-instant"') && indexSrc.includes('1 free rename before Level 5'),
      'screen-create includes 1-tap instant drop-in button and free-rename assurance');
  }

  // ── 13. §10.4 Zero-Drift Ledger Invariants ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.deepEqual(inv.checks.filter((c) => !c.ok), [], `zero §10.4 ledger drift (got ${JSON.stringify(inv.checks.filter((c) => !c.ok))})`);

  console.log('✓ wave9-early-retention-hooks: all assertions passed');
} finally {
  await app.close();
}
