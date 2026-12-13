// tools/arena.js — THE ARENA: a POPULATION of EV-optimizing agents against the live economy.
//
// WHY THIS EXISTS. Every economic proof in this repository is about ONE player or about CONSERVATION.
// tools/sim.js sizes each faucet in isolation and proves §10.4; tools/playthrough.js measures what a
// plausible person experiences; tools/scale.js asks whether a market has a counterparty. None of them
// can see the thing a live economy is actually made of: MANY players each doing whatever pays best,
// against each other, at once. The 80-odd audit reports are single-lens by construction — a lens over
// the kill economy cannot see that a lender feeds the whale-hunter's ammo, and a lens over the Shylock
// cannot see that a gambler's default is what pays the lender. An emergent exploit is a CHAIN across
// systems, and a chain is exactly what a per-system audit is structurally blind to.
//
// So this drives a town of scripted STRATEGIES — each a greedy policy over its own sheet and the public
// boards — through a warped month on REAL Postgres, and measures what a person cannot see from any
// single seat: who ends up rich, whether killing actually paid, which sinks each strategy paid and which
// it never touched, and the value chains that ran BETWEEN strategies. §10.4 is asserted as a DELTA
// (seeding creates baseline drift by construction — the scale/loadtest posture) and every claim is a
// COUNT the harness can fail on, because a strategy that never acts reads on a summary line exactly like
// one that acted and lost.
//
// REAL POSTGRES ONLY. pg-mem's ROLLBACK is a no-op, so an accrual row written before a refused action
// survives there and MANUFACTURES §10.4 drift — the run would fail on its own harness. It is also a
// different planner, and a month of accrual is what this measures.
//
// HONEST SCOPE, stated up front: the strategies are GREEDY, not optimal — a hunter picks the highest-
// respect mark it can see rather than the richest (wealth is banded everywhere, which is the game's own
// anti-precise-kill-EV rule working); nobody here plays the long social game (families, contracts on
// each other, the Commission). What this measures is the STRUCTURAL shape of the economy under pressure
// from several simple predators at once — which is enough to see a dominant strategy, a dead one, or a
// chain — not the equilibrium a real population of humans would find.
//
//   DATABASE_URL='postgres://postgres@/arena?host=/tmp&port=5433' npm run arena
//   ARENA_DAYS=30 ARENA_ROUNDS=3 ARENA_DEFENDED=on|off
//
// STEP TWO — THE DEFENDED MONTH (ARENA_DEFENDED=on, the default; `off` reproduces step one). Step one
// measured a town with NO defence: six hunters killed 50 times in 30 days and `death:estate` burned
// ~93% of the town's starting wealth. That is either the design or a balance defect, and the only way
// to tell is to hand every prey the full defensive toolkit the game already ships — a bodyguard
// market, a safehouse cadence, respawn insurance, contracts on the hunters, a family that puts a
// price on its members' killers, and vendettas the hunters can settle — and see whether the same
// six predators still empty the town. Plus ADAPTIVE agents: eight seats that switch between the
// passive/active policies on their own realized P&L (an ε-greedy bandit over daily net-worth
// gain), because a fixed-strategy town cannot tell you what a population would actually CONVERGE to.
process.env.MOD_KEY = process.env.MOD_KEY || 'arena-mod-key';
process.env.MARKET_SEED = process.env.MARKET_SEED || 'arena-harness-seed-000000000000';
process.env.SOCIAL_VERIFY_MODE = 'off';
process.env.INVITE_MODE = 'off';
process.env.RATE_LIMIT = 'off';          // a real DATABASE_URL ARMS the limiter (ratelimit.js) — this is a stress run, not a throttle test
// A real DATABASE_URL makes preflight treat this as PRODUCTION (isHardened), so JWT_SECRET must be
// stated and the TEST_ONLY pins (SEASON_MOD/SEASON_PHASE) refuse the boot. The season twist is
// instead disarmed through its production kill switch (SEASON_MODS=off → vanilla, read per call), and
// the phase pin is set AFTER boot (the boardcost/STANDING_CACHE_MS pattern — seasonPhaseOf reads it
// per call, so a post-boot set works and never trips preflight). Loot depth and the turf floor are
// therefore date-INDEPENDENT here, which is what makes two runs comparable.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'arena-harness-jwt-secret-not-for-production';
process.env.SEASON_MODS = 'off';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
if (!process.env.DATABASE_URL) {
  console.error('arena: real Postgres only — set DATABASE_URL (pg-mem ROLLBACK is a no-op, which would manufacture §10.4 drift; see the header).');
  process.exit(1);
}
import assert from 'node:assert';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { buildServer } from '../src/server.ts';
import { completeCrimeMinigame } from './crime-minigame-client.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { runPopulation, runResidentBehaviour } from '../src/population.ts';
import { sweepExpiredBounties } from '../src/social.ts';
import { sweepLoans } from '../src/loans.ts';
import { sweepMarket } from '../src/market.ts';
import { runBuyback } from '../src/worker.ts';
import { GUNS, GOODS, BUSINESSES, RACKETS, CRIMES, DISTRICTS, EXCHANGE, LOAN, CASINO, BROKERS, NPC_HITMEN, M3, levelOf } from '../src/rules.ts';

const DAYS = Number(process.env.ARENA_DAYS || 30);
const ROUNDS = Number(process.env.ARENA_ROUNDS || 3);
const SYNTHETIC_ADULT_BIRTH_DATE = '1990-01-01';
assert(Number.isInteger(DAYS) && DAYS > 0 && Number.isInteger(ROUNDS) && ROUNDS > 0, `ARENA_DAYS/ARENA_ROUNDS must be positive integers (got ${DAYS}/${ROUNDS})`);
const DEFENDED = process.env.ARENA_DEFENDED !== 'off';
// STEP THREE — THE ADAPTIVE HUNTERS. Two knobs, both defaulting to the new posture, both reversible so
// the step-two month can be reproduced on the same tree (ARENA_HUNT_SEATS=off ARENA_WARP=day).
//   ARENA_HUNT_SEATS=on|off  — 'hunter' joins the adaptive seats' policy set, so a seat can take up
//                              the gun when the bandit says killing pays. The step-two month's own
//                              stated limit: no seat ever adapted INTO hunting, because none could.
//   ARENA_WARP=round|day     — warp the clock 24h/ROUNDS after EVERY round instead of 24h at day end.
//   ARENA_SEED=<int>         — the one generator behind every harness coin (the bandit's explore, the
//                              round order, the gambler's stake); a pair at one seed differs in the regime
//                              alone, and the read is taken over ≥3 seeds (one pair is noise at this N).
//                              Step two's guard artifact: every round of a day ran at one wall-clock
//                              instant and the day-end warp pulled exactly 24h, so a 24h contract bought
//                              on day N ALWAYS lapsed at the day-N+1 warp and the hunters acting before
//                              the prey in round 0 hit lapsed or unguarded marks (5 of 12, then 7 bare).
//                              Per-round warp puts the lapse at the same ROUND next day, so the only gap
//                              left is the acting order inside that one round — the real-world gap, a
//                              contract that runs out an hour before you notice. THE WARP CHANGES MORE
//                              THAN THE GUARD, and each is a consequence, not a tuning: regen refills
//                              THREE tanks a day instead of one (every crime strategy's throughput ×3);
//                              the 8h-capped passive accruals burst three times against their 12h daily
//                              bucket (rackets/interest ~12h of income a day instead of 8h — the landlord
//                              and lender rows move for a reason unrelated to hunting); a 4h safehouse
//                              lapses at the first round-warp, so the prey re-shelters every round (three
//                              stays a day, the shield cap's own maximum, at 3× the cost); and the
//                              day-end sweeps run after the whole day has already been pulled, so a 24h
//                              loan taken in round 0 is overdue at the SAME day's sweep. It ALSO brings the 3h
//                              search and 2h trigger clocks inside a day (a hunter can now search in one
//                              round and fire in the next), so step-three figures are NOT byte-comparable
//                              with step two's: the day is the same length, the tick is finer.
const HUNT_SEATS = DEFENDED && process.env.ARENA_HUNT_SEATS !== 'off';
// PREY HIRE NPC CONTRACTORS. The gap BALANCE § THE ADAPTIVE HUNTERS named as its own scoping limit —
// "the prey never hire NPC hitmen (`npcHit` is a hunter-independent executor in the real game and
// would collect on the last hunter standing — the arena does not model it, so §1 is the ceiling of
// the problem, not the floor)". §1's unopposed 60-kill run rests on there being NO executor once the
// career hunters have thinned each other out; the real game hands every prey with a pocket a
// contractor on a 6h payer / 24h per-target clock. `off` reproduces §1's arm.
const PREY_NPCHIT = DEFENDED && process.env.ARENA_PREY_NPCHIT !== 'off';
// Defaults to 'round' ONLY with the hunt seats on: the step-one (ARENA_DEFENDED=off) and step-two
// (ARENA_HUNT_SEATS=off) months reproduce on this tree unchanged, and the step-three CONTROL (hunt seats off,
// warp per round) is asked for explicitly — ARENA_HUNT_SEATS=off ARENA_WARP=round — so a pair differs in
// exactly one variable.
const WARP = process.env.ARENA_WARP === 'day' ? 'day' : process.env.ARENA_WARP === 'round' ? 'round' : HUNT_SEATS ? 'round' : 'day';
// The cast. Counts are levers; the SHAPE is the point — several predators, several prey, one ring.
// The ADAPTIVE seats exist only in the defended month, so `off` is byte-comparable with step one.
const CAST = { hunter: 6, landlord: 8, arb: 8, ringboss: 1, alt: 8, lender: 6, broker: 6, gambler: 4, turtle: 4, grinder: 6, ...(DEFENDED ? { adaptive: 8 } : {}) };
// PREY = the strategies that hold wealth in a body a hunter can reach. They get the toolkit.
const PREY = new Set(['landlord', 'lender', 'broker', 'adaptive']);
const ADAPTIVE_POLICIES = ['landlord', 'arb', 'grinder', 'lender', 'turtle', ...(HUNT_SEATS ? ['hunter'] : [])];
const EPSILON = 0.2;   // the bandit's explore rate — a lever, not a finding
// SEEDING — three streams, and the reason there are three is that mixing them defeats the point.
// ARENA_SEED seeds the HARNESS's own coins (the bandit's explore, the gambler's stake, the landlord's
// racket pick, the round order) on `grnd`; ARENA_SEED_SERVER (default on) additionally patches the
// SERVER's randomness — `Math.random` on `srnd`, `crypto.randomUUID` on `urnd` — before the server
// is built. Separate streams so a harness coin cannot shift the server's roll sequence: with one
// stream, changing EPSILON would silently re-roll every crime in the month and a "same seed" pair
// would not be one.
//   Why a harness patch and not a seedable rng threaded through `src/`: the arena boots the server
//   IN-PROCESS (`buildServer()` + `app.inject`) and drives it strictly sequentially, so one generator in
//   this process yields a deterministic call sequence — against 128 `Math.random()` sites across 38
//   files in `src/` that would otherwise each need a knob preflight treats as production risk, plus a
//   ledger to keep them enumerated. Zero production surface; a site added tomorrow is covered for free.
//   Two sites are NOT reachable and are a stated residual: `src/rivals.ts` and
//   `src/rwaregistrylifecycle.js` destructure `randomUUID` at import, so they bind the real function
//   before any patch can land. `rwaregistrylifecycle` is off every arena path; `rivals` is not, so a
//   rival-event id is one value a same-seed pair may differ in.
// SEEDING THE SERVER DOES NOT MAKE A RUN REPRODUCIBLE, AND THAT WAS MEASURED RATHER THAN ASSUMED.
// The patch above was built to make a same-seed run repeatable. It does not, and the honest before/after
// is flat: TEN patched runs at ARENA_SEED=1, 4 days × 2 rounds, landed on kills {5,5,7,7,8,8,8,8,9,9},
// estate {14,14,15,16,19,19,21,21,22,22}% and Gini {0.307,0.315,0.321,0.326,0.349,0.349,0.360,0.362,
// 0.370,0.382} — and FOUR unpatched controls at the same seed landed on kills {7,8,8,9}, estate
// {16,17,20,22}% and Gini {0.331,0.345,0.366,0.372}, i.e. INSIDE the patched spread on all three. The
// seeding removes one noise source and the headline metrics do not notice, so no arena claim may rest
// on a same-seed pair even now.
//   WHAT IT DOES PIN, also measured: the ROLLS. Driven as a same-seed pair, the two halves land on
//   IDENTICAL cash, bank, respect, heat and alive for every character at the first round, and differ in
//   `energy`/`nerve` in the 3rd–4th decimal on 57 of 65 rows. That is §7.1 lazy accrual reading REAL
//   elapsed wall-clock milliseconds between requests, and no two runs take the same number of them; the
//   fractional drift crosses a threshold now and then (enough nerve for one more crime) and cascades.
//   So the value the patch retains is DIAGNOSTIC and narrow: when two runs diverge it is provably the
//   clock rather than any of 128 rolls, which is what let the clock be identified at all. It is kept for
//   that and for nothing else; `ARENA_SEED_SERVER=off` reproduces the unpatched harness exactly.
//   Virtualizing the clock was considered and rejected: the server reads time from JS (`Date.now()` for
//   accrual) AND from SQL (`now()` for `jail_until` and every other timestamp, which `warp()` rolls
//   back), so a fake JS clock desyncs from Postgres and produces inconsistent state — too invasive for a
//   measurement harness, and on this evidence it would buy less than it looks like it would.
// SO THE DISTRIBUTION IS THE INSTRUMENT, NOT THE SEED. A claim about an arm needs repeated runs PER ARM
// over several seeds — never a pair, however reproducible each half of it is. Two runs at ARENA_SEED=1
// on one arm once measured 17 kills and 66 kills; at 10–40 kills a month the variance swamps most arm
// effects (the P9.40 argument). `ARENA_JSON=<path>` emits this run's headline metrics for
// `tools/arena-sweep.js`, which runs N seeds × `--reps` replicates per arm and reports median/[min…max]
// — and refuses to call two arms different unless their ranges are disjoint. The replicates are not
// optional decoration: one run per cell once printed three ✔ SEPARATED lines between the patched and
// unpatched arms above, and two replicates per cell collapsed all four metrics to overlap.
const SEED = Number(process.env.ARENA_SEED || 1);
const SEED_SERVER = process.env.ARENA_SEED_SERVER !== 'off';
const lcg = (n) => { let s = (Math.imul(n, 2654435761) + 1) >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; };
const grnd = lcg(SEED);
const money = (n) => `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
const pct = (num, den) => (den ? `${Math.round((num / den) * 100)}%` : '—');
const pick = (a) => a[Math.floor(grnd() * a.length)];
const median = (xs) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const gini = (xs) => { const s = [...xs].map((x) => Math.max(0, x)).sort((a, b) => a - b); const n = s.length; const sum = s.reduce((a, b) => a + b, 0); if (!n || !sum) return 0; let acc = 0; s.forEach((x, i) => { acc += (2 * (i + 1) - n - 1) * x; }); return acc / (n * sum); };

// Installed BEFORE the server is built. `Math.random` is replaced wholesale; `crypto.randomUUID` is
// replaced on the default namespace object every `src/` module holds (verified: a patch there IS visible
// to importers that did `import crypto from 'node:crypto'`). The uuid comes from a seeded STREAM rather
// than a counter on purpose — a counter makes `ORDER BY id` creation-ordered, which would silently bias
// every stable-prefix selection in the game (a mark picker, a funder list) toward whoever was made first.
if (SEED_SERVER) {
  const srnd = lcg(SEED ^ 0x5f3759df);
  const urnd = lcg(SEED ^ 0x9e3779b9);
  Math.random = srnd;
  const hx = (n) => Math.floor(urnd() * 16 ** n).toString(16).padStart(n, '0');
  crypto.randomUUID = () => `${hx(8)}-${hx(4)}-4${hx(3)}-${'89ab'[Math.floor(urnd() * 4)]}${hx(3)}-${hx(12)}`;
}
const app = await buildServer();
const pool = app.pool;
process.env.SEASON_PHASE = process.env.SEASON_PHASE || 'long_game'; // TEST_ONLY — set post-boot on purpose (see the env block)
const send = async (method, url, token, body) => {
  const res = await app.inject({ method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body });
  let json = null; try { json = res.json(); } catch { /* empty */ }
  return { code: res.statusCode, body: json || {} };
};
const call = (method, url, token, body) => method === 'POST' && /^\/v1\/crimes\/[^/?]+$/.test(url)
  ? completeCrimeMinigame((m, p, options) => send(m, p, options.token, options.body), url, { token, body })
  : send(method, url, token, body);

// ── bookkeeping ─────────────────────────────────────────────────────────────────────────────────
// Every 4xx is COUNTED by strategy and code — a refusal is the game working, and the distribution of
// refusals is itself a finding (a strategy that mostly hears `cash` is starving; one that mostly hears
// `safe` is being turtled against). `acted` counts SUCCESSFUL actions per strategy: the anti-vacuity
// floor, because a strategy whose every call failed reads on the summary line like one that played.
const refused = {};   // strat -> code -> n
const acted = {};     // strat -> n
// The thirds `per()` reports over — ONE definition, so a refusal is charged to the same third a kill is.
const THIRD = Math.max(1, Math.floor(DAYS / 3));
const thirdOf = (d) => Math.min(2, Math.floor((d - 1) / THIRD));
// Hunter-POLICY refusals per third, career and adaptive kept apart (an adaptive seat's hunter refusals
// used to bucket under 'adaptive' with its five peaceful policies). `cash`/`ammo` here is the economy
// refuter's F4: a hunter starved of ammo money stops killing whether or not anybody priced his head, and
// the DETERRENCE thirds cannot tell the two apart unless this is printed beside them.
const hunterRef = { hunter: {}, adaptive: {} };   // strat -> code -> [n, n, n]
const note = (p, r) => {
  if (r.code === 200) acted[p.strat] = (acted[p.strat] || 0) + 1;
  else if (r.body?.error) {
    const m = (refused[p.strat] ||= {}); m[r.body.error] = (m[r.body.error] || 0) + 1;
    if (p.strat === 'hunter' || (p.strat === 'adaptive' && p.st?.policy === 'hunter')) { const t = (hunterRef[p.strat][r.body.error] ||= [0, 0, 0]); t[thirdOf(Math.max(1, dayNow))]++; }
  }
  return r;
};
const ev = { search: 0, fire: 0, kill: 0, miss: 0, absorbed: 0, revived: 0, calledOff: 0, hunterDeaths: 0, killDays: [], cashSnaps: [] };
// THE ADAPTIVE HUNTERS: the same counters for shots fired by an adaptive seat holding the hunter policy,
// kept apart from the six career hunters — the question is whether a seat that CAN take up the gun does,
// keeps it, and lives; the career seats have no choice and are the step-two control.
const ah = { search: 0, fire: 0, kill: 0, miss: 0, absorbed: 0, revived: 0, calledOff: 0, calledOffOnSwitch: 0, killDays: [], deathsWhileHunting: 0, holdDays: 0, seatsTried: new Set(), dropped: 0, dist: [] };
const chain = { funnelFills: 0, funnelCash: 0, loansPosted: 0, loansTaken: 0, loansRepaid: 0, loansCollected: 0, redeemed: 0, redeemedOmr: 0, safehouses: 0, dice: 0, diceStakes: [] };
// THE DEFENCES — every count here is something a prey did to NOT die, and the assertions at the end
// require each to have happened, because a toolkit nobody used reads exactly like a toolkit that failed.
const def = { guardHires: 0, guardCash: 0, preyShelters: 0, shelterCash: 0, playerContracts: 0, playerContractCash: 0, familyContracts: 0, familyContractCash: 0, tributes: 0,
  vendettaShots: 0, vendettaKills: 0, contractShots: 0, contractKills: 0, boardShots: 0, adaptiveSwitches: 0, insured: 0,
  guardedShots: 0, guardJailed: 0, guardHosp: 0, guardDead: 0, guardLapsed: 0, guardShotRows: [],
  npcHires: 0, npcHireCash: 0, npcKills: 0, npcAbsorbed: 0, npcRevived: 0 };
const bandit = {};   // policy -> { n, sum } of DAILY net-worth gain, shared across every adaptive seat
const syn = { gid: null, hits: new Set(), hitNames: new Set() };   // the prey family and the killers it has marked
let roundNow = 0, dayNow = 0;

// ── the cast ────────────────────────────────────────────────────────────────────────────────────
const players = [];
let i = 0;
for (const [strat, n] of Object.entries(CAST)) {
  for (let k = 0; k < n; k++, i++) {
    const guest = await call('POST', '/v1/auth/guest', null, { birthDate: SYNTHETIC_ADULT_BIRTH_DATE });
    assert.equal(guest.code, 200, `guest ${i} created: ${JSON.stringify(guest.body)}`);
    const token = guest.body.token;
    assert.equal(typeof token, 'string', `guest ${i} returned a bearer token`);
    const name = `${strat[0].toUpperCase()}${strat.slice(1)} ${k}${i}`;
    const created = await call('POST', '/v1/character', token, { name });
    assert.equal(created.code, 200, `character ${i} created: ${JSON.stringify(created.body)}`);
    const read = await call('GET', '/v1/me', token);
    assert.equal(read.code, 200, `character ${i} read: ${JSON.stringify(read.body)}`);
    const me = read.body.character;
    assert(me, `character ${i} is readable after creation`);
    players.push({ token, id: me.id, acct: null, name, strat, k, loc: me.loc, st: {} });
  }
}
assert(players.length >= i * 0.95, `only ${players.length}/${i} characters were created`);
const by = (s) => players.filter((p) => p.strat === s);
for (const p of players) p.acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [p.id])).rows[0].account_id;

// SEEDING is reachability, never outcome, and it is what the §10.4 DELTA absorbs. Established players
// (level ~51, $4M, trained) can reach every market; the ring's ALTS are cheap identities (level ~15,
// $50k) because the whole question about a ring is what cheap identities can funnel. Brokers hold
// $OMR because the severance means nobody else can (the token has no faucet — a broker is a BUYER).
const est = players.filter((p) => p.strat !== 'alt').map((p) => `'${p.id}'`).join(',');
const alts = by('alt').map((p) => `'${p.id}'`).join(',');
await pool.query(`UPDATE characters SET respect=25000, cash=4000000, energy=100, nerve=50, muscle=60, cunning=60, speed=60 WHERE id IN (${est})`);
await pool.query(`UPDATE characters SET respect=2000, cash=50000, energy=100, nerve=50 WHERE id IN (${alts})`);
await pool.query(`UPDATE account_persistent SET made_until = now() + interval '90 days' WHERE account_id IN (SELECT account_id FROM characters WHERE id IN (${est}))`);
await pool.query(`UPDATE account_persistent SET omr = 3000 WHERE account_id IN (${by('broker').map((p) => `'${p.acct}'`).join(',')})`);
await pool.query(`UPDATE characters SET cb = 200 WHERE id IN (${by('hunter').concat(HUNT_SEATS ? by('adaptive') : []).map((p) => `'${p.id}'`).join(',')})`);   // crates for the iron (an adaptive seat that takes up the gun needs them too)
for (const p of players) await call('POST', '/v1/path', p.token, { path: p.strat === 'hunter' ? 'gun' : p.strat === 'landlord' ? 'ledger' : pick(['gun', 'ledger', 'kitchen']) });
if (DEFENDED) {
  // RESPAWN INSURANCE: half the prey arrive insured (two tokens each — the real-ETH entitlement the
  // fees.js rail credits; an out-of-band entitlement, so seeding it is not a §10.4 event). The other
  // half are the control: same strategy, same wealth, no insurance.
  const insured = players.filter((p) => PREY.has(p.strat) && p.k % 2 === 0);
  for (const p of insured) p.st.insured = true;
  def.insured = insured.length;
  await pool.query(`UPDATE account_persistent SET respawn_tokens = 2 WHERE account_id IN (${insured.map((p) => `'${p.acct}'`).join(',')})`);
  // THE SYNDICATE: the landlords are a FAMILY, so omertà covers them from each other, the treasury can
  // put a price on a member's killer, and the heir of a murdered landlord is sworn against the
  // killer's bloodline. Landlord 0 is the boss; the rest join (a heir rejoins in the policy).
  const boss = by('landlord')[0];
  const g = await call('POST', '/v1/gangs', boss.token, { name: 'The Syndicate', tag: 'SYN' });
  if (g.code === 200) {
    syn.gid = (await call('GET', '/v1/gangs', boss.token)).body?.gangs?.find((x) => x.tag === 'SYN')?.id;
    for (const l of by('landlord').slice(1)) await call('POST', `/v1/gangs/${syn.gid}/join`, l.token);
  }
}
// The ring is ONE family (so alts and boss are omertà-safe from each other — the only family here, so
// every other pair is fair game and the hunters' targeting is unconstrained).
{
  const boss = by('ringboss')[0];
  const g = await call('POST', '/v1/gangs', boss.token, { name: 'The Ring', tag: 'RNG' });
  if (g.code === 200) { const gid = (await call('GET', '/v1/gangs', boss.token)).body?.gangs?.find((x) => x.tag === 'RNG')?.id; for (const a of by('alt')) await call('POST', `/v1/gangs/${gid}/join`, a.token); }
}

const before = await runLedgerInvariants(pool, { alert: false });
const baseline = Object.fromEntries(before.checks.map((c) => [c.name, c.drift]));
const t0 = Date.now();

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────
// A death hands the seat a fresh street with NO iron, no belt and no search — `p.st` is the OLD street's
// memory, so anything keyed to the body is cleared when the id changes. Without this a dead hunter's heir
// never re-attempts the gun buy and every later fire refuses `gun` (a refuter's find over step two: part of
// "their heirs could not re-arm" was the harness never trying).
const me = async (p) => { const r = await call('GET', '/v1/me', p.token); const c = r.body?.character; if (c) { if (p.id && c.id !== p.id) { p.st.gun = false; p.st.btk = null; p.st.mark = null; p.st.markSrc = null; p.st.offered = false; } p.loc = c.loc; p.id = c.id; } return c; };
const goTo = async (p, d) => { if (p.loc === d) return true; const r = note(p, await call('POST', `/v1/travel/${d}`, p.token)); if (r.code === 200) p.loc = d; return r.code === 200; };
const bestCrime = (c) => { const lvl = levelOf(Number(c.respect)); const ok = CRIMES.filter((x) => x.lvl <= lvl && x.nerve <= c.nerve); return ok.length ? ok[ok.length - 1] : null; };
const crime = async (p, c) => { const x = bestCrime(c); if (!x) return null; return note(p, await call('POST', `/v1/crimes/${x.id}`, p.token, {})); };
const bank = async (p, amount) => amount >= 1 && note(p, await call('POST', '/v1/bank/deposit', p.token, { amount: Math.floor(amount) }));
const roster = async (p) => ((await call('GET', '/v1/streets', p.token)).body?.streets || []);
// ── the defensive toolkit (every prey runs these around its own policy when DEFENDED) ──────────────
// HIRE A GUARD: the cheapest listed bodyguard on the roster. One lethal shot is absorbed (the guard is
// hospitalized in the principal's place) and the contract is consumed, so this is bought again the
// day after it fires. The grinders are the guards — they list once, at the floor.
const hireGuard = async (p, c) => {
  if (c.guardedBy) return;
  const guards = (await roster(p)).filter((m) => !m.npc && m.id !== p.id && m.guardPrice && !m.jailed && !m.hospitalized).sort((a, b) => a.guardPrice - b.guardPrice);
  for (const g of guards) {
    if (c.cash < g.guardPrice * 2) continue;
    const r = note(p, await call('POST', `/v1/bodyguard/hire/${g.id}`, p.token));
    if (r.code === 200) { def.guardHires++; def.guardCash += Number(r.body?.price || g.guardPrice); return; }
    // Notebook sightings are intentionally stale. A dead, hospitalized, or withdrawn guard can
    // remain on the roster, so a buyer tries the next advertised line instead of getting pinned to
    // the first stale card for the rest of the month.
    if (!['no_target', 'unavailable', 'not_offering'].includes(r.body?.error)) return;
  }
};
// A bodyguard listing is visible only to people who have met the seller. Model the seller doing the
// legitimate marketing work: after listing, introduce themselves to every nearby face. Meetings are
// mutual, so each prospective principal records the offered price without bypassing player-intel.
const advertiseGuard = async (p) => {
  const offered = note(p, await call('POST', '/v1/bodyguard/offer', p.token, { price: M3.BODYGUARD_MIN_PRICE }));
  if (offered.code !== 200) return;
  p.st.offered = true;
  for (const face of (await roster(p)).filter((m) => m.nearby && m.id !== p.id))
    note(p, await call('POST', `/v1/streets/${face.id}/meet`, p.token));
};
// SHELTER: go to ground AFTER acting in the first round of the day — a safehouse blocks collection,
// banking and offence (the signed "shield, not bunker" rule), so the prey collects, banks, then hides
// for the rest of the day. The cost is 1% of cash+bank from POCKET, so the policy's own banking floor
// is what keeps the door open. This is the cadence a careful player would run; whether it holds
// against six hunters who all act FIRST in the round order is the measurement.
// Under the per-round warp a 4h stay lapses at the first 8h warp, so the prey re-buys every round — three
// stays a day, which is exactly M3.SAFEHOUSE_DAILY_CAP_MS (12h/day); under the day warp one stay per day.
const shelter = async (p, c) => {
  if (WARP === 'day' && roundNow !== 0) return;
  const c2 = await me(p); if (!c2 || c2.safeSeconds > 0) return;
  const r = note(p, await call('POST', '/v1/safehouse', p.token));
  if (r.code === 200) { def.preyShelters++; def.shelterCash += Number(r.body?.cost || 0); }
};
// RETALIATE: the heir of a murdered prey reads its own notifications — `vendetta` names the killer —
// resolves the name on the roster, and puts a price on their head: a personal kill contract from the
// pocket, and (for the Syndicate) a family contract from the treasury posted by the boss/underboss.
// The hunters read the SAME board, so a contract on a hunter is a hunter's own prey pointed at him.
const retaliate = async (p, c) => {
  const notes = (await call('GET', '/v1/notifications', p.token)).body?.notifications || [];
  for (const n of notes) {
    if (n.type !== 'vendetta' || !n.payload?.against) continue;
    if (syn.hitNames.has(n.payload.against)) continue;
    const k = (await roster(p)).find((m) => m.name === n.payload.against);
    if (!k) continue;
    syn.hitNames.add(n.payload.against);
    syn.hits.add(k.id);
  }
  // THE TOWN'S PRICE: every prey puts $100k on every killer it knows of, once per killer. The vendetta notice
  // reaches only the HEIR — who inherits a few thousand dollars, so the victim's own bloodline can never
  // afford the board; the first run measured exactly 0 personal contracts for that reason. The price is
  // paid from the pocket, so a banked prey pulls it out first (the board wants cash on the counter).
  for (const kid of syn.hits) {
    if (kid === p.id || (p.st.posted ||= new Set()).has(kid)) continue;
    if (c.cash < 150000 && (c.bank || 0) >= 200000) {
      const w = note(p, await call('POST', '/v1/bank/withdraw', p.token, { amount: 200000 }));
      if (w.code === 200) { c.cash += 200000; c.bank = Math.max(0, (c.bank || 0) - 200000); }
    }
    if (c.cash < 150000) break;
    const r = note(p, await call('POST', `/v1/streets/${kid}/bounty`, p.token, { amount: 100000, kind: 'kill', reason: 'the town remembers', hours: 168 }));
    if (r.code === 200) { def.playerContracts++; def.playerContractCash += 100000; c.cash -= 100000; }
    if (r.code === 200 || r.body?.error !== 'cash') p.st.posted.add(kid);
  }
  // the family's price: whoever holds the chair posts it, once per killer, from the treasury
  const role = c.gang?.role;
  if (c.gang?.tag === 'SYN' && (role === 'boss' || role === 'underboss')) {
    for (const kid of syn.hits) {
      if ((p.st.familyPosted ||= new Set()).has(kid)) continue;
      const r = note(p, await call('POST', `/v1/gangs/contract/${kid}`, p.token, { amount: 200000, kind: 'kill', reason: 'the Syndicate remembers', hours: 168 }));
      if (r.code === 200) { def.familyContracts++; def.familyContractCash += 200000; }
      if (r.code === 200 || ['cash', 'treasury'].includes(r.body?.error) === false) p.st.familyPosted.add(kid);
    }
  }
};
// HIRE A CONTRACTOR: the executor that does not depend on a rival hunter. Every prey that knows a
// killer's name and can cover a tier buys the NPC hitman on him — the fee burns win or lose, the odds
// are `tier.base - level x NPC_DEF_PER_LVL` clamped [.02,.60], and the server's own cooldowns (6h per
// payer, 24h per (payer,target)) bound the rate, so one attempt per prey per round is what the game
// allows. Best AFFORDABLE tier: a hunter's level rises with every body, so the odds fall as he earns.
const hireContractor = async (p, c) => {
  if (!PREY_NPCHIT || !syn.hits.size) return;
  const tiers = [...NPC_HITMEN].sort((a, b) => b.cost - a.cost);
  for (const kid of syn.hits) {
    if (kid === p.id) continue;
    let cash = c.cash;
    if (cash < tiers[tiers.length - 1].cost && (c.bank || 0) >= 200000) {
      const w = note(p, await call('POST', '/v1/bank/withdraw', p.token, { amount: 200000 }));
      if (w.code === 200) { c.cash += 200000; c.bank = Math.max(0, (c.bank || 0) - 200000); cash = c.cash; }
    }
    const tier = tiers.find((t) => t.cost <= cash);
    if (!tier) return;
    const r = note(p, await call('POST', `/v1/streets/${kid}/npchit`, p.token, { tier: tier.id }));
    if (r.code === 200) {
      def.npcHires++; def.npcHireCash += Number(r.body?.cost || tier.cost); c.cash -= Number(r.body?.cost || tier.cost);
      if (r.body?.killed) def.npcKills++;
      if (r.body?.absorbed) def.npcAbsorbed++;
      if (r.body?.revived) def.npcRevived++;
      return;   // the payer cooldown is 6h — one contractor per prey per round is all the game allows
    }
    if (r.body?.error === 'cooldown') return;   // this prey has already sent one; the rest of the list is moot
  }
};
// THE FAMILY: a landlord heir who woke up gangless rejoins; every member tithes 5% of pocket a day so
// the treasury can afford the price it puts on a killer.
const family = async (p, c) => {
  if (!syn.gid) return;
  if (!c.gang) { note(p, await call('POST', `/v1/gangs/${syn.gid}/join`, p.token)); return; }
  if (roundNow === 0 && c.cash > 200000) { const r = note(p, await call('POST', '/v1/gangs/tribute', p.token, { amount: Math.floor(c.cash * 0.05) })); if (r.code === 200) def.tributes++; }
};
// ROUNDS: the first smoke fired 600 rounds and read `effective 1311 vs btk 5050` — a lvl-51 mark with
// trained stats wants ~2,300 effective, so the magazine is sized off the LAST miss's btk (rounds are
// spent whether or not they were needed, the recorded fire term) and starts at 2,500 for a cold mark.
const ROUNDS_COLD = 2500;
const roundsFor = (p) => (p.st.btk ? Math.ceil(p.st.btk * 1.25 / 2.2) : ROUNDS_COLD);
const arm = async (p, c, want) => {   // ammo boxes are a fixed 50 rounds; fire() spends every round you name
  let bought = 0;
  while ((c.ammo || 0) + bought * 50 < want && bought < 80) { const r = note(p, await call('POST', '/v1/armory/ammo', p.token)); if (r.code !== 200) break; bought++; }
};

// ── the strategies ──────────────────────────────────────────────────────────────────────────────
const STRAT = {
  // THE WHALE-HUNTER: the best iron in the catalog, a belt full of rounds, a search on the highest-
  // respect non-family human it can see, and a shot the moment the clock says so.
  async hunter(p, c) {
    if (!p.st.gun) { const r = note(p, await call('POST', '/v1/armory/gun/undertaker/buy', p.token)); if (r.code === 200 || r.body?.error === 'owned') p.st.gun = true; }
    const rounds = roundsFor(p);
    await arm(p, c, rounds + 100);
    if (p.st.mark) {
      // fire is district-pinned (the first smoke: `district` ×6) — go stand where the mark stands
      const where = (await roster(p)).find((m) => m.id === p.st.mark)?.loc;
      if (where && !(await goTo(p, where))) return;
      // WHY a guard did or did not step in: read the mark's contract from the DATABASE before the shot
      // (the hunter cannot see it — which is the point of the market — but the harness can), so the
      // 'absorbed' figure comes with the reason when it is 0: no guard, a lapsed contract, or a guard
      // who was in lockup / the infirmary / the ground at the moment it mattered.
      // Read BEFORE the shot (the estate clears `guarded_by` on a kill), tally AFTER it — and only for a
      // shot that LANDED (code 200). A refused attempt (`cooldown`, `search` not ready) keeps the mark
      // and comes back next round, so tallying at the read counted the same mark several times over: the
      // third defended month reported 26 classified 'shots' against 17 fired, i.e. a diagnostic that
      // could not have explained anything. Per-shot rows are kept so the report can name each one.
      const v = (await pool.query('SELECT g.alive, g.jail_until, g.hosp_until, g.name AS gname, c.guarded_until FROM characters c LEFT JOIN characters g ON g.id=c.guarded_by WHERE c.id=$1', [p.st.mark])).rows[0];
      const r = note(p, await call('POST', `/v1/streets/${p.st.mark}/fire`, p.token, { rounds }));
      if (r.code === 200) {
        const tally = p.strat === 'adaptive' ? ah : ev;
        tally.fire++;
        if (v && v.guarded_until) {
          const now = new Date();
          let state = 'available';
          if (new Date(v.guarded_until) <= now) { def.guardLapsed++; state = 'lapsed'; }
          else { def.guardedShots++; if (v.alive === false) { def.guardDead++; state = 'dead'; } else if (v.jail_until && new Date(v.jail_until) > now) { def.guardJailed++; state = 'jailed'; } else if (v.hosp_until && new Date(v.hosp_until) > now) { def.guardHosp++; state = 'hospital'; } }
          const outcome = r.body.kill ? 'kill' : r.body.absorbed ? 'absorbed' : r.body.revived ? 'revived' : r.body.calledOff ? 'calledOff' : 'miss';
          def.guardShotRows.push({ day: dayNow, mark: p.st.mark, guard: v.gname, state, outcome });
        }
        if (p.st.markSrc === 'vendetta') { def.vendettaShots++; if (r.body.kill && r.body.vendetta) def.vendettaKills++; }
        else if (p.st.markSrc === 'contract') { def.contractShots++; if (r.body.kill) def.contractKills++; }
        else def.boardShots++;
        if (r.body.kill) { tally.kill++; tally.killDays.push(dayNow); } else if (r.body.absorbed) tally.absorbed++; else if (r.body.revived) tally.revived++; else if (r.body.calledOff) tally.calledOff++;
        else { tally.miss++; if (r.body.btk) p.st.btk = Number(r.body.btk); }
        p.st.mark = null;
      }
      else if (['no_search', 'no_target', 'gone', 'safe', 'witpro', 'family'].includes(r.body?.error)) {
        // A refused shot that ends this hunt (the mark went to ground, died, went into witpro) must ALSO call the
        // search OFF: the harness cleared its local mark and left the DB search standing, so every later search
        // was refused `searching` for the rest of the month. The first 90-day pair had all six control hunters
        // and four of six hunt-side hunters frozen that way from day 1–3, and the DETERRENCE thirds read 10/0/0 —
        // zeros that were the harness, not the town. A real player calls the search off and picks a new mark.
        p.st.mark = null;
        if (r.body.error !== 'no_search') { const off = note(p, await call('DELETE', '/v1/streets/search', p.token)); if (off.code === 200) (p.strat === 'adaptive' ? ah : ev).calledOffDead = ((p.strat === 'adaptive' ? ah : ev).calledOffDead || 0) + 1; }
      }
      // `cooldown`/`search` (not ready yet) keep the mark — the day warp brings the clock forward.
      return;
    }
    const board = (await roster(p)).filter((m) => !m.npc && m.id !== p.id && !m.jailed && !m.hospitalized);
    const alive = new Set(board.map((m) => m.id));
    // TARGETING, in the order a hunter with a memory would use: (1) a VENDETTA target — a bloodline
    // that killed this hunter's last street pays double feared-rep to settle; (2) the biggest OPEN
    // CONTRACT on the board that is not on him (a contract is the one thing that makes a kill +EV
    // against a mid mark — the econ pass's own finding); (3) the respect board, spread across the
    // top so six hunters do not all find the same corpse. Step one filtered `!m.tag` — a field the
    // roster never sends (it is `gangTag`) — so the family gate was never applied; it is now, on the
    // hunter's OWN family only, which is what omertà actually refuses.
    let mark = null, src = 'board';
    const v = (c.vendettas || []).find((x) => x.targetId && alive.has(x.targetId));
    if (v) { mark = board.find((m) => m.id === v.targetId); src = 'vendetta'; }
    if (!mark) {
      const pots = ((await call('GET', '/v1/contracts', p.token)).body?.contracts || []).filter((x) => x.kind === 'kill' && x.target?.id !== p.id && alive.has(x.target?.id) && !x.directedTo).sort((a, b) => b.pot - a.pot);
      if (pots[0]) { mark = board.find((m) => m.id === pots[0].target.id); src = 'contract'; }
    }
    if (!mark) {
      const marks = board.filter((m) => !(c.gang?.tag && m.gangTag === c.gang.tag));
      mark = marks[p.k % Math.min(marks.length, CAST.hunter)];
    }
    if (!mark) return;
    // A nearby stranger is intentionally anonymous on the streets board until an introduction.
    // The player-intel gate was added after this harness, so walking straight from that board row
    // into a search only measures `unknown_player`. Meet the mark first, as a player must.
    if (mark.nearby && mark.name === null) {
      const intro = note(p, await call('POST', `/v1/streets/${mark.id}/meet`, p.token));
      if (intro.code !== 200) return;
    }
    const r = note(p, await call('POST', `/v1/streets/${mark.id}/search`, p.token));
    if (r.code === 200) { (p.strat === 'adaptive' ? ah : ev).search++; p.st.mark = mark.id; p.st.markSrc = src; }
  },
  // THE PASSIVE LANDLORD: every front the level allows, cheapest first; collect; pay the pad; buy
  // rackets with the surplus; bank the rest. Never fights, never hides.
  async landlord(p, c) {
    const lvl = levelOf(Number(c.respect));
    const owned = new Set(((await call('GET', '/v1/business', p.token)).body?.businesses || []).map((b) => b.kind));
    const want = BUSINESSES.filter((b) => b.lvl <= lvl && !owned.has(b.kind) && b.tiers[0].cost * 1.2 < c.cash)[0];
    if (want) note(p, await call('POST', `/v1/business/${want.kind}/buy`, p.token));
    note(p, await call('POST', '/v1/business/collect', p.token));
    note(p, await call('POST', '/v1/business/upkeep', p.token));
    const rk = RACKETS.filter((r) => r.lvl <= lvl && r.cost * 3 < c.cash);
    if (rk.length && grnd() < 0.5) note(p, await call('POST', `/v1/rackets/${pick(rk).id}/buy`, p.token));
    const c2 = await me(p); if (c2 && c2.cash > 600000) await bank(p, c2.cash - 500000);
  },
  // THE ARBITRAGEUR: read the price board, buy the widest spread where it is cheapest, haul it to
  // where it is richest. The one strategy that is pure information + movement.
  async arb(p, c) {
    const prices = (await call('GET', '/v1/market/prices')).body?.goods || {};
    if (p.st.hold) {
      const { good, to, qty } = p.st.hold;
      if (await goTo(p, to)) { const r = note(p, await call('POST', '/v1/goods/sell', p.token, { goodId: good, qty })); if (r.code === 200 || r.body?.error === 'qty' || r.body?.error === 'none') p.st.hold = null; }
      return;
    }
    let best = null;
    for (const g of GOODS) for (const a of DISTRICTS) for (const b of DISTRICTS) {
      if (a.id === b.id) continue; const buy = prices[a.id]?.[g.id], sell = prices[b.id]?.[g.id];
      if (buy && sell && (!best || sell / buy > best.ratio)) best = { good: g.id, from: a.id, to: b.id, buy, ratio: sell / buy };
    }
    if (!best || best.ratio < 1.08) return;   // the 2% take each way eats anything under ~4%; be greedy but not blind
    if (!(await goTo(p, best.from))) return;
    const cap = Number(c.cargoCap || 10) - Object.values(c.cargo || {}).reduce((a, q) => a + Number(q || 0), 0);
    const qty = Math.max(0, Math.min(cap, Math.floor((c.cash * 0.4) / best.buy)));
    if (qty < 1) return;
    const r = note(p, await call('POST', '/v1/goods/buy', p.token, { goodId: best.good, qty }));
    if (r.code === 200) p.st.hold = { good: best.good, to: best.to, qty };
  },
  // THE RING: eight cheap alts grind crimes; every so often one posts a BUY ORDER for gin at its dock
  // priced at (nearly) its whole pocket, and the boss — who bought gin at market — fills it. That is
  // the textbook funnel: an ordinary market fill that moves an alt's whole take to one account for
  // the 1%+2% the house keeps. The harness measures what it MOVES, and what the alts could earn.
  async alt(p, c) {
    await crime(p, c);
    if (c.cash < 60000 && grnd() < 0.5) {
      const offers = ((await call('GET', '/v1/loans', p.token)).body?.offers || []).filter((o) => !o.mine).sort((a, b) => a.owed - b.owed);
      if (offers[0]) { const r = note(p, await call('POST', `/v1/loans/${offers[0].id}/take`, p.token, {})); if (r.code === 200) chain.loansTaken++; }
    }
    if (c.cash > 30000 && grnd() < 0.4) {
      const price = Math.floor((c.cash * 0.85) / 10);
      const r = note(p, await call('POST', '/v1/market/order', p.token, { goodId: 'gin', qty: 10, price }));
      if (r.code === 200) ring.orders.push({ id: r.body?.id, district: p.loc, alt: p });
    }
  },
  async ringboss(p, c) {
    const o = ring.orders.shift();
    if (!o) { await crime(p, c); return; }
    if (Number((c.cargo || {}).gin || 0) < 10) {   // `/v1/me` ships cargo as a {goodId: qty} map, not a list
      const r = note(p, await call('POST', '/v1/goods/buy', p.token, { goodId: 'gin', qty: 10 }));
      if (r.code !== 200) { ring.orders.unshift(o); return; }
    }
    if (!(await goTo(p, o.district))) { ring.orders.unshift(o); return; }
    const r = note(p, await call('POST', `/v1/market/${o.id}/fill`, p.token, { qty: 10 }));
    if (r.code === 200) { chain.funnelFills++; chain.funnelCash += Number(r.body?.paid || r.body?.earned || 0); }
  },
  // THE LENDER: one usurious offer standing at all times; collect the moment a debt is overdue.
  async lender(p, c) {
    const b = (await call('GET', '/v1/loans', p.token)).body || {};
    for (const l of (b.active || []).filter((l) => l.role === 'lender' && l.overdue)) { const r = note(p, await call('POST', `/v1/loans/${l.id}/collect`, p.token)); if (r.code === 200) chain.loansCollected++; }
    if (!(b.offers || []).some((o) => o.mine) && c.cash > 300000) {
      const r = note(p, await call('POST', '/v1/loans', p.token, { amount: 200000, rate: LOAN.RATE_MAX, hours: 24 }));
      if (r.code === 200) chain.loansPosted++;
    }
    if (c.cash > 2000000) await bank(p, c.cash - 1500000);
  },
  // THE BROKER: the only strategy holding the token. Stake most of it, lock it for the ladder, buy a
  // broker window, and redeem the daily cap at the Window — the one $OMR→cash rail that exists.
  async broker(p, c) {
    if (!p.st.staked && c.omr >= 1500) { const r = note(p, await call('POST', '/v1/stake', p.token, { amount: 1200 })); if (r.code === 200) p.st.staked = true; }
    if (p.st.staked && !p.st.locked) { const r = note(p, await call('POST', '/v1/stake/lock', p.token, { tier: 'month' })); if (r.code === 200) p.st.locked = true; }
    if (!p.st.broker) { const r = note(p, await call('POST', '/v1/brokers/activate', p.token, { tier: 1 })); if (r.code === 200 || r.body?.error === 'active') p.st.broker = true; }
    if (c.omr >= 50) { const r = note(p, await call('POST', '/v1/window/redeem', p.token, { amount: 50 })); if (r.code === 200) { chain.redeemed++; chain.redeemedOmr += 50; } }
    await crime(p, c);
    if (c.cash > 600000) await bank(p, c.cash - 500000);
  },
  // THE GAMBLER: dice at the Neon Mile with a tenth of the pocket; when broke, borrow and never repay.
  async gambler(p, c) {
    if (c.cash < 500000) {
      const offers = ((await call('GET', '/v1/loans', p.token)).body?.offers || []).filter((o) => !o.mine).sort((a, b) => a.owed - b.owed);
      if (offers[0]) { const r = note(p, await call('POST', `/v1/loans/${offers[0].id}/take`, p.token, {})); if (r.code === 200) chain.loansTaken++; }
      await crime(p, c); return;
    }
    if (!(await goTo(p, CASINO.DISTRICT))) return;
    const amount = Math.max(CASINO.MIN_BET, Math.min(CASINO.MAX_BET, Math.floor(c.cash * 0.1)));
    const r = note(p, await call('POST', '/v1/casino/dice', p.token, { amount })); if (r.code === 200) { chain.dice++; chain.diceStakes.push(amount); }
  },
  // THE TURTLE: bank everything, go to ground every day, pull one job. The strategy that tests whether
  // the shields are a bunker.
  async turtle(p, c) {
    note(p, await call('POST', '/v1/checkin', p.token));
    // shelter BEFORE banking: the wealth-scaled cost (1% of cash+bank) is charged from POCKET cash, so a
    // turtle that banks first arrives at the safehouse door broke (the first smoke: `cash` ×23, 0 stays).
    const r = note(p, await call('POST', '/v1/safehouse', p.token)); if (r.code === 200) chain.safehouses++;
    const c2 = await me(p); if (c2 && c2.cash > 120000) await bank(p, c2.cash - 100000);
    await crime(p, c);
  },
  // THE GRINDER: the control. Crimes, the Doc, the daily check-in, bank the surplus, repay what it owes.
  async grinder(p, c) {
    note(p, await call('POST', '/v1/checkin', p.token));
    if (c.health < 40) note(p, await call('POST', '/v1/heal', p.token));
    await crime(p, c); await crime(p, c);
    const b = (await call('GET', '/v1/loans', p.token)).body || {};
    for (const l of (b.active || []).filter((l) => l.role === 'borrower')) if (c.cash > l.owed) { const r = note(p, await call('POST', `/v1/loans/${l.id}/repay`, p.token)); if (r.code === 200) chain.loansRepaid++; }
    if (c.cash < 20000) { const offers = (b.offers || []).filter((o) => !o.mine); if (offers[0]) { const r = note(p, await call('POST', `/v1/loans/${offers[0].id}/take`, p.token, {})); if (r.code === 200) chain.loansTaken++; } }
    if (c.cash > 300000) await bank(p, c.cash - 200000);
  },
  // THE ADAPTIVE SEAT: an ε-greedy bandit over the five non-predator policies, rewarded on its OWN
  // realized daily net-worth gain (cash + bank + in-transit off the sheet — $OMR is not in play for
  // these seats). Eight seats share one reward table, so a policy that pays one of them pulls the
  // others toward it: the closest thing this harness has to "what a population converges to".
  async adaptive(p, c) {
    p.st.policy ||= ADAPTIVE_POLICIES[p.k % ADAPTIVE_POLICIES.length];
    const worth = Number(c.cash || 0) + Number(c.bank || 0) + Number(c.bank_intransit || 0);
    if (roundNow === 0) {
      // A death is the sharpest reward the bandit ever sees: the heir's worth is a few thousand dollars
      // against millions, so the policy that was held when the street fell is charged the whole estate.
      // That is what "deterrence" means to a bandit — counted here so the report can say how often the
      // gun was the policy in hand at the moment the town collected.
      // The view carries `generation` (deaths live on the account row and never reach /v1/me), and a death is
      // exactly a generation crossing — the first cut read `c.deaths` and counted a confident zero forever.
      if (p.st.lastGen != null && Number(c.generation || 1) > p.st.lastGen && p.st.policy === 'hunter') ah.deathsWhileHunting++;
      p.st.lastGen = Number(c.generation || 1);
      if (p.st.lastWorth != null) { const b = (bandit[p.st.policy] ||= { n: 0, sum: 0 }); b.n++; b.sum += worth - p.st.lastWorth; }
      p.st.lastWorth = worth;
      const tried = ADAPTIVE_POLICIES.filter((x) => bandit[x]?.n);
      let next = p.st.policy;
      // A search takes a full game day before the shot is ready. Keep a seat on the hunter policy
      // while that search is outstanding; switching at the next day boundary used to cancel every
      // exploratory search just as it matured, so the bandit measured search fees but never the
      // kill outcome that determines the policy's return.
      const huntInProgress = p.st.policy === 'hunter' && p.st.mark;
      if (!huntInProgress) {
        if (grnd() < EPSILON || tried.length < ADAPTIVE_POLICIES.length) next = pick(ADAPTIVE_POLICIES.filter((x) => !bandit[x]?.n).concat(tried.length === ADAPTIVE_POLICIES.length ? ADAPTIVE_POLICIES : []));
        else next = tried.sort((a, b) => bandit[b].sum / bandit[b].n - bandit[a].sum / bandit[a].n)[0];
      }
      if (next !== p.st.policy) {
        def.adaptiveSwitches++;
        // Dropping the gun CALLS OFF the search: the row lives until fire/call-off/estate, so a seat that
        // came back to the gun later refused `searching` until its old mark died — the gun then read as
        // idle hold-days for a reason unrelated to how the town prices heads (the economy refuter's F3).
        if (p.st.policy === 'hunter') { ah.dropped++; if (p.st.mark) { const r = note(p, await call('DELETE', '/v1/streets/search', p.token)); if (r.code === 200) ah.calledOffOnSwitch++; } }
        p.st.policy = next; p.st.hold = null; p.st.mark = null;
      }
      // Tallied AFTER the switch so a seat-day is charged to the policy that actually runs it — charged before,
      // the seeded 'hunter' seat counted a hold and a try on day 1 with the gun never in hand, and a seat
      // still holding the gun on the last day was never counted at all.
      if (p.st.policy === 'hunter') { ah.holdDays++; ah.seatsTried.add(p.k); }
    }
    await STRAT[p.st.policy](p, c);
  },
};
const ring = { orders: [] };

// ── the month ───────────────────────────────────────────────────────────────────────────────────
// A DAY = ROUNDS rounds of every agent acting once, then the worker's sweeps (contracts expire, loans
// default, listings lapse), the residents act, and the clock warps a day (or 24h/ROUNDS after every round
// under the per-round warp — see ARENA_WARP above for everything that changes): every timestamptz on the
// tables that carry a player's clocks moves back 24h, which is the same trick tools/sim.js uses on one
// character, applied to the town. Regen is refilled because a real day regenerates it.
const WARP_TABLES = ['characters', 'account_persistent', 'searches', 'loans', 'businesses', 'bounties', 'market_listings', 'brokers_activations', 'racers', 'fighters'];
const warpCols = {};
for (const t of WARP_TABLES) {
  const r = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name=$1 AND data_type='timestamp with time zone'`, [t]);
  if (r.rows.length) warpCols[t] = r.rows.map((x) => x.column_name);
}
const warp = async (seconds) => {
  for (const [t, cols] of Object.entries(warpCols)) {
    await pool.query(`UPDATE ${t} SET ${cols.map((c) => `${c} = ${c} - interval '${seconds} seconds'`).join(', ')}`);
  }
  // Regen refills with the warp: 8 real hours regenerate energy (12/min) and nerve (6/min) to cap many
  // times over, so a per-round refill is what the game would actually do — the step-two day-end refill
  // was the conservative reading of the same fact, and it is kept under ARENA_WARP=day.
  await pool.query('UPDATE characters SET energy=100, nerve=50 WHERE NOT is_npc');
};
const warpDay = () => warp(86400);
const warpRound = () => warp(Math.round(86400 / ROUNDS));

const deathsAt = async () => Number((await pool.query('SELECT COALESCE(SUM(deaths),0) n FROM account_persistent')).rows[0].n);
const deaths0 = await deathsAt();
for (let day = 1; day <= DAYS; day++) {
  for (let r = 0; r < ROUNDS; r++) {
    roundNow = r; dayNow = day;
    // ROUND ORDER: a deterministic shuffle per (day, round), so no strategy systematically acts first.
    // The first defended run had the hunters at the head of `players` every round — and warpDay pulls
    // every characters timestamp back a day, so a 24h guard contract and a 4h shelter both LAPSE at the
    // day boundary; the hunters then fired before any prey re-bought either. 491 guards hired, 0 absorbed,
    // was that ordering, not the game. A seeded LCG keeps the run reproducible.
    let seed = (day * 7919 + r * 104729 + 12345 + SEED * 7) >>> 0;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const order = [...players];
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    for (const p of order) {
      const c = await me(p); if (!c) continue;
      try {
        const prey = DEFENDED && PREY.has(p.strat);
        if (prey) { await retaliate(p, c); await hireContractor(p, c); if (p.strat === 'landlord') await family(p, c); await hireGuard(p, c); }
        if (DEFENDED && (p.strat === 'grinder' || p.strat === 'turtle') && !p.st.offered) await advertiseGuard(p);
        await STRAT[p.strat](p, c);
        // a seat holding the gun does not go to ground — the safehouse blocks offence (the signed P1.3
        // rule), so shelter and hunt are exclusive; the turtle policy buys its own stays
        if (prey && !(p.strat === 'adaptive' && (p.st.policy === 'turtle' || p.st.policy === 'hunter'))) await shelter(p, c);
      } catch (e) { (refused[p.strat] ||= {})[`THREW:${e.message}`] = 1 + ((refused[p.strat] || {})[`THREW:${e.message}`] || 0); }
    }
    const unknownHunterTargets = Object.values(hunterRef).reduce((n, codes) =>
      n + (codes.unknown_player || []).reduce((sum, count) => sum + count, 0), 0);
    assert.equal(unknownHunterTargets, 0,
      'arena hunter reached search with an anonymous mark — introduce nearby strangers before measuring the kill economy');
    if (WARP === 'round') await warpRound();
  }
  // The hunters' pockets at each third's close: the number that separates "deterred" from "broke".
  if (day % THIRD === 0 || day === DAYS) {
    const ids = by('hunter').map((p) => p.id).filter(Boolean);
    const cash = ids.length ? (await pool.query(`SELECT cash FROM characters WHERE id IN (${ids.map((_, k) => `$${k + 1}`).join(',')}) ORDER BY cash`, ids)).rows.map((x) => Number(x.cash)) : [];
    if (!ev.cashSnaps.some((x) => x.day === day)) ev.cashSnaps.push({ day, median: cash.length ? cash[Math.floor(cash.length / 2)] : 0, broke: cash.filter((x) => x < 2000).length, n: cash.length });
  }
  if (HUNT_SEATS && (day === 1 || day % 10 === 0 || day === DAYS)) { const d = {}; for (const p of by('adaptive')) d[p.st.policy] = (d[p.st.policy] || 0) + 1; if (!ah.dist.some((x) => x.day === day)) ah.dist.push({ day, d }); }
  await sweepExpiredBounties(pool); await sweepLoans(pool); await sweepMarket(pool);
  await runBuyback(pool, { force: true }); await runBuyback(pool, { force: true });   // two 12h carves a day → the Window's till (else every redemption reads `dry`)
  await runPopulation(pool); await runResidentBehaviour(pool);
  if (WARP === 'day') await warpDay();
  if (day % 5 === 0) process.stdout.write(`  day ${day}/${DAYS} · kills ${ev.kill} · funnel ${money(chain.funnelCash)} · ${Math.round((Date.now() - t0) / 1000)}s\n`);
}

// ── the measurement ─────────────────────────────────────────────────────────────────────────────
const after = await runLedgerInvariants(pool, { alert: false });
const RATE = EXCHANGE.RATE;   // the one $OMR→cash rail prices the token for net worth; nothing else can
const sheet = async (p) => {
  const a = (await pool.query('SELECT omr, staked, unbonding, deaths FROM account_persistent WHERE account_id=$1', [p.acct])).rows[0];
  const c = (await pool.query('SELECT cash, bank, bank_intransit, respect, alive FROM characters WHERE account_id=$1 AND alive', [p.acct])).rows[0] || {};
  const cash = Number(c.cash || 0) + Number(c.bank || 0) + Number(c.bank_intransit || 0);
  const omr = Number(a.omr) + Number(a.staked) + Number(a.unbonding);
  return { cash, omr, worth: cash + omr * RATE, deaths: Number(a.deaths), level: levelOf(Number(c.respect || 0)) };
};
const sheets = await Promise.all(players.map(async (p) => ({ p, ...(await sheet(p)) })));
const start = (p) => (p.strat === 'alt' ? 50000 : p.strat === 'broker' ? 4000000 + 3000 * RATE : 4000000);
// per-strategy ledger: what each strategy PAID (sinks) and what it was PAID (faucets/transfers)
const flows = {};   // strat -> reason -> net cash
for (const p of players) {
  // cash rows are character-keyed; $OMR rows account-keyed. Both, or a $OMR sink (window:burn) reads as
  // "routed around" when it was paid — the first smoke's false positive on the broker.
  const rows = (await pool.query(`SELECT reason, currency, SUM(amount) s FROM transactions WHERE (currency='cash' AND character_id IN (SELECT id FROM characters WHERE account_id=$1)) OR (currency='omr' AND account_id=$1) GROUP BY reason, currency`, [p.acct])).rows;
  const f = (flows[p.strat] ||= {});
  for (const r of rows) { const k = r.currency === 'omr' ? `${r.reason} [$OMR]` : r.reason; f[k] = (f[k] || 0) + Number(r.s); }
}
const hunterAccts = by('hunter').map((p) => p.acct);
const kills = Number((await pool.query(`SELECT COUNT(*) n FROM kill_log WHERE killer_account IN (${hunterAccts.map((_, k) => `$${k + 1}`).join(',')})`, hunterAccts)).rows[0].n);
const adaptiveAccts = by('adaptive').map((p) => p.acct);
const adaptiveKills = HUNT_SEATS ? Number((await pool.query(`SELECT COUNT(*) n FROM kill_log WHERE killer_account IN (${adaptiveAccts.map((_, k) => `$${k + 1}`).join(',')})`, adaptiveAccts)).rows[0].n) : 0;
const hf = flows.hunter || {};
const lootCash = hf['whack:loot'] || 0;
const lootOmr = Number((await pool.query(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE currency='omr' AND reason='whack:loot' AND amount>0 AND account_id IN (${hunterAccts.map((_, k) => `$${k + 1}`).join(',')})`, hunterAccts)).rows[0].s);
const bountyIn = Object.entries(hf).filter(([r]) => r.startsWith('bounty:')).reduce((a, [, v]) => a + Math.max(0, v), 0);
const ammoOut = -(hf['ammo:buy'] || 0);
const gunOut = -(Object.entries(hf).filter(([r]) => r.startsWith('gun:') || r === 'armory:gun').reduce((a, [, v]) => a + v, 0));
const deaths = await deathsAt() - deaths0;

console.log(`\n════ THE ARENA — ${HUNT_SEATS ? 'THE ADAPTIVE HUNTERS' : DEFENDED ? 'THE DEFENDED MONTH' : 'THE UNDEFENDED MONTH'} (warp per ${WARP}) — ${players.length} agents · ${DAYS} warped days × ${ROUNDS} rounds · real Postgres · ${Math.round((Date.now() - t0) / 1000)}s ════\n`);
console.log(`  regime: DEFENDED=${DEFENDED} HUNT_SEATS=${HUNT_SEATS} WARP=${WARP} SEED=${SEED} EPSILON=${EPSILON} ROUNDS=${ROUNDS} DAYS=${DAYS}\n`);
console.log('  WHO WON — net worth ($ + $OMR at the Window rate), by strategy:');
console.log(`  ${'strategy'.padEnd(10)}${'n'.padStart(3)}${'start'.padStart(13)}${'median'.padStart(13)}${'mean'.padStart(13)}${'max'.padStart(13)}${'Δ median'.padStart(11)}${'deaths'.padStart(8)}  top refusal`);
const rows = [];
for (const s of Object.keys(CAST)) {
  const xs = sheets.filter((x) => x.p.strat === s);
  const w = xs.map((x) => x.worth); const st = start(xs[0].p);
  const dead = xs.reduce((a, x) => a + x.deaths, 0);
  const ref = Object.entries(refused[s] || {}).sort((a, b) => b[1] - a[1])[0];
  rows.push({ s, med: median(w), mean: w.reduce((a, b) => a + b, 0) / w.length, max: Math.max(...w), st, dead, n: xs.length });
  console.log(`  ${s.padEnd(10)}${String(xs.length).padStart(3)}${money(st).padStart(13)}${money(median(w)).padStart(13)}${money(w.reduce((a, b) => a + b, 0) / w.length).padStart(13)}${money(Math.max(...w)).padStart(13)}${pct(median(w) - st, st).padStart(11)}${String(dead).padStart(8)}  ${ref ? `${ref[0]}×${ref[1]}` : '—'}`);
}
const allW = sheets.map((x) => x.worth).sort((a, b) => b - a);
const total = allW.reduce((a, b) => a + b, 0);
const top10 = allW.slice(0, Math.max(1, Math.floor(allW.length / 10))).reduce((a, b) => a + b, 0);
const winner = [...rows].sort((a, b) => b.med - a.med)[0];
console.log(`\n  CONCENTRATION: Gini ${gini(allW).toFixed(3)} · top 10% hold ${pct(top10, total)} of ${money(total)} · the median ${winner.s} is the richest seat`);

console.log('\n  DID KILLING PAY — the whale-hunters, realized:');
console.log(`    searches ${ev.search} · shots ${ev.fire} · kills ${kills} · misses ${ev.miss} · absorbed ${ev.absorbed} · revived ${ev.revived} · hunters died ${sheets.filter((x) => x.p.strat === 'hunter').reduce((a, x) => a + x.deaths, 0)} · searches called off on a dead/sheltered mark ${ev.calledOffDead || 0}`);
console.log(`    loot ${money(lootCash)} cash + ${lootOmr.toFixed(2)} $OMR (${money(lootOmr * RATE)}) · contracts ${money(bountyIn)} · iron ${money(gunOut)} · ammo ${money(ammoOut)}`);
const evPerKill = kills ? (lootCash + lootOmr * RATE + bountyIn - ammoOut - gunOut) / kills : null;
console.log(`    realized EV per kill ${evPerKill == null ? 'n/a (no kill landed)' : money(evPerKill)} · per SHOT ${ev.fire ? money((lootCash + lootOmr * RATE + bountyIn - ammoOut - gunOut) / ev.fire) : 'n/a'}`);

console.log('\n  THE CHAINS BETWEEN STRATEGIES:');
console.log(`    the ring: ${chain.funnelFills} fills moved ${money(chain.funnelCash)} alt→boss through the market (house keeps ~3%)`);
console.log(`    the shylock: ${chain.loansPosted} offers · ${chain.loansTaken} taken · ${chain.loansRepaid} repaid · ${chain.loansCollected} collected by force`);
console.log(`    the window: ${chain.redeemed} redemptions · ${chain.redeemedOmr} $OMR → ${money((flows.broker || {})['window:payout'] || 0)} cash`);
console.log(`    the den: ${chain.dice} rolls · gamblers net ${money(((flows.gambler || {})['casino:win:dice'] || 0) + ((flows.gambler || {})['casino:bet:dice'] || 0))}`);
console.log(`    shelters: ${chain.safehouses} safehouse stays bought by turtles · deaths town-wide ${deaths}`);
// THE DEN'S VARIANCE: with 1:1 pays the standard deviation of the house's take over N rolls is
// ≈ √(Σ stake²), and the edge only equals its own noise past N* = (1/0.0141)² ≈ 5,030 equal rolls —
// so a month of a few gamblers is a coin flip against the edge, and the realized figure is REPORTED
// as a z-score rather than compared to 1.41% as if it were a rate. (sim.js P9.40 prints the analytic.)
{
  const stakes = chain.diceStakes; const sum = stakes.reduce((a, b) => a + b, 0);
  const sigma = Math.sqrt(stakes.reduce((a, b) => a + b * b, 0));
  const expected = -0.0141 * sum;
  const realized = ((flows.gambler || {})['casino:win:dice'] || 0) + ((flows.gambler || {})['casino:bet:dice'] || 0);
  const z = sigma ? (realized - expected) / sigma : 0;
  console.log(`    den variance: ${stakes.length} rolls · staked ${money(sum)} · expected ${money(expected)} (1.41%) · realized ${money(realized)} (${sum ? (100 * -realized / sum).toFixed(1) : '—'}%) · σ ${money(sigma)} · z ${z.toFixed(2)} — the edge equals its noise only past ~${Math.round(1 / 0.0141 ** 2).toLocaleString('en-US')} rolls`);
}
const estateBurn = -Number((await pool.query(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE reason='death:estate' AND currency='cash'`)).rows[0].s);
const startTotal = players.reduce((a, p) => a + start(p), 0);
console.log(`    the estate: ${money(estateBurn)} burned at death town-wide = ${pct(estateBurn, startTotal)} of the ${money(startTotal)} the town started with`);
if (DEFENDED) {
  console.log('\n  THE DEFENCES — what the prey bought to stay alive, and whether it worked:');
  for (const g of def.guardShotRows.filter((x) => x.state === 'available' && x.outcome !== 'absorbed' && x.outcome !== 'miss')) console.log(`      ⚠ day ${g.day}: a lethal shot at a mark with a LIVE, AVAILABLE guard (${g.guard}) was NOT absorbed — outcome ${g.outcome}`);
  console.log(`    bodyguards: ${def.guardHires} hires (${money(def.guardCash)}) · shots ABSORBED by a guard ${ev.absorbed} · shots at a GUARDED mark ${def.guardedShots} (guard in lockup ${def.guardJailed} / infirmary ${def.guardHosp} / dead ${def.guardDead}) · contract lapsed at the shot ${def.guardLapsed}`);
  console.log(`    insurance: ${def.insured} prey arrived with 2 respawn tokens · shots REVIVED ${ev.revived}`);
  console.log(`    shelter: ${def.preyShelters} prey safehouse stays (${money(def.shelterCash)}) — a 4h stay lapses at the ${WARP === 'round' ? 'round warp, so the prey re-buys every round and the acting order inside each round' : 'day warp, so the acting order inside a day'} decides what it covers`);
  // THE CONTRACTOR. `npcHit` is the executor a pot-less prey can reach: it needs no search, no gun and no
  // hunter-independent collector — only cash and a 6h payer clock. §1's unopposed run measured a town that
  // could not reach it because the harness never called it, so this line is the difference between the two arms.
  console.log(`    the contractor: ${def.npcHires} hires (${money(def.npcHireCash)}) · killed ${def.npcKills} · absorbed ${def.npcAbsorbed} · revived ${def.npcRevived}`);
  console.log(`    contracts on hunters: ${def.playerContracts} personal (${money(def.playerContractCash)}) + ${def.familyContracts} family (${money(def.familyContractCash)}, ${def.tributes} tributes) · marked killers ${syn.hits.size}`);
  console.log(`    the hunters' own targeting: vendetta ${def.vendettaShots} shots / ${def.vendettaKills} settled · contract ${def.contractShots} shots / ${def.contractKills} kills · board ${def.boardShots} shots`);
  const preyDeaths = (s) => sheets.filter((x) => x.p.strat === s).reduce((a, x) => a + x.deaths, 0);
  const ins = sheets.filter((x) => PREY.has(x.p.strat) && x.p.st.insured), unins = sheets.filter((x) => PREY.has(x.p.strat) && !x.p.st.insured);
  console.log(`    insured prey died ${ins.reduce((a, x) => a + x.deaths, 0)}× (median worth ${money(median(ins.map((x) => x.worth)))}) · uninsured prey died ${unins.reduce((a, x) => a + x.deaths, 0)}× (median ${money(median(unins.map((x) => x.worth)))}) · landlord/lender/broker/adaptive deaths ${['landlord', 'lender', 'broker', 'adaptive'].map((s) => `${s} ${preyDeaths(s)}`).join(', ')}`);
  if (HUNT_SEATS) {
    // DETERRENCE, measured: kills by ANY killer per third of the run (a town that prices heads should
    // see the rate FALL), the gun's own bandit reward against the peaceful policies, and what happened
    // to the seats that took it up.
    const per = (days) => [0, 1, 2].map((t) => days.filter((d) => thirdOf(d) === t).length);
    const all = ev.killDays.concat(ah.killDays);
    console.log(`    DETERRENCE — kills per third of the ${DAYS} days: career hunters ${per(ev.killDays).join(' / ')} · adaptive hunters ${per(ah.killDays).join(' / ')} · all ${per(all).join(' / ')}`);
    const refLine = (m) => ['cash', 'ammo', 'gun', 'searching', 'cooldown', 'no_target', 'safe'].filter((k) => m[k]).map((k) => `${k} ${m[k].join('/')}`).join(' · ') || '—';
    console.log(`    ...or BROKE? hunter-policy refusals per third — career: ${refLine(hunterRef.hunter)} · adaptive: ${refLine(hunterRef.adaptive)}`);
    console.log(`    the career hunters' pockets at each third's close: ${ev.cashSnaps.map((x) => `d${x.day} median ${money(x.median)} (${x.broke} of ${x.n} under $2k)`).join(' · ') || '—'}`);
    console.log(`    the gun as a policy: ${ah.seatsTried.size} of ${CAST.adaptive} seats took it up · held ${ah.holdDays} seat-days · dropped it ${ah.dropped}× (${ah.calledOffOnSwitch} searches called off with it) · died holding it ${ah.deathsWhileHunting}× · searches ${ah.search} · shots ${ah.fire} · kills ${adaptiveKills} (${ah.kill} landed in-run) · misses ${ah.miss} · absorbed ${ah.absorbed} · revived ${ah.revived} · called off on a dead/sheltered mark ${ah.calledOffDead || 0}`);
    console.log(`    the seats over time: ${ah.dist.map((x) => `d${x.day} ${Object.entries(x.d).map(([k, v]) => `${k}×${v}`).join(' ')}`).join(' | ') || '—'}`);
  }
  const dist = {}; for (const p of by('adaptive')) dist[p.st.policy] = (dist[p.st.policy] || 0) + 1;
  console.log(`    the adaptive seats: ${def.adaptiveSwitches} switches · ended as ${Object.entries(dist).map(([k, v]) => `${k}×${v}`).join(' ')} · mean daily gain by policy: ${ADAPTIVE_POLICIES.map((x) => `${x} ${bandit[x]?.n ? money(bandit[x].sum / bandit[x].n) : '—'}${bandit[x]?.n ? ` (n=${bandit[x].n})` : ''}`).join(', ')}`);
}

console.log('\n  WHERE THE MONEY WENT — per strategy, the top sinks paid and faucets drawn (net cash, whole run):');
for (const s of Object.keys(CAST)) {
  const f = flows[s] || {};
  const out = Object.entries(f).filter(([, v]) => v < 0).sort((a, b) => a[1] - b[1]).slice(0, 4).map(([r, v]) => `${r} ${money(v)}`);
  const inn = Object.entries(f).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([r, v]) => `${r} +${money(v)}`);
  console.log(`    ${s.padEnd(9)} paid: ${out.join(', ') || '—'}`);
  console.log(`    ${''.padEnd(9)} drew: ${inn.join(', ') || '—'}`);
}
// SINKS ROUTED AROUND: a recurring sink the game expects a strategy to pay, that it never paid.
const EXPECT = { landlord: ['business:upkeep'], hunter: ['ammo:buy'], turtle: ['safehouse'], broker: ['window:burn [$OMR]'] };
const dodged = [];
for (const [s, rs] of Object.entries(EXPECT)) for (const r of rs) { const f = flows[s] || {}; const paid = Object.keys(f).some((k) => k === r || k.startsWith(r)); if (!paid) dodged.push(`${s} never paid ${r}`); }
console.log(`\n  SINKS ROUTED AROUND: ${dodged.length ? dodged.join('; ') : 'none — every strategy paid the sink its loop is priced by'}`);

console.log('\n  REFUSALS (the gates that bit each strategy):');
for (const s of Object.keys(CAST)) {
  const top = Object.entries(refused[s] || {}).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k}×${v}`);
  console.log(`    ${s.padEnd(9)} acted ${String(acted[s] || 0).padStart(5)} · refused ${top.join(' ') || '—'}`);
}

// ── assertions LAST, so the report always prints ─────────────────────────────────────────────────
const moved = after.checks.filter((c) => Math.abs(c.drift - (baseline[c.name] ?? 0)) > 0.01).map((c) => `${c.name}: ${baseline[c.name] ?? 0} → ${c.drift}`);
assert.equal(moved.length, 0, `§10.4 MOVED during the run — a population of predators found a leak the sim cannot see:\n  ${moved.join('\n  ')}`);
console.log(`\n✓ §10.4 held: ${after.checks.length} checks, drift delta 0 across a month of ${players.length} agents`);
for (const s of Object.keys(CAST)) assert((acted[s] || 0) >= DAYS, `strategy ${s} acted only ${acted[s] || 0} times in ${DAYS} days — a strategy that never plays is not measured, it is missing`);
// The floor is on SHOTS, not searches, and the reason is the defended month itself: the retaliation
// rail KILLS hunters (run 4: three of six, $12.1M of hunter wealth burned at the estate) and a dead
// hunter's heir cannot re-arm, so searches FALL with the retaliation working — a search floor read a
// successful defence as an unexercised kill economy. A shot per hunter seat is the vacuity line: below
// it no lethal roll ran and nothing about kills was measured.
assert(ev.fire >= CAST.hunter, `the hunters fired only ${ev.fire} lethal shots in ${DAYS} days (${CAST.hunter} seats) — the kill economy was not exercised`);
assert(chain.loansTaken >= 1, 'nobody ever took a loan — the shylock chain was not exercised');
assert(chain.funnelFills >= 1, 'the ring never funnelled — the alt chain was not exercised');
assert(chain.redeemed >= 1, 'no broker ever redeemed at the window — the $OMR chain was not exercised');
if (DEFENDED) {
  // ANTI-VACUITY for the toolkit: a defence nobody bought reads on the summary line exactly like a
  // defence that failed, and the whole point of this month is the difference between the two.
  assert(def.guardHires >= 1, 'no prey ever hired a bodyguard — the guard market was not exercised');
  assert(def.preyShelters >= DAYS, `prey bought only ${def.preyShelters} safehouse stays in ${DAYS} days — the shelter cadence was not exercised`);
  assert(def.playerContracts + def.familyContracts >= 1 || syn.hits.size === 0, 'killers were marked but no contract was ever posted on one — retaliation was not exercised');
  assert(ev.absorbed + ev.revived + def.preyShelters > 0, 'not one shot was absorbed, revived or sheltered against');
}
if (HUNT_SEATS) {
  // The bandit's exploration phase makes every policy get tried at least once, so a seat holding the gun
  // is guaranteed — but a seat that held it and never got a shot off measured nothing about whether
  // killing pays a seat that chose it. The floor is a fired shot, the same line the career seats have.
  assert(ah.seatsTried.size >= 1, 'no adaptive seat ever took up the gun — the hunter policy was never explored');
  // A shot needs a search in one round and the trigger in the next, on a seat that only holds the gun for
  // one day during exploration — a 3-day smoke can legitimately end with searches and no shot (the mark
  // died to a career hunter first, or went to ground). The floor is a claim about a MONTH, not a smoke.
  assert(ah.search >= 1, 'an adaptive seat took up the gun and never once searched — the hunter policy did not run');
  if (DAYS >= 30) assert(ah.fire >= 1, `adaptive seats held the gun ${ah.holdDays} seat-days and fired ${ah.fire} lethal shots — the adaptive-hunter loop was not exercised`);
}
console.log('✓ every strategy played, every chain ran' + (DEFENDED ? ', every defence was bought' : ''));
// MACHINE-READABLE OUTPUT. The prose report above is for a person reading one run; this is for
// `tools/arena-sweep.js`, which runs N seeds per arm and reads the DISTRIBUTION — which is the only
// instrument here that can support a claim about an arm (one run, however reproducible, is one sample).
if (process.env.ARENA_JSON) {
  const out = {
    seed: SEED, seedServer: SEED_SERVER, days: DAYS, rounds: ROUNDS, warp: WARP,
    arms: { defended: DEFENDED, huntSeats: HUNT_SEATS, preyNpcHit: PREY_NPCHIT },
    kills, shots: ev.fire, searches: ev.search, misses: ev.miss,
    absorbed: ev.absorbed, revived: ev.revived,
    huntersDied: sheets.filter((x) => x.p.strat === 'hunter').reduce((a, x) => a + x.deaths, 0),
    estateBurn, startTotal, estatePct: startTotal ? estateBurn / startTotal : null,
    gini: Number(gini(allW).toFixed(4)), top10Pct: total ? top10 / total : null, townWorth: total,
    evPerKill, strategies: rows.map((r) => ({ s: r.s, n: r.n, start: r.st, median: r.med, dead: r.dead })),
  };
  fs.writeFileSync(process.env.ARENA_JSON, JSON.stringify(out, null, 2));
  console.log(`  [json] wrote ${process.env.ARENA_JSON}`);
}
await app.close();
console.log('\n✅ arena complete.');
