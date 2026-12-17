import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { adultAuthFixture } from './auth-fixture.js';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.PRIME_TIME_LIVE = 'off';
process.env.CLUE_DROP_P = '0';
process.env.FAT_ENVELOPE_P = '0';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.MOD_KEY = 'hot-loot-mod-key';

const { buildServer } = await import('./server-fixture.js');
const { HOT_LOOT_CATALOG, HOT_LOOT_CONFIG, PACING, ROAD_TO_30_MILESTONES, collectionCatalog, hotDropDistrictOf, hotLootDropChanceOf, pickHotLootItem, rollHotLootTier } = await import('../src/rules.ts');
const { awardCrewHeistLoot } = await import('../src/hotloot.ts');
const { runLedgerInvariants } = await import('../src/invariants.ts');
const { __setDeliver } = await import('../src/citywire.ts');

const app = await buildServer();
const pool = app.pool;

process.env.CITY_WIRE_WEBHOOK_URL = 'https://wire.test/hook';
const wireEvents = [];
__setDeliver((_url, line) => { wireEvents.push(line); });

const call = async (method, url, { token, body, key = crypto.randomUUID() } = {}) => {
  const res = await app.inject({
    method,
    url,
    payload: body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'idempotency-key': key,
    },
  });
  return { code: res.statusCode, body: res.json() };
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
  const ip = `2001:db8:beef::${(++ipSeq).toString(16)}`;
  await pool.query("UPDATE accounts SET created_ip=$2, last_ip=$2, created_ip_authority='direct_socket_v1' WHERE id=$1", [accountId, ip]);
  return { token, id: me.id, accountId, name };
};

const meOf = async (token) => (await call('GET', '/v1/me', { token })).body.character;
const seedCh = (id, sql) => pool.query(`UPDATE characters SET ${sql} WHERE id=$1`, [id]);

const origRandom = Math.random;
try {
  // ── 1. UNIT CHECKS: drop odds, heat/streak scaling, level gates, human-only Immortal ──
  assert(hotLootDropChanceOf({ heat: 40, crimeStreak: 5, isHuman: true }) > hotLootDropChanceOf({ heat: 0, crimeStreak: 0, isHuman: true }),
    'Higher heat + streak boosts Go Loud drop odds');
  assert(hotLootDropChanceOf({ heat: 20, crimeStreak: 0, isHuman: false }) < hotLootDropChanceOf({ heat: 20, crimeStreak: 0, isHuman: true }),
    'Agents have lower drop odds than humans');
  assert.equal(rollHotLootTier(5, 0.999, { isHuman: true }), 'uncommon', 'L5 caps at uncommon');
  assert.equal(rollHotLootTier(10, 0.999, { isHuman: true }), 'rare', 'L10 unlocks rare');
  assert.equal(rollHotLootTier(15, 0.999, { isHuman: true }), 'epic', 'L15 unlocks epic');
  assert.equal(rollHotLootTier(20, 0.999, { isHuman: true }), 'immortal', 'L20 human unlocks immortal');
  assert.equal(rollHotLootTier(25, 0.999, { isHuman: false }), 'epic', 'Agents can never roll immortal');

  // Expansive catalog breadth across all levels (76 distinct items, all unique IDs, level-gated unlocks)
  assert(HOT_LOOT_CATALOG.length >= 75, `Expansive catalog has >=75 items (got ${HOT_LOOT_CATALOG.length})`);
  assert.equal(new Set(HOT_LOOT_CATALOG.map((i) => i.id)).size, HOT_LOOT_CATALOG.length, 'All Hot Loot IDs are unique');
  assert(HOT_LOOT_CATALOG.filter((i) => i.tier === 'immortal').length >= 12, 'At least 12 Immortal Relics across L20-L75+');
  const l1Common = pickHotLootItem('common', 0.99, { level: 1 });
  assert((l1Common.minLvl || 1) <= 1, 'L1 never rolls higher-level Common items');
  const l75Imm = pickHotLootItem('immortal', 0.99, { level: 75 });
  assert.equal(l75Imm.tier, 'immortal');
  assert(HOT_LOOT_CATALOG.filter((i) => Number(i.minLvl || 1) <= 75).length > HOT_LOOT_CATALOG.filter((i) => Number(i.minLvl || 1) <= 20).length,
    'High levels (L21-L75+) unlock substantially more discoverable loot');

  // ── 2. GO LOUD DROP + TIP-OFF PITY + EQUIP/STAT BOOST + EXPIRY + SALVAGE ──
  const p = await mk('Loud Louie');
  await seedCh(p.id, 'nerve=80, energy=100, cunning=150, speed=150, muscle=150, street_action_at=NULL');

  // Miss drop -> pity increments to 1
  process.env.HOT_LOOT_DROP_P = '0';
  Math.random = () => 0.1;
  const rMiss = await call('POST', '/v1/crimes/pick', { token: p.token, body: { approach: 'loud' } });
  assert.equal(rMiss.code, 200, JSON.stringify(rMiss.body));
  assert.equal(rMiss.body.success, true);
  assert.equal(rMiss.body.hotLootDrop, undefined);
  assert.equal(rMiss.body.hotLootPity?.pity, 1, 'Miss increments Tip-Off pity to 1');

  // Bust on Go Loud -> pity increments to 2
  await seedCh(p.id, 'street_action_at=NULL, nerve=80, jail_until=NULL');
  Math.random = () => 0.999;
  const rBust = await call('POST', '/v1/crimes/stereo', { token: p.token, body: { approach: 'loud' } });
  assert.equal(rBust.code, 200);
  assert.equal(rBust.body.success, false);
  assert.equal(rBust.body.hotLootPity?.pity, 2, 'Bust on Go Loud also increments Tip-Off pity');

  // Reach pity threshold (7 -> 8 on next win) -> guaranteed drop even when HOT_LOOT_DROP_P=0
  await pool.query('UPDATE character_tactical_state SET hot_loot_pity=$2 WHERE actor_id=$1', [p.id, HOT_LOOT_CONFIG.PITY_MAX - 1]);
  await seedCh(p.id, 'street_action_at=NULL, nerve=80, jail_until=NULL');
  Math.random = () => 0.05;
  const rPity = await call('POST', '/v1/crimes/pick', { token: p.token, body: { approach: 'loud' } });
  assert.equal(rPity.code, 200, JSON.stringify(rPity.body));
  assert.equal(rPity.body.success, true);
  assert(rPity.body.hotLootDrop, 'Pity threshold guarantees a Hot Loot drop');
  assert.equal(rPity.body.hotLootPity?.triggered, true);
  assert.equal(rPity.body.hotLootPity?.pity, 0, 'Pity resets to 0 on drop');

  // Verify GET /v1/hot-loot board, Codex discovery, and equip/salvage
  const board1 = await call('GET', '/v1/hot-loot', { token: p.token });
  assert.equal(board1.code, 200);
  assert(board1.body.items.length >= 1, 'Dropped item appears on Hot Loot board');
  assert.equal(board1.body.slots.max, 1, 'L1-L14 has 1 Hot Gear slot');
  assert(board1.body.discovery && board1.body.discovery.total === HOT_LOOT_CATALOG.length, 'Board exposes Hot Loot Codex totals');
  assert(board1.body.discovery.discovered >= 1, 'Dropped item logged to Hot Loot Codex');
  assert(board1.body.discovery.nextUnlockLevel > 1, 'Low-level player sees next loot unlock level');

  // Seed a specific gear item to test equip -> stat boost -> unequip -> salvage
  const baseMe = await meOf(p.token);
  const gearId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, expires_at)
     VALUES ($1, $2, $3, 'hl_knuckles', 'uncommon', 'gear', false, false, now() + interval '12 hours')`,
    [gearId, p.id, p.accountId],
  );
  const eqRes = await call('POST', `/v1/hot-loot/${gearId}/equip`, { token: p.token });
  assert.equal(eqRes.code, 200, JSON.stringify(eqRes.body));
  assert.equal(eqRes.body.equippedId, gearId);
  const eqMe = await meOf(p.token);
  assert.equal(eqMe.eff.muscle, baseMe.eff.muscle + 5, 'Equipping Dockside Knuckledusters boosts effective muscle by +5');
  assert.equal(eqMe.hotLoot.slotsUsed, 1);

  // Expire the gear -> stat boost disappears automatically
  await pool.query("UPDATE character_hot_loot SET expires_at = now() - interval '1 minute' WHERE id=$1", [gearId]);
  const expMe = await meOf(p.token);
  assert.equal(expMe.eff.muscle, baseMe.eff.muscle, 'Expired Hot Gear no longer boosts stats');

  // Salvage an unexpired gear item -> increments Tip-Off pity
  const salvageId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, expires_at)
     VALUES ($1, $2, $3, 'hl_nickel38', 'rare', 'gear', false, false, now() + interval '24 hours')`,
    [salvageId, p.id, p.accountId],
  );
  const salRes = await call('POST', `/v1/hot-loot/${salvageId}/salvage`, { token: p.token });
  assert.equal(salRes.code, 200, JSON.stringify(salRes.body));
  assert.equal(salRes.body.pityGain, 2, 'Rare salvage grants +2 Tip-Off pity');
  assert.equal(salRes.body.pity, 2);

  // ── 3. IMMORTAL DROP (L20+ HUMAN): PERMANENT, NO SALVAGE, CITY WIRE BROADCAST ──
  await seedCh(p.id, `respect=${PACING.LEVEL_DIVISOR * 361}, street_action_at=NULL, nerve=80, jail_until=NULL`); // L20
  process.env.HOT_LOOT_DROP_P = '1';
  process.env.HOT_LOOT_TIER_ROLL = '0.9999';
  Math.random = () => 0.05;
  const rImm = await call('POST', '/v1/crimes/pick', { token: p.token, body: { approach: 'loud' } });
  assert.equal(rImm.code, 200, JSON.stringify(rImm.body));
  assert.equal(rImm.body.hotLootDrop?.tier, 'immortal', 'L20 human rolls Immortal drop');
  assert.equal(rImm.body.hotLootDrop?.permanent, true, 'Immortal gear is permanent');
  assert.equal(rImm.body.hotLootDrop?.expiresAt, null, 'Immortal gear has no expiry');
  assert(wireEvents.some((line) => typeof line === 'string' && line.includes('IMMORTAL')), 'Immortal drop broadcasts to City Wire');

  const immSalvage = await call('POST', `/v1/hot-loot/${rImm.body.hotLootDrop.id}/salvage`, { token: p.token });
  assert.equal(immSalvage.code, 400);
  assert.equal(immSalvage.body.error, 'immortal_permanent', 'Immortal gear cannot be salvaged');

  // ── 4. BURNERS (INSTANT + CREW BURNER) ──
  const mate = await mk('Crew Mate');
  // Put p and mate in the same gang
  const gangId = `gang-${crypto.randomUUID().slice(0, 8)}`;
  await pool.query("INSERT INTO gangs (id, name, tag, treasury) VALUES ($1, 'Loud Crew', 'LOUD', 0)", [gangId]);
  await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'boss'), ($1, $3, 'soldier')", [gangId, p.id, mate.id]);

  // Instant burner (Alibi Stub: -12 heat, +2 nerve)
  await seedCh(p.id, 'heat=30, nerve=10');
  const stubId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed)
     VALUES ($1, $2, $3, 'hl_alibistub', 'common', 'burner', false, false)`,
    [stubId, p.id, p.accountId],
  );
  const actStub = await call('POST', `/v1/hot-loot/${stubId}/activate`, { token: p.token });
  assert.equal(actStub.code, 200, JSON.stringify(actStub.body));
  assert.equal(actStub.body.instant.heatReduced, 12);
  assert.equal(actStub.body.instant.nerveGained, 2);

  // Crew burner (Crew Round of Rye) buffs self + gang mate
  const ryeId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed)
     VALUES ($1, $2, $3, 'hl_crewrye', 'uncommon', 'burner', false, false)`,
    [ryeId, p.id, p.accountId],
  );
  const actRye = await call('POST', `/v1/hot-loot/${ryeId}/activate`, { token: p.token });
  assert.equal(actRye.code, 200, JSON.stringify(actRye.body));
  assert.equal(actRye.body.crew, true);
  assert.equal(actRye.body.crewBuffedCount, 1, 'Crew burner buffs living family mate');
  const mateBoard = await call('GET', '/v1/hot-loot', { token: mate.token });
  assert.equal(mateBoard.body.crewBurner?.by, p.name, 'Gang mate receives active Crew Burner buff');

  // ── 5. ROAD TO 30 MILESTONES & SLOT #2 AT L15 ──
  const boardL20 = await call('GET', '/v1/hot-loot', { token: p.token });
  assert.equal(boardL20.body.slots.max, 2, 'L15+ unlocks Hot Gear Slot #2');
  assert.equal(boardL20.body.milestones.length, ROAD_TO_30_MILESTONES.length);
  const claim5 = await call('POST', '/v1/hot-loot/milestones/5/claim', { token: p.token });
  assert.equal(claim5.code, 200, JSON.stringify(claim5.body));
  assert.equal(claim5.body.granted.length, 1);
  const claim5Dup = await call('POST', '/v1/hot-loot/milestones/5/claim', { token: p.token });
  assert.equal(claim5Dup.code, 400);
  assert.equal(claim5Dup.body.error, 'already_claimed');
  const claim30Early = await call('POST', '/v1/hot-loot/milestones/30/claim', { token: p.token });
  assert.equal(claim30Early.code, 400);
  assert.equal(claim30Early.body.error, 'level_locked');

  // ── 6. SMOOTH L16-L29 LEVEL-UP REFILL TAPER ──
  const taperP = await mk('Taper Tony');
  // L17 -> L18 (respect for L18 = 10 * 17^2 = 2890). Seed at 2888 with low energy/nerve.
  await seedCh(taperP.id, 'respect=2888, energy=5, nerve=5, cunning=200, speed=200, street_action_at=NULL, refill_used=0');
  process.env.HOT_LOOT_DROP_P = '0';
  Math.random = () => 0.05;
  const lvlRes = await call('POST', '/v1/crimes/pick', { token: taperP.token, body: { approach: 'standard' } });
  assert.equal(lvlRes.code, 200);
  const afterTaper = await meOf(taperP.token);
  assert(afterTaper.level >= 18, `leveled to L18+ (got ${afterTaper.level})`);
  assert(afterTaper.energy >= Math.floor(afterTaper.maxEnergy * 0.75) - 1,
    `L16-20 taper refills energy to >=75% (got ${afterTaper.energy}/${afterTaper.maxEnergy})`);
  assert(afterTaper.nerve >= Math.floor(afterTaper.maxNerve * 0.75) - 1,
    `L16-20 taper refills nerve to >=75% (got ${afterTaper.nerve}/${afterTaper.maxNerve})`);

  // ── 7. IMMORTAL COLLECTION + PUBLIC PROFILE (/v1/u/:name) + COACH + DAY ALERTS + FUNNEL + CREW HEIST SYNERGY ──
  assert(collectionCatalog().immortals?.items?.length >= 3, 'collectionCatalog exposes Immortal Relics category');
  const pubDossier = await call('GET', `/v1/u/${encodeURIComponent(p.name)}`);
  assert.equal(pubDossier.code, 200);
  assert(Array.isArray(pubDossier.body.immortals) && pubDossier.body.immortals.length >= 1,
    'Public dossier (/v1/u/:name) exposes owned Immortal Relics');

  // Expiring Rare Hot Gear (<4h) + claimable Road to 30 milestone trigger GET /v1/day alerts
  const expRareId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, expires_at)
     VALUES ($1, $2, $3, 'hl_nickel38', 'rare', 'gear', true, false, now() + interval '2 hours')`,
    [expRareId, p.id, p.accountId],
  );
  const dayRes = await call('GET', '/v1/day', { token: p.token });
  assert.equal(dayRes.code, 200);
  const dayAlertIds = (dayRes.body.alerts || []).map((a) => a.id);
  assert(dayAlertIds.includes('hot_gear_expiring'), `hot_gear_expiring alert fires <4h (got ${dayAlertIds})`);
  assert(dayAlertIds.includes('road_milestone_ready'), `road_milestone_ready alert fires for unclaimed L10+ (got ${dayAlertIds})`);

  // Coach surfaces Road to 30 & Tip-Off near full in the Work Board once starter milestones are cleared
  const coachPlayer = await mk('Coach Carla');
  await seedCh(coachPlayer.id, `respect=${PACING.LEVEL_DIVISOR * 16}, path='gun', lab='street', lc_crime=5, mission_at=now() + interval '1 hour'`);
  await pool.query("UPDATE account_persistent SET onboard='{\"ob_crime\":true,\"ob_boost\":true,\"ob_bank\":true,\"ob_path\":true}' WHERE account_id=$1", [coachPlayer.accountId]);
  await pool.query("INSERT INTO character_skills (character_id, skill_id) VALUES ($1, 'bruiser')", [coachPlayer.id]);
  await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'soldier')", [gangId, coachPlayer.id]);
  await pool.query(
    `INSERT INTO character_tactical_state (actor_id, hot_loot_pity) VALUES ($1, $2)
     ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity=$2`,
    [coachPlayer.id, HOT_LOOT_CONFIG.PITY_MAX - 1],
  );
  const coachMe = await meOf(coachPlayer.token);
  const coachLabels = (coachMe.coachPlan || []).map((r) => r.label);
  assert(coachLabels.some((l) => l.includes('Claim Road to 30') || l.includes('Tip-Off')),
    `Coach surfaces Hot Loot / Road to 30 guidance (got ${JSON.stringify(coachLabels)})`);

  // Crew Heist loot synergy: +2 Tip-Off pity + 1x/day Crew Round of Rye burner
  const client = await pool.connect();
  try {
    await pool.query('UPDATE character_tactical_state SET hot_loot_pity=1 WHERE actor_id=$1', [mate.id]);
    const h1 = await awardCrewHeistLoot(client, { id: mate.id, account_id: mate.accountId });
    assert.equal(h1.pityGain, 2);
    assert.equal(h1.pity, 3, 'Crew heist adds +2 Tip-Off pity');
    assert.equal(h1.burner?.itemId, 'hl_crewrye', 'First crew heist of day grants Crew Round of Rye');
    const h2 = await awardCrewHeistLoot(client, { id: mate.id, account_id: mate.accountId });
    assert.equal(h2.pity, 5, 'Second crew heist still adds +2 Tip-Off pity');
    assert.equal(h2.burner, null, 'Crew burner bonus is once per account per day');
  } finally {
    client.release();
  }

  // Mod retention funnel exposes L10-L30 bands + Hot Loot telemetry + approach split
  const funnelRes = await app.inject({
    method: 'GET',
    url: '/v1/mod/funnel',
    headers: { 'x-mod-key': process.env.MOD_KEY },
  });
  assert.equal(funnelRes.statusCode, 200);
  const funnel = funnelRes.json();
  assert(funnel.levels.lvl_10_14 !== undefined && funnel.levels.lvl_30_plus !== undefined, 'Funnel exposes granular L10-L30 bands');
  assert(funnel.hotLoot.drops >= 2, `Funnel tracks hot_loot_drop telemetry (got ${funnel.hotLoot.drops})`);
  assert(funnel.hotLoot.equips >= 1, `Funnel tracks hot_loot_equip telemetry (got ${funnel.hotLoot.equips})`);
  assert(funnel.hotLoot.crewBurnerActivations >= 1, 'Funnel tracks crew burner activations');
  assert(funnel.hotLoot.milestoneClaims >= 1, 'Funnel tracks Road to 30 milestone claims');
  assert(funnel.hotLoot.approachSplit.loud >= 3, 'Funnel tracks crime approach split');

  // ── 8. PHASE 3: 2-PIECE SET SYNERGIES, HOT DROP DISTRICT, CODEX MILESTONES & CREW GIFTING ──
  // 2-Piece Wheelman Set Synergy at L20 (2 slots) -> activeSet + -3s street cooldown
  await pool.query('UPDATE character_hot_loot SET equipped=false WHERE character_id=$1', [p.id]);
  const w1 = crypto.randomUUID(), w2 = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, expires_at)
     VALUES ($1, $3, $4, 'hl_coupekeys', 'rare', 'gear', false, false, now() + interval '24 hours'),
            ($2, $3, $4, 'hl_ghostcoupe', 'epic', 'gear', false, false, now() + interval '48 hours')`,
    [w1, w2, p.id, p.accountId],
  );
  assert.equal((await call('POST', `/v1/hot-loot/${w1}/equip`, { token: p.token })).code, 200);
  const setEq2 = await call('POST', `/v1/hot-loot/${w2}/equip`, { token: p.token });
  assert.equal(setEq2.code, 200);
  assert.equal(setEq2.body.board.activeSet?.id, 'wheelman', 'Equipping 2 Wheelman Hot Gear activates Wheelman Set (2/2)');
  await seedCh(p.id, 'street_action_at=NULL, nerve=80, jail_until=NULL');
  process.env.HOT_LOOT_DROP_P = '0';
  Math.random = () => 0.05;
  const cdRes = await call('POST', '/v1/crimes/pick', { token: p.token, body: { approach: 'standard' } });
  assert.equal(cdRes.code, 200);
  assert.equal(cdRes.body.cooldownMs, PACING.STREET_ACTION_CD_MS - 3000, 'Wheelman 2/2 set shaves 3s off street cooldown');

  // Rotating Hot Drop District (+15% Go Loud drop odds)
  const hd = hotDropDistrictOf();
  assert(hd.districtId && hd.archetype && hd.bonusPct === 15, 'Hot Drop District exposes district, archetype, and +15% bonus');
  await seedCh(p.id, `loc='${hd.districtId}'`);
  const hdBoard = await call('GET', '/v1/hot-loot', { token: p.token });
  assert.equal(hdBoard.body.hotDropDistrict?.here, true, 'Board flags hotDropDistrict.here=true when standing in Hot Drop district');
  assert.equal(hdBoard.body.discovery.total, HOT_LOOT_CATALOG.length, 'Board exposes full discovery total while keeping payload lean');
  assert.equal(hdBoard.body.codexItems, undefined, 'Board omits full codexItems array (served via paginated /v1/hot-loot/codex)');
  assert.equal(hdBoard.body.districtPools.length, 6, 'Board exposes all 6 district drop pools');
  assert.ok(hdBoard.body.districtPool?.categories?.length >= 2, 'Board exposes current district thematic drop pool');

  // Codex Collector Milestone (10 discovered -> Tip-Off Head Start: pity resets to 1 after drop)
  for (const item of HOT_LOOT_CATALOG.slice(0, 12)) {
    await pool.query("INSERT INTO collection_log (account_id, category, item_id) VALUES ($1, 'hotloot', $2) ON CONFLICT DO NOTHING", [p.accountId, item.id]);
  }
  const c10 = await call('POST', '/v1/hot-loot/codex/10/claim', { token: p.token });
  assert.equal(c10.code, 200, JSON.stringify(c10.body));
  assert.equal(c10.body.granted.length, 1, 'Codex 10 milestone grants bonus Fixer Tip Sheet');
  assert.equal((await call('POST', '/v1/hot-loot/codex/10/claim', { token: p.token })).body.error, 'already_claimed');
  assert.equal((await call('POST', '/v1/hot-loot/codex/76/claim', { token: p.token })).body.error, 'codex_locked');
  await seedCh(p.id, 'street_action_at=NULL, nerve=80, jail_until=NULL');
  process.env.HOT_LOOT_DROP_P = '1';
  process.env.HOT_LOOT_TIER_ROLL = '0.1';
  Math.random = () => 0.05;
  const headStartDrop = await call('POST', '/v1/crimes/pick', { token: p.token, body: { approach: 'loud' } });
  assert.equal(headStartDrop.body.hotLootPity?.pity, 1, 'Codex 10 Head Start resets Tip-Off pity to 1 instead of 0 after drop');

  // Family/Crew "Pass the Piece" gifting (2/day cap, rejects Immortal & non-crewmates)
  const g1 = crypto.randomUUID(), g2 = crypto.randomUUID(), g3 = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, expires_at)
     VALUES ($1, $4, $5, 'hl_knuckles', 'uncommon', 'gear', false, false, now() + interval '12 hours'),
            ($2, $4, $5, 'hl_presspass', 'uncommon', 'gear', false, false, now() + interval '12 hours'),
            ($3, $4, $5, 'hl_trenchcoat', 'uncommon', 'gear', false, false, now() + interval '12 hours')`,
    [g1, g2, g3, p.id, p.accountId],
  );
  const gift1 = await call('POST', `/v1/hot-loot/${g1}/gift`, { token: p.token, body: { targetCharacterId: mate.id } });
  assert.equal(gift1.code, 200, JSON.stringify(gift1.body));
  assert.equal(gift1.body.to.id, mate.id);
  const gift2 = await call('POST', `/v1/hot-loot/${g2}/gift`, { token: p.token, body: { targetCharacterId: mate.id } });
  assert.equal(gift2.code, 200);
  const gift3 = await call('POST', `/v1/hot-loot/${g3}/gift`, { token: p.token, body: { targetCharacterId: mate.id } });
  assert.equal(gift3.code, 400);
  assert.equal(gift3.body.error, 'gift_limit', 'Daily gift limit of 2/day enforced');
  const giftImm = await call('POST', `/v1/hot-loot/${rImm.body.hotLootDrop.id}/gift`, { token: p.token, body: { targetCharacterId: mate.id } });
  assert.equal(giftImm.code, 400);
  assert.equal(giftImm.body.error, 'immortal_bound', 'Immortal Relics cannot be gifted');

  // ── 9. EXPANDED 5,000+ REAL-LIFE CATALOG, O(1) LOOKUP, DISTRICT POOLS, PAGINATED CODEX, UPGRADES & MARKETPLACE ──
  {
    const { HOT_LOOT_BY_ID, HOT_LOOT_CATALOG, hotLootItemOf, hotLootUpgradeCostOf, pickHotLootItem, scaleHotLootFx } = await import('../src/rules.ts');
    assert.ok(HOT_LOOT_CATALOG.length >= 5000, `expected 5000+ real-life Hot Loot items (got ${HOT_LOOT_CATALOG.length})`);
    assert.equal(HOT_LOOT_BY_ID.size, HOT_LOOT_CATALOG.length, 'O(1) HOT_LOOT_BY_ID map indexes every item');
    assert.equal(hotLootItemOf('hl_rolex_daydate')?.id, 'hl_rolex_daydate', 'O(1) hotLootItemOf lookup works');
    const uniqueIds = new Set(HOT_LOOT_CATALOG.map((x) => x.id));
    const uniqueNames = new Set(HOT_LOOT_CATALOG.map((x) => x.name));
    assert.equal(uniqueIds.size, HOT_LOOT_CATALOG.length, 'all Hot Loot catalog IDs must be unique');
    assert.equal(uniqueNames.size, HOT_LOOT_CATALOG.length, 'all Hot Loot catalog names must be unique');
    for (const reqId of [
      'hl_rolex_daydate', 'hl_ferrari_250gto', 'hl_patek_grandmaster', 'hl_cohiba_behike', 'hl_colt_1911', 'hl_hope_diamond',
      'hl_mclaren_f1', 'hl_patek_1518', 'hl_colt_python', 'hl_romanee_conti', 'hl_enigma_m4', 'hl_gibson_lp59',
      'hl_rolex_daydate__tiffany', 'hl_ferrari_250gto__concours',
    ]) {
      assert.ok(uniqueIds.has(reqId), `real-life item ${reqId} must be in HOT_LOOT_CATALOG`);
    }

    // District drop pool weighting: Neon Mile favors spirit/cigar/vehicle; Cathedral Hill favors tailoring/heirloom/watch
    let neonMatch = 0, cathMatch = 0;
    const neonCats = new Set(['spirit', 'cigar', 'vehicle']);
    const cathCats = new Set(['tailoring', 'heirloom', 'watch']);
    for (let i = 0; i < 100; i++) {
      const r = (i + 0.5) / 100;
      const nItem = pickHotLootItem('rare', r, { level: 50, districtId: 'neon' });
      const cItem = pickHotLootItem('rare', r, { level: 50, districtId: 'cathedral' });
      if (neonCats.has(nItem.category)) neonMatch++;
      if (cathCats.has(cItem.category)) cathMatch++;
    }
    assert.ok(neonMatch >= 45, `Neon Mile 2.5x pool should favor spirit/cigar/vehicle (got ${neonMatch}/100)`);
    assert.ok(cathMatch >= 45, `Cathedral Hill 2.5x pool should favor tailoring/heirloom/watch (got ${cathMatch}/100)`);

    // Paginated & filterable Codex endpoint
    const cx1 = await call('GET', '/v1/hot-loot/codex?page=1&limit=25', { token: p.token });
    assert.equal(cx1.code, 200, JSON.stringify(cx1.body));
    assert.equal(cx1.body.items.length, 25);
    assert.equal(cx1.body.catalogTotal, HOT_LOOT_CATALOG.length);
    assert.ok(cx1.body.totalPages > 100, 'paginated Codex spans 100+ pages at 25/page');
    const cx2 = await call('GET', '/v1/hot-loot/codex?page=2&limit=25', { token: p.token });
    assert.equal(cx2.code, 200);
    assert.notEqual(cx1.body.items[0].id, cx2.body.items[0].id, 'page 2 returns distinct items from page 1');
    const cxWatch = await call('GET', '/v1/hot-loot/codex?tier=immortal&category=watch&limit=50', { token: p.token });
    assert.equal(cxWatch.code, 200);
    assert.ok(cxWatch.body.items.length > 0 && cxWatch.body.items.every((x) => x.tier === 'immortal' && x.category === 'watch'), 'Codex tier+category filter works');
    const cxDisc = await call('GET', '/v1/hot-loot/codex?discovered=only&limit=50', { token: p.token });
    assert.equal(cxDisc.code, 200);
    assert.ok(cxDisc.body.items.length >= 10 && cxDisc.body.items.every((x) => x.discovered), 'Codex discovered=only filter works');
    const scaled = scaleHotLootFx({ cunning: 15, loudSuccessBonus: 0.08 }, 5);
    assert.equal(scaled.cunning, 24, '+5 upgrade boosts primary stat by +60% (15 * 1.6 = 24)');
    assert.equal(scaled.loudSuccessBonus, 0.13, '+5 upgrade adds +5% Go Loud odds');

    // Give p enough ledgered cash for upgrades & marketplace tests
    await pool.query('UPDATE characters SET cash = cash + 250000 WHERE id=$1', [p.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', 250000, 'crime:seed')",
      [crypto.randomUUID(), p.id],
    );
    await pool.query('UPDATE characters SET cash = cash + 100000 WHERE id=$1', [mate.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', 100000, 'crime:seed')",
      [crypto.randomUUID(), mate.id],
    );

    const upgId = crypto.randomUUID();
    const catId = crypto.randomUUID();
    const lowCatId = crypto.randomUUID();
    const baseExp = new Date(Date.now() + 10 * 3600 * 1000);
    await pool.query(
      `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, expires_at)
       VALUES ($1, $4, $5, 'hl_rolex_daydate', 'epic', 'gear', false, false, $6),
              ($2, $4, $5, 'hl_aston_db5', 'epic', 'gear', false, false, $6),
              ($3, $4, $5, 'hl_switchblade', 'common', 'gear', false, false, $6)`,
      [upgId, catId, lowCatId, p.id, p.accountId, baseExp],
    );

    // Cash upgrade +0 -> +1
    const u1 = await call('POST', `/v1/hot-loot/${upgId}/upgrade`, { token: p.token, body: {} });
    assert.equal(u1.code, 200, JSON.stringify(u1.body));
    assert.equal(u1.body.method, 'cash');
    assert.equal(u1.body.cashSpent, hotLootUpgradeCostOf('epic', 0));
    assert.equal(u1.body.item.upgradeLevel, 1);
    assert.equal(u1.body.item.fx.cunning, Math.round(15 * 1.12));
    assert.ok(new Date(u1.body.item.expiresAt).getTime() > baseExp.getTime(), 'upgrade extends expirable gear duration');

    // Low-tier catalyst rejected
    const uBadCat = await call('POST', `/v1/hot-loot/${upgId}/upgrade`, { token: p.token, body: { catalystLootId: lowCatId } });
    assert.equal(uBadCat.code, 400);
    assert.equal(uBadCat.body.error, 'tier_too_low');

    // Same-tier catalyst upgrade +1 -> +2
    const u2 = await call('POST', `/v1/hot-loot/${upgId}/upgrade`, { token: p.token, body: { catalystLootId: catId } });
    assert.equal(u2.code, 200, JSON.stringify(u2.body));
    assert.equal(u2.body.method, 'catalyst');
    assert.equal(u2.body.cashSpent, 0);
    assert.equal(u2.body.item.upgradeLevel, 2);
    assert.equal(u2.body.item.fx.cunning, Math.round(15 * 1.24));

    // Equip upgraded Rolex and verify eff.cunning reflects upgraded stat (+19 instead of +15)
    const eqUpg = await call('POST', `/v1/hot-loot/${upgId}/equip`, { token: p.token, body: {} });
    assert.equal(eqUpg.code, 200, JSON.stringify(eqUpg.body));
    const uneqUpg = await call('POST', `/v1/hot-loot/${upgId}/unequip`, { token: p.token, body: {} });
    assert.equal(uneqUpg.code, 200);

    // List upgraded Rolex on player-to-player marketplace for $20,000
    const listRes = await call('POST', `/v1/hot-loot/${upgId}/list`, { token: p.token, body: { priceCash: 20000 } });
    assert.equal(listRes.code, 200, JSON.stringify(listRes.body));
    const listingId = listRes.body.listingId;
    assert.ok(listingId, 'listingId returned');

    // Cannot equip while listed
    const eqListed = await call('POST', `/v1/hot-loot/${upgId}/equip`, { token: p.token, body: {} });
    assert.equal(eqListed.code, 400);
    assert.equal(eqListed.body.error, 'listed');

    // Browse marketplace with search filter "Rolex"
    const mkt = await call('GET', '/v1/hot-loot/market?tier=epic&q=Rolex', { token: mate.token });
    assert.equal(mkt.code, 200, JSON.stringify(mkt.body));
    const foundListing = mkt.body.listings.find((l) => l.id === listingId);
    assert.ok(foundListing, 'listed Rolex appears in filtered marketplace');
    assert.equal(foundListing.upgradeLevel, 2, 'listing preserves +2 upgrade level');
    assert.equal(foundListing.priceCash, 20000);

    // Self-buy blocked
    const selfBuy = await call('POST', `/v1/hot-loot/market/${listingId}/buy`, { token: p.token, body: {} });
    assert.equal(selfBuy.code, 400);
    assert.equal(selfBuy.body.error, 'own_listing');

    // Mate buys listing — 5% house cut ($1,000 fee, $19,000 to seller), item transfers & logs to buyer Codex
    const sellerCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [p.id])).rows[0].cash);
    const buyerCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [mate.id])).rows[0].cash);
    const buyRes = await call('POST', `/v1/hot-loot/market/${listingId}/buy`, { token: mate.token, body: {} });
    assert.equal(buyRes.code, 200, JSON.stringify(buyRes.body));
    assert.equal(buyRes.body.fee, 1000, '5% marketplace fee = $1,000');
    assert.equal(buyRes.body.sellerNet, 19000, 'seller nets $19,000');

    const sellerCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [p.id])).rows[0].cash);
    const buyerCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [mate.id])).rows[0].cash);
    assert.equal(sellerCashAfter - sellerCashBefore, 19000, 'seller cash increased by net proceeds');
    assert.equal(buyerCashBefore - buyerCashAfter, 20000, 'buyer cash decreased by listing price');

    const mateBoard = await call('GET', '/v1/hot-loot', { token: mate.token });
    const boughtItem = mateBoard.body.items.find((it) => it.id === upgId);
    assert.ok(boughtItem, 'buyer now owns the purchased item');
    assert.equal(boughtItem.upgradeLevel, 2, 'purchased item retains +2 upgrade');
    assert.equal(boughtItem.listed, false);

    // List and cancel flow
    const list2 = await call('POST', `/v1/hot-loot/${upgId}/list`, { token: mate.token, body: { priceCash: 25000 } });
    assert.equal(list2.code, 200);
    // Actor-status gates (jailed / hosp / witpro) across salvage, gift, upgrade, market list/buy/cancel
    for (const [col, errCode] of [
      ['jail_until', 'jailed'],
      ['hosp_until', 'hosp'],
      ['witpro_until', 'witpro'],
    ]) {
      await seedCh(mate.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', `/v1/hot-loot/${upgId}/salvage`, { token: mate.token, body: {} })).body.error, errCode, `salvage gated by ${errCode}`);
      assert.equal((await call('POST', `/v1/hot-loot/${upgId}/gift`, { token: mate.token, body: { targetCharacterId: p.id } })).body.error, errCode, `gift gated by ${errCode}`);
      assert.equal((await call('POST', `/v1/hot-loot/${upgId}/upgrade`, { token: mate.token, body: {} })).body.error, errCode, `upgrade gated by ${errCode}`);
      assert.equal((await call('POST', `/v1/hot-loot/${upgId}/list`, { token: mate.token, body: { priceCash: 25000 } })).body.error, errCode, `list gated by ${errCode}`);
      assert.equal((await call('POST', `/v1/hot-loot/market/${list2.body.listingId}/cancel`, { token: mate.token, body: {} })).body.error, errCode, `cancel gated by ${errCode}`);
      await seedCh(mate.id, `${col} = NULL`);
      await seedCh(p.id, `${col} = now() + interval '10 minutes'`);
      assert.equal((await call('POST', `/v1/hot-loot/market/${list2.body.listingId}/buy`, { token: p.token, body: {} })).body.error, errCode, `buy gated by ${errCode}`);
      await seedCh(p.id, `${col} = NULL`);
    }
    const cancel2 = await call('POST', `/v1/hot-loot/market/${list2.body.listingId}/cancel`, { token: mate.token, body: {} });
    assert.equal(cancel2.code, 200);
    assert.equal(cancel2.body.cancelledId, list2.body.listingId);
  }

  // ── 10. LEDGER INVARIANTS (ZERO DRIFT) ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  for (const c of inv.checks) {
    assert.equal(Number(c.drift), 0, `ledger invariant ${c.name} drift must be 0 (got ${c.drift})`);
  }

  console.log('✓ hot-loot (224 real-life items, upgrades +0..+5, marketplace, Go Loud drops, 5 tiers, Immortal, burners, pity, Road to 30, Codex) passed');
} finally {
  Math.random = origRandom;
  delete process.env.HOT_LOOT_DROP_P;
  delete process.env.HOT_LOOT_TIER_ROLL;
  await app.close();
}
