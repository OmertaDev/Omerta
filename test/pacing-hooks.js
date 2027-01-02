// Track B: Pacing Systems (B1 tiered dailies, B2 Fixer's Favor after jailed bust,
// B3 Rank Victory Lap, B4 Daily Hot Crime, B5 Rested Respect, B7 Earned Streak Freeze, B8 Grace Warnings).
process.env.FAT_ENVELOPE_P = '0';
process.env.CLUE_DROP_P = '0';
import assert from 'node:assert';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { CRIME_FAVOR, RANK_LAP, HOT_CRIME, hotCrimeOf, REST, STREAK, dayOf } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;
const call = async (method, url, { token, body } = {}) => {
  const res = await app.inject({ method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body });
  return { code: res.statusCode, body: res.json() };
};
const mk = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', { token, body: { name } });
  const me = (await call('GET', '/v1/me', { token })).body.character;
  return { token, id: me.id, name };
};
const seed = (id, sql) => pool.query(`UPDATE characters SET ${sql} WHERE id='${id}'`);
const acctOf = async (id) => (await pool.query('SELECT account_id a FROM characters WHERE id=$1', [id])).rows[0].a;
const withRand = async (val, fn) => {
  const orig = Math.random;
  Math.random = () => val;
  try { return await fn(); } finally { Math.random = orig; }
};

// ════════════ B1 · TIERED DAILY CONTRACTS ════════════
{
  const solo = await mk('SoloDaily');
  const d = (await call('GET', '/v1/daily', { token: solo.token })).body;
  assert.equal(d.jobs.length, 3, '3 daily contracts drawn');
  const tiers = d.jobs.map((j) => j.tier);
  assert.deepEqual(tiers, ['easy', 'medium', 'stretch'], 'exactly easy / medium / stretch');
  assert(d.jobs.every((j) => j.k !== 'dice' && !j.blocked), 'L1 solo never gets impossible dice/gang/lab dailies');
}

// ════════════ B2 · FIXER'S FAVOR AFTER JAILED BUST ════════════
{
  const p = await mk('FavorPete');
  // L5 (respect=160) so Alley Slip (L<=3) does not skip jail
  await seed(p.id, 'respect=160, energy=100, nerve=100, jail_until=NULL, street_action_at=NULL');
  const failR = await withRand(0.999, () => call('POST', '/v1/crimes/stereo', { token: p.token }));
  assert.equal(failR.code, 200);
  assert.equal(failR.body.success, false);
  assert(failR.body.jailSeconds > 0, 'L5 fail goes to jail');
  assert.equal(failR.body.fixerFavorGranted?.jobsLeft, CRIME_FAVOR.JOBS);

  const me1 = (await call('GET', '/v1/me', { token: p.token })).body.character;
  assert.equal(me1.fixerFavor?.jobsLeft, CRIME_FAVOR.JOBS, 'view() exposes fixerFavor');

  // Clear jail and pull next crime -> favor applies and is logged in rng_audit
  await seed(p.id, 'jail_until=NULL, street_action_at=NULL, nerve=100');
  const okR = await withRand(0.05, () => call('POST', '/v1/crimes/stereo', { token: p.token }));
  assert.equal(okR.code, 200);
  assert.equal(okR.body.fixerFavor?.applied, true);
  assert.equal(okR.body.fixerFavor?.jobsLeft, CRIME_FAVOR.JOBS - 1);
  assert(typeof okR.body.successChance === 'number', 'successChance disclosed when favor applies');
  const auditRow = (await pool.query(
    "SELECT outcome FROM rng_audit WHERE character_id=$1 AND action='crime:stereo' ORDER BY at DESC LIMIT 1",
    [p.id],
  )).rows[0];
  assert(auditRow && String(auditRow.outcome).includes('favor+'), `rng_audit records favor bonus (got ${auditRow?.outcome})`);
}

// ════════════ B3 · RANK VICTORY LAP ════════════
{
  const p = await mk('RankLapper');
  // Just below L10 (respect=809 -> L9; +5 respect crosses L10 Hustler rank!)
  await seed(p.id, 'respect=809, nerve=100, energy=100, jail_until=NULL, street_action_at=NULL');
  const upR = await withRand(0.05, () => call('POST', '/v1/crimes/stereo', { token: p.token }));
  assert.equal(upR.code, 200);
  const meAfter = (await call('GET', '/v1/me', { token: p.token })).body.character;
  assert(meAfter.level >= 10, 'crossed to L10 Hustler');
  assert(meAfter.rankLapSeconds > 0, 'rankLapSeconds armed on rank-up');

  // During rank lap, failing a lower-tier crime (< L10) incurs 0 jail!
  await seed(p.id, 'jail_until=NULL, street_action_at=NULL, nerve=100');
  const lapFail = await withRand(0.999, () => call('POST', '/v1/crimes/stereo', { token: p.token }));
  assert.equal(lapFail.body.rankLap, true, 'rankLap active on prior-tier crime');
  assert.equal(lapFail.body.jailSeconds, 0, 'no jail on prior-tier crime during rank lap');
}

// ════════════ B4 · DAILY HOT CRIME ════════════
{
  const p = await mk('HotCrimeJoe');
  await seed(p.id, 'respect=1000, nerve=100, energy=100, jail_until=NULL, street_action_at=NULL');
  const me = (await call('GET', '/v1/me', { token: p.token })).body.character;
  const hot = hotCrimeOf(dayOf(), me.level);
  assert(hot && me.hotCrime?.id === hot.id && me.hotCrime?.mult === HOT_CRIME.CASH_MULT, 'view() exposes daily hotCrime');
  const hotR = await withRand(0.05, () => call('POST', `/v1/crimes/${hot.id}`, { token: p.token }));
  assert.equal(hotR.code, 200);
  assert.equal(hotR.body.hotCrime, true, 'doCrime flags hotCrime=true');
}

// ════════════ B5 · RESTED RESPECT BONUS ════════════
{
  const p = await mk('RestedRay');
  // Simulate 5 hours idle (> 2h MIN_IDLE_MS)
  await seed(p.id, "respect=200, nerve=100, energy=100, jail_until=NULL, street_action_at=now() - interval '5 hours', rested_at=now() - interval '5 hours'");
  const meBefore = (await call('GET', '/v1/me', { token: p.token })).body.character;
  assert(meBefore.restedRespect >= 50, `restedRespect previewed (got ${meBefore.restedRespect})`);
  const r = await withRand(0.05, () => call('POST', '/v1/crimes/stereo', { token: p.token }));
  assert.equal(r.code, 200);
  assert(r.body.rested && r.body.rested.used > 0, `rested respect spent on crime (${JSON.stringify(r.body.rested)})`);
}

// ════════════ B7 · EARNED STREAK FREEZE ════════════
{
  const p = await mk('StreakFreezeSal');
  const acct = await acctOf(p.id);
  const today = dayOf();
  // Seed day 6 yesterday so today's claim crosses day 7 milestone and earns 1 freeze
  await pool.query(
    'UPDATE account_persistent SET login_streak=6, login_day=$2, streak_best=6, streak_milestone=0, streak_freezes=0 WHERE account_id=$1',
    [acct, today - 1],
  );
  const c7 = await call('POST', '/v1/streak/claim', { token: p.token });
  assert.equal(c7.code, 200, `claim day 7: ${JSON.stringify(c7.body)}`);
  assert.equal(c7.body.streak, 7);
  assert.equal(c7.body.freezeEarned, true, 'day-7 milestone earns a streak freeze');
  assert.equal(c7.body.streakFreezes, 1);

  // Simulate missing 1 day (login_day = today - 2) -> freeze preserves streak to day 8!
  await pool.query('UPDATE account_persistent SET login_day=$2 WHERE account_id=$1', [acct, today - 2]);
  await pool.query("DELETE FROM account_daily_claims WHERE account_id=$1 AND scope='daily_streak' AND day=$2", [acct, today]);
  const c8 = await call('POST', '/v1/streak/claim', { token: p.token });
  assert.equal(c8.code, 200, `claim with freeze: ${JSON.stringify(c8.body)}`);
  assert.equal(c8.body.streak, 8, '1-day miss preserved by streak freeze');
  assert.equal(c8.body.freezeUsed, true);
  assert.equal(c8.body.streakFreezes, 0);
}

// ════════════ B8 · GRACE WARNINGS (DAY ALERTS) ════════════
{
  const p = await mk('GraceWarn');
  await seed(p.id, "respect=2000, cash=500000, crew=2, crew_paid_at=now() - interval '30 hours'");
  await pool.query(
    "INSERT INTO businesses (id, character_id, kind, tier, upkeep_at, last_collect_at) VALUES ('biz-cool-1', $1, 'newsstand', 1, now() - interval '55 hours', now())",
    [p.id],
  );
  const dayR = await call('GET', '/v1/day', { token: p.token });
  assert.equal(dayR.code, 200);
  const alertIds = (dayR.body.alerts || []).map((a) => a.id);
  assert(alertIds.includes('fronts_cooling'), `fronts_cooling alert present (got ${alertIds})`);
  assert(alertIds.includes('crew_idle'), `crew_idle alert present (got ${alertIds})`);
}

// Ledger invariants check (non-seeded checks)
const inv = await runLedgerInvariants(pool, { alert: false });
for (const c of inv.checks) {
  if (c.name === 'character cash') continue;
  assert.equal(Number(c.drift), 0, `ledger invariant ${c.name} drift must be 0 (got ${c.drift})`);
}

console.log('✓ pacing-hooks (B1 tiered dailies, B2 fixer favor, B3 rank lap, B4 hot crime, B5 rested respect, B7 streak freeze, B8 grace warnings) passed');
await app.close();
