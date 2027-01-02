import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// PRIME TIME — the nightly synchronous window (the answer to "nothing draws players to be online at
import { PRIME_TIME, primeTimeOf, dayOf, levelOf } from './rules.ts';
import { GameError, assertStreetActor, ledger, notify, bumpMastery } from './game.ts';
import { addHotLootPity } from './hotloot.ts';
import { accountDailyClaimRows, accountDailyClaims, takeAccountDailyClaim, takeBoundedAccountDailyClaim } from './accountdaily.ts';

const HOUR = 3600000, DAY = 86400000;

async function tryInSavepoint<T>(client: PoolClientLike, spName: string, fn: () => Promise<T>): Promise<T | null> {
  await client.query(`SAVEPOINT ${spName}`);
  try {
    const res = await fn();
    await client.query(`RELEASE SAVEPOINT ${spName}`);
    return res;
  } catch {
    await client.query(`ROLLBACK TO SAVEPOINT ${spName}`).catch(() => {});
    return null;
  }
}

function windowsOf(day: DomainValue) {
  const pt = primeTimeOf(day);
  const hrs: number[] = Array.isArray(pt.hours) && pt.hours.length ? pt.hours : [pt.hour];
  return hrs.map((h: number) => {
    const start = day * DAY + h * HOUR;
    return { pt, hour: h, start, end: start + PRIME_TIME.WINDOW_H * HOUR };
  });
}

function windowOf(day: DomainValue) {
  const pt = primeTimeOf(day);
  const start = day * DAY + pt.hour * HOUR;
  return { pt, hour: pt.hour, start, end: start + PRIME_TIME.WINDOW_H * HOUR };
}

export function statusNow(now = Date.now()) {
  const testOff = process.env.PRIME_TIME_LIVE === 'off';
  const testLive = !testOff && process.env.PRIME_TIME_LIVE === 'on';
  const today = dayOf(now);
  const todayWins = windowsOf(today);
  const activeWin = !testOff ? todayWins.find((w) => now >= w.start && now < w.end) : null;
  let w = activeWin || todayWins.find((win) => now < win.start) || windowsOf(today + 1)[0];
  if (testLive && !activeWin) w = windowOf(today);
  const live = !testOff && (testLive || Boolean(activeWin));
  return {
    pt: w.pt, start: w.start, end: w.end, live,
    hours: Array.isArray(w.pt.hours) ? w.pt.hours : [w.pt.hour],
    secondsToStart: live ? 0 : Math.max(0, Math.round((w.start - now) / 1000)),
    secondsToEnd: live ? (testLive ? Math.max(60, Math.round((w.end - now) / 1000)) : Math.max(0, Math.round((w.end - now) / 1000))) : 0,
  };
}

async function turnoutOf(client: PoolClientLike, day: DomainValue) {
  return Number((await client.query('SELECT count(*) c FROM primetime_rally WHERE day=$1', [day])).rows[0].c);
}

export function rallyReward(turnout: DomainValue) {
  return PRIME_TIME.RALLY_BASE + PRIME_TIME.RALLY_PER * Math.min(Math.max(0, turnout - 1), PRIME_TIME.RALLY_TURNOUT_CAP);
}

export const siegeTarget = (activeHumans = PRIME_TIME.SIEGE_NEED + 5) => {
  const need = activeHumans <= 2 ? 1 : activeHumans <= 4 ? 2 : PRIME_TIME.SIEGE_NEED;
  return need * PRIME_TIME.SIEGE_STRIKE;
};
async function activeHumanCount(client: PoolClientLike) {
  const cutoff = new Date(Date.now() - 24 * 3600 * 1000);
  const row = (await client.query(
    `SELECT COUNT(*) c
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.alive AND NOT c.is_npc AND NOT COALESCE(ap.agent_flag, false)
        AND (c.last_accrued_at > $1 OR c.street_action_at > $1 OR c.train_at > $1)`,
    [cutoff],
  )).rows[0];
  return Number(row?.c || 0);
}
async function persistedSiegeTarget(client: PoolClientLike, day: DomainValue, persist = false) {
  const saved = (await client.query('SELECT target FROM primetime_siege_targets WHERE day=$1', [day])).rows[0];
  if (saved) return Number(saved.target);
  const computed = siegeTarget(await activeHumanCount(client));
  if (persist) {
    await client.query(
      'INSERT INTO primetime_siege_targets (day, target) VALUES ($1,$2) ON CONFLICT (day) DO NOTHING',
      [day, computed],
    );
    const reread = (await client.query('SELECT target FROM primetime_siege_targets WHERE day=$1', [day])).rows[0];
    if (reread) return Number(reread.target);
  }
  return computed;
}
export const siegeDamage = (fighters: DomainValue) => fighters * PRIME_TIME.SIEGE_STRIKE;

export function primeTimeActiveBuffs(now = Date.now()) {
  const s = statusNow(now);
  if (!s.live) {
    return {
      live: false,
      mechanic: s.pt.mechanic,
      label: null as string | null,
      hotLootDropBonus: 0,
      hotLootPityBonus: 0,
      crimeRepMult: 1,
      pveRaidPowerMult: 1,
    };
  }
  if (s.pt.mechanic === 'happyhour') {
    return {
      live: true,
      mechanic: 'happyhour',
      label: 'Happy Hour Surge: +15% Hot Loot odds & +1 Tip-Off pity on Go Loud',
      hotLootDropBonus: 0.15,
      hotLootPityBonus: 1,
      crimeRepMult: 1,
      pveRaidPowerMult: 1,
    };
  }
  if (s.pt.mechanic === 'siege') {
    return {
      live: true,
      mechanic: 'siege',
      label: 'City Siege Surge: +15% PvE Raid power & +1 Tip-Off pity on Go Loud',
      hotLootDropBonus: 0,
      hotLootPityBonus: 1,
      crimeRepMult: 1,
      pveRaidPowerMult: 1.15,
    };
  }
  return {
    live: true,
    mechanic: 'rally',
    label: 'Rally Surge: +20% Crime Respect city-wide',
    hotLootDropBonus: 0,
    hotLootPityBonus: 0,
    crimeRepMult: 1.20,
    pveRaidPowerMult: 1,
  };
}

export function primeTimeSummary(now = Date.now()) {
  const s = statusNow(now);
  const mode = s.pt.mode, happy = s.pt.mechanic === 'happyhour', siege = s.pt.mechanic === 'siege';
  const title = happy
    ? 'Prime Time — Happy Hour'
    : siege
      ? 'Prime Time — City Siege'
      : 'Prime Time — Answer the Call';
  const sub = happy
    ? (s.live
      ? (mode === 'value'
        ? `The house is buying — ${PRIME_TIME.HAPPY_ROUNDS} rounds + live +15% Hot Loot odds while the bar's open.`
        : 'The house is buying — sharpen the card sense + live +15% Hot Loot odds while the bar\'s open.')
      : 'Tonight the house buys rounds for one hour — plus +15% Hot Loot drop odds.')
    : siege
      ? (s.live
        ? (mode === 'value'
          ? 'The city is storming the gates — join the siege for the purse, +2 Hot Loot pity, and +15% PvE raid power.'
          : `The city is storming the gates — crack them for ${PRIME_TIME.SIEGE_TITLE}, +2 Hot Loot pity, and +15% PvE raid power.`)
        : 'Tonight the city storms the cartel gates for one hour — join in for the siege bonus and +15% raid power.')
      : (s.live
        ? (mode === 'value'
          ? 'The city\'s out. Answer the call — bigger turnout pays bigger, plus +20% crime respect city-wide.'
          : `The city's out. Answer the call for tonight's badge (${s.pt.title}) and +20% crime respect city-wide.`)
        : (mode === 'value'
          ? 'Tonight the whole city gathers for one hour — show up to share the take and +20% crime respect.'
          : 'Tonight the whole city gathers for one hour — show up for the badge and +20% crime respect.'));
  return { kind: 'primetime', icon: siege ? '🔥' : '🌃', title, subtitle: sub, tab: 'start',
    mechanic: s.pt.mechanic,
    activeBuff: primeTimeActiveBuffs(now),
    live: s.live, closesSeconds: s.live ? s.secondsToEnd : null, opensSeconds: s.live ? null : s.secondsToStart };
}

async function roundsOf(client: PoolClientLike, day: DomainValue, cid: DomainValue) {
  return Number((await client.query('SELECT rounds FROM primetime_happy WHERE day=$1 AND character_id=$2', [day, cid])).rows[0]?.rounds || 0);
}

export async function primeTimeBoard(client: PoolClientLike, ch: CharacterRecord, h: ActionContext) {
  const s = statusNow();
  const day = s.pt.day;
  const forecast = Array.from({ length: PRIME_TIME.FORECAST_DAYS }, (_: DomainValue, i: DomainValue) => {
    const w = windowOf(day + i);
    return { day: w.pt.day, mechanic: w.pt.mechanic, mode: w.pt.mode, hour: w.pt.hour, hours: w.pt.hours, startMs: w.start };
  });
  const happy = s.pt.mechanic === 'happyhour';
  const siege = s.pt.mechanic === 'siege';
  const acctHappyRounds = happy ? (await accountDailyClaimRows(client, ch.account_id, day, 'primetime-happy')).length : 0;
  const rounds = happy ? Math.max(await roundsOf(client, day, ch.id), acctHappyRounds) : 0;
  const acctPtClaims = !happy ? await accountDailyClaims(client, ch.account_id, day, 'primetime') : new Set();
  const partic = !happy && (
    acctPtClaims.has(siege ? 'siege' : 'rally')
    || !!(await client.query('SELECT 1 FROM primetime_rally WHERE day=$1 AND character_id=$2', [day, ch.id])).rows.length
  );
  const fighters = !happy ? await turnoutOf(client, day) : 0;   // count of rows tonight (turnout / siege fighters)
  const target = siege ? await persistedSiegeTarget(client, day, false) : siegeTarget();
  return {
    mechanic: s.pt.mechanic, mode: s.pt.mode, hour: s.pt.hour, hours: s.hours,
    live: s.live, opensSeconds: s.secondsToStart, closesSeconds: s.secondsToEnd,
    minLevel: PRIME_TIME.RALLY_MIN_LVL, windowH: PRIME_TIME.WINDOW_H, forecast,
    agentBarred: !!(h?.acct?.agent_flag && s.pt.mode === 'value'),
    answered: siege ? false : partic, turnout: siege ? 0 : fighters, title: siege ? PRIME_TIME.SIEGE_TITLE : s.pt.title,
    reward: (!happy && !siege && s.pt.mode === 'value') ? rallyReward(fighters) : 0,  // an ESTIMATE — grows as more show; settled at final turnout
    rounds, roundsMax: PRIME_TIME.HAPPY_ROUNDS, roundsLeft: happy ? Math.max(0, PRIME_TIME.HAPPY_ROUNDS - rounds) : 0,
    roundCash: PRIME_TIME.HAPPY_CASH,
    joined: siege ? partic : false, fighters: siege ? fighters : 0,
    damage: siege ? siegeDamage(fighters) : 0, target, cracked: siege ? siegeDamage(fighters) >= target : false,
    siegeCash: PRIME_TIME.SIEGE_CASH,
    activeBuff: primeTimeActiveBuffs(),
  };
}

export async function answerCall(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp' });
  const s = statusNow();
  if (s.pt.mechanic !== 'rally') throw new GameError('not_rally', 'Tonight is not a rally — check the board for what\'s on.');
  if (!s.live) throw new GameError('closed', 'Prime Time isn\'t live right now. The board shows when tonight\'s window opens.');
  if (levelOf(Number(ch.respect)) < PRIME_TIME.RALLY_MIN_LVL) throw new GameError('rookie', `Answer the call at level ${PRIME_TIME.RALLY_MIN_LVL}.`);
  if (s.pt.mode === 'value' && h?.acct?.agent_flag)
    throw new GameError('agent', 'The purse is for people. Machines rally for the love of it — come back on an honor night.');
  const day = s.pt.day;
  const seen = await client.query('SELECT 1 FROM primetime_rally WHERE day=$1 AND character_id=$2', [day, ch.id]);
  if (seen.rows.length) throw new GameError('already', 'You\'ve already answered tonight\'s call.');
  if (!(await takeAccountDailyClaim(client, ch.account_id, day, 'primetime', 'rally'))) {
    throw new GameError('already', 'You\'ve already answered tonight\'s call.');
  }
  await client.query('INSERT INTO primetime_rally (day, character_id, settled) VALUES ($1,$2,$3)',
    [day, ch.id, s.pt.mode === 'honor']);  // honor rows are born settled (they pay no cash — the worker skips them)
  const lvl = levelOf(Number(ch.respect || 0));
  const respectGain = 20 + lvl;
  const heatShaved = Math.min(8, Math.max(0, Math.floor(Number(ch.heat || 0))));
  ch.respect = Number(ch.respect || 0) + respectGain;
  if (heatShaved > 0) ch.heat = Math.max(0, Number(ch.heat || 0) - heatShaved);
  const hotLootPity: DomainValue = await tryInSavepoint(client, 'pt_rally_pity', () => addHotLootPity(client, ch.id, 1, h?.owned));
  const turnout = await turnoutOf(client, day);
  if (s.pt.mode === 'honor') {
    ch.title = s.pt.title;              // status — persisted by withCharacter ($30 title slot)
    await notify(client, ch.id, 'primetime_answered', { mode: 'honor', title: s.pt.title, turnout });
    return { answered: true, mode: 'honor', title: s.pt.title, turnout, respectGain, heatShaved, ...(hotLootPity ? { hotLootPity } : {}) };
  }
  await notify(client, ch.id, 'primetime_answered', { mode: 'value', turnout });
  return { answered: true, mode: 'value', turnout, pending: true, respectGain, heatShaved,
    ...(hotLootPity ? { hotLootPity } : {}),
    reward: rallyReward(turnout), perHead: PRIME_TIME.RALLY_PER, turnoutCap: PRIME_TIME.RALLY_TURNOUT_CAP };
}

export async function buyRound(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp' });
  const s = statusNow();
  if (s.pt.mechanic !== 'happyhour') throw new GameError('not_happy', 'Tonight is not a happy hour — check the board for what\'s on.');
  if (!s.live) throw new GameError('closed', 'Happy Hour isn\'t live right now. The board shows when tonight\'s window opens.');
  if (levelOf(Number(ch.respect)) < PRIME_TIME.RALLY_MIN_LVL) throw new GameError('rookie', `Join the round at level ${PRIME_TIME.RALLY_MIN_LVL}.`);
  if (s.pt.mode === 'value' && h?.acct?.agent_flag)
    throw new GameError('agent', 'The house does not buy rounds for machines.');
  const day = s.pt.day;
  const acctRounds = (await accountDailyClaimRows(client, ch.account_id, day, 'primetime-happy')).length;
  const rounds = Math.max(await roundsOf(client, day, ch.id), acctRounds);
  if (rounds >= PRIME_TIME.HAPPY_ROUNDS) throw new GameError('done', `You've had your ${PRIME_TIME.HAPPY_ROUNDS} rounds tonight — pace yourself.`);
  const next = rounds + 1;
  if (!(await takeBoundedAccountDailyClaim(client, ch.account_id, day, 'primetime-happy', `round:${next}`, PRIME_TIME.HAPPY_ROUNDS))) {
    throw new GameError('done', `You've had your ${PRIME_TIME.HAPPY_ROUNDS} rounds tonight — pace yourself.`);
  }
  const upd = await client.query('UPDATE primetime_happy SET rounds=$3 WHERE day=$1 AND character_id=$2', [day, ch.id, next]);
  if (!upd.rowCount) await client.query('INSERT INTO primetime_happy (day, character_id, rounds) VALUES ($1,$2,$3)', [day, ch.id, next]);
  const left = PRIME_TIME.HAPPY_ROUNDS - next;
  const lvl = levelOf(Number(ch.respect || 0));
  const respectGain = 8 + Math.floor(lvl / 2);
  const heatShaved = Math.min(3, Math.max(0, Math.floor(Number(ch.heat || 0))));
  ch.respect = Number(ch.respect || 0) + respectGain;
  if (heatShaved > 0) ch.heat = Math.max(0, Number(ch.heat || 0) - heatShaved);
  const hotLootPity: DomainValue = await tryInSavepoint(client, 'pt_happy_pity', () => addHotLootPity(client, ch.id, 1, h?.owned));
  if (s.pt.mode === 'value') {
    const cash = PRIME_TIME.HAPPY_CASH;
    ch.cash = Number(ch.cash) + cash;      // paid immediately (persistCharacter commits); the faucet is character_id'd
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: cash, reason: 'primetime:happy', counterparty: `d${day}` });
    await notify(client, ch.id, 'primetime_round', { mode: 'value', cash, left });
    return { round: next, of: PRIME_TIME.HAPPY_ROUNDS, left, mode: 'value', cash, respectGain, heatShaved, ...(hotLootPity ? { hotLootPity } : {}) };
  }
  await bumpMastery(client, h, ch, 'gambling', 'primetime');
  await notify(client, ch.id, 'primetime_round', { mode: 'honor', left });
  return { round: next, of: PRIME_TIME.HAPPY_ROUNDS, left, mode: 'honor', respectGain, heatShaved, ...(hotLootPity ? { hotLootPity } : {}) };
}

export async function joinSiege(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp' });
  const s = statusNow();
  if (s.pt.mechanic !== 'siege') throw new GameError('not_siege', 'Tonight is not a siege — check the board for what\'s on.');
  if (!s.live) throw new GameError('closed', 'The siege isn\'t on right now. The board shows when tonight\'s window opens.');
  if (levelOf(Number(ch.respect)) < PRIME_TIME.RALLY_MIN_LVL) throw new GameError('rookie', `Join the siege at level ${PRIME_TIME.RALLY_MIN_LVL}.`);
  if (h?.acct?.agent_flag && s.pt.mode === 'value')
    throw new GameError('agent', 'The siege\'s purse is for people. Machines storm the gates on honor nights.');
  const day = s.pt.day;
  const seen = await client.query('SELECT 1 FROM primetime_rally WHERE day=$1 AND character_id=$2', [day, ch.id]);
  if (seen.rows.length) throw new GameError('already', 'You\'ve already made your run on the gates tonight.');
  if (!(await takeAccountDailyClaim(client, ch.account_id, day, 'primetime', 'siege'))) {
    throw new GameError('already', 'You\'ve already made your run on the gates tonight.');
  }
  await client.query('INSERT INTO primetime_rally (day, character_id, settled) VALUES ($1,$2,false)', [day, ch.id]);  // settled at close (win or lose)
  const fighters = await turnoutOf(client, day);
  const dmg = siegeDamage(fighters), target = await persistedSiegeTarget(client, day, true);
  const lvl = levelOf(Number(ch.respect || 0));
  const respectGain = 25 + lvl;
  const heatShaved = Math.min(8, Math.max(0, Math.floor(Number(ch.heat || 0))));
  ch.respect = Number(ch.respect || 0) + respectGain;
  if (heatShaved > 0) ch.heat = Math.max(0, Number(ch.heat || 0) - heatShaved);
  const hotLootPity: DomainValue = await tryInSavepoint(client, 'pt_siege_pity', () => addHotLootPity(client, ch.id, 2, h?.owned));
  await notify(client, ch.id, 'primetime_siege', { fighters, damage: dmg, target });
  return { joined: true, fighters, damage: dmg, target, cracked: dmg >= target, pending: true, respectGain, heatShaved,
    mode: s.pt.mode, reward: s.pt.mode === 'value' ? PRIME_TIME.SIEGE_CASH : PRIME_TIME.SIEGE_TITLE,
    ...(hotLootPity ? { hotLootPity } : {}) };
}

export async function settlePrimeTime(pool: DbPool) {
  const client = await pool.connect();
  let paid = 0;
  try {
    await client.query('BEGIN');
    const now = Date.now();
    const today = dayOf(now);
    const days: Array<{ d: number; pt: DomainValue; isSiege: boolean; rows: DomainValue[] }> = [];
    const charIds = new Set<string>();
    for (let d = today; d >= today - 3; d--) {
      const wins = windowsOf(d);
      const pt = wins[0].pt;
      const isRally = pt.mechanic === 'rally' && pt.mode === 'value';
      const isSiege = pt.mechanic === 'siege';
      if (!isRally && !isSiege) continue;
      const lastEnd = Math.max(...wins.map((w) => w.end));
      if (now < lastEnd) {
        // Rally payouts depend on final full-day turnout across all 3 windows — wait until lastEnd.
        // For Siege, never stamp uncracked rows settled=true while later daily windows remain;
        // only settle early on the same day if a window has closed, none is open, AND the siege is already cracked.
        if (!isSiege || d !== today) continue;
        const anyOpen = wins.some((w) => now >= w.start && now < w.end);
        const anyClosed = wins.some((w) => now >= w.end);
        if (anyOpen || !anyClosed) continue;
        const curTurnout = await turnoutOf(client, d);
        const curTarget = await persistedSiegeTarget(client, d, false);
        if (siegeDamage(curTurnout) < curTarget) continue;
      }
      const rows = (await client.query(
        `SELECT r.character_id, ap.agent_flag, c.alive
           FROM primetime_rally r JOIN characters c ON c.id=r.character_id
           JOIN account_persistent ap ON ap.account_id=c.account_id
          WHERE r.day=$1 AND NOT r.settled
          ORDER BY r.character_id`, [d])).rows;
      if (!rows.length) continue;
      days.push({ d, pt, isSiege, rows });
      for (const r of rows) charIds.add(String(r.character_id));
    }
    // Canonical lock order: characters (sorted by id) -> primetime_rally
    for (const cid of [...charIds].sort()) {
      await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
    }
    for (const { d, pt, isSiege, rows } of days) {
      const turnout = await turnoutOf(client, d);       // final count — no new participation can land after close
      const cracked = isSiege && siegeDamage(turnout) >= await persistedSiegeTarget(client, d, false);
      const reward = isSiege ? PRIME_TIME.SIEGE_CASH : rallyReward(turnout);
      for (const r of rows) {
        const claim = await client.query(
          'UPDATE primetime_rally SET settled=true WHERE day=$1 AND character_id=$2 AND NOT settled RETURNING character_id',
          [d, r.character_id]);
        if (!claim.rows.length) continue;               // another worker took this row
        if (isSiege && !cracked) continue;              // the gates held — this fighter's row is closed, nothing owed
        if (!r.alive) continue;
        if (r.agent_flag && !(isSiege && pt.mode === 'honor')) continue;
        if (isSiege && pt.mode === 'honor') {           // a cracked HONOR siege grants the badge — status, no §10.4
          const titled = await client.query('UPDATE characters SET title=$2 WHERE id=$1 AND alive RETURNING id', [r.character_id, PRIME_TIME.SIEGE_TITLE]);
          if (titled.rowCount) {
            await notify(client, r.character_id, 'primetime_siege_won', { mode: 'honor', title: PRIME_TIME.SIEGE_TITLE, fighters: turnout });
          }
          continue;
        }
        const reason = isSiege ? 'primetime:siege' : 'primetime:rally';
        const credited = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [r.character_id, reward]);
        if (!credited.rowCount) continue;
        await ledger(client, { characterId: r.character_id, currency: 'cash', amount: reward, reason, counterparty: `d${d}` });
        await notify(client, r.character_id, isSiege ? 'primetime_siege_won' : 'primetime_paid', isSiege ? { mode: 'value', reward, fighters: turnout } : { reward, turnout });
        paid++;
      }
    }
    const cutoff = dayOf(Date.now()) - 3;
    await client.query('DELETE FROM primetime_rally WHERE day < $1', [cutoff]);
    await client.query('DELETE FROM primetime_happy WHERE day < $1', [cutoff]);
    await client.query('DELETE FROM primetime_siege_targets WHERE day < $1', [cutoff]);
    await client.query('COMMIT');
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
  return { paid };
}
