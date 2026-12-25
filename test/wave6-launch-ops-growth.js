// Wave 6: Launch Ops, Board-Floor Hardening, Public ETag Caching, Caper Front Door & Starter Kit.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServer } from './server-fixture.js';
import { runHouseAgents } from '../src/house-agents.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { clearPublicJsonCache } from '../src/public-cache.ts';
import * as G from '../src/game.ts';
import * as Favors from '../src/favors.ts';

process.env.RATE_LIMIT = 'off';
process.env.PUBLIC_READ_CACHE_MS = '15000';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 1. Static hygiene, duplicate media removal & starter kit checks ──
{
  const removedDups = [
    'public/art/grand-strategy/city-atlas.mp4',
    'public/art/grand-strategy/district-brick.mp4',
    'public/art/grand-strategy/district-canal.mp4',
    'public/art/grand-strategy/district-cathedral.mp4',
    'public/art/grand-strategy/district-docks.mp4',
    'public/art/grand-strategy/district-foundry.mp4',
    'public/art/grand-strategy/district-neon.mp4',
    'public/art/hype/outfit-volkov__9x16.mp4',
  ];
  for (const rel of removedDups) {
    assert.equal(fs.existsSync(path.join(root, rel)), false, `duplicate media removed: ${rel}`);
  }

  for (const rel of [
    'examples/starter-bot/node-bot.mjs',
    'examples/starter-bot/python-bot.py',
    'docs/AGENT-STARTER-KIT.md',
    'tools/offload-media-r2.mjs',
  ]) {
    assert.equal(fs.existsSync(path.join(root, rel)), true, `expected deliverable exists: ${rel}`);
  }

  const landingSrc = fs.readFileSync(path.join(root, 'public/landing-loader.js'), 'utf8');
  assert(landingSrc.includes("nextUrl.searchParams.set('caperAuto', '1')"), 'landing-loader passes caperAuto=1');

  const progressionSrc = fs.readFileSync(path.join(root, 'public/ux-progression.js'), 'utf8');
  assert(progressionSrc.includes("const initialCaperAuto = urlParams.get('caperAuto') === '1'"), 'ux-progression reads caperAuto=1');
  assert(progressionSrc.includes('Save Your Street'), 'ux-progression prompts guest save after Caper run');
}

// ── 2. Live HTTP + DB Integration Checks ──
const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, headers } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method !== 'GET' && method !== 'HEAD' ? { 'idempotency-key': crypto.randomUUID() } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(headers || {}),
    },
    ...(body ? { payload: JSON.stringify(body) } : {}),
  });
  let parsed = null;
  try { parsed = res.body ? JSON.parse(res.body) : null; } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed, headers: res.headers, raw: res.body };
};

try {
  // ── 2a. Public ETag + HTTP 304 caching across city, districts, gangs & OpenAPI routes ──
  clearPublicJsonCache();
  for (const route of [
    '/v1/city',
    '/v1/districts',
    '/v1/gangs',
    '/openapi.json',
    '/openapi/core.json',
    '/openapi/syndicate.json',
    '/openapi/markets.json',
  ]) {
    const first = await call('GET', route);
    assert.equal(first.code, 200, `${route} first GET should be 200`);
    const etag = first.headers.etag;
    assert(typeof etag === 'string' && etag.length > 4, `${route} emits ETag header`);
    const second = await call('GET', route, { headers: { 'if-none-match': etag } });
    assert.equal(second.code, 304, `${route} returns 304 on matching If-None-Match`);
  }

  // ── 2b. /caper/:code share card includes caperAuto=1 CTA ──
  const caperCard = await call('GET', '/caper/WAVE6TEST');
  assert.equal(caperCard.code, 200, '/caper/:code responds 200');
  assert(String(caperCard.raw).includes('caperAuto=1'), '/caper/:code CTA includes caperAuto=1');

  // ── 2c. Public unauthenticated GET /v1/opportunities + House-Agent trunk headroom scaling ──
  await runHouseAgents(pool, { force: true, maxTurns: 0 });
  const houseRows = (await pool.query(
    `SELECT c.id, c.account_id, c.name, c.cash, c.bank, c.loc
       FROM characters c
       JOIN accounts a ON a.id = c.account_id
      WHERE c.alive AND a.auth_provider = 'agent' AND a.auth_subject LIKE 'house_agent:%'
      ORDER BY a.auth_subject ASC`,
  )).rows;
  assert(houseRows.length >= 4, `house agents bootstrapped (${houseRows.length})`);

  // Cancel any public favors posted during initial bootstrap before testing trunk-headroom scaling.
  const initFavors = (await pool.query(
    `SELECT f.id, f.poster_character FROM public_favors pf JOIN favors f ON f.id = pf.favor_id WHERE f.status = 'open'`,
  )).rows;
  for (const sf of initFavors) {
    const poster = houseRows.find((r) => r.id === sf.poster_character);
    if (poster) {
      await G.withCharacter(pool, poster.account_id, async (ch, client, ctx) => {
        await Favors.cancelFavor(ch, sf.id, client, ctx);
      });
    }
  }

  // Fund house agents cleanly in bank + fill trunks to cap-1 (leaving 1 slot) BEFORE board-floor seeding.
  const caps = new Map();
  for (const h of houseRows) {
    await pool.query('UPDATE characters SET bank = bank + 250000 WHERE id = $1', [h.id]);
    await pool.query(
      `INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', 250000, 'crime:pick')`,
      [crypto.randomUUID(), h.id],
    );
    const { cap } = await G.withCharacter(pool, h.account_id, async (_ch, _client, ctx) => ({ cap: G.trunkCap(ctx) }));
    assert(Number.isInteger(cap) && cap >= 10, `expected valid trunkCap (got ${cap})`);
    caps.set(h.id, cap);
    await pool.query('DELETE FROM character_cargo WHERE character_id = $1', [h.id]);
    const fill = Math.max(0, cap - 1);
    if (fill > 0) {
      await pool.query(
        'INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, $2, $3)',
        [h.id, 'gin', fill],
      );
    }
  }

  // Seed one open undirected collateral loan request so both offers & requests are exercised publicly.
  const borrower = houseRows[0];
  await pool.query(
    `INSERT INTO collateral_loan_requests
       (id, borrower_id, borrower_account, borrower_name, district, principal, max_vig_bps, due_hours, collateral_car_id, collateral_omr, status, expires_at)
     VALUES ($1, $2, $3, $4, $5, 12000, 1200, 48, NULL, 0, 'open', NOW() + INTERVAL '24 hours')`,
    [crypto.randomUUID(), borrower.id, borrower.account_id, borrower.name, borrower.loc || 'docks'],
  );

  // Trigger board-floor cycle: should post loan offer + public favor scaled to qty=1 (1 free trunk slot).
  await runHouseAgents(pool, { force: true, maxTurns: 0 });

  clearPublicJsonCache();
  const pubOpp = await call('GET', '/v1/opportunities');
  assert.equal(pubOpp.code, 200, 'public GET /v1/opportunities succeeds');
  assert(
    Number(pubOpp.body.counts?.loans || 0) >= 1,
    `public /v1/opportunities exposes open undirected loan offers (counts=${JSON.stringify(pubOpp.body.counts)})`,
  );
  const pubLoan = (pubOpp.body.opportunities || []).find((o) => o.type === 'loan');
  assert(pubLoan, 'public /v1/opportunities contains a loan opportunity');
  assert.equal(pubLoan.loanId, null, 'public loan offer ID is redacted');
  assert.equal(pubLoan.endpoint, 'POST /v1/loans/:id/take', 'public loan endpoint is parameterized');
  assert(pubLoan.owed > pubLoan.principal, 'public loan offer includes owed amount');
  assert(
    Number(pubOpp.body.counts?.loanRequests || 0) >= 1,
    `public /v1/opportunities exposes open collateral loan requests (counts=${JSON.stringify(pubOpp.body.counts)})`,
  );
  const pubReq = (pubOpp.body.opportunities || []).find((o) => o.type === 'loan_request');
  assert(pubReq, 'public /v1/opportunities contains a loan_request opportunity');
  assert.equal(pubReq.requestId, null, 'public loan request ID is redacted');
  assert.equal(pubReq.endpoint, 'POST /v1/loans/requests/:id/fund', 'public loan_request endpoint is parameterized');

  // ── 2d. Verify public_favor scaled to 1 free slot, then cancel cleanly & verify full-trunk skip ──
  const scaledFavors = (await pool.query(
    `SELECT f.id, f.qty, f.poster_character
       FROM public_favors pf
       JOIN favors f ON f.id = pf.favor_id
      WHERE f.status = 'open'`,
  )).rows;
  assert(scaledFavors.length >= 1, 'house agent posts public favor scaled to 1 free trunk slot');
  assert.equal(Number(scaledFavors[0].qty), 1, 'favor qty scaled down to available trunk headroom (1)');

  // Cancel open public favors cleanly via Favors.cancelFavor so escrow refunds without §10.4 drift
  for (const sf of scaledFavors) {
    const poster = houseRows.find((r) => r.id === sf.poster_character);
    if (poster) {
      await G.withCharacter(pool, poster.account_id, async (ch, client, ctx) => {
        await Favors.cancelFavor(ch, sf.id, client, ctx);
      });
    }
  }
  for (const h of houseRows) {
    const cap = caps.get(h.id);
    await pool.query('DELETE FROM character_cargo WHERE character_id = $1', [h.id]);
    await pool.query(
      'INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, $2, $3)',
      [h.id, 'gin', cap],
    );
  }
  const skippedCycle = await runHouseAgents(pool, { force: true, maxTurns: 0 });
  assert.equal(typeof skippedCycle.acted, 'number', 'house-agent cycle finishes cleanly when trunks are full');
  const openAfterFull = Number((await pool.query(
    `SELECT COUNT(*) n FROM public_favors pf JOIN favors f ON f.id = pf.favor_id WHERE f.status = 'open'`,
  )).rows[0].n);
  assert.equal(openAfterFull, 0, 'house agent skips public favor cleanly when all trunks are full');

  // ── 2e. §10.4 zero-drift ledger invariant ──
  const inv = await runLedgerInvariants(pool);
  assert.equal(inv.ok, true, `§10.4 ledger invariants hold: ${JSON.stringify(inv.checks.filter(c => !c.ok))}`);
  console.log('wave6-launch-ops-growth: ALL PASS');
} finally {
  await app.close();
}
