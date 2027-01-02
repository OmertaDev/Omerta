import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE DAY — the returning player's one-glance checklist. The game grew SEVEN daily surfaces (the login
// streak, daily contracts, the hustle, the corner, trainer drills, the daily lead, the morning paper),
// each on its own tab, so "what should I do today" meant hunting through the whole console. This
// consolidates the actionable ones into a single ordered checklist — ready / in-progress / done, each
// with a one-tap jump — so a player who logs in for ten minutes can see and clear their day at once.
//
// PURE READ — it reuses the existing board readers (streak / daily / hustle / corner / drills), so the
// number here and the number on each tab can never disagree. ZERO §10.4 (no value moves, no row written).
import { checkinQuoteOf } from './game.ts';
import { streakBoard } from './streak.ts';
import { getDaily } from './growth.ts';
import { hustleBoard } from './hustle.ts';
import { cornerBoard } from './corner.ts';
import { regimenBoard } from './regimen.ts';
import { CONSTANTS, DUELS, ENDGAME_MILESTONES, HALFTIME_CUP_DAY, HOT_LOOT_CONFIG, OPENING_SPRINT_DAYS, PACING, ROAD_TO_30_MILESTONES, cleanHandsRankOf, dailyLiveFor, duelDivisionOf, flashpointOf, hospitalized, hotLootItemOf, inHole, jailed, levelOf, marqueeOfDay, pathFx, safeHoused, seasonActOf, seasonDayOf, seasonDaysLeft, seasonIdxOf, usd, witproActive } from './rules.ts';
import { unclaimedCityIntelCountOf } from './syndicate.ts';
import { accrued, decayedScrutiny, isCold, isTorched } from './business.ts';
import { dailyCaperSeedOf } from './caper.ts';
import { comebackBoard } from './comeback.ts';
import { flashpointCoopBoard } from './flashpoints.ts';
import { territoryOf } from './territory.ts';
import { weeklyPeerRivalOf } from './rivals.ts';
import { weeklyOperationsCupBoard } from './season.ts';
import { cashAuctionBoard } from './auction.ts';

export async function dayBoard(client: PoolClientLike, ch: CharacterRecord, h: ActionContext) {
  let streak: DomainValue;
  let daily: DomainValue;
  let hustle: DomainValue;
  let corner: DomainValue;
  let regimen: DomainValue;
  let activeHunts = 0;
  let dueDebt: DomainValue = null;
  let bizRows: DomainValue[] = [];
  let readyBatches = 0;
  let arrivedConvoy: DomainValue = null;
  let unclaimedIntel = 0;
  let terrRows: DomainValue[] = [];
  let fpCoop: Awaited<ReturnType<typeof flashpointCoopBoard>> | null = null;
  let pendingTribute = 0;
  let notifRows: Array<{ type: string; n: number | string }> = [];
  let cloudShiftRow: Record<string, unknown> | null = null;
  let starterJobsDone = 0;
  let caperDoneToday = false;
  let weeklyRival: DomainValue = null;
  let weeklyCircuit: DomainValue = null;
  let cashAuction: DomainValue = null;
  const acctId = String(h?.accountId || ch.account_id || '');
  const curLvlEarly = levelOf(Number(ch.respect || 0));
  const todayCaperCode = dailyCaperSeedOf();
  const qWeeklyRival = () => weeklyPeerRivalOf(client, ch).catch(() => null);
  const qWeeklyCircuit = () => weeklyOperationsCupBoard(client).catch(() => null);
  const qCashAuction = () => cashAuctionBoard(client, acctId).catch(() => null);
  const qCaperDone = () => client.query(
    "SELECT 1 FROM daily_caper_runs WHERE account_id=$1 AND seed_code=$2 AND status <> 'active' LIMIT 1",
    [acctId, todayCaperCode],
  ).catch(() => ({ rows: [] }));
  const qTerritory = () => (h?.owned?.gangId ? territoryOf(client, h.owned.gangId).catch(() => []) : Promise.resolve([]));
  const qFlashpointCoop = () => flashpointCoopBoard(client, ch, acctId).catch(() => null);
  const qTribute = () => client.query('SELECT pending_cash FROM syndicate_tribute WHERE recruiter_account=$1', [acctId]).catch(() => ({ rows: [] }));
  const qNotifs = () => client.query(
    "SELECT type, COUNT(*)::int AS n FROM notifications WHERE character_id=$1 AND (NOT delivered OR created_at > now() - interval '24 hours') GROUP BY type",
    [ch.id],
  ).catch(() => ({ rows: [] }));
  const qCloudShift = () => (h?.acct?.agent_flag
    ? client.query('SELECT enabled, expires_at, ticks_executed, last_tick_at, last_summary FROM agent_cloud_shifts WHERE account_id=$1', [acctId]).catch(() => ({ rows: [] }))
    : Promise.resolve({ rows: [] }));
  const qStarterJobs = () => (curLvlEarly <= 5
    ? client.query("SELECT COUNT(*)::int AS n FROM transactions WHERE character_id=$1 AND reason LIKE 'crime:%'", [ch.id]).catch(() => ({ rows: [{ n: 0 }] }))
    : Promise.resolve({ rows: [{ n: 3 }] }));

  const qSearches = () => client.query('SELECT COUNT(*) n FROM searches WHERE target=$1', [ch.id]);
  const qDebt = () => client.query(
    "SELECT id, principal, rate, lender_character, due_at FROM loans WHERE borrower_character=$1 AND status='active' ORDER BY due_at ASC LIMIT 1",
    [ch.id],
  );
  const qBiz = () => client.query(
    'SELECT kind, tier, spec, scrutiny, scrutiny_at, last_collect_at, torched_until, launder_at, upkeep_at, stocked_from_at FROM businesses WHERE character_id=$1',
    [ch.id],
  );
  const qBatches = () => client.query(
    'SELECT COUNT(*) n FROM batches WHERE character_id=$1 AND done_at <= now()',
    [ch.id],
  );
  const qConvoy = () => client.query(
    "SELECT id, destination FROM convoys WHERE owner_character=$1 AND status='transit' AND arrives_at <= now() LIMIT 1",
    [ch.id],
  );

  if (h?.readOnly) {
    const [sRes, dRes, hRes, cRes, rRes, srRes, dbRes, bzRes, btRes, cvRes, uiRes, trRes, fpRes, tbRes, nfRes, csRes, sjRes, cpRes, wrRes, wcRes, caRes] = await Promise.all([
      streakBoard(ch, client),
      getDaily(client, ch.id),
      hustleBoard(ch, client),
      cornerBoard(ch, client),
      regimenBoard(ch, client, h),
      qSearches(),
      qDebt(),
      qBiz(),
      qBatches(),
      qConvoy(),
      unclaimedCityIntelCountOf(client, ch.account_id, ch),
      qTerritory(),
      qFlashpointCoop(),
      qTribute(),
      qNotifs(),
      qCloudShift(),
      qStarterJobs(),
      qCaperDone(),
      qWeeklyRival(),
      qWeeklyCircuit(),
      qCashAuction(),
    ]);
    streak = sRes;
    daily = dRes;
    hustle = hRes;
    corner = cRes;
    regimen = rRes;
    activeHunts = Number(srRes.rows[0]?.n || 0);
    dueDebt = dbRes.rows[0];
    bizRows = bzRes.rows;
    readyBatches = Number(btRes.rows[0]?.n || 0);
    arrivedConvoy = cvRes.rows[0];
    unclaimedIntel = uiRes;
    terrRows = trRes;
    fpCoop = fpRes;
    pendingTribute = Math.max(0, Math.floor(Number((tbRes.rows[0] as { pending_cash?: unknown } | undefined)?.pending_cash || 0)));
    notifRows = (nfRes.rows || []) as Array<{ type: string; n: number | string }>;
    cloudShiftRow = (csRes.rows[0] as Record<string, unknown> | undefined) || null;
    starterJobsDone = Number((sjRes.rows[0] as { n?: unknown } | undefined)?.n || 0);
    caperDoneToday = (cpRes.rows?.length || 0) > 0;
    weeklyRival = wrRes;
    weeklyCircuit = wcRes;
    cashAuction = caRes;
  } else {
    streak = await streakBoard(ch, client);
    daily = await getDaily(client, ch.id);
    hustle = await hustleBoard(ch, client);
    corner = await cornerBoard(ch, client);
    regimen = await regimenBoard(ch, client, h);
    activeHunts = Number((await qSearches()).rows[0]?.n || 0);
    dueDebt = (await qDebt()).rows[0];
    bizRows = (await qBiz()).rows;
    readyBatches = Number((await qBatches()).rows[0]?.n || 0);
    arrivedConvoy = (await qConvoy()).rows[0];
    unclaimedIntel = await unclaimedCityIntelCountOf(client, ch.account_id, ch);
    terrRows = await qTerritory();
    fpCoop = await qFlashpointCoop();
    pendingTribute = Math.max(0, Math.floor(Number(((await qTribute()).rows[0] as { pending_cash?: unknown } | undefined)?.pending_cash || 0)));
    notifRows = ((await qNotifs()).rows || []) as Array<{ type: string; n: number | string }>;
    cloudShiftRow = ((await qCloudShift()).rows[0] as Record<string, unknown> | undefined) || null;
    starterJobsDone = Number(((await qStarterJobs()).rows[0] as { n?: unknown } | undefined)?.n || 0);
    caperDoneToday = ((await qCaperDone()).rows?.length || 0) > 0;
    weeklyRival = await qWeeklyRival();
    weeklyCircuit = await qWeeklyCircuit();
    cashAuction = await qCashAuction();
  }
  const items: DomainValue[] = [];
  const nowMs = Date.now();
  const canActOnStreet = !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch);

  const checkinQ = checkinQuoteOf(ch, h.acct, undefined, !!h.owned?.checkinClaimed);
  const isAgent = Boolean(h.acct?.agent_flag);
  const streakItemDone = isAgent ? checkinQ.done : streak.claimedToday;
  const unifiedAvailable = !checkinQ.done || (!streak.claimedToday && !isAgent);
  items.push({ id: 'streak', label: isAgent ? 'Daily check-in' : 'Daily check-in & streak', tab: 'start',
    state: streakItemDone ? 'done' : 'ready',
    unifiedAvailable,
    checkinAvailable: !checkinQ.done,
    ...(unifiedAvailable && canActOnStreet ? { actionMethod: 'POST', actionPath: '/v1/daily/checkin', actionBody: {} } : {}),
    detail: isAgent
      ? (checkinQ.done ? 'daily check-in claimed' : `claim daily check-in — $${checkinQ.pay ?? 0} + 20 energy`)
      : (streak.claimedToday
        ? (checkinQ.done ? `day ${streak.streak} claimed` : `day ${streak.streak} claimed (+20 energy check-in available)`)
        : `claim day ${streak.todayDay} — $${streak.todayReward}${!checkinQ.done ? ' + 20 energy' : ''}`) });

  // 2) daily contracts — count only the LIVE ones (a solo player's gang-gated tribute is not "todo",
  // it's out of reach — the coach work-board discipline, so the number never points at a dead task)
  const claimedIds = daily.jobs.filter((j: DomainValue) => j.claimed).map((j: DomainValue) => j.id);
  const live = dailyLiveFor(claimedIds, { gangId: h.owned.gangId }, undefined, daily.jobs);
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
  if (activeHunts > 0 && !safeHoused(ch) && !witproActive(ch)) {
    alerts.push({
      id: 'manhunt', severity: 'critical', icon: '🎯',
      label: `${activeHunts} active gunman search${activeHunts === 1 ? '' : 'es'} on your trail`,
      cta: 'Go to Ground', tab: 'pvp',
      ...(canActOnStreet ? { actionMethod: 'POST', actionPath: '/v1/safehouse', actionBody: {} } : {}),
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
  if (dueDebt && new Date(dueDebt.due_at).getTime() - nowMs < 12 * 3600 * 1000) {
    alerts.push({
      id: 'debt', severity: 'critical', icon: '💸',
      label: 'Loan marker due within 12h — repay before welsher mark lands',
      cta: 'Repay Shylock', tab: 'loans',
      ...(!jailed(ch) && !inHole(ch)
        ? (dueDebt.lender_character === 'HOUSE'
          ? { actionMethod: 'POST', actionPath: '/v1/loans/house/repay', actionBody: {} }
          : { actionMethod: 'POST', actionPath: `/v1/loans/${dueDebt.id}/repay`, actionBody: {} })
        : {}),
    });
  }
  if (bizRows.length > 0) {
    const coldN = bizRows.filter((b: DomainValue) => isCold(b, nowMs)).length;
    const torchedN = bizRows.filter((b: DomainValue) => isTorched(b, nowMs)).length;
    if (coldN > 0 || torchedN > 0) {
      alerts.push({
        id: 'fronts_alert', severity: 'warn', icon: '🏢',
        label: `${coldN > 0 ? `${coldN} cold front${coldN === 1 ? '' : 's'}` : ''}${coldN > 0 && torchedN > 0 ? ' · ' : ''}${torchedN > 0 ? `${torchedN} torched` : ''}`,
        cta: 'Triage Empire', tab: 'empire',
      });
    }
    const coolingN = bizRows.filter((b: DomainValue) => {
      if (!b.upkeep_at || isCold(b, nowMs) || isTorched(b, nowMs)) return false;
      const ageMs = nowMs - new Date(b.upkeep_at).getTime();
      return ageMs >= 48 * 3600 * 1000 && ageMs < 72 * 3600 * 1000;
    }).length;
    if (coolingN > 0) {
      alerts.push({
        id: 'fronts_cooling', severity: 'warn', icon: '⏳',
        label: `${coolingN} front${coolingN === 1 ? '' : 's'} going cold within 24h — pay upkeep`,
        cta: 'Pay Upkeep', tab: 'empire',
      });
    }
    const safeRows = bizRows.filter((b: DomainValue) =>
      !isCold(b, nowMs)
      && !isTorched(b, nowMs)
      && Number(b.scrutiny || 0) < CONSTANTS.BUSINESS_RAID_THRESHOLD
      && decayedScrutiny(b, nowMs) < CONSTANTS.BUSINESS_RAID_THRESHOLD);
    const safePending = Math.floor(
      safeRows.reduce((sum: number, b: DomainValue) => sum + accrued(b, levelOf(Number(ch.respect))), 0) * pathFx(ch, 'frontIncome'),
    );
    if (safePending >= 100) {
      alerts.push({
        id: 'fronts_sweep', severity: 'ready', icon: '💼',
        label: `${safeRows.length} front${safeRows.length === 1 ? '' : 's'} banking ${usd(safePending)} safe take`,
        cta: 'Sweep Safe Fronts', tab: 'empire',
        ...(canActOnStreet && !ch.indicted_at
          ? { actionMethod: 'POST', actionPath: '/v1/business/sweep', actionBody: {} }
          : {}),
      });
    }
  }
  if (readyBatches > 0) {
    alerts.push({
      id: 'kitchen_ready', severity: 'ready', icon: '🧪',
      label: `${readyBatches} cooked batch${readyBatches === 1 ? '' : 'es'} ready to pull`,
      cta: 'Collect Lab', tab: 'kitchen',
      ...(canActOnStreet ? { actionMethod: 'POST', actionPath: '/v1/kitchen/collect', actionBody: {} } : {}),
    });
  }
  const hasStash = Array.isArray(h?.owned?.stash) && h.owned.stash.some((s: DomainValue) => Number(s?.qty || 0) > 0);
  if (Number(ch.crew || 0) > 0 && !hasStash && ch.crew_paid_at && nowMs - new Date(ch.crew_paid_at).getTime() >= 24 * 3600 * 1000) {
    alerts.push({
      id: 'crew_idle', severity: 'warn', icon: '💸',
      label: `Kitchen crew (${ch.crew}) is draining wages with no product to sell`,
      cta: 'Check Kitchen', tab: 'kitchen',
    });
  }
  if (arrivedConvoy) {
    alerts.push({
      id: 'convoy_arrived', severity: 'ready', icon: '🚚',
      label: `Freight convoy arrived in ${arrivedConvoy.destination}`,
      cta: 'Unload Convoy', tab: 'scores',
      ...(canActOnStreet && ch.loc === arrivedConvoy.destination
        ? { actionMethod: 'POST', actionPath: `/v1/convoy/${arrivedConvoy.id}/collect`, actionBody: {} }
        : {}),
    });
  }
  if (unclaimedIntel > 0) {
    alerts.push({
      id: 'city_intel', severity: 'ready', icon: '🕵️',
      label: `${unclaimedIntel} City 1.5 case dossier${unclaimedIntel === 1 ? '' : 's'} ready (−8 Heat + Inside Tip)`,
      cta: 'Extract Intel', tab: 'fieldwork',
      ...(canActOnStreet ? { actionMethod: 'POST', actionPath: '/v1/syndicate/city-intel', actionBody: {} } : {}),
    });
  }
  const lvl = levelOf(Number(ch.respect || 0));
  if ((lvl >= 8 || Number(ch.cash || 0) + Number(ch.bank || 0) >= 20000) && !ch.will_business_kind) {
    alerts.push({
      id: 'will_unsealed', severity: 'warn', icon: '📜',
      label: `Estate unsealed (${usd(Number(ch.cash || 0) + Number(ch.bank || 0))} exposed on death)`,
      cta: 'Seal Family Trust', tab: 'profile',
      ...(canActOnStreet ? { actionMethod: 'POST', actionPath: '/v1/syndicate/will', actionBody: { kind: 'trust' } } : {}),
    });
  }
  if (terrRows.length > 0 && canActOnStreet && !ch.indicted_at) {
    const safeTerritoryPending = terrRows
      .filter((r: DomainValue) => !r.cold && !r.raidRisk && Number(r.pending || 0) > 0)
      .reduce((sum: number, r: DomainValue) => sum + Math.floor(Number(r.pending || 0)), 0);
    if (safeTerritoryPending >= 100) {
      alerts.push({
        id: 'territory_sweep', severity: 'ready', icon: '🏴',
        label: `Family turf banking ${usd(safeTerritoryPending)} safe take`,
        cta: 'Collect Turf', tab: 'empire',
        actionMethod: 'POST', actionPath: '/v1/territory/collect', actionBody: {},
      });
    }
  }
  const fp = flashpointOf(nowMs);
  const flashpointCoop = fpCoop ? {
    slot: fpCoop.slot,
    districtId: fpCoop.districtId,
    districtName: fpCoop.districtName,
    title: fpCoop.title,
    remainingSeconds: fpCoop.remainingSeconds,
    filledCount: fpCoop.filledCount,
    totalRoles: fpCoop.totalRoles,
    settled: fpCoop.settled,
    joinedRole: fpCoop.joinedRole,
    here: fpCoop.here,
    estimatedShareCash: fpCoop.estimatedShareCash,
    crewNames: fpCoop.roles.filter((r) => r.takenBy).map((r) => String(r.takenBy)),
  } : null;
  if (fp) {
    const openCoop = flashpointCoop && !flashpointCoop.settled && !flashpointCoop.joinedRole && flashpointCoop.filledCount < flashpointCoop.totalRoles;
    const seatTxt = flashpointCoop && !flashpointCoop.settled
      ? ` (${flashpointCoop.filledCount}/${flashpointCoop.totalRoles} seated${flashpointCoop.crewNames.length ? `: ${flashpointCoop.crewNames.slice(0, 2).join(', ')}` : ''})`
      : '';
    alerts.push({
      id: 'flashpoint', severity: 'info', icon: '🔥',
      label: `District Flashpoint live in ${fp.districtName}${seatTxt}`,
      cta: ch.loc === fp.districtId ? (openCoop ? 'Join Co-op' : 'Work Flashpoint') : `Travel to ${fp.districtName}`,
      tab: ch.loc === fp.districtId && openCoop ? 'scores' : 'streets',
      ...(ch.loc !== fp.districtId && canActOnStreet ? { actionMethod: 'POST', actionPath: `/v1/travel/${fp.districtId}`, actionBody: {} } : {}),
    });
  }
  const equippedHot = Array.isArray(h?.owned?.hotLootEquipped) ? h.owned.hotLootEquipped : [];
  const expiringHot = equippedHot.find((g: DomainValue) => {
    if (!g?.expires_at) return false;
    const def = hotLootItemOf(g.item_id);
    if (!def || !['rare', 'epic'].includes(def.tier)) return false;
    const leftMs = new Date(g.expires_at).getTime() - nowMs;
    return leftMs > 0 && leftMs <= 4 * 3600 * 1000;
  });
  if (expiringHot) {
    const def = hotLootItemOf(expiringHot.item_id);
    const leftMin = Math.max(1, Math.ceil((new Date(expiringHot.expires_at).getTime() - nowMs) / 60000));
    alerts.push({
      id: 'hot_gear_expiring', severity: 'warn', icon: '⏳',
      label: `${def?.name || 'Hot Gear'} cools off in ${leftMin >= 60 ? `${Math.ceil(leftMin / 60)}h` : `${leftMin}m`} — burn your nerve while it's hot`,
      cta: 'Hit the Streets', tab: 'streets',
    });
  }
  const claimedRoad = h?.owned?.roadMilestonesClaimed instanceof Set ? h.owned.roadMilestonesClaimed : new Set();
  const readyRoad = ROAD_TO_30_MILESTONES.find((m) => lvl >= m.level && !claimedRoad.has(m.level));
  if (readyRoad) {
    alerts.push({
      id: 'road_milestone_ready', severity: 'ready', icon: '🎁',
      label: `Road to 30: L${readyRoad.level} ${readyRoad.title} ready (${readyRoad.rewardLabel})`,
      cta: `Claim L${readyRoad.level}`, tab: 'streets',
      actionMethod: 'POST', actionPath: `/v1/hot-loot/milestones/${readyRoad.level}/claim`, actionBody: {},
    });
  }

  let comeback: Awaited<ReturnType<typeof comebackBoard>> | null = null;
  try {
    comeback = await comebackBoard(client, ch, nowMs);
  } catch {
    comeback = null;
  }

  // Forever Loops: "Tonight's 3 Moves" — calm, zero-guilt top-3 shortlist so returning or busy
  // players see 3 sharp moves instead of a wall of 14 overdue-bill banners.
  const tonightMoves: Array<{
    id: string;
    slot: 'quick' | 'session' | 'stretch';
    label: string;
    detail: string;
    cta: string;
    tab: string;
    actionMethod?: string;
    actionPath?: string;
    actionBody?: Record<string, unknown>;
  }> = [];

  if (comeback?.eligible) {
    tonightMoves.push({
      id: 'comeback',
      slot: 'quick',
      label: 'Welcome Back Dossier',
      detail: comeback.tier === 'quick'
        ? `${comeback.awayDays} days off the grid — claim +25% respect (${comeback.buffHours || 24}h)${comeback.streakFreezeGranted ? ' + 1 streak freeze' : ''} and jump into today’s Daily Caper.`
        : `${comeback.awayDays} days off the grid — claim +25% respect (${comeback.buffHours || 48}h)${comeback.coldFrontsCount ? `, thaw ${comeback.coldFrontsCount} cold front(s)` : ''}${comeback.streakAmnesty.applies ? ` & restore Day ${comeback.streakAmnesty.restoredTo} streak` : ''}.`,
      cta: 'Claim Comeback',
      tab: 'start',
      actionMethod: 'POST',
      actionPath: '/v1/comeback/claim',
      actionBody: {},
    });
  } else if (unifiedAvailable) {
    tonightMoves.push({
      id: 'checkin',
      slot: 'quick',
      label: isAgent ? 'Daily check-in' : 'Daily check-in & streak',
      detail: String(items[0]?.detail || 'Claim your daily check-in'),
      cta: 'Check In',
      tab: 'start',
      ...(canActOnStreet ? { actionMethod: 'POST', actionPath: '/v1/daily/checkin', actionBody: {} } : {}),
    });
  } else {
    const sweepAlert = alerts.find((a) => a.id === 'fronts_sweep');
    if (sweepAlert) {
      tonightMoves.push({
        id: 'sweep',
        slot: 'quick',
        label: String(sweepAlert.label),
        detail: 'One-click collection across all safe fronts.',
        cta: String(sweepAlert.cta),
        tab: String(sweepAlert.tab),
        ...(sweepAlert.actionPath ? {
          actionMethod: String(sweepAlert.actionMethod || 'POST'),
          actionPath: String(sweepAlert.actionPath),
          actionBody: (sweepAlert.actionBody || {}) as Record<string, unknown>,
        } : {}),
      });
    }
  }

  tonightMoves.push({
    id: 'daily_caper',
    slot: 'session',
    label: `The Daily Caper · CAPER-${todayCaperCode}`,
    detail: '3-minute seeded 5-stop heist — same board for every human & AI agent today.',
    cta: 'Run Daily Caper',
    tab: 'start',
  });

  if (readyRoad) {
    tonightMoves.push({
      id: 'road_milestone',
      slot: 'stretch',
      label: `Road to 30 · L${readyRoad.level} ${readyRoad.title}`,
      detail: String(readyRoad.rewardLabel),
      cta: `Claim L${readyRoad.level}`,
      tab: 'streets',
      actionMethod: 'POST',
      actionPath: `/v1/hot-loot/milestones/${readyRoad.level}/claim`,
      actionBody: {},
    });
  } else if (target) {
    tonightMoves.push({
      id: 'top_contract',
      slot: 'stretch',
      label: String(target.name),
      detail: targetReady ? 'Contract ready to collect.' : `${target.progress}/${target.goal} toward tonight’s payoff.`,
      cta: targetReady ? 'Collect Contract' : 'Work Contract',
      tab: String(targetReady ? 'streets' : target.tab || 'streets'),
    });
  } else if (!hustle.done) {
    tonightMoves.push({
      id: 'hustle_step',
      slot: 'stretch',
      label: "Tonight's Hustle",
      detail: `Step ${hustle.step + 1}/3 — ${hustle.what}`,
      cta: 'Open Streets',
      tab: 'streets',
    });
  }

  const criticalAlerts = alerts.filter((a) => a.severity === 'critical');
  const quietAlertCount = Math.max(0, alerts.length - criticalAlerts.length);

  // Zero-extra-query 3-Horizon Near-Miss summary piggybacked on /v1/day so Start Here & Streets
  // render all 3 bars immediately without firing extra boot-time HTTP requests.
  const curRep = Number(ch.respect || 0);
  const repForLvl = (t: number) => Math.max(0, Math.pow(Math.max(0, t - 1), 2) * Number(PACING.LEVEL_DIVISOR || 10));
  const floorRep = repForLvl(lvl);
  const nextRep = repForLvl(lvl + 1);
  const lvlSpan = Math.max(1, nextRep - floorRep);
  const lvlPct = Math.max(0, Math.min(100, Math.round(((curRep - floorRep) / lvlSpan) * 100)));
  const topC = openJobs.slice().sort((a: { progress?: unknown; goal?: unknown }, b: { progress?: unknown; goal?: unknown }) =>
    (Number(b.progress || 0) / Math.max(1, Number(b.goal || 1))) - (Number(a.progress || 0) / Math.max(1, Number(a.goal || 1))))[0];
  const pityMax = Number(HOT_LOOT_CONFIG.PITY_MAX || 8);
  const nowHorizon = topC
    ? (() => {
        const cur = Math.min(Number(topC.goal || 1), Number(topC.progress || 0));
        const goal = Math.max(1, Number(topC.goal || 1));
        const pct = Math.min(100, Math.round((cur / goal) * 100));
        return {
          id: 'horizon:now:contract',
          horizon: 'now',
          eyebrow: 'NOW · 2 MIN',
          title: String(topC.name || 'Daily Contract'),
          current: cur,
          target: goal,
          pct,
          nearMiss: pct >= 65,
          detail: cur >= goal ? 'Ready to collect!' : `${goal - cur} more to clear`,
          tab: String(topC.tab || 'streets'),
          cta: cur >= goal ? 'Collect' : 'Work it',
        };
      })()
    : {
        id: 'horizon:now:caper',
        horizon: 'now',
        eyebrow: 'NOW · 3 MIN',
        title: `Daily Caper · ${todayCaperCode}`,
        current: 0,
        target: 5,
        pct: 0,
        nearMiss: false,
        detail: `5 seeded stops live · Pity cap ${pityMax} loud jobs`,
        tab: 'start',
        cta: 'Run Caper',
      };
  const tonightHorizon = !hustle.done && Number(hustle.step || 0) >= 1
    ? {
        id: 'horizon:tonight:hustle',
        horizon: 'tonight',
        eyebrow: 'TONIGHT · SESSION',
        title: "Tonight's Hustle",
        current: Math.min(3, Number(hustle.step || 0)),
        target: 3,
        pct: Math.round((Math.min(3, Number(hustle.step || 0)) / 3) * 100),
        nearMiss: Number(hustle.step || 0) >= 2,
        detail: `Step ${Number(hustle.step || 0) + 1}/3 — ${String(hustle.what || 'Finish the run')}`,
        tab: 'streets',
        cta: 'Continue Hustle',
      }
    : {
        id: `horizon:tonight:level:${lvl + 1}`,
        horizon: 'tonight',
        eyebrow: 'TONIGHT · SESSION',
        title: `Reach Level ${lvl + 1}`,
        current: Math.max(0, curRep - floorRep),
        target: lvlSpan,
        pct: lvlPct,
        nearMiss: lvlPct >= 70,
        detail: `${Math.max(1, nextRep - curRep).toLocaleString()} respect to next level`,
        tab: 'streets',
        cta: 'Pull a Job',
      };
  const curElo = Number(ch.duel_elo || DUELS.ELO_START);
  const curDiv = duelDivisionOf(curElo);
  const nextDiv = (DUELS.DIVISIONS as Array<{ name: string; min: number }>).find((d) => d.min > curElo) || null;
  const nextEndgame = ENDGAME_MILESTONES.find((m) => lvl < m.level) || ENDGAME_MILESTONES[ENDGAME_MILESTONES.length - 1];
  const seasonHorizon = nextDiv && curElo > DUELS.ELO_START
    ? {
        id: `horizon:season:duel:${nextDiv.name}`,
        horizon: 'season',
        eyebrow: 'SEASON · LEGACY',
        title: `Dueling Division · ${nextDiv.name}`,
        current: curElo,
        target: nextDiv.min,
        pct: Math.max(0, Math.min(100, Math.round(((curElo - Number(curDiv.min || 0)) / Math.max(1, nextDiv.min - Number(curDiv.min || 0))) * 100))),
        nearMiss: curElo >= nextDiv.min - 40,
        detail: `${nextDiv.min - curElo} ELO to promote out of ${curDiv.name}`,
        tab: 'pvp',
        cta: 'Duel Ladder',
      }
    : {
        id: `horizon:season:endgame:${nextEndgame.level}`,
        horizon: 'season',
        eyebrow: 'SEASON · LEGACY',
        title: `L${nextEndgame.level} ${nextEndgame.prestigeTitle}`,
        current: lvl,
        target: nextEndgame.level,
        pct: Math.min(100, Math.round((lvl / Math.max(1, nextEndgame.level)) * 100)),
        nearMiss: lvl >= nextEndgame.level - 5,
        detail: `${Math.max(0, nextEndgame.level - lvl)} levels to unlock ${nextEndgame.title}`,
        tab: 'life',
        cta: 'Career Ladder',
      };
  const cleanStreak = Number(h?.acct?.clean_streak || 0);
  const cleanBest = Number(h?.acct?.clean_streak_best || 0);

  const safeFrontPending = bizRows.length > 0
    ? Math.floor(
      bizRows
        .filter((b: DomainValue) =>
          !isCold(b, nowMs)
          && !isTorched(b, nowMs)
          && Number(b.scrutiny || 0) < CONSTANTS.BUSINESS_RAID_THRESHOLD
          && decayedScrutiny(b, nowMs) < CONSTANTS.BUSINESS_RAID_THRESHOLD)
        .reduce((sum: number, b: DomainValue) => sum + accrued(b, levelOf(Number(ch.respect))), 0) * pathFx(ch, 'frontIncome'),
    )
    : 0;
  const safeTerrPending = (terrRows.length > 0 && canActOnStreet && !ch.indicted_at)
    ? terrRows
      .filter((r: DomainValue) => !r.cold && !r.raidRisk && Number(r.pending || 0) > 0)
      .reduce((sum: number, r: DomainValue) => sum + Math.floor(Number(r.pending || 0)), 0)
    : 0;
  const totalPendingCash = safeFrontPending + safeTerrPending + pendingTribute;
  const unreadCounts = { total: 0, war: 0, vendetta: 0, milestones: 0, market: 0, combat: 0 };
  for (const nr of notifRows) {
    const cnt = Number(nr.n || 0);
    if (cnt <= 0) continue;
    unreadCounts.total += cnt;
    const t = String(nr.type || '');
    if (t.startsWith('war_') || t === 'family_war_declared') unreadCounts.war += cnt;
    else if (t.includes('vendetta') || t === 'revenge') unreadCounts.vendetta += cnt;
    else if (t === 'season_milestone_won' || t === 'heist_standby_joined') unreadCounts.milestones += cnt;
    else if (t.includes('market') || t.includes('auction') || t.includes('loan') || t.includes('order')) unreadCounts.market += cnt;
    else if (t.includes('kill') || t.includes('jump') || t.includes('bounty') || t.includes('bleed') || t.includes('attack')) unreadCounts.combat += cnt;
  }
  const shiftExpiresMs = cloudShiftRow?.expires_at ? new Date(String(cloudShiftRow.expires_at)).getTime() : 0;
  const cloudShiftDigest = cloudShiftRow
    ? {
        active: Boolean(cloudShiftRow.enabled && shiftExpiresMs > nowMs),
        ticksExecuted: Number(cloudShiftRow.ticks_executed || 0),
        lastSummary: cloudShiftRow.last_summary ? String(cloudShiftRow.last_summary) : null,
        lastTickAt: cloudShiftRow.last_tick_at ? new Date(String(cloudShiftRow.last_tick_at)).toISOString() : null,
      }
    : null;
  const curSeasonDay = seasonDayOf() + 1;
  const actNow = seasonActOf();
  const nextMilestoneLabel = curSeasonDay <= OPENING_SPRINT_DAYS
    ? 'Opening Sprint'
    : curSeasonDay <= HALFTIME_CUP_DAY
      ? 'Halftime Cup'
      : 'Season Crown';
  const nextMilestoneDays = curSeasonDay <= OPENING_SPRINT_DAYS
    ? Math.max(0, OPENING_SPRINT_DAYS - curSeasonDay + 1)
    : curSeasonDay <= HALFTIME_CUP_DAY
      ? Math.max(0, HALFTIME_CUP_DAY - curSeasonDay)
      : seasonDaysLeft();
  const hasCarOrGetaway = Boolean(ch.getaway_car_id || (Array.isArray(h?.owned?.cars) && h.owned.cars.length > 0));
  const hasRacketOrGang = Boolean((Array.isArray(h?.owned?.rackets) && h.owned.rackets.length > 0) || h?.owned?.gangId || bizRows.length > 0);
  const activationSteps = lvl <= 5
    ? [
        { id: 'jobs', label: 'Pull 3 street jobs', done: starterJobsDone >= 3, progress: Math.min(3, starterJobsDone), target: 3, tab: 'streets' },
        { id: 'garage', label: 'Boost & stage a getaway ride', done: hasCarOrGetaway, progress: hasCarOrGetaway ? 1 : 0, target: 1, tab: 'garage' },
        { id: 'racket', label: 'Open a racket or join a Family', done: hasRacketOrGang, progress: hasRacketOrGang ? 1 : 0, target: 1, tab: 'empire' },
      ]
    : [];
  const collectAllReady = canActOnStreet && !ch.indicted_at && (totalPendingCash >= 1 || readyBatches > 0);
  const estateTierNow = Math.max(0, Math.floor(Number(h?.owned?.estate?.tier || 0)));
  const crownTierNow = Math.max(0, Math.floor(Number(h?.acct?.dynasty_crown || 0)));
  const retiredEldersNow = Math.max(0, Math.floor(Number(h?.acct?.retired_elders || 0)));
  const capoSteps = [
    { id: 'fronts2', label: 'Operate 2+ Empire fronts', done: bizRows.length >= 2, progress: Math.min(2, bizRows.length), target: 2, tab: 'empire' },
    { id: 'family', label: 'Join or found a Family', done: Boolean(h?.owned?.gangId), progress: h?.owned?.gangId ? 1 : 0, target: 1, tab: 'family' },
    { id: 'lvl35', label: 'Unlock Lv 35 lock jobs & Vaults', done: lvl >= 35, progress: Math.min(35, lvl), target: 35, tab: 'streets' },
    { id: 'estate1', label: 'Establish a Country Estate', done: estateTierNow >= 1, progress: Math.min(1, estateTierNow), target: 1, tab: 'estate' },
    { id: 'event_op', label: 'Run a Daily Caper or District Flashpoint', done: Boolean(caperDoneToday || fpCoop?.joinedRole), progress: (caperDoneToday || fpCoop?.joinedRole) ? 1 : 0, target: 1, tab: 'streets' },
  ];
  const donSteps = [
    { id: 'turf_cmd', label: 'Hold Family territory or lead a Family', done: terrRows.length > 0 || h?.owned?.gangRole === 'boss', progress: (terrRows.length > 0 || h?.owned?.gangRole === 'boss') ? 1 : 0, target: 1, tab: 'family' },
    { id: 'crown1', label: 'Ascend Dynasty Crown Tier 1+', done: crownTierNow >= 1, progress: Math.min(1, crownTierNow), target: 1, tab: 'life' },
    { id: 'estate3', label: 'Expand Estate to Tier 3+', done: estateTierNow >= 3, progress: Math.min(3, estateTierNow), target: 3, tab: 'estate' },
    { id: 'lvl100', label: 'Reach Lv 100 Centurion Elder', done: lvl >= 100, progress: Math.min(100, lvl), target: 100, tab: 'life' },
    { id: 'retire_elder', label: 'Retire an Elder bloodline for Lv 15 Heir & Prestige', done: retiredEldersNow >= 1, progress: Math.min(1, retiredEldersNow), target: 1, tab: 'life' },
  ];
  const capoLedger = {
    title: "Capo's Ledger",
    minLevel: 15,
    maxLevel: 59,
    active: lvl >= 15 && lvl < 60,
    completedCount: capoSteps.filter((s) => s.done).length,
    totalSteps: capoSteps.length,
    steps: capoSteps,
  };
  const donLedger = {
    title: "Don's Ledger",
    minLevel: 60,
    softCapLevel: 125,
    active: lvl >= 60,
    completedCount: donSteps.filter((s) => s.done).length,
    totalSteps: donSteps.length,
    steps: donSteps,
  };

  return {
    items,
    alerts,
    flashpointCoop,
    capoLedger,
    donLedger,
    ready: readyN,
    done: doneN,
    total: items.length,
    unifiedCheckin: {
      available: unifiedAvailable,
      checkinDone: checkinQ.done,
      streakDone: !!streak.claimedToday,
      actionPath: '/v1/daily/checkin',
    },
    returnDigest: {
      pending: {
        fronts: safeFrontPending,
        territory: safeTerrPending,
        tribute: pendingTribute,
        kitchenBatches: readyBatches,
        totalCash: totalPendingCash,
      },
      unread: unreadCounts,
      cloudShift: cloudShiftDigest,
      seasonPulse: {
        season: seasonIdxOf(),
        day: curSeasonDay,
        daysLeft: seasonDaysLeft(),
        actName: actNow.name,
        nextMilestoneLabel,
        nextMilestoneDays,
      },
      collectAll: {
        ready: collectAllReady,
        totalCash: totalPendingCash,
        kitchenBatches: readyBatches,
        actionPath: '/v1/day/collect-all',
      },
      activation: {
        active: lvl <= 5 && activationSteps.some((s) => !s.done),
        level: lvl,
        completedCount: activationSteps.filter((s) => s.done).length,
        totalSteps: activationSteps.length,
        steps: activationSteps,
      },
    },
    tonight: {
      moves: tonightMoves.slice(0, 3),
      criticalAlertCount: criticalAlerts.length,
      quietAlertCount,
      todayCaperCode,
      caperDoneToday,
      comeback,
      marquee: marqueeOfDay(),
      weeklyCircuit,
      weeklyRival,
      cashAuction: cashAuction?.lot || null,
    },
    horizons: {
      horizons: [nowHorizon, tonightHorizon, seasonHorizon],
      cleanHands: {
        streak: cleanStreak,
        best: cleanBest,
        rank: cleanHandsRankOf(cleanBest).title,
      },
    },
  };
}
