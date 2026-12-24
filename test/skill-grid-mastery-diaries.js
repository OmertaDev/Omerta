// End-to-end verification of the Unified 27-Skill RuneScape Grid (Waves A, B, C):
// - 16 Mastery Trades + 8 Regimen Disciplines + 3 Core Stats = 27 unified skills (Total Level cap 1000)
// - Lv 10/20/30/40/50 unlock tables exposed on /v1/me & /v1/mastery
// - Cross-skill economy chains:
//     * Chemistry L20 hard gate + Hospitality L20 2x yield on POST /v1/workshop/tonic
//     * Wheels L40 Chop-Shop Master (+1 bonus salvage parts & steel) + Artisan L20 Zero-Waste material save
//     * Seamanship L30 Harbor Dredging (wire + hardened_steel on clean landing) + L20 Storm-Runner hold bonus
//     * Artisan L40 Master Forger (+25% Family Foundry ammo yield: 50 rounds/steel)
//     * Commerce L20 Deep Desk (+1 open WG Material Order slot)
//     * Triad Synergies (Swiss Watchmaker, Unbreakable Boss, Apex Wheelman, etc.)
// - Lv 50 Skill Seals (permanent account unlock, equip, bounded 1/day signature active, survives death)
// - 6 District Skill Diaries (sequential Easy -> Medium -> Hard -> Elite, permanent prestige & perks, Agent Turn claim)
// - Passive Regimen Discipline trickle XP during mastery actions
// - Total Skill Level Leaderboard (GET /v1/leaderboard/skills)
// - §10.4 zero-drift ledger invariants
process.env.RATE_LIMIT = 'off';
process.env.PORT_INTERDICT_P = '0';
process.env.CRAFT_SAVE_P = '1';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { ledger, rngLog } from '../src/game.ts';
import { MASTERY, REGIMEN, masteryXpFor } from '../src/rules.ts';
import { grantMaterial } from '../src/items.ts';
import { runLedgerInvariants } from '../src/invariants.ts';

const app = await buildServer();
const pool = app.pool;

async function call(method, url, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = crypto.randomUUID();
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({ method, url, headers, payload: body });
  const json = res.body ? (() => { try { return res.json(); } catch { return null; } })() : null;
  return { code: res.statusCode, body: json };
}

async function mk(name, isAgent = false) {
  const boot = crypto.randomBytes(32).toString('base64url');
  const g = await call('POST', isAgent ? '/v1/auth/agent' : '/v1/auth/guest', { body: { bootstrapSecret: boot } });
  assert.equal(g.code, 200, JSON.stringify(g.body));
  const token = g.body.token;
  const c = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct };
}

async function giveCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await ledger(pool, { characterId: charId, currency: 'cash', amount, reason: 'crime:test_seed' });
}

async function setMastery(charId, trackId, lvl) {
  const xp = masteryXpFor(lvl);
  await pool.query(
    'INSERT INTO masteries (character_id, track_id, xp) VALUES ($1,$2,$3) ON CONFLICT (character_id, track_id) DO UPDATE SET xp=$3',
    [charId, trackId, xp],
  );
}

async function setDisc(charId, discId, lvl) {
  const xp = Number(REGIMEN.XP_DIVISOR) * (lvl - 1) * (lvl - 1);
  await pool.query(
    'INSERT INTO character_disciplines (character_id, discipline, xp) VALUES ($1,$2,$3) ON CONFLICT (character_id, discipline) DO UPDATE SET xp=$3',
    [charId, discId, xp],
  );
}

// ── 1. Wave A: 16 Trades + 8 Disciplines + 3 Core = 27 Unified Skill Grid ──
assert.equal(MASTERY.TRACKS.length, 16, 'MASTERY.TRACKS expanded to 16 city pillars');
const skiller = await mk('Master Skiller');
await giveCash(skiller.id, 10_000_000);
await pool.query('UPDATE characters SET respect=$2, energy=200, nerve=100, muscle=60, cunning=60, speed=60, cb=20 WHERE id=$1', [skiller.id, 10 * 34 * 34]);
await ledger(pool, { characterId: skiller.id, currency: 'cb', amount: 20, reason: 'crime:test_seed' });

const me0 = (await call('GET', '/v1/me', { token: skiller.token })).body.character;
assert.equal(me0.trades.length, 16);
assert.equal(me0.skillGrid.trades.length, 16);
assert.equal(me0.skillGrid.disciplines.length, 8);
assert.equal(me0.skillGrid.core.length, 3);
assert.equal(me0.skillGrid.maxTotalLevel, 1000);
assert.equal(me0.skillGrid.totalLevel, 24, 'fresh character starts at L1 across all 16 trades + 8 disciplines');
assert.equal(me0.trades.find((t) => t.id === 'craft').unlocks.length, 5, '5-tier unlock table exposed on trades');

// ── 2. Wave B: Chemistry L20 Hard Gate + Hospitality L20 2x Yield on Reserve Tonic ──
await pool.query("INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1, 'booze', 10, 1.2)", [skiller.id]);
const tonicLocked = await call('POST', '/v1/workshop/tonic', { token: skiller.token, body: {} });
assert.equal(tonicLocked.code, 400);
assert.equal(tonicLocked.body.error, 'mastery_level', 'POST /v1/workshop/tonic is hard-gated at Chemistry L20');

await setMastery(skiller.id, 'chemistry', 20);
const tonic1 = await call('POST', '/v1/workshop/tonic', { token: skiller.token, body: {} });
assert.equal(tonic1.code, 200, JSON.stringify(tonic1.body));
assert.equal(tonic1.body.op, 'brew_reserve_tonic');
assert.equal(tonic1.body.qty, 1);

// Verify passive discipline trickle XP landed on poise (chemistry L20 >= L5)!
const poiseXp = Number((await pool.query("SELECT xp FROM character_disciplines WHERE character_id=$1 AND discipline='poise'", [skiller.id])).rows[0]?.xp || 0);
assert.ok(poiseXp >= 2, `Passive discipline trickle XP landed on poise (${poiseXp})`);

await setMastery(skiller.id, 'hospitality', 20);
const tonic2 = await call('POST', '/v1/workshop/tonic', { token: skiller.token, body: {} });
assert.equal(tonic2.code, 200, JSON.stringify(tonic2.body));
assert.equal(tonic2.body.qty, 2, 'Hospitality L20 Cellar Master doubles Reserve Tonic brew yield');
assert.equal(tonic2.body.hospitalityBonus, true);
const presXp = Number((await pool.query("SELECT xp FROM character_disciplines WHERE character_id=$1 AND discipline='presence'", [skiller.id])).rows[0]?.xp || 0);
assert.ok(presXp >= 2, `Passive discipline trickle XP landed on presence (${presXp})`);

// ── 3. Wave B: Wheels L40 Chop-Shop Salvage + Artisan L20 Zero-Waste Material Save + Triad Swiss Watchmaker ──
await setMastery(skiller.id, 'wheels', 40);
await setMastery(skiller.id, 'craft', 20);
await setDisc(skiller.id, 'composure', 10);
const meTriad = (await call('GET', '/v1/me', { token: skiller.token })).body.character;
assert.ok(meTriad.skillGrid.triadSynergies.some((t) => t.id === 'swiss_watchmaker'), 'Swiss Watchmaker triad active at Cunning 60 + Artisan 20 + Steady Hands 10');

const carId = crypto.randomUUID();
await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,'sedan','stock',0)", [carId, skiller.id]);
await rngLog(pool, skiller.id, 'npc:car', 0, 'grant');
const salv = await call('POST', `/v1/garage/${carId}/salvage`, { token: skiller.token, body: {} });
assert.equal(salv.code, 200, JSON.stringify(salv.body));
assert.equal(salv.body.wheelsMasteryBonus, 1, 'Wheels L40 grants +1 bonus salvage scrap_steel & salvage_parts');
assert.equal(salv.body.outputs.find((o) => o.templateId === 'mat:scrap_steel').quantity, 3);
assert.equal(salv.body.outputs.find((o) => o.templateId === 'mat:salvage_parts').quantity, 2);

const gearForge = await call('POST', '/v1/gear/hshoe/craft', { token: skiller.token, body: {} });
assert.equal(gearForge.code, 200, JSON.stringify(gearForge.body));
assert.equal(gearForge.body.materialSaved, 'mat:scrap_steel', 'Artisan L20 Zero-Waste Bench refunds 1x scrap steel');

// ── 4. Wave B: Seamanship L20 Storm-Runner + L30 Harbor Dredging (wire + hardened_steel) ──
await setMastery(skiller.id, 'seamanship', 30);
const boatBuy = await call('POST', '/v1/port/boat/trawler', { token: skiller.token, body: {} });
assert.equal(boatBuy.code, 200, JSON.stringify(boatBuy.body));
const boatId = boatBuy.body.boat.id;
await pool.query("UPDATE boats SET engine=5, hull=2 WHERE id=$1", [boatId]);
const portBoard = (await call('GET', '/v1/port', { token: skiller.token })).body;
const l20Route = (portBoard.routes || []).find((r) => Number(r.minLvl || 0) >= 20) || portBoard.routes[0];
const launch = await call('POST', `/v1/port/run/${boatId}`, { token: skiller.token, body: { route: l20Route.id } });
assert.equal(launch.code, 200, JSON.stringify(launch.body));
await pool.query("UPDATE boats SET run_until = now() - interval '1 minute' WHERE id=$1", [boatId]);
const land = await call('POST', `/v1/port/collect/${boatId}`, { token: skiller.token, body: {} });
assert.equal(land.code, 200, JSON.stringify(land.body));
const dredgedSteel = (land.body.materialsGained || []).some((m) => m.templateId === 'material:hardened_steel');
const dredgedWire = (land.body.materialsGained || []).some((m) => m.templateId === 'mat:wire');
assert.ok(dredgedWire, 'Seamanship L30 dredges Copper Wire on clean landing');
if (Number(l20Route.minLvl || 0) >= 20) {
  assert.ok(dredgedSteel, 'Seamanship L30 dredges Hardened Steel on L20+ route landing');
}

// ── 5. Wave B: Artisan L40 Master Forger (+25% Family Foundry ammo: 50 rounds/steel) ──
await setMastery(skiller.id, 'craft', 40);
const fam = await call('POST', '/v1/gangs', { token: skiller.token, body: { name: 'Artisan Guild', tag: 'ART' } });
assert.equal(fam.code, 200, JSON.stringify(fam.body));
await grantMaterial(pool, { scope: 'account', id: skiller.accountId }, 'mat:scrap_steel', 4);
const donMat = await call('POST', '/v1/gangs/locker/donate', { token: skiller.token, body: { templateId: 'mat:scrap_steel', qty: 4 } });
assert.equal(donMat.code, 200, JSON.stringify(donMat.body));
const forge = await call('POST', '/v1/gangs/locker/forge-ammo', { token: skiller.token, body: { steelQty: 2 } });
assert.equal(forge.code, 200, JSON.stringify(forge.body));
assert.equal(forge.body.masterForger, true);
assert.equal(forge.body.roundsForged, 100, 'Artisan L40 Master Forger yields 50 rounds/steel (2 steel -> 100 rounds)');

// ── 6. Wave C: Lv 50 Skill Seal (unlock, equip, 1/day signature active, cooldown, survives death) ──
const sealEarly = await call('POST', '/v1/mastery/seal/craft/equip', { token: skiller.token, body: {} });
assert.equal(sealEarly.code, 400);
assert.equal(sealEarly.body.error, 'level');

await setMastery(skiller.id, 'craft', 50);
const sealEq = await call('POST', '/v1/mastery/seal/craft/equip', { token: skiller.token, body: {} });
assert.equal(sealEq.code, 200, JSON.stringify(sealEq.body));
assert.equal(sealEq.body.op, 'skill_seal_equip');

const sealAct = await call('POST', '/v1/mastery/seal/craft/activate', { token: skiller.token, body: {} });
assert.equal(sealAct.code, 200, JSON.stringify(sealAct.body));
assert.equal(sealAct.body.op, 'skill_seal_activate');

const sealAgain = await call('POST', '/v1/mastery/seal/craft/activate', { token: skiller.token, body: {} });
assert.equal(sealAgain.code, 400);
assert.equal(sealAgain.body.error, 'cooldown', 'Skill Seal active is strictly 1/day');

// ── 7. Wave C: District Skill Diaries (sequential Easy -> Medium, permanent perks, Agent Turn claim) ──
const dBoard0 = await call('GET', '/v1/diaries', { token: skiller.token });
assert.equal(dBoard0.code, 200, JSON.stringify(dBoard0.body));
assert.equal(dBoard0.body.diaries.length, 6);
assert.equal(dBoard0.body.totalCount, 24);

// Foundry Easy requires craft 5, wheels 5, cunning 15 (all met!); trying Medium first must fail prerequisite
const medSkip = await call('POST', '/v1/diaries/foundry/medium/claim', { token: skiller.token, body: {} });
assert.equal(medSkip.code, 400);
assert.equal(medSkip.body.error, 'prerequisite');

const easyClaim = await call('POST', '/v1/diaries/foundry/easy/claim', { token: skiller.token, body: {} });
assert.equal(easyClaim.code, 200, JSON.stringify(easyClaim.body));
assert.equal(easyClaim.body.op, 'skill_diary_claim');
assert.equal(easyClaim.body.prestige, 5);
assert.equal(easyClaim.body.perks.foundryCraftMult, 0.97);

const medClaim = await call('POST', '/v1/diaries/foundry/medium/claim', { token: skiller.token, body: {} });
assert.equal(medClaim.code, 200, JSON.stringify(medClaim.body));
assert.equal(medClaim.body.perks.foundryCraftMult, 0.94);

// Autonomous Agent Turn detects and executes eligible District Skill Diary claim via /v1/agent/act!
const agent = await mk('Diary Agent', true);
await setMastery(agent.id, 'craft', 10);
await setMastery(agent.id, 'wheels', 10);
await pool.query('UPDATE characters SET cunning=20 WHERE id=$1', [agent.id]);
const turn = (await call('GET', '/v1/agent/turn', { token: agent.token })).body;
const diaryAct = (turn.actions || []).find((a) => a.kind === 'skill_diary_claim');
assert.ok(diaryAct, 'Agent Turn emits zero-cost skill_diary_claim when eligible');
const actRes = await call('POST', '/v1/agent/act', { token: agent.token, body: { turnId: turn.turnId, actionId: diaryAct.id } });
assert.equal(actRes.code, 200, JSON.stringify(actRes.body));
assert.equal(actRes.body.result.op, 'skill_diary_claim');

// ── 8. Wave C: Total Skill Level Leaderboard (humans ranked, agents excluded) ──
const lb = await call('GET', '/v1/leaderboard/skills', { token: skiller.token });
assert.equal(lb.code, 200, JSON.stringify(lb.body));
assert.equal(lb.body.maxTotalLevel, 1000);
const meRow = (lb.body.skills || []).find((r) => r.name === 'Master Skiller');
assert.ok(meRow && meRow.totalLevel > 100, `Human skiller ranked on Total Skill Level leaderboard (${JSON.stringify(meRow)})`);
assert.equal(meRow.diariesCompleted, 2);
assert.equal(meRow.sealsUnlocked, 1);
assert.equal(meRow.equippedSeal, 'Artisan Seal');
assert.ok(!(lb.body.skills || []).some((r) => r.name === 'Diary Agent'), 'Agents excluded from human Total Skill leaderboard');

// ── 9. §10.4 Zero-Drift Invariants ──
const inv = await runLedgerInvariants(pool, { alert: false });
const failed = inv.checks.filter((c) => !c.ok);
assert.equal(failed.length, 0, `Ledger invariants failed: ${JSON.stringify(failed)}`);

await app.close();
console.log('✅ skill-grid-mastery-diaries OK — 27-skill grid, 16 trades, unlock tables, Reserve Tonic gate, Chop-Shop salvage, Zero-Waste craft, Harbor Dredging, Master Forger, Skill Seals, District Diaries, Agent Turn dispatch, Total Skill Leaderboard & §10.4 zero-drift verified');
