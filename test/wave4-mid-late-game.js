// Wave 4 mid & late-game regression suite:
// 1. Landmarks nextMin floor bug fix, 2-landmark cap, legacy sub-floor rollover expiry, Commission standing/respect, adaptive Referendum quorum.
// 2. Family Capital Deployment in Agent Turn (free Charter, Territory Establish/Upgrade, Seat-Claim Tribute, Megaproject Treasury) + Multi-District Unfortified Overextension + Wax Seal 50 $OMR.
// 3. Opportunities bodyguard cap (top 5), City Blotter house-agent self-retainer suppression, Market WTB & Daily Caper House Ghost liquidity.
// 4. Phased Megaproject unlocks ($6M Monument #1, live phase buffs + prestige) & Halftime Cup bridge (Caper, Dynasty/Elder, Monument).
// 5. Lv 35+ Precision Auto-Crack charges (3/day, tool durability sink, human-only) & Act II-IV Crown Escalation.
// 6. §10.4 zero-drift ledger verification.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { GANG_SEALS, LANDMARKS, M3, MEGAPROJECT, PACING } from '../src/rules.ts';
import { activeCrownEscalation, applySeasonDecompression } from '../src/season.ts';
import { activeMonumentPhaseBonus } from '../src/megaproject.ts';
import { empireOverextensionOf, sweepOverextendedTurf } from '../src/territory.ts';
import { turfQuote } from '../src/social/gangs.ts';
import { runHouseAgents } from '../src/house-agents.ts';
import { mintItem } from '../src/items.ts';
import { runLedgerInvariants } from '../src/invariants.ts';

process.env.RATE_LIMIT = 'off';
process.env.CRIME_P = '1';

const app = await buildServer();
const pool = app.pool;

async function call(method, url, token = null, body = undefined) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = crypto.randomUUID();
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({ method, url, headers, ...(body !== undefined ? { payload: body } : {}) });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { status: res.statusCode, body: parsed };
}

let omrGrantDrift = 0;

async function mkPlayer(name, { isAgent = false, level = 1, cash = 500, omr = 0 } = {}) {
  const bootstrapSecret = crypto.randomBytes(32).toString('base64url');
  const auth = isAgent
    ? await call('POST', '/v1/auth/agent', null, { bootstrapSecret })
    : await call('POST', '/v1/auth/guest');
  assert.equal(auth.status, 200, `auth ${name}: ${JSON.stringify(auth.body)}`);
  const token = auth.body.token;
  if (isAgent) await call('POST', '/v1/auth/guest/bootstrap/ack', token);
  const mk = await call('POST', '/v1/character', token, { name });
  assert.equal(mk.status, 200, `char ${name}: ${JSON.stringify(mk.body)}`);
  const me = await call('GET', '/v1/me', token);
  const ch = me.body.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [ch.id])).rows[0].account_id;
  if (level > 1) {
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [ch.id, PACING.LEVEL_DIVISOR * level * level + 50]);
  }
  if (cash !== 500) {
    const delta = cash - 500;
    await pool.query('UPDATE characters SET cash=cash+$2 WHERE id=$1', [ch.id, delta]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
      [crypto.randomUUID(), ch.id, delta],
    );
  }
  if (omr > 0) {
    await pool.query('UPDATE account_persistent SET omr=omr+$2 WHERE account_id=$1', [accountId, omr]);
    omrGrantDrift += omr;
  }
  return { token, id: ch.id, accountId, name };
}

try {
  // ── PILLAR 1: Landmarks Bug Fix, 2-Landmark Cap, Rollover Expiry & Politics ───────────────────
  const don = await mkPlayer('Don Castellano', { level: 35, cash: 5_000_000, omr: 2000 });
  const rival = await mkPlayer('Rival Barzini', { level: 25, cash: 2_500_000, omr: 1000 });

  // Seed legacy sub-floor 20 $OMR plaque (exact prod state) -> board MUST display nextMin >= MIN_DEDICATE (120), never 21!
  await pool.query(
    "INSERT INTO landmarks (district_id, holder_account, holder_name, amount) VALUES ('brick', $1, 'Legacy Squat', 20)",
    [rival.accountId],
  );
  const lm0 = await call('GET', '/v1/landmarks');
  assert.equal(lm0.status, 200);
  assert.equal(lm0.body.maxPerAccount, LANDMARKS.MAX_PER_ACCOUNT);
  const brickLm = lm0.body.landmarks.find((l) => l.district === 'brick');
  assert.equal(brickLm.amount, 20);
  assert.equal(brickLm.nextMin, LANDMARKS.MIN_DEDICATE, 'legacy 20 $OMR plaque must advertise nextMin=120, not 21');
  assert.equal(brickLm.legacySubFloor, true);

  // Per-account 2-landmark cap (self-raise on held district still allowed; 3rd distinct district blocked)
  assert.equal((await call('POST', '/v1/landmarks/neon', don.token, { amount: 120 })).status, 200);
  assert.equal((await call('POST', '/v1/landmarks/docks', don.token, { amount: 120 })).status, 200);
  const thirdLm = await call('POST', '/v1/landmarks/canal', don.token, { amount: 120 });
  assert.equal(thirdLm.status, 400);
  assert.equal(thirdLm.body.error, 'landmark_cap', 'single account capped at 2 landmarks');
  assert.equal((await call('POST', '/v1/landmarks/neon', don.token, { amount: 130 })).status, 200, 'self-raise on held landmark still works');

  // Season rollover decompression expires sub-floor legacy plaques (< MIN_DEDICATE)
  const decompClient = await pool.connect();
  try {
    await decompClient.query('BEGIN');
    const dec = await applySeasonDecompression(decompClient, 999);
    await decompClient.query('COMMIT');
    assert.equal(dec.landmarksExpired, 1, 'legacy 20 $OMR plaque expired cleanly on rollover');
  } finally {
    decompClient.release();
  }
  const lmPost = await call('GET', '/v1/landmarks');
  assert.equal(lmPost.body.landmarks.find((l) => l.district === 'brick').holder, null, 'expired legacy plaque is now unclaimed');

  // Adaptive Referendum quorum + once-per-cycle civic respect + unified Commission summary
  const refBefore = await call('GET', '/v1/referendum', don.token);
  assert.equal(refBefore.status, 200);
  assert(refBefore.body.minQuorum >= 2 && refBefore.body.minQuorum <= 5, `adaptive quorum in 2..5 (got ${refBefore.body.minQuorum})`);
  const rv1 = await call('POST', '/v1/referendum/vote', don.token, { proposalId: 'next_twist_blackout', choice: 'yes' });
  assert.equal(rv1.status, 200);
  assert.equal(rv1.body.civicRespectGained, 15, 'first referendum ballot in cycle earns +15 civic respect');
  const rv2 = await call('POST', '/v1/referendum/vote', don.token, { proposalId: 'caper_double_draft', choice: 'yes' });
  assert.equal(rv2.status, 200);
  assert.equal(rv2.body.civicRespectGained, 0, 'subsequent ballot in same cycle does not farm respect');

  // ── PILLAR 2: Family Capital Deployment, Overextension & Wax Seal (50 $OMR) ───────────────────
  assert.equal(GANG_SEALS[0].omr, 50, 'Tier 1 Wax Seal lowered to 50 $OMR for mid-game reserve sink');
  const g1 = await call('POST', '/v1/gangs', don.token, { name: 'Castellano Syndicate', tag: 'CST' });
  assert.equal(g1.status, 200);
  const gangId = g1.body.gangId;
  const g2 = await call('POST', '/v1/gangs', rival.token, { name: 'Barzini Outfit', tag: 'BRZ' });
  assert.equal(g2.status, 200);
  const rivalGangId = g2.body.gangId;

  // Give Castellano 3 held districts past the 24h consolidation grace window with 1 racket (overextended!) and $1.35M ledgered treasury
  await call('POST', '/v1/gangs/tribute', don.token, { amount: 1_350_000 });
  await pool.query(
    "UPDATE districts SET holder_gang=$1, npc_holder=NULL, garrison=600000, seized_at=now() - interval '48 hours' WHERE id IN ('cathedral','canal','docks')",
    [gangId],
  );
  assert.equal((await call('POST', '/v1/territory/cathedral/establish', don.token, { kind: 'protection' })).status, 200);

  const overext = await empireOverextensionOf(pool, gangId);
  assert.equal(overext.overextended, true, '3 districts with only 1 racket is overextended');
  assert.equal(overext.claimDiscountMult, 0.85);
  assert.deepEqual(overext.unfortifiedDistricts, ['canal', 'docks']);

  const gangDetail = await call('GET', `/v1/gangs/${gangId}`, don.token);
  assert.equal(gangDetail.body.gang.overextension.overextended, true, 'GET /v1/gangs/:id surfaces overextension status');

  // Rival turfQuote on unfortified district gets 15% overextension discount; fortified district does not
  const rivalCh = (await pool.query('SELECT * FROM characters WHERE id=$1', [rival.id])).rows[0];
  const canalRow = (await pool.query("SELECT * FROM districts WHERE id='canal'")).rows[0];
  const cathRow = (await pool.query("SELECT * FROM districts WHERE id='cathedral'")).rows[0];
  const qUnfort = await turfQuote(pool, rivalCh, canalRow, rivalGangId);
  const qFort = await turfQuote(pool, rivalCh, cathRow, rivalGangId);
  assert.equal(qUnfort.overextDiscountMult, 0.85, 'attacker gets 15% discount on overextended unfortified district');
  assert.equal(qFort.overextDiscountMult, 1, 'fortified district gets no overextension discount');

  // Hourly overextension sweep chips excess garrison above SEIZE_BASE and notifies Boss once/day
  const oeSweep = await sweepOverextendedTurf(pool);
  assert(oeSweep.chipped >= 2, `chipped garrison on unfortified districts (got ${oeSweep.chipped})`);
  assert.equal(oeSweep.notified, 1, 'notified Boss about overextension');
  const canalAfter = Number((await pool.query("SELECT garrison FROM districts WHERE id='canal'")).rows[0].garrison);
  assert(canalAfter < 600000 && canalAfter >= M3.SEIZE_BASE, `canal garrison chipped cleanly: ${canalAfter}`);

  // Commission vote earns weekly Statesman respect once + Commission board includes unified referendum block
  const commBoard = await call('GET', '/v1/commission');
  assert.equal(commBoard.status, 200);
  assert(commBoard.body.referendum && Array.isArray(commBoard.body.referendum.proposals), 'GET /v1/commission includes referendum summary');
  const cv1 = await call('POST', '/v1/commission/vote', don.token, { decree: 'pax' });
  assert.equal(cv1.status, 200);
  assert.equal(cv1.body.statesmanRespectGained, 35, 'first weekly decree vote earns +35 Statesman respect');
  const cv2 = await call('POST', '/v1/commission/vote', don.token, { decree: 'amnesty' });
  assert.equal(cv2.status, 200);
  assert.equal(cv2.body.statesmanRespectGained, 0, 'changing decree vote does not double-grant respect');

  // Agent Turn surfaces free gang_charter, territory_establish, megaproject_treasury for Don, and seat-claim gang_tribute for unseated Rival
  const donTurn = await call('GET', '/v1/agent/turn', don.token);
  assert.equal(donTurn.status, 200);
  const charterAct = donTurn.body.actions.find((a) => a.kind === 'gang_charter' && a.executable);
  const estAct = donTurn.body.actions.find((a) => a.kind === 'territory_establish' && a.executable);
  const megaAct = donTurn.body.actions.find((a) => a.kind === 'megaproject_treasury' && a.executable);
  assert(charterAct, 'Agent Turn emits free gang_charter for unchartered Boss');
  assert(estAct, 'Agent Turn emits territory_establish for empty held district with surplus treasury');
  assert(megaAct, 'Agent Turn emits megaproject_treasury for $1M+ family treasury');

  const actCharter = await call('POST', '/v1/agent/act', don.token, { turnId: donTurn.body.turnId, actionId: charterAct.id });
  assert.equal(actCharter.status, 200, `gang_charter via agent/act: ${JSON.stringify(actCharter.body)}`);

  const donTurn2 = await call('GET', '/v1/agent/turn', don.token);
  const estAct2 = donTurn2.body.actions.find((a) => a.kind === 'territory_establish' && a.executable);
  const actEst = await call('POST', '/v1/agent/act', don.token, { turnId: donTurn2.body.turnId, actionId: estAct2.id });
  assert.equal(actEst.status, 200, `territory_establish via agent/act: ${JSON.stringify(actEst.body)}`);

  const rivalTurn = await call('GET', '/v1/agent/turn', rival.token);
  const seatTrib = rivalTurn.body.actions.find((a) => a.kind === 'gang_tribute' && a.executable);
  assert(seatTrib, 'Unseated family boss sees gang_tribute to claim an open Commission seat');
  const actTrib = await call('POST', '/v1/agent/act', rival.token, { turnId: rivalTurn.body.turnId, actionId: seatTrib.id });
  assert.equal(actTrib.status, 200, `gang_tribute via agent/act: ${JSON.stringify(actTrib.body)}`);

  // ── PILLAR 3: Feed Cleanup & Redirected House-Agent Liquidity ─────────────────────────────────
  // Seed 8 bodyguards -> GET /v1/opportunities caps emitted bodyguards to 5
  for (let i = 1; i <= 8; i++) {
    const g = await mkPlayer(`Guard ${i}`, { level: 5 + i, cash: 5000 });
    await pool.query('UPDATE characters SET guard_price=$2 WHERE id=$1', [g.id, 1000 * i]);
  }
  const oppRes = await call('GET', '/v1/opportunities', rival.token);
  assert.equal(oppRes.status, 200);
  assert.equal(oppRes.body.counts.bodyguards, 5, 'GET /v1/opportunities caps bodyguards at 5');
  assert(oppRes.body.counts.bodyguardsTotal >= 8, `counts.bodyguardsTotal tracks full roster (${oppRes.body.counts.bodyguardsTotal})`);

  // Run House Agents -> seeds Market WTB orders + Daily Caper House Ghost, NEVER self-seeds scout_market retainers
  await runHouseAgents(pool, { force: true, maxTurns: 1 });
  const houseAccts = (await pool.query(
    "SELECT id FROM accounts WHERE auth_provider='agent' AND auth_subject LIKE 'house_agent:%'",
  )).rows.map((r) => r.id);
  assert(houseAccts.length >= 2, 'house agents initialized');
  for (const ha of houseAccts) {
    await pool.query("UPDATE characters SET cash=cash+50000 WHERE account_id=$1 AND alive", [ha]);
    const hChar = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [ha])).rows[0];
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',50000,'crime:pick')",
      [crypto.randomUUID(), hChar.id],
    );
  }
  await runHouseAgents(pool, { force: true, maxTurns: 0 });
  const openRetainers = Number((await pool.query("SELECT COUNT(*) n FROM agent_retainers WHERE status='open'")).rows[0].n);
  assert.equal(openRetainers, 0, 'house agents no longer self-seed circular scout_market retainers');

  const liveOrders = Number((await pool.query("SELECT COUNT(*) n FROM market_listings WHERE kind='order' AND status='live'")).rows[0].n);
  assert(liveOrders >= 1, `house agents seeded player-fillable Market WTB buy orders (${liveOrders})`);

  const caperPub = await call('GET', '/v1/caper/public');
  assert.equal(caperPub.status, 200);
  assert(caperPub.body.leaderboard.totalRunners >= 1, 'house agent seeded Daily Caper House Ghost');
  assert(caperPub.body.ghost && caperPub.body.ghost.score > 0, 'public Daily Caper board exposes featured Ghost benchmark by default');

  // City Blotter excludes house_agent -> house_agent retainers but keeps human -> agent retainers
  await pool.query(
    `INSERT INTO agent_retainers (id, employer_account, employer_name, duty, district, reward, vig, status, agent_account, agent_name, completed_at)
     VALUES ($1,$2,'Calculator Conti','scout_market','neon',5000,250,'completed',$3,'Whisper Moretti',now()),
            ($4,$5,'Don Castellano','patrol_turf','docks',5000,250,'completed',$3,'Whisper Moretti',now())`,
    [crypto.randomUUID(), houseAccts[0], houseAccts[1], crypto.randomUUID(), don.accountId],
  );
  const blotter = await call('GET', '/v1/blotter?limit=20');
  assert.equal(blotter.status, 200);
  const headlines = (blotter.body.blotter || []).map((i) => String(i.headline || ''));
  assert(!headlines.some((h) => h.includes('Calculator Conti')), 'blotter filters out house_agent <-> house_agent retainer spam');
  assert(headlines.some((h) => h.includes('Don Castellano')), 'blotter preserves real human-employer retainer contracts');

  // ── PILLAR 4: Phased Megaproject ($6M Monument #1) & Halftime Cup Bridge ──────────────────────
  assert.equal(MEGAPROJECT.MONUMENTS[0].target, 6_000_000, 'Monument #1 scaled to reachable $6M target');
  const mp1 = await call('POST', '/v1/megaproject/cash', don.token, { amount: 1_500_000 });
  assert.equal(mp1.status, 200);
  assert.equal(mp1.body.phasesCrossed?.length, 1, 'crossing 25% ($1.5M) unlocks Phase 1 Foundation');
  assert.equal(mp1.body.phasesCrossed[0].name, 'Foundation');
  assert.equal(mp1.body.phasePrestigeAwarded, 10, 'crossing a phase grants +10 Architect prestige');
  const mp2 = await call('POST', '/v1/megaproject/cash', don.token, { amount: 1_500_000 });
  assert.equal(mp2.status, 200);
  assert.equal(mp2.body.phasesCrossed?.[0]?.name, 'Structure', 'crossing 50% ($3M) unlocks Phase 2 Structure');

  const phaseBonus = await activeMonumentPhaseBonus(pool, 'cathedral');
  assert.equal(phaseBonus.phaseIndex, 2);
  assert.equal(phaseBonus.districtScrutinyMult, 0.95, 'Phase 1/2 activates -5% scrutiny in monument district');
  assert.equal(phaseBonus.cityCrimeRepMult, 1.05, 'Phase 2 activates +5% city-wide crime respect');

  const mpBoard = await call('GET', '/v1/megaproject', don.token);
  assert.equal(mpBoard.body.current.activePhase?.name, 'Structure');
  assert.equal(mpBoard.body.current.phases.length, 3);

  // Halftime Cup includes Megaproject + Elder Retirement + Bloodline Doctrine + Daily Caper scores
  await pool.query("UPDATE account_persistent SET retired_elders=1, bloodline_doctrine='iron_house', caper_best_score=900, caper_streak=2 WHERE account_id=$1", [don.accountId]);
  const seasons = await call('GET', '/v1/seasons');
  assert.equal(seasons.status, 200);
  const donCup = seasons.body.halftimeCup.leaders.find((l) => l.name === don.name);
  assert(donCup && donCup.score > 400, `Halftime Cup bridges Dynasty/Caper/Megaproject (score=${donCup?.score})`);
  assert.equal(donCup.retiredElders, 1);
  assert.equal(donCup.caperBest, 900);
  assert(donCup.monumentBuilt >= 3_000_000);

  // ── PILLAR 5: Lv 35+ Precision Auto-Crack (3/day) & Act II-IV Crown Escalation ────────────────
  const mintedTool = await mintItem(pool, { scope: 'account', id: don.accountId }, 'item:precision_lock_tool');
  const toolId = mintedTool.id;

  await pool.query('UPDATE characters SET nerve=50, street_action_at=NULL WHERE id=$1', [don.id]);
  const chg = await call('GET', '/v1/crimes/vaultjob/challenge?approach=standard', don.token);
  assert.equal(chg.status, 200, JSON.stringify(chg.body));
  assert.equal(chg.body.autoCrack.available, true);
  assert.equal(chg.body.autoCrack.chargesLeft, 3);
  assert.equal(chg.body.autoCrack.hasPrecisionLockTool, true);

  for (let charge = 1; charge <= 3; charge++) {
    await pool.query('UPDATE characters SET nerve=50, street_action_at=NULL, jail_until=NULL, hosp_until=NULL WHERE id=$1', [don.id]);
    const ac = await call('POST', '/v1/crimes/vaultjob', don.token, { approach: 'standard', autoCrack: true });
    assert.equal(ac.status, 200, `autoCrack #${charge}: ${JSON.stringify(ac.body)}`);
    assert.equal(ac.body.minigame?.autoCracked, true, 'response flags precision auto-crack');
    assert.equal(ac.body.minigame?.chargesLeft, 3 - charge);
  }
  const toolRem = Number((await pool.query('SELECT remaining FROM item_durability_states WHERE item_id=$1', [toolId])).rows[0].remaining);
  assert.equal(toolRem, 40, '3 auto-crack charges wore exactly 60 durability (100 -> 40)');

  // 4th attempt hits daily cap
  await pool.query('UPDATE characters SET nerve=50, street_action_at=NULL, jail_until=NULL, hosp_until=NULL WHERE id=$1', [don.id]);
  const ac4 = await call('POST', '/v1/crimes/vaultjob', don.token, { approach: 'standard', autoCrack: true });
  assert.equal(ac4.status, 400);
  assert.equal(ac4.body.error, 'auto_crack_limit');

  // Agents cannot use human Precision Auto-Crack
  const bot = await mkPlayer('Bot Vault', { isAgent: true, level: 36, cash: 25000 });
  await mintItem(pool, { scope: 'account', id: bot.accountId }, 'item:precision_lock_tool');
  await pool.query('UPDATE characters SET nerve=50, street_action_at=NULL WHERE id=$1', [bot.id]);
  const botAc = await call('POST', '/v1/crimes/vaultjob', bot.token, { approach: 'standard', autoCrack: true });
  assert.equal(botAc.status, 400);
  assert.equal(botAc.body.error, 'bad_crime_minigame');

  // Act II-IV Crown Escalation surfaces strongest NPC Cartel + exposed Hegemon district
  const esc = await activeCrownEscalation(pool, { forceActive: true });
  assert.equal(esc.active, true);
  assert(esc.cartelTarget && esc.cartelTarget.hitPrestigeBonus === 1 && esc.cartelTarget.routPrestigeBonus === 2, 'Crown Escalation targets active Cartel for bonus hit & rout prestige');
  assert(esc.hegemonTarget && esc.hegemonTarget.name === 'Castellano Syndicate', 'Crown Escalation highlights #1 Hegemon family');

  // ── §10.4 FULL LEDGER INVARIANT VERIFICATION ──────────────────────────────────────────────────
  const inv = await runLedgerInvariants(pool, { alert: false });
  const omrCheck = inv.checks.find((c) => c.name === '$OMR conservation');
  assert.equal(omrCheck.drift, omrGrantDrift, `$OMR drift must equal only the test seed (${omrGrantDrift}), got ${omrCheck.drift}`);
  const failures = inv.checks.filter((c) => !c.ok && c.name !== '$OMR conservation');
  assert.deepEqual(failures, [], `§10.4 ledger drift detected: ${JSON.stringify(failures)}`);
  console.log(`✅ test/wave4-mid-late-game.js passed — all 5 Wave 4 pillars + ${inv.checks.length} §10.4 checks green (zero real drift)`);
} finally {
  await app.close();
}
