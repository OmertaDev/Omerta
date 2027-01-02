// Wave 10 Regression Suite: Cross-Module Interconnectivity, Display-Only Perk Wiring,
// Caper City Handoff, Unified Steel Book + Durable Tool Exchange, Pen/Duels/Port/Casino Bridges,
// Deed Building Footprint, Underworld Standing Unification, and §10.4 Zero-Drift Invariants.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { grantMaterial, mintItem } from '../src/items.ts';
import { ledger } from '../src/game.ts';
import { activeHomePrepBuffOf, deedFootprintOf } from '../src/worldgraph.ts';
import { recordRival } from '../src/rivals.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { priceBlock } from '../src/rules.ts';

process.env.PUBLIC_READ_CACHE_MS = '0';
process.env.PEN_YARD_EVENT = 'quiet'; // deterministic pin so UTC 'toss'/'lockdown' calendar days never flake the smuggle test

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: body,
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

const mk = async (name, { cash = 80000, respect = 30000, loc = 'docks', agent = false } = {}) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  await pool.query('UPDATE characters SET cash=$2, respect=$3, loc=$4 WHERE id=$1', [me.id, cash, respect, loc]);
  if (cash !== Number(me.cash || 0)) {
    // Keep §10.4 ledger exact for seeded test cash.
    await ledger(pool, { characterId: me.id, currency: 'cash', amount: cash - Number(me.cash || 0), reason: 'checkin' });
  }
  if (agent) {
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [acct]);
  }
  return { token, id: me.id, accountId: acct, name };
};

try {
  // ── 1. District Standing live perks (travelDiscountPct, heatCoolBonusPct) + Underworld NPC & Deed Building Unification ──
  const vip = await mk('Standing Boss', { cash: 100000, respect: 30000, loc: 'docks' });
  const control = await mk('Standing Control', { cash: 100000, respect: 30000, loc: 'neon' });

  // Grant Underworld Tier 3 standing with Madame (neon), a Street Deed + Lv4 building in neon, and 2 neon diaries.
  await pool.query(
    "INSERT INTO npc_standing (character_id, npc_id, standing, touched_at) VALUES ($1, 'madame', 120, now()) ON CONFLICT (character_id, npc_id) DO UPDATE SET standing=120",
    [vip.id],
  );
  await pool.query(
    `INSERT INTO street_deeds (name, name_lc, district, account_id, claimed_at)
     VALUES ('Velvet Row', 'velvet row', 'neon', $1, now())`,
    [vip.accountId],
  );
  await pool.query(
    `INSERT INTO deed_upgrades (deed_name, level, bonus_bps, cost_omr, account_id, effective_from_day)
     VALUES ('Velvet Row', 4, 2000, 100, $1, 1)`,
    [vip.accountId],
  );
  await pool.query(
    `INSERT INTO account_skill_diaries (account_id, district, tier)
     VALUES ($1, 'neon', 'easy'), ($1, 'neon', 'medium')`,
    [vip.accountId],
  );

  const standRes = await call('GET', '/v1/city/standing', { token: vip.token });
  assert.equal(standRes.code, 200, JSON.stringify(standRes.body));
  const neonStand = standRes.body.districts.find((d) => d.district === 'neon');
  assert.ok(neonStand, 'neon standing entry present');
  assert.equal(neonStand.underworldNpc, 'madame', 'neon maps to madame');
  assert.equal(neonStand.underworldTier, 3, 'madame standing 120 yields tier 3');
  assert.equal(neonStand.deedBuildingLevel, 4, 'deed building level included in standing');
  // Score: diaries 2*10=20 + deed 10 + building 4*2=8 + underworld T3 10 = 48 -> 'Connected' (6% travel, 4% heat cool)
  assert.ok(neonStand.score >= 48, `expected score >= 48, got ${neonStand.score}`);
  assert.ok(neonStand.perks.travelDiscountPct >= 6, `expected travelDiscountPct >= 6, got ${neonStand.perks.travelDiscountPct}`);
  assert.ok(neonStand.perks.heatCoolBonusPct >= 4, `expected heatCoolBonusPct >= 4, got ${neonStand.perks.heatCoolBonusPct}`);

  // Map tile travelFee must match POST /v1/travel/:district exact charge!
  const mapRes = await call('GET', '/v1/map', { token: vip.token });
  assert.equal(mapRes.code, 200);
  const neonTile = mapRes.body.districts.find((d) => d.id === 'neon');
  assert.ok(neonTile.travelFee < mapRes.body.travelFee, `discounted neon travelFee ${neonTile.travelFee} < base ${mapRes.body.travelFee}`);

  const travRes = await call('POST', '/v1/travel/neon', { token: vip.token, body: {} });
  assert.equal(travRes.code, 200, JSON.stringify(travRes.body));
  assert.equal(travRes.body.cost, neonTile.travelFee, 'travel charged exact standing-discounted fare');
  assert.equal(travRes.body.standingDiscountPct, neonStand.perks.travelDiscountPct);

  // Heat decay comparison: vip (in neon with heatCoolBonusPct >= 4%) cools faster than control (in neon with 0% standing)
  const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000);
  await pool.query('UPDATE characters SET heat=60, last_accrued_at=$2 WHERE id IN ($1, $3)', [vip.id, thirtyMinAgo, control.id]);
  const vipMe = (await call('GET', '/v1/me', { token: vip.token })).body.character;
  const ctlMe = (await call('GET', '/v1/me', { token: control.token })).body.character;
  assert.ok(Number(vipMe.heat) < Number(ctlMe.heat),
    `vip heat (${vipMe.heat}) should decay faster than zero-standing control (${ctlMe.heat})`);
  assert.equal(vipMe.districtSignals?.deedFootprint?.buildingLevel, 4, 'me exposes deedFootprint in districtSignals');

  // ── 2. Home Furnishings (Cipher Desk + Map Table) & Deed Building Scaling ──
  const footprint = await deedFootprintOf(pool, vip.accountId, 'neon');
  assert.equal(footprint.ownsDeed, true);
  assert.equal(footprint.buildingLevel, 4);
  assert.equal(footprint.extraStorageSlots, 1, 'Lv4 deed building grants +1 home storage slot');
  assert.ok(footprint.scrutinyMult < 0.90, `Lv4 deed cuts scrutiny (${footprint.scrutinyMult})`);
  assert.ok(footprint.upkeepMult < 0.92, `Lv4 deed cuts upkeep (${footprint.upkeepMult})`);

  const actId = crypto.randomUUID();
  const authTok = crypto.randomUUID();
  await pool.query("UPDATE street_deeds SET home_authority_token=$1 WHERE name_lc='velvet row'", [authTok]);
  await pool.query(
    `INSERT INTO city_home_rooms (home_key, authority_token, owner_account_id, layout_json, revision)
     VALUES ('velvet row', $1, $2, '["cipher_desk","map_table","workbench"]', 1)`,
    [authTok, vip.accountId],
  );
  await pool.query(
    `INSERT INTO city_home_activities (id, home_key, authority_token, host_account_id, host_character_id, host_generation, puzzle_id, layout_revision, layout_json, status)
     VALUES ($1, 'velvet row', $2, $3, $4, 1, 'evening-notebook', 1, '["cipher_desk","map_table","workbench"]', 'open')`,
    [actId, authTok, vip.accountId, vip.id],
  );
  await pool.query(
    `INSERT INTO city_home_prep_buffs (character_id, activity_id, puzzle_id, expires_at)
     VALUES ($1, $2, 'evening-notebook', now() + interval '2 hours')`,
    [vip.id, actId],
  );
  const prep = await activeHomePrepBuffOf(pool, vip.id, vip.accountId);
  assert.equal(prep.active, true);
  assert.equal(prep.crimePuzzleClarityBonus, 0.02, 'Cipher Desk wires +2% clarity');
  assert.ok(prep.heistOddsBonus >= 0.08, `Map Table (+1%) + Lv4 Deed (+2%) + base 5% => ${prep.heistOddsBonus}`);
  assert.ok(prep.crimeOddsBonus >= 0.07, `Lv4 Deed (+2%) + base 5% => ${prep.crimeOddsBonus}`);

  // ── 3. Daily Caper → Mastery XP, Material Drop, Tactical Favor, Hot Loot Pity & Handoff CTA ──
  const caperRunner = await mk('Caper Bridge', { cash: 10000, respect: 0, loc: 'docks' });
  const cashBeforeCaper = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [caperRunner.id])).rows[0].cash);
  let caperSummary = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const cStart = await call('POST', '/v1/caper/start', { token: caperRunner.token, body: {} });
    assert.equal(cStart.code, 200, JSON.stringify(cStart.body));
    let run = cStart.body.run;
    const runId = run.id;
    let lastCaperResp = null;
    while (run.status === 'active' && Number(run.stopsCleared || 0) < 3) {
      const p = await call('POST', '/v1/caper/play', { token: caperRunner.token, body: { runId, play: 'quiet' } });
      assert.equal(p.code, 200, JSON.stringify(p.body));
      lastCaperResp = p.body;
      run = p.body.run;
      if (run.status !== 'active') break;
      if (run.pendingDraft?.length) {
        const pref = run.pendingDraft.find((d) => d.id === 'second_wind' || d.id === 'inside_ledger' || d.id === 'ghost_key') || run.pendingDraft[0];
        const pk = await call('POST', '/v1/caper/perk', { token: caperRunner.token, body: { runId, perkId: pref.id } });
        assert.equal(pk.code, 200, JSON.stringify(pk.body));
        run = pk.body.run;
      }
    }
    caperSummary = lastCaperResp?.summary || null;
    if (!caperSummary && run.status === 'active' && run.canCashOut) {
      const co = await call('POST', '/v1/caper/cashout', { token: caperRunner.token, body: { runId } });
      assert.equal(co.code, 200, JSON.stringify(co.body));
      caperSummary = co.body.summary;
    }
    if (caperSummary?.handoff?.materialsDropped?.length >= 1) break;
  }
  assert.ok(caperSummary?.handoff, `caper summary includes handoff: ${JSON.stringify(caperSummary)}`);
  assert.equal(caperSummary.handoff.masteryTrack, 'larceny', 'quiet caper grants larceny mastery');
  assert.ok(caperSummary.handoff.materialsDropped.length >= 1, '3+ stop caper drops conserved material');
  assert.equal(caperSummary.handoff.tacticalFavorAdded, 1, '3+ stop caper grants +1 tactical favor');
  assert.ok(caperSummary.handoff.hotLootPityAdded >= 1, '3+ stop caper bumps Hot Loot pity');
  const cashAfterCaper = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [caperRunner.id])).rows[0].cash);
  assert.equal(cashAfterCaper, cashBeforeCaper, 'Caper handoff stays strictly §10.4 cash-neutral');
  const caperMatCount = Number((await pool.query(
    "SELECT COALESCE(SUM(quantity),0)::int AS q FROM item_stacks WHERE owner_scope='account' AND owner_id=$1",
    [caperRunner.accountId],
  )).rows[0].q);
  assert.ok(caperMatCount >= 1, 'Caper material persisted to conserved item_stacks');
  const caperBoardRes = await call('GET', '/v1/caper', { token: caperRunner.token });
  assert.equal(caperBoardRes.code, 200);
  assert.ok(caperBoardRes.body.lastHandoff?.suggestedAction?.tab, 'GET /v1/caper surfaces lastHandoff CTA');

  // ── 4. Unified Steel Order Book + Conserved Durable Tool Trading (/v1/market/wg/tools/*) ──
  const crafter = await mk('Master Crafter', { cash: 50000, respect: 25000, loc: 'foundry' });
  const racer = await mk('Street Racer', { cash: 50000, respect: 25000, loc: 'docks', agent: true });

  // 4a. Hold mat:scrap_steel, list as material:salvaged_steel -> unified steel consumption works!
  await grantMaterial(pool, { scope: 'account', id: crafter.accountId }, 'mat:scrap_steel', 4);
  const unifiedList = await call('POST', '/v1/market/wg/list', {
    token: crafter.token,
    body: { templateId: 'material:salvaged_steel', qty: 3, price: 1500 },
  });
  assert.equal(unifiedList.code, 200, `cross-steel list failed: ${JSON.stringify(unifiedList.body)}`);
  const steelBoard = await call('GET', '/v1/market/wg?templateId=mat:scrap_steel', { token: racer.token });
  assert.equal(steelBoard.code, 200);
  assert.equal(steelBoard.body.steelUnified, true);
  assert.ok(steelBoard.body.listings.some((l) => l.id === unifiedList.body.id),
    'filtering by mat:scrap_steel returns unified material:salvaged_steel listings');

  // 4b. Mint conserved durable tool -> list -> cancel -> relist -> agentTurn discovers -> buy!
  const tool = await mintItem(pool, { scope: 'account', id: crafter.accountId }, 'item:tuner_rig', { initialDurability: 90 });
  const tList1 = await call('POST', '/v1/market/wg/tools/list', {
    token: crafter.token,
    body: { itemId: tool.id, price: 4000 },
  });
  assert.equal(tList1.code, 200, JSON.stringify(tList1.body));
  assert.equal(tList1.body.durability, 90);
  const escRow = (await pool.query('SELECT state, owner_scope FROM item_instances WHERE id=$1', [tool.id])).rows[0];
  assert.equal(escRow.state, 'escrowed');
  assert.equal(escRow.owner_scope, 'operation');

  // Cancel returns tool cleanly
  const tCancel = await call('POST', `/v1/market/wg/tools/${tList1.body.id}/cancel`, { token: crafter.token, body: {} });
  assert.equal(tCancel.code, 200, JSON.stringify(tCancel.body));
  const retRow = (await pool.query('SELECT state, owner_scope, owner_id FROM item_instances WHERE id=$1', [tool.id])).rows[0];
  assert.equal(retRow.state, 'active');
  assert.equal(retRow.owner_id, crafter.accountId);

  // Re-list and check agentTurn picks up wg_market_tool_buy!
  const tList2 = await call('POST', '/v1/market/wg/tools/list', {
    token: crafter.token,
    body: { itemId: tool.id, price: 4000 },
  });
  assert.equal(tList2.code, 200);
  const turnRes = await call('GET', '/v1/agent/turn', { token: racer.token });
  assert.equal(turnRes.code, 200);
  const buyToolAct = (turnRes.body.actions || []).find((a) => a.id === `wg:market:tool:buy:${tList2.body.id}`);
  assert.ok(buyToolAct, 'agent/turn emits wg_market_tool_buy for missing durable tool');

  // Execute tool buy through /v1/market/wg/tools/:id/buy
  const crafterCashPre = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [crafter.id])).rows[0].cash);
  const tBuy = await call('POST', `/v1/market/wg/tools/${tList2.body.id}/buy`, { token: racer.token, body: {} });
  assert.equal(tBuy.code, 200, JSON.stringify(tBuy.body));
  assert.equal(tBuy.body.fee, 200);
  assert.equal(tBuy.body.sellerNet, 3800);
  const crafterCashPost = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [crafter.id])).rows[0].cash);
  assert.equal(crafterCashPost - crafterCashPre, 3800, 'seller received net cash');
  const ownedAfter = (await pool.query('SELECT state, owner_scope, owner_id FROM item_instances WHERE id=$1', [tool.id])).rows[0];
  assert.equal(ownedAfter.state, 'active');
  assert.equal(ownedAfter.owner_id, racer.accountId);

  // ── 5. The Pen: Family Smuggle Cutkit + Yard Talk Outside Lead + Breakout Fugitive Fence Bonus ──
  const famHelper = await mk('Fam Smuggler', { cash: 60000, respect: 30000, loc: 'docks' });
  const famInmate = await mk('Fam Inmate', { cash: 30000, respect: 30000, loc: 'docks' });
  const gangId = crypto.randomUUID();
  await pool.query("INSERT INTO gangs (id, name, tag, treasury) VALUES ($1, 'Bridge Fam', 'BRG', 0)", [gangId]);
  await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'boss'), ($1, $3, 'member')", [gangId, famHelper.id, famInmate.id]);
  await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', energy = 50 WHERE id=$1", [famInmate.id]);
  // Give helper active lawyer retainer (50% grease discount + 60s trim) and 1x mat:wire
  await pool.query("UPDATE characters SET retainer_until = now() + interval '1 day' WHERE id=$1", [famHelper.id]);
  await grantMaterial(pool, { scope: 'account', id: famHelper.accountId }, 'mat:wire', 1);

  const smugRes = await call('POST', `/v1/pen/smuggle/${famInmate.id}`, { token: famHelper.token, body: {} });
  assert.equal(smugRes.code, 200, JSON.stringify(smugRes.body));
  assert.equal(smugRes.body.cost, 750, 'active lawyer retainer halves smuggle grease to $750');
  assert.equal(smugRes.body.legalCutSeconds, 60, 'active lawyer retainer trims 60s off sentence');

  const talkRes = await call('POST', '/v1/pen/talk', { token: famInmate.token, body: {} });
  assert.equal(talkRes.code, 200, JSON.stringify(talkRes.body));
  assert.ok(talkRes.body.outsideLead, 'pen yardTalk emits outside-city lead');

  const prevPenBreakP = process.env.PEN_BREAK_P;
  process.env.PEN_BREAK_P = '1';
  try {
    const brkRes = await call('POST', '/v1/pen/break', { token: famInmate.token, body: {} });
    assert.equal(brkRes.code, 200, JSON.stringify(brkRes.body));
    assert.equal(brkRes.body.escaped, true);
    assert.equal(brkRes.body.fugitiveFenceBonusPct, 10);
  } finally {
    if (prevPenBreakP == null) delete process.env.PEN_BREAK_P;
    else process.env.PEN_BREAK_P = prevPenBreakP;
  }
  // Verify fugitive +10% car fence bonus (using real POST /v1/garage/boost so §10.4 car conservation holds)
  await pool.query('UPDATE characters SET speed=60, cunning=60, nerve=20, heat=0 WHERE id=$1', [famInmate.id]);
  let carId = null;
  for (let attempt = 0; attempt < 20 && !carId; attempt++) {
    await pool.query('UPDATE characters SET energy=50, gta_at=NULL, jail_until=NULL WHERE id=$1', [famInmate.id]);
    const boostRes = await call('POST', '/v1/garage/boost', { token: famInmate.token, body: {} });
    assert.equal(boostRes.code, 200, JSON.stringify(boostRes.body));
    carId = boostRes.body.car?.id || null;
  }
  assert.ok(carId, 'boosted real car for fugitive fence test');
  const fenceRes = await call('POST', `/v1/garage/${carId}/fence`, { token: famInmate.token, body: {} });
  assert.equal(fenceRes.code, 200, JSON.stringify(fenceRes.body));
  assert.equal(fenceRes.body.fugitiveBonus, true, 'active fugitive gets +10% fence bonus');

  // ── 6. Duels ↔ Rivals (Vendetta Settled) + Family War Ops + Cornerman's Kit ──
  const duelistA = await mk('Duelist Alpha', { cash: 100000, respect: 80000, loc: 'docks' });
  const duelistB = await mk('Duelist Beta', { cash: 100000, respect: 30000, loc: 'docks' });
  await pool.query('UPDATE characters SET muscle=90, cunning=90, speed=90 WHERE id=$1', [duelistA.id]);
  await pool.query('UPDATE characters SET muscle=10, cunning=10, speed=10 WHERE id=$1', [duelistB.id]);
  const warGangA = crypto.randomUUID();
  const warGangB = crypto.randomUUID();
  await pool.query(
    `INSERT INTO gangs (id, name, tag, treasury, war_with, war_until)
     VALUES ($1, 'War Fam A', 'WFA', 0, $2, now() + interval '4 hours'),
            ($2, 'War Fam B', 'WFB', 0, $1, now() + interval '4 hours')`,
    [warGangA, warGangB],
  );
  await pool.query(
    "INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'boss'), ($3, $4, 'boss')",
    [warGangA, duelistA.id, warGangB, duelistB.id],
  );
  await recordRival(pool, duelistA.accountId, { id: duelistB.id, account_id: duelistB.accountId, name: duelistB.name }, 'jump', {});
  await mintItem(pool, { scope: 'account', id: duelistA.accountId }, 'item:cornerman_kit', { initialDurability: 100 });
  await call('POST', '/v1/duels/list', { token: duelistB.token, body: { limit: 10000 } });

  const duelRes = await call('POST', `/v1/duels/${duelistB.id}`, {
    token: duelistA.token,
    body: { amount: 5000 },
  });
  assert.equal(duelRes.code, 200, JSON.stringify(duelRes.body));
  assert.equal(duelRes.body.win, true);
  assert.equal(duelRes.body.cornermanKitUsed, true, 'Cornerman Kit worn in Duel');
  assert.equal(duelRes.body.vendettaSettled, true, 'Duel settles active Rival revenge');
  assert.equal(duelRes.body.vendettaEloBonus, 4);
  assert.equal(duelRes.body.warOpsPoints, 8, 'Duel against opposing warring family scores War Ops points');

  // ── 7. Port Landings → Docks Goods Liquidity Replenishment + Casino ↔ Neon Speakeasy Comps & Credit Bridge ──
  const captain = await mk('Docks Captain', { cash: 100000, respect: 40000, loc: 'docks' });
  const curBlk = priceBlock();
  await pool.query(
    `INSERT INTO goods_market_liquidity (good_id, district, price_block, bought, sold, human_bought, human_sold, updated_at)
     VALUES ('gin', 'docks', $1, 40, 0, 10, 0, now())
     ON CONFLICT (good_id, district) DO UPDATE SET price_block=$1, bought=40, human_bought=10, updated_at=now()`,
    [curBlk],
  );
  const boatId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO boats (id, character_id, kind, hull, engine, run_route, run_hold, run_cost, run_until)
     VALUES ($1, $2, 'skiff', 0, 0, 'coastal', 30, 5000, now() - interval '1 minute')`,
    [boatId, captain.id],
  );
  const prevPortP = process.env.PORT_INTERDICT_P;
  process.env.PORT_INTERDICT_P = '0';
  try {
    const landRes = await call('POST', `/v1/port/collect/${boatId}`, { token: captain.token, body: {} });
    assert.equal(landRes.code, 200, JSON.stringify(landRes.body));
    assert.ok(Number(landRes.body.docksRestockedUnits || 0) >= 15, `expected docksRestockedUnits >= 15, got ${landRes.body.docksRestockedUnits}`);
  } finally {
    if (prevPortP == null) delete process.env.PORT_INTERDICT_P;
    else process.env.PORT_INTERDICT_P = prevPortP;
  }
  const boughtAfter = Number((await pool.query(
    "SELECT bought FROM goods_market_liquidity WHERE good_id='gin' AND district='docks'",
  )).rows[0].bought);
  assert.ok(boughtAfter < 40, `Port landing replenished Docks gin liquidity (40 -> ${boughtAfter})`);

  // Casino ↔ Neon Speakeasy Comps & Open Loans Bridge
  const clubOwner = await mk('Neon Host', { cash: 100000, respect: 80000, loc: 'neon' });
  const gambler = await mk('Neon Roller', { cash: 100000, respect: 40000, loc: 'neon' });
  await pool.query(
    `INSERT INTO speakeasies (district_id, owner_character, name, prestige, cellar_units, income_at)
     VALUES ('neon', $1, 'Velvet Lounge', 10, 12, now())
     ON CONFLICT (district_id) DO UPDATE SET owner_character=$1, name='Velvet Lounge', prestige=10, cellar_units=12, shut_until=NULL`,
    [clubOwner.id],
  );
  // Offer a real open loan through the API so §10.4 loan escrow reconciles cleanly!
  const loanOffer = await call('POST', '/v1/loans', {
    token: clubOwner.token,
    body: { amount: 12000, rate: 0.1, hours: 24 },
  });
  assert.equal(loanOffer.code, 200, JSON.stringify(loanOffer.body));
  const denRes = await call('GET', '/v1/casino', { token: gambler.token });
  assert.equal(denRes.code, 200, JSON.stringify(denRes.body));
  assert.equal(denRes.body.neonSpeakeasyComp?.active, true, 'Den reports live Neon Speakeasy comp');
  assert.ok(Number(denRes.body.creditBridge?.openLoanOffers || 0) >= 1, 'Den surfaces open street loans bridge');

  await pool.query('UPDATE characters SET energy=10, nerve=20 WHERE id=$1', [gambler.id]);
  const diceRes = await call('POST', '/v1/casino/dice', { token: gambler.token, body: { amount: 2000 } });
  assert.equal(diceRes.code, 200, JSON.stringify(diceRes.body));
  assert.equal(diceRes.body.speakeasyComp?.energyGained, 1, 'qualifying Den dice bet grants +1 Neon Speakeasy energy comp');
  const clubPrestige = Number((await pool.query("SELECT prestige FROM speakeasies WHERE district_id='neon'")).rows[0].prestige);
  assert.ok(clubPrestige >= 11, `Neon Speakeasy prestige bumped by Den patronage (${clubPrestige})`);

  // ── 8. §10.4 Full Zero-Drift Ledger Invariant Check ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, true, `§10.4 ledger invariants failed: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);

  console.log('✓ wave10-module-interconnectivity: all 8 cross-module interconnectivity & §10.4 invariant checks passed');
} finally {
  await app.close();
  await pool.end();
}
