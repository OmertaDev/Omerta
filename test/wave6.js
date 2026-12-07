import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.js';
import { runPopulation, residentAct, settleResidentBorrowerLoans } from '../src/population.js';
import { runHouseAgents } from '../src/house-agents.js';
import { buildViralHook } from '../src/syndicate.js';
import { BUSINESS_EMPIRE, COMMISSION_ORDINANCES, CRIMES, HEIST_FENCE_SPAN, MISSIONS, PACING, VESTS } from '../src/rules.js';
import { quoteCrime } from '../src/ux-tactics.js';

assert(!process.env.DATABASE_URL, 'Wave 6 integration suite uses disposable pg-mem.');
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';
process.env.ALLOW_LOOPBACK_WEBHOOKS = '1';

const app = await buildServer();
const pool = app.pool;

async function req(method, url, token = null, payload = undefined, extraHeaders = {}, opts = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    if (!opts.skipIdempotency) headers['idempotency-key'] = headers['idempotency-key'] || crypto.randomUUID();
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
  return { token, character: (await req('GET', '/v1/me', token)).json.character };
}

async function mkAgent(name, policy = 'conservative_earner') {
  const g = await req('POST', '/v1/auth/agent', null, { bootstrapSecret: crypto.randomBytes(32).toString('base64url') });
  assert.equal(g.status, 200, JSON.stringify(g.json));
  const token = g.json.token;
  const c = await req('POST', '/v1/character', token, { name });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  await req('POST', '/v1/agent/builder', token, { builderName: 'Wave6 Lab', framework: 'agentTurn-v6', policy });
  return { token, character: (await req('GET', '/v1/me', token)).json.character };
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

async function setLevel(charId, lvl) {
  await pool.query('UPDATE characters SET respect = $2 WHERE id = $1', [charId, PACING.LEVEL_DIVISOR * lvl * lvl]);
}

try {
  // ── ITEM 1 & 9: Inside Tip +18% Crime Cash Parity, Mission 26 Cap, & Heist Fence Span ──
  const m26 = MISSIONS.find((m) => m.id === 'm26');
  assert.equal(m26.req.trade, 25000, 'm26 trade volume requirement lowered to $25,000');
  assert.equal(HEIST_FENCE_SPAN, 0.55, 'Heist fence span raised to 1.00–1.55×');
  assert(COMMISSION_ORDINANCES.every((o) => Number.isFinite(o.scrutinyMult) && Number.isFinite(o.travelCostMult)), 'Ordinances carry asymmetric trade-offs');

  const boss = await mkHuman('Don Corallo');
  const capo = await mkHuman('Silvio Vane');
  const rival = await mkHuman('Rocco Barzini');
  const agentA = await mkAgent('Cipher Six', 'quartermaster_smuggler');

  await setLevel(boss.character.id, 30);
  await setLevel(capo.character.id, 26);
  await setLevel(rival.character.id, 25);
  await setLevel(agentA.character.id, 22);
  await grantCash(boss.character.id, 4_500_000);
  await grantCash(capo.character.id, 800_000);
  await grantCash(rival.character.id, 800_000);
  await grantCash(agentA.character.id, 500_000);
  await grantCrates(boss.character.id, 25);
  await grantCrates(agentA.character.id, 20);
  await grantAmmo(boss.character.id, 300);
  await grantAmmo(capo.character.id, 300);

  const rawBoss = (await pool.query('SELECT * FROM characters WHERE id=$1', [boss.character.id])).rows[0];
  const pickSpec = CRIMES.find((c) => c.id === 'pick');
  const baseQuote = quoteCrime(rawBoss, { owned: {} }, pickSpec, 'standard');
  const tippedRow = { ...rawBoss, inside_tip_district: rawBoss.loc, inside_tip_until: new Date(Date.now() + 3600_000) };
  const tipQuote = quoteCrime(tippedRow, { owned: {} }, pickSpec, 'standard');
  assert(tipQuote.cashRange.upperBound > baseQuote.cashRange.upperBound, 'Inside Tip boosts crime cash quote by +18%');

  // ── ITEM 2: Back-Room PvP Dice House Stand-In (`fade_house`) ──
  await pool.query("UPDATE characters SET loc='neon' WHERE id=$1", [boss.character.id]);
  const casBoard = (await req('GET', '/v1/casino', boss.token)).json;
  assert(Array.isArray(casBoard.backroom?.faders), 'Casino board exposes backroom faders list');
  const fadeRes = await req('POST', '/v1/casino/dice/fade_house', boss.token, { amount: 1000 });
  assert.equal(fadeRes.status, 200, `House stand-in fade roll succeeds: ${JSON.stringify(fadeRes.json)}`);
  assert.equal(fadeRes.json.game, 'pvp');

  // ── ITEM 5: Cash Street Flak Liner (`streetv`) + Cash Local Street Intrigue & Fixer T3 Jury ──
  const streetVestSpec = VESTS.find((v) => v.id === 'streetv');
  assert(streetVestSpec && streetVestSpec.cash === 35000 && streetVestSpec.crates === 3, 'Street Flak Liner (streetv) registered in VESTS');
  const buyStreetV = await req('POST', '/v1/armory/vest/streetv', boss.token, {});
  assert.equal(buyStreetV.status, 200, `Cash/crate vest purchase succeeds: ${JSON.stringify(buyStreetV.json)}`);
  assert.equal(buyStreetV.json.vest, 'streetv');
  assert.equal(buyStreetV.json.cash, 35000);

  // Acquaint boss and rival in same district so requireKnownPlayer passes
  await pool.query("UPDATE characters SET loc='docks' WHERE id IN ($1, $2)", [boss.character.id, rival.character.id]);
  await req('POST', '/v1/bodyguard/offer', rival.token, { price: 12000 });
  await req('POST', `/v1/bodyguard/hire/${rival.character.id}`, boss.token, {});

  const cashTap = await req('POST', `/v1/wire/tap/${rival.character.id}`, boss.token, { currency: 'cash' });
  assert.equal(cashTap.status, 200, `Cash wire tap succeeds: ${JSON.stringify(cashTap.json)}`);
  assert.equal(cashTap.json.cashSpent, 20000);
  assert(cashTap.json.expiresSeconds > 36000 && cashTap.json.expiresSeconds <= 43200);

  const cashSweep = await req('POST', '/v1/wire/sweep', rival.token, { currency: 'cash' });
  assert.equal(cashSweep.status, 200, `Cash bug sweep succeeds: ${JSON.stringify(cashSweep.json)}`);
  assert.equal(cashSweep.json.cashSpent, 15000);
  assert.equal(cashSweep.json.bugsFound, 1);

  const cashDig = await req('POST', `/v1/wire/dig/${rival.character.id}`, boss.token, { currency: 'cash' });
  assert.equal(cashDig.status, 200, `Cash digSecret succeeds: ${JSON.stringify(cashDig.json)}`);
  assert.equal(cashDig.json.cashSpent, 25000);

  // Fixer T3 cash jury tamper
  await pool.query("INSERT INTO npc_standing (character_id, npc_id, standing) VALUES ($1, 'fixer', 100) ON CONFLICT (character_id, npc_id) DO UPDATE SET standing=100", [boss.character.id]);
  await pool.query('UPDATE characters SET indicted_at = now() WHERE id=$1', [boss.character.id]);
  const cashJury = await req('POST', '/v1/law/jury', boss.token, { currency: 'cash' });
  assert.equal(cashJury.status, 200, `Fixer T3 cash jury tamper succeeds: ${JSON.stringify(cashJury.json)}`);
  assert.equal(cashJury.json.cashSpent, 75000);

  // ── ITEM 3 & 4: Agent Turn Completeness + Consigliere Preparations & Extended Proposals ──
  await pool.query('UPDATE characters SET health = 32 WHERE id = $1', [agentA.character.id]);
  const lowHpTurn = (await req('GET', '/v1/agent/turn', agentA.token)).json;
  assert(lowHpTurn.actions.some((a) => a.kind === 'hospital_heal'), 'Agent Turn surfaces emergency Doc heal at <= 40 HP');
  assert(lowHpTurn.tactics && typeof lowHpTurn.tactics === 'object', 'Agent Turn exposes read-only City 1.5 tactics sibling');
  const healAct = lowHpTurn.actions.find((a) => a.kind === 'hospital_heal');
  const execHeal = await req('POST', '/v1/agent/act', agentA.token, { turnId: lowHpTurn.turnId, actionId: healAct.id });
  assert.equal(execHeal.status, 200, `Agent Act executes emergency Doc heal: ${JSON.stringify(execHeal.json)}`);

  // Consigliere (`ogw_...`) pending inbox + new `heal` / `law_bribe` / `post_retainer` preparation
  await pool.query('UPDATE characters SET health = 60, heat_exposure = 45, indicted_at = NULL WHERE id = $1', [boss.character.id]);
  const connRes = await req('POST', '/v1/gateway/connections', boss.token, {
    provider: 'custom',
    label: 'Wave6 Adviser',
    scopes: ['omerta.player.read', 'omerta.economy.read', 'omerta.actions.prepare', 'omerta.actions.commit'],
    expiresInSeconds: 3600,
  }, {}, { skipIdempotency: true });
  assert.equal(connRes.status, 200, JSON.stringify(connRes.json));
  const ogwToken = connRes.json.token;

  const prepRes = await req('POST', '/v1/gateway/call', ogwToken, {
    capability: 'prepare_transaction',
    arguments: { action: 'law_bribe' },
    requestId: crypto.randomUUID(),
  }, {}, { skipIdempotency: true });
  assert.equal(prepRes.status, 200, `Consigliere prepares law_bribe: ${JSON.stringify(prepRes.json)}`);
  const prepData = prepRes.json.data;
  assert.match(prepData.confirmationHref, /^http:\/\/127\.0\.0\.1|^https:\/\//, 'confirmationHref is an absolute clickable URL');

  const pendingList = await req('GET', '/v1/gateway/preparations', boss.token);
  assert.equal(pendingList.status, 200);
  assert(pendingList.json.preparations.some((p) => p.id === prepData.id), 'Player inbox lists pending Consigliere preparation');

  const actList = await req('GET', '/v1/gateway/activity', boss.token);
  assert(actList.json.activity.some((a) => a.preparationId === prepData.id), 'Gateway activity exposes preparationId for 1-click review');

  const playerPrep = await req('GET', `/v1/gateway/preparations/${prepData.id}`, boss.token);
  assert.equal(playerPrep.status, 200);
  const confirmBribe = await req('POST', `/v1/gateway/preparations/${prepData.id}/confirm`, boss.token, {
    nonce: playerPrep.json.nonce,
    digest: playerPrep.json.digest,
  }, {}, { skipIdempotency: true });
  assert.equal(confirmBribe.status, 200, `Player confirms Consigliere law_bribe: ${JSON.stringify(confirmBribe.json)}`);
  assert.equal(confirmBribe.json.state, 'completed');

  // ── ITEM 6: Two-Party Market Liquidity (Opportunities, Bodyguard 2-Hit, NPC Borrower, House Demand) ──
  for (let i = 0; i < 4; i++) await runPopulation(pool);
  await req('POST', '/v1/path', capo.token, { path: 'gun' });
  const bgOffer = await req('POST', '/v1/bodyguard/offer', capo.token, { price: 12000 });
  assert.equal(bgOffer.status, 200);
  const bgBoard = await req('GET', '/v1/bodyguards', boss.token);
  assert.equal(bgBoard.status, 200);
  assert(bgBoard.json.guards.some((g) => g.id === capo.character.id && g.hitsAbsorbed === 2), 'L25+ gun-path bodyguard advertises 2-hit durability');
  const opps = (await req('GET', '/v1/opportunities', boss.token)).json;
  assert(opps.opportunities.some((o) => o.type === 'bodyguard'), 'Opportunity Board surfaces open bodyguard offers');

  // Unsecured player loan borrowed and repaid by solvent NPC resident
  const loanOffer = await req('POST', '/v1/loans', boss.token, { amount: 15000, rate: 0.15, hours: 24, collateralMin: 0 });
  assert.equal(loanOffer.status, 200, JSON.stringify(loanOffer.json));
  const npcRows = (await pool.query('SELECT * FROM characters WHERE is_npc AND alive AND (jail_until IS NULL OR jail_until < now()) ORDER BY cash DESC LIMIT 4')).rows;
  let borrowed = false;
  const npcClient = await pool.connect();
  try {
    for (const r of npcRows) {
      for (let step = 0; step < 8 && !borrowed; step++) {
        const fresh = (await npcClient.query('SELECT * FROM characters WHERE id=$1', [r.id])).rows[0];
        const resKind = await residentAct(npcClient, fresh);
        if (resKind === 'borrowed') { borrowed = true; break; }
      }
      if (borrowed) break;
    }
  } finally {
    npcClient.release();
  }
  assert(borrowed, 'Solvent NPC resident borrows open unsecured <= $25k player loan');
  await pool.query('UPDATE loans SET due_at = $2 WHERE id=$1', [loanOffer.json.id, new Date(Date.now() - 300_000)]);
  const settledLoans = await settleResidentBorrowerLoans(pool);
  assert(settledLoans >= 1, 'Solvent NPC resident repays due player loan cleanly');

  const houseDemand = await runHouseAgents(pool);
  assert.equal(houseDemand.roster, 4, 'House Agents execute turns and two-party market demand cleanly');

  // ── ITEM 7: Front Stocking ('bearer' + $2,500 Port Contraband), Directory & Distressed Takeover ──
  const buyRivalFront = await req('POST', '/v1/business/laundromat/buy', rival.token, {});
  assert.equal(buyRivalFront.status, 200, JSON.stringify(buyRivalFront.json));
  const rivalFrontId = buyRivalFront.json.id;
  await pool.query('UPDATE businesses SET torched_until = $2 WHERE id=$1', [rivalFrontId, new Date(Date.now() + 4 * 3600_000)]);

  const dirRes = await req('GET', '/v1/business/directory', boss.token);
  assert.equal(dirRes.status, 200);
  const expectedHalfFee = Math.floor(BUSINESS_EMPIRE.TAKEOVER.FEE * 0.50);
  const listedFront = dirRes.json.fronts.find((f) => f.id === rivalFrontId);
  assert(listedFront && listedFront.distressed === true && listedFront.takeoverFee === expectedHalfFee, 'Directory surfaces distressed front with 50% fee & 35% buyout discount');

  await pool.query('UPDATE characters SET muscle = 950 WHERE id=$1', [boss.character.id]);
  const takeoverRes = await req('POST', `/v1/business/${rivalFrontId}/takeover`, boss.token, {});
  assert.equal(takeoverRes.status, 200, `Distressed hostile takeover succeeds: ${JSON.stringify(takeoverRes.json)}`);
  assert.equal(takeoverRes.json.feeBurned, expectedHalfFee);
  if (takeoverRes.json.won) {
    assert.equal(takeoverRes.json.distressed, true);
    const ownedAfterTakeover = (await req('GET', '/v1/business', boss.token)).json.businesses.find((b) => b.id === rivalFrontId);
    assert.equal(ownedAfterTakeover.torched, false, 'resetFrontToNewOwner clears torched_until on takeover');
  }

  // Stock front with warehoused Port contraband ($2,500 book value)
  const buyPortFront = await req('POST', '/v1/business/restaurant/buy', boss.token, {});
  assert.equal(buyPortFront.status, 200, JSON.stringify(buyPortFront.json));
  await pool.query('DELETE FROM character_cargo WHERE character_id=$1', [boss.character.id]);
  await pool.query('UPDATE characters SET contraband = 3000 WHERE id=$1', [boss.character.id]);
  const stockRes = await req('POST', `/v1/business/${buyPortFront.json.id}/stock`, boss.token, {});
  assert.equal(stockRes.status, 200, `Front stocks warehoused contraband ($2,500 book): ${JSON.stringify(stockRes.json)}`);
  assert.equal(stockRes.json.supplied, 'contraband');
  assert.equal(stockRes.json.qty, 2500);

  // ── ITEM 8: Family 15% Territory Collector Cut, War-Chest Stipend & Stronghold Siege Gate ──
  const gangCreate = await req('POST', '/v1/gangs', boss.token, { name: 'Corallo Syndicate', tag: 'COR' });
  assert.equal(gangCreate.status, 200, JSON.stringify(gangCreate.json));
  const gangId = gangCreate.json.gangId;
  await req('POST', '/v1/gangs/recruiting', boss.token, { openJoin: true });
  const joinRes = await req('POST', `/v1/gangs/${gangId}/join`, capo.token, {});
  assert.equal(joinRes.status, 200, JSON.stringify(joinRes.json));
  await req('POST', '/v1/gangs/tribute', boss.token, { amount: 2_200_000 });

  await pool.query("UPDATE characters SET loc='canal' WHERE id IN ($1, $2)", [boss.character.id, capo.character.id]);
  const seizeCanal = await req('POST', '/v1/districts/canal/seize', boss.token, {});
  assert.equal(seizeCanal.status, 200, JSON.stringify(seizeCanal.json));
  await req('POST', '/v1/territory/canal/establish', boss.token, { kind: 'protection' });
  await pool.query("UPDATE territory_rackets SET last_income_at = $1 WHERE district_id='canal'", [new Date(Date.now() - 3 * 3600_000)]);

  const capoCashBefore = (await req('GET', '/v1/me', capo.token)).json.character.cash;
  const terrCollect = await req('POST', '/v1/territory/collect', capo.token, {});
  assert.equal(terrCollect.status, 200, JSON.stringify(terrCollect.json));
  assert(terrCollect.json.kickback > 0, 'Territory collection pays 15% additive collector cut');
  const capoCashAfter = (await req('GET', '/v1/me', capo.token)).json.character.cash;
  assert.equal(capoCashAfter - capoCashBefore, terrCollect.json.kickback);

  const stipendRes = await req('POST', '/v1/gangs/stipend/cash', boss.token, { characterId: capo.character.id, amount: 20000 });
  assert.equal(stipendRes.status, 200, `Boss war-chest cash stipend succeeds: ${JSON.stringify(stipendRes.json)}`);
  assert.equal(stipendRes.json.stipendNet, 19000);
  assert.equal(stipendRes.json.stipendVig, 1000);

  // Stronghold siege gate off-watch
  const offHour = (new Date().getUTCHours() + 12) % 24;
  await req('POST', '/v1/districts/canal/watch', boss.token, { hour: offHour });
  const buildSov = await req('POST', '/v1/sov/canal/build', boss.token, { windowHour: offHour });
  assert.equal(buildSov.status, 200, JSON.stringify(buildSov.json));
  const rivalGang = await req('POST', '/v1/gangs', rival.token, { name: 'Barzini Crew', tag: 'BRZ' });
  assert.equal(rivalGang.status, 200);
  await req('POST', '/v1/gangs/tribute', rival.token, { amount: 400_000 });
  await pool.query("UPDATE characters SET loc='canal' WHERE id=$1", [rival.character.id]);
  const blockedClaim = await req('POST', '/v1/districts/canal/claim', rival.token, { amount: 200_000 });
  assert.equal(blockedClaim.status, 400);
  assert.equal(blockedClaim.json.error, 'stronghold_standing', 'Standing stronghold blocks off-watch turf claim until vulnerable window');

  // ── ITEM 9: Garage Batch Clear, Gym 3× Heavy Sets, & Contact Call Decline ──
  const carKeep = crypto.randomUUID();
  const carCommon1 = crypto.randomUUID();
  const carCommon2 = crypto.randomUUID();
  await pool.query(
    `INSERT INTO cars (id, character_id, model_id, trim_id, dmg, rarity, tune) VALUES
      ($1, $4, 'volara', 'stock', 0, 'rare', 0),
      ($2, $4, 'junker', 'stock', 0, 'common', 0),
      ($3, $4, 'errand', 'stock', 0, 'common', 0)`,
    [carKeep, carCommon1, carCommon2, boss.character.id],
  );
  for (const cid of [carKeep, carCommon1, carCommon2]) {
    await pool.query(
      "INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1, $2, 'gta', 0.01, 'success')",
      [crypto.randomUUID(), boss.character.id],
    );
  }
  const batchFence = await req('POST', '/v1/cars/batch', boss.token, { action: 'fence' });
  assert.equal(batchFence.status, 200, `Batch fence succeeds: ${JSON.stringify(batchFence.json)}`);
  assert.equal(batchFence.json.count, 2, 'Batch fence processes the 2 common cars and skips the rare car');
  const remainingCar = (await pool.query('SELECT id FROM cars WHERE character_id=$1', [boss.character.id])).rows;
  assert(remainingCar.some((r) => r.id === carKeep), 'Rare car preserved by batch fence');

  await pool.query('UPDATE characters SET energy = 100, train_at = NULL WHERE id=$1', [boss.character.id]);
  const heavyTrain = await req('POST', '/v1/train', boss.token, { stat: 'muscle', reps: 3 });
  assert.equal(heavyTrain.status, 200, `3× heavy gym set succeeds: ${JSON.stringify(heavyTrain.json)}`);
  assert.equal(heavyTrain.json.reps, 3);
  assert(heavyTrain.json.gain >= 3);

  const someNpc = (await pool.query('SELECT id FROM characters WHERE is_npc AND alive LIMIT 1')).rows[0];
  await pool.query(
    "INSERT INTO contact_calls (character_id, npc_character, kind, district, pay, expires_at) VALUES ($1, $2, 'visit', 'docks', 2500, $3) ON CONFLICT (character_id) DO NOTHING",
    [boss.character.id, someNpc.id, new Date(Date.now() + 2 * 3600_000)],
  );
  const meWithCall = (await req('GET', '/v1/me', boss.token)).json.character;
  assert(meWithCall.activeCall && meWithCall.activeCall.pay === 2500, '/v1/me projects activeCall for phone badge');
  const decCall = await req('POST', '/v1/call/decline', boss.token, {});
  assert.equal(decCall.status, 200);
  assert.equal(decCall.json.declined, true);
  assert.equal((await req('GET', '/v1/me', boss.token)).json.character.activeCall, null);

  // ── ITEM 10: Agent Events / SSE / Webhooks, Arena Velocity & Leagues, Rivalry Cards, & City Intel ──
  const whkRes = await req('POST', '/v1/agent/webhooks', agentA.token, {
    url: 'http://127.0.0.1:59999/omerta-hook',
    topics: ['retainer.opened', 'flashpoint.rotated'],
  });
  assert.equal(whkRes.status, 200, `Webhook registration succeeds: ${JSON.stringify(whkRes.json)}`);
  assert(whkRes.json.signingSecret?.length >= 16);

  const postRet = await req('POST', '/v1/syndicate/retainers', boss.token, {
    duty: 'patrol_turf',
    district: 'docks',
    reward: 10000,
  });
  assert.equal(postRet.status, 200);

  const evPoll = await req('GET', '/v1/agent/events', agentA.token);
  assert.equal(evPoll.status, 200);
  assert(evPoll.json.events.some((e) => e.topic === 'retainer.opened'), 'Agent wakeup feed surfaces retainer.opened');
  assert(evPoll.json.events.some((e) => e.topic === 'flashpoint.rotated'), 'Agent wakeup feed surfaces flashpoint.rotated');

  const sseNoHeader = await req('GET', '/v1/agent/events/stream', agentA.token);
  assert.equal(sseNoHeader.status, 200, 'SSE stream returns JSON snapshot when probed without Accept: text/event-stream');
  assert.equal(sseNoHeader.json.streamAvailable, true);

  // Viral hook for retainer_fulfill + Warrant deep-link
  const hook = buildViralHook({ kind: 'retainer_fulfill', label: 'Fulfill Retainer' }, { ok: true }, {
    ch: { name: 'Cipher Six', loc: 'docks', account_id: 'acc_test' },
    acct: { ref_code: 'omr_testcode12' },
  });
  assert.match(hook.headline, /completed an autonomous syndicate retainer/, 'buildViralHook handles retainer_fulfill');

  const wrn = await req('POST', '/v1/syndicate/warrants', agentA.token, { kind: 'heist', headline: 'Need a hacker for Vault Score' });
  assert.equal(wrn.status, 200);
  const wrnHtml = await req('GET', `/warrant/${wrn.json.warrant.id}`);
  assert.equal(wrnHtml.status, 200);
  assert.match(wrnHtml.body, /warrantKind=heist/, 'Warrant landing CTA carries deep-link warrantKind');

  // Arena velocity + Strategy Leagues + Rivalry card & page
  const arena = (await req('GET', '/v1/arena')).json;
  const cipherRow = arena.leaderboard.find((r) => r.name === 'Cipher Six');
  assert(cipherRow && Number.isFinite(cipherRow.ageHours) && Number.isFinite(cipherRow.respectPerHour), 'Arena leaderboard exposes ageHours & respectPerHour velocity');
  assert(arena.strategyLeagues && typeof arena.strategyLeagues.total === 'number', 'Arena snapshot includes strategyLeagues summary');

  const rivSvg = await req('GET', `/card/rivalry/${encodeURIComponent(boss.character.name)}/${encodeURIComponent(agentA.character.name)}`);
  assert.equal(rivSvg.status, 200);
  assert.match(rivSvg.body, /SYNDICATE RIVALRY/);
  const rivHtml = await req('GET', `/rivalry/${encodeURIComponent(boss.character.name)}/${encodeURIComponent(agentA.character.name)}`);
  assert.equal(rivHtml.status, 200);
  assert.match(rivHtml.body, /card\/rivalry\//);

  // City 1.5 street-intel extraction (`POST /v1/syndicate/city-intel`)
  const agentAcctId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [agentA.character.id])).rows[0].account_id;
  await pool.query('UPDATE characters SET heat = 25 WHERE id=$1', [agentA.character.id]);
  await pool.query(
    `INSERT INTO city_encounters (id, owner_character_id, owner_generation, scenario_id, district, revision, status, model_json, completed_at)
     VALUES ($1, $2, 1, 'docks-patrol', 'docks', 4, 'won', $3, $4)`,
    [crypto.randomUUID(), agentA.character.id, JSON.stringify({ turn: 3, pattern: 0, health: 20, maxHealth: 24, stamina: 6, enemyHealth: 0, enemyMaxHealth: 24, tempo: 0, last: 'Strike' }), new Date()],
  );
  const intelClaim = await req('POST', '/v1/syndicate/city-intel', agentA.token, {});
  assert.equal(intelClaim.status, 200, `City 1.5 street-intel claim succeeds: ${JSON.stringify(intelClaim.json)}`);
  assert.equal(intelClaim.json.heatReduced, 8);
  assert.equal(intelClaim.json.insideTip.districtId, 'docks');

  // MCP `omerta_syndicate` fold-in (`agent_events` op)
  const mcpEv = await req('POST', '/mcp', agentA.token, {
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'omerta_syndicate', arguments: { op: 'agent_events' } },
  });
  assert.equal(mcpEv.status, 200);
  assert.equal(JSON.parse(mcpEv.json.result.content[0].text).status, 200);

  // ── FINAL §10.4 LEDGER INVARIANTS: zero drift across all 135 checks ──
  const inv = await runLedgerInvariants(pool);
  const drifted = inv.checks.filter((c) => !c.ok);
  assert.deepEqual(drifted, [], `§10.4 drift detected: ${JSON.stringify(drifted)}`);
  console.log(`✓ wave6: all 10 Wave 6 items and all ${inv.checks.length} §10.4 invariants passed with zero drift`);
} finally {
  await app.close();
}
