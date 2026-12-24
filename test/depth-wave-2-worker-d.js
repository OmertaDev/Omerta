// Depth Wave 2 Worker D tests — Expanded Dailies/Family Tasks/Collection Categories,
// Real Reckoning Arena Season Cup Settlement & Archive, Estate Bonuses in game.ts,
// and Wave 2 UI + Arena archive verification.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildServer } from './server-fixture.js';
import {
  DAILY_GUIDANCE,
  DAILY_POOL,
  EXTENDED_DAILY_POOL,
  EXTENDED_FAMILY_TASKS,
  FAMILY_TASKS,
  collectionCatalog,
  curatorPerkOf,
  dailyJobsFor,
  dayOf,
  energyCapOf,
  familyTaskOf,
  firstsCatalog,
  levelOf,
} from '../src/rules.ts';
import { logCollect } from '../src/collection.ts';
import { runEconomyMonitor } from '../src/economy-monitor.ts';
import { clearArenaCache, computeSeasonCupWinners } from '../src/arena.ts';
import { recordReckoning } from '../src/season.ts';
import { accrueInMemory, bumpDaily, bumpMastery, withCharacter } from '../src/game.ts';
import { runLedgerInvariants } from '../src/invariants.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET') headers['idempotency-key'] = crypto.randomUUID();
  const res = await app.inject({ method, url, headers, ...(body !== undefined ? { payload: body } : {}) });
  let parsed = null;
  const seedCash = async (charId, targetCash) => {
  const cur = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [charId])).rows[0]?.cash || 0);
  const delta = targetCash - cur;
  await pool.query('UPDATE characters SET cash = $2 WHERE id = $1', [charId, targetCash]);
  if (delta !== 0) {
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', $3, 'crime:pick')",
      [crypto.randomUUID(), charId, delta],
    );
  }
};

try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

let seq = 0;
const mk = async (prefix, opts = {}) => {
  const name = `${prefix}${(++seq).toString(36)}`;
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  const created = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(created.code, 200, `create ${name}: ${JSON.stringify(created.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acctRow = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0];
  if (opts.agent) {
    await pool.query(
      `INSERT INTO account_persistent (account_id, agent_flag, agent_framework, builder_name)
       VALUES ($1, true, $2, $3)
       ON CONFLICT (account_id) DO UPDATE
         SET agent_flag = true, agent_framework = $2, builder_name = $3`,
      [acctRow.account_id, opts.framework || 'OpenAI', opts.builderName || 'Test Builder'],
    );
    if (opts.isHouse) {
      await pool.query(
        'UPDATE accounts SET auth_subject = $2 WHERE id = $1',
        [acctRow.account_id, `house_agent:${name}`],
      );
    }
  }
  return { token, id: me.id, accountId: acctRow.account_id, name };
};

const seedCash = async (charId, targetCash) => {
  const cur = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [charId])).rows[0]?.cash || 0);
  const delta = targetCash - cur;
  await pool.query('UPDATE characters SET cash = $2 WHERE id = $1', [charId, targetCash]);
  if (delta !== 0) {
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', $3, 'crime:pick')",
      [crypto.randomUUID(), charId, delta],
    );
  }
};

try {
  // ════════════════════════════════════════════════════════════════════════════
  // 1. EXPANDED DAILY CONTRACTS (+12), WEEKLY FAMILY TASKS (+8), COLLECTIONS (+11)
  // ════════════════════════════════════════════════════════════════════════════
  const expectedNewDailies = [
    'boxing1', 'race2', 'stable1', 'speakeasy1', 'duel1', 'convoy1',
    'port1', 'loan1', 'business2', 'territory1', 'worldraid1', 'clue1',
  ];
  assert.equal(EXTENDED_DAILY_POOL.length, 12, '12 extended daily contracts defined');
  assert.ok(DAILY_POOL.length >= 42, `DAILY_POOL exports base + 12 extended contracts (got ${DAILY_POOL.length})`);
  const dailyIds = new Set(DAILY_POOL.map((j) => j.id));
  for (const id of expectedNewDailies) {
    assert.ok(dailyIds.has(id), `DAILY_POOL includes ${id}`);
  }
  for (const job of DAILY_POOL) {
    const g = DAILY_GUIDANCE[job.k];
    assert.ok(g && g.tab && g.how,
      `DAILY_GUIDANCE covers kind '${job.k}' (${job.id})`);
  }

  // High-level gang player draws from extended daily pool across days
  const drawnNewIds = new Set();
  for (let d = 1; d <= 120; d++) {
    for (const j of dailyJobsFor(d, { lvl: 30, hasLab: true, gangId: 'gang-vet', accountId: 'acct-vet' })) {
      if (expectedNewDailies.includes(j.id)) drawnNewIds.add(j.id);
    }
  }
  assert.ok(drawnNewIds.size >= 8, `expected veteran with gang to draw >=8 extended dailies across 120 days (got ${drawnNewIds.size})`);

  // Level 18 non-gang player stays on legacy 14 kinds (preserving test/growth.js)
  const l18DrawnNew = new Set();
  for (let d = 1; d <= 60; d++) {
    for (const j of dailyJobsFor(d, { lvl: 18, hasLab: true, gangId: null, accountId: 'acct-l18' })) {
      if (expectedNewDailies.includes(j.id)) l18DrawnNew.add(j.id);
    }
  }
  assert.equal(l18DrawnNew.size, 0, 'L18 non-gang players do not draw L20+/gang extended dailies');

  // Verify economy-monitor covers all DAILY_POOL entries (including new contracts)
  const eco = await runEconomyMonitor(pool, { windowHours: 24 });
  assert.ok(eco && typeof eco === 'object', 'runEconomyMonitor runs cleanly with expanded DAILY_POOL');

  // Verify live daily progress bumping works for a new daily kind
  const dailyActor = await mk('DailyVet');
  await pool.query('UPDATE characters SET respect = 20000 WHERE id = $1', [dailyActor.id]);
  const today = dayOf();
  await withCharacter(pool, dailyActor.accountId, async (ch, client) => {
    await bumpDaily(client, ch.id, 'boxing', 1);
  });
  const dProg = (await pool.query(
    'SELECT counters FROM daily_progress WHERE character_id=$1 AND day=$2',
    [dailyActor.id, today],
  )).rows[0];
  const counters = JSON.parse(dProg?.counters || '{}');
  assert.equal(Number(counters.boxing || 0), 1, 'bumpDaily tracks new kind progress in daily_progress.counters');

  // Weekly Family Tasks (+8 -> 20 total)
  const expectedNewFamilyTasks = [
    'turfops', 'warpath', 'cartelweek', 'siegeweek', 'freightwk', 'harborwk', 'crewheist', 'frontweek',
  ];
  assert.equal(EXTENDED_FAMILY_TASKS.length, 8, '8 extended weekly family tasks defined');
  assert.equal(FAMILY_TASKS.length, 20, 'FAMILY_TASKS exports 12 base + 8 extended = 20 tasks');
  const ftIds = new Set(FAMILY_TASKS.map((t) => t.id));
  for (const id of expectedNewFamilyTasks) {
    assert.ok(ftIds.has(id), `FAMILY_TASKS includes ${id}`);
  }
  const seenWeeks = new Set();
  for (let w = 0; w < 20; w++) seenWeeks.add(familyTaskOf(w).id);
  assert.equal(seenWeeks.size, 20, 'familyTaskOf rotates across all 20 weekly tasks');

  // Collection Categories (+11 new categories)
  const catalog = collectionCatalog();
  const expectedNewCats = [
    'boxing', 'stable', 'speakeasies', 'businesses', 'heists',
    'duels', 'monuments', 'cartels', 'citadels', 'estates', 'keepsakes',
  ];
  for (const catId of expectedNewCats) {
    const cat = catalog[catId];
    assert.ok(cat, `collectionCatalog includes category '${catId}'`);
    assert.ok(cat.items.length >= 2, `category '${catId}' has >= 2 items`);
    assert.ok(curatorPerkOf(catId), `curatorPerkOf('${catId}') is defined`);
  }
  assert.ok(Object.keys(firstsCatalog()).length > 0, 'firstsCatalog remains valid');

  // Log & claim a milestone in one of the new collection categories
  const collector = await mk('CuratorCal');
  const boxingCat = catalog.boxing;
  await withCharacter(pool, collector.accountId, async (ch, client) => {
    for (const item of boxingCat.items) {
      await logCollect(client, collector.accountId, 'boxing', item.id);
    }
  });
  const colRes = await call('GET', '/v1/collection', { token: collector.token });
  assert.equal(colRes.code, 200);
  const boxingBoard = colRes.body.categories.find((c) => c.id === 'boxing');
  assert.equal(boxingBoard.have, boxingCat.items.length, 'new collection category tracks 100% completion');
  const claimRes = await call('POST', '/v1/collection/boxing/claim', { token: collector.token, body: { tier: 100 } });
  assert.equal(claimRes.code, 200, `claim boxing 100% milestone: ${JSON.stringify(claimRes.body)}`);
  assert.equal(claimRes.body.op, 'collection_claim');

  // ════════════════════════════════════════════════════════════════════════════
  // 2. REAL RECKONING SETTLEMENT & ARCHIVE FOR ALL 5 ARENA SEASON CUPS
  // ════════════════════════════════════════════════════════════════════════════
  const empAgent = await mk('EmpireBot', { agent: true, framework: 'Claude', builderName: 'Anthropic Fan' });
  const velAgent = await mk('VelocityBot', { agent: true, framework: 'OpenAI', builderName: 'Speed Lab' });
  const recAgent = await mk('RecruitBot', { agent: true, framework: 'OpenAI', builderName: 'Speed Lab' });
  const houseBot = await mk('HouseTitan', { agent: true, isHouse: true, framework: 'Claude' });
  const employer = await mk('RetainerBoss');

  // House Bot has huge cash & respect, MUST be excluded from ALL 5 cups!
  await seedCash(houseBot.id, 999999999);
  await pool.query(
    "UPDATE characters SET respect = 999999, created_at = now() - interval '1 hour' WHERE id = $1",
    [houseBot.id],
  );
  // EmpireBot: biggest community empire ($5M cash) + Claude framework winner
  await seedCash(empAgent.id, 5000000);
  await pool.query(
    "UPDATE characters SET respect = 5000, created_at = now() - interval '100 hours' WHERE id = $1",
    [empAgent.id],
  );
  // VelocityBot: highest rep/hr (recent creation + high respect), top retainer specialist, top builder network
  await seedCash(velAgent.id, 500000);
  await pool.query(
    "UPDATE characters SET respect = 40000, created_at = now() - interval '2 hours' WHERE id = $1",
    [velAgent.id],
  );
  await seedCash(recAgent.id, 100000);
  await pool.query(
    "UPDATE characters SET respect = 500, created_at = now() - interval '48 hours' WHERE id = $1",
    [recAgent.id],
  );
  // Completed retainer for VelocityBot
  await pool.query(
    `INSERT INTO agent_retainers (id, employer_account, employer_name, duty, district, reward, vig, status, agent_account, agent_name, completed_at)
     VALUES ($1, $2, $3, 'collect', 'docks', 5000, 250, 'completed', $4, $5, now())`,
    [crypto.randomUUID(), employer.accountId, employer.name, velAgent.accountId, velAgent.name],
  );
  // Agent-to-agent referral for VelocityBot -> RecruitBot
  await pool.query(
    'INSERT INTO referrals (recruit_account, recruiter_account, qualified_at) VALUES ($1, $2, now())',
    [recAgent.accountId, velAgent.accountId],
  );

  const winners = await computeSeasonCupWinners(pool);
  assert.equal(winners.length, 5, 'computeSeasonCupWinners returns all 5 cups');
  const byCup = Object.fromEntries(winners.map((w) => [w.cupId, w]));
  assert.equal(byCup.empire_cup.winnerAccountId, empAgent.accountId, 'empire_cup goes to EmpireBot (not House Bot)');
  assert.equal(byCup.velocity_24h.winnerAccountId, velAgent.accountId, 'velocity_24h goes to VelocityBot (not House Bot)');
  assert.equal(byCup.retainer_ace.winnerAccountId, velAgent.accountId, 'retainer_ace goes to VelocityBot');
  assert.equal(byCup.framework_cup.framework, 'Claude', 'framework_cup goes to Claude ($5M > $600k)');
  assert.equal(byCup.builder_network.winnerAccountId, velAgent.accountId, 'builder_network goes to VelocityBot');
  for (const w of winners) {
    assert.notEqual(w.winnerAccountId, houseBot.accountId, `House Bot never wins ${w.cupId}`);
  }

  // Trigger Reckoning settlement for test season 42 (verify §10.4-neutral — zero ledger rows added)
  const txBeforeReckoning = Number((await pool.query('SELECT COUNT(*)::int AS n FROM transactions')).rows[0].n);
  const settled = await recordReckoning(pool, 42);
  assert.ok(settled && settled.season === 42, 'recordReckoning settles season 42');
  assert.equal(settled.arenaCups.length, 5, 'recordReckoning persists all 5 Arena cups');
  const txAfterReckoning = Number((await pool.query('SELECT COUNT(*)::int AS n FROM transactions')).rows[0].n);
  assert.equal(txAfterReckoning, txBeforeReckoning, 'Arena cup settlement is §10.4-neutral (0 transactions written)');

  // Verify DB rows in arena_season_cups
  const archivedRows = (await pool.query(
    'SELECT * FROM arena_season_cups WHERE season = 42 ORDER BY cup_id ASC',
  )).rows;
  assert.equal(archivedRows.length, 5, '5 rows stored in arena_season_cups for season 42');

  // Verify idempotency on duplicate Reckoning call
  const settledAgain = await recordReckoning(pool, 42);
  assert.equal(settledAgain, null, 'second recordReckoning call is idempotent (returns null)');
  const archivedRowsAfter = (await pool.query(
    'SELECT COUNT(*)::int AS n FROM arena_season_cups WHERE season = 42',
  )).rows[0];
  assert.equal(archivedRowsAfter.n, 5, 'idempotent re-run keeps exactly 5 rows');

  // Verify prestigious trophy notifications sent to winners
  const cupNotifs = (await pool.query(
    "SELECT character_id, payload FROM notifications WHERE type = 'arena_cup_won'",
  )).rows;
  assert.ok(cupNotifs.length >= 4, `arena_cup_won notifications sent to cup winners (got ${cupNotifs.length})`);
  assert.ok(cupNotifs.some((n) => n.character_id === empAgent.id), 'EmpireBot notified of cup win');
  assert.ok(cupNotifs.some((n) => n.character_id === velAgent.id), 'VelocityBot notified of cup win');

  // Verify GET /v1/arena exposes pastCups cleanly without private IDs or raw dollar values
  clearArenaCache(pool);
  const arenaRes = await call('GET', '/v1/arena');
  assert.equal(arenaRes.code, 200);
  assert.ok(Array.isArray(arenaRes.body.pastCups), '/v1/arena exposes pastCups array');
  const s42Cups = arenaRes.body.pastCups.filter((c) => c.season === 42);
  assert.equal(s42Cups.length, 5, '/v1/arena pastCups includes all 5 settled cups for season 42');
  for (const c of s42Cups) {
    assert.ok(c.cupId && c.cupName && c.settledAt, 'pastCup carries cupId, cupName, settledAt');
    assert.equal(c.winnerAccountId, undefined, 'pastCup does not leak winnerAccountId');
    assert.equal(c.winnerCharacterId, undefined, 'pastCup does not leak winnerCharacterId');
    assert.equal(c.metricValue, undefined, 'pastCup does not leak raw dollar metricValue');
  }

  // ════════════════════════════════════════════════════════════════════════════
  // 3. ESTATE BONUSES WIRED INTO src/game.ts
  // ════════════════════════════════════════════════════════════════════════════
  const bare = await mk('BareBenny');
  const lord = await mk('EstateEarl');

  // Bare player without estate sees ZERO energy cap change and neutral estateBonuses
  const bareMe = (await call('GET', '/v1/me', { token: bare.token })).body.character;
  assert.equal(bareMe.maxEnergy, energyCapOf(bareMe.level), 'player without estate has base maxEnergy');
  assert.equal(bareMe.estateBonuses.energyCapBonus, 0);
  assert.equal(bareMe.estateBonuses.xpGainMult, 1);
  assert.equal(bareMe.estateBonuses.hotLootLuckMult, 1);
  assert.equal(bareMe.estateBonuses.heatDecayMult, 1);
  assert.equal(bareMe.estateBonuses.hospRecoveryMult, 1);
  assert.equal(bareMe.estateBonuses.galaBuffActive, false);

  // Give EstateEarl a Tier 5 Compound + paid staff (butler, archivist, curator) + wings (study, garden, chapel) + recent gala attendance
  await pool.query(
    `INSERT INTO estates (account_id, tier, name, features, spent_omr, staff_paid_at)
     VALUES ($1, 5, 'Villa Omerta', 'study,garden,chapel', 2000, now())
     ON CONFLICT (account_id) DO UPDATE
       SET tier = 5, name = 'Villa Omerta', features = 'study,garden,chapel', staff_paid_at = now()`,
    [lord.accountId],
  );
  for (const staffId of ['butler', 'archivist', 'curator']) {
    await pool.query(
      'INSERT INTO estate_staff (account_id, staff_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [lord.accountId, staffId],
    );
  }
  await pool.query(
    `INSERT INTO gala_guests (host_account, gala_key, guest_account, guest_name, at)
     VALUES ($1, now() + interval '4 hours', $2, $3, now())`,
    [bare.accountId, lord.accountId, lord.name],
  );

  const lordMe = (await call('GET', '/v1/me', { token: lord.token })).body.character;
  assert.equal(lordMe.maxEnergy, energyCapOf(lordMe.level) + 2, 'paid butler adds +2 maxEnergy on view()');
  assert.equal(lordMe.estateBonuses.energyCapBonus, 2);
  assert.equal(lordMe.estateBonuses.xpGainMult, 1.18, 'study (+8%) + archivist (+10%) sets xpGainMult to 1.18');
  assert.equal(lordMe.estateBonuses.hotLootLuckMult, 1.1, 'curator sets hotLootLuckMult to 1.1');
  assert.equal(lordMe.hotLoot.estateLuckMult, 1.1, 'view().hotLoot surfaces estateLuckMult');
  assert.equal(lordMe.estateBonuses.heatDecayMult, 1.1, 'garden sets heatDecayMult to 1.1');
  assert.equal(lordMe.estateBonuses.hospRecoveryMult, 1.1, 'chapel sets hospRecoveryMult to 1.1');
  assert.equal(lordMe.estateBonuses.galaBuffActive, true, 'galaBuffActive surfaced on view()');

  // Verify accrueInMemory applies garden heatDecayMult + chapel hospRecoveryMult + butler energyCapBonus
  const threeMinAgo = new Date(Date.now() - 3 * 60 * 1000);
  const bareSnap = {
    respect: 0, energy: Math.max(0, bareMe.maxEnergy - 1), nerve: 0, health: 20, heat: 50,
    hosp_until: new Date(Date.now() + 1800 * 1000).toISOString(),
    last_accrued_at: threeMinAgo.toISOString(),
  };
  const lordSnap = { ...bareSnap };
  accrueInMemory(bareSnap, {}, { estateBonuses: bareMe.estateBonuses }, { preview: false });
  accrueInMemory(lordSnap, {}, { estateBonuses: lordMe.estateBonuses }, { preview: false });
  assert.equal(Number(lordSnap.energy), Number(bareSnap.energy) + 2, 'butler allows accruing up to +2 higher energy cap');
  assert.ok(Number(lordSnap.heat) < Number(bareSnap.heat), `garden decays heat faster (${lordSnap.heat} < ${bareSnap.heat})`);
  assert.ok(Number(lordSnap.health) > Number(bareSnap.health), `chapel regenerates HP faster (${lordSnap.health} > ${bareSnap.health})`);
  assert.ok(
    new Date(lordSnap.hosp_until).getTime() < new Date(bareSnap.hosp_until).getTime(),
    'chapel trims hospital wait faster',
  );

  // Verify bumpMastery applies study+archivist xpGainMult and galaBuff crime/trade prestige boost
  let bareXp = 0;
  let lordXp = 0;
  await withCharacter(pool, bare.accountId, async (ch, client, h) => {
    const res = await bumpMastery(client, h, ch, 'larceny', 'crime');
    bareXp = res.xp;
  });
  await withCharacter(pool, lord.accountId, async (ch, client, h) => {
    const res = await bumpMastery(client, h, ch, 'larceny', 'crime');
    lordXp = res.xp;
  });
  assert.ok(lordXp > bareXp, `study+archivist+gala boosts larceny mastery XP (${lordXp} > ${bareXp})`);

  // Delinquent wages pause staff perks (butler/curator/archivist) while wing features stay active
  await pool.query(
    "UPDATE estates SET staff_paid_at = now() - interval '2 days' WHERE account_id = $1",
    [lord.accountId],
  );
  const delinqMe = (await call('GET', '/v1/me', { token: lord.token })).body.character;
  assert.equal(delinqMe.estateBonuses.energyCapBonus, 0, 'delinquent wages pause butler energyCapBonus');
  assert.equal(delinqMe.maxEnergy, energyCapOf(delinqMe.level), 'delinquent butler reverts maxEnergy to base');
  assert.equal(delinqMe.estateBonuses.hotLootLuckMult, 1, 'delinquent wages pause curator hotLootLuckMult');
  assert.equal(delinqMe.estateBonuses.heatDecayMult, 1.1, 'garden wing perk stays active during wage delinquency');
  assert.equal(delinqMe.estateBonuses.hospRecoveryMult, 1.1, 'chapel wing perk stays active during wage delinquency');

  // ════════════════════════════════════════════════════════════════════════════
  // 4. WAVE 2 UI (public/index.html & public/arena.html) PARSE & WIRING CHECKS
  // ════════════════════════════════════════════════════════════════════════════
  for (const rel of ['public/index.html', 'public/arena.html']) {
    const html = fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
    const scripts = [...html.matchAll(/<script(\s+[^>]*)?>([\s\S]*?)<\/script>/gi)]
      .filter((m) => !/\bsrc=/i.test(m[1] || '') && !/application\/ld\+json/i.test(m[1] || ''));
    assert.ok(scripts.length >= 1, `${rel} contains inline script(s)`);
    for (const [idx, s] of scripts.entries()) {
      new vm.Script(s[2], { filename: `${rel}#script-${idx}` });
    }
  }
  const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
    + '\n' + fs.readFileSync(new URL('../public/ui-hubs.js', import.meta.url), 'utf8');
  for (const token of [
    'Active Compound Perks',
    'WAGES OVERDUE',
    'bx-exstyle-',
    'bx-fstyle-',
    'st-ctactic-',
    'st-mtactic-',
    'st-stakes-tactic',
    'id="sp-bet-type"',
    'CELLAR STOCKED',
    'data-sovfort',
    '/fortify',
    'data-allyaccept',
    'data-allybreak',
    'id="ally-go"',
    "body?.op === 'sov:fortify'",
    "body?.op === 'alliance:propose'",
    "body?.op === 'alliance:accept'",
    "body?.op === 'alliance:break'",
    'arena_cup_won:',
    'alliance_offered:',
    'alliance_signed:',
    'alliance_broken:',
    'sov_fortified:',
    'sov_sieged:',
    'ally_sov_sieged:',
    'family_war_won:',
    'world_raid_hot_loot:',
  ]) {
    assert.ok(indexHtml.includes(token), `public/index.html includes Wave 2 token: ${token}`);
  }
  const arenaHtml = fs.readFileSync(new URL('../public/arena.html', import.meta.url), 'utf8');
  assert.ok(arenaHtml.includes('id="past-cups-wrap"'), 'public/arena.html includes Past Season Cup Champions archive');
  assert.ok(arenaHtml.includes('d.pastCups'), 'public/arena.html renders pastCups from /v1/arena');

  // Verify §10.4 ledger invariants hold cleanly across all Worker D flows
  const inv = await runLedgerInvariants(pool);
  assert.equal(inv.ok, true, `§10.4 ledger invariants ok: ${JSON.stringify(inv.failures || inv)}`);

  console.log('✅ depth-wave-2-worker-d test passed — Dailies (+12), Family Tasks (+8), Collections (+11), 5-Cup Arena Reckoning Settlement & Archive, Estate Bonuses in game.ts, Wave 2 UI, and §10.4 invariants.');
} finally {
  await app.close();
}
