// Round 3 Audit Fixer F7 — Comprehensive Regression Suite
// Covers all 12 R3-F7 findings:
//   R3-H8-008, R3-H8-009, R3-H8-011, R3-H8-012,
//   R3-H10-001, R3-H10-002, R3-H10-003, R3-H10-005,
//   R3-H10-006, R3-H10-007, R3-H10-010, R3-H10-012
// Plus F4 handoff: POST /v1/business/upkeep maxCash bound & fail-closed paid<=0 && stillOwed>0 guard
// Plus full §10.4 zero-drift ledger & world-graph conservation verification.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';
process.env.BUSINESS_RAID_P = '0';
process.env.SEARCH_MS = '0';
process.env.STREET_ACTION_CD_MS = '0';
process.env.MOD_KEY = 'r3-f7-mod-secret';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import * as Business from '../src/business.ts';
import * as Convoy from '../src/convoy.ts';
import * as Estate from '../src/social/estate.ts';
import * as G from '../src/game.ts';
import * as Market from '../src/market.ts';
import * as Schemas from '../src/schemas.ts';
import * as Syndicate from '../src/syndicate.ts';
import { grantMaterial, mintItem } from '../src/items.ts';
import { COMMISSION, COMMISSION_ORDINANCES, PACING, carCollateralValue } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;
const modH = { 'x-mod-key': process.env.MOD_KEY };

const call = async (method, url, { token, body, headers = {} } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body !== undefined ? { payload: body } : {}),
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = { raw: res.body }; }
  return { code: res.statusCode, body: parsed };
};

const mk = async (name, { agent = false, cash = 0, omr = 0, lvl = 1, loc = 'docks', ammo = 0, energy = 100, nerve = 100 } = {}) => {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const a = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
    assert.equal(a.code, 200, JSON.stringify(a.body));
    token = a.body.token;
    await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  } else {
    const g = await call('POST', '/v1/auth/guest');
    assert.equal(g.code, 200, JSON.stringify(g.body));
    token = g.body.token;
  }
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  if (lvl > 1) {
    const rep = Math.ceil(PACING.LEVEL_DIVISOR * lvl * lvl + 25);
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [me.id, rep]);
  }
  if (loc !== 'docks' || energy !== 100 || nerve !== 100) {
    await pool.query('UPDATE characters SET loc=$2, energy=$3, nerve=$4 WHERE id=$1', [me.id, loc, energy, nerve]);
  }
  if (cash > 0) {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [me.id, cash]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',$4,'crime:pick')",
      [crypto.randomUUID(), me.id, accountId, cash],
    );
  }
  if (ammo > 0) {
    await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [me.id, ammo]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'ammo',$4,'ammo:buy')",
      [crypto.randomUUID(), me.id, accountId, ammo],
    );
  }
  if (omr > 0) {
    await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, omr]);
    await pool.query(
      "INSERT INTO transactions (id, account_id, currency, amount, reason) VALUES ($1,$2,'omr',$3,'prize:omr')",
      [crypto.randomUUID(), accountId, omr],
    );
  }
  return { token, id: me.id, accountId, name };
};

const giveCar = async (charId, modelId = 'tsarina', dmg = 0) => {
  const id = crypto.randomUUID();
  await pool.query(
    "INSERT INTO cars (id, character_id, model_id, trim_id, dmg, rarity) VALUES ($1,$2,$3,'stock',$4,'rare')",
    [id, charId, modelId, dmg],
  );
  await pool.query(
    "INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0,'success')",
    [crypto.randomUUID(), charId],
  );
  return id;
};

const assertInvariantsClean = async (label) => {
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = inv.checks.filter((c) => !c.ok);
  assert.equal(inv.ok, true, `§10.4 drift ${label}: ${JSON.stringify(failed)}`);
};

try {
  // ── 1. R3-H8-008: torchBusiness requires ch.loc === frontDist (no remote arson when victim travels) ──
  {
    const owner = await mk('TorchOwner', { cash: 500_000, lvl: 25, loc: 'cathedral' });
    const arsonist = await mk('TorchAttacker', { cash: 200_000, lvl: 25, loc: 'docks', ammo: 500 });
    const buyFront = await call('POST', '/v1/business/laundromat/buy', { token: owner.token, body: {} });
    assert.equal(buyFront.code, 200, JSON.stringify(buyFront.body));
    const bizId = buyFront.body.id;
    await pool.query("UPDATE businesses SET district='cathedral' WHERE id=$1", [bizId]);
    // Owner visits 'docks' (same district as attacker), while front remains in 'cathedral'.
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [owner.id]);

    const remoteTorch = await call('POST', `/v1/business/${bizId}/torch`, { token: arsonist.token, body: {} });
    assert.equal(remoteTorch.code, 400, JSON.stringify(remoteTorch.body));
    assert.equal(remoteTorch.body.error, 'district', 'remote arson from docks on cathedral front must fail with district');
    assert.equal(remoteTorch.body.district, 'cathedral');

    // Traveling to the front's actual district ('cathedral') allows torching even while owner is in 'docks'.
    await pool.query("UPDATE characters SET loc='cathedral' WHERE id=$1", [arsonist.id]);
    const localTorch = await call('POST', `/v1/business/${bizId}/torch`, { token: arsonist.token, body: {} });
    assert.equal(localTorch.code, 200, JSON.stringify(localTorch.body));
    assert.equal(localTorch.body.ok, true);
    console.log('✓ 1. R3-H8-008: torchBusiness enforces front district locality');
  }

  // ── 2. R3-H8-009 & R3-H10-012(b2b): B2B Order Book enforces goodMinLevelOf & forwards goodId ──
  {
    const lowBuyer = await mk('B2BLowLvl', { cash: 500_000, lvl: 15, loc: 'docks' });
    const highSeller = await mk('B2BHighSeller', { cash: 500_000, lvl: 45, loc: 'docks' });
    const bFront = await call('POST', '/v1/business/laundromat/buy', { token: lowBuyer.token, body: {} });
    assert.equal(bFront.code, 200, JSON.stringify(bFront.body));

    // L15 buyer cannot post B2B order for L30 bearer bonds (via itemKind OR goodId)
    const badBearer1 = await call('POST', '/v1/business/b2b', {
      token: lowBuyer.token,
      body: { district: 'docks', itemKind: 'bearer', qty: 5, price: 20_000 },
    });
    assert.equal(badBearer1.code, 400);
    assert.equal(badBearer1.body.error, 'level');

    const badBearer2 = await call('POST', '/v1/business/b2b', {
      token: lowBuyer.token,
      body: { district: 'docks', goodId: 'bearer', qty: 5, price: 20_000 },
    });
    assert.equal(badBearer2.code, 400);
    assert.equal(badBearer2.body.error, 'level');

    // R3-H10-012: POST /v1/business/b2b forwards goodId instead of silently defaulting to 'gin'
    const cigarOrder = await call('POST', '/v1/business/b2b', {
      token: lowBuyer.token,
      body: { district: 'docks', goodId: 'cigars', qty: 5, price: 10_000 },
    });
    assert.equal(cigarOrder.code, 200, JSON.stringify(cigarOrder.body));
    assert.equal(cigarOrder.body.itemKind, 'cigars', 'goodId alias must be stored as cigars, not gin');

    // L15 buyer posts stock_any; L45 seller carrying ONLY bearer bonds cannot deliver bearer to L15 buyer
    const anyOrder = await call('POST', '/v1/business/b2b', {
      token: lowBuyer.token,
      body: { district: 'docks', itemKind: 'stock_any', qty: 5, price: 10_000 },
    });
    assert.equal(anyOrder.code, 200, JSON.stringify(anyOrder.body));
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'bearer', 10)", [highSeller.id]);
    const blockedAnyFill = await call('POST', `/v1/business/b2b/${anyOrder.body.id}/fill`, {
      token: highSeller.token,
      body: {},
    });
    assert.equal(blockedAnyFill.code, 400);
    assert.equal(blockedAnyFill.body.error, 'no_cargo', 'stock_any must skip L30 bearer for L15 buyer');

    // Defense-in-depth: even if a pre-existing explicit bearer order existed for L15 buyer, fillB2bOrder rejects with level
    const legacyId = 'b2b_legacy_' + crypto.randomUUID().slice(0, 8);
    await pool.query('UPDATE characters SET cash = cash - 5000 WHERE id=$1', [lowBuyer.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,'cash',-5000,'b2b:post',$3)",
      [crypto.randomUUID(), lowBuyer.id, legacyId],
    );
    await pool.query(
      `INSERT INTO business_b2b_orders (id, buyer_account, buyer_character, buyer_name, district, item_kind, qty, price, status)
       VALUES ($1,$2,$3,$4,'docks','bearer',5,5000,'open')`,
      [legacyId, lowBuyer.accountId, lowBuyer.id, lowBuyer.name],
    );
    const blockedExplicitFill = await call('POST', `/v1/business/b2b/${legacyId}/fill`, {
      token: highSeller.token,
      body: {},
    });
    assert.equal(blockedExplicitFill.code, 400);
    assert.equal(blockedExplicitFill.body.error, 'level', 'fillB2bOrder re-checks buyer level against goodMinLevelOf');

    // Cancel orders cleanly
    await call('POST', `/v1/business/b2b/${cigarOrder.body.id}/cancel`, { token: lowBuyer.token, body: {} });
    await call('POST', `/v1/business/b2b/${anyOrder.body.id}/cancel`, { token: lowBuyer.token, body: {} });
    await call('POST', `/v1/business/b2b/${legacyId}/cancel`, { token: lowBuyer.token, body: {} });
    console.log('✓ 2. R3-H8-009 & R3-H10-012(b2b): B2B goodMinLevelOf gate & goodId forwarding verified');
  }

  // ── 3. R3-H8-011: Inherited loans cannot be listed/sold on the paper market (blocks double-tax & $1 wash) ──
  {
    const lender = await mk('InhLender', { cash: 200_000, lvl: 20 });
    const borrower = await mk('InhBorrower', { cash: 200_000, lvl: 20 });
    const buyer3p = await mk('InhBuyer3P', { cash: 200_000, lvl: 20 });

    const offer = await call('POST', '/v1/loans', {
      token: lender.token,
      body: { amount: 100_000, rate: 0.1, hours: 24, to: borrower.id },
    });
    assert.equal(offer.code, 200, JSON.stringify(offer.body));
    const take = await call('POST', `/v1/loans/${offer.body.id}/take`, { token: borrower.token, body: {} });
    assert.equal(take.code, 200, JSON.stringify(take.body));

    // Kill lender -> heir inherits loan with inherited=true
    const kill = await call('POST', '/v1/mod/kill', { headers: modH, body: { characterId: lender.id } });
    assert.equal(kill.code, 200, JSON.stringify(kill.body));
    const heirId = kill.body.heirId;
    assert.ok(heirId);

    // Heir cannot list inherited note for $1 (wash evasion) or $50,000 (double-tax trap)
    const sellWash = await call('POST', `/v1/loans/${offer.body.id}/sell`, {
      token: lender.token,
      body: { price: 1 },
    });
    assert.equal(sellWash.code, 400);
    assert.equal(sellWash.body.error, 'inherited');

    const sellFair = await call('POST', `/v1/loans/${offer.body.id}/sell`, {
      token: lender.token,
      body: { price: 50_000 },
    });
    assert.equal(sellFair.code, 400);
    assert.equal(sellFair.body.error, 'inherited');

    // Defense-in-depth: even if for_sale was pre-populated in DB, buyPaper refuses inherited notes
    await pool.query('UPDATE loans SET for_sale=50000 WHERE id=$1', [offer.body.id]);
    const buyPre = await call('POST', `/v1/loans/${offer.body.id}/buy`, { token: buyer3p.token, body: {} });
    assert.equal(buyPre.code, 400);
    assert.equal(buyPre.body.error, 'inherited');
    await pool.query('UPDATE loans SET for_sale=NULL WHERE id=$1', [offer.body.id]);

    // Repaying directly taxes estate duty ONCE cleanly
    const repay = await call('POST', `/v1/loans/${offer.body.id}/repay`, { token: borrower.token, body: {} });
    assert.equal(repay.code, 200, JSON.stringify(repay.body));
    assert.ok(repay.body.toLender > 25_000 && repay.body.toLender < 30_000, 'single 75% estate duty applied on repayment');
    console.log('✓ 3. R3-H8-011: inherited loans blocked from paper resale (prevents both double-tax & $1 wash)');
  }

  // ── 4. R3-H8-012: WorldGraph Material & Tool Market per-template unit-price & total caps (preserving Human<->Agent fair trades) ──
  {
    const rookieHuman = await mk('WGRookieHuman', { cash: 3_000_000, lvl: 2 });
    const botBuyer = await mk('WGBotBuyer', { agent: true, cash: 3_000_000, lvl: 10 });
    await grantMaterial(pool, { scope: 'account', id: rookieHuman.accountId }, 'mat:scrap_steel', 10);
    await grantMaterial(pool, { scope: 'account', id: rookieHuman.accountId }, 'material:hardened_steel', 5);
    const tool = await mintItem(pool, { scope: 'account', id: rookieHuman.accountId }, 'item:tuner_rig', { initialDurability: 100 });

    // Exploitative $10M listing for 1x scrap steel -> blocked
    const badMatList = await call('POST', '/v1/market/wg/list', {
      token: rookieHuman.token,
      body: { templateId: 'mat:scrap_steel', qty: 1, price: 10_000_000 },
    });
    assert.equal(badMatList.code, 400);
    assert.equal(badMatList.body.error, 'price');

    // Exploitative $5M/unit buy order -> blocked
    const badMatOrder1 = await call('POST', '/v1/market/wg/order', {
      token: rookieHuman.token,
      body: { templateId: 'mat:scrap_steel', qty: 2, unitPrice: 5_000_000 },
    });
    assert.equal(badMatOrder1.code, 400);
    assert.equal(badMatOrder1.body.error, 'price');

    // Order exceeding $1M total cap (50 x $25k = $1.25M) -> blocked
    const badMatOrder2 = await call('POST', '/v1/market/wg/order', {
      token: rookieHuman.token,
      body: { templateId: 'mat:wire', qty: 50, unitPrice: 25_000 },
    });
    assert.equal(badMatOrder2.code, 400);
    assert.equal(badMatOrder2.body.error, 'price');

    // Tool listing above $250k cap -> blocked
    const badToolList = await call('POST', '/v1/market/wg/tools/list', {
      token: rookieHuman.token,
      body: { itemId: tool.id, price: 1_000_000 },
    });
    assert.equal(badToolList.code, 400);
    assert.equal(badToolList.body.error, 'price');

    // Hardened steel above $100k/unit -> blocked, at $100k/unit -> allowed
    const badHard = await call('POST', '/v1/market/wg/order', {
      token: rookieHuman.token,
      body: { templateId: 'material:hardened_steel', qty: 1, unitPrice: 100_001 },
    });
    assert.equal(badHard.code, 400);
    assert.equal(badHard.body.error, 'price');
    const okHard = await call('POST', '/v1/market/wg/order', {
      token: rookieHuman.token,
      body: { templateId: 'material:hardened_steel', qty: 1, unitPrice: 100_000 },
    });
    assert.equal(okHard.code, 200, JSON.stringify(okHard.body));
    await call('POST', `/v1/market/wg/orders/${okHard.body.id}/cancel`, { token: rookieHuman.token, body: {} });

    // Fair-price Human<->Agent WG material & tool trades STILL succeed at Level 2!
    const fairMatList = await call('POST', '/v1/market/wg/list', {
      token: rookieHuman.token,
      body: { templateId: 'mat:scrap_steel', qty: 2, price: 2400 },
    });
    assert.equal(fairMatList.code, 200, JSON.stringify(fairMatList.body));
    const fairMatBuy = await call('POST', `/v1/market/wg/${fairMatList.body.id}/buy`, { token: botBuyer.token, body: {} });
    assert.equal(fairMatBuy.code, 200, JSON.stringify(fairMatBuy.body));

    const fairToolList = await call('POST', '/v1/market/wg/tools/list', {
      token: rookieHuman.token,
      body: { itemId: tool.id, price: 4000 },
    });
    assert.equal(fairToolList.code, 200, JSON.stringify(fairToolList.body));
    const fairToolBuy = await call('POST', `/v1/market/wg/tools/${fairToolList.body.id}/buy`, { token: botBuyer.token, body: {} });
    assert.equal(fairToolBuy.code, 200, JSON.stringify(fairToolBuy.body));
    console.log('✓ 4. R3-H8-012: WG material & tool unit/total caps enforced while preserving fair Human<->Agent trades');
  }

  // ── 5. R3-H10-001 (P0) & R3-H10-002: /v1/mod/ban voids all open cash escrows, reassigns char item_instances, 0-drift + defense-in-depth ──
  {
    const cheater = await mk('BanCheater', { cash: 2_000_000, lvl: 25, loc: 'docks' });
    const altHuman = await mk('BanAltHuman', { cash: 200_000, lvl: 25, loc: 'docks' });
    const altAgent = await mk('BanAltAgent', { agent: true, cash: 200_000, lvl: 25, loc: 'docks' });

    // Give altHuman goods & WG materials so accomplice can attempt every fill
    await grantMaterial(pool, { scope: 'account', id: altHuman.accountId }, 'mat:scrap_steel', 5);
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 20)", [altHuman.id]);
    // Give cheater a personal front so they can post a B2B order
    const chFront = await call('POST', '/v1/business/laundromat/buy', { token: cheater.token, body: {} });
    assert.equal(chFront.code, 200, JSON.stringify(chFront.body));

    // Stage ALL 6 open cash escrows:
    // (a) Feud peace tribute ($500k)
    await pool.query(
      "INSERT INTO vendettas (avenger_account, target_account, sworn, kills, expires_at) VALUES ($1,$2,'blood',1,now() + interval '1 day')",
      [altHuman.accountId, cheater.accountId],
    );
    const peaceOffer = await call('POST', `/v1/feud/${altHuman.id}/peace`, {
      token: cheater.token,
      body: { tributeCash: 500_000 },
    });
    assert.equal(peaceOffer.code, 200, JSON.stringify(peaceOffer.body));

    // (b) WG material buy order ($20k)
    const wgOrd = await call('POST', '/v1/market/wg/order', {
      token: cheater.token,
      body: { templateId: 'mat:scrap_steel', qty: 2, unitPrice: 10_000 },
    });
    assert.equal(wgOrd.code, 200, JSON.stringify(wgOrd.body));

    // (c) Black Market buy order ($50k)
    const mktOrd = await call('POST', '/v1/market/order', {
      token: cheater.token,
      body: { goodId: 'gin', qty: 10, price: 5000 },
    });
    assert.equal(mktOrd.code, 200, JSON.stringify(mktOrd.body));

    // (d) Agent retainer ($25k)
    const ret = await call('POST', '/v1/syndicate/retainers', {
      token: cheater.token,
      body: { duty: 'scout_market', district: 'docks', reward: 25_000 },
    });
    assert.equal(ret.code, 200, JSON.stringify(ret.body));
    const retainerId = ret.body.id || ret.body.ids?.[0];
    assert.ok(retainerId);

    // (e) Open P2P loan offer ($100k)
    const loanOff = await call('POST', '/v1/loans', {
      token: cheater.token,
      body: { amount: 100_000, rate: 0.1, hours: 24 },
    });
    assert.equal(loanOff.code, 200, JSON.stringify(loanOff.body));

    // (f) B2B order ($10k)
    const b2bOrd = await call('POST', '/v1/business/b2b', {
      token: cheater.token,
      body: { district: 'docks', goodId: 'gin', qty: 5, price: 10_000 },
    });
    assert.equal(b2bOrd.code, 200, JSON.stringify(b2bOrd.body));

    // (g) R3-H10-002: Character-assigned WorldGraph tool + escrowed WG tool listing
    const assignedTool = await mintItem(pool, { scope: 'account', id: cheater.accountId }, 'item:precision_lock_tool');
    const assignRes = await call('POST', `/v1/worldgraph/items/${assignedTool.id}/assign-current-character`, {
      token: cheater.token,
      headers: { 'idempotency-key': crypto.randomUUID() },
      body: {},
    });
    assert.equal(assignRes.code, 200, JSON.stringify(assignRes.body));
    const listedTool = await mintItem(pool, { scope: 'account', id: cheater.accountId }, 'item:tuner_rig');
    const listToolRes = await call('POST', '/v1/market/wg/tools/list', {
      token: cheater.token,
      body: { itemId: listedTool.id, price: 5000 },
    });
    assert.equal(listToolRes.code, 200, JSON.stringify(listToolRes.body));

    // Ban the cheater!
    const ban = await call('POST', '/v1/mod/ban', {
      headers: modH,
      body: { accountId: cheater.accountId, reason: 'R3-H10-001/002 test' },
    });
    assert.equal(ban.code, 200, JSON.stringify(ban.body));

    // R3-H10-002: Character-scoped tool must now be owned by account, and invariants must be 0-drift!
    const toolAfterBan = (await pool.query('SELECT owner_scope, owner_id, state FROM item_instances WHERE id=$1', [assignedTool.id])).rows[0];
    assert.equal(toolAfterBan.owner_scope, 'account');
    assert.equal(toolAfterBan.owner_id, cheater.accountId);
    assert.equal(toolAfterBan.state, 'active');
    const listedAfterBan = (await pool.query('SELECT owner_scope, owner_id, state FROM item_instances WHERE id=$1', [listedTool.id])).rows[0];
    assert.equal(listedAfterBan.owner_scope, 'account');
    assert.equal(listedAfterBan.owner_id, cheater.accountId);
    assert.equal(listedAfterBan.state, 'active');
    await assertInvariantsClean('immediately after /v1/mod/ban with staged escrows & WG tools');

    // ALL 6 accomplice post-ban extraction attempts MUST fail (400)
    const hCashPre = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [altHuman.id])).rows[0].cash);
    const aCashPre = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [altAgent.id])).rows[0].cash);

    assert.equal((await call('POST', `/v1/feud/${cheater.id}/peace/accept`, { token: altHuman.token, body: {} })).code, 400);
    assert.equal((await call('POST', `/v1/market/wg/orders/${wgOrd.body.id}/fill`, { token: altHuman.token, body: { qty: 1 } })).code, 400);
    assert.equal((await call('POST', `/v1/market/${mktOrd.body.id}/fill`, { token: altHuman.token, body: { qty: 1 } })).code, 400);
    assert.equal((await call('POST', `/v1/syndicate/retainers/${retainerId}/fulfill`, { token: altAgent.token, body: {} })).code, 400);
    assert.equal((await call('POST', `/v1/loans/${loanOff.body.id}/take`, { token: altHuman.token, body: {} })).code, 400);
    assert.equal((await call('POST', `/v1/business/b2b/${b2bOrd.body.id}/fill`, { token: altHuman.token, body: {} })).code, 400);

    assert.equal(Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [altHuman.id])).rows[0].cash), hCashPre);
    assert.equal(Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [altAgent.id])).rows[0].cash), aCashPre);

    // Defense-in-depth check: even if an account is marked banned directly in DB (bypassing /v1/mod/ban) with living char & open escrows,
    // all 6 counterparty fulfillment handlers MUST refuse!
    const rawBanned = await mk('RawBanned', { cash: 600_000, lvl: 25, loc: 'docks' });
    await call('POST', '/v1/business/laundromat/buy', { token: rawBanned.token, body: {} });
    await pool.query(
      "INSERT INTO vendettas (avenger_account, target_account, sworn, kills, expires_at) VALUES ($1,$2,'blood',1,now() + interval '1 day')",
      [altHuman.accountId, rawBanned.accountId],
    );
    const rbPeace = await call('POST', `/v1/feud/${altHuman.id}/peace`, { token: rawBanned.token, body: { tributeCash: 50_000 } });
    const rbWg = await call('POST', '/v1/market/wg/order', { token: rawBanned.token, body: { templateId: 'mat:scrap_steel', qty: 1, unitPrice: 5000 } });
    const rbMkt = await call('POST', '/v1/market/order', { token: rawBanned.token, body: { goodId: 'gin', qty: 2, price: 2000 } });
    const rbRet = await call('POST', '/v1/syndicate/retainers', { token: rawBanned.token, body: { duty: 'scout_market', district: 'docks', reward: 15_000 } });
    const rbLoan = await call('POST', '/v1/loans', { token: rawBanned.token, body: { amount: 20_000, rate: 0.1, hours: 24 } });
    const rbB2b = await call('POST', '/v1/business/b2b', { token: rawBanned.token, body: { district: 'docks', goodId: 'gin', qty: 5, price: 10_000 } });
    const rbRetId = rbRet.body.id || rbRet.body.ids?.[0];

    // Flip accounts.status='banned' directly in DB (leaving escrows open + char alive) to test handler-level defense-in-depth!
    await pool.query("UPDATE accounts SET status='banned' WHERE id=$1", [rawBanned.accountId]);
    assert.equal((await call('POST', `/v1/feud/${rawBanned.id}/peace/accept`, { token: altHuman.token, body: {} })).code, 400);
    assert.equal((await call('POST', `/v1/market/wg/orders/${rbWg.body.id}/fill`, { token: altHuman.token, body: { qty: 1 } })).code, 400);
    assert.equal((await call('POST', `/v1/market/${rbMkt.body.id}/fill`, { token: altHuman.token, body: { qty: 1 } })).code, 400);
    assert.equal((await call('POST', `/v1/syndicate/retainers/${rbRetId}/fulfill`, { token: altAgent.token, body: {} })).code, 400);
    assert.equal((await call('POST', `/v1/loans/${rbLoan.body.id}/take`, { token: altHuman.token, body: {} })).code, 400);
    assert.equal((await call('POST', `/v1/business/b2b/${rbB2b.body.id}/fill`, { token: altHuman.token, body: {} })).code, 400);
    // Clean up rawBanned properly via /v1/mod/ban so invariants stay 0 drift
    assert.equal((await call('POST', '/v1/mod/ban', { headers: modH, body: { accountId: rawBanned.accountId } })).code, 200);
    assert.equal(rbPeace.code, 200);
    await assertInvariantsClean('after R3-H10-001 defense-in-depth test');
    console.log('✓ 5. R3-H10-001 & R3-H10-002: /v1/mod/ban escrow/item cleanup + all 6 handler guards verified');
  }

  // ── 6. R3-H10-003: voidLoansAtDeath applies 75% estate tax (impound + 25% fence) to inherited collateral_car ──
  {
    const lender = await mk('CarInhLender', { cash: 100_000, lvl: 25 });
    const borrower = await mk('CarInhBorrower', { cash: 100_000, lvl: 25 });
    const carId = await giveCar(borrower.id, 'tsarina', 0);
    const expectedNet = Math.floor(carCollateralValue('tsarina', 'stock', 0) * 0.25);

    const off = await call('POST', '/v1/loans', {
      token: lender.token,
      body: { amount: 10_000, rate: 0.1, hours: 24, collateral: 5000, to: borrower.id },
    });
    assert.equal(off.code, 200, JSON.stringify(off.body));
    const tk = await call('POST', `/v1/loans/${off.body.id}/take`, {
      token: borrower.token,
      body: { carId },
    });
    assert.equal(tk.code, 200, JSON.stringify(tk.body));

    // Lender dies -> heir inherits loan (inherited=true)
    const k1 = await call('POST', '/v1/mod/kill', { headers: modH, body: { characterId: lender.id } });
    assert.equal(k1.code, 200, JSON.stringify(k1.body));
    const heirId = k1.body.heirId;
    const heirCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [heirId])).rows[0].cash);

    // Borrower dies -> voidLoansAtDeath must impound the car & credit 25% fence cash to heir
    const k2 = await call('POST', '/v1/mod/kill', { headers: modH, body: { characterId: borrower.id } });
    assert.equal(k2.code, 200, JSON.stringify(k2.body));

    const carAfter = (await pool.query('SELECT id FROM cars WHERE id=$1', [carId])).rows;
    assert.equal(carAfter.length, 0, 'inherited collateral car must be impounded on borrower death, not transferred tax-free');
    const heirCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [heirId])).rows[0].cash);
    assert.equal(heirCashAfter - heirCashBefore, expectedNet, 'heir must receive 25% estate-taxed car value');
    await assertInvariantsClean('after R3-H10-003 inherited collateral car death settlement');
    console.log('✓ 6. R3-H10-003: voidLoansAtDeath impounds inherited collateral car at 75% estate tax with 0 car drift');
  }

  // ── 7. R3-H10-005: prelocked.has() checked BEFORE characters FOR UPDATE across all 5 handlers ──
  {
    const seller = await mk('PrelockSeller', { cash: 300_000, lvl: 25, loc: 'docks' });
    const buyer = await mk('PrelockBuyer', { cash: 300_000, lvl: 25, loc: 'docks' });
    const agent = await mk('PrelockAgent', { agent: true, cash: 300_000, lvl: 25, loc: 'docks' });
    await grantMaterial(pool, { scope: 'account', id: seller.accountId }, 'mat:scrap_steel', 5);
    const tool = await mintItem(pool, { scope: 'account', id: seller.accountId }, 'item:tuner_rig');
    const ml = await call('POST', '/v1/market/wg/list', { token: seller.token, body: { templateId: 'mat:scrap_steel', qty: 1, price: 500 } });
    const tl = await call('POST', '/v1/market/wg/tools/list', { token: seller.token, body: { itemId: tool.id, price: 1000 } });
    await call('POST', '/v1/business/laundromat/buy', { token: seller.token, body: {} });
    const b2b = await call('POST', '/v1/business/b2b', { token: seller.token, body: { district: 'docks', goodId: 'gin', qty: 5, price: 5000 } });
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 10)", [buyer.id]);
    const ret = await call('POST', '/v1/syndicate/retainers', { token: seller.token, body: { duty: 'scout_market', district: 'docks', reward: 15_000 } });
    const retId = ret.body.id || ret.body.ids?.[0];

    const runSpy = async (actorId, fn) => {
      const c = await pool.connect();
      const charForUpdates = [];
      const origQ = c.query.bind(c);
      c.query = async (sql, params) => {
        if (typeof sql === 'string' && /FROM\s+characters\b/i.test(sql) && /FOR\s+UPDATE/i.test(sql)) {
          charForUpdates.push(sql);
        }
        return origQ(sql, params);
      };
      let errCode = null;
      try {
        await c.query('BEGIN');
        const ch = (await origQ('SELECT * FROM characters WHERE id=$1', [actorId])).rows[0];
        const acct = (await origQ('SELECT * FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0];
        const owned = await G.loadOwned(c, ch);
        const h = { accountId: ch.account_id, acct, owned, ledger: G.ledger, notify: G.notify, track: G.track };
        try {
          await fn(ch, c, h, new Set([String(actorId)]));
        } catch (e) {
          errCode = e?.code || 'unknown';
        }
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
      return { errCode, charForUpdates };
    };

    const s1 = await runSpy(buyer.id, (ch, c, h, pre) => Market.buyWgMaterial(ch, ml.body.id, c, h, pre));
    assert.equal(s1.errCode, 'again');
    assert.equal(s1.charForUpdates.length, 0, 'buyWgMaterial must NOT lock characters FOR UPDATE before prelocked check');

    const s2 = await runSpy(buyer.id, (ch, c, h, pre) => Market.buyWgTool(ch, tl.body.id, c, h, pre));
    assert.equal(s2.errCode, 'again');
    assert.equal(s2.charForUpdates.length, 0, 'buyWgTool must NOT lock characters FOR UPDATE before prelocked check');

    const s3 = await runSpy(buyer.id, (ch, c, h, pre) => Business.fillB2bOrder(ch, b2b.body.id, c, h, pre));
    assert.equal(s3.errCode, 'again');
    assert.equal(s3.charForUpdates.length, 0, 'fillB2bOrder must NOT lock characters FOR UPDATE before prelocked check');

    const s4 = await runSpy(agent.id, (ch, c, h, pre) => Syndicate.fulfillAgentRetainer(ch, retId, c, h, pre));
    assert.equal(s4.errCode, 'again');
    assert.equal(s4.charForUpdates.length, 0, 'fulfillAgentRetainer must NOT lock characters FOR UPDATE before prelocked check');

    // Convoy collect with un-prelocked escort rejects with contention before mutating escort cash
    const convoyId = crypto.randomUUID();
    await pool.query(
      "INSERT INTO convoys (id, owner_character, origin, destination, status, arrives_at) VALUES ($1,$2,'neon','docks','transit',now() - interval '1 minute')",
      [convoyId, buyer.id],
    );
    await pool.query(
      "INSERT INTO convoy_cargo (convoy_id, good_id, qty) VALUES ($1, 'gin', 1)",
      [convoyId],
    );
    await pool.query('UPDATE characters SET cash = cash - 5000 WHERE id=$1', [buyer.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,'cash',-5000,'convoy:escort:post',$3)",
      [crypto.randomUUID(), buyer.id, convoyId],
    );
    await pool.query(
      "INSERT INTO convoy_contracts (convoy_id, shipper_id, cargo_kind, escort_reward, escort_id) VALUES ($1,$2,'goods',5000,$3)",
      [convoyId, buyer.id, seller.id],
    );
    const s5 = await runSpy(buyer.id, (ch, c, h, pre) => Convoy.collectConvoy(ch, convoyId, c, h, pre));
    assert.equal(s5.errCode, 'contention', 'collectConvoy must fail closed when escort_id is not in prelocked');

    // Complete real convoy collect + cancel open test rows cleanly so invariants hold
    await pool.query('DELETE FROM character_cargo WHERE character_id=$1', [buyer.id]);
    const realCollect = await call('POST', `/v1/convoy/${convoyId}/collect`, { token: buyer.token, body: {} });
    assert.equal(realCollect.code, 200, JSON.stringify(realCollect.body));
    await call('POST', `/v1/market/wg/${ml.body.id}/cancel`, { token: seller.token, body: {} });
    await call('POST', `/v1/market/wg/tools/${tl.body.id}/cancel`, { token: seller.token, body: {} });
    await call('POST', `/v1/business/b2b/${b2b.body.id}/cancel`, { token: seller.token, body: {} });
    await call('POST', `/v1/syndicate/retainers/${retId}/cancel`, { token: seller.token, body: {} });
    console.log('✓ 7. R3-H10-005: check-before-lock prelocked enforcement verified across all 5 handlers');
  }

  // ── 8. R3-H10-006: collectVictimDeathExternalCharIds & preLockVictimDeathCharacters cover all 4 missing targets ──
  {
    const victim = await mk('EstateVic6', { cash: 100_000, omr: 20, lvl: 25 });
    const omrLender = await mk('ExtOmrLender6', { cash: 100_000, lvl: 25 });
    const infTarget = await mk('ExtInfTarget6', { cash: 10_000, lvl: 25 });
    const zeroPrincipal = await mk('ExtPrincipal6', { cash: 10_000, lvl: 25 });
    const ahaRival = await mk('ExtAhaRival6', { cash: 10_000, lvl: 25 });

    // (1) OMR-collateralized active loan
    const lOff = await call('POST', '/v1/loans', {
      token: omrLender.token,
      body: { amount: 10_000, rate: 0.1, hours: 24, collateralOmr: 10, to: victim.id },
    });
    assert.equal(lOff.code, 200, JSON.stringify(lOff.body));
    const lTake = await call('POST', `/v1/loans/${lOff.body.id}/take`, { token: victim.token, body: {} });
    assert.equal(lTake.code, 200, JSON.stringify(lTake.body));

    // (2) Informant where witness_character = victim
    await pool.query('UPDATE characters SET heat_exposure=30 WHERE id=$1', [infTarget.id]);
    await pool.query(
      'INSERT INTO informants (id, witness_character, witness_account, target_character, target_account, seed) VALUES ($1,$2,$3,$4,$5,30)',
      [crypto.randomUUID(), victim.id, victim.accountId, infTarget.id, infTarget.accountId],
    );

    // (3) 0-bonus guarded_by principal (no bodyguard_escrow row)
    await pool.query("UPDATE characters SET guarded_by=$2, guarded_until=now() + interval '1 hour' WHERE id=$1", [zeroPrincipal.id, victim.id]);

    // (4) aha_rival target
    await pool.query('UPDATE characters SET aha_stage=1, aha_rival=$2, aha_rival_name=$3 WHERE id=$1', [ahaRival.id, victim.id, victim.name]);

    const ext = await Estate.collectVictimDeathExternalCharIds(pool, victim.id);
    assert.ok(ext.includes(omrLender.id), 'must include active OMR loan lender');
    assert.ok(ext.includes(infTarget.id), 'must include informant target');
    assert.ok(ext.includes(zeroPrincipal.id), 'must include 0-bonus guarded_by principal');
    assert.ok(ext.includes(ahaRival.id), 'must include aha_rival target');

    // Verify preLockVictimDeathCharacters locks characters ASC then account_persistent ASC (including OMR lender account)
    {
      const c = await pool.connect();
      const charLocks = [];
      const acctLocks = [];
      const origQ = c.query.bind(c);
      c.query = async (sql, params) => {
        if (typeof sql === 'string' && sql.includes('FOR UPDATE')) {
          if (sql.includes('FROM characters')) charLocks.push(String(params?.[0]));
          if (sql.includes('FROM account_persistent')) acctLocks.push(String(params?.[0]));
        }
        return origQ(sql, params);
      };
      try {
        await c.query('BEGIN');
        await Estate.preLockVictimDeathCharacters(c, victim.id);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
      assert.deepEqual(charLocks, [...charLocks].sort(), 'character locks strictly sorted ASC');
      assert.deepEqual(acctLocks, [...acctLocks].sort(), 'account_persistent locks strictly sorted ASC');
      assert.ok(acctLocks.includes(omrLender.accountId), 'OMR lender account_persistent pre-locked');
    }

    // Verify runEstate fails closed with contention when prelockedCharIds omits any external target
    {
      const c = await pool.connect();
      let errCode = null;
      try {
        await c.query('BEGIN');
        const vRow = (await c.query('SELECT * FROM characters WHERE id=$1 FOR UPDATE', [victim.id])).rows[0];
        const vAcct = (await c.query('SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE', [victim.accountId])).rows[0];
        const vOwned = await G.loadOwned(c, vRow);
        try {
          await Estate.runEstate(c, { ledger: G.ledger, notify: G.notify, victimAcct: vAcct, victimOwned: vOwned }, vRow, 'TEST', {
            prelockedCharIds: new Set([victim.id]),
          });
        } catch (e) {
          errCode = e?.code || 'unknown';
        }
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
      assert.equal(errCode, 'contention', 'runEstate must fail closed if live external targets shifted after pre-lock');
    }

    // Real mod/kill settles all 4 cleanly at 0 drift
    const k = await call('POST', '/v1/mod/kill', { headers: modH, body: { characterId: victim.id } });
    assert.equal(k.code, 200, JSON.stringify(k.body));
    await assertInvariantsClean('after R3-H10-006 estate settlement');
    console.log('✓ 8. R3-H10-006: all 4 estate external targets collected, pre-locked, and fail-closed verified');
  }

  // ── 9. R3-H10-007: runSyndicateRounds & collectAllPassive forward prelockedCharIds + per-request lock hooks ──
  {
    const hook1 = Syndicate.createSyndicateRoundsLockHooks();
    const hook2 = Syndicate.createSyndicateRoundsLockHooks();
    assert.notEqual(hook1.prelockedCharIds, hook2.prelockedCharIds, 'factory returns isolated prelocked Sets');
    hook1.prelockedCharIds.add('char-a');
    assert.equal(hook2.prelockedCharIds.has('char-a'), false, 'no shared mutable Set across concurrent requests');

    const gangBoss = await mk('SynGangBoss', { cash: 500_000, lvl: 25, loc: 'docks' });
    const bondBuyer = await mk('SynBondBuyer', { cash: 500_000, lvl: 25, loc: 'docks' });
    const bizOwner = await mk('SynBizOwner', { cash: 500_000, lvl: 25, loc: 'docks' });

    const gId = crypto.randomUUID();
    await pool.query("INSERT INTO gangs (id, name, tag, treasury) VALUES ($1, 'Docks Bond Fam', 'DBF', 100000)", [gId]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,NULL,'cash',100000,'territory:income',$2)",
      [crypto.randomUUID(), gId],
    );
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'boss')", [gId, gangBoss.id]);
    await pool.query("UPDATE districts SET holder_gang=$1, protection_bps=1000 WHERE id='docks'", [gId]);
    await pool.query(
      `INSERT INTO gang_war_bonds (id, gang_id, holder_account, holder_character, principal, repay_cap, repaid, rev_share_bps, status)
       VALUES ($1,$2,$3,$4,100000,120000,0,2500,'active')`,
      [crypto.randomUUID(), gId, bondBuyer.accountId, bondBuyer.id],
    );

    const buyB = await call('POST', '/v1/business/laundromat/buy', { token: bizOwner.token, body: {} });
    assert.equal(buyB.code, 200, JSON.stringify(buyB.body));
    await pool.query("UPDATE businesses SET district='docks', last_collect_at = now() - interval '6 hours' WHERE id=$1", [buyB.body.id]);

    // Missing bondBuyer in prelockedCharIds -> BOTH runSyndicateRounds AND collectAllPassive MUST fail closed with 'contention'
    const testFailClosed = async (fn) => {
      const c = await pool.connect();
      let errCode = null;
      try {
        await c.query('BEGIN');
        const ch = (await c.query('SELECT * FROM characters WHERE id=$1 FOR UPDATE', [bizOwner.id])).rows[0];
        const acct = (await c.query('SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE', [bizOwner.accountId])).rows[0];
        const owned = await G.loadOwned(c, ch);
        const h = { accountId: bizOwner.accountId, acct, owned, ledger: G.ledger, notify: G.notify, track: G.track };
        try {
          await fn(ch, c, h, new Set([bizOwner.id]));
        } catch (e) {
          errCode = e?.code || 'unknown';
        }
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
      return errCode;
    };

    const errRounds = await testFailClosed((ch, c, h, pre) =>
      Syndicate.runSyndicateRounds(ch, c, h, { safeOnly: true }, { prelockedCharIds: pre }));
    assert.equal(errRounds, 'contention', 'runSyndicateRounds must forward prelockedCharIds to sweepSafeBusinesses');

    const errCollectAll = await testFailClosed((ch, c, h, pre) =>
      Syndicate.collectAllPassive(ch, c, h, {
        collectKitchen: async () => ({}),
        collectSov: async () => ({ income: 0 }),
        prelockedCharIds: pre,
      }));
    assert.equal(errCollectAll, 'contention', 'collectAllPassive must forward prelockedCharIds and fail closed on contention');

    // Live HTTP POST /v1/syndicate/rounds properly pre-locks bondBuyer and succeeds
    const liveRounds = await call('POST', '/v1/syndicate/rounds', { token: bizOwner.token, body: { safeOnly: true } });
    assert.equal(liveRounds.code, 200, JSON.stringify(liveRounds.body));
    assert.ok(liveRounds.body.businessCollected > 0);
    // Clean up bond test state
    await pool.query("UPDATE districts SET holder_gang=NULL, protection_bps=0 WHERE id='docks'");
    console.log('✓ 9. R3-H10-007: runSyndicateRounds & collectAllPassive prelockedCharIds forwarding verified');
  }

  // ── 10. R3-H10-010: Strict integer parsing in loans, auctions, commission (rejects booleans/arrays/floats) ──
  {
    const actor = await mk('StrictIntActor', { cash: 500_000, omr: 10, lvl: 25 });
    const carId = await giveCar(actor.id, 'tsarina', 0);

    // Loans request: boolean collateralOmr:true MUST NOT deduct 1 OMR; fractional principal/hours rejected
    const reqBool = await call('POST', '/v1/loans/request', {
      token: actor.token,
      body: { principal: 5000, rate: 0.1, hours: 24, carId, collateralOmr: true },
    });
    assert.equal(reqBool.code, 400);
    assert.equal(reqBool.body.error, 'collateral_omr');
    assert.equal(Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [actor.accountId])).rows[0].omr), 10);

    const reqFloat = await call('POST', '/v1/loans/request', {
      token: actor.token,
      body: { principal: '5000.99', rate: 0.1, hours: '24.8', carId },
    });
    assert.equal(reqFloat.code, 400);

    // Offer loan: array/boolean/float rejected; whole-number string accepted
    const offBad1 = await call('POST', '/v1/loans', {
      token: actor.token,
      body: { amount: [5000.9], rate: 0.1, hours: [24.7], collateralOmr: true },
    });
    assert.equal(offBad1.code, 400);
    const offBad2 = await call('POST', '/v1/loans', {
      token: actor.token,
      body: { amount: 5000, rate: 0.1, hours: 24, collateralOmr: true },
    });
    assert.equal(offBad2.code, 400);
    assert.equal(offBad2.body.error, 'collateral_omr');

    const offStrOk = await call('POST', '/v1/loans', {
      token: actor.token,
      body: { amount: '5000', rate: 0.1, hours: '24' },
    });
    assert.equal(offStrOk.code, 200, JSON.stringify(offStrOk.body));
    await call('POST', `/v1/loans/${offStrOk.body.id}/cancel`, { token: actor.token, body: {} });

    // Cash auction bid rejects boolean/array/float
    for (const badAmt of [true, [100_000], 100_000.5, '100000.9']) {
      const bidRes = await call('POST', '/v1/auction/cash/bid', { token: actor.token, body: { amount: badAmt } });
      assert.equal(bidRes.code, 400, `cash auction should reject ${JSON.stringify(badAmt)}`);
      assert.equal(bidRes.body.error, 'amount');
    }

    // Commission stipend & lobby reject boolean/array/float
    const gId = crypto.randomUUID();
    await pool.query("INSERT INTO gangs (id, name, tag, treasury) VALUES ($1, 'StrictFam', 'STF', 500000)", [gId]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,NULL,'cash',500000,'territory:income',$2)",
      [crypto.randomUUID(), gId],
    );
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'boss')", [gId, actor.id]);

    for (const badAmt of [true, [100_000.5], '100000.5']) {
      const stRes = await call('POST', '/v1/commission/stipend', { token: actor.token, body: { amount: badAmt } });
      assert.equal(stRes.code, 400, `commission stipend should reject ${JSON.stringify(badAmt)}`);
      assert.equal(stRes.body.error, 'amount');
    }

    // R3-H10-012(commission/lobby): decree & ordinance aliases forwarded + strict int amount
    const decreeId = COMMISSION.DECREES[0].id;
    const ordId = COMMISSION_ORDINANCES[0].id;
    const badLobbyAmt = await call('POST', '/v1/commission/lobby', {
      token: actor.token,
      body: { motionKind: 'decree', decree: decreeId, amount: '25000.5' },
    });
    assert.equal(badLobbyAmt.code, 400);
    assert.equal(badLobbyAmt.body.error, 'amount');

    const okLobbyDecree = await call('POST', '/v1/commission/lobby', {
      token: actor.token,
      body: { motionKind: 'decree', decree: decreeId, amount: 25_000 },
    });
    assert.equal(okLobbyDecree.code, 200, JSON.stringify(okLobbyDecree.body));
    assert.equal(okLobbyDecree.body.motionId, decreeId);

    const okLobbyOrd = await call('POST', '/v1/commission/lobby', {
      token: actor.token,
      body: { motionKind: 'ordinance', ordinance: ordId, amount: 25_000 },
    });
    assert.equal(okLobbyOrd.code, 200, JSON.stringify(okLobbyOrd.body));
    assert.equal(okLobbyOrd.body.motionId, ordId);

    // R3-H10-012(schemas): 4 dead schemas pruned from src/schemas.ts
    for (const deadName of ['optionalEmptyBodySchema', 'convoyRigSellBodySchema', 'sovFortifyBodySchema', 'diplomacyAllianceBodySchema']) {
      assert.equal(Schemas[deadName], undefined, `dead schema ${deadName} must be pruned`);
    }
    console.log('✓ 10. R3-H10-010 & R3-H10-012: strict int parsing, lobby aliases, and dead-schema pruning verified');
  }

  // ── 11. F4 Handoff: POST /v1/business/upkeep maxCash validation & fail-closed paid<=0 && stillOwed>0 ──
  {
    const upk = await mk('UpkeepTester', { cash: 300_000, lvl: 20 });
    const bf = await call('POST', '/v1/business/laundromat/buy', { token: upk.token, body: {} });
    assert.equal(bf.code, 200, JSON.stringify(bf.body));
    await pool.query("UPDATE businesses SET upkeep_at = now() - interval '12 hours' WHERE id=$1", [bf.body.id]);

    // Drain pocket cash below upkeep owed -> must fail closed with 400 'cash' (NOT HTTP 200 paid:0, stillOwed>0!)
    const curCash = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [upk.id])).rows[0].cash);
    const drain = curCash - 10;
    await pool.query('UPDATE characters SET cash = 10 WHERE id=$1', [upk.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
      [crypto.randomUUID(), upk.id, -drain],
    );
    const poorUpkeep = await call('POST', '/v1/business/upkeep', { token: upk.token, body: {} });
    assert.equal(poorUpkeep.code, 400, JSON.stringify(poorUpkeep.body));
    assert.equal(poorUpkeep.body.error, 'cash', 'paid<=0 && stillOwed>0 must fail closed with cash error');

    // Refill cash and verify maxCash cap enforcement & invalid maxCash rejection
    await pool.query('UPDATE characters SET cash = cash + 50000 WHERE id=$1', [upk.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',50000,'crime:pick')",
      [crypto.randomUUID(), upk.id],
    );
    for (const badMax of [true, -1, 100.5, [1000]]) {
      const badRes = await call('POST', '/v1/business/upkeep', { token: upk.token, body: { maxCash: badMax } });
      assert.equal(badRes.code, 400);
      assert.equal(badRes.body.error, 'business_budget');
    }
    const tooTight = await call('POST', '/v1/business/upkeep', { token: upk.token, body: { maxCash: 1 } });
    assert.equal(tooTight.code, 400);
    assert.equal(tooTight.body.error, 'business_budget');

    const okBounded = await call('POST', '/v1/business/upkeep', { token: upk.token, body: { maxCash: 50_000 } });
    assert.equal(okBounded.code, 200, JSON.stringify(okBounded.body));
    assert.ok(okBounded.body.paid > 0);
    console.log('✓ 11. F4 Handoff: /v1/business/upkeep maxCash & fail-closed stillOwed guard verified');
  }

  // ── 12. Final Full §10.4 Zero-Drift Invariants Gate ──
  await assertInvariantsClean('final end-of-suite check');
  console.log('✅ test/audit-r3-f7.js PASSED — all 12 R3-F7 findings + F4 handoff + §10.4 invariants at 0 drift!');
} finally {
  await app.close();
}
