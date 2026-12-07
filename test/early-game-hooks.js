import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { adultAuthFixture } from './auth-fixture.js';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const { buildServer } = await import('./server-fixture.js');
const { PACING, FIRST_SESSION_GRACE, CONSTANTS, MISSIONS, PATH_STARTER_KIT, SOCIAL_BOOSTS, CRIME_STREAK } = await import('../src/rules.ts');
const { runLedgerInvariants } = await import('../src/invariants.ts');

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, key = crypto.randomUUID() } = {}) => {
  const res = await app.inject({
    method,
    url,
    payload: body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'idempotency-key': key,
    },
  });
  return { code: res.statusCode, body: res.json() };
};

let ipSeq = 1;
const mk = async (name, { agent = false } = {}) => {
  const authRes = agent
    ? await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } })
    : await call('POST', '/v1/auth/guest', { body: adultAuthFixture() });
  assert.equal(authRes.code, 200, JSON.stringify(authRes.body));
  const token = authRes.body.token;
  const chRes = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(chRes.code, 200, JSON.stringify(chRes.body));
  const id = chRes.body.character?.id || chRes.body.id || (await meOf(token)).id;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [id])).rows[0].account_id;
  const ip = `2001:db8:cafe::${(++ipSeq).toString(16)}`;
  await pool.query("UPDATE accounts SET created_ip=$2, last_ip=$2, created_ip_authority='direct_socket_v1' WHERE id=$1", [accountId, ip]);
  return { token, id, accountId, name };
};

const meOf = async (token) => (await call('GET', '/v1/me', { token })).body.character;
const seedCh = (id, sql) => pool.query(`UPDATE characters SET ${sql} WHERE id=$1`, [id]);

const origRandom = Math.random;
try {
  // ── 1. ROOKIE PACE: 10s (L1–4), 20s (L5–9), 30s (L10+ or agent), 5s floor ──
  const rook = await mk('Pace Penny');
  const bot = await mk('Pace Bot', { agent: true });

  await seedCh(rook.id, 'nerve=50, energy=100, cunning=150, speed=150, muscle=150, street_action_at=NULL');
  Math.random = () => 0.1; // clean job
  process.env.FAT_ENVELOPE_P = '0';
  const j1 = await call('POST', '/v1/crimes/pick', { token: rook.token, body: { approach: 'standard' } });
  assert.equal(j1.code, 200, JSON.stringify(j1.body));
  assert.equal(j1.body.success, true);
  assert.equal(j1.body.cooldownMs, FIRST_SESSION_GRACE.STREET_CD_EARLY_MS, 'L1 human gets 10s street CD');
  assert(j1.body.crates >= 1, 'Job #1 guarantees at least 1 contraband crate');
  assert.equal(j1.body.starterDrop?.item, 'flaskitem', 'Job #1 grants a free Hip Flask');
  assert.equal((await meOf(rook.token)).items.flaskitem, 1, 'Hip Flask landed in inventory');

  // L5 human gets 20s street CD
  await seedCh(rook.id, `respect=${PACING.LEVEL_DIVISOR * 16}, street_action_at=NULL, nerve=50`);
  const jL5 = await call('POST', '/v1/crimes/pick', { token: rook.token, body: { approach: 'standard' } });
  assert.equal(jL5.code, 200);
  assert.equal(jL5.body.cooldownMs, FIRST_SESSION_GRACE.STREET_CD_MID_MS, 'L5–L9 human gets 20s street CD');

  // L10 human gets full 30s street CD
  await seedCh(rook.id, `respect=${PACING.LEVEL_DIVISOR * 81}, street_action_at=NULL, nerve=50`);
  const jL10 = await call('POST', '/v1/crimes/pick', { token: rook.token, body: { approach: 'standard' } });
  assert.equal(jL10.code, 200);
  assert.equal(jL10.body.cooldownMs, PACING.STREET_ACTION_CD_MS, 'L10+ human gets 30s street CD');

  // L1 agent stays on full 30s street CD (human-only grace)
  await seedCh(bot.id, 'nerve=50, cunning=150, speed=150, street_action_at=NULL');
  const jBot = await call('POST', '/v1/crimes/pick', { token: bot.token, body: { approach: 'standard' } });
  assert.equal(jBot.code, 200);
  assert.equal(jBot.body.cooldownMs, PACING.STREET_ACTION_CD_MS, 'Agents never get rookie CD reduction');

  // ── 2. ROOKIE GYM COOLDOWN (60s L1–L4, 180s L5+) & INITIATION MISSIONS (5m) ──
  const gymRook = await mk('Gym Gina');
  await seedCh(gymRook.id, 'energy=100, train_at=NULL');
  const tr1 = await call('POST', '/v1/train', { token: gymRook.token, body: { stat: 'muscle' } });
  assert.equal(tr1.code, 200);
  const gymSecEarly = (await meOf(gymRook.token)).trainSeconds;
  assert(gymSecEarly > 0 && gymSecEarly <= 60, `L1–L4 human gym CD is 60s (got ${gymSecEarly}s)`);
  await seedCh(gymRook.id, `respect=${PACING.LEVEL_DIVISOR * 16}, energy=100, train_at=NULL`);
  const tr2 = await call('POST', '/v1/train', { token: gymRook.token, body: { stat: 'muscle' } });
  assert.equal(tr2.code, 200);
  const gymSecL5 = (await meOf(gymRook.token)).trainSeconds;
  assert(gymSecL5 > 60 && gymSecL5 <= 180, `L5+ human gym CD is 180s (got ${gymSecL5}s)`);

  // Initiation missions lowered reqs & 5m cooldown + m1 starter pistol
  assert.equal(MISSIONS.find((m) => m.id === 'm10').req.speed, 8, 'm10 speed lowered to 8');
  assert.equal(MISSIONS.find((m) => m.id === 'm2').req.cunning, 10, 'm2 cunning lowered to 10');
  const m1Res = await call('POST', '/v1/missions/m1', { token: gymRook.token });
  assert.equal(m1Res.code, 200, JSON.stringify(m1Res.body));
  assert.equal(m1Res.body.starterGun?.id, 'lastresort', 'm1 awards starter pistol');
  assert.equal(m1Res.body.starterGun?.equipped, true, 'm1 auto-equips starter pistol when unarmed');
  assert(m1Res.body.nextMissionSeconds > 0 && m1Res.body.nextMissionSeconds <= 300,
    `Initiation mission m1 sets 5m cooldown (got ${m1Res.body.nextMissionSeconds}s)`);

  // ── 3. ALLEY SLIP (L1–L3 NO LOCKUP) & ROOKIE FIXER BAIL (1× L1–L5) ──
  const slipRook = await mk('Slippery Sam');
  await seedCh(slipRook.id, 'nerve=50, muscle=5, cunning=5, speed=5, heat=0, street_action_at=NULL, jail_until=NULL');
  Math.random = () => 0.999; // guaranteed crime failure
  const failedL1 = await call('POST', '/v1/crimes/stereo', { token: slipRook.token, body: { approach: 'standard' } });
  assert.equal(failedL1.code, 200);
  assert.equal(failedL1.body.success, false);
  assert.equal(failedL1.body.alleySlip, true, 'L1–L3 human bust triggers Alley Slip instead of jail');
  assert.equal(failedL1.body.jailSeconds, 0, 'Alley Slip puts zero seconds on lockup');
  assert.equal((await meOf(slipRook.token)).jailSeconds, 0, 'Character is not jailed after Alley Slip');
  assert((await meOf(slipRook.token)).heat >= FIRST_SESSION_GRACE.ALLEY_SLIP_HEAT, 'Alley Slip adds +3 heat');

  // At Level 4, bust jails normally, then Rookie Fixer Bail frees ONCE
  await seedCh(slipRook.id, `respect=${PACING.LEVEL_DIVISOR * 9}, nerve=50, street_action_at=NULL, jail_until=NULL`);
  const failedL4 = await call('POST', '/v1/crimes/stereo', { token: slipRook.token, body: { approach: 'standard' } });
  assert.equal(failedL4.body.success, false);
  assert(!failedL4.body.alleySlip, 'L4+ does not get Alley Slip');
  assert(failedL4.body.jailSeconds > 0, 'L4 bust jails normally');
  assert.equal((await meOf(slipRook.token)).rookieBailAvailable, true, 'L4 human sees Rookie Bail available');

  const bail1 = await call('POST', '/v1/syndicate/rookie-bail', { token: slipRook.token });
  assert.equal(bail1.code, 200, JSON.stringify(bail1.body));
  assert.equal(bail1.body.rookieBail, true);
  assert.equal((await meOf(slipRook.token)).jailSeconds, 0, 'Rookie Bail clears lockup immediately');
  assert.equal((await meOf(slipRook.token)).rookieBailAvailable, false, 'Rookie Bail flips unavailable once spent');

  // Re-jail and try second Rookie Bail → rejected 'used'
  await seedCh(slipRook.id, "jail_until = now() + interval '5 minutes'");
  const bail2 = await call('POST', '/v1/syndicate/rookie-bail', { token: slipRook.token });
  assert.equal(bail2.code, 400);
  assert.equal(bail2.body.error, 'used', 'Rookie Bail is strictly 1× per character');

  // Agent rejected from Rookie Bail
  await seedCh(bot.id, "jail_until = now() + interval '5 minutes'");
  const botBail = await call('POST', '/v1/syndicate/rookie-bail', { token: bot.token });
  assert.equal(botBail.code, 400);
  assert.equal(botBail.body.error, 'agent', 'Agents cannot use Rookie Bail');

  // ── 4. HOT HAND STREAK (3× warm, 5× crate + Inside Tip, fail resets) & FAT ENVELOPE CRIT ──
  const streaker = await mk('Streak Sal');
  await seedCh(streaker.id, `respect=${PACING.LEVEL_DIVISOR * 4}, nerve=80, cunning=200, speed=200, muscle=200, lc_crime=10, street_action_at=NULL`);
  Math.random = () => 0.1; // clean jobs
  process.env.FAT_ENVELOPE_P = '0';
  for (let i = 1; i <= 5; i++) {
    await seedCh(streaker.id, 'street_action_at=NULL, nerve=80');
    const c = await call('POST', '/v1/crimes/pick', { token: streaker.token, body: { approach: 'standard' } });
    assert.equal(c.code, 200);
    assert.equal(c.body.success, true);
    assert.equal(c.body.crimeStreak, i, `streak increments to ${i}`);
    if (i < CRIME_STREAK.HOT_AT) assert.equal(c.body.hotHand, undefined);
    if (i === CRIME_STREAK.HOT_AT) assert.equal(c.body.hotHand, 'hot', '3rd consecutive clean job triggers Hot Hand');
    if (i === CRIME_STREAK.FIRE_AT) {
      assert.equal(c.body.hotHand, 'fire', '5th consecutive clean job triggers Hot Hand Fire');
      assert(c.body.crates >= 1, '5th streak job guarantees Contraband Crate');
      assert(c.body.insideTip || (await meOf(streaker.token)).insideTip, '5th streak job grants Inside Tip');
    }
  }
  // Failing resets streak to 0
  await seedCh(streaker.id, 'street_action_at=NULL, nerve=80, cunning=1, speed=1, muscle=1');
  Math.random = () => 0.999;
  const broken = await call('POST', '/v1/crimes/pick', { token: streaker.token, body: { approach: 'standard' } });
  assert.equal(broken.body.success, false);
  assert.equal(broken.body.crimeStreak, 0, 'Failing a crime resets Hot Hand streak to 0');

  // Fat Envelope 2× cash crit
  await seedCh(streaker.id, 'street_action_at=NULL, nerve=80, cunning=200, speed=200, muscle=200');
  Math.random = () => 0.1;
  process.env.FAT_ENVELOPE_P = '1';
  const crit = await call('POST', '/v1/crimes/pick', { token: streaker.token, body: { approach: 'standard' } });
  assert.equal(crit.code, 200);
  assert.equal(crit.body.fatEnvelope, true, 'Fat Envelope crit triggers when roll succeeds');
  process.env.FAT_ENVELOPE_P = '0';

  // ── 5. LEVEL 5 FREE PATH + ONCE-PER-ACCOUNT STARTER GEAR + PATH DEBUT OVERDRIVE ──
  const oath = await mk('Oath Oscar');
  await seedCh(oath.id, `respect=${PACING.LEVEL_DIVISOR * 16}, cash=500, nerve=2`);
  const pathRes = await call('POST', '/v1/path', { token: oath.token, body: { path: 'shadow' } });
  assert.equal(pathRes.code, 200, JSON.stringify(pathRes.body));
  assert.equal(CONSTANTS.PATH_FIRST_COST, 0);
  assert.equal(pathRes.body.firstPick, true);
  assert.equal(pathRes.body.starterGear?.id, PATH_STARTER_KIT.shadow, 'Shadow path grants Waxed Laces starter gear');
  assert.equal(pathRes.body.boost?.kind, 'path_debut', 'Path pick activates 30m Path Debut overdrive');
  assert.equal((await meOf(oath.token)).cash, 500, 'Free Path deducts $0 cash');
  assert((await meOf(oath.token)).nerve > 2, 'Path Debut refills nerve');
  // Verify starter gear is strictly once-per-account (kill + new character cannot farm a second free piece)
  await pool.query('UPDATE characters SET alive=false WHERE id=$1', [oath.id]);
  const heirRes = await call('POST', '/v1/character', { token: oath.token, body: { name: 'Oath Oscar II' } });
  assert.equal(heirRes.code, 200);
  const heirId = heirRes.body.character?.id || heirRes.body.id || (await meOf(oath.token)).id;
  await seedCh(heirId, `respect=${PACING.LEVEL_DIVISOR * 16}`);
  const heirPath = await call('POST', '/v1/path', { token: oath.token, body: { path: 'gun' } });
  assert.equal(heirPath.code, 200);
  assert.equal(heirPath.body.starterGear, undefined, 'Heir cannot farm a second free starter gear piece');

  // ── 6. GROWTH-TWEET OVERDRIVES (off / trust / live X verification + anti-abuse) ──
  const tweeter = await mk('Tweet Tony');
  process.env.SOCIAL_VERIFY_MODE = 'off';
  const offBoost = await call('POST', '/v1/social/boost/debut', { token: tweeter.token, body: {} });
  assert.equal(offBoost.code, 400);
  assert.equal(offBoost.body.error, 'social_off', 'Social boosts fail closed when SOCIAL_VERIFY_MODE=off');

  process.env.SOCIAL_VERIFY_MODE = 'trust';
  const sbTrust = (await call('GET', '/v1/social', { token: tweeter.token })).body;
  assert.equal(sbTrust.boosts.length, 3, 'GET /v1/social lists debut, buzz, brag boosts');
  assert.equal(sbTrust.boosts.find((b) => b.id === 'debut').eligible, true);

  // Full nerve overflow grants a Hip Flask instead of wasting the refill
  await seedCh(tweeter.id, 'nerve=100');
  const debutTrust = await call('POST', '/v1/social/boost/debut', { token: tweeter.token, body: {} });
  assert.equal(debutTrust.code, 200, JSON.stringify(debutTrust.body));
  assert.equal(debutTrust.body.boost.kind, 'debut');
  assert.equal(debutTrust.body.bonusItem?.id, 'flaskitem', 'Full nerve overflow converts to a Hip Flask');
  assert.equal((await meOf(tweeter.token)).activeBoost?.kind, 'debut');
  assert.equal((await meOf(tweeter.token)).effectiveStreetCooldownSeconds, 5, '10s rookie CD × 0.5 boost = 5s hard floor');

  // debut is strictly once per account
  const debutAgain = await call('POST', '/v1/social/boost/debut', { token: tweeter.token, body: {} });
  assert.equal(debutAgain.code, 400);
  assert.equal(debutAgain.body.error, 'claimed', 'debut is strictly once per account');

  // brag grants Victory Lap with jobsLeft=5 that decrements on crime
  const bragTrust = await call('POST', '/v1/social/boost/brag', { token: tweeter.token, body: {} });
  assert.equal(bragTrust.code, 200);
  assert.equal(bragTrust.body.boost.jobsLeft, SOCIAL_BOOSTS.brag.jobsLeft);
  await seedCh(tweeter.id, 'street_action_at=NULL, nerve=50, cunning=150, speed=150');
  Math.random = () => 0.1;
  await call('POST', '/v1/crimes/pick', { token: tweeter.token, body: { approach: 'standard' } });
  assert.equal((await meOf(tweeter.token)).activeBoost.jobsLeft, SOCIAL_BOOSTS.brag.jobsLeft - 1, 'Victory Lap jobsLeft decrements per crime');

  // Agents cannot claim social boosts
  const botBoost = await call('POST', '/v1/social/boost/buzz', { token: bot.token, body: {} });
  assert.equal(botBoost.code, 400);
  assert.equal(botBoost.body.error, 'agent');

  // LIVE X verification mode with relaxed natural text + handle token boundary + freshness + dedupe
  process.env.SOCIAL_VERIFY_MODE = 'live';
  process.env.X_BEARER_TOKEN = 'test-bearer-early-hooks';
  process.env.X_CHECK_CD_MS = '0';
  const livePlayer = await mk('Live Louie');
  const liveOther = await mk('Other Otto');
  await pool.query("UPDATE accounts SET auth_provider='x', auth_subject='9001' WHERE id=$1", [livePlayer.accountId]);
  await pool.query("UPDATE accounts SET auth_provider='x', auth_subject='9002' WHERE id=$1", [liveOther.accountId]);

  const realFetch = global.fetch;
  let stubTweet = {
    id: '999000111222333',
    author_id: '9001',
    text: 'This noir mob RPG is wild, just robbed half of Little Italy @OmertaOnRH come join my crew!',
    created_at: new Date().toISOString(),
    entities: { urls: [{ expanded_url: 'https://www.omerta.fun/u/Live%20Louie?ref=Live%20Louie' }] },
  };
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: stubTweet }) });
  try {
    // Spoofed handle boundary must fail
    stubTweet.text = 'Check out @OmertaOnRH_fake right now!';
    const badHandle = await call('POST', '/v1/social/boost/buzz', {
      token: livePlayer.token,
      body: { proof: 'https://x.com/louie/status/999000111222333' },
    });
    assert.equal(badHandle.code, 400);
    assert.equal(badHandle.body.error, 'proof_mismatch', 'Spoofed handle suffix fails token-boundary check');

    // Stale tweet (>60m old) must fail
    stubTweet.text = 'Loving this city @OmertaOnRH join up!';
    stubTweet.created_at = new Date(Date.now() - 90 * 60 * 1000).toISOString();
    const staleRes = await call('POST', '/v1/social/boost/buzz', {
      token: livePlayer.token,
      body: { proof: 'https://x.com/louie/status/999000111222333' },
    });
    assert.equal(staleRes.code, 400);
    assert.equal(staleRes.body.error, 'proof_stale', 'Tweets older than 60m are rejected');

    // Wrong author must fail
    stubTweet.created_at = new Date().toISOString();
    stubTweet.author_id = '9999';
    const wrongAuthor = await call('POST', '/v1/social/boost/buzz', {
      token: livePlayer.token,
      body: { proof: 'https://x.com/louie/status/999000111222333' },
    });
    assert.equal(wrongAuthor.code, 400);
    assert.equal(wrongAuthor.body.error, 'not_your_post', 'Another author tweet is rejected');

    // Valid custom-wording tweet succeeds!
    stubTweet.author_id = '9001';
    const okLive = await call('POST', '/v1/social/boost/buzz', {
      token: livePlayer.token,
      body: { proof: 'https://x.com/louie/status/999000111222333' },
    });
    assert.equal(okLive.code, 200, JSON.stringify(okLive.body));
    assert.equal(okLive.body.boost.kind, 'buzz', 'Custom-worded fresh tweet with @OmertaOnRH + ?ref activates Street Buzz');

    // Reusing the SAME tweet ID for brag must fail with proof_used
    const reuseRes = await call('POST', '/v1/social/boost/brag', {
      token: livePlayer.token,
      body: { proof: 'https://x.com/louie/status/999000111222333' },
    });
    assert.equal(reuseRes.code, 400);
    assert.equal(reuseRes.body.error, 'proof_used', 'Same tweet cannot trigger multiple boosts');
  } finally {
    global.fetch = realFetch;
  }

  // ── 7. CREW MOMENTUM ON REFERRAL SPARK ──
  const rec = await mk('Recruiter Rico');
  const kid = await mk('Recruit Kid');
  const claimRef = await call('POST', '/v1/referral/claim', { token: kid.token, body: { code: rec.name } });
  assert.equal(claimRef.code, 200, JSON.stringify(claimRef.body));
  await pool.query('UPDATE account_persistent SET minted=true WHERE account_id=$1', [kid.accountId]);
  await seedCh(kid.id, `respect=${PACING.LEVEL_DIVISOR * 9}, lc_crime=10, nerve=50, cunning=150, speed=150, street_action_at=NULL`);
  Math.random = () => 0.1;
  const kidJob = await call('POST', '/v1/crimes/pick', { token: kid.token, body: { approach: 'standard' } });
  assert.equal(kidJob.code, 200);
  assert.equal((await meOf(kid.token)).activeBoost?.kind, 'crew_momentum', 'Recruit receives Crew Momentum on referral spark');
  assert.equal((await meOf(rec.token)).activeBoost?.kind, 'crew_momentum', 'Recruiter receives Crew Momentum on referral spark');

  // ── 8. §10.4 LEDGER INVARIANTS (ZERO DRIFT) ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, true, `Ledger invariants failed: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);

  console.log('✓ early-game-hooks: rookie pace, Alley Slip, Rookie Bail, Hot Hand, Fat Envelope, Free Path + starter kit, Growth-Tweet Overdrives, Crew Momentum & §10.4 zero-drift all passed');
} finally {
  Math.random = origRandom;
  delete process.env.FAT_ENVELOPE_P;
  await app.close();
}
