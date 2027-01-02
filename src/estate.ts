import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike } from './types.ts';
// THE ESTATE ("the compound") — the deep PERSONAL $OMR sink + a "home" surface that displays your
import { GameError, cleanText, bus, gainRespect } from './game.ts';
import { ESTATE, AUCTION, MADE, isMade, estateTierOf, estateFeatureOf, estateStaffOf, carVal, hitmanRankOf, sealOf, collectorRankOf, collectionSetsOf, jailed, hospitalized, safeHoused, witproActive, art, levelOf, energyCapOf, nerveCapOf, assetEnergyCap, ladderFx, usd, dayOf } from './rules.ts';
import { spendOmr } from './vanity.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { activeCashAuctionPerksOf } from './auction.ts';
import { takeBoundedAccountDailyClaim } from './accountdaily.ts';

export interface EstateBonuses {
  tier: number;
  features: string[];
  activeStaff: string[];
  energyCapBonus: number;
  crimeAndTradePrestigeMult: number;
  kitchenAndSpeakeasyMult: number;
  heatDecayMult: number;
  scrutinyCutMult: number;
  racePowerMult: number;
  xpGainMult: number;
  hospRecoveryMult: number;
  boxingTrainMult: number;
  stableFormMult: number;
  marketPrestigeMult: number;
  ambushEvasionBonus: number;
  hotLootLuckMult: number;
  defenseCombatMult: number;
  speakeasyGuestBonus: number;
  galaRespectMult: number;
  galaBuffActive: boolean;
}

export interface CompoundSynergy {
  active: boolean;
  hasEstate: boolean;
  hasDeed: boolean;
  estateTier: number;
  extraStorageSlots: number;
  prepBuffDurationMult: number;
  prepCrimeOddsBonus: number;
  cornerIncomeMult: number;
  summary: string;
}

export function computeCompoundSynergy(
  estateBonuses: EstateBonuses,
  hasDeed: boolean,
): CompoundSynergy {
  const hasEstate = Number(estateBonuses?.tier || 0) >= 1;
  const active = Boolean(hasEstate && hasDeed);
  if (!active) {
    return {
      active: false,
      hasEstate,
      hasDeed: Boolean(hasDeed),
      estateTier: Number(estateBonuses?.tier || 0),
      extraStorageSlots: 0,
      prepBuffDurationMult: 1,
      prepCrimeOddsBonus: 0,
      cornerIncomeMult: 1,
      summary: hasDeed
        ? 'Buy a Tier 1+ Estate to link Estate staff & wings to your Street Deed room (+storage, longer prep buffs, boosted corner take).'
        : hasEstate
          ? 'Claim an in-game Street Deed to activate Estate ↔ Deed compound bonuses (+storage, longer prep buffs, boosted corner take).'
          : 'Own both a Tier 1+ Estate and a Street Deed to activate Compound Synergy.',
    };
  }
  const featSet = new Set(estateBonuses.features || []);
  const staffSet = new Set(estateBonuses.activeStaff || []);
  const extraStorageSlots = 2
    + (featSet.has('vault') ? 2 : 0)
    + (staffSet.has('archivist') || staffSet.has('butler') ? 2 : 0);
  const prepBuffDurationMult = round4(Math.min(
    1.5,
    1.25 + (featSet.has('study') ? 0.15 : 0) + (staffSet.has('house_capo') ? 0.10 : 0),
  ));
  const prepCrimeOddsBonus = round4(Math.min(
    0.02,
    (featSet.has('study') ? 0.01 : 0) + (staffSet.has('house_capo') ? 0.01 : 0),
  ));
  const cornerIncomeMult = round4(Math.min(
    1.25,
    1 + Number(estateBonuses.tier || 0) * 0.03
      + (staffSet.has('groundskeeper') ? 0.05 : 0)
      + (staffSet.has('butler') ? 0.05 : 0),
  ));
  const parts = [
    `+${extraStorageSlots} Deed room slots`,
    `${Math.round((prepBuffDurationMult - 1) * 100)}% longer prep buffs`,
    `+${Math.round((cornerIncomeMult - 1) * 100)}% corner take`,
  ];
  if (prepCrimeOddsBonus > 0) parts.push(`+${Math.round(prepCrimeOddsBonus * 100)}% prepped job odds`);
  return {
    active: true,
    hasEstate: true,
    hasDeed: true,
    estateTier: Number(estateBonuses.tier || 0),
    extraStorageSlots,
    prepBuffDurationMult,
    prepCrimeOddsBonus,
    cornerIncomeMult,
    summary: `Compound Synergy active: ${parts.join(' · ')}.`,
  };
}

export async function compoundSynergyOf(
  db: DbPool | PoolClientLike | { query: DbPool['query'] },
  accountId: string,
): Promise<CompoundSynergy> {
  if (!accountId) return computeCompoundSynergy(computeEstateBonuses({}, [], false), false);
  const [bonuses, deedRes] = await Promise.all([
    estateBonusesOf(db as DbPool, accountId),
    db.query('SELECT 1 FROM street_deeds WHERE account_id=$1 AND onchain_token_id IS NULL LIMIT 1', [accountId]),
  ]);
  return computeCompoundSynergy(bonuses, Boolean(deedRes.rows[0]));
}

const STAFF_DELINQUENT_MS = 24 * 3600 * 1000;
const GALA_BUFF_HOURS = 2;
const GALA_GUEST_REWARD_DAILY_CAP = 2;

const ESTATE_FEATURE_EFFECTS: Record<string, string> = {
  trophy_room: 'Preserves heirlooms and vaults legacy trophies across generations.',
  wine_cellar: '+10% kitchen batch yield & speakeasy bar income.',
  garden: '+10% faster heat decay & −5% front scrutiny growth.',
  show_garage: '+4% street race power.',
  study: '+8% respect & progression XP gain.',
  chapel: '+10% faster hospital recovery.',
  vault: 'Protects family cash & heirlooms behind steel.',
  panic_room: '+15% defensive combat shield against hits.',
  ballroom: '+10% boxing training effectiveness & +15% gala respect.',
  menagerie: '+8% stable racer form & training edge.',
  gallery: '+5% market & auction prestige bonus.',
  observatory: '+8% ambush evasion on convoys & street travel.',
};

const ESTATE_STAFF_EFFECTS: Record<string, string> = {
  groundskeeper: '−8% front scrutiny growth & +5% stable form (while wages current).',
  butler: '+2 max energy, +10% gala respect & required to host galas (while wages current).',
  sommelier: '+10% speakeasy guest tonic & cellar hospitality bonus (while wages current).',
  curator: '+10% Hot Loot drop luck across activities (while wages current).',
  house_capo: '+6% defensive combat power & +6% boxing training edge (while wages current).',
  archivist: '+10% respect & progression XP gain (while wages current).',
};

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

export function computeEstateBonuses(
  estate: { tier?: unknown; features?: unknown; staff_paid_at?: unknown },
  staffList: ReadonlyArray<{ staff_id?: unknown }>,
  galaBuffActive: boolean,
  now = Date.now(),
): EstateBonuses {
  const owned = featureSet(estate.features);
  const tier = Number(estate.tier || 0);
  const w = wageState(estate, staffList, now);
  const delinquent = staffList.length > 0 && (w.walked || w.elapsedMs >= STAFF_DELINQUENT_MS);
  const activeStaff = delinquent ? [] : staffList.map((r) => String(r.staff_id || '')).filter(Boolean);
  const staffSet = new Set(activeStaff);
  const hasFeat = (id: string): boolean => owned.has(id);
  const hasStaff = (id: string): boolean => staffSet.has(id);

  return {
    tier,
    features: [...owned],
    activeStaff,
    energyCapBonus: hasStaff('butler') ? 2 : 0,
    crimeAndTradePrestigeMult: galaBuffActive ? 1.05 : 1,
    kitchenAndSpeakeasyMult: hasFeat('wine_cellar') ? 1.1 : 1,
    heatDecayMult: hasFeat('garden') ? 1.1 : 1,
    scrutinyCutMult: round4((hasFeat('garden') ? 0.95 : 1) * (hasStaff('groundskeeper') ? 0.92 : 1)),
    racePowerMult: hasFeat('show_garage') ? 1.04 : 1,
    xpGainMult: round4(1 + (hasFeat('study') ? 0.08 : 0) + (hasStaff('archivist') ? 0.1 : 0)),
    hospRecoveryMult: hasFeat('chapel') ? 1.1 : 1,
    boxingTrainMult: round4(1 + (hasFeat('ballroom') ? 0.1 : 0) + (hasStaff('house_capo') ? 0.06 : 0)),
    stableFormMult: round4(1 + (hasFeat('menagerie') ? 0.08 : 0) + (hasStaff('groundskeeper') ? 0.05 : 0)),
    marketPrestigeMult: hasFeat('gallery') ? 1.05 : 1,
    ambushEvasionBonus: hasFeat('observatory') ? 0.08 : 0,
    hotLootLuckMult: hasStaff('curator') ? 1.1 : 1,
    defenseCombatMult: hasStaff('house_capo') ? 1.06 : 1,
    speakeasyGuestBonus: hasStaff('sommelier') ? 0.1 : 0,
    galaRespectMult: round4(1 + (hasFeat('ballroom') ? 0.15 : 0) + (hasStaff('butler') ? 0.1 : 0)),
    galaBuffActive,
  };
}

export const GALA_BUFF_EXTRA_SECONDS = Math.max(
  0,
  Math.floor((Number(ESTATE.GALA_CREW_BUFF_HOURS || 24) * 3600 * 1000 - Number(ESTATE.GALA_MS || 4 * 3600 * 1000)) / 1000),
);

export const GALA_ACTIVE_SQL_EXPR = `(
  EXISTS (SELECT 1 FROM gala_guests WHERE guest_account=$2 AND at > now() - interval '2 hours')
  OR EXISTS (
    SELECT 1 FROM estates e
     WHERE e.account_id=$2 AND e.gala_until IS NOT NULL AND e.gala_until > now() - interval '${GALA_BUFF_EXTRA_SECONDS} seconds'
  )
  OR EXISTS (
    SELECT 1
      FROM crew_members cm1
      JOIN crew_members cm2 ON cm2.crew_id = cm1.crew_id
      JOIN estates e ON e.account_id = cm2.account_id
     WHERE cm1.account_id=$2 AND e.gala_until IS NOT NULL AND e.gala_until > now() - interval '${GALA_BUFF_EXTRA_SECONDS} seconds'
  )
  OR EXISTS (
    SELECT 1
      FROM characters c1
      JOIN gang_members gm1 ON gm1.character_id = c1.id
      JOIN gang_members gm2 ON gm2.gang_id = gm1.gang_id
      JOIN characters c2 ON c2.id = gm2.character_id AND c2.alive
      JOIN estates e ON e.account_id = c2.account_id
     WHERE c1.account_id=$2 AND c1.alive AND e.gala_until IS NOT NULL AND e.gala_until > now() - interval '${GALA_BUFF_EXTRA_SECONDS} seconds'
  )
)`;

export function galaBuffCutoff(now = Date.now()): Date {
  return new Date(now - GALA_BUFF_EXTRA_SECONDS * 1000);
}

export function estateEnergyCapBonusOf(owned: DomainValue): number {
  const b = owned && typeof owned === 'object' ? (owned as { estateBonuses?: { energyCapBonus?: unknown } }).estateBonuses : null;
  return b && typeof b === 'object' && typeof b.energyCapBonus === 'number' && Number.isFinite(b.energyCapBonus)
    ? b.energyCapBonus
    : 0;
}

export function maxEnergyOf(ch: CharacterRecord, acct: DomainValue = null, owned: DomainValue = null): number {
  const lvl = levelOf(Number(ch?.respect || 0));
  return energyCapOf(lvl, assetEnergyCap(owned?.assets || []), owned?.disciplines, ladderFx(acct, 'energy'))
    + estateEnergyCapBonusOf(owned);
}

export async function isGalaBuffActive(
  db: DbPool | PoolClientLike,
  accountId: string,
  ownGalaUntil?: unknown,
  now = Date.now(),
): Promise<boolean> {
  if (!accountId) return false;
  const galaCutoff = galaBuffCutoff(now);
  if (ownGalaUntil && new Date(String(ownGalaUntil)).getTime() > galaCutoff.getTime()) return true;
  const galaRes = await db.query(
    "SELECT 1 FROM gala_guests WHERE guest_account=$1 AND at > now() - interval '2 hours' LIMIT 1",
    [accountId],
  );
  if (galaRes.rows[0]) return true;
  if (ownGalaUntil === undefined) {
    const hostRes = await db.query(
      'SELECT 1 FROM estates WHERE account_id=$1 AND gala_until IS NOT NULL AND gala_until > $2 LIMIT 1',
      [accountId, galaCutoff],
    );
    if (hostRes.rows[0]) return true;
  }
  const crewGalaRes = await db.query(
    `SELECT 1
       FROM crew_members cm1
       JOIN crew_members cm2 ON cm2.crew_id = cm1.crew_id
       JOIN estates e ON e.account_id = cm2.account_id
      WHERE cm1.account_id = $1
        AND e.gala_until IS NOT NULL
        AND e.gala_until > $2
      LIMIT 1`,
    [accountId, galaCutoff],
  );
  if (crewGalaRes.rows[0]) return true;
  const famGalaRes = await db.query(
    `SELECT 1
       FROM characters c1
       JOIN gang_members gm1 ON gm1.character_id = c1.id
       JOIN gang_members gm2 ON gm2.gang_id = gm1.gang_id
       JOIN characters c2 ON c2.id = gm2.character_id AND c2.alive
       JOIN estates e ON e.account_id = c2.account_id
      WHERE c1.account_id = $1
        AND c1.alive
        AND e.gala_until IS NOT NULL
        AND e.gala_until > $2
      LIMIT 1`,
    [accountId, galaCutoff],
  );
  return Boolean(famGalaRes.rows[0]);
}

export async function estateBonusesOf(db: DbPool | PoolClientLike, accountId: string): Promise<EstateBonuses> {
  if (!accountId) return computeEstateBonuses({ tier: 0, features: '', staff_paid_at: null }, [], false);
  const estRes = await db.query('SELECT tier, features, staff_paid_at, gala_until FROM estates WHERE account_id=$1', [accountId]);
  const staffRes = await db.query('SELECT staff_id, hired_at FROM estate_staff WHERE account_id=$1 ORDER BY hired_at', [accountId]);
  const est = estRes.rows[0] || { tier: 0, features: '', staff_paid_at: null, gala_until: null };
  const galaBuffActive = await isGalaBuffActive(db, accountId, est.gala_until ?? null);
  return computeEstateBonuses(est, staffRes.rows, galaBuffActive);
}

const featureSet = (features: DomainValue) => new Set(String(features || '').split(',').filter(Boolean));
const round2 = (n: DomainValue) => Math.round(Number(n) * 100) / 100;

function parseEstateCurrency(raw: unknown): 'omr' | 'cash' {
  if (raw === undefined || raw === null || raw === '') return 'omr';
  const c = String(raw).trim().toLowerCase();
  if (c === 'omr' || c === 'cash') return c;
  throw new GameError('bad_currency', "Currency must be 'omr' or 'cash'.");
}

async function spendEstateCash(
  client: PoolClientLike,
  ch: CharacterRecord,
  h: ActionContext,
  amount: number,
  reason: string,
  label: string,
): Promise<void> {
  const cost = Math.max(1, Math.floor(amount));
  if (Number(ch.cash || 0) < cost) {
    throw new GameError('cash', `${label} costs ${usd(cost)} in pocket cash.`);
  }
  ch.cash = Number(ch.cash) - cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason });
}

export const bumpPrestige = async (client: PoolClientLike, accountId: DomainValue, omr: DomainValue) => {
  const base = Number(omr);
  let mult = 1;
  if (base > 0 && accountId) {
    try { mult = (await activeCashAuctionPerksOf(client, String(accountId))).prestigeMult; } catch { mult = 1; }
  }
  const applied = mult > 1 ? Math.round(base * mult * 100) / 100 : base;
  return client.query('UPDATE account_persistent SET prestige_sunk = prestige_sunk + $2, season_sunk = season_sunk + $2 WHERE account_id=$1',
    [accountId, applied]);
};

async function loadEstate(client: PoolClientLike, accountId: DomainValue) {
  return (await client.query('SELECT * FROM estates WHERE account_id=$1', [accountId])).rows[0]
    || { name: null, tier: 0, features: '', spent_omr: 0, staff_paid_at: null, gala_until: null, galas_hosted: 0, gala_best: 0 };
}

async function upsertEstate(client: PoolClientLike, accountId: DomainValue, patch: DomainValue) {
  const cur = await loadEstate(client, accountId);
  const pick = (k: DomainValue, dflt: DomainValue) => (patch[k] !== undefined ? patch[k] : (cur[k] !== undefined && cur[k] !== null ? cur[k] : dflt));
  const next = {
    name: patch.name !== undefined ? patch.name : cur.name,
    tier: patch.tier !== undefined ? patch.tier : Number(cur.tier || 0),
    features: patch.features !== undefined ? patch.features : (cur.features || ''),
    spent_omr: patch.spent_omr !== undefined ? patch.spent_omr : Number(cur.spent_omr || 0),
    staff_paid_at: pick('staff_paid_at', null),
    gala_until: pick('gala_until', null),
    galas_hosted: Number(pick('galas_hosted', 0)),
    gala_best: Number(pick('gala_best', 0)),
  };
  const upd = await client.query(
    `UPDATE estates SET name=$2, tier=$3, features=$4, spent_omr=$5, staff_paid_at=$6, gala_until=$7,
       galas_hosted=$8, gala_best=GREATEST(estates.gala_best, $9) WHERE account_id=$1`,
    [accountId, next.name, next.tier, next.features, next.spent_omr, next.staff_paid_at, next.gala_until,
      next.galas_hosted, next.gala_best]);
  if (!upd.rowCount) await client.query(
    `INSERT INTO estates (account_id, name, tier, features, spent_omr, staff_paid_at, gala_until, galas_hosted, gala_best)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [accountId, next.name, next.tier, next.features, next.spent_omr, next.staff_paid_at, next.gala_until,
      next.galas_hosted, next.gala_best]);
  return next;
}

function trophies(h: ActionContext) {
  const owned = h.owned || {}, acct = h.acct || {};
  const cars = owned.cars || [];
  let rarest: DomainValue = null, best = -1;
  for (const c of cars) { const v = carVal(c.model_id, c.trim_id); if (v > best) { best = v; rarest = c; } }
  return {
    fleet: cars.length,
    rarestCar: rarest ? rarest.model_id : null,
    rarestCarValue: rarest ? best : 0,
    arsenal: (owned.guns || []).length,
    kills: Number(acct.kills || 0),
    hitmanTitle: hitmanRankOf(Number(acct.hitman_rep || 0)).title,
    crest: owned.gang ? (sealOf(owned.gang.seal)?.name || null) : null,
  };
}

export async function staffWagesOf(client: PoolClientLike, accountId: DomainValue) {
  const e = await loadEstate(client, accountId);
  const staff = await staffRows(client, accountId);
  const w = wageState(e, staff);
  return { staffCount: staff.length, perDay: w.perDay, owed: w.owed, walked: w.walked,
    walkInSeconds: staff.length && e.staff_paid_at
      ? Math.max(0, Math.ceil((new Date(e.staff_paid_at).getTime() + ESTATE.STAFF_WALK_MS - Date.now()) / 1000)) : null };
}

export async function estateBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const e = await loadEstate(client, ch.account_id);
  const owned = featureSet(e.features);
  const tier = Number(e.tier || 0);
  const next = estateTierOf(tier + 1);
  const staff = await staffRows(client, ch.account_id);
  const w = wageState(e, staff);
  const winArch = (await client.query('SELECT archetype FROM auction_wins WHERE account_id=$1', [ch.account_id])).rows;
  const sunk = Number(h.acct?.prestige_sunk || 0);
  const galaLive = e.gala_until && new Date(e.gala_until) > new Date();
  const guests = galaLive ? (await client.query(
    'SELECT guest_name FROM gala_guests WHERE host_account=$1 AND gala_key=$2 ORDER BY at', [ch.account_id, e.gala_until])).rows
    .map((g: DomainValue) => g.guest_name) : [];
  const activeBonuses = await estateBonusesOf(client, ch.account_id);
  const deedLinkRow = (await client.query(
    'SELECT name, district FROM street_deeds WHERE account_id=$1 AND onchain_token_id IS NULL LIMIT 1',
    [ch.account_id],
  )).rows[0] || null;
  const compoundSynergy = computeCompoundSynergy(activeBonuses, Boolean(deedLinkRow));
  const staffDelinquent = staff.length > 0 && (w.walked || w.elapsedMs >= STAFF_DELINQUENT_MS);
  const canPayWagesCash = staff.every((r: DomainValue) => Number(estateStaffOf(r.staff_id)?.minTier || 99) <= ESTATE.CASH_MAX_TIER);
  const owedCash = canPayWagesCash && w.owed > 0 ? Math.max(1, Math.round(w.owed * ESTATE.WAGE_CASH_PER_OMR)) : 0;
  const household = {
    staff: staff.map((r: DomainValue) => { const s = estateStaffOf(r.staff_id); return { id: r.staff_id, name: s?.name || r.staff_id,
      wageOmrDay: s?.wageOmrDay || 0, wageCashDay: s?.wageCashDay ?? null, effect: ESTATE_STAFF_EFFECTS[String(r.staff_id)] || s?.blurb || '' }; }),
    catalog: ESTATE.STAFF.map((s: DomainValue) => ({ id: s.id, name: s.name, wageOmrDay: s.wageOmrDay, hireOmr: s.hireOmr,
      hireCash: s.hireCash ?? null, wageCashDay: s.wageCashDay ?? null, cashAllowed: s.hireCash != null,
      minTier: s.minTier, blurb: s.blurb, effect: ESTATE_STAFF_EFFECTS[String(s.id)] || s.blurb,
      hired: staff.some((r: DomainValue) => r.staff_id === s.id), locked: tier < s.minTier })),
    wagePerDay: w.perDay, owed: w.owed, owedCash, canPayWagesCash, walked: w.walked, delinquent: staffDelinquent,
    walkInSeconds: staff.length && e.staff_paid_at
      ? Math.max(0, Math.ceil((new Date(e.staff_paid_at).getTime() + ESTATE.STAFF_WALK_MS - Date.now()) / 1000)) : null,
  };
  const parties = (await client.query(
    `SELECT e2.name AS estate, e2.gala_until, c.id AS host_id, c.name AS host
       FROM estates e2 JOIN characters c ON c.account_id = e2.account_id AND c.alive
      WHERE e2.gala_until > now()
        AND (c.jail_until IS NULL OR c.jail_until <= now())
        AND (c.hosp_until IS NULL OR c.hosp_until <= now())
        AND (c.safe_until IS NULL OR c.safe_until <= now())
        AND (c.witpro_until IS NULL OR c.witpro_until <= now())
      ORDER BY e2.gala_until`)).rows;
  const galaWagesBlocked = staff.length > 0 && !w.walked && w.owed > 0;
  const gala = {
    parties: parties.map((p: DomainValue) => ({ hostId: p.host_id, host: p.host, estate: p.estate || '(an unnamed place)',
      untilSeconds: Math.max(0, Math.ceil((new Date(p.gala_until).getTime() - Date.now()) / 1000)), mine: p.host_id === ch.id })),
    live: !!galaLive, until: galaLive ? e.gala_until : null, guests,
    cost: ESTATE.GALA_OMR * Math.max(tier, ESTATE.GALA_MIN_TIER), minTier: ESTATE.GALA_MIN_TIER,
    cashCost: Number(ESTATE.GALA_CASH_PER_TIER || 500_000) * Math.max(tier, 1),
    hosted: Number(e.galas_hosted || 0), best: Number(e.gala_best || 0),
    canThrow: tier >= ESTATE.GALA_MIN_TIER && staff.some((r: DomainValue) => r.staff_id === 'butler') && !galaLive && !galaWagesBlocked,
    canThrowCash: tier >= 1 && !galaLive && !galaWagesBlocked,
  };
  return {
    household, gala, activeBonuses, compoundSynergy,
    linkedDeed: deedLinkRow ? { name: deedLinkRow.name, district: deedLinkRow.district } : null,
    name: e.name || null,
    nameCash: ESTATE.NAME_CASH,
    cashMaxTier: ESTATE.CASH_MAX_TIER,
    tier, tierName: estateTierOf(tier)?.name || null,
    nextTier: next ? { tier: next.tier, name: next.name, omr: next.omr, cashCost: next.cashCost ?? null, cashAllowed: next.cashCost != null, blurb: next.blurb } : null,
    spent: Math.floor(Number(e.spent_omr || 0)),
    tiers: ESTATE.TIERS,
    features: ESTATE.FEATURES.map((f: DomainValue) => ({ id: f.id, name: f.name, omr: f.omr, cashCost: f.cashCost ?? null, cashAllowed: f.cashCost != null, minTier: f.minTier, blurb: f.blurb,
      effect: ESTATE_FEATURE_EFFECTS[String(f.id)] || f.blurb, owned: owned.has(f.id), locked: tier < f.minTier })),
    trophies: trophies(h),
    collector: { sunk: Math.floor(sunk), rank: collectorRankOf(sunk).name, seasonSunk: Math.floor(Number(h.acct?.season_sunk || 0)),
      ranks: AUCTION.COLLECTOR_RANKS },
    sets: collectionSetsOf(winArch),
    omr: Number(h.acct.omr || 0),
    cash: Number(ch.cash || 0),
  };
}

export async function collectorLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT ap.prestige_sunk, ap.season_sunk, c.name AS steward FROM account_persistent ap
       JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE NOT ap.agent_flag AND NOT c.is_npc AND ap.prestige_sunk > 0 ORDER BY ap.prestige_sunk DESC LIMIT 15`)).rows;
  return {
    collectors: rows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, steward: r.steward, sunk: Math.floor(Number(r.prestige_sunk)),
      rank: collectorRankOf(r.prestige_sunk).name })),
    patron: await patronOfSeason(pool),
  };
}

export async function patronOfSeason(pool: DomainValue) {
  const r = (await pool.query(
    `SELECT ap.season_sunk, c.name AS steward FROM account_persistent ap
       JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE NOT ap.agent_flag AND NOT c.is_npc AND ap.season_sunk > 0 ORDER BY ap.season_sunk DESC LIMIT 1`)).rows[0];
  return r ? { name: r.steward, sunk: Math.floor(Number(r.season_sunk)) } : null;
}

export async function upgradeEstate(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, rawCurrency?: unknown) {
  if (jailed(ch)) throw new GameError('jailed', 'No upgrading the estate from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No upgrading the estate from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse to upgrade the estate.');
  if (witproActive(ch)) throw new GameError('witpro', 'No upgrading the estate under witness protection.');
  const currency = parseEstateCurrency(rawCurrency);
  const cur = await loadEstate(client, ch.account_id);
  const next = estateTierOf(Number(cur.tier || 0) + 1);
  if (!next) throw new GameError('maxed', "The Compound is the top of the world — there's nowhere higher.");
  if (next.tier >= MADE.ESTATE_TIER && !isMade(h.acct))
    throw new GameError('made', `${art(next.name, 'The')} is for made men. Pay your dues first.`);
  let spent = Number(cur.spent_omr || 0);
  let cashSpent = 0;
  let omrSpent = 0;
  if (currency === 'cash') {
    if (next.cashCost == null || Number(next.tier) > ESTATE.CASH_MAX_TIER) {
      throw new GameError('omr_only', `${art(next.name, 'The')} is a Tier 4+ trophy compound and requires $OMR.`);
    }
    cashSpent = Number(next.cashCost);
    await spendEstateCash(client, ch, h, cashSpent, 'estate:tier', next.name);
  } else {
    omrSpent = Number(next.omr);
    await spendOmr(client, h, omrSpent, 'estate:tier');
    await bumpPrestige(client, ch.account_id, omrSpent); // THE COLLECTOR legend
    spent += omrSpent;
  }
  await upsertEstate(client, ch.account_id, { tier: next.tier, spent_omr: spent });
  if (h.owned) h.owned.estate = { name: cur.name || null, tier: next.tier, spent_omr: spent };
  await h.track(client, ch.account_id, 'estate_tier', { tier: next.tier, currency, omr: omrSpent, cash: cashSpent });
  const afterNext = estateTierOf(next.tier + 1);
  return {
    ok: true, tier: next.tier, name: next.name, spent, currency, omr: omrSpent,
    ...(cashSpent > 0 ? { cash: cashSpent } : {}),
    nextTier: afterNext ? { name: afterNext.name, omr: afterNext.omr, cashCost: afterNext.cashCost ?? null } : null,
  };
}

export async function unlockFeature(ch: CharacterRecord, featureId: DomainValue, client: PoolClientLike, h: ActionContext, rawCurrency?: unknown) {
  if (jailed(ch)) throw new GameError('jailed', 'No building estate wings from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No building estate wings from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse to build estate wings.');
  if (witproActive(ch)) throw new GameError('witpro', 'No building estate wings under witness protection.');
  const currency = parseEstateCurrency(rawCurrency);
  const f = estateFeatureOf(featureId);
  if (!f) throw new GameError('feature', 'No such addition to the estate.');
  const cur = await loadEstate(client, ch.account_id);
  const set = featureSet(cur.features);
  if (set.has(f.id)) throw new GameError('owned', 'That wing is already built.');
  if (Number(cur.tier || 0) < f.minTier) throw new GameError('tier', `${art(f.name, 'The')} needs ${art(estateTierOf(f.minTier).name, 'a')} first.`);
  let spent = Number(cur.spent_omr || 0);
  let cashSpent = 0;
  let omrSpent = 0;
  if (currency === 'cash') {
    if (f.cashCost == null || Number(f.minTier) > ESTATE.CASH_MAX_TIER) {
      throw new GameError('omr_only', `${art(f.name, 'The')} is a Tier 4+ estate wing and requires $OMR.`);
    }
    cashSpent = Number(f.cashCost);
    await spendEstateCash(client, ch, h, cashSpent, 'estate:feature', f.name);
  } else {
    omrSpent = Number(f.omr);
    await spendOmr(client, h, omrSpent, 'estate:feature');
    await bumpPrestige(client, ch.account_id, omrSpent);
    spent += omrSpent;
  }
  set.add(f.id);
  await upsertEstate(client, ch.account_id, { features: [...set].join(','), spent_omr: spent });
  if (h.owned) h.owned.estate = { name: cur.name || null, tier: Number(cur.tier || 0), spent_omr: spent };
  await h.track(client, ch.account_id, 'estate_feature', { feature: f.id, currency, omr: omrSpent, cash: cashSpent });
  return { ok: true, feature: f.id, name: f.name, currency, omr: omrSpent, ...(cashSpent > 0 ? { cash: cashSpent } : {}), spent };
}

export async function nameEstate(ch: CharacterRecord, name: DomainValue, client: PoolClientLike, h: ActionContext, rawCurrency?: unknown) {
  if (jailed(ch)) throw new GameError('jailed', 'No naming the estate from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No naming the estate from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse to name the estate.');
  if (witproActive(ch)) throw new GameError('witpro', 'No naming the estate under witness protection.');
  const currency = parseEstateCurrency(rawCurrency);
  const cur = await loadEstate(client, ch.account_id);
  if (Number(cur.tier || 0) < 1) throw new GameError('no_estate', "Buy a place before you name it.");
  const n = cleanText(name).replace(/\s+/g, ' ').trim().slice(0, 32); // strip HTML-injection chars (stored-XSS fix, R6)
  if (n.length < 2) throw new GameError('name', 'Give the place a name (2–32 characters, no < > " markup).');
  if (n === (cur.name || null)) throw new GameError('same', 'The estate already carries that name.');
  let spent = Number(cur.spent_omr || 0);
  let cashSpent = 0;
  let omrSpent = 0;
  if (currency === 'cash') {
    cashSpent = Number(ESTATE.NAME_CASH);
    await spendEstateCash(client, ch, h, cashSpent, 'estate:name', 'Naming the estate');
  } else {
    omrSpent = Number(ESTATE.NAME_OMR);
    await spendOmr(client, h, omrSpent, 'estate:name');
    await bumpPrestige(client, ch.account_id, omrSpent);
    spent += omrSpent;
  }
  await upsertEstate(client, ch.account_id, { name: n, spent_omr: spent });
  if (h.owned) h.owned.estate = { name: n, tier: Number(cur.tier || 0), spent_omr: spent };
  return { ok: true, estate: 'named', name: n, currency, omr: omrSpent, ...(cashSpent > 0 ? { cash: cashSpent } : {}), spent };
}

// ── STEP TWO: THE STAFF (the recurring $OMR payroll) + THE GALA (design §A) ──
async function staffRows(client: PoolClientLike, accountId: DomainValue) {
  return (await client.query('SELECT staff_id, hired_at FROM estate_staff WHERE account_id=$1 ORDER BY hired_at', [accountId])).rows;
}
function wageState(estate: DomainValue, staff: DomainValue, now = Date.now()) {
  const perDay = round2(staff.reduce((a: DomainValue, r: DomainValue) => a + (estateStaffOf(r.staff_id)?.wageOmrDay || 0), 0));
  if (!staff.length || !estate.staff_paid_at) return { perDay, owed: 0, elapsedMs: 0, walked: false };
  const elapsedMs = Math.max(0, now - new Date(estate.staff_paid_at).getTime());
  const walked = elapsedMs > ESTATE.STAFF_WALK_MS;
  const owed = round2(perDay * Math.min(elapsedMs, ESTATE.STAFF_WALK_MS) / 86400000);
  return { perDay, owed, elapsedMs, walked };
}
async function resolveWalk(client: PoolClientLike, accountId: DomainValue, estate: DomainValue, staff: DomainValue) {
  const w = wageState(estate, staff);
  if (!w.walked) return { estate, staff, walked: false };
  await client.query('DELETE FROM estate_staff WHERE account_id=$1', [accountId]);
  await upsertEstate(client, accountId, { staff_paid_at: null });
  return { estate: { ...estate, staff_paid_at: null }, staff: [], walked: true };
}

export async function hireStaff(ch: CharacterRecord, staffId: DomainValue, client: PoolClientLike, h: ActionContext, rawCurrency?: unknown) {
  if (jailed(ch)) throw new GameError('jailed', 'No hiring household staff from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No hiring household staff from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse to hire household staff.');
  if (witproActive(ch)) throw new GameError('witpro', 'No hiring household staff under witness protection.');
  const currency = parseEstateCurrency(rawCurrency);
  const s = estateStaffOf(staffId);
  if (!s) throw new GameError('staff', 'Nobody by that trade is looking for work.');
  const cur = await loadEstate(client, ch.account_id);
  const r = await resolveWalk(client, ch.account_id, cur, await staffRows(client, ch.account_id));
  if (Number(cur.tier || 0) < s.minTier)
    throw new GameError('tier', `${art(estateTierOf(s.minTier).name, 'A')} before ${art(s.name, 'a')} — the help needs somewhere to work.`);
  if (r.staff.some((x: DomainValue) => x.staff_id === s.id)) throw new GameError('hired', 'They already run your house.');
  const w = wageState(r.estate, r.staff);
  if (w.owed > 0) throw new GameError('wages', 'Settle the household wages before hiring anyone new.');
  let spent = Number(r.estate.spent_omr || 0);
  let cashSpent = 0;
  let omrSpent = 0;
  if (currency === 'cash') {
    if (s.hireCash == null || Number(s.minTier) > ESTATE.CASH_MAX_TIER) {
      throw new GameError('omr_only', `${s.name} is a Tier 4+ household retainer and requires $OMR.`);
    }
    cashSpent = Number(s.hireCash);
    await spendEstateCash(client, ch, h, cashSpent, 'estate:staff:hire', `Hiring ${s.name}`);
  } else {
    omrSpent = Number(s.hireOmr);
    await spendOmr(client, h, omrSpent, 'estate:staff:hire');
    await bumpPrestige(client, ch.account_id, omrSpent);
    spent += omrSpent;
  }
  await client.query('INSERT INTO estate_staff (account_id, staff_id) VALUES ($1,$2)', [ch.account_id, s.id]);
  await upsertEstate(client, ch.account_id, {
    staff_paid_at: r.staff.length ? r.estate.staff_paid_at : new Date(),
    spent_omr: spent });
  await h.track(client, ch.account_id, 'estate_staff_hire', { staff: s.id, currency, omr: omrSpent, cash: cashSpent });
  return {
    ok: true, staff: s.id, name: s.name, wageOmrDay: s.wageOmrDay, hireOmr: omrSpent, currency,
    ...(cashSpent > 0 ? { cash: cashSpent } : {}),
    walked: r.walked,
  };
}

export async function dismissStaff(ch: CharacterRecord, staffId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No dismissing household staff from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No dismissing household staff from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse to dismiss household staff.');
  if (witproActive(ch)) throw new GameError('witpro', 'No dismissing household staff under witness protection.');
  const cur = await loadEstate(client, ch.account_id);
  const r = await resolveWalk(client, ch.account_id, cur, await staffRows(client, ch.account_id));
  if (!r.staff.some((x: DomainValue) => x.staff_id === staffId)) throw new GameError('not_hired', "They don't work for you.");
  const w = wageState(r.estate, r.staff);
  if (w.owed > 0) throw new GameError('wages', 'Pay what the household is owed before letting anyone go.');
  await client.query('DELETE FROM estate_staff WHERE account_id=$1 AND staff_id=$2', [ch.account_id, staffId]);
  const remaining = r.staff.length - 1;
  if (!remaining) await upsertEstate(client, ch.account_id, { staff_paid_at: null });
  await h.track(client, ch.account_id, 'estate_staff_dismiss', { staff: staffId });
  return { ok: true, staffGone: estateStaffOf(staffId)?.name || staffId };
}

export async function payStaffWages(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, rawCurrency?: unknown) {
  if (jailed(ch)) throw new GameError('jailed', 'No settling household wages from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No settling household wages from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Step out of the safehouse to settle household wages.');
  if (witproActive(ch)) throw new GameError('witpro', 'No settling household wages under witness protection.');
  const currency = parseEstateCurrency(rawCurrency);
  const cur = await loadEstate(client, ch.account_id);
  const r = await resolveWalk(client, ch.account_id, cur, await staffRows(client, ch.account_id));
  if (r.walked && !r.staff.length) return { ok: true, walked: true, paid: 0 };
  if (!r.staff.length) throw new GameError('no_staff', 'Nobody on the payroll.');
  const w = wageState(r.estate, r.staff);
  if (!(w.owed > 0)) return { ok: true, paid: 0, perDay: w.perDay };
  let spent = Number(r.estate.spent_omr || 0);
  let cashPaid = 0;
  let omrPaid = 0;
  if (currency === 'cash') {
    const hasHighTierStaff = r.staff.some((x: DomainValue) => Number(estateStaffOf(x.staff_id)?.minTier || 99) > ESTATE.CASH_MAX_TIER);
    if (hasHighTierStaff) {
      throw new GameError('omr_only', 'Households with Tier 4+ staff (Capo of the House / Archivist) settle wages in $OMR.');
    }
    cashPaid = Math.max(1, Math.round(w.owed * ESTATE.WAGE_CASH_PER_OMR));
    await spendEstateCash(client, ch, h, cashPaid, 'estate:staff', 'Household wages');
  } else {
    omrPaid = w.owed;
    await spendOmr(client, h, omrPaid, 'estate:staff');
    await bumpPrestige(client, ch.account_id, omrPaid);
    spent += omrPaid;
  }
  await upsertEstate(client, ch.account_id, { staff_paid_at: new Date(), spent_omr: spent });
  await h.track(client, ch.account_id, 'estate_wages', { currency, omr: omrPaid, cash: cashPaid, staff: r.staff.length });
  return {
    ok: true, paid: currency === 'cash' ? cashPaid : omrPaid, currency,
    ...(cashPaid > 0 ? { cash: cashPaid } : {}),
    perDay: w.perDay, staff: r.staff.length,
  };
}

export async function throwGala(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, rawCurrency?: unknown) {
  if (jailed(ch)) throw new GameError('jailed', 'No hosting galas from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No hosting galas from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', "Can't throw a gala while you're to ground.");
  if (witproActive(ch)) throw new GameError('witpro', 'No throwing galas under witness protection.');
  const currency = parseEstateCurrency(rawCurrency);
  const cur = await loadEstate(client, ch.account_id);
  const r = await resolveWalk(client, ch.account_id, cur, await staffRows(client, ch.account_id));
  const tier = Number(r.estate.tier || 0);
  if (currency === 'cash') {
    if (tier < 1) throw new GameError('tier', 'Own at least a Safe House (Tier 1 Estate) to host a cash-funded syndicate gala.');
  } else {
    if (tier < ESTATE.GALA_MIN_TIER)
      throw new GameError('tier', `${art(estateTierOf(ESTATE.GALA_MIN_TIER).name, 'A')} before you host the city.`);
    if (!r.staff.some((x: DomainValue) => x.staff_id === 'butler'))
      throw new GameError('butler', 'Nobody throws a gala without a Butler running the door.');
  }
  if (r.staff.length > 0 && wageState(r.estate, r.staff).owed > 0)
    throw new GameError('wages', 'Pay the household before you make them work a party.');
  if (r.estate.gala_until && new Date(r.estate.gala_until) > new Date())
    throw new GameError('already', 'The party is already on — the doors are open.');
  let cost = 0;
  let cashCost = 0;
  let spentOmr = Number(r.estate.spent_omr || 0);
  if (currency === 'cash') {
    cashCost = Number(ESTATE.GALA_CASH_PER_TIER || 500_000) * tier;
    await spendEstateCash(client, ch, h, cashCost, 'estate:gala', 'Estate gala');
    cost = cashCost;
  } else {
    cost = ESTATE.GALA_OMR * tier;
    await spendOmr(client, h, cost, 'estate:gala');
    await bumpPrestige(client, ch.account_id, cost);
    spentOmr += cost;
  }
  const until = new Date(Date.now() + ESTATE.GALA_MS);
  await upsertEstate(client, ch.account_id, { gala_until: until,
    galas_hosted: Number(r.estate.galas_hosted || 0) + 1,
    spent_omr: spentOmr });
  const hostBonuses = await estateBonusesOf(client, ch.account_id);
  let hotLoot: unknown = null;
  await client.query('SAVEPOINT estate_gala_host_hl');
  try {
    const hl = await rollActivityHotLoot(client, h, ch, {
      source: 'estate_gala',
      dropChance: Math.min(0.95, 0.35 * hostBonuses.hotLootLuckMult),
      pityDelta: 1,
      isHuman: !h.acct?.agent_flag,
    });
    hotLoot = hl.drop;
    await client.query('RELEASE SAVEPOINT estate_gala_host_hl');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT estate_gala_host_hl').catch(() => {});
  }
  bus.emit('streets', { type: 'gala', host: ch.name, estate: r.estate.name || null, tier, currency });
  await h.track(client, ch.account_id, 'estate_gala', { currency, omr: currency === 'omr' ? cost : 0, cash: cashCost, tier });
  return {
    ok: true,
    cost,
    currency,
    ...(cashCost > 0 ? { cash: cashCost } : {}),
    until,
    hoursOpen: Math.round(ESTATE.GALA_MS / 3600000),
    crewBuffHours: Number(ESTATE.GALA_CREW_BUFF_HOURS || 24),
    ...(hotLoot ? { hotLoot } : {}),
  };
}

export async function attendGala(ch: CharacterRecord, hostCharacterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (hostCharacterId === ch.id) throw new GameError('self', "You can't be a guest at your own party.");
  if (jailed(ch))
    throw new GameError('jailed', 'No parties from a cell.'); // (red-team LOW) the design's 'not in lockup' gate
  if (hospitalized(ch)) throw new GameError('hosp', 'No parties from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', "Can't attend a gala while you're to ground.");
  if (witproActive(ch)) throw new GameError('witpro', 'No galas under witness protection.');
  const host = (await client.query(
    'SELECT id, name, account_id, alive, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE id=$1',
    [hostCharacterId],
  )).rows[0];
  if (!host || !host.alive) throw new GameError('gone', 'That host is gone.');
  if (jailed(host)) throw new GameError('host_unavailable', 'The host is in lockup — the gala doors are shut.');
  if (hospitalized(host)) throw new GameError('host_unavailable', 'The host is in the hospital — the gala is called off.');
  if (safeHoused(host)) throw new GameError('host_unavailable', 'The host went to ground — the gala doors are shut.');
  if (witproActive(host)) throw new GameError('host_unavailable', 'The host is under witness protection — the gala doors are shut.');
  const e = await loadEstate(client, host.account_id);
  if (!e.gala_until || new Date(e.gala_until) <= new Date())
    throw new GameError('no_gala', "There's no party at that address tonight.");
  try {
    await client.query('INSERT INTO gala_guests (host_account, guest_account, gala_key, guest_name) VALUES ($1,$2,$3,$4)',
      [host.account_id, ch.account_id, e.gala_until, ch.name]);
  } catch (err: DomainValue) {
    if (String(err?.code) === '23505') throw new GameError('attended', "You've already made your entrance.");
    throw err;
  }
  const n = Number((await client.query('SELECT COUNT(*) n FROM gala_guests WHERE host_account=$1 AND gala_key=$2',
    [host.account_id, e.gala_until])).rows[0].n);
  const humanGuests = Number((await client.query(
    `SELECT COUNT(*) n FROM gala_guests g
       LEFT JOIN account_persistent ap ON ap.account_id = g.guest_account
      WHERE g.host_account=$1 AND g.gala_key=$2 AND NOT COALESCE(ap.agent_flag, false)`,
    [host.account_id, e.gala_until])).rows[0].n);
  if (humanGuests > 0) {
    await client.query('UPDATE estates SET gala_best=$2 WHERE account_id=$1 AND gala_best < $2', [host.account_id, humanGuests]);
  }
  const hostBonuses = await estateBonusesOf(client, String(host.account_id));
  const guestBonuses = await estateBonusesOf(client, ch.account_id);
  const galaRewardSlot = await takeBoundedAccountDailyClaim(
    client,
    ch.account_id,
    dayOf(),
    'gala_guest_reward',
    `${host.account_id}:${new Date(e.gala_until).toISOString()}`,
    GALA_GUEST_REWARD_DAILY_CAP,
  );
  let energyRestored = 0;
  let nerveRestored = 0;
  let respectGain = 0;
  let hotLoot: unknown = null;
  if (galaRewardSlot) {
    const lvl = levelOf(Number(ch.respect || 0));
    const maxE = energyCapOf(lvl, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h.acct, 'energy')) + guestBonuses.energyCapBonus;
    const maxN = nerveCapOf(lvl, h.owned?.disciplines, ladderFx(h.acct, 'nerve')) + (h.owned?.curator100?.has?.('crimes') ? 2 : 0);
    const energyBefore = Number(ch.energy || 0);
    const nerveBefore = Number(ch.nerve || 0);
    ch.energy = Math.max(energyBefore, Math.min(maxE, energyBefore + 15));
    ch.nerve = Math.max(nerveBefore, Math.min(maxN, nerveBefore + 10));
    energyRestored = Math.max(0, Math.round(Number(ch.energy) - energyBefore));
    nerveRestored = Math.max(0, Math.round(Number(ch.nerve) - nerveBefore));
    const hostEstateTier = Number(e.tier || 0);
    respectGain = Math.min(120, Math.max(15, Math.round(35 * (1 + hostEstateTier * 0.15) * hostBonuses.galaRespectMult)));
    gainRespect(h, ch, respectGain);
    await client.query('SAVEPOINT estate_gala_visit_hl');
    try {
      const hl = await rollActivityHotLoot(client, h, ch, {
        source: 'estate_gala_visit',
        dropChance: Math.min(0.95, 0.2 * guestBonuses.hotLootLuckMult),
        pityDelta: 1,
        isHuman: !h.acct?.agent_flag,
      });
      hotLoot = hl.drop;
      await client.query('RELEASE SAVEPOINT estate_gala_visit_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT estate_gala_visit_hl').catch(() => {});
    }
  }
  await h.notify(client, host.id, 'gala_guest', { guest: ch.name, guests: n });
  await h.track(client, ch.account_id, 'estate_gala_attend', { host: host.name, respect: respectGain, capped: !galaRewardSlot });
  return {
    ok: true,
    host: host.name,
    estate: e.name || null,
    guests: n,
    guestReward: {
      respect: respectGain,
      energy: energyRestored,
      nerve: nerveRestored,
      buffHours: GALA_BUFF_HOURS,
      ...(!galaRewardSlot ? { capped: true } : {}),
    },
    ...(hotLoot ? { hotLoot } : {}),
  };
}

export async function estateLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT e.account_id, e.name, e.tier, e.spent_omr, e.galas_hosted, e.gala_best, c.name AS steward
       FROM estates e
       JOIN account_persistent ap ON ap.account_id = e.account_id AND NOT ap.agent_flag
       JOIN characters c ON c.account_id = e.account_id AND c.alive AND NOT c.is_npc
      WHERE e.spent_omr > 0
      ORDER BY e.spent_omr DESC, e.account_id LIMIT 15`)).rows;
  const staffCounts: DomainRow = {}; // counted in JS over a flat read (the pg-mem GROUP-BY-aggregate precedent)
  for (const r of (await pool.query('SELECT account_id FROM estate_staff')).rows)
    staffCounts[r.account_id] = (staffCounts[r.account_id] || 0) + 1;
  return { houses: rows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, estate: r.name || '(an unnamed place)',
    steward: r.steward, tier: Number(r.tier), tierName: estateTierOf(Number(r.tier))?.name || null,
    value: Math.floor(Number(r.spent_omr)), staff: staffCounts[r.account_id] || 0,
    galas: Number(r.galas_hosted || 0), bestGala: Number(r.gala_best || 0) })) };
}

export async function estateValue(client: PoolClientLike, accountId: DomainValue) {
  const e = await loadEstate(client, accountId);
  return { tier: Number(e.tier || 0), tierName: estateTierOf(Number(e.tier || 0))?.name || null,
    name: e.name || null, spent: Math.floor(Number(e.spent_omr || 0)) };
}
