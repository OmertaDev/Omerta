// End-to-end verification of Wave 6 Cohesiveness & Unification:
// 1. UI consolidation (TAB_GROUPS dedup, smoother TAB_CHAPTER, Start Here digest dedup,
//    persistent HUD District Strip, click-to-train 27-Skill Grid, Talents & Actives naming).
// 2. Unified Trading Floor & Hot Loot -> WorldGraph bulk salvage + Artisan Trade XP.
// 3. Loan default -> Wet Work collection bounty (POST /v1/loans/:id/bounty), City Wire lines & Trade XP.
// 4. Ring Poker -> Neon Mile controlling Family 15% rake turf cut, gambling Trade XP & City Wire.
// 5. Estate <-> Street Deed Compound Synergy (extra room slots, longer prep buffs, boosted corner take)
//    + unified Empire Roll-Up on GET /v1/business.
// 6. WorldGraph 27-Skill Grid mystery check alternatives + Tradecraft XP + unified District Standing
//    (GET /v1/city/standing & GET /v1/map) + §10.4 zero-drift ledger invariants.
process.env.RATE_LIMIT = 'off';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildServer } from './server-fixture.js';
import { ledger } from '../src/game.ts';
import { grantHotLootItem } from '../src/hotloot.ts';
import { cityWireLine } from '../src/citywire.ts';
import { computeCompoundSynergy } from '../src/estate.ts';
import { SKILL_GRID_ALTERNATIVES, satisfiesMysterySkill } from '../src/worldgraph.ts';
import { masteryXpFor, HOT_LOOT_CATALOG } from '../src/rules.ts';
import { runLedgerInvariants } from '../src/invariants.ts';

const uiSandbox = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../public/ui-hubs.js', import.meta.url), 'utf8'), uiSandbox);
const uiHubs = uiSandbox.window.OmertaUiHubs;

const uxSandbox = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../public/ux-interconnect.js', import.meta.url), 'utf8'), uxSandbox);
const uxInterconnect = uxSandbox.window.OmertaInterconnect;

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
  return { code: res.statusCode, body: json, raw: res.body, headers: res.headers };
}

async function mk(name) {
  const g = await call('POST', '/v1/auth/guest');
  assert.equal(g.code, 200, `guest auth failed: ${g.raw}`);
  const token = g.body.token;
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create char failed: ${cr.raw}`);
  const me = await call('GET', '/v1/me', { token });
  assert.equal(me.code, 200);
  const chRow = (await pool.query('SELECT id, account_id FROM characters WHERE id=$1', [me.body.character.id])).rows[0];
  return { token, id: chRow.id, accountId: chRow.account_id, name };
}

async function fundCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await ledger(pool, { characterId: charId, currency: 'cash', amount, reason: 'mission:test' });
}

try {
  // ── 1. UI Consolidation, Click-to-Train 27-Skill Grid, & Wire Feed Helpers ────────────────────
  assert.ok(uiHubs.HUB_BARS.empire && uiHubs.HUB_BARS.citymap && uiHubs.HUB_BARS.fieldwork && uiHubs.HUB_BARS.market,
    'ui-hubs exposes consolidated hub bars for empire, citymap, fieldwork, and market');
  const distStrip = uiHubs.renderDistrictHudStrip(
    { loc: 'neon', districtSignals: { racketAura: { active: true, name: 'Numbers', tier: 2, effect: '+10% luck' }, pulses: [] } },
    { districts: [{ id: 'neon', name: 'Neon Mile', perk: 'High-stakes nightlife' }] },
  );
  assert.match(distStrip, /Neon Mile/, 'District HUD strip renders active district name');
  assert.match(distStrip, /data-go-tab="map"/, 'District HUD strip links to Map & Standing');

  const rollupHtml = uiHubs.renderEmpireRollupCard({
    frontsCount: 2, frontsPending: 4500, frontsUpkeepOwed: 500, frontsCold: 0,
    racketsCount: 1, kitchenReadyBatches: 1, kitchenActiveBatches: 0,
    speakeasyOwned: 1, speakeasyPending: 800, deedOwned: 1, deedCornerPending: 1200,
    totalPendingCash: 6500, hasActionablePassive: true,
  });
  assert.match(rollupHtml, /POST \/v1\/day\/collect-all/, 'Empire roll-up wires 1-click Collect All Passive');
  assert.match(rollupHtml, /4,500/, 'Empire roll-up displays pending front income');

  const synHtml = uiHubs.renderCompoundSynergyCard({ active: true, summary: 'Compound Synergy active: +6 Deed room slots.' }, 'estate');
  assert.match(synHtml, /LINKED/, 'Compound synergy card marks active link');
  assert.match(synHtml, /data-go-tab="deeds"/, 'Estate synergy card links directly to Street Deeds');

  const gridHtml = uxInterconnect.renderSkillGrid(
    { name: 'Test Capo', refCode: 'TEST' },
    {
      tracks: [],
      skillGrid: {
        totalLevel: 50, maxTotalLevel: 1000, combatRating: 25,
        core: [{ id: 'muscle', name: 'Muscle', lvl: 10 }],
        trades: [{ id: 'craft', name: 'Artisan', lvl: 5, max: 50, xp: 300, pct: 20, unlocks: [] }],
        disciplines: [{ id: 'iron', name: 'Iron', lvl: 2, max: 25, pct: 10, desc: 'Lift' }],
        triadSynergies: [],
      },
    },
    { diaries: [] },
  );
  assert.match(gridHtml, /data-go-tab="garage"/, '27-Skill Grid Artisan cell links straight to Garage to train');
  assert.match(gridHtml, /Train →/, '27-Skill Grid cells expose click-to-train button');

  const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(!/['"]Earners['"],\s*\[[^\]]*['"]business['"]/.test(indexHtml), 'Duplicate business tab removed from Earners TAB_GROUPS');
  assert.match(indexHtml, /id="hud-district-strip"/, 'Persistent District HUD strip mounted in header status-strips');
  assert.match(indexHtml, /!firstJobBeat && !showDigestCard \? paperCard/, 'Duplicate WHILE YOU WERE GONE card suppressed when While You Were Out renders');
  assert.match(indexHtml, /Talents &amp; Actives/, 'Skill tree heading disambiguated to Talents & Actives');

  // Verify new City Wire + feedText formatters
  assert.match(cityWireLine({ type: 'loan_bounty', by: 'Sal', on: 'Rico', amount: 2500, kind: 'kill' }) || '', /Wet Work/, 'cityWireLine formats loan_bounty');
  assert.match(cityWireLine({ type: 'ring_big_pot', winner: 'Nina', pot: 12000 }) || '', /Ring Poker/, 'cityWireLine formats ring_big_pot');
  assert.match(cityWireLine({ type: 'gp_result', winner: 'Vince', pool: 25000 }) || '', /Grand Prix/, 'cityWireLine formats gp_result');
  assert.match(cityWireLine({ type: 'stakes_result', winner: 'Midnight', pool: 15000 }) || '', /Stakes/, 'cityWireLine formats stakes_result');
  assert.match(uiHubs.feedText({ type: 'loan_bounty', by: 'Sal', on: 'Rico', amount: 2500, kind: 'kill' }), /Wet Work/, 'feedText formats loan_bounty');
  assert.match(uiHubs.feedText({ type: 'ring_big_pot', winner: 'Nina', pot: 12000 }), /Ring Poker/, 'feedText formats ring_big_pot');

  // ── 2. Hot Loot Bulk Salvage -> WorldGraph Materials + Artisan Trade XP ───────────────────────
  const salvager = await mk('Salvage Vinny');
  const commonDef = HOT_LOOT_CATALOG.find((i) => i.tier === 'common' && i.kind === 'gear');
  const rareDef = HOT_LOOT_CATALOG.find((i) => i.tier === 'rare' && i.kind === 'gear');
  assert.ok(commonDef && rareDef, 'Hot Loot catalog has common and rare gear');
  const c1 = await grantHotLootItem(pool, { id: salvager.id, account_id: salvager.accountId }, commonDef, { source: 'loud' });
  const c2 = await grantHotLootItem(pool, { id: salvager.id, account_id: salvager.accountId }, commonDef, { source: 'loud' });
  const r1 = await grantHotLootItem(pool, { id: salvager.id, account_id: salvager.accountId }, rareDef, { source: 'loud' });

  const bulkRes = await call('POST', '/v1/hot-loot/salvage-bulk', { token: salvager.token, body: { maxTier: 'common' } });
  assert.equal(bulkRes.code, 200, `bulk salvage failed: ${bulkRes.raw}`);
  assert.equal(bulkRes.body.count, 2, 'salvaged exactly 2 common items');
  assert.ok(bulkRes.body.salvagedIds.includes(c1.id) && bulkRes.body.salvagedIds.includes(c2.id), 'both common ids salvaged');
  assert.ok(!bulkRes.body.salvagedIds.includes(r1.id), 'rare item protected from common bulk salvage');
  assert.ok(bulkRes.body.materialsGained.length >= 1, 'bulk salvage granted WorldGraph materials');
  const craftMastery = (await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='craft'", [salvager.id])).rows[0];
  assert.ok(Number(craftMastery?.xp || 0) > 0, 'bulk salvage awarded Artisan (craft) Trade XP');

  // ── 3. Loan Default -> Wet Work Collection Bounty + Trade XP ──────────────────────────────────
  const shylock = await mk('Shylock Carmine');
  const debtor = await mk('Debtor Louie');
  await pool.query('UPDATE characters SET respect=4000 WHERE id IN ($1,$2)', [shylock.id, debtor.id]);
  await fundCash(shylock.id, 60000);
  await fundCash(debtor.id, 500);

  const offerRes = await call('POST', '/v1/loans', {
    token: shylock.token,
    body: { amount: 5000, rate: 0.2, hours: 12 },
  });
  assert.equal(offerRes.code, 200, `loan offer failed: ${offerRes.raw}`);
  const loanId = offerRes.body.id;

  const takeRes = await call('POST', `/v1/loans/${loanId}/take`, { token: debtor.token, body: {} });
  assert.equal(takeRes.code, 200, `loan take failed: ${takeRes.raw}`);
  // Drain debtor pocket so collection leaves an unpaid shortfall
  await pool.query('UPDATE characters SET cash=100, bank=0, bank_intransit=0 WHERE id=$1', [debtor.id]);
  await ledger(pool, { characterId: debtor.id, currency: 'cash', amount: -5900, reason: 'mission:test' });
  await pool.query("UPDATE loans SET due_at = now() - interval '1 hour' WHERE id=$1", [loanId]);

  const colRes = await call('POST', `/v1/loans/${loanId}/collect`, { token: shylock.token, body: {} });
  assert.equal(colRes.code, 200, `loan collect failed: ${colRes.raw}`);
  assert.equal(colRes.body.canPostBounty, true, 'collectLoan flags canPostBounty on shortfall');
  const shylockMuscle = (await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='muscle'", [shylock.id])).rows[0];
  assert.ok(Number(shylockMuscle?.xp || 0) > 0, 'collectLoan awarded Protection (muscle) Trade XP');

  const loanBoardRes = await call('GET', '/v1/loans', { token: shylock.token });
  assert.equal(loanBoardRes.code, 200);
  assert.ok((loanBoardRes.body.collectedDefaulters || []).some((d) => d.loanId === loanId),
    'loanBoard surfaces collected defaulter for Wet Work escalation');

  const bountyRes = await call('POST', `/v1/loans/${loanId}/bounty`, {
    token: shylock.token,
    body: { kind: 'kill', amount: 2500 },
  });
  assert.equal(bountyRes.code, 200, `loan bounty failed: ${bountyRes.raw}`);
  assert.equal(bountyRes.body.onWetWorkBoard, true, 'loan default escalated onto Wet Work board');
  const bRow = (await pool.query("SELECT amount FROM bounties WHERE target_character=$1 AND kind='kill'", [debtor.id])).rows[0];
  assert.ok(Number(bRow?.amount || 0) >= 2500, 'bounty row escrowed on Wet Work board');

  // ── 4. Ring Poker -> Neon Controlling Family Turf Cut + Gambling XP ───────────────────────────
  const boss = await mk('Neon Boss');
  const p2 = await mk('Card Shark');
  await pool.query("UPDATE characters SET respect=6000, loc='neon' WHERE id IN ($1,$2)", [boss.id, p2.id]);
  await fundCash(boss.id, 150000);
  await fundCash(p2.id, 50000);

  const gRes = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'Neon Syndicate', tag: 'NEON' } });
  assert.equal(gRes.code, 200, `gang create failed: ${gRes.raw}`);
  const gangId = gRes.body.id || gRes.body.gangId || gRes.body.gang?.id || (await pool.query("SELECT id FROM gangs WHERE tag='NEON'")).rows[0]?.id;
  assert.ok(gangId, `gangId resolved from create response: ${gRes.raw}`);
  await pool.query("INSERT INTO districts (id, holder_gang) VALUES ('neon', $1) ON CONFLICT (id) DO UPDATE SET holder_gang=$1", [gangId]);
  const treasBefore = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [gangId])).rows[0].treasury);

  const openTbl = await call('POST', '/v1/casino/ring/open', { token: boss.token, body: { bb: 1000, buyin: 20000 } });
  assert.equal(openTbl.code, 200, `ring open failed: ${openTbl.raw}`);
  const tableId = openTbl.body.tableId;
  const sit2 = await call('POST', `/v1/casino/ring/${tableId}/sit`, { token: p2.token, body: { buyin: 20000 } });
  assert.equal(sit2.code, 200, `ring sit failed: ${sit2.raw}`);
  const deal = await call('POST', `/v1/casino/ring/${tableId}/deal`, { token: boss.token, body: {} });
  assert.equal(deal.code, 200, `ring deal failed: ${deal.raw}`);

  // Play to showdown with a big raise + call so rake > 0 and turf cut > 0
  for (let step = 0; step < 12; step++) {
    const vb = await call('GET', `/v1/casino/ring/${tableId}`, { token: boss.token });
    const st = vb.body;
    if (!st?.table?.street) break;
    const myTurn = st.seats.find((s) => s.seat === st.table.actingSeat);
    const actorToken = myTurn?.name === boss.name ? boss.token : p2.token;
    const actionBody = step === 0
      ? { action: 'raise', amount: 5000 }
      : Number(st.table.currentBet || 0) > Number(myTurn?.betStreet || 0)
        ? { action: 'call' }
        : { action: 'check' };
    const actRes = await call('POST', `/v1/casino/ring/${tableId}/act`, { token: actorToken, body: actionBody });
    assert.equal(actRes.code, 200, `ring act failed: ${actRes.raw}`);
  }
  const treasAfter = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [gangId])).rows[0].treasury);
  assert.ok(treasAfter > treasBefore, `Neon controlling family received ring poker turf cut (${treasBefore} -> ${treasAfter})`);
  const gamblerXp = (await pool.query("SELECT xp FROM masteries WHERE character_id IN ($1,$2) AND track_id='gambling'", [boss.id, p2.id])).rows;
  assert.ok(gamblerXp.some((r) => Number(r.xp || 0) > 0), 'Ring Poker showdown awarded gambling Trade XP');

  // ── 5. Estate <-> Street Deed Compound Synergy + Empire Roll-Up ───────────────────────────────
  const baron = await mk('Baron Compound');
  await pool.query("UPDATE characters SET respect=45000, loc='docks' WHERE id=$1", [baron.id]);
  await fundCash(baron.id, 100000);
  await pool.query(
    `INSERT INTO estates (account_id, name, tier, features, spent_omr, staff_paid_at)
     VALUES ($1, 'Villa Belladonna', 2, 'vault,study', 200, now())
     ON CONFLICT (account_id) DO UPDATE SET tier=2, features='vault,study', staff_paid_at=now()`,
    [baron.accountId],
  );
  await pool.query(
    `INSERT INTO estate_staff (account_id, staff_id, hired_at) VALUES ($1, 'butler', now()), ($1, 'groundskeeper', now()) ON CONFLICT DO NOTHING`,
    [baron.accountId],
  );
  await pool.query(
    `INSERT INTO street_deeds (account_id, name, name_lc, district, corner_at)
     VALUES ($1, 'Belladonna Row', 'belladonna row', 'docks', now() - interval '6 hours')`,
    [baron.accountId],
  );
  await pool.query(
    `INSERT INTO street_deed_benefit_eligibility (character_id, eligible_at)
     VALUES ($1, now() - interval '12 hours') ON CONFLICT (character_id) DO UPDATE SET eligible_at=EXCLUDED.eligible_at`,
    [baron.id],
  );

  const estBoard = await call('GET', '/v1/estate', { token: baron.token });
  assert.equal(estBoard.code, 200);
  assert.equal(estBoard.body.compoundSynergy?.active, true, 'estateBoard exposes active Estate <-> Deed compoundSynergy');
  assert.equal(estBoard.body.compoundSynergy?.extraStorageSlots, 6, 'vault + butler grant +6 Deed room slots');
  assert.ok(estBoard.body.compoundSynergy?.cornerIncomeMult > 1.1, 'compoundSynergy boosts deed corner income');

  const deedBoardRes = await call('GET', '/v1/deeds', { token: baron.token });
  assert.equal(deedBoardRes.code, 200);
  assert.equal(deedBoardRes.body.compoundSynergy?.active, true, 'deedBoard exposes active compoundSynergy');

  const actHome = await call('POST', '/v1/city/home/activate', { token: baron.token, body: { furnishings: ['workbench', 'wall_safe'] } });
  assert.equal(actHome.code, 200, `activate home failed: ${actHome.raw}`);
  const homeInt = await call('GET', '/v1/city/home/interior', { token: baron.token });
  assert.equal(homeInt.code, 200);
  assert.equal(homeInt.body.compoundSynergy?.active, true, 'home interior exposes compoundSynergy');
  assert.equal(homeInt.body.room?.compoundStorageBonus, 6, 'home room includes +6 compound storage slots');
  assert.equal(homeInt.body.room?.storageCapacity, 12, `effective storage cap boosted to 12 (base 3 + wall_safe 3 + compound 6, got ${homeInt.body.room?.storageCapacity})`);

  const cornerRes = await call('POST', '/v1/deeds/corner', { token: baron.token, body: {} });
  assert.equal(cornerRes.code, 200, `collectCorner failed: ${cornerRes.raw}`);
  assert.ok(Number(cornerRes.body.compoundSynergyMult || 1) > 1.1, 'collectCorner applied compoundSynergyMult');
  const baronEmpireXp = (await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='empire'", [baron.id])).rows[0];
  assert.ok(Number(baronEmpireXp?.xp || 0) > 0, 'collectCorner awarded Racketeering (empire) Trade XP');

  const bizRes = await call('GET', '/v1/business', { token: baron.token });
  assert.equal(bizRes.code, 200);
  assert.ok(bizRes.body.empireRollup && bizRes.body.empireRollup.deedOwned === 1, 'GET /v1/business includes unified empireRollup');

  // Pure unit check on computeCompoundSynergy unlinked state
  const unlinked = computeCompoundSynergy({ tier: 0, features: [], activeStaff: [] }, true);
  assert.equal(unlinked.active, false, 'unlinked synergy inactive without Tier 1+ estate');

  // ── 6. WorldGraph 27-Skill Alternative Checks + Tradecraft XP + Unified District Standing ─────
  assert.equal(satisfiesMysterySkill(new Set(), { craft: masteryXpFor(5) }, 'pack_mule').ok, true,
    'Artisan L5 satisfies pack_mule mystery skill check via 27-Skill Grid');
  assert.equal(satisfiesMysterySkill(new Set(), { craft: masteryXpFor(2) }, 'pack_mule').ok, false,
    'Artisan L2 does not satisfy pack_mule check');
  assert.ok(SKILL_GRID_ALTERNATIVES.bruiser && SKILL_GRID_ALTERNATIVES.fast_talker, 'All 3 legacy mystery checks mapped to 27-Skill Grid');

  const sleuth = await mk('Sleuth Nora');
  await pool.query("UPDATE characters SET respect=4000, loc='docks' WHERE id=$1", [sleuth.id]);
  const startMys = await call('POST', '/v1/worldgraph/mysteries/district-docks-story/start', { token: sleuth.token, body: {} });
  assert.equal(startMys.code, 200, `start district-docks-story failed: ${startMys.raw}`);
  const firstStep = startMys.body.nodes.find((n) => n.type === 'mystery_step' && n.available);
  assert.ok(firstStep, 'district-docks-story exposes initial mystery step');
  const stepDone = await call('POST', `/v1/worldgraph/mysteries/district-docks-story/nodes/${firstStep.id}/complete`, {
    token: sleuth.token,
    body: firstStep.actions?.[0]?.body || {},
  });
  assert.equal(stepDone.code, 200, `complete step failed: ${stepDone.raw}`);
  const sleuthEsp = (await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='espionage'", [sleuth.id])).rows[0];
  assert.ok(Number(sleuthEsp?.xp || 0) > 0, 'completing mystery step awarded Tradecraft (espionage) Trade XP');

  // Find choice node with pack_mule skillCheck
  const choiceNode = stepDone.body.nodes.find((n) => n.type === 'choice');
  assert.ok(choiceNode, 'choice node discovered after initial step');
  const skillOpt = (choiceNode.options || []).find((o) => o.skillCheck?.skill === 'pack_mule');
  assert.ok(skillOpt?.skillCheck?.skillGridAlternative, 'choice option advertises skillGridAlternative');
  const skillAct = (choiceNode.actions || []).find((a) => a.body?.optionId === skillOpt.id);
  assert.ok(skillAct, 'choice action exists for skill option');
  assert.equal(skillAct.available, false, 'skill choice action is initially blocked');
  assert.ok((skillAct.blockedBy || []).some((b) => b.code === 'skill' && b.skillGridAlternative), 'blockedBy surfaces skillGridAlternative');
  // Without pack_mule or L5 trade, skill option should be blocked with code 'skill'
  const blockedRes = await call('POST', `/v1/worldgraph/mysteries/district-docks-story/choices/${choiceNode.id}`, {
    token: sleuth.token,
    body: skillAct.body,
  });
  assert.equal(blockedRes.code, 400, 'skill choice blocked before reaching L5 trade');
  assert.equal(blockedRes.body?.error, 'skill', 'blocked specifically by skill gate');
  // Grant Artisan (craft) L5 -> now passes without learning legacy pack_mule talent!
  await pool.query(
    "INSERT INTO masteries (character_id, track_id, xp) VALUES ($1, 'craft', $2) ON CONFLICT (character_id, track_id) DO UPDATE SET xp=$2",
    [sleuth.id, masteryXpFor(5)],
  );
  const passRes = await call('POST', `/v1/worldgraph/mysteries/district-docks-story/choices/${choiceNode.id}`, {
    token: sleuth.token,
    body: skillAct.body,
  });
  assert.equal(passRes.code, 200, `27-Skill trade alternative should unlock mystery choice: ${passRes.raw}`);

  // Unified District Standing (GET /v1/city/standing & GET /v1/map)
  await pool.query(
    `INSERT INTO city_district_favors (owner_character_id, owner_generation, district, favor)
     VALUES ($1, 1, 'docks', 2) ON CONFLICT DO NOTHING`,
    [sleuth.id],
  );
  await pool.query(
    `INSERT INTO account_skill_diaries (account_id, district, tier) VALUES ($1, 'docks', 'easy'), ($1, 'docks', 'medium') ON CONFLICT DO NOTHING`,
    [sleuth.accountId],
  );
  const standRes = await call('GET', '/v1/city/standing', { token: sleuth.token });
  assert.equal(standRes.code, 200, `standing failed: ${standRes.raw}`);
  const docksStand = standRes.body.districts.find((d) => d.district === 'docks');
  assert.ok(docksStand && docksStand.score >= 40, `docks standing unifies favor + diaries (${docksStand?.score})`);
  assert.equal(docksStand.tier, 'Connected', 'score 40 resolves to Connected tier');

  const mapRes = await call('GET', '/v1/map', { token: sleuth.token });
  assert.equal(mapRes.code, 200);
  assert.ok(mapRes.body.districtStanding?.currentDistrict?.district === 'docks', 'GET /v1/map embeds unified districtStanding');

  // ── 7. §10.4 Zero-Drift Ledger Invariants ─────────────────────────────────────────────────────
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = inv.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `§10.4 ledger invariants drifted: ${JSON.stringify(failed)}`);

  console.log('✅ Wave 6 Cohesiveness & Unification suite passed (UI hubs/Start dedup/Skill Grid, Hot Loot bulk salvage + XP, Loan -> Wet Work bounty, Ring Poker turf cut + XP, Estate <-> Deed compound synergy + Empire roll-up, WorldGraph 27-Skill checks + District Standing, §10.4 zero drift)');
} finally {
  await app.close();
}
