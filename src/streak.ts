import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE STREAK — the daily-login habit loop (the retention cadence the game structurally lacked).
import { GameError, notify } from './game.ts';
import { STREAK, streakReward, streakRankOf, streakMilestonesNew, dayOf } from './rules.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';

export async function claimStreak(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const acct = ch.account_id;
  const row = (await client.query(
    'SELECT login_streak, login_day, streak_best, streak_milestone, streak_freezes, agent_flag FROM account_persistent WHERE account_id=$1 FOR UPDATE', [acct])).rows[0];
  if (row.agent_flag) throw new GameError('agent', 'Agent accounts do not draw the daily check-in.');
  const today = dayOf();
  const lastDay = Number(row.login_day || 0);
  if (lastDay === today) throw new GameError('claimed', 'You already checked in today — come back tomorrow.');
  if (!(await takeAccountDailyClaim(client, acct, today, 'daily_streak', 'claim'))) {
    throw new GameError('claimed', 'You already checked in today — come back tomorrow.');
  }
  let freezes = Math.max(0, Number(row.streak_freezes || 0));
  const freezeCoveredToday = Boolean((await client.query(
    "SELECT 1 FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='streak_freeze' AND claim_id='used' LIMIT 1",
    [acct, today],
  )).rows[0]);
  let freezeUsed = false;
  let consumedNewFreeze = false;
  let run: number;
  if (lastDay === today - 1) {
    run = Number(row.login_streak || 0) + 1;
  } else if (lastDay === today - 2 && Number(row.login_streak || 0) > 0 && (freezes > 0 || freezeCoveredToday)) {
    run = Number(row.login_streak || 0) + 1;
    freezeUsed = true;
    const dailyShimActive = freezeCoveredToday && h.acct != null
      && Number(row.streak_freezes || 0) === Number(h.acct.streak_freezes || 0) + 1;
    if (!freezeCoveredToday || dailyShimActive) {
      freezes = Math.max(0, freezes - 1);
      consumedNewFreeze = !freezeCoveredToday;
    }
  } else {
    run = 1;
  }
  if (consumedNewFreeze) {
    await takeAccountDailyClaim(client, acct, today, 'streak_freeze', 'used');
  }
  const best = Math.max(Number(row.streak_best || 0), run);
  const cash = streakReward(run);
  ch.cash = Number(ch.cash) + cash;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cash, reason: 'streak:daily' });
  const newMs = streakMilestonesNew(best, row.streak_milestone);
  let milestone: DomainValue = null, bonus = 0;
  let awarded = Number(row.streak_milestone || 0);
  let freezeEarned = false;
  for (const m of newMs) {
    bonus += m.bonus;
    milestone = m;   // the highest crossed becomes the displayed title
    awarded = Math.max(awarded, m.day);
    if (m.day === 7 && freezes < STREAK.FREEZE_MAX) {
      freezes = Math.min(STREAK.FREEZE_MAX, freezes + 1);
      freezeEarned = true;
    }
  }
  if (bonus > 0) {
    ch.cash = Number(ch.cash) + bonus;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: bonus, reason: 'streak:milestone' });
    if (milestone) ch.title = milestone.title;   // persisted positionally by withCharacter (title=$30)
    await notify(client, ch.id, 'streak_milestone', { day: milestone.day, title: milestone.title, bonus }).catch(() => {});
  }
  await client.query(
    'UPDATE account_persistent SET login_streak=$2, login_day=$3, streak_best=$4, streak_milestone=$5, streak_freezes=$6 WHERE account_id=$1',
    [acct, run, today, best, awarded, freezes]);
  if (h.acct) h.acct.streak_freezes = freezes;
  return { ok: true, streak: run, cash, best, rank: streakRankOf(best).name,
    streakFreezes: freezes,
    ...(freezeUsed ? { freezeUsed: true } : {}),
    ...(freezeEarned ? { freezeEarned: true } : {}),
    milestone: milestone ? { day: milestone.day, title: milestone.title, bonus } : undefined };
}

export async function streakBoard(ch: CharacterRecord, client: PoolClientLike) {
  const acct = (await client.query(
    'SELECT login_streak, login_day, streak_best, streak_milestone, streak_freezes FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0] || {};
  const today = dayOf();
  const lastDay = Number(acct?.login_day || 0);
  const run = Number(acct?.login_streak || 0);
  const freezes = Math.max(0, Number(acct?.streak_freezes || 0));
  const dailyClaimRows = (await client.query(
    "SELECT scope FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND ((scope='streak_freeze' AND claim_id='used') OR (scope='daily_streak' AND claim_id='claim'))",
    [ch.account_id, today],
  )).rows;
  const freezeCoveredToday = dailyClaimRows.some((r: DomainValue) => r.scope === 'streak_freeze');
  const claimedToday = lastDay === today || dailyClaimRows.some((r: DomainValue) => r.scope === 'daily_streak');
  const nextRun = claimedToday ? run
    : (lastDay === today - 1 || (lastDay === today - 2 && run > 0 && (freezes > 0 || freezeCoveredToday)) ? run + 1 : 1);
  const best = Number(acct?.streak_best || 0);
  return {
    streak: run,
    claimedToday,
    atRisk: !claimedToday && run >= 1 && (lastDay === today - 1 || (lastDay === today - 2 && (freezes > 0 || freezeCoveredToday))),
    streakFreezes: freezes,
    freezeMax: STREAK.FREEZE_MAX,
    todayReward: claimedToday ? 0 : streakReward(nextRun),
    todayDay: nextRun,
    best, rank: streakRankOf(best).name,
    maxDay: STREAK.MAX_DAY,
    rewards: STREAK.REWARDS,
    milestones: STREAK.MILESTONES.map((m: DomainValue) => ({ day: m.day, title: m.title, bonus: m.bonus, unlocked: best >= m.day })),
    nextMilestone: STREAK.MILESTONES.find((m: DomainValue) => m.day > best) || null,
    awarded: Number(acct?.streak_milestone || 0),
  };
}

export async function streakLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT ap.account_id, ap.streak_best, ap.login_streak, c.name
       FROM account_persistent ap
       LEFT JOIN characters c ON c.account_id=ap.account_id AND c.alive
      WHERE ap.streak_best > 0 AND NOT ap.agent_flag AND NOT ap.npc_flag
      ORDER BY ap.streak_best DESC, ap.login_streak DESC LIMIT 25`)).rows;
  return rows.map((r: DomainValue) => ({
    name: r.name || 'a ghost', best: Number(r.streak_best), current: Number(r.login_streak),
    rank: streakRankOf(Number(r.streak_best)).name,
  }));
}
