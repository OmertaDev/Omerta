// Business Empire — the PREMIUM, acquired-later personal front layer. Distinct from the flat
// mid-game ASSETS/RACKETS (buy-once, drip-forever): these are level-gated, UPGRADEABLE venues
// (laundromat → casino) that farm pocket cash AND double as your PRIVATE money-laundering
// infrastructure — the endgame engine of the Risk-to-Earn loop. Per-INSTANCE state lives in the
// `businesses` table (one row per owned front). Income accrues lazily, capped at BUSINESS_CAP_MS,
// and is collected on demand → pocket cash (the territory-racket pattern). §10.4: `business:income`
// is a cash FAUCET, `business:buy`/`business:upgrade` cash SINKS — all carry the character_id, so
// the per-character cash check reconciles them automatically. Laundering rides the existing
// `swap:buy` ledger (no new reason). Step-two scrutiny/raid/extortion risk is deferred by design.
import crypto from 'node:crypto';
import { GameError, assertStreetActor, bus, ledger, skillMult, trunkCap, bumpMastery, masteryFx } from './game.js';
import { CONSTANTS, M3, DISTRICTS, districtName, BUSINESSES, SKILLS, BUSINESS_EMPIRE, RIVALS, POPULATION, CRIME_SYNERGY, hasActiveInsideTip, businessOf, businessTierOf, businessMaxTier, businessAssessedValue, launderRankOf, levelOf, weekOf, effStat, pathFx, isMade, jailed, hospitalized, safeHoused, witproActive, usd, art , coolLeft, coolWait } from './rules.js';
import { activeOrdinance } from './commission.js';
import { recordRival, revengeOwed } from './rivals.js';
import { bumpHonor } from './honor.js';
import { denAvailable, denDistribute } from './casino.js';
import { spendOmr } from './vanity.js';
import { checkpointCasinoRakeback, casinoRakebackClaim } from './casinorakeback.js';
import { activeGuardSoldier } from './soldiers.js';
import { activeDistrictRacketAura } from './territory.js';
import { activeDynastyConsigliereOf, marriedPartnerAccount } from './dynasty.js';
import { recordInfrastructureWarPoints } from './social/shared.js';
import { registerItemTransactionUndo, withItemTransaction, withItemMutation, grantStack, createItem } from './items.js';

const uid = () => crypto.randomUUID();
const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

import { setCargo } from './economy.js';

export const isTorched = (row, now = Date.now()) =>
  !!(row?.torched_until && new Date(row.torched_until).getTime() > now);

export const STOCKABLE_GOODS = Object.freeze(['gin', 'shine', 'cigars', 'bearer', 'silk', 'coffee']);
export const STOCK_LOT_UNITS = 5;
export const STOCK_DURATION_MS = 12 * 3600 * 1000;
export const STOCK_INCOME_MULT = 1.20;

export const isStocked = (row, now = Date.now()) =>
  !!(row?.launder_at && new Date(row.launder_at).getTime() > now + 1000);

export const stockedSeconds = (row, now = Date.now()) =>
  isStocked(row, now) ? Math.max(0, Math.ceil((new Date(row.launder_at).getTime() - now) / 1000)) : 0;

// accrued income for one business up to the cap, in whole dollars (exported for the heist
// INSIDE JOB, which redirects the same bounded pending-income bucket — the shakedown argument)
export function accrued(row) {
  const tier = businessTierOf(row.kind, row.tier);
  if (!tier) return 0;
  const now = Date.now();
  const elapsed = Math.min(now - new Date(row.last_collect_at).getTime(), CONSTANTS.BUSINESS_CAP_MS);
  const mult = (isTorched(row, now) ? 0.5 : 1) * (isStocked(row, now) ? STOCK_INCOME_MULT : 1);
  return Math.floor(tier.incomePerHr * mult * Math.max(0, elapsed) / 3600000);
}

async function creditFrontIncome(ch, raw, client, h) {
  const income = Math.floor(raw * pathFx(ch, 'frontIncome'));
  if (income > 0) {
    ch.cash = Number(ch.cash) + income;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: income, reason: 'business:income' });
    await client.query('UPDATE account_persistent SET tycoon_earned = tycoon_earned + $1 WHERE account_id=$2', [income, ch.account_id]);
  }
  return income;
}

// STEP TWO of THE STREET WAR (residents-as-marks): a RESIDENT runs a SLEEPY joint — its effective
// income is FRONT_INCOME_BPS of the catalog curve. Applied wherever a resident front's pending is
// REALIZED (rob/shakedown here, the heist inside job) — residents never collect, so this scale IS
// the venue's whole emission ceiling (BALANCE.md § THE STREET WAR step two; sim P9.25 measures it).
export const npcPendingScale = (isNpc, pending) =>
  (isNpc ? Math.floor(pending * POPULATION.MARKS.FRONT_INCOME_BPS / 10000) : pending);

// L1b — THE PROGRESSIVE PAD: the upkeep rate climbs with the SIZE of the empire (BUSINESS_UPKEEP_PROG_BPS
// per front beyond the first) — a 5-front stack pays 40% pad vs a 1-front's 20%, bounding the passive
// stack without touching the on-ramp. `count` is the owner's total front count (defaults to 1 = the base
// 20% rate, so any legacy call is unchanged).
export const upkeepBps = (count = 1) =>
  CONSTANTS.BUSINESS_UPKEEP_BPS + CONSTANTS.BUSINESS_UPKEEP_PROG_BPS * Math.max(0, count - 1);

export const effectivePadCount = (rows = []) =>
  Math.max(1, rows.filter((r) => (businessOf(r?.kind)?.lvl || 15) >= 15).length);

export const rowPadCount = (row, rows = []) =>
  (businessOf(row?.kind)?.lvl || 15) < 15 ? 1 : effectivePadCount(rows);

// THE PAD RATE a player is SHOWN, in whole dollars an hour. ONE implementation, because the board,
// the catalog and the upgrade reply all quote this same number and three hand-written copies of one
// expression is how the figure on a card and the figure at the till come to disagree (the class
// that put sixty-nine private copies of three gate predicates in this tree).
//
// DELIBERATELY NOT reused by `upkeepOwed` below, though the arithmetic looks shared: that one
// integrates the UNFLOORED rate over the elapsed clock and floors ONCE at the end. Routing it
// through this helper would floor twice and quietly change what a signed economy sink charges —
// on a tier whose hourly rate is not a whole number that is real money over a week-long clock.
export const upkeepPerHr = (tier, count = 1) =>
  Math.floor((tier?.incomePerHr || 0) * (upkeepBps(count) / 10000));

// RECURRING SINKS ("the pad"): upkeep owed on one front, in whole dollars — upkeepBps(count) of
// the tier's income per hour, accrued on its OWN clock (upkeep_at) up to BUSINESS_UPKEEP_CAP_MS.
// Distinct from the 24h income cap: an absent owner owes up to a week while earning at most a day.
export function upkeepOwed(row, count = 1, now = Date.now()) {
  const tier = businessTierOf(row.kind, row.tier);
  if (!tier) return 0;
  const elapsed = Math.min(now - new Date(row.upkeep_at).getTime(), CONSTANTS.BUSINESS_UPKEEP_CAP_MS);
  return Math.floor(tier.incomePerHr * (upkeepBps(count) / 10000) * Math.max(0, elapsed) / 3600000);
}
// a front whose pad has gone unpaid past the cold window produces nothing until squared
export const isCold = (row, now = Date.now()) =>
  now - new Date(row.upkeep_at).getTime() >= CONSTANTS.BUSINESS_UPKEEP_COLD_MS;
// ...and how long until it does. A player who can see "the boys walk in 14h" is making a CHOICE;
// one who only ever meets the word COLD has been ambushed by a rule nobody told them.
export const coldSeconds = (row, now = Date.now()) => Math.max(0,
  Math.ceil((new Date(row.upkeep_at).getTime() + CONSTANTS.BUSINESS_UPKEEP_COLD_MS - now) / 1000));

// The 1% street tax on the house-take feeds the 12h buyback (spec §7.12); mirrors economy.js.
async function takeHouse(client, tax) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}

// ── step two: the RISK layer — scrutiny + Bureau raids (lazy, the §7.1 kitchen-raid pattern) ──
// Scrutiny originally came only from LAUNDERING, so the v2 step-2 retirement left this whole layer
// unreachable. RESOLVED (founder option b): a front now HEATS BY EARNING — banking income adds
// scrutiny in proportion to how many operating DAYS' worth was collected (see addIncomeScrutiny),
// so the Bureau watches the size of the operation and the raid layer is live again; it still
// decays hourly, and PvP (shakedown/takeover/the Sacking) tracks wealth as before.
// FRONT SPECIALIZATION (Tier-4): THE FIXER cools scrutiny 2× as fast (decayMult) — read off the row.
const specDecayMult = (row) => (row.spec && BUSINESS_EMPIRE.SPECS[row.spec]?.decayMult) || 1;
export function decayedScrutiny(row, now = Date.now()) {
  const hrs = Math.max(0, now - new Date(row.scrutiny_at).getTime()) / 3600000;
  return Math.max(0, Number(row.scrutiny) - hrs * CONSTANTS.BUSINESS_SCRUTINY_DECAY_HR * specDecayMult(row));
}

// Resolve the elapsed window on one (locked) business row: decay scrutiny, and if the front sat
// ABOVE the raid threshold for part of that window, roll one raid over those minutes. A raid
// seizes ALL pending uncollected income (clock reset — it was never minted, so no ledger row;
// the territory-seizure precedent) and levies a fine of FINE_RATE × the current tier's cost,
// clamped to pocket cash (`business:raid`, a §10.4 cash sink), then the heat's off (scrutiny 0).
// `BUSINESS_RAID_P` env overrides the per-minute p for deterministic tests (GEAR_LOOT_CHANCE
// precedent — never set it in production). Mutates `row` in memory so callers see fresh state.
async function resolveScrutiny(ch, row, client, h) {
  const now = Date.now();
  const scr0 = Number(row.scrutiny);
  const elapsedHrs = Math.max(0, now - new Date(row.scrutiny_at).getTime()) / 3600000;
  const scr = Math.max(0, scr0 - elapsedHrs * CONSTANTS.BUSINESS_SCRUTINY_DECAY_HR * specDecayMult(row)); // THE FIXER cools 2×
  if (scr0 >= CONSTANTS.BUSINESS_RAID_THRESHOLD) {
    // roll over the minutes the front actually SAT above the threshold this window — it may have
    // cooled below since the last touch, but the hot stretch still gets its roll. The exponent is
    // the UNFLOORED minute count (capped at 24h): flooring let a 2-minute touch cadence count only
    // 1 minute per 2 elapsed, halving cumulative raid probability (audit MED-2) — with the real
    // number, N touches over T minutes total exactly 1−(1−p)^T however you pace them.
    const hrsAbove = Math.min(elapsedHrs, (scr0 - CONSTANTS.BUSINESS_RAID_THRESHOLD) / CONSTANTS.BUSINESS_SCRUTINY_DECAY_HR);
    const minAbove = Math.min(1440, hrsAbove * 60);
    const p = Number(process.env.BUSINESS_RAID_P ?? CONSTANTS.BUSINESS_RAID_P_PER_MIN);
    const pWindow = 1 - Math.pow(1 - p, minAbove);
    const roll = Math.random();
    if (roll < pWindow) {
      const seized = accrued(row);
      const tier = businessTierOf(row.kind, row.tier);
      // the fine reaches the BANK once the pocket is empty (audit F7: raids were trivially dodged
      // by banking before touching a hot front — the §10.4 character-cash check covers cash+bank,
      // so the single ledger row stays exact)
      // THE FIXER (spec) halves the raid fine (fineMult) — a defensive risk-shaper, not a faucet
      const fineMult = (row.spec && BUSINESS_EMPIRE.SPECS[row.spec]?.fineMult) || 1;
      const fine = Math.min(Math.floor(tier.cost * CONSTANTS.BUSINESS_RAID_FINE_RATE * fineMult),
        Math.max(0, Math.floor(Number(ch.cash) + Number(ch.bank))));
      const fromPocket = Math.min(fine, Math.max(0, Math.floor(Number(ch.cash))));
      ch.cash = Number(ch.cash) - fromPocket;
      ch.bank = Number(ch.bank) - (fine - fromPocket);
      row.scrutiny = 0; row.scrutiny_at = new Date(now); row.last_collect_at = new Date(now);
      await client.query('UPDATE businesses SET scrutiny=0, scrutiny_at=now(), last_collect_at=now() WHERE id=$1', [row.id]);
      if (fine > 0) await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fine, reason: 'business:raid' });
      await h.rngLog(client, ch.id, `business:raid:${row.kind}`, roll, `raided (P ${pWindow.toFixed(4)}, seized $${seized}, fined $${fine})`);
      await h.notify(client, ch.id, 'business_raid', { kind: row.kind, kindName: businessOf(row.kind)?.name || row.kind, seized, fine });
      await h.track(client, ch.account_id, 'business_raid', { kind: row.kind, tier: Number(row.tier), seized, fine });
      return { raided: true, kind: row.kind, kindName: businessOf(row.kind)?.name || row.kind, seized, fine };
    }
  }
  row.scrutiny = scr; row.scrutiny_at = new Date(now);
  await client.query('UPDATE businesses SET scrutiny=$2, scrutiny_at=now() WHERE id=$1', [row.id, scr]);
  return { raided: false };
}

// THE BUREAU RETURNS (v2 knock-on resolved, founder option b): a front HEATS BY EARNING. Banking
// income adds BUSINESS_SCRUTINY_PER_INCOME_DAY per full operating DAY's income collected —
// tier-NORMALIZED (banked / dailyIncome), so every front runs the same heat-per-day whatever its
// size, and the raid's COST scales with the operation on its own (the seized pending + a
// %-of-tier-cost fine). Collecting more often adds the SAME total heat (it normalizes on income,
// not on collect events — no cadence gaming) but keeps the seized pending small: the active-play
// out, the territory smuggling pattern. THE ACCOUNTANT (spec) halves it — the Bureau-facing spec
// is alive again. Called AFTER resolveScrutiny in the same txn (absolute write, pg-mem-safe);
// rakeback is deliberately excluded (den-sourced, not the front's own earnings).
async function addIncomeScrutiny(row, banked, client, ch = null) {
  const t = businessTierOf(row.kind, row.tier);
  if (!t || banked <= 0) return;
  const specMult = (row.spec && BUSINESS_EMPIRE.SPECS[row.spec]?.scrutinyMult) || 1;
  let favorMult = 1;
  if (ch?.id && ch?.loc) {
    const inner = (await client.query(
      `SELECT 1 FROM city_npc_favors f
         JOIN characters c ON c.id = f.npc_character_id AND c.alive AND c.is_npc AND c.generation = f.npc_generation
        WHERE f.owner_character_id=$1 AND f.owner_generation=$2 AND f.favor >= 3 AND c.loc=$3 LIMIT 1`,
      [ch.id, Math.max(1, Number(ch.generation || 1)), ch.loc],
    )).rows[0];
    if (inner) favorMult = 0.85;
    const arcDone = (await client.query(
      `SELECT 1 FROM mystery_instances
        WHERE owner_scope='character' AND owner_id=$1 AND graph_id=$2 AND status='completed' LIMIT 1`,
      [ch.id, `district-${ch.loc}-story`],
    )).rows[0];
    if (arcDone) favorMult *= 0.90;
    const homeSolved = (await client.query(
      `SELECT 1 FROM city_home_activity_members
        WHERE character_id=$1 AND generation=$2 AND status='solved'
          AND solved_at > now() - interval '4 hours' LIMIT 1`,
      [ch.id, Math.max(1, Number(ch.generation || 1))],
    )).rows[0];
    if (homeSolved) favorMult *= 0.90;
  }
  if (ch?.account_id) {
    const consigliere = await activeDynastyConsigliereOf(client, ch.account_id);
    if (consigliere) favorMult *= 0.90;
    const curWeek = weekOf();
    const policeConc = (await client.query(
      `SELECT 1 FROM municipal_concessions
        WHERE holder_account=$1 AND kind='police_patronage' AND settled_at IS NOT NULL AND (week=$2 OR week=$3)
        LIMIT 1`,
      [ch.account_id, curWeek, curWeek - 1],
    )).rows[0];
    if (policeConc) favorMult *= 0.80;
  }
  if (ch?.id && ch?.loc) {
    const gm = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [ch.id])).rows[0];
    if (gm?.gang_id) {
      const aura = await activeDistrictRacketAura(client, gm.gang_id, ch.loc);
      favorMult *= aura.scrutinyMult;
    }
  }
  const ordMult = (await activeOrdinance(client))?.scrutinyMult || 1;
  const add = CONSTANTS.BUSINESS_SCRUTINY_PER_INCOME_DAY * (banked / (t.incomePerHr * 24)) * specMult * favorMult * ordMult;
  const ns = Math.min(CONSTANTS.BUSINESS_SCRUTINY_MAX, Number(row.scrutiny) + add);
  row.scrutiny = ns;
  await client.query('UPDATE businesses SET scrutiny=$2, scrutiny_at=now() WHERE id=$1', [row.id, ns]);
  if (ch && Number(row.tier) >= 3 && banked >= 250000 && Number(ch.heat_exposure || 0) < 240) {
    ch.heat_exposure = Math.min(240, Number(ch.heat_exposure || 0) + Math.min(8, Math.floor(banked / 250000)));
  }
}

// Buy a tier-1 front (one per kind per character). Level-gated ("acquired later"). Pocket cash pays.
export async function buyBusiness(ch, kind, client, h) {
  const cat = businessOf(kind);
  if (!cat) throw new GameError('bad_business', 'No such business.');
  if (levelOf(Number(ch.respect)) < cat.lvl) throw new GameError('level', `${art(cat.name, 'The')} opens up at level ${cat.lvl}.`);
  const existing = (await client.query('SELECT id FROM businesses WHERE character_id=$1 AND kind=$2', [ch.id, kind])).rows[0];
  if (existing) throw new GameError('exists', `You already run ${art(cat.name, 'a')} — upgrade it instead.`);
  const tier = cat.tiers[0];
  if (Number(ch.cash) < tier.cost) throw new GameError('cash', `${art(cat.name, 'The')} costs ${usd(tier.cost)} to set up.`);
  ch.cash = Number(ch.cash) - tier.cost;
  const id = uid();
  // Den rakeback (casino kind): the cursor starts at TODAY's den volume — a new owner earns
  // against future action, not history. Checkpoint BEFORE the owner count changes.
  const rake = kind === 'casino' ? await checkpointCasinoRakeback(client) : null;
  await client.query('INSERT INTO businesses (id, character_id, kind, tier) VALUES ($1,$2,$3,1)', [id, ch.id, kind]);
  if (kind === 'casino') {
    await client.query('UPDATE businesses SET rake_cursor=$2, rake_index_cursor=$3 WHERE id=$1', [id, rake.volume, rake.index]);
  }
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -tier.cost, reason: 'business:buy' });
  h.owned.businesses = await businessesOf(client, ch.id); // keep the returned view fresh
  return { ok: true, id, kind, name: cat.name, tier: 1 };
}

// Collect the accrued income from EVERY front you own → pocket cash (lazy, capped, clock reset).
// Each row resolves its scrutiny window first — a raided front's pending is seized, not banked.
export async function collectBusiness(ch, client, h) {
  // BALANCE D2 — shield, not bunker: collecting the take is an EXPOSED act (you show up at your
  // own fronts). Income keeps accruing while you hide; you just can't bank it from the bunker.
  if (safeHoused(ch)) throw new GameError('safe', "Nobody hands the take to a ghost — collection waits until you surface.");
  if (witproActive(ch)) throw new GameError('witpro', "Nobody hands the take to a ghost in witness protection — surface first.");
  const rows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 FOR UPDATE', [ch.id])).rows;
  // THE MADE MAN (v3 §11.2) — the pad pays itself. A made man's fronts settle their own upkeep the
  // moment he touches them, so a stretch away no longer ends with cold venues. This is TIME, not
  // POWER: the same cash leaves the same pocket and writes the same `business:upkeep` sink row (the
  // pad is not discounted by a cent), and a made man who cannot AFFORD the pad still goes cold. What
  // the dues buy is not having to remember. Runs before the loop so the cold gate below reads the
  // squared clock.
  let padPaid = 0;
  if (isMade(h.acct) && rows.length) padPaid = (await settlePad(ch, rows, client, h)).paid;
  let total = 0, rakeback = 0; const raids = [];
  let cold = 0;
  for (const r of rows) {
    const res = await resolveScrutiny(ch, r, client, h);
    if (res.raided) { raids.push(res); continue; }
    // recurring sinks: a front whose pad went unpaid past the cold window produces nothing until
    // squared — its income clock stays put (the withheld take is lost to the 24h cap, not banked).
    if (isCold(r)) { cold++; continue; }
    const inc = accrued(r);
    if (inc > 0) {
      total += inc;
      await client.query('UPDATE businesses SET last_collect_at=now() WHERE id=$1', [r.id]);
      // the Bureau watches what a front earns — heat on the RAW per-row take (pre-pathFx: the
      // Ledger's +10% is the collector's edge, not more business on the books)
      await addIncomeScrutiny(r, inc, client, ch);
    }
    // Den rakeback follows the owner count at earning time, even when owners join or leave before
    // collection. A raided casino skips this collection, as before.
    if (r.kind === 'casino') {
      const rake = await checkpointCasinoRakeback(client);
      const { amount: share, paidCursor } = casinoRakebackClaim(r, rake);
      // econ pass (mint-on-top fix): rakeback pays only out of the den's REALIZED profit net of open
      // liabilities — all-or-nothing per collect: when the house is under water the cursor doesn't
      // advance, so the owner's claim simply waits for the book to recover (nothing is forfeited).
      if (share > 0 && (await denAvailable(client)) >= share) {
        rakeback += share;
        await denDistribute(client, share);
        await client.query('UPDATE businesses SET rake_cursor=$2, rake_index_cursor=$3 WHERE id=$1', [r.id, rake.volume, paidCursor]);
      }
    }
  }
  if (total > 0) {
    // PATHS v2 — the Ledger's "+10% front income" was ADVERTISED since M4 and never implemented
    // (the migration-sweep map finding); now real. Flagged in BALANCE.md: a ~10% widen of the
    // L1a-flattened front curve for ONE path choice that also carries the soft-hands handicap.
    // TYCOON fold-in (Tier-4): business income counts toward the account-level tycoon_earned legend
    // (the comment gap the code never closed). Direct SQL, own account, OFF persistAccount → clobber-safe;
    // this is on-demand collect income, distinct from ch._accruedIncome — no double-count.
    total = await creditFrontIncome(ch, total, client, h);
  }
  if (rakeback > 0) {
    ch.cash = Number(ch.cash) + rakeback;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: rakeback, reason: 'casino:rakeback' });
  }
  // `collect` NAMES the system, and it is not decoration: five income verbs answer with `collected`
  // and only two of them pay a POCKET, so describe()'s flat field-name chain gave the three FAMILY
  // ones (territory / frontier / vassals) this line — a boss was told he had "collected" money he
  // cannot spend a dollar of. Scoping on which fields each happens to OMIT was the shape that
  // collided in the first place, so every one of the five says which it is.
  if (total <= 0 && rakeback <= 0 && !raids.length && !cold && !padPaid) return { ok: true, collect: 'business', collected: 0 };
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, collect: 'business', collected: total, businesses: rows.length,
    ...(rakeback > 0 ? { rakeback } : {}), ...(raids.length ? { raids } : {}),
    ...(cold ? { cold } : {}), ...(padPaid > 0 ? { padPaid } : {}) };
}

export async function sweepSafeBusinesses(ch, client, h, opts) {
  const safeOnly = !opts || opts.safeOnly !== false;
  if (safeHoused(ch)) throw new GameError('safe', "Nobody hands the take to a ghost — collection waits until you surface.");
  if (witproActive(ch)) throw new GameError('witpro', "Nobody hands the take to a ghost in witness protection — surface first.");
  const rows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 FOR UPDATE', [ch.id])).rows;
  let padPaid = 0;
  if (isMade(h.acct) && rows.length) padPaid = (await settlePad(ch, rows, client, h)).paid;
  let total = 0, skippedHot = 0, cold = 0; const raids = [];
  for (const r of rows) {
    if (safeOnly && (Number(r.scrutiny) >= CONSTANTS.BUSINESS_RAID_THRESHOLD || decayedScrutiny(r) >= CONSTANTS.BUSINESS_RAID_THRESHOLD)) {
      skippedHot++;
      continue;
    }
    const res = await resolveScrutiny(ch, r, client, h);
    if (res.raided) { raids.push(res); continue; }
    if (isCold(r)) { cold++; continue; }
    const inc = accrued(r);
    if (inc > 0) {
      total += inc;
      await client.query('UPDATE businesses SET last_collect_at=now() WHERE id=$1', [r.id]);
      await addIncomeScrutiny(r, inc, client, ch);
    }
  }
  if (total > 0) total = await creditFrontIncome(ch, total, client, h);
  h.owned.businesses = await businessesOf(client, ch.id);
  return { collected: total, skippedHot, cold, padPaid, raids };
}

// PAY THE PAD (recurring sinks) — settle the upkeep owed on every front you can afford (greedy,
// so a cash-strapped owner can reactivate what matters most first). A §10.4 cash sink
// `business:upkeep` per front (rides the `business:` vocabulary — no invariant change);
// paying resets that front's upkeep clock and thaws a cold one. Blocked from a safehouse only
// insofar as it's just spending — no gate needed (paying protection isn't extraction or offense).
// The one settle implementation, shared by the on-demand route and THE MADE MAN's auto-pay. Two
// copies of this loop is exactly the drift that produced the sackEmpire rake-cursor bug, so there is
// one. Caller must already hold the rows FOR UPDATE. Mutates `r.upkeep_at` in memory as well as in
// the row, so a caller that reads isCold(r) immediately afterwards sees the squared clock.
async function padUpkeepDiscountMult(client, ch, h) {
  let mult = 1;
  if (ch?.account_id) {
    const curWeek = weekOf();
    const wardConc = (await client.query(
      `SELECT 1 FROM municipal_concessions
        WHERE holder_account=$1 AND kind='ward_boss' AND settled_at IS NOT NULL AND (week=$2 OR week=$3)
        LIMIT 1`,
      [ch.account_id, curWeek, curWeek - 1],
    )).rows[0];
    if (wardConc) mult *= 0.85;
    if (ch.loc) {
      const ks = (await client.query(
        `SELECT 1 FROM item_instances
          WHERE state='active' AND definition_hash IS NULL AND template_id=$3
            AND ((owner_scope='account' AND owner_id=$1) OR (owner_scope='character' AND owner_id=$2))
          LIMIT 1`,
        [ch.account_id, ch.id, `item:district_${ch.loc}_keepsake`],
      )).rows[0];
      if (ks) mult *= 0.90;
    }
  }
  const gangId = h?.owned?.gangId;
  if (gangId && ch?.loc) {
    const aura = await activeDistrictRacketAura(client, gangId, ch.loc);
    mult *= aura.upkeepMult;
  }
  return mult;
}

async function frontDefenseDelta(client, ownerCh, ownerGangId) {
  let delta = 0;
  if (!ownerCh?.id) return 0;
  const guard = await activeGuardSoldier(client, ownerCh.id);
  if (guard) delta += 12 + Math.floor(Number(guard.quality || 0) / 5);
  const tact = (await client.query('SELECT rattled_until FROM character_tactical_state WHERE actor_id=$1', [String(ownerCh.id)])).rows[0];
  if (tact?.rattled_until && new Date(tact.rattled_until).getTime() > Date.now()) delta -= 15;
  if (ownerCh.account_id) {
    const curWeek = weekOf();
    const wardConc = (await client.query(
      `SELECT 1 FROM municipal_concessions
        WHERE holder_account=$1 AND kind='ward_boss' AND settled_at IS NOT NULL AND (week=$2 OR week=$3)
        LIMIT 1`,
      [ownerCh.account_id, curWeek, curWeek - 1],
    )).rows[0];
    if (wardConc) delta += 15;
  }
  if (ownerGangId && ownerCh.loc) {
    const aura = await activeDistrictRacketAura(client, ownerGangId, ownerCh.loc);
    delta += aura.frontDefBonus;
  }
  return delta;
}

async function settlePad(ch, rows, client, h, limits = null) {
  let paid = 0; const settled = []; let stillOwed = 0;
  const now = Date.now();
  const discountMult = await padUpkeepDiscountMult(client, ch, h);
  for (const r of rows) {
    const rawOwed = upkeepOwed(r, rowPadCount(r, rows), now); // starter fronts (< L15) never inflate premier empire pad
    if (rawOwed <= 0) continue;
    const owed = discountMult !== 1 ? Math.max(1, Math.floor(rawOwed * discountMult)) : rawOwed;
    if (Number(ch.cash) >= owed) {
      if (limits && (paid + owed > limits.maxCash || Number(ch.cash) - owed < limits.minimumReserve))
        throw new GameError('business_budget', 'Refresh the business upkeep quote before spending beyond its bound.');
      ch.cash = Number(ch.cash) - owed;
      paid += owed;
      const elapsed = Math.min(Math.max(0, now - new Date(r.upkeep_at).getTime()), CONSTANTS.BUSINESS_UPKEEP_CAP_MS);
      const rate = businessTierOf(r.kind, r.tier).incomePerHr * upkeepBps(rowPadCount(r, rows)) / 10000;
      const paidThrough = discountMult !== 1
        ? new Date(now)
        : new Date(Math.min(now, now - elapsed + Math.floor(owed * 3600000 / rate)));
      await client.query('UPDATE businesses SET upkeep_at=$2 WHERE id=$1', [r.id, paidThrough]);
      r.upkeep_at = paidThrough;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -owed, reason: 'business:upkeep' });
      settled.push({ kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, paid: owed });
    } else stillOwed += owed; // couldn't cover this one — it stays owed (and cold if past the window)
  }
  return { paid, settled, stillOwed };
}

export async function payBusinessUpkeep(ch, client, h, limits = null) {
  if (limits && (!Number.isSafeInteger(limits.maxCash) || limits.maxCash < 0
      || !Number.isSafeInteger(limits.minimumReserve) || limits.minimumReserve < 0))
    throw new GameError('business_budget', 'Use bounded upkeep spending limits.');
  const rows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 FOR UPDATE', [ch.id])).rows;
  if (!rows.length) throw new GameError('none', 'You run no fronts — no pad to pay.');
  const { paid, settled, stillOwed } = await settlePad(ch, rows, client, h, limits);
  // `upkeep` names the system — the family's TERRITORY pad is a byte-shape twin of this reply
  // (`{paid, fronts, stillOwed}`), so both sides carry a marker rather than one of them relying on
  // the other's absence, which holds only until a sibling adds the field. See territory.js.
  if (paid <= 0 && stillOwed <= 0) return { ok: true, upkeep: 'business', paid: 0, message: 'The pad is square.' };
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, upkeep: 'business', paid, fronts: settled, ...(stillOwed > 0 ? { stillOwed } : {}) };
}

// WALK AWAY — hand the keys back and close the place up.
//
// THE DEFECT THIS CLOSES. `businesses` is UNIQUE(character_id, kind), so a cold front was not merely
// idle: it held the slot. A player whose pad had outrun the till could neither revive that front nor
// ever own that KIND of front again — a permanent block, on the entry-tier asset, arrived at by
// doing the most ordinary thing a player does, which is take a week off. The bleed is the design;
// the dead end was not.
//
// §10.4: at BUSINESS_SHUTTER_BPS 0 this moves NO value — it is a pure ownership deletion, like
// scrapping a car, and writes no ledger row. Raise the lever and it pays out `business:shutter`,
// which rides the existing `business:` cash vocabulary (no invariant change either way).
//
// The pad DIES WITH THE BUSINESS, and that is not a loophole: upkeepOwed is COMPUTED from
// upkeep_at, never stored as a debt, so there is nothing owed to forgive — walking away simply
// stops the clock that was generating the number. You lose the front and everything you sank into
// it, which is a real price for a real mistake.
export async function shutterBusiness(ch, businessId, client, h) {
  if (jailed(ch)) throw new GameError('jailed', "You can't close up from a cell.");
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  if (r.kind === 'casino') await checkpointCasinoRakeback(client);
  const back = Math.floor(businessAssessedValue(r.kind, r.tier) * (CONSTANTS.BUSINESS_SHUTTER_BPS / 10000));
  if (back > 0) {
    ch.cash = Number(ch.cash) + back;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: back, reason: 'business:shutter' });
  }
  await client.query('DELETE FROM businesses WHERE id=$1', [r.id]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, shuttered: businessOf(r.kind)?.name || r.kind, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, back };
}

// Upgrade a front to the next tier — collects the pending income at the OLD rate first (so an
// upgrade never wipes uncollected earnings), then pays the next tier's cost and resets the clock.
export async function upgradeBusiness(ch, businessId, client, h) {
  if (jailed(ch)) throw new GameError('jailed', "You can't run the books from a cell.");
  // (red-team R3, D2 parity) upgrading BANKS the pending income at line ~217 — the same income-realizing
  // act collectBusiness gates. A safehoused (untargetable) player must not run their economy from the bunker.
  if (safeHoused(ch)) throw new GameError('safe', "Nobody hands the take to a ghost — the books wait until you surface.");
  if (witproActive(ch)) throw new GameError('witpro', "Nobody hands the take to a ghost in witness protection.");
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  const cat = businessOf(r.kind);
  const next = businessTierOf(r.kind, Number(r.tier) + 1);
  if (!next) throw new GameError('maxed', `Your ${cat.name} already runs at full strength.`);
  if (isCold(r)) throw new GameError('cold', `${art(cat.name, 'The')} is dark — pay the pad before you pour money into it.`);
  const raid = await resolveScrutiny(ch, r, client, h); // a raid seizes the pending before it banks
  const rawPending = raid.raided ? 0 : accrued(r);
  const pending = Math.floor(rawPending * pathFx(ch, 'frontIncome'));
  if (Number(ch.cash) + pending < next.cost) throw new GameError('cash', `Upgrading ${art(cat.name)} costs ${usd(next.cost)}.`);
  // bank the pending at the old rate, then debit the upgrade — net in one cash figure. The upgrade
  // also squares the pad (upkeep_at=now): a fresh clock at the new rate, no retroactive rate bump.
  await creditFrontIncome(ch, rawPending, client, h);
  ch.cash = Number(ch.cash) - next.cost;
  // the banked pending draws the same income heat a collect does (r still carries the OLD tier in
  // memory, which is the rate the pending accrued at — the right normalization)
  if (rawPending > 0) await addIncomeScrutiny(r, rawPending, client, ch);
  await client.query('UPDATE businesses SET tier=$2, last_collect_at=now(), upkeep_at=now() WHERE id=$1', [businessId, next.tier]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -next.cost, reason: 'business:upgrade' });
  h.owned.businesses = await businessesOf(client, ch.id);
  // FOUND BY PLAYING: this reply carried neither the price nor the consequence, so a $600,000
  // upgrade read "the Laundromat moves up to tier 2" — the purchase named and the bill left off,
  // and the bill is the sharp half: the pad is a PERCENTAGE of income, so climbing a tier RAISES
  // the recurring obligation for good. That is the exact thing a tester asked about ("how can I owe
  // more in wages than my laundromat brings in?"), and its own sibling three functions up — the BUY
  // line — already says "mind the pad". `collected` was already here: an upgrade banks the pending
  // take at the OLD rate first, which is a term too.
  return { ok: true, id: businessId, kind: r.kind, name: cat.name, tier: next.tier, collected: pending,
    cost: next.cost, incomePerHr: next.incomePerHr,
    upkeepPerHr: upkeepPerHr(next, rowPadCount(r, h.owned.businesses)),
    ...(raid.raided ? { raid } : {}) };
}

// PRIVATE laundering — RETIRED (tokenomics v2 step 2). Cash no longer converts to $OMR by any
// route, so there is nothing left to wash into. This was the Business Empire's SECOND value
// proposition (fronts farmed cash AND were private laundering infrastructure at a lower heat than
// the street); losing it is real content coming out, and the design accepts that deliberately
// rather than pretending the change is free.
//
// KNOCK-ON, RESOLVED (founder-directed option b, 2026-07-30): front SCRUTINY came only from
// laundering, so retiring the wash left the Bureau-raid layer wired up but unreachable — personal
// fronts briefly carried NO PvE risk at all. Scrutiny is now fed by INCOME (`addIncomeScrutiny`
// above — a front heats by earning), so the raid layer fires again and the Bureau-facing specs
// (accountant/fixer) are back on the shelf. The laundering RAIL itself stays retired below.
//
// The route stays mounted and answers with this rather than 404ing (the retired-swap precedent),
// and `launder_used`/`launder_at` stay on the row: they are harmless, and dropping columns from a
// live table is a migration this change does not need to take on.
export async function launderAtBusiness() {
  throw new GameError('retired',
    'There is nothing to wash — cash and $OMR do not trade. Your fronts still earn; $OMR is redeemed for cash at the Exchange window.');
}

// ── step two: SHAKEDOWN — the PvP risk on passive income (runs under withTwoCharacters) ──
// A rival extorts a front for SHAKEDOWN_RATE of its PENDING income in a muscle/cunning contest.
// The cut is the same bounded income faucet as a collect (`business:shakedown`, character_id =
// the attacker), just redirected — total income per front stays bounded by incomePerHr either
// way; the owner keeps the rest pending (the clock advances by only the stolen share). Per-venue
// cooldown protects the front from spam; heat lands on the attacker win or lose (extortion is
// exposure); family is off-limits; a safehouse blocks offense (P1.3), never defense here — the
// venue is a street address, not the man.
// ONE core for the two extortion verbs (the resetFrontToNewOwner lesson — a copied block here is
// how the sackEmpire rake-cursor drifted). SHAKEDOWN is the signed MUSCLE play (30% cut, security
// beats a failed attempt bloody); ROB — "hit the register" (omerta-street-rivals-design.md §1) —
// is the STEALTH play (15%, cunning+speed both sides, and a failed attempt is JAIL: it's a crime,
// you get pinched). Both stamp and respect the SAME per-venue window (shakedown_at), so total
// per-venue PvP extraction stays bounded at max(SHAKEDOWN_RATE) per SHAKEDOWN_CD_MS exactly as
// the signed shakedown audit assumed — the rob verb adds reach, never a wider bound. Both are
// RIVALS-ledger feeds (the victim's notify names the aggressor either way).
async function extortFront(ch, victim, businessId, client, h, verb) {
  const rob = verb === 'rob';
  const energy = rob ? RIVALS.ROB_ENERGY : CONSTANTS.SHAKEDOWN_ENERGY;
  const heat = rob ? RIVALS.ROB_HEAT : CONSTANTS.SHAKEDOWN_HEAT;
  const rate = rob ? RIVALS.ROB_RATE_BPS / 10000 : CONSTANTS.SHAKEDOWN_RATE;
  assertStreetActor(ch, { msgs: {
    safe: "Can't run extortion while you're to ground — a safehouse is a shield, not a bunker.",
    hosp: 'No leaning on anyone from a hospital bed.' } });
  if (Number(ch.health) < M3.JUMP_MIN_HEALTH) throw new GameError('health', "You're in no shape to lean on anyone.");
  if (Number(ch.energy) < energy) throw new GameError('energy', `Need ${energy} energy for that.`);
  if (hospitalized(victim)) throw new GameError('hosp', "They're under the Doc's care. Even we have rules.");
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  // rookie protection on the NEW verb only — the signed shakedown keeps its signed gate set
  if (rob && levelOf(Number(victim.respect)) < RIVALS.VICTIM_MIN_LVL)
    throw new GameError('rookie', 'Nothing worth taking off a corner kid — pick a made mark.');
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [businessId])).rows[0];
  if (!r || r.character_id !== victim.id) throw new GameError('bad_business', 'No such front on them.');
  const visitCool = coolLeft(new Date(r.shakedown_at).getTime() + CONSTANTS.SHAKEDOWN_CD_MS);
  if (visitCool)
    throw new GameError('cooldown', `That front just had a visit — let the dust settle for ${coolWait(visitCool)}.`, { cooldownSeconds: visitCool });
  const kindName = businessOf(r.kind)?.name || r.kind;
  ch.energy = Number(ch.energy) - energy;
  ch.heat = Math.min(100, Number(ch.heat || 0) + heat); // exposure win or lose (clamp 100, audit LOW-2)
  await client.query('UPDATE businesses SET shakedown_at=now() WHERE id=$1', [businessId]);
  // WAVE 80: the three charges land win OR lose and the reply named none of them. The per-venue
  // window is the load-bearing one — it is SHARED with rob, so a flopped shakedown closes the
  // door on a robbery too, which a player has no way to learn but by being refused. Built once
  // and spread on every branch, so the two outcomes can never disagree about what a visit cost.
  const terms = { heat, energy, cooldownSeconds: Math.round(CONSTANTS.SHAKEDOWN_CD_MS / 1000) };

  // REVENGE, WITH TEETH (step three) — judged BEFORE the roll (so it can carry the striker's hand)
  // and before the strike is RECORDED below (else this strike would count against the debt it is
  // settling). Boosts the ATTACK only, never the owner's defence.
  const revenge = await revengeOwed(client, ch.account_id, victim.account_id);
  const revM = revenge ? RIVALS.REVENGE_ATK_MULT : 1;
  const usedTip = hasActiveInsideTip(ch, victim.loc);
  if (usedTip) {
    await client.query('UPDATE characters SET inside_tip_district=NULL, inside_tip_until=NULL WHERE id=$1', [ch.id]);
    ch.inside_tip_district = null;
    ch.inside_tip_until = null;
  }
  const tipM = usedTip ? CRIME_SYNERGY.INSIDE_TIP_EXTORT_ATK_MULT : 1;
  const eff = (s) => effStat(ch[s], s, h.owned.assets, h.owned.gear);
  const vEff = (s) => effStat(victim[s], s, h.victimOwned.assets, h.victimOwned.gear);
  // shakedown: the enforcer's contest (BRUISER/MADE MAN/muscle-mastery stack — signed levers).
  // rob: the sneak-thief's — cunning + speed both sides (a different build wins), deliberately
  // NO skill/mastery stack in step one (new XP/perk surface is its own review — design roadmap).
  const atk = (rob
    ? eff('cunning') + eff('speed') * 0.5 + Math.random() * 25
    : (eff('muscle') + eff('cunning') * 0.5) * skillMult(h, 'bruiser', SKILLS.FX.BRUISER_MULT) * skillMult(h, 'made_man', SKILLS.FX.MADE_MAN_MULT)
      * masteryFx(h, 'muscle') + Math.random() * 25) * revM * tipM; // TRADES perk (the shakedown half of the muscle axis)
  const vDefDelta = await frontDefenseDelta(client, victim, h.victimOwned?.gangId);
  const def = (rob
    ? vEff('cunning') + vEff('speed') * 0.5 + Math.random() * 25
    : vEff('muscle') + vEff('cunning') * 0.5 + Math.random() * 25) + vDefDelta;
  await h.rngLog(client, ch.id, `${verb}:${victim.id}`, Math.round(atk * 100) / 100, atk > def ? 'win' : 'loss');

  if (atk > def) {
    // A revenge ROBBERY takes a bigger bite: 15% → 22.5%, still under the SHAKEDOWN's signed 30%
    // on the SAME shared per-venue window, so the signed per-venue extraction bound is untouched.
    // Deliberately rob-only — boosting a shakedown would push past that signed 30% ceiling.
    const effRate = rob && revenge ? rate * RIVALS.REVENGE_CUT_MULT : rate;
    const pending = npcPendingScale(victim.is_npc, accrued(r));
    const cut = Math.floor(pending * effRate);
    // advance the clock by only the STOLEN share — the owner keeps the rest pending. It MUST use
    // the same effRate the cut used, or the redirect stops being emission-neutral (a bigger bite
    // with an unchanged clock would hand the owner back income that was already taken).
    const elapsed = Math.min(Date.now() - new Date(r.last_collect_at).getTime(), CONSTANTS.BUSINESS_CAP_MS);
    await client.query('UPDATE businesses SET last_collect_at=$2 WHERE id=$1',
      [businessId, new Date(Date.now() - Math.floor(Math.max(0, elapsed) * (1 - effRate)))]);
    if (cut > 0) {
      ch.cash = Number(ch.cash) + cut;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cut, reason: rob ? 'business:rob' : 'business:shakedown', counterparty: victim.id });
    }
    await h.notify(client, victim.id, rob ? 'robbed' : 'shakedown', { from: ch.name, kind: r.kind, kindName, cut });
    await recordRival(client, victim.account_id, ch, verb, { kind: r.kind, cut });
    if (revenge) await bumpHonor(client, ch, RIVALS.REVENGE_HONOR); // the code respects settled scores
    if (!rob) await bumpMastery(client, h, ch, 'muscle', 'shakedown'); // THE TRADES — extortion is the protection craft
    bus.emit('streets', { type: verb, by: ch.name, on: victim.name, kind: r.kind });
    // BOTH keys on EVERY branch, deliberately. rob and shakedown are the same core and disagreed
    // about which one carries the display name — the rob branches sent `name`, the shakedown loss
    // `kindName`, and the client (which has no business catalog and so can render nothing but what
    // it is sent) read only `kindName`: so both rob lines printed the raw catalog KEY. It reads as
    // capitalisation today only because every BUSINESSES id happens to be its own lowercased name.
    return { ok: true, win: true, kind: r.kind, name: kindName, kindName, cut, revenge, ...terms, ...(rob ? { robbed: true } : {}) };
  }
  if (rob) {
    // pinched at the register — a failed robbery is a CRIME caught in the act
    ch.jail_until = new Date(Date.now() + RIVALS.ROB_JAIL_S * 1000);
    await h.notify(client, victim.id, 'rob_failed', { from: ch.name, kind: r.kind, kindName });
    await recordRival(client, victim.account_id, ch, verb, { kind: r.kind, failed: true });
    return { ok: true, win: false, kind: r.kind, name: kindName, kindName, cut: 0, robbed: true, jailedS: RIVALS.ROB_JAIL_S, ...terms };
  }
  // the front's security saw you off — and the BEATING is a term, not flavour: the line read
  // "nothing to show for it" about an action that costs health. It is a roll, so the client cannot
  // compute it; the figure is taken once here and reported, never re-rolled.
  const dmg = Math.min(Number(ch.health) - 1, rand(10, 25));
  ch.health = Math.max(1, Number(ch.health) - dmg);
  await h.notify(client, victim.id, 'shakedown_failed', { from: ch.name, kind: r.kind, kindName });
  await recordRival(client, victim.account_id, ch, verb, { kind: r.kind, failed: true });
  return { ok: true, win: false, kind: r.kind, name: kindName, kindName, cut: 0, dmg, ...terms };
}
export async function shakedownBusiness(ch, victim, businessId, client, h) {
  return extortFront(ch, victim, businessId, client, h, 'shakedown');
}
export async function robBusiness(ch, victim, businessId, client, h) {
  return extortFront(ch, victim, businessId, client, h, 'rob');
}

export async function torchBusiness(ch, victim, businessId, client, h) {
  const TORCH_ENERGY = 18, TORCH_NERVE = 10, TORCH_AMMO = 120, TORCH_CASH = 15000, TORCH_HEAT = 12;
  const TORCH_MS = 8 * 3600 * 1000, TORCH_SHIELD_MS = 12 * 3600 * 1000;
  assertStreetActor(ch, { energy: TORCH_ENERGY, msgs: {
    safe: "Can't run arson while you're to ground — a safehouse is a shield, not a bunker.",
    hosp: 'No lighting matches from a hospital bed.',
  } });
  if (Number(ch.nerve) < TORCH_NERVE) throw new GameError('nerve', `Arson takes ${TORCH_NERVE} nerve.`);
  if (Number(ch.ammo || 0) < TORCH_AMMO) throw new GameError('ammo', `Need ${TORCH_AMMO} rounds to hold off the night watch.`);
  if (Number(ch.cash) < TORCH_CASH) throw new GameError('cash', `Firebombs and a wheelman cost ${usd(TORCH_CASH)}.`);
  if (hospitalized(victim)) throw new GameError('hosp', "They're under the Doc's care.");
  if (safeHoused(victim)) throw new GameError('safe_target', "They've gone to ground and shuttered the street.");
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  if (victim.loc !== ch.loc) throw new GameError('district', 'Be in their district to torch a front.', { district: victim.loc });
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [businessId])).rows[0];
  if (!r || r.character_id !== victim.id) throw new GameError('bad_business', 'No such front on them.');
  const shieldCool = coolLeft(r.torch_shield_until);
  if (shieldCool) {
    throw new GameError('cooldown', `That front still has fire guards posted for ${coolWait(shieldCool)}.`, { cooldownSeconds: shieldCool });
  }
  const kindName = businessOf(r.kind)?.name || r.kind;
  ch.energy = Number(ch.energy) - TORCH_ENERGY;
  ch.nerve = Number(ch.nerve) - TORCH_NERVE;
  ch.ammo = Number(ch.ammo) - TORCH_AMMO;
  ch.cash = Number(ch.cash) - TORCH_CASH;
  ch.heat = Math.min(100, Number(ch.heat || 0) + TORCH_HEAT);
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: -TORCH_AMMO, reason: 'business:torch' });
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -TORCH_CASH, reason: 'business:torch' });
  const eff = (s) => effStat(ch[s], s, h.owned.assets, h.owned.gear);
  const vEff = (s) => effStat(victim[s], s, h.victimOwned.assets, h.victimOwned.gear);
  const vDefDelta = await frontDefenseDelta(client, victim, h.victimOwned?.gangId);
  const atk = eff('cunning') * 0.8 + eff('muscle') * 0.6 + Math.random() * 25;
  const def = vEff('muscle') * 0.7 + vEff('cunning') * 0.6 + Math.random() * 25 + vDefDelta;
  const shieldUntil = new Date(Date.now() + TORCH_SHIELD_MS);
  if (atk >= def) {
    const torchedUntil = new Date(Date.now() + TORCH_MS);
    await client.query('UPDATE businesses SET torched_until=$2, torch_shield_until=$3 WHERE id=$1', [businessId, torchedUntil, shieldUntil]);
    await takeHouse(client, TORCH_CASH);
    if (h.owned.gangId && h.victimOwned.gangId) {
      await recordInfrastructureWarPoints(client, h.owned.gangId, h.victimOwned.gangId, 2);
    }
    await h.rngLog(client, ch.id, `torch:${victim.id}`, Math.round(atk * 100) / 100, 'win');
    await h.notify(client, victim.id, 'business_torched', { from: ch.name, kind: r.kind, kindName });
    await recordRival(client, victim.account_id, ch, 'torch', { kind: r.kind });
    bus.emit('streets', { type: 'business_torched', by: ch.name, on: victim.name, kind: r.kind, kindName });
    return {
      ok: true, win: true, kind: r.kind, name: kindName, kindName,
      torchedHours: 8, cost: TORCH_CASH, ammoSpent: TORCH_AMMO,
    };
  }
  await client.query('UPDATE businesses SET torch_shield_until=$2 WHERE id=$1', [businessId, shieldUntil]);
  await takeHouse(client, TORCH_CASH);
  const dmg = Math.min(Math.max(0, Number(ch.health) - 1), rand(10, 22));
  ch.health = Math.max(1, Number(ch.health) - dmg);
  await h.rngLog(client, ch.id, `torch:${victim.id}`, Math.round(atk * 100) / 100, 'loss');
  await h.notify(client, victim.id, 'torch_failed', { from: ch.name, kind: r.kind, kindName });
  await recordRival(client, victim.account_id, ch, 'torch', { kind: r.kind, failed: true });
  return {
    ok: true, win: false, kind: r.kind, name: kindName, kindName,
    dmg, cost: TORCH_CASH, ammoSpent: TORCH_AMMO,
  };
}

export async function repairTorchedBusiness(ch, businessId, client, h) {
  if (jailed(ch)) throw new GameError('jailed', "You can't hire contractors from lockup.");
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  const cat = businessOf(r.kind), tier = businessTierOf(r.kind, r.tier);
  if (!isTorched(r)) throw new GameError('clean', `${art(cat?.name || r.kind, 'The')} isn't scorched.`);
  const cost = Math.max(5000, Math.floor((tier?.cost || 50000) * 0.10));
  if (Number(ch.cash) < cost) throw new GameError('cash', `Repairing ${art(cat?.name || r.kind)} costs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  await client.query('UPDATE businesses SET torched_until=NULL WHERE id=$1', [businessId]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'business:repair' });
  await takeHouse(client, cost);
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, repaired: true, id: businessId, kind: r.kind, name: cat?.name || r.kind, kindName: cat?.name || r.kind, cost };
}

// ── Tier-4: FRONT SPECIALIZATION — a MAX-TIER front can be given ONE build-identity spec for a $OMR
// burn (deflationary sink). Three defensive/risk-shaping branches (NOT a faucet — income + launder
// throughput untouched). Re-specializing overwrites (a fresh $OMR burn). §10.4: `business:spec` omr burn. ──
export async function specializeBusiness(ch, businessId, spec, client, h) {
  // `Object.hasOwn`, not truthiness (a prototype key indexes truthy — red team #8)
  // built from the LIVE catalog, never a hand-written list: this named only THE FORTRESS while the
  // Accountant and the Fixer were retired, and stayed that way when both came back on the shelf
  // (see the note below) — a refusal that is factually false about the game's own catalog. Derived,
  // a spec added or retired can never leave the message behind.
  if (!Object.hasOwn(BUSINESS_EMPIRE.SPECS, spec))
    throw new GameError('bad_spec', `Pick one — ${Object.values(BUSINESS_EMPIRE.SPECS).map((s) => s.name).join(', ')}.`);
  // (v2 knock-on RESOLVED) THE ACCOUNTANT (income scrutiny ×0.5) and THE FIXER (raid fine ×0.5,
  // scrutiny decay ×2) were REFUSED while the Bureau layer had no feed (v2 step 2 retired
  // laundering, its only source) — selling a dead effect for real $OMR would have been worse than
  // dormancy. Scrutiny is income-sourced now, so both buy a real effect again and are back on the
  // shelf alongside THE FORTRESS.
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  if (Number(r.tier) < businessMaxTier(r.kind)) throw new GameError('not_maxed', 'Only a fully-built front can specialize — max the tier first.');
  await spendOmr(client, h, BUSINESS_EMPIRE.SPEC_OMR, 'business:spec'); // throws 'omr' if short
  await client.query('UPDATE businesses SET spec=$2, spec_at=now() WHERE id=$1', [businessId, spec]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, spec, name: BUSINESS_EMPIRE.SPECS[spec].name, spent: BUSINESS_EMPIRE.SPEC_OMR };
}

// Stock a front with 5 units of hospitality trade goods (gin, shine, cigars, furs, silk, coffee)
// or Kitchen stash for 12 hours of +20% stocked-venue yield. Banks any accrued pending at the
// current rate first so stocking never applies retroactively to prior unstocked hours.
export async function stockBusiness(ch, businessId, body, client, h) {
  if (jailed(ch)) throw new GameError('jailed', "You can't stock a venue from lockup.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before running supplies.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before running supplies.');
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  if (isCold(r)) throw new GameError('cold', 'Pay the pad before stocking a cold front.');
  let goodUsed = null;
  const requested = body?.goodId ? String(body.goodId) : null;
  const candidates = requested ? [requested] : STOCKABLE_GOODS;
  for (const gid of candidates) {
    if (!STOCKABLE_GOODS.includes(gid)) continue;
    if ((h.owned.cargo?.[gid] || 0) >= STOCK_LOT_UNITS) {
      goodUsed = gid;
      break;
    }
  }
  let drugEntry = null;
  if (!goodUsed && !requested && Array.isArray(h.owned.stash)) {
    drugEntry = h.owned.stash.find((s) => Number(s.qty) >= STOCK_LOT_UNITS) || null;
  }
  const CONTRABAND_STOCK_BOOK = 2500;
  let usedContraband = false;
  if (!goodUsed && !drugEntry && !requested && Number(ch.contraband || 0) >= CONTRABAND_STOCK_BOOK) {
    usedContraband = true;
  }
  if (!goodUsed && !drugEntry && !usedContraband) {
    throw new GameError('no_stock', `Stocking a venue requires ${STOCK_LOT_UNITS} units of gin, shine, cigars, bearer, silk, coffee, cooked stash, or ${usd(CONTRABAND_STOCK_BOOK)} warehoused contraband.`);
  }
  const raid = await resolveScrutiny(ch, r, client, h);
  const rawPending = raid.raided ? 0 : accrued(r);
  const banked = rawPending > 0 ? await creditFrontIncome(ch, rawPending, client, h) : 0;
  if (rawPending > 0) await addIncomeScrutiny(r, rawPending, client, ch);
  if (goodUsed) {
    const left = (h.owned.cargo[goodUsed] || 0) - STOCK_LOT_UNITS;
    h.owned.cargo[goodUsed] = left;
    await setCargo(client, ch.id, goodUsed, left);
  } else if (drugEntry) {
    drugEntry.qty = Math.max(0, Number(drugEntry.qty) - STOCK_LOT_UNITS);
  } else if (usedContraband) {
    ch.contraband = Math.max(0, Number(ch.contraband || 0) - CONTRABAND_STOCK_BOOK);
    await client.query('UPDATE characters SET contraband=$2 WHERE id=$1', [ch.id, ch.contraband]);
  }
  const chefBonus = Boolean(drugEntry && ch.path === 'kitchen' && levelOf(Number(ch.respect)) >= 25);
  const stockDurationMs = chefBonus ? 18 * 3600 * 1000 : STOCK_DURATION_MS;
  const stockedUntil = new Date(Date.now() + stockDurationMs);
  await client.query('UPDATE businesses SET last_collect_at=now(), launder_at=$2 WHERE id=$1', [businessId, stockedUntil]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return {
    ok: true,
    op: 'business_stock',
    id: businessId,
    kind: r.kind,
    kindName: businessOf(r.kind)?.name || r.kind,
    supplied: goodUsed || drugEntry?.drug_id || 'contraband',
    qty: usedContraband ? CONTRABAND_STOCK_BOOK : STOCK_LOT_UNITS,
    collected: banked,
    stockedHours: Math.round(stockDurationMs / 3600000),
    incomeMult: STOCK_INCOME_MULT,
    ...(chefBonus ? { kitchenSignature: true } : {}),
  };
}

// Wave 7 — Allied Front Stocking (Marriage Spouses, Family Members, and Kitchen L25+ 18h Chef Signature).
export async function stockAlliedBusiness(ch, ally, businessId, body, client, h) {
  if (jailed(ch)) throw new GameError('jailed', "You can't stock an ally's venue from lockup.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before running supplies.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before running supplies.');
  if (ch.id === ally.id) return stockBusiness(ch, businessId, body, client, h);
  const sameFamily = Boolean(h.owned?.gangId && h.owned.gangId === h.victimOwned?.gangId);
  const spouseAcct = await marriedPartnerAccount(client, ch.account_id);
  const isSpouse = Boolean(spouseAcct && spouseAcct === ally.account_id);
  if (!sameFamily && !isSpouse) {
    throw new GameError('not_allied', 'You can only stock fronts belonging to a sworn family member or dynastic spouse.');
  }
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ally.id])).rows[0];
  if (!r) throw new GameError('bad_business', 'No such front on your ally.');
  if (isCold(r)) throw new GameError('cold', "That front's pad is cold — its owner must square upkeep first.");
  let goodUsed = null;
  const requested = body?.goodId ? String(body.goodId) : null;
  const candidates = requested ? [requested] : STOCKABLE_GOODS;
  for (const gid of candidates) {
    if (!STOCKABLE_GOODS.includes(gid)) continue;
    if ((h.owned.cargo?.[gid] || 0) >= STOCK_LOT_UNITS) {
      goodUsed = gid;
      break;
    }
  }
  let drugEntry = null;
  if (!goodUsed && !requested && Array.isArray(h.owned.stash)) {
    drugEntry = h.owned.stash.find((s) => Number(s.qty) >= STOCK_LOT_UNITS) || null;
  }
  if (!goodUsed && !drugEntry) {
    throw new GameError('no_stock', `Stocking an allied venue requires ${STOCK_LOT_UNITS} units of hospitality cargo or cooked stash.`);
  }
  if (goodUsed) {
    const left = (h.owned.cargo[goodUsed] || 0) - STOCK_LOT_UNITS;
    h.owned.cargo[goodUsed] = left;
    await setCargo(client, ch.id, goodUsed, left);
  } else if (drugEntry) {
    drugEntry.qty = Math.max(0, Number(drugEntry.qty) - STOCK_LOT_UNITS);
  }
  const chefSignature = ch.path === 'kitchen' && levelOf(Number(ch.respect)) >= 25;
  const durationMs = chefSignature ? 18 * 3600 * 1000 : STOCK_DURATION_MS;
  const baseMs = Math.max(Date.now(), r.launder_at ? new Date(r.launder_at).getTime() : 0);
  const stockedUntil = new Date(baseMs + durationMs);
  await client.query('UPDATE businesses SET launder_at=$2 WHERE id=$1', [businessId, stockedUntil]);
  await h.notify(client, ally.id, 'front_stocked_ally', {
    from: ch.name,
    kind: r.kind,
    kindName: businessOf(r.kind)?.name || r.kind,
    stockedHours: Math.round(durationMs / 3600000),
  }).catch(() => {});
  return {
    ok: true,
    op: 'business_stock_ally',
    id: businessId,
    allyName: ally.name,
    kind: r.kind,
    kindName: businessOf(r.kind)?.name || r.kind,
    supplied: goodUsed || drugEntry?.drug_id,
    qty: STOCK_LOT_UNITS,
    stockedHours: Math.round(durationMs / 3600000),
    kitchenSignature: chefSignature,
  };
}

// reset ALL mutable front state on a change of hands — a seized/bought front is never born hot/cold/
// pending-full/specialized (the speakeasy resetClubToNewOwner precedent). takeover_cd_until is set by the
// caller BEFORE this (win OR lose) and is deliberately NOT reset here so it survives the handover.
async function resetFrontToNewOwner(client, businessId, newOwnerId, kind, { preserveSpec = false } = {}) {
  // (red-team) Den rakeback: the cursor moves to TODAY's volume on a change of hands — the SAME rule
  // buyBusiness states ("a new owner earns against future action, not history"). Leaving it at 0 handed
  // the new owner a claim on the ENTIRE lifetime den volume: not a mint (denAvailable caps every payout
  // at realized profit) but a queue-jump that drains the shared, profit-bounded rakeback pool at the
  // expense of every honest casino-front owner, whose claims then wait for the book to recover.
  const rake = kind === 'casino' ? await checkpointCasinoRakeback(client) : null;
  const vol = rake?.volume ?? Number((await client.query('SELECT total FROM den_volume WHERE id=1')).rows[0]?.total || 0);
  await client.query(
    `UPDATE businesses SET character_id=$2, tier=tier,
       spec = CASE WHEN $5 THEN spec ELSE NULL END,
       spec_at = CASE WHEN $5 THEN spec_at ELSE NULL END,
       scrutiny=0, scrutiny_at=now(),
       torched_until=NULL, torch_shield_until=NULL,
       last_collect_at=now(), launder_used=0, launder_at=now(), upkeep_at=now(), shakedown_at=NULL, rake_cursor=$3, rake_index_cursor=$4
     WHERE id=$1`, [businessId, newOwnerId, vol, rake?.index ?? null, !!preserveSpec]);
}

// ── Tier-4: THE HOSTILE TAKEOVER — the speakeasy-standover twin, applied to fronts (they change hands,
// not just get skimmed). A rival ≥ MIN_LEVEL who does NOT already run that kind fronts a FEE (burns win or
// lose — `business:takeover` cash SINK, the npchit-fee posture) and rolls a muscle/cunning contest vs the
// owner (fortress def bonus applies). A WIN forces a SALE at the front's assessed build value (owner PAID,
// taxed — the `business:buyout` transfer, identical to the club buyout), the front handed over reset. Runs
// under withTwoCharacters(raider, owner). BUSINESS_TAKEOVER_P pins the roll for tests (the standover precedent). ──
export async function takeoverBusiness(ch, owner, businessId, client, h) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No moves from lockup.',
    safe: "Can't run a takeover from a safehouse — a shield, not a bunker.",
    hosp: 'No muscle from a hospital bed.' } });
  if (levelOf(ch.respect) < BUSINESS_EMPIRE.TAKEOVER.MIN_LEVEL) throw new GameError('level', `Takeovers open at level ${BUSINESS_EMPIRE.TAKEOVER.MIN_LEVEL}.`);
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [businessId])).rows[0];
  if (!r || r.character_id !== owner.id) throw new GameError('bad_business', 'No such front on them.');
  // you can't run two of one kind — a UNIQUE(character_id,kind) collision would 500; gate before the roll
  if ((await client.query('SELECT 1 FROM businesses WHERE character_id=$1 AND kind=$2', [ch.id, r.kind])).rows[0])
    throw new GameError('have_kind', `You already run ${art(businessOf(r.kind).name, 'a')} — you can only hold one.`);
  const takeCool = coolLeft(r.takeover_cd_until);
  if (takeCool)
    throw new GameError('cooldown', `That front just fought off a move — let it settle for ${coolWait(takeCool)}.`, { cooldownSeconds: takeCool });
  const distressed = isCold(r) || isTorched(r) || decayedScrutiny(r) >= 70;
  const atWar = !!(h.owned.gangId && h.victimOwned.gangId && h.owned.gang?.war_with === h.victimOwned.gangId);
  const discounted = distressed || atWar;
  const ledgerForensic = ch.path === 'ledger' && levelOf(Number(ch.respect)) >= 25 && (isCold(r) || !!owner.indicted_at);
  const buyoutMult = (distressed ? 0.65 : atWar ? 0.80 : 1) * (ledgerForensic ? 0.85 : 1);
  const fee = discounted ? Math.floor(BUSINESS_EMPIRE.TAKEOVER.FEE * 0.50) : BUSINESS_EMPIRE.TAKEOVER.FEE;
  const price = Math.floor(businessAssessedValue(r.kind, r.tier) * buyoutMult);
  if (Number(ch.cash) < fee + price) throw new GameError('cash', `A takeover runs ${usd(fee)} fee + ${usd(price)} to buy it out.`);
  // the FEE burns win OR lose (a §10.4 cash sink) + the per-front cooldown is set either way
  ch.cash = Number(ch.cash) - fee;
  ch.heat = Math.min(100, Number(ch.heat || 0) + BUSINESS_EMPIRE.TAKEOVER.HEAT);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'business:takeover' });
  await client.query('UPDATE businesses SET takeover_cd_until=$2 WHERE id=$1',
    [businessId, new Date(Date.now() + BUSINESS_EMPIRE.TAKEOVER.CD_MS)]);

  const eff = (s) => effStat(ch[s], s, h.owned.assets, h.owned.gear);
  const vEff = (s) => effStat(owner[s], s, h.victimOwned.assets, h.victimOwned.gear);
  const atk = (eff('muscle') + eff('cunning') * 0.5) * skillMult(h, 'bruiser', SKILLS.FX.BRUISER_MULT);
  const defBonus = ((r.spec && BUSINESS_EMPIRE.SPECS[r.spec]?.defBonus) || 0) + (await frontDefenseDelta(client, owner, h.victimOwned?.gangId)); // THE FORTRESS + Wave 7 guards/turf
  const def = vEff('muscle') + vEff('cunning') * 0.5 + defBonus;
  const T = BUSINESS_EMPIRE.TAKEOVER;
  let p = Math.max(T.MIN_P, Math.min(T.MAX_P, T.BASE_P + (atk - def) / T.STAT_SCALE));
  if (process.env.BUSINESS_TAKEOVER_P != null) p = Number(process.env.BUSINESS_TAKEOVER_P); // TEST-ONLY (the standover/raid precedent — pins p)
  const roll = Math.random();
  const won = roll < p;
  await h.rngLog(client, ch.id, `business:takeover:${owner.id}`, Math.round(p * 10000) / 10000, won ? 'takeover' : 'repelled');

  if (!won) {
    ch.health = Math.max(1, Number(ch.health) - rand(10, 25));
    await h.notify(client, owner.id, 'takeover_failed', { from: ch.name, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind });
    await recordRival(client, owner.account_id, ch, 'takeover', { kind: r.kind, failed: true });
    return { ok: true, won: false, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, feeBurned: fee };
  }
  // WON — settle the owner's pending scrutiny FIRST (a friendly takeover must not wash a pending fine),
  // then the taxed buyout transfer + the reset handover (the club-buyout mechanism verbatim)
  await resolveScrutiny(owner, r, client, h);
  const buyFee = Math.ceil(price * 0.01), tax = Math.ceil(price * 0.01), net = price - buyFee - tax;
  ch.cash = Number(ch.cash) - price;
  owner.cash = Number(owner.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'business:buyout', counterparty: owner.id });
  await h.ledger(client, { characterId: owner.id, currency: 'cash', amount: net, reason: 'business:buyout', counterparty: ch.id });
  await resetFrontToNewOwner(client, businessId, ch.id, r.kind, { preserveSpec: discounted }); // distressed/war conquest preserves specialization
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]); // singleton LAST (canonical order)
  if (h.owned.gangId && h.victimOwned.gangId) {
    await recordInfrastructureWarPoints(client, h.owned.gangId, h.victimOwned.gangId, 4);
  }
  h.owned.businesses = await businessesOf(client, ch.id);
  await h.notify(client, owner.id, 'takeover', { from: ch.name, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, net });
  await recordRival(client, owner.account_id, ch, 'takeover', { kind: r.kind });
  bus.emit('streets', { type: 'business_takeover', by: ch.name, from: owner.name, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind });
  return { ok: true, won: true, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, price, net, feeBurned: fee, ...(discounted ? { distressed, atWar } : {}), ...(ledgerForensic ? { ledgerForensic: true } : {}) };
}

export async function businessDirectory(pool, viewerId = null, limit = 60) {
  const rows = (await pool.query(
    `SELECT b.*, c.name AS owner_name, c.is_npc AS owner_npc, c.indicted_at AS owner_indicted, gm.gang_id AS owner_gang
       FROM businesses b
       JOIN characters c ON c.id = b.character_id AND c.alive
       LEFT JOIN gang_members gm ON gm.character_id = c.id
      WHERE ($1::text IS NULL OR b.character_id <> $1)
      ORDER BY b.tier DESC, b.acquired_at DESC, b.id ASC
      LIMIT $2`,
    [viewerId || null, limit],
  )).rows;
  let viewerGang = null, viewerWarWith = null, viewerLedger25 = false;
  if (viewerId) {
    const vCh = (await pool.query('SELECT path, respect FROM characters WHERE id=$1', [viewerId])).rows[0];
    if (vCh && vCh.path === 'ledger' && levelOf(Number(vCh.respect || 0)) >= 25) viewerLedger25 = true;
    const gRow = (await pool.query(
      'SELECT g.id, g.war_with FROM gang_members gm JOIN gangs g ON g.id = gm.gang_id WHERE gm.character_id=$1',
      [viewerId],
    )).rows[0];
    viewerGang = gRow?.id || null;
    viewerWarWith = gRow?.war_with || null;
  }
  return {
    ledgerForensicActive: viewerLedger25,
    fronts: rows.map((r) => {
      const cat = businessOf(r.kind);
      const assessed = businessAssessedValue(r.kind, r.tier);
      const scr = Math.round(decayedScrutiny(r));
      const cold = isCold(r);
      const distressed = cold || isTorched(r) || scr >= 70;
      const atWar = !!(viewerGang && r.owner_gang && viewerWarWith === r.owner_gang);
      const discounted = distressed || atWar;
      const ledgerEligible = viewerLedger25 && (cold || !!r.owner_indicted);
      const buyoutMult = (distressed ? 0.65 : atWar ? 0.80 : 1) * (ledgerEligible ? 0.85 : 1);
      return {
        id: r.id,
        ownerId: r.character_id,
        owner: r.owner_name,
        isNpc: !!r.owner_npc,
        kind: r.kind,
        name: cat?.name || r.kind,
        kindName: cat?.name || r.kind,
        tier: Number(r.tier),
        assessedValue: assessed,
        takeoverFee: discounted ? Math.floor(BUSINESS_EMPIRE.TAKEOVER.FEE * 0.50) : BUSINESS_EMPIRE.TAKEOVER.FEE,
        buyoutPrice: Math.floor(assessed * buyoutMult),
        distressed,
        ...(viewerLedger25 ? {
          forensicIntel: {
            pendingAccrued: npcPendingScale(!!r.owner_npc, accrued(r)),
            cold,
            coldSecondsLeft: coldSeconds(r),
            ownerIndicted: !!r.owner_indicted,
            ledgerDiscountEligible: ledgerEligible,
          },
        } : {}),
        atWar,
        torched: isTorched(r),
        raidRisk: scr >= CONSTANTS.BUSINESS_RAID_THRESHOLD,
        spec: r.spec || null,
        specName: r.spec ? BUSINESS_EMPIRE.SPECS[r.spec]?.name || r.spec : null,
      };
    }),
  };
}

// THE LAUNDERER leaderboard — the biggest money-men by lifetime cash washed through their fronts (survives
// death, agent-excluded — the tycoon/hitmen board precedent). A full account scan, LIMIT 20.
export async function laundererLeaderboard(pool, limit = 20) {
  const rows = (await pool.query(
    `SELECT a.laundered_lifetime, c.name, g.name AS gang, g.tag
       FROM account_persistent a
       JOIN characters c ON c.account_id = a.account_id AND c.alive
       LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
      WHERE a.laundered_lifetime > 0 AND NOT a.agent_flag AND NOT c.is_npc
      ORDER BY a.laundered_lifetime DESC LIMIT $1`, [limit])).rows;
  return rows.map((r, i) => ({ rank: i + 1, name: r.name, gang: r.gang || null, tag: r.tag || null,
    washed: Math.floor(Number(r.laundered_lifetime)), title: launderRankOf(r.laundered_lifetime).name }));
}

// Reader for GET /v1/business + the character view — your empire, pending income, launder headroom.
export async function businessesOf(pool, characterId) {
  const rows = (await pool.query('SELECT * FROM businesses WHERE character_id=$1 ORDER BY acquired_at', [characterId])).rows;
  return rows.map((r) => {
    const cat = businessOf(r.kind), tier = businessTierOf(r.kind, r.tier);
    // mirror launderAtBusiness's token-bucket math so the displayed headroom is what a wash would see
    const refill = (Date.now() - new Date(r.launder_at).getTime()) / (24 * 3600 * 1000) * (tier?.launderCapDay || 0);
    const usedToday = Math.max(0, Number(r.launder_used) - Math.max(0, refill));
    return {
      id: r.id, kind: r.kind, name: cat?.name || r.kind, tier: Number(r.tier),
      incomePerHr: tier?.incomePerHr || 0, pending: accrued(r),
      // recurring sinks ("the pad"): what's owed, the hourly rate, and whether the front's gone cold
      upkeepOwed: upkeepOwed(r, rowPadCount(r, rows)), upkeepPerHr: upkeepPerHr(tier, rowPadCount(r, rows)),
      cold: isCold(r), coldSeconds: coldSeconds(r),
      // THE PAD, stated rather than discovered. `padOutran` is the moment the deal turns: squaring
      // the envelope now costs more than the till can hand back, because income banks for a day and
      // the pad runs for a week. It is the front telling you it has become a liability — which is a
      // legitimate thing for a neglected front to be, but only if it SAYS so.
      padOutran: upkeepOwed(r, rowPadCount(r, rows)) > accrued(r),
      shutterValue: Math.floor(businessAssessedValue(r.kind, r.tier) * (CONSTANTS.BUSINESS_SHUTTER_BPS / 10000)),
      launderCapDay: tier?.launderCapDay || 0, launderHeadroom: Math.max(0, (tier?.launderCapDay || 0) - usedToday),
      scrutiny: Math.round(decayedScrutiny(r)), raidRisk: decayedScrutiny(r) >= CONSTANTS.BUSINESS_RAID_THRESHOLD,
      raidThreshold: CONSTANTS.BUSINESS_RAID_THRESHOLD, // the territoryOf precedent — the client renders heat against the real line, never a hardcoded 60
      shakedownCdSeconds: r.shakedown_at ? Math.max(0, Math.ceil((new Date(r.shakedown_at).getTime() + CONSTANTS.SHAKEDOWN_CD_MS - Date.now()) / 1000)) : 0,
      nextTier: businessTierOf(r.kind, Number(r.tier) + 1) || null,
      // Tier-4: the specialization + the hostile-takeover surface
      maxed: Number(r.tier) >= businessMaxTier(r.kind), spec: r.spec || null, specName: r.spec ? BUSINESS_EMPIRE.SPECS[r.spec]?.name : null,
      specOmr: BUSINESS_EMPIRE.SPEC_OMR,
      takeoverFee: BUSINESS_EMPIRE.TAKEOVER.FEE, buyoutPrice: businessAssessedValue(r.kind, r.tier),
      takeoverCdSeconds: r.takeover_cd_until ? Math.max(0, Math.ceil((new Date(r.takeover_cd_until).getTime() - Date.now()) / 1000)) : 0,
      torched: isTorched(r),
      torchedSeconds: r.torched_until ? Math.max(0, Math.ceil((new Date(r.torched_until).getTime() - Date.now()) / 1000)) : 0,
      repairCost: isTorched(r) ? Math.max(5000, Math.floor((tier?.cost || 50000) * 0.10)) : 0,
      stocked: isStocked(r),
      stockedSeconds: stockedSeconds(r),
      workshopUnlocked: Number(r.tier) >= 2 && !isCold(r) && !isTorched(r),
    };
  });
}

// Wave 7 — Tier 2+ Owned-Front Back-Room Workshop (`POST /v1/business/:id/produce`):
// Converts 3 units of street cargo + $120/$250 operating cash (`business:produce`) into conserved
// materials (`mat:salvage_parts` + `mat:wire`) or tactical equipment (`item:precision_lock_tool`,
// `item:quiet_pier_manifest`) without requiring DEPOT_PILOT.
export const FRONT_WORKSHOP_PRODUCTS = Object.freeze({
  materials: Object.freeze({ id: 'materials', name: 'Salvage & Wire Kit', cargoUnits: 3, cashCost: 120, cratesOut: 1 }),
  crates: Object.freeze({ id: 'crates', name: 'Workshop Crate & Salvage Run', cargoUnits: 3, cashCost: 120, cratesOut: 1 }),
  parts: Object.freeze({ id: 'parts', name: 'Salvage Parts Run', cargoUnits: 3, cashCost: 120, cratesOut: 0 }),
  steel: Object.freeze({ id: 'steel', name: 'Scrap Steel Run', cargoUnits: 3, cashCost: 120, cratesOut: 0 }),
  wire: Object.freeze({ id: 'wire', name: 'Copper Wire Run', cargoUnits: 3, cashCost: 120, cratesOut: 0 }),
  precursor: Object.freeze({ id: 'precursor', name: 'Kitchen Precursor Batch', cargoUnits: 4, cashCost: 150, precursorQty: 2 }),
  special: Object.freeze({ id: 'special', name: 'Precision Lock Tool', cargoUnits: 3, cashCost: 250, templateId: 'item:precision_lock_tool' }),
  lock_tool: Object.freeze({ id: 'lock_tool', name: 'Precision Lock Tool', cargoUnits: 3, cashCost: 250, templateId: 'item:precision_lock_tool' }),
  pier_manifest: Object.freeze({ id: 'pier_manifest', name: 'Quiet Pier Manifest', cargoUnits: 3, cashCost: 250, templateId: 'item:quiet_pier_manifest' }),
});

export async function produceAtFront(pool, accountId, businessId, body = {}, idempotencyKey = null) {
  const acct = String(accountId || '').trim();
  const bizId = String(businessId || '').trim();
  const productKey = String(body?.recipe || body?.product || 'materials').trim();
  const spec = Object.hasOwn(FRONT_WORKSHOP_PRODUCTS, productKey) ? FRONT_WORKSHOP_PRODUCTS[productKey] : null;
  if (!spec) {
    throw new GameError('bad_product', `Supported workshop runs: ${Object.keys(FRONT_WORKSHOP_PRODUCTS).join(', ')}.`);
  }
  const reqGood = body?.goodId ? String(body.goodId).trim() : null;
  const owner = { scope: 'account', id: acct };
  const key = String(idempotencyKey || `${acct}:front-produce:${bizId}:${productKey}:${Date.now()}`);
  return withItemTransaction(pool, async (client) =>
    withItemMutation(
      client,
      owner,
      'craft',
      key,
      { action: 'front_produce', businessId: bizId, product: spec.id, goodId: reqGood },
      async (mutation) => {
        const ch = (await client.query(
          'SELECT * FROM characters WHERE account_id=$1 AND alive ORDER BY created_at DESC, id LIMIT 1 FOR UPDATE',
          [acct],
        )).rows[0];
        if (!ch) throw new GameError('no_character', 'Create a character first.');
        if (jailed(ch)) throw new GameError('jailed', "Can't run a front workshop from lockup.");
        if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before running a front workshop.');
        if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before running a front workshop.');
        const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [bizId, ch.id])).rows[0];
        if (!r) throw new GameError('not_yours', "That's not your business.");
        if (Number(r.tier) < 2) throw new GameError('tier', 'Upgrade this front to Tier 2 or higher to unlock its back-room workshop.');
        if (isCold(r)) throw new GameError('cold', 'Pay the pad before running production at a cold front.');
        if (isTorched(r)) throw new GameError('torched', 'Repair scorched damage before running the back-room workshop.');
        const prevCash = Math.floor(Number(ch.cash || 0));
        const prevCb = Math.floor(Number(ch.cb || 0));
        if (prevCash < spec.cashCost) {
          throw new GameError('cash', `${spec.name} production requires ${usd(spec.cashCost)} operating cash.`);
        }
        const cargoRows = (await client.query(
          'SELECT good_id, qty FROM character_cargo WHERE character_id=$1 AND qty > 0 ORDER BY qty DESC, good_id ASC FOR UPDATE',
          [ch.id],
        )).rows;
        const pickCargo = reqGood
          ? cargoRows.find((c) => c.good_id === reqGood && Number(c.qty) >= spec.cargoUnits)
          : cargoRows.find((c) => Number(c.qty) >= spec.cargoUnits);
        if (!pickCargo) {
          throw new GameError('no_cargo', `Workshop production requires ${spec.cargoUnits} units of street trade cargo in your trunk.`);
        }
        const prevQty = Math.floor(Number(pickCargo.qty));
        const nextQty = prevQty - spec.cargoUnits;
        const nextCash = prevCash - spec.cashCost;
        const cratesGained = Math.max(0, Number(spec.cratesOut || 0));
        const nextCb = prevCb + cratesGained;
        const prevMakingsRow = spec.precursorQty
          ? (await client.query("SELECT qty FROM makings WHERE character_id=$1 AND drug_id='vim' FOR UPDATE", [ch.id])).rows[0]
          : null;
        const prevMakingsQty = prevMakingsRow ? Math.floor(Number(prevMakingsRow.qty)) : 0;
        registerItemTransactionUndo(client, async () => {
          await client.query('UPDATE characters SET cash=$2, cb=$3 WHERE id=$1', [ch.id, prevCash, prevCb]);
          await setCargo(client, ch.id, pickCargo.good_id, prevQty);
          if (spec.precursorQty) {
            if (prevMakingsQty > 0) {
              await client.query("UPDATE makings SET qty=$2 WHERE character_id=$1 AND drug_id='vim'", [ch.id, prevMakingsQty]);
            } else {
              await client.query("DELETE FROM makings WHERE character_id=$1 AND drug_id='vim'", [ch.id]);
            }
          }
        });
        await client.query('UPDATE characters SET cash=$2, cb=$3 WHERE id=$1', [ch.id, nextCash, nextCb]);
        await setCargo(client, ch.id, pickCargo.good_id, nextQty);
        await ledger(client, { characterId: ch.id, currency: 'cash', amount: -spec.cashCost, reason: 'business:produce' });
        if (cratesGained > 0) {
          await ledger(client, { characterId: ch.id, currency: 'cb', amount: cratesGained, reason: 'business:produce:cb' });
        }
        let outputs;
        if (spec.precursorQty) {
          const nextMakingsQty = prevMakingsQty + spec.precursorQty;
          await client.query(
            "INSERT INTO makings (character_id, drug_id, qty) VALUES ($1,'vim',$2) ON CONFLICT (character_id, drug_id) DO UPDATE SET qty=$2",
            [ch.id, nextMakingsQty],
          );
          await grantStack(client, owner, 'mat:salvage_parts', 1, 'standard', 'front workshop production', mutation);
          outputs = [
            { drugId: 'vim', precursorQty: spec.precursorQty },
            { templateId: 'mat:salvage_parts', quantity: 1, quality: 'standard' },
          ];
        } else if (!spec.templateId) {
          const primaryTpl = spec.id === 'steel' ? 'mat:scrap_steel' : 'mat:salvage_parts';
          await grantStack(client, owner, primaryTpl, 2, 'standard', 'front workshop production', mutation);
          await grantStack(client, owner, 'mat:wire', 2, 'standard', 'front workshop production', mutation);
          outputs = [
            { templateId: primaryTpl, quantity: 2, quality: 'standard' },
            { templateId: 'mat:wire', quantity: 2, quality: 'standard' },
          ];
        } else {
          const created = await createItem(client, owner, spec.templateId, 'crafted', mutation);
          outputs = [{ id: created.id, templateId: spec.templateId, quantity: 1 }];
        }
        return {
          ok: true,
          op: 'business_produce',
          businessId: bizId,
          kindName: businessOf(r.kind)?.name || r.kind,
          product: spec.id,
          productName: spec.name,
          cargoConsumed: { goodId: pickCargo.good_id, qty: spec.cargoUnits },
          cashCost: spec.cashCost,
          ...(cratesGained > 0 ? { cratesGained } : {}),
          ...(spec.precursorQty ? { precursorGained: spec.precursorQty } : {}),
          outputs,
        };
      },
    ));
}

// Wave 7 — Handle-Based B2B Supply Order Book (`GET/POST /v1/business/b2b`, `/fill`, `/cancel`):
// Front owners escrow cash orders for hospitality cargo without typing raw UUIDs; runners/agents
// in that district fill orders out of trunk cargo for 97% net payout (3% house take).
export async function b2bBoard(pool, accountId = null) {
  const open = (await pool.query(
    `SELECT * FROM business_b2b_orders WHERE status='open' ORDER BY price DESC, created_at DESC LIMIT 50`,
  )).rows;
  const mine = accountId ? (await pool.query(
    `SELECT * FROM business_b2b_orders
      WHERE buyer_account=$1 OR seller_account=$1
      ORDER BY created_at DESC LIMIT 25`,
    [accountId],
  )).rows : [];
  const mapOrder = (r) => ({
    id: r.id,
    buyerName: r.buyer_name,
    isMine: Boolean(accountId && r.buyer_account === accountId),
    district: r.district,
    districtName: districtName(r.district),
    itemKind: r.item_kind,
    qty: Number(r.qty),
    price: Number(r.price),
    status: r.status,
    createdAt: r.created_at,
  });
  return {
    stockableGoods: STOCKABLE_GOODS,
    takeBps: 300,
    open: open.map(mapOrder),
    mine: mine.map(mapOrder),
  };
}

export async function postB2bOrder(ch, body = {}, client, h) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot post B2B supply orders from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before escrowing B2B supply orders.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot post B2B supply orders from witness protection.');
  if (!(h.owned?.businesses || []).length) {
    throw new GameError('no_business', 'Acquire at least one personal front before posting B2B supply contracts.');
  }
  const itemKind = String(body?.itemKind || body?.goodId || 'gin').trim();
  if (itemKind !== 'stock_any' && !STOCKABLE_GOODS.includes(itemKind)) {
    throw new GameError('bad_good', `Supported B2B goods: ${STOCKABLE_GOODS.join(', ')}, stock_any.`);
  }
  const qty = Math.floor(Number(body?.qty ?? STOCK_LOT_UNITS));
  if (!Number.isSafeInteger(qty) || qty < STOCK_LOT_UNITS || qty > 50) {
    throw new GameError('bad_qty', `B2B supply lot quantity must run ${STOCK_LOT_UNITS} to 50 units.`);
  }
  const price = Math.floor(Number(body?.price));
  if (!Number.isSafeInteger(price) || price < 1000 || price > 500000) {
    throw new GameError('amount', `B2B contract price must be between ${usd(1000)} and ${usd(500000)}.`);
  }
  const distId = DISTRICTS.find((d) => d.id === (body?.district || ch.loc))?.id;
  if (!distId) throw new GameError('bad_district', 'Choose a valid delivery district.');
  if (Number(ch.cash) < price) throw new GameError('cash', `Posting that B2B supply order requires ${usd(price)} escrow.`);
  ch.cash = Number(ch.cash) - price;
  const id = 'b2b_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
  await client.query(
    `INSERT INTO business_b2b_orders (id, buyer_account, buyer_name, district, item_kind, qty, price, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')`,
    [id, h.accountId, ch.name, distId, itemKind, qty, price],
  );
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'b2b:post', counterparty: id });
  return {
    ok: true,
    op: 'b2b_post',
    id,
    buyerName: ch.name,
    district: distId,
    districtName: districtName(distId),
    itemKind,
    qty,
    price,
  };
}

export async function fillB2bOrder(ch, orderId, client, h) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot deliver B2B supply orders from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before delivering street cargo.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot fill B2B supply orders from witness protection.');
  const order = (await client.query('SELECT * FROM business_b2b_orders WHERE id=$1 FOR UPDATE', [String(orderId || '')])).rows[0];
  if (!order || order.status !== 'open') throw new GameError('closed', 'That B2B supply contract is no longer open.');
  if (order.buyer_account === h.accountId) throw new GameError('self', 'You cannot fill your own B2B supply order.');
  if (ch.loc !== order.district) {
    throw new GameError('district', `Deliver this order in ${districtName(order.district)}.`, { district: order.district });
  }
  const qty = Number(order.qty);
  const candidates = order.item_kind === 'stock_any' ? STOCKABLE_GOODS : [order.item_kind];
  let goodUsed = null;
  for (const gid of candidates) {
    if ((h.owned.cargo?.[gid] || 0) >= qty) {
      goodUsed = gid;
      break;
    }
  }
  if (!goodUsed) {
    throw new GameError('no_cargo', `You need ${qty} units of ${order.item_kind === 'stock_any' ? 'hospitality cargo' : order.item_kind} in your trunk to fill this order.`);
  }
  const left = (h.owned.cargo[goodUsed] || 0) - qty;
  h.owned.cargo[goodUsed] = left;
  await setCargo(client, ch.id, goodUsed, left);
  const price = Math.floor(Number(order.price));
  const take = Math.ceil(price * 0.03);
  const net = price - take;
  ch.cash = Number(ch.cash) + net;
  await client.query("UPDATE business_b2b_orders SET status='filled', seller_account=$2 WHERE id=$1", [order.id, h.accountId]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: net, reason: 'b2b:pay', counterparty: order.id });
  if (take > 0) {
    await h.ledger(client, { currency: 'cash', amount: -take, reason: 'b2b:take', counterparty: order.id });
    await takeHouse(client, take);
  }
  let autoStockedKind = null;
  const buyerCh = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [order.buyer_account])).rows[0];
  if (buyerCh) {
    const buyerFronts = (await client.query('SELECT * FROM businesses WHERE character_id=$1 ORDER BY tier DESC FOR UPDATE', [buyerCh.id])).rows;
    const unstocked = buyerFronts.find((f) => !isCold(f) && !isStocked(f));
    let remQty = qty;
    if (unstocked && remQty >= STOCK_LOT_UNITS) {
      const lots = Math.floor(remQty / STOCK_LOT_UNITS);
      remQty -= lots * STOCK_LOT_UNITS;
      const stockedUntil = new Date(Date.now() + lots * STOCK_DURATION_MS);
      await client.query('UPDATE businesses SET launder_at=$2 WHERE id=$1', [unstocked.id, stockedUntil]);
      autoStockedKind = unstocked.kind;
    }
    if (remQty > 0) {
      const curBuyerCargo = Number((await client.query(
        'SELECT qty FROM character_cargo WHERE character_id=$1 AND good_id=$2 FOR UPDATE',
        [buyerCh.id, goodUsed],
      )).rows[0]?.qty || 0);
      await setCargo(client, buyerCh.id, goodUsed, curBuyerCargo + remQty);
    }
    await h.notify(client, buyerCh.id, 'b2b_filled', {
      seller: ch.name,
      goodId: goodUsed,
      qty,
      autoStockedKind,
    }).catch(() => {});
  }
  return {
    ok: true,
    op: 'b2b_fill',
    id: order.id,
    buyerName: order.buyer_name,
    goodId: goodUsed,
    qty,
    gross: price,
    net,
    take,
    autoStockedKind,
  };
}

export async function cancelB2bOrder(ch, orderId, client, h) {
  const order = (await client.query('SELECT * FROM business_b2b_orders WHERE id=$1 FOR UPDATE', [String(orderId || '')])).rows[0];
  if (!order || order.buyer_account !== h.accountId) throw new GameError('not_yours', 'No such B2B supply order under your account.');
  if (order.status !== 'open') throw new GameError('closed', 'That B2B supply order is no longer open.');
  const price = Math.floor(Number(order.price));
  await client.query("UPDATE business_b2b_orders SET status='cancelled' WHERE id=$1", [order.id]);
  ch.cash = Number(ch.cash) + price;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: price, reason: 'b2b:refund', counterparty: order.id });
  return {
    ok: true,
    op: 'b2b_cancel',
    id: order.id,
    refunded: price,
  };
}

// The full discoverable catalog (also closes the audit's API-discoverability gap).
//
// THE PAD IS PART OF THE PITCH. A front's terms are asymmetric on purpose — the till holds a DAY's
// take (BUSINESS_CAP_MS) while the envelope runs for a WEEK (BUSINESS_UPKEEP_CAP_MS) whether you
// are there or not — so an absent owner can genuinely owe more than the place can hand back. That
// is the fiction working (this is what happens to an absentee owner), but it reads as a bug when
// the game only ever tells you AFTER you have bought in. So the terms ship WITH the price: the
// upkeep rate, how long the till fills, how long the envelope keeps running, and how long you have
// before the boys walk. Every figure is the server's own, off the same constants the till charges
// from — the client re-derives nothing (the racket "/hr" precedent, where a third copy of a formula
// showed $30/hr on a front paying $1,800).
export function catalog() {
  return BUSINESSES.map((b) => ({
    kind: b.kind, name: b.name, lvl: b.lvl, tiers: b.tiers,
    // the pad on tier 1 at a ONE-front empire — the honest floor, since upkeepBps rises with the
    // count (L1b) and the buyer of their first front is exactly who this number is for
    upkeepPerHr: upkeepPerHr(b.tiers[0], 1),
    upkeepBps: upkeepBps(1), progBps: CONSTANTS.BUSINESS_UPKEEP_PROG_BPS,
    incomeCapHours: Math.round(CONSTANTS.BUSINESS_CAP_MS / 3600000),
    upkeepCapHours: Math.round(CONSTANTS.BUSINESS_UPKEEP_CAP_MS / 3600000),
    coldHours: Math.round(CONSTANTS.BUSINESS_UPKEEP_COLD_MS / 3600000),
    shutterBps: CONSTANTS.BUSINESS_SHUTTER_BPS,
  }));
}
