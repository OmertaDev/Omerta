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
import { enqueueMaturedPullNotifications } from '../src/push.ts';
import { offerStarterCrew } from '../src/crew.ts';
import { statusNow } from '../src/primetime.ts';
import { BOOK, CREW, FIRST_SESSION_GRACE, PACING, PRIME_TIME, VANITY, dayOf, primeTimeOf } from '../src/rules.ts';
import { dailyCaperSeedOf as caperSeedOf } from '../src/caper.ts';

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

  // ── 11. §10.4 Zero-Drift Ledger Invariants ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.deepEqual(inv.checks.filter((c) => !c.ok), [], `zero §10.4 ledger drift (got ${JSON.stringify(inv.checks.filter((c) => !c.ok))})`);

  console.log('✓ wave9-early-retention-hooks: all assertions passed');
} finally {
  await app.close();
}
