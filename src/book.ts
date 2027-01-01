import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE BOOK — server-defined nine-chapter progression ledger over existing city facts (Track C).
import { BOOK, CRIMES, RACKETS, hospitalized, inHole, isMade, jailed, levelOf, madeRungIdx, masteryLvlOf, pickHotLootItem, safeHoused, witproActive } from './rules.ts';
import { GameError, gainRespect } from './game.ts';
import { accountDailyClaims, takeAccountDailyClaim } from './accountdaily.ts';
import { grantHotLootItem } from './hotloot.ts';
import { logCollect } from './collection.ts';
import { CHECKS, extraSignals } from './career.ts';
import { commissionChair } from './commission.ts';

export const BOOK_CHAPTER_REWARDS: Record<string, { cash: number; respect: number; hotTier: string; title: string }> = Object.freeze({
  ch1_street_thug: { cash: 10_000, respect: 80, hotTier: 'uncommon', title: 'MADE THE BLOCK' },
  ch2_hustler: { cash: 25_000, respect: 250, hotTier: 'rare', title: 'STREET HUSTLER' },
  ch3_runner: { cash: 55_000, respect: 600, hotTier: 'rare', title: 'NIGHT RUNNER' },
  ch4_enforcer: { cash: 110_000, respect: 1_200, hotTier: 'epic', title: 'HEAVY HAND' },
  ch5_associate: { cash: 200_000, respect: 2_200, hotTier: 'epic', title: 'INNER CIRCLE' },
  ch6_soldier: { cash: 350_000, respect: 4_000, hotTier: 'epic', title: 'BLOOD OATH' },
  ch7_capo: { cash: 600_000, respect: 7_500, hotTier: 'epic', title: 'CAPO OF THE BOOK' },
  ch8_underboss: { cash: 1_000_000, respect: 12_000, hotTier: 'epic', title: 'RIGHT HAND' },
  ch9_don: { cash: 2_000_000, respect: 25_000, hotTier: 'immortal', title: 'THE LAST WORD' },
});

const n = (x: DomainValue) => Number(x || 0);

const EXTRA_CACHE_TTL_MS = 60_000;
const EXTRA_CACHE_MAX = 2000;
const extraCache = new Map<string, { extra: DomainValue; at: number }>();

function cacheExtra(charId: DomainValue, extra: DomainValue) {
  if (!charId) return;
  const key = String(charId);
  if (extraCache.size >= EXTRA_CACHE_MAX && !extraCache.has(key)) {
    const oldest = extraCache.keys().next().value;
    if (oldest !== undefined) extraCache.delete(oldest);
  }
  extraCache.set(key, { extra: { ...extra }, at: Date.now() });
}

function cachedExtra(charId: DomainValue): DomainValue | null {
  if (!charId) return null;
  const entry = extraCache.get(String(charId));
  if (!entry) return null;
  if (Date.now() - entry.at > EXTRA_CACHE_TTL_MS) {
    extraCache.delete(String(charId));
    return null;
  }
  return entry.extra;
}

export function bookTabGateDate(): Date | null {
  const raw = process.env.BOOK_TAB_GATE_FROM !== undefined
    ? String(process.env.BOOK_TAB_GATE_FROM).trim()
    : String(BOOK.TAB_GATE_FROM || '').trim();
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isFinite(d.getTime()) ? d : null;
}

export function isBookGated(ch: DomainValue, acct: DomainValue = {}): boolean {
  const gateDate = bookTabGateDate();
  if (!gateDate) return false;
  if (Number(ch?.generation) !== 1) return false;
  if (acct?.agent_flag) return false;
  if (!ch?.created_at) return false;
  const created = new Date(ch.created_at);
  return Number.isFinite(created.getTime()) && created >= gateDate;
}

function bondsActive(): boolean {
  return Boolean(process.env.CHAIN_RPC_URL && process.env.OMERTA_BOND_ADDRESS);
}

function goalVisible(goal: DomainValue, liveBonds: boolean): boolean {
  if (goal.when === 'bondsActive') return liveBonds;
  return true;
}

function parseOnboard(acct: DomainValue): Record<string, unknown> {
  if (!acct?.onboard) return {};
  if (typeof acct.onboard === 'string') {
    try { return JSON.parse(acct.onboard || '{}') || {}; } catch { return {}; }
  }
  return acct.onboard || {};
}

function missionsDoneSet(owned: DomainValue): Set<string> {
  if (owned?.missionsDone instanceof Set) return owned.missionsDone;
  return new Set(Array.isArray(owned?.missionsDone) ? owned.missionsDone : []);
}

function evalGoal(
  goal: DomainValue,
  ch: DomainValue,
  acct: DomainValue,
  owned: DomainValue,
  extra: DomainValue,
  lvl: number,
  onboard: Record<string, unknown>,
  mdone: Set<string>,
): boolean {
  switch (goal.kind) {
    case 'mission':
      return mdone.has(String(goal.ref));
    case 'onboard':
      return !!onboard[String(goal.ref)];
    case 'career': {
      const fn = CHECKS[String(goal.ref)];
      return fn ? !!fn(ch, { acct, owned }, extra) : false;
    }
    case 'level':
      return lvl >= n(goal.at || 1);
    case 'mastery': {
      const m = owned?.mastery || {};
      if (goal.tracks) {
        return Object.values(m).filter((xp: DomainValue) => n(xp) > 0).length >= n(goal.tracks);
      }
      if (goal.track) {
        return masteryLvlOf(n(m[String(goal.track)])) >= n(goal.at || 1);
      }
      return Object.values(m).some((xp: DomainValue) => masteryLvlOf(n(xp)) >= n(goal.at || 1));
    }
    case 'acct':
      if (goal.bool) return !!acct?.[String(goal.field)];
      return n(acct?.[String(goal.field)]) >= n(goal.at || 1);
    case 'hustle':
      return !!extra.hustleDone;
    case 'owned': {
      const at = n(goal.at || 1);
      switch (goal.check) {
        case 'gun': return (owned?.guns || []).length >= at;
        case 'car': return (owned?.cars || []).length >= at;
        case 'racket':
        case 'rackets': return (owned?.rackets || []).length >= at;
        case 'racketId': return (owned?.rackets || []).includes(goal.ref);
        case 'business':
        case 'businesses': return (owned?.businesses || []).length >= at;
        case 'estate': return n(owned?.estate?.tier) >= at;
        case 'gang': return !!owned?.gang;
        case 'gangRole': return owned?.gangRole === 'boss' || owned?.gangRole === 'underboss';
        case 'seal': return n(owned?.gang?.seal) >= at;
        case 'foundation': return n(owned?.gang?.foundation) >= at;
        case 'path': return !!ch?.path;
        case 'skills': {
          const sk = owned?.skills;
          const count = sk instanceof Set ? sk.size : Array.isArray(sk) ? sk.length : 0;
          return count >= at;
        }
        case 'speakeasy': return !!owned?.speakeasy;
        case 'made': return isMade(acct);
        case 'ladder': return (madeRungIdx(acct) + 1) >= at;
        case 'monument': return !!extra.builtMonument;
        case 'bonds': return !!extra.hasBond;
        default: return false;
      }
    }
    default:
      return false;
  }
}

export function chapterIndexForLevel(lvl: number): number {
  const chapters = BOOK.CHAPTERS || [];
  let idx = 0;
  for (let i = 0; i < chapters.length; i++) {
    if (lvl >= n(chapters[i].lvl)) idx = i;
  }
  return idx;
}

function evaluateChapter(
  chDef: DomainValue,
  idx: number,
  currentIdx: number,
  ch: DomainValue,
  acct: DomainValue,
  owned: DomainValue,
  extra: DomainValue,
  lvl: number,
  onboard: Record<string, unknown>,
  mdone: Set<string>,
  liveBonds: boolean,
) {
  let chDone = 0;
  let chTotal = 0;
  let firstIncompleteMission: DomainValue = null;

  const milestones = (chDef.milestones || []).map((ms: DomainValue) => {
    const missions = (ms.missions || []).map((m: DomainValue) => {
      const goals = (m.goals || [])
        .filter((g: DomainValue) => goalVisible(g, liveBonds))
        .map((g: DomainValue) => {
          const done = evalGoal(g, ch, acct, owned, extra, lvl, onboard, mdone);
          return { id: g.id, label: g.label, kind: g.kind, done };
        });
      const done = goals.filter((g: DomainValue) => g.done).length;
      const of = goals.length;
      chDone += done;
      chTotal += of;
      const complete = of > 0 && done >= of;
      if (!complete && of > 0 && !firstIncompleteMission) {
        firstIncompleteMission = { id: m.id, title: m.title, tab: m.tab, done, of };
      }
      return { id: m.id, title: m.title, tab: m.tab, done, of, complete, goals };
    }).filter((m: DomainValue) => m.of > 0);
    return { id: ms.id, title: ms.title, missions };
  }).filter((ms: DomainValue) => ms.missions.length > 0);

  const pct = chTotal > 0 ? Math.round((chDone / chTotal) * 100) : 100;
  return {
    id: chDef.id,
    name: chDef.name,
    idx,
    lvl: n(chDef.lvl),
    nextLvl: n(chDef.nextLvl),
    beat: chDef.beat || '',
    done: chDone,
    of: chTotal,
    pct,
    unlocked: lvl >= n(chDef.lvl),
    current: idx === currentIdx,
    milestones,
    firstIncompleteMission,
  };
}

// ── Pure synchronous summary for view() — zero DB queries ──
export function bookProgress(
  ch: DomainValue,
  acct: DomainValue = {},
  owned: DomainValue = {},
  extraOverride: DomainValue = null,
) {
  const lvl = levelOf(n(ch?.respect));
  const chapters = BOOK.CHAPTERS || [];
  const currentIdx = chapterIndexForLevel(lvl);
  const onboard = parseOnboard(acct);
  const mdone = missionsDoneSet(owned);
  const liveBonds = bondsActive();
  const extra = extraOverride || owned?.extraSignals || cachedExtra(ch?.id) || {};

  const cur = evaluateChapter(chapters[currentIdx], currentIdx, currentIdx, ch, acct, owned, extra, lvl, onboard, mdone, liveBonds);
  let activeMission = cur.firstIncompleteMission;
  if (!activeMission) {
    for (let i = currentIdx + 1; i < chapters.length; i++) {
      const nextCh = evaluateChapter(chapters[i], i, currentIdx, ch, acct, owned, extra, lvl, onboard, mdone, liveBonds);
      if (nextCh.firstIncompleteMission) {
        activeMission = nextCh.firstIncompleteMission;
        break;
      }
    }
  }

  return {
    chapter: {
      id: cur.id,
      name: cur.name,
      idx: cur.idx,
      lvl: cur.lvl,
      nextLvl: cur.nextLvl,
      pct: cur.pct,
      beat: cur.beat,
    },
    mission: activeMission,
    chaptersTotal: chapters.length,
  };
}

// ── Full board for GET /v1/book & /v1/home ──
export async function bookBoard(ch: CharacterRecord, client: Queryable, h: ActionContext) {
  const acct = h.acct || {};
  const owned = h.owned || {};
  const lvl = levelOf(n(ch?.respect));
  const chaptersDef = BOOK.CHAPTERS || [];
  const currentIdx = chapterIndexForLevel(lvl);
  const onboard = parseOnboard(acct);
  const mdone = missionsDoneSet(owned);
  const liveBonds = bondsActive();

  const extra: DomainValue = h?.extraSignals
    ? { ...h.extraSignals }
    : await extraSignals(client, ch).catch(() => ({
      hustleDone: false, hasRacer: false, boughtShield: false, builtMonument: false,
    }));
  if (liveBonds) {
    try {
      const b = await client.query('SELECT 1 FROM bonds WHERE account_id=$1 LIMIT 1', [ch.account_id]);
      extra.hasBond = !!b.rows[0];
    } catch {
      extra.hasBond = false;
    }
  }
  cacheExtra(ch?.id, extra);

  const chair = await commissionChair(client).catch(() => null);
  const claimedChapters = await accountDailyClaims(client, ch.account_id, 0, 'book_chapter').catch(() => new Set<string>());

  const evaluated = chaptersDef.map((chDef: DomainValue, idx: number) => {
    const ev = evaluateChapter(chDef, idx, currentIdx, ch, acct, owned, extra, lvl, onboard, mdone, liveBonds);
    const reward = BOOK_CHAPTER_REWARDS[chDef.id] || null;
    const claimed = claimedChapters.has(chDef.id);
    const claimable = Boolean(reward && ev.of > 0 && ev.done >= ev.of && !claimed);
    return { ...ev, reward, claimed, claimable };
  });
  const cur = evaluated[currentIdx];
  let activeMission = cur.firstIncompleteMission;
  if (!activeMission) {
    for (let i = currentIdx + 1; i < evaluated.length; i++) {
      if (evaluated[i].firstIncompleteMission) {
        activeMission = evaluated[i].firstIncompleteMission;
        break;
      }
    }
  }

  const weenies = (BOOK.WEENIES || []).map((w: DomainValue) => {
    const source = w.kind === 'racket'
      ? RACKETS.find((r: DomainValue) => r.id === w.ref)
      : CRIMES.find((c: DomainValue) => c.id === w.ref);
    const reqLvl = n(source?.lvl ?? w.lvl);
    return {
      id: w.id,
      kind: w.kind,
      ref: w.ref,
      name: String(source?.name || w.name),
      lvl: reqLvl,
      tab: w.tab,
      tagline: w.tagline || '',
      unlocked: lvl >= reqLvl,
      levelsAway: Math.max(0, reqLvl - lvl),
      ...(w.chair ? { chair } : {}),
    };
  });

  return {
    chapter: {
      id: cur.id,
      name: cur.name,
      idx: cur.idx,
      lvl: cur.lvl,
      nextLvl: cur.nextLvl,
      pct: cur.pct,
      beat: cur.beat,
    },
    mission: activeMission,
    chaptersTotal: evaluated.length,
    summary: {
      chapterIdx: cur.idx,
      chapterName: cur.name,
      chapterPct: cur.pct,
      chaptersUnlocked: evaluated.filter((c: DomainValue) => c.unlocked).length,
      chaptersTotal: evaluated.length,
    },
    weenies,
    chapters: evaluated.map(({ firstIncompleteMission: _drop, ...rest }: DomainValue) => rest),
  };
}

export async function claimBookChapter(
  ch: CharacterRecord,
  chapterId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no collecting chapter chests from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No collecting chapter chests from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before claiming chapter chests.');
  if (witproActive(ch)) throw new GameError('witpro', 'No collecting chapter chests under witness protection.');
  const id = String(chapterId || '').trim();
  const chaptersDef = BOOK.CHAPTERS || [];
  const idx = chaptersDef.findIndex((c: DomainValue) => c.id === id);
  if (idx < 0) throw new GameError('bad_chapter', 'No such chapter in The Book.');
  const chDef = chaptersDef[idx];
  const reward = BOOK_CHAPTER_REWARDS[chDef.id];
  if (!reward) throw new GameError('bad_chapter', 'This chapter has no chest reward.');
  const acct = h.acct || {};
  const owned = h.owned || {};
  const lvl = levelOf(n(ch?.respect));
  const onboard = parseOnboard(acct);
  const mdone = missionsDoneSet(owned);
  const liveBonds = bondsActive();
  const extra: DomainValue = h?.extraSignals
    ? { ...h.extraSignals }
    : await extraSignals(client, ch).catch(() => ({
      hustleDone: false, hasRacer: false, boughtShield: false, builtMonument: false,
    }));
  if (liveBonds) {
    try {
      const b = await client.query('SELECT 1 FROM bonds WHERE account_id=$1 LIMIT 1', [ch.account_id]);
      extra.hasBond = !!b.rows[0];
    } catch { extra.hasBond = false; }
  }
  const ev = evaluateChapter(chDef, idx, chapterIndexForLevel(lvl), ch, acct, owned, extra, lvl, onboard, mdone, liveBonds);
  if (!(ev.of > 0 && ev.done >= ev.of)) {
    throw new GameError('incomplete', `Finish all goals in Chapter ${idx + 1} (${ev.done}/${ev.of}) before claiming its chest.`);
  }
  const latched = await takeAccountDailyClaim(client, ch.account_id, 0, 'book_chapter', chDef.id);
  if (!latched) throw new GameError('already_claimed', `You already claimed the Chapter ${idx + 1} chest.`);

  ch.cash = Number(ch.cash) + reward.cash;
  gainRespect(h, ch, reward.respect);
  ch.title = reward.title;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: reward.cash, reason: 'career:book_chapter', counterparty: chDef.id });

  const tier = reward.hotTier === 'immortal' && acct?.agent_flag ? 'epic' : reward.hotTier;
  const itemDef = pickHotLootItem(tier, Math.random(), { level: Math.max(lvl, Number(chDef.lvl || 1)) });
  const hotLootDrop = await grantHotLootItem(client, ch, itemDef, { source: `book_${chDef.id}` });
  if (tier === 'immortal') await logCollect(client, ch.account_id, 'immortals', itemDef.id);
  await h.track(client, ch.account_id, 'book_chapter_claim', { chapterId: chDef.id, cash: reward.cash, respect: reward.respect });
  return {
    ok: true,
    bookChapterClaim: true,
    chapterId: chDef.id,
    chapterName: chDef.name,
    reward,
    hotLootDrop,
    earnedTitle: reward.title,
  };
}
