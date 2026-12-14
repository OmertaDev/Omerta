import type { DomainValue } from './types.ts';
import { cityEventOf, dayOf, M3, bustAttemptsLeft, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';

const BUST_REWARD_CAP = 4500;
const BUST_REWARD_MAX_SECONDS = 300;
const BUST_BONUS_CAP = 0.20;

export function rescueQuote(actor: DomainValue, target: DomainValue, now = Date.now()) {
  const remaining = target.alive === false ? 0 : Math.max(0, (new Date(target.jail_until || 0).getTime() - now) / 1000);
  const blockers: DomainValue[] = [];
  if (jailed(actor, now)) blockers.push('jailed');
  if (hospitalized(actor, now)) blockers.push('hospitalized');
  if (safeHoused(actor, now)) blockers.push('safehouse');
  if (witproActive(actor, now)) blockers.push('witpro');
  if (bustAttemptsLeft(actor) === 0) blockers.push('attempts');
  if (remaining <= 0) blockers.push('free');
  const bustsBonus = Math.min(BUST_BONUS_CAP, (Number(actor.busts) || 0) * 0.02);
  return {
    jailed: remaining > 0, remainingSeconds: Math.ceil(remaining),
    canAttempt: blockers.length === 0, blockers,
    chance: remaining > 0 ? Math.max(.10, Math.min(.90, .7 - remaining / 400 + bustsBonus + (cityEventOf(dayOf()).bustAdd || 0))) : 0,
    reward: remaining > 0 ? Math.min(BUST_REWARD_CAP, Math.floor(500 + Math.min(remaining, BUST_REWARD_MAX_SECONDS) * 15)) : 0,
    failureJailSeconds: M3.BUST_FAIL_JAIL_S,
  };
}
