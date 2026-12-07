import { withItemRead } from './items.js';
import { selectAgentOperatingMemory } from './agentoperatingmemory.js';
// THE AGENT TURN — one compact, personalized observation for an autonomous player. Agent reads share
// the hard cadence, so forcing me → opportunities → notifications before every move burns the budget
// on observation. This response joins the existing coach and economic board, then adds executable
// action descriptors whose method/path/body can be handed straight back to the API.
import crypto from 'node:crypto';
import { restockCandidates } from './restock.js';
import { planCommittedCargo } from './courierjobs.js';
import { chooseStorefrontPurchase } from './storefrontfulfillment.js';
import { depotState, depotPilotEnabled, DEPOT } from './depot.js';
import { deliveryBoard, deliveryIntakeEnabled, DELIVERY } from './delivery.js';
import { ASSETS, BLACK_MARKET, BUSINESSES, CONSTANTS, CONVOY, CRIMES, DISTRICTS, DRUGS, FLASHPOINT, GUNS, HEIST_PLAN_TTL_MS, KITCHENS, LAW, LOAN, M3, M4, MISSIONS, OPERATIONS, PACING, PORT, RACKETS, RACKET_EMPIRE, SKILLS, UNDERWORLD, VESTS, boatOf, bribeCostOf, carOf, cityEventOf, dayOf, drugOf, effHold, effSpeed, flashpointOf, goodPriceOf, goodMinLevelOf, gunObjOf, heistJobOf, kitchenOf, ladderFx, levelOf, makingsPriceOf, opSlotsOf, racketUpgradeCost, rankIdxOf, retainerActive, skillOf, tradeRankIdx, jailed, hospitalized, safeHoused, coolLeft, priceBlock } from './rules.js';
import { carChoiceQuote } from './car-choices.js';
import { healCostOf, npcMult, view } from './game.js';
import { opportunityBoard } from './opportunities.js';
import { goodsBuyQuote, goodsSellQuote } from './goodsquote.js';
import { chainConfig } from './chain.js';
import { businessesOf, upkeepPerHr } from './business.js';
import { territoryOf } from './territory.js';
import { convoyBoard } from './convoy.js';
import { loanBoard } from './loans.js';
import { crewBoard } from './crew.js';
import { getDaily, missionReadiness, onboardBoard } from './growth.js';
import { careerBoard } from './career.js';
import { exploreBoard } from './explore.js';
import { crimeRequiresMinigame } from './crime-minigame.js';
import { REQUIRED_PUZZLE_MISSIONS } from './task-puzzle-jobs.js';
import { manhuntBoard, ricoBoard, tacticalBridgesOf } from './syndicate.js';

const RANKING = Object.freeze({
  method: 'cash_equivalent', cashUnit: 'dollars', respectCashValue: 25,
  liabilityProtectionWeight: 1.25, refreshAfterEveryAction: true,
});
const POLICY = Object.freeze({
  cashReserve: 1000, minArbitrageProfit: 25, allowPvP: false, allowBorrowing: false,
});
const POLICY_ARCHETYPES = Object.freeze({
  conservative_earner: POLICY,
  syndicate_banker: Object.freeze({
    cashReserve: 2500, minArbitrageProfit: 25, allowPvP: false, allowBorrowing: false, archetype: 'syndicate_banker',
  }),
  quartermaster_smuggler: Object.freeze({
    cashReserve: 500, minArbitrageProfit: 15, allowPvP: false, allowBorrowing: false, archetype: 'quartermaster_smuggler',
  }),
  capo_recruiter: Object.freeze({
    cashReserve: 1000, minArbitrageProfit: 25, allowPvP: false, allowBorrowing: false, archetype: 'capo_recruiter',
  }),
});
function policyOf(acct) {
  const name = acct?.agent_policy || 'conservative_earner';
  return POLICY_ARCHETYPES[name] || POLICY;
}

const rounded = (value) => Math.round(Number(value) * 100) / 100;

function valuation({ cash = 0, treasury = 0, inventory = 0, liability = 0,
  respect = 0, confidence = 1, basis }) {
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

function valued(action, estimate) {
  return { ...action, ...valuation(estimate) };
}

function rankActions(actions) {
  return actions.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map((action, index) => ({ ...action, rank: index + 1 }));
}

function rankPlans(plans) {
  return plans.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map((plan, index) => ({ ...plan, rank: index + 1 }));
}

function extractionRailConfigured() {
  try { chainConfig(); }
  catch { return false; }
  return /^(?:0x)?[0-9a-f]{64}$/i.test(process.env.VOUCHER_SIGNER_PK || '');
}

function extractionState(acct) {
  const wallet = acct.wallet_address || null;
  const minted = !!acct.minted;
  const railLive = extractionRailConfigured();
  const stage = !wallet ? 'wallet_required' : !minted ? 'character_mint_required' : !railLive ? 'rail_dormant' : 'ready';
  return { stage, wallet, minted, canExtract: stage === 'ready' };
}

function crimeDescriptor(crime, { executable, blockedBy } = {}) {
  const standard = M3.CRIME_APPROACHES.standard;
  const success = crime.base * standard.successMult;
  const baseJail = crime.jail > 0 ? Math.max(crime.jail, PACING.CRIME_JAIL_FLOOR_S) : 0;
  const needsLock = crimeRequiresMinigame(crime);
  return valued({
    id: `crime:${crime.id}:standard`, kind: 'crime', label: crime.name,
    method: 'POST', path: `/v1/crimes/${crime.id}`, body: { approach: 'standard' }, executable,
    ...(needsLock ? {
      minigame: { required: true, challengePath: `/v1/crimes/${crime.id}/challenge?approach=standard`,
        kind: 'signal-lock', note: 'Fetch and play the challenge, then include {token,moves} as minigame when executing this high-tier action. Three mistakes fail the job.' },
    } : {}),
    cost: { nerve: crime.nerve },
    reward: { cash: { min: crime.cash[0], max: crime.cash[1] }, respect: crime.respect },
    // The catalog stint is seconds (floored by PACING.CRIME_JAIL_FLOOR_S), before modifiers.
    // Keep the legacy minutes field dimensionally correct while giving clients the explicit base duration.
    risk: { baseSuccessPct: Math.round(success * 1000) / 10, baseJailSeconds: baseJail, jailMinutes: baseJail / 60 },
    ...(blockedBy ? { blockedBy } : {}),
  }, {
    cash: ((crime.cash[0] + crime.cash[1]) / 2) * success,
    respect: crime.respect * success,
    confidence: 0.6,
    basis: 'Published base success rate times midpoint reward; excludes personalized stats and jail cost.',
  });
}

function crimePlan(ch, owned) {
  const lvl = levelOf(Number(ch.respect));
  const unlocked = CRIMES.filter((c) => c.lvl <= lvl);
  if (!unlocked.length) return null;
  if (jailed(ch)) {
    const earliest = unlocked.sort((a, b) => a.nerve - b.nerve)[0];
    return crimeDescriptor(earliest, { executable: false,
      blockedBy: [{ code: 'jailed', availableAt: new Date(ch.jail_until).toISOString() }] });
  }
  const eligible = unlocked.filter((c) => c.nerve <= Number(ch.nerve));
  // Expected gross under the published base chance is the honest early ranking signal. The action
  // remains a server-side roll; the descriptor publishes a range, never promises an outcome.
  const best = eligible.sort((a, b) =>
    (((b.cash[0] + b.cash[1]) / 2) * b.base) - (((a.cash[0] + a.cash[1]) / 2) * a.base))[0];
  const streetBlocked = coolLeft(ch.street_action_at) > 0
    ? [{ code: 'street_cooldown', availableAt: new Date(ch.street_action_at).toISOString() }] : [];
  if (best) return crimeDescriptor(best, { executable: !streetBlocked.length,
    ...(streetBlocked.length ? { blockedBy: streetBlocked } : {}) });
  const earliest = unlocked.sort((a, b) => a.nerve - b.nerve)[0];
  const rIdx = rankIdxOf(levelOf(Number(ch.respect)));
  const nerveRate = PACING.NERVE_REGEN_PER_MIN + (rIdx >= 6 ? PACING.NERVE_REGEN_RANK_BONUS : 0);
  const regenPerMinute = nerveRate * ((owned.held || []).includes('cathedral') ? 1 + PACING.CATHEDRAL_NERVE_BONUS : 1);
  const waitMs = Math.ceil(Math.max(0, earliest.nerve - Number(ch.nerve)) / regenPerMinute * 60000);
  return crimeDescriptor(earliest, { executable: false,
    blockedBy: [...streetBlocked, { code: 'nerve', current: Number(ch.nerve), required: earliest.nerve,
      availableAt: new Date(Date.now() + waitMs).toISOString() }] });
}

function marketActions(ch, owned, opportunities) {
  if (jailed(ch)) return [];
  return opportunities.filter((o) => o.type === 'order'
      && o.posterId !== ch.id && o.district === ch.loc && Number(owned.cargo?.[o.good] || 0) > 0)
    .map((o) => {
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

function arbitragePlans(ch, sheet, owned, niches, policy = POLICY) {
  if (jailed(ch)) return { plans: [], actions: [] };
  const reserve = Number(policy?.cashReserve ?? POLICY.cashReserve);
  const minProfit = Number(policy?.minArbitrageProfit ?? POLICY.minArbitrageProfit);
  const usedCargo = Object.values(owned.cargo || {}).reduce((sum, qty) => sum + Number(qty || 0), 0);
  const capacity = Math.max(0, Number(sheet.cargoCap) - usedCargo);
  const plans = [];
  const actions = [];
  for (const edge of niches || []) {
    const block = Number.isSafeInteger(Number(edge.priceBlock)) ? Number(edge.priceBlock) : priceBlock();
    const held = Math.min(Number(owned.cargo?.[edge.good] || 0), edge.buying);
    const id = `arbitrage:${edge.good}:${edge.buyIn}:${edge.sellIn}`;
    if (held > 0) {
      const atSeller = ch.loc === edge.sellIn;
      const travel = atSeller ? 0 : CONSTANTS.TRAVEL_COST;
      const sell = goodsSellQuote(edge.good, edge.sellIn, held, owned, ch, block);
      const proceeds = sell.net;
      const estimate = valuation({ cash: proceeds - travel, inventory: -held * goodPriceOf(edge.good, ch.loc), confidence: 0.75,
        basis: 'Expected liquidation proceeds after the 2% sell take and travel, less current district value of held cargo; acquisition cost is already sunk and unavailable.' });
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
      if (atSeller || (Number(ch.cash) >= CONSTANTS.TRAVEL_COST && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY)) {
        actions.push(valued({
          id: nextActionId, planId: id, kind: atSeller ? 'arbitrage_sell' : 'arbitrage_travel',
          label: atSeller ? `Sell ${held} ${edge.name}` : `Travel to ${edge.sellIn} to sell ${edge.name}`,
          method: 'POST', path: atSeller ? '/v1/goods/sell' : `/v1/travel/${edge.sellIn}`,
          body: atSeller ? { goodId: edge.good, qty: held } : {}, executable: true,
          cost: atSeller ? { goods: { [edge.good]: held } } : { cash: CONSTANTS.TRAVEL_COST, energy: CONSTANTS.TRAVEL_ENERGY },
          reward: { cash: { net: proceeds } }, risk: { level: 'low', priceBlock: 'current' },
        }, estimate.ev));
      }
      continue;
    }
    if (capacity <= 0) continue;
    if (levelOf(Number(ch.respect)) < goodMinLevelOf(edge.good)) continue;
    const preBuyTravel = ch.loc === edge.buyIn ? 0 : CONSTANTS.TRAVEL_COST;
    const sellTravel = edge.buyIn === edge.sellIn ? 0 : CONSTANTS.TRAVEL_COST;
    const spendable = Number(ch.cash) - reserve - preBuyTravel - sellTravel;
    const buyUnit = goodsBuyQuote(edge.good, edge.buyIn, 1, owned, block).unit;
    let quantity = Math.min(capacity, edge.stock, edge.buying, Math.floor(spendable / Math.max(1, buyUnit * 1.02)));
    while (quantity > 0 && goodsBuyQuote(edge.good, edge.buyIn, quantity, owned, block).total > spendable) quantity--;
    if (quantity <= 0) continue;
    const buy = goodsBuyQuote(edge.good, edge.buyIn, quantity, owned, block);
    const sell = goodsSellQuote(edge.good, edge.sellIn, quantity, owned, ch, block);
    const acquisition = buy.total;
    const proceeds = sell.net;
    const profit = proceeds - acquisition - preBuyTravel - sellTravel;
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
    if (atSupplier || Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY) {
      actions.push(valued({
        id: nextActionId, planId: id, kind: atSupplier ? 'arbitrage_buy' : 'arbitrage_travel',
        label: atSupplier ? `Buy ${quantity} ${edge.name}` : `Travel to ${edge.buyIn} for ${edge.name}`,
        method: 'POST', path: atSupplier ? '/v1/goods/buy' : `/v1/travel/${edge.buyIn}`,
        body: atSupplier ? { goodId: edge.good, qty: quantity } : {}, executable: true,
        cost: atSupplier ? { cash: acquisition } : { cash: CONSTANTS.TRAVEL_COST, energy: CONSTANTS.TRAVEL_ENERGY },
        reward: { planCash: profit }, risk: { level: 'low', priceBlock: 'current' },
      }, estimate.ev));
    }
  }
  return { plans, actions };
}

function kitchenPlans(ch, sheet, owned, policy = POLICY) {
  const plans = [], actions = [], blockedActions = [];
  const reserve = Number(policy?.cashReserve || POLICY.cashReserve);
  const cash = Number(ch.cash || 0);
  const batch = sheet.batch;
  const lab = kitchenOf(sheet.lab);
  if (!lab && levelOf(Number(ch.respect)) >= 8 && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch)) {
    const starterLab = KITCHENS[0];
    if (starterLab && !Number(starterLab.omr || 0) && cash - starterLab.cost >= reserve + 2000) {
      actions.push(valued({
        id: 'kitchen:lab:buy', kind: 'empire_growth', label: `Open ${starterLab.name} Kitchen`,
        method: 'POST', path: '/v1/kitchen/lab/upgrade', body: {}, executable: true,
        cost: { cash: starterLab.cost }, reward: { lab: starterLab.id, batchCap: starterLab.cap }, risk: { level: 'low' },
      }, { cash: -starterLab.cost, inventory: Math.floor(starterLab.cost * 0.85), respect: 2.5, confidence: 0.9,
        basis: 'Opens starter Kitchen capacity from surplus cash above reserve so cooked batches and street deals unlock.' }));
    }
  } else if (lab && !batch && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch)) {
    const curIdx = KITCHENS.findIndex((k) => k.id === lab.id);
    const nextLab = curIdx >= 0 ? KITCHENS[curIdx + 1] : null;
    if (nextLab && !Number(nextLab.omr || 0) && cash - nextLab.cost >= reserve + 12000) {
      actions.push(valued({
        id: `kitchen:lab:upgrade:${nextLab.id}`, kind: 'empire_growth', label: `Upgrade Kitchen to ${nextLab.name}`,
        method: 'POST', path: '/v1/kitchen/lab/upgrade', body: {}, executable: true,
        cost: { cash: nextLab.cost }, reward: { lab: nextLab.id, batchCap: nextLab.cap }, risk: { level: 'low' },
      }, { cash: -nextLab.cost, inventory: Math.floor(nextLab.cost * 0.85), respect: 2, confidence: 0.85,
        basis: 'Expands Kitchen batch cap and cuts fire risk from surplus cash above reserve.' }));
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
  } else if (!batch && lab && !jailed(ch) && !safeHoused(ch)) {
    const crates = Math.floor(Number(ch.cb || 0));
    const maxCookable = crates * Number(M4.BATCH_CRATE_UNITS || 20);
    const mkEntry = Object.entries(owned?.makings || {}).find(([, q]) => Number(q) > 0);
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
      const unlockedDrug = [...DRUGS].filter((d) => tradeRankIdx(Number(ch.trade_rep || 0)) >= d.unlock).at(-1);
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
  if (!jailed(ch) && !safeHoused(ch) && Number(ch.nerve) >= 1 && coolLeft(ch.street_action_at) <= 0) {
    const stashItem = (owned?.stash || []).find((s) => Number(s.qty) > 0);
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

function convoyPlans(ch, sheet, owned, board) {
  const convoy = board.mine;
  if (jailed(ch) || safeHoused(ch))
    return { plans: [], actions: [], blockedActions: [] };
  if (!convoy) {
    const minUnits = Number(board.minUnits || CONVOY?.MIN_QTY || 20);
    if (levelOf(Number(ch.respect)) >= 12 && !hospitalized(ch)) {
      for (const [goodId, rawQty] of Object.entries(owned.cargo || {})) {
        const qty = Math.floor(Number(rawQty || 0));
        if (qty < minUnits) continue;
        const herePrice = goodPriceOf(goodId, ch.loc);
        const bestDest = DISTRICTS.filter((d) => d.id !== ch.loc)
          .map((d) => ({ id: d.id, price: goodPriceOf(goodId, d.id) }))
          .sort((a, b) => b.price - a.price)[0];
        if (bestDest && bestDest.price > herePrice * 1.12) {
          const gain = (bestDest.price - herePrice) * qty - CONSTANTS.TRAVEL_COST;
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
  const usedCargo = Object.values(owned.cargo || {}).reduce((sum, qty) => sum + Number(qty || 0), 0);
  let room = Math.max(0, Number(sheet.cargoCap) - usedCargo);
  let inventoryValue = 0, recoverable = 0;
  for (const item of convoy.manifest || []) {
    const quantity = Math.min(Number(item.qty), room);
    room -= quantity;
    recoverable += quantity;
    inventoryValue += quantity * goodPriceOf(item.good, convoy.to);
  }
  const destinationTravel = ch.loc === convoy.to ? 0 : CONSTANTS.TRAVEL_COST;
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
    const totalUnits = (convoy.manifest || []).reduce((sum, item) => sum + Number(item.qty || 0), 0);
    const minUnits = Number(board.minUnits || 20);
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
    if (ch.loc === convoy.origin) {
      const trunkEntry = Object.entries(owned.cargo || {}).find(([, q]) => Math.floor(Number(q || 0)) > 0);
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
  if (recoverable <= 0 && Number(convoy.insuranceDue || 0) <= 0)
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
  const action = (atDestination || Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY) ? valued({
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

async function businessActions(db, ch, policy = POLICY) {
  if (safeHoused(ch)) return { actions: [], safeFrontPending: 0, hotFrontCount: 0 };
  const reserve = Number(policy?.cashReserve ?? POLICY.cashReserve);
  const owned = await businessesOf(db, ch.id);
  const actions = [];
  const cash = Number(ch.cash), owed = owned.reduce((sum, front) => sum + Number(front.upkeepOwed), 0);
  const upkeepQuantum = Math.max(100, owned.reduce((sum, front) => sum + front.upkeepPerHr, 0));
  const upkeepMaximum = Math.ceil(owed / upkeepQuantum) * upkeepQuantum;
  const maintenanceDue = owned.some(front => front.cold || front.coldSeconds <= 3600)
    || owed > 0 && owed >= owned.reduce((sum, front) => sum + front.upkeepPerHr, 0);
  if (owed > 0 && maintenanceDue && cash - upkeepMaximum >= reserve) actions.push(valued({
    id: 'business:upkeep', kind: 'business_upkeep', label: 'Pay all business upkeep',
    method: 'POST', path: '/v1/business/upkeep', body: {}, executable: true,
    cost: { cash: upkeepMaximum }, reward: { restoredOperatingFronts: owned.filter(front => front.cold).length, maximumUpkeepSpend: upkeepMaximum }, risk: { level: 'low' },
  }, { cash: -upkeepMaximum, confidence: 1, basis: 'Upkeep planning maximum rounded up by at least 100 cash or one hour of aggregate upkeep; actual debit is bounded by this allowance and the cash reserve. Creates no immediate cash income.' }));
  const level = levelOf(Number(ch.respect));
  if (!jailed(ch) && !maintenanceDue && !owned.some(front => front.cold || front.raidRisk)) for (const business of BUSINESSES) {
    if (level < business.lvl || owned.some(front => front.kind === business.kind)) continue;
    const tier = business.tiers[0], count = owned.length + 1;
    const upkeep = upkeepPerHr(tier, count);
    const aggregateUpkeep = upkeep + owned.reduce((sum, front) => sum + upkeepPerHr({ incomePerHr: front.incomePerHr }, count), 0);
    const portfolioNetGain = tier.incomePerHr - aggregateUpkeep + owned.reduce((sum, front) => sum + front.upkeepPerHr, 0);
    if (portfolioNetGain <= 0 || cash - tier.cost - owed - aggregateUpkeep * 24 < reserve) continue;
    actions.push(valued({ id: `business:buy:${business.kind}`, kind: 'business_buy', label: `Open ${business.name}`,
      method: 'POST', path: `/v1/business/${business.kind}/buy`, body: {}, executable: true,
      cost: { cash: tier.cost }, reward: { incomePerHr: tier.incomePerHr, upkeepPerHr: upkeep, projectedNetPerHr: tier.incomePerHr - upkeep, projectedPortfolioNetGainPerHr: portfolioNetGain },
      risk: { level: 'medium', requiresActiveCollection: true, incomeCapHours: CONSTANTS.BUSINESS_CAP_MS / 3600000 },
    }, { cash: -tier.cost, confidence: 1, basis: 'Immediate setup cash cost; projected hourly income requires active collection and excludes raids. Reserves one day of aggregate upkeep.' }));
  }
  for (const front of owned) {
    const next = front.nextTier;
    if (!next || jailed(ch) || front.cold || front.raidRisk || maintenanceDue) continue;
    const nextUpkeep = upkeepPerHr(next, owned.length);
    const netGain = next.incomePerHr - nextUpkeep - (front.incomePerHr - front.upkeepPerHr);
    const aggregateUpkeep = nextUpkeep + owned.filter(other => other.id !== front.id).reduce((sum, other) => sum + other.upkeepPerHr, 0);
    if (netGain <= 0 || cash - next.cost - owed - aggregateUpkeep * 24 < reserve) continue;
    actions.push(valued({ id: `business:upgrade:${front.id}`, kind: 'business_upgrade', label: `Upgrade ${front.name}`,
      method: 'POST', path: `/v1/business/${front.id}/upgrade`, body: {}, executable: true,
      cost: { cash: next.cost }, reward: { nextTier: next.tier, projectedNetIncomeGainPerHr: netGain },
      risk: { level: 'medium', requiresActiveCollection: true },
    }, { cash: -next.cost, confidence: 1, basis: 'Immediate upgrade cost without spending uncertain pending income; positive projected net hourly gain and one day upkeep reserve.' }));
  }
  const fronts = owned.filter((front) => !front.cold && !front.torched && Number(front.pending) > 0);
  const pending = fronts.reduce((sum, front) => sum + Number(front.pending), 0);
  const hot = fronts.filter((front) => front.raidRisk);
  const safeFrontPending = fronts.filter((front) => !front.raidRisk).reduce((sum, front) => sum + Number(front.pending), 0);
  if (pending <= 0) return { actions, safeFrontPending: 0, hotFrontCount: 0 };
  const riskAdjustment = hot.length ? 0.5 : 1;
  actions.push(valued({
    id: 'business:collect', kind: 'business_collect', label: 'Collect all business income',
    method: 'POST', path: '/v1/business/collect', body: {}, executable: true,
    cost: {}, reward: { cash: { pending } },
    risk: { level: hot.length ? 'high' : 'low', raidRiskFronts: hot.map((front) => front.id) },
  }, {
    cash: pending * riskAdjustment,
    confidence: hot.length ? 0.35 : 1,
    basis: hot.length
      ? 'Live pending take discounted 50% because at least one front is currently raid-eligible.'
      : 'Live server-computed pending take across operating fronts.',
  }));
  return { actions, safeFrontPending, hotFrontCount: hot.length };
}

function depotActions(ch, depot, activePolicy = POLICY) {
  if (!depot || jailed(ch) || safeHoused(ch)) return [];
  const policy = depot.operatingPolicy;
  if (!policy?.enabled) return [];
  const reserve = Number(activePolicy?.cashReserve ?? POLICY.cashReserve);
  const delivery = policy.allowReceive && depot.orders.find((order) => order.delivered > 0);
  const replenish = depotPilotEnabled() && policy.allowRestock && depot.automatedRestockQuote;
  if (!delivery && !replenish) return [];
  if (ch.loc !== depot.district) {
    if (Number(ch.cash) < reserve + CONSTANTS.TRAVEL_COST || Number(ch.energy) < CONSTANTS.TRAVEL_ENERGY) return [];
    return [valued({ id: `depot:${depot.id}:travel`, kind: 'depot_travel', label: 'Visit your supply depot',
      method: 'POST', path: `/v1/travel/${depot.district}`, body: { policyId: policy.id }, executable: true,
      cost: { cash: CONSTANTS.TRAVEL_COST, energy: CONSTANTS.TRAVEL_ENERGY }, reward: { businessInventoryPending: delivery?.delivered || 0 },
      risk: { level: 'low' } }, { cash: -CONSTANTS.TRAVEL_COST, basis: 'Actual fare to receive paid inventory or manage a funded procurement budget.' })];
  }
  if (delivery) return [valued({ id: `depot:${depot.id}:receive:${delivery.id}`, kind: 'depot_receive',
    label: 'Receive supplier delivery into business stock', method: 'POST',
    path: `/v1/depot/${depot.id}/orders/${delivery.id}/receive`, body: { policyId: policy.id }, executable: true,
    cost: {}, reward: { businessStock: delivery.delivered }, risk: { level: 'none' } },
  { basis: 'Moves already-paid warehouse inventory into the business; no cash or new economic reward is created.' })];
  return [valued({ id: `depot:${depot.id}:restock`, kind: 'depot_restock', label: 'Post a treasury-funded procurement order',
    method: 'POST', path: `/v1/depot/${depot.id}/restock`, body: { policyId: policy.id }, executable: true,
    cost: { businessCash: replenish.total }, reward: { requestedStock: replenish.qty },
    risk: { level: 'medium', customerDemandGuaranteed: false } },
  { treasury: -replenish.total, inventory: replenish.escrow, confidence: 0.7,
    basis: 'Commits business cash to supplier escrow within owner-set terms; the listing fee is an expense and future customer demand is uncommitted.' })];
}
async function territoryActions(db, ch, owned) {
  if (!owned.gangId || safeHoused(ch)) return { actions: [], safeTerritoryPending: 0 };
  const allOps = await territoryOf(db, owned.gangId);
  const actions = [];
  if (!jailed(ch) && (owned.gangRole === 'boss' || owned.gangRole === 'underboss')) {
    const upkeepOwed = allOps.reduce((sum, op) => sum + Number(op.upkeepOwed || 0), 0);
    const coldCount = allOps.filter((op) => op.cold || Number(op.coldSeconds || 99999) <= 3600).length;
    if (upkeepOwed > 0 && coldCount > 0 && Number(owned.gang?.treasury || 0) >= upkeepOwed) {
      actions.push(valued({
        id: 'territory:upkeep', kind: 'empire_growth', label: 'Pay family territory upkeep from treasury',
        method: 'POST', path: '/v1/territory/upkeep', body: {}, executable: true,
        cost: { treasury: upkeepOwed }, reward: { restoredTerritoryOps: coldCount }, risk: { level: 'none' },
      }, { treasury: -upkeepOwed, liability: upkeepOwed * 1.4, confidence: 1,
        basis: 'Squares family territory pad from gang treasury before operations go cold.' }));
    }
  }
  const operations = allOps
    .filter((operation) => !operation.cold && Number(operation.pending) > 0);
  const pending = operations.reduce((sum, operation) => sum + Number(operation.pending), 0);
  if (pending <= 0) return { actions, safeTerritoryPending: 0 };
  const hot = operations.filter((operation) => operation.raidRisk);
  const safeTerritoryPending = operations.filter((operation) => !operation.raidRisk)
    .reduce((sum, operation) => sum + Number(operation.pending), 0);
  const riskAdjustment = hot.length ? 0.5 : 1;
  actions.push(valued({
    id: 'territory:collect', kind: 'territory_collect', label: 'Collect family territory income',
    method: 'POST', path: '/v1/territory/collect', body: {}, executable: true,
    cost: {}, reward: { treasury: { pending } },
    risk: { level: hot.length ? 'high' : 'low', raidRiskDistricts: hot.map((operation) => operation.district) },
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

function loanPlans(ch, board) {
  const debts = (board.active || []).filter((loan) =>
    loan.role === 'borrower' && Number(loan.dueSeconds) <= 6 * 3600);
  if (board.house?.yourMarker && Number(board.house.yourMarker.dueSeconds) <= 6 * 3600)
    debts.push({ ...board.house.yourMarker, house: true, counterparty: 'the house' });
  const plans = [], actions = [], blockedActions = [];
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

function organizationPlans(board, ch, policy) {
  const crew = board.crew;
  if (!crew && policy?.archetype === 'capo_recruiter' && !jailed(ch) && !safeHoused(ch)) {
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
  const pendingReq = (crew.requests || []).find((r) => r.characterId);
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

async function progressionActions(db, ch, owned, policy, acct = null, sheet = null) {
  const out = [];
  const reserve = Number(policy?.cashReserve || POLICY.cashReserve);
  const cash = Number(ch.cash || 0);
  if (jailed(ch)) {
    if (coolLeft(ch.jail_until) >= 6 && coolLeft(ch.cellblock_until) <= 0) {
      out.push(valued({
        id: 'cellblock:work', kind: 'cellblock_work', label: 'Work a cellblock rumor & lock drill',
        method: 'POST', path: '/v1/syndicate/cellblock', body: {}, executable: true,
        cost: {}, reward: { jailReductionPct: 25, insideTipBonusPct: 18 }, risk: { level: 'none' },
      }, { respect: 1.5, confidence: 1, basis: 'Shaves 25% off active jail time and extracts a 15-minute district Inside Tip (+18% crime pay) at zero cost.' }));
    }
    return out;
  }
  if (safeHoused(ch)) return out;
  // Emergency heal waives cashReserve when hospitalized or critically low (<= 40 HP) so wounded agents never deadlock.
  if (Number(ch.health) <= 75) {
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
  if (ch.indicted_at) {
    if (!retainerActive(ch) && cash - LAW.RETAINER_COST >= reserve) {
      out.push(valued({
        id: 'law:retainer', kind: 'empire_growth', label: 'Place defense counsel on retainer',
        method: 'POST', path: '/v1/law/retainer', body: {}, executable: true,
        cost: { cash: LAW.RETAINER_COST }, reward: { convictionOddsMult: LAW.RETAINER_BUST_MULT }, risk: { level: 'low' },
      }, { cash: -LAW.RETAINER_COST, liability: (cash + Number(ch.bank || 0)) * LAW.FORFEIT_RATE * 0.35 + LAW.RETAINER_COST, confidence: 0.95,
        basis: 'Cuts pending RICO trial conviction odds before the grace clock expires.' }));
    } else if (Date.now() - new Date(ch.indicted_at).getTime() >= LAW.INDICT_GRACE_MS * 0.75) {
      const pleaCost = Math.floor((cash + Number(ch.bank || 0)) * LAW.PLEA_FORFEIT_RATE);
      out.push(valued({
        id: 'law:plea', kind: 'empire_growth', label: 'Enter a negotiated plea bargain',
        method: 'POST', path: '/v1/law/plea', body: {}, executable: true,
        cost: { cash: pleaCost }, reward: { avoidsFullForfeiture: true }, risk: { level: 'medium' },
      }, { cash: -pleaCost, liability: Math.floor((cash + Number(ch.bank || 0)) * LAW.FORFEIT_RATE), confidence: 0.9,
        basis: 'Caps asset forfeiture below full trial seizure when indictment grace is expiring.' }));
    }
  } else if (Number(ch.heat_exposure || 0) >= LAW.WATCH) {
    const bribeCost = bribeCostOf(Number(ch.heat_exposure || 0));
    if (bribeCost > 0 && cash - bribeCost >= reserve) {
      out.push(valued({
        id: 'law:bribe', kind: 'empire_growth', label: 'Bribe beat cops to cool Bureau file',
        method: 'POST', path: '/v1/law/bribe', body: {}, executable: true,
        cost: { cash: bribeCost }, reward: { exposureCleared: LAW.BRIBE_CLEAR }, risk: { level: 'none' },
      }, { cash: -bribeCost, liability: bribeCost * 1.35 + Math.floor((cash + Number(ch.bank || 0)) * 0.08), confidence: 0.95,
        basis: 'Clears Bureau investigation exposure before a formal RICO indictment is filed.' }));
    }
  }
  if (hospitalized(ch)) return out;
  const lvl = levelOf(Number(ch.respect));
  if ((lvl >= 8 || cash + Number(ch.bank || 0) >= 20000) && !acct?.will_beneficiary) {
    out.push(valued({
      id: 'syndicate:will:trust', kind: 'empire_growth', label: 'Seal Family Trust Underworld Will',
      method: 'POST', path: '/v1/syndicate/will', body: { kind: 'trust' }, executable: true,
      cost: {}, reward: { protectsHeirInheritance: true }, risk: { level: 'none' },
    }, { liability: Math.max(2500, Math.floor((cash + Number(ch.bank || 0)) * 0.15)), respect: 1.5, confidence: 1,
      basis: 'Seals your estate into a Family Trust at zero cash cost so an unexpected death preserves maximum heir legacy.' }));
  }
  if (lvl >= 5 && Number(ch.health) >= 40 && coolLeft(ch.heist_at) <= 0) {
    const estScore = Math.max(800, lvl * 320);
    out.push(valued({
      id: 'score:solo', kind: 'empire_growth', label: 'Pull your solo daily Score',
      method: 'POST', path: '/v1/heist', body: {}, executable: true,
      cost: {}, reward: { estimatedCash: estScore }, risk: { level: 'low' },
    }, { cash: estScore * 0.75, respect: 3, confidence: 0.75,
      basis: 'Zero-nerve solo Score on an 8-hour cooldown.' }));
  }
  const trainCd = Number(process.env.TRAIN_CD_MS ?? PACING.TRAIN_CD_MS);
  if ((cash >= reserve || Number(ch.nerve) > 0) && Number(ch.energy) >= PACING.TRAIN_ENERGY && (trainCd <= 0 || coolLeft(ch.train_at) <= 0)) {
    const stat = ['cunning', 'speed', 'muscle'].sort((a, b) => Number(ch[a] || 0) - Number(ch[b] || 0))[0];
    out.push(valued({
      id: `gym:train:${stat}`, kind: 'gym_train', label: `Train ${stat} at the gym`,
      method: 'POST', path: `/v1/train/${stat}`, body: {}, executable: true,
      cost: { energy: PACING.TRAIN_ENERGY }, reward: { stat, permanentGain: true }, risk: { level: 'none' },
    }, { respect: 1.5, confidence: 0.9,
      basis: 'Spends idle gym energy on permanent stat progression (cunning/speed/muscle) so higher-tier crimes and missions unlock instead of stalling at L1.' }));
  }
  // Garage bootstrap: boost cars, repair damaged getaway rides, and melt/fence surplus iron
  const garageCap = CONSTANTS.GARAGE_CAP + ladderFx(acct, 'garage');
  const cars = owned?.cars || [];
  const boostCool = ch.gta_at ? coolLeft(new Date(ch.gta_at).getTime() + CONSTANTS.GTA_CD_MS) : 0;
  if ((cash >= reserve || Number(ch.nerve) > 0) && Number(ch.energy) >= 10 && boostCool <= 0 && cars.length < garageCap) {
    out.push(valued({
      id: 'garage:boost', kind: 'garage_manage', label: 'Boost a car for the garage',
      method: 'POST', path: '/v1/garage/boost', body: {}, executable: true,
      cost: { energy: 10 }, reward: { carRoll: true }, risk: { level: 'low' },
    }, { inventory: 450, respect: 0.8, confidence: 0.65,
      basis: 'Spends 10 energy when boost cooldown is clear to acquire getaway iron, ammo melt stock, or fence cash.' }));
  }
  const unreservedCars = cars.filter((c) => !c.listed && !c.pledged && !c.minted_onchain && c.race_limit == null && !c.pink_slip);
  if (!ch.getaway_car_id) {
    const cleanRide = unreservedCars.find((c) => Number(c.dmg || 0) < 80);
    if (cleanRide) {
      const rideName = carOf(cleanRide.model_id)?.name || cleanRide.model_id;
      out.push(valued({
        id: `garage:getaway:${cleanRide.id}`, kind: 'garage_getaway', label: `Stage ${rideName} as getaway car`,
        method: 'POST', path: `/v1/garage/${cleanRide.id}/getaway`, body: {}, executable: true,
        cost: {}, reward: { crimeSuccessBonusPct: 4, bustJailReductionPct: 35 }, risk: { level: 'low' },
      }, { respect: 1.2, confidence: 0.95,
        basis: 'Stages an unreserved garage ride as getaway car (+4% crime odds and -35% bust time on L10+ scores) at zero cash cost.' }));
    } else {
      const wrecked = unreservedCars.find((c) => Number(c.dmg || 0) >= 80);
      if (wrecked) {
        const rep = carChoiceQuote(wrecked).repair;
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
  const spareCars = unreservedCars.filter((c) => c.id !== ch.getaway_car_id && !c.run_id);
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
  // Rackets bootstrap (L3–8 passive income before $250k fronts)
  const incomeAssetsCount = (owned?.assets || []).filter((id) => ASSETS.find((a) => a.id === id)?.cat === OPERATIONS.INCOME_ASSET_CAT).length;
  const freeOpSlots = opSlotsOf(lvl, !!owned?.deedSeat) - ((owned?.rackets || []).length + incomeAssetsCount);
  if (freeOpSlots > 0) {
    const bestRacket = RACKETS.filter((r) => r.lvl <= lvl && !(owned?.rackets || []).includes(r.id))
      .sort((a, b) => b.income - a.income)[0];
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
      const rSpec = RACKETS.find((r) => r.id === rId);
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
  // Character Path (L5+), Skills (L4+), and non-puzzle Family Missions (m1..m36)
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
  const skillSpent = [...skillSet].reduce((a, id) => a + (skillOf(id)?.cost || 0), 0);
  const skillPts = Math.floor(lvl / SKILLS.LVL_PER_POINT)
    + Math.min(SKILLS.PRESTIGE_POINT_MAX, Math.floor(Number(acct?.prestige || 0) / SKILLS.PRESTIGE_PER_POINT))
    - skillSpent;
  if (lvl >= 4 && skillPts >= 1 && skillSet.size < SKILLS.TREE.length) {
    const prefOrder = ['pack_mule', 'fast_talker', 'bruiser', 'fence_network', ...SKILLS.TREE.map((s) => s.id)];
    const seenIds = new Set();
    for (const sId of prefOrder) {
      if (seenIds.has(sId)) continue;
      seenIds.add(sId);
      const s = skillOf(sId);
      if (!s || skillSet.has(s.id) || s.cost > skillPts) continue;
      if (s.tier > 1) {
        const prereq = SKILLS.TREE.find((x) => x.branch === s.branch && x.tier === s.tier - 1);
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
    const doneSet = new Set((await db.query('SELECT mission_id FROM missions_done WHERE character_id=$1', [ch.id])).rows.map((r) => r.mission_id));
    const readyMission = MISSIONS.find((m) => !doneSet.has(m.id)
      && !REQUIRED_PUZZLE_MISSIONS.includes(m.id)
      && missionReadiness(ch, m, owned).available);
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
  const nextAsset = ASSETS.find((a) => !ownedAssetSet.has(a.id)
    && a.cat !== OPERATIONS.INCOME_ASSET_CAT
    && (a.id === 'beater' || (lvl >= 10 && a.price <= 75000)));
  if (nextAsset) {
    const assetCost = nextAsset.price + Math.ceil(nextAsset.price * 0.01) * 2;
    const buffer = nextAsset.id === 'beater' ? 2500 : 10000;
    if (cash - assetCost >= reserve + buffer) {
      out.push(valued({
        id: `shop:asset:${nextAsset.id}`, kind: 'shop_buy_asset', label: `Buy ${nextAsset.name} (+${nextAsset.cargo || 0} trunk, +${nextAsset.boost || 0} ${nextAsset.stat})`,
        method: 'POST', path: `/v1/assets/${nextAsset.id}/buy`, body: {}, executable: true,
        cost: { cash: assetCost }, reward: { cargoBonus: nextAsset.cargo || 0, statBonus: { [nextAsset.stat]: nextAsset.boost || 0 } }, risk: { level: 'none' },
      }, { cash: -assetCost, inventory: Math.floor(nextAsset.price * 0.8), respect: 2, confidence: 0.9,
        basis: 'Expands trunk capacity and core stats using surplus pocket cash while preserving 80% liquidation value.' }));
    }
  }
  const ownedGunSet = new Set(owned?.guns || []);
  const curFp = gunObjOf(ch.gun)?.fp || 0;
  const bestOwnedGun = (owned?.guns || []).map((id) => gunObjOf(id)).filter(Boolean).sort((a, b) => b.fp - a.fp)[0];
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
  const cashVest = VESTS.find((v) => (v.cash || 0) > 0 && !(v.omr > 0)
    && v.mult > curVestMult && lvl >= (v.lvl || 1)
    && Number(ch.cb || 0) >= (v.crates || 0)
    && cash - v.cash >= reserve + 8000);
  const nextVest = cashVest || VESTS.find((v) => v.omr > 0 && v.mult > curVestMult && omrBal >= v.omr + 30);
  if (nextVest) {
    const isCashVest = (nextVest.cash || 0) > 0 && !(nextVest.omr > 0);
    out.push(valued({
      id: `shop:vest:${nextVest.id}`, kind: 'empire_growth', label: `Equip ${nextVest.name}`,
      method: 'POST', path: `/v1/armory/vest/${nextVest.id}`, body: {}, executable: true,
      cost: isCashVest ? { cash: nextVest.cash, cb: nextVest.crates || 0 } : { omr: nextVest.omr },
      reward: { damageMult: nextVest.mult }, risk: { level: 'none' },
    }, { cash: isCashVest ? -nextVest.cash : 0, inventory: isCashVest ? nextVest.cash : 0, respect: 2.5, confidence: 0.9,
      basis: isCashVest ? 'Stitches cash-and-crate street body armor to raise lethal BTK survival.' : 'Spends surplus earned $OMR on protective body armor.' }));
  }
  if (lvl >= PORT.MIN_LEVEL) {
    const boats = (await db.query(
      'SELECT id, kind, rarity, hull, engine, run_route, run_until FROM boats WHERE character_id=$1 AND NOT minted_onchain ORDER BY id',
      [ch.id])).rows;
    const arrivedBoat = boats.find((b) => b.run_until && new Date(b.run_until).getTime() <= Date.now());
    if (arrivedBoat) {
      if (ch.loc === PORT.DISTRICT) {
        const needCrates = Number(ch.cb || 0) < 6;
        out.push(valued({
          id: `port:collect:${arrivedBoat.id}`, kind: 'empire_growth',
          label: needCrates ? 'Land offshore precursors & contraband crates' : 'Collect arrived smuggling run',
          method: 'POST', path: `/v1/port/collect/${arrivedBoat.id}`,
          body: needCrates ? { precursors: true } : {}, executable: true,
          cost: {}, reward: needCrates ? { cratesAndPrecursors: true } : { contrabandLanding: true }, risk: { level: 'medium' },
        }, { cash: needCrates ? 4500 : 8500, respect: 2, confidence: 0.85,
          basis: needCrates ? 'Replenishes scarce contraband crates and Kitchen precursors from an arrived boat.' : 'Collects completed maritime smuggling run at the Docks.' }));
      } else if (cash - CONSTANTS.TRAVEL_COST >= reserve && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY) {
        out.push(valued({
          id: `port:travel:collect:${arrivedBoat.id}`, kind: 'arbitrage_travel',
          label: 'Travel to the Docks to collect arrived boat',
          method: 'POST', path: `/v1/travel/${PORT.DISTRICT}`, body: {}, executable: true,
          cost: { cash: CONSTANTS.TRAVEL_COST, energy: CONSTANTS.TRAVEL_ENERGY }, reward: { arrivedBoat: arrivedBoat.id }, risk: { level: 'none' },
        }, { cash: 6000 - CONSTANTS.TRAVEL_COST, confidence: 0.85, basis: 'Travels to the Docks to unload an arrived smuggling vessel.' }));
      }
    } else if (ch.loc === PORT.DISTRICT && Number(ch.contraband || 0) > 0) {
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
        } else if (policy?.archetype === 'quartermaster_smuggler' && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY) {
          out.push(valued({
            id: 'port:travel:buy', kind: 'arbitrage_travel', label: 'Travel to the Docks to commission a boat',
            method: 'POST', path: `/v1/travel/${PORT.DISTRICT}`, body: {}, executable: true,
            cost: { cash: CONSTANTS.TRAVEL_COST, energy: CONSTANTS.TRAVEL_ENERGY }, reward: { target: PORT.DISTRICT }, risk: { level: 'none' },
          }, { cash: 1500, confidence: 0.85, basis: 'Positions smuggler archetype at the Docks boatyard.' }));
        }
      }
    } else if (ch.loc === PORT.DISTRICT) {
      const docked = boats.find((b) => !b.run_until);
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
  const fp = flashpointOf();
  if (Number(ch.flashpoint_claimed_slot || 0) < fp.slot) {
    const lvl = levelOf(Number(ch.respect));
    const surgeCash = Math.min(FLASHPOINT.SURGE_CAP, FLASHPOINT.SURGE_BASE + lvl * FLASHPOINT.SURGE_PER_LVL);
    const workedWindow = Boolean(ch.street_action_at && new Date(ch.street_action_at).getTime() >= Date.parse(fp.startsAt));
    if (ch.loc === fp.districtId && workedWindow) {
      out.push(valued({
        id: 'flashpoint:claim', kind: 'flashpoint_claim', label: `Claim ${fp.title} Flashpoint surge`,
        method: 'POST', path: '/v1/streets/flashpoint/claim', body: {}, executable: true,
        cost: {}, reward: { cash: { gross: surgeCash, net: surgeCash } },
        risk: { level: 'none' },
      }, { cash: surgeCash, confidence: 1,
        basis: 'Guaranteed once-per-2h-window Flashpoint surge payout after working a street job in the active district.' }));
    } else if (ch.loc !== fp.districtId
      && Number(ch.nerve) >= 2
      && Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY
      && cash - CONSTANTS.TRAVEL_COST >= reserve
      && surgeCash > CONSTANTS.TRAVEL_COST * 2) {
      out.push(valued({
        id: `flashpoint:travel:${fp.districtId}`, kind: 'flashpoint_travel',
        label: `Travel to ${fp.districtName} for ${fp.title}`,
        method: 'POST', path: `/v1/travel/${fp.districtId}`, body: {}, executable: true,
        cost: { cash: CONSTANTS.TRAVEL_COST, energy: CONSTANTS.TRAVEL_ENERGY },
        reward: { unlocksFlashpointCash: surgeCash }, risk: { level: 'low' },
      }, { cash: Math.round((surgeCash - CONSTANTS.TRAVEL_COST) * 0.25), confidence: 0.8,
        basis: 'Travels to the active 2-hour Flashpoint district so the next street job unlocks its surge payout and +20% Inside Tip drop rate.' }));
    }
  }
  // Wave 7: PvE street race circuit for smuggler/wheel builds with a clean unreserved car
  if (
    policy?.archetype === 'quartermaster_smuggler'
    && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch)
    && levelOf(Number(ch.respect)) >= 3
    && coolLeft(ch.race_at) <= 0
    && cashNow - 2000 >= reserve + 5000
  ) {
    const raceCar = (await db.query(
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

async function syndicateActions(db, ch, policy, acct = null, roundsSummary = {}) {
  const out = [];
  const row = (await db.query('SELECT pending_cash FROM syndicate_tribute WHERE recruiter_account=$1', [ch.account_id])).rows[0];
  const pending = Math.max(0, Math.floor(Number(row?.pending_cash || 0)));
  if (pending > 0 && !jailed(ch) && !safeHoused(ch)) {
    out.push(valued({
      id: 'syndicate:claim', kind: 'syndicate_claim', label: `Claim $${pending} syndicate street-tax tribute`,
      method: 'POST', path: '/v1/syndicate/claim', body: {}, executable: true,
      cost: {}, reward: { cash: { gross: pending, net: pending } }, risk: { level: 'none' },
    }, { cash: pending, confidence: 1, basis: 'Exact accrued street-tax rebate from qualified recruits.' }));
  }
  if (Number(roundsSummary.unclaimedCityIntelCount || 0) > 0 && !jailed(ch)) {
    out.push(valued({
      id: 'syndicate:city-intel', kind: 'empire_growth', label: 'Extract City 1.5 Intel (−8 Heat + Inside Tip)',
      method: 'POST', path: '/v1/syndicate/city-intel', body: {}, executable: true,
      cost: {}, reward: { heatCleared: 8, insideTipMinutes: 30 }, risk: { level: 'none' },
    }, { liability: 1200, respect: 2.5, confidence: 1,
      basis: 'Converts completed City 1.5 case or encounter intel into -8 Heat and a 30-minute Inside Tip crime boost.' }));
  }
  if (!jailed(ch) && !hospitalized(ch) && !safeHoused(ch)) {
    const b2bRows = (await db.query(
      `SELECT id, item_kind, qty, price FROM business_b2b_orders
        WHERE status='open' AND district=$1 AND buyer_account <> $2
        ORDER BY price DESC LIMIT 5`,
      [ch.loc, ch.account_id],
    )).rows;
    const ownedCargo = roundsSummary.cargo || {};
    for (const ord of b2bRows) {
      const qty = Number(ord.qty || 0);
      const canFill = ord.item_kind === 'stock_any'
        ? ['gin', 'cigars', 'watches', 'silk'].some((g) => Number(ownedCargo[g] || 0) >= qty)
        : Number(ownedCargo[ord.item_kind] || 0) >= qty;
      if (!canFill) continue;
      const net = Number(ord.price) - Math.ceil(Number(ord.price) * 0.03);
      out.push(valued({
        id: `b2b:fill:${ord.id}`, kind: 'empire_growth', label: `Fill B2B front supply order (+$${net})`,
        method: 'POST', path: `/v1/business/b2b/${ord.id}/fill`, body: {}, executable: true,
        cost: {}, reward: { cash: { gross: Number(ord.price), net } }, risk: { level: 'none' },
      }, { cash: net, confidence: 1, basis: 'Delivers held trunk cargo into an escrowed local B2B front supply order.' }));
      break;
    }
    if (Number(ch.energy) >= 8) {
      const esc = (await db.query(
        `SELECT cc.convoy_id, cc.escort_reward, cv.destination
           FROM convoy_contracts cc
           JOIN convoys cv ON cv.id = cc.convoy_id AND cv.status = 'transit'
          WHERE cv.origin = $1 AND cc.escort_reward > 0 AND cc.escort_id IS NULL AND cc.shipper_id <> $2
          ORDER BY cc.escort_reward DESC LIMIT 1`,
        [ch.loc, ch.id],
      )).rows[0];
      if (esc) {
        const net = Number(esc.escort_reward) - Math.ceil(Number(esc.escort_reward) * 0.02);
        out.push(valued({
          id: `convoy:escort:${esc.convoy_id}`, kind: 'empire_growth', label: `Ride escort on convoy to ${esc.destination} (+$${net})`,
          method: 'POST', path: `/v1/convoy/${esc.convoy_id}/escort`, body: {}, executable: true,
          cost: { energy: 8 }, reward: { cash: { gross: Number(esc.escort_reward), net } }, risk: { level: 'low' },
        }, { cash: net, respect: 1.5, confidence: 0.95, basis: 'Claims an escrowed outrider escort bounty on a departing convoy in your district.' }));
      }
    }
    const conc = (await db.query(
      `SELECT id, kind, winning_bid, holder_account FROM municipal_concessions
        WHERE district=$1 AND closes_at > now() AND settled_at IS NULL
        ORDER BY winning_bid ASC LIMIT 1`,
      [ch.loc],
    )).rows[0];
    const rsv = Number(policy?.cashReserve || POLICY.cashReserve);
    if (conc && conc.holder_account !== ch.account_id && levelOf(Number(ch.respect)) >= 15) {
      const minNext = Number(conc.winning_bid || 0) > 0 ? Math.ceil(Number(conc.winning_bid) * 1.1) : 25000;
      if (minNext <= 150000 && Number(ch.cash) - minNext >= rsv + 50000) {
        out.push(valued({
          id: `concession:bid:${conc.id}`, kind: 'empire_growth', label: `Bid $${minNext} on ${conc.kind.replace(/_/g, ' ')} charter`,
          method: 'POST', path: `/v1/concessions/${conc.id}/bid`, body: { amount: minNext }, executable: true,
          cost: { cash: minNext }, reward: { districtCharter: conc.kind }, risk: { level: 'low' },
        }, { cash: -Math.round(minNext * 0.15), respect: 4, confidence: 0.8,
          basis: 'Places a bounded surplus-cash bid on an open weekly district municipal concession charter.' }));
      }
    }
  }
  if (!jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && Number(ch.energy) >= 4) {
    const safeFront = Math.max(0, Math.floor(Number(roundsSummary.safeFrontPending || 0)));
    const safeTerr = Math.max(0, Math.floor(Number(roundsSummary.safeTerritoryPending || 0)));
    const hotCount = Number(roundsSummary.hotFrontCount || 0);
    const streams = [safeFront > 0, pending > 0, safeTerr > 0].filter(Boolean).length;
    if ((streams >= 2 || (safeFront > 0 && hotCount > 0)) && (safeFront + pending + safeTerr) >= 100) {
      const vig = Math.ceil((safeFront + pending) * 0.03);
      const netPersonal = Math.max(0, safeFront + pending - vig);
      out.push(valued({
        id: 'syndicate:rounds', kind: 'syndicate_rounds', label: 'Run the Rounds (safe fronts + tribute + turf)',
        method: 'POST', path: '/v1/syndicate/rounds', body: { safeOnly: true }, executable: true,
        cost: { energy: 4 }, reward: { cash: { net: netPersonal, vig }, treasury: safeTerr },
        risk: { level: 'low', skipsRaidHotFronts: true },
      }, { cash: netPersonal, treasury: safeTerr, liability: hotCount > 0 ? Math.round(safeFront * 0.25) : 50, confidence: 1,
        basis: 'Sweeps safe operating fronts, syndicate tribute, and safe family turf in one 4-energy turn while skipping raid-hot venues.' }));
    }
  }
  if (acct?.agent_flag && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch)) {
    const retainers = (await db.query(
      `SELECT id, employer_name, duty, district, reward
         FROM agent_retainers
        WHERE status = 'open' AND employer_account <> $1
        ORDER BY reward DESC, created_at ASC
        LIMIT 3`,
      [ch.account_id],
    )).rows;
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
        && Number(ch.cash) - CONSTANTS.TRAVEL_COST >= (policy?.cashReserve || 0)
        && reward > CONSTANTS.TRAVEL_COST * 2) {
        out.push(valued({
          id: `retainer:travel:${r.id}`, kind: 'retainer_travel',
          label: `Travel to ${r.district} for $${reward} agent retainer`,
          method: 'POST', path: `/v1/travel/${r.district}`, body: {}, executable: true,
          cost: { cash: CONSTANTS.TRAVEL_COST, energy: CONSTANTS.TRAVEL_ENERGY },
          reward: { unlocksRetainerCash: reward }, risk: { level: 'low' },
        }, { cash: Math.round((reward - CONSTANTS.TRAVEL_COST) * 0.5), confidence: 0.75, basis: 'Two-step travel toward escrowed agent retainer; refresh before fulfilling.' }));
      }
    }
    if (coolLeft(ch.heist_at) <= 0) {
      const activeHeist = (await db.query(
        `SELECT h.id, h.job, h.created_at, m.role, m.committed_until
           FROM crew_heist_members m
           JOIN crew_heists h ON h.id = m.heist_id
          WHERE m.character_id = $1 AND h.status = 'planning'
          LIMIT 1`,
        [ch.id],
      )).rows[0];
      if (activeHeist && Date.now() - new Date(activeHeist.created_at).getTime() <= HEIST_PLAN_TTL_MS) {
        if (!activeHeist.committed_until || new Date(activeHeist.committed_until).getTime() <= Date.now()) {
          out.push(valued({
            id: `heist:commit:${activeHeist.id}`, kind: 'heist_commit',
            label: `Commit ${activeHeist.role} role on Crew Heist`,
            method: 'POST', path: `/v1/heists/${activeHeist.id}/commit`, body: {}, executable: true,
            cost: {}, reward: { roleCommitted: activeHeist.role }, risk: { level: 'medium' },
          }, { respect: 6, confidence: 0.9, basis: 'Locks in your assigned Crew Heist seat so the leader can execute the score.' }));
        }
      } else if (!activeHeist && levelOf(Number(ch.respect)) >= 4) {
        const openHeists = (await db.query(
          `SELECT id, job, created_at
             FROM crew_heists
            WHERE status = 'planning' AND open_to_agents = true AND leader_character <> $1
            ORDER BY created_at DESC
            LIMIT 3`,
          [ch.id],
        )).rows;
        const lvl = levelOf(Number(ch.respect));
        const pulled = Number(acct?.heists_pulled || 0);
        for (const hRow of openHeists) {
          if (Date.now() - new Date(hRow.created_at).getTime() > HEIST_PLAN_TTL_MS) continue;
          const job = heistJobOf(hRow.job);
          if (!job || job.rateBps || lvl < job.lvl || (job.minPulled && pulled < job.minPulled)) continue;
          const taken = (await db.query('SELECT role FROM crew_heist_members WHERE heist_id = $1', [hRow.id])).rows.map((r) => r.role);
          if (taken.length >= job.crew) continue;
          const openRole = job.roles.find((r) => !taken.includes(r));
          if (!openRole) continue;
          const avgTakePerLvl = ((job.takePerLvl?.[0] || 0) + (job.takePerLvl?.[1] || 0)) / 2;
          const estShare = Math.max(500, Math.round((avgTakePerLvl * Math.max(job.lvl, lvl) * (job.base || 0.5)) / Math.max(2, job.crew)));
          out.push(valued({
            id: `heist:join:${hRow.id}:${openRole}`, kind: 'heist_join',
            label: `Join open Crew Heist (${job.name}) as ${openRole}`,
            method: 'POST', path: `/v1/heists/${hRow.id}/join`, body: { role: openRole }, executable: true,
            cost: {}, reward: { role: openRole, estimatedShare: estShare }, risk: { level: 'medium' },
          }, { cash: estShare, respect: 4, confidence: 0.65,
            basis: 'Fills an explicitly agent-invited Crew Heist seat at zero upfront stake.' }));
          break;
        }
      }
    }
  }
  if (policy?.archetype === 'syndicate_banker' && !jailed(ch) && !safeHoused(ch)) {
    const openLoanCount = Number((await db.query("SELECT COUNT(*) n FROM loans WHERE status='open'")).rows[0]?.n || 0);
    const myOpenLoans = Number((await db.query("SELECT COUNT(*) n FROM loans WHERE lender_character=$1 AND status='open'", [ch.id])).rows[0]?.n || 0);
    const loanAmt = LOAN.MIN;
    if (openLoanCount < 2 && myOpenLoans === 0 && Number(ch.cash) >= loanAmt + Number(policy.cashReserve || 1000) + 5000) {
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
    const excess = Math.floor(Number(ch.cash) - policy.cashReserve - 5000);
    if (excess >= 2500) {
      out.push(valued({
        id: 'bank:deposit', kind: 'bank_deposit', label: `Vault $${excess} excess pocket cash`,
        method: 'POST', path: '/v1/bank/deposit', body: { amount: excess }, executable: true,
        cost: {}, reward: { vaultedCash: excess }, risk: { level: 'low' },
      }, { liability: excess * 0.08, confidence: 0.9, basis: 'Syndicate Banker archetype vaults exposed pocket cash above reserve.' }));
    }
  }
  const reserve = Number(policy?.cashReserve || POLICY.cashReserve);
  const cashNow = Number(ch.cash || 0);
  if (!jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && cashNow >= reserve) {
    const mh = await manhuntBoard(db, ch.account_id);
    if (mh?.tailDetection && (mh.activeTails || []).length > 0) {
      const unEvaded = mh.activeTails.find((t) => !t.evaded);
      const unDecoyed = mh.activeTails.find((t) => !t.decoyArmed);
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
    const rico = await ricoBoard(db, ch.account_id);
    if (rico?.canClear && rico.exposure >= 50) {
      if (rico.hasClueLead) {
        out.push(valued({
          id: 'defense:rico:shred', kind: 'empire_growth', label: 'Shred clue lead to clear RICO exposure',
          method: 'POST', path: '/v1/syndicate/rico/clear', body: { mode: 'shred_clue' }, executable: true,
          cost: {}, reward: { exposureCleared: rico.exposure }, risk: { level: 'none' },
        }, { liability: rico.exposure * 250, confidence: 1,
          basis: 'Consumes held clue scroll at zero cash cost to clear elevated RICO sweep exposure.' }));
      } else if (cashNow - 25000 >= reserve + 5000) {
        out.push(valued({
          id: 'defense:rico:counsel', kind: 'empire_growth', label: 'Retain RICO defense counsel',
          method: 'POST', path: '/v1/syndicate/rico/clear', body: { mode: 'counsel_retainer' }, executable: true,
          cost: { cash: 25000 }, reward: { exposureCleared: rico.exposure }, risk: { level: 'none' },
        }, { cash: -25000, liability: Math.max(30000, rico.exposure * 550), confidence: 0.95,
          basis: 'Retains counsel to defuse high RICO exposure before end-of-season forfeiture.' }));
      }
    }
  }
  // Wave 7: PvE street race circuit for smuggler/wheel builds with a clean unreserved car
  if (
    policy?.archetype === 'quartermaster_smuggler'
    && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch)
    && levelOf(Number(ch.respect)) >= 3
    && coolLeft(ch.race_at) <= 0
    && cashNow - 2000 >= reserve + 5000
  ) {
    const raceCar = (await db.query(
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

function onboardingRewardActions(onboard) {
  // Social readiness is proof-deferred to the mounted claim route. A turn must never call an
  // external verifier (or advertise an unverified faucet) as if it were an executable payout.
  const ready = onboard.tasks.filter((task) => !task.social && task.ready && !task.claimed);
  const finalClaim = onboard.tasks.filter((task) => !task.claimed).length === 1;
  return ready.map((task) => {
    const capstone = finalClaim ? onboard.capstone : {};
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

function dailyRewardActions(daily, level) {
  const ready = daily.jobs.filter((job) => !job.claimed && !job.blocked && job.progress >= job.goal);
  const finalClaim = daily.jobs.filter((job) => !job.claimed).length === 1;
  return ready.map((job) => {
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

function careerRewardActions(career) {
  return career.tiers.flatMap((tier) => tier.open
    ? tier.tasks.filter((task) => task.ready && !task.claimed).map((task) => {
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

async function rewardActions(db, ch, acct, owned) {
  const h = { accountId: ch.account_id, acct, owned };
  const onboard = await onboardBoard(ch, h, db);
  const daily = await getDaily(db, ch.id);
  const career = await careerBoard(ch, db, h);
  return [
    ...onboardingRewardActions(onboard),
    ...dailyRewardActions(daily, levelOf(Number(ch.respect))),
    ...careerRewardActions(career),
  ];
}

export async function agentTurn(db, ch, acct, owned, { onlineAccounts = [] } = {}) {
  const sheet = view(ch, acct, owned);
  const activePolicy = policyOf(acct);
  // GET Agent Turn may receive a pool, but locked action authorization receives one transaction
  // client. Keep the shared implementation valid for the stricter context: one loader at a time on
  // the same authoritative snapshot, with no out-of-band pool connections.
  const opportunities = await opportunityBoard(db, ch, owned);
  const convoyBoardState = await convoyBoard(db, ch.id);
  const loanBoardState = await loanBoard(db, ch);
  const crewBoardState = await crewBoard(ch, db);
  const rewards = await rewardActions(db, ch, acct, owned);
  const exploration = await exploreBoard(db, ch, acct, owned, { onlineAccounts });
  const tactics = await tacticalBridgesOf(db, ch, owned);
  const crime = crimePlan(ch, owned);
  const businessState = await businessActions(db, ch, activePolicy);
  const territoryState = await territoryActions(db, ch, owned);
  const passive = [...businessState.actions, ...territoryState.actions];
  const depot = await depotState(db, ch, { acct, owned });
  const commitments = await deliveryBoard(db, ch);
  const arbitrage = arbitragePlans(ch, sheet, owned, opportunities.niches.arbitrage, activePolicy);
  const restock = restockCandidates(ch, sheet, owned, opportunities.opportunities, activePolicy, opportunities.goodsLiquidity);
  const activeDeliveries = commitments.filter((c) => c.supplierId === ch.id && c.status === 'accepted');
  const storefronts = depotPilotEnabled() && activeDeliveries.length ? (await db.query(
    "SELECT d.id,d.owner_character,d.district,d.stock,d.sale_price FROM business_depots d JOIN characters c ON c.id=d.owner_character WHERE d.status='open' AND c.alive AND d.stock>0 AND d.district=$1 AND d.owner_character<>$2 ORDER BY d.id LIMIT 100", [ch.loc, ch.id])).rows
    .map((r) => ({ id: r.id, ownerCharacterId: r.owner_character, district: r.district,
      good: DEPOT.good, stock: Number(r.stock), unitPrice: Number(r.sale_price) })) : [];
  if (deliveryIntakeEnabled()) for (const candidate of restock) {
    const order = opportunities.opportunities.find((o) => o.listingId === candidate.plan.listingId);
    if (!order?.depotId || activeDeliveries.length >= DELIVERY.maxActive
        || activeDeliveries.reduce((n, c) => n + c.remaining, 0) + candidate.plan.quantity > DELIVERY.maxUnits
        || new Date(order.expiresAt).getTime() - Date.now() < 3700000) continue;
    const budget = candidate.plan.acquisitionCash + candidate.plan.travelCash;
    if (budget < 1 || budget > DELIVERY.maxSpend) continue;
    candidate.action = { ...candidate.action, kind: 'delivery_accept', label: 'Accept a funded supplier delivery',
      path: `/v1/market/${order.listingId}/accept-delivery`,
      body: { orderId: order.listingId, qty: candidate.plan.quantity, unitPrice: order.unitPrice,
        maxProcurementCash: budget, deadlineSeconds: 3600 }, cost: {},
      risk: { level: 'medium', orderReservedAfterAcceptance: true, deathMayTerminate: true } };
    candidate.plan.status = 'accept_delivery';
    candidate.plan.route.unshift({ kind: 'accept', path: candidate.action.path, quantity: candidate.plan.quantity });
  }
  const deliveryActions = [];
  const deliveryPlans = [];
  for (const contract of activeDeliveries) {
    if (jailed(ch) || safeHoused(ch)) continue;
    const continuation = planCommittedCargo(ch, owned, contract, POLICY);
    if (continuation) {
      if (continuation.blockedReason) continue;
      const traveling = continuation.kind === 'delivery_travel';
      const status = traveling ? 'travel_to_deliver' : 'deliver';
      const path = traveling ? `/v1/travel/${contract.district}` : `/v1/deliveries/${contract.id}/deliver`;
      const action = valued({ id: `delivery:${contract.id}:${status}`, planId: `delivery:${contract.id}`, kind: continuation.kind,
        label: traveling ? 'Travel to fulfill committed delivery' : 'Deliver reserved goods', method: 'POST', path,
        body: continuation.body, executable: true,
        cost: traveling ? { cash: continuation.travelCash, energy: CONSTANTS.TRAVEL_ENERGY } : { goods: { [contract.good]: continuation.quantity } },
        reward: traveling ? { planCash: continuation.incrementalCash } : { cash: { gross: continuation.gross, net: continuation.net } },
        risk: { level: traveling ? 'medium' : 'low', orderReserved: true, deathMayTerminate: true } },
      { cash: continuation.incrementalCash, inventory: -continuation.quantity * goodPriceOf(contract.good, ch.loc), basis: continuation.basis });
      if (!traveling || Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY) deliveryActions.push(action);
      deliveryPlans.push({ id: action.planId, kind: 'delivery', commitmentId: contract.id, deadline: contract.deadline,
        label: 'Settle committed delivery', quantity: continuation.quantity, status, nextActionId: action.id,
        refreshAfterStep: true, score: action.score, ev: action.ev,
        route: [...(traveling ? [{ kind: 'travel', district: contract.district }] : []),
          { kind: 'deliver', path: `/v1/deliveries/${contract.id}/deliver`, quantity: continuation.quantity }] });
      continue;
    }
    const available = contract.maxProcurementCash - contract.spent;
    const choices = restockCandidates({ ...ch, cash: Math.min(Number(ch.cash), available + POLICY.cashReserve) }, sheet, owned,
      [{ type: 'order', listingId: contract.orderId, posterId: contract.buyerId, good: contract.good,
        wanted: contract.remaining, unitPrice: contract.unitPrice, district: contract.district, expiresAt: contract.deadline }], POLICY, opportunities.goodsLiquidity);
    const choice = choices[0];
    const travelCash = ch.loc === contract.district ? 0 : CONSTANTS.TRAVEL_COST;
    const quote = chooseStorefrontPurchase({
      businesses: storefronts.filter((b) => b.id !== contract.depotId && b.ownerCharacterId !== contract.buyerId),
      characterId: ch.id, district: ch.loc, good: contract.good, maxQuantity: contract.remaining,
      cargoSpace: Math.max(0, Number(sheet.cargoCap) - Object.values(owned.cargo || {}).reduce((n, qty) => n + Number(qty), 0)),
      cash: Number(ch.cash), reserveCash: POLICY.cashReserve + travelCash,
      maxSpend: Math.max(0, available - travelCash), maxUnitPrice: Math.floor(contract.unitPrice * (10000 - contract.takeBps) / 10000),
    });
    const done = contract.quantity - contract.remaining;
    const net = quote ? quote.quantity * contract.unitPrice
      - (Math.ceil((done + quote.quantity) * contract.unitPrice * contract.takeBps / 10000)
        - Math.ceil(done * contract.unitPrice * contract.takeBps / 10000)) : 0;
    const profit = quote ? net - quote.totalCash - travelCash : 0;
    if (quote && profit > 0 && (!choice || profit >= choice.estimate.cash)) {
      const path = `/v1/deliveries/${contract.id}/depot/${quote.depotId}/buy`;
      const action = valued({ id: `delivery:${contract.id}:depot:${quote.depotId}:buy`, planId: `delivery:${contract.id}`,
        kind: 'delivery_depot_buy', label: 'Source committed goods from a player storefront', method: 'POST', path,
        body: { commitmentId: contract.id, depotId: quote.depotId, qty: quote.quantity, maxUnitPrice: quote.unitPrice }, executable: true,
        cost: { cash: quote.totalCash }, reward: { planCash: profit },
        risk: { level: 'medium', orderReserved: true, pricesMayChange: true, deathMayTerminate: true } },
      { cash: profit, confidence: 0.7, basis: 'Committed payout after cumulative market take, current storefront acquisition and required travel; execution rechecks stock and owner.' });
      deliveryActions.push(action);
      deliveryPlans.push({ id: action.planId, kind: 'delivery', commitmentId: contract.id, deadline: contract.deadline,
        label: 'Source committed delivery from a storefront', quantity: quote.quantity, status: 'buy', nextActionId: action.id,
        acquisitionCash: quote.totalCash, travelCash, netOrderCash: net, refreshAfterStep: true, score: action.score, ev: action.ev,
        route: [{ kind: 'buy', path, quantity: quote.quantity }, ...(travelCash ? [{ kind: 'travel', district: contract.district }] : []),
          { kind: 'deliver', path: `/v1/deliveries/${contract.id}/deliver`, quantity: quote.quantity }] });
      continue;
    }
    if (!choice) continue;
    const action = valued({ ...choice.action, id: `delivery:${contract.id}:${choice.plan.status}`, planId: `delivery:${contract.id}`,
      kind: choice.action.kind === 'restock_buy' ? 'delivery_buy' : 'delivery_travel',
      body: { ...choice.action.body, commitmentId: contract.id,
        ...(choice.action.kind === 'restock_travel' ? { district: choice.action.path.split('/').at(-1) } : {}) },
      risk: { level: 'medium', orderReserved: true, deathMayTerminate: true } }, choice.estimate);
    deliveryActions.push(action);
    deliveryPlans.push({ ...choice.plan, id: action.planId, kind: 'delivery', commitmentId: contract.id,
      deadline: contract.deadline, nextActionId: action.id, ...valuation(choice.estimate),
      route: choice.plan.route.map((step) => step.kind === 'fill'
        ? { kind: 'deliver', path: `/v1/deliveries/${contract.id}/deliver`, quantity: step.quantity } : step) });
  }
  const kitchen = kitchenPlans(ch, sheet, owned, activePolicy);
  const convoy = convoyPlans(ch, sheet, owned, convoyBoardState);
  const loans = loanPlans(ch, loanBoardState);
  const organization = organizationPlans(crewBoardState, ch, activePolicy);
  const syndicate = await syndicateActions(db, ch, activePolicy, acct, {
    safeFrontPending: businessState.safeFrontPending,
    hotFrontCount: businessState.hotFrontCount,
    safeTerritoryPending: territoryState.safeTerritoryPending,
    unclaimedCityIntelCount: tactics?.unclaimedCityIntelCount || 0,
    cargo: owned?.cargo || {},
  });
  const progression = await progressionActions(db, ch, owned, activePolicy, acct, sheet);
  const actions = rankActions([...rewards, ...syndicate, ...passive, ...progression, ...marketActions(ch, owned, opportunities.opportunities),
    ...arbitrage.actions,
    ...restock
      .filter((c) => c.action.kind !== 'restock_travel' || Number(ch.energy) >= CONSTANTS.TRAVEL_ENERGY)
      .map((c) => valued(c.action, c.estimate)),
    ...deliveryActions, ...depotActions(ch, depot, activePolicy), ...kitchen.actions, ...convoy.actions, ...loans.actions,
    ...organization.actions, crime]
    .filter((action) => action?.executable));
  const blockedActions = [...kitchen.blockedActions, ...convoy.blockedActions, ...loans.blockedActions,
    ...organization.blockedActions, crime]
    .filter((action) => action && !action.executable);
  const heistReadyAt = ch.heist_at ? new Date(ch.heist_at).getTime() + CONSTANTS.HEIST_CD_MS : null;
  const futureClocks = [ch.jail_until, ch.hosp_until, ch.shoot_cd_until, ch.train_at, ch.mission_at, ch.street_action_at, heistReadyAt]
    .filter((v) => v && new Date(v).getTime() > Date.now())
    .map((v) => new Date(v).getTime());
  const blockedClocks = blockedActions.flatMap((action) => action.blockedBy || [])
    .map((blocker) => blocker.availableAt && new Date(blocker.availableAt).getTime())
    .filter((value) => Number.isFinite(value) && value > Date.now());
  const turn = {
    observedAt: new Date().toISOString(),
    state: {
      identity: { id: ch.id, name: ch.name, level: sheet.level, generation: Number(ch.generation), district: ch.loc },
      resources: { cash: sheet.cash, bank: sheet.bank, energy: sheet.energy, nerve: sheet.nerve,
        health: sheet.health, heat: sheet.heat, omr: sheet.omr },
      status: { jailedUntil: ch.jail_until || null, hospitalizedUntil: ch.hosp_until || null,
        wantedUntil: ch.wanted_until || null, indictedAt: ch.indicted_at || null },
    },
    extraction: extractionState(acct),
    depot,
    deliveries: commitments,
    coach: sheet.coach,
    coachPlan: sheet.coachPlan,
    policy: activePolicy,
    ranking: RANKING,
    recommendedActionId: (depot?.operatingPolicy?.enabled && depot.operatingPolicy.businessPriority
      ? actions.find((a) => ['depot_restock', 'depot_receive', 'depot_travel'].includes(a.kind))?.id : null) || actions[0]?.id || null,
    recommendationSource: depot?.operatingPolicy?.enabled && depot.operatingPolicy.businessPriority
      && actions.some((a) => ['depot_restock', 'depot_receive', 'depot_travel'].includes(a.kind)) ? 'owner_policy' : 'cash_equivalent',
    actions,
    blockedActions,
    plans: rankPlans([...arbitrage.plans, ...restock.map((c) => ({ ...c.plan, ...valuation(c.estimate) })), ...deliveryPlans, ...kitchen.plans, ...convoy.plans, ...loans.plans,
      ...organization.plans]),
    nextWakeAt: actions.length || !(futureClocks.length || blockedClocks.length)
      ? null : new Date(Math.min(...futureClocks, ...blockedClocks)).toISOString(),
    opportunities,
    exploration,
    tactics,
  };
  // A turn is authority, not just advice. Fingerprint only the state and descriptors that govern
  // execution: wall-clock presentation fields (observedAt, dueSeconds, wake estimates) must not make
  // an otherwise-current turn expire between GET and POST, while any resource, status, extraction,
  // location, action-set, action-body, or action-cost change must invalidate it. The POST endpoint
  // recomputes this under the character lock before executing, so two callers cannot spend one turn.
  const authority = {
    state: turn.state,
    extraction: turn.extraction,
    actions: turn.actions.map(({ id, kind, method, path, body, cost }) =>
      ({ id, kind, method, path, body, cost })),
  };
  turn.turnId = `turn_${crypto.createHash('sha256').update(JSON.stringify(authority)).digest('hex')}`;
  const memory = await withItemRead(db, client => selectAgentOperatingMemory(client, ch.account_id, ch.id, turn));
  const adopted = memory.source === 'verified_past_business_preference'
    && turn.actions.some(action => action.id === memory.recommendedActionId && action.executable === true);
  turn.memoryPreference = { ...memory, automaticAdoption: adopted };
  if (adopted) { turn.recommendedActionId = memory.recommendedActionId; turn.recommendationSource = 'verified_operating_memory'; }
  return turn;
}
