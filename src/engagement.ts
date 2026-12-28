import type { ActionContext, DbPool, DomainRow, DomainValue } from './types.ts';
// ENGAGEMENT + RETENTION — which of the game's systems anyone actually uses, and whether players
import { PATH_IDS } from './path-funnel.ts';

const num = (v: DomainValue) => Number(v || 0);
const dayKey = (d: DomainValue) => new Date(d).toISOString().slice(0, 10);

// ── the system catalog ───────────────────────────────────────────────────────────────────────────
export const SYSTEMS: DomainValue = {
  'streets / crime': ['crime_attempt', 'flashpoint_claim', 'hot_loot_drop', 'hot_loot_equip', 'hot_loot_activate', 'hot_loot_salvage_bulk', 'road_milestone_claim', 'codex_milestone_claim', 'hot_loot_gift', 'hot_loot_upgrade', 'hot_loot_list', 'hot_loot_buy', 'hot_loot_cancel', 'caper_start', 'caper_finish'],
  'the kitchen': ['deal', 'raid'],
  'wet work': ['kill', 'npchit', 'shank', 'respawn', 'safehouse', 'sleep_window', 'bodyguard_hire', 'bodyguard_absorb', 'vendetta_unmask'],
  'contracts': ['contract_post', 'contract_claim', 'family_contract'],
  'the dueling ladder': ['duel'],
  'crew heists': ['heist_plan', 'heist_join', 'heist_fill', 'heist_family_backup', 'heist_standin', 'heist_score', 'heist_case', 'heist_fence', 'heist_rat', 'heist_commit', 'heist_kick'],
  'clue scrolls': ['clue_casket'],
  'the family': ['gang_foundation', 'gang_seal', 'gang_charter', 'dynasty_crown',
    'gang_locker_donate', 'gang_foundry_ammo', 'skill_seal_activate', 'skill_diary_claim',
    'diplomacy_pact_propose', 'diplomacy_pact_accept', 'diplomacy_pact_break',
    'diplomacy_alliance_propose', 'diplomacy_alliance_accept', 'diplomacy_alliance_break',
    'diplomacy_coalition_form', 'diplomacy_coalition_join', 'diplomacy_coalition_leave'],
  'the commission': ['commission_vote', 'commission_veto', 'commission_proposal', 'commission_override', 'ticker_vote', 'ordinance_vote', 'referendum_vote'],
  'territory': ['territory_raid', 'territory_op', 'territory_specialist', 'sov_income', 'sov_build', 'sov_upgrade', 'sov_siege', 'sov_fortify'],
  'the world': ['world_raid', 'world_raid_plan', 'world_raid_join', 'world_raid_hire'],
  'the blood war': ['family_raid', 'family_war_declare', 'gang_war_action'],
  'business empire': ['business_raid'],
  'convoys': ['convoy_depart', 'convoy_ambush'],
  'the port': ['port'],
  'the black market': ['market_list', 'market_fill', 'market_buy'],
  'loan sharking': ['loan_offer', 'loan_take', 'loan_repay', 'loan_paper_list', 'loan_paper_buy',
    'loan_collect', 'loan_collection_bounty', 'loan_house_take', 'loan_house_repay', 'loan_request', 'loan_request_fund'],
  'the casino': ['casino', 'ring_sit', 'ring_deal', 'ring_act', 'ring_leave'],
  'the speakeasy': ['speakeasy_open', 'speakeasy_round', 'speakeasy_table', 'speakeasy_bottle',
    'speakeasy_upgrade', 'speakeasy_name', 'speakeasy_list', 'speakeasy_buyout', 'speakeasy_standover',
    'speakeasy_raid', 'speakeasy_booth_toast'],
  'boxing': ['boxing_recruit', 'boxing_train', 'boxing_bout', 'boxing_exhibition', 'boxing_bet',
    'boxing_main_event', 'boxing_callout', 'boxing_callout_accept'],
  'street races': ['race'],
  'the stable': ['stable_buy', 'stable_train', 'stable_circuit', 'stable_race', 'stable_breed', 'stable_stakes'],
  'the law': ['rico', 'indicted', 'flip', 'envelope'],
  'the pen': ['pen_break', 'pen_break_plan', 'pen_break_join', 'pen_break_recruit_npc', 'pen_break_rat', 'pen_coop_break', 'pen_faction_join', 'cellblock_work', 'rookie_bail'],
  'the wire': ['wiretap', 'wire_sub', 'wire_sweep', 'wire_trace', 'wire_dossier', 'wire_disinfo',
    'wire_informant', 'wire_watch', 'wire_watch_cancel', 'intel_peek'],
  'secrets': ['secret_exposed', 'hush_paid'],
  'skills': ['skill_learned', 'skill_active', 'skill_respec', 'skill_respec_one', 'respec', 'build_code_share'],
  'the underworld': ['underworld_gift', 'underworld_penance', 'underworld_favor', 'underworld_errand',
    'underworld_discharge', 'underworld_gunsale'],
  'the estate': ['estate_tier', 'estate_feature', 'estate_gala', 'estate_gala_attend', 'estate_staff_hire',
    'estate_staff_dismiss', 'estate_wages', 'heirloom_inscribe'],
  'the made man': ['made_dues'],
  'the auction house': ['auction_bid', 'auction_consign', 'auction_consign_bid'],
  'the collection': ['rarity_upgrade'],
  'going legit': ['eth_vault_claim'],
  'the megaproject': ['megaproject_give'],
  'street life': ['corner', 'contact_call', 'favor_run'],
  'landmarks': ['landmark'],
  'street deeds': ['deed_investigate', 'deed_claim', 'deed_corner', 'deed_shakedown', 'deed_buy'],
  'vanity': ['vanity_name', 'vanity_gang_name'],
  'the store / pass': ['plex', 'plex_package', 'pass_claim'],
  'growth / social': ['social_task', 'social_post', 'social_boost', 'broadcast_share', 'first_week_step',
    'referral_qualified', 'referral_spark', 'referral_same_ip_flag', 'referral_claim_late', 'book_chapter_claim', 'comeback_claim'],
};

export const SYSTEM_IDS: DomainValue = Object.freeze({
  'streets / crime': 'streets-crime',
  'the kitchen': 'kitchen',
  'wet work': 'wet-work',
  contracts: 'contracts',
  'the dueling ladder': 'dueling-ladder',
  'crew heists': 'crew-heists',
  'clue scrolls': 'clue-scrolls',
  'the family': 'family',
  'the commission': 'commission',
  territory: 'territory',
  'the world': 'world',
  'the blood war': 'blood-war',
  'business empire': 'business-empire',
  convoys: 'convoys',
  'the port': 'port',
  'the black market': 'black-market',
  'loan sharking': 'loan-sharking',
  'the casino': 'casino',
  'the speakeasy': 'speakeasy',
  boxing: 'boxing',
  'street races': 'street-races',
  'the stable': 'stable',
  'the law': 'law',
  'the pen': 'pen',
  'the wire': 'wire',
  secrets: 'secrets',
  skills: 'skills',
  'the underworld': 'underworld',
  'the estate': 'estate',
  'the made man': 'made-man',
  'the auction house': 'auction-house',
  'the collection': 'collection',
  'going legit': 'going-legit',
  'the megaproject': 'megaproject',
  'street life': 'street-life',
  landmarks: 'landmarks',
  'street deeds': 'street-deeds',
  vanity: 'vanity',
  'the store / pass': 'store-pass',
  'growth / social': 'growth-social',
});

export const NON_ENGAGEMENT = [
  'mod_kill_reason',
  'economy_payout_bound',
  'screen_open',
  'agent_turn_action',
  'path_quiz_start',
  'path_quiz_answer',
  'path_quiz_complete',
  'path_result_view',
  'path_cta_click',
  'path_share',
  'funnel_guest_created',
  'funnel_char_created',
  'funnel_first_crime',
  'funnel_guest_claimed',
  'funnel_push_enabled',
];

// Passive/system telemetry events emitted outside player actions (not exported in NON_ENGAGEMENT
// because test/engagement.js verifies NON_ENGAGEMENT strictly against track(...) call sites).
const PASSIVE_EVENTS = new Set([
  'death',
  'mod_kill_reason',
  'economy_payout_bound',
  'funnel_guest_created',
  'funnel_char_created',
  'funnel_first_crime',
  'funnel_guest_claimed',
  'funnel_push_enabled',
]);

const EVENT_TO_SYSTEM = (() => {
  const m = new Map<DomainValue, DomainValue>();
  for (const [sys, evs] of Object.entries(SYSTEMS as Record<string, string[]>)) for (const e of evs) m.set(e, sys);
  return m;
})();

const MAX_ROWS = 200000;   // a hard read cap so the dashboard cannot become the slowest thing here

/**
 * @param {number} days rolling window for activity/engagement (retention cohorts use account age)
 */
export async function opsEngagement(pool: DbPool, days = 14) {
  const win = Math.min(90, Math.max(1, Math.floor(Number(days) || 14)));
  const now = Date.now();
  const sinceMs = now - win * 864e5;
  const since = new Date(sinceMs);
  const fetchSince = win < 7 ? new Date(now - 7 * 864e5) : since;

  const accounts = (await pool.query(
    `SELECT a.id, a.created_at, COALESCE(p.agent_flag,false) AS agent, COALESCE(p.npc_flag,false) AS npc
       FROM accounts a LEFT JOIN account_persistent p ON p.account_id = a.id
      WHERE a.status <> 'banned'
      ORDER BY a.created_at DESC LIMIT $1`, [MAX_ROWS])).rows;
  const human = new Map<DomainValue, DomainValue>();
  const agentIds = new Set<DomainValue>();
  const npcIds = new Set<DomainValue>();
  let agents = 0;
  for (const a of accounts) {
    if (a.npc) { npcIds.add(a.id); continue; }
    if (a.agent) { agents++; agentIds.add(a.id); continue; }
    human.set(a.id, { created: a.created_at, days: new Set(), lastActiveAt: -Infinity });
  }

  const rows = (await pool.query(
    `SELECT account_id, event,
            CASE WHEN event LIKE 'path_%' OR event = 'agent_turn_action' THEN props ELSE NULL END AS props,
            at
       FROM telemetry
      WHERE at >= $1 AND event <> 'website_count'
      ORDER BY at DESC LIMIT $2`, [fetchSince, MAX_ROWS])).rows;

  const perSystem = new Map<DomainValue, DomainValue>();          // system -> {accounts:Set, events:n, last:Date}
  const agentActions = new Map<DomainValue, DomainValue>();       // action kind -> {events, recommended}
  const agentBlockers = new Map<DomainValue, DomainValue>();      // blocker code -> events
  const agentSystems = new Map<DomainValue, DomainValue>();       // exploration systemId -> {accounts:Set, events}
  const uncatalogued = new Map<DomainValue, DomainValue>();       // event -> count (never silently dropped)
  const nonEng = new Set(NON_ENGAGEMENT);
  const emptyPathCounts = () => Object.fromEntries(PATH_IDS.map((id: DomainValue) => [id, 0]));
  const pathQuiz = {
    startSessions: new Set(), completeSessions: new Set(), resultSessions: new Set(),
    playSessions: new Set(), answerEvents: 0, playClicks: 0, codexClicks: 0,
    portraitDownloads: 0, verticalDownloads: 0, shares: 0,
    completionPaths: emptyPathCounts(), viewedPaths: emptyPathCounts(),
  };

  for (const r of rows) {
    const atMs = new Date(r.at).getTime();
    const isPassive = PASSIVE_EVENTS.has(r.event);
    const h = human.get(r.account_id);
    if (h && !isPassive && Number.isFinite(atMs) && atMs > h.lastActiveAt) h.lastActiveAt = atMs;
    if (Number.isFinite(atMs) && atMs < sinceMs) continue;

    let props: DomainRow = {};
    if (r.event.startsWith('path_') || r.event === 'agent_turn_action') try {
      const parsed = typeof r.props === 'string' ? JSON.parse(r.props) : r.props;
      props = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { /* old malformed Path row */ }
    const session = typeof props.session === 'string' ? props.session : null;
    if (session && r.event === 'path_quiz_start') pathQuiz.startSessions.add(session);
    else if (session && r.event === 'path_quiz_answer') pathQuiz.answerEvents++;
    else if (session && r.event === 'path_quiz_complete') {
      pathQuiz.completeSessions.add(session);
      if (PATH_IDS.includes(props.primary)) pathQuiz.completionPaths[props.primary]++;
    } else if (session && r.event === 'path_result_view') {
      pathQuiz.resultSessions.add(session);
      if (PATH_IDS.includes(props.path)) pathQuiz.viewedPaths[props.path]++;
    } else if (session && r.event === 'path_cta_click') {
      if (props.cta === 'play') { pathQuiz.playClicks++; pathQuiz.playSessions.add(session); }
      else if (props.cta === 'codex') pathQuiz.codexClicks++;
      else if (props.cta === 'download_portrait') pathQuiz.portraitDownloads++;
      else if (props.cta === 'download_vertical') pathQuiz.verticalDownloads++;
    } else if (session && r.event === 'path_share') pathQuiz.shares++;

    if (h && !isPassive) {
      h.days.add(dayKey(r.at));    // activity day, for DAU + retention
    }
    if (r.event === 'agent_turn_action' && agentIds.has(r.account_id)) {
      const actionKind = typeof props.actionKind === 'string' ? props.actionKind : null;
      if (actionKind) {
        const action = agentActions.get(actionKind) || { events: 0, recommended: 0 };
        action.events++;
        if (props.recommended === true) action.recommended++;
        agentActions.set(actionKind, action);
      }
      const blockerCodes = Array.isArray(props.blockerCodes) ? props.blockerCodes : [];
      for (const code of new Set(blockerCodes.filter((value: DomainValue) => typeof value === 'string'))) {
        agentBlockers.set(code, (agentBlockers.get(code) || 0) + 1);
      }
      const systemId = typeof props.explorationSystemId === 'string' ? props.explorationSystemId : null;
      if (systemId) {
        const system = agentSystems.get(systemId) || { accounts: new Set(), events: 0 };
        system.accounts.add(r.account_id);
        system.events++;
        agentSystems.set(systemId, system);
      }
    }
    if (nonEng.has(r.event) || isPassive) continue;
    const sys = EVENT_TO_SYSTEM.get(r.event);
    if (!sys) { uncatalogued.set(r.event, (uncatalogued.get(r.event) || 0) + 1); continue; }
    if (!perSystem.has(sys)) perSystem.set(sys, { accounts: new Set(), events: 0, last: null });
    const s = perSystem.get(sys);
    if (!npcIds.has(r.account_id)) {
      s.events++;
      if (!s.last || new Date(r.at) > new Date(s.last)) s.last = r.at;
    }
    if (h) {
      s.accounts.add(r.account_id);   // DISTINCT HUMANS — one player hammering a system is not adoption
    }
  }

  // ── systems, including the ones nobody has touched ─────────────────────────────────────────────
  const systems = Object.keys(SYSTEMS).map((sys: DomainValue) => {
    const s = perSystem.get(sys) || { accounts: new Set(), events: 0, last: null };
    const systemId = SYSTEM_IDS[sys];
    const agent = agentSystems.get(systemId) || { accounts: new Set(), events: 0 };
    return { system: sys, systemId, accounts: s.accounts.size, events: s.events, last: s.last,
      agentAccounts: agent.accounts.size, agentEvents: agent.events };
  }).sort((a: DomainValue, b: DomainValue) => b.accounts - a.accounts || b.events - a.events);

  const dead = systems.filter((s: DomainValue) => s.accounts === 0 && SYSTEMS[s.system].length > 0).map((s: DomainValue) => s.system);
  const untracked = Object.keys(SYSTEMS).filter((s: DomainValue) => SYSTEMS[s].length === 0);

  // ── retention ─────────────────────────────────────────────────────────────────────────────────
  // Only evaluate cohorts born within the fetched telemetry window (`born >= sinceMs`) so older
  // historical accounts whose post-signup return occurred before `since` are never miscounted as 0% retained.
  const cohort = (offset: DomainValue) => {
    let eligible = 0, returned = 0, pending = 0;
    for (const [, h] of human) {
      const born = new Date(h.created).getTime();
      if (born < sinceMs) continue;
      const ageDays = (now - born) / 864e5;
      if (ageDays < offset) { pending++; continue; }
      eligible++;
      const bornDay = dayKey(born);
      for (const d of h.days) {
        if ((new Date(d).getTime() - new Date(bornDay).getTime()) / 864e5 >= offset) { returned++; break; }
      }
    }
    return { eligible, returned, pending, rate: eligible ? Math.round((returned / eligible) * 1000) / 10 : null };
  };
  let wau = 0;
  const wauCutoff = now - 7 * 864e5;
  for (const [, h] of human) {
    if (h.lastActiveAt >= wauCutoff) wau++;
  }

  const daily: DomainValue[] = [];
  for (let i = win - 1; i >= 0; i--) {
    const d = dayKey(now - i * 864e5);
    let active = 0, fresh = 0;
    for (const [, h] of human) {
      if (h.days.has(d)) active++;
      if (dayKey(h.created) === d) fresh++;
    }
    daily.push({ day: d, active, new: fresh });
  }

  const activeDayCounts = [...human.values()].map((h: ActionContext) => h.days.size).filter((n: DomainValue) => n > 0).sort((a: DomainValue, b: DomainValue) => a - b);
  const median = activeDayCounts.length ? activeDayCounts[Math.floor(activeDayCounts.length / 2)] : 0;
  const overlap = (left: DomainValue, right: DomainValue) => [...left].filter((session: DomainValue) => right.has(session)).length;
  const pct = (numerator: DomainValue, denominator: DomainValue) => denominator ? Math.round((numerator / denominator) * 1000) / 10 : null;

  return {
    window: win,
    players: {
      humans: human.size,
      agents,
      activeInWindow: activeDayCounts.length,
      wau,
      neverActive: human.size - activeDayCounts.length,
    },
    retention: { d1: cohort(1), d7: cohort(7), d14: cohort(14), d30: cohort(30), medianActiveDays: median, daily },
    funnels: {
      pathQuiz: {
        starts: pathQuiz.startSessions.size,
        answerEvents: pathQuiz.answerEvents,
        completions: pathQuiz.completeSessions.size,
        resultViews: pathQuiz.resultSessions.size,
        playClicks: pathQuiz.playClicks,
        codexClicks: pathQuiz.codexClicks,
        portraitDownloads: pathQuiz.portraitDownloads,
        verticalDownloads: pathQuiz.verticalDownloads,
        shares: pathQuiz.shares,
        startToCompletePct: pct(overlap(pathQuiz.completeSessions, pathQuiz.startSessions), pathQuiz.startSessions.size),
        resultToPlayPct: pct(overlap(pathQuiz.playSessions, pathQuiz.resultSessions), pathQuiz.resultSessions.size),
        completionPaths: pathQuiz.completionPaths,
        viewedPaths: pathQuiz.viewedPaths,
      },
    },
    systems,
    agentActions: [...agentActions.entries()].map(([actionKind, counts]: DomainValue) => ({ actionKind, ...counts }))
      .sort((a: DomainValue, b: DomainValue) => b.events - a.events || a.actionKind.localeCompare(b.actionKind)),
    agentBlockers: [...agentBlockers.entries()].map(([code, events]: DomainValue) => ({ code, events }))
      .sort((a: DomainValue, b: DomainValue) => b.events - a.events || a.code.localeCompare(b.code)),
    dead,
    untracked,
    uncatalogued: [...uncatalogued.entries()].map(([event, count]: DomainValue) => ({ event, count })).sort((a: DomainValue, b: DomainValue) => b.count - a.count),
  };
}
