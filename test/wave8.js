import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import {
  sweepDueConcessions,
  sweepCapoDirectives,
  districtKeepsakesOf,
} from '../src/syndicate.ts';
import {
  sweepExpiredBodyguardEscrow,
  sweepExpiredSabotage,
  settleWars,
  huntWanted,
} from '../src/social.ts';
import { sweepExpiredDeedOffers } from '../src/deeds.ts';
import { settleProposals } from '../src/commission.ts';
import { runSeasonRollover } from '../src/worker.ts';
import { grantMaterial, mintItem } from '../src/items.ts';
import { PACING, M3, weekOf } from '../src/rules.ts';
import * as G from '../src/game.ts';

assert(!process.env.DATABASE_URL, 'Wave 8 integration suite uses disposable PGlite.');
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';

const app = await buildServer();
const pool = app.pool;

async function req(method, url, token = null, payload = undefined, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = headers['idempotency-key'] || crypto.randomUUID();
    if (payload !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({ method, url, headers, payload });
  const ctype = String(res.headers['content-type'] || '');
  const json = ctype.includes('application/json') && res.body ? res.json() : null;
  return { status: res.statusCode, json, body: res.body, headers: res.headers };
}

async function mkHuman(name) {
  const g = await req('POST', '/v1/auth/guest', null, { bootstrapSecret: crypto.randomBytes(32).toString('base64url') });
  assert.equal(g.status, 200, JSON.stringify(g.json));
  const token = g.json.token;
  const c = await req('POST', '/v1/character', token, { name });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  const me = (await req('GET', '/v1/me', token)).json.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, character: me, accountId: acct };
}

async function mkAgent(name, policy = 'quartermaster_smuggler') {
  const g = await req('POST', '/v1/auth/agent', null, { bootstrapSecret: crypto.randomBytes(32).toString('base64url') });
  assert.equal(g.status, 200, JSON.stringify(g.json));
  const token = g.json.token;
  const c = await req('POST', '/v1/character', token, { name });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  await req('POST', '/v1/agent/builder', token, { builderName: 'Wave8 Lab', framework: 'agentTurn-v8', policy });
  const me = (await req('GET', '/v1/me', token)).json.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, character: me, accountId: acct };
}

async function grantCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id = $1', [charId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', $3, 'crime:pick')",
    [crypto.randomUUID(), charId, amount],
  );
}

async function grantCrates(charId, cb) {
  await pool.query('UPDATE characters SET cb = cb + $2 WHERE id = $1', [charId, cb]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cb', $3, 'crime:pick:cb')",
    [crypto.randomUUID(), charId, cb],
  );
}

async function grantAmmo(charId, rounds) {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id = $1', [charId, rounds]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'ammo', $3, 'ammo:buy')",
    [crypto.randomUUID(), charId, rounds],
  );
}

async function grantOmr(accountId, charId, amount) {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id = $1', [accountId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, account_id, character_id, currency, amount, reason) VALUES ($1, $2, $3, 'omr', $4, 'mission:m1')",
    [crypto.randomUUID(), accountId, charId, amount],
  );
}

async function setLevel(charId, lvl) {
  await pool.query('UPDATE characters SET respect = $2 WHERE id = $1', [charId, PACING.LEVEL_DIVISOR * lvl * lvl]);
}

async function grantCar(charId, modelId = 'junker', dmg = 0) {
  const id = crypto.randomUUID();
  await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,$3,'stock',$4)", [id, charId, modelId, dmg]);
  await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0.1,'success')", [crypto.randomUUID(), charId]);
  return id;
}

async function meetPair(a, b) {
  await req('POST', `/v1/streets/${b.character.id}/meet`, a.token, {});
  await req('POST', `/v1/streets/${a.character.id}/meet`, b.token, {});
}

try {
  const don = await mkHuman('Don Salvino');
  const rival = await mkHuman('Rival Mancuso');
  const guard = await mkHuman('Iron Rocco');
  const bidder = await mkHuman('Deed Broker');
  const agentA = await mkAgent('Runner Alpha', 'quartermaster_smuggler');
  const agentB = await mkAgent('Runner Bravo', 'syndicate_enforcer');

  for (const p of [don, rival, guard, bidder, agentA, agentB]) {
    await setLevel(p.character.id, 42);
    await grantCash(p.character.id, 8000000);
    await grantCrates(p.character.id, 50);
    await grantAmmo(p.character.id, 2500);
    await grantOmr(p.accountId, p.character.id, 1500);
    await pool.query(
      "UPDATE characters SET loc='docks', energy=200, nerve=100, muscle=80, cunning=80, speed=80 WHERE id=$1",
      [p.character.id],
    );
  }
  await meetPair(don, rival);
  await meetPair(don, guard);
  await meetPair(guard, rival);

  // ── Pillar 1: Retainer aliases, additive multi-shift durations, directed targetAgent, District Chat WS isolation, Skills Cash Respec + Tier-2 Actives, Duel rattled_until ──
  {
    const postAlias = await req('POST', '/v1/syndicate/retainers', don.token, {
      duty: 'recon',
      district: 'docks',
      reward: 10000,
      batches: 2,
      targetAgent: agentA.character.name,
    });
    assert.equal(postAlias.status, 200, JSON.stringify(postAlias.json));
    assert.equal(postAlias.json.dutyId, 'scout_market');
    assert.equal(postAlias.json.targetAgentAccount, agentA.accountId);

    // Non-targeted agent B is refused on a directed retainer
    const wrongAgent = await req('POST', `/v1/syndicate/retainers/${postAlias.json.id}/fulfill`, agentB.token, {});
    assert.equal(wrongAgent.status, 400);

    // Named agent A fulfills both shifts -> additive duration (> 1 shift)
    const f1 = await req('POST', `/v1/syndicate/retainers/${postAlias.json.id}/fulfill`, agentA.token, {});
    assert.equal(f1.status, 200, JSON.stringify(f1.json));
    const tipAfter1 = (await pool.query('SELECT inside_tip_until FROM characters WHERE id=$1', [don.character.id])).rows[0].inside_tip_until;
    const nextShift = ((await req('GET', '/v1/syndicate/retainers', agentA.token)).json.open || [])
      .find((r) => r.targetAgentAccount === agentA.accountId);
    assert.ok(nextShift, 'Second batch retainer row remains open for the directed agent.');
    const f2 = await req('POST', `/v1/syndicate/retainers/${nextShift.id}/fulfill`, agentA.token, {});
    assert.equal(f2.status, 200, JSON.stringify(f2.json));
    const tipAfter2 = (await pool.query('SELECT inside_tip_until FROM characters WHERE id=$1', [don.character.id])).rows[0].inside_tip_until;
    assert.ok(new Date(tipAfter2).getTime() > new Date(tipAfter1).getTime(), 'Second retainer batch stacks duration additively.');

    // District chat emits on district:<loc>, never global 'chat'
    let leakedToCity = false;
    let seenOnDocks = false;
    const onCity = () => { leakedToCity = true; };
    const onDocks = (ev) => { if (ev?.text === 'Quiet on Pier 4') seenOnDocks = true; };
    G.bus.on('chat', onCity);
    G.bus.on('district:docks', onDocks);
    try {
      const dc = await req('POST', '/v1/chat/district', don.token, { text: 'Quiet on Pier 4' });
      assert.equal(dc.status, 200);
      assert.equal(seenOnDocks, true);
      assert.equal(leakedToCity, false, 'District chat must not leak onto global city chat.');
    } finally {
      G.bus.off('chat', onCity);
      G.bus.off('district:docks', onDocks);
    }

    // Skills: learn tier-1 + tier-2 combat, trigger Tier-2 tactical active, and cash respec!
    await pool.query(
      "INSERT INTO character_disciplines (character_id, discipline, xp) VALUES ($1, 'iron', 100) ON CONFLICT DO NOTHING",
      [don.character.id],
    );
    assert.equal((await req('POST', '/v1/skills/bruiser', don.token, {})).status, 200);
    assert.equal((await req('POST', '/v1/skills/doctors_friend', don.token, {})).status, 200);

    await pool.query('UPDATE characters SET health=60 WHERE id=$1', [don.character.id]);
    const actT2 = await req('POST', '/v1/skills/active/field_stitch', don.token, {});
    assert.equal(actT2.status, 200, JSON.stringify(actT2.json));
    assert.equal(actT2.json.op, 'skill_tier2_active');
    const hpNow = (await req('GET', '/v1/me', don.token)).json.character.health;
    assert.ok(hpNow > 60, 'field_stitch tactical active restores health.');

    const cashUnlearn = await req('POST', '/v1/skills/respec/doctors_friend', don.token, { currency: 'cash' });
    assert.equal(cashUnlearn.status, 200, JSON.stringify(cashUnlearn.json));
    await pool.query('UPDATE characters SET respec_at=NULL WHERE id=$1', [don.character.id]);
    const cashFullRespec = await req('POST', '/v1/skills/respec', don.token, { currency: 'cash' });
    assert.equal(cashFullRespec.status, 200, JSON.stringify(cashFullRespec.json));

    // Ring L25+ Duel stamps rattled_until in character_tactical_state on the loser
    await pool.query("UPDATE characters SET path='ring' WHERE id IN ($1,$2)", [don.character.id, rival.character.id]);
    await req('POST', '/v1/duels/list', rival.token, { limit: 25000 });
    await req('POST', '/v1/duels/list', don.token, { limit: 25000 });
    const dl = await req('POST', `/v1/duels/${rival.character.id}`, don.token, { amount: 10000 });
    assert.equal(dl.status, 200, JSON.stringify(dl.json));
    const rattledCount = (await pool.query(
      'SELECT COUNT(*) n FROM character_tactical_state WHERE actor_id IN ($1,$2) AND rattled_until > now()',
      [don.character.id, rival.character.id],
    )).rows[0].n;
    assert.equal(Number(rattledCount), 1, 'Ring L25+ duel loser receives tactical rattled_until debuff.');
  }

  // ── Pillar 2 & 3: Worldgraph Scrap Steel Crafting, Armor Kit, 3-Slot Gear Loadout & Starter Salvage Forge, City Opportunities ──
  {
    const salvageCarId = await grantCar(don.character.id, 'sedan', 0);
    const salv = await req('POST', `/v1/garage/${salvageCarId}/salvage`, don.token, {});
    assert.equal(salv.status, 200, JSON.stringify(salv.json));

    // Seed sufficient workshop materials to forge starter salvage gear AND craft a chassis armor kit
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await grantMaterial(client, { scope: 'account', id: don.accountId }, 'mat:scrap_steel', 12);
      await grantMaterial(client, { scope: 'account', id: don.accountId }, 'mat:salvage_parts', 10);
      await grantMaterial(client, { scope: 'account', id: don.accountId }, 'mat:wire', 8);
      for (const distId of ['docks', 'canal', 'neon', 'brick', 'foundry', 'cathedral']) {
        await mintItem(client, { scope: 'account', id: don.accountId }, `item:district_${distId}_keepsake`);
      }
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const ks = await districtKeepsakesOf(pool, don.accountId, don.character.id);
    assert.equal(ks.length, 6, 'All 6 district story keepsakes register cleanly.');

    await req('POST', '/v1/travel/foundry', don.token, {});
    const craftKit = await req('POST', '/v1/worldgraph/recipes/recipe:chassis_armor_kit/craft', don.token, {});
    assert.equal(craftKit.status, 200, JSON.stringify(craftKit.json));
    await req('POST', '/v1/travel/docks', don.token, {});

    const damagedCarId = await grantCar(don.character.id, 'coupe', 50);
    const applyKit = await req('POST', `/v1/garage/${damagedCarId}/armor-kit`, don.token, {});
    assert.equal(applyKit.status, 200, JSON.stringify(applyKit.json));
    assert.equal(applyKit.json.op, 'garage_armor_kit');
    assert.equal(applyKit.json.previousDamage, 50);
    assert.equal(applyKit.json.dmg, 0);

    // Starter salvage gear forge + 3-slot loadout cap
    const forgeShoe = await req('POST', '/v1/gear/hshoe/craft', don.token, {});
    assert.equal(forgeShoe.status, 200, JSON.stringify(forgeShoe.json));
    assert.equal(forgeShoe.json.op, 'gear_craft_salvage');
    await req('POST', '/v1/gear/loupe/craft', don.token, {});
    await req('POST', '/v1/gear/blade/craft', don.token, {});
    const fourthGear = 'deck';
    await pool.query('INSERT INTO account_gear (account_id, gear_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [don.accountId, fourthGear]);

    const overCap = await req('POST', '/v1/gear/loadout', don.token, { gearIds: ['hshoe', 'loupe', 'blade', fourthGear] });
    assert.equal(overCap.status, 400);
    const validLoadout = await req('POST', '/v1/gear/loadout', don.token, { gearIds: ['hshoe', 'loupe', fourthGear] });
    assert.equal(validLoadout.status, 200, JSON.stringify(validLoadout.json));
    assert.deepEqual(validLoadout.json.loadout, ['hshoe', 'loupe', fourthGear]);

    const cityOpps = await req('GET', '/v1/city/opportunities', don.token);
    assert.equal(cityOpps.status, 200, JSON.stringify(cityOpps.json));
    assert.ok(Array.isArray(cityOpps.json.mysteries) && Array.isArray(cityOpps.json.recipes));
  }

  // ── Pillar 4: Independent Solo vs Crew Heist Clocks, L35+ Cracked Pattern 1-Click Crime, L41-48 Missions & Tier-6 Career ──
  {
    const soloRes = await req('POST', '/v1/heist', don.token, {});
    assert.equal(soloRes.status, 200, JSON.stringify(soloRes.json));
    await pool.query('UPDATE characters SET jail_until=NULL, energy=200 WHERE id=$1', [don.character.id]);
    const planCrew = await req('POST', '/v1/heists/plan', don.token, { job: 'payroll', role: 'muscle' });
    assert.equal(planCrew.status, 200, `Solo heist cooldown must not block crew heist planning: ${JSON.stringify(planCrew.json)}`);
    await req('POST', `/v1/heists/${planCrew.json.heistId || (await req('GET', '/v1/heists', don.token)).json.mine?.id}/leave`, don.token, {});

    // Seed cracked_until for vaultjob -> verify L35+ crime executes in 1 click without minigame payload!
    await pool.query(
      `INSERT INTO crime_cracked_patterns (account_id, crime_id, clean_wins, cracked_until)
       VALUES ($1, 'vaultjob', 3, now() + interval '2 hours')
       ON CONFLICT (account_id, crime_id) DO UPDATE SET clean_wins=3, cracked_until = now() + interval '2 hours'`,
      [don.accountId],
    );
    await pool.query('UPDATE characters SET jail_until=NULL, nerve=100 WHERE id=$1', [don.character.id]);
    const fastVault = await req('POST', '/v1/crimes/vaultjob', don.token, { approach: 'standard' });
    assert.equal(fastVault.status, 200, `Cracked L35+ crime should execute without minigame: ${JSON.stringify(fastVault.json)}`);
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [don.character.id]);

    const rulesRes = (await req('GET', '/v1/rules')).json;
    assert.ok(rulesRes.missions.some((m) => m.id === 'm37' && (m.req?.level ?? m.req?.lvl) === 41));
    assert.ok(rulesRes.missions.some((m) => m.id === 'm38' && (m.req?.level ?? m.req?.lvl) === 43));
    assert.ok(rulesRes.missions.some((m) => m.id === 'm39' && (m.req?.level ?? m.req?.lvl) === 48));
    const careerRes = (await req('GET', '/v1/career', don.token)).json;
    assert.ok((careerRes.tiers || []).some((t) => t.id === 'commission_boss'), 'Career ladder includes Tier-6 Commission Boss.');
  }

  // ── Pillar 5: Unified RICO Exposure, Secret Info Broker & High-Impact Expose, Guard Soldier Wanted Intercept ──
  {
    await pool.query('UPDATE characters SET heat=85, heat_exposure=600 WHERE id=$1', [don.character.id]);
    const lawBefore = (await req('GET', '/v1/law', don.token)).json;
    assert.ok(lawBefore.exposure >= 600);
    const clr = await req('POST', '/v1/syndicate/rico/clear', don.token, { mode: 'counsel_retainer' });
    assert.equal(clr.status, 200, JSON.stringify(clr.json));
    const lawAfter = (await req('GET', '/v1/law', don.token)).json;
    assert.ok(lawAfter.exposure < lawBefore.exposure, 'Clearing RICO reduces Law heat_exposure.');

    // Secret Info Broker sale + Secret Bureau Expose impact
    const sec1 = crypto.randomUUID(), sec2 = crypto.randomUUID();
    await pool.query(
      `INSERT INTO secrets (id, holder_character, target_account, target_name, kind, expires_at)
       VALUES ($1, $2, $3, $4, 'launderer', now() + interval '24 hours'),
              ($5, $2, $3, $4, 'killer', now() + interval '24 hours')`,
      [sec1, don.character.id, rival.accountId, rival.character.name, sec2],
    );
    const brokerSale = await req('POST', `/v1/secrets/${sec1}/sell`, don.token, {});
    assert.equal(brokerSale.status, 200, JSON.stringify(brokerSale.json));
    assert.equal(brokerSale.json.op, 'secret_broker');
    assert.ok(brokerSale.json.pay > 0);

    const expBefore = Number((await pool.query('SELECT heat_exposure FROM characters WHERE id=$1', [rival.character.id])).rows[0].heat_exposure || 0);
    const exposeRes = await req('POST', `/v1/secrets/${sec2}/expose`, don.token, {});
    assert.equal(exposeRes.status, 200, JSON.stringify(exposeRes.json));
    const expAfter = Number((await pool.query('SELECT heat_exposure FROM characters WHERE id=$1', [rival.character.id])).rows[0].heat_exposure || 0);
    assert.ok(expAfter - expBefore >= 350, 'Exposing a secret inflicts >= 350 federal RICO exposure.');

    // Guard soldier intercepts huntWanted lethal hit
    const guardTarget = await mkHuman('Wanted Mark');
    await setLevel(guardTarget.character.id, 20);
    await pool.query("UPDATE characters SET wanted_until = now() + interval '4 hours' WHERE id=$1", [guardTarget.character.id]);
    const sId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO soldiers (id, character_id, name, trait, alive)
       VALUES ($1, $2, 'Frankie Shield', 'loyal', true)`,
      [sId, guardTarget.character.id],
    );
    await pool.query(
      'INSERT INTO soldier_guard_duties (actor_id, soldier_id) VALUES ($1, $2)',
      [guardTarget.character.id, sId],
    );
    await req('POST', '/v1/travel/canal', guard.token, {});
    const origRand = Math.random;
    try {
      Math.random = () => 0.001; // force hunter hit
      const hw = await huntWanted(pool);
      assert.ok(hw.absorbed >= 1, 'Guard soldier intercepts lethal wanted hunter shot.');
    } finally {
      Math.random = origRand;
    }
    const stillAlive = (await pool.query('SELECT alive FROM characters WHERE id=$1', [guardTarget.character.id])).rows[0].alive;
    assert.equal(stillAlive, true);
  }

  // ── Pillar 6: Physical Front Geography, Relocation, District Policy, Protection Skim, Defiance & Convoy Shop Restock ──
  let rivalFrontId = null;
  let donGangId = null;
  let rivalGangId = null;
  {
    const g1 = await req('POST', '/v1/gangs', don.token, { name: 'Salvino Syndicate', tag: 'SLV' });
    assert.equal(g1.status, 200, JSON.stringify(g1.json));
    donGangId = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [don.character.id])).rows[0].gang_id;

    const g2 = await req('POST', '/v1/gangs', rival.token, { name: 'Mancuso Crew', tag: 'MNC' });
    assert.equal(g2.status, 200, JSON.stringify(g2.json));
    rivalGangId = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [rival.character.id])).rows[0].gang_id;

    await req('POST', '/v1/gangs/tribute', don.token, { amount: 1500000 });
    await req('POST', '/v1/gangs/tribute', rival.token, { amount: 1500000 });

    // Salvino holds canal and sets a 6% (600 bps) protection pad
    await pool.query("UPDATE districts SET npc_holder=NULL, holder_gang=$1, garrison=250000 WHERE id='canal'", [donGangId]);
    const polRes = await req('POST', '/v1/territory/canal/policy', don.token, { protectionBps: 600 });
    assert.equal(polRes.status, 200, JSON.stringify(polRes.json));
    assert.equal(polRes.json.protectionBps, 600);

    // Rival buys a front in docks, relocates it to canal, accrues 4h income, and collects -> 6% goes to SLV treasury!
    const bizKind = (await req('GET', '/v1/catalog', rival.token)).json.businesses[0].kind;
    const buyBiz = await req('POST', `/v1/business/${bizKind}/buy`, rival.token, {});
    assert.equal(buyBiz.status, 200, JSON.stringify(buyBiz.json));
    rivalFrontId = (await req('GET', '/v1/business', rival.token)).json.businesses[0].id;

    const reloc = await req('POST', `/v1/business/${rivalFrontId}/relocate`, rival.token, { district: 'canal' });
    assert.equal(reloc.status, 200, JSON.stringify(reloc.json));
    assert.equal(reloc.json.op, 'business_relocate');

    await pool.query("UPDATE businesses SET last_collect_at = now() - interval '6 hours' WHERE id=$1", [rivalFrontId]);
    const treasBefore = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [donGangId])).rows[0].treasury);
    const colRes = await req('POST', '/v1/business/collect', rival.token, {});
    assert.equal(colRes.status, 200, JSON.stringify(colRes.json));
    const treasAfter = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [donGangId])).rows[0].treasury);
    assert.ok(treasAfter > treasBefore, 'District holder family receives protection:pad skim on rival front collection.');

    const defy = await req('POST', `/v1/business/${rivalFrontId}/defiance`, rival.token, { refuse: true });
    assert.equal(defy.status, 200, JSON.stringify(defy.json));
    assert.equal(defy.json.refuseProtection, true);

    // Convoy arrival restocks destination shop liquidity & bumps district_pulse
    await req('POST', '/v1/travel/canal', rival.token, {});
    await req('POST', '/v1/goods/buy', rival.token, { goodId: 'gin', qty: 10 });
    await req('POST', '/v1/travel/docks', rival.token, {});
    const boughtBefore = Number((await pool.query("SELECT bought FROM goods_market_liquidity WHERE district='canal' AND good_id='gin'")).rows[0]?.bought || 0);
    assert.equal(boughtBefore, 10);

    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [don.character.id]);
    await req('POST', '/v1/goods/buy', don.token, { goodId: 'gin', qty: 8 });
    const openCv = await req('POST', '/v1/convoy', don.token, { to: 'canal', goodId: 'gin', qty: 8 });
    assert.equal(openCv.status, 200, JSON.stringify(openCv.json));
    const depCv = await req('POST', '/v1/convoy/depart', don.token, { guards: 'crew', insure: false });
    assert.equal(depCv.status, 200, JSON.stringify(depCv.json));
    const cvId = (await req('GET', '/v1/convoys', don.token)).json.mine.id;
    await pool.query("UPDATE convoys SET arrives_at = now() - interval '1 minute' WHERE id=$1", [cvId]);
    await req('POST', '/v1/travel/canal', don.token, {});
    const colCv = await req('POST', `/v1/convoy/${cvId}/collect`, don.token, {});
    assert.equal(colCv.status, 200, JSON.stringify(colCv.json));
    const boughtAfter = Number((await pool.query("SELECT bought FROM goods_market_liquidity WHERE district='canal' AND good_id='gin'")).rows[0]?.bought || 0);
    assert.ok(boughtAfter < boughtBefore, `Convoy arrival restocks destination shop stock (${boughtBefore} -> ${boughtAfter} bought).`);
    const pulseRows = (await pool.query("SELECT freight_landed FROM district_pulse WHERE district='canal' AND freight_landed > 0")).rows;
    assert.ok(pulseRows.length > 0, 'Convoy arrival increments destination district_pulse.freight_landed.');
    await req('POST', '/v1/travel/docks', don.token, {});
  }

  // ── Pillar 7: Bodyguard 20m Trauma & Hazard Escrow, Vinnie Sit-Down Contract Buyout, Sabotage Bounties ──
  {
    assert.equal(M3.BODYGUARD_HOSP_MS, 20 * 60 * 1000);
    await req('POST', '/v1/bodyguard/offer', guard.token, { price: 15000 });
    const hireBg = await req('POST', `/v1/bodyguard/hire/${guard.character.id}`, don.token, { hazardBonus: 25000 });
    assert.equal(hireBg.status, 200, JSON.stringify(hireBg.json));

    // Rival places a search on Don and fires -> guard absorbs, takes 20m trauma, and receives $25k hazard escrow!
    await pool.query("INSERT INTO searches (hunter, target, started_at) VALUES ($1, $2, now() - interval '4 hours') ON CONFLICT DO NOTHING", [rival.character.id, don.character.id]);
    await grantAmmo(rival.character.id, 40000);
    const bestGunId = (await req('GET', '/v1/rules')).json.guns.at(-1).id;
    assert.equal((await req('POST', `/v1/armory/gun/${bestGunId}/buy`, rival.token, {})).status, 200);
    await req('POST', `/v1/armory/gun/${bestGunId}/equip`, rival.token, {});
    const guardCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [guard.character.id])).rows[0].cash);
    const shot = await req('POST', `/v1/streets/${don.character.id}/fire`, rival.token, { rounds: 30000 });
    assert.equal(shot.status, 200, JSON.stringify(shot.json));
    assert.equal(shot.json.absorbed, true, JSON.stringify(shot.json));
    const guardCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [guard.character.id])).rows[0].cash);
    assert.equal(guardCashAfter - guardCashBefore, 24500, 'Bodyguard receives net escrowed hazardBonus (after 2% house take) upon absorbing a shot.');

    // Rival posts a bounty on Don -> Don buys it out via Vinnie Sit-Down -> 24h immunity blocks immediate re-bounty!
    const bPost = await req('POST', `/v1/streets/${don.character.id}/bounty`, rival.token, { amount: 20000, kind: 'hospitalize' });
    assert.equal(bPost.status, 200, JSON.stringify(bPost.json));
    const buyout = await req('POST', '/v1/contracts/hospitalize/buyout', don.token, {});
    assert.equal(buyout.status, 200, JSON.stringify(buyout.json));
    assert.equal(buyout.json.op, 'contract_buyout');
    const rebounty = await req('POST', `/v1/streets/${don.character.id}/bounty`, rival.token, { amount: 20000, kind: 'hospitalize' });
    assert.equal(rebounty.status, 400, '24h sit-down immunity blocks immediate re-bounty of the bought-out kind.');

    // Infrastructure Sabotage Contract: Don posts $30,000 on Rival's front -> Guard torches Rival's front -> auto-paid!
    await pool.query('UPDATE characters SET hosp_until=NULL, jail_until=NULL, energy=200, nerve=100, muscle=110, cunning=110 WHERE id=$1', [guard.character.id]);
    const sabPost = await req('POST', '/v1/contracts/sabotage', don.token, {
      targetKind: 'front',
      targetId: rivalFrontId,
      reward: 30000,
    });
    assert.equal(sabPost.status, 200, JSON.stringify(sabPost.json));
    assert.equal(sabPost.json.op, 'sabotage_post');

    await req('POST', '/v1/travel/canal', guard.token, {});
    const origRand = Math.random;
    let torchRes;
    try {
      Math.random = () => 0.01;
      torchRes = await req('POST', `/v1/business/${rivalFrontId}/torch`, guard.token, {});
    } finally {
      Math.random = origRand;
    }
    assert.equal(torchRes.status, 200, JSON.stringify(torchRes.json));
    assert.equal(torchRes.json.win, true);
    const sabRow = (await pool.query('SELECT status, claimed_by FROM sabotage_contracts WHERE id=$1', [sabPost.json.id])).rows[0];
    assert.equal(sabRow.status, 'claimed', 'Sabotage contract auto-settles when target front is torched.');
    assert.equal(sabRow.claimed_by, guard.character.id);
  }

  // ── Pillar 8: Megaproject Treasury & Monument Era, Commission Lobby Pot, Street Deed Offers, Velvet Rope & War Book, Season Decompression ──
  {
    // 1) Megaproject Treasury contribution -> finishes project -> triggers 14-day Monument Era
    await req('POST', '/v1/megaproject/cash', don.token, { amount: 25000 });
    await pool.query('UPDATE megaprojects SET progress = GREATEST(0, target - 50000) WHERE completed_at IS NULL');
    const mgTreas = await req('POST', '/v1/megaproject/treasury', don.token, { amount: 50000 });
    assert.equal(mgTreas.status, 200, JSON.stringify(mgTreas.json));
    assert.equal(mgTreas.json.op, 'megaproject_treasury');
    const eraRows = (await pool.query('SELECT * FROM megaprojects WHERE era_until > now()')).rows;
    assert.ok(eraRows.length >= 1, 'Completing a Megaproject activates a 14-day Monument Era.');

    // 2) Commission Lobby Pot + settlement
    const lobPost = await req('POST', '/v1/commission/lobby', don.token, {
      motionKind: 'decree',
      motionId: 'pax',
      amount: 50000,
      fromTreasury: true,
    });
    assert.equal(lobPost.status, 200, JSON.stringify(lobPost.json));
    const lobBoard = await req('GET', '/v1/commission/lobby', don.token);
    assert.equal(lobBoard.status, 200);
    assert.ok((lobBoard.json.pots || []).length >= 1);
    await pool.query('UPDATE commission_lobby_pots SET week = $1 WHERE id = $2', [weekOf() - 1, lobPost.json.id]);
    await settleProposals(pool);

    // 3) Street Deed Bid Book: Don holds a street deed -> Bidder escrows $120,000 offer -> Don accepts -> deed transfers!
    await pool.query(
      `INSERT INTO street_deeds (account_id, name, name_lc, district)
       VALUES ($1, 'Salvino Row', 'salvino row', 'docks')
       ON CONFLICT (account_id) DO NOTHING`,
      [don.accountId],
    );
    const offerPost = await req('POST', '/v1/deeds/offers', bidder.token, {
      streetName: 'Salvino Row',
      amount: 120000,
    });
    assert.equal(offerPost.status, 200, JSON.stringify(offerPost.json));
    assert.equal(offerPost.json.op, 'deed_offer_post');

    const acceptOffer = await req('POST', `/v1/deeds/offers/${offerPost.json.id}/accept`, don.token, {});
    assert.equal(acceptOffer.status, 200, JSON.stringify(acceptOffer.json));
    assert.equal(acceptOffer.json.op, 'deed_offer_accept');
    const newOwner = (await pool.query("SELECT account_id FROM street_deeds WHERE name_lc='salvino row'")).rows[0].account_id;
    assert.equal(newOwner, bidder.accountId, 'Accepted street deed offer transfers ownership to the bidder.');

    // 4) Velvet Rope VIP Pass + Parimutuel Syndicate War Book
    await req('POST', '/v1/travel/neon', bidder.token, {});
    const vpRes = await req('POST', '/v1/casino/velvet-rope', bidder.token, {});
    assert.equal(vpRes.status, 200, JSON.stringify(vpRes.json));
    assert.equal(vpRes.json.op, 'casino_velvet');
    // Fight-fix anti-abuse cap remains $5,000 even with Velvet Rope; Velvet Rope unlocks high-stakes tables (Craps/Dice).
    const fight50k = await req('POST', '/v1/casino/fight', bidder.token, { side: 'a', amount: 50000 });
    assert.equal(fight50k.status, 400);
    assert.equal(fight50k.json.error, 'max', 'Velvet Rope must not bypass weekly fight-fix cap');
    const fight5k = await req('POST', '/v1/casino/fight', bidder.token, { side: 'a', amount: 5000 });
    assert.equal(fight5k.status, 200, `Weekly fight bet within cap succeeds: ${JSON.stringify(fight5k.json)}`);
    const highDice = await req('POST', '/v1/casino/dice', bidder.token, { amount: 300000 });
    assert.equal(highDice.status, 200, `Velvet Rope unlocks high-stakes table bets above $250k: ${JSON.stringify(highDice.json)}`);

    // Declare war between Salvino Syndicate & Mancuso Crew -> War Book pool opens automatically -> place bets -> settle!
    const declWar = await req('POST', `/v1/gangs/war/${rivalGangId}`, don.token, { mode: 'skirmish' });
    assert.equal(declWar.status, 200, JSON.stringify(declWar.json));
    const wbBoard = await req('GET', '/v1/casino/war-book', bidder.token);
    assert.equal(wbBoard.status, 200);
    const openPool = (wbBoard.json.pools || []).find((p) => p.status === 'open');
    assert.ok(openPool, 'Declaring a family war automatically opens a Syndicate War Book pool.');

    const betA = await req('POST', `/v1/casino/war-book/${openPool.id}/bet`, bidder.token, { side: 'a', amount: 40000 });
    assert.equal(betA.status, 200, JSON.stringify(betA.json));
    const betB = await req('POST', `/v1/casino/war-book/${openPool.id}/bet`, guard.token, { side: 'b', amount: 20000 });
    assert.equal(betB.status, 200, JSON.stringify(betB.json));

    await pool.query("UPDATE gangs SET war_score_us = 5, war_score_them = 1, war_until = now() - interval '1 minute' WHERE id = $1", [donGangId]);
    await pool.query("UPDATE gangs SET war_score_us = 1, war_score_them = 5, war_until = now() - interval '1 minute' WHERE id = $1", [rivalGangId]);
    const settled = await settleWars(pool);
    assert.ok(settled.settled >= 1, 'settleWars resolves expired family PvP wars and settles the War Book pool.');
    const poolStatus = (await pool.query('SELECT status FROM war_book_pools WHERE id=$1', [openPool.id])).rows[0].status;
    assert.equal(poolStatus, 'settled');
  }

  // ── Pillar 9 & 10: Spatial Map, Contested Events, Capo Directives, Consigliere Zero-Write Ops & WS Push, AgentTurn Concession Refund, /v1/arena Season Cups ──
  {
    const mapRes = await req('GET', '/v1/map', don.token);
    assert.equal(mapRes.status, 200);
    assert.equal(mapRes.json.currentDistrict, 'docks');
    assert.ok(mapRes.json.districts.some((d) => d.id === 'docks' && d.isHere === true));
    assert.ok(mapRes.json.districts.some((d) => d.id === 'canal' && d.protectionBps === 600));

    const evRes = await req('GET', '/v1/events');
    assert.equal(evRes.status, 200);
    assert.ok(Array.isArray(evRes.json.events));

    // Capo Standing Directives
    const dirSet = await req('POST', '/v1/syndicate/directives', don.token, {
      autoSafeRounds: true,
      autoPadUpkeep: true,
      autoRepayMarker: false,
      priorityLoop: 'empire',
      dailySpendCap: 250000,
    });
    assert.equal(dirSet.status, 200, JSON.stringify(dirSet.json));
    assert.equal(dirSet.json.op, 'capo_directives');
    await sweepCapoDirectives(pool);

    // Consigliere read-only get_syndicate_operations + WS push on prepare_bank_deposit
    const allScopes = ((await req('GET', '/v1/gateway/scopes', don.token)).json.scopes || []).map((s) => s.id || s);
    const rawConn = await app.inject({
      method: 'POST',
      url: '/v1/gateway/connections',
      headers: { authorization: `Bearer ${don.token}`, 'content-type': 'application/json' },
      payload: { provider: 'mcp', label: 'Wave8 Consigliere', scopes: allScopes },
    });
    assert.equal(rawConn.statusCode, 200, rawConn.body);
    const ogw = rawConn.json().token;

    const txCountBefore = Number((await pool.query('SELECT COUNT(*) n FROM transactions')).rows[0].n);
    const opsRead = await req('POST', '/mcp', null, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_syndicate_operations', arguments: {} },
    }, { authorization: `Bearer ${ogw}` });
    assert.equal(opsRead.status, 200, JSON.stringify(opsRead.json));
    assert.equal(opsRead.json.result?.isError, undefined);
    const txCountAfter = Number((await pool.query('SELECT COUNT(*) n FROM transactions')).rows[0].n);
    assert.equal(txCountAfter, txCountBefore, 'get_syndicate_operations performs zero ledger writes.');

    let wsProposalPushed = false;
    const onDonMe = (ev) => { if (ev?.type === 'consigliere_proposal') wsProposalPushed = true; };
    G.bus.on(`me:${don.character.id}`, onDonMe);
    try {
      const prepCall = await req('POST', '/mcp', null, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'prepare_transaction', arguments: { action: 'bank_deposit', amount: 10000 } },
      }, { authorization: `Bearer ${ogw}` });
      assert.equal(prepCall.status, 200);
      assert.equal(wsProposalPushed, true, 'Preparing a Consigliere proposal pushes a live WS event to the owner.');
    } finally {
      G.bus.off(`me:${don.character.id}`, onDonMe);
    }

    // AgentTurn outbid concession refund via /v1/agent/act
    const concBoard = (await req('GET', '/v1/concessions', agentA.token)).json;
    const conc = concBoard.concessions[0];
    const bid1 = await req('POST', `/v1/concessions/${conc.id}/bid`, agentA.token, { amount: conc.minNextBid || 50000 });
    assert.equal(bid1.status, 200, JSON.stringify(bid1.json));
    const bid2 = await req('POST', `/v1/concessions/${conc.id}/bid`, don.token, { amount: (conc.minNextBid || 50000) + 25000 });
    assert.equal(bid2.status, 200, JSON.stringify(bid2.json));

    const turn = (await req('GET', '/v1/agent/turn', agentA.token)).json;
    const refundAct = turn.actions.find((a) => a.id === 'concession:refund');
    assert.ok(refundAct, 'agentTurn surfaces executable concession:refund when agent is outbid.');
    const actRes = await req('POST', '/v1/agent/act', agentA.token, {
      turnId: turn.turnId,
      actionId: 'concession:refund',
    });
    assert.equal(actRes.status, 200, JSON.stringify(actRes.json));
    assert.equal(actRes.json.result?.op, 'concession_refund');

    // Public /v1/arena includes seasonCups, empireNetWorthBand & strategyDossier
    const arenaRes = await req('GET', '/v1/arena');
    assert.equal(arenaRes.status, 200);
    assert.ok(arenaRes.json.seasonCups, '/v1/arena publishes seasonCups.');
    const alphaEntry = (arenaRes.json.leaderboard || []).find((a) => a.name === agentA.character.name);
    assert.ok(alphaEntry?.wealthBand && alphaEntry?.empireHoldings, 'Arena agent entry carries total-empire wealthBand & empireHoldings.');
    assert.ok(alphaEntry?.dossier?.topLoop, 'Arena agent entry carries strategy dossier.');
  }

  // ── Season Rollover Decompression + Expiry Sweeps + All 48 §10.4 Ledger Invariants ──
  {
    await grantCash(don.character.id, 3000000);
    assert.equal((await req('POST', '/v1/gangs/tribute', don.token, { amount: 2500000 })).status, 200);
    const curSeason = Number((await pool.query('SELECT season FROM characters WHERE id=$1', [don.character.id])).rows[0].season || 0);
    const roll = await runSeasonRollover(pool, { season: curSeason + 1 });
    assert.ok(roll.converted >= 1, 'Season rollover converts active characters and runs decompression cleanly.');

    await sweepDueConcessions(pool);
    await sweepExpiredBodyguardEscrow(pool);
    await sweepExpiredSabotage(pool);
    await sweepExpiredDeedOffers(pool);

    const inv = await runLedgerInvariants(pool, { alert: false });
    if (!inv.ok) {
      console.error('§10.4 DRIFT:', JSON.stringify(inv.checks.filter((c) => !c.ok), null, 2));
    }
    assert.equal(inv.ok, true, 'All 48 §10.4 ledger & escrow conservation checks hold at drift 0.');
    assert.equal(inv.checks.length, 48, `Expected 48 §10.4 checks, saw ${inv.checks.length}.`);
  }

  console.log('✅ Wave 8 end-to-end integration suite passed — all 10 pillars + 48 §10.4 checks verified at drift 0.');
} finally {
  await app.close();
}
