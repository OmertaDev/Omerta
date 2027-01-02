import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE GAMBLING DEN — player-vs-house games at the Neon Mile (design: omerta-gambling-den-design.md).
import crypto from 'node:crypto';
import { recordEventResult } from './events.ts';
import { fairSummary } from './fairness.ts';
import { GameError, bus, npcTier, bumpStanding, bumpMastery, masteryFx, gainRespect, ledger, notify, rngLog } from './game.ts';
import { takeBoundedAccountDailyClaim } from './accountdaily.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { neonSpeakeasyCompOf, recordNeonDenPatronage } from './speakeasy.ts';
import { assertNoPendingTruceOffer, sleepWindowActive } from './social/shared.ts';
import { CASINO, UNDERWORLD, MASTERY, POPULATION, numbersDrawOf, dayOf, weekOf, levelOf, hash01, MARKET_SEED, ACCESS_STAKE, jailed, hospitalized, safeHoused, witproActive, usd, districtName, energyCapOf, assetEnergyCap, ladderFx } from './rules.ts';

const d6 = () => 1 + Math.floor(Math.random() * 6);
const rand = (a: DomainValue, b: DomainValue) => a + Math.floor(Math.random() * (b - a + 1)); // inclusive (the stable.js form-roll)
const drawCard = () => 1 + Math.floor(Math.random() * 13);
const parseCards = (s: DomainValue) => (s ? String(s).split(',').map(Number) : []);
function handValue(cards: DomainValue) {
  let total = 0, aces = 0;
  for (const c of cards) { const v = c >= 10 ? 10 : c; if (c === 1) { aces++; total += 11; } else total += v; }
  while (total > 21 && aces > 0) { total -= 10; aces--; } // an ace drops 11→1 to dodge a bust
  return { total, soft: aces > 0 };
}

function parseStrictInt(raw: unknown, code: string, msg: string): number {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw)) return raw;
    throw new GameError(code, msg);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  throw new GameError(code, msg);
}

// ── the house's book (econ pass — the mint-on-top fix) ──
async function bumpProfit(client: PoolClientLike, delta: DomainValue) {
  if (delta) await client.query('UPDATE den_volume SET profit = profit + $1 WHERE id=1', [delta]);
}
async function openLiability(client: PoolClientLike) {
  const today = dayOf();
  const thisWeek = weekOf();
  let total = 0;

  // 1) Numbers tickets: only living characters; matured tickets reserve exact winning/near payout (0 for losers).
  const numRows = (await client.query(
    'SELECT t.day, t.pick, t.stake FROM numbers_tickets t JOIN characters c ON c.id = t.character_id AND c.alive',
  )).rows;
  for (const t of numRows) {
    const stake = Number(t.stake || 0);
    const d = Number(t.day);
    if (d >= today) {
      total += stake * CASINO.NUMBERS_PAYOUT;
    } else {
      const drawn = numbersDrawOf(d);
      const pick = Number(t.pick);
      if (pick === drawn) {
        total += stake * CASINO.NUMBERS_PAYOUT;
      } else {
        const rawDist = Math.abs(pick - drawn);
        if (Math.min(rawDist, 1000 - rawDist) <= CASINO.NUMBERS_NEAR_BAND) {
          total += stake * CASINO.NUMBERS_NEAR_MULT;
        }
      }
    }
  }

  // 2) Weekly fight bets: only living characters; matured weeks reserve exact winning payout (0 for losers).
  const fightRows = (await client.query(
    'SELECT f.week, f.side, f.stake FROM fight_bets f JOIN characters c ON c.id = f.character_id AND c.alive',
  )).rows;
  const fightResCache = new Map<number, { winner: string }>();
  for (const f of fightRows) {
    const stake = Number(f.stake || 0);
    const w = Number(f.week);
    if (w >= thisWeek) {
      total += Math.ceil(stake * CASINO.FIGHT_DOG_PAYS);
    } else {
      let res = fightResCache.get(w);
      if (!res) {
        res = await fightResultOf(client, w);
        fightResCache.set(w, res);
      }
      if (f.side === res.winner) {
        const pays = res.winner === 'a' ? CASINO.FIGHT_FAV_PAYS : CASINO.FIGHT_DOG_PAYS;
        total += Math.floor(stake * pays);
      }
    }
  }

  // 3) Open blackjack hands: only living characters.
  const bjRows = (await client.query(
    'SELECT b.bet, b.dbl FROM blackjack_hands b JOIN characters c ON c.id = b.character_id AND c.alive',
  )).rows;
  for (const r of bjRows) {
    total += Number(r.bet || 0) * (r.dbl ? 2 : 1) * 2;
  }

  // 4) Daily track bets: only living characters; matured days reserve exact win/scratch payout (0 for losers).
  const trackRows = (await client.query(
    'SELECT t.day, t.race, t.runner, t.stake, t.odds, t.bet_racer_id FROM track_bets t JOIN characters c ON c.id = t.character_id AND c.alive',
  )).rows;
  const trackCache = new Map<string, { entries: DomainValue[]; field: DomainValue; winner: number }>();
  for (const t of trackRows) {
    const stake = Number(t.stake || 0);
    const d = Number(t.day);
    if (d >= today) {
      total += Math.ceil(stake * CASINO.TRACK.MAX_ODDS);
    } else {
      const key = `${t.race}:${d}`;
      let cached = trackCache.get(key);
      if (!cached) {
        const entries = await entriesFor(client, t.race, d);
        const field = trackFieldOf(t.race, d, entries);
        const winner = field && field.length ? trackWinnerOf(t.race, d, entries) : -1;
        cached = { entries, field, winner };
        trackCache.set(key, cached);
      }
      const { entries, field, winner } = cached;
      if (!field || !field.length) {
        total += stake;
        continue;
      }
      const cur = field[Number(t.runner)];
      const backed = t.bet_racer_id || null;
      const nowAt = cur ? (cur.racerId || null) : null;
      if (backed !== nowAt) {
        total += stake;
        continue;
      }
      if (Number(t.runner) === winner) {
        const closingOdds = cur ? Number(cur.odds) : Number(t.odds);
        const lockedOdds = t.odds != null ? Number(t.odds) : closingOdds;
        const odds = entries.length > 0 ? Math.min(lockedOdds, closingOdds) : lockedOdds;
        total += Math.floor(stake * odds);
      }
    }
  }

  return total;
}

export async function sweepExpiredCasinoTickets(
  pool: DbPool,
  opts: { maxAgeDays?: number; maxAgeWeeks?: number } = {},
) {
  const maxAgeDays = Math.max(1, Math.floor(Number(opts.maxAgeDays ?? 14)));
  const maxAgeWeeks = Math.max(1, Math.floor(Number(opts.maxAgeWeeks ?? 4)));
  const dayCutoff = dayOf() - maxAgeDays;
  const weekCutoff = weekOf() - maxAgeWeeks;
  const deadNumbers = (await pool.query(
    'DELETE FROM numbers_tickets t WHERE NOT EXISTS (SELECT 1 FROM characters c WHERE c.id = t.character_id AND c.alive) OR t.day < $1',
    [dayCutoff],
  )).rowCount || 0;
  const deadFights = (await pool.query(
    'DELETE FROM fight_bets f WHERE NOT EXISTS (SELECT 1 FROM characters c WHERE c.id = f.character_id AND c.alive) OR f.week < $1',
    [weekCutoff],
  )).rowCount || 0;
  const deadTrack = (await pool.query(
    'DELETE FROM track_bets t WHERE NOT EXISTS (SELECT 1 FROM characters c WHERE c.id = t.character_id AND c.alive) OR t.day < $1',
    [dayCutoff],
  )).rowCount || 0;
  const deadBlackjack = (await pool.query(
    'DELETE FROM blackjack_hands b WHERE NOT EXISTS (SELECT 1 FROM characters c WHERE c.id = b.character_id AND c.alive)',
  )).rowCount || 0;
  return { numbers: deadNumbers, fights: deadFights, track: deadTrack, blackjack: deadBlackjack };
}
export async function denAvailable(client: PoolClientLike) {
  const dv = (await client.query('SELECT profit, distributed, jackpot FROM den_volume WHERE id=1 FOR UPDATE')).rows[0];
  return Math.floor(Number(dv.profit) - Number(dv.distributed) - Number(dv.jackpot) - (await openLiability(client)));
}
export async function denDistribute(client: PoolClientLike, amt: DomainValue) {
  if (amt > 0) await client.query('UPDATE den_volume SET distributed = distributed + $1 WHERE id=1', [amt]);
}
async function takeHouse(client: PoolClientLike, h: ActionContext, tax: DomainValue, stake = 0) { // PvE street cut — profit-capped, ledgered
  const rawAvail = Math.max(0, await denAvailable(client));
  if (rawAvail <= 0) return;
  // When players own casino fronts, reserve 40% of realized den profit for owner rakeback instead of starving it at $0.
  const hasCasinoOwners = Boolean((await client.query(
    "SELECT 1 FROM businesses b JOIN characters c ON c.id = b.character_id AND c.alive WHERE b.kind='casino' LIMIT 1",
  )).rows[0]);
  const houseCap = hasCasinoOwners ? Math.floor(rawAvail * 0.60) : rawAvail;
  const taxCap = hasCasinoOwners ? Math.floor(rawAvail * 0.40) : rawAvail;
  const pay = Math.min(tax, taxCap, houseCap);
  if (pay > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [pay]);
    await denDistribute(client, pay);
    await h.ledger(client, { currency: 'cash', amount: -pay, reason: 'casino:take' });
  }
  if (stake > 0 && CASINO.JACKPOT_BPS > 0) {
    const remBudget = Math.max(0, houseCap - pay);
    const feed = Math.min(Math.floor(stake * CASINO.JACKPOT_BPS / 10000), remBudget, Math.max(0, await denAvailable(client)));
    if (feed > 0) await client.query('UPDATE den_volume SET jackpot = jackpot + $1 WHERE id=1', [feed]);
  }
}
async function bumpVolume(client: PoolClientLike, amt: DomainValue) {
  await client.query('UPDATE den_volume SET total = total + $1 WHERE id=1', [amt]);
}

function assertAtDen(ch: CharacterRecord, action = 'play the den') {
  if (jailed(ch)) throw new GameError('jailed', `No ${action} from lockup.`);
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape for the den — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) {
    throw new GameError('district', `The den runs on ${districtName(CASINO.DISTRICT)} — the cage is where the lights are.`, { district: CASINO.DISTRICT });
  }
}

export async function collusionReasonBetween(
  client: Queryable,
  a: { characterId?: DomainValue; accountId?: DomainValue; gangId?: DomainValue; crewId?: DomainValue },
  b: { characterId?: DomainValue; accountId?: DomainValue; gangId?: DomainValue; crewId?: DomainValue },
): Promise<'family' | 'crew' | 'spouse' | null> {
  if (a.gangId && b.gangId && String(a.gangId) === String(b.gangId)) {
    return 'family';
  }
  if ((a.gangId === undefined || b.gangId === undefined) && a.characterId && b.characterId) {
    const gRows = (await client.query(
      'SELECT character_id, gang_id FROM gang_members WHERE character_id IN ($1, $2)',
      [String(a.characterId), String(b.characterId)],
    )).rows;
    const ga = gRows.find((r: DomainRow) => String(r.character_id) === String(a.characterId))?.gang_id || null;
    const gb = gRows.find((r: DomainRow) => String(r.character_id) === String(b.characterId))?.gang_id || null;
    if (ga && gb && String(ga) === String(gb)) return 'family';
  }
  if (a.crewId && b.crewId && String(a.crewId) === String(b.crewId)) {
    return 'crew';
  }
  if (a.accountId && b.accountId) {
    const sameCrew = (await client.query(
      `SELECT 1 FROM crew_members cm1
         JOIN crew_members cm2 ON cm2.crew_id = cm1.crew_id
        WHERE cm1.account_id=$1 AND cm2.account_id=$2
        LIMIT 1`,
      [String(a.accountId), String(b.accountId)],
    )).rows[0];
    if (sameCrew) return 'crew';
    const married = (await client.query(
      `SELECT 1 FROM dynasty_marriages
        WHERE accepted AND ((account_a=$1 AND account_b=$2) OR (account_a=$2 AND account_b=$1))
        LIMIT 1`,
      [String(a.accountId), String(b.accountId)],
    )).rows[0];
    if (married) return 'spouse';
  }
  return null;
}

export async function assertNotColludingPair(
  client: Queryable,
  ch: CharacterRecord,
  counterparty: CharacterRecord,
  h: ActionContext,
  msgs: { family?: string; crew?: string; spouse?: string } = {},
): Promise<void> {
  const reason = await collusionReasonBetween(
    client,
    { characterId: ch.id, accountId: ch.account_id, gangId: h.owned?.gangId, crewId: h.owned?.crewId },
    { characterId: counterparty.id, accountId: counterparty.account_id, gangId: h.victimOwned?.gangId, crewId: h.victimOwned?.crewId },
  );
  if (reason === 'family') {
    throw new GameError('family', msgs.family || "They're family — no family action in the back room.");
  }
  if (reason === 'crew') {
    throw new GameError('crew', msgs.crew || "They're in your crew — no crew action in the back room.");
  }
  if (reason === 'spouse') {
    throw new GameError('spouse', msgs.spouse || 'Married spouses cannot wager against each other.');
  }
}

function gateBet(ch: CharacterRecord, amount: DomainValue, min: DomainValue, max: DomainValue, roomTerms?: DomainValue) {
  if (jailed(ch)) throw new GameError('jailed', 'No dice in lockup — yet.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape for the den — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) throw new GameError('district', `The den runs on ${districtName(CASINO.DISTRICT)} — the games are where the lights are.`, { district: CASINO.DISTRICT });
  const amt = Math.floor(Number(amount));
  if (!(amt >= min)) throw new GameError('min', `Table minimum is ${usd(min)}.`);
  if (amt > max) throw new GameError('max', `Table maximum is ${usd(max)} — the house knows variance.${roomTerms?.text || ''}`, roomTerms?.data);
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not that much in pocket.');
  return amt;
}

const VELVET_PASS_COST = 1_000_000;
const VELVET_PASS_MS = 7 * 86400 * 1000;
const velvetPassCache = new Map<string, number>();

export async function hasVelvetPass(db: Queryable, accountId: DomainValue): Promise<boolean> {
  if (!accountId) return false;
  const row = (await db.query('SELECT expires_at FROM casino_velvet_passes WHERE account_id=$1', [String(accountId)])).rows[0];
  const expMs = row?.expires_at ? new Date(row.expires_at).getTime() : 0;
  const active = expMs > Date.now();
  if (active) velvetPassCache.set(String(accountId), expMs);
  else velvetPassCache.delete(String(accountId));
  return active;
}

export async function buyVelvetRopePass(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No buying into the Velvet Rope room from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape for the Velvet Rope room — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (Number(ch.cash) < VELVET_PASS_COST) {
    throw new GameError('cash', `A 7-day Velvet Rope VIP pass runs ${usd(VELVET_PASS_COST)}.`);
  }
  const cur = (await client.query(
    'SELECT expires_at FROM casino_velvet_passes WHERE account_id=$1 FOR UPDATE',
    [ch.account_id],
  )).rows[0];
  const baseMs = cur?.expires_at ? Math.max(Date.now(), new Date(cur.expires_at).getTime()) : Date.now();
  const expiresAt = new Date(baseMs + VELVET_PASS_MS);
  ch.cash = Number(ch.cash) - VELVET_PASS_COST;
  await client.query(
    `INSERT INTO casino_velvet_passes (account_id, expires_at, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (account_id) DO UPDATE SET expires_at = EXCLUDED.expires_at, updated_at = now()`,
    [ch.account_id, expiresAt],
  );
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -VELVET_PASS_COST, reason: 'casino:velvet' });
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(VELVET_PASS_COST * 0.5)]);
  return {
    ok: true,
    op: 'casino_velvet',
    active: true,
    cost: VELVET_PASS_COST,
    expiresAt: expiresAt.toISOString(),
    expiresSeconds: Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 1000)),
  };
}

// ── STREET CRAPS: the pass line, one call per round ──
function tableMax(ch: CharacterRecord, h: ActionContext, velvetActive = false) {
  const seat = levelOf(Number(ch.respect)) >= CASINO.HIGH_LVL || npcTier(h, 'madame') >= 2;
  const staked = velvetActive || Number(h?.acct?.staked || 0) >= ACCESS_STAKE.HIGH_OMR;
  return Math.floor((seat && staked ? CASINO.HIGH_MAX : CASINO.MAX_BET) * masteryFx(h, 'gambling'));
}
function highRoomTerms(ch: CharacterRecord, h: ActionContext, velvetActive = false) {
  const seat = levelOf(Number(ch.respect)) >= CASINO.HIGH_LVL || npcTier(h, 'madame') >= 2;
  const have = Math.floor(Number(h?.acct?.staked || 0));
  const staked = velvetActive || have >= ACCESS_STAKE.HIGH_OMR;
  if (seat && staked) return null;
  return {
    text: seat
      ? ` The high-stakes room takes ${ACCESS_STAKE.HIGH_OMR} $OMR STAKED (or a Velvet Rope VIP pass) — you hold ${have}.`
      : ` The high-stakes room seats level ${CASINO.HIGH_LVL}+ (or the Madame's velvet rope)${staked ? '' : `, holding ${ACCESS_STAKE.HIGH_OMR} $OMR staked`}.`,
    data: { needStaked: ACCESS_STAKE.HIGH_OMR, haveStaked: have, seat, staked },
  };
}

export async function playDice(ch: CharacterRecord, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  const velvetActive = await hasVelvetPass(client, ch.account_id);
  const max = tableMax(ch, h, velvetActive);
  const amt = gateBet(ch, amount, CASINO.MIN_BET, max, highRoomTerms(ch, h, velvetActive));
  if (npcTier(h, 'madame') < 1) {
    if (Number(ch.nerve) < CASINO.DICE_NERVE) throw new GameError('nerve', 'Even dice take nerve.');
    ch.nerve = Number(ch.nerve) - CASINO.DICE_NERVE;
  }

  const rolls: DomainValue[] = [];
  const roll = () => { const r = d6() + d6(); rolls.push(r); return r; };
  let win: DomainValue;
  const first = roll();
  if (first === 7 || first === 11) win = true;
  else if (first === 2 || first === 3 || first === 12) win = false;
  else {
    const point = first;
    for (;;) {
      const r = roll();
      if (r === point) { win = true; break; }
      if (r === 7) { win = false; break; }
    }
  }

  const tax = Math.ceil(amt * 0.01);
  ch.cash = Number(ch.cash) - amt;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'casino:bet:dice' });
  await bumpProfit(client, amt);        // the stake enters the house's book…
  if (win) {
    const payout = amt * 2; // stake back + 1:1
    ch.cash = Number(ch.cash) + payout;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: payout, reason: 'casino:win:dice' });
    await bumpProfit(client, -payout); // …the round's payout is booked…
  }
  await takeHouse(client, h, tax, amt);  // the street is tipped only from realized (post-payout) profit
  await bumpVolume(client, amt);
  await bumpStanding(client, h, ch, 'madame', 1, { action: 'dice' }); // action on her floor is business
  if (amt >= MASTERY.GAMBLER_MIN_STAKE) await bumpMastery(client, h, ch, 'gambling', 'dice'); // the den floor — no min-bet XP farm
  let speakeasyComp: { clubName: string | null; energyGained: number } | null = null;
  if (amt >= MASTERY.GAMBLER_MIN_STAKE) {
    const compInfo = await neonSpeakeasyCompOf(client).catch(() => ({ active: false, energyComp: 0 }));
    if (compInfo.active && compInfo.energyComp > 0) {
      const lvlNow = levelOf(Number(ch.respect || 0));
      const maxE = energyCapOf(lvlNow, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h.acct, 'energy'));
      const beforeE = Number(ch.energy || 0);
      if (beforeE < maxE) {
        const compClaim = await takeBoundedAccountDailyClaim(client, ch.account_id, dayOf(), 'den_speakeasy_comp', `d:${crypto.randomUUID().slice(0, 8)}`, 10);
        if (compClaim) {
          const pat = await recordNeonDenPatronage(client).catch(() => ({ active: false, clubName: null, ownerName: null, energyComp: 0 }));
          if (pat.active && pat.energyComp > 0) {
            const afterE = Math.max(beforeE, Math.min(maxE, beforeE + pat.energyComp));
            ch.energy = afterE;
            speakeasyComp = { clubName: pat.clubName, energyGained: Math.max(0, afterE - beforeE) };
          }
        }
      }
    }
  }
  let repGained = 0;
  if (win && amt >= MASTERY.GAMBLER_MIN_STAKE) {
    const slotOk = await takeBoundedAccountDailyClaim(client, ch.account_id, dayOf(), 'casino_rep', `d:${crypto.randomUUID().slice(0, 8)}`, 10);
    if (slotOk) {
      repGained = Math.min(15, Math.max(2, Math.floor(amt / 10000) + 2));
      gainRespect(h, ch, repGained);
    }
  }
  await h.rngLog(client, ch.id, 'casino:dice', rolls[0], `${win ? 'win' : 'loss'} $${amt} [${rolls.join(',')}]`);
  await h.track(client, ch.account_id, 'casino', { game: 'dice', amt, win, rolls: rolls.length });
  if (amt >= CASINO.HIGH_FEED) bus.emit('streets', { type: 'highroller', who: ch.name, amount: amt, win }); // whale theater
  return { ok: true, game: 'dice', bet: amt, rolls, point: ![7, 11, 2, 3, 12].includes(rolls[0]) ? rolls[0] : null,
    win, net: win ? amt : -amt, ...(repGained > 0 ? { repGained } : {}), ...(speakeasyComp ? { speakeasyComp } : {}) };
}

function parseOptionalLimit(limit: DomainValue): number | null {
  if (limit == null) return null;
  if (typeof limit === 'boolean' || typeof limit === 'object') return Number.NaN;
  if (typeof limit === 'string' && !limit.trim()) return Number.NaN;
  const n = Number(limit);
  if (!Number.isFinite(n)) return Number.NaN;
  return n === 0 ? null : Math.floor(n);
}

// ── BACK-ROOM DICE (PvP, runs under withTwoCharacters) ──
export async function setFadeLimit(ch: CharacterRecord, limit: DomainValue, client?: Queryable) {
  if (jailed(ch)) throw new GameError('jailed', 'No hosting back-room dice from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to fade action — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const velvetActive = client
    ? await hasVelvetPass(client, ch.account_id)
    : (velvetPassCache.get(String(ch.account_id)) || 0) > Date.now();
  const maxCap = velvetActive ? CASINO.HIGH_MAX : CASINO.MAX_BET;
  const v = parseOptionalLimit(limit);
  if (v != null && !(v >= CASINO.MIN_BET && v <= maxCap))
    throw new GameError('limit', `Fade limits run ${usd(CASINO.MIN_BET)}–${usd(maxCap)} (0 clears).`);
  ch.fade_limit = v;
  return { ok: true, fadeLimit: v };
}

const HOUSE_FADE_CAP = 2500;

export async function pvpDice(ch: CharacterRecord, fader: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No dice in lockup — yet.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape for the back room — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) throw new GameError('district', `The back room is on ${districtName(CASINO.DISTRICT)}.`, { district: CASINO.DISTRICT });
  const houseStandin = !fader;
  if (!houseStandin && fader.id === ch.id) throw new GameError('self', "You can't fade your own action."); // defense-in-depth: withTwoCharacters already throws self (one alive char/account) — explicit like every sibling
  if (!houseStandin) await assertNotColludingPair(client, ch, fader as CharacterRecord, h);
  const rawLimit = houseStandin ? HOUSE_FADE_CAP : (fader.fade_limit != null ? Math.floor(Number(fader.fade_limit)) : 0);
  const hostCap = houseStandin
    ? HOUSE_FADE_CAP
    : ((await hasVelvetPass(client, fader.account_id)) ? CASINO.HIGH_MAX : CASINO.MAX_BET);
  const limit = Math.min(rawLimit, hostCap);
  if (!(limit > 0)) throw new GameError('not_fading', "They're not taking action.");
  if (!houseStandin && (jailed(fader) || hospitalized(fader) || safeHoused(fader) || witproActive(fader) || fader.loc !== CASINO.DISTRICT))
    throw new GameError('unavailable', "They're not at the den right now.");
  if (!houseStandin && sleepWindowActive(fader, h.victimAcct))
    throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  const amt = Math.floor(Number(amount));
  if (!(amt >= CASINO.MIN_BET)) throw new GameError('min', `Table minimum is ${usd(CASINO.MIN_BET)}.`);
  if (amt > limit) throw new GameError('limit', `They'll only fade up to ${usd(limit)}.`);
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not that much in pocket.');
  if (!houseStandin && Number(fader.cash) < amt) throw new GameError('their_cash', "They can't cover it right now.");
  if (npcTier(h, 'madame') < 1) {
    if (Number(ch.nerve) < CASINO.DICE_NERVE) throw new GameError('nerve', 'Even dice take nerve.');
    ch.nerve = Number(ch.nerve) - CASINO.DICE_NERVE;
  }

  let mine: DomainValue, theirs: DomainValue;
  do { mine = d6() + d6(); theirs = d6() + d6(); } while (mine === theirs); // ties reroll — fair 50/50
  const win = mine > theirs;
  const pot = amt * 2;
  const rake = Math.ceil(pot * CASINO.PVP_RAKE_BPS / 10000);
  if (houseStandin) {
    ch.cash = Number(ch.cash) - amt;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'casino:bet:dice' });
    await bumpProfit(client, amt);
    if (win) {
      const payout = pot - rake;
      ch.cash = Number(ch.cash) + payout;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: payout, reason: 'casino:win:dice' });
      await bumpProfit(client, -payout);
    }
    await takeHouse(client, h, Math.floor(rake / 2), amt);
    await bumpVolume(client, amt);
    if (win) await h.bumpDaily(client, ch.id, 'dice');
    await bumpStanding(client, h, ch, 'madame', 2, { action: 'fade' });
    await h.rngLog(client, ch.id, 'casino:pvp:fade_house', mine, `${win ? 'win' : 'loss'} $${amt} (${mine} vs ${theirs})`);
    await h.track(client, ch.account_id, 'casino', { game: 'pvp', amt, win, houseStandin: true });
    return { ok: true, game: 'pvp', bet: amt, you: mine, them: theirs, win, rake, net: win ? amt - rake : -amt };
  }
  const winner = win ? ch : fader, loser = win ? fader : ch;
  loser.cash = Number(loser.cash) - amt;
  winner.cash = Number(winner.cash) + amt - rake; // their own stake never left; net +stake − rake
  await h.ledger(client, { characterId: loser.id, currency: 'cash', amount: -amt, reason: 'casino:pvp', counterparty: winner.id });
  await h.ledger(client, { characterId: winner.id, currency: 'cash', amount: amt - rake, reason: 'casino:pvp', counterparty: loser.id });
  await bumpVolume(client, pot);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(rake / 2)]);
  await h.bumpDaily(client, winner.id, 'dice');
  let repGained = 0;
  if (win && amt >= MASTERY.GAMBLER_MIN_STAKE) {
    const slotOk = await takeBoundedAccountDailyClaim(client, ch.account_id, dayOf(), 'casino_rep', `p:${crypto.randomUUID().slice(0, 8)}`, 10);
    if (slotOk) {
      repGained = Math.min(20, Math.max(4, Math.floor(amt / 8000) + 4));
      gainRespect(h, ch, repGained);
    }
  }
  await bumpStanding(client, h, ch, 'madame', 3, { action: 'fade' }); // back-room action is her favorite kind
  await h.rngLog(client, ch.id, `casino:pvp:${fader.id}`, mine, `${win ? 'win' : 'loss'} $${amt} (${mine} vs ${theirs})`);
  await h.notify(client, fader.id, 'backroom_dice', { from: ch.name, amount: amt, theyWon: !win });
  await h.track(client, ch.account_id, 'casino', { game: 'pvp', amt, win });
  if (pot >= CASINO.HIGH_FEED) bus.emit('streets', { type: 'highroller', who: `${ch.name} v ${fader.name}`, amount: pot, win });
  return { ok: true, game: 'pvp', bet: amt, you: mine, them: theirs, win, rake, net: win ? amt - rake : -amt, ...(repGained > 0 ? { repGained } : {}) };
}

// ── THE FIGHT (weekly bout): bet the book, or FIX it if your family runs the Neon Mile ──
const FIGHTERS = ['Sailor Sal', 'Kid Canvas', 'Iron Enzo', 'Gino the Bell', 'Two-Ton Tony', 'The Preacher'];
export function boutOf(week = weekOf()) {
  const i = Math.floor(hash01(`bout:${week}:${MARKET_SEED}`) * FIGHTERS.length);
  const j = (i + 1 + Math.floor(hash01(`bout2:${week}:${MARKET_SEED}`) * (FIGHTERS.length - 1))) % FIGHTERS.length;
  return { week, a: FIGHTERS[i], b: FIGHTERS[j], favPays: CASINO.FIGHT_FAV_PAYS, dogPays: CASINO.FIGHT_DOG_PAYS };
}
async function fightResultOf(client: PoolClientLike, week: DomainValue) {
  const fix = (await client.query('SELECT winner FROM fight_fixes WHERE week=$1', [week])).rows[0];
  if (fix) return { winner: fix.winner, fixed: true };
  return { winner: hash01(`fight:${week}:${MARKET_SEED}`) < CASINO.FIGHT_FAV_P ? 'a' : 'b', fixed: false };
}

export async function betFight(ch: CharacterRecord, side: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (levelOf(Number(ch.respect)) < CASINO.FIGHT_BET_MIN_LVL)
    throw new GameError('rookie', `The book doesn't take action from rookies — reach level ${CASINO.FIGHT_BET_MIN_LVL} first.`);
  // Weekly fixable fight stays capped at CASINO.FIGHT_MAX ($5k) even with Velvet Rope so fixed bouts stay strictly bounded.
  const amt = gateBet(ch, amount, CASINO.MIN_BET, CASINO.FIGHT_MAX);
  if (side !== 'a' && side !== 'b') throw new GameError('side', "Back 'a' (the favorite) or 'b' (the dog).");
  const week = weekOf();
  const existing = (await client.query('SELECT 1 FROM fight_bets WHERE character_id=$1 AND week=$2', [ch.id, week])).rows[0];
  if (existing) throw new GameError('bet', 'One bet a bout — the book knows your face.');
  await client.query('INSERT INTO fight_bets (character_id, week, side, stake) VALUES ($1,$2,$3,$4)', [ch.id, week, side, amt]);
  ch.cash = Number(ch.cash) - amt;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'casino:bet:fight' });
  await bumpProfit(client, amt); // the open bet's dog-odds exposure is held back by openLiability
  await takeHouse(client, h, Math.ceil(amt * 0.01), amt);
  await bumpVolume(client, amt);
  await bumpStanding(client, h, ch, 'madame', 2, { action: 'fight' }); // she holds the book
  await h.track(client, ch.account_id, 'casino', { game: 'fight', amt, side });
  return { ok: true, game: 'fight', ...boutOf(week), side, stake: amt };
}

export async function claimFight(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertAtDen(ch, 'claiming fight tickets');
  const now = weekOf();
  const bets = (await client.query('SELECT * FROM fight_bets WHERE character_id=$1 AND week < $2 FOR UPDATE', [ch.id, now])).rows;
  if (!bets.length) return { ok: true, settled: 0, won: 0 };
  let won = 0;
  const results: DomainValue[] = [];
  for (const b of bets) {
    const res = await fightResultOf(client, Number(b.week));
    const hit = b.side === res.winner;
    if (hit) {
      const pays = res.winner === 'a' ? CASINO.FIGHT_FAV_PAYS : CASINO.FIGHT_DOG_PAYS;
      const payout = Math.floor(Number(b.stake) * pays);
      won += payout;
      ch.cash = Number(ch.cash) + payout;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: payout, reason: 'casino:win:fight' });
      await bumpProfit(client, -payout);
    }
    const card = boutOf(Number(b.week));
    results.push({ week: Number(b.week), side: b.side, winner: res.winner, hit,
      winnerName: res.winner === 'a' ? card.a : card.b,
      pickName: b.side === 'a' ? card.a : card.b });
    await client.query('DELETE FROM fight_bets WHERE character_id=$1 AND week=$2', [ch.id, b.week]);
  }
  await h.track(client, ch.account_id, 'casino', { game: 'fight_claim', settled: bets.length, won });
  return { ok: true, settled: bets.length, won, results };
}

export async function fixFight(ch: CharacterRecord, winner: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No buying referees from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to buy a referee — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss buys a referee.');
  if (winner !== 'a' && winner !== 'b') throw new GameError('side', "Fix it for 'a' or 'b'.");
  const holder = (await client.query("SELECT holder_gang FROM districts WHERE id=$1", [CASINO.DISTRICT])).rows[0];
  if (!holder || holder.holder_gang !== h.owned.gangId)
    throw new GameError('turf', `The fix belongs to whoever runs the ${CASINO.DISTRICT}.`);
  const week = weekOf();
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  await assertNoPendingTruceOffer(client, h.owned.gangId);
  const gm = (await client.query('SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2', [h.owned.gangId, ch.id])).rows[0];
  if (!gm || (gm.role !== 'boss' && gm.role !== 'underboss'))
    throw new GameError('rank', 'Only the boss or underboss buys a referee.');
  const existing = (await client.query('SELECT 1 FROM fight_fixes WHERE week=$1', [week])).rows[0];
  if (existing) throw new GameError('fixed', "This bout's already been bought.");
  if (Number(g.treasury) < CASINO.FIGHT_FIX_COST)
    throw new GameError('treasury', `A referee costs ${usd(CASINO.FIGHT_FIX_COST)} from the treasury.`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, CASINO.FIGHT_FIX_COST]);
  try {
    await client.query('INSERT INTO fight_fixes (week, gang_id, winner) VALUES ($1,$2,$3)', [week, h.owned.gangId, winner]);
  } catch (e: DomainValue) {
    if (e?.code === '23505') throw new GameError('fixed', "This bout's already been bought.");
    throw e;
  }
  await h.ledger(client, { currency: 'cash', amount: -CASINO.FIGHT_FIX_COST, reason: 'casino:fix', counterparty: h.owned.gangId });
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - CASINO.FIGHT_FIX_COST;
  await bumpStanding(client, h, ch, 'madame', -UNDERWORLD.STEP5.FIX_LOSS);
  await h.track(client, ch.account_id, 'casino', { game: 'fix', week, winner });
  return { ok: true, week, winner, cost: CASINO.FIGHT_FIX_COST };
}

// ── THE TRACK: the dogs & the ponies — a daily race card, bet the field ──
const GREYHOUNDS = ['Grey Ghost', 'Blue Streak', 'Ol’ Rocket', 'Ash-Can Annie', 'Midnight Mick',
  'Lucky Paws', 'Iron Jaw', 'Sad-Eye Sam', 'Canal Kid', 'Dockyard Dot'];
const RACEHORSES = ['War Admiral', 'Sea Biscuit', 'Man o’ Sand', 'Dark Star', 'Native Dancer',
  'Whirlaway', 'Gallant Fox', 'Citation', 'Northern Bell', 'Silky Sullivan'];
const TRACK_RACES: DomainValue = { dogs: GREYHOUNDS, horses: RACEHORSES };
const trackPoolOf = (race: DomainValue) => (typeof race === 'string' && Object.prototype.hasOwnProperty.call(TRACK_RACES, race) ? TRACK_RACES[race] : null);

const trackWeight = (form: DomainValue) => 0.2 + Math.min(1, Math.max(0, Number(form)) / 75) * 1.8;
export function trackFieldOf(race: DomainValue, day = dayOf(), entries: DomainValue = []) {
  const pool = trackPoolOf(race);
  if (!pool) return null;
  const { FIELD, EDGE, MAX_ODDS } = CASINO.TRACK;
  const start = Math.floor(hash01(`track:${race}:${day}:${MARKET_SEED}`) * pool.length);
  const byPost: DomainRow = {};
  for (const e of entries) byPost[Number(e.post)] = e;
  const ws: DomainValue[] = [], meta: DomainValue[] = [];
  for (let k = 0; k < FIELD; k++) {
    const e = byPost[k];
    if (e) { ws.push(trackWeight(e.form)); meta.push({ name: e.racer_name, player: true, ownerId: e.character_id, racerId: e.racer_id }); }
    else { ws.push(0.2 + hash01(`trackw:${race}:${day}:${k}:${MARKET_SEED}`) * 1.8); meta.push({ name: pool[(start + k) % pool.length], player: false }); }
  }
  const wsum = ws.reduce((a: DomainValue, b: DomainValue) => a + b, 0);
  const runners: DomainValue[] = [];
  for (let k = 0; k < FIELD; k++) {
    const p = ws[k] / wsum;
    const odds = Math.min(MAX_ODDS, Math.max(1.1, Math.round((1 / p) * (1 - EDGE) * 100) / 100));
    runners.push({ post: k + 1, name: meta[k].name, odds, p, player: meta[k].player, ownerId: meta[k].ownerId, racerId: meta[k].racerId });
  }
  return runners;
}
function trackWinnerOf(race: DomainValue, day: DomainValue, entries: DomainValue = []) {
  const runners: DomainValue = trackFieldOf(race, day, entries);
  if (!runners || !runners.length) return -1;
  const r = hash01(`trackwin:${race}:${day}:${MARKET_SEED}`);
  let acc = 0;
  for (let k = 0; k < runners.length; k++) { acc += runners[k].p; if (r < acc) return k; }
  return runners.length - 1;
}
async function entriesFor(reader: DomainValue, race: DomainValue, day: DomainValue) {
  return (await reader.query('SELECT post, character_id, racer_id, racer_name, form FROM track_entries WHERE day=$1 AND race=$2', [day, race])).rows;
}
async function trackCard(reader: DomainValue, day = dayOf()) {
  const strip = (rs: DomainValue) => rs.map(({ post, name, odds, player }: DomainValue) => ({ post, name, odds, player: !!player }));
  return { day, dogs: strip(trackFieldOf('dogs', day, await entriesFor(reader, 'dogs', day))),
    horses: strip(trackFieldOf('horses', day, await entriesFor(reader, 'horses', day))) };
}

export async function betTrack(ch: CharacterRecord, race: DomainValue, runner: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!trackPoolOf(race)) throw new GameError('race', "Bet the 'dogs' or the 'horses'.");
  const amt = gateBet(ch, amount, CASINO.TRACK.MIN_BET, CASINO.TRACK.MAX_BET);
  const idx = Math.floor(Number(runner));
  const day = dayOf();
  const field: DomainValue = trackFieldOf(race, day, await entriesFor(client, race, day)); // the merged field (NPC + player entries)
  if (!(idx >= 0 && idx < field.length)) throw new GameError('runner', `Pick a runner index 0 through ${field.length - 1} (or post 1 through ${field.length}).`);
  const existing = (await client.query('SELECT 1 FROM track_bets WHERE character_id=$1 AND day=$2 AND race=$3', [ch.id, day, race])).rows[0];
  if (existing) throw new GameError('bet', 'One ticket a race — the window knows your face.');
  const pick = field[idx];
  await client.query('INSERT INTO track_bets (character_id, day, race, runner, stake, odds, bet_racer_id) VALUES ($1,$2,$3,$4,$5,$6,$7)', [ch.id, day, race, idx, amt, pick.odds, pick.racerId || null]);
  ch.cash = Number(ch.cash) - amt;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'casino:bet:track' });
  await bumpProfit(client, amt);              // the open bet's odds exposure is held back by openLiability
  await h.track(client, ch.account_id, 'casino', { game: 'track', race, runner: idx, amt });
  return { ok: true, game: 'track', race, day, runner: idx, post: pick.post, horse: pick.name, odds: pick.odds, stake: amt, player: !!pick.player };
}

export async function claimTrack(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertAtDen(ch, 'claiming track tickets');
  const today = dayOf();
  const bets = (await client.query('SELECT * FROM track_bets WHERE character_id=$1 AND day < $2 FOR UPDATE', [ch.id, today])).rows;
  if (!bets.length) return { ok: true, settled: 0, won: 0, refunded: 0 };
  let won = 0, refunded = 0;
  const results: DomainValue[] = [];
  for (const b of bets) {
    const d = Number(b.day);
    const entries = await entriesFor(client, b.race, d);
    const field: DomainValue = trackFieldOf(b.race, d, entries);
    if (!field || !field.length) {
      const refund = Number(b.stake);
      refunded += refund; ch.cash = Number(ch.cash) + refund;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: refund, reason: 'casino:win:track' });
      await bumpProfit(client, -refund);
      results.push({ day: d, race: b.race, runner: Number(b.runner), winner: -1, winnerName: null, hit: false, scratched: true });
      await client.query('DELETE FROM track_bets WHERE character_id=$1 AND day=$2 AND race=$3', [ch.id, d, b.race]);
      continue;
    }
    const winner = trackWinnerOf(b.race, d, entries);
    const cur = field[Number(b.runner)];
    const backed = b.bet_racer_id || null;
    const nowAt = cur ? (cur.racerId || null) : null;
    if (backed !== nowAt) {
      const refund = Number(b.stake);
      refunded += refund; ch.cash = Number(ch.cash) + refund;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: refund, reason: 'casino:win:track' });
      await bumpProfit(client, -refund); // the bet's profit bump is reversed → the den book nets 0 on a scratch
      results.push({ day: d, race: b.race, runner: Number(b.runner), winner, winnerName: field[winner].name, hit: false, scratched: true });
      await client.query('DELETE FROM track_bets WHERE character_id=$1 AND day=$2 AND race=$3', [ch.id, d, b.race]);
      continue;
    }
    const stake = Math.floor(Number(b.stake));
    await takeHouse(client, h, Math.ceil(stake * 0.01), stake);
    await bumpVolume(client, stake);
    await bumpStanding(client, h, ch, 'madame', 2, { action: 'track' });
    if (stake >= MASTERY.GAMBLER_MIN_STAKE) await bumpMastery(client, h, ch, 'gambling', 'trackbet');
    const hit = Number(b.runner) === winner;
    if (hit) {
      const closingOdds = cur ? Number(cur.odds) : Number(b.odds);
      const lockedOdds = b.odds != null ? Number(b.odds) : closingOdds;
      // When player entries modified the field, cap at closing odds to block scrub-entry +EV manipulation.
      const odds = entries.length > 0 ? Math.min(lockedOdds, closingOdds) : lockedOdds;
      const payout = Math.floor(Number(b.stake) * odds);
      won += payout;
      ch.cash = Number(ch.cash) + payout;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: payout, reason: 'casino:win:track' });
      await bumpProfit(client, -payout);
    }
    results.push({ day: d, race: b.race, runner: Number(b.runner), winner, winnerName: field[winner].name, hit });
    await client.query('DELETE FROM track_bets WHERE character_id=$1 AND day=$2 AND race=$3', [ch.id, d, b.race]);
  }
  await h.track(client, ch.account_id, 'casino', { game: 'track_claim', settled: bets.length, won, refunded });
  return { ok: true, settled: bets.length, won, refunded, results };
}

export async function enterTrackRace(ch: CharacterRecord, racerId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No entries from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to run the track — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) throw new GameError('district', `The track runs on ${districtName(CASINO.DISTRICT)}.`, { district: CASINO.DISTRICT });
  const r = (await client.query('SELECT * FROM racers WHERE id=$1 FOR UPDATE', [racerId])).rows[0];
  if (!r || r.character_id !== ch.id) throw new GameError('no_racer', "That's not one of your racers.");
  if (r.injured_until && new Date(r.injured_until) > new Date()) throw new GameError('injured', 'That racer is laid up — let them heal.');
  if (r.kind !== 'horse' && r.kind !== 'dog') throw new GameError('kind', 'Unknown racer kind.');
  const race = r.kind === 'horse' ? 'horses' : 'dogs';
  const day = dayOf();
  if ((await client.query('SELECT 1 FROM track_entries WHERE day=$1 AND race=$2 AND character_id=$3', [day, race, ch.id])).rows[0])
    throw new GameError('entered', "You've already got a runner in today's card.");
  await client.query('SELECT 1 FROM street_tax WHERE id=1 FOR UPDATE');
  const n = Number((await client.query('SELECT COUNT(*) n FROM track_entries WHERE day=$1 AND race=$2', [day, race])).rows[0].n);
  if (n >= CASINO.TRACK.PLAYER_SLOTS) throw new GameError('full', `The card's full — ${CASINO.TRACK.PLAYER_SLOTS} owner post${CASINO.TRACK.PLAYER_SLOTS === 1 ? '' : 's'} a race.`);
  if (Number(ch.cash) < CASINO.TRACK.ENTRY_FEE) throw new GameError('cash', `The nomination fee is ${usd(CASINO.TRACK.ENTRY_FEE)}.`);
  const post = CASINO.TRACK.FIELD - 1 - n; // fill the outside posts
  const f = Number(r.speed) + Number(r.stamina) + Number(r.heart);
  ch.cash = Number(ch.cash) - CASINO.TRACK.ENTRY_FEE;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -CASINO.TRACK.ENTRY_FEE, reason: 'casino:track:entry' });
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [CASINO.TRACK.ENTRY_FEE]); // → the buyback (pen:commissary precedent)
  await client.query('INSERT INTO track_entries (day, race, post, character_id, racer_id, racer_name, form) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [day, race, post, ch.id, r.id, r.name, f]);
  await h.track(client, ch.account_id, 'casino', { game: 'track_entry', race });
  bus.emit('streets', { type: 'track_entry', who: ch.name, racer: r.name, race });
  const odds = (trackFieldOf(race, day, await entriesFor(client, race, day)) || [])[post]?.odds;
  return { ok: true, race, post: post + 1, racer: r.name, form: f, fee: CASINO.TRACK.ENTRY_FEE, odds };
}

export async function sweepTrackEntries(pool: DbPool) {
  const today = dayOf();
  const groups = (await pool.query('SELECT DISTINCT day, race FROM track_entries WHERE day < $1 AND NOT settled', [today])).rows;
  let settled = 0;
  for (const g of groups) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const entries = (await client.query('SELECT * FROM track_entries WHERE day=$1 AND race=$2 AND NOT settled FOR UPDATE', [g.day, g.race])).rows;
      if (!entries.length) { await client.query('ROLLBACK'); continue; } // (red-team R10) the `finally` releases — an explicit release here + `continue` double-releases (throws "already released", aborting the rest of the tick's settles)
      const winner = trackWinnerOf(g.race, Number(g.day), entries);
      for (const e of entries) {
        const wonIt = Number(e.post) === winner;
        if (wonIt) {
          await client.query('SELECT 1 FROM account_persistent WHERE account_id=(SELECT account_id FROM characters WHERE id=$1) FOR UPDATE', [e.character_id]);
          const rr = (await client.query('SELECT wins FROM racers WHERE id=$1 FOR UPDATE', [e.racer_id])).rows[0]; // may be gone (bred/sold/dead) — the win still counts for the owner legend; FOR UPDATE serializes vs a concurrent circuit/match win on the same racer (absolute INT write, no lost update)
          if (rr) await client.query('UPDATE racers SET wins=$2 WHERE id=$1', [e.racer_id, Number(rr.wins) + 1]); // absolute (pg-mem INT-arith)
          await client.query('UPDATE account_persistent SET racer_wins = racer_wins + 1 WHERE account_id=(SELECT account_id FROM characters WHERE id=$1)', [e.character_id]);
        }
        await notify(client, e.character_id, 'track_result', { racer: e.racer_name, race: g.race, won: wonIt });
      }
      await client.query('UPDATE track_entries SET settled=true WHERE day=$1 AND race=$2', [g.day, g.race]);
      await client.query('COMMIT'); settled += entries.length;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepTrackEntries]', g.day, g.race, e?.code || e?.message || e); } // transient → next tick retries; a PERSISTENT throw freezes this card's payouts → log it (the sweepAuctions poison-row precedent)
    finally { client.release(); }
  }
  return { settled };
}

// ══════════ THE FUTURITY (Track step four) — the marquee race the whole town bets on ══════════
const futurityMs = () => Number(process.env.FUTURITY_MS) || CASINO.FUTURITY.REGISTER_MS; // TEST-ONLY env (SEARCH_MS pattern)

export async function nominateFuturity(ch: CharacterRecord, racerId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No nominations from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to nominate a runner — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) throw new GameError('district', `The futurity runs on ${districtName(CASINO.DISTRICT)}.`, { district: CASINO.DISTRICT });
  const st = (await client.query('SELECT current FROM futurity_state WHERE id=1 FOR UPDATE')).rows[0];
  let g = st.current ? (await client.query("SELECT * FROM futurities WHERE id=$1 AND status='open' FOR UPDATE", [st.current])).rows[0] : null;
  if (g && new Date(g.resolves_at) <= new Date()) g = null; // the window closed — the sweep will settle it; a new card opens
  if (!g) {
    const id = crypto.randomUUID();
    const resolvesAt = new Date(Date.now() + futurityMs());
    await client.query('INSERT INTO futurities (id, status, resolves_at, pool) VALUES ($1,$2,$3,0)', [id, 'open', resolvesAt]);
    await client.query('UPDATE futurity_state SET current=$1 WHERE id=1', [id]);
    g = { id, resolves_at: resolvesAt };
  }
  const r = (await client.query('SELECT * FROM racers WHERE id=$1 FOR UPDATE', [racerId])).rows[0];
  if (!r || r.character_id !== ch.id) throw new GameError('no_racer', "That's not one of your racers.");
  if (r.injured_until && new Date(r.injured_until) > new Date()) throw new GameError('injured', 'That racer is laid up — let them heal.');
  if (Number(ch.cash) < CASINO.FUTURITY.NOMINATE_FEE) throw new GameError('cash', `The nomination fee is ${usd(CASINO.FUTURITY.NOMINATE_FEE)}.`);
  if ((await client.query('SELECT 1 FROM futurity_runners WHERE futurity_id=$1 AND character_id=$2', [g.id, ch.id])).rows[0])
    throw new GameError('entered', "You've already got a runner in this futurity.");
  if ((await client.query('SELECT 1 FROM futurity_bets WHERE futurity_id=$1 AND bettor_char=$2', [g.id, ch.id])).rows[0])
    throw new GameError('own_event', "You've already got action on this card — no nominating into a race you're betting.");
  const n = Number((await client.query(
    'SELECT COUNT(*) n FROM futurity_runners r JOIN characters c ON c.id=r.character_id AND c.alive WHERE r.futurity_id=$1',
    [g.id],
  )).rows[0].n);
  if (n >= CASINO.FUTURITY.FIELD_MAX) throw new GameError('full', `The card's full — ${CASINO.FUTURITY.FIELD_MAX} runners.`);
  const f = Number(r.speed) + Number(r.stamina) + Number(r.heart);
  ch.cash = Number(ch.cash) - CASINO.FUTURITY.NOMINATE_FEE;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -CASINO.FUTURITY.NOMINATE_FEE, reason: 'casino:futurity:nom', counterparty: g.id });
  await client.query('INSERT INTO futurity_runners (futurity_id, racer_id, character_id, racer_name, kind, form) VALUES ($1,$2,$3,$4,$5,$6)',
    [g.id, r.id, ch.id, r.name, r.kind, f]);
  await h.track(client, ch.account_id, 'casino', { game: 'futurity_nominate' });
  bus.emit('streets', { type: 'futurity_nominate', who: ch.name, racer: r.name });
  return { ok: true, futurity: g.id, racer: r.name, form: f, fee: CASINO.FUTURITY.NOMINATE_FEE,
    closesSeconds: Math.max(0, Math.ceil((new Date(g.resolves_at).getTime() - Date.now()) / 1000)) };
}

export async function residentNominateFuturity(client: PoolClientLike, r: DomainValue) {
  if (r.loc !== CASINO.DISTRICT) return null;            // nominations are at the Neon Mile, like a human's
  const fee = CASINO.FUTURITY.NOMINATE_FEE;
  if (Number(r.cash) < fee) return null;
  const st = (await client.query('SELECT current FROM futurity_state WHERE id=1 FOR UPDATE')).rows[0];
  if (!st?.current) return null;                         // REACTIVE: only a futurity a human already opened
  const g = (await client.query("SELECT id, resolves_at FROM futurities WHERE id=$1 AND status='open' FOR UPDATE", [st.current])).rows[0];
  if (!g || new Date(g.resolves_at) <= new Date()) return null;
  const n = Number((await client.query(
    'SELECT COUNT(*) n FROM futurity_runners r JOIN characters c ON c.id=r.character_id AND c.alive WHERE r.futurity_id=$1',
    [g.id],
  )).rows[0].n);
  if (n >= POPULATION.EVENTS.FUTURITY_FIELD) return null; // leave room for humans (FIELD_MAX is 8)
  if ((await client.query('SELECT 1 FROM futurity_runners WHERE futurity_id=$1 AND character_id=$2', [g.id, r.id])).rows[0]) return null;
  const racer = (await client.query(
    'SELECT id, name, kind, speed, stamina, heart FROM racers WHERE character_id=$1 AND (injured_until IS NULL OR injured_until < now()) ORDER BY id LIMIT 1', [r.id])).rows[0];
  if (!racer) return null;                               // only a resident who owns a fit racer
  const f = Number(racer.speed) + Number(racer.stamina) + Number(racer.heart);
  await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [r.id, fee]);
  await ledger(client, { characterId: r.id, currency: 'cash', amount: -fee, reason: 'casino:futurity:nom', counterparty: g.id });
  await client.query('INSERT INTO futurity_runners (futurity_id, racer_id, character_id, racer_name, kind, form) VALUES ($1,$2,$3,$4,$5,$6)',
    [g.id, racer.id, r.id, racer.name, racer.kind, f]);
  return 'nominated_futurity';
}

export async function betFuturity(ch: CharacterRecord, racerId: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No action from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to bet the futurity — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const st = (await client.query('SELECT current FROM futurity_state WHERE id=1 FOR UPDATE')).rows[0];
  const g = st?.current ? (await client.query("SELECT * FROM futurities WHERE id=$1 AND status='open' FOR UPDATE", [st.current])).rows[0] : null;
  if (!g) throw new GameError('no_futurity', "There's no futurity taking bets right now.");
  if (new Date(g.resolves_at) <= new Date()) throw new GameError('closed', 'Betting on the futurity is closed.');
  const amt = gateBet(ch, amount, CASINO.FUTURITY.MIN_BET, CASINO.FUTURITY.MAX_BET);
  const runner = (await client.query(
    'SELECT r.racer_name FROM futurity_runners r JOIN characters c ON c.id=r.character_id AND c.alive WHERE r.futurity_id=$1 AND r.racer_id=$2',
    [g.id, racerId],
  )).rows[0];
  if (!runner) throw new GameError('bad_runner', 'Bet on one of the runners in the field.');
  if ((await client.query('SELECT 1 FROM futurity_runners WHERE futurity_id=$1 AND character_id=$2', [g.id, ch.id])).rows[0])
    throw new GameError('own_event', "You've got a runner in this card — no betting on your own race.");
  if ((await client.query('SELECT 1 FROM futurity_bets WHERE futurity_id=$1 AND bettor_char=$2', [g.id, ch.id])).rows[0])
    throw new GameError('already_bet', "You've already got action on this futurity.");
  ch.cash = Number(ch.cash) - amt;
  await client.query('INSERT INTO futurity_bets (futurity_id, bettor_char, racer_id, amount) VALUES ($1,$2,$3,$4)', [g.id, ch.id, racerId, amt]);
  await client.query('UPDATE futurities SET pool = pool + $2 WHERE id=$1', [g.id, amt]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'casino:futurity:bet', counterparty: g.id });
  await h.track(client, ch.account_id, 'casino', { game: 'futurity_bet', amt });
  return { ok: true, futurity: g.id, on: runner.racer_name, amount: amt, pool: Number(g.pool) + amt,
    closesSeconds: Math.max(0, Math.ceil((new Date(g.resolves_at).getTime() - Date.now()) / 1000)) };
}

export async function resolveFuturity(client: PoolClientLike, futurityId: DomainValue) {
  const g0 = (await client.query('SELECT * FROM futurities WHERE id=$1', [futurityId])).rows[0];
  if (!g0 || g0.status !== 'open') return null; // already settled (idempotent)
  const runnerChars = (await client.query('SELECT character_id FROM futurity_runners WHERE futurity_id=$1', [futurityId])).rows.map((r: DomainValue) => r.character_id);
  const betChars = (await client.query('SELECT bettor_char FROM futurity_bets WHERE futurity_id=$1', [futurityId])).rows.map((r: DomainValue) => r.bettor_char);
  const chars = [...new Set([...runnerChars, ...betChars])].sort();
  const lockedChars = new Set<string>(chars.map(String));
  for (const cid of chars) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
  await client.query('SELECT current FROM futurity_state WHERE id=1 FOR UPDATE');
  const g = (await client.query("SELECT * FROM futurities WHERE id=$1 AND status='open' FOR UPDATE", [futurityId])).rows[0];
  if (!g) return null;
  const clearCurrent = async () => { await client.query('UPDATE futurity_state SET current=NULL WHERE id=1 AND current=$1', [futurityId]); };
  const lateRunnerChars = (await client.query('SELECT character_id FROM futurity_runners WHERE futurity_id=$1', [futurityId])).rows.map((r: DomainValue) => String(r.character_id));
  const lateBetChars = (await client.query('SELECT bettor_char FROM futurity_bets WHERE futurity_id=$1', [futurityId])).rows.map((r: DomainValue) => String(r.bettor_char));
  const extraChars = [...new Set([...lateRunnerChars, ...lateBetChars])].filter((cid) => !lockedChars.has(cid));
  if (extraChars.length > 0) {
    throw new GameError('contention', 'Futurity roster shifted before lock — retry.');
  }
  const runners = (await client.query(
    'SELECT r.racer_id, r.character_id, r.racer_name, r.form, c.alive FROM futurity_runners r LEFT JOIN characters c ON c.id=r.character_id WHERE r.futurity_id=$1', [futurityId])).rows;
  const live = runners.filter((r: DomainValue) => r.alive); // a dead owner's stable is gone — that runner scratches
  const runningIds = new Set(live.map((r: DomainValue) => r.racer_id));
  const bets = (await client.query(
    'SELECT b.bettor_char, b.racer_id, b.amount, c.alive FROM futurity_bets b LEFT JOIN characters c ON c.id=b.bettor_char WHERE b.futurity_id=$1', [futurityId])).rows;
  const refundBet = async (b: DomainValue) => {
    await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [b.bettor_char, Number(b.amount)]);
    await ledger(client, { characterId: b.bettor_char, currency: 'cash', amount: Number(b.amount), reason: 'casino:futurity:refund', counterparty: futurityId });
  };
  if (live.length >= CASINO.FUTURITY.MIN_RUNNERS) {
    // race: snapshotted form + rand(0,VARIANCE) each; break ties uniformly at random
    const ranked = live
      .map((r: DomainValue) => ({ ...r, score: Number(r.form) + rand(0, CASINO.FUTURITY.VARIANCE), tie: Math.random() }))
      .sort((a: DomainValue, b: DomainValue) => (b.score - a.score) || (b.tie - a.tie));
    const winner = ranked[0];
    // status: the winner's record + the owner LEGEND (account-level, survives death — the sweepTrackEntries pattern).
    // LOCK ORDER: account_persistent BEFORE racers — every player-side racer action holds account_persistent[owner]
    // (via withCharacter) then locks the racers row (account → racer); mirror that here so resolve can't AB-BA a
    // concurrent train/circuit/match on the winner's animal.
    await client.query('SELECT 1 FROM account_persistent WHERE account_id=(SELECT account_id FROM characters WHERE id=$1) FOR UPDATE', [winner.character_id]);
    const rr = (await client.query('SELECT wins FROM racers WHERE id=$1 FOR UPDATE', [winner.racer_id])).rows[0]; // may be gone (bred/sold) — the win still counts for the owner legend
    if (rr) await client.query('UPDATE racers SET wins=$2 WHERE id=$1', [winner.racer_id, Number(rr.wins) + 1]);
    await client.query('UPDATE account_persistent SET racer_wins = racer_wins + 1 WHERE account_id=(SELECT account_id FROM characters WHERE id=$1)', [winner.character_id]);
    for (let i = 0; i < ranked.length; i++)
      await client.query('UPDATE futurity_runners SET place=$3 WHERE futurity_id=$1 AND racer_id=$2', [futurityId, ranked[i].racer_id, i + 1]);
    // ── the SPECTATOR pot (a CASH parimutuel) ──
    const winBets: DomainValue[] = [], loseBets: DomainValue[] = [];
    for (const b of bets) {
      if (!b.alive) { await ledger(client, { currency: 'cash', amount: -Number(b.amount), reason: 'casino:futurity:death', counterparty: futurityId }); continue; } // dead bettor's escrow burns
      if (!runningIds.has(b.racer_id)) { await refundBet(b); continue; } // backed a scratched runner → refund
      if (b.racer_id === winner.racer_id) winBets.push(b); else loseBets.push(b);
    }
    const totalWin = winBets.reduce((a: DomainValue, b: DomainValue) => a + Number(b.amount), 0);
    const totalLose = loseBets.reduce((a: DomainValue, b: DomainValue) => a + Number(b.amount), 0);
    let purse = 0, houseCut = 0;
    if (totalWin === 0) { // no action on the winner — refund every remaining live bet (the one-sided book)
      for (const b of loseBets) await refundBet(b);
    } else {
      const rake = Math.floor(totalLose * CASINO.FUTURITY.RAKE_BPS / 10000);
      const ownerAlive = winner.alive;
      purse = ownerAlive ? Math.floor(rake / 2) : 0;   // the winning owner's cut (from the rake) — only if alive
      houseCut = rake - purse;                          // → half street-tax buyback, half burns
      const distributable = totalLose - rake;           // the losing pot, net of vig, split pro-rata among winners
      let handedOut = 0;
      for (let i = 0; i < winBets.length; i++) {
        const b = winBets[i];
        const share = i === winBets.length - 1 ? distributable - handedOut : Math.floor(distributable * Number(b.amount) / totalWin);
        handedOut += share;
        const payout = Number(b.amount) + share;        // stake back + pro-rata cut of the losers
        await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [b.bettor_char, payout]);
        await ledger(client, { characterId: b.bettor_char, currency: 'cash', amount: payout, reason: 'casino:futurity:win', counterparty: futurityId });
        await notify(client, b.bettor_char, 'event_result', { kind: 'futurity', icon: '🎠', headline: `${winner.racer_name} wins the Futurity`, outcome: 'won', stake: Number(b.amount), payout });
      }
      for (const b of loseBets) await notify(client, b.bettor_char, 'event_result', { kind: 'futurity', icon: '🎠', headline: `${winner.racer_name} wins the Futurity`, outcome: 'lost', stake: Number(b.amount), payout: 0 });
      if (purse > 0) {
        await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [winner.character_id, purse]);
        await ledger(client, { characterId: winner.character_id, currency: 'cash', amount: purse, reason: 'casino:futurity:purse', counterparty: futurityId });
      }
      if (houseCut > 0) {
        await ledger(client, { currency: 'cash', amount: -houseCut, reason: 'casino:futurity:take', counterparty: futurityId });
        await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(houseCut / 2)]); // half → the buyback, half burns
      }
    }
    const nomTotal = runners.length * CASINO.FUTURITY.NOMINATE_FEE;
    if (nomTotal > 0) {
      await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [nomTotal]); // nomination fees sweep to buyback once the card runs
    }
    await client.query("UPDATE futurities SET status='resolved', winner_racer=$2 WHERE id=$1", [futurityId, winner.racer_id]);
    await clearCurrent();
    await rngLog(client, winner.character_id, `casino:futurity:${futurityId}`, winner.score, `winner ${winner.racer_name} · ${ranked.length} runners · pool $${Number(g.pool)}`);
    await recordEventResult(client, { kind: 'futurity', icon: '🎠', headline: `${winner.racer_name} wins the Futurity (${ranked.length} ran)`, winnerName: winner.racer_name, pool: totalWin + totalLose, detail: { runners: ranked.length } });
    bus.emit('streets', { type: 'futurity_result', winner: winner.racer_name, runners: ranked.length });
    for (const r of ranked) await notify(client, r.character_id, 'futurity_result', { racer: r.racer_name, place: ranked.indexOf(r) + 1, of: ranked.length, won: r.racer_id === winner.racer_id });
    return { futurity: futurityId, winner: winner.racer_name, runners: ranked.length, pot: totalWin + totalLose, purse, houseCut };
  }
  // the card didn't fill — scrap it, refund every LIVE bet + live nomination fee directly (never drained by buyback)
  for (const b of bets) {
    if (b.alive) {
      await refundBet(b);
      await notify(client, b.bettor_char, 'event_result', { kind: 'futurity', icon: '🎠', headline: 'Futurity card scrapped — stakes refunded', outcome: 'scratched', stake: Number(b.amount), payout: Number(b.amount) });
    } else {
      await ledger(client, { currency: 'cash', amount: -Number(b.amount), reason: 'casino:futurity:death', counterparty: futurityId });
    }
  }
  const nomFee = CASINO.FUTURITY.NOMINATE_FEE;
  for (const runner of live) {
    await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [runner.character_id, nomFee]);
    await ledger(client, { characterId: runner.character_id, currency: 'cash', amount: nomFee, reason: 'casino:futurity:nom:refund', counterparty: futurityId });
    await notify(client, runner.character_id, 'futurity_scrapped', { racer: runner.racer_name, refund: nomFee });
  }
  const deadNomTotal = Math.max(0, runners.length - live.length) * nomFee;
  if (deadNomTotal > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [deadNomTotal]);
  }
  await client.query("UPDATE futurities SET status='scrapped' WHERE id=$1", [futurityId]);
  await clearCurrent();
  return { futurity: futurityId, scrapped: true, runners: live.length };
}

export async function sweepFuturity(pool: DbPool) {
  const due = (await pool.query("SELECT id FROM futurities WHERE status='open' AND resolves_at <= now() ORDER BY resolves_at")).rows;
  let resolved = 0;
  for (const { id } of due) {
    const client = await pool.connect();
    try { await client.query('BEGIN'); await resolveFuturity(client, id); await client.query('COMMIT'); resolved++; }
    catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepFuturity]', id, e?.code || e?.message || e); } // 40P01 / transient → next tick retries; a PERSISTENT throw freezes this futurity's escrow → log it (the sweepAuctions poison-row precedent)
    finally { client.release(); }
  }
  return { resolved };
}

async function futurityInfo(pool: DbPool, characterId: DomainValue) {
  const st = (await pool.query('SELECT current FROM futurity_state WHERE id=1')).rows[0];
  const g = st?.current ? (await pool.query("SELECT * FROM futurities WHERE id=$1 AND status='open'", [st.current])).rows[0] : null;
  const base = { nominateFee: CASINO.FUTURITY.NOMINATE_FEE, minRunners: CASINO.FUTURITY.MIN_RUNNERS, fieldMax: CASINO.FUTURITY.FIELD_MAX,
    minBet: CASINO.FUTURITY.MIN_BET, maxBet: CASINO.FUTURITY.MAX_BET };
  if (!g || new Date(g.resolves_at) <= new Date()) return { ...base, open: false };
  const runners = (await pool.query(
    'SELECT r.racer_id, r.racer_name, r.kind, r.form, r.character_id FROM futurity_runners r JOIN characters c ON c.id=r.character_id AND c.alive WHERE r.futurity_id=$1 ORDER BY r.form DESC',
    [g.id],
  )).rows;
  const bets = (await pool.query('SELECT racer_id, amount FROM futurity_bets WHERE futurity_id=$1', [g.id])).rows;
  const poolByRunner: DomainRow = {}; for (const b of bets) poolByRunner[b.racer_id] = (poolByRunner[b.racer_id] || 0) + Number(b.amount);
  const myBet = (await pool.query('SELECT racer_id, amount FROM futurity_bets WHERE futurity_id=$1 AND bettor_char=$2', [g.id, characterId])).rows[0];
  return { ...base, open: true, id: g.id, pool: Number(g.pool),
    mine: runners.some((r: DomainValue) => r.character_id === characterId),
    yourBet: myBet ? { racerId: myBet.racer_id, amount: Number(myBet.amount) } : null,
    field: runners.map((r: DomainValue) => ({ racerId: r.racer_id, racer: r.racer_name, kind: r.kind, form: Number(r.form), pool: poolByRunner[r.racer_id] || 0 })),
    closesSeconds: Math.max(0, Math.ceil((new Date(g.resolves_at).getTime() - Date.now()) / 1000)) };
}

// ── THE NUMBERS: pick 0–999, one ticket per street per day, pays 600:1 on the day's draw ──
export async function playNumbers(ch: CharacterRecord, pick: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  const amt = gateBet(ch, amount, CASINO.NUMBERS_MIN, CASINO.NUMBERS_MAX);
  const n = Math.floor(Number(pick));
  if (!(n >= 0 && n <= 999)) throw new GameError('pick', 'Pick a number, 0 through 999.');
  const day = dayOf();
  const existing = (await client.query('SELECT 1 FROM numbers_tickets WHERE character_id=$1 AND day=$2', [ch.id, day])).rows[0];
  if (existing) throw new GameError('ticket', "One ticket a day — the runner knows your face.");
  await client.query('INSERT INTO numbers_tickets (character_id, day, pick, stake) VALUES ($1,$2,$3,$4)', [ch.id, day, n, amt]);
  const tax = Math.ceil(amt * 0.01);
  ch.cash = Number(ch.cash) - amt;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'casino:bet:numbers' });
  await bumpProfit(client, amt); // the ticket's 600:1 exposure is held back by openLiability
  await takeHouse(client, h, tax, amt);
  await bumpVolume(client, amt);
  await bumpStanding(client, h, ch, 'madame', 1, { action: 'numbers' }); // the runner reports who plays
  if (amt >= MASTERY.GAMBLER_MIN_STAKE) await bumpMastery(client, h, ch, 'gambling', 'numbers');
  await h.track(client, ch.account_id, 'casino', { game: 'numbers', amt, pick: n });
  return { ok: true, game: 'numbers', pick: n, stake: amt, drawsOnDay: day + 1, payout: CASINO.NUMBERS_PAYOUT,
    near: { band: CASINO.NUMBERS_NEAR_BAND, mult: CASINO.NUMBERS_NEAR_MULT } };
}

export async function claimNumbers(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertAtDen(ch, 'claiming numbers tickets');
  const today = dayOf();
  const tickets = (await client.query('SELECT * FROM numbers_tickets WHERE character_id=$1 AND day < $2 FOR UPDATE', [ch.id, today])).rows;
  if (!tickets.length) return { ok: true, settled: 0, won: 0 };
  let won = 0, nearWins = 0, jackpot = 0;
  const results: DomainValue[] = [];
  for (const t of tickets) {
    const drawn = numbersDrawOf(Number(t.day));
    const hit = Number(t.pick) === drawn;
    const rawDist = Math.abs(Number(t.pick) - drawn);
    const near = !hit && Math.min(rawDist, 1000 - rawDist) <= CASINO.NUMBERS_NEAR_BAND;
    if (hit || near) {
      const payout = Number(t.stake) * (hit ? CASINO.NUMBERS_PAYOUT : CASINO.NUMBERS_NEAR_MULT);
      won += payout;
      if (near) nearWins++;
      ch.cash = Number(ch.cash) + payout;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: payout, reason: 'casino:win:numbers' });
      await bumpProfit(client, -payout);
      await h.notify(client, ch.id, hit ? 'numbers_hit' : 'numbers_near',
        { day: Number(t.day), pick: Number(t.pick), drawn, payout });
      if (hit) {
        const dv = (await client.query('SELECT jackpot FROM den_volume WHERE id=1 FOR UPDATE')).rows[0];
        const jp = Math.floor(Number(dv.jackpot) * CASINO.JACKPOT_WIN_BPS / 10000);
        if (jp > 0) {
          jackpot += jp;
          await client.query('UPDATE den_volume SET jackpot = jackpot - $1 WHERE id=1', [jp]);
          ch.cash = Number(ch.cash) + jp;
          await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: jp, reason: 'casino:win:jackpot' });
          await bumpProfit(client, -jp);
          await h.notify(client, ch.id, 'jackpot_hit', { day: Number(t.day), pick: Number(t.pick), payout: jp });
          bus.emit('streets', { type: 'jackpot_hit', name: ch.name, payout: jp });
        }
      }
    }
    results.push({ day: Number(t.day), pick: Number(t.pick), drawn, hit, near });
    await client.query('DELETE FROM numbers_tickets WHERE character_id=$1 AND day=$2', [ch.id, t.day]);
  }
  await h.track(client, ch.account_id, 'casino', { game: 'numbers_claim', settled: tickets.length, won, nearWins, jackpot });
  return { ok: true, settled: tickets.length, won, nearWins, jackpot, results };
}

// ── BLACKJACK (stateful PvE): deal → hit / stand / double ──
async function payBlackjack(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, payout: DomainValue) { // the win/refund faucet + profit book
  if (payout > 0) {
    ch.cash = Number(ch.cash) + payout;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: payout, reason: 'casino:win:blackjack' });
    await bumpProfit(client, -payout);
  }
}
async function resolveDealer(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, hand: DomainValue, player: DomainValue, dealer: DomainValue, dbl: DomainValue) {
  const eff = Number(hand.bet) * (dbl ? 2 : 1);
  const pv = handValue(player);
  const dcards = [...dealer];
  for (;;) {
    const v = handValue(dcards);
    const mustHit = v.total < CASINO.BJ_DEALER_MIN || (v.total === CASINO.BJ_DEALER_MIN && v.soft && CASINO.BJ_HIT_SOFT_17);
    if (!mustHit) break;
    const c = drawCard(); dcards.push(c);
    await h.rngLog(client, ch.id, 'casino:blackjack:dealer', c, `dealer ${c}`);
  }
  const dv = handValue(dcards);
  let payout = 0, outcome: DomainValue;
  if (dv.total > 21) { payout = eff * 2; outcome = 'dealer_bust'; }
  else if (pv.total > dv.total) { payout = eff * 2; outcome = 'win'; }
  else if (pv.total < dv.total) { payout = 0; outcome = 'loss'; }
  else { payout = eff; outcome = 'push'; }
  await client.query('DELETE FROM blackjack_hands WHERE character_id=$1', [ch.id]);
  await payBlackjack(ch, client, h, payout);
  await h.rngLog(client, ch.id, 'casino:blackjack:end', pv.total, `${outcome} p${pv.total} d${dv.total} pay $${payout}`);
  await h.track(client, ch.account_id, 'casino', { game: 'blackjack', action: 'resolve', outcome });
  return { ok: true, game: 'blackjack', done: true, outcome, bet: eff, player, dealer: dcards,
    playerTotal: pv.total, dealerTotal: dv.total, payout, net: payout - eff };
}

export async function blackjackDeal(ch: CharacterRecord, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  const velvetActive = await hasVelvetPass(client, ch.account_id);
  const max = tableMax(ch, h, velvetActive);
  const amt = gateBet(ch, amount, CASINO.MIN_BET, max, highRoomTerms(ch, h, velvetActive));
  if ((await client.query('SELECT 1 FROM blackjack_hands WHERE character_id=$1', [ch.id])).rows[0])
    throw new GameError('hand', "Finish the hand you're in first.");
  if (npcTier(h, 'madame') < 1) {
    if (Number(ch.nerve) < CASINO.BJ_NERVE) throw new GameError('nerve', 'Even a hand takes nerve.');
    ch.nerve = Number(ch.nerve) - CASINO.BJ_NERVE;
  }
  ch.cash = Number(ch.cash) - amt;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'casino:bet:blackjack' });
  await bumpProfit(client, amt);
  await bumpVolume(client, amt);
  await bumpStanding(client, h, ch, 'madame', 1, { action: 'dice' }); // a table on her floor is business
  if (amt >= MASTERY.GAMBLER_MIN_STAKE) await bumpMastery(client, h, ch, 'gambling', 'blackjack');

  const player = [drawCard(), drawCard()];
  const dealer = [drawCard(), drawCard()];
  await h.rngLog(client, ch.id, 'casino:blackjack:deal', player[0], `deal p[${player}] up ${dealer[0]}`);
  const pv = handValue(player), dv = handValue(dealer);
  const pBJ = pv.total === 21, dBJ = dv.total === 21;
  const tax = Math.ceil(amt * 0.01);
  if (pBJ || dBJ) { // a natural on either side ends it at the deal
    let payout = 0, outcome: DomainValue;
    if (pBJ && dBJ) { payout = amt; outcome = 'push'; }
    else if (pBJ) { payout = amt + Math.floor(amt * CASINO.BJ_PAYS_BPS / 10000); outcome = 'blackjack'; }
    else outcome = 'dealer_blackjack';
    await payBlackjack(ch, client, h, payout);
    await takeHouse(client, h, tax, amt);
    await h.track(client, ch.account_id, 'casino', { game: 'blackjack', action: 'deal', outcome });
    return { ok: true, game: 'blackjack', done: true, outcome, bet: amt, player, dealer,
      playerTotal: pv.total, dealerTotal: dv.total, payout, net: payout - amt };
  }
  await client.query('INSERT INTO blackjack_hands (character_id, bet, player, dealer) VALUES ($1,$2,$3,$4)',
    [ch.id, amt, player.join(','), dealer.join(',')]);
  await takeHouse(client, h, tax, amt);
  await h.track(client, ch.account_id, 'casino', { game: 'blackjack', action: 'deal', amt });
  return { ok: true, game: 'blackjack', done: false, bet: amt, player, dealerUp: dealer[0],
    playerTotal: pv.total, canDouble: true };
}

export async function blackjackHit(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No cards in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape for the table — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) throw new GameError('district', `The table is on ${districtName(CASINO.DISTRICT)}.`, { district: CASINO.DISTRICT });
  const hand = (await client.query('SELECT * FROM blackjack_hands WHERE character_id=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!hand) throw new GameError('no_hand', 'No hand in play — deal first.');
  const player = parseCards(hand.player), dealer = parseCards(hand.dealer);
  const card = drawCard(); player.push(card);
  const pv = handValue(player);
  await h.rngLog(client, ch.id, 'casino:blackjack:hit', card, `hit ${card} -> ${pv.total}`);
  if (pv.total > 21) { // bust — the bet was taken at deal, no payout, hand closes
    await client.query('DELETE FROM blackjack_hands WHERE character_id=$1', [ch.id]);
    await h.track(client, ch.account_id, 'casino', { game: 'blackjack', action: 'bust' });
    return { ok: true, game: 'blackjack', done: true, outcome: 'bust', bet: Number(hand.bet), player,
      dealer, playerTotal: pv.total, payout: 0, net: -Number(hand.bet) };
  }
  await client.query('UPDATE blackjack_hands SET player=$2 WHERE character_id=$1', [ch.id, player.join(',')]);
  return { ok: true, game: 'blackjack', done: false, bet: Number(hand.bet), player, dealerUp: dealer[0],
    playerTotal: pv.total, canDouble: false };
}

export async function blackjackStand(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No cards in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape for the table — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) throw new GameError('district', `The table is on ${districtName(CASINO.DISTRICT)}.`, { district: CASINO.DISTRICT });
  const hand = (await client.query('SELECT * FROM blackjack_hands WHERE character_id=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!hand) throw new GameError('no_hand', 'No hand in play — deal first.');
  return resolveDealer(ch, client, h, hand, parseCards(hand.player), parseCards(hand.dealer), hand.dbl);
}

export async function blackjackDouble(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No cards in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape for the table — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) throw new GameError('district', `The table is on ${districtName(CASINO.DISTRICT)}.`, { district: CASINO.DISTRICT });
  const hand = (await client.query('SELECT * FROM blackjack_hands WHERE character_id=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!hand) throw new GameError('no_hand', 'No hand in play — deal first.');
  const player = parseCards(hand.player), dealer = parseCards(hand.dealer);
  if (player.length !== 2) throw new GameError('double', 'Double only on your first two cards.');
  const bet = Number(hand.bet);
  if (Number(ch.cash) < bet) throw new GameError('cash', 'Not enough in pocket to double.');
  ch.cash = Number(ch.cash) - bet;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -bet, reason: 'casino:bet:blackjack' });
  await client.query('UPDATE blackjack_hands SET dbl=true WHERE character_id=$1', [ch.id]);
  await bumpProfit(client, bet);
  await bumpVolume(client, bet);
  await takeHouse(client, h, Math.ceil(bet * 0.01), bet);
  const card = drawCard(); player.push(card); // exactly one card, then stand
  const pv = handValue(player);
  await h.rngLog(client, ch.id, 'casino:blackjack:double', card, `double ${card} -> ${pv.total}`);
  if (pv.total > 21) {
    await client.query('DELETE FROM blackjack_hands WHERE character_id=$1', [ch.id]);
    await h.track(client, ch.account_id, 'casino', { game: 'blackjack', action: 'double_bust' });
    return { ok: true, game: 'blackjack', done: true, outcome: 'bust', bet: bet * 2, player, dealer,
      playerTotal: pv.total, payout: 0, net: -bet * 2 };
  }
  return resolveDealer(ch, client, h, hand, player, dealer, true);
}

// ── HEADS-UP HOLD'EM (PvP showdown, runs under withTwoCharacters) ──
export function evalFive(cs: DomainValue) { // returns a comparable tuple [category, ...tiebreakers], higher is better
  const ranks = cs.map((c: DomainValue) => c.rank).sort((a: DomainValue, b: DomainValue) => b - a);
  const flush = cs.every((c: DomainValue) => c.suit === cs[0].suit);
  const uniq: DomainValue = [...new Set(ranks)];
  let straightHigh: DomainValue = 0;
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) straightHigh = uniq[0];
    else if (uniq[0] === 14 && uniq[1] === 5 && uniq[4] === 2) straightHigh = 5; // the wheel A-2-3-4-5
  }
  const counts: DomainRow = {};
  for (const r of ranks) counts[r] = (counts[r] || 0) + 1;
  const groups = Object.entries(counts).map(([r, c]: DomainValue) => [c, +r]).sort((a: DomainValue, b: DomainValue) => b[0] - a[0] || b[1] - a[1]);
  const shape = groups.map((g: DomainValue) => g[0]).join('');
  const k = groups.map((g: DomainValue) => g[1]);
  if (straightHigh && flush) return [8, straightHigh];
  if (shape === '41') return [7, k[0], k[1]];
  if (shape === '32') return [6, k[0], k[1]];
  if (flush) return [5, ...ranks];
  if (straightHigh) return [4, straightHigh];
  if (shape === '311') return [3, k[0], k[1], k[2]];
  if (shape === '221') return [2, k[0], k[1], k[2]];
  if (shape === '2111') return [1, k[0], k[1], k[2], k[3]];
  return [0, ...ranks];
}
export function cmpHand(a: DomainValue, b: DomainValue) { for (let i = 0; i < Math.max(a.length, b.length); i++) { const x = a[i] || 0, y = b[i] || 0; if (x !== y) return x - y; } return 0; }
export function best7(seven: DomainValue) { // the best 5-card hand out of 7 (21 combinations — small and exact)
  let best: DomainValue = null;
  for (let a = 0; a < 3; a++) for (let b = a + 1; b < 4; b++) for (let c = b + 1; c < 5; c++)
    for (let d = c + 1; d < 6; d++) for (let e = d + 1; e < 7; e++) {
      const s = evalFive([seven[a], seven[b], seven[c], seven[d], seven[e]]);
      if (!best || cmpHand(s, best) > 0) best = s;
    }
  return best;
}
const HAND_NAMES = ['high card', 'a pair', 'two pair', 'trips', 'a straight', 'a flush', 'a full house', 'quads', 'a straight flush'];
export const handName = (score: DomainValue) => HAND_NAMES[score[0]];
function dealPoker() { // a real 52-card shuffle — distinct cards matter for poker
  const deck: DomainValue[] = [];
  for (let s = 0; s < 4; s++) for (let r = 2; r <= 14; r++) deck.push({ rank: r, suit: s });
  for (let i = deck.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; }
  return { a: [deck[0], deck[1]], b: [deck[2], deck[3]], board: deck.slice(4, 9) };
}

export async function setPokerLimit(ch: CharacterRecord, limit: DomainValue, client?: Queryable) {
  if (jailed(ch)) throw new GameError('jailed', 'No dealing cards from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to deal — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const velvetActive = client
    ? await hasVelvetPass(client, ch.account_id)
    : (velvetPassCache.get(String(ch.account_id)) || 0) > Date.now();
  const maxCap = velvetActive ? CASINO.HIGH_MAX : CASINO.MAX_BET;
  const v = parseOptionalLimit(limit);
  if (v != null && !(v >= CASINO.POKER_MIN && v <= maxCap))
    throw new GameError('limit', `Poker limits run ${usd(CASINO.POKER_MIN)}–${usd(maxCap)} (0 clears).`);
  ch.poker_limit = v;
  return { ok: true, pokerLimit: v };
}

export async function playPoker(ch: CharacterRecord, dealer: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No cards in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to sit down — see the Doc."); // the sibling actor gate (red-team F2)
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) throw new GameError('district', `The table is on ${districtName(CASINO.DISTRICT)}.`, { district: CASINO.DISTRICT });
  if (dealer.id === ch.id) throw new GameError('self', "You can't play your own table."); // defense-in-depth: withTwoCharacters already throws self — explicit like every sibling
  await assertNotColludingPair(client, ch, dealer as CharacterRecord, h);
  const rawLimit = dealer.poker_limit != null ? Math.floor(Number(dealer.poker_limit)) : 0;
  const hostCap = (await hasVelvetPass(client, dealer.account_id)) ? CASINO.HIGH_MAX : CASINO.MAX_BET;
  const limit = Math.min(rawLimit, hostCap);
  if (!(limit > 0)) throw new GameError('not_dealing', "They're not dealing a hand.");
  if (jailed(dealer) || hospitalized(dealer) || safeHoused(dealer) || witproActive(dealer) || dealer.loc !== CASINO.DISTRICT)
    throw new GameError('unavailable', "They're not at the table right now.");
  if (sleepWindowActive(dealer, h.victimAcct))
    throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  const amt = Math.floor(Number(amount));
  if (!(amt >= CASINO.POKER_MIN)) throw new GameError('min', `Table minimum is ${usd(CASINO.POKER_MIN)}.`);
  if (amt > limit) throw new GameError('limit', `They'll only play up to ${usd(limit)}.`);
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not that much in pocket.');
  if (Number(dealer.cash) < amt) throw new GameError('their_cash', "They can't cover it right now.");
  if (npcTier(h, 'madame') < 1) {
    if (Number(ch.nerve) < CASINO.DICE_NERVE) throw new GameError('nerve', 'Even cards take nerve.');
    ch.nerve = Number(ch.nerve) - CASINO.DICE_NERVE;
  }

  const { a, b, board } = dealPoker();
  const chScore = best7([...a, ...board]), dlScore = best7([...b, ...board]);
  const c = cmpHand(chScore, dlScore);
  const pot = amt * 2;
  const rake = Math.ceil(pot * CASINO.PVP_RAKE_BPS / 10000);
  let result: DomainValue;
  if (c === 0) result = 'push'; // a genuine tie — each keeps their stake, no rake, no money moves
  else {
    const win = c > 0;
    const winner = win ? ch : dealer, loser = win ? dealer : ch;
    loser.cash = Number(loser.cash) - amt;
    winner.cash = Number(winner.cash) + amt - rake; // their own stake never left; net +stake − rake
    await h.ledger(client, { characterId: loser.id, currency: 'cash', amount: -amt, reason: 'casino:pvp', counterparty: winner.id });
    await h.ledger(client, { characterId: winner.id, currency: 'cash', amount: amt - rake, reason: 'casino:pvp', counterparty: loser.id });
    await bumpVolume(client, pot);
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(rake / 2)]);
    result = win ? 'win' : 'loss';
  }
  if (result !== 'push') {
    await bumpStanding(client, h, ch, 'madame', 3, { action: 'fade' }); // back-room action is her favorite kind
  }
  await h.rngLog(client, ch.id, `casino:poker:${dealer.id}`, chScore[0], `${result} you[${handName(chScore)}] them[${handName(dlScore)}]`);
  await h.notify(client, dealer.id, 'poker_hand', { from: ch.name, amount: amt, theyWon: result === 'loss' });
  await h.track(client, ch.account_id, 'casino', { game: 'poker', amt, result });
  if (pot >= CASINO.HIGH_FEED && result !== 'push') bus.emit('streets', { type: 'highroller', who: `${ch.name} v ${dealer.name}`, amount: pot, win: result === 'win' });
  return { ok: true, game: 'poker', bet: amt, yourHole: a, theirHole: b, board,
    yourHand: handName(chScore), theirHand: handName(dlScore), result, rake: result === 'push' ? 0 : rake,
    net: result === 'win' ? amt - rake : result === 'loss' ? -amt : 0 };
}

const tourneyMs = () => Number(process.env.TOURNEY_MS) || CASINO.TOURNEY.REGISTER_MS; // TEST-ONLY env (SEARCH_MS pattern)
function deal7() { // an independent 7-card hand from a fresh shuffle (scales to any field — no shared board)
  const deck: DomainValue[] = [];
  for (let s = 0; s < 4; s++) for (let r = 2; r <= 14; r++) deck.push({ rank: r, suit: s });
  for (let i = deck.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; }
  return deck.slice(0, 7);
}

export async function enterTournament(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (jailed(ch)) throw new GameError('jailed', 'No cards in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape for the big table — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) throw new GameError('district', `The big table is on ${districtName(CASINO.DISTRICT)}.`, { district: CASINO.DISTRICT });
  const buyin = CASINO.TOURNEY.BUYIN;
  if (Number(ch.cash) < buyin) throw new GameError('cash', `The buy-in is ${usd(buyin)}.`);
  const st = (await client.query('SELECT current FROM poker_state WHERE id=1 FOR UPDATE')).rows[0];
  let t = st.current ? (await client.query("SELECT * FROM poker_tournaments WHERE id=$1 AND status='open' FOR UPDATE", [st.current])).rows[0] : null;
  if (!t) {
    const id = crypto.randomUUID();
    const resolvesAt = new Date(Date.now() + tourneyMs());
    const format = opts.bracket ? 'bracket' : 'showdown';
    await client.query("INSERT INTO poker_tournaments (id, status, resolves_at, pool, format) VALUES ($1,$2,$3,0,$4)", [id, 'open', resolvesAt, format]);
    await client.query('UPDATE poker_state SET current=$1 WHERE id=1', [id]);
    t = { id, status: 'open', resolves_at: resolvesAt, pool: 0, format };
  } else if (new Date(t.resolves_at) <= new Date()) {
    throw new GameError('closed', 'Registration has closed — the tournament is about to run. Try again after it settles.');
  }
  if ((await client.query('SELECT 1 FROM poker_entries WHERE tournament_id=$1 AND character_id=$2', [t.id, ch.id])).rows[0])
    throw new GameError('entered', "You're already seated at this tournament.");
  ch.cash = Number(ch.cash) - buyin;
  await client.query('INSERT INTO poker_entries (tournament_id, character_id, buyin) VALUES ($1,$2,$3)', [t.id, ch.id, buyin]);
  await client.query('UPDATE poker_tournaments SET pool = pool + $2 WHERE id=$1', [t.id, buyin]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -buyin, reason: 'casino:tourney:buyin', counterparty: t.id });
  await bumpStanding(client, h, ch, 'madame', 2); // seating a tournament is serious business
  const entrants = Number((await client.query('SELECT COUNT(*) n FROM poker_entries WHERE tournament_id=$1', [t.id])).rows[0].n);
  await h.track(client, ch.account_id, 'casino', { game: 'tourney', buyin });
  bus.emit('streets', { type: 'tourney_entry', who: ch.name, entrants });
  return { ok: true, game: 'tourney', tournament: t.id, buyin, pool: Number(t.pool) + buyin, entrants,
    format: t.format || 'showdown', minEntrants: CASINO.TOURNEY.MIN_ENTRANTS,
    closesSeconds: Math.max(0, Math.ceil((new Date(t.resolves_at).getTime() - Date.now()) / 1000)) };
}

export async function residentEnterTournament(client: PoolClientLike, r: DomainValue) {
  if (r.loc !== CASINO.DISTRICT) return null;            // must be at the Neon Mile, like a human
  const buyin = CASINO.TOURNEY.BUYIN;
  if (Number(r.cash) < buyin) return null;
  const st = (await client.query('SELECT current FROM poker_state WHERE id=1 FOR UPDATE')).rows[0];
  if (!st?.current) return null;                         // REACTIVE: only a tournament a human already opened
  const t = (await client.query("SELECT id, resolves_at FROM poker_tournaments WHERE id=$1 AND status='open' FOR UPDATE", [st.current])).rows[0];
  if (!t || new Date(t.resolves_at) <= new Date()) return null; // gone / closed → about to run
  const entrants = Number((await client.query('SELECT COUNT(*) n FROM poker_entries WHERE tournament_id=$1', [t.id])).rows[0].n);
  if (entrants >= POPULATION.EVENTS.TOURNEY_FIELD) return null;  // field is full — leave room for humans
  if ((await client.query('SELECT 1 FROM poker_entries WHERE tournament_id=$1 AND character_id=$2', [t.id, r.id])).rows[0]) return null;
  await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [r.id, buyin]);
  await client.query('INSERT INTO poker_entries (tournament_id, character_id, buyin) VALUES ($1,$2,$3)', [t.id, r.id, buyin]);
  await client.query('UPDATE poker_tournaments SET pool = pool + $2 WHERE id=$1', [t.id, buyin]);
  await ledger(client, { characterId: r.id, currency: 'cash', amount: -buyin, reason: 'casino:tourney:buyin', counterparty: t.id });
  return 'joined_tourney';
}

const bracketRoundMs = () => (process.env.BRACKET_ROUND_MS != null ? Number(process.env.BRACKET_ROUND_MS) : CASINO.BRACKET.ROUND_MS);
async function resolveBracketRound(client: PoolClientLike, t: DomainValue, entries: DomainValue) {
  const tid = t.id;
  if (t.next_round_at && new Date(t.next_round_at) > new Date()) return null; // the round clock paces the spectacle
  const clearCurrent = async () => { await client.query('UPDATE poker_state SET current=NULL WHERE id=1 AND current=$1', [tid]); };
  const live: DomainValue[] = [];
  let roundDead = 0;
  for (const e of entries) {
    if (e.eliminated) continue;
    if (e.alive) { live.push(e); continue; }
    await ledger(client, { currency: 'cash', amount: -Number(e.buyin), reason: 'casino:tourney:death', counterparty: tid });
    roundDead += Number(e.buyin);
    await client.query('UPDATE poker_entries SET eliminated=true WHERE tournament_id=$1 AND character_id=$2', [tid, e.character_id]);
  }
  const poolNow = Number(t.pool) - roundDead; // t.pool read at round start; deaths this round reduce it
  if (roundDead > 0) await client.query('UPDATE poker_tournaments SET pool = $2 WHERE id=$1', [tid, poolNow]);
  if (Number(t.round) === 0 && live.length < CASINO.TOURNEY.MIN_ENTRANTS) { // a short field refunds (round 0 only)
    for (const e of live) {
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [e.character_id, Number(e.buyin)]);
      await ledger(client, { characterId: e.character_id, currency: 'cash', amount: Number(e.buyin), reason: 'casino:tourney:refund', counterparty: tid });
      await notify(client, e.character_id, 'tourney_refund', { buyin: Number(e.buyin) });
    }
    await client.query("UPDATE poker_tournaments SET status='refunded' WHERE id=$1", [tid]);
    await clearCurrent();
    return { tournament: tid, refunded: live.length };
  }
  if (live.length <= CASINO.BRACKET.HEAT_SIZE) {
    if (live.length === 0) {
      if (poolNow > 0) {
        await ledger(client, { currency: 'cash', amount: -poolNow, reason: 'casino:tourney:death', counterparty: tid });
        await client.query('UPDATE poker_tournaments SET pool = 0 WHERE id=$1', [tid]);
      }
      await client.query("UPDATE poker_tournaments SET status='resolved' WHERE id=$1", [tid]);
      await clearCurrent();
      return { tournament: tid, round: Number(t.round), finalists: 0, stranded: poolNow };
    }
    const ranked = live.map((e: DomainValue) => { const cards = deal7(); const score = best7(cards); return { ...e, score, hand: handName(score) }; })
      .sort((a: DomainValue, b: DomainValue) => cmpHand(b.score, a.score));
    const livePool = poolNow; // pool net of every burned stake (this round + carried from prior rounds)
    const rake = Math.floor(livePool * CASINO.TOURNEY.RAKE_BPS / 10000);
    const net = livePool - rake;
    const frac = CASINO.TOURNEY.PAYOUTS.slice(0, ranked.length);
    const denom = frac.reduce((a: DomainValue, b: DomainValue) => a + b, 0) || 1;
    const placeShare = frac.map((f: DomainValue) => Math.floor(net * f / denom));
    const payouts = new Array(ranked.length).fill(0);
    for (let i = 0; i < ranked.length;) { // ties split the covered places' shares (the showdown rule)
      let j = i; while (j + 1 < ranked.length && cmpHand(ranked[j + 1].score, ranked[i].score) === 0) j++;
      let sum = 0; for (let p = i; p <= j; p++) sum += placeShare[p] || 0;
      const each = Math.floor(sum / (j - i + 1));
      for (let p = i; p <= j; p++) payouts[p] = each;
      i = j + 1;
    }
    let handedOut = 0;
    for (let i = 0; i < ranked.length; i++) {
      const e = ranked[i], payout = payouts[i];
      if (payout > 0) {
        handedOut += payout;
        await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [e.character_id, payout]);
        await ledger(client, { characterId: e.character_id, currency: 'cash', amount: payout, reason: 'casino:tourney:win', counterparty: tid });
      }
      await client.query('UPDATE poker_entries SET place=$3, hand=$4 WHERE tournament_id=$1 AND character_id=$2', [tid, e.character_id, i + 1, e.hand]);
      await notify(client, e.character_id, 'tourney_result', { place: i + 1, of: ranked.length, hand: e.hand, payout, bracket: true });
    }
    const totalTake = rake + (net - handedOut);
    if (totalTake > 0) {
      await ledger(client, { currency: 'cash', amount: -totalTake, reason: 'casino:tourney:take', counterparty: tid });
      await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(totalTake / 2)]);
    }
    let champHotLoot: Record<string, unknown> | null = null;
    if (ranked[0]) {
      await client.query('SAVEPOINT poker_bracket_hl');
      try {
        const champRow = (await client.query('SELECT * FROM characters WHERE id=$1', [ranked[0].character_id])).rows[0];
        const champAcct = champRow
          ? (await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [champRow.account_id])).rows[0]
          : null;
        if (champRow) {
          const hl = await rollActivityHotLoot(client, null, champRow as CharacterRecord, {
            source: 'poker_tourney',
            dropChance: 1.0,
            pityDelta: 1,
            minTier: 'rare',
            isHuman: !champAcct?.agent_flag,
          });
          champHotLoot = hl.drop;
        }
        await client.query('RELEASE SAVEPOINT poker_bracket_hl');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT poker_bracket_hl').catch(() => {});
      }
    }
    await client.query("UPDATE poker_tournaments SET status='resolved' WHERE id=$1", [tid]);
    await clearCurrent();
    await rngLog(client, ranked[0].character_id, `casino:bracket:${tid}`, ranked[0].score[0],
      `champion ${ranked[0].name} ${ranked[0].hand} · round ${t.round} final · pool $${livePool}`);
    await recordEventResult(client, { kind: 'poker', icon: '🃏', headline: `${ranked[0].name} wins the Poker Bracket with ${ranked[0].hand}`, winnerName: ranked[0].name, pool: livePool, detail: { hand: ranked[0].hand, bracket: true } });
    bus.emit('streets', { type: 'tourney_result', winner: ranked[0].name, hand: ranked[0].hand, pool: livePool, runners: entries.length, bracket: true });
    return { tournament: tid, round: Number(t.round), finalists: ranked.length, winner: ranked[0].name, take: totalTake, ...(champHotLoot ? { champHotLoot } : {}) };
  }
  const shuffled = [...live];
  for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]; }
  let cut = 0;
  for (let i = 0; i < shuffled.length; i += CASINO.BRACKET.HEAT_SIZE) {
    const heat = shuffled.slice(i, i + CASINO.BRACKET.HEAT_SIZE)
      .map((e: DomainValue) => { const cards = deal7(); const score = best7(cards); return { ...e, score, hand: handName(score) }; })
      .sort((a: DomainValue, b: DomainValue) => cmpHand(b.score, a.score));
    const keep = Math.min(CASINO.BRACKET.ADVANCE, heat.length); // a short tail heat still advances up to ADVANCE
    for (let k = 0; k < heat.length; k++) {
      const e = heat[k];
      if (k < keep) { await notify(client, e.character_id, 'bracket_advance', { round: Number(t.round) + 1, hand: e.hand }); continue; }
      cut++;
      await client.query('UPDATE poker_entries SET eliminated=true, hand=$3 WHERE tournament_id=$1 AND character_id=$2', [tid, e.character_id, e.hand]);
      await notify(client, e.character_id, 'bracket_out', { round: Number(t.round) + 1, hand: e.hand });
    }
  }
  const nextAt = new Date(Date.now() + bracketRoundMs());
  await client.query('UPDATE poker_tournaments SET round=$2, next_round_at=$3 WHERE id=$1', [tid, Number(t.round) + 1, nextAt]);
  await rngLog(client, live[0].character_id, `casino:bracket:${tid}`, Math.random(),
    `round ${Number(t.round) + 1} · ${live.length} in, ${live.length - cut} advance`);
  bus.emit('streets', { type: 'bracket_round', round: Number(t.round) + 1, remaining: live.length - cut });
  return { tournament: tid, round: Number(t.round) + 1, remaining: live.length - cut, cut };
}

export async function resolveTournament(client: PoolClientLike, tid: DomainValue) {
  const t0 = (await client.query('SELECT * FROM poker_tournaments WHERE id=$1', [tid])).rows[0];
  if (!t0 || t0.status !== 'open') return null;
  const entChars = (await client.query('SELECT character_id FROM poker_entries WHERE tournament_id=$1', [tid])).rows.map((r: DomainValue) => r.character_id).sort();
  const lockedChars = new Set<string>(entChars.map(String));
  for (const cid of entChars) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
  await client.query('SELECT current FROM poker_state WHERE id=1 FOR UPDATE');
  const t = (await client.query("SELECT * FROM poker_tournaments WHERE id=$1 AND status='open' FOR UPDATE", [tid])).rows[0];
  if (!t) return null;
  const extraChars = [...new Set(
    (await client.query('SELECT character_id FROM poker_entries WHERE tournament_id=$1', [tid])).rows.map((r: DomainValue) => String(r.character_id)),
  )].filter((cid) => !lockedChars.has(cid));
  if (extraChars.length > 0) {
    throw new GameError('contention', 'Tournament roster shifted before lock — retry.');
  }
  const pool = Number(t.pool);
  const entries = (await client.query(
    'SELECT e.character_id, e.buyin, e.eliminated, c.alive, c.name FROM poker_entries e LEFT JOIN characters c ON c.id=e.character_id WHERE e.tournament_id=$1', [tid])).rows;
  if ((t.format || 'showdown') === 'bracket') return resolveBracketRound(client, t, entries);
  let deadBurn = 0;
  const live: DomainValue[] = [];
  for (const e of entries) {
    if (e.alive) live.push(e);
    else { deadBurn += Number(e.buyin); await ledger(client, { currency: 'cash', amount: -Number(e.buyin), reason: 'casino:tourney:death', counterparty: tid }); }
  }
  const clearCurrent = async () => { await client.query('UPDATE poker_state SET current=NULL WHERE id=1 AND current=$1', [tid]); };
  if (live.length < CASINO.TOURNEY.MIN_ENTRANTS) { // not enough runners — refund the field, burn the dead
    for (const e of live) {
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [e.character_id, Number(e.buyin)]);
      await ledger(client, { characterId: e.character_id, currency: 'cash', amount: Number(e.buyin), reason: 'casino:tourney:refund', counterparty: tid });
      await notify(client, e.character_id, 'tourney_refund', { buyin: Number(e.buyin) });
    }
    await client.query("UPDATE poker_tournaments SET status='refunded' WHERE id=$1", [tid]);
    await clearCurrent();
    return { tournament: tid, refunded: live.length };
  }
  const ranked = live.map((e: DomainValue) => { const cards = deal7(); const score = best7(cards); return { ...e, score, hand: handName(score) }; })
    .sort((a: DomainValue, b: DomainValue) => cmpHand(b.score, a.score));
  const livePool = pool - deadBurn;
  const rake = Math.floor(livePool * CASINO.TOURNEY.RAKE_BPS / 10000);
  const net = livePool - rake;
  const frac = CASINO.TOURNEY.PAYOUTS.slice(0, ranked.length);
  const denom = frac.reduce((a: DomainValue, b: DomainValue) => a + b, 0) || 1;
  const placeShare = frac.map((f: DomainValue) => Math.floor(net * f / denom)); // share for places 0,1,2…
  const payouts = new Array(ranked.length).fill(0);
  for (let i = 0; i < ranked.length;) { // group ties: a run of equal hands splits the covered places' shares
    let j = i; while (j + 1 < ranked.length && cmpHand(ranked[j + 1].score, ranked[i].score) === 0) j++;
    let sum = 0; for (let p = i; p <= j; p++) sum += placeShare[p] || 0;
    const each = Math.floor(sum / (j - i + 1));
    for (let p = i; p <= j; p++) payouts[p] = each;
    i = j + 1;
  }
  let handedOut = 0;
  for (let i = 0; i < ranked.length; i++) {
    const e = ranked[i], payout = payouts[i];
    if (payout > 0) {
      handedOut += payout;
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [e.character_id, payout]);
      await ledger(client, { characterId: e.character_id, currency: 'cash', amount: payout, reason: 'casino:tourney:win', counterparty: tid });
    }
    await client.query('UPDATE poker_entries SET place=$3, hand=$4 WHERE tournament_id=$1 AND character_id=$2', [tid, e.character_id, i + 1, e.hand]);
    await notify(client, e.character_id, 'tourney_result', { place: i + 1, of: ranked.length, hand: e.hand, payout });
  }
  const totalTake = rake + (net - handedOut); // the rake + any rounding/unpaid remainder = the house cut
  if (totalTake > 0) {
    await ledger(client, { currency: 'cash', amount: -totalTake, reason: 'casino:tourney:take', counterparty: tid });
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(totalTake / 2)]); // half → the buyback, half burns
  }
  let champHotLoot: Record<string, unknown> | null = null;
  if (ranked[0]) {
    await client.query('SAVEPOINT poker_tourney_hl');
    try {
      const champRow = (await client.query('SELECT * FROM characters WHERE id=$1', [ranked[0].character_id])).rows[0];
      const champAcct = champRow
        ? (await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [champRow.account_id])).rows[0]
        : null;
      if (champRow) {
        const hl = await rollActivityHotLoot(client, null, champRow as CharacterRecord, {
          source: 'poker_tourney',
          dropChance: 1.0,
          pityDelta: 1,
          minTier: 'rare',
          isHuman: !champAcct?.agent_flag,
        });
        champHotLoot = hl.drop;
      }
      await client.query('RELEASE SAVEPOINT poker_tourney_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT poker_tourney_hl').catch(() => {});
    }
  }
  await client.query("UPDATE poker_tournaments SET status='resolved' WHERE id=$1", [tid]);
  await clearCurrent();
  await rngLog(client, ranked[0].character_id, `casino:tourney:${tid}`, ranked[0].score[0],
    `winner ${ranked[0].name} ${ranked[0].hand} · ${ranked.length} runners · pool $${pool}`);
  await recordEventResult(client, { kind: 'poker', icon: '🃏', headline: `${ranked[0].name} takes the Poker Tournament with ${ranked[0].hand} (${ranked.length} runners)`, winnerName: ranked[0].name, pool, detail: { hand: ranked[0].hand, runners: ranked.length } });
  bus.emit('streets', { type: 'tourney_result', winner: ranked[0].name, hand: ranked[0].hand, pool, runners: ranked.length });
  return { tournament: tid, runners: ranked.length, pool, winner: ranked[0].name, take: totalTake, ...(champHotLoot ? { champHotLoot } : {}) };
}

export async function sweepTournaments(pool: DbPool) {
  const due = (await pool.query("SELECT id FROM poker_tournaments WHERE status='open' AND resolves_at <= now() ORDER BY resolves_at")).rows;
  let resolved = 0;
  for (const { id } of due) {
    const client = await pool.connect();
    try { await client.query('BEGIN'); await resolveTournament(client, id); await client.query('COMMIT'); resolved++; }
    catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepTournaments]', id, e?.code || e?.message || e); } // 40P01 / transient → next tick retries; a PERSISTENT throw freezes this tournament's escrow → log it (the sweepAuctions poison-row precedent)
    finally { client.release(); }
  }
  return { resolved };
}

export async function denInfo(pool: DbPool, characterId: DomainValue) {
  const today = dayOf();
  const myStake = Number((await pool.query(
    `SELECT COALESCE(a.staked,0) s FROM characters c JOIN account_persistent a ON a.account_id=c.account_id WHERE c.id=$1`,
    [characterId])).rows[0]?.s || 0);
  const tickets = (await pool.query('SELECT day, pick, stake FROM numbers_tickets WHERE character_id=$1 ORDER BY day', [characterId])).rows
    .map((t: DomainValue) => ({ day: Number(t.day), pick: Number(t.pick), stake: Number(t.stake), matured: Number(t.day) < today }));
  const week = weekOf();
  const bet = (await pool.query('SELECT week, side, stake FROM fight_bets WHERE character_id=$1 ORDER BY week', [characterId])).rows
    .map((b: DomainValue) => ({ week: Number(b.week), side: b.side, stake: Number(b.stake), matured: Number(b.week) < week }));
  const trackBetRows = (await pool.query('SELECT day, race, runner, stake, odds FROM track_bets WHERE character_id=$1 ORDER BY day', [characterId])).rows;
  const trackBets: DomainValue[] = [];
  for (const t of trackBetRows) {
    const f: DomainValue = trackFieldOf(t.race, Number(t.day), await entriesFor(pool, t.race, Number(t.day)));
    const r = f ? f[Number(t.runner)] : null;
    trackBets.push({ day: Number(t.day), race: t.race, runner: Number(t.runner), post: r?.post, name: r?.name,
      odds: t.odds != null ? Number(t.odds) : r?.odds, stake: Number(t.stake), matured: Number(t.day) < today });
  }
  const myTrackEntries = (await pool.query('SELECT race, post, racer_name, form FROM track_entries WHERE character_id=$1 AND day=$2', [characterId, today])).rows
    .map((e: DomainValue) => ({ race: e.race, post: Number(e.post) + 1, racer: e.racer_name, form: Number(e.form) }));
  const nowMs = Date.now();
  const faders = (await pool.query(
    `SELECT c.id, c.name, c.fade_limit, vp.expires_at AS velvet_expires_at
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
       LEFT JOIN casino_velvet_passes vp ON vp.account_id = c.account_id
      WHERE c.alive AND c.fade_limit IS NOT NULL AND c.loc=$1 AND c.id<>$2
        AND (c.jail_until IS NULL OR c.jail_until <= now())
        AND (c.hosp_until IS NULL OR c.hosp_until <= now())
        AND (c.safe_until IS NULL OR c.safe_until <= now())
        AND (c.witpro_until IS NULL OR c.witpro_until <= now())
        AND (c.sleep_until IS NULL OR c.sleep_until <= now() OR (c.wanted_until IS NOT NULL AND c.wanted_until > now()) OR COALESCE(ap.rat, false))
      ORDER BY c.fade_limit DESC LIMIT 20`,
    [CASINO.DISTRICT, characterId])).rows.map((f: DomainValue) => {
    const cap = (f.velvet_expires_at && new Date(f.velvet_expires_at).getTime() > nowMs) ? CASINO.HIGH_MAX : CASINO.MAX_BET;
    return { id: f.id, name: f.name, fadeLimit: Math.min(Math.floor(Number(f.fade_limit)), cap) };
  });
  const bj = (await pool.query('SELECT bet, dbl, player, dealer FROM blackjack_hands WHERE character_id=$1', [characterId])).rows[0];
  const hand = bj ? (() => { const p = parseCards(bj.player), d = parseCards(bj.dealer);
    return { bet: Number(bj.bet), doubled: !!bj.dbl, player: p, playerTotal: handValue(p).total, dealerUp: d[0], canDouble: p.length === 2 && !bj.dbl }; })() : null;
  const pokerTables = (await pool.query(
    `SELECT c.id, c.name, c.poker_limit, vp.expires_at AS velvet_expires_at
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
       LEFT JOIN casino_velvet_passes vp ON vp.account_id = c.account_id
      WHERE c.alive AND c.poker_limit IS NOT NULL AND c.loc=$1 AND c.id<>$2
        AND (c.jail_until IS NULL OR c.jail_until <= now())
        AND (c.hosp_until IS NULL OR c.hosp_until <= now())
        AND (c.safe_until IS NULL OR c.safe_until <= now())
        AND (c.witpro_until IS NULL OR c.witpro_until <= now())
        AND (c.sleep_until IS NULL OR c.sleep_until <= now() OR (c.wanted_until IS NOT NULL AND c.wanted_until > now()) OR COALESCE(ap.rat, false))
      ORDER BY c.poker_limit DESC LIMIT 20`,
    [CASINO.DISTRICT, characterId])).rows.map((f: DomainValue) => {
    const cap = (f.velvet_expires_at && new Date(f.velvet_expires_at).getTime() > nowMs) ? CASINO.HIGH_MAX : CASINO.MAX_BET;
    return { id: f.id, name: f.name, limit: Math.min(Math.floor(Number(f.poker_limit)), cap) };
  });
  const st = (await pool.query('SELECT current FROM poker_state WHERE id=1')).rows[0];
  const tr = st?.current ? (await pool.query("SELECT * FROM poker_tournaments WHERE id=$1 AND status='open'", [st.current])).rows[0] : null;
  const tourney = tr ? {
    open: true,
    id: tr.id, pool: Number(tr.pool),
    entrants: Number((await pool.query('SELECT COUNT(*) n FROM poker_entries WHERE tournament_id=$1', [tr.id])).rows[0].n),
    seated: !!(await pool.query('SELECT 1 FROM poker_entries WHERE tournament_id=$1 AND character_id=$2', [tr.id, characterId])).rows[0],
    closesSeconds: Math.max(0, Math.ceil((new Date(tr.resolves_at).getTime() - Date.now()) / 1000)),
    format: tr.format || 'showdown', round: Number(tr.round || 0), // THE BRACKET surfaces live
    remaining: (tr.format === 'bracket' && Number(tr.round || 0) > 0)
      ? Number((await pool.query('SELECT COUNT(*) n FROM poker_entries e JOIN characters c ON c.id=e.character_id AND c.alive WHERE e.tournament_id=$1 AND NOT e.eliminated', [tr.id])).rows[0].n) : null,
    buyin: CASINO.TOURNEY.BUYIN, payouts: CASINO.TOURNEY.PAYOUTS, minEntrants: CASINO.TOURNEY.MIN_ENTRANTS,
  } : { buyin: CASINO.TOURNEY.BUYIN, payouts: CASINO.TOURNEY.PAYOUTS, minEntrants: CASINO.TOURNEY.MIN_ENTRANTS, open: false };
  const vpRow = (await pool.query(
    `SELECT vp.expires_at FROM characters c
       LEFT JOIN casino_velvet_passes vp ON vp.account_id = c.account_id
      WHERE c.id=$1`,
    [characterId],
  )).rows[0];
  const vpExpMs = vpRow?.expires_at ? new Date(vpRow.expires_at).getTime() : 0;
  const vpActive = vpExpMs > Date.now();
  const neonSpeakeasyComp = await neonSpeakeasyCompOf(pool).catch(() => ({
    active: false, district: 'neon' as const, clubName: null, ownerName: null, cellarUnits: 0, energyComp: 0,
  }));
  const openLoanRow = await pool.query<{ n: string | number }>(
    "SELECT COUNT(*)::int AS n FROM loans WHERE status='open' AND borrower_character IS NULL AND offered_to IS NULL",
  ).then((r) => r.rows[0]).catch(() => ({ n: 0 }));
  const openLoanOffers = Math.max(0, Number(openLoanRow?.n || 0));
  return {
    district: CASINO.DISTRICT,
    neonSpeakeasyComp,
    creditBridge: {
      openLoanOffers,
      tab: 'loans',
      note: openLoanOffers > 0
        ? `${openLoanOffers} open street loan offer(s) ready on /v1/loans if your roll runs thin.`
        : 'Need backing for the high-stakes room? Check /v1/loans for street credit.',
    },
    velvetRope: {
      active: vpActive,
      expiresSeconds: vpActive ? Math.max(0, Math.ceil((vpExpMs - Date.now()) / 1000)) : 0,
      cost: VELVET_PASS_COST,
    },
    dice: { minBet: CASINO.MIN_BET, maxBet: CASINO.MAX_BET, pays: '1:1 pass line',
      highStakes: { level: CASINO.HIGH_LVL, maxBet: CASINO.HIGH_MAX,
        stakeOmr: ACCESS_STAKE.HIGH_OMR, staked: myStake, stakeMet: vpActive || myStake >= ACCESS_STAKE.HIGH_OMR } },
    numbers: { min: CASINO.NUMBERS_MIN, max: CASINO.NUMBERS_MAX, pays: `${CASINO.NUMBERS_PAYOUT}:1`,
      nearBand: CASINO.NUMBERS_NEAR_BAND, nearMult: CASINO.NUMBERS_NEAR_MULT,
      yesterday: numbersDrawOf(today - 1) },
    fair: await fairSummary(pool),
    jackpot: { pot: Math.floor(Number((await pool.query('SELECT jackpot FROM den_volume WHERE id=1')).rows[0]?.jackpot || 0)),
      feedBps: CASINO.JACKPOT_BPS, winBps: CASINO.JACKPOT_WIN_BPS },
    tickets,
    fight: { ...boutOf(week), max: CASINO.FIGHT_MAX, myBets: bet },
    track: { ...(await trackCard(pool, today)), minBet: CASINO.TRACK.MIN_BET, maxBet: CASINO.TRACK.MAX_BET, edgeBps: Math.round(CASINO.TRACK.EDGE * 10000),
      playerSlots: CASINO.TRACK.PLAYER_SLOTS, entryFee: CASINO.TRACK.ENTRY_FEE, myBets: trackBets, myEntries: myTrackEntries },
    backroom: { rakeBps: CASINO.PVP_RAKE_BPS, faders },
    blackjack: { minBet: CASINO.MIN_BET, maxBet: CASINO.MAX_BET, pays: `${CASINO.BJ_PAYS_BPS / 10000 * 2}:2 on a natural`, hand },
    poker: { min: CASINO.POKER_MIN, maxBet: CASINO.MAX_BET, rakeBps: CASINO.PVP_RAKE_BPS, tables: pokerTables },
    tournament: tourney,
    futurity: await futurityInfo(pool, characterId),
  };
}

export const casinoBoard = denInfo;

// ══════════ PARIMUTUEL SYNDICATE WAR & TURF BOOK (Wave 8 Pillar 8) ══════════
export interface WarBookPoolSpec {
  readonly eventKind: string;
  readonly refId: string;
  readonly sideA: string;
  readonly sideAName: string;
  readonly sideB: string;
  readonly sideBName: string;
  readonly closesAt: Date;
}

export async function recordWarBookBelligerent(
  client: PoolClientLike,
  poolIdOrRefId: DomainValue,
  accountId: DomainValue,
  gangId?: DomainValue,
  refId?: DomainValue,
): Promise<void> {
  const keyScope = String(poolIdOrRefId || '').trim();
  const acct = String(accountId || '').trim();
  if (!keyScope || !acct) return;
  const rowId = `war_book_roster:${keyScope}:${acct}`;
  await client.query(
    `INSERT INTO telemetry (id, account_id, event, props)
     VALUES ($1, $2, 'war_book_roster', $3)
     ON CONFLICT (id) DO NOTHING`,
    [rowId, acct, JSON.stringify({ scope: keyScope, ...(refId ? { refId: String(refId) } : {}), ...(gangId ? { gangId: String(gangId) } : {}) })],
  );
  if (gangId) {
    await client.query(
      `INSERT INTO bounty_gang_roster (target_character, kind, gang_id, character_id)
       VALUES ($1, 'war_book', $2, $3)
       ON CONFLICT (target_character, kind, character_id) DO NOTHING`,
      [keyScope, String(gangId), acct],
    );
  }
}

export async function hasOpenWarBookConflict(
  client: Queryable,
  accountId: DomainValue,
  gangId: DomainValue,
): Promise<boolean> {
  if (!accountId || !gangId) return false;
  const row = (await client.query(
    `SELECT 1
       FROM war_book_bets b
       JOIN war_book_pools p ON p.id = b.pool_id
      WHERE p.status = 'open'
        AND b.account_id = $1
        AND (p.side_a = $2 OR p.side_b = $2)
      LIMIT 1`,
    [String(accountId), String(gangId)],
  )).rows[0];
  return Boolean(row);
}

async function snapshotWarBookRoster(
  client: PoolClientLike,
  poolId: string,
  refId: string,
  sideA: string,
  sideB: string,
): Promise<void> {
  const members = (await client.query(
    `SELECT DISTINCT c.account_id, gm.gang_id
       FROM gang_members gm
       JOIN characters c ON c.id = gm.character_id
      WHERE gm.gang_id IN ($1, $2) AND c.account_id IS NOT NULL`,
    [sideA, sideB],
  )).rows;
  for (const m of members) {
    if (!m.account_id) continue;
    await recordWarBookBelligerent(client, poolId, m.account_id, m.gang_id, refId);
  }
}

export async function openWarBookPool(client: PoolClientLike, spec: WarBookPoolSpec) {
  const existing = (await client.query(
    "SELECT * FROM war_book_pools WHERE ref_id=$1 AND status='open' LIMIT 1",
    [String(spec.refId)],
  )).rows[0];
  if (existing) {
    await snapshotWarBookRoster(client, String(existing.id), String(existing.ref_id), String(existing.side_a), String(existing.side_b));
    return {
      id: String(existing.id),
      eventKind: String(existing.event_kind),
      refId: String(existing.ref_id),
      sideA: String(existing.side_a),
      sideAName: String(existing.side_a_name),
      sideB: String(existing.side_b),
      sideBName: String(existing.side_b_name),
      closesAt: new Date(existing.closes_at),
    };
  }
  const id = 'wb_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
  await client.query(
    `INSERT INTO war_book_pools (id, event_kind, ref_id, side_a, side_a_name, side_b, side_b_name, status, closes_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', $8)`,
    [id, spec.eventKind, spec.refId, spec.sideA, spec.sideAName, spec.sideB, spec.sideBName, spec.closesAt],
  );
  await snapshotWarBookRoster(client, id, String(spec.refId), String(spec.sideA), String(spec.sideB));
  return { id, ...spec };
}

export async function settleWarBookPool(
  client: PoolClientLike,
  refId: DomainValue,
  winnerSide: DomainValue = null,
  inMemoryActor: CharacterRecord | CharacterRecord[] | null = null,
) {
  const refKey = String(refId || '');
  const actors = Array.isArray(inMemoryActor)
    ? inMemoryActor.filter(Boolean)
    : (inMemoryActor ? [inMemoryActor] : []);
  const actorIds = new Set(actors.map((act) => String(act.id)));
  const openPools = (await client.query(
    "SELECT id FROM war_book_pools WHERE ref_id=$1 AND status='open' ORDER BY id",
    [refKey],
  )).rows;
  if (!openPools.length) return { settled: 0 };
  const openPoolIds = openPools.map((r: DomainRow) => String(r.id));
  const ph = openPoolIds.map((_: string, i: number) => `$${i + 1}`).join(',');
  const preBettors = [...new Set(
    (await client.query(
      `SELECT DISTINCT character_id FROM war_book_bets WHERE pool_id IN (${ph})`,
      openPoolIds,
    )).rows.map((r: DomainRow) => String(r.character_id)),
  )].filter((cid) => !actorIds.has(cid)).sort();
  const lockedBettors = new Set<string>(actorIds);
  const aliveByChar = new Map<string, boolean>();
  for (const act of actors) {
    const row = (await client.query('SELECT alive FROM characters WHERE id=$1', [act.id])).rows[0];
    aliveByChar.set(String(act.id), Boolean(row?.alive));
  }
  for (const cid of preBettors) {
    const row = (await client.query('SELECT alive FROM characters WHERE id=$1 FOR UPDATE', [cid])).rows[0];
    lockedBettors.add(cid);
    aliveByChar.set(cid, Boolean(row?.alive));
  }
  const pools = (await client.query(
    "SELECT * FROM war_book_pools WHERE ref_id=$1 AND status='open' ORDER BY id FOR UPDATE",
    [refKey],
  )).rows;
  if (!pools.length) return { settled: 0 };
  let settled = 0;
  for (const p of pools) {
    const bets = (await client.query(
      'SELECT b.* FROM war_book_bets b WHERE b.pool_id=$1 ORDER BY b.id FOR UPDATE',
      [p.id],
    )).rows;
    if (bets.some((b: DomainRow) => !lockedBettors.has(String(b.character_id)))) {
      throw new GameError('contention', 'War book bet roster shifted before lock — retry.');
    }
    const liveBets: DomainRow[] = [];
    for (const b of bets) {
      const amt = Math.max(0, Math.floor(Number(b.amount || 0)));
      const isAlive = aliveByChar.get(String(b.character_id)) === true;
      if (!isAlive) {
        if (amt > 0) {
          await ledger(client, { characterId: null, currency: 'cash', amount: -amt, reason: 'war_book:death', counterparty: p.id });
        }
      } else if (amt > 0) {
        liveBets.push(b);
      }
    }
    const creditBettor = async (charId: string, amt: number, reason: string) => {
      if (amt <= 0) return;
      const matched = actors.filter((act) => act && act.id === charId);
      if (matched.length) {
        await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amt]);
        for (const act of matched) act.cash = Number(act.cash) + amt;
        await ledger(client, { characterId: charId, currency: 'cash', amount: amt, reason, counterparty: p.id });
        return;
      }
      const paid = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [charId, amt]);
      if (paid.rowCount) {
        await ledger(client, { characterId: charId, currency: 'cash', amount: amt, reason, counterparty: p.id });
      } else {
        await ledger(client, { characterId: null, currency: 'cash', amount: -amt, reason: 'war_book:death', counterparty: p.id });
      }
    };

    let winSide = (winnerSide && (String(winnerSide) === String(p.side_a) || String(winnerSide) === String(p.side_b)))
      ? String(winnerSide)
      : null;
    if (winSide && String(p.event_kind) === 'war') {
      const loserSide = winSide === String(p.side_a) ? String(p.side_b) : String(p.side_a);
      const loserExists = Boolean((await client.query('SELECT 1 FROM gangs WHERE id=$1 LIMIT 1', [loserSide])).rows[0]);
      if (!loserExists) {
        const hasHistory = Boolean((await client.query('SELECT 1 FROM family_war_history WHERE war_id=$1 LIMIT 1', [String(p.ref_id)])).rows[0]);
        if (!hasHistory) {
          winSide = null; // R2-H6-005: void/refund War Book pools terminated via dissolve forfeit (anti shell-gang fixing)
        }
      }
    }
    const winBets = winSide ? liveBets.filter((b: DomainRow) => String(b.side) === winSide) : [];

    if (!winSide || winBets.length === 0) {
      for (const b of liveBets) {
        await creditBettor(String(b.character_id), Math.floor(Number(b.amount)), 'war_book:refund');
      }
      await client.query(
        'UPDATE war_book_pools SET status=$2, winner_side=$3, settled_at=now() WHERE id=$1',
        [p.id, winSide ? 'settled' : 'refunded', winSide],
      );
      await client.query(
        "DELETE FROM bounty_gang_roster WHERE kind='war_book' AND target_character IN ($1, $2)",
        [String(p.id), String(p.ref_id)],
      );
      settled++;
      continue;
    }

    const totalPool = liveBets.reduce((s: number, b: DomainRow) => s + Math.floor(Number(b.amount)), 0);
    const winPool = winBets.reduce((s: number, b: DomainRow) => s + Math.floor(Number(b.amount)), 0);
    const totalLose = Math.max(0, totalPool - winPool);
    if (totalLose <= 0) {
      // Unopposed winners get 100% principal refunded with zero rake loss.
      for (const b of winBets) {
        await creditBettor(String(b.character_id), Math.floor(Number(b.amount)), 'war_book:refund');
      }
      await client.query(
        "UPDATE war_book_pools SET status='settled', winner_side=$2, settled_at=now() WHERE id=$1",
        [p.id, winSide],
      );
      await client.query(
        "DELETE FROM bounty_gang_roster WHERE kind='war_book' AND target_character IN ($1, $2)",
        [String(p.id), String(p.ref_id)],
      );
      settled++;
      continue;
    }
    const rake = Math.floor(totalLose * 0.05);
    const distributable = totalPool - rake;
    const purseWanted = Math.floor(totalLose * 0.01);
    let pursePaid = 0;
    if (purseWanted > 0) {
      const gUpd = await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [winSide, purseWanted]);
      if (gUpd.rowCount) {
        pursePaid = purseWanted;
        await ledger(client, { characterId: null, currency: 'cash', amount: pursePaid, reason: 'war_book:purse', counterparty: winSide });
      }
    }
    let winsPaid = 0;
    for (const b of winBets) {
      const share = Math.floor(distributable * Math.floor(Number(b.amount)) / winPool);
      if (share > 0) {
        await creditBettor(String(b.character_id), share, 'war_book:win');
        winsPaid += share;
      }
    }
    const take = totalPool - winsPaid - pursePaid;
    if (take > 0) {
      await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [take]);
      await ledger(client, { characterId: null, currency: 'cash', amount: -take, reason: 'war_book:take', counterparty: p.id });
    }
    await client.query(
      "UPDATE war_book_pools SET status='settled', winner_side=$2, settled_at=now() WHERE id=$1",
      [p.id, winSide],
    );
    await client.query(
      "DELETE FROM bounty_gang_roster WHERE kind='war_book' AND target_character IN ($1, $2)",
      [String(p.id), String(p.ref_id)],
    );
    settled++;
  }
  return { settled };
}

export async function warBookBoard(db: Queryable, ch: CharacterRecord | null = null) {
  const pools = (await db.query(
    `SELECT * FROM war_book_pools
      ORDER BY CASE WHEN status='open' THEN 0 ELSE 1 END, created_at DESC
      LIMIT 25`,
  )).rows;
  const poolIds = pools.map((p: DomainRow) => String(p.id));
  const totalsByPoolSide = new Map<string, number>();
  const myBetsByPool = new Map<string, Array<{ id: string; side: string; amount: number }>>();
  if (poolIds.length) {
    const ph = poolIds.map((_: string, i: number) => `$${i + 1}`).join(',');
    const sumRows = (await db.query(
      `SELECT pool_id, side, COALESCE(SUM(amount), 0) AS total
         FROM war_book_bets
        WHERE pool_id IN (${ph})
        GROUP BY pool_id, side`,
      poolIds,
    )).rows;
    for (const r of sumRows) {
      totalsByPoolSide.set(`${r.pool_id}:${r.side}`, Math.floor(Number(r.total)));
    }
    if (ch?.id) {
      const ph2 = poolIds.map((_: string, i: number) => `$${i + 2}`).join(',');
      const myRows = (await db.query(
        `SELECT id, pool_id, side, amount
           FROM war_book_bets
          WHERE character_id = $1 AND pool_id IN (${ph2})
          ORDER BY created_at DESC`,
        [ch.id, ...poolIds],
      )).rows;
      for (const r of myRows) {
        const list = myBetsByPool.get(String(r.pool_id)) || [];
        list.push({ id: String(r.id), side: String(r.side), amount: Math.floor(Number(r.amount)) });
        myBetsByPool.set(String(r.pool_id), list);
      }
    }
  }
  const nowMs = Date.now();
  return {
    minBet: CASINO.MIN_BET,
    maxBet: CASINO.MAX_BET,
    velvetMaxBet: CASINO.HIGH_MAX,
    rakeBps: 500,
    pools: pools.map((p: DomainRow) => {
      const totalA = totalsByPoolSide.get(`${p.id}:${p.side_a}`) || 0;
      const totalB = totalsByPoolSide.get(`${p.id}:${p.side_b}`) || 0;
      return {
        id: p.id,
        eventKind: p.event_kind,
        refId: p.ref_id,
        sideA: p.side_a,
        sideAName: p.side_a_name,
        sideB: p.side_b,
        sideBName: p.side_b_name,
        status: p.status,
        winnerSide: p.winner_side || null,
        closesSeconds: p.status === 'open' ? Math.max(0, Math.ceil((new Date(p.closes_at).getTime() - nowMs) / 1000)) : 0,
        totalA,
        totalB,
        totalPool: totalA + totalB,
        myBets: myBetsByPool.get(String(p.id)) || [],
      };
    }),
  };
}

export async function placeWarBookBet(
  ch: CharacterRecord,
  poolId: DomainValue,
  side: DomainValue,
  amount: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No betting the war book from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to bet the war book — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const p = (await client.query('SELECT * FROM war_book_pools WHERE id=$1 FOR UPDATE', [String(poolId || '')])).rows[0];
  if (!p || p.status !== 'open') throw new GameError('closed', 'That war book pool is no longer open.');
  if (new Date(p.closes_at).getTime() <= Date.now()) {
    throw new GameError('closed', 'Betting on that war has closed.');
  }
  if (String(p.event_kind) === 'war') {
    const gRows = (await client.query(
      'SELECT id, war_with, war_until FROM gangs WHERE id IN ($1, $2)',
      [String(p.side_a), String(p.side_b)],
    )).rows;
    const gA = gRows.find((r: DomainRow) => String(r.id) === String(p.side_a));
    const gB = gRows.find((r: DomainRow) => String(r.id) === String(p.side_b));
    const nowMs = Date.now();
    const activeA = Boolean(gA && String(gA.war_with || '') === String(p.side_b) && gA.war_until && new Date(gA.war_until).getTime() > nowMs);
    const activeB = Boolean(gB && String(gB.war_with || '') === String(p.side_a) && gB.war_until && new Date(gB.war_until).getTime() > nowMs);
    if (!activeA || !activeB) {
      throw new GameError('closed', 'That syndicate war is no longer active.');
    }
  }
  const rawSide = String(side || '').trim();
  const chosenSide = rawSide === 'a' ? String(p.side_a) : rawSide === 'b' ? String(p.side_b) : rawSide;
  if (chosenSide !== String(p.side_a) && chosenSide !== String(p.side_b)) {
    throw new GameError('bad_side', 'Back one of the two belligerents in this pool.');
  }
  const liveGangRow = (await client.query(
    `SELECT gm.gang_id FROM gang_members gm
       JOIN characters c ON c.id = gm.character_id AND c.alive
      WHERE c.account_id = $1
      LIMIT 1`,
    [ch.account_id],
  )).rows[0];
  const myGang = liveGangRow?.gang_id || h.owned?.gangId || null;
  if (myGang && (myGang === String(p.side_a) || myGang === String(p.side_b))) {
    throw new GameError('conflict', 'Belligerent family members cannot bet on their own syndicate war.');
  }
  const snapConflict = (await client.query(
    `SELECT 1 FROM telemetry
      WHERE event = 'war_book_roster'
        AND account_id = $1
        AND id IN ($2, $3)
      LIMIT 1`,
    [String(ch.account_id), `war_book_roster:${String(p.id)}:${String(ch.account_id)}`, `war_book_roster:${String(p.ref_id)}:${String(ch.account_id)}`],
  )).rows[0];
  if (snapConflict) {
    throw new GameError('conflict', 'Accounts that belonged to a belligerent family during this war cannot bet on its outcome.');
  }
  const rosterConflict = (await client.query(
    `SELECT 1 FROM bounty_gang_roster
      WHERE kind = 'war_book'
        AND target_character IN ($1, $2)
        AND character_id IN ($3, $4)
      LIMIT 1`,
    [String(p.id), String(p.ref_id), String(ch.id), String(ch.account_id)],
  )).rows[0];
  if (rosterConflict) {
    throw new GameError('conflict', 'Accounts that belonged to a belligerent family during this war cannot bet on its outcome.');
  }
  if (String(p.event_kind) === 'war') {
    const contribConflict = (await client.query(
      `SELECT 1
         FROM family_war_contributions fwc
         JOIN characters c ON c.id = fwc.character_id
        WHERE fwc.war_id = $1 AND c.account_id = $2
        LIMIT 1`,
      [String(p.ref_id), String(ch.account_id)],
    )).rows[0];
    if (contribConflict) {
      throw new GameError('conflict', 'Accounts that participated in this syndicate war cannot bet on its outcome.');
    }
  }
  const oppositeBet = (await client.query(
    'SELECT 1 FROM war_book_bets WHERE pool_id=$1 AND account_id=$2 AND side<>$3 LIMIT 1',
    [p.id, ch.account_id, chosenSide],
  )).rows[0];
  if (oppositeBet) {
    throw new GameError('conflict', 'You already hold tickets on the opposing side of this war.');
  }
  const velvet = await hasVelvetPass(client, ch.account_id);
  const maxBet = velvet ? CASINO.HIGH_MAX : CASINO.MAX_BET;
  const amt = parseStrictInt(amount, 'amount', 'Enter a whole-dollar war book amount.');
  if (amt < CASINO.MIN_BET) {
    throw new GameError('min', `Minimum war book ticket is ${usd(CASINO.MIN_BET)}.`);
  }
  const priorStake = Number((await client.query(
    'SELECT COALESCE(SUM(amount), 0) AS s FROM war_book_bets WHERE pool_id=$1 AND account_id=$2',
    [p.id, ch.account_id],
  )).rows[0]?.s || 0);
  if (priorStake + amt > maxBet) {
    throw new GameError('max', `Maximum cumulative war book stake on one pool is ${usd(maxBet)} (already holding ${usd(priorStake)}).`);
  }
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not that much in pocket.');
  ch.cash = Number(ch.cash) - amt;
  const betId = 'wbb_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
  await client.query(
    'INSERT INTO war_book_bets (id, pool_id, character_id, account_id, side, amount) VALUES ($1, $2, $3, $4, $5, $6)',
    [betId, p.id, ch.id, ch.account_id, chosenSide, amt],
  );
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'war_book:bet', counterparty: p.id });
  return {
    ok: true,
    op: 'war_book_bet',
    betId,
    poolId: p.id,
    side: chosenSide,
    sideName: chosenSide === String(p.side_a) ? p.side_a_name : p.side_b_name,
    amount: amt,
  };
}
