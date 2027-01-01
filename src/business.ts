import type { ActionContext, CharacterRecord, DbPool, DomainValue, OwnerRef, PoolClientLike, Queryable } from './types.ts';
// Business Empire — the PREMIUM, acquired-later personal front layer. Distinct from the flat
import crypto from 'node:crypto';
import { GameError, assertStreetActor, bus, characterStatPerks, effectiveStat, skillMult, trunkCap, bumpMastery, masteryFx, withCharacter } from './game.ts';
import { CONSTANTS, M3, DISTRICTS, districtName, BUSINESSES, SKILLS, BUSINESS_EMPIRE, RIVALS, POPULATION, CRIME_SYNERGY, SPEAKEASY, KITCHEN, deedCornerOwed, deedController, hasActiveInsideTip, bloodlineDoctrineOf, businessOf, businessTierOf, businessMaxTier, businessAssessedValue, goodMinLevelOf, launderRankOf, levelOf, dayOf, weekOf, priceBlock, pathFx, isMade, jailed, hospitalized, safeHoused, witproActive, usd, art , coolLeft, coolWait, seasonActFx, activeSyndicateSynergies, dynastyCrownPerksOf, diaryPerksOf, hasMasteryUnlock, hasTriadSynergy } from './rules.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { activeOrdinance } from './commission.ts';
import { recordRival, revengeOwed } from './rivals.ts';
import { bumpHonor } from './honor.ts';
import { denAvailable, denDistribute } from './casino.ts';
import { spendOmr } from './vanity.ts';
import { checkpointCasinoRakeback, casinoRakebackClaim } from './casinorakeback.ts';
import { setCargo } from './economy.ts';
import { activeGuardSoldier } from './soldiers.ts';
import { activeDistrictRacketAura } from './territory.ts';
import { activeDynastyConsigliereOf, marriedPartnerAccount } from './dynasty.ts';
import { recordInfrastructureWarPoints, sleepWindowActive, warActive } from './social/shared.ts';
import { hasDistrictLandmark } from './landmarks.ts';
import { activeMonumentPhaseBonus } from './megaproject.ts';
import { claimMatchingSabotage } from './social/contracts.ts';
import { serviceGangWarBonds } from './social/gangs.ts';
import { garnishWelsherDebt } from './loans.ts';
import { grantMaterial, mintItem, wearItemDurability } from './items.ts';
import { estateBonusesOf } from './estate.ts';
import { pactActive } from './diplomacy.ts';
import { deedFootprintOf, hasDistrictInnerCircle } from './worldgraph.ts';

const uid = () => crypto.randomUUID();
const rand = (a: DomainValue, b: DomainValue) => a + Math.floor(Math.random() * (b - a + 1));

function parseStrictInt(raw: unknown, code: string, msg: string): number {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw)) return raw;
    throw new GameError(code, msg);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  throw new GameError(code, msg);
}

function resolvePrelockedCharIds(arg: DomainValue): ReadonlySet<string> | null {
  if (!arg) return null;
  if (arg instanceof Set) return arg as ReadonlySet<string>;
  if (arg.prelockedCharIds instanceof Set) return arg.prelockedCharIds as ReadonlySet<string>;
  if (arg.prelocked instanceof Set) return arg.prelocked as ReadonlySet<string>;
  return null;
}

export const isTorched = (row: DomainValue, now = Date.now()) =>
  !!(row?.torched_until && new Date(row.torched_until).getTime() > now);

export const STOCKABLE_GOODS = Object.freeze(['gin', 'shine', 'cigars', 'bearer', 'silk', 'coffee']);
export const STOCK_LOT_UNITS = 5;
export const STOCK_DURATION_MS = 12 * 3600 * 1000;
export const STOCK_INCOME_MULT = 1.20;

export const isStocked = (row: DomainValue, now = Date.now()) =>
  !!(row?.launder_at && new Date(row.launder_at).getTime() > now + 1000);

export const stockedSeconds = (row: DomainValue, now = Date.now()) =>
  isStocked(row, now) ? Math.max(0, Math.ceil((new Date(row.launder_at).getTime() - now) / 1000)) : 0;

export function seasonalStandingEfficiency(kind: DomainValue, ownerLevel?: number | null): number {
  if (ownerLevel == null) return 1;
  const reqLvl = Number(businessOf(kind)?.lvl || 1);
  if (reqLvl <= 1 || ownerLevel >= reqLvl) return 1;
  const progress = Math.max(0, Number(ownerLevel) - 1) / Math.max(1, reqLvl - 1);
  return Math.max(0.25, Math.min(1, 0.25 + 0.75 * progress));
}

export function accrued(row: DomainValue, ownerLevel?: number | null) {
  const tier = businessTierOf(row.kind, row.tier);
  if (!tier) return 0;
  const now = Date.now();
  const lastCollectMs = new Date(row.last_collect_at).getTime();
  const winStart = Math.max(lastCollectMs, now - CONSTANTS.BUSINESS_CAP_MS);
  const elapsed = Math.max(0, now - winStart);
  if (elapsed <= 0) return 0;
  const baseMult = (isTorched(row, now) ? 0.5 : 1) * seasonalStandingEfficiency(row.kind, ownerLevel);
  const launderEndMs = row?.launder_at ? new Date(row.launder_at).getTime() : 0;
  let stockedMs = 0;
  if (launderEndMs > winStart + 1000) {
    const stockedStartMs = row?.stocked_from_at
      ? Math.max(winStart, new Date(row.stocked_from_at).getTime())
      : (launderEndMs > now + 1000 ? winStart : now);
    const stockedEndMs = Math.min(now, launderEndMs);
    stockedMs = Math.max(0, stockedEndMs - stockedStartMs);
  }
  const unstockedMs = Math.max(0, elapsed - stockedMs);
  const effMs = unstockedMs + stockedMs * STOCK_INCOME_MULT;
  return Math.floor(tier.incomePerHr * baseMult * effMs / 3600000);
}

async function creditFrontIncome(ch: CharacterRecord, raw: DomainValue, client: PoolClientLike, h: ActionContext) {
  const income = Math.floor(raw * pathFx(ch, 'frontIncome'));
  if (income > 0) {
    ch.cash = Number(ch.cash) + income;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: income, reason: 'business:income' });
    await client.query('UPDATE account_persistent SET tycoon_earned = tycoon_earned + $1 WHERE account_id=$2', [income, ch.account_id]);
  }
  return income;
}

export const npcPendingScale = (isNpc: DomainValue, pending: DomainValue) =>
  (isNpc ? Math.floor(pending * POPULATION.MARKS.FRONT_INCOME_BPS / 10000) : pending);

export const upkeepBps = (count = 1) =>
  CONSTANTS.BUSINESS_UPKEEP_BPS + CONSTANTS.BUSINESS_UPKEEP_PROG_BPS * Math.max(0, count - 1);

export const effectivePadCount = (rows: DomainValue[] = []) =>
  Math.max(1, rows.filter((r: DomainValue) => (businessOf(r?.kind)?.lvl || 15) >= 15).length);

export const rowPadCount = (row: DomainValue, rows: DomainValue[] = []) =>
  (businessOf(row?.kind)?.lvl || 15) < 15 ? 1 : effectivePadCount(rows);

export const BUSINESS_UPKEEP_DISCOUNT_FLOOR = 0.70;
export const BUSINESS_HOUSE_TAX_BPS = 2500;

export const upkeepPerHr = (tier: DomainValue, count = 1, standingEff = 1) =>
  Math.floor((tier?.incomePerHr || 0) * standingEff * (upkeepBps(count) / 10000));

export function upkeepOwed(
  row: DomainValue,
  count = 1,
  now = Date.now(),
  ownerLevel?: number | null,
  effectiveIncomeMult = 1,
) {
  const tier = businessTierOf(row.kind, row.tier);
  if (!tier) return 0;
  const elapsed = Math.min(now - new Date(row.upkeep_at).getTime(), CONSTANTS.BUSINESS_UPKEEP_CAP_MS);
  const eff = seasonalStandingEfficiency(row.kind, ownerLevel);
  const stockedMult = isStocked(row, now) ? STOCK_INCOME_MULT : 1;
  const specUpkeepMult = (row?.spec && BUSINESS_EMPIRE.SPECS[row.spec]?.upkeepMult) || 1;
  const incomeMult = Math.max(1, Number(effectiveIncomeMult) || 1) * stockedMult;
  return Math.floor(tier.incomePerHr * eff * incomeMult * specUpkeepMult * (upkeepBps(count) / 10000) * Math.max(0, elapsed) / 3600000);
}
export const isCold = (row: DomainValue, now = Date.now()) =>
  now - new Date(row.upkeep_at).getTime() >= CONSTANTS.BUSINESS_UPKEEP_COLD_MS;
export const coldSeconds = (row: DomainValue, now = Date.now()) => Math.max(0,
  Math.ceil((new Date(row.upkeep_at).getTime() + CONSTANTS.BUSINESS_UPKEEP_COLD_MS - now) / 1000));

function subtractIntFromRational(cursorStr: DomainValue, delta: number): string {
  if (!delta) return String(cursorStr);
  const [nStr, dStr = '1'] = String(cursorStr).split('/');
  const n = BigInt(nStr);
  const d = BigInt(dStr);
  const nextN = n - BigInt(delta) * d;
  return d === 1n ? nextN.toString() : `${nextN}/${d}`;
}

function carryStockedWindow(row: DomainValue, nowMs: number, durationMs: number) {
  const alreadyStocked = isStocked(row, nowMs);
  const baseMs = Math.max(nowMs, row.launder_at ? new Date(row.launder_at).getTime() : 0);
  const stockedUntil = new Date(Math.min(nowMs + CONSTANTS.BUSINESS_CAP_MS, baseMs + durationMs));
  if (alreadyStocked && row.stocked_from_at) {
    return { stockedUntil, stockedFrom: new Date(row.stocked_from_at) };
  }
  const lastCollectMs = row.last_collect_at ? new Date(row.last_collect_at).getTime() : nowMs;
  const winStart = Math.max(lastCollectMs, nowMs - CONSTANTS.BUSINESS_CAP_MS);
  const prevEndMs = row.launder_at ? new Date(row.launder_at).getTime() : 0;
  let priorStockedMs = 0;
  if (prevEndMs > winStart + 1000 && row.stocked_from_at) {
    const prevStartMs = Math.max(winStart, new Date(row.stocked_from_at).getTime());
    priorStockedMs = Math.max(0, Math.min(nowMs, prevEndMs) - prevStartMs);
  }
  const carriedFromMs = Math.max(winStart, nowMs - priorStockedMs);
  return { stockedUntil, stockedFrom: new Date(carriedFromMs) };
}

async function takeHouse(client: PoolClientLike, tax: DomainValue) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}

// ── step two: the RISK layer — scrutiny + Bureau raids (lazy, the §7.1 kitchen-raid pattern) ──
const specDecayMult = (row: DomainValue) => (row.spec && BUSINESS_EMPIRE.SPECS[row.spec]?.decayMult) || 1;
export function decayedScrutiny(row: DomainValue, now = Date.now()) {
  const hrs = Math.max(0, now - new Date(row.scrutiny_at).getTime()) / 3600000;
  return Math.max(0, Number(row.scrutiny) - hrs * CONSTANTS.BUSINESS_SCRUTINY_DECAY_HR * specDecayMult(row));
}

async function resolveScrutiny(ch: CharacterRecord, row: DomainValue, client: PoolClientLike, h: ActionContext) {
  const now = Date.now();
  const scr0 = Number(row.scrutiny);
  const elapsedHrs = Math.max(0, now - new Date(row.scrutiny_at).getTime()) / 3600000;
  const scr = Math.max(0, scr0 - elapsedHrs * CONSTANTS.BUSINESS_SCRUTINY_DECAY_HR * specDecayMult(row)); // THE FIXER cools 2×
  if (scr0 >= CONSTANTS.BUSINESS_RAID_THRESHOLD) {
    const decayRate = CONSTANTS.BUSINESS_SCRUTINY_DECAY_HR * specDecayMult(row);
    const hrsAbove = Math.min(elapsedHrs, (scr0 - CONSTANTS.BUSINESS_RAID_THRESHOLD) / Math.max(1e-6, decayRate));
    const minAbove = Math.min(1440, hrsAbove * 60);
    const p = Number(process.env.BUSINESS_RAID_P ?? CONSTANTS.BUSINESS_RAID_P_PER_MIN);
    let pWindow = 1 - Math.pow(1 - p, minAbove);
    let jammerSuppressed = false;
    if (process.env.BUSINESS_RAID_P == null && pWindow > 0 && ch.account_id) {
      const wornAcct = await wearItemDurability(client, { scope: 'account', id: String(ch.account_id) }, 'item:signal_jammer', 25);
      jammerSuppressed = wornAcct.worn
        || (await wearItemDurability(client, { scope: 'character', id: String(ch.id) }, 'item:signal_jammer', 25)).worn;
      if (jammerSuppressed) pWindow *= 0.5;
    }
    const roll = Math.random();
    if (roll < pWindow) {
      const seized = accrued(row, levelOf(Number(ch.respect)));
      const tier: DomainValue = businessTierOf(row.kind, row.tier);
      const fineMult = (row.spec && BUSINESS_EMPIRE.SPECS[row.spec]?.fineMult) || 1;
      const fine = Math.min(Math.floor(tier.cost * CONSTANTS.BUSINESS_RAID_FINE_RATE * fineMult),
        Math.max(0, Math.floor(Number(ch.cash) + Number(ch.bank))));
      const fromPocket = Math.min(fine, Math.max(0, Math.floor(Number(ch.cash))));
      ch.cash = Number(ch.cash) - fromPocket;
      ch.bank = Number(ch.bank) - (fine - fromPocket);
      ch.bank_intransit = Math.min(Number(ch.bank_intransit || 0), Math.max(0, Number(ch.bank)));
      row.scrutiny = 0; row.scrutiny_at = new Date(now); row.last_collect_at = new Date(now);
      await client.query('UPDATE businesses SET scrutiny=0, scrutiny_at=now(), last_collect_at=now() WHERE id=$1', [row.id]);
      if (fine > 0) await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fine, reason: 'business:raid' });
      await h.rngLog(client, ch.id, `business:raid:${row.kind}`, roll, `raided (P ${pWindow.toFixed(4)}, seized $${seized}, fined $${fine})`);
      await h.notify(client, ch.id, 'business_raid', { kind: row.kind, kindName: businessOf(row.kind)?.name || row.kind, seized, fine });
      await h.track(client, ch.account_id, 'business_raid', { kind: row.kind, tier: Number(row.tier), seized, fine });
      return { raided: true, kind: row.kind, kindName: businessOf(row.kind)?.name || row.kind, seized, fine };
    }
  }
  row.scrutiny = scr; row.scrutiny_at = new Date(now);
  await client.query('UPDATE businesses SET scrutiny=$2, scrutiny_at=now() WHERE id=$1', [row.id, scr]);
  return { raided: false };
}

async function addIncomeScrutiny(row: DomainValue, banked: DomainValue, client: PoolClientLike, ch: DomainValue = null, owned: DomainValue = null) {
  const t = businessTierOf(row.kind, row.tier);
  if (!t || banked <= 0) return;
  const specMult = (row.spec && BUSINESS_EMPIRE.SPECS[row.spec]?.scrutinyMult) || 1;
  const frontDist = row?.district || ch?.loc || 'docks';
  let favorMult = 1;
  if (owned) {
    const syns = activeSyndicateSynergies({
      activeSetId: owned.hotLootFx?.activeSet?.id || null,
      skills: owned.skills || null,
    });
    if (syns.some((s) => s.id === 'iron_consigliere')) favorMult *= 0.85;
  }
  if (ch?.id && frontDist) {
    const gen = Math.max(1, Number(ch.generation || 1));
    const inner = await hasDistrictInnerCircle(client, String(ch.id), gen, String(frontDist));
    if (inner) favorMult = 0.85;
    const arcDone = (await client.query(
      `SELECT 1 FROM mystery_instances
        WHERE owner_scope='character' AND owner_id=$1 AND graph_id=$2 AND status='completed' LIMIT 1`,
      [ch.id, `district-${frontDist}-story`],
    )).rows[0];
    if (arcDone) favorMult *= 0.90;
  }
  if (ch?.account_id) {
    const estate = await estateBonusesOf(client, String(ch.account_id));
    if (estate.scrutinyCutMult < 1) favorMult *= estate.scrutinyCutMult;
    const consigliere = await activeDynastyConsigliereOf(client, ch.account_id);
    if (consigliere) favorMult *= 0.90;
    const curWeek = weekOf();
    const policeConc = (await client.query(
      `SELECT 1 FROM municipal_concessions
        WHERE holder_account=$1 AND kind='police_patronage' AND settled_at IS NOT NULL AND (week=$2 OR week=$3)
        LIMIT 1`,
      [ch.account_id, curWeek, curWeek - 1],
    )).rows[0];
    if (policeConc) favorMult *= 0.80;
    if (frontDist && await hasDistrictLandmark(client, ch.account_id, frontDist)) favorMult *= 0.90;
    if (frontDist) {
      const mpPhase = await activeMonumentPhaseBonus(client, frontDist);
      if (mpPhase.districtScrutinyMult < 1) favorMult *= mpPhase.districtScrutinyMult;
      const deedFootprint = await deedFootprintOf(client, String(ch.account_id), String(frontDist));
      if (deedFootprint.scrutinyMult < 1) favorMult *= deedFootprint.scrutinyMult;
    }
  }
  if (ch?.id && frontDist) {
    const gm = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [ch.id])).rows[0];
    if (gm?.gang_id) {
      const aura = await activeDistrictRacketAura(client, gm.gang_id, frontDist);
      favorMult *= aura.scrutinyMult;
    }
  }
  if (ch) {
    const cunningScrutinyMult = characterStatPerks(ch, owned || {}).scrutinyCutMult;
    if (cunningScrutinyMult > 0 && cunningScrutinyMult < 1) favorMult *= cunningScrutinyMult;
    if (hasMasteryUnlock(owned, 'empire', 30)) favorMult *= 0.90;
    if (hasMasteryUnlock(owned, 'espionage', 40)) favorMult *= 0.88;
  }
  const ordMult = (await activeOrdinance(client))?.scrutinyMult || 1;
  const add = CONSTANTS.BUSINESS_SCRUTINY_PER_INCOME_DAY * (banked / (t.incomePerHr * 24)) * specMult * favorMult * ordMult;
  const ns = Math.min(CONSTANTS.BUSINESS_SCRUTINY_MAX, Number(row.scrutiny) + add);
  row.scrutiny = ns;
  await client.query('UPDATE businesses SET scrutiny=$2, scrutiny_at=now() WHERE id=$1', [row.id, ns]);
  if (ch && Number(row.tier) >= 3 && banked >= 250000 && Number(ch.heat_exposure || 0) < 240) {
    const expGain = Math.round(Math.min(8, Math.floor(banked / 250000)) * seasonActFx('highTierExposureMult'));
    ch.heat_exposure = Math.min(240, Number(ch.heat_exposure || 0) + expGain);
  }
}

async function settleDistrictProtectionPads(
  ch: CharacterRecord,
  collectedRows: Array<{ row: DomainValue; rawInc: number }>,
  client: PoolClientLike,
  h: ActionContext,
  prelockedCharIds: ReadonlySet<string> | null = null,
) {
  if (!collectedRows.length) return 0;
  const dRows = (await client.query('SELECT id, holder_gang, protection_bps FROM districts')).rows;
  const distMap = new Map<string, DomainValue>(dRows.map((d: DomainValue) => [String(d.id), d]));
  let protectionPaid = 0;
  const frontIncomeMult = pathFx(ch, 'frontIncome');
  const padByGang = new Map<string, number>();
  for (const { row: b, rawInc } of collectedRows) {
    const d = distMap.get(String(b.district || 'docks'));
    const holderGang = d?.holder_gang ? String(d.holder_gang) : null;
    const bps = Number(d?.protection_bps || 0);
    if (!holderGang || (h.owned?.gangId && holderGang === String(h.owned.gangId)) || !(bps > 0) || b.refuse_protection) continue;
    const frontNet = Math.floor(rawInc * frontIncomeMult);
    const rawPad = Math.floor(frontNet * bps / 10000);
    if (rawPad > 0) {
      padByGang.set(holderGang, (padByGang.get(holderGang) || 0) + rawPad);
    }
  }
  const gangIds = [...padByGang.keys()].sort();
  if (!gangIds.length) return 0;
  const liveGangs = new Set<string>();
  for (const gangId of gangIds) {
    const gRow = (await client.query('SELECT id FROM gangs WHERE id = $1 FOR UPDATE', [gangId])).rows[0];
    if (gRow) liveGangs.add(gangId);
  }
  const settledGangs: Array<{ holderGang: string; pad: number }> = [];
  for (const holderGang of gangIds) {
    if (!liveGangs.has(holderGang)) continue;
    const rawPad = padByGang.get(holderGang) || 0;
    const pad = Math.min(rawPad, Math.max(0, Math.floor(Number(ch.cash))));
    if (pad <= 0) continue;
    const upd = await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id = $1', [holderGang, pad]);
    if (upd.rowCount) {
      ch.cash = Number(ch.cash) - pad;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -pad, reason: 'protection:pad', counterparty: holderGang });
      settledGangs.push({ holderGang, pad });
      protectionPaid += pad;
    }
  }
  for (const { holderGang, pad } of settledGangs) {
    await serviceGangWarBonds(client, holderGang, pad, h.ledger, ch, prelockedCharIds);
  }
  return protectionPaid;
}

async function holderEnforcementActive(client: Queryable, biz: DomainValue, actorGangId: DomainValue) {
  if (!biz?.refuse_protection || !actorGangId) return false;
  const dist = biz.district || 'docks';
  const d = (await client.query('SELECT holder_gang FROM districts WHERE id=$1', [dist])).rows[0];
  return Boolean(d?.holder_gang && d.holder_gang === actorGangId);
}

export async function buyBusiness(ch: CharacterRecord, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't open a front from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "Can't open a front while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', "Can't open a front under witness protection.");
  const cat = businessOf(kind);
  if (!cat) throw new GameError('bad_business', 'No such business.');
  if (levelOf(Number(ch.respect)) < cat.lvl) throw new GameError('level', `${art(cat.name, 'The')} opens up at level ${cat.lvl}.`);
  const existing = (await client.query('SELECT id FROM businesses WHERE character_id=$1 AND kind=$2', [ch.id, kind])).rows[0];
  if (existing) throw new GameError('exists', `You already run ${art(cat.name, 'a')} — upgrade it instead.`);
  const tier = cat.tiers[0];
  if (Number(ch.cash) < tier.cost) throw new GameError('cash', `${art(cat.name, 'The')} costs ${usd(tier.cost)} to set up.`);
  ch.cash = Number(ch.cash) - tier.cost;
  const id = uid();
  const dist = ch.loc || 'docks';
  const rake: DomainValue = kind === 'casino' ? await checkpointCasinoRakeback(client) : null;
  await client.query('INSERT INTO businesses (id, character_id, kind, tier, district) VALUES ($1,$2,$3,1,$4)', [id, ch.id, kind, dist]);
  if (kind === 'casino') {
    await client.query('UPDATE businesses SET rake_cursor=$2, rake_index_cursor=$3 WHERE id=$1', [id, rake.volume, rake.index]);
  }
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -tier.cost, reason: 'business:buy' });
  await takeHouse(client, Math.floor(tier.cost * BUSINESS_HOUSE_TAX_BPS / 10000));
  await bumpMastery(client, h, ch, 'empire', 'buy_front');
  h.owned.businesses = await businessesOf(client, ch.id); // keep the returned view fresh
  return { ok: true, id, kind, name: cat.name, tier: 1, district: dist };
}

export async function relocateBusiness(ch: CharacterRecord, bizId: DomainValue, toDistrict: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't relocate a front from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before relocating a front.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before relocating a front.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before relocating a front.');
  const dist = DISTRICTS.find((d: DomainValue) => d.id === String(toDistrict || '').trim())?.id;
  if (!dist) throw new GameError('bad_district', 'Choose a valid destination district.');
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [String(bizId || ''), ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  const curDist = r.district || 'docks';
  if (curDist === dist) throw new GameError('same_district', 'That front already operates in that district.');
  const cost = 25000;
  if (Number(ch.cash) < cost) throw new GameError('cash', `Relocating ${art(businessOf(r.kind)?.name || r.kind)} costs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  await client.query('UPDATE businesses SET district=$2 WHERE id=$1', [r.id, dist]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'business:relocate' });
  h.owned.businesses = await businessesOf(client, ch.id);
  await takeHouse(client, cost);
  return {
    ok: true,
    op: 'business_relocate',
    id: r.id,
    kind: r.kind,
    kindName: businessOf(r.kind)?.name || r.kind,
    fromDistrict: curDist,
    district: dist,
    districtName: districtName(dist),
    cost,
  };
}

export async function setBusinessDefiance(ch: CharacterRecord, bizId: DomainValue, refuse: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't set front policy from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before changing front policy.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before changing front protection policy.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before changing front protection policy.');
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [String(bizId || ''), ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  const flag = !!refuse;
  await client.query('UPDATE businesses SET refuse_protection=$2 WHERE id=$1', [r.id, flag]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return {
    ok: true,
    op: 'business_defiance',
    id: r.id,
    kind: r.kind,
    kindName: businessOf(r.kind)?.name || r.kind,
    district: r.district || 'docks',
    refuseProtection: flag,
  };
}

export async function collectBusiness(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, prelockedOrOpts: DomainValue = null) {
  if (jailed(ch)) throw new GameError('jailed', "You can't collect from your fronts while in lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — collection waits until you're on your feet.");
  if (safeHoused(ch)) throw new GameError('safe', "Nobody hands the take to a ghost — collection waits until you surface.");
  if (witproActive(ch)) throw new GameError('witpro', "Nobody hands the take to a ghost in witness protection — surface first.");
  const prelockedCharIds = resolvePrelockedCharIds(prelockedOrOpts);
  const rows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 ORDER BY id FOR UPDATE', [ch.id])).rows;
  let padPaid = 0;
  let padHouseTax = 0;
  if (isMade(h.acct) && rows.length) {
    const padRes = await settlePad(ch, rows, client, h);
    padPaid = padRes.paid;
    padHouseTax = padRes.houseTax;
  }
  let total = 0, rakeback = 0; const raids: DomainValue[] = [];
  const collectedRows: Array<{ row: DomainValue; rawInc: number }> = [];
  let cold = 0;
  const ownerLvl = levelOf(Number(ch.respect));
  for (const r of rows) {
    const res = await resolveScrutiny(ch, r, client, h);
    if (res.raided) { raids.push(res); continue; }
    if (isCold(r)) { cold++; continue; }
    const inc = accrued(r, ownerLvl);
    if (inc > 0) {
      total += inc;
      collectedRows.push({ row: r, rawInc: inc });
      await client.query('UPDATE businesses SET last_collect_at=now() WHERE id=$1', [r.id]);
      await addIncomeScrutiny(r, inc, client, ch, h.owned);
    }
    if (r.kind === 'casino') {
      const rake = await checkpointCasinoRakeback(client);
      const { amount: share, paidCursor } = casinoRakebackClaim(r, rake);
      const avail = share > 0 ? Math.max(0, Math.floor(await denAvailable(client))) : 0;
      const paid = Math.min(share, avail);
      if (paid > 0) {
        rakeback += paid;
        await denDistribute(client, paid);
        const nextCursor = paid === share ? paidCursor : subtractIntFromRational(paidCursor, share - paid);
        await client.query('UPDATE businesses SET rake_cursor=$2, rake_index_cursor=$3 WHERE id=$1', [r.id, rake.volume, nextCursor]);
      }
    }
  }
  let protectionPaid = 0;
  let garnished = 0;
  if (total > 0) {
    total = await creditFrontIncome(ch, total, client, h);
    protectionPaid = await settleDistrictProtectionPads(ch, collectedRows, client, h, prelockedCharIds);
    garnished = await garnishWelsherDebt(client, ch, total, h.ledger);
    if (garnished > 0) ch.cash = Number(ch.cash) - garnished;
  }
  if (rakeback > 0) {
    ch.cash = Number(ch.cash) + rakeback;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: rakeback, reason: 'casino:rakeback' });
  }
  if (total <= 0 && rakeback <= 0 && !raids.length && !cold && !padPaid) return { ok: true, collect: 'business', collected: 0 };
  if ((total > 0 || rakeback > 0) && h.bumpDaily) await h.bumpDaily(client, ch.id, 'business', 1);
  if (total > 0) await bumpMastery(client, h, ch, 'empire', 'collect_front');
  h.owned.businesses = await businessesOf(client, ch.id);
  if (padHouseTax > 0) await takeHouse(client, padHouseTax); // singleton street_tax strictly LAST (canonical order)
  return { ok: true, collect: 'business', collected: total, businesses: rows.length,
    ...(rakeback > 0 ? { rakeback } : {}), ...(raids.length ? { raids } : {}),
    ...(cold ? { cold } : {}), ...(padPaid > 0 ? { padPaid } : {}),
    ...(protectionPaid > 0 ? { protectionPaid } : {}),
    ...(garnished > 0 ? { garnished } : {}) };
}

export async function sweepSafeBusinesses(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  const safeOnly = !opts || opts.safeOnly !== false;
  if (jailed(ch)) throw new GameError('jailed', "You can't collect from your fronts while in lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — collection waits until you're on your feet.");
  if (safeHoused(ch)) throw new GameError('safe', "Nobody hands the take to a ghost — collection waits until you surface.");
  if (witproActive(ch)) throw new GameError('witpro', "Nobody hands the take to a ghost in witness protection — surface first.");
  const prelockedCharIds = resolvePrelockedCharIds(opts);
  const rows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 ORDER BY id FOR UPDATE', [ch.id])).rows;
  let padPaid = 0;
  let padHouseTax = 0;
  if (isMade(h.acct) && rows.length) {
    const padRes = await settlePad(ch, rows, client, h);
    padPaid = padRes.paid;
    padHouseTax = padRes.houseTax;
  }
  let total = 0, skippedHot = 0, cold = 0; const raids: DomainValue[] = [];
  const collectedRows: Array<{ row: DomainValue; rawInc: number }> = [];
  const ownerLvl = levelOf(Number(ch.respect));
  for (const r of rows) {
    if (safeOnly && (Number(r.scrutiny) >= CONSTANTS.BUSINESS_RAID_THRESHOLD || decayedScrutiny(r) >= CONSTANTS.BUSINESS_RAID_THRESHOLD)) {
      skippedHot++;
      continue;
    }
    const res = await resolveScrutiny(ch, r, client, h);
    if (res.raided) { raids.push(res); continue; }
    if (isCold(r)) { cold++; continue; }
    const inc = accrued(r, ownerLvl);
    if (inc > 0) {
      total += inc;
      collectedRows.push({ row: r, rawInc: inc });
      await client.query('UPDATE businesses SET last_collect_at=now() WHERE id=$1', [r.id]);
      await addIncomeScrutiny(r, inc, client, ch, h.owned);
    }
  }
  let protectionPaid = 0;
  let garnished = 0;
  if (total > 0) {
    total = await creditFrontIncome(ch, total, client, h);
    protectionPaid = await settleDistrictProtectionPads(ch, collectedRows, client, h, prelockedCharIds);
    garnished = await garnishWelsherDebt(client, ch, total, h.ledger);
    if (garnished > 0) ch.cash = Number(ch.cash) - garnished;
    if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'business', 1);
  }
  h.owned.businesses = await businessesOf(client, ch.id);
  if (padHouseTax > 0) await takeHouse(client, padHouseTax); // singleton street_tax strictly LAST (canonical order)
  return {
    collected: total,
    skippedHot,
    cold,
    padPaid,
    raids,
    ...(protectionPaid > 0 ? { protectionPaid } : {}),
    ...(garnished > 0 ? { garnished } : {}),
  };
}

async function padUpkeepDiscountMult(client: PoolClientLike, ch: CharacterRecord, h: ActionContext, district: DomainValue = null) {
  let mult = 1;
  const frontDist = district || ch?.loc || null;
  if (ch?.account_id) {
    const curWeek = weekOf();
    const wardConc = (await client.query(
      `SELECT 1 FROM municipal_concessions
        WHERE holder_account=$1 AND kind='ward_boss' AND settled_at IS NOT NULL AND (week=$2 OR week=$3)
        LIMIT 1`,
      [ch.account_id, curWeek, curWeek - 1],
    )).rows[0];
    if (wardConc) mult *= 0.85;
    if (frontDist) {
      const ks = (await client.query(
        `SELECT 1 FROM item_instances
          WHERE state='active' AND definition_hash IS NULL AND template_id=$3
            AND ((owner_scope='account' AND owner_id=$1) OR (owner_scope='character' AND owner_id=$2))
          LIMIT 1`,
        [ch.account_id, ch.id, `item:district_${frontDist}_keepsake`],
      )).rows[0];
      if (ks) mult *= 0.90;
    }
  }
  const gangId = h?.owned?.gangId;
  if (gangId && frontDist) {
    const aura = await activeDistrictRacketAura(client, gangId, frontDist);
    mult *= aura.upkeepMult;
  }
  const doc: DomainValue = bloodlineDoctrineOf(h?.acct?.bloodline_doctrine);
  const docUpkeepMult = typeof doc?.upkeepMult === 'number' ? doc.upkeepMult : (doc?.id === 'kingpin' ? 0.90 : 1);
  mult *= docUpkeepMult;
  mult *= dynastyCrownPerksOf(h?.acct?.dynasty_crown).upkeepDiscountMult;
  mult *= masteryFx(h, 'empire');
  mult *= diaryPerksOf(h?.owned?.diaries).cathedralUpkeepMult;
  if (h?.owned) {
    const syns = activeSyndicateSynergies({
      activeSetId: h.owned.hotLootFx?.activeSet?.id || null,
      skills: h.owned.skills || null,
    });
    if (syns.some((s) => s.id === 'iron_consigliere')) mult *= 0.90;
  }
  if (ch?.account_id && frontDist) {
    const deedFootprint = await deedFootprintOf(client, String(ch.account_id), String(frontDist));
    if (deedFootprint.upkeepMult < 1) mult *= deedFootprint.upkeepMult;
  }
  return Math.max(BUSINESS_UPKEEP_DISCOUNT_FLOOR, mult);
}

async function frontDefenseDelta(client: PoolClientLike, ownerCh: DomainValue, ownerGangId: DomainValue, district: DomainValue = null, ownerOwned: DomainValue = null) {
  let delta = 0;
  if (!ownerCh?.id) return 0;
  const frontDist = district || ownerCh.loc || null;
  const guard: DomainValue = await activeGuardSoldier(client, ownerCh.id);
  if (guard) delta += 12 + Math.floor(Number(guard.quality || 0) / 5);
  const tact = (await client.query('SELECT rattled_until FROM character_tactical_state WHERE actor_id=$1', [String(ownerCh.id)])).rows[0];
  if (tact?.rattled_until && new Date(tact.rattled_until).getTime() > Date.now()) delta -= 15;
  if (ownerCh.account_id) {
    const curWeek = weekOf();
    const wardConc = (await client.query(
      `SELECT 1 FROM municipal_concessions
        WHERE holder_account=$1 AND kind='ward_boss' AND settled_at IS NOT NULL AND (week=$2 OR week=$3)
        LIMIT 1`,
      [ownerCh.account_id, curWeek, curWeek - 1],
    )).rows[0];
    if (wardConc) delta += 15;
  }
  if (ownerGangId && frontDist) {
    const aura = await activeDistrictRacketAura(client, ownerGangId, frontDist);
    delta += aura.frontDefBonus;
  }
  delta += characterStatPerks(ownerCh, ownerOwned || {}).frontDefenseBonus;
  if (hasMasteryUnlock(ownerOwned, 'muscle', 20)) delta += 4;
  delta += diaryPerksOf(ownerOwned?.diaries).brickDefenseAdd;
  if (hasTriadSynergy(
    { muscle: effectiveStat(ownerCh, 'muscle', ownerOwned || {}), cunning: effectiveStat(ownerCh, 'cunning', ownerOwned || {}), speed: effectiveStat(ownerCh, 'speed', ownerOwned || {}) },
    ownerOwned || {},
    'unbreakable_boss',
  )) delta += 6;
  return delta;
}

async function settlePad(ch: CharacterRecord, rows: DomainValue, client: PoolClientLike, h: ActionContext, limits: DomainValue = null, padCountRows: DomainValue = rows) {
  let paid = 0; const settled: DomainValue[] = []; let stillOwed = 0;
  const now = Date.now();
  const ownerLvl = ch?.respect != null && Number.isFinite(Number(ch.respect)) ? levelOf(Number(ch.respect)) : null;
  const discountByDist = new Map<string, number>();
  const discountFor = async (r: DomainValue) => {
    const d = String(r?.district || ch?.loc || 'docks');
    if (!discountByDist.has(d)) discountByDist.set(d, await padUpkeepDiscountMult(client, ch, h, d));
    return discountByDist.get(d)!;
  };
  const frontIncomeMult = Math.max(1, pathFx(ch, 'frontIncome'));
  for (const r of rows) {
    const count = rowPadCount(r, padCountRows);
    const rawOwed = upkeepOwed(r, count, now, ownerLvl, frontIncomeMult); // starter fronts (< L15) never inflate premier empire pad
    if (rawOwed <= 0) continue;
    const discountMult = await discountFor(r);
    const owed = discountMult !== 1 ? Math.max(1, Math.floor(rawOwed * discountMult)) : rawOwed;
    if (Number(ch.cash) >= owed) {
      if (limits && (paid + owed > limits.maxCash || Number(ch.cash) - owed < limits.minimumReserve))
        throw new GameError('business_budget', 'Refresh the business upkeep quote before spending beyond its bound.');
      ch.cash = Number(ch.cash) - owed;
      paid += owed;
      const elapsed = Math.min(Math.max(0, now - new Date(r.upkeep_at).getTime()), CONSTANTS.BUSINESS_UPKEEP_CAP_MS);
      const eff = seasonalStandingEfficiency(r.kind, ownerLvl);
      const stockedMult = isStocked(r, now) ? STOCK_INCOME_MULT : 1;
      const rate = Math.max(1e-6, businessTierOf(r.kind, r.tier).incomePerHr * eff * frontIncomeMult * stockedMult * upkeepBps(count) / 10000);
      const paidThrough = discountMult !== 1
        ? new Date(now)
        : new Date(Math.min(now, now - elapsed + Math.floor(owed * 3600000 / rate)));
      await client.query('UPDATE businesses SET upkeep_at=$2 WHERE id=$1', [r.id, paidThrough]);
      r.upkeep_at = paidThrough;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -owed, reason: 'business:upkeep' });
      settled.push({ kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, paid: owed });
    } else stillOwed += owed; // couldn't cover this one — it stays owed (and cold if past the window)
  }
  const houseTax = paid > 0 ? Math.floor(paid * BUSINESS_HOUSE_TAX_BPS / 10000) : 0;
  return { paid, settled, stillOwed, houseTax };
}

export async function payBusinessUpkeep(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, limits: DomainValue = null) {
  if (jailed(ch)) throw new GameError('jailed', "You can't square the pad from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before squaring the pad.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before squaring the pad.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before squaring the pad.');
  if (limits && (!Number.isSafeInteger(limits.maxCash) || limits.maxCash < 0
      || !Number.isSafeInteger(limits.minimumReserve) || limits.minimumReserve < 0))
    throw new GameError('business_budget', 'Use bounded upkeep spending limits.');
  const rows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 ORDER BY id FOR UPDATE', [ch.id])).rows;
  if (!rows.length) throw new GameError('none', 'You run no fronts — no pad to pay.');
  const { paid, settled, stillOwed, houseTax } = await settlePad(ch, rows, client, h, limits);
  if (paid <= 0 && stillOwed <= 0) return { ok: true, upkeep: 'business', paid: 0, message: 'The pad is square.' };
  if (paid <= 0 && stillOwed > 0) {
    throw new GameError('cash', `Need at least ${usd(stillOwed)} in pocket cash to cover overdue front upkeep.`);
  }
  h.owned.businesses = await businessesOf(client, ch.id);
  if (houseTax > 0) await takeHouse(client, houseTax); // singleton street_tax strictly LAST (canonical order)
  return { ok: true, upkeep: 'business', paid, fronts: settled, ...(stillOwed > 0 ? { stillOwed } : {}) };
}

export async function shutterBusiness(ch: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't close up from a cell.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before shuttering a front.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before shuttering a front.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before shuttering a front.');
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  if (r.kind === 'casino') await checkpointCasinoRakeback(client);
  const back = Math.floor(businessAssessedValue(r.kind, r.tier) * (CONSTANTS.BUSINESS_SHUTTER_BPS / 10000));
  if (back > 0) {
    ch.cash = Number(ch.cash) + back;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: back, reason: 'business:shutter' });
  }
  await client.query('DELETE FROM businesses WHERE id=$1', [r.id]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, shuttered: businessOf(r.kind)?.name || r.kind, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, back };
}

export async function upgradeBusiness(ch: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext, prelockedOrOpts: DomainValue = null) {
  if (jailed(ch)) throw new GameError('jailed', "You can't run the books from a cell.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before upgrading a front.");
  if (safeHoused(ch)) throw new GameError('safe', "Nobody hands the take to a ghost — the books wait until you surface.");
  if (witproActive(ch)) throw new GameError('witpro', "Nobody hands the take to a ghost in witness protection.");
  const prelockedCharIds = resolvePrelockedCharIds(prelockedOrOpts);
  const allRows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 ORDER BY id FOR UPDATE', [ch.id])).rows;
  const r = allRows.find((b: DomainValue) => b.id === businessId);
  if (!r) throw new GameError('not_yours', "That's not your business.");
  const cat: DomainValue = businessOf(r.kind);
  const next = businessTierOf(r.kind, Number(r.tier) + 1);
  if (!next) throw new GameError('maxed', `Your ${cat.name} already runs at full strength.`);
  if (isCold(r)) throw new GameError('cold', `${art(cat.name, 'The')} is dark — pay the pad before you pour money into it.`);
  const ownerLvl = levelOf(Number(ch.respect));
  const discountMult = await padUpkeepDiscountMult(client, ch, h, r.district || ch.loc || 'docks');
  const rawPad = upkeepOwed(r, rowPadCount(r, allRows), Date.now(), ownerLvl, Math.max(1, pathFx(ch, 'frontIncome')));
  const padDue = rawPad > 0 ? (discountMult !== 1 ? Math.max(1, Math.floor(rawPad * discountMult)) : rawPad) : 0;
  const curTier: DomainValue = businessTierOf(r.kind, r.tier);
  const fineMult = (r.spec && BUSINESS_EMPIRE.SPECS[r.spec]?.fineMult) || 1;
  const worstRaidFine = Number(r.scrutiny) >= CONSTANTS.BUSINESS_RAID_THRESHOLD
    ? Math.floor((curTier?.cost || 0) * CONSTANTS.BUSINESS_RAID_FINE_RATE * fineMult)
    : 0;
  // Validate pocket affordability BEFORE rolling Bureau raid RNG so a raid can never be rolled back and retried.
  if (Number(ch.cash) < next.cost + padDue + worstRaidFine) {
    throw new GameError('cash', worstRaidFine > 0
      ? `Upgrading ${art(cat.name)} while hot needs ${usd(next.cost + padDue + worstRaidFine)} on hand (upgrade + upkeep + raid fine cover) — collect first or bring more cash.`
      : padDue > 0
        ? `Upgrading ${art(cat.name)} costs ${usd(next.cost)} plus ${usd(padDue)} accrued upkeep on hand.`
        : `Upgrading ${art(cat.name)} costs ${usd(next.cost)} on hand.`);
  }
  const raid = await resolveScrutiny(ch, r, client, h); // a raid seizes the pending before it banks
  const rawPending = raid.raided ? 0 : accrued(r, ownerLvl);
  const pending = Math.floor(rawPending * pathFx(ch, 'frontIncome'));
  let protectionPaid = 0;
  let garnished = 0;
  if (rawPending > 0) {
    const banked = await creditFrontIncome(ch, rawPending, client, h);
    await addIncomeScrutiny(r, rawPending, client, ch, h.owned);
    protectionPaid = await settleDistrictProtectionPads(ch, [{ row: r, rawInc: rawPending }], client, h, prelockedCharIds);
    garnished = await garnishWelsherDebt(client, ch, banked, h.ledger);
    if (garnished > 0) ch.cash = Number(ch.cash) - garnished;
  }
  const padRes = await settlePad(ch, [r], client, h, null, allRows);
  if (padRes.stillOwed > 0 || Number(ch.cash) < next.cost) {
    throw new GameError('cash', `Upgrading ${art(cat.name)} costs ${usd(next.cost)} after pad upkeep and deductions.`);
  }
  ch.cash = Number(ch.cash) - next.cost;
  await client.query('UPDATE businesses SET tier=$2, last_collect_at=now(), upkeep_at=now() WHERE id=$1', [businessId, next.tier]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -next.cost, reason: 'business:upgrade' });
  await bumpMastery(client, h, ch, 'empire', 'upgrade_front');
  h.owned.businesses = await businessesOf(client, ch.id);
  await takeHouse(client, padRes.houseTax + Math.floor(next.cost * BUSINESS_HOUSE_TAX_BPS / 10000)); // singleton street_tax strictly LAST (canonical order)
  const standingEff = seasonalStandingEfficiency(r.kind, ownerLvl);
  return { ok: true, id: businessId, kind: r.kind, name: cat.name, tier: next.tier, collected: pending,
    cost: next.cost, incomePerHr: next.incomePerHr,
    upkeepPerHr: upkeepPerHr(next, rowPadCount(r, h.owned.businesses), standingEff),
    ...(padRes.paid > 0 ? { padPaid: padRes.paid } : {}),
    ...(protectionPaid > 0 ? { protectionPaid } : {}),
    ...(garnished > 0 ? { garnished } : {}),
    ...(raid.raided ? { raid } : {}) };
}

export async function launderAtBusiness(..._rest: DomainValue[]) {
  throw new GameError('retired',
    'There is nothing to wash — cash and $OMR do not trade. Your fronts still earn; $OMR is redeemed for cash at the Exchange window.');
}

// ── step two: SHAKEDOWN — the PvP risk on passive income (runs under withTwoCharacters) ──
async function extortFront(ch: CharacterRecord, victim: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext, verb: DomainValue) {
  const rob = verb === 'rob';
  const energy = rob ? RIVALS.ROB_ENERGY : CONSTANTS.SHAKEDOWN_ENERGY;
  const heat = rob ? RIVALS.ROB_HEAT : CONSTANTS.SHAKEDOWN_HEAT;
  const rate = rob ? RIVALS.ROB_RATE_BPS / 10000 : CONSTANTS.SHAKEDOWN_RATE;
  assertStreetActor(ch, { msgs: {
    safe: "Can't run extortion while you're to ground — a safehouse is a shield, not a bunker.",
    hosp: 'No leaning on anyone from a hospital bed.' } });
  if (Number(ch.health) < M3.JUMP_MIN_HEALTH) throw new GameError('health', "You're in no shape to lean on anyone.");
  if (Number(ch.energy) < energy) throw new GameError('energy', `Need ${energy} energy for that.`);
  if (hospitalized(victim)) throw new GameError('hosp', "They're under the Doc's care. Even we have rules.");
  if (safeHoused(victim)) throw new GameError('safe_target', "They've gone to ground and shuttered the street.");
  if (sleepWindowActive(victim, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  if (witproActive(victim)) throw new GameError('witpro', 'They vanished into witness protection.');
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  if (h.owned.crewId && h.victimOwned.crewId === h.owned.crewId && !h.victimAcct?.rat) throw new GameError('crew', "They're in your crew.");
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId)) {
    throw new GameError('pact', 'A sworn family treaty bars leaning on their fronts — break the pact first.');
  }
  if (rob && levelOf(Number(victim.respect)) < RIVALS.VICTIM_MIN_LVL)
    throw new GameError('rookie', 'Nothing worth taking off a corner kid — pick a made mark.');
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [businessId])).rows[0];
  if (!r || r.character_id !== victim.id) throw new GameError('bad_business', 'No such front on them.');
  if (isCold(r)) throw new GameError('cold', 'That front is cold — unpaid upkeep shut the register down.');
  if (decayedScrutiny(r) >= CONSTANTS.BUSINESS_RAID_THRESHOLD) {
    throw new GameError('feds_watching', 'The Bureau is parked outside that front — too hot to shake down.');
  }
  const frontDist = r.district || victim.loc || ch.loc;
  if (ch.loc !== frontDist) {
    throw new GameError('district', `Be in ${districtName(frontDist)} to lean on that front.`, { district: frontDist });
  }
  const visitCool = coolLeft(new Date(r.shakedown_at).getTime() + CONSTANTS.SHAKEDOWN_CD_MS);
  if (visitCool)
    throw new GameError('cooldown', `That front just had a visit — let the dust settle for ${coolWait(visitCool)}.`, { cooldownSeconds: visitCool });
  const holderEnforcing = await holderEnforcementActive(client, r, h.owned.gangId);
  const kindName = businessOf(r.kind)?.name || r.kind;
  ch.energy = Number(ch.energy) - energy;
  ch.heat = Math.min(100, Number(ch.heat || 0) + heat); // exposure win or lose (clamp 100, audit LOW-2)
  await client.query('UPDATE businesses SET shakedown_at=now() WHERE id=$1', [businessId]);
  const terms = { heat, energy, cooldownSeconds: Math.round(CONSTANTS.SHAKEDOWN_CD_MS / 1000) };

  const revenge = await revengeOwed(client, ch.account_id, victim.account_id);
  const revM = revenge ? RIVALS.REVENGE_ATK_MULT : 1;
  const usedTip = hasActiveInsideTip(ch, frontDist);
  if (usedTip) {
    await client.query('UPDATE characters SET inside_tip_district=NULL, inside_tip_until=NULL WHERE id=$1', [ch.id]);
    ch.inside_tip_district = null;
    ch.inside_tip_until = null;
  }
  const tipM = usedTip ? CRIME_SYNERGY.INSIDE_TIP_EXTORT_ATK_MULT : 1;
  const eff = (s: 'muscle' | 'cunning' | 'speed') => effectiveStat(ch, s, h.owned, { pvpScale: 0.5 });
  const vEff = (s: 'muscle' | 'cunning' | 'speed') => effectiveStat(victim, s, h.victimOwned, { pvpScale: 0.5 });
  const victimCtx = { owned: h.victimOwned };
  const rawAtk = (rob
    ? eff('cunning') + eff('speed') * 0.5 + Math.random() * 25
    : (eff('muscle') + eff('cunning') * 0.5) * skillMult(h, 'bruiser', SKILLS.FX.BRUISER_MULT) * skillMult(h, 'made_man', SKILLS.FX.MADE_MAN_MULT)
      * masteryFx(h, 'muscle') + Math.random() * 25) * revM * tipM; // TRADES perk (the shakedown half of the muscle axis)
  const vDefDelta = await frontDefenseDelta(client, victim, h.victimOwned?.gangId, frontDist, h.victimOwned);
  const fortressExtortBonus = (r.spec && Number(BUSINESS_EMPIRE.SPECS[r.spec]?.extortDefBonus || 0)) || 0;
  const def = (rob
    ? vEff('cunning') + vEff('speed') * 0.5 + Math.random() * 25
    : (vEff('muscle') + vEff('cunning') * 0.5) * skillMult(victimCtx, 'bruiser', SKILLS.FX.BRUISER_MULT) * skillMult(victimCtx, 'made_man', SKILLS.FX.MADE_MAN_MULT)
      * masteryFx(victimCtx, 'muscle') + Math.random() * 25) + vDefDelta + fortressExtortBonus;
  const atk = rawAtk + (holderEnforcing ? Math.max(9, def * 0.18) : 0);
  await h.rngLog(client, ch.id, `${verb}:${victim.id}`, Math.round(atk * 100) / 100, atk > def ? 'win' : 'loss');

  if (atk > def) {
    const effRate = rob && revenge ? rate * RIVALS.REVENGE_CUT_MULT : rate;
    const ownerLvl = levelOf(Number(victim.respect || 0));
    const grossPending = npcPendingScale(victim.is_npc, accrued(r, ownerLvl));
    const vFronts = h.victimOwned?.businesses?.length ? h.victimOwned.businesses : [r];
    const unpaidUpkeep = npcPendingScale(victim.is_npc, upkeepOwed(r, rowPadCount(r, vFronts), Date.now(), ownerLvl));
    const pending = Math.max(0, grossPending - unpaidUpkeep);
    const cut = Math.floor(pending * effRate);
    const elapsed = Math.min(Date.now() - new Date(r.last_collect_at).getTime(), CONSTANTS.BUSINESS_CAP_MS);
    await client.query('UPDATE businesses SET last_collect_at=$2 WHERE id=$1',
      [businessId, new Date(Date.now() - Math.floor(Math.max(0, elapsed) * (1 - effRate)))]);
    if (cut > 0) {
      ch.cash = Number(ch.cash) + cut;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cut, reason: rob ? 'business:rob' : 'business:shakedown', counterparty: victim.id });
    }
    await h.notify(client, victim.id, rob ? 'robbed' : 'shakedown', { from: ch.name, kind: r.kind, kindName, cut });
    await recordRival(client, victim.account_id, ch, verb, { kind: r.kind, cut });
    if (revenge) await bumpHonor(client, ch, RIVALS.REVENGE_HONOR); // the code respects settled scores
    if (!rob) await bumpMastery(client, h, ch, 'muscle', 'shakedown'); // THE TRADES — extortion is the protection craft
    if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'business', 1);
    let hotLootDrop: Record<string, unknown> | null = null;
    const highTierFront = Number(r.tier || 1) >= 2 || Number(businessOf(r.kind)?.lvl || 15) >= 22;
    if (highTierFront) {
      await client.query('SAVEPOINT extort_hl');
      try {
        const hl = await rollActivityHotLoot(client, h, ch, {
          source: rob ? 'business_rob' : 'business_shakedown',
          dropChance: 0.22,
          pityDelta: 1,
          isHuman: !h.acct?.agent_flag,
        });
        hotLootDrop = hl.drop;
        await client.query('RELEASE SAVEPOINT extort_hl');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT extort_hl').catch(() => {});
      }
    }
    bus.emit('streets', { type: verb, by: ch.name, on: victim.name, kind: r.kind });
    return {
      ok: true, win: true, kind: r.kind, name: kindName, kindName, cut, revenge, ...terms,
      ...(rob ? { robbed: true } : {}),
      ...(hotLootDrop ? { hotLootDrop } : {}),
    };
  }
  if (rob) {
    ch.jail_until = new Date(Date.now() + RIVALS.ROB_JAIL_S * 1000);
    await h.notify(client, victim.id, 'rob_failed', { from: ch.name, kind: r.kind, kindName });
    await recordRival(client, victim.account_id, ch, verb, { kind: r.kind, failed: true });
    return { ok: true, win: false, kind: r.kind, name: kindName, kindName, cut: 0, robbed: true, jailedS: RIVALS.ROB_JAIL_S, ...terms };
  }
  const dmg = Math.min(Number(ch.health) - 1, rand(10, 25));
  ch.health = Math.max(1, Number(ch.health) - dmg);
  await h.notify(client, victim.id, 'shakedown_failed', { from: ch.name, kind: r.kind, kindName });
  await recordRival(client, victim.account_id, ch, verb, { kind: r.kind, failed: true });
  return { ok: true, win: false, kind: r.kind, name: kindName, kindName, cut: 0, dmg, ...terms };
}
export async function shakedownBusiness(ch: CharacterRecord, victim: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  return extortFront(ch, victim, businessId, client, h, 'shakedown');
}
export async function robBusiness(ch: CharacterRecord, victim: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  return extortFront(ch, victim, businessId, client, h, 'rob');
}

export async function torchBusiness(ch: CharacterRecord, victim: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const TORCH_ENERGY = 18, TORCH_NERVE = 10, TORCH_AMMO = 120, TORCH_CASH = 15000, TORCH_HEAT = 12;
  const TORCH_MS = 8 * 3600 * 1000, TORCH_SHIELD_MS = 12 * 3600 * 1000;
  assertStreetActor(ch, { energy: TORCH_ENERGY, msgs: {
    safe: "Can't run arson while you're to ground — a safehouse is a shield, not a bunker.",
    hosp: 'No lighting matches from a hospital bed.',
  } });
  if (Number(ch.nerve) < TORCH_NERVE) throw new GameError('nerve', `Arson takes ${TORCH_NERVE} nerve.`);
  if (hospitalized(victim)) throw new GameError('hosp', "They're under the Doc's care.");
  if (safeHoused(victim)) throw new GameError('safe_target', "They've gone to ground and shuttered the street.");
  if (sleepWindowActive(victim, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  if (witproActive(victim)) throw new GameError('witpro', 'They vanished into witness protection.');
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  if (h.owned.crewId && h.victimOwned.crewId === h.owned.crewId && !h.victimAcct?.rat) throw new GameError('crew', "They're in your crew.");
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId)) {
    throw new GameError('pact', 'A sworn family treaty bars torching their fronts — break the pact first.');
  }
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [businessId])).rows[0];
  if (!r || r.character_id !== victim.id) throw new GameError('bad_business', 'No such front on them.');
  const frontDist = r.district || victim.loc;
  if (ch.loc !== frontDist) throw new GameError('district', `Be in ${districtName(frontDist)} to torch that front.`, { district: frontDist });
  const holderEnforcing = await holderEnforcementActive(client, r, h.owned.gangId);
  const torchAmmo = holderEnforcing ? Math.floor(TORCH_AMMO * 0.5) : TORCH_AMMO;
  const torchCash = holderEnforcing ? Math.floor(TORCH_CASH * 0.5) : TORCH_CASH;
  if (Number(ch.ammo || 0) < torchAmmo) throw new GameError('ammo', `Need ${torchAmmo} rounds to hold off the night watch.`);
  if (Number(ch.cash) < torchCash) throw new GameError('cash', `Firebombs and a wheelman cost ${usd(torchCash)}.`);
  const shieldCool = coolLeft(r.torch_shield_until);
  if (shieldCool) {
    throw new GameError('cooldown', `That front still has fire guards posted for ${coolWait(shieldCool)}.`, { cooldownSeconds: shieldCool });
  }
  const kindName = businessOf(r.kind)?.name || r.kind;
  ch.energy = Number(ch.energy) - TORCH_ENERGY;
  ch.nerve = Number(ch.nerve) - TORCH_NERVE;
  ch.ammo = Number(ch.ammo) - torchAmmo;
  ch.cash = Number(ch.cash) - torchCash;
  ch.heat = Math.min(100, Number(ch.heat || 0) + TORCH_HEAT);
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: -torchAmmo, reason: 'business:torch' });
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -torchCash, reason: 'business:torch' });
  const eff = (s: 'muscle' | 'cunning' | 'speed') => effectiveStat(ch, s, h.owned, { pvpScale: 0.5 });
  const vEff = (s: 'muscle' | 'cunning' | 'speed') => effectiveStat(victim, s, h.victimOwned, { pvpScale: 0.5 });
  const victimCtx = { owned: h.victimOwned };
  const vDefDelta = await frontDefenseDelta(client, victim, h.victimOwned?.gangId, frontDist, h.victimOwned);
  const atk = (eff('cunning') * 0.8 + eff('muscle') * 0.6)
    * skillMult(h, 'bruiser', SKILLS.FX.BRUISER_MULT)
    * skillMult(h, 'made_man', SKILLS.FX.MADE_MAN_MULT)
    * masteryFx(h, 'muscle') + Math.random() * 25;
  const def = (vEff('muscle') * 0.7 + vEff('cunning') * 0.6)
    * skillMult(victimCtx, 'bruiser', SKILLS.FX.BRUISER_MULT)
    * skillMult(victimCtx, 'made_man', SKILLS.FX.MADE_MAN_MULT)
    * masteryFx(victimCtx, 'muscle') + Math.random() * 25 + vDefDelta;
  const shieldUntil = new Date(Date.now() + TORCH_SHIELD_MS);
  if (atk >= def) {
    const torchedUntil = new Date(Date.now() + TORCH_MS);
    await client.query('UPDATE businesses SET torched_until=$2, torch_shield_until=$3 WHERE id=$1', [businessId, torchedUntil, shieldUntil]);
    if (h.owned.gangId && h.victimOwned.gangId) {
      await recordInfrastructureWarPoints(client, h.owned.gangId, h.victimOwned.gangId, 2);
    }
    const sab = await claimMatchingSabotage(client, ch, h, 'front', String(businessId), frontDist || ch.loc);
    await h.rngLog(client, ch.id, `torch:${victim.id}`, Math.round(atk * 100) / 100, 'win');
    await h.notify(client, victim.id, 'business_torched', { from: ch.name, kind: r.kind, kindName });
    await recordRival(client, victim.account_id, ch, 'torch', { kind: r.kind });
    if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'business', 1);
    let hotLootDrop: Record<string, unknown> | null = null;
    const highTierFront = Number(r.tier || 1) >= 2 || Number(businessOf(r.kind)?.lvl || 15) >= 22;
    if (highTierFront) {
      await client.query('SAVEPOINT torch_hl');
      try {
        const hl = await rollActivityHotLoot(client, h, ch, {
          source: 'business_torch',
          dropChance: 0.28,
          pityDelta: 1,
          isHuman: !h.acct?.agent_flag,
        });
        hotLootDrop = hl.drop;
        await client.query('RELEASE SAVEPOINT torch_hl');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT torch_hl').catch(() => {});
      }
    }
    await takeHouse(client, torchCash); // singleton street_tax strictly LAST
    bus.emit('streets', { type: 'business_torched', by: ch.name, on: victim.name, kind: r.kind, kindName });
    return {
      ok: true, win: true, kind: r.kind, name: kindName, kindName,
      torchedHours: 8, cost: torchCash, ammoSpent: torchAmmo,
      ...(holderEnforcing ? { defianceEnforced: true } : {}),
      ...(sab.claimed > 0 ? { sabotageClaimed: sab.paid } : {}),
      ...(hotLootDrop ? { hotLootDrop } : {}),
    };
  }
  await client.query('UPDATE businesses SET torch_shield_until=$2 WHERE id=$1', [businessId, shieldUntil]);
  const dmg = Math.min(Math.max(0, Number(ch.health) - 1), rand(10, 22));
  ch.health = Math.max(1, Number(ch.health) - dmg);
  await h.rngLog(client, ch.id, `torch:${victim.id}`, Math.round(atk * 100) / 100, 'loss');
  await h.notify(client, victim.id, 'torch_failed', { from: ch.name, kind: r.kind, kindName });
  await recordRival(client, victim.account_id, ch, 'torch', { kind: r.kind, failed: true });
  await takeHouse(client, torchCash); // singleton street_tax strictly LAST
  return {
    ok: true, win: false, kind: r.kind, name: kindName, kindName,
    dmg, cost: torchCash, ammoSpent: torchAmmo,
    ...(holderEnforcing ? { defianceEnforced: true } : {}),
  };
}

export async function repairTorchedBusiness(ch: CharacterRecord, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't hire contractors from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before hiring contractors.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before repairing a front.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before repairing a front.');
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  const cat = businessOf(r.kind), tier = businessTierOf(r.kind, r.tier);
  if (!isTorched(r)) throw new GameError('clean', `${art(cat?.name || r.kind, 'The')} isn't scorched.`);
  const repairMult = (r.spec && Number(BUSINESS_EMPIRE.SPECS[r.spec]?.repairMult || 1)) || 1;
  const cost = Math.max(5000, Math.floor((tier?.cost || 50000) * 0.10 * repairMult));
  if (Number(ch.cash) < cost) throw new GameError('cash', `Repairing ${art(cat?.name || r.kind)} costs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  await client.query('UPDATE businesses SET torched_until=NULL WHERE id=$1', [businessId]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'business:repair' });
  h.owned.businesses = await businessesOf(client, ch.id);
  await takeHouse(client, cost);
  return { ok: true, repaired: true, id: businessId, kind: r.kind, name: cat?.name || r.kind, kindName: cat?.name || r.kind, cost };
}

export async function specializeBusiness(ch: CharacterRecord, businessId: DomainValue, spec: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't specialize a front from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before retooling a front.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before retooling a front.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before retooling a front.');
  if (typeof spec !== 'string' || !Object.hasOwn(BUSINESS_EMPIRE.SPECS, spec))
    throw new GameError('bad_spec', `Pick one — ${Object.values(BUSINESS_EMPIRE.SPECS).map((s: DomainValue) => s.name).join(', ')}.`);
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  if (Number(r.tier) < businessMaxTier(r.kind)) throw new GameError('not_maxed', 'Only a fully-built front can specialize — max the tier first.');
  if (r.spec === spec) throw new GameError('same_spec', 'That front already runs that specialization.');
  await spendOmr(client, h, BUSINESS_EMPIRE.SPEC_OMR, 'business:spec'); // throws 'omr' if short
  await client.query('UPDATE businesses SET spec=$2, spec_at=now() WHERE id=$1', [businessId, spec]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return { ok: true, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, spec, name: BUSINESS_EMPIRE.SPECS[spec].name, spent: BUSINESS_EMPIRE.SPEC_OMR };
}

export async function stockBusiness(ch: CharacterRecord, businessId: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext, prelockedOrOpts: DomainValue = null) {
  if (jailed(ch)) throw new GameError('jailed', "You can't stock a venue from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before running supplies.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before running supplies.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before running supplies.');
  const prelockedCharIds = resolvePrelockedCharIds(prelockedOrOpts);
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  if (isCold(r)) throw new GameError('cold', 'Pay the pad before stocking a cold front.');
  let goodUsed: string | null = null;
  const requestedGood = body?.goodId ? String(body.goodId) : null;
  const requestedDrug = body?.drugId ? String(body.drugId) : null;
  if (!requestedDrug) {
    const candidates = requestedGood ? [requestedGood] : STOCKABLE_GOODS;
    for (const gid of candidates) {
      if (!STOCKABLE_GOODS.includes(gid)) continue;
      if ((h.owned.cargo?.[gid] || 0) >= STOCK_LOT_UNITS) {
        goodUsed = gid;
        break;
      }
    }
  }
  let drugEntry: DomainValue = null;
  let drugUnitsNeeded = STOCK_LOT_UNITS;
  if (!goodUsed && !requestedGood && Array.isArray(h.owned.stash)) {
    drugEntry = h.owned.stash.find((s: DomainValue) => {
      if (requestedDrug && s.drug_id !== requestedDrug) return false;
      const effQ = Math.min(1, Math.max(KITCHEN.CUT_FLOOR, Number(s.quality || 1)));
      const need = Math.ceil(STOCK_LOT_UNITS / effQ);
      return Number(s.qty) >= need;
    }) || null;
    if (drugEntry) {
      const effQ = Math.min(1, Math.max(KITCHEN.CUT_FLOOR, Number(drugEntry.quality || 1)));
      drugUnitsNeeded = Math.ceil(STOCK_LOT_UNITS / effQ);
    }
  }
  const CONTRABAND_STOCK_BOOK = 2500;
  let usedContraband = false;
  if (!goodUsed && !drugEntry && !requestedGood && !requestedDrug && Number(ch.contraband || 0) >= CONTRABAND_STOCK_BOOK) {
    usedContraband = true;
  }
  if (!goodUsed && !drugEntry && !usedContraband) {
    throw new GameError('no_stock', `Stocking a venue requires ${STOCK_LOT_UNITS} units of gin, shine, cigars, bearer, silk, coffee, cooked stash, or ${usd(CONTRABAND_STOCK_BOOK)} warehoused contraband.`);
  }
  const raid = await resolveScrutiny(ch, r, client, h);
  const rawPending = raid.raided ? 0 : accrued(r, levelOf(Number(ch.respect)));
  let banked = 0;
  let protectionPaid = 0;
  let garnished = 0;
  if (rawPending > 0) {
    banked = await creditFrontIncome(ch, rawPending, client, h);
    await addIncomeScrutiny(r, rawPending, client, ch, h.owned);
    protectionPaid = await settleDistrictProtectionPads(ch, [{ row: r, rawInc: rawPending }], client, h, prelockedCharIds);
    garnished = await garnishWelsherDebt(client, ch, banked, h.ledger);
    if (garnished > 0) ch.cash = Number(ch.cash) - garnished;
  }
  if (goodUsed) {
    const left = (h.owned.cargo[goodUsed] || 0) - STOCK_LOT_UNITS;
    h.owned.cargo[goodUsed] = left;
    await setCargo(client, ch.id, goodUsed, left);
  } else if (drugEntry) {
    drugEntry.qty = Math.max(0, Number(drugEntry.qty) - drugUnitsNeeded);
  } else if (usedContraband) {
    ch.contraband = Math.max(0, Number(ch.contraband || 0) - CONTRABAND_STOCK_BOOK);
    await client.query('UPDATE characters SET contraband=$2 WHERE id=$1', [ch.id, ch.contraband]);
  }
  const chefBonus = Boolean(drugEntry && ch.path === 'kitchen' && levelOf(Number(ch.respect)) >= 25);
  const stockDurationMs = chefBonus ? 18 * 3600 * 1000 : STOCK_DURATION_MS;
  const nowMs = Date.now();
  const alreadyStocked = isStocked(r, nowMs);
  const baseMs = Math.max(nowMs, r.launder_at ? new Date(r.launder_at).getTime() : 0);
  const stockedUntil = new Date(Math.min(nowMs + CONSTANTS.BUSINESS_CAP_MS, baseMs + stockDurationMs));
  const stockedFrom = alreadyStocked && r.stocked_from_at ? new Date(r.stocked_from_at) : new Date(nowMs);
  await client.query('UPDATE businesses SET last_collect_at=now(), launder_at=$2, stocked_from_at=$3 WHERE id=$1', [businessId, stockedUntil, stockedFrom]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return {
    ok: true,
    op: 'business_stock',
    id: businessId,
    kind: r.kind,
    kindName: businessOf(r.kind)?.name || r.kind,
    supplied: goodUsed || drugEntry?.drug_id || 'contraband',
    qty: usedContraband ? CONTRABAND_STOCK_BOOK : (drugEntry ? drugUnitsNeeded : STOCK_LOT_UNITS),
    collected: banked,
    ...(protectionPaid > 0 ? { protectionPaid } : {}),
    ...(garnished > 0 ? { garnished } : {}),
    stockedHours: Math.round(stockDurationMs / 3600000),
    incomeMult: STOCK_INCOME_MULT,
    ...(chefBonus ? { kitchenSignature: true } : {}),
  };
}

// Wave 7 — Allied Front Stocking (Marriage Spouses, Family Members, and Kitchen L25+ 18h Chef Signature).
export async function stockAlliedBusiness(ch: CharacterRecord, ally: CharacterRecord, businessId: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't stock an ally's venue from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before running supplies.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before running supplies.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before running supplies.');
  if (ch.id === ally.id) return stockBusiness(ch, businessId, body, client, h);
  const sameFamily = Boolean(h.owned?.gangId && h.owned.gangId === h.victimOwned?.gangId);
  const spouseAcct = await marriedPartnerAccount(client, ch.account_id);
  const isSpouse = Boolean(spouseAcct && spouseAcct === ally.account_id);
  if (!sameFamily && !isSpouse) {
    throw new GameError('not_allied', 'You can only stock fronts belonging to a sworn family member or dynastic spouse.');
  }
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [businessId, ally.id])).rows[0];
  if (!r) throw new GameError('bad_business', 'No such front on your ally.');
  if (isCold(r)) throw new GameError('cold', "That front's pad is cold — its owner must square upkeep first.");
  let goodUsed: string | null = null;
  const requestedGood = body?.goodId ? String(body.goodId) : null;
  const requestedDrug = body?.drugId ? String(body.drugId) : null;
  if (!requestedDrug) {
    const candidates = requestedGood ? [requestedGood] : STOCKABLE_GOODS;
    for (const gid of candidates) {
      if (!STOCKABLE_GOODS.includes(gid)) continue;
      if ((h.owned.cargo?.[gid] || 0) >= STOCK_LOT_UNITS) {
        goodUsed = gid;
        break;
      }
    }
  }
  let drugEntry: DomainValue = null;
  let drugUnitsNeeded = STOCK_LOT_UNITS;
  if (!goodUsed && !requestedGood && Array.isArray(h.owned.stash)) {
    drugEntry = h.owned.stash.find((s: DomainValue) => {
      if (requestedDrug && s.drug_id !== requestedDrug) return false;
      const effQ = Math.min(1, Math.max(KITCHEN.CUT_FLOOR, Number(s.quality || 1)));
      const need = Math.ceil(STOCK_LOT_UNITS / effQ);
      return Number(s.qty) >= need;
    }) || null;
    if (drugEntry) {
      const effQ = Math.min(1, Math.max(KITCHEN.CUT_FLOOR, Number(drugEntry.quality || 1)));
      drugUnitsNeeded = Math.ceil(STOCK_LOT_UNITS / effQ);
    }
  }
  if (!goodUsed && !drugEntry) {
    throw new GameError('no_stock', `Stocking an allied venue requires ${STOCK_LOT_UNITS} units of hospitality cargo or cooked stash.`);
  }
  if (goodUsed) {
    const left = (h.owned.cargo[goodUsed] || 0) - STOCK_LOT_UNITS;
    h.owned.cargo[goodUsed] = left;
    await setCargo(client, ch.id, goodUsed, left);
  } else if (drugEntry) {
    drugEntry.qty = Math.max(0, Number(drugEntry.qty) - drugUnitsNeeded);
  }
  const chefSignature = ch.path === 'kitchen' && levelOf(Number(ch.respect)) >= 25;
  const durationMs = chefSignature ? 18 * 3600 * 1000 : STOCK_DURATION_MS;
  const nowMs = Date.now();
  const { stockedUntil, stockedFrom } = carryStockedWindow(r, nowMs, durationMs);
  await client.query('UPDATE businesses SET launder_at=$2, stocked_from_at=$3 WHERE id=$1', [businessId, stockedUntil, stockedFrom]);
  await h.notify(client, ally.id, 'front_stocked_ally', {
    from: ch.name,
    kind: r.kind,
    kindName: businessOf(r.kind)?.name || r.kind,
    stockedHours: Math.round(durationMs / 3600000),
  }).catch(() => {});
  return {
    ok: true,
    op: 'business_stock_ally',
    id: businessId,
    allyName: ally.name,
    kind: r.kind,
    kindName: businessOf(r.kind)?.name || r.kind,
    supplied: goodUsed || drugEntry?.drug_id,
    qty: drugEntry ? drugUnitsNeeded : STOCK_LOT_UNITS,
    stockedHours: Math.round(durationMs / 3600000),
    kitchenSignature: chefSignature,
  };
}

async function resetFrontToNewOwner(client: PoolClientLike, businessId: DomainValue, newOwnerId: DomainValue, kind: DomainValue, { preserveSpec = false }: DomainValue = {}) {
  const rake = kind === 'casino' ? await checkpointCasinoRakeback(client) : null;
  const vol = rake?.volume ?? Number((await client.query('SELECT total FROM den_volume WHERE id=1')).rows[0]?.total || 0);
      await client.query(
        `UPDATE businesses SET character_id=$2, tier=tier,
           spec = CASE WHEN $5 THEN spec ELSE NULL END,
           spec_at = CASE WHEN $5 THEN spec_at ELSE NULL END,
           scrutiny=0, scrutiny_at=now(),
           torched_until=NULL, torch_shield_until=NULL,
           refuse_protection=false,
           last_collect_at=now(), launder_used=0, launder_at=now(), upkeep_at=now(), shakedown_at=NULL, rake_cursor=$3, rake_index_cursor=$4
         WHERE id=$1`, [businessId, newOwnerId, vol, rake?.index ?? null, !!preserveSpec]);
}

export async function takeoverBusiness(ch: CharacterRecord, owner: DomainValue, businessId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No moves from lockup.',
    safe: "Can't run a takeover from a safehouse — a shield, not a bunker.",
    hosp: 'No muscle from a hospital bed.' } });
  if (levelOf(ch.respect) < BUSINESS_EMPIRE.TAKEOVER.MIN_LEVEL) throw new GameError('level', `Takeovers open at level ${BUSINESS_EMPIRE.TAKEOVER.MIN_LEVEL}.`);
  if (hospitalized(owner)) throw new GameError('hosp', "They're under the Doc's care.");
  if (safeHoused(owner)) throw new GameError('safe_target', "They've gone to ground and shuttered the street.");
  if (sleepWindowActive(owner, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  if (witproActive(owner)) throw new GameError('witpro', 'They vanished into witness protection.');
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  if (h.owned.crewId && h.victimOwned.crewId === h.owned.crewId && !h.victimAcct?.rat) throw new GameError('crew', "They're in your crew.");
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId)) {
    throw new GameError('pact', 'A sworn family treaty bars running takeovers on their fronts — break the pact first.');
  }
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [businessId])).rows[0];
  if (!r || r.character_id !== owner.id) throw new GameError('bad_business', 'No such front on them.');
  const cat = businessOf(r.kind);
  if (cat && levelOf(Number(ch.respect)) < cat.lvl) {
    throw new GameError('level', `${art(cat.name, 'The')} opens up at level ${cat.lvl}.`);
  }
  if ((await client.query('SELECT 1 FROM businesses WHERE character_id=$1 AND kind=$2', [ch.id, r.kind])).rows[0])
    throw new GameError('have_kind', `You already run ${art(businessOf(r.kind).name, 'a')} — you can only hold one.`);
  const takeCool = coolLeft(r.takeover_cd_until);
  if (takeCool)
    throw new GameError('cooldown', `That front just fought off a move — let it settle for ${coolWait(takeCool)}.`, { cooldownSeconds: takeCool });
  const holderEnforcing = await holderEnforcementActive(client, r, h.owned.gangId);
  const distressed = isCold(r) || isTorched(r) || decayedScrutiny(r) >= 70;
  const atWar = !!(h.owned.gangId && h.victimOwned.gangId && warActive(h.owned.gang) && h.owned.gang?.war_with === h.victimOwned.gangId);
  const discounted = distressed || atWar;
  const ledgerForensic = ch.path === 'ledger' && levelOf(Number(ch.respect)) >= 25 && (isCold(r) || !!owner.indicted_at);
  const buyoutMult = (distressed ? 0.65 : atWar ? 0.80 : 1) * (ledgerForensic ? 0.85 : 1) * (holderEnforcing ? 0.50 : 1);
  const baseFee = discounted ? Math.floor(BUSINESS_EMPIRE.TAKEOVER.FEE * 0.50) : BUSINESS_EMPIRE.TAKEOVER.FEE;
  const espFeeMult = hasMasteryUnlock(h.owned, 'espionage', 40) ? 0.85 : 1;
  const fee = Math.floor((holderEnforcing ? Math.floor(baseFee * 0.50) : baseFee) * espFeeMult);
  const price = Math.floor(businessAssessedValue(r.kind, r.tier) * buyoutMult);
  if (Number(ch.cash) < fee + price) throw new GameError('cash', `A takeover runs ${usd(fee)} fee + ${usd(price)} to buy it out.`);
  ch.cash = Number(ch.cash) - fee;
  ch.heat = Math.min(100, Number(ch.heat || 0) + BUSINESS_EMPIRE.TAKEOVER.HEAT);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'business:takeover' });
  await client.query('UPDATE businesses SET takeover_cd_until=$2 WHERE id=$1',
    [businessId, new Date(Date.now() + BUSINESS_EMPIRE.TAKEOVER.CD_MS)]);

  const eff = (s: 'muscle' | 'cunning' | 'speed') => effectiveStat(ch, s, h.owned, { pvpScale: 0.5 });
  const vEff = (s: 'muscle' | 'cunning' | 'speed') => effectiveStat(owner, s, h.victimOwned, { pvpScale: 0.5 });
  const ownerCtx = { owned: h.victimOwned };
  const atk = (eff('muscle') + eff('cunning') * 0.5)
    * skillMult(h, 'bruiser', SKILLS.FX.BRUISER_MULT)
    * skillMult(h, 'made_man', SKILLS.FX.MADE_MAN_MULT)
    * masteryFx(h, 'muscle');
  const defBonus = ((r.spec && BUSINESS_EMPIRE.SPECS[r.spec]?.defBonus) || 0) + (await frontDefenseDelta(client, owner, h.victimOwned?.gangId, r.district || owner.loc || 'docks', h.victimOwned)); // THE FORTRESS + Wave 7 guards/turf
  const def = (vEff('muscle') + vEff('cunning') * 0.5)
    * skillMult(ownerCtx, 'bruiser', SKILLS.FX.BRUISER_MULT)
    * skillMult(ownerCtx, 'made_man', SKILLS.FX.MADE_MAN_MULT)
    * masteryFx(ownerCtx, 'muscle') + defBonus;
  const T = BUSINESS_EMPIRE.TAKEOVER;
  let p = Math.max(T.MIN_P, Math.min(T.MAX_P, T.BASE_P + (atk - def) / T.STAT_SCALE));
  if (process.env.BUSINESS_TAKEOVER_P != null) p = Number(process.env.BUSINESS_TAKEOVER_P); // TEST-ONLY (the standover/raid precedent — pins p)
  const roll = Math.random();
  const won = roll < p;
  await h.rngLog(client, ch.id, `business:takeover:${owner.id}`, Math.round(p * 10000) / 10000, won ? 'takeover' : 'repelled');

  if (!won) {
    ch.health = Math.max(1, Number(ch.health) - rand(10, 25));
    await h.notify(client, owner.id, 'takeover_failed', { from: ch.name, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind });
    await recordRival(client, owner.account_id, ch, 'takeover', { kind: r.kind, failed: true });
    return { ok: true, won: false, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, feeBurned: fee };
  }
  await resolveScrutiny(owner, r, client, h);
  const buyFee = Math.ceil(price * 0.01), tax = Math.ceil(price * 0.01), net = price - buyFee - tax;
  ch.cash = Number(ch.cash) - price;
  owner.cash = Number(owner.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'business:buyout', counterparty: owner.id });
  await h.ledger(client, { characterId: owner.id, currency: 'cash', amount: net, reason: 'business:buyout', counterparty: ch.id });
  await resetFrontToNewOwner(client, businessId, ch.id, r.kind, { preserveSpec: discounted }); // distressed/war conquest preserves specialization
  if (h.owned.gangId && h.victimOwned.gangId) {
    await recordInfrastructureWarPoints(client, h.owned.gangId, h.victimOwned.gangId, 4);
  }
  h.owned.businesses = await businessesOf(client, ch.id);
  await h.notify(client, owner.id, 'takeover', { from: ch.name, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, net });
  await recordRival(client, owner.account_id, ch, 'takeover', { kind: r.kind });
  if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'business', 1);
  let hotLootDrop: Record<string, unknown> | null = null;
  await client.query('SAVEPOINT takeover_hl');
  try {
    const hl = await rollActivityHotLoot(client, h, ch, {
      source: 'business_takeover',
      dropChance: 0.45,
      pityDelta: 1,
      minTier: 'uncommon',
      isHuman: !h.acct?.agent_flag,
    });
    hotLootDrop = hl.drop;
    await client.query('RELEASE SAVEPOINT takeover_hl');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT takeover_hl').catch(() => {});
  }
  await takeHouse(client, tax); // singleton street_tax strictly LAST (canonical order)
  bus.emit('streets', { type: 'business_takeover', by: ch.name, from: owner.name, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind });
  return {
    ok: true, won: true, kind: r.kind, kindName: businessOf(r.kind)?.name || r.kind, price, net, feeBurned: fee,
    ...(discounted ? { distressed, atWar } : {}),
    ...(ledgerForensic ? { ledgerForensic: true } : {}),
    ...(hotLootDrop ? { hotLootDrop } : {}),
  };
}

export async function businessDirectory(pool: Queryable, viewerId: DomainValue = null, limit = 60) {
  const rows = (await pool.query(
    `SELECT b.*, c.name AS owner_name, c.is_npc AS owner_npc, c.respect AS owner_respect, c.indicted_at AS owner_indicted, gm.gang_id AS owner_gang
       FROM businesses b
       JOIN characters c ON c.id = b.character_id AND c.alive
       LEFT JOIN gang_members gm ON gm.character_id = c.id
      WHERE ($1::text IS NULL OR b.character_id <> $1)
      ORDER BY b.tier DESC, b.acquired_at DESC, b.id ASC
      LIMIT $2`,
    [viewerId || null, limit],
  )).rows;
  let viewerGang: DomainValue = null, viewerWarWith: DomainValue = null, viewerLedger25 = false;
  if (viewerId) {
    const vCh = (await pool.query('SELECT path, respect FROM characters WHERE id=$1', [viewerId])).rows[0];
    if (vCh && vCh.path === 'ledger' && levelOf(Number(vCh.respect || 0)) >= 25) viewerLedger25 = true;
    const gRow = (await pool.query(
      'SELECT g.id, g.war_with, g.war_until FROM gang_members gm JOIN gangs g ON g.id = gm.gang_id WHERE gm.character_id=$1',
      [viewerId],
    )).rows[0];
    viewerGang = gRow?.id || null;
    viewerWarWith = warActive(gRow) ? gRow.war_with : null;
  }
  return {
    ledgerForensicActive: viewerLedger25,
    fronts: rows.map((r: DomainValue) => {
      const cat = businessOf(r.kind);
      const assessed = businessAssessedValue(r.kind, r.tier);
      const scr = Math.round(decayedScrutiny(r));
      const cold = isCold(r);
      const distressed = cold || isTorched(r) || scr >= 70;
      const atWar = !!(viewerGang && r.owner_gang && viewerWarWith === r.owner_gang);
      const discounted = distressed || atWar;
      const ledgerEligible = viewerLedger25 && (cold || !!r.owner_indicted);
      const buyoutMult = (distressed ? 0.65 : atWar ? 0.80 : 1) * (ledgerEligible ? 0.85 : 1);
      return {
        id: r.id,
        ownerId: r.character_id,
        owner: r.owner_name,
        isNpc: !!r.owner_npc,
        kind: r.kind,
        name: cat?.name || r.kind,
        kindName: cat?.name || r.kind,
        tier: Number(r.tier),
        district: r.district || 'docks',
        refuseProtection: !!r.refuse_protection,
        assessedValue: assessed,
        takeoverFee: discounted ? Math.floor(BUSINESS_EMPIRE.TAKEOVER.FEE * 0.50) : BUSINESS_EMPIRE.TAKEOVER.FEE,
        buyoutPrice: Math.floor(assessed * buyoutMult),
        distressed,
        ...(viewerLedger25 ? {
          forensicIntel: {
            pendingAccrued: npcPendingScale(!!r.owner_npc, accrued(r, levelOf(Number(r.owner_respect || 0)))),
            cold,
            coldSecondsLeft: coldSeconds(r),
            ownerIndicted: !!r.owner_indicted,
            ledgerDiscountEligible: ledgerEligible,
          },
        } : {}),
        atWar,
        torched: isTorched(r),
        raidRisk: Number(r.scrutiny) >= CONSTANTS.BUSINESS_RAID_THRESHOLD || scr >= CONSTANTS.BUSINESS_RAID_THRESHOLD,
        spec: r.spec || null,
        specName: r.spec ? BUSINESS_EMPIRE.SPECS[r.spec]?.name || r.spec : null,
      };
    }),
  };
}

export async function laundererLeaderboard(pool: DbPool, limit = 20) {
  const rows = (await pool.query(
    `SELECT a.laundered_lifetime, c.name, g.name AS gang, g.tag
       FROM account_persistent a
       JOIN characters c ON c.account_id = a.account_id AND c.alive
       LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
      WHERE a.laundered_lifetime > 0 AND NOT a.agent_flag AND NOT c.is_npc
      ORDER BY a.laundered_lifetime DESC LIMIT $1`, [limit])).rows;
  return rows.map((r: DomainValue, i: DomainValue) => ({ rank: i + 1, name: r.name, gang: r.gang || null, tag: r.tag || null,
    washed: Math.floor(Number(r.laundered_lifetime)), title: launderRankOf(r.laundered_lifetime).name }));
}

export function businessesFromRows(rows: DomainValue[]) {
  return rows.map((r: DomainValue) => {
    const cat = businessOf(r.kind), tier = businessTierOf(r.kind, r.tier);
    const ownerLvl = levelOf(Number(r.owner_respect || 0));
    const standingEff = seasonalStandingEfficiency(r.kind, ownerLvl);
    const frontMult = Math.max(1, pathFx({ path: r.owner_path, respect: r.owner_respect }, 'frontIncome'));
    const stockedMult = isStocked(r) ? STOCK_INCOME_MULT : 1;
    const pending = accrued(r, ownerLvl);
    const owedNow = upkeepOwed(r, rowPadCount(r, rows), Date.now(), ownerLvl, frontMult);
    const scrutinyExact = decayedScrutiny(r);
    return {
      id: r.id, kind: r.kind, name: cat?.name || r.kind, tier: Number(r.tier),
      district: r.district || 'docks',
      refuseProtection: !!r.refuse_protection,
      protectionBps: Number(r.protection_bps || 0),
      incomePerHr: tier?.incomePerHr || 0, pending,
      requiredLevel: Number(cat?.lvl || 1),
      standingEfficiencyPct: Math.round(standingEff * 100),
      upkeepOwed: owedNow, upkeepPerHr: upkeepPerHr(tier, rowPadCount(r, rows), standingEff * frontMult * stockedMult),
      cold: isCold(r), coldSeconds: coldSeconds(r),
      padOutran: owedNow > pending,
      shutterValue: Math.floor(businessAssessedValue(r.kind, r.tier) * (CONSTANTS.BUSINESS_SHUTTER_BPS / 10000)),
      launderCapDay: tier?.launderCapDay || 0, launderHeadroom: 0,
      scrutiny: Math.round(scrutinyExact), scrutinyExact, raidRisk: Number(r.scrutiny) >= CONSTANTS.BUSINESS_RAID_THRESHOLD || scrutinyExact >= CONSTANTS.BUSINESS_RAID_THRESHOLD,
      raidThreshold: CONSTANTS.BUSINESS_RAID_THRESHOLD, // the territoryOf precedent — the client renders heat against the real line, never a hardcoded 60
      shakedownCdSeconds: r.shakedown_at ? Math.max(0, Math.ceil((new Date(r.shakedown_at).getTime() + CONSTANTS.SHAKEDOWN_CD_MS - Date.now()) / 1000)) : 0,
      nextTier: businessTierOf(r.kind, Number(r.tier) + 1) || null,
      maxed: Number(r.tier) >= businessMaxTier(r.kind), spec: r.spec || null, specName: r.spec ? BUSINESS_EMPIRE.SPECS[r.spec]?.name : null,
      specOmr: BUSINESS_EMPIRE.SPEC_OMR,
      takeoverFee: BUSINESS_EMPIRE.TAKEOVER.FEE, buyoutPrice: businessAssessedValue(r.kind, r.tier),
      takeoverCdSeconds: r.takeover_cd_until ? Math.max(0, Math.ceil((new Date(r.takeover_cd_until).getTime() - Date.now()) / 1000)) : 0,
      torched: isTorched(r),
      torchedSeconds: r.torched_until ? Math.max(0, Math.ceil((new Date(r.torched_until).getTime() - Date.now()) / 1000)) : 0,
      repairCost: isTorched(r) ? Math.max(5000, Math.floor((tier?.cost || 50000) * 0.10)) : 0,
      stocked: isStocked(r),
      stockedSeconds: stockedSeconds(r),
      workshopUnlocked: Number(r.tier) >= 2 && !isCold(r) && !isTorched(r),
      signatureProduct: frontSignatureProductOf(r.kind),
    };
  });
}

export async function businessesOf(pool: DomainValue, characterId: DomainValue) {
  const rows = (await pool.query(
    `SELECT b.*, d.protection_bps, c.respect AS owner_respect, c.path AS owner_path
       FROM businesses b
       JOIN characters c ON c.id = b.character_id
       LEFT JOIN districts d ON d.id = COALESCE(b.district, 'docks')
      WHERE b.character_id=$1
      ORDER BY b.acquired_at`,
    [characterId],
  )).rows;
  return businessesFromRows(rows);
}

export async function empireRollupOf(
  pool: DomainValue,
  characterId: DomainValue,
  accountId: DomainValue,
  businessesList: DomainValue[] = [],
) {
  const fronts = Array.isArray(businessesList) ? businessesList : [];
  let frontsPending = 0;
  let frontsUpkeepOwed = 0;
  let frontsCold = 0;
  for (const f of fronts) {
    frontsPending += Math.max(0, Math.floor(Number(f.pending || 0)));
    frontsUpkeepOwed += Math.max(0, Math.floor(Number(f.upkeepOwed || 0)));
    if (f.cold) frontsCold++;
  }
  const [racketRes, batchRes, speakRes, deedRes] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS n FROM character_rackets WHERE character_id=$1', [characterId]),
    pool.query('SELECT done_at FROM batches WHERE character_id=$1', [characterId]),
    pool.query('SELECT district_id, name, tier, income_at, shut_until FROM speakeasies WHERE owner_character=$1', [characterId]),
    accountId
      ? pool.query(
          `SELECT name, district, corner_at, account_id, controller_account, control_until
             FROM street_deeds
            WHERE (account_id=$1 OR (controller_account=$1 AND control_until > now()))
              AND onchain_token_id IS NULL`,
          [accountId],
        )
      : Promise.resolve({ rows: [] }),
  ]);
  const nowMs = Date.now();
  const racketsCount = Number(racketRes.rows[0]?.n || 0);
  let kitchenReadyBatches = 0;
  let kitchenActiveBatches = 0;
  for (const b of batchRes.rows || []) {
    if (new Date(b.done_at).getTime() <= nowMs) kitchenReadyBatches++;
    else kitchenActiveBatches++;
  }
  let speakeasyOwned = 0;
  let speakeasyPending = 0;
  for (const s of speakRes.rows || []) {
    speakeasyOwned++;
    const shut = s.shut_until && new Date(s.shut_until).getTime() > nowMs;
    if (!shut && s.income_at) {
      const hrs = Math.min(Number(SPEAKEASY?.INCOME_CAP_H || 12), Math.max(0, (nowMs - new Date(s.income_at).getTime()) / 3600000));
      const basePerHr = Number(SPEAKEASY?.BASE_INCOME_HR || 400) * (1 + Number(s.tier || 0) * 0.35);
      speakeasyPending += Math.floor(hrs * basePerHr);
    }
  }
  let deedOwned = 0;
  let deedCornerPending = 0;
  for (const d of deedRes.rows || []) {
    if (String(d.account_id) === String(accountId)) deedOwned++;
    if (deedController(d, nowMs) === accountId && d.corner_at) {
      deedCornerPending += deedCornerOwed(d, nowMs);
    }
  }
  const totalPendingCash = frontsPending + speakeasyPending + deedCornerPending;
  return {
    frontsCount: fronts.length,
    frontsPending,
    frontsUpkeepOwed,
    frontsCold,
    racketsCount,
    kitchenReadyBatches,
    kitchenActiveBatches,
    speakeasyOwned,
    speakeasyPending,
    deedOwned,
    deedCornerPending,
    totalPendingCash,
    hasActionablePassive: totalPendingCash > 0 || kitchenReadyBatches > 0 || frontsUpkeepOwed > 0,
  };
}

// Wave 7 — Tier 2+ Owned-Front Back-Room Workshop (`POST /v1/business/:id/produce`):
// Converts 3 units of street cargo + $120/$250 operating cash (`business:produce`) into conserved
// materials (`mat:salvage_parts` + `mat:wire`) or tactical equipment (`item:precision_lock_tool`,
// `item:quiet_pier_manifest`) without requiring DEPOT_PILOT.
export const FRONT_WORKSHOP_PRODUCTS = Object.freeze({
  materials: Object.freeze({ id: 'materials', name: 'Salvage & Wire Kit', cargoUnits: 3, cashCost: 120, cratesOut: 1 }),
  crates: Object.freeze({ id: 'crates', name: 'Workshop Crate & Salvage Run', cargoUnits: 3, cashCost: 120, cratesOut: 1 }),
  parts: Object.freeze({ id: 'parts', name: 'Salvage Parts Run', cargoUnits: 3, cashCost: 120, cratesOut: 0 }),
  steel: Object.freeze({ id: 'steel', name: 'Scrap Steel Run', cargoUnits: 3, cashCost: 120, cratesOut: 0 }),
  wire: Object.freeze({ id: 'wire', name: 'Copper Wire Run', cargoUnits: 3, cashCost: 120, cratesOut: 0 }),
  precursor: Object.freeze({ id: 'precursor', name: 'Kitchen Precursor Batch', cargoUnits: 4, cashCost: 150, precursorQty: 2 }),
  special: Object.freeze({ id: 'special', name: 'Precision Lock Tool', cargoUnits: 3, cashCost: 250, templateId: 'item:precision_lock_tool' }),
  lock_tool: Object.freeze({ id: 'lock_tool', name: 'Precision Lock Tool', cargoUnits: 3, cashCost: 250, templateId: 'item:precision_lock_tool' }),
  pier_manifest: Object.freeze({ id: 'pier_manifest', name: 'Quiet Pier Manifest', cargoUnits: 3, cashCost: 250, templateId: 'item:quiet_pier_manifest' }),
  // Front-Kind Signature Runs (Tier 2+, 2 preferred goods or 3 any cargo)
  wire_tap_kit: Object.freeze({
    id: 'wire_tap_kit', name: 'Newsstand Wire & Tip Sheet', reqKind: 'newsstand',
    cargoUnits: 3, prefCargoUnits: 2, prefGoods: Object.freeze(['coffee', 'cigars']), cashCost: 150,
    summary: 'Produces 3x Copper Wire and plants a local Inside Tip.',
  }),
  scrub_papers: Object.freeze({
    id: 'scrub_papers', name: 'Laundromat Book Scrub', reqKind: 'laundromat',
    cargoUnits: 3, prefCargoUnits: 2, prefGoods: Object.freeze(['nylons', 'silk']), cashCost: 200,
    summary: 'Crafts Burner Shoes and cuts this front’s Bureau scrutiny by 12.',
  }),
  crew_provisions: Object.freeze({
    id: 'crew_provisions', name: 'Back-Room Crew Provisions', reqKind: 'restaurant',
    cargoUnits: 3, prefCargoUnits: 2, prefGoods: Object.freeze(['coffee', 'cigars']), cashCost: 200,
    summary: 'Crafts Blue Plate at Rosa’s + War Ration for field ops.',
  }),
  cellar_reserve: Object.freeze({
    id: 'cellar_reserve', name: 'Nightclub Cellar Reserve', reqKind: 'nightclub',
    cargoUnits: 3, prefCargoUnits: 2, prefGoods: Object.freeze(['gin', 'shine']), cashCost: 220,
    cratesOut: 1,
    summary: 'Crafts Liquid Courage, 1 crate, and tops up the local Speakeasy cellar (+2 units) or Salvage Parts.',
  }),
  forged_clearance: Object.freeze({
    id: 'forged_clearance', name: 'Hotel Forged Clearance', reqKind: 'hotel',
    cargoUnits: 3, prefCargoUnits: 2, prefGoods: Object.freeze(['silk', 'watches']), cashCost: 260,
    templateId: 'item:quiet_pier_manifest',
    summary: 'Forges a Quiet Pier Manifest and cools character heat by 6.',
  }),
  high_roller_kit: Object.freeze({
    id: 'high_roller_kit', name: 'Casino High-Roller Countermeasure', reqKind: 'casino',
    cargoUnits: 3, prefCargoUnits: 2, prefGoods: Object.freeze(['bearer', 'ice']), cashCost: 400,
    templateId: 'item:signal_jammer',
    summary: 'Assembles a Signal Jammer plus 1 Hardened Steel stock.',
  }),
});

const FRONT_SIGNATURE_BY_KIND: Readonly<Record<string, string>> = Object.freeze({
  newsstand: 'wire_tap_kit',
  laundromat: 'scrub_papers',
  restaurant: 'crew_provisions',
  nightclub: 'cellar_reserve',
  hotel: 'forged_clearance',
  casino: 'high_roller_kit',
});

export function frontSignatureProductOf(kind: DomainValue) {
  const key = FRONT_SIGNATURE_BY_KIND[String(kind || '')];
  if (!key || !Object.hasOwn(FRONT_WORKSHOP_PRODUCTS, key)) return null;
  const spec = (FRONT_WORKSHOP_PRODUCTS as Record<string, DomainValue>)[key];
  return {
    id: spec.id,
    name: spec.name,
    cashCost: spec.cashCost,
    cargoUnits: spec.cargoUnits,
    prefCargoUnits: spec.prefCargoUnits ?? spec.cargoUnits,
    prefGoods: spec.prefGoods || [],
    summary: spec.summary || '',
  };
}

async function grantFrontConsumable(client: PoolClientLike, ch: CharacterRecord, h: ActionContext, itemId: string, qty = 1) {
  const cur = Number(h.owned?.items?.[itemId] || 0) + qty;
  if (h.owned?.items) h.owned.items[itemId] = cur;
  await client.query('DELETE FROM character_items WHERE character_id=$1 AND item_id=$2', [ch.id, itemId]);
  await client.query('INSERT INTO character_items (character_id, item_id, qty) VALUES ($1,$2,$3)', [ch.id, itemId, cur]);
}

const FRONT_PRODUCE_ENERGY = 5;
const FRONT_PRODUCE_DAILY_CAP = 3;

export async function produceAtFrontInTx(
  ch: CharacterRecord,
  businessId: DomainValue,
  body: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  const bizId = String(businessId || '').trim();
  const productKey = String(body?.recipe || body?.product || 'materials').trim();
  const products: Record<string, DomainValue> = FRONT_WORKSHOP_PRODUCTS;
  const spec = Object.hasOwn(FRONT_WORKSHOP_PRODUCTS, productKey) ? products[productKey] : null;
  if (!spec) {
    throw new GameError('bad_product', `Supported workshop runs: ${Object.keys(FRONT_WORKSHOP_PRODUCTS).join(', ')}.`);
  }
  const reqGood = body?.goodId ? String(body.goodId).trim() : null;
  const owner: OwnerRef = { scope: 'account', id: String(h.accountId || ch.account_id) };

  if (jailed(ch)) throw new GameError('jailed', "Can't run a front workshop from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — can't run a front workshop.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before running a front workshop.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before running a front workshop.');
  const r = (await client.query('SELECT * FROM businesses WHERE id=$1 AND character_id=$2 FOR UPDATE', [bizId, ch.id])).rows[0];
  if (!r) throw new GameError('not_yours', "That's not your business.");
  if (Number(r.tier) < 2) throw new GameError('tier', 'Upgrade this front to Tier 2 or higher to unlock its back-room workshop.');
  if (spec.reqKind && String(r.kind) !== String(spec.reqKind)) {
    throw new GameError('front_kind', `${spec.name} can only run at a ${businessOf(spec.reqKind)?.name || spec.reqKind} front.`);
  }
  if (isCold(r)) throw new GameError('cold', 'Pay the pad before running production at a cold front.');
  if (isTorched(r)) throw new GameError('torched', 'Repair scorched damage before running the back-room workshop.');

  const frontDist = String(r.district || 'docks');
  if (ch.loc !== frontDist) {
    throw new GameError('district', `Be in ${districtName(frontDist)} to run this front's back-room workshop.`, { district: frontDist });
  }
  if (Number(ch.energy || 0) < FRONT_PRODUCE_ENERGY) {
    throw new GameError('energy', `Running the back-room workshop takes ${FRONT_PRODUCE_ENERGY} energy.`);
  }
  const pulseRow = (await client.query(
    'SELECT freight_landed FROM district_pulse WHERE district=$1 AND price_block=$2',
    [frontDist, priceBlock()],
  )).rows[0];
  const freightSurge = Number(pulseRow?.freight_landed || 0) >= 1;
  const aura = h?.owned?.gangId ? await activeDistrictRacketAura(client, h.owned.gangId, frontDist) : null;
  const turfDiscountMult = aura?.active && aura.workshopDiscountMult ? Number(aura.workshopDiscountMult) : 1;
  const effectiveCashCost = Math.max(1, Math.floor(Number(spec.cashCost) * (freightSurge ? 0.8 : 1) * turfDiscountMult));

  const prevCash = Math.floor(Number(ch.cash || 0));
  const prevCb = Math.floor(Number(ch.cb || 0));
  if (prevCash < effectiveCashCost) {
    throw new GameError('cash', `${spec.name} production requires ${usd(effectiveCashCost)} operating cash.`);
  }
  const cargoRows = (await client.query(
    'SELECT good_id, qty FROM character_cargo WHERE character_id=$1 AND qty > 0 ORDER BY qty DESC, good_id ASC FOR UPDATE',
    [ch.id],
  )).rows;
  const prefGoods: readonly string[] = Array.isArray(spec.prefGoods) ? spec.prefGoods : [];
  const prefUnits = Number(spec.prefCargoUnits || spec.cargoUnits);
  const stdUnits = Number(spec.cargoUnits);
  let pickCargo: DomainValue = null;
  let unitsToConsume = stdUnits;
  if (reqGood) {
    const need = prefGoods.includes(reqGood) ? prefUnits : stdUnits;
    pickCargo = cargoRows.find((c: DomainValue) => c.good_id === reqGood && Number(c.qty) >= need) || null;
    unitsToConsume = need;
  } else {
    pickCargo = cargoRows.find((c: DomainValue) => prefGoods.includes(String(c.good_id)) && Number(c.qty) >= prefUnits) || null;
    if (pickCargo) {
      unitsToConsume = prefUnits;
    } else {
      pickCargo = cargoRows.find((c: DomainValue) => Number(c.qty) >= stdUnits) || null;
      unitsToConsume = stdUnits;
    }
  }
  if (!pickCargo) {
    throw new GameError('no_cargo', `Workshop production requires ${prefGoods.length ? `${prefUnits} ${prefGoods.join('/')} or ${stdUnits}` : stdUnits} units of street trade cargo in your trunk.`);
  }
  const today = dayOf();
  let produceSlotClaimed = false;
  for (let slot = 1; slot <= FRONT_PRODUCE_DAILY_CAP; slot++) {
    if (await takeAccountDailyClaim(client, ch.account_id, today, 'front_produce', `${bizId}:slot_${slot}`)) {
      produceSlotClaimed = true;
      break;
    }
  }
  if (!produceSlotClaimed) {
    throw new GameError('produce_limit', `This front's back-room workshop can run at most ${FRONT_PRODUCE_DAILY_CAP} shifts per day.`);
  }
  if (spec.id === 'scrub_papers' || Number(r.scrutiny || 0) >= CONSTANTS.BUSINESS_RAID_THRESHOLD) {
    const raid = await resolveScrutiny(ch, r, client, h);
    if (raid.raided) {
      h.owned.businesses = await businessesOf(client, ch.id);
      return {
        ok: true,
        op: 'business_produce',
        businessId: bizId,
        kindName: businessOf(r.kind)?.name || r.kind,
        product: spec.id,
        productName: spec.name,
        raided: true,
        raid,
        outputs: [],
      };
    }
  }
  const curCashAfterRaid = Math.floor(Number(ch.cash || 0));
  if (curCashAfterRaid < effectiveCashCost) {
    throw new GameError('cash', `${spec.name} production requires ${usd(effectiveCashCost)} operating cash.`);
  }
  ch.energy = Math.max(0, Number(ch.energy || 0) - FRONT_PRODUCE_ENERGY);
  const prevQty = Math.floor(Number(pickCargo.qty));
  const nextQty = prevQty - unitsToConsume;
  const cratesGained = Math.max(0, Number(spec.cratesOut || 0));
  ch.cash = curCashAfterRaid - effectiveCashCost;
  ch.cb = prevCb + cratesGained;
  h.owned.cargo[pickCargo.good_id] = nextQty;
  await setCargo(client, ch.id, pickCargo.good_id, nextQty);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -effectiveCashCost, reason: 'business:produce' });
  if (cratesGained > 0) {
    await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: cratesGained, reason: 'business:produce:cb' });
  }
  const bonusMatQty = (r.spec && Number(BUSINESS_EMPIRE.SPECS[r.spec]?.produceBonusQty || 0)) || 0;
  let outputs: DomainValue[] = [];
  const extras: Record<string, unknown> = {};

  if (spec.id === 'wire_tap_kit') {
    const wireQty = 3 + bonusMatQty;
    await grantMaterial(client, owner, 'mat:wire', wireQty);
    outputs.push({ templateId: 'mat:wire', quantity: wireQty, quality: 'standard' });
    if (!hasActiveInsideTip(ch)) {
      const tipUntil = new Date(Date.now() + CRIME_SYNERGY.INSIDE_TIP_MS);
      await client.query('UPDATE characters SET inside_tip_district=$2, inside_tip_until=$3 WHERE id=$1', [ch.id, frontDist, tipUntil]);
      ch.inside_tip_district = frontDist;
      ch.inside_tip_until = tipUntil;
      extras.insideTip = { districtId: frontDist, expiresAt: tipUntil.toISOString() };
    }
  } else if (spec.id === 'scrub_papers') {
    await grantFrontConsumable(client, ch, h, 'burnershoes', 1);
    const nextScr = Math.max(0, decayedScrutiny(r) - 12);
    await client.query('UPDATE businesses SET scrutiny=$2, scrutiny_at=now() WHERE id=$1', [r.id, nextScr]);
    outputs.push({ itemId: 'burnershoes', quantity: 1 });
    extras.scrutinyReduced = 12;
    extras.scrutinyNow = Math.round(nextScr);
    if (bonusMatQty > 0) {
      await grantMaterial(client, owner, 'mat:salvage_parts', bonusMatQty);
      outputs.push({ templateId: 'mat:salvage_parts', quantity: bonusMatQty, quality: 'standard' });
    }
  } else if (spec.id === 'crew_provisions') {
    await grantFrontConsumable(client, ch, h, 'blueplate', 1);
    await grantFrontConsumable(client, ch, h, 'ration', 1);
    outputs.push({ itemId: 'blueplate', quantity: 1 }, { itemId: 'ration', quantity: 1 });
    if (bonusMatQty > 0) {
      await grantMaterial(client, owner, 'mat:salvage_parts', bonusMatQty);
      outputs.push({ templateId: 'mat:salvage_parts', quantity: bonusMatQty, quality: 'standard' });
    }
  } else if (spec.id === 'cellar_reserve') {
    await grantFrontConsumable(client, ch, h, 'courage', 1);
    outputs.push({ itemId: 'courage', quantity: 1 });
    const spUpd = await client.query(
      'UPDATE speakeasies SET cellar_units = LEAST(50, COALESCE(cellar_units, 0) + 2) WHERE district_id=$1 RETURNING cellar_units',
      [frontDist],
    );
    if (spUpd.rowCount) {
      extras.speakeasyCellarStocked = { district: frontDist, added: 2, cellarUnits: Number(spUpd.rows[0]?.cellar_units || 0) };
    } else {
      const partQty = 1 + bonusMatQty;
      await grantMaterial(client, owner, 'mat:salvage_parts', partQty);
      outputs.push({ templateId: 'mat:salvage_parts', quantity: partQty, quality: 'standard' });
    }
  } else if (spec.id === 'forged_clearance') {
    const created = await mintItem(client, owner, 'item:quiet_pier_manifest');
    outputs.push({ id: created.id, templateId: 'item:quiet_pier_manifest', quantity: 1 });
    const prevHeat = Number(ch.heat || 0);
    ch.heat = Math.max(0, prevHeat - 6);
    extras.heatReduced = Math.round((prevHeat - ch.heat) * 10) / 10;
    if (bonusMatQty > 0) {
      await grantMaterial(client, owner, 'mat:wire', bonusMatQty);
      outputs.push({ templateId: 'mat:wire', quantity: bonusMatQty, quality: 'standard' });
    }
  } else if (spec.id === 'high_roller_kit') {
    const created = await mintItem(client, owner, 'item:signal_jammer');
    const steelQty = 1 + bonusMatQty;
    await grantMaterial(client, owner, 'material:hardened_steel', steelQty);
    outputs.push(
      { id: created.id, templateId: 'item:signal_jammer', quantity: 1 },
      { templateId: 'material:hardened_steel', quantity: steelQty, quality: 'standard' },
    );
  } else if (spec.precursorQty) {
    const partQty = 1 + bonusMatQty;
    h.owned.makings.vim = Number(h.owned.makings?.vim || 0) + Number(spec.precursorQty);
    await grantMaterial(client, owner, 'mat:salvage_parts', partQty);
    outputs = [
      { drugId: 'vim', precursorQty: spec.precursorQty },
      { templateId: 'mat:salvage_parts', quantity: partQty, quality: 'standard' },
    ];
  } else if (!spec.templateId) {
    const primaryTpl = spec.id === 'steel' ? 'mat:scrap_steel' : 'mat:salvage_parts';
    const primaryQty = 2 + bonusMatQty;
    await grantMaterial(client, owner, primaryTpl, primaryQty);
    await grantMaterial(client, owner, 'mat:wire', 2);
    outputs = [
      { templateId: primaryTpl, quantity: primaryQty, quality: 'standard' },
      { templateId: 'mat:wire', quantity: 2, quality: 'standard' },
    ];
  } else {
    const created = await mintItem(client, owner, spec.templateId);
    outputs = [{ id: created.id, templateId: spec.templateId, quantity: 1 }];
    if (bonusMatQty > 0) {
      await grantMaterial(client, owner, 'mat:salvage_parts', bonusMatQty);
      outputs.push({ templateId: 'mat:salvage_parts', quantity: bonusMatQty, quality: 'standard' });
    }
  }
  return {
    ok: true,
    op: 'business_produce',
    businessId: bizId,
    kindName: businessOf(r.kind)?.name || r.kind,
    product: spec.id,
    productName: spec.name,
    cargoConsumed: { goodId: pickCargo.good_id, qty: unitsToConsume },
    cashCost: effectiveCashCost,
    ...(freightSurge ? { freightSurgeDiscount: true } : {}),
    ...(cratesGained > 0 ? { cratesGained } : {}),
    ...(spec.precursorQty ? { precursorGained: spec.precursorQty } : {}),
    ...extras,
    outputs,
  };
}

export async function produceAtFront(pool: DbPool, accountId: DomainValue, businessId: DomainValue, body: DomainValue = {}, _idempotencyKey: DomainValue = null) {
  const acct = String(accountId || '').trim();
  return withCharacter(pool, acct, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
    produceAtFrontInTx(ch, businessId, body, client, h));
}

// Wave 7 — Handle-Based B2B Supply Order Book (`GET/POST /v1/business/b2b`, `/fill`, `/cancel`):
// Front owners escrow cash orders for hospitality cargo without typing raw UUIDs; runners/agents
// in that district fill orders out of trunk cargo for 97% net payout (3% house take).
export async function b2bBoard(pool: Queryable, accountId: DomainValue = null) {
  const open = (await pool.query(
    `SELECT * FROM business_b2b_orders WHERE status='open' ORDER BY price DESC, created_at DESC LIMIT 50`,
  )).rows;
  const mine = accountId ? (await pool.query(
    `SELECT * FROM business_b2b_orders
      WHERE buyer_account=$1 OR seller_account=$1
      ORDER BY created_at DESC LIMIT 25`,
    [accountId],
  )).rows : [];
  const mapOrder = (r: DomainValue) => ({
    id: r.id,
    buyerName: r.buyer_name,
    isMine: Boolean(accountId && r.buyer_account === accountId),
    district: r.district,
    districtName: districtName(r.district),
    itemKind: r.item_kind,
    qty: Number(r.qty),
    price: Number(r.price),
    status: r.status,
    createdAt: r.created_at,
  });
  return {
    stockableGoods: STOCKABLE_GOODS,
    takeBps: 300,
    open: open.map(mapOrder),
    mine: mine.map(mapOrder),
  };
}

export async function postB2bOrder(ch: CharacterRecord, body: DomainValue = {}, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot post B2B supply orders from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before posting B2B supply orders.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before escrowing B2B supply orders.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot post B2B supply orders from witness protection.');
  if (!(h.owned?.businesses || []).length) {
    throw new GameError('no_business', 'Acquire at least one personal front before posting B2B supply contracts.');
  }
  const itemKind = String(body?.itemKind || body?.goodId || 'gin').trim();
  if (itemKind !== 'stock_any' && !STOCKABLE_GOODS.includes(itemKind)) {
    throw new GameError('bad_good', `Supported B2B goods: ${STOCKABLE_GOODS.join(', ')}, stock_any.`);
  }
  if (itemKind !== 'stock_any') {
    const minGoodLvl = goodMinLevelOf(itemKind);
    if (levelOf(Number(ch.respect)) < minGoodLvl) {
      throw new GameError('level', `Need level ${minGoodLvl} to contract ${itemKind}.`);
    }
  }
  const qty = body?.qty === undefined
    ? STOCK_LOT_UNITS
    : parseStrictInt(body.qty, 'bad_qty', `B2B supply lot quantity must be a whole number from ${STOCK_LOT_UNITS} to 50 units.`);
  if (qty < STOCK_LOT_UNITS || qty > 50) {
    throw new GameError('bad_qty', `B2B supply lot quantity must run ${STOCK_LOT_UNITS} to 50 units.`);
  }
  const price = parseStrictInt(body?.price, 'amount', `B2B contract price must be a whole dollar amount between ${usd(1000)} and ${usd(500000)}.`);
  if (price < 1000 || price > 500000) {
    throw new GameError('amount', `B2B contract price must be between ${usd(1000)} and ${usd(500000)}.`);
  }
  const distId = DISTRICTS.find((d: DomainValue) => d.id === (body?.district || ch.loc))?.id;
  if (!distId) throw new GameError('bad_district', 'Choose a valid delivery district.');
  const openCount = Number((await client.query(
    "SELECT COUNT(*) n FROM business_b2b_orders WHERE buyer_account=$1 AND status='open'",
    [h.accountId],
  )).rows[0]?.n || 0);
  if (openCount >= 10) {
    throw new GameError('b2b_cap', 'You can carry at most 10 open B2B supply contracts at once.');
  }
  if (Number(ch.cash) < price) throw new GameError('cash', `Posting that B2B supply order requires ${usd(price)} escrow.`);
  ch.cash = Number(ch.cash) - price;
  const id = 'b2b_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
  await client.query(
    `INSERT INTO business_b2b_orders (id, buyer_account, buyer_character, buyer_name, district, item_kind, qty, price, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open')`,
    [id, h.accountId, ch.id, ch.name, distId, itemKind, qty, price],
  );
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'b2b:post', counterparty: id });
  return {
    ok: true,
    op: 'b2b_post',
    id,
    buyerName: ch.name,
    district: distId,
    districtName: districtName(distId),
    itemKind,
    qty,
    price,
  };
}

export async function fillB2bOrder(
  ch: CharacterRecord,
  orderId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelocked?: ReadonlySet<string> | null,
) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot deliver B2B supply orders from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before delivering street cargo.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot fill B2B supply orders from witness protection.');
  const order = (await client.query('SELECT * FROM business_b2b_orders WHERE id=$1 FOR UPDATE', [String(orderId || '')])).rows[0];
  if (!order || order.status !== 'open') throw new GameError('closed', 'That B2B supply contract is no longer open.');
  if (order.buyer_account === h.accountId) throw new GameError('self', 'You cannot fill your own B2B supply order.');
  if (ch.loc !== order.district) {
    throw new GameError('district', `Deliver this order in ${districtName(order.district)}.`, { district: order.district });
  }
  const buyerPeek = (await client.query(
    `SELECT c.id, c.account_id, c.respect, COALESCE(a.status, 'active') AS account_status
       FROM characters c
       LEFT JOIN accounts a ON a.id = c.account_id
      WHERE c.account_id=$1 AND c.alive
      ORDER BY c.id
      LIMIT 1`,
    [order.buyer_account],
  )).rows[0];
  if (!buyerPeek || buyerPeek.account_status === 'banned') {
    throw new GameError('gone', 'The buyer is no longer on the street to receive this delivery.');
  }
  if (prelocked && !prelocked.has(String(buyerPeek.id))) {
    throw new GameError('again', 'The board moved — try again.');
  }
  const buyerCh = prelocked
    ? buyerPeek
    : (await client.query(
        `SELECT c.id, c.account_id, c.respect, COALESCE(a.status, 'active') AS account_status
           FROM characters c
           LEFT JOIN accounts a ON a.id = c.account_id
          WHERE c.id=$1 AND c.alive
          FOR UPDATE OF c`,
        [buyerPeek.id],
      )).rows[0];
  if (!buyerCh || buyerCh.account_status === 'banned') {
    throw new GameError('gone', 'The buyer is no longer on the street to receive this delivery.');
  }
  const sellerLvl = levelOf(Number(ch.respect));
  const buyerLvl = levelOf(Number(buyerCh.respect));
  const effLvl = Math.min(sellerLvl, buyerLvl);
  if (order.item_kind !== 'stock_any') {
    const minGoodLvl = goodMinLevelOf(order.item_kind);
    if (sellerLvl < minGoodLvl) {
      throw new GameError('level', `Need level ${minGoodLvl} to deal ${order.item_kind}.`);
    }
    if (buyerLvl < minGoodLvl) {
      throw new GameError('level', `Buyer must be level ${minGoodLvl} to receive ${order.item_kind}.`);
    }
  }
  const qty = Number(order.qty);
  const candidates = (order.item_kind === 'stock_any' ? STOCKABLE_GOODS : [order.item_kind])
    .filter((gid) => goodMinLevelOf(gid) <= effLvl);
  let goodUsed: string | null = null;
  for (const gid of candidates) {
    if ((h.owned.cargo?.[gid] || 0) >= qty) {
      goodUsed = gid;
      break;
    }
  }
  if (!goodUsed) {
    throw new GameError('no_cargo', `You need ${qty} units of ${order.item_kind === 'stock_any' ? 'hospitality cargo' : order.item_kind} in your trunk to fill this order.`);
  }
  const buyerFronts = (await client.query('SELECT * FROM businesses WHERE character_id=$1 ORDER BY tier DESC FOR UPDATE', [buyerCh.id])).rows;
  const unstocked = buyerFronts.find((f: DomainValue) => !isCold(f) && !isStocked(f));
  let remQty = qty;
  let stockLots = 0;
  if (unstocked && remQty >= STOCK_LOT_UNITS) {
    stockLots = Math.min(2, Math.floor(remQty / STOCK_LOT_UNITS));
    remQty -= stockLots * STOCK_LOT_UNITS;
  }
  if (remQty > 0) {
    const bAssets = (await client.query('SELECT asset_id FROM character_assets WHERE character_id=$1', [buyerCh.id])).rows.map((r: DomainValue) => r.asset_id);
    const bSkills = new Set((await client.query('SELECT skill_id FROM character_skills WHERE character_id=$1', [buyerCh.id])).rows.map((r: DomainValue) => r.skill_id));
    const bAcct = (await client.query('SELECT staked, stake_lock_mult, stake_lock_until, made_until FROM account_persistent WHERE account_id=$1', [buyerCh.account_id])).rows[0] || null;
    const bCap = trunkCap({ acct: bAcct, owned: { assets: bAssets, skills: bSkills } });
    const bLoad = Number((await client.query('SELECT COALESCE(SUM(qty),0) n FROM character_cargo WHERE character_id=$1', [buyerCh.id])).rows[0]?.n || 0);
    if (bLoad + remQty > bCap) {
      throw new GameError('buyer_full', "The buyer's trunk cannot hold the overflow units right now.");
    }
  }
  const left = (h.owned.cargo[goodUsed] || 0) - qty;
  h.owned.cargo[goodUsed] = left;
  await setCargo(client, ch.id, goodUsed, left);
  const price = Math.floor(Number(order.price));
  const take = Math.ceil(price * 0.03);
  const net = price - take;
  ch.cash = Number(ch.cash) + net;
  await client.query("UPDATE business_b2b_orders SET status='filled', seller_account=$2 WHERE id=$1", [order.id, h.accountId]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: net, reason: 'b2b:pay', counterparty: order.id });
  if (take > 0) {
    await h.ledger(client, { currency: 'cash', amount: -take, reason: 'b2b:take', counterparty: order.id });
  }
  await client.query(
    `INSERT INTO district_pulse (district, price_block, b2b_filled, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (district, price_block)
     DO UPDATE SET b2b_filled = district_pulse.b2b_filled + EXCLUDED.b2b_filled, updated_at = now()`,
    [order.district, priceBlock(), qty],
  );
  let autoStockedKind: string | null = null;
  if (unstocked && stockLots > 0) {
    const nowMs = Date.now();
    const { stockedUntil, stockedFrom } = carryStockedWindow(unstocked, nowMs, stockLots * STOCK_DURATION_MS);
    await client.query('UPDATE businesses SET launder_at=$2, stocked_from_at=$3 WHERE id=$1', [unstocked.id, stockedUntil, stockedFrom]);
    autoStockedKind = unstocked.kind;
  }
  if (remQty > 0) {
    const curBuyerCargo = Number((await client.query(
      'SELECT qty FROM character_cargo WHERE character_id=$1 AND good_id=$2 FOR UPDATE',
      [buyerCh.id, goodUsed],
    )).rows[0]?.qty || 0);
    await setCargo(client, buyerCh.id, goodUsed, curBuyerCargo + remQty);
  }
  await h.notify(client, buyerCh.id, 'b2b_filled', {
    seller: ch.name,
    goodId: goodUsed,
    qty,
    autoStockedKind,
  }).catch(() => {});
  if (take > 0) {
    await takeHouse(client, take); // singleton street_tax strictly LAST
  }
  return {
    ok: true,
    op: 'b2b_fill',
    id: order.id,
    buyerName: order.buyer_name,
    goodId: goodUsed,
    qty,
    gross: price,
    net,
    take,
    autoStockedKind,
  };
}

export async function cancelB2bOrder(ch: CharacterRecord, orderId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'Cannot cancel B2B supply orders from lockup.',
      hosp: "You're laid up under the Doc's care — recover before cancelling B2B supply orders.",
      safe: 'Surface from the safehouse before cancelling B2B supply orders.',
      witpro: 'Cannot cancel B2B supply orders from witness protection.',
    },
  });
  const order = (await client.query('SELECT * FROM business_b2b_orders WHERE id=$1 FOR UPDATE', [String(orderId || '')])).rows[0];
  if (!order || order.buyer_account !== h.accountId || (order.buyer_character && order.buyer_character !== ch.id)) {
    throw new GameError('not_yours', 'No such B2B supply order under your character.');
  }
  if (order.status !== 'open') throw new GameError('closed', 'That B2B supply order is no longer open.');
  const price = Math.floor(Number(order.price));
  await client.query("UPDATE business_b2b_orders SET status='cancelled' WHERE id=$1", [order.id]);
  ch.cash = Number(ch.cash) + price;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: price, reason: 'b2b:refund', counterparty: order.id });
  return {
    ok: true,
    op: 'b2b_cancel',
    id: order.id,
    refunded: price,
  };
}
export function catalog() {
  return BUSINESSES.map((b: DomainValue) => ({
    kind: b.kind, name: b.name, lvl: b.lvl, tiers: b.tiers,
    upkeepPerHr: upkeepPerHr(b.tiers[0], 1),
    upkeepBps: upkeepBps(1), progBps: CONSTANTS.BUSINESS_UPKEEP_PROG_BPS,
    incomeCapHours: Math.round(CONSTANTS.BUSINESS_CAP_MS / 3600000),
    upkeepCapHours: Math.round(CONSTANTS.BUSINESS_UPKEEP_CAP_MS / 3600000),
    coldHours: Math.round(CONSTANTS.BUSINESS_UPKEEP_COLD_MS / 3600000),
    shutterBps: CONSTANTS.BUSINESS_SHUTTER_BPS,
  }));
}
