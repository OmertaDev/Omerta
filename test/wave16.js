// WAVE 16 — Passwordless email magic-link / 6-digit cross-device login & guest upgrade,
// unified daily check-in + streak endpoint, Levels 1-15 push-your-luck crime micro-beat,
// and consolidated flagship leaderboard directory.
process.env.MOD_KEY = 'test-mod-key';
process.env.EMAIL_API_KEY = 'test-email-key-wave16';
process.env.RATE_LIMIT = 'off';

import assert from 'node:assert/strict';
import { buildServer } from './server-fixture.js';
import { __setSender } from '../src/dispatch.ts';
import { runLedgerInvariants } from '../src/invariants.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: body,
  });
  return { code: res.statusCode, body: res.json(), headers: res.headers };
};

const mk = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `created ${name}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId };
};

try {
  // 1) Email magic-link / 6-digit login & guest upgrade
  const sentEmails = [];
  __setSender(async (to, subject, html, text) => {
    sentEmails.push({ to, subject, html, text });
    return true;
  });

  const rules = await call('GET', '/v1/rules');
  assert.equal(rules.body.auth.emailAuth, true, '/v1/rules advertises emailAuth when EMAIL_API_KEY is set');

  const guest = await mk('Email Upgrade Frankie');
  const startUpgrade = await call('POST', '/v1/auth/email/start', {
    token: guest.token,
    body: { email: 'Frankie@Example.COM' },
  });
  assert.equal(startUpgrade.code, 200);
  assert.equal(startUpgrade.body.purpose, 'upgrade');
  assert.equal(sentEmails.length, 1);
  const upCodeMatch = sentEmails[0].text.match(/\b(\d{6})\b/);
  assert(upCodeMatch, 'email contains 6-digit code');
  assert(sentEmails[0].html.includes('#emailVerify='), 'email contains one-click magic link');

  // Cooldown prevents immediate spam
  const spamAttempt = await call('POST', '/v1/auth/email/start', {
    token: guest.token,
    body: { email: 'frankie@example.com' },
  });
  assert.equal(spamAttempt.code, 400);
  assert.equal(spamAttempt.body.error, 'cooldown');

  // Wrong code increments attempts and rejects
  const badVerify = await call('POST', '/v1/auth/email/verify', {
    token: guest.token,
    body: { email: 'frankie@example.com', code: '000000' },
  });
  assert.equal(badVerify.code, 400);
  assert.equal(badVerify.body.error, 'bad_code');

  // Right code upgrades guest in place (preserving character & cash!)
  const okUpgrade = await call('POST', '/v1/auth/email/verify', {
    token: guest.token,
    body: { email: 'frankie@example.com', code: upCodeMatch[1] },
  });
  assert.equal(okUpgrade.code, 200);
  assert.equal(okUpgrade.body.upgraded, true);
  assert.equal(okUpgrade.body.email, 'frankie@example.com');
  const upgradedMe = (await call('GET', '/v1/me', { token: okUpgrade.body.token })).body.character;
  assert.equal(upgradedMe.id, guest.id, 'email upgrade preserves existing character');
  assert.equal((await pool.query('SELECT auth_provider FROM accounts WHERE id=$1', [guest.accountId])).rows[0].auth_provider, 'email');

  // Replay of consumed code fails closed
  const replayVerify = await call('POST', '/v1/auth/email/verify', {
    body: { email: 'frankie@example.com', code: upCodeMatch[1] },
  });
  assert.equal(replayVerify.code, 400);

  // Cross-device sign-in on existing email account recovers the SAME character
  await pool.query('UPDATE email_auth_codes SET created_at = now() - interval \'2 minutes\'');
  const startLogin = await call('POST', '/v1/auth/email/start', {
    body: { email: 'frankie@example.com' },
  });
  assert.equal(startLogin.code, 200);
  assert.equal(startLogin.body.purpose, 'login');
  const loginCode = sentEmails[1].text.match(/\b(\d{6})\b/)[1];
  const okLogin = await call('POST', '/v1/auth/email/verify', {
    body: { email: 'frankie@example.com', code: loginCode },
  });
  assert.equal(okLogin.code, 200);
  assert.equal(okLogin.body.created, false);
  assert.equal(okLogin.body.upgraded, false);
  const crossDeviceMe = (await call('GET', '/v1/me', { token: okLogin.body.token })).body.character;
  assert.equal(crossDeviceMe.id, guest.id, 'cross-device email login lands on the same street');

  // 2) Unified Daily Check-In (`POST /v1/daily/checkin`)
  const dailyUser = await mk('Unified Daily Sal');
  await pool.query('UPDATE characters SET energy=10 WHERE id=$1', [dailyUser.id]);
  const dayBefore = (await call('GET', '/v1/day', { token: dailyUser.token })).body;
  assert.equal(dayBefore.unifiedCheckin.available, true);
  assert.equal(dayBefore.unifiedCheckin.actionPath, '/v1/daily/checkin');

  const unified = await call('POST', '/v1/daily/checkin', { token: dailyUser.token, body: {} });
  assert.equal(unified.code, 200);
  assert.equal(unified.body.unified, true);
  assert(unified.body.checkin?.pay > 0, 'unified checkin paid daily check-in cash');
  assert(unified.body.streak?.cash > 0, 'unified checkin paid streak cash');
  assert.equal(unified.body.energyGained, 20, 'unified checkin awarded +20 energy');
  assert.equal(unified.body.totalCash, unified.body.checkin.pay + unified.body.streak.cash);

  // Second call returns done
  const unifiedAgain = await call('POST', '/v1/daily/checkin', { token: dailyUser.token, body: {} });
  assert.equal(unifiedAgain.code, 400);
  assert.equal(unifiedAgain.body.error, 'done');

  const dayAfter = (await call('GET', '/v1/day', { token: dailyUser.token })).body;
  assert.equal(dayAfter.unifiedCheckin.available, false);
  assert.equal(dayAfter.items.find((i) => i.id === 'streak').state, 'done');

  // 3) Levels 1-15 Push-Your-Luck Crime Micro-Beat (`POST /v1/crimes/push-luck`)
  const rookie = await mk('Lucky Louie');
  // Seed guaranteed high cunning/speed (still Level 1) so starter crime succeeds reliably (pick caps at 95%)
  let jobRes = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    await pool.query('UPDATE characters SET cunning=80, speed=80, nerve=20, heat=0, health=100, jail_until=NULL, hosp_until=NULL, lc_crime=0, street_action_at=NULL WHERE id=$1', [rookie.id]);
    jobRes = await call('POST', '/v1/crimes/pick', { token: rookie.token, body: { approach: 'standard' } });
    assert.equal(jobRes.code, 200);
    if (jobRes.body.success) break;
  }
  assert.equal(jobRes.body.success, true);
  assert.equal(jobRes.body.pushLuck?.available, true, 'L1-15 crime success opens a 60s push-your-luck window');
  assert(jobRes.body.pushLuck.potentialBonus > 0);

  // Pin WIN -> pays bonusCash & bonusRep, consumes window
  process.env.PUSH_LUCK_P = '1';
  const winRes = await call('POST', '/v1/crimes/push-luck', { token: rookie.token, body: {} });
  assert.equal(winRes.code, 200);
  assert.equal(winRes.body.win, true);
  assert(winRes.body.bonusCash > 0);
  assert(winRes.body.bonusRep > 0);

  // Immediate replay rejected as expired
  const replayLuck = await call('POST', '/v1/crimes/push-luck', { token: rookie.token, body: {} });
  assert.equal(replayLuck.code, 400);
  assert.equal(replayLuck.body.error, 'expired');

  // Re-open window and pin BUST -> fines into street_tax & jails 30s
  await pool.query(
    `UPDATE character_tactical_state SET push_luck_until=now()+interval '60 seconds', push_luck_crime='pick', push_luck_pot=200 WHERE actor_id=$1`,
    [rookie.id],
  );
  process.env.PUSH_LUCK_P = '0';
  const bustRes = await call('POST', '/v1/crimes/push-luck', { token: rookie.token, body: {} });
  assert.equal(bustRes.code, 200);
  assert.equal(bustRes.body.win, false);
  assert.equal(bustRes.body.fine, 120);
  assert.equal(bustRes.body.jailSeconds, 30);
  delete process.env.PUSH_LUCK_P;

  // 4) Flagship Leaderboard Directory (`GET /v1/leaderboard/flagship`)
  const flagship = await call('GET', '/v1/leaderboard/flagship', { token: dailyUser.token });
  assert.equal(flagship.code, 200);
  assert.equal(flagship.body.pillars.length, 6, 'flagship consolidates all 6 core pillars');
  assert.deepEqual(
    flagship.body.pillars.map((p) => p.id),
    ['city', 'families', 'hitmen', 'tycoons', 'agents', 'recruiters'],
  );
  assert(flagship.body.you, 'includes caller personal City Standing summary');

  // 5) §10.4 Ledger invariants remain exact (zero cash/omr/cb/ammo drift!)
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, true, `all §10.4 invariants must hold exact: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);

  console.log('✅ WAVE 16 test passed — email magic-link/6-digit login & guest upgrade, unified daily check-in + streak, L1-15 push-your-luck crime micro-beat, flagship leaderboard directory, and exact §10.4 invariants verified.');
} finally {
  delete process.env.PUSH_LUCK_P;
  delete process.env.EMAIL_API_KEY;
  await app.close();
}
