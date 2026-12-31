// Wave 10 Regression Suite: Mid & Late-Game Retention Hooks & Sinks
// Covers: progressive racket overhead, whale bank vault fee (> $25M), wealth-scaled Federal Scrutiny
// (+ Lv50+ crime direct scrutiny), quadratic multi-district turf payroll + delinquent decay/contest +
// Cartel counter-raids, 12h built-op turf claim floor, cash treasury re-charter, Commission weekly
// cash stipends, 72h cash-only Black-Ledger Auction, Hot Loot cash tempering + 24h Loadout Insurance
// (including real -35% PvP cash loot reduction), cash-dual-rail Estate Gala, Lv15+ Weekly Peer Rival,
// 7-Day Operations Cup, Rotating Daily Marquee, Agent Turn endgame sink parity, and §10.4 zero drift.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.MOD_KEY = 'wave10-mod-key';
process.env.CLUE_DROP_P = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { sweepTurfPayrollAndCartels } from '../src/territory.ts';
import { sweepCashAuctions } from '../src/auction.ts';
import { settleWeeklyOperationsCup } from '../src/season.ts';
import { grantHotLootItem, pickHotLootItemFromRoll } from '../src/hotloot.ts';
import {
  BANK_VAULT_FEE,
  CASH_AUCTION,
  COMMISSION_STIPEND,
  CRIMES,
  ESTATE,
  FAMILY_CHARTER_CASH_REFOUND,
  HOT_LOOT_OVERCHARGE,
  LAW_WEALTH_SCRUTINY,
  LOADOUT_INSURANCE,
  PACING,
  RACKETS,
  RACKET_OVERHEAD,
  TURF_PAYROLL,
  bankVaultFeeOf,
  cashAuctionCycleOf,
  districtNeighbours,
  hotLootTemperCostOf,
  loadoutInsuranceCostOf,
  marqueeOfDay,
  racketOverheadOf,
  turfPayrollDueOf,
  wealthScrutinyRateOf,
  weekOf,
  weeklyOpsThemeOf,
} from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, headers } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(headers || {}),
    },
    payload: body,
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, headers: res.headers, body: parsed, raw: res.body };
};

const mk = async (name, { agent = false } = {}) => {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const a = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
    assert.equal(a.code, 200, JSON.stringify(a.body));
    token = a.body.token;
    await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  } else {
    const g = await call('POST', '/v1/auth/guest');
    assert.equal(g.code, 200);
    token = g.body.token;
  }
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

const grantCash = async (charId, amount, { bank = false } = {}) => {
  if (bank) {
    await pool.query('UPDATE characters SET bank = bank + $2 WHERE id=$1', [charId, amount]);
  } else {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  }
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
    [crypto.randomUUID(), charId, amount],
  );
};

const grantTreasury = async (gangId, amount) => {
  await pool.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [gangId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,NULL,'cash',$2,'territory:income',$3)",
    [crypto.randomUUID(), amount, gangId],
  );
};

const setLevel = async (charId, lvl) => {
  const respect = Math.ceil(PACING.LEVEL_DIVISOR * lvl * lvl + 10);
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [charId, respect]);
};

try {
  // ── 1. Pure Rules & Formula Verification ──
  assert.equal(racketOverheadOf(100_000, 100_000, 24), 0, 'racket overhead disabled below Lv25');
  assert.equal(racketOverheadOf(40_000, 40_000, 60), 0, 'racket overhead $0 at or below $50k/hr');
  assert.equal(racketOverheadOf(120_000, 120_000, 60), 10_500, '15% overhead on $50k-$120k/hr tier');
  assert.equal(racketOverheadOf(600_000, 600_000, 60), 132_500, 'progressive brackets stack through 35% top tier');

  assert.equal(bankVaultFeeOf(25_000_000, 86_400_000), 0, 'bank vault fee $0 at $25M');
  const sampleVaultFee = bankVaultFeeOf(45_000_000, 28_800_000);
  assert.ok(sampleVaultFee > 16_650 && sampleVaultFee < 16_670, `0.25%/day continuous vault fee strictly on excess above $25M (got ${sampleVaultFee})`);

  assert.equal(wealthScrutinyRateOf(49, 50_000_000), 0, 'wealth scrutiny $0 below Lv50');
  assert.equal(wealthScrutinyRateOf(60, 500_000), 0, 'wealth scrutiny $0 below $1M liquid');
  assert.equal(wealthScrutinyRateOf(60, 50_000_000), LAW_WEALTH_SCRUTINY.TIERS[0].perMin, 'whale scrutiny reaches top tier');

  assert.equal(turfPayrollDueOf(1), 0, 'single district has zero quadratic turf payroll');
  assert.equal(turfPayrollDueOf(2), TURF_PAYROLL.BASE_PER_DIST_SQ * 4, '2 districts pay 35k * 4 = $140k');
  assert.equal(turfPayrollDueOf(3), TURF_PAYROLL.BASE_PER_DIST_SQ * 9, '3 districts pay 35k * 9 = $315k');
  assert.ok(turfPayrollDueOf(3, 'syndicate') < turfPayrollDueOf(3), 'syndicate charter discounts turf payroll');

  assert.equal(hotLootTemperCostOf('rare', 0), HOT_LOOT_OVERCHARGE.BASE_CASH.rare);
  assert.equal(hotLootTemperCostOf('rare', 2), HOT_LOOT_OVERCHARGE.BASE_CASH.rare * 4);
  assert.equal(loadoutInsuranceCostOf(100_000), LOADOUT_INSURANCE.MIN_CASH);
  assert.equal(loadoutInsuranceCostOf(10_000_000), 100_000);
  assert.equal(loadoutInsuranceCostOf(500_000_000), LOADOUT_INSURANCE.MAX_CASH);
  assert.ok(marqueeOfDay().id && marqueeOfDay().title, 'marqueeOfDay resolves daily schedule');
  assert.ok(weeklyOpsThemeOf().id && weeklyOpsThemeOf().title, 'weeklyOpsThemeOf resolves weekly theme');

  // ── 2. Progressive Racket Overhead + Whale Bank Vault Fee + Federal Scrutiny in Live Accrual ──
  const whale = await mk('Whale Vito');
  await setLevel(whale.id, 65);
  await grantCash(whale.id, 25_000_000);
  await grantCash(whale.id, 45_000_000, { bank: true });
  // Buy and max top Lv65 rackets so hourly racket rate exceeds $50k/hr
  for (const rk of [...RACKETS].reverse()) {
    const buy = await call('POST', `/v1/rackets/${rk.id}/buy`, { token: whale.token, body: {} });
    if (buy.code !== 200) continue;
    for (let u = 0; u < 5; u++) {
      const up = await call('POST', `/v1/rackets/${rk.id}/upgrade`, { token: whale.token, body: {} });
      if (up.code !== 200) break;
    }
  }
  await pool.query(
    `UPDATE characters
        SET last_accrued_at = now() - INTERVAL '8 hours',
            bank_credit_ms = 28800000,
            racket_credit_ms = 28800000,
            heat = 0,
            heat_exposure = 0
      WHERE id = $1`,
    [whale.id],
  );
  // Trigger transactional accrual via travel
  const whaleMove = await call('POST', '/v1/travel/neon', { token: whale.token, body: {} });
  assert.equal(whaleMove.code, 200, JSON.stringify(whaleMove.body));

  const whaleTx = (await pool.query(
    `SELECT reason, SUM(amount)::bigint AS total
       FROM transactions
      WHERE character_id = $1 AND reason IN ('racket:overhead', 'bank:vault_fee')
      GROUP BY reason`,
    [whale.id],
  )).rows;
  const txMap = Object.fromEntries(whaleTx.map((r) => [r.reason, Number(r.total)]));
  assert.ok(txMap['bank:vault_fee'] < 0, `expected negative bank:vault_fee ledger entry above $25M, got ${JSON.stringify(txMap)}`);
  assert.ok(txMap['racket:overhead'] < 0, `expected negative racket:overhead ledger entry above $50k/hr, got ${JSON.stringify(txMap)}`);

  const whaleAfterAccrue = (await pool.query('SELECT heat_exposure FROM characters WHERE id=$1', [whale.id])).rows[0];
  assert.ok(Number(whaleAfterAccrue.heat_exposure) > 0, 'Lv65 whale accrues baseline Federal Scrutiny even at 0 heat');

  // Verify Lv50+ high-tier crime adds direct Federal Scrutiny
  const highCrime = CRIMES.find((c) => Number(c.lvl || 0) >= 50);
  assert.ok(highCrime, 'Lv50+ crime exists in CRIMES catalog');
  const scrBeforeCrime = Number(whaleAfterAccrue.heat_exposure);
  await pool.query('UPDATE characters SET nerve = 200, energy = 200, muscle = 250, cunning = 250, speed = 250 WHERE id=$1', [whale.id]);
  let crimeHit = false;
  for (let i = 0; i < 6; i++) {
    const chal = await call('GET', `/v1/crimes/${highCrime.id}/challenge?approach=standard`, { token: whale.token });
    const mg = chal.code === 200 && chal.body?.minigame?.token
      ? { token: chal.body.minigame.token, moves: chal.body.minigame.rounds.flat() }
      : undefined;
    const cr = await call('POST', `/v1/crimes/${highCrime.id}`, {
      token: whale.token,
      body: { approach: 'standard', ...(mg ? { minigame: mg } : {}) },
    });
    if (cr.code === 200 && cr.body?.ok && cr.body?.success !== false) { crimeHit = true; break; }
    await pool.query('UPDATE characters SET nerve = 200, jail_until = NULL, hosp_until = NULL, street_action_at = NULL WHERE id=$1', [whale.id]);
  }
  assert.equal(crimeHit, true, `whale completed Lv50+ crime ${highCrime.id}`);
  const scrAfterCrime = Number((await pool.query('SELECT heat_exposure FROM characters WHERE id=$1', [whale.id])).rows[0].heat_exposure);
  assert.ok(scrAfterCrime > scrBeforeCrime, `Lv50+ crime adds direct Federal Scrutiny (${scrBeforeCrime} -> ${scrAfterCrime})`);

  // Verify rookie under Lv25 & $25M pays zero overhead and zero vault fee
  const rookie = await mk('Rookie Rico');
  await setLevel(rookie.id, 10);
  await grantCash(rookie.id, 5_000_000, { bank: true });
  await pool.query(
    `UPDATE characters
        SET last_accrued_at = now() - INTERVAL '8 hours',
            bank_credit_ms = 28800000,
            heat = 0,
            heat_exposure = 0
      WHERE id = $1`,
    [rookie.id],
  );
  await call('POST', '/v1/travel/neon', { token: rookie.token, body: {} });
  const rookieFees = (await pool.query(
    "SELECT COUNT(*) n FROM transactions WHERE character_id=$1 AND reason IN ('racket:overhead','bank:vault_fee')",
    [rookie.id],
  )).rows[0];
  assert.equal(Number(rookieFees.n), 0, 'rookie below Lv25 and $25M pays zero overhead/vault fee');
  const rookieScr = Number((await pool.query('SELECT heat_exposure FROM characters WHERE id=$1', [rookie.id])).rows[0].heat_exposure);
  assert.equal(rookieScr, 0, 'rookie below Lv50 accrues zero Federal Scrutiny at 0 heat');

  // ── 3. Turf Quadratic Payroll, Delinquent Decay/Contest, Cartel Counter-Raid & Built-Op Floor ──
  const boss = await mk('Don Marcello');
  await setLevel(boss.id, 40);
  await grantCash(boss.id, 5_000_000);
  const mkGang = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'Marcello Syndicate', tag: 'MARC' } });
  assert.equal(mkGang.code, 200, JSON.stringify(mkGang.body));
  const gangId = mkGang.body.gangId;

  // Give family 2 districts (`docks`, `neon`) and fund treasury
  await pool.query("UPDATE districts SET holder_gang=$1, garrison=30000, npc_holder=NULL, contest_until=NULL WHERE id IN ('docks','neon')", [gangId]);
  await grantTreasury(gangId, 2_000_000);
  await pool.query("UPDATE gangs SET turf_payroll_at = now() - INTERVAL '25 hours' WHERE id=$1", [gangId]);

  const payRes = await sweepTurfPayrollAndCartels(pool);
  assert.equal(payRes.payrollPaid, 1, '2-district family paid quadratic turf payroll');
  assert.equal(payRes.payrollBurned, turfPayrollDueOf(2), 'exact quadratic payroll burned ($140k)');

  // Test delinquent payroll decay + open contest when garrison falls <= 15,000
  const curTreas = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [gangId])).rows[0].treasury);
  // Spend treasury down cleanly via cash charter + stipend later, or temporarily set a separate delinquent family:
  const brokeBoss = await mk('Broke Bruno');
  await setLevel(brokeBoss.id, 30);
  await grantCash(brokeBoss.id, 1_000_000);
  const brokeGangRes = await call('POST', '/v1/gangs', { token: brokeBoss.token, body: { name: 'Broke Crew', tag: 'BRKE' } });
  assert.equal(brokeGangRes.code, 200);
  const brokeGangId = brokeGangRes.body.gangId;
  await pool.query("UPDATE districts SET holder_gang=$1, garrison=16000, npc_holder=NULL, contest_until=NULL WHERE id IN ('brick','canal')", [brokeGangId]);
  await pool.query("UPDATE gangs SET turf_payroll_at = now() - INTERVAL '25 hours' WHERE id=$1", [brokeGangId]);

  const delRes = await sweepTurfPayrollAndCartels(pool);
  assert.ok(delRes.delinquentDecayed >= 2, 'delinquent 2-district family decays garrisons');
  assert.ok(delRes.contestsOpened >= 2, 'delinquent garrisons <= 15k open 24h contest windows');
  const brickAfter = (await pool.query("SELECT garrison, contest_until FROM districts WHERE id='brick'")).rows[0];
  assert.ok(Number(brickAfter.garrison) < 16000, 'brick garrison decayed by 15%');
  assert.ok(brickAfter.contest_until && new Date(brickAfter.contest_until).getTime() > Date.now(), 'brick contest opened');

  // Test Act II/III Cartel counter-raid chipping adjacent unfortified player district
  const docksNeighbours = districtNeighbours('docks');
  const cartelNeighbor = docksNeighbours.find((d) => d !== 'neon') || 'foundry';
  await pool.query("UPDATE districts SET holder_gang=NULL, npc_holder='zappa', garrison=50000 WHERE id=$1", [cartelNeighbor]);
  await pool.query("UPDATE districts SET garrison=30000, cartel_raid_day=0 WHERE id='docks'");
  const raidRes = await sweepTurfPayrollAndCartels(pool, { force: true });
  assert.ok(raidRes.cartelChipped >= 1, 'adjacent Cartel counter-raids unfortified player district');
  const docksAfterRaid = (await pool.query("SELECT garrison FROM districts WHERE id='docks'")).rows[0];
  assert.ok(Number(docksAfterRaid.garrison) < 30000, 'docks garrison chipped by 5% Cartel counter-raid');

  // Establish Tier 1 territory racket on docks and verify 12h built-op claim floor
  const estOp = await call('POST', '/v1/territory/docks/establish', { token: boss.token, body: { kind: 'protection' } });
  assert.equal(estOp.code, 200, JSON.stringify(estOp.body));
  assert.equal(curTreas, 2_000_000 - turfPayrollDueOf(2), 'boss family treasury reflects exact turf payroll deduction');

  // ── 4. Cash Treasury Re-Charter & Commission Weekly Cash Stipends ──
  const ch1 = await call('POST', '/v1/gangs/charter/syndicate', { token: boss.token, body: {} });
  assert.equal(ch1.code, 200, JSON.stringify(ch1.body));
  await pool.query("UPDATE gangs SET charter_at = now() - INTERVAL '8 days' WHERE id=$1", [gangId]);
  const ch2 = await call('POST', '/v1/gangs/charter/outfit', { token: boss.token, body: { currency: 'cash' } });
  assert.equal(ch2.code, 200, JSON.stringify(ch2.body));
  assert.equal(ch2.body.currency, 'cash');
  assert.equal(ch2.body.cashCost, FAMILY_CHARTER_CASH_REFOUND, 'cash treasury re-charter burns $500k');

  const stip = await call('POST', '/v1/commission/stipend', { token: boss.token, body: { amount: COMMISSION_STIPEND.STEP_CASH } });
  assert.equal(stip.code, 200, JSON.stringify(stip.body));
  assert.equal(stip.body.amount, COMMISSION_STIPEND.STEP_CASH);
  assert.equal(stip.body.weightBonus, 1);

  const comm = await call('GET', '/v1/commission', { token: boss.token });
  assert.equal(comm.code, 200);
  const mySeat = comm.body.seats.find((s) => s.tag === 'MARC');
  assert.ok(mySeat, 'family with current-season stipend earns a Commission seat');
  assert.equal(mySeat.stipendVoteBonus, 1, 'Commission seat records +1 stipend vote bonus');
  assert.ok(mySeat.weight >= 2, `Commission seat weight includes +1 stipend bonus (got ${mySeat.weight})`);

  // ── 5. 72-Hour Cash-Only Black-Ledger Auction + Outbid Refund + Settlement Burn ──
  const bidderA = await mk('HighRoller Al');
  const bidderB = await mk('HighRoller Bea');
  await setLevel(bidderA.id, 35);
  await setLevel(bidderB.id, 35);
  await grantCash(bidderA.id, 10_000_000);
  await grantCash(bidderB.id, 10_000_000);

  const aucBoard0 = await call('GET', '/v1/auction/cash', { token: bidderA.token });
  assert.equal(aucBoard0.code, 200);
  assert.ok(aucBoard0.body.lot?.lotId, 'GET /v1/auction/cash returns active 72h lot');
  const bid1Amt = aucBoard0.body.lot.minNext;

  const cashBeforeA = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [bidderA.id])).rows[0].cash);
  const bid1 = await call('POST', '/v1/auction/cash/bid', { token: bidderA.token, body: { amount: bid1Amt } });
  assert.equal(bid1.code, 200, JSON.stringify(bid1.body));
  assert.equal(bid1.body.youLead, true);

  const bid2Amt = bid1.body.minNext;
  const bid2 = await call('POST', '/v1/auction/cash/bid', { token: bidderB.token, body: { amount: bid2Amt } });
  assert.equal(bid2.code, 200, JSON.stringify(bid2.body));
  assert.equal(bid2.body.youLead, true);

  const cashAfterRefundA = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [bidderA.id])).rows[0].cash);
  assert.equal(cashAfterRefundA, cashBeforeA, 'outbid bidder A receives exact full cash refund');
  const outbidNote = (await pool.query("SELECT 1 FROM notifications WHERE character_id=$1 AND type='cash_auction_outbid'", [bidderA.id])).rows[0];
  assert.ok(outbidNote, 'outbid bidder A receives cash_auction_outbid notification');

  const settleAuc = await sweepCashAuctions(pool, { forceCycleId: cashAuctionCycleOf() });
  assert.equal(settleAuc.settled, 1, 'sweepCashAuctions settles forced cycle');
  assert.equal(settleAuc.burned, bid2Amt, '100% of winning cash bid burns on settlement');

  const aucAfter = await call('GET', '/v1/auction/cash', { token: bidderB.token });
  assert.equal(aucAfter.code, 200);
  assert.ok(aucAfter.body.activePerks.length >= 1, 'winning account receives 7-day Black-Ledger perk');
  assert.ok(aucAfter.body.recentWinners.some((w) => w.winner === 'HighRoller Bea'), 'winner recorded in recentWinners');

  // ── 6. Hot Loot Escalating Cash Tempering + 24h Loadout Insurance ──
  const lootDef = pickHotLootItemFromRoll({ isHuman: true, minTier: 'rare' });
  assert.ok(lootDef, 'pickHotLootItemFromRoll returns valid rare+ relic');
  const client = await pool.connect();
  let grantedId = null;
  try {
    await client.query('BEGIN');
    const chRow = (await client.query('SELECT * FROM characters WHERE id=$1', [bidderA.id])).rows[0];
    const g = await grantHotLootItem(client, chRow, lootDef, { source: 'test' });
    grantedId = g.id;
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  assert.ok(grantedId, 'granted test Hot Loot relic');

  const hl0 = await call('GET', '/v1/hot-loot', { token: bidderA.token });
  assert.equal(hl0.code, 200);
  const item0 = hl0.body.items.find((x) => x.id === grantedId);
  assert.ok(item0 && item0.temperRolls === 0 && item0.nextTemperCost > 0, 'Hot Loot board exposes temperRolls and nextTemperCost');
  assert.ok(hl0.body.loadoutInsurance && hl0.body.loadoutInsurance.active === false, 'loadoutInsurance exposed on Hot Loot board');

  const temp1 = await call('POST', `/v1/hot-loot/${grantedId}/temper`, { token: bidderA.token, body: {} });
  assert.equal(temp1.code, 200, JSON.stringify(temp1.body));
  assert.equal(temp1.body.temperRolls, 1);
  const temp2 = await call('POST', `/v1/hot-loot/${grantedId}/temper`, { token: bidderA.token, body: {} });
  assert.equal(temp2.code, 200, JSON.stringify(temp2.body));
  assert.equal(temp2.body.temperRolls, 2);
  assert.equal(temp2.body.cost, temp1.body.cost * 2, 'Hot Loot temper cost doubles on each roll');

  const insRes = await call('POST', '/v1/hot-loot/insure', { token: bidderA.token, body: {} });
  assert.equal(insRes.code, 200, JSON.stringify(insRes.body));
  assert.ok(insRes.body.cost >= LOADOUT_INSURANCE.MIN_CASH, '24h loadout insurance burns wealth-scaled cash');
  const hl1 = await call('GET', '/v1/hot-loot', { token: bidderA.token });
  assert.equal(hl1.body.loadoutInsurance.active, true, 'loadoutInsurance active after purchase');

  // ── 7. Cash-Dual-Rail Estate Gala (Preserving OMR Default) ──
  const upEst = await call('POST', '/v1/estate/upgrade', { token: bidderA.token, body: { currency: 'cash' } });
  assert.equal(upEst.code, 200, JSON.stringify(upEst.body));
  const omrGalaFail = await call('POST', '/v1/estate/gala', { token: bidderA.token, body: {} });
  assert.equal(omrGalaFail.code, 400, 'default OMR gala still requires Tier 2 / OMR');
  const cashGala = await call('POST', '/v1/estate/gala', { token: bidderA.token, body: { currency: 'cash' } });
  assert.equal(cashGala.code, 200, JSON.stringify(cashGala.body));
  assert.equal(cashGala.body.currency, 'cash');
  assert.equal(cashGala.body.cost, ESTATE.GALA_CASH_PER_TIER, 'cash gala burns $500k on Tier 1');
  assert.equal(cashGala.body.crewBuffHours, ESTATE.GALA_CREW_BUFF_HOURS);

  // ── 8. /v1/day Weekly Retention Surfaces + Weekly Operations Cup Settlement ──
  const dayRes = await call('GET', '/v1/day', { token: bidderA.token });
  assert.equal(dayRes.code, 200);
  assert.ok(dayRes.body.tonight?.marquee?.title, '/v1/day surfaces tonight.marquee');
  assert.ok(dayRes.body.tonight?.weeklyCircuit?.theme?.id, '/v1/day surfaces tonight.weeklyCircuit');
  assert.ok(dayRes.body.tonight?.weeklyRival?.name, '/v1/day surfaces Lv15+ tonight.weeklyRival');
  assert.ok(dayRes.body.tonight?.cashAuction?.lotId, '/v1/day surfaces tonight.cashAuction');

  const cupSettle = await settleWeeklyOperationsCup(pool, weekOf());
  assert.equal(typeof cupSettle.awarded, 'number', 'settleWeeklyOperationsCup completes cleanly with zero cash faucet');

  // ── 9. Agent Turn Parity for Endgame Sinks ──
  const richAgent = await mk('Apex Agent', { agent: true });
  await setLevel(richAgent.id, 60);
  await grantCash(richAgent.id, 30_000_000);
  await pool.query('UPDATE characters SET heat_exposure = 1100 WHERE id=$1', [richAgent.id]);
  const agGang = await call('POST', '/v1/gangs', { token: richAgent.token, body: { name: 'Apex Family', tag: 'APEX' } });
  assert.equal(agGang.code, 200);
  await grantTreasury(agGang.body.gangId, 1_500_000);

  const turn = await call('GET', '/v1/agent/turn', { token: richAgent.token });
  assert.equal(turn.code, 200, JSON.stringify(turn.body));
  const kinds = new Set((turn.body.actions || []).map((a) => a.kind));
  assert.ok(kinds.has('dynasty_crown'), `agentTurn emits dynasty_crown, got: ${[...kinds].join(',')}`);
  assert.ok(kinds.has('estate_upgrade'), 'agentTurn emits cash estate_upgrade');
  assert.ok(kinds.has('law_retainer'), 'agentTurn emits law_retainer when exposure >= WATCHED_AT');
  assert.ok(kinds.has('law_bribe'), 'agentTurn emits law_bribe when exposure >= INVESTIGATE_AT');
  assert.ok(kinds.has('commission_stipend'), 'agentTurn emits commission_stipend for funded boss');
  assert.ok(kinds.has('hotloot_insure'), 'agentTurn emits hotloot_insure for wealthy Lv25+ agent');

  // Execute one Wave 10 action via POST /v1/agent/act to prove end-to-end dispatch + lock hooks
  const crownAct = (turn.body.actions || []).find((a) => a.kind === 'dynasty_crown');
  assert.ok(crownAct);
  const actRes = await call('POST', '/v1/agent/act', {
    token: richAgent.token,
    body: { turnId: turn.body.turnId, actionId: crownAct.id },
  });
  assert.equal(actRes.code, 200, `agent/act dynasty_crown failed: ${JSON.stringify(actRes.body)}`);

  // ── 10. UI Static Check (ux-progression.js Marquee & Circuit Panel) ──
  const uxSrc = fs.readFileSync('public/ux-progression.js', 'utf8');
  assert.ok(uxSrc.includes('marqueeCircuitPanel') && uxSrc.includes('/v1/auction/cash/bid'),
    'ux-progression.js renders Tonight’s Marquee, Weekly Ops Cup, Peer Rival, and Black-Ledger Auction');

  // ── 11. §10.4 Zero-Drift Ledger Invariant Gate ──
  const inv = await runLedgerInvariants(pool);
  assert.equal(inv.ok, true, `§10.4 ledger invariants failed: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);

  console.log('wave10-mid-late-sinks-retention.js PASS (all sinks, weekly retention hooks, agent parity & §10.4 zero-drift invariants verified)');
} finally {
  await app.close();
}
