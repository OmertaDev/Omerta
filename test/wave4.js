import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.js';
import { runPopulation, residentAct } from '../src/population.js';
import { runHouseAgents, HOUSE_ROSTER } from '../src/house-agents.js';
import { quoteCrime } from '../src/ux-tactics.js';
import { CRIMES, PACING } from '../src/rules.js';

assert(!process.env.DATABASE_URL, 'Wave 4 integration suite uses disposable pg-mem.');
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';

const app = await buildServer();
const pool = app.pool;

async function req(method, url, token = null, payload = undefined) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = crypto.randomUUID();
    if (payload !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({ method, url, headers, payload });
  return { status: res.statusCode, json: res.body ? res.json() : null };
}

async function mkHuman(name) {
  const g = await req('POST', '/v1/auth/guest', null, { bootstrapSecret: crypto.randomBytes(32).toString('base64url') });
  assert.equal(g.status, 200, JSON.stringify(g.json));
  const token = g.json.token;
  const c = await req('POST', '/v1/character', token, { name });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  return { token, character: (await req('GET', '/v1/me', token)).json.character };
}

async function grantCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id = $1', [charId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', $3, 'crime:pick')",
    [crypto.randomUUID(), charId, amount],
  );
}

async function grantAmmo(charId, rounds) {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id = $1', [charId, rounds]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'ammo', $3, 'ammo:buy')",
    [crypto.randomUUID(), charId, rounds],
  );
}

try {
  // ── PILLAR 1: Public Opportunities Preview, OpenAPI Pruning & Autonomous Bootstrap ──
  const pubOpp = await req('GET', '/v1/opportunities');
  assert.equal(pubOpp.status, 200);
  assert(Array.isArray(pubOpp.json.opportunities) && Array.isArray(pubOpp.json.niches?.arbitrage),
    'unauthenticated /v1/opportunities serves redacted public board');

  const fullSpec = (await req('GET', '/openapi.json')).json;
  assert(!Object.keys(fullSpec.paths).some((p) => p.endsWith('.html') || p.endsWith('.css')),
    'OpenAPI excludes static HTML/CSS paths');
  const coreSpec = (await req('GET', '/openapi/core.json')).json;
  assert(Object.keys(coreSpec.components.schemas).length < Object.keys(fullSpec.components.schemas).length,
    'OpenAPI slice prunes unreferenced component schemas');
  assert(Object.keys(coreSpec.components.schemas).length < 60,
    `core slice schemas should be compact, got ${Object.keys(coreSpec.components.schemas).length}`);

  const bootSecret = crypto.randomBytes(32).toString('base64url');
  const agentAuth = await req('POST', '/v1/auth/agent', null, { bootstrapSecret: bootSecret });
  assert.equal(agentAuth.status, 200);
  const agentToken = agentAuth.json.token;
  await req('POST', '/v1/character', agentToken, { name: 'WaveFour Bot' });
  const agentMe0 = (await req('GET', '/v1/me', agentToken)).json.character;

  // Raise agent to L8 with $60k so empire_growth (path + skill + racket + lab) and garage_manage (boost) fire
  await pool.query('UPDATE characters SET respect=$2, energy=80 WHERE id=$1', [agentMe0.id, PACING.LEVEL_DIVISOR * 7 * 7]);
  await grantCash(agentMe0.id, 60000);

  const authOpp = await req('GET', '/v1/opportunities', agentToken);
  assert.equal(authOpp.status, 200);
  assert(Array.isArray(authOpp.json.opportunities), 'authenticated /v1/opportunities returns full personalized board');

  for (const expectedKind of ['empire_growth', 'garage_manage']) {
    const turn = (await req('GET', '/v1/agent/turn', agentToken)).json;
    const candidate = turn.actions.find((a) => a.kind === expectedKind && a.executable);
    assert(candidate, `agentTurn surfaces executable ${expectedKind}`);
    const acted = await req('POST', '/v1/agent/act', agentToken, { turnId: turn.turnId, actionId: candidate.id });
    assert.equal(acted.status, 200, `${expectedKind} failed: ${JSON.stringify(acted.json)}`);
  }

  // ── PILLAR 2: Opt-In Discovery, NPC Jailbird Blotter, Market Liquidity & House Agents ──
  const humanA = await mkHuman('Don Valenti');
  const humanB = await mkHuman('Fresh Nico');
  const charA = humanA.character;
  const charB = humanB.character;

  assert.equal((await req('POST', '/v1/discovery/lfg', humanB.token, { on: true })).status, 200);
  assert.equal((await req('POST', '/v1/mentor/seeking', humanB.token, { on: true })).status, 200);

  // Test L12 starter front BEFORE reaching L15 Laundromat!
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [charA.id, PACING.LEVEL_DIVISOR * 11 * 11]);
  await grantCash(charA.id, 100000);
  const newsBuy = await req('POST', '/v1/business/newsstand/buy', humanA.token, {});
  assert.equal(newsBuy.status, 200, `L12 player buys Corner Newsstand: ${JSON.stringify(newsBuy.json)}`);

  // Raise charA to L20 (MENTOR.MIN_LVL) to verify opt-in discovery + seekingNewcomers
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [charA.id, PACING.LEVEL_DIVISOR * 20 * 20]);
  const discBoard = (await req('GET', '/v1/discovery', humanA.token)).json;
  assert(discBoard.openRecruits?.some((r) => r.id === charB.id && !('loc' in r)),
    'opt-in LFG players appear in openRecruits without leaking district location');
  const mentorBoard = (await req('GET', '/v1/mentor', humanA.token)).json;
  assert(mentorBoard.seekingNewcomers?.some((r) => r.charId === charB.id),
    'opt-in seeking_mentor newcomers appear on /v1/mentor');

  // Stranger human in another district remains protected by unknown_player, while NPC jailbird surfaces on blotter
  await pool.query("UPDATE characters SET loc='neon', respect=$2 WHERE id=$1", [charB.id, PACING.LEVEL_DIVISOR * 5 * 5]);
  const strangerJump = await req('POST', `/v1/streets/${charB.id}/jump`, humanA.token, { intent: 'standard' });
  assert.equal(strangerJump.json?.error, 'unknown_player');

  await runPopulation(pool);
  const jailedNpc = (await pool.query('SELECT id, name FROM characters WHERE is_npc AND alive AND jail_until > now() LIMIT 1')).rows[0];
  assert(jailedNpc, 'population tick keeps NPC jailbirds in lockup');
  const streetsBoard = (await req('GET', '/v1/streets', humanA.token)).json;
  assert(streetsBoard.streets.some((s) => s.id === jailedNpc.id && s.jailed === true),
    'playerIntelBoard projects locked-up NPC jailbirds on the public blotter');

  const richResidents = (await pool.query(
    'SELECT * FROM characters WHERE is_npc AND alive AND (jail_until IS NULL OR jail_until < now()) ORDER BY (cash - COALESCE(seed_cash, 0) * 0.6) DESC, cash DESC LIMIT 4',
  )).rows;
  assert(richResidents.length >= 1, 'active NPC resident exists');
  const npcClient = await pool.connect();
  try {
    let stocked = false;
    for (const res of richResidents) {
      for (let step = 0; step < 12; step++) {
        const freshRow = (await npcClient.query('SELECT * FROM characters WHERE id=$1', [res.id])).rows[0];
        const actedKind = await residentAct(npcClient, freshRow);
        if (actedKind === 'stocked') { stocked = true; break; }
      }
      if (stocked) break;
    }
  } finally {
    npcClient.release();
  }
  const ammoLots = Number((await pool.query('SELECT COUNT(*) n FROM listings')).rows[0].n);
  assert(ammoLots >= 1, 'residentAct Step 3.6 seeds Exchange ammo lots from resident ammo');
  const goodSellLots = Number((await pool.query("SELECT COUNT(*) n FROM market_listings WHERE kind='good' AND status='live'")).rows[0].n);
  assert(goodSellLots >= 1, 'residentAct Step 3.7 seeds Black Market sell-side good listings');

  const houseRes = await runHouseAgents(pool);
  assert.equal(houseRes.roster, HOUSE_ROSTER.length, 'all 4 House Agents provisioned cleanly');
  const houseRows = (await pool.query(
    'SELECT a.agent_flag, a.agent_policy FROM account_persistent a JOIN characters c ON c.account_id = a.account_id WHERE c.name = ANY($1)',
    [HOUSE_ROSTER.map((h) => h.name)],
  )).rows;
  assert.equal(houseRows.length, 4);
  assert(houseRows.every((r) => r.agent_flag === true), 'every House Agent carries permanent agent_flag=true');

  // ── PILLAR 3: Starter L12 Front (verified above), L25/28/32 Crimes & Getaway Tune Synergy ──
  for (const id of ['furvault', 'bullion', 'bonddesk']) {
    const crime = CRIMES.find((c) => c.id === id);
    assert(crime && crime.lvl < 35, `${id} exists below lock-minigame gate`);
  }

  const baseCar = { id: 'c1', model_id: 'errand', tune: 0, dmg: 0, listed: false, pledged: false, minted_onchain: false };
  const tunedCar = { ...baseCar, tune: 3 };
  const qCh = { id: 'qc', respect: 1000, muscle: 10, cunning: 10, speed: 10, heat: 0, nerve: 30, getaway_car_id: 'c1' };
  const makeH = (car) => ({
    acct: { agent_flag: false },
    owned: { assets: [], gear: [], skills: new Set(), mastery: {}, held: [], deedPerk: [], cars: [car] },
  });
  const midCrime = CRIMES.find((c) => c.id === 'cathouse');
  const q0 = quoteCrime(qCh, makeH(baseCar), midCrime, 'standard');
  const q3 = quoteCrime(qCh, makeH(tunedCar), midCrime, 'standard');
  assert(q3.probability > q0.probability, 'tuning a getaway car increases crime success probability');

  // ── PILLAR 4: Bloodline Trust, Willed Front Sacking Shield, 1-Tier Fallback & Solo Family Succession ──
  // 1) Low-level player seals Bloodline Trust ('trust') even at Level 1!
  const trustSeal = await req('POST', '/v1/syndicate/will', humanB.token, { kind: 'trust' });
  assert.equal(trustSeal.status, 200);
  assert.equal(trustSeal.json.kind, 'trust');

  // 2) Don Valenti (charA) reaches L22, founds a solo family, owns Tier-2 Newsstand + Tier-1 Laundromat,
  //    wills 'newsstand', holds $100,000 cleared bank + $20,000 in-transit bank + $0 pocket (cannot pay 25% of T2 $150k = $37,500 if cash+bank < tax? Let's test exact 30% cleared bank trust + sacking shield first, then 1-tier fallback!)
  await pool.query('UPDATE characters SET respect=$2, energy=100 WHERE id=$1', [charA.id, PACING.LEVEL_DIVISOR * 22 * 22]);
  await grantCash(charA.id, 700000);
  assert.equal((await req('POST', '/v1/gangs', humanA.token, { name: 'Valenti Crew', tag: 'VLNT' })).status, 200);
  const myNews = (await pool.query("SELECT id FROM businesses WHERE character_id=$1 AND kind='newsstand'", [charA.id])).rows[0];
  assert.equal((await req('POST', `/v1/business/${myNews.id}/upgrade`, humanA.token, {})).status, 200);
  assert.equal((await req('POST', '/v1/business/laundromat/buy', humanA.token, {})).status, 200);
  assert.equal((await req('POST', '/v1/syndicate/will', humanA.token, { kind: 'newsstand' })).status, 200);

  // Set Don Valenti's balances cleanly via ledger-exact deposit: $100,000 cleared bank + $20,000 fresh in-transit bank, $0 pocket
  const curA = (await pool.query('SELECT cash, bank FROM characters WHERE id=$1', [charA.id])).rows[0];
  const targetBank = 120000;
  const delta = targetBank - (Number(curA.cash) + Number(curA.bank));
  if (delta > 0) await grantCash(charA.id, delta);
  else if (delta < 0) {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charA.id, delta]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'heal')",
      [crypto.randomUUID(), charA.id, delta]);
  }
  await pool.query(
    "UPDATE characters SET cash=0, bank=120000, bank_intransit=20000, bank_intransit_at=now(), health=10 WHERE id=$1",
    [charA.id],
  );

  // Create killer at L25 with high firepower to execute a fire-kill on Don Valenti
  const killerAuth = await mkHuman('Hitman Luca');
  const killer = killerAuth.character;
  await pool.query(
    "UPDATE characters SET respect=$2, muscle=150, cunning=150, speed=150, energy=100, gun='chorusline', loc=$3 WHERE id=$1",
    [killer.id, PACING.LEVEL_DIVISOR * 25 * 25, charA.loc],
  );
  await grantAmmo(killer.id, 3000);
  await pool.query('INSERT INTO character_guns (character_id, gun_id) VALUES ($1, $2)', [killer.id, 'chorusline']);
  await pool.query(
    "INSERT INTO searches (hunter, target, started_at) VALUES ($1, $2, now() - interval '4 hours')",
    [killer.id, charA.id],
  );

  const shot = await req('POST', `/v1/streets/${charA.id}/fire`, killerAuth.token, { rounds: 2500 });
  assert.equal(shot.status, 200, JSON.stringify(shot.json));
  assert.equal(shot.json.kill, true, `expected kill: ${JSON.stringify(shot.json)}`);

  // Killer sacked 'laundromat' (non-willed!) and could NOT pre-empt willed 'newsstand'
  const killerFronts = (await pool.query('SELECT kind FROM businesses WHERE character_id=$1', [killer.id])).rows.map((r) => r.kind);
  assert(killerFronts.includes('laundromat'), 'killer sacked the non-willed laundromat');
  assert(!killerFronts.includes('newsstand'), 'willed newsstand was shielded from killer sacking');

  // Heir of Don Valenti inherited:
  // 1) 'newsstand' (paid $37,500 25% T2 tax from remaining $100k cleared + $15k unlooted in-transit = $115k bank -> $77.5k left, of which $15k is still in-transit -> $62,500 cleared bank -> 30% trust = $18,750!)
  // 2) 30% of remaining CLEARED bank (strictly excluding the $15,000 unlooted in-transit portion!)
  // 3) Solo-founded 'Valenti Crew' leadership as boss!
  const heirA = (await req('GET', '/v1/me', humanA.token)).json.character;
  assert.equal(heirA.generation, 2);
  assert.equal(heirA.bank, 18750, `heir bank trust must equal 30% of remaining cleared bank ($62,500 * 0.30 = $18,750, excluding $15k unlooted in-transit), got ${heirA.bank}`);
  const heirFronts = (await pool.query('SELECT kind, tier FROM businesses WHERE character_id=$1', [heirA.id])).rows;
  assert.deepEqual(heirFronts, [{ kind: 'newsstand', tier: 2 }], 'heir kept Tier-2 willed newsstand');
  const gangCheck = (await pool.query('SELECT role FROM gang_members WHERE character_id=$1', [heirA.id])).rows[0];
  assert.equal(gangCheck?.role, 'boss', 'solo-founded player family survived and passed boss chair to heir');

  // 3) Test 1-tier downgrade fallback when heir/victim has $0 cash & $0 bank on death
  const curHeir = (await pool.query('SELECT cash, bank FROM characters WHERE id=$1', [heirA.id])).rows[0];
  const drain = Number(curHeir.cash) + Number(curHeir.bank);
  if (drain > 0) {
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'heal')",
      [crypto.randomUUID(), heirA.id, -drain]);
  }
  await pool.query('UPDATE characters SET respect=$2, cash=0, bank=0, health=10 WHERE id=$1', [heirA.id, PACING.LEVEL_DIVISOR * 20 * 20]);
  assert.equal((await req('POST', '/v1/syndicate/will', humanA.token, { kind: 'newsstand' })).status, 200);
  await pool.query('UPDATE characters SET shoot_cd_until=NULL, energy=100, loc=$2 WHERE id=$1', [killer.id, heirA.loc]);
  await grantAmmo(killer.id, 3000);
  await pool.query("INSERT INTO searches (hunter, target, started_at) VALUES ($1, $2, now() - interval '4 hours') ON CONFLICT (hunter) DO UPDATE SET target=$2, started_at=now() - interval '4 hours'", [killer.id, heirA.id]);
  const shot2 = await req('POST', `/v1/streets/${heirA.id}/fire`, killerAuth.token, { rounds: 2500 });
  assert.equal(shot2.status, 200);
  assert.equal(shot2.json.kill, true);
  const heirA3 = (await req('GET', '/v1/me', humanA.token)).json.character;
  assert.equal(heirA3.generation, 3);
  const downgraded = (await pool.query('SELECT kind, tier FROM businesses WHERE character_id=$1', [heirA3.id])).rows;
  assert.deepEqual(downgraded, [{ kind: 'newsstand', tier: 1 }], 'broke estate downgraded Tier-2 front to Tier-1 instead of wiping it');

  // ── §10.4 FULL LEDGER INVARIANT SWEEP (ZERO DRIFT) ──
  const { ok, checks } = await runLedgerInvariants(pool, { alert: false });
  const drifted = checks.filter((c) => !c.ok);
  assert.equal(ok, true, `§10.4 invariant drift detected: ${JSON.stringify(drifted)}`);
  console.log(`✓ wave4: all 5 pillars and all ${checks.length} §10.4 invariants passed with zero drift`);
} finally {
  await app.close();
}
