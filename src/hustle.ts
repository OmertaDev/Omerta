import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE HUSTLE — the daily three-stop job chain (founder-directed 2026-07-30: the crime loop must
import { HUSTLE, hustleOf, dayOf, levelOf, DISTRICTS, jailed, hospitalized, safeHoused, witproActive, districtName, assetEnergyCap, energyCapOf, ladderFx } from './rules.ts';
import { GameError, dailyCounterAdvanced, bumpMastery, gainRespect } from './game.ts';
import { accountDailyClaims, takeAccountDailyClaim } from './accountdaily.ts';
import { hustlePuzzle, taskPuzzleContext } from './task-puzzle-jobs.ts';
import { consumeTaskPuzzle } from './task-puzzles.ts';
import { addHotLootPity } from './hotloot.ts';

async function countersOf(client: PoolClientLike, chId: DomainValue, day: DomainValue) {
  const row = (await client.query('SELECT counters FROM daily_progress WHERE character_id=$1 AND day=$2', [chId, day])).rows[0];
  return row ? JSON.parse(row.counters) : {};
}

async function rowOf(client: PoolClientLike, chId: DomainValue, day: DomainValue) {
  return (await client.query('SELECT * FROM hustles WHERE character_id=$1 AND day=$2', [chId, day])).rows[0] || null;
}

export const hustlePay = (lvl: DomainValue) => Math.max(1500, HUSTLE.PAY_MIN, HUSTLE.PAY_PER_LVL * Number(lvl));

function stepOf(h: DomainValue, row: DomainValue) {
  const step = row ? Number(row.step) : 0;
  const [a, b, c] = h.stops;
  if (step === 0) return { step, district: a, what: `Meet the contact — ${h.contact} is waiting at ${districtName(a)}. Travel there and check in.` };
  if (step === 1) return { step, district: b, what: `The legwork — ${h.leg.how}, then check in at ${districtName(b)}.` };
  if (step === 2) return { step, district: c, what: `The payoff — bring it home at ${districtName(c)}.` };
  return { step: 3, district: null, what: 'Done for the day — fresh work tomorrow.' };
}

function legworkSatisfied(h: DomainValue, row: DomainValue, counters: DomainValue) {
  const base = JSON.parse(row?.baseline || '{}');
  const need = h.leg.kind;
  return dailyCounterAdvanced(counters[need], base[need]);
}

// ── the board: today's chain + where you are on it ──
export async function hustleBoard(ch: CharacterRecord, client: PoolClientLike) {
  const day = dayOf();
  const h = hustleOf(ch.id, day);
  const canParallel = (typeof (client as DomainValue)?.connect === 'function' || (client as DomainValue)?.isSingleClient === false)
    && typeof (client as DomainValue)?.release !== 'function';
  let paid: boolean;
  let row: DomainValue;
  let counters: DomainValue = null;
  if (canParallel) {
    const [claims, hustleRow, ctr] = await Promise.all([
      accountDailyClaims(client, ch.account_id, day, 'hustle'),
      rowOf(client, ch.id, day),
      countersOf(client, ch.id, day),
    ]);
    paid = claims.has('payoff');
    row = paid ? { step: 3 } : hustleRow;
    counters = ctr;
  } else {
    paid = (await accountDailyClaims(client, ch.account_id, day, 'hustle')).has('payoff');
    row = paid ? { step: 3 } : await rowOf(client, ch.id, day);
  }
  const cur = stepOf(h, row);
  const legworkDone = cur.step === 1
    ? legworkSatisfied(h, row, counters ?? await countersOf(client, ch.id, day))
    : true;
  return {
    legworkDone,
    puzzle: cur.step === 1 ? hustlePuzzle() : null,
    day,
    contact: h.contact,
    stops: h.stops.map((id: DomainValue) => ({ id, name: districtName(id) })),
    legwork: h.leg.how,
    step: cur.step,
    of: 3,
    district: cur.district,
    districtName: cur.district ? districtName(cur.district) : null,
    what: cur.what,
    here: cur.district ? ch.loc === cur.district : false,
    done: cur.step >= 3,
    pay: hustlePay(levelOf(Number(ch.respect))),
  };
}

// ── advance the chain: claim the CURRENT stop (location-gated; the legwork stop also needs the
export async function advanceHustle(ch: CharacterRecord, client: PoolClientLike, h2: DomainValue, puzzle: DomainValue) {
  if (jailed(ch)) throw new GameError('jailed', 'No working the streets from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No hustling from a safehouse — a shield, not a bunker.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const day = dayOf();
  if ((await accountDailyClaims(client, ch.account_id, day, 'hustle')).has('payoff'))
    throw new GameError('done', 'Today\'s hustle is done — fresh work tomorrow.');
  const h = hustleOf(ch.id, day);
  const row = await rowOf(client, ch.id, day);
  const cur = stepOf(h, row);
  if (cur.step >= 3) throw new GameError('done', 'Today\'s hustle is done — fresh work tomorrow.');
  if (ch.loc !== cur.district)
    throw new GameError('district', `Not here — this stop is at ${districtName(cur.district)}. Travel there first.`, { district: cur.district });
  const counters = await countersOf(client, ch.id, day);
  if (cur.step === 1 && !legworkSatisfied(h, row, counters))
    throw new GameError('legwork', `The contact wants the work done first — ${h.leg.how}.`);
  const puzzleFeedback = cur.step === 1
    ? await consumeTaskPuzzle(ch, await taskPuzzleContext(ch, { scope: 'hustle', targetId: 'legwork' }, client), puzzle, client) : null;
  const next = cur.step + 1;
  const baseline = cur.step === 0 ? JSON.stringify(counters) : (row?.baseline || '{}');
  if (row) await client.query('UPDATE hustles SET step=$3, baseline=$4 WHERE character_id=$1 AND day=$2', [ch.id, day, next, baseline]);
  else await client.query('INSERT INTO hustles (character_id, day, step, baseline) VALUES ($1,$2,$3,$4)', [ch.id, day, next, baseline]);
  const lvl = levelOf(Number(ch.respect));
  const energyBefore = Number(ch.energy || 0);
  const maxE = energyCapOf(lvl, assetEnergyCap(h2?.owned?.assets || []), h2?.owned?.disciplines, ladderFx(h2?.acct, 'energy'));
  ch.energy = Math.max(energyBefore, Math.min(maxE, energyBefore + 3));
  const energyRestored = Math.max(0, Math.round(Number(ch.energy) - energyBefore));
  let pay = 0;
  let respectGain = 0;
  let heatExposureShaved = 0;
  let hotLootPity: DomainValue = null;
  if (next === 3) {
    if (!await takeAccountDailyClaim(client, ch.account_id, day, 'hustle', 'payoff'))
      throw new GameError('done', 'Today\'s hustle is done — fresh work tomorrow.');
    respectGain = gainRespect(h2, ch, 15 + lvl * 2);
    const hustleMult = Math.max(1, Number(h2?.owned?.keepsakeBonuses?.hustleMult || 1));
    pay = Math.round(hustlePay(levelOf(Number(ch.respect))) * hustleMult);
    ch.cash = Number(ch.cash) + pay;
    if (!ch.indicted_at && Number(ch.heat_exposure || 0) > 0) {
      heatExposureShaved = Math.min(100, Math.floor(Number(ch.heat_exposure || 0)));
      ch.heat_exposure = Math.max(0, Number(ch.heat_exposure || 0) - heatExposureShaved);
      await client.query('UPDATE characters SET heat_exposure=$2 WHERE id=$1', [ch.id, ch.heat_exposure]);
    }
    await client.query('SAVEPOINT hustle_pity');
    try {
      hotLootPity = await addHotLootPity(client, ch.id, 1, h2?.owned);
      await client.query('RELEASE SAVEPOINT hustle_pity');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT hustle_pity').catch(() => {});
    }
    await h2.ledger(client, { characterId: ch.id, currency: 'cash', amount: pay, reason: 'hustle:payoff' });
    await bumpMastery(client, h2, ch, 'scores', 'hustle');
    await h2.notify(client, ch.id, 'hustle_paid', { pay, respectGain });
  }
  const after = stepOf(h, { step: next });
  return { ok: true, step: next, of: 3, pay: pay || undefined, energyRestored,
    ...(respectGain > 0 ? { respectGain } : {}),
    ...(heatExposureShaved > 0 ? { heatExposureShaved } : {}),
    ...(hotLootPity ? { hotLootPity } : {}),
    ...(puzzleFeedback ? { puzzle: puzzleFeedback } : {}),
    what: after.what, district: after.district, contact: h.contact };
}
