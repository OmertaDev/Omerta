import type { AccountPersistentRecord, CharacterRecord, DomainRow, DomainValue, OwnedState, PoolClientLike, Queryable } from './types.ts';
// THE AGENT TURN — one compact, personalized observation for an autonomous player. Agent reads share
import crypto from 'node:crypto';
import { ASSETS, BANK_VAULT_FEE, BLACK_MARKET, BOXING, BUSINESSES, CHARTERS, CLUES, COMBAT_MODS, COMMISSION, COMMISSION_ORDINANCES, COMMISSION_STIPEND, CONSTANTS, CONSUMABLES, CONVOY, CORNER, CRIMES, DISTRICTS, DISTRICT_DIARIES, DRUGS, DUELS, DYNASTY_CROWN, ESTATE, FAVOR, FLASHPOINT, GUNS, HEIST_ASYNC_TTL_MS, HEIST_PLAN_TTL_MS, HIGH_TIER_FATIGUE, HOT_LOOT_CONFIG, HOT_LOOT_UPGRADE, KITCHENS, LAW, LOAN, M3, M4, MISSIONS, OPERATIONS, PACING, PASS, PEN, PORT, PRIME_TIME, RACES, RACKETS, RACKET_EMPIRE, ROAD_TO_30_MILESTONES, SKILLS, SOV, SPEAKEASY, STABLE, TERRITORY_RACKETS, TERRITORY_TYPES, TURF_SKIRMISH, UNDERWORLD, VAULT_FATIGUE, VESTS, WORLD, bankVaultFeeOf, boatOf, bribeCostOf, carOf, cityEventOf, cityHourOf, clueTierOf, crimeFatigueMultOf, dayOf, disciplineLvlOf, drugOf, dynastyCrownCost, effHold, effSpeed, estateTierOf, flashpointOf, goodPriceOf, goodMinLevelOf, gunObjOf, heistJobOf, hotDropDistrictOf, hotLootItemOf, hotLootSlotsOf, hotLootTierOf, hotLootUpgradeCostOf, houseAgentSqlCondition, kitchenOf, ladderFx, levelOf, loanOwed, loadoutInsuranceCostOf, makingsPriceOf, masteryLvlOf, nerveRegenRateOf, npcOf, opSlotsOf, passActive, passClaimMs, racketUpgradeCost, rankIdxOf, rapStageOf, retainerActive, skillOf, territoryTierOf, tradeRankIdx, vaultFatigueMultOf, wealthSinkUtility, weekOf, worldNpcOf, jailed, inHole, hospitalized, safeHoused, coolLeft, priceBlock } from './rules.ts';
import { cashAuctionBoard } from './auction.ts';
import { activeOrdinance, seatedGangs } from './commission.ts';
import { pactActive } from './diplomacy.ts';
import { carChoiceQuote } from './car-choices.ts';
import { effectiveStat, healCostOf, npcMult, npcTier, view } from './game.ts';
import { opportunityBoard } from './opportunities.ts';
import { GOODS_MARKET } from './goodsmarket.ts';
import { goodsBuyQuote, goodsSellQuote } from './goodsquote.ts';
import { chainConfig } from './chain.ts';
import { FRONT_WORKSHOP_PRODUCTS, STOCKABLE_GOODS, STOCK_LOT_UNITS, businessesOf, upkeepPerHr } from './business.ts';
import { empireOverextensionOf, territoryOf } from './territory.ts';
import { convoyBoard } from './convoy.ts';
import { loanBoard } from './loans.ts';
import { WG_TRADEABLE_MATERIALS, marketBoard, wgMaterialMarketBoard } from './market.ts';
import { crewBoard } from './crew.ts';
import { marriedPartnerAccount } from './dynasty.ts';
import { staffWagesOf } from './estate.ts';
import { getDaily, missionReadiness, onboardBoard } from './growth.ts';
import { careerBoard, extraSignals } from './career.ts';
import { bookBoard } from './book.ts';
import { exploreBoard } from './explore.ts';
import { crimeRequiresMinigame } from './crime-minigame.ts';
import { REQUIRED_PUZZLE_MISSIONS } from './task-puzzle-jobs.ts';
import { CONCESSION_MIN_RAISE, MUNICIPAL_CONCESSIONS, capoDirectivesBoard, manhuntBoard, ricoBoard, tacticalBridgesOf } from './syndicate.ts';
import { getHotLootBoard, getHotLootMarket, hotLootMaterialUpgradeCostOf } from './hotloot.ts';
import { inventoryBoard, isSteelMaterialTemplate } from './items.ts';
import { referendumBoard } from './referendum.ts';
import { WAR_ACTIONS } from './social/gangs.ts';
import { hustleBoard } from './hustle.ts';
import { statusNow as primeTimeStatusNow } from './primetime.ts';
import { duelBoard } from './duels.ts';
import { favorBoard } from './favors.ts';
import { cornerBoard } from './corner.ts';
import { speakeasyOwnedOf } from './speakeasy.ts';
import { cluePuzzleOf, publicCluePuzzle } from './clue-puzzles.ts';
import { DURABLE_TOOL_SPECS, cityEncountersBoard, loadMysteryProjection, recipeCatalogView } from './worldgraph.ts';
import { FLASHPOINT_COOP_NERVE, FLASHPOINT_ROLES } from './flashpoints.ts';

const RANKING = Object.freeze({
  method: 'cash_equivalent', cashUnit: 'dollars', respectCashValue: 25,
  liabilityProtectionWeight: 1.25, refreshAfterEveryAction: true,
});
const POLICY = Object.freeze({
  cashReserve: 1000, minArbitrageProfit: 25, allowPvP: false, allowBorrowing: false,
});
const POLICY_ARCHETYPES: DomainValue = Object.freeze({
  conservative_earner: POLICY,
  syndicate_banker: Object.freeze({
    cashReserve: 2500, minArbitrageProfit: 25, allowPvP: false, allowCollectionBounty: true, allowBorrowing: false, archetype: 'syndicate_banker',
  }),
  quartermaster_smuggler: Object.freeze({
    cashReserve: 500, minArbitrageProfit: 15, allowPvP: false, allowBorrowing: false, archetype: 'quartermaster_smuggler',
  }),
  capo_recruiter: Object.freeze({
    cashReserve: 1000, minArbitrageProfit: 25, allowPvP: false, allowBorrowing: false, archetype: 'capo_recruiter',
  }),
  bounty_hunter: Object.freeze({
    cashReserve: 2500, minArbitrageProfit: 25, allowPvP: true, allowBorrowing: false, archetype: 'bounty_hunter', pvpMode: 'consensual_duels_and_bounties',
  }),
});
function policyOf(acct: AccountPersistentRecord) {
  const name = acct?.agent_policy || 'conservative_earner';
  return POLICY_ARCHETYPES[name] || POLICY;
}

const witproActive = (ch: CharacterRecord) => Boolean(ch.witpro_until && new Date(ch.witpro_until).getTime() > Date.now());

const rounded = (value: DomainValue) => Math.round(Number(value) * 100) / 100;

function valuation({ cash = 0, treasury = 0, inventory = 0, liability = 0,
  respect = 0, confidence = 1, basis }: DomainValue) {
  const expectedCash = rounded(cash);
  const expectedTreasury = rounded(treasury);
  const expectedInventory = rounded(inventory);
  const expectedLiability = rounded(liability);
  const expectedRespect = rounded(respect);
  return {
    score: rounded(expectedCash + expectedTreasury + expectedInventory
      + expectedLiability * RANKING.liabilityProtectionWeight
      + expectedRespect * RANKING.respectCashValue),
    ev: { cash: expectedCash, treasury: expectedTreasury, inventory: expectedInventory,
      liability: expectedLiability, respect: expectedRespect, confidence, basis },
  };
}

function valued(action: DomainValue, estimate: DomainValue) {
  return { ...action, ...valuation(estimate) };
}

function rankActions(actions: DomainValue) {
  return actions.sort((a: DomainValue, b: DomainValue) => b.score - a.score || a.id.localeCompare(b.id))
    .map((action: DomainValue, index: DomainValue) => ({ ...action, rank: index + 1 }));
}

function rankPlans(plans: DomainValue) {
  return plans.sort((a: DomainValue, b: DomainValue) => b.score - a.score || a.id.localeCompare(b.id))
    .map((plan: DomainValue, index: DomainValue) => ({ ...plan, rank: index + 1 }));
}

function extractionRailConfigured() {
  try { chainConfig(); }
  catch { return false; }
  return /^(?:0x)?[0-9a-f]{64}$/i.test(process.env.VOUCHER_SIGNER_PK || '');
}

function extractionState(acct: AccountPersistentRecord) {
  const wallet = acct.wallet_address || null;
  const minted = !!acct.minted;
  const railLive = extractionRailConfigured();
  const stage = !wallet ? 'wallet_required' : !minted ? 'character_mint_required' : !railLive ? 'rail_dormant' : 'ready';
  return { stage, wallet, minted, canExtract: stage === 'ready' };
}

const CITY_BOARD_CACHE_TTL_MS = 5_000;
const cityBoardCacheByPool = new WeakMap<object, Map<string, { exp: number; val: unknown }>>();

export function invalidateCityBoardCache(pool?: object | null, key?: string) {
  if (!pool) return;
  const map = cityBoardCacheByPool.get(pool);
  if (!map) return;
  if (key) map.delete(key);
  else map.clear();
}

async function cachedCityRead<T>(db: Queryable, key: string, loader: () => Promise<T>, fresh = false): Promise<T> {
  const isPool = typeof (db as DomainValue)?.connect === 'function'
    && typeof (db as DomainValue)?.release !== 'function';
  if (!isPool || process.env.NODE_ENV !== 'production') return loader();
  let map = cityBoardCacheByPool.get(db as object);
  if (!map) {
    map = new Map();
    cityBoardCacheByPool.set(db as object, map);
  }
  const now = Date.now();
  if (!fresh) {
    const hit = map.get(key);
    if (hit && hit.exp > now) return hit.val as T;
  }
  const val = await loader();
  map.set(key, { exp: now + CITY_BOARD_CACHE_TTL_MS, val });
  return val;
}

function crimeDescriptor(crime: DomainValue, { executable, blockedBy, approach = 'standard', hotDropHere = false, pity = 0, heatExposure = 0, fatigueMult = 1 }: DomainValue = {}) {
  const mode = M3.CRIME_APPROACHES[approach] || M3.CRIME_APPROACHES.standard;
  const success = Math.min(0.95, Math.max(0.05, Number(crime.base) * Number(mode.successMult || 1)));
  const cashMult = Number(mode.payMult || 1) * (approach === 'loud' ? Number(M3.CRIME_LOUD_CASH_PREMIUM ?? 1) : 1) * Math.max(0.1, Number(fatigueMult || 1));
  const repMult = Number(mode.repMult || 1);
  const baseJail = crime.jail > 0 ? Math.max(crime.jail, PACING.CRIME_JAIL_FLOOR_S) : 0;
  const needsLock = crimeRequiresMinigame(crime);
  const midCash = ((crime.cash[0] + crime.cash[1]) / 2) * cashMult;
  const loudHotBonus = approach === 'loud'
    ? (pity >= HOT_LOOT_CONFIG.PITY_MAX - 1 ? 650 : hotDropHere ? 320 : 120) * success
    : 0;
  const quietLiabilityCredit = approach === 'quiet' && heatExposure >= 60 ? 180 : 0;
  const loudHeatPenalty = approach === 'loud' && heatExposure >= 75 ? -350 : 0;
  return valued({
    id: `crime:${crime.id}:${approach}`, kind: 'crime', label: approach === 'standard' ? crime.name : `${crime.name} (${approach})`,
    method: 'POST', path: `/v1/crimes/${crime.id}`, body: { approach }, executable,
    ...(needsLock ? {
      minigame: { required: true, challengePath: `/v1/crimes/${crime.id}/challenge?approach=${approach}`,
        kind: 'signal-lock', note: 'Fetch and play the challenge, then include {token,moves} as minigame when executing this high-tier action. Three mistakes fail the job.' },
    } : {}),
    cost: { nerve: crime.nerve },
    reward: { cash: { min: Math.round(crime.cash[0] * cashMult), max: Math.round(crime.cash[1] * cashMult) }, respect: Math.round(crime.respect * repMult * 10) / 10 },
    risk: { approach, baseSuccessPct: Math.round(success * 1000) / 10, baseJailSeconds: baseJail, jailMinutes: baseJail / 60 },
    ...(blockedBy ? { blockedBy } : {}),
  }, {
    cash: midCash * success + loudHotBonus,
    respect: crime.respect * repMult * success,
    liability: quietLiabilityCredit + loudHeatPenalty,
    confidence: 0.6,
    basis: approach === 'loud'
      ? 'Loud approach midpoint reward plus Hot Drop / Tip-Off pity expected drop value, penalized near RICO indictment.'
      : approach === 'quiet'
        ? 'Quiet approach midpoint reward with heat/indictment exposure protection.'
        : 'Published base success rate times midpoint reward; excludes personalized stats and jail cost.',
  });
}

function crimePlan(
  ch: CharacterRecord,
  owned: OwnedState,
  directives: DomainRow | null = null,
  bleedingUntil: string | null = null,
  vaultHitCounts: Record<string, number> = {},
) {
  const lvl = levelOf(Number(ch.respect));
  const unlocked = CRIMES.filter((c: DomainValue) => c.lvl <= lvl);
  if (!unlocked.length) return { executable: [], blocked: [] };
  if (bleedingUntil || jailed(ch) || hospitalized(ch) || safeHoused(ch) || witproActive(ch)) {
    const earliest = unlocked.sort((a: DomainValue, b: DomainValue) => a.nerve - b.nerve)[0];
    const blockedBy: DomainValue[] = [];
    if (bleedingUntil) blockedBy.push({ code: 'bleeding', availableAt: bleedingUntil });
    if (jailed(ch)) blockedBy.push({ code: 'jailed', availableAt: new Date(ch.jail_until).toISOString() });
    if (hospitalized(ch)) blockedBy.push({ code: 'hosp', availableAt: new Date(ch.hosp_until).toISOString() });
    if (safeHoused(ch)) blockedBy.push({ code: 'safe', availableAt: new Date(ch.safe_until).toISOString() });
    if (witproActive(ch)) blockedBy.push({ code: 'witpro', availableAt: new Date(ch.witpro_until).toISOString() });
    return { executable: [], blocked: [crimeDescriptor(earliest, { executable: false, blockedBy })] };
  }
  let totalHighTierHits = 0;
  for (const [cid, cnt] of Object.entries(vaultHitCounts || {})) {
    const def = CRIMES.find((x: DomainValue) => String(x.id) === cid);
    if (def && Number(def.lvl || 0) >= HIGH_TIER_FATIGUE.MIN_LVL) totalHighTierHits += Math.max(0, Number(cnt || 0));
  }
  const fatigueFor = (c: DomainValue) => (Number(c.lvl || 0) >= HIGH_TIER_FATIGUE.MIN_LVL
    ? crimeFatigueMultOf(c.lvl, vaultHitCounts[String(c.id)] || 0, totalHighTierHits)
    : 1);
  const eligible = unlocked.filter((c: DomainValue) => c.nerve <= Number(ch.nerve));
  const best = eligible.sort((a: DomainValue, b: DomainValue) =>
    (((b.cash[0] + b.cash[1]) / 2) * b.base * fatigueFor(b)) - (((a.cash[0] + a.cash[1]) / 2) * a.base * fatigueFor(a)))[0];
  const streetBlocked = coolLeft(ch.street_action_at) > 0
    ? [{ code: 'street_cooldown', availableAt: new Date(ch.street_action_at).toISOString() }] : [];
  if (best) {
    const isExec = !streetBlocked.length;
    const heatExp = Math.max(Number(ch.heat_exposure || 0), Number(ch.heat || 0));
    const hotDrop = hotDropDistrictOf();
    const hotDropHere = Boolean(hotDrop && ch.loc === hotDrop.districtId);
    const pity = Number(owned?.tactical?.hotLootPity || 0);
    const bestFatigue = fatigueFor(best);
    const list: DomainValue[] = [
      crimeDescriptor(best, { executable: isExec, approach: 'standard', fatigueMult: bestFatigue, ...(streetBlocked.length ? { blockedBy: streetBlocked } : {}) }),
    ];
    if (isExec) {
      if (heatExp >= 60 || rapStageOf(ch.heat_exposure, null) === 'investigation') {
        list.push(crimeDescriptor(best, { executable: true, approach: 'quiet', heatExposure: heatExp, fatigueMult: bestFatigue }));
      }
      if (lvl >= 2 && (hotDropHere || pity >= HOT_LOOT_CONFIG.PITY_MAX - 1 || directives?.priorityLoop === 'hotloot')) {
        list.push(crimeDescriptor(best, { executable: true, approach: 'loud', hotDropHere, pity, heatExposure: heatExp, fatigueMult: bestFatigue }));
      }
    }
    return {
      executable: list.filter((x) => x.executable),
      blocked: list.filter((x) => !x.executable),
    };
  }
  const earliest = unlocked.sort((a: DomainValue, b: DomainValue) => a.nerve - b.nerve)[0];
  const nerveRate = nerveRegenRateOf(levelOf(Number(ch.respect)));
  const regenPerMinute = nerveRate * ((owned.held || []).includes('cathedral') ? 1 + PACING.CATHEDRAL_NERVE_BONUS : 1);
  const waitMs = Math.ceil(Math.max(0, earliest.nerve - Number(ch.nerve)) / regenPerMinute * 60000);
  return {
    executable: [],
    blocked: [crimeDescriptor(earliest, { executable: false,
      blockedBy: [...streetBlocked, { code: 'nerve', current: Number(ch.nerve), required: earliest.nerve,
        availableAt: new Date(Date.now() + waitMs).toISOString() }] })],
  };
}

function marketActions(ch: CharacterRecord, owned: OwnedState, opportunities: DomainValue) {
  if (jailed(ch)) return [];
  return opportunities.filter((o: DomainValue) => o.type === 'order'
      && o.posterId !== ch.id && o.district === ch.loc && Number(owned.cargo?.[o.good] || 0) > 0)
    .map((o: DomainValue) => {
      const qty = Math.min(Number(o.wanted), Number(owned.cargo[o.good]));
      const gross = qty * Number(o.unitPrice);
      const net = gross - Math.ceil(gross * BLACK_MARKET.TAKE_BPS / 10000);
      return valued({
        id: `market:fill:${o.listingId}`, kind: 'market_fill', label: `Fill ${o.good} buy order`,
        method: 'POST', path: `/v1/market/${o.listingId}/fill`, body: { qty }, executable: true,
        cost: { goods: { [o.good]: qty } }, reward: { cash: { gross, net } }, risk: { level: 'none' },
      }, { cash: net, inventory: -qty * goodPriceOf(o.good, ch.loc), confidence: 1,
        basis: 'Order proceeds after the published market take, less current district value of delivered cargo.' });
    });
}

function arbitragePlans(
  ch: CharacterRecord,
  sheet: DomainValue,
  owned: OwnedState,
  niches: DomainValue,
  policy: DomainValue = POLICY,
  isAgent = false,
  travelFare = CONSTANTS.TRAVEL_COST,
) {
  if (jailed(ch)) return { plans: [], actions: [] };
  const canTravel = !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch);
  const reserve = Number(policy?.cashReserve ?? POLICY.cashReserve);
  const minProfit = Number(policy?.minArbitrageProfit ?? POLICY.minArbitrageProfit);
  const humanReserve = isAgent ? GOODS_MARKET.HUMAN_RESERVE_UNITS : 0;
  const usedCargo = Object.values(owned.cargo || {}).reduce((sum: DomainValue, qty: DomainValue) => sum + Number(qty || 0), 0);
  const capacity = Math.max(0, Number(sheet.cargoCap) - usedCargo);
  const plans: DomainValue[] = [];
  const actions: DomainValue[] = [];
  for (const edge of niches || []) {
    const block = Number.isSafeInteger(Number(edge.priceBlock)) ? Number(edge.priceBlock) : priceBlock();
    const availBuying = Math.max(0, Number(edge.buying || 0) - humanReserve);
    const availStock = Math.max(0, Number(edge.stock || 0) - humanReserve);
    const held = Math.min(Number(owned.cargo?.[edge.good] || 0), availBuying);
    const id = `arbitrage:${edge.good}:${edge.buyIn}:${edge.sellIn}`;
    const buyDepleted = Number.isFinite(Number(edge.buyDepleted))
      ? Math.max(0, Number(edge.buyDepleted))
      : Math.max(0, GOODS_MARKET.STOCK_PER_BLOCK - Number(edge.stock ?? GOODS_MARKET.STOCK_PER_BLOCK));
    const sellDepleted = Number.isFinite(Number(edge.sellDepleted))
      ? Math.max(0, Number(edge.sellDepleted))
      : Math.max(0, GOODS_MARKET.DEMAND_PER_BLOCK - Number(edge.buying ?? GOODS_MARKET.DEMAND_PER_BLOCK));
    if (held > 0) {
      const atSeller = ch.loc === edge.sellIn;
      const travel = atSeller ? 0 : travelFare;
      const sell = goodsSellQuote(edge.good, edge.sellIn, held, owned, ch, block, { depletedUnits: sellDepleted + Math.floor(held / 2) });
      const proceeds = sell.net;
      const estimate = valuation({ cash: proceeds - travel, inventory: -held * goodPriceOf(edge.good, ch.loc), confidence: 0.75,
        basis: 'Expected liquidation proceeds after depth slippage, the 2% sell take, and travel, less current district value of held cargo; acquisition cost is already sunk and unavailable.' });
      const nextActionId = `${id}:${atSeller ? 'sell' : 'travel-sell'}`;
      plans.push({
        id, kind: 'arbitrage', label: `${edge.name}: ${edge.buyIn} to ${edge.sellIn}`,
        ...estimate, quantity: held, buyIn: edge.buyIn, buyPrice: edge.buyPrice,
        sellIn: edge.sellIn, sellPrice: sell.unit,
        status: atSeller ? 'sell' : 'travel_to_sell', nextActionId, refreshAfterStep: true,
        route: [
          { kind: 'travel', district: edge.buyIn }, { kind: 'buy', good: edge.good, quantity: held },
          { kind: 'travel', district: edge.sellIn }, { kind: 'sell', good: edge.good, quantity: held },
        ],
      });
      if (atSeller || (canTravel && Number(ch.cash) >= travelFare && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY)) {
        actions.push(valued({
          id: nextActionId, planId: id, kind: atSeller ? 'arbitrage_sell' : 'arbitrage_travel',
          label: atSeller ? `Sell ${held} ${edge.name}` : `Travel to ${edge.sellIn} to sell ${edge.name}`,
          method: 'POST', path: atSeller ? '/v1/goods/sell' : `/v1/travel/${edge.sellIn}`,
          body: atSeller ? { goodId: edge.good, qty: held } : {}, executable: true,
          cost: atSeller ? { goods: { [edge.good]: held } } : { cash: travelFare, energy: CONSTANTS.TRAVEL_ENERGY },
          reward: { cash: { net: proceeds } }, risk: { level: 'low', priceBlock: 'current' },
        }, estimate.ev));
      }
      continue;
    }
    if (capacity <= 0) continue;
    if (levelOf(Number(ch.respect)) < goodMinLevelOf(edge.good)) continue;
    const preBuyTravel = ch.loc === edge.buyIn ? 0 : travelFare;
    const sellTravel = edge.buyIn === edge.sellIn ? 0 : travelFare;
    const spendable = Number(ch.cash) - reserve - preBuyTravel - sellTravel;
    const buyUnit = goodsBuyQuote(edge.good, edge.buyIn, 1, owned, block, { depletedUnits: buyDepleted }).unit;
    let maxQty = Math.min(capacity, availStock, availBuying, Math.floor(spendable / Math.max(1, buyUnit * 1.02)));
    while (maxQty > 0 && goodsBuyQuote(edge.good, edge.buyIn, maxQty, owned, block, { depletedUnits: buyDepleted + Math.floor(maxQty / 2) }).total > spendable) maxQty--;
    if (maxQty <= 0) continue;
    const evalQty = (q: number) => {
      const b = goodsBuyQuote(edge.good, edge.buyIn, q, owned, block, { depletedUnits: buyDepleted + Math.floor(q / 2) });
      const s = goodsSellQuote(edge.good, edge.sellIn, q, owned, ch, block, { depletedUnits: sellDepleted + Math.floor(q / 2) });
      return { q, buy: b, sell: s, profit: s.net - b.total - preBuyTravel - sellTravel };
    };
    let best = evalQty(maxQty);
    // Depth slippage makes profit(q) concave — size down to the profit-maximizing lot if maxQty overshoots.
    let loQ = 1, hiQ = maxQty;
    while (hiQ - loQ > 3) {
      const m1 = loQ + Math.floor((hiQ - loQ) / 3);
      const m2 = hiQ - Math.floor((hiQ - loQ) / 3);
      const r1 = evalQty(m1);
      const r2 = evalQty(m2);
      if (r1.profit > best.profit) best = r1;
      if (r2.profit > best.profit) best = r2;
      if (r1.profit < r2.profit) loQ = m1 + 1;
      else hiQ = m2 - 1;
    }
    for (let q = loQ; q <= hiQ; q++) {
      const r = evalQty(q);
      if (r.profit > best.profit) best = r;
    }
    const quantity = best.q;
    const { buy, sell, profit } = best;
    const acquisition = buy.total;
    const proceeds = sell.net;
    if (profit < minProfit) continue;
    const estimate = valuation({ cash: profit, confidence: 0.8,
      basis: 'Exact current-block settlement quotes after both 2% takes and required travel, including personal turf, path, city-event, and season modifiers.' });
    const atSupplier = ch.loc === edge.buyIn;
    const nextActionId = `${id}:${atSupplier ? 'buy' : 'travel-buy'}`;
    plans.push({
      id, kind: 'arbitrage', label: `${edge.name}: ${edge.buyIn} to ${edge.sellIn}`,
      ...estimate, quantity, buyIn: edge.buyIn, buyPrice: buy.unit,
      sellIn: edge.sellIn, sellPrice: sell.unit,
      status: atSupplier ? 'buy' : 'travel_to_buy', nextActionId, refreshAfterStep: true,
      route: [
        { kind: 'travel', district: edge.buyIn }, { kind: 'buy', good: edge.good, quantity },
        { kind: 'travel', district: edge.sellIn }, { kind: 'sell', good: edge.good, quantity },
      ],
    });
    if (atSupplier || (canTravel && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY)) {
      actions.push(valued({
        id: nextActionId, planId: id, kind: atSupplier ? 'arbitrage_buy' : 'arbitrage_travel',
        label: atSupplier ? `Buy ${quantity} ${edge.name}` : `Travel to ${edge.buyIn} for ${edge.name}`,
        method: 'POST', path: atSupplier ? '/v1/goods/buy' : `/v1/travel/${edge.buyIn}`,
        body: atSupplier ? { goodId: edge.good, qty: quantity } : {}, executable: true,
        cost: atSupplier ? { cash: acquisition } : { cash: travelFare, energy: CONSTANTS.TRAVEL_ENERGY },
        reward: { planCash: profit }, risk: { level: 'low', priceBlock: 'current' },
      }, estimate.ev));
    }
  }
  return { plans, actions };
}

function kitchenPlans(ch: CharacterRecord, sheet: DomainValue, owned: OwnedState, policy = POLICY) {
  const plans: DomainValue[] = [], actions: DomainValue[] = [], blockedActions: DomainValue[] = [];
  const reserve = Number(policy?.cashReserve || POLICY.cashReserve);
  const cash = Number(ch.cash || 0);
  const batch = sheet.batch;
  const lab = kitchenOf(sheet.lab);
  if (!lab && levelOf(Number(ch.respect)) >= 8 && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch)) {
    const starterLab = KITCHENS[0];
    if (starterLab && !Number(starterLab.omr || 0) && cash - starterLab.cost >= reserve + 2000) {
      actions.push(valued({
        id: 'kitchen:lab:buy', kind: 'empire_growth', label: `Open ${starterLab.name} Kitchen`,
        method: 'POST', path: '/v1/kitchen/lab/upgrade', body: {}, executable: true,
        cost: { cash: starterLab.cost }, reward: { lab: starterLab.id, batchCap: starterLab.cap }, risk: { level: 'low' },
      }, { cash: -starterLab.cost, inventory: starterLab.cost + Math.min(Math.round(starterLab.cost * 0.2), Number(starterLab.cap || 10) * 120), respect: 2.5, confidence: 0.9,
        basis: 'Opens starter Kitchen capacity from surplus cash above reserve with capped payback NPV credit.' }));
    }
  } else if (lab && !batch && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch)) {
    const curIdx = KITCHENS.findIndex((k) => k.id === lab.id);
    const nextLab = curIdx >= 0 ? KITCHENS[curIdx + 1] : null;
    if (nextLab && !Number(nextLab.omr || 0) && cash - nextLab.cost >= reserve + 12000) {
      actions.push(valued({
        id: `kitchen:lab:upgrade:${nextLab.id}`, kind: 'empire_growth', label: `Upgrade Kitchen to ${nextLab.name}`,
        method: 'POST', path: '/v1/kitchen/lab/upgrade', body: {}, executable: true,
        cost: { cash: nextLab.cost }, reward: { lab: nextLab.id, batchCap: nextLab.cap }, risk: { level: 'low' },
      }, { cash: -nextLab.cost, inventory: nextLab.cost + Math.min(Math.round(nextLab.cost * 0.18), Number(nextLab.cap || 20) * 100), respect: 2, confidence: 0.85,
        basis: 'Expands Kitchen batch cap and cuts fire risk from surplus cash above reserve with capped payback NPV credit.' }));
    }
  }
  if (batch && lab) {
    const drug = drugOf(batch.drug);
    const fireChance = Number(lab.fire || 0);
    const inventoryValue = Number(batch.qty) * Number(drug?.base || 0) * (1 - fireChance);
    const id = `kitchen:${batch.drug}:collect`;
    const actionId = `${id}:now`;
    const estimate = valuation({ inventory: inventoryValue, confidence: 0.65,
      basis: 'Batch quantity times published base street value, adjusted for the lab fire chance; final quality and district demand resolve at collection/deal.' });
    if (Number(batch.readySeconds) > 0) {
      const availableAt = new Date(Date.now() + Number(batch.readySeconds) * 1000).toISOString();
      const blocked = valued({
        id: actionId, planId: id, kind: 'kitchen_collect', label: `Collect ${drug?.name || batch.drug} batch`,
        method: 'POST', path: '/v1/kitchen/collect', body: {}, executable: false,
        cost: {}, reward: { inventory: { drug: batch.drug, quantity: Number(batch.qty), estimatedGross: rounded(inventoryValue) } },
        risk: { level: fireChance > 0.05 ? 'medium' : 'low', firePct: rounded(fireChance * 100) },
        blockedBy: [{ code: 'cooking', availableAt }],
      }, estimate.ev);
      plans.push({
        id, kind: 'kitchen', label: `Finish ${drug?.name || batch.drug} batch`, ...estimate,
        status: 'cooking', nextActionId: null, availableAt, refreshAfterStep: true,
        route: [{ kind: 'collect', path: '/v1/kitchen/collect' }, { kind: 'deal', drug: batch.drug }],
      });
      blockedActions.push(blocked);
    } else if (jailed(ch) || witproActive(ch)) {
      const blockedBy: Array<{ code: string; availableAt: string }> = [];
      if (jailed(ch)) blockedBy.push({ code: 'jailed', availableAt: new Date(ch.jail_until).toISOString() });
      if (witproActive(ch)) blockedBy.push({ code: 'witpro', availableAt: new Date(ch.witpro_until).toISOString() });
      const availableAt = blockedBy.map((b) => b.availableAt).sort().at(-1) || null;
      const blocked = valued({
        id: actionId, planId: id, kind: 'kitchen_collect', label: `Collect ${drug?.name || batch.drug} batch`,
        method: 'POST', path: '/v1/kitchen/collect', body: {}, executable: false,
        cost: {}, reward: { inventory: { drug: batch.drug, quantity: Number(batch.qty), estimatedGross: rounded(inventoryValue) } },
        risk: { level: fireChance > 0.05 ? 'medium' : 'low', firePct: rounded(fireChance * 100) },
        blockedBy,
      }, estimate.ev);
      plans.push({
        id, kind: 'kitchen', label: `Finish ${drug?.name || batch.drug} batch`, ...estimate,
        status: 'blocked', nextActionId: null, ...(availableAt ? { availableAt } : {}), refreshAfterStep: true,
        route: [{ kind: 'collect', path: '/v1/kitchen/collect' }, { kind: 'deal', drug: batch.drug }],
      });
      blockedActions.push(blocked);
    } else {
      plans.push({
        id, kind: 'kitchen', label: `Finish ${drug?.name || batch.drug} batch`, ...estimate,
        status: 'collect', nextActionId: actionId, refreshAfterStep: true,
        route: [{ kind: 'collect', path: '/v1/kitchen/collect' }, { kind: 'deal', drug: batch.drug }],
      });
      actions.push(valued({
        id: actionId, planId: id, kind: 'kitchen_collect', label: `Collect ${drug?.name || batch.drug} batch`,
        method: 'POST', path: '/v1/kitchen/collect', body: {}, executable: true,
        cost: {}, reward: { inventory: { drug: batch.drug, quantity: Number(batch.qty), estimatedGross: rounded(inventoryValue) } },
        risk: { level: fireChance > 0.05 ? 'medium' : 'low', firePct: rounded(fireChance * 100) },
      }, estimate.ev));
    }
  } else if (!batch && lab && !jailed(ch) && !safeHoused(ch) && !witproActive(ch)) {
    const crates = Math.floor(Number(ch.cb || 0));
    const maxCookable = crates * Number(M4.BATCH_CRATE_UNITS || 20);
    const mkEntry = Object.entries(owned?.makings || {}).find(([, q]: DomainValue) => Number(q) > 0);
    if (mkEntry && maxCookable > 0) {
      const [drugId, have] = mkEntry;
      const drug = drugOf(drugId);
      const qty = Math.min(Number(have), Number(lab.cap || 10), maxCookable);
      if (drug && qty > 0 && tradeRankIdx(Number(ch.trade_rep || 0)) >= drug.unlock) {
        const neededCrates = Math.ceil(qty / Number(M4.BATCH_CRATE_UNITS || 20));
        const val = qty * Number(drug.base || 0) * (1 - Number(lab.fire || 0));
        actions.push(valued({
          id: `kitchen:${drugId}:cook`, kind: 'kitchen_cook', label: `Cook ${qty} ${drug.name}`,
          method: 'POST', path: '/v1/kitchen/cook', body: { drugId, qty }, executable: true,
          cost: { makings: { [drugId]: qty }, cb: neededCrates }, reward: { inventory: { drug: drugId, quantity: qty, estimatedGross: rounded(val) } },
          risk: { level: 'low', firePct: rounded(Number(lab.fire || 0) * 100) },
        }, { inventory: val * 0.25, confidence: 0.7, basis: 'Starts batch timer using already-purchased makings, contraband crates, and open lab capacity.' }));
      }
    } else if (!mkEntry && crates >= 1 && !hospitalized(ch)) {
      const unlockedDrug = [...DRUGS].filter((d: DomainValue) => tradeRankIdx(Number(ch.trade_rep || 0)) >= d.unlock).at(-1);
      if (unlockedDrug) {
        const unit = Math.round(makingsPriceOf(unlockedDrug.id) * (cityEventOf(dayOf()).mkMult || 1));
        const qty = Math.min(Number(lab.cap || 10), maxCookable);
        const totalCost = unit * qty;
        if (qty >= 1 && totalCost > 0 && cash - totalCost >= reserve + 1500) {
          const estBatchVal = qty * Number(unlockedDrug.base || 0) * (1 - Number(lab.fire || 0));
          if (estBatchVal > totalCost * 1.15) {
            actions.push(valued({
              id: `kitchen:makings:${unlockedDrug.id}`, kind: 'empire_growth', label: `Buy ${qty} ${unlockedDrug.name} makings`,
              method: 'POST', path: `/v1/kitchen/makings/${unlockedDrug.id}`, body: { qty }, executable: true,
              cost: { cash: totalCost }, reward: { makings: { [unlockedDrug.id]: qty } }, risk: { level: 'low' },
            }, { cash: -totalCost, inventory: Math.round(totalCost + (estBatchVal - totalCost) * 0.35), confidence: 0.75,
              basis: 'Purchases raw makings sized to held contraband crates and lab capacity when expected batch value exceeds cost.' }));
          }
        }
      }
    }
  }
  if (!jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch) && Number(ch.nerve) >= 1 && Number(ch.energy) >= (M4.DEAL_ENERGY || 4) && coolLeft(ch.street_action_at) <= 0) {
    const stashItem = (owned?.stash || []).find((s: DomainValue) => Number(s.qty) > 0);
    if (stashItem) {
      const drug = drugOf(stashItem.drug_id);
      const qty = Math.min(Number(stashItem.qty), 10);
      if (drug && qty > 0) {
        const estGross = qty * Number(drug.base || 0) * Math.max(0.5, Number(stashItem.quality || 1));
        actions.push(valued({
          id: `kitchen:${stashItem.drug_id}:deal`, kind: 'kitchen_deal', label: `Move ${qty} ${drug.name} on the corner`,
          method: 'POST', path: '/v1/kitchen/deal', body: { drugId: stashItem.drug_id, qty }, executable: true,
          cost: { nerve: 1, stash: { [stashItem.drug_id]: qty } }, reward: { cash: { estimatedGross: rounded(estGross) } },
          risk: { level: 'medium' },
        }, { cash: estGross * 0.85, inventory: -qty * Number(drug.base || 0) * 0.5, confidence: 0.75,
          basis: 'Moves cooked stash into street cash at quality-weighted base value.' }));
      }
    }
  }
  return { plans, actions, blockedActions };
}

function convoyPlans(ch: CharacterRecord, sheet: DomainValue, owned: OwnedState, board: DomainValue, travelFare = CONSTANTS.TRAVEL_COST) {
  const convoy = board.mine;
  if (jailed(ch) || safeHoused(ch) || witproActive(ch))
    return { plans: [], actions: [], blockedActions: [] };
  if (!convoy) {
    const minUnits = Number(board.minQty ?? CONVOY?.MIN_QTY ?? 5);
    if (levelOf(Number(ch.respect)) >= 12 && !hospitalized(ch)) {
      for (const [goodId, rawQty] of Object.entries(owned.cargo || {})) {
        const qty = Math.floor(Number(rawQty || 0));
        if (qty < minUnits) continue;
        const herePrice = goodPriceOf(goodId, ch.loc);
        const bestDest = DISTRICTS.filter((d: DomainValue) => d.id !== ch.loc)
          .map((d: DomainValue) => ({ id: d.id, price: goodPriceOf(goodId, d.id) }))
          .sort((a: DomainValue, b: DomainValue) => b.price - a.price)[0];
        if (bestDest && bestDest.price > herePrice * 1.12) {
          const gain = (bestDest.price - herePrice) * qty - travelFare;
          if (gain > 50) {
            return {
              plans: [],
              actions: [valued({
                id: `convoy:open:${goodId}:${bestDest.id}`, kind: 'empire_growth',
                label: `Stage ${qty} ${goodId} convoy to ${bestDest.id}`,
                method: 'POST', path: '/v1/convoy', body: { to: bestDest.id, goodId, qty }, executable: true,
                cost: { goods: { [goodId]: qty } }, reward: { stagedUnits: qty, destination: bestDest.id },
                risk: { level: 'medium' },
              }, { inventory: Math.round(gain * 0.4), confidence: 0.7,
                basis: 'Opens a bulk convoy from already-held trunk cargo toward the highest-paying destination.' })],
              blockedActions: [],
            };
          }
        }
      }
    }
    return { plans: [], actions: [], blockedActions: [] };
  }
  const usedCargo = Object.values(owned.cargo || {}).reduce((sum: DomainValue, qty: DomainValue) => sum + Number(qty || 0), 0);
  let room = Math.max(0, Number(sheet.cargoCap) - usedCargo);
  let inventoryValue = 0, recoverable = 0, onBoard = 0;
  if (convoy.cargoKind === 'stash') {
    const units = Math.max(0, Number(convoy.units || 0));
    const drug = convoy.drug ? drugOf(convoy.drug) : null;
    const quality = Math.max(0.5, Number(convoy.drugQuality || 100) / 100);
    onBoard = units;
    recoverable = units;
    inventoryValue = units * Number(drug?.base || 0) * quality;
  } else {
    for (const item of convoy.manifest || []) {
      const itemQty = Math.max(0, Number(item.qty || 0));
      onBoard += itemQty;
      const quantity = Math.min(itemQty, room);
      room -= quantity;
      recoverable += quantity;
      inventoryValue += quantity * goodPriceOf(item.good, convoy.to);
    }
  }
  const destinationTravel = ch.loc === convoy.to ? 0 : travelFare;
  if (convoy.status === 'transit') {
    const id = `convoy:${convoy.id}`;
    const availableAt = new Date(Date.now() + Number(convoy.arrivesSeconds || 0) * 1000).toISOString();
    const estimate = valuation({ cash: -destinationTravel, inventory: inventoryValue, confidence: 0.7,
      basis: 'Destination value of freight that fits in the current trunk after required travel; arrival and later toll/ambush outcomes remain unresolved.' });
    const blocked = valued({
      id: `${id}:collect`, planId: id, kind: 'convoy_collect', label: 'Collect convoy after arrival',
      method: 'POST', path: `/v1/convoy/${convoy.id}/collect`, body: {}, executable: false,
      cost: {}, reward: { inventory: { units: recoverable, estimatedValue: rounded(inventoryValue) } },
      risk: { level: 'medium', ambushed: !!convoy.ambushed },
      blockedBy: [{ code: 'en_route', availableAt }],
    }, estimate.ev);
    return { plans: [{
      id, kind: 'convoy', label: `Land freight at ${convoy.to}`, ...estimate,
      status: 'in_transit', nextActionId: null, availableAt, refreshAfterStep: true,
      route: [{ kind: 'wait', until: availableAt }, { kind: 'travel', district: convoy.to },
        { kind: 'collect', path: `/v1/convoy/${convoy.id}/collect` }],
    }], actions: [], blockedActions: [blocked] };
  }
  if (convoy.status === 'loading') {
    const totalUnits = convoy.cargoKind === 'stash'
      ? Math.max(0, Number(convoy.units || 0))
      : (convoy.manifest || []).reduce((sum: DomainValue, item: DomainValue) => sum + Number(item.qty || 0), 0);
    const minUnits = Number(board.minQty ?? CONVOY?.MIN_QTY ?? 5);
    if (totalUnits >= minUnits) {
      const id = `convoy:${convoy.id}`;
      const actionId = `${id}:depart`;
      const estimate = valuation({ inventory: inventoryValue * 0.1, confidence: 0.8,
        basis: 'Dispatches loaded bulk manifest on the transit clock toward destination.' });
      const action = valued({
        id: actionId, planId: id, kind: 'convoy_depart', label: `Dispatch convoy to ${convoy.to}`,
        method: 'POST', path: '/v1/convoy/depart', body: { guards: 'none', insure: false }, executable: true,
        cost: {}, reward: { inventory: { units: totalUnits, destination: convoy.to } }, risk: { level: 'medium' },
      }, estimate.ev);
      return {
        plans: [{ id, kind: 'convoy', label: `Dispatch freight to ${convoy.to}`, ...estimate,
          status: 'ready_to_depart', nextActionId: actionId, refreshAfterStep: true,
          route: [{ kind: 'depart', path: '/v1/convoy/depart' }, { kind: 'collect', path: `/v1/convoy/${convoy.id}/collect` }] }],
        actions: [action], blockedActions: [],
      };
    }
    if (convoy.cargoKind !== 'stash' && ch.loc === (convoy.from ?? convoy.origin)) {
      const trunkEntry = Object.entries(owned.cargo || {}).find(([, q]: DomainValue) => Math.floor(Number(q || 0)) > 0);
      if (trunkEntry) {
        const [goodId, haveRaw] = trunkEntry;
        const qty = Math.floor(Number(haveRaw));
        return {
          plans: [],
          actions: [valued({
            id: `convoy:${convoy.id}:load:${goodId}`, kind: 'empire_growth',
            label: `Load ${qty} ${goodId} onto convoy`,
            method: 'POST', path: '/v1/convoy/load', body: { goodId, qty }, executable: true,
            cost: { goods: { [goodId]: qty } }, reward: { manifestUnits: totalUnits + qty, minUnits },
            risk: { level: 'low' },
          }, { inventory: qty * 5, confidence: 0.8,
            basis: 'Moves held trunk freight onto the loading convoy manifest toward the minimum departure threshold.' })],
          blockedActions: [],
        };
      }
    }
    return { plans: [], actions: [], blockedActions: [] };
  }
  if (convoy.status !== 'arrived') return { plans: [], actions: [], blockedActions: [] };
  if (onBoard > 0 && recoverable <= 0)
    return { plans: [], actions: [], blockedActions: [] };
  const id = `convoy:${convoy.id}`;
  const atDestination = destinationTravel === 0;
  const actionId = `${id}:${atDestination ? 'collect' : 'travel'}`;
  const estimate = valuation({ cash: Number(convoy.insuranceDue || 0) - destinationTravel,
    inventory: inventoryValue,
    confidence: 0.85,
    basis: 'Destination value of freight that fits in the live trunk plus quoted insurance, minus required travel; excludes any destination toll.' });
  const plan = {
    id, kind: 'convoy', label: `Land freight at ${convoy.to}`, ...estimate,
    status: atDestination ? 'collect' : 'travel_to_destination', nextActionId: actionId,
    refreshAfterStep: true,
    route: [{ kind: 'travel', district: convoy.to }, { kind: 'collect', path: `/v1/convoy/${convoy.id}/collect` }],
  };
  const canCollect = atDestination && !hospitalized(ch);
  const canTravel = !hospitalized(ch) && Number(ch.cash) >= destinationTravel && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY;
  const action = (canCollect || canTravel) ? valued({
    id: actionId, planId: id, kind: atDestination ? 'convoy_collect' : 'convoy_travel',
    label: atDestination ? 'Collect arrived convoy' : `Travel to ${convoy.to} for arrived convoy`,
    method: 'POST', path: atDestination ? `/v1/convoy/${convoy.id}/collect` : `/v1/travel/${convoy.to}`,
    body: {}, executable: true,
    cost: atDestination ? {} : { cash: destinationTravel, energy: CONSTANTS.TRAVEL_ENERGY },
    reward: { inventory: { units: recoverable, estimatedValue: rounded(inventoryValue) },
      insuranceCash: Number(convoy.insuranceDue || 0) },
    risk: { level: 'low', destinationTollExcluded: true },
  }, estimate.ev) : null;
  return { plans: [plan], actions: action ? [action] : [], blockedActions: [] };
}

async function businessActions(db: Queryable, ch: CharacterRecord, policy: DomainValue = POLICY, ownedState: OwnedState | null = null) {
  if (safeHoused(ch) || witproActive(ch)) return { actions: [], safeFrontPending: 0, hotFrontCount: 0 };
  const reserve = Number(policy?.cashReserve ?? POLICY.cashReserve);
  const owned = Array.isArray(ownedState?.businesses) ? ownedState.businesses : await businessesOf(db, ch.id);
  const actions: DomainValue[] = [];
  const cash = Number(ch.cash), owed = owned.reduce((sum: DomainValue, front: DomainValue) => sum + Number(front.upkeepOwed), 0);
  const upkeepQuantum = Math.max(100, owned.reduce((sum: DomainValue, front: DomainValue) => sum + front.upkeepPerHr, 0));
  const upkeepMaximum = Math.ceil(owed / upkeepQuantum) * upkeepQuantum;
  const maintenanceDue = owned.some((front: DomainValue) => front.cold || front.coldSeconds <= 3600)
    || owed > 0 && owed >= owned.reduce((sum: DomainValue, front: DomainValue) => sum + front.upkeepPerHr, 0);
  const protectedHourlyRev = owned.reduce((sum: DomainValue, front: DomainValue) => sum + Math.max(0, Number(front.incomePerHr || 0)), 0);
  if (owed > 0 && maintenanceDue && cash - upkeepMaximum >= reserve) actions.push(valued({
    id: 'business:upkeep', kind: 'business_upkeep', label: 'Pay all business upkeep',
    method: 'POST', path: '/v1/business/upkeep', body: {}, executable: true,
    cost: { cash: upkeepMaximum }, reward: { restoredOperatingFronts: owned.filter((front: DomainValue) => front.cold).length, maximumUpkeepSpend: upkeepMaximum }, risk: { level: 'low' },
  }, { cash: -upkeepMaximum, liability: Math.max(Math.round(upkeepMaximum * 1.5), Math.round(protectedHourlyRev * 6)), confidence: 1, basis: 'Protects operating fronts from going cold; liability credit scales with protected 6-hour revenue.' }));
  const level = levelOf(Number(ch.respect));
  if (!jailed(ch) && !hospitalized(ch) && !maintenanceDue && !owned.some((front: DomainValue) => front.cold || front.raidRisk)) for (const business of BUSINESSES) {
    if (level < business.lvl || owned.some((front: DomainValue) => front.kind === business.kind)) continue;
    const tier = business.tiers[0], count = owned.length + 1;
    const upkeep = upkeepPerHr(tier, count);
    const aggregateUpkeep = upkeep + owned.reduce((sum: DomainValue, front: DomainValue) => sum + upkeepPerHr({ incomePerHr: front.incomePerHr }, count), 0);
    const portfolioNetGain = tier.incomePerHr - aggregateUpkeep + owned.reduce((sum: DomainValue, front: DomainValue) => sum + front.upkeepPerHr, 0);
    if (portfolioNetGain <= 0 || cash - tier.cost - owed - aggregateUpkeep * 24 < reserve) continue;
    const npvBonus = Math.min(Math.round(tier.cost * 0.2), Math.round(portfolioNetGain * 24));
    actions.push(valued({ id: `business:buy:${business.kind}`, kind: 'business_buy', label: `Open ${business.name}`,
      method: 'POST', path: `/v1/business/${business.kind}/buy`, body: {}, executable: true,
      cost: { cash: tier.cost }, reward: { incomePerHr: tier.incomePerHr, upkeepPerHr: upkeep, projectedNetPerHr: tier.incomePerHr - upkeep, projectedPortfolioNetGainPerHr: portfolioNetGain },
      risk: { level: 'medium', requiresActiveCollection: true, incomeCapHours: CONSTANTS.BUSINESS_CAP_MS / 3600000 },
    }, { cash: -tier.cost, inventory: tier.cost + npvBonus, confidence: 0.9, basis: 'Setup cost offset by capitalized front asset value plus capped 24h net payback NPV; reserves one day of aggregate upkeep.' }));
  }
  for (const front of owned) {
    const next = front.nextTier;
    if (!next || jailed(ch) || witproActive(ch) || front.cold || front.raidRisk || maintenanceDue) continue;
    const nextUpkeep = upkeepPerHr(next, owned.length);
    const netGain = next.incomePerHr - nextUpkeep - (front.incomePerHr - front.upkeepPerHr);
    const aggregateUpkeep = nextUpkeep + owned.filter((other: DomainValue) => other.id !== front.id).reduce((sum: DomainValue, other: DomainValue) => sum + other.upkeepPerHr, 0);
    if (netGain <= 0 || cash - next.cost - owed - aggregateUpkeep * 24 < reserve) continue;
    const npvBonus = Math.min(Math.round(next.cost * 0.2), Math.round(netGain * 24));
    actions.push(valued({ id: `business:upgrade:${front.id}`, kind: 'business_upgrade', label: `Upgrade ${front.name}`,
      method: 'POST', path: `/v1/business/${front.id}/upgrade`, body: {}, executable: true,
      cost: { cash: next.cost }, reward: { nextTier: next.tier, projectedNetIncomeGainPerHr: netGain },
      risk: { level: 'medium', requiresActiveCollection: true },
    }, { cash: -next.cost, inventory: next.cost + npvBonus, confidence: 0.9, basis: 'Upgrade cost offset by permanent tier value plus capped 24h net hourly gain; reserves one day of upkeep.' }));
  }
  if (!jailed(ch) && !witproActive(ch) && ownedState?.cargo) {
    const cargoMap = ownedState.cargo as Record<string, number>;
    const stockCandidate = (STOCKABLE_GOODS as readonly string[])
      .filter((gid) => Number(cargoMap[gid] || 0) >= STOCK_LOT_UNITS)
      .sort((a, b) => goodPriceOf(a, ch.loc) - goodPriceOf(b, ch.loc))[0];
    if (stockCandidate) {
      const unstocked = owned.find((front: { id?: string; name?: string; cold?: boolean; torched?: boolean; stocked?: boolean; raidRisk?: boolean; incomePerHr?: number }) =>
        !front.cold && !front.torched && !front.stocked && !front.raidRisk);
      if (unstocked) {
        const cargoCost = STOCK_LOT_UNITS * goodPriceOf(stockCandidate, ch.loc);
        const boostGain = Math.round(Number(unstocked.incomePerHr || 0) * 24 * 0.20);
        if (boostGain > cargoCost) {
          actions.push(valued({
            id: `business:stock:${unstocked.id}`, kind: 'business_stock',
            label: `Stock ${unstocked.name} with ${STOCK_LOT_UNITS} ${stockCandidate} (+20% income 24h)`,
            method: 'POST', path: `/v1/business/${unstocked.id}/stock`, body: { goodId: stockCandidate }, executable: true,
            cost: { cargo: { [stockCandidate]: STOCK_LOT_UNITS } },
            reward: { incomeBoostPct: 20, durationHours: 24, projectedGain: boostGain },
            risk: { level: 'low' },
          }, { cash: boostGain, inventory: -cargoCost, respect: 1, confidence: 0.9,
            basis: 'Stocks an operating front with trunk trade goods for +20% 24h revenue when projected lift exceeds cargo cost.' }));
        }
      } else if (ownedState?.gangId) {
        const allyRow = (await db.query(
          `SELECT b.id, b.kind, b.tier, c.name AS owner_name
             FROM businesses b
             JOIN characters c ON c.id = b.character_id AND c.alive
             JOIN gang_members gm ON gm.character_id = c.id
            WHERE gm.gang_id = $1 AND b.character_id <> $2
              AND (b.launder_at IS NULL OR b.launder_at <= now())
              AND (b.torched_until IS NULL OR b.torched_until <= now())
              AND b.upkeep_at > now() - interval '70 hours'
            ORDER BY b.tier DESC, b.id ASC
            LIMIT 1`,
          [ownedState.gangId, ch.id],
        ).catch(() => ({ rows: [] }))).rows[0] as { id?: string; kind?: string; tier?: number | string; owner_name?: string } | undefined;
        if (allyRow?.id) {
          const cargoCost = STOCK_LOT_UNITS * goodPriceOf(stockCandidate, ch.loc);
          actions.push(valued({
            id: `business:stock-ally:${allyRow.id}`, kind: 'business_stock_ally',
            label: `Stock family ally ${allyRow.owner_name || 'member'}'s ${allyRow.kind} with ${STOCK_LOT_UNITS} ${stockCandidate}`,
            method: 'POST', path: `/v1/business/${allyRow.id}/stock-ally`, body: { goodId: stockCandidate }, executable: true,
            cost: { cargo: { [stockCandidate]: STOCK_LOT_UNITS } },
            reward: { incomeBoostPct: 20, allyFront: allyRow.id },
            risk: { level: 'low' },
          }, { cash: 0, inventory: -cargoCost, respect: 8, confidence: 0.85,
            basis: 'Supplies an allied Family front with surplus trunk goods for +20% family-side revenue.' }));
        }
      }
    }
    const workshopSpec = FRONT_WORKSHOP_PRODUCTS.materials;
    if (cash - workshopSpec.cashCost >= reserve) {
      const produceCargo = Object.entries(cargoMap)
        .filter(([, qty]) => Number(qty || 0) >= workshopSpec.cargoUnits)
        .sort(([a], [b]) => goodPriceOf(a, ch.loc) - goodPriceOf(b, ch.loc))[0];
      const workshopFront = produceCargo
        ? owned.find((front: { id?: string; name?: string; workshopUnlocked?: boolean; cold?: boolean; torched?: boolean }) =>
          Boolean(front.workshopUnlocked) && !front.cold && !front.torched)
        : null;
      if (workshopFront && produceCargo) {
        const goodId = produceCargo[0];
        const cargoCost = workshopSpec.cargoUnits * goodPriceOf(goodId, ch.loc);
        const outputValue = 1200;
        if (outputValue - workshopSpec.cashCost - cargoCost > 0) {
          actions.push(valued({
            id: `business:produce:${workshopFront.id}`, kind: 'business_produce',
            label: `Run ${workshopFront.name} back-room workshop (${workshopSpec.name})`,
            method: 'POST', path: `/v1/business/${workshopFront.id}/produce`,
            body: { recipe: 'materials', goodId }, executable: true,
            cost: { cash: workshopSpec.cashCost, cargo: { [goodId]: workshopSpec.cargoUnits } },
            reward: { crates: workshopSpec.cratesOut, materials: 4 },
            risk: { level: 'none' },
          }, { cash: -workshopSpec.cashCost, inventory: outputValue - cargoCost, respect: 1.5, confidence: 0.9,
            basis: 'Converts surplus street cargo in an owned Tier 2+ front workshop into contraband crates and crafting materials.' }));
        }
      }
    }
    for (const front of owned) {
      const sig = front?.signatureProduct;
      if (!front?.workshopUnlocked || front.cold || front.torched || !sig || cash - Number(sig.cashCost || 0) < reserve) continue;
      const prefGoods: string[] = Array.isArray(sig.prefGoods) ? sig.prefGoods : [];
      const prefUnits = Number(sig.prefCargoUnits || 2);
      const prefEntry = Object.entries(cargoMap)
        .filter(([g, qty]) => prefGoods.includes(g) && Number(qty || 0) >= prefUnits)
        .sort(([a], [b]) => goodPriceOf(a, ch.loc) - goodPriceOf(b, ch.loc))[0];
      if (!prefEntry) continue;
      const [sigGood] = prefEntry;
      const sigCargoCost = prefUnits * goodPriceOf(sigGood, ch.loc);
      const sigValue = sig.id === 'high_roller_kit' ? 3500 : sig.id === 'forged_clearance' ? 2200 : 1600;
      if (sigValue - Number(sig.cashCost) - sigCargoCost > 0) {
        actions.push(valued({
          id: `business:signature:${front.id}:${sig.id}`, kind: 'business_produce',
          label: `Run ${front.name} signature: ${sig.name}`,
          method: 'POST', path: `/v1/business/${front.id}/produce`,
          body: { recipe: sig.id, goodId: sigGood }, executable: true,
          cost: { cash: Number(sig.cashCost), cargo: { [sigGood]: prefUnits } },
          reward: { signature: sig.id },
          risk: { level: 'none' },
        }, { cash: -Number(sig.cashCost), inventory: sigValue - sigCargoCost, respect: 2, confidence: 0.9,
          basis: sig.summary || 'Runs this front kind’s specialized workshop operation with matching street cargo.' }));
        break;
      }
    }
  }
  const fronts = owned.filter((front: DomainValue) => !front.cold && !front.torched && Number(front.pending) > 0);
  const pending = fronts.reduce((sum: DomainValue, front: DomainValue) => sum + Number(front.pending), 0);
  const hot = fronts.filter((front: DomainValue) => front.raidRisk);
  const safeFrontPending = fronts.filter((front: DomainValue) => !front.raidRisk).reduce((sum: DomainValue, front: DomainValue) => sum + Number(front.pending), 0);
  if (pending <= 0) return { actions, safeFrontPending: 0, hotFrontCount: 0 };
  const riskAdjustment = hot.length ? 0.5 : 1;
  actions.push(valued({
    id: 'business:collect', kind: 'business_collect', label: 'Collect all business income',
    method: 'POST', path: '/v1/business/collect', body: {}, executable: true,
    cost: {}, reward: { cash: { pending } },
    risk: { level: hot.length ? 'high' : 'low', raidRiskFronts: hot.map((front: DomainValue) => front.id) },
  }, {
    cash: pending * riskAdjustment,
    confidence: hot.length ? 0.35 : 1,
    basis: hot.length
      ? 'Live pending take discounted 50% because at least one front is currently raid-eligible.'
      : 'Live server-computed pending take across operating fronts.',
  }));
  return { actions, safeFrontPending, hotFrontCount: hot.length };
}

async function territoryActions(db: Queryable, ch: CharacterRecord, owned: OwnedState) {
  if (safeHoused(ch) || witproActive(ch)) return { actions: [], safeTerritoryPending: 0 };
  const actions: DomainValue[] = [];
  // Wave 11: Non-lethal Lv20+ Turf Skirmishes — accessible to both solo operators and rival families.
  if (!jailed(ch) && !hospitalized(ch)
    && levelOf(Number(ch.respect || 0)) >= TURF_SKIRMISH.MIN_LVL
    && Number(ch.energy || 0) >= TURF_SKIRMISH.ENERGY
    && Number(ch.ammo || 0) >= TURF_SKIRMISH.AMMO) {
    const skirmCd = ch.skirmish_at ? coolLeft(new Date(ch.skirmish_at).getTime() + TURF_SKIRMISH.CD_MS) : 0;
    if (skirmCd <= 0) {
      const heldRows = (await db.query(
        `SELECT d.id, d.holder_gang, d.garrison, d.contest_until, g.name AS gang_name, g.treasury, g.npc_flag
           FROM districts d
           JOIN gangs g ON g.id = d.holder_gang
          WHERE d.holder_gang IS NOT NULL`,
      )).rows as Array<{
        id: string;
        holder_gang: string;
        garrison: number | string;
        contest_until?: string | Date | null;
        gang_name?: string;
        treasury?: number | string;
        npc_flag?: boolean;
      }>;
      const countByGang = new Map<string, number>();
      for (const r of heldRows) {
        const gid = String(r.holder_gang || '');
        countByGang.set(gid, (countByGang.get(gid) || 0) + 1);
      }
      const nowMs = Date.now();
      const candidates = heldRows
        .filter((r) => !owned.gangId || String(r.holder_gang) !== String(owned.gangId))
        .map((r) => {
          const contested = Boolean(r.contest_until && new Date(String(r.contest_until)).getTime() > nowMs);
          const heldCount = countByGang.get(String(r.holder_gang)) || 1;
          const overextended = !r.npc_flag && heldCount >= 3;
          const funded = Number(r.treasury || 0) >= TURF_SKIRMISH.BOUNTY_MIN;
          const priority = (contested ? 100 : 0) + (overextended ? 50 : 0) + (funded ? 20 : 0);
          return { r, contested, overextended, heldCount, priority };
        })
        .sort((a, b) => b.priority - a.priority
          || Number(a.r.garrison || 0) - Number(b.r.garrison || 0)
          || String(a.r.id).localeCompare(String(b.r.id)));
      let picked: typeof candidates[number] | null = null;
      for (const cand of candidates.slice(0, 5)) {
        if (owned.gangId && await pactActive(db, owned.gangId, cand.r.holder_gang)) continue;
        picked = cand;
        break;
      }
      if (picked) {
        const curG = Math.floor(Number(picked.r.garrison || 0));
        const bountyTarget = Math.min(
          TURF_SKIRMISH.BOUNTY_MAX,
          Math.max(TURF_SKIRMISH.BOUNTY_MIN, Math.floor(curG * 0.15)),
        );
        const holderTreas = Math.floor(Number(picked.r.treasury || 0));
        const estBounty = holderTreas >= TURF_SKIRMISH.BOUNTY_MIN ? Math.min(holderTreas, bountyTarget) : 0;
        const isPriority = picked.contested || picked.overextended;
        actions.push(valued({
          id: `turf:skirmish:${picked.r.id}`, kind: 'turf_skirmish',
          label: `Run non-lethal turf skirmish in ${picked.r.id} vs ${picked.r.gang_name || 'rival family'}${picked.contested ? ' (CONTESTED)' : picked.overextended ? ' (OVEREXTENDED)' : ''}`,
          method: 'POST', path: `/v1/districts/${picked.r.id}/skirmish`, body: {}, executable: true,
          cost: { energy: TURF_SKIRMISH.ENERGY, ammo: TURF_SKIRMISH.AMMO },
          reward: {
            bounty: estBounty,
            respect: TURF_SKIRMISH.RESPECT_WIN,
            momentum: owned.gangId ? TURF_SKIRMISH.MOMENTUM_GAIN : 0,
            garrisonChipPct: 4,
          },
          risk: { level: 'low', nonLethal: true, hospSecondsOnLoss: TURF_SKIRMISH.HOSP_S },
        }, {
          cash: Math.round(estBounty * 0.65),
          respect: Math.round(TURF_SKIRMISH.RESPECT_WIN * 0.65),
          inventory: isPriority ? 1800 : 800,
          confidence: 0.65,
          basis: picked.contested
            ? 'Non-lethal Lv20+ turf skirmish on an actively contested district — chips garrison, builds +8 contest momentum, and claims recycled treasury bounty with zero permadeath.'
            : 'Non-lethal Lv20+ turf skirmish pressuring rival turf — chips garrison and claims recycled treasury bounty with zero permadeath.',
        }));
      }
    }
  }
  if (!owned.gangId) return { actions, safeTerritoryPending: 0 };
  const allOps = await territoryOf(db, owned.gangId);
  const isCommand = owned.gangRole === 'boss' || owned.gangRole === 'underboss';
  if (!jailed(ch) && isCommand) {
    const upkeepOwed = allOps.reduce((sum: DomainValue, op: DomainValue) => sum + Number(op.upkeepOwed || 0), 0);
    const coldCount = allOps.filter((op: DomainValue) => op.cold || Number(op.coldSeconds || 99999) <= 3600).length;
    if (upkeepOwed > 0 && coldCount > 0 && Number(owned.gang?.treasury || 0) >= upkeepOwed) {
      actions.push(valued({
        id: 'territory:upkeep', kind: 'empire_growth', label: 'Pay family territory upkeep from treasury',
        method: 'POST', path: '/v1/territory/upkeep', body: {}, executable: true,
        cost: { treasury: upkeepOwed }, reward: { restoredTerritoryOps: coldCount }, risk: { level: 'none' },
      }, { treasury: -upkeepOwed, liability: upkeepOwed * 1.4, confidence: 1,
        basis: 'Squares family territory pad from gang treasury before operations go cold.' }));
    }
    if (!hospitalized(ch) && Number(ch.energy) >= 5) {
      const readyOp = allOps.find((op: { opReady?: boolean }) => Boolean(op.opReady));
      if (readyOp) {
        const opTreasury = readyOp.opId === 'show_of_force' ? Math.max(400, Math.round(Number(readyOp.incomePerHr || 0) * 3)) : 0;
        const opLiability = readyOp.opId !== 'show_of_force' ? Math.max(500, Math.round(Number(readyOp.scrutiny || 10) * 80)) : 0;
        actions.push(valued({
          id: `territory:op:${readyOp.district}`, kind: 'territory_op',
          label: `Run ${readyOp.opId.replace(/_/g, ' ')} at ${readyOp.district} territory operation`,
          method: 'POST', path: `/v1/territory/${readyOp.district}/op`, body: {}, executable: true,
          cost: {}, reward: { op: readyOp.opId, district: readyOp.district }, risk: { level: 'none' },
        }, { treasury: opTreasury, liability: opLiability, respect: 2, confidence: 0.95,
          basis: 'Activates a specialist-staffed family territory operation off cooldown.' }));
      }
    }
    const sovRows = (await db.query(
      'SELECT district_id, tier, income_at, upkeep_at, siege_cd_until FROM sov_structures WHERE gang_id=$1 ORDER BY tier DESC, district_id ASC',
      [owned.gangId],
    )).rows as Array<{ district_id?: string; tier?: unknown; income_at?: string | Date; upkeep_at?: string | Date; siege_cd_until?: string | Date | null }>;
    if (sovRows.length > 0) {
      const nowMs = Date.now();
      let sovPending = 0;
      let sovUpkeepNeeded = 0;
      let hasCrumbling = false;
      for (const s of sovRows) {
        const tierCfg = SOV.TIERS[Number(s.tier) - 1];
        if (!tierCfg) continue;
        const upkeepElapsed = s.upkeep_at ? Math.max(0, nowMs - new Date(s.upkeep_at).getTime()) : 0;
        const isCrumbling = !s.upkeep_at || upkeepElapsed > SOV.CRUMBLE_MS;
        if (isCrumbling) hasCrumbling = true;
        if (upkeepElapsed >= 12 * 3600 * 1000 || isCrumbling) {
          sovUpkeepNeeded += Math.floor(Number(tierCfg.upkeepPerDay) * (Math.min(upkeepElapsed, SOV.UPKEEP_CAP_MS) / 86400000));
        }
        if (isCrumbling) continue;
        const elapsed = Math.min(Math.max(0, nowMs - new Date(s.income_at || nowMs).getTime()), SOV.INCOME_CAP_MS);
        sovPending += Math.floor(Number(tierCfg.incomePerDay) * (elapsed / 86400000));
      }
      if (sovPending > 0) {
        actions.push(valued({
          id: 'sov:collect', kind: 'sov_collect', label: `Collect $${sovPending} family citadel tribute`,
          method: 'POST', path: '/v1/sov/collect', body: {}, executable: true,
          cost: {}, reward: { treasury: { pending: sovPending } }, risk: { level: 'none' },
        }, { treasury: sovPending, confidence: 1,
          basis: 'Banks accrued non-crumbling sovereignty stronghold tribute directly into the family treasury.' }));
      }
      const isCmd = owned.gangRole === 'boss' || owned.gangRole === 'underboss';
      if (isCmd && !jailed(ch) && !safeHoused(ch) && !witproActive(ch)) {
        const gRow = (await db.query(
          'SELECT treasury, war_with, war_until, cartel_war_id, cartel_war_ends_at, COALESCE(season_crowns, 0) AS season_crowns FROM gangs WHERE id=$1',
          [owned.gangId],
        )).rows[0] as Record<string, unknown> | undefined;
        const treas = Number(gRow?.treasury || 0);
        const heldDistCount = Number((await db.query('SELECT COUNT(*) c FROM districts WHERE holder_gang=$1', [owned.gangId])).rows[0]?.c || 0);
        const overext = 1 + (SOV.OVEREXT_BPS / 10000) * Math.max(0, heldDistCount - 1);
        const champMult = Number(gRow?.season_crowns || 0) > 0 ? 0.90 : 1;
        const estUpkeep = Math.floor(sovUpkeepNeeded * overext * champMult);
        if (estUpkeep > 0 && treas >= estUpkeep + (hasCrumbling ? 0 : 250_000)) {
          actions.push(valued({
            id: 'sov:upkeep', kind: 'sov_upkeep', label: `Settle family citadel upkeep (~$${estUpkeep.toLocaleString()} treasury)`,
            method: 'POST', path: '/v1/sov/upkeep', body: {}, executable: true,
            cost: { treasury: estUpkeep }, reward: { protectedCitadels: sovRows.length }, risk: { level: 'none' },
          }, { liability: hasCrumbling ? estUpkeep * 2.5 : estUpkeep * 1.4, treasury: -estUpkeep, confidence: 0.95,
            basis: 'Keeps family sovereignty strongholds from crumbling and losing daily tribute and garrison bonuses.' }));
        }
        const atWar = Boolean(
          (gRow?.war_with && gRow?.war_until && new Date(String(gRow.war_until)).getTime() > nowMs)
          || (gRow?.cartel_war_id && gRow?.cartel_war_ends_at && new Date(String(gRow.cartel_war_ends_at)).getTime() > nowMs),
        );
        if (atWar) {
          const unfort = sovRows.find((s) => {
            const crumblingNow = !s.upkeep_at || (nowMs - new Date(s.upkeep_at).getTime()) > SOV.CRUMBLE_MS;
            const fortifiedNow = Boolean(s.siege_cd_until && new Date(String(s.siege_cd_until)).getTime() > nowMs);
            return !crumblingNow && !fortifiedNow && Boolean(s.district_id);
          });
          if (unfort?.district_id) {
            const tierCfg = SOV.TIERS[Number(unfort.tier) - 1];
            const fortCost = tierCfg ? Math.max(1, Math.round(Number(tierCfg.upkeepPerDay) * 0.5)) : 0;
            if (fortCost > 0 && treas >= fortCost + 250_000) {
              actions.push(valued({
                id: `sov:fortify:${unfort.district_id}`, kind: 'sov_fortify',
                label: `Fortify ${unfort.district_id} ${tierCfg.name} for active war ($${fortCost.toLocaleString()} treasury)`,
                method: 'POST', path: `/v1/sov/${unfort.district_id}/fortify`, body: {}, executable: true,
                cost: { treasury: fortCost }, reward: { district: unfort.district_id, resistPct: 25 }, risk: { level: 'none' },
              }, { liability: fortCost * 2, treasury: -Math.round(fortCost * 0.25), respect: 15, confidence: 0.9,
                basis: 'Fortifies an exposed family stronghold (+25% siege resistance) during an active war while preserving a $250k treasury reserve.' }));
            }
          }
        }
      }
    }
    // Wave 4: Family Capital Deployment — free first Charter, empty-district Territory Rackets, Racket Upgrades & Megaproject Bricks.
    if (!hospitalized(ch)) {
      const gangTreasury = Number(owned.gang?.treasury || 0);
      const gangCharter = owned.gang?.charter || null;
      if (owned.gangRole === 'boss' && !gangCharter && Array.isArray(CHARTERS) && CHARTERS.length > 0) {
        const pickCharter = CHARTERS.find((c: DomainValue) => c.id === 'syndicate') || CHARTERS[0];
        actions.push(valued({
          id: `gang:charter:${pickCharter.id}`, kind: 'gang_charter',
          label: `Declare free first Family Charter: ${pickCharter.name}`,
          method: 'POST', path: `/v1/gangs/charter/${encodeURIComponent(String(pickCharter.id))}`, body: { charter: pickCharter.id }, executable: true,
          cost: {}, reward: { charter: pickCharter.id }, risk: { level: 'none' },
        }, { respect: 18, inventory: 350, confidence: 1,
          basis: 'First family charter declaration is completely free and immediately unlocks family-wide empire buffs.' }));
      }
      const heldIds = Array.isArray(owned.held) ? owned.held.map((id: DomainValue) => String(id || '')).filter(Boolean).sort() : [];
      const builtSet = new Set(allOps.map((op: DomainValue) => String(op.district || '')));
      const emptyDistrict = heldIds.find((id) => !builtSet.has(id));
      const baseTier = TERRITORY_RACKETS[0];
      if (emptyDistrict && baseTier && gangTreasury >= Number(baseTier.cost) + 250_000) {
        const overextState = heldIds.length >= 3 ? await empireOverextensionOf(db, owned.gangId) : null;
        const kindPick = emptyDistrict === 'docks' || emptyDistrict === 'canal'
          ? 'smuggling'
          : (emptyDistrict === 'neon' ? 'numbers' : (TERRITORY_TYPES[0]?.id || 'protection'));
        const estCost = Number(baseTier.cost);
        const dailyIncome = Math.floor(Number(baseTier.incomePerHr || 0) * 24);
        actions.push(valued({
          id: `territory:establish:${emptyDistrict}`, kind: 'territory_establish',
          label: `Establish ${kindPick} territory racket in ${emptyDistrict} ($${estCost.toLocaleString()} treasury)`,
          method: 'POST', path: `/v1/territory/${emptyDistrict}/establish`, body: { kind: kindPick }, executable: true,
          cost: { treasury: estCost },
          reward: { district: emptyDistrict, kind: kindPick, dailyTreasuryIncome: dailyIncome },
          risk: { level: 'none' },
        }, {
          treasury: Math.round(dailyIncome * 1.5),
          liability: overextState?.overextended ? Math.round(estCost * 0.8) : 0,
          respect: 15,
          confidence: 0.95,
          basis: overextState?.overextended
            ? 'Deploys idle family treasury to fortify an overextended district (clearing the 15% claim discount vulnerability) and generate passive treasury income.'
            : 'Deploys idle family treasury into a productive territory racket on an empty held district while keeping a $250k war-chest floor.',
        }));
      } else {
        const upgradeCand = allOps.find((op: DomainValue) => {
          if (op.cold) return false;
          const next = territoryTierOf(Number(op.tier || 0) + 1);
          return Boolean(next && gangTreasury >= Number(next.cost) + Number(op.upkeepOwed || 0) + 350_000);
        });
        if (upgradeCand) {
          const next = territoryTierOf(Number(upgradeCand.tier || 0) + 1);
          if (next) {
            const upCost = Number(next.cost) + Number(upgradeCand.upkeepOwed || 0);
            const incGain = Math.max(500, (Number(next.incomePerHr || 0) - Number(upgradeCand.incomePerHr || 0)) * 24);
            actions.push(valued({
              id: `territory:upgrade:${upgradeCand.district}`, kind: 'territory_upgrade',
              label: `Upgrade ${upgradeCand.district} territory racket to ${next.name} ($${upCost.toLocaleString()} treasury)`,
              method: 'POST', path: `/v1/territory/${upgradeCand.district}/upgrade`, body: {}, executable: true,
              cost: { treasury: upCost }, reward: { district: upgradeCand.district, nextTier: Number(next.tier) }, risk: { level: 'low' },
            }, { treasury: incGain, respect: 10, confidence: 0.85,
              basis: 'Reinvests surplus family treasury into a higher-tier territory racket while maintaining a $350k cash reserve.' }));
          }
        }
      }
      if (gangTreasury >= 1_000_000) {
        const mpRow = (await db.query(
          "SELECT id, monument, target, progress FROM megaprojects WHERE status='building' ORDER BY seq ASC LIMIT 1",
        )).rows[0] as { id?: string; monument?: string; target?: number | string; progress?: number | string } | undefined;
        const need = mpRow ? Math.max(0, Number(mpRow.target || 0) - Number(mpRow.progress || 0)) : 100_000;
        const brick = Math.min(100_000, Math.ceil(need));
        if (brick >= 1000) {
          actions.push(valued({
            id: `megaproject:treasury:${brick}`, kind: 'megaproject_treasury',
            label: `Commit $${brick.toLocaleString()} family treasury brick to City Monument`,
            method: 'POST', path: '/v1/megaproject/treasury', body: { amount: brick }, executable: true,
            cost: { treasury: brick }, reward: { monumentBrick: brick }, risk: { level: 'none' },
          }, { respect: 25, inventory: 450, treasury: -Math.round(brick * 0.05), confidence: 0.9,
            basis: 'Deploys surplus $1M+ family treasury into the active Megaproject to unlock phased district perks and Architect prestige.' }));
        }
      }
    }
  }
  const operations = allOps
    .filter((operation: DomainValue) => !operation.cold && Number(operation.pending) > 0);
  const pending = operations.reduce((sum: DomainValue, operation: DomainValue) => sum + Number(operation.pending), 0);
  if (pending <= 0) return { actions, safeTerritoryPending: 0 };
  const hot = operations.filter((operation: DomainValue) => operation.raidRisk);
  const safeTerritoryPending = operations.filter((operation: DomainValue) => !operation.raidRisk)
    .reduce((sum: DomainValue, operation: DomainValue) => sum + Number(operation.pending), 0);
  const riskAdjustment = hot.length ? 0.5 : 1;
  actions.push(valued({
    id: 'territory:collect', kind: 'territory_collect', label: 'Collect family territory income',
    method: 'POST', path: '/v1/territory/collect', body: {}, executable: true,
    cost: {}, reward: { treasury: { pending } },
    risk: { level: hot.length ? 'high' : 'low', raidRiskDistricts: hot.map((operation: DomainValue) => operation.district) },
  }, {
    treasury: pending * riskAdjustment,
    confidence: hot.length ? 0.35 : 1,
    basis: hot.length
      ? 'Live family-treasury take discounted 50% because at least one operation is raid-eligible.'
      : 'Live server-computed pending take into the family treasury.',
  }));
  return {
    actions,
    safeTerritoryPending,
  };
}

function loanPlans(ch: CharacterRecord, board: DomainValue) {
  const debts = (board.active || []).filter((loan: DomainValue) =>
    loan.role === 'borrower' && Number(loan.dueSeconds) <= 6 * 3600);
  if (board.house?.yourMarker && Number(board.house.yourMarker.dueSeconds) <= 6 * 3600)
    debts.push({ ...board.house.yourMarker, house: true, counterparty: 'the house' });
  const plans: DomainValue[] = [], actions: DomainValue[] = [], blockedActions: DomainValue[] = [];
  for (const debt of debts) {
    const owed = Number(debt.owed);
    const id = debt.house ? 'loan:house' : `loan:${debt.id}`;
    const path = debt.house ? '/v1/loans/house/repay' : `/v1/loans/${debt.id}/repay`;
    const actionId = `${id}:repay`;
    const estimate = valuation({ cash: -owed, liability: owed, confidence: 1,
      basis: 'Exact quoted repayment removes the full debt; liability protection receives the published 1.25x default-avoidance weight.' });
    const affordable = Number(ch.cash) >= owed;
    plans.push({
      id, kind: 'loan', label: `Square debt to ${debt.counterparty || 'lender'}`, ...estimate,
      status: affordable ? 'repay_due' : 'cash_blocked', nextActionId: affordable ? actionId : null,
      dueSeconds: Number(debt.dueSeconds), refreshAfterStep: true,
      route: [{ kind: 'repay', path }],
    });
    const action = valued({
      id: actionId, planId: id, kind: 'loan_repay', label: `Repay $${owed} debt`,
      method: 'POST', path, body: {}, executable: affordable,
      cost: { cash: owed }, reward: { liabilityRemoved: owed }, risk: { level: 'none' },
      ...(!affordable ? { blockedBy: [{ code: 'cash', current: Number(ch.cash), required: owed }] } : {}),
    }, estimate.ev);
    (affordable ? actions : blockedActions).push(action);
  }
  return { plans, actions, blockedActions };
}

function organizationPlans(board: DomainValue, ch: CharacterRecord, policy: DomainValue) {
  const crew = board.crew;
  if (!crew && policy?.archetype === 'capo_recruiter' && !jailed(ch) && !safeHoused(ch)
    && levelOf(Number(ch.respect)) >= Number(board.minLevel || 3)) {
    const cleanName = `${String(ch.name || 'Syndicate').slice(0, 14)} Crew`;
    const id = 'organization:crew:create';
    const actionId = `${id}:now`;
    const estimate = valuation({ respect: 5, confidence: 0.9,
      basis: 'Capo Recruiter archetype: founding a Crew unlocks shared progression and recruiting slots.' });
    return {
      plans: [{ id, kind: 'organization', label: `Found ${cleanName}`, ...estimate,
        status: 'create_crew', nextActionId: actionId, refreshAfterStep: true,
        route: [{ kind: 'create', path: '/v1/crew' }, { kind: 'recruiting', on: true, path: '/v1/crew/recruiting' }] }],
      actions: [valued({
        id: actionId, planId: id, kind: 'crew_create', label: `Found ${cleanName}`,
        method: 'POST', path: '/v1/crew', body: { name: cleanName }, executable: true,
        cost: {}, reward: { organization: 'crew_founded' }, risk: { level: 'none' },
      }, estimate.ev)],
      blockedActions: [],
    };
  }
  if (!crew?.leader || crew.members.length >= Number(board.maxMembers))
    return { plans: [], actions: [], blockedActions: [] };
  const pendingReq = (crew.requests || []).find((r: DomainValue) => r.characterId);
  if (pendingReq && (policy?.archetype === 'capo_recruiter' || crew.recruiting)) {
    const id = `organization:crew:${crew.id}:accept`;
    const actionId = `${id}:${pendingReq.characterId}`;
    const estimate = valuation({
      respect: 5,
      confidence: 0.95,
      basis: 'Accepts a pending Crew applicant into an open slot.',
    });
    return {
      plans: [{
        id, kind: 'organization', label: `Accept ${pendingReq.name} into ${crew.name}`, ...estimate,
        status: 'accept_member', nextActionId: actionId, refreshAfterStep: true,
        route: [{ kind: 'accept', path: `/v1/crew/request/${pendingReq.characterId}/accept` }],
      }],
      actions: [valued({
        id: actionId, planId: id, kind: 'crew_accept', label: `Accept ${pendingReq.name} into ${crew.name}`,
        method: 'POST', path: `/v1/crew/request/${pendingReq.characterId}/accept`, body: {}, executable: true,
        cost: {}, reward: { organization: 'crew_member_added', who: pendingReq.name }, risk: { level: 'none' },
      }, estimate.ev)],
      blockedActions: [],
    };
  }
  if (crew.recruiting)
    return { plans: [], actions: [], blockedActions: [] };
  const id = `organization:crew:${crew.id}:recruiting`;
  const actionId = `${id}:open`;
  const estimate = valuation({
    respect: policy?.archetype === 'capo_recruiter' ? 4 : 0,
    confidence: 1,
    basis: policy?.archetype === 'capo_recruiter'
      ? 'Capo Recruiter archetype prioritizes opening Crew discovery slots.'
      : 'Standing organization order with no monetary expected value assigned.',
  });
  return {
    plans: [{
      id, kind: 'organization', label: `Open ${crew.name} for recruiting`, ...estimate,
      status: 'open_recruiting', nextActionId: actionId, refreshAfterStep: true,
      route: [{ kind: 'recruiting', on: true, path: '/v1/crew/recruiting' }],
    }],
    actions: [valued({
      id: actionId, planId: id, kind: 'crew_recruiting', label: `List ${crew.name} as recruiting`,
      method: 'POST', path: '/v1/crew/recruiting', body: { on: true }, executable: true,
      cost: {}, reward: { organization: 'crew_discovery_visibility' }, risk: { level: 'none' },
    }, estimate.ev)],
    blockedActions: [],
  };
}

async function progressionActions(
  db: Queryable,
  ch: CharacterRecord,
  owned: OwnedState,
  policy: DomainValue,
  acct: DomainValue = null,
  sheet: DomainValue = null,
  hasTimedLoop = false,
  travelFare = CONSTANTS.TRAVEL_COST,
) {
  const out: DomainValue[] = [];
  const reserve = Number(policy?.cashReserve || POLICY.cashReserve);
  const cash = Number(ch.cash || 0);
  if (jailed(ch)) {
    if (!inHole(ch) && coolLeft(ch.jail_until) >= 6 && coolLeft(ch.cellblock_until) <= 0) {
      out.push(valued({
        id: 'cellblock:work', kind: 'cellblock_work', label: 'Work a cellblock rumor & lock drill',
        method: 'POST', path: '/v1/syndicate/cellblock', body: {}, executable: true,
        cost: {}, reward: { jailReductionPct: 25, insideTipBonusPct: 18 }, risk: { level: 'none' },
      }, { respect: 1.5, confidence: 1, basis: 'Shaves 25% off active jail time and extracts a 15-minute district Inside Tip (+18% crime pay) at zero cost.' }));
    }
    if (!inHole(ch) && Number(ch.energy) >= PEN.WORK_ENERGY) {
      const avgPay = Math.round((Number(PEN.WORK_PAY[0]) + Number(PEN.WORK_PAY[1])) / 2);
      out.push(valued({
        id: 'pen:work', kind: 'pen_work', label: 'Work prison yard duty (cash + sentence cut)',
        method: 'POST', path: '/v1/pen/work', body: {}, executable: true,
        cost: { energy: PEN.WORK_ENERGY }, reward: { cash: { min: PEN.WORK_PAY[0], max: PEN.WORK_PAY[1] }, cutSeconds: PEN.WORK_CUT_S }, risk: { level: 'none' },
      }, { cash: avgPay, respect: 1, confidence: 1, basis: 'Spends yard energy for guaranteed prison pay and a 60-second sentence cut.' }));
    }
    if (!inHole(ch) && Number(ch.energy) >= PEN.CARDS_ENERGY) {
      out.push(valued({
        id: 'pen:cards', kind: 'pen_cards', label: 'Sit at the yard blanket (safe cards mastery)',
        method: 'POST', path: '/v1/pen/cards', body: { risk: 'safe' }, executable: true,
        cost: { energy: PEN.CARDS_ENERGY }, reward: { masteryTrack: 'gambling' }, risk: { level: 'none' },
      }, { respect: 1.2, confidence: 1, basis: 'Spends yard energy on zero-stake blanket cards to build gambling mastery while jailed.' }));
    }
    return out;
  }
  if (safeHoused(ch)) return out;
  // Emergency heal waives cashReserve when hospitalized or critically low (<= 40 HP) so wounded agents never deadlock.
  if (!witproActive(ch) && Number(ch.health) <= 75) {
    const docBill = healCostOf(ch, owned);
    const emergency = hospitalized(ch) || Number(ch.health) <= 40;
    if (docBill > 0 && (emergency ? cash >= docBill : cash - docBill >= reserve)) {
      const missingHp = Math.max(1, 100 - Math.floor(Number(ch.health)));
      out.push(valued({
        id: 'hospital:heal', kind: 'hospital_heal', label: `Visit the Doc (+${missingHp} HP)`,
        method: 'POST', path: '/v1/heal', body: {}, executable: true,
        cost: { cash: docBill }, reward: { healthRestored: missingHp }, risk: { level: 'none' },
      }, { cash: -docBill, liability: Math.max(docBill * 1.15, missingHp * (emergency ? 45 : 22)), confidence: 1,
        basis: 'Exact Doc bill restores full health and protects pocket cash and character lineage.' }));
    } else if (!hospitalized(ch) && Number(ch.health) <= 35 && sheet?.safehouseCost > 0 && Number(sheet.safeCapSeconds || 0) >= 600 && cash >= sheet.safehouseCost) {
      out.push(valued({
        id: 'defense:safehouse', kind: 'empire_growth', label: 'Go to ground in a safehouse',
        method: 'POST', path: '/v1/safehouse', body: {}, executable: true,
        cost: { cash: sheet.safehouseCost }, reward: { untargetable: true }, risk: { level: 'none' },
      }, { cash: -sheet.safehouseCost, liability: sheet.safehouseCost * 1.5, confidence: 0.95,
        basis: 'Shields low-health street from lethal hits while unable to cover the full Doc bill.' }));
    }
  }
  const exposure = Number(ch.heat_exposure || 0);
  if ((ch.indicted_at || exposure >= LAW.WATCHED_AT) && !inHole(ch) && !retainerActive(ch) && cash - LAW.RETAINER_COST >= reserve) {
    out.push(valued({
      id: 'law:retainer', kind: 'law_retainer',
      label: `Put defense counsel on retainer ($${LAW.RETAINER_COST.toLocaleString()}) to cut RICO bust risk`,
      method: 'POST', path: '/v1/law/retainer', body: {}, executable: true,
      cost: { cash: LAW.RETAINER_COST }, reward: { retainerDays: 3, convictionOddsMult: LAW.RETAINER_BUST_MULT }, risk: { level: 'none' },
    }, { cash: -LAW.RETAINER_COST, liability: Math.floor((cash + Number(ch.bank || 0)) * LAW.FORFEIT_RATE * 0.35) + LAW.RETAINER_COST, respect: 10, confidence: 0.95,
      basis: 'Active Federal Scrutiny or indictment; defense counsel retainer cuts pending RICO bust risk and forfeiture.' }));
  } else if (ch.indicted_at && Date.now() - new Date(ch.indicted_at).getTime() >= LAW.INDICT_GRACE_MS * 0.75) {
    const pleaCost = Math.floor((cash + Number(ch.bank || 0)) * LAW.PLEA_FORFEIT_RATE);
    out.push(valued({
      id: 'law:plea', kind: 'empire_growth', label: 'Enter a negotiated plea bargain',
      method: 'POST', path: '/v1/law/plea', body: {}, executable: true,
      cost: { cash: pleaCost }, reward: { avoidsFullForfeiture: true }, risk: { level: 'medium' },
    }, { cash: -pleaCost, liability: Math.floor((cash + Number(ch.bank || 0)) * LAW.FORFEIT_RATE), confidence: 0.9,
      basis: 'Caps asset forfeiture below full trial seizure when indictment grace is expiring.' }));
  }
  if (!ch.indicted_at && !hospitalized(ch) && !inHole(ch) && exposure >= LAW.INVESTIGATE_AT) {
    const bribeCost = bribeCostOf(exposure, cash + Number(ch.bank || 0));
    if (bribeCost > 0 && cash - bribeCost >= reserve) {
      out.push(valued({
        id: `law:bribe:${bribeCost}`, kind: 'law_bribe',
        label: `Pay $${bribeCost.toLocaleString()} to bury Federal case file (−${LAW.BRIBE_CLEAR} scrutiny)`,
        method: 'POST', path: '/v1/law/bribe', body: {}, executable: true,
        cost: { cash: bribeCost }, reward: { exposureCleared: LAW.BRIBE_CLEAR }, risk: { level: 'none' },
      }, { cash: -bribeCost, liability: bribeCost * 1.35 + Math.floor((cash + Number(ch.bank || 0)) * 0.08), respect: 15, confidence: 0.95,
        basis: 'Clears Bureau investigation exposure before a formal RICO indictment is filed.' }));
    }
  }
  if (hospitalized(ch)) return out;
  const lvl = levelOf(Number(ch.respect));
  if ((lvl >= 8 || cash + Number(ch.bank || 0) >= 20000) && !ch.will_business_kind) {
    out.push(valued({
      id: 'syndicate:will:trust', kind: 'empire_growth', label: 'Seal Family Trust Underworld Will',
      method: 'POST', path: '/v1/syndicate/will', body: { kind: 'trust' }, executable: true,
      cost: {}, reward: { protectsHeirInheritance: true }, risk: { level: 'none' },
    }, { liability: Math.max(2500, Math.floor((cash + Number(ch.bank || 0)) * 0.15)), respect: 1.5, confidence: 1,
      basis: 'Seals your estate into a Family Trust at zero cash cost so an unexpected death preserves maximum heir legacy.' }));
  }
  const soloHeistCd = ch.solo_heist_at ? coolLeft(ch.solo_heist_at) : ch.crew_heist_at ? 0 : coolLeft(ch.heist_at);
  if (lvl >= 5 && Number(ch.health) >= 40 && soloHeistCd <= 0) {
    const estScore = Math.max(800, lvl * 320);
    out.push(valued({
      id: 'score:solo', kind: 'empire_growth', label: 'Pull your solo daily Score',
      method: 'POST', path: '/v1/heist', body: {}, executable: true,
      cost: {}, reward: { estimatedCash: estScore }, risk: { level: 'low' },
    }, { cash: estScore * 0.75, respect: 3, confidence: 0.75,
      basis: 'Zero-nerve solo Score on an 8-hour cooldown.' }));
  }
  const brokeZeroNerve = cash <= 0 && Number(ch.bank || 0) <= 0 && Number(ch.nerve) <= 0 && !owned?.batch && !hasTimedLoop;
  const trainCd = Number(process.env.TRAIN_CD_MS ?? PACING.TRAIN_CD_MS);
  if ((cash >= reserve || brokeZeroNerve) && Number(ch.energy) >= PACING.TRAIN_ENERGY && (trainCd <= 0 || coolLeft(ch.train_at) <= 0)) {
    const stat = ['cunning', 'speed', 'muscle'].sort((a: DomainValue, b: DomainValue) => Number(ch[a] || 0) - Number(ch[b] || 0))[0];
    out.push(valued({
      id: `gym:train:${stat}`, kind: 'gym_train', label: `Train ${stat} at the gym`,
      method: 'POST', path: `/v1/train/${stat}`, body: {}, executable: true,
      cost: { energy: PACING.TRAIN_ENERGY }, reward: { stat, permanentGain: true }, risk: { level: 'none' },
    }, { respect: 1.5, confidence: 0.9,
      basis: 'Spends idle gym energy on permanent stat progression (cunning/speed/muscle) so higher-tier crimes and missions unlock instead of stalling at L1.' }));
  }
  const garageCap = CONSTANTS.GARAGE_CAP + ladderFx(acct, 'garage');
  const cars = owned?.cars || [];
  const boostCool = ch.gta_at ? coolLeft(new Date(ch.gta_at).getTime() + CONSTANTS.GTA_CD_MS) : 0;
  if ((cash >= reserve || brokeZeroNerve) && !witproActive(ch) && Number(ch.energy) >= 10 && boostCool <= 0 && cars.length < garageCap) {
    out.push(valued({
      id: 'garage:boost', kind: 'garage_manage', label: 'Boost a car for the garage',
      method: 'POST', path: '/v1/garage/boost', body: {}, executable: true,
      cost: { energy: 10 }, reward: { carRoll: true }, risk: { level: 'low' },
    }, { inventory: 450, respect: 0.8, confidence: 0.65,
      basis: 'Spends 10 energy when boost cooldown is clear to acquire getaway iron, ammo melt stock, or fence cash.' }));
  }
  const unreservedCars = cars.filter((c: DomainValue) => !c.listed && !c.pledged && !c.minted_onchain && c.race_limit == null && !c.pink_slip);
  if (!ch.getaway_car_id) {
    const cleanRide = unreservedCars.find((c: DomainValue) => Number(c.dmg || 0) < 80);
    if (cleanRide) {
      const rideName = carOf(cleanRide.model_id)?.name || cleanRide.model_id;
      out.push(valued({
        id: `garage:getaway:${cleanRide.id}`, kind: 'garage_getaway', label: `Stage ${rideName} as getaway car`,
        method: 'POST', path: `/v1/garage/${cleanRide.id}/getaway`, body: {}, executable: true,
        cost: {}, reward: { crimeSuccessBonusPct: 4, bustJailReductionPct: 35 }, risk: { level: 'low' },
      }, { respect: 1.2, confidence: 0.95,
        basis: 'Stages an unreserved garage ride as getaway car (+4% crime odds and -35% bust time on L10+ scores) at zero cash cost.' }));
    } else {
      const wrecked = unreservedCars.find((c: DomainValue) => Number(c.dmg || 0) >= 80);
      if (wrecked) {
        const rep: DomainValue = carChoiceQuote(wrecked).repair;
        if (rep.cost > 0 && cash - rep.cost >= reserve + 1500) {
          out.push(valued({
            id: `garage:repair:${wrecked.id}`, kind: 'garage_manage', label: `Repair ${carOf(wrecked.model_id)?.name || wrecked.model_id}`,
            method: 'POST', path: `/v1/garage/${wrecked.id}/repair`, body: {}, executable: true,
            cost: { cash: rep.cost }, reward: { restoresGetawayEligibility: true }, risk: { level: 'low' },
          }, { cash: -rep.cost, inventory: rep.cost, respect: 1.1, confidence: 0.85,
            basis: 'Repairs a beat-up garage car below 80% damage so it can be staged as a getaway vehicle.' }));
        }
      }
    }
  }
  let heirloomCarId: DomainValue = null;
  if (unreservedCars.length > 0) {
    const hRow = (await db.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id]).catch(() => ({ rows: [] }))).rows[0];
    heirloomCarId = hRow?.heirloom_car_id || null;
  }
  const spareCars = unreservedCars.filter((c: DomainValue) => c.id !== ch.getaway_car_id && !c.run_id && (!heirloomCarId || c.id !== heirloomCarId));
  if (spareCars.length > 0 && (ch.getaway_car_id || unreservedCars.length >= 2)) {
    const spare = spareCars[0];
    const q = carChoiceQuote(spare, { inFamily: !!owned?.gangId });
    if (Number(ch.ammo || 0) < 40 && q.melt.total > 0) {
      out.push(valued({
        id: `garage:melt:${spare.id}`, kind: 'garage_manage', label: `Melt spare ${carOf(spare.model_id)?.name || spare.model_id} for ${q.melt.total} rounds`,
        method: 'POST', path: `/v1/garage/${spare.id}/melt`, body: {}, executable: true,
        cost: {}, reward: { ammo: q.melt.total - q.melt.family }, risk: { level: 'none' },
      }, { inventory: (q.melt.total - q.melt.family) * 28, respect: 0.8, confidence: 0.95,
        basis: 'Converts a surplus unreserved car into ammunition (and family armory tithe when affiliated).' }));
    } else if (cars.length >= Math.max(2, garageCap - 1) && q.fence.net > 0) {
      out.push(valued({
        id: `garage:fence:${spare.id}`, kind: 'garage_manage', label: `Fence spare ${carOf(spare.model_id)?.name || spare.model_id} (+$${q.fence.net})`,
        method: 'POST', path: `/v1/garage/${spare.id}/fence`, body: {}, executable: true,
        cost: {}, reward: { cash: { gross: q.fence.gross, net: q.fence.net } }, risk: { level: 'none' },
      }, { cash: q.fence.net, inventory: -Math.round(q.fence.net * 0.75), confidence: 1,
        basis: 'Fences a surplus car for immediate cash and frees a garage bay for fresh boosts.' }));
    }
  }
  const incomeAssetsCount = (owned?.assets || []).filter((id: DomainValue) => ASSETS.find((a: DomainValue) => a.id === id)?.cat === OPERATIONS.INCOME_ASSET_CAT).length;
  const freeOpSlots = opSlotsOf(lvl, !!owned?.deedSeat) - ((owned?.rackets || []).length + incomeAssetsCount);
  if (freeOpSlots > 0) {
    const bestRacket = RACKETS.filter((r: DomainValue) => r.lvl <= lvl && !(owned?.rackets || []).includes(r.id))
      .sort((a: DomainValue, b: DomainValue) => b.income - a.income)[0];
    if (bestRacket && cash - bestRacket.cost >= reserve + 1000) {
      out.push(valued({
        id: `racket:buy:${bestRacket.id}`, kind: 'empire_growth', label: `Open ${bestRacket.name} racket ($${bestRacket.income}/min)`,
        method: 'POST', path: `/v1/rackets/${bestRacket.id}/buy`, body: {}, executable: true,
        cost: { cash: bestRacket.cost }, reward: { incomePerHr: bestRacket.income * 60 }, risk: { level: 'none' },
      }, { cash: -bestRacket.cost, inventory: Math.round(bestRacket.cost + bestRacket.income * 60 * 3), respect: 2, confidence: 0.95,
        basis: 'Acquires early-game passive racket income that lazy-accrues automatically with zero upkeep risk.' }));
    }
  } else if ((owned?.rackets || []).length > 0) {
    for (const rId of (owned.rackets || [])) {
      const curLvl = Number(owned?.racketLevels?.[rId] || 0);
      if (curLvl >= RACKET_EMPIRE.UP_MAX) continue;
      const upCost = racketUpgradeCost(rId, curLvl);
      const rSpec = RACKETS.find((r: DomainValue) => r.id === rId);
      if (rSpec && upCost > 0 && cash - upCost >= reserve + 2500) {
        out.push(valued({
          id: `racket:upgrade:${rId}`, kind: 'empire_growth', label: `Upgrade ${rSpec.name} racket (Lv ${curLvl + 1})`,
          method: 'POST', path: `/v1/rackets/${rId}/upgrade`, body: {}, executable: true,
          cost: { cash: upCost }, reward: { nextLevel: curLvl + 1 }, risk: { level: 'none' },
        }, { cash: -upCost, inventory: Math.round(upCost * 1.12), respect: 1, confidence: 0.9,
          basis: 'Compounds existing racket passive accrual from surplus pocket cash.' }));
        break;
      }
    }
  }
  if (lvl >= 5 && !ch.path && cash - CONSTANTS.PATH_FIRST_COST >= reserve + 2000) {
    const chosenPath = policy?.archetype === 'quartermaster_smuggler' ? 'wheel'
      : policy?.archetype === 'capo_recruiter' ? 'shadow'
      : 'ledger';
    out.push(valued({
      id: `character:path:${chosenPath}`, kind: 'empire_growth', label: `Declare ${chosenPath} Path`,
      method: 'POST', path: '/v1/path', body: { path: chosenPath }, executable: true,
      cost: { cash: CONSTANTS.PATH_FIRST_COST }, reward: { path: chosenPath }, risk: { level: 'none' },
    }, { cash: -CONSTANTS.PATH_FIRST_COST, inventory: CONSTANTS.PATH_FIRST_COST, respect: 3, confidence: 0.95,
      basis: 'Declares initial character Path from surplus cash (never spends $OMR to switch).' }));
  }
  const skillSet = owned?.skills instanceof Set ? owned.skills : new Set(owned?.skills || []);
  const skillSpent = [...skillSet].reduce((a: DomainValue, id: DomainValue) => a + (skillOf(id)?.cost || 0), 0);
  const skillPts = Math.min(20, Math.floor(lvl / SKILLS.LVL_PER_POINT))
    + Math.min(SKILLS.PRESTIGE_POINT_MAX, Math.floor(Number(acct?.prestige || 0) / SKILLS.PRESTIGE_PER_POINT))
    - skillSpent;
  if (lvl >= 4 && skillPts >= 1 && skillSet.size < SKILLS.TREE.length) {
    const prefOrder = ['pack_mule', 'fast_talker', 'bruiser', 'fence_network', ...SKILLS.TREE.map((s: DomainValue) => s.id)];
    const seenIds = new Set<DomainValue>();
    for (const sId of prefOrder) {
      if (seenIds.has(sId)) continue;
      seenIds.add(sId);
      const s = skillOf(sId);
      if (!s || skillSet.has(s.id) || s.cost > skillPts) continue;
      if (s.tier > 1) {
        const prereq = SKILLS.TREE.find((x: DomainValue) => x.branch === s.branch && x.tier === s.tier - 1);
        if (prereq && !skillSet.has(prereq.id)) continue;
      }
      out.push(valued({
        id: `character:skill:${s.id}`, kind: 'empire_growth', label: `Learn ${s.name} skill`,
        method: 'POST', path: `/v1/skills/${s.id}`, body: {}, executable: true,
        cost: {}, reward: { skill: s.id }, risk: { level: 'none' },
      }, { respect: 3.5 * s.cost, confidence: 1,
        basis: 'Spends derived level skill points on permanent passive bonuses at zero cash cost.' }));
      break;
    }
  }
  const missionCd = Number(process.env.MISSION_CD_MS ?? PACING.MISSION_CD_MS);
  if (lvl >= 2 && (missionCd <= 0 || coolLeft(ch.mission_at) <= 0)) {
    const doneSet = owned?.missionsDone instanceof Set
      ? owned.missionsDone
      : new Set((await db.query('SELECT mission_id FROM missions_done WHERE character_id=$1', [ch.id])).rows.map((r: DomainValue) => r.mission_id));
    const readyMission = MISSIONS.find((m: DomainValue) => !doneSet.has(m.id)
      && !REQUIRED_PUZZLE_MISSIONS.includes(m.id)
      && missionReadiness(ch, m, owned, { isAgent: Boolean(acct?.agent_flag) }).available);
    if (readyMission) {
      const mCash = Number(readyMission.reward?.cash || 0);
      const mRep = Math.round(Number(readyMission.reward?.respect || 0) * PACING.MISSION_RESPECT_MULT);
      out.push(valued({
        id: `mission:${readyMission.id}`, kind: 'empire_growth', label: `Complete mission: ${readyMission.name}`,
        method: 'POST', path: `/v1/missions/${readyMission.id}`, body: {}, executable: true,
        cost: {}, reward: { cash: { gross: mCash, net: mCash }, respect: mRep }, risk: { level: 'none' },
      }, { cash: mCash, respect: mRep, confidence: 1,
        basis: 'Guaranteed once-per-generation Family mission payout whose stat and firepower prerequisites are already met.' }));
    }
  }
  const ownedAssetSet = new Set(owned?.assets || []);
  const nextAsset: DomainValue = ASSETS.find((a: DomainValue) => !ownedAssetSet.has(a.id)
    && a.cat !== OPERATIONS.INCOME_ASSET_CAT
    && (a.id === 'beater' || (lvl >= 10 && a.price <= 75000)));
  if (nextAsset) {
    const assetCost = nextAsset.price + Math.ceil(nextAsset.price * 0.01) * 2;
    const buffer = nextAsset.id === 'beater' ? 2500 : 10000;
    if (cash - assetCost >= reserve + buffer) {
      out.push(valued({
        id: `shop:asset:${nextAsset.id}`, kind: 'shop_buy_asset', label: `Buy ${nextAsset.name} (+${nextAsset.cargo || 0} trunk, +${nextAsset.boost || 0} ${nextAsset.stat})`,
        method: 'POST', path: `/v1/assets/${nextAsset.id}/buy`, body: {}, executable: true,
        cost: { cash: assetCost }, reward: { cargoBonus: nextAsset.cargo || 0, statBonus: { [String(nextAsset.stat)]: nextAsset.boost || 0 } }, risk: { level: 'none' },
      }, { cash: -assetCost, inventory: Math.floor(nextAsset.price * 0.8), respect: 2, confidence: 0.9,
        basis: 'Expands trunk capacity and core stats using surplus pocket cash while preserving 80% liquidation value.' }));
    }
  }
  const ownedGunSet = new Set(owned?.guns || []);
  const curFp = gunObjOf(ch.gun)?.fp || 0;
  const bestOwnedGun = (owned?.guns || [])
    .map((id: DomainValue) => gunObjOf(id))
    .filter((g): g is NonNullable<typeof g> => Boolean(g))
    .sort((a, b) => b.fp - a.fp)[0];
  if (bestOwnedGun && bestOwnedGun.fp > curFp) {
    out.push(valued({
      id: `shop:gun:equip:${bestOwnedGun.id}`, kind: 'empire_growth', label: `Equip ${bestOwnedGun.name} (${bestOwnedGun.fp} firepower)`,
      method: 'POST', path: `/v1/armory/gun/${bestOwnedGun.id}/equip`, body: {}, executable: true,
      cost: {}, reward: { firepower: bestOwnedGun.fp }, risk: { level: 'none' },
    }, { respect: 2, confidence: 1, basis: 'Equips owned higher-firepower iron for missions and defense at zero cost.' }));
  } else {
    const nextGun = GUNS.find((g) => !ownedGunSet.has(g.id) && g.fp > curFp && Number(ch.cb || 0) >= g.crates);
    if (nextGun) {
      const gunPrice = Math.floor(nextGun.cash * npcMult({ owned }, 'armorer', 1, UNDERWORLD.FX.GUN_MULT));
      const buffer = ownedGunSet.size === 0 ? 2500 : 8000;
      if (cash - gunPrice >= reserve + buffer) {
        out.push(valued({
          id: `shop:gun:${nextGun.id}`, kind: 'shop_buy_gun', label: `Buy ${nextGun.name} (+${nextGun.fp} firepower)`,
          method: 'POST', path: `/v1/armory/gun/${nextGun.id}/buy`, body: {}, executable: true,
          cost: { cash: gunPrice, cb: nextGun.crates }, reward: { firepower: nextGun.fp, autoEquip: !ch.gun }, risk: { level: 'none' },
        }, { cash: -gunPrice, inventory: gunPrice, respect: 1.5, confidence: 0.9,
          basis: 'Upgrades iron firepower for Family missions and defense.' }));
      }
    }
  }
  const curVest = VESTS.find((v) => v.id === ch.vest);
  const curVestMult = curVest ? curVest.mult : 1;
  const omrBal = Number(acct?.omr || 0);
  const cashVest = VESTS.find((v) => (v.cash ?? 0) > 0 && !(v.omr > 0)
    && v.mult > curVestMult && lvl >= (v.lvl || 1)
    && Number(ch.cb || 0) >= (v.crates || 0)
    && cash - (v.cash ?? 0) >= reserve + 8000);
  const nextVest = cashVest || VESTS.find((v) => v.omr > 0 && v.mult > curVestMult && omrBal >= v.omr + 30);
  if (nextVest) {
    const vestCash = nextVest.cash ?? 0;
    const isCashVest = vestCash > 0 && !(nextVest.omr > 0);
    out.push(valued({
      id: `shop:vest:${nextVest.id}`, kind: 'empire_growth', label: `Equip ${nextVest.name}`,
      method: 'POST', path: `/v1/armory/vest/${nextVest.id}`, body: {}, executable: true,
      cost: isCashVest ? { cash: vestCash, cb: nextVest.crates || 0 } : { omr: nextVest.omr },
      reward: { damageMult: nextVest.mult }, risk: { level: 'none' },
    }, { cash: isCashVest ? -vestCash : 0, inventory: isCashVest ? vestCash : 0, respect: 2.5, confidence: 0.9,
      basis: isCashVest ? 'Stitches cash-and-crate street body armor to raise lethal BTK survival.' : 'Spends surplus earned $OMR on protective body armor.' }));
  }
  const isPool = (typeof (db as DomainValue)?.connect === 'function' || (db as DomainValue)?.isSingleClient === false)
    && typeof (db as DomainValue)?.release !== 'function';
  const needBoats = lvl >= PORT.MIN_LEVEL;
  const fp = flashpointOf();
  const fpLvl = levelOf(Number(ch.respect));
  const needCoop = fpLvl >= 3 && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch);
  let boats: DomainValue[] = [];
  let preloadedCoopRows: Array<{ role_id: string; account_id: string; settled: boolean }> = [];
  const loadBoats = () => db.query(
    'SELECT id, kind, rarity, hull, engine, run_route, run_until, rendezvous FROM boats WHERE character_id=$1 AND NOT minted_onchain AND NOT listed ORDER BY id',
    [ch.id]).then((r: DomainValue) => r.rows);
  const loadCoop = () => db.query(
    'SELECT role_id, account_id, settled FROM flashpoint_contributions WHERE slot=$1',
    [fp.slot]).then((r: DomainValue) => r.rows as Array<{ role_id: string; account_id: string; settled: boolean }>);
  if (isPool && needBoats && needCoop) {
    [boats, preloadedCoopRows] = await Promise.all([loadBoats(), loadCoop()]);
  } else {
    if (needBoats) boats = await loadBoats();
    if (needCoop) preloadedCoopRows = await loadCoop();
  }
  if (needBoats) {
    const arrivedBoat = boats.find((b) => b.run_until && new Date(b.run_until).getTime() <= Date.now());
    if (arrivedBoat) {
      if (ch.loc === PORT.DISTRICT && !witproActive(ch)) {
        const needCrates = Number(ch.cb || 0) < 6;
        out.push(valued({
          id: `port:collect:${arrivedBoat.id}`, kind: 'empire_growth',
          label: needCrates ? 'Land offshore precursors & contraband crates' : 'Collect arrived smuggling run',
          method: 'POST', path: `/v1/port/collect/${arrivedBoat.id}`,
          body: needCrates ? { precursors: true } : {}, executable: true,
          cost: {}, reward: needCrates ? { cratesAndPrecursors: true } : { contrabandLanding: true }, risk: { level: 'medium' },
        }, { cash: needCrates ? 4500 : 8500, respect: 2, confidence: 0.85,
          basis: needCrates ? 'Replenishes scarce contraband crates and Kitchen precursors from an arrived boat.' : 'Collects completed maritime smuggling run at the Docks.' }));
      } else if (!witproActive(ch) && cash - travelFare >= reserve && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY) {
        out.push(valued({
          id: `port:travel:collect:${arrivedBoat.id}`, kind: 'arbitrage_travel',
          label: 'Travel to the Docks to collect arrived boat',
          method: 'POST', path: `/v1/travel/${PORT.DISTRICT}`, body: {}, executable: true,
          cost: { cash: travelFare, energy: CONSTANTS.TRAVEL_ENERGY }, reward: { arrivedBoat: arrivedBoat.id }, risk: { level: 'none' },
        }, { cash: 6000 - travelFare, confidence: 0.85, basis: 'Travels to the Docks to unload an arrived smuggling vessel.' }));
      }
    } else if (ch.loc === PORT.DISTRICT && !witproActive(ch) && Number(ch.contraband || 0) > 0) {
      const bookVal = Math.floor(Number(ch.contraband || 0));
      out.push(valued({
        id: 'port:fence', kind: 'empire_growth', label: 'Fence warehoused contraband at the Docks',
        method: 'POST', path: '/v1/port/fence', body: {}, executable: true,
        cost: {}, reward: { bookValue: bookVal }, risk: { level: 'low' },
      }, { cash: bookVal, confidence: 0.9, basis: 'Converts warehoused Port contraband into pocket cash.' }));
    } else if (!boats.length && (policy?.archetype === 'quartermaster_smuggler' || (lvl >= 10 && Number(ch.cb || 0) < 3))) {
      const dinghy = PORT.BOATS[0];
      if (dinghy && cash - dinghy.cost >= reserve + 5000) {
        if (ch.loc === PORT.DISTRICT) {
          out.push(valued({
            id: `port:boat:${dinghy.id}`, kind: 'empire_growth', label: `Buy ${dinghy.name} at the Boatyard`,
            method: 'POST', path: `/v1/port/boat/${dinghy.id}`, body: {}, executable: true,
            cost: { cash: dinghy.cost }, reward: { hold: dinghy.hold, speed: dinghy.speed }, risk: { level: 'low' },
          }, { cash: -dinghy.cost, inventory: Math.floor(dinghy.cost * 0.75), respect: 3, confidence: 0.9,
            basis: 'Opens maritime smuggling and contraband crate supply at the Docks.' }));
        } else if (!witproActive(ch) && policy?.archetype === 'quartermaster_smuggler' && cash >= travelFare && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY) {
          out.push(valued({
            id: 'port:travel:buy', kind: 'arbitrage_travel', label: 'Travel to the Docks to commission a boat',
            method: 'POST', path: `/v1/travel/${PORT.DISTRICT}`, body: {}, executable: true,
            cost: { cash: travelFare, energy: CONSTANTS.TRAVEL_ENERGY }, reward: { target: PORT.DISTRICT }, risk: { level: 'none' },
          }, { cash: 1500, confidence: 0.85, basis: 'Positions smuggler archetype at the Docks boatyard.' }));
        }
      }
    } else if (ch.loc === PORT.DISTRICT && !witproActive(ch)) {
      const docked = boats.find((b) => !b.run_until && !b.rendezvous);
      if (docked) {
        const spec = boatOf(docked.kind);
        const hold = effHold(docked, spec), speed = effSpeed(docked, spec);
        const nowTs = Date.now();
        const refill = ch.port_at ? (nowTs - new Date(ch.port_at).getTime()) / 86400000 * PORT.SUPPLY_CAP_DAY : PORT.SUPPLY_CAP_DAY;
        const used = Math.max(0, Number(ch.port_used || 0) - Math.max(0, refill));
        const supplyLeft = Math.max(0, Math.floor(PORT.SUPPLY_CAP_DAY - used));
        const route = [...PORT.ROUTES].reverse().find((r) =>
          lvl >= r.minLvl && speed >= r.minSpeed && hold * r.buy <= supplyLeft && cash - hold * r.buy >= reserve + 1500);
        if (route) {
          const runCost = hold * route.buy;
          const grossGain = hold * (route.sell - route.buy);
          out.push(valued({
            id: `port:run:${docked.id}:${route.id}`, kind: 'empire_growth', label: `Sail ${spec?.name || docked.kind} on ${route.name}`,
            method: 'POST', path: `/v1/port/run/${docked.id}`, body: { route: route.id, escort: false }, executable: true,
            cost: { cash: runCost }, reward: { projectedMargin: grossGain }, risk: { level: 'medium' },
          }, { cash: -runCost, inventory: runCost + Math.floor(grossGain * 0.7), respect: 2, confidence: 0.8,
            basis: 'Launches a docked smuggling vessel within the daily offshore supply cap.' }));
        }
      }
    }
  }
  if ((owned?.guns || []).length > 0 && Number(ch.ammo || 0) < 25 && cash - 2000 >= reserve + 2500) {
    out.push(valued({
      id: 'shop:ammo', kind: 'shop_buy_ammo', label: 'Buy 50 rounds of ammunition',
      method: 'POST', path: '/v1/armory/ammo', body: {}, executable: true,
      cost: { cash: 2000 }, reward: { ammo: 50 }, risk: { level: 'none' },
    }, { cash: -2000, inventory: 1850, respect: 1, confidence: 0.9,
      basis: 'Stocks baseline ammunition for self-defense and mission readiness from surplus cash.' }));
  }
  let queuedFpTravel = false;
  if (Number(ch.flashpoint_claimed_slot || 0) < fp.slot) {
    const lvl = levelOf(Number(ch.respect));
    const surgeCash = Math.min(FLASHPOINT.SURGE_CAP, FLASHPOINT.SURGE_BASE + lvl * FLASHPOINT.SURGE_PER_LVL);
    const workedWindow = Boolean(
      ch.street_action_at
      && (Number(ch.crime_puzzle_revision || 0) > 0 || Number(ch.trade_rep || 0) > 0)
      && new Date(ch.street_action_at).getTime() >= Date.parse(fp.startsAt),
    );
    if (ch.loc === fp.districtId && workedWindow && !witproActive(ch)) {
      out.push(valued({
        id: 'flashpoint:claim', kind: 'flashpoint_claim', label: `Claim ${fp.title} Flashpoint surge`,
        method: 'POST', path: '/v1/streets/flashpoint/claim', body: {}, executable: true,
        cost: {}, reward: { cash: { gross: surgeCash, net: surgeCash } },
        risk: { level: 'none' },
      }, { cash: surgeCash, confidence: 1,
        basis: 'Guaranteed once-per-2h-window Flashpoint surge payout after working a street job in the active district.' }));
    } else if (ch.loc !== fp.districtId
      && !witproActive(ch)
      && Number(ch.nerve) >= 2
      && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY
      && cash - travelFare >= reserve
      && surgeCash > travelFare * 2) {
      queuedFpTravel = true;
      out.push(valued({
        id: `flashpoint:travel:${fp.districtId}`, kind: 'flashpoint_travel',
        label: `Travel to ${fp.districtName} for ${fp.title}`,
        method: 'POST', path: `/v1/travel/${fp.districtId}`, body: {}, executable: true,
        cost: { cash: travelFare, energy: CONSTANTS.TRAVEL_ENERGY },
        reward: { unlocksFlashpointCash: surgeCash }, risk: { level: 'low' },
      }, { cash: Math.round((surgeCash - travelFare) * 0.25), confidence: 0.8,
        basis: 'Travels to the active 2-hour Flashpoint district so the next street job unlocks its surge payout and +20% Inside Tip drop rate.' }));
    }
  }
  if (needCoop) {
    const coopRows = preloadedCoopRows;
    const coopSettled = coopRows.some((r) => Boolean(r.settled));
    const alreadyInCoop = coopRows.some((r) => String(r.account_id) === String(ch.account_id));
    if (!coopSettled && !alreadyInCoop) {
      const taken = new Set(coopRows.map((r) => String(r.role_id)));
      const openRoles = FLASHPOINT_ROLES.filter((r) => !taken.has(r.id));
      if (openRoles.length > 0) {
        const seatTie = (roleId: string) =>
          crypto.createHash('sha256').update(`${ch.account_id}:${fp.slot}:${roleId}`).digest().readUInt32BE(0);
        const bestRole = [...openRoles].sort((a, b) =>
          (Number(ch[b.stat] || 5) - Number(ch[a.stat] || 5)) || (seatTie(a.id) - seatTie(b.id)))[0];
        const nextCrew = coopRows.length + 1;
        const completesFullCrew = nextCrew >= FLASHPOINT_ROLES.length;
        const estShare = Math.round(((36_000 + nextCrew * 12_000) * (completesFullCrew ? 1.25 : 1)) / Math.max(2, nextCrew));
        const estRespect = completesFullCrew ? 28 : 16;
        if (ch.loc === fp.districtId && Number(ch.nerve) >= FLASHPOINT_COOP_NERVE) {
          out.push(valued({
            id: `flashpoint:coop:${bestRole.id}`, kind: 'flashpoint_coop_join',
            label: `Join ${fp.title} Flashpoint Co-op as ${bestRole.name} (${coopRows.length}/${FLASHPOINT_ROLES.length} seats)`,
            method: 'POST', path: '/v1/flashpoints/coop/join', body: { roleId: bestRole.id }, executable: true,
            cost: { nerve: FLASHPOINT_COOP_NERVE },
            reward: { cash: { gross: estShare, net: estShare }, respect: estRespect },
            risk: { level: 'low' },
          }, { cash: estShare, respect: estRespect, confidence: coopRows.length >= 1 ? 0.92 : 0.72,
            basis: 'Asynchronous 2-hour district Flashpoint Co-op seat; 4th seat triggers an immediate 1.25x full-crew payout and Hot Drop pity.' }));
        } else if (!queuedFpTravel
          && ch.loc !== fp.districtId
          && Number(ch.nerve) >= FLASHPOINT_COOP_NERVE
          && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY
          && cash - travelFare >= reserve
          && estShare > travelFare * 2) {
          out.push(valued({
            id: `flashpoint:travel:${fp.districtId}`, kind: 'flashpoint_travel',
            label: `Travel to ${fp.districtName} for ${fp.title} Co-op`,
            method: 'POST', path: `/v1/travel/${fp.districtId}`, body: {}, executable: true,
            cost: { cash: travelFare, energy: CONSTANTS.TRAVEL_ENERGY },
            reward: { unlocksFlashpointCash: estShare }, risk: { level: 'low' },
          }, { cash: Math.round((estShare - travelFare) * 0.35), confidence: 0.78,
            basis: 'Travels to the active 2-hour Flashpoint district to claim an open asynchronous co-op heist seat.' }));
        }
      }
    }
  }
  return out;
}

async function syndicateActions(db: Queryable, ch: CharacterRecord, policy: DomainValue, acct: DomainValue = null, roundsSummary: DomainValue = {}) {
  const out: DomainValue[] = [];
  const isPool = (typeof (db as DomainValue)?.connect === 'function' || (db as DomainValue)?.isSingleClient === false)
    && typeof (db as DomainValue)?.release !== 'function';
  const travelFare = Number(roundsSummary.travelFare ?? CONSTANTS.TRAVEL_COST);
  const actorFree = !jailed(ch) && !hospitalized(ch) && !safeHoused(ch);
  const actorFreeNoWitpro = actorFree && !witproActive(ch);
  const actorLvl = levelOf(Number(ch.respect || 0));
  const pocketCash = Number(ch.cash || 0);
  const bankCash = Number(ch.bank || 0);
  const liquidWealth = pocketCash + bankCash;
  const megaReserve = Number(policy?.cashReserve || 1000);
  const reserve = Number(policy?.cashReserve || POLICY.cashReserve);
  const crewHeistCd = ch.crew_heist_at ? coolLeft(ch.crew_heist_at) : ch.solo_heist_at ? 0 : coolLeft(ch.heist_at);

  const runGroup = async <T extends readonly (() => Promise<DomainValue>)[]>(fns: T): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> => {
    if (isPool) return Promise.all(fns.map((fn) => fn())) as Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }>;
    const res: DomainValue[] = [];
    for (const fn of fns) res.push(await fn());
    return res as unknown as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
  };

  const [
    tributeRow,
    b2bRows,
    escRow,
    myConcBids,
    concRow,
    retainers,
    activeHeist,
    buildingMega,
    cashAuc,
    insRow,
    mh,
    rico,
  ] = await runGroup([
    () => db.query('SELECT pending_cash FROM syndicate_tribute WHERE recruiter_account=$1', [ch.account_id]).then((r: DomainValue) => r.rows[0]),
    () => (actorFreeNoWitpro
      ? db.query(
        `SELECT id, item_kind, qty, price FROM business_b2b_orders
          WHERE status='open' AND district=$1 AND buyer_account <> $2
          ORDER BY price DESC LIMIT 5`,
        [ch.loc, ch.account_id],
      ).then((r: DomainValue) => r.rows)
      : Promise.resolve([])),
    () => (actorFreeNoWitpro && Number(ch.energy) >= 10
      ? db.query(
        `SELECT cc.convoy_id, cc.escort_reward, cv.destination
           FROM convoy_contracts cc
           JOIN convoys cv ON cv.id = cc.convoy_id AND cv.status = 'transit' AND cv.arrives_at > now()
          WHERE cv.origin = $1 AND cc.escort_reward > 0 AND cc.escort_id IS NULL AND cc.shipper_id <> $2
            AND NOT EXISTS (
              SELECT 1 FROM convoy_ambushes ca
               WHERE ca.convoy_id = cc.convoy_id AND ca.character_id = $2
            )
          ORDER BY cc.escort_reward DESC LIMIT 1`,
        [ch.loc, ch.id],
      ).then((r: DomainValue) => r.rows[0])
      : Promise.resolve(undefined)),
    () => (actorFree
      ? db.query(
        `SELECT b.concession_id, b.amount, m.settled_at, m.closes_at, top.account_id AS top_account_id
           FROM cash_auction_bids b
           LEFT JOIN municipal_concessions m ON m.id = b.concession_id
           LEFT JOIN (
             SELECT DISTINCT ON (concession_id) concession_id, account_id
               FROM cash_auction_bids
              ORDER BY concession_id, amount DESC, updated_at ASC
           ) top ON top.concession_id = b.concession_id
          WHERE b.account_id = $1 AND (b.bidder_character IS NULL OR b.bidder_character = $2)`,
        [ch.account_id, ch.id],
      ).then((r: DomainValue) => r.rows)
      : Promise.resolve([])),
    () => (actorFree
      ? db.query(
        `SELECT id, kind, winning_bid, holder_account FROM municipal_concessions
          WHERE district=$1 AND closes_at > now() AND settled_at IS NULL
          ORDER BY winning_bid ASC LIMIT 1`,
        [ch.loc],
      ).then((r: DomainValue) => r.rows[0])
      : Promise.resolve(undefined)),
    () => (acct?.agent_flag && actorFreeNoWitpro
      ? db.query(
        `SELECT id, employer_name, duty, district, reward
           FROM agent_retainers
          WHERE status = 'open'
            AND employer_account <> $1
            AND (target_agent_account IS NULL OR target_agent_account = $1 OR created_at <= $2)
          ORDER BY reward DESC, created_at ASC
          LIMIT 3`,
        [ch.account_id, new Date(Date.now() - 30 * 60 * 1000)],
      ).then((r: DomainValue) => r.rows)
      : Promise.resolve([])),
    () => (acct?.agent_flag && actorFreeNoWitpro && crewHeistCd <= 0
      ? db.query(
        `SELECT h.id, h.job, h.created_at, h.async_window, m.role, m.committed_until
           FROM crew_heist_members m
           JOIN crew_heists h ON h.id = m.heist_id
          WHERE m.character_id = $1 AND h.status = 'planning'
          LIMIT 1`,
        [ch.id],
      ).then((r: DomainValue) => r.rows[0])
      : Promise.resolve(undefined)),
    () => (acct?.agent_flag && actorFreeNoWitpro && pocketCash >= megaReserve + 150_000 && actorLvl >= 20
      ? cachedCityRead(db, 'megaproject:building', () =>
        db.query("SELECT id, target, progress FROM megaprojects WHERE status='building' LIMIT 1")
          .then((r: DomainValue) => r.rows[0]).catch(() => undefined))
      : Promise.resolve(undefined)),
    () => (acct?.agent_flag && actorFreeNoWitpro && actorLvl >= 20 && pocketCash >= 2_500_000 && !roundsSummary?.isHouseAgent
      ? cachedCityRead(db, 'auction:cash:board', () => cashAuctionBoard(db as DomainValue, ch.account_id).catch(() => null))
      : Promise.resolve(null)),
    () => (acct?.agent_flag && actorFreeNoWitpro && actorLvl >= 25 && pocketCash + bankCash >= 2_500_000
      ? db.query('SELECT loadout_insured_until FROM character_tactical_state WHERE actor_id=$1', [String(ch.id)])
        .then((r: DomainValue) => r.rows[0]).catch(() => undefined)
      : Promise.resolve(undefined)),
    () => (actorFreeNoWitpro && pocketCash >= reserve
      ? manhuntBoard(db, ch.account_id, {
        ch,
        owned: roundsSummary.owned,
        ...(Array.isArray(roundsSummary.innerCircleDistricts) ? { innerCircleDistricts: roundsSummary.innerCircleDistricts } : {}),
        ...('spouseAccountId' in roundsSummary ? { spouseAccountId: roundsSummary.spouseAccountId } : {}),
      })
      : Promise.resolve(null)),
    () => (actorFreeNoWitpro && pocketCash >= reserve
      ? ricoBoard(db, ch.account_id, { ch, acct, owned: roundsSummary.owned, skipConsigliere: true })
      : Promise.resolve(null)),
  ] as const);

  const row = tributeRow;
  const pending = Math.max(0, Math.floor(Number(row?.pending_cash || 0)));
  if (pending > 0 && !jailed(ch) && !safeHoused(ch) && !witproActive(ch)) {
    out.push(valued({
      id: 'syndicate:claim', kind: 'syndicate_claim', label: `Claim $${pending} syndicate street-tax tribute`,
      method: 'POST', path: '/v1/syndicate/claim', body: {}, executable: true,
      cost: {}, reward: { cash: { gross: pending, net: pending } }, risk: { level: 'none' },
    }, { cash: pending, confidence: 1, basis: 'Exact accrued street-tax rebate from qualified recruits.' }));
  }
  if (Number(roundsSummary.unclaimedCityIntelCount || 0) > 0 && actorFreeNoWitpro) {
    out.push(valued({
      id: 'syndicate:city-intel', kind: 'empire_growth', label: 'Extract City 1.5 Intel (−8 Heat + Inside Tip)',
      method: 'POST', path: '/v1/syndicate/city-intel', body: {}, executable: true,
      cost: {}, reward: { heatCleared: 8, insideTipMinutes: 30 }, risk: { level: 'none' },
    }, { liability: 1200, respect: 2.5, confidence: 1,
      basis: 'Converts completed City 1.5 case or encounter intel into -8 Heat and a 30-minute Inside Tip crime boost.' }));
  }
  if (actorFree) {
    const ownedCargo = roundsSummary.cargo || {};
    const b2bReserve = Number(policy?.cashReserve || POLICY.cashReserve);
    let b2bEmitted = false;
    for (const ord of b2bRows) {
      const qty = Number(ord.qty || 0);
      if (qty <= 0) continue;
      const canFill = ord.item_kind === 'stock_any'
        ? STOCKABLE_GOODS.some((g: string) => Number(ownedCargo[g] || 0) >= qty)
        : Number(ownedCargo[ord.item_kind] || 0) >= qty;
      if (!canFill) continue;
      const net = Number(ord.price) - Math.ceil(Number(ord.price) * 0.03);
      out.push(valued({
        id: `b2b:fill:${ord.id}`, kind: 'empire_growth', label: `Fill B2B front supply order (+$${net})`,
        method: 'POST', path: `/v1/business/b2b/${ord.id}/fill`, body: {}, executable: true,
        cost: {}, reward: { cash: { gross: Number(ord.price), net } }, risk: { level: 'none' },
      }, { cash: net, confidence: 1, basis: 'Delivers held trunk cargo into an escrowed local B2B front supply order.' }));
      b2bEmitted = true;
      break;
    }
    if (!b2bEmitted && b2bRows.length > 0 && Number(ch.cash) >= b2bReserve + 5000) {
      const blk = priceBlock();
      const liqRows = (await db.query(
        'SELECT good_id, bought FROM goods_market_liquidity WHERE price_block=$1 AND district=$2',
        [blk, ch.loc],
      )).rows;
      const isAgent = Boolean(acct?.agent_flag);
      const shopCap = Math.max(0, Number(GOODS_MARKET.STOCK_PER_BLOCK || 250) - (isAgent ? Number(GOODS_MARKET.HUMAN_RESERVE_UNITS || 0) : 0));
      const localStockMap = new Map<string, number>();
      for (const lr of liqRows) {
        localStockMap.set(String(lr.good_id), Math.max(0, shopCap - Number(lr.bought || 0)));
      }
      const usedCargo = Object.values(ownedCargo).reduce((s: number, q: DomainValue) => s + Number(q || 0), 0);
      const freeTrunk = Math.max(0, Number(roundsSummary.cargoCap ?? 20) - usedCargo);
      for (const ord of b2bRows) {
        const qty = Number(ord.qty || 0);
        if (qty <= 0) continue;
        const canFill = ord.item_kind === 'stock_any'
          ? STOCKABLE_GOODS.some((g: string) => Number(ownedCargo[g] || 0) >= qty)
          : Number(ownedCargo[ord.item_kind] || 0) >= qty;
        if (canFill) continue;
        const candidateGoods = (ord.item_kind === 'stock_any' ? [...STOCKABLE_GOODS] : [String(ord.item_kind)])
          .filter((g: string) => STOCKABLE_GOODS.includes(g)
            && actorLvl >= goodMinLevelOf(g)
            && (localStockMap.has(g) ? (localStockMap.get(g) || 0) : shopCap) >= qty)
          .sort((a: string, b: string) =>
            goodsBuyQuote(a, ch.loc, qty, roundsSummary.owned || {}, blk).total
            - goodsBuyQuote(b, ch.loc, qty, roundsSummary.owned || {}, blk).total);
        const goodId = candidateGoods[0];
        if (!goodId) continue;
        const haveQty = Math.max(0, Math.floor(Number(ownedCargo[goodId] || 0)));
        const buyQty = Math.max(1, qty - haveQty);
        if (freeTrunk < buyQty) continue;
        const fullCost = goodsBuyQuote(goodId, ch.loc, qty, roundsSummary.owned || {}, blk).total;
        const buyCost = goodsBuyQuote(goodId, ch.loc, buyQty, roundsSummary.owned || {}, blk).total;
        const net = Number(ord.price) - Math.ceil(Number(ord.price) * 0.03);
        if (Number(ch.cash) - buyCost < b2bReserve || net <= buyCost + 500 || net <= fullCost + 500) continue;
        const profit = net - fullCost;
        out.push(valued({
          id: `b2b:source:${ord.id}:${goodId}`,
          kind: 'restock_buy',
          label: `Buy ${buyQty} ${goodId} to fill local B2B order (+$${profit})`,
          method: 'POST',
          path: '/v1/goods/buy',
          body: { goodId, qty: buyQty },
          executable: true,
          cost: { cash: buyCost },
          reward: { planCash: profit, b2bOrderId: ord.id },
          risk: { level: 'low', priceBlock: 'current' },
        }, {
          cash: profit,
          confidence: 0.85,
          basis: 'Sources local shop stock to fill a profitable escrowed B2B supply order in the same district on the next turn.',
        }));
        break;
      }
    }
    if (!witproActive(ch) && Number(ch.energy) >= 10) {
      const esc = escRow;
      if (esc) {
        const net = Number(esc.escort_reward) - Math.ceil(Number(esc.escort_reward) * 0.03);
        out.push(valued({
          id: `convoy:escort:${esc.convoy_id}`, kind: 'empire_growth', label: `Ride escort on convoy to ${esc.destination} (+$${net})`,
          method: 'POST', path: `/v1/convoy/${esc.convoy_id}/escort`, body: {}, executable: true,
          cost: { energy: 10 }, reward: { cash: { gross: Number(esc.escort_reward), net } }, risk: { level: 'low' },
        }, { cash: net, respect: 1.5, confidence: 0.95, basis: 'Claims an escrowed outrider escort bounty on a departing convoy in your district.' }));
      }
    }
    let refundable = 0;
    for (const mb of myConcBids) {
      // Only already-settled rows (winner's bid is deleted on settlement) or outbid rows are refundable;
      // the winning bidder of a closed-but-unsettled auction must not be offered a doomed 400 refund loop.
      if (mb.settled_at) {
        refundable += Math.floor(Number(mb.amount || 0));
        continue;
      }
      if (mb.top_account_id && mb.top_account_id !== ch.account_id) {
        refundable += Math.floor(Number(mb.amount || 0));
      }
    }
    if (!witproActive(ch) && refundable > 0) {
      out.push(valued({
        id: 'concession:refund', kind: 'empire_growth', label: `Claim $${refundable} outbid charter refund`,
        method: 'POST', path: '/v1/concessions/claim-refund', body: {}, executable: true,
        cost: {}, reward: { cash: { gross: refundable, net: refundable } }, risk: { level: 'none' },
      }, { cash: refundable, confidence: 1,
        basis: 'Recovers outbid or settled municipal concession escrow directly into pocket cash.' }));
    }
    const conc = concRow;
    const rsv = Number(policy?.cashReserve || POLICY.cashReserve);
    if (!witproActive(ch) && conc && conc.holder_account !== ch.account_id && actorLvl >= 15) {
      const [top, myPrior] = await runGroup([
        () => db.query('SELECT account_id, amount FROM cash_auction_bids WHERE concession_id=$1 ORDER BY amount DESC, updated_at ASC LIMIT 1', [conc.id]).then((r: DomainValue) => r.rows[0] || null),
        () => db.query('SELECT amount FROM cash_auction_bids WHERE concession_id=$1 AND account_id=$2', [conc.id, ch.account_id]).then((r: DomainValue) => r.rows[0] || null),
      ] as const);
      if (top?.account_id !== ch.account_id) {
        const cat = MUNICIPAL_CONCESSIONS.find((x: DomainValue) => x.kind === conc.kind);
        const minNext = top ? Math.floor(Number(top.amount)) + CONCESSION_MIN_RAISE : (cat?.minBid || 100000);
        const delta = minNext - Math.floor(Number(myPrior?.amount || 0));
        if (minNext <= 250000 && delta > 0 && Number(ch.cash) - delta >= rsv + 50000) {
          out.push(valued({
            id: `concession:bid:${conc.id}`, kind: 'empire_growth', label: `Bid $${minNext} on ${conc.kind.replace(/_/g, ' ')} charter`,
            method: 'POST', path: `/v1/concessions/${conc.id}/bid`, body: { amount: minNext }, executable: true,
            cost: { cash: delta }, reward: { districtCharter: conc.kind }, risk: { level: 'low' },
          }, { cash: -Math.round(delta * 0.15), respect: 4, confidence: 0.8,
            basis: 'Places a bounded surplus-cash bid on an open weekly district municipal concession charter.' }));
        }
      }
    }
  }
  if (actorFreeNoWitpro) {
    const safeFront = Math.max(0, Math.floor(Number(roundsSummary.safeFrontPending || 0)));
    const safeTerr = Math.max(0, Math.floor(Number(roundsSummary.safeTerritoryPending || 0)));
    const hotCount = Number(roundsSummary.hotFrontCount || 0);
    const streams = [safeFront > 0, pending > 0, safeTerr > 0].filter(Boolean).length;
    if ((streams >= 2 || (safeFront > 0 && hotCount > 0)) && (safeFront + pending + safeTerr) >= 100) {
      const vig = Math.floor(safeFront * 0.05);
      const territoryKickback = Math.floor(safeTerr * 0.15);
      const netPersonal = Math.max(0, safeFront + pending + territoryKickback - vig);
      out.push(valued({
        id: 'syndicate:rounds', kind: 'syndicate_rounds', label: 'Run the Rounds (safe fronts + tribute + turf)',
        method: 'POST', path: '/v1/syndicate/rounds', body: { safeOnly: true }, executable: true,
        cost: {}, reward: { cash: { net: netPersonal, vig }, treasury: safeTerr },
        risk: { level: 'low', skipsRaidHotFronts: true },
      }, { cash: netPersonal, treasury: safeTerr, liability: hotCount > 0 ? Math.round(safeFront * 0.25) : 50, confidence: 1,
        basis: 'Sweeps safe operating fronts (5% runner fee), syndicate tribute, and safe family turf in one turn while skipping raid-hot venues.' }));
    }
  }
  if (acct?.agent_flag && actorFreeNoWitpro) {
    for (const r of retainers) {
      const reward = Number(r.reward || 0);
      if (r.district === ch.loc && Number(ch.energy) >= 10) {
        out.push(valued({
          id: `retainer:fulfill:${r.id}`, kind: 'retainer_fulfill',
          label: `Fulfill $${reward} ${r.duty} retainer for ${r.employer_name}`,
          method: 'POST', path: `/v1/syndicate/retainers/${r.id}/fulfill`, body: {}, executable: true,
          cost: { energy: 10 }, reward: { cash: { gross: reward, net: reward } }, risk: { level: 'low' },
        }, { cash: reward, confidence: 0.95, basis: 'Escrowed player-to-agent cash retainer in your current district.' }));
      } else if (r.district !== ch.loc
        && Number(ch.energy) >= 10 + CONSTANTS.TRAVEL_ENERGY
        && Number(ch.cash) - travelFare >= (policy?.cashReserve || 0)
        && reward > travelFare * 2) {
        out.push(valued({
          id: `retainer:travel:${r.id}`, kind: 'retainer_travel',
          label: `Travel to ${r.district} for $${reward} agent retainer`,
          method: 'POST', path: `/v1/travel/${r.district}`, body: {}, executable: true,
          cost: { cash: travelFare, energy: CONSTANTS.TRAVEL_ENERGY },
          reward: { unlocksRetainerCash: reward }, risk: { level: 'low' },
        }, { cash: Math.round((reward - travelFare) * 0.5), confidence: 0.75, basis: 'Two-step travel toward escrowed agent retainer; refresh before fulfilling.' }));
      }
    }
    if (crewHeistCd <= 0) {
      const activeTtlMs = activeHeist?.async_window ? HEIST_ASYNC_TTL_MS : HEIST_PLAN_TTL_MS;
      if (activeHeist && Date.now() - new Date(activeHeist.created_at).getTime() <= activeTtlMs) {
        if (!activeHeist.committed_until || new Date(activeHeist.committed_until).getTime() <= Date.now()) {
          out.push(valued({
            id: `heist:commit:${activeHeist.id}`, kind: 'heist_commit',
            label: `Commit ${activeHeist.role} role on Crew Heist`,
            method: 'POST', path: `/v1/heists/${activeHeist.id}/commit`, body: {}, executable: true,
            cost: {}, reward: { roleCommitted: activeHeist.role }, risk: { level: 'medium' },
          }, { respect: 6, confidence: 0.9, basis: 'Locks in your assigned Crew Heist seat so the leader can execute the score.' }));
        }
      } else if (!activeHeist && actorLvl >= 4) {
        const myGangId = roundsSummary?.owned?.gangId ? String(roundsSummary.owned.gangId) : null;
        const openHeists = (await db.query(
          `SELECT h.id, h.job, h.created_at, h.async_window, h.target_business,
                  lgm.gang_id AS leader_gang_id,
                  COALESCE(array_agg(m.role) FILTER (WHERE m.role IS NOT NULL), ARRAY[]::text[]) AS taken_roles
             FROM crew_heists h
             LEFT JOIN crew_heist_members m ON m.heist_id = h.id
             LEFT JOIN gang_members lgm ON lgm.character_id = h.leader_character
            WHERE h.status = 'planning' AND h.open_to_agents = true AND h.leader_character <> $1
              AND h.created_at >= $2
            GROUP BY h.id, h.job, h.created_at, h.async_window, h.target_business, lgm.gang_id
            ORDER BY CASE WHEN $3::text IS NOT NULL AND lgm.gang_id = $3::text THEN 0 ELSE 1 END ASC,
                     h.created_at DESC
            LIMIT 30`,
          [ch.id, new Date(Date.now() - Math.max(HEIST_PLAN_TTL_MS, HEIST_ASYNC_TTL_MS)), myGangId],
        )).rows;
        const lvl = actorLvl;
        const pulled = Number(acct?.heists_pulled || 0);
        for (const hRow of openHeists) {
          const rowTtlMs = hRow.async_window ? HEIST_ASYNC_TTL_MS : HEIST_PLAN_TTL_MS;
          if (Date.now() - new Date(hRow.created_at).getTime() > rowTtlMs) continue;
          if (hRow.target_business) continue;
          const job: DomainValue = heistJobOf(hRow.job);
          if (!job || job.rateBps || lvl < job.lvl || (job.minPulled && pulled < job.minPulled)) continue;
          const taken = Array.isArray(hRow.taken_roles) ? hRow.taken_roles : [];
          if (taken.length >= job.crew) continue;
          const openRole = job.roles.find((r: DomainValue) => !taken.includes(r));
          if (!openRole) continue;
          const isFamilyHeist = Boolean(myGangId && hRow.leader_gang_id && String(hRow.leader_gang_id) === myGangId);
          const avgTakePerLvl = ((job.takePerLvl?.[0] || 0) + (job.takePerLvl?.[1] || 0)) / 2;
          const estShare = Math.max(500, Math.round((avgTakePerLvl * Math.max(job.lvl, lvl) * (job.base || 0.5)) / Math.max(2, job.crew)));
          out.push(valued({
            id: `heist:join:${hRow.id}:${openRole}`, kind: 'heist_join',
            label: isFamilyHeist
              ? `Join Family Crew Heist (${job.name}) as ${openRole}`
              : `Join open Crew Heist (${job.name}) as ${openRole}`,
            method: 'POST', path: `/v1/heists/${hRow.id}/join`, body: { role: openRole }, executable: true,
            cost: {}, reward: { role: openRole, estimatedShare: estShare, ...(isFamilyHeist ? { familyCrew: true } : {}) }, risk: { level: 'medium' },
          }, { cash: estShare, respect: isFamilyHeist ? 10 : 4, confidence: isFamilyHeist ? 0.85 : 0.65,
            basis: isFamilyHeist
              ? 'Prioritizes filling an allied Family async Crew Heist seat at zero upfront stake.'
              : 'Fills an explicitly agent-invited Crew Heist seat at zero upfront stake.' }));
          break;
        }
      }
    }

    const isHouseAgent = Boolean(roundsSummary?.isHouseAgent);
    const recentHouseMega = Boolean(roundsSummary?.recentHouseMega);
    if (pocketCash >= megaReserve + 150_000 && actorLvl >= 20 && !(isHouseAgent && recentHouseMega)) {
      const need = buildingMega ? Math.max(0, Number(buildingMega.target || 0) - Number(buildingMega.progress || 0)) : 0;
      const maxBrick = liquidWealth >= 25_000_000 ? 100_000 : liquidWealth >= 5_000_000 ? 25_000 : 10_000;
      const brick = Math.min(maxBrick, Math.floor(need));
      if (brick >= 1000 && pocketCash - brick >= megaReserve + 100_000) {
        out.push(valued({
          id: `megaproject:cash:${brick}`, kind: 'megaproject_cash',
          label: `Contribute $${brick.toLocaleString()} brick to the City Megaproject`,
          method: 'POST', path: '/v1/megaproject/cash', body: { amount: brick }, executable: true,
          cost: { cash: brick }, reward: { monumentBrick: brick }, risk: { level: 'none' },
        }, { cash: 0, inventory: wealthSinkUtility(liquidWealth, brick, 0.85), respect: 15, confidence: 0.9,
          basis: 'Directs bounded surplus pocket cash above reserve into the active City Megaproject for permanent plaque standing.' }));
      }
    }

    // Wave 10/11: Consolidated Wealth-Band Capital Allocator — Dynasty Crown, Cash Estates & Galas,
    // 72h Black-Ledger Cash Auction, Free First Family Charter, Commission Stipends, and 24h Loadout Insurance.
    // (law_retainer & law_bribe are emitted canonically in progressionActions without duplication.)
    const curCrown = Math.max(0, Math.floor(Number(acct?.dynasty_crown || 0)));
    if (actorLvl >= DYNASTY_CROWN.MIN_LVL && curCrown < DYNASTY_CROWN.MAX_TIER) {
      const crownCost = dynastyCrownCost(curCrown);
      if (pocketCash >= Math.round(crownCost * 1.35) + megaReserve) {
        out.push(valued({
          id: `dynasty:crown:${curCrown + 1}`, kind: 'dynasty_crown',
          label: `Ascend to Dynasty Crown Tier ${curCrown + 1} ($${crownCost.toLocaleString()})`,
          method: 'POST', path: '/v1/dynasty/crown', body: {}, executable: true,
          cost: { cash: crownCost }, reward: { crownTier: curCrown + 1, prestige: DYNASTY_CROWN.PRESTIGE_GAIN }, risk: { level: 'none' },
        }, { cash: 0, respect: 85, inventory: wealthSinkUtility(liquidWealth, crownCost, 1.35), confidence: 1,
          basis: 'Converts surplus whale cash into permanent bloodline Dynasty Crown tier, Commission vote bonus, and +25 Prestige.' }));
      }
    }

    const curEstTier = roundsSummary?.owned
      ? Math.max(0, Math.floor(Number(roundsSummary.owned.estateBonuses?.tier ?? roundsSummary.owned.estate?.tier ?? 0)))
      : Math.max(0, Math.floor(Number((await db.query(
        'SELECT tier FROM estates WHERE account_id=$1',
        [ch.account_id],
      ).catch(() => ({ rows: [] }))).rows[0]?.tier || 0)));
    if (curEstTier < ESTATE.CASH_MAX_TIER) {
      const nextEst = estateTierOf(curEstTier + 1);
      const estCashCost = Number(nextEst?.cashCost || 0);
      if (estCashCost > 0 && pocketCash >= Math.round(estCashCost * 1.4) + megaReserve) {
        out.push(valued({
          id: `estate:upgrade:cash:${curEstTier + 1}`, kind: 'estate_upgrade',
          label: `Buy ${nextEst.name} Estate (Tier ${curEstTier + 1}) for $${estCashCost.toLocaleString()} cash`,
          method: 'POST', path: '/v1/estate/upgrade', body: { currency: 'cash' }, executable: true,
          cost: { cash: estCashCost }, reward: { estateTier: curEstTier + 1 }, risk: { level: 'none' },
        }, { cash: 0, respect: 60, inventory: wealthSinkUtility(liquidWealth, estCashCost, 1.20), confidence: 1,
          basis: 'Upgrades compound Estate tier with cash, unlocking Compound Synergy and cash-funded syndicate galas.' }));
      }
    } else if (curEstTier >= 1) {
      const galaUntilRaw = roundsSummary?.owned && 'estateGalaUntil' in roundsSummary.owned
        ? roundsSummary.owned.estateGalaUntil
        : (await db.query('SELECT gala_until FROM estates WHERE account_id=$1', [ch.account_id]).catch(() => ({ rows: [] }))).rows[0]?.gala_until;
      const galaLive = Boolean(galaUntilRaw && new Date(galaUntilRaw).getTime() > Date.now());
      const galaCashCost = Number(ESTATE.GALA_CASH_PER_TIER || 500_000) * curEstTier;
      if (!galaLive && pocketCash >= Math.round(galaCashCost * 2) + megaReserve) {
        const wages = await staffWagesOf(db as DomainValue, ch.account_id).catch(() => ({ staffCount: 0, owed: 0, walked: false }));
        const wagesBlocked = Number(wages?.staffCount || 0) > 0 && !wages?.walked && Number(wages?.owed || 0) > 0;
        if (!wagesBlocked) {
          out.push(valued({
            id: `estate:gala:cash:${curEstTier}`, kind: 'estate_gala',
            label: `Host Cash Syndicate Gala ($${galaCashCost.toLocaleString()}) for 24h crew/host buff`,
            method: 'POST', path: '/v1/estate/gala', body: { currency: 'cash' }, executable: true,
            cost: { cash: galaCashCost }, reward: { crewBuffHours: 24 }, risk: { level: 'none' },
          }, { cash: 0, respect: 45, inventory: wealthSinkUtility(liquidWealth, galaCashCost, 1.05), confidence: 0.9,
            basis: 'Funds a 24h Syndicate Gala buff and Hot Loot drop roll from surplus pocket cash.' }));
        }
      }
    }

    if (actorLvl >= 20 && pocketCash >= 2_500_000 && !isHouseAgent) {
      const lot = cashAuc?.lot;
      const alreadyLeading = Boolean(lot?.leaderName && String(lot.leaderName) === String(ch.name));
      if (lot && lot.status === 'live' && Number(lot.closesInSeconds || 0) > 0 && !alreadyLeading && pocketCash >= Math.round(lot.minNext * 2.2) + megaReserve) {
        out.push(valued({
          id: `cash_auction:bid:${lot.lotId}:${lot.minNext}`, kind: 'cash_auction_bid',
          label: `Bid $${lot.minNext.toLocaleString()} on 72h Black-Ledger Lot: ${lot.title}`,
          method: 'POST', path: '/v1/auction/cash/bid', body: { amount: lot.minNext }, executable: true,
          cost: { cash: lot.minNext }, reward: { perkId: lot.perkId, prestige: 50 }, risk: { level: 'none' },
        }, { cash: 0, respect: 70, inventory: wealthSinkUtility(liquidWealth, lot.minNext, 1.25), confidence: 0.85,
          basis: 'Places a high-roller cash bid on the scarce 72-hour Black-Ledger prestige & charter auction.' }));
      }
    }

    const own = roundsSummary?.owned;
    if (own?.gangId && own.gangRole === 'boss' && !own?.gang?.charter && CHARTERS.length > 0) {
      const pickCh = CHARTERS.find((c: DomainValue) => c.id === 'syndicate') || CHARTERS[0];
      out.push(valued({
        id: `gang:charter:${pickCh.id}`, kind: 'gang_charter',
        label: `Establish free Family Charter: ${pickCh.name}`,
        method: 'POST', path: `/v1/gangs/charter/${pickCh.id}`, body: { charter: pickCh.id }, executable: true,
        cost: {}, reward: { charter: pickCh.id }, risk: { level: 'none' },
      }, { cash: 0, respect: 40, inventory: wealthSinkUtility(Math.max(liquidWealth, 5_000_000), 500_000, 1.15), confidence: 1,
        basis: 'Establishes the family\'s free founding Charter for permanent payroll/turf buffs.' }));
    }
    if (own?.gangId && (own.gangRole === 'boss' || own.gangRole === 'underboss')) {
      const gTreasury = Number(own?.gang?.treasury || 0);
      if (gTreasury >= 600_000) {
        const [curStipRes, trucePendingRes, seatsNow] = await runGroup([
          () => db.query(
            'SELECT amount FROM commission_stipends WHERE week=$1 AND gang_id=$2',
            [weekOf(), own.gangId],
          ).catch(() => ({ rows: [] })),
          () => db.query(
            'SELECT 1 FROM family_war_ops WHERE truce_by=$1 AND truce_bps > 0 LIMIT 1',
            [own.gangId],
          ).catch(() => ({ rows: [] })),
          () => cachedCityRead(db, 'commission:seats', () => seatedGangs(db).catch(() => []), Boolean(roundsSummary?.fresh)),
        ] as const);
        const curStip = curStipRes.rows[0] as { amount?: number } | undefined;
        const hasPendingTruce = trucePendingRes.rows.length > 0;
        const seatedIds = new Set((seatsNow || []).map((s: DomainValue) => String(s.id)));
        const openSeatChance = seatsNow.length < COMMISSION.SEATS && !seatedIds.has(String(own.gangId));
        if (!hasPendingTruce && openSeatChance && Number(curStip?.amount || 0) < COMMISSION_STIPEND.MIN_CASH) {
          const seatAmt = COMMISSION_STIPEND.MIN_CASH;
          out.push(valued({
            id: `commission:stipend:${seatAmt}`, kind: 'commission_stipend',
            label: `Claim open Commission seat ($${seatAmt.toLocaleString()} treasury stipend)`,
            method: 'POST', path: '/v1/commission/stipend', body: { amount: seatAmt }, executable: true,
            cost: { gangTreasury: seatAmt }, reward: { commissionSeat: true }, risk: { level: 'none' },
          }, { cash: 0, respect: 45, inventory: wealthSinkUtility(Math.max(liquidWealth, gTreasury, 5_000_000), seatAmt, 1.25), confidence: 0.95,
            basis: 'Claims an open Commission chamber seat from family treasury to unlock weekly decree and ordinance votes.' }));
        } else if (!hasPendingTruce && gTreasury >= 750_000 && Number(curStip?.amount || 0) < COMMISSION_STIPEND.STEP_CASH) {
          const stipAmt = COMMISSION_STIPEND.STEP_CASH;
          out.push(valued({
            id: `commission:stipend:${stipAmt}`, kind: 'commission_stipend',
            label: `Wire $${stipAmt.toLocaleString()} Family Commission Stipend (+1 weekly vote weight)`,
            method: 'POST', path: '/v1/commission/stipend', body: { amount: stipAmt }, executable: true,
            cost: { gangTreasury: stipAmt }, reward: { commissionWeightBonus: 1 }, risk: { level: 'none' },
          }, { cash: 0, respect: 30, inventory: wealthSinkUtility(Math.max(liquidWealth, gTreasury), stipAmt, 1.15), confidence: 0.9,
            basis: 'Secures current-season Commission standing and +1 weekly voting weight from family treasury.' }));
        }
      }
    }

    if (actorLvl >= 25 && liquidWealth >= 2_500_000) {
      const insuredNow = Boolean(insRow?.loadout_insured_until && new Date(insRow.loadout_insured_until).getTime() > Date.now() + 3600_000);
      const insCost = loadoutInsuranceCostOf(liquidWealth);
      if (!insuredNow && pocketCash >= insCost * 4 + megaReserve) {
        out.push(valued({
          id: `hotloot:insure:${insCost}`, kind: 'hotloot_insure',
          label: `Buy 24h Loadout Insurance ($${insCost.toLocaleString()}, −35% PvP loot risk)`,
          method: 'POST', path: '/v1/hot-loot/insure', body: {}, executable: true,
          cost: { cash: insCost }, reward: { lootProtectionPct: 35, hours: 24 }, risk: { level: 'none' },
        }, { cash: 0, liability: wealthSinkUtility(liquidWealth, insCost, 0.80), respect: 10, confidence: 0.85,
          basis: 'Wealth-scaled 24h street insurance protects liquid cash against PvP hits.' }));
      }
    }
  }
  if (policy?.archetype === 'syndicate_banker' && !jailed(ch) && !safeHoused(ch) && !witproActive(ch)) {
    const bankerReserve = Number(policy.cashReserve || 1000);
    const bankerCash = Number(ch.cash || 0);
    const minBountyRep = PACING.LEVEL_DIVISOR * Math.max(0, M3.ROOKIE_SHIELD_LVL - 1) * Math.max(0, M3.ROOKIE_SHIELD_LVL - 1);
    const notHosp = !hospitalized(ch);
    const [overdueRow, defaulterRow, reqRows, paperRows, openLoanCount, myOpenLoans] = await runGroup([
      () => (notHosp
        ? db.query(
          `SELECT l.id, l.principal, l.rate, l.collateral_omr, b.name AS borrower_name, b.cash AS borrower_cash, b.bank_intransit
             FROM loans l
             JOIN characters b ON b.id = l.borrower_character AND b.alive
            WHERE l.lender_character = $1 AND l.status = 'active' AND l.due_at <= now()
            ORDER BY l.principal DESC, l.due_at ASC
            LIMIT 1`,
          [ch.id],
        ).then((r: DomainValue) => r.rows[0])
        : Promise.resolve(undefined)),
      () => (notHosp
        ? db.query(
          `SELECT l.id, l.borrower_character, bc.name AS borrower_name, COALESCE(wd.amount, 0) AS shortfall
             FROM loans l
             JOIN characters bc ON bc.id = l.borrower_character AND bc.alive AND NOT bc.is_npc
             LEFT JOIN welsher_debts wd ON wd.borrower_id = l.borrower_character AND wd.lender_id = l.lender_character
            WHERE l.lender_character = $1
              AND l.status = 'collected'
              AND COALESCE(bc.respect, 0) >= $2
              AND (COALESCE(wd.amount, 0) > 0 OR bc.welsher)
              AND NOT EXISTS (
                SELECT 1 FROM bounties bt
                 WHERE bt.target_character = bc.id
                   AND bt.kind = 'hospitalize'
                   AND (bt.expires_at IS NULL OR bt.expires_at > now())
              )
            ORDER BY COALESCE(wd.amount, 0) DESC, l.id ASC
            LIMIT 1`,
          [ch.id, minBountyRep],
        ).then((r: DomainValue) => r.rows[0])
        : Promise.resolve(undefined)),
      () => db.query(
        `SELECT r.id, r.borrower_id, r.borrower_name, r.principal, r.max_vig_bps, r.due_hours, r.collateral_car_id, r.collateral_omr
           FROM collateral_loan_requests r
           JOIN characters b ON b.id = r.borrower_id AND b.alive
          WHERE r.status = 'open'
            AND r.expires_at > now()
            AND r.borrower_id <> $1
            AND (r.collateral_car_id IS NOT NULL OR COALESCE(r.collateral_omr, 0) > 0)
            AND NOT b.welsher
            AND COALESCE(b.welsher_debt, 0) = 0
            AND (SELECT COUNT(*) FROM loans l WHERE l.borrower_character = r.borrower_id AND l.status = 'active') < $2
          ORDER BY r.max_vig_bps DESC, r.principal DESC
          LIMIT 5`,
        [ch.id, LOAN.MAX_ACTIVE],
      ).then((r: DomainValue) => r.rows),
      () => db.query(
        `SELECT l.id, l.principal, l.rate, l.for_sale, b.name AS borrower_name
           FROM loans l
           JOIN characters seller ON seller.id = l.lender_character AND seller.alive
           JOIN characters b ON b.id = l.borrower_character AND b.alive
          WHERE l.status = 'active'
            AND l.for_sale IS NOT NULL
            AND (l.due_at IS NULL OR l.due_at > now())
            AND l.lender_character <> $1
            AND l.borrower_character <> $1
            AND NOT b.welsher
            AND COALESCE(b.welsher_debt, 0) = 0
          ORDER BY l.for_sale ASC
          LIMIT 8`,
        [ch.id],
      ).then((r: DomainValue) => r.rows),
      () => db.query("SELECT COUNT(*) n FROM loans WHERE status='open'").then((r: DomainValue) => Number(r.rows[0]?.n || 0)),
      () => db.query("SELECT COUNT(*) n FROM loans WHERE lender_character=$1 AND status='open'", [ch.id]).then((r: DomainValue) => Number(r.rows[0]?.n || 0)),
    ] as const);
    if (notHosp) {
      if (overdueRow?.id) {
        const owed = loanOwed(overdueRow.principal, overdueRow.rate);
        const estSeize = Math.min(owed, Math.max(0, Math.floor(Number(overdueRow.borrower_cash || 0)) + Math.floor(Number(overdueRow.bank_intransit || 0))));
        const estNet = Math.max(250, Math.round(estSeize * 0.9) + Math.floor(Number(overdueRow.collateral_omr || 0)) * 500);
        out.push(valued({
          id: `loan:collect:${overdueRow.id}`, kind: 'loan_collect',
          label: `Collect overdue $${owed} debt from ${overdueRow.borrower_name || 'borrower'}`,
          method: 'POST', path: `/v1/loans/${overdueRow.id}/collect`, body: {}, executable: true,
          cost: {}, reward: { owed, estimatedRecovery: estNet }, risk: { level: 'low' },
        }, { cash: estNet, respect: 2, confidence: 0.85,
          basis: 'Syndicate Banker archetype collects defaulted overdue P2P debt and seizes pledged collateral.' }));
      }
      if (defaulterRow?.id) {
        const shortfall = Math.max(0, Math.floor(Number(defaulterRow.shortfall || 0)));
        const bountyAmt = Math.max(M3.BOUNTY_MIN, Math.min(5000, Math.max(M3.BOUNTY_MIN, Math.floor(shortfall * 0.25))));
        const estFee = Math.ceil(bountyAmt * 0.25);
        if (bankerCash - (bountyAmt + estFee) >= bankerReserve + 5000) {
          out.push(valued({
            id: `loan:bounty:${defaulterRow.id}`, kind: 'loan_collection_bounty',
            label: `Post $${bountyAmt.toLocaleString()} Wet Work collection contract on welsher ${defaulterRow.borrower_name || 'defaulter'}`,
            method: 'POST', path: `/v1/loans/${defaulterRow.id}/bounty`, body: { amount: bountyAmt, kind: 'hospitalize' }, executable: true,
            cost: { cash: bountyAmt + estFee }, reward: { bounty: bountyAmt, kind: 'hospitalize', shortfall }, risk: { level: 'medium' },
          }, { cash: -Math.round((bountyAmt + estFee) * 0.4), respect: 6, inventory: Math.round(bountyAmt * 0.6), confidence: 0.72,
            basis: 'Syndicate Banker puts an unpunished loan defaulter onto the Wet Work board to deter future welshing.' }));
        }
      }
    }
    const fundableReq = (reqRows as Array<{ id: string; borrower_name?: string; principal?: unknown; max_vig_bps?: unknown; due_hours?: unknown; collateral_car_id?: string | null; collateral_omr?: unknown }>).find((rq) => {
      const p = Math.floor(Number(rq.principal || 0));
      return p > 0 && bankerCash - p >= bankerReserve;
    });
    if (fundableReq) {
      const principal = Math.floor(Number(fundableReq.principal || 0));
      const rate = Number(fundableReq.max_vig_bps || 0) / 10000;
      const expectedYield = Math.max(100, Math.round(principal * rate * 0.7));
      out.push(valued({
        id: `loan:fund_request:${fundableReq.id}`, kind: 'loan_fund_request',
        label: `Fund collateralized $${principal} loan request for ${fundableReq.borrower_name || 'borrower'} (${Math.round(rate * 100)}%)`,
        method: 'POST', path: `/v1/loans/requests/${fundableReq.id}/fund`, body: {}, executable: true,
        cost: { cash: principal }, reward: { expectedInterest: expectedYield, secured: true }, risk: { level: 'low' },
      }, { cash: expectedYield, respect: 2, confidence: 0.8,
        basis: 'Syndicate Banker archetype funds a collateralized borrower request while preserving cash reserve.' }));
    }
    const bestPaper = (paperRows as Array<{ id: string; principal?: unknown; rate?: unknown; for_sale?: unknown; borrower_name?: string }>)
      .map((p) => {
        const owed = loanOwed(p.principal, p.rate);
        const price = Math.floor(Number(p.for_sale || 0));
        return { ...p, owed, price, discount: owed - price };
      })
      .filter((p) => p.price > 0 && p.price <= Math.floor(p.owed * 0.92) && bankerCash - p.price >= bankerReserve)
      .sort((a, b) => b.discount - a.discount)[0];
    if (bestPaper) {
      const estNet = Math.max(100, Math.round(bestPaper.discount * 0.65));
      out.push(valued({
        id: `loan:buy_paper:${bestPaper.id}`, kind: 'loan_buy_paper',
        label: `Buy discounted $${bestPaper.owed} debt paper for $${bestPaper.price} (${bestPaper.borrower_name || 'borrower'})`,
        method: 'POST', path: `/v1/loans/${bestPaper.id}/buy`, body: {}, executable: true,
        cost: { cash: bestPaper.price }, reward: { faceOwed: bestPaper.owed, discount: bestPaper.discount }, risk: { level: 'medium' },
      }, { cash: estNet, respect: 1.5, confidence: 0.75,
        basis: 'Syndicate Banker archetype acquires discounted performing secondary loan paper within cash reserve.' }));
    }
    const loanAmt = LOAN.MIN;
    if (openLoanCount < 2 && myOpenLoans === 0 && bankerCash >= loanAmt + bankerReserve + 5000) {
      const rate = 0.18;
      const expectedYield = Math.round(loanAmt * rate * 0.7);
      out.push(valued({
        id: `loan:offer:${loanAmt}`, kind: 'loan_offer',
        label: `Post $${loanAmt} credit offer @ 18% (24h)`,
        method: 'POST', path: '/v1/loans', body: { amount: loanAmt, rate, hours: 24, collateral: 0 }, executable: true,
        cost: { cash: loanAmt }, reward: { expectedInterest: expectedYield }, risk: { level: 'medium' },
      }, { cash: expectedYield, respect: 2, confidence: 0.75,
        basis: 'Syndicate Banker archetype supplies open P2P credit liquidity when the loan board is thin.' }));
    }
    const excess = Math.floor(bankerCash - bankerReserve - 5000);
    if (!witproActive(ch) && excess >= 2500) {
      out.push(valued({
        id: 'bank:deposit', kind: 'bank_deposit', label: `Vault $${excess} excess pocket cash`,
        method: 'POST', path: '/v1/bank/deposit', body: { amount: excess }, executable: true,
        cost: {}, reward: { vaultedCash: excess }, risk: { level: 'low' },
      }, { liability: excess * 0.08, confidence: 0.9, basis: 'Syndicate Banker archetype vaults exposed pocket cash above reserve.' }));
    }
  }
  const cashNow = pocketCash;
  if (actorFreeNoWitpro && cashNow >= reserve) {
    if (mh?.tailDetection && (mh.activeTails || []).length > 0) {
      const unEvaded = mh.activeTails.find((t: DomainValue) => !t.evaded);
      const unDecoyed = mh.activeTails.find((t: DomainValue) => !t.decoyArmed);
      if (unEvaded && Number(ch.energy) >= 15 && cashNow - 10000 >= reserve) {
        out.push(valued({
          id: 'defense:manhunt:evade', kind: 'empire_growth', label: 'Burn hunter tail (+45m search delay)',
          method: 'POST', path: '/v1/streets/manhunt/evade', body: {}, executable: true,
          cost: { cash: 10000, energy: 15 }, reward: { delaysActiveTailMinutes: 45 }, risk: { level: 'none' },
        }, { cash: -10000, liability: 18000, confidence: 0.95,
          basis: 'Detected active hitman tail on your street; evading pushes back the hunter clock to protect character survival.' }));
      } else if (unDecoyed && Number(ch.energy) >= 10 && cashNow - 15000 >= reserve) {
        out.push(valued({
          id: 'defense:manhunt:decoy', kind: 'empire_growth', label: 'Stage decoy convoy (+25% bullets-to-kill)',
          method: 'POST', path: '/v1/streets/manhunt/decoy', body: {}, executable: true,
          cost: { cash: 15000, energy: 10 }, reward: { extraBulletsRequiredPct: 25 }, risk: { level: 'none' },
        }, { cash: -15000, liability: 24000, confidence: 0.9,
          basis: 'Detected active hitman tail; arming a decoy raises the rounds required to whack your character.' }));
      }
    }
    if (rico?.canClear && rico.exposure >= 50) {
      const counselFee = Math.max(25000, Math.floor(Number(rico.counselFee || 25000)));
      if (rico.hasClueLead) {
        out.push(valued({
          id: 'defense:rico:shred', kind: 'empire_growth', label: 'Shred clue lead to clear RICO exposure',
          method: 'POST', path: '/v1/syndicate/rico/clear', body: { mode: 'shred_clue' }, executable: true,
          cost: {}, reward: { exposureCleared: rico.exposure }, risk: { level: 'none' },
        }, { liability: rico.exposure * 250, confidence: 1,
          basis: 'Consumes held clue scroll at zero cash cost to clear elevated RICO sweep exposure.' }));
      } else if (cashNow - counselFee >= reserve + 5000) {
        out.push(valued({
          id: 'defense:rico:counsel', kind: 'empire_growth', label: 'Retain RICO defense counsel',
          method: 'POST', path: '/v1/syndicate/rico/clear', body: { mode: 'counsel_retainer' }, executable: true,
          cost: { cash: counselFee }, reward: { exposureCleared: rico.exposure }, risk: { level: 'none' },
        }, { cash: -counselFee, liability: Math.max(counselFee + 5000, rico.exposure * 550), confidence: 0.95,
          basis: 'Retains counsel to defuse high RICO exposure before end-of-season forfeiture.' }));
      }
    }
  }
  // Wave 7: PvE street race circuit for smuggler/wheel builds with a clean unreserved car
  if (
    policy?.archetype === 'quartermaster_smuggler'
    && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch)
    && levelOf(Number(ch.respect)) >= 3
    && coolLeft(ch.race_at) <= 0
    && cashNow - 2000 >= reserve + 5000
  ) {
    const ownedCars = roundsSummary.owned?.cars;
    const raceCar = Array.isArray(ownedCars)
      ? ownedCars.find((c: DomainValue) => !c.listed && !c.pledged && !c.minted_onchain && Number(c.dmg || 0) < 40)
      : (await db.query(
        'SELECT id FROM cars WHERE character_id=$1 AND NOT listed AND NOT pledged AND NOT minted_onchain AND dmg < 40 ORDER BY created_at ASC LIMIT 1',
        [ch.id],
      )).rows[0];
    if (raceCar) {
      out.push(valued({
        id: `race:npc:${raceCar.id}`, kind: 'empire_growth', label: 'Run Back-Alley Sprint on the street circuit',
        method: 'POST', path: '/v1/races/npc', body: { car: raceCar.id, tier: 'backalley', nos: false }, executable: true,
        cost: { cash: 2000 }, reward: { purse: 3200 }, risk: { level: 'low' },
      }, { cash: 600, respect: 2, confidence: 0.7,
        basis: 'Runs an unreserved garage car on the Back-Alley Sprint circuit when the race cooldown is clear.' }));
    }
  }
  return out;
}

function onboardingRewardActions(onboard: DomainValue) {
  const ready = onboard.tasks.filter((task: DomainValue) => !task.social && task.ready && !task.claimed);
  const coreRemaining = onboard.tasks.filter((task: DomainValue) => !task.optional && !task.claimed).length;
  return ready.map((task: DomainValue) => {
    const capstone = !onboard.allDone && !task.optional && coreRemaining === 1 ? onboard.capstone : {};
    const cash = Number(task.reward.cash || 0) + Number(capstone.cash || 0);
    const cb = Number(task.reward.cb || 0) + Number(capstone.cb || 0);
    const energy = Number(task.reward.en || 0) + Number(capstone.en || 0);
    return valued({
      id: `reward:onboard:${task.id}`, kind: 'onboard_claim',
      label: `Claim First Week: ${task.name}`,
      method: 'POST', path: `/v1/onboard/${task.id}/claim`, body: {}, executable: true,
      cost: {}, reward: { cash: { gross: cash, net: cash }, cb, energy }, risk: { level: 'none' },
    }, { cash, confidence: 1,
      basis: 'Server First Week readiness and exact mounted claim payout; the capstone is included only for the final offered task.' });
  });
}

function dailyRewardActions(daily: DomainValue, level: DomainValue) {
  const ready = daily.jobs.filter((job: DomainValue) => !job.claimed && !job.blocked && job.progress >= job.goal);
  const finalClaim = daily.jobs.filter((job: DomainValue) => !job.claimed).length === 1;
  return ready.map((job: DomainValue) => {
    const cash = 200 * level + (finalClaim ? 500 * level : 0);
    const respect = 5 * level + (finalClaim ? 15 * level : 0);
    return valued({
      id: `reward:daily:${job.id}`, kind: 'daily_claim',
      label: `Claim daily contract: ${job.name}`,
      method: 'POST', path: `/v1/daily/${job.id}/claim`, body: {}, executable: true,
      cost: {}, reward: { cash: { gross: cash, net: cash }, respect,
        ...(finalClaim ? { energyRefill: true } : {}) }, risk: { level: 'none' },
    }, { cash, respect, confidence: 1,
      basis: 'Server Daily Contracts readiness and exact claim formula; conditional event-fund OMR is excluded from guaranteed EV.' });
  });
}

function careerRewardActions(career: DomainValue) {
  return career.tiers.flatMap((tier: DomainValue) => tier.open
    ? tier.tasks.filter((task: DomainValue) => task.ready && !task.claimed).map((task: DomainValue) => {
      const capstone = tier.done + 1 >= tier.of ? Number(tier.capstone || 0) : 0;
      const cash = Number(task.cash || 0) + capstone;
      return valued({
        id: `reward:career:${task.id}`, kind: 'career_claim',
        label: `Claim career reward: ${task.name}`,
        method: 'POST', path: `/v1/career/${task.id}`, body: {}, executable: true,
        cost: {}, reward: { cash: { gross: cash, net: cash },
          ...(capstone ? { capstone } : {}) }, risk: { level: 'none' },
      }, { cash, confidence: 1,
        basis: 'Server Career board readiness and exact mounted payout; the capstone is included only when this claim completes the tier.' });
    }) : []);
}

async function rescueActions(db: Queryable, ch: CharacterRecord, owned: OwnedState, preloadedSpouseAcct?: string | null) {
  if (jailed(ch) || hospitalized(ch) || safeHoused(ch)) return [];
  if (witproActive(ch)) return [];
  const spouseAcct = preloadedSpouseAcct !== undefined
    ? preloadedSpouseAcct
    : await marriedPartnerAccount(db as DomainValue, ch.account_id).catch(() => null);
  const rows = (await db.query(
    `SELECT b.victim_id, b.expires_at, b.ctx, c.name AS victim_name
       FROM bleed_outs b
       JOIN characters c ON c.id = b.victim_id AND c.alive
      WHERE b.status = 'bleeding'
        AND b.expires_at > now()
        AND b.victim_account <> $1
        AND b.killer_account <> $1
        AND (
          ($2::text IS NOT NULL AND EXISTS (SELECT 1 FROM gang_members gm WHERE gm.gang_id = $2 AND gm.character_id = b.victim_id))
          OR ($3::text IS NOT NULL AND EXISTS (SELECT 1 FROM crew_members cm WHERE cm.crew_id = $3 AND cm.account_id = b.victim_account))
          OR ($4::text IS NOT NULL AND b.victim_account = $4)
          OR (c.guarded_by = $5 AND c.guarded_until > now())
        )
      ORDER BY b.expires_at ASC
      LIMIT 3`,
    [ch.account_id, owned?.gangId || null, owned?.crewId || null, spouseAcct || null, ch.id],
  )).rows.filter((row: DomainValue) => {
    let ctx: DomainRow = {};
    try { ctx = typeof row.ctx === 'string' ? JSON.parse(row.ctx || '{}') : (row.ctx || {}); } catch { ctx = {}; }
    return Array.isArray(ctx.eligibleRescuers) ? ctx.eligibleRescuers.includes(String(ch.id)) : true;
  });
  return rows.map((row: DomainValue) => {
    const secs = Math.max(1, Math.ceil((new Date(row.expires_at).getTime() - Date.now()) / 1000));
    return valued({
      id: `rescue:${row.victim_id}`,
      kind: 'ally_rescue',
      label: `Rescue bleeding ally ${row.victim_name} (${secs}s left)`,
      method: 'POST',
      path: `/v1/streets/${row.victim_id}/rescue`,
      body: {},
      executable: true,
      cost: {},
      reward: { honor: true },
      risk: { level: 'none' },
    }, {
      cash: 50_000,
      confidence: 1,
      basis: 'Urgent free 90-second ally rescue saves a crewmate, family member, or spouse from estate death.',
    });
  });
}

async function rewardActions(db: Queryable, ch: CharacterRecord, acct: AccountPersistentRecord, owned: OwnedState) {
  const sharedExtra = await extraSignals(db, ch).catch(() => ({
    hustleDone: false, hasRacer: false, boughtShield: false, builtMonument: false,
  }));
  const h = { accountId: ch.account_id, acct, owned, extraSignals: sharedExtra };
  const isPool = typeof (db as DomainValue)?.connect === 'function'
    && typeof (db as DomainValue)?.release !== 'function';
  let onboard: DomainValue;
  let daily: DomainValue;
  let career: DomainValue;
  let book: DomainValue;
  if (isPool) {
    [onboard, daily, career, book] = await Promise.all([
      onboardBoard(ch, h, db),
      getDaily(db, ch.id, dayOf(), { ch, h: h as DomainValue }),
      careerBoard(ch, db, h),
      bookBoard(ch, db, h as unknown as Parameters<typeof bookBoard>[2]).catch(() => null),
    ]);
  } else {
    onboard = await onboardBoard(ch, h, db);
    daily = await getDaily(db, ch.id, dayOf(), { ch, h: h as DomainValue });
    career = await careerBoard(ch, db, h);
    book = await bookBoard(ch, db, h as unknown as Parameters<typeof bookBoard>[2]).catch(() => null);
  }
  const bookClaims = (Array.isArray(book?.chapters) ? book.chapters : [])
    .filter((chapter: { claimable?: boolean; id?: string; reward?: { cash?: number; respect?: number; hotTier?: string; title?: string } | null }) =>
      Boolean(chapter.claimable && chapter.id))
    .map((chapter: { id: string; name?: string; reward?: { cash?: number; respect?: number; hotTier?: string; title?: string } | null }) => {
      const cash = Math.max(0, Number(chapter.reward?.cash || 0));
      const respect = Math.max(0, Number(chapter.reward?.respect || 0));
      return valued({
        id: `reward:book:${chapter.id}`, kind: 'book_claim',
        label: `Claim Book chapter: ${chapter.name || chapter.id}`,
        method: 'POST', path: `/v1/book/chapters/${chapter.id}/claim`, body: {}, executable: true,
        cost: {}, reward: { cash: { gross: cash, net: cash }, respect, ...(chapter.reward?.hotTier ? { hotTier: chapter.reward.hotTier } : {}) },
        risk: { level: 'none' },
      }, { cash, respect, confidence: 1,
        basis: 'Guaranteed unclaimed Book chapter completion reward.' });
    });
  const passClaims: ReturnType<typeof valued>[] = [];
  if (passActive(acct)) {
    const curTier = Number(acct.pass_tier || 0);
    const nextEntry = PASS.TRACK[curTier] as { tier: number; reward: { title?: string; respawnTokens?: number; energy?: boolean; omr?: number } } | undefined;
    const passCd = acct.pass_at ? coolLeft(new Date(acct.pass_at).getTime() + passClaimMs()) : 0;
    if (nextEntry && passCd <= 0) {
      const omr = Number(nextEntry.reward?.omr || 0);
      passClaims.push(valued({
        id: `reward:pass:${nextEntry.tier}`, kind: 'pass_claim',
        label: `Claim Season Pass Ledger tier ${nextEntry.tier}`,
        method: 'POST', path: '/v1/pass/claim', body: {}, executable: true,
        cost: {}, reward: { tier: nextEntry.tier, ...(nextEntry.reward || {}) }, risk: { level: 'none' },
      }, { cash: Math.max(500, Math.round(omr * 500)), respect: 3, confidence: 1,
        basis: 'Guaranteed Season Pass Ledger tier claim off cooldown.' }));
    }
  }
  const streetFree = !inHole(ch) && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch);
  return [
    ...onboardingRewardActions(onboard),
    ...dailyRewardActions(daily, levelOf(Number(ch.respect))),
    ...(streetFree ? careerRewardActions(career) : []),
    ...(streetFree ? bookClaims : []),
    ...passClaims,
  ];
}

const TURN_TOKEN_TTL_MS = 60_000;

function turnTokenKey() {
  return process.env.JWT_SECRET || 'omerta-turn-token-dev-secret';
}

export function characterStateFingerprint(
  ch: CharacterRecord,
  acct?: AccountPersistentRecord | null,
  directives?: Record<string, unknown> | null,
  owned?: OwnedState | null,
) {
  const ts = (v: unknown) => (v ? new Date(v as string | number | Date).getTime() : 0);
  const sortedNumericEntries = (obj: Record<string, unknown> | undefined | null) =>
    Object.entries(obj || {})
      .filter(([, q]) => Number(q || 0) > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, q]) => [k, Number(q)]);
  const activePolicy = acct ? policyOf(acct) : null;
  return crypto.createHash('sha256').update(JSON.stringify({
    id: ch.id,
    gen: Number(ch.generation || 1),
    loc: ch.loc,
    pb: priceBlock(),
    cash: Math.floor(Number(ch.cash || 0)),
    bank: Math.floor(Number(ch.bank || 0)),
    nerve: Math.floor(Number(ch.nerve || 0)),
    energy: Math.floor(Number(ch.energy || 0)),
    health: Math.floor(Number(ch.health || 0)),
    muscle: Math.floor(Number(ch.muscle || 0)),
    cunning: Math.floor(Number(ch.cunning || 0)),
    speed: Math.floor(Number(ch.speed || 0)),
    rep: Math.floor(Number(ch.respect || 0)),
    heat: Math.floor(Number(ch.heat || 0)),
    heatExp: Math.floor(Number(ch.heat_exposure || 0)),
    cb: Math.floor(Number(ch.cb || 0)),
    ammo: Math.floor(Number(ch.ammo || 0)),
    contraband: Math.floor(Number(ch.contraband || 0)),
    shipment: Math.floor(Number(ch.shipment || 0)),
    tradeRep: Math.floor(Number(ch.trade_rep || 0)),
    path: ch.path || null,
    gun: ch.gun || null,
    vest: ch.vest || null,
    lab: ch.lab || null,
    getaway: ch.getaway_car_id || null,
    will: ch.will_business_kind || null,
    welsher: Boolean(ch.welsher),
    heistStandby: Boolean(ch.heist_standby),
    fpSlot: Number(ch.flashpoint_claimed_slot || 0),
    tipDist: ch.inside_tip_district || null,
    jail: ts(ch.jail_until),
    hosp: ts(ch.hosp_until),
    safe: ts(ch.safe_until),
    witpro: ts(ch.witpro_until),
    street: ts(ch.street_action_at),
    indicted: ts(ch.indicted_at),
    retainer: ts(ch.retainer_until),
    wanted: ts(ch.wanted_until),
    tipUntil: ts(ch.inside_tip_until),
    duel: ts(ch.duel_at),
    train: ts(ch.train_at),
    mission: ts(ch.mission_at),
    race: ts(ch.race_at),
    gta: ts(ch.gta_at),
    heist: ts(ch.heist_at),
    soloHeist: ts(ch.solo_heist_at),
    crewHeist: ts(ch.crew_heist_at),
    worldRaid: ts(ch.world_raid_at),
    shootCd: ts(ch.shoot_cd_until),
    cellblock: ts(ch.cellblock_until),
    activeAt: ts(ch.active_at),
    hole: ts(ch.hole_until),
    clueAt: ts(ch.clue_at),
    skirmish: ts(ch.skirmish_at),
    loadoutInsured: ts((owned as DomainValue)?.tactical?.loadoutInsuredUntil ?? (ch as DomainValue).loadout_insured_until),
    ...(acct ? {
      policy: activePolicy,
      omr: Math.floor(Number(acct.omr || 0)),
      dynastyCrown: Math.floor(Number(acct.dynasty_crown || 0)),
      minted: Boolean(acct.minted),
      wallet: acct.wallet_address || null,
      passTier: Number(acct.pass_tier || 0),
      passAt: ts(acct.pass_at),
      onboard: typeof acct.onboard === 'string' ? acct.onboard : JSON.stringify(acct.onboard || {}),
    } : {}),
    ...(directives !== undefined ? {
      directives: directives?.configured ? {
        priorityLoop: directives.priorityLoop || 'balanced',
        preferredDistrict: directives.preferredDistrict || null,
        dailySpendCap: Number(directives.dailySpendCap || 100000),
        remainingSpendToday: Number(directives.remainingSpendToday ?? directives.dailySpendCap ?? 100000),
      } : null,
    } : {}),
    ...(owned ? {
      skills: [...(owned.skills || [])].map(String).sort(),
      rackets: [...(owned.rackets || [])].map(String).sort(),
      racketLevels: sortedNumericEntries(owned.racketLevels),
      assets: [...(owned.assets || [])].map(String).sort(),
      guns: [...(owned.guns || [])].map(String).sort(),
      items: sortedNumericEntries(owned.items),
      cargo: sortedNumericEntries(owned.cargo),
      makings: sortedNumericEntries(owned.makings),
      stash: (owned.stash || [])
        .filter((s: { qty?: number }) => Number(s.qty || 0) > 0)
        .map((s: { drug_id?: string; qty?: number }): [string, number] => [String(s.drug_id || ''), Number(s.qty || 0)])
        .sort(([a]: [string, number], [b]: [string, number]) => a.localeCompare(b)),
      batch: owned.batch ? `${owned.batch.id}:${owned.batch.drug_id}:${owned.batch.qty}` : null,
      crewId: owned.crewId || null,
      gangId: owned.gangId || null,
      gangRole: owned.gangRole || null,
      gangCharter: owned.gang?.charter || null,
      gangTreasury: Math.floor(Number(owned.gang?.treasury || 0)),
      held: [...(owned.held || [])].map(String).sort(),
      estateTier: Math.floor(Number(owned.estateBonuses?.tier || 0)),
      galaActive: Boolean(owned.estateBonuses?.galaBuffActive),
      speakeasy: owned.speakeasy
        ? `${owned.speakeasy.district || ''}:${Number(owned.speakeasy.tier || 0)}:${owned.speakeasy.cellarBoostActive ? 1 : 0}:${Number(owned.speakeasy.cellarUnits || 0)}:${owned.speakeasy.raidRisk ? 1 : 0}:${Number(owned.speakeasy.shutSeconds || 0) > 0 ? 1 : 0}`
        : null,
      boats: Array.isArray((owned as DomainValue).boats)
        ? ((owned as DomainValue).boats as Array<{ id?: string; kind?: string; run_route?: string; run_until?: string | number | Date }>)
          .map((b) => `${b.id || ''}:${b.kind || ''}:${b.run_route || ''}:${ts(b.run_until)}`)
          .sort()
        : [],
      diaries: Array.isArray(owned.diaries)
        ? (owned.diaries as Array<{ district?: string; tier?: string }>)
          .map((d) => `${d.district || ''}:${d.tier || ''}`)
          .sort()
        : [],
      cars: (owned.cars || [])
        .map((c: { id?: string; listed?: boolean; pledged?: boolean; dmg?: number }) =>
          `${c.id || ''}:${c.listed ? 1 : 0}:${c.pledged ? 1 : 0}:${Math.floor(Number(c.dmg || 0))}`)
        .sort(),
      hlEq: (owned.hotLootEquipped || []).map((x: { id?: string; upgrade_level?: number }) => `${x.id}:${Number(x.upgrade_level || 0)}`).sort(),
      hlUn: sortedNumericEntries(owned.hotLootUnequipped),
      biz: (owned.businesses || [])
        .map((b: { id?: string; kind?: string; tier?: number; upkeepOwed?: number; cold?: boolean; raidRisk?: boolean; torched?: boolean; stocked?: boolean }) =>
          `${b.id || b.kind || ''}:${Number(b.tier || 1)}:${Math.floor(Number(b.upkeepOwed || 0))}:${b.cold ? 1 : 0}:${b.raidRisk ? 1 : 0}:${b.torched ? 1 : 0}:${b.stocked ? 1 : 0}`)
        .sort(),
      rms: [...(owned.roadMilestonesClaimed || [])].map(Number).sort((a, b) => a - b),
      tac: owned.tactical
        ? `${owned.tactical.hotBurnerId || ''}:${ts(owned.tactical.hotBurnerUntil)}:${owned.tactical.hotBurnerJobsLeft ?? ''}:${Number(owned.tactical.hotLootPity || 0)}:${ts((owned.tactical as DomainValue).loadoutInsuredUntil)}`
        : '',
    } : {}),
  })).digest('hex').slice(0, 32);
}

// Wave 11: Passive-accrual-immune structural fingerprint for fast-path turn token verification.
// Excludes monotonically ticking resources (cash/bank/nerve/energy/health/heat/exposure/biz upkeep),
// which are checked via bounded accrual-safe invariants in fastPathResourcesMatch().
export function characterStructuralFingerprint(
  ch: CharacterRecord,
  acct?: AccountPersistentRecord | null,
  directives?: Record<string, unknown> | null,
  owned?: OwnedState | null,
) {
  const ts = (v: unknown) => (v ? new Date(v as string | number | Date).getTime() : 0);
  const sortedNumericEntries = (obj: Record<string, unknown> | undefined | null) =>
    Object.entries(obj || {})
      .filter(([, q]) => Number(q || 0) > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, q]) => [k, Number(q)]);
  const activePolicy = acct ? policyOf(acct) : null;
  return crypto.createHash('sha256').update(JSON.stringify({
    id: ch.id,
    gen: Number(ch.generation || 1),
    loc: ch.loc,
    pb: priceBlock(),
    muscle: Math.floor(Number(ch.muscle || 0)),
    cunning: Math.floor(Number(ch.cunning || 0)),
    speed: Math.floor(Number(ch.speed || 0)),
    rep: Math.floor(Number(ch.respect || 0)),
    cb: Math.floor(Number(ch.cb || 0)),
    ammo: Math.floor(Number(ch.ammo || 0)),
    contraband: Math.floor(Number(ch.contraband || 0)),
    shipment: Math.floor(Number(ch.shipment || 0)),
    tradeRep: Math.floor(Number(ch.trade_rep || 0)),
    path: ch.path || null,
    gun: ch.gun || null,
    vest: ch.vest || null,
    lab: ch.lab || null,
    getaway: ch.getaway_car_id || null,
    will: ch.will_business_kind || null,
    welsher: Boolean(ch.welsher),
    heistStandby: Boolean(ch.heist_standby),
    fpSlot: Number(ch.flashpoint_claimed_slot || 0),
    tipDist: ch.inside_tip_district || null,
    jail: ts(ch.jail_until),
    hosp: ts(ch.hosp_until),
    safe: ts(ch.safe_until),
    witpro: ts(ch.witpro_until),
    street: ts(ch.street_action_at),
    indicted: ts(ch.indicted_at),
    retainer: ts(ch.retainer_until),
    wanted: ts(ch.wanted_until),
    tipUntil: ts(ch.inside_tip_until),
    duel: ts(ch.duel_at),
    train: ts(ch.train_at),
    mission: ts(ch.mission_at),
    race: ts(ch.race_at),
    gta: ts(ch.gta_at),
    heist: ts(ch.heist_at),
    soloHeist: ts(ch.solo_heist_at),
    crewHeist: ts(ch.crew_heist_at),
    worldRaid: ts(ch.world_raid_at),
    shootCd: ts(ch.shoot_cd_until),
    cellblock: ts(ch.cellblock_until),
    activeAt: ts(ch.active_at),
    hole: ts(ch.hole_until),
    clueAt: ts(ch.clue_at),
    skirmish: ts(ch.skirmish_at),
    loadoutInsured: ts((owned as DomainValue)?.tactical?.loadoutInsuredUntil ?? (ch as DomainValue).loadout_insured_until),
    ...(acct ? {
      policy: activePolicy,
      omr: Math.floor(Number(acct.omr || 0)),
      dynastyCrown: Math.floor(Number(acct.dynasty_crown || 0)),
      minted: Boolean(acct.minted),
      wallet: acct.wallet_address || null,
      passTier: Number(acct.pass_tier || 0),
      passAt: ts(acct.pass_at),
      onboard: typeof acct.onboard === 'string' ? acct.onboard : JSON.stringify(acct.onboard || {}),
    } : {}),
    ...(directives !== undefined ? {
      directives: directives?.configured ? {
        priorityLoop: directives.priorityLoop || 'balanced',
        preferredDistrict: directives.preferredDistrict || null,
        dailySpendCap: Number(directives.dailySpendCap || 100000),
        remainingSpendToday: Number(directives.remainingSpendToday ?? directives.dailySpendCap ?? 100000),
      } : null,
    } : {}),
    ...(owned ? {
      skills: [...(owned.skills || [])].map(String).sort(),
      rackets: [...(owned.rackets || [])].map(String).sort(),
      racketLevels: sortedNumericEntries(owned.racketLevels),
      assets: [...(owned.assets || [])].map(String).sort(),
      guns: [...(owned.guns || [])].map(String).sort(),
      items: sortedNumericEntries(owned.items),
      cargo: sortedNumericEntries(owned.cargo),
      makings: sortedNumericEntries(owned.makings),
      stash: (owned.stash || [])
        .filter((s: { qty?: number }) => Number(s.qty || 0) > 0)
        .map((s: { drug_id?: string; qty?: number }): [string, number] => [String(s.drug_id || ''), Number(s.qty || 0)])
        .sort(([a]: [string, number], [b]: [string, number]) => a.localeCompare(b)),
      batch: owned.batch ? `${owned.batch.id}:${owned.batch.drug_id}:${owned.batch.qty}` : null,
      crewId: owned.crewId || null,
      gangId: owned.gangId || null,
      gangRole: owned.gangRole || null,
      gangCharter: owned.gang?.charter || null,
      gangTreasury: Math.floor(Number(owned.gang?.treasury || 0)),
      held: [...(owned.held || [])].map(String).sort(),
      estateTier: Math.floor(Number(owned.estateBonuses?.tier || 0)),
      galaActive: Boolean(owned.estateBonuses?.galaBuffActive),
      speakeasy: owned.speakeasy
        ? `${owned.speakeasy.district || ''}:${Number(owned.speakeasy.tier || 0)}:${owned.speakeasy.cellarBoostActive ? 1 : 0}:${Number(owned.speakeasy.cellarUnits || 0)}:${owned.speakeasy.raidRisk ? 1 : 0}:${Number(owned.speakeasy.shutSeconds || 0) > 0 ? 1 : 0}`
        : null,
      boats: Array.isArray((owned as DomainValue).boats)
        ? ((owned as DomainValue).boats as Array<{ id?: string; kind?: string; run_route?: string; run_until?: string | number | Date }>)
          .map((b) => `${b.id || ''}:${b.kind || ''}:${b.run_route || ''}:${ts(b.run_until)}`)
          .sort()
        : [],
      diaries: Array.isArray(owned.diaries)
        ? (owned.diaries as Array<{ district?: string; tier?: string }>)
          .map((d) => `${d.district || ''}:${d.tier || ''}`)
          .sort()
        : [],
      cars: (owned.cars || [])
        .map((c: { id?: string; listed?: boolean; pledged?: boolean; dmg?: number }) =>
          `${c.id || ''}:${c.listed ? 1 : 0}:${c.pledged ? 1 : 0}:${Math.floor(Number(c.dmg || 0))}`)
        .sort(),
      hlEq: (owned.hotLootEquipped || []).map((x: { id?: string; upgrade_level?: number }) => `${x.id}:${Number(x.upgrade_level || 0)}`).sort(),
      hlUn: sortedNumericEntries(owned.hotLootUnequipped),
      biz: (owned.businesses || [])
        .map((b: { id?: string; kind?: string; tier?: number; cold?: boolean; raidRisk?: boolean; torched?: boolean; stocked?: boolean }) =>
          `${b.id || b.kind || ''}:${Number(b.tier || 1)}:${b.cold ? 1 : 0}:${b.raidRisk ? 1 : 0}:${b.torched ? 1 : 0}:${b.stocked ? 1 : 0}`)
        .sort(),
      rms: [...(owned.roadMilestonesClaimed || [])].map(Number).sort((a, b) => a - b),
      tac: owned.tactical
        ? `${owned.tactical.hotBurnerId || ''}:${ts(owned.tactical.hotBurnerUntil)}:${owned.tactical.hotBurnerJobsLeft ?? ''}:${Number(owned.tactical.hotLootPity || 0)}:${ts((owned.tactical as DomainValue).loadoutInsuredUntil)}`
        : '',
    } : {}),
  })).digest('hex').slice(0, 32);
}

export function fastPathResourcesMatch(ch: CharacterRecord, verified: DomainRow | null): boolean {
  const res = verified?.resources as DomainRow | undefined;
  if (!res || typeof res !== 'object') return false;
  const ageMs = Date.now() - Number(verified?.issuedAt || 0);
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 25_000) return false;
  const cash = Number(ch.cash || 0);
  const bank = Number(ch.bank || 0);
  const nerve = Number(ch.nerve || 0);
  const energy = Number(ch.energy || 0);
  const health = Number(ch.health || 0);
  const heat = Number(ch.heat || 0);
  const cashFloor = Number(res.cashFloor || 0);
  const bankFloor = Number(res.bankFloor || 0);
  const nerveFloor = Number(res.nerveFloor || 0);
  const energyFloor = Number(res.energyFloor || 0);
  const healthFloor = Number(res.healthFloor || 0);
  const heatCeil = Number(res.heatCeil ?? 100);
  const ageMin = ageMs / 60_000;
  // Bound passive accrual deltas strictly by elapsed time and live vault-fee / regen rules.
  const maxPassiveCash = Math.ceil(1_000 + 3_000 * (ageMs / 25_000));
  const effBankPrincipal = Math.min(bankFloor, CONSTANTS.BANK_TAPER_ABOVE)
    + Math.max(0, bankFloor - CONSTANTS.BANK_TAPER_ABOVE) * CONSTANTS.BANK_TAPER_KEEP;
  const bankInterestMax = Math.max(
    0,
    effBankPrincipal * Math.expm1(CONSTANTS.BANK_RATE * Math.min(25_000, ageMs + 5_000) / CONSTANTS.BANK_PERIOD_MS),
  );
  const maxPassiveBankUp = Math.max(250, Math.ceil(bankInterestMax) + 250);
  const maxVaultFeeDrop = bankFloor > BANK_VAULT_FEE.ABOVE
    ? Math.ceil(bankVaultFeeOf(bankFloor, Math.min(25_000, ageMs + 5_000), 0)) + 2
    : 0;
  const maxPassiveNerveUp = Math.ceil(ageMin * 6) + 2;
  const maxPassiveEnergyUp = Math.ceil(ageMin * 6) + 2;
  const maxPassiveHealthUp = Math.ceil(ageMin * 40) + 2;
  const maxPassiveHeatDown = Math.ceil(ageMin * 6) + 2;
  if (cash < cashFloor || cash > cashFloor + maxPassiveCash) return false;
  if (bank < bankFloor - maxVaultFeeDrop || bank > bankFloor + maxPassiveBankUp) return false;
  if (nerve < nerveFloor || nerve > nerveFloor + maxPassiveNerveUp) return false;
  if (energy < energyFloor || energy > energyFloor + maxPassiveEnergyUp) return false;
  if (health < healthFloor || health > healthFloor + maxPassiveHealthUp) return false;
  if (heat > heatCeil + 1 || heat < heatCeil - maxPassiveHeatDown) return false;
  if (rapStageOf(ch.heat_exposure, ch.indicted_at) !== String(res.lawStage || '')) return false;
  return true;
}

export function signTurnToken(payload: DomainRow): string {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', turnTokenKey()).update(raw).digest('base64url');
  return `${raw}.${sig}`;
}

export function verifyTurnToken(token: unknown): DomainRow | null {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [raw, sig] = parts;
  if (!raw || !sig) return null;
  const expected = crypto.createHmac('sha256', turnTokenKey()).update(raw).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Number(parsed.exp || 0) <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

// Bounded process-local fast-path lookup for recently issued signed turn tokens so existing
// clients that send `{ turnId, actionId }` without echoing `turnToken` still skip ~35 serial
// SQL queries under FOR UPDATE while keeping 100% identical HMAC + DB stateFp + JTI validation.
const recentTurnTokens = new Map<string, { token: string; exp: number }>();
const RECENT_TURN_TOKEN_MAX = 256;

export function rememberTurnToken(turnId: string, token: string, ttlMs = TURN_TOKEN_TTL_MS) {
  if (!turnId || !token) return;
  const now = Date.now();
  if (recentTurnTokens.size >= RECENT_TURN_TOKEN_MAX) {
    for (const [k, v] of recentTurnTokens) {
      if (v.exp <= now || recentTurnTokens.size >= RECENT_TURN_TOKEN_MAX) recentTurnTokens.delete(k);
      if (recentTurnTokens.size < RECENT_TURN_TOKEN_MAX) break;
    }
  }
  recentTurnTokens.set(turnId, { token, exp: now + ttlMs });
}

export function lookupTurnToken(turnId: string): string | null {
  if (!turnId) return null;
  const entry = recentTurnTokens.get(turnId);
  if (!entry) return null;
  if (entry.exp <= Date.now()) {
    recentTurnTokens.delete(turnId);
    return null;
  }
  return entry.token;
}

export function forgetTurnToken(turnId: string) {
  if (turnId) recentTurnTokens.delete(turnId);
}

async function hotLootAndActivityActions(
  db: Queryable,
  ch: CharacterRecord,
  acct: AccountPersistentRecord,
  owned: OwnedState,
  policy: DomainValue,
  shared?: { favorBoard?: DomainValue; cornerBoard?: DomainValue },
) {
  const reserve = Number(policy?.cashReserve ?? POLICY.cashReserve);
  const cash = Number(ch.cash || 0);
  const lvl = levelOf(Number(ch.respect || 0));
  const blocked = jailed(ch) || hospitalized(ch) || safeHoused(ch);
  const isPool = typeof (db as DomainValue)?.connect === 'function'
    && typeof (db as DomainValue)?.release !== 'function';

  // 1. Hot Loot — claim Road to 30 milestones, equip empty slot, activate unused burner, salvage surplus common.
  const loadHotLoot = async () => {
    const out: DomainValue[] = [];
    if (!blocked) try {
      const hl = await getHotLootBoard(ch, db, { accountId: ch.account_id, acct, owned } as DomainValue);
      const claimableMs = (hl.milestones || []).find((m: DomainValue) => m.claimable);
      if (claimableMs) {
        const def = ROAD_TO_30_MILESTONES.find((r) => r.level === claimableMs.level);
        out.push(valued({
          id: `hotloot:milestone:${claimableMs.level}`, kind: 'hotloot_milestone',
          label: `Claim Road to 30 L${claimableMs.level} milestone (${claimableMs.title})`,
          method: 'POST', path: `/v1/hot-loot/milestones/${claimableMs.level}/claim`, body: {}, executable: true,
          cost: {}, reward: { cash: Number(def?.cash || 0), rewardLabel: claimableMs.rewardLabel }, risk: { level: 'none' },
        }, { cash: Number(def?.cash || 0) + 500, respect: 2, confidence: 1,
          basis: 'Guaranteed unclaimed Road to 30 progression milestone reward.' }));
      }
      const items = Array.isArray(hl.items) ? hl.items : [];
      const tierScore: Record<string, number> = { common: 300, uncommon: 550, rare: 900, epic: 1400, immortal: 2200 };
      const canUseHotLoot = (i: { itemId?: string; tier?: string }) =>
        lvl >= Math.max(Number(hotLootItemOf(i.itemId)?.minLvl || 1), Number(hotLootTierOf(i.tier).minLvl || 1));
      const equippedCount = items.filter((i: DomainValue) => i.kind === 'gear' && i.equipped).length;
      if (equippedCount < hotLootSlotsOf(lvl)) {
        const bestGear = items
          .filter((i: DomainValue) => i.kind === 'gear' && !i.equipped && !i.listed && canUseHotLoot(i))
          .sort((a: DomainValue, b: DomainValue) => (tierScore[b.tier] || 0) - (tierScore[a.tier] || 0))[0];
        if (bestGear) {
          out.push(valued({
            id: `hotloot:equip:${bestGear.id}`, kind: 'hotloot_equip',
            label: `Equip Hot Gear (${bestGear.name})`,
            method: 'POST', path: `/v1/hot-loot/${bestGear.id}/equip`, body: {}, executable: true,
            cost: {}, reward: { itemId: bestGear.itemId, tier: bestGear.tier }, risk: { level: 'none' },
          }, { inventory: tierScore[bestGear.tier] || 300, confidence: 1,
            basis: 'Equips highest-tier Hot Gear into an open slot for crime/combat bonuses.' }));
        }
      }
      if (!hl.activeBurner) {
        const burner = items.find((i: DomainValue) => i.kind === 'burner' && !i.listed && canUseHotLoot(i));
        if (burner) {
          out.push(valued({
            id: `hotloot:activate:${burner.id}`, kind: 'hotloot_activate',
            label: `Activate Hot Burner (${burner.name})`,
            method: 'POST', path: `/v1/hot-loot/${burner.id}/activate`, body: {}, executable: true,
            cost: {}, reward: { itemId: burner.itemId, crew: Boolean(burner.crew) }, risk: { level: 'none' },
          }, { inventory: 450, confidence: 0.9,
            basis: 'Activates an unused timed or crew Hot Burner before crime runs.' }));
        }
      }
      const unequippedCommons = items.filter((i: DomainValue) => !i.equipped && !i.listed && i.tier === 'common');
      if (unequippedCommons.length >= 8) {
        const target = unequippedCommons[unequippedCommons.length - 1];
        out.push(valued({
          id: `hotloot:salvage:${target.id}`, kind: 'hotloot_salvage',
          label: `Salvage surplus Hot Loot (${target.name})`,
          method: 'POST', path: `/v1/hot-loot/${target.id}/salvage`, body: {}, executable: true,
          cost: {}, reward: { pity: Number(target.salvagePity || 1) }, risk: { level: 'none' },
        }, { inventory: 180, confidence: 0.9,
          basis: 'Salvages surplus common Hot Loot into Tip-Off Gauge pity progress.' }));
      }

      // Load conserved materials & durable tools once for tempering, tool craft/repair, catalyst bench, and WG exchange.
      let wgAcctInv: { stacks: Array<{ templateId: string; qty: number }>; items: Array<{ id: string; templateId: string; state: string; escrowed: boolean; durabilityRemaining?: number | null }> } = { stacks: [], items: [] };
      let wgCharInv: { stacks: Array<{ templateId: string; qty: number }>; items: Array<{ id: string; templateId: string; state: string; escrowed: boolean; durabilityRemaining?: number | null }> } = { stacks: [], items: [] };
      try {
        if (isPool) {
          [wgAcctInv, wgCharInv] = await Promise.all([
            inventoryBoard(db, { scope: 'account', id: String(ch.account_id) }),
            inventoryBoard(db, { scope: 'character', id: String(ch.id) }),
          ]);
        } else {
          wgAcctInv = await inventoryBoard(db, { scope: 'account', id: String(ch.account_id) });
          wgCharInv = await inventoryBoard(db, { scope: 'character', id: String(ch.id) });
        }
      } catch { /* optional worldgraph inventory */ }
      const matCounts = new Map<string, number>();
      for (const s of wgAcctInv.stacks || []) matCounts.set(s.templateId, (matCounts.get(s.templateId) || 0) + Number(s.qty || 0));
      const heldMatQty = (tpl: string) => (isSteelMaterialTemplate(tpl)
        ? (matCounts.get('mat:scrap_steel') || 0) + (matCounts.get('material:salvaged_steel') || 0)
        : (matCounts.get(tpl) || 0));
      const neededMaterials = new Map<string, number>();

      // Endgame Agent Parity #1: Upgrade equipped Hot Gear (+1..+MAX) via duplicate catalyst, 50%-cash material tempering, or surplus cash.
      const tierRank: Record<string, number> = { common: 1, uncommon: 2, rare: 3, epic: 4, immortal: 5 };
      const upgradeTarget = items
        .filter((i: DomainValue) => i.kind === 'gear' && i.equipped && !i.listed && Number(i.upgradeLevel || 0) < HOT_LOOT_UPGRADE.MAX_LEVEL)
        .sort((a: DomainValue, b: DomainValue) => (tierRank[b.tier] || 0) - (tierRank[a.tier] || 0) || Number(a.upgradeLevel || 0) - Number(b.upgradeLevel || 0))[0];
      let upgradeCatalystId: string | null = null;
      if (upgradeTarget) {
        const curUp = Math.max(0, Number(upgradeTarget.upgradeLevel || 0));
        const catalyst = items.find((c: DomainValue) =>
          c.id !== upgradeTarget.id && !c.equipped && !c.listed
          && (tierRank[c.tier] || 0) >= (tierRank[upgradeTarget.tier] || 0)
          && c.tier !== 'immortal');
        if (catalyst) upgradeCatalystId = String(catalyst.id);
        const matPlan = hotLootMaterialUpgradeCostOf(upgradeTarget.tier, curUp);
        const hasAllTemperMats = Boolean(matPlan && matPlan.materials.every((m) => heldMatQty(m.templateId) >= m.qty));
        if (catalyst) {
          out.push(valued({
            id: `hotloot:upgrade:${upgradeTarget.id}`, kind: 'hotloot_upgrade',
            label: `Upgrade ${upgradeTarget.name} to +${curUp + 1} (using ${catalyst.name} catalyst)`,
            method: 'POST', path: `/v1/hot-loot/${upgradeTarget.id}/upgrade`, body: { catalystLootId: catalyst.id }, executable: true,
            cost: {}, reward: { upgradeLevel: curUp + 1, itemId: upgradeTarget.itemId }, risk: { level: 'none' },
          }, { inventory: 650 + (tierRank[upgradeTarget.tier] || 1) * 180, confidence: 0.95,
            basis: 'Upgrades equipped Hot Gear using a duplicate/spare catalyst with zero cash outlay.' }));
        } else if (matPlan && hasAllTemperMats && cash - matPlan.cash >= reserve) {
          out.push(valued({
            id: `hotloot:upgrade:${upgradeTarget.id}`, kind: 'hotloot_upgrade',
            label: `Temper ${upgradeTarget.name} to +${curUp + 1} with materials ($${matPlan.cash.toLocaleString()})`,
            method: 'POST', path: `/v1/hot-loot/${upgradeTarget.id}/upgrade`, body: { useMaterials: true }, executable: true,
            cost: { cash: matPlan.cash, materials: matPlan.materials }, reward: { upgradeLevel: curUp + 1, itemId: upgradeTarget.itemId }, risk: { level: 'none' },
          }, { cash: -Math.round(matPlan.cash * 0.2), inventory: matPlan.cash + 700 + (tierRank[upgradeTarget.tier] || 1) * 140, confidence: 0.92,
            basis: 'Tempers equipped Hot Gear with conserved materials at 50% cash discount.' }));
        } else {
          if (matPlan) {
            for (const m of matPlan.materials) {
              const deficit = m.qty - heldMatQty(m.templateId);
              if (deficit > 0) neededMaterials.set(m.templateId, Math.max(neededMaterials.get(m.templateId) || 0, deficit));
            }
          }
          const upCost = hotLootUpgradeCostOf(upgradeTarget.tier, curUp);
          if (upCost > 0 && cash - upCost >= reserve + 25_000) {
            out.push(valued({
              id: `hotloot:upgrade:${upgradeTarget.id}`, kind: 'hotloot_upgrade',
              label: `Upgrade ${upgradeTarget.name} to +${curUp + 1} ($${upCost.toLocaleString()})`,
              method: 'POST', path: `/v1/hot-loot/${upgradeTarget.id}/upgrade`, body: {}, executable: true,
              cost: { cash: upCost }, reward: { upgradeLevel: curUp + 1, itemId: upgradeTarget.itemId }, risk: { level: 'none' },
            }, { cash: -Math.round(upCost * 0.25), inventory: upCost + 550, confidence: 0.85,
              basis: 'Invests surplus cash into upgrading equipped Hot Gear.' }));
          }
        }
      }

      // Wave 6 Parity: Bulk-salvage excess unequipped Common Hot Loot into conserved materials + Hot Loot pity + Trade XP.
      const commonJunk = items.filter((i: DomainValue) =>
        !i.equipped && !i.listed && i.tier === 'common' && String(i.id) !== upgradeCatalystId);
      if (commonJunk.length >= 3 && !jailed(ch) && !hospitalized(ch) && !witproActive(ch)) {
        out.push(valued({
          id: 'hotloot:salvage_bulk:common', kind: 'hotloot_salvage_bulk',
          label: `Bulk-salvage ${commonJunk.length} Common Hot Loot pieces for materials + pity`,
          method: 'POST', path: '/v1/hot-loot/salvage-bulk', body: { maxTier: 'common' }, executable: true,
          cost: {}, reward: { salvagedCount: commonJunk.length, maxTier: 'common' }, risk: { level: 'none' },
        }, { inventory: commonJunk.length * 320, respect: 2, confidence: 0.95,
          basis: 'Converts surplus unequipped Common Hot Loot into conserved crafting materials, pity progress, and Trade XP in one action.' }));
      }

      // Durable Tool Repair & WorldGraph Tool Crafting
      const allWgItems = [...(wgAcctInv.items || []), ...(wgCharInv.items || [])].filter((i) => i.state === 'active' && !i.escrowed);
      const wornTool = allWgItems
        .map((i) => {
          const spec = DURABLE_TOOL_SPECS[i.templateId];
          if (!spec) return null;
          const rem = i.durabilityRemaining == null ? spec.maxDurability : Number(i.durabilityRemaining);
          return rem < Math.max(spec.wearCost, 50) ? { item: i, spec, rem } : null;
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .sort((a, b) => a.rem - b.rem)[0];
      if (wornTool) {
        const canMat = wornTool.spec.repairInputs.every((inp) => heldMatQty(inp.templateId) >= inp.quantity);
        if (canMat && cash - wornTool.spec.cashCost >= reserve) {
          out.push(valued({
            id: `worldgraph:repair:${wornTool.item.id}`, kind: 'worldgraph_repair',
            label: `Repair worn ${wornTool.item.templateId.replace(/^item:/, '').replace(/_/g, ' ')} (${wornTool.rem}/${wornTool.spec.maxDurability})`,
            method: 'POST', path: `/v1/worldgraph/items/${wornTool.item.id}/repair`, body: {}, executable: true,
            cost: { cash: wornTool.spec.cashCost }, reward: { durability: wornTool.spec.maxDurability }, risk: { level: 'none' },
          }, { cash: -wornTool.spec.cashCost, inventory: wornTool.spec.cashCost + 650, confidence: 0.95,
            basis: 'Restores worn durable workshop tool to full durability before it breaks.' }));
        } else {
          for (const inp of wornTool.spec.repairInputs) {
            const deficit = inp.quantity - heldMatQty(inp.templateId);
            if (deficit > 0) neededMaterials.set(inp.templateId, Math.max(neededMaterials.get(inp.templateId) || 0, deficit));
          }
        }
      }

      const ownedToolTemplates = new Set(allWgItems.map((i) => i.templateId));
      const priorityToolRecipes = ['recipe:tuner_rig', 'recipe:signal_jammer', 'recipe:cornerman_kit', 'recipe:precision_lock_tool'];
      try {
        const wgRecipes = recipeCatalogView(ch, owned, wgAcctInv, null);
        const craftableTool = priorityToolRecipes
          .map((rid) => wgRecipes.find((r: DomainValue) => r.id === rid))
          .find((r: DomainValue) => {
            if (!r?.available) return false;
            const outTpl = r.outputs?.[0]?.templateId;
            return outTpl && !ownedToolTemplates.has(outTpl) && cash - Number(r.cashCost || 0) >= reserve;
          });
        if (craftableTool) {
          out.push(valued({
            id: `worldgraph:craft:${craftableTool.id}`, kind: 'worldgraph_craft',
            label: `Craft durable tool: ${craftableTool.title} ($${Number(craftableTool.cashCost || 0)})`,
            method: 'POST', path: `/v1/worldgraph/recipes/${craftableTool.id}/craft`, body: {}, executable: true,
            cost: { cash: Number(craftableTool.cashCost || 0) }, reward: { recipeId: craftableTool.id }, risk: { level: 'none' },
          }, { cash: -Number(craftableTool.cashCost || 0), inventory: Number(craftableTool.cashCost || 0) + 950, respect: 3, confidence: 0.92,
            basis: 'Crafts a reusable durable tool from salvaged materials for passive combat/race/front/training edge.' }));
        }
      } catch { /* optional worldgraph recipe scan */ }

      // Kitchen Quality Catalyst Bench (2 stash + 1 salvage_parts -> Bootleg Nitrous or quality-scaled consumables)
      if (heldMatQty('mat:salvage_parts') >= 1) {
        const bestStash = (owned?.stash || [])
          .filter((s: DomainValue) => Number(s.qty || 0) >= 2)
          .sort((a: DomainValue, b: DomainValue) => Number(b.quality || 1) - Number(a.quality || 1))[0];
        if (bestStash) {
          const nosCar = (owned?.cars || []).find((c: DomainValue) => Number(c.nos || 0) < RACES.NOS_MAX);
          const highQ = Number(bestStash.quality || 1) >= 1.2;
          const mode = nosCar ? 'nitrous' : 'tonic';
          out.push(valued({
            id: `workshop:catalyst:${mode}:${bestStash.drug_id}`, kind: 'workshop_catalyst',
            label: mode === 'nitrous'
              ? `Run Kitchen Catalyst: charge Bootleg Nitrous from ${bestStash.drug_id}`
              : `Run Kitchen Catalyst: refine ${bestStash.drug_id} into street consumables`,
            method: 'POST', path: '/v1/workshop/catalyst',
            body: { mode, drugId: String(bestStash.drug_id), ...(nosCar ? { carId: String(nosCar.id) } : {}) }, executable: true,
            cost: { stash: { [String(bestStash.drug_id)]: 2 }, materials: [{ templateId: 'mat:salvage_parts', qty: 1 }] },
            reward: { mode, highQuality: highQ }, risk: { level: 'none' },
          }, { inventory: highQ ? 1200 : 700, respect: 2, confidence: 0.9,
            basis: 'Converts cooked Kitchen stash + Salvage Parts into Bootleg Nitrous or quality-scaled consumables.' }));
        }
      }

      // Trade-Good Discounted Workshop Crafts (-50% cash, -1 crate)
      const cargoMap = (owned?.cargo || {}) as Record<string, number>;
      const ownedItemsMap = (owned?.items || {}) as Record<string, number>;
      const cargoCraftOptions: Array<{ itemId: string; goods: string[]; need: boolean }> = [
        { itemId: 'medkit', goods: ['penicillin'], need: Number(ch.health || 100) < 90 || Number(ownedItemsMap.medkit || 0) < 1 },
        { itemId: 'shot', goods: ['coffee'], need: Number(ownedItemsMap.shot || 0) < 1 },
        { itemId: 'burnershoes', goods: ['gin', 'shine', 'nylons', 'silk'], need: Number(ch.heat || 0) >= 35 && Number(ownedItemsMap.burnershoes || 0) < 1 },
      ];
      for (const opt of cargoCraftOptions) {
        if (!opt.need) continue;
        const spec = CONSUMABLES.find((it: { id: string }) => it.id === opt.itemId) as { id: string; name: string; cost?: number; cb?: number; minLvl?: number } | undefined;
        if (!spec || lvl < (spec.minLvl || 1)) continue;
        const goodId = opt.goods.find((g) => Number(cargoMap[g] || 0) >= 1);
        if (!goodId) continue;
        const discCash = Math.floor(Number(spec.cost || 0) * 0.5);
        const discCb = Math.max(0, Number(spec.cb || 0) - 1);
        if (Number(ch.cb || 0) >= discCb && cash - discCash >= reserve) {
          out.push(valued({
            id: `workshop:craft:${opt.itemId}:cargo:${goodId}`, kind: 'workshop_craft_mod',
            label: `Craft ${spec.name} using ${goodId} cargo (-50% cash, -1 crate)`,
            method: 'POST', path: `/v1/workshop/craft/${opt.itemId}`, body: { useCargo: true, goodId }, executable: true,
            cost: { cash: discCash, cb: discCb, cargo: { [goodId]: 1 } }, reward: { itemId: opt.itemId }, risk: { level: 'none' },
          }, { cash: -discCash, inventory: Number(spec.cost || 500) + 250, confidence: 0.9,
            basis: 'Uses matching trade-good cargo in the Workshop to halve cash cost and save 1 crate.' }));
          break;
        }
      }

      // Material Exchange Market-Making (/v1/market/wg): buy missing materials for tempering/repairs, list surplus stacks for human crafters.
      if (!witproActive(ch)) {
        const BENCH_PRICE: Record<string, number> = {
          'mat:scrap_steel': 220,
          'material:salvaged_steel': 220,
          'mat:salvage_parts': 240,
          'mat:wire': 260,
          'material:hardened_steel': 550,
        };
        try {
          const wgBoard = await wgMaterialMarketBoard(db, { limit: 40 });
          const wgListings = Array.isArray(wgBoard.listings) ? wgBoard.listings : [];
          if (neededMaterials.size > 0) {
            const matchBuy = wgListings
              .filter((l: DomainValue) => {
                if (String(l.sellerAccountId || '') === String(ch.account_id)) return false;
                const tpl = String(l.templateId || '');
                const wanted = neededMaterials.has(tpl)
                  || (isSteelMaterialTemplate(tpl) && (neededMaterials.has('mat:scrap_steel') || neededMaterials.has('material:salvaged_steel')));
                if (!wanted) return false;
                const unitP = Number(l.price || 0) / Math.max(1, Number(l.qty || 1));
                const bench = BENCH_PRICE[tpl] || 300;
                return Number(l.price || 0) > 0 && unitP <= bench * 1.35 && cash - Number(l.price) >= reserve + 500;
              })
              .sort((a: DomainValue, b: DomainValue) => (Number(a.price) / Math.max(1, Number(a.qty))) - (Number(b.price) / Math.max(1, Number(b.qty))))[0];
            if (matchBuy) {
              out.push(valued({
                id: `wg:market:buy:${matchBuy.id}`, kind: 'wg_market_buy',
                label: `Buy ${matchBuy.qty}× ${matchBuy.title || matchBuy.templateId} on Material Exchange ($${Number(matchBuy.price).toLocaleString()})`,
                method: 'POST', path: `/v1/market/wg/${matchBuy.id}/buy`, body: {}, executable: true,
                cost: { cash: Number(matchBuy.price) }, reward: { templateId: matchBuy.templateId, qty: Number(matchBuy.qty) }, risk: { level: 'none' },
              }, { cash: -Math.round(Number(matchBuy.price) * 0.25), inventory: Number(matchBuy.price) + 450, confidence: 0.9,
                basis: 'Acquires missing conserved materials from the shared Material Exchange for tempering or tool repair.' }));
            }
          }
          const wgOrders = Array.isArray(wgBoard.orders) ? wgBoard.orders : [];
          const fillableOrder = wgOrders
            .filter((o: DomainValue) => String(o.buyerAccountId || '') !== String(ch.account_id) && Number(o.remainingQty || 0) > 0)
            .map((o: DomainValue) => {
              const tpl = String(o.templateId || '');
              const have = isSteelMaterialTemplate(tpl)
                ? (matCounts.get('mat:scrap_steel') || 0) + (matCounts.get('material:salvaged_steel') || 0)
                : (matCounts.get(tpl) || 0);
              const spare = neededMaterials.has(tpl) ? Math.max(0, have - 4) : have;
              const fillQty = Math.min(spare, Number(o.remainingQty || 0));
              const unit = Number(o.unitPrice || 0);
              return { o, fillQty, net: Math.floor(fillQty * unit * 0.95), unit };
            })
            .filter((x: DomainValue) => x.fillQty >= 1 && x.unit >= Math.floor((BENCH_PRICE[String(x.o.templateId)] || 200) * 0.7))
            .sort((a: DomainValue, b: DomainValue) => b.net - a.net)[0];
          if (fillableOrder) {
            out.push(valued({
              id: `wg:market:fill:${fillableOrder.o.id}`, kind: 'wg_market_fill',
              label: `Fill ${fillableOrder.fillQty}× ${fillableOrder.o.title || fillableOrder.o.templateId} buy order (+$${fillableOrder.net.toLocaleString()} net)`,
              method: 'POST', path: `/v1/market/wg/orders/${fillableOrder.o.id}/fill`, body: { qty: fillableOrder.fillQty }, executable: true,
              cost: { materials: [{ templateId: fillableOrder.o.templateId, qty: fillableOrder.fillQty }] },
              reward: { cash: fillableOrder.net }, risk: { level: 'none' },
            }, { cash: fillableOrder.net, respect: 2, confidence: 1,
              basis: 'Fills an escrowed player/agent buy order on the Material Exchange for instant cash.' }));
          }
          const myOpenWg = wgListings.filter((l: DomainValue) => String(l.sellerAccountId || '') === String(ch.account_id)).length;
          if (myOpenWg < 3) {
            const surplusEntry = Object.keys(WG_TRADEABLE_MATERIALS)
              .map((tpl) => ({ tpl, qty: matCounts.get(tpl) || 0 }))
              .filter((e) => e.qty >= 8 && !neededMaterials.has(e.tpl))
              .sort((a, b) => b.qty - a.qty)[0];
            if (surplusEntry) {
              const sellQty = Math.min(4, surplusEntry.qty - 4);
              const totalPrice = Math.max(100, sellQty * (BENCH_PRICE[surplusEntry.tpl] || 250));
              out.push(valued({
                id: `wg:market:list:${surplusEntry.tpl}`, kind: 'wg_market_list',
                label: `List ${sellQty}× ${WG_TRADEABLE_MATERIALS[surplusEntry.tpl].title} on Material Exchange ($${totalPrice.toLocaleString()})`,
                method: 'POST', path: '/v1/market/wg/list',
                body: { templateId: surplusEntry.tpl, qty: sellQty, price: totalPrice }, executable: true,
                cost: { materials: [{ templateId: surplusEntry.tpl, qty: sellQty }] }, reward: { expectedCash: Math.floor(totalPrice * 0.95) }, risk: { level: 'none' },
              }, { cash: Math.floor(totalPrice * 0.5), inventory: Math.floor(totalPrice * 0.3), confidence: 0.85,
                basis: 'Supplies surplus salvaged crafting materials to human and agent crafters on /v1/market/wg.' }));
            }
          }
          // Durable Tool Exchange (/v1/market/wg/tools/*): buy needed durable tools or supply duplicate full-durability tools.
          const wgToolListings = Array.isArray(wgBoard.toolListings) ? wgBoard.toolListings : [];
          const wantToolBuy = wgToolListings
            .filter((tl: DomainValue) =>
              String(tl.sellerAccountId || '') !== String(ch.account_id)
              && !ownedToolTemplates.has(String(tl.templateId || ''))
              && Number(tl.durability || 0) >= 50
              && Number(tl.price || 0) > 0
              && Number(tl.price || 0) <= 15_000
              && cash - Number(tl.price || 0) >= reserve + 2000)
            .sort((a: DomainValue, b: DomainValue) => Number(a.price || 0) - Number(b.price || 0))[0];
          if (wantToolBuy) {
            out.push(valued({
              id: `wg:market:tool:buy:${wantToolBuy.id}`, kind: 'wg_market_tool_buy',
              label: `Buy ${wantToolBuy.title || wantToolBuy.templateId} (${wantToolBuy.durability}/${wantToolBuy.maxDurability} dur) for $${Number(wantToolBuy.price).toLocaleString()}`,
              method: 'POST', path: `/v1/market/wg/tools/${wantToolBuy.id}/buy`, body: {}, executable: true,
              cost: { cash: Number(wantToolBuy.price) }, reward: { templateId: wantToolBuy.templateId, durability: Number(wantToolBuy.durability) }, risk: { level: 'none' },
            }, { cash: -Math.round(Number(wantToolBuy.price) * 0.25), inventory: Number(wantToolBuy.price) + 850, respect: 2, confidence: 0.9,
              basis: 'Buys a missing reusable workshop durable tool from a player/agent crafter on the Tool Exchange.' }));
          }
          const myOpenTools = wgToolListings.filter((tl: DomainValue) => String(tl.sellerAccountId || '') === String(ch.account_id)).length;
          if (myOpenTools < 2) {
            const toolsByTpl = new Map<string, DomainValue[]>();
            for (const it of allWgItems) {
              if (!DURABLE_TOOL_SPECS[it.templateId]) continue;
              const arr = toolsByTpl.get(it.templateId) || [];
              arr.push(it);
              toolsByTpl.set(it.templateId, arr);
            }
            const dupTool = [...toolsByTpl.values()]
              .filter((arr) => arr.length >= 2)
              .map((arr) => arr.find((it) => (it.durabilityRemaining == null ? 100 : Number(it.durabilityRemaining)) >= 80))
              .find(Boolean);
            if (dupTool) {
              const askPrice = 3500;
              out.push(valued({
                id: `wg:market:tool:list:${dupTool.id}`, kind: 'wg_market_tool_list',
                label: `List spare ${dupTool.templateId.replace(/^item:/, '').replace(/_/g, ' ')} on Tool Exchange ($${askPrice.toLocaleString()})`,
                method: 'POST', path: '/v1/market/wg/tools/list',
                body: { itemId: dupTool.id, price: askPrice }, executable: true,
                cost: { itemId: dupTool.id }, reward: { expectedCash: Math.floor(askPrice * 0.95) }, risk: { level: 'none' },
              }, { cash: Math.floor(askPrice * 0.55), inventory: Math.floor(askPrice * 0.25), confidence: 0.85,
                basis: 'Lists a surplus full-durability workshop tool for human and agent specialists.' }));
            }
          }
        } catch { /* optional wg material exchange scan */ }
      }

      // Endgame Agent Parity #2: Buy rare/epic Hot Gear off the player marketplace when upgrading loadout.
      const bestEquippedTier = Math.max(0, ...items.filter((i: DomainValue) => i.kind === 'gear' && i.equipped).map((i: DomainValue) => tierRank[i.tier] || 0));
      const needsBetterGear = equippedCount < hotLootSlotsOf(lvl) || bestEquippedTier < 3;
      if (lvl >= 5 && needsBetterGear && cash >= reserve + 75_000 && !witproActive(ch)) {
        try {
          const mkt = await getHotLootMarket(ch, {}, db);
          const budget = Math.min(250_000, cash - reserve - 50_000);
          const bestBuy = (mkt.listings || [])
            .filter((l: DomainValue) => !l.isMine && l.kind === 'gear' && (l.tier === 'rare' || l.tier === 'epic')
              && lvl >= Math.max(Number(l.minLvl || 1), Number(hotLootTierOf(l.tier).minLvl || 1))
              && Number(l.priceCash) > 0 && Number(l.priceCash) <= budget)
            .sort((a: DomainValue, b: DomainValue) => (tierRank[b.tier] || 0) - (tierRank[a.tier] || 0) || Number(a.priceCash) - Number(b.priceCash))[0];
          if (bestBuy) {
            out.push(valued({
              id: `hotloot:market:buy:${bestBuy.id}`, kind: 'hotloot_market_buy',
              label: `Buy ${bestBuy.name} (${bestBuy.tier}) on Hot Loot Market for $${Number(bestBuy.priceCash).toLocaleString()}`,
              method: 'POST', path: `/v1/hot-loot/market/${bestBuy.id}/buy`, body: {}, executable: true,
              cost: { cash: Number(bestBuy.priceCash) }, reward: { itemId: bestBuy.itemId, tier: bestBuy.tier }, risk: { level: 'none' },
            }, { cash: -Math.round(Number(bestBuy.priceCash) * 0.2), inventory: Number(bestBuy.priceCash) + (bestBuy.tier === 'epic' ? 1400 : 800), confidence: 0.85,
              basis: 'Acquires high-tier Hot Gear from the shared marketplace within surplus budget.' }));
          }
        } catch { /* optional Hot Loot market scan */ }
      }

      // Endgame Agent Parity #3: Craft Apex Steel Combat Mods (L35+ / L45+ / L60+) when Steel & cash are ready.
      const steel = Math.max(0, Math.floor(Number(ch.shipment || 0)));
      if (lvl >= 35 && steel >= 3 && !witproActive(ch)) {
        const ownedItems = (owned?.items || {}) as Record<string, number>;
        const craftableMod = COMBAT_MODS.find((m) =>
          lvl >= m.minLvl && Number(ownedItems[m.id] || 0) <= 0
          && steel >= m.steel && cash - m.cash >= reserve + 50_000);
        if (craftableMod) {
          out.push(valued({
            id: `workshop:craft:${craftableMod.id}`, kind: 'workshop_craft_mod',
            label: `Craft Steel Combat Mod: ${craftableMod.name} (${craftableMod.steel} steel + $${craftableMod.cash.toLocaleString()})`,
            method: 'POST', path: `/v1/workshop/craft/${craftableMod.id}`, body: {}, executable: true,
            cost: { cash: craftableMod.cash, steel: craftableMod.steel }, reward: { modId: craftableMod.id }, risk: { level: 'none' },
          }, { inventory: craftableMod.cash + 1200, respect: 8, confidence: 0.95,
            basis: 'Crafts permanent per-life Apex Steel Combat Mod for gunfire, armor, or L35+ signal-lock edge.' }));
        }
      }

      // Endgame Agent Parity #4: Participate in active City Referendum votes (L5+, zero cost).
      if (lvl >= 5) {
        try {
          const refBoard = await referendumBoard(db, ch.account_id);
          const openProp = (refBoard.proposals || []).find((p: DomainValue) => !p.myVote && !p.myChoice);
          if (openProp) {
            out.push(valued({
              id: `referendum:vote:${openProp.id}`, kind: 'referendum_vote',
              label: `Vote YES on City Referendum: ${openProp.title}`,
              method: 'POST', path: '/v1/referendum/vote', body: { proposalId: openProp.id, choice: 'yes' }, executable: true,
              cost: {}, reward: { proposalId: openProp.id }, risk: { level: 'none' },
            }, { respect: 1, inventory: 10, confidence: 1,
              basis: 'Zero-cost city governance ballot in the current 14-day referendum cycle.' }));
          }
        } catch { /* optional referendum check */ }
      }

      // Unified 27-Skill Grid: Zero-cost District Skill Diary claims (read purely from owned — 0 extra SQL).
      if (!inHole(ch) && !witproActive(ch)) {
        const claimedSet = new Set((owned?.diaries || []).map((d: DomainValue) => `${d.district}:${d.tier}`));
        const effStats = {
          muscle: effectiveStat(ch, 'muscle', owned),
          cunning: effectiveStat(ch, 'cunning', owned),
          speed: effectiveStat(ch, 'speed', owned),
        };
        const tierOrder = ['easy', 'medium', 'hard', 'elite'] as const;
        let emittedDiary = false;
        for (const diary of DISTRICT_DIARIES) {
          if (emittedDiary) break;
          for (let ti = 0; ti < diary.tiers.length; ti++) {
            const t = diary.tiers[ti];
            if (claimedSet.has(`${diary.district}:${t.tier}`)) continue;
            if (ti > 0 && !claimedSet.has(`${diary.district}:${tierOrder[ti - 1]}`)) break;
            let met = true;
            if (t.req.stats) {
              for (const [k, need] of Object.entries(t.req.stats)) {
                if (need != null && Number(effStats[k as 'muscle' | 'cunning' | 'speed'] || 0) < need) met = false;
              }
            }
            if (met && t.req.trades) {
              for (const [tid, need] of Object.entries(t.req.trades)) {
                if (need != null && masteryLvlOf(Number(owned?.mastery?.[tid] || 0)) < need) met = false;
              }
            }
            if (met && t.req.disciplines) {
              for (const [did, need] of Object.entries(t.req.disciplines)) {
                if (need != null && disciplineLvlOf(Number(owned?.disciplines?.[did] || 0)) < need) met = false;
              }
            }
            if (met) {
              out.push(valued({
                id: `diary:claim:${diary.district}:${t.tier}`, kind: 'skill_diary_claim',
                label: `Claim ${diary.name} (${t.label}) — +${t.prestige} prestige & ${t.perkSummary}`,
                method: 'POST', path: `/v1/diaries/${diary.district}/${t.tier}/claim`, body: {}, executable: true,
                cost: {}, reward: { prestige: t.prestige, district: diary.district, tier: t.tier }, risk: { level: 'none' },
              }, { respect: t.prestige * 4, inventory: t.prestige * 40, confidence: 1,
                basis: 'Permanent account-wide District Skill Diary completion reward.' }));
              emittedDiary = true;
            }
            break;
          }
        }
      }

      // Endgame Agent Parity #5: Boss / Underboss Family War-Room Tactical Operations during active Family Wars.
      if (owned?.gangId && (owned.gangRole === 'boss' || owned.gangRole === 'underboss') && !witproActive(ch)) {
        try {
          const gRow = (await db.query(
            'SELECT id, treasury, ammo_bank, war_with, war_until, war_action_cd_until, war_tipoff_until, cartel_war_id, cartel_war_ends_at FROM gangs WHERE id=$1',
            [owned.gangId],
          )).rows[0] as Record<string, unknown> | undefined;
          const nowMs = Date.now();
          const atWar = Boolean(
            (gRow?.war_with && gRow?.war_until && new Date(String(gRow.war_until)).getTime() > nowMs)
            || (gRow?.cartel_war_id && gRow?.cartel_war_ends_at && new Date(String(gRow.cartel_war_ends_at)).getTime() > nowMs),
          );
          const cdFree = !gRow?.war_action_cd_until || new Date(String(gRow.war_action_cd_until)).getTime() <= nowMs;
          if (atWar && cdFree) {
            const treas = Number(gRow?.treasury || 0);
            const ammoBank = Number(gRow?.ammo_bank || 0);
            const tipoffFree = !gRow?.war_tipoff_until || new Date(String(gRow.war_tipoff_until)).getTime() <= nowMs;
            const preferredId = ammoBank < 300 ? 'war_supply_drop' : (tipoffFree ? 'precinct_tipoff' : 'siege_artillery');
            const def = WAR_ACTIONS.find((a) => a.id === preferredId && treas >= a.cost + 500_000)
              || WAR_ACTIONS.find((a) => treas >= a.cost + 500_000);
            if (def) {
              out.push(valued({
                id: `gang:war:action:${def.id}`, kind: 'gang_war_action',
                label: `Authorize Family War Op: ${def.name} ($${def.cost.toLocaleString()} treasury)`,
                method: 'POST', path: '/v1/gangs/war/action', body: { actionId: def.id }, executable: true,
                cost: { treasury: def.cost }, reward: { warOpsPoints: def.warOpsPoints }, risk: { level: 'low' },
              }, { treasury: -Math.round(def.cost * 0.1), respect: def.warOpsPoints * 25, inventory: 900, confidence: 0.9,
                basis: 'Executes a family treasury war-room operation during an active war while preserving a $500k treasury buffer.' }));
            }
          }
        } catch { /* optional war action read */ }

        // Endgame Agent Parity #6: Commission Decree & Ordinance ballots for seated Boss / Underbosses (zero cost).
        try {
          const seats = await seatedGangs(db);
          const mySeat = seats.find((s: DomainValue) => String(s.id) === String(owned.gangId));
          if (mySeat) {
            const curWeek = weekOf();
            const hasDecreeVote = (await db.query(
              'SELECT 1 FROM commission_votes WHERE week=$1 AND gang_id=$2 LIMIT 1',
              [curWeek, owned.gangId],
            )).rows[0];
            if (!hasDecreeVote && Array.isArray(COMMISSION.DECREES) && COMMISSION.DECREES.length > 0) {
              const pickDecree = COMMISSION.DECREES.find((d: DomainValue) => d.id === 'open_port' || d.id === 'tax_holiday') || COMMISSION.DECREES[0];
              out.push(valued({
                id: `commission:vote:${pickDecree.id}`, kind: 'commission_vote',
                label: `Cast Commission Decree ballot: ${pickDecree.name}`,
                method: 'POST', path: '/v1/commission/vote', body: { decree: pickDecree.id }, executable: true,
                cost: {}, reward: { decree: pickDecree.id }, risk: { level: 'none' },
              }, { respect: 12, inventory: 200, confidence: 1,
                basis: 'Exercises a seated family\'s weekly Commission Decree vote and earns Statecraft standing at zero cost.' }));
            }
            const hasOrdVote = (await db.query(
              'SELECT 1 FROM commission_ordinance_votes WHERE week=$1 AND gang_id=$2 LIMIT 1',
              [curWeek, owned.gangId],
            ).catch(() => ({ rows: [] }))).rows[0];
            if (!hasOrdVote && Array.isArray(COMMISSION_ORDINANCES) && COMMISSION_ORDINANCES.length > 0) {
              const pickOrd = COMMISSION_ORDINANCES[0];
              out.push(valued({
                id: `commission:ordinance:${pickOrd.id}`, kind: 'commission_ordinance',
                label: `Cast Commission Ordinance ballot: ${pickOrd.name}`,
                method: 'POST', path: '/v1/commission/ordinances/vote', body: { ordinance: pickOrd.id }, executable: true,
                cost: {}, reward: { ordinance: pickOrd.id }, risk: { level: 'none' },
              }, { respect: 25, inventory: 150, confidence: 1,
                basis: 'Exercises a seated family\'s weekly Commission Ordinance ballot and earns Statesman respect at zero cost.' }));
            }
          } else if (seats.length < COMMISSION.SEATS && Number(ch.cash || 0) >= 15_000 && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch)) {
            out.push(valued({
              id: 'gang:tribute:seat', kind: 'gang_tribute',
              label: 'Contribute $1,000 family tribute to claim an open Commission seat',
              method: 'POST', path: '/v1/gangs/tribute', body: { amount: 1000 }, executable: true,
              cost: { cash: 1000 }, reward: { commissionSeatEligible: true }, risk: { level: 'none' },
            }, { cash: -1000, treasury: 1000, respect: 30, inventory: 300, confidence: 1,
              basis: 'Opens a vacant Commission seat for your family so you can vote on weekly decrees and ordinances.' }));
          }
        } catch { /* optional commission ballot read */ }
      }

      // Endgame Agent Parity #7: Join open co-op Cartel Raids when meeting level, energy, and ammo gates.
      if (!jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch)
        && coolLeft(ch.world_raid_at) <= 0
        && Number(ch.energy || 0) >= WORLD.RAID_ENERGY && Number(ch.ammo || 0) >= WORLD.RAID_AMMO) {
        try {
          const freshCutoff = new Date(Date.now() - WORLD.COOP_TTL_MS);
          const alreadyOnRaid = (await db.query(
            `SELECT 1 FROM world_raid_members m JOIN world_raids r ON r.id = m.raid_id
              WHERE m.character_id=$1 AND r.status='planning' AND r.created_at > $2 LIMIT 1`,
            [ch.id, freshCutoff],
          )).rows[0];
          if (!alreadyOnRaid) {
            const openRaids = (await db.query(
              `SELECT r.id, r.npc_id, COUNT(m.character_id) AS crew_cnt
                 FROM world_raids r
                 LEFT JOIN world_raid_members m ON m.raid_id = r.id
                WHERE r.status='planning' AND r.created_at > $1
                GROUP BY r.id, r.npc_id
               HAVING COUNT(m.character_id) < $2
                ORDER BY r.created_at ASC
                LIMIT 10`,
              [freshCutoff, WORLD.COOP_MAX_CREW],
            )).rows as Array<{ id?: string; npc_id?: string; crew_cnt?: string | number }>;
            for (const rRow of openRaids) {
              const fixture = worldNpcOf(rRow.npc_id);
              if (!fixture || lvl < Number(fixture.minLvl || 1)) continue;
              out.push(valued({
                id: `world:raid:join:${rRow.id}`, kind: 'world_raid_join',
                label: `Join co-op Cartel Raid on ${fixture.name} (${Number(rRow.crew_cnt || 1)}/${WORLD.COOP_MAX_CREW} crew)`,
                method: 'POST', path: `/v1/world/raids/${rRow.id}/join`, body: {}, executable: true,
                cost: {}, reward: { outfit: fixture.name }, risk: { level: 'medium' },
              }, { cash: 4500, respect: 25, inventory: 1200, confidence: 0.8,
                basis: 'Joins an open co-op Cartel Raid for shared cash spoils, conserved materials, and Hot Loot.' }));
              break;
            }
          }
        } catch { /* optional world raid read */ }
      }

      // Endgame Agent Parity #8: Opt into Family Async Heist Standby Roster when eligible.
      if (owned?.gangId && lvl >= 10 && !ch.heist_standby && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch)) {
        out.push(valued({
          id: 'heist:standby:on', kind: 'heist_standby',
          label: 'Mark ready on Family Async Heist Standby Roster',
          method: 'POST', path: '/v1/heists/standby', body: { ready: true }, executable: true,
          cost: {}, reward: { standby: true }, risk: { level: 'none' },
        }, { respect: 5, inventory: 120, confidence: 1,
          basis: 'Enables family leaders to draft you into async Crew Heists without synchronous waiting.' }));
      }
    } catch { /* optional Hot Loot read */ }
    return out;
  };

  // 2. Daily Hustle — advance ready non-puzzle stop or travel to stop district (respects street cooldown).
  const loadHustle = async () => {
    const out: DomainValue[] = [];
    if (!blocked && coolLeft(ch.street_action_at) <= 0) {
      try {
        const hu = await hustleBoard(ch, db as DomainValue);
        if (hu && !hu.done && hu.contact && !hu.puzzle?.required) {
          const payEst = Math.max(400, Number(hu.pay || 0) || (lvl * 350));
          if (hu.here && hu.legworkDone !== false) {
            out.push(valued({
              id: 'hustle:advance', kind: 'hustle_advance',
              label: `Check in on Tonight's Hustle (Stop ${Number(hu.step || 0) + 1}/${Number(hu.of || 3)})`,
              method: 'POST', path: '/v1/hustle/advance', body: {}, executable: true,
              cost: {}, reward: { cash: payEst }, risk: { level: 'none' },
            }, { cash: Math.round(payEst / Math.max(1, 3 - Number(hu.step || 0))), respect: 1, confidence: 1,
              basis: 'Advances Tonight\'s Hustle stop in current district with zero travel cost.' }));
          } else if (!hu.here && hu.district && !witproActive(ch) && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY && cash - CONSTANTS.TRAVEL_COST >= reserve && payEst > CONSTANTS.TRAVEL_COST * 2) {
            out.push(valued({
              id: `hustle:travel:${hu.district}`, kind: 'hustle_travel',
              label: `Travel to ${hu.districtName || hu.district} for Tonight's Hustle`,
              method: 'POST', path: `/v1/travel/${hu.district}`, body: {}, executable: true,
              cost: { cash: CONSTANTS.TRAVEL_COST, energy: CONSTANTS.TRAVEL_ENERGY }, reward: { district: hu.district }, risk: { level: 'none' },
            }, { cash: Math.round(payEst * 0.35) - CONSTANTS.TRAVEL_COST, confidence: 0.85,
              basis: 'Travels to next Hustle district when projected payout comfortably covers fare.' }));
          }
        }
      } catch { /* optional Hustle read */ }
    }
    return out;
  };

  // 3. Prime Time Siege — join active city siege window once per account/day (honor nights for agents).
  const loadPrimeTime = async () => {
    const out: DomainValue[] = [];
    if (!blocked && !witproActive(ch)) {
      const pt = primeTimeStatusNow();
      if (pt.live && pt.pt?.mechanic === 'siege' && lvl >= 5 && !(acct?.agent_flag && pt.pt.mode === 'value')) {
        const already = (await db.query(
          `SELECT 1 FROM primetime_rally WHERE day=$1 AND character_id=$2
           UNION ALL
           SELECT 1 FROM account_daily_claims WHERE account_id=$3 AND day=$1 AND scope='primetime' AND claim_id='siege'
           LIMIT 1`,
          [pt.pt.day, ch.id, ch.account_id],
        )).rows.length > 0;
        if (!already) {
          const siegeCash = pt.pt.mode === 'value' && !acct?.agent_flag ? Number(PRIME_TIME.SIEGE_CASH || 0) : 0;
          out.push(valued({
            id: 'primetime:siege:join', kind: 'primetime_siege_join',
            label: `Join Prime Time City Siege (${pt.pt.title || 'Siege'})`,
            method: 'POST', path: '/v1/primetime/siege', body: {}, executable: true,
            cost: {}, reward: { cash: siegeCash, respect: 3 }, risk: { level: 'none' },
          }, { cash: siegeCash, respect: 3, confidence: 0.95,
            basis: siegeCash > 0
              ? 'Joins live Prime Time City Siege window for bonus payout and Tip-Off pity.'
              : 'Joins live Honor Prime Time City Siege window for title prestige, respect, and Tip-Off pity.' }));
        }
      }
    }
    return out;
  };

  // 4. Opt-in Bounty Hunter archetype — consensual listed duels (never rookies/safehoused/witpro).
  const loadDuels = async () => {
    const out: DomainValue[] = [];
    if (policy?.allowPvP === true && !blocked && !witproActive(ch) && coolLeft(ch.duel_at) <= 0 && lvl >= 22 && Number(ch.energy) >= 5) {
      try {
        const duels = await duelBoard(db, ch);
        const openOpps = Array.isArray(duels?.duelists) ? duels.duelists : [];
        const opp = openOpps.find((o: DomainValue) =>
          !o.me && o.id !== ch.id
          && Number(o.level || 0) >= 10
          && Number(o.limit || 0) >= DUELS.STAKE_MIN
          && Math.abs(Number(o.level || 0) - lvl) <= 12);
        if (opp) {
          const stake = Math.min(Number(opp.limit), Math.floor((cash - reserve) * 0.15));
          if (stake >= DUELS.STAKE_MIN && cash - stake >= reserve) {
            out.push(valued({
              id: `duel:challenge:${opp.id}`, kind: 'duel_challenge',
              label: `Challenge listed duelist ${opp.name} for $${stake}`,
              method: 'POST', path: `/v1/duels/${opp.id}`, body: { amount: stake }, executable: true,
              cost: { cash: stake, energy: 5 }, reward: { potentialStake: stake * 2 }, risk: { level: 'high', consensualDuel: true },
            }, { cash: Math.round(stake * 0.15), respect: 4, confidence: 0.55,
              basis: 'Opt-in bounty_hunter archetype challenging a consenting non-rookie listed duelist.' }));
          }
        }
      } catch { /* optional duel read */ }
    }
    return out;
  };

  // 5. Favors & Corner tasks — ready contact/public/family favors and completed Corner envelopes.
  const loadFavorsAndCorner = async () => {
    const out: DomainValue[] = [];
    if (!blocked && !witproActive(ch)) {
      try {
        const fBoard = shared?.favorBoard
          ? await shared.favorBoard
          : await favorBoard(ch, db, { accountId: ch.account_id, acct, owned });
        if (shared && !shared.favorBoard) shared.favorBoard = fBoard;
        const bestFavor = (Array.isArray(fBoard?.open) ? fBoard.open : [])
          .find((f: { canRun?: boolean; id?: string; pay?: number; good?: string; qty?: number; from?: string }) => Boolean(f.canRun && f.id));
        if (bestFavor) {
          const pay = Number(bestFavor.pay || 0);
          const take = Math.ceil(pay * FAVOR.TAKE_BPS / 10000);
          const net = pay - take;
          const cargoCost = Number(bestFavor.qty || 0) * goodPriceOf(bestFavor.good, ch.loc);
          if (net > cargoCost) {
            out.push(valued({
              id: `favor:run:${bestFavor.id}`, kind: 'favor_run',
              label: `Run favor for ${bestFavor.from || 'contact'} (${bestFavor.qty} ${bestFavor.good} for $${net} net)`,
              method: 'POST', path: `/v1/favors/${bestFavor.id}/run`, body: {}, executable: true,
              cost: { cargo: { [String(bestFavor.good)]: Number(bestFavor.qty || 0) } },
              reward: { cash: { gross: pay, net } }, risk: { level: 'none' },
            }, { cash: net, inventory: -cargoCost, confidence: 1,
              basis: 'Delivers held trunk cargo to a street-ready contact favor in the current district.' }));
          }
        }
      } catch { /* optional favor read */ }

      try {
        const cBoard = shared?.cornerBoard
          ? await shared.cornerBoard
          : await cornerBoard(ch, db);
        if (shared && !shared.cornerBoard) shared.cornerBoard = cBoard;
        const readyCorner = (Array.isArray(cBoard?.tasks) ? cBoard.tasks : [])
          .find((t: { canClaim?: boolean; slot?: number; name?: string }) => Boolean(t.canClaim));
        if (readyCorner) {
          const cornerCash = Number(cBoard.cash || CORNER.CASH);
          const cornerRep = Number(cBoard.respect || CORNER.RESPECT);
          out.push(valued({
            id: `corner:claim:${readyCorner.slot}`, kind: 'corner_claim',
            label: `Claim Corner envelope (${readyCorner.name || `slot ${readyCorner.slot}`})`,
            method: 'POST', path: `/v1/corner/${readyCorner.slot}/claim`, body: {}, executable: true,
            cost: {}, reward: { cash: { gross: cornerCash, net: cornerCash }, respect: cornerRep }, risk: { level: 'none' },
          }, { cash: cornerCash, respect: cornerRep, confidence: 1,
            basis: 'Claims a completed district Corner task envelope at zero cost.' }));
        }
      } catch { /* optional corner read */ }
    }
    return out;
  };

  // 6. Boxing — exhibition bout & fighter training when owning a healthy, unbooked fighter with energy >= 10 & reserve.
  const loadBoxing = async () => {
    const out: DomainValue[] = [];
    const hasNoFighters = Array.isArray(owned?.fighters) && owned.fighters.length === 0;
    if (!hasNoFighters && !blocked && !witproActive(ch) && Number(ch.energy) >= Math.max(10, BOXING.TRAIN_ENERGY)) {
      try {
        const fighters = (await db.query(
          'SELECT id, name, power, chin, speed, exhib_at, injured_until, booked_until FROM fighters WHERE character_id=$1 ORDER BY (power+chin+speed) DESC, id ASC',
          [ch.id],
        )).rows as Array<{ id: string; name: string; power: unknown; chin: unknown; speed: unknown; exhib_at?: string | Date | null; injured_until?: string | Date | null; booked_until?: string | Date | null }>;
        if (fighters.length > 0) {
          const nowMs = Date.now();
          const titleRow = (await db.query('SELECT holder_fighter, callout_fighter FROM boxing_title WHERE id=1')).rows[0] as { holder_fighter?: string | null; callout_fighter?: string | null } | undefined;
          const openBouts = (await db.query(
            "SELECT a_fighter, b_fighter FROM boxing_bouts WHERE status='booked' AND (a_char=$1 OR b_char=$1)",
            [ch.id],
          )).rows as Array<{ a_fighter?: string; b_fighter?: string }>;
          const bookedIds = new Set<string>();
          for (const b of openBouts) {
            if (b.a_fighter) bookedIds.add(String(b.a_fighter));
            if (b.b_fighter) bookedIds.add(String(b.b_fighter));
          }
          const calloutReserved = (fid: string) => Boolean(
            titleRow?.callout_fighter && (String(titleRow.callout_fighter) === fid || String(titleRow.holder_fighter || '') === fid),
          );
          const exhibFighter = fighters.find((f) => {
            const isInjured = Boolean(f.injured_until && new Date(f.injured_until).getTime() > nowMs);
            const isBooked = Boolean((f.booked_until && new Date(f.booked_until).getTime() > nowMs) || bookedIds.has(f.id));
            return !isInjured && !isBooked && !calloutReserved(f.id) && coolLeft(f.exhib_at, nowMs) <= 0;
          });
          if (exhibFighter) {
            const fForm = Number(exhibFighter.power) + Number(exhibFighter.chin) + Number(exhibFighter.speed);
            const tiers = BOXING.NPC_TIERS as ReadonlyArray<{ id: string; name: string; form: number; fee: number; purse: number }>;
            const pickedTier = [...tiers].reverse().find((t) => fForm >= t.form - 4 && cash - t.fee >= reserve)
              || tiers.find((t) => cash - t.fee >= reserve);
            if (pickedTier) {
              const winEst = Math.max(0.45, Math.min(0.85, 0.55 + (fForm - pickedTier.form) * 0.02));
              const netEv = Math.round(pickedTier.purse * winEst - pickedTier.fee);
              if (netEv > 0) {
                out.push(valued({
                  id: `boxing:exhibition:${exhibFighter.id}`, kind: 'boxing_exhibition',
                  label: `Book ${exhibFighter.name} vs ${pickedTier.name} exhibition`,
                  method: 'POST', path: '/v1/boxing/exhibition',
                  body: { fighter: exhibFighter.id, tier: pickedTier.id, style: 'balanced' }, executable: true,
                  cost: { cash: pickedTier.fee }, reward: { purse: pickedTier.purse, estimatedWinPct: Math.round(winEst * 100) },
                  risk: { level: 'medium' },
                }, { cash: netEv, respect: 2, confidence: 0.7,
                  basis: 'Runs an off-cooldown healthy fighter on an NPC boxing exhibition card within cash reserve.' }));
              }
            }
          }
          const trainCost = Math.round(BOXING.TRAIN_COST * npcMult({ owned }, 'cornerman', 1, UNDERWORLD.FX.CORNER_TRAIN_MULT));
          if (cash - trainCost >= reserve) {
            const trainable = fighters.find((f) => {
              const isBooked = Boolean(f.booked_until && new Date(f.booked_until).getTime() > nowMs);
              return !isBooked && (Number(f.power) < BOXING.STAT_CAP || Number(f.chin) < BOXING.STAT_CAP || Number(f.speed) < BOXING.STAT_CAP);
            });
            if (trainable) {
              const stat = (['power', 'chin', 'speed'] as const)
                .filter((s) => Number(trainable[s]) < BOXING.STAT_CAP)
                .sort((a, b) => Number(trainable[a]) - Number(trainable[b]))[0];
              if (stat) {
                out.push(valued({
                  id: `boxing:train:${trainable.id}:${stat}`, kind: 'boxing_train',
                  label: `Train ${trainable.name}'s ${stat} at the gym`,
                  method: 'POST', path: '/v1/boxing/train',
                  body: { fighter: trainable.id, stat }, executable: true,
                  cost: { cash: trainCost, energy: BOXING.TRAIN_ENERGY },
                  reward: { fighter: trainable.name, stat }, risk: { level: 'none' },
                }, { cash: -trainCost, inventory: trainCost, respect: 1.5, confidence: 0.9,
                  basis: 'Trains an owned unbooked fighter\'s weakest boxing stat while preserving cash reserve.' }));
              }
            }
          }
        }
      } catch { /* optional boxing read */ }
    }
    return out;
  };

  // 7. Stable — circuit race & racer training when owning a healthy racer with energy & cash above reserve.
  const loadStable = async () => {
    const out: DomainValue[] = [];
    if (!blocked && !witproActive(ch) && Number(ch.energy) >= Math.max(10, Number(STABLE.TRAIN_ENERGY || 8))) {
      try {
        const racers = (await db.query(
          'SELECT id, kind, name, generation, speed, stamina, heart, circuit_at, injured_until FROM racers WHERE character_id=$1 ORDER BY (speed+stamina+heart) DESC, id ASC',
          [ch.id],
        )).rows as Array<{ id: string; kind: string; name: string; generation?: unknown; speed: unknown; stamina: unknown; heart: unknown; circuit_at?: string | Date | null; injured_until?: string | Date | null }>;
        if (racers.length > 0) {
          const nowMs = Date.now();
          const readyRacer = racers.find((r) => {
            const isInjured = Boolean(r.injured_until && new Date(r.injured_until).getTime() > nowMs);
            return !isInjured && coolLeft(r.circuit_at, nowMs) <= 0;
          });
          if (readyRacer) {
            const rForm = Number(readyRacer.speed) + Number(readyRacer.stamina) + Number(readyRacer.heart);
            const meets = (Object.hasOwn(STABLE.MEETS, readyRacer.kind) ? STABLE.MEETS[readyRacer.kind] : []) as ReadonlyArray<{ id: string; name: string; form: number; fee: number; purse: number }>;
            const pickedMeet = [...meets].reverse().find((m) => rForm >= m.form - 4 && cash - m.fee >= reserve)
              || meets.find((m) => cash - m.fee >= reserve);
            if (pickedMeet) {
              const winEst = Math.max(0.45, Math.min(0.85, 0.55 + (rForm - pickedMeet.form) * 0.02));
              const netEv = Math.round(pickedMeet.purse * winEst - pickedMeet.fee);
              if (netEv > 0) {
                out.push(valued({
                  id: `stable:circuit:${readyRacer.id}`, kind: 'stable_circuit',
                  label: `Enter ${readyRacer.name} in ${pickedMeet.name}`,
                  method: 'POST', path: `/v1/stable/circuit/${readyRacer.id}`,
                  body: { meet: pickedMeet.id, tactic: 'stalk' }, executable: true,
                  cost: { cash: pickedMeet.fee }, reward: { purse: pickedMeet.purse, estimatedWinPct: Math.round(winEst * 100) },
                  risk: { level: 'medium' },
                }, { cash: netEv, respect: 2, confidence: 0.7,
                  basis: 'Runs an off-cooldown healthy racer on the PvE stable circuit within cash reserve.' }));
              }
            }
          }
          const trainCost = Math.round(Number(STABLE.TRAIN_COST) * npcMult({ owned }, 'cornerman', 1, UNDERWORLD.FX.CORNER_TRAIN_MULT));
          if (cash - trainCost >= reserve) {
            const trainable = racers.find((r) => {
              const isInjured = Boolean(r.injured_until && new Date(r.injured_until).getTime() > nowMs);
              const cap = Number(STABLE.STAT_CAP) + 2 * Math.min(3, Math.max(0, Math.floor(Number(r.generation || 0))));
              return !isInjured && (Number(r.speed) < cap || Number(r.stamina) < cap || Number(r.heart) < cap);
            });
            if (trainable) {
              const cap = Number(STABLE.STAT_CAP) + 2 * Math.min(3, Math.max(0, Math.floor(Number(trainable.generation || 0))));
              const stat = (['speed', 'stamina', 'heart'] as const)
                .filter((s) => Number(trainable[s]) < cap)
                .sort((a, b) => Number(trainable[a]) - Number(trainable[b]))[0];
              if (stat) {
                out.push(valued({
                  id: `stable:train:${trainable.id}:${stat}`, kind: 'stable_train',
                  label: `Work ${trainable.name}'s ${stat} at the track`,
                  method: 'POST', path: `/v1/stable/train/${trainable.id}`,
                  body: { stat }, executable: true,
                  cost: { cash: trainCost, energy: Number(STABLE.TRAIN_ENERGY) },
                  reward: { racer: trainable.name, stat }, risk: { level: 'none' },
                }, { cash: -trainCost, inventory: trainCost, respect: 1.5, confidence: 0.9,
                  basis: 'Trains a healthy stable racer\'s weakest stat while preserving cash reserve.' }));
              }
            }
          }
        }
      } catch { /* optional stable read */ }
    }
    return out;
  };

  // 8. Speakeasy — collect pending club income and stock cellar with gin/shine when in district.
  const loadSpeakeasy = async () => {
    const out: DomainValue[] = [];
    if (!safeHoused(ch) && !witproActive(ch)) {
      try {
        const club = (owned && Object.hasOwn(owned, 'speakeasy'))
          ? owned.speakeasy
          : await speakeasyOwnedOf(db, ch.id);
        if (club) {
          const grossPending = Math.max(0, Math.floor(Number(club.pending || 0)));
          const upkeep = Math.floor(grossPending * Number(SPEAKEASY.UPKEEP_BPS || 0) / 10000);
          const netPending = grossPending - upkeep;
          if (netPending > 0 && Number(club.shutSeconds || 0) <= 0) {
            const riskAdj = club.raidRisk ? 0.5 : 1;
            out.push(valued({
              id: 'speakeasy:collect', kind: 'speakeasy_collect',
              label: `Collect $${netPending} speakeasy bar take`,
              method: 'POST', path: '/v1/speakeasy/collect', body: {}, executable: true,
              cost: {}, reward: { cash: { gross: grossPending, net: netPending } },
              risk: { level: club.raidRisk ? 'high' : 'low' },
            }, { cash: Math.round(netPending * riskAdj), confidence: club.raidRisk ? 0.4 : 1,
              basis: 'Collects accrued passive speakeasy income from your owned district club.' }));
          }
          if (!jailed(ch) && ch.loc === club.district && Number(club.cellarUnits || 0) < 50) {
            const cargoMap = (owned?.cargo || {}) as Record<string, number>;
            const booze = (['gin', 'shine'] as const)
              .filter((g) => Number(cargoMap[g] || 0) >= 5)
              .sort((a, b) => goodPriceOf(a, ch.loc) - goodPriceOf(b, ch.loc))[0];
            if (booze) {
              const cargoCost = 5 * goodPriceOf(booze, ch.loc);
              const boostVal = Math.max(cargoCost + 150, Math.round(Number(club.incomePerHr || 0) * 24 * 0.15));
              out.push(valued({
                id: `speakeasy:stock:${club.district}:${booze}`, kind: 'speakeasy_stock',
                label: `Stock speakeasy cellar with 5 ${booze}`,
                method: 'POST', path: `/v1/speakeasy/${club.district}/stock`, body: { goodId: booze }, executable: true,
                cost: { cargo: { [booze]: 5 } }, reward: { cellarAdded: 10, incomeBonusPct: 15 }, risk: { level: 'none' },
              }, { cash: boostVal, inventory: -cargoCost, respect: 1.5, confidence: 0.9,
                basis: 'Stocks owned speakeasy cellar with gin/shine cargo for +15% bar income and +20% defense.' }));
            }
          }
        }
      } catch { /* optional speakeasy read */ }
    }
    return out;
  };

  // 9. Clue Scrolls — solve active clue step when standing in the matching district & time window with energy.
  const loadClue = async () => {
    const out: DomainValue[] = [];
    const noClueKnown = owned?.work !== undefined && !owned.work?.clue;
    if (!noClueKnown && !blocked && !witproActive(ch) && Number(ch.energy) >= Number(CLUES.DIG_ENERGY || 5)) {
      try {
        const scroll = (await db.query(
          'SELECT salt, step, steps, tier FROM clue_scrolls WHERE character_id=$1 LIMIT 1',
          [ch.id],
        )).rows[0] as { salt?: string; step?: unknown; steps?: unknown; tier?: string } | undefined;
        if (scroll?.salt) {
          const curStep = Number(scroll.step || 1);
          const totalSteps = Math.max(curStep, Number(scroll.steps || 1));
          const puzzle = cluePuzzleOf(scroll.salt, curStep) as {
            version?: number; district?: string; window?: { lo: number; hi: number } | null; riddle?: string;
          };
          const hr = cityHourOf().hour;
          const windowOpen = !puzzle.window || (hr >= puzzle.window.lo && hr <= puzzle.window.hi);
          if (puzzle.district === ch.loc && windowOpen) {
            const tierCfg = clueTierOf(scroll.tier) as { id?: string; name?: string; casketMin?: number; casketMax?: number };
            const avgCasket = Math.round((Number(tierCfg.casketMin || 1500) + Number(tierCfg.casketMax || 3500)) / 2);
            const stepEv = Math.max(250, Math.round(avgCasket / Math.max(1, totalSteps - curStep + 1)));
            const isV2 = puzzle.version === 2;
            out.push(valued({
              id: 'clue:solve', kind: 'clue_solve',
              label: `Solve ${tierCfg.name || 'Clue'} Scroll step ${curStep}/${totalSteps} in ${ch.loc}`,
              method: 'POST', path: isV2 ? '/v1/clues/answer' : '/v1/clues/dig',
              body: isV2 ? { step: curStep } : {},
              ...(isV2 ? { puzzle: publicCluePuzzle(puzzle) } : {}),
              executable: true,
              cost: { energy: Number(CLUES.DIG_ENERGY || 5) },
              reward: { step: curStep, of: totalSteps, casketBand: [Number(tierCfg.casketMin || 0), Number(tierCfg.casketMax || 0)] },
              risk: { level: 'none' },
            }, { cash: stepEv, respect: 2, confidence: 0.9,
              basis: isV2
                ? 'Active v2 clue scroll in matching district and hour window; supply clueAnswer from public choices to advance.'
                : 'Active clue scroll in matching district and hour window; digs for casket progress.' }));
          }
        }
      } catch { /* optional clue scroll read */ }
    }
    return out;
  };

  // 10. Underworld — start a ready NPC errand chain when at Tier 1+ standing with no active errand and energy >= 5.
  const loadUnderworld = async () => {
    const out: DomainValue[] = [];
    if (!blocked && !witproActive(ch) && Number(ch.energy) >= 5) {
      try {
        const eligibleNpc = (UNDERWORLD.NPCS as ReadonlyArray<{ id: string; name: string }>)
          .filter((n) => npcTier({ owned }, n.id) >= 1)
          .sort((a, b) => Number(owned?.npc?.[b.id] || 0) - Number(owned?.npc?.[a.id] || 0))[0];
        if (eligibleNpc) {
          const activeErrand = (await db.query(
            'SELECT 1 FROM npc_errands WHERE character_id=$1 LIMIT 1',
            [ch.id],
          )).rows[0];
          if (!activeErrand) {
            const spec = npcOf(eligibleNpc.id);
            out.push(valued({
              id: `underworld:errand:${eligibleNpc.id}`, kind: 'underworld_errand',
              label: `Take underworld errand chain from ${spec?.name || eligibleNpc.name}`,
              method: 'POST', path: `/v1/underworld/${eligibleNpc.id}/errand`, body: {}, executable: true,
              cost: {}, reward: { npc: eligibleNpc.id, standingBonus: UNDERWORLD.STEP5.CHAIN_BONUS }, risk: { level: 'none' },
            }, { respect: 2.5, confidence: 0.95,
              basis: 'Starts a 3-day Underworld NPC standing errand chain with a Tier 1+ contact.' }));
          }
        }
      } catch { /* optional underworld read */ }
    }
    return out;
  };

  // 11. WorldGraph & City 1.5 — active linear mystery step and daily City 1.5 PvE district drill (strictly energy >= 5).
  const loadWorldGraphAndDrills = async () => {
    const out: DomainValue[] = [];
    if (!blocked && !witproActive(ch) && Number(ch.energy) >= 5) {
      try {
        const mysteryRows = (await db.query(
          `SELECT graph_id FROM mystery_instances
            WHERE owner_scope='character' AND owner_id=$1 AND authority_account_id=$2 AND status='active'
            ORDER BY created_at ASC LIMIT 3`,
          [ch.id, ch.account_id],
        )).rows as Array<{ graph_id?: string }>;
        for (const mRow of mysteryRows) {
          if (!mRow.graph_id) continue;
          const proj = await loadMysteryProjection(db, ch.account_id, ch, mRow.graph_id).catch(() => null);
          if (!proj || !Array.isArray(proj.nodes)) continue;
          const stepNode = (proj.nodes as Array<{
            id?: string; type?: string; title?: string; district?: string; available?: boolean;
            actions?: Array<{ available?: boolean; method?: string; path?: string; body?: Record<string, unknown> }>;
          }>).find((n) => n.type === 'mystery_step' && n.available === true && (!n.district || n.district === ch.loc));
          const issued = stepNode?.actions?.find((a) => a.available && a.method === 'POST' && typeof a.path === 'string');
          if (stepNode?.id && issued?.path) {
            const graphId = String(proj.graph?.id || mRow.graph_id);
            out.push(valued({
              id: `worldgraph:mystery:${graphId}:${stepNode.id}`, kind: 'worldgraph_mystery_step',
              label: `Advance mystery lead: ${stepNode.title || stepNode.id}`,
              method: 'POST', path: issued.path, body: issued.body || {}, executable: true,
              cost: {}, reward: { graphId, nodeId: stepNode.id }, risk: { level: 'none' },
            }, { respect: 2.5, confidence: 0.95,
              basis: 'Advances an active WorldGraph linear mystery step available in the current district.' }));
            break;
          }
        }
      } catch { /* optional worldgraph read */ }

      try {
        const enc = await cityEncountersBoard(db, ch);
        if (enc?.active && enc.active.district === ch.loc) {
          const enemyHp = Number(enc.active.enemy?.hp || 0);
          const enemyMaxHp = Math.max(1, Number(enc.active.enemy?.maxHp || 1));
          const intent = String(enc.active.enemy?.intent || '');
          const stamina = Number(enc.active.player?.stamina || 0);
          const move = enemyHp <= Math.max(10, Math.round(enemyMaxHp * 0.35))
            ? 'negotiate'
            : intent === 'heavy_swing'
              ? 'guard'
              : intent === 'guard_stance' && stamina >= 3
                ? 'feint'
                : 'strike';
          out.push(valued({
            id: `city:encounter:act:${enc.active.id}`, kind: 'city_encounter_act',
            label: `Execute ${move} in active City 1.5 district drill`,
            method: 'POST', path: `/v1/city/encounters/${enc.active.id}/act`, body: { move }, executable: true,
            cost: {}, reward: { encounterId: enc.active.id, move }, risk: { level: 'none' },
          }, { respect: 2, confidence: 0.9,
            basis: 'Plays the tactical counter-move in an active isolated City 1.5 PvE district drill.' }));
        } else if (enc && !enc.active && lvl >= 3) {
          const drill = (Array.isArray(enc.drills) ? enc.drills : [])
            .find((d: { district?: string; completed?: boolean; id?: string; title?: string }) =>
              d.district === ch.loc && !d.completed && d.id);
          if (drill?.id) {
            out.push(valued({
              id: `city:encounter:start:${drill.id}`, kind: 'city_encounter_start',
              label: `Start City 1.5 district drill (${drill.title || drill.id})`,
              method: 'POST', path: '/v1/city/encounters/start', body: { drillId: drill.id }, executable: true,
              cost: {}, reward: { drillId: drill.id }, risk: { level: 'none' },
            }, { respect: 1, confidence: 0.9,
              basis: 'Starts an uncompleted City 1.5 PvE district drill (separate drill HP/stamina, zero cash risk).' }));
          }
        }
      } catch { /* optional city encounter read */ }
    }
    return out;
  };

  const loaders = [
    loadHotLoot,
    loadHustle,
    loadPrimeTime,
    loadDuels,
    loadFavorsAndCorner,
    loadBoxing,
    loadStable,
    loadSpeakeasy,
    loadClue,
    loadUnderworld,
    loadWorldGraphAndDrills,
  ];
  if (isPool) {
    const groups = await Promise.all(loaders.map((fn) => fn()));
    return groups.flat();
  }
  const out: DomainValue[] = [];
  for (const fn of loaders) out.push(...(await fn()));
  return out;
}

export const CAPO_SPEND_EXEMPT_KINDS = new Set([
  'business_upkeep',
  'territory_upkeep',
  'sov_upkeep',
  'loan_repay',
  'house_loan_repay',
  'player_loan_repay',
  'heal',
  'hospital_heal',
  'law_bribe',
  'law_retainer',
  'safehouse',
  'safehouse_enter',
  'travel',
  'arbitrage_travel',
  'hustle_travel',
  'convoy_travel',
  'flashpoint_travel',
  'retainer_travel',
  'restock_travel',
  'arbitrage_buy',
  'goods_buy',
  'bank_deposit',
]);

export function isCapoSpendCappedKind(kind: unknown): boolean {
  const k = String(kind || '');
  return Boolean(k) && !CAPO_SPEND_EXEMPT_KINDS.has(k);
}

export async function recordCapoDirectiveSpend(
  client: PoolClientLike,
  accountId: string,
  actionKind: unknown,
  actualCashSpent: number,
  fallbackCostCash = 0,
): Promise<number> {
  if (!isCapoSpendCappedKind(actionKind)) return 0;
  const actual = Number.isFinite(actualCashSpent) && actualCashSpent > 0 ? actualCashSpent : 0;
  const fallback = Number.isFinite(fallbackCostCash) && fallbackCostCash > 0 ? fallbackCostCash : 0;
  const spent = Math.max(0, Math.floor(actual > 0 ? actual : fallback));
  if (spent <= 0) return 0;
  await client.query(
    `UPDATE capo_directives
        SET spent_today = CASE WHEN spent_day = $2 THEN spent_today + $3 ELSE $3 END,
            spent_day = $2,
            updated_at = now()
      WHERE account_id = $1`,
    [accountId, dayOf(), spent],
  );
  return spent;
}

class CapoDiscretionaryKindSet extends Set<string> {
  override has(kind: string): boolean {
    return isCapoSpendCappedKind(kind);
  }
}

export const CAPO_DISCRETIONARY_KINDS: ReadonlySet<string> = new CapoDiscretionaryKindSet([
  'business_buy',
  'business_upgrade',
  'business_produce',
  'empire_growth',
  'shop_buy_asset',
  'shop_buy_gun',
  'shop_buy_ammo',
  'dynasty_crown',
  'estate_upgrade',
  'estate_gala',
  'cash_auction_bid',
  'hotloot_insure',
  'megaproject_cash',
  'hotloot_market_buy',
  'hotloot_upgrade',
  'wg_market_buy',
  'wg_market_tool_buy',
  'loan_offer',
  'loan_fund_request',
  'loan_buy_paper',
  'loan_collection_bounty',
  'duel_challenge',
  'workshop_craft_mod',
  'boxing_exhibition',
  'boxing_train',
  'stable_circuit',
  'stable_train',
  'gang_tribute',
  'restock_buy',
  'worldgraph_craft',
  'worldgraph_repair',
  'commission_stipend',
]);

function applyCapoDirectives(actions: DomainValue[], directives: DomainRow | null, currentLoc: string) {
  if (!directives || !directives.configured) return actions;
  const loop = String(directives.priorityLoop || 'balanced');
  const prefDist = directives.preferredDistrict ? String(directives.preferredDistrict) : null;
  const remainingCap = Math.max(0, Number(directives.remainingSpendToday ?? directives.dailySpendCap ?? 100000));
  const loopMatches = (a: DomainValue): boolean => {
    const k = String(a.kind || '');
    if (loop === 'trade') return k.startsWith('arbitrage_') || k === 'market_fill' || k.startsWith('convoy_') || k.startsWith('kitchen_') || k === 'favor_run';
    if (loop === 'empire') return k.startsWith('business_') || k === 'empire_growth' || k.startsWith('territory_') || k.startsWith('sov_') || k.startsWith('commission_') || k.startsWith('speakeasy_') || k === 'syndicate_rounds' || k === 'gang_charter' || k === 'gang_tribute' || k === 'megaproject_treasury' || k === 'dynasty_crown' || k.startsWith('estate_') || k === 'cash_auction_bid';
    if (loop === 'retainers') return k.startsWith('retainer_') || k === 'syndicate_claim' || k === 'favor_run';
    if (loop === 'scores') return k === 'crime' || k === 'heist_join' || k === 'heist_commit' || k === 'heist_standby' || k === 'world_raid_join' || k === 'hustle_advance' || k === 'duel_challenge' || k === 'clue_solve' || k.startsWith('boxing_') || k.startsWith('stable_') || k.startsWith('city_encounter_') || k === 'worldgraph_mystery_step';
    if (loop === 'hotloot') return k.startsWith('hotloot_') || k === 'clue_solve' || (k === 'crime' && a.body?.approach === 'loud');
    return false;
  };
  const out: DomainValue[] = [];
  for (const a of actions) {
    const cashCost = Number(a.cost?.cash || 0);
    if (cashCost > 0 && isCapoSpendCappedKind(a.kind) && cashCost > remainingCap) {
      continue;
    }
    let mult = 1;
    let bonus = 0;
    if (loop !== 'balanced' && loopMatches(a)) mult *= 1.2;
    if (prefDist) {
      const targetDist = a.path?.startsWith('/v1/travel/') ? a.path.slice('/v1/travel/'.length) : null;
      if (targetDist === prefDist) bonus += 150;
      else if (currentLoc === prefDist && (a.kind === 'crime' || a.kind === 'arbitrage_buy' || a.kind === 'arbitrage_sell')) mult *= 1.1;
    }
    const baseScore = Number(a.score || 0);
    if (baseScore > 0 && (mult !== 1 || bonus !== 0)) {
      const adjusted = rounded(baseScore * mult + bonus);
      out.push({ ...a, score: adjusted, directiveMultiplier: rounded(mult) });
    } else {
      out.push(a);
    }
  }
  return out;
}

export async function agentTurn(db: Queryable, ch: CharacterRecord, acct: AccountPersistentRecord, owned: OwnedState, { onlineAccounts = [], compact = false, fresh = false }: DomainValue = {}) {
  const sheet = view(ch, acct, owned);
  const activePolicy = policyOf(acct);
  const isPool = typeof (db as DomainValue)?.connect === 'function'
    && typeof (db as DomainValue)?.release !== 'function';
  let activeBleed: DomainValue;
  let ord: DomainValue;
  let hasDistrictCurator: boolean;
  let opportunities: DomainValue;
  let convoyBoardState: DomainValue;
  let loanBoardState: DomainValue;
  let crewBoardState: DomainValue;
  let rewards: DomainValue;
  let rescues: DomainValue;
  let tactics: DomainValue;
  let businessState: DomainValue;
  let territoryState: DomainValue;
  let directives: DomainValue;
  let activityExtras: DomainValue;
  let actMeta: { lastId: string | null; lastAt: number };
  let marketBoardState: DomainValue;
  const sharedActivityBoards: { favorBoard?: DomainValue; cornerBoard?: DomainValue } = {};
  const hasCuratorInOwned = Boolean(owned?.curator100?.has?.('districts'));
  let isHouseAgentForTurn = false;
  let recentHouseMegaForTurn = false;
  const loadTurnScalars = () => db.query(
    `SELECT
       (SELECT expires_at FROM bleed_outs
          WHERE victim_id=$1 AND status='bleeding' AND expires_at > now()
          ORDER BY expires_at ASC LIMIT 1) AS bleed_expires_at,
       (CASE WHEN $3::boolean THEN true ELSE EXISTS(
          SELECT 1 FROM account_collection_claims
           WHERE account_id=$2 AND category='districts' AND tier=100) END) AS has_district_curator,
       EXISTS(SELECT 1 FROM accounts a WHERE a.id=$2 AND ${houseAgentSqlCondition('a')}) AS is_house_agent,
       EXISTS(SELECT 1 FROM transactions
               WHERE character_id=$1 AND currency='cash' AND reason='megaproject:cash'
                 AND at > now() - interval '60 minutes') AS recent_house_mega,
       lat.id AS last_id,
       lat.at AS last_at
     FROM (SELECT 1) _s
     LEFT JOIN LATERAL (
       SELECT id, at FROM telemetry
        WHERE account_id=$2 AND event='agent_turn_action'
        ORDER BY at DESC, id DESC LIMIT 1
     ) lat ON true`,
    [ch.id, ch.account_id, hasCuratorInOwned],
  ).then((r: DomainValue) => {
    const row = r.rows?.[0] || {};
    return {
      activeBleed: row.bleed_expires_at ? { expires_at: row.bleed_expires_at } : null,
      hasDistrictCurator: Boolean(row.has_district_curator),
      isHouseAgent: Boolean(row.is_house_agent),
      recentHouseMega: Boolean(row.recent_house_mega),
      actMeta: {
        lastId: row.last_id ? String(row.last_id) : null,
        lastAt: row.last_at ? new Date(row.last_at).getTime() : 0,
      },
    };
  });
  let spouseAcctForTurn: string | null = null;
  let vaultHitCounts: Record<string, number> = {};
  const loadVaultHitCounts = async (): Promise<Record<string, number>> => {
    if (levelOf(Number(ch.respect || 0)) < HIGH_TIER_FATIGUE.MIN_LVL) return {};
    try {
      const since = new Date(Date.now() - HIGH_TIER_FATIGUE.WINDOW_MS);
      const rows = (await db.query(
        "SELECT reason, COUNT(*)::int AS n FROM transactions WHERE character_id=$1 AND currency='cash' AND reason LIKE 'crime:%' AND at > $2 GROUP BY reason",
        [ch.id, since],
      )).rows as Array<{ reason?: string; n?: number | string }>;
      const map: Record<string, number> = {};
      for (const r of rows) {
        const id = String(r.reason || '').replace(/^crime:/, '');
        if (id && !id.includes(':')) map[id] = Number(r.n || 0);
      }
      return map;
    } catch {
      return {};
    }
  };
  if (isPool) {
    const convoyPromise = convoyBoard(db, ch.id);
    const loanPromise = loanBoard(db, ch);
    const marketPromise = cachedCityRead(db, 'market:board', () => marketBoard(db));
    const spousePromise = ch.account_id
      ? marriedPartnerAccount(db as DomainValue, ch.account_id).catch(() => null)
      : Promise.resolve(null);
    let scalars: { activeBleed: DomainValue; hasDistrictCurator: boolean; isHouseAgent: boolean; recentHouseMega: boolean; actMeta: { lastId: string | null; lastAt: number } };
    [
      scalars,
      ord,
      convoyBoardState,
      loanBoardState,
      marketBoardState,
      opportunities,
      crewBoardState,
      rewards,
      rescues,
      tactics,
      businessState,
      territoryState,
      directives,
      activityExtras,
      spouseAcctForTurn,
      vaultHitCounts,
    ] = await Promise.all([
      loadTurnScalars(),
      cachedCityRead(db, 'commission:ordinance', () => activeOrdinance(db), Boolean(fresh)),
      convoyPromise,
      loanPromise,
      marketPromise,
      opportunityBoard(db, ch, owned, {
        isAgent: Boolean(acct?.agent_flag),
        preloaded: { convoyBoard: convoyPromise, loanBoard: loanPromise, marketBoard: marketPromise },
      }),
      crewBoard(ch, db),
      rewardActions(db, ch, acct, owned),
      spousePromise.then((sp) => rescueActions(db, ch, owned, sp)),
      tacticalBridgesOf(db, ch, owned),
      businessActions(db, ch, activePolicy, owned),
      territoryActions(db, ch, owned),
      capoDirectivesBoard(db, ch.account_id),
      hotLootAndActivityActions(db, ch, acct, owned, activePolicy, sharedActivityBoards),
      spousePromise,
      loadVaultHitCounts(),
    ]);
    activeBleed = scalars.activeBleed;
    hasDistrictCurator = scalars.hasDistrictCurator;
    isHouseAgentForTurn = scalars.isHouseAgent;
    recentHouseMegaForTurn = scalars.recentHouseMega;
    actMeta = scalars.actMeta;
  } else {
    const scalars = await loadTurnScalars();
    activeBleed = scalars.activeBleed;
    hasDistrictCurator = scalars.hasDistrictCurator;
    isHouseAgentForTurn = scalars.isHouseAgent;
    recentHouseMegaForTurn = scalars.recentHouseMega;
    actMeta = scalars.actMeta;
    ord = await activeOrdinance(db);
    convoyBoardState = await convoyBoard(db, ch.id);
    loanBoardState = await loanBoard(db, ch);
    marketBoardState = await marketBoard(db);
    opportunities = await opportunityBoard(db, ch, owned, {
      isAgent: Boolean(acct?.agent_flag),
      preloaded: { convoyBoard: convoyBoardState, loanBoard: loanBoardState, marketBoard: marketBoardState },
    });
    crewBoardState = await crewBoard(ch, db);
    rewards = await rewardActions(db, ch, acct, owned);
    spouseAcctForTurn = ch.account_id
      ? await marriedPartnerAccount(db as DomainValue, ch.account_id).catch(() => null)
      : null;
    rescues = await rescueActions(db, ch, owned, spouseAcctForTurn);
    tactics = await tacticalBridgesOf(db, ch, owned);
    businessState = await businessActions(db, ch, activePolicy, owned);
    territoryState = await territoryActions(db, ch, owned);
    directives = await capoDirectivesBoard(db, ch.account_id);
    activityExtras = await hotLootAndActivityActions(db, ch, acct, owned, activePolicy, sharedActivityBoards);
    vaultHitCounts = await loadVaultHitCounts();
  }
  const bleedingUntil = activeBleed?.expires_at ? new Date(activeBleed.expires_at).toISOString() : null;
  const travelFare = Math.max(1, Math.floor(CONSTANTS.TRAVEL_COST * (ord?.travelCostMult ?? 1) * (hasDistrictCurator ? 0.90 : 1)));
  const crime = crimePlan(ch, owned, directives, bleedingUntil, vaultHitCounts);
  const passive = [...businessState.actions, ...territoryState.actions];
  const arbitrage = arbitragePlans(ch, sheet, owned, opportunities.niches.arbitrage, activePolicy, !!acct?.agent_flag, travelFare);
  const kitchen = kitchenPlans(ch, sheet, owned, activePolicy);
  const convoy = convoyPlans(ch, sheet, owned, convoyBoardState, travelFare);
  const loans = loanPlans(ch, loanBoardState);
  const organization = organizationPlans(crewBoardState, ch, activePolicy);
  const hasTimedLoop = kitchen.blockedActions.length > 0 || convoy.blockedActions.length > 0;
  const loadExplore = () => compact
    ? Promise.resolve({
      catalog: { scope: 'engagement_systems', version: 1, count: 40 },
      progress: { visited: 0, eligible: 0, remaining: 0 },
      next: null,
      blocked: { level: 0, resource: 0, status: 0, social: 0, policy: 0 },
    })
    : exploreBoard(db, ch, acct, owned, {
      onlineAccounts,
      preloaded: {
        convoyBoard: convoyBoardState,
        loanBoard: loanBoardState,
        marketBoard: marketBoardState,
        ...(sharedActivityBoards.favorBoard ? { favorBoard: sharedActivityBoards.favorBoard } : {}),
        ...(sharedActivityBoards.cornerBoard ? { cornerBoard: sharedActivityBoards.cornerBoard } : {}),
        ...(owned?.work !== undefined && !owned.work?.clue ? { clueBoard: { scroll: null } } : {}),
      },
    });
  const loadSyndicate = () => syndicateActions(db, ch, activePolicy, acct, {
    safeFrontPending: businessState.safeFrontPending,
    hotFrontCount: businessState.hotFrontCount,
    safeTerritoryPending: territoryState.safeTerritoryPending,
    unclaimedCityIntelCount: tactics?.unclaimedCityIntelCount || 0,
    innerCircleDistricts: tactics?.innerCircleDistricts,
    spouseAccountId: spouseAcctForTurn,
    isHouseAgent: isHouseAgentForTurn,
    recentHouseMega: recentHouseMegaForTurn,
    cargo: owned?.cargo || {},
    owned,
    cargoCap: Number(sheet.cargoCap || 0),
    travelFare,
    fresh: Boolean(fresh),
  });
  const loadProgression = () => progressionActions(db, ch, owned, activePolicy, acct, sheet, hasTimedLoop, travelFare);
  let exploration: DomainValue;
  let syndicate: DomainValue;
  let progression: DomainValue;
  if (isPool) {
    [exploration, syndicate, progression] = await Promise.all([
      loadExplore(),
      loadSyndicate(),
      loadProgression(),
    ]);
  } else {
    exploration = await loadExplore();
    syndicate = await loadSyndicate();
    progression = await loadProgression();
  }
  const rawExecutableList = [...rescues, ...rewards, ...activityExtras, ...syndicate, ...passive, ...progression, ...marketActions(ch, owned, opportunities.opportunities),
    ...arbitrage.actions, ...kitchen.actions, ...convoy.actions, ...loans.actions,
    ...organization.actions, ...crime.executable]
    .filter((action: DomainValue) => action?.executable);
  const dedupById = new Map<string, DomainValue>();
  for (const act of rawExecutableList) {
    const aid = String(act.id || '');
    const prev = dedupById.get(aid);
    if (!prev || Number(act.score || 0) > Number(prev.score || 0)) {
      dedupById.set(aid, act);
    }
  }
  const rawExecutable = [...dedupById.values()];
  const actions = bleedingUntil
    ? []
    : rankActions(applyCapoDirectives(rawExecutable, directives, ch.loc));
  const blockedActions = [...kitchen.blockedActions, ...convoy.blockedActions, ...loans.blockedActions,
    ...organization.blockedActions, ...crime.blocked]
    .filter((action: DomainValue) => action && !action.executable);
  const heistReadyAt = (ch.solo_heist_at ?? ch.heist_at) ? new Date(ch.solo_heist_at ?? ch.heist_at).getTime() : null;
  const crewHeistReadyAt = ch.crew_heist_at ? new Date(ch.crew_heist_at).getTime() : null;
  const futureClocks = [bleedingUntil, ch.jail_until, ch.hosp_until, ch.shoot_cd_until, ch.train_at, ch.mission_at, ch.street_action_at, heistReadyAt, crewHeistReadyAt, ch.skirmish_at ? new Date(ch.skirmish_at).getTime() + TURF_SKIRMISH.CD_MS : null, activePolicy?.allowPvP === true ? ch.duel_at : null]
    .filter((v: DomainValue) => v && new Date(v).getTime() > Date.now())
    .map((v: DomainValue) => new Date(v).getTime());
  const blockedClocks = blockedActions.flatMap((action: DomainValue) => action.blockedBy || [])
    .map((blocker: DomainValue) => blocker.availableAt && new Date(blocker.availableAt).getTime())
    .filter((value: DomainValue) => Number.isFinite(value) && value > Date.now());
  const recommended = actions.find((a: DomainValue) => Number(a.score || 0) > 0) || null;
  const turn: DomainValue = {
    observedAt: new Date().toISOString(),
    state: {
      identity: { id: ch.id, name: ch.name, level: sheet.level, generation: Number(ch.generation), district: ch.loc },
      resources: { cash: sheet.cash, bank: sheet.bank, energy: sheet.energy, nerve: sheet.nerve,
        health: sheet.health, heat: sheet.heat, omr: sheet.omr },
      status: { jailedUntil: ch.jail_until || null, hospitalizedUntil: ch.hosp_until || null,
        wantedUntil: ch.wanted_until || null, indictedAt: ch.indicted_at || null,
        bleedingUntil },
    },
    extraction: extractionState(acct),
    coach: sheet.coach,
    coachPlan: sheet.coachPlan,
    policy: activePolicy,
    directives: directives?.configured ? {
      priorityLoop: directives.priorityLoop,
      preferredDistrict: directives.preferredDistrict,
      dailySpendCap: directives.dailySpendCap,
      remainingSpendToday: directives.remainingSpendToday,
    } : null,
    ranking: RANKING,
    recommendedActionId: recommended?.id || null,
    recommendationSource: 'cash_equivalent',
    actions,
    blockedActions,
    plans: rankPlans([...arbitrage.plans, ...kitchen.plans, ...convoy.plans, ...loans.plans,
      ...organization.plans]),
    nextWakeAt: recommended || !(futureClocks.length || blockedClocks.length)
      ? null : new Date(Math.min(...futureClocks, ...blockedClocks)).toISOString(),
    opportunities: compact ? { best: opportunities.best || null, niches: opportunities.niches || {} } : opportunities,
    exploration,
    tactics,
  };
  const authority = {
    state: turn.state,
    extraction: turn.extraction,
    policy: turn.policy,
    directives: turn.directives,
    tacticalAuthority: {
      unclaimedCityIntelCount: Number(tactics?.unclaimedCityIntelCount || 0),
      insideTipDistrict: ch.inside_tip_district || null,
      insideTipUntil: ch.inside_tip_until ? new Date(ch.inside_tip_until).toISOString() : null,
      safeUntil: ch.safe_until ? new Date(ch.safe_until).toISOString() : null,
      witproUntil: ch.witpro_until ? new Date(ch.witpro_until).toISOString() : null,
    },
    actions: turn.actions.map(({ id, kind, method, path, body, cost, risk }: DomainValue) =>
      ({ id, kind, method, path, body, cost, risk })),
  };
  turn.turnId = `turn_${crypto.createHash('sha256').update(JSON.stringify(authority)).digest('hex')}`;
  const blockerCodes = [...new Set(blockedActions.flatMap((c: DomainValue) =>
    (c.blockedBy || []).map((b: DomainValue) => b.code)).filter(Boolean))].sort();
  turn.turnToken = signTurnToken({
    jti: crypto.randomUUID(),
    turnId: turn.turnId,
    compact: Boolean(compact),
    accountId: ch.account_id,
    characterId: ch.id,
    lastActId: actMeta.lastId,
    lastActAt: actMeta.lastAt,
    stateFp: characterStateFingerprint(ch, acct, directives, owned),
    structuralFp: characterStructuralFingerprint(ch, acct, directives, owned),
    issuedAt: Date.now(),
    resources: {
      cashFloor: Math.floor(Number(ch.cash || 0)),
      bankFloor: Math.floor(Number(ch.bank || 0)),
      nerveFloor: Math.floor(Number(ch.nerve || 0)),
      energyFloor: Math.floor(Number(ch.energy || 0)),
      healthFloor: Math.floor(Number(ch.health || 0)),
      heatCeil: Math.ceil(Number(ch.heat || 0)),
      lawStage: rapStageOf(ch.heat_exposure, ch.indicted_at),
    },
    recommendedActionId: turn.recommendedActionId,
    policy: activePolicy,
    explorationMeta: {
      systemId: exploration.next?.systemId || null,
      visited: Number(exploration.progress?.visited || 0),
      remaining: Number(exploration.progress?.remaining || 0),
    },
    blockerCodes,
    actions: turn.actions.slice(0, 60).map(({ id, kind, method, path, body, cost }: DomainValue) =>
      ({ id, kind, method, path, body, cost })),
    exp: Date.now() + TURN_TOKEN_TTL_MS,
  });
  return turn;
}
