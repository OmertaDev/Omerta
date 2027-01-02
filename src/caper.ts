import crypto from 'node:crypto';
import type { ActionContext, CharacterRecord, PoolClientLike, Queryable } from './types.ts';
import { GameError, assertStreetActor, bumpMastery, gainRespect } from './game.ts';
import { CRIME_FAVOR, DISTRICTS, MARKET_SEED, STREAK, dayOf, districtName, hash01 } from './rules.ts';
import { accountDailyClaims, takeAccountDailyClaim } from './accountdaily.ts';
import { activeReferendumEffects } from './referendum.ts';
import { grantMaterial } from './items.ts';
import { addHotLootPity } from './hotloot.ts';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TOTAL_STOPS = 5;
const STARTING_NERVE = 3;
const MAX_HEAT = 100;
const CAPER_PROCESS_SECRET = crypto.randomBytes(32).toString('hex');

function caperHmacSecret(): string {
  const envKey = String(process.env.CAPER_RNG_SECRET || process.env.JWT_SECRET || '');
  return envKey ? `${envKey}:${CAPER_PROCESS_SECRET}` : CAPER_PROCESS_SECRET;
}

function caperHmacUnit(material: string): number {
  const digest = crypto.createHmac('sha256', caperHmacSecret()).update(material).digest();
  return digest.readUInt32BE(0) / 0x100000000;
}

function caperSecureRoll(): number {
  return crypto.randomBytes(4).readUInt32BE(0) / 0x100000000;
}

function countStopsCleared(history: readonly CaperStopHistoryEntry[]): number {
  let cleared = 0;
  for (const e of history) {
    if (e.outcome === 'clean' || e.outcome === 'salvaged') cleared++;
  }
  return cleared;
}

export const CAPER_STREAK_MILESTONES = Object.freeze([
  Object.freeze({ days: 3, title: 'Caper Regular', prestige: 15, streakFreeze: 0 }),
  Object.freeze({ days: 7, title: 'Syndicate Ace', prestige: 35, streakFreeze: 1 }),
]);

export type CaperPlay = 'quiet' | 'standard' | 'loud';
export type CaperSpecialty = 'stealth' | 'muscle' | 'speed' | 'guile';

export interface CaperPerkDef {
  readonly id: string;
  readonly name: string;
  readonly tag: string;
  readonly desc: string;
}

export interface CaperStopDef {
  readonly index: number;
  readonly districtId: string;
  readonly districtName: string;
  readonly title: string;
  readonly flavor: string;
  readonly specialty: CaperSpecialty;
  readonly baseReward: number;
  readonly baseRisk: number;
  readonly heatQuiet: number;
  readonly heatStandard: number;
  readonly heatLoud: number;
}

export interface CaperStopHistoryEntry {
  stopIndex: number;
  title: string;
  districtId: string;
  play: CaperPlay;
  outcome: 'clean' | 'salvaged' | 'missed';
  pointsDelta: number;
  heatDelta: number;
  heatAfter: number;
  nerveAfter: number;
  streakAfter: number;
  note: string;
}

interface CaperRunRow {
  id: string;
  day: number;
  seed_code: string;
  account_id: string;
  character_id: string;
  character_name: string;
  is_agent: boolean;
  status: 'active' | 'completed' | 'busted';
  stop_index: number;
  score: number;
  heat: number;
  nerve_left: number;
  perks_json: string;
  history_json: string;
  draft_json: string;
  ghost_target: string | null;
  started_at: string | Date;
  finished_at: string | Date | null;
}

export const CAPER_PERKS: readonly CaperPerkDef[] = Object.freeze([
  Object.freeze({ id: 'loaded_dice', name: 'Loaded Dice', tag: 'LOUD', desc: 'Go Loud gains +18% clean odds and +22% stop score.' }),
  Object.freeze({ id: 'bribed_beat_cop', name: 'Bribed Beat Cop', tag: 'COOL', desc: 'Drops Heat by 28 right now and cuts future Heat gain by 30%.' }),
  Object.freeze({ id: 'arson_bonus', name: 'Heat Multiplier', tag: 'SYNERGY', desc: 'Every 10 Caper Heat boosts stop score by +8%.' }),
  Object.freeze({ id: 'ghost_key', name: 'Ghost Key', tag: 'QUIET', desc: 'Going Quiet pays +35% score and adds 0 Heat.' }),
  Object.freeze({ id: 'second_wind', name: 'Second Wind', tag: 'SURVIVE', desc: '+1 Nerve (max 4) and your very next stop cannot miss.' }),
  Object.freeze({ id: 'double_down', name: 'Double Down', tag: 'HIGH WIRE', desc: 'Your very next stop pays 2x score at +14% risk.' }),
  Object.freeze({ id: 'inside_ledger', name: 'Inside Ledger', tag: 'INTEL', desc: 'Banks +130 flat score right now and +8% odds on remaining stops.' }),
  Object.freeze({ id: 'cold_getaway', name: 'Cold Getaway', tag: 'COMBO', desc: 'Consecutive clean stops compound +18% score per streak step.' }),
  Object.freeze({ id: 'press_pass', name: 'Press Credentials', tag: 'STEADY', desc: 'Standard plays gain +15% clean odds and shave 10 Heat on success.' }),
  Object.freeze({ id: 'marked_deck', name: 'Marked Deck', tag: 'INSURANCE', desc: 'On a missed stop, salvage 60% of the stop score instead of zero.' }),
  Object.freeze({ id: 'silent_partner', name: 'Silent Partner', tag: 'SPECIALTY', desc: 'Adds +140 bonus score on stops with guile or stealth routes.' }),
  Object.freeze({ id: 'all_in_climax', name: 'All-In Climax', tag: 'FINALE', desc: 'Stop 5 pays +85% score, plus +160 bonus if cleared at 50+ Heat.' }),
]);

const PERK_BY_ID = new Map<string, CaperPerkDef>(CAPER_PERKS.map((p) => [p.id, p]));

const STOP_TEMPLATES: readonly { title: string; flavor: string; specialty: CaperSpecialty }[] = Object.freeze([
  { title: 'Dockside Tally Shed', flavor: 'Customs seals are fresh and the night watch changes at the bell.', specialty: 'stealth' },
  { title: 'Neon Backstage Safe', flavor: 'A brass box behind the velvet curtain while the band plays loud.', specialty: 'guile' },
  { title: 'Foundry Payroll Cage', flavor: 'Heavy iron bars, fat weekly envelopes, short getaway alley.', specialty: 'muscle' },
  { title: 'Canal Lockhouse Drop', flavor: 'A barge waits three minutes at Lock Seven before the fog lifts.', specialty: 'speed' },
  { title: 'Cathedral Vestry Ledger', flavor: 'Two padlocks, one marble stairwell, and a precinct cruiser outside.', specialty: 'guile' },
  { title: 'Brick Row Numbers Vault', flavor: 'The corner runners just dropped tonight’s take in the basement.', specialty: 'muscle' },
  { title: 'Harbor Customs Launch', flavor: 'Cut the mooring line before the patrol cutter sweeps the pier.', specialty: 'speed' },
  { title: 'Switchboard Junction Box', flavor: 'Tap the precinct line cleanly and walk out with the cipher.', specialty: 'stealth' },
]);

function safeParseArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  try {
    const parsed = JSON.parse(String(raw || '[]'));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function normalizeSeedCode(raw: unknown): string {
  const cleaned = String(raw || '').trim().toUpperCase().replace(/^CAPER-/, '').replace(/[^A-Z0-9]/g, '');
  if (cleaned.length !== 6) return '';
  return cleaned;
}

export function dailyCaperSeedOf(day = dayOf()): string {
  const d = Math.max(0, Math.floor(Number(day) || 0));
  let out = '';
  for (let i = 0; i < 6; i++) {
    const h = hash01(`daily-caper-code:${d}:${i}:${MARKET_SEED}`);
    out += CODE_ALPHABET[Math.floor(h * CODE_ALPHABET.length) % CODE_ALPHABET.length];
  }
  return out;
}

export function dayOfRecentSeedCode(code: string, today = dayOf()): number | null {
  const norm = normalizeSeedCode(code);
  if (!norm) return null;
  for (let offset = 0; offset <= 14; offset++) {
    const d = today - offset;
    if (d < 0) break;
    if (dailyCaperSeedOf(d) === norm) return d;
  }
  return null;
}

export function caperStopsForSeed(seedCode: string): CaperStopDef[] {
  const norm = normalizeSeedCode(seedCode) || dailyCaperSeedOf();
  const usedTitles = new Set<number>();
  const stops: CaperStopDef[] = [];
  for (let i = 0; i < TOTAL_STOPS; i++) {
    const dIdx = Math.floor(hash01(`caper-dist:${norm}:${i}`) * DISTRICTS.length) % DISTRICTS.length;
    const dist = DISTRICTS[dIdx] as { id: string; name: string };
    let tIdx = Math.floor(hash01(`caper-tpl:${norm}:${i}`) * STOP_TEMPLATES.length) % STOP_TEMPLATES.length;
    while (usedTitles.has(tIdx)) tIdx = (tIdx + 1) % STOP_TEMPLATES.length;
    usedTitles.add(tIdx);
    const tpl = STOP_TEMPLATES[tIdx];
    const variance = Math.floor(hash01(`caper-var:${norm}:${i}`) * 40);
    stops.push({
      index: i,
      districtId: dist.id,
      districtName: dist.name,
      title: i === TOTAL_STOPS - 1 ? `Finale · ${tpl.title}` : tpl.title,
      flavor: tpl.flavor,
      specialty: tpl.specialty,
      baseReward: 160 + i * 65 + variance,
      baseRisk: Math.min(48, 14 + i * 7 + (variance % 6)),
      heatQuiet: 6 + i * 2,
      heatStandard: 12 + i * 3,
      heatLoud: 22 + i * 4,
    });
  }
  return stops;
}

export function perkDraftForStop(
  seedCode: string,
  stopIndex: number,
  ownedPerks: readonly string[],
  runId = '',
): CaperPerkDef[] {
  const owned = new Set(ownedPerks);
  const pool = CAPER_PERKS.filter((p) => !owned.has(p.id));
  if (pool.length <= 3) return [...pool];
  const scored = pool.map((p) => ({
    perk: p,
    key: caperHmacUnit(`caper-draft:${seedCode}:${runId}:${stopIndex}:${p.id}`),
  }));
  scored.sort((a, b) => a.key - b.key);
  return scored.slice(0, 3).map((x) => x.perk);
}

function serializeRun(row: CaperRunRow | null) {
  if (!row) return null;
  const perks = safeParseArray<string>(row.perks_json);
  const history = safeParseArray<CaperStopHistoryEntry>(row.history_json);
  const draftIds = safeParseArray<string>(row.draft_json);
  const stops = caperStopsForSeed(row.seed_code);
  const stopsCleared = countStopsCleared(history);
  return {
    id: row.id,
    day: Number(row.day),
    seedCode: row.seed_code,
    sharePath: `/caper/${row.seed_code}?ghost=${encodeURIComponent(row.character_name)}`,
    characterName: row.character_name,
    isAgent: Boolean(row.is_agent),
    status: row.status,
    stopIndex: Number(row.stop_index),
    stopsCleared,
    totalStops: TOTAL_STOPS,
    score: Number(row.score),
    heat: Number(row.heat),
    maxHeat: MAX_HEAT,
    nerveLeft: Number(row.nerve_left),
    perks: perks.map((id) => PERK_BY_ID.get(id) || { id, name: id, tag: 'PERK', desc: '' }),
    pendingDraft: draftIds.map((id) => PERK_BY_ID.get(id)).filter((p): p is CaperPerkDef => Boolean(p)),
    currentStop: row.status === 'active' && Number(row.stop_index) < stops.length ? stops[Number(row.stop_index)] : null,
    canCashOut: row.status === 'active' && stopsCleared >= 2 && draftIds.length === 0,
    history,
    ghostTarget: row.ghost_target || null,
    startedAt: new Date(row.started_at).toISOString(),
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
  };
}

async function fetchLeaderboard(db: Queryable, seedCode: string, limit = 12) {
  const rows = (await db.query(
    `SELECT DISTINCT ON (account_id)
            id, character_name, is_agent, status, score, stop_index, heat, perks_json, history_json, finished_at
       FROM daily_caper_runs
      WHERE seed_code = $1 AND status IN ('completed', 'busted')
      ORDER BY account_id, score DESC, finished_at ASC`,
    [seedCode],
  )).rows as Array<{
    id: string;
    character_name: string;
    is_agent: boolean;
    status: string;
    score: number;
    stop_index: number;
    heat: number;
    perks_json: string;
    history_json: string;
    finished_at: string | Date | null;
  }>;

  const sorted = rows
    .map((r) => ({
      runId: r.id,
      name: r.character_name,
      isAgent: Boolean(r.is_agent),
      status: r.status,
      score: Number(r.score),
      stopsCleared: countStopsCleared(safeParseArray<CaperStopHistoryEntry>(r.history_json)),
      heat: Number(r.heat),
      perks: safeParseArray<string>(r.perks_json),
      finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
    }))
    .sort((a, b) => b.score - a.score || (a.finishedAt || '').localeCompare(b.finishedAt || ''));

  return {
    overall: sorted.slice(0, limit),
    topHuman: sorted.find((e) => !e.isAgent) || null,
    topAgent: sorted.find((e) => e.isAgent) || null,
    totalRunners: sorted.length,
  };
}

export const CAPER_MEDAL_PRESTIGE = 3;

export interface CaperMedalThresholds {
  readonly bronze: number;
  readonly silver: number;
  readonly gold: number;
}

export interface CaperMedalStatus {
  tier: 'bronze' | 'silver' | 'gold' | null;
  label: string | null;
  emoji: string;
  nextTier: 'bronze' | 'silver' | 'gold' | null;
  nextScore: number | null;
  pointsToNext: number;
}

export function caperMedalThresholdsOf(stops: readonly CaperStopDef[]): CaperMedalThresholds {
  const baseSum = (stops || []).reduce((sum, s) => sum + Number(s?.baseReward || 0), 0) || 1500;
  const round50 = (v: number) => Math.round(v / 50) * 50;
  const bronze = Math.max(800, round50(baseSum * 0.65));
  const silver = Math.max(bronze + 400, round50(baseSum * 1.05));
  const gold = Math.max(silver + 450, round50(baseSum * 1.45));
  return Object.freeze({ bronze, silver, gold });
}

export function caperMedalOf(score: number, medals: CaperMedalThresholds): CaperMedalStatus {
  const s = Math.max(0, Math.floor(Number(score || 0)));
  if (s >= medals.gold) {
    return { tier: 'gold', label: 'Gold Medal', emoji: '🥇', nextTier: null, nextScore: null, pointsToNext: 0 };
  }
  if (s >= medals.silver) {
    return { tier: 'silver', label: 'Silver Medal', emoji: '🥈', nextTier: 'gold', nextScore: medals.gold, pointsToNext: medals.gold - s };
  }
  if (s >= medals.bronze) {
    return { tier: 'bronze', label: 'Bronze Medal', emoji: '🥉', nextTier: 'silver', nextScore: medals.silver, pointsToNext: medals.silver - s };
  }
  return { tier: null, label: null, emoji: '', nextTier: 'bronze', nextScore: medals.bronze, pointsToNext: Math.max(1, medals.bronze - s) };
}

export async function publicCaperSeedBoard(db: Queryable, rawCode?: unknown, ghostName?: unknown) {
  const today = dayOf();
  const requested = normalizeSeedCode(rawCode);
  const seedCode = requested || dailyCaperSeedOf(today);
  const matchedDay = dayOfRecentSeedCode(seedCode, today);
  const stops = caperStopsForSeed(seedCode);
  const medals = caperMedalThresholdsOf(stops);
  const leaderboard = await fetchLeaderboard(db, seedCode, 15);
  let ghost: {
    name: string;
    isAgent: boolean;
    score: number;
    stopsCleared: number;
    status: string;
    perks: string[];
    history: CaperStopHistoryEntry[];
  } | null = null;
  const targetGhost = typeof ghostName === 'string' ? ghostName.trim() : '';
  const gRow = (targetGhost
    ? await db.query(
      `SELECT character_name, is_agent, score, stop_index, status, perks_json, history_json
         FROM daily_caper_runs
        WHERE seed_code = $1 AND lower(character_name) = lower($2) AND status IN ('completed', 'busted')
        ORDER BY score DESC, finished_at ASC
        LIMIT 1`,
      [seedCode, targetGhost],
    )
    : await db.query(
      `SELECT character_name, is_agent, score, stop_index, status, perks_json, history_json
         FROM daily_caper_runs
        WHERE seed_code = $1 AND status IN ('completed', 'busted') AND score > 0
        ORDER BY score DESC, finished_at ASC
        LIMIT 1`,
      [seedCode],
    )).rows[0] as {
    character_name: string;
    is_agent: boolean;
    score: number;
    stop_index: number;
    status: string;
    perks_json: string;
    history_json: string;
  } | undefined;
  if (gRow) {
    const ghostHistory = safeParseArray<CaperStopHistoryEntry>(gRow.history_json);
    ghost = {
      name: gRow.character_name,
      isAgent: Boolean(gRow.is_agent),
      score: Number(gRow.score),
      stopsCleared: countStopsCleared(ghostHistory),
      status: gRow.status,
      perks: safeParseArray<string>(gRow.perks_json),
      history: ghostHistory,
    };
  }
  const nextResetMs = (today + 1) * 86400_000;
  const refEffects = await activeReferendumEffects(db, today);
  const isSundayUtc = new Date((matchedDay ?? today) * 86400_000).getUTCDay() === 0;
  const doubleDraftActive = Boolean(refEffects.caperDoubleDraft && isSundayUtc);
  return {
    day: matchedDay ?? today,
    isToday: seedCode === dailyCaperSeedOf(today),
    seedCode,
    sharePath: `/caper/${seedCode}`,
    resetsAt: new Date(nextResetMs).toISOString(),
    totalStops: TOTAL_STOPS,
    doubleDraftActive,
    medals,
    stops,
    leaderboard,
    ghost,
  };
}

export async function caperBoard(db: Queryable, ch: CharacterRecord, query: Record<string, unknown> = {}) {
  const today = dayOf();
  const requested = normalizeSeedCode(query.seedCode || query.code);
  const seedCode = requested || dailyCaperSeedOf(today);
  const pub = await publicCaperSeedBoard(db, seedCode, query.ghost);
  const myRuns = (await db.query(
    `SELECT * FROM daily_caper_runs
      WHERE account_id = $1 AND seed_code = $2
      ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, score DESC, started_at DESC
      LIMIT 5`,
    [ch.account_id, seedCode],
  )).rows as CaperRunRow[];
  const activeRun = myRuns.find((r) => r.status === 'active' && String(r.character_id) === String(ch.id)) || null;
  const bestToday = myRuns.filter((r) => r.status !== 'active').sort((a, b) => Number(b.score) - Number(a.score))[0] || null;
  const acctStats = (await db.query(
    `SELECT caper_best_score, caper_runs_completed, caper_streak, caper_last_day
       FROM account_persistent WHERE account_id = $1`,
    [ch.account_id],
  )).rows[0] as {
    caper_best_score?: number;
    caper_runs_completed?: number;
    caper_streak?: number;
    caper_last_day?: number;
  } | undefined;
  const ghostClaimRow = (await db.query(
    `SELECT 1 AS claimed FROM account_daily_claims
      WHERE account_id = $1 AND day = $2 AND scope = 'daily_caper_ghost' AND claim_id = 'beat'
      LIMIT 1`,
    [ch.account_id, today],
  ).catch(() => ({ rows: [] }))).rows[0];

  const myScore = bestToday ? Number(bestToday.score) : (activeRun ? Number(activeRun.score) : null);
  const ghostComparison = pub.ghost && myScore !== null
    ? {
        ghostName: pub.ghost.name,
        ghostScore: pub.ghost.score,
        yourScore: myScore,
        delta: myScore - pub.ghost.score,
        beatGhost: myScore > pub.ghost.score,
      }
    : null;

  const bestSerialized = serializeRun(bestToday);
  const lastHandoff = bestSerialized ? (() => {
    const hSteps = bestSerialized.history || [];
    const lastStop = hSteps.length ? hSteps[hSteps.length - 1] : null;
    const dist = String(lastStop?.districtId || ch.loc || 'docks');
    const distName = districtName(dist);
    const bestCleared = Number(bestSerialized.stopsCleared || 0);
    return {
      district: dist,
      districtName: distName,
      stopsCleared: bestCleared,
      suggestedAction: bestSerialized.status === 'completed' && bestCleared >= 3
        ? {
            label: 'Craft or trade Caper materials in Workshop →',
            tab: 'garage',
            secondaryLabel: `Pull a favored job in ${distName} →`,
            secondaryTab: 'streets',
          }
        : {
            label: `Hit the Streets in ${distName} →`,
            tab: 'streets',
            secondaryLabel: 'Check Black Market →',
            secondaryTab: 'market',
          },
    };
  })() : null;
  const claimedStreakMs = await accountDailyClaims(db, ch.account_id, 0, 'caper_streak_ms').catch(() => new Set<string>());
  const curCaperStreak = Number(acctStats?.caper_streak || 0);
  const streakMilestones = CAPER_STREAK_MILESTONES.map((m) => ({
    days: m.days,
    title: m.title,
    prestige: m.prestige,
    streakFreeze: m.streakFreeze,
    unlocked: claimedStreakMs.has(`d${m.days}`) || curCaperStreak >= m.days,
  }));

  const medalClaimRow = (await db.query(
    `SELECT 1 AS claimed FROM account_daily_claims
      WHERE account_id = $1 AND day = $2 AND scope = 'daily_caper_medal' AND claim_id = 'silver_plus'
      LIMIT 1`,
    [ch.account_id, today],
  ).catch(() => ({ rows: [] }))).rows[0];
  const bestMedal = bestToday ? caperMedalOf(Number(bestToday.score || 0), pub.medals) : null;

  return {
    ...pub,
    activeRun: serializeRun(activeRun),
    bestRunToday: bestSerialized,
    bestMedal,
    medalClaimed: Boolean(medalClaimRow),
    lastHandoff,
    ghostComparison,
    ghostBusterClaimed: Boolean(ghostClaimRow),
    profile: {
      bestScore: Number(acctStats?.caper_best_score || 0),
      runsCompleted: Number(acctStats?.caper_runs_completed || 0),
      streak: curCaperStreak,
      playedToday: Number(acctStats?.caper_last_day || 0) === today,
      streakMilestones,
      nextStreakMilestone: streakMilestones.find((m) => !m.unlocked) || null,
    },
  };
}

export async function startCaperRun(
  ch: CharacterRecord,
  body: Record<string, unknown>,
  client: PoolClientLike,
  h: ActionContext,
) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No running the Daily Caper from lockup.',
      hosp: "You're laid up under the Doc's care — recover before running a Caper.",
      safe: 'Surface from the safehouse before starting a Daily Caper.',
      witpro: 'No running the Daily Caper under witness protection.',
    },
  });
  const today = dayOf();
  const requested = normalizeSeedCode(body.seedCode || body.code);
  let seedCode = dailyCaperSeedOf(today);
  let runDay = today;
  if (requested) {
    const matched = dayOfRecentSeedCode(requested, today);
    if (matched !== null) {
      seedCode = requested;
      runDay = matched;
    } else {
      const existingSeed = (await client.query(
        'SELECT day FROM daily_caper_runs WHERE seed_code=$1 LIMIT 1',
        [requested],
      )).rows[0] as { day?: number } | undefined;
      if (!existingSeed) {
        throw new GameError('bad_caper_seed', 'Unknown caper seed code. Play today’s live seed or a shared 6-character code.');
      }
      seedCode = requested;
      runDay = Number(existingSeed.day || today);
    }
  }

  const active = (await client.query(
    `SELECT * FROM daily_caper_runs WHERE account_id=$1 AND character_id=$2 AND seed_code=$3 AND status='active' LIMIT 1 FOR UPDATE`,
    [ch.account_id, ch.id, seedCode],
  )).rows[0] as CaperRunRow | undefined;
  if (active) {
    return { ok: true, resumed: true, run: serializeRun(active) };
  }

  const dayStart = new Date(today * 86_400_000);
  const attemptsToday = Number((await client.query(
    'SELECT COUNT(*) n FROM daily_caper_runs WHERE account_id=$1 AND started_at >= $2',
    [ch.account_id, dayStart],
  )).rows[0]?.n || 0);
  if (attemptsToday >= 5) {
    throw new GameError('caper_limit', 'Five caper runs per day — save your nerve for tomorrow’s seed.');
  }

  const ghostTarget = typeof body.ghost === 'string' && body.ghost.trim()
    ? body.ghost.trim().slice(0, 32)
    : null;

  const id = crypto.randomUUID();
  await client.query(
    `INSERT INTO daily_caper_runs
       (id, day, seed_code, account_id, character_id, character_name, is_agent, status, stop_index, score, heat, nerve_left, perks_json, history_json, draft_json, ghost_target)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'active',0,0,0,$8,'[]','[]','[]',$9)`,
    [id, runDay, seedCode, ch.account_id, ch.id, ch.name, Boolean(h.acct?.agent_flag), STARTING_NERVE, ghostTarget],
  );
  await h.track(client, ch.account_id, 'caper_start', { seedCode, isAgent: Boolean(h.acct?.agent_flag) });
  const row = (await client.query('SELECT * FROM daily_caper_runs WHERE id=$1', [id])).rows[0] as CaperRunRow;
  return { ok: true, resumed: false, run: serializeRun(row) };
}

async function finalizeRun(
  ch: CharacterRecord,
  row: CaperRunRow,
  finalStatus: 'completed' | 'busted',
  finalScore: number,
  client: PoolClientLike,
  h: ActionContext,
) {
  const today = dayOf();
  const isTodaySeed = String(row.seed_code) === dailyCaperSeedOf(today);
  await client.query(
    `UPDATE daily_caper_runs
        SET status=$2, score=$3, draft_json='[]', finished_at=now()
      WHERE id=$1`,
    [row.id, finalStatus, finalScore],
  );
  row.status = finalStatus;
  row.score = finalScore;
  row.draft_json = '[]';
  row.finished_at = new Date();

  const acctRow = (await client.query(
    `SELECT caper_best_score, caper_runs_completed, caper_streak, caper_last_day
       FROM account_persistent WHERE account_id=$1 FOR UPDATE`,
    [ch.account_id],
  )).rows[0] as {
    caper_best_score?: number;
    caper_runs_completed?: number;
    caper_streak?: number;
    caper_last_day?: number;
  } | undefined;

  const history = safeParseArray<CaperStopHistoryEntry>(row.history_json);
  const stopsCleared = countStopsCleared(history);
  const prevBest = Number(acctRow?.caper_best_score || 0);
  const newBest = isTodaySeed ? Math.max(prevBest, finalScore) : prevBest;
  const lastDay = Number(acctRow?.caper_last_day || 0);
  const prevStreak = Number(acctRow?.caper_streak || 0);
  const qualifiesForDaily = isTodaySeed && finalScore > 0 && stopsCleared > 0;
  const nextStreak = qualifiesForDaily
    ? (lastDay === today
        ? Math.max(1, prevStreak)
        : (lastDay === today - 1 ? prevStreak + 1 : 1))
    : prevStreak;
  const nextLastDay = qualifiesForDaily ? today : lastDay;

  if (isTodaySeed) {
    const completedDelta = finalStatus === 'completed' ? 1 : 0;
    await client.query(
      `UPDATE account_persistent
          SET caper_best_score=$2,
              caper_runs_completed=caper_runs_completed + $5,
              caper_streak=$3,
              caper_last_day=$4
        WHERE account_id=$1`,
      [ch.account_id, newBest, nextStreak, nextLastDay, completedDelta],
    );
  }

  // Bounded once-per-day respect + city handoff rewards + Ghost-Buster & Caper Streak prestige bonuses (zero cash, zero $OMR — §10.4 neutral).
  let respectGained = 0;
  let ghostBusterPrestige = 0;
  let medalPrestige = 0;
  let beatGhostName: string | null = null;
  let caperStreakMilestone: { days: number; title: string; prestige: number; streakFreeze: number } | null = null;
  const runMedal = caperMedalOf(finalScore, caperMedalThresholdsOf(caperStopsForSeed(row.seed_code)));
  let masteryTrack: 'larceny' | 'scores' | 'muscle' | null = null;
  const materialsDropped: Array<{ templateId: string; title: string; qty: number }> = [];
  let tacticalFavorAdded = 0;
  let hotLootPityAdded = 0;
  const lastStop = history.length ? history[history.length - 1] : null;
  const handoffDistrict = String(lastStop?.districtId || ch.loc || 'docks');
  const handoffDistrictName = districtName(handoffDistrict);
  const playCounts = { quiet: 0, standard: 0, loud: 0 };
  for (const hStep of history) {
    if (hStep.play === 'quiet') playCounts.quiet++;
    else if (hStep.play === 'loud') playCounts.loud++;
    else playCounts.standard++;
  }
  const dominantPlay: CaperPlay = playCounts.quiet > playCounts.standard && playCounts.quiet >= playCounts.loud
    ? 'quiet'
    : (playCounts.loud > playCounts.standard && playCounts.loud > playCounts.quiet ? 'loud' : 'standard');
  const chosenTrack: 'larceny' | 'scores' | 'muscle' = dominantPlay === 'quiet'
    ? 'larceny'
    : (dominantPlay === 'loud' ? 'muscle' : 'scores');
  if (qualifiesForDaily) {
    const claimed = await takeAccountDailyClaim(client, String(ch.account_id), today, 'daily_caper', 'finish');
    if (claimed) {
      const fullRouteBonus = finalStatus === 'completed' && Number(row.stop_index || 0) >= TOTAL_STOPS ? 7 : 0;
      const baseRep = Math.min(45, Math.max(15, 15 + stopsCleared * 6 + fullRouteBonus));
      respectGained = gainRespect(h, ch, baseRep);
      masteryTrack = chosenTrack;
      await client.query('SAVEPOINT caper_mastery');
      try {
        await bumpMastery(client, h, ch, chosenTrack, 'caper');
        await client.query('RELEASE SAVEPOINT caper_mastery');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT caper_mastery').catch(() => {});
      }
    }

    // City Handoff (completed run with 3+ actual stops cleared): gated on its own 'handoff' daily claim
    // so an earlier busted attempt never burns the day's crafting materials, Hot Loot pity, or tactical favor.
    if (finalStatus === 'completed' && stopsCleared >= 3 && ch.account_id) {
      const handoffClaimed = await takeAccountDailyClaim(client, String(ch.account_id), today, 'daily_caper', 'handoff');
      if (handoffClaimed) {
        const matSpec = dominantPlay === 'quiet'
          ? { templateId: 'mat:wire', title: 'Copper Wire' }
          : (dominantPlay === 'loud'
            ? { templateId: 'material:salvaged_steel', title: 'Salvaged Steel' }
            : { templateId: 'mat:salvage_parts', title: 'Salvage Parts' });
        await grantMaterial(client, { scope: 'account', id: String(ch.account_id) }, matSpec.templateId, 1);
        materialsDropped.push({ templateId: matSpec.templateId, title: matSpec.title, qty: 1 });

        const cleanSweep = stopsCleared >= TOTAL_STOPS && history.length >= TOTAL_STOPS && history.every((e) => e.outcome === 'clean');
        if (cleanSweep) {
          const sweepMat = dominantPlay === 'quiet'
            ? { templateId: 'mat:salvage_parts', title: 'Salvage Parts' }
            : { templateId: 'mat:wire', title: 'Copper Wire' };
          await grantMaterial(client, { scope: 'account', id: String(ch.account_id) }, sweepMat.templateId, 1);
          materialsDropped.push({ templateId: sweepMat.templateId, title: sweepMat.title, qty: 1 });
        }

        const pityDelta = cleanSweep ? 2 : 1;
        await client.query('SAVEPOINT caper_pity');
        try {
          await addHotLootPity(client, ch.id, pityDelta, h.owned);
          await client.query('RELEASE SAVEPOINT caper_pity');
          hotLootPityAdded = pityDelta;
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT caper_pity').catch(() => {});
        }

        await client.query('SAVEPOINT caper_tactical');
        try {
          await client.query(
            `INSERT INTO character_tactical_state (actor_id, favor_jobs_left, favor_bonus, favor_max_lvl)
             VALUES ($1, 1, $2, NULL)
             ON CONFLICT (actor_id) DO UPDATE
               SET favor_jobs_left = LEAST(3, COALESCE(character_tactical_state.favor_jobs_left, 0) + 1),
                   favor_bonus = GREATEST(COALESCE(character_tactical_state.favor_bonus, 0), $2)`,
            [String(ch.id), CRIME_FAVOR.BONUS],
          );
          await client.query('RELEASE SAVEPOINT caper_tactical');
          tacticalFavorAdded = 1;
          if (h.owned?.tactical) {
            h.owned.tactical.favorJobsLeft = Math.min(3, Math.max(0, Number(h.owned.tactical.favorJobsLeft || 0)) + 1);
            h.owned.tactical.favorBonus = Math.max(Number(h.owned.tactical.favorBonus || 0), CRIME_FAVOR.BONUS);
          }
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT caper_tactical').catch(() => {});
        }
      }
    }
    const rivalGhost = (await client.query(
      `SELECT character_name, score
         FROM daily_caper_runs
        WHERE seed_code=$1 AND account_id<>$2 AND status IN ('completed', 'busted') AND score > 0
        ORDER BY score DESC, finished_at ASC
        LIMIT 1`,
      [row.seed_code, ch.account_id],
    )).rows[0] as { character_name?: string; score?: number } | undefined;
    if (rivalGhost && finalScore > Number(rivalGhost.score || 0)) {
      const ghostClaim = await takeAccountDailyClaim(client, String(ch.account_id), today, 'daily_caper_ghost', 'beat');
      if (ghostClaim) {
        ghostBusterPrestige = 5;
        beatGhostName = String(rivalGhost.character_name || 'Ghost');
        await client.query(
          'UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + $2 WHERE account_id=$1',
          [ch.account_id, ghostBusterPrestige],
        );
        if (h.acct) h.acct.prestige = Number(h.acct.prestige || 0) + ghostBusterPrestige;
      }
    }
    if (runMedal.tier === 'silver' || runMedal.tier === 'gold') {
      const medalClaim = await takeAccountDailyClaim(client, String(ch.account_id), today, 'daily_caper_medal', 'silver_plus');
      if (medalClaim) {
        medalPrestige = CAPER_MEDAL_PRESTIGE;
        await client.query(
          'UPDATE account_persistent SET prestige = COALESCE(prestige, 0) + $2 WHERE account_id=$1',
          [ch.account_id, medalPrestige],
        );
        if (h.acct) h.acct.prestige = Number(h.acct.prestige || 0) + medalPrestige;
      }
    }
    for (const m of CAPER_STREAK_MILESTONES) {
      if (nextStreak < m.days) continue;
      const msClaim = await takeAccountDailyClaim(client, String(ch.account_id), 0, 'caper_streak_ms', `d${m.days}`);
      if (!msClaim) continue;
      await client.query(
        `UPDATE account_persistent
            SET prestige = COALESCE(prestige, 0) + $2,
                streak_freezes = LEAST($3, COALESCE(streak_freezes, 0) + $4)
          WHERE account_id=$1`,
        [ch.account_id, m.prestige, STREAK.FREEZE_MAX, m.streakFreeze],
      );
      if (h.acct) {
        h.acct.prestige = Number(h.acct.prestige || 0) + m.prestige;
        if (m.streakFreeze > 0) {
          h.acct.streak_freezes = Math.min(STREAK.FREEZE_MAX, Number(h.acct.streak_freezes || 0) + m.streakFreeze);
        }
      }
      caperStreakMilestone = { days: m.days, title: m.title, prestige: m.prestige, streakFreeze: m.streakFreeze };
    }
  }
  const handoff = {
    district: handoffDistrict,
    districtName: handoffDistrictName,
    dominantPlay,
    masteryTrack,
    materialsDropped,
    tacticalFavorAdded,
    hotLootPityAdded,
    suggestedAction: materialsDropped.length
      ? {
          label: `Take ${materialsDropped[0].title} to Workshop →`,
          tab: 'garage',
          secondaryLabel: `Pull a favored job in ${handoffDistrictName} →`,
          secondaryTab: 'streets',
        }
      : {
          label: `Hit the Streets in ${handoffDistrictName} →`,
          tab: 'streets',
          secondaryLabel: 'Check Black Market →',
          secondaryTab: 'market',
        },
  };
  await h.track(client, ch.account_id, 'caper_finish', {
    seedCode: row.seed_code,
    status: finalStatus,
    score: finalScore,
    stops: stopsCleared,
    ...(masteryTrack ? { masteryTrack } : {}),
    ...(materialsDropped.length ? { materialsDropped: materialsDropped.map((m) => m.templateId) } : {}),
    ...(ghostBusterPrestige > 0 ? { ghostBusterPrestige, beatGhostName } : {}),
    ...(caperStreakMilestone ? { caperStreakMilestone: caperStreakMilestone.days } : {}),
  });
  return {
    respectGained,
    ghostBusterPrestige,
    medalPrestige,
    medal: runMedal,
    beatGhostName,
    ...(caperStreakMilestone ? { caperStreakMilestone } : {}),
    personalBest: newBest,
    isNewBest: isTodaySeed && finalScore > prevBest,
    caperStreak: nextStreak,
    practiceReplay: !isTodaySeed,
    handoff,
  };
}

export async function playCaperStop(
  ch: CharacterRecord,
  body: Record<string, unknown>,
  client: PoolClientLike,
  h: ActionContext,
) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No running the Daily Caper from lockup.',
      hosp: "You're laid up under the Doc's care — recover before playing a Caper stop.",
      safe: 'Surface from the safehouse before playing a Daily Caper stop.',
      witpro: 'No running the Daily Caper under witness protection.',
    },
  });
  const playRaw = String(body.play || body.approach || 'standard').trim().toLowerCase();
  if (playRaw !== 'quiet' && playRaw !== 'standard' && playRaw !== 'loud') {
    throw new GameError('bad_play', "Choose a caper play: 'quiet', 'standard', or 'loud'.");
  }
  const play: CaperPlay = playRaw;

  const runId = typeof body.runId === 'string' && body.runId.trim() ? body.runId.trim() : null;
  const row = (runId
    ? await client.query(`SELECT * FROM daily_caper_runs WHERE id=$1 AND account_id=$2 AND character_id=$3 FOR UPDATE`, [runId, ch.account_id, ch.id])
    : await client.query(
        `SELECT * FROM daily_caper_runs WHERE account_id=$1 AND character_id=$2 AND status='active' ORDER BY started_at DESC LIMIT 1 FOR UPDATE`,
        [ch.account_id, ch.id],
      )).rows[0] as CaperRunRow | undefined;

  if (!row || row.status !== 'active') {
    throw new GameError('no_caper', 'No active Daily Caper run. Start today’s seed first.');
  }
  const pendingDraft = safeParseArray<string>(row.draft_json);
  if (pendingDraft.length > 0) {
    throw new GameError('draft_pending', 'Pick one of your 3 drafted perks before moving to the next stop.');
  }

  const stops = caperStopsForSeed(row.seed_code);
  const stopIdx = Number(row.stop_index);
  if (stopIdx >= stops.length) {
    throw new GameError('caper_done', 'All stops on this caper are already resolved.');
  }
  const stop = stops[stopIdx];
  const perks = safeParseArray<string>(row.perks_json);
  const perkSet = new Set(perks);
  const history = safeParseArray<CaperStopHistoryEntry>(row.history_json);

  // Check single-use perks (second_wind safe guard & double_down active on first stop after picking)
  const usedSafe = history.some((entry) => entry.note.includes('Second Wind'));
  const hasSecondWindSafe = perkSet.has('second_wind') && !usedSafe;
  const usedDouble = history.some((entry) => entry.note.includes('Double Down'));
  const hasDoubleDown = perkSet.has('double_down') && !usedDouble;

  let cleanStreak = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].outcome === 'clean') cleanStreak++;
    else break;
  }

  const curHeat = Number(row.heat);
  const curNerve = Number(row.nerve_left);

  // Calculate odds & multipliers
  const refEffects = await activeReferendumEffects(client, Number(row.day || dayOf()));
  const isSundayFinale = stopIdx === TOTAL_STOPS - 1
    && refEffects.caperDoubleDraft
    && new Date(Number(row.day || dayOf()) * 86400_000).getUTCDay() === 0
    && play === 'loud';
  let risk = stop.baseRisk;
  if (play === 'quiet') risk -= 14;
  if (play === 'loud') risk += 12;
  if (isSundayFinale) risk += 10;
  if (curHeat >= 60) risk += Math.floor((curHeat - 50) / 5);
  if (play === 'loud' && perkSet.has('loaded_dice')) risk -= 18;
  if (play === 'standard' && perkSet.has('press_pass')) risk -= 15;
  if (perkSet.has('inside_ledger')) risk -= 8;
  if (hasDoubleDown) risk += 14;
  const successProb = hasSecondWindSafe ? 1 : Math.max(0.20, Math.min(0.95, 1 - risk / 100));

  const roll = caperSecureRoll();
  await h.rngLog(client, ch.id, `caper:${row.seed_code}:stop${stopIdx + 1}`, Math.round(roll * 1e4) / 1e4,
    `${play} p=${successProb.toFixed(2)}`);

  const succeeded = roll < successProb;
  let scoreMult = play === 'quiet' ? 0.85 : play === 'loud' ? 1.55 : 1.05;
  if (isSundayFinale) scoreMult *= 1.35;
  if (play === 'loud' && perkSet.has('loaded_dice')) scoreMult *= 1.22;
  if (play === 'quiet' && perkSet.has('ghost_key')) scoreMult *= 1.35;
  if (perkSet.has('arson_bonus')) scoreMult *= 1 + Math.floor(curHeat / 10) * 0.08;
  if (perkSet.has('cold_getaway') && cleanStreak >= 1) scoreMult *= 1 + Math.min(4, cleanStreak) * 0.18;
  if (hasDoubleDown) scoreMult *= 2.0;
  if (stopIdx === TOTAL_STOPS - 1 && perkSet.has('all_in_climax')) scoreMult *= 1.85;

  let flatBonus = 0;
  if (perkSet.has('silent_partner') && (stop.specialty === 'guile' || stop.specialty === 'stealth')) flatBonus += 140;
  if (stopIdx === TOTAL_STOPS - 1 && perkSet.has('all_in_climax') && curHeat >= 50) flatBonus += 160;

  let baseHeatGain = play === 'quiet' ? stop.heatQuiet : play === 'loud' ? stop.heatLoud : stop.heatStandard;
  if (play === 'quiet' && perkSet.has('ghost_key')) baseHeatGain = 0;
  if (perkSet.has('bribed_beat_cop')) baseHeatGain = Math.round(baseHeatGain * 0.70);

  let pointsDelta = 0;
  let heatDelta = baseHeatGain;
  let nerveAfter = curNerve;
  let outcome: 'clean' | 'salvaged' | 'missed' = 'clean';
  const notes: string[] = [];
  if (hasSecondWindSafe) notes.push('Second Wind locked it clean');
  if (hasDoubleDown) notes.push('Double Down active');

  if (succeeded) {
    pointsDelta = Math.round(stop.baseReward * scoreMult) + flatBonus;
    if (play === 'standard' && perkSet.has('press_pass')) {
      heatDelta -= 10;
      notes.push('Press Credentials cooled the room');
    }
    cleanStreak += 1;
  } else {
    nerveAfter = Math.max(0, curNerve - 1);
    heatDelta += 10;
    cleanStreak = 0;
    if (perkSet.has('marked_deck')) {
      outcome = 'salvaged';
      pointsDelta = Math.round(stop.baseReward * scoreMult * 0.60);
      notes.push('Marked Deck salvaged 60% of the take');
    } else {
      outcome = 'missed';
      notes.push('Alarm tripped — lost 1 Nerve');
    }
  }

  const heatAfter = Math.max(0, Math.min(MAX_HEAT, curHeat + heatDelta));
  const nextStopIdx = stopIdx + 1;
  let nextScore = Number(row.score) + pointsDelta;

  const entry: CaperStopHistoryEntry = {
    stopIndex: stopIdx,
    title: stop.title,
    districtId: stop.districtId,
    play,
    outcome,
    pointsDelta,
    heatDelta: heatAfter - curHeat,
    heatAfter,
    nerveAfter,
    streakAfter: cleanStreak,
    note: notes.join(' · ') || (succeeded ? 'Clean pull' : 'Tripped the wire'),
  };
  history.push(entry);

  const busted = nerveAfter <= 0 || heatAfter >= MAX_HEAT;
  const finishedAll = !busted && nextStopIdx >= TOTAL_STOPS;

  let summary: { respectGained: number; personalBest: number; isNewBest: boolean; caperStreak: number } | null = null;
  let nextDraftIds: string[] = [];

  if (busted) {
    nextScore = Math.floor(nextScore * 0.5);
  } else if (finishedAll) {
    const cleanRun = history.every((e) => e.outcome === 'clean');
    if (cleanRun) nextScore += 180;
  } else if (outcome !== 'missed') {
    nextDraftIds = perkDraftForStop(row.seed_code, nextStopIdx, perks, row.id).map((p) => p.id);
  }

  await client.query(
    `UPDATE daily_caper_runs
        SET stop_index=$2, score=$3, heat=$4, nerve_left=$5, history_json=$6, draft_json=$7
      WHERE id=$1`,
    [row.id, nextStopIdx, nextScore, heatAfter, nerveAfter, JSON.stringify(history), JSON.stringify(nextDraftIds)],
  );
  row.stop_index = nextStopIdx;
  row.score = nextScore;
  row.heat = heatAfter;
  row.nerve_left = nerveAfter;
  row.history_json = JSON.stringify(history);
  row.draft_json = JSON.stringify(nextDraftIds);

  if (busted || finishedAll) {
    summary = await finalizeRun(ch, row, busted ? 'busted' : 'completed', nextScore, client, h);
  }

  return {
    ok: true,
    step: entry,
    run: serializeRun(row),
    ...(summary ? { summary } : {}),
  };
}

export async function pickCaperPerk(
  ch: CharacterRecord,
  body: Record<string, unknown>,
  client: PoolClientLike,
) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No drafting Caper perks from lockup.',
      hosp: "You're laid up under the Doc's care — recover before drafting Caper perks.",
      safe: 'Surface from the safehouse before drafting Caper perks.',
      witpro: 'No drafting Caper perks under witness protection.',
    },
  });
  const perkId = String(body.perkId || '').trim();
  const runId = typeof body.runId === 'string' && body.runId.trim() ? body.runId.trim() : null;
  const row = (runId
    ? await client.query(`SELECT * FROM daily_caper_runs WHERE id=$1 AND account_id=$2 AND character_id=$3 FOR UPDATE`, [runId, ch.account_id, ch.id])
    : await client.query(
        `SELECT * FROM daily_caper_runs WHERE account_id=$1 AND character_id=$2 AND status='active' ORDER BY started_at DESC LIMIT 1 FOR UPDATE`,
        [ch.account_id, ch.id],
      )).rows[0] as CaperRunRow | undefined;

  if (!row || row.status !== 'active') {
    throw new GameError('no_caper', 'No active Daily Caper run.');
  }
  const draft = safeParseArray<string>(row.draft_json);
  if (!draft.length) {
    throw new GameError('no_draft', 'No perk draft is open right now.');
  }
  if (!draft.includes(perkId)) {
    throw new GameError('bad_perk', 'Pick one of the three drafted perks offered on this stop.');
  }

  const perks = safeParseArray<string>(row.perks_json);
  perks.push(perkId);
  let score = Number(row.score);
  let heat = Number(row.heat);
  let nerveLeft = Number(row.nerve_left);

  if (perkId === 'bribed_beat_cop') heat = Math.max(0, heat - 28);
  if (perkId === 'second_wind') nerveLeft = Math.min(4, nerveLeft + 1);
  if (perkId === 'inside_ledger') score += 130;

  await client.query(
    `UPDATE daily_caper_runs
        SET perks_json=$2, draft_json='[]', score=$3, heat=$4, nerve_left=$5
      WHERE id=$1`,
    [row.id, JSON.stringify(perks), score, heat, nerveLeft],
  );
  row.perks_json = JSON.stringify(perks);
  row.draft_json = '[]';
  row.score = score;
  row.heat = heat;
  row.nerve_left = nerveLeft;

  return { ok: true, picked: PERK_BY_ID.get(perkId), run: serializeRun(row) };
}

export async function cashOutCaper(
  ch: CharacterRecord,
  body: Record<string, unknown>,
  client: PoolClientLike,
  h: ActionContext,
) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No cashing out a Daily Caper from lockup.',
      hosp: "You're laid up under the Doc's care — recover before cashing out.",
      safe: 'Surface from the safehouse before cashing out a Daily Caper.',
      witpro: 'No cashing out a Daily Caper under witness protection.',
    },
  });
  const runId = typeof body.runId === 'string' && body.runId.trim() ? body.runId.trim() : null;
  const row = (runId
    ? await client.query(`SELECT * FROM daily_caper_runs WHERE id=$1 AND account_id=$2 AND character_id=$3 FOR UPDATE`, [runId, ch.account_id, ch.id])
    : await client.query(
        `SELECT * FROM daily_caper_runs WHERE account_id=$1 AND character_id=$2 AND status='active' ORDER BY started_at DESC LIMIT 1 FOR UPDATE`,
        [ch.account_id, ch.id],
      )).rows[0] as CaperRunRow | undefined;

  if (!row || row.status !== 'active') {
    throw new GameError('no_caper', 'No active Daily Caper run.');
  }
  const pendingDraft = safeParseArray<string>(row.draft_json);
  if (pendingDraft.length > 0) {
    throw new GameError('draft_pending', 'Pick one of your 3 drafted perks before cashing out.');
  }
  const history = safeParseArray<CaperStopHistoryEntry>(row.history_json);
  if (countStopsCleared(history) < 2) {
    throw new GameError('too_early', 'Clear at least 2 stops before walking away with the score.');
  }
  const summary = await finalizeRun(ch, row, 'completed', Number(row.score), client, h);
  return { ok: true, caperCashedOut: true, run: serializeRun(row), summary };
}
