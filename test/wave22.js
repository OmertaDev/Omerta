// Wave 22 regression suite:
// #73 agentTurn & gateway concession:refund winning-bidder exclusion + sweepDueConcessions
// #74 withWorkerJobLease timeout cleanup + AbortSignal (no permanent lock/connection leak)
// #78 maybeSparkReferral prechain mode + claimReferral cycle rejection
// #79 agent referral snapshot (recruit_agent_at_claim), budget provisioning & held sweep guards
// #81 runMarqueePromoter POPULATION.TARGET bound + retireResident player loan repayment + spendable floor
// #82 arenaBoard memoization & full-empire ranking + tools/backup.sh encrypted lifecycle
// #83 schema indexes + worker retention schedules
// #84 streak.atRisk fix, dayBoard agent check-in state, weekly_bulletin early-week snapshot
// #94 OpenAPI heist roles / /integrations/muse / csp-report exclusion / agentTurn b2b:source & heistReadyAt / agent-alpha
// #99 funnelStats dynamic LEVEL_DIVISOR + synced docs/llms.txt
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildServer } from './server-fixture.js';
import { withWorkerJobLease } from '../src/workerlease.ts';
import { maybeSparkReferral, maybeQualifyReferral } from '../src/game.ts';
import { provisionAgentAcquisitionBudget, sweepHeldAgentReferrals } from '../src/agentreferrals.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { runMarqueePromoter } from '../src/house-agents.ts';
import { retireResident } from '../src/population.ts';
import { arenaBoard, clearArenaCache } from '../src/arena.ts';
import { funnelStats } from '../src/growth.ts';
import { ensureWeeklyBulletinSnapshot, snapshotWeeklyBulletin } from '../src/bulletin.ts';
import { sweepDueConcessions } from '../src/syndicate.ts';
import { POPULATION, dayOf, weekOf, bulletinOf, priceBlock } from '../src/rules.ts';

const prevCache = process.env.STANDING_CACHE_MS;
process.env.STANDING_CACHE_MS = '0';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, headers = {} } = {}) => {
  const res = await app.inject({
    method,
    url,
    payload: body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });
  let json = null;
  try { json = res.json(); } catch { /* non-json */ }
  return { code: res.statusCode, body: json, raw: res.body };
};

const mkPlayer = async (name, { agent = false, referralCode } = {}) => {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const authRes = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
    assert.equal(authRes.code, 200, JSON.stringify(authRes.body));
    token = authRes.body.token;
    await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  } else {
    const authRes = await call('POST', '/v1/auth/guest');
    assert.equal(authRes.code, 200);
    token = authRes.body.token;
  }
  const chRes = await call('POST', '/v1/character', {
    token,
    body: { name, ...(referralCode ? { referralCode } : {}) },
  });
  assert.equal(chRes.code, 200, JSON.stringify(chRes.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId, name };
};

try {
  // ── 1. #74 withWorkerJobLease timeout cleanup & AbortSignal ─────────────────────────────
  {
    let discarded = null;
    let aborted = false;
    const mockPool = {
      async connect() {
        return {
          async query() { return { rows: [{ ok: true }] }; },
          release(discard) { discarded = discard; },
        };
      },
    };
    let releaseHung = null;
    await assert.rejects(
      withWorkerJobLease(mockPool, 'hung-job', ({ signal }) => new Promise((resolve) => {
        releaseHung = resolve;
        signal?.addEventListener('abort', () => { aborted = true; });
      }), { forceAdvisory: true, timeoutMs: 40 }),
      /timed out after 40ms/,
    );
    assert.equal(aborted, true, 'timeout fires AbortSignal for cooperative job cancellation');
    const overlapBlocked = await withWorkerJobLease(mockPool, 'hung-job', async () => 'overlapped', {
      forceAdvisory: true,
      onLocked: 'still-locked',
    });
    assert.equal(overlapBlocked, 'still-locked', 'lease stays held while timed-out work is still in flight (#93)');
    releaseHung();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(discarded, true, 'once timed-out work settles, lockConn is discarded so Postgres drops advisory lock');
    const nextRun = await withWorkerJobLease(mockPool, 'hung-job', async () => 'recovered', {
      forceAdvisory: true,
      onLocked: 'still-locked',
    });
    assert.equal(nextRun, 'recovered', 'after timed-out work settles, lease clears cleanly for subsequent ticks');
  }

  // ── 2. #73 concession:refund excludes winning bidder of closed unsettled auction ────────
  {
    const winner = await mkPlayer('Charter Winner', { agent: true });
    const loser = await mkPlayer('Charter Loser', { agent: true });
    const wk = weekOf();
    const cid = `${wk}:harbor_master`;
    await pool.query(
      `INSERT INTO municipal_concessions (id, week, district, kind, closes_at, settled_at)
       VALUES ($1, $2, 'docks', 'harbor_master', now() - interval '5 minutes', NULL)
       ON CONFLICT (id) DO UPDATE SET closes_at = now() - interval '5 minutes', settled_at = NULL`,
      [cid, wk],
    );
    await pool.query(
      `INSERT INTO cash_auction_bids (concession_id, account_id, bidder_name, amount, updated_at)
       VALUES ($1, $2, $3, 250000, now() - interval '10 minutes'),
              ($1, $4, $5, 150000, now() - interval '9 minutes')`,
      [cid, winner.accountId, winner.name, loser.accountId, loser.name],
    );
    const wTurn = await call('GET', '/v1/agent/turn', { token: winner.token });
    assert.equal(wTurn.code, 200);
    assert.equal(
      wTurn.body.actions.some((a) => a.id === 'concession:refund'),
      false,
      'winning bidder of closed unsettled auction must NOT be offered concession:refund',
    );
    const lTurn = await call('GET', '/v1/agent/turn', { token: loser.token });
    assert.equal(lTurn.code, 200);
    assert.equal(
      lTurn.body.actions.some((a) => a.id === 'concession:refund'),
      true,
      'outbid loser of closed unsettled auction IS offered concession:refund',
    );
    const swept = await sweepDueConcessions(pool);
    assert.ok(swept.settled >= 1, 'sweepDueConcessions settles closed auctions');
    // Clean up loser's seeded bid & ledger neutrality by removing synthetic test rows
    await pool.query('DELETE FROM cash_auction_bids WHERE concession_id=$1', [cid]);
    await pool.query("DELETE FROM transactions WHERE reason='concession:win' AND counterparty=$1", [cid]);
    await pool.query('DELETE FROM municipal_concessions WHERE id=$1', [cid]);
  }

  // ── 3. #78 maybeSparkReferral prechain mode + claimReferral cycle rejection ─────────────
  {
    const a = await mkPlayer('Cycle Alpha');
    const b = await mkPlayer('Cycle Beta', { referralCode: a.name });
    const c = await mkPlayer('Cycle Gamma', { referralCode: b.name });
    const cyc2 = await call('POST', '/v1/referral/claim', { token: a.token, body: { code: b.name } });
    assert.equal(cyc2.code, 400);
    assert.equal(cyc2.body.error, 'cycle', '2-cycle A->B->A rejected');
    const cyc3 = await call('POST', '/v1/referral/claim', { token: a.token, body: { code: c.name } });
    assert.equal(cyc3.code, 400);
    assert.equal(cyc3.body.error, 'cycle', '3-cycle A->B->C->A rejected');

    const prevPrechain = process.env.REFERRAL_PRECHAIN_MODE;
    process.env.REFERRAL_PRECHAIN_MODE = 'on';
    try {
      await pool.query('UPDATE accounts SET created_ip=$1 WHERE id=$2', ['198.51.100.11', a.accountId]);
      await pool.query('UPDATE accounts SET created_ip=$1, auth_provider=$2 WHERE id=$3', ['203.0.113.22', 'email', b.accountId]);
      await pool.query('UPDATE characters SET respect=400, lc_crime=20 WHERE id=$1', [b.id]);
      const sparked = await maybeSparkReferral(pool, b.accountId);
      assert.deepEqual(sparked, { sparked: true }, 'unminted email-verified recruit sparks under REFERRAL_PRECHAIN_MODE=on');
    } finally {
      if (prevPrechain === undefined) delete process.env.REFERRAL_PRECHAIN_MODE;
      else process.env.REFERRAL_PRECHAIN_MODE = prevPrechain;
    }
  }

  // ── 4. #79 agent referral accounting snapshot + budget provisioning + held sweep ────────
  {
    const b1 = await provisionAgentAcquisitionBudget(pool, {
      id: 'w22-ep1', campaignId: 'w22camp', epochKey: 'ep1', qualifiedCash: 4000, maxRecruits: 5, active: true,
    });
    assert.equal(b1.ok, true);
    const b2 = await provisionAgentAcquisitionBudget(pool, {
      id: 'w22-ep2', campaignId: 'w22camp', epochKey: 'ep2', qualifiedCash: 4000, maxRecruits: 5, active: true,
    });
    assert.equal(b2.ok, true, 'provisioning a new active epoch deactivates the previous active epoch atomically');
    const ep1Active = (await pool.query('SELECT active FROM agent_acquisition_budgets WHERE id=$1', ['w22-ep1'])).rows[0].active;
    assert.equal(ep1Active, false, 'prior active epoch deactivated');

    // Provision organic budget and qualify a human recruit under an agent recruiter
    await provisionAgentAcquisitionBudget(pool, {
      id: 'w22-organic', campaignId: 'organic', epochKey: 'w22', qualifiedCash: 4000, retainedCash: 1000, maxRecruits: 3, active: true,
    });
    const agRecruiter = await mkPlayer('Ref Agent Boss', { agent: true });
    const huRecruit = await mkPlayer('Future Bot Human', { referralCode: agRecruiter.name });
    await pool.query('UPDATE accounts SET created_ip=$1 WHERE id=$2', ['198.51.100.71', agRecruiter.accountId]);
    await pool.query('UPDATE accounts SET created_ip=$1 WHERE id=$2', ['203.0.113.72', huRecruit.accountId]);
    await pool.query('UPDATE account_persistent SET minted=true, checkins_lifetime=4 WHERE account_id=$1', [huRecruit.accountId]);
    await pool.query('UPDATE characters SET respect=1000, lc_crime=40, cash=30000 WHERE id=$1', [huRecruit.id]);
    const qRes = await maybeQualifyReferral(pool, huRecruit.accountId);
    assert.equal(qRes?.qualified, true);
    assert.equal(qRes?.agentCash, 4000);

    // Now the human recruit converts to an agent via /v1/auth/agent-key
    const akRes = await call('POST', '/v1/auth/agent-key', { token: huRecruit.token });
    assert.equal(akRes.code, 200);

    // Re-provision existing organic budget with smaller maxRecruits -> must keep worstCase <= reserved
    await provisionAgentAcquisitionBudget(pool, {
      id: 'w22-organic', campaignId: 'organic', epochKey: 'w22', qualifiedCash: 5000, retainedCash: 1000, maxRecruits: 1, active: true,
    });
    const inv = await runLedgerInvariants(pool, { alert: false });
    const acqCheck = inv.checks.find((c) => c.name === 'agent acquisition budget accounting');
    assert.equal(acqCheck?.ok, true, `agent acquisition invariants must hold after recruit upgrades to agent: ${JSON.stringify(acqCheck)}`);

    // Held sweep: recruit who turned agent before sweep is skipped; human recruit gets paid with default ledger + counterparty
    await pool.query('UPDATE agent_acquisition_budgets SET active=false WHERE campaign_id=$1', ['organic']);
    const heldHuman = await mkPlayer('Held Human Recruit', { referralCode: agRecruiter.name });
    await pool.query('UPDATE accounts SET created_ip=$1 WHERE id=$2', ['203.0.113.73', heldHuman.accountId]);
    await pool.query('UPDATE account_persistent SET minted=true, checkins_lifetime=4 WHERE account_id=$1', [heldHuman.accountId]);
    await pool.query('UPDATE characters SET respect=1000, lc_crime=40, cash=30000 WHERE id=$1', [heldHuman.id]);
    const qHeld = await maybeQualifyReferral(pool, heldHuman.accountId);
    assert.equal(qHeld?.qualified, true);
    assert.equal(qHeld?.agentCash, 0);

    await provisionAgentAcquisitionBudget(pool, {
      id: 'w22-organic-release', campaignId: 'organic', epochKey: 'w22r', qualifiedCash: 4000, maxRecruits: 2, active: true,
    });
    const swept = await sweepHeldAgentReferrals(pool, { campaignId: 'organic' });
    assert.equal(swept.released, 1, 'sweepHeldAgentReferrals releases eligible held claim with default ledgerFn');
    assert.equal(swept.totalPaid, 4000);
    const txRow = (await pool.query(
      "SELECT counterparty FROM transactions WHERE reason='referral:agent_qualified' AND character_id=$1 ORDER BY at DESC LIMIT 1",
      [agRecruiter.id],
    )).rows[0];
    assert.equal(txRow?.counterparty, heldHuman.id, 'sweepHeldAgentReferrals records recruit counterparty on ledger row');
  }

  // ── 5. #81 retireResident repays living player lender + marquee respects POPULATION.TARGET ─
  {
    const lender = await mkPlayer('Street Banker');
    await pool.query('UPDATE characters SET cash = cash + 10000 WHERE id=$1', [lender.id]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',10000,'admin:seed')",
      [crypto.randomUUID(), lender.id]);
    const npcAcct = 'npc-retire-acct';
    const npcChar = 'npc-retire-char';
    await pool.query("INSERT INTO accounts (id, auth_provider, auth_subject) VALUES ($1,'npc','npc:retire')", [npcAcct]);
    await pool.query("INSERT INTO account_persistent (account_id, npc_flag) VALUES ($1,true)", [npcAcct]);
    await pool.query("INSERT INTO characters (id, account_id, name, season, is_npc, cash, bank) VALUES ($1,$2,'Retiring Debtor',1,true,12000,0)",
      [npcChar, npcAcct]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',12000,'npc:seed')",
      [crypto.randomUUID(), npcChar]);
    await pool.query(
      "INSERT INTO loans (id, lender_character, borrower_character, principal, rate, hours, status, due_at) VALUES ($1,$2,$3,5000,0.1,24,'active',now()+interval '12 hours')",
      [crypto.randomUUID(), lender.id, npcChar],
    );
    const lenderBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [lender.id])).rows[0].cash);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await retireResident(client, npcChar);
      await client.query('COMMIT');
    } finally { client.release(); }
    const lenderAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [lender.id])).rows[0].cash);
    assert.equal(lenderAfter - lenderBefore, 5500, 'retireResident repays living player lender principal+interest out of NPC cash');

    // Fill living NPCs up to POPULATION.TARGET and confirm runMarqueePromoter does not overshoot TARGET
    const curNpcs = Number((await pool.query('SELECT COUNT(*) n FROM characters WHERE alive AND is_npc')).rows[0].n);
    const toSeed = Math.max(0, Number(POPULATION.TARGET) - curNpcs);
    for (let i = 0; i < toSeed; i++) {
      const aid = `npc-cap-a-${i}`, cid = `npc-cap-c-${i}`;
      await pool.query("INSERT INTO accounts (id, auth_provider, auth_subject) VALUES ($1,'npc',$2)", [aid, `npc:cap:${i}`]);
      await pool.query("INSERT INTO account_persistent (account_id, npc_flag) VALUES ($1,true)", [aid]);
      await pool.query("INSERT INTO characters (id, account_id, name, season, is_npc, cash) VALUES ($1,$2,$3,1,true,100)",
        [cid, aid, `Cap Resident ${i}`]);
    }
    const beforeMarquee = Number((await pool.query('SELECT COUNT(*) n FROM characters WHERE alive AND is_npc')).rows[0].n);
    await runMarqueePromoter(pool, { force: true });
    const afterMarquee = Number((await pool.query('SELECT COUNT(*) n FROM characters WHERE alive AND is_npc')).rows[0].n);
    assert.equal(afterMarquee, beforeMarquee, 'runMarqueePromoter never spawns boss NPCs above POPULATION.TARGET');
  }

  // ── 6. #82 arenaBoard memoization + full-empire ranking + backup.sh checks ──────────────
  {
    const invested = await mkPlayer('Invested Tycoon Bot', { agent: true });
    await pool.query('UPDATE characters SET cash=100, bank=0, respect=400 WHERE id=$1', [invested.id]);
    await pool.query(
      "INSERT INTO businesses (id, character_id, kind, tier, acquired_at, last_collect_at, upkeep_at, scrutiny_at) VALUES ($1,$2,'laundromat',2,now(),now(),now(),now())",
      [crypto.randomUUID(), invested.id],
    );
    const liquidBot = await mkPlayer('Liquid Only Bot', { agent: true });
    await pool.query('UPDATE characters SET cash=800, bank=0, respect=10 WHERE id=$1', [liquidBot.id]);

    process.env.STANDING_CACHE_MS = '30000';
    clearArenaCache(pool);
    const snap1 = await arenaBoard(pool, { baseUrl: 'https://www.omerta.fun' });
    const snap2 = await arenaBoard(pool, { baseUrl: 'https://www.omerta.fun' });
    assert.equal(snap1, snap2, 'arenaBoard returns memoized snapshot object within TTL');
    const idxInvested = snap1.leaderboard.findIndex((r) => r.name === invested.name);
    const idxLiquid = snap1.leaderboard.findIndex((r) => r.name === liquidBot.name);
    assert.ok(idxInvested >= 0 && idxLiquid >= 0 && idxInvested < idxLiquid,
      'arenaBoard ranks invested empire ahead of small liquid-only bot');
    clearArenaCache(pool);
    process.env.STANDING_CACHE_MS = '0';

    const backupSh = fs.readFileSync('tools/backup.sh', 'utf8');
    assert.ok(backupSh.includes('ENC_PART="$OUT.enc.part"'), 'backup.sh writes encrypted dump via atomic .enc.part');
    assert.ok(backupSh.includes('| pg_restore -l >/dev/null'), 'backup.sh verifies decrypted stream via pg_restore -l');
    assert.ok(backupSh.includes('rm -f "$OUT"'), 'backup.sh deletes plaintext dump after verified encryption');
    assert.ok(backupSh.includes("omerta-*.dump.enc' -mtime +14 -delete"), 'backup.sh prunes expired encrypted dumps');
  }

  // ── 7. #84 streak.atRisk, dayBoard agent check-in, weekly_bulletin early-week snapshot ──
  {
    const streakPlayer = await mkPlayer('Streak Tester');
    const today = dayOf();
    await pool.query('UPDATE account_persistent SET login_day=$2, login_streak=4 WHERE account_id=$1', [streakPlayer.accountId, today - 1]);
    const atRiskBoard = (await call('GET', '/v1/streak', { token: streakPlayer.token })).body;
    assert.equal(atRiskBoard.atRisk, true, 'streak is atRisk when last claim was yesterday and not yet claimed today');

    await pool.query('UPDATE account_persistent SET login_day=$2, login_streak=4 WHERE account_id=$1', [streakPlayer.accountId, today - 3]);
    const brokenBoard = (await call('GET', '/v1/streak', { token: streakPlayer.token })).body;
    assert.equal(brokenBoard.atRisk, false, 'streak is NOT atRisk once already broken (lastDay < today - 1)');

    const agDay = await mkPlayer('Agent Day Tester', { agent: true });
    const dayBefore = (await call('GET', '/v1/day', { token: agDay.token })).body;
    const itemBefore = dayBefore.items.find((i) => i.id === 'streak');
    assert.equal(itemBefore.state, 'ready', 'agent dayBoard check-in starts ready');
    const chk = await call('POST', '/v1/daily/checkin', { token: agDay.token, body: {} });
    assert.equal(chk.code, 200);
    const dayAfter = (await call('GET', '/v1/day', { token: agDay.token })).body;
    const itemAfter = dayAfter.items.find((i) => i.id === 'streak');
    assert.equal(itemAfter.state, 'done', 'agent dayBoard check-in transitions to done after /v1/daily/checkin');

    // Weekly bulletin early-week snapshot preserves gameplay increments before first /v1/bulletin read
    const bulPlayer = await mkPlayer('Bulletin Early Bird');
    const wk = weekOf();
    const theme = bulletinOf(wk);
    await pool.query('DELETE FROM weekly_bulletin WHERE account_id=$1', [bulPlayer.accountId]);
    await ensureWeeklyBulletinSnapshot(pool, bulPlayer.accountId, theme.metric);
    await pool.query(`UPDATE account_persistent SET ${theme.metric} = COALESCE(${theme.metric}, 0) + 3 WHERE account_id=$1`, [bulPlayer.accountId]);
    const bulRes = await call('GET', '/v1/bulletin', { token: bulPlayer.token });
    assert.equal(bulRes.code, 200);
    assert.equal(bulRes.body.progress, 3, 'weekly_bulletin preserves progress earned before first /v1/bulletin view');

    const bulkSnap = await snapshotWeeklyBulletin(pool);
    assert.equal(bulkSnap.week, wk, 'snapshotWeeklyBulletin runs cleanly for current week');
  }

  // ── 8. #94 OpenAPI, agentTurn b2b:source stock reserve, heistReadyAt, agent-alpha ───────
  {
    const openapi = (await call('GET', '/openapi.json')).body;
    const joinRoles = openapi.paths['/v1/heists/{id}/join']?.post?.requestBody?.content?.['application/json']?.schema?.properties?.role?.enum;
    assert.ok(Array.isArray(joinRoles) && joinRoles.includes('wheelman') && joinRoles.includes('brains') && !joinRoles.includes('driver'),
      'OpenAPI heist join role enum matches HEIST_ROLES (wheelman/brains/gun, not driver)');
    assert.ok(openapi.paths['/integrations/muse']?.get, 'OpenAPI includes GET /integrations/muse');
    assert.ok(openapi.paths['/integrations/muse/tools']?.get, 'OpenAPI includes GET /integrations/muse/tools');
    assert.ok(openapi.paths['/integrations/muse/call']?.post, 'OpenAPI includes POST /integrations/muse/call');
    assert.equal(openapi.paths['/v1/csp-report'], undefined, 'OpenAPI excludes browser-only /v1/csp-report');

    const bot = await mkPlayer('B2B Reserve Bot', { agent: true });
    await pool.query("UPDATE characters SET cash=100000, respect=1000, loc='docks', heist_at=now()+interval '10 minutes' WHERE id=$1", [bot.id]);
    const buyer = await mkPlayer('B2B Buyer');
    const blk = priceBlock();
    // Leave only 2 units above the 40-unit human reserve (250 - 40 - 208 = 2 < qty 5)
    await pool.query("DELETE FROM goods_market_liquidity WHERE price_block=$1 AND district='docks' AND good_id='gin'", [blk]);
    await pool.query(
      `INSERT INTO goods_market_liquidity (price_block, district, good_id, bought, sold)
       VALUES ($1, 'docks', 'gin', 208, 0)`,
      [blk],
    );
    await pool.query(
      `INSERT INTO business_b2b_orders (id, buyer_account, buyer_character, buyer_name, district, item_kind, qty, price, status)
       VALUES ($1, $2, $3, $4, 'docks', 'gin', 5, 50000, 'open')`,
      [crypto.randomUUID(), buyer.accountId, buyer.id, buyer.name],
    );
    const turnRes = await call('GET', '/v1/agent/turn', { token: bot.token });
    assert.equal(turnRes.code, 200);
    assert.equal(
      turnRes.body.actions.some((a) => a.id.startsWith('b2b:source:')),
      false,
      'agentTurn b2b:source respects GOODS_MARKET.HUMAN_RESERVE_UNITS so agents do not hit 400 goods_stock',
    );
    // With no instant executable actions (hospitalized 2h, zero cash/energy/nerve), nextWakeAt must reflect heist_at (~10m), not heist_at + 8h
    await pool.query(
      "UPDATE characters SET cash=0, bank=0, energy=0, nerve=0, hosp_until=now()+interval '2 hours', heist_at=now()+interval '10 minutes' WHERE id=$1",
      [bot.id],
    );
    const wakeTurn = await call('GET', '/v1/agent/turn', { token: bot.token });
    assert.equal(wakeTurn.code, 200);
    assert.equal(wakeTurn.body.actions.length, 0, 'hospitalized broke bot has no executable actions');
    const wakeMs = wakeTurn.body.nextWakeAt ? Date.parse(wakeTurn.body.nextWakeAt) : 0;
    assert.ok(wakeMs > Date.now() && wakeMs < Date.now() + 20 * 60 * 1000,
      `heistReadyAt uses ch.heist_at directly instead of double-adding +8h HEIST_CD_MS (got ${wakeTurn.body.nextWakeAt})`);

    const alphaSrc = fs.readFileSync('tools/agent-alpha.js', 'utf8');
    assert.ok(alphaSrc.includes("'crew_accept'") && alphaSrc.includes("'loan_offer'"),
      'agent-alpha ALLOWED_KINDS includes crew_accept and loan_offer');
  }

  // ── 9. #83 schema indexes + worker retention & #99 funnelStats LEVEL_DIVISOR + docs ─────
  {
    const schema = fs.readFileSync('schema.sql', 'utf8');
    for (const idx of [
      'ix_notifications_created_at',
      'ix_email_auth_codes_expires_at',
      'ix_vendettas_expires_at',
      'ix_transactions_account_id',
      'ix_oauth_states_created_at',
      'ix_gala_guests_at',
    ]) {
      assert.ok(schema.includes(idx), `schema.sql defines ${idx}`);
    }
    const workerSrc = fs.readFileSync('src/worker.ts', 'utf8');
    assert.ok(workerSrc.includes("sweepDueConcessions(pool)"), 'worker.ts schedules sweepDueConcessions');
    assert.ok(workerSrc.includes("snapshotWeeklyBulletin(pool)"), 'worker.ts schedules snapshotWeeklyBulletin');
    assert.ok(workerSrc.includes("notifications retention"), 'worker.ts prunes old notifications');
    assert.ok(workerSrc.includes("email auth code retention"), 'worker.ts prunes expired email_auth_codes');

    // funnelStats uses dynamic PACING.LEVEL_DIVISOR (=10): respect 100 is L4 (not L5!)
    const fChar = await mkPlayer('Funnel Level Four');
    await pool.query('UPDATE characters SET respect=100 WHERE id=$1', [fChar.id]);
    const stats1 = await funnelStats(pool);
    await pool.query('UPDATE characters SET respect=160 WHERE id=$1', [fChar.id]);
    const stats2 = await funnelStats(pool);
    assert.equal(stats2.levels.lvl_5_9 - stats1.levels.lvl_5_9, 1,
      'funnelStats uses PACING.LEVEL_DIVISOR=10 (respect 160 crosses L5, respect 100 stays L1-4)');
    assert.equal(stats1.levels.lvl_1_4 - stats2.levels.lvl_1_4, 1,
      'respect 100 sits in lvl_1_4 before crossing 160');

    const wiki = fs.readFileSync('public/wiki.html', 'utf8');
    assert.ok(wiki.includes('46 jobs') && wiki.includes('39 pay-once jobs') && wiki.includes('6/24h') && wiki.includes('$0 first choice'),
      'wiki.html reflects live crimes, missions, refill cap, and Path cost');
    const llms = (await call('GET', '/llms.txt')).raw;
    assert.ok(!llms.includes('$300 craft:recipe:hardened_steel'), '/llms.txt drops stale $300 craft claim');
  }

  console.log('Wave 22: worker leases, concession refunds, referral cycles/accounting, marquee/retire, arena cache, streak/day/bulletin, OpenAPI & docs passed.');
} finally {
  if (prevCache === undefined) delete process.env.STANDING_CACHE_MS;
  else process.env.STANDING_CACHE_MS = prevCache;
  await app.close();
}
