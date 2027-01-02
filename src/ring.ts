import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// RING POKER (casino step five — design omerta-deep-deferred-design.md §D). True multi-way
import crypto from 'node:crypto';
import { GameError, bumpMastery, bus, ledger, notify } from './game.ts';
import { CASINO, levelOf, jailed, hospitalized, safeHoused, witproActive, usd, districtName } from './rules.ts';
import { best7, cmpHand, handName } from './casino.ts';
import { marriedPartnerAccount } from './dynasty.ts';

const uid = () => crypto.randomUUID();
const turnMs = () => (process.env.RING_TURN_MS != null ? Number(process.env.RING_TURN_MS) : CASINO.RING.TURN_MS); // TEST-ONLY env
const J = (x: DomainValue) => JSON.stringify(x);
const P = (x: DomainValue) => (x ? JSON.parse(x) : null);

function shuffle52() {
  const deck: DomainValue[] = [];
  for (let s = 0; s < 4; s++) for (let r = 2; r <= 14; r++) deck.push([r, s]);
  for (let i = deck.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; }
  return deck;
}
const asCards = (arr: DomainValue) => arr.map(([rank, suit]: DomainValue) => ({ rank, suit }));

function parseDeckState(raw: DomainValue): { cards: DomainValue[]; deadContribs: number[] } {
  const parsed = P(raw);
  if (Array.isArray(parsed)) return { cards: parsed, deadContribs: [] };
  if (parsed && typeof parsed === 'object') {
    const cards = Array.isArray(parsed.cards) ? parsed.cards : [];
    const deadContribs = Array.isArray(parsed.deadContribs)
      ? parsed.deadContribs
        .map((n: DomainValue) => Math.max(0, Math.floor(Number(n) || 0)))
        .filter((n: number) => n > 0)
      : [];
    return { cards, deadContribs };
  }
  return { cards: [], deadContribs: [] };
}

function serializeDeckState(cards: DomainValue[], deadContribs: number[]): string {
  return deadContribs.length ? J({ cards, deadContribs }) : J(cards);
}

function recordDeadContrib(t: DomainValue, contributed: DomainValue) {
  const c = Math.max(0, Math.floor(Number(contributed || 0)));
  if (!t.street || c <= 0) return;
  const st = parseDeckState(t.deck);
  st.deadContribs.push(c);
  t.deck = serializeDeckState(st.cards, st.deadContribs);
}

function assertRingActorEligible(ch: CharacterRecord) {
  if (jailed(ch)) throw new GameError('jailed', 'No cards in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to sit at the table — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== CASINO.DISTRICT) {
    throw new GameError('district', `The back room is on ${districtName(CASINO.DISTRICT)}.`, { district: CASINO.DISTRICT });
  }
}

async function assertNoRingCollusion(
  client: PoolClientLike,
  participants: ReadonlyArray<{ characterId: string; accountId: string }>,
): Promise<void> {
  if (participants.length < 2) return;
  const charIds = [...new Set(participants.map((p) => String(p.characterId || '')).filter(Boolean))];
  const acctIds = participants.map((p) => String(p.accountId || '')).filter(Boolean);
  const uniqAccts = [...new Set(acctIds)];
  if (uniqAccts.length < acctIds.length) {
    throw new GameError('collusion', 'Multiple characters from the same house cannot play at the same poker table.');
  }
  if (charIds.length >= 2) {
    const cPh = charIds.map((_, i) => `$${i + 1}`).join(',');
    const gangRows = (await client.query(
      `SELECT character_id, gang_id FROM gang_members WHERE character_id IN (${cPh})`,
      charIds,
    )).rows;
    const seenGangs = new Set<string>();
    for (const r of gangRows) {
      const gid = String(r.gang_id || '');
      if (!gid) continue;
      if (seenGangs.has(gid)) {
        throw new GameError('family', "They're family — no family action at the same poker table.");
      }
      seenGangs.add(gid);
    }
  }
  if (uniqAccts.length >= 2) {
    const aPh = uniqAccts.map((_, i) => `$${i + 1}`).join(',');
    const crewRows = (await client.query(
      `SELECT account_id, crew_id FROM crew_members WHERE account_id IN (${aPh})`,
      uniqAccts,
    )).rows;
    const seenCrews = new Set<string>();
    for (const r of crewRows) {
      const cid = String(r.crew_id || '');
      if (!cid) continue;
      if (seenCrews.has(cid)) {
        throw new GameError('crew', "They're in your crew — no crew action at the same poker table.");
      }
      seenCrews.add(cid);
    }
    const cohortRows = (await client.query(
      `SELECT a.id AS account_id, a.auth_subject, COALESCE(ap.agent_flag, false) AS agent_flag
         FROM accounts a
         LEFT JOIN account_persistent ap ON ap.account_id = a.id
        WHERE a.id IN (${aPh})`,
      uniqAccts,
    )).rows;
    let hasHuman = false;
    let hasExternalAgent = false;
    for (const r of cohortRows) {
      const isHouseAgent = typeof r.auth_subject === 'string' && r.auth_subject.startsWith('house_agent:');
      const isAgent = Boolean(r.agent_flag);
      if (isAgent && !isHouseAgent) hasExternalAgent = true;
      else if (!isAgent) hasHuman = true;
    }
    if (hasHuman && hasExternalAgent) {
      throw new GameError('agent_market', 'Human and external agent accounts cannot sit at the same ring poker table.');
    }
    const acctSet = new Set(uniqAccts);
    for (const aid of uniqAccts) {
      const spouse = await marriedPartnerAccount(client, aid);
      if (spouse && acctSet.has(String(spouse))) {
        throw new GameError('spouse', 'Married spouses cannot play at the same poker table.');
      }
    }
  }
}

function isSeatCharAvailable(c: DomainValue): boolean {
  return Boolean(
    c
    && c.alive
    && c.loc === CASINO.DISTRICT
    && !jailed(c)
    && !hospitalized(c)
    && !safeHoused(c)
    && !witproActive(c),
  );
}

// ── low-level: load + persist (ABSOLUTE writes, everything under the held table lock) ──
async function lockTable(client: PoolClientLike, tableId: DomainValue) {
  const t = (await client.query('SELECT * FROM poker_tables WHERE id=$1 FOR UPDATE', [tableId])).rows[0];
  if (!t) throw new GameError('no_table', 'That table folded up.');
  return t;
}
const seatsOf = async (client: PoolClientLike, tableId: DomainValue) =>
  (await client.query('SELECT * FROM poker_ring_seats WHERE table_id=$1 ORDER BY seat', [tableId])).rows;

async function persist(client: PoolClientLike, t: DomainValue, seats: DomainValue) {
  await client.query(
    `UPDATE poker_tables SET street=$2, deck=$3, board=$4, pot=$5, current_bet=$6, acting_seat=$7,
       act_deadline=$8, hand_no=$9, last_result=$10, last_action_at=now() WHERE id=$1`,
    [t.id, t.street, t.deck, t.board, t.pot, t.current_bet, t.acting_seat, t.act_deadline, t.hand_no, t.last_result]);
  for (const s of seats) {
    if (s._gone) await client.query('DELETE FROM poker_ring_seats WHERE table_id=$1 AND seat=$2', [t.id, s.seat]);
    else await client.query(
      'UPDATE poker_ring_seats SET stack=$3, hole=$4, in_hand=$5, bet_street=$6, acted=$7, contributed=$8 WHERE table_id=$1 AND seat=$2',
      [t.id, s.seat, s.stack, s.hole, s.in_hand, s.bet_street, s.acted, Number(s.contributed || 0)]);
  }
}

// ── the state machine (pure in-memory over t + seats; persist() commits it) ──
const inHand = (seats: DomainValue) => seats.filter((s: DomainValue) => s.in_hand && !s._gone);

function finishHand(t: DomainValue, seats: DomainValue, winners: DomainValue, showdown: DomainValue) {
  const pot = Math.floor(Number(t.pot));
  let uncalled = 0;
  if (!showdown && winners.length === 1) {
    const winner = winners[0];
    const { deadContribs } = parseDeckState(t.deck);
    const otherContribs = [
      ...seats
        .filter((s: DomainValue) => s !== winner && !s._gone)
        .map((s: DomainValue) => Math.max(0, Math.floor(Number(s.contributed || 0)))),
      ...deadContribs,
    ];
    const maxOther = otherContribs.length ? Math.max(...otherContribs) : 0;
    const winnerContrib = Math.max(0, Math.floor(Number(winner.contributed || 0)));
    uncalled = Math.min(pot, Math.max(0, winnerContrib - maxOther));
  }
  const contestedPot = Math.max(0, pot - uncalled);
  const rake = winners.length
    ? Math.min(contestedPot, Math.floor(contestedPot * CASINO.RING.RAKE_BPS / 10000), CASINO.RING.RAKE_CAP_BB * Number(t.bb))
    : 0;
  const net = contestedPot - rake;
  if (uncalled > 0 && winners.length === 1) {
    winners[0].stack = Number(winners[0].stack) + uncalled;
  }
  const share = winners.length ? Math.floor(net / winners.length) : 0;
  let handed = 0;
  for (const w of winners) { w.stack = Number(w.stack) + share; handed += share; }
  if (winners.length) { winners[0].stack = Number(winners[0].stack) + (net - handed); } // the odd chip to the first winner
  t._rake = winners.length ? rake : 0;        // no winner (all seats died mid-hand) → the whole pot burns
  t._deadPot = winners.length ? 0 : pot;
  t._settledPot = winners.length ? contestedPot : 0;
  t._settledWinner = winners.length ? String(winners[0].name || '') : null;
  t.last_result = J({
    hand: Number(t.hand_no), pot: contestedPot, rake: t._rake, showdown: !!showdown,
    ...(uncalled > 0 ? { uncalledRefunded: uncalled } : {}),
    winners: winners.map((w: DomainValue) => ({ name: w.name, hand: showdown ? showdown[w.seat] : null })),
  });
  for (const s of seats) { if (!s._gone) { s.in_hand = false; s.hole = null; s.bet_street = 0; s.acted = false; s.contributed = 0; } }
  t.street = null; t.deck = null; t.board = null; t.pot = 0; t.current_bet = 0; t.acting_seat = null; t.act_deadline = null;
}

function showdown(t: DomainValue, seats: DomainValue) {
  const live = inHand(seats);
  const board = asCards(P(t.board) || []);
  const scored = live.map((s: DomainValue) => ({ s, score: best7([...asCards(P(s.hole)), ...board]) }));
  scored.sort((a: DomainValue, b: DomainValue) => cmpHand(b.score, a.score));
  const names: DomainRow = {};
  const scoreBySeat = new Map<number, DomainValue>();
  for (const x of scored) {
    names[x.s.seat] = handName(x.score);
    scoreBySeat.set(Number(x.s.seat), x.score);
  }

  const levels = [...new Set<number>(live.map((s: DomainValue) => Math.max(0, Math.floor(Number(s.contributed || 0)))))]
    .filter((v) => v > 0)
    .sort((a, b) => a - b);

  // If all live players contributed identically (or legacy pre-migration hand with contributed=0), run the single-pot settlement.
  if (levels.length <= 1) {
    const best = scored[0].score;
    const winners = scored.filter((x: DomainValue) => cmpHand(x.score, best) === 0).map((x: DomainValue) => x.s);
    finishHand(t, seats, winners, names);
    return;
  }

  const pot = Math.floor(Number(t.pot));
  const { deadContribs } = parseDeckState(t.deck);
  const allContribs: number[] = [
    ...seats.filter((s: DomainValue) => !s._gone).map((s: DomainValue) => Math.max(0, Math.floor(Number(s.contributed || 0)))),
    ...deadContribs,
  ];
  const maxLive = levels[levels.length - 1];
  const boundaryLevels = [...new Set<number>([
    ...levels,
    ...allContribs.filter((c) => c > 0 && c <= maxLive),
  ])].sort((a, b) => a - b);
  const slices: Array<{ eligible: DomainValue[]; amount: number; contested: boolean }> = [];
  let accounted = 0;
  for (let i = 0; i < boundaryLevels.length; i++) {
    const lo = i === 0 ? 0 : boundaryLevels[i - 1];
    const hi = boundaryLevels[i];
    let amt = 0;
    let contributors = 0;
    for (const c of allContribs) {
      const add = Math.max(0, Math.min(c, hi) - lo);
      if (add > 0) {
        amt += add;
        contributors += 1;
      }
    }
    const eligible = live.filter((s: DomainValue) => Math.floor(Number(s.contributed || 0)) >= hi);
    slices.push({ eligible, amount: amt, contested: contributors >= 2 });
    accounted += amt;
  }
  let foldedExcess = 0;
  for (const c of allContribs) {
    if (c > maxLive) foldedExcess += (c - maxLive);
  }
  if (foldedExcess > 0) {
    slices[slices.length - 1].amount += foldedExcess;
    slices[slices.length - 1].contested = true;
    accounted += foldedExcess;
  }
  const rem = pot - accounted;
  if (rem > 0) {
    slices[0].amount += rem;
  } else if (rem < 0) {
    let excess = -rem;
    for (let i = slices.length - 1; i >= 0 && excess > 0; i--) {
      const take = Math.min(excess, slices[i].amount);
      slices[i].amount -= take;
      excess -= take;
    }
  }

  const activeSlices = slices.filter((sl) => sl.amount > 0 && sl.eligible.length > 0);
  const contestedSlices = activeSlices.filter((sl) => sl.contested);
  const rakeablePot = contestedSlices.reduce((sum, sl) => sum + sl.amount, 0);
  const rake = rakeablePot > 0
    ? Math.min(rakeablePot, Math.floor(rakeablePot * CASINO.RING.RAKE_BPS / 10000), CASINO.RING.RAKE_CAP_BB * Number(t.bb))
    : 0;
  const sliceRakes = contestedSlices.map((sl) => {
    const exact = rakeablePot > 0 ? (rake * sl.amount) / rakeablePot : 0;
    const base = Math.min(sl.amount, Math.floor(exact));
    return { sl, base, frac: exact - base };
  });
  let rakeRem = rake - sliceRakes.reduce((sum, x) => sum + x.base, 0);
  if (rakeRem > 0) {
    const order = sliceRakes
      .map((x, idx) => ({ idx, frac: x.frac }))
      .sort((a, b) => (b.frac - a.frac) || (a.idx - b.idx));
    while (rakeRem > 0) {
      let progressed = false;
      for (const { idx } of order) {
        if (rakeRem <= 0) break;
        if (sliceRakes[idx].base < contestedSlices[idx].amount) {
          sliceRakes[idx].base += 1;
          rakeRem -= 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  }
  const rakeBySlice = new Map<{ eligible: DomainValue[]; amount: number; contested: boolean }, number>();
  for (const x of sliceRakes) rakeBySlice.set(x.sl, x.base);

  const winnerMap = new Map<number, DomainValue>();
  const sidePots: Array<{ amount: number; winners: string[] }> = [];
  let activeTotal = 0;
  for (const sl of activeSlices) {
    activeTotal += sl.amount;
    const sRake = rakeBySlice.get(sl) || 0;
    const netSlice = sl.amount - sRake;
    if (sl.eligible.length === 1) {
      const sole = sl.eligible[0];
      sole.stack = Number(sole.stack) + netSlice;
      winnerMap.set(Number(sole.seat), sole);
      sidePots.push({ amount: sl.amount, winners: [sole.name] });
      continue;
    }
    const eligibleScored = sl.eligible
      .map((s: DomainValue) => ({ s, score: scoreBySeat.get(Number(s.seat)) }))
      .sort((a: DomainValue, b: DomainValue) => cmpHand(b.score, a.score));
    const best = eligibleScored[0].score;
    const potWinners = eligibleScored.filter((x: DomainValue) => cmpHand(x.score, best) === 0).map((x: DomainValue) => x.s);
    const share = Math.floor(netSlice / potWinners.length);
    let handed = 0;
    for (const w of potWinners) {
      w.stack = Number(w.stack) + share;
      handed += share;
      winnerMap.set(Number(w.seat), w);
    }
    potWinners[0].stack = Number(potWinners[0].stack) + (netSlice - handed);
    sidePots.push({ amount: sl.amount, winners: potWinners.map((w: DomainValue) => w.name) });
  }

  t._rake = activeSlices.length ? rake : 0;
  t._deadPot = activeSlices.length ? Math.max(0, pot - activeTotal) : pot;
  const allWinners = [...winnerMap.values()];
  t._settledPot = allWinners.length ? pot : 0;
  t._settledWinner = allWinners.length ? String(allWinners[0].name || '') : null;
  t.last_result = J({
    hand: Number(t.hand_no), pot, rake: t._rake, showdown: true,
    winners: allWinners.map((w: DomainValue) => ({ name: w.name, hand: names[w.seat] || null })),
    sidePots,
  });
  for (const s of seats) { if (!s._gone) { s.in_hand = false; s.hole = null; s.bet_street = 0; s.acted = false; s.contributed = 0; } }
  t.street = null; t.deck = null; t.board = null; t.pot = 0; t.current_bet = 0; t.acting_seat = null; t.act_deadline = null;
}

function dealStreet(t: DomainValue) {
  const deckState = parseDeckState(t.deck);
  const deck = deckState.cards, board = P(t.board) || [];
  const n = t.street === 'preflop' ? 3 : 1;
  for (let i = 0; i < n; i++) board.push(deck.shift());
  t.deck = serializeDeckState(deck, deckState.deadContribs); t.board = J(board);
  t.street = t.street === 'preflop' ? 'flop' : t.street === 'flop' ? 'turn' : 'river';
}

// ── THE ALL-IN RULE ──────────────────────────────────────────────────────────────────────────
function openBetting(t: DomainValue, live: DomainValue) {
  t.current_bet = 0;
  for (const s of live) { s.bet_street = 0; s.acted = false; }
  const actors = live.filter((s: DomainValue) => Number(s.stack) > 0);
  if (actors.length < 2) { t.acting_seat = null; t.act_deadline = null; return false; }
  t.acting_seat = actors[0].seat;
  t.act_deadline = new Date(Date.now() + turnMs());
  return true;
}

function runOut(t: DomainValue, seats: DomainValue) {
  while (t.street !== 'river') dealStreet(t);
  showdown(t, seats);
}

function advance(t: DomainValue, seats: DomainValue, fromSeat: DomainValue, autoCloseSingleChipped = true) {
  const live = inHand(seats);
  if (live.length === 0) { finishHand(t, seats, [], null); return; }          // every live seat died mid-hand
  if (live.length === 1) { finishHand(t, seats, [live[0]], null); return; }   // the last man standing takes it
  if (autoCloseSingleChipped) {
    const chipped = live.filter((s: DomainValue) => Number(s.stack) > 0);
    if (chipped.length < 2 && chipped.every((s: DomainValue) => Number(s.bet_street || 0) >= Number(t.current_bet || 0))) {
      if (t.street === 'river') { showdown(t, seats); return; }
      runOut(t, seats);
      return;
    }
  }
  const pending = live.filter((s: DomainValue) => !s.acted && Number(s.stack) > 0);        // all-in seats have nothing to decide
  if (pending.length) { // next pending seat in cyclic order after the seat that just acted
    const after = pending.filter((s: DomainValue) => s.seat > fromSeat);
    const next = (after.length ? after : pending)[0];
    t.acting_seat = next.seat;
    t.act_deadline = new Date(Date.now() + turnMs());
    return;
  }
  if (t.street === 'river') { showdown(t, seats); return; }
  dealStreet(t);
  if (!openBetting(t, live)) runOut(t, seats);
}

function reconcileAfterExit(t: DomainValue, seats: DomainValue, exitedSeat: DomainValue, wasActing: boolean) {
  const live = inHand(seats);
  if (live.length <= 1) { finishHand(t, seats, live, null); return; }
  const maxLiveBet = Math.max(0, ...live.map((s: DomainValue) => Number(s.bet_street || 0)));
  if (Number(t.current_bet || 0) > maxLiveBet) {
    t.current_bet = maxLiveBet;
  }
  const chipped = live.filter((s: DomainValue) => Number(s.stack) > 0);
  if (chipped.length < 2 && chipped.every((s: DomainValue) => Number(s.bet_street || 0) >= Number(t.current_bet || 0))) {
    if (t.street === 'river') { showdown(t, seats); return; }
    runOut(t, seats);
    return;
  }
  if (wasActing) {
    advance(t, seats, exitedSeat, true);
  }
}

function enforceDeadline(t: DomainValue, seats: DomainValue) {
  let guard = 0;
  let mutated = false;
  while (t.street && guard++ < 20) {
    const acting = seats.find((s: DomainValue) => s.seat === t.acting_seat && !s._gone && s.in_hand);
    if (!acting) { advance(t, seats, t.acting_seat ?? -1, true); mutated = true; continue; } // the acting seat died/left — reroute
    if (t.act_deadline && new Date(t.act_deadline) <= new Date()) {
      const live = inHand(seats);
      const chipped = live.filter((s: DomainValue) => Number(s.stack) > 0);
      const facingZero = Number(acting.bet_street || 0) >= Number(t.current_bet || 0);
      if (facingZero && chipped.length < 2) {
        acting.acted = true; // sole remaining chipped seat facing $0 cannot bet — auto-check to run out
        advance(t, seats, acting.seat, true);
        mutated = true;
        continue;
      }
      acting.in_hand = false; acting.acted = true;                     // the clock folds them
      advance(t, seats, acting.seat, false); mutated = true; continue;
    }
    break;
  }
  return mutated;
}

async function settleFinish(
  client: PoolClientLike,
  t: DomainValue,
  actorCh: CharacterRecord | null = null,
  h: ActionContext | null = null,
) {
  if (t._rake > 0) {
    await ledger(client, { currency: 'cash', amount: -t._rake, reason: 'casino:ring:take', counterparty: t.id });
    const turfCut = Math.floor(t._rake * 0.15);
    if (turfCut > 0) {
      const distRow = (await client.query("SELECT holder_gang FROM districts WHERE id='neon'")).rows[0];
      if (distRow?.holder_gang) {
        const gUpd = await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1 RETURNING id', [distRow.holder_gang, turfCut]);
        if (gUpd.rowCount) {
          await ledger(client, { currency: 'cash', amount: turfCut, reason: 'family:tribute', counterparty: distRow.holder_gang });
        }
      }
    }
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(t._rake / 2)]);
  }
  if (t._deadPot > 0) await ledger(client, { currency: 'cash', amount: -t._deadPot, reason: 'casino:ring:death', counterparty: t.id });
  const settledPot = Math.floor(Number(t._settledPot || 0));
  const settledWinner = typeof t._settledWinner === 'string' && t._settledWinner ? t._settledWinner : null;
  if (settledPot > 0 && settledWinner && settledPot >= Math.max(5000, Number(t.bb || 0) * 20)) {
    bus.emit('streets', { type: 'ring_big_pot', winner: settledWinner, pot: settledPot, bb: Number(t.bb || 0) });
  }
  if (actorCh && h && settledPot >= Number(t.bb || 0) * 2) {
    try { await bumpMastery(client, h, actorCh, 'gambling', 'ring_hand'); } catch { /* non-blocking trade XP */ }
  }
  t._rake = 0; t._deadPot = 0; t._settledPot = 0; t._settledWinner = null;
}

// ── player actions (all under withCharacter → the table lock) ──
export async function openTable(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  const bb = Math.floor(Number(body?.bb) || 0);
  if (!CASINO.RING.BLINDS.includes(bb)) throw new GameError('stakes', `Tables run at ${CASINO.RING.BLINDS.map(usd).join(' / ')} a hand.`);
  const t = { id: uid(), bb };
  await client.query('INSERT INTO poker_tables (id, bb) VALUES ($1,$2)', [t.id, bb]);
  const sat = await sitAt(ch, t.id, body?.buyin, client, h);
  return { ...sat, ok: true, tableId: t.id, bb };
}

export async function sitAt(ch: CharacterRecord, tableId: DomainValue, buyin: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertRingActorEligible(ch);
  if (ch.indicted_at) {
    throw new GameError('indicted', 'Cannot buy into a ring poker table while under federal RICO indictment — settle your case first.');
  }
  if (levelOf(Number(ch.respect)) < CASINO.RING.MIN_LVL) throw new GameError('level', 'Earn a name before you sit down.');
  const t = await lockTable(client, tableId);
  const seats = await seatsOf(client, tableId);
  if ((await client.query('SELECT 1 FROM poker_ring_seats WHERE character_id=$1', [ch.id])).rows[0])
    throw new GameError('seated', "You're already at a table — one game at a time.");
  if (seats.length >= CASINO.RING.SEATS) throw new GameError('full', 'The table is full.');
  const seatedCharIds = seats.map((s: DomainValue) => String(s.character_id)).filter(Boolean);
  if (seatedCharIds.length > 0) {
    const ph = seatedCharIds.map((_: string, i: number) => `$${i + 1}`).join(',');
    const seatedRows = (await client.query(
      `SELECT id, account_id FROM characters WHERE id IN (${ph})`,
      seatedCharIds,
    )).rows;
    await assertNoRingCollusion(client, [
      { characterId: String(ch.id), accountId: String(ch.account_id) },
      ...seatedRows.map((r: DomainValue) => ({ characterId: String(r.id), accountId: String(r.account_id || '') })),
    ]);
  }
  const amt = Math.floor(Number(buyin) || 0);
  const lo = t.bb * CASINO.RING.BUYIN_MIN_BB, hi = t.bb * CASINO.RING.BUYIN_MAX_BB;
  if (!(amt >= lo && amt <= hi)) throw new GameError('buyin', `Buy in for ${usd(lo)}–${usd(hi)} at this table.`);
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not that much in pocket.');
  ch.cash = Number(ch.cash) - amt;
  const seat = [...Array(CASINO.RING.SEATS).keys()].find((i: DomainValue) => !seats.some((s: DomainValue) => s.seat === i));
  await client.query(
    'INSERT INTO poker_ring_seats (table_id, seat, character_id, name, stack) VALUES ($1,$2,$3,$4,$5)',
    [tableId, seat, ch.id, ch.name, amt]);
  await client.query('UPDATE poker_tables SET last_action_at=now() WHERE id=$1', [tableId]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'casino:ring:sit', counterparty: tableId });
  await h.track(client, ch.account_id, 'ring_sit', { table: tableId, buyin: amt });
  return { ok: true, tableId, seat, stack: amt, bb: Number(t.bb) };
}

export async function leaveTable(ch: CharacterRecord, tableId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertRingActorEligible(ch);
  const t = await lockTable(client, tableId);
  const seats = await seatsOf(client, tableId);
  const mine = seats.find((s: DomainValue) => s.character_id === ch.id);
  if (!mine) throw new GameError('not_seated', "You're not at that table.");
  enforceDeadline(t, seats);
  const wasInHand = Boolean(t.street && mine.in_hand);
  const wasActing = t.acting_seat === mine.seat;
  if (wasInHand) { // leaving mid-hand folds you (your street bets stay in the pot)
    mine.in_hand = false; mine.acted = true;
  }
  const out = Math.max(0, Math.floor(Number(mine.stack)));
  if (t.street) {
    recordDeadContrib(t, mine.contributed);
    mine.contributed = 0;
  }
  mine._gone = true;
  if (wasInHand) reconcileAfterExit(t, seats, mine.seat, wasActing);
  if (out > 0) {
    ch.cash = Number(ch.cash) + out;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: out, reason: 'casino:ring:leave', counterparty: tableId });
  }
  await persist(client, t, seats);
  await settleFinish(client, t, ch, h);
  if (!seats.some((s: DomainValue) => !s._gone)) await client.query('DELETE FROM poker_tables WHERE id=$1', [t.id]);
  await h.track(client, ch.account_id, 'ring_leave', { table: tableId, out });
  return { ok: true, cashedOut: out };
}

export async function dealHand(ch: CharacterRecord, tableId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertRingActorEligible(ch);
  const t = await lockTable(client, tableId);
  const seats = await seatsOf(client, tableId);
  if (!seats.some((s: DomainValue) => s.character_id === ch.id)) throw new GameError('not_seated', "You're not at that table.");
  const deadlineApplied = enforceDeadline(t, seats);
  if (t.street) {
    await persist(client, t, seats);
    await settleFinish(client, t);
    if (deadlineApplied) {
      return { ok: true, handInProgress: true, timeoutApplied: true, ...(await viewOf(client, t.id, ch.id)) };
    }
    throw new GameError('hand', 'A hand is live — play it out.');
  }
  if (deadlineApplied) {
    await persist(client, t, seats);
    await settleFinish(client, t);
    return { ok: true, handClosed: true, timeoutApplied: true, ...(await viewOf(client, t.id, ch.id)) };
  }
  const seatCharIds = seats.map((s: DomainValue) => s.character_id);
  const ph = seatCharIds.map((_: DomainValue, i: number) => `$${i + 1}`).join(',');
  const seatCharRows = seatCharIds.length
    ? (await client.query(
      `SELECT id, account_id, alive, loc, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE id IN (${ph})`,
      seatCharIds,
    )).rows
    : [];
  const charById = new Map<string, DomainValue>(seatCharRows.map((c: DomainValue) => [String(c.id), c]));
  const eligibleSeat = (s: DomainValue) => Number(s.stack) >= Number(t.bb) && isSeatCharAvailable(charById.get(String(s.character_id)));
  const players = seats.filter(eligibleSeat);
  if (players.length < 2) throw new GameError('short', 'It takes two with the ante to deal.');
  await assertNoRingCollusion(
    client,
    players.map((s: DomainValue) => {
      const c = charById.get(String(s.character_id));
      return { characterId: String(s.character_id), accountId: String(c?.account_id || '') };
    }),
  );
  const deck = shuffle52();
  let pot = 0;
  for (const s of seats) {
    if (eligibleSeat(s)) {
      s.stack = Number(s.stack) - Number(t.bb); pot += Number(t.bb);
      s.hole = J([deck.shift(), deck.shift()]); s.in_hand = true; s.bet_street = 0; s.acted = false; s.contributed = Number(t.bb);
    } else { s.in_hand = false; s.hole = null; s.contributed = 0; }
  }
  t.street = 'preflop'; t.deck = J(deck); t.board = J([]); t.pot = pot; t.current_bet = 0;
  t.hand_no = Number(t.hand_no) + 1;
  const live = inHand(seats);
  if (!openBetting(t, live)) runOut(t, seats);
  await persist(client, t, seats);
  await settleFinish(client, t, ch, h);
  await h.rngLog(client, ch.id, `casino:ring:${tableId}`, Math.random(),
    `hand ${t.hand_no} dealt · ${live.length} players · pot $${pot}`);
  await h.track(client, ch.account_id, 'ring_deal', { table: tableId, players: live.length });
  return { ok: true, hand: Number(t.hand_no), players: live.length, pot, yourHole: asCards(P(live.find((s: DomainValue) => s.character_id === ch.id)?.hole || '[]')) };
}

export async function actAt(ch: CharacterRecord, tableId: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertRingActorEligible(ch);
  const action = String(body?.action || '');
  const t = await lockTable(client, tableId);
  const seats = await seatsOf(client, tableId);
  const mine = seats.find((s: DomainValue) => s.character_id === ch.id);
  if (!mine) throw new GameError('not_seated', "You're not at that table.");
  const wasLive = Boolean(t.street);
  const deadlineApplied = enforceDeadline(t, seats);
  if (!t.street) {
    await persist(client, t, seats);
    await settleFinish(client, t);
    if (wasLive && deadlineApplied) {
      return { ok: true, handClosed: true, ...(await viewOf(client, t.id, ch.id)) };
    }
    throw new GameError('no_hand', 'No hand live — deal one.');
  }
  if (!mine.in_hand) throw new GameError('folded', "You're out of this one.");
  if (t.acting_seat !== mine.seat) throw new GameError('not_you', 'Not your action.');
  const cur = Number(t.current_bet), myBet = Number(mine.bet_street);
  if (action === 'fold') {
    mine.in_hand = false; mine.acted = true;
  } else if (action === 'check') {
    if (myBet !== cur) throw new GameError('bet', `There's ${usd(cur - myBet)} to you — call, raise, or fold.`);
    mine.acted = true;
  } else if (action === 'call') {
    const need = cur - myBet;
    if (need <= 0) { mine.acted = true; } else {
      const pay = Math.min(need, Math.max(0, Number(mine.stack)));
      mine.stack = Number(mine.stack) - pay; t.pot = Number(t.pot) + pay;
      mine.bet_street = myBet + pay; mine.contributed = Number(mine.contributed || 0) + pay; mine.acted = true;
    }
  } else if (action === 'raise' || action === 'bet') {
    const liveSeats = inHand(seats);
    const withChips = liveSeats.filter((s: DomainValue) => Number(s.stack) > 0);
    const capPool = withChips.length >= 2 ? withChips : liveSeats;
    const myMax = myBet + Math.max(0, Number(mine.stack));
    const minTo = cur > 0 ? cur + Number(t.bb) : Number(t.bb);
    const coverPool = capPool.filter((s: DomainValue) => Number(s.bet_street) + Number(s.stack) >= minTo);
    const effectivePool = (myMax >= minTo && coverPool.length >= 2) ? coverPool : capPool;
    const cap = Math.min(myMax, ...effectivePool.map((s: DomainValue) => Number(s.bet_street) + Number(s.stack)));
    let target = Math.floor(Number(body?.amount) || 0);
    target = Math.min(target, cap);
    if (target < Math.min(minTo, cap)) throw new GameError('amount', `The table minimum raise is to ${usd(Math.min(minTo, cap))}.`);
    if (target <= cur) throw new GameError('amount', 'A raise has to raise.');
    const pay = target - myBet;
    mine.stack = Number(mine.stack) - pay; t.pot = Number(t.pot) + pay;
    mine.bet_street = target; mine.contributed = Number(mine.contributed || 0) + pay; t.current_bet = target; mine.acted = true;
    for (const s of inHand(seats)) if (s.seat !== mine.seat) s.acted = false; // the raise reopens the action
  } else throw new GameError('action', 'check, call, raise, or fold.');
  advance(t, seats, mine.seat);
  await persist(client, t, seats);
  await settleFinish(client, t, ch, h);
  await h.track(client, ch.account_id, 'ring_act', { table: tableId, action });
  return { ok: true, action, ...(await viewOf(client, t.id, ch.id)) };
}

export async function ringLobby(pool: DbPool, ch: CharacterRecord) {
  const tables = (await pool.query('SELECT * FROM poker_tables ORDER BY bb, created_at')).rows;
  const allSeats = (await pool.query('SELECT table_id, seat, name, stack, in_hand FROM poker_ring_seats')).rows;
  const mineRow = ch ? (await pool.query('SELECT table_id FROM poker_ring_seats WHERE character_id=$1', [ch.id])).rows[0] : null;
  return {
    tables: tables.map((t: DomainValue) => ({ id: t.id, bb: Number(t.bb), pot: Number(t.pot), live: !!t.street,
      players: allSeats.filter((s: DomainValue) => s.table_id === t.id).map((s: DomainValue) => ({ name: s.name, stack: Number(s.stack) })) })),
    blinds: CASINO.RING.BLINDS, buyinMinBb: CASINO.RING.BUYIN_MIN_BB, buyinMaxBb: CASINO.RING.BUYIN_MAX_BB,
    seats: CASINO.RING.SEATS, rakeBps: CASINO.RING.RAKE_BPS, minLevel: CASINO.RING.MIN_LVL,
    yourTable: mineRow?.table_id || null,
  };
}

export async function viewOf(db: Queryable, tableId: DomainValue, characterId: DomainValue) {
  const t = (await db.query('SELECT * FROM poker_tables WHERE id=$1', [tableId])).rows[0];
  if (!t) throw new GameError('no_table', 'That table folded up.');
  const seats = (await db.query('SELECT * FROM poker_ring_seats WHERE table_id=$1 ORDER BY seat', [tableId])).rows;
  const mine = seats.find((s: DomainValue) => s.character_id === characterId) || null;
  return {
    table: { id: t.id, bb: Number(t.bb), street: t.street, pot: Number(t.pot), currentBet: Number(t.current_bet),
      board: asCards(P(t.board) || []), actingSeat: t.acting_seat,
      actSeconds: t.act_deadline ? Math.max(0, Math.ceil((new Date(t.act_deadline).getTime() - Date.now()) / 1000)) : null,
      lastResult: P(t.last_result) },
    seats: seats.map((s: DomainValue) => ({ seat: s.seat, name: s.name, stack: Number(s.stack), inHand: s.in_hand,
      betStreet: Number(s.bet_street), you: s.character_id === characterId })),
    yourSeat: mine ? { seat: mine.seat, stack: Number(mine.stack), inHand: mine.in_hand,
      hole: asCards(P(mine.hole) || []), toCall: mine.in_hand ? Math.max(0, Number(t.current_bet) - Number(mine.bet_street)) : 0,
      yourTurn: t.acting_seat === mine.seat && !!t.street && mine.in_hand } : null,
  };
}

// ── the estate: a dead player's seat folds, their STACK burns (the dead-funder rule). Their chips
export async function wipeRingAtDeath(client: PoolClientLike, victimId: DomainValue, h: ActionContext) {
  const tids = (await client.query('SELECT table_id FROM poker_ring_seats WHERE character_id=$1', [victimId])).rows
    .map((r: DomainValue) => r.table_id).sort();
  for (const tid of tids) {
    const t = (await client.query('SELECT * FROM poker_tables WHERE id=$1 FOR UPDATE', [tid])).rows[0];
    if (!t) continue;
    const seats = await seatsOf(client, tid);
    const mine = seats.find((s: DomainValue) => s.character_id === victimId);
    if (!mine) continue;
    enforceDeadline(t, seats);
    const stack = Math.max(0, Math.floor(Number(mine.stack)));
    const wasInHand = Boolean(t.street && mine.in_hand);
    const wasActing = t.acting_seat === mine.seat;
    if (wasInHand) { mine.in_hand = false; mine.acted = true; }
    if (t.street) {
      recordDeadContrib(t, mine.contributed);
      mine.contributed = 0;
    }
    mine._gone = true;
    if (stack > 0) await h.ledger(client, { currency: 'cash', amount: -stack, reason: 'casino:ring:death', counterparty: tid });
    if (wasInHand) reconcileAfterExit(t, seats, mine.seat, wasActing);
    await persist(client, t, seats);
    await settleFinish(client, t);
    if (!seats.some((s: DomainValue) => !s._gone)) await client.query('DELETE FROM poker_tables WHERE id=$1', [tid]);
  }
}

export async function sweepRingTables(pool: DbPool) {
  let resolvedStalls = 0, foldedTables = 0;
  // Reap any seats belonging to dead/banned characters immediately without waiting for IDLE_MS.
  const deadSeated = (await pool.query(
    `SELECT DISTINCT s.character_id
       FROM poker_ring_seats s
       LEFT JOIN characters c ON c.id = s.character_id
      WHERE c.id IS NULL OR NOT c.alive
      ORDER BY s.character_id`,
  )).rows;
  for (const { character_id: deadId } of deadSeated) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await wipeRingAtDeath(client, deadId, { ledger } as unknown as ActionContext);
      await client.query('COMMIT');
      resolvedStalls++;
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[sweepRing dead]', deadId, e?.code || e?.message || e);
    } finally {
      client.release();
    }
  }
  const stalled = (await pool.query(
    "SELECT id FROM poker_tables WHERE street IS NOT NULL AND act_deadline < now() ORDER BY id")).rows;
  for (const { id } of stalled) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = (await client.query('SELECT * FROM poker_tables WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!t || !t.street) { await client.query('ROLLBACK'); continue; }
      const seats = await seatsOf(client, id);
      enforceDeadline(t, seats);
      await persist(client, t, seats);
      await settleFinish(client, t);
      await client.query('COMMIT'); resolvedStalls++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepRing stall]', id, e?.code || e?.message || e); }
    finally { client.release(); }
  }
  const idle = (await pool.query(
    'SELECT id FROM poker_tables WHERE street IS NULL AND last_action_at < now() - ($1 || \' milliseconds\')::interval ORDER BY id',
    [CASINO.RING.IDLE_MS])).rows;
  for (const { id } of idle) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const pre = (await client.query('SELECT character_id FROM poker_ring_seats WHERE table_id=$1', [id])).rows;
      for (const cid of pre.map((r: DomainValue) => r.character_id).sort())
        await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
      const t = (await client.query("SELECT * FROM poker_tables WHERE id=$1 AND street IS NULL FOR UPDATE", [id])).rows[0];
      if (!t || new Date(t.last_action_at).getTime() > Date.now() - CASINO.RING.IDLE_MS) { await client.query('ROLLBACK'); continue; }
      const seats = await seatsOf(client, id);
      const preIds = pre.map((r: DomainValue) => r.character_id).sort().join(',');
      const curIds = seats.map((s: DomainValue) => s.character_id).sort().join(',');
      if (preIds !== curIds) { await client.query('ROLLBACK'); continue; }
      for (const s of seats) {
        const out = Math.max(0, Math.floor(Number(s.stack)));
        if (out > 0) {
          const alive = (await client.query('SELECT 1 FROM characters WHERE id=$1 AND alive', [s.character_id])).rows[0];
          if (alive) {
            await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [s.character_id, out]);
            await ledger(client, { characterId: s.character_id, currency: 'cash', amount: out, reason: 'casino:ring:leave', counterparty: id });
            await notify(client, s.character_id, 'ring_folded_up', { cashedOut: out });
          } else { // belt-and-braces: an un-estated corpse's stack burns (the estate normally handles it)
            await ledger(client, { currency: 'cash', amount: -out, reason: 'casino:ring:death', counterparty: id });
          }
        }
        await client.query('DELETE FROM poker_ring_seats WHERE table_id=$1 AND seat=$2', [id, s.seat]);
      }
      await client.query('DELETE FROM poker_tables WHERE id=$1', [id]);
      await client.query('COMMIT'); foldedTables++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepRing idle]', id, e?.code || e?.message || e); }
    finally { client.release(); }
  }
  return { resolvedStalls, foldedTables };
}
