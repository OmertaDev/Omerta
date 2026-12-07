// THE DAY — the returning player's one-glance checklist. The game grew SEVEN daily surfaces (the login
// streak, daily contracts, the hustle, the corner, trainer drills, the daily lead, the morning paper),
// each on its own tab, so "what should I do today" meant hunting through the whole console. This
// consolidates the actionable ones into a single ordered checklist — ready / in-progress / done, each
// with a one-tap jump — so a player who logs in for ten minutes can see and clear their day at once.
//
// PURE READ — it reuses the existing board readers (streak / daily / hustle / corner / drills), so the
// number here and the number on each tab can never disagree. ZERO §10.4 (no value moves, no row written).
import { streakBoard } from './streak.js';
import { getDaily } from './growth.js';
import { hustleBoard } from './hustle.js';
import { cornerBoard } from './corner.js';
import { regimenBoard } from './regimen.js';
import { dailyLiveFor, flashpointOf, levelOf, usd } from './rules.js';
import { unclaimedCityIntelCountOf } from './syndicate.js';

export async function dayBoard(client, ch, h) {
  // reuse the real board readers (DRY — the day-checklist and each tab read the same source).
  // SEQUENTIAL, not Promise.all: these all share ONE pooled client, and node-pg cannot run
  // concurrent queries on a single connection — it queues them behind a DeprecationWarning today
  // and THROWS from pg@9. So the parallel form bought no speed at all (the connection serializes
  // them either way) while carrying a latent break; the honest shape is to say so. Giving each
  // reader its own connection is the wrong fix twice over: it would read outside this request's
  // transaction snapshot, and acquiring N connections per request is the pool-exhaustion shape.
  const streak = await streakBoard(ch, client);
  const daily = await getDaily(client, ch.id);
  const hustle = await hustleBoard(ch, client);
  const corner = await cornerBoard(ch, client);
  const regimen = await regimenBoard(ch, client, h);
  const items = [];

  // 1) the login streak — the habit anchor
  items.push({ id: 'streak', label: 'Daily streak', tab: 'start',
    state: streak.claimedToday ? 'done' : 'ready',
    detail: streak.claimedToday ? `day ${streak.streak} claimed` : `claim day ${streak.todayDay} — $${streak.todayReward}` });

  // 2) daily contracts — count only the LIVE ones (a solo player's gang-gated tribute is not "todo",
  // it's out of reach — the coach work-board discipline, so the number never points at a dead task)
  const claimedIds = daily.jobs.filter((j) => j.claimed).map((j) => j.id);
  const live = dailyLiveFor(claimedIds, { gangId: h.owned.gangId });
  const liveIds = new Set(live.map((j) => j.id));
  const ready = daily.jobs.filter((j) => liveIds.has(j.id) && j.progress >= j.goal).length;
  const openN = live.length;
  const openJobs = daily.jobs.filter((j) => liveIds.has(j.id));
  const target = openJobs.find((j) => j.progress >= j.goal) || openJobs[0];
  const targetReady = target && target.progress >= target.goal;
  items.push({ id: 'contracts', label: 'Daily contracts', tab: target ? (targetReady ? 'streets' : target.tab) : 'start', count: ready,
    state: openN === 0 ? 'done' : ready > 0 ? 'ready' : 'todo',
    detail: openN === 0 ? 'all claimed' : targetReady ? `${target.name} ready to collect` : `${target.name} — ${target.progress}/${target.goal}` });

  // 3) tonight's hustle — the three-stop chain that routes you around the map
  items.push({ id: 'hustle', label: "Tonight's hustle", tab: 'streets',
    state: hustle.done ? 'done' : hustle.here ? 'ready' : 'todo',
    detail: hustle.done ? 'payoff collected' : `step ${hustle.step + 1}/3 — ${hustle.what}` });

  // 4) word on the street — the district corner jobs
  items.push({ id: 'corner', label: 'Word on the street', tab: 'streets', count: corner.leftToday,
    state: corner.leftToday <= 0 ? 'done' : 'ready',
    detail: corner.leftToday <= 0 ? 'done for today' : `${corner.leftToday} corner job${corner.leftToday === 1 ? '' : 's'} available` });

  // 5) trainer drills — the fixtures' daily jobs (a drill is claimable when its task is DONE and unclaimed)
  const drills = regimen.drills || [];
  const claimable = drills.filter((d) => d.done && !d.claimed).length;
  const anyOpen = drills.some((d) => !d.claimed);
  items.push({ id: 'drills', label: 'Trainer drills', tab: 'life', count: claimable,
    state: !anyOpen ? 'done' : claimable > 0 ? 'ready' : 'todo',
    detail: !anyOpen ? 'all drills done' : claimable > 0 ? `${claimable} drill${claimable === 1 ? '' : 's'} ready` : 'drills in progress' });

  const readyN = items.filter((i) => i.state === 'ready').length;
  const doneN = items.filter((i) => i.state === 'done').length;

  // Wave 7 — Unified 1-Click Operations & Alerts Triage strip on /v1/home & /v1/day.
  const alerts = [];
  const nowMs = Date.now();
  const activeHunts = Number((await client.query(
    'SELECT COUNT(*) n FROM searches WHERE target=$1', [ch.id],
  )).rows[0]?.n || 0);
  if (activeHunts > 0) {
    alerts.push({
      id: 'manhunt', severity: 'critical', icon: '🎯',
      label: `${activeHunts} active gunman search${activeHunts === 1 ? '' : 'es'} on your trail`,
      cta: 'Go to Ground', tab: 'life', actionMethod: 'POST', actionPath: '/v1/safehouse', actionBody: { tier: 'motel' },
    });
  }
  if (ch.indicted_until && new Date(ch.indicted_until).getTime() > nowMs) {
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
    'SELECT * FROM businesses WHERE character_id=$1',
    [ch.id],
  )).rows;
  if (bizRows.length > 0) {
    const coldN = bizRows.filter((b) => b.upkeep_at && (nowMs - new Date(b.upkeep_at).getTime()) > 24 * 3600 * 1000).length;
    const torchedN = bizRows.filter((b) => b.torched_until && new Date(b.torched_until).getTime() > nowMs).length;
    if (coldN > 0 || torchedN > 0) {
      alerts.push({
        id: 'fronts_alert', severity: 'warn', icon: '🏢',
        label: `${coldN > 0 ? `${coldN} cold front${coldN === 1 ? '' : 's'}` : ''}${coldN > 0 && torchedN > 0 ? ' · ' : ''}${torchedN > 0 ? `${torchedN} torched` : ''}`,
        cta: 'Triage Empire', tab: 'empire',
      });
    } else {
      alerts.push({
        id: 'fronts_sweep', severity: 'ready', icon: '💼',
        label: `${bizRows.length} front${bizRows.length === 1 ? '' : 's'} banking passive take`,
        cta: 'Sweep Safe Fronts', tab: 'empire', actionMethod: 'POST', actionPath: '/v1/business/sweep', actionBody: {},
      });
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
      cta: 'Unload Convoy', tab: 'trade',
      ...(ch.loc === arrivedConvoy.destination
        ? { actionMethod: 'POST', actionPath: `/v1/convoy/${arrivedConvoy.id}/collect`, actionBody: {} }
        : {}),
    });
  }
  const unclaimedIntel = await unclaimedCityIntelCountOf(client, ch.account_id);
  if (unclaimedIntel > 0) {
    alerts.push({
      id: 'city_intel', severity: 'ready', icon: '🕵️',
      label: `${unclaimedIntel} City 1.5 case dossier${unclaimedIntel === 1 ? '' : 's'} ready (−8 Heat + Inside Tip)`,
      cta: 'Extract Intel', tab: 'fieldwork', actionMethod: 'POST', actionPath: '/v1/syndicate/city-intel', actionBody: {},
    });
  }
  const lvl = levelOf(Number(ch.respect || 0));
  if ((lvl >= 8 || Number(ch.cash || 0) + Number(ch.bank || 0) >= 20000) && !h.acct?.will_beneficiary) {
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
