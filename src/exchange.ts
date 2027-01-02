import type { AccountPersistentRecord, ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// TOKENOMICS v2 — THE EXCHANGE and THE FAMILY YIELD (founder-directed 2026-07-27).
// Design: omerta-tokenomics-v2-design.md
//
// ── WHY THIS FILE EXISTS ─────────────────────────────────────────────────────────────────────────
// v2 severs cash → OMR. That single change is the point of the whole rework: today every cash faucet
// in the game is secretly a token-price decision, because in-game cash converts to OMR. The measured
// maxed passive stack is $21.6M/day for ONE player, and the only things between that and sell
// pressure are a wash cap and AMM depth. Cut the conversion and cash becomes a purely internal
// gameplay resource — you could 10x every faucet and the token would not notice.
//
// But you CANNOT implement that by disabling one side of the AMM. `swap` is constant-product over a
// cash reserve and an OMR reserve; make it one-directional and every trade removes cash and adds
// OMR, nothing refills the cash side, and the reserves skew monotonically until the price approaches
// zero and the window shuts itself. A one-way AMM is not a market — it is a draining bucket. So the
// AMM is replaced by a purpose-built redemption window:
//
//     burn X OMR  →  X × EXCHANGE.RATE cash, from a pool that only real cash SINKS feed,
//                    clamped to what was funded, clamped to a per-account daily cap.
//
// The Phase-4 stake-pool discipline, applied to cash: the window is a CLAIM ON WHAT WAS FUNDED,
// never a promise. A dry pool refuses cleanly and burns nothing.
//
// Arbitrage is impossible BY CONSTRUCTION — cash has no exit in v2, so there is no outside price to
// arbitrage the window against. That is the quiet benefit of the one-way design and it is why a flat
// published rate is safe here where it would not be in a two-way market.
//
// §10.4: `window:burn` is an $OMR SINK — it sits in the burn TERM (so conservation stays exact)
// but the value is not destroyed: it is in DESK.SINK_REASONS, so a paired `desk:recycle` row hands
// it to the shelf. `window:payout` is a character_id'd cash
// FAUCET — honest about being one, bounded by the pool, and reconciled by a new `exchange pool
// backed` invariant (paid <= funded) which proves it is a redistribution of real sinks rather than
// inflation. The prefix is `window:` and NOT `exchange:` on purpose — the M3 cb/ammo barter board
// already owns `exchange:`, and two systems sharing a reason prefix is exactly how a vocabulary
// check stops meaning anything.
import crypto from 'node:crypto';
import { EXCHANGE, FAMILY_YIELD, exchangeOpen, hospitalized, jailed, safeHoused, witproActive } from './rules.ts';
import { GameError } from './game.ts';
import { spendOmr } from './vanity.ts';
import { activeDecree, seatedGangs } from './commission.ts'; // THE LEVY redirect (no cycle: commission.js imports only game.js + rules.js)

const num = (v: DomainValue) => Number(v || 0);
const round2 = (n: DomainValue) => Math.round(n * 100) / 100;

// The rolling-24h per-account bucket (D3 wash-cap shape) — ONE implementation, read by the till
// (`redeem`) and by the board's `yourHeadroomOmr`. It lived as two copies of the same expression:
// identical today, but a headroom a player is shown must be derived from the thing that refuses
// them, or the two drift the first time either is touched (the vig-anchor rule).
function spentToday(acct: AccountPersistentRecord, now: DomainValue) {
  const at = acct?.exchange_at ? new Date(acct.exchange_at).getTime() : 0;
  return Math.max(0, num(acct?.exchange_used) - EXCHANGE.DAILY_CAP_OMR * (Math.max(0, now - at) / 864e5));
}
const round6 = (n: DomainValue) => Math.round(n * 1e6) / 1e6;
// NUMERIC preserves arbitrary scale. Keep this window's six-decimal transfer
// arithmetic exact, without rounding away dust already present in an account.
function decimalParts(value: DomainValue) {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value).trim());
  if (!match) throw new GameError('amount', 'Invalid $OMR amount.');
  return { coefficient: BigInt(`${match[1]}${match[2]}${match[3] || ''}`), scale: (match[3] || '').length - Number(match[4] || 0) };
}
function windowUnits(value: DomainValue) {
  const { coefficient, scale } = decimalParts(value);
  if (scale <= 6) return coefficient * 10n ** BigInt(6 - scale);
  const divisor = 10n ** BigInt(scale - 6);
  if (coefficient % divisor) throw new GameError('precision', 'The window takes $OMR amounts with at most six decimal places.');
  return coefficient / divisor;
}
function windowBalanceAfter(balance: DomainValue, debit: DomainValue) {
  const parsed = decimalParts(balance), scale = Math.max(6, parsed.scale);
  const remaining = parsed.coefficient * 10n ** BigInt(scale - parsed.scale) - debit * 10n ** BigInt(scale - 6);
  const sign = remaining < 0n ? '-' : '', digits = (remaining < 0n ? -remaining : remaining).toString().padStart(scale + 1, '0');
  return `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

// What is LEFT of the bucket, and what the till can actually pay — the two numbers a caller must
// supply to succeed. Both were computed inline at the refusal AND again on the board, and both
// refusals named the BOUND instead of the REMAINDER, so "Come back tomorrow" was false whenever any
// headroom was left and "try again after the next take" was false whenever the till could cover a
// smaller ask (the ordinary partially-funded state, not an edge). One implementation each, read by
// the till and by the board, so the figure a player is shown is the figure that refuses them.
export const windowRateOf = (balance: DomainValue) => {
  const b = num(balance);
  const above = EXCHANGE.DYNAMIC_ABOVE ?? 1000000;
  const step = EXCHANGE.DYNAMIC_STEP ?? 2500;
  return EXCHANGE.RATE + Math.floor(Math.max(0, b - above) / Math.max(1, step));
};
export const headroomOf = (acct: AccountPersistentRecord, now: DomainValue) =>
  Math.floor(Math.max(0, EXCHANGE.DAILY_CAP_OMR - spentToday(acct, now)) * 100) / 100;

function parseStrictOmrAmount(value: unknown, minOmr = EXCHANGE.MIN_OMR): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new GameError('amount', `The window takes ${minOmr} $OMR or more.`);
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      throw new GameError('amount', 'Invalid $OMR amount.');
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n)) throw new GameError('amount', 'Invalid $OMR amount.');
    return n;
  }
  throw new GameError('amount', 'Invalid $OMR amount.');
}

const EULER_GAMMA = 0.5772156649015329;

// O(1) Euler-Maclaurin harmonic number H(n) = sum_{k=1..n} 1/k.
// Accurate to full IEEE-754 double precision (< 1e-16) for all n >= 32 (and exact for n < 32).
function harmonicNumber(n: number): number {
  if (n <= 0) return 0;
  if (n < 32) {
    let s = 0;
    for (let i = 1; i <= n; i++) s += 1 / i;
    return s;
  }
  const inv = 1 / n;
  const inv2 = inv * inv;
  return Math.log(n) + EULER_GAMMA + 0.5 * inv
    - inv2 * (1 / 12 - inv2 * (1 / 120 - inv2 * (1 / 252 - inv2 / 240)));
}

// Exact O(1) inversion of windowCashForUnits tiers so displayed till capacity always agrees
// with redemption settlement to the whole OMR unit (above and below DYNAMIC_ABOVE).
export function poolOmrOf(balance: DomainValue): number {
  const bal = Math.floor(Math.max(0, num(balance)));
  const baseRate = Math.max(1, EXCHANGE.RATE);
  if (bal < baseRate) return 0;
  const above = EXCHANGE.DYNAMIC_ABOVE ?? 1000000;
  if (bal <= above) return Math.floor(bal / baseRate);
  const step = Math.max(1, EXCHANGE.DYNAMIC_STEP ?? 2500);
  const rate0 = windowRateOf(bal);
  const tierFloor0 = above + (rate0 - baseRate) * step;
  const effectiveRate0 = bal > tierFloor0 ? rate0 : Math.max(baseRate, rate0 - 1);
  const effectiveFloor0 = above + (effectiveRate0 - baseRate) * step;
  const topCashAvail = Math.max(0, bal - effectiveFloor0);
  const hiRate = effectiveRate0 - 1;
  const tiersOmr = hiRate >= baseRate
    ? step * (harmonicNumber(hiRate) - harmonicNumber(baseRate - 1))
    : 0;
  const est = topCashAvail / effectiveRate0 + tiersOmr + above / baseRate;
  let cand = Math.max(0, Math.floor(est));
  // Refine to exact whole-OMR inverse against windowCashForUnits (typically 1-2 O(1) checks;
  // binary-search fallback guarantees O(log(bal)) even at extreme float magnitudes).
  let steps = 0;
  while (steps < 8 && windowCashForUnits(bal, BigInt(cand + 1) * 1000000n) <= bal) {
    cand++;
    steps++;
  }
  if (steps >= 8) {
    let lo = cand;
    let hi = Math.floor(bal / baseRate);
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (windowCashForUnits(bal, BigInt(mid) * 1000000n) <= bal) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  steps = 0;
  while (steps < 8 && cand > 0 && windowCashForUnits(bal, BigInt(cand) * 1000000n) > bal) {
    cand--;
    steps++;
  }
  if (steps >= 8) {
    let lo = Math.floor(bal / Math.max(1, rate0));
    let hi = cand;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (windowCashForUnits(bal, BigInt(mid) * 1000000n) <= bal) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  return cand;
}

// Integrate downward across DYNAMIC_STEP tiers above DYNAMIC_ABOVE in O(1) closed form
// so large single redemptions cannot drain the entire till at the top-of-pool marginal rate
// and GET /v1/window never stalls the event loop as exchange_pool grows.
export function windowCashForUnits(balance: DomainValue, units: bigint): number {
  if (units <= 0n) return 0;
  const bal0 = num(balance);
  const baseRate = Math.max(1, EXCHANGE.RATE);
  const above = EXCHANGE.DYNAMIC_ABOVE ?? 1000000;
  const step = Math.max(1, EXCHANGE.DYNAMIC_STEP ?? 2500);
  if (bal0 <= above) return Number(units * BigInt(baseRate) / 1000000n);

  const rate0 = windowRateOf(bal0);
  const tierFloor0 = above + (rate0 - baseRate) * step;
  // Strict half-open downward integration: at an exact boundary bal === tierFloor,
  // every dollar below tierFloor sits in the lower tier (rate - 1).
  const effectiveRate0 = bal0 > tierFloor0 ? rate0 : Math.max(baseRate, rate0 - 1);
  const effectiveFloor0 = above + (effectiveRate0 - baseRate) * step;
  const topCashAvail = Math.max(0, bal0 - effectiveFloor0);

  // Fast path: redemption fits entirely inside the top tier (exact BigInt arithmetic).
  const cashAtTop = Number(units * BigInt(effectiveRate0) / 1000000n);
  if (cashAtTop <= topCashAvail) return Math.floor(cashAtTop);

  // Drain top partial tier down to effectiveFloor0, then integrate full tiers via harmonic sum.
  let totalCash = topCashAvail;
  let remOmr = Number(units) / 1e6 - topCashAvail / effectiveRate0;
  const hiRate = effectiveRate0 - 1;

  if (remOmr > 0 && hiRate >= baseRate) {
    const hHi = harmonicNumber(hiRate);
    const hBase = harmonicNumber(baseRate - 1);
    const fullOmrAllTiers = step * (hHi - hBase);
    if (remOmr >= fullOmrAllTiers) {
      totalCash += (hiRate - baseRate + 1) * step;
      remOmr -= fullOmrAllTiers;
    } else {
      const targetH = hHi - remOmr / step;
      let m = Math.max(baseRate - 1, Math.min(hiRate, Math.floor(Math.exp(targetH - EULER_GAMMA) - 0.5)));
      let adj = 0;
      while (adj < 8 && m < hiRate && step * (hHi - harmonicNumber(m)) > remOmr) { m++; adj++; }
      while (adj < 16 && m > baseRate - 1 && step * (hHi - harmonicNumber(m - 1)) <= remOmr) { m--; adj++; }
      if (adj >= 8) {
        let lo = baseRate - 1;
        let hi = hiRate;
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (step * (hHi - harmonicNumber(mid)) <= remOmr) hi = mid;
          else lo = mid + 1;
        }
        m = lo;
      }
      const fullTiers = hiRate - m;
      if (fullTiers > 0) {
        totalCash += fullTiers * step;
        remOmr -= step * (hHi - harmonicNumber(m));
      }
      if (remOmr > 0) {
        totalCash += Math.min(step, remOmr * m);
        remOmr = 0;
      }
    }
  }
  if (remOmr > 0) {
    totalCash += remOmr * baseRate;
  }
  return Math.floor(totalCash);
}

// ── the pool ─────────────────────────────────────────────────────────────────────────────────────
export async function exchangePool(db: Queryable) {
  const r = (await db.query('SELECT balance, lifetime_funded, lifetime_paid FROM exchange_pool WHERE id=1')).rows[0];
  return { balance: num(r?.balance), funded: num(r?.lifetime_funded), paid: num(r?.lifetime_paid) };
}

// Move a slice of the street-tax pool into the window. Runs on the 12h worker tick alongside the
// buyback, which is the same cash the buyback already draws on — so the window competes with the
// buyback for sink revenue rather than inventing any. Locks street_tax then exchange_pool: both are
// singletons and this is the only writer that touches the pair, so the order is trivially stable.
// The carve itself — ONE implementation, called either from inside the buyback's transaction (which
// already holds the street_tax lock and has done the 12h due-check) or standalone below. Two copies
// of this arithmetic in two transaction contexts is exactly how a funding number drifts.
export async function carveExchange(client: PoolClientLike, cashPool: DomainValue) {
  if (!exchangeOpen()) return { funded: 0, burned: 0 }; // shut window: divert no revenue (see EXCHANGE.OPEN)
  const gross = Math.max(0, Math.floor(num(cashPool)));
  const take = Math.floor(gross * EXCHANGE.FUND_BPS / 10000);
  const burnBps = EXCHANGE.BURN_BPS ?? (10000 - EXCHANGE.FUND_BPS);
  const burned = Math.min(gross - take, Math.max(0, Math.floor(gross * burnBps / 10000)));
  if (take <= 0 && burned <= 0) return { funded: 0, burned: 0 };
  await client.query('UPDATE street_tax SET pool = pool - $1 WHERE id=1', [take + burned]);
  if (take > 0) {
    await client.query(
      'UPDATE exchange_pool SET balance = balance + $1, lifetime_funded = lifetime_funded + $1 WHERE id=1', [take]);
  }
  return { funded: take, burned };
}

export async function fundExchange(pool: DbPool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tax = (await client.query('SELECT pool FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
    const { funded, burned } = await carveExchange(client, num(tax?.pool));
    if (funded <= 0 && burned <= 0) { await client.query('ROLLBACK'); return { funded: 0, burned: 0 }; }
    await client.query('COMMIT');
    return { funded, burned };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}

// ── the window ───────────────────────────────────────────────────────────────────────────────────
// Burn $OMR, take cash. Runs inside withCharacter, so the actor's character + account rows are
// already locked; the pool singleton is locked LAST (the canonical characters → accounts →
// singletons order), so concurrent redemptions serialize on it and the clamp cannot be raced.
export async function redeem(ch: CharacterRecord, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  // THE INTERLOCK (see EXCHANGE.OPEN): while cash → $OMR still exists, a fixed-rate window is a
  // money pump whenever AMM spot sits below RATE. Shut until the buy side is retired.
  if (!exchangeOpen()) {
    throw new GameError('closed', 'The window is shut. It opens when cash stops buying $OMR.');
  }
  if (jailed(ch)) throw new GameError('jailed', 'No redeeming at the window from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', 'No redeeming at the window from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep away from the window.");
  if (hospitalized(ch)) throw new GameError('hosp_self', 'Finish recovering before visiting the window.');
  const omr = parseStrictOmrAmount(amount, EXCHANGE.MIN_OMR);
  if (!(Number.isFinite(omr) && omr >= EXCHANGE.MIN_OMR)) {
    throw new GameError('amount', `The window takes ${EXCHANGE.MIN_OMR} $OMR or more.`);
  }
  // the rolling-24h per-account cap (the D3 wash-cap token bucket, on the account this time)
  const now = Date.now();
  const decayed = spentToday(h.acct, now);
  if (decayed + omr > EXCHANGE.DAILY_CAP_OMR) {
    // Name the REMAINDER, not the bound: the bucket decays on the wall clock, so "come back
    // tomorrow" is only true when nothing is left, and the one figure the caller needs to succeed
    // is what is still open today. Carried as a payload too (the {district}/{lockSeconds} rule) so
    // a client can offer the ask rather than making the player go and read the board.
    const left = headroomOf(h.acct, now);
    throw new GameError('cap', left > 0
      ? `The window moves ${EXCHANGE.DAILY_CAP_OMR} $OMR a day and you have ${left} left today — ask for that or less.`
      : `The window moves ${EXCHANGE.DAILY_CAP_OMR} $OMR a day. Come back tomorrow.`,
    { headroomOmr: left, dailyCapOmr: EXCHANGE.DAILY_CAP_OMR });
  }

  const units = windowUnits(amount);
  const p = (await client.query('SELECT balance FROM exchange_pool WHERE id=1 FOR UPDATE')).rows[0];
  const marginalRateBefore = windowRateOf(p?.balance);
  const cash = windowCashForUnits(p?.balance, units);
  const poolLeft = num(p?.balance) - cash;
  const marginalRateAfter = windowRateOf(Math.max(0, poolLeft));
  const effectiveRate = omr > 0 ? round2(cash / omr) : marginalRateBefore;
  if (num(p?.balance) < cash) {
    // NOTHING is burned on a dry pool. The window is a claim on what was funded, not a promise —
    // burning into an empty till would be taking the token and giving nothing back.
    // Same rule as the cap one branch up: the till's balance is in hand here, so name what it CAN
    // pay rather than only that it cannot pay this. "Try again after the next take" is false for
    // every partially-funded till, which is the ordinary state.
    const canOmr = poolOmrOf(p?.balance);
    throw new GameError('dry', canOmr >= EXCHANGE.MIN_OMR
      ? `The till only covers ${canOmr} $OMR today. Nothing was burned — ask for that or less, or wait for the next take.`
      : 'The window is short today. Nothing was burned — try again after the next take.',
    { poolOmr: canOmr });
  }

  // ── THE FAMILY'S CUT ────────────────────────────────────────────────────────────────────────
  // The families take a share of the money changing hands. Redemption is the only place $OMR now
  // goes to die, so it is also the only honest place to fund the family yield from: a share that
  // would otherwise BURN is TRANSFERRED to the family pot instead. §10.4-neutral by construction —
  // `window:burn` is in `omrBurns` and `yield:` is in neither the mint nor the burn term, so this
  // reclassifies a slice of an existing debit rather than creating one. Self-funding, and it scales
  // with real redemption volume instead of being a subsidy. The cost is honest: less deflation.
  //
  // THE REMAINDER RULE sits on the BURN (the sell-tax discipline): the cut is computed, the burn is
  // whatever is left, so the two always sum to exactly what the player asked to redeem and no dust
  // goes unowned. Sizing is a founder lever — see FAMILY_YIELD.FUND_BPS.
  const cutUnits = (units * BigInt(FAMILY_YIELD.FUND_BPS) + 5000n) / 10000n;
  const cut = Number(cutUnits) / 1e6, burn = Number(units - cutUnits) / 1e6;
  const originalBalance = h.acct.omr;
  const remainingBalance = windowBalanceAfter(originalBalance, units);
  if (remainingBalance.startsWith('-')) throw new GameError('omr', `That costs ${omr} $OMR. Come back flush.`);
  if (cut > 0) {
    await spendOmr(client, h, cut, 'yield:window');
    h.acct.omr = windowBalanceAfter(originalBalance, cutUnits);
    await fundFamilyYield(client, cut);
  }
  // The rest is the house's cut. NOT destroyed: `window:burn` is in DESK.SINK_REASONS, so since
  // v3 step 2 it RECYCLES to the desk shelf, which sells it back for ETH at the daily auction. The
  // reason keeps its name (renaming a live reason drifts every historical row) but the economics
  // are revenue, not deflation — do not describe this as burning supply.
  await spendOmr(client, h, burn, 'window:burn');
  h.acct.omr = remainingBalance;
  await client.query(
    'UPDATE exchange_pool SET balance = balance - $1, lifetime_paid = lifetime_paid + $1 WHERE id=1', [cash]);
  ch.cash = num(ch.cash) + cash;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cash, reason: 'window:payout' });

  // absolute writes from the decayed value (the wash-bucket discipline — never `used = used + n`,
  // which would re-add what time already forgave); keep full 6dp precision to avoid sub-cent cap leakage
  const nextUsed = round6(decayed + omr);
  await client.query('UPDATE account_persistent SET exchange_used=$2, exchange_at=now() WHERE account_id=$1',
    [h.accountId, nextUsed]);
  h.acct.exchange_used = nextUsed; h.acct.exchange_at = new Date(now);

  return {
    ok: true, burned: burn, familyCut: cut, spent: omr, cash,
    rate: effectiveRate, effectiveRate, marginalRateBefore, marginalRateAfter,
    poolLeft,
  };
}

// Convert Family $OMR reserve into a cash stipend for a living member via the Window till.
// Keeps gang reserve $OMR off personal accounts (preserving the Vig reserve sandwich) while
// giving Families a live member-compensation rail. Caller must hold character & account locks
// before calling (canonical order: characters -> accounts -> gangs -> singletons).
export async function redeemGangStipend(actor: DomainValue, recipient: DomainValue, amount: DomainValue, client: PoolClientLike, hActor: DomainValue) {
  if (!exchangeOpen()) throw new GameError('closed', 'The window is shut.');
  if (jailed(actor)) throw new GameError('jailed', 'No issuing family stipends from lockup.');
  if (safeHoused(actor)) throw new GameError('safe', 'No issuing family stipends from a safehouse — come out first.');
  if (witproActive(actor)) throw new GameError('witpro', "You're in protective custody — keep away from the window.");
  if (hospitalized(actor)) throw new GameError('hosp_self', 'Finish recovering before issuing family stipends.');
  const gangId = hActor?.owned?.gangId;
  if (!gangId) throw new GameError('no_gang', "You're not in a family.");
  if (!['boss', 'underboss'].includes(hActor?.owned?.gangRole))
    throw new GameError('rank', 'Only the boss or underboss can issue a family stipend.');
  const omr = parseStrictOmrAmount(amount, EXCHANGE.MIN_OMR);
  if (!(Number.isFinite(omr) && omr >= EXCHANGE.MIN_OMR))
    throw new GameError('amount', `Minimum stipend is ${EXCHANGE.MIN_OMR} $OMR.`);
  const member = (await client.query(
    'SELECT 1 FROM gang_members WHERE gang_id=$1 AND character_id=$2', [gangId, recipient.id])).rows[0];
  if (!member) throw new GameError('not_member', 'Recipient is not in your family.');
  // Enforce the same rolling-24h window cap on the recipient's account (respecting canonical order: characters -> accounts -> gangs -> singletons).
  const now = Date.now();
  const recipientAcct = (await client.query(
    'SELECT exchange_used, exchange_at FROM account_persistent WHERE account_id=$1 FOR UPDATE',
    [recipient.account_id],
  )).rows[0] || { exchange_used: 0, exchange_at: null };
  const decayed = spentToday(recipientAcct, now);
  if (decayed + omr > EXCHANGE.DAILY_CAP_OMR) {
    const left = headroomOf(recipientAcct, now);
    throw new GameError('cap', left > 0
      ? `The window moves ${EXCHANGE.DAILY_CAP_OMR} $OMR a day per recipient and they have ${left} left today.`
      : `The recipient has hit today's ${EXCHANGE.DAILY_CAP_OMR} $OMR window cap.`,
    { headroomOmr: left, dailyCapOmr: EXCHANGE.DAILY_CAP_OMR });
  }
  const gang = (await client.query('SELECT id, omr_reserve, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!gang) throw new GameError('no_gang', 'That family no longer exists.');
  if (gang.npc_flag) throw new GameError('npc', 'NPC families do not issue player stipends.');
  const actorMember = (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2', [gangId, actor.id])).rows[0];
  if (!actorMember || !['boss', 'underboss'].includes(actorMember.role))
    throw new GameError('rank', 'Only the boss or underboss can issue a family stipend.');
  const liveMember = (await client.query(
    'SELECT 1 FROM gang_members WHERE gang_id=$1 AND character_id=$2', [gangId, recipient.id])).rows[0];
  if (!liveMember) throw new GameError('not_member', 'Recipient is not in your family.');
  const units = windowUnits(amount);
  const remainingReserve = windowBalanceAfter(gang?.omr_reserve || 0, units);
  if (remainingReserve.startsWith('-'))
    throw new GameError('reserve', `Your family reserve holds ${round6(num(gang?.omr_reserve))} $OMR.`);
  const p = (await client.query('SELECT balance FROM exchange_pool WHERE id=1 FOR UPDATE')).rows[0];
  const marginalRateBefore = windowRateOf(p?.balance);
  const cash = windowCashForUnits(p?.balance, units);
  const poolLeft = num(p?.balance) - cash;
  const marginalRateAfter = windowRateOf(Math.max(0, poolLeft));
  const effectiveRate = omr > 0 ? round2(cash / omr) : marginalRateBefore;
  if (num(p?.balance) < cash) {
    const canOmr = poolOmrOf(p?.balance);
    throw new GameError('dry', canOmr >= EXCHANGE.MIN_OMR
      ? `The till only covers ${canOmr} $OMR right now.`
      : 'The window till is short right now.', { poolOmr: canOmr });
  }
  const cutUnits = (units * BigInt(FAMILY_YIELD.FUND_BPS) + 5000n) / 10000n;
  const cut = Number(cutUnits) / 1e6, burn = Number(units - cutUnits) / 1e6;
  await client.query('UPDATE gangs SET omr_reserve=$2 WHERE id=$1', [gangId, remainingReserve]);
  if (hActor.owned?.gang) hActor.owned.gang.omr_reserve = Number(remainingReserve);
  if (cut > 0) {
    await hActor.ledger(client, { currency: 'omr', amount: -cut, reason: 'yield:window', counterparty: gangId });
    await fundFamilyYield(client, cut);
  }
  await hActor.ledger(client, { currency: 'omr', amount: -burn, reason: 'window:burn', counterparty: gangId });
  await client.query(
    'UPDATE exchange_pool SET balance = balance - $1, lifetime_paid = lifetime_paid + $1 WHERE id=1', [cash]);
  recipient.cash = num(recipient.cash) + cash;
  await hActor.ledger(client, { characterId: recipient.id, currency: 'cash', amount: cash, reason: 'window:payout', counterparty: gangId });
  const nextStipendUsed = round6(decayed + omr);
  await client.query(
    'UPDATE account_persistent SET exchange_used=$2, exchange_at=now() WHERE account_id=$1',
    [recipient.account_id, nextStipendUsed],
  );
  if (hActor?.accountId === recipient.account_id && hActor?.acct) {
    hActor.acct.exchange_used = nextStipendUsed;
    hActor.acct.exchange_at = new Date(now);
  }
  return {
    ok: true, gangId, recipientId: recipient.id, spentOmr: omr, burned: burn, familyCut: cut, cash,
    rate: effectiveRate, effectiveRate, marginalRateBefore, marginalRateAfter,
    reserveLeft: Number(remainingReserve), poolLeft,
  };
}

// The public window: the rate, what the till holds, and your own headroom.
export async function exchangeBoard(db: Queryable, h: DomainValue) {
  const p = await exchangePool(db);
  const rate = windowRateOf(p.balance);
  const capacityOmr = poolOmrOf(p.balance);
  const previewLots = [1, 10, 50, 100, 500].filter((n) => n >= EXCHANGE.MIN_OMR && n <= capacityOmr);
  const quotePreview = previewLots.map((omr) => {
    const cash = windowCashForUnits(p.balance, BigInt(omr) * 1000000n);
    const remainingPool = Math.max(0, p.balance - cash);
    return {
      omr,
      cash,
      effectiveRate: round2(cash / omr),
      marginalRateBefore: rate,
      marginalRateAfter: windowRateOf(remainingPool),
    };
  });
  return {
    rate, baseRate: EXCHANGE.RATE, minOmr: EXCHANGE.MIN_OMR, dailyCapOmr: EXCHANGE.DAILY_CAP_OMR,
    pool: Math.floor(p.balance),
    // what the till could pay you right now, in $OMR terms — exact tier inversion matching settlement
    poolOmr: capacityOmr,
    quotePreview,
    yourHeadroomOmr: headroomOf(h?.acct, Date.now()),
    open: exchangeOpen(),
    note: exchangeOpen()
      ? 'One way. Cash never becomes $OMR — the window only runs the other direction.'
      : 'The window is shut. It opens when cash stops buying $OMR — one way only, from then on.',
  };
}

// ── THE FAMILY YIELD ─────────────────────────────────────────────────────────────────────────────
// What individual staking rewards and personal RWA dividends are repurposed into. Standing already
// bought Commission seats (status); now it pays, so tribute, wars and the seasonal standing reset
// carry a real economic prize — and $OMR gains a reason to be held by an ORGANISATION rather than
// sold by a person.
//
// §10.4: a pure TRANSFER, pool → gangs.omr_reserve. Both sides are already in `omrBuckets`, so
// conservation is exact and nothing is minted. Ledgered `yield:family` with no character_id and the
// gang as counterparty — the `gang:contract` shape.
export async function fundFamilyYield(client: PoolClientLike, omr: DomainValue) {
  const add = Number(omr);
  if (!(Number.isFinite(add) && add > 0)) return 0;
  await client.query(
    'UPDATE family_yield_pool SET balance = balance + $1, lifetime_funded = lifetime_funded + $1 WHERE id=1', [add]);
  return add;
}

// THE LEGACY POOL MERGE (design §3). `stake_pool` (Phase-4 backed staking yield) and
// `rwa_dividend_pool` (the personal Dynasty dividend) both paid INDIVIDUALS. Both payouts are
// retired in tokenomics v2 step 2, and with the AMM gone nothing refills either, so whatever they
// still hold belongs to the family pot.
//
// Deliberately a DRAIN, not a one-shot migration: draining an empty pool is a no-op, so running it
// on every tick is idempotent by construction — no migration flag to get wrong, no way to
// double-apply, and it self-heals if a balance somehow lands in an old pool later. All three
// singletons are inside `omrBuckets`, so this is a bucket-to-bucket TRANSFER: no ledger row,
// `$OMR conservation` untouched (the `stake_pool` funding precedent).
export async function mergeLegacyYieldPools(client: PoolClientLike) {
  const sp = (await client.query('SELECT balance FROM stake_pool WHERE id=1 FOR UPDATE')).rows[0];
  const dp = (await client.query('SELECT pool FROM rwa_dividend_pool WHERE id=1 FOR UPDATE')).rows[0];
  // D11 (2026-08-05): the FAMILY dividend pool joined the drain when its claim route retired with
  // the Portfolio — money parked behind a route that only ever throws `retired` is stranded escrow
  // (the A1 class). Family money → the family yield is the right home, same transfer, same buckets.
  const fp = (await client.query('SELECT pool FROM rwa_family_dividend_pool WHERE id=1 FOR UPDATE')).rows[0];
  const moved = num(sp?.balance) + num(dp?.pool) + num(fp?.pool);
  if (!(moved > 0)) return 0;
  if (num(sp?.balance) > 0) await client.query('UPDATE stake_pool SET balance = 0 WHERE id=1');
  if (num(dp?.pool) > 0) await client.query('UPDATE rwa_dividend_pool SET pool = 0 WHERE id=1');
  if (num(fp?.pool) > 0) await client.query('UPDATE rwa_family_dividend_pool SET pool = 0 WHERE id=1');
  await fundFamilyYield(client, moved);
  return moved;
}

export async function familyYieldPool(db: Queryable) {
  const r = (await db.query('SELECT balance, lifetime_funded, lifetime_paid FROM family_yield_pool WHERE id=1')).rows[0];
  return { balance: num(r?.balance), funded: num(r?.lifetime_funded), paid: num(r?.lifetime_paid) };
}

// The distribution. Runs on the 12h worker tick. Ranks by the SEASONAL standing formula the chamber
// already uses (the econ-pass fix that made seats re-contestable), pays the top SEATS families a
// descending-weighted share, and skips a family that has dissolved between the read and the write —
// its share simply stays in the pool rather than leaking.
export async function payFamilyYield(pool: DbPool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // LOCK ORDER (red-team F1). Rank UNLOCKED, then lock the payee GANGS in a stable id order, and
    // only THEN the pool singleton — the codebase's global order (characters → accounts → gangs →
    // singletons), and specifically the order runBuyback already takes: it holds gang locks and then
    // writes family_yield_pool once FUND_BPS > 0. Locking the pool first (as this did) is an AB-BA
    // deadlock against the buyback — and one ARMED BY THE MIGRATION ITSELF, since it only becomes
    // reachable the moment the founder raises the very dial the design says to raise.
    // THE LEVY (Commission decree). It used to redirect the 12h buyback's FAMILY SPLIT from the
    // top-25-by-standing formula to the SEATED CHAMBER. That split retired with the AMM (there is
    // no $OMR being bought any more), which would have left a shipped decree doing nothing at all —
    // so it redirects THIS instead, which is the same prize by a different route: while the decree
    // is in force the family yield pays the chamber, in seat order, rather than the standing board.
    // A pure REDIRECT — same pool, same amount, same §10.4 posture; only WHO collects changes.
    const levy = (await activeDecree(client))?.id === 'the_levy';
    const chamber = levy ? await seatedGangs(client) : [];
    const ranked = (levy && chamber.length
      ? chamber.slice(0, FAMILY_YIELD.SEATS).map((g: DomainValue) => ({ id: g.id, name: g.name, standing: 1 }))
      // NPC FAMILIES excluded, explicitly: this is a §10.4 $OMR TRANSFER into `gangs.omr_reserve`,
      // and a resident-run family drawing it would move real player-funded value into a reserve
      // nobody can ever spend from — not a leak (the bucket is inside omrBuckets, so conservation
      // still holds) but a permanent sink wearing a payout's clothes, and a smaller pot for every
      // real family. The `standing > 0` filter below already excludes them today; the flag is what
      // survives a later step that gives them standing.
      : (await client.query(
        `SELECT id, name, (COALESCE(season_tribute,0) + 10000 * COALESCE(season_wars,0)) AS standing
           FROM gangs WHERE NOT npc_flag ORDER BY standing DESC, id ASC LIMIT $1`, [FAMILY_YIELD.SEATS])).rows)
      .filter((g: DomainValue) => num(g.standing) > 0);
    if (!ranked.length) { await client.query('ROLLBACK'); return { paid: 0, families: [] }; }

    // Weights come from RANK across the whole ranked set, so a family that dissolves between the read
    // and the lock simply drops out and its share stays in the pot rather than being redistributed.
    // Sorted with the codepoint comparator the rest of the tree uses (`.sort()` / `a.id < b.id`), NOT
    // localeCompare: for canonical UUIDs the two agree, but two lock paths ordering the same rows by
    // different comparators is how a deadlock hides, so there is one comparator.
    const live: DomainValue[] = [];
    for (const g of [...ranked].sort((a: DomainValue, b: DomainValue) => (a.id < b.id ? -1 : 1)))
      if ((await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [g.id])).rows[0]) live.push(g.id);
    if (!live.length) { await client.query('ROLLBACK'); return { paid: 0, families: [] }; }

    // now the singleton, LAST
    const p = (await client.query('SELECT balance FROM family_yield_pool WHERE id=1 FOR UPDATE')).rows[0];
    const bal = num(p?.balance);
    if (bal < FAMILY_YIELD.MIN_PAYOUT) { await client.query('ROLLBACK'); return { paid: 0, families: [] }; }

    const total = ranked.reduce((a: DomainValue, _: DomainValue, i: DomainValue) => a + (FAMILY_YIELD.WEIGHTS[i] ?? 1), 0);
    const out: DomainValue[] = [];
    // Payouts are whole cents, but the locked NUMERIC pot can contain six-decimal
    // window cuts or older higher-scale dust. Floor ONLY its spendable cents;
    // SQL below retains every unspent digit in the original balance.
    const backing = decimalParts(p.balance);
    const backedCents = backing.scale <= 2
      ? backing.coefficient * 10n ** BigInt(2 - backing.scale)
      : backing.coefficient / 10n ** BigInt(backing.scale - 2);
    const centsText = (cents: DomainValue) => `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
    let paidCents = 0n;
    // pay in RANK order (the locks are already held, so order here is free) — the head seat gets its
    // full share and the tail seat absorbs any rounding
    for (let i = 0; i < ranked.length; i++) {
      const g = ranked[i];
      if (!live.includes(g.id)) continue;      // dissolved under the lock — share stays in the pot
      // Preserve the authored nearest-cent rank quota, but never round remaining
      // backing UP: 0.3095 cannot fund a 0.31 payout (RC1-FAMILY-YIELD-01).
      const quotaCents = BigInt(Math.round(bal * (FAMILY_YIELD.WEIGHTS[i] ?? 1) / total * 100));
      const remainingCents = backedCents - paidCents;
      const shareCents = quotaCents < remainingCents ? quotaCents : remainingCents;
      const share = Number(shareCents) / 100;
      if (share < FAMILY_YIELD.MIN_PAYOUT) continue;
      const exactShare = centsText(shareCents);
      await client.query('UPDATE gangs SET omr_reserve = omr_reserve + $2 WHERE id=$1', [g.id, exactShare]);
      // the headless-ledger convention (emission.js): a JS-generated id, because pg-mem has no
      // gen_random_uuid(). NULL character_id + the gang as counterparty — the `gang:contract` shape.
      await client.query(
        'INSERT INTO transactions (id, character_id, account_id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [crypto.randomUUID(), null, null, 'omr', exactShare, 'yield:family', g.id]);
      paidCents += shareCents;
      out.push({ gang: g.id, name: g.name, share, rank: i + 1 });
    }
    const paid = Number(paidCents) / 100;
    if (paid > 0) {
      await client.query(
        'UPDATE family_yield_pool SET balance = balance - $1, lifetime_paid = lifetime_paid + $1 WHERE id=1', [centsText(paidCents)]);
    }
    await client.query('COMMIT');
    return { paid, families: out };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}

// The public board — who is drawing the yield, and what the pot holds.
export async function yieldBoard(db: Queryable) {
  const p = await familyYieldPool(db);
  const top = (await db.query(
    `SELECT id, name, tag, omr_reserve, (COALESCE(season_tribute,0) + 10000 * COALESCE(season_wars,0)) AS standing
       FROM gangs WHERE NOT npc_flag ORDER BY standing DESC, id ASC LIMIT $1`, [FAMILY_YIELD.SEATS])).rows;
  const weights = top.map((_: DomainValue, i: DomainValue) => FAMILY_YIELD.WEIGHTS[i] ?? 1);
  const total = weights.reduce((a: DomainValue, b: DomainValue) => a + b, 0) || 1;
  return {
    pool: round2(p.balance), lifetimePaid: round2(p.paid), seats: FAMILY_YIELD.SEATS,
    // where the pot comes from — a share of every redemption at the window (re-homed 2026-07-29)
    fundBps: FAMILY_YIELD.FUND_BPS,
    families: top.map((g: DomainValue, i: DomainValue) => ({
      rank: i + 1, name: g.name, tag: g.tag, standing: num(g.standing),
      shareBps: Math.round(weights[i] / total * 10000),
      nextPayout: round2(p.balance * weights[i] / total),
      reserve: round2(num(g.omr_reserve)),
    })),
    note: `The top ${FAMILY_YIELD.SEATS} families by this season's standing split the yield — funded by `
      + `${FAMILY_YIELD.FUND_BPS / 100}% of every redemption at the window. Seats re-contest every season.`,
  };
}

// ── the real-value invariant ─────────────────────────────────────────────────────────────────────
// The cash side of the window is a FAUCET, so it needs its own proof that it is a redistribution
// rather than inflation: it can never have paid out more than was moved into it. Same shape as
// runVigInvariants — checked on demand and by the worker, separate from the §10.4 sweep.
export async function runExchangeInvariants(pool: DbPool) {
  const ex = await exchangePool(pool);
  const rawFamily = (await pool.query('SELECT balance, lifetime_funded, lifetime_paid FROM family_yield_pool WHERE id=1')).rows[0]
    || { balance: '0', lifetime_funded: '0', lifetime_paid: '0' };
  const fy = { balance: num(rawFamily.balance), funded: num(rawFamily.lifetime_funded), paid: num(rawFamily.lifetime_paid) };
  // The Family pot is NUMERIC. Compare its actual stored precision: tolerating a
  // cent in backing and 0.001 in negativity hid the reproduced 0.0005 overpay.
  const parts = [rawFamily.balance, rawFamily.lifetime_funded, rawFamily.lifetime_paid].map(decimalParts);
  const scale = Math.max(0, ...parts.map((part: DomainValue) => part.scale));
  const [familyBalance, familyFunded, familyPaid] = parts.map((part: DomainValue) => part.coefficient * 10n ** BigInt(scale - part.scale));
  const familyStored = { balance: String(rawFamily.balance), funded: String(rawFamily.lifetime_funded), paid: String(rawFamily.lifetime_paid) };
  const checks = [
    { name: 'exchange pool backed', lhs: ex.paid, rhs: ex.funded, ok: ex.paid <= ex.funded + 0.01,
      note: 'cash paid out of the redemption window <= cash funded into it' },
    { name: 'exchange pool balance', lhs: round2(ex.balance), rhs: round2(ex.funded - ex.paid),
      ok: Math.abs(ex.balance - (ex.funded - ex.paid)) < 0.01,
      note: 'balance == funded - paid' },
    { name: 'family yield backed', lhs: fy.paid, rhs: fy.funded, ok: familyPaid <= familyFunded, stored: familyStored,
      note: '$OMR paid to families <= $OMR funded into the pot' },
    // Backing alone does not prove the exact stored balance identity or catch a
    // negative pot independently. Neither check rounds away historical dust.
    { name: 'family yield balance', lhs: round2(fy.balance), rhs: round2(fy.funded - fy.paid),
      ok: familyBalance === familyFunded - familyPaid && familyBalance >= 0n, stored: familyStored,
      note: 'balance == funded - paid, and never negative' },
  ];
  return { ok: checks.every((c: DomainValue) => c.ok), checks };
}
