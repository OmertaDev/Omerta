import type { AccountPersistentRecord, ActionContext, CharacterRecord, DomainRow, DomainValue, OwnedState } from './types.ts';
import { HOT_LOOT_BY_ID, HOT_LOOT_BY_TIER, HOT_LOOT_CATALOG } from './hotloot-catalog.ts';
export { HOT_LOOT_BY_ID, HOT_LOOT_BY_TIER, HOT_LOOT_CATALOG };
// The HAND-WRITTEN half of the rules: every constant, catalog, ladder, helper and founder-signed
import {
  ASSETS, CARS, CITY_EVENTS, CRIMES, DAILY_POOL as BASE_DAILY_POOL, DISTRICTS, DRUGS, FAMILY_TASKS as BASE_FAMILY_TASKS, GOODS, GUNS, KITCHENS, MARKET, RACKETS, RANKS, RECRUIT_MILESTONES, SECRET_COMBOS, TRADE_RANKS, TRIMS, VESTS,
} from './rules.generated.ts';

export interface DailyContractDef {
  id: string;
  name: string;
  k: string;
  n: number;
  tier: 'easy' | 'medium' | 'stretch';
  minLvl: number;
  needs: 'gang' | 'lab' | null;
  pool?: boolean;
}

export interface FamilyTaskDef {
  id: string;
  key: string;
  name: string;
  goal: number;
}

export const EXTENDED_DAILY_POOL: readonly DailyContractDef[] = [
  { id: 'boxing1',    name: 'Win a boxing bout at The Fights',              k: 'boxing',    n: 1, tier: 'medium',  minLvl: 20, needs: null },
  { id: 'race2',      name: 'Finish 2 street races',                        k: 'race',      n: 2, tier: 'medium',  minLvl: 20, needs: null },
  { id: 'stable1',    name: 'Run a stable racer on the card',               k: 'stable',    n: 1, tier: 'stretch', minLvl: 25, needs: null },
  { id: 'speakeasy1', name: 'Buy a round or play the table at a Speakeasy', k: 'speakeasy', n: 1, tier: 'stretch', minLvl: 26, needs: null },
  { id: 'duel1',      name: 'Fight a ranked duel on the Circuit',           k: 'duel',      n: 1, tier: 'stretch', minLvl: 22, needs: null },
  { id: 'convoy1',    name: 'Deliver a freight convoy',                     k: 'convoy',    n: 1, tier: 'stretch', minLvl: 24, needs: null },
  { id: 'port1',      name: 'Complete a smuggling run at The Port',         k: 'port',      n: 1, tier: 'medium',  minLvl: 20, needs: null },
  { id: 'loan1',      name: 'Close or repay a Shylock marker',              k: 'loan',      n: 1, tier: 'easy',    minLvl: 20, needs: null },
  { id: 'business2',  name: 'Collect from 2 legit fronts',                  k: 'business',  n: 2, tier: 'easy',    minLvl: 20, needs: null },
  { id: 'territory1', name: 'Run a family territory op or raid',            k: 'territory', n: 1, tier: 'medium',  minLvl: 8,  needs: 'gang' },
  { id: 'worldraid1', name: 'Strike a cartel outfit on Command Center',     k: 'worldraid', n: 1, tier: 'stretch', minLvl: 20, needs: null },
  { id: 'clue1',      name: 'Dig a clue trail step',                        k: 'clue',      n: 1, tier: 'easy',    minLvl: 20, needs: null },
];
const ALL_DAILY_POOL: readonly DailyContractDef[] = [
  ...(BASE_DAILY_POOL as readonly DailyContractDef[]),
  ...EXTENDED_DAILY_POOL,
];

export const EXTENDED_FAMILY_TASKS: readonly FamilyTaskDef[] = [
  { id: 'turfops',    key: 'territory', name: 'Turf Sweep — complete 12 family territory ops or raids', goal: 12 },
  { id: 'warpath',    key: 'war',       name: 'Warpath — score 15 family war strikes or victories', goal: 15 },
  { id: 'cartelweek', key: 'worldraid', name: 'Cartel Crackdown — land 10 cartel raids across the city', goal: 10 },
  { id: 'siegeweek',  key: 'siege',     name: 'Iron Siege — launch 6 stronghold sieges or fortifications', goal: 6 },
  { id: 'freightwk',  key: 'convoy',    name: 'Freight Run — deliver 8 bulk convoys across the map', goal: 8 },
  { id: 'harborwk',   key: 'port',      name: 'Harbor Nights — land 12 offshore smuggling runs at The Port', goal: 12 },
  { id: 'crewheist',  key: 'heist',     name: 'Syndicate Scores — pull off 10 crew heists together', goal: 10 },
  { id: 'frontweek',  key: 'business',  name: 'Empire Ledger — collect from 25 legit fronts', goal: 25 },
];
const ALL_FAMILY_TASKS: readonly FamilyTaskDef[] = [
  ...(BASE_FAMILY_TASKS as readonly FamilyTaskDef[]),
  ...EXTENDED_FAMILY_TASKS,
];

export function recruitRankOf(n: DomainValue) {
  let rank: DomainValue = null;
  for (const m of RECRUIT_MILESTONES) if (n >= m.n) rank = m.name;
  return rank;
}

// ── THE GENESIS RATE — the ONE $OMR-per-ETH conversion ──────────────────────────────────────────
export const PLEX_GENESIS_OMR_PER_ETH = Number(process.env.PLEX_GENESIS_OMR_PER_ETH || 205882);
export const genesisOmrFor = (feeEth: DomainValue, premiumBps = 12000) =>
  Math.round(Number(feeEth) * PLEX_GENESIS_OMR_PER_ETH * Number(premiumBps) / 10000);

// ── THE STORED-NOT-SPENT BOUND ──────────────────────────────────────────────────────────────────
export const PG_INT4_MAX = 2147483647;
export const SAFE_STORED = Number.MAX_SAFE_INTEGER;

export const CONSTANTS = {
  CREATE_STAT_MIN: 3, CREATE_STAT_TOTAL: 15,
  GARAGE_CAP: 12, GTA_CD_MS: 300000, MELT_TITHE: 0.25, TITHE_ROUND_VALUE: 30,
  SEARCH_MS: 3*3600*1000, SHOOT_CD_MS: 2*3600*1000, MIN_FIRE: 50,   // PRODUCTION timers
  COOK_MULT: 12, APY: 0.14, SWAP_MIN: 500, PATH_FIRST_COST: 0, PATH_SWITCH_OMR: 150,
  ONBOARD_CAPSTONE: { cash: 5000, cb: 3, en: 25 },
  TRAVEL_COST: 250, TRAVEL_ENERGY: 3, BANK_RATE: 0.02, BANK_PERIOD_MS: 12*3600*1000, OFFLINE_CAP_MS: 8*3600*1000,
  COACH_BANK_NUDGE: 250000,
  RACKET_DAILY_CAP_MS: 12*3600*1000,
  LAUNDER_HEAT: 15, LAUNDER_DISTRICTS: ['docks', 'canal'], BANK_DAILY_CAP_MS: 12*3600*1000,
  TERRITORY_CAP_MS: 24*3600*1000,
  TERRITORY_UPKEEP_BPS: 2000, TERRITORY_UPKEEP_CAP_MS: 2*24*3600*1000, TERRITORY_UPKEEP_COLD_MS: 3*24*3600*1000,
  TERRITORY_SCRUTINY_DECAY_HR: 4, TERRITORY_SCRUTINY_CAP: 100, TERRITORY_RAID_THRESHOLD: 60,
  TERRITORY_RAID_P_PER_MIN: 0.0015, TERRITORY_RAID_FINE_RATE: 0.10,
  TERRITORY_FORT_MAX: 5, TERRITORY_FORT_COST_BASE: 100000,
  TERRITORY_RIVAL_CUT_BPS: 3000, TERRITORY_RIVAL_CD_MS: 8*3600*1000, TERRITORY_RIVAL_MIN_LVL: 8,
  TERRITORY_RIVAL_BASE_P: 0.6, TERRITORY_RIVAL_FORT_DEF: 0.08, TERRITORY_RIVAL_STAT_SCALE: 200,
  TERRITORY_RIVAL_MIN_P: 0.1, TERRITORY_RIVAL_MAX_P: 0.9,
  TERRITORY_RIVAL_ENERGY: 20, TERRITORY_RIVAL_HEAT: 12, TERRITORY_RIVAL_FAIL_DMG: 15,
  SPECIALIST_MIN_LVL: 5, SPECIALIST_FORT_DIV: 8, SPECIALIST_SCRUTINY_MULT: 0.6,
  TERRITORY_OP_CD_MS: 12*3600*1000, TERRITORY_OP_FORT: 1, TERRITORY_OP_GHOST_MS: 6*3600*1000,
  STAKE_POOL_BPS: 3000,
  BUSINESS_CAP_MS: 24*3600*1000, BUSINESS_LAUNDER_HEAT: 8,
  BUSINESS_UPKEEP_BPS: 2000, BUSINESS_UPKEEP_CAP_MS: 2*24*3600*1000, BUSINESS_UPKEEP_COLD_MS: 3*24*3600*1000,
  BUSINESS_UPKEEP_PROG_BPS: 500,
  BUSINESS_SHUTTER_BPS: 0,
  BUSINESS_SCRUTINY_PER_CAP: 45, BUSINESS_SCRUTINY_PER_INCOME_DAY: 30,
  BUSINESS_SCRUTINY_DECAY_HR: 1, BUSINESS_SCRUTINY_MAX: 100,
  BUSINESS_RAID_THRESHOLD: 60, BUSINESS_RAID_P_PER_MIN: 0.0005, BUSINESS_RAID_FINE_RATE: 0.10,
  SHAKEDOWN_RATE: 0.30, SHAKEDOWN_CD_MS: 8*3600*1000, SHAKEDOWN_ENERGY: 15, SHAKEDOWN_HEAT: 10,
  BANK_CLEAR_MS: 2*3600*1000, UNSTAKE_CD_MS: 6*3600*1000,
  SAFEHOUSE_NW_BPS: 100,
  AMM_LP_BPS: 2500,
  KITCHEN_ONRAMP_BONUS: 0.5,
  PUBLIC_WASH_CAP_DAY: 2600000,
  BANK_TAPER_ABOVE: 10000000, BANK_TAPER_KEEP: 0,
};
export const CASINO = {
  DISTRICT: 'neon',            // the vice district — travel there to play
  MIN_BET: 100, MAX_BET: 250000, DICE_NERVE: 1,
  NUMBERS_MIN: 10, NUMBERS_MAX: 1000, NUMBERS_PAYOUT: 600,
  NUMBERS_NEAR_BAND: 5, NUMBERS_NEAR_MULT: 5,
  JACKPOT_BPS: 50, JACKPOT_WIN_BPS: 5000,
  // ── step two (all founder sign-off levers) ──
  HIGH_LVL: 30, HIGH_MAX: 2000000, HIGH_FEED: 250000,
  PVP_RAKE_BPS: 500,
  FIGHT_MAX: 5000, FIGHT_FAV_P: 0.65, FIGHT_FAV_PAYS: 1.45, FIGHT_DOG_PAYS: 2.6, FIGHT_FIX_COST: 50000,
  FIGHT_BET_MIN_LVL: 5,   // SIGN-OFF (2.5): an anti-alt floor on fight bets — raises a fix-Sybil ring's cost per disposable alt (the npcHit rookie-floor / WANTED_MIN_LVL precedent)
  RAKEBACK_BPS: 100,
  // ── step three: the TABLE GAMES (all founder sign-off levers) ──
  BJ_PAYS_BPS: 15000,          // a natural (2-card 21) pays 3:2
  BJ_DEALER_MIN: 17, BJ_HIT_SOFT_17: true,
  BJ_NERVE: 1,                 // a hand costs a nerve at deal (Madame T1 comps it, like dice)
  POKER_MIN: 100,
  TOURNEY: { BUYIN: 5000, REGISTER_MS: 86400000, MIN_ENTRANTS: 2, RAKE_BPS: 500, PAYOUTS: [0.5, 0.3, 0.2] },
  RING: { BLINDS: [100, 1000, 10000], SEATS: 6, BUYIN_MIN_BB: 20, BUYIN_MAX_BB: 200,
    RAKE_BPS: 300, RAKE_CAP_BB: 10, TURN_MS: 90 * 1000, IDLE_MS: 30 * 60 * 1000, MIN_LVL: 3 },
  BRACKET: { HEAT_SIZE: 6, ADVANCE: 2, ROUND_MS: 10 * 60 * 1000 },
  // ── THE TRACK: the dogs & the ponies (all founder sign-off levers) ──
  TRACK: { MIN_BET: 50, MAX_BET: 10000, FIELD: 6, EDGE: 0.15, MAX_ODDS: 25, PLAYER_SLOTS: 2, ENTRY_FEE: 5000 },
  FUTURITY: { NOMINATE_FEE: 5000, FIELD_MAX: 8, MIN_RUNNERS: 3, REGISTER_MS: 30 * 60 * 1000,
    MIN_BET: 100, MAX_BET: 25000, RAKE_BPS: 500, VARIANCE: 22 },
};
export const numbersDrawOf = (day = dayOf()) => Math.floor(hash01(`numbers:${day}:${MARKET_SEED}`) * 1000);
export const btkOf=(lvl=1,m=5,vm=1)=>Math.round((250+lvl*80+m*12)*vm);
export const levelOf=(respect: DomainValue)=>Math.floor(Math.sqrt(Math.max(0,respect)/PACING.LEVEL_DIVISOR))+1;
export const trimOf=(id: DomainValue)=>TRIMS.find((t: DomainValue)=>t.id===id)||TRIMS[1];
export const carOf=(id: DomainValue)=>CARS.find((c: DomainValue)=>c.id===id);
export const drugOf=(id: DomainValue)=>DRUGS.find((d: DomainValue)=>d.id===id);
export const kitchenOf=(id: DomainValue)=>KITCHENS.find((k: DomainValue)=>k.id===id);
export const assetOf=(id: DomainValue)=>ASSETS.find((a: DomainValue)=>a.id===id);
export const gearOf=(id: DomainValue)=>MARKET.find((m: DomainValue)=>m.id===id);
export const tradeRankIdx=(rep: DomainValue)=>{let i=0;TRADE_RANKS.forEach((r: DomainValue,j: DomainValue)=>{if((rep||0)>=r.at)i=j;});return i;};
export const rankIdxOf=(lvl: DomainValue)=>{let i=0;RANKS.forEach((r: DomainValue,j: DomainValue)=>{if(lvl>=r.lvl)i=j;});return i;};
export const cityEventOf=(day: DomainValue)=>CITY_EVENTS[((day%CITY_EVENTS.length)+CITY_EVENTS.length)%CITY_EVENTS.length];
export const dayOf=(t=Date.now())=>Math.floor(t/86400000);

export const art = (name: DomainValue, a = 'the') => (/^the\s/i.test(String(name ?? '')) ? String(name ?? '') : `${a} ${String(name ?? '')}`);

export const districtName = (id: DomainValue) => DISTRICTS.find((d: DomainValue) => d.id === id)?.name || String(id ?? '');

export const usd = (n: DomainValue) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '$' + String(n);
  if (v !== 0 && Math.abs(v) < 0.01) return '$' + Number(v.toPrecision(2)).toString();
  return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 2 });
};

// ── THE COOLDOWN REMAINDER ──────────────────────────────────────────────────
export const coolLeft = (until: DomainValue, now = Date.now()) => {
  const t = until instanceof Date ? until.getTime() : typeof until === 'number' ? until : Date.parse(until);
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - now) / 1000)) : 0;
};
export const coolWait = (seconds: DomainValue) => {
  const s = Math.max(0, Math.ceil(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.ceil(s / 60)}m`;
  if (s < 86400) { const totalM = Math.round(s / 60), h = Math.floor(totalM / 60), m = totalM % 60; return m ? `${h}h ${m}m` : `${h}h`; }
  const totalH = Math.round(s / 3600), d = Math.floor(totalH / 24), h = totalH % 24;
  return h ? `${d}d ${h}h` : `${d}d`;
};

// ── §7.11 deterministic markets — FNV-1a hash, ported byte-for-byte from v24 ──
export const MARKET_SEED = process.env.MARKET_SEED || 'omerta-server-seed';
export const hash01=(s: DomainValue)=>{let h=2166136261;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}return ((h>>>0)%1000)/1000;};
export const priceBlock=(t=Date.now())=>Math.floor(t/(4*3600*1000));
export const goodPriceOf=(goodId: DomainValue,districtId: DomainValue,blk=priceBlock())=>{const g=GOODS.find((x: DomainValue)=>x.id===goodId);if(!g)return 0;const shock=regionShockOf(districtId,Math.floor(blk/6));return Math.max(10,Math.round(g.base*(0.6+hash01(goodId+':'+districtId+':'+blk+':'+MARKET_SEED))*shock));};
export const GOODS_MIN_LVL: DomainValue = {
  gin: 1, coffee: 1, cigars: 1, nylons: 1,
  shine: 5, penicillin: 10, silk: 15, watches: 20, ice: 25, bearer: 30,
};
export const goodMinLevelOf = (id: DomainValue) => GOODS_MIN_LVL[id] || 1;
export const demandOf=(drugId: DomainValue,districtId: DomainValue,blk=priceBlock())=>0.7+hash01(drugId+'@'+districtId+':'+blk+':'+MARKET_SEED)*0.8;
export const makingsPriceOf=(drugId: DomainValue,blk=priceBlock())=>Math.max(5,Math.round((drugOf(drugId)?.mk||0)*(0.75+hash01('mk:'+drugId+':'+blk+':'+MARKET_SEED)*0.5)));

// ── car value & melt yield (operate on a DB car row: {model_id, trim_id, dmg}) ──
export const carVal=(modelId: DomainValue,trimId: DomainValue)=>Math.floor((carOf(modelId)?.val||0)*trimOf(trimId).val);
export const carMelt=(modelId: DomainValue,trimId: DomainValue,dmg=0)=>Math.max(5,Math.round((carOf(modelId)?.melt||0)*trimOf(trimId).melt*(1-(dmg||0)/150)));
export const rollByWeight=(rows: DomainValue)=>{const total=rows.reduce((a: DomainValue,r: DomainValue)=>a+r.w,0);let r=Math.random()*total;for(const row of rows){r-=row.w;if(r<=0)return row;}return rows[rows.length-1];};
export const rollCar=()=>rollByWeight(CARS);
export const rollTrim=()=>rollByWeight(TRIMS);

// ── asset & gear aggregates (take arrays of owned ids) ──
export const assetIncome=(ids: DomainValue=[])=>ids.reduce((a: DomainValue,id: DomainValue)=>a+(assetOf(id)?.income||0),0);
export const assetEnergyCap=(ids: DomainValue=[])=>ids.reduce((a: DomainValue,id: DomainValue)=>a+(assetOf(id)?.energyCap||0),0);
export const assetStat=(ids: DomainValue=[],st: DomainValue)=>ids.reduce((a: DomainValue,id: DomainValue)=>{const it: DomainValue=assetOf(id);return a+(it?.stat===st?it.boost:0);},0);
export const assetsValue=(ids: DomainValue=[])=>ids.reduce((a: DomainValue,id: DomainValue)=>a+(assetOf(id)?.price||0),0);
export const gearStat=(ids: DomainValue=[],st: DomainValue)=>ids.reduce((a: DomainValue,id: DomainValue)=>{const g: DomainValue=gearOf(id);return a+(g?.stat===st?g.boost:0);},0);
export const activeGearOf = (ownedIds: DomainValue = [], rawLoadout: DomainValue = null, maxSlots = 3): string[] => {
  const owned = Array.isArray(ownedIds) ? ownedIds.map(String) : [];
  if (!owned.length) return [];
  const ownedSet = new Set(owned);
  if (rawLoadout != null) {
    let parsed: DomainValue = null;
    if (Array.isArray(rawLoadout)) parsed = rawLoadout;
    else if (typeof rawLoadout === 'string' && rawLoadout.trim().startsWith('[')) {
      try { parsed = JSON.parse(rawLoadout); } catch { parsed = null; }
    }
    if (Array.isArray(parsed)) {
      const out: string[] = [];
      for (const raw of parsed) {
        const id = String(raw || '');
        if (ownedSet.has(id) && !out.includes(id)) out.push(id);
        if (out.length >= maxSlots) break;
      }
      return out;
    }
  }
  return [...new Set(owned)]
    .sort((a, b) => Number(gearOf(b)?.boost || 0) - Number(gearOf(a)?.boost || 0) || a.localeCompare(b))
    .slice(0, maxSlots);
};
export const gunConcealOf = (gunId: DomainValue): number | null => {
  if (!gunId) return null;
  const g = GUNS.find((x: DomainValue) => x.id === gunId);
  return g && Number.isFinite(Number(g.cc)) ? Number(g.cc) : null;
};
export const cargoCapacity=(ids: DomainValue=[])=>10+ids.reduce((a: DomainValue,id: DomainValue)=>a+(assetOf(id)?.cargo||0),0);
export const effStat=(base: DomainValue,st: DomainValue,assetIds: DomainValue=[],gearIds: DomainValue=[])=>base+gearStat(activeGearOf(gearIds, null, 3),st)+assetStat(assetIds,st);

export function rollStats(rng = Math.random) {
  const min = CONSTANTS.CREATE_STAT_MIN;
  const stats: DomainValue = { muscle: min, cunning: min, speed: min };
  const keys = ['muscle', 'cunning', 'speed'];
  let surplus = CONSTANTS.CREATE_STAT_TOTAL - min * keys.length;
  while (surplus-- > 0) stats[keys[Math.floor(rng() * keys.length)]] += 1;
  return stats;
}

export const WALLET_FORGE: DomainValue = {
  FREE_LVL: 5,            // at/below this level the forge is free; above it, it costs a reroll credit
  BONUS_MAX: 3,           // hard ceiling on bonus points — vs the 15-point base budget (+20% max)
  BUDGET_MAX: 3,          // hard ceiling on the budget perk — extra WHOLE-budget points a deep
  AGE_TIERS_DAYS: [365, 1095],   // wallet age bands: 1y, 3y → ageTier 0/1/2
  VELOCITY_TIERS: [20, 200, 1000], // lifetime tx-count bands → velTier 0/1/2/3
  AFFINITY_XP_PER_BAND: 40, // the affinity discipline's head-start XP per history band (founder-
  ARCHETYPES: {
    wheelman: { name: 'The Wheelman',    muscle: 3, cunning: 4, speed: 8, boost: 'speed',   affinity: 'handling' },
    courier:  { name: 'The Night Courier', muscle: 3, cunning: 5, speed: 7, boost: 'speed', affinity: 'stamina' },
    redline:  { name: 'The Redline Man', muscle: 4, cunning: 3, speed: 8, boost: 'speed',   affinity: 'vigilance' },
    patient:  { name: 'The Patient Man', muscle: 3, cunning: 9, speed: 3, boost: 'cunning', affinity: 'composure' },
    chessman: { name: 'The Chess Player', muscle: 4, cunning: 8, speed: 3, boost: 'cunning', affinity: 'poise' },
    graybeard:{ name: 'The Graybeard',   muscle: 3, cunning: 8, speed: 4, boost: 'cunning', affinity: 'presence' },
    workhorse:{ name: 'The Workhorse',   muscle: 8, cunning: 4, speed: 3, boost: 'muscle',  affinity: 'stamina' },
    dockboss: { name: 'The Dock Boss',   muscle: 7, cunning: 4, speed: 4, boost: 'muscle',  affinity: 'vigilance' },
    ironhand: { name: 'The Iron Hand',   muscle: 7, cunning: 5, speed: 3, boost: 'muscle',  affinity: 'conditioning' },
    fixer:    { name: 'The Fixer',       muscle: 4, cunning: 7, speed: 4, boost: 'cunning', affinity: 'presence' },
    sharp:    { name: 'The Card Sharp',  muscle: 4, cunning: 6, speed: 5, boost: 'cunning', affinity: 'poise' },
    runner:   { name: 'The Runner',      muscle: 5, cunning: 4, speed: 6, boost: 'speed',   affinity: 'handling' },
  },
};
export const FORGE_FAMILIES = {
  wheelman: ['wheelman', 'courier', 'redline'],
  patient:  ['patient', 'chessman', 'graybeard'],
  workhorse:['workhorse', 'dockboss', 'ironhand'],
  fixer:    ['fixer', 'sharp', 'runner'],
};
{ // load guard: every archetype's shape must sum to the SAME budget every random roll gets —
  for (const [k, a] of Object.entries(WALLET_FORGE.ARCHETYPES as DomainRow)) {
    if (a.muscle + a.cunning + a.speed !== CONSTANTS.CREATE_STAT_TOTAL)
      throw new Error(`WALLET_FORGE.${k}: shape sums ${a.muscle + a.cunning + a.speed}, budget is ${CONSTANTS.CREATE_STAT_TOTAL}`);
    if (!['muscle', 'cunning', 'speed'].includes(a.boost))
      throw new Error(`WALLET_FORGE.${k}: bad boost stat ${a.boost}`);
  }
}
export function walletBands(features: DomainValue) {
  const F = WALLET_FORGE;
  const age = Number(features?.ageDays || 0), tx = Number(features?.txCount || 0);
  let ageTier = 0;
  for (const d of F.AGE_TIERS_DAYS) if (age >= d) ageTier++;
  let velTier = 0;
  for (const n of F.VELOCITY_TIERS) if (tx >= n) velTier++;
  return { ageTier, velTier };
}
export function forgeShape({ ageTier, velTier }: DomainValue) {
  if (velTier >= 3) return 'wheelman';
  if (ageTier >= 2 && velTier <= 1) return 'patient';
  if (velTier >= 2) return 'workhorse';
  if (velTier >= 1 || ageTier >= 1) return 'fixer';
  return null;
}
export const forgeBonus = ({ ageTier, velTier }: DomainValue) =>
  Math.min(WALLET_FORGE.BONUS_MAX, ageTier + (velTier >= 2 ? 1 : 0));
export const forgeBudgetExtra = ({ ageTier, velTier }: DomainValue) =>
  Math.max(0, Math.min(WALLET_FORGE.BUDGET_MAX, ageTier + velTier - 1));
const fnv32 = (s: DomainValue) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
};
export function forgeArchetype(tiers: DomainValue, wallet = '') {
  const fam = forgeShape(tiers);
  if (!fam) return null;
  const c = FORGE_FAMILIES[fam];
  return c[fnv32(String(wallet).toLowerCase()) % c.length];
}

// ── M3 helpers (§7.6–7.9, §5.5) ──
export const gunObjOf=(id: DomainValue)=>GUNS.find((g: DomainValue)=>g.id===id)||null;
export const vestMultOf=(id: DomainValue)=>VESTS.find((v: DomainValue)=>v.id===id)?.mult||1;
export const fleetValue=(cars: DomainValue=[])=>cars.reduce((a: DomainValue,c: DomainValue)=>a+Math.floor(carVal(c.model_id,c.trim_id)*(1-(c.dmg||0)/100)),0);
export const gangLevelOf=(treasury: DomainValue)=>Math.min(5,Math.floor(Number(treasury||0)/50000));
export const roleMultOf=(role: DomainValue)=>role==='boss'||role==='underboss'?1.10:role==='capo'?1.05:1;
export const weekOf=(day=dayOf())=>Math.floor(day/7);
export const familyTaskOf=(wk=weekOf())=>ALL_FAMILY_TASKS[((wk%ALL_FAMILY_TASKS.length)+ALL_FAMILY_TASKS.length)%ALL_FAMILY_TASKS.length];
// ── M4 helpers (§7.10, §5.1, §7.13) ──
export const gunsValue=(ids: DomainValue=[])=>ids.reduce((a: DomainValue,id: DomainValue)=>a+(GUNS.find((g: DomainValue)=>g.id===id)?.cash||0),0);
export const racketsValue=(ids: DomainValue=[])=>ids.reduce((a: DomainValue,id: DomainValue)=>a+(RACKETS.find((r: DomainValue)=>r.id===id)?.cost||0),0);
export const dailyJobsOf=(day=dayOf())=>[0,1,2].map((i: number)=>BASE_DAILY_POOL[(day+i*2)%BASE_DAILY_POOL.length]);
export function dailyJobsFor(
  day = dayOf(),
  { lvl = 1, gangId = null, hasLab = false, accountId = '' }: { lvl?: number; gangId?: string | null; hasLab?: boolean; accountId?: string | null } = {},
) {
  const level = Math.max(1, Number(lvl) || 1);
  const eligible = ALL_DAILY_POOL.filter((j) => {
    if (j.pool === false) return false;
    if (level < Number(j.minLvl || 1)) return false;
    if (j.needs === 'gang' && !gangId) return false;
    if (j.needs === 'lab' && !hasLab) return false;
    return true;
  });
  const picked: DailyContractDef[] = [];
  const usedKinds = new Set<string>();
  const usedIds = new Set<string>();
  for (const tier of ['easy', 'medium', 'stretch'] as const) {
    const tierPool = eligible.filter((j) => j.tier === tier && !usedIds.has(j.id));
    const distinctKind = tierPool.filter((j) => !usedKinds.has(j.k));
    const candidates = distinctKind.length ? distinctKind : (tierPool.length ? tierPool : eligible.filter((j) => !usedIds.has(j.id)));
    if (!candidates.length) continue;
    const h = hash01(`daily:${day}:${tier}:${accountId || ''}:${MARKET_SEED}`);
    const idx = Math.floor(h * candidates.length) % candidates.length;
    const job = candidates[idx];
    picked.push(job);
    usedIds.add(job.id);
    usedKinds.add(job.k);
  }
  return picked.length === 3 ? picked : dailyJobsOf(day);
}
export function resolveDailyBoard(boardRaw: unknown, day = dayOf(), ctx: { lvl?: number; gangId?: string | null; hasLab?: boolean; accountId?: string | null } = {}) {
  if (boardRaw) {
    try {
      const ids = Array.isArray(boardRaw) ? boardRaw : JSON.parse(String(boardRaw));
      if (Array.isArray(ids) && ids.length > 0) {
        const jobs = ids
          .map((id: unknown) => ALL_DAILY_POOL.find((j) => j.id === String(id)))
          .filter((j): j is DailyContractDef => Boolean(j));
        if (jobs.length === ids.length) return jobs;
      }
    } catch { /* fall through */ }
  }
  return dailyJobsFor(day, ctx);
}
export const DAILY_GUIDANCE: Readonly<Record<string, { how: string; tab: string }>> = Object.freeze({
  crime:     { how: 'Pull jobs right here on the Streets — only CLEAN (successful) ones count.', tab: 'streets' },
  gta:       { how: 'Boost a car in The Garage.', tab: 'garage' },
  train:     { how: 'Gym sessions — the Train drawer below. Any stat counts.', tab: 'streets' },
  jump:      { how: 'Jump a player: Wet Work → The Streets roster → jump. A win counts.', tab: 'pvp' },
  dice:      { how: 'Win back-room dice at the Den — fade a player taking bets (or list your own limit and let them come to you).', tab: 'den' },
  tribute:   { how: 'Pay cash tribute to your family (The Family → tribute). You need a family first.', tab: 'family' },
  craft:     { how: 'Craft an item at the Workshop — The Garage.', tab: 'garage' },
  trade:     { how: 'Buy a lot on the cb/ammo Exchange (The Garage → the armory / Exchange).', tab: 'garage' },
  goods:     { how: 'Buy or sell trade goods — the Trade Goods drawer below.', tab: 'streets' },
  melt:      { how: 'Melt a car down for parts in The Garage.', tab: 'garage' },
  cook:      { how: 'Cook a batch at the Kitchen.', tab: 'kitchen' },
  deal:      { how: 'Deal product on the corner at the Kitchen.', tab: 'kitchen' },
  heist:     { how: 'Pull the Daily Score (the card right here — the solo Score is what counts).', tab: 'streets' },
  bust:      { how: 'Spring ANYONE from lockup — Wet Work → The Streets roster: anyone with a LOCKUP chip shows a "bust them out" button. A success frees them and pays you; best odds near the end of a stretch.', tab: 'pvp' },
  boxing:    { how: 'Win an exhibition or PvP bout at The Fights.', tab: 'boxing' },
  race:      { how: 'Run circuit or PvP street races in Street Races.', tab: 'races' },
  stable:    { how: 'Enter a greyhound or racehorse in a meet or match at The Stable.', tab: 'stable' },
  speakeasy: { how: 'Buy a round or play the back-room table at The Speakeasy.', tab: 'speakeasy' },
  duel:      { how: 'Fight a ranked duel on Wet Work → Dueling Circuit.', tab: 'pvp' },
  convoy:    { how: 'Dispatch and collect a bulk freight convoy in Big Scores → Convoys.', tab: 'scores' },
  port:      { how: 'Complete an offshore contraband run at The Port.', tab: 'port' },
  loan:      { how: 'Post, fund, or settle a marker at The Shylock.', tab: 'loans' },
  business:  { how: 'Collect accrued take from your legit fronts in The Empire.', tab: 'empire' },
  territory: { how: 'Run a family territory op, raid, or collection in The Family.', tab: 'family' },
  worldraid: { how: 'Launch a solo or co-op cartel raid in Command Center.', tab: 'world' },
  clue:      { how: 'Follow and dig your active clue scroll on Streets.', tab: 'streets' },
});
export const dailyGuidanceFor = (job: { k?: string } | null | undefined) => (job?.k && Object.prototype.hasOwnProperty.call(DAILY_GUIDANCE, job.k) ? DAILY_GUIDANCE[job.k] : null);
export const dailyBlockedFor = (job: { k?: string; needs?: string | null } | null | undefined, { gangId }: { gangId?: string | null } = {}) => {
  if (gangId) return null;
  if (job?.k === 'tribute') return 'you need a family to pay tribute';
  if (job?.needs === 'gang' || job?.k === 'territory') return 'you need a family for territory operations';
  return null;
};
export const dailyLiveFor = (claimedIds: DomainValue = [], ctx: DomainValue = {}, day = dayOf(), boardJobs?: DomainValue[]) => {
  const jobs = Array.isArray(boardJobs) && boardJobs.length
    ? boardJobs
    : (ctx && ('board' in ctx || 'lvl' in ctx || 'hasLab' in ctx || 'accountId' in ctx)
      ? resolveDailyBoard(ctx.board, day, ctx)
      : dailyJobsOf(day));
  return jobs.filter((j: DomainValue) => !claimedIds.includes(j.id) && !dailyBlockedFor(j, ctx));
};
export function referralXpBonus(recruitLevels: DomainValue = []) {
  const { STEP_LEVELS, PER_STEP, MAX_BONUS } = M4.REF_XP;
  let bonus = 0;
  for (const lvl of recruitLevels) {
    const steps = Math.floor(Math.max(0, Number(lvl) || 0) / STEP_LEVELS);
    bonus += steps * PER_STEP;
  }
  return Math.min(MAX_BONUS, Math.round(bonus * 1e6) / 1e6);
}

export const M4: DomainValue = {
  CREW_MAX: 5, CREW_COST_STEP: 50000,          // $50k × (crew+1)
  DEAL_PLAYS: {
    careful:  { id: 'careful',  name: 'Work the Regulars', heatMult: 0.5, nerveMult: 2.0, repMult: 1.10 },
    standard: { id: 'standard', name: 'Hit the Corner',    heatMult: 1.0, nerveMult: 1.0, repMult: 1.00 },
    flood:    { id: 'flood',    name: 'Move Weight',       heatMult: 2.0, nerveMult: 0.5, repMult: 0.90 },
  },
  CREW_WAGE_PER_HR: 1200, CREW_WAGE_CAP_MS: 2*24*3600*1000, CREW_WAGE_COLD_MS: 2*24*3600*1000,
  LAYLOW_CASH: 5000, LAYLOW_ENERGY: 25, LAYLOW_COOL: 25,
  CLEANPAPERS_OMR: 60,
  HEIST_CD_MS: 8*3600*1000,
  BATCH_CRATE_UNITS: 20,                        // 1 📦 per 20 units cooked
  DEAL_ENERGY: 4,
  DAILY_ALL_OMR: 3,                           // all-three bonus from the event fund
  EVENT_FUND_TARGET_OMR: 300,                 // target working float in street_tax.fund
  REF_RECRUITER_CASH: 10000, REF_RECRUIT_CASH: 5000,
  REF_LEGACY_RECRUIT_OMR: 1,
  REF_GATES: { level: 8, jobs: 40, checkins: 3, netWorth: 25000 },
  // ── THE CREW BONUS (founder-directed 2026-07-31) ───────────────────────────────────────────────
  REF_XP: {
    STEP_LEVELS: 5,   // a recruit's level is counted in whole steps of this
    PER_STEP: 0.05,   // …and each step is worth this much of a multiplier
    MAX_BONUS: 1.0,   // hard ceiling on the SUM across every recruit (+100% at most, i.e. x2)
  },
  REF_SPARK: { level: 3, jobs: 10, recruiterCash: 2500, recruitCash: 1500 },
  REF_CLAIM_WINDOW_MS: 72 * 3600e3,
  REF_TIER2_CASH: 5000,
  REF_PUSH_MAX_MULT: 5, REF_PUSH_MAX_HOURS: 336,
};
export const crewWageOwed = (ch: CharacterRecord, now = Date.now()) => {
  const crew = Number(ch.crew || 0);
  if (crew <= 0 || !ch.crew_paid_at) return 0; // active nut only while crew > 0 (deferred tab lives in crewRehireDebt)
  const banked = Math.max(0, Math.floor(Number(ch.crew_wage_debt || 0)));
  const elapsed = Math.min(now - new Date(ch.crew_paid_at).getTime(), M4.CREW_WAGE_CAP_MS);
  return banked + Math.floor(crew * M4.CREW_WAGE_PER_HR * Math.max(0, elapsed) / 3600000);
};
export const crewRehireDebt = (ch: CharacterRecord, now = Date.now()) => {
  const banked = Math.max(0, Math.floor(Number(ch.crew_wage_debt || 0)));
  if (Number(ch.crew || 0) !== 0) return 0;
  if (!ch.crew_paid_at) return banked;
  const elapsed = Math.min(now - new Date(ch.crew_paid_at).getTime(), M4.CREW_WAGE_CAP_MS);
  return Math.max(banked, Math.floor(M4.CREW_WAGE_PER_HR * Math.max(0, elapsed) / 3600000));
};
export const crewCold = (ch: CharacterRecord, now = Date.now()) => {
  if (Number(ch.crew || 0) <= 0) return false;
  const paidAt = ch.crew_paid_at ? new Date(ch.crew_paid_at).getTime() : Number.NaN;
  return !Number.isFinite(paidAt) || now - paidAt >= M4.CREW_WAGE_COLD_MS;
};

// ═══ THE KITCHEN → Tier 4 (omerta-tier2-deepening-design.md) ═══
export const KITCHEN: DomainValue = {
  MODULES: {
    purity:  { name: 'Purity Rig',     step: 0.03, desc: 'Cleaner product — +3% cook quality per level.' },
    yield:   { name: 'Yield Manifold', step: 0.15, desc: 'Bigger batches — +15% cook cap per level.' },
    stealth: { name: 'Ghost Vents',    step: 0.14, desc: 'Quieter cook — −14% offline raid odds per level.' },
  },
  MODULE_MAX: 5,
  MODULE_BASE_CASH: 60000,   // cash = BASE_CASH × (curLevel+1) × (labIdx+1)
  MODULE_OMR_FROM: 3,        // module levels whose RESULT ≥ this also burn $OMR
  MODULE_OMR_STEP: 24,        // omr = (resultLevel − MODULE_OMR_FROM + 1) × MODULE_OMR_STEP
  CUT_COST: 8000, CUT_UNITS: 0.4, CUT_QUALITY: 0.15, CUT_FLOOR: 0.55,
  KINGPIN_RANKS: [
    { at: 0,         name: 'Nobody' },
    { at: 250000,    name: 'Corner Fixture' },
    { at: 2000000,   name: 'Block Captain' },
    { at: 15000000,  name: 'The Connect' },
    { at: 80000000,  name: 'Cartel Boss' },
    { at: 400000000, name: 'The Kingpin of the City' },
  ],
};
export const kingpinRankOf = (moved = 0) => {
  const m = Number(moved) || 0;
  return [...KITCHEN.KINGPIN_RANKS].reverse().find((r: DomainValue) => m >= r.at) || KITCHEN.KINGPIN_RANKS[0];
};

// ═══ THE OPERATION SLOTS — scarce holdings (the strategy package, 2026-08-02) ═══
export const OPERATIONS = {
  SLOTS_BASE: 2,          // your first two operations
  SLOTS_PER_LEVEL: 4,     // one more every 4 levels (the SKILLS.LVL_PER_POINT cadence)
  SLOTS_MAX: 12,          // …to a hard 12 of the 31 available — so ~⅓ of the catalog runs at once
  INCOME_ASSET_CAT: 'Legit Fronts',
  RACKET_RETIRE_BPS: 0,
};
export const opSlotsOf = (lvl: DomainValue, deedSeat = false) =>
  Math.min(OPERATIONS.SLOTS_MAX, OPERATIONS.SLOTS_BASE + Math.floor(Number(lvl || 0) / OPERATIONS.SLOTS_PER_LEVEL)
    + (deedSeat ? DEEDS.PERK_OP_SLOTS : 0));
export const nextOpSlotLevel = (lvl: DomainValue) => {
  const cur = opSlotsOf(lvl);
  if (cur >= OPERATIONS.SLOTS_MAX) return null;
  return (cur - OPERATIONS.SLOTS_BASE + 1) * OPERATIONS.SLOTS_PER_LEVEL;
};

// ═══ ASSETS & RACKETS → Tier 4 (omerta-tier2-deepening-design.md §2) ═══
export const RACKET_EMPIRE = {
  UP_MAX: 5, UP_STEP: 0.12,       // +12% income/level, capped at 5 → +60% on that racket's drip
  UP_COST_MULT: 0.5,             // an upgrade to level L costs racket.cost × UP_COST_MULT × L
  TYCOON_RANKS: [
    { at: 0,          name: 'Hustler' },
    { at: 500000,     name: 'Operator' },
    { at: 5000000,    name: 'Businessman' },
    { at: 40000000,   name: 'Magnate' },
    { at: 250000000,  name: 'Tycoon' },
    { at: 1000000000, name: 'The Invisible Hand' },
  ],
  SETS: [
    { id: 'rackets',  name: 'The Racket King', kind: 'rackets' },
    { id: 'fronts',   name: 'The Legit Baron', kind: 'asset', cat: 'Legit Fronts' },
    { id: 'property', name: 'The Landlord',    kind: 'asset', cat: 'Property' },
    { id: 'wheels',   name: 'The Collector',   kind: 'asset', cat: 'Wheels' },
  ],
};
export const tycoonRankOf = (earned = 0) => {
  const e = Number(earned) || 0;
  return [...RACKET_EMPIRE.TYCOON_RANKS].reverse().find((r: DomainValue) => e >= r.at) || RACKET_EMPIRE.TYCOON_RANKS[0];
};
export const racketUpgradeCost = (racketId: DomainValue, curLevel: DomainValue) => {
  const r = RACKETS.find((x: DomainValue) => x.id === racketId);
  return r ? Math.floor(r.cost * RACKET_EMPIRE.UP_COST_MULT * (curLevel + 1)) : 0;
};
export const racketIncomeLeveled = (racketId: DomainValue, level = 0) => {
  const r = RACKETS.find((x: DomainValue) => x.id === racketId);
  return r ? (r.income || 0) * (1 + Math.max(0, Number(level) || 0) * RACKET_EMPIRE.UP_STEP) : 0;
};
export const empireTitles = (
  rackets: DomainValue = [],
  assets: DomainValue = [],
  collectedRackets: DomainValue = [],
  collectedAssets: DomainValue = [],
) => {
  const ownedRackets = new Set([...(Array.isArray(rackets) ? rackets : []), ...(Array.isArray(collectedRackets) ? collectedRackets : [])]);
  const ownedAssets = new Set([...(Array.isArray(assets) ? assets : []), ...(Array.isArray(collectedAssets) ? collectedAssets : [])]);
  return RACKET_EMPIRE.SETS.filter((set: DomainValue) => {
    if (set.kind === 'rackets') return RACKETS.every((r: DomainValue) => ownedRackets.has(r.id));
    return ASSETS.filter((a: DomainValue) => a.cat === set.cat).every((a: DomainValue) => ownedAssets.has(a.id));
  }).map((set: DomainValue) => set.name);
};
export const labModuleCost = (modId: DomainValue, curLevel: DomainValue, labIdx: DomainValue) => {
  const cash = KITCHEN.MODULE_BASE_CASH * (curLevel + 1) * (Math.max(0, labIdx) + 1);
  const result = curLevel + 1;
  const omr = result >= KITCHEN.MODULE_OMR_FROM ? (result - KITCHEN.MODULE_OMR_FROM + 1) * KITCHEN.MODULE_OMR_STEP : 0;
  return { cash, omr };
};
export const M3: DomainValue = {
  GANG_FOUND_COST: 25000, GANG_FOUND_LEVEL: 5, GANG_MAX_MEMBERS: 20, TRIBUTE_MIN: 100,
  WAR_COST: 10000, WAR_MS: 30*60*1000, WAR_CAMPAIGN_MS: 12*3600*1000, WAR_SPOILS: 0.20,      // §5.5 (30 min skirmish, 12h campaign)
  WAR_COST_BPS: 200,                                          // 2% of the target family's treasury, floored at WAR_COST
  SEIZE_BASE: 30000, SEIZE_OUTBID: 1.5,
  JUMP_ENERGY: 25, JUMP_AMMO: 5, JUMP_MIN_HEALTH: 20, JUMP_HOSP_MS: 3*60*1000, JUMP_STEAL_CAP: 25000,
  JUMP_CD_MS: 2*60*1000, JUMP_REP_MAX_PER_LVL: 5, JUMP_REP_MAX_BASE: 15,
  FIRE_ENERGY: 40, KILL_HOSP_MS: 5*60*1000, CHOP_RATE: 0.40,
  BOUNTY_MIN: 500, BUST_FAIL_JAIL_S: 180,
  BUST_ATTEMPTS_DAY: 5,
  BOUNTY_DEFAULT_TTL_H: 72, BOUNTY_MAX_TTL_H: 168, // contract board: default 3d, max 7d
  DIRECTED_MIN: 10000, DIRECTED_MAX_H: 24,
  TERRITORY_SEIZE_BPS: 5000,
  // ── THE WATCH (the strategy package's TIME WINDOW) ──
  WATCH_WINDOW_H: 4, WATCH_SURPRISE_MULT: 1.5,
  // ── THE SEALED BID (the strategy package's SIMULTANEOUS DECISION) ──
  CONTEST_MS: 30*60*1000, CONTEST_LOSS_BPS: 5000,
  // ── THE ROSTER (the strategy package's SCARCE PEOPLE) ──
  ROSTER_MIN_LEVEL: 5,                 // a made man has to be somebody before he holds a post
  ROSTER_REASSIGN_CD_MS: 6*60*60*1000, // …and you cannot shuffle the SAME man between posts on a whim
  ROSTER_POWER_DIV: 10, ROSTER_POWER_MAX: 8,  // power = min(MAX, floor(stat / DIV)) — the man matters, but bounded
  ROSTER_MULT_FLOOR: 0.7,              // no discount goes below this however good the man is
  ROSTER_ENFORCER_GARRISON: 6000,      // + per power onto what a RIVAL must stake to contest your turf
  ROSTER_CAPO_SCRUTINY_PER: 0.04,      // Bureau scrutiny on your operations grows slower, per power
  ROSTER_STREETBOSS_WAR_PER: 0.03,     // the war chest costs less, per power (the discounted number is ledgered)
  ROSTER_QM_GUARD_DEF: 3,              // + per power onto your family's convoy guards
  ROSTER_BAGMAN_UPKEEP_PER: 0.03,      // the operations pad comes cheaper, per power (discounted number ledgered)
  WEEKLY_STANDING: 15000, WEEKLY_OMR: 30,
  HITMAN_MIN_TARGET_LVL: 5, HITMAN_REP_PER_LVL: 3, HITMAN_DIRECTED_BONUS: 1.5,
  NPC_HIT_HEAT: 25, NPC_HIT_CD_MS: 6 * 3600 * 1000, NPC_MIN_TARGET_LVL: 5,
  NPC_HIT_TARGET_CD_MS: 24 * 3600 * 1000, // D4: per (payer, target) — no repeat-resetting one rival

  NPC_DEF_PER_LVL: 0.005, NPC_MAX_SUCCESS: 0.60, NPC_MIN_SUCCESS: 0.02,
  SAFEHOUSE_COST: 25000, SAFEHOUSE_MS: 4 * 3600 * 1000, FIRE_HEAT: 20, WAR_KILL_POINTS: 3,
  BODYGUARD_MIN_PRICE: 10000, BODYGUARD_MS: 24 * 3600 * 1000, BODYGUARD_HOSP_MS: 20 * 60 * 1000,
  CASH_LOOT_RATE: 0.25,
  OMR_LOOT_IDLE: 0.50, OMR_LOOT_COMMITTED: 0.20,
  LOOT_MIN_LVL: 10,
  GEAR_LOOT_CHANCE: 0.15,
  DEATH_DUTY_RATE: 0.25,
  RETIRE_OMR_DUTY_RATE: 0.10,
  SAFEHOUSE_DAILY_CAP_MS: 12 * 3600 * 1000,
  CONTRACT_AMMO_REBATE: 0.5,
  SACK_ON_KILL: true,
  COACH_FAMILY_BAND_LVL: 8,
  COACH_SOCIAL_BAND_LVLS: 8,
  CRIME_APPROACHES: {
    quiet:    { id: 'quiet',    name: 'Case It',  successMult: 1.12, payMult: 0.89, crateMult: 0.5, makingsMult: 0.5, repMult: 1.0,  heat: 0,  jailMult: 0.8 },
    standard: { id: 'standard', name: 'Standard', successMult: 1.0,  payMult: 1.0,  crateMult: 1.0, makingsMult: 1.0, repMult: 1.0,  heat: 0,  jailMult: 1.0 },
    loud:     { id: 'loud',     name: 'Go Loud',  successMult: 0.82, payMult: 1.22, crateMult: 1.6, makingsMult: 1.5, repMult: 1.15, heat: 6,  jailMult: 1.4 },
  },
  CRIME_LOUD_CASH_PREMIUM: 1.0, // multiplies loud's payMult; >1 makes Go Loud pay a genuine cash premium (a faucet change → sign-off)
  CRIME_STAT: { CUN: 0.008, SPD: 0.004, OFFSET: 0.060 }, // OFFSET=0.060 sets fresh 5/5 build neutral (5×0.008 + 5×0.004 − 0.060 = 0), eliminating the −1.2% day-one penalty
  JUMP_INTENTS: {
    rob:      { id: 'rob',      name: 'Roll Them',      stealMult: 1.35, repMult: 0.6, dmgMult: 0.7, hospMult: 0.7, heat: 0, energyMult: 1.0 },
    standard: { id: 'standard', name: 'Jump Them',      stealMult: 1.0,  repMult: 1.0, dmgMult: 1.0, hospMult: 1.0, heat: 0, energyMult: 1.0 },
    message:  { id: 'message',  name: 'Send a Message', stealMult: 0.4,  repMult: 1.5, dmgMult: 1.4, hospMult: 1.5, heat: 5, energyMult: 1.5 },
  },
  // ── Combat Safety & Rescue (Track A) ──
  ROOKIE_SHIELD_LVL: 5,
  LEVEL_GAP_MAX: 15,
  LEVEL_GAP_HEAT: 15,
  REVENGE_WINDOW_MS: 30 * 60 * 1000,
  REVENGE_WINDOW_MULT: 1.2,
  BLEED_OUT_MS: process.env.BLEED_OUT_MS !== undefined ? Number(process.env.BLEED_OUT_MS) : 90_000,
};

// ── THE ROSTER — the five posts a family can fill (the strategy package's SCARCE PEOPLE) ──
export const ROSTER_POSTS = [
  { id: 'enforcer', name: 'The Enforcer', stat: 'muscle',
    what: 'a rival stakes more to come for your turf' },
  { id: 'capo', name: 'The Caporegime', stat: 'cunning',
    what: 'the Bureau builds its file on your operations more slowly' },
  { id: 'streetboss', name: 'The Streetboss', stat: 'muscle',
    what: 'declaring war costs the treasury less' },
  { id: 'quartermaster', name: 'The Quartermaster', stat: 'speed',
    what: "the family's freight rides with better guns" },
  { id: 'bagman', name: 'The Bagman', stat: 'cunning',
    what: 'the pad on your operations comes cheaper' },
];
export const rosterPostOf: DomainValue = (id: DomainValue) => ROSTER_POSTS.find((p: DomainValue) => p.id === id) || null;
export const rosterPower = (stat: DomainValue) => Math.min(M3.ROSTER_POWER_MAX, Math.floor(Math.max(0, Number(stat) || 0) / M3.ROSTER_POWER_DIV));
export const rosterMult = (power: DomainValue, per: DomainValue) => Math.max(M3.ROSTER_MULT_FLOOR, 1 - Math.max(0, Number(power) || 0) * per);

// ── THE PACING BLOCK (founder-directed 2026-07-24, from live alpha) ────────────────────────────
export const PACING = {
  LEVEL_DIVISOR: 10,

  ENERGY_REGEN_PER_MIN: 3,
  ENERGY_REGEN_RANK_BONUS: 1,   // Runner+ bump
  NERVE_REGEN_PER_MIN: 3,
  NERVE_REGEN_RANK_BONUS: 0.5,  // Capo (L80) rank perk
  NERVE_REGEN_PER_20_LVL: 0.6,  // Progressive +0.6/min per 20 levels (L20..L100) to prevent endgame nerve starvation
  NERVE_REGEN_LVL_BONUS_MAX: 3.0,
  CATHEDRAL_NERVE_BONUS: 0.35,  // +35% nerve regen for Cathedral Hill turf (was 2x)
  CRIME_JAIL_FLOOR_S: 45,       // minimum stint for crimes with c.jail > 0 so busts outlast 30s street CD
  STIM_MAX_DAY: 5,              // rolling-24h cap on energy/nerve consumables
  STREET_ACTION_CD_MS: 30 * 1000,

  MISSION_CD_MS: 2 * 3600 * 1000,
  MISSION_RESPECT_MULT: 0.5,

  LEVEL_UP_REFILL: true,
  LEVEL_UP_REFILL_FULL_MAX_LVL: 15,
  LEVEL_UP_REFILL_FLAT_ENERGY: 25,
  LEVEL_UP_REFILL_FLAT_NERVE: 10,

  LEVEL_UP_REFILL_MAX_DAY: 6,

  TRAIN_ENERGY: 10,
  TRAIN_CD_MS: 3 * 60 * 1000,
};

export function nerveRegenRateOf(lvl: DomainValue) {
  const n = Math.max(1, Math.floor(Number(lvl) || 1));
  const rIdx = rankIdxOf(n);
  const lvlBonus = Math.min(PACING.NERVE_REGEN_LVL_BONUS_MAX, Math.floor(n / 20) * PACING.NERVE_REGEN_PER_20_LVL);
  return PACING.NERVE_REGEN_PER_MIN + lvlBonus + (rIdx >= 6 ? PACING.NERVE_REGEN_RANK_BONUS : 0);
}

export const VANITY = {
  NAME_CHANGE_OMR: 30,   // a new street name (living-name uniqueness still enforced; your referral code follows it)
  TITLE_OMR: 60,        // a custom title — the same display slot mission titles use; clearing it is free
  PLATE_OMR: 12,         // a vanity plate for one car in the garage
  GANG_COLOR_OMR: 60,   // the family crest color (boss only)
  GANG_RENAME_OMR: 150,  // family rename/retag (boss only; founding-rules validation + uniqueness)
  TITLE_MAX: 24, PLATE_MAX: 8,
};
export const M8 = {
  BOARD_ANON_OMR: 18,   // anonymity on a FRESH contract pot (top-ups inherit the pot's flag, never charged)
  INTEL_PEEK_OMR: 30,   // "who wants me dead?" — funder names + shares on every open pot on you
  RESPEC_OMR: 90,      // redistribute muscle/cunning/speed; sum must match, each ≥ RESPEC_STAT_MIN
  RESPEC_STAT_MIN: 5,  // the creation base — respec never drops a stat below the man you started as
  RESPEC_CD_MS: 24 * 3600 * 1000, // D7: opposed rolls are shape-sensitive — no re-shaping between fights
  TRIBUTE_OMR_MIN: 6,  // minimum $OMR tribute into the family reserve
};
export const GANG_SEALS = [
  { tier: 1, id: 'wax',      name: 'Wax Seal',      omr: 50,   cashCost: 5_000_000 },
  { tier: 2, id: 'brass',    name: 'Brass Seal',    omr: 250,  cashCost: 12_000_000 },
  { tier: 3, id: 'silver',   name: 'Silver Seal',   omr: 1200, cashCost: 25_000_000 },
  { tier: 4, id: 'gold',     name: 'Gold Seal',     omr: 3000, cashCost: 60_000_000 },
  { tier: 5, id: 'obsidian', name: 'Obsidian Seal', omr: 9000, cashCost: 150_000_000 },
];
export const sealOf = (tier = 0) => GANG_SEALS.find((s: DomainValue) => s.tier === Number(tier)) || null;
export const VENDETTA = { TTL_MS: 7 * 24 * 3600 * 1000, REP_BONUS: 2,
  TIERS: [{ min: 1, name: 'Vendetta', ttlMult: 1 }, { min: 2, name: 'Blood Feud', ttlMult: 1.5 },
          { min: 4, name: 'War of Extinction', ttlMult: 2 }] };
export const feudTierOf = (kills: DomainValue) =>
  [...VENDETTA.TIERS].reverse().find((t: DomainValue) => Number(kills || 1) >= t.min) || VENDETTA.TIERS[0];
export const LAW: DomainValue = {
  // ── Phase 1 — the investigation meter (heat_exposure) ──
  WATCH: 40,                    // heat above this feeds the case; below it the meter bleeds off
  EXPOSURE_RATE: 0.1,           // exposure gained per (heat − WATCH) per minute above WATCH
  EXPOSURE_DECAY: 0.1,          // exposure bled per minute, always (a spike-and-decay costs little)
  EXPOSURE_EVENT: { crackdown: 1.5, sweep: 1.3, visit: 0.5, opencity: 0.5 }, // crackdown weather scales GAIN (CITY_EVENTS is generated — key on id here, hands off the table)
  WATCHED_AT: 200, INVESTIGATE_AT: 1000, INDICT_AT: 3000, // stage thresholds on the meter
  BRIBE_MIN: 25000, BRIBE_BPS: 2000, BRIBE_WEALTH_BPS: 300, // bribe cost = max(MIN, liquidWealth × (exposure/INDICT_AT) × 3%) — true wealth-scaled cash sink
  BRIBE_CLEAR: 800,                    // exposure knocked down per bribe
  RETAINER_COST: 150000, RETAINER_MS: 3 * 24 * 3600 * 1000, // the lawyer: a time-boxed retainer…
  RETAINER_BUST_MULT: 0.6, RETAINER_FORFEIT_MULT: 0.7,      // …softens the bust P and the seizure
  // ── Phase 2 — the RICO bust + asset forfeiture ──
  BUST_P_MIN: 0.15, BUST_P_MAX: 0.85, BUST_P_PER: 0.0002,   // conviction P = MIN + (exposure − INDICT_AT) × PER
  FORFEIT_RATE: 0.30,          // fraction of pocket+bank seized on conviction (staked $OMR + minted gear are SAFE)
  BUST_JAIL_S: 600,            // lockup on a landed bust
  INDICT_GRACE_MS: 6 * 3600 * 1000, // the worker force-busts an indicted player this long after the indictment (reaches the offline whale)
  ACQUIT_TO: 1000,             // on acquittal the case collapses — exposure resets to this (not re-indicted next tick)
  // ── Phase 3 — the courtroom ──
  PLEA_FORFEIT_RATE: 0.15, PLEA_JAIL_S: 240, // settle: a certain, smaller loss + a short stretch
  JURY_COST_OMR: 120, JURY_BUST_MULT: 0.5,    // buy the jury once → conviction P × this (a $OMR sink — the war chest beats the rap)
  // ── Phase 4 — informants ──
  FLIP_SEED: 1500,             // exposure the rat's testimony adds to the named target
  FLIP_JAIL_S: 120,            // the rat does a short, soft stretch
  WITPRO_MS: 48 * 3600 * 1000, // witness protection: a one-time (per street) untargetable relocation window
  ENVELOPE_OMR: 90,                     // $OMR to keep the envelope current
  ENVELOPE_MS: 7 * 24 * 3600 * 1000,    // how long one payment buys
  ENVELOPE_GAIN_MULT: 0.5,              // exposure gain scaled by this while the envelope is current
  ENVELOPE_BLEED_MULT: 2,               // step two: the meter also BLEEDS this much faster while current
};
export const rapStageOf = (exposure: DomainValue, indictedAt: DomainValue = null) => {
  if (indictedAt) return 'indicted';
  const e = Number(exposure || 0);
  if (e >= LAW.INVESTIGATE_AT) return 'investigation';
  if (e >= LAW.WATCHED_AT) return 'watched';
  return 'clean';
};
export const bribeCostOf = (exposure: DomainValue, liquidWealth: DomainValue = 0) => {
  const e = Math.max(0, Number(exposure || 0));
  const w = Math.max(0, Number(liquidWealth || 0));
  const cappedE = Math.min(e, LAW.INDICT_AT);
  const wealthScaled = Math.floor((w * cappedE * (LAW.BRIBE_WEALTH_BPS || 300)) / (Math.max(1, LAW.INDICT_AT) * 10000));
  const expScaled = Math.floor(e * LAW.BRIBE_BPS / 10000);
  return Math.max(LAW.BRIBE_MIN, wealthScaled, expScaled);
};
export const retainerActive = (ch: CharacterRecord, now = Date.now()) => !!ch.retainer_until && new Date(ch.retainer_until).getTime() > now;
export const witproActive = (ch: DomainValue, now = Date.now()) => !!ch.witpro_until && new Date(ch.witpro_until).getTime() > now;
export const envelopeActive = (ch: CharacterRecord, now = Date.now()) => !!ch.envelope_until && new Date(ch.envelope_until).getTime() > now;
// ── THE FOUNDATION (the family charity) — a tiered institution the boss buys sequentially from the
export const FOUNDATION = {
  TIERS: [
    { tier: 1, name: 'Community Fund', omr: 360,   cashCost: 4_000_000,   bustMult: 0.97, bleedMult: 1.15, blurb: 'A soup kitchen, a little goodwill.' },
    { tier: 2, name: 'Youth League',   omr: 1080,  cashCost: 10_000_000,  bustMult: 0.93, bleedMult: 1.30, blurb: 'Ball fields with the family name on them.' },
    { tier: 3, name: 'City Trust',     omr: 3000,  cashCost: 22_000_000,  bustMult: 0.88, bleedMult: 1.50, blurb: 'Grants, ribbons, a friend on the council.' },
    { tier: 4, name: 'The Institute',  omr: 7200,  cashCost: 50_000_000,  bustMult: 0.82, bleedMult: 1.75, blurb: 'A wing at the hospital. Judges attend the galas.' },
    { tier: 5, name: 'The Legacy',     omr: 18000, cashCost: 120_000_000, bustMult: 0.75, bleedMult: 2.00, blurb: 'Pillars of the community. The DA takes the call.' },
  ],
};
export const foundationOf = (tier: DomainValue) => FOUNDATION.TIERS.find((t: DomainValue) => t.tier === Number(tier)) || null;
export const foundationBustMult = (tier: DomainValue) => foundationOf(tier)?.bustMult ?? 1;
export const foundationBleedMult = (tier: DomainValue) => foundationOf(tier)?.bleedMult ?? 1;
export const bustProbOf = (ch: CharacterRecord, now = Date.now(), foundationTier = 0) => {
  let p = LAW.BUST_P_MIN + Math.max(0, Number(ch.heat_exposure || 0) - LAW.INDICT_AT) * LAW.BUST_P_PER;
  if (retainerActive(ch)) p *= LAW.RETAINER_BUST_MULT;
  if (ch.jury_bought) p *= LAW.JURY_BUST_MULT;
  if (foundationTier) p *= foundationBustMult(foundationTier); // THE FOUNDATION: the family charity softens the trial
  if (cityHourOf(now).patrol) p *= LIVING.PATROL_BUST_MULT; // THE LIVING WORLD P4: the Bureau works business hours
  return Math.min(LAW.BUST_P_MAX, Math.max(LAW.BUST_P_MIN * LAW.RETAINER_BUST_MULT * LAW.JURY_BUST_MULT, p));
};

// ═══════════════════ THE LIVING WORLD (design omerta-living-world-design.md) ═══════════════════
export const LIVING = {
  FORECAST_DAYS: 7,          // the city board publishes a week ahead (cityEventOf is a pure fn of the day)
  LAW_TRACK_OFFSET: 8,       // the second "law" event track is cityEventOf(day + this) — a distinct daily draw
  REGION_SHOCK_LO: 0.9, REGION_SHOCK_HI: 1.1,
  PATROL_HOURS: [13, 22], PATROL_BUST_MULT: 1.15, NIGHT_RAID_MULT: 0.9,
};
export const cityHourOf = (t = Date.now()) => {
  const h = new Date(t).getUTCHours();
  const patrol = h >= LIVING.PATROL_HOURS[0] && h < LIVING.PATROL_HOURS[1];
  return { hour: h, patrol, phase: patrol ? 'day' : 'night' };
};
export const cityLawEventOf = (day = dayOf()) => cityEventOf(day + LIVING.LAW_TRACK_OFFSET);
export const regionShockOf = (districtId: DomainValue, day = dayOf()) =>
  LIVING.REGION_SHOCK_LO + hash01('region:' + districtId + ':' + day + ':' + MARKET_SEED) * (LIVING.REGION_SHOCK_HI - LIVING.REGION_SHOCK_LO);
export const cityForecast = (day = dayOf()) => Array.from({ length: LIVING.FORECAST_DAYS }, (_: DomainValue, i: DomainValue) => ({
  day: day + i, city: cityEventOf(day + i).id, law: cityLawEventOf(day + i).id,
  uprising: cartelUprisingOf(day + i)?.id || null })); // step six: the cartel uprising is forecast-able

export const WORLD_NPCS = [
  { id: 'dockrats', name: 'The Dock Rats',      minLvl: 4,  max: 150000,   regenPerHr: 5000,   base: 0.60, def: 20,  routBonus: 5000 },
  { id: 'zappa',    name: 'The Zappa Crew',     minLvl: 8,  max: 400000,   regenPerHr: 12000,  base: 0.55, def: 40,  routBonus: 15000 },
  { id: 'kryl',     name: 'The Kryl Syndicate', minLvl: 20, max: 1500000,  regenPerHr: 40000,  base: 0.45, def: 90,  routBonus: 60000,  coop: true },
  { id: 'moreau',   name: 'The Moreau Cartel',  minLvl: 40, max: 5000000,  regenPerHr: 90000,  base: 0.35, def: 150, routBonus: 200000, coop: true },
  { id: 'volkov',   name: 'The Volkov Bratva',  minLvl: 55, max: 12000000, regenPerHr: 180000, base: 0.30, def: 220, routBonus: 500000, coop: true },
];
export const worldNpcOf = (id: DomainValue) => WORLD_NPCS.find((n: DomainValue) => n.id === id) || null;

export const FAMILY_WAR = {
  POOL_MAX: 120000,               // an NPC family's loot reservoir at full strength (< Dock Rats 150k)
  POOL_REGEN_HR: 4000,            // lazy regen toward POOL_MAX (the world regenPerHr twin)
  RAID_BPS: 500,                  // a landed raid loots 5% of the current pool (the GRAB_BPS twin)…
  RAID_MAX: 20000,                // …capped
  RAID_MIN_LVL: 8,                // a made man's op (the world/heist floor)
  RAID_ENERGY: 18, RAID_AMMO: 8, RAID_HEAT: 8,
  RAID_CD_MS: 4 * 3600 * 1000,    // per-ATTACKER cooldown (characters.family_raid_at) — bounds farming across all families
  BASE_P: 0.55,                   // base raid success…
  DEF_MAX: 60, DEF_SCALE: 300,    // …def scales with the pool fraction (a full family defends harder + pays more); p = clamp(BASE_P + (power − def)/DEF_SCALE, MIN_P, MAX_P)
  MIN_P: 0.1, MAX_P: 0.9,
  COUNTER_P: 0.35,                // THE DEFENCE (immediate): chance the family's guns catch the raider AT THE SCENE on a landed raid
  COUNTER_HOSP_MS: 30 * 60 * 1000,
  AGGRO_DELAY_MS: 45 * 60 * 1000, // they come for you ~45 min after the raid…
  RETAL_P: 0.5,                   // …and find you half the time (a clean miss if you were hiding, or you dodged)
  RETAL_HOSP_MS: 30 * 60 * 1000,
  ROUT_FLOOR_BPS: 1000,           // routed when war_pool drops below 10% of POOL_MAX
  TRIBUTE_BPS: 200,               // tribute/hr = POOL_REGEN_HR × this/10000 (2% — a small vassal cut, the world FRONTIER twin)
  TRIBUTE_CAP_MS: 24 * 3600 * 1000,
  FAIL_HOSP_MS: 30 * 60 * 1000,   // a repelled raid hospitalizes the raider (the world FAIL_HOSP_MS twin)
  RANKS: [
    [0, 'Unblooded'], [25000, 'Button Man'], [150000, 'Warmaker'],
    [500000, 'Family Killer'], [2000000, 'The Exterminator'],
  ],
  WAR: {
    COST: 25000,                  // the declaration war-chest sink from the treasury (a real commitment; the WAR_COST twin)
    MS: 24 * 3600 * 1000,         // the campaign window (test-only override NPC_WAR_MS)
    RAID_POINTS: 1,               // score per landed raid on the family you're at war with
    WIN_SCORE: 5,                 // land this many raids inside the window to WIN (≈5 raids × 4h cd ≈ a real campaign)
    MAX_PER_FAMILY: 1,            // one active NPC war per attacker family (bounds farming)
    WIN_RANKS: [
      [0, 'No Campaigns'], [1, 'Campaigner'], [5, 'War Chief'], [15, 'Warlord'], [40, 'The Scourge of Families'],
    ],
  },
  AGGRESSION: {
    TARGET: 2,                      // NPC families on the warpath at once (worker tops up to this)
    MS: 12 * 3600 * 1000,           // how long a hostility runs before it lapses on its own (test-only NPC_AGGRO_MS)
    STRIKE_EVERY_MS: 3 * 3600 * 1000, // a strike is enqueued on this cadence (each a shield-honouring family_aggro hit)
    COOLDOWN_MS: 24 * 3600 * 1000,  // a harassed family's peace window before it can be targeted anew
    MIN_MEMBERS: 2,                 // only open on a REAL player family (≥ this many living made men — not a solo alt)
    MIN_LVL: 5,                     // only strike a member at/above this level (don't hunt fresh rookies)
    ALLY_JOIN_MAX: 2,
  },
};
export const familyWarRankOf = (dmg: DomainValue) => {
  const d: DomainValue = Number(dmg) || 0; let r = FAMILY_WAR.RANKS[0];
  for (const t of FAMILY_WAR.RANKS) if (d >= t[0]) r = t;
  return { name: r[1] };
};
export const familyWarWinRankOf = (wins: DomainValue) => {
  const w: DomainValue = Number(wins) || 0; let r = FAMILY_WAR.WAR.WIN_RANKS[0];
  for (const t of FAMILY_WAR.WAR.WIN_RANKS) if (w >= t[0]) r = t;
  return { name: r[1] };
};
export const WORLD: DomainValue = {
  RAID_ENERGY: 30, RAID_AMMO: 15, RAID_HEAT: 12,   // a raid costs energy + ammo (a §10.4 ammo sink) + heat
  RAID_CD_MS: 2 * 3600 * 1000,                     // per-character cooldown between raids
  GRAB_BPS: 500,                                   // a landed raid takes 5% of the reservoir…
  GRAB_MAX: 250000,                                // …capped per raid (so a whale can't one-shot a full cartel)
  FAIL_HOSP_MS: 20 * 60 * 1000,                    // a repelled raid hospitalizes
  ROUT_FLOOR_BPS: 200,                             // "routed" once the reservoir is drained below 2% of max
  // ── STEP TWO — THE CARTELS FIGHT BACK (pure pacing/def modifier, EMISSION-SAFE) ──
  ENRAGE_MS: 3 * 3600 * 1000, ENRAGE_DEF: 60,
  WAR_RANKS: [
    { min: 0, name: 'Civilian' }, { min: 100000, name: 'Cartel Raider' }, { min: 1000000, name: 'Kingpin Hunter' },
    { min: 10000000, name: 'Warlord' }, { min: 50000000, name: 'The Scourge' },
  ],
  // ── STEP THREE — CO-OP CREW RAIDS + THE FRONTIER ──
  COOP_MIN: 2, COOP_MAX_CREW: 4,          // a raid crew is 2–4 made raiders
  COOP_SCALE: 600,                        // combined firepower over the outfit's defense (higher than solo's 400 — many guns)
  COOP_MAX_P: 0.85,                       // even a full crew is never certain
  COOP_LEADER_WEIGHT: 1.2,                // the leader who fronts the op takes a bigger cut (the heist precedent)
  COOP_TTL_MS: 60 * 60 * 1000,            // a stale plan is swept (nothing staked → nothing to refund)
  HIRE_MAX: 2, HIRE_FEE: 75000,
  // ── STEP FOUR — THE FRONTIER MADE REAL (productive + contestable outposts) ──
  FRONTIER: {
    TRIBUTE_BPS: 200,                 // tribute/hr = the outfit's regenPerHr × this/10000 (2% — a small vassal cut)
    TRIBUTE_CAP_MS: 24 * 3600 * 1000, // accrual caps at a day (the territory-income precedent)
    ROUT_GARRISON: 25000,             // the base defense installed when a family takes an outpost by routing it
    INVADE_BASE: 50000,               // the floor treasury cost to invade a held outpost…
    INVADE_OUTBID: 1.5,               // …or 1.5× the incumbent's garrison, whichever is higher (the SEIZE_OUTBID twin)
    INVADE_BASE_BPS: 200,
  },
  // ── STEP SIX — THE UPRISING (the cartels PUSH BACK — the world's first proactive threat) ──
  UPRISING: {
    CHANCE: 0.28,           // ~28% of days one outfit rises (seed-drawn: unpredictable without the seed, verifiable after)
    DEF: 50,                // +defense while rising (the ENRAGE_DEF twin — no farming its own revolt)
    THRESHOLD_BPS: 300,     // breaks a held outpost free if garrison < outfit.max × 3% × live strength fraction
    REINFORCE_MIN: 10000,   // the floor a boss/underboss pays the treasury to stiffen a garrison (vs the uprising AND rival invasions)
  },
};
export const worldRankOf = (dmg: DomainValue) =>
  [...WORLD.WAR_RANKS].reverse().find((r: DomainValue) => Number(dmg) >= r.min) || WORLD.WAR_RANKS[0];
export const frontierTributePerHr = (fixture: DomainValue) => Math.floor((fixture?.regenPerHr || 0) * WORLD.FRONTIER.TRIBUTE_BPS / 10000);
export const cartelUprisingOf = (day = dayOf()) => {
  if (process.env.WORLD_UPRISING) return process.env.WORLD_UPRISING === 'none' ? null : (worldNpcOf(process.env.WORLD_UPRISING) || null);
  if (hash01(`uprising:${day}:${MARKET_SEED}`) >= WORLD.UPRISING.CHANCE) return null;
  return WORLD_NPCS[Math.floor(hash01(`uprisingpick:${day}:${MARKET_SEED}`) * WORLD_NPCS.length)] || null;
};
// ── STEP FIVE — THE OCCUPATION: apex outfits garrison the CORE player-map districts ──
WORLD.OCCUPATION = { docks: 'dockrats', brick: 'zappa', canal: 'kryl', foundry: 'moreau', neon: 'volkov' };
WORLD.OCCUPY_BPS = 3000;    // liberation cost at FULL strength = outfit.max × this/10000 (× the live strength fraction)
WORLD.OCCUPY_MIN = 30000;   // …floored (a routed outfit's turf is cheap, not free — the SEIZE_BASE floor)
export const occupierOf = (districtId: DomainValue) => WORLD.OCCUPATION[districtId] || null;
export const liberationCost = (fixture: DomainValue, strengthFrac: DomainValue) =>
  Math.max(WORLD.OCCUPY_MIN, Math.floor((fixture?.max || 0) * WORLD.OCCUPY_BPS / 10000 * Math.max(0, Math.min(1, strengthFrac))));

export const PEN = {
  WORK_ENERGY: 15, WORK_PAY: [200, 600], WORK_CUT_S: 60,   // yard duty: energy → a little cash + shave 60s off the sentence
  CONTRABAND: [
    { id: 'shiv',   name: 'Sharpened Toothbrush', cost: 5000,  desc: 'The price of admission to a conversation nobody walks away from.' },
    { id: 'burner', name: 'Burner Phone',         cost: 25000, desc: "Locked up, not out of the game. One call, one contract — then you eat the SIM." },
    { id: 'cutkit', name: 'Hacksaw & Rope',       cost: 50000, desc: 'A blade for the bars, a rope for the wall. The long way out — if you make it.' },
  ],
  PROTECTION_COST: 15000, PROTECTION_MS: 2 * 3600 * 1000,   // pay the yard boss for a no-shank window
  PROTECTION_NW_BPS: 50,
  BRIBE_PER_S: 200,                                         // bribe the guard: $/second shaved off the remaining sentence
  SHANK_ENERGY: 25, SHANK_BASE: 0.5, SHANK_SCALE: 200,      // the shank contest: base + (musc edge)/scale, clamped
  SHANK_MIN: 0.15, SHANK_MAX: 0.9,
  SHANK_CD_MS: 30 * 60 * 1000,
  KILL_ADD_S: 600, CAUGHT_ADD_S: 300, FAIL_DMG: [15, 35],   // a body / getting caught both add time; a miss hurts
  HOLE_MS: 30 * 60 * 1000,                                  // step two: solitary — a caught shank throws you in the hole (no yard actions, untouchable)
  BREAK_ENERGY: 30, BREAK_P: 0.35, BREAK_HEAT: 40,
  BREAK_CAUGHT_ADD_S: 900, BREAK_FAIL_DMG: [20, 45],
  FUGITIVE_MS: 2 * 24 * 3600 * 1000,                        // how long an escapee stays a hunted fugitive (reuses characters.wanted_until)
  COOP_MIN: 2, COOP_MAX: 4,                                 // crew size bounds (leader + 1..3)
  COOP_BASE: 0.4, COOP_PER_EXTRA: 0.12, COOP_MAX_P: 0.9,    // p = COOP_BASE + (crew−1)×COOP_PER_EXTRA, clamped [.05, COOP_MAX_P] (+ riot shankAdd)
  COOP_TTL_MS: 60 * 60 * 1000,                              // a plan goes cold after an hour (the worker sweeps it, refunds a living leader's cutkit)
  QUIET_WEIGHT: 0.45,   // SIGN-OFF (Pen T3): 'quiet' is weighted up so the yard isn't hard-blocked ~40% of days
  YARD_EVENTS: [
    { id: 'quiet',    name: 'Quiet Day',          desc: 'The block is calm. Business as usual.' },
    { id: 'lockdown', name: 'Lockdown',           shankBlock: true,               desc: 'Cells locked, guards on every tier — nobody moves on anybody today.' },
    { id: 'riot',     name: 'Riot in the Block',  shankAdd: 0.2, protMult: 0.5,   desc: 'The yard is up. Blood is cheap and the boss cuts a deal on cover.' },
    { id: 'visit',    name: 'Family Visit Day',   bribeMult: 0.5,                 desc: 'Brass wants the place looking civilised — the guard takes less to look away.' },
    { id: 'toss',     name: 'Cell Toss',          commissaryClosed: true,         desc: 'Guards are tearing the block apart — the guard won’t move contraband today.' },
    { id: 'gangwar',  name: 'War in the Yard',    shankAdd: 0.15, bribeMult: 1.5, desc: 'The crews are at each other — blood in the dust, and the guards want more to look away.' },
    { id: 'newfish',  name: 'A Bus of New Fish',  protMult: 1.5,                  desc: 'Fresh transfers off the bus — the yard boss charges a premium while he sizes them up.' },
  ],
  FACTIONS: [
    { id: 'northside', name: 'The Northside Crew' },
    { id: 'dixie',     name: 'The Dixie Mob' },
    { id: 'muertos',   name: 'Los Muertos' },
    { id: 'brand',     name: 'The Brand' },
  ],
  FACTION_COVER: 0.08,        // shank-defense per active jailed faction-mate…
  FACTION_COVER_CAP: 0.24,    // …capped (a crew, not an army)
  SHOTCALLER_COVER: 0.1,      // the shot-caller (top season_kills, jailed) is individually harder to touch
  // ── STEP SIX — THE YARD LIVES (founder: "Jail gets really repetitive when the only action is
  YARD_DISCIPLINES: ['stamina', 'conditioning', 'composure'], // the iron pile trains the BODY only
  CARDS_ENERGY: 5,                       // cards with the crew: energy → gambling schooling (MASTERY.XP.cards)
  TALK_WISDOM_XP: 15,                    // the Old Timer's lesson (a drill-sized composure bump)
  TALK_CUT_S: 120,                       // the trusty's shortcut (the workYard good-behaviour shape)
  YARD_CAST: [                           // fictional only (the Broadcast posture); effect drawn with the day
    { id: 'oldtimer', name: 'The Old Timer',      effect: 'wisdom',   line: 'Forty years inside. He shows you how to hold yourself.' },
    { id: 'trusty',   name: 'Eddie the Trusty',   effect: 'shortcut', line: 'Mops the warden\'s office. Knows which forms move a release date.' },
    { id: 'bookie',   name: 'Sid the Book',       effect: 'story',    track: 'gambling', line: 'Ran every number in the city once. Talks odds in his sleep.' },
    { id: 'ghostman', name: 'Quiet Pete',         effect: 'story',    track: 'larceny',  line: 'Nobody ever saw Pete work. That\'s the lesson.' },
    { id: 'wheels',   name: 'Wheels McGee',       effect: 'story',    track: 'wheels',   line: 'Drove for three crews. Walked from every wreck.' },
  ],
};
export const yardCharacterOf = (day = dayOf()) =>
  PEN.YARD_CAST[Math.floor(hash01('yardcast:' + day + ':' + MARKET_SEED) * PEN.YARD_CAST.length) % PEN.YARD_CAST.length];
export const penFactionOf = (id: DomainValue) => PEN.FACTIONS.find((f: DomainValue) => f.id === id) || null;
export const penContrabandOf = (id: DomainValue) => PEN.CONTRABAND.find((c: DomainValue) => c.id === id) || null;
export const yardEventById = (id: DomainValue) => PEN.YARD_EVENTS.find((e: DomainValue) => e.id === id) || PEN.YARD_EVENTS[0];
export const yardEventOf = (day = dayOf()) => {
  const r = hash01('yard:' + day + ':' + MARKET_SEED);
  if (r < PEN.QUIET_WEIGHT) return PEN.YARD_EVENTS[0]; // 'quiet'
  const rest = PEN.YARD_EVENTS.slice(1);
  return rest[Math.min(rest.length - 1, Math.floor(((r - PEN.QUIET_WEIGHT) / (1 - PEN.QUIET_WEIGHT)) * rest.length))];
};
export const jailSecondsLeft = (ch: CharacterRecord, now = Date.now()) =>
  ch.jail_until ? Math.max(0, Math.ceil((new Date(ch.jail_until).getTime() - now) / 1000)) : 0;
export const penSafe = (ch: DomainValue, now = Date.now()) =>
  !!ch.pen_safe_until && new Date(ch.pen_safe_until).getTime() > now && jailed(ch, now);
export const inHole = (ch: DomainValue, now = Date.now()) =>
  !!ch.hole_until && new Date(ch.hole_until).getTime() > now && jailed(ch, now);

export const jailed = (ch: DomainValue, now = Date.now()) => !!ch?.jail_until && new Date(ch.jail_until).getTime() > now;
export const hospitalized = (ch: DomainValue, now = Date.now()) => !!ch?.hosp_until && new Date(ch.hosp_until).getTime() > now;
export const safeHoused = (ch: DomainValue, now = Date.now()) => !!ch?.safe_until && new Date(ch.safe_until).getTime() > now;

function rollingSpentToday(used: DomainValue, at: DomainValue, cap: DomainValue, now = Date.now()) {
  if (!cap) return 0;
  const refill = at ? Math.max(0, now - new Date(at).getTime()) / 86400000 * cap : cap;
  return Math.max(0, Number(used || 0) - refill);
}
function rollingRefillSeconds(spent: DomainValue, cap: DomainValue, needAmount = 1) {
  if (!cap) return 0;
  const need = needAmount - (cap - spent);
  if (need <= 0) return 0;
  return Math.max(1, Math.ceil(need / cap * 86400));
}

export const bustSpentToday = (ch: CharacterRecord, now = Date.now()) =>
  rollingSpentToday(ch?.bust_used, ch?.bust_at, M3.BUST_ATTEMPTS_DAY || 0, now);
export const bustAttemptsLeft = (ch: CharacterRecord, now = Date.now()) => {
  const cap = M3.BUST_ATTEMPTS_DAY || 0;
  return cap ? Math.max(0, Math.floor(cap - bustSpentToday(ch, now))) : null;
};
export const bustRefillSeconds = (ch: CharacterRecord, now = Date.now()) => {
  const cap = M3.BUST_ATTEMPTS_DAY || 0;
  return rollingRefillSeconds(bustSpentToday(ch, now), cap, 1);
};

export const stimSpentToday = (ch: CharacterRecord, now = Date.now()) =>
  rollingSpentToday(ch?.stim_used, ch?.stim_at, PACING.STIM_MAX_DAY || 0, now);
export const stimLeft = (ch: CharacterRecord, now = Date.now()) => {
  const cap = PACING.STIM_MAX_DAY || 0;
  return cap ? Math.max(0, Math.floor(cap - stimSpentToday(ch, now))) : null;
};
export const stimRefillSeconds = (ch: CharacterRecord, now = Date.now()) => {
  const cap = PACING.STIM_MAX_DAY || 0;
  return rollingRefillSeconds(stimSpentToday(ch, now), cap, 1);
};

export function safehouseSpentToday(ch: CharacterRecord, now = Date.now()) {
  const cap = M3.SAFEHOUSE_DAILY_CAP_MS || 0;
  if (!cap) return 0;
  const refill = ch?.safehouse_at ? Math.max(0, now - new Date(ch.safehouse_at).getTime()) / 86400000 * cap : cap;
  return Math.max(0, Number(ch?.safehouse_used || 0) - refill);
}
export const safehouseLeftMs: DomainValue = (ch: CharacterRecord, now = Date.now()) => {
  const cap = M3.SAFEHOUSE_DAILY_CAP_MS || 0;
  return cap ? Math.max(0, Math.floor(cap - safehouseSpentToday(ch, now))) : null;
};
export function safehouseRefillSeconds(ch: CharacterRecord, needMs: DomainValue, now = Date.now()) {
  const cap = M3.SAFEHOUSE_DAILY_CAP_MS || 0;
  if (!cap) return 0;
  const need = needMs - safehouseLeftMs(ch, now);
  if (need <= 0) return 0;
  return Math.max(1, Math.ceil(need / cap * 86400));
}

export const LOAN = {
  MIN: 5000, MAX: 1000000,             // loan size bounds
  RATE_MAX: 0.5,                        // interest cap — loan sharking is usurious (50%)
  TERM_MIN_H: 1, TERM_MAX_H: 72,        // repayment window (hours)
  OFFER_TTL_MS: 48 * 3600 * 1000,       // an untaken offer expires + refunds the lender (worker sweep)
  VIG_BPS: 500,                         // 5% house take on repayment/collection → the street-tax pool
  COLLECT_HOSP_MS: 30 * 60 * 1000,      // the leg-breaking: collection hospitalizes the deadbeat
  MAX_ACTIVE: 1,                        // one active loan at a time per borrower (no debt-stacking)
  COLLATERAL_MAX: 5000000,
  COLLATERAL_OMR_MAX: 2000,
  GRACE_MS: 24 * 3600 * 1000,
  PAPER_TAKE_BPS: 200, PAPER_MIN: 1, PAPER_MAX: 5000000,
  WANTED_MS: 3 * 24 * 3600 * 1000, WANTED_BOUNTY: 25000, WANTED_HUNT_P: 0.05, SQUARE_COST: 50000,
  WANTED_MIN_LVL: 20,
  HOUSE_RATE: 0.35, HOUSE_TERM_H: 24, HOUSE_MIN: 1000,
  HOUSE_MAX_PER_LVL: 2000, HOUSE_MAX: 50000, HOUSE_MIN_LVL: 10,
  HOUSE_VIG_BPS: 5000, // half of every P2P loan vig → the house window (the rest → the buyback pool)
};
export const loanVig = (amt: DomainValue) => Math.ceil(Math.max(0, Number(amt)) * LOAN.VIG_BPS / 10000);
export const paperTake = (price: DomainValue) => Math.ceil(Math.max(0, Number(price)) * LOAN.PAPER_TAKE_BPS / 10000);
export const loanOwed = (principal: DomainValue, rate: DomainValue) => Math.floor(Number(principal) * (1 + Number(rate)));
export const carCollateralValue = (modelId: DomainValue, trimId: DomainValue, dmg = 0) =>
  Math.floor(carVal(modelId, trimId) * (1 - Math.min(100, Math.max(0, Number(dmg) || 0)) / 100));
export const HEIST_ROLES: DomainValue = { brains: 'cunning', muscle: 'muscle', wheelman: 'speed', gun: 'muscle', lookout: 'speed', hacker: 'cunning' };
export const HEIST_JOBS = [
  { id: 'corner',    name: 'The Corner Store',    crew: 2, lvl: 4,  base: 0.70, stake: 4000,   takePerLvl: [2200, 3600],   jailS: 90,  rep: 15,  roles: ['muscle', 'wheelman'] },
  { id: 'payroll',   name: 'The Payroll Office',  crew: 2, lvl: 8,  base: 0.65, stake: 10000,  takePerLvl: [4400, 7000],   jailS: 120, rep: 30,  roles: ['muscle', 'wheelman'] },
  { id: 'inside',    name: 'The Inside Job',      crew: 2, lvl: 12, base: 0.55, stake: 15000,  rateBps: 6000,              jailS: 180, rep: 40,  roles: ['brains', 'muscle'] },
  { id: 'jewel',     name: 'The Jewel Heist',     crew: 3, lvl: 15, base: 0.52, stake: 22000,  takePerLvl: [8000, 12500],  jailS: 210, rep: 60,  roles: ['brains', 'muscle', 'wheelman'] },
  { id: 'vault',     name: 'The Bank Vault',      crew: 3, lvl: 20, base: 0.50, stake: 30000,  takePerLvl: [11000, 17000], jailS: 240, rep: 80,  roles: ['brains', 'muscle', 'wheelman'] },
  { id: 'armored',   name: 'The Armored Car',     crew: 3, lvl: 26, base: 0.46, stake: 42000,  takePerLvl: [14000, 21000], jailS: 300, rep: 110, roles: ['gun', 'muscle', 'wheelman'] },
  { id: 'casino',    name: 'The Casino Count Room', crew: 4, lvl: 33, base: 0.42, stake: 62000, takePerLvl: [20000, 29000], jailS: 360, rep: 160, roles: ['brains', 'hacker', 'muscle', 'wheelman'] },
  { id: 'fedtrain',  name: 'The Reserve Train',   crew: 4, lvl: 40, base: 0.38, stake: 80000,  takePerLvl: [26000, 37000], jailS: 420, rep: 200, roles: ['brains', 'muscle', 'gun', 'wheelman'] },
  { id: 'diamond',   name: 'The Diamond District', crew: 4, lvl: 48, base: 0.36, stake: 110000, takePerLvl: [32000, 45000], jailS: 480, rep: 260, roles: ['brains', 'hacker', 'gun', 'wheelman'] },
  { id: 'museum',    name: 'The Art Museum',      crew: 5, lvl: 56, base: 0.34, stake: 150000, takePerLvl: [40000, 56000], jailS: 540, rep: 340, roles: ['brains', 'hacker', 'muscle', 'gun', 'wheelman'], minPulled: 5 },
  { id: 'goldvault', name: 'The Gold Depository', crew: 5, lvl: 68, base: 0.31, stake: 220000, takePerLvl: [52000, 72000], jailS: 600, rep: 440, roles: ['brains', 'hacker', 'muscle', 'gun', 'lookout'], minPulled: 12 },
  { id: 'thefed',    name: 'The Federal Reserve', crew: 5, lvl: 80, base: 0.28, stake: 320000, takePerLvl: [70000, 95000], jailS: 720, rep: 600, roles: ['brains', 'hacker', 'muscle', 'gun', 'wheelman'], minPulled: 25 },
];
export const heistJobOf: DomainValue = (id: DomainValue) => HEIST_JOBS.find((j: DomainValue) => j.id === id) || null;
export const HEIST_PLAN_TTL_MS = 6 * 3600 * 1000;  // a plan goes stale after 6h (sweep refunds a living leader)
export const HEIST_ASYNC_TTL_MS = 48 * 3600 * 1000; // opt-in async window: 48h to assemble and commit across timezones
export const HEIST_RAT_BPS = 5000;                  // the informant's payout: 50% of the stake (self-rat is -EV)
export const HEIST_LEADER_WEIGHT = 1.2;             // the leader's split weight (fronted the stake)
export const HEIST_INSIDE_CD_MS = 24 * 3600 * 1000; // per-VENUE inside-job cooldown (win or lose)
export const HEIST_FILL_MAX = 1;                    // fillers per heist (0 disables; 1 = only the 2-man entry job is solo-reachable)
export const HEIST_FILL_FEE = 5000;                 // cash SINK to hire a hand (tools + the hand's cut up front) — heist:hire
export const HEIST_CASE_ENERGY = 10;
export const HEIST_CASE_STEP = 0.03;   // per cased member
export const HEIST_CASE_MAX = 0.15;    // the ceiling on the total casing bonus to p
export const HEIST_FENCE_LO = 0.80, HEIST_FENCE_SPAN = 0.55;   // rate ∈ [0.80, 1.35], mean ~1.075
export const HEIST_FENCE_HEAT = 8;
export const heistFenceMultOf = (day = dayOf()) => HEIST_FENCE_LO + hash01(`heistfence:${day}:${MARKET_SEED}`) * HEIST_FENCE_SPAN;
export const HEIST_LOOT_RATE = 0.5;    // a fire-kill loots this much of the victim's HOT heist loot (P1.1 twin)
export const HEIST_RANKS = [
  { pulled: 0,   name: 'Small-Timer' },
  { pulled: 3,   name: 'Blagger' },
  { pulled: 10,  name: 'Box Man' },
  { pulled: 25,  name: 'Master Thief' },
  { pulled: 60,  name: 'The Ghost' },
];
export const heistRankOf = (n: DomainValue) => [...HEIST_RANKS].reverse().find((r: DomainValue) => Number(n) >= r.pulled) || HEIST_RANKS[0];
export const CONVOY = {
  MIN_QTY: 5, MS: 30 * 60 * 1000,
  GUARD_TIERS: [
    { id: 'none',  fee: 0,     def: 10 },
    { id: 'crew',  fee: 5000,  def: 35 },
    { id: 'heavy', fee: 20000, def: 60 },
  ],
  AMBUSH_ENERGY: 20, AMBUSH_AMMO: 10, AMBUSH_HEAT: 15,
  FAIL_HOSP_MS: 30 * 60 * 1000, TURF_DEF: 15,
  // ── step two (all founder sign-off levers) ──
  TOLL_BPS: 500,            // 5% of collected goods' base value → the DESTINATION holder's treasury (a transfer; own turf/unheld = free)
  MAX_AMBUSHES: 3,          // attempts per convoy (one per character); each fight WEARS the guards
  GUARD_WEAR_BPS: 2500,     // each prior fight strips 25% off the GUARD tier's defense (turf/lockdown never wear)
  INSURE_BPS: 1000,         // premium at depart: 10% of the manifest's base value (convoy:insure → the pool)
  INSURE_PAYOUT_BPS: 5000,  // claim at collect: 50% of the base value LOST to hijacks, CAPPED at the pool
  NPC: {
    TARGET: 2,                                 // keep this many NPC convoys on the road at once
    GOODS: ['gin', 'silk', 'cigars', 'coffee'], // the loot table (a subset of the trade catalog)
    MIN_QTY: 6, MAX_QTY: 16,                    // units of one good on an NPC truck (a modest manifest)
    GUARDS: ['none', 'crew', 'heavy'],         // guard tier drawn uniformly (the run's defense)
  },
  // ── Tier-4 (omerta-tier3-deepening-design.md §Convoys) — all founder sign-off levers ──
  RIGS: [
    { id: 'van',     name: 'Panel Van',      cost: 40000,   minLvl: 6,  armor: 8,  speedBps: 500 },
    { id: 'box',     name: 'Box Truck',      cost: 180000,  minLvl: 14, armor: 18, speedBps: 1000 },
    { id: 'armored', name: 'Armored Hauler', cost: 600000,  minLvl: 28, armor: 32, speedBps: 1500 },
    { id: 'semi',    name: 'The Semi',       cost: 2000000, minLvl: 42, armor: 50, speedBps: 2000 },
  ],
  RIG_UPGRADE_MAX: 5,          // per-track (armor/engine) level cap
  RIG_ARMOR_STEP: 6,           // +guard-def per armor level (folds into c.guards at depart)
  RIG_ENGINE_STEP_BPS: 400,    // +transit-cut bps per engine level
  RIG_SPEED_CAP_BPS: 4000,     // hard cap on total rig transit cut (40%) — a run is never instant
  RIG_UP_COST_BPS: 3000,       // an upgrade costs 30% of the rig's base cost × (level+1)
  LEGEND_MIN_LVL: 10,          // anti-Sybil floor: deliver/hijack bumps the legend + logs a haul only at/above this level
  HAULER_RANKS: [ { at: 0, title: 'Gofer' }, { at: 250000, title: 'Teamster' }, { at: 2000000, title: 'Dispatcher' },
                  { at: 10000000, title: 'Freight Boss' }, { at: 50000000, title: 'The Baron of the Roads' } ],
  BANDIT_RANKS: [ { at: 0, title: 'Footpad' }, { at: 250000, title: 'Highwayman' }, { at: 2000000, title: 'Road Agent' },
                  { at: 10000000, title: 'The Terror of the Turnpike' }, { at: 50000000, title: 'The Highway King' } ],
  CONTEST_WINDOW_MS: 7 * 24 * 3600 * 1000,   // rolling week for the Road Boss / Teamster-of-the-Week
  HAULS_RETENTION_MS: 8 * 24 * 3600 * 1000,  // worker sweep drops older haul-log rows
};
export const guardTierOf = (id: DomainValue) => CONVOY.GUARD_TIERS.find((t: DomainValue) => t.id === id) || null;
export const rigOf = (id: DomainValue) => CONVOY.RIGS.find((r: DomainValue) => r.id === id) || null;
export const rigUpgradeCost = (rig: DomainValue, curLvl: DomainValue) => rig ? Math.floor(rig.cost * CONVOY.RIG_UP_COST_BPS / 10000 * (Number(curLvl) + 1)) : 0;
export const haulerRankOf = (v: DomainValue) => [...CONVOY.HAULER_RANKS].reverse().find((r: DomainValue) => Number(v || 0) >= r.at) || CONVOY.HAULER_RANKS[0];
export const banditRankOf = (v: DomainValue) => [...CONVOY.BANDIT_RANKS].reverse().find((r: DomainValue) => Number(v || 0) >= r.at) || CONVOY.BANDIT_RANKS[0];
export const COMMISSION = {
  SEATS: 5,
  OPEN_SEASON_MULT: 0.5,  // safehouse stays halved
  AMNESTY_MULT: 0.5,      // laylow at half price
  LOCKDOWN_DEF: 20,       // every convoy fights +20 defense
  OPEN_ROADS_MULT: 0.8,        // open_roads: convoy arrival clock ×0.8 (already wired at convoy depart)
  PORT_INTERDICT_MULT: 0.75,   // smugglers_moon: the Coast Guard eases off ×0.75
  BLOOD_OATH_LOOT_MULT: 1.25,  // blood_oath: a fire-kill loots more cash (clamped at the 0.5 loot ceiling)
  DECREES: [
    { id: 'open_season', name: 'Open Season', desc: 'Safehouse stays are halved city-wide. The knives come out.' },
    { id: 'pax',         name: 'The Pax',     desc: 'No new wars may be declared. Consolidation week.' },
    { id: 'amnesty',     name: 'Amnesty',     desc: 'Laying low costs half. The Commission paid the judges.' },
    { id: 'lockdown',    name: 'Lockdown',    desc: 'Every convoy rides with extra guns. The freight is protected.' },
    { id: 'smugglers_moon', name: "Smuggler's Moon", desc: 'The Coast Guard looks the other way — sea runs land easier.' },
    { id: 'open_roads',     name: 'Open Roads',      desc: 'The freight moves fast — convoys arrive quicker.' },
    { id: 'blood_oath',     name: 'Blood Oath',      desc: 'A blood week — a fresh kill takes more off the body.' },
    { id: 'the_levy',    name: 'The Levy',    desc: 'The family yield is levied by the chamber — the seated families collect it, by seat, instead of the standing board.' },
  ],
  PROPOSAL_DEPOSIT: 100000,
  STATECRAFT_VOTE: 2, STATECRAFT_VETO: 5, STATECRAFT_PROPOSE: 3, STATECRAFT_OVERRIDE: 3, STATECRAFT_ENACTED: 15,
  STATESMAN_RANKS: [
    { min: 0, name: 'Ward Heeler' }, { min: 25, name: 'Fixer' }, { min: 75, name: 'Power Broker' },
    { min: 200, name: 'Boss of Bosses' }, { min: 500, name: 'Kingmaker' }, { min: 1200, name: 'Il Capo di Tutti Capi' },
  ],
  OVERRIDE_WEIGHT: 7, // of the 10 non-head floor weight (4+3+2+1) — a floor supermajority overrides the head veto
  RECORD_WEEKS: 8,    // the chamber-history scan window
};
export const decreeOf = (id: DomainValue) => COMMISSION.DECREES.find((d: DomainValue) => d.id === id) || null;
export const statesmanRankOf = (n: DomainValue) => {
  let r = COMMISSION.STATESMAN_RANKS[0];
  for (const t of COMMISSION.STATESMAN_RANKS) if (Number(n || 0) >= t.min) r = t; return r;
};
const CAPSTONE_COST = 4;

export const SKILLS = {
  LVL_PER_POINT: 4,     // one skill point per four levels
  RESPEC_OMR: 60,       // burn to unlearn everything (shared respec cooldown)
  TREE: [
    { id: 'bruiser',        branch: 'enforcer', tier: 1, cost: 1, name: 'Bruiser',          desc: 'Jumps and shakedowns hit 8% harder.' },
    { id: 'doctors_friend', branch: 'enforcer', tier: 2, cost: 2, name: "The Doc's Friend", desc: 'Healing costs 25% less.' },
    { id: 'executioner',    branch: 'enforcer', tier: 3, cost: 3, name: 'Executioner',      desc: 'Hit searches take 20% less time.' },
    { id: 'fast_talker',    branch: 'operator', tier: 1, cost: 1, name: 'Fast Talker',      desc: 'Laying low costs 20% less.' },
    { id: 'fence_network',  branch: 'operator', tier: 2, cost: 2, name: 'Fence Network',    desc: 'Fencing and melting yield 8% more.' },
    { id: 'broker',         branch: 'operator', tier: 3, cost: 3, name: 'Broker',           desc: 'Black Market listing fees are halved.' },
    { id: 'pack_mule',      branch: 'wheelman', tier: 1, cost: 1, name: 'Pack Mule',        desc: 'The trunk holds 3 more units.' },
    { id: 'getaway',        branch: 'wheelman', tier: 2, cost: 2, name: 'Getaway',          desc: 'Crime stints run 20% shorter.' },
    { id: 'road_captain',   branch: 'wheelman', tier: 3, cost: 3, name: 'Road Captain',     desc: 'Your convoys run 20% faster.' },
    { id: 'made_man',  branch: 'enforcer', tier: 4, cost: CAPSTONE_COST, name: 'Made Man',    desc: 'Jumps + shakedowns hit another 8% harder — and unlocks Adrenaline Rush (energy to the max).' },
    { id: 'kingpin',   branch: 'operator', tier: 4, cost: CAPSTONE_COST, name: 'Kingpin',     desc: 'Fencing + melting yield another 8% — and unlocks Moxie (nerve to the max).' },
    { id: 'road_boss', branch: 'wheelman', tier: 4, cost: CAPSTONE_COST, name: 'Road Boss',   desc: 'The trunk holds 3 more still — and unlocks Hot Wire (clears your heist + world-raid cooldowns).' },
  ],
  CAPSTONE_COST,
  ACTIVE_CD_MS: 8 * 3600 * 1000,   // shared cooldown across your unlocked ACTIVE abilities
  RESPEC_ONE_OMR: 30,               // step two: unlearn ONE skill (leaf-first) for less than a full respec
  ACTIVES: [
    { id: 'adrenaline', req: 'made_man',  name: 'Adrenaline Rush', desc: 'Energy to the max — push through.' },
    { id: 'moxie',      req: 'kingpin',   name: 'Moxie',           desc: 'Nerve to the max — the guts for one more play.' },
    { id: 'hot_wire',   req: 'road_boss', name: 'Hot Wire',        desc: 'Clears your heist + world-raid cooldowns — back on the job.' },
  ],
  // ── STEP FOUR — GRANDMASTERY: the capstone-of-capstones. Owning BOTH tier-4 capstones of a pair
  GRANDMASTER_CD_MS: 4 * 3600 * 1000,
  GRANDMASTERIES: [
    { id: 'the_boss',    reqs: ['made_man', 'kingpin'],   name: 'The Boss',
      active: { id: 'kingpins_rush', name: "Kingpin's Rush", desc: 'Energy AND nerve to the max — total command of the table.' } },
    { id: 'the_warlord', reqs: ['made_man', 'road_boss'],  name: 'The Warlord',
      active: { id: 'full_throttle', name: 'Full Throttle',  desc: 'Energy to the max AND clears your heist + world-raid cooldowns.' } },
    { id: 'the_shadow',  reqs: ['kingpin',  'road_boss'],  name: 'The Shadow',
      active: { id: 'ghost_protocol', name: 'Ghost Protocol', desc: 'Nerve to the max AND clears your heist + world-raid cooldowns.' } },
  ],
  FX: { BRUISER_MULT: 1.08, DOC_MULT: 0.75, SEARCH_MULT: 0.8, LAYLOW_MULT: 0.8,
        FENCE_MULT: 1.08, BROKER_FEE_MULT: 0.5, TRUNK_BONUS: 3, JAIL_MULT: 0.8, CONVOY_MULT: 0.8,
        MADE_MAN_MULT: 1.08, KINGPIN_MULT: 1.08, ROAD_BOSS_TRUNK: 3 },
  MEMORY_MAX: 3, PRESTIGE_PER_SLOT: 8, PRESTIGE_PER_POINT: 10, PRESTIGE_POINT_MAX: 3,
};
export const activeOf = (id: DomainValue) => SKILLS.ACTIVES.find((a: DomainValue) => a.id === id) || null;
export const tier2ActivesList = [
  { id: 'field_stitch', req: 'doctors_friend', name: 'Field Stitch', desc: 'Restores 50% of max Energy and patches +25 HP on a 4-hour tactical clock.' },
  { id: 'calm_nerves',  req: 'fence_network',  name: 'Cool the Room', desc: 'Restores 50% of max Nerve and sheds 8 street Heat on a 4-hour tactical clock.' },
  { id: 'slip_clutch',  req: 'getaway',        name: 'Slip the Clutch', desc: 'Halves remaining Solo Score & Crew Heist cooldowns on a 4-hour tactical clock.' },
];
export const tier2ActiveOf = (id: DomainValue) => tier2ActivesList.find((a: DomainValue) => a.id === id) || null;
export const skillOf = (id: DomainValue) => SKILLS.TREE.find((s: DomainValue) => s.id === id) || null;
const hasSkillId = (owned: OwnedState, id: DomainValue) => (owned?.has ? owned.has(id) : (owned || []).includes(id));
export const grandmasteriesFor = (owned: OwnedState) => SKILLS.GRANDMASTERIES.filter((g: DomainValue) => g.reqs.every((r: DomainValue) => hasSkillId(owned, r)));
export const ultimateOf = (id: DomainValue) => SKILLS.GRANDMASTERIES.find((g: DomainValue) => g.active.id === id) || null;
export const activeCdFor = (owned: OwnedState) => grandmasteriesFor(owned).length ? SKILLS.GRANDMASTER_CD_MS : SKILLS.ACTIVE_CD_MS;
export const UNDERWORLD: DomainValue = {
  THRESHOLDS: [25, 60, 90],           // standing for tier 1 / 2 / 3
  STANDING_DAILY_CAP: 25,
  GIFT_COST: 5000, GIFT_STANDING: 5, GIFT_CAP: 50,
  DISCHARGE_PER_MIN: 150,             // the Doc's early-discharge rate ($/remaining minute)
  GUN_BUYBACK: 0.3,                   // the Armorer's buy-back (share of the gun's cash price)
  NPCS: [
    { id: 'doc',     name: 'Doc Moretti',      earn: 'heals + discharges', tasks: ['heal'],
      perks: ['House rates — healing ×0.9', 'Early discharge — pay to HALVE a hospital stay', 'Walk-outs — discharges release in full'] },
    { id: 'fixer',   name: 'Vinnie the Match', earn: 'contracts posted + NPC hits + confirmed kills', tasks: ['post', 'hire'],
      perks: ['NPC hitmen ×0.9', 'Your contract-post fee is waived (the street tax stands)', 'Your searches place ×0.9 faster'] },
    { id: 'armorer', name: 'Bella Bang-Bang',  earn: 'guns + crafts + ammo boxes', tasks: ['craft', 'ammo'],
      perks: ['Guns ×0.9 cash', 'Workshop crafts ×0.9 cash', 'She buys guns back at 30%'] },
    { id: 'harbor',  name: 'Big Tuna',         earn: 'convoys + market listings', tasks: ['depart', 'list'],
      perks: ['Guard fees ×0.9', 'Your listings run 72h', 'A fourth market listing slot'] },
    { id: 'madame',  name: 'The Madame',       earn: 'den play + back-room fades + fight bets', tasks: ['dice', 'numbers'],
      perks: ['The house comps your seat — dice cost no nerve', 'The velvet rope — the high-stakes room opens at any level',
              "Pillow talk — she tells you how many hunters have been asking around about you"] },
    { id: 'cornerman', name: 'Mickey the Corner', earn: 'signings + training + exhibitions', tasks: ['train'],
      perks: ['Gym rates — training ×0.9 cash', 'A good cutman — your fighters rest less (exhibition cooldown ×0.8)',
              'Sharper work — training builds +2 a session'] },
  ],
  FX: { DOC_MULT: 0.9, NPCHIT_MULT: 0.9, SEARCH_MULT: 0.9, GUN_MULT: 0.9, CRAFT_MULT: 0.9,
        GUARD_MULT: 0.9, TTL_H: 72, EXTRA_LISTING: 1,
        CORNER_TRAIN_MULT: 0.9, CORNER_CD_MULT: 0.8, CORNER_GAIN: 1 },
  STEP2: {
    LEAD_BONUS: 5, LEAD_MIN: 25,      // first business each day with your BEST fixture (≥25) pays +5
    DECAY_GRACE_DAYS: 7, DECAY_PER_DAY: 1, DECAY_FLOOR: 25, // idle friendships cool to tier 1, never below
    MEMORY_BPS: 2500,                 // the heir inherits 25% of each standing (floored; <1 forgotten)
    RIVAL_LOSS: 2,                    // blood work (fire-kill, NPC hire) costs the Doc's goodwill
  },
  STEP3: {
    GRUDGE_MIN: 60, GRUDGE_LOSS: 5,   // whack a T2+ friend of the house → that fixture docks the killer 5
    AMBUSH_ARMORER: 2, AMBUSH_HARBOR: 2, // an ambush (win or lose): Bella +2, Big Tuna −2
  },
  STEP4: {
    GRUDGE_TIER_CAP: 2,               // a grudged fixture still does business — but no tier-3 favors
    PENANCE_COST: 25000,              // squaring ONE grudge ($ sink, underworld:penance)
    STREAK_BONUS_CAP: 5,              // lead streak: +1/consecutive day on the +5, capped (day 6+ pays +10)
    FAVOR_WEEKLY: 1,                  // one favor a week per street, from any UN-grudged tier-3 fixture
  },
  STEP5: {
    GRUDGE_DECAY_DAYS: 14,            // one grudge forgiven per 14 days without a fresh offense
    CHAIN_STEPS: 3, CHAIN_BONUS: 15,  // the errand chain: the fixture's drawn task on 3 separate days → +15
    FIX_LOSS: 5,                      // rivalry #3: buying the fight referee costs the Madame's book its pride
  },
  TASK_LABELS: {
    heal: 'get patched up at the hospital', post: 'post a contract', hire: 'hire an NPC hitman',
    craft: 'craft something in the workshop', ammo: 'buy a box of ammo', depart: 'send a convoy out',
    list: 'list something on the Black Market', dice: 'roll the bones at the den',
    numbers: 'play the numbers', train: 'put a fighter through the gym',
  },
};
export const taskLabelOf = (task: DomainValue) => UNDERWORLD.TASK_LABELS[task] || task || null;
export const npcOf = (id: DomainValue) => UNDERWORLD.NPCS.find((n: DomainValue) => n.id === id) || null;
export const leadTaskOf = (day: DomainValue, npcId: DomainValue) => {
  const n = npcOf(npcId);
  if (!n?.tasks?.length) return null;
  return n.tasks[Math.floor(hash01(`lead:${day}:${npcId}:${MARKET_SEED}`) * n.tasks.length) % n.tasks.length];
};
export const BLACK_MARKET = {           // (MARKET is the generated §5 goods catalog — hands off)
  LIST_FEE_BPS: 100, LIST_FEE_MIN: 10,  // 1% of the ask (min $10) to list — prices the "free warehouse" angle
  MIN_PRICE: 50,                         // no penny listings
  MIN_RAISE_BPS: 500,                    // a new bid beats the standing one by ≥5%
  TAKE_BPS: 200,                         // 2% of the hammer: half → street tax, half burns
  MAX_TTL_H: 48,                         // listings run at most two days
  MAX_LISTINGS: 8,                       // live listings per character — orders share the cap (deepens P2P book while bounding warehouse storage)
  SNIPE_WINDOW_MS: 5 * 60 * 1000,        // a bid inside the last 5 min soft-closes: the clock resets to +5 min
  ORDER_MAX_QTY: 200,                     // audit #2: a buy-order's units are capped so the warehouse can't be unbounded off-trunk storage
};
export const TERRITORY_RACKETS = [
  { tier: 1, name: 'Corner',        cost: 50000,    incomePerHr: 4000 },
  { tier: 2, name: 'Neighborhood',  cost: 250000,   incomePerHr: 16000 },
  { tier: 3, name: 'District',      cost: 1000000,  incomePerHr: 60000 },
  { tier: 4, name: 'Citywide',      cost: 4000000,  incomePerHr: 200000 },  // marginal ROI ~112%/day
  { tier: 5, name: 'The Syndicate', cost: 15000000, incomePerHr: 600000 },  // marginal ROI ~87%/day — the endgame operation
];
export const territoryTierOf = (tier = 0) => TERRITORY_RACKETS.find((t: DomainValue) => t.tier === Number(tier)) || null;
// ── STEP THREE — per-district racket TYPE: the operation's BUSINESS, chosen at establish. A real
export const TERRITORY_TYPES = [
  { id: 'numbers',        name: 'Numbers Game',       incomeMult: 1.0,  scrutinyPerHr: 0,  syndicate: 'The Numbers Syndicate',   desc: 'Bookmaking — steady and quiet. The Bureau never comes: the best type if you collect once a day.' },
  { id: 'protection',     name: 'Protection Racket',   incomeMult: 1.15, scrutinyPerHr: 10, syndicate: 'The Protection Combine',   desc: 'Muscle on the block — more take, more heat. Collect inside ~10h or the Bureau eats the gain.' },
  { id: 'loansharking',   name: 'Loansharking Book',   incomeMult: 1.20, scrutinyPerHr: 11, syndicate: 'The Shylock Ring',         desc: 'Vig on the street — good money, watched books. Needs collecting inside ~9h.' },
  { id: 'chop_shop',      name: 'Chop Shop',           incomeMult: 1.25, scrutinyPerHr: 12, syndicate: 'The Chop Cartel',          desc: 'Stolen iron parted out — fast cash, hot plates. Needs collecting inside ~8h.' },
  { id: 'smuggling',      name: 'Smuggling Ring',      incomeMult: 1.35, scrutinyPerHr: 14, syndicate: 'The Smuggling Syndicate',   desc: 'Contraband moves big money — and brings the Feds. Needs collecting inside ~7h.' },
  { id: 'counterfeiting', name: 'Counterfeiting Plant', incomeMult: 1.45, scrutinyPerHr: 18, syndicate: 'The Forgers Guild',        desc: 'Printing money is the biggest take — and the biggest heat. Needs collecting inside ~5h.' },
];
export const territoryTypeOf = (id: DomainValue) => TERRITORY_TYPES.find((t: DomainValue) => t.id === id) || TERRITORY_TYPES[0];
export const TERRITORY_SYNDICATE_MIN = 3;
export const syndicateOf = (rackets: DomainValue = []) => {
  const by: DomainRow = {};
  for (const r of rackets) by[r.kind] = (by[r.kind] || 0) + 1;
  let best: DomainValue = null;
  for (const [kind, n] of Object.entries(by)) {
    if (n < TERRITORY_SYNDICATE_MIN) continue;
    const t = territoryTypeOf(kind);
    if (!best || n > best.count || (n === best.count && t.incomeMult > best.incomeMult))
      best = { kind, count: n, name: t.syndicate, incomeMult: t.incomeMult };
  }
  return best ? { kind: best.kind, count: best.count, name: best.name } : null;
};
export const TERRITORY_RANKS = [
  { min: 0, name: 'Corner Crew' }, { min: 1000000, name: 'Neighborhood Outfit' }, { min: 10000000, name: 'Borough Power' },
  { min: 100000000, name: 'City Syndicate' }, { min: 500000000, name: 'The Cosa Nostra' },
];
export const territoryRankOf = (earned: DomainValue) =>
  [...TERRITORY_RANKS].reverse().find((r: DomainValue) => Number(earned) >= r.min) || TERRITORY_RANKS[0];
export const territoryBuildCost = (tier = 0) =>
  TERRITORY_RACKETS.filter((t: DomainValue) => t.tier <= Number(tier)).reduce((a: DomainValue, t: DomainValue) => a + t.cost, 0);
export const territoryFortCost = (level: DomainValue, tier = 1) =>
  Math.floor(CONSTANTS.TERRITORY_FORT_COST_BASE * (Number(level) + 1) * Number(tier));
export const BUSINESSES = [
  { kind: 'laundromat', name: 'Laundromat', lvl: 15, tiers: [
    { tier: 1, cost: 250000,   incomePerHr: 2500,   launderCapDay: 20000 },
    { tier: 2, cost: 600000,   incomePerHr: 4800,   launderCapDay: 50000 },
    { tier: 3, cost: 1500000,  incomePerHr: 10800,  launderCapDay: 120000 },
  ] },
  { kind: 'restaurant', name: 'Restaurant', lvl: 22, tiers: [
    { tier: 1, cost: 500000,   incomePerHr: 4500,   launderCapDay: 40000 },
    { tier: 2, cost: 1200000,  incomePerHr: 9000,   launderCapDay: 95000 },
    { tier: 3, cost: 3000000,  incomePerHr: 20000,  launderCapDay: 230000 },
  ] },
  { kind: 'nightclub', name: 'Nightclub', lvl: 30, tiers: [
    { tier: 1, cost: 1200000,  incomePerHr: 9500,   launderCapDay: 90000 },
    { tier: 2, cost: 2800000,  incomePerHr: 18500,  launderCapDay: 210000 },
    { tier: 3, cost: 6500000,  incomePerHr: 42000,  launderCapDay: 480000 },
  ] },
  { kind: 'hotel', name: 'Hotel', lvl: 42, tiers: [
    { tier: 1, cost: 3000000,  incomePerHr: 20000,  launderCapDay: 200000 },
    { tier: 2, cost: 7000000,  incomePerHr: 42000,  launderCapDay: 460000 },
    { tier: 3, cost: 16000000, incomePerHr: 95000,  launderCapDay: 1050000 },
  ] },
  { kind: 'casino', name: 'Casino', lvl: 58, tiers: [
    { tier: 1, cost: 8000000,  incomePerHr: 48000,  launderCapDay: 500000 },
    { tier: 2, cost: 18000000, incomePerHr: 100000, launderCapDay: 1150000 },
    { tier: 3, cost: 40000000, incomePerHr: 210000, launderCapDay: 2600000 },
  ] },
  { kind: 'newsstand', name: 'Corner Newsstand', lvl: 12, tiers: [
    { tier: 1, cost: 65000,    incomePerHr: 1000,   launderCapDay: 6000 },
    { tier: 2, cost: 150000,   incomePerHr: 1500,   launderCapDay: 14000 },
    { tier: 3, cost: 350000,   incomePerHr: 2800,   launderCapDay: 32000 },
  ] },
];
export const businessOf: DomainValue = (kind: DomainValue) => BUSINESSES.find((b: DomainValue) => b.kind === kind) || null;
export const businessTierOf: DomainValue = (kind: DomainValue, tier = 1) => businessOf(kind)?.tiers.find((t: DomainValue) => t.tier === Number(tier)) || null;
export const businessMaxTier = (kind: DomainValue) => businessOf(kind)?.tiers.length || 0;

export const BUSINESS_EMPIRE: DomainValue = {
  LAUNDERER_RANKS: [
    { at: 0, name: 'Bagman' }, { at: 1_000_000, name: 'The Washman' }, { at: 20_000_000, name: 'The Rinse Cycle' },
    { at: 200_000_000, name: 'The Cleaner' }, { at: 2_000_000_000, name: 'The Bleach King' }, { at: 20_000_000_000, name: 'The Holy See' },
  ],
  SPEC_OMR: 240, // $OMR burned to specialize / re-specialize a MAX-TIER front (deflationary sink)
  SPECS: {
    accountant: { name: 'The Accountant', scrutinyMult: 0.5, upkeepMult: 0.90, produceBonusQty: 1,
      desc: 'Halves front income scrutiny, cuts pad upkeep 10%, and yields +1 bonus workshop material.' },
    fortress: { name: 'The Fortress', defBonus: 40, extortDefBonus: 15,
      desc: '+40 hostile takeover defense and +15 shakedown/robbery defense.' },
    fixer: { name: 'The Fixer', fineMult: 0.5, decayMult: 2, repairMult: 0.65,
      desc: 'Halves Bureau raid fines, cools scrutiny 2x faster, and cuts arson repair costs 35%.' },
  },
  SET_FRONTMAN: 'The Front Man',   // own all 5 kinds (read-derived completion title)
  SET_MOGUL: 'The Mogul',          // own all 5 at max tier
  TAKEOVER: { FEE: 500_000, CD_MS: 24 * 3600 * 1000, HEAT: 12, MIN_LEVEL: 20, BASE_P: 0.4, MIN_P: 0.1, MAX_P: 0.85, STAT_SCALE: 120 },
};
export const launderRankOf = (v: DomainValue) => {
  let r = BUSINESS_EMPIRE.LAUNDERER_RANKS[0];
  for (const t of BUSINESS_EMPIRE.LAUNDERER_RANKS) if (Number(v || 0) >= t.at) r = t; return r;
};
export const frontTitles = (businesses: DomainValue = []) => {
  const premier = BUSINESSES.filter((b: DomainValue) => b.lvl >= 15);
  const kinds = new Set(businesses.map((b: DomainValue) => b.kind));
  const titles: DomainValue[] = [];
  if (premier.every((b: DomainValue) => kinds.has(b.kind))) titles.push(BUSINESS_EMPIRE.SET_FRONTMAN);
  if (premier.every((b: DomainValue) => businesses.some((x: DomainValue) => x.kind === b.kind && Number(x.tier) >= businessMaxTier(b.kind)))) titles.push(BUSINESS_EMPIRE.SET_MOGUL);
  return titles;
};
export const businessAssessedValue = (kind: DomainValue, tier: DomainValue) => {
  const b = businessOf(kind); if (!b) return 0;
  return b.tiers.filter((t: DomainValue) => t.tier <= Number(tier)).reduce((a: DomainValue, t: DomainValue) => a + t.cost, 0);
};
export const HITMAN_RANKS = [
  { at: 0, title: 'Associate' },      // hasn't made his bones yet
  { at: 50, title: 'Button Man' },
  { at: 250, title: 'Mechanic' },
  { at: 1000, title: 'Ghost' },
  { at: 5000, title: 'The Undertaker' },
];
export const hitmanRankOf = (rep = 0) => { let r = HITMAN_RANKS[0]; for (const h of HITMAN_RANKS) if (rep >= h.at) r = h; return r; };
export const NPC_HITMEN = [
  { id: 'legbreaker', name: 'Leg-Breaker', cost: 50000, base: 0.25, desc: 'Cheap muscle. More enthusiasm than aim.' },
  { id: 'journeyman', name: 'Journeyman', cost: 250000, base: 0.40, desc: 'Does clean work, most of the time.' },
  { id: 'professional', name: 'The Professional', cost: 1000000, base: 0.55, desc: 'Expensive. Worth it. Ask around — you can\'t.' },
];
export const npcHitmanOf = (id: DomainValue) => NPC_HITMEN.find((n: DomainValue) => n.id === id);

// ── THE PORTFOLIO — RETIRED (D11, founder-directed 2026-08-05; src/portfolio.js is the record) ──
export const PORTFOLIO = {
  SCRUTINY_MIN_OMR: 6000, SCRUTINY_HEAT: 12, SCRUTINY_WINDOW_MS: 24 * 3600 * 1000,
};
// ── THE TREASURY & THE VAULT (omerta-stock-layer-retirement.md) ────────────────────────────────
export const TREASURY = {
  FEE_TREASURY_BPS: () => Number(process.env.FEE_RWA_BPS ?? 1000), // 10% of gameplay fees → the treasury ledger. Env name kept: renaming it would silently reset a configured deploy to the default.
  CLAIM_MIN_OMR: 150,          // floor on a claim — below this the round6 grid and the ledger row cost more than the claim is worth
  CLAIM_DAILY_OMR: 12000,      // per-ACCOUNT rolling-window cap: one house cannot sweep the vault in a day
  CLAIM_WINDOW_MS: 86400000,  // the bucket refills continuously over 24h (the D3 wash-cap shape)
  ORACLE_MAX_AGE_MS: 172800000, // 48h. Older than this and the vault REFUSES rather than guessing.
  CLAIM_PREMIUM_BPS: 500,     // +5% over spot. The vault is not a market maker: it should never hand

  KEEPER_MAX_PRICE_JUMP: 2,      // refuse a fill above this × the last real print for that ticker
  KEEPER_MIN_PRICE_FRAC: 0.2,    // …and below this × it. A rate an order of magnitude cheap is a
  KEEPER_MAX_PRICE_AGE_MS: 2592000000, // 30d. A stale print does NOT earn a wider bound — it earns a
};
{
  const vig = Number(process.env.VIG_BPS || 6000), tre = TREASURY.FEE_TREASURY_BPS();
  const community = Number(process.env.FEE_COMMUNITY_BPS ?? 0);
  if (vig + tre + community > 10000)
    throw new Error(`VIG_BPS (${vig}) + FEE_RWA_BPS (${tre}) + FEE_COMMUNITY_BPS (${community}) exceed 10000 — the fee split would book >100% of each real payment as revenue.`);
}
// ── THE WIRE — the intelligence terminal (design omerta-the-wire-and-revenue-design.md) ──
export const WIRE = {
  TAP_OMR: 48, TAP_MS: 12 * 3600 * 1000, TAP_MAX: 5, // place a wire: cost, window, concurrent cap
  SWEEP_OMR: 30,                                     // sweep your lines clean of bugs
  SUB_OMR: 72, SUB_MS: 7 * 24 * 3600 * 1000,        // the Street Wire premium feed: cost, window (== SUB_TIERS[0], kept for back-compat)
  SUB_TIERS: [
    { tier: 1, name: 'Street Wire',    omr: 72, ms: 7 * 24 * 3600 * 1000, watchSlots: 0, warRoom: false }, // the feed: forecast + threats + tape
    { tier: 2, name: 'The Wire Room',  omr: 180, ms: 7 * 24 * 3600 * 1000, watchSlots: 2, warRoom: true },  // + the war room + 2 standing watches
    { tier: 3, name: 'The Switchboard',omr: 360, ms: 7 * 24 * 3600 * 1000, watchSlots: 5, warRoom: true },  // + 5 standing watches
  ],
  TRACE_OMR: 90,                                    // THE BUG TRACE — sweep NAMES the watchers (counter-intel); free when clean
  DOSSIER_OMR: 120,                                  // THE DOSSIER — a one-shot deep read (kills/flags/role/who-they-tap; NO exact cash — banding holds)
  SPY_RANKS: [
    { min: 0, name: 'Eavesdropper', tapBonus: 0, discountBps: 0 },
    { min: 25, name: 'Wireman', tapBonus: 1, discountBps: 500 },
    { min: 100, name: 'Spymaster', tapBonus: 2, discountBps: 1000 },
    { min: 400, name: 'The Listener', tapBonus: 3, discountBps: 2000 },
    { min: 1500, name: 'The Oracle', tapBonus: 5, discountBps: 3000 },
  ],
  DISINFO_OMR: 60, DISINFO_MS: 12 * 3600 * 1000,   // plant false intel: any WIRETAP reading you gets cooked private signals for a window
  INFORMANT_OMR: 150, INFORMANT_MS: 7 * 24 * 3600 * 1000, INFORMANT_MAX: 3, // a standing HUMAN source: recurring retainer, deeper read, pierces disinfo
};
export const disinfoActive = (ch: DomainValue, now = Date.now()) => !!ch.disinfo_until && new Date(ch.disinfo_until).getTime() > now;
export const spyRankOf = (ops: DomainValue) =>
  [...WIRE.SPY_RANKS].reverse().find((r: DomainValue) => Number(ops) >= r.min) || WIRE.SPY_RANKS[0];
export const spyPerksOf = (ops: DomainValue) => { const r = spyRankOf(ops); return { tapBonus: r.tapBonus || 0, discountBps: r.discountBps || 0 }; };
export const intelCost = (base: DomainValue, ops: DomainValue) => Math.max(1, Math.floor(Number(base) * (1 - (spyPerksOf(ops).discountBps / 10000))));
export const wireActive = (ch: CharacterRecord, now = Date.now()) => !!ch.wire_until && new Date(ch.wire_until).getTime() > now;
export const wireTierOf = (ch: CharacterRecord, now = Date.now()) => (wireActive(ch, now) ? Math.max(1, Number(ch.wire_tier) || 1) : 0);
export const wireSubTier = (tier: DomainValue) => WIRE.SUB_TIERS.find((t: DomainValue) => t.tier === Number(tier)) || WIRE.SUB_TIERS[0];

// ── THE STORE (ETH revenue packages) — real-money purchases that grant ONLY non-§10.4 things
export const STORE: DomainValue = {
  SPLIT_BPS: Object.freeze({ founder: 5000, buyback: 2500, rwa: 1000, community: 1500 }),
  PACKAGES: [
    { sku: 'revive_3', name: 'Revive Bundle (3)', priceEth: 0.25, grant: { respawnTokens: 3 },
      blurb: 'Three pre-paid revives — a killing blow is absorbed, you keep everything.' },
    { sku: 'revive_5', name: 'Revive Bundle (5)', priceEth: 0.40, grant: { respawnTokens: 5 },
      blurb: 'Five pre-paid revives, the bulk rate.' },
    { sku: 'wire_month', name: 'The Street Wire (30d)', priceEth: 0.03, grant: { wireDays: 30, wireTier: 2 },
      blurb: 'A month on the War Room intelligence feed — forecasts, threat chatter, standing watches.' },
    { sku: 'season_pass', name: 'The Ledger (Season Pass)', priceEth: 0.05,
      grant: { passDays: 30, respawnTokens: 2, patron: true },
      blurb: 'A month as a made patron — the badge, two revives, and the season track.' },
    { sku: 'patron', name: "Patron's Ring", priceEth: 0.10, grant: { patron: true },
      blurb: 'A permanent patron badge — a quiet flex on every screen you appear.' },
    { sku: 'decor_deco', name: 'Art Deco Decor', priceEth: 0.02, grant: { cosmetic: 'deco' },
      blurb: 'A sunburst-and-chrome Art Deco fit-out for your club — pure style, no power.' },
    { sku: 'decor_gilded', name: 'Gilded Age Decor', priceEth: 0.04, grant: { cosmetic: 'gilded' },
      blurb: 'Gold leaf and crystal — the Gilded Age look. A cosmetic skin for the house.' },
    { sku: 'decor_midnight', name: 'Midnight Velvet Decor', priceEth: 0.06, grant: { cosmetic: 'midnight' },
      blurb: 'Deep velvet and low light — the Midnight room. Cosmetic only.' },
    { sku: 'cloud_shift_7d', name: 'Cloud Shift Pass (7d)', priceEth: 0.02, grant: { cloudShiftDays: 7 },
      blurb: 'Extends an autonomous agent account’s hosted server Cloud Shift window by 7 days at the standard 90s cadence — pure convenience, zero combat advantage.' },
    { sku: 'seal_frame_gold', name: 'Gilded Skill Seal Frame', priceEth: 0.03, grant: { cosmetic: 'seal_gold' },
      blurb: 'A gilded foil border for your 27-Skill Grid and public /skills share card — pure status, zero combat advantage.' },
    { sku: 'seal_frame_obsidian', name: 'Obsidian Syndicate Seal Frame', priceEth: 0.05, grant: { cosmetic: 'seal_obsidian' },
      blurb: 'A crimson-and-obsidian noir frame for your 27-Skill Grid and public /skills share card — pure status, zero combat advantage.' },
  ],
};
STORE.PLEX_PREMIUM_BPS = Number(process.env.STORE_PLEX_PREMIUM_BPS || 10000); // 1.0× the ETH-equivalent
STORE.PLEX_FLOOR_OMR_PER_ETH = Number(process.env.STORE_PLEX_FLOOR
  || PLEX_GENESIS_OMR_PER_ETH * STORE.PLEX_PREMIUM_BPS / 10000);
export const RETIRED_PACKAGES: DomainValue = {
  made_man: {
    priceEth: 0.01, grant: { mintCredits: 1 }, name: 'Made Man',
    why: 'Getting made has its own rail: pay the published fee on-chain, or earn a credit off the '
      + 'mission ladder, which grants one outright.',
    where: '/v1/character/mint',
  },
};
export const packageOf = (sku: DomainValue) => STORE.PACKAGES.find((p: DomainValue) => p.sku === sku) || null;
export const passActive = (a: DomainValue, now = Date.now()) => !!a?.pass_until && new Date(a.pass_until).getTime() > now;

export const PATRON = {
  TIERS: [
    { name: 'Friend', minEth: 0, plexDiscountBps: 0 },
    { name: 'Associate', minEth: 0.05, plexDiscountBps: 0 },
    { name: 'Benefactor', minEth: 0.25, plexDiscountBps: 0 },
    { name: 'Patron', minEth: 1.0, plexDiscountBps: 0 },
    { name: 'Grand Patron', minEth: 5.0, plexDiscountBps: 0 },
    { name: "The Family's Patron", minEth: 20.0, plexDiscountBps: 0 },
  ],
};
export const patronTierOf = (spentEth: DomainValue) => {
  let t = 0; for (let i = 0; i < PATRON.TIERS.length; i++) if (Number(spentEth || 0) >= PATRON.TIERS[i].minEth) t = i; return t;
};
export const patronTierName = (s: DomainValue) => PATRON.TIERS[patronTierOf(s)].name;

export const BONDS: DomainValue = {
  DISCOUNT_BPS: Number(process.env.BOND_DISCOUNT_BPS || 800),   // 8% bonus OMR (the incentive)
  MAX_DISCOUNT_BPS: 2000,                                       // 20% hard cap (a rogue-discount backstop)
  VEST_HOURS: Number(process.env.BOND_VEST_HOURS || 120),      // 5-day linear vest (the Olympus default)
  // ── THE FOUR-WAY ETH SPLIT (tokenomics v2 §4/§6, step 3) ──────────────────────────────────
  POL_BPS: Number(process.env.BOND_POL_BPS || 3750),           // 37.5% of bonded ETH → Protocol-Owned Liquidity
  VIG_BPS: Number(process.env.BOND_VIG_BPS || 2250),           // 22.5% → the Vig buyback (reserve + prizes)
  RWA_BPS: Number(process.env.BOND_RWA_BPS || 2500),           // 25% → the treasury (v2 §6 — primary inflow;
  DEV_BPS: Number(process.env.BOND_DEV_BPS || 1500),           // 15% → the dev wallet (founder revenue). sum 10000
  MIN_PRINCIPAL_ETH: 0.01,
};
export const bondPayout = (principalEth: DomainValue, price: DomainValue, discountBps: DomainValue) =>
  Math.round((Number(principalEth) * Number(price) / (1 - Number(discountBps) / 10000)) * 1e6) / 1e6;
(() => { const t = BONDS.POL_BPS + BONDS.VIG_BPS + BONDS.RWA_BPS + BONDS.DEV_BPS;
  if (t !== 10000) throw new Error(`BOND POL_BPS + VIG_BPS + RWA_BPS + DEV_BPS must sum to 10000 (got ${t})`); })();

// ── THE DEX SELL TAX (tokenomics v2 §5) — the OTHER float source ────────────────────────────────
// ── D1 (SIGNED 2026-08-05, founder: "Max fee for D1") — THE TRADE FEE, folded into OmertaHook ──

const sellTaxNum = (raw: string | undefined, fallback: number) =>
  (raw !== undefined && raw.trim() !== '' ? Number(raw) : fallback);

export const SELL_TAX = {
  BPS: sellTaxNum(process.env.SELL_TAX_BPS, 900),                // 9% on a sell (contract cap: 1000); '0' explicitly disables V1 sell tax
  DEV_BPS: sellTaxNum(process.env.SELL_TAX_DEV_BPS, 200),        // 2% of the trade → founder revenue
  RWA_BPS: sellTaxNum(process.env.SELL_TAX_RWA_BPS, 400),        // 4% → the treasury (was the stock float)
  LP_BPS: sellTaxNum(process.env.SELL_TAX_LP_BPS, 300),          // 3% → LP depth / buybacks. the three sum to BPS
  MAX_BPS: 1000,                                                 // OMR.sol's MAX_SELL_TAX_BPS — kept in lockstep
};

export const HOUSE_AGENT_SUBJECT_PREFIX = 'house_agent:';
export const isHouseAgentAccount = (
  acct: { auth_provider?: unknown; auth_subject?: unknown } | null | undefined,
): boolean => String(acct?.auth_provider || '') === 'agent'
  && String(acct?.auth_subject || '').startsWith(HOUSE_AGENT_SUBJECT_PREFIX);
export const houseAgentSqlCondition = (alias = 'a'): string =>
  `(COALESCE(${alias}.auth_provider, '') = 'agent' AND COALESCE(${alias}.auth_subject, '') LIKE '${HOUSE_AGENT_SUBJECT_PREFIX}%')`;
export const nonHouseAgentSqlFilter = (alias = 'a'): string =>
  `NOT ${houseAgentSqlCondition(alias)}`;
(() => {
  const community = Number(process.env.SELL_TAX_COMMUNITY_BPS ?? 0);
  const t = SELL_TAX.DEV_BPS + SELL_TAX.RWA_BPS + SELL_TAX.LP_BPS + community;
  if (t !== SELL_TAX.BPS) throw new Error(`SELL_TAX DEV+RWA+LP+COMMUNITY must sum to BPS ${SELL_TAX.BPS} (got ${t})`);
  if (SELL_TAX.BPS > SELL_TAX.MAX_BPS) throw new Error(`SELL_TAX.BPS ${SELL_TAX.BPS} exceeds the contract cap ${SELL_TAX.MAX_BPS}`); })();

// ── THE UNDERWRITER — the off-chain backer-prestige pillar layered over the chain bond. Purely
BONDS.ETH_SCORE_OMR = Number(process.env.BOND_ETH_SCORE_OMR || 30000);  // $OMR-equiv per bonded ETH for the STATUS score (deterministic, NOT the live oracle — the R1-Portfolio precedent)
BONDS.PLEDGE_MIN = Number(process.env.BOND_PLEDGE_MIN || 60);          // min in-game $OMR pledge
BONDS.LP_SCORE_PER_ETH_DAY = Number(process.env.BOND_LP_SCORE_PER_ETH_DAY || 300);
BONDS.BACKER_TIERS = [
  { min: 0, name: 'Depositor' }, { min: 600, name: 'Patron' }, { min: 6000, name: 'Underwriter' },
  { min: 60000, name: 'Financier' }, { min: 300000, name: 'Kingmaker' }, { min: 1500000, name: 'The Reserve' },
];
BONDS.CHARTER_TIERS = [
  { tier: 1, name: 'Bronze Charter', omr: 150 }, { tier: 2, name: 'Silver Charter', omr: 450 },
  { tier: 3, name: 'Gold Charter', omr: 1200 }, { tier: 4, name: 'Platinum Charter', omr: 3600 },
  { tier: 5, name: 'The Founding Charter', omr: 9000 },
];
export const underwriterScore = (bondedEth: DomainValue, pledgedOmr: DomainValue, lpEthDays = 0) =>
  Math.round((Number(bondedEth || 0) * BONDS.ETH_SCORE_OMR + Number(pledgedOmr || 0)
    + Number(lpEthDays || 0) * BONDS.LP_SCORE_PER_ETH_DAY) * 1e6) / 1e6;
export const backerTierOf = (score: DomainValue) => {
  let t = BONDS.BACKER_TIERS[0];
  for (const r of BONDS.BACKER_TIERS) if (Number(score || 0) >= r.min) t = r;
  return t;
};
export const nextBackerTier = (score: DomainValue) => BONDS.BACKER_TIERS.find((r: DomainValue) => r.min > Number(score || 0)) || null;
export const charterOf = (tier: DomainValue) => BONDS.CHARTER_TIERS.find((c: DomainValue) => c.tier === Number(tier)) || null;

// ── THE LEDGER — the Season Pass reward track. A daily-claim track (the genre-standard "battle
export const PASS: DomainValue = {
  TRACK: [
    { tier: 1, reward: { title: 'Ledger Initiate' } },
    { tier: 2, reward: { respawnTokens: 1 } },
    { tier: 3, reward: { energy: true } },
    { tier: 4, reward: { omr: 12 } },
    { tier: 5, reward: { title: 'Bag Man' } },
    { tier: 6, reward: { respawnTokens: 1 } },
    { tier: 7, reward: { energy: true } },
    { tier: 8, reward: { omr: 18 } },
    { tier: 9, reward: { title: 'The Bookkeeper' } },
    { tier: 10, reward: { respawnTokens: 2 } },
    { tier: 11, reward: { energy: true } },
    { tier: 12, reward: { title: 'Made of the Ledger', omr: 30 } }, // the capstone
  ],
};
export const passClaimMs = () => Number(process.env.PASS_CLAIM_MS ?? (20 * 3600 * 1000));
PASS.PRESTIGE_RANKS = [
  { name: 'First Season', min: 0 }, { name: 'Regular', min: 1 }, { name: 'Season Veteran', min: 3 },
  { name: 'Old Hand', min: 6 }, { name: 'Ledger Legend', min: 12 },
];
export const passPrestigeOf = (seasons: DomainValue) => {
  let r = 0; for (let i = 0; i < PASS.PRESTIGE_RANKS.length; i++) if (Number(seasons || 0) >= PASS.PRESTIGE_RANKS[i].min) r = i; return r;
};
(() => {
  const commHarvest = Number(process.env.HARVEST_COMMUNITY_BPS ?? 0);
  if (commHarvest > 10000)
    throw new Error(`HARVEST_COMMUNITY_BPS (${commHarvest}) exceeds 10000 — the treasury remainder in recordHarvestFee would go negative.`);
})();

export const LANDMARKS: DomainValue = {
  MIN_DEDICATE: 120, // the first-dedication floor; a takeover must strictly exceed the current flex
  MAX_PER_ACCOUNT: 2, // prevents a single legacy house from freezing all six district buffs indefinitely
  PLACES: {
    docks: 'The Harbor Gate', neon: 'The Neon Arch', foundry: 'The Ironworks Obelisk',
    brick: 'The Brickyard Monument', canal: 'The Canal Bridge', cathedral: 'The Cathedral Steps',
  },
};
export const landmarkOf = (districtId: DomainValue) =>
  (Object.prototype.hasOwnProperty.call(LANDMARKS.PLACES, districtId) ? LANDMARKS.PLACES[districtId] : null);

// ── THE SPEAKEASY: the social hub (omerta-speakeasy-design.md) ──
export const SPEAKEASY: DomainValue = {
  MIN_LEVEL: 15,             // a made man's venue
  OPEN_COST: 750000,         // $ to establish the club (a cash sink)
  INCOME_CAP_MS: 86400000,   // 24h base bar-take cap (the business pattern)
  UPKEEP_BPS: 2000,          // SIGN-OFF (net-EV): protection + wages come off the top of every collect (the business-'pad' 20% rate) — the bar take is no longer a risk-free faucet; a §10.4 speakeasy: cash sink
  VISIT_CD_MS: 3600000,      // 1h per-(patron,club) round cooldown
  NAME_OMR: 48,               // name the club ($OMR vanity burn)
  REGULAR_VISITS: 10,        // visits to become a "regular" (status)
  TIERS: [
    { tier: 0, name: 'The Backroom',  cost: 0,        incomePerHr: 8000,   prestige: 10 },  // as opened
    { tier: 1, name: 'The Lounge',    cost: 600000,   incomePerHr: 16000,  prestige: 30 },
    { tier: 2, name: 'The Blue Room', cost: 1800000,  incomePerHr: 34000,  prestige: 80 },
    { tier: 3, name: 'The Copa',      cost: 4500000,  incomePerHr: 68000,  prestige: 175 },
    { tier: 4, name: 'The Cathedral', cost: 11000000, incomePerHr: 130000, prestige: 375 },
  ],
  ROUNDS: [ // buying a round — CASH to the owner (taxed transfer) + a flex
    { id: 'round',    name: 'a round for the house', cost: 8000,  prestige: 1 },
    { id: 'topshelf', name: 'top-shelf all night',   cost: 40000, prestige: 4 },
  ],
  BOTTLES: [ // bottle service — $OMR, a PURE-STATUS deflationary burn (rides vanity:%), no owner cut
    { id: 'bottle',  name: 'bottle service',            omr: 18,  prestige: 12 },
    { id: 'magnum',  name: 'a magnum of champagne',     omr: 48,  prestige: 35 },
    { id: 'reserve', name: 'the reserve — top of the top', omr: 120, prestige: 90 },
  ],
  TABLE: { MIN_BET: 1000, MAX_BET: 100000, RAKE_BPS: 300, WIN_P: 0.48, NOTORIETY: 8 },
  ROUND_NOTORIETY: 2,          // a busy bar draws a little heat too
  RAID_THRESHOLD: 60, RAID_P_PER_MIN: 0.0025, RAID_FINE_RATE: 0.15, RAID_SHUT_MS: 7200000,
  NOTORIETY_DECAY_HR: 4, NOTORIETY_MAX: 100,
  PATRON_NOTORIETY_CAP: 24,
  SALE_MIN: 100000, SALE_MAX: 50000000,
  RENOWN: {
    CASH_PER: 10000, OMR_WEIGHT: 8, OWNER_WEIGHT: 0.5,
    RANKS: [
      { min: 0, name: 'Nobody' }, { min: 25, name: 'A Face' }, { min: 100, name: 'A Regular' },
      { min: 300, name: 'High Roller' }, { min: 800, name: 'Big Shot' }, { min: 2000, name: 'King of the Night' },
    ],
    STYLE_UNLOCKS: { house: 800, crown: 2000 },
  },
  DECOR_STYLES: { deco: 'Art Deco', gilded: 'Gilded Age', midnight: 'Midnight Velvet', house: 'House Favorite', crown: 'The Crown' },
  STANDOVER: { FEE: 250000, BASE_P: 0.35, STAT_SCALE: 400, MIN_P: 0.05, MAX_P: 0.75, HEAT: 15, CD_MS: 86400000 },
};
export const speakeasyTierOf: DomainValue = (tier: DomainValue) => SPEAKEASY.TIERS.find((t: DomainValue) => t.tier === Number(tier)) || null;
export const speakeasyRoundOf = (id: DomainValue) => SPEAKEASY.ROUNDS.find((r: DomainValue) => r.id === id) || null;
export const speakeasyBottleOf = (id: DomainValue) => SPEAKEASY.BOTTLES.find((b: DomainValue) => b.id === id) || null;
export const renownRankOf = (score: DomainValue) =>
  [...SPEAKEASY.RENOWN.RANKS].reverse().find((r: DomainValue) => Number(score) >= r.min) || SPEAKEASY.RENOWN.RANKS[0];
export const decorStyleOf = (id: DomainValue) =>
  (Object.prototype.hasOwnProperty.call(SPEAKEASY.DECOR_STYLES, id) ? SPEAKEASY.DECOR_STYLES[id] : null);
export const styleUnlockOf = (id: DomainValue) =>
  (Object.prototype.hasOwnProperty.call(SPEAKEASY.RENOWN.STYLE_UNLOCKS, id) ? SPEAKEASY.RENOWN.STYLE_UNLOCKS[id] : null);
export const assessedValueOf = (tier: DomainValue) => {
  let v = SPEAKEASY.OPEN_COST;
  for (const t of SPEAKEASY.TIERS) if (t.tier > 0 && t.tier <= Number(tier)) v += t.cost;
  return v;
};

export const BOXING = {
  MANAGER_MIN_LEVEL: 8,      // sign a fighter at level 8+
  RECRUIT_COST: 50000,       // signing bonus (a cash sink)
  STAT_MIN: 6, STAT_MAX: 14, // stats rolled at signing (power/chin/speed)
  STAT_CAP: 25,              // training ceiling per stat
  TRAIN_COST: 20000,         // per session (a cash sink)
  TRAIN_ENERGY: 8,
  TRAIN_GAIN: 1,             // +1 to the chosen stat per session
  MIN_STAKE: 5000, MAX_STAKE: 500000,
  RAKE_BPS: 500,             // 5% vig off the pot (half → the buyback pool, half burns — the casino:pvp rate)
  VARIANCE: 22,              // rng added to each fighter's score — enough for upsets, form still tells
  INJURY_MS: 14400000,      // 4h — a lost bout lays the fighter up
  STATS: ['power', 'chin', 'speed'],
  LEGEND_MIN_LVL: 10,        // (red-team R18) a PvP bout/main-event win only banks the manager LEGEND (boxing_wins, survives death) vs a loser at/above this level — anti-Sybil, the STABLE.LEGEND_MIN_LVL / RACES.WHEEL_MIN_LVL / npcHit-rookie-floor precedent (a status board can't be farmed against fresh alts). Sign-off lever.
  // ── STEP TWO ──
  STABLE_MAX: 3,             // fighters a manager can run at once (the stable)
  EXHIBITION_CD_MS: 6*3600*1000, // 6h per-fighter cooldown on NPC exhibition bouts
  BOUT_CD_MS: 5 * 60 * 1000, // both fighters rest after every PvP bout
  NPC_TIERS: [
    { id: 'clubfighter', name: 'Club Fighter',  form: 26, fee: 3000,  purse: 9000 },
    { id: 'journeyman',  name: 'Journeyman',    form: 42, fee: 15000, purse: 26000 },
    { id: 'gatekeeper',  name: 'The Gatekeeper', form: 62, fee: 45000, purse: 78000 },
  ],
  RANKS: [
    { min: 0, name: 'Prospect' }, { min: 3, name: 'Contender' }, { min: 8, name: 'Ranked' },
    { min: 15, name: 'Champion' }, { min: 30, name: 'Hall of Famer' },
  ],
  LEGEND_RANKS: [
    { min: 0, name: 'Unknown' }, { min: 10, name: 'Cornerman' }, { min: 25, name: 'Fight Fixer' },
    { min: 60, name: 'Boxing Kingpin' }, { min: 120, name: 'The Don of the Ring' },
  ],
  // ── STEP THREE — THE MAIN EVENT (spectator betting) ──
  MAIN_EVENT_MS: 30 * 60 * 1000,   // the betting window (MAIN_EVENT_MS env override is TEST-ONLY)
  BET_MIN: 500, BET_MAX: 250000,   // a single spectator bet's bounds (CASH only)
  BET_RAKE_BPS: 800,
  // ── STEP FOUR — BELT DEFENSE (pure status, no §10.4) ──
  DEFENSE_MS: 7 * 24 * 60 * 60 * 1000, // 7 days to defend or forfeit
  // ── STEP FIVE — THE CALLOUT (the mandatory #1-contender challenge; pure status, no §10.4) ──
  CALLOUT_MS: 48 * 60 * 60 * 1000,   // the champ's window to accept a callout (CALLOUT_MS env is TEST-ONLY)
};
export const boxerRankOf = (wins: DomainValue) =>
  [...BOXING.RANKS].reverse().find((r: DomainValue) => Number(wins) >= r.min) || BOXING.RANKS[0];
export const boxerLegendOf = (wins: DomainValue) =>
  [...BOXING.LEGEND_RANKS].reverse().find((r: DomainValue) => Number(wins) >= r.min) || BOXING.LEGEND_RANKS[0];
export const npcBoxerOf = (id: DomainValue) => BOXING.NPC_TIERS.find((t: DomainValue) => t.id === id) || null;

// ── THE STABLE (own the dogs & the ponies) — the ownership layer under The Track's betting card.
export const STABLE: DomainValue = {
  MIN_LEVEL: 6,                       // a track owner's game, opens after the early loop
  STAT_CAP: 25,                       // training ceiling per stat
  TRAIN_COST: 15000, TRAIN_ENERGY: 8, TRAIN_GAIN: 1,   // a session: +1 to the chosen stat
  STATS: ['speed', 'stamina', 'heart'],
  STABLE_MAX: 3,                      // racers you can run at once — aligned with BOXING.STABLE_MAX
  MIN_STAKE: 5000, MAX_STAKE: 500000, // PvP match-race wager bounds
  RAKE_BPS: 500,                      // 5% vig off the match pot (half → buyback, half burns — casino:pvp)
  VARIANCE: 22,                       // rng added to each racer's form — enough for upsets
  INJURY_MS: 4 * 3600 * 1000,         // a lost race lays the animal up 4h
  CIRCUIT_CD_MS: 6 * 3600 * 1000,     // per-racer cooldown on the PvE circuit
  MATCH_CD_MS: 5 * 60 * 1000,         // both racers rest after every PvP match
  LEGEND_MIN_LVL: 10,                 // a PvP match-race win only banks the owner LEGEND (racer_wins) vs a loser at/above this level (anti-Sybil — the RACES.WHEEL_MIN_LVL/npcHit-rookie-floor precedent; a status board can't be farmed against fresh alts). Sign-off lever.
  KINDS: {
    dog:   { name: 'Greyhound', cost: 30000,  statMin: 5, statMax: 12 },
    horse: { name: 'Racehorse', cost: 120000, statMin: 7, statMax: 15 },
  },
  MEETS: {
    dog: [
      { id: 'maiden', name: 'Maiden Sprint',  form: 24, fee: 2000,  purse: 6000 },
      { id: 'graded', name: 'Graded Stakes',  form: 40, fee: 12000, purse: 22000 },
      { id: 'derby',  name: 'The City Derby',  form: 60, fee: 40000, purse: 70000 },
    ],
    horse: [
      { id: 'maiden',    name: 'Maiden Special', form: 28, fee: 5000,  purse: 15000 },
      { id: 'allowance', name: 'Allowance',      form: 46, fee: 22000, purse: 42000 },
      { id: 'goldcup',   name: 'The Gold Cup',   form: 68, fee: 65000, purse: 115000 },
    ],
  },
  RANKS: [
    { min: 0, name: 'Unraced' }, { min: 3, name: 'Winner' }, { min: 8, name: 'Stakes Winner' },
    { min: 15, name: 'Champion' }, { min: 30, name: 'Triple Crown' },
  ],
  LEGEND_RANKS: [
    { min: 0, name: 'Railbird' }, { min: 10, name: 'Owner' }, { min: 25, name: 'The Silks' },
    { min: 60, name: 'Racing Baron' }, { min: 120, name: 'Lord of the Turf' },
  ],
  // ── STEP TWO ──
  BREED_COST: 60000, BREED_INHERIT: 0.6, BREED_VARIANCE: 5,
  STAKES: { BUYIN: 20000, REGISTER_MS: 30 * 60 * 1000, MIN_ENTRANTS: 3, RAKE_BPS: 500, PAYOUTS: [0.6, 0.3, 0.1] },
};
export const stableKindOf = (kind: DomainValue) => (Object.prototype.hasOwnProperty.call(STABLE.KINDS, kind) ? STABLE.KINDS[kind] : null);
export const stableMeetOf = (kind: DomainValue, id: DomainValue) =>
  (Object.prototype.hasOwnProperty.call(STABLE.MEETS, kind) ? STABLE.MEETS[kind] : []).find((m: DomainValue) => m.id === id) || null;
export const racerRankOf = (wins: DomainValue) =>
  [...STABLE.RANKS].reverse().find((r: DomainValue) => Number(wins) >= r.min) || STABLE.RANKS[0];
export const racerLegendOf = (wins: DomainValue) =>
  [...STABLE.LEGEND_RANKS].reverse().find((r: DomainValue) => Number(wins) >= r.min) || STABLE.LEGEND_RANKS[0];

export const RACES = {
  MIN_LEVEL: 3,                        // a wheelman's game, open early
  VARIANCE: 40,                        // the road is fickle — rand(0,VARIANCE) added to each side
  TUNE_POWER: 15, TUNE_MAX: 5, TUNE_COST: 25000,   // engine tune: +power per level, capped, a cash sink
  NOS_COST: 8000, NOS_MAX: 3, NOS_POWER: 60,
  SPEED_DIV: 2, DMG_PEN_DIV: 4,        // driver speed/2 into power; damage/4 off it
  CD_MS: 2 * 60 * 60 * 1000,           // 2h per-driver cooldown (RACE_CD_MS env overrides for tests) — bounds the PvE faucet to boxing-exhibition parity
  LOSS_DMG: 8,                         // a lost race dings the car (the existing damage mechanic — repair is a real cost on a loss)
  RAKE_BPS: 500,                       // PvP: 5% off the pot (half → street tax/buyback, half burns — casino:pvp)
  WAGER_MIN: 500, WAGER_MAX: 250000,
  WHEEL_MIN_LVL: 10,                   // a PvP WHEEL win only counts vs a loser at/above this level (anti-Sybil — the WANTED_MIN_LVL/npcHit-rookie-floor precedent; a status board can't be farmed against fresh alts). Sign-off lever.
  TIERS: [
    { id: 'backalley', name: 'Back-Alley Sprint', minLvl: 3,  fieldPower: 45,  fee: 2000,  purse: 3200 },
    { id: 'midnight',  name: 'Midnight Run',       minLvl: 12, fieldPower: 140, fee: 8000,  purse: 13000 },
    { id: 'grandprix', name: 'The Ghost Circuit',  minLvl: 30, fieldPower: 320, fee: 30000, purse: 48000 },
  ],
  RANKS: [
    { min: 0, name: 'Sunday Driver' }, { min: 10, name: 'Street Racer' }, { min: 40, name: 'The Wheelman' },
    { min: 120, name: 'King of the Strip' }, { min: 400, name: 'The Phantom' },
  ],
  GP: {
    MIN_LEVEL: 12,             // the big race — a made wheelman's game
    BUYIN: 25000,              // cash escrowed per entry
    RAKE_BPS: 500,             // 5% off the pool at settle (half → street tax, half burns — the casino:pvp/tourney split)
    MIN_ENTRANTS: 3,           // fewer live runners → the whole field is refunded
    PAYOUTS: [0.6, 0.3, 0.1],  // top-3 split (renormalized to the field so the edge stays the rake at any turnout)
    REGISTER_MS: 30 * 60 * 1000, // registration window (GRAND_PRIX_MS env overrides for tests — the SEARCH_MS pattern)
  },
};
export const raceTierOf = (id: DomainValue) => RACES.TIERS.find((t: DomainValue) => t.id === id) || null;
export const raceRankOf = (wins: DomainValue) =>
  [...RACES.RANKS].reverse().find((r: DomainValue) => Number(wins) >= r.min) || RACES.RANKS[0];
export const carPower = (modelId: DomainValue, trimId: DomainValue, tune = 0, speed = 0, dmg = 0, rarity = 'common') =>
  Math.max(1, rarityBoost(Math.floor(Math.sqrt(carVal(modelId, trimId))), rarity)
    + Number(tune) * RACES.TUNE_POWER + Math.floor(Number(speed) / RACES.SPEED_DIV)
    - Math.floor(Number(dmg) / RACES.DMG_PEN_DIV));

// ── THE PORT — maritime smuggling (omerta-the-port-design.md) ──
export const PORT: DomainValue = {
  MIN_LEVEL: 6, DISTRICT: 'docks', FLEET_MAX: 5, RESALE_BPS: 6000, // boats resell at 60% of cost
  ESCORT_COST: 15000, ESCORT_DEF: 25,          // hire an escort: a cash sink that subtracts from interdiction
  INTERDICT_MIN: 0.03, INTERDICT_MAX: 0.85, FINE_RATE: 0.5, SINK_P: 0.15, // Coast Guard: caught-odds clamp, fine, boat-loss sub-roll
  RUN_HEAT: 6, BUST_HEAT: 25,                   // heat drawn on launch / on a bust
  SUPPLY_CAP_DAY: 400000,                       // rolling-24h cap on contraband COST sourced — the D3 wash-cap bound on the faucet (sim-tuned to boxing/territory parity)
  BOATS: [
    { id: 'dinghy',    name: 'Harbor Dinghy',      cost: 40000,    hold: 20,  speed: 25 },
    { id: 'skiff',     name: "Runner's Skiff",     cost: 150000,   hold: 50,  speed: 45 },
    { id: 'trawler',   name: 'Converted Trawler',  cost: 500000,   hold: 120, speed: 40 },
    { id: 'cutter',    name: 'Fast Cutter',        cost: 1500000,  hold: 200, speed: 75 },
    { id: 'freighter', name: 'Coastal Freighter',  cost: 5000000,  hold: 500, speed: 35 }, // huge hold, slow — high-variance
    { id: 'cigarette', name: 'Cigarette Boat',     cost: 12000000, hold: 160, speed: 120 }, // the evasion king
  ],
  ROUTES: [
    { id: 'coastal',   name: 'Coastal Hop',  minLvl: 6,  buy: 120, sell: 200,  patrol: 30,  ms: 60 * 60 * 1000,  minSpeed: 0 },  // ×1.67, safe
    { id: 'openwater', name: 'Open Water',   minLvl: 16, buy: 350, sell: 640,  patrol: 90,  ms: 90 * 60 * 1000,  minSpeed: 40 }, // ×1.83, medium
    { id: 'deeprun',   name: 'The Deep Run', minLvl: 32, buy: 900, sell: 2700, patrol: 150, ms: 150 * 60 * 1000, minSpeed: 70 }, // ×3.0, high-variance
  ],
};
export const boatOf = (id: DomainValue) => PORT.BOATS.find((b: DomainValue) => b.id === id) || null;
export const portRouteOf = (id: DomainValue) => PORT.ROUTES.find((r: DomainValue) => r.id === id) || null;
export const boatResale = (kind: DomainValue) => Math.floor((boatOf(kind)?.cost || 0) * PORT.RESALE_BPS / 10000);
export const interdictChance = (route: DomainValue, boat: DomainValue, escort: DomainValue, patrolMod = 0) => Math.max(PORT.INTERDICT_MIN,
  Math.min(PORT.INTERDICT_MAX, (route.patrol + patrolMod - (boat?.speed || 0) - (escort ? PORT.ESCORT_DEF : 0)) / 100));
PORT.STEP2 = {
  HULL_STEP: 15, ENGINE_STEP: 8, UPGRADE_MAX: 5,        // +cargo / +knots per level, capped like car tune
  UPGRADE_BASE: 30000,                                  // cost = BASE × (level+1) × boat-tier multiple (bigger hulls cost more)
  PIRATE_MIN_LEVEL: 10, PIRATE_ENERGY: 12, PIRATE_AMMO: 4, PIRATE_HEAT: 15,
  PIRATE_TAKE_BPS: 6000,                                // 60% of the seized cargo's landing value; the rest scatters
  ESCORT_VS_PIRATE: 30, FAIL_HOSP_MS: 30 * 60 * 1000,   // an escort fights pirates too; a repelled pirate is laid up
};
export const effHold = (boat: DomainValue, spec: DomainValue) => rarityBoost(spec?.hold || 0, boat?.rarity)
  + (Number(boat?.hull) || 0) * PORT.STEP2.HULL_STEP;
export const effSpeed = (boat: DomainValue, spec: DomainValue) => rarityBoost(spec?.speed || 0, boat?.rarity)
  + (Number(boat?.engine) || 0) * PORT.STEP2.ENGINE_STEP;
export const boatUpgradeCost = (boat: DomainValue, spec: DomainValue, part: DomainValue) => {
  const lvl = Number(part === 'hull' ? boat?.hull : boat?.engine) || 0;
  const tier = Math.max(1, Math.round((spec?.cost || 0) / 500000));   // ~1 (dinghy) … ~24 (cigarette)
  return PORT.STEP2.UPGRADE_BASE * (lvl + 1) * Math.max(1, Math.min(tier, 12));
};
// ── THE PORT step three: THE SMUGGLER'S LEGEND + THE HARBORMASTER (docks-holder toll) ──
PORT.STEP3 = {
  TOLL_BPS: 500,   // 5% of a clean landing to the family that HOLDS the docks (the convoy-toll twin); NPC-held / your own = free
  LEGEND_RANKS: [
    { at: 0, title: 'Deckhand' }, { at: 250000, title: 'Runner' }, { at: 2000000, title: 'Smuggler' },
    { at: 10000000, title: 'Blockade Runner' }, { at: 50000000, title: 'The Baron of the Bay' },
    { at: 200000000, title: 'The Kingpin of the Coast' },
  ],
};
export const portRankOf = (smuggled: DomainValue) => {
  let cur = PORT.STEP3.LEGEND_RANKS[0];
  for (const r of PORT.STEP3.LEGEND_RANKS) if (Number(smuggled || 0) >= r.at) cur = r;
  return cur;
};
PORT.STEP4 = {
  FENCE_LO: 0.85, FENCE_SPAN: 0.40,   // the fence pays BOOK VALUE × a multiplier drifting 0.85–1.25 (mean ~1.05)
  BERTH_COST: 500000, BERTH_MAX: 3,   // a rented harbor slip: +1 fleet cap, one-time cash sink, capped
};
export const fenceMultOf = (day = dayOf()) => PORT.STEP4.FENCE_LO + hash01('fence:' + day + ':' + MARKET_SEED) * PORT.STEP4.FENCE_SPAN;
PORT.STEP5 = {
  BUST_EXPOSURE: 25,
  CONTRA_LOOT_RATE: 0.5,
};

// ── TIER C — ROUTE NOTORIETY + THE SMUGGLER'S REPUTATION (omerta-transport-depth-design.md) ──
export const NOTORIETY = {
  GAIN: 8,             // +heat per depart (convoy) / launch (port) on that same lane
  DECAY_PER_HR: 4,     // lazy cool-down toward 0 (a lane you leave alone goes quiet in ~10h from the cap)
  MAX: 40,             // heat cap on one lane
  CONVOY_DEF_PER: 0.6, CONVOY_DEF_CAP: 24,   // a hot land lane SHEDS guard def (bandits have it cased): −def per point, capped
  PORT_P_PER: 0.004,   PORT_P_CAP: 0.16,     // a hot sea lane DRAWS the Coast Guard: +interdiction p per point, capped
  REP_DECAY_TIER: 1, REP_DECAY_MULT: 2,      // T1 (Teamster/Runner, ≥$250k): your lanes cool 2× faster
  REP_TOLL_TIER: 2,  REP_TOLL_MULT: 0.5,     // T2 (Dispatcher/Smuggler, ≥$2M): the docks toll you at half (a known face)
  REP_GAIN_TIER: 3,  REP_GAIN_MULT: 0.5,     // T3 (Freight Boss/Blockade Runner, ≥$10M): low profile — lanes heat half as fast
};
export const haulerTierOf = (v: DomainValue) => CONVOY.HAULER_RANKS.reduce((t: DomainValue, r: DomainValue, i: DomainValue) => (Number(v || 0) >= r.at ? i : t), 0);
export const smugglerTierOf = (v: DomainValue) => PORT.STEP3.LEGEND_RANKS.reduce((t: DomainValue, r: DomainValue, i: DomainValue) => (Number(v || 0) >= r.at ? i : t), 0);
export const notorietyNow = (stored: DomainValue, notedAt: DomainValue, decayMult = 1) =>
  Math.max(0, Number(stored || 0) - (notedAt ? Math.max(0, (Date.now() - new Date(notedAt).getTime()) / 3600000) : 0) * NOTORIETY.DECAY_PER_HR * decayMult);
export const smuggleRepPerks = (tier: DomainValue) => ({
  tier: Number(tier) || 0,
  decayMult: (Number(tier) || 0) >= NOTORIETY.REP_DECAY_TIER ? NOTORIETY.REP_DECAY_MULT : 1,
  tollMult:  (Number(tier) || 0) >= NOTORIETY.REP_TOLL_TIER  ? NOTORIETY.REP_TOLL_MULT  : 1,
  gainMult:  (Number(tier) || 0) >= NOTORIETY.REP_GAIN_TIER  ? NOTORIETY.REP_GAIN_MULT  : 1,
});

// ── THE ESTATE ("the compound"): the deep PERSONAL $OMR sink + a new "home" surface ──
// Tiers 1-3, Tier 1-3 features, and Tier 1-3 household staff also accept a heavy mid-game cash dual-rail
// (burning cash cleanly with zero $OMR prestige inflation); Tiers 4-6 & Galas remain $OMR-exclusive.
export const ESTATE: DomainValue = {
  NAME_OMR: 18, // name / rename your compound
  NAME_CASH: 150_000,
  CASH_MAX_TIER: 3,
  WAGE_CASH_PER_OMR: 8_500,
  TIERS: [
    { tier: 1, name: 'Safe House',        omr: 240,   cashCost: 1_500_000,  blurb: 'A room over a social club. It\'s a start.' },
    { tier: 2, name: 'Row House',         omr: 720,   cashCost: 5_000_000,  blurb: 'Your name on the deed. Respectable.' },
    { tier: 3, name: 'Uptown Brownstone', omr: 2100,  cashCost: 15_000_000, blurb: 'Doormen who forget what they see.' },
    { tier: 4, name: 'Country Estate',    omr: 5400,  blurb: 'Gates, dogs, and a long driveway.' },
    { tier: 5, name: 'The Compound',      omr: 15000, blurb: 'The kind of place they make movies about.' },
  ],
  FEATURES: [ // one-time unlocks; cosmetic + gameplay bridges. Tiers 1-3 dual-rail, Tiers 4-6 $OMR-exclusive.
    { id: 'trophy_room', name: 'Trophy Room',    omr: 360,  cashCost: 2_500_000, minTier: 2, blurb: 'Your rarest iron and finest guns, mounted.' },
    { id: 'wine_cellar', name: 'Wine Cellar',    omr: 240,  cashCost: 1_800_000, minTier: 2, blurb: 'Vintages older than most grudges.' },
    { id: 'garden',      name: 'Rose Garden',    omr: 180,  cashCost: 1_200_000, minTier: 2, blurb: 'Where quiet conversations happen.' },
    { id: 'show_garage', name: 'Show Garage',    omr: 480,  cashCost: 3_500_000, minTier: 3, blurb: 'Glass walls for the collection.' },
    { id: 'study',       name: 'The Study',      omr: 300,  cashCost: 2_200_000, minTier: 3, blurb: 'Leather, brass, and the family books.' },
    { id: 'chapel',      name: 'Private Chapel', omr: 600,  minTier: 4, blurb: 'Absolution, in-house.' },
    { id: 'vault',       name: 'The Vault',      omr: 900,  minTier: 4, blurb: 'What survives you sits behind a foot of steel.' },
    { id: 'panic_room',  name: 'Panic Room',     omr: 720,  minTier: 4, blurb: 'For when the doors come down.' },
    { id: 'ballroom',    name: 'Grand Ballroom', omr: 1200, minTier: 5, blurb: 'For weddings, wakes, and sit-downs.' },
    { id: 'menagerie',   name: 'The Menagerie',  omr: 1500, minTier: 5, blurb: 'A tiger. Because you can.' },
  ],
};
export const estateTierOf: DomainValue = (tier: DomainValue) => ESTATE.TIERS.find((t: DomainValue) => t.tier === Number(tier)) || null;
export const estateFeatureOf = (id: DomainValue) => ESTATE.FEATURES.find((f: DomainValue) => f.id === id) || null;
// ── ESTATE STEP TWO — THE STAFF & THE GALA (design omerta-deep-deferred-design.md §A) ──
ESTATE.STAFF = [
  { id: 'groundskeeper', name: 'Groundskeeper',     wageOmrDay: 3,  hireOmr: 30,  hireCash: 250_000,   wageCashDay: 25_500,  minTier: 1, blurb: 'The roses never say what they saw.' },
  { id: 'butler',        name: 'The Butler',        wageOmrDay: 6,  hireOmr: 60,  hireCash: 500_000,   wageCashDay: 51_000,  minTier: 2, blurb: 'Runs the house. Required to host a gala.' },
  { id: 'sommelier',     name: 'Sommelier',         wageOmrDay: 9,  hireOmr: 90,  hireCash: 750_000,   wageCashDay: 76_500,  minTier: 3, blurb: 'Pours vintages older than most grudges.' },
  { id: 'curator',       name: 'Curator',           wageOmrDay: 12, hireOmr: 120, hireCash: 1_000_000, wageCashDay: 102_000, minTier: 3, blurb: 'Keeps the trophies gleaming and the books straight.' },
  { id: 'house_capo',    name: 'Capo of the House', wageOmrDay: 18, hireOmr: 180, minTier: 4, blurb: 'Security, discretion, and a very short memory.' },
];
ESTATE.STAFF_WALK_MS = 7 * 24 * 3600 * 1000;   // arrears older than this → the staff WALK (bounds owed)
ESTATE.GALA_OMR = 90;                           // × the estate tier — the host's burn
ESTATE.GALA_MIN_TIER = 2;                       // a Row House can host; a Safe House can't
ESTATE.GALA_MS = 4 * 3600 * 1000;               // the open-doors window
export const estateStaffOf = (id: DomainValue) => ESTATE.STAFF.find((s: DomainValue) => s.id === id) || null;
ESTATE.TIERS.push({ tier: 6, name: 'The Palazzo', omr: 36000, blurb: 'A city block that answers to your name.' });
ESTATE.FEATURES.push(
  { id: 'gallery',     name: 'The Gallery',     omr: 1800, minTier: 5, blurb: 'Your auction trophies, lit and labelled.' },
  { id: 'observatory', name: 'The Observatory', omr: 2100, minTier: 6, blurb: 'You watch the whole city from up here.' });
ESTATE.STAFF.push(
  { id: 'archivist', name: 'The Archivist', wageOmrDay: 24, hireOmr: 240, minTier: 5, blurb: 'Keeps the provenance and the collection catalog.' });

// ── THE AUCTION HOUSE ("the sit-down"): the COMPETITIVE, RECURRING $OMR sink ──
export const AUCTION: DomainValue = {
  LOTS_PER_WEEK: 3,
  MIN_RAISE_BPS: 500, // a raise must beat the standing bid by ≥ 5%
  ARCHETYPES: [
    { id: 'plate',    name: 'Numbered Vanity Plate', min: 20,  blurb: 'A single-digit plate. Everyone knows what it cost.' },
    { id: 'watch',    name: "A Dead Don's Watch",    min: 30,  blurb: 'Still keeps perfect time.' },
    { id: 'pistol',   name: 'Engraved Sidearm',      min: 40,  blurb: 'A one-off, gold-inlaid. Never fired, always shown.' },
    { id: 'ring',     name: "A Made Man's Ring",     min: 60,  blurb: 'Heavy gold. It opens doors.' },
    { id: 'painting', name: 'A Stolen Masterwork',   min: 100, blurb: 'It "fell off a truck" at the Met.' },
    { id: 'car',      name: 'A Concours Classic',    min: 150, blurb: 'Too beautiful to drive. So you don\'t.' },
  ],
};
export const auctionArchetypeOf = (id: DomainValue) => AUCTION.ARCHETYPES.find((a: DomainValue) => a.id === id) || null;
// ── THE AUCTION HOUSE Tier-4 (the deepening) ──
AUCTION.RARE_ARCHETYPES = [
  { id: 'crown',  name: "A Deposed King's Crown", min: 400,  rarity: 'legendary', blurb: 'It sat on a real head, once.' },
  { id: 'ledger', name: 'The Original Ledger',    min: 600,  rarity: 'legendary', blurb: 'Every debt the old city owed, in one book.' },
  { id: 'idol',   name: 'The Golden Idol',        min: 1000, rarity: 'legendary', blurb: 'Solid. Cursed, they say. You keep it anyway.' },
];
AUCTION.CONSIGN = {
  FEE_OMR: 12,             // the anti-spam listing fee (BURNS — auction:consign:fee)
  TAKE_BPS: 500,          // the house cut on a sale (5%, BURNS — auction:take)
  MIN_RESERVE: 10, MAX_RESERVE: 100000,
  MAX_LIVE: 3,            // concurrent live consignments per seller (the MAX_LISTINGS precedent)
  MS: 48 * 3600 * 1000,   // the block window
  MIN_RAISE_BPS: AUCTION.MIN_RAISE_BPS,
};
AUCTION.SETS = [
  { id: 'full_house', name: 'The Full House',         need: ['plate', 'watch', 'pistol', 'ring', 'painting', 'car'] },
  { id: 'trove',      name: "The Collector's Trove",  need: ['crown', 'ledger', 'idol'] },
];
AUCTION.COLLECTOR_RANKS = [
  { min: 0, name: 'Onlooker' }, { min: 100, name: 'Aficionado' }, { min: 500, name: 'Connoisseur' },
  { min: 2000, name: 'The Curator' }, { min: 8000, name: 'The Grandee' }, { min: 25000, name: 'The Medici' },
];
export const collectorRankOf = (sunk: DomainValue) => {
  let r = AUCTION.COLLECTOR_RANKS[0];
  for (const t of AUCTION.COLLECTOR_RANKS) if (Number(sunk || 0) >= t.min) r = t; return r;
};
export const collectionSetsOf = (winRows: DomainValue) => {
  const have = new Set((winRows || []).map((w: DomainValue) => w.archetype));
  return AUCTION.SETS.map((s: DomainValue) => {
    const got = s.need.filter((a: DomainValue) => have.has(a));
    return { id: s.id, name: s.name, have: got.length, total: s.need.length, complete: got.length === s.need.length,
      missing: s.need.filter((a: DomainValue) => !have.has(a)) };
  });
};
export const auctionRareOf = (id: DomainValue) => AUCTION.RARE_ARCHETYPES.find((a: DomainValue) => a.id === id) || null;
export const auctionLotsOf = (week = weekOf()) => {
  const lots: DomainValue[] = [];
  for (let slot = 0; slot < AUCTION.LOTS_PER_WEEK; slot++) {
    const a = AUCTION.ARCHETYPES[Math.floor(hash01(`auction:${week}:${slot}:${MARKET_SEED}`) * AUCTION.ARCHETYPES.length) % AUCTION.ARCHETYPES.length];
    lots.push({ id: `${week}:${slot}`, week, slot, archetype: a.id, name: a.name, serial: `W${week}-${slot + 1}`, min: a.min, blurb: a.blurb });
  }
  const rare = AUCTION.RARE_ARCHETYPES;
  if (rare && rare.length) {
    const m = rare[Math.floor(hash01(`auction:${week}:marquee:${MARKET_SEED}`) * rare.length) % rare.length];
    lots.push({ id: `${week}:m`, week, slot: 'm', archetype: m.id, name: m.name, serial: `W${week}-M`, min: m.min, blurb: m.blurb, rarity: 'legendary' });
  }
  return lots;
};

// ── DAILY SOCIAL TASKS ("Spread the Word") ────────────────────────────────────────────────────
const rawSocialGameUrl = process.env.SOCIAL_GAME_URL || process.env.PUBLIC_URL || 'https://www.omerta.fun'
export const SOCIAL_GAME_URL = rawSocialGameUrl === 'https://omerta.fun' ? 'https://www.omerta.fun' : rawSocialGameUrl
export const SOCIAL_X_HANDLE = (process.env.SOCIAL_X_HANDLE || 'OmertaOnRH').replace(/^@/, '')
export const SOCIAL_TASKS = {
  CASH: 300,       // petty cash per task (+1 contraband crate on 4h standing settle)
  STANDING_CRATE: 1,
  ALL_BONUS: 0,
  TASKS: [
    { id: 'sw_post',   name: 'Post about the family', kind: 'tweet',
      desc: 'Post about OMERTÀ on X. Tag us and include your character name as a referral code.' },
  ],
}
export const SOCIAL_BOOSTS: DomainValue = Object.freeze({
  debut: Object.freeze({
    id: 'debut',
    name: 'Word on the Street',
    desc: 'Share your Omertà arrival card or Path pick on X for an instant 45m overdrive: half street cooldown, +25% respect, and a full nerve refill.',
    durationMs: 45 * 60 * 1000,
    cdMult: 0.5,
    repMult: 1.25,
    cashMult: 1.0,
    successBonus: 0,
    nerveRefillFull: true,
    nerveBonus: 0,
    nerveRegenMult: 1.0,
    jobsLeft: null,
    maxLevel: 10,
    oncePerAccount: true,
  }),
  buzz: Object.freeze({
    id: 'buzz',
    name: 'Street Buzz',
    desc: 'Share a fresh Omertà post on X once a day for an instant 30m overdrive: half street cooldown, +15% job cash, and +3 nerve.',
    durationMs: 30 * 60 * 1000,
    cdMult: 0.5,
    repMult: 1.0,
    cashMult: 1.15,
    successBonus: 0,
    nerveRefillFull: false,
    nerveBonus: 3,
    nerveRegenMult: 1.0,
    jobsLeft: null,
    maxLevel: null,
    oncePerAccount: false,
  }),
  brag: Object.freeze({
    id: 'brag',
    name: 'Victory Lap',
    desc: 'Brag about a milestone win (First Blood, Path Oath, First Skill, or Big Score) on X for +5 nerve, +10% crime odds on your next 5 jobs, and faster street cooldowns.',
    durationMs: 20 * 60 * 1000,
    cdMult: 0.75,
    repMult: 1.10,
    cashMult: 1.0,
    successBonus: 0.10,
    nerveRefillFull: false,
    nerveBonus: 5,
    nerveRegenMult: 1.0,
    jobsLeft: 5,
    maxLevel: null,
    oncePerAccount: false,
  }),
  path_debut: Object.freeze({
    id: 'path_debut',
    name: 'Path Debut',
    desc: 'Freshly sworn into your Path — half street cooldown, +15% respect, +10% job cash, and a full nerve refill for 30 minutes.',
    durationMs: 30 * 60 * 1000,
    cdMult: 0.5,
    repMult: 1.15,
    cashMult: 1.10,
    successBonus: 0,
    nerveRefillFull: true,
    nerveBonus: 0,
    nerveRegenMult: 1.0,
    jobsLeft: null,
    maxLevel: null,
    oncePerAccount: false,
  }),
  crew_momentum: Object.freeze({
    id: 'crew_momentum',
    name: 'Crew Momentum',
    desc: 'Your crew is growing — +20% respect and +35% faster nerve recovery for 1 hour.',
    durationMs: 60 * 60 * 1000,
    cdMult: 1.0,
    repMult: 1.20,
    cashMult: 1.0,
    successBonus: 0,
    nerveRefillFull: false,
    nerveBonus: 0,
    nerveRegenMult: 1.35,
    jobsLeft: null,
    maxLevel: null,
    oncePerAccount: false,
  }),
});
export const PATH_STARTER_KIT: DomainValue = Object.freeze({
  gun: 'knuckles',
  ledger: 'dice',
  kitchen: 'matchbook',
  wheel: 'gloves',
  shadow: 'laces',
  ring: 'pipe',
});
export const socialShareUrl = (kind: DomainValue, code = '', extra: DomainValue = {}) => {
  const h = SOCIAL_X_HANDLE
  const c = String(code || '').trim()
  const link = c ? `${SOCIAL_GAME_URL}/u/${encodeURIComponent(c)}?ref=${encodeURIComponent(c)}` : SOCIAL_GAME_URL
  const tweet = (text: DomainValue, targetUrl = link) => `https://x.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(targetUrl)}`
  if (kind === 'tweet') return tweet(`I'm playing OMERTÀ, a noir mob RPG. Join me in the city. @${h}`)
  if (kind === 'referral') return tweet(`Join me in OMERTÀ. Use my link so I get credit for bringing you in. @${h}`)
  if (kind === 'debut') {
    const pathName = extra?.pathName ? ` aiming for ${extra.pathName}` : ''
    return tweet(`Just stepped off the train in OMERTÀ${c ? ` as ${c}` : ''}${pathName}. Running the docks tonight. @${h}`)
  }
  if (kind === 'buzz') {
    const dist = extra?.districtName ? ` in ${extra.districtName}` : ''
    const lvl = extra?.level ? ` (LVL ${extra.level})` : ''
    return tweet(`Working the streets${dist}${lvl} in OMERTÀ — a live noir mafia RPG. Come take a corner. @${h}`)
  }
  if (kind === 'brag') {
    const line = extra?.line ? String(extra.line) : 'just made my mark on the streets'
    const targetUrl = extra?.url ? String(extra.url) : link
    return tweet(`I ${line} in OMERTÀ — a noir mob RPG. Come take the city. @${h}`, targetUrl)
  }
  return `https://x.com/${h}` // boost: the profile / pinned post
}
export const SOCIAL_LINKS: DomainValue = {
  ob_x: `https://x.com/${SOCIAL_X_HANDLE}`,
}

// ═══ EMISSION — RETIRED (economy v3 step 1: kill the faucet) ═══

// ═══ THE DESK — where a spent $OMR goes (economy v3 step 2: recycle instead of burn) ═══
export const DESK = {
  SINK_REASONS: ['vest:%', 'cleanpapers', 'lab:%', 'gear:mint:%', 'path:%', 'gang:dissolved',
    'withdraw:omr', 'vanity:%', 'intel:%', 'respec%', 'plex:%', 'law:jury', 'law:envelope',
    'foundation:%', 'rwa:%', 'estate:%', 'auction:win', 'auction:take', 'auction:consign:fee',
    'megaproject:omr', 'bond:%', 'business:spec%', 'death:duty', 'window:burn', 'made:%', 'brokers:%', 'deed:upgrade',
    'kitchen:module',
    'rarity:%'],
  NOT_RECYCLED: ['withdraw:omr'],
};
export const DESK_RECYCLE_REASON = 'desk:recycle'
const deskMatch = (pat: DomainValue, reason: DomainValue) => (pat.endsWith('%') ? reason.startsWith(pat.slice(0, -1)) : reason === pat)
export const recyclesToDesk = (reason: DomainValue) => !!reason
  && DESK.SINK_REASONS.some((p: DomainValue) => deskMatch(p, reason))
  && !DESK.NOT_RECYCLED.some((p: DomainValue) => deskMatch(p, reason))

// ═══ THE BAND AND THE AUCTION (economy v3 step 3) ═══
export const BAND = {
  ANCHOR_DAYS: 30,   // the TWAP window the anchor comes from. Manipulation cost scales with the
  UPPER_BPS: 10000,  // 1.00× anchor — SELL at or above the 30-day average. Roughly half of all days,
  LOWER_BPS: 8000,   // 0.80× anchor — BUY 20% below. The buy side is step 4; the constant lives here
};
export const DESK_AUCTION = {
  DURATION_MS: 6 * 3600000,  // 6h — long enough for a global player base to see one.
  OPEN_BPS: 15000,           // opens at 1.5× anchor and descends LINEARLY to the reserve. High enough
  FLOAT_CAP_BPS: 100,        // 1% of float per day. Yesterday's sink volume is the lot size, but a
  FLOAT_CAP_MIN_OMR: 6000,   // the BOOTSTRAP floor under that cap, and it is not decoration: with a
  MIN_LOT: 1,                // below this the desk does not bother opening; a dust auction is noise.
  ORACLE_MAX_AGE_MS: 172800000, // 48h. FAIL-CLOSED (the vault's ethPrice precedent): no print, or one
  ETH_POL_BPS: 5000,         // the ETH proceeds split 50/50 POL / founder (design §3.1, founder spec).
};
export const DESK_BUYBACK = {
  MIN_ETH: 0.001,            // below this it is not worth a transaction
  PRICE_FLOOR_BPS: 2000,
};
// ── THE UPPER LEG (NetNet rec H, founder-directed 2026-08-21: "Build the desk's upper leg") ────
export const DESK_SURGE = {
  START_BPS: 11000,        // euphoria begins at 1.10x the window average — below that it is ordinary
  MAX_X: 3,                // CLIP-SIZED: however hot the print, the lot's policy bounds never scale
  FLOAT_CAP_MAX_BPS: 300,  // the surged daily ceiling: at most 3% of float/day (vs the base 1%).
  MIN_PRINTS: 5,           // fewer REAL prints than this in the window and there is no average worth
};
const round8 = (n: DomainValue) => Math.round(n * 1e8) / 1e8
export const auctionPriceAt = (a: DomainValue, now: DomainValue) => {
  const open = Number(a.open_price), reserve = Number(a.reserve_price)
  const t0 = new Date(a.opens_at).getTime(), t1 = new Date(a.closes_at).getTime()
  if (!(t1 > t0)) return reserve
  const frac = Math.min(1, Math.max(0, (now - t0) / (t1 - t0)))
  return round8(open - (open - reserve) * frac)
};

// ═══ THE FLOAT (economy v3 step 5) — THE MADE MAN and THE ACCESS STAKE ═══
//     ── §4.3 IS RETIRED. $OMR MAY BUY POWER (founder directive, 2026-08-02). ──
export const MADE = {
  OMR: 120,                        // the dues
  MS: 30 * 24 * 3600 * 1000,      // 30 days, extended from later-of(now, current end) — the retainer/wire-sub precedent
  ESTATE_TIER: 4,                 // the UPPER estate tiers (Country Estate and above) want standing
};
export const isMade = (acct: AccountPersistentRecord, now = Date.now()) =>
  !!(acct?.made_until && new Date(acct.made_until).getTime() > now);
export const madeSeconds = (acct: AccountPersistentRecord, now = Date.now()) =>
  isMade(acct, now) ? Math.ceil((new Date(acct.made_until).getTime() - now) / 1000) : 0;

export const ACCESS_STAKE = {
  HIGH_OMR: 300,   // the high-stakes room (CASINO.HIGH_MAX per roll) wants this much staked
};

// ═══ THE LADDER — power for HOLDING (founder decision D8=D, 2026-08-02) ═══
export const MADE_LADDER = {
  RUNGS: [
    { min: 60,  name: 'Earner',    trunk: 1, energy: 5,  nerve: 1, garage: 1, fenceBps: 0 },
    { min: 180,  name: 'Operator',  trunk: 2, energy: 10, nerve: 2, garage: 2, fenceBps: 0 },
    { min: 450,  name: 'Capo',      trunk: 3, energy: 15, nerve: 3, garage: 3, fenceBps: 250 },
    { min: 900, name: 'Kingmaker', trunk: 4, energy: 20, nerve: 4, garage: 4, fenceBps: 500 },
  ],
  MADE_RUNGS: 1,   // dues climb the ladder by this many rungs — the shortcut, never a gate
};
// ═══ THE COMMITMENT (NetNet research rec A, founder-directed 2026-08-21) — time-lock tiers on
export const STAKE_LOCKS = {
  TIERS: [
    { id: 'week',    days: 7,  mult: 1.25, name: 'The Handshake' },
    { id: 'month',   days: 30, mult: 1.5,  name: 'The Word' },
    { id: 'quarter', days: 90, mult: 2.0,  name: 'The Oath' },
  ],
};
export const stakeLockActive = (acct: AccountPersistentRecord, now = Date.now()) =>
  !!(acct?.stake_lock_until && new Date(acct.stake_lock_until).getTime() > now);
export const effectiveStake = (acct: AccountPersistentRecord, now = Date.now()) => {
  const staked = Number(acct?.staked || 0);
  return stakeLockActive(acct, now) ? staked * Number(acct.stake_lock_mult || 1) : staked;
};
export const madeRungIdx = (acct: AccountPersistentRecord, now = Date.now()) => {
  const staked = effectiveStake(acct, now);
  let idx = -1;
  MADE_LADDER.RUNGS.forEach((r: DomainValue, i: DomainValue) => { if (staked >= r.min) idx = i; });
  if (isMade(acct, now)) idx += MADE_LADDER.MADE_RUNGS;
  return Math.min(idx, MADE_LADDER.RUNGS.length - 1);
};
export const madeRungOf: DomainValue = (acct: AccountPersistentRecord, now = Date.now()) => MADE_LADDER.RUNGS[madeRungIdx(acct, now)] || null;
export const ladderFx = (acct: AccountPersistentRecord, key: DomainValue, now = Date.now()) => Number(madeRungOf(acct, now)?.[key] || 0);
export const ladderFenceMult = (acct: AccountPersistentRecord, now = Date.now()) => 1 + ladderFx(acct, 'fenceBps', now) / 10000;

// ═══ TAX — the transaction tolls on the REAL-value boundary (founder-directed 2026-07-23).
export const TAX = {
  DEV_BPS: 5000,            // the dev share of each toll (50%); the rest → the buyback/yield pool
}
export const withdrawTaxBps = () => Number(process.env.WITHDRAW_TAX_BPS ?? 200)  // 2% exit toll
export const earlySellTaxBps = () => Number(process.env.EARLY_SELL_TAX_BPS ?? 5000)  // 50% at age 0
export const freshWindowMs = () => Number(process.env.FRESH_WINDOW_MS ?? 48 * 3600000) // 48h fade

// ═══ THE FIVE PILLARS (content expansion — omerta-five-pillars-design.md). Every number below is
export const HONOR = {
  MIN: -100, MAX: 100,
  TIERS: [ { min: -100, name: 'Monster' }, { min: -80, name: 'Mad Dog' }, { min: -60, name: 'Ruthless' },
           { min: -20, name: 'Unproven' }, { min: 20, name: 'Respected' }, { min: 60, name: 'Man of Honor' },
           { min: 90, name: 'The Untouchable' } ],
  REPAY: 2, BODYGUARD_SAVE: 8, VENDETTA_SETTLE: 10,
  WELSH: -15, RAT: -30, SHANK: -12, NPC_HIT: -5, OATHBREAK: -20,
  TRUSTED: 60, DREADED: -60,        // the two teeth thresholds (Man of Honor / Mad Dog)
  LAYLOW_MULT: 0.9,                 // Man of Honor: the judges go easier (stacks multiplicatively)
  HEIR_KEEP: 0.25,                  // the bloodline echo — the heir inherits a quarter of the name's honor
}
export const honorTierOf = (h: DomainValue) => [...HONOR.TIERS].reverse().find((t: DomainValue) => Number(h) >= t.min) || HONOR.TIERS[0]

export const DIPLOMACY = {
  PACT_MS: 7 * 86400000,            // a sworn pact runs a week
  OATHBREAK_MS: 3 * 86400000,       // the oathbreaker mark (no new proposals while it stands)
  COALITION_MS: 7 * 86400000,       // a coalition's mandate (re-form if the target is still dominant)
  DOMINANCE_DISTRICTS: 2,           // holding ≥2 core districts marks a family DOMINANT…
  DOMINANCE_STANDING_MULT: 2,       // …or standing ≥ 2× the runner-up family
  COALITION_MIN: 2,                 // the teeth switch on at 2+ member families
  COALITION_WAR_MULT: 0.5,          // members' war chest vs the target (discounted number ledgered)
  COALITION_SEIZE_MULT: 0.85,       // members' garrison outbid vs the target's districts
  NPC: {
    ALLY_TARGET: 2,                 // live NPC↔NPC alliances the worker maintains (flavor — war-board only)
  },
}

export const SOV = {
  TIERS: [ { name: 'Outpost', cost: 100000, garrison: 15000, upkeepPerDay: 5000, incomePerDay: 8000 },
           { name: 'Fort', cost: 400000, garrison: 60000, upkeepPerDay: 15000, incomePerDay: 24000 },
           { name: 'Citadel', cost: 1500000, garrison: 250000, upkeepPerDay: 40000, incomePerDay: 65000 },
           { name: 'Bastion', cost: 5000000, garrison: 700000, upkeepPerDay: 90000, incomePerDay: 150000 },
           { name: 'Fortress-City', cost: 15000000, garrison: 2000000, upkeepPerDay: 200000, incomePerDay: 340000 },
           { name: 'The Iron Capital', cost: 40000000, garrison: 5000000, upkeepPerDay: 450000, incomePerDay: 780000 } ],
  WINDOW_H: 2,                      // the daily vulnerability window (UTC, chosen at build)
  SIEGE_COST: 50000,                // the assault chest — burns win or lose (the npchit-fee posture)
  SIEGE_COST_BPS: 300,              // 3% of the target stronghold's build cost, floored at SIEGE_COST
  SIEGE_CD_MS: 24 * 3600000,        // per-structure, win or lose (the owner isn't ground down)
  SIEGE_BASE_P: 0.35, SIEGE_STAT_SCALE: 400, SIEGE_TIER_P: 0.08, // p = BASE + atk/SCALE − (tier−1)×TIER_P
  SIEGE_MIN_P: 0.10, SIEGE_MAX_P: 0.75,
  SIEGE_FAIL_DMG: 20,
  OVEREXT_BPS: 5000,                // +50% upkeep per EXTRA district held (EU4 overextension — the anti-snowball)
  UPKEEP_CAP_MS: 7 * 86400000, CRUMBLE_MS: 3 * 86400000, // the pad/cold pattern
  INCOME_CAP_MS: 24 * 3600000,      // TIER-4 §C — the lazy income cap (≤ one day's take per collect)
  SOV_POINTS: [0, 10, 25, 60, 120, 220, 400], // razing a tier-N stronghold scores SOV_POINTS[N] (index by tier)
  RANKS: [ { min: 0, name: 'Street Corner' }, { min: 25, name: 'A Name on the Block' },
           { min: 100, name: 'The Iron Grip' }, { min: 300, name: 'Lords of the City' },
           { min: 800, name: 'The Sovereign' } ],   // Tier-4 §D — the deep rung
}
export const sovRankOf = (p: DomainValue) => [...SOV.RANKS].reverse().find((r: DomainValue) => Number(p) >= r.min) || SOV.RANKS[0]

export const CAMPAIGN_MIN_STANDING = 25
export const CAMPAIGN_REWARD_TITLE_FINAL = true
export const CAMPAIGNS = [
  { id: 'doc_oath', npc: 'doc', name: 'The Hippocratic Oath',
    blurb: "Doc Moretti's hands shake these days. He needs someone who can keep a secret — and keep men breathing.",
    steps: [
      { say: 'The Doc slides a list across the table. "Three of ours are bleeding out in flophouses. Patch yourself up where I can watch your hands work."', action: 'heal', n: 2 },
      { say: 'A man on the table is a made man from a RIVAL family. The Doc looks at you: "He dies, we lose nothing. He lives, maybe the city owes us one."',
        choice: [ { id: 'save', label: 'Every man on the table is just a man. Save him.', honor: 8 },
                  { id: 'walk', label: 'Walk out. Let the Doc decide alone.', honor: -6, cash: 5000 } ] },
      { say: '"Word got around," the Doc says. "Whichever way it went. One more night on the ward and we\'re square."', action: 'heal', n: 2 },
    ],
    reward: { cash: 10000, standing: 15, honor: 5, title: null } },
  { id: 'vinnie_debt', npc: 'fixer', name: 'A Debt of Blood',
    blurb: 'Vinnie the Match owes somebody an ending. He wants it arranged clean — through the board, like civilized people.',
    steps: [
      { say: '"First, prove you know how the board works. Put paper on somebody — anybody. The pot\'s the message."', action: 'post', n: 1 },
      { say: '"Now the hard part. My debt needs professionals." Hire the work out — the trade has to move through hands like yours.', action: 'hire', n: 1 },
      { say: 'Vinnie lights the match he never strikes. "The man I owed is settled. But there was a witness. A kid."',
        choice: [ { id: 'spare', label: 'A kid is a kid. Walk him home and buy his silence with kindness.', honor: 10 },
                  { id: 'scare', label: 'Scare him so deep he forgets his own name. Cheaper. Uglier.', honor: -10, cash: 8000 } ] },
    ],
    reward: { cash: 12000, standing: 15, honor: 0, title: null } },
  { id: 'bella_daughter', npc: 'armorer', name: "The Gunsmith's Daughter",
    blurb: "Bella Bang-Bang's kid wants into the family business. Bella wants her taught RIGHT — steel first, blood never.",
    steps: [
      { say: '"Show the kid the trade. Work the bench with her watching — crates, powder, the smell of oil."', action: 'craft', n: 1 },
      { say: '"Now the counter. Buy ammo like a professional — count it twice, pay in full, thank the house."', action: 'ammo', n: 2 },
      { say: 'The daughter asks you, quiet, when Bella steps out: "Is there a version of this life that doesn\'t end on a slab?"',
        choice: [ { id: 'truth', label: 'Tell her the truth: no. And that\'s why you bank every dollar.', honor: 6 },
                  { id: 'lie', label: 'Tell her what she wants to hear. Kids fight harder with hope.', honor: -4, cash: 4000 } ] },
    ],
    reward: { cash: 9000, standing: 15, honor: 3, title: null } },
  { id: 'tuna_haul', npc: 'harbor', name: 'The Long Haul',
    blurb: 'Big Tuna has one shipment he cannot lose, and a harbor full of people he cannot trust. Except maybe you.',
    steps: [
      { say: '"Run something first. Anything. I want to see how you handle a manifest before I hand you MINE."', action: 'depart', n: 1 },
      { say: '"Good. Now the market side — list goods on the board. A smuggler who can\'t SELL is just a courier."', action: 'list', n: 1 },
      { say: 'The big shipment lands. Inside the crates: not goods. People. Families, paying their way into the city.',
        choice: [ { id: 'harbor', label: 'Get them somewhere warm. This one\'s free.', honor: 12 },
                  { id: 'fee', label: 'Everyone pays the toll. Everyone.', honor: -12, cash: 10000 } ] },
    ],
    reward: { cash: 12000, standing: 15, honor: 0, title: null } },
  { id: 'madame_house', npc: 'madame', name: 'The House Always Knows',
    blurb: 'The Madame hears everything at the tables. Someone is bleeding her house from the inside, and she wants ears she owns.',
    steps: [
      { say: '"Sit. Play. Watch the dealer\'s left hand." Lose a little money like a gentleman while you watch.', action: 'dice', n: 2 },
      { say: '"The numbers runner. He\'s the leak." Play his game — get close, get the pattern.', action: 'numbers', n: 1 },
      { say: 'You catch the runner skimming — a sick mother, a debt to the wrong people. The Madame wants a NAME tonight.',
        choice: [ { id: 'mercy', label: 'Pay his skim back yourself and tell the Madame the trail went cold.', honor: 10 },
                  { id: 'name', label: 'Give him up. The house is the house.', honor: -8, cash: 7500 } ] },
    ],
    reward: { cash: 11000, standing: 15, honor: 0, title: 'FRIEND OF THE HOUSE' } },
  { id: 'long_count', npc: 'cornerman', name: 'The Long Count',
    blurb: 'Mickey the Corner has a young contender, a dying gym, and a promoter who bought the eighth round before the bell ever rang.',
    steps: [
      { say: '"The kid listens to you," Mickey says. "Put two honest sessions into him. Let me see what he does when the room starts hurting."', action: 'train', n: 2 },
      { say: 'The promoter leaves an envelope on the ring apron. The dive keeps Mickey\'s gym open. Refusing it keeps the kid clean. The betting slips could burn the whole fix.',
        choice: [
          { id: 'protect_boxer', label: 'Protect the boxer. Tear up the deal and let him fight clean.', honor: 10 },
          { id: 'protect_gym', label: 'Protect the gym. Take the controlled loss and keep the doors open.', honor: -4, cash: 6000 },
          { id: 'expose_fix', label: 'Expose the fix. Put the betting slips in front of the Commission.', honor: 6 },
        ] },
      { say: 'Mickey tapes the kid\'s hands without looking up. "However you called it, now you stand in his corner. See the count through."', action: 'fight', n: 1 },
    ],
    reward: { cash: 10000, standing: 15, honor: 0, title: 'CORNERSIDE' } },
]
export const campaignOf = (id: DomainValue) => CAMPAIGNS.find((c: DomainValue) => c.id === id)

export const BLOODLINE = {
  SCORE: { LEVEL: 10, KILL: 25, HONOR_ABS: 1 },  // dynasty score weights (pure status)
  NUMERALS: ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'],
}
export const bloodlineEpithet = (g: DomainValue) => {
  if (Number(g.kills) >= 10) return 'the Butcher'
  if (Number(g.honor) >= 60) return 'the Honorable'
  if (Number(g.honor) <= -60) return 'the Mad Dog'
  if (Number(g.level) >= 40) return 'the Great'
  if (Number(g.level) >= 20) return 'the Made'
  if (Number(g.level) <= 3) return 'the Brief'
  return null
}

// ═══ MARRIAGES & SOLDIERS (founder picks #2+#3 — omerta-marriage-soldiers-design.md). Every
export const MARRIAGE = {
  PROPOSE_COST: 25000,        // the proposer's half of the ceremony (paid at propose, non-refundable)
  ACCEPT_COST: 25000,         // the acceptor's half (paid at accept — completes the wedding)
  CONSIGLIERE_COST: 10000,    // naming an adviser (the envoy fee, paid at propose)
  SCANDAL: -30,               // killing your in-law — the honor hit; the marriage dissolves on the spot
  DIVORCE: -10,               // walking out on your vows — the initiator's honor hit
  SCANDAL_GRACE_MS: 48 * 3600e3,
}
export const SOLDIERS: DomainValue = {
  MAX: 3,                     // roster cap
  HIRE_COST: 25000,           // `soldier:hire` cash sink
  CUT_BPS: 500,               // the soldier's 5% cut of assisted crime gross (pre-ledger shave — faucet shrinks)
  INJURY_MS: 4 * 3600e3,      // a hurt soldier sits out 4h
  DEATH_P: 0.12,              // death roll on a risky failure (SOLDIER_DEATH_P env is TEST-ONLY)
  XP_PER_JOB: 1, LVL_XP: 10, LVL_CAP: 10,
  SCALE_PER_LVL: 0.10,        // trait strength grows +10%/level above 1 (capped at LVL_CAP)
  TRAITS: {                   // one rolled at hire (uniform), each fires at EXACTLY one site
    wheelman:   { name: 'Wheelman',    fx: 0.15, desc: 'busted crime stints run 15% shorter' },
    safecracker:{ name: 'Safecracker', fx: 0.15, desc: 'The Score lines up 15% sooner' },
    gunner:     { name: 'Gunner',      fx: 20,   desc: '+20 power on cartel raids' },
    lucky:      { name: 'Lucky',       fx: 0.5,  desc: 'half as likely to die when a job goes wrong' },
    lookout:    { name: 'Lookout',     fx: 0.5,  desc: 'half as likely to get hurt when a job goes wrong' },
  },
  FIRST: ['Sal', 'Vinny', 'Rocco', 'Lefty', 'Knuckles', 'Ade', 'Paulie', 'Frankie', 'Mo', 'Curly',
          'Big Tony', 'Little Tony', 'Jimmy', 'Sticks', 'Doc', 'Ice', 'Roxie', 'Vera', 'Dot', 'Mabel'],
  LAST: ['the Hammer', 'Two-Fingers', 'from Canal', 'the Quiet', 'No-Neck', 'the Saint', 'Deuce',
         'the Ghost', 'from the Docks', 'Butterbean', 'the Wrench', 'Half-Pint', 'the Undertow'],
}
export const soldierLevelOf = (xp: DomainValue) => Math.min(SOLDIERS.LVL_CAP, 1 + Math.floor(Number(xp || 0) / SOLDIERS.LVL_XP))
SOLDIERS.RANKS = [
  { lvl: 1, name: 'Associate' }, { lvl: 3, name: 'Soldier' }, { lvl: 5, name: 'Enforcer' },
  { lvl: 7, name: 'Capo' }, { lvl: 10, name: 'Caporegime' },
]
export const soldierRankOf = (xp: DomainValue) => { const l = soldierLevelOf(xp); return [...SOLDIERS.RANKS].reverse().find((r: DomainValue) => l >= r.lvl) || SOLDIERS.RANKS[0] }
SOLDIERS.COMMANDER_RANKS = [
  { led: 0, name: 'Street Boss' }, { led: 25, name: 'Field Commander' }, { led: 100, name: 'The General' },
  { led: 300, name: 'The Warlord' },
]
export const commanderRankOf = (led: DomainValue) => [...SOLDIERS.COMMANDER_RANKS].reverse().find((r: DomainValue) => Number(led) >= r.led) || SOLDIERS.COMMANDER_RANKS[0]
export const soldierFxOf = (s: DomainValue) => {
  const t = SOLDIERS.TRAITS[s.trait]; if (!t) return 0
  return t.fx * (1 + SOLDIERS.SCALE_PER_LVL * (soldierLevelOf(s.xp) - 1))
}
export const rollSoldierName = () =>
  `${SOLDIERS.FIRST[Math.floor(Math.random() * SOLDIERS.FIRST.length)]} ${SOLDIERS.LAST[Math.floor(Math.random() * SOLDIERS.LAST.length)]}`

// ═══ SECRETS & THE COLLECTION (founder picks #7+#8 — omerta-secrets-collection-design.md).
export const SECRETS: DomainValue = {
  DIG_OMR: 60,                 // the shovel — burns win or lose (the npchit-fee posture)
  DIG_CD_MS: 24 * 3600e3,      // per (digger, target)
  TTL_MS: 7 * 86400e3,         // dirt goes stale
  EXTORT_WINDOW_MS: 24 * 3600e3, // pay the hush or it blows
  MAX_HELD: 5,                 // a spy's pocketbook only holds so much
  KINDS: {
    launderer: { name: 'The Wash Records',  hushCap: 250000, exposeHeat: 600 },
    killer:    { name: 'The Bodies',        hushCap: 200000, exposeHeat: 500 },
    cook:      { name: 'The Kitchen Books', hushCap: 150000, exposeHeat: 500 },
    moneybags: { name: 'The Second Ledger', hushCap: 100000, exposeHeat: 350 },
  },
  MONEYBAGS_MIN: 500000,       // the bank floor that makes a second ledger worth keeping
  DEMAND_MIN: 100,             // hush floor — the 2% take never nets the holder ≤ 0 (BODYGUARD_MIN_PRICE precedent)
}
export const secretKindOf = (id: DomainValue) => SECRETS.KINDS[id] || null
export const collectionCatalog: DomainValue = () => ({
  crimes:      { name: 'Jobs Pulled',        items: CRIMES.map((c: DomainValue) => ({ id: c.id, name: c.name })) },
  districts:   { name: 'The City',           items: DISTRICTS.map((d: DomainValue) => ({ id: d.id, name: d.name || d.id })) },
  cars:        { name: 'The Garage',         items: CARS.map((c: DomainValue) => ({ id: c.id, name: c.name })) },
  guns:        { name: 'The Armory',         items: GUNS.map((g: DomainValue) => ({ id: g.id, name: g.name })) },
  gear:        { name: 'The Vault',          items: MARKET.map((m: DomainValue) => ({ id: m.id, name: m.name })) },
  drugs:       { name: 'The Kitchen',        items: DRUGS.map((d: DomainValue) => ({ id: d.id, name: d.name })) },
  boats:       { name: 'The Marina',         items: PORT.BOATS.map((b: DomainValue) => ({ id: b.id, name: b.name })) },
  goods:       { name: 'The Trade',          items: GOODS.map((g: DomainValue) => ({ id: g.id, name: g.name })) },
  fixtures:    { name: 'The Underworld',     items: UNDERWORLD.NPCS.map((n: DomainValue) => ({ id: n.id, name: n.name })) },
  relics:      { name: 'The Relics',         items: CLUES.RELICS.map((r: DomainValue) => ({ id: r.id, name: r.name })) }, // Tier-4 §C — casket trophies
  runs:        { name: 'The Limited Runs',   items: LIMITED_RUNS.map((r: DomainValue) => ({ id: r.id, name: r.name })) }, // scarcity §2 — N of each, ever
  bespoke:     { name: 'The Bespoke',        items: SHIPMENT.COMMISSIONS.map((c: DomainValue) => ({ id: c.id, name: c.name })) }, // scarcity §3 — commissioned from the shipment
  secrets:     { name: 'City Secrets',       items: SECRET_COMBOS.map((s: DomainValue) => ({ id: s.id, name: s.title })) }, // E2 — planted hidden combos (status only, zero cash)
  hotloot:     { name: 'Hot Loot Codex',     items: HOT_LOOT_CATALOG.map((i: DomainValue) => ({ id: i.id, name: i.name })) },
  immortals:   { name: 'Immortal Relics',    items: HOT_LOOT_CATALOG.filter((i: DomainValue) => i.tier === 'immortal').map((i: DomainValue) => ({ id: i.id, name: i.name })) },
  boxing:      { name: 'The Fight Circuit',  items: [...BOXING.NPC_TIERS.map((t) => ({ id: t.id, name: t.name })), { id: 'belt_holder', name: 'Heavyweight Belt' }, { id: 'main_event', name: 'Main Event Victor' }] },
  stable:      { name: 'The Stable',         items: [...(STABLE.MEETS.dog as Array<{ id: string; name: string }>).map((m) => ({ id: `dog:${m.id}`, name: `Greyhound — ${m.name}` })), ...(STABLE.MEETS.horse as Array<{ id: string; name: string }>).map((m) => ({ id: `horse:${m.id}`, name: `Racehorse — ${m.name}` })), { id: 'stakes_win', name: 'Stakes Champion' }] },
  speakeasies: { name: 'The Nightlife',      items: (SPEAKEASY.TIERS as Array<{ tier: number; name: string }>).map((t) => ({ id: `tier_${t.tier}`, name: t.name })) },
  businesses:  { name: 'Legit Fronts',       items: BUSINESSES.map((b) => ({ id: b.kind, name: b.name })) },
  heists:      { name: 'The Big Scores',     items: HEIST_JOBS.map((j) => ({ id: j.id, name: j.name })) },
  duels:       { name: 'Dueling Divisions',  items: (DUELS.DIVISIONS as Array<{ name: string }>).map((d) => ({ id: d.name.toLowerCase(), name: `${d.name} Division` })) },
  monuments:   { name: 'City Monuments',     items: MEGAPROJECT.MONUMENTS.map((m) => ({ id: m.id, name: m.name })) },
  cartels:     { name: 'Cartel Outfits',     items: WORLD_NPCS.map((n) => ({ id: n.id, name: n.name })) },
  citadels:    { name: 'Sovereign Citadels', items: SOV.TIERS.map((t, idx) => ({ id: `tier_${idx + 1}`, name: t.name })) },
  estates:     { name: 'The Great Estates',  items: (ESTATE.TIERS as Array<{ tier: number; name: string }>).map((t) => ({ id: `tier_${t.tier}`, name: t.name })) },
  keepsakes:   { name: 'District Keepsakes', items: DISTRICTS.map((d) => ({ id: `item:district_${d.id}_keepsake`, name: `${d.name || d.id} Keepsake` })) },
})

// ═══ THE FIRSTS (omerta-scarcity-design.md §1) — the one trophy that can only ever be won once.
export const firstsCatalog = () => {
  const out: DomainRow = {};
  for (const [id, c] of Object.entries(collectionCatalog() as DomainRow))
    out[`collection:${id}`] = { kind: 'collection', name: `The Complete ${c.name}`,
      blurb: `First in the city to own every last one — all ${c.items.length}.` };
  for (const t of MASTERY.TRACKS)
    out[`mastery:${t.id}`] = { kind: 'mastery', name: `Master of ${t.name}`,
      blurb: `First to take ${t.name} all the way to ${MASTERY.MAX_LVL}.` };
  for (const g of SKILLS.GRANDMASTERIES)
    out[`grandmastery:${g.id}`] = { kind: 'grandmastery', name: g.name,
      blurb: `First to walk two branches to the end and earn ${g.name}.` };
  out['clue:master'] = { kind: 'clue', name: 'The Master Trail',
    blurb: 'First to dig up a master casket at the end of the hardest trail in the city.' };
  return out;
};
export const firstOf = (id: DomainValue) => firstsCatalog()[id] || null;

// ═══ LIMITED RUNS (omerta-scarcity-design.md §2) — N of them exist, ever ═══
export const LIMITED_RUNS = [
  { id: 'midnight',  model: 'nocturne',  cap: 25, name: 'The Midnight Series',
    blurb: 'Twenty-five left the coachbuilder in black. Nobody wrote down who ordered them.' },
  { id: 'ghostline', model: 'spectre',   cap: 12, name: 'The Ghost Line',
    blurb: 'Twelve chassis, twelve dead registrations. The paperwork was the point.' },
  { id: 'coronation', model: 'sovereign', cap: 9, name: 'The Coronation Nine',
    blurb: 'Nine were built for a coronation that never happened. They still gleam.' },
  { id: 'lastrun',   model: 'tsarina',   cap: 3,  name: "The Tsarina's Last Run",
    blurb: 'Three. The factory burned the week after, and the moulds with it.' },
];
export const runOf = (id: DomainValue) => LIMITED_RUNS.find((r: DomainValue) => r.id === id) || null;
export const LIMITED_RUN_P = 0.004;
export const limitedRunP = () =>
  (process.env.LIMITED_RUN_P != null ? Number(process.env.LIMITED_RUN_P) : LIMITED_RUN_P);

// ═══ THE SHIPMENT (omerta-scarcity-design.md §3) — the contested material ═══
export const SHIPMENT = {
  NAME: 'the shipment',
  MATERIAL: 'Cut Swiss steel',      // what the crates hold — flavour, used in every player-facing line
  CITY_BASE: 40,                    // the floor — a thin city's day, at any population
  CITY_STEP: 10,                    // living players per step
  CITY_PER_STEP: 8,                 // units added per step (0.8/player ⇒ ~20% of the city gets a full share)
  CITY_MAX: 400,                    // the ceiling. HONEST FLAG: this is the one number that puts the
  PER_PLAYER: 4,                    // one player's daily take — deliberately NOT scaled. This is what
  ROUT_UNITS: 6,                    // what routing an APEX cartel outfit yields (coop fixtures only)
  LOOT_RATE: 0.5,                   // a fire-kill takes half the victim's held units (the contraband twin)
  COMMISSIONS: [
    { id: 'case',   units: 2,  cash: 120000,  name: 'A Gold Cigarette Case',
      blurb: 'Monogrammed, and heavy enough to stop a small calibre. It has, once.' },
    { id: 'watch',  units: 4,  cash: 400000,  name: 'A Perpetual Wristwatch',
      blurb: 'Swiss, and older than the family. It has not been wound since 1931 and keeps perfect time.' },
    { id: 'bust',   units: 8,  cash: 1200000, name: 'A Marble Bust of Yourself',
      blurb: 'Commissioned from a sculptor who does headstones. He said he saw no difference.' },
    { id: 'service', units: 16, cash: 4000000, name: 'The Silver Service',
      blurb: 'Fifty-two pieces for a table nobody in this city is brave enough to sit at.' },
  ],
};
export const commissionOf = (id: DomainValue) => SHIPMENT.COMMISSIONS.find((c: DomainValue) => c.id === id) || null;
export const shipmentCityCap = (population: DomainValue) => Math.max(SHIPMENT.CITY_BASE, Math.min(SHIPMENT.CITY_MAX,
  SHIPMENT.CITY_BASE + Math.floor(Math.max(0, Number(population) || 0) / SHIPMENT.CITY_STEP) * SHIPMENT.CITY_PER_STEP));
export const shipmentDistrictOf = (day = dayOf()) =>
  DISTRICTS[Math.floor(hash01(`shipment:${day}:${MARKET_SEED}`) * DISTRICTS.length) % DISTRICTS.length].id;
export const shipmentForecast = (days = 5, day = dayOf()) =>
  Array.from({ length: days }, (_: DomainValue, i: DomainValue) => ({ day: day + i, district: shipmentDistrictOf(day + i) }));

// ═══ THE MEGAPROJECT (founder pick #1 — the collective monument). ALL numbers are founder
export const MEGAPROJECT = {
  MONUMENTS: [
    { id: 'cathedral_restoration', name: 'The Cathedral Restoration', district: 'cathedral',
      target: 6_000_000, blurb: 'The old church kept every secret this city ever whispered. Put her spire back against the sky.' },
    { id: 'grand_casino', name: 'The Grand Casino', district: 'neon',
      target: 18_000_000, blurb: 'A palace of vice with your name in the lobby marble. The Mile deserves a crown.' },
    { id: 'founders_bridge', name: "The Founder's Bridge", district: 'docks',
      target: 50_000_000, blurb: 'Steel across the bay — every crate in the city will roll over it, forever.' },
    { id: 'colossus', name: 'The Colossus of the Docks', district: 'docks',
      target: 150_000_000, blurb: 'A statue taller than the cranes, facing the sea. Let the next boat in know whose town this is.' },
    // ── Tier-4 catalog expansion (on-curve; the city keeps growing) ──
    { id: 'opera_house', name: 'The Grand Opera House', district: 'cathedral',
      target: 400_000_000, blurb: 'A thousand seats under a painted heaven. The city will finally have somewhere to be seen.' },
    { id: 'skyway', name: 'The Elevated Skyway', district: 'canal',
      target: 900_000_000, blurb: 'A rail line above the flood — the whole town rides over the water your grandfather drowned in.' },
    { id: 'central_tower', name: 'Central Tower', district: 'neon',
      target: 2_000_000_000, blurb: 'A hundred floors of glass and money. From the top you can see every corner you own.' },
    { id: 'eternal_flame', name: 'The Eternal Flame', district: 'cathedral',
      target: 5_000_000_000, blurb: "A fire that never goes out, for the ones who built this city and never got their names in stone. Now they will." },
  ],
  MIN_CASH: 100,          // smallest cash brick
  MIN_OMR: 6,             // smallest $OMR brick
  OMR_RATE: 83,          // $-value credited per donated $OMR (fixed lever, genesis AMM rate)
  MILESTONES: [0.25, 0.5, 0.75],  // phased construction unlocks + streets-feed scaffolding announcements
  PHASES: [
    { index: 1, pct: 25, frac: 0.25, name: 'Foundation', prestigeBonus: 10, districtScrutinyMult: 0.95, cityCrimeRepMult: 1, districtHotLootBonus: 0,
      perk: '-5% local front scrutiny in monument district' },
    { index: 2, pct: 50, frac: 0.50, name: 'Structure', prestigeBonus: 10, districtScrutinyMult: 0.95, cityCrimeRepMult: 1.05, districtHotLootBonus: 0,
      perk: '+5% city-wide crime respect & -5% local front scrutiny' },
    { index: 3, pct: 75, frac: 0.75, name: 'Facade', prestigeBonus: 10, districtScrutinyMult: 0.90, cityCrimeRepMult: 1.05, districtHotLootBonus: 0.08,
      perk: '-10% local front scrutiny, +5% city crime respect & +8% local Hot Loot' },
  ],
  TIERS: [                // plaque tiers by contribution RANK (computed at read, pure status)
    { rank: 1,  title: 'The Architect' },
    { rank: 3,  title: 'Foreman' },
    { rank: 10, title: 'Patron' },
    { rank: Infinity, title: 'Builder' },
  ],
  BUILDER_RANKS: [
    { at: 0,             name: 'Bystander' },
    { at: 100000,        name: 'Bricklayer' },
    { at: 5000000,       name: 'Mason' },
    { at: 50000000,      name: 'Builder' },
    { at: 500000000,     name: 'City Father' },
    { at: 5000000000,    name: 'The Founder' },
  ],
};
export const megaMonumentAt = (seq: DomainValue): DomainValue => {
  const s = Number(seq);
  if (!Number.isInteger(s) || s < 0) return null;
  const len = MEGAPROJECT.MONUMENTS.length;
  if (s < len) return MEGAPROJECT.MONUMENTS[s] || null;
  const epoch = Math.floor(s / len) + 1;
  const base = MEGAPROJECT.MONUMENTS[s % len];
  return {
    ...base,
    name: `${base.name} — Epoch ${epoch}`,
    target: Math.round(base.target * Math.pow(1.5, epoch - 1)),
    epoch,
  };
};
export const megaTierOf = (rank: DomainValue) => (MEGAPROJECT.TIERS.find((t: DomainValue) => rank <= t.rank) || MEGAPROJECT.TIERS[MEGAPROJECT.TIERS.length - 1]).title;
export const builderRankOf = (built = 0) => {
  const b = Number(built) || 0;
  return [...MEGAPROJECT.BUILDER_RANKS].reverse().find((r: DomainValue) => b >= r.at) || MEGAPROJECT.BUILDER_RANKS[0];
};

// ═══ THE DUELING LADDER (slate #5 — ranked ELO). ALL numbers are founder sign-off levers.
export const DUELS: DomainValue = {
  ELO_START: 1000, ELO_K: 32, ELO_FLOOR: 100,
  VARIANCE: 40,            // the roll on top of the eff-stat sum (build decides, dice flavor)
  MIN_LVL: 5,              // both parties — the rating floor (anti-alt)
  LEGEND_MIN_LVL: 10,      // lifetime duel_wins credit needs a real opponent (the WHEEL floor)
  STAKE_MIN: 1000, RAKE_BPS: 500,
  CHALLENGE_CD_MS: 10 * 60 * 1000,   // the challenger cools between duels (the races precedent)
  RANKS: [
    { elo: 0,    title: 'Street Fighter' },
    { elo: 1050, title: 'Contender' },
    { elo: 1150, title: 'Enforcer' },
    { elo: 1300, title: 'Duelist' },
    { elo: 1450, title: 'Il Campione' },
  ],
};
export const duelRankOf = (elo: DomainValue) => [...DUELS.RANKS].reverse().find((r: DomainValue) => Number(elo) >= r.elo) || DUELS.RANKS[0];
// ── DUELS TIER-4 DEEPENING (design omerta-tier1-deepening-design.md §1) ──
DUELS.DIVISIONS = [
  { elo: 0,    name: 'Bronze',  tag: 'B' },
  { elo: 1100, name: 'Silver',  tag: 'S' },
  { elo: 1250, name: 'Gold',    tag: 'G' },
  { elo: 1400, name: 'Platinum', tag: 'P' },
  { elo: 1550, name: 'Diamond', tag: 'D' },
  { elo: 1700, name: 'Master',  tag: 'M' },
];
export const duelDivisionOf = (elo: DomainValue) => [...DUELS.DIVISIONS].reverse().find((d: DomainValue) => Number(elo) >= d.elo) || DUELS.DIVISIONS[0];
DUELS.STYLES = [
  { id: 'brawler',    name: 'Brawler',    beats: 'gunslinger', blurb: 'Close the distance and swing.' },
  { id: 'gunslinger', name: 'Gunslinger', beats: 'fencer',     blurb: 'Fast hands, faster iron.' },
  { id: 'fencer',     name: 'Fencer',     beats: 'brawler',    blurb: 'Footwork and the point.' },
];
export const duelStyleOf = (id: DomainValue) => DUELS.STYLES.find((s: DomainValue) => s.id === id) || null;
DUELS.STYLE_EDGE = 1.15;        // the favorable-matchup multiplier on the contest roll (combat, no §10.4)
DUELS.GRUDGE_CD_MULT = 0.34;    // a REMATCH vs someone who last beat you cools ~⅓ as long (chase it back)
export const DUEL_TITLE_RANKS = [
  { titles: 1, name: 'Belt Holder' },
  { titles: 3, name: 'Repeat Champion' },
  { titles: 6, name: 'Dynasty of the Ring' },
  { titles: 12, name: 'The Immortal Duelist' },
];
export const duelTitleRankOf = (n: DomainValue) => [...DUEL_TITLE_RANKS].reverse().find((r: DomainValue) => Number(n) >= r.titles) || null;

// ═══ CLUE SCROLLS (slate #4 — treasure trails). ALL numbers are founder sign-off levers.
export const CLUES: DomainValue = {
  DROP_P: 0.02,            // per successful crime (only with no active scroll + cooldown clear)
  STEPS_MIN: 3, STEPS_MAX: 5,
  DIG_ENERGY: 5,
  CASKET_MIN: 3000, CASKET_MAX: 12000,
  CLUE_CD_MS: 8 * 3600 * 1000,       // after a casket, the streets go quiet for a spell
  TIMED_P: 0.35,           // some steps only answer in a 6h city-hour window
  RIDDLES: {               // district flavor — the riddle text derives from these
    docks: 'Dig where the cranes bow to the sea.',
    canal: 'Under the bridge where the water keeps secrets.',
    brick: 'Between the kilns, where the clay remembers.',
    neon: 'Beneath the sign that never sleeps.',
    cathedral: 'In the shadow of the spire, third stone from grace.',
    foundry: 'Where the slag cools and nobody asks questions.',
  },
  WINDOWS: [               // the timed variants ("when the city sleeps")
    { lo: 0, hi: 5, text: 'when the city sleeps' },
    { lo: 6, hi: 11, text: 'in the working morning' },
    { lo: 12, hi: 17, text: 'in the loud afternoon' },
    { lo: 18, hi: 23, text: 'after the lamps come on' },
  ],
  RANKS: [
    { caskets: 0, title: 'Mudlark' },
    { caskets: 5, title: 'Digger' },
    { caskets: 20, title: 'Treasure Hunter' },
    { caskets: 60, title: 'The Cartographer' },
    { caskets: 150, title: 'Master of the Trail' },   // Tier-4 §D — the deep-legend rung
  ],
};
export const clueRankOf = (n: DomainValue) => [...CLUES.RANKS].reverse().find((r: DomainValue) => Number(n) >= r.caskets) || CLUES.RANKS[0];
CLUES.TIERS = [
  { id: 'easy',   name: 'a Sealed Scroll',    steps: 3, casketMin: 3000,  casketMax: 9000,   weight: 45, relicP: 0.02 },
  { id: 'medium', name: 'a Coded Scroll',     steps: 4, casketMin: 7000,  casketMax: 18000,  weight: 30, relicP: 0.04 },
  { id: 'hard',   name: 'a Cryptic Scroll',   steps: 5, casketMin: 14000, casketMax: 34000,  weight: 16, relicP: 0.08 },
  { id: 'elite',  name: 'a Sovereign Scroll', steps: 6, casketMin: 28000, casketMax: 62000,  weight: 7,  relicP: 0.15 },
  { id: 'master', name: 'a Master Scroll',    steps: 7, casketMin: 55000, casketMax: 120000, weight: 2,  relicP: 0.30 },
];
export const clueTierOf = (id: DomainValue) => CLUES.TIERS.find((t: DomainValue) => t.id === id) || CLUES.TIERS[0];
export const rollClueTier = (r: DomainValue) => {   // r ∈ [0,1) from the caller (game.js) — weighted pick
  const total = CLUES.TIERS.reduce((a: DomainValue, t: DomainValue) => a + t.weight, 0);
  let x = r * total;
  for (const t of CLUES.TIERS) { if (x < t.weight) return t; x -= t.weight; }
  return CLUES.TIERS[0];
};
CLUES.RELICS = [
  { id: 'brass_compass', name: 'A Brass Compass' }, { id: 'smugglers_map', name: "A Smuggler's Map" },
  { id: 'silver_doubloon', name: 'A Silver Doubloon' }, { id: 'jade_idol', name: 'A Jade Idol' },
  { id: 'crown_shard', name: 'A Shard of the Old Crown' }, { id: 'ledger_page', name: "A Page of the Founder's Ledger" },
  { id: 'ivory_die', name: 'A Loaded Ivory Die' }, { id: 'blood_ruby', name: 'The Blood Ruby' },
];
export const clueRelicOf = (id: DomainValue) => CLUES.RELICS.find((r: DomainValue) => r.id === id) || null;
const clueScramble = (s: DomainValue, salt: DomainValue) => {   // a deterministic anagram of the district name
  const a = s.split('');
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(hash01(`clue:scr:${salt}:${s}:${i}`) * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a.join('').toUpperCase();
};
const clueCaesar = (s: DomainValue, k: DomainValue) => s.toUpperCase().replace(/[A-Z]/g, (c: DomainValue) => String.fromCharCode((c.charCodeAt(0) - 65 + k) % 26 + 65));
export const clueStepOf = (salt: DomainValue, step: DomainValue) => {
  const d = DISTRICTS[Math.floor(hash01(`clue:${salt}:${step}:d`) * DISTRICTS.length)].id;
  const timed = hash01(`clue:${salt}:${step}:t`) < CLUES.TIMED_P;
  const w = timed ? CLUES.WINDOWS[Math.floor(hash01(`clue:${salt}:${step}:w`) * CLUES.WINDOWS.length)] : null;
  const k = hash01(`clue:${salt}:${step}:k`);
  let kind = 'riddle', riddle: DomainValue;
  if (k < 0.30) { kind = 'anagram'; riddle = `Unscramble the ground — "${clueScramble(d, salt)}" — and dig there.`; }
  else if (k < 0.55) { const sh = 1 + Math.floor(hash01(`clue:${salt}:${step}:cs`) * 24); kind = 'cipher'; riddle = `A word shifted (Caesar +${sh}): "${clueCaesar(d, sh)}". Decode it and dig.`; }
  else { riddle = CLUES.RIDDLES[d] || `Dig in ${d}.`; }
  return { district: d, window: w, kind, riddle: riddle + (w ? ` Come ${w.text}.` : '') };
};

// ═══ SEASONAL LEAGUE MODIFIERS (slate #6 — the PoE league twist). THE ONE DROP THAT TOUCHES
export const SEASON_LEN = 90;   // 3-month (90-day) seasonal arc — single source of truth across rules, worker, arena, syndicate
export const SEASON_RICO_WINDOW_START = SEASON_LEN - 7;   // final 7 days of the 90-day season (days 84–90)
export const MAX_REVIVES_PER_SEASON = 3;   // caps pre-paid revive consumption per 90-day season so permadeath stays credible
export const SEASON_MODS = [
  { id: 'dead_quiet', name: 'Dead Quiet', blurb: 'The city holds its breath. No twist this season — play it straight.' },
  { id: 'the_crackdown', name: 'The Crackdown', blurb: 'The Bureau is everywhere. Cases build faster; the judges are cheap.',
    lawGainMult: 1.25, laylowMult: 0.75 },
  { id: 'blood_in_the_streets', name: 'Blood in the Streets', blurb: 'The knives are out. Kills loot deeper; going to ground costs more.',
    lootMult: 1.15, safehouseMult: 1.25 },
  { id: 'the_gold_rush', name: 'The Gold Rush', blurb: 'Trade fever. Every good sells rich — move freight while it lasts.',
    tradeSellMult: 1.03 },
  { id: 'prohibition_blackout', name: 'Prohibition Blackout', blurb: 'Clubs run dark and loud jobs earn richer respect while federal scrutiny climbs.',
    lawGainMult: 1.15, crimeRepMult: 1.10 },
  { id: 'dockworkers_strike', name: "Dockworkers' Strike", blurb: 'Harbor bottlenecks squeeze freight — trade bids tick higher while safehouses run dear.',
    tradeSellMult: 1.02, safehouseMult: 1.15 },
];
export const seasonIdxOf = (day = dayOf()) => Math.floor(day / SEASON_LEN);
export const seasonModOf = (seasonIdx = seasonIdxOf()) => {
  const ov = process.env.SEASON_MOD; // TEST-ONLY (boot-guard listed)
  if (ov != null) return SEASON_MODS.find((m: DomainValue) => m.id === ov) || SEASON_MODS[0];
  if ((process.env.SEASON_MODS || 'on') !== 'on') return SEASON_MODS[0];
  const activePool = SEASON_MODS.slice(1);
  return activePool[Math.floor(hash01(`seasonmod:${seasonIdx}:${MARKET_SEED}`) * activePool.length)];
};
export const seasonDaysLeft = (day = dayOf()) => SEASON_LEN - (day % SEASON_LEN);

// ═══ THE WEEKLY BULLETIN — "the word this week" ══════════════════════════════════════════════════
export const BULLETIN = {
  THEMES: [
    { id: 'wetwork',   name: 'Blood Week',  word: 'The families are restless — bodies are the currency this week.',    tab: 'pvp',     spotlight: 'Wet Work',      metric: 'kills',         target: 2,      title: "The Week's Reaper" },
    { id: 'kitchen',   name: 'Cook Week',   word: 'The corners are hungry — product moves fast this week.',            tab: 'kitchen', spotlight: 'The Kitchen',   metric: 'product_moved', target: 250000, title: "The Week's Chemist" },
    { id: 'racing',    name: 'Race Week',   word: 'The strip is packed — engines screaming, pink slips on the line.',  tab: 'races',   spotlight: 'Street Races',  metric: 'race_wins',     target: 3,      title: "The Week's Wheelman" },
    { id: 'boxing',    name: 'Fight Week',  word: 'The crowd wants a show — the ring is the only place to be.',        tab: 'boxing',  spotlight: 'The Fights',    metric: 'boxing_wins',   target: 3,      title: "The Week's Contender" },
    { id: 'smuggling', name: 'Tide Week',   word: 'The docks never sleep this week — freight by the boatload.',        tab: 'scores',  spotlight: 'The Port',      metric: 'smuggled',      target: 300000, title: "The Week's Smuggler" },
    { id: 'heists',    name: 'Score Week',  word: 'Crews are assembling — the vaults are heavy this week.',            tab: 'scores',  spotlight: 'Crew Heists',   metric: 'heists_pulled', target: 2,      title: "The Week's Mastermind" },
    { id: 'world',     name: 'War Week',    word: 'The cartels are exposed — the whole city hunts them this week.',    tab: 'city',    spotlight: 'The Cartels',   metric: 'cartel_damage', target: 750000, title: "The Week's Warlord" },
  ],
};
export const bulletinOf = (wk = weekOf()) => {
  const ov = process.env.BULLETIN_THEME; // TEST-ONLY (boot-guard listed)
  if (ov != null) return BULLETIN.THEMES.find((t: DomainValue) => t.id === ov) || BULLETIN.THEMES[0];
  return BULLETIN.THEMES[Math.floor(hash01(`bulletin:${wk}:${MARKET_SEED}`) * BULLETIN.THEMES.length)];
};

// ═══ PRIME TIME — the nightly synchronous window ═════════════════════════════════════════════════
export const PRIME_TIME = {
  MECHANICS: ['rally', 'happyhour', 'siege'],  // the seed draws among the BUILT mechanics (never a dead night)
  WINDOW_H: 1,                    // the window is one UTC hour
  FORECAST_DAYS: 7,              // how many nights ahead the board shows (anticipation — players plan)
  RALLY_BASE: 2000,             // value-rally: cash for answering the call (the floor at turnout 1)
  RALLY_PER: 500,               // + per OTHER head that answered — turnout-scaled → co-present
  RALLY_TURNOUT_CAP: 20,        // turnout counted up to here (bounds the faucet: max BASE + PER×CAP)
  RALLY_MIN_LVL: 5,             // anti-Sybil floor (the WANTED_MIN_LVL/npcHit-rookie precedent)
  TITLES: ['Night Owl', 'The Faithful', 'Answered the Call', 'The Regular', 'First to the Bar', 'The Usual Suspect'],
  HAPPY_ROUNDS: 3,              // rounds you can buy per night
  HAPPY_CASH: 800,             // value: cash per round (max HAPPY_ROUNDS×HAPPY_CASH = $2,400/night)
  SIEGE_STRIKE: 100,           // damage one fighter lands
  SIEGE_NEED: 3,               // fighters needed to crack it → target = SIEGE_NEED × SIEGE_STRIKE
  SIEGE_CASH: 3000,            // value: the spoils each fighter takes on a WON siege (bounded, once/night)
  SIEGE_TITLE: 'Stormed the Gates',   // honor: the badge for cracking it
  // Curated global overlap peak UTC hours (Americas evening, APAC/EU overlap, EU/Americas overlap)
  // so small/medium playerbases reliably overlap instead of drawing dead 04:00-11:00 UTC desert hours.
  PEAK_HOURS_UTC: [0, 1, 2, 13, 14, 18, 19, 20, 21, 22, 23],
};
export const primeTimeOf = (day = dayOf()) => {
  const M = PRIME_TIME.MECHANICS;
  const mech = process.env.PRIME_TIME_MECH || M[Math.floor(hash01(`pt:mech:${day}:${MARKET_SEED}`) * M.length)];
  const mode = process.env.PRIME_TIME_MODE || (hash01(`pt:mode:${day}:${MARKET_SEED}`) < 0.5 ? 'value' : 'honor');
  const peakHours = PRIME_TIME.PEAK_HOURS_UTC;
  const hour = peakHours[Math.floor(hash01(`pt:hour:${day}:${MARKET_SEED}`) * peakHours.length)];
  const hours = [...new Set([hour, (hour + 8) % 24, (hour + 16) % 24])].sort((a, b) => a - b);
  const title = PRIME_TIME.TITLES[Math.floor(hash01(`pt:title:${day}:${MARKET_SEED}`) * PRIME_TIME.TITLES.length)];
  return { day, mechanic: mech, mode, hour, hours, title };
};

// ═══ FAMILY CHARTERS (the strategy package's ASYMMETRY) ══════════════════════════════════════════
export const FAMILY_CHARTER_FX = {
  EDGE: 0.85,        // what your strong axis costs you
  COST: 1.15,        // …and what the axis you gave up costs you
  HEAT_EDGE: 0.75,   // the Fixers' Bureau pace
  LOSS_COST: 1.25,   // …paid for when a hedge fails
};
export const CHARTERS = [
  { id: 'syndicate', name: 'The Syndicate', blurb: 'Merchants first. Your operations run lean — but you buy peace rather than fight for it, and taking ground costs you more.',
    good: 'operations cost 15% less to run', bad: 'taking turf costs you 15% more',
    upkeepMult: FAMILY_CHARTER_FX.EDGE, turfMult: FAMILY_CHARTER_FX.COST },
  { id: 'outfit', name: 'The Outfit', blurb: 'Soldiers first. You take ground cheaper than anyone — but nobody in this family keeps the books, and the pad runs dear.',
    good: 'taking turf costs you 15% less', bad: 'operations cost 15% more to run',
    turfMult: FAMILY_CHARTER_FX.EDGE, upkeepMult: FAMILY_CHARTER_FX.COST },
  { id: 'fixers', name: 'The Fixers', blurb: 'Politicians first. The Bureau builds its file on your operations slowly — but you hedge, and a stake you lose is mostly gone.',
    good: 'the Bureau heats your operations 25% slower', bad: 'a losing contest stake forfeits 25% more',
    scrutinyMult: FAMILY_CHARTER_FX.HEAT_EDGE, contestLossMult: FAMILY_CHARTER_FX.LOSS_COST },
];
export const familyCharterOf: DomainValue = (id: DomainValue) => CHARTERS.find((c: DomainValue) => c.id === id) || null;
export const charterFx = (id: DomainValue, key: DomainValue) => Number(familyCharterOf(id)?.[key]) || 1;
export const FAMILY_CHARTER = {
  CHANGE_OMR: 240,
  CHANGE_CD_MS: 7 * 24 * 60 * 60 * 1000,
};

// ═══ THE MAP (the strategy package's GEOGRAPHY) ══════════════════════════════════════════════════
export const DISTRICT_ADJ: DomainValue = {
  docks:     ['canal', 'brick'],
  canal:     ['docks', 'foundry', 'neon'],
  foundry:   ['canal', 'brick', 'neon'],
  brick:     ['docks', 'foundry', 'cathedral'],
  neon:      ['canal', 'foundry', 'cathedral'],
  cathedral: ['brick', 'neon'],
};
export const districtNeighbours = (id: DomainValue) => DISTRICT_ADJ[id] || [];
export const MAP = {
  NEIGHBOUR_PREMIUM_MULT: 1.10,
  ADJACENT_MULT: 0.85,
};

// ═══ THE SEASON HAS AN ENDING (the strategy package's ARC — 90-day / 3-month campaign) ═════════
export const SEASON_PHASES = [
  { id: 'opening', name: 'The Opening', from: 0,
    blurb: 'A fresh three-month season. Positions are cheap and nothing is settled — take ground while it is quiet.' },
  { id: 'long_game', name: 'The Long Game', from: 14,
    blurb: 'The city has found its shape. Build, hold, and watch who is climbing.' },
  { id: 'reckoning', name: 'The Reckoning', from: 76,
    blurb: 'The final two weeks. Turf is cheap to challenge, the windows are short and contests settle fast — whatever you are holding when the books close is what the city remembers.',
    contestMsMult: 0.5,      // sealed contests resolve twice as fast → several can land in a night
    floorMult: 0.75,         // the price of challenging held turf drops → incumbents get contested
    watchWindowMult: 0.5 },  // a holder's cheap window halves → you cannot hide behind a declared hour
];
export const seasonDayOf = (day = dayOf()) => day % SEASON_LEN;
export const seasonPhaseOf: DomainValue = (day = dayOf()) => {
  const ov = process.env.SEASON_PHASE; // TEST-ONLY (boot-guard listed)
  if (ov != null) return SEASON_PHASES.find((p: DomainValue) => p.id === ov) || SEASON_PHASES[0];
  const d = seasonDayOf(day);
  let p = SEASON_PHASES[0];
  for (const x of SEASON_PHASES) if (d >= x.from) p = x;
  return p;
};
export const seasonFx = (key: DomainValue, day = dayOf()) => Number(seasonPhaseOf(day)[key]) || 1;
export const seasonPhaseLeft = (day = dayOf()) => {
  const d = seasonDayOf(day);
  const i = SEASON_PHASES.findIndex((p: DomainValue) => p.id === seasonPhaseOf(day).id);
  const next = i + 1 < SEASON_PHASES.length ? SEASON_PHASES[i + 1].from : SEASON_LEN;
  return next - d;
};

// ── MID-SEASON ACTS & DAY-45 HALFTIME CUP (additive pacing arc across the 90-day season) ──
export interface SeasonActDef {
  readonly id: string;
  readonly name: string;
  readonly from: number;
  readonly to: number;
  readonly blurb: string;
  readonly cartelRoutPityBonus: number;
  readonly cartelRoutDropBonus: number;
  readonly uprisingDefBonus: number;
  readonly highTierExposureMult: number;
  readonly sovPointsMult: number;
}
export const HALFTIME_CUP_DAY = 45;
export const SEASON_ACTS: readonly SeasonActDef[] = Object.freeze([
  Object.freeze({
    id: 'act1_opening',
    name: 'Act I — The Opening',
    from: 0,
    to: 13,
    blurb: 'Days 1–14. Fresh streets, cheap ground, and the Opening Night Sprint.',
    cartelRoutPityBonus: 0,
    cartelRoutDropBonus: 0,
    uprisingDefBonus: 0,
    highTierExposureMult: 1,
    sovPointsMult: 1,
  }),
  Object.freeze({
    id: 'act2_cartel_surge',
    name: 'Act II — Cartel Surge',
    from: 14,
    to: 44,
    blurb: 'Days 15–45. Cartels dig in (+15 uprising defense) while routs grant +15% Hot Loot drop odds & +2 Tip-Off pity — culminating in the Day-45 Halftime Cup.',
    cartelRoutPityBonus: 2,
    cartelRoutDropBonus: 0.15,
    uprisingDefBonus: 15,
    highTierExposureMult: 1,
    sovPointsMult: 1,
  }),
  Object.freeze({
    id: 'act3_the_squeeze',
    name: 'Act III — The Squeeze',
    from: 45,
    to: 74,
    blurb: 'Days 46–75. Federal heat exposure climbs 25% faster on Tier 3+ front collections while Stronghold breaches pay 2× Sovereignty points.',
    cartelRoutPityBonus: 0,
    cartelRoutDropBonus: 0,
    uprisingDefBonus: 0,
    highTierExposureMult: 1.25,
    sovPointsMult: 2,
  }),
  Object.freeze({
    id: 'act4_reckoning',
    name: 'Act IV — The Reckoning',
    from: 75,
    to: 89,
    blurb: 'Days 76–90. Fast turf contests, cheaper challenges, and 2× Sovereignty points until the Season Crown locks.',
    cartelRoutPityBonus: 0,
    cartelRoutDropBonus: 0,
    uprisingDefBonus: 0,
    highTierExposureMult: 1,
    sovPointsMult: 2,
  }),
]);
export function seasonActOf(day = dayOf()): SeasonActDef {
  const d = seasonDayOf(day);
  let act = SEASON_ACTS[0];
  for (const x of SEASON_ACTS) if (d >= x.from) act = x;
  return act;
}
export function seasonActFx(key: 'cartelRoutPityBonus' | 'cartelRoutDropBonus' | 'uprisingDefBonus' | 'highTierExposureMult' | 'sovPointsMult', day = dayOf()): number {
  return Number(seasonActOf(day)[key]);
}
export function seasonActLeft(day = dayOf()): number {
  const d = seasonDayOf(day);
  const act = seasonActOf(day);
  return Math.max(1, act.to - d + 1);
}

// ── CRAFTABLE MID/LATE COMBAT MODS (Steel + Cash + Crates, passive per-life upgrades) ──
export interface CombatModDef {
  readonly id: 'mod_tungsten' | 'mod_kevlar' | 'mod_hairtrigger';
  readonly name: string;
  readonly minLvl: number;
  readonly cash: number;
  readonly cb: number;
  readonly steel: number;
  readonly effect: string;
  readonly desc: string;
  readonly fireMult: number;
  readonly raidPowerMult: number;
  readonly vestDefenseMult: number;
  readonly lockForgive: number;
  readonly highCrimeRepMult: number;
}
export const COMBAT_MODS: readonly CombatModDef[] = Object.freeze([
  Object.freeze({
    id: 'mod_tungsten',
    name: 'Tungsten Jacket Rounds',
    minLvl: 35,
    cash: 120_000,
    cb: 10,
    steel: 2,
    effect: '+12% gunfire effectiveness & +12% Cartel raid power',
    desc: 'Machined from Cut Swiss Steel. Punches through heavier vests and cartel bunkers.',
    fireMult: 1.12,
    raidPowerMult: 1.12,
    vestDefenseMult: 1,
    lockForgive: 0,
    highCrimeRepMult: 1,
  }),
  Object.freeze({
    id: 'mod_kevlar',
    name: 'Kevlar-Weave Lining',
    minLvl: 45,
    cash: 220_000,
    cb: 15,
    steel: 3,
    effect: '+18% vest defense multiplier against gunfire',
    desc: 'Layered ballistic weave tailored over any vest — bridges the mid-game armor gap without $OMR.',
    fireMult: 1,
    raidPowerMult: 1,
    vestDefenseMult: 1.18,
    lockForgive: 0,
    highCrimeRepMult: 1,
  }),
  Object.freeze({
    id: 'mod_hairtrigger',
    name: 'Precision Hair-Trigger Kit',
    minLvl: 60,
    cash: 380_000,
    cb: 20,
    steel: 5,
    effect: '+1 Signal Lock forgiveness & +8% respect on Level 35+ crimes',
    desc: 'Watchmaker-tuned springs and tumbler shims for apex solo scores.',
    fireMult: 1,
    raidPowerMult: 1,
    vestDefenseMult: 1,
    lockForgive: 1,
    highCrimeRepMult: 1.08,
  }),
]);
export const combatModOf = (id: DomainValue): CombatModDef | null =>
  COMBAT_MODS.find((m) => m.id === String(id || '')) || null;

// ── THE POPULATION (NPC residents) ─────────────────────────────────────────────────────────────
export const POPULATION: DomainValue = {
  TARGET: 48,              // headcount the worker keeps the city topped up to
  SPAWN_PER_TICK: 4,       // the city fills in visibly instead of appearing all at once
  RETIRE_GENERATIONS: 6,   // a resident's bloodline is retired past this many deaths (caps death:legacy creep)
  BANDS: [
    { id: 'corner',  w: 34, lvl: [2, 9],   seed: [200, 1200],     stat: [4, 12] },
    { id: 'made',    w: 38, lvl: [10, 24], seed: [2000, 12000],   stat: [10, 30] },
    { id: 'capo',    w: 20, lvl: [25, 44], seed: [15000, 60000],  stat: [28, 60] },
    { id: 'boss',    w: 8,  lvl: [45, 70], seed: [60000, 200000], stat: [55, 110] },
  ],
  JAILBIRDS: { TARGET: 2, MIN_S: 240, MAX_S: 400 },
  MARKS: {
    CAR_P:   { made: 0.6, capo: 0.8, boss: 0.9 },
    CAR_VAL: { made: [800, 2000], capo: [2000, 8000], boss: [5000, 20000] },  // catalog value band per band
    FRONT_P: { made: 0.4, capo: 0.6, boss: 0.8 },
    FRONTS:  { made: ['laundromat', 1], capo: ['laundromat', 2], boss: ['restaurant', 1] },  // [kind, tier]
    BOAT_P:  { capo: 0.35, boss: 0.6 },   // always the dinghy — the resale faucet stays petty
    FRONT_INCOME_BPS: 500,                // the sleepy-joint scale on the catalog income curve (sim P9.25 sized 1000→500: the shakedown-cadence ceiling ran ~$683k/day at 10%, ~2× the NPC-trucking parity band — 5% lands ~$342k worst case)
    GOODS_BPS: 1000, GOODS_MAX_UNITS: 10, // freight budget: ≤10% of cash, ≤10 units, spendable-floored
    // ── STEP THREE: the resident's STABLE. Residents field fighters and racers so the PvP boards
    FIGHTER_P: { capo: 0.4, boss: 0.6 },
    RACER_P:   { capo: 0.4, boss: 0.6 },
    STAKE_BPS: 1500,                      // what a resident will put on one bout/match: 15% of pocket
  },
  // ── NPC FAMILIES (omerta-npc-families-design.md). The coach's first social rung — "Nobody
  FAMILIES: {
    TARGET: 3,          // families the worker keeps alive. 0 disables the feature entirely.
    MIN_MEMBERS: 2,     // below this the worker recruits another resident into it
    MAX_MEMBERS: 5,     // far below M3.GANG_MAX_MEMBERS (20), so a player always has room to walk in
    FOUND_BANDS: ['capo', 'boss'],   // the bands that can carry the $25,000 founding cost
    NAMES: [
      ['The Calabrese Ring', 'CAL'], ['Sorrento Social Club', 'SORR'], ['The Ardizzone Crew', 'ARDZ'],
      ['Pellegrino Brothers', 'PELL'], ['The Anselmi Outfit', 'ANSL'], ['Ferrante Trading Co', 'FERR'],
      ['The Vaccaro Family', 'VACC'], ['Lombardo Associates', 'LOMB'],
    ],
  },
};
export const NPC_FIRST = ['Sal', 'Vito', 'Carmine', 'Rocco', 'Nunzio', 'Gino', 'Aldo', 'Silvio',
  'Marco', 'Enzo', 'Bruno', 'Dario', 'Franco', 'Lorenzo', 'Matteo', 'Nico', 'Paulie', 'Renzo',
  'Tommy', 'Vinnie', 'Angelo', 'Bobby', 'Cesare', 'Donnie', 'Emilio', 'Fausto', 'Gaetano', 'Hugo',
  'Ivo', 'Joey', 'Luca', 'Mario', 'Otto', 'Pino', 'Remo', 'Santo', 'Turi', 'Umberto'];
export const NPC_LAST = ['Fontana', 'Marchetti', 'Bellini', 'Corsaro', 'Battaglia', 'Ricci',
  'Moretti', 'Gallo', 'Rizzo', 'Bruno', 'Ferraro', 'Greco', 'Conti', 'Costa', 'Vitale', 'Serra',
  'Pagano', 'Sorrentino', 'Barone', 'Palumbo', 'Longo', 'Farina', 'Grasso', 'Rinaldi', 'Damico',
  'Testa', 'Fabbri', 'Orlando', 'Bianchi', 'Riva', 'Milano', 'Napoli', 'Sciarra', 'Tumbarello'];
export const FIGHTER_MONIKERS = ['The Hammer', 'Ironjaw', 'Lefty', 'The Butcher', 'Two-Ton', 'Sandman',
  'The Wall', 'Cutter', 'Boom-Boom', 'The Ox', 'Nightstick', 'Glass Joe', 'Bulldog', 'The Anvil'];
export const RACER_NAMES = ['Midnight Runner', 'Ash Widow', 'Grey Ghost', 'Lucky Penny', 'Iron Duchess',
  'Smoke Signal', 'Copper Kettle', 'Silent Partner', 'Dark Horse', 'Tin Star', 'Red Vendetta',
  'Paper Moon', 'Quick Nickel', 'Long Shadow', 'Bootleg Bess', 'Cinder Lane'];

export const npcBandOf = (roll: DomainValue) => {
  const total = POPULATION.BANDS.reduce((a: DomainValue, b: DomainValue) => a + b.w, 0);
  let x = roll * total;
  for (const b of POPULATION.BANDS) { x -= b.w; if (x < 0) return b; }
  return POPULATION.BANDS[0];
};
// ── THE POPULATION step two — BEHAVIOURS ───────────────────────────────────────────────────────
POPULATION.BEHAVIOUR = {
  ACT_PER_TICK: 6,          // residents that get a turn each worker tick — the city stirs, it doesn't stampede
  KEEP_FLOOR: 0.35,         // never park more than (1 − this) of a resident's cash: they stay lootable and can back their limits
  GUARD_BPS: 1200,          // bodyguard asking price, as bps of cash (floored at BODYGUARD_MIN_PRICE)
  FADE_BPS: 800,            // back-room dice fade limit (bounded by CASINO.MIN_BET/MAX_BET)
  DUEL_BPS: 900,            // duelling-ladder stake limit (floored at DUELS.STAKE_MIN)
  LOAN_BPS: 3000,           // principal as bps of cash
  LOAN_RATE: [0.15, 0.45],  // the vig they ask
  LOAN_HOURS: [12, 72],
  LOAN_COLLATERAL_MULT: 1.3, // pledged-car floor as a multiple of what's OWED — defaulting always costs more than the loan
  ORDER_BPS: 2500,          // escrow as bps of cash
  ORDER_PRICE_BPS: [9000, 11000], // they bid 90–110% of a good's base — sometimes a bargain, sometimes not
};
// ── THE POPULATION step three — THE TURNOVER ───────────────────────────────────────────────────
POPULATION.TURNOVER = {
  DRAINED_BPS: 1500,  // 15% of what they arrived with
  PER_DAY: 24,        // residents replaced per day — half the city, ≈$500k/day of npc:seed at the mean
};

// ── THE POPULATION step four — RESIDENTS FILL THE SCHEDULED FIELDS ──────────────────────────────
POPULATION.EVENTS = {
  TOURNEY_FIELD: 6,   // residents fill an open poker tournament up to this many entrants (PAYOUTS is 3 places)
  GP_FIELD: 6,        // …an open Grand Prix (residents race their beaters; PAYOUTS is 3 places)
  STAKES_FIELD: 6,    // …an open Stakes (residents with a stable racer; PAYOUTS is 3 places)
  FUTURITY_FIELD: 6,  // …nominate into an open Futurity up to this many RUNNERS (FIELD_MAX is 8 — room for humans)
};

// ── TOKENOMICS v2 (founder-directed 2026-07-27) ──────────────────────────────────────────────────
export const EXCHANGE = {
  RATE: 500,
  DYNAMIC_ABOVE: 1000000,      // pool depth above which window rate scales dynamically with cash supply
  DYNAMIC_STEP: 2500,          // +1 cash/$OMR per $2,500 of exchange_pool depth above DYNAMIC_ABOVE
  MIN_OMR: 6,                  // no dust redemptions
  OPEN: true,
  DAILY_CAP_OMR: 1500,          // per account, rolling 24h — the wash-cap token-bucket pattern
  FUND_BPS: 6500,              // 65% of street_tax.pool feeds the Window
  BURN_BPS: 3500,              // 35% of street_tax.pool permanently burns to curb endgame cash inflation
  LOAN_HOUSE_AUTO_CAP: 50000,  // one-time cold-start bootstrap cap from street_tax.pool into loan_house
};

export const exchangeOpen = () => EXCHANGE.OPEN || process.env.EXCHANGE_OPEN === 'on';

export const FAMILY_YIELD = {
  SEATS: 5,
  WEIGHTS: [5, 4, 3, 2, 1],    // descending by standing rank (the Commission-levy pattern)
  MIN_PAYOUT: 0.01,            // don't write dust rows
  FUND_BPS: 500,   // 5% of each redemption
};

// ═══════════════ THE TRADES — the mastery expansion (omerta-mastery-design.md) ═══════════════
export const MASTERY: DomainValue = {
  TRACKS: [
    { id: 'larceny',     name: 'Larceny',      stat: 'cunning', desc: 'Every job pulled on the streets.' },
    { id: 'wetwork',     name: 'Wet Work',     stat: 'muscle',  desc: 'Kills, shanks, and duels — the lethal arts.' },
    { id: 'chemistry',   name: 'The Cook',     stat: 'cunning', desc: 'Batches cooked, tonics brewed, and product moved.' },
    { id: 'wheels',      name: 'Wheels',       stat: 'speed',   desc: 'Cars boosted, stripped, rigged, and raced.' },
    { id: 'seamanship',  name: 'Seamanship',   stat: 'speed',   desc: 'Contraband landed, dredged, and prizes taken at sea.' },
    { id: 'gambling',    name: 'The Gambler',  stat: 'cunning', desc: 'Action at the tables and the windows.' },
    { id: 'muscle',      name: 'Protection',   stat: 'muscle',  desc: 'Jumps, shakedowns, and standovers.' },
    { id: 'commerce',    name: 'Commerce',     stat: 'cunning', desc: 'Goods moved, order books filled, and markets worked.' },
    { id: 'scores',      name: 'Big Scores',   stat: 'speed',   desc: 'Heists cased and pulled.' },
    { id: 'fists',       name: 'Fisticuffs',   stat: 'muscle',  desc: 'The fight game, corner to canvas.' },
    { id: 'craft',       name: 'Artisan',      stat: 'cunning', desc: 'Workshop forging, salvage, armor kits, steel mods, and foundry ammo.' },
    { id: 'empire',      name: 'Racketeering', stat: 'cunning', desc: 'Rackets, fronts, real estate deeds, and business expansion.' },
    { id: 'syndicate',   name: 'Consigliere',  stat: 'cunning', desc: 'War room ops, politics, concessions, retainers, and megaprojects.' },
    { id: 'espionage',   name: 'Tradecraft',   stat: 'speed',   desc: 'Dossiers, street secrets, wiretaps, and federal evasion.' },
    { id: 'stables',     name: 'Horsemanship', stat: 'speed',   desc: 'Training, conditioning, and racing thoroughbreds at the track.' },
    { id: 'hospitality', name: 'Nightlife',    stat: 'cunning', desc: 'Speakeasy cellars, velvet rope, pouring, and estate hospitality.' },
  ],
  XP_DIVISOR: 15,
  MAX_LVL: 50,
  XP: {
    crime: 3,                  // per SUCCESSFUL §7.2 job (nerve-throttled, the core grind ~180xp/hr)
    jump: 4, shakedown: 6, standover: 10,        // muscle — contest WINS only
    fire: 25, shank: 20, duel: 10,               // wetwork — a kill is rare, gated, expensive
    cook: 12, deal: 6, tonic: 14,                // chemistry — batches, deals, and reserve tonic brewing
    boost: 5, race: 15,                          // wheels — races ride a 2h cooldown
    port: 20, piracy: 25,                        // seamanship — a run is a long clock + supply-capped
    dice: 1, blackjack: 1, numbers: 1, trackbet: 1, // gambling — per resolved play AT A REAL STAKE (below)
    sell: 2, fill: 3, convoy: 15,                // commerce — per freight lot sold / market lot filled / landed convoy
    score: 25, heist: 60, hustle: 18, caper: 18, // scores / caper — 8h/daily cooldown ops + daily 3-stop hustle + Daily Caper
    bout: 25, exhibition: 20,                    // fists — 6h exhibition cd, bouts need a willing rival
    cards: 4, yardtale: 10, pen_break: 15,       // PEN — cards with the crew / yard war story / going over the wall
    primetime: 6,                                // PRIME TIME HAPPY HOUR (honor night) — a round with the crew schools the card sense (gambling)
    casket: 20,                                  // CLUES — multi-step trail casket (2% crime drop + 8h cooldown)
    craft: 12, salvage: 14, forge_ammo: 18, armor_kit: 15, craft_gear: 22, // craft (Artisan)
    buy_racket: 12, upgrade_racket: 14, buy_front: 20, upgrade_front: 18, collect_front: 8, // empire (Racketeering)
    war_op: 22, megaproject: 12, concession: 20, retainer: 15, politics: 14, // syndicate (Consigliere)
    dig_secret: 16, sell_secret: 14, expose_secret: 20, clear_rico: 12, // espionage (Tradecraft)
    stable_train: 10, stable_race: 18, stable_breed: 25, stable: 8, // stables (Horsemanship)
    cellar_stock: 12, speakeasy_pour: 8, gala_host: 24, speakeasy: 4, // hospitality (Nightlife)
  },
  XP_UNITS: { deal: 10, sell: 10, fill: 10 },
  GAMBLER_MIN_STAKE: 1000,
  RANKS: [
    { at: 1,  name: 'Green' },
    { at: 10, name: 'Apprentice' },
    { at: 20, name: 'Made' },
    { at: 30, name: 'Craftsman' },
    { at: 40, name: 'Expert' },
    { at: 50, name: 'Master of the Trade' },
  ],
  HEIR_KEEP_BPS: 2500,
  // ── STEP TWO: MILESTONE PERKS + THE LEVEL-50 TRAIT ──
  MILESTONES: [10, 25, 40],
  PERKS: {
    larceny:     { what: 'jail stints on a busted job',              fx: [0.95, 0.90, 0.85, 0.75] }, // getaway-stack (pacing)
    wetwork:     { what: 'your search clock on a mark',              fx: [0.95, 0.90, 0.85, 0.75] }, // executioner/Vinnie-stack (pacing)
    chemistry:   { what: 'cook time on a batch',                     fx: [0.95, 0.90, 0.85, 0.75] }, // throughput still nerve-bounded at the corner
    wheels:      { what: 'tuning prices at the garage',              fx: [0.95, 0.90, 0.85, 0.75] }, // sink discount — the discounted number is ledgered
    seamanship:  { what: 'hull & engine work at the boatyard',       fx: [0.95, 0.90, 0.85, 0.75] }, // sink discount
    gambling:    { what: 'your PvE table limit at the den',          fx: [1.10, 1.25, 1.50, 2.00] }, // ACCESS only — odds untouched, liability-capped
    muscle:      { what: 'jump & shakedown muscle',                  fx: [1.02, 1.04, 1.06, 1.10] }, // the bruiser contest-mult precedent
    commerce:    { what: 'Black Market listing fees',                fx: [0.90, 0.80, 0.70, 0.50] }, // broker-stack; LIST_FEE_MIN re-asserts after
    scores:      { what: 'the Score lines up sooner',                fx: [0.95, 0.90, 0.85, 0.75] }, // pacing (the safecracker axis, unpaid)
    fists:       { what: 'your fighters heal faster',                fx: [0.90, 0.80, 0.70, 0.50] }, // pacing (the cornerman-cutman axis)
    craft:       { what: 'workshop crafting cash costs',             fx: [0.95, 0.90, 0.85, 0.78] }, // Artisan bench discount
    empire:      { what: 'front pad upkeep bills',                   fx: [0.96, 0.92, 0.88, 0.82] }, // Racketeering upkeep efficiency
    syndicate:   { what: 'family war-op & fortify treasury costs',   fx: [0.95, 0.90, 0.85, 0.80] }, // Consigliere war logistics
    espionage:   { what: 'Info Broker secret payouts',               fx: [1.10, 1.20, 1.30, 1.45] }, // Tradecraft dossier value
    stables:     { what: 'stable training & conditioning fees',      fx: [0.94, 0.88, 0.82, 0.75] }, // Horsemanship feed & paddock credit
    hospitality: { what: 'speakeasy patronage & cellar value',       fx: [1.06, 1.12, 1.18, 1.28] }, // Nightlife house draw
  },
  TRAITS: {
    virtuoso: { name: 'Virtuoso', desc: "The trade's perk deepens to its mastered strength." },
    dynast:   { name: 'Dynast',   desc: 'Your heir inherits HALF this trade\'s schooling instead of a quarter.' },
  },
  TRAIT_HEIR_BPS: 5000, // the dynast echo (vs HEIR_KEEP_BPS for everyone else) — a death-softening dial
  // ── STEP FOUR: STATS BY USE (founder-signed fork: "yes, tightly capped") ──
  STAT_USE: {
    CAP_DAY: 3,      // hard ceiling on use-trained stat points per rolling day
    P_PER_XP: 0.02,  // roll chance per point of mastery XP the action paid (before the gym dim)
    GYM_DIM: 200,    // the gym's own diminishing base — gain chance scales by GYM_DIM/(GYM_DIM+stat)
  },
  LEGEND_RANKS: [
    { at: 0,       name: 'Dabbler' },
    { at: 5000,    name: 'Journeyman of the City' },
    { at: 25000,   name: 'Man of Many Trades' },
    { at: 100000,  name: 'The Complete Criminal' },
    { at: 400000,  name: 'A Legend of the Life' },
  ],
};
// ══ PATHS v2 (TRADES step three) — the specialties AND the disadvantages ══
export const PATH_XP_HOME = 1.5;
export const PATH_XP_RIVAL = 0.6;
export const PATH_SWITCH_CD_MS = 7 * 24 * 3600 * 1000; // switching careers needs a week between moves
export const PATH_FX: DomainValue = {
  gun:     { home: ['wetwork', 'muscle'],     rival: ['commerce', 'chemistry'],
             fx: { jumpAtk: 1.1, hitEff: 1.15, goodsSell: 0.95 } },
  ledger:  { home: ['commerce', 'scores'],    rival: ['wetwork', 'muscle'],
             fx: { racketIncome: 1.1, frontIncome: 1.1, goodsSell: 1.05, jumpAtk: 0.95 } },
  kitchen: { home: ['chemistry', 'larceny'],  rival: ['gambling', 'fists'],
             fx: { dealHeat: 0.75, jailStint: 1.1 }, add: { cookQuality: 0.15 } },
  wheel:   { home: ['wheels', 'seamanship'],  rival: ['chemistry', 'gambling'],
             fx: { convoyTime: 0.9, cookTime: 1.15 } },
  shadow:  { home: ['larceny', 'wetwork'],    rival: ['fists', 'commerce'],
             fx: { searchClock: 0.85, contest: 0.95 } },
  ring:    { home: ['fists', 'gambling'],     rival: ['seamanship', 'scores'],
             fx: { contest: 1.05, healCost: 1.15 } },
};
export const pathFx = (ch: DomainValue, key: DomainValue) => PATH_FX[ch?.path]?.fx?.[key] ?? 1;
export const pathAdd = (ch: DomainValue, key: DomainValue) => PATH_FX[ch?.path]?.add?.[key] ?? 0;
export const pathXpMult = (ch: DomainValue, trackId: DomainValue) => {
  const p = PATH_FX[ch?.path];
  if (!p) return 1;
  if (p.home.includes(trackId)) return PATH_XP_HOME;
  if (p.rival.includes(trackId)) return PATH_XP_RIVAL;
  return 1;
};

export const masteryLvlOf = (xp: DomainValue) =>
  Math.min(MASTERY.MAX_LVL, Math.floor(Math.sqrt(Math.max(0, Number(xp) || 0) / MASTERY.XP_DIVISOR)) + 1);
export const masteryXpFor = (lvl: DomainValue) => MASTERY.XP_DIVISOR * (lvl - 1) * (lvl - 1);
export const masteryRankOf = (lvl: DomainValue) => { let n = MASTERY.RANKS[0].name; for (const r of MASTERY.RANKS) if (lvl >= r.at) n = r.name; return n; };
export const masteryLegendRankOf = (xp: DomainValue) => { let n = MASTERY.LEGEND_RANKS[0].name; for (const r of MASTERY.LEGEND_RANKS) if (Number(xp) >= r.at) n = r.name; return n; };

// ── THE REGIMEN (omerta-training-expansion-design.md, founder-directed 2026-07-30) ──
export const REGIMEN: DomainValue = {
  CAP: 25,                 // discipline level ceiling
  XP_DIVISOR: 15,          // level = floor(√(xp/DIVISOR)) + 1 — the masteryLvlOf curve
  XP_MIN: 8, XP_MAX: 12,   // xp per gym session (rng-audited roll)
  ENERGY: 10,              // same as a core-stat session
  DRILL_XP: 25,            // a claimed trainer drill ≈ 2.5 sessions — drills stay the efficient path
  DISCIPLINES: [
    { id: 'stamina',      name: 'Roadwork',     desc: 'Every level adds +1 to your MAX energy — more gym, garage and crew work per day.' },
    { id: 'composure',    name: 'Steady Hands', desc: 'Every 2 levels add +1 to your MAX nerve — a deeper pool for the crime loop.' },
    { id: 'conditioning', name: 'Iron Chin',    desc: 'Healing up costs less — 1% off the Doc\'s bill per level (floor 25% off).' },
    { id: 'marksmanship', name: 'The Range',    desc: 'A steadier shot in a DUEL — a small edge on the rated ladder per level.' },
    { id: 'presence',     name: 'Work the Room', desc: 'The city remembers you — +1 to your DAILY Underworld standing budget per level.' },
    // ── the 2026-08-21 trio (founder-directed: "add more stats to the characters") — each the
    { id: 'handling',  name: 'White Knuckle', desc: 'A steadier hand at speed — a small edge on YOUR score in any street race per level.' },
    { id: 'poise',     name: 'Cool Head',     desc: 'Laying low costs less — 1% off per level (floor 25% off).' },
    { id: 'vigilance', name: 'Night Eyes',    desc: 'Your convoys ride harder to ambush — a little extra guard defense per level.' },
  ],
  CONDITIONING_BPS: 100,   // heal ×(1 − bps·lvl/10⁴), floored…
  CONDITIONING_FLOOR: 0.75,
  DUEL_ADD: 0.6,           // marksmanship: + lvl × this to YOUR duel score (ELO self-corrects)
  HANDLING_ADD: 0.5,       // handling: + (lvl−1) × this to YOUR race score (the DUEL_ADD twin — variance-buried)
  POISE_BPS: 100,          // laylow ×(1 − bps·(lvl−1)/10⁴), floored… (the Iron Chin twin on the laylow sink)
  POISE_FLOOR: 0.75,
  VIGILANCE_DEF: 0.5,      // + (lvl−1) × this to YOUR convoy's stored guard defense at depart (defense-side —
  TRAINERS: { doc: 'conditioning', armorer: 'marksmanship', harbor: 'stamina', madame: 'presence', fixer: 'composure', cornerman: 'lowest' },
  DRILL_TASKS: [
    { kind: 'crime', n: [3, 5], how: 'pull clean jobs on the Streets' },
    { kind: 'train', n: [2, 3], how: 'gym sessions (any stat or discipline)' },
    { kind: 'gta',   n: [1, 1], how: 'boost a car in The Garage' },
    { kind: 'goods', n: [2, 4], how: 'buy or sell trade goods on the Streets' },
    { kind: 'melt',  n: [1, 1], how: 'melt a car down in The Garage' },
    { kind: 'heist', n: [1, 1], how: 'pull the Daily Score' },
  ],
};
export const disciplineLvlOf = (xp: DomainValue) =>
  Math.min(REGIMEN.CAP, Math.floor(Math.sqrt(Math.max(0, Number(xp) || 0) / REGIMEN.XP_DIVISOR)) + 1);
{ // load guard for the forge↔regimen seam (here rather than in WALLET_FORGE's own guard because
  const ids = new Set(REGIMEN.DISCIPLINES.map((d: DomainValue) => d.id));
  const arch = Object.keys(WALLET_FORGE.ARCHETYPES);
  if (arch.length !== 12) throw new Error(`WALLET_FORGE.ARCHETYPES: ${arch.length} archetypes, the founder-directed catalog is 12`);
  for (const [k, a] of Object.entries(WALLET_FORGE.ARCHETYPES as DomainRow))
    if (!ids.has(a.affinity)) throw new Error(`WALLET_FORGE.${k}: affinity '${a.affinity}' is not a regimen discipline`);
  const members = Object.values(FORGE_FAMILIES).flat();
  if (members.length !== arch.length || new Set(members).size !== members.length)
    throw new Error('FORGE_FAMILIES must cover every archetype exactly once');
  for (const m of members)
    if (!Object.hasOwn(WALLET_FORGE.ARCHETYPES, m)) throw new Error(`FORGE_FAMILIES names '${m}', which is not an archetype`);
  for (const fam of Object.keys(FORGE_FAMILIES))
    if (!Object.hasOwn(WALLET_FORGE.ARCHETYPES, fam)) throw new Error(`FORGE_FAMILIES family '${fam}' must itself be an archetype (backward compat: the original ids lead their families)`);
}
export const energyCapOf = (lvl: DomainValue, assetCap = 0, disc: DomainValue = null, ladder = 0) =>
  50 + 2 * lvl + assetCap + (disc ? disciplineLvlOf(disc.stamina || 0) - 1 : 0) + (Number(ladder) || 0);
export const nerveCapOf = (lvl: DomainValue, disc: DomainValue = null, ladder = 0) =>
  10 + lvl + (disc ? Math.floor((disciplineLvlOf(disc.composure || 0) - 1) / 2) : 0) + (Number(ladder) || 0);
export const drillOf = (npc: DomainValue, day = dayOf()) => {
  const t = REGIMEN.DRILL_TASKS[Math.floor(hash01(`drill:${npc}:${day}`) * REGIMEN.DRILL_TASKS.length) % REGIMEN.DRILL_TASKS.length];
  const n = t.n[0] + Math.floor(hash01(`drilln:${npc}:${day}`) * (t.n[1] - t.n[0] + 1));
  return { kind: t.kind, n, how: t.how };
};

// ── THE HUSTLE (crime-loop interactivity, founder-directed 2026-07-30: "send the user down a
export const HUSTLE = {
  PAY_PER_LVL: 200,     // payoff = max(PAY_MIN, PAY_PER_LVL × level) — once a day
  PAY_MIN: 600,
  LEGWORK: [
    { kind: 'crime', how: 'pull a job' },
    { kind: 'goods', how: 'move trade goods (buy or sell on the Streets)' },
    { kind: 'train', how: 'put in a session at the gym' },
  ],
};
export const hustleOf = (chId: DomainValue, day = dayOf()) => {
  const pick = (s: DomainValue, n: DomainValue) => Math.floor(hash01(`hustle:${chId}:${day}:${s}`) * n) % n;
  const rest = DISTRICTS.map((d: DomainValue) => d.id);
  const stops = ['a', 'b', 'c'].map((s: DomainValue) => rest.splice(pick(s, rest.length), 1)[0]);
  const contact = `${SOLDIERS.FIRST[pick('f', SOLDIERS.FIRST.length)]} ${SOLDIERS.LAST[pick('l', SOLDIERS.LAST.length)]}`;
  return { stops, contact, leg: HUSTLE.LEGWORK[pick('k', HUSTLE.LEGWORK.length)] };
};

// ═══════════ THE CAREER — the post-First-Week progression ladder (task #308) ═══════════
export const CAREER = {
  NEED: 4,             // claims that open the next tier
  TIERS: [
    { id: 'associate', name: 'Associate', capstone: 3000, tasks: [
      { id: 'ca_path',    name: 'Declare your Path',        cash: 1000, how: 'At level 5 — the Declare Your Path card on the Streets.', tab: 'streets' },
      { id: 'ca_strap',   name: 'Get strapped',             cash: 1000, how: 'Buy any gun at the Garage armory.', tab: 'garage' },
      { id: 'ca_wheels',  name: 'Get wheels',               cash: 1000, how: 'Boost a car — The Garage.', tab: 'garage' },
      { id: 'ca_bank',    name: 'Bank $25,000',             cash: 1000, how: 'The Bank on the Streets — pocket cash is lootable, banked clears in 2h.', tab: 'streets' },
      { id: 'ca_regimen', name: 'Train a discipline',       cash: 1000, how: 'The Gym & The Regimen drawer on the Streets — any of the eight.', tab: 'streets' },
      { id: 'ca_hustle',  name: 'Complete a daily hustle',  cash: 1000, how: "TONIGHT'S HUSTLE card on the Streets — three stops across town.", tab: 'streets' },
    ] },
    { id: 'soldier', name: 'Soldier', capstone: 7500, tasks: [
      { id: 'so_jump',    name: 'Win a jump',               cash: 2500, how: 'Wet Work → The Streets roster → jump somebody (a win schools your muscle).', tab: 'pvp' },
      { id: 'so_earner',  name: 'Buy an earner',            cash: 2500, how: 'A racket or asset — The Empire catalogs.', tab: 'empire' },
      { id: 'so_crew',    name: 'Pull a crew heist',        cash: 2500, how: 'Big Scores — plan one or join an open crew.', tab: 'scores' },
      { id: 'so_product', name: 'Move product',             cash: 2500, how: 'The Kitchen — cook a batch, deal it on the corner.', tab: 'kitchen' },
      { id: 'so_fight',   name: 'Win a fight',              cash: 2500, how: 'A duel (Wet Work) or a boxing bout (The Fights) — winning is what counts.', tab: 'pvp' },
      { id: 'so_trade',   name: 'Turn a trade profit',      cash: 2500, how: 'Buy trade goods cheap, sell them dear — the Trade Winds board on The City shows the spread.', tab: 'streets' },
    ] },
    { id: 'made', name: 'Made Man', capstone: 15000, tasks: [
      { id: 'md_front',   name: 'Open a front',             cash: 5000, how: 'A business front — The Empire (level 15 for the Laundromat).', tab: 'empire' },
      { id: 'md_family',  name: 'Join a family',            cash: 5000, how: 'The Family — join one off the board, or found your own.', tab: 'family' },
      { id: 'md_freight', name: 'Land a shipment',          cash: 5000, how: 'A Port run (The Port) or a convoy delivered (Big Scores).', tab: 'port' },
      { id: 'md_stable',  name: 'Sign a fighter or racer',  cash: 5000, how: 'The Fights (a boxer) or The Stable (a dog or a horse).', tab: 'boxing' },
      { id: 'md_legit',   name: 'Put $OMR to work',         cash: 5000, how: 'Going Legit — stake any amount; a committed balance climbs the ladder.', tab: 'portfolio' },
      { id: 'md_shield',  name: 'Buy protection',           cash: 5000, how: 'A safehouse stay or a bodyguard — Wet Work → Your Defenses.', tab: 'pvp' },
    ] },
    { id: 'capo', name: 'Capo', capstone: 30000, tasks: [
      { id: 'cp_vice',    name: 'Beat the odds',            cash: 10000, how: 'A real stake at the Den ($1,000+ schools you), a race win, or a purse at the Fights.', tab: 'den' },
      { id: 'cp_kingpin', name: 'Move serious weight',      cash: 10000, how: 'Lifetime product moved past $50,000 — the Kitchen legend.', tab: 'kitchen' },
      { id: 'cp_spy',     name: 'Work the wires',           cash: 10000, how: 'The Wire — a tap, a sweep, a dossier. Any intel op.', tab: 'wire' },
      { id: 'cp_blood',   name: 'Draw blood',               cash: 10000, how: 'A landed hit — search, then fire. Wetwork is a trade like any other.', tab: 'pvp' },
      { id: 'cp_empire',  name: 'Own three income streams', cash: 10000, how: 'Fronts, rackets, assets — any three earners at once.', tab: 'empire' },
      { id: 'cp_estate',  name: 'Buy a place',              cash: 10000, how: 'The Estate — a Safe House deed to start. It survives death.', tab: 'estate' },
    ] },
    { id: 'don', name: 'The Don', capstone: 60000, tasks: [
      { id: 'dn_legend',  name: 'Build a legend',           cash: 20000, how: 'Any lifetime legend past $250,000 — smuggled, product moved, or racket income.', tab: 'city' },
      { id: 'dn_master',  name: 'Master a trade',           cash: 20000, how: 'Any trade to level 25 — The Trades on The Life.', tab: 'life' },
      { id: 'dn_dynasty', name: 'Get made for good',        cash: 20000, how: 'Mint the identity — the bloodline made permanent. The fee is ETH; the mission ladder grants a credit outright.', tab: 'portfolio' },
      { id: 'dn_monument',name: 'Put your name in stone',   cash: 20000, how: 'Contribute to the Megaproject — The City. The plaque is forever.', tab: 'city' },
      { id: 'dn_champ',   name: 'Take a crown',             cash: 20000, how: '10 boxing wins, 10 race wins, or 5 duel wins — any champion’s record.', tab: 'boxing' },
      { id: 'dn_name',    name: 'Become a level-40 name',   cash: 20000, how: 'Level 40. The city knows who you are.', tab: 'streets' },
    ] },
    { id: 'commission_boss', name: 'Commission Boss', capstone: 100000, tasks: [
      { id: 'cb_chair',     name: 'Command a family table',     cash: 35000, how: 'Lead a family as Boss or Underboss — The Family.', tab: 'family' },
      { id: 'cb_cartel',    name: 'Half-million cartel ledger', cash: 35000, how: 'Cross $500,000 combined contraband smuggled, product moved, or tycoon earnings.', tab: 'port' },
      { id: 'cb_syndicate', name: 'Master five trades',         cash: 35000, how: 'School five underworld trades and push any trade to Level 35+ — The Trades.', tab: 'life' },
      { id: 'cb_warchest',  name: 'Build a $250,000 war chest', cash: 35000, how: 'Hold $250,000 in personal cash/bank or your family treasury.', tab: 'streets' },
      { id: 'cb_compound',  name: 'Anchor the bloodline',       cash: 35000, how: 'Hold an Estate deed, a minted bloodline, and at least 5 staked $OMR.', tab: 'estate' },
      { id: 'cb_overlord',  name: 'Full-spectrum syndicate',    cash: 35000, how: 'Reach Level 40+ with a confirmed kill, a crew score, and a wire op on your record.', tab: 'city' },
    ] },
    { id: 'syndicate_kingpin', name: 'Syndicate Kingpin', capstone: 175000, tasks: [
      { id: 'sk_level',     name: 'Reach Level 65',               cash: 55000, how: 'Level 65 — apex operator status across the city.', tab: 'streets' },
      { id: 'sk_mod',       name: 'Forge a steel combat mod',     cash: 55000, how: 'Craft Tungsten Rounds, Kevlar Lining, or a Hair-Trigger Kit at the Workshop.', tab: 'garage' },
      { id: 'sk_heists',    name: 'Pull ten Big Scores',          cash: 55000, how: 'Complete 10 Crew Heists — Big Scores.', tab: 'scores' },
      { id: 'sk_ledger',    name: 'Cross $1.5M syndicate ledger', cash: 55000, how: 'Push combined smuggled, product moved, and tycoon earnings past $1,500,000.', tab: 'empire' },
      { id: 'sk_trades',    name: 'Push a trade to Level 45',     cash: 55000, how: 'Advance any underworld trade to Level 45+ — The Trades.', tab: 'life' },
      { id: 'sk_estate',    name: 'Hold a Tier-3+ Estate',        cash: 55000, how: 'Upgrade your Estate to a Townhouse (Tier 3) or higher.', tab: 'estate' },
    ] },
    { id: 'immortal_don', name: 'Immortal Don', capstone: 300000, tasks: [
      { id: 'id_level',     name: 'Reach Level 90',               cash: 85000, how: 'Level 90 — living legend on the city spine.', tab: 'streets' },
      { id: 'id_blood',     name: 'Proven warlord record',        cash: 85000, how: 'Log 5 confirmed kills or $2,500,000 lifetime cartel raid damage.', tab: 'pvp' },
      { id: 'id_heists',    name: 'Master twenty-five Big Scores', cash: 85000, how: 'Complete 25 Crew Heists — unlocks The Federal Reserve tier.', tab: 'scores' },
      { id: 'id_warchest',  name: 'Command a $1M war chest',      cash: 85000, how: 'Hold $1,000,000+ in personal cash/bank or your family treasury.', tab: 'family' },
      { id: 'id_prestige',  name: 'Forge a generational line',    cash: 85000, how: 'Accumulate 25+ bloodline Prestige or retire an Elder.', tab: 'estate' },
      { id: 'id_empire',    name: 'Grandmaster of six trades',    cash: 85000, how: 'School 6 underworld trades and push at least one to Level 50+.', tab: 'life' },
    ] },
  ],
};

// ═══════════ THE BOOK — nine-chapter progression ledger over existing city facts ═══════════
const weenieLevel = (kind: string, ref: string) =>
  Number((kind === 'racket' ? RACKETS.find((r: DomainValue) => r.id === ref) : CRIMES.find((c: DomainValue) => c.id === ref))?.lvl || 0);
const weenieName = (kind: string, ref: string, fallback: string) =>
  String((kind === 'racket' ? RACKETS.find((r: DomainValue) => r.id === ref) : CRIMES.find((c: DomainValue) => c.id === ref))?.name || fallback);

export const BOOK: DomainValue = {
  TAB_GATE_FROM: '2026-12-12T00:00:00Z',
  WEENIES: [
    { id: 'floor',       kind: 'racket', ref: 'floor',       name: weenieName('racket', 'floor', 'The Casino Floor'),      lvl: weenieLevel('racket', 'floor'),       tab: 'empire',  tagline: 'Own the house edge.' },
    { id: 'counting',    kind: 'crime',  ref: 'counting',    name: weenieName('crime', 'counting', "Rival's Counting Room"), lvl: weenieLevel('crime', 'counting'),   tab: 'streets', tagline: 'Hit a syndicate cash room.' },
    { id: 'commission',  kind: 'racket', ref: 'commission',  name: weenieName('racket', 'commission', 'The Commission Seat'), lvl: weenieLevel('racket', 'commission'), tab: 'family',  tagline: 'Sit at the five-family table.', chair: true },
    { id: 'grandcasino', kind: 'crime',  ref: 'grandcasino', name: weenieName('crime', 'grandcasino', 'Grand Casino Vault'), lvl: weenieLevel('crime', 'grandcasino'), tab: 'streets', tagline: 'Crack the flagship vault.' },
    { id: 'depository',  kind: 'crime',  ref: 'depository',  name: weenieName('crime', 'depository', 'Federal Depository'),  lvl: weenieLevel('crime', 'depository'),  tab: 'streets', tagline: 'Empty the city reserve.' },
  ],
  CHAPTERS: [
    {
      id: 'ch1_street_thug', name: 'Street Thug', lvl: RANKS[0].lvl, nextLvl: RANKS[1].lvl,
      beat: 'You have a corner, a piece, and a name people remember.',
      milestones: [
        { id: 'ch1_first_night', title: 'First Night on the Block', missions: [
          { id: 'b_first_steps', title: 'Get on the board', tab: 'streets', goals: [
            { id: 'g_ob_crime', label: 'Pull your first job', kind: 'onboard', ref: 'ob_crime' },
            { id: 'g_ob_boost', label: 'Boost your first car', kind: 'onboard', ref: 'ob_boost' },
            { id: 'g_ob_bank', label: 'Open a bank account', kind: 'onboard', ref: 'ob_bank' },
          ] },
          { id: 'b_kit_up', title: 'Kit up for the street', tab: 'garage', goals: [
            { id: 'g_ca_strap', label: 'Buy a gun at the armory', kind: 'career', ref: 'ca_strap' },
            { id: 'g_ca_wheels', label: 'Keep a car in the garage', kind: 'career', ref: 'ca_wheels' },
            { id: 'g_ca_regimen', label: 'Train any discipline', kind: 'career', ref: 'ca_regimen' },
          ] },
        ] },
        { id: 'ch1_oath', title: 'The Oath & Early Jobs', missions: [
          { id: 'b_swear_path', title: 'Swear a Path at level 5', tab: 'streets', goals: [
            { id: 'g_lvl_5', label: 'Reach Level 5', kind: 'level', at: 5 },
            { id: 'g_ob_path', label: 'Choose your Path', kind: 'onboard', ref: 'ob_path' },
          ] },
          { id: 'b_early_jobs', title: 'Run your first contracts', tab: 'streets', goals: [
            { id: 'g_m1', label: 'Prove Yourself', kind: 'mission', ref: 'm1' },
            { id: 'g_m10', label: 'The Message', kind: 'mission', ref: 'm10' },
            { id: 'g_m2', label: 'The Collection Run', kind: 'mission', ref: 'm2' },
            { id: 'g_m11', label: 'The Witness Problem', kind: 'mission', ref: 'm11' },
            { id: 'g_m3', label: 'Silence the Rat', kind: 'mission', ref: 'm3' },
          ] },
          { id: 'b_first_stack', title: 'Build a street cushion', tab: 'streets', goals: [
            { id: 'g_ca_bank', label: 'Bank $25,000', kind: 'career', ref: 'ca_bank' },
            { id: 'g_ca_hustle', label: 'Complete a daily hustle', kind: 'career', ref: 'ca_hustle' },
            { id: 'g_skill_1', label: 'Learn your first skill', kind: 'owned', check: 'skills', at: 1 },
            { id: 'g_ob_family', label: 'Join a family', kind: 'onboard', ref: 'ob_family' },
          ] },
        ] },
      ],
    },
    {
      id: 'ch2_hustler', name: 'Hustler', lvl: RANKS[1].lvl, nextLvl: RANKS[2].lvl,
      beat: 'The back rooms and docks know your voice now.',
      milestones: [
        { id: 'ch2_earners', title: 'Open Your First Lines', missions: [
          { id: 'b_hustler_rank', title: 'Break into Hustler rank', tab: 'streets', goals: [
            { id: 'g_lvl_10', label: 'Reach Level 10', kind: 'level', at: 10 },
            { id: 'g_so_earner', label: 'Buy your first earner', kind: 'career', ref: 'so_earner' },
            { id: 'g_so_trade', label: 'Turn a trade profit', kind: 'career', ref: 'so_trade' },
            { id: 'g_so_product', label: 'Move product from the Kitchen', kind: 'career', ref: 'so_product' },
          ] },
          { id: 'b_hustler_action', title: 'Test your crew and fists', tab: 'scores', goals: [
            { id: 'g_so_crew', label: 'Pull a crew heist', kind: 'career', ref: 'so_crew' },
            { id: 'g_so_jump', label: 'Win a street jump', kind: 'career', ref: 'so_jump' },
            { id: 'g_so_fight', label: 'Win a duel or boxing bout', kind: 'career', ref: 'so_fight' },
          ] },
          { id: 'b_hustler_fronts', title: 'Step into fronts and freight', tab: 'empire', goals: [
            { id: 'g_lvl_15', label: 'Reach Level 15', kind: 'level', at: 15 },
            { id: 'g_md_front', label: 'Open a business front', kind: 'career', ref: 'md_front' },
            { id: 'g_md_family', label: 'Stand with a family', kind: 'career', ref: 'md_family' },
            { id: 'g_md_freight', label: 'Land a port or convoy shipment', kind: 'career', ref: 'md_freight' },
            { id: 'g_mast_5', label: 'School any trade to Level 5', kind: 'mastery', at: 5 },
          ] },
        ] },
        { id: 'ch2_ledger', title: 'Mid-Town Contracts', missions: [
          { id: 'b_ch2_jobs_a', title: 'Clear the dockside ledger', tab: 'streets', goals: [
            { id: 'g_m12', label: 'The Warehouse Ledger', kind: 'mission', ref: 'm12' },
            { id: 'g_m13', label: 'Debt of Honor', kind: 'mission', ref: 'm13' },
            { id: 'g_m4', label: 'The Dockside Heist', kind: 'mission', ref: 'm4' },
            { id: 'g_m26', label: 'The Taste Test', kind: 'mission', ref: 'm26' },
            { id: 'g_m14', label: 'The Long Drive', kind: 'mission', ref: 'm14' },
          ] },
          { id: 'b_ch2_jobs_b', title: 'Hold the quiet wards', tab: 'streets', goals: [
            { id: 'g_m29', label: 'The Quiet Ward', kind: 'mission', ref: 'm29' },
            { id: 'g_m30', label: 'The Fire Inspector', kind: 'mission', ref: 'm30' },
            { id: 'g_m15', label: 'Squeeze the Squeeze', kind: 'mission', ref: 'm15' },
            { id: 'g_m31', label: "The Longshoremen's Vote", kind: 'mission', ref: 'm31' },
          ] },
        ] },
      ],
    },
    {
      id: 'ch3_runner', name: 'Runner', lvl: RANKS[2].lvl, nextLvl: RANKS[3].lvl,
      beat: 'The whole city map is open — fronts, deeds, stables, and estates.',
      milestones: [
        { id: 'ch3_syndicate', title: 'Expand the Operation', missions: [
          { id: 'b_runner_rank', title: 'Establish your syndicate footprint', tab: 'empire', goals: [
            { id: 'g_lvl_22', label: 'Reach Level 22', kind: 'level', at: 22 },
            { id: 'g_md_stable', label: 'Sign a fighter or racer', kind: 'career', ref: 'md_stable' },
            { id: 'g_md_shield', label: 'Buy safehouse or bodyguard protection', kind: 'career', ref: 'md_shield' },
            { id: 'g_md_legit', label: 'Stake $OMR on Going Legit', kind: 'career', ref: 'md_legit' },
            { id: 'g_skill_3', label: 'Learn 3 skills', kind: 'owned', check: 'skills', at: 3 },
          ] },
          { id: 'b_runner_estate', title: 'Put down roots', tab: 'estate', goals: [
            { id: 'g_cp_estate', label: 'Buy your first Estate deed', kind: 'career', ref: 'cp_estate' },
            { id: 'g_estate_1', label: 'Own a Safe House (Tier 1)', kind: 'owned', check: 'estate', at: 1 },
            { id: 'g_speakeasy', label: 'Open a Speakeasy', kind: 'owned', check: 'speakeasy' },
            { id: 'g_cp_vice', label: 'Beat the odds at Vice or Fights', kind: 'career', ref: 'cp_vice' },
            { id: 'g_mast_10', label: 'School any trade to Level 10', kind: 'mastery', at: 10 },
          ] },
        ] },
        { id: 'ch3_contracts', title: 'City Hall Contracts', missions: [
          { id: 'b_ch3_jobs_a', title: 'Take a seat at the table', tab: 'streets', goals: [
            { id: 'g_m32', label: 'The Empty Ambulance', kind: 'mission', ref: 'm32' },
            { id: 'g_m33', label: "The Widow's Rent", kind: 'mission', ref: 'm33' },
            { id: 'g_m5', label: 'Sit at the Table', kind: 'mission', ref: 'm5' },
            { id: 'g_m34', label: 'The Sunday Edition', kind: 'mission', ref: 'm34' },
          ] },
          { id: 'b_ch3_jobs_b', title: 'Run the long con', tab: 'streets', goals: [
            { id: 'g_m16', label: 'The Insurance Job', kind: 'mission', ref: 'm16' },
            { id: 'g_m35', label: 'The Vacancy', kind: 'mission', ref: 'm35' },
            { id: 'g_m36', label: "The Comptroller's Books", kind: 'mission', ref: 'm36' },
            { id: 'g_m6', label: 'The Long Con', kind: 'mission', ref: 'm6' },
          ] },
        ] },
      ],
    },
    {
      id: 'ch4_enforcer', name: 'Enforcer', lvl: RANKS[3].lvl, nextLvl: RANKS[4].lvl,
      beat: 'You carry weight in every district and the Casino Floor is in reach.',
      milestones: [
        { id: 'ch4_muscle', title: 'Command the Territory', missions: [
          { id: 'b_enforcer_rank', title: 'Step into Enforcer rank', tab: 'empire', goals: [
            { id: 'g_lvl_35', label: 'Reach Level 35', kind: 'level', at: 35 },
            { id: 'g_cp_empire', label: 'Own three income streams', kind: 'career', ref: 'cp_empire' },
            { id: 'g_cp_spy', label: 'Run an intel op on The Wire', kind: 'career', ref: 'cp_spy' },
            { id: 'g_cp_blood', label: 'Draw blood on Wet Work', kind: 'career', ref: 'cp_blood' },
            { id: 'g_cp_kingpin', label: 'Move $50,000 lifetime product', kind: 'career', ref: 'cp_kingpin' },
          ] },
          { id: 'b_enforcer_assets', title: 'Claim the Casino Floor & Row House', tab: 'empire', goals: [
            { id: 'g_racket_floor', label: 'Own The Casino Floor racket', kind: 'owned', check: 'racketId', ref: 'floor' },
            { id: 'g_estate_2', label: 'Upgrade Estate to Row House (Tier 2)', kind: 'owned', check: 'estate', at: 2 },
            { id: 'g_seal_1', label: 'Forge a Family Wax Seal (Tier 1)', kind: 'owned', check: 'seal', at: 1 },
            { id: 'g_found_1', label: 'Endow a Community Fund (Tier 1)', kind: 'owned', check: 'foundation', at: 1 },
            { id: 'g_lvl_40', label: 'Become a Level 40 name', kind: 'career', ref: 'dn_name' },
          ] },
        ] },
        { id: 'ch4_contracts', title: 'Heavy Contracts', missions: [
          { id: 'b_ch4_jobs_a', title: 'Break the blockade', tab: 'streets', goals: [
            { id: 'g_m17', label: 'The Motor Pool', kind: 'mission', ref: 'm17' },
            { id: 'g_m18', label: 'Break the Blockade', kind: 'mission', ref: 'm18' },
            { id: 'g_m27', label: 'Pure', kind: 'mission', ref: 'm27' },
            { id: 'g_m37', label: "The Alderman's Zoning", kind: 'mission', ref: 'm37' },
          ] },
          { id: 'b_ch4_jobs_b', title: 'Ghost the armored convoy', tab: 'streets', goals: [
            { id: 'g_m38', label: 'The Armored Transfer', kind: 'mission', ref: 'm38' },
            { id: 'g_m7', label: 'Ghost the Convoy', kind: 'mission', ref: 'm7' },
            { id: 'g_m39', label: 'The Harbor Tariff', kind: 'mission', ref: 'm39' },
          ] },
        ] },
      ],
    },
    {
      id: 'ch5_associate', name: 'Associate', lvl: RANKS[4].lvl, nextLvl: RANKS[5].lvl,
      beat: 'You are known across the city — bloodline, trades, and real capital.',
      milestones: [
        { id: 'ch5_legend', title: 'Build a City Legend', missions: [
          { id: 'b_assoc_rank', title: 'Make your name permanent', tab: 'portfolio', goals: [
            { id: 'g_lvl_50', label: 'Reach Level 50', kind: 'level', at: 50 },
            { id: 'g_dn_legend', label: 'Cross $250,000 in any lifetime legend', kind: 'career', ref: 'dn_legend' },
            { id: 'g_dn_master', label: 'Master any trade to Level 25', kind: 'career', ref: 'dn_master' },
            { id: 'g_dn_dynasty', label: 'Mint your bloodline identity', kind: 'career', ref: 'dn_dynasty' },
            { id: 'g_dn_monument', label: 'Contribute to the City Monument', kind: 'career', ref: 'dn_monument' },
          ] },
          { id: 'b_assoc_holdings', title: 'Climb the Legit & Estate ladders', tab: 'estate', goals: [
            { id: 'g_dn_champ', label: 'Take a champion crown', kind: 'career', ref: 'dn_champ' },
            { id: 'g_estate_3', label: 'Upgrade Estate to Uptown Brownstone (Tier 3)', kind: 'owned', check: 'estate', at: 3 },
            { id: 'g_seal_2', label: 'Upgrade Family to Brass Seal (Tier 2)', kind: 'owned', check: 'seal', at: 2 },
            { id: 'g_found_2', label: 'Endow Youth League Foundation (Tier 2)', kind: 'owned', check: 'foundation', at: 2 },
            { id: 'g_ladder_1', label: 'Reach Rung 1 on the Stake Ladder', kind: 'owned', check: 'ladder', at: 1 },
            { id: 'g_skill_6', label: 'Learn 6 skills', kind: 'owned', check: 'skills', at: 6 },
            { id: 'g_bond_active', label: 'Underwrite a City Bond', kind: 'owned', check: 'bonds', when: 'bondsActive' },
          ] },
        ] },
        { id: 'ch5_contracts', title: 'Courthouse Contracts', missions: [
          { id: 'b_ch5_jobs', title: 'Own the courthouse calendar', tab: 'streets', goals: [
            { id: 'g_m19', label: "The Judge's Calendar", kind: 'mission', ref: 'm19' },
            { id: 'g_m20', label: 'The Counterfeit Summer', kind: 'mission', ref: 'm20' },
            { id: 'g_m8', label: 'The Velvet Coup', kind: 'mission', ref: 'm8' },
          ] },
        ] },
      ],
    },
    {
      id: 'ch6_soldier', name: 'Soldier', lvl: RANKS[5].lvl, nextLvl: RANKS[6].lvl,
      beat: 'Made in full — five trades schooled and a syndicate war chest.',
      milestones: [
        { id: 'ch6_made', title: 'Full-Spectrum Syndicate', missions: [
          { id: 'b_soldier_rank', title: 'Command a full syndicate', tab: 'family', goals: [
            { id: 'g_lvl_65', label: 'Reach Level 65', kind: 'level', at: 65 },
            { id: 'g_cb_chair', label: 'Lead a family as Boss or Underboss', kind: 'career', ref: 'cb_chair' },
            { id: 'g_cb_cartel', label: 'Cross $500,000 combined cartel ledger', kind: 'career', ref: 'cb_cartel' },
            { id: 'g_cb_syndicate', label: 'School 5 trades and push one to Level 35', kind: 'career', ref: 'cb_syndicate' },
            { id: 'g_cb_warchest', label: 'Hold a $250,000 war chest', kind: 'career', ref: 'cb_warchest' },
          ] },
          { id: 'b_soldier_anchor', title: 'Anchor the bloodline', tab: 'estate', goals: [
            { id: 'g_cb_compound', label: 'Anchor Estate, bloodline, and 5+ staked $OMR', kind: 'career', ref: 'cb_compound' },
            { id: 'g_cb_overlord', label: 'Record a kill, crew score, and wire op', kind: 'career', ref: 'cb_overlord' },
            { id: 'g_made_status', label: 'Earn Made status on the Stake Ladder', kind: 'owned', check: 'made' },
            { id: 'g_estate_4', label: 'Upgrade Estate to Country Estate (Tier 4)', kind: 'owned', check: 'estate', at: 4 },
            { id: 'g_seal_3', label: 'Upgrade Family to Silver Seal (Tier 3)', kind: 'owned', check: 'seal', at: 3 },
            { id: 'g_found_3', label: 'Endow City Trust Foundation (Tier 3)', kind: 'owned', check: 'foundation', at: 3 },
          ] },
        ] },
        { id: 'ch6_contracts', title: 'Syndicate Contracts', missions: [
          { id: 'b_ch6_jobs', title: 'Run one perfect season', tab: 'streets', goals: [
            { id: 'g_m21', label: 'The Silent Partner', kind: 'mission', ref: 'm21' },
            { id: 'g_m28', label: 'The King of Appetites', kind: 'mission', ref: 'm28' },
            { id: 'g_m22', label: 'One Perfect Season', kind: 'mission', ref: 'm22' },
          ] },
        ] },
      ],
    },
    {
      id: 'ch7_capo', name: 'Capo', lvl: RANKS[6].lvl, nextLvl: RANKS[7].lvl,
      beat: 'You have a chair at the Commission and a compound that outlives empires.',
      milestones: [
        { id: 'ch7_commission', title: 'The Commission Table', missions: [
          { id: 'b_capo_rank', title: 'Claim the Commission Seat', tab: 'family', goals: [
            { id: 'g_lvl_80', label: 'Reach Level 80', kind: 'level', at: 80 },
            { id: 'g_racket_comm', label: 'Own The Commission Seat racket', kind: 'owned', check: 'racketId', ref: 'commission' },
            { id: 'g_statecraft_10', label: 'Earn 10 Statecraft in the Commission', kind: 'acct', field: 'statecraft', at: 10 },
            { id: 'g_seal_4', label: 'Upgrade Family to Gold Seal (Tier 4)', kind: 'owned', check: 'seal', at: 4 },
            { id: 'g_found_4', label: 'Endow The Institute Foundation (Tier 4)', kind: 'owned', check: 'foundation', at: 4 },
          ] },
          { id: 'b_capo_empire', title: 'Build The Compound', tab: 'estate', goals: [
            { id: 'g_estate_5', label: 'Upgrade Estate to The Compound (Tier 5)', kind: 'owned', check: 'estate', at: 5 },
            { id: 'g_crown_1', label: 'Crown your Dynasty (Tier 1)', kind: 'acct', field: 'dynasty_crown', at: 1 },
            { id: 'g_rico_seal_1', label: 'Earn a Clean Hands Seal', kind: 'acct', field: 'rico_seals', at: 1 },
            { id: 'g_mast_50', label: 'Push any trade to Level 35', kind: 'mastery', at: 35 },
            { id: 'g_ladder_3', label: 'Reach Rung 2 on the Stake Ladder', kind: 'owned', check: 'ladder', at: 2 },
            { id: 'g_skill_10', label: 'Learn 7 skills', kind: 'owned', check: 'skills', at: 7 },
          ] },
        ] },
        { id: 'ch7_contracts', title: 'Capo Contracts', missions: [
          { id: 'b_ch7_jobs', title: 'Handle foreign delegations', tab: 'streets', goals: [
            { id: 'g_m9', label: 'Empire of Ash', kind: 'mission', ref: 'm9' },
            { id: 'g_m23', label: 'The Foreign Delegation', kind: 'mission', ref: 'm23' },
          ] },
        ] },
      ],
    },
    {
      id: 'ch8_underboss', name: 'Underboss', lvl: RANKS[7].lvl, nextLvl: RANKS[8].lvl,
      beat: 'Only one chair sits above yours. The Palazzo and the Legacy await.',
      milestones: [
        { id: 'ch8_dynasty', title: 'Endgame Institutions', missions: [
          { id: 'b_underboss_rank', title: 'Build the Palazzo & Obsidian Seal', tab: 'estate', goals: [
            { id: 'g_lvl_95', label: 'Reach Level 95', kind: 'level', at: 95 },
            { id: 'g_estate_6', label: 'Upgrade Estate to The Palazzo (Tier 6)', kind: 'owned', check: 'estate', at: 6 },
            { id: 'g_crown_3', label: 'Elevate Dynasty Crown to Tier 3', kind: 'acct', field: 'dynasty_crown', at: 3 },
            { id: 'g_seal_5', label: 'Forge the Obsidian Seal (Tier 5)', kind: 'owned', check: 'seal', at: 5 },
            { id: 'g_found_5', label: 'Endow The Legacy Foundation (Tier 5)', kind: 'owned', check: 'foundation', at: 5 },
          ] },
          { id: 'b_underboss_mastery', title: 'Master the underworld craft', tab: 'life', goals: [
            { id: 'g_mast_75', label: 'Master any trade to Level 50', kind: 'mastery', at: 50 },
            { id: 'g_mast_8tracks', label: 'School 8 distinct trades', kind: 'mastery', tracks: 8 },
            { id: 'g_ladder_5', label: 'Reach Rung 3 on the Stake Ladder', kind: 'owned', check: 'ladder', at: 3 },
            { id: 'g_m24', label: 'The Hundred-Year Deed', kind: 'mission', ref: 'm24' },
          ] },
        ] },
      ],
    },
    {
      id: 'ch9_don', name: 'Don of the City', lvl: RANKS[8].lvl, nextLvl: RANKS[9].lvl,
      beat: 'The city moves when you nod. Every ledger leads to your desk.',
      milestones: [
        { id: 'ch9_crown', title: 'The Last Word', missions: [
          { id: 'b_don_crown', title: 'Claim the city crown', tab: 'streets', goals: [
            { id: 'g_lvl_110', label: 'Reach Level 110 (Mob Boss)', kind: 'level', at: 110 },
            { id: 'g_m25', label: 'The Last Word', kind: 'mission', ref: 'm25' },
            { id: 'g_crown_5', label: 'Ascend to Dynasty Crown Tier 5', kind: 'acct', field: 'dynasty_crown', at: 5 },
            { id: 'g_lvl_125', label: 'Reach Level 125 (Don of the City)', kind: 'level', at: 125 },
          ] },
          { id: 'b_don_immortal', title: 'Carve an immortal record', tab: 'portfolio', goals: [
            { id: 'g_mast_99', label: 'School all 10 trades', kind: 'mastery', tracks: 10 },
            { id: 'g_skill_15', label: 'Learn 10 skills', kind: 'owned', check: 'skills', at: 10 },
            { id: 'g_tycoon_1m', label: 'Earn $1,000,000 lifetime tycoon income', kind: 'acct', field: 'tycoon_earned', at: 1000000 },
            { id: 'g_heists_25', label: 'Pull 25 lifetime heists', kind: 'acct', field: 'heists_pulled', at: 25 },
            { id: 'g_ladder_7', label: 'Reach the top of the Stake Ladder (Rung 4)', kind: 'owned', check: 'ladder', at: 4 },
          ] },
        ] },
      ],
    },
  ],
};

// ══════════ THE STREET WAR + THE RIVALS LEDGER (omerta-street-rivals-design.md) ══════════
export const RIVALS = {
  ROB_RATE_BPS: 1500, ROB_ENERGY: 8, ROB_HEAT: 6, ROB_JAIL_S: 300,
  VICTIM_MIN_LVL: 8,                 // rookie protection — both verbs (the LOOT_MIN_LVL posture)
  CAR_THEFT: {
    BASE_P: 0.35, STAT_SCALE: 300, ALARM_DIV: 3000, MIN_P: 0.05, MAX_P: 0.7,
    ENERGY: 10, JAIL_S: 600, HEAT: 10, VICTIM_SHIELD_MS: 24 * 3600 * 1000,
  },
  RETENTION_D: 90,                   // the rivals ledger's memory (worker sweep)

  // ══ STEP TWO (design §4, founder-directed) — the rest of the asset-crime surface ══
  TRUNK: { ENERGY: 8, HEAT: 5, JAIL_S: 300, SHIELD_MS: 24 * 3600 * 1000 },
  BOAT_THEFT: { ENERGY: 10, JAIL_S: 600, HEAT: 10 },
  SABOTAGE: { ENERGY: 8, HEAT: 5, JAIL_S: 300, INJURY_MS: 4 * 3600 * 1000, SHIELD_MS: 12 * 3600 * 1000 },
  REVENGE_HONOR: 2,
  WIRE_RIVAL_MULT: 0.5,

  // ══ STEP THREE (design §4, founder-directed 2026-07-30 — explicitly INCLUDING the transfer) ══
  TAKE: {
    POCKET_BPS: 2500, // at most 25% of the mark's pocket per job — a rich mark funds more of the
    MIN: 50,          // below this the transfer is dust and the faucet just pays it
  },
  REVENGE_ATK_MULT: 1.10,
  REVENGE_CUT_MULT: 1.5,
};

export const CORNER: DomainValue = {
  PER_DAY: 3,     // tasks each district posts per day (seed-drawn, town-wide per district)
  MAX_DAY: 5,     // total claims per street per day ACROSS districts — the hard faucet bound
  CASH: 400,      // per claim (petty — the POINTER is the product, the social-tasks posture)
  RESPECT: 15,    // per claim — the XP; meaningful early (level 5 = 160 respect), garnish later
  POOLS: {
    docks:     ['goods', 'crime', 'jump', 'melt'],
    canal:     ['deal', 'cook', 'crime', 'jump'],
    brick:     ['crime', 'jump', 'bust', 'gta'],
    neon:      ['dice', 'crime', 'jump', 'goods'],
    foundry:   ['craft', 'gta', 'crime', 'melt'],
    cathedral: ['train', 'crime', 'goods', 'bust'],
  },
  CONFLICT: ['jump', 'bust'],   // the kinds that put you FACE TO FACE (a jump meets a player; a bust springs one)
  CHAIN_STEPS: 3,
  CHAIN_BONUS: 1500,            // the block's thank-you — 3.75× a single envelope for 3 days of it
  CHAIN_RESPECT: 40,
  HOW: {
    crime: 'pull a job', jump: 'jump somebody — conflict pays, and you walk away with their number',
    bust: 'spring somebody from lockup', goods: 'move trade goods (buy or sell)',
    deal: 'move product on the corner', cook: 'run a batch on the burner', dice: 'roll in the back room',
    gta: 'boost a car', melt: 'melt one down', craft: 'work the bench', train: 'put in a session',
  },
};
export const cornerTasksOf = (district: DomainValue, day = dayOf()) => {
  const pool = [...(CORNER.POOLS[district] || CORNER.POOLS.brick)];
  const picks: DomainValue[] = [];
  for (let i = 0; i < CORNER.PER_DAY && pool.length; i++)
    picks.push(pool.splice(Math.floor(hash01(`corner:${district}:${day}:${i}`) * pool.length) % pool.length, 1)[0]);
  if (!picks.some((k: DomainValue) => CORNER.CONFLICT.includes(k)))
    picks[picks.length - 1] = CORNER.CONFLICT[Math.floor(hash01(`corner:${district}:${day}:c`) * CORNER.CONFLICT.length) % CORNER.CONFLICT.length];
  return picks.map((kind: DomainValue, slot: DomainValue) => ({ slot, kind, how: CORNER.HOW[kind] || kind, conflict: CORNER.CONFLICT.includes(kind) }));
};
export const CONTACTS = {
  CALL_TTL_MS: 24 * 3600 * 1000,     // an unanswered request lapses in a day
  CALL_FREIGHT_PREMIUM_BPS: 11500,   // the contact pays base × 1.15 for delivery — THEIR OWN cash (recycle-only)
  CALL_FREIGHT_MAX_QTY: 8,
  VISIT_TIP: 750,                    // "come see me" — a tip from the contact's own pocket (recycle-only)
  GEN_PER_TICK: 4,                   // how many calls the worker tries to place per tick

  // ── STREET LIFE step two ────────────────────────────────────────────────────────────────────
  RANKS: [
    { at: 0, title: 'Nobody Calls' }, { at: 5, title: 'A Few Numbers' },
    { at: 15, title: 'Well Connected' }, { at: 40, title: 'The Rolodex' },
    { at: 80, title: 'Everybody Knows You' }, { at: 150, title: 'The Switchboard' },
  ],
  STANDING_TIERS: [
    { at: 0, name: 'a stranger', qtyMult: 1.0, tipMult: 1.0 },
    { at: 3, name: 'a regular', qtyMult: 1.5, tipMult: 1.4 },
    { at: 8, name: 'a friend', qtyMult: 2.0, tipMult: 1.8 },
    { at: 20, name: 'family', qtyMult: 3.0, tipMult: 2.5 },
  ],
};
export const contactRankOf = (n: DomainValue) => {
  let r = CONTACTS.RANKS[0];
  for (const x of CONTACTS.RANKS) if (Number(n) >= x.at) r = x;
  return r.title;
};
export const contactNextRank = (n: DomainValue) => CONTACTS.RANKS.find((x: DomainValue) => x.at > Number(n)) || null;
export const contactStandingOf = (jobs: DomainValue) => {
  let t = CONTACTS.STANDING_TIERS[0];
  for (const x of CONTACTS.STANDING_TIERS) if (Number(jobs || 0) >= x.at) t = x;
  return t;
};

export const FAVOR = {
  MAX_OPEN: 3,             // open requests per poster — bounds the escrow a single player can park
  MIN_PAY: 500,
  MAX_PAY: 250000,         // a favor is an errand, not a wire transfer (the untaxed-rail bound)
  MAX_QTY: 20,             // units of one good per request
  TTL_MS: 24 * 3600 * 1000,
  TAKE_BPS: 200,           // 2% off the pay — half to the street tax, half burns (the market:take shape)
  NOTE_MAX: 90,
  FAMILY_RESPECT: 25,      // respect awarded to both poster and runner on a filled family favor (daily capped)
  FAMILY_RESPECT_DAY_CAP: 3, // max family-favor respect awards per account per day
};

// ═══ THE CREW (omerta-crew-design.md) ═══
export const CREW = {
  MAX_MEMBERS: 4,          // the cap — deliberately tiny vs a family's 20; a crew, not an outfit
  MIN_LEVEL: 3,            // low bar: this IS the early-game social on-ramp
  STARTER_LVL: 3,          // level at which solo human newcomers receive consent-preserving starter crew offers
  STARTER_BAND: 10,        // ±level band around player level for matching recruiting crews
  NAME_MAX: 24,            // the createGang name bound, so a crew reads like a family
  INVITE_TTL_MS: 72 * 3600 * 1000,   // a pending invite the worker sweeps if never answered
  // ── THE WEEKLY OBJECTIVE — the shared goal the crew cracks together (the synchronous "log in
  OBJECTIVE: {
    REWARD: 5000,          // cash per member on claiming a completed objective (v24: social rewards are cash)
    KINDS: [
      { id: 'crimes', label: 'Pull jobs together', base: 40, unit: 'jobs' },   // combined crimes pulled
      { id: 'kills',  label: 'Put bodies in the ground', base: 3, unit: 'kills' }, // combined player kills
      { id: 'earn',   label: 'Bring in the score', base: 200000, unit: '$' },   // combined dirty cash from crimes
    ],
  },
  // ── BRING ONE (the first-crewmate incentive; founder-directed retention/funnel drop) ───────────
  BRING_ONE: { RECRUITER_CASH: 15000, RECRUIT_CASH: 7500 },
};
export function crewObjectiveOf(crewId: DomainValue, week: DomainValue, members = 1) {
  const kinds = CREW.OBJECTIVE.KINDS;
  const k = kinds[Math.floor(hash01('crewobj:' + crewId + ':' + week + ':' + (process.env.MARKET_SEED || '')) * kinds.length) % kinds.length];
  return { kind: k.id, label: k.label, unit: k.unit, base: k.base, target: k.base * Math.max(1, members) };
}

export const AHA = { MIN_LVL: 3, REWARD_CASH: 2500, REWARD_RESPECT: 40 };

export const IDENTITY = { BIO_MAX: 200 };

// ═══ THE SEASON RECAP ═══ (the individual "your season" wrap — pure status, no faucet)
export const SEASON_RECAP = {
  TITLES: [[0, 'Nobody'], [8, 'An Earner'], [16, 'A Made Man'], [28, 'A Capo'], [42, 'A Boss'], [60, 'A Legend']],
};
export const recapTitleOf = (level: DomainValue) => {
  let t = SEASON_RECAP.TITLES[0][1];
  for (const [min, name] of SEASON_RECAP.TITLES) if (level >= min) t = name;
  return t;
};

// ═══ THE ROLODEX ═══ (player discovery — the front door the social layer lacked; §10.4-free)
export const DISCOVERY = {
  BAND: 10,                          // ± levels: a fresh player sees PEERS, not the whales the streets roster shows
  LIMIT: 24,                         // rows per list
  LFG_TTL_MS: 7 * 24 * 3600 * 1000,  // a "looking for a crew" flag older than a week is stale — dropped from the recruit list
  SEEN_DAYS: 30,
};

export const seenSince = () => new Date(Date.now() - Math.max(0, Number(DISCOVERY.SEEN_DAYS)) * 86400000);

// ═══ THE MENTOR (omerta-first-contact-and-events-design.md, MOVE 1) ═══
export const MENTOR = {
  MIN_LVL: 20,            // a mentor must have made their bones
  PROTEGE_MAX_LVL: 10,    // you can only be taken under a wing while you're still new
  ACTIVE_MAX: 3,          // a mentor's active-protégé cap (a Sybil raising 50 alts is bounded; status-only anyway)
  OFFER_TTL_MS: 3 * 24 * 3600 * 1000,  // an unanswered offer lapses (the crew-invite TTL)
  SEEKING_TTL_MS: 7 * 24 * 3600 * 1000, // a stale "seeking a mentor" flag drops off the board
  MILESTONES: [{ lvl: 5, cash: 2000 }, { lvl: 10, cash: 4000 }, { lvl: 15, cash: 6000 }, { lvl: 20, cash: 8000, graduate: true }],
  GIFT_CASH: 5000,
  GIFT_CD_MS: 24 * 3600 * 1000,
  WELCOME_CASH: 2500,       // mentor-funded once-per-mentorship welcome envelope (zero-sum cash transfer)
  WELCOME_RESPECT: 30,      // respect earned by the mentor on sending the welcome envelope
  RANKS: [ // by proteges_raised — pure status, survives death (the hitman-rep board twin)
    { at: 0, name: 'Unproven' }, { at: 1, name: 'A Made Teacher' }, { at: 3, name: 'The Counselor' },
    { at: 7, name: 'The Godfather' }, { at: 15, name: 'The Old Don' },
  ],
};
export const mentorRankOf = (n: DomainValue) => MENTOR.RANKS.reduce((a: DomainValue, r: DomainValue) => (Number(n) >= r.at ? r : a), MENTOR.RANKS[0]);

export interface MentorPostGradMilestone {
  readonly lvl: number;
  readonly title: string;
  readonly respect: number;
}

export const MENTOR_GRADUATE_BONUS = Object.freeze({
  FAMILY_RECRUIT_RESPECT: 100,
  POST_GRAD_MILESTONES: Object.freeze<readonly MentorPostGradMilestone[]>([
    Object.freeze({ lvl: 25, title: 'Made Protege', respect: 50 }),
    Object.freeze({ lvl: 30, title: 'Bloodline Successor', respect: 100 }),
  ]),
});

// ═══ THE STREAK (the daily-login habit loop) ═══
export const STREAK = {
  REWARDS: [500, 800, 1200, 1700, 2300, 3000, 4000],
  MAX_DAY: 7,   // the reward caps at REWARDS[MAX_DAY-1]; the streak COUNT still climbs (for the legend)
  FREEZE_MAX: 2, // earned at the day-7 milestone; preserves a 1-day miss (lastDay === today - 2)
  RANKS: [ // by streak_best (lifetime longest run) — pure status, survives death
    { at: 0, name: 'Drifter' }, { at: 3, name: 'A Regular' }, { at: 7, name: 'A Face' },
    { at: 14, name: 'A Fixture' }, { at: 30, name: 'The Neighborhood' }, { at: 90, name: 'A Made Institution' },
  ],
  MILESTONES: [
    { day: 7,   title: 'The Regular',      bonus: 10000 },
    { day: 14,  title: 'The Fixture',      bonus: 25000 },
    { day: 30,  title: 'The Neighborhood', bonus: 75000 },
    { day: 60,  title: 'The Institution',  bonus: 150000 },
    { day: 100, title: 'The Immortal',     bonus: 300000 },
  ],
};
export const streakReward = (day: DomainValue) => STREAK.REWARDS[Math.min(Math.max(1, day), STREAK.MAX_DAY) - 1];
export const streakRankOf = (n: DomainValue) => STREAK.RANKS.reduce((a: DomainValue, r: DomainValue) => (Number(n) >= r.at ? r : a), STREAK.RANKS[0]);
export const streakMilestonesNew = (best: DomainValue, awarded: DomainValue) =>
  STREAK.MILESTONES.filter((m: DomainValue) => m.day <= Number(best) && m.day > Number(awarded || 0));

// ═══ THE VOUCH — the symmetric peer bond ═══
export const VOUCH = { MAX_OUT: 12 };
export const VOUCH_RANKS = [ // by inbound vouch count — the "trusted" status axis
  { at: 0, name: 'Unknown' }, { at: 1, name: 'Vouched For' }, { at: 5, name: 'Well Regarded' },
  { at: 15, name: 'Respected' }, { at: 40, name: 'A Name You Trust' }, { at: 100, name: 'The Word on the Street' },
];
export const vouchRankOf = (n: DomainValue) => VOUCH_RANKS.reduce((a: DomainValue, r: DomainValue) => (Number(n) >= r.at ? r : a), VOUCH_RANKS[0]);

// ═══ THE RARITY NFTs (economy v3 step 7) ═══
export const RARITY = {
  TIERS: [
    { id: 'common',    name: 'Common',    w: 700, utilityBps: 0 },
    { id: 'rare',      name: 'Rare',      w: 220, utilityBps: 300 },
    { id: 'legendary', name: 'Legendary', w: 65,  utilityBps: 600 },
    { id: 'epic',      name: 'Epic',      w: 15,  utilityBps: 1000 },
  ],
  UTILITY_MAX_BPS: 1000,
  UPGRADE_OMR: [0, 150, 540, 1800],
  TOKEN: { CAR_BASE: 100000, BOAT_BASE: 200000, STRIDE: 10 },
  // ── D5=B (founder, 2026-08-02) — THE LIFETIME SUPPLY CAP, PER TOKEN ID ────────────────────────
  SUPPLY_CAP: { common: 1000, rare: 300, legendary: 60, epic: 10 },
};
export const rarityIdx = (id: DomainValue) => Math.max(0, RARITY.TIERS.findIndex((t: DomainValue) => t.id === id));
export const rarityOf = (id: DomainValue) => RARITY.TIERS[rarityIdx(id)];
export const rarityUtilityBps = (id: DomainValue) => Math.min(RARITY.UTILITY_MAX_BPS, Number(rarityOf(id)?.utilityBps) || 0);
export const rarityBoost = (base: DomainValue, rarity = 'common') => {
  const n = Number(base) || 0, bps = rarityUtilityBps(rarity);
  return n + Math.round(n * bps / 10000); // whole stat units; common stays exact and the bonus rounds at the stat boundary
};
export const rollRarity = (roll: DomainValue) => {
  const total = RARITY.TIERS.reduce((a: DomainValue, t: DomainValue) => a + t.w, 0);
  let x = Math.max(0, Math.min(0.999999, Number(roll))) * total;
  for (const t of RARITY.TIERS) { x -= t.w; if (x < 0) return t.id; }
  return RARITY.TIERS[0].id;
};
// ── THE FROZEN GEAR TOKEN-ID MAP (nft-reimport §7 prerequisite, 2026-08-21) ─────────────────────
export const GEAR_TOKEN_IDS: DomainValue = {
  brasspin: 1, newscap: 2, knuckles: 3, dice: 4, matchbook: 5, gloves: 6, laces: 7, pipe: 8,
  blade: 9, hook: 10, cosh: 11, deck: 12, plimsolls: 13, hshoe: 14, loupe: 15, sap: 16,
  bookpad: 17, crepesoles: 18, vest: 19, lockpick: 20, barchain: 21, cipher: 22, stopwatch: 23,
  suit: 24, wingtips: 25, wraps: 26, harness: 27, blackbook: 28, silks: 29, maul: 30,
  wirekey: 31, supercharger: 32, wheels: 33, ironcorset: 34, forgebench: 35, railpass: 36,
  sawed: 37, shovel: 38, anvilfists: 39, switchboard: 40, ironcrown: 41, cityshadow: 42,
  confessor: 43, ledger: 44, signet: 45, midnight: 46, colossus: 47, zephyr: 48, apocase: 49,
  chemscales: 50, supledger: 51,
};
{ // load guard: the map and the MARKET catalog must agree on MEMBERSHIP (never on position —
  const ids = Object.values(GEAR_TOKEN_IDS);
  if (new Set(ids).size !== ids.length || ids.some((n: DomainValue) => !Number.isInteger(n) || n < 1))
    throw new Error('GEAR_TOKEN_IDS: ids must be unique positive integers');
  for (const m of MARKET) if (!Object.hasOwn(GEAR_TOKEN_IDS, m.id))
    throw new Error(`GEAR_TOKEN_IDS: gear class ${m.id} has no frozen tokenId — append one (never renumber)`);
  for (const k of Object.keys(GEAR_TOKEN_IDS)) if (!MARKET.some((m: DomainValue) => m.id === k))
    throw new Error(`GEAR_TOKEN_IDS: ${k} is not a MARKET gear class`);
}
export const gearIdOfToken = (tokenId: DomainValue) => {
  const n = Number(tokenId);
  const hit = Object.entries(GEAR_TOKEN_IDS).find(([, v]: DomainValue) => v === n);
  if (!hit) throw new Error(`gearIdOfToken: no gear class for token ${tokenId}`);
  return hit[0];
};

export const nftTokenId = (kind: DomainValue, catalogId: DomainValue, rarity: DomainValue) => {
  const { CAR_BASE, BOAT_BASE, STRIDE } = RARITY.TOKEN;
  const idx = kind === 'car' ? CARS.findIndex((c: DomainValue) => c.id === catalogId)
    : kind === 'boat' ? PORT.BOATS.findIndex((b: DomainValue) => b.id === catalogId) : -1;
  if (idx < 0) throw new Error(`nftTokenId: no such ${kind} class ${catalogId}`);
  return (kind === 'car' ? CAR_BASE : BOAT_BASE) + idx * STRIDE + rarityIdx(rarity);
};
export const nftDecode = (tokenId: DomainValue) => {
  const id = Number(tokenId);
  const { CAR_BASE, BOAT_BASE, STRIDE } = RARITY.TOKEN;
  if (!Number.isInteger(id) || id < 1) throw new Error(`nftDecode: token ${tokenId} is not re-importable`);
  if (id < CAR_BASE) return { kind: 'gear', catalogId: gearIdOfToken(id), rarity: null };
  const isBoat = id >= BOAT_BASE;
  const base = isBoat ? BOAT_BASE : CAR_BASE;
  const idx = Math.floor((id - base) / STRIDE);
  const rIdx = (id - base) % STRIDE;
  const cat = isBoat ? PORT.BOATS[idx] : CARS[idx];
  const tier = RARITY.TIERS[rIdx];
  if (!cat || !tier) throw new Error(`nftDecode: no ${isBoat ? 'boat' : 'car'}/rarity for token ${id}`);
  return { kind: isBoat ? 'boat' : 'car', catalogId: cat.id, rarity: tier.id };
};

// ── THE CAPO'S LICENSE — retained-agent recruiting capability ladder ─────────────────────────────
export const CAPO = {
  RETAIN_DAYS: 14,     // a recruit counts only while they've played inside this window
  MIN_LVL: 8,          // ...and their street has genuinely levelled (the REF_GATES.level twin)
  TRIBUTE_REBATE_BPS: 1000, // 10% of the house trade-goods tax from qualified recruits diverted to Capo claimable tribute
  REGEN_BONUS_BPS: [0, 0, 0], // agent regen parity: Capo licenses grant cadence/tap capacity, never faster energy/nerve regen than humans
  SWEEP_FRESH_MS: 48 * 3600000, // 2,000 agents/hour gives the 50k-player target a 25h cycle + outage margin
  SWEEP_CLOCK_SKEW_MS: 5 * 60000, // DB/app hosts may differ slightly; future stamps beyond this fail closed
  TIERS: [             // sequential by qualifying recruits; rate = actions/second for the agent bucket
    { n: 1, name: 'Street Captain', rate: 1 / 2.5, tapBonus: 0 },
    { n: 3, name: 'Capo',           rate: 1 / 2,   tapBonus: 1 },
    { n: 5, name: 'The Underboss',  rate: 1 / 1.5, tapBonus: 2 },
  ],
};
export function effectiveCapoRecruits(count: DomainValue, sweptAt: DomainValue, now = Date.now()) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const at = new Date(sweptAt).getTime();
  const age = Number(now) - at;
  return Number.isFinite(at) && Number.isFinite(age)
    && age >= -CAPO.SWEEP_CLOCK_SKEW_MS && age <= CAPO.SWEEP_FRESH_MS ? n : 0;
}
export function capoPerksOf(count: DomainValue) {
  let out: DomainRow = { tier: null, rate: null, tapBonus: 0, regenBonusBps: 0 };
  for (let i = 0; i < CAPO.TIERS.length; i++) {
    const t = CAPO.TIERS[i];
    if (Number(count || 0) >= t.n) {
      out = { tier: t.name, rate: t.rate, tapBonus: t.tapBonus, regenBonusBps: CAPO.REGEN_BONUS_BPS[i] || 0 };
    }
  }
  return out;
}

export const TICKER_BALLOT = {
  TICKERS: ['SPY', 'AAPL', 'TSLA', 'NVDA', 'AMZN', 'MSFT'],  // the supported buy list (small + liquid to start)
  DEFAULT: 'SPY',                                             // deadlock/silence buys the broad market
};

// ═══ THE TRANCHE SCHEDULE (dynasty-machine §10 Shape D — ADOPTED, founder-directed 2026-08-10:
export const MINT_TRANCHES = [
  { through: 1000,   eth: 0.01  },  // wave 1 — the first thousand
  { through: 11000,  eth: 0.025 },  // wave 2 — next 10,000
  { through: 36000,  eth: 0.035 },  // wave 3 — next 25,000
  { through: 86000,  eth: 0.045 },  // wave 4 — next 50,000
  { through: 186000, eth: 0.05   },  // wave 5 — next 100,000, and the CEILING: the flat tail holds
];
export const mintTierOf = (minted: DomainValue) => {
  const i = MINT_TRANCHES.findIndex((t: DomainValue) => Number(minted) < t.through);
  const last = MINT_TRANCHES.length - 1;
  return i === -1
    ? { tier: MINT_TRANCHES.length, ...MINT_TRANCHES[last], flat: true }
    : { tier: i + 1, ...MINT_TRANCHES[i], flat: false };
};

// ── THE CITY LEG'S ACTIVITY METRIC (THE BANK, `omerta-bank-protocol-design.md` §4.2) ────────────
export const ACTIVITY: DomainValue = {
  EPOCH: 'day',
  TAGS: [
    'crime',                                  // nerve
    'jump', 'shakedown', 'standover',         // energy
    'fire', 'shank', 'duel',                  // nerve/ammo/cooldown, and rare by construction
    'cook', 'deal',                           // a batch clock; deal costs nerve
    'boost', 'race',                          // energy + the gta_at window; races on a 2h cooldown
    'port', 'piracy',                         // a run clock + the daily supply cap; energy + ammo
    'score', 'heist',                         // 8h / daily cooldowns
    'bout', 'exhibition',                     // a willing rival; a 6h cooldown
    'cards', 'yardtale',                      // pen: energy; once a day
    'primetime',                              // capped at HAPPY_ROUNDS a night
    'numbers', 'trackbet',                    // the den's THROTTLED draws: one ticket/day, one bet/race/day
    'convoy', 'casket', 'hustle',             // transit-clock convoy arrival, 8h casket trail, daily 3-stop hustle
  ],
  MIN_TRACKS: 3,
  TRACK_OF: {
    crime: 'larceny', casket: 'larceny',
    jump: 'muscle', shakedown: 'muscle', standover: 'muscle',
    fire: 'wetwork', shank: 'wetwork', duel: 'wetwork',
    cook: 'chemistry', deal: 'chemistry',
    boost: 'wheels', race: 'wheels',
    port: 'seamanship', piracy: 'seamanship',
    score: 'scores', heist: 'scores', hustle: 'scores',
    bout: 'fists', exhibition: 'fists',
    cards: 'gambling', primetime: 'gambling', numbers: 'gambling', trackbet: 'gambling',
    convoy: 'commerce',
  },
  MIN_SCORE: 25,
  EXCLUDE_AGENTS: false,
  EXCLUDE_NPC: true,
};
export const activityScore = (gains: DomainValue = {}) => ACTIVITY.TAGS
  .reduce((n: DomainValue, t: DomainValue) => n + (Number(gains[t]) || 0) * (Number(MASTERY.XP[t]) || 0), 0);
export const activityTracks = (gains: DomainValue = {}) => new Set(ACTIVITY.TAGS
  .filter((t: DomainValue) => (Number(gains[t]) || 0) > 0)
  .map((t: DomainValue) => ACTIVITY.TRACK_OF[t]).filter(Boolean)).size;
export const activityQualifies = (gains: DomainValue = {}) =>
  activityTracks(gains) >= ACTIVITY.MIN_TRACKS && activityScore(gains) >= ACTIVITY.MIN_SCORE;

export const BROKERS = {
  TIERS: [
    { id: 1, name: 'Runner',       omr: 150,   mult: 1.0 },
    { id: 2, name: 'Broker',       omr: 450,   mult: 1.5 },
    { id: 3, name: 'Floor Trader', omr: 1200,  mult: 2.0 },
    { id: 4, name: 'Specialist',   omr: 3000,  mult: 2.5 },
    { id: 5, name: 'The Chairman', omr: 9000, mult: 3.0 },
  ],
  ACTIVATION_MS: 30 * 24 * 3600 * 1000,  // a window, not a purchase — see above
  EPOCH_DAYS: 7,                          // the allocator's window
  MIN_WEIGHT: 1,                          // dust floor: a weight under this is not worth a row
};

export const brokerTier: DomainValue = (id: DomainValue) => BROKERS.TIERS.find((t: DomainValue) => t.id === Number(id)) || null;
export const brokerActive = (until: DomainValue, now = Date.now()) => !!until && new Date(until).getTime() > now;

export const brokerWeight = (tierId: DomainValue, gains: DomainValue = {}) => {
  const t = brokerTier(tierId);
  if (!t) return 0;
  return t.mult * activityScore(gains);
};

export const COMMUNITY = {
  FEE_BPS: () => Number(process.env.FEE_COMMUNITY_BPS ?? 0),          // of each gameplay fee's gross
  TAX_BPS: () => Number(process.env.SELL_TAX_COMMUNITY_BPS ?? 0),     // of the TAX (out of SELL_TAX.BPS, not 10000)
  HARVEST_BPS: () => Number(process.env.HARVEST_COMMUNITY_BPS ?? 0),  // of each harvest fee (in the market's underlying)
  POLFEES_VIG_BPS: () => Number(process.env.POL_FEES_VIG_BPS ?? 0),   // POL fees diverted to the Vig (not community — the same locked package)
};

// ── STREET DEEDS (omerta-street-deeds-design.md) — the Monopoly layer. A named, mapped plot of the
export const DEEDS: DomainValue = {
  NAME_MIN: 3, NAME_MAX: 28,        // a street name: "Corvino Way", "Ash Street", "Nine Fingers Row"
  HISTORY_MAX: 40,                  // events on a deed's dossier (the legend, newest first)
  EVENT_WEIGHT: { claim: 1, fell: 5, blood: 4, empire: 3, title: 4, war: 6, sold: 2 },
  RANKS: [
    { min: 0, name: 'A Nameless Block' }, { min: 5, name: 'Known Ground' },
    { min: 20, name: 'A Storied Corner' }, { min: 50, name: 'Bloody Ground' },
    { min: 120, name: 'A Legend of the City' },
  ],
};
export const deedRankOf = (renown: DomainValue) => { let r = DEEDS.RANKS[0]; for (const t of DEEDS.RANKS) if (Number(renown) >= t.min) r = t; return r; };
export const deedRenown = (history: DomainValue) => (history || []).reduce((a: DomainValue, e: DomainValue) => a + (DEEDS.EVENT_WEIGHT[e.kind] || 1), 0);
DEEDS.CORNER_PER_HR = 2000;                 // cash/hr the corner take accrues (sign-off lever)
DEEDS.CORNER_CAP_MS = 24 * 3600 * 1000;     // hard cap (an absent controller earns ≤ 24h)
DEEDS.CONTROL_MS = 12 * 3600 * 1000;        // a rival's control window before it lapses back to the owner
DEEDS.SHAKEDOWN_CD_MS = 6 * 3600 * 1000;    // per-deed cooldown (bounds spam/grief)
DEEDS.SHAKEDOWN_ENERGY = 15;
DEEDS.SHAKEDOWN_HEAT = 10;                  // exposure win or lose (leaning on a corner is exposure)
DEEDS.SHAKEDOWN_MIN_LVL = 8;                // anti-alt floor (the RIVALS/npcHit precedent)
DEEDS.CORNER_MIN_LVL = 8;                   // == SHAKEDOWN_MIN_LVL: you can earn a corner when you could take one
DEEDS.SHAKE_BASE_P = 0.5; DEEDS.SHAKE_MIN_P = 0.15; DEEDS.SHAKE_MAX_P = 0.85; DEEDS.SHAKE_STAT_SCALE = 200;
export const deedCornerOwed = (deed: DomainValue, now = Date.now()) => {
  if (!deed || !deed.corner_at) return 0;
  const ms = Math.min(Math.max(0, now - new Date(deed.corner_at).getTime()), DEEDS.CORNER_CAP_MS);
  return Math.floor(DEEDS.CORNER_PER_HR * ms / 3600000);
};
export const deedController = (deed: DomainValue, now = Date.now()) =>
  (deed && deed.controller_account && deed.control_until && new Date(deed.control_until).getTime() > now)
    ? deed.controller_account : (deed ? deed.account_id : null);
// ── STREET DEEDS Phase 2C — THE CONTROLLER'S PERKS (founder-directed 2026-08-16 "Build it now").
DEEDS.PERK_TURF = 1;      // 1 = the controller enjoys the district perk (OR, never stacks); 0 = off
DEEDS.PERK_OP_SLOTS = 1;  // extra operation seats while you control your OWN corner (capped at SLOTS_MAX)
// ── STREET DEEDS Phase 3 — THE SECONDARY MARKET (off-chain core; the on-chain tradeable NFT is
DEEDS.MARKET_MIN = 10000;               // floor sale price (a street is a real asset, not a $1 flip)
DEEDS.SALE_FEE_BPS = 100;               // 1% dev (off-ledger — the bodyguard:hire pattern)
DEEDS.SALE_TAX_BPS = 100;               // 1% street tax → buyback (the standard 2% house take)
DEEDS.NEIGHBORHOODS = {
  docks:     ['Wharf Side', 'The Cannery', 'Saltwater Row', "Dead Man's Pier", 'The Breakwater'],
  neon:      ['The Strip', 'Ruby Lane', 'Midnight Row', 'The Velvet Blocks', 'Chinatown Gate'],
  foundry:   ['The Slag', 'Ironside', 'Furnace Row', 'The Coke Yards', 'Cinder Flats'],
  brick:     ['The Kilns', 'Mortar Row', 'Red Hollow', 'The Claypits', 'Bricktown'],
  canal:     ['Lockgate', 'The Towpath', 'Barge End', 'Willow Bend', 'The Cut'],
  cathedral: ['The Spire', 'Rosary Row', "Saint's Rest", 'The Cloisters', 'Gallows Hill'],
};
DEEDS.EXPANSION_STEP = 8;               // living players per new neighborhood opening (per district)
export const deedNeighborhoodsOpen = (population: DomainValue, district: DomainValue) => {
  const list = DEEDS.NEIGHBORHOODS[district] || [];
  return Math.max(1, Math.min(list.length, 1 + Math.floor(Math.max(0, Number(population) || 0) / DEEDS.EXPANSION_STEP)));
};
export const deedNeighborhoodOf = (name: DomainValue, district: DomainValue, population: DomainValue) => {
  const list = DEEDS.NEIGHBORHOODS[district] || [];
  if (!list.length) return null;
  const idx = Math.floor(hash01('deednbr:' + String(name)) * list.length) % list.length;
  return { name: list[idx], index: idx, frontier: idx >= deedNeighborhoodsOpen(population, district) };
};

// ── THE PROVENANCE COLORS (dynasty §9, built off the G-3 snapshots — the wards are FICTIONAL noir
export const PROVENANCE: DomainValue = {
  WARDS: {
    1: { name: 'the Meridian Rooms',   color: '#c9a24b' },
    2: { name: 'the Ironbridge Club',  color: '#4fd6c2' },
    3: { name: 'the Old Harbor Ward',  color: '#5a8fd6' },
    4: { name: 'the Lantern Quarter',  color: '#b8504a' },
    5: { name: 'the Granite Row',      color: '#9aa4ad' },
    6: { name: 'the Velvet Stair',     color: '#8a5ac2' },
    7: { name: 'the Corniche',         color: '#c98a4b' },
    8: { name: 'the Winter Garden',    color: '#7fc24f' },
  },
};
export const wardOf = (id: DomainValue) => PROVENANCE.WARDS[Number(id)] || null;

export const DEED_UPGRADES = [
  { level: 1, costOmr: 150, bonusBps: 500, minRenown: 5 },
  { level: 2, costOmr: 450, bonusBps: 1000, minRenown: 20 },
  { level: 3, costOmr: 1200, bonusBps: 1500, minRenown: 50 },
  { level: 4, costOmr: 3000, bonusBps: 2000, minRenown: 80 },
  { level: 5, costOmr: 9000, bonusBps: 2500, minRenown: 120 },
];

export const CRIME_SYNERGY = Object.freeze({
  GETAWAY_MIN_CRIME_LVL: 15,
  GETAWAY_MAX_DMG: 80,
  GETAWAY_SUCCESS_BONUS: 0.06,
  GETAWAY_JAIL_MULT: 0.45,
  GETAWAY_BUST_DMG: 35,
  INSIDE_TIP_MIN_CRIME_LVL: 2,
  INSIDE_TIP_DROP_P: 0.22,
  INSIDE_TIP_MS: 15 * 60 * 1000,
  INSIDE_TIP_CASH_MULT: 1.18,
  INSIDE_TIP_EXTORT_ATK_MULT: 1.25,
  INSIDE_TIP_AMBUSH_ATK_MULT: 1.15,
});

export function activeGetawayCar(ch: CharacterRecord, owned: DomainValue, crimeLvl = 0) {
  if (!ch?.getaway_car_id || Number(crimeLvl) < CRIME_SYNERGY.GETAWAY_MIN_CRIME_LVL) return null;
  const cars = owned?.cars || [];
  return cars.find((car: DomainValue) => car.id === ch.getaway_car_id
    && !car.listed && !car.pledged && Number(car.dmg || 0) < CRIME_SYNERGY.GETAWAY_MAX_DMG) || null;
}

export function hasActiveInsideTip(ch: CharacterRecord, districtId: DomainValue = null, now = Date.now()) {
  if (!ch?.inside_tip_district || !ch?.inside_tip_until) return false;
  if (new Date(ch.inside_tip_until).getTime() <= now) return false;
  return districtId ? ch.inside_tip_district === districtId : true;
}

export const COMMISSION_ORDINANCES = Object.freeze([
  Object.freeze({
    id: 'prohibition_crackdown',
    name: 'Prohibition Crackdown',
    summary: '+20% kitchen deal payout, but +25% front scrutiny heat and +15% inter-district travel fare.',
    dealMult: 1.20,
    scrutinyMult: 1.25,
    searchMult: 1.0,
    travelCostMult: 1.15,
    convoyGuardMult: 1.0,
  }),
  Object.freeze({
    id: 'open_skies',
    name: 'Open Skies Pact',
    summary: '-20% manhunt search lock clock, but -8% street deal payout and +10% front scrutiny.',
    dealMult: 0.92,
    scrutinyMult: 1.10,
    searchMult: 0.80,
    travelCostMult: 1.0,
    convoyGuardMult: 1.0,
  }),
  Object.freeze({
    id: 'harbor_accord',
    name: 'Harbor Accord',
    summary: '-40% inter-district travel fare and +10% convoy guard defense, but +15% slower manhunt search clock.',
    dealMult: 1.0,
    scrutinyMult: 1.0,
    searchMult: 1.15,
    travelCostMult: 0.60,
    convoyGuardMult: 1.10,
  }),
]);

export const ordinanceOf = (id: DomainValue) => COMMISSION_ORDINANCES.find((o: DomainValue) => o.id === id) || null;

export const FLASHPOINT = Object.freeze({
  WINDOW_MS: 2 * 3600 * 1000,
  SURGE_BASE: 2500,
  SURGE_PER_LVL: 350,
  SURGE_CAP: 25000,
  INSIDE_TIP_BONUS_P: 0.20,
});

const FLASHPOINT_HEADLINES = Object.freeze([
  Object.freeze({ tag: 'smugglers_tide', title: "Smugglers' Tide", summary: 'Offshore launches are unloading crates while the harbor patrol changes shift.' }),
  Object.freeze({ tag: 'payroll_rush', title: 'Payroll Rush', summary: 'Armored couriers and back-room runners are moving heavy envelopes across the avenue.' }),
  Object.freeze({ tag: 'velvet_hour', title: 'High-Roller Velvet Hour', summary: 'Speakeasy tills are overflowing and local crews are hiring muscle on sight.' }),
  Object.freeze({ tag: 'numbers_surge', title: 'Numbers Surge', summary: 'Policy banks are settling the evening slips in cash before the Bureau sweep.' }),
  Object.freeze({ tag: 'night_market', title: 'Night Market Run', summary: 'Unmarked trucks and fences are clearing hot merchandise at street corners.' }),
  Object.freeze({ tag: 'walkout_chaos', title: 'Precinct Shift Walkout', summary: 'Beat cops are tied up across town — street crews own the block for two hours.' }),
]);

export function flashpointOf(now = Date.now()) {
  const ts = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const slot = Math.floor(ts / FLASHPOINT.WINDOW_MS);
  let h = 2166136261 >>> 0;
  const seed = `omerta:flashpoint:v1:${slot}`;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const dist = DISTRICTS[h % DISTRICTS.length] || DISTRICTS[0];
  const theme = FLASHPOINT_HEADLINES[(h >>> 4) % FLASHPOINT_HEADLINES.length] || FLASHPOINT_HEADLINES[0];
  const startsAt = slot * FLASHPOINT.WINDOW_MS;
  const endsAt = startsAt + FLASHPOINT.WINDOW_MS;
  return {
    slot,
    districtId: dist.id,
    districtName: dist.name,
    tag: theme.tag,
    title: `${dist.name}: ${theme.title}`,
    summary: theme.summary,
    surgeBase: FLASHPOINT.SURGE_BASE,
    surgePerLevel: FLASHPOINT.SURGE_PER_LVL,
    surgeCap: FLASHPOINT.SURGE_CAP,
    startsAt: new Date(startsAt).toISOString(),
    endsAt: new Date(endsAt).toISOString(),
    remainingSeconds: Math.max(1, Math.ceil((endsAt - ts) / 1000)),
  };
}

export const FIRST_SESSION_GRACE = Object.freeze({
  MAX_LEVEL: 10,
  JAIL_MULT: 0.5,
  CELLBLOCK_SHAVE: 0.25,
  NO_JAIL_MAX_LVL: 3,
  ALLEY_SLIP_HEAT: 3,
  ROOKIE_BAIL_MAX_LVL: 5,
  STREET_CD_EARLY_MAX_LVL: 4,
  STREET_CD_EARLY_MS: 10 * 1000,
  STREET_CD_MID_MAX_LVL: 9,
  STREET_CD_MID_MS: 15 * 1000,
  STREET_CD_FLOOR_MS: 5 * 1000,
  TRAIN_CD_MAX_LVL: 4,
  TRAIN_CD_MS: 60 * 1000,
  MISSION_CD_MAX_LVL: 4,
  MISSION_CD_MS: 5 * 60 * 1000,
  INITIATION_MISSION_IDS: Object.freeze(['m1', 'm10', 'm2']),
  FIRST_CRIME_GUARANTEE_CB: 1,
  FIRST_CRIME_GUARANTEE_ITEM: 'flaskitem',
  FAT_ENVELOPE_P: 0.09,
  FAT_ENVELOPE_EARLY_P: 0.22,
  FAT_ENVELOPE_EARLY_JOBS: 5,
  FAT_ENVELOPE_CASH_MULT: 2.0,
});

export const CRIME_STREAK = Object.freeze({
  HOT_AT: 3,
  HOT_CASH_MULT: 1.10,
  HOT_REP_BONUS: 1,
  FIRE_AT: 5,
  FIRE_CASH_MULT: 1.18,
  FIRE_REP_BONUS: 2,
});

export function effectiveStreetCooldownMs(lvl: DomainValue, isAgent = false, cdMult = 1) {
  const level = Number(lvl || 1);
  const base = isAgent
    ? PACING.STREET_ACTION_CD_MS
    : level <= FIRST_SESSION_GRACE.STREET_CD_EARLY_MAX_LVL
      ? FIRST_SESSION_GRACE.STREET_CD_EARLY_MS
      : level <= FIRST_SESSION_GRACE.STREET_CD_MID_MAX_LVL
        ? FIRST_SESSION_GRACE.STREET_CD_MID_MS
        : PACING.STREET_ACTION_CD_MS;
  const mult = Number.isFinite(Number(cdMult)) && Number(cdMult) > 0 ? Number(cdMult) : 1;
  return Math.max(FIRST_SESSION_GRACE.STREET_CD_FLOOR_MS, Math.round(base * mult));
}

export const HEIST_STANDIN = Object.freeze({
  MIN_FEE: 15000,
  STAKE_MULT: 0.5,
});

export const bloodlineDoctrinesList = Object.freeze([
  Object.freeze({
    id: 'butcher',
    name: 'Line of the Butcher',
    reqKills: 3,
    summary: '-15% detective search window and +5% effective gunfire impact.',
    searchMult: 0.85,
    fireMult: 1.05,
    marketFeeMult: 1,
    upkeepMult: 1,
    speedBonus: 0,
  }),
  Object.freeze({
    id: 'shark',
    name: 'Line of the Shark',
    reqLevel: 20,
    summary: '-25% Black Market listing fee and +5% trade-goods sell margin.',
    searchMult: 1,
    fireMult: 1,
    marketFeeMult: 0.75,
    upkeepMult: 1,
    speedBonus: 0,
  }),
  Object.freeze({
    id: 'driver',
    name: 'Line of the Driver',
    reqLevel: 15,
    summary: '+6% getaway/race handling edge and -10% convoy transit exposure.',
    searchMult: 1,
    fireMult: 1,
    marketFeeMult: 1,
    upkeepMult: 1,
    speedBonus: 6,
  }),
  Object.freeze({
    id: 'kingpin',
    name: 'Line of the Kingpin',
    reqLevel: 25,
    summary: '-10% personal business front pad upkeep across generations.',
    searchMult: 1,
    fireMult: 1,
    marketFeeMult: 1,
    upkeepMult: 0.90,
    speedBonus: 0,
  }),
]);

export const bloodlineDoctrineOf = (id: DomainValue) =>
  bloodlineDoctrinesList.find((d) => d.id === id) || null;

export const crewRanksList = Object.freeze([
  Object.freeze({ rank: 1, name: 'Corner Crew', minDone: 0, heistBonus: 0, searchMult: 1 }),
  Object.freeze({ rank: 2, name: 'Block Runners', minDone: 2, heistBonus: 0.02, searchMult: 0.95 }),
  Object.freeze({ rank: 3, name: 'Heavy Outfit', minDone: 5, heistBonus: 0.03, searchMult: 0.92 }),
  Object.freeze({ rank: 4, name: 'Syndicate Ring', minDone: 10, heistBonus: 0.04, searchMult: 0.88 }),
  Object.freeze({ rank: 5, name: 'Made Circle', minDone: 18, heistBonus: 0.05, searchMult: 0.85 }),
]);

export function crewRankOf(totalDone: DomainValue) {
  const n = Math.max(0, Math.floor(Number(totalDone || 0)));
  let best: DomainValue = crewRanksList[0];
  for (const r of crewRanksList) if (n >= r.minDone) best = r;
  return best;
}

export function curatorPerkOf(category: DomainValue) {
  const map: Record<string, { label: string; cash50: number; cash100: number }> = {
    crimes: { label: 'Street Historian (+2 nerve cap at 100%)', cash50: 5000, cash100: 15000 },
    cars: { label: 'Master Boost (+4% fence quote at 100%)', cash50: 7500, cash100: 20000 },
    guns: { label: 'Armory Curator (-5% ammo cost at 100%)', cash50: 7500, cash100: 20000 },
    districts: { label: 'Six-Ward Walker (-10% travel fare at 100%)', cash50: 4000, cash100: 12000 },
    gear: { label: 'Vault Collector (+3% dig luck at 100%)', cash50: 10000, cash100: 30000 },
    relics: { label: 'Antiquarian (+5% casket cash at 100%)', cash50: 10000, cash100: 30000 },
    secrets: { label: 'Whispered Name (status only — zero cash)', cash50: 0, cash100: 0 },
    boxing: { label: 'Ringside Promoter (prestige emblem at 100%)', cash50: 6000, cash100: 18000 },
    stable: { label: 'Turf Pedigree (prestige silks at 100%)', cash50: 6000, cash100: 18000 },
    speakeasies: { label: 'Velvet Proprietor (nightlife renown at 100%)', cash50: 7500, cash100: 20000 },
    businesses: { label: 'Holding Company (front magnate emblem at 100%)', cash50: 8000, cash100: 24000 },
    heists: { label: 'Mastermind Dossier (crew score legend at 100%)', cash50: 10000, cash100: 28000 },
    duels: { label: 'Honor of the Ring (circuit legend at 100%)', cash50: 7500, cash100: 22000 },
    monuments: { label: 'City Architect (skyline patron plaque at 100%)', cash50: 10000, cash100: 30000 },
    cartels: { label: 'Scourge of the Cartels (command medal at 100%)', cash50: 8000, cash100: 25000 },
    citadels: { label: 'Lord of the Walls (sovereign crest at 100%)', cash50: 10000, cash100: 30000 },
    estates: { label: 'Grand Estate Patron (compound provenance at 100%)', cash50: 10000, cash100: 30000 },
    keepsakes: { label: 'Six-District Chronicler (story archive at 100%)', cash50: 5000, cash100: 15000 },
  };
  const key = String(category || '');
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : { label: 'Syndicate Archivist', cash50: 5000, cash100: 15000 };
}

export function matchSecretCombo(trigger: string, ctx: { district?: string; phase?: string; model?: DomainValue }) {
  for (const combo of SECRET_COMBOS) {
    if (combo.trigger !== trigger) continue;
    if (combo.phase && ctx.phase !== combo.phase) continue;
    if (combo.district && ctx.district !== combo.district) continue;
    const model = ctx.model;
    if (combo.carClass && combo.carClass !== 'any') {
      if (!model) continue;
      if (combo.carClass === 'rare' && !model.rare) continue;
      if (combo.carClass === 'workhorse' && (model.rare || Number(model.val || 0) >= 5000)) continue;
      if (combo.carClass === 'sedan' && (model.rare || Number(model.val || 0) < 5000)) continue;
    }
    return combo;
  }
  return null;
}

// ── PACING SYSTEMS (Track B: B2–B5) ────────────────────────────────────────────────────────────
export const CRIME_FAVOR = { JOBS: 2, BONUS: 0.08 };

export const RANK_LAP = { MS: 15 * 60 * 1000, CASH_MULT: 1.5 };

export const HOT_CRIME = { CASH_MULT: 2 };
export function hotCrimeOf(day = dayOf(), lvl = 1) {
  const level = Math.max(1, Number(lvl) || 1);
  const rIdx = rankIdxOf(level);
  const bandMax = rIdx > 0 ? RANKS[rIdx].lvl - 1 : level;
  const pool = CRIMES.filter((c: DomainValue) => c.lvl <= bandMax);
  if (!pool.length) return null;
  const idx = Math.floor(hash01(`hotcrime:${day}:${rIdx}:${MARKET_SEED}`) * pool.length) % pool.length;
  return pool[idx];
}

export const REST = {
  MIN_IDLE_MS: 2 * 3600 * 1000,
  RATE_PER_HR: 15,
  CAP_BASE: 150,
  CAP_PER_LVL: 10,
};
export const restedCapOf = (lvl: DomainValue = 1) =>
  REST.CAP_BASE + Math.max(1, Number(lvl) || 1) * REST.CAP_PER_LVL;
export function restedPreviewOf(ch: DomainValue, acct: DomainValue = {}, lvl = levelOf(Number(ch?.respect || 0)), nowMs = Date.now()) {
  if (acct?.agent_flag) return 0;
  const cap = restedCapOf(lvl);
  let pool = Math.min(cap, Math.max(0, Number(ch?.rested_respect || 0)));
  const restedAtMs = ch?.rested_at ? new Date(ch.rested_at).getTime() : 0;
  const streetAtMs = ch?.street_action_at ? new Date(ch.street_action_at).getTime() : 0;
  const lastActiveMs = Math.max(
    Number.isFinite(restedAtMs) ? restedAtMs : 0,
    Number.isFinite(streetAtMs) ? streetAtMs : 0,
  );
  if (lastActiveMs > 0) {
    const idleMs = nowMs - lastActiveMs;
    if (idleMs >= REST.MIN_IDLE_MS) {
      pool = Math.min(cap, pool + (idleMs / 3600000) * REST.RATE_PER_HR);
    }
  }
  return Math.floor(pool);
}

// ── FAIRNESS, LATE-SEASON CATCH-UP & ENDGAME CASH SINK ─────────────────────────────────────────
export const SLEEP_WINDOW = { MS: 8 * 3600 * 1000 };

export const CATCHUP = {
  MIN_SEASON_DAY: 14,
  GAP_LEVELS: 10,
  PER_LEVEL_STEP: 0.05,
  MAX_MULT: 2.0,
};
export function catchupMultOf(lvl: DomainValue, medianLvl: DomainValue, seasonDay = seasonDayOf()) {
  if (Number(seasonDay) < CATCHUP.MIN_SEASON_DAY) return 1;
  const gap = Math.floor(Number(medianLvl || 1) - Number(lvl || 1));
  if (gap <= CATCHUP.GAP_LEVELS) return 1;
  const extra = (gap - CATCHUP.GAP_LEVELS) * CATCHUP.PER_LEVEL_STEP;
  return Math.round(Math.min(CATCHUP.MAX_MULT, 1 + extra) * 100) / 100;
}

export const DYNASTY_CROWN = {
  MIN_LVL: 40,
  BASE_COST: 5_000_000,
  MULT: 2.5,
  PRESTIGE_GAIN: 25,
  MAX_TIER: 10,
  TITLES: [
    'Patriarch', 'Godfather', 'Capo di Tutti Capi', 'The Old Man', 'Shadow Monarch',
    'Living Legend', 'The Dynasty', 'Untouchable', 'Architect of the City', 'Immortal Don',
  ],
};
export const dynastyCrownCost = (currentTier: DomainValue = 0) =>
  Math.round(DYNASTY_CROWN.BASE_COST * Math.pow(DYNASTY_CROWN.MULT, Math.max(0, Number(currentTier) || 0)));

export interface DynastyCrownPerks {
  tier: number;
  extraMarketSlots: number;
  upkeepDiscountMult: number;
  commissionVoteBonus: number;
  retireCarryBonusBps: number;
  heirloomPatinaBonus: number;
}

export function dynastyCrownPerksOf(crownTier: unknown = 0): DynastyCrownPerks {
  const tier = Math.max(0, Math.min(DYNASTY_CROWN.MAX_TIER, Math.floor(Number(crownTier) || 0)));
  return {
    tier,
    extraMarketSlots: tier >= 5 ? 2 : (tier >= 2 ? 1 : 0),
    upkeepDiscountMult: Math.round(Math.max(0.84, 1 - 0.02 * tier) * 10000) / 10000,
    commissionVoteBonus: tier >= 3 ? Math.min(3, Math.floor((tier - 1) / 2)) : 0,
    retireCarryBonusBps: Math.min(500, tier * 50),
    heirloomPatinaBonus: Math.round(Math.min(0.05, tier * 0.005) * 10000) / 10000,
  };
}

export const LOADOUT_PRESET_SLOTS = Object.freeze(['grind', 'war'] as const);
export type LoadoutPresetSlot = (typeof LOADOUT_PRESET_SLOTS)[number];
export interface LoadoutPreset {
  gun: string | null;
  gearIds: string[];
  hotLootIds: string[];
  savedAt: string;
}

export function parseLoadoutPresets(raw: unknown): Partial<Record<LoadoutPresetSlot, LoadoutPreset>> {
  if (!raw) return {};
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Partial<Record<LoadoutPresetSlot, LoadoutPreset>> = {};
    for (const slot of LOADOUT_PRESET_SLOTS) {
      const entry = (parsed as Record<string, unknown>)[slot];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const e = entry as Record<string, unknown>;
      out[slot] = {
        gun: typeof e.gun === 'string' && e.gun.trim() ? e.gun.trim() : null,
        gearIds: Array.isArray(e.gearIds) ? e.gearIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 3) : [],
        hotLootIds: Array.isArray(e.hotLootIds) ? e.hotLootIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6) : [],
        savedAt: typeof e.savedAt === 'string' ? e.savedAt : '',
      };
    }
    return out;
  } catch {
    return {};
  }
}

// ── GO LOUD HOT LOOT & LEVELS 1-30 RETENTION ──────────────────────────────────────────────────
export const HOT_LOOT_TIERS = Object.freeze([
  Object.freeze({ id: 'common',   name: 'Common',   weight: 580, minLvl: 1,  durationMs: 6 * 3600 * 1000,  salvagePity: 1, color: '#9ca3af' }),
  Object.freeze({ id: 'uncommon', name: 'Uncommon', weight: 280, minLvl: 1,  durationMs: 12 * 3600 * 1000, salvagePity: 1, color: '#22c55e' }),
  Object.freeze({ id: 'rare',     name: 'Rare',     weight: 110, minLvl: 10, durationMs: 24 * 3600 * 1000, salvagePity: 2, color: '#3b82f6' }),
  Object.freeze({ id: 'epic',     name: 'Epic',     weight: 28,  minLvl: 15, durationMs: 48 * 3600 * 1000, salvagePity: 3, color: '#a855f7' }),
  Object.freeze({ id: 'immortal', name: 'Immortal', weight: 2,   minLvl: 20, durationMs: null,             salvagePity: 0, color: '#f59e0b' }),
]);

export const hotLootTierOf = (tierId: DomainValue) =>
  HOT_LOOT_TIERS.find((t) => t.id === tierId) || HOT_LOOT_TIERS[0];

export const HOT_LOOT_CONFIG = Object.freeze({
  BASE_DROP_P: 0.26,
  HEAT_BONUS_PER_PT: 0.003,
  HEAT_BONUS_CAP: 0.18,
  STREAK_HOT_BONUS: 0.06,
  STREAK_FIRE_BONUS: 0.12,
  AGENT_DROP_MULT: 0.25,
  PITY_MAX: 8,
  SLOT2_MIN_LVL: 15,
  SLOT3_MIN_LVL: 45,
  MAX_INVENTORY: 24,
  QUIET_INTEL_MULT: 1.25,
  REFILL_TAPER_MID_MAX_LVL: 20,
  REFILL_TAPER_MID_PCT: 0.75,
  HOT_DROP_BONUS_P: 0.15,
  HOT_DROP_WINDOW_MS: 6 * 3600 * 1000,
  GIFT_MAX_DAY: 2,
});

export const HOT_LOOT_SETS: DomainValue = Object.freeze({
  enforcer: Object.freeze({
    id: 'enforcer',
    name: 'Enforcer Set (2/2)',
    desc: '+6% Go Loud odds & -15% jail time',
    fx: { loudSuccessBonus: 0.06, jailMult: 0.85 },
  }),
  fixer: Object.freeze({
    id: 'fixer',
    name: 'Fixer Set (2/2)',
    desc: '-20% extra heat gain & +10% respect',
    fx: { heatMult: 0.80, repMult: 1.10 },
  }),
  wheelman: Object.freeze({
    id: 'wheelman',
    name: 'Wheelman Set (2/2)',
    desc: '-3s street cooldown & -20% jail time',
    fx: { jailMult: 0.80, cdBonusMs: -3000 },
  }),
  smuggler: Object.freeze({
    id: 'smuggler',
    name: 'Smuggler Set (2/2)',
    desc: '+20% crate odds & +15% makings drop odds',
    fx: { crateMult: 1.20, makingsMult: 1.15 },
  }),
});

export function hotLootArchetypeOf(itemDef: DomainValue): string | null {
  if (!itemDef || itemDef.kind !== 'gear') return null;
  const fx = itemDef.fx || {};
  if (fx.crateMult && Number(fx.crateMult) > 1) return 'smuggler';
  if (String(itemDef.id || '').split('__')[0] === 'hl_smugglercoat') return 'smuggler';
  if (Number(fx.muscle || 0) >= Number(fx.cunning || 0) && Number(fx.muscle || 0) >= Number(fx.speed || 0) && Number(fx.muscle || 0) > 0) return 'enforcer';
  if (Number(fx.cunning || 0) >= Number(fx.speed || 0) && Number(fx.cunning || 0) > 0) return 'fixer';
  if (Number(fx.speed || 0) > 0) return 'wheelman';
  return 'enforcer';
}

const HOT_DROP_ARCHETYPES = ['smuggler', 'fixer', 'enforcer', 'wheelman'] as const;

export function hotDropDistrictOf(nowMs = Date.now()) {
  const slot = Math.floor(nowMs / HOT_LOOT_CONFIG.HOT_DROP_WINDOW_MS);
  const idx = Math.abs(slot * 7 + 3) % DISTRICTS.length;
  const district = DISTRICTS[idx] || DISTRICTS[0];
  const archetype = HOT_DROP_ARCHETYPES[Math.abs(slot + idx) % HOT_DROP_ARCHETYPES.length];
  const setMeta = HOT_LOOT_SETS[archetype];
  const endsAt = new Date((slot + 1) * HOT_LOOT_CONFIG.HOT_DROP_WINDOW_MS).toISOString();
  return {
    slot,
    districtId: district.id,
    districtName: district.name || district.id,
    archetype,
    archetypeLabel: archetype.charAt(0).toUpperCase() + archetype.slice(1),
    setHint: setMeta?.name || archetype,
    bonusPct: Math.round(HOT_LOOT_CONFIG.HOT_DROP_BONUS_P * 100),
    endsAt,
  };
}

export const CODEX_MILESTONES: readonly DomainValue[] = Object.freeze([
  Object.freeze({ count: 10,   title: 'Street Spotter',     rewardLabel: "Fixer's Tip Sheet + Permanent Tip-Off Head Start (pity resets to 1/8)", tier: 'uncommon', kind: 'burner', bonusItemId: 'hl_tipsheet', pityFloor: 1 }),
  Object.freeze({ count: 25,   title: 'Contraband Fence',   rewardLabel: 'Guaranteed Rare Hot Gear + Syndicate War Chest Pass',                  tier: 'rare',     kind: 'gear',   bonusItemId: 'hl_warchest', pityFloor: 1 }),
  Object.freeze({ count: 50,   title: 'Vault Archivist',    rewardLabel: 'Guaranteed Epic Hot Gear + Syndicate Banquet Toast',                   tier: 'epic',     kind: 'gear',   bonusItemId: 'hl_syndicaterally', pityFloor: 1 }),
  Object.freeze({ count: 76,   title: 'The Collector',      rewardLabel: 'Guaranteed Permanent Immortal Relic + Master Collector Status',        tier: 'immortal', kind: 'gear',   bonusItemId: null, pityFloor: 1 }),
  Object.freeze({ count: 150,  title: 'Curator of Vice',    rewardLabel: 'Guaranteed Permanent Immortal Relic + Rémy Martin Louis XIII',         tier: 'immortal', kind: 'gear',   bonusItemId: 'hl_louis_xiii', pityFloor: 1 }),
  Object.freeze({ count: 200,  title: 'Syndicate Museum',   rewardLabel: 'Guaranteed Permanent Immortal Relic + Krug Clos du Mesnil Magnum',     tier: 'immortal', kind: 'gear',   bonusItemId: 'hl_krug_magnum', pityFloor: 1 }),
  Object.freeze({ count: 350,  title: 'Black Market Baron', rewardLabel: 'Guaranteed Permanent Immortal Relic + Domaine de la Romanée-Conti',    tier: 'immortal', kind: 'gear',   bonusItemId: 'hl_romanee_conti', pityFloor: 1 }),
  Object.freeze({ count: 500,  title: 'Grand Antiquarian',  rewardLabel: 'Guaranteed Permanent Immortal Relic + Richard Hennessy Carafe',        tier: 'immortal', kind: 'gear',   bonusItemId: 'hl_richard_hennessy', pityFloor: 1 }),
  Object.freeze({ count: 750,  title: 'Vault Sovereign',    rewardLabel: 'Guaranteed Permanent Immortal Relic + Cohiba Behike BHK 54 Box',       tier: 'immortal', kind: 'gear',   bonusItemId: 'hl_cohiba_behike54', pityFloor: 1 }),
  Object.freeze({ count: 1000, title: 'The Thousandth Don', rewardLabel: 'Guaranteed Permanent Immortal Relic + Black Bowmore 1964',             tier: 'immortal', kind: 'gear',   bonusItemId: 'hl_black_bowmore', pityFloor: 1 }),
]);

export const HOT_LOOT_UPGRADE = Object.freeze({
  MAX_LEVEL: 5,
  STAT_PCT_PER_LVL: 0.12,
  LOUD_BONUS_PER_LVL: 0.01,
  EXTEND_MS: 4 * 3600 * 1000,
  EXTEND_PCT: 0.25,
  BASE_CASH: Object.freeze({
    common: 2500,
    uncommon: 6000,
    rare: 15000,
    epic: 35000,
    immortal: 100000,
  } as Record<string, number>),
});

export function hotLootUpgradeCostOf(tierId: DomainValue, currentLevel: DomainValue = 0): number {
  const base = HOT_LOOT_UPGRADE.BASE_CASH[String(tierId || 'common')] || HOT_LOOT_UPGRADE.BASE_CASH.common;
  const lvl = Math.max(0, Math.min(HOT_LOOT_UPGRADE.MAX_LEVEL, Math.floor(Number(currentLevel) || 0)));
  return Math.round(base * (lvl + 1));
}

export function scaleHotLootFx(baseFx: DomainValue, upgradeLevel: DomainValue = 0): Record<string, number> {
  if (!baseFx || typeof baseFx !== 'object') return {};
  const lvl = Math.max(0, Math.min(HOT_LOOT_UPGRADE.MAX_LEVEL, Math.floor(Number(upgradeLevel) || 0)));
  const out: Record<string, number> = { ...(baseFx as Record<string, number>) };
  if (lvl <= 0) return out;
  const mult = 1 + lvl * HOT_LOOT_UPGRADE.STAT_PCT_PER_LVL;
  for (const stat of ['muscle', 'cunning', 'speed']) {
    if (out[stat]) out[stat] = Math.round(Number(out[stat]) * mult);
  }
  out.loudSuccessBonus = Math.round(((Number(out.loudSuccessBonus) || 0) + lvl * HOT_LOOT_UPGRADE.LOUD_BONUS_PER_LVL) * 1000) / 1000;
  return out;
}

export const HOT_LOOT_MARKET = Object.freeze({
  MIN_PRICE: 500,
  MAX_PRICE: 50_000_000,
  FEE_BPS: 500,
  MAX_LISTINGS_PER_CHAR: 8,
  LISTING_LIMIT: 60,
});

export const HOT_LOOT_DISTRICT_POOLS: Readonly<Record<string, { label: string; categories: readonly string[]; weightMult: number }>> = Object.freeze({
  docks:     Object.freeze({ label: 'Harbor Smuggling & Maritime',   categories: Object.freeze(['tool', 'watch', 'document']),     weightMult: 2.5 }),
  neon:      Object.freeze({ label: 'High-Roller Vice & Exotics',    categories: Object.freeze(['spirit', 'cigar', 'vehicle']),    weightMult: 2.5 }),
  foundry:   Object.freeze({ label: 'Heavy Iron, Muscle & Breaching', categories: Object.freeze(['weapon', 'tool', 'vehicle']),    weightMult: 2.5 }),
  brick:     Object.freeze({ label: 'Street Armory & Wiretap Tech',  categories: Object.freeze(['weapon', 'tech', 'tool']),        weightMult: 2.5 }),
  canal:     Object.freeze({ label: 'Espionage, Banking & Horology', categories: Object.freeze(['tech', 'document', 'watch']),     weightMult: 2.5 }),
  cathedral: Object.freeze({ label: 'Savile Row, Fine Art & Relics', categories: Object.freeze(['tailoring', 'heirloom', 'watch']), weightMult: 2.5 }),
});

export const hotLootDistrictPoolOf = (districtId: DomainValue) =>
  HOT_LOOT_DISTRICT_POOLS[String(districtId || '')] || null;

export const hotLootItemOf = (itemId: DomainValue) =>
  HOT_LOOT_BY_ID.get(String(itemId || '')) || null;

export const hotLootSlotsOf = (lvl: DomainValue) => {
  const n = Number(lvl || 1);
  if (n >= HOT_LOOT_CONFIG.SLOT3_MIN_LVL) return 3;
  return n >= HOT_LOOT_CONFIG.SLOT2_MIN_LVL ? 2 : 1;
};

export function hotLootDropChanceOf({ heat = 0, crimeStreak = 0, isHuman = true, inHotDropDistrict = false }: DomainValue = {}) {
  const heatBonus = Math.min(HOT_LOOT_CONFIG.HEAT_BONUS_CAP, Math.max(0, Number(heat || 0)) * HOT_LOOT_CONFIG.HEAT_BONUS_PER_PT);
  const streakBonus = Number(crimeStreak || 0) >= CRIME_STREAK.FIRE_AT
    ? HOT_LOOT_CONFIG.STREAK_FIRE_BONUS
    : Number(crimeStreak || 0) >= CRIME_STREAK.HOT_AT
      ? HOT_LOOT_CONFIG.STREAK_HOT_BONUS
      : 0;
  const hotDropBonus = inHotDropDistrict ? HOT_LOOT_CONFIG.HOT_DROP_BONUS_P : 0;
  const raw = Math.min(0.90, HOT_LOOT_CONFIG.BASE_DROP_P + heatBonus + streakBonus + hotDropBonus);
  return isHuman ? raw : raw * HOT_LOOT_CONFIG.AGENT_DROP_MULT;
}

export function rollHotLootTier(level: DomainValue, roll: DomainValue, { isHuman = true, minTier = null }: DomainValue = {}) {
  const lvl = Math.max(1, Number(level) || 1);
  const minIdx = minTier ? HOT_LOOT_TIERS.findIndex((t) => t.id === minTier) : 0;
  const eligible = HOT_LOOT_TIERS.filter((t, idx) =>
    lvl >= t.minLvl
    && idx >= Math.max(0, minIdx)
    && (isHuman || t.id !== 'immortal'),
  );
  const pool = eligible.length ? eligible : [HOT_LOOT_TIERS[0]];
  const total = pool.reduce((sum, t) => sum + t.weight, 0);
  let x = Math.max(0, Math.min(0.999999, Number(roll))) * total;
  for (const t of pool) {
    x -= t.weight;
    if (x < 0) return t.id;
  }
  return pool[0].id;
}

export function pickHotLootItem(
  tierId: DomainValue,
  roll: DomainValue,
  { kind = null, level = 1, favoredArchetype = null, districtId = null }: DomainValue = {},
) {
  const lvl = Math.max(1, Number(level) || 1);
  const tierBucket = HOT_LOOT_BY_TIER[String(tierId || 'common')] || HOT_LOOT_BY_TIER.common || HOT_LOOT_CATALOG;
  const byTier = kind ? tierBucket.filter((item) => item.kind === kind) : tierBucket;
  const unlocked = byTier.filter((item) => Number(item.minLvl || 1) <= lvl);
  const pool = unlocked.length ? unlocked : (byTier.length ? byTier : (HOT_LOOT_BY_TIER.common || HOT_LOOT_CATALOG));
  const maxMinLvl = pool.reduce((m, item) => Math.max(m, Number(item.minLvl || 1)), 1);
  const districtPool = hotLootDistrictPoolOf(districtId);
  const districtCats = districtPool ? new Set(districtPool.categories) : null;
  const districtMult = districtPool ? districtPool.weightMult : 1;
  // Bias 2.5x toward highest unlocked level band, 2x toward Hot Drop District's favored archetype,
  // and 2.5x toward the current district's thematic real-world categories.
  const weighted = pool.map((item) => {
    let w = maxMinLvl > 1 && Number(item.minLvl || 1) >= maxMinLvl ? 2.5 : 1;
    if (favoredArchetype && hotLootArchetypeOf(item) === favoredArchetype) w *= 2;
    if (districtCats && districtCats.has(String(item.category || ''))) w *= districtMult;
    return { item, w };
  });
  const total = weighted.reduce((sum, entry) => sum + entry.w, 0);
  let x = Math.max(0, Math.min(0.999999, Number(roll))) * total;
  for (const entry of weighted) {
    x -= entry.w;
    if (x < 0) return entry.item;
  }
  return pool[0];
}

export const ROAD_TO_30_MILESTONES: readonly DomainValue[] = Object.freeze([
  Object.freeze({ level: 5,  title: 'First Blood Loud',  rewardLabel: 'Guaranteed Uncommon Hot Gear',                  tier: 'uncommon', kind: 'gear',   bonusItemId: null }),
  Object.freeze({ level: 10, title: 'Street Veteran',    rewardLabel: 'Unlocks Rare Hot Loot + Rare Drop Box',         tier: 'rare',     kind: 'gear',   bonusItemId: null }),
  Object.freeze({ level: 15, title: 'Made Operator',     rewardLabel: 'Unlocks Hot Gear Slot #2 + Epic Pool + Burner', tier: 'rare',     kind: 'burner', bonusItemId: 'hl_scanner' }),
  Object.freeze({ level: 20, title: 'High Roller',       rewardLabel: 'Unlocks Immortal Drops + Rare Hot Gear',        tier: 'rare',     kind: 'gear',   bonusItemId: null }),
  Object.freeze({ level: 25, title: 'Underboss Track',   rewardLabel: 'Guaranteed Epic Hot Gear + Crew Round of Rye',  tier: 'epic',     kind: 'gear',   bonusItemId: 'hl_crewrye' }),
  Object.freeze({ level: 30, title: 'Made at Thirty',    rewardLabel: 'Guaranteed Epic Hot Gear + Syndicate War Chest', tier: 'epic',    kind: 'gear',   bonusItemId: 'hl_warchest' }),
]);

export interface EndgameMilestone {
  readonly level: number;
  readonly title: string;
  readonly prestigeTitle: string;
  readonly rewardLabel: string;
  readonly respectBonusPct: number;
  readonly hotLootDropBonus: number;
  readonly hotLootPityBonus: number;
  readonly capoDirectiveCapBonus: number;
  readonly warDamageMult: number;
  readonly retireCarryBonusBps: number;
}

export const ENDGAME_MILESTONES: readonly EndgameMilestone[] = Object.freeze([
  Object.freeze({ level: 40,  title: 'Made Legend',      prestigeTitle: 'The Heavyweight', rewardLabel: 'Prestige title "The Heavyweight" · +2% Go Loud luck · +2% war gunfire · 67% Elder carry',    respectBonusPct: 2,  hotLootDropBonus: 0.02, hotLootPityBonus: 0, capoDirectiveCapBonus: 500_000,   warDamageMult: 1.02, retireCarryBonusBps: 200 }),
  Object.freeze({ level: 55,  title: 'City Power',       prestigeTitle: 'The Shadow Boss', rewardLabel: 'Prestige title "The Shadow Boss" · +4% Go Loud luck · +4% war gunfire · 69% Elder carry',    respectBonusPct: 4,  hotLootDropBonus: 0.04, hotLootPityBonus: 0, capoDirectiveCapBonus: 1_000_000, warDamageMult: 1.04, retireCarryBonusBps: 400 }),
  Object.freeze({ level: 70,  title: 'Syndicate Pillar', prestigeTitle: 'The Architect',   rewardLabel: 'Prestige title "The Architect" · +5% Go Loud luck · +1 pity · +6% war gunfire · 71% carry',  respectBonusPct: 6,  hotLootDropBonus: 0.05, hotLootPityBonus: 1, capoDirectiveCapBonus: 2_000_000, warDamageMult: 1.06, retireCarryBonusBps: 600 }),
  Object.freeze({ level: 85,  title: 'Commission Voice', prestigeTitle: 'The Kingmaker',   rewardLabel: 'Prestige title "The Kingmaker" · +7% Go Loud luck · +1 pity · +8% war gunfire · 74% carry',  respectBonusPct: 8,  hotLootDropBonus: 0.07, hotLootPityBonus: 1, capoDirectiveCapBonus: 3_500_000, warDamageMult: 1.08, retireCarryBonusBps: 900 }),
  Object.freeze({ level: 100, title: 'Centurion Don',    prestigeTitle: 'The Centurion',   rewardLabel: 'Prestige title "The Centurion" · +9% Go Loud luck · +1 pity · +10% war gunfire · 77% carry', respectBonusPct: 10, hotLootDropBonus: 0.09, hotLootPityBonus: 1, capoDirectiveCapBonus: 5_000_000, warDamageMult: 1.10, retireCarryBonusBps: 1200 }),
  Object.freeze({ level: 125, title: 'Immortal Boss',    prestigeTitle: 'Don of the City', rewardLabel: 'Prestige title "Don of the City" · +12% Go Loud luck · +2 pity · +14% war gunfire · 80% carry', respectBonusPct: 12, hotLootDropBonus: 0.12, hotLootPityBonus: 2, capoDirectiveCapBonus: 7_500_000, warDamageMult: 1.14, retireCarryBonusBps: 1500 }),
]);

BOOK.ENDGAME_MILESTONES = ENDGAME_MILESTONES;

export function endgameMilestonesOf(level: number) {
  const lvl = Math.max(1, Math.floor(Number(level) || 1));
  const unlocked = ENDGAME_MILESTONES.filter((m) => lvl >= m.level);
  const highest = unlocked.length ? unlocked[unlocked.length - 1] : null;
  const next = ENDGAME_MILESTONES.find((m) => lvl < m.level) || null;
  return {
    level: lvl,
    currentTitle: highest?.prestigeTitle || null,
    unlockedCount: unlocked.length,
    totalCount: ENDGAME_MILESTONES.length,
    respectBonusPct: highest?.respectBonusPct || 0,
    hotLootDropBonus: highest?.hotLootDropBonus || 0,
    hotLootPityBonus: highest?.hotLootPityBonus || 0,
    capoDirectiveCapBonus: highest?.capoDirectiveCapBonus || 0,
    warDamageMult: highest?.warDamageMult || 1,
    retireCarryBonusBps: highest?.retireCarryBonusBps || 0,
    next: next ? { level: next.level, title: next.title, prestigeTitle: next.prestigeTitle, rewardLabel: next.rewardLabel } : null,
    milestones: ENDGAME_MILESTONES.map((m) => ({ ...m, unlocked: lvl >= m.level })),
  };
}

// ═══ FOREVER LOOPS WAVE 1 — Comeback, Clean-Hands Spark, Syndicate Synergies, Daily Caper & Referendums ═══
export const COMEBACK = Object.freeze({
  QUICK_AWAY_DAYS: 2,
  QUICK_BUFF_HOURS: 24,
  AWAY_DAYS: 7,
  BUFF_HOURS: 48,
  RESPECT_MULT: 1.25,
  STREAK_AMNESTY_RATIO: 0.5,
  STREAK_AMNESTY_MIN: 2,
  RECLAIM_COOLDOWN_DAYS: 7,
});

export const EARLY_CALLBACKS = Object.freeze([
  Object.freeze({
    id: 'early_dilemma_spare_echo',
    source: 'dilemma_spare',
    minLvl: 6,
    maxLvl: 12,
    beat: 'The dockhand you let walk on Pier 4 still remembers — his cousin on the night desk slipped you a clean ward tip.',
    reward: 'tip',
  }),
  Object.freeze({
    id: 'early_dilemma_lean_echo',
    source: 'dilemma_lean',
    minLvl: 6,
    maxLvl: 12,
    beat: 'Word spread down Pier 4 that you do not leave loose tongues — a corner runner dropped a clean district tip to stay on your good side.',
    reward: 'tip',
  }),
]);

export const CLEAN_HANDS = Object.freeze({
  TARGET_MS: 1400,
  WINDOW_MS: 550,
  TTL_MS: 90 * 1000,
  HEAT_MULT_ON_NAIL: 0.85,
  STREAK_IRON_DISCIPLINE_AT: 3,
  RANKS: Object.freeze([
    { at: 0, title: 'Shaky Hands' },
    { at: 3, title: 'Clean Operator' },
    { at: 7, title: 'Velvet Glove' },
    { at: 15, title: 'Ghost Fingers' },
    { at: 30, title: 'Untouchable' },
  ]),
});

export function cleanHandsRankOf(bestStreak: number): { at: number; title: string } {
  const n = Math.max(0, Math.floor(Number(bestStreak) || 0));
  let cur: { at: number; title: string } = CLEAN_HANDS.RANKS[0];
  for (const r of CLEAN_HANDS.RANKS) {
    if (n >= r.at) cur = r;
  }
  return cur;
}

export interface SyndicateSynergyDef {
  readonly id: string;
  readonly name: string;
  readonly reqSet: string | null;
  readonly reqSkill: string;
  readonly reqApproach: string | null;
  readonly summary: string;
  readonly triggerText: string;
}

export const SYNDICATE_SYNERGIES: readonly SyndicateSynergyDef[] = Object.freeze([
  Object.freeze({
    id: 'arsonists_alibi',
    name: "Arsonist's Alibi",
    reqSet: 'enforcer',
    reqSkill: 'bruiser',
    reqApproach: 'loud',
    summary: 'At 40+ Heat, Go Loud grants +12% respect and +25% Hot Loot luck, at +25% jail risk on bust.',
    triggerText: 'Enforcer Set (2/2) + Bruiser + Go Loud at 40+ Heat',
  }),
  Object.freeze({
    id: 'ghost_ledger',
    name: 'Ghost Ledger',
    reqSet: 'fixer',
    reqSkill: 'fast_talker',
    reqApproach: 'quiet',
    summary: 'Once every 30m, a failed Quiet job slips the cuffs (0s lockup, -5 Heat) instead of jailing you.',
    triggerText: 'Fixer Set (2/2) + Fast Talker + Quiet',
  }),
  Object.freeze({
    id: 'midnight_wheelman',
    name: 'Midnight Wheelman',
    reqSet: 'wheelman',
    reqSkill: 'getaway',
    reqApproach: null,
    summary: 'Working a new district with a staged Getaway Car shaves an extra 3s off street cooldown.',
    triggerText: 'Wheelman Set (2/2) + Getaway + Staged Car + District Hop',
  }),
  Object.freeze({
    id: 'dockside_fence',
    name: 'Dockside Fence',
    reqSet: 'smuggler',
    reqSkill: 'fence_network',
    reqApproach: null,
    summary: 'Smuggler drops sharpen crate odds by +15% and add +6% respect on every clean haul.',
    triggerText: 'Smuggler Set (2/2) + Fence Network',
  }),
  Object.freeze({
    id: 'iron_discipline',
    name: 'Iron Discipline',
    reqSet: null,
    reqSkill: 'doctors_friend',
    reqApproach: null,
    summary: 'On a 3+ Clean-Hands streak, crime Heat drops 20% and high-tier locks forgive 1 extra alarm.',
    triggerText: "The Doc's Friend + Clean-Hands Streak 3+",
  }),
  Object.freeze({
    id: 'shadow_broker',
    name: 'Shadow Broker',
    reqSet: 'fixer',
    reqSkill: 'broker',
    reqApproach: null,
    summary: 'Pulling jobs inside the live District Flashpoint grants +15% respect and -15% Heat.',
    triggerText: 'Fixer Set (2/2) + Broker + Live Flashpoint',
  }),
  Object.freeze({
    id: 'night_sovereign',
    name: 'Night Sovereign',
    reqSet: 'fixer',
    reqSkill: 'kingpin',
    reqApproach: null,
    summary: 'Commands the late-night street economy: +12% crime respect on every clean score.',
    triggerText: 'Fixer Set (2/2) + Kingpin',
  }),
  Object.freeze({
    id: 'cartel_breaker',
    name: 'Cartel Breaker',
    reqSet: 'enforcer',
    reqSkill: 'made_man',
    reqApproach: null,
    summary: '+15% Cartel raid power and +1 bonus Cut Swiss Steel whenever you rout a cartel outfit.',
    triggerText: 'Enforcer Set (2/2) + Made Man',
  }),
  Object.freeze({
    id: 'iron_consigliere',
    name: 'Iron Consigliere',
    reqSet: 'smuggler',
    reqSkill: 'broker',
    reqApproach: null,
    summary: 'Cuts business front scrutiny buildup by 15% and trims front upkeep by 10%.',
    triggerText: 'Smuggler Set (2/2) + Broker',
  }),
  Object.freeze({
    id: 'war_profiteer',
    name: 'War Profiteer',
    reqSet: 'wheelman',
    reqSkill: 'executioner',
    reqApproach: null,
    summary: '+12% gunfire effectiveness when fighting a rival family during an active Family War.',
    triggerText: 'Wheelman Set (2/2) + Executioner',
  }),
]);

export function activeSyndicateSynergies(opts: {
  activeSetId?: string | null;
  skills?: ReadonlySet<string> | readonly string[] | null;
  approach?: string | null;
  heat?: number;
  hasGetawayCar?: boolean;
  districtHopped?: boolean;
  inFlashpoint?: boolean;
  cleanStreak?: number;
}): readonly SyndicateSynergyDef[] {
  const skillSet = opts.skills instanceof Set ? opts.skills : new Set(Array.isArray(opts.skills) ? opts.skills : []);
  const setId = opts.activeSetId || null;
  const ap = opts.approach || null;
  const heat = Number(opts.heat || 0);
  const cleanStreak = Number(opts.cleanStreak || 0);
  return SYNDICATE_SYNERGIES.filter((s) => {
    if (s.reqSet && setId !== s.reqSet) return false;
    if (!skillSet.has(s.reqSkill)) return false;
    if (s.reqApproach && ap && ap !== s.reqApproach) return false;
    if (s.id === 'arsonists_alibi' && heat < 40) return false;
    if (s.id === 'midnight_wheelman' && (!opts.hasGetawayCar || !opts.districtHopped)) return false;
    if (s.id === 'iron_discipline' && cleanStreak < CLEAN_HANDS.STREAK_IRON_DISCIPLINE_AT) return false;
    if (s.id === 'shadow_broker' && !opts.inFlashpoint) return false;
    return true;
  });
}

export const OPENING_SPRINT_DAYS = 14;

export const REFERENDUM = Object.freeze({
  CYCLE_DAYS: 14,
  PASS_THRESHOLD: 0.70,
  MIN_QUORUM: 5,
  PROPOSALS: Object.freeze([
    Object.freeze({
      id: 'next_twist_blackout',
      category: 'season_twist',
      title: 'Season Spotlight: Prohibition Blackout',
      summary: 'Favor Prohibition Blackout (+10% crime respect, clubs run dark) for the next featured seasonal event.',
      effectLabel: 'Binds the featured seasonal spotlight at >=70% citizen approval.',
    }),
    Object.freeze({
      id: 'weekend_flashpoint_surge',
      category: 'city_rule',
      title: 'Double-Length District Flashpoints',
      summary: 'Extend District Flashpoint windows during weekend prime-time hours so crews can rally together.',
      effectLabel: 'Activates extended Flashpoint schedule on passage (>=70% YES).',
    }),
    Object.freeze({
      id: 'workshop_front_page',
      category: 'ugc_spotlight',
      title: 'Front-Page Player Cases in The Chronicle',
      summary: 'Pin the highest-rated Community Mystery Workshop case to the front page of The Omertà Chronicle.',
      effectLabel: 'Highlights top player-authored noir cases in the daily paper.',
    }),
    Object.freeze({
      id: 'caper_double_draft',
      category: 'caper_mode',
      title: 'High-Wire Daily Caper Bonus Stop',
      summary: 'Authorize high-stakes double-or-nothing final stops on Sunday Daily Caper seeds.',
      effectLabel: 'Enables Sunday high-wire final stop variants across all seeded runs.',
    }),
  ]),
});

// ── CHARACTER STAT PERKS (Muscle / Cunning / Speed matter across every system) ──
export interface StatPerks {
  muscle: number;
  cunning: number;
  speed: number;
  // Muscle (Enforcer)
  convoyGuardBonus: number;
  meltAmmoMult: number;
  frontDefenseBonus: number;
  boxingCoachMult: number;
  brawlBtkBonus: number;
  // Cunning (Mastermind)
  scrutinyCutMult: number;
  marketFeeCutMult: number;
  portStealthBonus: number;
  workshopDiscountMult: number;
  stableCraftMult: number;
  // Speed (Wheelman)
  convoyTimeMult: number;
  portTimeMult: number;
  streetRaceMult: number;
  heatDecayBonus: number;
  dealHeatCutMult: number;
}

const STAT_PERK_BASE = 10;
const statSat = (val: number, half: number, cap: number): number => {
  const over = Math.max(0, Number(val || 0) - STAT_PERK_BASE);
  if (over <= 0) return 0;
  return cap * (over / (over + half));
};
const round4 = (n: number): number => Math.round(n * 10000) / 10000;

export function statPerksOf(rawMuscle: DomainValue, rawCunning: DomainValue, rawSpeed: DomainValue): StatPerks {
  const muscle = Math.max(0, Math.floor(Number(rawMuscle || 0)));
  const cunning = Math.max(0, Math.floor(Number(rawCunning || 0)));
  const speed = Math.max(0, Math.floor(Number(rawSpeed || 0)));

  const convoyGuardBonus = Math.round(statSat(muscle, 45, 12));
  const meltAmmoMult = round4(1 + statSat(muscle, 45, 0.20));
  const frontDefenseBonus = Math.round(statSat(muscle, 45, 12));
  const boxingCoachMult = round4(1 + statSat(muscle, 45, 0.12));
  const brawlBtkBonus = round4(statSat(muscle, 45, 0.10));

  const scrutinyCutMult = round4(1 - statSat(cunning, 45, 0.18));
  const marketFeeCutMult = round4(1 - statSat(cunning, 45, 0.20));
  const portStealthBonus = round4(statSat(cunning, 45, 0.12));
  const workshopDiscountMult = round4(1 - statSat(cunning, 45, 0.15));
  const stableCraftMult = round4(1 + statSat(cunning, 45, 0.12));

  const convoyTimeMult = round4(1 - statSat(speed, 45, 0.25));
  const portTimeMult = round4(1 - statSat(speed, 45, 0.25));
  const streetRaceMult = round4(1 + statSat(speed, 45, 0.12));
  const heatDecayBonus = round4(statSat(speed, 45, 0.20));
  const dealHeatCutMult = round4(1 - statSat(speed, 45, 0.18));

  return {
    muscle,
    cunning,
    speed,
    convoyGuardBonus,
    meltAmmoMult,
    frontDefenseBonus,
    boxingCoachMult,
    brawlBtkBonus,
    scrutinyCutMult,
    marketFeeCutMult,
    portStealthBonus,
    workshopDiscountMult,
    stableCraftMult,
    convoyTimeMult,
    portTimeMult,
    streetRaceMult,
    heatDecayBonus,
    dealHeatCutMult,
  };
}

// ═══════════ UNIFIED 27-SKILL RUNESCAPE GRID: UNLOCKS, CROSS-TRAINING, SEALS, DIARIES & TRIADS ═══════════

export interface MasteryUnlockDef {
  readonly lvl: number;
  readonly id: string;
  readonly name: string;
  readonly desc: string;
}

export const MASTERY_UNLOCKS: Readonly<Record<string, readonly MasteryUnlockDef[]>> = Object.freeze({
  larceny: [
    { lvl: 10, id: 'larceny_10', name: 'Quick Bail',      desc: '-5% jail stint duration on busted street jobs.' },
    { lvl: 20, id: 'larceny_20', name: 'Clean Fingers',   desc: '+4% crime success odds on L15+ jobs.' },
    { lvl: 30, id: 'larceny_30', name: 'Trail Eye',       desc: '-15% jail stint & higher Clue Casket discovery odds.' },
    { lvl: 40, id: 'larceny_40', name: 'Cold Alley',      desc: '-10% street crime heat buildup.' },
    { lvl: 50, id: 'larceny_50', name: 'Phantom Seal',    desc: 'Unlocks daily Skill Seal active: instant jail release.' },
  ],
  wetwork: [
    { lvl: 10, id: 'wetwork_10', name: 'Tight Trail',     desc: '-5% hit search clock duration.' },
    { lvl: 20, id: 'wetwork_20', name: 'Steady Sight',    desc: '+5% duel & hit precision edge.' },
    { lvl: 30, id: 'wetwork_30', name: 'Cold Blood',      desc: '-15% hit search clock duration.' },
    { lvl: 40, id: 'wetwork_40', name: 'Brass Discipline', desc: '-10% ammo burn on lethal ops.' },
    { lvl: 50, id: 'wetwork_50', name: 'Reaper Seal',     desc: 'Unlocks daily Skill Seal active: +30 energy & clear shoot cooldown.' },
  ],
  chemistry: [
    { lvl: 10, id: 'chemistry_10', name: 'Clean Burn',     desc: '-5% kitchen batch cook time.' },
    { lvl: 20, id: 'chemistry_20', name: 'Tonic Brewer',   desc: 'Unlocks POST /v1/workshop/tonic to brew Reserve Tonics from stash.' },
    { lvl: 30, id: 'chemistry_30', name: 'Pure Cut',       desc: '+0.08 kitchen batch quality floor on collect.' },
    { lvl: 40, id: 'chemistry_40', name: 'Cold Corner',    desc: '-15% street deal heat gain.' },
    { lvl: 50, id: 'chemistry_50', name: 'Alchemist Seal', desc: 'Unlocks daily Skill Seal active: rush active kitchen batch by 30m.' },
  ],
  wheels: [
    { lvl: 10, id: 'wheels_10', name: 'Garage Tab',       desc: '-5% car tuning cost at the garage.' },
    { lvl: 20, id: 'wheels_20', name: 'Armored Rigging',  desc: '+6 guard defense on convoys you ship.' },
    { lvl: 30, id: 'wheels_30', name: 'Clean Getaway',    desc: '-25% car wear on street races & chases.' },
    { lvl: 40, id: 'wheels_40', name: 'Chop-Shop Master', desc: 'Car salvage yields +1 bonus Salvage Parts & +1 Scrap Steel.' },
    { lvl: 50, id: 'wheels_50', name: 'Wheelman Seal',    desc: 'Unlocks daily Skill Seal active: clear GTA cooldown & repair 25 car dmg.' },
  ],
  seamanship: [
    { lvl: 10, id: 'seamanship_10', name: 'Drydock Credit',  desc: '-5% boat hull & engine refit cost.' },
    { lvl: 20, id: 'seamanship_20', name: 'Storm-Runner',    desc: '+10% contraband hold capacity on port runs.' },
    { lvl: 30, id: 'seamanship_30', name: 'Harbor Dredging', desc: 'Clean port landings dredge conserved Copper Wire (+Hardened Steel on L20+ routes).' },
    { lvl: 40, id: 'seamanship_40', name: 'Boarding Crew',   desc: '+10% sea piracy boarding edge.' },
    { lvl: 50, id: 'seamanship_50', name: 'Captain Seal',    desc: 'Unlocks daily Skill Seal active: trim active boat run ETA by 20m.' },
  ],
  gambling: [
    { lvl: 10, id: 'gambling_10', name: 'House Marker',     desc: '+10% PvE table limit at the den.' },
    { lvl: 20, id: 'gambling_20', name: 'Sharp Eye',        desc: '+5% table comp standing & prestige.' },
    { lvl: 30, id: 'gambling_30', name: 'High Limit',       desc: '+50% PvE table limit at the den.' },
    { lvl: 40, id: 'gambling_40', name: 'Velvet Marker',    desc: 'Deepest PvE limit tier & rakeback priority.' },
    { lvl: 50, id: 'gambling_50', name: 'High-Roller Seal', desc: 'Unlocks daily Skill Seal active: +15 nerve & +15 energy house comp.' },
  ],
  muscle: [
    { lvl: 10, id: 'muscle_10', name: 'Heavy Hand',       desc: '+2% jump, shakedown & takeover power.' },
    { lvl: 20, id: 'muscle_20', name: 'Corner Watch',     desc: '+4 bonus personal front defense.' },
    { lvl: 30, id: 'muscle_30', name: 'Iron Standover',   desc: '+6% jump, shakedown & takeover power.' },
    { lvl: 40, id: 'muscle_40', name: 'Hardened Knuckles', desc: '-15% Doc hospital recovery bill.' },
    { lvl: 50, id: 'muscle_50', name: 'Enforcer Seal',    desc: 'Unlocks daily Skill Seal active: restore +40 health & +20 energy.' },
  ],
  commerce: [
    { lvl: 10, id: 'commerce_10', name: 'Factor Rate',     desc: '-10% Black Market & order book listing fees.' },
    { lvl: 20, id: 'commerce_20', name: 'Deep Desk',       desc: '+1 extra concurrent Material Buy Order slot.' },
    { lvl: 30, id: 'commerce_30', name: 'Dockside Margin', desc: '-20% Black Market listing fees & priority board visibility.' },
    { lvl: 40, id: 'commerce_40', name: 'Syndicate Broker', desc: '-30% Black Market listing fees.' },
    { lvl: 50, id: 'commerce_50', name: 'Merchant Seal',   desc: 'Unlocks daily Skill Seal active: +15 nerve & clear street cooldown.' },
  ],
  scores: [
    { lvl: 10, id: 'scores_10', name: 'Fast Casing',     desc: '-5% solo Score cooldown.' },
    { lvl: 20, id: 'scores_20', name: 'Vault Blueprint', desc: '+3% crew heist success odds.' },
    { lvl: 30, id: 'scores_30', name: 'Clean Exit',      desc: '-15% solo Score cooldown.' },
    { lvl: 40, id: 'scores_40', name: 'Master Plan',     desc: '+5% crew heist success odds.' },
    { lvl: 50, id: 'scores_50', name: 'Mastermind Seal', desc: 'Unlocks daily Skill Seal active: reset solo heist cooldown.' },
  ],
  fists: [
    { lvl: 10, id: 'fists_10', name: 'Cutman Hands',     desc: '-10% fighter post-bout injury time.' },
    { lvl: 20, id: 'fists_20', name: 'Corner Drill',     desc: '+5% boxing exhibition & bout power.' },
    { lvl: 30, id: 'fists_30', name: 'Tonic Cornerman',  desc: 'Reserve Tonics grant +12% conditioning in Boxing (up from +8%).' },
    { lvl: 40, id: 'fists_40', name: 'Iron Corner',      desc: '-30% fighter injury duration.' },
    { lvl: 50, id: 'fists_50', name: 'Champion Seal',    desc: 'Unlocks daily Skill Seal active: clear injury on your top fighter.' },
  ],
  craft: [
    { lvl: 10, id: 'craft_10', name: 'Bench Credit',     desc: '-5% workshop crafting cash costs.' },
    { lvl: 20, id: 'craft_20', name: 'Zero-Waste Bench', desc: '20% chance on salvage crafts to preserve 1x Scrap Steel.' },
    { lvl: 30, id: 'craft_30', name: 'Masterwork Steel', desc: 'Steel Combat Mods grant bonus respect & Masterwork craftsman mark.' },
    { lvl: 40, id: 'craft_40', name: 'Master Forger',    desc: 'Family Foundry steel-to-ammo yields 50 rounds/steel (+25%).' },
    { lvl: 50, id: 'craft_50', name: 'Artisan Seal',     desc: 'Unlocks daily Skill Seal active: salvage 1x Scrap Steel + 1x Salvage Parts.' },
  ],
  empire: [
    { lvl: 10, id: 'empire_10', name: 'Pad Clerk',        desc: '-4% front pad upkeep bills.' },
    { lvl: 20, id: 'empire_20', name: 'Synergy Ledger',   desc: '+5% front collection yield when operating 2+ fronts.' },
    { lvl: 30, id: 'empire_30', name: 'Shell Shield',     desc: '-10% front federal scrutiny growth.' },
    { lvl: 40, id: 'empire_40', name: 'Zoning Leverage',  desc: '-12% front pad upkeep & cheaper upgrades.' },
    { lvl: 50, id: 'empire_50', name: 'Tycoon Seal',      desc: 'Unlocks daily Skill Seal active: shave 10 scrutiny off all owned fronts.' },
  ],
  syndicate: [
    { lvl: 10, id: 'syndicate_10', name: 'Quartermaster',   desc: '-5% family war-op & sovereignty fortify treasury costs.' },
    { lvl: 20, id: 'syndicate_20', name: 'Political Pull',  desc: '+15% megaproject contribution credit.' },
    { lvl: 30, id: 'syndicate_30', name: 'War Logistics',   desc: '-10% family war-op & fortify treasury costs.' },
    { lvl: 40, id: 'syndicate_40', name: 'Iron Directorate', desc: '-15% family war-op & fortify treasury costs (stacks with Locker).' },
    { lvl: 50, id: 'syndicate_50', name: 'Consigliere Seal', desc: 'Unlocks daily Skill Seal active: shave 10 heat & restore +15 energy.' },
  ],
  espionage: [
    { lvl: 10, id: 'espionage_10', name: 'Broker Contact',  desc: '+10% Info Broker secret sale payouts.' },
    { lvl: 20, id: 'espionage_20', name: 'Inside Dossier',  desc: '+5% crew heist success odds when you participate.' },
    { lvl: 30, id: 'espionage_30', name: 'Deep Wire',       desc: '+20% Info Broker payouts & sharper RICO intel.' },
    { lvl: 40, id: 'espionage_40', name: 'Clean Books',     desc: '-12% front scrutiny accrual & -15% hostile takeover fees.' },
    { lvl: 50, id: 'espionage_50', name: 'Shadow Seal',     desc: 'Unlocks daily Skill Seal active: shave 15 heat & 100 RICO exposure.' },
  ],
  stables: [
    { lvl: 10, id: 'stables_10', name: 'Feed Credit',      desc: '-6% stable training & conditioning fees.' },
    { lvl: 20, id: 'stables_20', name: 'Paddock Form',     desc: '+5% thoroughbred form score in circuit meets.' },
    { lvl: 30, id: 'stables_30', name: 'Tonic Conditioning', desc: 'Reserve Tonics grant +12% conditioning in Stable meets (up from +8%).' },
    { lvl: 40, id: 'stables_40', name: 'Bloodline Care',   desc: '-18% stable fees & faster recovery.' },
    { lvl: 50, id: 'stables_50', name: 'Turfmaster Seal',  desc: 'Unlocks daily Skill Seal active: clear injury on your top thoroughbred.' },
  ],
  hospitality: [
    { lvl: 10, id: 'hospitality_10', name: 'Velvet Pour',     desc: '+6% speakeasy patronage prestige.' },
    { lvl: 20, id: 'hospitality_20', name: 'Cellar Master',   desc: '+5 bonus cellar units on stock & 2x Reserve Tonic yield when brewing.' },
    { lvl: 30, id: 'hospitality_30', name: 'House Corner VIP', desc: 'Your stocked Speakeasy grants +10% House Corner sport bonus (up from +8%).' },
    { lvl: 40, id: 'hospitality_40', name: 'Grand Host',      desc: '+18% speakeasy patronage prestige.' },
    { lvl: 50, id: 'hospitality_50', name: 'Host Seal',       desc: 'Unlocks daily Skill Seal active: +15 Speakeasy cellar units & +15 energy.' },
  ],
});

export const DISCIPLINE_TRICKLE_OF: Readonly<Record<string, string>> = Object.freeze({
  larceny: 'composure',
  craft: 'composure',
  empire: 'composure',
  wetwork: 'marksmanship',
  fists: 'marksmanship',
  muscle: 'conditioning',
  wheels: 'handling',
  stables: 'handling',
  seamanship: 'vigilance',
  commerce: 'vigilance',
  chemistry: 'poise',
  espionage: 'poise',
  gambling: 'presence',
  hospitality: 'presence',
  syndicate: 'presence',
  scores: 'stamina',
});

export const DISCIPLINE_TRICKLE_XP = 2;

export interface SkillSealDef {
  readonly trackId: string;
  readonly name: string;
  readonly activeLabel: string;
  readonly activeDesc: string;
}

export const SKILL_SEALS: Readonly<Record<string, SkillSealDef>> = Object.freeze({
  larceny:     { trackId: 'larceny',     name: 'Phantom Seal',     activeLabel: 'Slip the Cuffs',    activeDesc: 'Instant release from county jail (1/day).' },
  wetwork:     { trackId: 'wetwork',     name: 'Reaper Seal',      activeLabel: 'Cold Reload',       activeDesc: '+30 energy & clear shoot cooldown (1/day).' },
  chemistry:   { trackId: 'chemistry',   name: 'Alchemist Seal',   activeLabel: 'Flash Distill',     activeDesc: 'Trim active Kitchen batch timer by 30 minutes (1/day).' },
  wheels:      { trackId: 'wheels',      name: 'Wheelman Seal',    activeLabel: 'Pit Stop',          activeDesc: 'Clear GTA cooldown & repair 25 dmg on your worst car (1/day).' },
  seamanship:  { trackId: 'seamanship',  name: 'Captain Seal',     activeLabel: 'Tailwind',          activeDesc: 'Trim active boat run ETA by 20 minutes (1/day).' },
  gambling:    { trackId: 'gambling',    name: 'High-Roller Seal', activeLabel: 'House Comp',        activeDesc: '+15 nerve & +15 energy house comp (1/day).' },
  muscle:      { trackId: 'muscle',      name: 'Enforcer Seal',    activeLabel: 'Iron Second Wind',  activeDesc: 'Restore +40 health & +20 energy (1/day).' },
  commerce:    { trackId: 'commerce',    name: 'Merchant Seal',    activeLabel: 'Express Desk',      activeDesc: '+15 nerve & clear street action cooldown (1/day).' },
  scores:      { trackId: 'scores',      name: 'Mastermind Seal',  activeLabel: 'Fresh Blueprint',   activeDesc: 'Reset solo heist cooldown immediately (1/day).' },
  fists:       { trackId: 'fists',       name: 'Champion Seal',    activeLabel: 'Ringside Cutman',   activeDesc: 'Clear injury on your first injured boxer (1/day).' },
  craft:       { trackId: 'craft',       name: 'Artisan Seal',     activeLabel: 'Master Reclaim',    activeDesc: 'Reclaim 1x Scrap Steel + 1x Salvage Parts from bench stock (1/day).' },
  empire:      { trackId: 'empire',      name: 'Tycoon Seal',      activeLabel: 'Clean Audit',       activeDesc: 'Shave 10 scrutiny off every owned front (1/day).' },
  syndicate:   { trackId: 'syndicate',   name: 'Consigliere Seal', activeLabel: 'Back-Channel',      activeDesc: 'Shave 10 heat & restore +15 energy (1/day).' },
  espionage:   { trackId: 'espionage',   name: 'Shadow Seal',      activeLabel: 'Burn the Wire',     activeDesc: 'Shave 15 heat & 100 RICO exposure (1/day).' },
  stables:     { trackId: 'stables',     name: 'Turfmaster Seal',  activeLabel: 'Paddock Vet',       activeDesc: 'Clear injury on your first injured racer (1/day).' },
  hospitality: { trackId: 'hospitality', name: 'Host Seal',        activeLabel: 'Private Reserve',   activeDesc: 'Stock +15 units into your Speakeasy cellar & +15 energy (1/day).' },
});

export type DiaryTierId = 'easy' | 'medium' | 'hard' | 'elite';

export interface DiaryTierDef {
  readonly tier: DiaryTierId;
  readonly label: string;
  readonly prestige: number;
  readonly req: {
    readonly stats?: Readonly<Partial<Record<'muscle' | 'cunning' | 'speed', number>>>;
    readonly trades?: Readonly<Partial<Record<string, number>>>;
    readonly disciplines?: Readonly<Partial<Record<string, number>>>;
  };
  readonly perkSummary: string;
}

export interface DistrictDiaryDef {
  readonly district: string;
  readonly name: string;
  readonly perkKey: 'docksPortMult' | 'foundryCraftMult' | 'neonPatronageMult' | 'canalHeatMult' | 'brickDefenseAdd' | 'cathedralUpkeepMult';
  readonly tiers: readonly DiaryTierDef[];
}

export const DISTRICT_DIARIES: readonly DistrictDiaryDef[] = Object.freeze([
  {
    district: 'docks',
    name: 'Harbor Diary',
    perkKey: 'docksPortMult',
    tiers: [
      { tier: 'easy',   label: 'Easy',   prestige: 5,  req: { trades: { seamanship: 5, commerce: 5 }, stats: { speed: 15 } }, perkSummary: '-2% port time & -2% coast guard risk' },
      { tier: 'medium', label: 'Medium', prestige: 12, req: { trades: { seamanship: 15, commerce: 15 }, disciplines: { vigilance: 5 }, stats: { speed: 30 } }, perkSummary: '-4% port time & -4% coast guard risk' },
      { tier: 'hard',   label: 'Hard',   prestige: 25, req: { trades: { seamanship: 30, commerce: 25 }, disciplines: { vigilance: 12 }, stats: { speed: 55 } }, perkSummary: '-7% port time & -7% coast guard risk' },
      { tier: 'elite',  label: 'Elite',  prestige: 50, req: { trades: { seamanship: 45, commerce: 40 }, disciplines: { vigilance: 20 }, stats: { speed: 80 } }, perkSummary: '-10% port time & -10% coast guard risk' },
    ],
  },
  {
    district: 'foundry',
    name: 'Ironworks Diary',
    perkKey: 'foundryCraftMult',
    tiers: [
      { tier: 'easy',   label: 'Easy',   prestige: 5,  req: { trades: { craft: 5, wheels: 5 }, stats: { cunning: 15 } }, perkSummary: '-3% workshop crafting cash cost' },
      { tier: 'medium', label: 'Medium', prestige: 12, req: { trades: { craft: 15, wheels: 15 }, disciplines: { composure: 5 }, stats: { cunning: 30 } }, perkSummary: '-6% workshop crafting cash cost' },
      { tier: 'hard',   label: 'Hard',   prestige: 25, req: { trades: { craft: 30, wheels: 25 }, disciplines: { composure: 12 }, stats: { cunning: 55 } }, perkSummary: '-10% workshop crafting cash cost' },
      { tier: 'elite',  label: 'Elite',  prestige: 50, req: { trades: { craft: 45, wheels: 40 }, disciplines: { composure: 20 }, stats: { cunning: 80 } }, perkSummary: '-14% workshop crafting cash cost' },
    ],
  },
  {
    district: 'neon',
    name: 'Neon Mile Diary',
    perkKey: 'neonPatronageMult',
    tiers: [
      { tier: 'easy',   label: 'Easy',   prestige: 5,  req: { trades: { hospitality: 5, gambling: 5 }, stats: { cunning: 15 } }, perkSummary: '+3% nightlife patronage prestige' },
      { tier: 'medium', label: 'Medium', prestige: 12, req: { trades: { hospitality: 15, gambling: 15 }, disciplines: { presence: 5 }, stats: { cunning: 30 } }, perkSummary: '+6% nightlife patronage prestige' },
      { tier: 'hard',   label: 'Hard',   prestige: 25, req: { trades: { hospitality: 30, gambling: 25 }, disciplines: { presence: 12 }, stats: { cunning: 55 } }, perkSummary: '+10% nightlife patronage prestige' },
      { tier: 'elite',  label: 'Elite',  prestige: 50, req: { trades: { hospitality: 45, gambling: 40 }, disciplines: { presence: 20 }, stats: { cunning: 80 } }, perkSummary: '+15% nightlife patronage prestige' },
    ],
  },
  {
    district: 'canal',
    name: 'Canal Strip Diary',
    perkKey: 'canalHeatMult',
    tiers: [
      { tier: 'easy',   label: 'Easy',   prestige: 5,  req: { trades: { chemistry: 5, larceny: 5 }, stats: { speed: 15 } }, perkSummary: '-3% street deal & crime heat gain' },
      { tier: 'medium', label: 'Medium', prestige: 12, req: { trades: { chemistry: 15, larceny: 15 }, disciplines: { poise: 5 }, stats: { speed: 30 } }, perkSummary: '-6% street deal & crime heat gain' },
      { tier: 'hard',   label: 'Hard',   prestige: 25, req: { trades: { chemistry: 30, larceny: 25 }, disciplines: { poise: 12 }, stats: { speed: 55 } }, perkSummary: '-10% street deal & crime heat gain' },
      { tier: 'elite',  label: 'Elite',  prestige: 50, req: { trades: { chemistry: 45, larceny: 40 }, disciplines: { poise: 20 }, stats: { speed: 80 } }, perkSummary: '-14% street deal & crime heat gain' },
    ],
  },
  {
    district: 'brick',
    name: 'Brickyard Diary',
    perkKey: 'brickDefenseAdd',
    tiers: [
      { tier: 'easy',   label: 'Easy',   prestige: 5,  req: { trades: { muscle: 5, fists: 5 }, stats: { muscle: 15 } }, perkSummary: '+2 front defense & -4% Doc bill' },
      { tier: 'medium', label: 'Medium', prestige: 12, req: { trades: { muscle: 15, fists: 15 }, disciplines: { conditioning: 5 }, stats: { muscle: 30 } }, perkSummary: '+4 front defense & -8% Doc bill' },
      { tier: 'hard',   label: 'Hard',   prestige: 25, req: { trades: { muscle: 30, fists: 25 }, disciplines: { conditioning: 12 }, stats: { muscle: 55 } }, perkSummary: '+7 front defense & -12% Doc bill' },
      { tier: 'elite',  label: 'Elite',  prestige: 50, req: { trades: { muscle: 45, fists: 40 }, disciplines: { conditioning: 20 }, stats: { muscle: 80 } }, perkSummary: '+10 front defense & -16% Doc bill' },
    ],
  },
  {
    district: 'cathedral',
    name: 'Cathedral Hill Diary',
    perkKey: 'cathedralUpkeepMult',
    tiers: [
      { tier: 'easy',   label: 'Easy',   prestige: 5,  req: { trades: { syndicate: 5, empire: 5 }, stats: { cunning: 15 } }, perkSummary: '-3% front pad upkeep bills' },
      { tier: 'medium', label: 'Medium', prestige: 12, req: { trades: { syndicate: 15, empire: 15, espionage: 10 }, disciplines: { stamina: 5 }, stats: { cunning: 30 } }, perkSummary: '-6% front pad upkeep bills' },
      { tier: 'hard',   label: 'Hard',   prestige: 25, req: { trades: { syndicate: 30, empire: 25, espionage: 20 }, disciplines: { stamina: 12 }, stats: { cunning: 55 } }, perkSummary: '-10% front pad upkeep bills' },
      { tier: 'elite',  label: 'Elite',  prestige: 50, req: { trades: { syndicate: 45, empire: 40, espionage: 35 }, disciplines: { stamina: 20 }, stats: { cunning: 80 } }, perkSummary: '-14% front pad upkeep bills' },
    ],
  },
]);

export interface DiaryPerks {
  docksPortMult: number;
  foundryCraftMult: number;
  neonPatronageMult: number;
  canalHeatMult: number;
  brickDefenseAdd: number;
  brickHealMult: number;
  cathedralUpkeepMult: number;
  completedCount: number;
}

const TIER_RANK: Record<string, number> = { easy: 1, medium: 2, hard: 3, elite: 4 };

export function diaryPerksOf(diaries: ReadonlyArray<{ district?: string; tier?: string }> | null | undefined): DiaryPerks {
  const best: Record<string, number> = {};
  const list = Array.isArray(diaries) ? diaries : [];
  for (const d of list) {
    const dist = String(d?.district || '');
    const r = TIER_RANK[String(d?.tier || '')] || 0;
    if (dist && r > (best[dist] || 0)) best[dist] = r;
  }
  const docksR = best.docks || 0;
  const foundryR = best.foundry || 0;
  const neonR = best.neon || 0;
  const canalR = best.canal || 0;
  const brickR = best.brick || 0;
  const cathR = best.cathedral || 0;
  return {
    docksPortMult: [1, 0.98, 0.96, 0.93, 0.90][docksR] ?? 1,
    foundryCraftMult: [1, 0.97, 0.94, 0.90, 0.86][foundryR] ?? 1,
    neonPatronageMult: [1, 1.03, 1.06, 1.10, 1.15][neonR] ?? 1,
    canalHeatMult: [1, 0.97, 0.94, 0.90, 0.86][canalR] ?? 1,
    brickDefenseAdd: [0, 2, 4, 7, 10][brickR] ?? 0,
    brickHealMult: [1, 0.96, 0.92, 0.88, 0.84][brickR] ?? 1,
    cathedralUpkeepMult: [1, 0.97, 0.94, 0.90, 0.86][cathR] ?? 1,
    completedCount: list.length,
  };
}

export interface TriadSynergyDef {
  readonly id: string;
  readonly name: string;
  readonly stat: 'muscle' | 'cunning' | 'speed';
  readonly statMin: number;
  readonly trade: string;
  readonly tradeMin: number;
  readonly discipline?: string;
  readonly disciplineMin?: number;
  readonly secondTrade?: string;
  readonly secondTradeMin?: number;
  readonly summary: string;
}

export const TRIAD_SYNERGIES: readonly TriadSynergyDef[] = Object.freeze([
  { id: 'swiss_watchmaker', name: 'Swiss Watchmaker', stat: 'cunning', statMin: 50, trade: 'craft', tradeMin: 20, discipline: 'composure', disciplineMin: 10, summary: '+15% craft material-save chance & -10% workshop cash.' },
  { id: 'unbreakable_boss', name: 'Unbreakable Boss', stat: 'muscle',  statMin: 50, trade: 'muscle', tradeMin: 20, discipline: 'conditioning', disciplineMin: 10, summary: '+6 front defense & -10% hospital recovery cost.' },
  { id: 'apex_wheelman',    name: 'Apex Wheelman',    stat: 'speed',   statMin: 50, trade: 'wheels', tradeMin: 20, discipline: 'handling', disciplineMin: 10, summary: '+6% street race power & -10% convoy travel time.' },
  { id: 'iron_smuggler',    name: 'Iron Smuggler',    stat: 'cunning', statMin: 50, trade: 'seamanship', tradeMin: 20, discipline: 'vigilance', disciplineMin: 10, summary: '+6% port stealth & +4 convoy guard defense.' },
  { id: 'velvet_alchemist', name: 'Velvet Alchemist', stat: 'cunning', statMin: 50, trade: 'chemistry', tradeMin: 20, secondTrade: 'hospitality', secondTradeMin: 15, summary: '+0.06 batch quality & +5 Speakeasy cellar units on stock.' },
  { id: 'ghost_operator',   name: 'Ghost Operator',   stat: 'speed',   statMin: 50, trade: 'espionage', tradeMin: 20, discipline: 'poise', disciplineMin: 10, summary: '-10% deal heat & +4% crew heist success odds.' },
]);

export function masteryLevelOf(owned: { mastery?: Record<string, number> } | null | undefined, trackId: string): number {
  return masteryLvlOf(Number(owned?.mastery?.[trackId] || 0));
}

export function hasMasteryUnlock(owned: { mastery?: Record<string, number> } | null | undefined, trackId: string, reqLvl: number): boolean {
  return masteryLevelOf(owned, trackId) >= reqLvl;
}

export function tradeUnlocksOf(trackId: string, lvl: number) {
  const list = MASTERY_UNLOCKS[trackId] || [];
  return list.map((u) => ({ ...u, unlocked: lvl >= u.lvl }));
}

export function activeTriadSynergiesOf(
  stats: { muscle?: number; cunning?: number; speed?: number } | null | undefined,
  owned: { mastery?: Record<string, number>; disciplines?: Record<string, number> } | null | undefined,
): TriadSynergyDef[] {
  const m = Number(stats?.muscle || 0);
  const c = Number(stats?.cunning || 0);
  const s = Number(stats?.speed || 0);
  const statVal = (k: 'muscle' | 'cunning' | 'speed') => (k === 'muscle' ? m : k === 'cunning' ? c : s);
  const out: TriadSynergyDef[] = [];
  for (const t of TRIAD_SYNERGIES) {
    if (statVal(t.stat) < t.statMin) continue;
    if (masteryLevelOf(owned, t.trade) < t.tradeMin) continue;
    if (t.discipline && disciplineLvlOf(Number(owned?.disciplines?.[t.discipline] || 0)) < Number(t.disciplineMin || 1)) continue;
    if (t.secondTrade && masteryLevelOf(owned, t.secondTrade) < Number(t.secondTradeMin || 1)) continue;
    out.push(t);
  }
  return out;
}

export function hasTriadSynergy(
  stats: { muscle?: number; cunning?: number; speed?: number } | null | undefined,
  owned: { mastery?: Record<string, number>; disciplines?: Record<string, number> } | null | undefined,
  id: string,
): boolean {
  return activeTriadSynergiesOf(stats, owned).some((t) => t.id === id);
}

export function maxCoatOf(totalLevel: number): { tier: 'none' | 'iron' | 'silver' | 'gold' | 'don'; name: string | null; xpMult: number; nextAt: number | null } {
  if (totalLevel >= 950) return { tier: 'don',    name: 'Max Coat (Don)',    xpMult: 1.05, nextAt: null };
  if (totalLevel >= 750) return { tier: 'gold',   name: 'Gold Skill Coat',   xpMult: 1.03, nextAt: 950 };
  if (totalLevel >= 500) return { tier: 'silver', name: 'Silver Skill Coat', xpMult: 1.02, nextAt: 750 };
  if (totalLevel >= 250) return { tier: 'iron',   name: 'Iron Skill Coat',   xpMult: 1.01, nextAt: 500 };
  return { tier: 'none', name: null, xpMult: 1, nextAt: 250 };
}

export function skillGridSummary(
  stats: { muscle?: number; cunning?: number; speed?: number },
  owned: {
    mastery?: Record<string, number>;
    disciplines?: Record<string, number>;
    diaries?: ReadonlyArray<{ district: string; tier: string; claimedAt?: string | null }>;
    seals?: Record<string, { usedDay: number; equipped: boolean }>;
  } | null | undefined,
) {
  const trades = (MASTERY.TRACKS as Array<{ id: string; name: string; stat: string; desc: string }>).map((t) => {
    const xp = Number(owned?.mastery?.[t.id] || 0);
    const lvl = masteryLvlOf(xp);
    const capped = lvl >= MASTERY.MAX_LVL;
    const at = lvl > 1 ? masteryXpFor(lvl) : 0;
    const next = capped ? null : masteryXpFor(lvl + 1);
    const pct = capped ? 100 : Math.max(0, Math.min(100, Math.round(((xp - at) / Math.max(1, Number(next) - at)) * 100)));
    const unlocks = tradeUnlocksOf(t.id, lvl);
    const nextUnlock = unlocks.find((u) => !u.unlocked) || null;
    const sealRow = owned?.seals?.[t.id] || null;
    return {
      id: t.id,
      kind: 'trade' as const,
      name: t.name,
      stat: t.stat,
      lvl,
      max: Number(MASTERY.MAX_LVL),
      xp,
      pct,
      unlocks,
      nextUnlock,
      sealUnlocked: lvl >= MASTERY.MAX_LVL || Boolean(sealRow),
      sealEquipped: Boolean(sealRow?.equipped),
    };
  });
  const disciplines = (REGIMEN.DISCIPLINES as Array<{ id: string; name: string; desc: string }>).map((d) => {
    const xp = Number(owned?.disciplines?.[d.id] || 0);
    const lvl = disciplineLvlOf(xp);
    const cap = Number(REGIMEN.CAP);
    const prevAt = Number(REGIMEN.XP_DIVISOR) * (lvl - 1) * (lvl - 1);
    const nextAt = Number(REGIMEN.XP_DIVISOR) * lvl * lvl;
    const pct = lvl >= cap ? 100 : Math.max(0, Math.min(100, Math.round(((xp - prevAt) / Math.max(1, nextAt - prevAt)) * 100)));
    return { id: d.id, kind: 'discipline' as const, name: d.name, desc: d.desc, lvl, max: cap, xp, pct };
  });
  const totalTradesLvl = trades.reduce((a, b) => a + b.lvl, 0);
  const totalDiscLvl = disciplines.reduce((a, b) => a + b.lvl, 0);
  const totalLevel = totalTradesLvl + totalDiscLvl;
  const maxTotalLevel = MASTERY.TRACKS.length * Number(MASTERY.MAX_LVL) + REGIMEN.DISCIPLINES.length * Number(REGIMEN.CAP);
  const m = Math.max(0, Math.floor(Number(stats?.muscle || 0)));
  const c = Math.max(0, Math.floor(Number(stats?.cunning || 0)));
  const s = Math.max(0, Math.floor(Number(stats?.speed || 0)));
  const combatRating = Math.round(
    (m * 0.55 + c * 0.25 + s * 0.20)
    + masteryLevelOf(owned, 'wetwork') * 0.6
    + masteryLevelOf(owned, 'muscle') * 0.6
    + masteryLevelOf(owned, 'fists') * 0.4
    + disciplineLvlOf(Number(owned?.disciplines?.marksmanship || 0)) * 0.5
    + disciplineLvlOf(Number(owned?.disciplines?.conditioning || 0)) * 0.4,
  );
  const maxCoat = maxCoatOf(totalLevel);
  const diaryPerks = diaryPerksOf(owned?.diaries);
  const triadSynergies = activeTriadSynergiesOf({ muscle: m, cunning: c, speed: s }, owned);
  const sealsMap = owned?.seals || {};
  const sealsUnlocked = Object.keys(sealsMap).length;
  const equippedSealId = Object.entries(sealsMap).find(([, v]) => v?.equipped)?.[0] || null;
  const equippedSeal = equippedSealId && SKILL_SEALS[equippedSealId]
    ? { ...SKILL_SEALS[equippedSealId], usedDay: Number(sealsMap[equippedSealId]?.usedDay || 0) }
    : null;
  return {
    totalLevel,
    maxTotalLevel,
    combatRating,
    skillRating: totalLevel,
    maxCoat,
    equippedSeal,
    sealsUnlocked,
    diariesCompleted: diaryPerks.completedCount,
    diariesTotal: DISTRICT_DIARIES.length * 4,
    diaryPerks,
    triadSynergies: triadSynergies.map((t) => ({ id: t.id, name: t.name, summary: t.summary })),
    core: [
      { id: 'muscle',  kind: 'core' as const, name: 'Muscle',  lvl: m },
      { id: 'cunning', kind: 'core' as const, name: 'Cunning', lvl: c },
      { id: 'speed',   kind: 'core' as const, name: 'Speed',   lvl: s },
    ],
    trades,
    disciplines,
  };
}

// ══════════ WAVE 10 — MID & LATE-GAME RETENTION HOOKS & PROGRESSIVE CASH SINKS ══════════

export const RACKET_OVERHEAD = Object.freeze({
  MIN_LVL: 25,
  FREE_PER_HR: 50_000,
  TIER2_PER_HR: 200_000,
  TIER3_PER_HR: 500_000,
  RATE_1: 0.15,
  RATE_2: 0.25,
  RATE_3: 0.35,
});

export function racketOverheadOf(grossIncome: DomainValue, hourlyRate: DomainValue, lvl: DomainValue): number {
  const gross = Math.max(0, Math.floor(Number(grossIncome || 0)));
  const hr = Math.max(0, Number(hourlyRate || 0));
  if (gross <= 0 || Number(lvl || 1) < RACKET_OVERHEAD.MIN_LVL || hr <= RACKET_OVERHEAD.FREE_PER_HR) return 0;
  let skimPerHr = 0;
  if (hr > RACKET_OVERHEAD.FREE_PER_HR) {
    const b1 = Math.min(hr, RACKET_OVERHEAD.TIER2_PER_HR) - RACKET_OVERHEAD.FREE_PER_HR;
    skimPerHr += b1 * RACKET_OVERHEAD.RATE_1;
  }
  if (hr > RACKET_OVERHEAD.TIER2_PER_HR) {
    const b2 = Math.min(hr, RACKET_OVERHEAD.TIER3_PER_HR) - RACKET_OVERHEAD.TIER2_PER_HR;
    skimPerHr += b2 * RACKET_OVERHEAD.RATE_2;
  }
  if (hr > RACKET_OVERHEAD.TIER3_PER_HR) {
    skimPerHr += (hr - RACKET_OVERHEAD.TIER3_PER_HR) * RACKET_OVERHEAD.RATE_3;
  }
  const effRate = Math.min(RACKET_OVERHEAD.RATE_3, skimPerHr / hr);
  return Math.max(0, Math.min(gross, Math.floor(gross * effRate)));
}

export const BANK_VAULT_FEE = Object.freeze({
  ABOVE: 25_000_000,
  DAILY_BPS: 25, // 0.25%/day on idle bank balance strictly above $25M
});

export function bankVaultFeeOf(bankBefore: DomainValue, elapsedMs: DomainValue, bankInterest: DomainValue = 0): number {
  const b0 = Number(bankBefore || 0);
  const interest = Math.max(0, Number(bankInterest || 0));
  const dt = Math.max(0, Math.min(Number(elapsedMs || 0), CONSTANTS.OFFLINE_CAP_MS));
  const above = BANK_VAULT_FEE.ABOVE;
  const k = (BANK_VAULT_FEE.DAILY_BPS / 10000) / 86400000;
  if (dt <= 0 || k <= 0) return 0;
  const b1 = b0 + interest;
  if (b1 <= above) return 0;
  const alpha = interest / dt;
  // Exact closed-form continuous solution to dE/dt = alpha - k*E on E = bank - ABOVE (100% partition-invariant).
  if (b0 >= above) {
    const e0 = b0 - above;
    const expKt = Math.exp(-k * dt);
    const eEnd = e0 * expKt + (alpha / k) * (1 - expKt);
    return Math.max(0, (e0 + interest) - eEnd);
  }
  const tAbove = dt * (b1 - above) / interest;
  const expKt = Math.exp(-k * tAbove);
  const eEnd = (alpha / k) * (1 - expKt);
  return Math.max(0, (b1 - above) - eEnd);
}

export const LAW_WEALTH_SCRUTINY = Object.freeze({
  MIN_LVL: 50,
  HIGH_CRIME_MIN_LVL: 50,
  TIERS: Object.freeze([
    Object.freeze({ minWealth: 50_000_000, perMin: 0.90 }),
    Object.freeze({ minWealth: 10_000_000, perMin: 0.40 }),
    Object.freeze({ minWealth: 1_000_000,  perMin: 0.16 }),
  ]),
});

export function wealthScrutinyRateOf(lvl: DomainValue, liquidWealth: DomainValue): number {
  if (Number(lvl || 1) < LAW_WEALTH_SCRUTINY.MIN_LVL) return 0;
  const w = Math.max(0, Number(liquidWealth || 0));
  for (const tier of LAW_WEALTH_SCRUTINY.TIERS) {
    if (w >= tier.minWealth) return tier.perMin;
  }
  return 0;
}

export const TURF_PAYROLL = Object.freeze({
  MIN_DISTRICTS: 2,
  BASE_PER_DIST_SQ: 35_000,
  DECAY_PCT: 0.15,
  FLOOR_GARRISON: 10_000,
  CONTEST_TRIGGER_GARRISON: 15_000,
  CONTEST_MS: 24 * 3600 * 1000,
  CARTEL_CHIP_PCT: 0.05,
});

export function turfPayrollDueOf(districtsHeld: DomainValue, charterId: DomainValue = null): number {
  const n = Math.max(0, Math.floor(Number(districtsHeld || 0)));
  if (n < TURF_PAYROLL.MIN_DISTRICTS) return 0;
  const base = TURF_PAYROLL.BASE_PER_DIST_SQ * n * n;
  const mult = String(charterId || '') === 'syndicate' ? FAMILY_CHARTER_FX.EDGE : 1;
  return Math.round(base * mult);
}

export const COMMISSION_STIPEND = Object.freeze({
  MIN_CASH: 100_000,
  MAX_CASH: 2_000_000,
  STEP_CASH: 500_000,
  MAX_WEIGHT_BONUS: 3,
});

export const FAMILY_CHARTER_CASH_REFOUND = 500_000;

ESTATE.GALA_CASH_PER_TIER = 500_000;
ESTATE.GALA_CREW_BUFF_HOURS = 24;

export const HOT_LOOT_OVERCHARGE = Object.freeze({
  MAX_ROLLS: 6,
  EXTEND_HOURS: 48,
  BASE_CASH: Object.freeze({
    common: 15_000,
    uncommon: 35_000,
    rare: 90_000,
    epic: 220_000,
    immortal: 500_000,
  } as Record<string, number>),
});

export function hotLootTemperCostOf(tierId: DomainValue, currentRolls: DomainValue = 0): number {
  const base = HOT_LOOT_OVERCHARGE.BASE_CASH[String(tierId || 'common')] || HOT_LOOT_OVERCHARGE.BASE_CASH.common;
  const rolls = Math.max(0, Math.min(HOT_LOOT_OVERCHARGE.MAX_ROLLS, Math.floor(Number(currentRolls || 0))));
  return Math.round(base * Math.pow(2, rolls));
}

export const LOADOUT_INSURANCE = Object.freeze({
  MIN_CASH: 25_000,
  MAX_CASH: 2_500_000,
  WEALTH_BPS: 100, // 1% of liquid wealth
  HOURS: 24,
});

export function loadoutInsuranceCostOf(liquidWealth: DomainValue): number {
  const raw = Math.floor(Math.max(0, Number(liquidWealth || 0)) * (LOADOUT_INSURANCE.WEALTH_BPS / 10000));
  return Math.max(LOADOUT_INSURANCE.MIN_CASH, Math.min(LOADOUT_INSURANCE.MAX_CASH, raw));
}

export const DAILY_MARQUEE_SCHEDULE = Object.freeze([
  Object.freeze({ dow: 0, id: 'megaproject_push', title: 'Monument Sunday',      tab: 'city',      endpoint: '/v1/megaproject',    blurb: 'Citywide monument bricks & family treasury concrete push.' }),
  Object.freeze({ dow: 1, id: 'grand_prix',       title: 'Midnight Grand Prix',  tab: 'races',     endpoint: '/v1/races',          blurb: 'High-stakes street racing & garage tune-ups across the avenues.' }),
  Object.freeze({ dow: 2, id: 'fight_night',      title: 'Palace Fight Night',   tab: 'boxing',    endpoint: '/v1/boxing',         blurb: 'Main-event prize bouts, title defenses, and ringside side-books.' }),
  Object.freeze({ dow: 3, id: 'poker_tourney',    title: 'Neon High-Roller Felt',tab: 'den',       endpoint: '/v1/casino',         blurb: 'Scheduled tournament buy-ins and velvet-rope ring poker tables.' }),
  Object.freeze({ dow: 4, id: 'cartel_blitz',     title: 'Cartel Bounty Blitz',  tab: 'world',     endpoint: '/v1/world',          blurb: 'Coordinated raids against Zappa, Moreau, and Volkov strongholds.' }),
  Object.freeze({ dow: 5, id: 'turf_siege',       title: 'Friday Turf Siege',    tab: 'family',    endpoint: '/v1/districts',      blurb: 'Sealed district claims, coalition raids, and citadel fortification.' }),
  Object.freeze({ dow: 6, id: 'black_ledger',     title: 'Black-Ledger Auction', tab: 'market',    endpoint: '/v1/auction/cash',   blurb: '72-hour cash-only high-roller prestige & charter auction block.' }),
]);

export function marqueeOfDay(day: DomainValue = dayOf()) {
  const idx = ((Math.floor(Number(day) || 0) % 7) + 7) % 7;
  return DAILY_MARQUEE_SCHEDULE[idx] || DAILY_MARQUEE_SCHEDULE[0];
}

export const WEEKLY_OPS_CIRCUIT = Object.freeze([
  Object.freeze({ id: 'cartel_bounties',  title: 'Cartel Bounties',         metric: 'Cartel raid damage & bounty hits',    tab: 'world',  blurb: 'Chip cartel garrisons and close underworld bounties for permanent Bloodline trophies.' }),
  Object.freeze({ id: 'contraband_run',   title: 'Contraband Freight',      metric: 'Goods & convoy freight volume',       tab: 'market', blurb: 'Move district arbitrage spreads, convoys, and B2B supply drops.' }),
  Object.freeze({ id: 'crew_heists',      title: 'Crew Heist Score',        metric: 'High-tier scores & co-op heists',     tab: 'streets',blurb: 'Pull Lv35+ jobs, co-op heists, and Daily Caper ghosts.' }),
  Object.freeze({ id: 'civic_concrete',   title: 'Turf & Monument Bricks',  metric: 'Megaproject bricks & family tribute', tab: 'city',   blurb: 'Sink liquid cash into the city monument, turf defense, and Commission standing.' }),
]);

export function weeklyOpsThemeOf(week: DomainValue = weekOf()) {
  const idx = ((Math.floor(Number(week) || 0) % WEEKLY_OPS_CIRCUIT.length) + WEEKLY_OPS_CIRCUIT.length) % WEEKLY_OPS_CIRCUIT.length;
  return WEEKLY_OPS_CIRCUIT[idx] || WEEKLY_OPS_CIRCUIT[0];
}

export const CASH_AUCTION = Object.freeze({
  CYCLE_HOURS: 72,
  MIN_RAISE_BPS: 1000, // +10% raise
  PERK_DAYS: 7,
  CATALOG: Object.freeze([
    Object.freeze({
      perkId: 'district_tax_charter',
      title: '7-Day District Tax Charter (+5% Skim)',
      blurb: 'Grants +5% bonus respect & crime take citywide for 7 days. Winning cash bid burns 100%.',
      minBid: 1_500_000,
    }),
    Object.freeze({
      perkId: 'armored_convoy_permit',
      title: '7-Day Armored Convoy Permit',
      blurb: 'Doubles convoy ambush evasion & trims freight travel clocks for 7 days. Winning cash bid burns 100%.',
      minBid: 1_250_000,
    }),
    Object.freeze({
      perkId: 'immortal_relic_crate',
      title: 'Black-Ledger Relic Drop',
      blurb: 'Awards a guaranteed Epic+ Hot Loot drop (+Immortal roll for humans) and +50 Bloodline prestige on settlement.',
      minBid: 2_000_000,
    }),
    Object.freeze({
      perkId: 'city_hall_proclamation',
      title: 'City Hall Proclamation Rights',
      blurb: 'Etches your name on the City Blotter headline and grants +10% prestige & +15% Hot Loot luck for 7 days.',
      minBid: 1_000_000,
    }),
  ]),
});

export function cashAuctionCycleOf(nowMs = Date.now()): number {
  return Math.floor(nowMs / (CASH_AUCTION.CYCLE_HOURS * 3600 * 1000));
}

export function cashAuctionLotOf(cycleId: DomainValue = cashAuctionCycleOf()) {
  const c = Math.max(0, Math.floor(Number(cycleId) || 0));
  const spec = CASH_AUCTION.CATALOG[c % CASH_AUCTION.CATALOG.length];
  const closesAtMs = (c + 1) * CASH_AUCTION.CYCLE_HOURS * 3600 * 1000;
  return {
    lotId: `cash:${c}:${spec.perkId}`,
    cycleId: c,
    perkId: spec.perkId,
    title: spec.title,
    blurb: spec.blurb,
    minBid: spec.minBid,
    closesAt: new Date(closesAtMs),
  };
}

// ══════════ WAVE 11 — VAULT FATIGUE, WEALTH-BAND ALLOCATOR & NON-LETHAL TURF SKIRMISHES ══════════

export const VAULT_FATIGUE = Object.freeze({
  MIN_LVL: 80,
  WINDOW_MS: 4 * 3600 * 1000,
  STEPS: Object.freeze([1, 0.75, 0.50, 0.30]),
});

export function vaultFatigueMultOf(recentHits: DomainValue): number {
  const n = Math.max(0, Math.floor(Number(recentHits || 0)));
  return VAULT_FATIGUE.STEPS[Math.min(n, VAULT_FATIGUE.STEPS.length - 1)] ?? 0.30;
}

// Wave 12 — Smooth continuous rolling 4h fatigue across ALL Tier-3+ high-tier crimes (Lv 50+),
// closing the Lv 76 `customs` arbitrage cliff while preserving Lv 1–49 progression untouched.
export const HIGH_TIER_FATIGUE = Object.freeze({
  MIN_LVL: 50,
  WINDOW_MS: 4 * 3600 * 1000,
  MID_STEPS: Object.freeze([1, 0.85, 0.65, 0.45, 0.35]),
  GLOBAL_FREE_HITS: 6,
  FLOOR: 0.25,
});

export function crimeFatigueMultOf(crimeLvl: DomainValue, perCrimeHits: DomainValue, totalHighTierHits: DomainValue = 0): number {
  const lvl = Number(crimeLvl || 0);
  if (lvl < HIGH_TIER_FATIGUE.MIN_LVL) return 1;
  const perN = Math.max(0, Math.floor(Number(perCrimeHits || 0)));
  const perMult = lvl >= VAULT_FATIGUE.MIN_LVL
    ? vaultFatigueMultOf(perN)
    : (HIGH_TIER_FATIGUE.MID_STEPS[Math.min(perN, HIGH_TIER_FATIGUE.MID_STEPS.length - 1)] ?? 0.35);
  const totN = Math.max(perN, Math.floor(Number(totalHighTierHits || 0)));
  let globalMult = 1;
  if (totN >= HIGH_TIER_FATIGUE.GLOBAL_FREE_HITS + 8) globalMult = 0.35;
  else if (totN >= HIGH_TIER_FATIGUE.GLOBAL_FREE_HITS + 4) globalMult = 0.55;
  else if (totN >= HIGH_TIER_FATIGUE.GLOBAL_FREE_HITS) globalMult = 0.75;
  return Math.max(HIGH_TIER_FATIGUE.FLOOR, Math.round(perMult * globalMult * 1000) / 1000);
}

export function wealthSinkUtility(liquidWealth: DomainValue, cost: DomainValue, priorityWeight = 1): number {
  const w = Math.max(0, Number(liquidWealth || 0));
  const c = Math.max(0, Number(cost || 0));
  const p = Math.max(0.1, Number(priorityWeight || 1));
  if (w < 2_000_000) return Math.round(Math.min(50_000, c * 0.10) * p);
  const surplusFactor = Math.min(4.5, Math.log10(w / 1_000_000) * 1.85);
  const base = Math.max(25_000, Math.min(240_000, c * 0.22 + 35_000));
  return Math.round(base * surplusFactor * p);
}

export const TURF_SKIRMISH = Object.freeze({
  MIN_LVL: 20,
  ENERGY: 15,
  AMMO: 10,
  CD_MS: 30 * 60 * 1000,
  HOSP_S: 600,
  GARRISON_CHIP_BPS: 400,
  GARRISON_CHIP_MIN: 500,
  GARRISON_CHIP_MAX: 3_000,
  CONTEST_TRIGGER_GARRISON: 25_000,
  MOMENTUM_GAIN: 8,
  BOUNTY_MIN: 5_000,
  BOUNTY_MAX: 25_000,
  RESPECT_WIN: 60,
  RESPECT_DEF: 25,
  DEF_FORTIFY: 500,
});

// Wave 12 — Dynamic non-lethal Jump steal cap for high-level marks (preserves signed M3.JUMP_STEAL_CAP
// $25k floor below Lv 50 while giving Lv 50+ non-lethal hits real economic teeth up to $250k).
export function jumpStealCapOf(victimLvl: DomainValue): number {
  const lvl = Math.max(1, Math.floor(Number(victimLvl || 1)));
  if (lvl >= 100) return 250_000;
  if (lvl >= 75) return 150_000;
  if (lvl >= 50) return 75_000;
  return M3.JUMP_STEAL_CAP;
}

export const HEIST_MERC_WAIT_MS = 60_000;
export const FLASHPOINT_MERC_FEE = 25_000;

// Wave 13 — Lv 125 Combat/Scaling Soft-Cap & Legend Rank + Centurion Elder Buffs
export const EFFECTIVE_LEVEL_CAP = 125;
export const ELDER_CENTURION_MIN_LVL = 100;
export const ELDER_CENTURION_HEIR_LVL = 15;
export const ELDER_CENTURION_PRESTIGE_BONUS = 25;

export function effectiveLevelOf(respect: DomainValue): number {
  return Math.min(EFFECTIVE_LEVEL_CAP, levelOf(Number(respect || 0)));
}

export function legendRankOf(respect: DomainValue): number {
  return Math.max(0, levelOf(Number(respect || 0)) - EFFECTIVE_LEVEL_CAP);
}

// Wave 13 — Consumable Workshop Tactical Conflict Kits (cash + contraband + Swiss Steel sinks).
export interface TacticalKitDef {
  readonly id: string;
  readonly name: string;
  readonly minLvl: number;
  readonly cash: number;
  readonly cb: number;
  readonly steel: number;
  readonly maxStack: number;
  readonly effect: string;
  readonly desc: string;
}

export const TACTICAL_KITS: readonly TacticalKitDef[] = Object.freeze([
  Object.freeze({
    id: 'kit_breach_charge',
    name: 'Shaped Breach Charge',
    minLvl: 20,
    cash: 45_000,
    cb: 4,
    steel: 1,
    maxStack: 5,
    effect: '+35% Turf Skirmish garrison chip (auto-consumed on winning skirmish)',
    desc: 'Packed C4 and Swiss-milled blasting caps. Tears holes through fortified district barricades.',
  }),
  Object.freeze({
    id: 'kit_wire_scrambler',
    name: 'Federal Wire Scrambler',
    minLvl: 25,
    cash: 65_000,
    cb: 5,
    steel: 1,
    maxStack: 5,
    effect: 'Instantly cuts −25 Heat and −350 Federal Scrutiny (use from inventory)',
    desc: 'Loops precinct tape decks and scrambles wiretap relays before the DA pulls a warrant.',
  }),
  Object.freeze({
    id: 'kit_bribe_dossier',
    name: 'Inside Bribe Dossier',
    minLvl: 35,
    cash: 90_000,
    cb: 6,
    steel: 2,
    maxStack: 5,
    effect: '+10% Crew Heist success odds (auto-consumed when leader executes a score)',
    desc: 'Guard shift logs, vault codes, and one paid-off patrol sergeant.',
  }),
]);

export const tacticalKitOf = (id: DomainValue): TacticalKitDef | null =>
  TACTICAL_KITS.find((k) => k.id === String(id || '')) || null;




