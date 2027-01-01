import type { ActionContext, CharacterRecord, PoolClientLike, Queryable } from './types.ts';
import { GameError, gainRespect } from './game.ts';
import { REFERENDUM, dayOf, hospitalized, isHouseAgentAccount, jailed, levelOf, nonHouseAgentSqlFilter, safeHoused, witproActive } from './rules.ts';

const REFERENDUM_CIVIC_RESPECT = 15;
const REFERENDUM_MIN_LEVEL = 5;

async function effectiveReferendumQuorum(db: Queryable): Promise<number> {
  const baseQuorum = Math.max(1, Number(REFERENDUM.MIN_QUORUM || 5));
  try {
    const row = (await db.query(
      `SELECT COUNT(*)::int AS n
         FROM characters c
         JOIN account_persistent ap ON ap.account_id = c.account_id
         JOIN accounts a ON a.id = c.account_id
        WHERE c.alive AND NOT COALESCE(c.is_npc, false) AND NOT COALESCE(ap.npc_flag, false)
          AND COALESCE(a.status, 'active') <> 'banned' AND ${nonHouseAgentSqlFilter('a')}`,
    )).rows[0] as { n?: number } | undefined;
    const activePlayers = Math.max(0, Number(row?.n || 0));
    if (activePlayers <= 0) return baseQuorum;
    return Math.max(2, Math.min(baseQuorum, Math.ceil(activePlayers * 0.25)));
  } catch {
    return baseQuorum;
  }
}

export function referendumCycleOf(day = dayOf()): number {
  return Math.floor(Math.max(0, Number(day) || 0) / REFERENDUM.CYCLE_DAYS);
}

export function referendumDaysLeftOf(day = dayOf()): number {
  return REFERENDUM.CYCLE_DAYS - (Math.max(0, Number(day) || 0) % REFERENDUM.CYCLE_DAYS);
}

interface TallyRow {
  proposal_id: string;
  choice: string;
  n: string | number;
}

export interface ActiveReferendumEffects {
  effectiveCycle: number | null;
  activeProposalIds: string[];
  blackoutSpotlight: boolean;
  weekendFlashpointSurge: boolean;
  workshopFrontPage: boolean;
  caperDoubleDraft: boolean;
}

const NEUTRAL_REFERENDUM_EFFECTS: ActiveReferendumEffects = Object.freeze({
  effectiveCycle: null,
  activeProposalIds: [],
  blackoutSpotlight: false,
  weekendFlashpointSurge: false,
  workshopFrontPage: false,
  caperDoubleDraft: false,
});

async function closedCycleQuorum(
  db: Queryable,
  closedCycle: number,
  liveFallback?: number,
): Promise<number> {
  const key = `referendum_quorum:${closedCycle}`;
  const readSnap = async (): Promise<number | null> => {
    try {
      const row = (await db.query('SELECT props FROM telemetry WHERE id=$1', [key])).rows[0] as { props?: unknown } | undefined;
      if (!row?.props) return null;
      const parsed = JSON.parse(String(row.props)) as { minQuorum?: unknown };
      const q = Math.floor(Number(parsed?.minQuorum));
      return Number.isFinite(q) && q >= 1 ? q : null;
    } catch {
      return null;
    }
  };
  const existing = await readSnap();
  if (existing !== null) return existing;

  const computed = liveFallback != null ? liveFallback : await effectiveReferendumQuorum(db);
  const payload = JSON.stringify({
    cycle: closedCycle,
    minQuorum: computed,
    snapshottedAt: new Date().toISOString(),
  });
  const persist = () => db.query(
    "INSERT INTO telemetry (id, account_id, event, props) VALUES ($1, NULL, 'referendum_quorum_snapshot', $2) ON CONFLICT (id) DO NOTHING",
    [key, payload],
  );
  try {
    let useSavepoint = false;
    try {
      await db.query('SAVEPOINT ref_quorum_snap');
      useSavepoint = true;
    } catch { useSavepoint = false; }
    if (!useSavepoint) {
      await persist();
    } else {
      try {
        await persist();
        await db.query('RELEASE SAVEPOINT ref_quorum_snap');
      } catch {
        await db.query('ROLLBACK TO SAVEPOINT ref_quorum_snap').catch(() => {});
        await db.query('RELEASE SAVEPOINT ref_quorum_snap').catch(() => {});
      }
    }
  } catch { /* ignore read-only persistence failures */ }

  return (await readSnap()) ?? computed;
}

export async function activeReferendumEffects(
  db: Queryable,
  day = dayOf(),
): Promise<ActiveReferendumEffects> {
  const cycle = referendumCycleOf(day);
  const effectiveCycle = cycle > 0 ? cycle - 1 : null;
  if (effectiveCycle === null) return { ...NEUTRAL_REFERENDUM_EFFECTS, activeProposalIds: [] };
  let rows: TallyRow[] = [];
  try {
    rows = (await db.query(
      `SELECT v.proposal_id, v.choice, COUNT(*) AS n
         FROM city_referendum_votes v
         JOIN accounts a ON a.id = v.account_id
         LEFT JOIN account_persistent ap ON ap.account_id = v.account_id
        WHERE v.cycle = $1
          AND COALESCE(a.status, 'active') <> 'banned'
          AND NOT COALESCE(ap.npc_flag, false)
          AND ${nonHouseAgentSqlFilter('a')}
        GROUP BY v.proposal_id, v.choice`,
      [effectiveCycle],
    )).rows as TallyRow[];
  } catch {
    return { ...NEUTRAL_REFERENDUM_EFFECTS, activeProposalIds: [] };
  }
  if (!rows.length) {
    return { ...NEUTRAL_REFERENDUM_EFFECTS, effectiveCycle, activeProposalIds: [] };
  }
  const map = new Map<string, { yes: number; no: number }>();
  for (const r of rows) {
    const cur = map.get(r.proposal_id) || { yes: 0, no: 0 };
    if (r.choice === 'yes') cur.yes += Number(r.n || 0);
    else if (r.choice === 'no') cur.no += Number(r.n || 0);
    map.set(r.proposal_id, cur);
  }
  const minQuorum = await closedCycleQuorum(db, effectiveCycle);
  const activeProposalIds: string[] = [];
  for (const p of REFERENDUM.PROPOSALS) {
    const c = map.get(p.id);
    if (!c) continue;
    const total = c.yes + c.no;
    if (total >= minQuorum && (c.yes / total) >= REFERENDUM.PASS_THRESHOLD) {
      activeProposalIds.push(p.id);
    }
  }
  return {
    effectiveCycle,
    activeProposalIds,
    blackoutSpotlight: activeProposalIds.includes('next_twist_blackout'),
    weekendFlashpointSurge: activeProposalIds.includes('weekend_flashpoint_surge'),
    workshopFrontPage: activeProposalIds.includes('workshop_front_page'),
    caperDoubleDraft: activeProposalIds.includes('caper_double_draft'),
  };
}

export async function referendumBoard(db: Queryable, accountId?: string | null, day = dayOf()) {
  const cycle = referendumCycleOf(day);
  const prevCycle = cycle > 0 ? cycle - 1 : null;
  const daysLeft = referendumDaysLeftOf(day);
  const closesAt = new Date(((cycle + 1) * REFERENDUM.CYCLE_DAYS) * 86_400_000).toISOString();

  // Single-query batched read: current tallies, caller votes, previous-cycle tallies & active population for adaptive quorum.
  const batchRow = (await db.query(
    `SELECT
       COALESCE((SELECT json_agg(t) FROM (
         SELECT v.proposal_id, v.choice, COUNT(*)::int AS n
           FROM city_referendum_votes v
           JOIN accounts a ON a.id = v.account_id
           LEFT JOIN account_persistent ap ON ap.account_id = v.account_id
          WHERE v.cycle = $1
            AND COALESCE(a.status, 'active') <> 'banned'
            AND NOT COALESCE(ap.npc_flag, false)
            AND ${nonHouseAgentSqlFilter('a')}
          GROUP BY v.proposal_id, v.choice
       ) t), '[]'::json) AS cur_tallies,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT proposal_id, choice
           FROM city_referendum_votes
          WHERE cycle = $1 AND $2 <> '' AND account_id = $2
       ) t), '[]'::json) AS my_votes,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT v.proposal_id, v.choice, COUNT(*)::int AS n
           FROM city_referendum_votes v
           JOIN accounts a ON a.id = v.account_id
           LEFT JOIN account_persistent ap ON ap.account_id = v.account_id
          WHERE $3::int IS NOT NULL AND v.cycle = $3
            AND COALESCE(a.status, 'active') <> 'banned'
            AND NOT COALESCE(ap.npc_flag, false)
            AND ${nonHouseAgentSqlFilter('a')}
          GROUP BY v.proposal_id, v.choice
       ) t), '[]'::json) AS prev_tallies,
       (SELECT COUNT(*)::int
          FROM characters c
          JOIN account_persistent ap ON ap.account_id = c.account_id
          JOIN accounts a ON a.id = c.account_id
         WHERE c.alive AND NOT COALESCE(c.is_npc, false) AND NOT COALESCE(ap.npc_flag, false)
           AND COALESCE(a.status, 'active') <> 'banned' AND ${nonHouseAgentSqlFilter('a')}
       ) AS active_players`,
    [cycle, accountId ? String(accountId) : '', prevCycle],
  )).rows[0] as {
    cur_tallies?: TallyRow[];
    my_votes?: Array<{ proposal_id: string; choice: 'yes' | 'no' }>;
    prev_tallies?: TallyRow[];
    active_players?: number;
  } | undefined;

  const tallyRows = Array.isArray(batchRow?.cur_tallies) ? batchRow.cur_tallies : [];
  const tallyMap = new Map<string, { yes: number; no: number }>();
  for (const r of tallyRows) {
    const cur = tallyMap.get(r.proposal_id) || { yes: 0, no: 0 };
    if (r.choice === 'yes') cur.yes += Number(r.n || 0);
    else if (r.choice === 'no') cur.no += Number(r.n || 0);
    tallyMap.set(r.proposal_id, cur);
  }

  const myVotes = new Map<string, 'yes' | 'no'>();
  for (const m of (Array.isArray(batchRow?.my_votes) ? batchRow.my_votes : [])) {
    myVotes.set(m.proposal_id, m.choice);
  }

  const baseQuorum = Math.max(1, Number(REFERENDUM.MIN_QUORUM || 5));
  const activePlayers = Math.max(0, Number(batchRow?.active_players || 0));
  const minQuorum = activePlayers <= 0 ? baseQuorum : Math.max(2, Math.min(baseQuorum, Math.ceil(activePlayers * 0.25)));
  const proposals = REFERENDUM.PROPOSALS.map((p) => {
    const counts = tallyMap.get(p.id) || { yes: 0, no: 0 };
    const total = counts.yes + counts.no;
    const yesPct = total > 0 ? Math.round((counts.yes / total) * 1000) / 10 : 0;
    const passing = total >= minQuorum && (counts.yes / total) >= REFERENDUM.PASS_THRESHOLD;
    return {
      ...p,
      yes: counts.yes,
      no: counts.no,
      total,
      yesPct,
      quorumMet: total >= minQuorum,
      passing,
      myVote: myVotes.get(p.id) || null,
    };
  });

  let previousResults: Array<{ proposalId: string; title: string; yes: number; no: number; yesPct: number; passed: boolean }> = [];
  if (prevCycle !== null) {
    const prevRows = Array.isArray(batchRow?.prev_tallies) ? batchRow.prev_tallies : [];
    const prevMinQuorum = prevRows.length > 0 ? await closedCycleQuorum(db, prevCycle, minQuorum) : minQuorum;
    const prevMap = new Map<string, { yes: number; no: number }>();
    for (const r of prevRows) {
      const cur = prevMap.get(r.proposal_id) || { yes: 0, no: 0 };
      if (r.choice === 'yes') cur.yes += Number(r.n || 0);
      else if (r.choice === 'no') cur.no += Number(r.n || 0);
      prevMap.set(r.proposal_id, cur);
    }
    previousResults = REFERENDUM.PROPOSALS.map((p) => {
      const c = prevMap.get(p.id) || { yes: 0, no: 0 };
      const total = c.yes + c.no;
      const yesPct = total > 0 ? Math.round((c.yes / total) * 1000) / 10 : 0;
      return {
        proposalId: p.id,
        title: p.title,
        yes: c.yes,
        no: c.no,
        yesPct,
        passed: total >= prevMinQuorum && (c.yes / total) >= REFERENDUM.PASS_THRESHOLD,
      };
    }).filter((r) => r.yes + r.no > 0);
  }

  const activeProposalIds = previousResults.filter((r) => r.passed).map((r) => r.proposalId);
  const activeEffects: ActiveReferendumEffects = {
    effectiveCycle: prevCycle,
    activeProposalIds,
    blackoutSpotlight: activeProposalIds.includes('next_twist_blackout'),
    weekendFlashpointSurge: activeProposalIds.includes('weekend_flashpoint_surge'),
    workshopFrontPage: activeProposalIds.includes('workshop_front_page'),
    caperDoubleDraft: activeProposalIds.includes('caper_double_draft'),
  };

  return {
    cycle,
    daysLeft,
    closesAt,
    thresholdPct: Math.round(REFERENDUM.PASS_THRESHOLD * 100),
    minQuorum,
    baseMinQuorum: REFERENDUM.MIN_QUORUM,
    proposals,
    previousResults,
    activeEffects,
  };
}

export async function castReferendumVote(
  ch: CharacterRecord,
  body: Record<string, unknown>,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (h.acct?.npc_flag) throw new GameError('npc', 'NPCs do not vote in the Street Referendum.');
  const acctRow = (await client.query(
    'SELECT auth_provider, auth_subject FROM accounts WHERE id=$1',
    [ch.account_id],
  )).rows[0] as { auth_provider?: string; auth_subject?: string } | undefined;
  if (isHouseAgentAccount(acctRow)) {
    throw new GameError('house_agent', 'House agents do not vote in the Street Referendum.');
  }
  if (jailed(ch)) throw new GameError('jailed', 'Cannot vote in the Street Referendum from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Recover from the hospital before voting in the Street Referendum.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse to vote in the Street Referendum.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot vote in the Street Referendum under witness protection.');
  if (levelOf(Number(ch.respect)) < REFERENDUM_MIN_LEVEL && !h.acct?.minted) {
    throw new GameError('level', `Reach level ${REFERENDUM_MIN_LEVEL} (or mint your character) to vote in the Street Referendum.`);
  }
  const proposalId = String(body.proposalId || '').trim();
  const choice = String(body.choice || '').trim().toLowerCase();
  const proposal = REFERENDUM.PROPOSALS.find((p) => p.id === proposalId);
  if (!proposal) throw new GameError('bad_proposal', 'Unknown city referendum proposal.');
  if (choice !== 'yes' && choice !== 'no') {
    throw new GameError('bad_choice', "Cast 'yes' or 'no' on the ballot.");
  }

  const cycle = referendumCycleOf();
  const alreadyVotedInCycle = Boolean((await client.query(
    'SELECT 1 FROM city_referendum_votes WHERE cycle=$1 AND account_id=$2 LIMIT 1',
    [cycle, ch.account_id],
  )).rows[0]);
  await client.query(
    `INSERT INTO city_referendum_votes (cycle, proposal_id, account_id, character_name, choice, voted_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (cycle, proposal_id, account_id)
     DO UPDATE SET choice = EXCLUDED.choice, character_name = EXCLUDED.character_name, voted_at = now()`,
    [cycle, proposal.id, ch.account_id, ch.name, choice],
  );
  const civicRespectGained = alreadyVotedInCycle ? 0 : REFERENDUM_CIVIC_RESPECT;
  if (civicRespectGained > 0) gainRespect(h, ch, civicRespectGained);
  await h.track(client, ch.account_id, 'referendum_vote', { cycle, proposalId: proposal.id, choice, civicRespectGained });

  const board = await referendumBoard(client, String(ch.account_id));
  return {
    ok: true,
    cycle,
    proposalId: proposal.id,
    choice,
    civicRespectGained,
    board,
  };
}
