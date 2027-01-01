import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from '../src/server.ts';
import { clearArenaCache } from '../src/arena.ts';

process.env.RATE_LIMIT = 'off';
process.env.STANDING_CACHE_MS = '0';

const app = await buildServer();
const pool = app.pool;

try {
  // 1. Verify migrations/0003_hot_read_indexes.sql applied and recorded in schema_migrations.
  const migRows = (await pool.query("SELECT id FROM schema_migrations WHERE id='0003_hot_read_indexes'")).rows;
  assert.equal(migRows.length, 1, '0003_hot_read_indexes recorded in schema_migrations on boot');

  const expectedIndexes = [
    'idx_bespoke_pieces_account_made',
    'idx_gala_guests_guest_at',
    'idx_bleed_outs_victim_account_bleeding',
    'idx_bleed_outs_killer_account_bleeding',
    'idx_telemetry_account_event_at_id',
    'idx_business_b2b_orders_status_price',
    'idx_crew_heists_status_created',
    'idx_world_raids_status_created',
    'idx_estates_gala_until',
    'idx_cash_auction_bids_account',
    'idx_cash_auction_bids_concession_top',
    'idx_agent_retainers_completed_at',
    'idx_businesses_acquired_at',
    'idx_syndicate_warrants_created_at',
  ];
  const idxRes = await pool.query(
    'SELECT indexname FROM pg_indexes WHERE indexname = ANY($1::text[])',
    [expectedIndexes],
  );
  const present = new Set(idxRes.rows.map((r) => r.indexname));
  for (const name of expectedIndexes) {
    assert.ok(present.has(name), `expected hot-read index ${name} to exist`);
  }

  // Instrument pool.query + client.query to enforce hard query-count regression ceilings.
  let queryCount = 0;
  let counting = false;
  const origQuery = pool.query.bind(pool);
  pool.query = async (...args) => {
    if (counting) queryCount++;
    return origQuery(...args);
  };
  const origConnect = pool.connect.bind(pool);
  pool.connect = async (...args) => {
    const client = await origConnect(...args);
    const origClientQuery = client.query.bind(client);
    client.query = async (...cArgs) => {
      if (counting) queryCount++;
      return origClientQuery(...cArgs);
    };
    return client;
  };

  const call = async (method, url, { token, body } = {}) => {
    const res = await app.inject({
      method,
      url,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: body,
    });
    return { status: res.statusCode, headers: res.headers, body: res.json() };
  };

  const countQueries = async (fn) => {
    queryCount = 0;
    counting = true;
    try {
      const res = await fn();
      return { res, queries: queryCount };
    } finally {
      counting = false;
    }
  };

  // 2. Verify /v1/opportunities works for authenticated account WITHOUT a character yet (no_character fallback).
  const regNoChar = await call('POST', '/v1/auth/agent', {
    body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') },
  });
  assert.equal(regNoChar.status, 200);
  const noCharOpp = await call('GET', '/v1/opportunities', { token: regNoChar.body.token });
  assert.equal(noCharOpp.status, 200, 'authed /v1/opportunities without character falls back cleanly');
  assert.ok(Array.isArray(noCharOpp.body.opportunities), 'opportunities array present on no-character fallback');

  // 3. Seed realistic mid-game agent actor (gang + car + business + level 15).
  const reg = await call('POST', '/v1/auth/agent', {
    body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') },
  });
  assert.equal(reg.status, 200);
  const token = reg.body.token;
  await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  const mk = await call('POST', '/v1/character', { token, body: { name: 'Read Guard Boss' } });
  assert.equal(mk.status, 200);
  const meInit = await call('GET', '/v1/me', { token });
  const chId = meInit.body.character.id;
  await origQuery(
    'UPDATE characters SET respect=400000, cash=1000000, bank=100000, energy=100, nerve=25 WHERE id=$1',
    [chId],
  );
  await origQuery(
    "INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1, $2, 'sedan', 'clean', 0)",
    [crypto.randomUUID(), chId],
  );
  const gangRes = await call('POST', '/v1/gangs', { token, body: { name: 'Read Guard Family', tag: 'RGF' } });
  assert.equal(gangRes.status, 200, `gang create failed: ${JSON.stringify(gangRes.body)}`);
  const bizRes = await call('POST', '/v1/business/laundromat/buy', { token });
  assert.equal(bizRes.status, 200, `business buy failed: ${JSON.stringify(bizRes.body)}`);

  // Warm once so one-time metadata probes (e.g. ordinance table existence cache) settle.
  await call('GET', '/v1/agent/turn', { token });

  // 4. Enforce strict query-count ceilings and response integrity on hot read routes.
  const meMeas = await countQueries(() => call('GET', '/v1/me', { token }));
  assert.equal(meMeas.res.status, 200);
  assert.equal(meMeas.res.body.character.name, 'Read Guard Boss');
  assert.equal(meMeas.res.body.character.businesses.length, 1);
  assert.ok(meMeas.queries <= 8, `GET /v1/me ran ${meMeas.queries} queries (ceiling 8; baseline was 20)`);

  const oppPubMeas = await countQueries(() => call('GET', '/v1/opportunities'));
  assert.equal(oppPubMeas.res.status, 200);
  assert.ok(oppPubMeas.res.body.niches?.arbitrage, 'public opportunities includes arbitrage niche');
  assert.ok(oppPubMeas.queries <= 10, `GET /v1/opportunities (public) ran ${oppPubMeas.queries} queries (ceiling 10; baseline was 38)`);

  const oppAuthMeas = await countQueries(() => call('GET', '/v1/opportunities', { token }));
  assert.equal(oppAuthMeas.res.status, 200);
  assert.ok(oppAuthMeas.res.body.summary, 'auth opportunities includes summary');
  assert.ok(oppAuthMeas.queries <= 18, `GET /v1/opportunities (auth) ran ${oppAuthMeas.queries} queries (ceiling 18; baseline was 70)`);

  const turnCompactMeas = await countQueries(() => call('GET', '/v1/agent/turn?compact=1', { token }));
  assert.equal(turnCompactMeas.res.status, 200);
  assert.ok(Array.isArray(turnCompactMeas.res.body.actions), 'compact agent turn returns ranked actions');
  assert.ok(turnCompactMeas.queries <= 105, `GET /v1/agent/turn?compact=1 ran ${turnCompactMeas.queries} queries (ceiling 105; baseline was 181)`);

  const turnFullMeas = await countQueries(() => call('GET', '/v1/agent/turn', { token }));
  assert.equal(turnFullMeas.res.status, 200);
  assert.equal(turnFullMeas.res.body.exploration?.catalog?.count, 40);
  assert.ok(turnFullMeas.queries <= 185, `GET /v1/agent/turn ran ${turnFullMeas.queries} queries (ceiling 185; baseline was 255)`);

  // 5. Verify /v1/arena sets Cache-Control header, preserves agent empire holdings, and stays within ceiling.
  clearArenaCache(pool);
  const arenaMeas = await countQueries(() => call('GET', '/v1/arena'));
  assert.equal(arenaMeas.res.status, 200);
  assert.equal(
    arenaMeas.res.headers['cache-control'],
    'public, max-age=45, stale-while-revalidate=120',
    'GET /v1/arena sets public SWR Cache-Control header',
  );
  const bossEntry = (arenaMeas.res.body.leaderboard || []).find((a) => a.name === 'Read Guard Boss');
  assert.ok(bossEntry, 'arena board includes living agent Read Guard Boss');
  assert.equal(bossEntry.empireHoldings.fronts, 1, 'arena batched metrics preserve business front count');
  assert.equal(bossEntry.empireHoldings.fleet, 1, 'arena batched metrics preserve car fleet count');
  assert.ok(arenaMeas.queries <= 16, `GET /v1/arena (cold) ran ${arenaMeas.queries} queries (ceiling 16; baseline was 33)`);

  console.log(
    `✅ Hot-read hardening passed (indexes: ${expectedIndexes.length}, /v1/me=${meMeas.queries}q, /v1/opportunities pub=${oppPubMeas.queries}q auth=${oppAuthMeas.queries}q, /v1/agent/turn compact=${turnCompactMeas.queries}q full=${turnFullMeas.queries}q, /v1/arena=${arenaMeas.queries}q)`,
  );
} finally {
  await app.close();
}
