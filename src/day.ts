import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE DAY — the returning player's one-glance checklist. The game grew SEVEN daily surfaces (the login
// streak, daily contracts, the hustle, the corner, trainer drills, the daily lead, the morning paper),
// each on its own tab, so "what should I do today" meant hunting through the whole console. This
// consolidates the actionable ones into a single ordered checklist — ready / in-progress / done, each
// with a one-tap jump — so a player who logs in for ten minutes can see and clear their day at once.
//
// PURE READ — it reuses the existing board readers (streak / daily / hustle / corner / drills), so the
// number here and the number on each tab can never disagree. ZERO §10.4 (no value moves, no row written).
import { streakBoard } from './streak.ts';
import { getDaily } from './growth.ts';
import { hustleBoard } from './hustle.ts';
import { cornerBoard } from './corner.ts';
import { regimenBoard } from './regimen.ts';
import { CONSTANTS, dailyLiveFor, flashpointOf, levelOf, pathFx, usd } from './rules.ts';
import { unclaimedCityIntelCountOf } from './syndicate.ts';
import { accrued, decayedScrutiny, isCold, isTorched } from './business.ts';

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

  // 2) daily contracts — count only the LIVE ones (a solo player's gang-gated tribute is not "todo",
  // it's out of reach — the coach work-board discipline, so the number never points at a dead task)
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

  // Wave 7 — Unified 1-Click Operations & Alerts Triage strip on /v1/home & /v1/day.
  const alerts: DomainValue[] = [];
  const nowMs = Date.now();
  const activeHunts = Number((await client.query(
    'SELECT COUNT(*) n FROM searches WHERE target=$1', [ch.id],
  )).rows[0]?.n || 0);
  if (activeHunts > 0) {
    alerts.push({
      id: 'manhunt', severity: 'critical', icon: '🎯',
      label: `${activeHunts} active gunman search${activeHunts === 1 ? '' : 'es'} on your trail`,
      cta: 'Go to Ground', tab: 'pvp', actionMethod: 'POST', actionPath: '/v1/safehouse', actionBody: {},
    });
  }
  if (ch.indicted_at) {
    alerts.push({
      id: 'indicted', severity: 'critical', icon: '⚖️',
      label: 'Federal RICO indictment active — fronts frozen until cleared',
      cta: 'Open Courthouse', tab: 'law',
    });
  } else if (Number(ch.heat || 0) >= 65) {
    alerts.push({
      id: 'heat', severity: 'warn', icon: '🚨',
      label: `Heat at ${Math.round(Number(ch.heat || 0))} — cops closing in`,
      cta: 'Lay Low / Bribe', tab: 'law',
    });
  }
  const dueDebt = (await client.query(
    "SELECT id, principal, rate, lender_character, due_at FROM loans WHERE borrower_character=$1 AND status='active' ORDER BY due_at ASC LIMIT 1",
    [ch.id],
  )).rows[0];
  if (dueDebt && new Date(dueDebt.due_at).getTime() - nowMs < 12 * 3600 * 1000) {
    alerts.push({
      id: 'debt', severity: 'critical', icon: '💸',
      label: 'Loan marker due within 12h — repay before welsher mark lands',
      cta: 'Repay Shylock', tab: 'loans',
      ...(dueDebt.lender_character === 'HOUSE'
        ? { actionMethod: 'POST', actionPath: '/v1/loans/house/repay', actionBody: {} }
        : { actionMethod: 'POST', actionPath: `/v1/loans/${dueDebt.id}/repay`, actionBody: {} }),
    });
  }
  const bizRows = (await client.query(
    'SELECT kind, tier, spec, scrutiny, scrutiny_at, last_collect_at, torched_until, launder_at, upkeep_at FROM businesses WHERE character_id=$1',
    [ch.id],
  )).rows;
  if (bizRows.length > 0) {
    const coldN = bizRows.filter((b: DomainValue) => isCold(b, nowMs)).length;
    const torchedN = bizRows.filter((b: DomainValue) => isTorched(b, nowMs)).length;
    if (coldN > 0 || torchedN > 0) {
      alerts.push({
        id: 'fronts_alert', severity: 'warn', icon: '🏢',
        label: `${coldN > 0 ? `${coldN} cold front${coldN === 1 ? '' : 's'}` : ''}${coldN > 0 && torchedN > 0 ? ' · ' : ''}${torchedN > 0 ? `${torchedN} torched` : ''}`,
        cta: 'Triage Empire', tab: 'empire',
      });
    } else {
      const safeRows = bizRows.filter((b: DomainValue) =>
        !isCold(b, nowMs)
        && !isTorched(b, nowMs)
        && Number(b.scrutiny || 0) < CONSTANTS.BUSINESS_RAID_THRESHOLD
        && decayedScrutiny(b, nowMs) < CONSTANTS.BUSINESS_RAID_THRESHOLD);
      const safePending = Math.floor(
        safeRows.reduce((sum: number, b: DomainValue) => sum + accrued(b), 0) * pathFx(ch, 'frontIncome'),
      );
      if (safePending >= 100) {
        alerts.push({
          id: 'fronts_sweep', severity: 'ready', icon: '💼',
          label: `${safeRows.length} front${safeRows.length === 1 ? '' : 's'} banking ${usd(safePending)} safe take`,
          cta: 'Sweep Safe Fronts', tab: 'empire', actionMethod: 'POST', actionPath: '/v1/business/sweep', actionBody: {},
        });
      }
    }
  }
  const readyBatches = Number((await client.query(
    'SELECT COUNT(*) n FROM batches WHERE character_id=$1 AND done_at <= now()', [ch.id],
  )).rows[0]?.n || 0);
  if (readyBatches > 0) {
    alerts.push({
      id: 'kitchen_ready', severity: 'ready', icon: '🧪',
      label: `${readyBatches} cooked batch${readyBatches === 1 ? '' : 'es'} ready to pull`,
      cta: 'Collect Lab', tab: 'kitchen', actionMethod: 'POST', actionPath: '/v1/kitchen/collect', actionBody: {},
    });
  }
  const arrivedConvoy = (await client.query(
    "SELECT id, destination FROM convoys WHERE owner_character=$1 AND status='transit' AND arrives_at <= now() LIMIT 1",
    [ch.id],
  )).rows[0];
  if (arrivedConvoy) {
    alerts.push({
      id: 'convoy_arrived', severity: 'ready', icon: '🚚',
      label: `Freight convoy arrived in ${arrivedConvoy.destination}`,
      cta: 'Unload Convoy', tab: 'scores',
      ...(ch.loc === arrivedConvoy.destination
        ? { actionMethod: 'POST', actionPath: `/v1/convoy/${arrivedConvoy.id}/collect`, actionBody: {} }
        : {}),
    });
  }
  const unclaimedIntel = await unclaimedCityIntelCountOf(client, ch.account_id, ch);
  if (unclaimedIntel > 0) {
    alerts.push({
      id: 'city_intel', severity: 'ready', icon: '🕵️',
      label: `${unclaimedIntel} City 1.5 case dossier${unclaimedIntel === 1 ? '' : 's'} ready (−8 Heat + Inside Tip)`,
      cta: 'Extract Intel', tab: 'fieldwork', actionMethod: 'POST', actionPath: '/v1/syndicate/city-intel', actionBody: {},
    });
  }
  const lvl = levelOf(Number(ch.respect || 0));
  if ((lvl >= 8 || Number(ch.cash || 0) + Number(ch.bank || 0) >= 20000) && !ch.will_business_kind) {
    alerts.push({
      id: 'will_unsealed', severity: 'warn', icon: '📜',
      label: `Estate unsealed (${usd(Number(ch.cash || 0) + Number(ch.bank || 0))} exposed on death)`,
      cta: 'Seal Family Trust', tab: 'profile', actionMethod: 'POST', actionPath: '/v1/syndicate/will', actionBody: { kind: 'trust' },
    });
  }
  const fp = flashpointOf(nowMs);
  if (fp) {
    alerts.push({
      id: 'flashpoint', severity: 'info', icon: '🔥',
      label: `District Flashpoint live in ${fp.districtName} (+surge crime cash & tip odds)`,
      cta: ch.loc === fp.districtId ? 'Work Flashpoint' : `Travel to ${fp.districtName}`,
      tab: 'streets',
      ...(ch.loc !== fp.districtId ? { actionMethod: 'POST', actionPath: `/v1/travel/${fp.districtId}`, actionBody: {} } : {}),
    });
  }

  return { items, alerts, ready: readyN, done: doneN, total: items.length };
}
