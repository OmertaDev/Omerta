import type { ActionContext, CharacterRecord, PoolClientLike, Queryable } from './types.ts';
import { GameError } from './game.ts';
import { COMEBACK, STREAK, dayOf, seasonModOf } from './rules.ts';
import { dailyCaperSeedOf } from './caper.ts';

interface ComebackAccountRow {
  last_active_at: string | Date | null;
  comeback_until: string | Date | null;
  comeback_claimed_at: string | Date | null;
  comeback_away_days: number;
  comeback_returned_at?: string | Date | null;
  login_streak: number;
  login_day: number;
  streak_best: number;
  streak_freezes: number;
  agent_flag: boolean;
}

const DAY_MS = 86_400_000;
export const COMEBACK_RETURN_GRACE_MS = 24 * 3_600_000;

export function effectiveBankedAwayDays(
  row: { comeback_away_days?: number | string | null; comeback_returned_at?: string | Date | null } | null | undefined,
  nowMs = Date.now(),
): number {
  const banked = Math.max(0, Number(row?.comeback_away_days || 0));
  if (banked <= 0) return 0;
  if (row?.comeback_returned_at) {
    const retMs = new Date(row.comeback_returned_at).getTime();
    if (Number.isFinite(retMs) && (nowMs - retMs) >= COMEBACK_RETURN_GRACE_MS) return 0;
  }
  return banked;
}

export function computeAwayDays(lastActiveAt: string | Date | null, createdAt?: string | Date | null, nowMs = Date.now()): number {
  const ref = lastActiveAt || createdAt || null;
  if (!ref) return 0;
  const ms = new Date(ref).getTime();
  if (!Number.isFinite(ms) || ms >= nowMs) return 0;
  return Math.floor((nowMs - ms) / DAY_MS);
}

export function comebackBuffActive(acct: { comeback_until?: string | Date | null; agent_flag?: boolean } | null | undefined, nowMs = Date.now()): boolean {
  if (!acct || acct.agent_flag || !acct.comeback_until) return false;
  const untilMs = new Date(acct.comeback_until).getTime();
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

export function streakAmnestyTarget(streakBest: number, currentStreak: number): number {
  const best = Math.max(0, Math.floor(Number(streakBest) || 0));
  const cur = Math.max(0, Math.floor(Number(currentStreak) || 0));
  if (best < 4) return cur;
  const restored = Math.max(COMEBACK.STREAK_AMNESTY_MIN, Math.floor(best * COMEBACK.STREAK_AMNESTY_RATIO));
  return Math.max(cur, restored);
}

export async function comebackBoard(db: Queryable, ch: CharacterRecord, nowMs = Date.now()) {
  const row = (await db.query(
    `SELECT last_active_at, comeback_until, comeback_claimed_at, comeback_away_days, comeback_returned_at,
            login_streak, login_day, streak_best, streak_freezes, agent_flag
       FROM account_persistent WHERE account_id=$1`,
    [ch.account_id],
  )).rows[0] as ComebackAccountRow | undefined;

  const coldFronts = Number((await db.query(
    `SELECT COUNT(*) n FROM businesses
      WHERE character_id=$1
        AND upkeep_at IS NOT NULL
        AND upkeep_at < now() - INTERVAL '72 hours'
        AND (torched_until IS NULL OR torched_until <= now())`,
    [ch.id],
  )).rows[0]?.n || 0);

  const isAgent = Boolean(row?.agent_flag);
  const measuredAway = computeAwayDays(row?.last_active_at || null, null, nowMs);
  const recordedAway = effectiveBankedAwayDays(row, nowMs);
  const awayDays = Math.max(measuredAway, recordedAway);
  const activeUntilMs = row?.comeback_until ? new Date(row.comeback_until).getTime() : 0;
  const active = !isAgent && Number.isFinite(activeUntilMs) && activeUntilMs > nowMs;
  const lastClaimMs = row?.comeback_claimed_at ? new Date(row.comeback_claimed_at).getTime() : 0;
  const claimCoolClear = !lastClaimMs || (nowMs - lastClaimMs) >= COMEBACK.RECLAIM_COOLDOWN_DAYS * DAY_MS;
  const quickAwayDays = Number(COMEBACK.QUICK_AWAY_DAYS || 2);
  const fullEligible = !isAgent && !active && claimCoolClear && awayDays >= COMEBACK.AWAY_DAYS;
  const quickEligible = !isAgent && !active && claimCoolClear && awayDays >= quickAwayDays && awayDays < COMEBACK.AWAY_DAYS;
  const eligible = fullEligible || quickEligible;
  const tier: 'full' | 'quick' | null = fullEligible ? 'full' : quickEligible ? 'quick' : null;
  const buffHours = tier === 'quick' ? Number(COMEBACK.QUICK_BUFF_HOURS || 24) : COMEBACK.BUFF_HOURS;

  const amnestyPreview = tier === 'full'
    ? streakAmnestyTarget(Number(row?.streak_best || 0), Number(row?.login_streak || 0))
    : Number(row?.login_streak || 0);
  const willRestoreStreak = tier === 'full' && amnestyPreview > Number(row?.login_streak || 0);
  const willGrantFreeze = tier === 'quick' && Number(row?.streak_freezes || 0) < STREAK.FREEZE_MAX;
  const mod = seasonModOf();
  const todayCaperCode = dailyCaperSeedOf();

  return {
    eligible,
    tier,
    active,
    awayDays,
    requiredAwayDays: quickAwayDays,
    fullAwayDays: COMEBACK.AWAY_DAYS,
    buffHours,
    activeUntil: active ? new Date(activeUntilMs).toISOString() : null,
    remainingHours: active ? Math.max(1, Math.ceil((activeUntilMs - nowMs) / 3_600_000)) : 0,
    respectMult: COMEBACK.RESPECT_MULT,
    coldFrontsCount: coldFronts,
    streakFreezeGranted: willGrantFreeze,
    streakAmnesty: {
      currentStreak: Number(row?.login_streak || 0),
      bestStreak: Number(row?.streak_best || 0),
      restoredTo: amnestyPreview,
      applies: willRestoreStreak,
    },
    briefing: {
      headline: tier === 'full'
        ? `Welcome back after ${awayDays} days off the grid.`
        : tier === 'quick'
          ? `Back on the block after ${awayDays} days away.`
          : active
            ? 'Back in Town buff active — rested respect ramp live.'
            : 'You are current on the city ledger.',
      seasonTwist: { id: mod.id, name: mod.name, blurb: mod.blurb },
      todayCaperCode,
      notes: [
        `Season twist in force: ${mod.name}.`,
        `Today’s seeded Daily Caper is CAPER-${todayCaperCode} (60-second run, zero gear gap).`,
        tier === 'full' && coldFronts > 0
          ? `${coldFronts} cold front${coldFronts === 1 ? '' : 's'} can be thawed for free with your comeback claim.`
          : tier === 'quick'
            ? `Claim a ${buffHours}h +25% Respect ramp${willGrantFreeze ? ' + 1 streak-freeze grace' : ''} and jump straight into today’s Caper.`
            : 'Your fronts are clear — jump straight into Tonight’s 3 Moves.',
      ],
    },
  };
}

export async function claimComeback(
  ch: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  nowMs = Date.now(),
) {
  const row = (await client.query(
    `SELECT last_active_at, comeback_until, comeback_claimed_at, comeback_away_days, comeback_returned_at,
            login_streak, login_day, streak_best, streak_freezes, agent_flag
       FROM account_persistent WHERE account_id=$1 FOR UPDATE`,
    [ch.account_id],
  )).rows[0] as ComebackAccountRow | undefined;

  if (!row) throw new GameError('no_account', 'Account ledger not found.');
  if (row.agent_flag) throw new GameError('agent', 'Autonomous agent accounts do not claim the human comeback amnesty.');

  const activeUntilMs = row.comeback_until ? new Date(row.comeback_until).getTime() : 0;
  if (Number.isFinite(activeUntilMs) && activeUntilMs > nowMs) {
    throw new GameError('already_active', 'Your Back in Town comeback boost is already live.');
  }
  const lastClaimMs = row.comeback_claimed_at ? new Date(row.comeback_claimed_at).getTime() : 0;
  if (lastClaimMs && (nowMs - lastClaimMs) < COMEBACK.RECLAIM_COOLDOWN_DAYS * DAY_MS) {
    throw new GameError('cooldown', 'Comeback amnesty was already claimed recently.');
  }

  const measuredAway = computeAwayDays(row.last_active_at, null, nowMs);
  const awayDays = Math.max(measuredAway, effectiveBankedAwayDays(row, nowMs));
  const quickAwayDays = Number(COMEBACK.QUICK_AWAY_DAYS || 2);
  if (awayDays < quickAwayDays) {
    throw new GameError('not_eligible', `Comeback amnesty unlocks after ${quickAwayDays}+ days away from the city.`);
  }

  const isFull = awayDays >= COMEBACK.AWAY_DAYS;
  const tier: 'full' | 'quick' = isFull ? 'full' : 'quick';
  const buffHours = isFull ? COMEBACK.BUFF_HOURS : Number(COMEBACK.QUICK_BUFF_HOURS || 24);
  const until = new Date(nowMs + buffHours * 3_600_000);
  const today = dayOf(nowMs);
  const targetStreak = isFull ? streakAmnestyTarget(Number(row.streak_best || 0), Number(row.login_streak || 0)) : Number(row.login_streak || 0);
  const restoredStreak = isFull && targetStreak > Number(row.login_streak || 0);
  const nextStreak = restoredStreak ? targetStreak : Number(row.login_streak || 0);
  const currentLoginDay = Number(row.login_day || 0);
  const nextLoginDay = restoredStreak && currentLoginDay < today
    ? Math.max(0, today - 1)
    : currentLoginDay;
  const curFreezes = Math.max(0, Number(row.streak_freezes || 0));
  const streakFreezeGranted = !isFull && curFreezes < STREAK.FREEZE_MAX;
  const nextFreezes = streakFreezeGranted ? Math.min(STREAK.FREEZE_MAX, curFreezes + 1) : curFreezes;

  await client.query(
    `UPDATE account_persistent
        SET comeback_until=$2,
            comeback_claimed_at=now(),
            comeback_away_days=0,
            comeback_returned_at=NULL,
            last_active_at=now(),
            login_streak=$3,
            login_day=$4,
            streak_freezes=$5
      WHERE account_id=$1`,
    [ch.account_id, until, nextStreak, nextLoginDay, nextFreezes],
  );
  if (h.acct) {
    h.acct.comeback_until = until;
    h.acct.comeback_away_days = 0;
    h.acct.comeback_returned_at = null;
    h.acct.last_active_at = new Date(nowMs);
  }

  // Free 1-click safe front thaw (7+ day full tier — clears cold lock and resets accrual start so zero unearned cold-period cash is minted).
  let frontsThawed = 0;
  if (isFull) {
    const thawed = await client.query(
      `UPDATE businesses
          SET upkeep_at=now(),
              last_collect_at=now()
        WHERE character_id=$1
          AND upkeep_at IS NOT NULL
          AND upkeep_at < now() - INTERVAL '72 hours'
          AND (torched_until IS NULL OR torched_until <= now())`,
      [ch.id],
    );
    frontsThawed = Number(thawed.rowCount || 0);
  }

  await h.track(client, ch.account_id, 'comeback_claim', {
    awayDays,
    tier,
    frontsThawed,
    restoredStreak,
    nextStreak,
    streakFreezeGranted,
  });

  return {
    ok: true,
    tier,
    awayDays,
    buffHours,
    activeUntil: until.toISOString(),
    respectMult: COMEBACK.RESPECT_MULT,
    frontsThawed,
    streakRestored: restoredStreak,
    streakFreezeGranted,
    loginStreak: nextStreak,
    message: `${isFull ? 'Back in Town' : 'Back on the Block'} live for ${buffHours}h (+25% respect${frontsThawed ? `, ${frontsThawed} cold front${frontsThawed === 1 ? '' : 's'} thawed free` : ''}${restoredStreak ? `, streak restored to Day ${nextStreak}` : ''}${streakFreezeGranted ? ', +1 streak freeze' : ''}).`,
  };
}
