// ENGAGEMENT + RETENTION — which of the game's systems anyone actually uses, and whether players
// come back. Founder-facing, read-only, zero §10.4 surface.
//
// Why this exists: the game has 40+ systems and 134 distinct telemetry events across 185 call sites,
// and until now NOTHING read them for engagement. `opsOverview` reports counts, wealth and economy
// gauges; `funnelStats` reports onboarding steps. Neither answers the two questions that decide what
// to build next:
//
//   1. Which systems has a human ever opened?   (it is entirely possible a dozen never have been)
//   2. Do players come back on day 2?
//
// No new instrumentation — the events were already being written. This is the reader that was
// missing, which is why it is cheap.
//
// THE DEAD LIST is the point. A system with zero distinct accounts is either undiscoverable, not
// fun, or not reachable — and all three are worth knowing before building a 41st system. That
// requires enumerating systems that COULD emit, not just those that DID, so SYSTEMS below is a
// declared catalog rather than a GROUP BY over whatever happens to be in the table.
//
// pg-mem: every query here is flat (no correlated subqueries, no window functions) and aggregation
// happens in JS — the /v1/gangs precedent. Row reads are capped so a large alpha cannot make the
// dashboard the slowest thing in the process.
import { PATH_IDS } from './path-funnel.js';

const num = (v) => Number(v || 0);
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);

// ── the system catalog ───────────────────────────────────────────────────────────────────────────
// system → the telemetry events that mean "a player used this system". Declared, not derived, so a
// system nobody has touched still appears (with zero) instead of vanishing from the report.
//
// `test/engagement.js` asserts this catalog claims EVERY `track()` event name in src/ and claims
// none that does not exist — the KNOWN_REASONS discipline. A new system whose events are missing
// here fails CI rather than silently reading as dead.
export const SYSTEMS = {
  'streets / crime': ['crime_attempt', 'flashpoint_claim'],
  'the kitchen': ['deal', 'raid'],
  'wet work': ['kill', 'npchit', 'shank', 'respawn', 'safehouse', 'bodyguard_hire', 'bodyguard_absorb'],
  'contracts': ['contract_post', 'contract_claim', 'family_contract'],
  'the dueling ladder': ['duel'],
  'crew heists': ['heist_plan', 'heist_join', 'heist_fill', 'heist_standin', 'heist_score', 'heist_case', 'heist_fence', 'heist_rat', 'heist_commit', 'heist_kick'],
  'clue scrolls': ['clue_casket'],
  'the family': ['gang_foundation', 'gang_seal', 'gang_charter'],
  'the commission': ['commission_vote', 'commission_veto', 'commission_proposal', 'commission_override', 'ticker_vote', 'ordinance_vote'],
  'territory': ['territory_raid', 'territory_op', 'territory_specialist', 'sov_income'],
  'the world': ['world_raid', 'world_raid_plan', 'world_raid_join', 'world_raid_hire'],
  'the blood war': ['family_raid'],
  'business empire': ['business_raid', 'depot_purchase'],
  'convoys': ['convoy_depart', 'convoy_ambush'],
  'the port': ['port'],
  'the black market': ['market_list', 'market_fill', 'market_buy'],
  'loan sharking': ['loan_offer', 'loan_take', 'loan_repay', 'loan_paper_list', 'loan_paper_buy',
    'loan_collect', 'loan_house_take', 'loan_house_repay'],
  'the casino': ['casino', 'ring_sit', 'ring_deal', 'ring_act', 'ring_leave'],
  'the speakeasy': ['speakeasy_open', 'speakeasy_round', 'speakeasy_table', 'speakeasy_bottle',
    'speakeasy_upgrade', 'speakeasy_name', 'speakeasy_list', 'speakeasy_buyout', 'speakeasy_standover',
    'speakeasy_raid'],
  'boxing': ['boxing_recruit', 'boxing_train', 'boxing_bout', 'boxing_exhibition', 'boxing_bet',
    'boxing_main_event', 'boxing_callout', 'boxing_callout_accept'],
  'street races': ['race'],
  'the stable': ['stable_buy', 'stable_train', 'stable_circuit', 'stable_race', 'stable_breed', 'stable_stakes'],
  'the law': ['rico', 'indicted', 'flip', 'envelope'],
  'the pen': ['pen_break', 'pen_break_plan', 'pen_break_join', 'pen_break_recruit_npc', 'pen_break_rat', 'pen_coop_break', 'pen_faction_join', 'cellblock_work'],
  'the wire': ['wiretap', 'wire_sub', 'wire_sweep', 'wire_trace', 'wire_dossier', 'wire_disinfo',
    'wire_informant', 'wire_watch', 'wire_watch_cancel', 'intel_peek'],
  'secrets': ['secret_exposed', 'hush_paid'],
  'skills': ['skill_learned', 'skill_active', 'skill_respec', 'skill_respec_one', 'respec'],
  'the underworld': ['underworld_gift', 'underworld_penance', 'underworld_favor', 'underworld_errand',
    'underworld_discharge', 'underworld_gunsale'],
  'the estate': ['estate_tier', 'estate_feature', 'estate_gala', 'estate_gala_attend', 'estate_staff_hire',
    'estate_staff_dismiss', 'estate_wages'],
  // THE MADE MAN (economy v3 step 5) — the recurring $OMR subscription. Its own system, because
  // "how many men are paying dues" is the single number that says whether the float mechanism works.
  'the made man': ['made_dues'],
  'the auction house': ['auction_bid', 'auction_consign', 'auction_consign_bid'],
  // THE RARITY NFTs (economy v3 step 7). Only the UPGRADE emits: extraction is signed in chain.js,
  // which writes no telemetry at all — its write list is deliberately four tables wide, and the
  // existing gear rail beside it has never emitted either. So this reads as "is anyone paying to
  // move a car up the ladder", not "is anyone extracting"; the vouchers table answers the second.
  'the collection': ['rarity_upgrade'],
  // (D11 2026-08-05: the Portfolio's five actions left the catalog with their emitters — the
  // engagement guard demands every catalogued event be emitted SOMEWHERE in src/, and a catalog
  // pointing at nothing reads as a dead system forever. The vault's claim is the bucket now.)
  'going legit': ['eth_vault_claim'],
  'the megaproject': ['megaproject_give'],
  // #318 corner-board claims + settled contact calls; #320 the player-posted favour, run by someone
  // else — a `favor_run` is the clearest possible signal that the black book reached a real player.
  'street life': ['corner', 'contact_call', 'favor_run'],
  'landmarks': ['landmark'],
  // STREET DEEDS (the Monopoly layer) — claiming a named, mapped plot. "how many players own a street"
  // is the adoption signal for the map-as-property feature; the deed itself is pure status.
  'street deeds': ['deed_investigate', 'deed_claim', 'deed_corner', 'deed_shakedown', 'deed_buy'],
  'vanity': ['vanity_name', 'vanity_gang_name'],
  // (`plex`/`plex_package` left with their emitters when the bridge retired on 2026-08-10 and came
  // BACK with them the same day — the rail is live for everything except the mint. That round trip
  // is the rule this catalog runs on, stated once: an event is listed here exactly while something
  // EMITS it, because the guard demands every catalogued event be emitted somewhere and a catalog
  // pointing at nothing reads as a dead system forever. Note the deliberate ASYMMETRY with the §10.4
  // ledger, where `plex:%` stays in the vocabulary and the burn term FOREVER: conservation is a claim
  // about the whole ledger and must reconcile history, while this report answers "is anyone using
  // this NOW" over a rolling window.)
  'the store / pass': ['plex', 'plex_package', 'pass_claim'],
  'growth / social': ['social_task', 'social_post', 'broadcast_share', 'first_week_step',
    'referral_qualified', 'referral_spark', 'referral_same_ip_flag', 'referral_claim_late'],
};

// Stable machine IDs for the engagement vocabulary. Coverage and operator evidence both consume
// this explicit map: a display-label edit must never silently rename a historical system identity.
export const SYSTEM_IDS = Object.freeze({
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

// Events that exist but are NOT player engagement — moderator actions and anti-abuse flags. Declared
// so the catalog test can demand total coverage: every event is either a system's or explicitly not
// one. Silence is never allowed to be the answer.
// `screen_open` is a UI INSTRUMENT, not a system: it records which console screens a player ever
// opens (the reach block on the ops funnel). Counting it as engagement would double-count — every
// screen visit already shows up as whatever ACTION the player took there, and a screen opened and
// abandoned is precisely what the reach number exists to separate from a system being used.
export const NON_ENGAGEMENT = [
  'mod_kill_reason',
  // Source payout integrity diagnostics are operational observations.
  'economy_payout_bound',
  'screen_open',
  'world_view',
  'world_command',
  'agent_turn_action',
  // Anonymous acquisition-funnel instruments. They measure whether the Path explainer moves a
  // visitor from first decision to guest play; counting them as player-system use would inflate DAU
  // and make the gameplay adoption report lie.
  'path_quiz_start',
  'path_quiz_answer',
  'path_quiz_complete',
  'path_result_view',
  'path_cta_click',
  'path_share',
];

const EVENT_TO_SYSTEM = (() => {
  const m = new Map();
  for (const [sys, evs] of Object.entries(SYSTEMS)) for (const e of evs) m.set(e, sys);
  return m;
})();

const MAX_ROWS = 200000;   // a hard read cap so the dashboard cannot become the slowest thing here

/**
 * @param {number} days rolling window for activity/engagement (retention cohorts use account age)
 */
export async function opsEngagement(pool, days = 14) {
  const win = Math.min(90, Math.max(1, Math.floor(Number(days) || 14)));
  const since = new Date(Date.now() - win * 864e5);

  // Real players only. NPC residents are flagged accounts that emit no telemetry by design, but
  // agents DO play and DO emit — they are counted separately rather than mixed into "do humans
  // come back", because an agent returning says nothing about whether the game is fun.
  const accounts = (await pool.query(
    `SELECT a.id, a.created_at, COALESCE(p.agent_flag,false) AS agent, COALESCE(p.npc_flag,false) AS npc
       FROM accounts a LEFT JOIN account_persistent p ON p.account_id = a.id
      WHERE a.status <> 'banned' LIMIT $1`, [MAX_ROWS])).rows;
  const human = new Map();
  const agentIds = new Set();
  const npcIds = new Set();
  let agents = 0;
  for (const a of accounts) {
    if (a.npc) { npcIds.add(a.id); continue; }
    if (a.agent) { agents++; agentIds.add(a.id); continue; }
    human.set(a.id, { created: a.created_at, days: new Set() });
  }

  // Flat read, JS aggregation (pg-mem). Windowed, so this scales with activity not with history.
  const rows = (await pool.query(
    "SELECT account_id, event, props, at FROM telemetry WHERE at >= $1 AND event <> 'website_count' LIMIT $2", [since, MAX_ROWS])).rows;

  const perSystem = new Map();          // system -> {accounts:Set, events:n, last:Date}
  const agentActions = new Map();       // action kind -> {events, recommended}
  const agentBlockers = new Map();      // blocker code -> events
  const agentSystems = new Map();       // exploration systemId -> {accounts:Set, events}
  const uncatalogued = new Map();       // event -> count (never silently dropped)
  const nonEng = new Set(NON_ENGAGEMENT);
  const emptyPathCounts = () => Object.fromEntries(PATH_IDS.map((id) => [id, 0]));
  const pathQuiz = {
    startSessions: new Set(), completeSessions: new Set(), resultSessions: new Set(),
    playSessions: new Set(), answerEvents: 0, playClicks: 0, codexClicks: 0,
    portraitDownloads: 0, verticalDownloads: 0, shares: 0,
    completionPaths: emptyPathCounts(), viewedPaths: emptyPathCounts(),
  };

  for (const r of rows) {
    let props = {};
    if (r.event.startsWith('path_') || r.event === 'agent_turn_action') try {
      props = typeof r.props === 'string' ? JSON.parse(r.props) : (r.props || {});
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

    const h = human.get(r.account_id);
    if (h) h.days.add(dayKey(r.at));    // activity day, for DAU + retention
    if (r.event === 'agent_turn_action' && agentIds.has(r.account_id)) {
      const actionKind = typeof props.actionKind === 'string' ? props.actionKind : null;
      if (actionKind) {
        const action = agentActions.get(actionKind) || { events: 0, recommended: 0 };
        action.events++;
        if (props.recommended === true) action.recommended++;
        agentActions.set(actionKind, action);
      }
      const blockerCodes = Array.isArray(props.blockerCodes) ? props.blockerCodes : [];
      for (const code of new Set(blockerCodes.filter((value) => typeof value === 'string'))) {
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
    if (nonEng.has(r.event)) continue;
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
  const systems = Object.keys(SYSTEMS).map((sys) => {
    const s = perSystem.get(sys) || { accounts: new Set(), events: 0, last: null };
    const systemId = SYSTEM_IDS[sys];
    const agent = agentSystems.get(systemId) || { accounts: new Set(), events: 0 };
    return { system: sys, systemId, accounts: s.accounts.size, events: s.events, last: s.last,
      agentAccounts: agent.accounts.size, agentEvents: agent.events };
  }).sort((a, b) => b.accounts - a.accounts || b.events - a.events);

  // A system with no events AND no declared events is untracked, not dead — say which it is rather
  // than reporting an instrumentation gap as a player verdict.
  const dead = systems.filter((s) => s.accounts === 0 && SYSTEMS[s.system].length > 0).map((s) => s.system);
  const untracked = Object.keys(SYSTEMS).filter((s) => SYSTEMS[s].length === 0);

  // ── retention ─────────────────────────────────────────────────────────────────────────────────
  // Cohort by ACCOUNT CREATION day (accounts.created_at), retained if the account has any telemetry
  // on a later day. Bounded and honest: a cohort whose window has not elapsed yet is reported as
  // pending rather than counted as churned, which is the classic way to make retention look worse
  // than it is on a young alpha.
  const now = Date.now();
  const cohort = (offset) => {
    let eligible = 0, returned = 0, pending = 0;
    for (const [, h] of human) {
      const born = new Date(h.created).getTime();
      const ageDays = (now - born) / 864e5;
      if (ageDays < offset) { pending++; continue; }
      eligible++;
      const bornDay = dayKey(born);
      // returned = active on any day at least `offset` days after signup
      for (const d of h.days) {
        if ((new Date(d).getTime() - new Date(bornDay).getTime()) / 864e5 >= offset) { returned++; break; }
      }
    }
    return { eligible, returned, pending, rate: eligible ? Math.round((returned / eligible) * 1000) / 10 : null };
  };

  // DAU by day across the window
  const daily = [];
  for (let i = win - 1; i >= 0; i--) {
    const d = dayKey(now - i * 864e5);
    let active = 0, fresh = 0;
    for (const [, h] of human) {
      if (h.days.has(d)) active++;
      if (dayKey(h.created) === d) fresh++;
    }
    daily.push({ day: d, active, new: fresh });
  }

  const activeDayCounts = [...human.values()].map((h) => h.days.size).filter((n) => n > 0).sort((a, b) => a - b);
  const median = activeDayCounts.length ? activeDayCounts[Math.floor(activeDayCounts.length / 2)] : 0;
  const overlap = (left, right) => [...left].filter((session) => right.has(session)).length;
  const pct = (numerator, denominator) => denominator ? Math.round((numerator / denominator) * 1000) / 10 : null;

  return {
    window: win,
    players: {
      humans: human.size,
      agents,
      activeInWindow: activeDayCounts.length,
      neverActive: human.size - activeDayCounts.length,
    },
    retention: { d1: cohort(1), d7: cohort(7), medianActiveDays: median, daily },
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
    agentActions: [...agentActions.entries()].map(([actionKind, counts]) => ({ actionKind, ...counts }))
      .sort((a, b) => b.events - a.events || a.actionKind.localeCompare(b.actionKind)),
    agentBlockers: [...agentBlockers.entries()].map(([code, events]) => ({ code, events }))
      .sort((a, b) => b.events - a.events || a.code.localeCompare(b.code)),
    dead,
    untracked,
    // Events in the table that no system claims. Counted and surfaced — an instrumentation drift
    // that silently vanished would make the dead list a lie.
    uncatalogued: [...uncatalogued.entries()].map(([event, count]) => ({ event, count })).sort((a, b) => b.count - a.count),
  };
}
