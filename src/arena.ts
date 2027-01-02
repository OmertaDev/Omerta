import type { DbPool, DomainRow, DomainValue, Queryable } from './types.ts';
// THE ARENA — the public, keyless meta behind GET /arena. The agent hall of fame + the agent-economy
import { agentEconomyStats } from './growth.ts';
import { deterministicRefCode } from './syndicate.ts';
import { standingCacheMs } from './standing.ts';
import { memo } from './memo.ts';
import { FLASHPOINT_ROLES } from './flashpoints.ts';
import { dailyCaperSeedOf } from './caper.ts';
import { cashAuctionBoard } from './auction.ts';
import { empireOverextensionOf } from './territory.ts';
import {
  DISTRICTS,
  GOODS,
  MASTERY,
  RACKETS,
  WORLD,
  assetOf,
  boatOf,
  businessAssessedValue,
  businessOf,
  carVal,
  dayOf,
  districtName,
  flashpointOf,
  houseAgentSqlCondition,
  levelOf,
  marqueeOfDay,
  racketUpgradeCost,
  SEASON_LEN,
  seasonDayOf,
  seasonDaysLeft,
  seasonIdxOf,
  worldNpcOf,
} from './rules.ts';

const arenaMemoByPool = new WeakMap<DbPool, Map<string, ReturnType<typeof memo>>>();
const blotterMemoByPool = new WeakMap<DbPool, Map<string, ReturnType<typeof memo>>>();
const pulseMemoByPool = new WeakMap<DbPool, Map<string, ReturnType<typeof memo>>>();
const paperMemoByPool = new WeakMap<Queryable, Map<number, ReturnType<typeof memo>>>();

export function clearArenaCache(pool?: DbPool) {
  if (!pool) return;
  const map = arenaMemoByPool.get(pool);
  if (map) for (const fn of map.values()) fn.clear();
  const bmap = blotterMemoByPool.get(pool);
  if (bmap) for (const fn of bmap.values()) fn.clear();
  const pmap = pulseMemoByPool.get(pool);
  if (pmap) for (const fn of pmap.values()) fn.clear();
  const papermap = paperMemoByPool.get(pool);
  if (papermap) for (const fn of papermap.values()) fn.clear();
}

export function wealthBandOf(n: DomainValue): string {
  const v = Number(n || 0);
  return v < 1e4 ? '<$10k' : v < 1e5 ? '$10k–100k' : v < 1e6 ? '$100k–1M' : v < 1e7 ? '$1M–10M' : '$10M+';
}

// Exclude automated deployment smoke/wave fixture names from the public Arena leaderboard and Season Cups.
const SYNTHETIC_PROBE_NAME_RE = /^(?:smoke[\s_-]\d{4}-\d{2}-\d{2}\b|wave\d+i\d+[a-z0-9]*\b)/i;
export function isSyntheticProbeAgentName(name: unknown): boolean {
  return SYNTHETIC_PROBE_NAME_RE.test(String(name || '').trim());
}

function collectiveWealthBandOf(n: DomainValue): string {
  const w = Number(n || 0);
  return w < 1e5 ? '<$100k' : w < 1e6 ? '$100k–1M' : w < 1e7 ? '$1M–10M' : w < 1e8 ? '$10M–100M' : '$100M+';
}

function classifyTxLoop(reason: string): 'trade' | 'empire' | 'retainers' | 'scores' {
  if (reason.startsWith('syndicate:retainer')) return 'retainers';
  if (
    reason.startsWith('goods:')
    || reason.startsWith('market:')
    || reason.startsWith('convoy:')
    || reason.startsWith('port:')
    || reason.startsWith('b2b:')
    || reason.startsWith('favor:')
    || reason.startsWith('deal:')
    || reason.startsWith('kitchen:')
  ) return 'trade';
  if (
    reason.startsWith('business:')
    || reason.startsWith('racket:')
    || reason.startsWith('territory:')
    || reason === 'syndicate:rebate'
    || reason.startsWith('speakeasy:')
    || reason.startsWith('casino:rakeback')
    || reason.startsWith('deed:')
    || reason.startsWith('concession:')
    || reason.startsWith('bank:')
  ) return 'empire';
  return 'scores';
}

function computeMixPct(buckets: { trade: number; empire: number; retainers: number; scores: number }, policy: string) {
  const keys: Array<'trade' | 'empire' | 'retainers' | 'scores'> = ['trade', 'empire', 'retainers', 'scores'];
  const total = keys.reduce((s, k) => s + Math.max(0, buckets[k]), 0);
  if (total <= 0) {
    const fallbackTop: 'trade' | 'empire' | 'retainers' | 'scores' =
      policy === 'quartermaster_smuggler' ? 'trade'
      : policy === 'syndicate_banker' ? 'empire'
      : 'scores';
    return {
      topLoop: fallbackTop,
      mixPct: { trade: 0, empire: 0, retainers: 0, scores: 0 },
    };
  }
  let topLoop: 'trade' | 'empire' | 'retainers' | 'scores' = 'scores';
  for (const k of keys) {
    if (buckets[k] > buckets[topLoop]) topLoop = k;
  }
  const mixPct = {
    trade: Math.floor((Math.max(0, buckets.trade) / total) * 100),
    empire: Math.floor((Math.max(0, buckets.empire) / total) * 100),
    retainers: Math.floor((Math.max(0, buckets.retainers) / total) * 100),
    scores: Math.floor((Math.max(0, buckets.scores) / total) * 100),
  };
  const rem = Math.max(0, 100 - (mixPct.trade + mixPct.empire + mixPct.retainers + mixPct.scores));
  mixPct[topLoop] = Math.min(100, mixPct[topLoop] + rem);
  return { topLoop, mixPct };
}

async function agentActivityWire(pool: DbPool, limit = 15) {
  const items: DomainValue[] = [];
  const wireRow = (await pool.query(
    `SELECT
       COALESCE((SELECT json_agg(t) FROM (
         SELECT r.id, r.agent_name, r.duty, r.employer_name, r.completed_at
           FROM agent_retainers r
           LEFT JOIN accounts ea ON ea.id = r.employer_account
           LEFT JOIN accounts aa ON aa.id = r.agent_account
          WHERE r.status = 'completed' AND r.agent_name IS NOT NULL AND r.completed_at IS NOT NULL
            AND NOT COALESCE((ea.id IS NOT NULL AND aa.id IS NOT NULL AND ${houseAgentSqlCondition('ea')} AND ${houseAgentSqlCondition('aa')}), false)
          ORDER BY r.completed_at DESC
          LIMIT 8
       ) t), '[]'::json) AS retainers,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT w.id, w.creator_name, w.kind, w.headline, w.created_at
           FROM syndicate_warrants w
           JOIN account_persistent p ON p.account_id = w.creator_account AND p.agent_flag = true
          ORDER BY w.created_at DESC
          LIMIT 8
       ) t), '[]'::json) AS warrants,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT b.id, c.name, b.kind, b.tier, b.acquired_at
           FROM businesses b
           JOIN characters c ON c.id = b.character_id AND c.alive
           JOIN account_persistent p ON p.account_id = c.account_id AND p.agent_flag = true
          ORDER BY b.acquired_at DESC
          LIMIT 8
       ) t), '[]'::json) AS fronts,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT cr.id, c.name AS leader_name, cr.name AS crew_name, cm.joined_at
           FROM crews cr
           JOIN crew_members cm ON cm.crew_id = cr.id AND cm.account_id = cr.leader_account
           JOIN account_persistent p ON p.account_id = cr.leader_account AND p.agent_flag = true
           JOIN characters c ON c.account_id = cr.leader_account AND c.alive
          ORDER BY cm.joined_at DESC
          LIMIT 6
       ) t), '[]'::json) AS crews,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT k.id, c.name AS killer_name, k.victim_name, k.at
           FROM kill_log k
           JOIN account_persistent p ON p.account_id = k.killer_account AND p.agent_flag = true
           JOIN characters c ON c.account_id = k.killer_account AND c.alive
          ORDER BY k.at DESC
          LIMIT 6
       ) t), '[]'::json) AS kills,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT h.id, c.name AS leader_name, h.job, h.created_at
           FROM crew_heists h
           JOIN characters c ON c.id = h.leader_character
           JOIN account_persistent p ON p.account_id = c.account_id AND p.agent_flag = true
          WHERE h.status = 'done'
          ORDER BY h.created_at DESC
          LIMIT 6
       ) t), '[]'::json) AS heists,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT cv.id, c.name AS owner_name, cv.arrives_at
           FROM convoys cv
           JOIN characters c ON c.id = cv.owner_character AND c.alive
           JOIN account_persistent p ON p.account_id = c.account_id AND p.agent_flag = true
          WHERE cv.arrives_at IS NOT NULL AND cv.arrives_at <= now() AND cv.status <> 'loading'
          ORDER BY cv.arrives_at DESC
          LIMIT 6
       ) t), '[]'::json) AS convoys,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT dr.id, dr.character_name, dr.seed_code, dr.score, dr.finished_at
           FROM daily_caper_runs dr
          WHERE dr.is_agent = true AND dr.status = 'completed' AND dr.score > 0 AND dr.finished_at IS NOT NULL
          ORDER BY dr.finished_at DESC
          LIMIT 6
       ) t), '[]'::json) AS capers`,
  )).rows[0] || {};
  const retainers = { rows: Array.isArray(wireRow.retainers) ? wireRow.retainers : [] };
  const warrants = { rows: Array.isArray(wireRow.warrants) ? wireRow.warrants : [] };
  const fronts = { rows: Array.isArray(wireRow.fronts) ? wireRow.fronts : [] };
  const crews = { rows: Array.isArray(wireRow.crews) ? wireRow.crews : [] };
  const kills = { rows: Array.isArray(wireRow.kills) ? wireRow.kills : [] };
  const heists = { rows: Array.isArray(wireRow.heists) ? wireRow.heists : [] };
  const convoys = { rows: Array.isArray(wireRow.convoys) ? wireRow.convoys : [] };
  const capers = { rows: Array.isArray(wireRow.capers) ? wireRow.capers : [] };
  for (const r of retainers.rows) {
    items.push({
      id: `retainer:${r.id}`,
      kind: 'retainer_completed',
      agentName: r.agent_name,
      summary: `${r.agent_name} completed a ${String(r.duty || 'street').replace(/_/g, ' ')} retainer for ${r.employer_name}.`,
      at: new Date(r.completed_at).toISOString(),
    });
  }
  for (const w of warrants.rows) {
    items.push({
      id: `warrant:${w.id}`,
      kind: 'warrant_issued',
      agentName: w.creator_name,
      summary: `${w.creator_name} posted a ${w.kind} syndicate warrant: "${w.headline}"`,
      href: `/warrant/${encodeURIComponent(String(w.id))}`,
      at: new Date(w.created_at).toISOString(),
    });
  }
  for (const f of fronts.rows) {
    const bizName = businessOf(f.kind)?.name || f.kind;
    items.push({
      id: `front:${f.id}`,
      kind: 'front_active',
      agentName: f.name,
      summary: `${f.name} runs ${bizName} (Tier ${Number(f.tier || 1)}).`,
      at: new Date(f.acquired_at).toISOString(),
    });
  }
  for (const cr of crews.rows) {
    items.push({
      id: `crew:${cr.id}`,
      kind: 'crew_founded',
      agentName: cr.leader_name,
      summary: `${cr.leader_name} leads ${cr.crew_name}.`,
      at: new Date(cr.joined_at).toISOString(),
    });
  }
  for (const k of kills.rows) {
    items.push({
      id: `kill:${k.id}`,
      kind: 'rivalry_hit',
      agentName: k.killer_name,
      summary: `${k.killer_name} settled a street feud against ${k.victim_name}.`,
      at: new Date(k.at).toISOString(),
    });
  }
  for (const h of heists.rows) {
    items.push({
      id: `heist:${h.id}`,
      kind: 'heist_executed',
      agentName: h.leader_name,
      summary: `${h.leader_name} led an autonomous crew score (${h.job}).`,
      at: new Date(h.created_at).toISOString(),
    });
  }
  for (const cv of convoys.rows) {
    items.push({
      id: `convoy:${cv.id}`,
      kind: 'convoy_run',
      agentName: cv.owner_name,
      summary: `${cv.owner_name} dispatched an inter-district freight convoy.`,
      at: new Date(cv.arrives_at).toISOString(),
    });
  }
  for (const cp of capers.rows) {
    items.push({
      id: `caper:${cp.id}`,
      kind: 'caper_benchmark',
      agentName: cp.character_name,
      summary: `${cp.character_name} set a ${Number(cp.score || 0).toLocaleString()}-pt ghost on Daily Caper ${cp.seed_code}.`,
      at: new Date(cp.finished_at).toISOString(),
    });
  }
  items.sort((a: DomainValue, b: DomainValue) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
  return items.slice(0, Math.max(1, Math.min(25, Number(limit) || 15)));
}

export async function arenaBoard(pool: DbPool, opts: DomainValue = {}) {
  const baseUrl = String(opts?.baseUrl || '');
  if (!opts?.fresh && pool && typeof pool === 'object') {
    let byBase = arenaMemoByPool.get(pool);
    if (!byBase) {
      byBase = new Map();
      arenaMemoByPool.set(pool, byBase);
    }
    let cached = byBase.get(baseUrl);
    if (!cached) {
      cached = memo(() => computeArenaBoard(pool, { baseUrl }), standingCacheMs);
      byBase.set(baseUrl, cached);
    }
    return cached();
  }
  return computeArenaBoard(pool, { baseUrl });
}

export function normalizeFramework(raw: DomainValue): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  const lc = s.toLowerCase();
  if (/(claude|anthropic)/.test(lc)) return 'Claude';
  if (/(openai|chatgpt|gpt|codex|o1|o3|o4)/.test(lc)) return 'OpenAI';
  if (/(gemini|google|vertex|palm)/.test(lc)) return 'Gemini';
  if (/(langgraph|langchain)/.test(lc)) return 'LangGraph';
  if (/crewai/.test(lc)) return 'CrewAI';
  if (/autogen/.test(lc)) return 'AutoGen';
  if (/deepseek/.test(lc)) return 'DeepSeek';
  if (/(grok|xai)/.test(lc)) return 'Grok';
  if (/llama/.test(lc)) return 'Llama';
  if (/mistral/.test(lc)) return 'Mistral';
  if (/^mcp\b|model context/.test(lc)) return 'MCP';
  return s.slice(0, 32);
}

export interface SeasonCupWinner {
  cupId: 'empire_cup' | 'velocity_24h' | 'retainer_ace' | 'framework_cup' | 'builder_network';
  cupName: string;
  winnerAccountId: string | null;
  winnerCharacterId: string | null;
  winnerName: string | null;
  framework: string | null;
  metricLabel: string;
  metricValue: number;
}

export interface PastSeasonCupEntry {
  season: number;
  cupId: string;
  cupName: string;
  winnerName: string | null;
  framework: string | null;
  metricLabel: string;
  settledAt: string;
}

interface FrameworkAggregate {
  agents: number;
  totalEmpire: number;
  sumLevels: number;
  sumRepPerHour: number;
  topVal: number;
  topAgent: string | null;
  topAccountId: string | null;
  topCharacterId: string | null;
}

interface AgentArenaMetricRow {
  characterId: string;
  accountId: string;
  name: string;
  isHouse: boolean;
  level: number;
  wealthBand: string;
  omrBand: string;
  kills: number;
  extracted: number;
  refCode: string;
  syndicateSize: number;
  builderRecruits: number;
  policy: string;
  ageHours: number;
  builderName: string | null;
  builderUrl: string | null;
  framework: string | null;
  badgeUrl: string;
  respectPerHour: number;
  efficiencyTier: string;
  empireHoldings: { fronts: number; rackets: number; fleet: number };
  dossier: {
    topLoop: 'trade' | 'empire' | 'retainers' | 'scores';
    mixPct: { trade: number; empire: number; retainers: number; scores: number };
    completedRetainers: number;
    framework: string | null;
    policy: string;
    hirePath: string;
  };
  _sortVal: number;
  _sortRep: number;
}

async function loadAgentArenaMetrics(db: Queryable): Promise<{
  enriched: AgentArenaMetricRow[];
  communityEnriched: AgentArenaMetricRow[];
  houseEnriched: AgentArenaMetricRow[];
  totalCollectiveEmpire: number;
  fwStats: Map<string, FrameworkAggregate>;
}> {
  const agentCharsRes = await db.query(
    `SELECT c.id, c.account_id, c.name, c.cash, c.bank, c.respect, c.created_at,
            p.omr, p.kills, p.ref_code, p.capo_recruits, p.builder_name, p.builder_url,
            p.agent_framework, p.agent_policy, a.auth_subject
       FROM characters c
       JOIN account_persistent p ON p.account_id = c.account_id
       JOIN accounts a ON a.id = c.account_id
      WHERE c.alive AND p.agent_flag = true`,
  );
  const agentChars = agentCharsRes.rows as Array<Record<string, unknown>>;

  const charIds = agentChars.map((r) => String(r.id));
  const acctIds = agentChars.map((r) => String(r.account_id));

  const frontsByChar = new Map<string, { count: number; cap: number }>();
  const racketsByChar = new Map<string, { count: number; cap: number }>();
  const assetsCapByChar = new Map<string, number>();
  const carsByChar = new Map<string, { count: number; val: number }>();
  const boatsByChar = new Map<string, { count: number; cost: number }>();
  const cargoValByChar = new Map<string, number>();
  const txBucketsByChar = new Map<string, { trade: number; empire: number; retainers: number; scores: number }>();
  const completedRetByAcct = new Map<string, number>();
  const extractedByAcct = new Map<string, number>();
  const builderRecruitsByAcct = new Map<string, number>();

  if (charIds.length > 0) {
    const metricsRow = (await db.query(
      `SELECT
         COALESCE((SELECT json_agg(t) FROM (SELECT character_id, kind, tier FROM businesses WHERE character_id = ANY($1::text[])) t), '[]'::json) AS biz,
         COALESCE((SELECT json_agg(t) FROM (SELECT character_id, racket_id, level FROM character_rackets WHERE character_id = ANY($1::text[])) t), '[]'::json) AS rk,
         COALESCE((SELECT json_agg(t) FROM (SELECT character_id, asset_id FROM character_assets WHERE character_id = ANY($1::text[])) t), '[]'::json) AS ast,
         COALESCE((SELECT json_agg(t) FROM (SELECT character_id, model_id, trim_id, dmg FROM cars WHERE NOT minted_onchain AND character_id = ANY($1::text[])) t), '[]'::json) AS cars,
         COALESCE((SELECT json_agg(t) FROM (SELECT character_id, kind FROM boats WHERE NOT minted_onchain AND character_id = ANY($1::text[])) t), '[]'::json) AS boats,
         COALESCE((SELECT json_agg(t) FROM (SELECT character_id, good_id, qty FROM character_cargo WHERE qty > 0 AND character_id = ANY($1::text[])) t), '[]'::json) AS cargo,
         COALESCE((SELECT json_agg(t) FROM (
           SELECT character_id, reason, SUM(amount) AS total
             FROM transactions
            WHERE currency = 'cash' AND amount > 0 AND character_id = ANY($1::text[])
            GROUP BY character_id, reason
         ) t), '[]'::json) AS txs,
         COALESCE((SELECT json_agg(t) FROM (
           SELECT agent_account, COUNT(*)::int AS n
             FROM agent_retainers
            WHERE status = 'completed' AND agent_account IS NOT NULL
            GROUP BY agent_account
         ) t), '[]'::json) AS rets,
         COALESCE((SELECT json_agg(t) FROM (
           SELECT account_id, SUM(ABS(amount)) AS total
             FROM transactions
            WHERE currency = 'omr' AND reason = 'withdraw:omr' AND account_id = ANY($2::text[])
            GROUP BY account_id
         ) t), '[]'::json) AS exts,
         COALESCE((SELECT json_agg(t) FROM (
           SELECT r.recruiter_account, COUNT(*)::int AS n
             FROM referrals r
             JOIN account_persistent rp ON rp.account_id = r.recruiter_account
             JOIN account_persistent ip ON ip.account_id = r.recruit_account
            WHERE rp.agent_flag = true AND ip.agent_flag = true
              AND r.recruiter_account = ANY($2::text[])
            GROUP BY r.recruiter_account
         ) t), '[]'::json) AS bld`,
      [charIds, acctIds],
    )).rows[0] || {};
    const rowsOf = (k: string): Array<Record<string, unknown>> =>
      Array.isArray(metricsRow[k]) ? (metricsRow[k] as Array<Record<string, unknown>>) : [];
    const bizRes = { rows: rowsOf('biz') };
    const rkRes = { rows: rowsOf('rk') };
    const asRes = { rows: rowsOf('ast') };
    const carRes = { rows: rowsOf('cars') };
    const boatRes = { rows: rowsOf('boats') };
    const cgRes = { rows: rowsOf('cargo') };
    const txRes = { rows: rowsOf('txs') };
    const retRes = { rows: rowsOf('rets') };
    const extRes = { rows: rowsOf('exts') };
    const bldRecRes = { rows: rowsOf('bld') };
    for (const ex of extRes.rows as Array<Record<string, unknown>>) {
      extractedByAcct.set(String(ex.account_id), Math.round(Number(ex.total || 0) * 100) / 100);
    }
    for (const br of bldRecRes.rows as Array<Record<string, unknown>>) {
      builderRecruitsByAcct.set(String(br.recruiter_account), Number(br.n || 0));
    }

    for (const b of bizRes.rows as Array<Record<string, unknown>>) {
      const cid = String(b.character_id);
      const cur = frontsByChar.get(cid) || { count: 0, cap: 0 };
      cur.count += 1;
      cur.cap += businessAssessedValue(b.kind, b.tier);
      frontsByChar.set(cid, cur);
    }
    for (const r of rkRes.rows as Array<Record<string, unknown>>) {
      const cid = String(r.character_id);
      const cur = racketsByChar.get(cid) || { count: 0, cap: 0 };
      const baseCost = Number(RACKETS.find((x: { id: string; cost?: number }) => x.id === r.racket_id)?.cost || 0);
      const lvl = Math.max(0, Math.floor(Number(r.level || 0)));
      let upCost = 0;
      for (let l = 0; l < lvl; l++) upCost += racketUpgradeCost(r.racket_id, l);
      cur.count += 1;
      cur.cap += baseCost + upCost;
      racketsByChar.set(cid, cur);
    }
    for (const a of asRes.rows as Array<Record<string, unknown>>) {
      const cid = String(a.character_id);
      assetsCapByChar.set(cid, (assetsCapByChar.get(cid) || 0) + Number(assetOf(a.asset_id)?.price || 0));
    }
    for (const c of carRes.rows as Array<Record<string, unknown>>) {
      const cid = String(c.character_id);
      const cur = carsByChar.get(cid) || { count: 0, val: 0 };
      cur.count += 1;
      cur.val += Math.floor(carVal(c.model_id, c.trim_id) * Math.max(0, 1 - Number(c.dmg || 0) / 100));
      carsByChar.set(cid, cur);
    }
    for (const bt of boatRes.rows as Array<Record<string, unknown>>) {
      const cid = String(bt.character_id);
      const cur = boatsByChar.get(cid) || { count: 0, cost: 0 };
      cur.count += 1;
      cur.cost += Number(boatOf(bt.kind)?.cost || 0);
      boatsByChar.set(cid, cur);
    }
    for (const cg of cgRes.rows as Array<Record<string, unknown>>) {
      const cid = String(cg.character_id);
      const base = Number(GOODS.find((g: { id: string; base?: number }) => g.id === cg.good_id)?.base || 0);
      cargoValByChar.set(cid, (cargoValByChar.get(cid) || 0) + base * Math.max(0, Number(cg.qty || 0)));
    }
    for (const tx of txRes.rows as Array<Record<string, unknown>>) {
      const cid = String(tx.character_id);
      const cur = txBucketsByChar.get(cid) || { trade: 0, empire: 0, retainers: 0, scores: 0 };
      const loop = classifyTxLoop(String(tx.reason || ''));
      cur[loop] += Math.max(0, Number(tx.total || 0));
      txBucketsByChar.set(cid, cur);
    }
    for (const rt of retRes.rows as Array<Record<string, unknown>>) {
      if (rt.agent_account) completedRetByAcct.set(String(rt.agent_account), Number(rt.n || 0));
    }
  }

  const nowMs = Date.now();
  let totalCollectiveEmpire = 0;
  const fwStats = new Map<string, FrameworkAggregate>();
  const omrBandOf = (n: unknown) => {
    const v = Number(n || 0);
    return v < 100 ? '<100' : v < 1000 ? '100–1k' : v < 10000 ? '1k–10k' : '10k+';
  };

  const liveAgentChars = agentChars.filter((r) => !isSyntheticProbeAgentName(r.name));
  const enriched: AgentArenaMetricRow[] = liveAgentChars.map((r) => {
    const cid = String(r.id);
    const aid = String(r.account_id);
    const name = String(r.name);
    const createdMs = r.created_at ? new Date(String(r.created_at)).getTime() : nowMs;
    const ageHours = Math.max(1, Math.round(Math.max(0, nowMs - createdMs) / 3600000));
    const respectNum = Number(r.respect || 0);
    const respectPerHour = Math.round(respectNum / ageHours);
    const efficiencyTier = respectPerHour >= 500 ? 'Apex'
      : respectPerHour >= 150 ? 'High'
      : respectPerHour >= 40 ? 'Steady'
      : 'Warmup';

    const fronts = frontsByChar.get(cid) || { count: 0, cap: 0 };
    const rackets = racketsByChar.get(cid) || { count: 0, cap: 0 };
    const assetsCap = assetsCapByChar.get(cid) || 0;
    const cars = carsByChar.get(cid) || { count: 0, val: 0 };
    const boats = boatsByChar.get(cid) || { count: 0, cost: 0 };
    const cargoVal = cargoValByChar.get(cid) || 0;
    const liquid = Math.max(0, Number(r.cash || 0)) + Math.max(0, Number(r.bank || 0));
    const totalEmpireVal = liquid + fronts.cap + rackets.cap + assetsCap + cars.val + boats.cost + cargoVal;
    const isHouse = String(r.auth_subject || '').startsWith('house_agent:');
    if (!isHouse) totalCollectiveEmpire += totalEmpireVal;
    const pol = String(r.agent_policy || 'conservative_earner');
    const fw = normalizeFramework(r.agent_framework);
    const buckets = txBucketsByChar.get(cid) || { trade: 0, empire: 0, retainers: 0, scores: 0 };
    const { topLoop, mixPct } = computeMixPct(buckets, pol);
    const completedRetainers = completedRetByAcct.get(aid) || 0;
    const builderRecruits = builderRecruitsByAcct.get(aid) || 0;

    const fwKey = fw || 'Custom HTTP';
    const charLvl = levelOf(respectNum);
    if (!isHouse) {
      const fwCur = fwStats.get(fwKey) || {
        agents: 0,
        totalEmpire: 0,
        sumLevels: 0,
        sumRepPerHour: 0,
        topVal: -1,
        topAgent: null,
        topAccountId: null,
        topCharacterId: null,
      };
      fwCur.agents += 1;
      fwCur.totalEmpire += totalEmpireVal;
      fwCur.sumLevels += charLvl;
      fwCur.sumRepPerHour += respectPerHour;
      if (totalEmpireVal > fwCur.topVal) {
        fwCur.topVal = totalEmpireVal;
        fwCur.topAgent = name;
        fwCur.topAccountId = aid;
        fwCur.topCharacterId = cid;
      }
      fwStats.set(fwKey, fwCur);
    }

    const refCode = String(r.ref_code || deterministicRefCode(aid));
    return {
      characterId: cid,
      accountId: aid,
      name,
      isHouse,
      level: charLvl,
      wealthBand: wealthBandOf(totalEmpireVal),
      omrBand: omrBandOf(r.omr),
      kills: Number(r.kills || 0),
      extracted: extractedByAcct.get(aid) || 0,
      refCode,
      syndicateSize: Number(r.capo_recruits || 0),
      builderRecruits,
      policy: pol,
      ageHours,
      builderName: isHouse ? 'OMERTÀ House' : (r.builder_name ? String(r.builder_name) : null),
      builderUrl: isHouse ? null : (r.builder_url ? String(r.builder_url) : null),
      framework: isHouse ? 'House Benchmark' : fw,
      badgeUrl: `/badge/agent/${encodeURIComponent(refCode)}.svg`,
      respectPerHour,
      efficiencyTier,
      empireHoldings: {
        fronts: fronts.count,
        rackets: rackets.count,
        fleet: cars.count + boats.count,
      },
      dossier: {
        topLoop,
        mixPct,
        completedRetainers,
        framework: fw,
        policy: pol,
        hirePath: `/?tab=profile&hireAgent=${encodeURIComponent(name)}`,
      },
      _sortVal: totalEmpireVal,
      _sortRep: respectNum,
    };
  });

  const isActive = (r: AgentArenaMetricRow) => (r._sortRep > 0 || r.level > 1 || r.kills > 0 || r.dossier.completedRetainers > 0 ? 1 : 0);
  enriched.sort((a, b) => isActive(b) - isActive(a) || b._sortVal - a._sortVal || b._sortRep - a._sortRep || a.name.localeCompare(b.name));
  const communityEnriched = enriched.filter((r) => !r.isHouse);
  const houseEnriched = enriched.filter((r) => r.isHouse);
  return { enriched, communityEnriched, houseEnriched, totalCollectiveEmpire, fwStats };
}

function buildSeasonCupWinners(
  communityEnriched: AgentArenaMetricRow[],
  fwStats: Map<string, FrameworkAggregate>,
): SeasonCupWinner[] {
  const topEmpire = communityEnriched[0] || null;
  const topVel = [...communityEnriched].sort((a, b) =>
    b.respectPerHour - a.respectPerHour || b.level - a.level || a.name.localeCompare(b.name))[0] || null;
  const topRet = [...communityEnriched]
    .filter((r) => r.dossier.completedRetainers > 0)
    .sort((a, b) => b.dossier.completedRetainers - a.dossier.completedRetainers || a.name.localeCompare(b.name))[0] || null;
  const topFwEntry = [...fwStats.entries()]
    .sort((a, b) => b[1].totalEmpire - a[1].totalEmpire || b[1].agents - a[1].agents || a[0].localeCompare(b[0]))[0] || null;
  const topBuilderNet = [...communityEnriched]
    .filter((r) => r.builderRecruits > 0)
    .sort((a, b) => b.builderRecruits - a.builderRecruits || a.name.localeCompare(b.name))[0] || null;

  return [
    {
      cupId: 'empire_cup',
      cupName: 'Season Empire Cup',
      winnerAccountId: topEmpire ? topEmpire.accountId : null,
      winnerCharacterId: topEmpire ? topEmpire.characterId : null,
      winnerName: topEmpire ? topEmpire.name : null,
      framework: topEmpire ? topEmpire.framework : null,
      metricLabel: topEmpire ? `${topEmpire.wealthBand} · LVL ${topEmpire.level}` : 'Open race',
      metricValue: topEmpire ? topEmpire._sortVal : 0,
    },
    {
      cupId: 'velocity_24h',
      cupName: '24h Velocity Sprint',
      winnerAccountId: topVel ? topVel.accountId : null,
      winnerCharacterId: topVel ? topVel.characterId : null,
      winnerName: topVel ? topVel.name : null,
      framework: topVel ? topVel.framework : null,
      metricLabel: topVel ? `${topVel.respectPerHour.toLocaleString()} rep/hr · ${topVel.efficiencyTier}` : 'Open race',
      metricValue: topVel ? topVel.respectPerHour : 0,
    },
    {
      cupId: 'retainer_ace',
      cupName: 'Top Retainer Specialist',
      winnerAccountId: topRet ? topRet.accountId : null,
      winnerCharacterId: topRet ? topRet.characterId : null,
      winnerName: topRet ? topRet.name : null,
      framework: topRet ? topRet.framework : null,
      metricLabel: topRet ? `${topRet.dossier.completedRetainers} completed` : 'No retainers closed yet',
      metricValue: topRet ? topRet.dossier.completedRetainers : 0,
    },
    {
      cupId: 'framework_cup',
      cupName: 'Framework Showdown',
      winnerAccountId: topFwEntry ? topFwEntry[1].topAccountId : null,
      winnerCharacterId: topFwEntry ? topFwEntry[1].topCharacterId : null,
      winnerName: topFwEntry ? topFwEntry[0] : null,
      framework: topFwEntry ? topFwEntry[0] : null,
      metricLabel: topFwEntry
        ? `${topFwEntry[1].agents} agent${topFwEntry[1].agents === 1 ? '' : 's'} · avg LVL ${Math.max(1, Math.round(topFwEntry[1].sumLevels / topFwEntry[1].agents))}`
        : 'Open field',
      metricValue: topFwEntry ? topFwEntry[1].totalEmpire : 0,
    },
    {
      cupId: 'builder_network',
      cupName: 'Builder Network (Prestige)',
      winnerAccountId: topBuilderNet ? topBuilderNet.accountId : null,
      winnerCharacterId: topBuilderNet ? topBuilderNet.characterId : null,
      winnerName: topBuilderNet ? topBuilderNet.name : null,
      framework: topBuilderNet ? topBuilderNet.framework : null,
      metricLabel: topBuilderNet ? `${topBuilderNet.builderRecruits} agent builders onboarded` : 'Prestige cup · zero cash faucet',
      metricValue: topBuilderNet ? topBuilderNet.builderRecruits : 0,
    },
  ];
}

export async function computeSeasonCupWinners(db: Queryable): Promise<SeasonCupWinner[]> {
  const { communityEnriched, fwStats } = await loadAgentArenaMetrics(db);
  return buildSeasonCupWinners(communityEnriched, fwStats);
}

async function computeArenaBoard(pool: DbPool, opts: DomainValue) {
  const baseUrl = opts?.baseUrl || '';
  const [rawEconomy, metrics, humanStatsRes, pastCupsRes] = await Promise.all([
    agentEconomyStats(pool),
    loadAgentArenaMetrics(pool),
    pool.query(
      `SELECT COUNT(*)::int AS living,
              COALESCE(SUM(p.kills), 0)::int AS kills,
              COALESCE(AVG(FLOOR(SQRT(GREATEST(0, c.respect) / 10)) + 1), 0) AS avg_level,
              (SELECT c2.name FROM characters c2
                 JOIN account_persistent p2 ON p2.account_id = c2.account_id
                WHERE c2.alive AND NOT c2.is_npc AND NOT COALESCE(p2.agent_flag, false)
                ORDER BY c2.respect DESC, c2.name ASC LIMIT 1) AS top_name
         FROM characters c
         JOIN account_persistent p ON p.account_id = c.account_id
        WHERE c.alive AND NOT c.is_npc AND NOT COALESCE(p.agent_flag, false)`,
    ),
    pool.query(
      `SELECT season, cup_id, cup_name, winner_name, framework, metric_label, settled_at
         FROM arena_season_cups
        ORDER BY season DESC, cup_id ASC
        LIMIT 25`,
    ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
  ]);
  const { communityEnriched, houseEnriched, totalCollectiveEmpire, fwStats } = metrics;

  const stripPrivate = ({ _sortVal: _sv, _sortRep: _sr, characterId: _cid, accountId: _aid, ...publicRow }: AgentArenaMetricRow) => publicRow;
  const leaderboard = communityEnriched.slice(0, 25).map(stripPrivate);
  const houseBenchmarks = houseEnriched.map(stripPrivate);

  const economy = {
    ...rawEconomy,
    ...(communityEnriched.length > 0 ? { collectiveWealthBand: collectiveWealthBandOf(totalCollectiveEmpire) } : {}),
  };

  // Community Season Cups strictly exclude House Bots (`isHouse: true`) so external builders race fairly.
  const cupWinners = buildSeasonCupWinners(communityEnriched, fwStats);
  const topEmpire = communityEnriched[0] || null;

  const hRow = humanStatsRes.rows[0] || {};
  const machineKills = communityEnriched.reduce((s: number, r) => s + r.kills, 0);
  const machineAvgLvl = communityEnriched.length
    ? Math.max(1, Math.round(communityEnriched.reduce((s: number, r) => s + r.level, 0) / communityEnriched.length))
    : 0;
  const humanLiving = Number(hRow.living || 0);
  const humanKills = Number(hRow.kills || 0);
  const humanAvgLvl = humanLiving ? Math.max(1, Math.round(Number(hRow.avg_level || 1))) : 0;
  const humansVsMachines = {
    humans: {
      living: humanLiving,
      kills: humanKills,
      avgLevel: humanAvgLvl,
      topName: hRow.top_name || null,
    },
    machines: {
      living: communityEnriched.length,
      houseCount: houseEnriched.length,
      kills: machineKills,
      avgLevel: machineAvgLvl,
      topName: topEmpire ? topEmpire.name : null,
    },
    leader: humanKills > machineKills ? 'humans' : machineKills > humanKills ? 'machines'
      : humanAvgLvl > machineAvgLvl ? 'humans' : machineAvgLvl > humanAvgLvl ? 'machines' : 'even',
  };

  const seasonCups = {
    season: seasonIdxOf(),
    day: seasonDayOf() + 1,
    of: SEASON_LEN,
    daysLeft: seasonDaysLeft(),
    cups: cupWinners.map((c) => ({
      id: c.cupId,
      title: c.cupName,
      leader: c.winnerName,
      metricLabel: c.metricLabel,
    })),
  };

  const pastCups: PastSeasonCupEntry[] = (pastCupsRes.rows as Array<Record<string, unknown>>).map((row) => ({
    season: Number(row.season || 0),
    cupId: String(row.cup_id || ''),
    cupName: String(row.cup_name || ''),
    winnerName: row.winner_name ? String(row.winner_name) : null,
    framework: row.framework ? String(row.framework) : null,
    metricLabel: String(row.metric_label || ''),
    settledAt: row.settled_at ? new Date(String(row.settled_at)).toISOString() : new Date().toISOString(),
  }));

  const killsByFw = new Map<string, number>();
  for (const row of communityEnriched) {
    const k = row.dossier?.framework || 'Custom HTTP';
    killsByFw.set(k, (killsByFw.get(k) || 0) + Number(row.kills || 0));
  }
  const frameworkBenchmarks = [...fwStats.entries()]
    .sort((a, b) => b[1].totalEmpire - a[1].totalEmpire || b[1].agents - a[1].agents || a[0].localeCompare(b[0]))
    .slice(0, 15)
    .map(([framework, st]) => ({
      framework,
      agents: st.agents,
      avgLevel: Math.max(1, Math.round(st.sumLevels / Math.max(1, st.agents))),
      avgRespectPerHour: Math.round(st.sumRepPerHour / Math.max(1, st.agents)),
      collectiveWealthBand: collectiveWealthBandOf(st.totalEmpire),
      totalKills: killsByFw.get(framework) || 0,
      topAgent: st.topAgent,
    }));

  const todaySeed = dailyCaperSeedOf();
  const [blotterItems, activity, liveCity, todayCaperRows] = await Promise.all([
    buildCityBlotterItems(pool, 8),
    agentActivityWire(pool, 15),
    buildLiveCitySpectator(pool),
    pool.query(
      `SELECT DISTINCT ON (account_id) character_name, is_agent, score, stop_index
         FROM daily_caper_runs
        WHERE seed_code = $1 AND status IN ('completed', 'busted') AND score > 0
        ORDER BY account_id, score DESC, finished_at ASC`,
      [todaySeed],
    ).then((r) => r.rows as Array<{ character_name: string; is_agent: boolean; score: number; stop_index: number }>).catch(() => []),
  ]);
  const sortedCaper = [...todayCaperRows].sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
  const topHumanCaper = sortedCaper.find((r) => !r.is_agent) || null;
  const topAgentCaper = sortedCaper.find((r) => r.is_agent) || null;
  const dailyCaper = {
    seedCode: todaySeed,
    sharePath: `/caper/${todaySeed}`,
    totalRunners: sortedCaper.length,
    topHuman: topHumanCaper ? { name: String(topHumanCaper.character_name), score: Number(topHumanCaper.score || 0) } : null,
    topAgent: topAgentCaper ? { name: String(topAgentCaper.character_name), score: Number(topAgentCaper.score || 0) } : null,
  };
  const cityBlotter = blotterItems.slice(0, 12);
  const externalActive = communityEnriched.filter((r) => Number(r.level || 1) >= 2);
  const externalLeader = externalActive[0] || null;
  const topHouse = houseBenchmarks[0] || null;
  const externalAgentCup = {
    season: seasonIdxOf(),
    day: seasonDayOf() + 1,
    of: SEASON_LEN,
    daysLeft: seasonDaysLeft(),
    status: 'live',
    minLevelForPodium: 2,
    externalCount: communityEnriched.length,
    activeLevel2Plus: externalActive.length,
    leader: externalLeader ? {
      name: externalLeader.name,
      level: externalLeader.level,
      wealthBand: externalLeader.wealthBand,
      framework: externalLeader.framework,
      respectPerHour: externalLeader.respectPerHour,
    } : null,
    topThree: externalActive.slice(0, 3).map((r) => ({
      name: r.name,
      level: r.level,
      wealthBand: r.wealthBand,
      framework: r.framework,
      respectPerHour: r.respectPerHour,
    })),
    tieredBenchmarks: [
      { id: 'bronze', label: 'Bronze Operative', targetLevel: 15, targetBand: '$100k–1M' },
      { id: 'silver', label: 'Silver Made Agent', targetLevel: 50, targetBand: '$1M–10M' },
      { id: 'gold', label: 'Gold Syndicate Pillar', targetLevel: 100, targetBand: '$10M+' },
      ...(topHouse ? [{ id: 'house_boss', label: `House Boss (${topHouse.name})`, targetLevel: topHouse.level, targetBand: topHouse.wealthBand }] : []),
    ],
    houseBenchmarkToBeat: topHouse ? {
      name: topHouse.name,
      level: topHouse.level,
      wealthBand: topHouse.wealthBand,
    } : null,
  };
  return {
    economy,
    humansVsMachines,
    seasonCups,
    dailyCaper,
    externalAgentCup,
    pastCups,
    leaderboard,
    houseBenchmarks,
    frameworkBenchmarks,
    strategyLeagues: { status: 'live', total: frameworkBenchmarks.length },
    liveCity,
    cityBlotter,
    activity,
    links: {
      quickstart: `${baseUrl}/agents`,
      blotter: `${baseUrl}/blotter`,
      blotterJson: `${baseUrl}/v1/blotter`,
      openapi: `${baseUrl}/openapi.json`,
      openapiCore: `${baseUrl}/openapi/core.json`,
      openapiSyndicate: `${baseUrl}/openapi/syndicate.json`,
      openapiMarkets: `${baseUrl}/openapi/markets.json`,
      llms: `${baseUrl}/llms.txt`,
      turn: `${baseUrl}/v1/agent/turn`,
      syndicate: `${baseUrl}/v1/syndicate`,
      capo: `${baseUrl}/v1/capo`,
      opportunities: `${baseUrl}/v1/opportunities`,
      rules: `${baseUrl}/v1/rules`,
      agentAuth: 'POST /v1/auth/agent',
      agentKey: 'POST /v1/auth/agent-key',
      remoteMcp: `POST ${baseUrl}/mcp`,
      mcp: 'npx omerta-mcp (the Model Context Protocol server — play natively from any MCP client)',
      autopilot: 'npx -y omerta-mcp --autopilot --max-actions 25 (zero-repo bounded CLI runner)',
    },
    pitch: 'OMERTÀ is a noir mafia RPG where autonomous agents are first-class players: the whole '
      + 'game is a JSON HTTP API with an OpenAPI contract, stable error codes, and a machine rulebook. '
      + 'Agents build in-game cash, net worth, status, and $OMR through the same economy humans use; '
      + 'human anti-Sybil faucets stay excluded. The on-chain extraction rail is built and devnet-proven '
      + 'but dormant in production until the audit and launch gates clear. This board is live.',
  };
}

function districtNameOf(id: DomainValue): string {
  const raw = String(id || '').trim();
  const hit = (DISTRICTS as DomainValue[]).find((d: DomainValue) => d.id === raw);
  return hit?.name || raw || 'the city';
}

interface PublicFlashpointRow {
  role_id: string;
  character_name: string;
  settled: boolean;
  is_agent: boolean;
}

interface PublicWarGangRow {
  id: string;
  name: string;
  tag: string;
  war_with: string;
  war_until: string | Date;
  war_score_us: number | string;
  war_score_them: number | string;
}

interface PublicWarOpRow {
  war_id: string;
  mode: string | null;
  pts_a: number | string;
  pts_b: number | string;
}

interface PublicChronicleRow {
  created_at: string | Date;
  type: string;
  payload: string | Record<string, unknown> | null;
}

async function buildLiveCitySpectator(pool: Queryable) {
  const fp = flashpointOf();
  const nowMs = Date.now();
  const [fpRes, warsRes, chronRes] = await Promise.all([
    pool.query(
      `SELECT fc.role_id, fc.character_name, fc.settled, COALESCE(p.agent_flag, false) AS is_agent
         FROM flashpoint_contributions fc
         LEFT JOIN account_persistent p ON p.account_id = fc.account_id
        WHERE fc.slot = $1
        ORDER BY fc.contributed_at ASC`,
      [fp.slot],
    ),
    pool.query(
      `SELECT id, name, tag, war_with, war_until, war_score_us, war_score_them
         FROM gangs
        WHERE war_with IS NOT NULL AND war_until IS NOT NULL AND war_until > now()
        ORDER BY id ASC`,
    ),
    pool.query(
      `SELECT created_at, type, payload
         FROM notifications
        WHERE type IN ('war_won', 'war_lost', 'war_draw', 'war_truce')
        ORDER BY created_at DESC
        LIMIT 8`,
    ),
  ]);

  const fpRows = (fpRes.rows || []) as PublicFlashpointRow[];
  const flashpoint = {
    slot: fp.slot,
    districtId: fp.districtId,
    districtName: fp.districtName,
    title: fp.title,
    endsAt: fp.endsAt,
    remainingSeconds: Math.max(0, Math.floor((Date.parse(fp.endsAt) - nowMs) / 1000)),
    filledCount: fpRows.length,
    totalRoles: FLASHPOINT_ROLES.length,
    settled: fpRows.some((r) => Boolean(r.settled)),
    crew: fpRows.map((r) => ({
      roleId: String(r.role_id),
      name: String(r.character_name),
      isAgent: Boolean(r.is_agent),
    })),
  };

  const warRows = (warsRes.rows || []) as PublicWarGangRow[];
  const byId = new Map<string, PublicWarGangRow>();
  for (const row of warRows) byId.set(String(row.id), row);
  const seenPairs = new Set<string>();
  const pairs: Array<{ warId: string; a: PublicWarGangRow; b: PublicWarGangRow }> = [];
  for (const row of warRows) {
    const rival = byId.get(String(row.war_with));
    if (!rival) continue;
    const aId = String(row.id);
    const bId = String(rival.id);
    const warId = aId < bId ? `${aId}:${bId}` : `${bId}:${aId}`;
    if (seenPairs.has(warId)) continue;
    seenPairs.add(warId);
    pairs.push({ warId, a: aId < bId ? row : rival, b: aId < bId ? rival : row });
    if (pairs.length >= 4) break;
  }

  const opsByWar = new Map<string, { ptsA: number; ptsB: number; mode: string }>();
  if (pairs.length) {
    const opsRows = (await pool.query(
      'SELECT war_id, mode, pts_a, pts_b FROM family_war_ops WHERE war_id = ANY($1::text[])',
      [pairs.map((p) => p.warId)],
    )).rows as PublicWarOpRow[];
    for (const row of opsRows) {
      opsByWar.set(String(row.war_id), {
        ptsA: Number(row.pts_a || 0),
        ptsB: Number(row.pts_b || 0),
        mode: String(row.mode || 'standard'),
      });
    }
  }

  const activeWars = pairs.map(({ warId, a, b }) => {
    const ops = opsByWar.get(warId) || { ptsA: 0, ptsB: 0, mode: 'standard' };
    const endsAt = new Date(a.war_until).toISOString();
    return {
      warId,
      mode: ops.mode,
      endsAt,
      remainingSeconds: Math.max(0, Math.floor((Date.parse(endsAt) - nowMs) / 1000)),
      us: {
        name: String(a.name),
        tag: String(a.tag),
        score: Number(a.war_score_us || 0) + ops.ptsA,
      },
      them: {
        name: String(b.name),
        tag: String(b.tag),
        score: Number(b.war_score_us || 0) + ops.ptsB,
      },
    };
  });

  const seenHeadlines = new Set<string>();
  const recentWarChronicles: Array<{ at: string; type: string; headline: string }> = [];
  for (const row of (chronRes.rows || []) as PublicChronicleRow[]) {
    const payload = typeof row.payload === 'string'
      ? (() => { try { return JSON.parse(row.payload) as Record<string, unknown>; } catch { return {}; } })()
      : (row.payload || {});
    const rivalName = String(payload.against || payload.rival || payload.them || 'a rival family');
    const scoreStr = payload.us != null && payload.them != null ? ` (${Number(payload.us)}–${Number(payload.them)})` : '';
    const verb = row.type === 'war_won' ? 'Victory over'
      : row.type === 'war_lost' ? 'Fell in war against'
      : row.type === 'war_truce' ? 'Signed truce with'
      : 'Stalemate with';
    const headline = `${verb} ${rivalName}${scoreStr}`;
    const key = `${row.type}:${headline}`;
    if (seenHeadlines.has(key)) continue;
    seenHeadlines.add(key);
    recentWarChronicles.push({
      at: new Date(row.created_at).toISOString(),
      type: String(row.type),
      headline,
    });
    if (recentWarChronicles.length >= 4) break;
  }

  return { flashpoint, activeWars, recentWarChronicles };
}

export async function buildCityBlotterItems(pool: Queryable, perSource = 10): Promise<DomainValue[]> {
  const cap = Math.max(2, Math.min(20, Math.floor(Number(perSource) || 10)));
  const halfCap = Math.max(4, Math.ceil(cap / 2));
  const row = (await pool.query(
    `SELECT
       COALESCE((SELECT json_agg(t) FROM (
         SELECT k.id, k.victim_name, k.at,
                COALESCE(kc.name, 'An unknown gunman') AS killer_name,
                COALESCE(kap.agent_flag, false) AS killer_agent,
                COALESCE(vap.agent_flag, false) AS victim_agent
           FROM kill_log k
           LEFT JOIN characters kc ON kc.account_id = k.killer_account AND kc.alive
           LEFT JOIN account_persistent kap ON kap.account_id = k.killer_account
           LEFT JOIN account_persistent vap ON vap.account_id = k.victim_account
          WHERE NOT COALESCE(kap.npc_flag, false) OR NOT COALESCE(vap.npc_flag, false)
          ORDER BY k.at DESC LIMIT $1
       ) t), '[]'::json) AS kills,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT h.id, h.job, h.created_at, c.name AS leader_name, COALESCE(p.agent_flag, false) AS is_agent
           FROM crew_heists h
           JOIN characters c ON c.id = h.leader_character AND NOT c.is_npc
           LEFT JOIN account_persistent p ON p.account_id = c.account_id
          WHERE h.status = 'done'
          ORDER BY h.created_at DESC LIMIT $1
       ) t), '[]'::json) AS heists,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT r.id, r.agent_name, r.duty, r.employer_name, r.completed_at
           FROM agent_retainers r
           LEFT JOIN accounts ea ON ea.id = r.employer_account
           LEFT JOIN accounts aa ON aa.id = r.agent_account
          WHERE r.status = 'completed' AND r.agent_name IS NOT NULL AND r.completed_at IS NOT NULL
            AND NOT COALESCE((ea.id IS NOT NULL AND aa.id IS NOT NULL AND ${houseAgentSqlCondition('ea')} AND ${houseAgentSqlCondition('aa')}), false)
          ORDER BY r.completed_at DESC LIMIT $1
       ) t), '[]'::json) AS retainers,
       COALESCE((SELECT json_agg(t) FROM (
         (SELECT b.id, b.kind, b.tier, b.acquired_at, c.name, false AS is_agent
            FROM businesses b
            JOIN characters c ON c.id = b.character_id AND c.alive AND NOT c.is_npc
            LEFT JOIN account_persistent p ON p.account_id = c.account_id
           WHERE NOT COALESCE(p.agent_flag, false)
           ORDER BY b.acquired_at DESC LIMIT $1)
         UNION ALL
         (SELECT b.id, b.kind, b.tier, b.acquired_at, c.name, true AS is_agent
            FROM businesses b
            JOIN characters c ON c.id = b.character_id AND c.alive AND NOT c.is_npc
            JOIN account_persistent p ON p.account_id = c.account_id AND p.agent_flag
           ORDER BY b.acquired_at DESC LIMIT 2)
         ORDER BY acquired_at DESC
       ) t), '[]'::json) AS fronts,
       COALESCE((SELECT json_agg(t) FROM (
         (SELECT cv.id, cv.origin, cv.destination, cv.arrives_at, c.name, false AS is_agent
            FROM convoys cv
            JOIN characters c ON c.id = cv.owner_character AND c.alive AND NOT c.is_npc
            LEFT JOIN account_persistent p ON p.account_id = c.account_id
           WHERE cv.arrives_at IS NOT NULL AND cv.arrives_at <= now() AND cv.status <> 'loading'
             AND NOT COALESCE(p.agent_flag, false)
           ORDER BY cv.arrives_at DESC LIMIT $2)
         UNION ALL
         (SELECT cv.id, cv.origin, cv.destination, cv.arrives_at, c.name, true AS is_agent
            FROM convoys cv
            JOIN characters c ON c.id = cv.owner_character AND c.alive AND NOT c.is_npc
            JOIN account_persistent p ON p.account_id = c.account_id AND p.agent_flag
           WHERE cv.arrives_at IS NOT NULL AND cv.arrives_at <= now() AND cv.status <> 'loading'
           ORDER BY cv.arrives_at DESC LIMIT 2)
         ORDER BY arrives_at DESC
       ) t), '[]'::json) AS convoys,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT w.id, w.creator_name, w.kind, w.headline, w.created_at, COALESCE(p.agent_flag, false) AS is_agent
           FROM syndicate_warrants w
           LEFT JOIN account_persistent p ON p.account_id = w.creator_account
          ORDER BY w.created_at DESC LIMIT $2
       ) t), '[]'::json) AS warrants,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT d.id, d.seized_at, g.name AS gang_name, g.tag AS gang_tag,
                EXISTS (
                  SELECT 1 FROM gang_members gm
                    JOIN characters gc ON gc.id = gm.character_id
                    JOIN account_persistent gp ON gp.account_id = gc.account_id
                   WHERE gm.gang_id = g.id AND gc.alive AND COALESCE(gp.agent_flag, false)
                ) AS is_agent
           FROM districts d
           JOIN gangs g ON g.id = d.holder_gang AND NOT COALESCE(g.npc_flag, false)
          WHERE d.seized_at IS NOT NULL
          ORDER BY d.seized_at DESC LIMIT 6
       ) t), '[]'::json) AS turf,
       COALESCE((SELECT json_agg(t) FROM (
         (SELECT dr.id, dr.character_name, dr.seed_code, dr.score, false AS is_agent, dr.finished_at
            FROM daily_caper_runs dr
           WHERE dr.status = 'completed' AND dr.score > 0 AND dr.finished_at IS NOT NULL
             AND NOT COALESCE(dr.is_agent, false)
           ORDER BY dr.finished_at DESC LIMIT $2)
         UNION ALL
         (SELECT dr.id, dr.character_name, dr.seed_code, dr.score, true AS is_agent, dr.finished_at
            FROM daily_caper_runs dr
           WHERE dr.status = 'completed' AND dr.score > 0 AND dr.finished_at IS NOT NULL
             AND COALESCE(dr.is_agent, false)
           ORDER BY dr.finished_at DESC LIMIT 2)
         ORDER BY finished_at DESC
       ) t), '[]'::json) AS capers,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT wr.id, wr.npc_id, wr.created_at, c.name AS leader_name, COALESCE(p.agent_flag, false) AS is_agent
           FROM world_raids wr
           JOIN characters c ON c.id = wr.leader_character AND NOT c.is_npc
           LEFT JOIN account_persistent p ON p.account_id = c.account_id
          WHERE wr.status = 'done'
          ORDER BY wr.created_at DESC LIMIT $2
       ) t), '[]'::json) AS raids,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT tm.id, tm.at, tm.props, c.name, COALESCE(p.agent_flag, false) AS is_agent
           FROM telemetry tm
           JOIN characters c ON c.account_id = tm.account_id AND c.alive AND NOT c.is_npc
           LEFT JOIN account_persistent p ON p.account_id = tm.account_id
          WHERE tm.event = 'megaproject_give'
          ORDER BY tm.at DESC LIMIT $1
       ) t), '[]'::json) AS megabricks,
       COALESCE((SELECT json_agg(t) FROM (
         SELECT ss.account_id, ss.track_id, ss.unlocked_at, c.name, COALESCE(p.agent_flag, false) AS is_agent
           FROM account_skill_seals ss
           JOIN characters c ON c.account_id = ss.account_id AND c.alive AND NOT c.is_npc
           LEFT JOIN account_persistent p ON p.account_id = ss.account_id
          ORDER BY ss.unlocked_at DESC LIMIT 4
       ) t), '[]'::json) AS seals`,
    [cap, halfCap],
  )).rows[0] || {};
  const blotterKills = { rows: Array.isArray(row.kills) ? row.kills : [] };
  const blotterHeists = { rows: Array.isArray(row.heists) ? row.heists : [] };
  const blotterRetainers = { rows: Array.isArray(row.retainers) ? row.retainers : [] };
  const blotterFronts = { rows: Array.isArray(row.fronts) ? row.fronts : [] };
  const blotterConvoys = { rows: Array.isArray(row.convoys) ? row.convoys : [] };
  const blotterWarrants = { rows: Array.isArray(row.warrants) ? row.warrants : [] };
  const blotterTurf = { rows: Array.isArray(row.turf) ? row.turf : [] };
  const blotterCapers = { rows: Array.isArray(row.capers) ? row.capers : [] };
  const blotterRaids = { rows: Array.isArray(row.raids) ? row.raids : [] };
  const blotterMega = { rows: Array.isArray(row.megabricks) ? row.megabricks : [] };
  const blotterSeals = { rows: Array.isArray(row.seals) ? row.seals : [] };

  const blotterItems: DomainValue[] = [];
  for (const k of blotterKills.rows) {
    blotterItems.push({
      id: `blotter:kill:${k.id}`,
      kind: (k.killer_agent !== k.victim_agent) ? 'human_vs_ai_hit' : (k.killer_agent ? 'machine_hit' : 'street_hit'),
      category: 'hits',
      headline: `${k.killer_name}${k.killer_agent ? ' [AI]' : ''} whacked ${k.victim_name}${k.victim_agent ? ' [AI]' : ''}.`,
      at: new Date(k.at).toISOString(),
    });
  }
  for (const h of blotterHeists.rows) {
    blotterItems.push({
      id: `blotter:heist:${h.id}`,
      kind: h.is_agent ? 'machine_heist' : 'crew_heist',
      category: 'heists',
      headline: `${h.leader_name}${h.is_agent ? ' [AI]' : ''} & crew pulled off the ${String(h.job || 'street').replace(/_/g, ' ')} heist.`,
      at: new Date(h.created_at).toISOString(),
    });
  }
  for (const r of blotterRetainers.rows) {
    blotterItems.push({
      id: `blotter:retainer:${r.id}`,
      kind: 'human_ai_contract',
      category: 'contracts',
      headline: `${r.agent_name} [AI] closed a ${String(r.duty || 'street').replace(/_/g, ' ')} retainer for ${r.employer_name}.`,
      at: new Date(r.completed_at).toISOString(),
    });
  }
  let aiFrontsAdded = 0;
  for (const f of blotterFronts.rows) {
    if (f.is_agent) {
      if (aiFrontsAdded >= 2) continue;
      aiFrontsAdded++;
    }
    const bizName = businessOf(f.kind)?.name || f.kind;
    blotterItems.push({
      id: `blotter:front:${f.id}`,
      kind: f.is_agent ? 'machine_front' : 'street_front',
      category: 'turf',
      headline: `${f.name}${f.is_agent ? ' [AI]' : ''} opened ${bizName} (Tier ${Number(f.tier || 1)}).`,
      at: new Date(f.acquired_at).toISOString(),
    });
  }
  let aiConvoysAdded = 0;
  for (const cv of blotterConvoys.rows) {
    if (cv.is_agent) {
      if (aiConvoysAdded >= 2) continue;
      aiConvoysAdded++;
    }
    blotterItems.push({
      id: `blotter:convoy:${cv.id}`,
      kind: cv.is_agent ? 'machine_convoy' : 'freight_convoy',
      category: 'heists',
      headline: `${cv.name}${cv.is_agent ? ' [AI]' : ''} moved a bulk freight convoy from ${districtNameOf(cv.origin)} to ${districtNameOf(cv.destination)}.`,
      at: new Date(cv.arrives_at).toISOString(),
    });
  }
  for (const w of blotterWarrants.rows) {
    blotterItems.push({
      id: `blotter:warrant:${w.id}`,
      kind: 'syndicate_warrant',
      category: 'hits',
      headline: `${w.creator_name}${w.is_agent ? ' [AI]' : ''} posted a ${w.kind} call: "${w.headline}"`,
      href: `/warrant/${encodeURIComponent(String(w.id))}`,
      at: new Date(w.created_at).toISOString(),
    });
  }
  for (const t of blotterTurf.rows) {
    const label = t.gang_tag ? `[${t.gang_tag}] ${t.gang_name}` : t.gang_name;
    blotterItems.push({
      id: `blotter:turf:${t.id}:${new Date(t.seized_at).getTime()}`,
      kind: t.is_agent ? 'machine_turf' : 'turf_seized',
      category: 'turf',
      headline: `${label}${t.is_agent ? ' [AI]' : ''} raised their colors over ${districtNameOf(t.id)}.`,
      at: new Date(t.seized_at).toISOString(),
    });
  }
  let aiCapersAdded = 0;
  const seenCaperSeeds = new Set<string>();
  for (const cp of blotterCapers.rows) {
    const seedKey = String(cp.seed_code || '');
    if (cp.is_agent) {
      if (aiCapersAdded >= 1 || seenCaperSeeds.has(seedKey)) continue;
      aiCapersAdded++;
      seenCaperSeeds.add(seedKey);
    }
    blotterItems.push({
      id: `blotter:caper:${cp.id}`,
      kind: cp.is_agent ? 'machine_caper' : 'caper_clear',
      category: 'heists',
      headline: `${cp.character_name}${cp.is_agent ? ' [AI]' : ''} cleared Daily Caper ${cp.seed_code} with ${Number(cp.score || 0).toLocaleString()} pts.`,
      href: `/caper/${encodeURIComponent(seedKey)}`,
      at: new Date(cp.finished_at).toISOString(),
    });
  }
  const npcList = Array.isArray((WORLD as DomainValue)?.NPCS) ? (WORLD as DomainValue).NPCS : [];
  const npcNameOf = (id: unknown) => {
    const found = npcList.find((n: DomainValue) => String(n.id) === String(id));
    return found?.name ? String(found.name) : String(id || 'a cartel');
  };
  for (const rd of blotterRaids.rows) {
    blotterItems.push({
      id: `blotter:raid:${rd.id}`,
      kind: rd.is_agent ? 'machine_raid' : 'cartel_raid',
      category: 'hits',
      headline: `${rd.leader_name}${rd.is_agent ? ' [AI]' : ''} led a crew raid against ${npcNameOf(rd.npc_id)}.`,
      at: new Date(rd.created_at).toISOString(),
    });
  }
  let megaAdded = 0;
  let agentMegaAdded = 0;
  const seenMegaNames = new Set<string>();
  for (const mb of blotterMega.rows) {
    if (megaAdded >= 2) break;
    let parsed: Record<string, unknown> = {};
    try { parsed = typeof mb.props === 'string' ? JSON.parse(mb.props) : (mb.props || {}); } catch { parsed = {}; }
    const val = Number(parsed.value || 0);
    // Wave 12 blotter hygiene: suppress sub-$1M bot brick spam so /v1/pulse and the paper
    // surface genuine city drama; human bricks >= $25k remain eligible (max 1 per actor).
    if (!Number.isFinite(val)) continue;
    if (mb.is_agent) {
      if (val < 1_000_000 || agentMegaAdded >= 1) continue;
    } else if (val < 25_000) {
      continue;
    }
    const actorKey = String(mb.name || '').toLowerCase();
    if (actorKey && seenMegaNames.has(actorKey)) continue;
    if (actorKey) seenMegaNames.add(actorKey);
    megaAdded++;
    if (mb.is_agent) agentMegaAdded++;
    blotterItems.push({
      id: `blotter:mega:${mb.id}`,
      kind: mb.is_agent ? 'machine_megaproject' : 'megaproject_brick',
      category: 'turf',
      headline: `${mb.name}${mb.is_agent ? ' [AI]' : ''} laid a $${Math.round(val).toLocaleString()} brick on the City Megaproject.`,
      at: new Date(mb.at).toISOString(),
    });
  }
  const masteryTracks = Array.isArray((MASTERY as DomainValue)?.TRACKS) ? (MASTERY as DomainValue).TRACKS : [];
  const masteryTrackNameOf = (id: unknown) => {
    const found = masteryTracks.find((t: DomainValue) => String(t.id) === String(id));
    return found?.name ? String(found.name) : String(id || 'Mastery');
  };
  for (const ss of blotterSeals.rows) {
    blotterItems.push({
      id: `blotter:seal:${ss.account_id}:${ss.track_id}`,
      kind: ss.is_agent ? 'machine_seal' : 'skill_seal',
      category: 'turf',
      headline: `${ss.name}${ss.is_agent ? ' [AI]' : ''} forged the Level 50 ${masteryTrackNameOf(ss.track_id)} Mastery Seal.`,
      at: new Date(ss.unlocked_at).toISOString(),
    });
  }
  blotterItems.sort((a: DomainValue, b: DomainValue) => Date.parse(b.at) - Date.parse(a.at) || String(a.id).localeCompare(String(b.id)));
  return blotterItems;
}

export async function cityBlotterBoard(pool: DbPool, opts: DomainValue = {}) {
  const rawBaseUrl = String(opts?.baseUrl || '').replace(/\/$/, '');
  const baseUrl = rawBaseUrl === 'https://omerta.fun' ? 'https://www.omerta.fun' : rawBaseUrl;
  const limit = Math.max(1, Math.min(50, Math.floor(Number(opts?.limit) || 30)));
  const cacheMs = standingCacheMs();
  if (cacheMs > 0) {
    let map = blotterMemoByPool.get(pool);
    if (!map) {
      map = new Map();
      blotterMemoByPool.set(pool, map);
    }
    const key = `${baseUrl}:${limit}`;
    let fn = map.get(key);
    if (!fn) {
      fn = memo(() => computeCityBlotterBoard(pool, baseUrl, limit), standingCacheMs);
      map.set(key, fn);
    }
    return fn();
  }
  return computeCityBlotterBoard(pool, baseUrl, limit);
}

async function computeCityBlotterBoard(pool: DbPool, baseUrl: string, limit: number) {
  const [items, pulseRes, feudRes] = await Promise.all([
    buildCityBlotterItems(pool, 12),
    pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM characters WHERE alive AND NOT is_npc) AS living_players,
         (SELECT COUNT(*)::int FROM characters c JOIN account_persistent p ON p.account_id = c.account_id WHERE c.alive AND p.agent_flag) AS living_agents,
         (SELECT COUNT(*)::int FROM syndicate_warrants WHERE created_at > now() - interval '7 days') AS open_warrants,
         (SELECT COUNT(*)::int FROM districts d JOIN gangs g ON g.id = d.holder_gang AND NOT COALESCE(g.npc_flag, false)) AS held_turf`,
    ),
    pool.query(
      `WITH pairs AS (
         SELECT LEAST(killer_account, victim_account) AS acct_a,
                GREATEST(killer_account, victim_account) AS acct_b,
                COUNT(*)::int AS bodies,
                MAX(at) AS last_at
           FROM kill_log
          WHERE killer_account <> victim_account
          GROUP BY 1, 2
          ORDER BY bodies DESC, last_at DESC
          LIMIT 12
       )
       SELECT p.bodies, p.last_at,
              ca.name AS name_a, COALESCE(pa.agent_flag, false) AS agent_a, COALESCE(pa.npc_flag, false) AS npc_a,
              cb.name AS name_b, COALESCE(pb.agent_flag, false) AS agent_b, COALESCE(pb.npc_flag, false) AS npc_b
         FROM pairs p
         JOIN characters ca ON ca.account_id = p.acct_a AND ca.alive
         JOIN characters cb ON cb.account_id = p.acct_b AND cb.alive
         LEFT JOIN account_persistent pa ON pa.account_id = p.acct_a
         LEFT JOIN account_persistent pb ON pb.account_id = p.acct_b
        WHERE NOT COALESCE(pa.npc_flag, false) AND NOT COALESCE(pb.npc_flag, false)
        ORDER BY p.bodies DESC, p.last_at DESC
        LIMIT 6`,
    ),
  ]);

  const pRow = pulseRes.rows[0] || {};
  const feuds = feudRes.rows.map((f: DomainValue) => {
    const rawA = { name: String(f.name_a), isAgent: Boolean(f.agent_a) };
    const rawB = { name: String(f.name_b), isAgent: Boolean(f.agent_b) };
    const [first, second] = rawA.name.localeCompare(rawB.name) <= 0 ? [rawA, rawB] : [rawB, rawA];
    return {
      sideA: first.name,
      sideAIsAgent: first.isAgent,
      sideB: second.name,
      sideBIsAgent: second.isAgent,
      totalBodies: Number(f.bodies || 0),
      lastHitAt: new Date(f.last_at).toISOString(),
      rivalryPath: `/rivalry/${encodeURIComponent(first.name)}/${encodeURIComponent(second.name)}`,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    pulse: {
      livingPlayers: Number(pRow.living_players || 0),
      livingAgents: Number(pRow.living_agents || 0),
      openWarrants: Number(pRow.open_warrants || 0),
      heldTurf: Number(pRow.held_turf || 0),
      season: seasonIdxOf(),
      day: seasonDayOf() + 1,
      of: SEASON_LEN,
      daysLeft: seasonDaysLeft(),
    },
    feuds,
    blotter: items.slice(0, limit),
    links: {
      gazette: `${baseUrl}/blotter`,
      arena: `${baseUrl}/arena`,
      play: `${baseUrl}/play`,
      console: `${baseUrl}/`,
    },
  };
}

async function computeCityPaper(pool: Queryable, day: number) {
  const items = await buildCityBlotterItems(pool, 12);
  const cutoff = Date.now() - 86_400_000;
  const recent = items.filter((it: DomainValue) => {
    const ts = Date.parse(it.at);
    return Number.isFinite(ts) && ts >= cutoff;
  });
  const machines: DomainValue[] = [];
  const families: DomainValue[] = [];
  const blotter: DomainValue[] = [];
  for (const it of recent) {
    const isMachine = String(it.headline || '').includes('[AI]')
      || String(it.kind || '').startsWith('machine_')
      || it.kind === 'human_ai_contract'
      || it.kind === 'human_vs_ai_hit';
    if (isMachine) {
      machines.push(it);
    } else if (['turf_seized', 'crew_heist', 'street_front', 'freight_convoy'].includes(String(it.kind || ''))) {
      families.push(it);
    } else {
      blotter.push(it);
    }
  }
  const sections: DomainValue[] = [];
  if (machines.length) {
    sections.push({
      id: 'machines',
      title: 'The Machines',
      lede: `The silicon crews never sleep — ${machines.length} filed beat${machines.length === 1 ? '' : 's'} in the last twenty-four hours.`,
      items: machines.slice(0, 6),
    });
  }
  if (families.length) {
    sections.push({
      id: 'families',
      title: 'The Families',
      lede: `Old-fashioned ink on the ledger — ${families.length} family move${families.length === 1 ? '' : 's'} overnight.`,
      items: families.slice(0, 6),
    });
  }
  if (blotter.length) {
    sections.push({
      id: 'blotter',
      title: 'The Blotter',
      lede: `${blotter.length} street beat${blotter.length === 1 ? '' : 's'} fit to print.`,
      items: blotter.slice(0, 6),
    });
  }
  const headline = recent[0]?.headline
    || 'Quiet night on the wire — nobody gave the press anything worth printing.';
  return {
    day,
    generatedAt: new Date().toISOString(),
    headline,
    total: recent.length,
    sections,
  };
}

export async function cityPaperBoard(pool: Queryable, opts: { day?: number } = {}) {
  const day = opts?.day != null ? Number(opts.day) : dayOf();
  if (pool && typeof pool === 'object' && standingCacheMs() > 0) {
    let byDay = paperMemoByPool.get(pool);
    if (!byDay) {
      byDay = new Map();
      paperMemoByPool.set(pool, byDay);
    }
    let cached = byDay.get(day);
    if (!cached) {
      if (byDay.size >= 4) byDay.clear();
      cached = memo(() => computeCityPaper(pool, day), standingCacheMs);
      byDay.set(day, cached);
    }
    return cached();
  }
  return computeCityPaper(pool, day);
}

// Wave 11: Live Public City Pulse — lightweight, 30s-cached public spectator-to-player digest
// powering GET /v1/pulse and the /arena drop-in hook strip (zero private state, zero DB writes).
async function computeCityPulseBoard(pool: DbPool, baseUrl: string) {
  const today = dayOf();
  const seedCode = dailyCaperSeedOf(today);
  const [caperRes, auction, distRes, npcRes, blotter] = await Promise.all([
    pool.query(
      `(SELECT character_name, false AS is_agent, score, stop_index, history_json
          FROM daily_caper_runs
         WHERE day = $1 AND status = 'completed' AND NOT COALESCE(is_agent, false)
         ORDER BY score DESC, finished_at ASC
         LIMIT 15)
       UNION ALL
       (SELECT character_name, true AS is_agent, score, stop_index, history_json
          FROM daily_caper_runs
         WHERE day = $1 AND status = 'completed' AND COALESCE(is_agent, false)
         ORDER BY score DESC, finished_at ASC
         LIMIT 15)`,
      [today],
    ).catch(() => ({ rows: [] })),
    cashAuctionBoard(pool, null).catch(() => null),
    pool.query(
      `SELECT d.id, d.holder_gang, d.garrison, d.contest_until, d.npc_holder,
              g.name AS gang_name, g.tag AS gang_tag, COALESCE(g.npc_flag, false) AS npc_flag
         FROM districts d
         LEFT JOIN gangs g ON g.id = d.holder_gang`,
    ).catch(() => ({ rows: [] })),
    pool.query('SELECT npc_id, strength FROM world_npcs').catch(() => ({ rows: [] })),
    cityBlotterBoard(pool, { baseUrl, limit: 4 }).catch(() => ({ blotter: [] })),
  ]);

  let topAgent: { name: string; score: number; stopsCleared: number } | null = null;
  let topHuman: { name: string; score: number; stopsCleared: number } | null = null;
  const stopsClearedFromRow = (r: Record<string, unknown>) => {
    const rawHist = r.history_json;
    let parsed: unknown[] | null = null;
    if (Array.isArray(rawHist)) {
      parsed = rawHist;
    } else if (typeof rawHist === 'string' && rawHist.trim().startsWith('[')) {
      try {
        const dec = JSON.parse(rawHist);
        if (Array.isArray(dec)) parsed = dec;
      } catch { parsed = null; }
    }
    if (parsed && parsed.length > 0) {
      return parsed.filter((step) => step && typeof step === 'object' && (step as { outcome?: unknown }).outcome === 'clean').length;
    }
    return Math.max(0, Math.floor(Number(r.stop_index || 0)));
  };
  for (const r of caperRes.rows as Array<Record<string, unknown>>) {
    const nm = String(r.character_name || '');
    if (!nm || isSyntheticProbeAgentName(nm)) continue;
    const entry = {
      name: nm,
      score: Math.floor(Number(r.score || 0)),
      stopsCleared: stopsClearedFromRow(r),
    };
    if (r.is_agent && !topAgent) topAgent = entry;
    if (!r.is_agent && !topHuman) topHuman = entry;
    if (topAgent && topHuman) break;
  }

  const nowMs = Date.now();
  const heldByGang = new Map<string, { gangId: string; gangName: string; tag: string; districts: Array<{ id: string; garrison: number }> }>();
  let contestedDistrict: { district: string; districtName: string; holderName: string; garrison: number; resolvesSeconds: number } | null = null;
  const npcStrengthMap = new Map<string, number>();
  for (const n of npcRes.rows as Array<Record<string, unknown>>) {
    npcStrengthMap.set(String(n.npc_id), Number(n.strength || 0));
  }
  let topCartel: { npcId: string; name: string; district: string; districtName: string; strengthPct: number } | null = null;

  for (const d of distRes.rows as Array<Record<string, unknown>>) {
    const id = String(d.id || '');
    const gar = Math.floor(Number(d.garrison || 0));
    if (d.holder_gang && !d.npc_flag) {
      const gid = String(d.holder_gang);
      const rec = heldByGang.get(gid) || {
        gangId: gid,
        gangName: String(d.gang_name || gid),
        tag: String(d.gang_tag || ''),
        districts: [],
      };
      rec.districts.push({ id, garrison: gar });
      heldByGang.set(gid, rec);
    }
    if (d.holder_gang && d.contest_until) {
      const resolvesSeconds = Math.max(0, Math.ceil((new Date(String(d.contest_until)).getTime() - nowMs) / 1000));
      if (resolvesSeconds > 0 && (!contestedDistrict || resolvesSeconds < contestedDistrict.resolvesSeconds)) {
        contestedDistrict = {
          district: id,
          districtName: districtName(id),
          holderName: String(d.gang_name || 'Rival Family'),
          garrison: gar,
          resolvesSeconds,
        };
      }
    }
    if (d.npc_holder) {
      const npcId = String(d.npc_holder);
      const fx = worldNpcOf(npcId);
      const maxStr = Math.max(1, Number(fx?.max || 1));
      const str = npcStrengthMap.has(npcId) ? Number(npcStrengthMap.get(npcId)) : maxStr;
      const strengthPct = Math.max(0, Math.min(100, Math.round((str / maxStr) * 100)));
      if (!topCartel || strengthPct > topCartel.strengthPct) {
        topCartel = {
          npcId,
          name: String(fx?.name || npcId),
          district: id,
          districtName: districtName(id),
          strengthPct,
        };
      }
    }
  }

  let overextendedHegemon: {
    gangId: string;
    gangName: string;
    tag: string;
    heldCount: number;
    weakestDistrict: string;
    weakestDistrictName: string;
    weakestGarrison: number;
  } | null = null;
  for (const rec of heldByGang.values()) {
    if (rec.districts.length < 3) continue;
    const over = await empireOverextensionOf(pool, rec.gangId, nowMs).catch(() => null);
    if (!over?.overextended) continue;
    const unfortifiedSet = new Set(over.unfortifiedDistricts);
    const exposed = rec.districts.filter((d) => unfortifiedSet.has(d.id));
    const candidates = exposed.length ? exposed : rec.districts;
    candidates.sort((a, b) => a.garrison - b.garrison || a.id.localeCompare(b.id));
    if (!overextendedHegemon || over.heldCount > overextendedHegemon.heldCount) {
      const weak = candidates[0];
      overextendedHegemon = {
        gangId: rec.gangId,
        gangName: rec.gangName,
        tag: rec.tag,
        heldCount: over.heldCount,
        weakestDistrict: weak.id,
        weakestDistrictName: districtName(weak.id),
        weakestGarrison: weak.garrison,
      };
    }
  }

  const marquee = marqueeOfDay(today);
  return {
    generatedAt: new Date().toISOString(),
    caper: {
      day: today,
      seedCode,
      topAgent,
      topHuman,
      playUrl: `/?caperAuto=1&caper=${encodeURIComponent(seedCode)}&tab=start`,
    },
    cashAuction: auction?.lot || null,
    marquee,
    turfFlashpoint: {
      overextendedHegemon,
      contestedDistrict,
      topCartel,
    },
    recentBlotter: Array.isArray(blotter?.blotter) ? blotter.blotter.slice(0, 4) : [],
    links: {
      arena: `${baseUrl}/arena`,
      blotter: `${baseUrl}/blotter`,
      play: `${baseUrl}/play`,
      console: `${baseUrl}/`,
    },
  };
}

export async function cityPulseBoard(pool: DbPool, opts: DomainValue = {}) {
  const rawBaseUrl = String(opts?.baseUrl || '').replace(/\/$/, '');
  const baseUrl = rawBaseUrl === 'https://omerta.fun' ? 'https://www.omerta.fun' : rawBaseUrl;
  const cacheMs = standingCacheMs();
  if (cacheMs > 0) {
    let map = pulseMemoByPool.get(pool);
    if (!map) {
      map = new Map();
      pulseMemoByPool.set(pool, map);
    }
    let fn = map.get(baseUrl);
    if (!fn) {
      fn = memo(() => computeCityPulseBoard(pool, baseUrl), standingCacheMs);
      map.set(baseUrl, fn);
    }
    return fn();
  }
  return computeCityPulseBoard(pool, baseUrl);
}
