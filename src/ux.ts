import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from './types.ts';
// UX companion boards, Crew Planning/Community rooms, Mentor Subjects, Investigations,
// Story Reader, Questing Legacy & Community Mystery Workshop (Wave 23 #63).
// Read/metadata surfaces only — zero §10.4 currency mutations.
import crypto from 'node:crypto';
import { GameError, assertStreetActor, cleanText, effectiveStat, gainRespect } from './game.ts';
import {
  ASSETS,
  CRIMES,
  DISTRICTS,
  DUELS,
  ENDGAME_MILESTONES,
  FIRST_SESSION_GRACE,
  HOT_LOOT_CONFIG,
  HOT_LOOT_SETS,
  M3,
  MARKET,
  MENTOR,
  PACING,
  ROAD_TO_30_MILESTONES,
  SKILLS,
  SYNDICATE_SYNERGIES,
  activeGearOf,
  activeSyndicateSynergies,
  assetStat,
  cleanHandsRankOf,
  dayOf,
  duelDivisionOf,
  effStat,
  gearStat,
  levelOf,
  rankIdxOf,
  safeHoused,
  skillOf,
  witproActive,
} from './rules.ts';
import { readPlayerIntel } from './playerintel.ts';
import { getDaily } from './growth.ts';
import { hustleBoard } from './hustle.ts';
import { dailyCaperSeedOf } from './caper.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';
import { inventoryBoard } from './items.ts';
import {
  ITEM_TEMPLATES,
  activeTimedWorldGraphs,
  loadMysteryProjection,
  mysteryCatalogForCharacter,
  resolveMysteryGraph,
} from './worldgraph.ts';

const safeJson = <T>(raw: DomainValue, fallback: T): T => {
  if (raw != null && typeof raw === 'object') return raw as T;
  try {
    const parsed = JSON.parse(String(raw || ''));
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
};

const escXml = (v: DomainValue) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c] || c));

const safeStr = (v: unknown) => {
  if (typeof v !== 'string') return '';
  if (v.includes('\0')) throw new GameError('bad_request', 'Invalid control character in input.');
  return v.trim();
};

const safeNum = (v: unknown, fallback = 0) => {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  return Number.isFinite(n) ? n : fallback;
};

const clampStr = (v: DomainValue, max: number) => {
  if (typeof v !== 'string') return '';
  return [...cleanText(v).trim()].slice(0, max).join('').trim();
};

// ── 1. TACTICS & BUILD COMPARISON (/v1/ux/tactics) ──────────────────────────────────────────────
// Uses the exact same statEdge, L35+ curve, M3.CRIME_APPROACHES multipliers, and real-seconds jail floor as doCrime().
function crimeEstimate(
  crime: DomainValue,
  stats: { muscle: number; cunning: number; speed: number },
  lvl: number,
  favorBonus = 0,
  isHuman = true,
) {
  const cs = M3.CRIME_STAT;
  const rIdx = rankIdxOf(lvl);
  const crimeLvl = Number(crime.lvl || 1);
  const crimeBase = Number(crime.base ?? 0.48);
  const rawJail = Number(crime.jail || 0);
  const baseJailS = rawJail > 0 ? Math.max(rawJail, PACING.CRIME_JAIL_FLOOR_S) : 0;
  const alleySlip = isHuman && lvl <= FIRST_SESSION_GRACE.NO_JAIL_MAX_LVL;
  const rookieGrace = isHuman && lvl < FIRST_SESSION_GRACE.MAX_LEVEL ? FIRST_SESSION_GRACE.JAIL_MULT : 1;
  const rankJailMult = rIdx >= 5 ? 0.8 : 1;

  return Object.values(M3.CRIME_APPROACHES || {}).map((ap: DomainValue) => {
    let statEdge = Number(stats.cunning || 5) * cs.CUN + Number(stats.speed || 5) * cs.SPD - cs.OFFSET;
    if (crimeLvl >= 35) {
      if (statEdge < 0.22) {
        const buildPower = Number(stats.cunning || 5) + Number(stats.speed || 5)
          + (ap.id === 'loud' ? Number(stats.muscle || 5) * 0.6 : 0);
        const lift = Math.min(0.22 - statEdge, Math.max(0, buildPower - 15) / (buildPower + 90) * 0.16);
        statEdge = Math.min(0.22, statEdge + lift);
      } else if (statEdge > 0.45) {
        statEdge = 0.45 + (statEdge - 0.45) * 0.45;
      }
    }
    const prob = Math.max(0, Math.min(0.97, (crimeBase + statEdge + (rIdx >= 9 ? 0.02 : 0) + favorBonus) * Number(ap.successMult || 1)));
    const jailSeconds = (alleySlip || baseJailS === 0)
      ? 0
      : Math.round(baseJailS * rankJailMult * Number(ap.jailMult || 1) * rookieGrace);
    return {
      approach: String(ap.id),
      probability: Math.round(prob * 1000) / 1000,
      jailSeconds,
      baseJailSeconds: baseJailS,
    };
  });
}

function parseListParam(raw: DomainValue): string[] | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (s === 'none') return [];
  return [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))].slice(0, 32);
}

function parseStrictInt(raw: DomainValue): number {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : NaN;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) return NaN;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : NaN;
  }
  return NaN;
}

export async function tacticsBoard(client: Queryable, ch: CharacterRecord, h: ActionContext, query: DomainValue = {}) {
  const ownedAssets: string[] = Array.isArray(h?.owned?.assets) ? h.owned.assets.map(String) : [];
  const ownedGear: string[] = Array.isArray(h?.owned?.gear) ? h.owned.gear.map(String) : [];
  const knownSkills: string[] = h?.owned?.skills ? [...h.owned.skills].map(String) : [];
  const lvl = levelOf(Number(ch.respect || 0));

  const extractedRows = (await client.query(
    `SELECT gear_id FROM vouchers WHERE account_id=$1 AND kind='gear' AND status IN ('signed','claimed') AND gear_id IS NOT NULL`,
    [ch.account_id],
  )).rows;
  const extractedSet = new Set(extractedRows.map((r: DomainValue) => String(r.gear_id)));

  const actualGear = activeGearOf(ownedGear, ch.gear_loadout, 3);
  const reqGear = parseListParam(query?.gear);
  const proposedGear = reqGear !== null ? reqGear.filter((id) => MARKET.some((m: DomainValue) => m.id === id)).slice(0, 3) : actualGear;

  const reqSkills = parseListParam(query?.skills);
  const proposedSkills = reqSkills !== null ? reqSkills.filter((id) => Boolean(skillOf(id))) : knownSkills;

  const hotFx = h?.owned?.hotLootFx || {};
  const actualStats = {
    muscle: effectiveStat(ch, 'muscle', h?.owned, { pvpScale: 1 }),
    cunning: effectiveStat(ch, 'cunning', h?.owned, { pvpScale: 1 }),
    speed: effectiveStat(ch, 'speed', h?.owned, { pvpScale: 1 }),
  };
  const proposedStats = {
    muscle: Number(ch.muscle || 5) + assetStat(ownedAssets, 'muscle') + gearStat(proposedGear, 'muscle') + Number(hotFx.muscle || 0),
    cunning: Number(ch.cunning || 5) + assetStat(ownedAssets, 'cunning') + gearStat(proposedGear, 'cunning') + Number(hotFx.cunning || 0),
    speed: Number(ch.speed || 5) + assetStat(ownedAssets, 'speed') + gearStat(proposedGear, 'speed') + Number(hotFx.speed || 0),
  };

  const conflicts: string[] = [];
  const fromLevel = Math.min(20, Math.max(0, Math.floor(lvl / Number(SKILLS.LVL_PER_POINT || 4))));
  const prestigeBonus = Math.min(
    Number(SKILLS.PRESTIGE_POINT_MAX || 0),
    Math.max(0, Math.floor(Number(h?.acct?.prestige || 0) / Number(SKILLS.PRESTIGE_PER_POINT || 1))),
  );
  const totalBudget = fromLevel + prestigeBonus;
  let proposedCost = 0;
  for (const sid of proposedSkills) {
    const sk = skillOf(sid);
    if (!sk) continue;
    proposedCost += Number(sk.cost || 1);
    const parent = (SKILLS.TREE || []).find((s: DomainValue) => s.branch === sk.branch && Number(s.tier) === Number(sk.tier) - 1);
    if (parent && !proposedSkills.includes(parent.id)) {
      conflicts.push(`${sk.name} requires ${parent.name}.`);
    }
  }
  if (reqSkills !== null && proposedCost > totalBudget) {
    conflicts.push(`Proposed skills require ${proposedCost} skill points.`);
  }

  const openingUpgrades = ASSETS
    .filter((a: DomainValue) => ['muscle', 'cunning', 'speed'].includes(a.stat) && Number(a.boost) > 0 && Number(a.price) > 0 && !ownedAssets.includes(a.id))
    .sort((a: DomainValue, b: DomainValue) => Number(a.price) - Number(b.price))
    .slice(0, 6)
    .map((a: DomainValue) => {
      const price = Number(a.price);
      const fee = Math.ceil(price * 0.01);
      const tax = Math.ceil(price * 0.01);
      return {
        id: a.id,
        name: a.name,
        stat: a.stat,
        boost: Number(a.boost),
        cost: { price, fee, tax, total: price + fee + tax },
      };
    });

  const catalog = MARKET.map((m: DomainValue) => ({
    id: m.id,
    name: m.name,
    stat: m.stat,
    boost: Number(m.boost || 0),
    owned: ownedGear.includes(m.id),
    extracted: extractedSet.has(m.id),
  }));

  const jobs = CRIMES
    .filter((c: DomainValue) => Number(c.lvl || 1) <= Math.max(10, lvl + 5))
    .slice(0, 8)
    .map((c: DomainValue) => {
      const fBonus = Number(h?.owned?.tactical?.favorJobsLeft || 0) > 0
        && (h?.owned?.tactical?.favorMaxLvl == null || Number(c.lvl || 1) <= Number(h.owned.tactical.favorMaxLvl))
        ? Number(h?.owned?.tactical?.favorBonus || 0) : 0;
      const isHuman = !h?.acct?.agent_flag;
      return {
        id: c.id,
        name: c.name,
        level: Number(c.lvl || 1),
        actual: crimeEstimate(c, actualStats, lvl, fBonus, isHuman),
        proposed: crimeEstimate(c, proposedStats, lvl, fBonus, isHuman),
        ...(fBonus > 0 ? { fixerFavorBonus: fBonus } : {}),
      };
    });

  const activeSetId = (h?.owned?.hotLootFx as { activeSet?: { id?: string } | null } | undefined)?.activeSet?.id || null;
  const reqSetRaw = typeof query?.set === 'string' ? query.set.trim().toLowerCase() : '';
  const proposedSetId = reqSetRaw && Object.hasOwn(HOT_LOOT_SETS as Record<string, unknown>, reqSetRaw) ? reqSetRaw : activeSetId;
  const synergyStatus = SYNDICATE_SYNERGIES.map((syn) => {
    const hasSkill = proposedSkills.includes(syn.reqSkill);
    const hasSet = !syn.reqSet || proposedSetId === syn.reqSet;
    return {
      ...syn,
      unlocked: hasSkill && hasSet,
      missingSkill: !hasSkill,
      missingSet: !hasSet,
    };
  });
  const activeSynergiesNow = activeSyndicateSynergies({
    activeSetId,
    skills: h?.owned?.skills || null,
    heat: Number(ch.heat || 0),
    cleanStreak: Number(h?.acct?.clean_streak || 0),
  });

  return {
    tactics: {
      characterId: ch.id,
      generatedAt: new Date().toISOString(),
      openingUpgrades,
      loadout: {
        actual: actualGear,
        proposed: proposedGear,
        actualStats,
        proposedStats,
        catalog,
      },
      skills: {
        known: knownSkills,
        proposed: proposedSkills,
        conflicts,
      },
      synergies: {
        activeSetId,
        proposedSetId,
        activeNow: activeSynergiesNow.map((s) => s.id),
        catalog: synergyStatus,
      },
      jobs,
    },
  };
}

// ── 1B. BUILD SHARE CODES (/v1/ux/tactics/share & /v1/ux/tactics/code/:code) ────────────────────
const SHORT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeSixCharCode(): string {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += SHORT_CODE_ALPHABET[bytes[i] % SHORT_CODE_ALPHABET.length];
  return out;
}

export async function createBuildCode(
  client: PoolClientLike,
  ch: CharacterRecord,
  h: ActionContext,
  body: Record<string, unknown> = {},
) {
  const title = clampStr(body.title, 60) || `${ch.name}’s Loadout`;
  const ownedGear: string[] = Array.isArray(h?.owned?.gear) ? h.owned.gear.map(String) : [];
  const rawGear = Array.isArray(body.gear) ? body.gear.map(String) : activeGearOf(ownedGear, ch.gear_loadout, 3);
  const gear = [...new Set(rawGear)].filter((id) => MARKET.some((m: { id: string }) => m.id === id)).slice(0, 3);
  const rawSkills = Array.isArray(body.skills)
    ? body.skills.map(String)
    : (h?.owned?.skills ? [...h.owned.skills].map(String) : []);
  const skills = [...new Set(rawSkills)].filter((id) => Boolean(skillOf(id))).slice(0, 16);
  const activeSetId = (h?.owned?.hotLootFx as { activeSet?: { id?: string } | null } | undefined)?.activeSet?.id || null;
  const setRaw = typeof body.set === 'string' ? body.set.trim().toLowerCase() : '';
  const hotLootSet = setRaw && Object.hasOwn(HOT_LOOT_SETS as Record<string, unknown>, setRaw) ? setRaw : activeSetId;
  const payload = {
    path: ch.path || null,
    gear,
    skills,
    hotLootSet,
    synergies: SYNDICATE_SYNERGIES.filter((s) =>
      skills.includes(s.reqSkill) && (!s.reqSet || hotLootSet === s.reqSet),
    ).map((s) => s.id),
  };

  let code = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = makeSixCharCode();
    const exists = (await client.query('SELECT 1 FROM ux_build_codes WHERE code=$1', [candidate])).rows[0];
    if (!exists) { code = candidate; break; }
  }
  if (!code) throw new GameError('contention', 'Could not allocate a build code. Try again.');

  await client.query(
    `INSERT INTO ux_build_codes (code, author_account_id, author_name, title, payload_json)
     VALUES ($1,$2,$3,$4,$5)`,
    [code, ch.account_id, ch.name, title, JSON.stringify(payload)],
  );
  await h.track(client, ch.account_id, 'build_code_share', { code });
  return {
    ok: true,
    code,
    displayCode: `BLD-${code}`,
    title,
    payload,
  };
}

export async function resolveBuildCode(db: Queryable, rawCode: unknown) {
  const code = String(rawCode || '').trim().toUpperCase().replace(/^BLD-/, '').replace(/[^A-Z0-9]/g, '');
  if (code.length !== 6) throw new GameError('bad_code', 'Build codes are 6 characters (for example, BLD-7K3M9Q).');
  const row = (await db.query('SELECT * FROM ux_build_codes WHERE code=$1', [code])).rows[0] as {
    code: string;
    author_name: string;
    title: string;
    payload_json: string;
    uses: number;
    created_at: string | Date;
  } | undefined;
  if (!row) throw new GameError('not_found', 'No saved loadout matches that build code.');
  const payload = safeJson<{
    path?: string | null;
    gear?: string[];
    skills?: string[];
    hotLootSet?: string | null;
    synergies?: string[];
  }>(row.payload_json, {});
  return {
    found: true,
    code: row.code,
    displayCode: `BLD-${row.code}`,
    title: row.title,
    authorName: row.author_name,
    uses: Number(row.uses || 0),
    createdAt: new Date(row.created_at).toISOString(),
    build: {
      path: payload.path || null,
      gear: Array.isArray(payload.gear) ? payload.gear : [],
      skills: Array.isArray(payload.skills) ? payload.skills : [],
      hotLootSet: payload.hotLootSet || null,
      synergies: Array.isArray(payload.synergies) ? payload.synergies : [],
    },
  };
}

// ── 1C. 3-HORIZON NEAR-MISS RAIL (/v1/ux/horizons) ──────────────────────────────────────────────
export interface HorizonBar {
  id: string;
  horizon: 'now' | 'tonight' | 'season';
  eyebrow: string;
  title: string;
  current: number;
  target: number;
  pct: number;
  nearMiss: boolean;
  detail: string;
  tab: string;
  cta: string;
}

export async function horizonsBoard(db: Queryable, ch: CharacterRecord, h: ActionContext) {
  const lvl = levelOf(Number(ch.respect || 0));
  const curRep = Number(ch.respect || 0);
  const respectForLevel = (targetLvl: number) => Math.max(0, Math.pow(Math.max(0, targetLvl - 1), 2) * Number(PACING.LEVEL_DIVISOR || 10));
  const floorRep = respectForLevel(lvl);
  const nextRep = respectForLevel(lvl + 1);
  const lvlSpan = Math.max(1, nextRep - floorRep);
  const lvlPct = Math.max(0, Math.min(100, Math.round(((curRep - floorRep) / lvlSpan) * 100)));

  const [daily, hustle, pityRow, caperTodayRow] = await Promise.all([
    getDaily(db as PoolClientLike, ch.id).catch(() => ({ jobs: [] })),
    hustleBoard(ch, db as PoolClientLike).catch(() => ({ done: true, step: 3, what: '' })),
    db.query('SELECT hot_loot_pity FROM character_tactical_state WHERE actor_id=$1', [String(ch.id)]).then((r) => r.rows[0] as { hot_loot_pity?: number } | undefined).catch(() => undefined),
    db.query(
      'SELECT stop_index, status, score FROM daily_caper_runs WHERE account_id=$1 AND seed_code=$2 ORDER BY score DESC LIMIT 1',
      [ch.account_id, dailyCaperSeedOf()],
    ).then((r) => r.rows[0] as { stop_index?: number; status?: string; score?: number } | undefined).catch(() => undefined),
  ]);

  // Horizon 1: NOW (2-minute micro goal)
  const openContracts = (Array.isArray(daily?.jobs) ? daily.jobs : []).filter((j: { claimed?: boolean; goal?: number; progress?: number }) => !j.claimed && Number(j.goal || 0) > 0);
  openContracts.sort((a: { progress?: number; goal?: number }, b: { progress?: number; goal?: number }) =>
    (Number(b.progress || 0) / Math.max(1, Number(b.goal || 1))) - (Number(a.progress || 0) / Math.max(1, Number(a.goal || 1))));
  const topContract = openContracts[0] as { name?: string; progress?: number; goal?: number; tab?: string } | undefined;
  const pityMax = Number(HOT_LOOT_CONFIG.PITY_MAX || 8);
  const pityCur = Math.min(pityMax, Math.max(0, Number(pityRow?.hot_loot_pity || 0)));
  const pityPct = Math.round((pityCur / Math.max(1, pityMax)) * 100);
  const contractPct = topContract ? Math.min(100, Math.round((Number(topContract.progress || 0) / Math.max(1, Number(topContract.goal || 1))) * 100)) : -1;

  let nowBar: HorizonBar;
  if (topContract && contractPct >= pityPct) {
    const cur = Math.min(Number(topContract.goal || 1), Number(topContract.progress || 0));
    const goal = Math.max(1, Number(topContract.goal || 1));
    nowBar = {
      id: 'horizon:now:contract',
      horizon: 'now',
      eyebrow: 'NOW · 2 MIN',
      title: String(topContract.name || 'Daily Contract'),
      current: cur,
      target: goal,
      pct: contractPct,
      nearMiss: contractPct >= 65,
      detail: cur >= goal ? 'Ready to collect!' : `${goal - cur} more to clear`,
      tab: String(topContract.tab || 'streets'),
      cta: cur >= goal ? 'Collect' : 'Work it',
    };
  } else if (pityCur > 0) {
    nowBar = {
      id: 'horizon:now:pity',
      horizon: 'now',
      eyebrow: 'NOW · 2 MIN',
      title: 'Hot Loot Tip-Off Pity',
      current: pityCur,
      target: pityMax,
      pct: pityPct,
      nearMiss: pityPct >= 65,
      detail: `${Math.max(1, pityMax - pityCur)} Go Loud job${pityMax - pityCur === 1 ? '' : 's'} to guaranteed drop`,
      tab: 'streets',
      cta: 'Go Loud',
    };
  } else {
    const stopsDone = Math.min(5, Number(caperTodayRow?.stop_index || 0));
    const cPct = Math.round((stopsDone / 5) * 100);
    nowBar = {
      id: 'horizon:now:caper',
      horizon: 'now',
      eyebrow: 'NOW · 3 MIN',
      title: `Daily Caper · ${dailyCaperSeedOf()}`,
      current: stopsDone,
      target: 5,
      pct: cPct,
      nearMiss: cPct >= 60,
      detail: caperTodayRow?.status === 'completed'
        ? `Posted ${Number(caperTodayRow.score || 0)} pts — beat your best`
        : `${5 - stopsDone} stops left on today’s seed`,
      tab: 'start',
      cta: 'Run Caper',
    };
  }

  // Horizon 2: TONIGHT (15-45 min session goal)
  const claimedRoad = h?.owned?.roadMilestonesClaimed instanceof Set ? h.owned.roadMilestonesClaimed : new Set<number>();
  const nextRoad = ROAD_TO_30_MILESTONES.find((m) => !claimedRoad.has(Number(m.level)));
  let tonightBar: HorizonBar;
  if (!hustle.done && Number(hustle.step || 0) >= 1) {
    const step = Math.min(3, Number(hustle.step || 0));
    const pct = Math.round((step / 3) * 100);
    tonightBar = {
      id: 'horizon:tonight:hustle',
      horizon: 'tonight',
      eyebrow: 'TONIGHT · SESSION',
      title: "Tonight's Hustle",
      current: step,
      target: 3,
      pct,
      nearMiss: pct >= 65,
      detail: `Step ${step + 1}/3 — ${String(hustle.what || 'Finish the run')}`,
      tab: 'streets',
      cta: 'Continue Hustle',
    };
  } else if (nextRoad && lvlPct < 75 && lvl >= Number(nextRoad.level) - 3) {
    const pct = Math.min(100, Math.round((lvl / Number(nextRoad.level)) * 100));
    tonightBar = {
      id: `horizon:tonight:road:${nextRoad.level}`,
      horizon: 'tonight',
      eyebrow: 'TONIGHT · ROAD TO 30',
      title: `L${nextRoad.level} ${nextRoad.title}`,
      current: lvl,
      target: Number(nextRoad.level),
      pct,
      nearMiss: pct >= 75,
      detail: lvl >= Number(nextRoad.level) ? 'Claim your Hot Loot drop!' : `${Number(nextRoad.level) - lvl} level(s) to ${nextRoad.rewardLabel}`,
      tab: 'streets',
      cta: lvl >= Number(nextRoad.level) ? 'Claim Drop' : 'Push Levels',
    };
  } else {
    tonightBar = {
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
  }

  // Horizon 3: THIS SEASON / LONG-TERM META
  const nextEndgame = ENDGAME_MILESTONES.find((m) => lvl < m.level) || ENDGAME_MILESTONES[ENDGAME_MILESTONES.length - 1];
  const curElo = Number(ch.duel_elo || DUELS.ELO_START);
  const curDiv = duelDivisionOf(curElo);
  const nextDiv = (DUELS.DIVISIONS as Array<{ name: string; min: number }>).find((d) => d.min > curElo) || null;
  let seasonBar: HorizonBar;
  if (nextDiv && curElo > DUELS.ELO_START) {
    const span = Math.max(1, nextDiv.min - Number(curDiv.min || 0));
    const pct = Math.max(0, Math.min(100, Math.round(((curElo - Number(curDiv.min || 0)) / span) * 100)));
    seasonBar = {
      id: `horizon:season:duel:${nextDiv.name}`,
      horizon: 'season',
      eyebrow: 'SEASON · LEGACY',
      title: `Dueling Division · ${nextDiv.name}`,
      current: curElo,
      target: nextDiv.min,
      pct,
      nearMiss: pct >= 75,
      detail: `${nextDiv.min - curElo} ELO to promote out of ${curDiv.name}`,
      tab: 'pvp',
      cta: 'Duel Ladder',
    };
  } else {
    const targetLvl = Number(nextEndgame.level);
    const pct = Math.min(100, Math.round((lvl / Math.max(1, targetLvl)) * 100));
    seasonBar = {
      id: `horizon:season:endgame:${targetLvl}`,
      horizon: 'season',
      eyebrow: 'SEASON · LEGACY',
      title: `L${targetLvl} ${nextEndgame.prestigeTitle}`,
      current: lvl,
      target: targetLvl,
      pct,
      nearMiss: pct >= 75,
      detail: `${Math.max(0, targetLvl - lvl)} levels to unlock ${nextEndgame.title}`,
      tab: 'life',
      cta: 'Career Ladder',
    };
  }

  const cleanStreak = Number(h?.acct?.clean_streak || 0);
  const cleanBest = Number(h?.acct?.clean_streak_best || 0);
  return {
    horizons: [nowBar, tonightBar, seasonBar],
    cleanHands: {
      streak: cleanStreak,
      best: cleanBest,
      rank: cleanHandsRankOf(cleanBest).title,
    },
  };
}

// ── 2. CREW / FAMILY MEMBERSHIP HELPER ──────────────────────────────────────────────────────────
async function loadCrewContext(db: Queryable, ch: CharacterRecord, rawScope: DomainValue = 'auto') {
  const scope = rawScope === 'family' ? 'family' : rawScope === 'crew' ? 'crew' : 'auto';
  if (scope !== 'family') {
    const row = (await db.query(
      `SELECT c.id, c.name, c.leader_account
         FROM crew_members m
         JOIN crews c ON c.id = m.crew_id
        WHERE m.account_id=$1
        LIMIT 1`,
      [ch.account_id],
    )).rows[0];
    if (row) {
      const memberRows = (await db.query(
        `SELECT m.account_id, m.name AS snap_name, c.id AS character_id, c.name AS live_name
           FROM crew_members m
           LEFT JOIN characters c ON c.account_id = m.account_id AND c.alive
          WHERE m.crew_id=$1
          ORDER BY m.joined_at ASC`,
        [row.id],
      )).rows;
      const members = memberRows.map((m: DomainValue) => ({
        accountId: m.account_id,
        characterId: m.character_id || null,
        name: m.live_name || m.snap_name,
        mine: m.account_id === ch.account_id,
        leader: m.account_id === row.leader_account,
      }));
      return {
        scope: 'crew' as const,
        crew: { id: row.id, name: row.name, scope: 'crew' as const, leader: row.leader_account === ch.account_id, leaderAccount: row.leader_account },
        members,
      };
    }
    if (scope === 'crew') return null;
  }
  const gangRow = (await db.query(
    `SELECT g.id, g.name, gm.role
       FROM gang_members gm
       JOIN gangs g ON g.id = gm.gang_id
      WHERE gm.character_id=$1
      LIMIT 1`,
    [ch.id],
  )).rows[0];
  if (!gangRow) return null;
  const gMembers = (await db.query(
    `SELECT c.account_id, c.id AS character_id, c.name, gm.role
       FROM gang_members gm
       JOIN characters c ON c.id = gm.character_id AND c.alive
      WHERE gm.gang_id=$1
      ORDER BY CASE gm.role WHEN 'boss' THEN 0 WHEN 'underboss' THEN 1 ELSE 2 END, c.respect DESC`,
    [gangRow.id],
  )).rows;
  const boss = gMembers.find((m: DomainValue) => m.role === 'boss');
  const members = gMembers.map((m: DomainValue) => ({
    accountId: m.account_id,
    characterId: m.character_id || null,
    name: m.name,
    mine: m.account_id === ch.account_id,
    leader: m.role === 'boss' || m.role === 'underboss',
  }));
  return {
    scope: 'family' as const,
    crew: {
      id: `family:${gangRow.id}`,
      rawGangId: gangRow.id,
      name: gangRow.name,
      scope: 'family' as const,
      leader: gangRow.role === 'boss' || gangRow.role === 'underboss',
      leaderAccount: boss?.account_id || ch.account_id,
    },
    members,
  };
}

async function loadCrewOperations(db: Queryable, ctx: { crew: { id: string; name: string }; members: DomainValue[] }) {
  const ops: DomainValue[] = [];
  const worldRows = (await db.query(
    `SELECT id, graph_id, operation_node_id, status, created_at
       FROM world_operations
      WHERE crew_id=$1
      ORDER BY updated_at DESC LIMIT 12`,
    [ctx.crew.id],
  )).rows;
  for (const op of worldRows) {
    const roleRows = (await db.query(
      'SELECT role_id, account_id, character_id FROM world_operation_roles WHERE operation_id=$1',
      [op.id],
    )).rows;
    const nodeRows = (await db.query(
      'SELECT node_id, state FROM world_operation_node_state WHERE operation_id=$1',
      [op.id],
    )).rows;
    const contribRows = (await db.query(
      'SELECT role_id, node_id FROM world_operation_contributions WHERE operation_id=$1',
      [op.id],
    )).rows;
    const contribByRole = new Map<string, number>();
    for (const c of contribRows) contribByRole.set(String(c.role_id), (contribByRole.get(String(c.role_id)) || 0) + 1);
    const completedSteps = nodeRows.filter((n: DomainValue) => n.state === 'completed').map((n: DomainValue) => String(n.node_id));
    ops.push({
      id: String(op.id),
      title: String(op.operation_node_id || op.graph_id || op.id).replace(/[_:-]+/g, ' '),
      status: String(op.status || 'forming'),
      roles: roleRows.map((r: DomainValue) => ({
        title: String(r.role_id).replace(/[_:-]+/g, ' '),
        filled: Boolean(r.character_id),
        contributions: contribByRole.get(String(r.role_id)) || 0,
      })),
      nodes: nodeRows.map((n: DomainValue) => ({
        id: String(n.node_id),
        type: 'operation_step',
        title: String(n.node_id).replace(/[_:-]+/g, ' '),
        status: String(n.state || 'open'),
      })),
      summary: {
        contributionCount: contribRows.length,
        completedSteps,
        awaitedSteps: [],
      },
    });
  }
  const memberCharIds = ctx.members.map((m: DomainValue) => m.characterId).filter(Boolean);
  if (memberCharIds.length) {
    const placeholders = memberCharIds.map((_: DomainValue, i: number) => `$${i + 1}`).join(',');
    const heistRows = (await db.query(
      `SELECT id, job, leader_character, status, created_at
         FROM crew_heists
        WHERE leader_character IN (${placeholders})
        ORDER BY created_at DESC LIMIT 8`,
      memberCharIds,
    )).rows;
    for (const h of heistRows) {
      const hm = (await db.query('SELECT character_id, role FROM crew_heist_members WHERE heist_id=$1', [h.id])).rows;
      const status = h.status === 'done' ? 'completed' : h.status === 'abandoned' ? 'abandoned' : 'forming';
      ops.push({
        id: `heist:${h.id}`,
        title: `Heist · ${String(h.job || 'Crew job').replace(/[_:-]+/g, ' ')}`,
        status,
        roles: hm.map((m: DomainValue) => ({
          title: String(m.role || 'crew'),
          filled: Boolean(m.character_id),
          contributions: status === 'completed' ? 1 : 0,
        })),
        nodes: [],
        summary: {
          contributionCount: status === 'completed' ? hm.length : 0,
          completedSteps: status === 'completed' ? [String(h.job || 'execution')] : [],
          awaitedSteps: status === 'forming' ? ['Fill seats and execute'] : [],
        },
      });
    }
  }
  return ops;
}

// ── 3. CREW / FAMILY PLANNING WORKSPACE (/v1/ux/crew-workspace) ─────────────────────────────────
const WORKSPACE_SIGNAL_KINDS = new Set(['readiness', 'pledge', 'presence']);
const MAX_OPEN_WORKSPACE_NOTES_PER_CREW = 40;
const MAX_OPEN_WORKSPACE_NOTES_PER_MEMBER = 15;

export async function crewWorkspaceBoard(db: Queryable, ch: CharacterRecord, opts: DomainValue = {}) {
  const serverTime = new Date().toISOString();
  const ctx = await loadCrewContext(db, ch, opts?.scope);
  if (!ctx) {
    return {
      available: false,
      reason: 'no_crew',
      crew: null,
      serverTime,
      message: 'Join a crew or family to use its planning room.',
    };
  }
  const memberAccounts = new Set(ctx.members.map((m) => m.accountId));
  const signalRows = (await db.query(
    `SELECT * FROM ux_crew_planning
      WHERE crew_id=$1 AND kind IN ('readiness','pledge','presence') AND status = 'open'
        AND (expires_at IS NULL OR expires_at > now())
      ORDER BY updated_at DESC LIMIT 80`,
    [ctx.crew.id],
  )).rows;
  const noteRows = (await db.query(
    `SELECT * FROM ux_crew_planning
      WHERE crew_id=$1 AND kind NOT IN ('readiness','pledge','presence') AND status <> 'removed'
        AND (expires_at IS NULL OR expires_at > now())
      ORDER BY (kind IN ('poll','availability') AND status = 'open') DESC, created_at DESC LIMIT 80`,
    [ctx.crew.id],
  )).rows;

  const signals: DomainValue[] = [];
  for (const r of signalRows) {
    if (!memberAccounts.has(r.account_id)) continue;
    const data = safeJson<DomainValue>(r.data_json, {});
    signals.push({
      id: r.id,
      kind: r.kind,
      subjectId: r.subject_id || 'crew',
      name: r.author_name,
      mine: r.account_id === ch.account_id,
      data,
      expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
      updatedAt: new Date(r.updated_at).toISOString(),
    });
  }
  const notes: DomainValue[] = [];
  for (const r of noteRows) {
    const data = safeJson<DomainValue>(r.data_json, {});
    const voteMap = safeJson<Record<string, number>>(r.votes_json, {});
    const activeVoteValues = Object.entries(voteMap)
      .filter(([acctId]) => memberAccounts.has(acctId))
      .map(([, v]) => v);
    const optionList = Array.isArray(data.options) ? data.options : Array.isArray(data.slots) ? data.slots : null;
    const voteCounts = optionList ? optionList.map((_: DomainValue, i: number) => activeVoteValues.filter((v) => v === i).length) : null;
    notes.push({
      id: r.id,
      kind: r.kind,
      operationId: r.operation_id || null,
      status: r.status,
      author: r.author_name,
      createdAt: new Date(r.created_at).toISOString(),
      data,
      votes: voteCounts,
      myVote: Object.hasOwn(voteMap, ch.account_id) ? voteMap[ch.account_id] : null,
      canModerate: r.account_id === ch.account_id || ctx.crew.leader,
    });
  }
  const operations = await loadCrewOperations(db, ctx);
  return {
    available: true,
    serverTime,
    scope: ctx.scope,
    crew: { id: ctx.crew.id, name: ctx.crew.name, scope: ctx.scope, leader: ctx.crew.leader },
    members: ctx.members,
    operations,
    signals,
    notes,
  };
}

async function assertWorkspaceNoteCapacity(client: PoolClientLike, crewId: string, accountId: string) {
  const counts = (await client.query(
    `SELECT
       COUNT(*)::int AS total_open,
       COUNT(*) FILTER (WHERE account_id = $2)::int AS mine_open
       FROM ux_crew_planning
      WHERE crew_id=$1
        AND kind NOT IN ('readiness','pledge','presence')
        AND status = 'open'
        AND (expires_at IS NULL OR expires_at > now())`,
    [crewId, accountId],
  )).rows[0];
  if (Number(counts?.mine_open || 0) >= MAX_OPEN_WORKSPACE_NOTES_PER_MEMBER) {
    throw new GameError('note_limit', `You already have ${MAX_OPEN_WORKSPACE_NOTES_PER_MEMBER} open workspace notes — close or remove older ones first.`);
  }
  if (Number(counts?.total_open || 0) >= MAX_OPEN_WORKSPACE_NOTES_PER_CREW) {
    throw new GameError('note_limit', `This workspace already has ${MAX_OPEN_WORKSPACE_NOTES_PER_CREW} open notes — close or remove older ones first.`);
  }
}

export async function mutateCrewWorkspace(client: PoolClientLike, ch: CharacterRecord, body: DomainValue = {}) {
  const ctx = await loadCrewContext(client, ch, body?.scope);
  if (!ctx) throw new GameError('no_crew', 'Join a crew or family before updating its planning room.');
  const type = safeStr(body?.type);
  const rawOpId = body?.operationId;
  if (typeof rawOpId === 'string' && rawOpId.includes('\0')) {
    throw new GameError('bad_request', 'Invalid control character in input.');
  }
  const opId = typeof rawOpId === 'string' && rawOpId.trim() ? rawOpId.trim().slice(0, 80) : null;
  const subjectId = type === 'presence' ? 'crew' : (opId || 'crew');
  let validatedOp: DomainValue = null;
  if (opId && ['readiness', 'pledge', 'plan', 'help', 'poll', 'availability', 'handoff', 'debrief', 'clue'].includes(type)) {
    const operations = await loadCrewOperations(client, ctx);
    validatedOp = operations.find((o: DomainValue) => o.id === opId) || null;
    if (!validatedOp) {
      throw new GameError('bad_operation', 'Choose a valid crew operation.');
    }
  }

  if (type === 'readiness') {
    const val = ['ready', 'waiting', 'not_ready'].includes(body?.value) ? body.value : 'ready';
    const note = clampStr(body?.note, 240);
    await client.query(`DELETE FROM ux_crew_planning WHERE crew_id=$1 AND kind='readiness' AND subject_id=$2 AND account_id=$3`, [ctx.crew.id, subjectId, ch.account_id]);
    await client.query(
      `INSERT INTO ux_crew_planning (id, crew_id, operation_id, kind, subject_id, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,$3,'readiness',$4,$5,$6,$7,'open',$8)`,
      [crypto.randomUUID(), ctx.crew.id, opId, subjectId, ch.account_id, ch.id, ch.name, JSON.stringify({ value: val, note })],
    );
  } else if (type === 'pledge') {
    const what = clampStr(body?.what, 80);
    if (!what) throw new GameError('bad_pledge', 'Describe what you intend to contribute.');
    const qty = Math.max(0, Math.min(1_000_000, Math.floor(safeNum(body?.quantity, 0))));
    await client.query(`DELETE FROM ux_crew_planning WHERE crew_id=$1 AND kind='pledge' AND subject_id=$2 AND account_id=$3`, [ctx.crew.id, subjectId, ch.account_id]);
    await client.query(
      `INSERT INTO ux_crew_planning (id, crew_id, operation_id, kind, subject_id, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,$3,'pledge',$4,$5,$6,$7,'open',$8)`,
      [crypto.randomUUID(), ctx.crew.id, opId, subjectId, ch.account_id, ch.id, ch.name, JSON.stringify({ what, quantity: qty })],
    );
  } else if (type === 'presence') {
    await client.query(`DELETE FROM ux_crew_planning WHERE crew_id=$1 AND kind='presence' AND account_id=$2`, [ctx.crew.id, ch.account_id]);
    const mins = Math.max(0, Math.min(60, Math.floor(safeNum(body?.minutes, 0))));
    const msg = clampStr(body?.message, 100);
    if (mins > 0 && msg) {
      await client.query(
        `INSERT INTO ux_crew_planning (id, crew_id, kind, subject_id, account_id, character_id, author_name, status, data_json, expires_at)
         VALUES ($1,$2,'presence','crew',$3,$4,$5,'open',$6,$7)`,
        [crypto.randomUUID(), ctx.crew.id, ch.account_id, ch.id, ch.name, JSON.stringify({ message: msg }), new Date(Date.now() + mins * 60_000)],
      );
    }
  } else if (type === 'plan') {
    const title = clampStr(body?.title, 100);
    if (!title) throw new GameError('bad_plan', 'Give the plan a title.');
    const nextStep = clampStr(body?.nextStep, 240);
    await assertWorkspaceNoteCapacity(client, ctx.crew.id, String(ch.account_id));
    await client.query(
      `INSERT INTO ux_crew_planning (id, crew_id, operation_id, kind, subject_id, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,$3,'plan',$4,$5,$6,$7,'open',$8)`,
      [crypto.randomUUID(), ctx.crew.id, opId, subjectId, ch.account_id, ch.id, ch.name, JSON.stringify({ title, nextStep })],
    );
  } else if (type === 'help') {
    const title = clampStr(body?.title, 100);
    const details = clampStr(body?.details, 600);
    const nextStep = clampStr(body?.nextStep, 240);
    if (!title || !details) throw new GameError('bad_help', 'Provide a title and context for your help request.');
    await assertWorkspaceNoteCapacity(client, ctx.crew.id, String(ch.account_id));
    await client.query(
      `INSERT INTO ux_crew_planning (id, crew_id, operation_id, kind, subject_id, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,$3,'help',$4,$5,$6,$7,'open',$8)`,
      [crypto.randomUUID(), ctx.crew.id, opId, subjectId, ch.account_id, ch.id, ch.name, JSON.stringify({ title, details, nextStep })],
    );
  } else if (type === 'poll') {
    const title = clampStr(body?.title, 100);
    const options = Array.isArray(body?.options) ? body.options.map((x: DomainValue) => clampStr(x, 80)).filter(Boolean).slice(0, 6) : [];
    if (!title || options.length < 2) throw new GameError('bad_poll', 'Provide a question and 2 to 6 choices.');
    const mins = Math.max(15, Math.min(1440, Math.floor(safeNum(body?.minutes, 60) || 60)));
    const closesAt = new Date(Date.now() + mins * 60_000).toISOString();
    await assertWorkspaceNoteCapacity(client, ctx.crew.id, String(ch.account_id));
    await client.query(
      `INSERT INTO ux_crew_planning (id, crew_id, operation_id, kind, subject_id, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,$3,'poll',$4,$5,$6,$7,'open',$8)`,
      [crypto.randomUUID(), ctx.crew.id, opId, subjectId, ch.account_id, ch.id, ch.name, JSON.stringify({ title, options, closesAt })],
    );
  } else if (type === 'availability') {
    const title = clampStr(body?.title, 100) || 'When can we meet?';
    const slots = Array.isArray(body?.slots)
      ? body.slots
        .map((s: DomainValue) => {
          if (typeof s !== 'string') return null;
          const trimmed = s.trim();
          if (trimmed.length < 8 || /^\d+$/.test(trimmed)) return null;
          const ms = Date.parse(trimmed);
          return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
        })
        .filter((s: string | null): s is string => s !== null)
        .slice(0, 6)
      : [];
    if (slots.length < 2) throw new GameError('bad_availability', 'Provide 2 to 6 valid time options.');
    const timezone = clampStr(body?.timezone, 60) || 'UTC';
    const closesAt = new Date(Date.now() + 24 * 3600_000).toISOString();
    await assertWorkspaceNoteCapacity(client, ctx.crew.id, String(ch.account_id));
    await client.query(
      `INSERT INTO ux_crew_planning (id, crew_id, operation_id, kind, subject_id, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,$3,'availability',$4,$5,$6,$7,'open',$8)`,
      [crypto.randomUUID(), ctx.crew.id, opId, subjectId, ch.account_id, ch.id, ch.name, JSON.stringify({ title, slots, timezone, closesAt })],
    );
  } else if (type === 'handoff' || type === 'debrief' || type === 'clue') {
    const op = validatedOp;
    if ((type === 'debrief' || type === 'clue') && !op) {
      throw new GameError('bad_operation', 'Choose a valid crew operation.');
    }
    let title = type === 'handoff' ? 'Crew handoff summary' : type === 'debrief' ? 'Operation debrief' : 'Shared lead reference';
    const note = clampStr(body?.note, 240);
    const extra: Record<string, DomainValue> = {};
    if (type === 'clue') {
      const nodeId = typeof body?.nodeId === 'string' && body.nodeId.trim() ? body.nodeId.trim() : null;
      if (nodeId) {
        const matchedNode = (op?.nodes || []).find((n: DomainValue) => n.id === nodeId);
        if (!matchedNode || matchedNode.status !== 'completed') {
          throw new GameError('bad_clue', 'Choose a completed shared lead from this operation.');
        }
        title = matchedNode.title || title;
        extra.nodeId = matchedNode.id;
      }
    } else if (type === 'handoff') {
      const targetCharacterId = typeof body?.targetCharacterId === 'string' && body.targetCharacterId.trim() ? body.targetCharacterId.trim() : null;
      if (targetCharacterId) {
        const target = ctx.members.find((m) => m.characterId === targetCharacterId);
        if (!target) throw new GameError('bad_target', 'Choose a current crewmate for the handoff.');
        extra.targetCharacterId = target.characterId;
        extra.targetName = target.name;
        title = `Crew handoff to ${target.name}`;
      }
    } else if (type === 'debrief' && op?.title) {
      title = `Operation debrief · ${op.title}`;
    }
    const payload = {
      title,
      note,
      status: op ? op.status : 'active',
      contributionCount: op ? Number(op.summary?.contributionCount || 0) : 0,
      completedSteps: op && Array.isArray(op.summary?.completedSteps) ? op.summary.completedSteps : [],
      awaitedSteps: op && Array.isArray(op.summary?.awaitedSteps) ? op.summary.awaitedSteps : [],
      ...extra,
    };
    await assertWorkspaceNoteCapacity(client, ctx.crew.id, String(ch.account_id));
    await client.query(
      `INSERT INTO ux_crew_planning (id, crew_id, operation_id, kind, subject_id, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open',$9)`,
      [crypto.randomUUID(), ctx.crew.id, opId, type, subjectId, ch.account_id, ch.id, ch.name, JSON.stringify(payload)],
    );
  } else if (type === 'vote') {
    const noteId = safeStr(body?.noteId);
    const opt = parseStrictInt(body?.option);
    const row = (await client.query(`SELECT * FROM ux_crew_planning WHERE id=$1 AND crew_id=$2 FOR UPDATE`, [noteId, ctx.crew.id])).rows[0];
    if (!row || row.status !== 'open') throw new GameError('poll_closed', 'That planning poll is closed.');
    const data = safeJson<DomainValue>(row.data_json, {});
    const choices = Array.isArray(data.options) ? data.options : Array.isArray(data.slots) ? data.slots : [];
    if (!Number.isInteger(opt) || opt < 0 || opt >= choices.length) throw new GameError('bad_option', 'Choose a valid poll option.');
    if (data.closesAt && Date.parse(data.closesAt) <= Date.now()) throw new GameError('poll_closed', 'Voting on that poll has closed.');
    const votes = safeJson<Record<string, number>>(row.votes_json, {});
    votes[ch.account_id] = opt;
    await client.query(`UPDATE ux_crew_planning SET votes_json=$2, updated_at=now() WHERE id=$1`, [row.id, JSON.stringify(votes)]);
  } else if (type === 'close' || type === 'remove') {
    const noteId = safeStr(body?.noteId);
    const row = (await client.query(`SELECT * FROM ux_crew_planning WHERE id=$1 AND crew_id=$2 FOR UPDATE`, [noteId, ctx.crew.id])).rows[0];
    if (!row || row.status === 'removed') throw new GameError('not_found', 'That planning entry could not be found.');
    if (row.account_id !== ch.account_id && !ctx.crew.leader) throw new GameError('forbidden', 'Only the author or crew leader can moderate that entry.');
    if (type === 'close' && WORKSPACE_SIGNAL_KINDS.has(String(row.kind))) {
      throw new GameError('bad_type', 'Use remove to clear an active status signal.');
    }
    await client.query(`UPDATE ux_crew_planning SET status=$2, updated_at=now() WHERE id=$1`, [row.id, type === 'close' ? 'closed' : 'removed']);
  } else {
    throw new GameError('bad_type', 'Unsupported crew planning action.');
  }
  return crewWorkspaceBoard(client, ch, { scope: ctx.scope });
}

// ── 4. CREW COMMUNITY ROOM (/v1/ux/community) ───────────────────────────────────────────────────
const COMMUNITY_EMOTES = Object.freeze({
  toast: 'raises a glass to the crew.',
  nod: 'gives a quiet nod across the table.',
  tip_hat: 'tips their hat before heading into the rain.',
  check_watch: 'checks their pocket watch and marks the hour.',
  deal_cards: 'shuffles a worn deck while the room settles.',
});

const OFFICIAL_FACTS = Object.freeze([
  'Crew conversations and manuals are player-authored notes; server rules remain authoritative.',
  'Map planning pins mark public districts only and never reveal any player location.',
  'Group portrait downloads include only explicitly consenting current crewmates.',
]);

const CREST_OPTIONS = Object.freeze({
  shapes: ['shield', 'diamond', 'circle'],
  symbols: ['key', 'star', 'laurel', 'crown'],
});

export async function crewCommunityBoard(db: Queryable, ch: CharacterRecord, opts: DomainValue = {}) {
  const serverTime = new Date().toISOString();
  const ctx = await loadCrewContext(db, ch, opts?.scope);
  if (!ctx) {
    return {
      available: false,
      reason: 'no_crew',
      crew: null,
      serverTime,
      message: 'Join a crew or family to share its community record.',
    };
  }
  const docRows = (await db.query(
    `SELECT * FROM ux_crew_community WHERE crew_id=$1 AND kind IN ('manual','crest') AND status = 'open' ORDER BY revision DESC`,
    [ctx.crew.id],
  )).rows;
  const rows = (await db.query(
    `SELECT * FROM ux_crew_community WHERE crew_id=$1 AND kind NOT IN ('manual','crest') AND status <> 'removed' ORDER BY created_at DESC LIMIT 120`,
    [ctx.crew.id],
  )).rows;
  const planRows = (await db.query(
    `SELECT id, data_json FROM ux_crew_planning WHERE crew_id=$1 AND kind='plan' AND status='open' ORDER BY created_at DESC LIMIT 20`,
    [ctx.crew.id],
  )).rows;

  let manual: DomainValue = null;
  let crest: DomainValue = null;
  for (const r of docRows) {
    const data = safeJson<DomainValue>(r.data_json, {});
    if (r.kind === 'manual') {
      if (!manual || Number(r.revision) > Number(manual.revision)) {
        manual = { id: r.id, revision: Number(r.revision), author: r.author_name, data, updatedAt: new Date(r.updated_at).toISOString() };
      }
    } else if (r.kind === 'crest') {
      if (!crest || Number(r.revision) > Number(crest.revision)) {
        crest = { id: r.id, revision: Number(r.revision), author: r.author_name, data, updatedAt: new Date(r.updated_at).toISOString() };
      }
    }
  }
  const entries: DomainValue[] = [];
  for (const r of rows) {
    const data = safeJson<DomainValue>(r.data_json, {});
    const base: DomainValue = {
      id: r.id,
      kind: r.kind,
      anchorKind: r.anchor_kind || null,
      anchorId: r.anchor_id || null,
      status: r.status,
      author: r.author_name,
      createdAt: new Date(r.created_at).toISOString(),
      data,
      canModerate: r.account_id === ch.account_id || ctx.crew.leader,
    };
    if (r.kind === 'portrait') {
      const parts = Array.isArray(data.participants) ? data.participants : [];
      base.participants = parts.map((p: DomainValue) => ({
        ...p,
        mine: p.accountId === ch.account_id && p.characterId === ch.id,
      }));
    }
    entries.push(base);
  }

  const operations = await loadCrewOperations(db, ctx);
  return {
    available: true,
    serverTime,
    scope: ctx.scope,
    crew: { id: ctx.crew.id, name: ctx.crew.name, scope: ctx.scope, leader: ctx.crew.leader },
    members: ctx.members,
    anchors: {
      operations: operations.map((o: DomainValue) => ({ id: o.id, title: o.title, status: o.status })),
      plans: planRows.map((p: DomainValue) => ({ id: p.id, title: safeJson<DomainValue>(p.data_json, {}).title || 'Plan' })),
    },
    destinations: DISTRICTS.map((d: DomainValue) => ({ id: d.id, name: d.name })),
    emotes: COMMUNITY_EMOTES,
    officialFacts: OFFICIAL_FACTS,
    crestOptions: CREST_OPTIONS,
    documents: { manual, crest },
    entries,
  };
}

export async function mutateCrewCommunity(client: PoolClientLike, ch: CharacterRecord, body: DomainValue = {}) {
  const ctx = await loadCrewContext(client, ch, body?.scope);
  if (!ctx) throw new GameError('no_crew', 'Join a crew or family to update its community record.');
  const type = safeStr(body?.type);

  if (type === 'thread') {
    const title = clampStr(body?.title, 100);
    const text = clampStr(body?.body, 1200);
    if (!title || !text) throw new GameError('bad_thread', 'Provide a title and message for the conversation.');
    const anchorKind = ['question', 'operation', 'plan'].includes(body?.anchorKind) ? body.anchorKind : 'question';
    const rawAnchorId = body?.anchorId;
    if (typeof rawAnchorId === 'string' && rawAnchorId.includes('\0')) {
      throw new GameError('bad_request', 'Invalid control character in input.');
    }
    const anchorId = typeof rawAnchorId === 'string' && rawAnchorId.trim() ? rawAnchorId.trim().slice(0, 80) : null;
    let anchorTitle = 'Crew question';
    if (anchorKind === 'question') {
      if (anchorId) throw new GameError('bad_anchor', 'Crew questions do not take an anchorId.');
    } else if (anchorKind === 'operation') {
      if (!anchorId) throw new GameError('bad_anchor', 'Choose a valid crew operation.');
      const operations = await loadCrewOperations(client, ctx);
      const matched = operations.find((o: DomainValue) => o.id === anchorId) || null;
      if (!matched) throw new GameError('bad_anchor', 'Choose a valid crew operation.');
      anchorTitle = String(matched.title || `operation ${anchorId}`);
    } else if (anchorKind === 'plan') {
      if (!anchorId) throw new GameError('bad_anchor', 'Choose a valid crew plan.');
      const planRow = (await client.query(
        `SELECT id, data_json FROM ux_crew_planning WHERE id=$1 AND crew_id=$2 AND kind='plan' AND status <> 'removed'`,
        [anchorId, ctx.crew.id],
      )).rows[0];
      if (!planRow) throw new GameError('bad_anchor', 'Choose a valid crew plan.');
      const pData = safeJson<Record<string, unknown>>(planRow.data_json, {});
      anchorTitle = String(pData.title || `plan ${anchorId}`);
    }
    const steps = Array.isArray(body?.steps)
      ? body.steps.map((s: DomainValue, i: number) => ({ id: `step-${i + 1}`, title: clampStr(s, 100) })).filter((s: DomainValue) => s.title).slice(0, 8)
      : [];
    await client.query(
      `INSERT INTO ux_crew_community (id, crew_id, kind, anchor_kind, anchor_id, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,'thread',$3,$4,$5,$6,$7,'open',$8)`,
      [crypto.randomUUID(), ctx.crew.id, anchorKind, anchorId, ch.account_id, ch.id, ch.name, JSON.stringify({ title, body: text, spoiler: Boolean(body?.spoiler), anchorTitle, steps })],
    );
  } else if (type === 'reply') {
    const threadId = safeStr(body?.threadId);
    const text = clampStr(body?.body, 1200);
    if (!threadId || !text) throw new GameError('bad_reply', 'Provide a reply comment.');
    const thread = (await client.query(`SELECT * FROM ux_crew_community WHERE id=$1 AND crew_id=$2 AND kind='thread'`, [threadId, ctx.crew.id])).rows[0];
    if (!thread || thread.status !== 'open') throw new GameError('thread_closed', 'That conversation is closed.');
    const tData = safeJson<DomainValue>(thread.data_json, {});
    const step = Array.isArray(tData.steps) ? tData.steps.find((s: DomainValue) => s.id === body?.stepId) : null;
    await client.query(
      `INSERT INTO ux_crew_community (id, crew_id, kind, anchor_kind, anchor_id, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,'reply','thread',$3,$4,$5,$6,'open',$7)`,
      [crypto.randomUUID(), ctx.crew.id, thread.id, ch.account_id, ch.id, ch.name, JSON.stringify({ body: text, spoiler: Boolean(body?.spoiler), stepId: step?.id || null, stepTitle: step?.title || null })],
    );
  } else if (type === 'emote') {
    const emoteId = safeStr(body?.emote);
    const line = Object.hasOwn(COMMUNITY_EMOTES, emoteId) ? (COMMUNITY_EMOTES as Record<string, string>)[emoteId] : null;
    if (!line) throw new GameError('bad_emote', 'Choose one of the listed emotes.');
    const threadId = typeof body?.threadId === 'string' && body.threadId.trim() ? body.threadId.trim() : null;
    if (threadId) {
      const thread = (await client.query(`SELECT id, status FROM ux_crew_community WHERE id=$1 AND crew_id=$2 AND kind='thread'`, [threadId, ctx.crew.id])).rows[0];
      if (!thread || thread.status !== 'open') throw new GameError('thread_closed', 'That conversation is closed.');
    }
    await client.query(
      `INSERT INTO ux_crew_community (id, crew_id, kind, anchor_kind, anchor_id, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,'emote',$3,$4,$5,$6,$7,'open',$8)`,
      [crypto.randomUUID(), ctx.crew.id, threadId ? 'thread' : null, threadId, ch.account_id, ch.id, ch.name, JSON.stringify({ emote: emoteId, text: line })],
    );
  } else if (type === 'pin') {
    const title = clampStr(body?.title, 100);
    const destinationId = safeStr(body?.destinationId);
    if (!title || !DISTRICTS.some((d: DomainValue) => d.id === destinationId)) {
      throw new GameError('bad_pin', 'Provide a title and valid public district destination.');
    }
    const note = clampStr(body?.note, 400);
    await client.query(
      `INSERT INTO ux_crew_community (id, crew_id, kind, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,'pin',$3,$4,$5,'open',$6)`,
      [crypto.randomUUID(), ctx.crew.id, ch.account_id, ch.id, ch.name, JSON.stringify({ title, destinationId, note, spoiler: Boolean(body?.spoiler) })],
    );
  } else if (type === 'manual') {
    const expectedRev = body?.revision === undefined || body?.revision === null ? 0 : parseStrictInt(body.revision);
    if (!Number.isInteger(expectedRev) || expectedRev < 0) {
      throw new GameError('bad_revision', 'Provide a valid non-negative integer revision.');
    }
    if (ctx.scope === 'family') await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [ctx.crew.rawGangId]);
    else await client.query('SELECT id FROM crews WHERE id=$1 FOR UPDATE', [ctx.crew.id]);
    const cur = (await client.query(`SELECT * FROM ux_crew_community WHERE crew_id=$1 AND kind='manual' ORDER BY revision DESC LIMIT 1 FOR UPDATE`, [ctx.crew.id])).rows[0];
    const currentRev = cur && cur.status !== 'removed' ? Number(cur.revision) : 0;
    if (expectedRev !== currentRev) {
      throw new GameError('community_conflict', 'A crewmate updated the manual. Refresh before saving.');
    }
    const sections = Array.isArray(body?.sections)
      ? body.sections.slice(0, 8).map((s: DomainValue) => ({
          heading: clampStr(s?.heading, 100),
          body: clampStr(s?.body, 2000),
          spoiler: Boolean(s?.spoiler),
        })).filter((s: DomainValue) => s.heading || s.body)
      : [];
    if (cur) {
      const nextRev = Number(cur.revision) + 1;
      await client.query(
        `UPDATE ux_crew_community SET status='open', revision=$2, account_id=$3, character_id=$4, author_name=$5, data_json=$6, updated_at=now() WHERE id=$1`,
        [cur.id, nextRev, ch.account_id, ch.id, ch.name, JSON.stringify({ sections })],
      );
    } else {
      await client.query(
        `INSERT INTO ux_crew_community (id, crew_id, kind, account_id, character_id, author_name, status, revision, data_json)
         VALUES ($1,$2,'manual',$3,$4,$5,'open',1,$6)`,
        [crypto.randomUUID(), ctx.crew.id, ch.account_id, ch.id, ch.name, JSON.stringify({ sections })],
      );
    }
  } else if (type === 'crest') {
    if (!ctx.crew.leader) throw new GameError('leader_only', 'Only the crew or family leader can publish the crest.');
    const expectedRev = body?.revision === undefined || body?.revision === null ? 0 : parseStrictInt(body.revision);
    if (!Number.isInteger(expectedRev) || expectedRev < 0) {
      throw new GameError('bad_revision', 'Provide a valid non-negative integer revision.');
    }
    if (ctx.scope === 'family') await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [ctx.crew.rawGangId]);
    else await client.query('SELECT id FROM crews WHERE id=$1 FOR UPDATE', [ctx.crew.id]);
    const cur = (await client.query(`SELECT * FROM ux_crew_community WHERE crew_id=$1 AND kind='crest' ORDER BY revision DESC LIMIT 1 FOR UPDATE`, [ctx.crew.id])).rows[0];
    const currentRev = cur && cur.status !== 'removed' ? Number(cur.revision) : 0;
    if (expectedRev !== currentRev) throw new GameError('community_conflict', 'The crew crest changed. Refresh before publishing.');
    const shape = CREST_OPTIONS.shapes.includes(body?.shape) ? body.shape : 'shield';
    const symbol = CREST_OPTIONS.symbols.includes(body?.symbol) ? body.symbol : 'key';
    const rawPrimary = typeof body?.primary === 'string' ? body.primary : '';
    const primary = /^#[0-9a-f]{6}$/i.test(rawPrimary) ? rawPrimary : '#1e262b';
    const rawSecondary = typeof body?.secondary === 'string' ? body.secondary : '';
    const secondary = /^#[0-9a-f]{6}$/i.test(rawSecondary) ? rawSecondary : '#d3b16c';
    const motto = clampStr(body?.motto, 24);
    const payload = JSON.stringify({ shape, symbol, primary, secondary, motto });
    if (cur) {
      const nextRev = Number(cur.revision) + 1;
      await client.query(
        `UPDATE ux_crew_community SET status='open', revision=$2, account_id=$3, character_id=$4, author_name=$5, data_json=$6, updated_at=now() WHERE id=$1`,
        [cur.id, nextRev, ch.account_id, ch.id, ch.name, payload],
      );
    } else {
      await client.query(
        `INSERT INTO ux_crew_community (id, crew_id, kind, account_id, character_id, author_name, status, revision, data_json)
         VALUES ($1,$2,'crest',$3,$4,$5,'open',1,$6)`,
        [crypto.randomUUID(), ctx.crew.id, ch.account_id, ch.id, ch.name, payload],
      );
    }
  } else if (type === 'portrait') {
    const caption = clampStr(body?.caption, 140);
    if (!caption) throw new GameError('bad_portrait', 'Provide a caption for the group portrait.');
    const invitedIds = new Set(Array.isArray(body?.participants) ? body.participants.filter((x: unknown): x is string => typeof x === 'string') : []);
    invitedIds.add(ch.id);
    const participants = ctx.members
      .filter((m) => m.characterId && invitedIds.has(m.characterId))
      .map((m) => ({
        accountId: m.accountId,
        characterId: m.characterId,
        name: m.name,
        status: m.mine && body?.consentSelf ? 'accepted' : 'pending',
      }));
    const expiresAt = new Date(Date.now() + 7 * 86400_000).toISOString();
    await client.query(
      `INSERT INTO ux_crew_community (id, crew_id, kind, account_id, character_id, author_name, status, data_json)
       VALUES ($1,$2,'portrait',$3,$4,$5,'open',$6)`,
      [crypto.randomUUID(), ctx.crew.id, ch.account_id, ch.id, ch.name, JSON.stringify({ caption, participants, expiresAt })],
    );
  } else if (type === 'consent') {
    const portraitId = safeStr(body?.portraitId);
    const row = (await client.query(`SELECT * FROM ux_crew_community WHERE id=$1 AND crew_id=$2 AND kind='portrait' FOR UPDATE`, [portraitId, ctx.crew.id])).rows[0];
    if (!row || row.status !== 'open') throw new GameError('not_found', 'That group portrait is no longer open.');
    const data = safeJson<DomainValue>(row.data_json, {});
    if (data.expiresAt && Date.parse(String(data.expiresAt)) <= Date.now()) {
      throw new GameError('expired', 'That group portrait has expired.');
    }
    const parts = Array.isArray(data.participants) ? data.participants : [];
    const mine = parts.find((p: DomainValue) => p.accountId === ch.account_id && p.characterId === ch.id);
    if (!mine) throw new GameError('forbidden', 'You are not invited to that portrait.');
    mine.status = body?.accept ? 'accepted' : 'revoked';
    await client.query(`UPDATE ux_crew_community SET data_json=$2, updated_at=now() WHERE id=$1`, [row.id, JSON.stringify({ ...data, participants: parts })]);
  } else if (type === 'close' || type === 'remove') {
    const entryId = safeStr(body?.entryId);
    const row = (await client.query(`SELECT * FROM ux_crew_community WHERE id=$1 AND crew_id=$2 FOR UPDATE`, [entryId, ctx.crew.id])).rows[0];
    if (!row || row.status === 'removed') throw new GameError('not_found', 'That community record could not be found.');
    if (row.account_id !== ch.account_id && !ctx.crew.leader) throw new GameError('forbidden', 'Only the author or crew leader can moderate that record.');
    if (type === 'close' && (row.kind === 'manual' || row.kind === 'crest')) {
      throw new GameError('bad_type', 'Manuals and crests cannot be closed; edit or remove them instead.');
    }
    await client.query(`UPDATE ux_crew_community SET status=$2, updated_at=now() WHERE id=$1`, [row.id, type === 'close' ? 'closed' : 'removed']);
  } else {
    throw new GameError('bad_type', 'Unsupported crew community action.');
  }
  return crewCommunityBoard(client, ch, { scope: ctx.scope });
}

export async function crewPortraitSvg(db: Queryable, ch: CharacterRecord, portraitId: DomainValue, opts: { scope?: unknown } = {}) {
  const ctx = await loadCrewContext(db, ch, opts?.scope);
  if (!ctx) throw new GameError('no_crew', 'Crew membership required.');
  const row = (await db.query(`SELECT * FROM ux_crew_community WHERE id=$1 AND crew_id=$2 AND kind='portrait'`, [safeStr(portraitId), ctx.crew.id])).rows[0];
  if (!row || row.status !== 'open') throw new GameError('not_found', 'Portrait record not found.');
  const data = safeJson<DomainValue>(row.data_json, {});
  if (data.expiresAt && Date.parse(String(data.expiresAt)) <= Date.now()) {
    throw new GameError('expired', 'That group portrait has expired.');
  }
  const liveCharIds = new Set(ctx.members.map((m) => m.characterId).filter(Boolean));
  const accepted = (Array.isArray(data.participants) ? data.participants : [])
    .filter((p: DomainValue) => p.status === 'accepted' && Boolean(p.characterId) && liveCharIds.has(p.characterId));
  if (accepted.length < 2) throw new GameError('consent_required', 'At least two crewmates must consent before downloading a portrait.');
  const width = Math.max(480, accepted.length * 140 + 80);
  const cards = accepted.map((p: DomainValue, i: number) => {
    const x = 40 + i * 140;
    return `<g transform="translate(${x},90)"><rect width="120" height="120" rx="6" fill="#1b1915" stroke="#c9a227" stroke-width="2"/><text x="60" y="72" text-anchor="middle" fill="#e6d6b5" font-family="Georgia,serif" font-size="34">${escXml(String(p.name || '?').slice(0, 2).toUpperCase())}</text><text x="60" y="144" text-anchor="middle" fill="#d8ccb3" font-family="sans-serif" font-size="12">${escXml(p.name)}</text></g>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="290" viewBox="0 0 ${width} 290"><rect width="${width}" height="290" fill="#100f0d"/><rect x="14" y="14" width="${width - 28}" height="262" fill="none" stroke="#6f5a35"/><text x="40" y="52" fill="#d8bc82" font-family="Georgia,serif" font-size="22">${escXml(ctx.crew.name)} — ${escXml(data.caption || 'Crew Portrait')}</text>${cards}<text x="40" y="262" fill="#8f836c" font-family="sans-serif" font-size="10">CONSENTING CREW PORTRAIT · COSMETIC KEEPSAKE</text></svg>`;
  return { ok: true, id: row.id, svg };
}

export async function crewOperationPlayback(db: Queryable, ch: CharacterRecord, operationId: DomainValue, opts: { scope?: unknown } = {}) {
  const ctx = await loadCrewContext(db, ch, opts?.scope);
  if (!ctx) throw new GameError('no_crew', 'Crew membership required.');
  const opId = safeStr(operationId).slice(0, 80);
  if (!opId) throw new GameError('not_found', 'Operation record not found.');
  const operations = await loadCrewOperations(db, ctx);
  const matchedOp = operations.find((o: DomainValue) => o.id === opId) || null;
  const rows = (await db.query(
    `SELECT kind, author_name, data_json, created_at
       FROM ux_crew_planning
      WHERE crew_id=$1 AND operation_id=$2 AND status <> 'removed'
      ORDER BY created_at ASC LIMIT 50`,
    [ctx.crew.id, opId],
  )).rows;
  if (!matchedOp && !rows.length) {
    throw new GameError('not_found', 'Operation record not found for your crew.');
  }
  return {
    operation: {
      id: opId,
      title: matchedOp?.title || `Operation ${opId}`,
      status: matchedOp?.status || (rows.length ? 'recorded' : 'unknown'),
    },
    events: rows.map((r: DomainValue) => ({
      at: new Date(r.created_at).toISOString(),
      label: `${r.author_name} filed ${r.kind}: ${safeJson<DomainValue>(r.data_json, {}).title || r.kind}`,
    })),
  };
}

// ── 5. MENTOR SUBJECTS (/v1/ux/mentor-subjects) ─────────────────────────────────────────────────
export async function mentorSubjectsBoard(db: Queryable, ch: CharacterRecord) {
  const lvl = levelOf(Number(ch.respect || 0));
  const acctInfo = (await db.query(
    `SELECT COALESCE(ap.agent_flag, false) AS agent_flag,
            EXISTS (SELECT 1 FROM mentorships m WHERE m.protege_account = $1) AS has_mentor
       FROM account_persistent ap
      WHERE ap.account_id = $1`,
    [ch.account_id],
  )).rows[0] || null;
  const isHuman = !ch.is_npc && !acctInfo?.agent_flag;
  const canOffer = isHuman && lvl >= MENTOR.MIN_LVL;
  const canSeek = isHuman && lvl <= MENTOR.PROTEGE_MAX_LVL && !acctInfo?.has_mentor;
  const own = (await db.query(
    'SELECT * FROM ux_mentor_subjects WHERE account_id=$1 AND character_id=$2',
    [ch.account_id, ch.id],
  )).rows[0] || null;
  const rows = (await db.query(
    `SELECT u.account_id, u.character_id, c.name, c.respect, u.specialties_json, u.help_subject, u.published_until,
            EXISTS (SELECT 1 FROM mentorships m WHERE m.protege_account = u.account_id) AS has_mentor
       FROM ux_mentor_subjects u
       JOIN characters c ON c.id = u.character_id AND c.alive AND NOT c.is_npc
       JOIN accounts a ON a.id = u.account_id AND a.status <> 'banned'
       LEFT JOIN account_persistent ap ON ap.account_id = u.account_id
      WHERE u.published_until IS NOT NULL AND u.published_until > now()
        AND COALESCE(ap.agent_flag, false) = false
      ORDER BY u.updated_at DESC LIMIT 40`,
  )).rows;
  const people = rows.map((r: DomainValue) => {
    const pLvl = levelOf(Number(r.respect || 0));
    const specialties = pLvl >= MENTOR.MIN_LVL ? safeJson<string[]>(r.specialties_json, []) : [];
    const helpSubject = pLvl <= MENTOR.PROTEGE_MAX_LVL && !r.has_mentor ? String(r.help_subject || '') : '';
    return {
      characterId: r.character_id,
      name: r.name,
      specialties,
      helpSubject,
      publishedUntil: new Date(r.published_until).toISOString(),
      mine: r.account_id === ch.account_id,
    };
  }).filter((p: DomainValue) => p.specialties.length > 0 || p.helpSubject.length > 0);
  return {
    me: {
      characterId: ch.id,
      canOffer,
      canSeek,
      specialties: own && canOffer ? safeJson<string[]>(own.specialties_json, []) : [],
      helpSubject: own ? String(own.help_subject || '') : '',
      publishedUntil: own?.published_until ? new Date(own.published_until).toISOString() : null,
    },
    people,
  };
}

export async function saveMentorSubjects(client: PoolClientLike, ch: CharacterRecord, body: DomainValue = {}) {
  const lvl = levelOf(Number(ch.respect || 0));
  if (body?.specialties !== undefined && body?.specialties !== null
    && (!Array.isArray(body.specialties) || body.specialties.some((s: unknown) => typeof s !== 'string'))) {
    throw new GameError('bad_specialties', 'Specialties must be a list of strings.');
  }
  if (body?.helpSubject !== undefined && body?.helpSubject !== null && typeof body.helpSubject !== 'string') {
    throw new GameError('bad_subject', 'Help subject must be a string.');
  }
  const specialties = Array.isArray(body?.specialties)
    ? body.specialties.map((s: DomainValue) => clampStr(s, 40)).filter(Boolean).slice(0, 5)
    : [];
  const helpSubject = clampStr(body?.helpSubject, 120);
  if (specialties.length > 0 && lvl < MENTOR.MIN_LVL) {
    throw new GameError('level', `Reach Level ${MENTOR.MIN_LVL} before offering mentor specialties.`);
  }
  if (body?.publish) {
    const acctInfo = (await client.query(
      `SELECT COALESCE(ap.agent_flag, false) AS agent_flag,
              EXISTS (SELECT 1 FROM mentorships m WHERE m.protege_account = $1) AS has_mentor
         FROM account_persistent ap
        WHERE ap.account_id = $1`,
      [ch.account_id],
    )).rows[0] || null;
    if (ch.is_npc || acctInfo?.agent_flag) throw new GameError('no', 'Not available.');
    if (lvl < MENTOR.MIN_LVL) {
      if (acctInfo?.has_mentor) throw new GameError('have_mentor', 'You already have a mentor.');
      if (lvl > MENTOR.PROTEGE_MAX_LVL || !helpSubject) {
        throw new GameError('level', `Reach Level ${MENTOR.MIN_LVL} to publish mentor availability, or provide a help subject at Level 1-${MENTOR.PROTEGE_MAX_LVL}.`);
      }
    }
  }
  const publishedUntil = body?.publish ? new Date(Date.now() + 30 * 86400_000) : null;
  await client.query(
    `INSERT INTO ux_mentor_subjects (account_id, character_id, name, specialties_json, help_subject, published_until, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,now())
     ON CONFLICT (account_id)
     DO UPDATE SET character_id=$2, name=$3, specialties_json=$4, help_subject=$5, published_until=$6, updated_at=now()`,
    [ch.account_id, ch.id, ch.name, JSON.stringify(specialties), helpSubject, publishedUntil],
  );
  return mentorSubjectsBoard(client, ch);
}

// ── 6. INVESTIGATION READING DESK & STORY READER (/v1/ux/investigations*, /v1/ux/story*) ────────
interface CaseSpeaker {
  speaker: string;
  role: string;
  expression: string;
  place: string;
  document: string;
}

const DISTRICT_CASE_SPEAKERS: Record<string, CaseSpeaker> = {
  docks: { speaker: 'Irene Bell', role: 'Harbor Registry Clerk', expression: 'guarded', place: 'The Docks', document: 'letter' },
  neon: { speaker: 'Nico Bellini', role: 'Neon Mile Fixer', expression: 'composed', place: 'The Neon Mile', document: 'telegram' },
  foundry: { speaker: 'Marco Ferri', role: 'Foundry Toolmaker', expression: 'focused', place: 'Old Foundry', document: 'survey' },
  brick: { speaker: 'Sal Romano', role: 'Brick Ward Super', expression: 'watchful', place: 'Brick Yards', document: 'letter' },
  canal: { speaker: 'Clara Voss', role: 'Canal Lockhouse Keeper', expression: 'measured', place: 'Canal Row', document: 'survey' },
  cathedral: { speaker: 'Father Anselm', role: 'Cathedral Archivist', expression: 'solemn', place: 'Cathedral Hill', document: 'letter' },
};

const CASE_SPEAKERS: Record<string, CaseSpeaker> = {
  'belladonna-demo': { speaker: 'Marco Ferri', role: 'Foundry Toolmaker', expression: 'focused', place: 'The Foundry', document: 'survey' },
  'property-investigation': { speaker: 'Irene Bell', role: 'Harbor Registry Clerk', expression: 'guarded', place: 'The Docks', document: 'letter' },
  'neighborhood-initiation': { speaker: 'Nico Bellini', role: 'Neon Mile Fixer', expression: 'composed', place: 'Neon Mile', document: 'telegram' },
  'district-docks-story': DISTRICT_CASE_SPEAKERS.docks,
  'district-neon-story': DISTRICT_CASE_SPEAKERS.neon,
  'district-foundry-story': DISTRICT_CASE_SPEAKERS.foundry,
  'district-brick-story': DISTRICT_CASE_SPEAKERS.brick,
  'district-canal-story': DISTRICT_CASE_SPEAKERS.canal,
  'district-cathedral-story': DISTRICT_CASE_SPEAKERS.cathedral,
  'timed-docks-case': { ...DISTRICT_CASE_SPEAKERS.docks, document: 'telegram' },
  'timed-neon-case': { ...DISTRICT_CASE_SPEAKERS.neon, document: 'telegram' },
  'timed-foundry-case': { ...DISTRICT_CASE_SPEAKERS.foundry, document: 'telegram' },
  'timed-brick-case': { ...DISTRICT_CASE_SPEAKERS.brick, document: 'telegram' },
  'timed-canal-case': { ...DISTRICT_CASE_SPEAKERS.canal, document: 'telegram' },
  'timed-cathedral-case': { ...DISTRICT_CASE_SPEAKERS.cathedral, document: 'telegram' },
};

const KEEPSAKE_GRAPH_BY_TEMPLATE: Record<string, string> = {
  'item:belladonna_artifact': 'belladonna-demo',
  'item:neighborhood_notebook': 'neighborhood-initiation',
  'item:district_docks_keepsake': 'district-docks-story',
  'item:district_neon_keepsake': 'district-neon-story',
  'item:district_foundry_keepsake': 'district-foundry-story',
  'item:district_brick_keepsake': 'district-brick-story',
  'item:district_canal_keepsake': 'district-canal-story',
  'item:district_cathedral_keepsake': 'district-cathedral-story',
};

function speakerForGraph(graph: { id?: string; season?: string; district?: string; nodes?: readonly { district?: string }[] }): CaseSpeaker {
  const graphId = typeof graph?.id === 'string' ? graph.id : '';
  if (graphId && Object.hasOwn(CASE_SPEAKERS, graphId)) return CASE_SPEAKERS[graphId];
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const rawDist = typeof graph?.district === 'string'
    ? graph.district
    : (typeof nodes[0]?.district === 'string' ? nodes[0].district : 'docks');
  const dist = rawDist.trim().toLowerCase();
  if (Object.hasOwn(DISTRICT_CASE_SPEAKERS, dist)) {
    const base = DISTRICT_CASE_SPEAKERS[dist];
    return graph?.season === 'timed' || graphId.startsWith('timed-case-')
      ? { ...base, document: 'telegram' }
      : base;
  }
  const distName = (DISTRICTS as Array<{ id: string; name: string }>).find((d) => d.id === dist)?.name || dist;
  return { ...DISTRICT_CASE_SPEAKERS.docks, place: distName };
}

function storyCaseState(board: DomainValue) {
  const nodes = Array.isArray(board?.nodes) ? board.nodes : [];
  return JSON.stringify([
    board.status,
    nodes.map((n: DomainValue) => [n.id, n.status, n.available, n.blockedBy || [], n.uiActions || n.actions || []]),
    board.choices || [],
  ]);
}

export async function investigationsCatalog(db: Queryable, accountId: DomainValue, ch: CharacterRecord) {
  const catalog = await mysteryCatalogForCharacter(db, accountId, ch);
  const nowMs = Date.now();
  return {
    cases: catalog.map((c: DomainValue) => {
      const graph = resolveMysteryGraph(c.graphId, nowMs, { allowHistoricalTimed: true });
      const trail = (graph?.nodes || []).map((n: DomainValue) => ({
        id: n.id,
        title: n.title,
        district: n.district || null,
      }));
      return {
        graphId: c.graphId,
        title: c.title,
        status: c.status || 'available',
        experience: {
          mode: 'solo',
          length: (graph?.nodes?.length || 0) <= 3 ? 'short' : 'standard',
          label: `${graph?.nodes?.length || 2} steps`,
          nonexpiring: !String(c.graphId).startsWith('timed-case-'),
          trail,
        },
      };
    }),
  };
}

async function safeProjection(db: Queryable, accountId: DomainValue, ch: CharacterRecord, graph: DomainValue) {
  try {
    return await loadMysteryProjection(db, accountId, ch, graph.id);
  } catch (e: DomainValue) {
    if (!['mystery_unavailable', 'mystery_not_started'].includes(e?.code)) throw e;
    const publicNodes = (graph.nodes || []).filter((n: DomainValue) => n.visibility === 'public').map((n: DomainValue) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      description: n.description,
      status: 'available',
      available: true,
      blockedBy: [],
      actions: [],
      uiActions: [],
    }));
    return { graph: { id: graph.id, version: graph.version, title: graph.title }, instanceId: null, status: 'available', nodes: publicNodes, choices: [] };
  }
}

export async function investigationDetail(db: Queryable, accountId: DomainValue, ch: CharacterRecord, graphId: DomainValue) {
  const graph = resolveMysteryGraph(graphId, Date.now(), { allowHistoricalTimed: true });
  if (!graph) throw new GameError('mystery_graph', 'No such investigation file.');
  const proj = await safeProjection(db, accountId, ch, graph);
  const cast = speakerForGraph(graph);
  const projNodes = (Array.isArray(proj.nodes) ? proj.nodes : []) as Array<Record<string, unknown>>;
  const graphNodes = (Array.isArray(graph.nodes) ? graph.nodes : []) as ReadonlyArray<Record<string, unknown>>;
  const visibleNodeIds = new Set(projNodes.map((n) => String(n.id || '')));

  const instanceId = typeof proj.instanceId === 'string' && proj.instanceId ? proj.instanceId : null;
  const nodeStateResults = new Map<string, Record<string, unknown>>();
  const committedChoiceByNode = new Map<string, string>();
  let liveChoices: Array<{ nodeId: string; choiceId: string; committedAt: string }> = [];
  const escrowedTemplates = new Set<string>();
  let activeOpId: string | null = null;

  if (instanceId) {
    const stateRows = (await db.query<{ node_id: string; state: string; result_json: string | null }>(
      'SELECT node_id, state, result_json FROM mystery_node_state WHERE instance_id=$1',
      [instanceId],
    )).rows;
    for (const r of stateRows) {
      nodeStateResults.set(String(r.node_id), safeJson<Record<string, unknown>>(r.result_json, {}));
    }
    const choiceRows = (await db.query<{ node_id: string; choice_id: string; committed_at: string }>(
      'SELECT node_id, choice_id, committed_at FROM mystery_choices WHERE instance_id=$1 ORDER BY committed_at ASC',
      [instanceId],
    )).rows;
    liveChoices = choiceRows.map((c) => {
      committedChoiceByNode.set(String(c.node_id), String(c.choice_id));
      return {
        nodeId: String(c.node_id),
        choiceId: String(c.choice_id),
        committedAt: new Date(c.committed_at).toISOString(),
      };
    });
    const escrowRows = (await db.query<{ template_id: string }>(
      `SELECT ii.template_id
         FROM operation_escrow oe
         JOIN item_instances ii ON ii.id = oe.item_id
        WHERE oe.operation_id=$1`,
      [instanceId],
    )).rows;
    for (const er of escrowRows) {
      if (er.template_id) escrowedTemplates.add(String(er.template_id));
    }
  }

  const crewOpRow = (await db.query<{ id: string }>(
    `SELECT wo.id
       FROM world_operations wo
       LEFT JOIN world_operation_roles wor ON wor.operation_id = wo.id AND wor.account_id = $1
       LEFT JOIN crew_members cm ON cm.crew_id = wo.crew_id AND cm.account_id = $1
      WHERE wo.graph_id=$2 AND wo.status IN ('forming', 'active')
        AND (wo.opened_by_account_id=$1 OR wor.account_id IS NOT NULL OR cm.account_id IS NOT NULL)
      ORDER BY wo.created_at DESC
      LIMIT 1`,
    [String(accountId), String(graph.id)],
  )).rows[0] || null;
  if (crewOpRow?.id) {
    activeOpId = String(crewOpRow.id);
    const opEscrows = (await db.query<{ template_id: string }>(
      `SELECT ii.template_id
         FROM operation_escrow oe
         JOIN item_instances ii ON ii.id = oe.item_id
        WHERE oe.operation_id=$1`,
      [activeOpId],
    )).rows;
    for (const er of opEscrows) {
      if (er.template_id) escrowedTemplates.add(String(er.template_id));
    }
  }

  const strList = (val: unknown): string[] => (Array.isArray(val) ? val.filter((x): x is string => typeof x === 'string' && x.length > 0) : []);

  const nodes = projNodes.map((n, idx) => {
    const nodeId = String(n.id || '');
    const raw = graphNodes.find((g) => String(g.id || '') === nodeId) || {};
    const stateRes = nodeStateResults.get(nodeId) || {};
    const reqItem = typeof raw.requiredItem === 'string' ? raw.requiredItem : null;
    const uses = [...new Set([...(reqItem ? [reqItem] : []), ...strList(raw.uses)])];

    const commitsSet = new Set<string>([...strList(raw.commits)]);
    if (typeof raw.escrowItem === 'string' && raw.escrowItem) commitsSet.add(raw.escrowItem);
    for (const t of escrowedTemplates) {
      if (!uses.length || uses.includes(t)) commitsSet.add(t);
    }

    const consumesSet = new Set<string>([...strList(raw.consumes), ...strList(stateRes.consumedTemplates)]);
    if (typeof raw.consumeItem === 'string' && raw.consumeItem) consumesSet.add(raw.consumeItem);
    if (typeof stateRes.consumedTemplateId === 'string' && stateRes.consumedTemplateId) {
      consumesSet.add(stateRes.consumedTemplateId);
    }

    const evidenceSet = new Set<string>();
    for (const reqId of strList(raw.requires)) {
      if (visibleNodeIds.has(reqId) && reqId !== nodeId) evidenceSet.add(reqId);
    }
    if (Array.isArray(raw.requiresAny)) {
      for (const group of raw.requiresAny) {
        for (const reqId of strList(group)) {
          if (visibleNodeIds.has(reqId) && reqId !== nodeId) evidenceSet.add(reqId);
        }
      }
    }
    for (const evId of [...strList(raw.evidence), ...strList(raw.grantsEvidence)]) {
      if (visibleNodeIds.has(evId) && evId !== nodeId) evidenceSet.add(evId);
    }
    if (raw.terminal === true || n.type === 'choice' || raw.type === 'choice') {
      for (let i = 0; i < idx; i++) {
        const prev = projNodes[i];
        const prevId = String(prev.id || '');
        if (prevId && prevId !== nodeId) evidenceSet.add(prevId);
      }
    }
    for (const evNode of projNodes) {
      const evId = String(evNode.id || '');
      if (evNode.type === 'evidence' && evId && evId !== nodeId && (evNode.status === 'discovered' || evNode.status === 'completed')) {
        if (raw.terminal === true || n.type === 'choice' || raw.type === 'choice') evidenceSet.add(evId);
      }
    }

    const chosen = committedChoiceByNode.get(nodeId) || null;
    return {
      id: nodeId,
      speaker: cast.speaker,
      expression: cast.expression,
      document: cast.document,
      detail: String(n.description || raw.description || ''),
      lore: raw.district ? `Filed in ${String(raw.district)}.` : 'City archive step.',
      hintCount: 3,
      uses,
      commits: [...commitsSet],
      consumes: [...consumesSet],
      evidence: [...evidenceSet],
      ...(chosen ? { choiceId: chosen } : {}),
    };
  });
  const explanation = proj.status === 'completed'
    ? {
        evidence: projNodes.filter((n) => n.status === 'completed').map((n) => ({
          title: n.title,
          text: n.description || 'Completed step on the official case file.',
        })),
        conclusions: [{ title: graph.title, text: 'Case closed and archived in your bloodline ledger.' }],
      }
    : null;
  const visibleState = projNodes.map((n) => `${String(n.id)}:${String(n.status)}`).join('|');
  return {
    graphId: graph.id,
    title: graph.title,
    status: proj.status,
    instanceId,
    operationId: activeOpId,
    visibleState,
    choices: liveChoices,
    nodes,
    explanation,
  };
}

export async function investigationHint(db: Queryable, accountId: DomainValue, ch: CharacterRecord, graphId: DomainValue, nodeId: DomainValue, rawLevel: DomainValue) {
  const level = parseStrictInt(rawLevel);
  if (!Number.isInteger(level) || level < 1 || level > 3) throw new GameError('bad_hint_level', 'Hint level must be 1, 2, or 3.');
  const graph = resolveMysteryGraph(graphId, Date.now(), { allowHistoricalTimed: true });
  if (!graph) throw new GameError('mystery_graph', 'No such investigation file.');
  const proj = await safeProjection(db, accountId, ch, graph);
  const visible = (proj.nodes || []).find((n: DomainValue) => n.id === safeStr(nodeId));
  if (!visible) throw new GameError('mystery_node_unavailable', 'That step has not been revealed yet.');
  const raw = (graph.nodes || []).find((g) => g.id === visible.id) ?? null;
  const districtNote = raw?.district ? `Stand in ${raw.district}` : 'Review your current district';
  const itemNote = raw?.requiredItem ? ` and carry ${ITEM_TEMPLATES[raw.requiredItem]?.title || raw.requiredItem} on your character` : '';
  if (level === 1) {
    return { level, label: 'Nudge', text: `Check the conditions listed on "${visible.title}".` };
  }
  if (level === 2) {
    return { level, label: 'Clue reference', text: `${districtNote}${itemNote} before triggering the issued action.` };
  }
  return {
    level,
    label: 'Explicit guidance',
    text: `${districtNote}${itemNote}${raw?.minLevel ? ` at Level ${raw.minLevel}+` : ''}, then select the issued button on "${visible.title}".`,
  };
}

export async function investigationItemsBoard(db: Queryable, accountId: DomainValue, ch: CharacterRecord) {
  const acctId = String(accountId);
  const charId = String(ch.id);
  const nowMs = Date.now();
  const acctInv = await inventoryBoard(db, { scope: 'account', id: acctId });
  const charInv = await inventoryBoard(db, { scope: 'character', id: charId });

  const mysteryRows = (await db.query<{ id: string; graph_id: string; status: string }>(
    `SELECT id, graph_id, status
       FROM mystery_instances
      WHERE authority_account_id=$1 AND status IN ('active', 'completed')
      ORDER BY updated_at DESC`,
    [acctId],
  )).rows;
  const mysteryById = new Map<string, { id: string; graphId: string; status: string; title: string }>();
  const mysteryByGraph = new Map<string, { id: string; graphId: string; status: string; title: string }>();
  const activeReqByTemplate = new Map<string, { graphId: string; operationId: string; title: string; kind: 'mystery' }>();

  for (const m of mysteryRows) {
    const g = resolveMysteryGraph(m.graph_id, nowMs, { allowHistoricalTimed: true });
    const entry = {
      id: String(m.id),
      graphId: String(m.graph_id),
      status: String(m.status),
      title: String(g?.title || m.graph_id),
    };
    mysteryById.set(entry.id, entry);
    if (!mysteryByGraph.has(entry.graphId) || entry.status === 'active') {
      mysteryByGraph.set(entry.graphId, entry);
    }
    if (entry.status === 'active' && Array.isArray(g?.nodes)) {
      for (const node of g.nodes as Array<Record<string, unknown>>) {
        const reqTpl = typeof node.requiredItem === 'string' ? node.requiredItem : null;
        if (reqTpl && !activeReqByTemplate.has(reqTpl)) {
          activeReqByTemplate.set(reqTpl, {
            graphId: entry.graphId,
            operationId: entry.id,
            title: entry.title,
            kind: 'mystery',
          });
        }
      }
    }
  }

  const opRows = (await db.query<{ id: string; graph_id: string; operation_node_id: string; status: string }>(
    `SELECT DISTINCT wo.id, wo.graph_id, wo.operation_node_id, wo.status
       FROM world_operations wo
       LEFT JOIN world_operation_roles wor ON wor.operation_id = wo.id AND wor.account_id = $1
       LEFT JOIN crew_members cm ON cm.crew_id = wo.crew_id AND cm.account_id = $1
      WHERE wo.status IN ('forming', 'active')
        AND (wo.opened_by_account_id=$1 OR wor.account_id IS NOT NULL OR cm.account_id IS NOT NULL)
      ORDER BY wo.id DESC`,
    [acctId],
  )).rows;
  const opById = new Map<string, { id: string; graphId: string; title: string; status: string }>();
  for (const op of opRows) {
    const g = resolveMysteryGraph(op.graph_id, nowMs, { allowHistoricalTimed: true });
    opById.set(String(op.id), {
      id: String(op.id),
      graphId: String(op.graph_id),
      title: String(g?.title || op.operation_node_id || op.graph_id),
      status: String(op.status),
    });
  }
  const activePierOp = opRows.length
    ? opById.get(String(opRows[0].id)) || null
    : null;

  const escrowRows = (await db.query<{ item_id: string; operation_id: string; template_id: string; state: string }>(
    `SELECT oe.item_id, oe.operation_id, ii.template_id, ii.state
       FROM operation_escrow oe
       JOIN item_instances ii ON ii.id = oe.item_id
      WHERE (oe.depositor_scope='account' AND oe.depositor_id=$1)
         OR (oe.depositor_scope='character' AND oe.depositor_id=$2)
      ORDER BY oe.created_at DESC`,
    [acctId, charId],
  )).rows;

  const escrowedIds = new Set<string>();
  const escrowedItems = escrowRows.map((er) => {
    const itemId = String(er.item_id);
    const opId = String(er.operation_id);
    const tplId = String(er.template_id);
    escrowedIds.add(itemId);
    const op = opById.get(opId) || null;
    const ms = mysteryById.get(opId) || null;
    const linkedGraphId = op?.graphId || ms?.graphId || null;
    const titleOfWork = op?.title || ms?.title || 'Active Fieldwork Commitment';
    return {
      id: itemId,
      templateId: tplId,
      title: ITEM_TEMPLATES[tplId]?.title || tplId,
      state: String(er.state || 'escrowed'),
      kind: op ? 'operation' : 'mystery',
      origin: op ? `Escrowed for ${op.title}` : ms ? `Escrowed for ${ms.title}` : 'Committed to fieldwork escrow',
      graphId: linkedGraphId,
      operationId: opId,
      titleOfWork,
      returnConditions: 'Released back to your custody when the case or operation closes or is canceled.',
    };
  });

  const all = [
    ...acctInv.items.map((it: { id: string; templateId: string; state?: string }) => ({ ...it, scopeLabel: 'Account custody' })),
    ...charInv.items.map((it: { id: string; templateId: string; state?: string }) => ({ ...it, scopeLabel: `Carried by ${ch.name}` })),
  ].filter((it) => !escrowedIds.has(String(it.id)));

  const ownedItems = all.map((it) => {
    const tplId = String(it.templateId);
    const reqLink = activeReqByTemplate.get(tplId) || null;
    const keepsakeGraphId = Object.hasOwn(KEEPSAKE_GRAPH_BY_TEMPLATE, tplId) ? KEEPSAKE_GRAPH_BY_TEMPLATE[tplId] : null;
    const keepsakeMystery = keepsakeGraphId ? mysteryByGraph.get(keepsakeGraphId) || null : null;
    const pierLink = tplId === 'item:quiet_pier_manifest' && activePierOp ? activePierOp : null;

    const kind = pierLink ? 'operation' : (reqLink || keepsakeMystery ? 'mystery' : null);
    const linkedGraphId = pierLink?.graphId || reqLink?.graphId || keepsakeMystery?.graphId || keepsakeGraphId || null;
    const linkedOpId = pierLink?.id || reqLink?.operationId || (keepsakeMystery ? keepsakeMystery.id : null);
    const titleOfWork = pierLink?.title
      || reqLink?.title
      || keepsakeMystery?.title
      || (keepsakeGraphId ? String(resolveMysteryGraph(keepsakeGraphId, nowMs, { allowHistoricalTimed: true })?.title || it.scopeLabel) : it.scopeLabel);

    return {
      id: it.id,
      templateId: tplId,
      title: ITEM_TEMPLATES[tplId]?.title || tplId,
      state: it.state || 'active',
      ...(kind ? { kind } : {}),
      origin: it.scopeLabel,
      graphId: linkedGraphId,
      operationId: linkedOpId,
      titleOfWork,
      returnConditions: linkedOpId
        ? `Linked to ${titleOfWork}; conserved in your account or current character custody.`
        : 'Conserved item stays in your account or current character custody.',
    };
  });

  return {
    items: [...escrowedItems, ...ownedItems],
  };
}

export async function storyCaseDetail(db: Queryable, accountId: DomainValue, ch: CharacterRecord, graphId: DomainValue) {
  const graph = resolveMysteryGraph(graphId, Date.now(), { allowHistoricalTimed: true });
  if (!graph) throw new GameError('mystery_graph', 'No such story file.');
  const proj = await safeProjection(db, accountId, ch, graph);
  const castInfo = speakerForGraph(graph);
  const completed = proj.status === 'completed';
  const nodes = Array.isArray(proj.nodes) ? proj.nodes : [];
  const documents = nodes.map((n: DomainValue) => ({
    id: n.id,
    graphId: graph.id,
    title: n.title,
    form: castInfo.document,
    text: n.description || `${n.title} — filed on the city case sheet.`,
  }));
  const variants = nodes.map((n: DomainValue) => ({
    nodeId: n.id,
    speaker: castInfo.speaker,
    expression: castInfo.expression,
    text: `"${n.description || n.title}"`,
    actionTerms: (n.uiActions || n.actions || []).map((a: DomainValue) => ({
      label: a.label,
      available: Boolean(a.available),
      consequence: a.consequence || 'Updates the official case file.',
    })),
  }));
  return {
    graphId: graph.id,
    instanceId: proj.instanceId || `${graph.id}:preview`,
    caseState: storyCaseState(proj),
    clock: { hour: new Date().getUTCHours() },
    opening: {
      title: graph.title,
      text: graph.description || `Case file opened in ${castInfo.place}.`,
    },
    cast: [{
      name: castInfo.speaker,
      role: castInfo.role,
      expression: castInfo.expression,
      place: castInfo.place,
      scene: `${castInfo.speaker} keeps quiet records in ${castInfo.place} and only confirms facts backed by the case sheet.`,
      references: nodes.map((n: DomainValue) => ({ id: n.id, status: n.status })),
    }],
    documents,
    variants,
    epilogue: completed ? { title: `Closed: ${graph.title}`, text: 'The verified record is sealed in your archive.' } : null,
    letters: completed
      ? [{ id: `letter:${graph.id}`, from: castInfo.speaker, subject: `After ${graph.title}`, text: 'Your paperwork held up under scrutiny. Keep the copy somewhere dry.' }]
      : [],
  };
}

export async function storyOverview(db: Queryable, accountId: DomainValue, ch: CharacterRecord) {
  const instRows = (await db.query(
    `SELECT graph_id, status FROM mystery_instances WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND status <> 'canceled'`,
    [ch.id, accountId],
  )).rows;
  const byGraph = new Map<string, string>();
  for (const r of instRows) {
    const gid = String(r.graph_id);
    const prev = byGraph.get(gid);
    if (!prev || r.status === 'completed' || (r.status === 'active' && prev !== 'completed')) {
      byGraph.set(gid, String(r.status || ''));
    }
  }
  const cases: DomainValue[] = [];
  const castMap = new Map<string, DomainValue>();
  const nowMs = Date.now();
  for (const gid of byGraph.keys()) {
    const graph = resolveMysteryGraph(gid, nowMs, { allowHistoricalTimed: true });
    if (!graph) continue;
    const detail = await storyCaseDetail(db, accountId, ch, graph.id);
    cases.push(detail);
    for (const c of detail.cast) castMap.set(c.name, c);
  }
  const completedCount = [...byGraph.values()].filter((s) => s === 'completed').length;
  return {
    clock: { hour: new Date().getUTCHours() },
    cast: [...castMap.values()],
    cases,
    crossover: completedCount >= 2
      ? { title: 'Two Files on One Desk', text: 'Two closed city inquiries sit side by side in your ledger — the names in the margins are starting to rhyme.' }
      : null,
  };
}

// ── 7. QUESTING LEGACY & PRACTICE (/v1/questing, /v1/questing/practice) ─────────────────────────
const PRACTICE_EXERCISE = Object.freeze({
  id: 'pier-manifest-check',
  title: 'The Double-Stamped Pier Manifest',
  prompt: 'Select the two records that prove the crate was swapped after midnight rather than before docking.',
  items: [
    { id: 'c1', label: 'Harbor gate log: crane crew clocked out at 23:45.' },
    { id: 'c2', label: 'Customs seal #441: unbroken on arrival at 23:50.' },
    { id: 'c3', label: 'Night watchman receipt: replacement wax stamp billed at 00:35.' },
    { id: 'c4', label: 'Weather ledger: light fog over Pier Nine.' },
  ],
  solution: ['c2', 'c3'],
});

export async function questingBoard(db: Queryable, accountId: DomainValue, ch: CharacterRecord) {
  const completed = (await db.query(
    `SELECT graph_id, completed_at FROM mystery_instances WHERE authority_account_id=$1 AND status='completed' ORDER BY completed_at DESC`,
    [accountId],
  )).rows;
  const ownerGen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  const favors = (await db.query(
    `SELECT f.npc_character_id, f.favor, c.name, c.loc
       FROM city_npc_favors f
       INNER JOIN characters c
         ON c.id = f.npc_character_id
        AND c.alive
        AND c.is_npc
        AND c.generation = f.npc_generation
      WHERE f.owner_character_id=$1 AND f.owner_generation=$2 AND f.favor > 0`,
    [ch.id, ownerGen],
  )).rows;
  const solvedPractice = (await db.query(
    `SELECT 1 FROM ux_questing_practice WHERE account_id=$1 AND exercise_id=$2`,
    [accountId, PRACTICE_EXERCISE.id],
  )).rows.length > 0;

  const uniqueCompleted: DomainValue[] = [];
  const seenGraphs = new Set<string>();
  for (const r of completed) {
    const gid = String(r.graph_id);
    if (seenGraphs.has(gid)) continue;
    seenGraphs.add(gid);
    uniqueCompleted.push(r);
  }
  const distinctCases = uniqueCompleted.length;
  const nowMs = Date.now();
  const activeTimedGraphs = activeTimedWorldGraphs(nowMs) as Array<{ id: string; district?: string; title?: string }>;
  const timedByDistrict = new Map<string, string>();
  for (const tg of activeTimedGraphs) {
    if (tg?.district && tg?.id) timedByDistrict.set(String(tg.district).toLowerCase(), String(tg.id));
  }
  const primaryTimedId = activeTimedGraphs[0]?.id ? String(activeTimedGraphs[0].id) : null;
  const followupForDistrict = (dist: string, excludeGraphId?: string): string | null => {
    const key = dist.toLowerCase();
    const timed = timedByDistrict.get(key) || null;
    if (timed && timed !== excludeGraphId) return timed;
    const storyId = `district-${key}-story`;
    if (storyId !== excludeGraphId) return storyId;
    if (primaryTimedId && primaryTimedId !== excludeGraphId) return primaryTimedId;
    return storyId;
  };

  const districtScenes = uniqueCompleted
    .map((r: DomainValue) => {
      const graph = resolveMysteryGraph(r.graph_id, nowMs, { allowHistoricalTimed: true });
      const dist = graph?.district || graph?.nodes?.[0]?.district || null;
      if (!graph || !dist) return null;
      const distKey = String(dist).toLowerCase();
      return {
        id: `aftermath:${graph.id}`,
        scope: 'personal',
        districtId: distKey,
        title: `${graph.title} — closed on the record`,
        text: `Locals in ${distKey} still remember how you settled ${graph.title}.`,
        followupNamespace: followupForDistrict(distKey, String(graph.id)),
      };
    })
    .filter(Boolean);

  const acctStr = String(accountId);
  const vendettaRow = (await db.query<{ avenger_account: string; target_account: string; sworn: string; kills: number }>(
    `SELECT avenger_account, target_account, sworn, kills
       FROM vendettas
      WHERE (avenger_account=$1 OR target_account=$1)
        AND NOT COALESCE(concealed, false)
        AND expires_at > now()
      ORDER BY expires_at DESC
      LIMIT 1`,
    [acctStr],
  )).rows[0] || null;
  const topRivalRow = (await db.query<{ acct: string; n: string | number; last_at: string }>(
    `SELECT aggressor_account AS acct, COUNT(*) AS n, MAX(at) AS last_at
       FROM rival_events
      WHERE victim_account=$1
      GROUP BY aggressor_account
      ORDER BY COUNT(*) DESC, MAX(at) DESC
      LIMIT 1`,
    [acctStr],
  )).rows[0] || null;

  let nemesis: {
    name: string;
    characterId: string | null;
    district: string;
    strikes: number;
    vendetta: boolean;
    response: string;
    followupNamespace: string | null;
  } | null = null;

  const nemesisAcct = vendettaRow
    ? (String(vendettaRow.avenger_account) === acctStr ? String(vendettaRow.target_account) : String(vendettaRow.avenger_account))
    : (topRivalRow?.acct ? String(topRivalRow.acct) : null);

  if (nemesisAcct) {
    const liveRival = (await db.query<{
      id: string;
      name: string;
      loc: string;
      safe_until: string | Date | null;
      witpro_until: string | Date | null;
    }>(
      'SELECT id, name, loc, safe_until, witpro_until FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [nemesisAcct],
    )).rows[0] || null;
    const lastRival = liveRival || (await db.query<{ id: string; name: string }>(
      'SELECT id, name FROM characters WHERE account_id=$1 ORDER BY created_at DESC LIMIT 1',
      [nemesisAcct],
    )).rows[0] || null;
    const latestEvt = (await db.query<{ kind: string }>(
      `SELECT kind FROM rival_events
        WHERE victim_account=$1 AND aggressor_account=$2
        ORDER BY at DESC LIMIT 1`,
      [acctStr, nemesisAcct],
    )).rows[0] || null;
    const strikeCount = topRivalRow && String(topRivalRow.acct) === nemesisAcct
      ? Number(topRivalRow.n || 0)
      : Number((await db.query<{ n: string | number }>(
          'SELECT COUNT(*) AS n FROM rival_events WHERE victim_account=$1 AND aggressor_account=$2',
          [acctStr, nemesisAcct],
        )).rows[0]?.n || 0);
    const rivalName = String(lastRival?.name || 'An unnamed rival');
    // Respect Player Intel, Safehouse, and Witness Protection privacy gates:
    // never read or leak live characters.loc directly.
    let intelDist: string | null = null;
    if (liveRival?.id && !safeHoused(liveRival) && !witproActive(liveRival)) {
      const intel = await readPlayerIntel(db, acctStr, liveRival.id);
      if (typeof intel?.loc === 'string' && intel.loc.trim()) {
        intelDist = String(intel.loc).toLowerCase();
      }
    }
    const fallbackDist = String(ch.loc || 'docks').toLowerCase();
    const rivalDist = intelDist || fallbackDist;
    const distLabel = (DISTRICTS as Array<{ id: string; name: string }>).find((d) => d.id === rivalDist)?.name || rivalDist;
    const latestKind = latestEvt?.kind ? String(latestEvt.kind).replace(/_/g, ' ') : 'street trouble';
    const response = intelDist
      ? (vendettaRow
        ? `A sworn vendetta over ${String(vendettaRow.sworn || 'old blood')} keeps ${rivalName} on your last intel around ${distLabel}.`
        : `${rivalName} has moved on you ${strikeCount} time${strikeCount === 1 ? '' : 's'} (latest: ${latestKind}) — last known intel put them near ${distLabel}.`)
      : (vendettaRow
        ? `A sworn vendetta over ${String(vendettaRow.sworn || 'old blood')} keeps ${rivalName} watching your trail — run a detective search to pin their current district.`
        : `${rivalName} has moved on you ${strikeCount} time${strikeCount === 1 ? '' : 's'} (latest: ${latestKind}) — their current district is unconfirmed without fresh intel.`);
    nemesis = {
      name: rivalName,
      characterId: liveRival?.id ? String(liveRival.id) : null,
      district: rivalDist,
      strikes: strikeCount,
      vendetta: Boolean(vendettaRow),
      response,
      followupNamespace: followupForDistrict(rivalDist),
    };
  }

  return {
    reputation: {
      title: distinctCases >= 5 ? 'Seasoned City Investigator' : distinctCases >= 1 ? 'Filed Caseworker' : 'New Street Reader',
      distinctCases,
      categories: {
        core_cases: uniqueCompleted.filter((r: DomainValue) => !String(r.graph_id).startsWith('timed-case-')).length,
        timed_dispatches: uniqueCompleted.filter((r: DomainValue) => String(r.graph_id).startsWith('timed-case-')).length,
      },
    },
    relationships: favors.map((f: DomainValue) => ({
      name: f.name || 'District Resident',
      state: `favor_${f.favor}`,
      summary: `Favor ${f.favor}/3 in ${f.loc || 'the city'}.`,
    })),
    districtScenes,
    nemesis,
    services: [
      {
        id: 'reading-room',
        title: 'Archive Reading Room',
        summary: 'Practice isolating decisive evidence from noise. Awards +15 respect once per day — grants no cash or items.',
        unlocked: true,
        exercise: {
          id: PRACTICE_EXERCISE.id,
          title: PRACTICE_EXERCISE.title,
          prompt: PRACTICE_EXERCISE.prompt,
          items: PRACTICE_EXERCISE.items,
          solved: solvedPractice,
        },
      },
    ],
  };
}

export async function submitQuestingPractice(
  client: PoolClientLike,
  accountId: unknown,
  body: Record<string, unknown> = {},
  ch?: CharacterRecord,
  h?: ActionContext,
) {
  if (ch) {
    assertStreetActor(ch, { msgs: {
      jailed: 'No working Archive practice cases from lockup.',
      hosp: "You're laid up under the Doc's care.",
      safe: 'Surface from the safehouse before working Archive practice cases.',
      witpro: 'No working Archive practice cases under witness protection.',
    } });
  }
  const exerciseId = safeStr(body?.exerciseId);
  if (exerciseId !== PRACTICE_EXERCISE.id) throw new GameError('bad_exercise', 'Unknown practice exercise.');
  if (body?.ids !== undefined && (!Array.isArray(body.ids) || body.ids.some((x: unknown) => typeof x !== 'string'))) {
    throw new GameError('bad_ids', 'Provide an array of clue IDs.');
  }
  const ids = Array.isArray(body?.ids) ? [...new Set((body.ids as string[]).map((x) => x.trim()))].sort() : [];
  const expected = [...PRACTICE_EXERCISE.solution].sort();
  const solved = ids.length === expected.length && ids.every((v, i) => v === expected[i]);
  if (solved) {
    await client.query(
      'INSERT INTO ux_questing_practice (account_id, exercise_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [accountId, exerciseId],
    );
    let respectGained = 0;
    if (ch && h) {
      const firstDaily = await takeAccountDailyClaim(client, String(accountId), dayOf(), 'ux_questing_practice', 'daily');
      if (firstDaily) respectGained = gainRespect(h, ch, 15);
    }
    return {
      ok: true,
      solved: true,
      ...(respectGained > 0 ? { respectGained } : {}),
      message: respectGained > 0
        ? `Correct — the unbroken 23:50 seal and 00:35 replacement wax stamp prove a post-midnight swap (+${respectGained} respect).`
        : 'Correct — the unbroken 23:50 seal and 00:35 replacement wax stamp prove a post-midnight swap.',
    };
  }
  return { ok: true, solved: false, message: 'Not quite — compare the arrival seal time against the replacement wax stamp receipt.' };
}

// ── 8. COMMUNITY MYSTERY WORKSHOP (/v1/quest-workshop*) ─────────────────────────────────────────
const WORKSHOP_TEMPLATES = Object.freeze([
  { id: 'missing-ledger', title: 'The Missing Ledger', setup: 'A page vanished from the district books just before the midnight tally.', question: 'Who lifted the ledger page?' },
  { id: 'swapped-crate', title: 'The Swapped Crate', setup: 'A sealed dockside crate arrived filled with iron weights instead of stock.', question: 'Who engineered the crate swap?' },
  { id: 'forged-pass', title: 'The Forged Night Pass', setup: 'Someone crossed the lockhouse checkpoint with a freshly cut brass stamp.', question: 'Who forged the pass?' },
]);

const WORKSHOP_SCENES = Object.freeze([
  { id: 'pier-nine', label: 'Pier Nine Shed (The Docks)' },
  { id: 'backstage-alley', label: 'Marquee Backstage Alley (Neon Mile)' },
  { id: 'mill-three', label: 'Slag Pit Bench (The Foundry)' },
  { id: 'lock-seven', label: 'Lockhouse Seven (The Canal)' },
  { id: 'vestry-cloister', label: 'North Cloister (Cathedral Heights)' },
]);

const WORKSHOP_SUSPECTS = Object.freeze([
  { id: 's-vito', label: 'Vito the Tally Clerk', traits: ['night_shift', 'ink_stained', 'docks_key'] },
  { id: 's-lena', label: 'Lena the Switchboard Operator', traits: ['night_shift', 'wire_cutter', 'neon_pass'] },
  { id: 's-bruno', label: 'Bruno the Crane Boss', traits: ['day_shift', 'oil_gloves', 'docks_key'] },
  { id: 's-marta', label: 'Marta the Press Setter', traits: ['day_shift', 'ink_stained', 'brass_die'] },
  { id: 's-enzo', label: 'Enzo the Night Courier', traits: ['night_shift', 'oil_gloves', 'neon_pass'] },
]);

const WORKSHOP_CLUES = Object.freeze([
  { id: 'cl-night', text: 'The entry log shows the gate opened only during the night shift.', requiresTrait: 'night_shift' },
  { id: 'cl-day', text: 'Sunlight dust in the ledger fold dates the tampering to the day shift.', requiresTrait: 'day_shift' },
  { id: 'cl-ink', text: 'Fresh blue press ink smudged the inside latch.', requiresTrait: 'ink_stained' },
  { id: 'cl-oil', text: 'Heavy crane grease smeared the lockbox rim.', requiresTrait: 'oil_gloves' },
  { id: 'cl-wire', text: 'Cleanly snipped switchboard copper lay beside the doorway.', requiresTrait: 'wire_cutter' },
  { id: 'cl-docks', text: 'Only holders of a Docks pier key could unlock the inner hatch.', requiresTrait: 'docks_key' },
  { id: 'cl-neon', text: 'A Neon Mile stage pass stub dropped beneath the sill.', requiresTrait: 'neon_pass' },
  { id: 'cl-brass', text: 'Shavings from a hand-cut brass die dusted the sill.', requiresTrait: 'brass_die' },
]);

function matchingSuspectsForClues(clueIds: string[]) {
  const traits = clueIds
    .map((id) => WORKSHOP_CLUES.find((c) => c.id === id)?.requiresTrait)
    .filter(Boolean) as string[];
  return WORKSHOP_SUSPECTS.filter((s) => traits.every((t) => s.traits.includes(t)));
}

export async function questWorkshopBoard(db: Queryable, accountId: DomainValue) {
  const mineRows = (await db.query(
    'SELECT * FROM ux_community_mysteries WHERE author_account_id=$1 ORDER BY created_at DESC LIMIT 20',
    [accountId],
  )).rows;
  const pubRows = (await db.query(
    `SELECT m.*,
            COALESCE(AVG(s.rating) FILTER (WHERE s.rating IS NOT NULL), 0) AS avg_rating,
            COUNT(s.rating) AS rating_count,
            COALESCE(BOOL_OR(s.solved AND s.account_id = $1), false) AS solved_by_me
       FROM ux_community_mysteries m
       LEFT JOIN ux_community_mystery_solves s ON s.mystery_id = m.id
      WHERE m.status = 'published'
      GROUP BY m.id
      ORDER BY m.published_at DESC
      LIMIT 40`,
    [accountId],
  )).rows;

  return {
    templates: WORKSHOP_TEMPLATES,
    scenes: WORKSHOP_SCENES,
    suspects: WORKSHOP_SUSPECTS,
    clues: WORKSHOP_CLUES,
    mine: mineRows.map((r: DomainValue) => ({
      id: r.id,
      shareCode: r.share_code || null,
      sharePath: r.share_code ? `/case/${r.share_code}` : null,
      title: r.title,
      status: r.status,
      templateId: r.template_id,
      sceneId: r.scene_id,
      culpritId: r.culprit_id,
      clueIds: safeJson<string[]>(r.clue_ids_json, []),
      createdAt: new Date(r.created_at).toISOString(),
    })),
    published: pubRows.map((r: DomainValue) => ({
      id: r.id,
      shareCode: r.share_code || null,
      sharePath: r.share_code ? `/case/${r.share_code}` : null,
      title: r.title,
      authorCredit: r.author_name,
      isAuthor: r.author_account_id === accountId,
      solved: Boolean(r.solved_by_me),
      rating: Number(r.avg_rating || 0),
      ratings: Number(r.rating_count || 0),
      publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
    })),
  };
}

const MAX_MYSTERIES_PER_ACCOUNT = 20;

export async function createCommunityMystery(client: PoolClientLike, ch: CharacterRecord, body: DomainValue = {}) {
  if (typeof body?.title !== 'string') throw new GameError('bad_title', 'Mystery title must be 3 to 80 characters.');
  const title = clampStr(body.title, 80);
  if (title.length < 3) throw new GameError('bad_title', 'Mystery title must be 3 to 80 characters.');
  const templateId = safeStr(body?.templateId);
  const sceneId = safeStr(body?.sceneId);
  const culpritId = safeStr(body?.culpritId);
  if (!Array.isArray(body?.clueIds) || body.clueIds.some((x: unknown) => typeof x !== 'string')) {
    throw new GameError('bad_clues', 'Choose 2 to 6 approved clues.');
  }
  const clueIds: string[] = [...new Set((body.clueIds as string[]).map((x) => x.trim()))];
  if (!WORKSHOP_TEMPLATES.some((t) => t.id === templateId)) throw new GameError('bad_template', 'Choose an approved story template.');
  if (!WORKSHOP_SCENES.some((s) => s.id === sceneId)) throw new GameError('bad_scene', 'Choose an approved scene.');
  if (!WORKSHOP_SUSPECTS.some((s) => s.id === culpritId)) throw new GameError('bad_culprit', 'Choose an approved suspect.');
  if (clueIds.length < 2 || clueIds.length > 6 || clueIds.some((id) => !WORKSHOP_CLUES.some((c) => c.id === id))) {
    throw new GameError('bad_clues', 'Choose 2 to 6 approved clues.');
  }
  const matches = matchingSuspectsForClues(clueIds);
  if (matches.length !== 1 || matches[0].id !== culpritId) {
    throw new GameError('ambiguous_mystery', 'The selected clues must uniquely identify your chosen culprit (and no other suspect).');
  }
  const existingCount = Number((await client.query(
    'SELECT COUNT(*) n FROM ux_community_mysteries WHERE author_account_id=$1',
    [ch.account_id],
  )).rows[0]?.n || 0);
  if (existingCount >= MAX_MYSTERIES_PER_ACCOUNT) {
    throw new GameError('mystery_limit', `You may create at most ${MAX_MYSTERIES_PER_ACCOUNT} community mysteries.`);
  }
  const id = crypto.randomUUID();
  await client.query(
    `INSERT INTO ux_community_mysteries (id, author_account_id, author_name, title, template_id, scene_id, culprit_id, clue_ids_json, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft')`,
    [id, ch.account_id, ch.name, title, templateId, sceneId, culpritId, JSON.stringify(clueIds)],
  );
  return { ok: true, id, status: 'draft' };
}

export async function getCommunityMystery(db: Queryable, accountId: DomainValue, id: DomainValue) {
  const row = (await db.query('SELECT * FROM ux_community_mysteries WHERE id=$1', [safeStr(id)])).rows[0];
  if (!row || (row.status !== 'published' && row.author_account_id !== accountId)) {
    throw new GameError('not_found', 'That community mystery is not available.');
  }
  const tpl = WORKSHOP_TEMPLATES.find((t) => t.id === row.template_id) || WORKSHOP_TEMPLATES[0];
  const scene = WORKSHOP_SCENES.find((s) => s.id === row.scene_id) || WORKSHOP_SCENES[0];
  const clueIds = safeJson<string[]>(row.clue_ids_json, []);
  const solve = (await db.query('SELECT solved, rating FROM ux_community_mystery_solves WHERE mystery_id=$1 AND account_id=$2', [row.id, accountId])).rows[0] || null;
  return {
    mystery: {
      id: row.id,
      title: row.title,
      authorCredit: row.author_name,
      isAuthor: row.author_account_id === accountId,
      setup: tpl.setup,
      question: tpl.question,
      scene,
      clues: clueIds.map((cid) => WORKSHOP_CLUES.find((c) => c.id === cid)).filter(Boolean),
      suspects: WORKSHOP_SUSPECTS.map((s) => ({ id: s.id, label: s.label })),
      solved: Boolean(solve?.solved),
      myRating: solve?.rating != null ? Number(solve.rating) : null,
    },
  };
}

export async function publishCommunityMystery(client: PoolClientLike, accountId: DomainValue, id: DomainValue) {
  const row = (await client.query('SELECT * FROM ux_community_mysteries WHERE id=$1 AND author_account_id=$2 FOR UPDATE', [safeStr(id), accountId])).rows[0];
  if (!row) throw new GameError('not_found', 'Mystery draft not found.');
  if (row.status === 'published') {
    let existingCode = row.share_code ? String(row.share_code) : '';
    if (!existingCode) {
      existingCode = makeSixCharCode();
      await client.query('UPDATE ux_community_mysteries SET share_code=$2 WHERE id=$1 AND share_code IS NULL', [row.id, existingCode]);
    }
    return { ok: true, id: row.id, status: 'published', shareCode: existingCode, sharePath: `/case/${existingCode}` };
  }
  const clueIds = safeJson<string[]>(row.clue_ids_json, []);
  const matches = matchingSuspectsForClues(clueIds);
  if (matches.length !== 1 || matches[0].id !== row.culprit_id) {
    throw new GameError('ambiguous_mystery', 'Clues no longer uniquely identify the culprit.');
  }
  let shareCode = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = makeSixCharCode();
    const taken = (await client.query('SELECT 1 FROM ux_community_mysteries WHERE share_code=$1', [candidate])).rows[0];
    if (!taken) { shareCode = candidate; break; }
  }
  if (!shareCode) shareCode = makeSixCharCode();
  await client.query(
    `UPDATE ux_community_mysteries SET status='published', share_code=COALESCE(share_code, $2), published_at=now() WHERE id=$1`,
    [row.id, shareCode],
  );
  return { ok: true, id: row.id, status: 'published', shareCode, sharePath: `/case/${shareCode}` };
}

export async function communityMysteryByCode(db: Queryable, rawCode: unknown) {
  const shareCode = String(rawCode || '').trim().toUpperCase().replace(/^CASE-/, '').replace(/[^A-Z0-9]/g, '');
  if (shareCode.length !== 6) {
    return { found: false, shareCode: shareCode || '------' };
  }
  const row = (await db.query(
    `SELECT m.*,
            COALESCE(AVG(s.rating) FILTER (WHERE s.rating IS NOT NULL), 0) AS avg_rating,
            COUNT(*) FILTER (WHERE s.solved) AS solve_count
       FROM ux_community_mysteries m
       LEFT JOIN ux_community_mystery_solves s ON s.mystery_id = m.id
      WHERE m.share_code = $1 AND m.status = 'published'
      GROUP BY m.id
      LIMIT 1`,
    [shareCode],
  )).rows[0] as {
    id: string;
    share_code: string;
    title: string;
    author_name: string;
    template_id: string;
    scene_id: string;
    clue_ids_json: string;
    avg_rating: number | string;
    solve_count: number | string;
  } | undefined;
  if (!row) return { found: false, shareCode };
  const tpl = WORKSHOP_TEMPLATES.find((t) => t.id === row.template_id) || WORKSHOP_TEMPLATES[0];
  const scene = WORKSHOP_SCENES.find((s) => s.id === row.scene_id) || WORKSHOP_SCENES[0];
  const clueIds = safeJson<string[]>(row.clue_ids_json, []);
  return {
    found: true,
    id: row.id,
    shareCode: row.share_code,
    sharePath: `/case/${row.share_code}`,
    title: row.title,
    authorName: row.author_name,
    setup: tpl.setup,
    question: tpl.question,
    sceneId: scene.id,
    sceneLabel: scene.label,
    clues: clueIds.map((cid) => WORKSHOP_CLUES.find((c) => c.id === cid)).filter(Boolean),
    suspects: WORKSHOP_SUSPECTS.map((s) => ({ id: s.id, label: s.label })),
    avgRating: Math.round(Number(row.avg_rating || 0) * 10) / 10,
    solveCount: Number(row.solve_count || 0),
  };
}

export async function featuredCommunityCase(db: Queryable) {
  const row = (await db.query(
    `SELECT m.id, m.share_code, m.title, m.author_name, m.scene_id, m.template_id,
            COALESCE(AVG(s.rating) FILTER (WHERE s.rating IS NOT NULL), 0) AS avg_rating,
            COUNT(*) FILTER (WHERE s.solved) AS solve_count
       FROM ux_community_mysteries m
       LEFT JOIN ux_community_mystery_solves s ON s.mystery_id = m.id
      WHERE m.status = 'published'
      GROUP BY m.id
      ORDER BY COALESCE(AVG(s.rating) FILTER (WHERE s.rating IS NOT NULL), 0) DESC,
               COUNT(*) FILTER (WHERE s.solved) DESC,
               m.published_at DESC
      LIMIT 1`,
  )).rows[0] as {
    id: string;
    share_code: string | null;
    title: string;
    author_name: string;
    scene_id: string;
    template_id: string;
    avg_rating: number | string;
    solve_count: number | string;
  } | undefined;
  if (!row) return null;
  const scene = WORKSHOP_SCENES.find((s) => s.id === row.scene_id) || WORKSHOP_SCENES[0];
  return {
    id: row.id,
    shareCode: row.share_code || null,
    sharePath: row.share_code ? `/case/${row.share_code}` : null,
    title: row.title,
    authorName: row.author_name,
    sceneLabel: scene.label,
    avgRating: Math.round(Number(row.avg_rating || 0) * 10) / 10,
    solveCount: Number(row.solve_count || 0),
  };
}

export async function solveCommunityMystery(
  client: PoolClientLike,
  accountId: unknown,
  id: unknown,
  body: Record<string, unknown> = {},
  ch?: CharacterRecord,
  h?: ActionContext,
) {
  if (ch) {
    assertStreetActor(ch, { msgs: {
      jailed: 'No solving workshop mysteries from lockup.',
      hosp: "You're laid up under the Doc's care.",
      safe: 'Surface from the safehouse before solving workshop mysteries.',
      witpro: 'No solving workshop mysteries under witness protection.',
    } });
  }
  const row = (await client.query(`SELECT * FROM ux_community_mysteries WHERE id=$1 AND status='published'`, [safeStr(id)])).rows[0];
  if (!row) throw new GameError('not_found', 'Published mystery not found.');
  if (row.author_account_id === accountId) throw new GameError('own_mystery', 'You authored this mystery.');
  if (typeof body?.suspectId !== 'string' || !body.suspectId.trim()) {
    throw new GameError('bad_suspect', 'Choose a suspect.');
  }
  const suspectId = body.suspectId.trim();
  const solved = suspectId === row.culprit_id;
  if (solved) {
    await client.query(
      `INSERT INTO ux_community_mystery_solves (mystery_id, account_id, solved, updated_at)
       VALUES ($1,$2,true,now())
       ON CONFLICT (mystery_id, account_id) DO UPDATE SET solved=true, updated_at=now()`,
      [row.id, accountId],
    );
    let respectGained = 0;
    if (ch && h) {
      const firstDaily = await takeAccountDailyClaim(client, String(accountId), dayOf(), 'ux_workshop_solve', 'daily');
      if (firstDaily) respectGained = gainRespect(h, ch, 15);
    }
    return {
      ok: true,
      solved: true,
      ...(respectGained > 0 ? { respectGained } : {}),
      message: respectGained > 0
        ? `Case solved — your deduction matches the workshop record (+${respectGained} respect).`
        : 'Case solved — your deduction matches the workshop record.',
    };
  }
  return { ok: true, solved: false, message: 'That suspect does not match every clue. Re-read the evidence.' };
}

export async function rateCommunityMystery(client: PoolClientLike, accountId: DomainValue, id: DomainValue, body: DomainValue = {}, ch?: CharacterRecord) {
  if (ch) {
    assertStreetActor(ch, { msgs: {
      jailed: 'No rating workshop mysteries from lockup.',
      hosp: "You're laid up under the Doc's care.",
      safe: 'Surface from the safehouse before rating workshop mysteries.',
      witpro: 'No rating workshop mysteries under witness protection.',
    } });
  }
  const stars = parseStrictInt(body?.stars);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new GameError('bad_rating', 'Choose a rating between 1 and 5 stars.');
  const row = (await client.query(`SELECT * FROM ux_community_mysteries WHERE id=$1 AND status='published'`, [safeStr(id)])).rows[0];
  if (!row) throw new GameError('not_found', 'Published mystery not found.');
  if (row.author_account_id === accountId) throw new GameError('own_mystery', 'You cannot rate your own mystery.');
  const solve = (await client.query(`SELECT solved FROM ux_community_mystery_solves WHERE mystery_id=$1 AND account_id=$2`, [row.id, accountId])).rows[0];
  if (!solve?.solved) throw new GameError('solve_first', 'Solve the mystery before rating it.');
  await client.query(
    `UPDATE ux_community_mystery_solves SET rating=$3, updated_at=now() WHERE mystery_id=$1 AND account_id=$2`,
    [row.id, accountId, stars],
  );
  return { ok: true, myRating: stars };
}
