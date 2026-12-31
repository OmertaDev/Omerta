import type { DomainValue } from './types.ts';
import { coolLeft } from './rules.ts';
// Advisory board projections. Execution rechecks every condition under its existing locks.
export function heistMemberReadiness(member: DomainValue, now = Date.now()) {
  if (!member.alive) return { ready: false, committed: false, blockers: ['dead'] };
  const committed = !!(member.committed_until && new Date(member.committed_until).getTime() > now);
  const hardBlockers: DomainValue[] = [];
  if (member.safe_until && new Date(member.safe_until).getTime() > now) hardBlockers.push('safehouse');
  if (member.witpro_until && new Date(member.witpro_until).getTime() > now) hardBlockers.push('witpro');
  if (member.bleeding) hardBlockers.push('bleeding');
  const cd = !('crew_heist_at' in member)
    ? coolLeft(member.heist_at, now)
    : !member.heist_at
      ? 0
      : member.crew_heist_at
        ? coolLeft(member.crew_heist_at, now)
        : member.solo_heist_at
          ? 0
          : coolLeft(member.heist_at, now);
  if (!member.hired && cd > 0) hardBlockers.push('cooldown');
  if (hardBlockers.length) {
    return { ready: false, committed, blockers: hardBlockers };
  }
  if (committed) return { ready: true, committed: true, blockers: [] };
  const blockers: DomainValue[] = [];
  for (const [field, code] of [['jail_until', 'jailed'], ['hosp_until', 'hospitalized'], ['safe_until', 'safehouse']]) {
    if (member[field] && new Date(member[field]).getTime() > now) blockers.push(code);
  }
  return { ready: blockers.length === 0, committed: false, blockers };
}

export function recommendHeistRole(roles: DomainValue, roleStats: DomainValue, stats: DomainValue) {
  return roles.reduce((best: DomainValue, role: DomainValue) => best === null || Number(stats[roleStats[role]] || 0) > Number(stats[roleStats[best]] || 0)
    ? role : best, null);
}
