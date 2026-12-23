import type { ActionContext, CharacterRecord, PoolClientLike, Queryable } from './types.ts';
import { GameError, gainRespect } from './game.ts';
import { REFERENDUM, dayOf, nonHouseAgentSqlFilter } from './rules.ts';

const REFERENDUM_CIVIC_RESPECT = 15;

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
      `SELECT proposal_id, choice, COUNT(*) AS n
         FROM city_referendum_votes
        WHERE cycle = $1
        GROUP BY proposal_id, choice`,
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
  const minQuorum = await effectiveReferendumQuorum(db);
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

  const tallyRows = (await db.query(
    `SELECT proposal_id, choice, COUNT(*) AS n
       FROM city_referendum_votes
      WHERE cycle = $1
      GROUP BY proposal_id, choice`,
    [cycle],
  )).rows as TallyRow[];

  const tallyMap = new Map<string, { yes: number; no: number }>();
  for (const r of tallyRows) {
    const cur = tallyMap.get(r.proposal_id) || { yes: 0, no: 0 };
    if (r.choice === 'yes') cur.yes += Number(r.n || 0);
    else if (r.choice === 'no') cur.no += Number(r.n || 0);
    tallyMap.set(r.proposal_id, cur);
  }

  const myVotes = new Map<string, 'yes' | 'no'>();
  if (accountId) {
    const mine = (await db.query(
      'SELECT proposal_id, choice FROM city_referendum_votes WHERE cycle=$1 AND account_id=$2',
      [cycle, accountId],
    )).rows as Array<{ proposal_id: string; choice: 'yes' | 'no' }>;
    for (const m of mine) myVotes.set(m.proposal_id, m.choice);
  }

  const minQuorum = await effectiveReferendumQuorum(db);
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
    const prevRows = (await db.query(
      `SELECT proposal_id, choice, COUNT(*) AS n
         FROM city_referendum_votes
        WHERE cycle = $1
        GROUP BY proposal_id, choice`,
      [prevCycle],
    )).rows as TallyRow[];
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
        passed: total >= minQuorum && (c.yes / total) >= REFERENDUM.PASS_THRESHOLD,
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
