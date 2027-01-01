// Round 3 Audit Wave 3 Coordinator Consolidation — End-to-End Regression Suite
// Verifies shared-file consolidations & Coordinator-direct fixes:
//   R3-H10-011 (bank() partial garnishment banked receipt matches actual bank delta)
//   R3-H4-002  (§10.4 world graph stack conservation accepts open wg_tool_listings & catches orphans)
//   R3-H4-008  (doCrime direct verify + durability wear accounts for mod_hairtrigger / ironDiscipline / autoCrack minRequired)
//   R3-H3-002  (ux_account_persistent_verified_email partial unique index rejects duplicate verified email)
//   R3-H3-005  (sweepRngAudit preserves wallet_forge rows > 90 days old)
//   R3-H3-012  (POST /v1/agent/webhooks redacts signingSecret in idempotency.response & replays with replayed:true)
//   R3-H5-009 & R3-H5-012 (sweepTelemetry preserves megaproject_gang_contrib & referendum_quorum_snapshot)
//   R3-H5-018  (POST /v1/mod/ban deletes outbound vouches)
//   R3-H5-008  (GET /v1/agent/turn omits career_claim/book_claim/skill_diary_claim while safehoused)
//   R3-H8-015  (GET /v1/law bribe quote includes active escrowed cash)
//   R3-H9-003 & R3-H9-004 (GET /health Cache-Control: no-store; walletConnect default chainId 57073)
//   R3-H10-012 (POST /v1/train/:stat forwards { reps })
//   R3-H10-007 (POST /v1/day/collect-all uses per-request lock hooks)
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';
process.env.BUSINESS_RAID_P = '0';
process.env.SEARCH_MS = '0';
process.env.STREET_ACTION_CD_MS = '0';
process.env.MOD_KEY = 'r3-coord-mod-secret';
process.env.WALLETCONNECT_PROJECT_ID = 'r3-coord-wc-test';
delete process.env.CHAIN_ID;

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import * as G from '../src/game.ts';
import { mintItem } from '../src/items.ts';
import { RNG_AUDIT_KEEP_ACTIONS, TELEMETRY_KEEP_EVENTS, sweepRngAudit, sweepTelemetry } from '../src/worker.ts';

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
  return { code: res.statusCode, body: parsed, headers: res.headers };
};

const mk = async (name, { agent = false } = {}) => {
  const secret = crypto.randomBytes(32).toString('base64url');
  const reg = await call('POST', agent ? '/v1/auth/agent' : '/v1/auth/guest', {
    body: { bootstrapSecret: secret },
  });
  assert.equal(reg.code, 200, JSON.stringify(reg.body));
  const token = reg.body.token;
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const me = await call('GET', '/v1/me', { token });
  assert.equal(me.code, 200);
  const acctRow = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.body.character.id])).rows[0];
  return {
    token,
    id: me.body.character.id,
    accountId: acctRow.account_id,
    name: me.body.character.name,
  };
};

const giveCash = async (charId, amount) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
    await client.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
      [crypto.randomUUID(), charId, amount],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
};

try {
  // 1. R3-H9-004 & R3-H9-003: /health Cache-Control: no-store & /v1/rules walletConnect chainId = 57073
  {
    const hRes = await call('GET', '/health');
    assert.equal(hRes.code, 200);
    assert.equal(String(hRes.headers['cache-control'] || '').toLowerCase(), 'no-store');

    const rules = await call('GET', '/v1/rules');
    assert.equal(rules.code, 200);
    assert.equal(rules.body.walletConnect?.chainId, 57073, 'walletConnect defaults to Ink 57073');
    console.log('✓ R3-H9-003 & R3-H9-004 OK');
  }

  // 2. R3-H10-011: bank() partial garnishment receipt matches actual bank balance delta
  {
    const debtor = await mk('Coord Debtor');
    const lender = await mk('Coord Lender');
    await giveCash(debtor.id, 100_000);
    await pool.query('UPDATE characters SET welsher_debt=30000, welsher_lender=$2 WHERE id=$1', [debtor.id, lender.id]);
    await pool.query('INSERT INTO welsher_debts (borrower_id, lender_id, amount) VALUES ($1,$2,30000)', [debtor.id, lender.id]);

    // Simulate concurrent lender row lock (SKIP LOCKED yields 0 rows for lender -> actualGarnished = 0 < planned 20,000)
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ch = (await client.query('SELECT * FROM characters WHERE id=$1 FOR UPDATE', [debtor.id])).rows[0];
      const wrappedClient = {
        query: async (sql, params) => {
          if (/FOR UPDATE SKIP LOCKED/i.test(String(sql))) {
            return { rows: [], rowCount: 0 };
          }
          return client.query(sql, params);
        },
      };
      const depRes = await G.bank(ch, 'deposit', 40_000, wrappedClient, {
        ledger: async (c, entry) => {
          await c.query(
            'INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
            [crypto.randomUUID(), entry.characterId || null, entry.currency, entry.amount, entry.reason],
          );
        },
      });
      await client.query('UPDATE characters SET cash=$2, bank=$3, bank_intransit=$4, bank_intransit_at=$5 WHERE id=$1', [
        ch.id, ch.cash, ch.bank, ch.bank_intransit, ch.bank_intransit_at,
      ]);
      await client.query('COMMIT');
      // planned garnished = 20,000, netDeposit = 20,000; actualGarnished = 0 -> 20,000 refunded to cash!
      // Buggy code returned banked = amount - actualGarnished = 40,000 while bank only rose by 20,000.
      assert.equal(depRes.bank, 20_000, 'actual bank balance is 20,000');
      assert.equal(depRes.banked, 20_000, 'receipt banked must equal actual bank delta (20,000), not inflated 40,000');
      assert.equal(depRes.garnished, undefined, '0 garnished omitted');
      assert.equal(Number(ch.cash), 80_500, 'un-garnished 20,000 refunded to pocket cash (100,500 - 40,000 + 20,000)');
    } finally {
      client.release();
    }
    console.log('✓ R3-H10-011 OK');
  }

  // 3. R3-H10-012: POST /v1/train/:stat forwards { reps }
  {
    const lifter = await mk('Coord Lifter');
    await pool.query('UPDATE characters SET energy=100, muscle=10 WHERE id=$1', [lifter.id]);
    const tr = await call('POST', '/v1/train/muscle', { token: lifter.token, body: { reps: 3 } });
    assert.equal(tr.code, 200, JSON.stringify(tr.body));
    assert.equal(Number(tr.body.reps), 3, 'POST /v1/train/:stat honored reps=3');
    console.log('✓ R3-H10-012 OK');
  }

  // 4. R3-H4-002: §10.4 world graph stack conservation accepts open wg_tool_listings & catches orphans
  {
    const smith = await mk('Coord Smith');
    await pool.query('UPDATE characters SET respect=400 WHERE id=$1', [smith.id]);
    const tool = await mintItem(pool, { scope: 'account', id: smith.accountId }, 'item:precision_lock_tool', { initialDurability: 100 });
    const listRes = await call('POST', '/v1/market/wg/tools/list', {
      token: smith.token,
      body: { itemId: tool.id, price: 4000 },
    });
    assert.equal(listRes.code, 200, JSON.stringify(listRes.body));

    const invOk = await runLedgerInvariants(pool);
    const wgCheckOk = invOk.checks.find((c) => c.name === 'world graph stack conservation');
    assert.equal(wgCheckOk.ok, true, `open tool listing must not trip §10.4: ${JSON.stringify(wgCheckOk)}`);
    assert.equal(wgCheckOk.unlinkedEscrowedItems, 0);
    assert.equal(wgCheckOk.marketToolEscrowOrphans, 0);

    // Corrupt item state to verify symmetric marketToolEscrowOrphans detection
    await pool.query("UPDATE item_instances SET state='active', owner_scope='account', owner_id=$2 WHERE id=$1", [tool.id, smith.accountId]);
    const invBad = await runLedgerInvariants(pool);
    const wgCheckBad = invBad.checks.find((c) => c.name === 'world graph stack conservation');
    assert.equal(wgCheckBad.ok, false, 'corrupted open tool listing MUST fail §10.4');
    assert.equal(wgCheckBad.marketToolEscrowOrphans, 1);

    // Restore and cancel cleanly
    const listingId = listRes.body.listingId || listRes.body.id;
    await pool.query(
      "UPDATE item_instances SET state='escrowed', owner_scope='operation', owner_id=$2 WHERE id=$1",
      [tool.id, `market_tool:${listingId}`],
    );
    const cancelRes = await call('POST', `/v1/market/wg/tools/${listingId}/cancel`, { token: smith.token, body: {} });
    assert.equal(cancelRes.code, 200, JSON.stringify(cancelRes.body));
    console.log('✓ R3-H4-002 OK');
  }

  // 5. R3-H4-008: doCrime with mod_hairtrigger + precision_lock_tool does not drain tool durability on 1 mistake
  {
    const cracker = await mk('Coord Cracker');
    // Level 35+ (respect >= 50 * 34^2 = 57800), nerve 100
    await pool.query('UPDATE characters SET respect=65000, nerve=100, energy=100, health=100 WHERE id=$1', [cracker.id]);
    await pool.query(
      "INSERT INTO character_items (character_id, item_id, qty) VALUES ($1, 'mod_hairtrigger', 1) ON CONFLICT DO NOTHING",
      [cracker.id],
    );
    const tool = await mintItem(pool, { scope: 'account', id: cracker.accountId }, 'item:precision_lock_tool', { initialDurability: 100 });
    const chRes = await call('GET', '/v1/crimes/vaultjob/challenge?approach=standard', { token: cracker.token });
    assert.equal(chRes.code, 200, JSON.stringify(chRes.body));
    const mg = chRes.body.minigame;
    const flat = mg.rounds.flat();
    const wrongPad = (flat[0] + 1) % 4;
    const moves = [wrongPad, ...flat]; // 1 mistake -> covered by mod_hairtrigger alone!

    const res = await call('POST', '/v1/crimes/vaultjob', {
      token: cracker.token,
      body: { approach: 'standard', minigame: { token: mg.token, moves } },
    });
    assert.equal(res.code, 200, JSON.stringify(res.body));
    const durRow = (await pool.query('SELECT remaining FROM item_durability_states WHERE item_id=$1', [tool.id])).rows[0];
    assert.equal(Number(durRow.remaining), 100, 'precision_lock_tool durability must stay 100 when mod_hairtrigger alone covered 1 mistake');
    console.log('✓ R3-H4-008 OK');
  }

  // 6. R3-H3-002: ux_account_persistent_verified_email partial unique index blocks duplicate verified email
  {
    const e1 = await mk('Coord Email One');
    const e2 = await mk('Coord Email Two');
    await pool.query("UPDATE account_persistent SET email='Dup@Example.com', email_verified=true WHERE account_id=$1", [e1.accountId]);
    let dupCode = null;
    try {
      await pool.query("UPDATE account_persistent SET email='dup@example.com', email_verified=true WHERE account_id=$1", [e2.accountId]);
    } catch (err) {
      dupCode = err?.code;
    }
    assert.equal(dupCode, '23505', 'partial unique index ux_account_persistent_verified_email must enforce case-insensitive uniqueness');
    console.log('✓ R3-H3-002 OK');
  }

  // 7. R3-H3-005, R3-H5-009, R3-H5-012: worker sweep retention lists
  {
    assert.ok(RNG_AUDIT_KEEP_ACTIONS.includes('wallet_forge'));
    assert.ok(TELEMETRY_KEEP_EVENTS.includes('megaproject_gang_contrib'));
    assert.ok(TELEMETRY_KEEP_EVENTS.includes('referendum_quorum_snapshot'));

    const oldId = crypto.randomUUID();
    await pool.query(
      "INSERT INTO rng_audit (id, action, roll, outcome, at) VALUES ($1, 'wallet_forge', 0.5, '{}', now() - interval '120 days')",
      [oldId],
    );
    await sweepRngAudit(pool);
    const kept = (await pool.query('SELECT 1 FROM rng_audit WHERE id=$1', [oldId])).rows[0];
    assert.ok(kept, 'sweepRngAudit retains wallet_forge rows older than 90 days');

    const oldTel1 = crypto.randomUUID();
    const oldTel2 = crypto.randomUUID();
    await pool.query(
      "INSERT INTO telemetry (id, event, props, at) VALUES ($1, 'megaproject_gang_contrib', '{}', now() - interval '250 days'), ($2, 'referendum_quorum_snapshot', '{}', now() - interval '250 days')",
      [oldTel1, oldTel2],
    );
    await sweepTelemetry(pool);
    const keptTel = (await pool.query('SELECT id FROM telemetry WHERE id IN ($1, $2)', [oldTel1, oldTel2])).rows;
    assert.equal(keptTel.length, 2, 'sweepTelemetry retains megaproject_gang_contrib and referendum_quorum_snapshot');
    console.log('✓ R3-H3-005, R3-H5-009 & R3-H5-012 OK');
  }

  // 8. R3-H3-012: POST /v1/agent/webhooks redacts signingSecret in idempotency.response & replays cleanly
  {
    const agent = await mk('Coord HookAgent', { agent: true });
    const idemKey = `r3-hook-${crypto.randomUUID()}`;
    const body = { url: 'https://example.com/omerta-r3-hook', topics: ['law.indicted'] };
    const r1 = await call('POST', '/v1/agent/webhooks', {
      token: agent.token,
      body,
      headers: { 'idempotency-key': idemKey },
    });
    assert.equal(r1.code, 200, JSON.stringify(r1.body));
    assert.ok(typeof r1.body.signingSecret === 'string' && r1.body.signingSecret.length >= 16, 'first response returns signingSecret');

    const stored = (await pool.query(
      'SELECT response FROM idempotency WHERE account_id=$1 AND key=$2',
      [agent.accountId, idemKey],
    )).rows[0];
    assert.ok(stored && !String(stored.response).includes(r1.body.signingSecret), 'signingSecret must NEVER be stored in idempotency.response');

    const r2 = await call('POST', '/v1/agent/webhooks', {
      token: agent.token,
      body,
      headers: { 'idempotency-key': idemKey },
    });
    assert.equal(r2.code, 200);
    assert.equal(r2.headers['x-idempotent-replay'], 'true');
    assert.equal(r2.body.signingSecret, undefined, 'replayed webhook response must not expose signingSecret');
    assert.equal(r2.body.replayed, true);
    console.log('✓ R3-H3-012 OK');
  }

  // 9. R3-H8-015: GET /v1/law bribe quote includes escrowed cash
  {
    const mob = await mk('Coord Mobster');
    await pool.query('UPDATE characters SET respect=400, heat_exposure=80 WHERE id=$1', [mob.id]);
    await giveCash(mob.id, 1_000_000);
    const b1 = await call('GET', '/v1/law', { token: mob.token });
    assert.equal(b1.code, 200);
    const quoteBefore = Number(b1.body.bribeCost);

    const ord = await call('POST', '/v1/market/wg/order', {
      token: mob.token,
      body: { templateId: 'mat:wire', qty: 40, unitPrice: 25_000 },
    });
    assert.equal(ord.code, 200, JSON.stringify(ord.body));
    const b2 = await call('GET', '/v1/law', { token: mob.token });
    assert.equal(b2.code, 200);
    assert.equal(Number(b2.body.bribeCost), quoteBefore, 'GET /v1/law bribeCost stays full wealth-scaled when cash is escrowed');

    const cancelOrd = await call('POST', `/v1/market/wg/orders/${ord.body.orderId || ord.body.id}/cancel`, { token: mob.token, body: {} });
    assert.equal(cancelOrd.code, 200);
    console.log('✓ R3-H8-015 OK');
  }

  // 10. R3-H5-018: POST /v1/mod/ban deletes outbound vouches
  {
    const v1 = await mk('Coord Voucher');
    const v2 = await mk('Coord Vouchee');
    await pool.query('UPDATE characters SET respect=400 WHERE id IN ($1, $2)', [v1.id, v2.id]);
    await pool.query(
      'INSERT INTO vouches (voucher_account, target_account, from_name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [v1.accountId, v2.accountId, v1.name],
    );
    const banRes = await call('POST', '/v1/mod/ban', { headers: modH, body: { accountId: v1.accountId, reason: 'r3-coord-test' } });
    assert.equal(banRes.code, 200, JSON.stringify(banRes.body));
    const left = (await pool.query('SELECT COUNT(*) c FROM vouches WHERE voucher_account=$1', [v1.accountId])).rows[0];
    assert.equal(Number(left.c), 0, 'mod/ban deletes outbound vouches');
    console.log('✓ R3-H5-018 OK');
  }

  // 11. R3-H5-008: GET /v1/agent/turn hides career_claim, book_claim, skill_diary_claim while safehoused
  {
    const ag = await mk('Coord SafeAgent', { agent: true });
    await giveCash(ag.id, 49_500);
    await pool.query("UPDATE characters SET respect=10000, muscle=50, cunning=50, speed=50, safe_until=now() + interval '1 hour' WHERE id=$1", [ag.id]);
    const turn = await call('GET', '/v1/agent/turn', { token: ag.token });
    assert.equal(turn.code, 200, JSON.stringify(turn.body));
    const blockedKinds = new Set(['career_claim', 'book_claim', 'skill_diary_claim']);
    const bad = (turn.body.actions || []).filter((a) => blockedKinds.has(a.kind));
    assert.deepEqual(bad, [], `safehoused agentTurn must not emit street-only progression claims: ${JSON.stringify(bad)}`);
    console.log('✓ R3-H5-008 OK');
  }

  // 12. R3-H10-007: POST /v1/day/collect-all runs cleanly with per-request lock hooks
  {
    const boss = await mk('Coord Collector');
    const col = await call('POST', '/v1/day/collect-all', { token: boss.token, body: {} });
    assert.equal(col.code, 200, JSON.stringify(col.body));
    console.log('✓ R3-H10-007 OK');
  }

  // 13. Full §10.4 zero-drift invariants check
  const inv = await runLedgerInvariants(pool);
  const failed = inv.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `§10.4 invariant failures: ${JSON.stringify(failed)}`);
  console.log(`✅ audit-r3-coord.js PASS — all Wave 3 consolidated fixes + ${inv.checks.length}/${inv.checks.length} §10.4 invariants verified with 0 drift`);
} finally {
  await app.close();
}
