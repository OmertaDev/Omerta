// GENESIS QUALIFICATION PASSPORT (/v1/qualification + /v1/home.qualification)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { dayOf } from '../src/rules.js';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: body,
  });
  return { code: res.statusCode, body: res.json() };
};

// 1. Unauthenticated access is refused.
{
  const unauth = await call('GET', '/v1/qualification');
  assert.equal(unauth.code, 401, 'qualification passport requires authentication');
}

// 2. Fresh human character starts at 0 qualifying days, 0 ETH cap, 4 non-empty tiers, and matches /v1/home.
const guest = await call('POST', '/v1/auth/guest');
const token = guest.body.token;
await call('POST', '/v1/character', { token, body: { name: 'Qual Starter' } });
const me = (await call('GET', '/v1/me', { token })).body;
const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.character.id])).rows[0].account_id;

{
  const solo = await call('GET', '/v1/qualification', { token });
  assert.equal(solo.code, 200);
  const q = { ...solo.body };
  delete q.character;
  assert.equal(q.windowDays, 5);
  assert.equal(q.qualifyingDays, 0);
  assert.equal(q.playedToday, false);
  assert.equal(q.walletLinked, false);
  assert.equal(q.characterMinted, false);
  assert.equal(q.currentCapEth, '0');
  assert.equal(q.nextCapEth, '0.5');
  assert.equal(q.nextTierDays, 1);
  assert.equal(q.tiers.length, 4);
  assert.deepEqual(q.tiers.map((t) => [t.daysLabel, t.maxContributionEth, t.reached]), [
    ['Day 1', '0.5', false],
    ['Day 2', '1', false],
    ['Day 3', '2.5', false],
    ['Days 4–5', '5', false],
  ]);

  const home = await call('GET', '/v1/home', { token });
  assert.equal(home.code, 200);
  assert.deepEqual(home.body.qualification, q, '/v1/home.qualification matches /v1/qualification');
}

// 3. Repeated actions on the same UTC day count once (Day 1 -> 0.5 ETH); distinct UTC days advance tiers up to 5 ETH.
{
  const today = dayOf();
  await pool.query(
    `INSERT INTO activity_log (account_id, day, tag, n) VALUES
       ($1, $2, 'crime', 4),
       ($1, $2, 'train', 3)`,
    [accountId, today],
  );
  const d1 = (await call('GET', '/v1/qualification', { token })).body;
  assert.equal(d1.qualifyingDays, 1, 'multiple actions on the same UTC day count as 1 qualifying day');
  assert.equal(d1.playedToday, true);
  assert.equal(d1.currentCapEth, '0.5');
  assert.equal(d1.nextCapEth, '1');
  assert.equal(d1.nextTierDays, 2);
  assert.equal(d1.statusTone, 'progress', 'without linked wallet, status stays progress');

  await pool.query(
    'UPDATE account_persistent SET wallet_address=$2, minted=true, mint_credits=1 WHERE account_id=$1',
    [accountId, '0x1111111111111111111111111111111111111111'],
  );
  const linked = (await call('GET', '/v1/qualification', { token })).body;
  assert.equal(linked.walletLinked, true);
  assert.equal(linked.characterMinted, true);
  assert.equal(linked.mintCredits, 1);
  assert.equal(linked.statusTone, 'ready');
  assert.equal(linked.statusLabel, '0.5 ETH cap tracked');

  // Days 2, 3, 4, 5, and 6 -> caps at 5 qualifying days and 5 ETH max contribution.
  for (const offset of [1, 2, 3, 4, 5]) {
    await pool.query(
      'INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1, $2, $3, 1)',
      [accountId, today - offset, 'crime'],
    );
  }
  const capped = (await call('GET', '/v1/qualification', { token })).body;
  assert.equal(capped.qualifyingDays, 5, 'qualifyingDays caps at the 5-day window');
  assert.equal(capped.currentCapEth, '5');
  assert.equal(capped.nextCapEth, null);
  assert.equal(capped.nextTierDays, null);
  assert.deepEqual(capped.tiers.map((t) => t.reached), [true, true, true, true]);
}

// 4. Autonomous agent accounts never accrue player-tranche caps even with recorded activity.
{
  const bootstrapSecret = crypto.randomBytes(32).toString('base64url');
  const agentAuth = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret } });
  assert.equal(agentAuth.code, 200);
  const agentToken = agentAuth.body.token;
  await call('POST', '/v1/character', { token: agentToken, body: { name: 'Qual Agent' } });
  const agentMe = (await call('GET', '/v1/me', { token: agentToken })).body;
  const agentAccountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [agentMe.character.id])).rows[0].account_id;
  await pool.query(
    'INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1, $2, $3, 5)',
    [agentAccountId, dayOf(), 'crime'],
  );
  const aq = (await call('GET', '/v1/qualification', { token: agentToken })).body;
  assert.equal(aq.qualifyingDays, 0);
  assert.equal(aq.currentCapEth, '0');
  assert.equal(aq.nextCapEth, null);
  assert.equal(aq.statusTone, 'agent');
  assert.deepEqual(aq.tiers.map((t) => t.reached), [false, false, false, false]);
}

await app.close();
console.log('✅ qualification passport test passed — 5-day UTC activity tiers, wallet/mint readiness, agent exclusion, and /v1/home parity verified');
