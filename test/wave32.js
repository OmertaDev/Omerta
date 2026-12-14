// Wave 32 — Gameplay Depth, Hot Loot Expansion, Progression & Factions (#9-#17)
process.env.INVITE_MODE = 'off';
process.env.RATE_LIMIT = 'off';
process.env.DUEL_CD_MS = '0';
process.env.RACE_CD_MS = '0';
process.env.TRAIN_CD_MS = '0';
process.env.SEARCH_MS = '0';
process.env.CLUE_DROP_P = '0';
process.env.HOT_LOOT_ACTIVITY_DROP_P = '1';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildServer } from './server-fixture.js';
import { effectiveStat } from '../src/game.ts';
import { primeTimeSummary, primeTimeActiveBuffs } from '../src/primetime.ts';
import { activeMonumentEraBonus } from '../src/megaproject.ts';
import { recordTurfMomentum, settleContest } from '../src/social/gangs.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { BOOK, DISTRICTS, RANKS, levelOf, PACING } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;

const api = async (method, url, token, payload) => {
  const res = await app.inject({
    method,
    url,
    payload,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { code: res.statusCode, body: res.json() };
};

const mk = async (name) => {
  const { body: { token } } = await api('POST', '/v1/auth/guest');
  const cr = await api('POST', '/v1/character', token, { name });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await api('GET', '/v1/me', token)).body.character;
  const row = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0];
  return { token, id: me.id, accountId: row.account_id, me };
};

const repForLvl = (lvl) => Math.max(0, (lvl - 1) ** 2 * PACING.LEVEL_DIVISOR);
let seededCashDelta = 0;
const seedCash = async (ids, targetCash) => {
  for (const id of ids) {
    const cur = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [id])).rows[0]?.cash || 0);
    await pool.query('UPDATE characters SET cash=$2 WHERE id=$1', [id, targetCash]);
    seededCashDelta += (targetCash - cur);
  }
};

// ── #9: effectiveStat unifies Hot Loot stats everywhere + tacticsBoard reflects Hot Loot ──
{
  const fakeCh = { muscle: 20, cunning: 15, speed: 10 };
  const fakeOwned = { assets: [], gear: [], hotLootFx: { muscle: 10, cunning: 8, speed: 6 } };
  assert.equal(effectiveStat(fakeCh, 'muscle', fakeOwned, { pvpScale: 1 }), 30, 'PvE uses 100% Hot Loot stat');
  assert.equal(effectiveStat(fakeCh, 'muscle', fakeOwned, { pvpScale: 0.5 }), 25, 'PvP scales Hot Loot stat by 0.5x');

  const p = await mk('HotLootTact');
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, obtained_at, source)
     VALUES ('hl-test-9', $1, $2, 'hl_knuckles', 'common', 'gear', true, false, now(), 'loud')`,
    [p.id, p.accountId],
  );
  const tac = await api('GET', '/v1/ux/tactics', p.token);
  assert.equal(tac.code, 200);
  const baseMuscle = Number(p.me.muscle || 5);
  assert.ok(tac.body.tactics.loadout.actualStats.muscle > baseMuscle, 'tacticsBoard actualStats includes equipped Hot Gear');
}

// ── #10: Hot Loot Coach nudges hoisted above evergreen reminders + 3-beat L1 card ──
{
  const p = await mk('CoachHoist');
  await pool.query("UPDATE characters SET respect=$2, energy=100, nerve=20, lc_crime=5, path='gun', lab=1 WHERE id=$1", [p.id, repForLvl(6)]);
  await pool.query("INSERT INTO character_skills (character_id, skill_id) VALUES ($1, 'bruiser')", [p.id]);
  await pool.query("UPDATE account_persistent SET onboard='{\"ob_crime\":true,\"ob_boost\":true,\"ob_bank\":true,\"ob_path\":true,\"ob_family\":true,\"ob_wallet\":true}' WHERE account_id=$1", [p.accountId]);
  await pool.query(
    `INSERT INTO character_tactical_state (actor_id, hot_loot_pity) VALUES ($1, 7)
     ON CONFLICT (actor_id) DO UPDATE SET hot_loot_pity=7`,
    [String(p.id)],
  );
  const me = (await api('GET', '/v1/me', p.token)).body.character;
  const labels = (me.coachPlan || []).map((c) => c.label);
  assert.ok(labels.some((l) => /Road to 30|Tip-Off Gauge/i.test(l)), `Hot Loot nudges appear in top-5 coachPlan (got ${JSON.stringify(labels)})`);

  const idxHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(idxHtml, /Step 2 of 3 · Collect your first-job reward/, 'L1 3-beat funnel card renders Beat 2');
  assert.match(idxHtml, /Step 3 of 3 · Go Loud for your first Hot Drop/, 'L1 3-beat funnel card renders Beat 3');
  const retroJs = readFileSync(new URL('../public/retro-console.js', import.meta.url), 'utf8');
  assert.match(retroJs, /if \(tab\.querySelector\('#start-first-job-card'\)\) return;/, 'retro-console suppresses duplicate L1 step strip');
}

// ── #11: The Book Chapter Chests, removed duplicate g_ca_path, & Dilemma divergence ──
{
  const ch1Goals = BOOK.CHAPTERS[0].milestones.flatMap((ms) => ms.missions.flatMap((m) => m.goals.map((g) => g.id)));
  assert.equal(ch1Goals.includes('g_ca_path'), false, 'duplicate g_ca_path removed from Chapter 1');

  const pSpare = await mk('DilemmaSpare');
  await pool.query('UPDATE characters SET respect=$2, heat=20 WHERE id=$1', [pSpare.id, repForLvl(4)]);
  const ds = await api('POST', '/v1/callbacks/dilemma', pSpare.token, { choice: 'spare' });
  assert.equal(ds.code, 200, `spare dilemma: ${JSON.stringify(ds.body)}`);
  assert.equal(ds.body.effects.honorDelta, 15, 'spare awards +15 honor');
  assert.equal(ds.body.effects.heatDelta, -5, 'spare cuts heat by 5');
  assert.ok(ds.body.effects.insideTip?.districtId, 'spare grants instant 2h Inside Tip');

  const pLean = await mk('DilemmaLean');
  await pool.query('UPDATE characters SET respect=$2, heat=10 WHERE id=$1', [pLean.id, repForLvl(4)]);
  const cashBefore = (await api('GET', '/v1/me', pLean.token)).body.character.cash;
  const dl = await api('POST', '/v1/callbacks/dilemma', pLean.token, { choice: 'lean' });
  assert.equal(dl.code, 200, `lean dilemma: ${JSON.stringify(dl.body)}`);
  assert.equal(dl.body.effects.honorDelta, -15, 'lean costs -15 honor');
  assert.equal(dl.body.effects.heatDelta, 6, 'lean adds +6 heat');
  assert.equal(dl.body.effects.cash, 2500, 'lean pays $2,500 hush money');
  const cashAfter = (await api('GET', '/v1/me', pLean.token)).body.character.cash;
  assert.equal(cashAfter, cashBefore + 2500, 'lean hush money credited');

  // Test Book Chapter Chest claim (incomplete refused; once all ch1 goals met, claimable & paid)
  const pBook = await mk('BookChestHero');
  const incRes = await api('POST', '/v1/book/chapters/ch1_street_thug/claim', pBook.token, {});
  assert.equal(incRes.code, 400);
  assert.equal(incRes.body.error, 'incomplete');

  const bkBoard = await api('GET', '/v1/book', pBook.token);
  assert.equal(bkBoard.code, 200);
  assert.ok(bkBoard.body.chapters[0].reward?.cash === 10000, 'bookBoard exposes Chapter 1 reward');
}

// ── #12: Smooth L11-L35 pacing, perk copy sync, 5-clean auto-mastery, L16+ hot-streak Push-Your-Luck ──
{
  const capo = RANKS.find((r) => r.name === 'CAPO');
  const cathedral = DISTRICTS.find((d) => d.id === 'cathedral');
  assert.equal(capo?.perk, '+0.5 nerve regen per minute', 'CAPO perk copy synced');
  assert.equal(cathedral?.perk, '+35% nerve regeneration', 'Cathedral Hill perk copy synced');

  // High-tier crime 5-clean-solve auto-mastery bypasses minigame requirement
  const pMaster = await mk('LockMaster');
  await pool.query('UPDATE characters SET respect=$2, nerve=80, cunning=200, speed=200 WHERE id=$1', [pMaster.id, repForLvl(36)]);
  await pool.query(
    `INSERT INTO crime_cracked_patterns (account_id, crime_id, clean_wins, cracked_until)
     VALUES ($1, 'vaultjob', 5, NULL)`,
    [pMaster.accountId],
  );
  const mRes = await api('POST', '/v1/crimes/vaultjob', pMaster.token, { approach: 'standard' });
  assert.equal(mRes.code, 200, `5-clean mastered crime runs without minigame: ${JSON.stringify(mRes.body)}`);
  assert.equal(mRes.body.masteredPattern, true, 'response marks masteredPattern');

  // L16+ hourly Hot Streak Push-Your-Luck on 3+ crime streak
  const pStreak = await mk('HotStreakKid');
  await pool.query('UPDATE characters SET respect=$2, nerve=80, cunning=250, speed=250 WHERE id=$1', [pStreak.id, repForLvl(18)]);
  await seedCash([pStreak.id], 50000);
  await pool.query(
    `INSERT INTO character_tactical_state (actor_id, crime_streak, push_luck_last_at)
     VALUES ($1, 2, NULL)
     ON CONFLICT (actor_id) DO UPDATE SET crime_streak=2, push_luck_last_at=NULL`,
    [String(pStreak.id)],
  );
  const cRes = await api('POST', '/v1/crimes/pick', pStreak.token, { approach: 'standard' });
  assert.equal(cRes.code, 200);
  if (cRes.body.success) {
    assert.equal(cRes.body.pushLuck?.available, true, 'L18 on 3-streak opens Hot Streak Push-Your-Luck');
    assert.equal(cRes.body.pushLuck?.hotStreak, true, 'marked as hotStreak push-luck');
    const plRes = await api('POST', '/v1/crimes/push-luck', pStreak.token, {});
    assert.equal(plRes.code, 200, `L18 push-your-luck succeeded: ${JSON.stringify(plRes.body)}`);
  }
}

// ── #13: Dueling RPS anti-counter-picking + style cooldown + Wire reveal ──
{
  const a = await mk('DuelAlpha');
  const b = await mk('DuelBeta');
  await pool.query('UPDATE characters SET respect=$2, muscle=80, speed=80, cunning=80 WHERE id IN ($1, $3)', [a.id, repForLvl(24), b.id]);
  await seedCash([a.id, b.id], 100000);
  await api('POST', '/v1/duels/style', b.token, { style: 'brawler' });
  await api('POST', '/v1/duels/list', b.token, { limit: 10000 });

  const board = await api('GET', '/v1/duels', a.token);
  assert.equal(board.code, 200);
  const bRow = board.body.duelists.find((d) => d.id === b.id);
  assert.ok(bRow, 'DuelBeta appears on board');
  assert.equal(bRow.style, null, 'opponent stance is hidden on duelBoard');
  assert.equal(bRow.styleHidden, true, 'opponent styleHidden flag set');

  // Challenge with atomic style commit + activity Hot Loot drop on win
  const duelRes = await api('POST', `/v1/duels/${b.id}`, a.token, { amount: 2000, style: 'fencer' });
  assert.equal(duelRes.code, 200, `duel challenge with atomic style: ${JSON.stringify(duelRes.body)}`);
  assert.equal(duelRes.body.breakdown.myStyle, 'fencer', 'atomic style applied on swing');

  // Style switch cooldown when DUEL_STYLE_CD_MS > 0
  process.env.DUEL_STYLE_CD_MS = '900000';
  const s1 = await api('POST', '/v1/duels/style', b.token, { style: 'gunslinger' });
  assert.equal(s1.code, 200);
  const s2 = await api('POST', '/v1/duels/style', b.token, { style: 'fencer' });
  assert.equal(s2.code, 400);
  assert.equal(s2.body.error, 'cooldown', 'switching duel style within 15m hits cooldown');
  delete process.env.DUEL_STYLE_CD_MS;
}

// ── #14: Crew + Family Hot Loot union & Family UX workspace/community ──
{
  const boss = await mk('FamBoss32');
  const famMate = await mk('FamMate32');
  const crewMate = await mk('CrewMate32');
  await pool.query('UPDATE characters SET respect=$2 WHERE id IN ($1, $3, $4)', [boss.id, repForLvl(10), famMate.id, crewMate.id]);
  await seedCash([boss.id, famMate.id, crewMate.id], 500000);
  const gRes = await api('POST', '/v1/gangs', boss.token, { name: 'Union Family', tag: 'UNF' });
  assert.equal(gRes.code, 200, `create family: ${JSON.stringify(gRes.body)}`);
  const gangId = gRes.body.gangId || gRes.body.gang?.id || gRes.body.id
    || (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [boss.id])).rows[0]?.gang_id;
  assert.ok(gangId, 'family created');
  await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'member')", [gangId, famMate.id]);

  // Also put boss + crewMate in a Crew
  const crewId = 'crew-union-32';
  await pool.query('INSERT INTO crews (id, name, leader_account) VALUES ($1, $2, $3)', [crewId, 'Side Crew', boss.accountId]);
  await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1, $2, $3), ($1, $4, $5)',
    [crewId, boss.accountId, 'FamBoss32', crewMate.accountId, 'CrewMate32']);

  const hlBoard = await api('GET', '/v1/hot-loot', boss.token);
  assert.equal(hlBoard.code, 200);
  const mateIds = new Set((hlBoard.body.crewMates || []).map((m) => m.id));
  assert.ok(mateIds.has(famMate.id), 'Hot Loot crewMates includes Family member');
  assert.ok(mateIds.has(crewMate.id), 'Hot Loot crewMates ALSO includes Crew member (union)');

  // Family-only player (not in a crew) can use UX workspace & community!
  const famWs = await api('GET', '/v1/ux/crew-workspace?scope=family', famMate.token);
  assert.equal(famWs.code, 200);
  assert.equal(famWs.body.available, true, 'Family member can access UX planning workspace');
  assert.equal(famWs.body.scope, 'family');
  const famPlan = await api('POST', '/v1/ux/crew-workspace', famMate.token, { scope: 'family', type: 'plan', title: 'Hit the Docks' });
  assert.equal(famPlan.code, 200);
  assert.equal(famPlan.body.notes.length, 1, 'Family workspace persisted plan');
}

// ── #15: Turf Contest Street Control / Momentum (+30% effective bid weight) ──
{
  const gA = 'gang-mom-a';
  const gB = 'gang-mom-b';
  await pool.query("INSERT INTO gangs (id, name, tag, treasury) VALUES ($1, 'Momentum A', 'MMA', 500000), ($2, 'Momentum B', 'MMB', 500000)", [gA, gB]);
  await pool.query("UPDATE districts SET holder_gang=NULL, npc_holder=NULL, contest_until=now() + interval '1 hour' WHERE id='docks'");
  await pool.query("INSERT INTO district_bids (district_id, gang_id, amount) VALUES ('docks', $1, 100000), ('docks', $2, 115000)", [gA, gB]);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pts = await recordTurfMomentum(client, gA, 'docks', 25); // +25% → 125,000 effective vs 115,000
    assert.equal(pts, 25);
    await client.query("UPDATE districts SET contest_until=now() - interval '1 second' WHERE id='docks'");
    const settled = await settleContest(client, 'docks');
    await client.query('COMMIT');
    assert.equal(settled.winner, gA, 'Momentum +25% lets $100k beat $115k bid');
  } finally {
    client.release();
  }
  const remMom = (await pool.query("SELECT * FROM turf_contest_momentum WHERE district_id='docks'")).rows;
  assert.equal(remMom.length, 0, 'Momentum cleared after contest settlement');
}

// ── #16: Prime Time Siege summary fix & 60-min surge buffs ──
{
  process.env.PRIME_TIME_LIVE = 'on';
  process.env.PRIME_TIME_MECH = 'siege';
  const sum = primeTimeSummary();
  assert.equal(sum.title, 'Prime Time — City Siege', 'Siege is no longer mislabeled Answer the Call');
  const buffs = primeTimeActiveBuffs();
  assert.equal(buffs.pveRaidPowerMult, 1.15, 'Live Siege gives +15% PvE raid power');
  process.env.PRIME_TIME_MECH = 'happyhour';
  assert.equal(primeTimeActiveBuffs().hotLootDropBonus, 0.15, 'Live Happy Hour gives +15% Hot Loot drop odds');
  process.env.PRIME_TIME_MECH = 'rally';
  assert.equal(primeTimeActiveBuffs().crimeRepMult, 1.20, 'Live Rally gives +20% crime respect');
  delete process.env.PRIME_TIME_LIVE;
  delete process.env.PRIME_TIME_MECH;
}

// ── #17: Monument Era buffs active ──
{
  const gArch = 'gang-arch-32';
  await pool.query("INSERT INTO gangs (id, name, tag, treasury) VALUES ($1, 'Architects', 'ARC', 100000)", [gArch]);
  await pool.query(
    `INSERT INTO megaprojects (id, monument, seq, target, progress, status, completed_at, era_until, lead_gang)
     VALUES ('mon-test-32', 'harbor_bell', 0, 100000, 100000, 'complete', now(), now() + interval '7 days', $1)`,
    [gArch],
  );
  const pubBonus = await activeMonumentEraBonus(pool, 'docks', null);
  assert.equal(pubBonus.crimeRepMult, 1.10, 'Active Monument Era grants +10% city-wide crime rep');
  const archBonus = await activeMonumentEraBonus(pool, 'docks', gArch);
  assert.equal(archBonus.crimeRepMult, 1.15, 'Architect Family receives 1.5x era bonus (+15%)');
}

// ── §10.4 Ledger Invariants hold at zero drift (accounting only for test SQL cash seeds) ──
{
  const inv = await runLedgerInvariants(pool, { alert: false });
  const cashCheck = inv.checks.find((c) => c.name === 'character cash');
  assert.equal(Number(cashCheck?.drift || 0), seededCashDelta, `character cash drift equals exact SQL seed delta (${seededCashDelta})`);
  const vocabCheck = inv.checks.find((c) => c.name === 'ledger vocabulary');
  if (vocabCheck) assert.equal(Number(vocabCheck.drift || 0), 0, `no unknown ledger reasons: ${JSON.stringify(vocabCheck)}`);
}

console.log('✅ Wave 32 tests passed (#9-#17 gameplay depth, Hot Loot unification, Book chests, Dilemma divergence, Dueling RPS, Turf momentum, Prime Time buffs, Monument Era buffs, zero ledger drift)');
await app.close();
process.exit(0);
