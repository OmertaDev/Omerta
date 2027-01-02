// Regression suite for Audit Fix Group G2 (G2_CREW_HEISTS_SYNDICATE_WORLD) — all 28 verified findings
// (D2-001..D2-011, D2-013..D2-026, D3-019, D5-003, D5-005) + 2 Wave 1 handoff hooks (D1-001, D1-016)
// + §10.4 zero-drift ledger invariants.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.SEASON_MOD = 'dead_quiet';
process.env.SEASON_PHASE = 'regular';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { bribeCostOf, CONSTANTS, PACING, TERRITORY_RACKETS, TERRITORY_TYPES, WORLD_NPCS } from '../src/rules.ts';
import { emitAgentWakeup, sweepCapoDirectives } from '../src/syndicate.ts';
import { sweepStaleHeists } from '../src/heists.ts';
import { recordPlayerIntel } from '../src/playerintel.ts';
import * as G from '../src/game.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.inject({ method, url, headers, payload: body });
  let parsed;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

const mk = async (name, { respect = PACING.LEVEL_DIVISOR * 15 * 15, cash = 0, omr = 0, loc = 'docks', agent = false, stats = null } = {}) => {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const g = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
    assert.equal(g.code, 200, JSON.stringify(g.body));
    token = g.body.token;
    await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  } else {
    const g = await call('POST', '/v1/auth/guest');
    assert.equal(g.code, 200, JSON.stringify(g.body));
    token = g.body.token;
  }
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `createChar(${name}): ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  if (respect > 0 || loc !== me.loc || stats) {
    await pool.query(
      `UPDATE characters
          SET respect = COALESCE($2, respect),
              loc = $3,
              muscle = COALESCE($4, muscle),
              cunning = COALESCE($5, cunning),
              speed = COALESCE($6, speed)
        WHERE id = $1`,
      [me.id, respect, loc, stats?.muscle ?? null, stats?.cunning ?? null, stats?.speed ?? null],
    );
  }
  if (cash > 0) {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [me.id, cash]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
      [crypto.randomUUID(), me.id, cash],
    );
  }
  if (omr > 0) {
    await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, omr]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'omr',$3,'prize:omr')",
      [crypto.randomUUID(), me.id, omr],
    );
  }
  return { token, id: me.id, accountId, name };
};

const foundGang = async (player, name, tag, tributeAmt = 0) => {
  const res = await call('POST', '/v1/gangs', { token: player.token, body: { name, tag } });
  assert.equal(res.code, 200, `foundGang(${name}): ${JSON.stringify(res.body)}`);
  const gangId = res.body.gangId;
  if (tributeAmt > 0) {
    const tr = await call('POST', '/v1/gangs/tribute', { token: player.token, body: { amount: tributeAmt } });
    assert.equal(tr.code, 200, `tribute(${name}): ${JSON.stringify(tr.body)}`);
  }
  return gangId;
};

try {
  // ── WAVE 1 HANDOFF #1 (D1-001): assertNoPendingTruceOffer in megaproject.ts & world.ts ──
  {
    const b1 = await mk('G2Truce Boss1', { cash: 3_000_000 });
    const b2 = await mk('G2Truce Boss2', { cash: 3_000_000 });
    const g1 = await foundGang(b1, 'G2 Truce One', 'G21', 1_500_000);
    const g2 = await foundGang(b2, 'G2 Truce Two', 'G22', 500_000);

    // Ensure world_npcs rows exist via world board read
    assert.equal((await call('GET', '/v1/world', { token: b1.token })).code, 200);
    const npc0 = WORLD_NPCS[0].id;
    const npc1 = WORLD_NPCS[1].id;
    await pool.query(
      'UPDATE world_npcs SET held_by_gang=$1, held_since=now(), garrison=25000, tribute_at=now() WHERE npc_id=$2',
      [g1, npc0],
    );
    await pool.query(
      'UPDATE world_npcs SET held_by_gang=$1, held_since=now(), garrison=25000, tribute_at=now() WHERE npc_id=$2',
      [g2, npc1],
    );

    assert.equal((await call('POST', `/v1/gangs/war/${g2}`, { token: b1.token, body: {} })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/war/truce', {
      token: b1.token,
      body: { action: 'propose', reparationsBps: 2000 },
    })).code, 200);

    const megaT = await call('POST', '/v1/megaproject/treasury', { token: b1.token, body: { amount: 25_000 } });
    assert.equal(megaT.code, 400);
    assert.equal(megaT.body.error, 'truce_pending', 'D1-001 handoff: giveTreasury blocks during pending truce');

    const rein = await call('POST', `/v1/world/${npc0}/reinforce`, { token: b1.token, body: { amount: 25_000 } });
    assert.equal(rein.code, 400);
    assert.equal(rein.body.error, 'truce_pending', 'D1-001 handoff: reinforceOutpost blocks during pending truce');

    const inv = await call('POST', `/v1/world/${npc1}/invade`, { token: b1.token });
    assert.equal(inv.code, 400);
    assert.equal(inv.body.error, 'truce_pending', 'D1-001 handoff: invadeOutpost blocks during pending truce');

    // Clean up truce & dissolve temporary gangs
    assert.equal((await call('POST', '/v1/gangs/war/truce', { token: b2.token, body: { action: 'accept' } })).code, 200);
    await call('POST', '/v1/gangs/leave', { token: b1.token });
    await call('POST', '/v1/gangs/leave', { token: b2.token });
    console.log('✓ Wave 1 handoff #1 (D1-001: giveTreasury, invadeOutpost, reinforceOutpost)');
  }

  // ── WAVE 1 HANDOFF #2 (D1-016): createNpcRaidLockHooks in src/routes/world-ops.ts ──
  {
    const worldOpsSrc = fs.readFileSync('src/routes/world-ops.ts', 'utf8');
    assert.match(worldOpsSrc, /NpcWar\.createNpcRaidLockHooks\(sub,\s*gangId\)/, 'D1-016: world-ops wires createNpcRaidLockHooks');
    assert.match(worldOpsSrc, /hooks\.prelockedAccounts/, 'D1-016: world-ops threads hooks.prelockedAccounts into raidFamily');

    const raider = await mk('G2Npc Raider', { cash: 200_000, stats: { muscle: 60, cunning: 40, speed: 40 } });
    await pool.query('UPDATE characters SET ammo = ammo + 50 WHERE id=$1', [raider.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'ammo',50,'ammo:buy')",
      [crypto.randomUUID(), raider.id],
    );
    const npcHost = await mk('G2Npc Host', { cash: 100_000 });
    const npcGang = await foundGang(npcHost, 'G2Npc Syndicate', 'G2N', 50_000);
    await pool.query('UPDATE gangs SET npc_flag=true WHERE id=$1', [npcGang]);
    const board = await call('GET', '/v1/npcfamily', { token: raider.token });
    assert.equal(board.code, 200);
    const raid = await call('POST', `/v1/npcfamily/${npcGang}/raid`, { token: raider.token });
    assert.equal(raid.code, 200, `D1-016 live npcfamily raid: ${JSON.stringify(raid.body)}`);
    await call('POST', '/v1/gangs/leave', { token: npcHost.token });
    console.log('✓ Wave 1 handoff #2 (D1-016: createNpcRaidLockHooks in routes/world-ops.ts)');
  }

  // ── D2-001 & D2-025: Safe Territory 5%/$250k cap + sweepCapoDirectives lock hooks ──
  {
    const syndSrc = fs.readFileSync('src/syndicate.ts', 'utf8');
    assert.match(syndSrc, /createSyndicateRoundsLockHooks/, 'D2-025: createSyndicateRoundsLockHooks exported/used');
    const sweepIdx = syndSrc.indexOf('export async function sweepCapoDirectives');
    assert.ok(sweepIdx > 0);
    assert.match(syndSrc.slice(sweepIdx, sweepIdx + 2200), /createSyndicateRoundsLockHooks\(\)/, 'D2-025: sweepCapoDirectives acquires lock hooks');

    const boss = await mk('G2Terr Boss', { cash: 3_000_000 });
    const bondHolder = await mk('G2Bond Holder', { cash: 500_000 });
    const gId = await foundGang(boss, 'G2 Terr Family', 'G2T', 200_000);

    // Seed 2 max-tier territory rackets accrued for 25h so total >> $10M
    const maxTier = TERRITORY_RACKETS[TERRITORY_RACKETS.length - 1].tier;
    const rackKind = TERRITORY_TYPES[0].id;
    for (const d of ['docks', 'brick']) {
      await pool.query(
        `INSERT INTO territory_rackets (district_id, owner_gang, kind, tier, last_income_at, upkeep_at, scrutiny, scrutiny_at)
         VALUES ($1, $2, $3, $4, now() - interval '25 hours', now(), 0, now())
         ON CONFLICT (district_id) DO UPDATE
           SET owner_gang=$2, kind=$3, tier=$4, last_income_at=now() - interval '25 hours', upkeep_at=now(), scrutiny=0, scrutiny_at=now()`,
        [d, gId, rackKind, maxTier],
      );
    }

    const r1 = await call('POST', '/v1/syndicate/rounds', { token: boss.token, body: { safeOnly: true } });
    assert.equal(r1.code, 200, JSON.stringify(r1.body));
    assert.ok(r1.body.territoryCollected >= 1_000_000, `expected large territory take, got ${r1.body.territoryCollected}`);
    const expectedCap1 = Math.min(Math.floor(r1.body.territoryCollected * 0.05), 250_000 * 2);
    assert.equal(r1.body.territoryKickback, expectedCap1, 'D2-001: safeOnly rounds kickback capped at 5% / $250k per racket');
    assert.ok(r1.body.territoryKickback <= 500_000, 'D2-001: 2 rackets never exceed $500k');

    // D2-025 live test: issue an active gang war bond held by bondHolder, then run sweepCapoDirectives
    const bondRes = await call('POST', '/v1/gangs/bonds/issue', {
      token: boss.token,
      body: { face: 100_000, bps: 1000, days: 7 },
    });
    if (bondRes.code === 200 && bondRes.body.id) {
      await call('POST', `/v1/gangs/bonds/${bondRes.body.id}/buy`, { token: bondHolder.token });
    }
    // Give boss a business front accrued for 5h so sweepCapoDirectives clears minRoundsTake
    const bizBoss = await call('POST', '/v1/business/laundromat/buy', { token: boss.token });
    assert.equal(bizBoss.code, 200, JSON.stringify(bizBoss.body));
    await pool.query(
      "UPDATE businesses SET last_collect_at = now() - interval '5 hours', upkeep_at = now(), scrutiny = 0, scrutiny_at = now() WHERE id=$1",
      [bizBoss.body.id],
    );
    const dir = await call('POST', '/v1/syndicate/directives', {
      token: boss.token,
      body: { autoSafeRounds: true, minRoundsTake: 1000 },
    });
    assert.equal(dir.code, 200, JSON.stringify(dir.body));
    await pool.query(
      "UPDATE territory_rackets SET last_income_at = now() - interval '25 hours', upkeep_at = now(), scrutiny = 0, scrutiny_at = now() WHERE owner_gang=$1",
      [gId],
    );
    const txBefore = Number((await pool.query(
      "SELECT COUNT(*) n FROM transactions WHERE character_id=$1 AND reason='territory:kickback'",
      [boss.id],
    )).rows[0].n);
    await sweepCapoDirectives(pool);
    const kRows = (await pool.query(
      "SELECT amount FROM transactions WHERE character_id=$1 AND reason='territory:kickback' ORDER BY at DESC",
      [boss.id],
    )).rows;
    assert.ok(kRows.length > txBefore, 'D2-001/D2-025: sweepCapoDirectives collected territory');
    assert.ok(Number(kRows[0].amount) <= 500_000, `D2-001: sweepCapoDirectives kickback capped <= $500k (got ${kRows[0].amount})`);

    await call('POST', '/v1/syndicate/directives', { token: boss.token, body: { autoSafeRounds: false } });
    await pool.query('DELETE FROM territory_rackets WHERE owner_gang=$1', [gId]);
    await call('POST', '/v1/gangs/leave', { token: boss.token });
    console.log('✓ D2-001 & D2-025 verified');
  }

  // ── D2-002, D2-003, D2-013, D2-018, D2-023 (Megaproject) ──
  {
    const builder = await mk('G2Mega Builder', { cash: 5_000_000, omr: 100 });
    const ally = await mk('G2Mega Ally', { cash: 1_000_000 });
    const gA = await foundGang(builder, 'G2 Mega Fam A', 'GMA', 500_000);
    const gB = await foundGang(ally, 'G2 Mega Fam B', 'GMB', 100_000);

    // D2-013: safeHoused blocks all 5 megaproject contribution endpoints
    await pool.query("UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id=$1", [builder.id]);
    for (const [ep, payload] of [
      ['/v1/megaproject/cash', { amount: 100 }],
      ['/v1/megaproject/treasury', { amount: 1000 }],
      ['/v1/megaproject/goods', { goodId: 'gin', qty: 1 }],
      ['/v1/megaproject/materials', { templateId: 'scrap_metal', qty: 1 }],
      ['/v1/megaproject/omr', { amount: 5 }],
    ]) {
      const r = await call('POST', ep, { token: builder.token, body: payload });
      assert.equal(r.code, 400, `D2-013 ${ep} blocked while safehoused`);
      assert.equal(r.body.error, 'safe', `D2-013 ${ep} returns error=safe`);
    }
    await pool.query('UPDATE characters SET safe_until = NULL WHERE id=$1', [builder.id]);

    // D2-023: floats rejected on megaproject cash & treasury
    assert.equal((await call('POST', '/v1/megaproject/cash', { token: builder.token, body: { amount: 100.9 } })).body.error, 'amount', 'D2-023: cash rejects float');
    assert.equal((await call('POST', '/v1/megaproject/treasury', { token: builder.token, body: { amount: 1000.5 } })).body.error, 'amount', 'D2-023: treasury rejects float');

    // D2-003: $100 micro-bricks earn 0 Syndicate mastery XP; $25,000 awards XP up to daily cap
    for (let i = 0; i < 3; i++) {
      const r = await call('POST', '/v1/megaproject/cash', { token: builder.token, body: { amount: 100 } });
      assert.equal(r.code, 200, JSON.stringify(r.body));
    }
    const xpMicro = Number((await pool.query(
      "SELECT COALESCE(xp,0) xp FROM masteries WHERE character_id=$1 AND track_id='syndicate'",
      [builder.id],
    )).rows[0]?.xp || 0);
    assert.equal(xpMicro, 0, 'D2-003: $100 micro-bricks award 0 Syndicate mastery XP');

    // 11 contributions of $25,000 -> daily cap of 10 grants
    for (let i = 0; i < 11; i++) {
      const r = await call('POST', '/v1/megaproject/cash', { token: builder.token, body: { amount: 25_000 } });
      assert.equal(r.code, 200, JSON.stringify(r.body));
    }
    const xpAfter10 = Number((await pool.query(
      "SELECT COALESCE(xp,0) xp FROM masteries WHERE character_id=$1 AND track_id='syndicate'",
      [builder.id],
    )).rows[0]?.xp || 0);
    assert.ok(xpAfter10 > 0, 'D2-003: $25k contribution grants Syndicate mastery XP');
    const r12 = await call('POST', '/v1/megaproject/cash', { token: builder.token, body: { amount: 25_000 } });
    assert.equal(r12.code, 200);
    const xpAfter12 = Number((await pool.query(
      "SELECT COALESCE(xp,0) xp FROM masteries WHERE character_id=$1 AND track_id='syndicate'",
      [builder.id],
    )).rows[0]?.xp || 0);
    assert.equal(xpAfter12, xpAfter10, 'D2-003: daily cap stops additional mastery XP after 10 grants');

    // D2-002: Crossing 25% phase milestone via POST /v1/megaproject/omr persists +10 prestige in DB!
    const pRow = (await pool.query("SELECT id, target FROM megaprojects WHERE status='building' LIMIT 1")).rows[0];
    assert.ok(pRow, 'active building megaproject exists');
    const pId = pRow.id;
    const target = Number(pRow.target);
    const justBelow25 = Math.floor(target * 0.25) - 200;
    await pool.query('UPDATE megaprojects SET progress=$2 WHERE id=$1', [pId, justBelow25]);
    const prestigeBefore = Number((await pool.query(
      'SELECT COALESCE(prestige,0) p FROM account_persistent WHERE account_id=$1',
      [builder.accountId],
    )).rows[0].p);
    const omrBrick = await call('POST', '/v1/megaproject/omr', { token: builder.token, body: { amount: 10 } });
    assert.equal(omrBrick.code, 200, JSON.stringify(omrBrick.body));
    assert.equal(omrBrick.body.phasePrestigeAwarded, 10, 'D2-002: API reports +10 phase milestone prestige');
    const prestigeAfter = Number((await pool.query(
      'SELECT COALESCE(prestige,0) p FROM account_persistent WHERE account_id=$1',
      [builder.accountId],
    )).rows[0].p);
    assert.equal(prestigeAfter, prestigeBefore + 10, 'D2-002: persistAccount must NOT clobber +10 milestone prestige');

    // D2-018: Switching families right before final brick cannot hijack leadGang from Family A
    // Keep Family A alive via a second member so Family A remains a live candidate when builder leaves
    const memberA = await mk('G2Mega KeeperA', { cash: 100_000 });
    assert.equal((await call('POST', `/v1/gangs/${gA}/join`, { token: memberA.token })).code, 200);
    await pool.query('UPDATE megaprojects SET progress=$2 WHERE id=$1', [pId, target - 500]);
    assert.equal((await call('POST', '/v1/gangs/leave', { token: builder.token })).code, 200);
    assert.equal((await call('POST', `/v1/gangs/${gB}/join`, { token: builder.token })).code, 200);
    const finish = await call('POST', '/v1/megaproject/cash', { token: builder.token, body: { amount: 500 } });
    assert.equal(finish.code, 200, JSON.stringify(finish.body));
    assert.equal(finish.body.completed, true);
    assert.equal(finish.body.leadGang, gA, 'D2-018: Family A retains Architect leadGang despite builder switching to Family B on final brick');

    await call('POST', '/v1/gangs/leave', { token: builder.token });
    await call('POST', '/v1/gangs/leave', { token: memberA.token });
    await call('POST', '/v1/gangs/leave', { token: ally.token });
    console.log('✓ D2-002, D2-003, D2-013, D2-018, D2-023 (Megaproject) verified');
  }

  // ── D2-004, D2-006, D2-008, D2-009, D2-015, D2-024 (Heists) ──
  {
    const heistsSrc = fs.readFileSync('src/heists.ts', 'utf8');
    assert.match(heistsSrc, /FOR UPDATE SKIP LOCKED/, 'D2-009: recruitFamilyStandbyHeist uses FOR UPDATE SKIP LOCKED');

    const leader = await mk('G2Heist Boss', { cash: 1_000_000, stats: { muscle: 30, cunning: 30, speed: 30 } });
    const mate = await mk('G2Heist Mate', { cash: 500_000, stats: { muscle: 30, cunning: 30, speed: 30 } });
    const bannedMate = await mk('G2Heist Banned', { cash: 500_000, stats: { muscle: 40, cunning: 40, speed: 40 } });
    const gId = await foundGang(leader, 'G2 Heist Fam', 'G2H', 100_000);
    assert.equal((await call('POST', `/v1/gangs/${gId}/join`, { token: mate.token })).code, 200);
    assert.equal((await call('POST', `/v1/gangs/${gId}/join`, { token: bannedMate.token })).code, 200);

    // D2-004: jailed/hospitalized leader cannot force auto-execution via /standin { autoGoWhenReady: true }
    const p1 = await call('POST', '/v1/heists/plan', { token: leader.token, body: { job: 'corner', role: 'muscle', commit: true } });
    assert.equal(p1.code, 200, JSON.stringify(p1.body));
    const h1 = p1.body.id;
    assert.equal((await call('POST', `/v1/heists/${h1}/join`, { token: mate.token, body: { role: 'wheelman', commit: true } })).code, 200);

    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [leader.id]);
    const siJail = await call('POST', `/v1/heists/${h1}/standin`, { token: leader.token, body: { autoGoWhenReady: true } });
    assert.equal(siJail.code, 400);
    assert.equal(siJail.body.error, 'jailed', 'D2-004: jailed leader blocked on standin settings');
    // D2-015: jailed leader blocked on /kick
    const kickJail = await call('POST', `/v1/heists/${h1}/kick`, { token: leader.token, body: { characterId: mate.id } });
    assert.equal(kickJail.code, 400);
    assert.equal(kickJail.body.error, 'jailed', 'D2-015: jailed leader blocked on heist kick');

    await pool.query("UPDATE characters SET jail_until = NULL, hosp_until = now() + interval '10 minutes' WHERE id=$1", [leader.id]);
    const siHosp = await call('POST', `/v1/heists/${h1}/standin`, { token: leader.token, body: { autoGoWhenReady: true } });
    assert.equal(siHosp.code, 400);
    assert.equal(siHosp.body.error, 'hosp', 'D2-004: hospitalized leader blocked on standin settings');
    await pool.query('UPDATE characters SET hosp_until = NULL WHERE id=$1', [leader.id]);
    const h1Status = (await pool.query('SELECT status FROM crew_heists WHERE id=$1', [h1])).rows[0].status;
    assert.equal(h1Status, 'planning', 'D2-004: heist remained planning');

    // D2-009: committed_until must NEVER bypass an active crew_heist_at cooldown on executeHeist
    await pool.query("UPDATE characters SET heist_at = now() + interval '4 hours', crew_heist_at = now() + interval '4 hours' WHERE id=$1", [mate.id]);
    const exCool = await call('POST', `/v1/heists/${h1}/execute`, { token: leader.token });
    assert.equal(exCool.code, 400);
    assert.equal(exCool.body.error, 'crew_not_ready', 'D2-009: committed_until cannot bypass active crew_heist_at cooldown');
    await pool.query('UPDATE characters SET heist_at = NULL, crew_heist_at = NULL WHERE id=$1', [mate.id]);

    // Disband h1 cleanly
    assert.equal((await call('POST', `/v1/heists/${h1}/leave`, { token: leader.token })).code, 200);

    // D2-006: Leader /rat still succeeds (200), disables auto_go, blocks recruit-standby & autoGoWhenReady:true
    assert.equal((await call('POST', '/v1/heists/standby', { token: mate.token, body: { ready: true } })).code, 200);
    const p2 = await call('POST', '/v1/heists/plan', { token: leader.token, body: { job: 'corner', role: 'muscle', autoGoWhenReady: true } });
    assert.equal(p2.code, 200, JSON.stringify(p2.body));
    const h2 = p2.body.id;
    const ratRes = await call('POST', `/v1/heists/${h2}/rat`, { token: leader.token });
    assert.equal(ratRes.code, 200, 'D2-006: leader /rat remains 200 (preserves test/client.js:8778)');
    const autoRow = (await pool.query('SELECT auto_go FROM heist_automation WHERE heist_id=$1', [h2])).rows[0];
    assert.equal(Boolean(autoRow?.auto_go), false, 'D2-006: /rat clears auto_go');
    const recRat = await call('POST', `/v1/heists/${h2}/recruit-standby`, { token: leader.token });
    assert.equal(recRat.code, 400);
    assert.equal(recRat.body.error, 'heist_ratted', 'D2-006: recruit-standby refuses already-ratted heist');
    const reAuto = await call('POST', `/v1/heists/${h2}/standin`, { token: leader.token, body: { autoGoWhenReady: true } });
    assert.equal(reAuto.code, 400);
    assert.equal(reAuto.body.error, 'heist_ratted', 'D2-006: standin refuses enabling autoGoWhenReady on ratted heist');
    const mateJail = (await pool.query('SELECT jail_until FROM characters WHERE id=$1', [mate.id])).rows[0].jail_until;
    assert.equal(mateJail, null, 'D2-006: standby teammate was NOT forcibly drafted or jailed');
    assert.equal((await call('POST', `/v1/heists/${h2}/leave`, { token: leader.token })).code, 200);
    assert.equal((await call('POST', '/v1/heists/standby', { token: mate.token, body: { ready: false } })).code, 200);

    // D2-008: Banned standby familymate excluded from board, recruit-standby, and executeHeist
    assert.equal((await call('POST', '/v1/heists/standby', { token: bannedMate.token, body: { ready: true } })).code, 200);
    await pool.query("UPDATE accounts SET status='banned' WHERE id=$1", [bannedMate.accountId]);
    const hBoard = await call('GET', '/v1/heists', { token: leader.token });
    assert.equal(hBoard.code, 200);
    assert.equal(hBoard.body.you.familyStandbyCount, 0, 'D2-008: banned standby excluded from familyStandbyCount');
    const p3 = await call('POST', '/v1/heists/plan', { token: leader.token, body: { job: 'corner', role: 'muscle' } });
    assert.equal(p3.code, 200);
    const h3 = p3.body.id;
    const recBan = await call('POST', `/v1/heists/${h3}/recruit-standby`, { token: leader.token });
    assert.equal(recBan.code, 400);
    assert.equal(recBan.body.error, 'no_standby', 'D2-008: recruit-standby skips banned familymate');
    // Also verify executeHeist blocks a member who got banned after joining
    await pool.query(
      "INSERT INTO crew_heist_members (heist_id, character_id, role, hired) VALUES ($1,$2,'wheelman',false)",
      [h3, bannedMate.id],
    );
    const exBan = await call('POST', `/v1/heists/${h3}/execute`, { token: leader.token });
    assert.equal(exBan.code, 400);
    assert.equal(exBan.body.error, 'crew_not_ready', 'D2-008: executeHeist rejects banned crew member');
    assert.equal((await call('POST', `/v1/heists/${h3}/leave`, { token: leader.token })).code, 200);

    // D2-024 (Heists): stale plan does not block new plan; inside job blocks NPC fill/standin
    const pStale = await call('POST', '/v1/heists/plan', { token: mate.token, body: { job: 'corner', role: 'muscle' } });
    assert.equal(pStale.code, 200);
    await pool.query("UPDATE crew_heists SET created_at = now() - interval '10 hours' WHERE id=$1", [pStale.body.id]);
    const pFresh = await call('POST', '/v1/heists/plan', { token: mate.token, body: { job: 'corner', role: 'muscle' } });
    assert.equal(pFresh.code, 200, `D2-024: stale heist plan must not block new plan (got ${JSON.stringify(pFresh.body)})`);
    assert.equal((await call('POST', `/v1/heists/${pFresh.body.id}/leave`, { token: mate.token })).code, 200);
    // Clean up stale plan escrow cleanly via sweepStaleHeists so §10.4 stays exact
    await sweepStaleHeists(pool);

    // Inside job blocks fill & standin
    const mark = await mk('G2Inside Mark', { cash: 1_000_000 });
    const biz = await call('POST', '/v1/business/laundromat/buy', { token: mark.token });
    assert.equal(biz.code, 200, JSON.stringify(biz.body));
    const bizId = biz.body.id;
    const pIn = await call('POST', '/v1/heists/plan', { token: leader.token, body: { job: 'inside', role: 'brains', businessId: bizId } });
    assert.equal(pIn.code, 200, JSON.stringify(pIn.body));
    const fillIn = await call('POST', `/v1/heists/${pIn.body.id}/fill`, { token: leader.token, body: {} });
    assert.equal(fillIn.code, 400);
    assert.equal(fillIn.body.error, 'inside_real_crew', 'D2-024: fillHeist rejects inside PvP job');
    const siIn = await call('POST', `/v1/heists/${pIn.body.id}/standin`, { token: leader.token, body: {} });
    assert.equal(siIn.code, 400);
    assert.equal(siIn.body.error, 'inside_real_crew', 'D2-024: standInHeist rejects inside PvP job');
    assert.equal((await call('POST', `/v1/heists/${pIn.body.id}/leave`, { token: leader.token })).code, 200);

    await call('POST', '/v1/gangs/leave', { token: mate.token });
    await call('POST', '/v1/gangs/leave', { token: leader.token });
    console.log('✓ D2-004, D2-006, D2-008, D2-009, D2-015 (Heists), D2-024 (Heists) verified');
  }

  // ── D2-005 & D5-003: Agent Events all 12 topics + Shadow stealth window hiding ──
  {
    const agent = await mk('G2Events Bot', { agent: true, cash: 50_000, stats: { muscle: 20, cunning: 40, speed: 20 } });
    const shadowHunter = await mk('G2Shadow Hunter', {
      respect: PACING.LEVEL_DIVISOR * 26 * 26,
      cash: 100_000,
      stats: { muscle: 40, cunning: 40, speed: 40 },
    });
    await pool.query("UPDATE characters SET path='shadow' WHERE id=$1", [shadowHunter.id]);

    // D2-005: emit topics at indices 0, 5, 6, 10, 11 and read with default (all 12)
    for (const topic of ['retainer.opened', 'market.filled', 'loan.settled', 'war.declared', 'commission.ballot']) {
      await emitAgentWakeup(pool, { accountId: agent.accountId, topic, payload: { testTopic: topic } }, G.bus);
    }
    const evRes = await call('GET', '/v1/agent/events', { token: agent.token });
    assert.equal(evRes.code, 200, JSON.stringify(evRes.body));
    const seenTopics = new Set(evRes.body.events.map((e) => e.topic));
    for (const topic of ['retainer.opened', 'market.filled', 'loan.settled', 'war.declared', 'commission.ballot']) {
      assert.ok(seenTopics.has(topic), `D2-005: default /v1/agent/events must include ${topic}`);
    }

    // D5-003: L25+ Shadow hunter starts search -> hidden during first 65% stealth window
    await recordPlayerIntel(pool, shadowHunter.accountId, { id: agent.id, name: agent.name, loc: 'docks' }, { source: 'gossip', location: false });
    const sRes = await call('POST', `/v1/streets/${agent.id}/search`, { token: shadowHunter.token });
    assert.equal(sRes.code, 200, JSON.stringify(sRes.body));
    const mhEarly = await call('GET', '/v1/streets/manhunt', { token: agent.token });
    assert.equal(mhEarly.code, 200);
    assert.equal(mhEarly.body.tailDetection, true);
    assert.equal(mhEarly.body.activeTails.length, 0, 'D5-003 precondition: L25+ Shadow hunter hidden during first 65%');
    const evEarly = await call('GET', '/v1/agent/events?topics=manhunt.tail_detected', { token: agent.token });
    assert.equal(evEarly.code, 200);
    assert.equal(
      evEarly.body.events.filter((e) => e.topic === 'manhunt.tail_detected').length,
      0,
      'D5-003: manhunt.tail_detected MUST NOT leak while activeTails is empty',
    );

    // Advance search past 65% stealth window
    const pastWindow = new Date(Date.now() - Math.ceil(CONSTANTS.SEARCH_MS * 0.8));
    await pool.query(
      'UPDATE searches SET started_at = $3 WHERE hunter=$1 AND target=$2',
      [shadowHunter.id, agent.id, pastWindow],
    );
    const mhLate = await call('GET', '/v1/streets/manhunt', { token: agent.token });
    assert.equal(mhLate.body.activeTails.length, 1, 'D5-003: tail visible after 65% stealth window');
    const evLate = await call('GET', '/v1/agent/events?topics=manhunt.tail_detected', { token: agent.token });
    assert.ok(
      evLate.body.events.some((e) => e.topic === 'manhunt.tail_detected'),
      'D5-003: manhunt.tail_detected delivers once stealth window elapses',
    );
    console.log('✓ D2-005 & D5-003 verified');
  }

  // ── D2-007: NUL-byte sanitization across Domain 2 routes (zero 500s) ──
  {
    const p = await mk('G2Nul Tester', { cash: 100_000 });
    const nulChecks = [
      ['POST', '/v1/crew/accept/bad%00id', {}],
      ['POST', '/v1/crew/request/bad%00id', {}],
      ['POST', '/v1/favors/bad%00id/run', {}],
      ['POST', '/v1/heists/bad%00id/join', { role: 'muscle' }],
      ['POST', '/v1/heists/bad%00id/fill', {}],
      ['POST', '/v1/heists/bad%00id/standin', {}],
      ['POST', '/v1/heists/bad%00id/recruit-standby', {}],
      ['POST', '/v1/heists/bad%00id/kick', { characterId: 'x' }],
      ['POST', '/v1/world/raids/bad%00id/go', {}],
      ['POST', '/v1/world/raids/bad%00id/join', {}],
      ['POST', '/v1/world/raids/bad%00id/dismiss', {}],
      ['POST', '/v1/syndicate/retainers/bad%00id/fulfill', {}],
      ['POST', '/v1/syndicate/retainers/bad%00id/cancel', {}],
      ['POST', '/v1/concessions/bad%00id/bid', { amount: 100_000 }],
      ['POST', '/v1/flashpoints/coop/join', { roleId: 'lookout\u0000' }],
      ['POST', '/v1/ux/crew-workspace', { type: 'plan', body: 'ok', noteId: 'bad\u0000id' }],
      ['POST', '/v1/ux/community', { type: 'thread', title: 'hi', body: 'ok', entryId: 'bad\u0000id' }],
      ['GET', '/v1/ux/community/portraits/bad%00id', undefined],
      ['GET', '/v1/ux/community/operations/bad%00id/playback', undefined],
    ];
    for (const [m, u, b] of nulChecks) {
      const r = await call(m, u, { token: p.token, body: b });
      assert.equal(r.code, 400, `D2-007 ${m} ${u} must return 400, got ${r.code} (${JSON.stringify(r.body)})`);
    }
    console.log('✓ D2-007 (19 NUL-byte endpoints return 400, zero 500s) verified');
  }

  // ── D2-010 & D2-019: Flashpoints Co-op advisory lock + L1 Sybil scaling + Solo Surge district check ──
  {
    const fpSrc = fs.readFileSync('src/flashpoints.ts', 'utf8');
    const fpRouteSrc = fs.readFileSync('src/routes/flashpoints.ts', 'utf8');
    assert.match(fpSrc, /pg_advisory_xact_lock/, 'D2-010: flashpoints.ts uses pg_advisory_xact_lock');
    assert.match(fpRouteSrc, /pg_advisory_xact_lock/, 'D2-010: routes/flashpoints.ts uses pg_advisory_xact_lock');
    assert.match(fpSrc, /SAVEPOINT fp_coop_ins/, 'D2-010: flashpoints.ts catches PG 23505 via savepoint');

    const fpBoard = await call('GET', '/v1/streets/flashpoint', { token: (await mk('G2Fp Reader')).token });
    assert.equal(fpBoard.code, 200);
    const fpDistrict = fpBoard.body.districtId;
    const otherDistrict = fpDistrict === 'docks' ? 'brick' : 'docks';

    // D2-019 (Co-op): 4 brand-new Level-1 (power=5) accounts join -> heavily scaled down payout & 0 pity
    const l1Crew = [];
    for (let i = 0; i < 4; i++) {
      l1Crew.push(await mk(`G2FpL1 ${i}`, { respect: 0, loc: fpDistrict, stats: { muscle: 5, cunning: 5, speed: 5 } }));
    }
    const roles = ['lookout', 'wheelman', 'muscle', 'fixer'];
    // D2-010: double-join same role returns 400 role_taken
    assert.equal((await call('POST', '/v1/flashpoints/coop/join', { token: l1Crew[0].token, body: { roleId: roles[0] } })).code, 200);
    const dup = await call('POST', '/v1/flashpoints/coop/join', { token: l1Crew[1].token, body: { roleId: roles[0] } });
    assert.equal(dup.code, 400);
    assert.equal(dup.body.error, 'role_taken', 'D2-010: duplicate role returns 400 role_taken');
    assert.equal((await call('POST', '/v1/flashpoints/coop/join', { token: l1Crew[1].token, body: { roleId: roles[1] } })).code, 200);
    assert.equal((await call('POST', '/v1/flashpoints/coop/join', { token: l1Crew[2].token, body: { roleId: roles[2] } })).code, 200);
    const settle = await call('POST', '/v1/flashpoints/coop/join', { token: l1Crew[3].token, body: { roleId: roles[3] } });
    assert.equal(settle.code, 200, JSON.stringify(settle.body));
    assert.equal(settle.body.settled, true);
    assert.ok(settle.body.payoutCash < 3000, `D2-019: L1 power=5 payout scaled down (<$3k), got ${settle.body.payoutCash}`);
    assert.ok(settle.body.payoutRespect < 10, `D2-019: L1 power=5 stays Level 1, got respect=${settle.body.payoutRespect}`);
    const pityL1 = Number((await pool.query('SELECT COALESCE(hot_loot_pity,0) p FROM character_tactical_state WHERE actor_id=$1', [l1Crew[3].id])).rows[0]?.p || 0);
    assert.equal(pityL1, 0, 'D2-019: L1 power=5 earns 0 pity');

    // D2-019 (Solo Surge): crime in OTHER district then travel to fpDistrict is rejected; crime IN fpDistrict succeeds
    const solo = await mk('G2Fp Solo', { cash: 50_000, loc: otherDistrict });
    const cOther = await call('POST', '/v1/crimes/pick', { token: solo.token, body: { approach: 'standard' } });
    assert.equal(cOther.code, 200, JSON.stringify(cOther.body));
    await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL WHERE id=$1', [solo.id]);
    const trv = await call('POST', `/v1/travel/${fpDistrict}`, { token: solo.token });
    assert.equal(trv.code, 200, JSON.stringify(trv.body));
    const claimBefore = await call('POST', '/v1/streets/flashpoint/claim', { token: solo.token });
    assert.equal(claimBefore.code, 400);
    assert.equal(claimBefore.body.error, 'work_required', 'D2-019: crime done in another district before travel must NOT satisfy flashpoint surge');
    // Now run a crime IN fpDistrict
    await pool.query('UPDATE characters SET lc_crime=0, street_action_at=NULL, jail_until=NULL, hosp_until=NULL WHERE id=$1', [solo.id]);
    const cHere = await call('POST', '/v1/crimes/pick', { token: solo.token, body: { approach: 'standard' } });
    assert.equal(cHere.code, 200, JSON.stringify(cHere.body));
    await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL WHERE id=$1', [solo.id]);
    const claimAfter = await call('POST', '/v1/streets/flashpoint/claim', { token: solo.token });
    assert.equal(claimAfter.code, 200, `D2-019: crime in flashpoint district unlocks surge: ${JSON.stringify(claimAfter.body)}`);
    console.log('✓ D2-010 & D2-019 verified');
  }

  // ── D2-011, D2-015 (World), D2-024 (World Raid idle energy) & D2-002 (World prestige) ──
  {
    const famA = await mk('G2World BossA', { respect: PACING.LEVEL_DIVISOR * 25 * 25, cash: 1_000_000, stats: { muscle: 80, cunning: 80, speed: 80 } });
    const famB = await mk('G2World BossB', { respect: PACING.LEVEL_DIVISOR * 25 * 25, cash: 1_000_000, stats: { muscle: 80, cunning: 80, speed: 80 } });
    const mateB = await mk('G2World MateB', { respect: PACING.LEVEL_DIVISOR * 25 * 25, cash: 500_000, stats: { muscle: 80, cunning: 80, speed: 80 } });
    const gA = await foundGang(famA, 'G2 World FamA', 'GWA', 600_000);
    const gB = await foundGang(famB, 'G2 World FamB', 'GWB', 200_000);
    assert.equal((await call('POST', `/v1/gangs/${gB}/join`, { token: mateB.token })).code, 200);

    for (const p of [famB, mateB]) {
      await pool.query('UPDATE characters SET ammo = ammo + 200 WHERE id=$1', [p.id]);
      await pool.query(
        "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'ammo',200,'ammo:buy')",
        [crypto.randomUUID(), p.id],
      );
    }

    // D2-011: Family A holds solo outfit with reinforced garrison=525000; Family B routs it -> A keeps flag & garrison!
    assert.equal((await call('GET', '/v1/world', { token: famB.token })).code, 200);
    const soloFixture = WORLD_NPCS.find((n) => !n.coop);
    const coopFixture = WORLD_NPCS.find((n) => Boolean(n.coop));
    const soloNpc = soloFixture.id;
    const coopNpc = coopFixture.id;
    const soloNearFloor = Math.floor(soloFixture.max * 0.0205);
    const coopNearFloor = Math.floor(coopFixture.max * 0.0205);
    await pool.query(
      `INSERT INTO world_npcs (npc_id, strength, strength_at, held_by_gang, held_since, garrison, tribute_at)
       VALUES ($2, $3, now(), $1, now(), 525000, now())
       ON CONFLICT (npc_id) DO UPDATE
         SET strength=$3, strength_at=now(), held_by_gang=$1, held_since=now(), garrison=525000, tribute_at=now()`,
      [gA, soloNpc, soloNearFloor],
    );
    process.env.WORLD_RAID_P = '1';
    const soloRout = await call('POST', `/v1/world/${soloNpc}/raid`, { token: famB.token });
    delete process.env.WORLD_RAID_P;
    assert.equal(soloRout.code, 200, JSON.stringify(soloRout.body));
    assert.equal(soloRout.body.routed, true, 'D2-011 precondition: solo raid actually routed the cartel');
    const afterSolo = (await pool.query('SELECT held_by_gang, garrison FROM world_npcs WHERE npc_id=$1', [soloNpc])).rows[0];
    assert.equal(afterSolo.held_by_gang, gA, 'D2-011: solo raid rout must NOT steal incumbent family outpost');
    assert.equal(Number(afterSolo.garrison), 525_000, 'D2-011: solo raid rout must NOT wipe reinforced garrison');

    // D2-015 (dismissGun state gates + stale raid) & D2-024 (idle teammate energy accrual in executeRaid)
    // Also test co-op rout preserves incumbent gA on apex cartel!
    await pool.query(
      `INSERT INTO world_npcs (npc_id, strength, strength_at, held_by_gang, held_since, garrison, tribute_at)
       VALUES ($2, $3, now(), $1, now(), 400000, now())
       ON CONFLICT (npc_id) DO UPDATE
         SET strength=$3, strength_at=now(), held_by_gang=$1, held_since=now(), garrison=400000, tribute_at=now()`,
      [gA, coopNpc, coopNearFloor],
    );
    await pool.query('UPDATE characters SET world_raid_at = NULL, energy = 100 WHERE id=$1', [famB.id]);
    const rPlan = await call('POST', `/v1/world/${coopNpc}/plan`, { token: famB.token });
    assert.equal(rPlan.code, 200, JSON.stringify(rPlan.body));
    const raidId = rPlan.body.id;
    assert.equal((await call('POST', `/v1/world/raids/${raidId}/join`, { token: mateB.token })).code, 200);

    // D2-015: jailed leader cannot dismissGun
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [famB.id]);
    const disJail = await call('POST', `/v1/world/raids/${raidId}/dismiss`, { token: famB.token });
    assert.equal(disJail.code, 400);
    assert.equal(disJail.body.error, 'jailed', 'D2-015: jailed leader blocked on world raid dismiss');
    await pool.query('UPDATE characters SET jail_until = NULL WHERE id=$1', [famB.id]);

    // D2-024: Set mateB energy=0 with last_accrued_at 3 hours ago -> executeRaid must accrue mateB's energy & succeed!
    await pool.query(
      "UPDATE characters SET energy=0, last_accrued_at = now() - interval '3 hours', world_raid_at = NULL WHERE id=$1",
      [mateB.id],
    );
    await pool.query('UPDATE characters SET energy=100, world_raid_at = NULL WHERE id=$1', [famB.id]);
    // Verify executeRaid has world.ts prestige sync (D2-002)
    const worldSrc = fs.readFileSync('src/world.ts', 'utf8');
    assert.match(worldSrc, /if \(m\.id === ch\.id && h\.acct\) h\.acct\.prestige =/, 'D2-002: world.ts syncs h.acct.prestige on raid Crown Escalation');

    process.env.WORLD_RAID_P = '1';
    const goRes = await call('POST', `/v1/world/raids/${raidId}/go`, { token: famB.token });
    delete process.env.WORLD_RAID_P;
    assert.equal(goRes.code, 200, `D2-024: executeRaid must accrue idle teammate energy (got ${JSON.stringify(goRes.body)})`);
    assert.equal(goRes.body.routed, true, 'D2-011 precondition: co-op raid actually routed the cartel');
    const afterCoop = (await pool.query('SELECT held_by_gang, garrison FROM world_npcs WHERE npc_id=$1', [coopNpc])).rows[0];
    assert.equal(afterCoop.held_by_gang, gA, 'D2-011: co-op raid rout must NOT steal incumbent family outpost');
    assert.equal(Number(afterCoop.garrison), 400_000, 'D2-011: co-op raid rout must NOT wipe reinforced garrison');

    await call('POST', '/v1/gangs/leave', { token: mateB.token });
    await call('POST', '/v1/gangs/leave', { token: famB.token });
    await call('POST', '/v1/gangs/leave', { token: famA.token });
    console.log('✓ D2-011, D2-015 (World), D2-024 (World), D2-002 (World) verified');
  }

  // ── D2-014, D2-015 (Syndicate), D2-023 (Syndicate), D2-026, D5-005 ──
  {
    const human = await mk('G2Synd Human', { respect: PACING.LEVEL_DIVISOR * 26 * 26, cash: 10_000_000, stats: { muscle: 30, cunning: 40, speed: 30 } });
    const bot = await mk('G2Synd Bot', { agent: true, cash: 500_000 });
    await pool.query("UPDATE characters SET path='shadow' WHERE id=$1", [human.id]);

    // D2-026: Non-agent human blocked on POST /v1/agent/builder; agent succeeds
    const hb = await call('POST', '/v1/agent/builder', { token: human.token, body: { builderName: 'Spoof', framework: 'Fake' } });
    assert.equal(hb.code, 400);
    assert.equal(hb.body.error, 'agent_only', 'D2-026: non-agent blocked on /v1/agent/builder');
    const ab = await call('POST', '/v1/agent/builder', { token: bot.token, body: { builderName: 'RealBot', framework: 'MCP' } });
    assert.equal(ab.code, 200, JSON.stringify(ab.body));

    // D2-023: typo mode on /v1/syndicate/rico/clear returns 400 bad_mode ($0 debited)
    const cash0 = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [human.id])).rows[0].cash);
    const badRico = await call('POST', '/v1/syndicate/rico/clear', { token: human.token, body: { mode: 'shred_clues_typo' } });
    assert.equal(badRico.code, 400);
    assert.equal(badRico.body.error, 'bad_mode', 'D2-023: rico/clear rejects typo mode');
    assert.equal(Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [human.id])).rows[0].cash), cash0);

    // D2-023: postAgentRetainer rejects invalid batches (-1, 0, 1.5, 4, 'abc') with 400 amount ($0 debited)
    for (const badBatches of [-1, 0, 1.5, 4, 'abc']) {
      const r = await call('POST', '/v1/syndicate/retainers', {
        token: human.token,
        body: { duty: 'patrol_turf', district: 'docks', reward: 10_000, batches: badBatches },
      });
      assert.equal(r.code, 400, `D2-023: retainers batches=${badBatches} must fail 400`);
      assert.equal(r.body.error, 'amount');
    }
    assert.equal(Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [human.id])).rows[0].cash), cash0);

    // Post a valid retainer so we can test D2-015 cancel/toggle-pause state gates
    const okRet = await call('POST', '/v1/syndicate/retainers', {
      token: human.token,
      body: { duty: 'patrol_turf', district: 'docks', reward: 10_000, batches: 1 },
    });
    assert.equal(okRet.code, 200, JSON.stringify(okRet.body));
    const retId = okRet.body.id;

    // D2-014 & D2-015: Hospitalized gates
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [human.id]);
    assert.equal((await call('POST', '/v1/syndicate/rounds', { token: human.token, body: {} })).body.error, 'hosp', 'D2-014: rounds hosp');
    assert.equal((await call('POST', '/v1/syndicate/claim', { token: human.token })).body.error, 'hosp', 'D2-014: claim hosp');
    assert.equal((await call('POST', '/v1/syndicate/retainers', {
      token: human.token,
      body: { duty: 'patrol_turf', district: 'docks', reward: 10_000, batches: 1 },
    })).body.error, 'hosp', 'D2-014: postAgentRetainer hosp');
    assert.equal((await call('POST', '/v1/concessions/harbor_master/bid', { token: human.token, body: { amount: 100_000 } })).body.error, 'hosp', 'D2-014: bidConcession hosp');
    assert.equal((await call('POST', '/v1/syndicate/rico/clear', { token: human.token, body: {} })).body.error, 'hosp', 'D2-014/D5-005: rico/clear hosp');
    assert.equal((await call('POST', `/v1/syndicate/retainers/${retId}/cancel`, { token: human.token })).body.error, 'hosp', 'D2-015: retainer cancel hosp');
    assert.equal((await call('POST', `/v1/syndicate/retainers/${retId}/toggle-pause`, { token: human.token })).body.error, 'hosp', 'D2-015: retainer toggle-pause hosp');
    assert.equal((await call('POST', '/v1/concessions/claim-refund', { token: human.token })).body.error, 'hosp', 'D2-015: claim-refund hosp');

    // D2-014: indicted gate on rounds
    await pool.query('UPDATE characters SET hosp_until = NULL, indicted_at = now() WHERE id=$1', [human.id]);
    assert.equal((await call('POST', '/v1/syndicate/rounds', { token: human.token, body: {} })).body.error, 'indicted', 'D2-014: rounds indicted');

    // D2-014: safeHoused gate on path/cloak
    await pool.query("UPDATE characters SET indicted_at = NULL, safe_until = now() + interval '10 minutes' WHERE id=$1", [human.id]);
    assert.equal((await call('POST', '/v1/path/cloak', { token: human.token })).body.error, 'safe', 'D2-014: path/cloak safe');

    // D2-014 & D5-005: witproActive gates on rico/clear, manhunt evade/decoy, path/cloak
    await pool.query("UPDATE characters SET safe_until = NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [human.id]);
    assert.equal((await call('POST', '/v1/syndicate/rico/clear', { token: human.token, body: {} })).body.error, 'witpro', 'D2-014/D5-005: rico/clear witpro');
    assert.equal((await call('POST', '/v1/streets/manhunt/evade', { token: human.token })).body.error, 'witpro', 'D2-014: manhunt evade witpro');
    assert.equal((await call('POST', '/v1/streets/manhunt/decoy', { token: human.token })).body.error, 'witpro', 'D2-014: manhunt decoy witpro');
    assert.equal((await call('POST', '/v1/path/cloak', { token: human.token })).body.error, 'witpro', 'D2-014: path/cloak witpro');

    // Restore healthy & cancel retainer cleanly
    await pool.query('UPDATE characters SET witpro_until = NULL WHERE id=$1', [human.id]);
    assert.equal((await call('POST', `/v1/syndicate/retainers/${retId}/cancel`, { token: human.token })).code, 200);

    // D5-005: Wealth-scaled counselFee + trimInformantsToExposure + strict once-per-season
    await pool.query('UPDATE characters SET heat_exposure = 1500, last_accrued_at = now() WHERE id=$1', [human.id]);
    const snitch = await mk('G2Rico Snitch');
    await pool.query(
      'INSERT INTO informants (id, witness_character, witness_account, target_character, target_account, seed) VALUES ($1,$2,$3,$4,$5,1500)',
      [crypto.randomUUID(), snitch.id, snitch.accountId, human.id, human.accountId],
    );
    const curWealth = Number((await pool.query('SELECT cash + bank w FROM characters WHERE id=$1', [human.id])).rows[0].w);
    const expectedFee = Math.max(25_000, bribeCostOf(1500, curWealth));
    assert.ok(expectedFee > 25_000, `D5-005 precondition: wealth-scaled fee (${expectedFee}) > $25k`);

    const rb = await call('GET', '/v1/syndicate/rico', { token: human.token });
    assert.equal(rb.code, 200);
    assert.equal(rb.body.counselFee, expectedFee, 'D5-005: ricoBoard advertises wealth-scaled counselFee');

    const clr = await call('POST', '/v1/syndicate/rico/clear', { token: human.token, body: { mode: 'counsel_retainer' } });
    assert.equal(clr.code, 200, JSON.stringify(clr.body));
    assert.equal(clr.body.cashSpent, expectedFee, 'D5-005: clearRicoExposure charges wealth-scaled fee');
    assert.equal(clr.body.heatExposureCleared, 800);
    assert.equal(Number((await pool.query('SELECT heat_exposure FROM characters WHERE id=$1', [human.id])).rows[0].heat_exposure), 700);

    const infSeed = Number((await pool.query('SELECT seed FROM informants WHERE target_character=$1', [human.id])).rows[0].seed);
    assert.ok(infSeed <= 700, `D5-005: informants.seed trimmed to <= nextExp (700), got ${infSeed}`);

    // Second clear in same season must fail with already_cleared even when exposure >= 50%
    await pool.query('UPDATE characters SET heat_exposure = 1500 WHERE id=$1', [human.id]);
    const clr2 = await call('POST', '/v1/syndicate/rico/clear', { token: human.token, body: { mode: 'counsel_retainer' } });
    assert.equal(clr2.code, 400);
    assert.equal(clr2.body.error, 'already_cleared', 'D5-005: strict once-per-season without exposure>=50 bypass');
    console.log('✓ D2-014, D2-015 (Syndicate), D2-023 (Syndicate), D2-026, D5-005 verified');
  }

  // ── D2-015 (Crew), D2-016, D2-017, D2-020, D2-021, D2-022, D3-019 ──
  {
    // D2-016: Level-1 solo /v1/crew/ai-starter still returns 200, but L1 [AI CREW] cannot toggle recruiting or invite humans
    const rookie = await mk('G2Rookie L1', { respect: 0 });
    const rookiePeer = await mk('G2Rookie Peer', { respect: 0 });
    const aiCrew = await call('POST', '/v1/crew/ai-starter', { token: rookie.token });
    assert.equal(aiCrew.code, 200, `D2-016: L1 ai-starter stays 200 (test/polish-fairness.js): ${JSON.stringify(aiCrew.body)}`);
    const recToggle = await call('POST', '/v1/crew/recruiting', { token: rookie.token, body: { on: true } });
    assert.equal(recToggle.code, 400);
    assert.equal(recToggle.body.error, 'level', 'D2-016: L1 [AI CREW] leader cannot open recruiting below CREW.MIN_LEVEL');
    const invPeer = await call('POST', '/v1/crew/invite', { token: rookie.token, body: { name: rookiePeer.name } });
    assert.equal(invPeer.code, 400);
    assert.equal(invPeer.body.error, 'level', 'D2-016: L1 [AI CREW] leader cannot invite humans below CREW.MIN_LEVEL');

    // D2-017: Weekly objective target scales upward when new members join
    const cBoss = await mk('G2Crew Boss', { cash: 200_000 });
    const cM1 = await mk('G2Crew Mem1', { cash: 100_000 });
    const cM2 = await mk('G2Crew Mem2', { cash: 100_000 });
    const mkC = await call('POST', '/v1/crew', { token: cBoss.token, body: { name: 'G2 Scale Crew' } });
    assert.equal(mkC.code, 200, JSON.stringify(mkC.body));
    const crewId = mkC.body.id;
    const initObjKind = (await call('GET', '/v1/crew', { token: cBoss.token })).body.crew.objective.kind;
    const pivotKind = initObjKind === 'crimes' ? 'earn' : 'crimes';
    const piv = await call('POST', '/v1/crew/objective/pivot', { token: cBoss.token, body: { kind: pivotKind } });
    assert.equal(piv.code, 200, JSON.stringify(piv.body));
    const target1 = Number((await call('GET', '/v1/crew', { token: cBoss.token })).body.crew.objective.target);

    for (const m of [cM1, cM2]) {
      assert.equal((await call('POST', '/v1/crew/invite', { token: cBoss.token, body: { name: m.name } })).code, 200);
      assert.equal((await call('POST', `/v1/crew/accept/${crewId}`, { token: m.token })).code, 200);
    }
    const target3 = Number((await call('GET', '/v1/crew', { token: cBoss.token })).body.crew.objective.target);
    assert.equal(target3, target1 * 3, `D2-017: weekly objective target scaled from ${target1} to ${target3} (expected ${target1 * 3})`);

    // D2-015: jailed/witpro blocked on POST /v1/crew/objective/claim
    await pool.query('UPDATE crew_objectives SET progress = target WHERE crew_id=$1', [crewId]);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [cM1.id]);
    assert.equal((await call('POST', '/v1/crew/objective/claim', { token: cM1.token })).body.error, 'jailed', 'D2-015: jailed blocked on crew objective claim');
    await pool.query("UPDATE characters SET jail_until = NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [cM1.id]);
    assert.equal((await call('POST', '/v1/crew/objective/claim', { token: cM1.token })).body.error, 'witpro', 'D2-015: witpro blocked on crew objective claim');
    await pool.query('UPDATE characters SET witpro_until = NULL WHERE id=$1', [cM1.id]);

    // D2-020, D2-021, D2-022: UX workspace & community protections
    const sig1 = await call('POST', '/v1/ux/crew-workspace', { token: cBoss.token, body: { type: 'readiness', status: 'ready', body: 'Ready' } });
    assert.equal(sig1.code, 200, JSON.stringify(sig1.body));
    const sig1Id = sig1.body.signals.find((s) => s.mine && s.kind === 'readiness')?.id;
    assert.ok(sig1Id, 'sig1 created');
    const sigM2 = await call('POST', '/v1/ux/crew-workspace', { token: cM2.token, body: { type: 'readiness', status: 'ready', body: 'M2 ready' } });
    assert.equal(sigM2.code, 200);
    const pollRes = await call('POST', '/v1/ux/crew-workspace', {
      token: cM1.token,
      body: { type: 'poll', title: 'Next hit?', options: ['Docks', 'Brick'] },
    });
    assert.equal(pollRes.code, 200, JSON.stringify(pollRes.body));
    const pollId = pollRes.body.notes.find((n) => n.kind === 'poll')?.id;
    assert.ok(pollId, 'poll created');
    const voteRes = await call('POST', '/v1/ux/crew-workspace', { token: cM2.token, body: { type: 'vote', noteId: pollId, option: 1 } });
    assert.equal(voteRes.code, 200, JSON.stringify(voteRes.body));

    // D2-022: close rejected on signals; bogus operationId rejected
    const closeSig = await call('POST', '/v1/ux/crew-workspace', { token: cBoss.token, body: { type: 'close', noteId: sig1Id } });
    assert.equal(closeSig.code, 400);
    assert.equal(closeSig.body.error, 'bad_type', 'D2-022: close rejected on workspace signal');
    const badOp = await call('POST', '/v1/ux/crew-workspace', { token: cBoss.token, body: { type: 'plan', body: 'spoof', operationId: 'fake:op:999' } });
    assert.equal(badOp.code, 400);
    assert.equal(badOp.body.error, 'bad_operation', 'D2-022: arbitrary operationId rejected');

    // D2-022: community manual close rejected; bogus anchorId rejected; outsider playback returns 404
    const man = await call('POST', '/v1/ux/community', { token: cBoss.token, body: { type: 'manual', title: 'Playbook', body: 'Rules' } });
    assert.equal(man.code, 200, JSON.stringify(man.body));
    const manId = man.body.documents?.manual?.id;
    assert.ok(manId, 'manual created');
    const closeMan = await call('POST', '/v1/ux/community', { token: cBoss.token, body: { type: 'close', entryId: manId } });
    assert.equal(closeMan.code, 400);
    assert.equal(closeMan.body.error, 'bad_type', 'D2-022: close rejected on community manual');
    const badAnchor = await call('POST', '/v1/ux/community', {
      token: cBoss.token,
      body: { type: 'thread', title: 'T', body: 'B', anchorKind: 'operation', anchorId: 'nonexistent:op' },
    });
    assert.equal(badAnchor.code, 400);
    assert.equal(badAnchor.body.error, 'bad_anchor', 'D2-022: arbitrary anchorId rejected');

    const outsider = await mk('G2UX Outsider', { cash: 100_000 });
    const cOut = await call('POST', '/v1/crew', { token: outsider.token, body: { name: 'G2 Out Crew' } });
    assert.equal(cOut.code, 200);
    const foreignHeist = await call('POST', '/v1/heists/plan', { token: cBoss.token, body: { job: 'corner', role: 'muscle' } });
    assert.equal(foreignHeist.code, 200);
    const pb404 = await call('GET', `/v1/ux/community/operations/heist:${foreignHeist.body.id}/playback`, { token: outsider.token });
    assert.equal(pb404.code, 404, `D2-022: foreign heist playback must 404 (got ${pb404.code})`);
    assert.equal(pb404.body.error, 'not_found');
    assert.equal((await call('POST', `/v1/heists/${foreignHeist.body.id}/leave`, { token: cBoss.token })).code, 200);

    // D2-020: per-member open note cap stops flooding + signals & open polls stay visible
    let hitCap = false;
    for (let i = 0; i < 20; i++) {
      const r = await call('POST', '/v1/ux/crew-workspace', { token: cM1.token, body: { type: 'plan', title: `spam ${i}`, note: 'flood' } });
      if (r.code === 400 && r.body.error === 'note_limit') {
        hitCap = true;
        break;
      }
      assert.equal(r.code, 200, JSON.stringify(r.body));
    }
    assert.equal(hitCap, true, 'D2-020: open note cap stops workspace flooding');
    const wsAfter = await call('GET', '/v1/ux/crew-workspace', { token: cBoss.token });
    assert.equal(wsAfter.code, 200);
    assert.ok(wsAfter.body.signals.some((s) => s.id === sig1Id), 'D2-020: active readiness signal preserved');
    assert.ok(wsAfter.body.notes.some((n) => n.id === pollId), 'D2-020: open poll preserved');

    // D2-021: kicking cM2 deletes cM2's readiness signal and excludes cM2's poll vote
    const kickRes = await call('DELETE', `/v1/crew/member/${cM2.id}`, { token: cBoss.token });
    assert.equal(kickRes.code, 200, JSON.stringify(kickRes.body));
    const wsKicked = await call('GET', '/v1/ux/crew-workspace', { token: cBoss.token });
    assert.equal(wsKicked.body.signals.some((s) => s.name === cM2.name), false, 'D2-021: kicked member signal deleted');
    const dbSigM2 = Number((await pool.query('SELECT COUNT(*) n FROM ux_crew_planning WHERE crew_id=$1 AND account_id=$2', [crewId, cM2.accountId])).rows[0].n);
    assert.equal(dbSigM2, 0, 'D2-021: kicked member signal purged from DB');
    const pollAfterKick = wsKicked.body.notes.find((n) => n.id === pollId);
    assert.deepEqual(pollAfterKick.votes, [0, 0], 'D2-021: kicked member vote excluded from poll tallies');

    // D2-021 (Family dissolution): family:<gangId> rows purged from ux_crew_planning & ux_crew_community
    const famDissolve = await mk('G2Fam Dissolve', { cash: 500_000 });
    const gDis = await foundGang(famDissolve, 'G2 Dissolve Fam', 'GDF', 50_000);
    assert.equal((await call('POST', '/v1/ux/crew-workspace', { token: famDissolve.token, body: { scope: 'family', type: 'readiness', status: 'ready', body: 'ok' } })).code, 200);
    assert.equal((await call('POST', '/v1/ux/community', { token: famDissolve.token, body: { scope: 'family', type: 'manual', title: 'M', body: 'B' } })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/leave', { token: famDissolve.token })).code, 200);
    const leftPlan = Number((await pool.query('SELECT COUNT(*) n FROM ux_crew_planning WHERE crew_id=$1', [`family:${gDis}`])).rows[0].n);
    const leftComm = Number((await pool.query('SELECT COUNT(*) n FROM ux_crew_community WHERE crew_id=$1', [`family:${gDis}`])).rows[0].n);
    assert.equal(leftPlan, 0, 'D2-021: family dissolution deletes family:<gangId> ux_crew_planning rows');
    assert.equal(leftComm, 0, 'D2-021: family dissolution deletes family:<gangId> ux_crew_community rows');

    // D3-019: Questing practice & Community Mystery Workshop solve/rate enforce state gates
    const author = await mk('G2Quest Author', { cash: 100_000 });
    const solver = await mk('G2Quest Solver', { cash: 100_000 });
    const qCreate = await call('POST', '/v1/quest-workshop', {
      token: author.token,
      body: {
        title: 'Dockside Missing Ledger',
        templateId: 'missing-ledger',
        sceneId: 'pier-nine',
        culpritId: 's-vito',
        clueIds: ['cl-night', 'cl-ink'],
      },
    });
    assert.equal(qCreate.code, 200, JSON.stringify(qCreate.body));
    const qId = qCreate.body.id;
    assert.equal((await call('POST', `/v1/quest-workshop/${qId}/publish`, { token: author.token, body: {} })).code, 200);

    for (const [col, errCode] of [
      ['jail_until', 'jailed'],
      ['hosp_until', 'hosp_self'],
      ['safe_until', 'safe'],
      ['witpro_until', 'witpro'],
    ]) {
      await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL, safe_until=NULL, witpro_until=NULL WHERE id=$1', [solver.id]);
      await pool.query(`UPDATE characters SET ${col}=now() + interval '10 minutes' WHERE id=$1`, [solver.id]);
      assert.equal((await call('POST', '/v1/questing/practice', { token: solver.token, body: { exerciseId: 'pier-manifest-check', ids: ['c2', 'c3'] } })).body.error, errCode, `D3-019 practice ${errCode}`);
      assert.equal((await call('POST', `/v1/quest-workshop/${qId}/solve`, { token: solver.token, body: { suspectId: 's-vito' } })).body.error, errCode, `D3-019 solve ${errCode}`);
      assert.equal((await call('POST', `/v1/quest-workshop/${qId}/rate`, { token: solver.token, body: { stars: 5 } })).body.error, errCode, `D3-019 rate ${errCode}`);
    }
    await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL, safe_until=NULL, witpro_until=NULL WHERE id=$1', [solver.id]);
    console.log('✓ D2-015 (Crew), D2-016, D2-017, D2-020, D2-021, D2-022, D3-019 verified');
  }

  // ── Final §10.4 Ledger & Custody Invariants Check (0 drift!) ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = inv.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `§10.4 ledger invariants failed:\n${JSON.stringify(failed, null, 2)}`);
  console.log(`✅ audit-fix-g2: ALL 28 G2 findings + 2 Wave 1 handoffs + ${inv.checks.length} §10.4 invariants passed at drift 0!`);
} finally {
  await app.close();
}
