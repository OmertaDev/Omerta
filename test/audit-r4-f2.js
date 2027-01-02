// Round 4 Audit Fixer F2 — Comprehensive Regression & §10.4 Zero-Drift Suite
// Covers R4-H1-001 through R4-H1-020 (owned F2 surfaces), R4-H9-005, and R4-H8-006.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import {
  agentTurn,
  characterStateFingerprint,
  characterStructuralFingerprint,
  fastPathResourcesMatch,
  invalidateCityBoardCache,
  recordCapoDirectiveSpend,
} from '../src/agentturn.ts';
import { buildAgentActionLockHooks, performAgentAction } from '../src/agent-dispatch.ts';
import { executeAutonomousTurnForAccount } from '../src/house-agents.ts';
import { startCloudShift, runCloudShiftAgents } from '../src/cloud-shift.ts';
import { settlePrimeTime } from '../src/primetime.ts';
import { runEconomyMonitor, economyHealthReport } from '../src/economy-monitor.ts';
import { buildCityBlotterItems, cityPaperBoard, cityPulseBoard, clearArenaCache } from '../src/arena.ts';
import { dailyCaperSeedOf } from '../src/caper.ts';
import { recordPlayerIntel } from '../src/playerintel.ts';
import { dayOf, M4, PRIME_TIME, primeTimeOf, seasonIdxOf } from '../src/rules.ts';
import * as G from '../src/game.ts';
import { createAgentAlphaTestRunner, recommendationOf } from '../tools/agent-alpha.js';

const execFileAsync = promisify(execFile);
async function securePrivateTempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  if (process.platform === 'win32') {
    const script = `
      $ErrorActionPreference = 'Stop'
      $target = $env:OMERTA_F2_ACL_TARGET
      $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
      $system = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
      $admins = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
      $acl = New-Object System.Security.AccessControl.DirectorySecurity
      $acl.SetOwner($user)
      $acl.SetAccessRuleProtection($true, $false)
      $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
        [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
      foreach ($sid in @($user, $system, $admins)) {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
          $sid,
          [System.Security.AccessControl.FileSystemRights]::FullControl,
          $inherit,
          [System.Security.AccessControl.PropagationFlags]::None,
          [System.Security.AccessControl.AccessControlType]::Allow
        )
        [void]$acl.AddAccessRule($rule)
      }
      $directory = New-Object System.IO.DirectoryInfo($target)
      $directory.SetAccessControl($acl)
    `;
    await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, OMERTA_F2_ACL_TARGET: dir },
      timeout: 10000,
      windowsHide: true,
    });
  } else {
    await chmod(dir, 0o700);
  }
  return dir;
}

process.env.RATE_LIMIT = 'off';
process.env.AGENT_CLOUD_SHIFT_MAX_PER_IP = '2';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, remoteAddress } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: body,
    ...(remoteAddress ? { remoteAddress } : {}),
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = null; }
  return { code: res.statusCode, body: parsed };
};

const mk = async (name, { agent = false, remoteAddress } = {}) => {
  let token;
  if (agent) {
    const boot = await call('POST', '/v1/auth/agent', {
      body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') },
      remoteAddress,
    });
    assert.equal(boot.code, 200, JSON.stringify(boot.body));
    token = boot.body.token;
    await call('POST', '/v1/auth/guest/bootstrap/ack', { token, remoteAddress });
  } else {
    const g = await call('POST', '/v1/auth/guest', { remoteAddress });
    assert.equal(g.code, 200);
    token = g.body.token;
  }
  const chRes = await call('POST', '/v1/character', { token, body: { name }, remoteAddress });
  assert.equal(chRes.code, 200, JSON.stringify(chRes.body));
  const row = (await pool.query(
    'SELECT id, account_id, name FROM characters WHERE name=$1 AND alive ORDER BY created_at DESC LIMIT 1',
    [name],
  )).rows[0];
  return { token, id: String(row.id), accountId: String(row.account_id), name: String(row.name) };
};

const grantCash = async (cid, amount, reason = 'crime:pick') => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [cid, amount]);
  await pool.query(
    'INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
    [crypto.randomUUID(), cid, 'cash', amount, reason],
  );
};

try {
  // ── 1. R4-H1-001: Comeback thaw resets last_collect_at so 0 unearned cold income is minted ──
  {
    const p = await mk('F2 Comeback Thaw');
    await grantCash(p.id, 300_000);
    await pool.query('UPDATE characters SET respect = 10000 WHERE id=$1', [p.id]);
    const bought = await call('POST', '/v1/business/laundromat/buy', { token: p.token });
    assert.equal(bought.code, 200, JSON.stringify(bought.body));
    await pool.query(
      `UPDATE businesses
          SET upkeep_at = now() - INTERVAL '8 days',
              last_collect_at = now() - INTERVAL '8 days'
        WHERE character_id = $1`,
      [p.id],
    );
    await pool.query(
      "UPDATE account_persistent SET last_active_at = now() - INTERVAL '8 days', comeback_away_days = 0 WHERE account_id=$1",
      [p.accountId],
    );
    const cb = await call('POST', '/v1/comeback/claim', { token: p.token, body: {} });
    assert.equal(cb.code, 200, JSON.stringify(cb.body));
    assert.equal(cb.body.frontsThawed, 1, 'cold front thawed');
    const bizAfter = (await call('GET', '/v1/business', { token: p.token })).body.businesses;
    assert.equal(bizAfter[0].cold, false, 'front is no longer cold');
    assert.equal(bizAfter[0].upkeepOwed, 0, 'upkeep reset on thaw');
    assert.equal(bizAfter[0].pending, 0, 'R4-H1-001: thawed cold front accrues $0 unearned back-income');
    console.log('✓ R4-H1-001 Comeback thaw zeroes unearned cold-period pending cash');
  }

  // ── 2. R4-H1-002: No same-day double streak payout via streak -> comeback -> streak ──
  {
    const p = await mk('F2 Streak Amnesty');
    await pool.query(
      `UPDATE account_persistent
          SET last_active_at = now() - INTERVAL '8 days',
              streak_best = 10,
              login_streak = 0,
              login_day = 0
        WHERE account_id = $1`,
      [p.accountId],
    );
    const s1 = await call('POST', '/v1/streak/claim', { token: p.token, body: {} });
    assert.equal(s1.code, 200, JSON.stringify(s1.body));
    assert.equal(s1.body.streak, 1);

    const cb = await call('POST', '/v1/comeback/claim', { token: p.token, body: {} });
    assert.equal(cb.code, 200, JSON.stringify(cb.body));
    assert.equal(cb.body.streakRestored, true);
    assert.equal(cb.body.loginStreak, 5);

    // Same UTC day second claim MUST be rejected
    const s2 = await call('POST', '/v1/streak/claim', { token: p.token, body: {} });
    assert.equal(s2.code, 400);
    assert.equal(s2.body.error, 'claimed', 'R4-H1-002: second same-day streak claim blocked');

    // Even if login_day were manually rewound, account_daily_claims still blocks double payout
    await pool.query('UPDATE account_persistent SET login_day = $2 WHERE account_id=$1', [p.accountId, dayOf() - 1]);
    const board = await call('GET', '/v1/streak', { token: p.token });
    assert.equal(board.body.claimedToday, true, 'streakBoard honors account_daily_claims');
    const s3 = await call('POST', '/v1/streak/claim', { token: p.token, body: {} });
    assert.equal(s3.code, 400);
    assert.equal(s3.body.error, 'claimed', 'account_daily_claims hard-blocks double streak claim');
    console.log('✓ R4-H1-002 Same-day double streak claim blocked via login_day preservation + account_daily_claims');
  }

  // ── 3. R4-H1-003: GET /v1/questing respects Player Intel, Safehouse, and Witness Protection ──
  {
    const hunter = await mk('F2 Intel Hunter');
    const prey = await mk('F2 Hidden Prey');
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [hunter.id]);
    await pool.query(
      "UPDATE characters SET loc='cathedral', safe_until = now() + INTERVAL '2 hours', witpro_until = now() + INTERVAL '2 hours' WHERE id=$1",
      [prey.id],
    );
    await pool.query(
      `INSERT INTO rival_events (id, victim_account, aggressor_account, kind, detail)
       VALUES ($1, $2, $3, 'jump', '{}')`,
      [crypto.randomUUID(), hunter.accountId, prey.accountId],
    );
    const q1 = await call('GET', '/v1/questing', { token: hunter.token });
    assert.equal(q1.code, 200);
    assert.equal(q1.body.nemesis.name, prey.name);
    assert.notEqual(q1.body.nemesis.district, 'cathedral', 'R4-H1-003: must NOT leak live cathedral loc');
    assert.equal(q1.body.nemesis.district, 'docks', 'falls back to caller loc without intel');
    assert.ok(!String(q1.body.nemesis.response).toLowerCase().includes('cathedral'));

    // Move prey to foundry while still hidden -> still no leak
    await pool.query("UPDATE characters SET loc='foundry' WHERE id=$1", [prey.id]);
    const q2 = await call('GET', '/v1/questing', { token: hunter.token });
    assert.equal(q2.body.nemesis.district, 'docks', 'must NOT track rival move to foundry');

    // Give hunter valid Player Intel for 'neon' while prey is in 'foundry' and exposed -> discloses intel loc ('neon'), NOT live 'foundry'
    await recordPlayerIntel(pool, hunter.accountId, {
      id: prey.id, account_id: prey.accountId, name: prey.name, respect: 0, loc: 'neon', is_npc: false,
    }, { source: 'detective' });
    // While still safehoused/witpro, even recorded intel is suppressed
    const qHiddenIntel = await call('GET', '/v1/questing', { token: hunter.token });
    assert.equal(qHiddenIntel.body.nemesis.district, 'docks', 'safehouse/witpro suppresses intel disclosure');

    await pool.query('UPDATE characters SET safe_until=NULL, witpro_until=NULL WHERE id=$1', [prey.id]);
    const qExposedIntel = await call('GET', '/v1/questing', { token: hunter.token });
    assert.equal(qExposedIntel.body.nemesis.district, 'neon', 'discloses legitimate Player Intel district, not live loc');
    console.log('✓ R4-H1-003 GET /v1/questing enforces Player Intel, Safehouse, and Witness Protection');
  }

  // ── 4. R4-H1-004: fastPathResourcesMatch bounds + omitted fingerprint fields + recordCapoDirectiveSpend ──
  {
    const baseCh = {
      id: 'c-fp', generation: 1, loc: 'docks', cash: 100_000, bank: 100_000,
      nerve: 50, energy: 80, health: 45, heat: 30, heat_exposure: 0, indicted_at: null,
      muscle: 20, cunning: 20, speed: 20, respect: 1000, cb: 0, ammo: 20, contraband: 0, trade_rep: 0,
      shipment: 0, heist_standby: false, world_raid_at: null,
    };
    const verified = {
      issuedAt: Date.now() - 3_000,
      resources: {
        cashFloor: 100_000, bankFloor: 100_000, nerveFloor: 50, energyFloor: 80,
        healthFloor: 45, heatCeil: 30, lawStage: 'clean',
      },
    };
    assert.equal(fastPathResourcesMatch({ ...baseCh, cash: 100_800, bank: 100_200, nerve: 52, energy: 81, health: 47, heat: 29 }, verified), true, 'bounded passive tick allowed');
    assert.equal(fastPathResourcesMatch({ ...baseCh, health: 95 }, verified), false, 'medkit HP jump 45->95 invalidates fast path');
    assert.equal(fastPathResourcesMatch({ ...baseCh, heat: 10 }, verified), false, 'bribe heat drop 30->10 invalidates fast path');
    assert.equal(fastPathResourcesMatch({ ...baseCh, bank: 98_000 }, verified), false, '$2,000 bank withdrawal below $25M invalidates fast path');
    assert.equal(fastPathResourcesMatch({ ...baseCh, cash: 105_000 }, verified), false, '+$5,000 cash spike in 3s invalidates fast path');

    // Vault fee drop IS permitted strictly above $25M within elapsed vault fee bound
    const whaleVerified = {
      issuedAt: Date.now() - 10_000,
      resources: {
        cashFloor: 100_000, bankFloor: 50_000_000, nerveFloor: 50, energyFloor: 80,
        healthFloor: 100, heatCeil: 0, lawStage: 'clean',
      },
    };
    assert.equal(fastPathResourcesMatch({ ...baseCh, health: 100, heat: 0, bank: 49_999_990 }, whaleVerified), true, 'tiny passive vault fee above $25M passes');
    assert.equal(fastPathResourcesMatch({ ...baseCh, health: 100, heat: 0, bank: 49_998_000 }, whaleVerified), false, '$2,000 withdrawal above $25M still rejected');

    // Omitted fields now alter BOTH fingerprints
    const baseOwned = {
      skills: [], rackets: ['numbers'], racketLevels: { numbers: 1 }, assets: [], guns: [],
      items: { medkit: 1 }, cargo: {}, makings: {}, stash: [], batch: null,
      crewId: null, gangId: null, gangRole: null, gang: null, held: [],
      estateBonuses: { tier: 0, galaBuffActive: false },
      speakeasy: { district: 'docks', tier: 1, cellarBoostActive: false, cellarUnits: 0, raidRisk: false, shutSeconds: 0 },
      boats: [{ id: 'b1', kind: 'dinghy', run_route: null, run_until: null }],
      diaries: [{ district: 'docks', tier: 't1' }],
      cars: [], hotLootEquipped: [], hotLootUnequipped: {},
      businesses: [{ id: 'biz1', kind: 'laundromat', tier: 1, upkeepOwed: 0, cold: false, raidRisk: false, torched: false, stocked: false }],
      roadMilestonesClaimed: [],
      tactical: { hotBurnerId: null, hotBurnerUntil: null, hotBurnerJobsLeft: null, hotLootPity: 0, loadoutInsuredUntil: null },
    };
    const fpExact0 = characterStateFingerprint(baseCh, null, null, baseOwned);
    const fpStruct0 = characterStructuralFingerprint(baseCh, null, null, baseOwned);
    const mutations = [
      ['owned.items', baseCh, { ...baseOwned, items: {} }],
      ['businesses[].torched', baseCh, { ...baseOwned, businesses: [{ ...baseOwned.businesses[0], torched: true }] }],
      ['businesses[].raidRisk', baseCh, { ...baseOwned, businesses: [{ ...baseOwned.businesses[0], raidRisk: true }] }],
      ['ch.shipment', { ...baseCh, shipment: 5 }, baseOwned],
      ['ch.heist_standby', { ...baseCh, heist_standby: true }, baseOwned],
      ['ch.world_raid_at', { ...baseCh, world_raid_at: new Date().toISOString() }, baseOwned],
      ['owned.racketLevels', baseCh, { ...baseOwned, racketLevels: { numbers: 2 } }],
      ['owned.speakeasy', baseCh, { ...baseOwned, speakeasy: { ...baseOwned.speakeasy, cellarBoostActive: true } }],
      ['owned.boats', baseCh, { ...baseOwned, boats: [{ id: 'b1', kind: 'dinghy', run_route: 'havana', run_until: new Date().toISOString() }] }],
      ['owned.diaries', baseCh, { ...baseOwned, diaries: [...baseOwned.diaries, { district: 'neon', tier: 't1' }] }],
      ['loadoutInsuredUntil', baseCh, { ...baseOwned, tactical: { ...baseOwned.tactical, loadoutInsuredUntil: new Date().toISOString() } }],
    ];
    for (const [label, chMut, ownedMut] of mutations) {
      assert.notEqual(characterStateFingerprint(chMut, null, null, ownedMut), fpExact0, `exact FP detects ${label}`);
      assert.notEqual(characterStructuralFingerprint(chMut, null, null, ownedMut), fpStruct0, `structural FP detects ${label}`);
    }
    console.log('✓ R4-H1-004 fastPathResourcesMatch bounds & full fingerprint coverage verified');
  }

  // ── 5. R4-H1-006 + R4-H1-007: Cloud Shift capo_directives.spent_today + lock hooks + loan_repay telemetry ──
  {
    const bot = await mk('F2 CapShift Bot', { agent: true });
    await grantCash(bot.id, 100_000);
    await pool.query('UPDATE characters SET respect = 10000, energy = 100, nerve = 50 WHERE id=$1', [bot.id]);
    const dir = await call('POST', '/v1/syndicate/directives', {
      token: bot.token,
      body: { priorityLoop: 'empire', dailySpendCap: 15_000 },
    });
    assert.equal(dir.code, 200, JSON.stringify(dir.body));

    // Direct helper verification for dynamic fee spend accounting
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const spent = await recordCapoDirectiveSpend(client, bot.accountId, 'hotloot_insure', 7_250, 5_000);
      assert.equal(spent, 7_250, 'records actual higher cash delta over stale cost.cash');
      const exempt = await recordCapoDirectiveSpend(client, bot.accountId, 'hospital_heal', 2_000, 2_000);
      assert.equal(exempt, 0, 'exempt kinds do not consume dailySpendCap');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    // Autonomous execution via executeAutonomousTurnForAccount updates spent_today when spending on capped kinds
    await pool.query('UPDATE characters SET nerve = 0, energy = 0 WHERE id=$1', [bot.id]);
    let spentObserved = 0;
    for (let i = 0; i < 15; i++) {
      await pool.query('UPDATE characters SET street_action_at=NULL, train_at=NULL, nerve=0, energy=0 WHERE id=$1', [bot.id]);
      const ran = await executeAutonomousTurnForAccount(pool, bot.accountId);
      const row = (await pool.query('SELECT spent_today FROM capo_directives WHERE account_id=$1', [bot.accountId])).rows[0];
      spentObserved = Number(row?.spent_today || 0);
      if (spentObserved > 0) break;
      if (!ran.acted) break;
    }
    assert.ok(spentObserved > 0, `R4-H1-006: autonomous execution must update capo_directives.spent_today (got ${spentObserved})`);
    assert.ok(spentObserved <= 15_000, `R4-H1-006: autonomous spend (${spentObserved}) respects dailySpendCap (15000)`);

    // R4-H1-007: Verify all 8 previously omitted lock-hooked action families have non-null hooks
    for (const id of [
      'business:collect',
      'business:upgrade:biz-1',
      'business:stock:biz-1',
      'territory:collect',
      'territory:upgrade:docks',
      'syndicate:rounds',
      'gang:tribute:seat',
      'gang:war:action:raid',
    ]) {
      assert.ok(buildAgentActionLockHooks(id), `buildAgentActionLockHooks(${id}) must be non-null`);
    }
    console.log('✓ R4-H1-006 & R4-H1-007 Cloud Shift spend cap accounting + lock-hook parity verified');
  }

  // ── 6. R4-H1-008: settlePrimeTime waits for all 3 daily windows (no premature Window-1 Siege/Rally settle) ──
  {
    const prevLive = process.env.PRIME_TIME_LIVE;
    const prevMech = process.env.PRIME_TIME_MECH;
    const prevMode = process.env.PRIME_TIME_MODE;
    const realNow = Date.now;
    try {
      process.env.PRIME_TIME_LIVE = 'on';
      process.env.PRIME_TIME_MECH = 'siege';
      process.env.PRIME_TIME_MODE = 'value';
      const today = dayOf();
      const pt = primeTimeOf(today);
      const hrs = [...pt.hours].sort((a, b) => a - b);
      assert.equal(hrs.length, 3, '3 daily Prime Time windows');
      const afterWin1 = today * 86_400_000 + (hrs[0] + PRIME_TIME.WINDOW_H) * 3_600_000 + 60_000;
      const afterWin2 = today * 86_400_000 + (hrs[1] + PRIME_TIME.WINDOW_H) * 3_600_000 + 60_000;
      const afterWin3 = today * 86_400_000 + (hrs[2] + PRIME_TIME.WINDOW_H) * 3_600_000 + 60_000;

      const f1 = await mk('F2 Siege W1');
      const f2 = await mk('F2 Siege W2');
      const f3 = await mk('F2 Siege W3');
      for (const f of [f1, f2, f3]) await pool.query('UPDATE characters SET respect=5000 WHERE id=$1', [f.id]);
      await pool.query('DELETE FROM primetime_rally WHERE day=$1', [today]);
      await pool.query('INSERT INTO primetime_siege_targets (day, target) VALUES ($1, 300) ON CONFLICT (day) DO UPDATE SET target=300', [today]);

      const f1Cash0 = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [f1.id])).rows[0].cash);
      const j1 = await call('POST', '/v1/primetime/siege', { token: f1.token });
      assert.equal(j1.code, 200);
      assert.equal(j1.body.cracked, false);

      // Settle right after Window 1 closes (uncracked): MUST NOT stamp f1 settled=true!
      Date.now = () => afterWin1;
      const s1 = await settlePrimeTime(pool);
      assert.equal(s1.paid, 0, 'uncracked Window-1 siege pays 0');
      const f1Settled = (await pool.query('SELECT settled FROM primetime_rally WHERE day=$1 AND character_id=$2', [today, f1.id])).rows[0].settled;
      assert.equal(Boolean(f1Settled), false, 'R4-H1-008: Window-1 fighter MUST remain unsettled until siege cracks or last window closes');

      // Window 2: f2 and f3 join -> cracks siege (300/300)
      Date.now = realNow;
      await call('POST', '/v1/primetime/siege', { token: f2.token });
      const j3 = await call('POST', '/v1/primetime/siege', { token: f3.token });
      assert.equal(j3.body.cracked, true);

      Date.now = () => afterWin2;
      const s2 = await settlePrimeTime(pool);
      assert.equal(s2.paid, 3, 'all 3 fighters (including Window 1!) get paid once cracked');
      const f1Cash1 = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [f1.id])).rows[0].cash);
      assert.equal(f1Cash1 - f1Cash0, PRIME_TIME.SIEGE_CASH, 'Window-1 fighter receives full SIEGE_CASH');

      // Value Rally: MUST NOT settle after Window 1 closes; only settles after Window 3 closes
      process.env.PRIME_TIME_MECH = 'rally';
      await pool.query('DELETE FROM primetime_rally WHERE day=$1', [today]);
      const r1 = await mk('F2 Rally W1');
      await pool.query('UPDATE characters SET respect=5000 WHERE id=$1', [r1.id]);
      await pool.query('INSERT INTO primetime_rally (day, character_id, settled) VALUES ($1,$2,false)', [today, r1.id]);
      Date.now = () => afterWin1;
      const rs1 = await settlePrimeTime(pool);
      assert.equal(rs1.paid, 0, 'Value Rally must wait for all 3 windows before settling');
      Date.now = () => afterWin3;
      const rs3 = await settlePrimeTime(pool);
      assert.equal(rs3.paid, 1, 'Value Rally settles cleanly after final window closes');
      await pool.query('DELETE FROM primetime_rally WHERE day=$1', [today]);
    } finally {
      Date.now = realNow;
      if (prevLive === undefined) delete process.env.PRIME_TIME_LIVE; else process.env.PRIME_TIME_LIVE = prevLive;
      if (prevMech === undefined) delete process.env.PRIME_TIME_MECH; else process.env.PRIME_TIME_MECH = prevMech;
      if (prevMode === undefined) delete process.env.PRIME_TIME_MODE; else process.env.PRIME_TIME_MODE = prevMode;
    }
    console.log('✓ R4-H1-008 Prime Time 3-window settlement fairness verified');
  }

  // ── 7. R4-H1-009, R4-H1-010, R4-H1-020: Economy monitor dedup/priority, not_configured, zero-sum transfer netting ──
  {
    const baseMs = Date.now() - 2 * 60_000;
    const txSeedIds = [];
    const addTx = async (accountId, reason, currency, amount, atMs) => {
      const id = crypto.randomUUID();
      txSeedIds.push(id);
      await pool.query(
        'INSERT INTO transactions (id, account_id, currency, amount, reason, at) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, accountId, currency, amount, reason, new Date(atMs)],
      );
    };
    const noisyAcct = crypto.randomUUID();
    const exploitAcct = crypto.randomUUID();
    // 100 pairs of duplicate-timestamp positive rows for 1 noisy account
    for (let i = 0; i < 100; i++) {
      await addTx(noisyAcct, 'crime:pick', 'cash', 10, baseMs + i * 10);
      await addTx(noisyAcct, 'crime:pick', 'cash', 10, baseMs + i * 10);
    }
    // Critical OMR daily:all exploit row
    await addTx(exploitAcct, 'daily:all', 'omr', M4.DAILY_ALL_OMR + 999_999, baseMs + 5000);

    // Zero-sum territory:skirmish transfer pair
    await addTx(null, 'territory:skirmish', 'cash', -25_000, baseMs + 6000);
    await addTx(exploitAcct, 'territory:skirmish', 'cash', 25_000, baseMs + 6000);

    await pool.query("DELETE FROM telemetry WHERE event='economy_monitor'");
    let alertCalls = 0;
    const run1 = await runEconomyMonitor(pool, {
      now: new Date(baseMs + 30_000),
      alert: async () => { alertCalls++; return { recorded: true, webhook: 'not_configured' }; },
    });
    assert.ok(
      run1.issues.some((i) => i.name === 'daily_reward_amount_bound' && i.accountId === exploitAcct),
      'R4-H1-009: critical daily_reward_amount_bound survives 100 noisy duplicate pairs',
    );
    assert.equal(
      run1.issues.filter((i) => i.name === 'duplicate_positive_rows' && i.accountId === noisyAcct).length,
      1,
      'R4-H1-009: 100 duplicate pairs collapse to 1 deduplicated issue',
    );
    assert.equal(run1.notification, 'not_configured', 'R4-H1-010: run 1 returns not_configured');
    assert.equal(run1.notifiedKeys.length, 0, 'R4-H1-010: not_configured does NOT persist notifiedKeys');

    // Run 2 once webhook is active MUST still fire!
    const run2 = await runEconomyMonitor(pool, {
      now: new Date(baseMs + 35_000),
      alert: async () => { alertCalls++; return { recorded: true, webhook: 'sent' }; },
    });
    assert.equal(alertCalls, 2, 'R4-H1-010: active webhook fires after prior not_configured run');
    assert.equal(run2.notification, 'recorded');
    assert.ok(run2.notifiedKeys.length > 0);

    // Run 3 suppresses duplicate delivery
    const run3 = await runEconomyMonitor(pool, {
      now: new Date(baseMs + 40_000),
      alert: async () => { alertCalls++; return { recorded: true, webhook: 'sent' }; },
    });
    assert.equal(alertCalls, 2, 'confirmed delivery suppresses repeat alerts');
    assert.equal(run3.notification, 'unchanged');

    // R4-H1-020: territory:skirmish zero-sum transfer is NOT in topFaucets or topSinks
    assert.ok(!run2.flowSummary.topFaucets.some((f) => f.source === 'territory:skirmish'), 'zero-sum skirmish excluded from flowSummary.topFaucets');
    assert.ok(!run2.flowSummary.topSinks.some((s) => s.source === 'territory:skirmish'), 'zero-sum skirmish excluded from flowSummary.topSinks');
    assert.ok(run2.flowSummary.transferVolume >= 25_000, 'zero-sum skirmish tracked in transferVolume');

    const health = await economyHealthReport(pool);
    assert.ok(!health.window15m.topFaucets.some((f) => f.source === 'territory:skirmish'), 'zero-sum skirmish excluded from health.window15m.topFaucets');
    assert.ok(!health.window15m.topSinks.some((s) => s.source === 'territory:skirmish'), 'zero-sum skirmish excluded from health.window15m.topSinks');
    assert.ok(health.window15m.transferVolume >= 25_000, 'zero-sum skirmish tracked in health.window15m.transferVolume');

    // Clean up synthetic monitor transactions so §10.4 stays zero-drift
    await pool.query('DELETE FROM transactions WHERE id = ANY($1::text[])', [txSeedIds]);
    await pool.query("DELETE FROM telemetry WHERE event='economy_monitor'");
    console.log('✓ R4-H1-009, R4-H1-010, R4-H1-020 Economy monitor dedup/priority, webhook retry, & transfer netting verified');
  }

  // ── 8. R4-H1-011: Busted Daily Caper #1 does not burn City Handoff or inflate caper_runs_completed ──
  {
    const p = await mk('F2 Caper Handoff');
    const st1 = await call('POST', '/v1/caper/start', { token: p.token, body: {} });
    assert.equal(st1.code, 200);
    const r1 = st1.body.run.id;
    const oneClean = [{
      stopIndex: 0, title: 'S0', districtId: 'docks', play: 'quiet', outcome: 'clean',
      pointsDelta: 200, heatDelta: 10, heatAfter: 10, nerveAfter: 3, streakAfter: 1, note: 'Clean',
    }];
    await pool.query(
      'UPDATE daily_caper_runs SET stop_index=1, score=200, heat=95, nerve_left=3, history_json=$2 WHERE id=$1',
      [r1, JSON.stringify(oneClean)],
    );
    const bust1 = await call('POST', '/v1/caper/play', { token: p.token, body: { runId: r1, play: 'loud' } });
    assert.equal(bust1.code, 200);
    assert.equal(bust1.body.run.status, 'busted');
    assert.equal(bust1.body.summary.handoff.materialsDropped.length, 0);

    const apAfterBust = (await pool.query('SELECT caper_runs_completed FROM account_persistent WHERE account_id=$1', [p.accountId])).rows[0];
    assert.equal(Number(apAfterBust.caper_runs_completed), 0, 'R4-H1-011: busted run must NOT increment caper_runs_completed');

    // Attempt #2: 3 clean stops + cashout -> earns City Handoff!
    const st2 = await call('POST', '/v1/caper/start', { token: p.token, body: {} });
    assert.equal(st2.code, 200);
    const r2 = st2.body.run.id;
    const threeClean = [0, 1, 2].map((idx) => ({
      stopIndex: idx, title: `S${idx}`, districtId: 'docks', play: 'quiet', outcome: 'clean',
      pointsDelta: 300, heatDelta: 15, heatAfter: 15 * (idx + 1), nerveAfter: 3, streakAfter: idx + 1, note: 'Clean',
    }));
    await pool.query(
      'UPDATE daily_caper_runs SET stop_index=3, score=1200, heat=45, nerve_left=3, history_json=$2 WHERE id=$1',
      [r2, JSON.stringify(threeClean)],
    );
    const cash2 = await call('POST', '/v1/caper/cashout', { token: p.token, body: { runId: r2 } });
    assert.equal(cash2.code, 200, JSON.stringify(cash2.body));
    assert.equal(cash2.body.summary.handoff.materialsDropped.length, 1, 'R4-H1-011: Attempt #2 receives City Handoff material');
    assert.equal(cash2.body.summary.handoff.hotLootPityAdded, 1, 'Attempt #2 receives Hot Loot pity');
    assert.equal(cash2.body.summary.handoff.tacticalFavorAdded, 1, 'Attempt #2 receives tactical favor');

    const apAfterWin = (await pool.query('SELECT caper_runs_completed FROM account_persistent WHERE account_id=$1', [p.accountId])).rows[0];
    assert.equal(Number(apAfterWin.caper_runs_completed), 1, 'completed run increments caper_runs_completed to 1');

    // Attempt #3 same day cannot double-claim City Handoff
    const st3 = await call('POST', '/v1/caper/start', { token: p.token, body: {} });
    const r3 = st3.body.run.id;
    await pool.query(
      'UPDATE daily_caper_runs SET stop_index=3, score=1200, heat=45, nerve_left=3, history_json=$2 WHERE id=$1',
      [r3, JSON.stringify(threeClean)],
    );
    const cash3 = await call('POST', '/v1/caper/cashout', { token: p.token, body: { runId: r3 } });
    assert.equal(cash3.code, 200);
    assert.equal(cash3.body.summary.handoff.materialsDropped.length, 0, 'handoff remains once per UTC day');
    console.log('✓ R4-H1-011 Daily Caper busted run preserves City Handoff claim & caper_runs_completed');
  }

  // ── 9. R4-H1-012: Dead or banned Cloud Shift accounts release IP/global capacity slots ──
  {
    const ip = '203.0.113.55';
    const a1 = await mk('F2 Shift Dead', { agent: true, remoteAddress: ip });
    const a2 = await mk('F2 Shift Banned', { agent: true, remoteAddress: ip });
    const a3 = await mk('F2 Shift Live3', { agent: true, remoteAddress: ip });
    await startCloudShift(pool, a1.accountId, { ip });
    await startCloudShift(pool, a2.accountId, { ip });

    await pool.query('UPDATE characters SET alive = false WHERE id=$1', [a1.id]);
    await pool.query("UPDATE accounts SET status = 'banned' WHERE id=$1", [a2.accountId]);

    const res3 = await startCloudShift(pool, a3.accountId, { ip });
    assert.equal(res3.active, true, 'R4-H1-012: 3rd live agent on same IP succeeds after dead/banned slots released');
    const staleRows = (await pool.query(
      'SELECT account_id, enabled FROM agent_cloud_shifts WHERE account_id IN ($1, $2)',
      [a1.accountId, a2.accountId],
    )).rows;
    assert.ok(staleRows.every((r) => r.enabled === false), 'dead and banned shifts flipped to enabled=false');
    await runCloudShiftAgents(pool, { maxAgents: 2, force: true });
    console.log('✓ R4-H1-012 Dead/banned Cloud Shift accounts release IP & global capacity slots');
  }

  // ── 10. R4-H1-013, R4-H1-014, R4-H8-006: Pulse topHuman/stopsCleared/overextension/tab=start + Blotter SQL partitioning + clearArenaCache ──
  {
    const today = dayOf();
    const seed = dailyCaperSeedOf(today);
    const humanC = await mk('F2 Human Champ');
    await pool.query('DELETE FROM daily_caper_runs WHERE day=$1', [today]);
    const hist3Clean2Missed = [
      { stopIndex: 0, outcome: 'clean' },
      { stopIndex: 1, outcome: 'clean' },
      { stopIndex: 2, outcome: 'clean' },
      { stopIndex: 3, outcome: 'missed' },
      { stopIndex: 4, outcome: 'missed' },
    ];
    const nowMs = Date.now();
    for (let i = 0; i < 25; i++) {
      await pool.query(
        `INSERT INTO daily_caper_runs
           (id, day, seed_code, account_id, character_id, character_name, is_agent, status, stop_index, score, history_json, finished_at)
         VALUES ($1,$2,$3,$4,$5,$6,true,'completed',5,$7,$8,$9)`,
        [crypto.randomUUID(), today, seed, crypto.randomUUID(), crypto.randomUUID(), `F2 Bot ${i}`, 5000 - i, JSON.stringify(hist3Clean2Missed), new Date(nowMs - (i + 1) * 1000)],
      );
    }
    await pool.query(
      `INSERT INTO daily_caper_runs
         (id, day, seed_code, account_id, character_id, character_name, is_agent, status, stop_index, score, history_json, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,false,'completed',4,2200,$7,$8)`,
      [crypto.randomUUID(), today, seed, humanC.accountId, humanC.id, humanC.name, JSON.stringify(hist3Clean2Missed.slice(0, 4)), new Date(nowMs - 600_000)],
    );

    // Give a gang 3 freshly seized fortified districts -> MUST NOT be flagged overextendedHegemon!
    const fortBoss = await mk('F2 Fort Boss');
    await grantCash(fortBoss.id, 500_000);
    await pool.query('UPDATE characters SET respect=10000 WHERE id=$1', [fortBoss.id]);
    const gFort = await call('POST', '/v1/gangs', { token: fortBoss.token, body: { name: 'Fortified Three', tag: 'FT3' } });
    assert.equal(gFort.code, 200);
    const fortGangId = gFort.body.gangId;
    await pool.query(
      "UPDATE districts SET holder_gang=$1, garrison=150000, seized_at=now(), contest_until=NULL WHERE id IN ('docks', 'canal', 'brick')",
      [fortGangId],
    );
    for (const did of ['docks', 'canal', 'brick']) {
      await pool.query(
        `INSERT INTO territory_rackets (district_id, owner_gang, tier, last_income_at, upkeep_at)
         VALUES ($1, $2, 1, now(), now())
         ON CONFLICT (district_id) DO UPDATE SET owner_gang=$2, upkeep_at=now()`,
        [did, fortGangId],
      );
    }

    clearArenaCache(pool);
    const pulse = await cityPulseBoard(pool, { baseUrl: 'https://www.omerta.fun' });
    assert.equal(pulse.caper.topHuman?.name, humanC.name, 'R4-H1-013: topHuman preserved behind 25 agent runs');
    assert.equal(pulse.caper.topAgent?.stopsCleared, 3, 'R4-H1-013: stopsCleared counts actual clean stops from history_json');
    assert.equal(pulse.turfFlashpoint.overextendedHegemon, null, 'R4-H1-013: fortified 3-district gang not falsely flagged overextended');

    // R4-H8-006: playUrl includes tab=start AND preserves caperAuto=1&caper=...
    const parsedPlayUrl = new URL(pulse.caper.playUrl, 'https://www.omerta.fun');
    assert.equal(parsedPlayUrl.searchParams.get('tab'), 'start', 'R4-H8-006: playUrl includes tab=start');
    assert.equal(parsedPlayUrl.searchParams.get('caperAuto'), '1');
    assert.equal(parsedPlayUrl.searchParams.get('caper'), seed);

    // R4-H1-014: Blotter SQL partitioning preserves human caper alongside capped agent caper
    const blotter = await buildCityBlotterItems(pool, 8);
    const caperItems = blotter.filter((x) => x.kind === 'caper_clear' || x.kind === 'machine_caper');
    assert.ok(caperItems.some((x) => x.kind === 'caper_clear' && x.headline.includes(humanC.name)), 'R4-H1-014: human caper not starved by AI SQL LIMIT');
    assert.ok(caperItems.filter((x) => x.kind === 'machine_caper').length <= 1, 'AI caper cap respected');

    // clearArenaCache clears cityPaperBoard cache
    const prevCacheMs = process.env.STANDING_CACHE_MS;
    try {
      process.env.STANDING_CACHE_MS = '60000';
      const paper1 = await cityPaperBoard(pool);
      clearArenaCache(pool);
      await new Promise((r) => setTimeout(r, 15));
      const paper2 = await cityPaperBoard(pool);
      assert.notEqual(paper1.generatedAt, paper2.generatedAt, 'R4-H1-014: clearArenaCache invalidates paperMemoByPool');
    } finally {
      if (prevCacheMs === undefined) delete process.env.STANDING_CACHE_MS; else process.env.STANDING_CACHE_MS = prevCacheMs;
    }
    console.log('✓ R4-H1-013, R4-H1-014, R4-H8-006 Pulse, Blotter SQL partitioning, Paper cache & tab=start verified');
  }

  // ── 11. R4-H1-015: cachedCityRead fresh bypass + invalidateCityBoardCache ──
  {
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      const boss = await mk('F2 Comm Boss', { agent: true });
      await grantCash(boss.id, 1_000_000);
      await pool.query('UPDATE characters SET respect=400000 WHERE id=$1', [boss.id]);
      const g = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'Comm Cache Gang', tag: 'CCG' } });
      assert.equal(g.code, 200);
      await pool.query('UPDATE gangs SET treasury = treasury + 700000 WHERE id=$1', [g.body.gangId]);
      await pool.query(
        "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,NULL,'cash',700000,'territory:income',$2)",
        [crypto.randomUUID(), g.body.gangId],
      );

      const readCtx = () => G.readCharacter(pool, boss.accountId, (ch, _c, h) => ({ ch, acct: h.acct, owned: h.owned }));
      const ctx1 = await readCtx();
      const turn1 = await agentTurn(pool, ctx1.ch, ctx1.acct, ctx1.owned);
      assert.ok(turn1.actions.some((a) => a.id === 'commission:stipend:100000'), 'open seat stipend offered initially');

      // Fill all 5 commission seats with rival gangs directly in DB (skipping cache)
      const rivalGangIds = [];
      const curSeason = seasonIdxOf();
      for (let i = 0; i < 5; i++) {
        const gid = crypto.randomUUID();
        rivalGangIds.push(gid);
        await pool.query(
          `INSERT INTO gangs (id, name, tag, treasury, season, season_tribute, created_at)
           VALUES ($1, $2, $3, 5000000, $4, 1000000, now())`,
          [gid, `Seat Filler ${i}`, `SF${i}`, curSeason],
        );
      }

      // Without { fresh: true }, the 5s production cache still sees stale seats
      const ctx2 = await readCtx();
      const staleTurn = await agentTurn(pool, ctx2.ch, ctx2.acct, ctx2.owned);
      assert.ok(staleTurn.actions.some((a) => a.id === 'commission:stipend:100000'), 'sanity: 5s production cache still holds stale seats before fresh/invalidation');

      // Calling with { fresh: true } bypasses 5s stale cache and refreshes it
      const freshTurn = await agentTurn(pool, ctx2.ch, ctx2.acct, ctx2.owned, { fresh: true });
      assert.ok(!freshTurn.actions.some((a) => a.id === 'commission:stipend:100000'), 'R4-H1-015: { fresh: true } sees newly filled Commission seats');

      // Explicit invalidation also works
      invalidateCityBoardCache(pool);
      const afterInv = await agentTurn(pool, ctx2.ch, ctx2.acct, ctx2.owned);
      assert.ok(!afterInv.actions.some((a) => a.id === 'commission:stipend:100000'), 'invalidateCityBoardCache clears cached city reads');

      await pool.query('DELETE FROM gangs WHERE id = ANY($1::text[])', [rivalGangIds]);
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
    }
    console.log('✓ R4-H1-015 Production cachedCityRead { fresh: true } bypass & invalidation verified');
  }

  // ── 12. R4-H1-016: loadPrimeTime checks account_daily_claims & scores Honor Siege as $0 cash ──
  {
    const prevLive = process.env.PRIME_TIME_LIVE;
    const prevMech = process.env.PRIME_TIME_MECH;
    const prevMode = process.env.PRIME_TIME_MODE;
    try {
      process.env.PRIME_TIME_LIVE = 'on';
      process.env.PRIME_TIME_MECH = 'siege';
      process.env.PRIME_TIME_MODE = 'honor';

      const bot = await mk('F2 Siege Agent', { agent: true });
      await pool.query('UPDATE characters SET respect=5000 WHERE id=$1', [bot.id]);
      const t1 = await call('GET', '/v1/agent/turn', { token: bot.token });
      const siegeAct = t1.body.actions.find((a) => a.id === 'primetime:siege:join');
      assert.ok(siegeAct, 'Honor Siege action offered to living agent');
      assert.equal(siegeAct.reward.cash, 0, 'R4-H1-016: Honor Siege reward.cash is 0, not 2500');
      assert.equal(siegeAct.ev.cash, 0, 'R4-H1-016: Honor Siege ev.cash is 0, not 2500');

      const joined = await call('POST', '/v1/primetime/siege', { token: bot.token });
      assert.equal(joined.code, 200);

      // Kill and respawn agent same UTC day -> MUST NOT emit primetime:siege:join again
      await pool.query('UPDATE characters SET alive=false WHERE id=$1', [bot.id]);
      const respawn = await call('POST', '/v1/character', { token: bot.token, body: { name: 'F2 Siege Heir' } });
      assert.equal(respawn.code, 200, JSON.stringify(respawn.body));
      const heir = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [bot.accountId])).rows[0];
      await pool.query('UPDATE characters SET respect=5000 WHERE id=$1', [heir.id]);

      const t2 = await call('GET', '/v1/agent/turn', { token: bot.token });
      assert.equal(
        t2.body.actions.some((a) => a.id === 'primetime:siege:join'),
        false,
        'R4-H1-016: respawned heir does not receive unexecutable primetime:siege:join',
      );
    } finally {
      if (prevLive === undefined) delete process.env.PRIME_TIME_LIVE; else process.env.PRIME_TIME_LIVE = prevLive;
      if (prevMech === undefined) delete process.env.PRIME_TIME_MECH; else process.env.PRIME_TIME_MECH = prevMech;
      if (prevMode === undefined) delete process.env.PRIME_TIME_MODE; else process.env.PRIME_TIME_MODE = prevMode;
    }
    console.log('✓ R4-H1-016 loadPrimeTime checks account_daily_claims & scores Honor Siege at $0 cash');
  }

  // ── 13. R4-H1-017: payrollBoard territory.canPay=false for Capo & household.cold=true when walked ──
  {
    const boss = await mk('F2 Pay Boss');
    const capo = await mk('F2 Pay Capo');
    await grantCash(boss.id, 200_000);
    await pool.query('UPDATE characters SET respect=5000 WHERE id IN ($1, $2)', [boss.id, capo.id]);
    const g = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'Payroll Rank Gang', tag: 'PRG' } });
    assert.equal(g.code, 200);
    const gid = g.body.gangId;
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'capo')", [gid, capo.id]);
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
    await pool.query(
      `INSERT INTO territory_rackets (district_id, owner_gang, tier, last_income_at, upkeep_at)
       VALUES ('neon', $1, 1, $2, $2)
       ON CONFLICT (district_id) DO UPDATE SET owner_gang=$1, last_income_at=$2, upkeep_at=$2`,
      [gid, tenDaysAgo],
    );
    await pool.query('INSERT INTO estates (account_id, staff_paid_at) VALUES ($1, $2) ON CONFLICT (account_id) DO UPDATE SET staff_paid_at=$2', [capo.accountId, tenDaysAgo]);
    await pool.query("INSERT INTO estate_staff (account_id, staff_id) VALUES ($1, 'butler') ON CONFLICT DO NOTHING", [capo.accountId]);

    const capoPay = (await call('GET', '/v1/payroll', { token: capo.token })).body;
    const terrRow = capoPay.items.find((i) => i.id === 'territory');
    const hhRow = capoPay.items.find((i) => i.id === 'household');
    assert.ok(terrRow, 'territory item present');
    assert.equal(terrRow.canPay, false, 'R4-H1-017: Capo cannot pay territory upkeep');
    assert.ok(hhRow, 'household item present');
    assert.equal(hhRow.cold, true, 'R4-H1-017: walked-out household staff surfaces cold=true');
    assert.equal(hhRow.coldCount, 1, 'R4-H1-017: coldCount reflects walked staffCount');
    assert.equal(capoPay.anyCold, true, 'R4-H1-017: anyCold true when household walked');

    const bossPay = (await call('GET', '/v1/payroll', { token: boss.token })).body;
    assert.equal(bossPay.items.find((i) => i.id === 'territory')?.canPay, true, 'Boss still sees canPay=true');
    console.log('✓ R4-H1-017 Payroll Capo territory.canPay=false and walked household cold=true verified');
  }

  // ── 14. R4-H1-018: crewOperationPlayback uniform 404 (no cross-tenant existence oracle) ──
  {
    const a = await mk('F2 CrewA Boss');
    const b = await mk('F2 CrewB Boss');
    await pool.query('UPDATE characters SET respect=10000 WHERE id IN ($1, $2)', [a.id, b.id]);
    const cA = await call('POST', '/v1/crew', { token: a.token, body: { name: 'F2 Alpha Crew' } });
    const cB = await call('POST', '/v1/crew', { token: b.token, body: { name: 'F2 Beta Crew' } });
    assert.equal(cA.code, 200);
    assert.equal(cB.code, 200);
    const crewBId = cB.body.id || cB.body.crewId || cB.body.crew?.id;
    await pool.query(
      `INSERT INTO ux_crew_planning (id, crew_id, operation_id, kind, account_id, character_id, author_name, data_json, status)
       VALUES ($1, $2, 'secret-world-op-xyz', 'plan', $3, $4, $5, '{"title":"Secret"}', 'open')`,
      [crypto.randomUUID(), crewBId, b.accountId, b.id, b.name],
    );
    const probeMissing = await call('GET', '/v1/ux/community/operations/does-not-exist-999/playback', { token: a.token });
    const probeForeign = await call('GET', '/v1/ux/community/operations/secret-world-op-xyz/playback', { token: a.token });
    assert.equal(probeMissing.code, 404, 'nonexistent op returns 404');
    assert.equal(probeForeign.code, 404, 'foreign crew op returns 404');
    assert.equal(probeMissing.body.error, 'not_found');
    assert.equal(probeForeign.body.error, 'not_found');
    console.log('✓ R4-H1-018 crewOperationPlayback eliminates cross-tenant existence oracle');
  }

  // ── 15. R4-H1-019: Agent Alpha modern conservative ALLOWED_KINDS + 409 in_progress recovery ──
  {
    const basePolicy = { cashReserve: 1000, minArbitrageProfit: 25, allowPvP: false, allowBorrowing: false };
    for (const kind of [
      'hotloot_milestone', 'hotloot_equip', 'book_claim', 'hustle_advance',
      'corner_claim', 'turf_skirmish', 'speakeasy_collect', 'sov_collect', 'law_bribe',
    ]) {
      const rec = recommendationOf({
        turnId: 't-1',
        recommendedActionId: `act-${kind}`,
        policy: basePolicy,
        actions: [{ id: `act-${kind}`, kind, executable: true }],
      }, 'general');
      assert.equal(rec.errorCode, null, `R4-H1-019: conservative kind ${kind} accepted`);
      assert.equal(rec.action?.kind, kind);
    }
    // PvP still strictly refused
    for (const badKind of ['pvp_attack', 'duel_challenge', 'loan_take', 'wallet_withdraw']) {
      const rec = recommendationOf({
        turnId: 't-2',
        recommendedActionId: `act-${badKind}`,
        policy: basePolicy,
        actions: [{ id: `act-${badKind}`, kind: badKind, executable: true }],
      }, 'general');
      assert.equal(rec.errorCode, 'unsafe_action', `unsafe kind ${badKind} stays refused`);
    }

    // 409 in_progress stuck past grace window reconciles cleanly instead of permanently wedging session.pending
    const mockApi = Fastify({ logger: false });
    let actHits = 0;
    let turnHits = 0;
    mockApi.get('/v1/session', async () => ({
      authed: true, hasCharacter: true, agent: true,
      character: { id: 'c-1', name: 'Alpha Recover', generation: 1 },
    }));
    mockApi.get('/v1/agent/turn', async () => {
      turnHits++;
      return { turnId: 'fresh-turn-after-inprog', recommendedActionId: null, policy: basePolicy, actions: [] };
    });
    mockApi.post('/v1/agent/act', async (_req, reply) => {
      actHits++;
      return reply.code(409).send({ error: 'in_progress', message: 'Still running' });
    });
    await mockApi.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = `http://127.0.0.1:${mockApi.server.address().port}`;
    const dir = await securePrivateTempDir('omerta-r4-f2-alpha-');
    let fakeNow = 0;
    const runAlphaTest = createAgentAlphaTestRunner({
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms; },
    });
    try {
      const sessionFile = join(dir, 'session.json');
      const reportFile = join(dir, 'report.jsonl');
      // Case A: Fresh 409 in_progress (<15s) keeps session.pending and throws
      await writeFile(sessionFile, JSON.stringify({
        version: 1, base: baseUrl, phase: 'agent', token: 'tok-fresh', characterName: 'Alpha Recover',
        pending: { operationId: 'op-fresh', turnId: 't-0', actionId: 'a-0', startedAt: new Date().toISOString() },
      }), { mode: 0o600 });
      if (process.platform !== 'win32') await chmod(sessionFile, 0o600);
      await assert.rejects(
        runAlphaTest({ baseUrl, sessionFile, reportFile, maxActions: 1, intervalMs: 3100 }),
        /409/,
        'fresh 409 in_progress preserves pending journal for retry',
      );
      assert.ok(JSON.parse(await readFile(sessionFile, 'utf8')).pending !== null, 'fresh pending stays preserved');

      // Case B: Stuck 409 in_progress (>15s old) reconciles via GET /v1/agent/turn and clears pending
      await writeFile(sessionFile, JSON.stringify({
        version: 1, base: baseUrl, phase: 'agent', token: 'tok-stuck', characterName: 'Alpha Recover',
        pending: { operationId: 'op-stuck', turnId: 't-0', actionId: 'a-0', startedAt: new Date(Date.now() - 30_000).toISOString() },
      }), { mode: 0o600 });
      if (process.platform !== 'win32') await chmod(sessionFile, 0o600);
      const res = await runAlphaTest({ baseUrl, sessionFile, reportFile, maxActions: 1, intervalMs: 3100 });
      assert.equal(res.status, 'attempt_limit');
      assert.equal(JSON.parse(await readFile(sessionFile, 'utf8')).pending, null, 'R4-H1-019: stuck 409 in_progress clears wedged pending');
      assert.ok(turnHits >= 1, 'reconciliation read GET /v1/agent/turn');
      assert.ok(actHits >= 2);
      const reportLines = (await readFile(reportFile, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.ok(reportLines.some((r) => r.status === 'reconciled' && r.errorCode === 'in_progress'), 'reconciliation recorded in report');
    } finally {
      await mockApi.close();
      await rm(dir, { recursive: true, force: true });
    }
    console.log('✓ R4-H1-019 Agent Alpha modern ALLOWED_KINDS & 409 in_progress reconciliation verified');
  }

  // ── 16. R4-H9-005: business_stock_ally verifies prelocked owner before reading characters ──
  {
    const ally1 = await mk('F2 Stock Ally1');
    const ally2 = await mk('F2 Stock Ally2');
    await grantCash(ally1.id, 300_000);
    await grantCash(ally2.id, 300_000);
    await pool.query('UPDATE characters SET respect=10000 WHERE id IN ($1, $2)', [ally1.id, ally2.id]);
    const g = await call('POST', '/v1/gangs', { token: ally1.token, body: { name: 'Ally Stock Fam', tag: 'ASF' } });
    assert.equal(g.code, 200);
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'member')", [g.body.gangId, ally2.id]);
    const bBuy = await call('POST', '/v1/business/laundromat/buy', { token: ally2.token });
    assert.equal(bBuy.code, 200);
    const bizId = bBuy.body.id;
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 10) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=10", [ally1.id]);

    const stockAction = {
      id: `business:stock-ally:${bizId}`,
      kind: 'business_stock_ally',
      path: `/v1/business/${bizId}/stock-ally`,
      body: { goodId: 'gin' },
    };

    // Without lender and without lockCtx.prelocked -> MUST reject with contention (no AB-BA characters FOR UPDATE!)
    await assert.rejects(
      G.withCharacter(pool, ally1.accountId, (ch, client, h) =>
        performAgentAction(stockAction, ch, client, h, null, null, undefined, undefined, { lockCtx: null })),
      (err) => err?.code === 'contention',
      'R4-H9-005: unprelocked business_stock_ally throws contention instead of AB-BA locking characters FOR UPDATE',
    );

    // With buildAgentActionLockHooks prelocking -> succeeds cleanly!
    const hooks = buildAgentActionLockHooks(stockAction.id);
    assert.ok(hooks, 'stock-ally lock hooks returned');
    const okStock = await G.withCharacter(pool, ally1.accountId, (ch, client, h) =>
      performAgentAction(stockAction, ch, client, h, null, null, undefined, undefined, { lockCtx: hooks }), hooks);
    assert.equal(okStock.ok, true, 'R4-H9-005: prelocked business_stock_ally succeeds cleanly');
    console.log('✓ R4-H9-005 business_stock_ally prelocked lock-order guard verified');
  }

  // ── 17. Final §10.4 Zero-Drift Invariant Gate ──
  {
    const inv = await runLedgerInvariants(pool, { alert: false });
    const bad = inv.checks.filter((c) => !c.ok);
    assert.equal(inv.ok, true, `§10.4 drift detected: ${JSON.stringify(bad)}`);
    console.log(`✓ §10.4 zero-drift gate passed (${inv.checks.length} checks, 0 drift)`);
  }

  console.log('✅ audit-r4-f2: ALL F2 REGRESSION CHECKS PASSED');
} finally {
  await app.close();
}
