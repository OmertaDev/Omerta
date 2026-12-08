// WAVE 18 — Seasonal revive cap (MAX_REVIVES_PER_SEASON = 3 + rollover reset),
// CDN media offload (MEDIA_BASE_URL + CSP img-src/media-src), esbuild client asset pipeline,
// retro UI progressive disclosure polish, and canonical tokenomics specification.
process.env.RATE_LIMIT = 'off';
process.env.SEARCH_MS = '1';
process.env.SHOOT_CD_MS = '1';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildServer } from './server-fixture.js';
import { MAX_REVIVES_PER_SEASON, seasonIdxOf } from '../src/rules.ts';
import { runSeasonRollover } from '../src/worker.ts';
import { buildClientAssets } from '../tools/build-client.mjs';

const app = await buildServer();
const pool = app.pool;

async function call(method, url, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await app.inject({ method, url, headers, payload: body !== undefined ? JSON.stringify(body) : undefined });
  return { code: r.statusCode, body: r.json(), headers: r.headers };
}

async function signup(name) {
  const g = await call('POST', '/v1/auth/guest', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } });
  assert.equal(g.code, 200);
  const c = await call('POST', '/v1/character', { token: g.body.token, body: { name } });
  assert.equal(c.code, 200);
  const me = await call('GET', '/v1/me', { token: g.body.token });
  return { token: g.body.token, id: me.body.character.id, accountId: me.body.accountId };
}

try {
  // 1) Seasonal revive cap (MAX_REVIVES_PER_SEASON = 3)
  assert.equal(MAX_REVIVES_PER_SEASON, 3, 'MAX_REVIVES_PER_SEASON is pinned to 3');

  const shooter = await signup('CapShooter');
  const mark = await signup('CapMark');

  // Equip shooter and mark in the same district, above rookie level, with 5 respawn tokens on mark
  await pool.query(
    `UPDATE characters SET loc='docks', cash=500000, cb=10, respect=25000, muscle=40, ammo=30000, energy=100, nerve=50 WHERE id=$1`,
    [shooter.id],
  );
  const gunBuy = await call('POST', '/v1/armory/gun/lastresort/buy', { token: shooter.token });
  assert.equal(gunBuy.code, 200, `shooter buys gun: ${JSON.stringify(gunBuy.body)}`);
  await pool.query(
    `UPDATE characters SET loc='docks', respect=12000, health=100 WHERE id=$1`,
    [mark.id],
  );
  const markAcctId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [mark.id])).rows[0].account_id;
  await pool.query('UPDATE account_persistent SET respawn_tokens=5, season_revives_used=0 WHERE account_id=$1', [markAcctId]);

  // Helper to complete a known hunt and fire lethal rounds
  async function fireLethal() {
    await pool.query('DELETE FROM searches WHERE hunter=$1', [shooter.id]);
    await pool.query(
      `INSERT INTO searches (hunter, target, started_at) VALUES ($1, $2, now() - interval '4 hours')`,
      [shooter.id, mark.id],
    );
    await pool.query('UPDATE characters SET shoot_cd_until=NULL, energy=100, nerve=50, ammo=30000, jail_until=NULL, hosp_until=NULL WHERE id=$1', [shooter.id]);
    await pool.query('UPDATE characters SET safe_until=NULL, jail_until=NULL, hosp_until=NULL WHERE id=$1', [mark.id]);
    return call('POST', `/v1/streets/${mark.id}/fire`, { token: shooter.token, body: { rounds: 6000 } });
  }

  for (let i = 1; i <= MAX_REVIVES_PER_SEASON; i++) {
    const r = await fireLethal();
    assert.equal(r.code, 200, `lethal hit #${i} succeeds: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.kill, false, `hit #${i} is absorbed by revive insurance`);
    assert.equal(r.body.revived, true, `hit #${i} revives victim`);
    const me = await call('GET', '/v1/me', { token: mark.token });
    assert.equal(me.body.character.seasonRevivesUsed, i, `seasonRevivesUsed reaches ${i}`);
    assert.equal(me.body.character.seasonRevivesCap, MAX_REVIVES_PER_SEASON, 'exposes seasonal revive cap');
    assert.equal(me.body.character.respawnTokens, 5 - i, 'consumes one token per revive');
  }

  // Store board surfaces seasonal revive cap and usage
  const storeRes = await call('GET', '/v1/store', { token: mark.token });
  assert.equal(storeRes.code, 200);
  assert.equal(storeRes.body.owned.seasonRevivesUsed, 3, 'store exposes seasonRevivesUsed');
  assert.equal(storeRes.body.owned.seasonRevivesCap, 3, 'store exposes seasonRevivesCap');

  // 4th lethal hit bypasses remaining 2 tokens and kills the character, preserving unspent tokens for next season
  const hit4 = await fireLethal();
  assert.equal(hit4.code, 200, '4th lethal hit succeeds');
  assert.equal(hit4.body.kill, true, '4th lethal hit kills once seasonal revive cap is exhausted');
  assert.notEqual(hit4.body.revived, true, '4th lethal hit cannot revive past cap');

  const afterDeath = (await pool.query('SELECT respawn_tokens, season_revives_used FROM account_persistent WHERE account_id=$1', [markAcctId])).rows[0];
  assert.equal(Number(afterDeath.respawn_tokens), 2, 'unspent respawn tokens remain safely on the account');
  assert.equal(Number(afterDeath.season_revives_used), 3, 'season_revives_used stays at cap (3)');

  // Same-season rollover tick must NOT prematurely clear season_revives_used (anti-reset guard)
  const curSeason = seasonIdxOf();
  await runSeasonRollover(pool, { season: curSeason });
  const sameSeasonCheck = (await pool.query('SELECT season_revives_used FROM account_persistent WHERE account_id=$1', [markAcctId])).rows[0];
  assert.equal(Number(sameSeasonCheck.season_revives_used), 3, 'same-season rollover does not reset revive cap');

  // Next-season rollover resets season_revives_used back to 0 even for an account that died/inherited in the prior season
  await runSeasonRollover(pool, { season: curSeason + 1 });
  const nextSeasonCheck = (await pool.query('SELECT respawn_tokens, season_revives_used FROM account_persistent WHERE account_id=$1', [markAcctId])).rows[0];
  assert.equal(Number(nextSeasonCheck.season_revives_used), 0, 'season rollover resets season_revives_used to 0');
  assert.equal(Number(nextSeasonCheck.respawn_tokens), 2, 'unspent tokens carry intact into the next season');

  // 2) CDN Media Offload (MEDIA_BASE_URL) + HTML CSP img-src/media-src
  const localMotion = await call('GET', '/v1/art/motion');
  assert.equal(localMotion.code, 200);
  assert.equal(localMotion.body.mediaBaseUrl, undefined, 'omits mediaBaseUrl when MEDIA_BASE_URL is unset');

  process.env.MEDIA_BASE_URL = 'https://cdn.omerta.fun/';
  const cdnApp = await buildServer();
  try {
    const redir = await cdnApp.inject({ method: 'GET', url: '/art/grand-strategy/city-atlas.webp?v=1' });
    assert.equal(redir.statusCode, 302, 'redirects /art/* to MEDIA_BASE_URL when configured');
    assert.equal(redir.headers.location, 'https://cdn.omerta.fun/art/grand-strategy/city-atlas.webp', 'strips query & trailing slash cleanly');
    assert.equal(redir.headers['cache-control'], 'public, max-age=3600');

    const badMedia = await cdnApp.inject({ method: 'GET', url: '/art/..secret.png' });
    assert.equal(badMedia.statusCode, 404, 'rejects unsafe filenames before CDN redirect');

    const cdnMotion = await cdnApp.inject({ method: 'GET', url: '/v1/art/motion' });
    assert.equal(cdnMotion.statusCode, 200);
    assert.equal(cdnMotion.json().mediaBaseUrl, 'https://cdn.omerta.fun', 'exposes normalized mediaBaseUrl on /v1/art/motion');

    const htmlCsp = await cdnApp.inject({ method: 'GET', url: '/blotter' });
    const cspVal = String(htmlCsp.headers['content-security-policy-report-only'] || htmlCsp.headers['content-security-policy'] || '');
    assert(cspVal.includes("img-src 'self' https://cdn.omerta.fun"), 'CSP img-src allows configured CDN origin');
    assert(cspVal.includes("media-src 'self' https://cdn.omerta.fun"), 'CSP media-src allows configured CDN origin');
  } finally {
    delete process.env.MEDIA_BASE_URL;
    await cdnApp.close();
  }

  // 3) esbuild Client Asset Pipeline (--check in-memory build)
  const buildSummary = await buildClientAssets({ write: false });
  assert(buildSummary.count >= 20, `builds full first-party client asset set (got ${buildSummary.count})`);
  assert(buildSummary.savedBytes > 50000, `achieves substantial minification savings (${buildSummary.savedBytes} bytes)`);
  assert(buildSummary.savedPct > 15, `reduces payload by >15% (${buildSummary.savedPct}%)`);
  assert(buildSummary.manifest['retro-console.js']?.sha256?.length === 12, 'emits content-hashed manifest entries');

  // 4) UI Cohesion & Progressive Disclosure polish
  const retroCss = readFileSync('public/retro-console.css', 'utf8');
  assert(retroCss.includes('content: attr(data-retro-unlock-lvl);'), 'locked tab badge uses dynamic per-tab unlock level attribute');
  assert(!retroCss.includes('content: "LVL 20+";'), 'removes redundant hardcoded LVL 20+ badge string');

  const retroJs = readFileSync('public/retro-console.js', 'utf8');
  assert(retroJs.includes("['starter', 'Starter']"), 'exposes Starter progressive-disclosure filter pill');
  assert(retroJs.includes("activeTierFilter = 'all'"), 'keeps default filter at all so no tabs are hidden by default');

  // 5) Canonical Tokenomics & Release Policy Specification
  const spec = readFileSync('docs/CANONICAL-TOKENOMICS-SPEC.md', 'utf8');
  for (const needle of ['100,000,000', '2,500 Deeds', '90 days', 'MAX_REVIVES_PER_SEASON', '3.50%', '0.50%', '4.00%', '4.50%', '50%', 'dormant']) {
    assert(spec.includes(needle), `CANONICAL-TOKENOMICS-SPEC.md covers ${needle}`);
  }

  console.log(`✅ Wave 18 passed — MAX_REVIVES_PER_SEASON=3 + rollover reset, MEDIA_BASE_URL CDN offload + CSP, esbuild client pipeline (-${buildSummary.savedPct}%), retro UI progressive disclosure, and canonical tokenomics spec.`);
} finally {
  await app.close();
}
