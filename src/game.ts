import type { AccountPersistentRecord, ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, OwnedState, PoolClientLike, Queryable } from './types.ts';
// M1 core + shared transaction machinery. Every formula cites spec §7 / prototype v24.
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { newClueSalt, cluePuzzleOf } from './clue-puzzles.ts';
import { carChoiceQuote } from './car-choices.ts';
import { recordMeeting } from './contacts.ts';
import { recordPlayerIntel, requireKnownPlayer } from './playerintel.ts';
import { claimQualifiedAgentReferral } from './agentreferrals.ts';
import { activeOrdinance } from './commission.ts';
import { EventEmitter } from 'node:events';
import { CRIMES, DISTRICTS, DRUGS, GOODS, GUNS, RECRUIT_MILESTONES, CONSTANTS, RANKS,
         levelOf, rankIdxOf, cityEventOf, dayOf, priceBlock, referralXpBonus,
         assetEnergyCap, effStat, activeGearOf, gunConcealOf, assetsValue, cargoCapacity, tradeRankIdx,
         gangLevelOf, roleMultOf, weekOf, familyTaskOf, M3, M4,
         gunsValue, fleetValue, racketsValue, hitmanRankOf, sealOf, SKILLS, skillOf, UNDERWORLD, leadTaskOf, ONBOARD_TASKS,
         crewWageOwed, crewRehireDebt, crewCold, LAW, rapStageOf, bribeCostOf, retainerActive, witproActive,
         cityHourOf, cityLawEventOf, estateTierOf, foundationOf, foundationBleedMult, campaignOf, honorTierOf,
         SOLDIERS, soldierFxOf, CLUES, clueStepOf, rollClueTier, kingpinRankOf, tycoonRankOf, racketIncomeLeveled, empireTitles, launderRankOf, frontTitles, statesmanRankOf, seasonModOf, MAX_REVIVES_PER_SEASON, PACING,
         ACTIVITY, carCollateralValue, carOf, MASTERY, masteryLvlOf, masteryRankOf, masteryXpFor, pathFx, pathXpMult,
         REGIMEN, disciplineLvlOf, energyCapOf, nerveCapOf, BUSINESSES, WIRE, RIVALS, CORNER, cornerTasksOf,
         KITCHENS, labModuleCost, recyclesToDesk, DESK_RECYCLE_REASON, isMade, madeSeconds,
         MADE_LADDER, madeRungIdx, madeRungOf, ladderFx, ladderFenceMult, STAKE_LOCKS, stakeLockActive, effectiveStake,
         ASSETS, OPERATIONS, opSlotsOf, nextOpSlotLevel, MISSIONS, dailyJobsFor, resolveDailyBoard, dailyGuidanceFor, dailyLiveFor, jailed, safeHoused, hospitalized, inHole,
         CRIME_FAVOR, RANK_LAP, HOT_CRIME, hotCrimeOf, REST, restedCapOf, restedPreviewOf,
         SLEEP_WINDOW, CATCHUP, catchupMultOf, DYNASTY_CROWN, dynastyCrownCost, dynastyCrownPerksOf, parseLoadoutPresets, seasonDayOf,
         STABLE, SPEAKEASY, ESTATE, MADE, CREW, crewObjectiveOf, DEEDS, deedController , runOf, npcOf, usd, WALLET_FORGE, bustAttemptsLeft, bustRefillSeconds, stimLeft, safehouseLeftMs , coolLeft, coolWait,
         CRIME_SYNERGY, FLASHPOINT, flashpointOf, FIRST_SESSION_GRACE, CRIME_STREAK, SOCIAL_BOOSTS, effectiveStreetCooldownMs, activeGetawayCar, hasActiveInsideTip,
         HOT_LOOT_CONFIG, ROAD_TO_30_MILESTONES, endgameMilestonesOf, hotDropDistrictOf, hotLootSlotsOf,
         COMEBACK, CLEAN_HANDS, cleanHandsRankOf, activeSyndicateSynergies, statPerksOf, type StatPerks,
         DISCIPLINE_TRICKLE_OF, DISCIPLINE_TRICKLE_XP, diaryPerksOf, hasMasteryUnlock, hasTriadSynergy,
         maxCoatOf, skillGridSummary, tradeUnlocksOf, VAULT_FATIGUE, HIGH_TIER_FATIGUE, vaultFatigueMultOf, crimeFatigueMultOf, effectiveLevelOf, legendRankOf } from './rules.ts';
import { comebackBuffActive, COMEBACK_RETURN_GRACE_MS, computeAwayDays } from './comeback.ts';
import { withSavepoint } from './db.ts';
import {
  activeHomePrepBuffOf,
  computeDeedFootprint,
  computeDistrictStandingEntry,
  computeHomePrepBuffFromRow,
  districtStandingOf,
  keepsakeBonusesFromTemplateIds,
  UNDERWORLD_NPC_BY_DISTRICT,
  worldGraphKeepsakeBonusesOf,
  type WorldGraphKeepsakeBonuses,
} from './worldgraph.ts';
import { aggregateHotLootFx, rollLoudHotLoot, serializeHotLootRow } from './hotloot.ts';
import { primeTimeActiveBuffs } from './primetime.ts';
import { activeMonumentEraBonus } from './megaproject.ts';
import { activeReferendumEffects } from './referendum.ts';
import { recordTurfMomentum } from './social/gangs.ts';
import { accrue } from './accrual.ts';
import { captureAccrualEconomy, accrualEconomyIssues } from './economy-monitor.ts';
import { consumeStreetActionCooldown } from './actioncooldown.ts';
import { taskPuzzleContext } from './task-puzzle-jobs.ts';
import { consumeTaskPuzzle } from './task-puzzles.ts';
import { resolvedBoundedClaimIds, takeAccountDailyClaim } from './accountdaily.ts';
import { logCollect } from './collection.ts';
import { ensureWeeklyBulletinSnapshot } from './bulletin.ts';
import { claimFirst, firstTaken, __setAnnouncer } from './firsts.ts';
import { businessesFromRows } from './business.ts';
import { bookProgress, isBookGated } from './book.ts';
import { speakeasyOwnedFromRow } from './speakeasy.ts';
import { fightersFromRows } from './boxing.ts';
import { compoundSynergyOf, computeEstateBonuses, GALA_ACTIVE_SQL_EXPR, type EstateBonuses } from './estate.ts';
import { normalizeClientIp, normalizeClientIpAuthority } from './client-ip.ts';
import { DEED_BENEFITS_MIN_LEVEL, deedBenefitEligibilityAt, recordDeedBenefitEligibility } from './deedbenefits.ts';
import { crimeMinigameNonceOf, crimeRequiresMinigame, crimeSparkNonceOf, verifyCrimeMinigame, type CrimeSparkResult } from './crime-minigame.ts';
import { wearItemDurability } from './items.ts';
import { heirloomSchoolingMult } from './mastery.ts';

const uid = () => crypto.randomUUID();
const NEUTRAL_KEEPSAKE_BONUSES: WorldGraphKeepsakeBonuses = Object.freeze({
  hasBelladonnaArtifact: false,
  hasNeighborhoodNotebook: false,
  respectMult: 1,
  travelFareMult: 1,
  hustleMult: 1,
  extraHotLootPity: 0,
});
const NEUTRAL_ESTATE_BONUSES: EstateBonuses = {
  tier: 0,
  features: [],
  activeStaff: [],
  energyCapBonus: 0,
  crimeAndTradePrestigeMult: 1,
  kitchenAndSpeakeasyMult: 1,
  heatDecayMult: 1,
  scrutinyCutMult: 1,
  racePowerMult: 1,
  xpGainMult: 1,
  hospRecoveryMult: 1,
  boxingTrainMult: 1,
  stableFormMult: 1,
  marketPrestigeMult: 1,
  ambushEvasionBonus: 0,
  hotLootLuckMult: 1,
  defenseCombatMult: 1,
  speakeasyGuestBonus: 0,
  galaRespectMult: 1,
  galaBuffActive: false,
};

function estateBonusesFromOwned(owned: unknown): EstateBonuses {
  const b = owned && typeof owned === 'object' ? (owned as { estateBonuses?: unknown }).estateBonuses : null;
  if (b && typeof b === 'object' && typeof (b as EstateBonuses).energyCapBonus === 'number') {
    return b as EstateBonuses;
  }
  return NEUTRAL_ESTATE_BONUSES;
}
import { startFirstBlood } from './firstblood.ts';   // THE AHA MOMENT — assign a fresh player their first rival
import { offerStarterCrew } from './crew.ts';        // D1 — consent-preserving starter crew offers at L5
import { maybeCallback } from './callbacks.ts';       // E1 — mid-game narrative callback referencing prior history
export class GameError extends Error {
  code: string;
  data?: unknown;
  constructor(code: string, msg?: string, data?: unknown) {
    super(msg);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export function assertStreetActor(ch: CharacterRecord, opts: DomainValue = {}) {
  const m = opts.msgs || {};
  if (!opts.jailWaived && jailed(ch)) throw new GameError('jailed', m.jailed || 'No street work from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', m.safe || "Can't work the streets while you're to ground — a safehouse is a shield, not a bunker.");
  if (opts.witpro !== false && witproActive(ch)) throw new GameError('witpro', m.witpro || "You're in protective custody — keep your head down.");
  if (hospitalized(ch)) throw new GameError(opts.hospCode || 'hosp_self', m.hosp || "You're laid up under the Doc's care.");
  if (opts.energy != null && Number(ch.energy) < opts.energy) throw new GameError('energy', m.energy || `That takes ${opts.energy} energy.`);
}

export function parseStrictInt(
  raw: unknown,
  opts: { code?: string; message?: string; min?: number; max?: number } = {},
): number {
  const code = opts.code || 'args';
  const message = opts.message || 'Expected an integer value.';
  if (raw == null || typeof raw === 'boolean' || Array.isArray(raw) || typeof raw === 'object') {
    throw new GameError(code, message);
  }
  let n: number;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) throw new GameError(code, message);
    n = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) throw new GameError(code, message);
    n = Number(trimmed);
    if (!Number.isSafeInteger(n)) throw new GameError(code, message);
  } else {
    throw new GameError(code, message);
  }
  if (opts.min !== undefined && n < opts.min) throw new GameError(code, message);
  if (opts.max !== undefined && n > opts.max) throw new GameError(code, message);
  return n;
}

const allowTargetBleedingAls = new AsyncLocalStorage<boolean>();

export function runAllowingTargetBleeding<T>(fn: () => T): T {
  return allowTargetBleedingAls.run(true, fn);
}

export async function isBleedingOut(db: Queryable, charId: unknown): Promise<boolean> {
  if (!charId) return false;
  const row = (await db.query(
    `SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1`,
    [charId],
  )).rows[0];
  return Boolean(row);
}

export async function assertNotBleeding(
  db: Queryable,
  charId: unknown,
  message = "You're bleeding out — wait for a rescue or the end.",
): Promise<void> {
  if (await isBleedingOut(db, charId)) {
    throw new GameError('bleeding', message);
  }
}

export async function assertAccountNotBleeding(
  db: Queryable,
  accountId: unknown,
  message = "You're bleeding out — wait for a rescue or the end.",
): Promise<void> {
  if (!accountId) return;
  const row = (await db.query(
    `SELECT 1 FROM bleed_outs b
       JOIN characters c ON c.id = b.victim_id AND c.alive
      WHERE c.account_id=$1 AND b.status='bleeding'
      LIMIT 1`,
    [accountId],
  )).rows[0];
  if (row) throw new GameError('bleeding', message);
}

export const cleanText = (s: DomainValue) => (typeof s === 'string' ? s : (typeof s === 'number' ? String(s) : '')).replace(/[<>"\x60\x00-\x1F\x7F]/g, '');

export const deadlockToRetry = (e: DomainValue) =>
  (e?.code === '40P01' || e?.code === '23505' || e?.code === '55P03')
    ? new GameError('contention', 'The streets got crowded for a second — try that again.') : e;

export const bus = new EventEmitter();
let clueSavepoints: DomainValue = null; // probed once: does this DB support SAVEPOINT? (pg-mem doesn't)
bus.setMaxListeners(0);

export async function notify(client: Queryable, characterId: DomainValue, type: DomainValue, payload: DomainValue = {}) {
  await client.query('INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
    [uid(), characterId, type, JSON.stringify(payload)]);
  bus.emit(`me:${characterId}`, { type, payload });
}

export async function notifyOnce(client: PoolClientLike, characterId: DomainValue, type: DomainValue, payload: DomainValue = {}) {
  const body = JSON.stringify(payload);
  const seen = (await client.query(
    'SELECT 1 FROM notifications WHERE character_id=$1 AND type=$2 AND payload=$3 AND NOT delivered LIMIT 1',
    [characterId, type, body])).rows[0];
  if (seen) return false;
  await client.query('INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
    [uid(), characterId, type, body]);
  bus.emit(`me:${characterId}`, { type, payload });
  return true;
}

__setAnnouncer(async (client: PoolClientLike, first: DomainValue, accountId: DomainValue) => {
  const who = (await client.query(
    'SELECT id, name FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
  if (who) await notify(client, who.id, 'first_claimed', { id: first.id, name: first.name, blurb: first.blurb });
  bus.emit('streets', { type: 'first_claimed', who: who?.name || 'somebody', first: first.name });
});

export async function bumpFamilyTask(client: PoolClientLike, h: ActionContext, kind: DomainValue, amount: DomainValue) {
  const gangId = h.owned?.gangId;
  if (!gangId || !(amount > 0)) return;
  const wk = weekOf();
  const task = familyTaskOf(wk);
  if (task.key !== kind) return;
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!g) return;
  let prog = Number(g.weekly_progress), done = g.weekly_done;
  if (g.weekly_week !== wk) { prog = 0; done = false; }             // new week, new contract
  if (done) return;
  const members = Number((await client.query('SELECT COUNT(*) n FROM gang_members WHERE gang_id=$1', [gangId])).rows[0].n);
  const effGoal = task.goal * Math.max(1, Math.ceil(members / 4));
  prog += amount;
  let completed = false, omrPaid = 0;
  if (prog >= effGoal) {
    completed = true; done = true;
    const fund = (await client.query('SELECT * FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
    if (Number(fund.fund) >= M3.WEEKLY_OMR) {
      omrPaid = M3.WEEKLY_OMR;
      await client.query('UPDATE street_tax SET fund = fund - $1 WHERE id=1', [omrPaid]);
    }
    await client.query(
      'UPDATE gangs SET weekly_week=$2, weekly_progress=$3, weekly_done=true, lifetime_tribute = lifetime_tribute + $4, season_tribute = season_tribute + $4, omr_reserve = omr_reserve + $5 WHERE id=$1',
      [gangId, wk, prog, M3.WEEKLY_STANDING, omrPaid]);
    const writeLedger = typeof h?.ledger === 'function' ? h.ledger : ledger;
    if (omrPaid > 0) await writeLedger(client, { currency: 'omr', amount: omrPaid, reason: 'family:weekly', counterparty: gangId });
    bus.emit(`gang:${gangId}`, { type: 'weekly_done', task: task.id, omr: omrPaid });
  } else {
    await client.query('UPDATE gangs SET weekly_week=$2, weekly_progress=$3, weekly_done=false WHERE id=$1', [gangId, wk, prog]);
  }
  return { completed, prog, effGoal, omrPaid };
}

export async function ledger(client: Queryable, { characterId = null, accountId = null, currency, amount, reason, counterparty = null }: DomainValue, { beforeInsert }: DomainValue = {}) {
  if (beforeInsert !== undefined && typeof beforeInsert !== 'function') {
    throw new GameError('bad_ledger_hook', 'Ledger preparation requires an internal callback.');
  }
  const transactionId = uid();
  if (beforeInsert) await beforeInsert(transactionId);
  await client.query(
    'INSERT INTO transactions (id, character_id, account_id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [transactionId, characterId, accountId, currency, amount, reason, counterparty]);
  if (currency === 'omr' && amount < 0 && recyclesToDesk(reason)) {
    const back = -amount;
    await client.query('UPDATE desk_inventory SET balance = balance + $1, lifetime_in = lifetime_in + $1 WHERE id=1', [back]);
    await client.query(
      'INSERT INTO transactions (id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5)',
      [uid(), 'omr', back, DESK_RECYCLE_REASON, reason]);
  }
  return transactionId;
}
export async function rngLog(client: Queryable, characterId: DomainValue, action: DomainValue, roll: DomainValue, outcome: DomainValue) {
  await client.query('INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,$3,$4,$5)',
    [uid(), characterId, action, roll, outcome]);
}

const idList = (rows: DomainValue, col: DomainValue) => rows.map((r: DomainValue) => r[col]);
const cargoMap = (rows: DomainValue) => Object.fromEntries(rows.map((r: DomainValue) => [r.good_id, Number(r.qty)]));
const itemMap = (rows: DomainValue) => Object.fromEntries(rows.map((r: DomainValue) => [r.item_id, Number(r.qty)]));

export async function loadOwned(client: Queryable, ch: DomainValue) {
  const today = dayOf();   // bound as $3 below AND read by the work board's claimability rules
  const needDeeds = Boolean((DEEDS.PERK_TURF || DEEDS.PERK_OP_SLOTS) && levelOf(Number(ch.respect)) >= DEED_BENEFITS_MIN_LEVEL);
  const isPool = typeof (client as DomainValue)?.connect === 'function'
    && typeof (client as DomainValue)?.release !== 'function';
  const bulkSql = `
    SELECT 'rk' AS src, racket_id AS k, NULL::text AS k2, level::numeric AS n, NULL::numeric AS n2, NULL::timestamptz AS ts
      FROM character_rackets WHERE character_id=$1
    UNION ALL SELECT 'as', asset_id, NULL::text, NULL::numeric, NULL::numeric, NULL::timestamptz FROM character_assets WHERE character_id=$1
    UNION ALL SELECT 'cargo', good_id, NULL::text, qty::numeric, NULL::numeric, NULL::timestamptz FROM character_cargo WHERE character_id=$1 AND qty>0
    UNION ALL SELECT 'items', item_id, NULL::text, qty::numeric, NULL::numeric, NULL::timestamptz FROM character_items WHERE character_id=$1 AND qty>0
    -- gear splits IN-PLAY vs EXTRACTED (the owned.cars/nftCars pattern): an extracted piece is on the
    -- player's own ERC-1155 and has LEFT PLAY (rules.tail RARITY: "keep it in-game to use it (losable)
    -- or extract it on-chain (safe + tradeable, but it leaves play)") — before this split, extracted
    -- gear still fed effStat at every till, making extraction strictly free upside. The extracted list
    -- still matters: the account_gear row STAYS (PK-occupied), so re-mint and kill-loot must see it.
    UNION ALL SELECT 'gear', gear_id, NULL::text, NULL::numeric, NULL::numeric, NULL::timestamptz FROM account_gear WHERE account_id=$2 AND NOT minted_onchain AND NOT listed
    UNION ALL SELECT 'gearnft', gear_id, NULL::text, NULL::numeric, NULL::numeric, NULL::timestamptz FROM account_gear WHERE account_id=$2 AND minted_onchain
    UNION ALL SELECT 'guns', gun_id, NULL::text, NULL::numeric, NULL::numeric, NULL::timestamptz FROM character_guns WHERE character_id=$1
    UNION ALL SELECT 'gm', gang_id, role, NULL::numeric, NULL::numeric, joined_at FROM gang_members WHERE character_id=$1
    UNION ALL SELECT 'mk', drug_id, NULL::text, qty::numeric, NULL::numeric, NULL::timestamptz FROM makings WHERE character_id=$1 AND qty>0
    UNION ALL SELECT 'st', drug_id, NULL::text, qty::numeric, quality::numeric, NULL::timestamptz FROM stash WHERE character_id=$1
    UNION ALL SELECT 'sk', skill_id, NULL::text, NULL::numeric, NULL::numeric, NULL::timestamptz FROM character_skills WHERE character_id=$1
    UNION ALL SELECT 'npc', npc_id, NULL::text, standing::numeric, NULL::numeric, touched_at FROM npc_standing WHERE character_id=$1
    UNION ALL SELECT 'grudge', npc_id, NULL::text, count::numeric, NULL::numeric, since FROM npc_grudges WHERE character_id=$1 AND count > 0
    UNION ALL SELECT 'my', track_id, NULL::text, xp::numeric, NULL::numeric, NULL::timestamptz FROM masteries WHERE character_id=$1
    UNION ALL SELECT 'trait', track_id, trait_id, NULL::numeric, NULL::numeric, NULL::timestamptz FROM character_traits WHERE character_id=$1
    UNION ALL SELECT 'est', name, NULL::text, tier::numeric, spent_omr::numeric, NULL::timestamptz FROM estates WHERE account_id=$2
    UNION ALL SELECT 'deed', name, district, NULL::numeric, NULL::numeric, claimed_at FROM street_deeds WHERE account_id=$2
    UNION ALL SELECT 'disc', discipline, NULL::text, xp::numeric, NULL::numeric, NULL::timestamptz FROM character_disciplines WHERE character_id=$1
    -- YOUR OWN TAIL. Found by playing: a placed search lived ONLY in the browser's localStorage, so a
    -- player on a second device — or one who cleared storage, or opened the installed PWA after
    -- searching on desktop — saw "nobody in the crosshairs — start a search", and starting one was
    -- refused "Your people are already out looking. Call them off first." Two surfaces flatly
    -- contradicting each other, with the one button that calls it off living on the card that no
    -- longer rendered. searches.hunter is the PK, so this branch is a free lookup; the LEFT JOIN
    -- keeps the row (and the way out) even if the mark somehow went missing.
    UNION ALL SELECT 'hunt', s.target, c.name, NULL::numeric, NULL::numeric, s.started_at
      FROM searches s LEFT JOIN characters c ON c.id = s.target WHERE s.hunter=$1
    UNION ALL SELECT 'rival', aggressor_account, NULL::text, NULL::numeric, NULL::numeric, at FROM rival_events WHERE victim_account=$2 AND at > now() - interval '48 hours'
    -- ...and MY OWN strikes in the same window, so the coach can tell "somebody moved on you" from
    -- "somebody moved on you AND YOU HAVE NOT ANSWERED". The rung's own hint promises that settling
    -- your scores is the move; without this branch it counted only incoming, so hitting back did not
    -- quiet it and the rung sat above the whole ladder for as long as the city kept touching you.
    -- Deliberately the SAME 48h window on both sides, which is NOT revengeOwed's semantics (that
    -- one judges honor over the full retention window): fresh malice answered a month ago is still
    -- fresh malice, and a score settled last week does not pay for a jumping this morning.
    UNION ALL SELECT 'rvback', victim_account, NULL::text, NULL::numeric, NULL::numeric, at FROM rival_events WHERE aggressor_account=$2 AND at > now() - interval '48 hours'
    -- THE CREW BONUS (M4.REF_XP): the CURRENT respect of every qualified recruit this account brought
    -- in. Read live rather than banked, so the bonus tracks how far the crew has actually got — a
    -- recruit who dies drops to their heir's level and the bonus falls with them. Agents and NPC
    -- residents are excluded here, at the source, so no caller can forget to.
    UNION ALL SELECT 'refx', NULL::text, NULL::text, rc.respect::numeric, NULL::numeric, NULL::timestamptz
      FROM referrals rf JOIN characters rc ON rc.account_id = rf.recruit_account AND rc.alive
      JOIN account_persistent rap ON rap.account_id = rf.recruit_account
      WHERE rf.recruiter_account = $2 AND rf.qualified_at IS NOT NULL
        AND NOT rap.agent_flag AND NOT rap.npc_flag AND rap.referral_same_ip_hold IS NOT TRUE
    -- THE WORK BOARD (omerta-early-game-design.md F1). The coach's guiding rungs are a chain of
    -- ONE-TIME milestones, so a player who follows it clears the last one around level 22 and the
    -- coach falls to four generic nudges — at exactly the level the content thins out too. These
    -- five branches are the repeatable work that is already on the table, already pays, and is
    -- currently invisible unless you go looking: today's daily contracts, tonight's hustle, the
    -- corner's envelopes, the trainers' drills, a clue in your pocket. Reading them here rather
    -- than in a second query keeps the one-round-trip property this function exists for.
    -- $3 is TODAY (int) — bound separately so its type is inferred from the day columns alone.
    -- (No backticks in here: this whole query is a JS template literal, and one would end it.)
    UNION ALL SELECT 'daily', counters, claimed, NULL::numeric, NULL::numeric, NULL::timestamptz FROM daily_progress WHERE character_id=$1 AND day=$3
    UNION ALL SELECT 'dailyb', board, NULL::text, NULL::numeric, NULL::numeric, NULL::timestamptz FROM daily_progress WHERE character_id=$1 AND day=$3
    UNION ALL SELECT 'hustle', NULL::text, NULL::text, step::numeric, NULL::numeric, NULL::timestamptz FROM hustles WHERE character_id=$1 AND day=$3
    UNION ALL SELECT 'corner', district, NULL::text, slot::numeric, CASE WHEN claimed THEN 1 ELSE 0 END::numeric, NULL::timestamptz FROM corner_jobs WHERE character_id=$1 AND day=$3
    UNION ALL SELECT 'drill', npc, NULL::text, NULL::numeric, NULL::numeric, NULL::timestamptz FROM npc_drills WHERE character_id=$1 AND day=$3
    -- Positive-value daily boards are account-capped across heirs. Fold their latches into the same
    -- coach snapshot so a fresh character is never pointed at a claim the mutation will refuse.
    UNION ALL SELECT 'aday', scope, claim_id, slot::numeric, NULL::numeric, NULL::timestamptz
      FROM account_daily_claims WHERE account_id=$2 AND day=$3
    -- THE CREW id, folded in here rather than its own round trip. account_id is TEXT (→ $2, like gear/
    -- est), so this branch is type-safe (the uuid=text outage class). Its only consumers are the crew
    -- non-aggression gate + the board, both reading h.owned.crewId; a scalar, so it fits the shape.
    UNION ALL SELECT 'crew', crew_id, NULL::text, NULL::numeric, NULL::numeric, NULL::timestamptz FROM crew_members WHERE account_id=$2
    UNION ALL SELECT 'col100', category, NULL::text, NULL::numeric, NULL::numeric, NULL::timestamptz FROM account_collection_claims WHERE account_id=$2 AND tier=100
    UNION ALL SELECT 'empcol', category, item_id, NULL::numeric, NULL::numeric, NULL::timestamptz FROM collection_log WHERE account_id=$2 AND category IN ('empire_rackets', 'empire_assets')
    UNION ALL SELECT 'clue', NULL::text, NULL::text, step::numeric, steps::numeric, NULL::timestamptz FROM clue_scrolls WHERE character_id=$1
    UNION ALL SELECT 'mdone', mission_id, NULL::text, NULL::numeric, NULL::numeric, NULL::timestamptz FROM missions_done WHERE character_id=$1
    UNION ALL SELECT 'dstory', graph_id, NULL::text, NULL::numeric, NULL::numeric, completed_at
      FROM mystery_instances
      WHERE authority_account_id=$2 AND status='completed' AND graph_id LIKE 'district-%-story'
    UNION ALL SELECT 'hl', id, item_id, CASE WHEN equipped THEN 1 ELSE 0 END::numeric, COALESCE(upgrade_level, 0)::numeric, expires_at
      FROM character_hot_loot
      WHERE character_id=$1 AND NOT consumed AND NOT COALESCE(listed, false) AND equipped AND (expires_at IS NULL OR expires_at > now())
    UNION ALL SELECT 'hlinv', kind, NULL::text, COUNT(*)::numeric, NULL::numeric, NULL::timestamptz
      FROM character_hot_loot
      WHERE character_id=$1 AND NOT consumed AND NOT COALESCE(listed, false) AND NOT equipped AND (expires_at IS NULL OR expires_at > now())
      GROUP BY kind
    UNION ALL SELECT 'rms', NULL::text, NULL::text, level_req::numeric, NULL::numeric, claimed_at
      FROM character_road_milestones WHERE character_id=$1
    UNION ALL SELECT 'rms', NULL::text, NULL::text, substring(claim_id FROM 2)::numeric, NULL::numeric, claimed_at
      FROM account_daily_claims
      WHERE account_id=$2 AND day=0 AND scope='road_milestone' AND claim_id ~ '^l[0-9]+$'
    UNION ALL SELECT 'diary', district, tier, NULL::numeric, NULL::numeric, claimed_at
      FROM account_skill_diaries WHERE account_id=$2
    UNION ALL SELECT 'seal', track_id, NULL::text, used_day::numeric, CASE WHEN equipped THEN 1 ELSE 0 END::numeric, unlocked_at
      FROM account_skill_seals WHERE account_id=$2
    UNION ALL SELECT 'tac', COALESCE(buzz_kind, ''),
      json_build_object(
        'crimeStreak', crime_streak,
        'rookieBailUsed', rookie_bail_used,
        'cdMult', buzz_cd_mult,
        'repMult', buzz_rep_mult,
        'cashMult', buzz_cash_mult,
        'successBonus', buzz_success_bonus,
        'nerveMult', buzz_nerve_mult,
        'jobsLeft', buzz_jobs_left,
        'favorJobsLeft', favor_jobs_left,
        'favorBonus', favor_bonus,
        'favorMaxLvl', favor_max_lvl,
        'hotLootPity', hot_loot_pity,
        'hotBurnerId', hot_burner_id,
        'hotBurnerUntil', hot_burner_until,
        'hotBurnerJobsLeft', hot_burner_jobs_left,
        'hotBurnerFx', hot_burner_fx,
        'crewBurnerUntil', crew_burner_until,
        'crewBurnerBy', crew_burner_by,
        'crewBurnerFx', crew_burner_fx,
        'loadoutInsuredUntil', loadout_insured_until
      )::text,
      crime_streak::numeric, CASE WHEN rookie_bail_used THEN 1 ELSE 0 END::numeric, buzz_until
      FROM character_tactical_state WHERE actor_id=$1`;
  const tailSql = `
    SELECT
      COALESCE((SELECT json_agg(t) FROM (SELECT * FROM cars WHERE character_id=$1 ORDER BY created_at) t), '[]'::json) AS cars,
      (SELECT row_to_json(t) FROM (SELECT * FROM batches WHERE character_id=$1 LIMIT 1) t) AS batch,
      COALESCE((SELECT json_agg(t) FROM (SELECT commission_id, serial FROM bespoke_pieces WHERE account_id=$2 ORDER BY made_at) t), '[]'::json) AS bespoke,
      (SELECT row_to_json(g) FROM gangs g JOIN gang_members gm ON gm.gang_id = g.id WHERE gm.character_id=$1 LIMIT 1) AS gang,
      COALESCE((SELECT json_agg(d.id) FROM districts d JOIN gang_members gm ON gm.gang_id = d.holder_gang WHERE gm.character_id=$1), '[]'::json) AS held,
      CASE WHEN $3 THEN COALESCE((SELECT json_agg(t) FROM (
        SELECT district, account_id, controller_account, control_until, onchain_token_id, corner_at
          FROM street_deeds WHERE account_id=$2 OR controller_account=$2
      ) t), '[]'::json) ELSE '[]'::json END AS deeds,
      COALESCE((SELECT json_agg(t) FROM (
        SELECT b.*, d.protection_bps, c.respect AS owner_respect, c.path AS owner_path
          FROM businesses b
          JOIN characters c ON c.id = b.character_id
          LEFT JOIN districts d ON d.id = COALESCE(b.district, 'docks')
         WHERE b.character_id=$1
         ORDER BY b.acquired_at
      ) t), '[]'::json) AS businesses,
      (SELECT row_to_json(t) FROM (SELECT * FROM speakeasies WHERE owner_character=$1 LIMIT 1) t) AS speakeasy,
      COALESCE((SELECT json_agg(t) FROM (SELECT * FROM fighters WHERE character_id=$1 ORDER BY wins DESC, created_at) t), '[]'::json) AS fighters,
      COALESCE((SELECT json_agg(t) FROM (
        SELECT v.sworn, v.expires_at, c.name AS target_name, c.id AS target_id
          FROM vendettas v LEFT JOIN characters c ON c.account_id = v.target_account AND c.alive
         WHERE v.avenger_account=$2 AND v.expires_at > now() AND NOT COALESCE(v.concealed, false)
      ) t), '[]'::json) AS vendettas,
      (SELECT row_to_json(t) FROM (
        SELECT cc.kind, cc.good_id, cc.qty, cc.district, cc.pay, cc.expires_at, n.name AS npc_name
          FROM contact_calls cc
          JOIN characters n ON n.id = cc.npc_character AND n.alive
         WHERE cc.character_id=$1 AND cc.expires_at > now()
         LIMIT 1
      ) t) AS open_call,
      (SELECT row_to_json(t) FROM (SELECT tier, features, staff_paid_at, gala_until FROM estates WHERE account_id=$2 LIMIT 1) t) AS estate_row,
      COALESCE((SELECT json_agg(t) FROM (SELECT staff_id, hired_at FROM estate_staff WHERE account_id=$2 ORDER BY hired_at) t), '[]'::json) AS estate_staff,
      ${GALA_ACTIVE_SQL_EXPR} AS gala_active,
      COALESCE((SELECT json_agg(t.template_id) FROM (
        SELECT DISTINCT template_id
          FROM item_instances
         WHERE owner_scope='account' AND owner_id=$2
           AND state IN ('active', 'stored')
           AND template_id IN ('item:belladonna_artifact', 'item:neighborhood_notebook')
      ) t), '[]'::json) AS keepsakes,
      COALESCE((SELECT json_agg(t) FROM (
        SELECT district, contraband_landed, freight_landed, drug_dealt
          FROM district_pulse
         WHERE price_block=$5::bigint AND district IN ($4::text, 'docks')
      ) t), '[]'::json) AS district_pulses,
      (SELECT row_to_json(t) FROM (
        SELECT tr.district_id, tr.kind, tr.tier, tr.upkeep_at
          FROM territory_rackets tr
          JOIN gang_members gm ON gm.gang_id = tr.owner_gang
         WHERE gm.character_id=$1 AND tr.district_id=$4::text
         LIMIT 1
      ) t) AS district_racket,
      (SELECT row_to_json(t) FROM (
        SELECT COUNT(sd.name)::int > 0 AS owns,
               COALESCE(MAX(du.level), 0)::int AS lvl
          FROM street_deeds sd
          LEFT JOIN deed_upgrades du ON du.deed_name = sd.name
         WHERE sd.account_id=$2 AND sd.district=$4::text AND sd.onchain_token_id IS NULL
      ) t) AS cur_deed_footprint,
      (SELECT COALESCE(MAX(f.favor), 0)::int
         FROM city_npc_favors f
         JOIN characters cn ON cn.id = f.npc_character_id AND cn.alive AND cn.is_npc AND cn.generation = f.npc_generation
        WHERE f.owner_character_id=$1 AND f.owner_generation=$6::int AND cn.loc=$4::text
      ) AS cur_resident_favor,
      (SELECT COUNT(*)::int FROM favors WHERE runner_character=$1 AND status='filled' AND district=$4::text) AS cur_street_favors,
      EXISTS (
        SELECT 1 FROM item_instances
         WHERE state='active' AND definition_hash IS NULL AND template_id=('item:district_' || $4::text || '_keepsake')
           AND ((owner_scope='account' AND owner_id=$2) OR (owner_scope='character' AND owner_id=$1))
      ) AS cur_district_keepsake,
      (SELECT row_to_json(t) FROM (
        SELECT b.activity_id, b.puzzle_id, b.expires_at,
               a.layout_json AS activity_layout_json,
               sd.district AS home_district,
               COALESCE((
                 SELECT MAX(du.level)
                   FROM deed_upgrades du
                  WHERE du.deed_name = sd.name
               ), 0)::int AS deed_level,
               snap.props AS snapshot_props
          FROM city_home_prep_buffs b
          JOIN city_home_activities a ON a.id = b.activity_id
          JOIN street_deeds sd
            ON sd.name_lc = a.home_key
           AND sd.home_authority_token = a.authority_token
           AND sd.onchain_token_id IS NULL
          LEFT JOIN telemetry snap ON snap.id = ('home_prep_snap:' || b.character_id || ':' || b.activity_id)
         WHERE b.character_id=$1 AND b.expires_at > now()
         ORDER BY b.created_at DESC
         LIMIT 1
      ) t) AS cur_home_prep`;
  let bulk: DomainValue;
  let tailRes: DomainValue;
  const curDistrict = String(ch.loc || 'docks');
  const curBlock = priceBlock();
  const curGen = Math.max(1, Math.floor(Number(ch.generation || 1)));
  if (isPool) {
    [bulk, tailRes] = await Promise.all([
      client.query(bulkSql, [ch.id, ch.account_id, today]),
      client.query(tailSql, [ch.id, ch.account_id, needDeeds, curDistrict, curBlock, curGen]),
    ]);
  } else {
    bulk = await client.query(bulkSql, [ch.id, ch.account_id, today]);
    tailRes = await client.query(tailSql, [ch.id, ch.account_id, needDeeds, curDistrict, curBlock, curGen]);
  }
  const tail = tailRes.rows[0] || {};
  const grp = new Map<DomainValue, DomainValue>();
  for (const r of bulk.rows) (grp.get(r.src) || grp.set(r.src, []).get(r.src)).push(r);
  const of = (src: DomainValue, map: DomainValue) => ({ rows: (grp.get(src) || []).map(map) });
  const n = (v: DomainValue) => (v === null || v === undefined ? null : Number(v));
  const rk = of('rk', (r: DomainValue) => ({ racket_id: r.k, level: n(r.n) }));
  const as = of('as', (r: DomainValue) => ({ asset_id: r.k }));
  const cargo = of('cargo', (r: DomainValue) => ({ good_id: r.k, qty: n(r.n) }));
  const items = of('items', (r: DomainValue) => ({ item_id: r.k, qty: n(r.n) }));
  const gear = of('gear', (r: DomainValue) => ({ gear_id: r.k }));
  const gearnft = of('gearnft', (r: DomainValue) => ({ gear_id: r.k })); // extracted — out of play, but the PK slot is still held
  const guns = of('guns', (r: DomainValue) => ({ gun_id: r.k }));
  const gm = of('gm', (r: DomainValue) => ({ gang_id: r.k, role: r.k2, joined_at: r.ts }));
  const mk = of('mk', (r: DomainValue) => ({ drug_id: r.k, qty: n(r.n) }));
  const st = of('st', (r: DomainValue) => ({ drug_id: r.k, qty: n(r.n), quality: n(r.n2) }));
  const sk = of('sk', (r: DomainValue) => ({ skill_id: r.k }));
  const npc = of('npc', (r: DomainValue) => ({ npc_id: r.k, standing: n(r.n), touched_at: r.ts }));
  const grudge = of('grudge', (r: DomainValue) => ({ npc_id: r.k, count: n(r.n), since: r.ts }));
  const my = of('my', (r: DomainValue) => ({ track_id: r.k, xp: n(r.n) }));
  const trait = of('trait', (r: DomainValue) => ({ track_id: r.k, trait_id: r.k2 }));
  const est = of('est', (r: DomainValue) => ({ name: r.k, tier: n(r.n), spent_omr: n(r.n2) }));
  const deed = of('deed', (r: DomainValue) => ({ name: r.k, district: r.k2, claimed_at: r.ts }));
  const disc = of('disc', (r: DomainValue) => ({ discipline: r.k, xp: n(r.n) }));
  const hunt = of('hunt', (r: DomainValue) => ({ target: r.k, name: r.k2, started_at: r.ts }));
  const rival = of('rival', (r: DomainValue) => ({ who: r.k, at: r.ts }));
  const rvback = of('rvback', (r: DomainValue) => ({ who: r.k, at: r.ts }));
  const refx = of('refx', (r: DomainValue) => ({ respect: Number(r.n) }));
  const mdone = of('mdone', (r: DomainValue) => ({ mission_id: r.k }));
  const completedDistrictStories = of('dstory', (r: { k?: unknown }) => String(r.k || '')).rows.filter(Boolean);
  const hotLootEquipped = of('hl', (r: DomainValue) => ({ id: r.k, item_id: r.k2, equipped: Number(r.n) === 1, upgrade_level: Number(r.n2 || 0), consumed: false, expires_at: r.ts })).rows;
  const hotLootUnequipped = Object.fromEntries(of('hlinv', (r: DomainValue) => [r.k, Number(r.n || 0)]).rows);
  const roadMilestonesClaimed = new Set(of('rms', (r: DomainValue) => Number(r.n)).rows);
  const diaries = of('diary', (r: DomainValue) => ({
    district: String(r.k || ''),
    tier: String(r.k2 || ''),
    claimedAt: r.ts ? new Date(r.ts).toISOString() : null,
  })).rows;
  const seals: Record<string, { usedDay: number; equipped: boolean }> = Object.fromEntries(
    of('seal', (r: DomainValue) => [
      String(r.k || ''),
      { usedDay: Number(r.n || 0), equipped: Number(r.n2 || 0) === 1 },
    ]).rows,
  );
  const tacRow = grp.get('tac')?.[0] || null;
  const tactical: DomainValue = (() => {
    if (!tacRow) return {
      crimeStreak: 0, rookieBailUsed: false, buzzKind: null, buzzUntil: null, cdMult: 1, repMult: 1, cashMult: 1,
      successBonus: 0, nerveMult: 1, jobsLeft: null, favorJobsLeft: 0, favorBonus: 0, favorMaxLvl: null,
      hotLootPity: 0, hotBurnerId: null, hotBurnerUntil: null, hotBurnerJobsLeft: null, hotBurnerFx: null,
      crewBurnerUntil: null, crewBurnerBy: null, crewBurnerFx: null, loadoutInsuredUntil: null,
    };
    let parsed: DomainValue = {};
    try { parsed = JSON.parse(tacRow.k2 || '{}'); } catch { parsed = {}; }
    return {
      crimeStreak: Number(parsed.crimeStreak ?? tacRow.n ?? 0),
      rookieBailUsed: Boolean(parsed.rookieBailUsed ?? Number(tacRow.n2 || 0) === 1),
      buzzKind: tacRow.k || null,
      buzzUntil: tacRow.ts || null,
      cdMult: Number(parsed.cdMult ?? 1),
      repMult: Number(parsed.repMult ?? 1),
      cashMult: Number(parsed.cashMult ?? 1),
      successBonus: Number(parsed.successBonus ?? 0),
      nerveMult: Number(parsed.nerveMult ?? 1),
      jobsLeft: parsed.jobsLeft == null ? null : Number(parsed.jobsLeft),
      favorJobsLeft: Math.max(0, Number(parsed.favorJobsLeft ?? 0)),
      favorBonus: Number(parsed.favorBonus ?? 0),
      favorMaxLvl: parsed.favorMaxLvl == null ? null : Number(parsed.favorMaxLvl),
      hotLootPity: Math.max(0, Number(parsed.hotLootPity ?? 0)),
      hotBurnerId: parsed.hotBurnerId || null,
      hotBurnerUntil: parsed.hotBurnerUntil || null,
      hotBurnerJobsLeft: parsed.hotBurnerJobsLeft == null ? null : Number(parsed.hotBurnerJobsLeft),
      hotBurnerFx: parsed.hotBurnerFx || null,
      crewBurnerUntil: parsed.crewBurnerUntil || null,
      crewBurnerBy: parsed.crewBurnerBy || null,
      crewBurnerFx: parsed.crewBurnerFx || null,
      loadoutInsuredUntil: parsed.loadoutInsuredUntil || null,
    };
  })();
  const hotLootFx = aggregateHotLootFx(hotLootEquipped, tactical);
  const accountDay = of('aday', (r: DomainValue) => ({ scope: r.k, claimId: r.k2, slot: n(r.n) })).rows;
  const accountDailyRows = accountDay.filter((r: DomainValue) => r.scope === 'daily')
    .map((r: DomainValue) => ({ claim_id: r.claimId, slot: r.slot }));
  const accountCornerClaimed = new Set(accountDay.filter((r: DomainValue) => r.scope === 'corner').map((r: DomainValue) => r.claimId));
  const accountHustlePaid = accountDay.some((r: DomainValue) => r.scope === 'hustle' && r.claimId === 'payoff');
  const accountCheckinClaimed = accountDay.some((r: DomainValue) => r.scope === 'checkin' && r.claimId === 'claim');
  const accountDinerUsed = accountDay.filter((r: DomainValue) => r.scope === 'diner').length;
  const accountSecondWindClaimed = accountDay.some((r: DomainValue) => r.scope === 'second_wind' && r.claimId === 'claim');
  const dailyBoardRaw = grp.get('dailyb')?.[0]?.k ?? null;
  const dailyBoardJobs = resolveDailyBoard(dailyBoardRaw, today, {
    lvl: levelOf(Number(ch.respect)),
    gangId: gm.rows[0]?.gang_id || null,
    hasLab: !!ch.lab,
    accountId: ch.account_id,
  });
  const work = {
    dailyBoard: dailyBoardRaw,
    dailyClaimedIds: (() => {
      let local: DomainValue[] = [];
      try { local = JSON.parse(grp.get('daily')?.[0]?.k2 || '[]'); } catch { local = []; }
      return [...resolvedBoundedClaimIds(dailyBoardJobs.map((job: DomainValue) => job.id), local, accountDailyRows)];
    })(),
    dailyCounters: (() => { try { return JSON.parse(grp.get('daily')?.[0]?.k || '{}'); } catch { return {}; } })(),
    hustleStep: accountHustlePaid ? 3
      : (grp.get('hustle')?.[0] ? Number(grp.get('hustle')[0].n) : null), // null = not started today
    cornerOpen: (() => {
      const rows = of('corner', (r: DomainValue) => ({ district: r.k, slot: Number(r.n), claimed: Number(r.n2) === 1 })).rows;
      const kindOf = (c: DomainValue) => (cornerTasksOf(c.district, today).find((t: DomainValue) => t.slot === c.slot) || {}).kind;
      const done = rows.filter((c: DomainValue) => c.claimed);
      const doneKinds = new Set([...done.map(kindOf).filter(Boolean), ...accountCornerClaimed]);
      if (doneKinds.size >= CORNER.MAX_DAY) return [];          // the account's allowance is spent
      return rows.filter((c: DomainValue) => !c.claimed && !doneKinds.has(kindOf(c)));
    })(),
    drillsTaken: (grp.get('drill') || []).length,
    clue: grp.get('clue')?.[0] ? { step: Number(grp.get('clue')[0].n), steps: Number(grp.get('clue')[0].n2) } : null,
  };
  const cars = { rows: Array.isArray(tail.cars) ? tail.cars : [] };
  const batch = { rows: tail.batch ? [tail.batch] : [] };
  const gangId = gm.rows[0]?.gang_id || null;
  const crewId = grp.get('crew')?.[0]?.k || null; // folded into the UNION above (was its own query)
  const bespoke = Array.isArray(tail.bespoke) ? tail.bespoke : [];
  const gang: DomainValue = gangId ? (tail.gang || null) : null;
  const held: DomainValue[] = gangId && Array.isArray(tail.held) ? tail.held : [];
  let deedPerk: DomainValue[] = [], deedSeat = false, deedActiveFrom: DomainValue = null;
  if (needDeeds) {
    const now = Date.now();
    const rawDeeds = Array.isArray(tail.deeds) ? tail.deeds : [];
    const drows = rawDeeds.filter((d: DomainValue) => !d.onchain_token_id && deedController(d, now) === ch.account_id);
    deedPerk = DEEDS.PERK_TURF ? [...new Set(drows.map((d: DomainValue) => d.district))] : [];
    deedSeat = drows.some((d: DomainValue) => d.account_id === ch.account_id);
    if (drows.length) {
      const eligibleAt: DomainValue = await deedBenefitEligibilityAt(client, ch, now);
      const transitions = drows.map((d: DomainValue) => new Date(d.corner_at).getTime());
      deedActiveFrom = new Date(Math.max(+eligibleAt, ...transitions.map((at: DomainValue) => Number.isFinite(at) ? at : now)));
    }
  }
  const businesses = businessesFromRows(Array.isArray(tail.businesses) ? tail.businesses : []);
  const speakeasy = tail.speakeasy ? await speakeasyOwnedFromRow(client, tail.speakeasy) : null;
  const rawFighters = Array.isArray(tail.fighters) ? tail.fighters : [];
  const fighters = rawFighters.length ? await fightersFromRows(client, rawFighters) : [];
  const vendettas = Array.isArray(tail.vendettas) ? tail.vendettas : [];
  const openCallRow = tail.open_call || null;
  const activeCall = openCallRow ? {
    from: openCallRow.npc_name,
    kind: openCallRow.kind,
    kindName: openCallRow.kind === 'freight' ? 'Freight Drop' : 'Corner Visit',
    good: openCallRow.good_id || null,
    goodName: openCallRow.good_id ? (GOODS.find((g: DomainValue) => g.id === openCallRow.good_id)?.name || openCallRow.good_id) : null,
    qty: openCallRow.qty != null ? Number(openCallRow.qty) : null,
    district: openCallRow.district,
    districtName: DISTRICTS.find((d: DomainValue) => d.id === openCallRow.district)?.name || openCallRow.district,
    pay: Math.floor(Number(openCallRow.pay || 0)),
    expiresAt: new Date(openCallRow.expires_at).toISOString(),
  } : null;
  const medianLvl = seasonDayOf() >= CATCHUP.MIN_SEASON_DAY ? await cityMedianLevel(client) : 1;
  const catchupMult = catchupMultOf(levelOf(Number(ch.respect || 0)), medianLvl, seasonDayOf());
  let estateBonuses: EstateBonuses = NEUTRAL_ESTATE_BONUSES;
  try {
    if (ch.account_id) {
      const estRow = tail.estate_row || { tier: 0, features: '', staff_paid_at: null };
      const estStaff = Array.isArray(tail.estate_staff) ? tail.estate_staff : [];
      estateBonuses = computeEstateBonuses(estRow, estStaff, Boolean(tail.gala_active));
    }
  } catch { estateBonuses = NEUTRAL_ESTATE_BONUSES; }
  let keepsakeBonuses: WorldGraphKeepsakeBonuses = NEUTRAL_KEEPSAKE_BONUSES;
  try {
    if (ch.account_id) {
      const ids = Array.isArray(tail.keepsakes) ? tail.keepsakes.map(String) : [];
      keepsakeBonuses = keepsakeBonusesFromTemplateIds(ids);
    }
  } catch { keepsakeBonuses = NEUTRAL_KEEPSAKE_BONUSES; }
  const districtSignals = (() => {
    const nowMs = Date.now();
    const tr = tail.district_racket || null;
    let racketAura: Record<string, unknown> | null = null;
    if (tr && tr.kind && tr.upkeep_at && (nowMs - new Date(tr.upkeep_at).getTime() < CONSTANTS.TERRITORY_UPKEEP_COLD_MS)) {
      const kind = String(tr.kind);
      const tier = Math.max(1, Number(tr.tier || 1));
      const auraCopy: Record<string, { name: string; effect: string }> = {
        chop_shop: { name: 'Chop Shop', effect: '+1 car salvage parts/steel, local steel refine & -20% workshop' },
        counterfeiting: { name: 'Counterfeiting', effect: '-20% workshop & front production cash' },
        protection: { name: 'Protection', effect: `+${5 * tier} bonus family ammo tithe on car melt` },
        loansharking: { name: 'Loansharking', effect: '-20% Black Market listing fee' },
        smuggling: { name: 'Smuggling', effect: '-10% Port smuggling interdiction risk' },
        numbers: { name: 'Numbers', effect: '+5% Loud Hot Loot drop odds' },
      };
      const meta = auraCopy[kind] || { name: kind, effect: 'Active family racket aura' };
      racketAura = { active: true, district: curDistrict, kind, tier, name: meta.name, effect: meta.effect };
    }
    const pulseRows: DomainValue[] = Array.isArray(tail.district_pulses) ? tail.district_pulses : [];
    const herePulse = pulseRows.find((p) => String(p.district) === curDistrict) || null;
    const docksPulse = pulseRows.find((p) => String(p.district) === 'docks') || null;
    const pulses: Array<{ id: string; district: string; label: string; effect: string; count: number }> = [];
    if (Number(docksPulse?.contraband_landed || 0) >= 2) {
      pulses.push({
        id: 'contraband_surge',
        district: 'docks',
        label: 'Docks Contraband Surge',
        effect: '-10% Kitchen makings',
        count: Number(docksPulse.contraband_landed),
      });
    }
    if (Number(herePulse?.freight_landed || 0) >= 1) {
      pulses.push({
        id: 'freight_surge',
        district: curDistrict,
        label: 'Freight Surge',
        effect: '-20% Front production cash',
        count: Number(herePulse.freight_landed),
      });
    }
    if (Number(herePulse?.drug_dealt || 0) >= 40) {
      pulses.push({
        id: 'drug_surge',
        district: curDistrict,
        label: 'Street Drug Surge',
        effect: '+10% Loud Hot Loot odds',
        count: Number(herePulse.drug_dealt),
      });
    }
    const deedFootprint = computeDeedFootprint(
      Boolean(tail.cur_deed_footprint?.owns),
      Number(tail.cur_deed_footprint?.lvl || 0),
    );
    const uwNpcId = UNDERWORLD_NPC_BY_DISTRICT[curDistrict] || '';
    const uwStandingPts = uwNpcId
      ? Number(npc.rows.find((r: DomainValue) => String(r.npc_id) === uwNpcId)?.standing || 0)
      : 0;
    const diariesHere = diaries.filter((d: DomainValue) => String(d.district) === curDistrict).length;
    const standing = computeDistrictStandingEntry({
      district: curDistrict,
      isHere: true,
      residentFavor: Number(tail.cur_resident_favor || 0),
      diariesClaimed: diariesHere,
      storyCompleted: completedDistrictStories.includes(`district-${curDistrict}-story`),
      hasKeepsake: Boolean(tail.cur_district_keepsake),
      ownsDeed: deedFootprint.ownsDeed,
      deedBuildingLevel: deedFootprint.buildingLevel,
      streetFavorsFilled: Number(tail.cur_street_favors || 0),
      underworldStanding: uwStandingPts,
    });
    const rawPrep = tail.cur_home_prep || null;
    return { district: curDistrict, racketAura, pulses, standing, deedFootprint, rawPrep };
  })();
  const computedPrep = districtSignals.rawPrep
    ? computeHomePrepBuffFromRow(
      districtSignals.rawPrep,
      await compoundSynergyOf(client, String(ch.account_id || '')),
    )
    : null;
  const homePrep = computedPrep?.active ? {
    active: true,
    puzzleId: computedPrep.puzzleId,
    cipherDesk: computedPrep.furnishings.includes('cipher_desk'),
    mapTable: computedPrep.furnishings.includes('map_table'),
    crimeOddsBonus: computedPrep.crimeOddsBonus,
    crimePuzzleClarityBonus: computedPrep.crimePuzzleClarityBonus,
    heistOddsBonus: computedPrep.heistOddsBonus,
    deedBuildingLevel: computedPrep.deedBuildingLevel,
    deedPrepBonus: computedPrep.deedPrepBonus,
    expiresAt: computedPrep.expiresAt,
  } : null;
  const { rawPrep: _rawPrep, ...districtSignalsOut } = districtSignals;
  const finalDistrictSignals = { ...districtSignalsOut, homePrep };
  const ownedResult = {
    catchupMult,
    estateBonuses,
    estateGalaUntil: tail.estate_row?.gala_until || null,
    keepsakeBonuses,
    districtSignals: finalDistrictSignals,
    completedDistrictStories,
    hotLootEquipped,
    hotLootUnequipped,
    hotLootFx,
    roadMilestonesClaimed,
    businesses,
    speakeasy,
    fighters,
    vendettas,
    activeCall,
    rackets: idList(rk.rows, 'racket_id'), assets: idList(as.rows, 'asset_id'),
    racketLevels: Object.fromEntries(rk.rows.map((r: DomainValue) => [r.racket_id, Number(r.level || 0)])),
    cars: cars.rows.filter((c: DomainValue) => !c.minted_onchain),
    nftCars: cars.rows.filter((c: DomainValue) => c.minted_onchain), // out of play: the board renders them, nothing else may touch them
    cargo: cargoMap(cargo.rows), items: itemMap(items.rows),
    gear: idList(gear.rows, 'gear_id'),
    equippedGear: activeGearOf(idList(gear.rows, 'gear_id'), ch.gear_loadout, 3),
    guns: idList(guns.rows, 'gun_id'),
    gearOnchain: idList(gearnft.rows, 'gear_id'), // extracted gear: boosts nothing, but blocks a re-mint and dedupes kill-loot (the row still holds the PK)
    gangId, gangRole: gm.rows[0]?.role || null, gangJoinedAt: gm.rows[0]?.joined_at || null, gang, held,
    deedPerk, deedSeat, deedActiveFrom, // controlled corners and their eligible passive interval
    crewId,   // THE CREW — the non-aggression gate reads this off owned/victimOwned (combat.js)
    bespoke,  // THE SHIPMENT — commissioned pieces (account-level status, survives death)
    makings: Object.fromEntries(mk.rows.map((r: DomainValue) => [r.drug_id, Number(r.qty)])),
    stash: st.rows.map((r: DomainValue) => ({ drug_id: r.drug_id, qty: Number(r.qty), quality: Number(r.quality) })),
    batch: batch.rows[0] || null,
    skills: new Set(sk.rows.map((r: DomainValue) => r.skill_id)), // the build — dies with the street
    disciplines: Object.fromEntries(disc.rows.map((r: DomainValue) => [r.discipline, Number(r.xp)])),
    diaries,
    seals,
    hunt: hunt.rows[0] || null,
    mastery: Object.fromEntries(my.rows.map((r: DomainValue) => [r.track_id, Number(r.xp)])),
    traits: Object.fromEntries(trait.rows.map((r: DomainValue) => [r.track_id, r.trait_id])), // the level-50 choices (step two)
    npc: Object.fromEntries(npc.rows.map((r: DomainValue) => [r.npc_id, decayedStanding(Number(r.standing), r.touched_at)])),
    grudges: Object.fromEntries(grudge.rows
      .map((r: DomainValue) => [r.npc_id, decayedGrudges(Number(r.count), r.since)])
      .filter(([, c]: DomainValue) => c > 0)),
    work, // THE WORK BOARD — today's unclaimed repeatable work, for the coach's never-empty tail
    checkinClaimed: accountCheckinClaimed, // account/day uniqueness is authoritative under concurrent heirs
    dinerUsed: accountDinerUsed,
    secondWindClaimed: accountSecondWindClaimed,
    estate: est.rows[0] || null, // account-level compound (survives death) — a summary; the board is the full view
    deed: deed.rows[0] || null,  // account-level street deed (survives death) — a summary; /v1/deeds is the full view
    recentRivals: (() => {
      const back = new Map<DomainValue, DomainValue>();
      for (const r of rvback.rows) back.set(r.who, (back.get(r.who) || 0) + 1);
      const hit = new Map<DomainValue, DomainValue>();
      for (const r of rival.rows) hit.set(r.who, (hit.get(r.who) || 0) + 1);
      let owed = 0;
      for (const [who, n] of hit) if (n > (back.get(who) || 0)) owed++;
      return owed;
    })(),
    refBonus: referralXpBonus(refx.rows.map((r: DomainValue) => levelOf(r.respect))),
    curator100: new Set((grp.get('col100') || []).map((r: DomainValue) => String(r.k))),
    collectedRackets: (grp.get('empcol') || []).filter((r: DomainValue) => r.k === 'empire_rackets').map((r: DomainValue) => String(r.k2)),
    collectedAssets: (grp.get('empcol') || []).filter((r: DomainValue) => r.k === 'empire_assets').map((r: DomainValue) => String(r.k2)),
    missionsDone: new Set(mdone.rows.map((r: DomainValue) => r.mission_id)),
    tactical,
    statPerks: statPerksOf(
      effStat(ch.muscle, 'muscle', idList(as.rows, 'asset_id'), activeGearOf(idList(gear.rows, 'gear_id'), ch.gear_loadout, 3)) + Math.round(Number(hotLootFx.muscle || 0)),
      effStat(ch.cunning, 'cunning', idList(as.rows, 'asset_id'), activeGearOf(idList(gear.rows, 'gear_id'), ch.gear_loadout, 3)) + Math.round(Number(hotLootFx.cunning || 0)),
      effStat(ch.speed, 'speed', idList(as.rows, 'asset_id'), activeGearOf(idList(gear.rows, 'gear_id'), ch.gear_loadout, 3)) + Math.round(Number(hotLootFx.speed || 0)),
    ),
  };
  kitchenSnapshots.set(ownedResult, kitchenSnapshotOf(ownedResult.stash, ownedResult.makings));
  return ownedResult;
}

function decayedGrudges(count: DomainValue, since: DomainValue) {
  const days = Math.max(0, (Date.now() - new Date(since).getTime()) / 86400000);
  return Math.max(0, count - Math.floor(days / UNDERWORLD.STEP5.GRUDGE_DECAY_DAYS));
}

function decayedStanding(s: DomainValue, touchedAt: DomainValue) {
  const { DECAY_GRACE_DAYS, DECAY_PER_DAY, DECAY_FLOOR } = UNDERWORLD.STEP2;
  if (s <= DECAY_FLOOR) return s;
  const days = (Date.now() - new Date(touchedAt).getTime()) / 86400000;
  if (days <= DECAY_GRACE_DAYS) return s;
  return Math.max(DECAY_FLOOR, s - Math.floor((days - DECAY_GRACE_DAYS) * DECAY_PER_DAY));
}

export const npcTier = (h: DomainValue, npcId: DomainValue) => {
  const s = Number(h?.owned?.npc?.[npcId] || 0);
  const t = UNDERWORLD.THRESHOLDS.filter((x: DomainValue) => s >= x).length; // 0..3
  return (h?.owned?.grudges?.[npcId] > 0) ? Math.min(t, UNDERWORLD.STEP4.GRUDGE_TIER_CAP) : t;
};
export const npcMult = (h: DomainValue, npcId: DomainValue, tier: DomainValue, mult: DomainValue) => (npcTier(h, npcId) >= tier ? mult : 1);

export function bestNpc(h: ActionContext) {
  let best: DomainValue = null, bestS = UNDERWORLD.STEP2.LEAD_MIN - 1;
  for (const n of UNDERWORLD.NPCS) {
    const s = Number(h?.owned?.npc?.[n.id] || 0);
    if (s > bestS) { best = n.id; bestS = s; }
  }
  return best;
}

export async function bumpStanding(client: PoolClientLike, h: ActionContext, ch: CharacterRecord, npcId: DomainValue, pts: DomainValue, { business = true, action = null }: DomainValue = {}) {
  const cur = Number(h.owned.npc[npcId] || 0);
  const day = dayOf();
  const origPositive = business && pts > 0;
  if (origPositive) {
    const g = (await client.query('SELECT gained FROM npc_gain WHERE character_id=$1 AND npc_id=$2 AND day=$3', [ch.id, npcId, day])).rows[0];
    const gained = g ? Number(g.gained) : 0;
    const presenceLvl = disciplineLvlOf(Number(h.owned?.disciplines?.presence || 0));
    const capped = Math.min(pts, Math.max(0, UNDERWORLD.STANDING_DAILY_CAP + (presenceLvl - 1) - gained));
    if (capped > 0) { // absolute write (pg-mem INT-arithmetic quirk)
      if (g) await client.query('UPDATE npc_gain SET gained=$4 WHERE character_id=$1 AND npc_id=$2 AND day=$3', [ch.id, npcId, day, gained + capped]);
      else await client.query('INSERT INTO npc_gain (character_id, npc_id, day, gained) VALUES ($1,$2,$3,$4)', [ch.id, npcId, day, capped]);
    }
    pts = capped; // the raw bump is now the daily allowance (may be 0)
  }
  let lead = false, streak = 0, bonus = 0;
  if (origPositive && action && action === leadTaskOf(day, npcId)) {
    if (bestNpc(h) === npcId) {
      const claimed = await client.query('SELECT 1 FROM npc_leads WHERE character_id=$1 AND day=$2', [ch.id, day]);
      if (!claimed.rowCount) {
        const y = (await client.query('SELECT streak FROM npc_leads WHERE character_id=$1 AND day=$2', [ch.id, day - 1])).rows[0];
        streak = (y ? Number(y.streak) : 0) + 1;
        bonus = UNDERWORLD.STEP2.LEAD_BONUS + Math.min(streak - 1, UNDERWORLD.STEP4.STREAK_BONUS_CAP);
        await client.query('INSERT INTO npc_leads (character_id, day, npc_id, streak) VALUES ($1,$2,$3,$4)', [ch.id, day, npcId, streak]);
        pts += bonus;
        lead = true;
      }
    }
    const er = (await client.query('SELECT * FROM npc_errands WHERE character_id=$1 AND npc_id=$2', [ch.id, npcId])).rows[0];
    if (er && Number(er.last_day ?? -1) < day) {
      const step = Number(er.step) + 1;
      if (step >= UNDERWORLD.STEP5.CHAIN_STEPS) {
        await client.query('DELETE FROM npc_errands WHERE character_id=$1', [ch.id]);
        pts += UNDERWORLD.STEP5.CHAIN_BONUS;
        await notify(client, ch.id, 'errand_done', { npc: npcOf(npcId)?.name || npcId, bonus: UNDERWORLD.STEP5.CHAIN_BONUS });
        bus.emit('streets', { type: 'errand_done', who: ch.name, npc: npcOf(npcId)?.name || npcId }); // the town hears who did right by whom
      } else {
        await client.query('UPDATE npc_errands SET step=$2, last_day=$3 WHERE character_id=$1', [ch.id, step, day]);
        await notify(client, ch.id, 'errand_step', { npc: npcOf(npcId)?.name || npcId, step, of: UNDERWORLD.STEP5.CHAIN_STEPS });
      }
    }
  }
  const next = Math.max(0, Math.min(100, cur + pts));
  if (next !== cur || lead) {
    const upd = await client.query('UPDATE npc_standing SET standing=$3, touched_at=now() WHERE character_id=$1 AND npc_id=$2',
      [ch.id, npcId, next]);
    if (!upd.rowCount) {
      await client.query('INSERT INTO npc_standing (character_id, npc_id, standing) VALUES ($1,$2,$3)',
        [ch.id, npcId, next]);
    }
    h.owned.npc[npcId] = next;
    if (next >= 25) await logCollect(client, ch.account_id, 'fixtures', npcId); // THE COLLECTION — befriended (tier 1)
  } else if (origPositive) {
    await client.query('UPDATE npc_standing SET standing=$3, touched_at=now() WHERE character_id=$1 AND npc_id=$2', [ch.id, npcId, next]);
  }
  if (lead) await notify(client, ch.id, 'lead_done', { npc: npcId, bonus, streak });
  if (action) await advanceCampaignsInline(client, ch, action);
}

// ═══ THE TRADES — the mastery XP funnel (omerta-mastery-design.md) ═══
export function masteryFx(h: DomainValue, trackId: DomainValue) {
  const p = MASTERY.PERKS[trackId];
  if (!p || !h?.owned?.mastery) return 1;
  const lvl = masteryLvlOf(Number(h.owned.mastery[trackId] || 0));
  if (lvl >= MASTERY.MAX_LVL && h.owned.traits?.[trackId] === 'virtuoso') return p.fx[3];
  let i = -1;
  for (const m of MASTERY.MILESTONES) if (lvl >= m) i++;
  return i < 0 ? 1 : p.fx[i];
}

const roundMasteryXp = (n: DomainValue) => Math.round(Number(n) * 1e6) / 1e6;
const EXTRA_MASTERY_XP: Record<string, number> = {
  stable: 8,
  speakeasy: 4,
  hot_loot_drop: 4,
  hot_loot_salvage: 6,
  hot_loot_upgrade: 14,
  loan_repay: 10,
  loan_fund: 8,
  loan_collect: 14,
  ring_hand: 6,
  deed_corner: 8,
  worldgraph_mystery: 8,
  city_drill: 10,
};

export function masteryXpAward(ch: CharacterRecord, trackId: DomainValue, action: DomainValue, units = 1) {
  const perAward = Number(MASTERY.XP_UNITS?.[action] || 1);
  const settledUnits = perAward === 1 ? 1 : Math.max(0, Number(units) || 0);
  const baseXp = Number(MASTERY.XP[action] ?? EXTRA_MASTERY_XP[String(action)] ?? 0);
  return roundMasteryXp(baseXp * pathXpMult(ch, trackId)
    * settledUnits / perAward);
}

export async function bumpMastery(client: PoolClientLike, h: DomainValue, ch: CharacterRecord, trackId: DomainValue, action: DomainValue, { units = 1 }: DomainValue = {}) {
  const track = MASTERY.TRACKS.find((t: DomainValue) => t.id === trackId);
  let xp = masteryXpAward(ch, trackId, action, units);
  if (!track || !(xp > 0)) return null;   // defensive — a bad tag must never fail the action
  if (Number(ch.generation || 1) >= 2 && ch.account_id) {
    const schoolMult = await heirloomSchoolingMult(client, ch);
    if (schoolMult > 1) xp = roundMasteryXp(xp * schoolMult);
  }
  const estateBonuses = estateBonusesFromOwned(h?.owned);
  if (estateBonuses.xpGainMult > 1) {
    xp = roundMasteryXp(xp * estateBonuses.xpGainMult);
  }
  if (estateBonuses.galaBuffActive && (trackId === 'larceny' || trackId === 'commerce') && estateBonuses.crimeAndTradePrestigeMult > 1) {
    xp = roundMasteryXp(xp * estateBonuses.crimeAndTradePrestigeMult);
  }
  if (h?.owned?.disciplines && h?.owned?.mastery) {
    let totalSkillLvl = 0;
    for (const tr of MASTERY.TRACKS as Array<{ id: string }>) totalSkillLvl += masteryLvlOf(Number(h.owned.mastery[tr.id] || 0));
    for (const ds of REGIMEN.DISCIPLINES as Array<{ id: string }>) totalSkillLvl += disciplineLvlOf(Number(h.owned.disciplines[ds.id] || 0));
    const coat = maxCoatOf(totalSkillLvl);
    if (coat.xpMult > 1) xp = roundMasteryXp(xp * coat.xpMult);
  }
  const cur = h?.owned?.mastery
    ? Number(h.owned.mastery[trackId] || 0)
    : Number((await client.query('SELECT xp FROM masteries WHERE character_id=$1 AND track_id=$2',
        [ch.id, trackId])).rows[0]?.xp || 0);
  const before = masteryLvlOf(cur);
  const next = roundMasteryXp(cur + xp);
  const upd = await client.query('UPDATE masteries SET xp=$3 WHERE character_id=$1 AND track_id=$2',
    [ch.id, trackId, next]);
  if (!upd.rowCount) {
    await client.query('INSERT INTO masteries (character_id, track_id, xp) VALUES ($1,$2,$3)',
      [ch.id, trackId, next]);
  }
  if (h?.owned?.mastery) h.owned.mastery[trackId] = next;
  const lu = await client.query('UPDATE mastery_legend SET xp = xp + $3 WHERE account_id=$1 AND track_id=$2',
    [ch.account_id, trackId, xp]);
  if (!lu.rowCount) {
    await client.query('INSERT INTO mastery_legend (account_id, track_id, xp) VALUES ($1,$2,$3)',
      [ch.account_id, trackId, xp]);
  }
  const after = masteryLvlOf(next);
  if (after > before) {
    await notify(client, ch.id, 'mastery_up', { track: trackId, name: track.name, lvl: after, rank: masteryRankOf(after) });
    if (after >= MASTERY.MAX_LVL && ch.account_id) {
      await claimFirst(client, ch.account_id, `mastery:${trackId}`, { name: ch.name });
      if (h?.owned?.disciplines) {
        await client.query(
          'INSERT INTO account_skill_seals (account_id, track_id) VALUES ($1,$2) ON CONFLICT (account_id, track_id) DO NOTHING',
          [ch.account_id, trackId],
        );
        if (h.owned.seals && !h.owned.seals[trackId]) {
          h.owned.seals[trackId] = { usedDay: 0, equipped: false };
        }
      }
    }
  }
  // Passive Regimen Discipline trickle XP once schooled to L5+ in the trade (preserves gym Regimen onboarding).
  if (after >= 5 && h?.owned?.disciplines) {
    const trickleDisc = DISCIPLINE_TRICKLE_OF[String(trackId)];
    if (trickleDisc) {
      const curDiscXp = Number(h.owned.disciplines[trickleDisc] || 0);
      if (disciplineLvlOf(curDiscXp) < Number(REGIMEN.CAP)) {
        const nextDiscXp = curDiscXp + DISCIPLINE_TRICKLE_XP;
        await client.query(
          `INSERT INTO character_disciplines (character_id, discipline, xp) VALUES ($1,$2,$3)
           ON CONFLICT (character_id, discipline) DO UPDATE SET xp = GREATEST(character_disciplines.xp, EXCLUDED.xp)`,
          [ch.id, trickleDisc, nextDiscXp],
        );
        h.owned.disciplines[trickleDisc] = nextDiscXp;
      }
    }
  }
  if (ACTIVITY.TAGS.includes(action) && ch.account_id) {
    const day = dayOf();
    const au = await client.query(
      'UPDATE activity_log SET n = n + 1 WHERE account_id=$1 AND day=$2 AND tag=$3',
      [ch.account_id, day, action]);
    if (!au.rowCount) {
      await client.query(
        'INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1,$2,$3,1)',
        [ch.account_id, day, action]);
    }
  }
  let statGain = 0;
  if (h && track.stat) {
    const now = Date.now();
    const refill = ch.statuse_at
      ? (now - new Date(ch.statuse_at).getTime()) / 86400000 * MASTERY.STAT_USE.CAP_DAY
      : MASTERY.STAT_USE.CAP_DAY;
    let used = Math.max(0, Number(ch.statuse_used || 0) - Math.max(0, refill));
    const quantityScaled = Object.hasOwn(MASTERY.XP_UNITS || {}, action);
    const rolls = quantityScaled
      ? Math.max(0, Math.floor(next + 1e-9) - Math.floor(cur + 1e-9))
      : 1;
    for (let i = 0; i < rolls && used + 1 <= MASTERY.STAT_USE.CAP_DAY; i++) {
      const dim = MASTERY.STAT_USE.GYM_DIM / (MASTERY.STAT_USE.GYM_DIM + Number(ch[track.stat] || 0));
      const p = process.env.STAT_USE_P != null
        ? Number(process.env.STAT_USE_P)
        : Math.min(0.5, MASTERY.STAT_USE.P_PER_XP * (quantityScaled ? 1 : xp) * dim);
      const roll = Math.random();
      await rngLog(client, ch.id, `statuse:${trackId}`, roll,
        `${roll < p ? `+1 ${track.stat}` : 'no gain'} (P ${p.toFixed(3)}, ${track.stat} ${ch[track.stat]})`);
      if (roll < p) {
        statGain++;
        ch[track.stat] = Number(ch[track.stat]) + 1; // persisted positionally by the caller (the train() shape)
        await client.query('UPDATE characters SET statuse_used=$2, statuse_at=$3 WHERE id=$1',
          [ch.id, used + 1, new Date(now)]);
        used += 1;
        ch.statuse_used = used; ch.statuse_at = new Date(now);
        await notify(client, ch.id, 'stat_use', { track: trackId, name: track.name, stat: track.stat, value: ch[track.stat] });
      }
    }
  }
  return { track: trackId, xp, lvl: after, leveled: after > before, statGain: statGain || undefined };
}

export async function bumpCrewObjective(client: PoolClientLike, h: ActionContext, ch: CharacterRecord, deltas: DomainValue) {
  const crewId = h?.owned?.crewId;
  if (!crewId || !deltas) return null;
  const week = weekOf();
  let obj = (await client.query('SELECT kind, target, progress, done FROM crew_objectives WHERE crew_id=$1 AND week=$2 FOR UPDATE', [crewId, week])).rows[0];
  if (!obj) {
    const members = Number((await client.query('SELECT COUNT(*) n FROM crew_members WHERE crew_id=$1', [crewId])).rows[0].n) || 1;
    const crewRow = (await client.query('SELECT pivot_week, pivoted_kind FROM crews WHERE id=$1', [crewId])).rows[0];
    const drawn = crewObjectiveOf(crewId, week, members);
    const pivoted = crewRow && Number(crewRow.pivot_week) === week && crewRow.pivoted_kind ? String(crewRow.pivoted_kind) : null;
    const pivotedMeta = pivoted ? CREW.OBJECTIVE.KINDS.find((k: DomainValue) => k.id === pivoted) : null;
    const kind = pivotedMeta ? pivotedMeta.id : drawn.kind;
    const target = pivotedMeta ? Number(pivotedMeta.base) * Math.max(1, members) : drawn.target;
    await client.query('INSERT INTO crew_objectives (crew_id, week, kind, target) VALUES ($1,$2,$3,$4) ON CONFLICT (crew_id, week) DO NOTHING', [crewId, week, kind, target]);
    obj = (await client.query('SELECT kind, target, progress, done FROM crew_objectives WHERE crew_id=$1 AND week=$2 FOR UPDATE', [crewId, week])).rows[0];
  }
  const add = Math.floor(Number(deltas[obj.kind] || 0));
  if (!(add > 0)) return null;   // this hook doesn't feed the drawn kind
  if (obj.done) return { kind: obj.kind, total: Number(obj.progress), target: Number(obj.target), done: true };
  const up = await client.query('UPDATE crew_objective_progress SET n = n + $4 WHERE crew_id=$1 AND week=$2 AND account_id=$3', [crewId, week, ch.account_id, add]);
  if (!up.rowCount) await client.query('INSERT INTO crew_objective_progress (crew_id, week, account_id, n) VALUES ($1,$2,$3,$4) ON CONFLICT (crew_id, week, account_id) DO UPDATE SET n = crew_objective_progress.n + $4', [crewId, week, ch.account_id, add]);
  const total = Number((await client.query('SELECT COALESCE(SUM(n),0) s FROM crew_objective_progress WHERE crew_id=$1 AND week=$2', [crewId, week])).rows[0].s);
  await client.query('UPDATE crew_objectives SET progress=$3 WHERE crew_id=$1 AND week=$2', [crewId, week, total]);
  if (!obj.done && total >= Number(obj.target)) {
    const claim = await client.query('UPDATE crew_objectives SET done=true WHERE crew_id=$1 AND week=$2 AND NOT done RETURNING crew_id', [crewId, week]);
    if (claim.rowCount) {
      ch._syncCrewObjectivesTotal = crewId;
      const mem = (await client.query("SELECT c.id FROM crew_members cm JOIN characters c ON c.account_id=cm.account_id AND c.alive WHERE cm.crew_id=$1", [crewId])).rows;
      for (const m of mem) await notify(client, m.id, 'crew_objective_done', { reward: CREW.OBJECTIVE.REWARD }).catch(() => {});
      bus.emit(`crew:${crewId}`, { type: 'crew_objective_done' });
    }
  }
  return { kind: obj.kind, total, target: Number(obj.target) };
}

async function advanceCampaignsInline(client: PoolClientLike, ch: CharacterRecord, action: DomainValue) {
  const rows = (await client.query(
    'SELECT * FROM campaign_progress WHERE character_id=$1 AND NOT completed', [ch.id])).rows;
  for (const p of rows) {
    const c = campaignOf(p.campaign_id);
    const step = c?.steps[Number(p.step)];
    if (!step || !step.action || step.action !== action) continue;
    const done = Number(p.done) + 1;
    if (done >= (step.n || 1)) {
      const nextStep = Number(p.step) + 1;
      const finished = nextStep >= c.steps.length;
      await client.query(
        'UPDATE campaign_progress SET step=$3, done=0, completed=$4 WHERE character_id=$1 AND campaign_id=$2',
        [ch.id, p.campaign_id, nextStep, finished]);
      await notify(client, ch.id, finished ? 'campaign_done' : 'campaign_step',
        { campaign: c.name, step: nextStep, of: c.steps.length });
    } else {
      await client.query('UPDATE campaign_progress SET done=$3 WHERE character_id=$1 AND campaign_id=$2',
        [ch.id, p.campaign_id, done]);
    }
  }
}

// ═══ SOLDIERS (XCOM) — the assist touchpoints. Live here (not soldiers.js) to keep the import
export async function assignedSoldier(client: PoolClientLike, chId: DomainValue) {
  return (await client.query(
    `SELECT * FROM soldiers WHERE character_id=$1 AND alive AND on_job
       AND (injured_until IS NULL OR injured_until <= now()) LIMIT 1`, [chId])).rows[0] || null;
}
export async function soldierResult(client: PoolClientLike, h: ActionContext, ch: CharacterRecord, s: DomainValue, { success, cause = 'a job gone wrong' }: DomainValue) {
  if (!s) return null;
  if (success) {
    await client.query('UPDATE soldiers SET xp=$2 WHERE id=$1', [s.id, Number(s.xp) + SOLDIERS.XP_PER_JOB]);
    await client.query('UPDATE account_persistent SET soldiers_led = soldiers_led + 1 WHERE account_id=$1', [ch.account_id]);
    return { name: s.name, xp: SOLDIERS.XP_PER_JOB };
  }
  const roll = Math.random();
  const deathP = (process.env.SOLDIER_DEATH_P != null ? Number(process.env.SOLDIER_DEATH_P) : SOLDIERS.DEATH_P)
    * (s.trait === 'lucky' ? Math.max(0, 1 - soldierFxOf(s)) : 1);
  if (roll < deathP) {
    await client.query(`UPDATE soldiers SET alive=false, on_job=false, died_at=now(), cause=$2 WHERE id=$1`, [s.id, cause]);
    await h.rngLog(client, ch.id, 'soldier:risk', roll, `${s.name} KILLED — ${cause} (P ${deathP.toFixed(3)})`);
    await notify(client, ch.id, 'soldier_down', { name: s.name, cause });
    return { name: s.name, died: true, cause };
  }
  const injuryP = s.trait === 'lookout' ? Math.max(0, 1 - soldierFxOf(s)) : 1;
  const injured = Math.random() < injuryP;
  if (injured) await client.query(
    'UPDATE soldiers SET injured_until=$2 WHERE id=$1', [s.id, new Date(Date.now() + SOLDIERS.INJURY_MS)]);
  await h.rngLog(client, ch.id, 'soldier:risk', roll, `${s.name} ${injured ? 'hurt' : 'walked away clean'} — ${cause}`);
  return { name: s.name, injured };
}

export const hasSkill = (h: ActionContext, id: DomainValue) => !!h?.owned?.skills?.has(id);
export const skillMult = (h: DomainValue, id: DomainValue, mult: DomainValue) => (hasSkill(h, id) ? mult : 1);
export const hunterSearchMs = (h: DomainValue, ch: CharacterRecord) => Math.floor(Number(process.env.SEARCH_MS || CONSTANTS.SEARCH_MS)
  * skillMult(h, 'executioner', SKILLS.FX.SEARCH_MULT)
  * npcMult(h, 'fixer', 3, UNDERWORLD.FX.SEARCH_MULT)
  * masteryFx(h, 'wetwork') // TRADES perk — a third stack on the clock (0.72 → 0.54 fully built; flagged)
  * pathFx(ch, 'searchClock')); // PATHS v2 — the Shadow's perk is a FOURTH stack (0.46 fully built; flagged)

export const trunkCap = (h: DomainValue) => cargoCapacity(h.owned.assets)
  + (hasSkill(h, 'pack_mule') ? SKILLS.FX.TRUNK_BONUS : 0)
  + (hasSkill(h, 'road_boss') ? SKILLS.FX.ROAD_BOSS_TRUNK : 0) // step-two capstone: even bigger haul
  + ladderFx(h.acct, 'trunk');                                  // THE LADDER (D8=D) — held $OMR carries more

export function activeBoostOf(tactical: DomainValue, now = Date.now()) {
  if (!tactical || !tactical.buzzKind || !tactical.buzzUntil) return null;
  const untilMs = new Date(tactical.buzzUntil).getTime();
  if (!Number.isFinite(untilMs) || untilMs <= now) return null;
  const jobsLeft = tactical.jobsLeft == null ? null : Number(tactical.jobsLeft);
  if (jobsLeft !== null && jobsLeft <= 0) return null;
  const spec = SOCIAL_BOOSTS[tactical.buzzKind];
  return {
    kind: tactical.buzzKind,
    name: spec?.name || tactical.buzzKind,
    remainingSeconds: Math.max(1, Math.ceil((untilMs - now) / 1000)),
    expiresAt: new Date(untilMs).toISOString(),
    cdMult: Number(tactical.cdMult || 1),
    repMult: Number(tactical.repMult || 1),
    cashMult: Number(tactical.cashMult || 1),
    successBonus: Number(tactical.successBonus || 0),
    nerveRegenMult: Number(tactical.nerveMult || 1),
    jobsLeft,
  };
}

export async function activateCharacterBoost(client: PoolClientLike, ch: CharacterRecord, kind: DomainValue, h: DomainValue = null) {
  const spec = SOCIAL_BOOSTS[kind];
  if (!spec) throw new GameError('bad_boost', 'Unknown street boost.');
  const now = Date.now();
  const until = new Date(now + spec.durationMs);
  await client.query(
    `INSERT INTO character_tactical_state
       (actor_id, buzz_until, buzz_kind, buzz_cd_mult, buzz_rep_mult, buzz_cash_mult, buzz_success_bonus, buzz_jobs_left, buzz_nerve_mult)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (actor_id) DO UPDATE SET
       buzz_until=$2, buzz_kind=$3, buzz_cd_mult=$4, buzz_rep_mult=$5,
       buzz_cash_mult=$6, buzz_success_bonus=$7, buzz_jobs_left=$8, buzz_nerve_mult=$9`,
    [String(ch.id), until, spec.id, spec.cdMult, spec.repMult, spec.cashMult, spec.successBonus, spec.jobsLeft, spec.nerveRegenMult],
  );
  const lvl = levelOf(Number(ch.respect || 0));
  const curatorNerveBonus = h?.owned?.curator100?.has?.('crimes') ? 2 : 0;
  const maxNerve = nerveCapOf(lvl, h?.owned?.disciplines, ladderFx(h?.acct, 'nerve')) + curatorNerveBonus;
  const nerveBefore = Number(ch.nerve || 0);
  let nerveGained = 0;
  let bonusItem: DomainValue = null;
  if (spec.nerveRefillFull) {
    if (nerveBefore < maxNerve) {
      ch.nerve = Math.max(nerveBefore, maxNerve);
      nerveGained = Math.max(0, Math.floor(Number(ch.nerve) - nerveBefore));
    } else {
      await client.query(
        `INSERT INTO character_items (character_id, item_id, qty) VALUES ($1, 'flaskitem', 1)
         ON CONFLICT (character_id, item_id) DO UPDATE SET qty = character_items.qty + 1`,
        [ch.id],
      );
      if (h?.owned?.items) h.owned.items.flaskitem = (h.owned.items.flaskitem || 0) + 1;
      bonusItem = { id: 'flaskitem', name: 'Hip Flask' };
    }
  } else if (spec.nerveBonus > 0) {
    const nextNerve = Math.max(nerveBefore, Math.min(maxNerve, nerveBefore + spec.nerveBonus));
    ch.nerve = nextNerve;
    nerveGained = Math.max(0, Math.floor(nextNerve - nerveBefore));
    if (nerveGained === 0) {
      await client.query(
        `INSERT INTO character_items (character_id, item_id, qty) VALUES ($1, 'flaskitem', 1)
         ON CONFLICT (character_id, item_id) DO UPDATE SET qty = character_items.qty + 1`,
        [ch.id],
      );
      if (h?.owned?.items) h.owned.items.flaskitem = (h.owned.items.flaskitem || 0) + 1;
      bonusItem = { id: 'flaskitem', name: 'Hip Flask' };
    }
  }
  const nextTactical = {
    ...(h?.owned?.tactical || { crimeStreak: 0, rookieBailUsed: false }),
    buzzKind: spec.id,
    buzzUntil: until,
    cdMult: spec.cdMult,
    repMult: spec.repMult,
    cashMult: spec.cashMult,
    successBonus: spec.successBonus,
    nerveMult: spec.nerveRegenMult,
    jobsLeft: spec.jobsLeft,
  };
  if (h?.owned) h.owned.tactical = nextTactical;
  return {
    boost: activeBoostOf(nextTactical, now),
    nerveGained,
    ...(bonusItem ? { bonusItem } : {}),
  };
}

export function accrueInMemory(ch: DomainValue, acct: AccountPersistentRecord, owned: OwnedState, { preview = false }: DomainValue = {}) {
  const boost = activeBoostOf(owned.tactical);
  const eb = estateBonusesFromOwned(owned);
  const lastBeforeMs = ch.last_accrued_at ? new Date(ch.last_accrued_at).getTime() : Number.NaN;
  const energyBefore = Number(ch.energy || 0);
  const heatBefore = Number(ch.heat || 0);
  accrue(ch, acct, { preview, rackets: owned.rackets, assets: owned.assets, held: owned.held, stash: owned.stash,
    deedHeld: owned.deedPerk, // STREET DEEDS 2C — controlled corners count at accrual's two perk reads (cathedral nerve, neon income)
    deedActiveFrom: owned.deedActiveFrom,
    racketLevels: owned.racketLevels, // Tier-4 — per-racket upgrade levels multiply the drip
    disciplines: owned.disciplines, // THE REGIMEN — stamina/composure raise the regen CAPS (pool, not rate)
    curatorNerveBonus: owned?.curator100?.has?.('crimes') ? 2 : 0,
    nerveRegenMult: boost?.nerveRegenMult || 1,
    foundationTier: owned.gang?.foundation || 0 }); // THE FOUNDATION step two: the family charity speeds the exposure bleed
  const nowAfterMs = ch.last_accrued_at ? new Date(ch.last_accrued_at).getTime() : Number.NaN;
  const dtMs = Number.isFinite(lastBeforeMs) && Number.isFinite(nowAfterMs) ? Math.max(0, nowAfterMs - lastBeforeMs) : 0;
  if (dtMs >= 1000) {
    const dtMin = dtMs / 60000;
    if (eb.energyCapBonus > 0) {
      const lvl = levelOf(Number(ch.respect || 0));
      const rIdx = rankIdxOf(lvl);
      const maxE = energyCapOf(lvl, assetEnergyCap(owned.assets || []), owned.disciplines, ladderFx(acct, 'energy')) + eb.energyCapBonus;
      const regen = (PACING.ENERGY_REGEN_PER_MIN + (rIdx >= 2 ? PACING.ENERGY_REGEN_RANK_BONUS : 0)) * dtMin;
      ch.energy = Math.max(Number(ch.energy || 0), Math.min(maxE, energyBefore + regen));
    }
    const speedHeatBonus = characterStatPerks(ch, owned).heatDecayBonus;
    const standingHeatBonus = Math.max(0, Math.min(0.15, Number(owned?.districtSignals?.standing?.perks?.heatCoolBonusPct || 0) / 100));
    const totalHeatMult = eb.heatDecayMult + speedHeatBonus + standingHeatBonus;
    if (totalHeatMult > 1 && heatBefore > 0) {
      const ev = cityEventOf(dayOf());
      const extraHeatDecay = dtMin * (ev.heatDecay || 1) * (totalHeatMult - 1);
      if (extraHeatDecay > 0) ch.heat = Math.max(0, Number(ch.heat || 0) - extraHeatDecay);
    }
    if (eb.hospRecoveryMult > 1) {
      const extraHealth = 20 * dtMin * (eb.hospRecoveryMult - 1);
      if (extraHealth > 0) ch.health = Math.min(100, Number(ch.health || 0) + extraHealth);
      if (!preview && ch.hosp_until) {
        const hospMs = new Date(ch.hosp_until).getTime();
        if (Number.isFinite(hospMs) && hospMs > nowAfterMs) {
          const cappedDtMs = Math.min(dtMs, 3600_000);
          const trimMs = Math.floor(cappedDtMs * (eb.hospRecoveryMult - 1));
          const nextHospMs = hospMs - trimMs;
          ch.hosp_until = nextHospMs <= nowAfterMs ? null : new Date(nextHospMs);
        }
      }
    }
  }
}

async function emitIndictmentEffects(client: PoolClientLike, ch: DomainValue) {
  if (!ch?._indicted) return;
  delete ch._indicted;
  await notify(client, ch.id, 'indicted', { graceHours: Math.round(LAW.INDICT_GRACE_MS / 3600000) });
  await track(client, ch.account_id, 'indicted', { exposure: Math.round(Number(ch.heat_exposure || 0)) });
  bus.emit('agent:indicted', {
    accountId: ch.account_id,
    characterId: ch.id,
    exposure: Math.round(Number(ch.heat_exposure || 0)),
    indictedAt: ch.indicted_at ? new Date(ch.indicted_at).toISOString() : new Date().toISOString(),
  });
}

export async function accrueAndLedger(client: PoolClientLike, ch: DomainValue, acct: AccountPersistentRecord, owned: OwnedState) {
  const economyBefore = captureAccrualEconomy(ch, owned);
  accrueInMemory(ch, acct, owned);
  if (ch._accruedIncome > 0) {
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: ch._accruedIncome, reason: 'racket:income' });
    await client.query('UPDATE account_persistent SET tycoon_earned = tycoon_earned + $1 WHERE account_id=$2',
      [ch._accruedIncome, ch.account_id]);
  }
  if (ch._racketOverhead > 0) {
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: -ch._racketOverhead, reason: 'racket:overhead' });
  }
  if (ch._bankInterest > 0)
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: ch._bankInterest, reason: 'bank:interest' });
  if (ch._bankVaultFee > 0)
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: -ch._bankVaultFee, reason: 'bank:vault_fee' });
  if (ch._crewSale?.proceeds > 0) {
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: ch._crewSale.proceeds, reason: 'crew:sales' });
    await ensureWeeklyBulletinSnapshot(client, ch.account_id, 'product_moved');
    await client.query('UPDATE account_persistent SET product_moved = product_moved + $1 WHERE account_id=$2',
      [Math.floor(ch._crewSale.proceeds), ch.account_id]);
  }
  const economyIssues = accrualEconomyIssues(economyBefore, ch);
  if (economyIssues.length)
    await track(client, ch.account_id, 'economy_payout_bound', { characterId: ch.id, issues: economyIssues });
  if (ch._raid) {
    await rngLog(client, ch.id, 'raid', ch._raid.roll, `raided (P ${ch._raid.pWindow.toFixed(4)}, kept ${ch._raid.keepPct}%)`);
    await notify(client, ch.id, 'raid', { lost: ch._raid.lost, keptPct: ch._raid.keepPct });
    await track(client, ch.account_id, 'raid', { lost: ch._raid.lost });
  }
  await emitIndictmentEffects(client, ch);
}

const kitchenSnapshotOf = (stash: DomainValue[], makings: DomainRow) => {
  const sPart = (stash || [])
    .filter((s: DomainValue) => Number(s.qty) > 0)
    .map((s: DomainValue) => `${s.drug_id}:${Number(s.qty)}:${Number(s.quality)}`)
    .sort()
    .join(',');
  const mPart = Object.entries(makings || {})
    .filter(([, qty]: DomainValue) => Number(qty) > 0)
    .map(([id, qty]: DomainValue) => `${id}:${Number(qty)}`)
    .sort()
    .join(',');
  return `${sPart}|${mPart}`;
};
const kitchenSnapshots = new WeakMap<object, string>();
const accountSnapshots = new WeakMap<object, string>();

const accountSnapshotOf = (a: DomainValue) => {
  if (!a) return '';
  return JSON.stringify(valuesOf(ACCOUNT_PERSIST_COLUMNS, a).map((v: DomainValue) => (v instanceof Date ? v.toISOString() : v)));
};

export async function persistKitchen(client: PoolClientLike, ch: DomainValue, owned: OwnedState) {
  const nextSnap = kitchenSnapshotOf(owned.stash, owned.makings);
  if (owned && typeof owned === 'object' && kitchenSnapshots.get(owned) === nextSnap) return;
  await client.query('DELETE FROM stash WHERE character_id=$1', [ch.id]);
  const stashRows = owned.stash.filter((s: DomainValue) => Number(s.qty) > 0);
  if (stashRows.length) {
    const vals: DomainValue[] = [], params = [ch.id];
    for (const s of stashRows) { const b = params.length; params.push(s.drug_id, s.qty, s.quality); vals.push(`($1,$${b + 1},$${b + 2},$${b + 3})`); }
    await client.query(`INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ${vals.join(',')}`, params);
  }
  await client.query('DELETE FROM makings WHERE character_id=$1', [ch.id]);
  const mkRows = Object.entries(owned.makings).filter(([, qty]: DomainValue) => qty > 0);
  if (mkRows.length) {
    const vals: DomainValue[] = [], params = [ch.id];
    for (const [drugId, qty] of mkRows) { const b = params.length; params.push(drugId, qty); vals.push(`($1,$${b + 1},$${b + 2})`); }
    await client.query(`INSERT INTO makings (character_id, drug_id, qty) VALUES ${vals.join(',')}`, params);
  }
  if (owned && typeof owned === 'object') kitchenSnapshots.set(owned, nextSnap);
}

export async function track(client: Queryable, accountId: DomainValue, event: DomainValue, props: DomainValue = {}) {
  await client.query('INSERT INTO telemetry (id, account_id, event, props) VALUES ($1,$2,$3,$4)',
    [uid(), accountId, event, JSON.stringify(props)]);
}

export async function bumpDaily(client: Queryable, characterId: DomainValue, kind: DomainValue, amount = 1) {
  const day = dayOf();
  const row = (await client.query('SELECT * FROM daily_progress WHERE character_id=$1 AND day=$2 FOR UPDATE', [characterId, day])).rows[0];
  const counters = row ? JSON.parse(row.counters) : {};
  const delta = Number(amount);
  if (!(delta > 0) || !Number.isFinite(delta)) return;
  counters[kind] = Math.round((Number(counters[kind] || 0) + delta) * 1e6) / 1e6;
  let boardJson: string | null = row?.board ?? null;
  if (!boardJson) {
    try {
      const cRow = (await client.query('SELECT respect, lab, account_id FROM characters WHERE id=$1', [characterId])).rows[0];
      const gangId = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [characterId])).rows[0]?.gang_id || null;
      const ctx = {
        lvl: levelOf(Number(cRow?.respect || 0)),
        hasLab: Boolean(cRow?.lab),
        accountId: cRow?.account_id || null,
        gangId,
      };
      boardJson = JSON.stringify(dailyJobsFor(day, ctx).map((j: DomainValue) => j.id));
    } catch (e: DomainValue) {
      if (e?.code) throw e;
      boardJson = null;
    }
  }
  if (row) {
    if (boardJson !== null) {
      await client.query(
        'UPDATE daily_progress SET counters=$3, board=COALESCE(board, $4) WHERE character_id=$1 AND day=$2',
        [characterId, day, JSON.stringify(counters), boardJson],
      );
    } else {
      await client.query(
        'UPDATE daily_progress SET counters=$3 WHERE character_id=$1 AND day=$2',
        [characterId, day, JSON.stringify(counters)],
      );
    }
  } else if (boardJson !== null) {
    await client.query(
      'INSERT INTO daily_progress (character_id, day, counters, board) VALUES ($1,$2,$3,$4)',
      [characterId, day, JSON.stringify(counters), boardJson],
    );
  } else {
    await client.query(
      'INSERT INTO daily_progress (character_id, day, counters) VALUES ($1,$2,$3)',
      [characterId, day, JSON.stringify(counters)],
    );
  }
}

export function dailyCounterAdvanced(current: DomainValue, baseline = 0) {
  return Number(current || 0) - Number(baseline || 0) >= 1 - 1e-9;
}

let _medianCache: { at: number; lvl: number } = { at: 0, lvl: 1 };
export async function cityMedianLevel(q: Queryable): Promise<number> {
  if (Date.now() - _medianCache.at < 60_000) return _medianCache.lvl;
  try {
    const rows = (await q.query(
      `SELECT c.respect FROM characters c
         JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.alive AND NOT COALESCE(c.is_npc, false) AND NOT COALESCE(ap.agent_flag, false)
        ORDER BY c.respect ASC LIMIT 500`,
    )).rows;
    if (!rows.length) { _medianCache = { at: Date.now(), lvl: 1 }; return 1; }
    const mid = rows[Math.floor(rows.length / 2)];
    const lvl = levelOf(Number(mid?.respect || 0));
    _medianCache = { at: Date.now(), lvl };
    return lvl;
  } catch {
    return _medianCache.lvl;
  }
}

export function effectiveStat(
  ch: DomainValue,
  stat: DomainValue,
  owned: DomainValue = {},
  { pvpScale = 1 }: { pvpScale?: number } = {},
): number {
  const assets = owned?.assets || [];
  const equippedGear = Array.isArray(owned?.equippedGear)
    ? owned.equippedGear
    : activeGearOf(owned?.gear || [], ch?.gear_loadout, 3);
  const base = effStat(ch?.[stat], stat, assets, equippedGear);
  const hl = Number(owned?.hotLootFx?.[stat] || 0);
  return base + Math.round(hl * pvpScale);
}

export function characterStatPerks(ch: DomainValue, owned: DomainValue = {}): StatPerks {
  return statPerksOf(
    effectiveStat(ch, 'muscle', owned),
    effectiveStat(ch, 'cunning', owned),
    effectiveStat(ch, 'speed', owned),
  );
}

// ── THE CREW BONUS applied (M4.REF_XP, founder-directed 2026-07-31) ──────────────────────────────
export function gainRespect(h: ActionContext, ch: CharacterRecord, rep: DomainValue) {
  const bonus = Number(h?.owned?.refBonus) || 0;
  const catchup = !h?.acct?.agent_flag ? Math.max(1, Number(h?.owned?.catchupMult || 1)) : 1;
  const comebackMult = comebackBuffActive(h?.acct) ? COMEBACK.RESPECT_MULT : 1;
  const estateBonuses = estateBonusesFromOwned(h?.owned);
  const estateXpMult = Math.max(1, Number(estateBonuses.xpGainMult || 1));
  const keepsakeRepMult = Math.max(1, Math.min(1.25, Number(h?.owned?.keepsakeBonuses?.respectMult || 1)));
  const before = levelOf(Number(ch.respect));
  const endgameRepMult = 1 + (endgameMilestonesOf(before).respectBonusPct / 100);
  const gained = Math.round(Number(rep) * (1 + bonus) * catchup * comebackMult * estateXpMult * keepsakeRepMult * endgameRepMult);
  ch.respect = Number(ch.respect) + gained;
  const after = levelOf(Number(ch.respect));
  if (after > before && h && PACING.LEVEL_UP_REFILL) {
    const cap = PACING.LEVEL_UP_REFILL_MAX_DAY;
    let allow = true;
    if (cap > 0) {
      const refill = ch.refill_at ? (Date.now() - new Date(ch.refill_at).getTime()) / 86400000 * cap : cap;
      const used = Math.max(0, Number(ch.refill_used || 0) - Math.max(0, refill));
      allow = used + 1 <= cap;
      if (allow) { ch.refill_used = used + 1; ch.refill_at = new Date(); }
      else { ch.refill_used = used; ch.refill_at = new Date(); }
    }
    if (allow) {
      const curE = Number(ch.energy || 0);
      const curN = Number(ch.nerve || 0);
      const maxE = energyCapOf(after, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h?.acct, 'energy')) + estateBonuses.energyCapBonus;
      const maxN = nerveCapOf(after, h.owned?.disciplines, ladderFx(h?.acct, 'nerve')) + (h.owned?.curator100?.has?.('crimes') ? 2 : 0);
      if (after <= PACING.LEVEL_UP_REFILL_FULL_MAX_LVL) {
        ch.energy = Math.max(curE, maxE);
        ch.nerve = Math.max(curN, maxN);
      } else if (after <= HOT_LOOT_CONFIG.REFILL_TAPER_MID_MAX_LVL) {
        const pct = HOT_LOOT_CONFIG.REFILL_TAPER_MID_PCT;
        ch.energy = Math.max(curE, Math.min(maxE, Math.max(curE + PACING.LEVEL_UP_REFILL_FLAT_ENERGY, Math.floor(maxE * pct))));
        ch.nerve = Math.max(curN, Math.min(maxN, Math.max(curN + Number(PACING.LEVEL_UP_REFILL_FLAT_NERVE || 10), Math.floor(maxN * pct))));
      } else if (after <= 35) {
        const midPct = 0.35;
        const flatN = after >= 30
          ? Math.max(Number(PACING.LEVEL_UP_REFILL_FLAT_NERVE || 10), Math.floor(maxN * 0.40))
          : Math.max(Number(PACING.LEVEL_UP_REFILL_FLAT_NERVE || 10), Math.floor(maxN * midPct));
        ch.energy = Math.max(curE, Math.min(maxE, Math.max(curE + PACING.LEVEL_UP_REFILL_FLAT_ENERGY, Math.floor(maxE * midPct))));
        ch.nerve = Math.max(curN, Math.min(maxN, Math.max(curN + flatN, Math.floor(maxN * midPct))));
      } else {
        const flatN = Math.max(Number(PACING.LEVEL_UP_REFILL_FLAT_NERVE || 10), Math.floor(maxN * 0.40));
        ch.energy = Math.max(curE, Math.min(maxE, curE + PACING.LEVEL_UP_REFILL_FLAT_ENERGY));
        ch.nerve = Math.max(curN, Math.min(maxN, curN + flatN));
      }
    }
  }
  if (after > before) {
    ch._leveled = { from: before, to: after, rank: RANKS[rankIdxOf(after)].name };
    if (rankIdxOf(after) > rankIdxOf(before)) {
      ch.rank_lap_until = new Date(Date.now() + RANK_LAP.MS);
    }
  }
  return gained;
}

async function settleIfDue(pool: DbPool, accountId: DomainValue) {
  const probe = await pool.query(
    `SELECT c.last_accrued_at, c.heat, c.heat_exposure, c.indicted_at, c.bank, c.crew,
            c.bank_intransit, c.bank_intransit_at, a.unbonding, a.unbond_at,
            EXISTS (SELECT 1 FROM stash s WHERE s.character_id = c.id AND s.qty > 0) AS has_stash,
            EXISTS (SELECT 1 FROM character_rackets r WHERE r.character_id = c.id) AS has_rackets
       FROM characters c LEFT JOIN account_persistent a ON a.account_id = c.account_id
      WHERE c.account_id = $1 AND c.alive`, [accountId]);
  if (!probe.rows.length) return false; // no street — the action's own no_character refusal speaks
  const p = probe.rows[0], now = Date.now();
  const elapsedMs = now - +new Date(p.last_accrued_at);
  const elapsedDue = elapsedMs >= 1000;
  const settlementDue = elapsedDue && (
    Boolean(p.has_rackets)
    || (Boolean(p.has_stash) && (Number(p.heat || 0) > 60 || Number(p.crew || 0) > 0))
    || (!p.indicted_at && Number(p.heat || 0) > LAW.WATCH)
    || (Number(p.bank || 0) > 0 && elapsedMs >= 60_000)
  );
  const due = settlementDue
    || (Number(p.bank_intransit) > 0 && p.bank_intransit_at && now - +new Date(p.bank_intransit_at) >= CONSTANTS.BANK_CLEAR_MS)
    || (Number(p.unbonding) > 0 && p.unbond_at && now >= +new Date(p.unbond_at));
  if (!due) return false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let r = await client.query('SELECT * FROM characters WHERE account_id = $1 AND alive FOR UPDATE', [accountId]);
    if (!r.rows.length) r = await client.query('SELECT * FROM characters WHERE account_id = $1 AND alive FOR UPDATE', [accountId]);
    if (!r.rows.length) { await client.query('ROLLBACK'); return false; }
    const ch = r.rows[0];
    const acct = (await client.query('SELECT * FROM account_persistent WHERE account_id = $1 FOR UPDATE', [accountId])).rows[0];
    if (acct && typeof acct === 'object') accountSnapshots.set(acct, accountSnapshotOf(acct));
    const owned = await loadOwned(client, ch);
    await accrueAndLedger(client, ch, acct, owned); // the real roll — this is the one place a read never reaches
    if (ch.alive !== false) {
      await persistCharacter(client, ch);
      await persistKitchen(client, ch, owned);
    }
    await persistAccount(client, accountId, acct);
    await client.query('COMMIT');
    return true;
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    throw deadlockToRetry(e);
  } finally { client.release(); }
}

const settlingBleed = new Map<string, Promise<boolean>>();
const settlingBleedLocal = new AsyncLocalStorage<Set<string>>();
export async function settleBleedIfDue(pool: DbPool, accountId: DomainValue) {
  if (!accountId) return false;
  let dueRows: DomainValue[] = [];
  try {
    dueRows = (await pool.query(
      `SELECT victim_id FROM bleed_outs
        WHERE (victim_account=$1 OR killer_account=$1)
          AND status='bleeding' AND expires_at <= now()`,
      [accountId],
    )).rows;
  } catch {
    return false;
  }
  if (!dueRows.length) return false;
  const { resolveBleedOut } = await import('./social/combat.ts');
  let settled = false;
  const localActive = settlingBleedLocal.getStore();
  for (const row of dueRows) {
    const vid = String(row.victim_id);
    if (localActive?.has(vid)) continue;
    const inflight = settlingBleed.get(vid);
    if (inflight) {
      if (await inflight.catch(() => false)) settled = true;
      continue;
    }
    const nextLocal = new Set(localActive || []);
    nextLocal.add(vid);
    const pending = settlingBleedLocal.run(nextLocal, async () => {
      try {
        const r = await resolveBleedOut(pool, vid);
        return Boolean(r?.resolved);
      } finally {
        settlingBleed.delete(vid);
      }
    });
    settlingBleed.set(vid, pending);
    if (await pending) settled = true;
  }
  return settled;
}

export async function withCharacter(pool: DbPool, accountId: DomainValue, fn: DomainValue, lockHooks: DomainValue = null) {
  await settleBleedIfDue(pool, accountId);
  await settleIfDue(pool, accountId);
  try {
    let ch: DomainValue, acct: DomainValue, owned: DomainValue, result: DomainValue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const prelockState = lockHooks?.beforeCharacterLock
        ? await lockHooks.beforeCharacterLock(client, accountId) : null;
      let r = await client.query('SELECT * FROM characters WHERE account_id = $1 AND alive FOR UPDATE', [accountId]);
      if (!r.rows.length) r = await client.query('SELECT * FROM characters WHERE account_id = $1 AND alive FOR UPDATE', [accountId]);
      if (!r.rows.length) throw new GameError('no_character', 'Create a character first.');
      ch = r.rows[0];
      if (!lockHooks?.allowBleeding) {
        const bleeding = (await client.query(
          `SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1`,
          [ch.id],
        )).rows[0];
        if (bleeding) throw new GameError('bleeding', "You're bleeding out — wait for a rescue or the end.");
      }
      if (!lockHooks?.keepSleep && ch.sleep_until && new Date(ch.sleep_until).getTime() > Date.now()) {
        ch.sleep_until = null;
      }
      acct = (await client.query('SELECT * FROM account_persistent WHERE account_id = $1 FOR UPDATE', [accountId])).rows[0];
      if (acct && typeof acct === 'object') accountSnapshots.set(acct, accountSnapshotOf(acct));
      if (lockHooks?.afterAccountLock) {
        await lockHooks.afterAccountLock(client, accountId, ch, prelockState);
      }
      owned = await loadOwned(client, ch);
      await accrueAndLedger(client, ch, acct, owned);

      const h = { ledger, rngLog, notify, track, bumpDaily, acct, owned, accountId, pool };
      result = await fn(ch, client, h);
      await emitIndictmentEffects(client, ch);
      if (ch.alive !== false) {
        await persistCharacter(client, ch);
        await persistKitchen(client, ch, owned);
      }
      await persistAccount(client, accountId, acct);
      if (acct && !acct.npc_flag) {
        const nowMsAct = Date.now();
        const awayGap = computeAwayDays(acct.last_active_at || null, null, nowMsAct);
        const minAwayDays = Number(COMEBACK.QUICK_AWAY_DAYS || 2);
        const returnedMs = acct.comeback_returned_at ? new Date(acct.comeback_returned_at).getTime() : NaN;
        const bankedExpired = Number(acct.comeback_away_days || 0) > 0
          && Number.isFinite(returnedMs)
          && (nowMsAct - returnedMs) >= COMEBACK_RETURN_GRACE_MS;
        if (awayGap >= minAwayDays && !comebackBuffActive(acct, nowMsAct)) {
          await client.query(
            `UPDATE account_persistent
                SET comeback_away_days = GREATEST(COALESCE(comeback_away_days, 0), $2),
                    comeback_returned_at = now(),
                    last_active_at = now()
              WHERE account_id = $1`,
            [accountId, awayGap],
          );
          acct.comeback_away_days = Math.max(Number(acct.comeback_away_days || 0), awayGap);
          acct.comeback_returned_at = new Date(nowMsAct);
        } else if (bankedExpired) {
          await client.query(
            `UPDATE account_persistent
                SET comeback_away_days = 0,
                    comeback_returned_at = NULL,
                    last_active_at = now()
              WHERE account_id = $1`,
            [accountId],
          );
          acct.comeback_away_days = 0;
          acct.comeback_returned_at = null;
        } else {
          await client.query(
            'UPDATE account_persistent SET last_active_at = now() WHERE account_id = $1',
            [accountId],
          );
        }
      }
      await client.query('COMMIT');
    } catch (error: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      throw deadlockToRetry(error);
    } finally {
      client.release();
    }
    if (ch?._syncCrewObjectivesTotal) {
      const syncCrewId = ch._syncCrewObjectivesTotal;
      delete ch._syncCrewObjectivesTotal;
      try {
        await pool.query(
          'UPDATE crews SET objectives_total = GREATEST(objectives_total + 1, (SELECT COUNT(*)::int FROM crew_objectives WHERE crew_id=$1 AND done)) WHERE id=$1',
          [syncCrewId],
        );
      } catch (e: DomainValue) { console.error('crew objectives_total sync (post-commit, non-fatal)', e?.code || e); }
    }
    if (acct?.referred_by && !acct.ref_paid && !acct.agent_flag && acct.referral_same_ip_hold !== true) {
      try { await maybeSparkReferral(pool, accountId); }
      catch (e: DomainValue) { console.error('referral spark (post-commit, non-fatal)', e?.code || e); }
      try { await maybeQualifyReferral(pool, accountId); }
      catch (e: DomainValue) { console.error('referral qualification (post-commit, non-fatal)', e?.code || e); }
      try { await maybeGrandReferral(pool, accountId); }
      catch (e: DomainValue) { console.error('referral tier-2 (post-commit, non-fatal)', e?.code || e); }
    }
    if (Number(ch?.lc_crime || 0) >= 1) {
      try {
        const fb = await startFirstBlood(pool, accountId);
        if (fb) bus.emit(`me:${fb.characterId}`, { type: 'first_blood', payload: fb.payload });
      } catch (e: DomainValue) { console.error('first blood (post-commit, non-fatal)', e?.code || e); }
    }
    if (ch?._leveled && Number(ch._leveled.to) >= CREW.STARTER_LVL && Number(ch._leveled.from) < CREW.STARTER_LVL
        && !acct?.agent_flag && !ch?.is_npc && !ch?.crew_autoinvite_opt_out) {
      try { await offerStarterCrew(pool, accountId); }
      catch (e: DomainValue) { console.error('starter crew offer (post-commit, non-fatal)', e?.code || e); }
    }
    try {
      const cb = await maybeCallback(pool, accountId);
      if (cb) bus.emit(`me:${cb.characterId}`, { type: 'callback', payload: cb.payload });
    } catch (e: DomainValue) { console.error('callback (post-commit, non-fatal)', e?.code || e); }
    let character: DomainValue = null;
    try { character = view(ch, acct, owned); } catch (e: DomainValue) { console.error('view render (post-commit, non-fatal)', e?.code || e); }
    return { character, ...result };
  } catch (e: DomainValue) { throw deadlockToRetry(e); }
}

export async function withCharacterReadLocked(pool: DbPool, accountId: DomainValue, fn: DomainValue, lockHooks: DomainValue = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const prelockState = lockHooks?.beforeCharacterLock
      ? await lockHooks.beforeCharacterLock(client, accountId) : null;
    let r = await client.query('SELECT * FROM characters WHERE account_id=$1 AND alive FOR SHARE', [accountId]);
    if (!r.rows.length) r = await client.query('SELECT * FROM characters WHERE account_id=$1 AND alive FOR SHARE', [accountId]);
    if (!r.rows.length) throw new GameError('no_character', 'Create a character first.');
    const ch = r.rows[0];
    await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR SHARE', [accountId]);
    if (lockHooks?.afterAccountLock) await lockHooks.afterAccountLock(client, accountId, ch, prelockState);
    const result = await fn(ch, readOnlyClient(client));
    await client.query('COMMIT');
    return result;
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    throw deadlockToRetry(e);
  } finally { client.release(); }
}

export async function withCharacterRead(pool: DbPool, accountId: DomainValue, fn: DomainValue) {
  const usePool = typeof pool.query === 'function';
  const client = usePool ? null : await pool.connect();
  const runner = (usePool ? pool : client) as unknown as PoolClientLike;
  try {
    let ch: DomainValue;
    let acct: DomainValue;
    if (usePool) {
      const [r, acctRes] = await Promise.all([
        pool.query('SELECT * FROM characters WHERE account_id = $1 AND alive', [accountId]),
        pool.query('SELECT * FROM account_persistent WHERE account_id = $1', [accountId]),
      ]);
      if (!r.rows.length) throw new GameError('no_character', 'Create a character first.');
      ch = r.rows[0];
      acct = acctRes.rows[0];
    } else {
      const r = await runner.query('SELECT * FROM characters WHERE account_id = $1 AND alive', [accountId]);
      if (!r.rows.length) throw new GameError('no_character', 'Create a character first.');
      ch = r.rows[0];
      acct = (await runner.query('SELECT * FROM account_persistent WHERE account_id = $1', [accountId])).rows[0];
    }
    const owned = await loadOwned(runner, ch);

    const dtBeforeReadMs = Math.max(0, Date.now() - new Date(ch.last_accrued_at).getTime());
    const bankIntransitBefore = Number(ch.bank_intransit || 0);
    const unbondingBefore = Number(acct?.unbonding || 0);
    const indictedBefore = Boolean(ch.indicted_at);
    const exposureBefore = Number(ch.heat_exposure || 0);
    const stashBefore = owned.stash.reduce((sum: number, s: DomainValue) => sum + Number(s.qty || 0), 0);
    accrueInMemory(ch, acct, owned, { preview: true }); // never rolls the Bureau raid — a read rolls nothing
    // Wave 35 (#41): serve pure time-tick regen/decay previews directly from memory during normal
    // 3s agent / 30s browser polling without falling back to a write transaction, while still
    // checkpointing on any material economic/legal transition (including sub-cent bank interest
    // for §10.4 zero-drift ledgering, or federal exposure changes) or after >= 15 min idle.
    const READ_CHECKPOINT_MS = 15 * 60 * 1000;
    const needsPersist = dtBeforeReadMs >= READ_CHECKPOINT_MS
      || (bankIntransitBefore > 0 && Number(ch.bank_intransit || 0) === 0)
      || (unbondingBefore > 0 && Number(acct?.unbonding || 0) === 0)
      || Number(ch._accruedIncome || 0) > 0
      || Number(ch._bankInterest || 0) > 0
      || Number(ch._bankVaultFee || 0) > 0
      || Number(ch._crewSale?.units || 0) > 0
      || (!indictedBefore && Boolean(ch.indicted_at || ch._indicted))
      || Math.abs(Number(ch.heat_exposure || 0) - exposureBefore) >= 1
      || (stashBefore > 0 && Math.min(100, Number(ch.heat || 0)) > 60);
    if (needsPersist) return null; // caller re-runs under the lock to ledger/roll cleanly

    const h = { ledger, rngLog, notify, track, bumpDaily, acct, owned, accountId, readOnly: true };
    const result = await fn(ch, readOnlyClient(runner), h);
    let character: DomainValue = null;
    try { character = view(ch, acct, owned); } catch (e: DomainValue) { console.error('view render (read, non-fatal)', e?.code || e); }
    return { character, ...result };
  } catch (e: DomainValue) { throw deadlockToRetry(e); }
  finally { if (client) client.release(); }
}

const WRITE_HEAD = /^\s*(?:insert|update|delete|truncate|drop|alter|create|grant|revoke|merge|copy)\b/i;
const WRITE_ANY = /\b(?:insert\s+into|update\s+\w+\s+set|delete\s+from|truncate\b|merge\s+into|copy\s+\w+\s+from|\binto\s+\w+\s+from|for\s+update\b|for\s+no\s+key\s+update\b|for\s+(?:key\s+)?share\b|setval\s*\(|nextval\s*\(|pg_advisory_(?:xact_)?lock\s*\()/i;
function readOnlyClient(client: PoolClientLike) {
  const isSingleClient = typeof (client as DomainValue)?.release === 'function';
  return {
    isPgQueryable: true,
    isSingleClient,
    query: (text: DomainValue, params: DomainValue) => {
      const sql = typeof text === 'string' ? text : text?.text || '';
      if (WRITE_HEAD.test(sql) || WRITE_ANY.test(sql)) {
        throw new Error(`read path attempted a write: ${sql.slice(0, 80)}`);
      }
      return client.query(text, params);
    },
  };
}

export async function readCharacter(pool: DbPool, accountId: DomainValue, fn: DomainValue) {
  await settleBleedIfDue(pool, accountId);
  const fast = await withCharacterRead(pool, accountId, fn);
  if (fast !== null) return fast;
  // When accrual/checkpointing is due (e.g. returning player on GET /v1/home), commit the
  // lightweight character settlement FIRST and release the row lock, then run the read-only
  // callback concurrently on the pool without holding locks or issuing SAVEPOINT round-trips.
  if (typeof pool.query === 'function') {
    let snap: { ch: CharacterRecord; acct: DomainValue; owned: DomainValue } | null = null;
    const settled = await withCharacter(pool, accountId, (ch: CharacterRecord, _client: PoolClientLike, h: ActionContext) => {
      snap = { ch, acct: h.acct, owned: h.owned };
      return {};
    }, { allowBleeding: true, keepSleep: true });
    if (snap) {
      const s = snap as { ch: CharacterRecord; acct: DomainValue; owned: DomainValue };
      const h = { ledger, rngLog, notify, track, bumpDaily, acct: s.acct, owned: s.owned, accountId, readOnly: true };
      const result = await fn(s.ch, readOnlyClient(pool as unknown as PoolClientLike), h);
      return { character: settled.character, ...result };
    }
  }
  return withCharacter(pool, accountId, fn, { allowBleeding: true, keepSleep: true });
}

// ═══ THE PERSIST COLUMN LISTS — named columns, never positions ═══════════════════════════════════
export const ACCOUNT_PERSIST_COLUMNS = [
  ['omr'], ['staked', 0], ['rewards', 0], ['prestige'], ['deaths'],
  ['recruits'], ['checkins_lifetime'], ['checkin_day', 0], ['checkin_streak', 0], ['ref_paid'], ['onboard'], ['wallet_address'],
  ['minted', false], ['mint_credits', 0], ['respawn_tokens', 0], ['season_revives_used', 0], ['hitman_rep', 0], ['kills', 0],
  ['unbonding', 0], ['unbond_at', null], ['rat', false],
];
export const CHARACTER_PERSIST_COLUMNS = [
  ['respect'], ['energy'], ['nerve'], ['health'], ['cash'], ['bank'],
  ['muscle'], ['cunning'], ['speed'], ['jail_until'], ['loc'], ['streak'], ['checkin_day'],
  ['lc_crime'], ['ammo'], ['cb'], ['heat'], ['trade_rep'], ['gta_at'], ['path'],
  ['gun'], ['vest'], ['shoot_cd_until'], ['busts'], ['hosp_until'],
  ['lab'], ['crew'], ['heist_at'], ['title'],
  ['racket_credit_ms'], ['season_kills', 0], ['npchit_at'], ['safe_until'],
  ['guard_price'], ['guarded_by'], ['guarded_until'], ['bank_credit_ms'], ['last_accrued_at'],
  ['bank_intransit', 0], ['bank_intransit_at'], ['fade_limit', null], ['wash_used', 0], ['wash_at', null], ['respec_at', null],
  ['crew_paid_at', null], ['heat_exposure', 0], ['indicted_at', null], ['retainer_until', null], ['jury_bought', false], ['witpro_until', null],
  ['world_raid_at', null], ['pen_safe_until', null], ['hole_until', null], ['welsher', false], ['wanted_until', null],
  ['rwa_used', 0], ['rwa_at', null], ['envelope_until', null], ['wire_until', null], ['poker_limit', null],
  ['safehouse_used', 0], ['safehouse_at', null], ['refill_used', 0], ['refill_at', null], ['family_raid_at', null],
  ['shipment', 0], ['crew_sale_credit_ms', 0],
  ['rank_lap_until', null], ['rested_at', null], ['rested_respect', 0],
  ['sleep_until', null], ['sleep_used_day', 0],
];
export const ESTATE_ACCOUNT_FIELDS = [
  'prestige', 'deaths', 'omr', 'staked', 'unbonding', 'unbond_at', 'rewards', 'checkin_day', 'checkin_streak',
];

const setClauseOf = (cols: DomainValue) => cols.map(([c]: DomainValue, i: DomainValue) => `${c}=$${i + 2}`).join(', ');
const accountSetClauseOf = (cols: DomainValue) => {
  const at = (name: DomainValue) => cols.findIndex(([c]: DomainValue) => c === name) + 2;
  const dayAt = at('checkin_day');
  return cols.map(([c]: DomainValue, i: DomainValue) => {
    const p = `$${i + 2}`;
    if (c === 'checkins_lifetime') return `${c}=GREATEST(${c},${p})`;
    if (c === 'checkin_day') return `${c}=GREATEST(${c},${p})`;
    if (c === 'checkin_streak' && dayAt >= 2)
      return `${c}=CASE WHEN $${dayAt}>checkin_day THEN ${p} WHEN $${dayAt}=checkin_day THEN GREATEST(${c},${p}) ELSE ${c} END`;
    return `${c}=${p}`;
  }).join(', ');
};
const valuesOf = (cols: DomainValue, row: DomainValue) => cols.map(([c, d]: DomainValue) => (d === undefined ? row[c] : (row[c] ?? d)));
const ACCOUNT_SET = accountSetClauseOf(ACCOUNT_PERSIST_COLUMNS);
const CHARACTER_SET = setClauseOf(CHARACTER_PERSIST_COLUMNS);

export async function persistAccount(client: PoolClientLike, accountId: DomainValue, a: DomainValue) {
  const nextSnap = accountSnapshotOf(a);
  if (a && typeof a === 'object' && accountSnapshots.get(a) === nextSnap) return;
  await client.query(`UPDATE account_persistent SET ${ACCOUNT_SET} WHERE account_id=$1`,
    [accountId, ...valuesOf(ACCOUNT_PERSIST_COLUMNS, a)]);
  if (a && typeof a === 'object') accountSnapshots.set(a, nextSnap);
}

export async function persistAccountFields(client: PoolClientLike, accountId: DomainValue, a: DomainValue, fields: DomainValue) {
  const cols = fields.map((f: DomainValue) => {
    const entry = ACCOUNT_PERSIST_COLUMNS.find(([c]: DomainValue) => c === f);
    if (!entry) throw new Error(`persistAccountFields: ${f} is not an account persist column`);
    return entry;
  });
  if (!cols.length) return;
  const set = accountSetClauseOf(cols);
  await client.query(`UPDATE account_persistent SET ${set} WHERE account_id=$1`,
    [accountId, ...valuesOf(cols, a)]);
}

export async function withTwoCharacters(pool: DbPool, accountId: DomainValue, targetCharacterId: DomainValue, fn: DomainValue, { meet = true, requireKnown = false, allowBleeding = false, allowTargetBleeding = allowBleeding, beforeCharacterLock = null }: DomainValue = {}) {
  await settleBleedIfDue(pool, accountId);
  await settleIfDue(pool, accountId);
  const tgt = await pool.query('SELECT account_id FROM characters WHERE id = $1 AND alive', [targetCharacterId]);
  if (tgt.rows.length && tgt.rows[0].account_id !== accountId) {
    await settleBleedIfDue(pool, tgt.rows[0].account_id);
    await settleIfDue(pool, tgt.rows[0].account_id);
  }
  try {
    let ch: DomainValue, acct: DomainValue, owned: DomainValue, result: DomainValue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const mine = await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [accountId]);
      if (!mine.rows.length) throw new GameError('no_character', 'Create a character first.');
      const myId = mine.rows[0].id;
      if (myId === targetCharacterId) throw new GameError('self', 'Not on yourself.');

      let extraCharIds: string[] = [];
      let extraAccountIds: string[] = [];
      if (typeof beforeCharacterLock === 'function') {
        const pre = await beforeCharacterLock(client, myId, targetCharacterId);
        if (Array.isArray(pre)) {
          extraCharIds = pre.filter(Boolean).map(String);
        } else if (pre && typeof pre === 'object') {
          if (Array.isArray(pre.extraCharIds)) extraCharIds = pre.extraCharIds.filter(Boolean).map(String);
          if (Array.isArray(pre.extraAccountIds)) extraAccountIds = pre.extraAccountIds.filter(Boolean).map(String);
        }
      }
      const extraCharSet = new Set(extraCharIds);
      const charLockIds = [...new Set([myId, targetCharacterId, ...extraCharIds].map(String))].sort();
      const lockedChars = (await client.query(
        'SELECT * FROM characters WHERE id = ANY($1::text[]) AND alive ORDER BY id FOR UPDATE',
        [charLockIds],
      )).rows;
      ch = lockedChars.find((row: DomainValue) => row.id === myId);
      const victim = lockedChars.find((row: DomainValue) => row.id === targetCharacterId);
      if (!ch) throw new GameError('no_character', 'Create a character first.');
      if (!victim) throw new GameError('no_target', "They're gone — nobody by that name on the streets.");
      if (!allowBleeding) {
        await assertNotBleeding(client, ch.id);
      }
      if (!allowTargetBleeding && !allowTargetBleedingAls.getStore()) {
        await assertNotBleeding(client, victim.id, "They're bleeding out — wait until the street settles.");
      }
      if (!allowBleeding && ch.sleep_until && new Date(ch.sleep_until).getTime() > Date.now()) {
        ch.sleep_until = null;
      }
      if (requireKnown && (victim.loc !== ch.loc || !meet)) await requireKnownPlayer(client, ch, victim.id);

      const lockAcct = async (accId: DomainValue) =>
        (await client.query('SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE', [accId])).rows[0];
      const acctLockIds = [
        ...new Set([
          ch.account_id,
          victim.account_id,
          ...extraAccountIds,
          ...lockedChars
            .filter((row) => extraCharSet.has(String(row.id)))
            .map((row) => row.account_id),
        ].filter(Boolean).map(String)),
      ].sort();
      const accts: Record<string, Awaited<ReturnType<typeof lockAcct>>> = {};
      for (const accId of acctLockIds) {
        const row = await lockAcct(accId);
        if (row !== undefined) accts[accId] = row;
      }
      acct = accts[ch.account_id];
      const victimAcct = accts[victim.account_id];

      owned = await loadOwned(client, ch);
      const victimOwned = await loadOwned(client, victim);
      await accrueAndLedger(client, ch, acct, owned);
      await accrueAndLedger(client, victim, victimAcct, victimOwned);

      const h = { ledger, rngLog, notify, track, bumpDaily, acct, owned, accountId,
                  victimAcct, victimOwned, actorCh: ch };
      result = await fn(ch, victim, client, h);

      if (meet) {
        await recordMeeting(client, ch.account_id, victim.account_id);
        const nowMeetMs = Date.now();
        const location = ch.loc === victim.loc
          && !jailed(ch) && !jailed(victim)
          && !hospitalized(ch) && !hospitalized(victim)
          && !safeHoused(ch) && !safeHoused(victim)
          && !witproActive(ch) && !witproActive(victim)
          && !(victim.sleep_until && new Date(victim.sleep_until).getTime() > nowMeetMs)
          && !(ch.sleep_until && new Date(ch.sleep_until).getTime() > nowMeetMs);
        await recordPlayerIntel(client, ch.account_id, victim, { location });
        await recordPlayerIntel(client, victim.account_id, ch, { location });
      }

      await persistCharacter(client, ch);
      await persistKitchen(client, ch, owned);
      if (victim.alive !== false) {
        await persistCharacter(client, victim);
        await persistKitchen(client, victim, victimOwned);
      }
      const persistAcctIds = [...new Set([ch.account_id, victim.account_id].filter(Boolean).map(String))].sort();
      for (const accId of persistAcctIds) {
        if (accts[accId] !== undefined) await persistAccount(client, accId, accts[accId]);
      }
      await client.query('COMMIT');
    } catch (error: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      throw deadlockToRetry(error);
    } finally {
      client.release();
    }
    if (ch?._syncCrewObjectivesTotal) {
      const syncCrewId = ch._syncCrewObjectivesTotal;
      delete ch._syncCrewObjectivesTotal;
      try {
        await pool.query(
          'UPDATE crews SET objectives_total = GREATEST(objectives_total + 1, (SELECT COUNT(*)::int FROM crew_objectives WHERE crew_id=$1 AND done)) WHERE id=$1',
          [syncCrewId],
        );
      } catch (e: DomainValue) { console.error('crew objectives_total sync (post-commit, non-fatal)', e?.code || e); }
    }
    if (acct?.referred_by && !acct.ref_paid && !acct.agent_flag && acct.referral_same_ip_hold !== true) {
      try { await maybeSparkReferral(pool, accountId); } catch (e: DomainValue) { console.error('referral spark (post-commit, non-fatal)', e?.code || e); }
      try { await maybeQualifyReferral(pool, accountId); } catch (e: DomainValue) { console.error('referral qualification (post-commit, non-fatal)', e?.code || e); }
      try { await maybeGrandReferral(pool, accountId); } catch (e: DomainValue) { console.error('referral tier-2 (post-commit, non-fatal)', e?.code || e); }
    }
    if (Number(ch?.lc_crime || 0) >= 1) {
      try {
        const fb = await startFirstBlood(pool, accountId);
        if (fb) bus.emit(`me:${fb.characterId}`, { type: 'first_blood', payload: fb.payload });
      } catch (e: DomainValue) { console.error('first blood (post-commit, non-fatal)', e?.code || e); }
    }
    if (ch?._leveled && Number(ch._leveled.to) >= CREW.STARTER_LVL && Number(ch._leveled.from) < CREW.STARTER_LVL
        && !acct?.agent_flag && !ch?.is_npc && !ch?.crew_autoinvite_opt_out) {
      try { await offerStarterCrew(pool, accountId); }
      catch (e: DomainValue) { console.error('starter crew offer (post-commit, non-fatal)', e?.code || e); }
    }
    try {
      const cb = await maybeCallback(pool, accountId);
      if (cb) bus.emit(`me:${cb.characterId}`, { type: 'callback', payload: cb.payload });
    } catch (e: DomainValue) { console.error('callback (post-commit, non-fatal)', e?.code || e); }
    let character: DomainValue = null;
    try { character = view(ch, acct, owned); } catch (e: DomainValue) { console.error('view render (post-commit, non-fatal)', e?.code || e); }
    return { character, ...result };
  } catch (e: DomainValue) { throw deadlockToRetry(e); }
}

export async function persistCharacter(client: PoolClientLike, ch: DomainValue) {
  await recordDeedBenefitEligibility(client, ch);
  await client.query(`UPDATE characters SET ${CHARACTER_SET} WHERE id=$1`,
    [ch.id, ...valuesOf(CHARACTER_PERSIST_COLUMNS, ch)]);
}

const COACH_RULES = [
  (s: DomainValue) => s.future(s.ch.jail_until) && ['You\'re in lockup', 'Wait out your sentence or work the Pen. You can bribe the guard and work the yard while watching your back.', 'pen'],
  (s: DomainValue) => s.future(s.ch.hosp_until) && ['Under the Doc\'s care', 'Rivals cannot jump or shoot you while you heal. You can still work jobs and run your rackets, though fighting is unavailable.', 'streets'],
  (s: DomainValue) => Number(s.ch.health) < 30 && ['You\'re bleeding out', 'Heal up before someone finishes the job (the Heal button, top-left).', 'streets'],
  (s: DomainValue) => s.future(s.ch.wanted_until) && ['There\'s a price on you', 'You are wanted. Even your family can hunt you, and NPC gunmen are after you. Settle at the Shylock or lie low.', 'loans'],
  (s: DomainValue) => s.ch.indicted_at && ['The Bureau indicted you', 'A RICO case has been filed and the grace period is running out. Take a plea, buy the jury, or demand a trial in The Law.', 'law'],
  (s: DomainValue) => s.ch.welsher && ['Your name is mud', 'You defaulted on a debt and lenders will not lend to you. Settle it at the Shylock to borrow again.', 'loans'],
  (s: DomainValue) => s.vendetta && ['Blood is owed', `${s.vendetta.sworn ? `${s.vendetta.sworn} was killed` : 'Your blood was spilled'}${s.vendetta.target_name ? `; ${s.vendetta.target_name} is still on the streets` : ''}. Your bloodline swore a vendetta. A revenge kill before it expires pays double feared reputation. Naming a gun on the target waives the minimum directed bounty. Go to Wet Work before the vendetta lapses.`, 'pvp'],
  (s: DomainValue) => Number(s.ch.generation) > 1 && s.lvl < 3 && ['You rise again', `Generation ${s.ch.generation}. ${s.kept.length ? `Your account kept ${s.kept.join(', ')}` : 'Your account, name, and ledger carried over'}. Your new character starts at level 1. Pull jobs to rebuild while your account holdings keep working for you.`, 'start'],
  (s: DomainValue) => Number(s.ch.aha_stage) === 1 && ['Settle your first score', `${s.ch.aha_rival_name || 'Somebody'} has been talking you down on the street. Find them on the Wet Work roster and press JUMP to settle it.`, 'pvp'],
  (s: DomainValue) => s.rivals > 0 && [`${s.rivals > 1 ? `${s.rivals} people` : 'Someone'} moved on you`, `You were robbed, jumped, or hit in the last two days and have not answered ${s.rivals > 1 ? 'them' : 'it'}. Open YOUR RIVALS in Wet Work to see who attacked you. Hitting back pays honor. This reminder clears when you settle with each rival.`, 'pvp'],
  (s: DomainValue) => Number(s.ch.lc_crime || 0) < 1 && ['Pull your first job', 'Open the Streets, pick a crime, and press DO IT to earn cash, respect, and your guaranteed rookie crate + Hip Flask.', 'streets'],
  (s: DomainValue) => s.lvl < 5 && Number(s.ch.lc_crime || 0) >= 1 && !s.onboard.ob_crime && ['Claim your first-job reward', 'Your first job is done. Collect its cash and energy reward on Start Here before taking another job.', 'start'],
  (s: DomainValue) => s.lvl < 5 && Number(s.ch.lc_crime || 0) >= 1 && s.heistReady && ['Pull the Daily Score', 'Zero nerve, instant payday and big respect — pull The Daily Score on the Streets to surge toward level 5.', 'streets'],
  (s: DomainValue) => s.lvl >= 2 && s.lvl < 5 && s.readyEarlyMission && ['Take your family mission', `${s.readyEarlyMission.name} is ready on Start Here — pays $${Number(s.readyEarlyMission.reward?.cash || 0).toLocaleString()} + big respect${s.readyEarlyMission.id === 'm1' ? ' + your starter pistol' : ''}.`, 'start'],
  (s: DomainValue) => s.lvl >= 4 && s.lvl < 5 && !s.treeDone && s.skillPts >= 1 && s.skillCount === 0 && ['Spend your first skill point', 'You unlocked your first skill point at level 4. Pick Bruiser, Fast Talker, or Pack Mule right on Streets or The Life ▸ Skills.', 'life'],
  (s: DomainValue) => s.lvl >= 2 && s.lvl < 5 && !s.ch.gta_at && !s.onboard.ob_boost && Number(s.ch.energy) >= 10 && ['Boost your first car', 'Uses energy, not nerve — steal your first ride in The Garage to unlock your First Week boost reward.', 'garage'],
  (s: DomainValue) => s.lvl < 5 && Number(s.ch.nerve) < 2 && ['Out of nerve', 'Street jobs cost nerve, which refills every minute. Zero-nerve moves open right now: run today’s Daily Caper on Start Here, pop Rookie Second Wind, boost a car in the Garage (uses Energy), or train at the gym.', 'start'],
  (s: DomainValue) => s.lvl < 5 && ['Get to level 5', `You need ${Math.max(0, PACING.LEVEL_DIVISOR * 16 - Number(s.ch.respect))} more respect to reach level 5 and swear into your Path for free. Chain clean jobs for Hot Hand streaks, grab Corner envelopes (+15 rep), or pull Daily Work.`, 'streets'],
  (s: DomainValue) => s.lvl >= 5 && !s.ch.path && ['You\'ve made rank', 'Choose one of six Paths for free on the Streets — includes starter gear and a 30-minute debut overdrive.', 'streets'],
  (s: DomainValue) => !s.owned.gangId && s.lvl >= 3 && s.lvl <= M3.COACH_FAMILY_BAND_LVL && ['Find a family', 'Join a family or start your own for shared turf, tribute, wars, and backup.', 'family'],
  (s: DomainValue) => s.obGameplayPending && [`Finish your First Week (${s.obGameplayDone}/${s.obGameplayTotal})`, 'Complete the First Week checklist and claim your cash rewards on Start Here.', 'start'],
  (s: DomainValue) => !s.hasEarner && s.lvl >= 3 && ['Money while you sleep', 'Buy a low-cost racket in The Empire to earn income while you are offline. Kitchens and fronts unlock later.', 'empire'],
  (s: DomainValue) => s.lvl >= 4 && !s.treeDone && s.skillPts >= 1 && (s.skillCount === 0 || s.skillPts >= 5) && ['You\'ve earned skill points', `You have ${s.skillPts} unspent point${s.skillPts === 1 ? '' : 's'}. Open The Life ▸ Skills and press LEARN on a tier-1 skill. Bruiser helps you hit harder, Fast Talker lowers the cost of laying low, and Pack Mule gives you a bigger trunk. Each costs 1 point.`, 'life'],
  (s: DomainValue) => s.lvl >= 6 && !(s.owned.guns || []).length && ['Get strapped', 'Open The Garage ▸ Armory, buy a pistol, and press CARRY. A gun helps in jumps, hits, and fights with rivals.', 'garage'],
  (s: DomainValue) => s.lvl >= 7 && !Number(s.owned.mastery?.commerce || 0) && ['Learn the trade winds', 'Buy low-priced goods on Streets ▸ Trade Goods and take them to a district that pays more. Check The City ▸ Trade Winds for price differences. This trade leads into convoys and the Black Market.', 'streets'],
  (s: DomainValue) => !s.ch.lab && s.lvl >= 8 && !(s.owned.businesses || []).length && ['Cook up real money', 'Set up a Kitchen to cook and sell product. The drug trade is the most involved earning business in the game.', 'kitchen'],
  (s: DomainValue) => s.lvl >= 9 && !Number(s.acct.heists_pulled || 0) && s.inSocialBand(9) && ['Pull a crew score', 'Open Big Scores ▸ Crew Heists to plan a job or join one on the open board. The payout covers the whole crew and exceeds what you can earn on a solo job.', 'scores'],
  (s: DomainValue) => s.lvl >= 10 && !Number(s.owned.mastery?.gambling || 0) && ['A night at the Den', 'The Den at the Neon Mile has craps, blackjack, and the numbers. Bring a stake of at least $1,000.', 'den'],
  (s: DomainValue) => s.lvl >= 12 && !(s.owned.fighters || []).length && !Number(s.acct.boxing_wins || 0) && ['Get into the fight game', 'The Fights: sign a contender, train them up, stake them against other managers\' fighters. The crowd bets your main events.', 'boxing'],
  (s: DomainValue) => s.lvl >= 14 && !Number(s.acct.race_wins || 0) && !Number(s.owned.mastery?.wheels || 0) && ['Run the streets', 'Tune a car from your garage and enter the PvE circuit in Street Races. You pay an entry fee and collect a purse if you win.', 'races'],
  (s: DomainValue) => s.freeMintOffer && ['Earn a mint credit', `Complete "${s.freeMintMission.name}" to earn a mint credit. Use it on Going Legit ▸ Extraction to mint your character without paying ETH. You can also pay ETH to mint.`, 'start'],
  (s: DomainValue) => Number(s.acct.mint_credits || 0) > 0 && !s.acct.minted && ['Spend your mint credit', 'You have a mint credit. Use it on Going Legit ▸ Extraction to mint your character at no cost.', 'portfolio'],
  (s: DomainValue) => s.lvl >= 12 && !(s.owned.businesses || []).length && ['Open your first front', `Open The Empire ▸ The Catalog and press BUY on the ${s.starterFront ? `${s.starterFront.name} ($${s.starterFront.tiers?.[0]?.cost?.toLocaleString?.() || '65,000'}, L12+) or ` : ''}${s.firstFront?.name || 'Laundromat'} ($${s.firstFront?.tiers?.[0]?.cost?.toLocaleString?.() || '250,000'}). It earns cash around the clock. Come back daily to COLLECT and pay the pad, its upkeep cost, to keep it earning.`, 'empire'],
  (s: DomainValue) => s.lvl >= 15 && !Number(s.acct.staked || 0) && Number(s.acct.omr || 0) >= (MADE_LADDER.RUNGS[0]?.min || 10) && ['Put your $OMR to work', `Stake ${MADE_LADDER.RUNGS[0]?.min || 10} $OMR on Going Legit ▸ THE LADDER to reach the first rung. Staking expands your trunk, tanks, and garage. If you die, staked balances are looted at the committed rate rather than the idle rate.`, 'portfolio'],
  (s: DomainValue) => s.lvl >= 16 && !Number(s.acct.smuggled || 0) && ['Take it to the water', 'Buy a boat at The Port and bring contraband in from offshore. Margins are better than on the streets, but the Coast Guard can catch you.', 'port'],
  (s: DomainValue) => s.lvl >= 18 && !Number(s.acct.intel_ops || 0) && Number(s.acct.omr || 0) >= WIRE.TAP_OMR && ['Work the wires', 'Spend $OMR on a tap in The Wire to learn a rival\'s heat, wealth band, and whether they are hunting you.', 'wire'],
  (s: DomainValue) => s.lvl >= 22 && !Number(s.owned.mastery?.wetwork || 0) && s.inSocialBand(22) && ['Blood on the ledger', 'Wet Work has paid hit contracts. Start on the Dueling Circuit by challenging a listed duelist for their stake.', 'pvp'],
  (s: DomainValue) => s.lvl >= 24 && !Number(s.acct.freight_delivered || 0) && ['Put a truck on the road', 'Open Big Scores ▸ Convoys to load trade goods and send a shipment across the map. Convoys carry more than your trunk. Hire guards to defend against bandits, then collect at the destination to start the Teamster legend.', 'scores'],
  (s: DomainValue) => s.lvl >= 25 && !Number(s.acct.racer_wins || 0) && Number(s.ch.cash) + Number(s.ch.bank) >= STABLE.KINDS.dog.cost && ['Own the animals', `Buy a ${STABLE.KINDS.dog.name} at The Stable for $${STABLE.KINDS.dog.cost.toLocaleString()}. Train it and enter races to earn a purse. You can also enter the daily card, where the city bets on your racer.`, 'stable'],
  (s: DomainValue) => s.lvl >= 26 && !isMade(s.acct) && Number(s.acct.omr || 0) >= MADE.OMR && ['You can afford your dues', `You have enough for the ${MADE.OMR} $OMR monthly dues on Going Legit ▸ THE MADE MAN. Membership brings a badge, upper-compound access, the right to open a club, a seat in the high-stakes room, and fronts that pay their own upkeep.`, 'portfolio'],
  (s: DomainValue) => s.lvl >= 26 && !s.owned.speakeasy && isMade(s.acct) && Number(s.ch.cash) + Number(s.ch.bank) >= SPEAKEASY.OPEN_COST && ['Open a club of your own', `As a made man, you can pay $${SPEAKEASY.OPEN_COST.toLocaleString()} at The Speakeasy to open a nightclub in a free district. The bar earns around the clock and patrons add to your prestige. Check the nightlife board to see how your club ranks.`, 'speakeasy'],
  (s: DomainValue) => s.lvl >= 28 && !Number(s.acct.monument_built || 0) && ['Put your name on the skyline', 'Contribute cash to the monument on The City. Your contribution is recorded on the plaque and stays there across generations. The whole city can help build it.', 'city'],
  (s: DomainValue) => s.lvl >= 30 && !s.owned.estate && Number(s.acct.omr || 0) >= (ESTATE.TIERS[0]?.omr || 40) && ['Buy the compound', `Pay ${ESTATE.TIERS[0]?.omr || 40} $OMR at The Estate for the ${ESTATE.TIERS[0]?.name || 'Safe House'}. The compound stays with your account after death and displays your trophies. The Auction Block sells unique pieces each week.`, 'estate'],
  (s: DomainValue) => s.cold.length > 0 && [`${s.cold.length === 1 ? 'A front has' : `${s.cold.length} fronts have`} gone cold`, `${s.cold.length === 1 ? `Your ${s.cold[0].name} earns` : 'They earn'} nothing until you pay the upkeep, which keeps accruing. Pay the pad in The Empire or close ${s.cold.length === 1 ? 'the front' : 'the fronts'} to stop the cost.`, 'empire'],
  (s: DomainValue) => !s.ch.indicted_at && rapStageOf(s.ch.heat_exposure, null) === 'investigation' && ['The Bureau is building a case', 'Your exposure is rising toward an indictment. Open The Law to pay a bribe or retain a lawyer, or keep a low profile until the case cools. Costs rise sharply after a case is filed.', 'law'],
  (s: DomainValue) => s.missionReady && s.lvl >= 2 && ['A job came in from the family', 'A story mission is off cooldown. These missions pay the most respect in the game, so take the job to gain levels quickly.', 'start'],
  (s: DomainValue) => s.dailyReady && [`${s.dailyJob.name}: ready to collect`, 'This contract is ready to collect. Collect it on the Daily Work card before the day rolls over.', 'streets'],
  (s: DomainValue) => s.unequippedHotGear && ['Equip your Hot Gear', 'You have an open Hot Slot and Hot Gear cooling in your stash. Equip it on Streets before the clock runs down.', 'streets'],
  (s: DomainValue) => s.pityNearFull && ['Tip-Off Gauge is almost full', `You are at ${s.hotLootPity}/${HOT_LOOT_CONFIG.PITY_MAX} on your Tip-Off Gauge — your next Go Loud win guarantees a Hot Loot drop.`, 'streets'],
  (s: DomainValue) => s.unusedHotBurner && ['Activate a Hot Burner', 'You are carrying an unused timed or Crew Burner from Go Loud. Pop it on Streets before a run to boost odds or buff your crew.', 'streets'],
  (s: DomainValue) => s.dailyJob && s.dailyGuide && [s.dailyJob.name, s.dailyGuide.how, s.dailyGuide.tab],
  (s: DomainValue) => s.work.hustleStep !== 3 && [s.work.hustleStep === null ? "Tonight's hustle is waiting" : 'Your hustle is half-finished', 'Visit three stops in three districts for a payout based on your level. The hustle resets at the end of the day, including unfinished runs.', 'streets'],
  (s: DomainValue) => (s.work.cornerOpen || []).length > 0 && ['The corner has an envelope for you', 'You have an unfinished corner job. Complete it and collect. Corner jobs are the only daily work that pays respect as well as cash.', 'streets'],
  (s: DomainValue) => s.work.clue && [`You're carrying a clue scroll (step ${s.work.clue.step} of ${s.work.clue.steps})`, 'Follow the clue trail to collect the casket at the end. You pay no fee to follow it; you just need to travel.', 'streets'],
  (s: DomainValue) => (s.work.drillsTaken || 0) < 2 && s.lvl >= 3 && ['The trainers have work for you', 'Each fixture sets a daily job. Complete one to earn free discipline XP and raise your caps.', 'life'],
  (s: DomainValue) => s.nearMastery && [`One level off a ${s.nearMastery.t.name} perk`, `Keep working ${s.nearMastery.t.name} to reach L${s.nearMastery.at} and gain ${MASTERY.PERKS[s.nearMastery.t.id]?.what || 'a lasting bonus'}. The Trades board on The Life tab shows your progress in each track.`, 'life'],
  (s: DomainValue) => s.flashpointReady && ['Collect your Flashpoint surge cut', 'You worked the active District Flashpoint block. Claim your surge cash and Inside Tip on Streets before the window rotates.', 'streets'],
  (s: DomainValue) => Number(s.ch.cash) > CONSTANTS.COACH_BANK_NUDGE && Number(s.ch.cash) > Number(s.ch.bank) && ['You\'re carrying too much', 'Deposit your pocket cash at the bank to protect it from a jump.', 'streets'],
  (s: DomainValue) => Number(s.ch.energy) >= s.maxEnergy * 0.75 && ['Full tank', 'You have plenty of energy to spend at the gym, boosting cars, or on heist crews, cartel raids, convoy ambushes, and shakedowns. Crimes spend nerve instead.', 'streets'],
  (s: DomainValue) => s.lvl > 9 + M3.COACH_SOCIAL_BAND_LVLS && !Number(s.acct.heists_pulled || 0) && ['Find a crew', 'Open Big Scores ▸ Crew Heists to plan or join your first crew score. It needs at least two players and pays more than a solo job.', 'scores'],
  (s: DomainValue) => s.lvl > 22 + M3.COACH_SOCIAL_BAND_LVLS && !Number(s.owned.mastery?.wetwork || 0) && ['No blood on your ledger', 'You have yet to take a contract. Start in Wet Work on the Dueling Circuit when a rival is listed.', 'pvp'],
  (s: DomainValue) => !s.owned.gangId && s.lvl >= 3 && ['Still running solo', 'A family gives you access to shared turf, tribute, wars, and backup. You can also keep playing solo.', 'family'],
  (s: DomainValue) => s.roadMilestoneReady && [`Claim Road to 30 reward (L${s.roadMilestoneReady.level})`, `${s.roadMilestoneReady.title} is unlocked — ${s.roadMilestoneReady.rewardLabel}. Open Hot Loot & Milestones on Streets to claim it.`, 'streets'],
  (s: DomainValue) => !s.ch.will_business_kind && (s.lvl >= 6 || Number(s.ch.cash) + Number(s.ch.bank) >= 25000 || (s.owned.businesses || []).length > 0) && ['Seal your Underworld Will', 'Seal a Bloodline Trust (30% bank shielded up to $250k) or name an owned front in your Will on My Profile or Streets so your heir starts ahead.', 'profile'],
  (s: DomainValue) => !s.ch.getaway_car_id && s.lvl >= 8 && (s.owned.cars || []).some((c: DomainValue) => !c.listed && !c.pledged && Number(c.dmg || 0) < 90) && ['Stage a getaway car', 'Assign a clean garage car as your staged getaway car in The Garage to boost street crime odds and cut bust time.', 'garage'],
  (s: { lvl: number; hasDistrictStory: boolean }) => s.lvl >= 10 && !s.hasDistrictStory && ['Work a district case file', 'District story arcs unlock at Level 10 — meet a local contact in Fieldwork to earn durable district favor and a permanent keepsake.', 'fieldwork'],
];

const parseOnboard = (raw: DomainValue) => {
  if (typeof raw !== 'string') return raw || {};
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
};

function coachLadder(ch: CharacterRecord, acct: AccountPersistentRecord, owned: OwnedState) {
  const lvl = levelOf(Number(ch.respect));
  const now = Date.now();
  const future = (t: DomainValue) => Boolean(t && new Date(t).getTime() > now);
  const inSocialBand = (from: DomainValue) => !M3.COACH_SOCIAL_BAND_LVLS || lvl <= from + M3.COACH_SOCIAL_BAND_LVLS;
  const maxEnergy = energyCapOf(lvl, assetEnergyCap(owned.assets || []), owned.disciplines, ladderFx(acct, 'energy')) + estateBonusesFromOwned(owned).energyCapBonus;
  const onboard = parseOnboard(acct.onboard);
  const obGameplay = ONBOARD_TASKS.filter((t: DomainValue) => !t.social && t.id !== 'ob_wallet' && t.id !== 'ob_family');
  const obGameplayDone = obGameplay.filter((t: DomainValue) => onboard[t.id]).length;
  const skillSet = owned.skills instanceof Set ? owned.skills : new Set(owned.skills || []);
  const skillSpent = [...skillSet].reduce((a: DomainValue, id: DomainValue) => a + (skillOf(id)?.cost || 0), 0);
  const skillPts = Math.min(20, Math.floor(lvl / SKILLS.LVL_PER_POINT))
    + Math.min(SKILLS.PRESTIGE_POINT_MAX, Math.floor(Number(acct.prestige || 0) / SKILLS.PRESTIGE_PER_POINT))
    - skillSpent;
  const equippedGear = Array.isArray(owned.equippedGear) ? owned.equippedGear : activeGearOf(owned.gear || [], ch.gear_loadout, 3);
  const freeMintMission = MISSIONS.find((m: DomainValue) => Number(m.reward?.mintCredit) > 0);
  const freeMintReady = Boolean(freeMintMission
    && effStat(ch.cunning, 'cunning', owned.assets || [], equippedGear) >= (freeMintMission.req?.cunning || 0)
    && (GUNS.find((g: DomainValue) => g.id === ch.gun)?.fp || 0) >= (freeMintMission.req?.fp || 0));
  const work = owned.work || {};
  const dailyJobs = dailyLiveFor(work.dailyClaimedIds || [], {
    board: work.dailyBoard,
    lvl,
    gangId: owned.gangId,
    hasLab: !!ch.lab,
    accountId: ch.account_id,
  });
  const dailyJob = dailyJobs.find((j: DomainValue) => Number(work.dailyCounters?.[j.k] || 0) >= j.n) || dailyJobs[0];
  const state = {
    ch, acct, owned, lvl, future, inSocialBand, maxEnergy, onboard,
    vendetta: (owned.vendettas || [])[0] || null,
    kept: [
      Number(acct.staked || 0) > 0 ? `${Math.floor(Number(acct.staked))} $OMR staked` : null,
      Number(acct.omr || 0) > 0 ? `${Math.floor(Number(acct.omr))} $OMR liquid` : null,
      owned.estate ? 'the compound' : null,
      Number(acct.prestige || 0) > 0 ? `prestige ${acct.prestige}` : null,
    ].filter(Boolean),
    rivals: owned.recentRivals || 0,
    obGameplayPending: obGameplay.some((t: DomainValue) => !onboard[t.id]),
    obGameplayDone,
    obGameplayTotal: obGameplay.length,
    hasEarner: Boolean(ch.lab || (owned.businesses || []).length || (owned.rackets || []).length
      || (owned.assets || []).length || (owned.fighters || []).length || owned.speakeasy),
    treeDone: skillSet.size >= SKILLS.TREE.length,
    skillPts,
    skillCount: skillSet.size,
    freeMintMission,
    freeMintOffer: Boolean(freeMintMission && lvl >= (freeMintMission.req?.lvl || 14) && !acct.minted
      && !Number(acct.mint_credits || 0) && (freeMintReady || inSocialBand(freeMintMission.req?.lvl || 14))),
    starterFront: BUSINESSES.find((b: DomainValue) => b.kind === 'newsstand'),
    firstFront: BUSINESSES.find((b: DomainValue) => b.kind === 'laundromat'),
    cold: (owned.businesses || []).filter((b: DomainValue) => b.cold),
    heistReady: (!ch.heist_at ? 0 : ch.solo_heist_at ? coolLeft(ch.solo_heist_at, now) : ch.crew_heist_at ? 0 : coolLeft(ch.heist_at, now)) === 0,
    missionReady: coolLeft(ch.mission_at, now) === 0,
    readyEarlyMission: (() => {
      if (coolLeft(ch.mission_at, now) > 0) return null;
      const doneSet = owned.missionsDone instanceof Set ? owned.missionsDone : new Set(owned.missionsDone || []);
      const gunFp = GUNS.find((g: DomainValue) => g.id === ch.gun)?.fp || 0;
      const have = (k: DomainValue) =>
        k === 'lvl' ? lvl : k === 'fp' ? gunFp : k === 'trade' ? Number(ch.trade_rep || 0)
        : effStat(ch[k], k, owned.assets || [], equippedGear);
      return MISSIONS.find((m: DomainValue) =>
        FIRST_SESSION_GRACE.INITIATION_MISSION_IDS.includes(m.id)
        && !doneSet.has(m.id)
        && Object.entries(m.req || {}).every(([k, need]: DomainValue) => have(k) >= Number(need)),
      ) || null;
    })(),
    work,
    dailyJob,
    dailyReady: Boolean(dailyJob && Number(work.dailyCounters?.[dailyJob.k] || 0) >= dailyJob.n),
    dailyGuide: dailyGuidanceFor(dailyJob),
    nearMastery: MASTERY.TRACKS
      .map((t: DomainValue) => { const l = masteryLvlOf(Number(owned.mastery?.[t.id] || 0)); return MASTERY.MILESTONES.includes(l + 1) ? { t, at: l + 1 } : null; })
      .find(Boolean) || null,
    flashpointReady: (() => {
      const fp = flashpointOf();
      const fpWorked = Boolean(
        ch.street_action_at
        && (Number(ch.crime_puzzle_revision || 0) > 0 || Number(ch.trade_rep || 0) > 0)
        && new Date(ch.street_action_at).getTime() >= Date.parse(fp.startsAt),
      );
      return ch.loc === fp.districtId && fpWorked && Number(ch.flashpoint_claimed_slot || 0) < fp.slot;
    })(),
    roadMilestoneReady: ROAD_TO_30_MILESTONES.find((m) =>
      lvl >= m.level && !(owned.roadMilestonesClaimed instanceof Set && owned.roadMilestonesClaimed.has(m.level)),
    ) || null,
    hotLootPity: Number(owned.tactical?.hotLootPity || 0),
    pityNearFull: Number(owned.tactical?.hotLootPity || 0) >= HOT_LOOT_CONFIG.PITY_MAX - 1,
    unequippedHotGear: Number(owned.hotLootUnequipped?.gear || 0) > 0
      && (owned.hotLootEquipped || []).length < hotLootSlotsOf(lvl),
    unusedHotBurner: Number(owned.hotLootUnequipped?.burner || 0) > 0,
    hasDistrictStory: Array.isArray(owned.completedDistrictStories) && owned.completedDistrictStories.length > 0,
  };
  const rungs: DomainValue[] = [];
  for (const rule of COACH_RULES) {
    const hit = rule(state);
    if (hit) {
      rungs.push({ label: hit[0], hint: hit[1], tab: hit[2] });
      if (rungs.length >= 5) break;
    }
  }
  return rungs;
}

export function view(ch: DomainValue, acct: DomainValue = {}, owned: DomainValue = {}) {
  const now = Date.now();
  const lvl = levelOf(Number(ch.respect));
  const assets = owned.assets || [];
  const gear = owned.gear || [];
  const equippedGear = Array.isArray(owned.equippedGear) ? owned.equippedGear : activeGearOf(gear, ch.gear_loadout, 3);
  const eff = (s: DomainValue) => effStat(ch[s], s, assets, equippedGear) + Number(owned.hotLootFx?.[s] || 0);
  const checkinState = checkinStateOf(ch, acct);
  const checkinQuote = checkinQuoteOf(ch, acct, dayOf(), !!owned.checkinClaimed);
  const estateBonuses = estateBonusesFromOwned(owned);
  return { id: ch.id, name: ch.name, generation: ch.generation, level: lvl, effectiveLevel: effectiveLevelOf(ch.respect), legendRank: legendRankOf(ch.respect), onchainCrafting: false,
    respect: Number(ch.respect), energy: Math.floor(Number(ch.energy)), nerve: Math.floor(Number(ch.nerve)),
    health: Math.floor(Number(ch.health)), cash: Math.floor(Number(ch.cash)), bank: Math.floor(Number(ch.bank)),
    omr: Number(acct.omr || 0), staked: Number(acct.staked || 0), rewards: 0,
    unbonding: Number(acct.unbonding || 0),
    made: isMade(acct), madeSeconds: madeSeconds(acct),
    unbondSeconds: (Number(acct.unbonding || 0) > 0 && acct.unbond_at) ? Math.max(0, Math.ceil((new Date(acct.unbond_at).getTime() - Date.now()) / 1000)) : 0,
    bankInTransit: Math.min(Math.floor(Number(ch.bank_intransit || 0)), Math.floor(Number(ch.bank))),
    bankClearSeconds: (Number(ch.bank_intransit || 0) > 0 && ch.bank_intransit_at)
      ? Math.max(0, Math.ceil((new Date(ch.bank_intransit_at).getTime() + CONSTANTS.BANK_CLEAR_MS - Date.now()) / 1000)) : 0,
    safehouseCost: Math.max(M3.SAFEHOUSE_COST, Math.floor(Math.max(M3.SAFEHOUSE_COST, Math.floor((Number(ch.cash) + Number(ch.bank)) * CONSTANTS.SAFEHOUSE_NW_BPS / 10000))
      * (seasonModOf().safehouseMult || 1))),
    stats: { muscle: ch.muscle, cunning: ch.cunning, speed: ch.speed },
    eff: { muscle: eff('muscle'), cunning: eff('cunning'), speed: eff('speed') },
    rerollCredits: Number(acct.reroll_credits || 0), // paid 0.01-ETH stat re-rolls in hand
    statTotal: Number(ch.muscle) + Number(ch.cunning) + Number(ch.speed),
    forged: ch.forged || null, // THE WALLET FORGE archetype, if this street was ledger-born
    forgedName: ch.forged && WALLET_FORGE.ARCHETYPES[ch.forged] ? WALLET_FORGE.ARCHETYPES[ch.forged].name : null,
    ammo: Number(ch.ammo || 0), cb: Number(ch.cb || 0), heat: Math.round(Number(ch.heat || 0)),
    welsher: !!ch.welsher, // LOAN SHARKING: defaulted on a debt — can't borrow again (dies with the street)
    welsherDebt: Math.max(0, Math.floor(Number(ch.welsher_debt || 0))),
    dinerLeft: Math.max(0, 2 - Math.max(Number(ch.diner_day || 0) === dayOf() ? Number(ch.diner_used || 0) : 0, Number(owned?.dinerUsed || 0))),
    secondWindReady: lvl <= 12 && Number(ch.second_wind_day || 0) < dayOf() && !owned?.secondWindClaimed,
    wanted: !!(ch.wanted_until && new Date(ch.wanted_until) > new Date()),
    wantedSeconds: ch.wanted_until && new Date(ch.wanted_until) > new Date() ? Math.ceil((new Date(ch.wanted_until).getTime() - Date.now()) / 1000) : 0,
    law: { stage: rapStageOf(ch.heat_exposure, ch.indicted_at), exposure: Math.round(Number(ch.heat_exposure || 0)),
      indicted: !!ch.indicted_at,
      retainerSeconds: retainerActive(ch) ? Math.max(0, Math.ceil((new Date(ch.retainer_until).getTime() - Date.now()) / 1000)) : 0,
      witproSeconds: witproActive(ch) ? Math.max(0, Math.ceil((new Date(ch.witpro_until).getTime() - Date.now()) / 1000)) : 0,
      rat: !!acct.rat },
    hunt: owned.hunt ? {
      targetId: owned.hunt.target,
      name: owned.hunt.name || null, // NULL if the mark's street is gone — the card still renders
      placedSeconds: Math.max(0, Math.ceil((new Date(owned.hunt.started_at).getTime()
        + hunterSearchMs({ owned, acct }, ch) - Date.now()) / 1000)),
    } : null,
    tradeRep: Number(ch.trade_rep || 0), busts: Number(ch.busts || 0),
    gun: ch.gun || null, vest: ch.vest || null, guns: owned.guns || [],
    jailSeconds: ch.jail_until ? Math.max(0, Math.ceil((new Date(ch.jail_until).getTime() - Date.now()) / 1000)) : 0,
    hospSeconds: ch.hosp_until ? Math.max(0, Math.ceil((new Date(ch.hosp_until).getTime() - Date.now()) / 1000)) : 0,
    shootCdSeconds: ch.shoot_cd_until ? Math.max(0, Math.ceil((new Date(ch.shoot_cd_until).getTime() - Date.now()) / 1000)) : 0,
    gtaSeconds: ch.gta_at && Date.now() < new Date(ch.gta_at).getTime() + CONSTANTS.GTA_CD_MS
      ? Math.ceil((new Date(ch.gta_at).getTime() + CONSTANTS.GTA_CD_MS - Date.now()) / 1000) : 0,
    safeSeconds: ch.safe_until ? Math.max(0, Math.ceil((new Date(ch.safe_until).getTime() - Date.now()) / 1000)) : 0,
    safeCapSeconds: (() => { const left = safehouseLeftMs(ch); return left == null ? null : Math.floor(left / 1000); })(),
    bustAttemptsLeft: bustAttemptsLeft(ch),
    bustRefillSeconds: bustRefillSeconds(ch),
    guardPrice: ch.guard_price != null ? Math.floor(Number(ch.guard_price)) : null,
    fadeLimit: ch.fade_limit != null ? Math.floor(Number(ch.fade_limit)) : null,
    pokerLimit: ch.poker_limit != null ? Math.floor(Number(ch.poker_limit)) : null,
    duelElo: Number(ch.duel_elo || 1000),
    duelLimit: ch.duel_limit != null ? Math.floor(Number(ch.duel_limit)) : null,
    vendettas: (owned.vendettas || []).map((v: DomainValue) => ({ target: v.target_name || null, targetId: v.target_id || null,
      sworn: v.sworn, expiresSeconds: Math.max(0, Math.ceil((new Date(v.expires_at).getTime() - Date.now()) / 1000)) })),
    guardedBy: (ch.guarded_by && ch.guarded_until && new Date(ch.guarded_until) > new Date()) ? ch.guarded_by : null,
    guardSeconds: (ch.guarded_by && ch.guarded_until) ? Math.max(0, Math.ceil((new Date(ch.guarded_until).getTime() - Date.now()) / 1000)) : 0,
    loc: ch.loc, path: ch.path, title: ch.title, bio: ch.bio || null, streak: checkinState.streak,
    healCost: healCostOf(ch, owned) || null,   // null when there is nothing to patch up
    checkin: checkinQuote,
    maxEnergy: energyCapOf(lvl, assetEnergyCap(assets), owned.disciplines, ladderFx(acct, 'energy')) + estateBonuses.energyCapBonus,
    maxNerve: nerveCapOf(lvl, owned.disciplines, ladderFx(acct, 'nerve')) + (owned.curator100?.has?.('crimes') ? 2 : 0),
    ladder: (() => {
      const idx = madeRungIdx(acct), cur = madeRungOf(acct);
      const next = MADE_LADDER.RUNGS[idx + 1] || null;
      const eff = effectiveStake(acct);
      const locked = stakeLockActive(acct);
      return { rung: idx + 1, of: MADE_LADDER.RUNGS.length, name: cur?.name || null,
        staked: Number(acct?.staked || 0), effective: eff, madeRungs: MADE_LADDER.MADE_RUNGS,
        lock: locked ? { mult: Number(acct.stake_lock_mult || 1),
          seconds: Math.max(0, Math.ceil((new Date(acct.stake_lock_until).getTime() - Date.now()) / 1000)) } : null,
        lockTiers: STAKE_LOCKS.TIERS,
        fx: cur ? { trunk: cur.trunk, energy: cur.energy, nerve: cur.nerve, garage: cur.garage, fenceBps: cur.fenceBps } : null,
        next: next ? { name: next.name, min: next.min, need: Math.max(0, next.min - eff) } : null };
    })(),
    disciplines: Object.fromEntries(REGIMEN.DISCIPLINES.map((d: DomainValue) =>
      [d.id, disciplineLvlOf(Number(owned.disciplines?.[d.id] || 0))])),
    crewBonusPct: Math.round((Number(owned.refBonus) || 0) * 100),
    cargoCap: cargoCapacity(assets)
      + (owned.skills?.has('pack_mule') ? SKILLS.FX.TRUNK_BONUS : 0)
      + (owned.skills?.has('road_boss') ? SKILLS.FX.ROAD_BOSS_TRUNK : 0)
      + ladderFx(acct, 'trunk'),   // mirror trunkCap() exactly — the R5 lesson
    statPerks: characterStatPerks(ch, owned),
    skillGrid: skillGridSummary(
      {
        muscle: effectiveStat(ch, 'muscle', owned),
        cunning: effectiveStat(ch, 'cunning', owned),
        speed: effectiveStat(ch, 'speed', owned),
      },
      owned,
    ),
    skills: [...(owned.skills || [])],
    honor: { value: Number(ch.honor || 0), tier: honorTierOf(ch.honor || 0).name,
      peak: Number(acct?.honor_peak || 0), peakTier: honorTierOf(acct?.honor_peak || 0).name,
      low: Number(acct?.honor_low || 0), lowTier: honorTierOf(acct?.honor_low || 0).name },
    skillPoints: (() => {
      const fromLevel = Math.min(20, Math.floor(lvl / SKILLS.LVL_PER_POINT));
      const prestigeBonus = Math.min(SKILLS.PRESTIGE_POINT_MAX, Math.floor(Number(acct?.prestige || 0) / SKILLS.PRESTIGE_PER_POINT));
      const total = fromLevel + prestigeBonus;
      const spent = [...(owned.skills || [])].reduce((a: DomainValue, id: DomainValue) => a + (skillOf(id)?.cost || 0), 0);
      return { total, spent, available: Math.max(0, total - spent) }; })(),
    rackets: owned.rackets || [], assets, businesses: owned.businesses || [], speakeasy: owned.speakeasy || null, fighters: owned.fighters || [], cargo: owned.cargo || {}, items: owned.items || {}, gear, gearLoadout: equippedGear, gearSlots: 3, loadoutPresets: parseLoadoutPresets(ch.loadout_presets),
    racketLevels: owned.racketLevels || {},
    racketIncomePerHr: Object.fromEntries((owned.rackets || []).map((id: DomainValue) =>
      [id, Math.floor(racketIncomeLeveled(id, owned.racketLevels?.[id]) * 60)])),
    tycoon: { earned: Number(acct?.tycoon_earned || 0), rank: tycoonRankOf(acct?.tycoon_earned).name },
    empireTitles: empireTitles(owned.rackets || [], assets, owned.collectedRackets || [], owned.collectedAssets || []),
    ops: (() => {
      const incomeAssets = assets.filter((id: DomainValue) => ASSETS.find((a: DomainValue) => a.id === id)?.cat === OPERATIONS.INCOME_ASSET_CAT);
      const slots = opSlotsOf(lvl, !!owned.deedSeat);
      const used = (owned.rackets || []).length + incomeAssets.length;
      return { used, slots, free: Math.max(0, slots - used), nextAt: nextOpSlotLevel(lvl),
        max: OPERATIONS.SLOTS_MAX, incomeAssets, meteredCat: OPERATIONS.INCOME_ASSET_CAT };
    })(),
    launderer: { washed: Number(acct?.laundered_lifetime || 0), rank: launderRankOf(acct?.laundered_lifetime).name },
    frontTitles: frontTitles(owned.businesses || []),
    statesman: { statecraft: Number(acct?.statecraft || 0), rank: statesmanRankOf(acct?.statecraft).name },
    cars: (owned.cars || []).map((c: DomainValue) => ({ id: c.id, model: c.model_id, trim: c.trim_id, dmg: c.dmg, plate: c.plate || null, listed: !!c.listed, pledged: !!c.pledged, pinkSlip: !!c.pink_slip, tune: Number(c.tune || 0), raceLimit: c.race_limit != null ? Math.floor(Number(c.race_limit)) : null, value: carCollateralValue(c.model_id, c.trim_id, c.dmg), rarity: String(c.rarity || 'common'), run: c.run_id || null, runName: c.run_id ? (runOf(c.run_id)?.name || c.run_id) : null, serial: c.serial != null ? Number(c.serial) : null, runCap: c.run_id ? (runOf(c.run_id)?.cap || null) : null,
      choices: c.listed || c.pledged || c.race_limit != null || c.pink_slip ? null : carChoiceQuote(c, {
        yieldMultipliers: [skillMult({ owned }, 'fence_network', SKILLS.FX.FENCE_MULT), skillMult({ owned }, 'kingpin', SKILLS.FX.KINGPIN_MULT), ladderFenceMult(acct)],
        fenceMult: (cityEventOf(dayOf()).fenceMult || 1) * (owned?.curator100?.has?.('cars') ? 1.04 : 1), inFamily: !!owned.gangId,
      }) })),
    shipment: Number(ch.shipment || 0),
    bespoke: (owned.bespoke || []).map((b: DomainValue) => ({ id: b.commission_id, serial: Number(b.serial) })),
    nftCars: (owned.nftCars || []).map((c: DomainValue) => ({ id: c.id, model: c.model_id, name: carOf(c.model_id)?.name || c.model_id, rarity: String(c.rarity || 'common') })),
    gang: owned.gang ? { id: owned.gang.id, name: owned.gang.name, tag: owned.gang.tag, role: owned.gangRole,
      color: owned.gang.color || null, seal: sealOf(owned.gang.seal)?.name || null,
      foundation: foundationOf(owned.gang.foundation)?.name || null, foundationTier: Number(owned.gang.foundation || 0),
      treasury: Math.floor(Number(owned.gang.treasury)), ammoBank: Number(owned.gang.ammo_bank),
      held: owned.held } : null,
    lab: ch.lab || null, crew: Number(ch.crew || 0),
    labModules: { purity: Number(ch.lab_purity || 0), yield: Number(ch.lab_yield || 0), stealth: Number(ch.lab_stealth || 0) },
    labModuleNext: Object.fromEntries(['purity', 'yield', 'stealth'].map((id: DomainValue) =>
      [id, labModuleCost(id, Number(ch[`lab_${id}`] || 0), KITCHENS.findIndex((k: DomainValue) => k.id === ch.lab))])),
    kingpin: { moved: Number(acct?.product_moved || 0), rank: kingpinRankOf(acct?.product_moved).name },
    crewWageOwed: crewWageOwed(ch, now), crewWagePerHr: Number(ch.crew || 0) * M4.CREW_WAGE_PER_HR, crewCold: crewCold(ch, now),
    crewWagePerHead: M4.CREW_WAGE_PER_HR, crewMax: M4.CREW_MAX, crewCostStep: M4.CREW_COST_STEP,
    crewNextCost: Number(ch.crew || 0) >= M4.CREW_MAX ? null
      : M4.CREW_COST_STEP * (Number(ch.crew || 0) + 1) + crewWageOwed(ch, now) + crewRehireDebt(ch, now),
    crewColdSeconds: Number(ch.crew || 0) > 0 && ch.crew_paid_at
      ? Math.max(0, Math.ceil((new Date(ch.crew_paid_at).getTime() + M4.CREW_WAGE_COLD_MS - now) / 1000)) : null,
    makings: owned.makings || {},
    stash: (owned.stash || []).filter((s: DomainValue) => Number(s.qty) > 0)
      .map((s: DomainValue) => ({ drug: s.drug_id, qty: Number(s.qty), quality: Math.round(Number(s.quality) * 100) / 100 })),
    batch: owned.batch ? { drug: owned.batch.drug_id, qty: Number(owned.batch.qty),
      readySeconds: Math.max(0, Math.ceil((new Date(owned.batch.done_at).getTime() - Date.now()) / 1000)) } : null,
    tradeRank: tradeRankIdx(Number(ch.trade_rep || 0)),
    trades: MASTERY.TRACKS.map((t: DomainValue) => {
      const xp = Number((owned.mastery || {})[t.id] || 0);
      const lvl = masteryLvlOf(xp);
      let mi = -1; for (const m of MASTERY.MILESTONES) if (lvl >= m) mi++;
      const perk = MASTERY.PERKS[t.id];
      const capped = lvl >= MASTERY.MAX_LVL;
      const at = lvl > 1 ? masteryXpFor(lvl) : 0, next: DomainValue = capped ? null : masteryXpFor(lvl + 1);
      return { id: t.id, name: t.name, xp, lvl, rank: masteryRankOf(lvl),
        nextAt: next,
        pct: capped ? 100 : Math.max(0, Math.min(100, Math.round((xp - at) / Math.max(1, next - at) * 100))),
        perkWhat: perk ? perk.what : null,
        perkNextAt: mi < MASTERY.MILESTONES.length - 1 ? MASTERY.MILESTONES[mi + 1] : null,
        unlocks: tradeUnlocksOf(t.id, lvl) };
    }),
    ...(ch._leveled ? { leveled: ch._leveled } : {}),
    heistSeconds: !ch.heist_at ? 0 : ch.solo_heist_at ? coolLeft(ch.solo_heist_at, now) : ch.crew_heist_at ? 0 : coolLeft(ch.heist_at, now),
    crewHeistSeconds: !ch.heist_at ? 0 : ch.crew_heist_at ? coolLeft(ch.crew_heist_at, now) : ch.solo_heist_at ? 0 : coolLeft(ch.heist_at, now),
    trainSeconds: ch.train_at ? Math.max(0, Math.ceil((new Date(ch.train_at).getTime() - Date.now()) / 1000)) : 0,
    jumpSeconds: coolLeft(ch.jump_at),
    stimLeft: stimLeft(ch),
    missionSeconds: ch.mission_at ? Math.max(0, Math.ceil((new Date(ch.mission_at).getTime() - Date.now()) / 1000)) : 0,
    streetActionSeconds: coolLeft(ch.street_action_at),
    ...(() => {
      const boost = activeBoostOf(owned.tactical, now);
      const skillSet = owned.skills instanceof Set ? owned.skills : new Set(owned.skills || []);
      const skillSpent = [...skillSet].reduce((a: DomainValue, id: DomainValue) => a + (skillOf(id)?.cost || 0), 0);
      const unspentSkillPoints = Math.max(0,
        Math.min(20, Math.floor(lvl / SKILLS.LVL_PER_POINT))
        + Math.min(SKILLS.PRESTIGE_POINT_MAX, Math.floor(Number(acct.prestige || 0) / SKILLS.PRESTIGE_PER_POINT))
        - skillSpent);
      const hot = hotCrimeOf(dayOf(), lvl);
      const rankLapSeconds = ch.rank_lap_until ? Math.max(0, Math.ceil((new Date(ch.rank_lap_until).getTime() - now) / 1000)) : 0;
      const favLeft = Math.max(0, Number(owned.tactical?.favorJobsLeft || 0));
      const fixerFavor = favLeft > 0
        ? { jobsLeft: favLeft, bonus: Number(owned.tactical?.favorBonus || CRIME_FAVOR.BONUS), maxLvl: owned.tactical?.favorMaxLvl ?? null }
        : null;
      const sleepSeconds = ch.sleep_until ? Math.max(0, Math.ceil((new Date(ch.sleep_until).getTime() - now) / 1000)) : 0;
      const sleepReady = !acct.agent_flag && sleepSeconds === 0 && Number(ch.sleep_used_day || 0) !== dayOf();
      const catchupMult = !acct.agent_flag ? Math.max(1, Number(owned.catchupMult || 1)) : 1;
      const crownTier = Math.max(0, Number(acct.dynasty_crown || 0));
      const dynastyCrown = {
        tier: crownTier,
        maxTier: DYNASTY_CROWN.MAX_TIER,
        title: crownTier > 0 ? (DYNASTY_CROWN.TITLES[crownTier - 1] || null) : null,
        nextCost: crownTier < DYNASTY_CROWN.MAX_TIER ? dynastyCrownCost(crownTier) : null,
        minLvl: DYNASTY_CROWN.MIN_LVL,
        perks: dynastyCrownPerksOf(crownTier),
      };
      return {
        activeBoost: boost,
        crimeStreak: Number(owned.tactical?.crimeStreak || 0),
        fixerFavor,
        rankLapSeconds,
        hotCrime: hot ? { id: hot.id, name: hot.name, mult: HOT_CRIME.CASH_MULT } : null,
        restedRespect: restedPreviewOf(ch, acct, lvl, now),
        sleepSeconds,
        sleepReady,
        catchupMult,
        dynastyCrown,
        rookieBailAvailable: !acct.agent_flag && lvl <= FIRST_SESSION_GRACE.ROOKIE_BAIL_MAX_LVL && !owned.tactical?.rookieBailUsed,
        firstBlood: Number(ch.aha_stage) === 1
          ? { active: true, rivalId: ch.aha_rival || null, rivalName: ch.aha_rival_name || 'a local rival' }
          : null,
        unspentSkillPoints,
        skillsCount: skillSet.size,
        effectiveStreetCooldownSeconds: Math.ceil(effectiveStreetCooldownMs(lvl, !!acct.agent_flag, boost?.cdMult || 1) / 1000),
        hotLoot: {
          slotsUsed: (owned.hotLootEquipped || []).length,
          slotsMax: hotLootSlotsOf(lvl),
          pity: Number(owned.tactical?.hotLootPity || 0),
          pityMax: HOT_LOOT_CONFIG.PITY_MAX,
          equipped: (owned.hotLootEquipped || []).map((r: DomainValue) => serializeHotLootRow(r, now)),
          activeFx: owned.hotLootFx || null,
          activeSet: owned.hotLootFx?.activeSet || null,
          estateLuckMult: estateBonuses.hotLootLuckMult,
          hotDropDistrict: (() => { const hd = hotDropDistrictOf(now); return { ...hd, here: ch.loc === hd.districtId }; })(),
          claimableMilestones: ROAD_TO_30_MILESTONES
            .filter((m) => lvl >= m.level && !(owned.roadMilestonesClaimed instanceof Set && owned.roadMilestonesClaimed.has(m.level)))
            .map((m) => ({ level: m.level, title: m.title, rewardLabel: m.rewardLabel })),
        },
      };
    })(),
    getawayCarId: ch.getaway_car_id || null,
    willBusinessKind: ch.will_business_kind || null,
    insideTip: hasActiveInsideTip(ch) ? {
      districtId: ch.inside_tip_district,
      districtName: DISTRICTS.find((d: DomainValue) => d.id === ch.inside_tip_district)?.name || ch.inside_tip_district,
      expiresAt: new Date(ch.inside_tip_until).toISOString(),
    } : null,
    activeCall: owned.activeCall || null,
    prestige: Number(acct.prestige || 0), recruits: Number(acct.recruits || 0),
    estate: owned.estate ? { name: owned.estate.name || null, tier: Number(owned.estate.tier || 0),
      tierName: estateTierOf(Number(owned.estate.tier || 0))?.name || null } : null,
    estateBonuses,
    keepsakeBonuses: owned.keepsakeBonuses || NEUTRAL_KEEPSAKE_BONUSES,
    districtSignals: owned.districtSignals || { district: ch.loc, racketAura: null, pulses: [] },
    endgameMilestones: endgameMilestonesOf(lvl),
    wallet: acct.wallet_address || null,
    minted: !!acct.minted, respawnTokens: Number(acct.respawn_tokens || 0),
    unseenDeathReport: acct?.unseen_death_report
      ? (typeof acct.unseen_death_report === 'string'
        ? (() => { try { return JSON.parse(acct.unseen_death_report); } catch { return null; } })()
        : acct.unseen_death_report)
      : null,
    seasonRevivesUsed: Number(acct.season_revives_used || 0), seasonRevivesCap: MAX_REVIVES_PER_SEASON,
    mintCredits: Number(acct.mint_credits || 0),
    hitmanRep: Number(acct.hitman_rep || 0), kills: Number(acct.kills || 0), seasonKills: Number(ch.season_kills || 0),
    hitmanTitle: hitmanRankOf(Number(acct.hitman_rep || 0)).title,
    onboard: parseOnboard(acct.onboard),
    book: bookProgress(ch, acct, owned),
    bookGated: isBookGated(ch, acct),
    ...(() => { const plan = coachLadder(ch, acct, owned); return { coach: plan[0] || null, coachPlan: plan }; })(),
    netWorth: Math.floor(Number(ch.cash) + Number(ch.bank) + assetsValue(assets)),
    cityEvent: cityEventOf(dayOf()).id,
    city: (() => { const ev = cityEventOf(dayOf()), law = cityLawEventOf(dayOf()), hr = cityHourOf();
      return { event: ev.id, name: ev.name, lawEvent: law.id, hour: hr.hour, phase: hr.phase, patrol: hr.patrol }; })() };
}

async function takeFromMark(client: PoolClientLike, h: ActionContext, ch: CharacterRecord, markRow: DomainValue, take: DomainValue) {
  const T = RIVALS.TAKE;
  const pocket = Math.floor(Number(markRow.cash) || 0);
  const want = Math.min(take, Math.floor(pocket * T.POCKET_BPS / 10000));
  if (!(want >= T.MIN)) return 0; // dust, or a mark with nothing on them — the faucet pays
  const sql = `UPDATE characters SET cash = cash - $2 WHERE id = (
         SELECT id FROM characters WHERE id=$1 AND alive AND is_npc AND cash >= $2
         FOR UPDATE SKIP LOCKED
       ) RETURNING id`;
  let hit = 0;
  try { hit = (await client.query(sql, [markRow.id, want])).rowCount; }
  catch { return 0; }
  if (!hit) return 0;
  await h.ledger(client, { characterId: markRow.id, currency: 'cash', amount: -want, reason: 'crime:take', counterparty: ch.id });
  return want;
}

// ── §7.2 CRIME ──
export const PRECISION_AUTO_CRACK_DAILY_LIMIT = 3;

export async function crimeAutoCrackStatus(
  client: Queryable,
  accountId: DomainValue,
  characterId: DomainValue,
  crimeId: DomainValue,
  isAgent = false,
) {
  const needsLock = crimeRequiresMinigame(crimeId);
  if (!needsLock || isAgent) {
    return {
      available: false,
      chargesLeft: 0,
      dailyLimit: PRECISION_AUTO_CRACK_DAILY_LIMIT,
      hasPrecisionLockTool: false,
      alreadyCracked: false,
      cleanWins: 0,
    };
  }
  const today = dayOf();
  const toolRes = await client.query(
    `SELECT 1
       FROM item_instances i
       LEFT JOIN item_durability_states s ON s.item_id = i.id
      WHERE i.template_id = 'item:precision_lock_tool'
        AND i.state = 'active'
        AND i.definition_hash IS NULL
        AND COALESCE(s.remaining, 100) >= 20
        AND ((i.owner_scope = 'account' AND i.owner_id = $1)
          OR (i.owner_scope = 'character' AND i.owner_id = $2))
      LIMIT 1`,
    [accountId, characterId],
  );
  const cpRes = await client.query(
    'SELECT clean_wins, cracked_until FROM crime_cracked_patterns WHERE account_id=$1 AND crime_id=$2',
    [accountId, crimeId],
  );
  const usedRes = await client.query(
    `SELECT COUNT(*)::int AS n
       FROM account_daily_claims
      WHERE account_id=$1 AND day=$2 AND scope='precision_auto_crack'`,
    [accountId, today],
  );
  const hasPrecisionLockTool = toolRes.rows.length > 0;
  const cpRow = cpRes.rows[0] as { clean_wins?: number; cracked_until?: string | Date | null } | undefined;
  const cleanWins = Number(cpRow?.clean_wins || 0);
  const alreadyCracked = cleanWins >= 3 || Boolean(cpRow?.cracked_until && new Date(cpRow.cracked_until).getTime() > Date.now());
  const usedToday = Math.max(0, Number((usedRes.rows[0] as { n?: number } | undefined)?.n || 0));
  const chargesLeft = Math.max(0, PRECISION_AUTO_CRACK_DAILY_LIMIT - usedToday);
  return {
    available: hasPrecisionLockTool && chargesLeft > 0,
    chargesLeft,
    dailyLimit: PRECISION_AUTO_CRACK_DAILY_LIMIT,
    hasPrecisionLockTool,
    alreadyCracked,
    cleanWins,
  };
}

export async function doCrime(ch: CharacterRecord, crimeId: DomainValue, client: PoolClientLike, h: ActionContext, approach: DomainValue, puzzle?: DomainValue, minigame: DomainValue = null, spark: CrimeSparkResult | null = null) {
  const c = CRIMES.find((x: DomainValue) => x.id === crimeId);
  if (!c) throw new GameError('bad_crime', 'No such job.');
  const lvl = levelOf(Number(ch.respect));
  if (jailed(ch)) throw new GameError('jailed', 'You are in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No street jobs from a safehouse — a shield, not a bunker.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (lvl < c.lvl) throw new GameError('level', `That job needs level ${c.lvl}.`);
  if (Number(ch.nerve) < c.nerve) throw new GameError('nerve', `Takes ${c.nerve} nerve.`);
  const streetCool = coolLeft(ch.street_action_at);
  if (streetCool) throw new GameError('cooldown', `Let the street settle. Next job or deal in ${coolWait(streetCool)}.`, { cooldownSeconds: streetCool });
  const nowMs = Date.now();
  const requestedAutoCrack = Boolean(minigame && typeof minigame === 'object' && (minigame as { autoCrack?: unknown }).autoCrack === true);
  let minigameResult: DomainValue = (minigame && typeof minigame === 'object' && !('token' in minigame) && !requestedAutoCrack) ? minigame : null;
  let crackedPattern = false;
  let masteredPattern = false;
  if (crimeRequiresMinigame(c)) {
    const lockToolRows = (await client.query(
      `SELECT i.id, COALESCE(s.remaining, 100) AS remaining
         FROM item_instances i
         LEFT JOIN item_durability_states s ON s.item_id = i.id
        WHERE i.template_id = 'item:precision_lock_tool'
          AND i.state = 'active'
          AND i.definition_hash IS NULL
          AND COALESCE(s.remaining, 100) >= 10
          AND ((i.owner_scope = 'account' AND i.owner_id = $1)
            OR (i.owner_scope = 'character' AND i.owner_id = $2))
        ORDER BY COALESCE(s.remaining, 100) DESC, i.created_at ASC
        LIMIT 5`,
      [ch.account_id, ch.id],
    )).rows;
    const hasLockTool = lockToolRows.some((r: DomainValue) => Number(r.remaining) >= 10);
    let nonToolForgive: number | null = null;
    const loadNonToolForgive = async (): Promise<number> => {
      if (nonToolForgive !== null) return nonToolForgive;
      const tactPre = (await client.query('SELECT wire_rig_until FROM character_tactical_state WHERE actor_id=$1', [String(ch.id)])).rows[0];
      const hasRig = Boolean(tactPre?.wire_rig_until && new Date(tactPre.wire_rig_until).getTime() > nowMs);
      const hasDoctorsFriend = Boolean((await client.query(
        "SELECT 1 FROM character_skills WHERE character_id=$1 AND skill_id='doctors_friend' LIMIT 1",
        [String(ch.id)],
      )).rows[0]);
      const ironDiscipline = hasDoctorsFriend && Number(h.acct?.clean_streak || 0) >= 3;
      const hasHairtrigger = Boolean((await client.query(
        "SELECT 1 FROM character_items WHERE character_id=$1 AND item_id='mod_hairtrigger' AND qty > 0 LIMIT 1",
        [String(ch.id)],
      )).rows[0]);
      nonToolForgive = (hasRig ? 1 : 0) + (ironDiscipline ? 1 : 0) + (hasHairtrigger ? 1 : 0);
      return nonToolForgive;
    };
    if (requestedAutoCrack) {
      if (h.acct?.agent_flag) {
        throw new GameError('bad_crime_minigame', 'Precision Auto-Crack is reserved for human operators carrying a precision lock tool.');
      }
      const hasAutoCrackTool = lockToolRows.some((r: DomainValue) => Number(r.remaining) >= 20);
      if (!hasAutoCrackTool) {
        throw new GameError('no_precision_tool', 'Precision Auto-Crack requires an active Precision Lock Tool (at least 20 durability).');
      }
      const today = dayOf();
      let slotClaimed = 0;
      for (let slot = 1; slot <= PRECISION_AUTO_CRACK_DAILY_LIMIT; slot++) {
        if (await takeAccountDailyClaim(client, ch.account_id, today, 'precision_auto_crack', `slot_${slot}`)) {
          slotClaimed = slot;
          break;
        }
      }
      if (!slotClaimed) {
        throw new GameError('auto_crack_limit', `All ${PRECISION_AUTO_CRACK_DAILY_LIMIT} daily Precision Auto-Crack charges used today — crack the signal lock manually or wait for midnight UTC.`);
      }
      const wornAcct = await wearItemDurability(client, { scope: 'account', id: String(ch.account_id) }, 'item:precision_lock_tool', 20, 100, 20);
      if (!wornAcct.worn) {
        await wearItemDurability(client, { scope: 'character', id: String(ch.id) }, 'item:precision_lock_tool', 20, 100, 20);
      }
      minigameResult = {
        kind: 'precision-auto-crack',
        completed: true,
        mistakes: 0,
        autoCracked: true,
        multiplier: 1,
        chargesLeft: Math.max(0, PRECISION_AUTO_CRACK_DAILY_LIMIT - slotClaimed),
      };
    } else if (minigame && typeof minigame === 'object' && 'token' in minigame) {
      const baseForgive = await loadNonToolForgive();
      minigameResult = verifyCrimeMinigame(ch, crimeId, approach, minigame, {
        forgiveMistake: (hasLockTool ? 1 : 0) + baseForgive,
        isAgent: !!h.acct?.agent_flag,
      });
    }
    if (!minigameResult) {
      const cpRow = (await client.query(
        'SELECT clean_wins, cracked_until FROM crime_cracked_patterns WHERE account_id=$1 AND crime_id=$2',
        [ch.account_id, c.id],
      )).rows[0];
      if (Number(cpRow?.clean_wins || 0) >= 3) {
        crackedPattern = true;
        masteredPattern = true;
      } else if (cpRow?.cracked_until && new Date(cpRow.cracked_until).getTime() > nowMs) {
        crackedPattern = true;
      } else {
        throw new GameError('crime_minigame_required', 'Play the required job minigame before committing this crime.');
      }
    } else if (hasLockTool && !minigameResult.autoCracked && Number(minigameResult.mistakes) >= 1) {
      const baseForgive = await loadNonToolForgive();
      const mistakes = Number(minigameResult.mistakes);
      const withoutToolMult = mistakes >= 3 + baseForgive ? 0 : Math.max(0, 1 - 0.15 * Math.max(0, mistakes - baseForgive));
      if (Number(minigameResult.multiplier) > withoutToolMult + 1e-6) {
        const wornAcct = await wearItemDurability(client, { scope: 'account', id: String(ch.account_id) }, 'item:precision_lock_tool', 20);
        if (!wornAcct.worn) {
          await wearItemDurability(client, { scope: 'character', id: String(ch.id) }, 'item:precision_lock_tool', 20);
        }
      }
    }
  } else if (minigame && typeof minigame === 'object' && 'token' in minigame) {
    minigameResult = verifyCrimeMinigame(ch, crimeId, approach, minigame, { isAgent: !!h.acct?.agent_flag });
  }
  const minigameNonce = crimeMinigameNonceOf(minigameResult);
  if (minigameNonce) {
    const claimed = await takeAccountDailyClaim(client, ch.account_id, minigameNonce.day, 'crime_minigame_nonce', minigameNonce.nonce);
    if (!claimed) {
      throw new GameError('stale_crime_minigame', 'This job minigame expired or belongs to another attempt. Start it again.');
    }
  }
  const sparkNonce = crimeSparkNonceOf(spark);
  if (sparkNonce) {
    const claimed = await takeAccountDailyClaim(client, ch.account_id, sparkNonce.day, 'crime_spark_nonce', sparkNonce.nonce);
    if (!claimed) spark = null;
  }
  const puzzleFeedback = puzzle !== undefined
    ? await consumeTaskPuzzle(ch, await taskPuzzleContext(ch, { scope: 'crime', targetId: crimeId }, client), puzzle, client) : null;
  const tactRow = (await client.query(
    `SELECT rattled_until, wire_rig_until, cloak_until, crime_streak, rookie_bail_used,
            buzz_until, buzz_kind, buzz_cd_mult, buzz_rep_mult, buzz_cash_mult,
            buzz_success_bonus, buzz_jobs_left, buzz_nerve_mult, push_luck_last_at,
            last_crime_loc, ghost_ledger_used_at
       FROM character_tactical_state WHERE actor_id=$1`,
    [String(ch.id)],
  )).rows[0] || {};
  const boostState = activeBoostOf({
    buzzKind: tactRow.buzz_kind,
    buzzUntil: tactRow.buzz_until,
    cdMult: tactRow.buzz_cd_mult,
    repMult: tactRow.buzz_rep_mult,
    cashMult: tactRow.buzz_cash_mult,
    successBonus: tactRow.buzz_success_bonus,
    nerveMult: tactRow.buzz_nerve_mult,
    jobsLeft: tactRow.buzz_jobs_left,
  }, nowMs);
  const isHuman = !h?.acct?.agent_flag;
  const prevStreetActionAt = ch.street_action_at;
  const ap = (typeof approach === 'string' && Object.hasOwn(M3.CRIME_APPROACHES, approach))
    ? M3.CRIME_APPROACHES[approach]
    : M3.CRIME_APPROACHES.standard;
  const hotLootFx = h.owned?.hotLootFx || { muscle: 0, cunning: 0, speed: 0, loudSuccessBonus: 0, crimeSuccessBonus: 0, heatMult: 1, jailMult: 1, repMult: 1, crateMult: 1, activeSet: null };
  const getawayCarPre = activeGetawayCar(ch, h.owned, c.lvl);
  const districtHopped = Boolean(tactRow?.last_crime_loc && String(tactRow.last_crime_loc) !== String(ch.loc));
  const inFlashpoint = ch.loc === flashpointOf(nowMs).districtId;
  const curCleanStreak = Math.max(0, Number(h.acct?.clean_streak || 0));
  const sparkNailed = Boolean(spark?.nailed);
  const synergies = activeSyndicateSynergies({
    activeSetId: hotLootFx?.activeSet?.id || null,
    skills: h.owned?.skills || null,
    approach: ap.id,
    heat: Number(ch.heat || 0),
    hasGetawayCar: Boolean(getawayCarPre),
    districtHopped,
    inFlashpoint,
    cleanStreak: curCleanStreak + (sparkNailed ? 1 : 0),
  });
  const synergyIds = new Set(synergies.map((s) => s.id));
  const hotLootCdBonusMs = Number(hotLootFx?.cdBonusMs || 0) + (synergyIds.has('midnight_wheelman') ? -3000 : 0);
  const effectiveCdMs = Math.max(
    FIRST_SESSION_GRACE.STREET_CD_FLOOR_MS,
    effectiveStreetCooldownMs(lvl, !isHuman, boostState?.cdMult || 1) + hotLootCdBonusMs,
  );
  await consumeStreetActionCooldown(ch, client, effectiveCdMs);
  await client.query('UPDATE characters SET crime_puzzle_revision=crime_puzzle_revision+1 WHERE id=$1', [ch.id]);
  ch.crime_puzzle_revision = Number(ch.crime_puzzle_revision || 0) + 1;
  ch.nerve = Number(ch.nerve) - c.nerve;
  const rattledActive = Boolean(tactRow?.rattled_until && new Date(tactRow.rattled_until).getTime() > nowMs);
  const wireRigActive = Boolean(tactRow?.wire_rig_until && new Date(tactRow.wire_rig_until).getTime() > nowMs);
  const cloakActive = Boolean(tactRow?.cloak_until && new Date(tactRow.cloak_until).getTime() > nowMs);
  const prevStreak = Number(tactRow?.crime_streak || 0);
  const nextBoostJobsLeft = boostState && boostState.jobsLeft !== null ? Math.max(0, boostState.jobsLeft - 1) : (tactRow?.buzz_jobs_left ?? null);
  const curWeek = weekOf();
  const policeConc = (await client.query(
    `SELECT 1 FROM municipal_concessions
      WHERE holder_account=$1 AND kind='police_patronage' AND settled_at IS NOT NULL AND (week=$2 OR week=$3)
      LIMIT 1`,
    [ch.account_id, curWeek, curWeek - 1],
  )).rows[0];
  const keepsakeRow = (await client.query(
    `SELECT 1 FROM item_instances
      WHERE state='active' AND definition_hash IS NULL AND template_id=$3
        AND ((owner_scope='account' AND owner_id=$1) OR (owner_scope='character' AND owner_id=$2))
      LIMIT 1`,
    [ch.account_id, ch.id, `item:district_${ch.loc}_keepsake`],
  )).rows[0];
  const cc = ch.gun != null ? gunConcealOf(ch.gun) : null;
  const lockPerfectBonus = Boolean(crimeRequiresMinigame(c) && minigameResult?.completed && !minigameResult?.bypassed && !minigameResult?.autoCracked && Number(minigameResult.mistakes) === 0);
  const synergyHeatMult = (synergyIds.has('iron_discipline') ? 0.80 : 1)
    * (synergyIds.has('shadow_broker') ? 0.85 : 1)
    * (sparkNailed ? CLEAN_HANDS.HEAT_MULT_ON_NAIL : 1);
  const heatMult = (wireRigActive ? 0.85 : 1) * (cloakActive ? 0.75 : 1) * (policeConc ? 0.75 : 1) * Number(hotLootFx.heatMult || 1) * synergyHeatMult;
  const baseHeat = (ap.heat || 0) + (cc != null && ap.id === 'loud' && cc <= 4 ? 1 : 0);
  if (baseHeat > 0) ch.heat = Math.min(100, Number(ch.heat || 0) + Math.max(0, Math.round(baseHeat * heatMult)));
  const ev = cityEventOf(dayOf());
  const rIdx = rankIdxOf(lvl);
  const held = [...(h.owned?.held || []), ...(h.owned?.deedPerk || [])];
  const equippedGear = Array.isArray(h.owned?.equippedGear) ? h.owned.equippedGear : activeGearOf(h.owned?.gear || [], ch.gear_loadout, 3);
  const eff = (s: DomainValue) => effStat(ch[s], s, h.owned?.assets || [], equippedGear) + Number(hotLootFx[s] || 0);
  const gangLevel = h.owned?.gang ? gangLevelOf(h.owned.gang.treasury) : 0;
  const cs = M3.CRIME_STAT;
  let statEdge = eff('cunning') * cs.CUN + eff('speed') * cs.SPD - cs.OFFSET;
  if (c.lvl >= 35) {
    if (statEdge < 0.22) {
      const buildPower = eff('cunning') + eff('speed') + (ap.id === 'loud' ? eff('muscle') * 0.6 : 0);
      const lift = Math.min(0.22 - statEdge, Math.max(0, buildPower - 15) / (buildPower + 90) * 0.16);
      statEdge = Math.min(0.22, statEdge + lift);
    } else if (statEdge > 0.45) {
      statEdge = 0.45 + (statEdge - 0.45) * 0.45;
    }
  }
  const concealBonus = (cc != null && (ap.id === 'quiet' || ap.id === 'standard') && cc >= 7) ? (cc - 5) * 0.006 : 0;
  const getawayCar = activeGetawayCar(ch, h.owned, c.lvl);
  const getawayBonus = getawayCar ? CRIME_SYNERGY.GETAWAY_SUCCESS_BONUS + Math.min(0.03, Number(getawayCar.tune || 0) * 0.01) : 0;
  const homePrep = await activeHomePrepBuffOf(client, String(ch.id), String(ch.account_id || ''));
  const homePrepBonus = homePrep.active ? (homePrep.crimeOddsBonus + homePrep.crimePuzzleClarityBonus) : 0;
  const boostSuccessBonus = boostState ? Number(boostState.successBonus || 0) : 0;
  const tacFavorJobs = Math.max(0, Number(h.owned?.tactical?.favorJobsLeft || 0));
  const tacFavorBonus = Number(h.owned?.tactical?.favorBonus || CRIME_FAVOR.BONUS);
  const tacFavorMaxLvl = h.owned?.tactical?.favorMaxLvl == null ? null : Number(h.owned.tactical.favorMaxLvl);
  const favorApplies = tacFavorJobs > 0 && (tacFavorMaxLvl == null || c.lvl <= tacFavorMaxLvl);
  const favorSuccessBonus = favorApplies ? tacFavorBonus : 0;
  const nextFavorJobsLeft = favorApplies ? Math.max(0, tacFavorJobs - 1) : tacFavorJobs;
  const rankLapActive = Boolean(ch.rank_lap_until && new Date(ch.rank_lap_until).getTime() > nowMs && rIdx > 0 && c.lvl < RANKS[rIdx].lvl);
  const hotCrimeMatch = hotCrimeOf(dayOf(), lvl)?.id === c.id;
  // Lazy rested-respect accrual (humans only, >= REST.MIN_IDLE_MS since last crime/rested stamp)
  let restedPool = 0;
  if (isHuman) {
    const cap = restedCapOf(lvl);
    restedPool = Math.min(cap, Math.max(0, Number(ch.rested_respect || 0)));
    const restedAtMs = ch.rested_at ? new Date(ch.rested_at).getTime() : 0;
    const streetAtMs = prevStreetActionAt ? new Date(prevStreetActionAt).getTime() : 0;
    const lastActiveMs = Math.max(Number.isFinite(restedAtMs) ? restedAtMs : 0, Number.isFinite(streetAtMs) ? streetAtMs : 0);
    if (lastActiveMs > 0) {
      const idleMs = nowMs - lastActiveMs;
      if (idleMs >= REST.MIN_IDLE_MS) {
        restedPool = Math.min(cap, restedPool + (idleMs / 3600000) * REST.RATE_PER_HR);
      }
    }
    ch.rested_at = new Date(nowMs);
    ch.rested_respect = restedPool;
  }
  const hotLootSuccessBonus = Number(hotLootFx.crimeSuccessBonus || 0) + (ap.id === 'loud' ? Number(hotLootFx.loudSuccessBonus || 0) : 0);
  const larcenyL20Bonus = c.lvl >= 15 && hasMasteryUnlock(h.owned, 'larceny', 20) ? 0.04 : 0;
  const chance = Math.max(0, Math.min(0.97, (c.base + statEdge
    + gangLevel * 0.02 + (held.includes('brick') ? 0.02 : 0) + (rIdx >= 9 ? 0.02 : 0) + getawayBonus + concealBonus + homePrepBonus + boostSuccessBonus + favorSuccessBonus + hotLootSuccessBonus + larcenyL20Bonus) * ap.successMult * (rattledActive ? 0.90 : 1))) * (minigameResult?.multiplier ?? 1);
  if (h.owned?.tactical?.hotBurnerJobsLeft != null && Number(h.owned.tactical.hotBurnerJobsLeft) > 0) {
    const nextHotJobs = Math.max(0, Number(h.owned.tactical.hotBurnerJobsLeft) - 1);
    await client.query(
      'UPDATE character_tactical_state SET hot_burner_jobs_left=$2 WHERE actor_id=$1',
      [String(ch.id), nextHotJobs],
    );
    h.owned.tactical.hotBurnerJobsLeft = nextHotJobs;
  }
  const roll = Math.random();
  const extra = {
    ...(puzzleFeedback ? { puzzle: puzzleFeedback } : {}),
    ...(minigameResult ? { minigame: minigameResult, successChance: chance } : {}),
    ...(lockPerfectBonus ? { lockPerfectBonus: true } : {}),
    ...(crackedPattern ? { crackedPattern: true, ...(masteredPattern ? { masteredPattern: true } : {}), successChance: chance } : {}),
    ...(favorApplies ? { fixerFavor: { applied: true, bonus: favorSuccessBonus, jobsLeft: nextFavorJobsLeft }, successChance: chance } : {}),
  };
  const second = await assignedSoldier(client, ch.id);
  const markRow: DomainValue = await withSavepoint(
    client,
    'crime_mark_pick',
    async () => {
      const r = (await client.query(
        'SELECT id, name, cash FROM characters WHERE alive AND is_npc AND loc=$1 AND id<>$2 ORDER BY id LIMIT 8',
        [ch.loc, ch.id],
      )).rows;
      return r.length ? r[Math.floor(Math.random() * r.length) % r.length] : null;
    },
    null,
  );
    const mark = markRow ? markRow.name
      : `${SOLDIERS.FIRST[Math.floor(roll * 1000) % SOLDIERS.FIRST.length]} ${SOLDIERS.LAST[Math.floor(roll * 100000) % SOLDIERS.LAST.length]}`;
    if (roll < chance) {
      const nextStreak = prevStreak + 1;
      const fireHit = nextStreak >= CRIME_STREAK.FIRE_AT && nextStreak % CRIME_STREAK.FIRE_AT === 0;
      const hotHand = fireHit ? 'fire' : nextStreak >= CRIME_STREAK.HOT_AT ? 'hot' : null;
      const streakCashMult = fireHit ? CRIME_STREAK.FIRE_CASH_MULT : hotHand === 'hot' ? CRIME_STREAK.HOT_CASH_MULT : 1;
      const streakRepBonus = fireHit ? CRIME_STREAK.FIRE_REP_BONUS : hotHand === 'hot' ? CRIME_STREAK.HOT_REP_BONUS : 0;
      const boostCashMult = boostState ? Number(boostState.cashMult || 1) : 1;
      const boostRepMult = boostState ? Number(boostState.repMult || 1) : 1;
      const loudGunPayMult = (cc != null && ap.id === 'loud' && cc <= 4) ? 1 + (5 - cc) * 0.025 : 1;
      const payM = ap.payMult * (ap.id === 'loud' ? (M3.CRIME_LOUD_CASH_PREMIUM ?? 1) : 1)
        * loudGunPayMult
        * (hasActiveInsideTip(ch, ch.loc) ? CRIME_SYNERGY.INSIDE_TIP_CASH_MULT : 1)
        * (keepsakeRow ? 1.05 : 1)
        * streakCashMult
        * boostCashMult
        * (rankLapActive ? RANK_LAP.CASH_MULT : 1)
        * (hotCrimeMatch ? HOT_CRIME.CASH_MULT : 1)
        * (lockPerfectBonus ? 1.10 : 1);
      const cashAuctionPerks = await (await import('./auction.ts')).activeCashAuctionPerksOf(client, String(ch.account_id));
      let vaultFatigueMult = 1;
      let vaultRepeatCount = 0;
      if (Number(c.lvl || 0) >= HIGH_TIER_FATIGUE.MIN_LVL) {
        const since = new Date(nowMs - HIGH_TIER_FATIGUE.WINDOW_MS);
        const recentRows = (await client.query(
          "SELECT reason, COUNT(*)::int AS n FROM transactions WHERE character_id=$1 AND currency='cash' AND reason LIKE 'crime:%' AND at > $2 GROUP BY reason",
          [ch.id, since],
        )).rows as Array<{ reason?: string; n?: number | string }>;
        let perCrimeHits = 0;
        let totalHighTierHits = 0;
        for (const row of recentRows) {
          const cid = String(row.reason || '').replace(/^crime:/, '');
          if (!cid || cid.includes(':')) continue;
          const cnt = Math.max(0, Number(row.n || 0));
          if (cid === String(c.id)) perCrimeHits += cnt;
          const def = CRIMES.find((x: DomainValue) => String(x.id) === cid);
          if (def && Number(def.lvl || 0) >= HIGH_TIER_FATIGUE.MIN_LVL) totalHighTierHits += cnt;
        }
        vaultFatigueMult = crimeFatigueMultOf(c.lvl, perCrimeHits, totalHighTierHits);
        vaultRepeatCount = perCrimeHits + 1;
      }
      let take = Math.floor((c.cash[0] + Math.random() * (c.cash[1] - c.cash[0]))
        * (held.includes('canal') ? 1.1 : 1)                       // Canal Row turf +10%
        * (rIdx >= 1 ? 1.05 : 1) * (rIdx >= 8 ? 1.10 : 1)
        * roleMultOf(h.owned?.gangRole) * (ev.jobPay || 1) * payM * cashAuctionPerks.crimeTakeMult * vaultFatigueMult);
      let fatEnvelope = false;
      if (isHuman) {
        const fatP = process.env.FAT_ENVELOPE_P != null
          ? Number(process.env.FAT_ENVELOPE_P)
          : (Number(ch.lc_crime || 0) < FIRST_SESSION_GRACE.FAT_ENVELOPE_EARLY_JOBS
            ? FIRST_SESSION_GRACE.FAT_ENVELOPE_EARLY_P
            : FIRST_SESSION_GRACE.FAT_ENVELOPE_P);
        const fatRoll = Math.random();
        if (fatP > 0 && fatRoll < fatP) {
          fatEnvelope = true;
          take = Math.floor(take * FIRST_SESSION_GRACE.FAT_ENVELOPE_CASH_MULT);
          await h.rngLog(client, ch.id, 'crime:fat_envelope', fatRoll, `2x cash (${take})`);
        }
      }
      let soldierCut = 0;
      if (second) { soldierCut = Math.floor(take * SOLDIERS.CUT_BPS / 10000); take -= soldierCut; }
      const ptBuff = primeTimeActiveBuffs(nowMs);
      const eraBonus = await activeMonumentEraBonus(client, ch.loc, h.owned?.gangId || null);
      const crimeEstateBonuses = estateBonusesFromOwned(h.owned);
      const refEffects = await activeReferendumEffects(client);
      const seasonCrimeRepMult = Number((seasonModOf() as { crimeRepMult?: number }).crimeRepMult || 1);
      const refCrimeRepMult = refEffects.blackoutSpotlight && seasonCrimeRepMult <= 1 ? 1.10 : 1;
      const synergyRepMult = (synergyIds.has('arsonists_alibi') ? 1.12 : 1)
        * (synergyIds.has('dockside_fence') ? 1.06 : 1)
        * (synergyIds.has('shadow_broker') ? 1.15 : 1)
        * (synergyIds.has('night_sovereign') ? 1.12 : 1);
      const hairTriggerRepMult = c.lvl >= 35 && Number(h.owned?.items?.mod_hairtrigger || 0) > 0 ? 1.08 : 1;
      const rep = Math.round(
        c.respect * (ev.crimeRep || 1) * ap.repMult * boostRepMult * Number(hotLootFx.repMult || 1)
        * ptBuff.crimeRepMult * eraBonus.crimeRepMult * crimeEstateBonuses.crimeAndTradePrestigeMult
        * seasonCrimeRepMult * refCrimeRepMult * synergyRepMult * hairTriggerRepMult * (lockPerfectBonus ? 1.15 : 1)
        * cashAuctionPerks.crimeRespectMult,
      ) + streakRepBonus;
      let cleanHandsOut: { nailed: boolean; streak: number; best: number; rank: string } | null = null;
      if (sparkNailed || (minigameResult?.completed && !minigameResult?.autoCracked && Number(minigameResult.mistakes) === 0)) {
        const nextCleanStreak = curCleanStreak + 1;
        const nextCleanBest = Math.max(Number(h.acct?.clean_streak_best || 0), nextCleanStreak);
        await client.query(
          'UPDATE account_persistent SET clean_streak=$2, clean_streak_best=$3 WHERE account_id=$1',
          [ch.account_id, nextCleanStreak, nextCleanBest],
        );
        if (h.acct) {
          h.acct.clean_streak = nextCleanStreak;
          h.acct.clean_streak_best = nextCleanBest;
        }
        cleanHandsOut = {
          nailed: true,
          streak: nextCleanStreak,
          best: nextCleanBest,
          rank: cleanHandsRankOf(nextCleanBest).title,
        };
      } else if (spark && !spark.nailed) {
        cleanHandsOut = {
          nailed: false,
          streak: curCleanStreak,
          best: Number(h.acct?.clean_streak_best || 0),
          rank: cleanHandsRankOf(Number(h.acct?.clean_streak_best || 0)).title,
        };
      }
      let restedUsed = 0;
      if (isHuman && restedPool >= 1) {
        restedUsed = Math.min(Math.floor(restedPool), rep);
        restedPool = Math.max(0, restedPool - restedUsed);
        ch.rested_respect = restedPool;
      }
      const isFirstCrime = Number(ch.lc_crime || 0) === 0;
      ch.cash = Number(ch.cash) + take; gainRespect(h, ch, rep + restedUsed); ch.lc_crime += 1;
      const postLvl = levelOf(Number(ch.respect));
      const lastPushMs = tactRow?.push_luck_last_at ? new Date(tactRow.push_luck_last_at).getTime() : 0;
      const hotStreakPushReady = postLvl >= 16 && nextStreak >= 3 && (!lastPushMs || (nowMs - lastPushMs) >= 3600_000);
      const pushLuckEligible = (postLvl <= 15 || hotStreakPushReady) && take > 0;
      const pushLuckCap = postLvl <= 15 ? 2500 : 12000;
      const pushLuckPot = pushLuckEligible ? Math.min(pushLuckCap, Math.max(30, take)) : 0;
      const pushLuckUntil = pushLuckEligible ? new Date(nowMs + 60_000) : null;
      await client.query(
        `INSERT INTO character_tactical_state (actor_id, crime_streak, buzz_jobs_left, push_luck_until, push_luck_crime, push_luck_pot, favor_jobs_left, last_crime_loc)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (actor_id) DO UPDATE SET crime_streak=$2, buzz_jobs_left=$3, push_luck_until=$4, push_luck_crime=$5, push_luck_pot=$6, favor_jobs_left=$7, last_crime_loc=$8`,
        [String(ch.id), nextStreak, nextBoostJobsLeft, pushLuckUntil, pushLuckEligible ? c.id : null, pushLuckPot, nextFavorJobsLeft, ch.loc],
      );
      if (h.owned?.tactical) {
        h.owned.tactical.crimeStreak = nextStreak;
        h.owned.tactical.jobsLeft = nextBoostJobsLeft;
        h.owned.tactical.favorJobsLeft = nextFavorJobsLeft;
      }
      const funded = markRow ? await takeFromMark(client, h, ch, markRow, take) : 0;
      if (funded > 0)
        await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: funded, reason: 'crime:take', counterparty: markRow.id });
      if (take - funded > 0)
        await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: take - funded, reason: `crime:${c.id}` });
      // Wave 10: High-tier scores (Lv50+) draw direct Federal Scrutiny even at moderate heat,
      // activating wealth-scaled LAW bribes, lawyer retainers, and Family Foundations.
      if (Number(c.lvl || 0) >= 50) {
        const directExp = Math.min(45, 16 + Math.floor((Number(c.lvl) - 50) * 0.45));
        const fMult = foundationBleedMult(Number(h.owned?.gang?.foundation || 0));
        const cutMult = Number(h.owned?.estateBonuses?.scrutinyCutMult || 1);
        const effExp = Math.max(4, Math.round((directExp / Math.max(1, fMult)) * cutMult));
        ch.heat_exposure = Number(ch.heat_exposure || 0) + effExp;
        if (ch.heat_exposure >= LAW.INDICT_AT && !ch.indicted_at) {
          ch.indicted_at = new Date();
          ch._indicted = true;
        }
      }
      const pCrate = Math.min(0.65, (0.18 + c.nerve * 0.012) * (ev.cbMult || 1) * (held.includes('docks') ? 1.5 : 1) * ap.crateMult * Number(hotLootFx.crateMult || 1) * (synergyIds.has('dockside_fence') ? 1.15 : 1));
      let crates = 0;
      const firstCrimeBonusAllowed = isHuman && isFirstCrime
        ? await takeAccountDailyClaim(client, ch.account_id, 0, 'starter', 'first_crime')
        : false;
      const guaranteedCrate = firstCrimeBonusAllowed || fireHit;
      if (guaranteedCrate || Math.random() < pCrate) {
        crates = Math.max(firstCrimeBonusAllowed ? FIRST_SESSION_GRACE.FIRST_CRIME_GUARANTEE_CB : 1, Math.min(3, 1 + Math.floor(c.nerve / 12)));
        ch.cb = Number(ch.cb || 0) + crates;
        await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: crates, reason: `crime:${c.id}:cb` });
      }
      let starterDrop: DomainValue = null;
      if (firstCrimeBonusAllowed) {
        await client.query(
          `INSERT INTO character_items (character_id, item_id, qty) VALUES ($1, $2, 1)
           ON CONFLICT (character_id, item_id) DO UPDATE SET qty = character_items.qty + 1`,
          [ch.id, FIRST_SESSION_GRACE.FIRST_CRIME_GUARANTEE_ITEM],
        );
        if (h.owned?.items) {
          h.owned.items[FIRST_SESSION_GRACE.FIRST_CRIME_GUARANTEE_ITEM] =
            (h.owned.items[FIRST_SESSION_GRACE.FIRST_CRIME_GUARANTEE_ITEM] || 0) + 1;
        }
        starterDrop = { item: FIRST_SESSION_GRACE.FIRST_CRIME_GUARANTEE_ITEM, name: 'Hip Flask', crates };
      }
      let makingsDrop: DomainValue = null;
      if (Math.random() < 0.15 * ap.makingsMult * Number(hotLootFx.makingsMult || 1)) {
        const unlocked = DRUGS.filter((d: DomainValue) => tradeRankIdx(Number(ch.trade_rep || 0)) >= d.unlock);
        if (unlocked.length) {
          const d = unlocked[Math.floor(Math.random() * unlocked.length)];
          const n = Math.min(4, 1 + Math.floor(c.nerve / 10));
          h.owned.makings[d.id] = (h.owned.makings[d.id] || 0) + n;
          makingsDrop = { drug: d.id, qty: n };
        }
      }
      await h.rngLog(client, ch.id, `crime:${c.id}`, roll, favorApplies ? `success favor+${favorSuccessBonus}` : 'success');
      await h.track(client, ch.account_id, 'crime_attempt', { id: c.id, success: true, approach: ap.id });
      await h.bumpDaily(client, ch.id, 'crime');
      await bumpFamilyTask(client, h, 'crime', 1);
      await bumpMastery(client, h, ch, 'larceny', 'crime'); // THE TRADES — a pulled job is the larceny grind
      if (lockPerfectBonus) await bumpMastery(client, h, ch, 'larceny', 'crime'); // Clean L35+ Signal Lock doubles Larceny progression
      await bumpCrewObjective(client, h, ch, { crimes: 1, earn: take }); // THE CREW OBJECTIVE — a job feeds the crimes/earn goals
      await logCollect(client, ch.account_id, 'crimes', c.id); // THE COLLECTION — first pull of each job
      let crackedUntilIso: string | null = null;
      if (crimeRequiresMinigame(c) && minigameResult && minigameResult.completed && !minigameResult.autoCracked && Number(minigameResult.mistakes) === 0) {
        const cpCur = (await client.query(
          'SELECT clean_wins, cracked_until FROM crime_cracked_patterns WHERE account_id=$1 AND crime_id=$2 FOR UPDATE',
          [ch.account_id, c.id],
        )).rows[0];
        const nextClean = Number(cpCur?.clean_wins || 0) + 1;
        const justCracked = nextClean >= 3 && nextClean % 3 === 0;
        const nextUntil = justCracked ? new Date(Date.now() + 60 * 60 * 1000) : (cpCur?.cracked_until || null);
        if (cpCur) {
          await client.query(
            'UPDATE crime_cracked_patterns SET clean_wins=$3, cracked_until=$4, updated_at=now() WHERE account_id=$1 AND crime_id=$2',
            [ch.account_id, c.id, nextClean, nextUntil],
          );
        } else {
          await client.query(
            'INSERT INTO crime_cracked_patterns (account_id, crime_id, clean_wins, cracked_until, updated_at) VALUES ($1, $2, $3, $4, now())',
            [ch.account_id, c.id, nextClean, nextUntil],
          );
        }
        if (justCracked && nextUntil) crackedUntilIso = new Date(nextUntil).toISOString();
      }
      const soldier = second ? await soldierResult(client, h, ch, second, { success: true }) : null;
      let clue: DomainValue = null;
      const quietIntelMult = ap.id === 'quiet' ? HOT_LOOT_CONFIG.QUIET_INTEL_MULT : 1;
      const larcenyClueMult = hasMasteryUnlock(h.owned, 'larceny', 30) ? 1.20 : 1;
      try {
        const clueP = (process.env.CLUE_DROP_P != null ? Number(process.env.CLUE_DROP_P) : CLUES.DROP_P) * quietIntelMult * larcenyClueMult;
        const clueRoll = Math.random();
        if (!(ch.clue_at && new Date(ch.clue_at) > new Date()) && clueRoll < clueP) {
          if (clueSavepoints === null) {
            try { await client.query('SAVEPOINT clue_probe'); await client.query('RELEASE SAVEPOINT clue_probe'); clueSavepoints = true; }
            catch { clueSavepoints = false; }
          }
          if (clueSavepoints) await client.query('SAVEPOINT clue_drop');
          try {
            const held = (await client.query('SELECT 1 FROM clue_scrolls WHERE character_id=$1', [ch.id])).rows[0];
            if (!held) {
              const salt = newClueSalt();
              const tier = rollClueTier(Math.random());
              const nSteps = tier.steps;
              await client.query('INSERT INTO clue_scrolls (character_id, salt, step, steps, tier) VALUES ($1,$2,1,$3,$4)', [ch.id, salt, nSteps, tier.id]);
              await h.rngLog(client, ch.id, 'clue:drop', clueRoll, `${tier.id} scroll dropped (${nSteps} steps)`);
              clue = { steps: nSteps, tier: tier.id, tierName: tier.name, riddle: cluePuzzleOf(salt, 1).riddle };
              await notify(client, ch.id, 'clue_found', clue);
            }
            if (clueSavepoints) await client.query('RELEASE SAVEPOINT clue_drop');
          } catch (e: DomainValue) {
            if (clueSavepoints) await client.query('ROLLBACK TO SAVEPOINT clue_drop').catch(() => {});
            clue = null;
          }
        }
      } catch { /* the trail is a bonus, never a blocker */ }
      let insideTip: DomainValue = null;
      await withSavepoint(
        client,
        'crime_inside_tip',
        async () => {
          const fpBonus = process.env.INSIDE_TIP_P == null && ch.loc === flashpointOf().districtId
            ? FLASHPOINT.INSIDE_TIP_BONUS_P : 0;
          const tipP = ((process.env.INSIDE_TIP_P != null ? Number(process.env.INSIDE_TIP_P) : CRIME_SYNERGY.INSIDE_TIP_DROP_P) + fpBonus) * quietIntelMult;
          if ((c.lvl >= CRIME_SYNERGY.INSIDE_TIP_MIN_CRIME_LVL || fireHit) && !hasActiveInsideTip(ch) && (fireHit || Math.random() < tipP)) {
            const others = DISTRICTS.filter((d: DomainValue) => d.id !== ch.loc);
            const targetDist = others[Math.floor(Math.random() * others.length)] || DISTRICTS[0];
            const tipUntil = new Date(Date.now() + CRIME_SYNERGY.INSIDE_TIP_MS);
            await client.query('UPDATE characters SET inside_tip_district=$2, inside_tip_until=$3 WHERE id=$1', [ch.id, targetDist.id, tipUntil]);
            ch.inside_tip_district = targetDist.id;
            ch.inside_tip_until = tipUntil;
            insideTip = { districtId: targetDist.id, name: targetDist.name, expiresAt: tipUntil.toISOString() };
          }
        },
        undefined,
      );
      let hotLootResult: DomainValue = null;
      let turfMomentum = 0;
      let drugPulseSurge = false;
      if (ap.id === 'loud') {
        const keepsakePity = Math.max(0, Math.floor(Number(h.owned?.keepsakeBonuses?.extraHotLootPity || 0)));
        const postCrimeLvl = levelOf(Number(ch.respect || 0));
        const endgameFx = endgameMilestonesOf(postCrimeLvl);
        let sovDropBonus = 0;
        let numbersAuraBonus = 0;
        if (h.owned?.gangId && held.includes(ch.loc)) {
          await withSavepoint(
            client,
            'crime_sov_aura',
            async () => {
              const sovRow = (await client.query(
                'SELECT tier, upkeep_at FROM sov_structures WHERE district_id=$1 AND gang_id=$2 LIMIT 1',
                [ch.loc, h.owned.gangId],
              )).rows[0];
              if (sovRow && (nowMs - new Date(sovRow.upkeep_at).getTime() <= 3 * 86400_000)) {
                sovDropBonus = Number(sovRow.tier || 1) >= 4 ? 0.15 : 0.10;
              }
            },
            undefined,
          );
        }
        if (h.owned?.gangId) {
          await withSavepoint(
            client,
            'crime_numbers_aura',
            async () => {
              const trRow = (await client.query(
                'SELECT kind, upkeep_at FROM territory_rackets WHERE district_id=$1 AND owner_gang=$2 LIMIT 1',
                [ch.loc, h.owned.gangId],
              )).rows[0];
              if (trRow?.kind === 'numbers' && (nowMs - new Date(trRow.upkeep_at).getTime() < CONSTANTS.TERRITORY_UPKEEP_COLD_MS)) {
                numbersAuraBonus = 0.05;
              }
            },
            undefined,
          );
        }
        let pulseDropBonus = 0;
        await withSavepoint(
          client,
          'crime_district_pulse',
          async () => {
            const pulseRow = (await client.query(
              'SELECT drug_dealt FROM district_pulse WHERE district=$1 AND price_block=$2',
              [ch.loc, priceBlock(nowMs)],
            )).rows[0];
            if (Number(pulseRow?.drug_dealt || 0) >= 40) {
              pulseDropBonus = 0.10;
              drugPulseSurge = true;
            }
          },
          undefined,
        );
        hotLootResult = await withSavepoint(
          client,
          'crime_hot_loot',
          () => rollLoudHotLoot(client, h, ch, {
            level: postCrimeLvl,
            heat: Number(ch.heat || 0),
            crimeStreak: nextStreak,
            isHuman,
            won: true,
            dropBonus: ptBuff.hotLootDropBonus + eraBonus.districtHotLootBonus + sovDropBonus + numbersAuraBonus + pulseDropBonus + Math.max(0, crimeEstateBonuses.hotLootLuckMult - 1) + endgameFx.hotLootDropBonus + (synergyIds.has('arsonists_alibi') ? 0.25 : 0),
            extraPity: ptBuff.hotLootPityBonus + keepsakePity + endgameFx.hotLootPityBonus + (sparkNailed ? 1 : 0) + (lockPerfectBonus ? 1 : 0),
            nowMs,
          }),
          null,
        );
        if (h.owned?.gangId) {
          const mTotal = await recordTurfMomentum(client, h.owned.gangId, ch.loc, 2);
          if (mTotal > 0) turfMomentum = 2;
        }
      }
      return { ok: true, success: true, approach: ap.id, take, rep, crates, makingsDrop, clue,
        ...(hotLootResult?.drop ? { hotLootDrop: hotLootResult.drop } : {}),
        ...(hotLootResult ? { hotLootPity: { pity: hotLootResult.pity, max: hotLootResult.pityMax, triggered: hotLootResult.pityTriggered } } : {}),
        ...(drugPulseSurge ? { drugPulseSurge: true } : {}),
        ...(turfMomentum > 0 ? { turfMomentum } : {}),
        ...(insideTip ? { insideTip } : {}),
        ...(crackedUntilIso ? { crackedUntil: crackedUntilIso } : {}),
        ...(fatEnvelope ? { fatEnvelope: true } : {}),
        ...(vaultFatigueMult < 1 ? { vaultFatigueMult, vaultRepeatCount } : {}),
        ...(hotHand ? { hotHand } : {}),
        ...(rankLapActive ? { rankLap: true } : {}),
        ...(hotCrimeMatch ? { hotCrime: true } : {}),
        ...(restedUsed > 0 ? { rested: { used: restedUsed, left: Math.floor(restedPool) } } : {}),
        ...(starterDrop ? { starterDrop } : {}),
        ...(boostState ? { boostApplied: boostState.kind } : {}),
        ...(pushLuckEligible ? {
          pushLuck: {
            available: true,
            hotStreak: postLvl >= 16,
            expiresInSeconds: 60,
            winPct: 58,
            potentialBonus: Math.max(25, Math.min(pushLuckCap, Math.round(pushLuckPot * 0.85))),
            bustFine: Math.floor(pushLuckPot * 0.60),
          },
        } : {}),
        crimeStreak: nextStreak,
        cooldownMs: effectiveCdMs,
        ...(synergies.length ? { synergies: synergies.map((s) => ({ id: s.id, name: s.name })) } : {}),
        ...(cleanHandsOut ? { cleanHands: cleanHandsOut } : {}),
        victim: mark, markTook: funded, soldier: soldier ? { ...soldier, cut: soldierCut } : null,
        ...extra };
    }
    await client.query(
      `INSERT INTO character_tactical_state (actor_id, crime_streak, buzz_jobs_left, push_luck_until, push_luck_crime, push_luck_pot, last_crime_loc)
       VALUES ($1, 0, $2, NULL, NULL, 0, $3)
       ON CONFLICT (actor_id) DO UPDATE SET crime_streak=0, buzz_jobs_left=$2, push_luck_until=NULL, push_luck_crime=NULL, push_luck_pot=0, last_crime_loc=$3`,
      [String(ch.id), nextBoostJobsLeft, ch.loc],
    );
    if (curCleanStreak > 0) {
      await client.query('UPDATE account_persistent SET clean_streak=0 WHERE account_id=$1', [ch.account_id]);
      if (h.acct) h.acct.clean_streak = 0;
    }
    if (h.owned?.tactical) {
      h.owned.tactical.crimeStreak = 0;
      h.owned.tactical.jobsLeft = nextBoostJobsLeft;
    }
    if (cc != null && (ap.id === 'quiet' || ap.id === 'standard') && cc >= 7) {
      ch.heat = Math.max(0, Number(ch.heat || 0) - 1);
    }
    const alleySlip = isHuman && lvl <= FIRST_SESSION_GRACE.NO_JAIL_MAX_LVL;
    const ghostLedgerCdClear = !tactRow?.ghost_ledger_used_at
      || (nowMs - new Date(tactRow.ghost_ledger_used_at).getTime()) >= 30 * 60 * 1000;
    const ghostLedgerSaved = !alleySlip && !rankLapActive && synergyIds.has('ghost_ledger') && ghostLedgerCdClear;
    if (ghostLedgerSaved) {
      ch.heat = Math.max(0, Number(ch.heat || 0) - 5);
      await client.query(
        `INSERT INTO character_tactical_state (actor_id, ghost_ledger_used_at)
         VALUES ($1, now())
         ON CONFLICT (actor_id) DO UPDATE SET ghost_ledger_used_at=now()`,
        [String(ch.id)],
      );
    }
    const baseJail = c.jail > 0 ? Math.max(c.jail, PACING.CRIME_JAIL_FLOOR_S) : 0;
    const rookieGrace = (h?.acct && !h.acct.agent_flag && lvl < FIRST_SESSION_GRACE.MAX_LEVEL) ? FIRST_SESSION_GRACE.JAIL_MULT : 1;
    const jailS = (alleySlip || rankLapActive || ghostLedgerSaved) ? 0 : Math.round(baseJail * (ev.jailMult || 1) * (rIdx >= 5 ? 0.8 : 1) * ap.jailMult
      * Number(hotLootFx.jailMult || 1)
      * (synergyIds.has('arsonists_alibi') ? 1.25 : 1)
      * skillMult(h, 'getaway', SKILLS.FX.JAIL_MULT)
      * masteryFx(h, 'larceny') // TRADES perk (pacing — stacks with getaway; flagged in BALANCE)
      * pathFx(ch, 'jailStint') // PATHS v2 — the Kitchen's handicap (the Bureau knows a cook)
      * (second?.trait === 'wheelman' ? Math.max(0, 1 - soldierFxOf(second)) : 1)
      * (getawayCar ? CRIME_SYNERGY.GETAWAY_JAIL_MULT : 1)
      * rookieGrace);
    if (jailS > 0) {
      await client.query(
        `INSERT INTO character_tactical_state (actor_id, favor_jobs_left, favor_bonus, favor_max_lvl)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (actor_id) DO UPDATE SET favor_jobs_left=$2, favor_bonus=$3, favor_max_lvl=$4`,
        [String(ch.id), CRIME_FAVOR.JOBS, CRIME_FAVOR.BONUS, c.lvl],
      );
      if (h.owned?.tactical) {
        h.owned.tactical.favorJobsLeft = CRIME_FAVOR.JOBS;
        h.owned.tactical.favorBonus = CRIME_FAVOR.BONUS;
        h.owned.tactical.favorMaxLvl = c.lvl;
      }
    } else if (favorApplies) {
      await client.query(
        `INSERT INTO character_tactical_state (actor_id, favor_jobs_left) VALUES ($1, $2)
         ON CONFLICT (actor_id) DO UPDATE SET favor_jobs_left=$2`,
        [String(ch.id), nextFavorJobsLeft],
      );
      if (h.owned?.tactical) h.owned.tactical.favorJobsLeft = nextFavorJobsLeft;
    }
    if (alleySlip) {
      ch.heat = Math.min(100, Number(ch.heat || 0) + FIRST_SESSION_GRACE.ALLEY_SLIP_HEAT);
    }
    let getawayUsed: DomainValue = null;
    if (getawayCar && !alleySlip) {
      const prevDmg = Number(getawayCar.dmg || 0);
      const wheelSave = ch.path === 'wheel' && lvl >= 25 && prevDmg < 70;
      const nextDmg = Math.min(95, prevDmg + (wheelSave ? 25 : CRIME_SYNERGY.GETAWAY_BUST_DMG));
      await client.query('UPDATE cars SET dmg=$2 WHERE id=$1', [getawayCar.id, nextDmg]);
      getawayCar.dmg = nextDmg;
      if (!wheelSave) {
        await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1', [ch.id]);
        ch.getaway_car_id = null;
      }
      getawayUsed = { carId: getawayCar.id, name: carOf(getawayCar.model_id)?.name || getawayCar.model_id, damage: nextDmg, ...(wheelSave ? { wheelSaved: true } : {}) };
    }
    if (jailS > 0) ch.jail_until = new Date(Date.now() + jailS * 1000);
    await h.rngLog(client, ch.id, `crime:${c.id}`, roll, favorApplies ? `fail favor+${favorSuccessBonus}` : 'fail');
    await h.track(client, ch.account_id, 'crime_attempt', { id: c.id, success: false, approach: ap.id });
    const soldier = second ? await soldierResult(client, h, ch, second, { success: false, cause: 'busted on a job' }) : null;
    let hotLootFailPity: DomainValue = null;
    if (ap.id === 'loud') {
      const keepsakePity = Math.max(0, Math.floor(Number(h.owned?.keepsakeBonuses?.extraHotLootPity || 0)));
      const endgameFx = endgameMilestonesOf(lvl);
      await withSavepoint(
        client,
        'crime_hot_loot_pity',
        async () => {
          const pr = await rollLoudHotLoot(client, h, ch, {
            level: lvl,
            heat: Number(ch.heat || 0),
            crimeStreak: 0,
            isHuman,
            won: false,
            extraPity: keepsakePity + endgameFx.hotLootPityBonus,
            nowMs,
          });
          hotLootFailPity = { pity: pr.pity, max: pr.pityMax, triggered: false };
        },
        undefined,
      );
    }
    return { ok: true, success: false, approach: ap.id, jailSeconds: jailS, victim: mark, soldier,
      ...(hotLootFailPity ? { hotLootPity: hotLootFailPity } : {}),
      ...(alleySlip ? { alleySlip: true } : {}),
      ...(rankLapActive ? { rankLap: true } : {}),
      ...(jailS > 0 ? { fixerFavorGranted: { jobsLeft: CRIME_FAVOR.JOBS, bonus: CRIME_FAVOR.BONUS, maxLvl: c.lvl } } : {}),
      ...(getawayUsed ? { getawayUsed } : {}),
      ...(ghostLedgerSaved ? { ghostLedgerSaved: true } : {}),
      ...(synergies.length ? { synergies: synergies.map((s) => ({ id: s.id, name: s.name })) } : {}),
      crimeStreak: 0,
      cooldownMs: effectiveCdMs,
      ...extra };
}

export function quoteCrime(ch: CharacterRecord, h: DomainValue, crime: DomainValue, approach = 'standard') {
  const ap: DomainValue = M3.CRIME_APPROACHES[approach as keyof typeof M3.CRIME_APPROACHES] || M3.CRIME_APPROACHES.standard;
  const lvl = levelOf(Number(ch.respect || 0));
  const rank = rankIdxOf(lvl);
  const ev: DomainValue = cityEventOf(dayOf());
  const cc = ch.gun != null ? gunConcealOf(ch.gun) : null;
  const loudGunPayMult = (cc != null && ap.id === 'loud' && cc <= 4) ? 1 + (5 - cc) * 0.025 : 1;
  const isHot = hotCrimeOf(dayOf(), lvl)?.id === crime.id;
  const payMult = (rank >= 1 ? 1.05 : 1) * (rank >= 8 ? 1.10 : 1)
    * roleMultOf(h?.owned?.gangRole) * (ev.jobPay || 1) * ap.payMult * (ap.id === 'loud' ? (M3.CRIME_LOUD_CASH_PREMIUM ?? 1) : 1)
    * loudGunPayMult
    * (hasActiveInsideTip(ch, ch.loc) ? CRIME_SYNERGY.INSIDE_TIP_CASH_MULT : 1)
    * (isHot ? HOT_CRIME.CASH_MULT : 1);
  return {
    cashRange: {
      lowerBound: Math.floor(Number(crime.cash[0]) * payMult),
      upperBound: Math.floor(Number(crime.cash[1]) * payMult),
    },
    ...(isHot ? { hotCrime: true } : {}),
  };
}

// ── §7.3 TRAIN ──
export async function train(ch: CharacterRecord, stat: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (!['muscle', 'cunning', 'speed'].includes(stat)) throw new GameError('bad_stat', 'No such stat.');
  if (jailed(ch)) throw new GameError('jailed', 'No gym in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — rest before hitting the gym.");
  if (safeHoused(ch)) throw new GameError('safe', 'No gym sessions from a safehouse — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep off the gym floor.");
  const reps = opts?.reps != null
    ? parseStrictInt(opts.reps, { code: 'bad_reps', message: 'Gym sets run 1 to 3 reps.', min: 1, max: 3 })
    : 1;
  const needEnergy = PACING.TRAIN_ENERGY * reps;
  if (Number(ch.energy) < needEnergy) throw new GameError('energy', `Need ${needEnergy} energy to train${reps > 1 ? ` (${reps}× heavy set)` : ''}.`);
  const trainLvl = levelOf(Number(ch.respect || 0));
  const rookieGymCd = !h?.acct?.agent_flag && trainLvl <= FIRST_SESSION_GRACE.TRAIN_CD_MAX_LVL
    ? FIRST_SESSION_GRACE.TRAIN_CD_MS : PACING.TRAIN_CD_MS;
  const trainCd = Number(process.env.TRAIN_CD_MS ?? rookieGymCd);
  const gymCool = trainCd > 0 ? coolLeft(ch.train_at) : 0;
  if (gymCool)
    throw new GameError('cooldown', `The body needs a minute. Back to the gym in ${coolWait(gymCool)}.`, { cooldownSeconds: gymCool });
  ch.energy = Number(ch.energy) - needEnergy;
  const totalCd = trainCd * reps;
  const trainAt = new Date(Date.now() + totalCd);
  await client.query('UPDATE characters SET train_at=$2 WHERE id=$1', [ch.id, trainAt]);
  ch.train_at = trainAt;
  const tactTrain = (await client.query('SELECT ancestor_peak_stats FROM character_tactical_state WHERE actor_id=$1', [String(ch.id)])).rows[0];
  const ancestorPeak = Number(tactTrain?.ancestor_peak_stats || 0);
  const catchupCeiling = Math.floor(ancestorPeak * 0.6);
  let totalGain = 0;
  let ancestorCatchup = false;
  for (let i = 0; i < reps; i++) {
    const curStat = Number(ch[stat] || 0);
    let gain = Math.max(1, Math.round((1 + Math.random() * 2) * (200 / (200 + curStat))));
    const curTotal = Number(ch.muscle || 0) + Number(ch.cunning || 0) + Number(ch.speed || 0);
    if (ancestorPeak > 0 && curTotal < catchupCeiling) {
      gain *= 2;
      ancestorCatchup = true;
    }
    ch[stat] = curStat + gain;
    totalGain += gain;
    await h.bumpDaily(client, ch.id, 'train');
  }
  return { ok: true, stat, gain: totalGain, ...(reps > 1 ? { reps } : {}), ...(ancestorCatchup ? { ancestorCatchup: true } : {}), nextTrainSeconds: totalCd > 0 ? Math.ceil(totalCd / 1000) : 0 };
}

// ── §5.1 HEAL ──
export function healCostOf(ch: CharacterRecord, owned: DomainValue = {}) {
  const lvl = levelOf(Number(ch.respect));
  const chinLvl = disciplineLvlOf(Number(owned.disciplines?.conditioning || 0));
  const chin = Math.max(REGIMEN.CONDITIONING_FLOOR, 1 - REGIMEN.CONDITIONING_BPS * (chinLvl - 1) / 10000);
  const brickDiaryMult = diaryPerksOf(owned.diaries).brickHealMult;
  const muscleL40Mult = hasMasteryUnlock(owned, 'muscle', 40) ? 0.85 : 1;
  const triadHealMult = hasTriadSynergy(
    { muscle: effectiveStat(ch, 'muscle', owned), cunning: effectiveStat(ch, 'cunning', owned), speed: effectiveStat(ch, 'speed', owned) },
    owned,
    'unbreakable_boss',
  ) ? 0.90 : 1;
  return Math.floor((100 - Math.floor(Number(ch.health))) * 15 * (rankIdxOf(lvl) >= 4 ? 0.9 : 1)
    * skillMult({ owned }, 'doctors_friend', SKILLS.FX.DOC_MULT)
    * npcMult({ owned }, 'doc', 1, UNDERWORLD.FX.DOC_MULT)
    * chin
    * brickDiaryMult
    * muscleL40Mult
    * triadHealMult
    * pathFx(ch, 'healCost')); // PATHS v2 — the Ring's handicap (a brawler's medical bills)
}
export async function heal(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', 'No seeing the Doc from solitary confinement.');
  if (safeHoused(ch)) throw new GameError('safe', "The Doc doesn't make house calls to a safehouse — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep off the Doc's ledger.");
  const cost = healCostOf(ch, h.owned);
  if (cost <= 0) throw new GameError('healthy', 'Already healthy.');
  if (Number(ch.cash) < cost) throw new GameError('cash', `The Doc wants ${usd(cost)}.`);
  const healed = 100 - Math.floor(Number(ch.health));
  ch.cash = Number(ch.cash) - cost; ch.health = 100;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'heal' });
  await bumpStanding(client, h, ch, 'doc', 2, { action: 'heal' }); // doing business with the Doc
  return { ok: true, cost, healed, health: 100 };
}

// ── §7.4 CHECK-IN ──
function checkinStateOf(ch: CharacterRecord, acct: DomainValue = {}) {
  const characterDay = Number(ch.checkin_day) || 0;
  const accountDay = Number(acct.checkin_day) || 0;
  if (characterDay > accountDay) return { day: characterDay, streak: Number(ch.streak) || 0 };
  if (accountDay > characterDay) return { day: accountDay, streak: Number(acct.checkin_streak) || 0 };
  return { day: accountDay,
    streak: Math.max(Number(ch.streak) || 0, Number(acct.checkin_streak) || 0) };
}

export function checkinQuoteOf(ch: CharacterRecord, acct: DomainValue = {}, today = dayOf(), claimedToday = false, freezeCoveredToday = false) {
  if (typeof acct === 'number') { today = acct; acct = {}; }
  const lvl = levelOf(Number(ch.respect));
  const payAt = (s: DomainValue) => 250 * lvl + 100 * lvl * Math.min(s, 7);
  const state = checkinStateOf(ch, acct);
  const cur = state.streak;
  const freezes = Math.max(0, Number(acct?.streak_freezes || 0));
  const done = state.day >= today || claimedToday;
  const freezeCovers = !done && state.day === today - 2 && cur > 0 && (freezes > 0 || freezeCoveredToday);
  const streak = done ? cur : ((state.day === today - 1 || freezeCovers) ? cur + 1 : Math.max(1, Math.floor(cur / 2)));
  return { done, streak,
    pay: done ? null : payAt(streak),
    next: streak < 7 ? payAt(streak + 1) : null,
    streakFreezes: freezes,
    ...(freezeCovers && !freezeCoveredToday ? { freezeWillApply: true } : {}),
    ...(!done && streak < cur ? { lapsed: cur } : {}) };
}
export async function checkin(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  const today = dayOf();
  let freezeCoveredToday = Boolean(opts?.freezeCovered);
  if (!freezeCoveredToday) {
    const usedRow = (await client.query(
      "SELECT 1 FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='streak_freeze' AND claim_id='used' LIMIT 1",
      [ch.account_id, today],
    )).rows[0];
    if (usedRow) freezeCoveredToday = true;
  }
  const q = checkinQuoteOf(ch, h.acct, today, !!h.owned?.checkinClaimed, freezeCoveredToday);
  if (q.done) throw new GameError('done', 'Already checked in today.');
  if (!await takeAccountDailyClaim(client, ch.account_id, today, 'checkin', 'claim'))
    throw new GameError('done', 'Already checked in today.');
  if (h.owned) h.owned.checkinClaimed = true;
  if (q.freezeWillApply) {
    await client.query(
      'UPDATE account_persistent SET streak_freezes = GREATEST(0, COALESCE(streak_freezes, 0) - 1) WHERE account_id=$1',
      [ch.account_id],
    );
    await takeAccountDailyClaim(client, ch.account_id, today, 'streak_freeze', 'used');
    h.acct.streak_freezes = Math.max(0, Number(h.acct.streak_freezes || 0) - 1);
  }
  const was = checkinStateOf(ch, h.acct).streak;
  ch.streak = q.streak; // miss halves, never zero — the rule lives in the quote, so both agree
  ch.checkin_day = today;
  h.acct.checkin_streak = q.streak;
  h.acct.checkin_day = today;
  const pay: DomainValue = q.pay;
  ch.cash = Number(ch.cash) + pay;
  const energyBefore = Number(ch.energy);
  const lvl = levelOf(Number(ch.respect));
  const maxE = energyCapOf(lvl, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h.acct, 'energy')) + estateBonusesFromOwned(h.owned).energyCapBonus;
  ch.energy = Math.max(energyBefore, Math.min(maxE, energyBefore + 20));
  const hasCrimeCurator = Boolean(h.owned?.curator100?.has?.('crimes')) || (await client.query(
    "SELECT 1 FROM account_collection_claims WHERE account_id=$1 AND category='crimes' AND tier=100 LIMIT 1",
    [ch.account_id],
  )).rows.length > 0;
  let nerveGained = 0;
  if (hasCrimeCurator) {
    const nerveBefore = Number(ch.nerve || 0);
    const maxN = nerveCapOf(lvl, h.owned?.disciplines, ladderFx(h.acct, 'nerve')) + 2;
    ch.nerve = Math.max(nerveBefore, Math.min(maxN, nerveBefore + 2));
    nerveGained = Math.max(0, Math.round(Number(ch.nerve) - nerveBefore));
  }
  h.acct.checkins_lifetime = Number(h.acct.checkins_lifetime || 0) + 1; // referral gate §7.13
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: pay, reason: 'checkin' });
  return { ok: true, pay, streak: ch.streak,
    next: q.next,
    energyGained: Math.max(0, Number(ch.energy) - energyBefore),
    ...(hasCrimeCurator ? { nerveGained } : {}),
    ...(ch.streak < was ? { wasStreak: was } : {}) };
}

// ── EARLY-GAME PUSH-YOUR-LUCK MICRO-BEAT (L1–L15) ──
// After any successful street job at level <= 15, players get a 60-second window to reach back in
// for one extra envelope before sirens pull up (58% win for +85% bonus cash + rep, 42% bust for
// a 60% fine into street_tax + 30s lockup). Server-authoritative, single-use, §10.4 ledgered.
export async function pushYourLuck(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'Sirens already caught up — no double-dipping from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "No pushing your luck from a safehouse — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const lvl = levelOf(Number(ch.respect));
  const tact = (await client.query(
    'SELECT push_luck_until, push_luck_crime, push_luck_pot, push_luck_last_at FROM character_tactical_state WHERE actor_id=$1 FOR UPDATE',
    [String(ch.id)],
  )).rows[0];
  const pot = Number(tact?.push_luck_pot || 0);
  const untilMs = tact?.push_luck_until ? new Date(tact.push_luck_until).getTime() : 0;
  if (!pot || untilMs <= Date.now()) {
    if (lvl > 15) {
      throw new GameError('level', 'Reach a 3+ Hot Streak to unlock your hourly Push-Your-Luck double-dip.');
    }
    throw new GameError('expired', 'The street cleared out — pull a fresh job to open a push-your-luck window.');
  }
  const wantFine = Math.floor(pot * 0.60);
  const liquidCash = Math.max(0, Math.floor(Number(ch.cash))) + Math.max(0, Math.floor(Number(ch.bank)));
  if (liquidCash < wantFine) {
    throw new GameError('cash', `Need at least ${usd(wantFine)} in pocket or bank to cover the bust risk.`);
  }
  await client.query(
    `UPDATE character_tactical_state
        SET push_luck_until=NULL, push_luck_crime=NULL, push_luck_pot=0,
            push_luck_last_at=CASE WHEN $2 THEN now() ELSE push_luck_last_at END
      WHERE actor_id=$1`,
    [String(ch.id), lvl > 15],
  );
  ch.heat = Math.min(100, Number(ch.heat || 0) + 3);
  const winP = process.env.PUSH_LUCK_P != null ? Number(process.env.PUSH_LUCK_P) : 0.58;
  const roll = Math.random();
  if (roll < winP) {
    const bonusCap = lvl <= 15 ? 2500 : 12000;
    const repCap = lvl <= 15 ? 12 : 45;
    const bonusCash = Math.max(25, Math.min(bonusCap, Math.round(pot * 0.85)));
    const bonusRep = Math.max(1, Math.min(repCap, Math.round(lvl * 0.8)));
    ch.cash = Number(ch.cash) + bonusCash;
    gainRespect(h, ch, bonusRep);
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: bonusCash, reason: 'crime:push_luck' });
    await h.rngLog(client, ch.id, 'crime:push_luck', roll, `win (+$${bonusCash}, +${bonusRep} rep)`);
    return { ok: true, win: true, crimeId: tact.push_luck_crime || null, bonusCash, bonusRep, heatAdded: 3 };
  }
  const fromPocket = Math.min(wantFine, Math.max(0, Math.floor(Number(ch.cash))));
  const fromBank = Math.min(wantFine - fromPocket, Math.max(0, Math.floor(Number(ch.bank))));
  const fine = fromPocket + fromBank;
  if (fine > 0) {
    ch.cash = Number(ch.cash) - fromPocket;
    ch.bank = Number(ch.bank) - fromBank;
    ch.bank_intransit = Math.min(Number(ch.bank_intransit || 0), Number(ch.bank));
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [fine]);
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fine, reason: 'crime:push_luck:bust' });
  }
  const jailSeconds = 30;
  ch.jail_until = new Date(Date.now() + jailSeconds * 1000);
  await h.rngLog(client, ch.id, 'crime:push_luck', roll, `bust (-$${fine}, ${jailSeconds}s lockup)`);
  return { ok: true, win: false, crimeId: tact.push_luck_crime || null, fine, jailSeconds, heatAdded: 3 };
}

export async function buyDinerCoffee(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, {
    hospCode: 'hosp',
    msgs: {
      jailed: 'No diner runs from lockup.',
      safe: "Can't make diner runs from a safehouse — surface first.",
      witpro: "You're in protective custody — keep off the counter.",
    },
  });
  const today = dayOf();
  const prevUsed = Math.max(
    Number(ch.diner_day || 0) === today ? Number(ch.diner_used || 0) : 0,
    Number(h.owned?.dinerUsed || 0),
  );
  if (prevUsed >= 2) throw new GameError('daily_cap', 'Two cups at the all-night counter is all your nerves can handle today.');
  const lvl = levelOf(Number(ch.respect));
  const maxE = energyCapOf(lvl, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h.acct, 'energy')) + estateBonusesFromOwned(h.owned).energyCapBonus;
  const maxN = nerveCapOf(lvl, h.owned?.disciplines, ladderFx(h.acct, 'nerve')) + (h.owned?.curator100?.has?.('crimes') ? 2 : 0);
  const curE = Number(ch.energy || 0);
  const curN = Number(ch.nerve || 0);
  if (curE >= maxE && curN >= maxN) throw new GameError('full', 'Your energy and nerve are already full.');
  const cost = 400;
  if (Number(ch.cash) < cost) throw new GameError('cash', `A cup of diner coffee runs ${usd(cost)}.`);
  let slotClaimed = 0;
  if (await takeAccountDailyClaim(client, ch.account_id, today, 'diner', 'cup1')) slotClaimed = 1;
  else if (await takeAccountDailyClaim(client, ch.account_id, today, 'diner', 'cup2')) slotClaimed = 2;
  else throw new GameError('daily_cap', 'Two cups at the all-night counter is all your nerves can handle today.');
  const used = Math.max(prevUsed + 1, slotClaimed);
  ch.cash = Number(ch.cash) - cost;
  ch.energy = Math.max(curE, Math.min(maxE, curE + 15));
  ch.nerve = Math.max(curN, Math.min(maxN, curN + 6));
  ch.diner_day = today;
  ch.diner_used = used;
  if (h.owned) h.owned.dinerUsed = used;
  const energyGained = Math.max(0, Math.round(Number(ch.energy) - curE));
  const nerveGained = Math.max(0, Math.round(Number(ch.nerve) - curN));
  await client.query('UPDATE characters SET diner_day=$2, diner_used=$3 WHERE id=$1', [ch.id, today, used]);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cost]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'diner:coffee' });
  return { ok: true, op: 'diner_coffee', cost, energyGained, nerveGained, remainingToday: Math.max(0, 2 - used) };
}

export async function claimSecondWind(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, {
    hospCode: 'hosp',
    msgs: {
      jailed: 'No second wind from lockup.',
      safe: "Can't catch a second wind from a safehouse — surface first.",
      witpro: "You're in protective custody — keep your head down.",
    },
  });
  const lvl = levelOf(Number(ch.respect));
  if (lvl > 12) throw new GameError('level', 'Second Wind is a rookie recovery perk for levels 1–12.');
  const today = dayOf();
  if (Number(ch.second_wind_day || 0) >= today || h.owned?.secondWindClaimed) throw new GameError('done', 'Already claimed your Second Wind today.');
  const curE = Number(ch.energy || 0);
  const curN = Number(ch.nerve || 0);
  if (!(curE < 15 || curN < 4)) throw new GameError('not_winded', 'Burn below 15 energy or 4 nerve before catching a Second Wind.');
  if (!await takeAccountDailyClaim(client, ch.account_id, today, 'second_wind', 'claim')) {
    throw new GameError('done', 'Already claimed your Second Wind today.');
  }
  const maxE = energyCapOf(lvl, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h.acct, 'energy')) + estateBonusesFromOwned(h.owned).energyCapBonus;
  const maxN = nerveCapOf(lvl, h.owned?.disciplines, ladderFx(h.acct, 'nerve')) + (h.owned?.curator100?.has?.('crimes') ? 2 : 0);
  ch.energy = Math.max(curE, Math.min(maxE, curE + 25));
  ch.nerve = Math.max(curN, Math.min(maxN, curN + 8));
  ch.second_wind_day = today;
  if (h.owned) h.owned.secondWindClaimed = true;
  const energyGained = Math.max(0, Math.round(Number(ch.energy) - curE));
  const nerveGained = Math.max(0, Math.round(Number(ch.nerve) - curN));
  await client.query('UPDATE characters SET second_wind_day=$2 WHERE id=$1', [ch.id, today]);
  return { ok: true, op: 'second_wind', energyGained, nerveGained };
}

// ── BANK & TRAVEL ──
export async function bank(ch: CharacterRecord, dir: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (dir !== 'deposit' && dir !== 'withdraw') throw new GameError('bad_dir', 'Choose deposit or withdraw.');
  if (jailed(ch)) throw new GameError('jailed', 'No banking from lockup.');
  if (dir === 'deposit' && hospitalized(ch)) throw new GameError('hosp', 'No depositing cash while laid up under the Doc.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no banking under marshal cover.");
  if (typeof amount !== 'number' && (typeof amount !== 'string' || !amount.trim())) {
    throw new GameError('amount', 'Positive amounts only.');
  }
  const rawAmount = Number(amount);
  if (!(Number.isSafeInteger(rawAmount) && rawAmount > 0)) {
    throw new GameError('amount', 'Positive amounts only.'); // rejects booleans, floats, Infinity, NaN, and unsafe integers
  }
  amount = rawAmount;
  let garnished = 0;
  let actualNetBanked = 0;
  if (dir === 'deposit') {
    if (safeHoused(ch))
      throw new GameError('safe', "The courier won't come to a safehouse — banking waits until you surface.");
    if (Number(ch.cash) < amount) throw new GameError('cash', 'Not that much in pocket.');
    const debt = Math.max(0, Math.floor(Number(ch.welsher_debt || 0)));
    if (debt > 0) garnished = Math.min(debt, Math.min(amount, Math.ceil(amount * 0.5)));
    const netDeposit = amount - garnished;
    actualNetBanked = netDeposit;
    ch.cash = Number(ch.cash) - amount;
    ch.bank = Number(ch.bank) + netDeposit;
    ch.bank_intransit = Number(ch.bank_intransit || 0) + netDeposit;
    ch.bank_intransit_at = new Date();
    if (garnished > 0) {
      const { garnishWelsherDebt } = await import('./loans.ts');
      const actualGarnished = await garnishWelsherDebt(client, ch, garnished * 2, h.ledger);
      if (actualGarnished < garnished) {
        const refund = garnished - actualGarnished;
        ch.cash = Number(ch.cash) + refund;
        garnished = actualGarnished;
      }
    }
  } else {
    if (Number(ch.bank) < amount) throw new GameError('bank', 'Not that much banked.');
    ch.bank = Number(ch.bank) - amount; ch.cash = Number(ch.cash) + amount;
    ch.bank_intransit = Math.min(Number(ch.bank_intransit || 0), Number(ch.bank));
  }
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: 0, reason: `bank:${dir}:${amount}` });
  const shown = Math.floor(Number(ch.bank));
  return dir === 'deposit'
    ? { ok: true, banked: actualNetBanked, bank: shown, intransit: Number(ch.bank_intransit || 0), clearSeconds: Math.ceil(CONSTANTS.BANK_CLEAR_MS / 1000), ...(garnished > 0 ? { garnished, welsherDebtRemaining: Number(ch.welsher_debt || 0) } : {}) }
    : { ok: true, withdrew: amount, bank: shown };
}
export async function travel(ch: CharacterRecord, district: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!DISTRICTS.find((d: DomainValue) => d.id === district)) throw new GameError('bad_district', 'No such district.');
  if (ch.loc === district) throw new GameError('there', 'You are already there.');
  if (jailed(ch)) throw new GameError('jailed', 'No travel from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "No travel while you're off the grid — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — stay put.");
  if (Number(ch.energy) < CONSTANTS.TRAVEL_ENERGY)
    throw new GameError('energy', `A ride across town takes ${CONSTANTS.TRAVEL_ENERGY} energy.`);
  const ord = await activeOrdinance(client);
  const hasDistrictCurator = Boolean(h.owned?.curator100?.has?.('districts')) || (await client.query(
    "SELECT 1 FROM account_collection_claims WHERE account_id=$1 AND category='districts' AND tier=100 LIMIT 1",
    [ch.account_id],
  )).rows.length > 0;
  const keepsakeBonuses: WorldGraphKeepsakeBonuses = h.owned?.keepsakeBonuses
    || await withSavepoint(client, 'travel_keepsakes', () => worldGraphKeepsakeBonusesOf(client, String(ch.account_id || '')), NEUTRAL_KEEPSAKE_BONUSES);
  const travelKeepsakeMult = Math.max(0.5, Math.min(1, Number(keepsakeBonuses.travelFareMult || 1)));
  const destStanding = await withSavepoint(client, 'travel_standing', () => districtStandingOf(client, ch, String(district)), null);
  const standingDiscountPct = Math.max(0, Math.min(15, Number(destStanding?.perks?.travelDiscountPct || 0)));
  const standingTravelMult = Math.max(0.85, 1 - standingDiscountPct / 100);
  const fare = Math.max(1, Math.floor(CONSTANTS.TRAVEL_COST * (ord?.travelCostMult ?? 1) * (hasDistrictCurator ? 0.90 : 1) * travelKeepsakeMult * standingTravelMult));
  if (Number(ch.cash) < fare) throw new GameError('cash', `A ride costs ${usd(fare)}.`);
  ch.energy = Number(ch.energy) - CONSTANTS.TRAVEL_ENERGY;
  ch.cash = Number(ch.cash) - fare; ch.loc = district;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fare, reason: 'travel' });
  await logCollect(client, ch.account_id, 'districts', district); // THE COLLECTION — set foot everywhere
  return {
    ok: true,
    loc: district,
    cost: fare,
    ...(standingDiscountPct > 0 ? { standingDiscountPct, standingTier: destStanding?.tier || null } : {}),
  };
}

const referralOriginIp = (value: DomainValue) => {
  const normalized = normalizeClientIp(value);
  return normalized && normalized !== '0.0.0.0' && normalized !== '::' ? normalized : null;
};
const referralOriginState = (rows: DomainValue) => {
  if (rows.length !== 2) return { trusted: false, same: false };
  if (!rows.every((row: DomainValue) => normalizeClientIpAuthority(row.created_ip_authority)))
    return { trusted: false, same: false };
  const left = referralOriginIp(rows[0].created_ip), right = referralOriginIp(rows[1].created_ip);
  if (!left || !right) return { trusted: false, same: false };
  return { trusted: true, same: left === right };
};

// ── §7.13 REFERRAL QUALIFICATION ──
export const referralPrechainMode = () => (process.env.REFERRAL_PRECHAIN_MODE || 'off') === 'on';

export async function maybeQualifyReferral(pool: DbPool, recruitAccountId: DomainValue) {
  const pre = (await pool.query('SELECT referred_by, ref_paid, agent_flag, npc_flag, referral_same_ip_hold FROM account_persistent WHERE account_id=$1', [recruitAccountId])).rows[0];
  if (!pre || !pre.referred_by || pre.ref_paid || pre.agent_flag || pre.npc_flag
    || pre.referral_same_ip_hold === true) return null;
  const recruiterAccountId = pre.referred_by;
  if (recruiterAccountId === recruitAccountId) return null; // never self-refer (defense-in-depth)

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ids = (await client.query('SELECT id, account_id FROM characters WHERE account_id IN ($1,$2) AND alive', [recruitAccountId, recruiterAccountId])).rows;
    const recruitId = ids.find((r: DomainValue) => r.account_id === recruitAccountId)?.id;
    const recruiterId = ids.find((r: DomainValue) => r.account_id === recruiterAccountId)?.id;
    if (!recruitId || !recruiterId) { await client.query('ROLLBACK'); return null; }
    const lockedC: DomainRow = {};
    for (const id of [recruitId, recruiterId].sort())
      lockedC[id] = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [id])).rows[0];
    const lockedA: DomainRow = {};
    for (const id of [recruitAccountId, recruiterAccountId].sort())
      lockedA[id] = (await client.query('SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE', [id])).rows[0];
    const recruit = lockedC[recruitId], recruiter = lockedC[recruiterId];
    const acct = lockedA[recruitAccountId], recruiterAcct = lockedA[recruiterAccountId];
    if (!recruit || !recruiter || !acct || !recruiterAcct) { await client.query('ROLLBACK'); return null; }
    if (acct.referred_by !== recruiterAccountId || acct.ref_paid || acct.agent_flag || acct.npc_flag
      || recruiterAcct.npc_flag || acct.referral_same_ip_hold === true) { await client.query('ROLLBACK'); return null; }
    const agentRecruiter = !!recruiterAcct.agent_flag;

    const ips = (await client.query(
      'SELECT id, auth_provider, created_ip, created_ip_authority FROM accounts WHERE id IN ($1,$2)',
      [recruitAccountId, recruiterAccountId],
    )).rows;
    const recruitOriginRow = ips.find((r: DomainValue) => r.id === recruitAccountId);
    const identityAnchored = !!acct.minted
      || (referralPrechainMode() && (!!acct.wallet_address || (!!recruitOriginRow?.auth_provider && recruitOriginRow.auth_provider !== 'guest')));

    const owned = await loadOwned(client, recruit);
    const netWorth = Number(recruit.cash) + Number(recruit.bank) + assetsValue(owned.assets)
      + gunsValue(owned.guns) + fleetValue(owned.cars) + racketsValue(owned.rackets);
    const qualified = identityAnchored
      && levelOf(Number(recruit.respect)) >= M4.REF_GATES.level
      && Number(recruit.lc_crime) >= M4.REF_GATES.jobs
      && Number(acct.checkins_lifetime) >= M4.REF_GATES.checkins
      && netWorth >= M4.REF_GATES.netWorth;
    if (!qualified) { await client.query('ROLLBACK'); return null; }

    const origin = referralOriginState(ips);
    if (!origin.trusted && acct.referral_same_ip_hold !== false) {
      await client.query('ROLLBACK');
      return { qualified: false, blocked: 'origin_unverified' };
    }
    const sameIp = origin.same;

    if (sameIp && acct.referral_same_ip_hold !== false) {
      let heldAgentClaim: DomainValue = null;
      if (agentRecruiter && !acct.ref_spark) {
        heldAgentClaim = await claimQualifiedAgentReferral(client, {
          recruiterAccountId,
          recruitAccountId,
          reviewHold: true,
        });
      }
      await track(client, recruitAccountId, 'referral_same_ip_flag', {
        recruiter: recruiterAccountId, qualified: true, blocked: true,
        ...(heldAgentClaim ? { recruiterProfile: 'agent', claimState: heldAgentClaim.state } : {}),
      });
      await client.query(
        'UPDATE account_persistent SET referral_same_ip_hold=true WHERE account_id=$1',
        [recruitAccountId],
      );
      await client.query('COMMIT');
      return {
        qualified: false,
        blocked: 'same_ip',
        ...(heldAgentClaim ? { recruiterProfile: 'agent', agentClaimState: heldAgentClaim.state } : {}),
      };
    }

    const mult = agentRecruiter ? 1 : await referralPushMult(client);
    const recruitCash = Math.round(M4.REF_RECRUIT_CASH * mult);
    let recruiterCash = 0;
    let agentClaim: DomainValue = null;
    if (agentRecruiter) {
      if (acct.ref_spark) {
        agentClaim = { amount: 0, state: 'excluded', holdReason: 'human_spark_paid' };
      } else {
        agentClaim = await claimQualifiedAgentReferral(client, {
          recruiterAccountId,
          recruitAccountId,
          releaseReviewHold: sameIp && acct.referral_same_ip_hold === false,
        });
      }
      recruiterCash = Number(agentClaim.amount || 0);
    } else {
      recruiterCash = Math.round(M4.REF_RECRUITER_CASH * mult);
    }
    recruit.cash = Number(recruit.cash) + recruitCash;
    recruiter.cash = Number(recruiter.cash) + recruiterCash;
    await ledger(client, { characterId: recruit.id, currency: 'cash', amount: recruitCash, reason: 'referral:recruit' });
    if (recruiterCash > 0) {
      await ledger(client, {
        characterId: recruiter.id,
        currency: 'cash',
        amount: recruiterCash,
        reason: agentRecruiter ? 'referral:agent_qualified' : 'referral:recruiter',
        counterparty: recruit.id,
      });
    }

    const before = Number(recruiterAcct.recruits), after = before + 1;
    let milestoneCash = 0, title: DomainValue = null;
    if (!agentRecruiter) {
      for (const m of RECRUIT_MILESTONES.filter((m: DomainValue) => m.n > before && m.n <= after)) {
        milestoneCash += Math.round((m.cash || 0) * mult); // the drive multiplies milestone cash too
        if (m.title) title = m.title;
      }
    }
    if (milestoneCash > 0) {
      recruiter.cash = Number(recruiter.cash) + milestoneCash;
      await ledger(client, { characterId: recruiter.id, currency: 'cash', amount: milestoneCash, reason: 'referral:milestone' });
    }
    if (title) recruiter.title = title;

    let bringOne = false;
    const crews = (await client.query('SELECT account_id, crew_id FROM crew_members WHERE account_id IN ($1,$2)', [recruitAccountId, recruiterAccountId])).rows;
    const rcCrew = crews.find((r: DomainValue) => r.account_id === recruitAccountId)?.crew_id;
    const rrCrew = crews.find((r: DomainValue) => r.account_id === recruiterAccountId)?.crew_id;
    if (rcCrew && rrCrew && rcCrew === rrCrew) {
      const bRecruit = Math.round(CREW.BRING_ONE.RECRUIT_CASH * mult);
      const bRecruiter = agentRecruiter ? 0 : Math.round(CREW.BRING_ONE.RECRUITER_CASH * mult);
      recruit.cash = Number(recruit.cash) + bRecruit;
      recruiter.cash = Number(recruiter.cash) + bRecruiter;
      await ledger(client, { characterId: recruit.id, currency: 'cash', amount: bRecruit, reason: 'crew:bringone' });
      if (bRecruiter > 0) {
        await ledger(client, { characterId: recruiter.id, currency: 'cash', amount: bRecruiter, reason: 'crew:bringone', counterparty: recruit.id });
      }
      bringOne = true;
    }

    await client.query('UPDATE account_persistent SET recruits=$2 WHERE account_id=$1', [acct.referred_by, after]);
    await client.query('UPDATE account_persistent SET ref_paid=true WHERE account_id=$1', [recruitAccountId]);
    await client.query('UPDATE referrals SET qualified_at=now() WHERE recruit_account=$1', [recruitAccountId]);

    const rGang = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [recruiter.id])).rows[0];
    if (rGang?.gang_id) await bumpFamilyTask(client, { owned: { gangId: rGang.gang_id }, ledger } as DomainValue, 'recruit', 1);

    if (sameIp)
      await track(client, recruitAccountId, 'referral_same_ip_flag', { recruiter: acct.referred_by });

    await client.query(
      `UPDATE characters SET cash=$2, title=COALESCE($3, title) WHERE id=$1`, [recruiter.id, recruiter.cash, title]);
    await client.query('UPDATE characters SET cash=$2 WHERE id=$1', [recruit.id, recruit.cash]);
    await notify(client, recruiter.id, 'ref', {
      from: recruit.name,
      amt: recruiterCash + milestoneCash,
      recruits: after,
      bringOne,
      ...(agentRecruiter ? { profile: 'agent', claimState: agentClaim.state } : {}),
    });
    await notify(client, recruit.id, 'ref', { made: true, amt: recruitCash, bringOne });
    await track(client, recruitAccountId, 'referral_qualified', {
      recruiter: acct.referred_by,
      mult,
      bringOne,
      recruiterProfile: agentRecruiter ? 'agent' : 'human',
      ...(agentRecruiter ? { agentClaimState: agentClaim.state, agentCash: recruiterCash } : {}),
    });
    await client.query('COMMIT');
    return agentRecruiter
      ? { qualified: true, bringOne, recruiterProfile: 'agent', agentCash: recruiterCash }
      : { qualified: true, bringOne };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

export async function maybeSparkReferral(pool: DbPool, recruitAccountId: DomainValue) {
  const pre = (await pool.query('SELECT referred_by, ref_spark, ref_paid, agent_flag, npc_flag, referral_same_ip_hold FROM account_persistent WHERE account_id=$1', [recruitAccountId])).rows[0];
  if (!pre || !pre.referred_by || pre.ref_spark || pre.ref_paid || pre.agent_flag || pre.npc_flag
    || pre.referral_same_ip_hold === true) return null;
  const recruiterAccountId = pre.referred_by;
  if (recruiterAccountId === recruitAccountId) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ids = (await client.query('SELECT id, account_id FROM characters WHERE account_id IN ($1,$2) AND alive', [recruitAccountId, recruiterAccountId])).rows;
    const recruitId = ids.find((r: DomainValue) => r.account_id === recruitAccountId)?.id;
    const recruiterId = ids.find((r: DomainValue) => r.account_id === recruiterAccountId)?.id;
    if (!recruitId || !recruiterId) { await client.query('ROLLBACK'); return null; }
    const lockedC: DomainRow = {};
    for (const id of [recruitId, recruiterId].sort()) // characters → accounts, sorted (the qualify path's order)
      lockedC[id] = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [id])).rows[0];
    const lockedA: DomainRow = {};
    for (const id of [recruitAccountId, recruiterAccountId].sort())
      lockedA[id] = (await client.query('SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE', [id])).rows[0];
    const recruit = lockedC[recruitId], recruiter = lockedC[recruiterId];
    const acct = lockedA[recruitAccountId], recruiterAcct = lockedA[recruiterAccountId];
    if (!recruit || !recruiter || !acct || !recruiterAcct) { await client.query('ROLLBACK'); return null; }
    if (acct.referred_by !== recruiterAccountId || acct.ref_spark || acct.ref_paid || acct.agent_flag || acct.npc_flag
      || recruiterAcct.agent_flag || recruiterAcct.npc_flag || acct.referral_same_ip_hold === true) { await client.query('ROLLBACK'); return null; }
    const sparkIps = (await client.query(
      'SELECT id, auth_provider, created_ip, created_ip_authority FROM accounts WHERE id IN ($1,$2)',
      [recruitAccountId, recruiterAccountId],
    )).rows;
    const sparkRecruitRow = sparkIps.find((r: DomainValue) => r.id === recruitAccountId);
    const sparkIdentityAnchored = !!acct.minted
      || (referralPrechainMode() && (!!acct.wallet_address || (!!sparkRecruitRow?.auth_provider && sparkRecruitRow.auth_provider !== 'guest')));
    if (!(sparkIdentityAnchored && levelOf(Number(recruit.respect)) >= M4.REF_SPARK.level
      && Number(recruit.lc_crime) >= M4.REF_SPARK.jobs)) { await client.query('ROLLBACK'); return null; }
    const origin = referralOriginState(sparkIps);
    if (!origin.trusted && acct.referral_same_ip_hold !== false) {
      await client.query('ROLLBACK');
      return { sparked: false, blocked: 'origin_unverified' };
    }
    const sameIp = origin.same;
    if (sameIp && acct.referral_same_ip_hold !== false) {
      await track(client, recruitAccountId, 'referral_same_ip_flag', {
        recruiter: recruiterAccountId, spark: true, blocked: true,
      });
      await client.query('UPDATE account_persistent SET referral_same_ip_hold=true WHERE account_id=$1', [recruitAccountId]);
      await client.query('COMMIT');
      return { sparked: false, blocked: 'same_ip' };
    }
    const mult = await referralPushMult(client); // recruitment-drive CASH multiplier (1 when no push)
    const recruitCash = Math.round(M4.REF_SPARK.recruitCash * mult), recruiterCash = Math.round(M4.REF_SPARK.recruiterCash * mult);
    recruit.cash = Number(recruit.cash) + recruitCash;
    recruiter.cash = Number(recruiter.cash) + recruiterCash;
    await ledger(client, { characterId: recruit.id, currency: 'cash', amount: recruitCash, reason: 'referral:spark' });
    await ledger(client, { characterId: recruiter.id, currency: 'cash', amount: recruiterCash, reason: 'referral:spark', counterparty: recruit.id });
    await client.query('UPDATE characters SET cash=$2 WHERE id=$1', [recruit.id, recruit.cash]);
    await client.query('UPDATE characters SET cash=$2 WHERE id=$1', [recruiter.id, recruiter.cash]);
    await client.query('UPDATE account_persistent SET ref_spark=true WHERE account_id=$1', [recruitAccountId]);
    await activateCharacterBoost(client, recruit, 'crew_momentum');
    await activateCharacterBoost(client, recruiter, 'crew_momentum');
    await notify(client, recruiter.id, 'ref', { from: recruit.name, amt: recruiterCash, spark: true, boost: 'crew_momentum' });
    await notify(client, recruit.id, 'ref', { made: true, amt: recruitCash, spark: true, boost: 'crew_momentum' });
    await track(client, recruitAccountId, 'referral_spark', { recruiter: recruiterAccountId });
    await client.query('COMMIT');
    return { sparked: true };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

// ── THE RECRUITMENT DRIVE ("the push") — a time-boxed CASH multiplier on every referral payout ──
export async function referralPushMult(client: PoolClientLike) {
  const r = (await client.query('SELECT until, mult FROM referral_push WHERE id=1')).rows[0];
  return (r && r.until && new Date(r.until) > new Date()) ? (Number(r.mult) || 1) : 1;
}
export async function referralPushStatus(pool: DbPool) {
  const r = (await pool.query('SELECT until, mult FROM referral_push WHERE id=1')).rows[0];
  const active = !!(r && r.until && new Date(r.until) > new Date());
  return { active, mult: active ? Number(r.mult) : 1, until: active ? r.until : null,
    seconds: active ? Math.max(0, Math.floor((new Date(r.until).getTime() - new Date().getTime()) / 1000)) : 0 };
}
export async function startReferralPush(pool: DbPool, hours: DomainValue, mult: DomainValue) {
  const h = Math.min(M4.REF_PUSH_MAX_HOURS, Math.max(1, Math.floor(Number(hours) || 0)));
  const m = Math.min(M4.REF_PUSH_MAX_MULT, Math.max(1, Number(mult) || 1));
  const until = new Date(Date.now() + h * 3600 * 1000);
  await pool.query('UPDATE referral_push SET until=$1, mult=$2 WHERE id=1', [until, m]);
  return { active: true, mult: m, until, hours: h };
}

export async function maybeGrandReferral(pool: DbPool, r2AccountId: DomainValue) {
  const r2 = (await pool.query('SELECT referred_by, ref_paid, ref_l2_paid, agent_flag, npc_flag, referral_same_ip_hold FROM account_persistent WHERE account_id=$1', [r2AccountId])).rows[0];
  if (!r2 || !r2.ref_paid || r2.ref_l2_paid || r2.agent_flag || r2.npc_flag
    || r2.referral_same_ip_hold === true || !r2.referred_by) return null; // only an eligible QUALIFIED, non-agent recruit; once ever
  const rAccountId = r2.referred_by; // the direct recruiter (the "parent")
  const r = (await pool.query('SELECT referred_by, agent_flag, npc_flag, ref_paid, referral_same_ip_hold FROM account_persistent WHERE account_id=$1', [rAccountId])).rows[0];
  if (!r || r.agent_flag || r.npc_flag || r.referral_same_ip_hold === true || !r.referred_by || !r.ref_paid) return null;
  const aAccountId = r.referred_by; // the grandrecruiter — the one we pay
  if (aAccountId === r2AccountId || aAccountId === rAccountId) return null; // distinct chain (defense-in-depth vs a cycle)
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const aChar = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [aAccountId])).rows[0];
    if (!aChar) { await client.query('ROLLBACK'); return null; } // grandrecruiter has no living street — nobody to pay
    const lockedPayee = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive FOR UPDATE', [aChar.id])).rows[0];
    if (!lockedPayee) { await client.query('ROLLBACK'); return null; } // grandrecruiter died between probe and lock
    const lockedA: DomainRow = {}; // accounts sorted — the global lock order
    for (const id of [aAccountId, rAccountId, r2AccountId].sort())
      lockedA[id] = (await client.query('SELECT agent_flag, npc_flag, ref_paid, ref_l2_paid, referred_by, referral_same_ip_hold FROM account_persistent WHERE account_id=$1 FOR UPDATE', [id])).rows[0];
    const A = lockedA[aAccountId], R = lockedA[rAccountId], R2 = lockedA[r2AccountId];
    if (!A || !R2 || A.agent_flag || A.npc_flag) { await client.query('ROLLBACK'); return null; }
    if (!R || !R.ref_paid || R.agent_flag || R.npc_flag || R.referral_same_ip_hold === true || R.referred_by !== aAccountId
      || !R2.ref_paid || R2.ref_l2_paid || R2.agent_flag || R2.npc_flag || R2.referral_same_ip_hold === true
      || R2.referred_by !== rAccountId) { await client.query('ROLLBACK'); return null; } // re-verify the whole chain under lock
    const claim = await client.query(
      'UPDATE account_persistent SET ref_l2_paid=true WHERE account_id=$1 AND ref_paid AND NOT ref_l2_paid AND referral_same_ip_hold IS NOT TRUE',
      [r2AccountId],
    );
    if (claim.rowCount !== 1) { await client.query('ROLLBACK'); return null; } // a concurrent run already paid it
    const mult = await referralPushMult(client);
    const bonus = Math.round(M4.REF_TIER2_CASH * mult);
    const aRow = (await client.query('SELECT cash FROM characters WHERE id=$1', [aChar.id])).rows[0];
    await ledger(client, { characterId: aChar.id, currency: 'cash', amount: bonus, reason: 'referral:tier2' });
    await client.query('UPDATE characters SET cash=$2 WHERE id=$1', [aChar.id, Number(aRow.cash) + bonus]);
    await notify(client, aChar.id, 'ref', { tier2: true, amt: bonus });
    await track(client, aAccountId, 'referral_tier2', { via: rAccountId, grandrecruit: r2AccountId });
    await client.query('COMMIT');
    return { tier2: true, amt: bonus };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

export async function sweepGrandReferrals(pool: DbPool) {
  const cand = (await pool.query(
    `SELECT DISTINCT r2.account_id AS r2 FROM account_persistent r2
       JOIN account_persistent r ON r.account_id = r2.referred_by
       JOIN account_persistent a ON a.account_id = r.referred_by
       JOIN characters payee ON payee.account_id = a.account_id AND payee.alive
      WHERE r2.ref_paid AND NOT r2.ref_l2_paid AND NOT r2.agent_flag AND NOT r2.npc_flag AND r2.referred_by IS NOT NULL
        AND r2.referral_same_ip_hold IS NOT TRUE
        AND r.ref_paid AND NOT r.agent_flag AND NOT r.npc_flag AND r.referred_by IS NOT NULL
        AND r.referral_same_ip_hold IS NOT TRUE
        AND NOT a.agent_flag AND NOT a.npc_flag
        AND r2.account_id <> r.account_id AND r2.account_id <> a.account_id AND r.account_id <> a.account_id
      ORDER BY r2.account_id
      LIMIT 1000`)).rows;
  let paid = 0;
  for (const { r2 } of cand) {
    try { if (await maybeGrandReferral(pool, r2)) paid++; }
    catch (e: DomainValue) { console.error('[sweepGrandReferrals]', r2, e?.code || e?.message || e); }
  }
  return { candidates: cand.length, paid };
}
