process.env.MOD_KEY = 'test-mod-key';
import assert from 'node:assert';
import { buildServer } from './server-fixture.js';
import { BOXING, ESTATE, PACING, SPEAKEASY, STABLE, speakeasyTierOf } from '../src/rules.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { estateBonusesOf } from '../src/estate.ts';
import { resolveMainEvent, sweepMainEvents } from '../src/boxing.ts';
import { sweepStakes } from '../src/stable.ts';
import { playTable } from '../src/speakeasy.ts';
import { withTwoCharacters } from '../src/game.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: body,
  });
  return { code: res.statusCode, body: res.json() };
};

const meOf = async (token) => (await call('GET', '/v1/me', { token })).body.character;
const mk = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', { token, body: { name } });
  const ch = await meOf(token);
  const aid = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [ch.id])).rows[0].account_id;
  return { token, id: ch.id, aid };
};

let cashDrift = 0;
let omrDrift = 0;
const grantCash = async (id, n) => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [id, n]);
  cashDrift += n;
};
const grantOmr = async (aid, n) => {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [aid, n]);
  omrDrift += n;
};
const lvlRespect = (lvl) => PACING.LEVEL_DIVISOR * (lvl - 1) * (lvl - 1);
const dailyCounter = async (charId, key) => {
  const row = (await pool.query('SELECT counters FROM daily_progress WHERE character_id=$1 ORDER BY day DESC LIMIT 1', [charId])).rows[0];
  if (!row) return 0;
  return Number(JSON.parse(row.counters)[key] || 0);
};

// ════════════════════════════════════════════════════════════════════════════
// 1. ESTATE — ALL 6 STAFF, ALL 9 PREVIOUSLY-COSMETIC FEATURES, GALA REWARDS
// ════════════════════════════════════════════════════════════════════════════
const host = await mk('Palazzo Boss');
const guest = await mk('Gala Guest');
await grantOmr(host.aid, 100000);
await pool.query("UPDATE account_persistent SET made_until = now() + interval '30 days' WHERE account_id=$1", [host.aid]);

// Upgrade all the way to Tier 6 (The Palazzo)
for (let t = 1; t <= 6; t++) {
  const up = await call('POST', '/v1/estate/upgrade', { token: host.token });
  assert.equal(up.code, 200, `upgrade to tier ${t}`);
}
// Unlock all 9 previously-cosmetic features
const nineFeatures = ['wine_cellar', 'garden', 'show_garage', 'study', 'chapel', 'ballroom', 'menagerie', 'gallery', 'observatory'];
for (const fid of nineFeatures) {
  const f = await call('POST', `/v1/estate/feature/${fid}`, { token: host.token });
  assert.equal(f.code, 200, `unlock feature ${fid}`);
}
// Hire all 6 staff (settle any sub-cent rounding between hires if needed)
const sixStaff = ['groundskeeper', 'butler', 'sommelier', 'curator', 'house_capo', 'archivist'];
for (const sid of sixStaff) {
  const s = await call('POST', `/v1/estate/staff/${sid}`, { token: host.token });
  assert.equal(s.code, 200, `hire staff ${sid}: ${JSON.stringify(s.body)}`);
}

// Verify estateBoard surfaces activeBonuses + effect text on all features & staff
let estBoard = (await call('GET', '/v1/estate', { token: host.token })).body;
assert.ok(estBoard.activeBonuses, 'estateBoard exposes activeBonuses');
assert.ok(estBoard.features.every((f) => typeof f.effect === 'string' && f.effect.length > 5), 'every estate feature has effect text');
assert.ok(estBoard.household.catalog.every((s) => typeof s.effect === 'string' && s.effect.length > 5), 'every estate staff catalog entry has effect text');
assert.ok(estBoard.household.staff.every((s) => typeof s.effect === 'string' && s.effect.length > 5), 'every hired staff entry has effect text');

// Verify every single bonus field when fully stocked & wages current
let bonuses = await estateBonusesOf(pool, host.aid);
assert.equal(bonuses.tier, 6);
assert.equal(bonuses.activeStaff.length, 6);
assert.equal(bonuses.energyCapBonus, 2, 'butler +2 energy cap');
assert.equal(bonuses.crimeAndTradePrestigeMult, 1, 'no gala buff yet');
assert.equal(bonuses.kitchenAndSpeakeasyMult, 1.1, 'wine_cellar +10%');
assert.equal(bonuses.heatDecayMult, 1.1, 'garden +10% heat decay');
assert.equal(bonuses.scrutinyCutMult, 0.874, 'garden 0.95 * groundskeeper 0.92');
assert.equal(bonuses.racePowerMult, 1.04, 'show_garage +4%');
assert.equal(bonuses.xpGainMult, 1.18, 'study +8% + archivist +10%');
assert.equal(bonuses.hospRecoveryMult, 1.1, 'chapel +10%');
assert.equal(bonuses.boxingTrainMult, 1.16, 'ballroom +10% + house_capo +6%');
assert.equal(bonuses.stableFormMult, 1.13, 'menagerie +8% + groundskeeper +5%');
assert.equal(bonuses.marketPrestigeMult, 1.05, 'gallery +5%');
assert.equal(bonuses.ambushEvasionBonus, 0.08, 'observatory +8%');
assert.equal(bonuses.hotLootLuckMult, 1.1, 'curator +10%');
assert.equal(bonuses.defenseCombatMult, 1.06, 'house_capo +6%');
assert.equal(bonuses.speakeasyGuestBonus, 0.1, 'sommelier +10%');
assert.equal(bonuses.galaRespectMult, 1.25, 'ballroom +15% + butler +10%');
assert.equal(bonuses.galaBuffActive, false);

// Delinquent wages pause ALL staff bonuses while keeping feature bonuses intact
await pool.query("UPDATE estates SET staff_paid_at = now() - interval '2 days' WHERE account_id=$1", [host.aid]);
const delinq = await estateBonusesOf(pool, host.aid);
assert.deepEqual(delinq.activeStaff, [], 'delinquent wages deactivate all staff');
assert.equal(delinq.energyCapBonus, 0, 'butler paused when delinquent');
assert.equal(delinq.scrutinyCutMult, 0.95, 'garden stays active, groundskeeper paused');
assert.equal(delinq.xpGainMult, 1.08, 'study stays active, archivist paused');
assert.equal(delinq.boxingTrainMult, 1.1, 'ballroom stays active, house_capo paused');
assert.equal(delinq.stableFormMult, 1.08, 'menagerie stays active, groundskeeper paused');
assert.equal(delinq.hotLootLuckMult, 1, 'curator paused');
assert.equal(delinq.defenseCombatMult, 1, 'house_capo paused');
assert.equal(delinq.speakeasyGuestBonus, 0, 'sommelier paused');
assert.equal(delinq.galaRespectMult, 1.15, 'ballroom stays active, butler paused');

// Pay wages -> all 6 staff bonuses resume
const paidWages = await call('POST', '/v1/estate/wages', { token: host.token });
assert.equal(paidWages.code, 200, 'wages settled');
bonuses = await estateBonusesOf(pool, host.aid);
assert.equal(bonuses.activeStaff.length, 6, 'all 6 staff reactivated after wage payment');

// Host a gala and attend it as guest -> cash-neutral respect/energy/nerve + 2h galaBuffActive + Hot Loot
process.env.HOT_LOOT_ACTIVITY_DROP_P = '1';
const throwRes = await call('POST', '/v1/estate/gala', { token: host.token });
assert.equal(throwRes.code, 200, 'gala hosted');
assert.ok(throwRes.body.hotLoot, 'gala host receives Hot Loot when drop guaranteed');

await pool.query('UPDATE characters SET respect=$2, energy=20, nerve=2 WHERE id=$1', [guest.id, lvlRespect(12)]);
const guestBefore = await meOf(guest.token);
const attendRes = await call('POST', '/v1/estate/gala/attend', { token: guest.token, body: { hostId: host.id } });
delete process.env.HOT_LOOT_ACTIVITY_DROP_P;
assert.equal(attendRes.code, 200, 'guest attended gala');
const expectedGalaRep = Math.min(120, Math.round(35 * (1 + 6 * 0.15) * 1.25)); // 83
assert.equal(attendRes.body.guestReward.respect, expectedGalaRep, 'gala respect scaled by host tier & ballroom+butler');
assert.equal(attendRes.body.guestReward.energy, 15, 'gala restored +15 energy');
assert.equal(attendRes.body.guestReward.nerve, 10, 'gala restored +10 nerve');
assert.equal(attendRes.body.guestReward.buffHours, 2, '2h gala buff');
assert.ok(attendRes.body.hotLoot, 'gala guest receives Hot Loot when drop guaranteed');
const guestAfter = await meOf(guest.token);
assert.equal(guestAfter.cash, guestBefore.cash, 'gala attend is 100% cash-neutral');
assert.ok(guestAfter.respect >= guestBefore.respect + expectedGalaRep, 'respect landed');
assert.equal(guestAfter.energy, guestBefore.energy + 15, 'energy restored');
assert.equal(guestAfter.nerve, guestBefore.nerve + 10, 'nerve restored');

// Verify 2h gala buff active and expires after 2h
let guestBonuses = await estateBonusesOf(pool, guest.aid);
assert.equal(guestBonuses.galaBuffActive, true, 'gala buff active within 2h');
assert.equal(guestBonuses.crimeAndTradePrestigeMult, 1.05, '+5% crime & trade prestige buff active');
await pool.query("UPDATE gala_guests SET at = now() - interval '3 hours' WHERE guest_account=$1", [guest.aid]);
guestBonuses = await estateBonusesOf(pool, guest.aid);
assert.equal(guestBonuses.galaBuffActive, false, 'gala buff expired after 2h');
assert.equal(guestBonuses.crimeAndTradePrestigeMult, 1, 'prestige mult back to 1 after expiry');

// ════════════════════════════════════════════════════════════════════════════
// 2. BOXING — STYLES, 3-PHASE SIMULATION, ESTATE TRAIN MULT, HOT LOOT, DAILY
// ════════════════════════════════════════════════════════════════════════════
await pool.query('UPDATE characters SET respect=$2, energy=100 WHERE id=$1', [host.id, lvlRespect(15)]);
await pool.query('UPDATE characters SET respect=$2, energy=100 WHERE id=$1', [guest.id, lvlRespect(15)]);
await grantCash(host.id, 2000000);
await grantCash(guest.id, 2000000);

const boxBoard = (await call('GET', '/v1/boxing', { token: host.token })).body;
assert.deepEqual(boxBoard.styles, ['balanced', 'brawler', 'counter', 'outboxer'], 'boxing board exposes styles');
assert.ok(boxBoard.npcTiers.every((t) => t.power > 0 && t.chin > 0 && t.speed > 0 && t.style), 'NPC tiers expose differentiated stat profiles + styles');

const fHost = (await call('POST', '/v1/boxing/recruit', { token: host.token, body: { name: 'Iron Mike' } })).body.id;
const fGuest = (await call('POST', '/v1/boxing/recruit', { token: guest.token, body: { name: 'Glass Joe' } })).body.id;

// Estate boxingTrainMult (1.16) discounts training cost and ledgers exact cost
await pool.query('UPDATE fighters SET power=10, chin=10, speed=10 WHERE id=$1', [fHost]);
const preTrainCash = (await meOf(host.token)).cash;
const trBox = await call('POST', '/v1/boxing/train', { token: host.token, body: { fighter: fHost, stat: 'power' } });
assert.equal(trBox.code, 200, 'boxing train succeeded');
assert.equal(trBox.body.estateMult, 1.16, 'ballroom + house_capo boxingTrainMult applied');
assert.equal(trBox.body.spent, Math.round(BOXING.TRAIN_COST / 1.16), 'estate training efficiency discount applied');
assert.equal((await meOf(host.token)).cash, preTrainCash - trBox.body.spent, 'exact discounted cost deducted');

// Invalid style rejected
assert.equal((await call('POST', '/v1/boxing/exhibition', { token: host.token, body: { fighter: fHost, tier: 'clubfighter', style: 'karate' } })).body.error, 'bad_style');

// Exhibition with explicit style returns 3-round breakdown + bumps daily boxing counter
await pool.query('UPDATE fighters SET power=25, chin=25, speed=25 WHERE id=$1', [fHost]);
const exRes = await call('POST', '/v1/boxing/exhibition', { token: host.token, body: { fighter: fHost, tier: 'clubfighter', style: 'outboxer' } });
assert.equal(exRes.code, 200);
assert.equal(exRes.body.win, true);
assert.equal(exRes.body.style, 'outboxer');
assert.equal(exRes.body.rounds.length, 3, 'exhibition returns 3-phase round breakdown');
assert.ok(exRes.body.rounds.every((r) => typeof r.round === 'number' && r.winner && r.note), 'rounds carry round/winner/note');
assert.equal(await dailyCounter(host.id, 'boxing'), 1, 'exhibition bumped daily boxing counter');

// PvP bout with style + Title Belt Hot Loot
await pool.query('UPDATE fighters SET exhib_at=NULL WHERE id=$1', [fHost]);
await pool.query('UPDATE fighters SET power=6, chin=6, speed=6 WHERE id=$1', [fGuest]);
await call('POST', '/v1/boxing/list', { token: guest.token, body: { fighter: fGuest, stake: 50000 } });
process.env.HOT_LOOT_ACTIVITY_DROP_P = '1';
const pvpRes = await call('POST', `/v1/boxing/fight/${guest.id}`, {
  token: host.token,
  body: { myFighter: fHost, theirFighter: fGuest, stake: 10000, style: 'brawler', opponentStyle: 'counter' },
});
delete process.env.HOT_LOOT_ACTIVITY_DROP_P;
assert.equal(pvpRes.code, 200);
assert.equal(pvpRes.body.win, true);
assert.equal(pvpRes.body.belt, true, 'claimed vacant title');
assert.equal(pvpRes.body.rounds.length, 3, 'PvP bout returns 3-round summary');
assert.ok(pvpRes.body.hotLoot, 'title belt win awarded Hot Loot');
assert.equal(await dailyCounter(host.id, 'boxing'), 2, 'PvP bout bumped daily boxing counter');

// Main Event with style + Hot Loot on resolution (R2-H6-009: reigning champ must defend via callout/PvP, so book non-champ contender)
// R4-H2-005: Main Event Hot Loot / legend / vacant-belt awards require genuine two-sided spectator betting action.
const fHost2 = (await call('POST', '/v1/boxing/recruit', { token: host.token, body: { name: 'Contender Kid' } })).body.id;
await pool.query('UPDATE fighters SET power=25, chin=25, speed=25 WHERE id=$1', [fHost2]);
await pool.query('UPDATE fighters SET exhib_at=NULL, injured_until=NULL WHERE id IN ($1,$2)', [fHost2, fGuest]);
const annRes = await call('POST', `/v1/boxing/announce/${guest.id}`, {
  token: host.token,
  body: { myFighter: fHost2, theirFighter: fGuest, style: 'counter', opponentStyle: 'outboxer' },
});
assert.equal(annRes.code, 200);
assert.equal(annRes.body.style, 'counter');
const specA = await mk('Ringside Sharp');
const specB = await mk('Ringside Underdog');
await grantCash(specA.id, 50000);
await grantCash(specB.id, 50000);
assert.equal((await call('POST', `/v1/boxing/bout/${annRes.body.bout}/bet`, { token: specA.token, body: { fighter: fHost2, amount: 10000 } })).code, 200);
assert.equal((await call('POST', `/v1/boxing/bout/${annRes.body.bout}/bet`, { token: specB.token, body: { fighter: fGuest, amount: 10000 } })).code, 200);
await pool.query("UPDATE boxing_bouts SET resolves_at = now() - interval '1 minute' WHERE id=$1", [annRes.body.bout]);
process.env.HOT_LOOT_ACTIVITY_DROP_P = '1';
const meClient = await pool.connect();
let mainRes;
try {
  await meClient.query('BEGIN');
  mainRes = await resolveMainEvent(meClient, annRes.body.bout);
  await meClient.query('COMMIT');
} finally {
  meClient.release();
  delete process.env.HOT_LOOT_ACTIVITY_DROP_P;
}
assert.equal(mainRes.rounds.length, 3, 'Main Event resolved via 3-phase tactical simulation');
assert.ok(mainRes.hotLoot, 'Main Event winner awarded Hot Loot');

// ════════════════════════════════════════════════════════════════════════════
// 3. THE STABLE — TRACK CONDITIONS, TACTICS, ESTATE MULT, STAKES REWARDS
// ════════════════════════════════════════════════════════════════════════════
const stBoard = (await call('GET', '/v1/stable', { token: host.token })).body;
assert.deepEqual(stBoard.tactics, ['balanced', 'front_run', 'stalk', 'closer'], 'stable board exposes pacing tactics');
assert.equal(stBoard.meets.dog[0].trackCondition, 'sprint_dirt', 'maiden is sprint_dirt');
assert.equal(stBoard.meets.dog[1].trackCondition, 'turf_distance', 'graded is turf_distance');
assert.equal(stBoard.meets.dog[2].trackCondition, 'mud_clutch', 'derby is mud_clutch');
assert.ok(['sprint_dirt', 'turf_distance', 'mud_clutch'].includes(stBoard.matchTrackCondition), 'matchTrackCondition present');

const sprinter = (await call('POST', '/v1/stable/buy', { token: host.token, body: { kind: 'dog', name: 'Bullet Sprint' } })).body.id;
await pool.query('UPDATE racers SET speed=10, stamina=10, heart=10 WHERE id=$1', [sprinter]);
const preStTrain = (await meOf(host.token)).cash;
const trSt = await call('POST', `/v1/stable/train/${sprinter}`, { token: host.token, body: { stat: 'speed' } });
assert.equal(trSt.code, 200);
assert.equal(trSt.body.estateMult, 1.13, 'menagerie + groundskeeper stableFormMult applied');
assert.equal(trSt.body.spent, Math.round(STABLE.TRAIN_COST / 1.13), 'estate stable training discount applied');
assert.equal((await meOf(host.token)).cash, preStTrain - trSt.body.spent);

// Invalid tactic rejected
assert.equal((await call('POST', `/v1/stable/circuit/${sprinter}`, { token: host.token, body: { meet: 'maiden', tactic: 'gallop' } })).body.error, 'bad_tactic');

// Sprinter shines on sprint_dirt with front_run vs mud_clutch with front_run
await pool.query('UPDATE racers SET speed=25, stamina=8, heart=8 WHERE id=$1', [sprinter]);
const circSprint = await call('POST', `/v1/stable/circuit/${sprinter}`, { token: host.token, body: { meet: 'maiden', tactic: 'front_run' } });
assert.equal(circSprint.code, 200);
assert.equal(circSprint.body.trackCondition, 'sprint_dirt');
assert.equal(circSprint.body.tactic, 'front_run');
assert.equal(circSprint.body.estateMult, 1.13);
// weighted: 1.35*25 + 0.8*8 + 0.85*8 = 46.95; * 1.08 (front_run on sprint_dirt) * 1.13 (estate) = 57.3
assert.ok(circSprint.body.effectiveForm > 56 && circSprint.body.effectiveForm < 58.5, `sprint effectiveForm expected ~57.3, got ${circSprint.body.effectiveForm}`);
assert.equal(await dailyCounter(host.id, 'stable'), 1, 'circuit race bumped daily stable counter');

await pool.query('UPDATE racers SET circuit_at=NULL, injured_until=NULL WHERE id=$1', [sprinter]);
const circMud = await call('POST', `/v1/stable/circuit/${sprinter}`, { token: host.token, body: { meet: 'derby', tactic: 'front_run' } });
assert.equal(circMud.code, 200);
assert.equal(circMud.body.trackCondition, 'mud_clutch');
assert.ok(circSprint.body.effectiveForm > circMud.body.effectiveForm + 10, 'track condition & tactic meaningfully differentiate the same racer');

// Stakes win -> +120 respect, racer_wins++, gambling mastery XP, GUARANTEED rare+ Hot Loot (NO env override!)
const st1 = await mk('Stakes Winner');
const st2 = await mk('Stakes Two');
const st3 = await mk('Stakes Three');
for (const s of [st1, st2, st3]) {
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [s.id, lvlRespect(12)]);
  await grantCash(s.id, 400000);
}
const sr1 = (await call('POST', '/v1/stable/buy', { token: st1.token, body: { kind: 'horse', name: 'Crown Jewel' } })).body.id;
const sr2 = (await call('POST', '/v1/stable/buy', { token: st2.token, body: { kind: 'dog', name: 'Slow Poke' } })).body.id;
const sr3 = (await call('POST', '/v1/stable/buy', { token: st3.token, body: { kind: 'dog', name: 'Mud Runner' } })).body.id;
await pool.query('UPDATE racers SET speed=25, stamina=25, heart=25 WHERE id=$1', [sr1]);
await pool.query('UPDATE racers SET speed=6, stamina=6, heart=6 WHERE id IN ($1,$2)', [sr2, sr3]);

const en1 = await call('POST', `/v1/stable/stakes/${sr1}`, { token: st1.token, body: { tactic: 'stalk' } });
assert.equal(en1.code, 200);
assert.ok(['sprint_dirt', 'turf_distance', 'mud_clutch'].includes(en1.body.trackCondition), 'stakes entry returns trackCondition');
await call('POST', `/v1/stable/stakes/${sr2}`, { token: st2.token });
await call('POST', `/v1/stable/stakes/${sr3}`, { token: st3.token });
const stakesBoard = (await call('GET', '/v1/stable', { token: st1.token })).body.stakes;
assert.equal(stakesBoard.trackCondition, en1.body.trackCondition, 'board and entry agree on stakes trackCondition');

const st1RepPre = (await meOf(st1.token)).respect;
const st1WinsPre = Number((await pool.query('SELECT racer_wins FROM account_persistent WHERE account_id=$1', [st1.aid])).rows[0].racer_wins);
const st1MasteryPre = Number((await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='gambling'", [st1.id])).rows[0]?.xp || 0);
const st1LootPre = Number((await pool.query('SELECT COUNT(*) n FROM character_hot_loot WHERE character_id=$1', [st1.id])).rows[0].n);

await pool.query("UPDATE stakes_races SET resolves_at = now() - interval '1 minute' WHERE id=$1", [en1.body.stakes]);
delete process.env.HOT_LOOT_ACTIVITY_DROP_P; // prove guaranteed drop WITHOUT env override
const sweptStakes = await sweepStakes(pool);
assert.equal(sweptStakes.resolved, 1);

const st1RepPost = (await meOf(st1.token)).respect;
const st1WinsPost = Number((await pool.query('SELECT racer_wins FROM account_persistent WHERE account_id=$1', [st1.aid])).rows[0].racer_wins);
const st1MasteryPost = Number((await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='gambling'", [st1.id])).rows[0]?.xp || 0);
const st1LootRows = (await pool.query('SELECT tier, source FROM character_hot_loot WHERE character_id=$1', [st1.id])).rows;
assert.equal(st1RepPost, st1RepPre + 120, 'stakes win awards +120 respect');
assert.equal(st1WinsPost, st1WinsPre + 1, 'stakes win increments account_persistent.racer_wins');
assert.ok(st1MasteryPost > st1MasteryPre, 'stakes win awards gambling mastery XP');
assert.equal(st1LootRows.length, st1LootPre + 1, 'stakes win awards guaranteed Hot Loot');
assert.ok(['rare', 'epic', 'immortal'].includes(st1LootRows[0].tier), `stakes Hot Loot must be rare+, got ${st1LootRows[0].tier}`);

// ════════════════════════════════════════════════════════════════════════════
// 4. THE SPEAKEASY — CELLAR BUFFS, TONIC + SOMMELIER, STANDOVER, BET TYPES
// ════════════════════════════════════════════════════════════════════════════
await pool.query("UPDATE characters SET loc='neon', respect=$2 WHERE id=$1", [host.id, lvlRespect(20)]);
await pool.query("UPDATE characters SET loc='neon', respect=$2 WHERE id=$1", [guest.id, lvlRespect(20)]);
await grantCash(host.id, 3000000);
await grantCash(guest.id, 3000000);

const openClub = await call('POST', '/v1/speakeasy/neon/open', { token: host.token });
assert.equal(openClub.code, 200);

// Stock the cellar with 5 units of gin
await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 10)", [host.id]);
const stockRes = await call('POST', '/v1/speakeasy/neon/stock', { token: host.token, body: { goodId: 'gin' } });
assert.equal(stockRes.code, 200);
assert.equal(stockRes.body.cellarUnits, 10);
assert.equal(stockRes.body.effects.incomeBonusPct, 15);
assert.equal(stockRes.body.effects.standoverDefBonusPct, 20);

// Passive income boosted by +15% (cellar) * +10% (host wine_cellar Estate feature) = 1.265x!
await pool.query("UPDATE speakeasies SET income_at = now() - interval '25 hours' WHERE district_id='neon'");
const hostSheet = await meOf(host.token);
assert.equal(hostSheet.speakeasy.incomeMult, 1.265, 'cellar +15% and wine_cellar +10% combine to 1.265x');
const expectedGross = Math.floor(speakeasyTierOf(0).incomePerHr * 1.265 * SPEAKEASY.INCOME_CAP_MS / 3600000);
const collectRes = await call('POST', '/v1/speakeasy/collect', { token: host.token });
assert.equal(collectRes.code, 200);
assert.equal(collectRes.body.gross, expectedGross, 'collected income reflects cellar + wine_cellar multiplier');
assert.equal(collectRes.body.cellarBoostActive, true);
assert.equal(collectRes.body.wineCellarActive, true);

// Visitor to stocked club receives tonic (+10 energy, +5 nerve bonus) enhanced by host Sommelier (+10% -> +11 energy, +6 nerve bonus)!
await pool.query('UPDATE characters SET energy=10, nerve=1, heat=20 WHERE id=$1', [guest.id]);
process.env.HOT_LOOT_ACTIVITY_DROP_P = '1';
const visitRes = await call('POST', '/v1/speakeasy/neon/round', { token: guest.token, body: { round: 'round' } });
delete process.env.HOT_LOOT_ACTIVITY_DROP_P;
assert.equal(visitRes.code, 200);
assert.equal(visitRes.body.energyRestored, 11, 'stocked cellar + host sommelier restored +11 energy');
assert.equal(visitRes.body.tonic.sommelierBoosted, true, 'sommelier boost flagged');
assert.equal(visitRes.body.tonic.nerveBonus, 6, 'sommelier-enhanced +6 nerve tonic bonus');
assert.ok(visitRes.body.nerveRestored >= 14, `base +8 + tonic +6 nerve restored (got ${visitRes.body.nerveRestored})`);
assert.ok(visitRes.body.hotLoot, 'speakeasy visit awards Hot Loot chance');
assert.ok(await dailyCounter(guest.id, 'speakeasy') >= 1, 'speakeasy visit bumped daily counter');

// Standover defense: symmetric defender skills/mastery + cellar (+20%) + house_capo (+6%) lowers attacker odds
const attacker = await mk('Leaner Louie');
await pool.query("UPDATE characters SET loc='neon', respect=$2, muscle=40, cunning=40 WHERE id=$1", [attacker.id, lvlRespect(20)]);
await pool.query('UPDATE characters SET muscle=40, cunning=40 WHERE id=$1', [host.id]);
await pool.query("UPDATE account_persistent SET made_until = now() + interval '30 days' WHERE account_id=$1", [attacker.aid]);
await grantCash(attacker.id, 5000000);
// Give host bruiser skill + level-25 muscle mastery
await pool.query("INSERT INTO character_skills (character_id, skill_id) VALUES ($1, 'bruiser') ON CONFLICT DO NOTHING", [host.id]);
await pool.query("INSERT INTO masteries (character_id, track_id, xp) VALUES ($1, 'muscle', 10000) ON CONFLICT (character_id, track_id) DO UPDATE SET xp=10000", [host.id]);

// Run standover with cellar stocked + host skills/mastery/house_capo
const soDefended = await call('POST', '/v1/speakeasy/neon/standover', { token: attacker.token });
assert.equal(soDefended.code, 200);
assert.equal(soDefended.body.cellarDefended, true);
assert.ok(soDefended.body.chance < SPEAKEASY.STANDOVER.BASE_P, `stocked cellar + defender skills/mastery/house_capo reduced standover chance below base 0.35 (got ${soDefended.body.chance})`);
// If attacker happened to win, restore host ownership to test unstocked comparison cleanly
if (soDefended.body.won) {
  await pool.query("UPDATE speakeasies SET owner_character=$1, shut_until=NULL WHERE district_id='neon'", [host.id]);
}
await pool.query("UPDATE speakeasies SET standover_cd_until=NULL, cellar_units=0 WHERE district_id='neon'");
await pool.query("DELETE FROM character_skills WHERE character_id=$1", [host.id]);
await pool.query("DELETE FROM masteries WHERE character_id=$1 AND track_id='muscle'", [host.id]);
await pool.query("UPDATE estates SET staff_paid_at = now() - interval '2 days' WHERE account_id=$1", [host.aid]);
const soBare = await call('POST', '/v1/speakeasy/neon/standover', { token: attacker.token });
assert.equal(soBare.code, 200);
assert.equal(soBare.body.cellarDefended, false);
assert.ok(soBare.body.chance > soDefended.body.chance, `unstocked/unskilled defense chance (${soBare.body.chance}) > fully defended chance (${soDefended.body.chance})`);
if (soBare.body.won) {
  await pool.query("UPDATE speakeasies SET owner_character=$1, shut_until=NULL WHERE district_id='neon'", [host.id]);
}

// playTable betType: classic (2x), high_roller (3x), safe_hand (1.5x), bad_bet_type rejected
const spBoard = (await call('GET', '/v1/speakeasy', { token: guest.token })).body;
assert.equal(spBoard.table.betTypes.length, 3, 'speakeasy board exposes all 3 table betTypes');

const hrRes = await withTwoCharacters(pool, guest.aid, host.id, (ch, owner, client, h) =>
  playTable(ch, owner, 'neon', 10000, client, h, 'high_roller'));
assert.equal(hrRes.betType, 'high_roller');
assert.equal(hrRes.payoutMult, 3);
if (hrRes.win) assert.equal(hrRes.payout, (10000 - hrRes.rake) * 3);

const shRes = await withTwoCharacters(pool, guest.aid, host.id, (ch, owner, client, h) =>
  playTable(ch, owner, 'neon', 10000, client, h, 'safe_hand'));
assert.equal(shRes.betType, 'safe_hand');
assert.equal(shRes.payoutMult, 1.5);
if (shRes.win) assert.equal(shRes.payout, Math.floor((10000 - shRes.rake) * 1.5));

let badBetErr = null;
try {
  await withTwoCharacters(pool, guest.aid, host.id, (ch, owner, client, h) =>
    playTable(ch, owner, 'neon', 10000, client, h, 'all_in_yolo'));
} catch (err) {
  badBetErr = err?.code || null;
}
assert.equal(badBetErr, 'bad_bet_type', 'invalid betType cleanly rejected');

// ════════════════════════════════════════════════════════════════════════════
// 5. §10.4 LEDGER INVARIANTS — ZERO UNEXPECTED DRIFT ACROSS ALL 4 SYSTEMS
// ════════════════════════════════════════════════════════════════════════════
const inv = await runLedgerInvariants(pool, { alert: false });
assert.ok(inv.checks.find((c) => c.name === 'reason vocabulary').ok, 'reason vocabulary closed');
assert.ok(inv.checks.find((c) => c.name === 'stakes escrow').ok, 'stakes escrow reconciled');
assert.ok(inv.checks.find((c) => c.name === 'boxing bet escrow').ok, 'boxing bet escrow reconciled');
assert.equal(inv.checks.find((c) => c.name === 'character cash').drift, cashDrift, 'character cash drift equals exact test grants');
assert.equal(inv.checks.find((c) => c.name === '$OMR conservation').drift, omrDrift, '$OMR conservation drift equals exact test grants');

console.log('✅ depth-wave-2-worker-b test passed — Estate (all 6 staff + 9 features + delinquency + gala rewards/2h buff), Boxing (3-phase sim + styles + estate train + title/main Hot Loot + daily), Stable (track conditions + tactics + estate form + Stakes +120 rep/legend/mastery/rare+ Hot Loot + daily), Speakeasy (cellar +15%/+10% income + tonic/sommelier + symmetric standover + betTypes + Hot Loot + daily), and §10.4 conservation.');
await app.close();
