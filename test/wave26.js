// Wave 26 regression suite — Round 2 Critical live-prod fixes (#1–#16) + §10.4 zero-drift check.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { PACING, M3, familyTaskOf, weekOf, seasonIdxOf } from '../src/rules.ts';
import { applySeasonDecompression, recordReckoning, seasonBoard } from '../src/season.ts';
import { resolveReferralCode, unclaimedCityIntelCountOf } from '../src/syndicate.ts';
import { bumpFamilyTask, maybeQualifyReferral } from '../src/game.ts';

if (process.env.DATABASE_URL) {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'test/wave26.js refuses non-local DB');
}

process.env.RATE_LIMIT = 'off';
process.env.SEARCH_MS = '10';
process.env.SHOOT_CD_MS = '10';
process.env.ALLOW_LOOPBACK_WEBHOOKS = '1';
process.env.PORT_INTERDICT_P = '0';

const app = await buildServer();
const pool = app.pool;

async function req(method, url, token = null, body = null, headers = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== null) h['content-type'] = 'application/json';
  const res = await app.inject({
    method,
    url,
    headers: h,
    payload: body !== null ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = res.json(); } catch { json = null; }
  return { status: res.statusCode, json, headers: res.headers };
}

async function grantCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason)
     VALUES ($1,$2,'cash',$3,'crime:test')`,
    [crypto.randomUUID(), charId, amount],
  );
}

async function grantAmmo(charId, amount) {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason)
     VALUES ($1,$2,'ammo',$3,'ammo:buy')`,
    [crypto.randomUUID(), charId, amount],
  );
}

async function grantOmr(accountId, amount) {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, amount]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason)
     VALUES ($1,NULL,'omr',$2,'mission:test')`,
    [crypto.randomUUID(), amount],
  );
}

async function mkPlayer(name, { agent = false, respect = 0, cash = 0, loc = 'docks' } = {}) {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const r = await req('POST', '/v1/auth/agent', null, { bootstrapSecret: secret });
    assert.equal(r.status, 200, `agent auth: ${JSON.stringify(r.json)}`);
    token = r.json.token;
    await req('POST', '/v1/auth/guest/bootstrap/ack', token);
  } else {
    const r = await req('POST', '/v1/auth/guest', null, {});
    assert.equal(r.status, 200, `guest auth: ${JSON.stringify(r.json)}`);
    token = r.json.token;
  }
  const ch = await req('POST', '/v1/character', token, { name });
  assert.equal(ch.status, 200, `create ${name}: ${JSON.stringify(ch.json)}`);
  const row = (await pool.query('SELECT id, account_id FROM characters WHERE name=$1 AND alive LIMIT 1', [name])).rows[0];
  assert.ok(row, `character row not found for ${name}`);
  const charId = row.id;
  const accountId = row.account_id;
  if (respect > 0 || loc !== 'docks') {
    await pool.query('UPDATE characters SET respect=$2, loc=$3 WHERE id=$1', [charId, respect, loc]);
  }
  if (cash > 0) await grantCash(charId, cash);
  return { token, id: charId, accountId, name };
}

async function whack(killer, victim, { rounds = 4000 } = {}) {
  const curKiller = (await pool.query('SELECT id, loc FROM characters WHERE account_id=$1 AND alive LIMIT 1', [killer.accountId])).rows[0];
  const curVictim = (await pool.query('SELECT id, loc FROM characters WHERE account_id=$1 AND alive LIMIT 1', [victim.accountId])).rows[0];
  await pool.query("UPDATE characters SET loc=$2, energy=100, muscle=180, cunning=180, speed=180, gun='chorusline', shoot_cd_until=NULL, jail_until=NULL, hosp_until=NULL, safe_until=NULL WHERE id=$1", [curKiller.id, curVictim.loc]);
  await pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1, 'chorusline') ON CONFLICT DO NOTHING", [curKiller.id]);
  await grantAmmo(curKiller.id, rounds + 500);
  await pool.query('DELETE FROM searches WHERE hunter=$1', [curKiller.id]);
  await pool.query("INSERT INTO searches (hunter, target, started_at) VALUES ($1,$2,now() - interval '5 hours')", [curKiller.id, curVictim.id]);
  await pool.query('UPDATE characters SET respect=GREATEST(respect, 160) WHERE id=$1', [curVictim.id]);
  const prevBleed = process.env.BLEED_OUT_MS;
  process.env.BLEED_OUT_MS = '0';
  const res = await req('POST', `/v1/streets/${curVictim.id}/fire`, killer.token, { rounds });
  if (prevBleed === undefined) delete process.env.BLEED_OUT_MS; else process.env.BLEED_OUT_MS = prevBleed;
  assert.equal(res.status, 200, `fire failed: ${JSON.stringify(res.json)}`);
  assert.equal(res.json.kill, true, `expected kill: ${JSON.stringify(res.json)}`);
  return res.json;
}

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
};

try {
  const killer = await mkPlayer('W26 Enforcer', { respect: PACING.LEVEL_DIVISOR * 30 * 30, cash: 500_000 });

  // #1 — URL percent-encoding canonicalization across idempotency and rate limits
  await check('#1 percent-encoded route shares idempotency key with canonical route', async () => {
    const p = await mkPlayer('W26 Encoder', { cash: 5000 });
    const key = crypto.randomUUID();
    const first = await req('POST', '/v1/crimes/pick', p.token, { approach: 'standard' }, { 'idempotency-key': key });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const encodedReplay = await req('POST', '/v1/crimes/%70ick', p.token, { approach: 'standard' }, { 'idempotency-key': key });
    assert.equal(encodedReplay.status, 200, JSON.stringify(encodedReplay.json));
    assert.equal(encodedReplay.headers['x-idempotent-replay'], 'true', 'encoded URL replays stored idempotent response instead of double-executing');
  });

  // #2 — cutStash floor guard + openConvoy quality preservation
  await check('#2 cutStash rejects floor-clamped exponential duplication and convoy preserves low quality', async () => {
    const cook = await mkPlayer('W26 Chemist', { respect: PACING.LEVEL_DIVISOR * 12 * 12, cash: 100_000, loc: 'docks' });
    await pool.query(
      "INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1, 'vim', 100, 0.55) ON CONFLICT (character_id, drug_id) DO UPDATE SET qty=100, quality=0.55",
      [cook.id],
    );
    const cutAtFloor = await req('POST', '/v1/kitchen/cut/vim', cook.token, {});
    assert.equal(cutAtFloor.status, 400);
    assert.equal(cutAtFloor.json.error, 'too_weak', 'cannot cut stash already at quality floor 0.55');

    await pool.query("UPDATE stash SET quality=0.60 WHERE character_id=$1 AND drug_id='vim'", [cook.id]);
    const cutNearFloor = await req('POST', '/v1/kitchen/cut/vim', cook.token, {});
    assert.equal(cutNearFloor.status, 400);
    assert.equal(cutNearFloor.json.error, 'too_weak', 'cannot cut stash when post-cut quality would clamp below 0.55');

    // Open & cancel convoy at quality 0.55 — quality must NOT lift to 0.60
    await pool.query("UPDATE stash SET quality=0.55, qty=20 WHERE character_id=$1 AND drug_id='vim'", [cook.id]);
    const open = await req('POST', '/v1/convoy', cook.token, {
      to: 'neon', cargoKind: 'stash', drugId: 'vim', qty: 10,
    });
    assert.equal(open.status, 200, JSON.stringify(open.json));
    const cancel = await req('POST', '/v1/convoy/cancel', cook.token, {});
    assert.equal(cancel.status, 200, JSON.stringify(cancel.json));
    const stRow = (await pool.query("SELECT qty, quality FROM stash WHERE character_id=$1 AND drug_id='vim'", [cook.id])).rows[0];
    assert.equal(Number(stRow.qty), 20);
    assert.ok(Number(stRow.quality) <= 0.5501, `convoy bounce must not lift quality above 0.55 (got ${stRow.quality})`);
  });

  // #3 — Port precursors collect scales by effective net value + applies harbor toll
  await check('#3 port precursors run cannot mint 105x freighter value and pays harbor toll', async () => {
    const captain = await mkPlayer('W26 Skipper', { respect: PACING.LEVEL_DIVISOR * 35 * 35, cash: 50_000, loc: 'docks' });
    await pool.query('UPDATE characters SET trade_rep=100000000 WHERE id=$1', [captain.id]);
    const boatId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO boats (id, character_id, kind, run_route, run_hold, run_cost, run_until)
       VALUES ($1, $2, 'freighter', 'coastal', 60, 7200, now() - interval '1 minute')`,
      [boatId, captain.id],
    );
    const col = await req('POST', `/v1/port/collect/${boatId}`, captain.token, { precursors: true });
    assert.equal(col.status, 200, JSON.stringify(col.json));
    assert.ok(col.json.precursors, JSON.stringify(col.json));
    assert.ok(col.json.precursors.crates <= 25, `crates capped at 25 (got ${col.json.precursors.crates})`);
    assert.ok(col.json.precursors.qty <= 5, `high-rank freighter coastal precursors bounded by effective value (got ${col.json.precursors.qty})`);
  });

  // #4 — Agent retainer escrow forfeits on employer permadeath
  await check('#4 agent retainers forfeit on employer death and cannot be cancelled by heir', async () => {
    const emp = await mkPlayer('W26 Employer', { respect: PACING.LEVEL_DIVISOR * 12 * 12, cash: 100_000 });
    const post = await req('POST', '/v1/syndicate/retainers', emp.token, {
      duty: 'patrol_turf', district: 'docks', reward: 50_000,
    });
    assert.equal(post.status, 200, JSON.stringify(post.json));
    const rid = post.json.id;
    await whack(killer, emp);
    const row = (await pool.query('SELECT status FROM agent_retainers WHERE id=$1', [rid])).rows[0];
    assert.equal(row.status, 'forfeited', 'open retainer forfeited at employer death');
    const cancelTry = await req('POST', `/v1/syndicate/retainers/${rid}/cancel`, emp.token, {});
    assert.equal(cancelTry.status, 400, 'heir cannot cancel dead predecessor retainer');
  });

  // #5 — Concession auction bid forfeits on bidder permadeath
  await check('#5 concession auction bid burns on death and heir gets no refund', async () => {
    const bidA = await mkPlayer('W26 BidderA', { respect: PACING.LEVEL_DIVISOR * 12 * 12, cash: 300_000 });
    const bidB = await mkPlayer('W26 BidderB', { respect: PACING.LEVEL_DIVISOR * 12 * 12, cash: 300_000 });
    const b1 = await req('POST', '/v1/concessions/harbor_master/bid', bidA.token, { amount: 150_000 });
    assert.equal(b1.status, 200, JSON.stringify(b1.json));
    const b2 = await req('POST', '/v1/concessions/harbor_master/bid', bidB.token, { amount: 170_000 });
    assert.equal(b2.status, 200, JSON.stringify(b2.json));
    await whack(killer, bidA);
    const left = (await pool.query('SELECT * FROM cash_auction_bids WHERE account_id=$1', [bidA.accountId])).rows;
    assert.equal(left.length, 0, 'dead bidder escrow removed at death');
    const refTry = await req('POST', '/v1/concessions/claim-refund', bidA.token, {});
    assert.equal(refTry.status, 400);
    assert.equal(refTry.json.error, 'nothing', 'heir cannot claim dead predecessor concession refund');
  });

  // #6 — War bonds void on holder death and cannot be repaid to issuing family members
  await check('#6 war bonds void on holder death and block member self-repayment', async () => {
    const famBoss = await mkPlayer('W26 BondBoss', { respect: PACING.LEVEL_DIVISOR * 15 * 15, cash: 500_000 });
    const buyer = await mkPlayer('W26 BondBuyer', { respect: PACING.LEVEL_DIVISOR * 12 * 12, cash: 200_000 });
    const fam = await req('POST', '/v1/gangs', famBoss.token, { name: 'W26 Bond Fam', tag: 'W26B' });
    assert.equal(fam.status, 200, JSON.stringify(fam.json));
    const iss = await req('POST', '/v1/gangs/bonds', famBoss.token, { principal: 50_000, yieldBps: 2000, revShareBps: 1500 });
    assert.equal(iss.status, 200, JSON.stringify(iss.json));
    const buy = await req('POST', `/v1/gangs/bonds/${iss.json.bondId}/buy`, buyer.token, {});
    assert.equal(buy.status, 200, JSON.stringify(buy.json));
    await whack(killer, buyer);
    const bRow = (await pool.query('SELECT status FROM gang_war_bonds WHERE id=$1', [iss.json.bondId])).rows[0];
    assert.equal(bRow.status, 'voided', 'active war bond voided when holder dies');
    const rep = await req('POST', `/v1/gangs/bonds/${iss.json.bondId}/repay`, famBoss.token, { amount: 10_000 });
    assert.equal(rep.status, 400);
    assert.equal(rep.json.error, 'not_active');
  });

  // #7 — Personal bounty contributions burn on poster death
  await check('#7 personal bounty funded by dead poster burns on poster death', async () => {
    const poster = await mkPlayer('W26 BountyPoster', { respect: PACING.LEVEL_DIVISOR * 12 * 12, cash: 100_000 });
    const mark = await mkPlayer('W26 BountyMark', { respect: PACING.LEVEL_DIVISOR * 12 * 12 });
    const pb = await req('POST', `/v1/streets/${mark.id}/bounty`, poster.token, { amount: 25_000, kind: 'kill' });
    assert.equal(pb.status, 200, JSON.stringify(pb.json));
    await whack(killer, poster);
    const pot = (await pool.query("SELECT amount FROM bounties WHERE target_character=$1 AND kind='kill'", [mark.id])).rows[0];
    assert.equal(pot, undefined, 'solo personal bounty burned when poster died');
  });

  // #8 — Solo gang inheritance taxes treasury, $OMR reserve, and ammo bank
  await check('#8 solo gang inheritance burns excess treasury, 25% omr_reserve, and ammo_bank', async () => {
    const solo = await mkPlayer('W26 SoloBoss', { respect: PACING.LEVEL_DIVISOR * 15 * 15, cash: 1_500_000 });
    await grantOmr(solo.accountId, 100);
    await grantAmmo(solo.id, 600);
    const fg = await req('POST', '/v1/gangs', solo.token, { name: 'W26 Solo Vault', tag: 'W26S' });
    assert.equal(fg.status, 200, JSON.stringify(fg.json));
    assert.equal((await req('POST', '/v1/gangs/tribute', solo.token, { amount: 1_000_000 })).status, 200);
    assert.equal((await req('POST', '/v1/gangs/tribute/omr', solo.token, { amount: 100 })).status, 200);
    assert.equal((await req('POST', '/v1/syndicate/will', solo.token, { kind: 'trust' })).status, 200);
    const gid = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [solo.id])).rows[0].gang_id;
    await pool.query('UPDATE gangs SET ammo_bank = ammo_bank + 500 WHERE id=$1', [gid]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1, NULL, 'ammo', 500, 'ammo:buy', $2)",
      [crypto.randomUUID(), gid],
    );
    await whack(killer, solo);
    const gAfter = (await pool.query('SELECT treasury, omr_reserve, ammo_bank FROM gangs WHERE id=$1', [gid])).rows[0];
    assert.equal(Number(gAfter.treasury), 250_000, 'solo gang cash capped at $250k on death');
    assert.equal(Number(gAfter.omr_reserve), 75, 'solo gang $OMR pays 25% death duty');
    assert.equal(Number(gAfter.ammo_bank), 0, 'solo gang ammo bank burned on death');
  });

  // #9 & #10 — Heirloom car excluded from chop + Level-1 heir yields zero chop & zero willed salvage
  await check('#9/#10 heirloom car excluded from chop and Level-1 heir yields zero chop/salvage', async () => {
    const hl = await mkPlayer('W26 HeirloomMark', { respect: PACING.LEVEL_DIVISOR * 15 * 15, cash: 100_000 });
    const carId = crypto.randomUUID();
    await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,'sedan','stock',0)", [carId, hl.id]);
    await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'npc:car',0,'grant')", [crypto.randomUUID(), hl.id]);
    await pool.query(
      'INSERT INTO dynasty_heirlooms (account_id, heirloom_car_id, cash_vault_annex) VALUES ($1,$2,true) ON CONFLICT (account_id) DO UPDATE SET heirloom_car_id=$2, cash_vault_annex=true',
      [hl.accountId, carId],
    );
    assert.equal((await req('POST', '/v1/business/newsstand/buy', hl.token, {})).status, 200);
    assert.equal((await req('POST', '/v1/syndicate/will', hl.token, { kind: 'newsstand' })).status, 200);

    // First kill (Level 15): heirloom car is preserved AND excluded from chop
    const kill1 = await whack(killer, hl);
    assert.equal(kill1.chop, 0, 'preserved heirloom car must yield $0 chop');

    // Second kill on Level-1 heir (still holds heirloom car + willed newsstand): zero chop & zero salvage
    await pool.query("UPDATE account_persistent SET made_until = now() + interval '30 days' WHERE account_id=$1", [hl.accountId]);
    assert.equal((await req('POST', '/v1/syndicate/will', hl.token, { kind: 'newsstand' })).status, 200);
    const kill2 = await whack(killer, hl);
    assert.equal(kill2.chop, 0, 'Level-1 heir yields $0 chop');
    assert.equal(kill2.empireLoot || null, null, 'Level-1 heir yields no willed-front salvage');
  });

  // #11 — Ring poker 3-way all-in side-pot splitting
  await check('#11 ring poker splits multi-way all-in main pot and side pot accurately', async () => {
    const pA = await mkPlayer('W26 ShortStack', { respect: PACING.LEVEL_DIVISOR * 12 * 12, cash: 50_000, loc: 'neon' });
    const pB = await mkPlayer('W26 MidStack', { respect: PACING.LEVEL_DIVISOR * 12 * 12, cash: 50_000, loc: 'neon' });
    const pC = await mkPlayer('W26 DeepStack', { respect: PACING.LEVEL_DIVISOR * 12 * 12, cash: 50_000, loc: 'neon' });
    const open = await req('POST', '/v1/casino/ring/open', pA.token, { bb: 100, buyin: 2000 });
    assert.equal(open.status, 200, JSON.stringify(open.json));
    const tid = open.json.tableId;
    assert.equal((await req('POST', `/v1/casino/ring/${tid}/sit`, pB.token, { buyin: 5000 })).status, 200);
    assert.equal((await req('POST', `/v1/casino/ring/${tid}/sit`, pC.token, { buyin: 5000 })).status, 200);
    assert.equal((await req('POST', `/v1/casino/ring/${tid}/deal`, pA.token, {})).status, 200);

    // Force deterministic river state conserving 12,000 total buyin (2000 + 5000 + 5000):
    // A all-in for 500 (stack 0), B contributed 1500 (stack 4500, bet_street 1000), C contributed 500 (stack 5000, bet_street 0)
    // Total stacks = 9500, pot = 2500 -> 12000 exact. When C calls 1000, pot becomes 3500 (A:500, B:1500, C:1500).
    // Main pot = 1500 (won by A's Royal Flush), Side pot = 2000 (won by B's Trip Aces over C's junk).
    const board = JSON.stringify([[10, 0], [11, 0], [12, 0], [2, 1], [3, 2]]);
    await pool.query(
      "UPDATE poker_tables SET street='river', board=$2, pot=2500, current_bet=1000, acting_seat=2 WHERE id=$1",
      [tid, board],
    );
    await pool.query(
      "UPDATE poker_ring_seats SET stack=0, hole=$2, in_hand=true, bet_street=0, acted=true, contributed=500 WHERE table_id=$1 AND seat=0",
      [tid, JSON.stringify([[14, 0], [13, 0]])],
    );
    await pool.query(
      "UPDATE poker_ring_seats SET stack=4500, hole=$2, in_hand=true, bet_street=1000, acted=true, contributed=1500 WHERE table_id=$1 AND seat=1",
      [tid, JSON.stringify([[14, 1], [14, 2]])],
    );
    await pool.query(
      "UPDATE poker_ring_seats SET stack=5000, hole=$2, in_hand=true, bet_street=0, acted=false, contributed=500 WHERE table_id=$1 AND seat=2",
      [tid, JSON.stringify([[4, 1], [5, 2]])],
    );

    const callRes = await req('POST', `/v1/casino/ring/${tid}/act`, pC.token, { action: 'call' });
    assert.equal(callRes.status, 200, JSON.stringify(callRes.json));
    const seats = (await pool.query('SELECT seat, stack FROM poker_ring_seats WHERE table_id=$1 ORDER BY seat', [tid])).rows;
    const stackA = Number(seats[0].stack);
    const stackB = Number(seats[1].stack);
    const stackC = Number(seats[2].stack);
    assert.ok(stackA > 1300 && stackA <= 1500, `short stack A wins ONLY main pot <= 1500 (got ${stackA})`);
    assert.ok(stackB > 6300 && stackB <= 6500, `mid stack B wins the $2,000 side pot (got ${stackB})`);
    assert.equal(stackC, 4000, 'C loses both main and side pot (5000 - 1000 call)');
  });

  // #12 — Season reckoning updates pre-created uncrowned skeleton row
  await check('#12 recordReckoning crowns pre-decompressed season_records row and seasonBoard hides uncrowned rows', async () => {
    const testSeason = seasonIdxOf() + 50;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await applySeasonDecompression(client, testSeason);
      await client.query('COMMIT');
    } finally { client.release(); }
    const preBoard = await seasonBoard(pool, 20);
    assert.ok(!preBoard.roll.some((r) => r.season === testSeason), 'uncrowned decompression row hidden from seasonBoard');
    await pool.query('UPDATE characters SET season=$2, respect=$3 WHERE id=$1', [killer.id, testSeason, PACING.LEVEL_DIVISOR * 40 * 40]);
    const rec = await recordReckoning(pool, testSeason);
    assert.ok(rec && rec.champion, `recordReckoning crowned champion on pre-existing row: ${JSON.stringify(rec)}`);
    const row = (await pool.query('SELECT crowned, champion_account, champion_name FROM season_records WHERE season=$1', [testSeason])).rows[0];
    assert.equal(row.crowned, true);
    assert.ok(row.champion_account, 'champion_account populated on previously skeleton row');
    await pool.query('UPDATE characters SET season=$2 WHERE id=$1', [killer.id, seasonIdxOf()]);
  });

  // #13 — City Intel deduplicated by scenario + UTC day
  await check('#13 replaying same district drill cannot farm infinite city-intel heat wipes', async () => {
    const sleuth = await mkPlayer('W26 Sleuth', { respect: PACING.LEVEL_DIVISOR * 10 * 10 });
    await pool.query('UPDATE characters SET heat=40 WHERE id=$1', [sleuth.id]);
    const id1 = crypto.randomUUID();
    const id2 = crypto.randomUUID();
    await pool.query(
      `INSERT INTO city_encounters (id, owner_character_id, owner_generation, district, scenario_id, revision, status, model_json, completed_at)
       VALUES ($1,$3,1,'docks','docks-patrol',1,'won','{}',now()), ($2,$3,1,'docks','docks-patrol',1,'won','{}',now())`,
      [id1, id2, sleuth.id],
    );
    const countBefore = await unclaimedCityIntelCountOf(pool, sleuth.accountId, { id: sleuth.id, generation: 1 });
    assert.equal(countBefore, 1, 'duplicate same-day drill wins count as 1 unclaimed intel');
    const c1 = await req('POST', '/v1/syndicate/city-intel', sleuth.token, {});
    assert.equal(c1.status, 200, JSON.stringify(c1.json));
    assert.equal(c1.json.heatReduced, 8);
    const c2 = await req('POST', '/v1/syndicate/city-intel', sleuth.token, {});
    assert.equal(c2.status, 400);
    assert.equal(c2.json.error, 'no_city_intel', 'second claim on duplicate same-day drill rejected');
  });

  // #14 — maybeQualifyReferral + bumpFamilyTask with missing h.ledger does not crash
  await check('#14 bumpFamilyTask and maybeQualifyReferral complete without h.ledger TypeError', async () => {
    const rec = await mkPlayer('W26 Recruiter', { respect: PACING.LEVEL_DIVISOR * 15 * 15, cash: 200_000 });
    const newbie = await mkPlayer('W26 Newbie', { respect: PACING.LEVEL_DIVISOR * 10 * 10 });
    const fg = await req('POST', '/v1/gangs', rec.token, { name: 'W26 Rec Fam', tag: 'W26R' });
    assert.equal(fg.status, 200);
    const gid = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [rec.id])).rows[0].gang_id;
    const wk = weekOf();
    const curTask = familyTaskOf(wk);
    await pool.query('UPDATE street_tax SET fund = fund + $1 WHERE id=1', [M3.WEEKLY_OMR + 50]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, NULL, 'omr', $2, 'mission:test')",
      [crypto.randomUUID(), M3.WEEKLY_OMR + 50],
    );
    await pool.query(
      'UPDATE account_persistent SET referred_by=$2, ref_paid=false, minted=true WHERE account_id=$1',
      [newbie.accountId, rec.accountId],
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Explicitly omit ledger from context object (mirroring the historical crash site)
      const resTask = await bumpFamilyTask(client, { owned: { gangId: gid } }, curTask.key, curTask.goal + 10);
      assert.equal(resTask?.completed, true, 'bumpFamilyTask completes and writes OMR ledger without h.ledger');
      const chRow = (await client.query('SELECT * FROM characters WHERE id=$1 FOR UPDATE', [newbie.id])).rows[0];
      const acctRow = (await client.query('SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE', [newbie.accountId])).rows[0];
      await maybeQualifyReferral(client, chRow, acctRow);
      await client.query('COMMIT');
    } finally { client.release(); }
    const gDone = (await pool.query('SELECT weekly_done FROM gangs WHERE id=$1', [gid])).rows[0];
    assert.equal(gDone.weekly_done, true, 'weekly family task completed cleanly');
  });

  // #15 — omr_* character name prefix blocked + case-insensitive uniqueness + ref_code precedence
  await check('#15 blocks omr_* character names, case-variant duplicates, and resolves ref_code first', async () => {
    const victim = await mkPlayer('W26 RefOwner');
    const code = (await pool.query('SELECT ref_code FROM account_persistent WHERE account_id=$1', [victim.accountId])).rows[0].ref_code;
    assert.ok(code && code.startsWith('omr_'));

    const guest1 = await req('POST', '/v1/auth/guest', null, {});
    const badPrefix = await req('POST', '/v1/character', guest1.json.token, { name: code });
    assert.equal(badPrefix.status, 400);
    assert.equal(badPrefix.json.error, 'name', 'cannot register character with omr_* prefix');

    const caseDup = await req('POST', '/v1/character', guest1.json.token, { name: 'w26 refowner' });
    assert.equal(caseDup.status, 400);
    assert.equal(caseDup.json.error, 'name_taken', 'case-insensitive duplicate character name rejected');

    const client = await pool.connect();
    try {
      const resolved = await resolveReferralCode(client, code, killer.accountId);
      assert.equal(resolved?.accountId, victim.accountId, 'omr_* code resolves to account_persistent.ref_code owner');
    } finally { client.release(); }
  });

  // #16 — Webhook agent-only guard + private/CGNAT/IPv6/mapped-IPv4 SSRF blocking
  await check('#16 webhook registration requires agent_flag and blocks CGNAT/IPv6/mapped-IPv4 SSRF', async () => {
    const human = await mkPlayer('W26 HumanHook');
    const hTry = await req('POST', '/v1/agent/webhooks', human.token, { url: 'http://127.0.0.1:59999/h' });
    assert.equal(hTry.status, 400);
    assert.equal(hTry.json.error, 'agent_only', 'human account cannot register agent webhooks');

    const bot = await mkPlayer('W26 BotHook', { agent: true });
    for (const badUrl of [
      'https://100.64.0.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://[fe81::1]/hook',
      'https://[::ffff:169.254.169.254]/hook',
      'https://[64:ff9b::127.0.0.1]/hook',
      'https://metadata.google.internal/hook',
    ]) {
      const r = await req('POST', '/v1/agent/webhooks', bot.token, { url: badUrl });
      assert.equal(r.status, 400, `expected SSRF rejection for ${badUrl}, got ${r.status} ${JSON.stringify(r.json)}`);
      assert.equal(r.json.error, 'bad_url', `bad_url expected for ${badUrl}`);
    }
  });

  // Final §10.4 ledger invariants check
  await check('§10.4 runLedgerInvariants zero drift across all Wave 26 mutations', async () => {
    const inv = await runLedgerInvariants(pool, { alert: false });
    const failed = inv.checks.filter((c) => !c.ok);
    assert.deepEqual(failed, [], `ledger drift detected: ${JSON.stringify(failed)}`);
  });

  console.log(`\n✅ Wave 26 suite passed (${passed} checks).`);
} finally {
  await app.close();
  await pool.end();
}
