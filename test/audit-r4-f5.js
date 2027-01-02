import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { PACING, M3, ESTATE, GUNS, levelOf } from '../src/rules.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { allocateEpoch } from '../src/brokers.ts';
import { GALA_ACTIVE_SQL_EXPR, estateBonusesOf, isGalaBuffActive, maxEnergyOf } from '../src/estate.ts';
import { itemEffectPreview } from '../src/economy.ts';
import { logCarCollect } from '../src/collection.ts';
import { postBounty, postFamilyContract, buyoutContract, refundTargetedSabotage } from '../src/social/contracts.ts';
import { retireResident } from '../src/population.ts';
import { register as registerCrewRoutes } from '../src/routes/crew.ts';
import { grantMaterial, mintItem } from '../src/items.ts';
import { DEED_BENEFITS_MIN_LEVEL } from '../src/deedbenefits.ts';
import * as G from '../src/game.ts';

process.env.OMERTA_TEST = '1';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'r4-f5-audit-secret';
process.env.SEARCH_MS = '0';
process.env.SHOOT_CD_MS = '0';
process.env.BLEED_OUT_MS = '0';
process.env.TRAIN_CD_MS = '0';
process.env.PASS_CLAIM_MS = '0';
process.env.GEAR_LOOT_CHANCE = '0';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.inject({ method, url, headers, payload: body });
  let parsed;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

const mk = async (name, {
  respect = PACING.LEVEL_DIVISOR * 25 * 25,
  cash = 0,
  ammo = 0,
  omr = 0,
  agent = false,
  loc = 'docks',
  muscle = 120,
  speed = 120,
  cunning = 120,
} = {}) => {
  const g = await call('POST', '/v1/auth/guest');
  assert.equal(g.code, 200, JSON.stringify(g.body));
  let token = g.body.token;
  if (agent) {
    const ak = await call('POST', '/v1/auth/agent-key', { token });
    assert.equal(ak.code, 200, JSON.stringify(ak.body));
    token = ak.body.token;
  }
  const c = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const row = (await pool.query('SELECT account_id, cash, ammo FROM characters WHERE id=$1', [me.id])).rows[0];
  const baseCash = Number(row.cash || 0);
  const baseAmmo = Number(row.ammo || 0);
  const addCash = Math.max(0, cash - baseCash);
  const addAmmo = Math.max(0, ammo - baseAmmo);
  const topGun = GUNS[GUNS.length - 1].id;
  await pool.query(
    `UPDATE characters
        SET respect=$2, cash=cash+$3, ammo=ammo+$4, energy=100, nerve=100,
            muscle=$5, speed=$6, cunning=$7, loc=$8, gun=$9
      WHERE id=$1`,
    [me.id, respect, addCash, addAmmo, muscle, speed, cunning, loc, topGun],
  );
  await pool.query(
    'INSERT INTO character_guns (character_id, gun_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [me.id, topGun],
  );
  if (addCash > 0) {
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',$4,'crime:pick')",
      [`seed-c-${me.id}-${Date.now()}-${Math.random()}`, me.id, row.account_id, addCash],
    );
  }
  if (addAmmo > 0) {
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'ammo',$4,'ammo:buy')",
      [`seed-a-${me.id}-${Date.now()}-${Math.random()}`, me.id, row.account_id, addAmmo],
    );
  }
  if (omr > 0) {
    await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [row.account_id, omr]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,NULL,$2,'omr',$3,'prize:omr')",
      [`seed-o-${me.id}-${Date.now()}-${Math.random()}`, row.account_id, omr],
    );
  }
  return { id: me.id, accountId: row.account_id, token, name };
};

const know = async (viewer, targetId) => {
  const t = (await pool.query('SELECT id, name, respect, loc, is_npc FROM characters WHERE id=$1', [targetId])).rows[0];
  await pool.query(
    `INSERT INTO player_intel (owner_account, target_character, facts, source, observed_at, learned_at)
     VALUES ($1,$2,$3,'encounter',now(),now())
     ON CONFLICT (owner_account, target_character) DO UPDATE SET facts=EXCLUDED.facts, observed_at=now()`,
    [viewer.accountId, targetId, JSON.stringify({ id: t.id, name: t.name, npc: !!t.is_npc, level: levelOf(Number(t.respect)), loc: t.loc })],
  );
};

try {
  // ── 1. R4-H4-001: bodyguardAbsorbs & pen executeBreak advance last_accrued_at ──
  {
    const attacker = await mk('F5 Shooter', { cash: 100_000, ammo: 10_000, muscle: 500, speed: 500 });
    const victim = await mk('F5 Principal', { cash: 500_000, respect: PACING.LEVEL_DIVISOR * 20 * 20 });
    const guard = await mk('F5 ChapelGuard', { cash: 100_000, respect: PACING.LEVEL_DIVISOR * 20 * 20 });

    // Give guard a Private Chapel (+10% hosp recovery) and make them offer bodyguard service
    await pool.query(
      `INSERT INTO estates (account_id, name, tier, features) VALUES ($1, 'Chapel Manor', 2, 'chapel')
       ON CONFLICT (account_id) DO UPDATE SET tier=2, features='chapel'`,
      [guard.accountId],
    );
    assert.equal((await call('POST', '/v1/bodyguard/offer', { token: guard.token, body: { price: 50_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/bodyguard/hire/${guard.id}`, { token: victim.token, body: {} })).code, 200);

    // Backdate guard's last_accrued_at by 3 hours to simulate an idle guard
    await pool.query("UPDATE characters SET last_accrued_at = now() - interval '3 hours', health = 100 WHERE id=$1", [guard.id]);

    await know(attacker, victim.id);
    assert.equal((await call('POST', `/v1/streets/${victim.id}/search`, { token: attacker.token })).code, 200);
    const shot = await call('POST', `/v1/streets/${victim.id}/fire`, { token: attacker.token, body: { rounds: 5000 } });
    assert.equal(shot.code, 200, JSON.stringify(shot.body));
    assert.equal(shot.body.absorbed, true, 'R4-H4-001: guard absorbed bullet');

    // Guard calls GET /v1/me immediately after absorbing: must NOT instant-heal to 100 or wipe 15m hosp_until
    const gMe = (await call('GET', '/v1/me', { token: guard.token })).body.character;
    assert(Number(gMe.health) < 20, `R4-H4-001: idle guard must retain bullet damage (got health=${gMe.health})`);
    assert(Number(gMe.hospSeconds || 0) > 600, `R4-H4-001: Private Chapel must not wipe 15m hosp_until from pre-hit idle time (got hospSeconds=${gMe.hospSeconds})`);

    // Pen coop breakout failed injury must also advance last_accrued_at for non-leader crewmates
    const leader = await mk('F5 BreakLead', { cash: 100_000 });
    const mate = await mk('F5 BreakMate', { cash: 100_000 });
    await pool.query(
      "UPDATE characters SET jail_until = now() + interval '1 hour', last_accrued_at = now() - interval '2 hours', health = 100 WHERE id IN ($1, $2)",
      [leader.id, mate.id],
    );
    await pool.query("INSERT INTO pen_contraband (character_id, item, qty) VALUES ($1, 'cutkit', 1)", [leader.id]);
    const plan = await call('POST', '/v1/pen/break/plan', { token: leader.token });
    assert.equal(plan.code, 200, JSON.stringify(plan.body));
    assert.equal((await call('POST', `/v1/pen/break/${plan.body.id}/join`, { token: mate.token, body: {} })).code, 200);
    // Re-backdate mate's last_accrued_at right before execution
    await pool.query("UPDATE characters SET last_accrued_at = now() - interval '2 hours', health = 100 WHERE id=$1", [mate.id]);
    const prevBreakP = process.env.PEN_BREAK_P;
    process.env.PEN_BREAK_P = '0';
    try {
      const goRes = await call('POST', `/v1/pen/break/${plan.body.id}/go`, { token: leader.token });
      assert.equal(goRes.code, 200, JSON.stringify(goRes.body));
      assert.equal(goRes.body.escaped, false);
    } finally {
      if (prevBreakP === undefined) delete process.env.PEN_BREAK_P;
      else process.env.PEN_BREAK_P = prevBreakP;
    }
    const mateMe = (await call('GET', '/v1/me', { token: mate.token })).body.character;
    assert(Number(mateMe.health) < 100, `R4-H4-001: failed coop breakout mate must retain injury (got health=${mateMe.health})`);
    console.log('✓ 1. R4-H4-001: bodyguardAbsorbs & executeBreak advance last_accrued_at');
  }

  // ── 2. R4-H4-002: Estate Gala 24h helper & SQL predicate parity ──
  {
    const host = await mk('F5 GalaHost', { cash: 200_000 });
    const crewMate = await mk('F5 GalaCrew', { cash: 200_000 });
    const famMate = await mk('F5 GalaFam', { cash: 200_000 });
    const outsider = await mk('F5 GalaOut', { cash: 200_000 });

    await pool.query(
      `INSERT INTO estates (account_id, name, tier, features, gala_until)
       VALUES ($1, 'Grand Villa', 3, 'ballroom', now() - interval '2 hours')
       ON CONFLICT (account_id) DO UPDATE SET tier=3, gala_until = now() - interval '2 hours'`,
      [host.accountId],
    );
    // 2h after gala_until is still within the 24h buff window (20h past gala_until)
    const cr = await call('POST', '/v1/crew', { token: host.token, body: { name: 'F5 Gala Crew' } });
    assert.equal(cr.code, 200, JSON.stringify(cr.body));
    await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3)', [cr.body.id, crewMate.accountId, crewMate.name]);
    const fg = await call('POST', '/v1/gangs', { token: host.token, body: { name: 'F5 Gala Family', tag: 'F5G' } });
    assert.equal(fg.code, 200, JSON.stringify(fg.body));
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,'soldier')", [fg.body.gangId, famMate.id]);

    for (const [label, p, expected] of [
      ['host', host, true],
      ['crewMate', crewMate, true],
      ['famMate', famMate, true],
      ['outsider', outsider, false],
    ]) {
      assert.equal(await isGalaBuffActive(pool, p.accountId), expected, `R4-H4-002 isGalaBuffActive(${label})`);
      assert.equal((await estateBonusesOf(pool, p.accountId)).galaBuffActive, expected, `R4-H4-002 estateBonusesOf(${label})`);
      const sqlRes = (await pool.query(
        `SELECT $1::text AS cid, ${GALA_ACTIVE_SQL_EXPR} AS gala_active`,
        [p.id, p.accountId],
      )).rows[0];
      assert.equal(Boolean(sqlRes.gala_active), expected, `R4-H4-002 GALA_ACTIVE_SQL_EXPR(${label})`);
    }
    console.log('✓ 2. R4-H4-002: Estate Gala 24h helper & GALA_ACTIVE_SQL_EXPR parity verified');
  }

  // ── 3. R4-H4-003 & R4-H4-010: playerIntelBoard, meetPlayer, sharePlayerIntel, soldiers state gates ──
  {
    const scout = await mk('F5 Scout', { cash: 100_000, loc: 'midtown' });
    const safeTgt = await mk('F5 SafeTgt', { cash: 100_000, loc: 'midtown' });
    const witTgt = await mk('F5 WitTgt', { cash: 100_000, loc: 'midtown' });
    const sleepTgt = await mk('F5 SleepTgt', { cash: 100_000, loc: 'midtown' });
    const openTgt = await mk('F5 OpenTgt', { cash: 100_000, loc: 'midtown' });

    await pool.query("UPDATE characters SET safe_until = now() + interval '1 hour' WHERE id=$1", [safeTgt.id]);
    await pool.query("UPDATE characters SET witpro_until = now() + interval '1 hour' WHERE id=$1", [witTgt.id]);
    await pool.query("UPDATE characters SET sleep_until = now() + interval '1 hour' WHERE id=$1", [sleepTgt.id]);

    const board = (await call('GET', '/v1/streets', { token: scout.token })).body.streets;
    const ids = new Set(board.map((s) => s.id));
    assert(!ids.has(safeTgt.id), 'R4-H4-003: safehoused target hidden from nearby streets');
    assert(!ids.has(witTgt.id), 'R4-H4-003: witpro target hidden from nearby streets');
    assert(!ids.has(sleepTgt.id), 'R4-H4-003: sleeping target hidden from nearby streets');
    assert(ids.has(openTgt.id), 'R4-H4-003: exposed target visible on nearby streets');

    // meetPlayer rejects sheltered targets
    for (const tgt of [safeTgt, witTgt, sleepTgt]) {
      const m = await call('POST', `/v1/streets/${tgt.id}/meet`, { token: scout.token });
      assert.equal(m.code, 400, `R4-H4-003: meetPlayer must reject sheltered ${tgt.name}`);
      assert.equal(m.body.error, 'unavailable');
    }

    // Safehoused caller cannot scout nearby targets, meet, or hire/manage soldiers
    await pool.query("UPDATE characters SET safe_until = now() + interval '1 hour' WHERE id=$1", [scout.id]);
    const safeBoard = (await call('GET', '/v1/streets', { token: scout.token })).body.streets;
    assert(!safeBoard.some((s) => s.id === openTgt.id && s.nearby), 'R4-H4-003: safehoused caller gets no nearby scan');
    assert.equal((await call('POST', `/v1/streets/${openTgt.id}/meet`, { token: scout.token })).body.error, 'safe');
    assert.equal((await call('POST', '/v1/soldiers/hire', { token: scout.token })).body.error, 'safe', 'R4-H4-010: safehoused actor cannot hire soldiers');

    // In-hole prisoner cannot share intel
    await pool.query("UPDATE characters SET safe_until = NULL, jail_until = now() + interval '1 hour', hole_until = now() + interval '30 minutes' WHERE id=$1", [scout.id]);
    const sh = await call('POST', `/v1/intel/share/${openTgt.id}`, { token: scout.token, body: { targetId: safeTgt.id } });
    assert.equal(sh.code, 400);
    assert.equal(sh.body.error, 'hole', 'R4-H4-010: in-hole prisoner cannot share player intel');
    console.log('✓ 3. R4-H4-003 & R4-H4-010: streets/meet shelter privacy + soldiers/intel actor gates');
  }

  // ── 4. R4-H4-004 & R4-H9-005: prelockedCharIds fail-closed contention in postBounty, postFamilyContract, buyoutContract, refundTargetedSabotage ──
  {
    const target = await mk('F5 LockMark', { cash: 500_000 });
    const posterA = await mk('F5 PosterA', { cash: 500_000 });
    const posterB = await mk('F5 PosterB', { cash: 500_000 });
    const fg = await call('POST', '/v1/gangs', { token: posterB.token, body: { name: 'F5 Lock Fam', tag: 'F5L' } });
    assert.equal(fg.code, 200);
    await pool.query('UPDATE gangs SET treasury = treasury + 500000 WHERE id=$1', [fg.body.gangId]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,NULL,$2,'cash',-500000,'gang:tribute')",
      [`seed-gt-${fg.body.gangId}`, posterB.accountId],
    );

    // Post bounty from posterA and expire it to exercise refund-on-repost contention check
    assert.equal((await call('POST', `/v1/streets/${target.id}/bounty`, { token: posterA.token, body: { amount: 25_000, kind: 'kill' } })).code, 200);
    await pool.query("UPDATE bounties SET expires_at = now() - interval '1 minute' WHERE target_character=$1 AND kind='kill'", [target.id]);

    // Passing stale prelockedCharIds (missing posterA) into postBounty must fail closed with contention
    await assert.rejects(
      () => G.withCharacter(pool, posterB.accountId, (ch, client, h) =>
        postBounty(ch, target.id, 25_000, client, h, { kind: 'kill', prelockedCharIds: new Set([posterB.id]) })),
      (e) => e?.code === 'contention',
      'R4-H4-004: postBounty rejects un-prelocked contributor with contention',
    );

    // Same for postFamilyContract
    await assert.rejects(
      () => G.withCharacter(pool, posterB.accountId, (ch, client, h) =>
        postFamilyContract(ch, target.id, 25_000, client, h, { kind: 'kill', prelockedCharIds: new Set([posterB.id]) })),
      (e) => e?.code === 'contention',
      'R4-H4-004: postFamilyContract rejects un-prelocked contributor with contention',
    );

    // Restore live expiry and test buyoutContract with stale prelockedCharIds
    await pool.query("UPDATE bounties SET expires_at = now() + interval '1 hour' WHERE target_character=$1 AND kind='kill'", [target.id]);
    await assert.rejects(
      () => G.withCharacter(pool, target.accountId, (ch, client, h) =>
        buyoutContract(ch, 'kill', client, h, { prelockedCharIds: new Set([target.id]) })),
      (e) => e?.code === 'contention',
      'R4-H4-004: buyoutContract rejects un-prelocked contributor with contention',
    );

    // Route-level buyout with full prelock succeeds
    const buyOk = await call('POST', '/v1/contracts/kill/buyout', { token: target.token });
    assert.equal(buyOk.code, 200, JSON.stringify(buyOk.body));

    // refundTargetedSabotage with stale prelockedCharIds / prelockedGangIds fails closed with contention
    const bizRes = await call('POST', '/v1/business/laundromat/buy', { token: target.token });
    assert.equal(bizRes.code, 200, JSON.stringify(bizRes.body));
    const sabRes = await call('POST', '/v1/contracts/sabotage', {
      token: posterA.token,
      body: { targetKind: 'front', targetId: bizRes.body.id, reward: 30_000 },
    });
    assert.equal(sabRes.code, 200, JSON.stringify(sabRes.body));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assert.rejects(
        () => refundTargetedSabotage(client, 'front', bizRes.body.id, {
          prelockedCharIds: new Set([target.id]),
          prelockedGangIds: new Set(),
        }),
        (e) => e?.code === 'contention',
        'R4-H9-005: refundTargetedSabotage rejects un-prelocked poster with contention',
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    // Cancel the sabotage cleanly so inventory stays tidy
    assert.equal((await call('POST', `/v1/contracts/sabotage/${sabRes.body.id}/cancel`, { token: posterA.token })).code, 200);
    console.log('✓ 4. R4-H4-004 & R4-H9-005: bounty & sabotage fail-closed prelock contention');
  }

  // ── 5. R4-H4-005: brokers.allocateEpoch excludes banned accounts ──
  {
    const honest = await mk('F5 BrokerHonest', { cash: 50_000 });
    const banned = await mk('F5 BrokerBanned', { cash: 50_000 });
    const day = 12345;
    for (const p of [honest, banned]) {
      for (const tag of ['crime', 'deal', 'heist']) {
        await pool.query(
          'INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1,$2,$3,50) ON CONFLICT (account_id, day, tag) DO UPDATE SET n=50',
          [p.accountId, day, tag],
        );
      }
    }
    await pool.query("UPDATE accounts SET status='banned' WHERE id=$1", [banned.accountId]);
    const ep = await allocateEpoch(pool, { endDay: day, days: 1 });
    const weights = (await pool.query('SELECT account_id FROM broker_weights WHERE epoch_id=$1', [ep.epochId])).rows.map((r) => r.account_id);
    assert(weights.includes(honest.accountId), 'R4-H4-005: honest account included in broker epoch');
    assert(!weights.includes(banned.accountId), 'R4-H4-005: banned account excluded from broker epoch');
    console.log('✓ 5. R4-H4-005: brokers.allocateEpoch excludes banned accounts');
  }

  // ── 6. R4-H4-006: unmaskVendetta records player_intel and hides sheltered patronDistrict ──
  {
    const heir = await mk('F5 Avenger', { cash: 100_000, loc: 'docks' });
    const patron = await mk('F5 Patron', { cash: 100_000, loc: 'uptown' });
    await pool.query(
      `INSERT INTO vendettas (avenger_account, target_account, sworn, expires_at, kills, concealed)
       VALUES ($1,$2,'Old Boss', now() + interval '3 days', 1, true)`,
      [heir.accountId, patron.accountId],
    );
    // Shelter patron in safehouse before unmasking
    await pool.query("UPDATE characters SET safe_until = now() + interval '1 hour' WHERE id=$1", [patron.id]);
    const un = await call('POST', '/v1/dynasty/vendetta/unmask', { token: heir.token, body: {} });
    assert.equal(un.code, 200, JSON.stringify(un.body));
    assert.equal(un.body.patronCharacterId, patron.id);
    assert.equal(un.body.patronDistrict, null, 'R4-H4-006: sheltered patronDistrict must not leak');

    // Intel row WAS recorded so bounty/search no longer throws unknown_player
    const intelRow = (await pool.query(
      'SELECT facts, source FROM player_intel WHERE owner_account=$1 AND target_character=$2',
      [heir.accountId, patron.id],
    )).rows[0];
    assert(intelRow, 'R4-H4-006: unmaskVendetta recorded player_intel');
    assert.equal(intelRow.source, 'vendetta');
    assert.equal(intelRow.facts.loc, undefined, 'R4-H4-006: sheltered patron intel has no loc');

    // Unmasking allows search without unknown_player
    await pool.query('UPDATE characters SET safe_until = NULL WHERE id=$1', [patron.id]);
    const sRes = await call('POST', `/v1/streets/${patron.id}/search`, { token: heir.token });
    assert.equal(sRes.code, 200, `R4-H4-006: revenge search succeeds after unmask (${JSON.stringify(sRes.body)})`);
    console.log('✓ 6. R4-H4-006: unmaskVendetta records player_intel and protects sheltered patronDistrict');
  }

  // ── 7. R4-H4-007: sackEmpire resets torch/refuse_protection and refunds open sabotage_contracts ──
  {
    const killer = await mk('F5 Sacker', { cash: 300_000, ammo: 10_000, muscle: 500, speed: 500 });
    const victim = await mk('F5 FrontVic', { cash: 500_000, respect: PACING.LEVEL_DIVISOR * 20 * 20, muscle: 1, speed: 1 });
    const biz = await call('POST', '/v1/business/laundromat/buy', { token: victim.token });
    assert.equal(biz.code, 200, JSON.stringify(biz.body));
    await pool.query(
      "UPDATE businesses SET torched_until = now() + interval '4 hours', torch_shield_until = now() + interval '4 hours', refuse_protection = true WHERE id=$1",
      [biz.body.id],
    );
    const sab = await call('POST', '/v1/contracts/sabotage', {
      token: killer.token,
      body: { targetKind: 'front', targetId: biz.body.id, reward: 40_000 },
    });
    assert.equal(sab.code, 200, JSON.stringify(sab.body));
    const killerCashPre = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [killer.id])).rows[0].cash);

    await know(killer, victim.id);
    assert.equal((await call('POST', `/v1/streets/${victim.id}/search`, { token: killer.token })).code, 200);
    const kRes = await call('POST', `/v1/streets/${victim.id}/fire`, { token: killer.token, body: { rounds: 5000 } });
    assert.equal(kRes.code, 200, JSON.stringify(kRes.body));
    assert.equal(kRes.body.kill, true);
    assert.equal(kRes.body.empireLoot?.kind, 'laundromat', 'R4-H4-007: killer seized laundromat');

    const bizAfter = (await pool.query(
      'SELECT character_id, torched_until, torch_shield_until, refuse_protection FROM businesses WHERE id=$1',
      [biz.body.id],
    )).rows[0];
    assert.equal(bizAfter.character_id, killer.id);
    assert.equal(bizAfter.torched_until, null, 'R4-H4-007: torched_until cleared on capture');
    assert.equal(bizAfter.torch_shield_until, null, 'R4-H4-007: torch_shield_until cleared on capture');
    assert.equal(bizAfter.refuse_protection, false, 'R4-H4-007: refuse_protection cleared on capture');

    const sabAfter = (await pool.query('SELECT status FROM sabotage_contracts WHERE id=$1', [sab.body.id])).rows[0];
    assert.equal(sabAfter.status, 'cancelled', 'R4-H4-007: open sabotage on captured front refunded/cancelled');
    const killerCashPost = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [killer.id])).rows[0].cash);
    assert(killerCashPost >= killerCashPre + 40_000, 'R4-H4-007: killer credited refunded sabotage escrow in-memory');
    console.log('✓ 7. R4-H4-007: sackEmpire resets torch/refuse_protection and refunds sabotage_contracts');
  }

  // ── 8. R4-H4-008: Leaving [AI CREW] with another human promotes human over house_agent bot ──
  {
    const founder = await mk('F5 AiFounder', { cash: 50_000 });
    const human2 = await mk('F5 AiHuman2', { cash: 50_000 });
    const bot = await mk('F5 HouseBot', { cash: 10_000, agent: true });
    await pool.query(
      "UPDATE accounts SET auth_provider='agent', auth_subject=$2 WHERE id=$1",
      [bot.accountId, `house_agent:${bot.accountId}`],
    );
    const aiCrew = await call('POST', '/v1/crew/ai-starter', { token: founder.token });
    assert.equal(aiCrew.code, 200, JSON.stringify(aiCrew.body));
    // Ensure house bot joined at T0 earlier than human2
    await pool.query(
      "UPDATE crew_members SET joined_at = now() - interval '1 hour' WHERE crew_id=$1 AND account_id=$2",
      [aiCrew.body.id, bot.accountId],
    );
    await pool.query(
      'INSERT INTO crew_members (crew_id, account_id, name, joined_at) VALUES ($1,$2,$3,now())',
      [aiCrew.body.id, human2.accountId, human2.name],
    );
    assert.equal((await call('POST', '/v1/crew/leave', { token: founder.token })).code, 200);
    const crewRow = (await pool.query('SELECT leader_account FROM crews WHERE id=$1', [aiCrew.body.id])).rows[0];
    assert.equal(crewRow.leader_account, human2.accountId, 'R4-H4-008: human member promoted ahead of house_agent bot');
    console.log('✓ 8. R4-H4-008: [AI CREW] leadership passes to human member over house_agent bot');
  }

  // ── 9. R4-H4-009: Estate Butler +2 energyCapBonus in pass, skills, economy ──
  {
    const butlerOwner = await mk('F5 ButlerBoss', { cash: 100_000, respect: PACING.LEVEL_DIVISOR * 25 * 25 });
    await pool.query(
      `INSERT INTO estates (account_id, name, tier, features, staff_paid_at)
       VALUES ($1, 'Butler Villa', 2, '', now())
       ON CONFLICT (account_id) DO UPDATE SET tier=2, staff_paid_at=now()`,
      [butlerOwner.accountId],
    );
    await pool.query(
      "INSERT INTO estate_staff (account_id, staff_id, hired_at) VALUES ($1, 'butler', now()) ON CONFLICT DO NOTHING",
      [butlerOwner.accountId],
    );
    // Activate Season Pass & set to tier 2 (index 1, which awards full tank energy)
    const meWithButler = (await call('GET', '/v1/me', { token: butlerOwner.token })).body.character;
    const expectedMaxE = Number(meWithButler.maxEnergy);
    const baseMaxE = maxEnergyOf({ respect: PACING.LEVEL_DIVISOR * 25 * 25 }, {}, { assets: [], disciplines: {} });
    assert.equal(expectedMaxE, baseMaxE + 2, 'R4-H4-009: view maxEnergy includes +2 butler bonus');

    // itemEffectPreview honors +2 butler bonus
    await pool.query("INSERT INTO character_items (character_id, item_id, qty) VALUES ($1, 'espresso', 2) ON CONFLICT (character_id, item_id) DO UPDATE SET qty=2", [butlerOwner.id]);
    await pool.query('UPDATE characters SET energy = $2 WHERE id=$1', [butlerOwner.id, expectedMaxE - 1]);
    const useRes = await call('POST', '/v1/items/espresso/use', { token: butlerOwner.token });
    assert.equal(useRes.code, 200, JSON.stringify(useRes.body));
    assert.equal(Number(useRes.body.character.energy), expectedMaxE, 'R4-H4-009: energy consumable refills up to baseCap + 2');

    // skills.useActive ('adrenaline') honors +2 butler bonus
    await pool.query("INSERT INTO character_skills (character_id, skill_id) VALUES ($1, 'made_man') ON CONFLICT DO NOTHING", [butlerOwner.id]);
    await pool.query('UPDATE characters SET energy = 0, active_at = NULL WHERE id=$1', [butlerOwner.id]);
    const actRes = await call('POST', '/v1/skills/active/adrenaline', { token: butlerOwner.token });
    assert.equal(actRes.code, 200, JSON.stringify(actRes.body));
    assert.equal(Number(actRes.body.energy), expectedMaxE, 'R4-H4-009: skills.useActive refills up to baseCap + 2');

    // claimPass energy tier honors +2 butler bonus (find first PASS.TRACK tier with reward.energy)
    const { PASS } = await import('../src/rules.ts');
    const energyIdx = PASS.TRACK.findIndex((t) => t.reward?.energy);
    assert(energyIdx >= 0, 'PASS.TRACK has an energy tier');
    await pool.query(
      "UPDATE account_persistent SET pass_until = now() + interval '10 days', pass_tier = $2, pass_at = NULL WHERE account_id=$1",
      [butlerOwner.accountId, energyIdx],
    );
    await pool.query('UPDATE characters SET energy = 0 WHERE id=$1', [butlerOwner.id]);
    const passRes = await call('POST', '/v1/pass/claim', { token: butlerOwner.token });
    assert.equal(passRes.code, 200, JSON.stringify(passRes.body));
    assert.equal(Number(passRes.body.granted.energy), expectedMaxE, 'R4-H4-009: claimPass refills up to baseCap + 2');

    // Pure preview check
    const prev = itemEffectPreview(
      { respect: PACING.LEVEL_DIVISOR * 25 * 25, health: 100, energy: expectedMaxE - 1, nerve: 10, heat: 0, jail_until: null },
      'espresso',
      { items: { espresso: 1 }, assets: [], disciplines: {}, estateBonuses: { energyCapBonus: 2 } },
      {},
    );
    assert.equal(prev.caps.energy, baseMaxE + 2);
    console.log('✓ 9. R4-H4-009: Estate Butler +2 energyCapBonus honored in pass, skills, economy');
  }

  // ── 10. R4-H4-012 & R4-H10-010 & R4-H10-012: Strict input validation + gear loadout alias ──
  {
    const val = await mk('F5 Validator', { cash: 100_000 });
    const rival = await mk('F5 ValRival', { cash: 100_000 });
    await pool.query(
      "INSERT INTO vendettas (avenger_account, target_account, sworn, expires_at, kills, concealed) VALUES ($1,$2,'Test', now() + interval '2 days', 1, false)",
      [val.accountId, rival.accountId],
    );

    // R4-H4-012: regimen rejects boolean/array/float reps
    for (const badReps of [true, [2], 1.5, '2.5']) {
      const r = await call('POST', '/v1/regimen/conditioning', { token: val.token, body: { reps: badReps } });
      assert.equal(r.code, 400, `R4-H4-012: regimen rejects reps=${JSON.stringify(badReps)}`);
      assert.equal(r.body.error, 'bad_reps');
    }
    // R4-H4-012: proposePeace rejects float/array/boolean tributeCash
    for (const badTrib of [5000.99, [5000], true, '5000.5']) {
      const r = await call('POST', `/v1/feud/${rival.id}/peace`, { token: val.token, body: { tributeCash: badTrib } });
      assert.equal(r.code, 400, `R4-H4-012: proposePeace rejects tributeCash=${JSON.stringify(badTrib)}`);
      assert.equal(r.body.error, 'amount');
    }

    // R4-H10-010: strict boolean parsing on crew/recruiting, crew/autoinvite, pen/break/:id/join recruitNpc
    assert.equal((await call('POST', '/v1/crew', { token: val.token, body: { name: 'F5 Bool Crew' } })).code, 200);
    for (const badBool of ['false', 'true', 1, 0, {}]) {
      const r1 = await call('POST', '/v1/crew/recruiting', { token: val.token, body: { on: badBool } });
      assert.equal(r1.code, 400, `R4-H10-010: crew/recruiting rejects ${JSON.stringify(badBool)}`);
      assert.equal(r1.body.error, 'bad_request');
      const r2 = await call('POST', '/v1/crew/autoinvite', { token: val.token, body: { on: badBool } });
      assert.equal(r2.code, 400, `R4-H10-010: crew/autoinvite rejects ${JSON.stringify(badBool)}`);
      assert.equal(r2.body.error, 'bad_request');
    }
    assert.equal((await call('POST', '/v1/crew/recruiting', { token: val.token, body: { on: true } })).code, 200);
    assert.equal((await call('POST', '/v1/crew/autoinvite', { token: val.token, body: { on: false } })).code, 200);

    await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour' WHERE id=$1", [val.id]);
    await pool.query("INSERT INTO pen_contraband (character_id, item, qty) VALUES ($1, 'cutkit', 1)", [val.id]);
    const pb = await call('POST', '/v1/pen/break/plan', { token: val.token });
    assert.equal(pb.code, 200);
    const badNpc = await call('POST', `/v1/pen/break/${pb.body.id}/join`, { token: val.token, body: { recruitNpc: 'false' } });
    assert.equal(badNpc.code, 400);
    assert.equal(badNpc.body.error, 'bad_request', 'R4-H10-010: pen break join rejects string recruitNpc');
    await pool.query('UPDATE characters SET jail_until = NULL WHERE id=$1', [val.id]);

    // R4-H10-012: POST /v1/gear/loadout forwards req.body.loadout alias
    const { MARKET } = await import('../src/rules.ts');
    const gearId = MARKET[0].id;
    await pool.query('INSERT INTO account_gear (account_id, gear_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [val.accountId, gearId]);
    const gl = await call('POST', '/v1/gear/loadout', { token: val.token, body: { loadout: [gearId] } });
    assert.equal(gl.code, 200, `R4-H10-012: loadout alias accepted (${JSON.stringify(gl.body)})`);
    assert.deepEqual(gl.body.loadout, [gearId]);
    console.log('✓ 10. R4-H4-012, R4-H10-010 & R4-H10-012: strict int/bool parsing + gear loadout alias');
  }

  // ── 11. R4-H7-002 & R4-H7-004: Cross-cohort PvP kill loot burn/suppression + cross-cohort feud peace ──
  {
    const humanDon = await mk('F5 HumanDon', { cash: 100_000, ammo: 10_000, omr: 500, muscle: 500, speed: 500 });
    const agentLoot = await mk('F5 AgentLoot', { cash: 1_000_000, omr: 400, agent: true, muscle: 1, speed: 1, respect: PACING.LEVEL_DIVISOR * 25 * 25 });
    const humanBeforeCash = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [humanDon.id])).rows[0].cash);
    const humanBeforeOmr = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [humanDon.accountId])).rows[0].omr);
    const taxBefore = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);

    await know(humanDon, agentLoot.id);
    assert.equal((await call('POST', `/v1/streets/${agentLoot.id}/search`, { token: humanDon.token })).code, 200);
    const kCross = await call('POST', `/v1/streets/${agentLoot.id}/fire`, { token: humanDon.token, body: { rounds: 5000 } });
    assert.equal(kCross.code, 200, JSON.stringify(kCross.body));
    assert.equal(kCross.body.kill, true, 'R4-H7-002: Human->Agent PvP combat remains enabled');
    assert.equal(kCross.body.crossCohort, true);
    assert.equal(kCross.body.omrLoot, 0, 'R4-H7-002: killer gets 0 cross-cohort $OMR loot');
    assert(kCross.body.omrLootBurned > 0, 'R4-H7-002: victim cross-cohort $OMR burned to death:duty');
    assert.equal(kCross.body.loot, 0, 'R4-H7-002: killer gets 0 cross-cohort cash loot');
    assert(kCross.body.lootTaxed > 0, 'R4-H7-002: cross-cohort cash loot routed to street_tax');
    assert.equal(kCross.body.hitman.repGain, 0, 'R4-H7-002: cross-cohort kill yields 0 hitman_rep');
    assert.equal(kCross.body.hotLootDrop, undefined, 'R4-H7-002: cross-cohort kill yields no Hot Loot drop');

    const humanAfter = (await pool.query('SELECT cash, season_kills FROM characters WHERE id=$1', [humanDon.id])).rows[0];
    const humanAcctAfter = (await pool.query('SELECT omr, hitman_rep, kills FROM account_persistent WHERE account_id=$1', [humanDon.accountId])).rows[0];
    const taxAfter = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
    assert.equal(Number(humanAfter.cash), humanBeforeCash, 'R4-H7-002: human cash did not receive agent cash');
    assert.equal(Number(humanAcctAfter.omr), humanBeforeOmr, 'R4-H7-002: human OMR did not receive agent OMR');
    assert.equal(Number(humanAfter.season_kills), 0, 'R4-H7-002: season_kills suppressed cross-cohort');
    assert.equal(Number(humanAcctAfter.hitman_rep), 0, 'R4-H7-002: hitman_rep suppressed cross-cohort');
    assert.equal(Number(humanAcctAfter.kills), 0, 'R4-H7-002: kills suppressed cross-cohort');
    assert.equal(taxAfter, taxBefore + kCross.body.lootTaxed, 'R4-H7-002: cross-cohort cash loot routed into street_tax');

    // R4-H7-004: Cross-cohort feud peace blocks non-zero tributeCash but permits $0 peace treaty
    const agentHeirId = kCross.body.estate.heirId;
    await pool.query('UPDATE characters SET cash = cash + 100000 WHERE id=$1', [agentHeirId]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',100000,'crime:pick')",
      [`seed-peace-${agentHeirId}`, agentHeirId, agentLoot.accountId],
    );
    const badPeace = await call('POST', `/v1/feud/${humanDon.id}/peace`, { token: agentLoot.token, body: { tributeCash: 50_000 } });
    assert.equal(badPeace.code, 400);
    assert.equal(badPeace.body.error, 'agent_market', 'R4-H7-004: cross-cohort non-zero blood-money rejected');

    const zeroPeace = await call('POST', `/v1/feud/${humanDon.id}/peace`, { token: agentLoot.token, body: { tributeCash: 0 } });
    assert.equal(zeroPeace.code, 200, `R4-H7-004: $0 cross-cohort peace proposal allowed (${JSON.stringify(zeroPeace.body)})`);
    const accPeace = await call('POST', `/v1/feud/${agentHeirId}/peace/accept`, { token: humanDon.token, body: { expectedTributeCash: 0 } });
    assert.equal(accPeace.code, 200, `R4-H7-004: $0 cross-cohort peace acceptance allowed (${JSON.stringify(accPeace.body)})`);
    console.log('✓ 11. R4-H7-002 & R4-H7-004: cross-cohort PvP burn/suppression + $0-only cross-cohort peace');
  }

  // ── 12. R4-H7-003: runEstate cancels open wg_market_listings & wg_tool_listings and restores account custody ──
  {
    const killer = await mk('F5 WgKiller', { cash: 100_000, ammo: 10_000, muscle: 500, speed: 500 });
    const seller = await mk('F5 WgSeller', { cash: 100_000, muscle: 1, speed: 1, respect: PACING.LEVEL_DIVISOR * 20 * 20 });
    const buyer = await mk('F5 WgBuyer', { cash: 1_000_000 });

    // Grant WG material and precision lock tool to seller account, then list both on WG market
    await grantMaterial(pool, { scope: 'account', id: seller.accountId }, 'material:hardened_steel', 5);
    const matList = await call('POST', '/v1/market/wg/list', {
      token: seller.token,
      body: { templateId: 'material:hardened_steel', qty: 5, price: 200_000 },
    });
    assert.equal(matList.code, 200, JSON.stringify(matList.body));

    const mintedTool = await mintItem(
      pool,
      { scope: 'account', id: seller.accountId },
      'item:precision_lock_tool',
      { initialDurability: 100 },
    );
    const toolId = mintedTool.id;
    const toolList = await call('POST', '/v1/market/wg/tools/list', {
      token: seller.token,
      body: { itemId: toolId, price: 150_000 },
    });
    assert.equal(toolList.code, 200, JSON.stringify(toolList.body));

    // Kill seller via PvP -> runEstate must cancel both WG listings and restore account items
    await know(killer, seller.id);
    assert.equal((await call('POST', `/v1/streets/${seller.id}/search`, { token: killer.token })).code, 200);
    const kRes = await call('POST', `/v1/streets/${seller.id}/fire`, { token: killer.token, body: { rounds: 5000 } });
    assert.equal(kRes.code, 200, JSON.stringify(kRes.body));
    assert.equal(kRes.body.kill, true);

    const matRow = (await pool.query('SELECT status FROM wg_market_listings WHERE id=$1', [matList.body.id])).rows[0];
    assert.equal(matRow.status, 'cancelled', 'R4-H7-003: open wg_market_listings cancelled at death');
    const toolRow = (await pool.query('SELECT status FROM wg_tool_listings WHERE id=$1', [toolList.body.id])).rows[0];
    assert.equal(toolRow.status, 'cancelled', 'R4-H7-003: open wg_tool_listings cancelled at death');

    // Account custody restored (persistence preserved, zero drift)
    const matStack = (await pool.query(
      "SELECT quantity FROM item_stacks WHERE owner_scope='account' AND owner_id=$1 AND template_id='material:hardened_steel'",
      [seller.accountId],
    )).rows[0];
    assert.equal(Number(matStack?.quantity || 0), 5, 'R4-H7-003: escrowed WG materials returned to account custody');
    const toolInst = (await pool.query('SELECT owner_scope, owner_id, state FROM item_instances WHERE id=$1', [toolId])).rows[0];
    assert.equal(toolInst.owner_scope, 'account');
    assert.equal(toolInst.owner_id, seller.accountId);
    assert.equal(toolInst.state, 'active', 'R4-H7-003: escrowed WG tool returned to account custody');

    // Buyer can no longer buy the pre-death listing to funnel cash to Gen-2 heir
    const buyMat = await call('POST', `/v1/market/wg/${matList.body.id}/buy`, { token: buyer.token });
    assert.equal(buyMat.code, 400);
    assert.equal(buyMat.body.error, 'no_listing');
    const buyTool = await call('POST', `/v1/market/wg/tools/${toolList.body.id}/buy`, { token: buyer.token });
    assert.equal(buyTool.code, 400);
    assert.equal(buyTool.body.error, 'no_listing');

    // Gen-2 heir cannot immediately re-list WG materials/tools (bloodline.died_at 24h lockout enforced by market.ts)
    const relistMat = await call('POST', '/v1/market/wg/list', {
      token: seller.token,
      body: { templateId: 'material:hardened_steel', qty: 5, price: 200_000 },
    });
    assert.equal(relistMat.code, 400);
    assert.equal(relistMat.body.error, 'heir_cooldown', 'R4-H7-003: Gen-2 heir locked out of WG material sale for 24h');
    const relistTool = await call('POST', '/v1/market/wg/tools/list', {
      token: seller.token,
      body: { itemId: toolId, price: 150_000 },
    });
    assert.equal(relistTool.code, 400);
    assert.equal(relistTool.body.error, 'heir_cooldown', 'R4-H7-003: Gen-2 heir locked out of WG tool sale for 24h');
    console.log('✓ 12. R4-H7-003: runEstate cancels open WG material/tool listings & restores account custody');
  }

  // ── 13. R4-H7-016: Heir respawn preserves daily Sleep Window & rolling Safehouse cap ──
  {
    const killer = await mk('F5 ShKiller', { cash: 100_000, ammo: 10_000, muscle: 500, speed: 500 });
    const victim = await mk('F5 ShVictim', { cash: 200_000, muscle: 1, speed: 1, respect: PACING.LEVEL_DIVISOR * 20 * 20 });

    // Gen-1 uses Sleep Window (consumes 8h of 12h cap + daily sleep claim)
    const sl1 = await call('POST', '/v1/streets/sleep', { token: victim.token });
    assert.equal(sl1.code, 200, JSON.stringify(sl1.body));
    // Exhaust remaining safehouse cap on Gen-1 directly + clear sleep_until so killer can kill Gen-1
    await pool.query(
      'UPDATE characters SET sleep_until = NULL, safehouse_used = $2, safehouse_at = now() WHERE id=$1',
      [victim.id, M3.SAFEHOUSE_DAILY_CAP_MS],
    );
    await know(killer, victim.id);
    assert.equal((await call('POST', `/v1/streets/${victim.id}/search`, { token: killer.token })).code, 200);
    const kRes = await call('POST', `/v1/streets/${victim.id}/fire`, { token: killer.token, body: { rounds: 5000 } });
    assert.equal(kRes.code, 200);
    assert.equal(kRes.body.kill, true);

    const heirId = kRes.body.estate.heirId;
    await pool.query('UPDATE characters SET cash = cash + 100000 WHERE id=$1', [heirId]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',100000,'crime:pick')",
      [`seed-sh-${heirId}`, heirId, victim.accountId],
    );

    // Gen-2 on same UTC day must be blocked on BOTH safehouse (safe_cap) and sleep (safe_cap or used)
    const sh2 = await call('POST', '/v1/safehouse', { token: victim.token });
    assert.equal(sh2.code, 400);
    assert.equal(sh2.body.error, 'safe_cap', 'R4-H7-016: Gen-2 heir inherits exhausted safehouse cap');

    // Even if safehouse cap were empty, Gen-2 still cannot reuse daily Sleep Window on same UTC day
    await pool.query('UPDATE characters SET safehouse_used = 0, safehouse_at = NULL WHERE id=$1', [heirId]);
    const sl2 = await call('POST', '/v1/streets/sleep', { token: victim.token });
    assert.equal(sl2.code, 400);
    assert.equal(sl2.body.error, 'used', 'R4-H7-016: Gen-2 heir cannot reuse daily Sleep Window');
    console.log('✓ 13. R4-H7-016: heir preserves daily Sleep Window & rolling Safehouse cap across death');
  }

  // ── 14. R4-H7-020: witproActive rejected in startSearch, postBounty, and postFamilyContract ──
  {
    const hunter = await mk('F5 WitHunter', { cash: 300_000 });
    const mark = await mk('F5 WitMark', { cash: 100_000 });
    const fg = await call('POST', '/v1/gangs', { token: hunter.token, body: { name: 'F5 Wit Fam', tag: 'F5W' } });
    assert.equal(fg.code, 200);
    await pool.query('UPDATE gangs SET treasury = treasury + 200000 WHERE id=$1', [fg.body.gangId]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,NULL,$2,'cash',-200000,'gang:tribute')",
      [`seed-wt-${fg.body.gangId}`, hunter.accountId],
    );

    await know(hunter, mark.id);
    await pool.query("UPDATE characters SET witpro_until = now() + interval '1 hour' WHERE id=$1", [mark.id]);

    assert.equal((await call('POST', `/v1/streets/${mark.id}/search`, { token: hunter.token })).body.error, 'witpro', 'R4-H7-020: startSearch blocks witpro target');
    assert.equal((await call('POST', `/v1/streets/${mark.id}/bounty`, { token: hunter.token, body: { amount: 25_000, kind: 'kill' } })).body.error, 'witpro', 'R4-H7-020: postBounty blocks witpro target');
    assert.equal((await call('POST', `/v1/gangs/contract/${mark.id}`, { token: hunter.token, body: { amount: 25_000, kind: 'kill' } })).body.error, 'witpro', 'R4-H7-020: postFamilyContract blocks witpro target');
    console.log('✓ 14. R4-H7-020: startSearch, postBounty, and postFamilyContract reject witpro targets');
  }

  // ── 15. R4-H3-001: NPC-family mole-underboss guards on contracts.ts ──
  {
    const mole = await mk('F5 MoleUB', { cash: 100_000 });
    const mark = await mk('F5 MoleMark', { cash: 500_000 });
    const npcBoss = await mk('F5 NpcBoss', { cash: 50_000 });
    await pool.query('UPDATE characters SET is_npc = true WHERE id=$1', [npcBoss.id]);
    const npcGangId = `npc-gang-f5-${Date.now()}`;
    await pool.query(
      "INSERT INTO gangs (id, name, tag, treasury, npc_flag) VALUES ($1, 'NPC Syndicate', 'NPCS', 500000, true)",
      [npcGangId],
    );
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,NULL,$2,'cash',-500000,'gang:tribute')",
      [`seed-npcg-${npcGangId}`, npcBoss.accountId],
    );
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,'boss'), ($1,$3,'underboss')", [npcGangId, npcBoss.id, mole.id]);

    // postFamilyContract blocked
    const pfc = await call('POST', `/v1/gangs/contract/${mark.id}`, { token: mole.token, body: { amount: 25_000, kind: 'kill' } });
    assert.equal(pfc.code, 400);
    assert.equal(pfc.body.error, 'npc', 'R4-H3-001: mole underboss blocked from postFamilyContract');

    // cancelFamilyContract blocked
    const cfc = await call('POST', `/v1/gangs/contract/${mark.id}/kill/cancel`, { token: mole.token });
    assert.equal(cfc.code, 400);
    assert.equal(cfc.body.error, 'npc', 'R4-H3-001: mole underboss blocked from cancelFamilyContract');

    // postSabotageContract (fromTreasury: true) blocked
    const biz = await call('POST', '/v1/business/laundromat/buy', { token: mark.token });
    assert.equal(biz.code, 200);
    const psab = await call('POST', '/v1/contracts/sabotage', {
      token: mole.token,
      body: { targetKind: 'front', targetId: biz.body.id, reward: 30_000, fromTreasury: true },
    });
    assert.equal(psab.code, 400);
    assert.equal(psab.body.error, 'npc', 'R4-H3-001: mole underboss blocked from postSabotageContract fromTreasury');

    // cancelSabotageContract on an NPC-gang-posted sabotage blocked
    const sabId = `sab-npc-f5-${Date.now()}`;
    await pool.query(
      `INSERT INTO sabotage_contracts (id, poster_character, poster_gang, target_kind, target_id, district, reward, status, expires_at)
       VALUES ($1, NULL, $2, 'front', $3, 'docks', 30000, 'open', now() + interval '1 day')`,
      [sabId, npcGangId, biz.body.id],
    );
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason, counterparty) VALUES ($1,NULL,NULL,'cash',-30000,'sabotage:gang:post',$2)",
      [`seed-nsab-${sabId}`, sabId],
    );
    await pool.query('UPDATE gangs SET treasury = treasury - 30000 WHERE id=$1', [npcGangId]);
    const csab = await call('POST', `/v1/contracts/sabotage/${sabId}/cancel`, { token: mole.token });
    assert.equal(csab.code, 400);
    assert.equal(csab.body.error, 'npc', 'R4-H3-001: mole underboss blocked from cancelSabotageContract');
    console.log('✓ 15. R4-H3-001: NPC-family mole-underboss guards on all 4 contracts.ts handlers');
  }

  // ── 16. R4-H9-004: population.retireResident pre-locks account_persistent before loans & returns OMR cleanly ──
  {
    const npcLender = await mk('F5 NpcLender', { cash: 50_000 });
    const borrower = await mk('F5 Borrower', { cash: 50_000, omr: 100 });
    await pool.query('UPDATE characters SET is_npc = true WHERE id=$1', [npcLender.id]);
    await pool.query('UPDATE account_persistent SET npc_flag = true WHERE account_id=$1', [npcLender.accountId]);

    // Create active OMR-collateralized loan from npcLender to borrower
    const loanId = `loan-f5-${Date.now()}`;
    await pool.query('UPDATE account_persistent SET omr = omr - 40 WHERE account_id=$1', [borrower.accountId]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason, counterparty) VALUES ($1,NULL,$2,'omr',-40,'loan:pledge',$3)",
      [`seed-lp-${loanId}`, borrower.accountId, loanId],
    );
    await pool.query(
      `INSERT INTO loans (id, lender_character, borrower_character, principal, rate, hours, due_at, status, collateral_omr)
       VALUES ($1,$2,$3,10000,0.1,24,now() + interval '1 day','active',40)`,
      [loanId, npcLender.id, borrower.id],
    );

    const bOmrBefore = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [borrower.accountId])).rows[0].omr);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ret = await retireResident(client, npcLender.id);
      assert(ret, 'R4-H9-004: retireResident retired NPC lender');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const bOmrAfter = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [borrower.accountId])).rows[0].omr);
    assert.equal(bOmrAfter, bOmrBefore + 40, 'R4-H9-004: borrower OMR collateral returned cleanly on NPC lender retirement');
    console.log('✓ 16. R4-H9-004: population.retireResident pre-locks account_persistent before loans');
  }

  // ── 17. R4-H5-008: recordDeedBenefitEligibility after direct-SQL respect grants in heists.ts & mentor.ts ──
  {
    const thresholdRep = PACING.LEVEL_DIVISOR * (DEED_BENEFITS_MIN_LEVEL - 1) * (DEED_BENEFITS_MIN_LEVEL - 1);
    // (A) Crew Heist non-leader crewmate crossing Level 25
    const hLead = await mk('F5 HeistLead', { cash: 200_000, respect: thresholdRep + 500 });
    const hMate = await mk('F5 HeistMate', { cash: 50_000, respect: thresholdRep - 1 });
    assert.equal(levelOf(thresholdRep - 1), DEED_BENEFITS_MIN_LEVEL - 1);
    await pool.query('DELETE FROM street_deed_benefit_eligibility WHERE character_id=$1', [hMate.id]);
    const hPlan = await call('POST', '/v1/heists/plan', { token: hLead.token, body: { job: 'corner', role: 'muscle' } });
    assert.equal(hPlan.code, 200, JSON.stringify(hPlan.body));
    const hJoin = await call('POST', `/v1/heists/${hPlan.body.id}/join`, { token: hMate.token, body: { role: 'wheelman' } });
    assert.equal(hJoin.code, 200, JSON.stringify(hJoin.body));
    const prevHp = process.env.HEIST_P;
    process.env.HEIST_P = '1';
    try {
      const hGo = await call('POST', `/v1/heists/${hPlan.body.id}/execute`, { token: hLead.token });
      assert.equal(hGo.code, 200, JSON.stringify(hGo.body));
      assert.equal(hGo.body.score, true);
    } finally {
      if (prevHp === undefined) delete process.env.HEIST_P;
      else process.env.HEIST_P = prevHp;
    }
    const hElig = (await pool.query('SELECT eligible_at FROM street_deed_benefit_eligibility WHERE character_id=$1', [hMate.id])).rows[0];
    assert(hElig?.eligible_at, 'R4-H5-008: heist non-leader crewmate crossing L25 records deed benefit eligibility');

    // (B) Mentor crossing Level 25 via protégé milestone kickback in src/mentor.ts
    const mentor = await mk('F5 Mentor24', { cash: 50_000, respect: thresholdRep - 1 });
    const protege = await mk('F5 Protege', { cash: 50_000, respect: PACING.LEVEL_DIVISOR * 10 * 10 });
    await pool.query('DELETE FROM street_deed_benefit_eligibility WHERE character_id=$1', [mentor.id]);
    await pool.query('INSERT INTO mentorships (protege_account, mentor_account) VALUES ($1,$2)', [protege.accountId, mentor.accountId]);
    const mc = await call('POST', '/v1/mentor/claim', { token: protege.token });
    assert.equal(mc.code, 200, JSON.stringify(mc.body));
    const mElig = (await pool.query('SELECT eligible_at FROM street_deed_benefit_eligibility WHERE character_id=$1', [mentor.id])).rows[0];
    assert(mElig?.eligible_at, 'R4-H5-008: mentor crossing L25 via direct-SQL respect grant records deed benefit eligibility');
    console.log('✓ 17. R4-H5-008: recordDeedBenefitEligibility wired in heists.ts & mentor.ts');
  }

  // ── 18. R4-H9-007: SAVEPOINT isolates swallowed SQL errors inside active transactions ──
  {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Pass a syntactically broken characterId type/non-matching query or verify logCarCollect keeps tx alive
      // Simulate failing query inside logCarCollect by wrapping client.query for one forced SQL failure
      const origQuery = client.query.bind(client);
      let injectedFail = false;
      client.query = async (sql, params) => {
        if (!injectedFail && typeof sql === 'string' && sql.includes('SELECT model_id FROM cars')) {
          injectedFail = true;
          return origQuery('SELECT nonexistent_col_r4_h9_007 FROM cars LIMIT 1');
        }
        return origQuery(sql, params);
      };
      await logCarCollect(client, 'fake-char', 'fake-car');
      client.query = origQuery;
      // Transaction must NOT be in 25P02 aborted state!
      const alive = (await client.query('SELECT 1 AS ok')).rows[0];
      assert.equal(Number(alive.ok), 1, 'R4-H9-007: parent transaction survived swallowed SQL error via SAVEPOINT');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    console.log('✓ 18. R4-H9-007: SAVEPOINT recovers swallowed SQL errors inside active transactions');
  }

  // ── 19. R4-H10-002: routes/crew.ts invokes closeAccountSockets on crew leave & kick ──
  {
    const leader = await mk('F5 WsLead', { cash: 50_000 });
    const member = await mk('F5 WsMem', { cash: 50_000 });
    assert.equal((await call('POST', '/v1/crew', { token: leader.token, body: { name: 'F5 WS Crew' } })).code, 200);
    const crewRow = (await pool.query('SELECT id FROM crews WHERE leader_account=$1', [leader.accountId])).rows[0];
    await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3)', [crewRow.id, member.accountId, member.name]);

    // Mount registerCrewRoutes on a lightweight spy app to verify exact closeAccountSockets calls on leave & kick
    const closedEvents = [];
    const routes = {};
    const mockApp = {
      get() {},
      post(path, _opts, handler) { routes[`POST ${path}`] = handler; },
      delete(path, _opts, handler) { routes[`DELETE ${path}`] = handler; },
    };
    registerCrewRoutes(mockApp, {
      pool,
      auth: async () => {},
      closeAccountSockets: (accountId, code, reason) => closedEvents.push({ accountId, code, reason }),
    });

    await routes['DELETE /v1/crew/member/:characterId']({
      user: { sub: leader.accountId },
      params: { characterId: member.id },
      body: {},
    });
    assert.deepEqual(closedEvents[0], { accountId: member.accountId, code: 4009, reason: 'crew_changed' },
      'R4-H10-002: crew kick closes kicked member sockets');

    await routes['POST /v1/crew/leave']({
      user: { sub: leader.accountId },
      params: {},
      body: {},
    });
    assert.deepEqual(closedEvents[1], { accountId: leader.accountId, code: 4009, reason: 'crew_changed' },
      'R4-H10-002: crew leave closes leaving member sockets');
    console.log('✓ 19. R4-H10-002: crew leave & kick trigger closeAccountSockets(4009, crew_changed)');
  }

  // ── 20. §10.4 Zero-Drift Ledger Invariants ──
  {
    const inv = await runLedgerInvariants(pool, { alert: false });
    const bad = inv.checks.filter((c) => !c.ok);
    assert.equal(bad.length, 0, `§10.4 zero-drift invariants failed: ${JSON.stringify(bad)}`);
    console.log(`✓ 20. §10.4 ledger invariants passed (${inv.checks.length} checks, 0 drift)`);
  }

  console.log('✅ audit-r4-f5 tests passed — all 19 F5 findings/slices + §10.4 zero-drift verified');
} finally {
  await app.close();
}
