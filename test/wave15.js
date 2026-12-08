// WAVE 15 — 90-day (3-month) seasons, post-rollover front standing efficiency,
// pre-chain referral qualification mode, live public SSE blotter stream,
// and opt-in personal Discord/Telegram alert channels.
process.env.MOD_KEY = 'test-mod-key';
process.env.BUSINESS_RAID_P = '0';
process.env.PUSH_SKIP_ACTIVE_MIN = '0';

import assert from 'node:assert/strict';
import http from 'node:http';
import { buildServer } from './server-fixture.js';
import { SEASON_LEN, SEASON_PHASES, SEASON_RICO_WINDOW_START, seasonIdxOf, seasonDayOf, seasonDaysLeft, seasonPhaseOf, seasonPhaseLeft, businessOf, businessTierOf, CONSTANTS } from '../src/rules.ts';
import { accrued, seasonalStandingEfficiency } from '../src/business.ts';
import { bus, maybeQualifyReferral } from '../src/game.ts';
import { sweepCapoLicense } from '../src/growth.ts';
import { sweepPush, __setChannelDeliver } from '../src/push.ts';
import { runSeasonRollover } from '../src/worker.ts';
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
  return { code: res.statusCode, body: res.headers['content-type']?.includes('json') ? res.json() : res.body, headers: res.headers };
};

const mk = async (name, referralCode) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  const cr = await call('POST', '/v1/character', { token, body: { name, ...(referralCode ? { referralCode } : {}) } });
  assert.equal(cr.code, 200, `created ${name}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId };
};

try {
  // 1) 90-day (3-month) season clock, phases, and public boards
  assert.equal(SEASON_LEN, 90, 'seasons are 90 days (3 months)');
  assert.equal(SEASON_PHASES.length, 3, 'three seasonal arc phases preserved');
  assert.equal(seasonPhaseOf(0).id, 'opening');
  assert.equal(seasonPhaseOf(13).id, 'opening');
  assert.equal(seasonPhaseOf(14).id, 'long_game');
  assert.equal(seasonPhaseOf(75).id, 'long_game');
  assert.equal(seasonPhaseOf(76).id, 'reckoning');
  assert.equal(seasonPhaseOf(89).id, 'reckoning');
  assert.equal(seasonPhaseOf(90).id, 'opening');
  assert.equal(seasonPhaseLeft(76), 14);
  assert.equal(seasonDaysLeft(0), 90);
  assert.equal(seasonDaysLeft(89), 1);
  assert.equal(seasonIdxOf(89), 0);
  assert.equal(seasonIdxOf(90), 1);
  assert.equal(seasonDayOf(90), 0);
  assert.equal(SEASON_RICO_WINDOW_START, 83);

  const seasonsRes = await call('GET', '/v1/seasons');
  assert.equal(seasonsRes.code, 200);
  assert.equal(seasonsRes.body.of, 90, '/v1/seasons publishes 90-day length');

  const arenaRes = await call('GET', '/v1/arena');
  assert.equal(arenaRes.code, 200);
  assert.equal(arenaRes.body.seasonCups.of, 90, '/v1/arena publishes 90-day season cups');

  const blotterRes = await call('GET', '/v1/blotter');
  assert.equal(blotterRes.code, 200);
  assert.equal(blotterRes.body.pulse.of, 90, '/v1/blotter publishes 90-day season clock');

  // 2) Season Rollover "Level-1 Billionaire" fix: post-rollover Level-1 owner runs high-lvl fronts at 25% until climbing back
  const casinoReqLvl = Number(businessOf('casino').lvl);
  assert.equal(seasonalStandingEfficiency('casino', casinoReqLvl), 1, 'at or above required level runs at 100%');
  assert.equal(seasonalStandingEfficiency('casino', 1), 0.25, 'Level 1 post-rollover Casino runs at 25% skeleton crew');
  const midEff = seasonalStandingEfficiency('casino', Math.floor(casinoReqLvl / 2));
  assert(midEff > 0.50 && midEff < 0.70, `mid-climb efficiency ramps smoothly (${midEff})`);

  const tycoon = await mk('Rollover Tycoon');
  await pool.query("UPDATE characters SET respect=100000000, cash=500000000, loc='docks' WHERE id=$1", [tycoon.id]);
  const buyCasino = await call('POST', '/v1/business/casino/buy', { token: tycoon.token, body: {} });
  assert.equal(buyCasino.code, 200, 'high-level player buys Casino');
  const casinoId = buyCasino.body.id;

  // Trigger season rollover -> respect resets to 0 (Level 1), Casino preserved
  const nextSeason = seasonIdxOf() + 1;
  await pool.query('UPDATE characters SET season=$2 WHERE id=$1', [tycoon.id, nextSeason - 1]);
  await runSeasonRollover(pool, { season: nextSeason });
  await pool.query("UPDATE businesses SET last_collect_at=now()-interval '24 hours', upkeep_at=now() WHERE id=$1", [casinoId]);

  const bizView = (await call('GET', '/v1/me', { token: tycoon.token })).body.character.businesses.find((b) => b.id === casinoId);
  assert.equal(bizView.standingEfficiencyPct, 25, 'post-rollover Level-1 Casino exposes 25% standing efficiency');
  const full24h = Math.floor(businessTierOf('casino', 1).incomePerHr * (CONSTANTS.BUSINESS_CAP_MS / 3600000));
  const collectLow = await call('POST', '/v1/business/collect', { token: tycoon.token, body: {} });
  assert.equal(collectLow.code, 200);
  assert.equal(collectLow.body.collected, Math.floor(full24h * 0.25), 'Level-1 post-rollover collection pays 25%');

  // Re-climb to Level 40 -> full 100% returns cleanly
  await pool.query('UPDATE characters SET respect=100000000 WHERE id=$1', [tycoon.id]);
  await pool.query("UPDATE businesses SET last_collect_at=now()-interval '24 hours', upkeep_at=now() WHERE id=$1", [casinoId]);
  const collectFull = await call('POST', '/v1/business/collect', { token: tycoon.token, body: {} });
  assert.equal(collectFull.code, 200);
  assert.equal(collectFull.body.collected, full24h, 're-climbing restores 100% front output');
  assert.equal(accrued({ kind: 'casino', tier: 1, last_collect_at: new Date(Date.now() - 3600_000) }, 1),
    Math.floor(businessTierOf('casino', 1).incomePerHr * 0.25));

  // 3) Pre-chain referral qualification mode (REFERRAL_PRECHAIN_MODE=on)
  const sponsor = await mk('Prechain Sponsor');
  const recruitGuest = await mk('Prechain Guest', 'Prechain Sponsor');
  const recruitX = await mk('Prechain X Player', 'Prechain Sponsor');
  await pool.query("UPDATE accounts SET created_ip='198.51.100.11', created_ip_authority='direct_socket_v1' WHERE id=$1", [sponsor.accountId]);
  await pool.query("UPDATE accounts SET created_ip='203.0.113.12', created_ip_authority='direct_socket_v1' WHERE id=$1", [recruitGuest.accountId]);
  await pool.query("UPDATE accounts SET auth_provider='x', auth_subject='x:prechain-1', created_ip='203.0.113.13', created_ip_authority='direct_socket_v1' WHERE id=$1", [recruitX.accountId]);
  for (const r of [recruitGuest, recruitX]) {
    await pool.query('UPDATE account_persistent SET checkins_lifetime=3 WHERE account_id=$1', [r.accountId]);
    await pool.query('UPDATE characters SET respect=1200, lc_crime=45, cash=30000 WHERE id=$1', [r.id]);
  }
  // With default OFF, neither qualifies without minted=true
  delete process.env.REFERRAL_PRECHAIN_MODE;
  assert.equal(await maybeQualifyReferral(pool, recruitX.accountId), null, 'off mode still requires minted');
  // With pre-chain mode ON, raw unverified guest stays blocked, X-verified recruit qualifies cleanly
  process.env.REFERRAL_PRECHAIN_MODE = 'on';
  assert.equal(await maybeQualifyReferral(pool, recruitGuest.accountId), null, 'raw unverified guest still cannot qualify');
  const qualRes = await maybeQualifyReferral(pool, recruitX.accountId);
  assert.equal(qualRes?.qualified, true, 'verified non-guest recruit qualifies in pre-chain mode');
  const capoRes = await call('GET', '/v1/capo', { token: sponsor.token });
  assert.equal(capoRes.body.counts.prechainMode, true, '/v1/capo surfaces prechainMode');
  // Capo license sweep also counts verified non-guest recruits under pre-chain mode
  await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [sponsor.accountId]);
  await pool.query("INSERT INTO telemetry (id, account_id, event, props) VALUES ('w15-tel-1', $1, 'crime_attempt', '{}')", [recruitX.accountId]);
  await sweepCapoLicense(pool);
  const capoCount = Number((await pool.query('SELECT capo_recruits FROM account_persistent WHERE account_id=$1', [sponsor.accountId])).rows[0].capo_recruits);
  assert.equal(capoCount, 1, 'sweepCapoLicense counts pre-chain verified recruit');
  delete process.env.REFERRAL_PRECHAIN_MODE;

  // 4) Live Public SSE Spectator Stream (`GET /v1/blotter/stream`)
  const onceSse = await call('GET', '/v1/blotter/stream?once=1');
  assert.equal(onceSse.code, 200);
  assert(String(onceSse.headers['content-type']).includes('text/event-stream'), 'SSE content-type set');
  assert(String(onceSse.body).includes('event: snapshot'), 'SSE emits initial blotter snapshot');
  assert(String(onceSse.body).includes('"of":90'), 'SSE snapshot carries 90-day season clock');

  // Real socket test for live `streets` dispatch event over SSE
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const liveChunk = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SSE dispatch timed out')), 4000);
    const req = http.get({ host: '127.0.0.1', port, path: '/v1/blotter/stream', headers: { accept: 'text/event-stream' } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('event: snapshot') && !buf.includes('event: dispatch')) {
          bus.emit('streets', { type: 'kill', by: 'Wire Victor', victim: 'Marked Sal' });
        }
        if (buf.includes('event: dispatch')) {
          clearTimeout(timer);
          req.destroy();
          resolve(buf);
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') { clearTimeout(timer); reject(err); }
    });
  });
  assert(String(liveChunk).includes('Wire Victor put Marked Sal in the ground'), 'live SSE emits sanitized cityWireLine dispatch');

  // 5) Opt-in Personal Discord & Telegram Alert Channels + SSRF validation + delivery without VAPID
  const alertUser = await mk('Alert Eddie');
  const badUrl = await call('POST', '/v1/alerts/channels', {
    token: alertUser.token,
    body: { kind: 'discord', webhookUrl: 'http://127.0.0.1:8080/api/webhooks/123456789012345678/abcdef12345678901234567890' },
  });
  assert.equal(badUrl.code, 400, 'rejects non-Discord / loopback SSRF URLs');

  const badHost = await call('POST', '/v1/alerts/channels', {
    token: alertUser.token,
    body: { kind: 'discord', webhookUrl: 'https://evil.example/api/webhooks/123456789012345678/abcdef12345678901234567890' },
  });
  assert.equal(badHost.code, 400, 'rejects non-Discord hostnames');

  const okDiscord = await call('POST', '/v1/alerts/channels', {
    token: alertUser.token,
    body: { kind: 'discord', webhookUrl: 'https://discord.com/api/webhooks/123456789012345678/TokenSecretValue1234567890ABCDEF' },
  });
  assert.equal(okDiscord.code, 200);
  assert(!okDiscord.body.masked.includes('TokenSecretValue'), 'never echoes raw webhook secret');

  const okTelegram = await call('POST', '/v1/alerts/channels', {
    token: alertUser.token,
    body: { kind: 'telegram', botToken: '123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOO', chatId: '987654321' },
  });
  assert.equal(okTelegram.code, 200);

  const listCh = await call('GET', '/v1/alerts/channels', { token: alertUser.token });
  assert.equal(listCh.code, 200);
  assert.equal(listCh.body.channels.length, 2, 'lists both configured channels');
  assert(!JSON.stringify(listCh.body).includes('AABBCCDDEEFF'), 'never leaks bot token on GET');

  // Verify sweepPush delivers to Discord + Telegram EVEN WITHOUT VAPID keys configured!
  const sentChannels = [];
  __setChannelDeliver(async (_pool, ch, title, body) => {
    sentChannels.push({ kind: ch.kind, title, body });
  });
  await pool.query(
    `INSERT INTO batches (id, character_id, drug_id, qty, done_at)
     VALUES ('w15-batch-1', $1, 'weed', 5, now() - interval '2 minutes')`,
    [alertUser.id],
  );
  const pushedCount = await sweepPush(pool);
  assert.equal(pushedCount, 1, 'sweepPush delivered matured pull alert without VAPID keys');
  assert.equal(sentChannels.length, 2, 'delivered to both Discord and Telegram channels');
  assert(sentChannels.some((s) => s.kind === 'discord' && `${s.title} ${s.body}`.includes('Kitchen')), 'Discord received kitchen_ready');
  assert(sentChannels.some((s) => s.kind === 'telegram' && `${s.title} ${s.body}`.includes('Kitchen')), 'Telegram received kitchen_ready');

  const delDiscord = await call('DELETE', '/v1/alerts/channels/discord', { token: alertUser.token });
  assert.equal(delDiscord.code, 200);
  const listAfter = await call('GET', '/v1/alerts/channels', { token: alertUser.token });
  assert.equal(listAfter.body.channels.length, 1);

  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, false, 'only SQL seed cash drift expected');
  const cashCheck = inv.checks.find((c) => c.name === 'character cash');
  // 500M tycoon seed + 2*29,500 recruit cash seeds (500 starter -> 30,000)
  assert.equal(cashCheck.drift, 500_000_000 - 500 + 2 * (30_000 - 500), `ledger exact except SQL seeds (${cashCheck.drift})`);
  const nonCashDrifts = inv.checks.filter((c) => c.name !== 'character cash' && !c.ok);
  assert.deepEqual(nonCashDrifts, [], `no non-cash invariant failures: ${JSON.stringify(nonCashDrifts)}`);

  console.log('✅ WAVE 15 test passed — 90-day (3-month) seasons, post-rollover front standing efficiency ramp, pre-chain referral qualification mode, live public SSE blotter stream, and SSRF-hardened personal Discord/Telegram alert channels verified.');
} finally {
  delete process.env.REFERRAL_PRECHAIN_MODE;
  await app.close();
}
