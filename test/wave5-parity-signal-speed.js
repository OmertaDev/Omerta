// Wave 5: Parity, Signal & Speed regression suite.
// Verifies UI parity wiring, live Blotter & Arena signal filtering, House-Agent bank-backed
// board liquidity (zero circular self-retainers + §10.4 zero drift), Commission civic/cartel
// auto-seating with clean rollover reset, public ETag/304 TTL caching, and omerta-mcp 4-tool parity.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { runHouseAgents } from '../src/house-agents.ts';
import { clearPublicJsonCache } from '../src/public-cache.ts';
import { runSeasonRollover } from '../src/worker.ts';
import { seasonIdxOf } from '../src/rules.ts';

process.env.RATE_LIMIT = 'off';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 1. UI Parity, Asset Cleanup & Progressive Disclosure ──
{
  const minigameSrc = fs.readFileSync(path.join(root, 'public/ux-crime-minigame.js'), 'utf8');
  assert(minigameSrc.includes('response?.body?.autoCrack'), 'ux-crime-minigame reads autoCrack status');
  assert(minigameSrc.includes('closeWithTimer({ autoCrack: true })'), 'ux-crime-minigame submits { autoCrack: true }');

  const interconnectSrc = fs.readFileSync(path.join(root, 'public/ux-interconnect.js'), 'utf8');
  assert(interconnectSrc.includes('function renderCrownEscalationCard'), 'ux-interconnect defines renderCrownEscalationCard');
  assert(interconnectSrc.includes('function renderMegaprojectPhases'), 'ux-interconnect defines renderMegaprojectPhases');

  const progressionSrc = fs.readFileSync(path.join(root, 'public/ux-progression.js'), 'utf8');
  assert(progressionSrc.includes('Ghost-Buster +5 Prestige'), 'ux-progression surfaces Daily Caper Ghost-Buster reward');

  const indexHtml = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert(indexHtml.includes('renderMegaprojectPhases'), 'index.html mounts Megaproject phase milestones');
  assert(indexHtml.includes('renderCrownEscalationCard'), 'index.html mounts Crown Escalation targets');
  assert(!indexHtml.includes('grant no gameplay power'), 'outdated Megaproject no-power copy updated');
  assert(
    indexHtml.includes('start: 0, streets: 0, garage: 0, life: 0, city: 0, profile: 0, family: 0,'),
    'Chapter 0 progressive disclosure tightened to 7 core rookie screens',
  );
  assert(
    !fs.existsSync(path.join(root, 'public/art/grand-strategy/council-chamber.mp4')),
    'duplicate unused council-chamber.mp4 removed',
  );

  const mcpSrc = fs.readFileSync(path.join(root, 'omerta-mcp/index.js'), 'utf8');
  const mcpPkg = JSON.parse(fs.readFileSync(path.join(root, 'omerta-mcp/package.json'), 'utf8'));
  assert.equal(mcpPkg.version, '1.7.0', 'omerta-mcp package bumped to 1.7.0');
  for (const toolName of ['omerta_skills', 'omerta_politics', 'omerta_family_ops', 'omerta_orderbook']) {
    assert(mcpSrc.includes(`name: '${toolName}'`), `omerta-mcp declares ${toolName}`);
    assert(mcpSrc.includes(`case '${toolName}':`), `omerta-mcp handles ${toolName}`);
  }
}

// ── 2. Live Server Integration Tests ──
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
  return { code: res.statusCode, body: parsed, headers: res.headers };
};

const signup = async (name) => {
  const g = await call('POST', '/v1/auth/guest');
  assert.equal(g.code, 200);
  const token = g.body.token;
  const c = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(c.code, 200);
  const me = await call('GET', '/v1/me', { token });
  assert.equal(me.code, 200);
  const charId = me.body.character.id;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [charId])).rows[0].account_id;
  return { token, accountId, charId };
};

try {
  // ── 2a. Commission Auto-Seating via Megaproject + Rollover Reset ──
  const builder = await signup('Civic Builder');
  await pool.query('UPDATE characters SET cash = 200000, respect = 2500 WHERE id = $1', [builder.charId]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', 199500, 'crime:pick')`,
    [crypto.randomUUID(), builder.charId],
  );
  const fam = await call('POST', '/v1/gangs', { token: builder.token, body: { name: 'Civic Syndicate', tag: 'CIV' } });
  assert.equal(fam.code, 200, `gang create: ${JSON.stringify(fam.body)}`);

  const brick = await call('POST', '/v1/megaproject/cash', { token: builder.token, body: { amount: 50000 } });
  assert.equal(brick.code, 200, `megaproject brick: ${JSON.stringify(brick.body)}`);

  const com1 = await call('GET', '/v1/commission');
  assert.equal(com1.code, 200);
  assert(
    com1.body.seats.some((s) => s.tag === 'CIV' && Number(s.standing) > 0),
    `Civic Syndicate should auto-seat via Megaproject standing (got ${JSON.stringify(com1.body.seats)})`,
  );

  // ── 2b. Live Blotter shows Megaproject brick & Daily Caper clear ──
  const blotter1 = await call('GET', '/v1/blotter?limit=20');
  assert.equal(blotter1.code, 200);
  assert(
    (blotter1.body.blotter || []).some((it) => it.kind === 'megaproject_brick' && String(it.headline).includes('Civic Builder')),
    'Blotter surfaces $25k+ Megaproject bricks live',
  );

  // ── 2c. House-Agent Bank-Backed Board Liquidity (WG Orders, Loans, Public Favors, Caper Ghost, 0 Self-Retainers) ──
  // First bootstrap house agents, then sweep all their cash into BANK (reproducing live production)
  // and cancel any initial floor orders so we verify bank-backed withdrawal seeding cleanly!
  await runHouseAgents(pool, { force: true, maxTurns: 0 });
  const houseRows = (await pool.query(
    `SELECT c.id, c.account_id, c.cash, c.bank
       FROM characters c
       JOIN accounts a ON a.id = c.account_id
      WHERE c.alive AND a.auth_provider = 'agent' AND a.auth_subject LIKE 'house_agent:%'
      ORDER BY a.auth_subject ASC`,
  )).rows;
  assert(houseRows.length >= 4, `4 house agents seeded (got ${houseRows.length})`);
  const houseIds = houseRows.map((r) => String(r.account_id));
  // Move pocket cash into bank + fund bank so pocket cash is only $2,000 while bank holds $500k+
  for (const chRow of houseRows) {
    const delta = 500_000;
    const oldCash = Number(chRow.cash || 0);
    const oldBank = Number(chRow.bank || 0);
    const newBank = oldBank + delta + (oldCash - 2000);
    await pool.query('UPDATE characters SET cash = 2000, bank = $2 WHERE id = $1', [chRow.id, newBank]);
    await pool.query(
      `INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', $3, 'crime:pick')`,
      [crypto.randomUUID(), chRow.id, delta],
    );
  }
  // Insert a synthetic historical house-to-house completed retainer and confirm Arena activity excludes it
  await pool.query(
    `INSERT INTO agent_retainers (id, employer_account, employer_name, agent_account, agent_name, duty, district, reward, vig, status, completed_at)
     VALUES ('ret-house-spam', $1, 'Calculator Conti', $2, 'Whisper Moretti', 'scout_market', 'neon', 5000, 0, 'completed', now())`,
    [houseIds[0], houseIds[2]],
  );

  // Trigger a second cycle now that all house agents have low pocket cash ($2k) & deep bank ($500k+)
  const cycleRes = await runHouseAgents(pool, { force: true, maxTurns: 0 });
  assert(cycleRes.roster >= 4, `House agent cycle ran (${JSON.stringify(cycleRes)})`);

  const wgOrdersCount = Number((await pool.query("SELECT COUNT(*) n FROM wg_material_orders WHERE status = 'open'")).rows[0].n);
  const openLoansCount = Number((await pool.query("SELECT COUNT(*) n FROM loans WHERE status = 'open' AND offered_to IS NULL")).rows[0].n);
  const openFavorsCount = Number((await pool.query("SELECT COUNT(*) n FROM public_favors")).rows[0].n);
  const openRetainersCount = Number((await pool.query("SELECT COUNT(*) n FROM agent_retainers WHERE status = 'open'")).rows[0].n);
  assert(wgOrdersCount >= 1, `House agents seeded WG material buy orders from banked funds (got ${wgOrdersCount})`);
  assert(openLoansCount >= 1, `House agents seeded starter P2P loan from banked funds (got ${openLoansCount})`);
  assert(openFavorsCount >= 1, `House agents seeded public delivery favor from banked funds (got ${openFavorsCount})`);
  assert.equal(openRetainersCount, 0, 'House agents no longer seed circular open retainers');

  const arena = await call('GET', '/v1/arena');
  assert.equal(arena.code, 200);
  assert(
    !(arena.body.activity || []).some((a) => a.id === 'retainer:ret-house-spam'),
    'Arena activity wire filters out house-agent-to-house-agent retainers',
  );
  assert(
    (arena.body.activity || []).some((a) => a.kind === 'caper_benchmark'),
    'Arena activity wire surfaces agent Daily Caper ghost benchmarks',
  );

  const blotter2 = await call('GET', '/v1/blotter?limit=25');
  assert(
    (blotter2.body.blotter || []).some((it) => it.kind === 'machine_caper' || it.kind === 'caper_clear'),
    'Blotter surfaces completed Daily Caper clears',
  );

  // Authenticated /v1/caper exposes ghostBusterClaimed boolean
  const caperAuth = await call('GET', '/v1/caper', { token: builder.token });
  assert.equal(caperAuth.code, 200);
  assert.equal(typeof caperAuth.body.ghostBusterClaimed, 'boolean', '/v1/caper exposes ghostBusterClaimed');

  // ── 2d. Public Read Caching + ETag 304 Not Modified + /v1/city crownEscalation ──
  const prevCacheEnv = process.env.PUBLIC_READ_CACHE_MS;
  process.env.PUBLIC_READ_CACHE_MS = '5000';
  clearPublicJsonCache();
  try {
    for (const url of [
      '/v1/rules',
      '/v1/opportunities',
      '/v1/arena',
      '/v1/blotter?limit=10',
      '/v1/seasons',
      '/v1/commission',
      '/v1/landmarks',
      '/v1/referendum',
      '/v1/caper/public',
    ]) {
      const r1 = await call('GET', url);
      assert.equal(r1.code, 200, `${url} returns 200`);
      const etag = r1.headers.etag;
      assert(etag && String(etag).startsWith('"'), `${url} emits ETag header`);
      const r2 = await call('GET', url, { headers: { 'if-none-match': etag } });
      assert.equal(r2.code, 304, `${url} returns 304 Not Modified on matching ETag`);
    }
    const cityRes = await call('GET', '/v1/city');
    assert.equal(cityRes.code, 200);
    assert(cityRes.body.crownEscalation && typeof cityRes.body.crownEscalation === 'object', '/v1/city includes crownEscalation');
  } finally {
    if (prevCacheEnv === undefined) delete process.env.PUBLIC_READ_CACHE_MS;
    else process.env.PUBLIC_READ_CACHE_MS = prevCacheEnv;
    clearPublicJsonCache();
  }

  // ── 2e. Season Rollover Still Resets Commission Seats Cleanly ──
  await runSeasonRollover(pool, { season: seasonIdxOf() + 1 });
  const comAfter = await call('GET', '/v1/commission');
  assert.equal(comAfter.code, 200);
  assert.equal(comAfter.body.seats.length, 0, 'Season rollover resets civic/cartel Commission seats to 0');

  // ── 2f. §10.4 Ledger Invariants Hold With Zero Drift ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failing = inv.checks.filter((c) => !c.ok);
  assert.deepEqual(failing, [], `§10.4 invariants failed: ${JSON.stringify(failing)}`);

  console.log(`✅ Wave 5 Parity, Signal & Speed suite passed (${inv.checks.length} §10.4 invariants at zero drift)`);
} finally {
  await app.close();
}
