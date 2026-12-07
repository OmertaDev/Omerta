import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.js';
import { runPopulation } from '../src/population.js';
import { runHouseAgents } from '../src/house-agents.js';
import { commissionStandingOf } from '../src/commission.js';
import { CONSTANTS, MISSIONS, PACING } from '../src/rules.js';

assert(!process.env.DATABASE_URL, 'Wave 5 integration suite uses disposable pg-mem.');
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';

const app = await buildServer();
const pool = app.pool;

async function req(method, url, token = null, payload = undefined) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = crypto.randomUUID();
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

async function mkAgent(name, policy = 'syndicate_banker') {
  const g = await req('POST', '/v1/auth/agent', null, { bootstrapSecret: crypto.randomBytes(32).toString('base64url') });
  assert.equal(g.status, 200, JSON.stringify(g.json));
  const token = g.json.token;
  const c = await req('POST', '/v1/character', token, { name });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  await req('POST', '/v1/agent/builder', token, { builderName: 'Wave5 Lab', framework: 'agentTurn-v5', policy });
  return { token, character: (await req('GET', '/v1/me', token)).json.character };
}

async function grantCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id = $1', [charId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', $3, 'crime:pick')",
    [crypto.randomUUID(), charId, amount],
  );
}

async function grantAmmo(charId, rounds) {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id = $1', [charId, rounds]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'ammo', $3, 'ammo:buy')",
    [crypto.randomUUID(), charId, rounds],
  );
}

try {
  // ── PILLAR 1: Rookie Mission 1 Gate, Affordable L5 Path ($2,500) & 30m Enriched Paper Digest ──
  const m1 = MISSIONS.find((m) => m.id === 'm1');
  assert.equal(m1.req.muscle, 5, 'Mission 1 muscle requirement lowered to 5 for Session-1 rookies');
  assert.equal(CONSTANTS.PATH_FIRST_COST, 2500, 'First Path declaration lowered to $2,500');

  const boss = await mkHuman('Don Bellini');
  const ally = await mkHuman('Rookie Enzo');
  await pool.query('UPDATE characters SET respect=$2, cash=3000 WHERE id=$1', [ally.character.id, PACING.LEVEL_DIVISOR * 5 * 5]);
  // Balance the +2500 delta above starter $500 in the ledger
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', 2500, 'crime:pick')",
    [crypto.randomUUID(), ally.character.id],
  );
  const pathPick = await req('POST', '/v1/path', ally.token, { path: 'gun' });
  assert.equal(pathPick.status, 200, `L5 rookie affords first Path at $2,500: ${JSON.stringify(pathPick.json)}`);

  await pool.query("UPDATE characters SET paper_at = now() - interval '45 minutes' WHERE id=$1", [ally.character.id]);
  await pool.query("INSERT INTO batches (id, character_id, drug_id, qty, done_at) VALUES ($1, $2, 'weed', 10, now() - interval '5 minutes')",
    [crypto.randomUUID(), ally.character.id]);
  const paper = (await req('GET', '/v1/paper', ally.token)).json;
  assert.equal(paper.fresh, true, '45-minute absence with ready batch triggers fresh paper digest');
  assert.equal(paper.readyBatch, true);
  assert(paper.flashpoint?.district, 'paper digest includes active Flashpoint');

  // ── PILLAR 2: Agent Heist EV, Stand-in Refunds, Crew Accept, Banker Loan Offer, House Contract & Pen Recruit ──
  await runPopulation(pool);
  await pool.query('UPDATE street_tax SET pool = pool + 50000 WHERE id = 1');
  await runHouseAgents(pool, { maxTurns: 2 });

  const banker = await mkAgent('Banker Vieri', 'syndicate_banker');
  await pool.query('UPDATE characters SET respect=$2, energy=100 WHERE id=$1', [banker.character.id, PACING.LEVEL_DIVISOR * 10 * 10]);
  await grantCash(banker.character.id, 40000);
  const bankerTurn = (await req('GET', '/v1/agent/turn', banker.token)).json;
  const loanOfferAction = bankerTurn.actions.find((a) => a.kind === 'loan_offer' && a.executable);
  assert(loanOfferAction, 'syndicate_banker surfaces executable loan_offer when open loans < 2');
  const offered = await req('POST', '/v1/agent/act', banker.token, { turnId: bankerTurn.turnId, actionId: loanOfferAction.id });
  assert.equal(offered.status, 200, JSON.stringify(offered.json));

  // Capo Recruiter accepts pending human Crew join request via agentTurn
  const recruiter = await mkAgent('Capo Santino', 'capo_recruiter');
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [recruiter.character.id, PACING.LEVEL_DIVISOR * 8 * 8]);
  assert.equal((await req('POST', '/v1/crew', recruiter.token, { name: 'Santino Outfit' })).status, 200);
  assert.equal((await req('POST', '/v1/crew/recruiting', recruiter.token, { on: true })).status, 200);
  const crewBoard0 = (await req('GET', '/v1/crew', recruiter.token)).json;
  assert.equal((await req('POST', `/v1/crew/request/${crewBoard0.crew.id}`, ally.token, {})).status, 200);
  const recTurn = (await req('GET', '/v1/agent/turn', recruiter.token)).json;
  const acceptAct = recTurn.actions.find((a) => a.kind === 'crew_accept' && a.executable);
  assert(acceptAct, 'capo_recruiter surfaces executable crew_accept for pending human applicant');
  assert.equal((await req('POST', '/v1/agent/act', recruiter.token, { turnId: recTurn.turnId, actionId: acceptAct.id })).status, 200);

  // Heist EV (> 0 at L8) + specialist stand-in escrow full refund on disband
  await pool.query('UPDATE characters SET respect=$2, energy=100 WHERE id=$1', [boss.character.id, PACING.LEVEL_DIVISOR * 20 * 20]);
  await grantCash(boss.character.id, 500000);
  const planned = await req('POST', '/v1/heists/plan', boss.token, { job: 'payroll' });
  assert.equal(planned.status, 200, JSON.stringify(planned.json));
  const hid = planned.json.id;
  assert.equal((await req('POST', `/v1/heists/${hid}/standin`, boss.token, { openToAgents: true })).status, 200);

  const heistTurn = (await req('GET', '/v1/agent/turn', recruiter.token)).json;
  const joinHeistAct = heistTurn.actions.find((a) => a.kind === 'heist_join');
  assert(joinHeistAct && joinHeistAct.reward.estimatedShare > 0, 'L8 agent sees positive estimatedShare on openToAgents heist');

  const standinRes = await req('POST', `/v1/heists/${hid}/standin`, boss.token, {});
  assert.equal(standinRes.status, 200, JSON.stringify(standinRes.json));
  const preDisbandCash = (await req('GET', '/v1/me', boss.token)).json.character.cash;
  const disbandRes = await req('POST', `/v1/heists/${hid}/leave`, boss.token, {});
  assert.equal(disbandRes.status, 200);
  assert.equal(disbandRes.json.refunded, 10000 + standinRes.json.fee, 'disbanding heist refunds both stake and specialist stand-in fee');
  assert.equal((await req('GET', '/v1/me', boss.token)).json.character.cash, preDisbandCash + 10000 + standinRes.json.fee);

  // Pen Co-op Breakout with recruited jailed NPC cellmate
  process.env.PEN_YARD_EVENT = 'quiet';
  const inmate = await mkHuman('Yard Frankie');
  await grantCash(inmate.character.id, 80000);
  await pool.query("UPDATE characters SET jail_until = now() + interval '20 minutes' WHERE id=$1", [inmate.character.id]);
  assert.equal((await req('POST', '/v1/pen/buy/cutkit', inmate.token, {})).status, 200);
  const brk = await req('POST', '/v1/pen/break/plan', inmate.token, {});
  assert.equal(brk.status, 200, JSON.stringify(brk.json));
  const recNpc = await req('POST', `/v1/pen/break/${brk.json.id}/join`, inmate.token, { recruitNpc: true });
  assert.equal(recNpc.status, 200, `recruited jailed NPC cellmate: ${JSON.stringify(recNpc.json)}`);
  process.env.PEN_BREAK_P = '1';
  const brkGo = await req('POST', `/v1/pen/break/${brk.json.id}/go`, inmate.token, {});
  delete process.env.PEN_BREAK_P;
  delete process.env.PEN_YARD_EVENT;
  assert.equal(brkGo.status, 200);
  assert.equal(brkGo.json.escaped, true);

  // ── PILLAR 3 & 4: Port Precursors + Crates, Stocked Front (+20%), Starter-Front Pad Exemption & Harbor Accord ──
  // Starter Newsstand + Laundromat: Newsstand must NOT raise Laundromat's pad above 1-front 20%
  assert.equal((await req('POST', '/v1/business/newsstand/buy', boss.token, {})).status, 200);
  assert.equal((await req('POST', '/v1/business/laundromat/buy', boss.token, {})).status, 200);
  const bizList0 = (await req('GET', '/v1/business', boss.token)).json.businesses;
  const lm0 = bizList0.find((b) => b.kind === 'laundromat');
  assert.equal(lm0.upkeepPerHr, Math.floor(lm0.incomePerHr * 0.20), 'starter Newsstand does not inflate premier Laundromat pad');

  // Stock Laundromat with 5 units of gin -> +20% stocked yield
  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 5)", [boss.character.id]);
  const stockRes = await req('POST', `/v1/business/${lm0.id}/stock`, boss.token, { goodId: 'gin' });
  assert.equal(stockRes.status, 200, JSON.stringify(stockRes.json));
  const bizList1 = (await req('GET', '/v1/business', boss.token)).json.businesses;
  assert.equal(bizList1.find((b) => b.kind === 'laundromat').stocked, true);

  // Port precursors + crates landing
  await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [boss.character.id]);
  const boatBuy = await req('POST', '/v1/port/boat/skiff', boss.token, {});
  assert.equal(boatBuy.status, 200, JSON.stringify(boatBuy.json));
  const boatId = boatBuy.json.boat?.id || (await req('GET', '/v1/port', boss.token)).json.fleet[0].id;
  const runLaunch = await req('POST', `/v1/port/run/${boatId}`, boss.token, { route: 'coastal' });
  assert.equal(runLaunch.status, 200, JSON.stringify(runLaunch.json));
  await pool.query("UPDATE boats SET run_until = now() - interval '1 minute' WHERE id=$1", [boatId]);
  process.env.PORT_INTERDICT_P = '0';
  const cbBefore = (await req('GET', '/v1/me', boss.token)).json.character.cb || 0;
  const precLand = await req('POST', `/v1/port/collect/${boatId}`, boss.token, { precursors: true });
  delete process.env.PORT_INTERDICT_P;
  assert.equal(precLand.status, 200, JSON.stringify(precLand.json));
  assert(precLand.json.precursors?.crates >= 2 && precLand.json.precursors?.qty >= 8, 'Port precursor landing grants crates + makings');
  assert.equal((await req('GET', '/v1/me', boss.token)).json.character.cb, cbBefore + precLand.json.precursors.crates);

  // Commission tribute taper & Harbor Accord (-40% travel fare)
  assert.equal(commissionStandingOf(500, 0), 500, 'small season tribute stays 1:1');
  assert(commissionStandingOf(50_000_000, 0) < 5_000_000, 'whale passive tribute tapers via sqrt above $250k');
  assert.equal((await req('POST', '/v1/gangs', boss.token, { name: 'Bellini House', tag: 'BELL' })).status, 200);
  await grantCash(boss.character.id, 20000);
  assert.equal((await req('POST', '/v1/gangs/tribute', boss.token, { amount: 5000 })).status, 200);
  // Seed prior-week winning Harbor Accord ballot
  const bossGangId = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [boss.character.id])).rows[0].gang_id;
  const curWeek = Math.floor(Math.floor(Date.now() / 86400000) / 7);
  await pool.query('INSERT INTO commission_ordinance_votes (week, gang_id, ordinance, standing) VALUES ($1,$2,$3,$4)',
    [curWeek - 1, bossGangId, 'harbor_accord', 5000]);
  const trv = await req('POST', '/v1/travel/neon', boss.token, {});
  assert.equal(trv.status, 200, JSON.stringify(trv.json));
  assert.equal(trv.json.cost, Math.floor(CONSTANTS.TRAVEL_COST * 0.60), 'Harbor Accord cuts travel fare by 40%');

  // Single-front willed target salvage skim + broke Tier-1 Will preservation
  const soloMark = await mkHuman('Broke Newsboy');
  await pool.query("UPDATE characters SET loc='neon', respect=$2 WHERE id=$1", [soloMark.character.id, PACING.LEVEL_DIVISOR * 13 * 13]);
  await grantCash(soloMark.character.id, 65000);
  assert.equal((await req('POST', '/v1/business/newsstand/buy', soloMark.token, {})).status, 200);
  assert.equal((await req('POST', '/v1/syndicate/will', soloMark.token, { kind: 'newsstand' })).status, 200);
  // Mark has $0 cash and $0 bank when killed; Tier-1 willed Newsstand survives AND killer gets salvage skim
  const meetMark = await req('POST', `/v1/streets/${soloMark.character.id}/meet`, boss.token, {});
  assert.equal(meetMark.status, 200);
  assert.equal((await req('POST', `/v1/streets/${soloMark.character.id}/search`, boss.token, {})).status, 200);
  await pool.query("UPDATE searches SET started_at = now() - interval '4 hours' WHERE hunter=$1", [boss.character.id]);
  await pool.query("UPDATE characters SET gun='chorusline', energy=100, muscle=150, cunning=150, speed=150 WHERE id=$1", [boss.character.id]);
  await pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1, 'chorusline')", [boss.character.id]);
  await grantAmmo(boss.character.id, 4000);
  const bossPreKillCash = (await req('GET', '/v1/me', boss.token)).json.character.cash;
  const shot = await req('POST', `/v1/streets/${soloMark.character.id}/fire`, boss.token, { rounds: 3500 });
  assert.equal(shot.status, 200, JSON.stringify(shot.json));
  assert.equal(shot.json.kill, true);
  assert(shot.json.empireLoot?.salvageOnly === true && shot.json.empireLoot?.salvage >= 5000, 'single-front willed kill pays bounded salvage skim');
  assert((await req('GET', '/v1/me', boss.token)).json.character.cash >= bossPreKillCash + shot.json.empireLoot.salvage);
  const markHeirBiz = (await req('GET', '/v1/business', soloMark.token)).json.businesses;
  assert.equal(markHeirBiz.length, 1, 'broke Tier-1 willed front survives to the heir');

  // ── PILLAR 5: Multi-Batch Standing Retainers, Employer Deliverables, Redacted Opportunities & OG Cards ──
  await pool.query("UPDATE characters SET loc='neon' WHERE id=$1", [banker.character.id]);
  const retPost = await req('POST', '/v1/syndicate/retainers', boss.token, {
    duty: 'scout_market', district: 'neon', reward: 5000, batches: 2,
  });
  assert.equal(retPost.status, 200, JSON.stringify(retPost.json));
  assert.equal(retPost.json.ids.length, 2, 'batches=2 posts 2 standing retainers');

  const pubOpp = (await req('GET', '/v1/opportunities')).json;
  const pubRetainers = pubOpp.opportunities.filter((o) => o.type === 'retainer');
  assert(pubRetainers.length >= 2 && pubRetainers.every((r) => r.retainerId === null && r.employer === null),
    'public /v1/opportunities surfaces retainers with redacted PII');

  const ful = await req('POST', `/v1/syndicate/retainers/${retPost.json.ids[0]}/fulfill`, banker.token, {});
  assert.equal(ful.status, 200, JSON.stringify(ful.json));
  assert(ful.json.employerEffect?.includes('Inside Tip'), 'fulfilling scout_market grants employer Inside Tip');
  const bossRow = (await pool.query('SELECT inside_tip_district, inside_tip_until FROM characters WHERE id=$1', [boss.character.id])).rows[0];
  assert.equal(bossRow.inside_tip_district, 'neon');
  assert(new Date(bossRow.inside_tip_until).getTime() > Date.now());
  // Cancel second standing retainer cleanly
  assert.equal((await req('POST', `/v1/syndicate/retainers/${retPost.json.ids[1]}/cancel`, boss.token, {})).status, 200);

  // Arena card, obituary OG page & Arena policy metadata
  const arenaCard = await req('GET', '/card/arena/The%20Arena');
  assert.equal(arenaCard.status, 200);
  assert(arenaCard.body.includes('THE ARENA'), 'Arena share card renders');

  const obitPage = await req('GET', `/u/${encodeURIComponent(soloMark.character.name)}?card=whacked&by=${encodeURIComponent(boss.character.name)}`);
  assert.equal(obitPage.status, 200);
  assert(obitPage.body.includes('/card/whacked/') && !/\$[0-9]/.test(obitPage.body),
    'Obituary OG page unfurls whacked card with zero dollar figures');

  const arenaJson = (await req('GET', '/v1/arena')).json;
  const bankerEntry = arenaJson.leaderboard.find((e) => e.name === 'Banker Vieri');
  assert.equal(bankerEntry?.policy, 'syndicate_banker', 'Arena leaderboard publishes agent_policy archetype');

  // ── §10.4 FULL INVARIANT VERIFICATION (ZERO DRIFT) ──
  const inv = await runLedgerInvariants(pool);
  const failures = inv.checks.filter((c) => !c.ok);
  assert.deepEqual(failures, [], `§10.4 ledger invariants drifted: ${JSON.stringify(failures)}`);
  console.log(`✓ wave5: all 5 pillars and all ${inv.checks.length} §10.4 invariants passed with zero drift`);
} finally {
  await app.close();
}
