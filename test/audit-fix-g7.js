// Regression test suite for Fixer G7 (24 verified findings D7-001..D7-024 + Wave 1 handoffs D4-017, D5-001, D6-022, D6-029).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { adultAuthFixture } from './auth-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { ledger } from '../src/game.ts';
import { dailyCaperSeedOf } from '../src/caper.ts';
import { grantHotLootItem } from '../src/hotloot.ts';
import { mintItem } from '../src/items.ts';
import { requireKnownPlayer } from '../src/playerintel.ts';
import { claimReferral, claimSocial, claimSocialBoost } from '../src/growth.ts';
import { HUSTLE, PACING, dayOf, hotLootItemOf, hustleOf, masteryXpFor } from '../src/rules.ts';
import { solveTaskPuzzle } from './lib/task-puzzle-solver.js';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';
process.env.FAT_ENVELOPE_P = '0';
process.env.HOT_LOOT_DROP_P = '0';
process.env.TRAIN_CD_MS = '0';
process.env.PORT_INTERDICT_P = '0';
process.env.PORT_RUN_MS = '600000';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, key = crypto.randomUUID() } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = key;
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({ method, url, headers, payload: body });
  let json = null;
  try { json = res.json(); } catch { /* non-json */ }
  return { code: res.statusCode, body: json };
};

let ipSeq = 1;
const mk = async (name, { agent = false } = {}) => {
  const authRes = agent
    ? await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } })
    : await call('POST', '/v1/auth/guest', { body: adultAuthFixture() });
  assert.equal(authRes.code, 200, JSON.stringify(authRes.body));
  const token = authRes.body.token;
  const chRes = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(chRes.code, 200, JSON.stringify(chRes.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  const ip = `2001:db8:g7::${(++ipSeq).toString(16)}`;
  await pool.query("UPDATE accounts SET created_ip=$2, last_ip=$2, created_ip_authority='direct_socket_v1' WHERE id=$1", [accountId, ip]);
  return { token, id: me.id, accountId, name };
};

const giveCash = async (charId, amount) => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await ledger(pool, { characterId: charId, currency: 'cash', amount, reason: 'crime:test_seed' });
};

const giveCrates = async (charId, amount) => {
  await pool.query('UPDATE characters SET cb = cb + $2 WHERE id=$1', [charId, amount]);
  await ledger(pool, { characterId: charId, currency: 'cb', amount, reason: 'crime:test_seed' });
};

const seedCh = (id, sql) => pool.query(`UPDATE characters SET ${sql} WHERE id=$1`, [id]);

const setMastery = (charId, trackId, lvl) => pool.query(
  'INSERT INTO masteries (character_id, track_id, xp) VALUES ($1,$2,$3) ON CONFLICT (character_id, track_id) DO UPDATE SET xp=$3',
  [charId, trackId, masteryXpFor(lvl)],
);

const giveCar = async (charId, modelId = 'sedan', dmg = 60, extra = {}) => {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO cars (id, character_id, model_id, trim_id, dmg, listed, pledged, rarity)
     VALUES ($1,$2,$3,'stock',$4,$5,$6,'common')`,
    [id, charId, modelId, dmg, Boolean(extra.listed), Boolean(extra.pledged)],
  );
  await pool.query(
    "INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0.1,'success')",
    [crypto.randomUUID(), charId],
  );
  return id;
};

try {
  // ── 1. D4-017 + D7-001 + D7-002 + D7-012: Hot Loot Marketplace, Firewall, Crew Gift Provenance, State Gates ──
  {
    const agent = await mk('G7 Agent Seller', { agent: true });
    const humanLv1 = await mk('G7 Human Lv1');
    const humanHigh = await mk('G7 Human Vet');
    await giveCash(agent.id, 15_000_000);
    await giveCash(humanLv1.id, 500_000);
    await giveCash(humanHigh.id, 500_000);
    await seedCh(humanHigh.id, `respect=${PACING.LEVEL_DIVISOR * 25 * 25}`);

    const agentCh = (await pool.query('SELECT * FROM characters WHERE id=$1', [agent.id])).rows[0];
    const h1Ch = (await pool.query('SELECT * FROM characters WHERE id=$1', [humanLv1.id])).rows[0];
    const hVetCh = (await pool.query('SELECT * FROM characters WHERE id=$1', [humanHigh.id])).rows[0];

    const agentEpic = await grantHotLootItem(pool, agentCh, hotLootItemOf('hl_rolex_daydate'), { source: 'loud' });
    const humanCommon = await grantHotLootItem(pool, h1Ch, hotLootItemOf('hl_switchblade'), { source: 'loud' });
    const vetEpic = await grantHotLootItem(pool, hVetCh, hotLootItemOf('hl_rolex_daydate'), { source: 'loud' });
    const burner = await grantHotLootItem(pool, h1Ch, hotLootItemOf('hl_alibistub'), { source: 'loud' });

    // D7-001: Per-tier price cap blocks $10M Common cash transfer
    const overpriced = await call('POST', `/v1/hot-loot/${humanCommon.id}/list`, { token: humanLv1.token, body: { priceCash: 10_000_000 } });
    assert.equal(overpriced.code, 400);
    assert.equal(overpriced.body.error, 'bad_price', 'Common Hot Loot cannot be listed for $10M');

    // D7-001: Agent <-> Human marketplace firewall
    const agentList = await call('POST', `/v1/hot-loot/${agentEpic.id}/list`, { token: agent.token, body: { priceCash: 5000 } });
    assert.equal(agentList.code, 200, JSON.stringify(agentList.body));
    const humanBuysAgent = await call('POST', `/v1/hot-loot/market/${agentList.body.listingId}/buy`, { token: humanLv1.token, body: {} });
    assert.equal(humanBuysAgent.code, 400);
    assert.equal(humanBuysAgent.body.error, 'agent_market', 'Human blocked from buying Agent Hot Loot listing');

    const humanList = await call('POST', `/v1/hot-loot/${humanCommon.id}/list`, { token: humanLv1.token, body: { priceCash: 5000 } });
    assert.equal(humanList.code, 200, JSON.stringify(humanList.body));
    const agentBuysHuman = await call('POST', `/v1/hot-loot/market/${humanList.body.listingId}/buy`, { token: agent.token, body: {} });
    assert.equal(agentBuysHuman.code, 400);
    assert.equal(agentBuysHuman.body.error, 'agent_market', 'Agent blocked from buying Human Hot Loot listing');

    // D4-017: safeHoused gate on list/buy/cancel Hot Loot Marketplace
    await seedCh(humanLv1.id, "safe_until = now() + interval '1 hour'");
    assert.equal((await call('POST', `/v1/hot-loot/market/${humanList.body.listingId}/cancel`, { token: humanLv1.token, body: {} })).body.error, 'safe');
    const vetList = await call('POST', `/v1/hot-loot/${vetEpic.id}/list`, { token: humanHigh.token, body: { priceCash: 5000 } });
    assert.equal(vetList.code, 200);
    assert.equal((await call('POST', `/v1/hot-loot/market/${vetList.body.listingId}/buy`, { token: humanLv1.token, body: {} })).body.error, 'safe');
    const safeListItem = await grantHotLootItem(pool, h1Ch, hotLootItemOf('hl_switchblade'), { source: 'loud' });
    assert.equal((await call('POST', `/v1/hot-loot/${safeListItem.id}/list`, { token: humanLv1.token, body: { priceCash: 1000 } })).body.error, 'safe');
    await seedCh(humanLv1.id, 'safe_until = NULL');

    // D7-001: Lv1 Human buying Human-listed Epic cannot salvage it for hardened_steel / pity
    const lv1BuyVet = await call('POST', `/v1/hot-loot/market/${vetList.body.listingId}/buy`, { token: humanLv1.token, body: {} });
    assert.equal(lv1BuyVet.code, 200, JSON.stringify(lv1BuyVet.body));
    const lv1Salvage = await call('POST', `/v1/hot-loot/${vetEpic.id}/salvage`, { token: humanLv1.token, body: {} });
    assert.equal(lv1Salvage.code, 400);
    assert.equal(lv1Salvage.body.error, 'level_locked', 'Lv1 cannot salvage market-bought Epic piece for hardened_steel');

    // D7-002: crew_gift cannot be listed AND pre-existing listed crew_gift keeps crew_gift provenance on buy
    const gangId = `g7-gang-${crypto.randomUUID().slice(0, 8)}`;
    await pool.query("INSERT INTO gangs (id, name, tag, treasury) VALUES ($1, 'G7 Gift', 'G7G', 0)", [gangId]);
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,'boss'), ($1,$3,'soldier')", [gangId, humanHigh.id, humanLv1.id]);
    const giftPiece = await grantHotLootItem(pool, hVetCh, hotLootItemOf('hl_rolex_daydate'), { source: 'loud' });
    await seedCh(humanLv1.id, `respect=${PACING.LEVEL_DIVISOR * 20 * 20}`); // L20 to receive Epic gift
    const gifted = await call('POST', `/v1/hot-loot/${giftPiece.id}/gift`, { token: humanHigh.token, body: { targetCharacterId: humanLv1.id } });
    assert.equal(gifted.code, 200, JSON.stringify(gifted.body));
    const listGift = await call('POST', `/v1/hot-loot/${giftPiece.id}/list`, { token: humanLv1.token, body: { priceCash: 2000 } });
    assert.equal(listGift.code, 400);
    assert.equal(listGift.body.error, 'crew_gift_bound', 'crew_gift piece blocked from marketplace listing');

    // Pre-existing listed crew_gift row preserves source='crew_gift' after purchase
    const legacyListingId = crypto.randomUUID();
    await pool.query("UPDATE character_hot_loot SET listed=true WHERE id=$1", [giftPiece.id]);
    await pool.query(
      `INSERT INTO hot_loot_listings (id, loot_id, seller_character_id, seller_account_id, seller_name, item_id, tier, kind, upgrade_level, price_cash, status, expires_at)
       VALUES ($1,$2,$3,$4,$5,'hl_rolex_daydate','epic','gear',0,2000,'open',now() + interval '1 day')`,
      [legacyListingId, giftPiece.id, humanLv1.id, humanLv1.accountId, humanLv1.name],
    );
    const buyLegacyGift = await call('POST', `/v1/hot-loot/market/${legacyListingId}/buy`, { token: humanHigh.token, body: {} });
    assert.equal(buyLegacyGift.code, 200, JSON.stringify(buyLegacyGift.body));
    const salvWashed = await call('POST', `/v1/hot-loot/${giftPiece.id}/salvage`, { token: humanHigh.token, body: {} });
    assert.equal(salvWashed.code, 200, JSON.stringify(salvWashed.body));
    assert.equal(salvWashed.body.pityGain, 0, 'crew_gift provenance preserved across market buy: 0 pity');
    assert.deepEqual(salvWashed.body.materialsGained, [], 'crew_gift provenance preserved across market buy: 0 materials');

    // D7-012: equipHotGear, unequipHotGear, activateHotBurner enforce jailed/hosp/witpro
    for (const [col, errCode] of [['jail_until', 'jailed'], ['hosp_until', 'hosp'], ['witpro_until', 'witpro']]) {
      await seedCh(humanLv1.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', `/v1/hot-loot/${safeListItem.id}/equip`, { token: humanLv1.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', `/v1/hot-loot/${safeListItem.id}/unequip`, { token: humanLv1.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', `/v1/hot-loot/${burner.id}/activate`, { token: humanLv1.token, body: {} })).body.error, errCode);
      await seedCh(humanLv1.id, `${col} = NULL`);
    }
    console.log('✓ D4-017, D7-001, D7-002, D7-012 OK');
  }

  // ── 2. D5-001: requireKnownPlayer rejects self-/own-gang-posted bounty while keeping third-party bounty visibility ──
  {
    const hunter = await mk('G7 Bounty Hunter');
    const mark = await mk('G7 Hidden Mark');
    const thirdParty = await mk('G7 Third Party');
    await giveCash(hunter.id, 100_000);
    await giveCash(thirdParty.id, 100_000);
    await seedCh(mark.id, `respect=${PACING.LEVEL_DIVISOR * 10 * 10}`);

    const hunterRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [hunter.id])).rows[0];
    // Self-posted bounty must NOT satisfy requireKnownPlayer
    await pool.query(
      "INSERT INTO bounties (target_character, kind, amount, posted_by, expires_at) VALUES ($1,'kill',10000,$2,now() + interval '1 day')",
      [mark.id, hunter.id],
    );
    await pool.query(
      "INSERT INTO bounty_contributors (target_character, kind, contributor, amount, funder_gang) VALUES ($1,'kill',$2,10000,false)",
      [mark.id, hunter.id],
    );
    await assert.rejects(
      () => requireKnownPlayer(pool, hunterRow, mark.id),
      (e) => e?.code === 'unknown_player',
      'self-posted bounty must not satisfy requireKnownPlayer',
    );

    // Third-party bounty contributor DOES satisfy requireKnownPlayer
    await pool.query(
      "INSERT INTO bounty_contributors (target_character, kind, contributor, amount, funder_gang) VALUES ($1,'kill',$2,10000,false)",
      [mark.id, thirdParty.id],
    );
    assert.equal(await requireKnownPlayer(pool, hunterRow, mark.id), true, 'third-party bounty satisfies requireKnownPlayer');
    await pool.query('DELETE FROM bounty_contributors WHERE target_character=$1', [mark.id]);
    await pool.query('DELETE FROM bounties WHERE target_character=$1', [mark.id]);
    console.log('✓ D5-001 (Handoff G5 #1) OK');
  }

  // ── 3. D6-022 & D6-029 (Handoff G6 #3): growth.ts direct-call agent referral & social state gates ──
  {
    const agent = await mk('G7 Agent Ref', { agent: true });
    const human = await mk('G7 Social Human');
    const agentRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [agent.id])).rows[0];
    const agentAcct = (await pool.query('SELECT * FROM account_persistent WHERE account_id=$1', [agent.accountId])).rows[0];
    const client = await pool.connect();
    try {
      await assert.rejects(
        () => claimReferral(agentRow, human.name, client, { acct: agentAcct, accountId: agent.accountId }),
        (e) => e?.code === 'agent',
        'direct claimReferral rejects agent_flag',
      );
      const prevMode = process.env.SOCIAL_VERIFY_MODE;
      process.env.SOCIAL_VERIFY_MODE = 'trust';
      try {
        const humanAcct = (await pool.query('SELECT * FROM account_persistent WHERE account_id=$1', [human.accountId])).rows[0];
        for (const [field, code] of [
          ['jail_until', 'jailed'],
          ['hosp_until', 'hosp'],
          ['safe_until', 'safe'],
          ['witpro_until', 'witpro'],
        ]) {
          const gated = { ...(await pool.query('SELECT * FROM characters WHERE id=$1', [human.id])).rows[0], [field]: new Date(Date.now() + 600_000) };
          await assert.rejects(
            () => claimSocialBoost(gated, 'debut', '', client, { acct: humanAcct, accountId: human.accountId }),
            (e) => e?.code === code,
            `direct claimSocialBoost rejects ${code}`,
          );
          await assert.rejects(
            () => claimSocial(gated, 'x_post', '', client, { acct: humanAcct, accountId: human.accountId }),
            (e) => e?.code === code,
            `direct claimSocial rejects ${code}`,
          );
        }
      } finally {
        if (prevMode === undefined) delete process.env.SOCIAL_VERIFY_MODE;
        else process.env.SOCIAL_VERIFY_MODE = prevMode;
      }
    } finally {
      client.release();
    }
    console.log('✓ D6-022 & D6-029 (Handoff G6 #3) OK');
  }

  // ── 4. D7-003: Signal-lock minigame & spark token replay blocked after Commerce Skill Seal ──
  {
    const thief = await mk('G7 Vault Replay');
    await seedCh(thief.id, `respect=${PACING.LEVEL_DIVISOR * 40 * 40}, nerve=80, energy=100, cunning=200, speed=200, muscle=200, street_action_at=NULL`);
    await setMastery(thief.id, 'commerce', 50);

    const chal = await call('GET', '/v1/crimes/vaultjob/challenge?approach=loud', { token: thief.token });
    assert.equal(chal.code, 200, JSON.stringify(chal.body));
    const moves = chal.body.minigame.rounds.flat();
    const spark = await call('GET', '/v1/crimes/vaultjob/spark?approach=loud', { token: thief.token });
    assert.equal(spark.code, 200);

    const first = await call('POST', '/v1/crimes/vaultjob', {
      token: thief.token,
      body: { approach: 'loud', minigame: { token: chal.body.minigame.token, moves }, spark: { token: spark.body.spark.token } },
    });
    assert.equal(first.code, 200, JSON.stringify(first.body));

    // Clear cooldown via Commerce Skill Seal and try replaying the exact same token
    await seedCh(thief.id, 'jail_until=NULL, nerve=80');
    const seal = await call('POST', '/v1/mastery/seal/commerce/activate', { token: thief.token, body: {} });
    assert.equal(seal.code, 200, JSON.stringify(seal.body));

    const replay = await call('POST', '/v1/crimes/vaultjob', {
      token: thief.token,
      body: { approach: 'loud', minigame: { token: chal.body.minigame.token, moves } },
    });
    assert.equal(replay.code, 400);
    assert.equal(replay.body.error, 'stale_crime_minigame', 'Signal-lock token cannot be replayed after Commerce Skill Seal');

    // Even if street_action_at AND crime_puzzle_revision were forced back, nonce burn still blocks replay
    await seedCh(thief.id, 'street_action_at=NULL, crime_puzzle_revision=0, nerve=80, jail_until=NULL');
    const replayForce = await call('POST', '/v1/crimes/vaultjob', {
      token: thief.token,
      body: { approach: 'loud', minigame: { token: chal.body.minigame.token, moves } },
    });
    assert.equal(replayForce.code, 400);
    assert.equal(replayForce.body.error, 'stale_crime_minigame', 'Nonce burn in account_daily_claims blocks replay even if clock/rev reset');

    // Spark token replay on L1 crime ('pick') cannot award cleanHands bonus even if street_action_at & crime_puzzle_revision reset
    const pickSpark = await call('GET', '/v1/crimes/pick/spark?approach=standard', { token: thief.token });
    assert.equal(pickSpark.code, 200);
    await seedCh(thief.id, 'street_action_at=NULL, nerve=80, jail_until=NULL');
    const pick1 = await call('POST', '/v1/crimes/pick', {
      token: thief.token,
      body: { approach: 'standard', spark: { token: pickSpark.body.spark.token } },
    });
    assert.equal(pick1.code, 200, JSON.stringify(pick1.body));
    await seedCh(thief.id, 'street_action_at=NULL, crime_puzzle_revision=0, nerve=80, jail_until=NULL');
    const pickReplay = await call('POST', '/v1/crimes/pick', {
      token: thief.token,
      body: { approach: 'standard', spark: { token: pickSpark.body.spark.token } },
    });
    assert.equal(pickReplay.code, 200, JSON.stringify(pickReplay.body));
    assert.equal(pickReplay.body.cleanHands, undefined, 'Replayed spark token grants zero cleanHands bonus');
    console.log('✓ D7-003 OK');
  }

  // ── 5. D7-004: Kitchen cutStash mother-culture value neutrality, scaled cost & quality-scaled front stocking ──
  {
    const cook = await mk('G7 Chemist');
    await giveCash(cook.id, 1_000_000);
    await seedCh(cook.id, `respect=${PACING.LEVEL_DIVISOR * 25 * 25}, loc='docks'`);

    // Mother-culture blend at 0.6839 must be rejected (diluted quality < 0.55)
    await pool.query(
      "INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1,'nocturne',1120,0.6839) ON CONFLICT (character_id, drug_id) DO UPDATE SET qty=1120, quality=0.6839",
      [cook.id],
    );
    const badCut = await call('POST', '/v1/kitchen/cut/nocturne', { token: cook.token, body: {} });
    assert.equal(badCut.code, 400);
    assert.equal(badCut.body.error, 'too_weak', 'blended 0.6839 stash cannot be cut');

    // Valid high-purity Nocturne stash: qty*quality must NOT increase, and cut cost scales with drug value
    await pool.query("UPDATE stash SET qty=1000, quality=1.0 WHERE character_id=$1 AND drug_id='nocturne'", [cook.id]);
    const okCut = await call('POST', '/v1/kitchen/cut/nocturne', { token: cook.token, body: {} });
    assert.equal(okCut.code, 200, JSON.stringify(okCut.body));
    const stRow = (await pool.query("SELECT qty, quality FROM stash WHERE character_id=$1 AND drug_id='nocturne'", [cook.id])).rows[0];
    assert.ok(Number(stRow.qty) * Number(stRow.quality) <= 1000.0001, `cutStash must not create street value (got ${Number(stRow.qty) * Number(stRow.quality)})`);
    assert.ok(okCut.body.cost >= 180_000, `cutStash cost scales with Nocturne volume (got ${okCut.body.cost})`);

    // Diluted stash requires proportionally more units in stockBusiness
    const biz = await call('POST', '/v1/business/newsstand/buy', { token: cook.token, body: {} });
    assert.equal(biz.code, 200);
    await pool.query("DELETE FROM stash WHERE character_id=$1", [cook.id]);
    await pool.query("INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1,'vim',6,0.55)", [cook.id]);
    const tooFew = await call('POST', `/v1/business/${biz.body.id}/stock`, { token: cook.token, body: { drugId: 'vim' } });
    assert.equal(tooFew.code, 400);
    assert.equal(tooFew.body.error, 'no_stock', '6 units of 0.55-quality cut stash cannot satisfy 5 pure-equivalent units (needs 10)');
    console.log('✓ D7-004 OK');
  }

  // ── 6. D7-005 + D7-006 + D7-013 + D7-014: Business scrub_papers raid, produce locality/energy/cap, extortion locality, state gates ──
  {
    const owner = await mk('G7 Front Owner');
    const raider = await mk('G7 Front Raider');
    await giveCash(owner.id, 50_000_000);
    await giveCash(raider.id, 500_000);
    await seedCh(owner.id, `respect=${PACING.LEVEL_DIVISOR * 55 * 55}, loc='docks', energy=100, heat=100`);
    await seedCh(raider.id, `respect=${PACING.LEVEL_DIVISOR * 25 * 25}, loc='cathedral', energy=100`);

    const laund = await call('POST', '/v1/business/laundromat/buy', { token: owner.token, body: {} });
    assert.equal(laund.code, 200, JSON.stringify(laund.body));
    assert.equal((await call('POST', `/v1/business/${laund.body.id}/upgrade`, { token: owner.token, body: {} })).code, 200);

    const hotel = await call('POST', '/v1/business/hotel/buy', { token: owner.token, body: {} });
    assert.equal(hotel.code, 200, JSON.stringify(hotel.body));
    assert.equal((await call('POST', `/v1/business/${hotel.body.id}/upgrade`, { token: owner.token, body: {} })).code, 200);

    // D7-005: Laundromat at scrutiny 98 for 12h with BUSINESS_RAID_P='1' triggers raid on scrub_papers
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'nylons',20),($1,'silk',20) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=20", [owner.id]);
    await pool.query("UPDATE businesses SET scrutiny=98, scrutiny_at=now() - interval '12 hours', last_collect_at=now() - interval '12 hours' WHERE id=$1", [laund.body.id]);
    const prevRaidP = process.env.BUSINESS_RAID_P;
    process.env.BUSINESS_RAID_P = '1';
    try {
      const scrub = await call('POST', `/v1/business/${laund.body.id}/produce`, { token: owner.token, body: { recipe: 'scrub_papers', goodId: 'nylons' } });
      assert.equal(scrub.code, 200, JSON.stringify(scrub.body));
      assert.equal(scrub.body.raided, true, 'scrub_papers calls resolveScrutiny and triggers overdue Bureau raid');
      assert.ok(scrub.body.raid?.raided, 'raid payload returned');
    } finally {
      if (prevRaidP === undefined) delete process.env.BUSINESS_RAID_P;
      else process.env.BUSINESS_RAID_P = prevRaidP;
    }

    // D7-006: Remote hotel produce rejected with district; in-district spends energy and caps at 3 shifts/day
    await seedCh(owner.id, "loc='cathedral', energy=100, heat=100");
    const remoteProd = await call('POST', `/v1/business/${hotel.body.id}/produce`, { token: owner.token, body: { recipe: 'forged_clearance', goodId: 'silk' } });
    assert.equal(remoteProd.code, 400);
    assert.equal(remoteProd.body.error, 'district', 'remote front workshop production rejected');

    await seedCh(owner.id, "loc='docks', energy=2");
    const lowEnergyProd = await call('POST', `/v1/business/${hotel.body.id}/produce`, { token: owner.token, body: { recipe: 'forged_clearance', goodId: 'silk' } });
    assert.equal(lowEnergyProd.code, 400);
    assert.equal(lowEnergyProd.body.error, 'energy', 'front workshop production requires energy');

    await seedCh(owner.id, "loc='docks', energy=100");
    for (let i = 0; i < 3; i++) {
      const pOk = await call('POST', `/v1/business/${hotel.body.id}/produce`, { token: owner.token, body: { recipe: 'forged_clearance', goodId: 'silk' } });
      assert.equal(pOk.code, 200, `shift ${i + 1}: ${JSON.stringify(pOk.body)}`);
    }
    const fourth = await call('POST', `/v1/business/${hotel.body.id}/produce`, { token: owner.token, body: { recipe: 'forged_clearance', goodId: 'silk' } });
    assert.equal(fourth.code, 400);
    assert.equal(fourth.body.error, 'produce_limit', '4th daily shift on same front rejected');

    // D7-013: shakedown & rob reject remote attacker in different district
    await pool.query("INSERT INTO contacts (owner_account, contact_account, how) VALUES ($1,$2,'met') ON CONFLICT DO NOTHING", [raider.accountId, owner.accountId]);
    await pool.query("UPDATE businesses SET scrutiny=0, scrutiny_at=now(), last_collect_at=now() - interval '6 hours' WHERE id=$1", [hotel.body.id]);
    assert.equal((await call('POST', `/v1/business/${hotel.body.id}/shakedown`, { token: raider.token, body: {} })).body.error, 'district');
    assert.equal((await call('POST', `/v1/business/${hotel.body.id}/rob`, { token: raider.token, body: {} })).body.error, 'district');

    // D7-014: collect/sweep/upkeep jailed gate + cancelB2bOrder 4 state gates
    const b2b = await call('POST', '/v1/business/b2b', { token: owner.token, body: { district: 'docks', itemKind: 'gin', qty: 5, price: 5000 } });
    assert.equal(b2b.code, 200, JSON.stringify(b2b.body));
    await seedCh(owner.id, "jail_until = now() + interval '10 minutes'");
    assert.equal((await call('POST', '/v1/business/collect', { token: owner.token, body: {} })).body.error, 'jailed');
    assert.equal((await call('POST', '/v1/business/sweep', { token: owner.token, body: {} })).body.error, 'jailed');
    assert.equal((await call('POST', '/v1/business/upkeep', { token: owner.token, body: {} })).body.error, 'jailed');
    assert.equal((await call('POST', `/v1/business/b2b/${b2b.body.id}/cancel`, { token: owner.token, body: {} })).body.error, 'jailed');
    await seedCh(owner.id, 'jail_until=NULL');
    for (const [col, errCode] of [['hosp_until', 'hosp_self'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await seedCh(owner.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', `/v1/business/b2b/${b2b.body.id}/cancel`, { token: owner.token, body: {} })).body.error, errCode);
      await seedCh(owner.id, `${col} = NULL`);
    }
    console.log('✓ D7-005, D7-006, D7-013, D7-014 OK');
  }

  // ── 7. D7-007: Quick Comeback (2–6 days away) survives first GET /v1/me settlement ──
  {
    const ret = await mk('G7 Quick Returnee');
    await pool.query("UPDATE account_persistent SET last_active_at = now() - interval '4 days', comeback_away_days = 0 WHERE account_id=$1", [ret.accountId]);
    await pool.query("UPDATE characters SET last_accrued_at = now() - interval '4 days' WHERE id=$1", [ret.id]);
    const me1 = await call('GET', '/v1/me', { token: ret.token });
    assert.equal(me1.code, 200);
    const cb = await call('GET', '/v1/comeback', { token: ret.token });
    assert.equal(cb.code, 200);
    assert.equal(cb.body.eligible, true, '4-day returnee remains eligible after initial /v1/me settlement');
    assert.equal(cb.body.tier, 'quick');
    const claimed = await call('POST', '/v1/comeback/claim', { token: ret.token, body: {} });
    assert.equal(claimed.code, 200, JSON.stringify(claimed.body));
    assert.equal(claimed.body.tier, 'quick');
    console.log('✓ D7-007 OK');
  }

  // ── 8. D7-008 + D7-011: Daily Caper past-seed daily limit + state gates + pending draft cashout guard ──
  {
    const caperP = await mk('G7 Caper Player');
    // D7-011: state gates on start
    for (const [col, errCode] of [['jail_until', 'jailed'], ['hosp_until', 'hosp_self'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await seedCh(caperP.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', '/v1/caper/start', { token: caperP.token, body: {} })).body.error, errCode);
      await seedCh(caperP.id, `${col} = NULL`);
    }

    // D7-011: cashout rejected while pending perk draft exists, then succeeds once canCashOut is true
    let testedDraftPending = false;
    let testedCashout = false;
    for (let attempt = 0; attempt < 4 && !testedCashout; attempt++) {
      const s1 = await call('POST', '/v1/caper/start', { token: caperP.token, body: {} });
      assert.equal(s1.code, 200);
      let run = s1.body.run;
      while (run.status === 'active' && !run.canCashOut) {
        if (run.pendingDraft.length > 0) {
          if (!testedDraftPending) {
            const badCo = await call('POST', '/v1/caper/cashout', { token: caperP.token, body: { runId: run.id } });
            assert.equal(badCo.code, 400);
            assert.equal(badCo.body.error, 'draft_pending', 'cannot cash out with pending perk draft');
            testedDraftPending = true;
          }
          const pref = run.pendingDraft.find((d) => d.id === 'second_wind' || d.id === 'inside_ledger' || d.id === 'ghost_key') || run.pendingDraft[0];
          const pk = await call('POST', '/v1/caper/perk', { token: caperP.token, body: { runId: run.id, perkId: pref.id } });
          assert.equal(pk.code, 200);
          run = pk.body.run;
          if (run.canCashOut) break;
        }
        const p = await call('POST', '/v1/caper/play', { token: caperP.token, body: { runId: run.id, play: 'quiet' } });
        assert.equal(p.code, 200);
        run = p.body.run;
      }
      if (run.status === 'active' && run.canCashOut) {
        const okCo = await call('POST', '/v1/caper/cashout', { token: caperP.token, body: { runId: run.id } });
        assert.equal(okCo.code, 200, JSON.stringify(okCo.body));
        testedCashout = true;
      }
    }
    assert.equal(testedDraftPending, true, 'verified draft_pending blocks cashout');
    assert.equal(testedCashout, true, 'cashed out cleanly once run.canCashOut became true');

    // D7-008: Past 14-day seed codes count against today's 5-run daily limit
    const grinder = await mk('G7 Past Seed Grinder');
    const ySeed = dailyCaperSeedOf(dayOf() - 1);
    for (let rIdx = 0; rIdx < 5; rIdx++) {
      const st = await call('POST', '/v1/caper/start', { token: grinder.token, body: { seedCode: ySeed } });
      assert.equal(st.code, 200, `past-seed run ${rIdx + 1}: ${JSON.stringify(st.body)}`);
      await pool.query("UPDATE daily_caper_runs SET status='completed', finished_at=now() WHERE id=$1", [st.body.run.id]);
    }
    const sixthPast = await call('POST', '/v1/caper/start', { token: grinder.token, body: { seedCode: ySeed } });
    assert.equal(sixthPast.code, 400);
    assert.equal(sixthPast.body.error, 'caper_limit', '6th daily run via yesterday seed rejected');
    const sixthToday = await call('POST', '/v1/caper/start', { token: grinder.token, body: {} });
    assert.equal(sixthToday.code, 400);
    assert.equal(sixthToday.body.error, 'caper_limit', 'today seed also capped after 5 past-seed runs');
    console.log('✓ D7-008 & D7-011 OK');
  }

  // ── 9. D7-009 + D7-010: Mastery Skill Seals (prototype, state gates, solitary, encumbered cars) & Getaway Kit in Hole ──
  {
    const master = await mk('G7 Seal Master');
    for (const track of ['larceny', 'craft', 'muscle', 'espionage', 'wheels']) {
      await setMastery(master.id, track, 50);
    }

    // Prototype key rejected with bad_track
    const proto = await call('POST', '/v1/mastery/seal/constructor/equip', { token: master.token, body: {} });
    assert.equal(proto.code, 400);
    assert.equal(proto.body.error, 'bad_track', 'prototype key constructor rejected with bad_track');

    // Non-larceny seals gated by jailed/hosp/safe/witpro
    for (const [col, errCode] of [['jail_until', 'jailed'], ['hosp_until', 'hosp_self'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await seedCh(master.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', '/v1/mastery/seal/craft/activate', { token: master.token, body: {} })).body.error, errCode);
      await seedCh(master.id, `${col} = NULL`);
    }

    // Larceny seal & Getaway Kit (D7-010) both blocked in solitary confinement (hole_until)
    await seedCh(master.id, "jail_until = now() + interval '1 hour', hole_until = now() + interval '1 hour'");
    await pool.query("INSERT INTO character_items (character_id, item_id, qty) VALUES ($1,'getaway',1) ON CONFLICT (character_id, item_id) DO UPDATE SET qty=1", [master.id]);
    assert.equal((await call('POST', '/v1/mastery/seal/larceny/activate', { token: master.token, body: {} })).body.error, 'hole');
    assert.equal((await call('POST', '/v1/items/getaway/use', { token: master.token, body: {} })).body.error, 'hole');

    // Clear hole_until -> normal county jail CAN be cleared by larceny seal
    await seedCh(master.id, 'hole_until = NULL');
    const larcOk = await call('POST', '/v1/mastery/seal/larceny/activate', { token: master.token, body: {} });
    assert.equal(larcOk.code, 200, JSON.stringify(larcOk.body));

    // Wheels seal skips listed/pledged cars
    const encumberedCar = await giveCar(master.id, 'sedan', 80, { listed: true, pledged: true });
    const wheelsOk = await call('POST', '/v1/mastery/seal/wheels/activate', { token: master.token, body: {} });
    assert.equal(wheelsOk.code, 200, JSON.stringify(wheelsOk.body));
    const dmgAfter = Number((await pool.query('SELECT dmg FROM cars WHERE id=$1', [encumberedCar])).rows[0].dmg);
    assert.equal(dmgAfter, 80, 'wheels seal must not repair listed/pledged cars');
    console.log('✓ D7-009 & D7-010 OK');
  }

  // ── 10. D7-015: Skills respec cargo overflow + state gates on skills/path/active ──
  {
    const mule = await mk('G7 Pack Mule');
    await giveCash(mule.id, 500_000);
    await seedCh(mule.id, `respect=${PACING.LEVEL_DIVISOR * 25 * 25}, loc='docks'`);
    assert.equal((await call('POST', '/v1/skills/pack_mule', { token: mule.token, body: {} })).code, 200);
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'coffee',13) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=13", [mule.id]);

    const respecOneBlocked = await call('POST', '/v1/skills/respec/pack_mule', { token: mule.token, body: { currency: 'cash' } });
    assert.equal(respecOneBlocked.code, 400);
    assert.equal(respecOneBlocked.body.error, 'cargo', 'respecOne blocks trunk overflow');

    const respecAllBlocked = await call('POST', '/v1/skills/respec', { token: mule.token, body: { currency: 'cash' } });
    assert.equal(respecAllBlocked.code, 400);
    assert.equal(respecAllBlocked.body.error, 'cargo', 'respecSkills blocks trunk overflow');

    for (const [col, errCode] of [['jail_until', 'jailed'], ['hosp_until', 'hosp'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await seedCh(mule.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', '/v1/skills/fast_talker', { token: mule.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', '/v1/skills/respec/pack_mule', { token: mule.token, body: { currency: 'cash' } })).body.error, errCode);
      assert.equal((await call('POST', '/v1/path', { token: mule.token, body: { path: 'gun' } })).body.error, errCode);
      await seedCh(mule.id, `${col} = NULL`);
    }
    console.log('✓ D7-015 OK');
  }

  // ── 11. D7-016 + D7-017 + D7-022: Armory/Workshop lockup gates, Preset hotLootFx refresh, Armor Kit audit events ──
  {
    const gearGuy = await mk('G7 Gear Guy');
    await giveCash(gearGuy.id, 500_000);
    await giveCrates(gearGuy.id, 10);
    await seedCh(gearGuy.id, `respect=${PACING.LEVEL_DIVISOR * 20 * 20}`);

    // D7-016: armory/workshop/loadout reject jailed/hosp/witpro
    for (const [col, errCode] of [['jail_until', 'jailed'], ['hosp_until', 'hosp'], ['witpro_until', 'witpro']]) {
      await seedCh(gearGuy.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', '/v1/armory/gun/pocket22/buy', { token: gearGuy.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', '/v1/armory/gun/pocket22/equip', { token: gearGuy.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', '/v1/gear/loadout', { token: gearGuy.token, body: { gearIds: [] } })).body.error, errCode);
      assert.equal((await call('POST', '/v1/workshop/craft/medkit', { token: gearGuy.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', '/v1/workshop/ammo', { token: gearGuy.token, body: {} })).body.error, errCode);
      await seedCh(gearGuy.id, `${col} = NULL`);
    }

    // D7-017: applyLoadoutPreset returns fresh character.eff immediately
    const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [gearGuy.id])).rows[0];
    const blade = await grantHotLootItem(pool, chRow, hotLootItemOf('hl_switchblade'), { source: 'loud' });
    assert.equal((await call('POST', `/v1/hot-loot/${blade.id}/equip`, { token: gearGuy.token, body: {} })).code, 200);
    assert.equal((await call('POST', '/v1/gear/presets/grind/save', { token: gearGuy.token, body: {} })).code, 200);
    assert.equal((await call('POST', `/v1/hot-loot/${blade.id}/unequip`, { token: gearGuy.token, body: {} })).code, 200);
    const beforeMuscle = (await call('GET', '/v1/me', { token: gearGuy.token })).body.character.eff.muscle;
    const applied = await call('POST', '/v1/gear/presets/grind/apply', { token: gearGuy.token, body: {} });
    assert.equal(applied.code, 200, JSON.stringify(applied.body));
    const afterMeMuscle = (await call('GET', '/v1/me', { token: gearGuy.token })).body.character.eff.muscle;
    assert.equal(applied.body.character.eff.muscle, afterMeMuscle, 'applyLoadoutPreset immediately recomputes hotLootFx');
    assert.ok(applied.body.character.eff.muscle > beforeMuscle, 'equipped blade muscle boost reflected in preset-apply response');

    // D7-022: applyChassisArmorKit state gates + item_events/item_mutation_guards audit records
    const carId = await giveCar(gearGuy.id, 'sedan', 50);
    const kit = await mintItem(pool, { scope: 'account', id: gearGuy.accountId }, 'item:chassis_armor_kit');
    for (const [col, errCode] of [['hosp_until', 'hosp_self'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await seedCh(gearGuy.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', `/v1/garage/${carId}/armor-kit`, { token: gearGuy.token, body: {} })).body.error, errCode);
      await seedCh(gearGuy.id, `${col} = NULL`);
    }
    const evBefore = Number((await pool.query('SELECT COUNT(*)::int AS n FROM item_events WHERE item_id=$1', [kit.id])).rows[0].n);
    const kitRes = await call('POST', `/v1/garage/${carId}/armor-kit`, { token: gearGuy.token, body: {} });
    assert.equal(kitRes.code, 200, JSON.stringify(kitRes.body));
    assert.equal(kitRes.body.usedKit, true);
    const evAfter = Number((await pool.query("SELECT COUNT(*)::int AS n FROM item_events WHERE item_id=$1 AND event_kind='consumed'", [kit.id])).rows[0].n);
    const guardAfter = Number((await pool.query("SELECT COUNT(*)::int AS n FROM item_mutation_guards WHERE reservation_id=$1 AND mutation_kind='consume_item'", [kit.id])).rows[0].n);
    assert.equal(evBefore, 1);
    assert.equal(evAfter, 1, 'consumed item_events row recorded for chassis_armor_kit');
    assert.equal(guardAfter, 1, 'consume_item item_mutation_guards row recorded for chassis_armor_kit');
    console.log('✓ D7-016, D7-017, D7-022 OK');
  }

  // ── 12. D7-018: Streak Freeze sync across /v1/checkin, /v1/streak/claim, and /v1/daily/checkin in all orders ──
  {
    const today = dayOf();
    const setupMissed = async (name) => {
      const p = await mk(name);
      await pool.query(
        'UPDATE account_persistent SET streak_freezes=1, streak_milestone=7, login_day=$2, login_streak=10, checkin_day=$2, checkin_streak=10 WHERE account_id=$1',
        [p.accountId, today - 2],
      );
      await pool.query('UPDATE characters SET checkin_day=$2, streak=10 WHERE id=$1', [p.id, today - 2]);
      return p;
    };

    // Order A: /v1/checkin -> /v1/streak/claim
    const pA = await setupMissed('G7 Freeze A');
    const a1 = await call('POST', '/v1/checkin', { token: pA.token, body: {} });
    assert.equal(a1.code, 200);
    assert.equal(a1.body.streak, 11);
    const a2 = await call('POST', '/v1/streak/claim', { token: pA.token, body: {} });
    assert.equal(a2.code, 200, JSON.stringify(a2.body));
    assert.equal(a2.body.streak, 11, 'Order A preserves login_streak via shared daily freeze');
    assert.equal(a2.body.streakFreezes, 0);

    // Order B: /v1/streak/claim -> /v1/checkin
    const pB = await setupMissed('G7 Freeze B');
    const b1 = await call('POST', '/v1/streak/claim', { token: pB.token, body: {} });
    assert.equal(b1.code, 200);
    assert.equal(b1.body.streak, 11);
    assert.equal(b1.body.streakFreezes, 0);
    const b2 = await call('POST', '/v1/checkin', { token: pB.token, body: {} });
    assert.equal(b2.code, 200, JSON.stringify(b2.body));
    assert.equal(b2.body.streak, 11, 'Order B preserves checkin_streak via shared daily freeze');

    // Order C: /v1/checkin -> /v1/daily/checkin (must NOT mint extra freeze from server.ts shim)
    const pC = await setupMissed('G7 Freeze C');
    const c1 = await call('POST', '/v1/checkin', { token: pC.token, body: {} });
    assert.equal(c1.code, 200);
    const c2 = await call('POST', '/v1/daily/checkin', { token: pC.token, body: {} });
    assert.equal(c2.code, 200, JSON.stringify(c2.body));
    assert.equal(c2.body.streak.streak, 11);
    const cFreezes = Number((await pool.query('SELECT streak_freezes FROM account_persistent WHERE account_id=$1', [pC.accountId])).rows[0].streak_freezes);
    assert.equal(cFreezes, 0, 'Order C ends with exactly 0 freezes (no extra freeze minted)');
    console.log('✓ D7-018 OK');
  }

  // ── 13. D7-019 & D7-024 (Part 2): Clue & Hustle gainRespect() + neighborhood_notebook hustleMult ──
  {
    // Clue Casket with Comeback +25% buff triggers respect multiplier AND level-up nerve/energy refill
    const digger = await mk('G7 Clue Digger');
    await pool.query("UPDATE account_persistent SET comeback_until = now() + interval '2 hours' WHERE account_id=$1", [digger.accountId]);
    await seedCh(digger.id, 'respect=9, energy=20, nerve=1');
    const { cluePuzzleOf } = await import('../src/clue-puzzles.ts');
    let salt = 'g7-clue-salt-0';
    let step = cluePuzzleOf(salt, 1);
    for (let i = 0; i < 100 && step.window; i++) {
      salt = `g7-clue-salt-${i}`;
      step = cluePuzzleOf(salt, 1);
    }
    await pool.query("INSERT INTO clue_scrolls (character_id, tier, step, steps, salt) VALUES ($1,'easy',1,1,$2)", [digger.id, salt]);
    const cb = await call('GET', '/v1/clues', { token: digger.token });
    assert.equal(cb.code, 200);
    await seedCh(digger.id, `loc='${step.district}'`);
    const ans = step.version === 2
      ? await call('POST', '/v1/clues/answer', { token: digger.token, body: { step: 1, answerId: step.answerId } })
      : await call('POST', '/v1/clues/dig', { token: digger.token, body: {} });
    assert.equal(ans.code, 200, JSON.stringify(ans.body));
    assert.equal(ans.body.casket, true);
    assert.equal(ans.body.respectGain, 10, 'Easy clue base 8 * 1.25 Comeback = 10 via gainRespect()');
    const diggerMe = (await call('GET', '/v1/me', { token: digger.token })).body.character;
    assert.ok(diggerMe.level >= 2 && diggerMe.nerve >= 10, `level-up via Clue Casket refilled nerve (got ${diggerMe.nerve})`);

    // Hustle with item:neighborhood_notebook (hustleMult = 1.05) + Comeback buff via gainRespect()
    const runHustle = async (name, withNotebook) => {
      const p = await mk(name);
      await seedCh(p.id, `respect=${PACING.LEVEL_DIVISOR * 10 * 10}, energy=40, nerve=2`);
      if (withNotebook) {
        await mintItem(pool, { scope: 'account', id: p.accountId }, 'item:neighborhood_notebook');
      }
      const h = hustleOf(p.id, dayOf());
      await seedCh(p.id, `loc='${h.stops[0]}'`);
      assert.equal((await call('POST', '/v1/hustle/advance', { token: p.token, body: {} })).code, 200);
      await pool.query(
        'INSERT INTO daily_progress (character_id, day, counters) VALUES ($1,$2,$3) ON CONFLICT (character_id, day) DO UPDATE SET counters=$3',
        [p.id, dayOf(), JSON.stringify({ [h.leg.kind]: 5 })],
      );
      const pzRes = await call('POST', '/v1/task-puzzles', { token: p.token, body: { scope: 'hustle', targetId: 'legwork' } });
      assert.equal(pzRes.code, 200);
      await seedCh(p.id, `loc='${h.stops[1]}'`);
      assert.equal((await call('POST', '/v1/hustle/advance', { token: p.token, body: { puzzle: solveTaskPuzzle(pzRes.body.puzzle) } })).code, 200);
      await seedCh(p.id, `loc='${h.stops[2]}'`);
      const fin = await call('POST', '/v1/hustle/advance', { token: p.token, body: {} });
      assert.equal(fin.code, 200, JSON.stringify(fin.body));
      return fin.body;
    };
    const hBase = await runHustle('G7 Hustle Plain', false);
    const hNote = await runHustle('G7 Hustle Notebook', true);
    assert.equal(hNote.pay, Math.round(hBase.pay * 1.05), `neighborhood_notebook applies 1.05x hustleMult (${hBase.pay} -> ${hNote.pay})`);
    console.log('✓ D7-019 & D7-024 OK');
  }

  // ── 14. D7-020: Gym train, Regimen trainDiscipline, and NPC claimDrill state gates ──
  {
    const gym = await mk('G7 Gym Rat');
    await seedCh(gym.id, 'energy=100');
    await pool.query(
      'INSERT INTO daily_progress (character_id, day, counters) VALUES ($1,$2,$3) ON CONFLICT (character_id, day) DO UPDATE SET counters=$3',
      [gym.id, dayOf(), JSON.stringify({ crime: 99, train: 99, trade: 99, deal: 99, business: 99, heist: 99, clue: 99, craft: 99 })],
    );
    for (const [col, errCode] of [['jail_until', 'jailed'], ['hosp_until', 'hosp'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await seedCh(gym.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', '/v1/train', { token: gym.token, body: { stat: 'muscle' } })).body.error, errCode);
      assert.equal((await call('POST', '/v1/regimen/stamina', { token: gym.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', '/v1/regimen/drill/doc', { token: gym.token, body: {} })).body.error, errCode);
      await seedCh(gym.id, `${col} = NULL`);
    }
    console.log('✓ D7-020 OK');
  }

  // ── 15. D7-021: Underworld sellGunBack heirloom lock + hosp/safe/witpro gates ──
  {
    const uw = await mk('G7 Underworld');
    await giveCash(uw.id, 500_000);
    await pool.query("INSERT INTO npc_standing (character_id, npc_id, standing) VALUES ($1,'armorer',100),($1,'doc',100) ON CONFLICT (character_id, npc_id) DO UPDATE SET standing=100", [uw.id]);
    await pool.query("INSERT INTO npc_grudges (character_id, npc_id, count) VALUES ($1,'doc',1) ON CONFLICT (character_id, npc_id) DO UPDATE SET count=1", [uw.id]);
    await pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1,'undertaker') ON CONFLICT DO NOTHING", [uw.id]);
    await pool.query("INSERT INTO dynasty_heirlooms (account_id, heirloom_gun) VALUES ($1,'undertaker') ON CONFLICT (account_id) DO UPDATE SET heirloom_gun='undertaker'", [uw.accountId]);

    const sellHl = await call('POST', '/v1/underworld/gun/undertaker/sell', { token: uw.token, body: {} });
    assert.equal(sellHl.code, 400);
    assert.equal(sellHl.body.error, 'heirloom', 'sealed dynasty heirloom gun cannot be sold back to Bella');

    for (const [col, errCode] of [['hosp_until', 'hosp'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await seedCh(uw.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', '/v1/underworld/gun/undertaker/sell', { token: uw.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', '/v1/underworld/doc/gift', { token: uw.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', '/v1/underworld/doc/penance', { token: uw.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', '/v1/underworld/doc/errand', { token: uw.token, body: {} })).body.error, errCode);
      await seedCh(uw.id, `${col} = NULL`);
    }
    console.log('✓ D7-021 OK');
  }

  // ── 16. D7-023: Port Seamanship L20+ stormRunnerBonus Rendezvous + boat/berth state gates ──
  {
    const capA = await mk('G7 Skipper A');
    const capB = await mk('G7 Skipper B');
    await giveCash(capA.id, 1_000_000);
    await giveCash(capB.id, 1_000_000);
    await seedCh(capA.id, `respect=${PACING.LEVEL_DIVISOR * 20 * 20}, loc='docks'`);
    await seedCh(capB.id, `respect=${PACING.LEVEL_DIVISOR * 20 * 20}, loc='docks'`);
    await setMastery(capA.id, 'seamanship', 20);
    await setMastery(capB.id, 'seamanship', 20);

    // State gates on buyBoat / rentBerth / upgradeBoat / sellBoat
    for (const [col, errCode] of [['hosp_until', 'hosp'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await seedCh(capA.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', '/v1/port/boat/dinghy', { token: capA.token, body: {} })).body.error, errCode);
      assert.equal((await call('POST', '/v1/port/berth', { token: capA.token, body: {} })).body.error, errCode);
      await seedCh(capA.id, `${col} = NULL`);
    }

    const boatA = await call('POST', '/v1/port/boat/dinghy', { token: capA.token, body: {} });
    const boatB = await call('POST', '/v1/port/boat/dinghy', { token: capB.token, body: {} });
    assert.equal(boatA.code, 200);
    assert.equal(boatB.code, 200);
    await pool.query("UPDATE boats SET rarity='common' WHERE id IN ($1,$2)", [boatA.body.boat.id, boatB.body.boat.id]);

    for (const [col, errCode] of [['hosp_until', 'hosp'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await seedCh(capA.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', `/v1/port/upgrade/${boatA.body.boat.id}`, { token: capA.token, body: { part: 'hull' } })).body.error, errCode);
      assert.equal((await call('POST', `/v1/port/boat/${boatA.body.boat.id}/sell`, { token: capA.token, body: {} })).body.error, errCode);
      await seedCh(capA.id, `${col} = NULL`);
    }

    assert.equal((await call('POST', `/v1/port/boat/${boatB.body.boat.id}/rendezvous`, { token: capB.token, body: { open: true } })).code, 200);
    const runA = await call('POST', `/v1/port/run/${boatA.body.boat.id}`, { token: capA.token, body: { route: 'coastal' } });
    assert.equal(runA.code, 200, JSON.stringify(runA.body));
    assert.ok(runA.body.hold > 20, `Seamanship L20+ stormRunnerBonus inflates dinghy hold above 20 (got ${runA.body.hold})`);
    const rdv = await call('POST', `/v1/port/rendezvous/${boatA.body.boat.id}`, { token: capA.token, body: { to: boatB.body.boat.id } });
    assert.equal(rdv.code, 200, `Same-class Seamanship L20+ rendezvous must succeed: ${JSON.stringify(rdv.body)}`);
    console.log('✓ D7-023 OK');
  }

  // ── 17. §10.4 Zero-Drift Ledger Invariants ──
  {
    const inv = await runLedgerInvariants(pool, { alert: false });
    const failed = inv.checks.filter((c) => !c.ok);
    assert.deepEqual(failed, [], `§10.4 ledger invariants drifted: ${JSON.stringify(failed)}`);
    console.log(`✓ §10.4 ledger invariants zero drift (${inv.checks.length} checks)`);
  }

  console.log('\n✅ audit-fix-g7 PASS — all 24 G7 findings + 3 Wave 1 handoffs verified with 0 §10.4 drift');
} finally {
  await app.close();
}
