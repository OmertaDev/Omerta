import type { DbPool } from './types.ts';
import { OPENING_SPRINT_DAYS, dayOf, seasonDayOf, seasonIdxOf, seasonModOf } from './rules.ts';
import { bus } from './game.ts';
import { dailyCaperSeedOf } from './caper.ts';
import { referendumCycleOf, referendumDaysLeftOf } from './referendum.ts';

export const DAILY_CASH_MESSAGE = 'Daily Cash reminder: tweet about OMERTÀ or invite new players to your crew. Open Start Here to share your referral link, complete the daily tasks, and collect eligible in-game cash rewards.';

export function buildReunionDispatch(now = Date.now()) {
  const day = dayOf(now);
  const caperCode = dailyCaperSeedOf(day);
  const season = seasonIdxOf(day);
  const seasonDay = seasonDayOf(day) + 1;
  const twist = seasonModOf(season);
  const refCycle = referendumCycleOf(day);
  const refDaysLeft = referendumDaysLeftOf(day);
  const sprintActive = seasonDay <= OPENING_SPRINT_DAYS;
  return {
    day,
    caperCode,
    season,
    seasonDay,
    twist: { id: twist.id, name: twist.name },
    sprintActive,
    referendumCycle: refCycle,
    referendumDaysLeft: refDaysLeft,
    headline: sprintActive
      ? `Season ${season} Opening Sprint (Day ${seasonDay}/${OPENING_SPRINT_DAYS}) · CAPER-${caperCode} live`
      : `Daily Caper CAPER-${caperCode} live · ${twist.name} in force`,
    body: `Tonight’s seeded run is CAPER-${caperCode} (3 minutes, zero gear gap). Street Referendum Cycle #${refCycle} closes in ${refDaysLeft}d — every living account gets an equal vote.`,
    sharePath: `/caper/${caperCode}`,
  };
}

export async function sendDailyCashReminders(pool: DbPool, now = Date.now()) {
  const dispatch = buildReunionDispatch(now);
  const payload = {
    message: DAILY_CASH_MESSAGE,
    reunionHeadline: dispatch.headline,
    reunionBody: dispatch.body,
    caperCode: dispatch.caperCode,
    tab: 'start',
    day: dispatch.day,
  };
  const result = await pool.query(`
    INSERT INTO notifications (id, character_id, type, payload)
    SELECT 'daily-cash:' || c.account_id || ':' || $1, c.id, 'daily_cash_reminder', $2
    FROM characters c
    JOIN accounts a ON a.id=c.account_id
    LEFT JOIN account_persistent ap ON ap.account_id=c.account_id
    LEFT JOIN notifications n ON n.id='daily-cash:' || c.account_id || ':' || $1
    WHERE c.alive=true AND c.is_npc=false AND a.status <> 'banned'
      AND NOT COALESCE(ap.agent_flag, false) AND NOT COALESCE(ap.npc_flag, false)
      AND n.id IS NULL
    ON CONFLICT (id) DO NOTHING
    RETURNING character_id`, [String(payload.day), JSON.stringify(payload)]);
  for (const row of result.rows) {
    bus.emit(`me:${row.character_id}`, { type: 'daily_cash_reminder', payload });
  }
  return { sent: result.rowCount };
}
