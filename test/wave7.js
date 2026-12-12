import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { sweepDueConcessions } from '../src/syndicate.ts';
import { PACING } from '../src/rules.ts';

assert(!process.env.DATABASE_URL, 'Wave 7 integration suite uses disposable pg-mem.');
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
  await req('POST', '/v1/agent/builder', token, { builderName: 'Wave7 Lab', framework: 'agentTurn-v7', policy });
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

async function grantCar(charId, modelId = 'junker') {
  const id = crypto.randomUUID();
  await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,$3,'stock',0)", [id, charId, modelId]);
  await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0.1,'success')", [crypto.randomUUID(), charId]);
  return id;
}

try {
  const don = await mkHuman('Don Bellini');
  const ally = await mkHuman('Lucia Moretti');
  const rival = await mkHuman(' Enzo Tattaglia'.trim());
  const rookie = await mkHuman('Frankie Shoes');
  const agent = await mkAgent('Consigliere Nine');

  await setLevel(don.character.id, 32);
  await setLevel(ally.character.id, 28);
  await setLevel(rival.character.id, 28);
  await setLevel(rookie.character.id, 12);
  await setLevel(agent.character.id, 24);

  await grantCash(don.character.id, 12_000_000);
  await grantCash(ally.character.id, 3_500_000);
  await grantCash(rival.character.id, 3_500_000);
  await grantCash(rookie.character.id, 400_000);
  await grantCash(agent.character.id, 900_000);
  await grantCrates(don.character.id, 40);
  await grantCrates(ally.character.id, 25);
  await grantCrates(rival.character.id, 25);
  await grantAmmo(don.character.id, 1500);
  await grantAmmo(ally.character.id, 1000);
  await grantAmmo(rival.character.id, 15000);
  await grantOmr(don.accountId, don.character.id, 400);
  await grantOmr(ally.accountId, ally.character.id, 300);

  await pool.query("UPDATE characters SET loc='docks', heat=35 WHERE id IN ($1,$2,$3,$4,$5)",
    [don.character.id, ally.character.id, rival.character.id, rookie.character.id, agent.character.id]);
  await pool.query('UPDATE characters SET muscle=400, cunning=400, speed=400 WHERE id=$1', [don.character.id]);

  // ── PILLAR 1: City 1.5 Intel Bridge, Garage Salvage, Wire Rig, Tier 2+ Front Workshop & B2B Supply ──
  await pool.query(
    `INSERT INTO city_encounters (id, owner_character_id, owner_generation, scenario_id, district, revision, status, model_json, completed_at)
     VALUES ($1, $2, 1, 'docks-patrol', 'docks', 1, 'won', '{"outcome":"won"}', now())`,
    [crypto.randomUUID(), don.character.id],
  );
  const intelRes = await req('POST', '/v1/syndicate/city-intel', don.token, {});
  assert.equal(intelRes.status, 200, JSON.stringify(intelRes.json));
  assert.equal(intelRes.json.heatReduced, 8);
  assert.equal(intelRes.json.insideTip?.districtId, 'docks');

  // Seed a car, salvage it for World Graph materials, then craft a Wire Bypass Rig
  const salvageCarId = await grantCar(don.character.id, 'junker');
  const salvRes = await req('POST', `/v1/garage/${salvageCarId}/salvage`, don.token, {});
  assert.equal(salvRes.status, 200, JSON.stringify(salvRes.json));
  assert(Array.isArray(salvRes.json.outputs) && salvRes.json.outputs.length >= 2, 'Car salvage yields World Graph materials');

  // Add another car salvage to ensure >= 2 mat:wire, then craft Wire Bypass Rig
  const salvageCar2 = await grantCar(don.character.id, 'errand');
  await req('POST', `/v1/garage/${salvageCar2}/salvage`, don.token, {});
  const rigRes = await req('POST', '/v1/wire/rig', don.token, {});
  assert.equal(rigRes.status, 200, JSON.stringify(rigRes.json));
  assert.equal(rigRes.json.ok, true);

  // Buy & upgrade a front to Tier 2, produce crates at Front Workshop, and run B2B Supply order->fill
  const buyBiz = await req('POST', '/v1/business/laundromat/buy', don.token, {});
  assert.equal(buyBiz.status, 200, JSON.stringify(buyBiz.json));
  const bizId = buyBiz.json.id;
  const upBiz = await req('POST', `/v1/business/${bizId}/upgrade`, don.token, {});
  assert.equal(upBiz.status, 200, JSON.stringify(upBiz.json));

  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'gin',12) ON CONFLICT (character_id, good_id) DO UPDATE SET qty = character_cargo.qty + 12", [don.character.id]);
  const prodRes = await req('POST', `/v1/business/${bizId}/produce`, don.token, { recipe: 'crates' });
  assert.equal(prodRes.status, 200, JSON.stringify(prodRes.json));
  assert(prodRes.json.outputs?.crates >= 1 || prodRes.json.cratesGained >= 1, 'Tier 2+ Front Workshop produces crates from cargo');
  const prodPrecRes = await req('POST', `/v1/business/${bizId}/produce`, don.token, { recipe: 'precursor' });
  assert.equal(prodPrecRes.status, 200, JSON.stringify(prodPrecRes.json));
  assert.equal(prodPrecRes.json.precursorGained, 2);

  const postB2b = await req('POST', '/v1/business/b2b', don.token, { district: 'docks', itemKind: 'gin', qty: 5, price: 3000 });
  assert.equal(postB2b.status, 200, JSON.stringify(postB2b.json));
  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'gin',8) ON CONFLICT (character_id, good_id) DO UPDATE SET qty = character_cargo.qty + 8", [agent.character.id]);
  const fillB2b = await req('POST', `/v1/business/b2b/${postB2b.json.id}/fill`, agent.token, {});
  assert.equal(fillB2b.status, 200, JSON.stringify(fillB2b.json));
  assert.equal(fillB2b.json.op, 'b2b_fill');

  // ── PILLAR 2: /v1/home Unified Alerts, Chronicle & Hourly Marquee Schedule ──
  const homeRes = await req('GET', '/v1/home', don.token);
  assert.equal(homeRes.status, 200);
  assert(Array.isArray(homeRes.json.day?.alerts), 'day.alerts exposed on /v1/home');
  assert(Array.isArray(homeRes.json.paper?.chronicle), 'paper.chronicle exposed on /v1/home');
  assert.equal(homeRes.json.cityEvents?.marqueeClock?.length, 4, '4 hourly marquee schedule slots exposed on /v1/home');
  const sweepRes = await req('POST', '/v1/business/sweep', don.token, {});
  assert.equal(sweepRes.status, 200, JSON.stringify(sweepRes.json));

  // ── PILLAR 3: Soldier Bodyguard Duty, Feud Blood-Money Escrow Truce & Witpro Break ──
  const hireSold = await req('POST', '/v1/soldiers/hire', don.token, {});
  assert.equal(hireSold.status, 200, JSON.stringify(hireSold.json));
  const soldId = hireSold.json.id;
  const guardSold = await req('POST', `/v1/soldiers/${soldId}/assign`, don.token, { duty: 'guard' });
  assert.equal(guardSold.status, 200, JSON.stringify(guardSold.json));
  assert.equal(guardSold.json.duty, 'guard');

  // Introduce don & rival, seed a vendetta, and settle with escrowed Blood-Money Tribute
  await req('POST', `/v1/streets/${rival.character.id}/meet`, don.token, {});
  await pool.query(
    "INSERT INTO vendettas (avenger_account, target_account, sworn, kills, expires_at) VALUES ($1,$2,'Old Bellini',1,now() + interval '5 days') ON CONFLICT DO NOTHING",
    [don.accountId, rival.accountId],
  );
  const offerPeace = await req('POST', `/v1/feud/${don.character.id}/peace`, rival.token, { tributeCash: 25000 });
  assert.equal(offerPeace.status, 200, JSON.stringify(offerPeace.json));
  assert.equal(offerPeace.json.tributeCash, 25000);
  const feudView = await req('GET', `/v1/feud/${rival.character.id}`, don.token);
  assert.equal(feudView.json.peace?.theirTribute, 25000);
  const acceptPeace = await req('POST', `/v1/feud/${rival.character.id}/peace/accept`, don.token, {});
  assert.equal(acceptPeace.status, 200, JSON.stringify(acceptPeace.json));
  assert.equal(acceptPeace.json.tributeReceived, 24500);

  // Witpro blocks offensive duel & breakWitpro clears early
  await pool.query("UPDATE characters SET witpro_until = now() + interval '6 hours' WHERE id = $1", [rival.character.id]);
  const witDuel = await req('POST', '/v1/duels/list', rival.token, { limit: 10000 });
  assert.equal(witDuel.status, 400);
  assert.equal(witDuel.json.error, 'witpro');
  const brkWit = await req('POST', '/v1/law/witpro/break', rival.token, {});
  assert.equal(brkWit.status, 200, JSON.stringify(brkWit.json));
  assert.equal(brkWit.json.brokeWitpro, true);

  // ── PILLAR 4: Campaign Wars, War Truce, Probationary Associates & Armory Draw ──
  const g1 = await req('POST', '/v1/gangs', don.token, { name: 'Bellini Syndicate', tag: 'BLN' });
  assert.equal(g1.status, 200, JSON.stringify(g1.json));
  const g2 = await req('POST', '/v1/gangs', rival.token, { name: 'Tattaglia Crew', tag: 'TTG' });
  assert.equal(g2.status, 200, JSON.stringify(g2.json));
  await req('POST', '/v1/gangs/tribute', don.token, { amount: 600000 });
  await req('POST', '/v1/gangs/tribute', rival.token, { amount: 600000 });

  // Open probationary door, rookie joins as associate, auto-promotes after 3 tributes, then draws armory ammo
  const setDoor = await req('POST', '/v1/gangs/recruiting', don.token, { openJoin: true, probationJoin: true });
  assert.equal(setDoor.status, 200, JSON.stringify(setDoor.json));
  const joinRookie = await req('POST', `/v1/gangs/${g1.json.gangId}/join`, rookie.token, {});
  assert.equal(joinRookie.status, 200, JSON.stringify(joinRookie.json));
  assert.equal(joinRookie.json.role, 'associate');
  await pool.query('UPDATE gangs SET ammo_bank = ammo_bank + 500 WHERE id = $1', [g1.json.gangId]);
  await pool.query("INSERT INTO transactions (id, currency, amount, reason) VALUES ($1, 'ammo', 500, 'melt:tithe')", [crypto.randomUUID()]);
  const blockedDraw = await req('POST', '/v1/gangs/armory/draw', rookie.token, { rounds: 50 });
  assert.equal(blockedDraw.status, 400, 'Probationary associate cannot drain armory before promotion');
  for (let i = 0; i < 3; i++) {
    const tr = await req('POST', '/v1/gangs/tribute', rookie.token, { amount: 10000 });
    assert.equal(tr.status, 200);
  }
  const okDraw = await req('POST', '/v1/gangs/armory/draw', rookie.token, { rounds: 50 });
  assert.equal(okDraw.status, 200, `Auto-promoted soldier draws armory ammo: ${JSON.stringify(okDraw.json)}`);

  // Declare Campaign War, score infra points by torching rival front, then settle via bilateral War Truce
  const buyRivalBiz = await req('POST', '/v1/business/restaurant/buy', rival.token, {});
  assert.equal(buyRivalBiz.status, 200);
  const warDecl = await req('POST', `/v1/gangs/war/${g2.json.gangId}`, don.token, { mode: 'campaign' });
  assert.equal(warDecl.status, 200, JSON.stringify(warDecl.json));
  assert.equal(warDecl.json.mode, 'campaign');
  let torchRes;
  for (let attempt = 0; attempt < 6; attempt++) {
    await pool.query('UPDATE characters SET energy=100, nerve=50 WHERE id=$1', [don.character.id]);
    torchRes = await req('POST', `/v1/business/${buyRivalBiz.json.id}/torch`, don.token, {});
    assert.equal(torchRes.status, 200, JSON.stringify(torchRes.json));
    if (torchRes.json.win) break;
  }
  assert.equal(torchRes.json.win, true, 'Arson torch succeeded');
  const gangView = (await req('GET', `/v1/gangs/${g1.json.gangId}`, don.token)).json.gang;
  assert((gangView.war?.ops?.infraUs || 0) > 0, 'Torching rival front scores Campaign War infrastructure points');

  const propTruce = await req('POST', '/v1/gangs/war/truce', rival.token, { action: 'propose', reparationsBps: 500 });
  assert.equal(propTruce.status, 200, JSON.stringify(propTruce.json));
  const accTruce = await req('POST', '/v1/gangs/war/truce', don.token, { action: 'accept' });
  assert.equal(accTruce.status, 200, JSON.stringify(accTruce.json));
  assert.equal(accTruce.json.op, 'war_truce_settled');

  // ── PILLAR 5: Marriage Shared Perks, $5M Cash Vault Annex Heirlooms & Multiplayer Family Heir Continuity ──
  await req('POST', `/v1/streets/${ally.character.id}/meet`, don.token, {});
  const propMar = await req('POST', `/v1/dynasty/propose/${ally.character.id}`, don.token, {});
  assert.equal(propMar.status, 200, JSON.stringify(propMar.json));
  const accMar = await req('POST', `/v1/dynasty/accept/${don.accountId}`, ally.token, {});
  assert.equal(accMar.status, 200, JSON.stringify(accMar.json));

  // Spouse stocks Don's front
  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'gin',10) ON CONFLICT (character_id, good_id) DO UPDATE SET qty = character_cargo.qty + 10", [ally.character.id]);
  const stockAlly = await req('POST', `/v1/business/${bizId}/stock-ally`, ally.token, { goodId: 'gin' });
  assert.equal(stockAlly.status, 200, JSON.stringify(stockAlly.json));

  // Unlock $5M Cash Family Vault Annex and lock an heirloom gun & car
  const buyAnnex = await req('POST', '/v1/dynasty/vault-annex', don.token, {});
  assert.equal(buyAnnex.status, 200, JSON.stringify(buyAnnex.json));
  await req('POST', '/v1/armory/gun/alleycat/buy', don.token, {});
  const hlCarId = await grantCar(don.character.id, 'vesper');
  const lockHl = await req('POST', '/v1/dynasty/heirlooms', don.token, { gun: 'alleycat', carId: hlCarId });
  assert.equal(lockHl.status, 200, JSON.stringify(lockHl.json));

  // Rookie seals Bloodline Trust Will inside Bellini Syndicate, banks cleared cash, trains Regimen, dies, and spawns heir
  await grantCash(rookie.character.id, 300_000);
  await pool.query('UPDATE characters SET cash = cash - 200000, bank = bank + 200000 WHERE id = $1', [rookie.character.id]);
  await req('POST', '/v1/regimen/iron', rookie.token, { reps: 3 });
  const sealRookie = await req('POST', '/v1/syndicate/will', rookie.token, { kind: 'trust' });
  assert.equal(sealRookie.status, 200, JSON.stringify(sealRookie.json));

  // Rival searches & kills rookie to test full estate succession in a surviving multiplayer Family
  await req('POST', `/v1/streets/${rookie.character.id}/meet`, rival.token, {});
  await req('POST', '/v1/armory/gun/undertaker/buy', rival.token, {});
  await req('POST', '/v1/armory/gun/undertaker/equip', rival.token, {});
  await pool.query("INSERT INTO searches (hunter, target, started_at) VALUES ($1,$2,now() - interval '4 hours') ON CONFLICT (hunter) DO UPDATE SET target=$2, started_at=now() - interval '4 hours'",
    [rival.character.id, rookie.character.id]);
  await pool.query('UPDATE characters SET health=10, respect=GREATEST(respect, 160) WHERE id=$1', [rookie.character.id]);
  const prevBleed = process.env.BLEED_OUT_MS;
  process.env.BLEED_OUT_MS = '0';
  const killRes = await req('POST', `/v1/streets/${rookie.character.id}/fire`, rival.token, { rounds: 12000 });
  if (prevBleed === undefined) delete process.env.BLEED_OUT_MS; else process.env.BLEED_OUT_MS = prevBleed;
  assert.equal(killRes.status, 200, JSON.stringify(killRes.json));
  assert.equal(killRes.json.kill, true, `Rookie killed cleanly to trigger estate succession: ${JSON.stringify(killRes.json)}`);

  const heirSheet = (await req('GET', '/v1/me', rookie.token)).json.character;
  assert.notEqual(heirSheet.id, rookie.character.id, 'Estate spawned a new heir character');
  assert.equal(heirSheet.gang?.id, g1.json.gangId, 'Heir re-seated into surviving multiplayer Family via Bloodline Trust');
  assert.equal(heirSheet.gang?.role, 'soldier');
  assert(Number(heirSheet.bank || 0) >= 50000, 'Heir inherited 30% cleared bank trust');

  // ── PILLAR 6: Shadow L25+ Cloak & Weekly Municipal Concessions Auction ──
  await pool.query('UPDATE characters SET nerve = GREATEST(nerve, 20), jail_until = NULL, hosp_until = NULL WHERE id = $1', [ally.character.id]);
  await req('POST', '/v1/path', ally.token, { path: 'shadow' });
  const cloakRes = await req('POST', '/v1/path/cloak', ally.token, {});
  assert.equal(cloakRes.status, 200, JSON.stringify(cloakRes.json));
  assert.equal(cloakRes.json.op, 'shadow_cloak');

  const concBoard = (await req('GET', '/v1/concessions', ally.token)).json;
  assert(concBoard.concessions.length >= 3, 'Weekly municipal concessions board populated');
  const cid = concBoard.concessions[0].id;
  const bid1 = await req('POST', `/v1/concessions/${cid}/bid`, ally.token, { amount: 100000 });
  assert.equal(bid1.status, 200, JSON.stringify(bid1.json));
  const bid2 = await req('POST', `/v1/concessions/${cid}/bid`, don.token, { amount: 120000 });
  assert.equal(bid2.status, 200, JSON.stringify(bid2.json));
  const refund1 = await req('POST', '/v1/concessions/claim-refund', ally.token, {});
  assert.equal(refund1.status, 200, JSON.stringify(refund1.json));
  assert.equal(refund1.json.refunded, 100000);
  await pool.query("UPDATE municipal_concessions SET closes_at = now() - interval '1 minute' WHERE id = $1", [cid]);
  const settledConc = await sweepDueConcessions(pool);
  assert(settledConc.settled >= 1, 'Closed municipal concession settles to winning bidder');

  // ── PILLAR 7: Black Market Precursors, Stash Convoys + Armed Escort Bounty & Paid Port Handoff ──
  await pool.query("INSERT INTO makings (character_id, drug_id, qty) VALUES ($1,'vim',5) ON CONFLICT (character_id, drug_id) DO UPDATE SET qty = 5", [don.character.id]);
  const listPrec = await req('POST', '/v1/market', don.token, { kind: 'precursor', drugId: 'vim', qty: 2, price: 1500 });
  assert.equal(listPrec.status, 200, JSON.stringify(listPrec.json));
  const buyPrec = await req('POST', `/v1/market/${listPrec.json.id}/buy`, ally.token, { qty: 2 });
  assert.equal(buyPrec.status, 200, JSON.stringify(buyPrec.json));

  // Stash convoy + Armed Escort Bounty
  await pool.query("INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1,'vim',10,1.0) ON CONFLICT (character_id, drug_id) DO UPDATE SET qty = 10", [don.character.id]);
  const openStashCv = await req('POST', '/v1/convoy', don.token, { to: 'neon', cargoKind: 'stash', drugId: 'vim', qty: 6 });
  assert.equal(openStashCv.status, 200, JSON.stringify(openStashCv.json));
  const depCv = await req('POST', '/v1/convoy/depart', don.token, { guards: 'crew', insure: false, escortReward: 15000 });
  assert.equal(depCv.status, 200, JSON.stringify(depCv.json));
  const cvId = openStashCv.json.id;
  const escCv = await req('POST', `/v1/convoy/${cvId}/escort`, agent.token, {});
  assert.equal(escCv.status, 200, JSON.stringify(escCv.json));
  await pool.query("UPDATE convoys SET arrives_at = now() - interval '1 minute' WHERE id = $1", [cvId]);
  await pool.query("UPDATE characters SET loc='neon' WHERE id = $1", [don.character.id]);
  const colCv = await req('POST', `/v1/convoy/${cvId}/collect`, don.token, {});
  assert.equal(colCv.status, 200, JSON.stringify(colCv.json));
  await pool.query("UPDATE characters SET loc='docks' WHERE id = $1", [don.character.id]);

  // Paid Port Rendezvous handoff
  const bDon = await req('POST', '/v1/port/boat/skiff', don.token, {});
  const bAlly = await req('POST', '/v1/port/boat/skiff', ally.token, {});
  assert.equal(bDon.status, 200);
  assert.equal(bAlly.status, 200);
  // Pin common rarity so a random hold bonus on don's skiff never exceeds ally's skiff hold (#57).
  await pool.query("UPDATE boats SET rarity = 'common' WHERE id IN ($1, $2)", [bDon.json.boat.id, bAlly.json.boat.id]);
  const rdvOpen = await req('POST', `/v1/port/boat/${bAlly.json.boat.id}/rendezvous`, ally.token, { open: true, fee: 5000 });
  assert.equal(rdvOpen.status, 200, JSON.stringify(rdvOpen.json));
  const runBoat = await req('POST', `/v1/port/run/${bDon.json.boat.id}`, don.token, { route: 'coastal', escort: false });
  assert.equal(runBoat.status, 200, JSON.stringify(runBoat.json));
  const rdvHandoff = await req('POST', `/v1/port/rendezvous/${bDon.json.boat.id}`, don.token, { to: bAlly.json.boat.id });
  assert.equal(rdvHandoff.status, 200, JSON.stringify(rdvHandoff.json));
  assert.equal(rdvHandoff.json.handoffFeeGross, 5000);

  // ── PILLAR 8: Async Co-Op Heist autoGoWhenReady ──
  const planH = await req('POST', '/v1/heists/plan', don.token, { job: 'corner', role: 'muscle', autoGoWhenReady: true, commit: true });
  assert.equal(planH.status, 200, JSON.stringify(planH.json));
  const joinH = await req('POST', `/v1/heists/${planH.json.id}/join`, ally.token, { role: 'wheelman', commit: true });
  assert.equal(joinH.status, 200, JSON.stringify(joinH.json));
  assert.equal(joinH.json.autoExecuted, true, 'Heist auto-executes when last crew seat joins with commit: true');

  // ── PILLAR 9: District Chat, Public Favors & Collateralized Borrower Loan Requests ──
  await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL WHERE id IN ($1,$2)', [don.character.id, ally.character.id]);
  const postChat = await req('POST', '/v1/chat/district', don.token, { text: 'Docks crew check in' });
  assert.equal(postChat.status, 200, JSON.stringify(postChat.json));
  const readChat = await req('GET', '/v1/chat/district', ally.token);
  assert.equal(readChat.status, 200);
  assert(readChat.json.messages.some((m) => m.text === 'Docks crew check in'), 'Same-district player reads district chat');

  const pubFavor = await req('POST', '/v1/favors', don.token, { goodId: 'gin', qty: 1, pay: 2000, district: 'docks', note: 'open dock haul', public: true });
  assert.equal(pubFavor.status, 200, JSON.stringify(pubFavor.json));
  const agentFavors = await req('GET', '/v1/favors', agent.token);
  assert(agentFavors.json.open.some((f) => f.id === pubFavor.json.id), 'Unintroduced agent sees public favor');
  const runFavor = await req('POST', `/v1/favors/${pubFavor.json.id}/run`, agent.token, {});
  assert.equal(runFavor.status, 200, JSON.stringify(runFavor.json));

  // Collateralized Borrower Loan Request ($OMR escrow -> fund -> repay -> $OMR returned)
  await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL WHERE id IN ($1,$2)', [ally.character.id, don.character.id]);
  const loanReq = await req('POST', '/v1/loans/request', ally.token, { principal: 15000, rate: 0.2, hours: 24, collateralOmr: 40 });
  assert.equal(loanReq.status, 200, JSON.stringify(loanReq.json));
  const fundReq = await req('POST', `/v1/loans/requests/${loanReq.json.id}/fund`, don.token, {});
  assert.equal(fundReq.status, 200, JSON.stringify(fundReq.json));
  const repayLoan = await req('POST', `/v1/loans/${fundReq.json.loanId}/repay`, ally.token, {});
  assert.equal(repayLoan.status, 200, JSON.stringify(repayLoan.json));

  // ── PILLAR 10: AgentTurn Below-Reserve Recovery & §10.4 Zero-Drift Conservation ──
  const brokeAgent = await mkAgent('Zero Reserve Bot');
  await pool.query('UPDATE characters SET cash = 0, bank = 0 WHERE id = $1', [brokeAgent.character.id]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', -500, 'safehouse')",
    [crypto.randomUUID(), brokeAgent.character.id],
  );
  const turnRes = await req('GET', '/v1/agent/turn', brokeAgent.token);
  assert.equal(turnRes.status, 200);
  assert(turnRes.json.actions.some((a) => a.executable === true), 'Cash-poor below-reserve agent still receives executable 0-cost actions');
  await pool.query('UPDATE characters SET nerve = 0, energy = 100 WHERE id = $1', [brokeAgent.character.id]);
  const zeroNerveTurn = await req('GET', '/v1/agent/turn', brokeAgent.token);
  assert.equal(zeroNerveTurn.status, 200);
  assert(zeroNerveTurn.json.actions.some((a) => a.executable === true && (a.kind === 'gym_train' || a.kind === 'garage_manage')), '0-nerve below-reserve agent recovers via gym/boost instead of stalling');

  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = (inv.checks || []).filter((c) => !c.ok);
  assert.deepEqual(failed, [], `§10.4 ledger invariants drifted: ${JSON.stringify(failed)}`);
  assert.equal(inv.ok, true);

  console.log(`✓ Wave 7 end-to-end suite passed (${inv.checks.length} §10.4 ledger & escrow checks drift-0)`);
} finally {
  await app.close();
}
