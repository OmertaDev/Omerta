// Advisory board projections. Execution rechecks every condition under its existing locks.
export function heistMemberReadiness(member, now = Date.now()) {
  if (!member.alive) return { ready: false, committed: false, blockers: ['dead'] };
  const committed = !!(member.committed_until && new Date(member.committed_until).getTime() > now);
  if (member.safe_until && new Date(member.safe_until).getTime() > now) {
    return { ready: false, committed, blockers: ['safehouse'] };
  }
  if (committed) return { ready: true, committed: true, blockers: [] };
  const blockers = [];
  for (const [field, code] of [['jail_until', 'jailed'], ['hosp_until', 'hospitalized'],
    ['safe_until', 'safehouse'], ['heist_at', 'cooldown']]) {
    if (member[field] && new Date(member[field]).getTime() > now) blockers.push(code);
  }
  return { ready: blockers.length === 0, committed: false, blockers };
}

export function recommendHeistRole(roles, roleStats, stats) {
  return roles.reduce((best, role) => best === null || Number(stats[roleStats[role]] || 0) > Number(stats[roleStats[best]] || 0)
    ? role : best, null);
}
