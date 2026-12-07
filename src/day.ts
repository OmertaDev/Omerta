import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE DAY — the returning player's one-glance checklist. The game grew SEVEN daily surfaces (the login
import { streakBoard } from './streak.ts';
import { getDaily } from './growth.ts';
import { hustleBoard } from './hustle.ts';
import { cornerBoard } from './corner.ts';
import { regimenBoard } from './regimen.ts';
import { dailyLiveFor } from './rules.ts';

export async function dayBoard(client: PoolClientLike, ch: CharacterRecord, h: ActionContext) {
  const streak = await streakBoard(ch, client);
  const daily = await getDaily(client, ch.id);
  const hustle = await hustleBoard(ch, client);
  const corner = await cornerBoard(ch, client);
  const regimen = await regimenBoard(ch, client, h);
  const items: DomainValue[] = [];

  items.push({ id: 'streak', label: 'Daily streak', tab: 'start',
    state: streak.claimedToday ? 'done' : 'ready',
    detail: streak.claimedToday ? `day ${streak.streak} claimed` : `claim day ${streak.todayDay} — $${streak.todayReward}` });

  const claimedIds = daily.jobs.filter((j: DomainValue) => j.claimed).map((j: DomainValue) => j.id);
  const live = dailyLiveFor(claimedIds, { gangId: h.owned.gangId });
  const liveIds = new Set(live.map((j: DomainValue) => j.id));
  const ready = daily.jobs.filter((j: DomainValue) => liveIds.has(j.id) && j.progress >= j.goal).length;
  const openN = live.length;
  const openJobs = daily.jobs.filter((j: DomainValue) => liveIds.has(j.id));
  const target = openJobs.find((j: DomainValue) => j.progress >= j.goal) || openJobs[0];
  const targetReady = target && target.progress >= target.goal;
  items.push({ id: 'contracts', label: 'Daily contracts', tab: target ? (targetReady ? 'streets' : target.tab) : 'start', count: ready,
    state: openN === 0 ? 'done' : ready > 0 ? 'ready' : 'todo',
    detail: openN === 0 ? 'all claimed' : targetReady ? `${target.name} ready to collect` : `${target.name} — ${target.progress}/${target.goal}` });

  items.push({ id: 'hustle', label: "Tonight's hustle", tab: 'streets',
    state: hustle.done ? 'done' : hustle.here ? 'ready' : 'todo',
    detail: hustle.done ? 'payoff collected' : `step ${hustle.step + 1}/3 — ${hustle.what}` });

  items.push({ id: 'corner', label: 'Word on the street', tab: 'streets', count: corner.leftToday,
    state: corner.leftToday <= 0 ? 'done' : 'ready',
    detail: corner.leftToday <= 0 ? 'done for today' : `${corner.leftToday} corner job${corner.leftToday === 1 ? '' : 's'} available` });

  const drills = regimen.drills || [];
  const claimable = drills.filter((d: DomainValue) => d.done && !d.claimed).length;
  const anyOpen = drills.some((d: DomainValue) => !d.claimed);
  items.push({ id: 'drills', label: 'Trainer drills', tab: 'life', count: claimable,
    state: !anyOpen ? 'done' : claimable > 0 ? 'ready' : 'todo',
    detail: !anyOpen ? 'all drills done' : claimable > 0 ? `${claimable} drill${claimable === 1 ? '' : 's'} ready` : 'drills in progress' });

  const readyN = items.filter((i: DomainValue) => i.state === 'ready').length;
  const doneN = items.filter((i: DomainValue) => i.state === 'done').length;
  return { items, ready: readyN, done: doneN, total: items.length };
}
