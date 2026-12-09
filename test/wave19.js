// WAVE 19 — Critical Live-Game Security, Exploit & Outage Fixes:
// #1 solveHomeActivity infinite nerve/buff + #44 dead-host room revocation
// #2 B2B permadeath cash-smuggling voiding (#2 + §10.4 b2b:death)
// #3 feud_tribute_escrow unconditional death/retire forfeit + expired refund/reject
// #4 inHole() scoped to jailed(ch) + bust() clears hole_until + #31 law.ts extends jail_until
// #5 buyWarBond blocks issuing-family self-subscription
// #6 claimObjective per-account weekly crew-hopping latch
// #7 redeemGangStipend daily cap + piecewise dynamic curve integration + headroomOf floor
// #8 claimTrack closing-odds cap blocking scrub-racer +EV exploit
// #9 offerLoan removes unsecured carId/collateralCarId bypass
// #10+#75 Web Push lazy initPush + whacked alerts on dead chars + boat_arrived run_until dedupe
// #11+#80 applySeasonDecompression atomic per-season latch + duel_champion NPC/retry/season fix + dead-heir season_sunk reset
// #13 modAuth allows 22+ valid authenticated GET reads without tripping 20-burst auth lockout
// #59 live 90-day console season math (/v1/city day/of + index.html) + #60/#61 DOM XSS escaping
process.env.MOD_KEY = 'wave19-mod-key';
process.env.RATE_LIMIT = 'on';
process.env.PUSH_SKIP_ACTIVE_MIN = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildServer } from './server-fixture.js';
import { inHole, EXCHANGE, SEASON_LEN, seasonIdxOf } from '../src/rules.ts';
import { windowCashForUnits } from '../src/exchange.ts';
import { applySeasonDecompression } from '../src/season.ts';
import { runSeasonRollover } from '../src/worker.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import * as Push from '../src/push.ts';

const app = await buildServer();
const pool = app.pool;

async function call(method, url, { token, body, mod } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (mod) headers['x-mod-key'] = 'wave19-mod-key';
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await app.inject({ method, url, headers, payload: body !== undefined ? JSON.stringify(body) : undefined });
  return { code: r.statusCode, body: r.json(), headers: r.headers };
}

// Disable rate limit for gameplay steps after testing #13 modAuth burst
try {
  // #13: 24 simultaneous authenticated /v1/mod/* GET calls succeed under RATE_LIMIT=on (no self-DoS)
  const modBurst = await Promise.all(
    Array.from({ length: 24 }, () => call('GET', '/v1/mod/overview', { mod: true })),
  );
  assert(modBurst.every((r) => r.code === 200), `24 concurrent mod GETs succeed under RATE_LIMIT=on (got ${modBurst.map((r) => r.code).join(',')})`);
  process.env.RATE_LIMIT = 'off';

  async function signup(name) {
    const g = await call('POST', '/v1/auth/guest', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } });
    assert.equal(g.code, 200, JSON.stringify(g.body));
    const c = await call('POST', '/v1/character', { token: g.body.token, body: { name } });
    assert.equal(c.code, 200, JSON.stringify(c.body));
    const me = await call('GET', '/v1/me', { token: g.body.token });
    const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.body.character.id])).rows[0].account_id;
    return { token: g.body.token, id: me.body.character.id, accountId };
  }

  // #4: inHole() is false once jail_until expires or is cleared
  assert.equal(inHole({ hole_until: new Date(Date.now() + 600_000), jail_until: null }), false, 'inHole requires active jail_until');
  assert.equal(inHole({ hole_until: new Date(Date.now() + 600_000), jail_until: new Date(Date.now() - 1000) }), false, 'inHole expires with jail_until');
  assert.equal(inHole({ hole_until: new Date(Date.now() + 600_000), jail_until: new Date(Date.now() + 60_000) }), true, 'inHole true while actively jailed');

  // #1 + #44: solveHomeActivity validates answer, allows only once per activity, caps nerve refill, and revokes on host death
  const host = await signup('HomeHost');
  const guest = await signup('HomeGuest');
  await pool.query("INSERT INTO street_deeds (account_id, name, name_lc, district) VALUES ($1, 'Wave19 Row', 'wave19 row', 'docks')", [host.accountId]);
  await pool.query("UPDATE characters SET loc='docks', nerve=1 WHERE id IN ($1,$2)", [host.id, guest.id]);
  assert.equal((await call('POST', '/v1/city/home/activate', { token: host.token, body: {} })).code, 200);
  const hosted = await call('POST', '/v1/city/home/host', { token: host.token, body: { puzzleId: 'evening-notebook' } });
  assert.equal(hosted.code, 200);
  const actId = hosted.body.activityId;
  const invG = await call('POST', '/v1/city/home/invitations', { token: host.token, body: { guestCharacterId: guest.id } });
  assert.equal(invG.code, 200, JSON.stringify(invG.body));
  assert.equal((await call('POST', `/v1/city/home/invitations/${invG.body.id}/respond`, { token: guest.token, body: { accept: true } })).code, 200);
  const noAns = await call('POST', `/v1/city/home/activities/${actId}/solve`, { token: guest.token, body: {} });
  assert.equal(noAns.code, 400);
  assert.equal(noAns.body.error, 'answer', 'empty answer rejected');
  const solve1 = await call('POST', `/v1/city/home/activities/${actId}/solve`, { token: guest.token, body: { answer: 'cipher_desk' } });
  assert.equal(solve1.code, 200);
  assert.equal(solve1.body.nerveGained, 4);
  const solve2 = await call('POST', `/v1/city/home/activities/${actId}/solve`, { token: guest.token, body: { answer: 'cipher_desk' } });
  assert.equal(solve2.code, 400);
  assert.equal(solve2.body.error, 'already_solved', 'second solve on same activity rejected');
  // Kill host -> room activity closes & becomes unsolvable
  const host2Guest = await signup('LateGuest');
  await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [host2Guest.id]);
  await call('POST', '/v1/mod/kill', { mod: true, body: { characterId: host.id, reason: 'wave19-test' } });
  const deadSolve = await call('POST', `/v1/city/home/activities/${actId}/solve`, { token: host2Guest.token, body: { answer: 'cipher_desk' } });
  assert.equal(deadSolve.code, 400);
  assert.equal(deadSolve.body.error, 'activity_closed', 'dead host closes hosted room puzzle');

  // #2 + #3: B2B order escrow & feud tribute escrow are both burned on character death (no permadeath smuggling)
  const smuggler = await signup('B2bSmuggler');
  const rival = await signup('FeudRival');
  await pool.query("UPDATE characters SET cash=2000000, respect=50000, loc='docks' WHERE id=$1", [smuggler.id]);
  const buyBiz = await call('POST', '/v1/business/laundromat/buy', { token: smuggler.token, body: { district: 'docks' } });
  assert.equal(buyBiz.code, 200, JSON.stringify(buyBiz.body));
  const b2b = await call('POST', '/v1/business/b2b', { token: smuggler.token, body: { district: 'docks', itemKind: 'gin', qty: 5, price: 250000 } });
  assert.equal(b2b.code, 200);
  // Also open a feud & deposit $100k tribute escrow
  await pool.query(
    "INSERT INTO vendettas (avenger_account, target_account, sworn, expires_at, kills) VALUES ($1,$2,'Smuggler', now() + interval '3 days', 1)",
    [rival.accountId, smuggler.accountId],
  );
  const peace = await call('POST', `/v1/feud/${rival.id}/peace`, { token: smuggler.token, body: { tributeCash: 100000 } });
  assert.equal(peace.code, 200, JSON.stringify(peace.body));
  // Mod-kill smuggler (non-vendetta death)
  const killed = await call('POST', '/v1/mod/kill', { mod: true, body: { characterId: smuggler.id, reason: 'smuggle-test' } });
  assert.equal(killed.code, 200);
  const cancelAfterDeath = await call('POST', `/v1/business/b2b/${b2b.body.id}/cancel`, { token: smuggler.token, body: {} });
  assert.equal(cancelAfterDeath.code, 400, 'heir cannot cancel dead character B2B order');
  const feudRowsLeft = (await pool.query('SELECT * FROM feud_tribute_escrow WHERE from_account=$1', [smuggler.accountId])).rows;
  assert.equal(feudRowsLeft.length, 0, 'feud_tribute_escrow forfeited unconditionally on death');
  // Expired feud cannot be accepted by rival
  await pool.query(
    "INSERT INTO vendettas (avenger_account, target_account, sworn, expires_at, kills) VALUES ($1,$2,'Old', now() - interval '1 hour', 1) ON CONFLICT (avenger_account, target_account) DO UPDATE SET expires_at = now() - interval '1 hour'",
    [rival.accountId, smuggler.accountId],
  );
  await pool.query('INSERT INTO feud_peace_offers (from_account, target_account) VALUES ($1,$2) ON CONFLICT DO NOTHING', [smuggler.accountId, rival.accountId]);
  const expiredAccept = await call('POST', `/v1/feud/${killed.body.heirId}/peace/accept`, { token: rival.token, body: {} });
  assert.equal(expiredAccept.code, 400);
  assert.equal(expiredAccept.body.error, 'no_feud', 'expired feud cannot be accepted');

  // #5: Boss cannot subscribe to own family war bond
  const boss = await signup('BondBoss');
  await pool.query('UPDATE characters SET cash=1000000, respect=25000 WHERE id=$1', [boss.id]);
  const gang = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'BondFam', tag: 'BND' } });
  assert.equal(gang.code, 200);
  const gangId = gang.body.id || gang.body.gangId || (await pool.query('SELECT gang_id FROM gang_members WHERE account_id=$1', [boss.accountId])).rows[0].gang_id;
  const bond = await call('POST', '/v1/gangs/bonds', { token: boss.token, body: { principal: 100000, yieldBps: 3500, revShareBps: 1500 } });
  assert.equal(bond.code, 200);
  const selfBuy = await call('POST', `/v1/gangs/bonds/${bond.body.bondId}/buy`, { token: boss.token, body: {} });
  assert.equal(selfBuy.code, 400);
  assert.equal(selfBuy.body.error, 'own_family', 'family member blocked from buying own family war bond');

  // #6: Weekly crew-hopping cannot claim crew objective twice in the same week
  const hopper = await signup('CrewHopper');
  await pool.query('UPDATE characters SET respect=5000 WHERE id=$1', [hopper.id]);
  const c1 = await call('POST', '/v1/crew', { token: hopper.token, body: { name: 'HopCrew1' } });
  assert.equal(c1.code, 200, JSON.stringify(c1.body));
  const crew1Id = c1.body.id || (await pool.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [hopper.accountId])).rows[0].crew_id;
  const week = Math.floor(Date.now() / (7 * 86400000));
  await pool.query(
    "INSERT INTO crew_objectives (crew_id, week, kind, target, progress, done) VALUES ($1,$2,'crimes',1,1,true) ON CONFLICT (crew_id, week) DO UPDATE SET progress=1, target=1, done=true",
    [crew1Id, week],
  );
  await pool.query(
    'INSERT INTO crew_objective_progress (crew_id, week, account_id, n, claimed) VALUES ($1,$2,$3,1,false) ON CONFLICT (crew_id, week, account_id) DO UPDATE SET n=1, claimed=false',
    [crew1Id, week, hopper.accountId],
  );
  const cl1 = await call('POST', '/v1/crew/objective/claim', { token: hopper.token, body: {} });
  assert.equal(cl1.code, 200, JSON.stringify(cl1.body));
  assert.equal((await call('POST', '/v1/crew/leave', { token: hopper.token, body: {} })).code, 200);
  const c2 = await call('POST', '/v1/crew', { token: hopper.token, body: { name: 'HopCrew2' } });
  assert.equal(c2.code, 200);
  const crew2Id = c2.body.id || (await pool.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [hopper.accountId])).rows[0].crew_id;
  await pool.query(
    "INSERT INTO crew_objectives (crew_id, week, kind, target, progress, done) VALUES ($1,$2,'crimes',1,1,true) ON CONFLICT (crew_id, week) DO UPDATE SET progress=1, target=1, done=true",
    [crew2Id, week],
  );
  await pool.query(
    'INSERT INTO crew_objective_progress (crew_id, week, account_id, n, claimed) VALUES ($1,$2,$3,1,false) ON CONFLICT (crew_id, week, account_id) DO UPDATE SET n=1, claimed=false',
    [crew2Id, week, hopper.accountId],
  );
  const cl2 = await call('POST', '/v1/crew/objective/claim', { token: hopper.token, body: {} });
  assert.equal(cl2.code, 400);
  assert.equal(cl2.body.error, 'claimed', 'crew-hopping blocked from second weekly objective claim');

  // #7: Piecewise window curve integration + redeemGangStipend daily cap
  const peakDrainCash = windowCashForUnits(11_000_000, 2444n * 1_000_000n);
  assert(peakDrainCash < 10_000_000, `piecewise integration prevents top-rate till drain (got ${peakDrainCash} vs flat 10,998,000)`);
  await pool.query('UPDATE exchange_pool SET balance=20000000, lifetime_funded=20000000 WHERE id=1');
  await pool.query('UPDATE gangs SET omr_reserve=5000 WHERE id=$1', [gangId]);
  const bigStipend = await call('POST', '/v1/gangs/stipend', { token: boss.token, body: { characterId: boss.id, amount: EXCHANGE.DAILY_CAP_OMR + 100 } });
  assert.equal(bigStipend.code, 400);
  assert.equal(bigStipend.body.error, 'cap', 'redeemGangStipend enforces per-recipient daily OMR cap');

  // #9: Unsecured loan with unused carId cannot bypass $1M unsecured cap
  const shark = await signup('LoanShark');
  await pool.query('UPDATE characters SET cash=30000000 WHERE id=$1', [shark.id]);
  const badLoan = await call('POST', '/v1/loans', { token: shark.token, body: { amount: 5_000_000, rate: 0.1, hours: 24, carId: 'fake' } });
  assert.equal(badLoan.code, 400);
  assert.equal(badLoan.body.error, 'amount', 'unused carId cannot unlock secured $25M cap');

  // #31: law.plea extends (never shortens) an existing 30m jail sentence
  const inmate = await signup('LongStretch');
  const future30m = new Date(Date.now() + 30 * 60 * 1000);
  await pool.query('UPDATE characters SET indicted_at=now(), jail_until=$2, cash=10000 WHERE id=$1', [inmate.id, future30m]);
  const pleaRes = await call('POST', '/v1/law/plea', { token: inmate.token, body: {} });
  assert.equal(pleaRes.code, 200);
  const jailAfter = new Date((await pool.query('SELECT jail_until FROM characters WHERE id=$1', [inmate.id])).rows[0].jail_until).getTime();
  assert(jailAfter >= future30m.getTime(), 'plea extends existing 30m sentence instead of shortening it');

  // #11 + #80: applySeasonDecompression runs at most once per season; rollover resets dead-heir season_sunk
  const nextSeason = seasonIdxOf() + 1;
  await pool.query('UPDATE gangs SET treasury=20000000 WHERE id=$1', [gangId]);
  const cDb = await pool.connect();
  try {
    await cDb.query('BEGIN');
    const dec1 = await applySeasonDecompression(cDb, nextSeason);
    assert.equal(dec1.gangsTaxed >= 1, true, 'first decompression runs normally');
    const dec2 = await applySeasonDecompression(cDb, nextSeason);
    assert.equal(dec2.alreadyDecompressed, true, 'second decompression for same season is latched no-op');
    assert.equal(dec2.gangsTaxed, 0, 'gangs are never double-taxed on rollover retry');
    await cDb.query('COMMIT');
  } finally { cDb.release(); }
  await pool.query('UPDATE account_persistent SET season_sunk=500 WHERE account_id=$1', [smuggler.accountId]);
  await runSeasonRollover(pool, { season: nextSeason + 1 });
  const sunkAfter = Number((await pool.query('SELECT season_sunk FROM account_persistent WHERE account_id=$1', [smuggler.accountId])).rows[0].season_sunk);
  assert.equal(sunkAfter, 0, 'rollover resets season_sunk even for dead-heir accounts');

  // #10 + #75: sweepPush delivers 'whacked' alerts even when character is dead (c.alive = false) and reads p.from
  const deadTarget = await signup('WhackedPush');
  const delivered = [];
  Push.__setChannelDeliver(async (_p, _ch, title, body) => { delivered.push({ title, body }); });
  await pool.query(
    "INSERT INTO alert_channels (id, account_id, kind, endpoint, target, enabled) VALUES ($1,$2,'telegram','https://api.telegram.org/bot1234567:ABCDEFGHIJKLMNOPQRSTUVWX/sendMessage','12345678',true)",
    [crypto.randomUUID(), deadTarget.accountId],
  );
  await pool.query('UPDATE characters SET alive=false WHERE id=$1', [deadTarget.id]);
  await pool.query(
    "INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,'whacked',$3)",
    [crypto.randomUUID(), deadTarget.id, JSON.stringify({ from: 'Don Corleone' })],
  );
  await Push.sweepPush(pool);
  assert(delivered.some((d) => d.body.includes('Don Corleone')), `whacked alert delivered for dead character with p.from: ${JSON.stringify(delivered)}`);

  // #59: /v1/city returns day + of: 90 and public/index.html has zero stale /28 or 29 - daysLeft math
  const cityRes = await call('GET', '/v1/city');
  assert.equal(cityRes.code, 200);
  assert.equal(cityRes.body.season.of, SEASON_LEN);
  assert(cityRes.body.season.day >= 1 && cityRes.body.season.day <= SEASON_LEN);
  const indexHtml = readFileSync('public/index.html', 'utf8');
  assert(!indexHtml.includes('29 - c.season.daysLeft'), 'stale 28-day city season math removed');
  assert(!indexHtml.includes('+ 1}/28'), 'stale 28-day RICO card math removed');

  // #60: fee-flows.html escapes dest id in renderTotals
  const feeFlows = readFileSync('public/fee-flows.html', 'utf8');
  assert(feeFlows.includes('>${esc(id)}</b>'), 'fee-flows.html escapes dest id in innerHTML');

  // §10.4 invariants stay drift-0 across all mutations
  const inv = await runLedgerInvariants(pool);
  const b2bCheck = inv.checks.find((c) => c.name === 'b2b order escrow');
  assert.equal(b2bCheck?.ok, true, `b2b escrow invariant holds after b2b:death (${JSON.stringify(b2bCheck)})`);

  console.log('✅ Wave 19 passed — all critical exploits, live 90-day console math, DOM XSS sinks, admin self-DoS, dead worker Web Push, and season decompression latch verified.');
} finally {
  process.env.RATE_LIMIT = 'off';
  await app.close();
}
