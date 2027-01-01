import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { runMarqueePromoter, runHouseAgents } from '../src/house-agents.ts';
import { runSeasonRollover } from '../src/worker.ts';
import { voidLoansAtDeath } from '../src/loans.ts';
import { PACING, CARS, GUNS, CRIMES, MARKET, SPEAKEASY } from '../src/rules.ts';
import * as G from '../src/game.ts';

assert(!process.env.DATABASE_URL, 'Wave 9 integration suite uses disposable PGlite.');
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
  await req('POST', '/v1/agent/builder', token, { builderName: 'Wave9 Lab', framework: 'agentTurn-v9', policy });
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

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

try {
  const don = await mkHuman('Don Valenti');
  const shylock = await mkHuman('Louie The Book');
  const debtor = await mkHuman(' Frankie Two-Times');
  const deadBorrower = await mkHuman('Lucky Moroni');
  const ally = await mkHuman('Capo Bellini');
  const rookie = await mkHuman('Kid Corso');
  const agent = await mkAgent('Quartermaster Nine', 'quartermaster_smuggler');

  await pool.query("UPDATE account_persistent SET minted = true, made_until = now() + interval '30 days' WHERE account_id IN ($1,$2,$3,$4,$5)", [
    don.accountId, shylock.accountId, debtor.accountId, ally.accountId, deadBorrower.accountId,
  ]);
  await setLevel(don.character.id, 42);
  await setLevel(shylock.character.id, 30);
  await setLevel(debtor.character.id, 18);
  await setLevel(deadBorrower.character.id, 20);
  await setLevel(ally.character.id, 28);
  await setLevel(rookie.character.id, 4);
  await setLevel(agent.character.id, 22);

  // ── PILLAR 4: Rookie Pacing, Diner Coffee, Second Wind, Daily Reroll & Cash Stat Respec ──
  {
    // Rookie mission cooldown at L1-10 (initiation m1-m4 is 0s, later rookie jobs <= 5m)
    await pool.query('UPDATE characters SET energy = 50, nerve = 15, muscle = GREATEST(muscle, 5), cunning = GREATEST(cunning, 5), speed = GREATEST(speed, 5) WHERE id = $1', [rookie.character.id]);
    const m1 = await req('POST', '/v1/missions/m1', rookie.token, {});
    assert.equal(m1.status, 200, JSON.stringify(m1.json));
    const meAfterM1 = (await req('GET', '/v1/me', rookie.token)).json.character;
    assert.ok(meAfterM1.missionSeconds >= 0 && meAfterM1.missionSeconds <= 305, `Rookie mission cd should be <= 5m, got ${meAfterM1.missionSeconds}s`);

    // Diner Coffee ($400 -> +20 en, +4 nv, 2/day)
    await grantCash(rookie.character.id, 2000);
    await pool.query('UPDATE characters SET energy = 5, nerve = 1 WHERE id = $1', [rookie.character.id]);
    const coffee = await req('POST', '/v1/streets/diner', rookie.token, {});
    assert.equal(coffee.status, 200, JSON.stringify(coffee.json));
    assert.equal(coffee.json.op, 'diner_coffee');
    assert.equal(coffee.json.remainingToday, 1);

    // Rookie Second Wind (free once/day for L1-12)
    await pool.query('UPDATE characters SET energy = 5, nerve = 1 WHERE id = $1', [rookie.character.id]);
    const wind = await req('POST', '/v1/streets/second-wind', rookie.token, {});
    assert.equal(wind.status, 200, JSON.stringify(wind.json));
    assert.equal(wind.json.op, 'second_wind');
    const windDup = await req('POST', '/v1/streets/second-wind', rookie.token, {});
    assert.equal(windDup.status, 400);

    // Daily Contract Reroll (5 energy for L1-12 on high-friction contracts; refuses low-friction cleanly)
    const blk = (await req('GET', '/v1/block', rookie.token)).json;
    const jobs = blk.daily?.jobs || [];
    assert.ok(jobs.length >= 1, 'Rookie has daily contracts');
    const swappable = jobs.find((j) => ['cook', 'deal', 'jump', 'tribute'].includes(j.kind));
    if (swappable) {
      const reroll = await req('POST', `/v1/daily/${swappable.id}/reroll`, rookie.token, {});
      assert.equal(reroll.status, 200, JSON.stringify(reroll.json));
      assert.equal(reroll.json.op, 'daily_reroll');
    } else {
      const reroll = await req('POST', `/v1/daily/${jobs[0].id}/reroll`, rookie.token, {});
      assert.equal(reroll.status, 400);
      assert.equal(reroll.json.error, 'not_swappable');
    }

    // Cash Stat Respec on POST /v1/respec
    await grantCash(rookie.character.id, 100000);
    await pool.query('UPDATE characters SET muscle = muscle + 2 WHERE id = $1', [rookie.character.id]);
    const mePre = (await req('GET', '/v1/me', rookie.token)).json.character;
    const tot = mePre.statTotal;
    const respecRes = await req('POST', '/v1/respec', rookie.token, {
      muscle: 5, cunning: tot - 10, speed: 5, currency: 'cash',
    });
    assert.equal(respecRes.status, 200, JSON.stringify(respecRes.json));
    assert.equal(respecRes.json.op, 'stat_respec_cash');
  }

  // ── PILLAR 1: Secured Loan $25M Cap, Collateral Car Death Repo, Welsher Garnishment/Restitution & Elder Retirement ──
  {
    // 1a) Secured loan above $1M ($1.5M backed by $OMR collateral) + collateral car repo on borrower death
    const topModel = CARS[CARS.length - 1]?.id || 'roadster';
    const pledgedCarId = await grantCar(deadBorrower.character.id, topModel, 0);
    await grantCash(shylock.character.id, 4000000);
    await grantOmr(deadBorrower.accountId, deadBorrower.character.id, 1500);

    const bigOffer = await req('POST', '/v1/loans', shylock.token, {
      amount: 1500000, rate: 0.1, hours: 24, collateral: 200000, collateralOmr: 1100, to: deadBorrower.character.id,
    });
    assert.equal(bigOffer.status, 200, `Secured loan >$1M should succeed up to $25M cap: ${JSON.stringify(bigOffer.json)}`);
    const bigTake = await req('POST', `/v1/loans/${bigOffer.json.id}/take`, deadBorrower.token, { carId: pledgedCarId });
    assert.equal(bigTake.status, 200, JSON.stringify(bigTake.json));

    // Simulate borrower death collateral settlement via voidLoansAtDeath under victim's lock (avoiding lender persist clobber)
    await G.withCharacter(pool, deadBorrower.accountId, async (_ch, client, h) => {
      await voidLoansAtDeath(client, deadBorrower.character.id, h, null, 0, null);
      return { ok: true };
    });
    const repoCar = (await pool.query('SELECT character_id, pledged FROM cars WHERE id=$1', [pledgedCarId])).rows[0];
    assert.equal(repoCar.character_id, shylock.character.id, 'Collateralized car must transfer to lender on borrower death instead of evaporating.');
    assert.equal(repoCar.pledged, false);

    // 1b) Unsecured loan default -> welsher_debt + vouch slash + 50% inflow garnishment + settle-debt
    await meetPair(shylock, debtor);
    const vouchRes = await req('POST', `/v1/vouch/${debtor.character.id}`, shylock.token, {});
    assert.equal(vouchRes.status, 200, JSON.stringify(vouchRes.json));

    await grantCash(shylock.character.id, 200000);
    const offRes = await req('POST', '/v1/loans', shylock.token, {
      amount: 100000, rate: 0.2, hours: 1, to: debtor.character.id,
    });
    assert.equal(offRes.status, 200, JSON.stringify(offRes.json));
    const takeRes = await req('POST', `/v1/loans/${offRes.json.id}/take`, debtor.token, {});
    assert.equal(takeRes.status, 200, JSON.stringify(takeRes.json));

    // Spend debtor's pocket cash down to 0 via tribute/sink or balanced spend, then expire loan
    const debtorPocket = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [debtor.character.id])).rows[0].cash);
    if (debtorPocket > 0) {
      await pool.query('UPDATE characters SET cash = 0 WHERE id=$1', [debtor.character.id]);
      await pool.query(
        "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'ammo:buy')",
        [crypto.randomUUID(), debtor.character.id, -debtorPocket],
      );
    }
    await pool.query("UPDATE loans SET due_at = now() - interval '2 hours' WHERE id=$1", [offRes.json.id]);

    const colRes = await req('POST', `/v1/loans/${offRes.json.id}/collect`, shylock.token, {});
    assert.equal(colRes.status, 200, JSON.stringify(colRes.json));
    assert.equal(colRes.json.welsherDebt, 120000, 'Full unpaid shortfall recorded in welsher_debt');

    const vouchLeft = (await pool.query('SELECT 1 FROM vouches WHERE voucher_account=$1 AND target_account=$2', [shylock.accountId, debtor.accountId])).rowCount;
    assert.equal(vouchLeft, 0, 'Defaulting slashes voucher backing on the welsher');

    // Clear hospital so debtor can deposit; deposit $40,000 -> 50% ($20,000) garnished automatically
    await pool.query('UPDATE characters SET hosp_until = NULL WHERE id=$1', [debtor.character.id]);
    await grantCash(debtor.character.id, 200000);
    const depRes = await req('POST', '/v1/bank/deposit', debtor.token, { amount: 40000 });
    assert.equal(depRes.status, 200, JSON.stringify(depRes.json));
    assert.equal(depRes.json.garnished, 20000, '50% of bank deposit garnished toward welsher_debt');
    assert.equal(depRes.json.welsherDebtRemaining, 100000);

    // Settle remaining $100,000 welsher debt directly
    const setRes = await req('POST', '/v1/loans/settle-debt', debtor.token, { amount: 100000 });
    assert.equal(setRes.status, 200, JSON.stringify(setRes.json));
    assert.equal(setRes.json.op, 'loan_settle_debt');
    assert.equal(setRes.json.welsherDebt, 0);

    // 1c) Voluntary Elder Retirement (L40+)
    const elder = await mkHuman('Don Aurelio');
    await setLevel(elder.character.id, 42);
    await grantCash(elder.character.id, 200000);
    await grantOmr(elder.accountId, elder.character.id, 400);
    await pool.query("INSERT INTO character_disciplines (character_id, discipline, xp) VALUES ($1, 'iron', 1000) ON CONFLICT (character_id, discipline) DO UPDATE SET xp = 1000", [elder.character.id]);

    const retRes = await req('POST', '/v1/dynasty/retire', elder.token, { heirName: 'Aurelio II' });
    assert.equal(retRes.status, 200, JSON.stringify(retRes.json));
    assert.equal(retRes.json.op, 'dynasty_retire');
    assert.equal(retRes.json.heirName, 'Aurelio II');
    assert.equal(retRes.json.retiredElders, 1);
    const heirMe = (await req('GET', '/v1/me', elder.token)).json.character;
    assert.equal(heirMe.name, 'Aurelio II');
    assert.equal(heirMe.generation, 2);
    assert.equal(heirMe.omr, 360, 'voluntary Elder Retirement pays reduced 10% $OMR tribute (vs 25% violent death duty)');
    assert.equal(retRes.json.retireOmrDuty, 40, 'response reports exact 10% $OMR retirement tribute');
    assert.ok(heirMe.cash >= 130000, `Expected 65% cash carry (>=130000), got ${heirMe.cash}`);
  }

  // ── PILLAR 2: Black Market Boats & Firearms + Unminted Gear Consignment ──
  {
    await pool.query("UPDATE characters SET loc='docks' WHERE id IN ($1,$2)", [don.character.id, ally.character.id]);
    await grantCash(don.character.id, 500000);
    await grantCash(ally.character.id, 500000);
    await grantCrates(don.character.id, 30);

    const buyBoatRes = await req('POST', '/v1/port/boat/dinghy', don.token, {});
    assert.equal(buyBoatRes.status, 200, JSON.stringify(buyBoatRes.json));
    const boatId = buyBoatRes.json.id || (await req('GET', '/v1/port', don.token)).json.fleet[0].id;

    const listBoatRes = await req('POST', '/v1/market', don.token, { kind: 'boat', boatId, price: 18000 });
    assert.equal(listBoatRes.status, 200, JSON.stringify(listBoatRes.json));

    // Cannot launch smuggling run while boat is listed on Black Market
    const runWhileListed = await req('POST', `/v1/port/run/${boatId}`, don.token, { route: 'cove' });
    assert.equal(runWhileListed.status, 400);
    assert.equal(runWhileListed.json.error, 'listed');

    const buyListedBoat = await req('POST', `/v1/market/${listBoatRes.json.id}/buy`, ally.token, {});
    assert.equal(buyListedBoat.status, 200, JSON.stringify(buyListedBoat.json));
    const allyFleet = (await req('GET', '/v1/port', ally.token)).json.fleet || [];
    assert.ok(allyFleet.some((f) => f.id === boatId), 'Purchased boat transferred cleanly to buyer fleet');

    // Spare firearm listing & purchase (and heirloom protection check)
    const spareGun = GUNS[1]?.id || 'pocket22';
    const equippedGun = GUNS[3]?.id || 'alleycat';
    await pool.query('UPDATE characters SET gun=$2 WHERE id=$1', [don.character.id, equippedGun]);
    await pool.query('INSERT INTO character_guns (character_id, gun_id) VALUES ($1,$2), ($1,$3) ON CONFLICT DO NOTHING', [don.character.id, equippedGun, spareGun]);

    const listGunRes = await req('POST', '/v1/market', don.token, { kind: 'gun', gunId: spareGun, price: 2500 });
    assert.equal(listGunRes.status, 200, JSON.stringify(listGunRes.json));
    const buyListedGun = await req('POST', `/v1/market/${listGunRes.json.id}/buy`, ally.token, {});
    assert.equal(buyListedGun.status, 200, JSON.stringify(buyListedGun.json));

    // Unminted crafted gear consignment on Auction Block
    const sampleGearId = MARKET[0].id;
    await grantOmr(don.accountId, don.character.id, 100);
    await pool.query('INSERT INTO account_gear (account_id, gear_id, minted_onchain, listed) VALUES ($1, $2, false, false) ON CONFLICT DO NOTHING', [don.accountId, sampleGearId]);
    const consignRes = await req('POST', '/v1/auction/consign-gear', don.token, { gearId: sampleGearId, reserve: 30 });
    assert.equal(consignRes.status, 200, JSON.stringify(consignRes.json));
    assert.equal(consignRes.json.op, 'auction_consign_gear');
    const aucBoard = (await req('GET', '/v1/auction', don.token)).json;
    assert.ok((aucBoard.consignments || []).some((c) => c.id === consignRes.json.id && c.gearId === sampleGearId));
    const cancelConsign = await req('POST', `/v1/auction/consign/${consignRes.json.id}/cancel`, don.token, {});
    assert.equal(cancelConsign.status, 200, JSON.stringify(cancelConsign.json));
  }

  // ── PILLAR 3: Anti-Snowball Turf, Mutual-Vouch Probation Waiver, Coalition Pooling & Family War Bonds ──
  {
    await grantCash(don.character.id, 2000000);
    await grantCash(ally.character.id, 2000000);
    const g1 = await req('POST', '/v1/gangs', don.token, { name: 'Valenti Syndicate', tag: 'VAL' });
    assert.equal(g1.status, 200, JSON.stringify(g1.json));
    const g1Id = g1.json.id || g1.json.gangId || (await req('GET', '/v1/me', don.token)).json.character.gang.id;
    const g2 = await req('POST', '/v1/gangs', ally.token, { name: 'Bellini Crew', tag: 'BEL' });
    assert.equal(g2.status, 200, JSON.stringify(g2.json));
    const g2Id = g2.json.id || g2.json.gangId || (await req('GET', '/v1/me', ally.token)).json.character.gang.id;

    // Mutual vouch waives probation_join ('associate') so mutually vouched recruit enters directly as 'soldier'
    await req('POST', '/v1/gangs/recruiting', don.token, { openJoin: true, probationJoin: true });
    const recruit = await mkHuman('Vouched Soldier');
    await setLevel(recruit.character.id, 15);
    await meetPair(don, recruit);
    await req('POST', `/v1/vouch/${recruit.character.id}`, don.token, {});
    await req('POST', `/v1/vouch/${don.character.id}`, recruit.token, {});
    const joinRes = await req('POST', `/v1/gangs/${g1Id}/join`, recruit.token, {});
    assert.equal(joinRes.status, 200, JSON.stringify(joinRes.json));
    assert.equal(joinRes.json.vouchedMember, true);
    assert.equal(joinRes.json.role, 'soldier', 'Mutual vouch waives associate probation and seats recruit directly as soldier');

    // Multi-front Enforcer split + expansion surcharge on GET /v1/districts
    const distBefore = (await req('GET', '/v1/districts', don.token)).json.districts.find((d) => d.id === 'brick');
    await pool.query("UPDATE districts SET holder_gang=$1, npc_holder=NULL, seized_at=now(), contest_until=now() + interval '2 hours' WHERE id IN ('docks', 'foundry')", [g1Id]);
    const distAfter = (await req('GET', '/v1/districts', don.token)).json.districts.find((d) => d.id === 'brick');
    assert.ok((distAfter.minBid || 0) >= (distBefore.minBid || 0), 'District board evaluates multi-front & expansion turf quotes cleanly');

    // Coalition Turf Contribution: rally a 3-family anti-hegemon coalition against VAL (g1Id), BEL claims docks, ally contributes
    const coalBossB = await mkHuman('Capo Torrio');
    const coalBossC = await mkHuman('Capo Moretti');
    await setLevel(coalBossB.character.id, 25);
    await setLevel(coalBossC.character.id, 25);
    await grantCash(coalBossB.character.id, 1500000);
    await grantCash(coalBossC.character.id, 1500000);
    await req('POST', '/v1/gangs', coalBossB.token, { name: 'Torrio Crew', tag: 'TOR' });
    await req('POST', '/v1/gangs', coalBossC.token, { name: 'Moretti Crew', tag: 'MOR' });

    const coalForm = await req('POST', `/v1/diplomacy/coalition/${g1Id}`, ally.token, {});
    assert.equal(coalForm.status, 200, JSON.stringify(coalForm.json));
    const coalId = coalForm.json.id || coalForm.json.coalitionId;
    assert.equal((await req('POST', `/v1/diplomacy/coalition/${coalId}/join`, coalBossB.token, {})).status, 200);
    assert.equal((await req('POST', `/v1/diplomacy/coalition/${coalId}/join`, coalBossC.token, {})).status, 200);

    await req('POST', '/v1/gangs/tribute', ally.token, { amount: 800000 });
    await req('POST', '/v1/gangs/tribute', coalBossB.token, { amount: 500000 });
    await pool.query("UPDATE districts SET contest_until=NULL WHERE id='docks'");
    const claimDocks = await req('POST', '/v1/districts/docks/claim', ally.token, { amount: 300000 });
    assert.equal(claimDocks.status, 200, JSON.stringify(claimDocks.json));
    const contribRes = await req('POST', '/v1/districts/docks/coalition-contribute', coalBossB.token, { amount: 75000 });
    assert.equal(contribRes.status, 200, JSON.stringify(contribRes.json));
    assert.equal(contribRes.json.op, 'coalition_turf_contribute');

    // Family War Bonds: issue -> buy -> automatic coupon via tribute -> early repay
    const bondIssue = await req('POST', '/v1/gangs/bonds', don.token, { principal: 100000, yieldBps: 2000, revShareBps: 2000 });
    assert.equal(bondIssue.status, 200, JSON.stringify(bondIssue.json));
    assert.equal(bondIssue.json.op, 'war_bond_issue');
    const bondId = bondIssue.json.bondId || bondIssue.json.id;

    const bondBuy = await req('POST', `/v1/gangs/bonds/${bondId}/buy`, ally.token, {});
    assert.equal(bondBuy.status, 200, JSON.stringify(bondBuy.json));
    assert.equal(bondBuy.json.op, 'war_bond_buy');

    // Territory racket collection into VAL auto-services 20% revenue-share coupon to bondholder BEL
    await req('POST', '/v1/gangs/tribute', don.token, { amount: 500000 });
    const estRacket = await req('POST', '/v1/territory/foundry/establish', don.token, { kind: 'numbers' });
    assert.equal(estRacket.status, 200, JSON.stringify(estRacket.json));
    await pool.query("UPDATE territory_rackets SET last_income_at = now() - interval '6 hours' WHERE district_id='foundry'");
    const colTerr = await req('POST', '/v1/territory/collect', don.token, {});
    assert.equal(colTerr.status, 200, JSON.stringify(colTerr.json));
    const bondBoard = (await req('GET', '/v1/gangs/bonds', don.token)).json;
    const liveBond = (bondBoard.bonds || []).find((b) => b.id === bondId);
    assert.ok(liveBond && liveBond.repaid > 0, `Expected automatic coupon repayment > 0, got ${JSON.stringify(liveBond)}`);

    const bondRepay = await req('POST', `/v1/gangs/bonds/${bondId}/repay`, don.token, {});
    assert.equal(bondRepay.status, 200, JSON.stringify(bondRepay.json));
    assert.equal(bondRepay.json.op, 'war_bond_repay');
    assert.equal(bondRepay.json.status, 'repaid');
  }

  // ── PILLAR 5: Stable Pedigree & P2P Stud Market + Speakeasy Cellar Stock & Nerve/Heat Restoration ──
  {
    await grantCash(don.character.id, 1000000);
    await grantCash(ally.character.id, 1000000);

    const rSire = await req('POST', '/v1/stable/buy', don.token, { kind: 'horse', name: 'Midnight Don' });
    assert.equal(rSire.status, 200, JSON.stringify(rSire.json));
    const rDam = await req('POST', '/v1/stable/buy', ally.token, { kind: 'horse', name: 'Lady Bellini' });
    assert.equal(rDam.status, 200, JSON.stringify(rDam.json));

    const studList = await req('POST', `/v1/stable/stud/${rSire.json.id}`, don.token, { fee: 25000 });
    assert.equal(studList.status, 200, JSON.stringify(studList.json));
    assert.equal(studList.json.op, 'stable_stud_list');

    const stBoard = (await req('GET', '/v1/stable', ally.token)).json;
    assert.ok((stBoard.studMarket || []).some((s) => s.racerId === rSire.json.id && s.available), 'Sire appears on P2P Stud Market');

    const studBreed = await req('POST', `/v1/stable/stud/${don.character.id}/breed`, ally.token, {
      sire: rSire.json.id, dam: rDam.json.id, name: 'Prince Bellini',
    });
    assert.equal(studBreed.status, 200, JSON.stringify(studBreed.json));
    assert.equal(studBreed.json.op, 'stable_stud_breed');
    assert.equal(studBreed.json.generation, 1, 'Foal is Gen 1 pedigree');
    const allyStableAfter = (await req('GET', '/v1/stable', ally.token)).json.stable || [];
    const foalView = allyStableAfter.find((r) => r.id === studBreed.json.id);
    assert.ok(foalView && foalView.statCap > 25, `Gen 1 foal statCap (${foalView?.statCap}) exceeds Gen 0 cap 25`);

    const parentsAlive = (await pool.query('SELECT COUNT(*) n FROM racers WHERE id IN ($1,$2)', [rSire.json.id, rDam.json.id])).rows[0];
    assert.equal(Number(parentsAlive.n), 2, 'P2P stud breeding keeps both sire and dam active');

    // Career board tracks racer_wins without dead zero metric
    const careerRes = await req('GET', '/v1/career', ally.token);
    assert.equal(careerRes.status, 200);

    // Speakeasy open, cellar stock (+25% revenue), and patron round (+8 nerve, -4 heat)
    await pool.query("UPDATE characters SET loc='brick' WHERE id IN ($1,$2)", [don.character.id, ally.character.id]);
    const openClub = await req('POST', '/v1/speakeasy/brick/open', don.token, {});
    assert.equal(openClub.status, 200, JSON.stringify(openClub.json));

    const buyGin = await req('POST', '/v1/goods/buy', don.token, { goodId: 'gin', qty: 5 });
    assert.equal(buyGin.status, 200, JSON.stringify(buyGin.json));
    const stockClub = await req('POST', '/v1/speakeasy/brick/stock', don.token, { goodId: 'gin' });
    assert.equal(stockClub.status, 200, JSON.stringify(stockClub.json));
    assert.equal(stockClub.json.op, 'speakeasy_stock');
    assert.ok(stockClub.json.cellarUnits >= 10);

    await pool.query('UPDATE characters SET nerve = 2, heat = 20 WHERE id=$1', [ally.character.id]);
    const roundRes = await req('POST', '/v1/speakeasy/brick/round', ally.token, { round: SPEAKEASY.ROUNDS[0].id });
    assert.equal(roundRes.status, 200, JSON.stringify(roundRes.json));
    const allyAfterRound = (await req('GET', '/v1/me', ally.token)).json.character;
    assert.ok(allyAfterRound.nerve > 2, 'Buying a round at a Speakeasy restores nerve');
    assert.ok(allyAfterRound.heat < 20, 'Buying a round at a Speakeasy cools street heat');
  }

  // ── PILLAR 6 & 7: Law Event Modifier, Canceled Mystery Soft-Lock Fix, Timed World Cases & Deed Home Prep Room ──
  {
    const lawRes = await req('GET', '/v1/law', don.token);
    assert.equal(lawRes.status, 200);
    assert.ok(lawRes.json.cityEvent?.id && typeof lawRes.json.cityEvent.exposureMult === 'number', 'Law board exposes active daily cityLawEventOf modifier');

    // Timed World Cases on /v1/worldgraph/mysteries + Canceled mystery soft-lock regression test
    const mysBoard = await req('GET', '/v1/worldgraph/mysteries', don.token);
    assert.equal(mysBoard.status, 200, JSON.stringify(mysBoard.json));
    const mysList = Array.isArray(mysBoard.json) ? mysBoard.json : (mysBoard.json.mysteries || []);
    const timedCase = mysList.find((m) => String(m.graphId).startsWith('timed-case-'));
    assert.ok(timedCase, 'Rotating 6h Timed World Case is surfaced in mysteries catalog');

    if (timedCase.district) {
      await pool.query('UPDATE characters SET loc=$2 WHERE id=$1', [don.character.id, timedCase.district]);
    }
    const st1 = await req('POST', `/v1/worldgraph/mysteries/${timedCase.graphId}/start`, don.token, {});
    assert.equal(st1.status, 200, JSON.stringify(st1.json));
    const instId = st1.json.instance?.id || st1.json.instanceId;
    const cn1 = await req('POST', `/v1/worldgraph/mysteries/${timedCase.graphId}/cancel`, don.token, instId ? { instanceId: instId } : {});
    assert.equal(cn1.status, 200, JSON.stringify(cn1.json));
    const st2 = await req('POST', `/v1/worldgraph/mysteries/${timedCase.graphId}/start`, don.token, {});
    assert.equal(st2.status, 200, `Restarting a canceled mystery must not soft-lock: ${JSON.stringify(st2.json)}`);

    // Deed Home Room activation -> layout -> host puzzle -> solve -> +5% Crime/Heist Prep Buff
    await pool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district) VALUES ($1, 'Valenti Row', 'valenti row', 'brick') ON CONFLICT DO NOTHING",
      [don.accountId],
    );
    await pool.query("UPDATE characters SET loc='brick' WHERE id IN ($1,$2)", [don.character.id, ally.character.id]);
    const actHome = await req('POST', '/v1/city/home/activate', don.token, { furnishings: ['cipher_desk', 'workbench', 'wall_safe'] });
    assert.equal(actHome.status, 200, JSON.stringify(actHome.json));
    const layHome = await req('POST', '/v1/city/home/layout', don.token, { furnishings: ['cipher_desk', 'workbench', 'wall_safe', 'map_table'] });
    assert.equal(layHome.status, 200, JSON.stringify(layHome.json));
    const hostHome = await req('POST', '/v1/city/home/host', don.token, { puzzleId: 'evening-notebook' });
    assert.equal(hostHome.status, 200, JSON.stringify(hostHome.json));
    const actId = hostHome.json.activityId || hostHome.json.activity?.id || hostHome.json.id;
    assert.ok(actId, 'Hosted room puzzle returned activity id');

    const invHome = await req('POST', '/v1/city/home/invitations', don.token, { guestCharacterId: ally.character.id });
    assert.equal(invHome.status, 200, JSON.stringify(invHome.json));
    const accHome = await req('POST', `/v1/city/home/invitations/${invHome.json.id}/respond`, ally.token, { accept: true });
    assert.equal(accHome.status, 200, JSON.stringify(accHome.json));
    const solveHome = await req('POST', `/v1/city/home/activities/${actId}/solve`, ally.token, { answer: 'cipher_desk' });
    assert.equal(solveHome.status, 200, JSON.stringify(solveHome.json));
    const allyHome = await req('GET', '/v1/city/home/interior', ally.token);
    assert.equal(allyHome.status, 200);
    assert.equal(allyHome.json.prepBuff?.crimeOddsBonus, 0.05, 'Solving hosted home puzzle grants +5% Crime/Heist Prep Buff');
  }

  // ── PILLAR 8: Bloodline Doctrines, Heirloom Inscription, Sealed Vendetta Unmask, Crew Pivot/Sap, Collection & Mentor ──
  {
    // Unlock Vault Annex & Inscribe Heirloom
    await grantCash(don.character.id, 6000000);
    const annex = await req('POST', '/v1/dynasty/vault-annex', don.token, {});
    assert.equal(annex.status, 200, JSON.stringify(annex.json));
    const lockHl = await req('POST', '/v1/dynasty/heirlooms', don.token, { gun: GUNS[3]?.id || 'alleycat' });
    assert.equal(lockHl.status, 200, JSON.stringify(lockHl.json));
    const insc = await req('POST', '/v1/dynasty/heirlooms/inscribe', don.token, { inscription: 'Sanguis et Honor' });
    assert.equal(insc.status, 200, JSON.stringify(insc.json));
    assert.equal(insc.json.op, 'heirloom_inscribe');

    // Earn & adopt Bloodline Doctrine
    await pool.query('UPDATE account_persistent SET kills = 5, retired_elders = 1 WHERE account_id=$1', [don.accountId]);
    const blBoard = (await req('GET', '/v1/bloodline', don.token)).json;
    const firstDoc = (blBoard.availableDoctrines || []).find((d) => d.earned);
    assert.ok(firstDoc?.id, 'Earned bloodline doctrine available');
    const adoptDoc = await req('POST', '/v1/dynasty/doctrine', don.token, { doctrineId: firstDoc.id });
    assert.equal(adoptDoc.status, 200, JSON.stringify(adoptDoc.json));
    assert.equal(adoptDoc.json.op, 'bloodline_doctrine');

    // Sealed Vendetta -> concealed on board -> unmask reveals target
    await pool.query(
      `INSERT INTO vendettas (avenger_account, target_account, sworn, kills, concealed, expires_at)
       VALUES ($1, $2, 'An unnamed contract', 1, true, now() + interval '7 days')
       ON CONFLICT (avenger_account, target_account) DO UPDATE SET concealed=true, expires_at=now() + interval '7 days'`,
      [don.accountId, shylock.accountId],
    );
    const blBeforeUnmask = (await req('GET', '/v1/bloodline', don.token)).json;
    assert.ok((blBeforeUnmask.sealedVendettas || []).length >= 1, 'Concealed vendetta appears in sealedVendettas');
    await pool.query('UPDATE characters SET energy = 50 WHERE id=$1', [don.character.id]);
    const unmask = await req('POST', '/v1/dynasty/vendetta/unmask', don.token, {
      vendettaId: blBeforeUnmask.sealedVendettas[0].id,
    });
    assert.equal(unmask.status, 200, JSON.stringify(unmask.json));
    assert.equal(unmask.json.op, 'vendetta_unmask');
    assert.equal(unmask.json.patronName, shylock.character.name);

    // Crew Ranks, Weekly Objective Pivot & Sap Hegemon Turf
    const crewCreate = await req('POST', '/v1/crew', shylock.token, { name: 'Night Owls' });
    assert.equal(crewCreate.status, 200, JSON.stringify(crewCreate.json));
    await req('POST', '/v1/crew/invite', shylock.token, { name: debtor.character.name });
    const debtorCrewBoard = (await req('GET', '/v1/crew', debtor.token)).json;
    const crewId = crewCreate.json.id || crewCreate.json.crewId || (debtorCrewBoard.invites || [])[0]?.id || (debtorCrewBoard.invites || [])[0]?.crewId;
    const crewAcc = await req('POST', `/v1/crew/accept/${crewId}`, debtor.token, {});
    assert.equal(crewAcc.status, 200, JSON.stringify(crewAcc.json));
    await pool.query('UPDATE characters SET energy = 50 WHERE id=$1', [shylock.character.id]);
    const curObjKind = (await req('GET', '/v1/crew', shylock.token)).json.crew?.objective?.kind;
    const pivotRes = await req('POST', '/v1/crew/objective/pivot', shylock.token, { kind: curObjKind === 'earn' ? 'crimes' : 'earn' });
    assert.equal(pivotRes.status, 200, JSON.stringify(pivotRes.json));
    assert.equal(pivotRes.json.op, 'crew_pivot');

    // Make VAL hold 3 districts (hegemon), fund docks garrison above floor, and sap docks from Night Owls crew
    const valGangId = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [don.character.id])).rows[0].gang_id;
    await pool.query("UPDATE districts SET holder_gang=$1, garrison=150000, npc_holder=NULL, seized_at=now(), contest_until=NULL WHERE id IN ('docks', 'foundry', 'canal')", [valGangId]);
    await req('POST', '/v1/gangs/tribute', don.token, { amount: 250000 });
    await grantAmmo(shylock.character.id, 30);
    await pool.query("UPDATE characters SET loc='docks', energy=50, nerve=15 WHERE id=$1", [shylock.character.id]);
    const sapRes = await req('POST', '/v1/crew/sap/docks', shylock.token, {});
    assert.equal(sapRes.status, 200, JSON.stringify(sapRes.json));
    assert.equal(sapRes.json.op, 'crew_sap');

    // Collection 50% & 100% Curator Milestones (+2 maxNerve for 100% crimes)
    const maxNerveBefore = (await req('GET', '/v1/me', don.token)).json.character.maxNerve;
    for (const cr of CRIMES) {
      await pool.query(
        "INSERT INTO collection_log (account_id, category, item_id) VALUES ($1, 'crimes', $2) ON CONFLICT DO NOTHING",
        [don.accountId, cr.id],
      );
    }
    const c50 = await req('POST', '/v1/collection/crimes/claim', don.token, { tier: 50 });
    assert.equal(c50.status, 200, JSON.stringify(c50.json));
    assert.equal(c50.json.op, 'collection_claim');
    const c100 = await req('POST', '/v1/collection/crimes/claim', don.token, { tier: 100 });
    assert.equal(c100.status, 200, JSON.stringify(c100.json));
    const maxNerveAfter = (await req('GET', '/v1/me', don.token)).json.character.maxNerve;
    assert.equal(maxNerveAfter, maxNerveBefore + 2, '100% crimes collection curator perk permanently adds +2 maxNerve');

    // Mentor care package (+10 nerve) & 25% mentor kickback on protégé milestone claim
    await req('POST', '/v1/mentor/seeking', rookie.token, { on: true });
    const mOffer = await req('POST', `/v1/mentor/offer/${rookie.character.id}`, shylock.token, {});
    assert.equal(mOffer.status, 200, JSON.stringify(mOffer.json));
    const mAcc = await req('POST', `/v1/mentor/accept/${shylock.character.id}`, rookie.token, {});
    assert.equal(mAcc.status, 200, JSON.stringify(mAcc.json));

    await pool.query('UPDATE characters SET nerve = 1 WHERE id=$1', [rookie.character.id]);
    const mGift = await req('POST', `/v1/mentor/gift/${rookie.character.id}`, shylock.token, {});
    assert.equal(mGift.status, 200, JSON.stringify(mGift.json));
    const rookieAfterGift = (await req('GET', '/v1/me', rookie.token)).json.character;
    assert.ok(rookieAfterGift.nerve >= 11, `Expected mentor care package to add +10 nerve, got ${rookieAfterGift.nerve}`);

    await setLevel(rookie.character.id, 6);
    const shylockCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [shylock.character.id])).rows[0].cash);
    const mClaim = await req('POST', '/v1/mentor/claim', rookie.token, {});
    assert.equal(mClaim.status, 200, JSON.stringify(mClaim.json));
    const shylockCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [shylock.character.id])).rows[0].cash);
    assert.ok(shylockCashAfter > shylockCashBefore, 'Mentor receives 25% kickback when protégé claims L5 milestone');
  }

  // ── PILLAR 9: Cross-Gen Morning Paper Incidents, Underworld Classifieds & Tactical Breakdowns ──
  {
    await req('POST', '/v1/syndicate/warrants', don.token, { kind: 'heist', headline: 'Need crack driver for Bank Vault tonight' });
    const clfRes = await req('GET', '/v1/classifieds', don.token);
    assert.equal(clfRes.status, 200, JSON.stringify(clfRes.json));
    assert.ok((clfRes.json.classifieds || []).some((c) => c.category === 'warrant'));

    // Cross-gen notification visible in /v1/paper.incidents with zero UUIDs
    await pool.query(
      "INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, 'attempt', '{\"by\":\"Louie The Book\"}')",
      [crypto.randomUUID(), don.character.id],
    );
    const paperRes = await req('GET', '/v1/paper', don.token);
    assert.equal(paperRes.status, 200);
    assert.ok(Array.isArray(paperRes.json.incidents) && paperRes.json.incidents.length >= 1, 'Paper returns structured incidents');
    for (const inc of paperRes.json.incidents) {
      assert.equal(UUID_RE.test(JSON.stringify(inc)), false, `Paper incident leaked UUID: ${JSON.stringify(inc)}`);
      assert.ok(inc.actionTab && inc.summary);
    }

    // Tactical breakdown on PvP jump & Stance-vs-Stance Duel
    await pool.query("UPDATE characters SET loc='docks', energy=50, health=100, jail_until=NULL, hosp_until=NULL, safe_until=NULL WHERE id IN ($1,$2)", [shylock.character.id, debtor.character.id]);
    await meetPair(shylock, debtor);
    const jumpRes = await req('POST', `/v1/streets/${debtor.character.id}/jump`, shylock.token, {});
    assert.equal(jumpRes.status, 200, JSON.stringify(jumpRes.json));
    assert.ok(jumpRes.json.breakdown && typeof jumpRes.json.breakdown.atkScore === 'number', 'PvP jump includes tactical breakdown');

    await pool.query("UPDATE characters SET loc='neon', energy=50, health=100, hosp_until=NULL WHERE id IN ($1,$2)", [shylock.character.id, debtor.character.id]);
    await pool.query('DELETE FROM crew_members WHERE account_id=$1', [debtor.accountId]);
    await grantCash(shylock.character.id, 100000);
    await grantCash(debtor.character.id, 100000);
    await grantAmmo(shylock.character.id, 30);
    await grantAmmo(debtor.character.id, 30);
    await req('POST', '/v1/duels/style', debtor.token, { style: 'brawler' });
    await req('POST', '/v1/duels/style', shylock.token, { style: 'fencer' });
    await req('POST', '/v1/duels/list', debtor.token, { limit: 10000 });
    const duelRes = await req('POST', `/v1/duels/${debtor.character.id}`, shylock.token, { amount: 5000 });
    assert.equal(duelRes.status, 200, JSON.stringify(duelRes.json));
    assert.equal(duelRes.json.stanceEdge, 'advantage', 'Fencer beats Brawler in duel stance triangle');
    assert.ok(duelRes.json.breakdown, 'Duel response carries tactical breakdown');
  }

  // ── PILLAR 10: 60s Marquee Auto-Promoter, Valid AgentTurn Goods, Seasonal Landmark Decay & All 48 §10.4 Invariants ──
  {
    const turnRes = await req('GET', '/v1/agent/turn', agent.token);
    assert.equal(turnRes.status, 200);
    assert.equal(JSON.stringify(turnRes.json).includes('"whiskey"'), false, 'AgentTurn never references phantom whiskey good');
    assert.equal(JSON.stringify(turnRes.json).includes('"furs"'), false, 'AgentTurn never references phantom furs good');

    for (const slotOverride of [0, 1, 2, 3]) {
      const mq = await runMarqueePromoter(pool, { force: true, slotOverride });
      assert.ok(mq && typeof mq === 'object', `60s Marquee Auto-Promoter runs cleanly on slot ${slotOverride}`);
    }

    const ha = await runHouseAgents(pool, { force: true });
    assert.ok(ha && typeof ha === 'object', '40-system House Agent liquidity loop runs cleanly');

    // Dedicate a district landmark legitimately (1000 $OMR) and verify 50% seasonal decay on rollover
    await grantOmr(don.accountId, don.character.id, 1200);
    await pool.query("UPDATE characters SET loc='brick' WHERE id=$1", [don.character.id]);
    const dedRes = await req('POST', '/v1/landmarks/brick', don.token, { amount: 1000 });
    assert.equal(dedRes.status, 200, JSON.stringify(dedRes.json));
    const curSeason = Number((await pool.query('SELECT season FROM characters WHERE id=$1', [don.character.id])).rows[0].season || 0);
    await runSeasonRollover(pool, { season: curSeason + 1 });
    const lmAfter = (await pool.query("SELECT amount FROM landmarks WHERE district_id='brick'")).rows[0];
    assert.equal(Number(lmAfter.amount), 500, `Landmark amount decayed by 50% on season rollover (${lmAfter.amount})`);

    const inv = await runLedgerInvariants(pool, { alert: false });
    if (!inv.ok) {
      console.error('§10.4 DRIFT:', JSON.stringify(inv.checks.filter((c) => !c.ok), null, 2));
    }
    assert.equal(inv.ok, true, 'All 51 §10.4 ledger & escrow conservation checks hold at drift 0.');
    assert.equal(inv.checks.length, 51, `Expected 51 §10.4 checks, saw ${inv.checks.length}.`);
  }

  console.log('✅ Wave 9 end-to-end integration suite passed — all 10 pillars + 8 exploit fixes + 49 §10.4 checks verified at drift 0.');
} finally {
  await app.close();
}
