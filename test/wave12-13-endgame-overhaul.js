// Wave 12 & 13 Regression Suite: Endgame Overhaul
// Covers: smooth continuous Tier-3+ crime fatigue (closing Lv 76 customs arbitrage cliff),
// House-agent Cash Auction exclusion + 1/hr Megaproject throttle + blotter bot-brick hygiene,
// Render Postgres deploy-overlap pool guard, Skirmish-to-Contest trigger + Breach Charge kit,
// Lv 50+ scaled non-lethal Jumps, NPC Provisional Commission Voting (no deadlock),
// 60s lobby AI Mercenary seat-fill for Crew Heists + $25k Flashpoint Co-op Mercenary +
// fast Marquee rotation alongside 24h Poker, Lv 125 Combat Soft-Cap + Centurion Elder Lv 15 Heir,
// Capo's Ledger / Don's Ledger on /v1/day, Tactical Conflict Kits (breach / wire scrambler / bribe dossier),
// dual-rail treasury cash Family Seals & Foundations, and §10.4 zero drift.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.MOD_KEY = 'wave12-mod-key';
process.env.CLUE_DROP_P = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { runHouseAgents } from '../src/house-agents.ts';
import {
  EFFECTIVE_LEVEL_CAP,
  FLASHPOINT_MERC_FEE,
  FOUNDATION,
  GANG_SEALS,
  HEIST_MERC_WAIT_MS,
  HIGH_TIER_FATIGUE,
  M3,
  PACING,
  TACTICAL_KITS,
  TURF_SKIRMISH,
  crimeFatigueMultOf,
  effectiveLevelOf,
  flashpointOf,
  jumpStealCapOf,
  legendRankOf,
  levelOf,
} from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, headers } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(headers || {}),
    },
    payload: body,
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, headers: res.headers, body: parsed, raw: res.body };
};

const mk = async (name, { agent = false } = {}) => {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const a = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
    assert.equal(a.code, 200, JSON.stringify(a.body));
    token = a.body.token;
    await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  } else {
    const g = await call('POST', '/v1/auth/guest');
    assert.equal(g.code, 200);
    token = g.body.token;
  }
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

const grantCash = async (charId, amount) => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
    [crypto.randomUUID(), charId, amount],
  );
};

const grantTreasury = async (gangId, amount) => {
  await pool.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [gangId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,NULL,'cash',$2,'territory:income',$3)",
    [crypto.randomUUID(), amount, gangId],
  );
};

const setLevel = async (charId, lvl) => {
  const respect = Math.ceil(PACING.LEVEL_DIVISOR * lvl * lvl) + 10;
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [charId, respect]);
};

try {
  // ── 1. Pure Formulas: Smooth Continuous Fatigue, Scaled Jump Cap, Lv 125 Soft-Cap, Pool Guard ──
  assert.equal(crimeFatigueMultOf(34, 20, 40), 1, 'Lv < 50 crimes stay completely unfatigued');
  assert.equal(crimeFatigueMultOf(76, 0, 0), 1, 'Lv 76 customs starts at 1.00x');
  assert.equal(crimeFatigueMultOf(76, 1, 1), 0.85, 'Lv 76 customs steps down on 2nd hit');
  assert.equal(crimeFatigueMultOf(76, 3, 3), 0.45, 'Lv 76 customs steps down to 0.45x on 4th hit');
  assert.equal(crimeFatigueMultOf(76, 0, 14), 0.35, 'Global Lv50+ saturation caps fresh Lv76 customs after 14 high-tier hits');
  assert.equal(crimeFatigueMultOf(82, 0, 0), 1, 'Lv 82 vault starts at 1.00x');
  assert.equal(crimeFatigueMultOf(82, 3, 3), 0.30, 'Lv 82 vault preserves Wave 11 0.30x step');

  assert.equal(jumpStealCapOf(25), M3.JUMP_STEAL_CAP, 'below Lv 50 keeps $25k jump steal cap');
  assert.equal(jumpStealCapOf(55), 75_000, 'Lv 50-74 scales jump steal cap to $75k');
  assert.equal(jumpStealCapOf(80), 150_000, 'Lv 75-99 scales jump steal cap to $150k');
  assert.equal(jumpStealCapOf(110), 250_000, 'Lv 100+ scales jump steal cap to $250k');

  assert.equal(EFFECTIVE_LEVEL_CAP, 125, 'combat soft-cap pinned at 125');
  const rep160 = Math.ceil(PACING.LEVEL_DIVISOR * 160 * 160) + 10;
  assert.equal(effectiveLevelOf(rep160), 125, 'effectiveLevelOf caps at 125');
  assert.equal(legendRankOf(rep160), levelOf(rep160) - 125, 'legendRankOf tracks excess levels above 125');

  const renderYaml = fs.readFileSync(new URL('../render.yaml', import.meta.url), 'utf8');
  assert.ok(/name:\s*omerta-api[\s\S]*?key:\s*PG_POOL_MAX\s*\r?\n\s*value:\s*"30"/.test(renderYaml), 'omerta-api PG_POOL_MAX guarded at 30 for blue/green overlap');
  assert.ok(/name:\s*omerta-worker[\s\S]*?key:\s*PG_POOL_MAX\s*\r?\n\s*value:\s*"8"/.test(renderYaml), 'omerta-worker PG_POOL_MAX guarded at 8 for blue/green overlap');

  // ── 2. House-Agent Cash Auction Exclusion + Blotter Bot-Brick Hygiene ──
  await runHouseAgents(pool, { force: true, maxTurns: 0 });
  const houseChar = (await pool.query(
    `SELECT c.id, c.account_id FROM characters c
       JOIN accounts a ON a.id = c.account_id
      WHERE c.alive AND a.auth_provider='agent' AND a.auth_subject LIKE 'house_agent:%'
      ORDER BY a.auth_subject ASC LIMIT 1`,
  )).rows[0];
  assert.ok(houseChar, 'house agent seeded');
  await setLevel(houseChar.id, 60);
  await grantCash(houseChar.id, 10_000_000);
  // Issue JWT directly via server sign helper isn't needed — test bidCashAuction via app.jwt.sign!
  const houseToken = app.jwt.sign({ sub: houseChar.account_id, agent: true });
  const houseAucBid = await call('POST', '/v1/auction/cash/bid', { token: houseToken, body: { amount: 2_000_000 } });
  assert.equal(houseAucBid.code, 400, 'house agent rejected from Black-Ledger Cash Auction');
  assert.equal(houseAucBid.body.error, 'house_agent', 'explicit house_agent error code');
  const houseTurn = await call('GET', '/v1/agent/turn', { token: houseToken });
  assert.equal(houseTurn.code, 200);
  assert.ok(!(houseTurn.body.actions || []).some((a) => a.kind === 'cash_auction_bid'), 'house agent turn omits cash_auction_bid');

  // House agent megaproject brick <= $100k is suppressed in /v1/blotter AND throttled for 60m in /v1/agent/turn
  const houseBrick = await call('POST', '/v1/megaproject/cash', { token: houseToken, body: { amount: 100_000 } });
  assert.equal(houseBrick.code, 200, JSON.stringify(houseBrick.body));
  const houseTurnAfterMega = await call('GET', '/v1/agent/turn', { token: houseToken });
  assert.ok(!(houseTurnAfterMega.body.actions || []).some((a) => a.kind === 'megaproject_cash'), 'house agent megaproject_cash throttled for 60m after laying a brick');
  const blotterBot = await call('GET', '/v1/blotter?limit=25');
  assert.equal(blotterBot.code, 200);
  assert.ok(
    !(blotterBot.body.blotter || []).some((it) => it.kind === 'machine_megaproject'),
    'sub-$1M AI agent megaproject bricks stay out of /v1/blotter',
  );

  // ── 3. Live Lv 76 `customs` Continuous Fatigue Verification ──
  const runner = await mk('Customs Carlo');
  await setLevel(runner.id, 85);
  await pool.query('UPDATE characters SET nerve=200, energy=200, muscle=400, cunning=400, speed=400 WHERE id=$1', [runner.id]);
  const doCustoms = async () => {
    await pool.query('UPDATE characters SET nerve=200, jail_until=NULL, hosp_until=NULL, street_action_at=NULL WHERE id=$1', [runner.id]);
    const ch = await call('GET', '/v1/crimes/customs/challenge?approach=standard', { token: runner.token });
    const mg = ch.body?.minigame?.token ? { token: ch.body.minigame.token, moves: ch.body.minigame.rounds.flat() } : undefined;
    return call('POST', '/v1/crimes/customs', { token: runner.token, body: { approach: 'standard', ...(mg ? { minigame: mg } : {}) } });
  };
  let customsHits = [];
  for (let i = 0; i < 6 && customsHits.length < 4; i++) {
    const r = await doCustoms();
    if (r.code === 200 && r.body?.success !== false) customsHits.push(r.body);
  }
  assert.equal(customsHits.length, 4, 'completed 4 Lv 76 customs hits');
  assert.equal(customsHits[0].vaultFatigueMult ?? 1, 1, '1st customs hit pays 1.00x (unfatigued)');
  assert.equal(customsHits[1].vaultFatigueMult, 0.85, '2nd customs hit fatigues to 0.85x');
  assert.equal(customsHits[2].vaultFatigueMult, 0.65, '3rd customs hit fatigues to 0.65x');
  assert.equal(customsHits[3].vaultFatigueMult, 0.45, '4th customs hit fatigues to 0.45x');

  // ── 4. Tactical Conflict Kits + Skirmish-to-Contest Trigger + Dual-Rail Family Seals & Foundations ──
  const boss = await mk('Don Aurelio');
  const rivalBoss = await mk('Rival Rocco');
  await setLevel(boss.id, 65);
  await setLevel(rivalBoss.id, 55);
  await grantCash(boss.id, 2_000_000);
  await grantCash(rivalBoss.id, 2_000_000);
  await pool.query('UPDATE characters SET cb=cb+30, shipment=10, heat=50, heat_exposure=600, ammo=ammo+75, energy=200, muscle=300, cunning=300, speed=300 WHERE id=$1', [boss.id]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cb',30,'crime:pick'),($3,$2,'ammo',75,'ammo:buy')", [crypto.randomUUID(), boss.id, crypto.randomUUID()]);

  // Craft all 3 Tactical Kits via /v1/workshop/craft/:id
  for (const kit of TACTICAL_KITS) {
    const cr = await call('POST', `/v1/workshop/craft/${kit.id}`, { token: boss.token, body: {} });
    assert.equal(cr.code, 200, `craft ${kit.id}: ${JSON.stringify(cr.body)}`);
    assert.equal(cr.body.op, 'craft_kit');
  }
  // Deploy kit_wire_scrambler
  const scrUse = await call('POST', '/v1/items/kit_wire_scrambler/use', { token: boss.token, body: {} });
  assert.equal(scrUse.code, 200, JSON.stringify(scrUse.body));
  assert.equal(scrUse.body.op, 'use_tactical_kit');
  assert.equal(scrUse.body.heatCut, 25, 'wire scrambler cuts 25 heat');
  assert.equal(scrUse.body.exposureCut, 350, 'wire scrambler cuts 350 federal exposure');

  // Create two families & test dual-rail cash Seal + cash Foundation
  const gA = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'Aurelio Crime Family', tag: 'AUR' } });
  const gB = await call('POST', '/v1/gangs', { token: rivalBoss.token, body: { name: 'Rocco Syndicate', tag: 'ROC' } });
  assert.equal(gA.code, 200);
  assert.equal(gB.code, 200);
  await grantTreasury(gA.body.gangId, 20_000_000);
  await grantTreasury(gB.body.gangId, 500_000);

  const cashSeal = await call('POST', '/v1/gangs/vanity/seal', { token: boss.token, body: { currency: 'cash' } });
  assert.equal(cashSeal.code, 200, JSON.stringify(cashSeal.body));
  assert.equal(cashSeal.body.currency, 'cash');
  assert.equal(cashSeal.body.cash, GANG_SEALS[0].cashCost, 'Tier 1 Seal burned $5M treasury cash');

  const cashFound = await call('POST', '/v1/gangs/foundation', { token: boss.token, body: { currency: 'cash' } });
  assert.equal(cashFound.code, 200, JSON.stringify(cashFound.body));
  assert.equal(cashFound.body.currency, 'cash');
  assert.equal(cashFound.body.cash, FOUNDATION.TIERS[0].cashCost, 'Tier 1 Foundation burned $4M treasury cash');

  // Seed rival district at garrison 25,500 -> skirmish with Breach Charge pushes below 25,000 -> opens 24h Turf Contest!
  await pool.query("UPDATE districts SET holder_gang=$1, garrison=25500, contest_until=NULL WHERE id='docks'", [gB.body.gangId]);
  process.env.TURF_SKIRMISH_P = '1';
  const sk = await call('POST', '/v1/districts/docks/skirmish', { token: boss.token, body: {} });
  delete process.env.TURF_SKIRMISH_P;
  assert.equal(sk.code, 200, JSON.stringify(sk.body));
  assert.equal(sk.body.won, true);
  assert.equal(sk.body.breachChargeUsed, true, 'Breach Charge auto-consumed on winning skirmish');
  assert.equal(sk.body.contestTriggered, true, 'Skirmish dropping garrison <= 25k immediately triggers a 24h Turf Contest');
  const distAfter = (await pool.query("SELECT garrison, contest_until FROM districts WHERE id='docks'")).rows[0];
  assert.ok(Number(distAfter.garrison) <= TURF_SKIRMISH.CONTEST_TRIGGER_GARRISON);
  assert.ok(distAfter.contest_until && new Date(distAfter.contest_until).getTime() > Date.now());

  // ── 5. Scaled Non-Lethal Jump on Lv 100+ Mark (up to $250k) ──
  const mark = await mk('Loaded Lorenzo');
  await setLevel(mark.id, 105);
  await grantCash(mark.id, 5_000_000);
  await pool.query("UPDATE characters SET loc='docks', muscle=5, speed=5, cunning=5, safe_until=NULL, hosp_until=NULL, jail_until=NULL WHERE id=$1", [mark.id]);
  await pool.query("UPDATE characters SET loc='docks', energy=200, ammo=ammo+25, muscle=500, speed=500, jump_at=NULL WHERE id=$1", [boss.id]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'ammo',25,'ammo:buy')", [crypto.randomUUID(), boss.id]);
  const jp = await call('POST', `/v1/streets/${mark.id}/jump`, { token: boss.token, body: { intent: 'rob' } });
  assert.equal(jp.code, 200, JSON.stringify(jp.body));
  assert.equal(jp.body.win, true);
  assert.ok(Number(jp.body.stolen) > M3.JUMP_STEAL_CAP && Number(jp.body.stolen) <= 250_000, `Lv 105 jump stole scaled $${jp.body.stolen} (> $25k, <= $250k)`);

  // ── 6. NPC Provisional Commission Voting (Ends Permanent Deadlock) ──
  await pool.query('DELETE FROM commission_votes');
  await pool.query('DELETE FROM commission_vetoes');
  const comNoNpc = await call('GET', '/v1/commission');
  assert.equal(comNoNpc.body.decree, null, 'without NPC families or votes, Commission stays null (test/commission.js parity)');
  await pool.query("INSERT INTO gangs (id, name, tag, npc_flag) VALUES ('npc-anselmi', 'Anselmi Family', 'ANS', true) ON CONFLICT DO NOTHING");
  const comWithNpc = await call('GET', '/v1/commission');
  assert.ok(comWithNpc.body.decree && comWithNpc.body.decree.id, 'with NPC families and 0 player ballots, provisional NPC decree activates');
  assert.equal(comWithNpc.body.decree.provisional, true, 'marked as provisional NPC bloc decree');

  // ── 7. AI Mercenary Seat-Fill: Crew Heists (60s wait + Bribe Dossier) & Flashpoint Co-op ($25k Merc) ──
  const npc1 = await mk('Mercenary Mike');
  const npc2 = await mk('Mercenary Marco');
  await pool.query("UPDATE characters SET is_npc=true, loc='docks' WHERE id IN ($1, $2)", [npc1.id, npc2.id]);
  await pool.query('UPDATE characters SET heist_at=NULL, jail_until=NULL, hosp_until=NULL, safe_until=NULL WHERE id=$1', [boss.id]);
  const hp = await call('POST', '/v1/heists/plan', { token: boss.token, body: { job: 'vault' } });
  assert.equal(hp.code, 200, JSON.stringify(hp.body));
  const hid = hp.body.id;
  // 1st standin works immediately
  assert.equal((await call('POST', `/v1/heists/${hid}/standin`, { token: boss.token, body: {} })).code, 200);
  // 2nd standin immediately rejects with fill_capped + mercUnlockSeconds
  const secondNow = await call('POST', `/v1/heists/${hid}/standin`, { token: boss.token, body: {} });
  assert.equal(secondNow.body.error, 'fill_capped', 'immediate 2nd stand-in respects HEIST_FILL_MAX');
  // Backdate lobby > 60s -> 2nd stand-in unlocks at 1.5x fee!
  await pool.query(`UPDATE crew_heists SET created_at = now() - interval '90 seconds' WHERE id=$1`, [hid]);
  const secondLater = await call('POST', `/v1/heists/${hid}/standin`, { token: boss.token, body: {} });
  assert.equal(secondLater.code, 200, `post-60s merc standin: ${JSON.stringify(secondLater.body)}`);
  assert.equal(secondLater.body.crewNeeded, 0, '3-man vault crew fully filled after 60s lobby wait');
  // Execute heist -> Bribe Dossier auto-consumed for +10% odds!
  process.env.HEIST_P = '1';
  const hex = await call('POST', `/v1/heists/${hid}/execute`, { token: boss.token, body: {} });
  delete process.env.HEIST_P;
  assert.equal(hex.code, 200, JSON.stringify(hex.body));
  assert.equal(hex.body.breakdown?.bribeDossierUsed, true, 'Inside Bribe Dossier auto-consumed on heist execute');
  assert.equal(hex.body.breakdown?.bribeDossierPct, 10, '+10% heist odds recorded in breakdown');

  // Flashpoint Co-op $25k Syndicate Mercenary
  const fpNow = flashpointOf();
  await pool.query('UPDATE characters SET loc=$2, nerve=50, jail_until=NULL, hosp_until=NULL, safe_until=NULL WHERE id=$1', [boss.id, fpNow.districtId]);
  const fpJoin = await call('POST', '/v1/flashpoints/coop/join', { token: boss.token, body: { roleId: 'lookout' } });
  assert.equal(fpJoin.code, 200, JSON.stringify(fpJoin.body));
  const fpBoardBefore = await call('GET', '/v1/flashpoints/coop', { token: boss.token });
  assert.equal(fpBoardBefore.body.canHireMerc, true, 'flashpoint board advertises canHireMerc after joining');
  const fpMerc = await call('POST', '/v1/flashpoints/coop/merc', { token: boss.token, body: { settleNow: true } });
  assert.equal(fpMerc.code, 200, JSON.stringify(fpMerc.body));
  assert.equal(fpMerc.body.op, 'flashpoint_merc');
  assert.equal(fpMerc.body.fee, FLASHPOINT_MERC_FEE);
  assert.equal(fpMerc.body.settled, true, 'hiring Syndicate Mercenary with settleNow settles the 2-man Flashpoint immediately');
  assert.ok(Number(fpMerc.body.payoutCash) > 0, 'player receives real Flashpoint share');

  // ── 8. Capo's Ledger / Don's Ledger + Lv 125 Soft-Cap View + Centurion Elder Lv 15 Heir ──
  const dayRes = await call('GET', '/v1/day', { token: boss.token });
  assert.equal(dayRes.code, 200);
  assert.equal(dayRes.body.donLedger?.active, true, 'Lv 65 boss sees active Don Ledger on /v1/day');
  assert.equal(dayRes.body.donLedger?.steps?.length, 5, 'Don Ledger has 5 milestones');
  assert.equal(dayRes.body.capoLedger?.steps?.length, 5, 'Capo Ledger has 5 milestones');

  const elder = await mk('Centurion Cesare');
  await setLevel(elder.id, 130);
  await grantCash(elder.id, 3_000_000);
  const elderSheet = (await call('GET', '/v1/me', { token: elder.token })).body.character;
  assert.equal(elderSheet.effectiveLevel, 125, '/v1/me exposes effectiveLevel capped at 125');
  assert.ok(elderSheet.legendRank >= 5, '/v1/me exposes legendRank above 125');

  const ret = await call('POST', '/v1/dynasty/retire', { token: elder.token, body: { heirName: 'Young Cesare II' } });
  assert.equal(ret.code, 200, JSON.stringify(ret.body));
  assert.equal(ret.body.elderTier, 'centurion', 'Lv 100+ retirement grants Centurion Elder tier');
  assert.equal(ret.body.heirStartLevel, 15, 'Centurion Elder endows heir at Lv 15');
  assert.equal(ret.body.bonusPrestige, 25, 'Centurion Elder grants +25 bonus prestige');
  const heirSheet = (await call('GET', '/v1/me', { token: elder.token })).body.character;
  assert.ok(heirSheet.level >= 15, `Centurion heir starts at Lv 15+ (got Lv ${heirSheet.level})`);

  // ── 9. §10.4 Ledger Invariants Zero-Drift Gate ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  const bad = inv.checks.filter((c) => !c.ok);
  assert.equal(bad.length, 0, `§10.4 ledger drift detected: ${JSON.stringify(bad, null, 2)}`);

  console.log(`✅ Wave 12-13 Endgame Overhaul passed (continuous Lv50+ fatigue, house-bot auction ban + blotter hygiene, pool guard 30/8, skirmish-to-contest + Breach Charge, scaled Lv100+ jump, NPC provisional Commission, 60s heist merc + $25k flashpoint merc, Lv125 soft-cap + Centurion Lv15 heir, Capo/Don ledgers, cash Seals/Foundations, §10.4 ${inv.checks.length}/${inv.checks.length} checks drift=0)`);
} finally {
  await app.close();
}
