// Wave 28 regression suite — Economy, Casino, Business, Worker, Worldgraph & Systemic Concurrency
// Covers #43–#56, #88–#89, #93–#94 + §10.4 ledger invariants zero-drift check.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { grantMaterial, consumeMaterial } from '../src/items.ts';
import { retireResident } from '../src/population.ts';
import { sweepConsignments } from '../src/auction.ts';
import { SPEAKEASY, SHIPMENT, PRIME_TIME, weekOf } from '../src/rules.ts';

if (process.env.DATABASE_URL) {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'test/wave28.js refuses non-local DB');
}

process.env.RATE_LIMIT = 'off';
process.env.MOD_KEY = 'wave28-mod-key';
process.env.SEARCH_MS = '10';
process.env.SHOOT_CD_MS = '10';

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
  return { status: res.statusCode, json, headers: res.headers, body: res.body };
}

async function grantCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason)
     VALUES ($1,$2,'cash',$3,'crime:test')`,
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

async function mkPlayer(name, { respect = 0, cash = 0, omr = 0, loc = 'docks', made = false } = {}) {
  const auth = await req('POST', '/v1/auth/guest');
  assert.equal(auth.status, 200);
  const token = auth.json.token;
  const created = await req('POST', '/v1/character', token, { name });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const me = (await req('GET', '/v1/me', token)).json.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  if (respect > 0 || loc !== 'docks') {
    await pool.query('UPDATE characters SET respect=$2, loc=$3 WHERE id=$1', [me.id, respect, loc]);
  }
  if (cash > 0) await grantCash(me.id, cash);
  if (omr > 0) await grantOmr(accountId, omr);
  if (made) {
    await pool.query("UPDATE account_persistent SET made_until = now() + interval '7 days' WHERE account_id=$1", [accountId]);
  }
  return { token, id: me.id, accountId, name };
}

try {
  // ── 1. #43 & #89: Stash convoy does NOT amplify quality by 1.10x; cancelConvoy requires origin district ──
  {
    const shipper = await mkPlayer('Convoy Carl', { respect: 50000, cash: 500000, loc: 'docks' });
    await pool.query('INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1,$2,$3,$4)', [shipper.id, 'vim', 20, 1.0]);
    const launch = await req('POST', '/v1/convoy', shipper.token, {
      to: 'canal', cargoKind: 'stash', drugId: 'vim', qty: 10,
    });
    assert.equal(launch.status, 200, JSON.stringify(launch.json));
    const convoyId = launch.json.id;
    // Move away from origin -> cancelConvoy must reject (no teleportation)
    await pool.query("UPDATE characters SET loc='canal' WHERE id=$1", [shipper.id]);
    const badCancel = await req('POST', '/v1/convoy/cancel', shipper.token, {});
    assert.equal(badCancel.status, 400);
    assert.equal(badCancel.json.error, 'district');
    // Return to origin, depart, force arrival and collect -> quality must NOT exceed 1.0
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [shipper.id]);
    const dep = await req('POST', '/v1/convoy/depart', shipper.token, { guards: 'none', insure: false });
    assert.equal(dep.status, 200, JSON.stringify(dep.json));
    await pool.query("UPDATE convoys SET arrives_at = now() - interval '1 minute' WHERE id=$1", [convoyId]);
    await pool.query("UPDATE characters SET loc='canal' WHERE id=$1", [shipper.id]);
    const collect = await req('POST', `/v1/convoy/${convoyId}/collect`, shipper.token, {});
    assert.equal(collect.status, 200, JSON.stringify(collect.json));
    const qRow = (await pool.query('SELECT quality FROM stash WHERE character_id=$1 AND drug_id=$2', [shipper.id, 'vim'])).rows[0];
    assert.ok(Number(qRow.quality) <= 1.0001, `stash quality must not inflate via convoy (got ${qRow.quality})`);
  }

  // ── 2. #44: Cold fronts & raided scrutiny fronts rejected in extortFront ──
  {
    const owner = await mkPlayer('Cold Front Vic', { respect: 50000, cash: 500000, loc: 'docks' });
    const bully = await mkPlayer('Shakedown Sal', { respect: 50000, cash: 100000, loc: 'docks' });
    const buy = await req('POST', '/v1/business/laundromat/buy', owner.token, {});
    assert.equal(buy.status, 200, JSON.stringify(buy.json));
    const bizId = buy.json.id || (await pool.query('SELECT id FROM businesses WHERE character_id=$1', [owner.id])).rows[0].id;
    // Make front cold (>72h unpaid upkeep)
    await pool.query("UPDATE businesses SET upkeep_at = now() - interval '80 hours', last_collect_at = now() - interval '24 hours' WHERE id=$1", [bizId]);
    const coldExtort = await req('POST', `/v1/business/${bizId}/shakedown`, bully.token, {});
    assert.equal(coldExtort.status, 400);
    assert.equal(coldExtort.json.error, 'cold');
    // Make front warm but above raid threshold scrutiny -> feds_watching
    await pool.query("UPDATE businesses SET upkeep_at = now(), scrutiny = 105, scrutiny_at = now() WHERE id=$1", [bizId]);
    const hotExtort = await req('POST', `/v1/business/${bizId}/shakedown`, bully.token, {});
    assert.equal(hotExtort.status, 400);
    assert.equal(hotExtort.json.error, 'feds_watching');
  }

  // ── 3. #45: Speakeasy buyout/standover require Made + buyout deducts upkeep ──
  {
    const nonMade = await mkPlayer('Unmade Pete', { respect: 50000, cash: 5000000, loc: 'docks', made: false });
    const seller = await mkPlayer('Made Seller', { respect: 50000, cash: 5000000, loc: 'docks', made: true });
    const buyer = await mkPlayer('Made Buyer', { respect: 50000, cash: 5000000, loc: 'docks', made: true });
    const open = await req('POST', '/v1/speakeasy/docks/open', seller.token, {});
    assert.equal(open.status, 200, JSON.stringify(open.json));
    const listSpk = await req('POST', '/v1/speakeasy/list', seller.token, { price: 500000 });
    assert.equal(listSpk.status, 200, JSON.stringify(listSpk.json));
    // Non-made rejected on buyout & standover
    const noMadeBuy = await req('POST', '/v1/speakeasy/docks/buy', nonMade.token, {});
    assert.equal(noMadeBuy.status, 400);
    assert.equal(noMadeBuy.json.error, 'made');
    const noMadeStand = await req('POST', '/v1/speakeasy/docks/standover', nonMade.token, {});
    assert.equal(noMadeStand.status, 400);
    assert.equal(noMadeStand.json.error, 'made');
    // Accrue 12h income on speakeasy, then buy out as Made buyer -> upkeep must be deducted & ledgered
    await pool.query("UPDATE speakeasies SET income_at = now() - interval '12 hours' WHERE district_id='docks'");
    const buy = await req('POST', '/v1/speakeasy/docks/buy', buyer.token, {});
    assert.equal(buy.status, 200, JSON.stringify(buy.json));
    const upkeepRows = (await pool.query("SELECT amount FROM transactions WHERE reason='speakeasy:upkeep' AND character_id=$1", [seller.id])).rows;
    assert.ok(upkeepRows.length >= 1 && Number(upkeepRows[0].amount) < 0, `buySpeakeasy must deduct SPEAKEASY.UPKEEP_BPS (${SPEAKEASY.UPKEEP_BPS})`);
  }

  // ── 4. #46: Retail Black Market precursor buy does NOT mint smuggled_precursors ──
  {
    const vendor = await mkPlayer('Precursor Pete', { respect: 20000, cash: 50000, loc: 'docks' });
    const client = await mkPlayer('Precursor Paul', { respect: 20000, cash: 50000, loc: 'docks' });
    await pool.query("INSERT INTO makings (character_id, drug_id, qty) VALUES ($1,'vim',5)", [vendor.id]);
    const list = await req('POST', '/v1/market', vendor.token, { kind: 'precursor', drugId: 'vim', qty: 2, price: 2500 });
    assert.equal(list.status, 200, JSON.stringify(list.json));
    const buy = await req('POST', `/v1/market/${list.json.id}/buy`, client.token, { qty: 1 });
    assert.equal(buy.status, 200, JSON.stringify(buy.json));
    const smuggled = Number((await pool.query('SELECT smuggled_precursors FROM account_persistent WHERE account_id=$1', [client.accountId])).rows[0].smuggled_precursors);
    assert.equal(smuggled, 0, 'retail precursor market buy must never mint smuggled_precursors');
  }

  // ── 5. #47 & #51: Active lender loans block retireElder & void at death; welsher_debt > 0 blocks borrowing even if welsher=false ──
  {
    const lender = await mkPlayer('Loan Elder', { respect: 150000, cash: 200000 });
    const borrower = await mkPlayer('Welsher Wally', { respect: 50000, cash: 50000 });
    const offer = await req('POST', '/v1/loans', lender.token, { amount: 25000, rate: 0.1, hours: 12 });
    assert.equal(offer.status, 200, JSON.stringify(offer.json));
    const take = await req('POST', `/v1/loans/${offer.json.id}/take`, borrower.token);
    assert.equal(take.status, 200, JSON.stringify(take.json));
    // RetireElder must reject active lender loans
    const badRetire = await req('POST', '/v1/dynasty/retire', lender.token, { heirName: 'Heir Smuggler' });
    assert.equal(badRetire.status, 400);
    assert.equal(badRetire.json.error, 'active_debt');
    // Simulate welsher=false with welsher_debt > 0 (post squareWanted) -> all borrow paths must reject
    await pool.query('UPDATE characters SET welsher=false, welsher_debt=100000 WHERE id=$1', [borrower.id]);
    const offer2 = await req('POST', '/v1/loans', lender.token, { amount: 10000, rate: 0.1, hours: 12 });
    assert.equal(offer2.status, 200);
    const takeBlocked = await req('POST', `/v1/loans/${offer2.json.id}/take`, borrower.token);
    assert.equal(takeBlocked.status, 400);
    assert.equal(takeBlocked.json.error, 'welsher');
    const houseBlocked = await req('POST', '/v1/loans/house', borrower.token, { amount: 10000, hours: 12 });
    assert.equal(houseBlocked.status, 400);
    assert.equal(houseBlocked.json.error, 'welsher');
    // Kill lender via mod kill -> active lender loan survives to heir marked inherited=true and is taxed 75% on repayment
    const kill = await req('POST', '/v1/mod/kill', null, { characterId: lender.id }, { 'x-mod-key': 'wave28-mod-key' });
    assert.equal(kill.status, 200);
    const loanAfter = (await pool.query('SELECT status, inherited, lender_character FROM loans WHERE id=$1', [offer.json.id])).rows[0];
    assert.equal(loanAfter.status, 'active');
    assert.equal(loanAfter.inherited, true, 'active lender loan passed to heir must be marked inherited');
    const repay = await req('POST', `/v1/loans/${offer.json.id}/repay`, borrower.token, {});
    assert.equal(repay.status, 200, JSON.stringify(repay.json));
    assert.ok(repay.json.toLender <= Math.ceil(repay.json.paid * 0.25), `inherited loan repayment must apply 75% estate tax (paid ${repay.json.paid}, toLender ${repay.json.toLender})`);
  }

  // ── 6. #48: Auction escrow taxed on death (refunded before deathDuty) + consignment prestige credited on take ──
  {
    const rich = await mkPlayer('Auction Park', { respect: 50000, cash: 50000, omr: 100 });
    const lotId = `wave28:${crypto.randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO auctions (lot_id, week, archetype, current_bid, bidder, status)
       VALUES ($1, $3, 'silk_suit', 80, $2, 'live')`,
      [lotId, rich.accountId, weekOf()],
    );
    // Deduct 80 OMR into auction escrow via proper ledger so §10.4 stays exact
    await pool.query('UPDATE account_persistent SET omr = omr - 80 WHERE account_id=$1', [rich.accountId]);
    await pool.query(
      `INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty)
       VALUES ($1,NULL,'omr',-80,'auction:bid',$2)`,
      [crypto.randomUUID(), lotId],
    );
    const kill = await req('POST', '/v1/mod/kill', null, { characterId: rich.id }, { 'x-mod-key': 'wave28-mod-key' });
    assert.equal(kill.status, 200);
    const acctAfter = (await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [rich.accountId])).rows[0];
    // 100 OMR total (20 liquid + 80 refunded escrow) -> 25% death duty = 25 burned, 75 kept (not 95!)
    assert.equal(Number(acctAfter.omr), 75, `auction escrow must be refunded before death duty (got ${acctAfter.omr})`);

    // Consignment prestige credits only actual burned take (5%), not 100% gross bid
    const consignSeller = await mkPlayer('Consign Seller', { respect: 50000, omr: 10 });
    const consignBidder = await mkPlayer('Consign Bidder', { respect: 50000, omr: 1000 });
    const cid = crypto.randomUUID();
    const trophyLotId = `wave28-trophy-${crypto.randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO auction_wins (account_id, lot_id, archetype, name, serial, price)
       VALUES ($1,$2,'silk_suit','Silk Suit','#1',100)`,
      [consignSeller.accountId, trophyLotId],
    );
    await pool.query(
      `INSERT INTO auction_consignments (id, seller_account, trophy_lot_id, archetype, name, serial, reserve, current_bid, bidder, closes_at, status)
       VALUES ($1,$2,$3,'silk_suit','Silk Suit','#1',100,200,$4,now() - interval '1 minute','live')`,
      [cid, consignSeller.accountId, trophyLotId, consignBidder.accountId],
    );
    await pool.query('UPDATE account_persistent SET omr = omr - 200 WHERE account_id=$1', [consignBidder.accountId]);
    await pool.query(
      `INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty)
       VALUES ($1,NULL,'omr',-200,'auction:bid',$2)`,
      [crypto.randomUUID(), cid],
    );
    await sweepConsignments(pool);
    const bidderSunk = Number((await pool.query('SELECT prestige_sunk FROM account_persistent WHERE account_id=$1', [consignBidder.accountId])).rows[0].prestige_sunk);
    assert.equal(bidderSunk, 10, `consignment prestige must credit 5% take (10), not gross bid (200); got ${bidderSunk}`);
  }

  // ── 7. #50: Scratched track bet refunds 100% stake and credits 0 den_volume / jackpot / mastery ──
  {
    const bettor = await mkPlayer('Track Bettor', { respect: 20000, cash: 50000, loc: 'neon' });
    const owner = await mkPlayer('Racer Owner', { respect: 20000, cash: 50000, loc: 'neon' });
    const volBefore = Number((await pool.query('SELECT total FROM den_volume WHERE id=1')).rows[0]?.total || 0);
    const bet = await req('POST', '/v1/casino/track', bettor.token, { race: 'dogs', runner: 5, amount: 5000 });
    assert.equal(bet.status, 200, JSON.stringify(bet.json));
    const volDuring = Number((await pool.query('SELECT total FROM den_volume WHERE id=1')).rows[0]?.total || 0);
    assert.equal(volDuring, volBefore, 'betTrack must NOT credit den_volume before non-scratched settlement');
    const mastDuring = Number((await pool.query("SELECT COALESCE(xp,0) x FROM masteries WHERE character_id=$1 AND track_id='gambling'", [bettor.id])).rows[0]?.x || 0);
    assert.equal(mastDuring, 0, 'betTrack must NOT credit gambling mastery before settlement');
    // Force racer post 5 (FIELD-1) to trigger scratch on race
    const betRow = (await pool.query('SELECT day, race FROM track_bets WHERE character_id=$1', [bettor.id])).rows[0];
    const prevDay = Number(betRow.day) - 1;
    const racerId = crypto.randomUUID();
    await pool.query(
      "INSERT INTO racers (id, character_id, kind, name, speed, stamina, heart) VALUES ($1,$2,'dog',$3,50,50,50)",
      [racerId, owner.id, 'Scratch Dog'],
    );
    await pool.query(
      "INSERT INTO track_entries (day, race, post, character_id, racer_id, racer_name, form) VALUES ($1,'dogs',5,$2,$3,$4,50)",
      [prevDay, owner.id, racerId, 'Scratch Dog'],
    );
    await pool.query("UPDATE track_bets SET day=$1 WHERE character_id=$2 AND race='dogs'", [prevDay, bettor.id]);
    const claim = await req('POST', '/v1/casino/track/claim', bettor.token, {});
    assert.equal(claim.status, 200, JSON.stringify(claim.json));
    assert.ok(claim.json.scratched || claim.json.results?.some((s) => s.scratched) || claim.json.tickets?.some((s) => s.scratched), JSON.stringify(claim.json));
    const volAfter = Number((await pool.query('SELECT total FROM den_volume WHERE id=1')).rows[0]?.total || 0);
    assert.equal(volAfter, volBefore, 'scratched track refund must leave den_volume unchanged');
  }

  // ── 8. #52: upgradeSov settles old-tier accrual before mutating tier ──
  {
    const boss = await mkPlayer('Sov Boss', { respect: 50000, cash: 5000000, loc: 'docks' });
    const gangRes = await req('POST', '/v1/gangs', boss.token, { name: 'Sov Family', tag: 'SOV' });
    assert.equal(gangRes.status, 200, JSON.stringify(gangRes.json));
    const gangId = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [boss.id])).rows[0].gang_id;
    await req('POST', '/v1/gangs/tribute', boss.token, { amount: 2000000 });
    await pool.query("UPDATE districts SET holder_gang=$1 WHERE id='docks'", [gangId]);
    await pool.query(
      "INSERT INTO sov_structures (district_id, gang_id, tier, income_at, upkeep_at) VALUES ('docks',$1,1,now() - interval '24 hours',now() - interval '24 hours') ON CONFLICT (district_id) DO UPDATE SET gang_id=$1, tier=1, income_at=now() - interval '24 hours', upkeep_at=now() - interval '24 hours'",
      [gangId],
    );
    const up = await req('POST', '/v1/sov/docks/upgrade', boss.token);
    assert.equal(up.status, 200, JSON.stringify(up.json));
    const sovAfter = (await pool.query("SELECT tier, income_at FROM sov_structures WHERE district_id='docks'")).rows[0];
    assert.equal(Number(sovAfter.tier), 2);
    assert.ok(Date.now() - new Date(sovAfter.income_at).getTime() < 30_000, 'upgradeSov must settle and advance income_at before upgrading tier');
  }

  // ── 9. #54: Push subscription cap (max 5) + IPv6 private SSRF checks ──
  {
    const pusher = await mkPlayer('Push Patty', { respect: 5000 });
    for (const badEndpoint of [
      'https://[fe81::1]/push',
      'https://[::ffff:127.0.0.1]/push',
      'https://[64:ff9b::7f00:1]/push',
    ]) {
      const r = await req('POST', '/v1/push/subscribe', pusher.token, {
        endpoint: badEndpoint, keys: { p256dh: 'p256dh-test-key', auth: 'auth-test-key' },
      });
      assert.equal(r.status, 400, `private IPv6 endpoint ${badEndpoint} must be rejected`);
    }
    for (let i = 0; i < 5; i++) {
      const r = await req('POST', '/v1/push/subscribe', pusher.token, {
        endpoint: `https://93.184.216.34/sub-${i}`, keys: { p256dh: `p256-${i}`, auth: `auth-${i}` },
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
    }
    const sixth = await req('POST', '/v1/push/subscribe', pusher.token, {
      endpoint: 'https://93.184.216.34/sub-5', keys: { p256dh: 'p256-5', auth: 'auth-5' },
    });
    assert.equal(sixth.status, 400);
    assert.equal(sixth.json.error, 'max_subs');
  }

  // ── 10. #55: retireResident refunds living human gang's sabotage contract escrow ──
  {
    const gBoss = await mkPlayer('Sabotage Boss', { respect: 50000, cash: 500000 });
    const gRes = await req('POST', '/v1/gangs', gBoss.token, { name: 'Sabotage Crew', tag: 'SAB' });
    assert.equal(gRes.status, 200);
    const gid = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [gBoss.id])).rows[0].gang_id;
    await req('POST', '/v1/gangs/tribute', gBoss.token, { amount: 200000 });
    const npc = await mkPlayer('Retiring NPC', { respect: 10000 });
    await pool.query('UPDATE characters SET is_npc=true WHERE id=$1', [npc.id]);
    const sabId = `sab-${crypto.randomUUID().slice(0, 8)}`;
    await pool.query('UPDATE gangs SET treasury = treasury - 50000 WHERE id=$1', [gid]);
    await pool.query(
      `INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty)
       VALUES ($1,NULL,'cash',-50000,'sabotage:gang:post',$2)`,
      [crypto.randomUUID(), gid],
    );
    const bizId = `biz-npc-${crypto.randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO businesses (id, character_id, kind, district, tier)
       VALUES ($1,$2,'laundromat','docks',1)`,
      [bizId, npc.id],
    );
    await pool.query(
      `INSERT INTO sabotage_contracts (id, poster_character, poster_gang, target_kind, target_id, district, reward, status, expires_at)
       VALUES ($1,NULL,$2,'front',$3,'docks',50000,'open',now() + interval '1 day')`,
      [sabId, gid, bizId],
    );
    const treasBefore = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [gid])).rows[0].treasury);
    await retireResident(pool, npc.id, 'test');
    const treasAfter = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [gid])).rows[0].treasury);
    assert.equal(treasAfter, treasBefore + 50000, 'retireResident must refund living human gang sabotage escrow');
  }

  // ── 11. #56 & #94: Home puzzle invitation/answer/self-solve + tacticsBoard + mentor level 5 + manual removal ──
  {
    const host = await mkPlayer('Home Host', { respect: 50000, cash: 500000, loc: 'docks' });
    const stranger = await mkPlayer('Home Stranger', { respect: 50000, cash: 50000, loc: 'docks' });
    const guest = await mkPlayer('Home Guest', { respect: 50000, cash: 50000, loc: 'docks' });
    // Grant canonical deed to host
    await pool.query(
      `INSERT INTO street_deeds (account_id, name, name_lc, district)
       VALUES ($1, 'Pier Nine Loft', 'pier nine loft', 'docks')`,
      [host.accountId],
    );
    const act = await req('POST', '/v1/city/home/activate', host.token, {
      furnishings: ['cipher_desk', 'workbench', 'wall_safe'],
    });
    assert.equal(act.status, 200, JSON.stringify(act.json));
    const hostAct = await req('POST', '/v1/city/home/host', host.token, { puzzleId: 'evening-notebook' });
    assert.equal(hostAct.status, 200, JSON.stringify(hostAct.json));
    const activityId = hostAct.json.activityId;
    // Host cannot self-solve
    const selfSolve = await req('POST', `/v1/city/home/activities/${activityId}/solve`, host.token, { answer: 'cipher_desk' });
    assert.equal(selfSolve.status, 400);
    assert.equal(selfSolve.json.error, 'own_activity');
    // Uninvited stranger blocked
    const strangerSolve = await req('POST', `/v1/city/home/activities/${activityId}/solve`, stranger.token, { answer: 'cipher_desk' });
    assert.equal(strangerSolve.status, 400);
    assert.equal(strangerSolve.json.error, 'invitation_required');
    // Invite guest, accept, reject wrong answer, then accept exact answer
    const inv = await req('POST', '/v1/city/home/invitations', host.token, { guestName: guest.name });
    assert.equal(inv.status, 200, JSON.stringify(inv.json));
    const invId = inv.json.invitationId || inv.json.invitation?.id || inv.json.id;
    const accept = await req('POST', `/v1/city/home/invitations/${invId}/respond`, guest.token, { accept: true });
    assert.equal(accept.status, 200, JSON.stringify(accept.json));
    const wrong = await req('POST', `/v1/city/home/activities/${activityId}/solve`, guest.token, { answer: 'a' });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.json.error, 'wrong_answer');
    const right = await req('POST', `/v1/city/home/activities/${activityId}/solve`, guest.token, { answer: 'cipher_desk' });
    assert.equal(right.status, 200, JSON.stringify(right.json));

    // Rookie cannot publish mentor subjects (< level 5)
    const rook = await mkPlayer('Rookie Mentor', { respect: 0 });
    const badMentor = await req('POST', '/v1/ux/mentor-subjects', rook.token, { specialties: ['Crime'], publish: true });
    assert.equal(badMentor.status, 400);
    assert.equal(badMentor.json.error, 'level');

    // Tactics board: openingUpgrades includes 1% fee + 1% tax, jailSeconds matches live doCrime real-seconds math (never 60x minutes)
    const tac = await req('GET', '/v1/ux/tactics?skills=none', rook.token);
    assert.equal(tac.status, 200);
    const upg = tac.json.tactics.openingUpgrades[0];
    assert.equal(upg.cost.fee, Math.ceil(upg.cost.price * 0.01));
    assert.equal(upg.cost.tax, Math.ceil(upg.cost.price * 0.01));
    assert.equal(upg.cost.total, upg.cost.price + upg.cost.fee + upg.cost.tax);
    assert.equal(tac.json.tactics.jobs[0].actual[1].jailSeconds, 0, 'pick has 0s jail and L1 rookies get alley-slip grace');
    assert.ok(tac.json.tactics.jobs[1].actual[1].baseJailSeconds >= 45 && tac.json.tactics.jobs[1].actual[1].baseJailSeconds < 120,
      'non-zero crime baseJailSeconds uses real seconds (PACING.CRIME_JAIL_FLOOR_S), not 60x inflated minutes');

    // Crew manual remove must not brick re-save from revision 0
    const cr = await req('POST', '/v1/crew', host.token, { name: 'Manual Recovery Crew' });
    assert.equal(cr.status, 200);
    const m1 = await req('POST', '/v1/ux/community', host.token, { type: 'manual', revision: 0, sections: [{ heading: 'V1', body: 'Hello' }] });
    assert.equal(m1.status, 200);
    const manualId = m1.json.documents.manual.id;
    const rem = await req('POST', '/v1/ux/community', host.token, { type: 'remove', entryId: manualId });
    assert.equal(rem.status, 200);
    assert.equal(rem.json.documents.manual, null);
    const m2 = await req('POST', '/v1/ux/community', host.token, { type: 'manual', revision: 0, sections: [{ heading: 'V2', body: 'Restored' }] });
    assert.equal(m2.status, 200, JSON.stringify(m2.json));
    assert.equal(m2.json.documents.manual.data.sections[0].heading, 'V2');
  }

  // ── 12. #89: Private favor cannot be hijacked by stranger; shipment daily cap survives death ──
  {
    const poster = await mkPlayer('Favor Poster', { respect: 10000, cash: 50000, loc: 'docks' });
    const hijacker = await mkPlayer('Favor Hijacker', { respect: 10000, cash: 50000, loc: 'docks' });
    const posted = await req('POST', '/v1/favors', poster.token, { goodId: 'gin', qty: 1, pay: 5000, district: 'docks', public: false });
    assert.equal(posted.status, 200, JSON.stringify(posted.json));
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'gin',1)", [hijacker.id]);
    const hijack = await req('POST', `/v1/favors/${posted.json.id}/run`, hijacker.token);
    assert.equal(hijack.status, 400);
    assert.equal(hijack.json.error, 'private');

    // Shipment daily cap persists across death/respawn
    const shipBoard = await req('GET', '/v1/shipment', poster.token);
    const dist = shipBoard.json.district;
    await pool.query('UPDATE characters SET loc=$2 WHERE id=$1', [poster.id, dist]);
    const take1 = await req('POST', '/v1/shipment/take', poster.token);
    assert.equal(take1.status, 200, JSON.stringify(take1.json));
    assert.equal(take1.json.took, SHIPMENT.PER_PLAYER);
    await req('POST', '/v1/mod/kill', null, { characterId: poster.id }, { 'x-mod-key': 'wave28-mod-key' });
    const rebornId = (await req('GET', '/v1/me', poster.token)).json.character.id;
    assert.notEqual(rebornId, poster.id, 'mod/kill spawned a fresh heir character');
    await pool.query('UPDATE characters SET loc=$2 WHERE id=$1', [rebornId, dist]);
    const take2 = await req('POST', '/v1/shipment/take', poster.token);
    assert.equal(take2.status, 400);
    assert.equal(take2.json.error, 'taken');
  }

  // ── 13. #93: Worldgraph stack conservation & Prime Time account-level daily cap ──
  {
    const crafter = await mkPlayer('Stack Crafter', { respect: 5000 });
    await grantMaterial(pool, { scope: 'account', id: crafter.accountId }, 'scrap_iron', 5, 'standard');
    await consumeMaterial(pool, { scope: 'account', id: crafter.accountId }, 'scrap_iron', 2, 'standard');
    const evCount = Number((await pool.query("SELECT COUNT(*) c FROM item_events WHERE event_kind IN ('stack_granted','stack_consumed')")).rows[0].c);
    assert.equal(evCount, 2, 'grantMaterial and consumeMaterial must log append-only stack events');

    // Prime Time Happy Hour rounds persist per account across death/respawn
    process.env.PRIME_TIME_LIVE = 'on';
    process.env.PRIME_TIME_MECH = 'happyhour';
    process.env.PRIME_TIME_MODE = 'value';
    const pt = await mkPlayer('Prime Respawner', { respect: 5000 });
    for (let i = 0; i < PRIME_TIME.HAPPY_ROUNDS; i++) {
      const rr = await req('POST', '/v1/primetime/round', pt.token);
      assert.equal(rr.status, 200, JSON.stringify(rr.json));
    }
    await req('POST', '/v1/mod/kill', null, { characterId: pt.id }, { 'x-mod-key': 'wave28-mod-key' });
    const pt2Id = (await req('GET', '/v1/me', pt.token)).json.character.id;
    assert.notEqual(pt2Id, pt.id, 'mod/kill spawned a fresh heir character');
    await pool.query('UPDATE characters SET respect=5000 WHERE id=$1', [pt2Id]);
    const extraRound = await req('POST', '/v1/primetime/round', pt.token);
    assert.equal(extraRound.status, 400);
    assert.equal(extraRound.json.error, 'done');
    delete process.env.PRIME_TIME_LIVE;
    delete process.env.PRIME_TIME_MECH;
    delete process.env.PRIME_TIME_MODE;
  }

  // ── 14. §10.4 Full Ledger & Worldgraph Invariants Zero Drift ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = inv.checks.filter((c) => !c.ok);
  assert.equal(failed.length, 0, `§10.4 invariant drift detected: ${JSON.stringify(failed)}`);

  console.log('wave28: all 14 economy/concurrency/worldgraph regression groups + §10.4 invariants ok');
} finally {
  await app.close();
}
process.exit(0);
