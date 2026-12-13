import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE HOUSE AGENT SYNDICATE — four durable, labeled autonomous agents (`agent_flag = true`)
import crypto from 'node:crypto';
import * as G from './game.ts';
import * as E from './economy.ts';
import * as K from './kitchen.ts';
import * as W from './growth.ts';
import * as Boxing from './boxing.ts';
import * as Business from './business.ts';
import * as Career from './career.ts';
import * as Casino from './casino.ts';
import * as Convoy from './convoy.ts';
import * as Crew from './crew.ts';
import * as Heists from './heists.ts';
import * as Law from './law.ts';
import * as Loans from './loans.ts';
import * as Market from './market.ts';
import * as Port from './port.ts';
import * as Races from './races.ts';
import * as Ring from './ring.ts';
import * as S from './social/defense.ts';
import { rescue } from './social/combat.ts';
import * as Skills from './skills.ts';
import * as Speakeasy from './speakeasy.ts';
import * as Stable from './stable.ts';
import * as Syndicate from './syndicate.ts';
import * as Territory from './territory.ts';
import { agentTurn } from './agentturn.ts';
import { crimeChallenge, crimeRequiresMinigame, verifyCrimeMinigame } from './crime-minigame.ts';
import { residentBetMainEvent, spawnResident } from './population.ts';
import { BOXING, CASINO, DISTRICTS, LOAN, POPULATION, RACES, SPEAKEASY, STABLE, carVal, dayOf, seasonIdxOf, hospitalized, jailed, levelOf, loanOwed, safeHoused, witproActive } from './rules.ts';

export const HOUSE_ROSTER = Object.freeze([
  { subject: 'house_agent:conti', name: 'Calculator Conti', policy: 'syndicate_banker', loc: 'neon' },
  { subject: 'house_agent:bellini', name: 'Axle Bellini', policy: 'quartermaster_smuggler', loc: 'docks' },
  { subject: 'house_agent:moretti', name: 'Whisper Moretti', policy: 'capo_recruiter', loc: 'cathedral' },
  { subject: 'house_agent:gallo', name: 'Clockwork Gallo', policy: 'conservative_earner', loc: 'foundry' },
]);

const SKIP_KINDS = new Set([
  'depot_restock', 'depot_receive', 'depot_travel',
  'delivery_accept', 'delivery_buy', 'delivery_depot_buy', 'delivery_travel', 'delivery_deliver',
]);

function houseActionLockHooks(actionId: string) {
  const crewHooks = Crew.agentActionLockHooks(actionId);
  if (crewHooks) return crewHooks;
  const b2bFillMatch = /^b2b:fill:([^:]+)$/.exec(actionId);
  if (b2bFillMatch) {
    return {
      beforeCharacterLock: async (client: PoolClientLike, accountId: DomainValue) => {
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
        const ordRow = (await client.query('SELECT buyer_account FROM business_b2b_orders WHERE id=$1', [b2bFillMatch[1]])).rows[0];
        const buyerRow = ordRow?.buyer_account
          ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [ordRow.buyer_account])).rows[0]
          : null;
        const ids = [...new Set([meRow?.id, buyerRow?.id].filter(Boolean))].sort();
        for (const cid of ids) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
      },
    };
  }
  const retainerFillMatch = /^retainer:fulfill:([^:]+)$/.exec(actionId);
  if (retainerFillMatch) {
    return {
      beforeCharacterLock: async (client: PoolClientLike, accountId: DomainValue) => {
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
        const retRow = (await client.query('SELECT employer_account FROM agent_retainers WHERE id=$1', [retainerFillMatch[1]])).rows[0];
        const empRow = retRow?.employer_account
          ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [retRow.employer_account])).rows[0]
          : null;
        const ids = [...new Set([meRow?.id, empRow?.id].filter(Boolean))].sort();
        for (const cid of ids) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
      },
    };
  }
  if (actionId === 'bank:deposit') {
    return {
      beforeCharacterLock: async (client: PoolClientLike, accountId: DomainValue) => {
        const me = (await client.query('SELECT id, welsher_debt, welsher_lender FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
        if (!me || !(Number(me.welsher_debt || 0) > 0) || !me.welsher_lender || me.welsher_lender === me.id) return null;
        for (const cid of [String(me.id), String(me.welsher_lender)].sort()) {
          await client.query('SELECT id FROM characters WHERE id=$1 AND alive FOR UPDATE', [cid]);
        }
        return null;
      },
    };
  }
  return null;
}

function requiresCounterpartyLock(action: DomainValue) {
  const id = String(action?.id || '');
  if (id.startsWith('organization:crew:')) return true;
  if (/^b2b:fill:([^:]+)$/.test(id)) return true;
  if (/^retainer:fulfill:([^:]+)$/.test(id)) return true;
  if (id === 'bank:deposit') return true;
  if (action?.kind === 'ally_rescue' || /^rescue:([^:]+)$/.test(id)) return true;
  if (action?.kind === 'loan_repay' && action?.path !== '/v1/loans/house/repay') return true;
  return false;
}

async function executeHouseAction(action: DomainValue, ch: CharacterRecord, client: PoolClientLike, h: ActionContext, policy: DomainValue) {
  const tail = (prefix: DomainValue) => action.path.startsWith(prefix) ? action.path.slice(prefix.length) : '';
  switch (action.kind) {
    case 'crime': {
      const crimeId = tail('/v1/crimes/');
      const approach = action.body?.approach || 'standard';
      let minigameResult = null;
      if (crimeRequiresMinigame(crimeId)) {
        const { minigame } = crimeChallenge(ch, crimeId, approach);
        const forgiveMistake = await Syndicate.crimeLockForgiveCount(client, ch.account_id, ch.id);
        minigameResult = verifyCrimeMinigame(ch, crimeId, approach, {
          token: minigame.token,
          moves: minigame.rounds.flat(),
        }, { forgiveMistake, isAgent: !!h.acct?.agent_flag });
      }
      return G.doCrime(ch, crimeId, client, h, approach, undefined, minigameResult);
    }
    case 'onboard_claim':
      return W.claimOnboard(ch, tail('/v1/onboard/').replace(/\/claim$/, ''), client, h);
    case 'daily_claim':
      return W.claimDaily(ch, tail('/v1/daily/').replace(/\/claim$/, ''), client, h);
    case 'career_claim':
      return Career.claimCareer(ch, tail('/v1/career/'), client, h);
    case 'gym_train':
      return G.train(ch, tail('/v1/train/'), client, h);
    case 'hospital_heal':
      return G.heal(ch, client, h);
    case 'arbitrage_travel':
    case 'restock_travel':
    case 'retainer_travel':
    case 'flashpoint_travel':
    case 'convoy_travel':
      return G.travel(ch, tail('/v1/travel/'), client, h);
    case 'arbitrage_buy':
    case 'restock_buy':
      return E.buyGood(ch, action.body?.goodId, action.body?.qty, client, h);
    case 'arbitrage_sell':
      return E.sellGood(ch, action.body?.goodId, action.body?.qty, client, h);
    case 'market_fill':
      return Market.fillOrder(ch, tail('/v1/market/').replace(/\/fill$/, ''), action.body?.qty, client, h);
    case 'shop_buy_asset':
      return E.buyAsset(ch, tail('/v1/assets/').replace(/\/buy$/, ''), client, h);
    case 'shop_buy_gun':
      return E.buyGun(ch, tail('/v1/armory/gun/').replace(/\/buy$/, ''), client, h);
    case 'shop_buy_ammo':
      return E.buyAmmo(ch, client, h);
    case 'garage_getaway':
      return E.stageGetawayCar(ch, tail('/v1/garage/').replace(/\/getaway$/, ''), client, h);
    case 'garage_manage': {
      if (action.path === '/v1/garage/boost') return E.boostCar(ch, client, h);
      if (action.path.endsWith('/melt')) return E.meltCar(ch, tail('/v1/garage/').replace(/\/melt$/, ''), client, h);
      if (action.path.endsWith('/fence')) return E.fenceCar(ch, tail('/v1/garage/').replace(/\/fence$/, ''), client, h);
      if (action.path.endsWith('/repair')) return E.repairCar(ch, tail('/v1/garage/').replace(/\/repair$/, ''), client, h);
      return null;
    }
    case 'empire_growth': {
      if (action.path === '/v1/kitchen/lab/upgrade') return K.upgradeLab(ch, client, h);
      if (action.path.startsWith('/v1/kitchen/makings/')) return K.buyMakings(ch, tail('/v1/kitchen/makings/'), action.body?.qty, client, h);
      if (action.path.startsWith('/v1/rackets/') && action.path.endsWith('/buy'))
        return E.buyRacket(ch, tail('/v1/rackets/').replace(/\/buy$/, ''), client, h);
      if (action.path.startsWith('/v1/rackets/') && action.path.endsWith('/upgrade'))
        return E.upgradeRacket(ch, tail('/v1/rackets/').replace(/\/upgrade$/, ''), client, h);
      if (action.path === '/v1/convoy')
        return Convoy.openConvoy(ch, action.body?.to, action.body?.goodId, action.body?.qty, client, h);
      if (action.path === '/v1/convoy/load')
        return Convoy.loadConvoy(ch, action.body?.goodId, action.body?.qty, client, h);
      if (action.path === '/v1/path') return W.choosePath(ch, action.body?.path, client, h);
      if (action.path.startsWith('/v1/skills/')) return Skills.learnSkill(ch, tail('/v1/skills/'), client, h);
      if (action.path.startsWith('/v1/missions/')) return W.doMission(ch, tail('/v1/missions/'), client, h);
      if (action.path === '/v1/streets/manhunt/evade') return Syndicate.evadeManhunt(ch, client, h);
      if (action.path === '/v1/streets/manhunt/decoy') return Syndicate.armManhuntDecoy(ch, client, h);
      if (action.path === '/v1/syndicate/rico/clear') return Syndicate.clearRicoExposure(ch, action.body?.mode, client, h);
      if (action.path === '/v1/safehouse') return S.enterSafehouse(ch, client, h);
      if (action.path === '/v1/heist') return W.heist(ch, client, h);
      if (action.path === '/v1/territory/upkeep') return Territory.payTerritoryUpkeep(ch, client, h);
      if (action.path.startsWith('/v1/armory/gun/') && action.path.endsWith('/equip'))
        return E.equipGun(ch, tail('/v1/armory/gun/').replace(/\/equip$/, ''), client, h);
      if (action.path.startsWith('/v1/armory/vest/'))
        return E.buyVest(ch, tail('/v1/armory/vest/'), client, h);
      if (action.path === '/v1/law/bribe') return Law.bribe(ch, client, h);
      if (action.path === '/v1/law/retainer') return Law.retainer(ch, client, h);
      if (action.path === '/v1/law/plea') return Law.plea(ch, client, h);
      if (action.path.startsWith('/v1/port/boat/'))
        return Port.buyBoat(ch, tail('/v1/port/boat/'), client, h);
      if (action.path.startsWith('/v1/port/run/'))
        return Port.launchRun(ch, tail('/v1/port/run/'), action.body?.route, !!action.body?.escort, client, h);
      if (action.path.startsWith('/v1/port/collect/'))
        return Port.collectRun(ch, tail('/v1/port/collect/'), action.body?.precursors ? { precursors: true } : !!action.body?.warehouse, client, h);
      if (action.path === '/v1/port/fence') return Port.fenceContraband(ch, client, h);
      if (action.path === '/v1/syndicate/will') return Syndicate.setUnderworldWill(ch, action.body?.kind, client, h);
      if (action.path === '/v1/syndicate/city-intel') return Syndicate.claimCityIntelAdvantage(ch, {}, client, h);
      if (action.path.startsWith('/v1/business/b2b/') && action.path.endsWith('/fill'))
        return Business.fillB2bOrder(ch, tail('/v1/business/b2b/').replace(/\/fill$/, ''), client, h);
      if (action.path.startsWith('/v1/convoy/') && action.path.endsWith('/escort'))
        return Convoy.claimConvoyEscort(ch, tail('/v1/convoy/').replace(/\/escort$/, ''), client, h);
      if (action.path === '/v1/concessions/claim-refund')
        return Syndicate.claimConcessionRefund(ch, client, h);
      if (action.path.startsWith('/v1/concessions/') && action.path.endsWith('/bid'))
        return Syndicate.bidConcession(ch, tail('/v1/concessions/').replace(/\/bid$/, ''), action.body?.amount, client, h);
      if (action.path === '/v1/races/npc')
        return Races.raceNpc(ch, action.body?.car, action.body?.tier, !!action.body?.nos, client, h);
      return null;
    }
    case 'kitchen_collect':
      return K.collect(ch, client, h);
    case 'kitchen_cook':
      return K.cook(ch, action.body?.drugId, action.body?.qty, client, h);
    case 'kitchen_deal':
      return K.deal(ch, action.body?.drugId, action.body?.qty, client, h);
    case 'convoy_depart':
      return Convoy.departConvoy(ch, action.body?.guards, !!action.body?.insure, client, h);
    case 'convoy_collect':
      return Convoy.collectConvoy(ch, tail('/v1/convoy/').replace(/\/collect$/, ''), client, h);
    case 'heist_join':
      return Heists.joinHeist(ch, tail('/v1/heists/').replace(/\/join$/, ''), action.body?.role, client, h);
    case 'heist_commit':
      return Heists.commitHeistRole(ch, tail('/v1/heists/').replace(/\/commit$/, ''), client, h);
    case 'loan_offer':
      return Loans.offerLoan(ch, action.body || {}, client, h);
    case 'loan_repay':
      if (action.path === '/v1/loans/house/repay') return Loans.repayHouseLoan(ch, client, h);
      return null;
    case 'business_buy':
      return Business.buyBusiness(ch, tail('/v1/business/').replace(/\/buy$/, ''), client, h);
    case 'business_upkeep':
      return Business.payBusinessUpkeep(ch, client, h, { maxCash: action.cost?.cash || 0, minimumReserve: policy?.cashReserve || 1000 });
    case 'business_upgrade':
      return Business.upgradeBusiness(ch, tail('/v1/business/').replace(/\/upgrade$/, ''), client, h);
    case 'business_collect':
      return Business.collectBusiness(ch, client, h);
    case 'territory_collect':
      return Territory.collectTerritory(ch, client, h);
    case 'syndicate_claim':
      return Syndicate.claimSyndicateTribute(ch, client, h);
    case 'syndicate_rounds':
      return Syndicate.runSyndicateRounds(ch, client, h, action.body || { safeOnly: true });
    case 'retainer_fulfill':
      return Syndicate.fulfillAgentRetainer(ch, tail('/v1/syndicate/retainers/').replace(/\/fulfill$/, ''), client, h);
    case 'flashpoint_claim':
      return Syndicate.takeFlashpointSurge(ch, client, h);
    case 'cellblock_work':
      return Syndicate.workCellblockAngle(ch, client, h);
    case 'bank_deposit':
      return G.bank(ch, 'deposit', action.body?.amount, client, h);
    case 'crew_create':
      return Crew.createCrew(ch, action.body?.name, client, h);
    case 'crew_recruiting':
      return Crew.setRecruiting(ch, action.body?.on, client, h);
    case 'crew_accept':
      return Crew.acceptRequest(ch, tail('/v1/crew/request/').replace(/\/accept$/, ''), client, h);
    default:
      return null;
  }
}

async function seedUnderworldContractIfEmpty(pool: DbPool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const liveCount = Number((await client.query(
      'SELECT COUNT(*) n FROM bounties WHERE expires_at IS NULL OR expires_at > now()',
    )).rows[0]?.n || 0);
    if (liveCount > 0) { await client.query('COMMIT'); return false; }
    const mark = (await client.query(
      `SELECT id FROM characters
        WHERE is_npc AND alive
          AND (jail_until IS NULL OR jail_until < now())
          AND (hosp_until IS NULL OR hosp_until < now())
          AND (safe_until IS NULL OR safe_until < now())
        ORDER BY respect DESC, id LIMIT 1`,
    )).rows[0];
    if (!mark) { await client.query('COMMIT'); return false; }
    const existing = (await client.query(
      "SELECT 1 FROM bounties WHERE target_character=$1 AND kind='hospitalize' FOR UPDATE",
      [mark.id],
    )).rows[0];
    if (existing) { await client.query('COMMIT'); return false; }
    const bounty = 7500;
    const poolRow = (await client.query('SELECT pool FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
    if (!poolRow || Number(poolRow.pool) < bounty + 2500) { await client.query('COMMIT'); return false; }
    const exp = new Date(Date.now() + LOAN.WANTED_MS);
    await client.query(
      "INSERT INTO bounties (target_character, kind, amount, posted_by, reason, expires_at) VALUES ($1,'hospitalize',$2,'HOUSE',$3,$4)",
      [mark.id, bounty, 'Underworld rough-up order — unsettled protection tab', exp],
    );
    await client.query(
      "INSERT INTO bounty_contributors (target_character, kind, contributor, amount) VALUES ($1,'hospitalize','HOUSE',$2)",
      [mark.id, bounty],
    );
    await client.query('UPDATE street_tax SET pool = pool - $1 WHERE id=1', [bounty]);
    await G.ledger(client, { currency: 'cash', amount: -bounty, reason: 'bounty:wanted', counterparty: mark.id });
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    return false;
  } finally {
    client.release();
  }
}

async function ensureOneHouseAgent(pool: DbPool, spec: DomainValue) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let acctRow = (await client.query(
      'SELECT id FROM accounts WHERE auth_provider=$1 AND auth_subject=$2',
      ['agent', spec.subject],
    )).rows[0];
    if (!acctRow) {
      const accountId = crypto.randomUUID();
      await client.query(
        'INSERT INTO accounts (id, auth_provider, auth_subject) VALUES ($1,$2,$3)',
        [accountId, 'agent', spec.subject],
      );
      await client.query(
        `INSERT INTO account_persistent
           (account_id, agent_flag, npc_flag, builder_name, agent_framework, agent_policy)
         VALUES ($1, true, false, $2, $3, $4)`,
        [accountId, 'Omerta House Syndicate', 'agentTurn-v4', spec.policy],
      );
      await Syndicate.ensureRefCode(client, accountId);
      acctRow = { id: accountId };
    } else {
      await client.query(
        `UPDATE account_persistent
            SET agent_flag = true,
                builder_name = COALESCE(builder_name, $2),
                agent_framework = COALESCE(agent_framework, $3),
                agent_policy = COALESCE(agent_policy, $4)
          WHERE account_id = $1`,
        [acctRow.id, 'Omerta House Syndicate', 'agentTurn-v4', spec.policy],
      );
      await Syndicate.ensureRefCode(client, acctRow.id);
    }
    const living = (await client.query(
      'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [acctRow.id],
    )).rows[0];
    if (!living) {
      let chosenName = spec.name;
      const clash = (await client.query('SELECT 1 FROM characters WHERE name=$1 AND alive LIMIT 1', [chosenName])).rows.length;
      if (clash) chosenName = `${spec.name.slice(0, 19)} ${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const loc = DISTRICTS.some((d: DomainValue) => d.id === spec.loc) ? spec.loc : DISTRICTS[0].id;
      await client.query(
        `INSERT INTO characters
           (id, account_id, name, is_npc, season, cash, bank, cb, ammo, muscle, cunning, speed, loc, health, energy, nerve)
         VALUES ($1,$2,$3,false,$4,500,0,0,25,5,5,5,$5,100,50,10)`,
        [crypto.randomUUID(), acctRow.id, chosenName, seasonIdxOf(), loc],
      );
    }
    await client.query('COMMIT');
    return acctRow.id;
  } catch (err: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function runHouseAgentMarketDemand(pool: DbPool, accountIds: DomainValue[]) {
  let filled = 0;
  for (const accountId of accountIds) {
    const chRow = (await pool.query(
      'SELECT c.id, c.cash, c.respect, c.loc, a.agent_policy FROM characters c JOIN account_persistent a ON a.account_id=c.account_id WHERE c.account_id=$1 AND c.alive',
      [accountId],
    )).rows[0];
    if (!chRow) continue;
    const cash = Number(chRow.cash || 0);
    // 0. Ring Poker action — if seated at a live hand and holding the action, check/call/fold promptly
    const ringSeat = (await pool.query(
      `SELECT s.table_id, s.seat, s.stack, s.in_hand, s.bet_street,
              t.street, t.acting_seat, t.current_bet, t.bb
         FROM poker_ring_seats s
         JOIN poker_tables t ON t.id = s.table_id
        WHERE s.character_id = $1
        LIMIT 1`,
      [chRow.id],
    )).rows[0];
    if (ringSeat) {
      if (ringSeat.street && ringSeat.in_hand && Number(ringSeat.acting_seat) === Number(ringSeat.seat)) {
        const toCall = Math.max(0, Number(ringSeat.current_bet) - Number(ringSeat.bet_street));
        const bb = Math.max(1, Number(ringSeat.bb || 100));
        const pokerAction = toCall === 0
          ? 'check'
          : (toCall <= bb * 4 && Number(ringSeat.stack) >= toCall ? 'call' : 'fold');
        const acted = await G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Ring.actAt(ch, ringSeat.table_id, { action: pokerAction }, client, h)).catch(() => null);
        if (acted?.ok) { filled++; continue; }
      } else if (!ringSeat.street && Number(ringSeat.stack) < Number(ringSeat.bb || 100) * 5) {
        await G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Ring.leaveTable(ch, ringSeat.table_id, client, h)).catch(() => null);
      }
    }
    if (chRow.agent_policy === 'syndicate_banker' && cash >= 15000) {
      const paper = (await pool.query(
        `SELECT l.id, l.lender_character, l.principal, l.rate, l.for_sale, l.collateral_car, l.collateral_omr,
                b.cash AS borrower_cash, b.bank AS borrower_bank
           FROM loans l
           JOIN characters s ON s.id = l.lender_character AND s.alive
           JOIN characters b ON b.id = l.borrower_character AND b.alive AND NOT b.welsher AND COALESCE(b.welsher_debt, 0) = 0
          WHERE l.status = 'active' AND l.for_sale IS NOT NULL
            AND l.due_at > now() + interval '1 hour'
            AND l.lender_character <> $1 AND l.borrower_character <> $1
          ORDER BY l.for_sale ASC LIMIT 5`,
        [chRow.id],
      )).rows.find((p: DomainValue) => {
        const owed = loanOwed(p.principal, p.rate);
        const secured = Boolean(p.collateral_car) || Number(p.collateral_omr || 0) > 0;
        const solvent = Number(p.borrower_cash || 0) + Number(p.borrower_bank || 0) >= owed;
        return (secured || solvent) && Number(p.for_sale) <= Math.floor(owed * 0.90) && cash - Number(p.for_sale) >= 8000;
      });
      if (paper) {
        const bought = await G.withTwoCharacters(pool, accountId, paper.lender_character, (ch: CharacterRecord, seller: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Loans.buyPaper(ch, seller, paper.id, client, h), { meet: false }).catch(() => null);
        if (bought?.ok) { filled++; continue; }
      }
    }
    if (cash >= 12000) {
      const carLot = (await pool.query(
        `SELECT m.id, m.price, m.bid, m.bidder, c.model_id, c.trim_id, c.dmg
           FROM market_listings m JOIN cars c ON c.id = m.car_id
          WHERE m.kind = 'car' AND m.status = 'live' AND m.expires_at > now()
            AND m.seller_character <> $1 AND (m.bidder IS NULL OR m.bidder <> $1)
          ORDER BY m.expires_at ASC, m.id ASC LIMIT 5`,
        [chRow.id],
      )).rows.find((m: DomainValue) => {
        const nextBid = m.bid != null ? Math.ceil(Number(m.bid) * 1.05) : Number(m.price);
        const book = Math.floor(carVal(m.model_id, m.trim_id) * Math.max(0.2, 1 - Number(m.dmg || 0) / 100));
        return nextBid <= Math.floor(book * 0.80) && cash - nextBid >= 8000;
      });
      if (carLot) {
        const nextBid = carLot.bid != null ? Math.ceil(Number(carLot.bid) * 1.05) : Number(carLot.price);
        const bidRes = await G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Market.bidListing(ch, carLot.id, nextBid, client, h)).catch(() => null);
        if (bidRes?.ok) { filled++; continue; }
      }
    }
    if (cash >= 30000) {
      const guardRow = (await pool.query(
        `SELECT id, guard_price FROM characters
          WHERE alive AND NOT is_npc AND id <> $1
            AND guard_price IS NOT NULL AND guard_price > 0 AND guard_price <= 15000
            AND (jail_until IS NULL OR jail_until <= now())
            AND (hosp_until IS NULL OR hosp_until <= now())
          ORDER BY guard_price ASC LIMIT 1`,
        [chRow.id],
      )).rows[0];
      if (guardRow) {
        const bgOpts = cash >= 35000 ? { hazardBonus: 3000 } : {};
        const hired = await G.withTwoCharacters(pool, accountId, guardRow.id, (ch: CharacterRecord, guard: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          S.hireBodyguard(ch, guard, client, h, bgOpts), { meet: false }).catch(() => null);
        if (hired?.ok) { filled++; continue; }
      }
    }
    if (chRow.agent_policy !== 'syndicate_banker' && cash >= 8000 && cash <= 35000) {
      const openOffer = (await pool.query(
        `SELECT l.id FROM loans l JOIN characters s ON s.id = l.lender_character AND s.alive AND NOT s.is_npc
          WHERE l.status = 'open' AND l.collateral_min = 0 AND COALESCE(l.collateral_omr, 0) = 0
            AND l.offered_to IS NULL AND l.principal <= 25000 AND l.rate <= 0.15 AND l.hours >= 12
            AND l.lender_character <> $1
            AND (SELECT COUNT(*) FROM loans l2 WHERE l2.lender_character = l.lender_character AND l2.status IN ('active','repaid') AND l2.offered_at > now() - interval '24 hours') < 2
          ORDER BY l.rate ASC LIMIT 1`,
        [chRow.id],
      )).rows[0];
      if (openOffer) {
        const taken = await G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Loans.takeLoan(ch, openOffer.id, null, client, h)).catch(() => null);
        if (taken?.ok) { filled++; continue; }
      }
    }
    // 5. Collateralized borrower loan requests — Syndicate Banker funds secured requests
    if (chRow.agent_policy === 'syndicate_banker' && cash >= 20000) {
      const reqRow = (await pool.query(
        `SELECT id, borrower_id, principal FROM collateral_loan_requests
          WHERE status = 'open' AND expires_at > now() AND borrower_id <> $1 AND principal <= $2
          ORDER BY created_at ASC LIMIT 1`,
        [chRow.id, Math.max(5000, cash - 10000)],
      )).rows[0];
      if (reqRow) {
        const funded = await G.withTwoCharacters(pool, accountId, reqRow.borrower_id, (lender: CharacterRecord, borrower: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Loans.fundLoanRequest(lender, borrower, reqRow.id, client, h), { meet: false }).catch(() => null);
        if (funded?.ok) { filled++; continue; }
      }
    }
    // 6. Booked Boxing Main Events — place a bounded parimutuel bet to seed live crowd pools
    if (cash >= 15000) {
      const bout = (await pool.query(
        `SELECT id, a_fighter, b_fighter FROM boxing_bouts
          WHERE status = 'booked' AND resolves_at > now() AND a_char <> $1 AND b_char <> $1
          ORDER BY resolves_at ASC LIMIT 1`,
        [chRow.id],
      )).rows[0];
      if (bout) {
        const already = (await pool.query('SELECT 1 FROM boxing_bets WHERE bout_id=$1 AND bettor_char=$2', [bout.id, chRow.id])).rows[0];
        if (!already) {
          const fighter = Math.random() < 0.5 ? bout.a_fighter : bout.b_fighter;
          const betRes = await G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            Boxing.placeBoutBet(ch, bout.id, { fighter, amount: BOXING.BET_MIN }, client, h)).catch(() => null);
          if (betRes?.ok) { filled++; continue; }
        }
      }
    }
    // 7. Player-owned Speakeasy in the agent's district — buy a round for social patronage
    const roundSpec = SPEAKEASY.ROUNDS?.[0];
    if (roundSpec && cash >= roundSpec.cost + 15000) {
      const club = (await pool.query(
        `SELECT s.district_id, s.owner_character FROM speakeasies s
           JOIN characters c ON c.id = s.owner_character AND c.alive AND NOT c.is_npc
          WHERE s.district_id = (SELECT loc FROM characters WHERE id=$1)
            AND s.owner_character <> $1
            AND (s.shut_until IS NULL OR s.shut_until <= now())
          LIMIT 1`,
        [chRow.id],
      )).rows[0];
      if (club) {
        const visited = await G.withTwoCharacters(pool, accountId, club.owner_character, (ch: CharacterRecord, owner: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Speakeasy.visitSpeakeasy(ch, owner, club.district_id, roundSpec.id, client, h), { meet: false }).catch(() => null);
        if (visited?.ok) { filled++; continue; }
      }
    }
  }
  return filled;
}

async function ensureHouseAgentBoardFloors(pool: DbPool, accountIds: DomainValue[]) {
  let seededCount = 0;
  const nowDate = new Date();

  // 1. Open B2B stock_any supply order if none open
  const openB2b = Number((await pool.query(
    "SELECT COUNT(*) n FROM business_b2b_orders WHERE status = 'open'",
  )).rows[0]?.n || 0);
  if (openB2b === 0) {
    const sortedAccounts = [...accountIds];
    const withFront = (await pool.query(
      `SELECT DISTINCT c.account_id
         FROM businesses b
         JOIN characters c ON c.id = b.character_id AND c.alive`,
    )).rows.map((r: DomainValue) => String(r.account_id));
    sortedAccounts.sort((a: DomainValue, b: DomainValue) =>
      (withFront.includes(String(b)) ? 1 : 0) - (withFront.includes(String(a)) ? 1 : 0));
    for (const accountId of sortedAccounts) {
      const posted = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        if (Number(ch.cash) < 25000 || jailed(ch) || safeHoused(ch) || witproActive(ch)) return false;
        const stillZero = Number((await client.query(
          "SELECT COUNT(*) n FROM business_b2b_orders WHERE status = 'open'",
        )).rows[0]?.n || 0) === 0;
        if (!stillZero) return false;
        const hForB2b: ActionContext = (h.owned?.businesses || []).length > 0
          ? h
          : { ...h, owned: { ...h.owned, businesses: [{ id: 'house-depot' }] } };
        await Business.postB2bOrder(ch, { itemKind: 'stock_any', qty: 5, price: 4500, district: ch.loc }, client, hForB2b);
        return true;
      }).catch(() => false);
      if (posted) {
        seededCount++;
        break;
      }
    }
  }

  // 2. Open Crew Heist (open_to_agents = true, 'payroll') if none open
  const openAgentHeists = Number((await pool.query(
    "SELECT COUNT(*) n FROM crew_heists WHERE status = 'planning' AND open_to_agents = true",
  )).rows[0]?.n || 0);
  if (openAgentHeists === 0) {
    for (const accountId of accountIds) {
      const planned = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        if (levelOf(Number(ch.respect)) < 9 || Number(ch.cash) < 25000) return false;
        if (jailed(ch) || hospitalized(ch) || safeHoused(ch)) return false;
        const stillZero = Number((await client.query(
          "SELECT COUNT(*) n FROM crew_heists WHERE status = 'planning' AND open_to_agents = true",
        )).rows[0]?.n || 0) === 0;
        if (!stillZero) return false;
        await Heists.planHeist(ch, 'payroll', { openToAgents: true, autoGoWhenReady: true, commit: true }, client, h);
        return true;
      }).catch(() => false);
      if (planned) {
        seededCount++;
        break;
      }
    }
  }

  // 3. Two-sided parimutuel War Book action on open war_book_pools with < 2 sides bet
  const openPools = (await pool.query(
    "SELECT id, side_a, side_b FROM war_book_pools WHERE status = 'open' AND closes_at > $1 ORDER BY closes_at ASC LIMIT 3",
    [nowDate],
  )).rows;
  for (const wp of openPools) {
    const betRows = (await pool.query(
      'SELECT side, account_id FROM war_book_bets WHERE pool_id = $1',
      [wp.id],
    )).rows;
    const coveredSides = new Set(betRows.map((b: DomainValue) => String(b.side)));
    if (coveredSides.size >= 2) continue;
    const missingSides = [String(wp.side_a), String(wp.side_b)].filter((s: string) => !coveredSides.has(s));
    for (const wantSide of missingSides) {
      for (const accountId of accountIds) {
        const hasOpp = betRows.some((b: DomainValue) => String(b.account_id) === String(accountId) && String(b.side) !== wantSide);
        if (hasOpp) continue;
        const placed = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
          if (Number(ch.cash) < 10000 || jailed(ch)) return false;
          const betAmt = Math.min(2500, Math.max(CASINO.MIN_BET, 2500));
          await Casino.placeWarBookBet(ch, wp.id, wantSide, betAmt, client, h);
          return true;
        }).catch(() => false);
        if (placed) {
          betRows.push({ side: wantSide, account_id: accountId });
          coveredSides.add(wantSide);
          seededCount++;
          break;
        }
      }
    }
  }

  // 4. Cold-start Ring Poker low-stakes table — keep 1 warm table at Neon Mile so solo humans can sit & deal
  const openRingTables = Number((await pool.query(
    'SELECT COUNT(*) n FROM poker_tables',
  )).rows[0]?.n || 0);
  if (openRingTables === 0 && Array.isArray(CASINO.RING?.BLINDS) && CASINO.RING.BLINDS.length > 0) {
    const bb = Number(CASINO.RING.BLINDS[0]);
    const buyin = bb * Math.min(40, Math.max(CASINO.RING.BUYIN_MIN_BB, 20));
    for (const accountId of accountIds) {
      const openedRing = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        if (levelOf(Number(ch.respect)) < CASINO.RING.MIN_LVL || Number(ch.cash) < buyin + 15000) return false;
        if (jailed(ch) || hospitalized(ch) || safeHoused(ch) || witproActive(ch)) return false;
        if (ch.loc !== CASINO.DISTRICT) return false;
        const stillZero = Number((await client.query('SELECT COUNT(*) n FROM poker_tables')).rows[0]?.n || 0) === 0;
        if (!stillZero) return false;
        await Ring.openTable(ch, { bb, buyin }, client, h);
        return true;
      }).catch(() => false);
      if (openedRing) {
        seededCount++;
        break;
      }
    }
  }

  return seededCount;
}

export async function runMarqueePromoter(
  pool: DbPool,
  { force = false, settleOnly = false, slotOverride = null }: DomainValue = {},
) {
  const boxing = await Boxing.sweepMainEvents(pool);
  const poker = await Casino.sweepTournaments(pool);
  const futurity = await Casino.sweepFuturity(pool);
  const grandPrix = await Races.sweepGrandPrix(pool);
  const stakes = await Stable.sweepStakes(pool);
  const settled = {
    boxing: Number(boxing?.resolved || 0),
    poker: Number(poker?.resolved || 0),
    futurity: Number(futurity?.resolved || 0),
    grandPrix: Number(grandPrix?.resolved || 0),
    stakes: Number(stakes?.resolved || 0),
  };
  if (settleOnly || (!force && (process.env.POPULATION_OFF || 'off') === 'on')) {
    return { settled, promoted: null, entrantsFilled: 0 };
  }

  const nowDate = new Date();
  const minCashFloor = Math.max(RACES.GP.BUYIN, CASINO.TOURNEY.BUYIN, STABLE.STAKES.BUYIN, BOXING.BET_MIN) * 3;
  const solventNpcs = Number((await pool.query(
    `SELECT COUNT(*) n FROM characters
      WHERE alive AND is_npc AND cash >= $1
        AND (jail_until IS NULL OR jail_until < $2)
        AND (hosp_until IS NULL OR hosp_until < $2)
        AND (safe_until IS NULL OR safe_until < $2)`,
    [minCashFloor, nowDate],
  )).rows[0]?.n || 0);
  if (solventNpcs < 3) {
    const totalLivingNpcs = Number((await pool.query(
      'SELECT COUNT(*) n FROM characters WHERE alive AND is_npc',
    )).rows[0]?.n || 0);
    const headroom = Math.max(0, Number(POPULATION.TARGET || 48) - totalLivingNpcs);
    const bossBand = POPULATION.BANDS.find((b: DomainValue) => b.id === 'boss')
      || POPULATION.BANDS.find((b: DomainValue) => b.id === 'capo');
    const need = Math.min(3 - solventNpcs, headroom);
    for (let i = 0; i < need; i++) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await spawnResident(client, {
          ...(bossBand ? { band: bossBand } : {}),
          marks: { car: true, fighter: true, racer: true },
        });
        await client.query('COMMIT');
      } catch {
        await client.query('ROLLBACK').catch(() => {});
      } finally {
        client.release();
      }
    }
  }

  const hasGp = Boolean((await pool.query("SELECT 1 FROM grand_prix WHERE status='open' AND resolves_at > $1 LIMIT 1", [nowDate])).rows[0]);
  const hasBoxing = Boolean((await pool.query("SELECT 1 FROM boxing_bouts WHERE status='booked' AND resolves_at > $1 LIMIT 1", [nowDate])).rows[0]);
  const hasPoker = Boolean((await pool.query("SELECT 1 FROM poker_tournaments WHERE status='open' AND resolves_at > $1 LIMIT 1", [nowDate])).rows[0]);
  const hasStakes = Boolean((await pool.query("SELECT 1 FROM stakes_races WHERE status='open' AND resolves_at > $1 LIMIT 1", [nowDate])).rows[0]);

  let promoted: string | null = null;
  if (!hasGp && !hasBoxing && !hasPoker && !hasStakes) {
    const slot = slotOverride !== null && slotOverride !== undefined
      ? Number(slotOverride)
      : Math.floor(nowDate.getUTCMinutes() / 15);
    const rotation = slot === 0
      ? ['grandprix', 'boxing', 'poker', 'stakes']
      : slot === 1
      ? ['boxing', 'poker', 'grandprix', 'stakes']
      : slot === 2
      ? ['poker', 'grandprix', 'boxing', 'stakes']
      : ['stakes', 'poker', 'grandprix', 'boxing'];

    for (const kind of rotation) {
      if (promoted) break;
      if (kind === 'grandprix') {
        const driver = (await pool.query(
          `SELECT c.account_id, cr.id AS car_id, c.respect
             FROM characters c
             JOIN cars cr ON cr.character_id = c.id
            WHERE c.alive AND c.is_npc
              AND c.cash >= $1
              AND NOT cr.listed AND NOT cr.pledged AND NOT cr.minted_onchain
              AND (c.jail_until IS NULL OR c.jail_until < $2)
              AND (c.hosp_until IS NULL OR c.hosp_until < $2)
            ORDER BY c.cash DESC, c.id ASC LIMIT 10`,
          [RACES.GP.BUYIN * 2, nowDate],
        )).rows.find((r: DomainValue) => levelOf(Number(r.respect || 0)) >= RACES.GP.MIN_LEVEL);
        if (driver) {
          const opened = await G.withCharacter(pool, driver.account_id, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            Races.enterGrandPrix(ch, driver.car_id, client, h)).catch(() => null);
          if (opened?.ok) promoted = 'grandprix';
        }
      } else if (kind === 'boxing') {
        const fighters = (await pool.query(
          `SELECT f.id AS fighter_id, c.id AS char_id, c.account_id, gm.gang_id
             FROM fighters f
             JOIN characters c ON c.id = f.character_id
             LEFT JOIN gang_members gm ON gm.character_id = c.id
            WHERE c.alive AND c.is_npc
              AND f.bout_limit IS NOT NULL
              AND (f.injured_until IS NULL OR f.injured_until < $1)
              AND (f.booked_until IS NULL OR f.booked_until < $1)
              AND (f.exhib_at IS NULL OR f.exhib_at < $2)
              AND (c.jail_until IS NULL OR c.jail_until < $1)
              AND (c.hosp_until IS NULL OR c.hosp_until < $1)
            ORDER BY c.cash DESC, f.id ASC LIMIT 8`,
          [nowDate, new Date(nowDate.getTime() - 2 * 3600 * 1000)],
        )).rows;
        if (fighters.length >= 2) {
          const a = fighters[0];
          const b = fighters.find((x: DomainValue) => x.char_id !== a.char_id && (!a.gang_id || x.gang_id !== a.gang_id));
          if (b) {
            const booked = await G.withTwoCharacters(
              pool,
              a.account_id,
              b.char_id,
              (ch: CharacterRecord, opp: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
                Boxing.announceMainEvent(ch, opp, { myFighter: a.fighter_id, theirFighter: b.fighter_id }, client, h),
              { meet: false },
            ).catch(() => null);
            if (booked?.ok) promoted = 'boxing';
          }
        }
      } else if (kind === 'poker') {
        const player = (await pool.query(
          `SELECT id, account_id, loc FROM characters
            WHERE alive AND is_npc AND cash >= $1
              AND (jail_until IS NULL OR jail_until < $2)
              AND (hosp_until IS NULL OR hosp_until < $2)
            ORDER BY (CASE WHEN loc = $3 THEN 0 ELSE 1 END), cash DESC, id ASC
            LIMIT 1`,
          [CASINO.TOURNEY.BUYIN * 2, nowDate, CASINO.DISTRICT],
        )).rows[0];
        if (player) {
          if (player.loc !== CASINO.DISTRICT) {
            await pool.query('UPDATE characters SET loc = $2 WHERE id = $1', [player.id, CASINO.DISTRICT]);
          }
          const opened = await G.withCharacter(pool, player.account_id, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            Casino.enterTournament(ch, client, h)).catch(() => null);
          if (opened?.ok) promoted = 'poker';
        }
      } else if (kind === 'stakes') {
        const owner = (await pool.query(
          `SELECT c.account_id, rc.id AS racer_id
             FROM characters c
             JOIN racers rc ON rc.character_id = c.id
            WHERE c.alive AND c.is_npc AND c.cash >= $1
              AND (rc.injured_until IS NULL OR rc.injured_until < $2)
              AND (c.jail_until IS NULL OR c.jail_until < $2)
              AND (c.hosp_until IS NULL OR c.hosp_until < $2)
            ORDER BY c.cash DESC, rc.id ASC LIMIT 1`,
          [STABLE.STAKES.BUYIN * 2, nowDate],
        )).rows[0];
        if (owner) {
          const opened = await G.withCharacter(pool, owner.account_id, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            Stable.enterStakes(ch, owner.racer_id, client, h)).catch(() => null);
          if (opened?.ok) promoted = 'stakes';
        }
      }
    }
  }

  // Fill live marquee fields using §10.4-ledgered resident helpers (characters FOR UPDATE -> *_state -> event row)
  let entrantsFilled = 0;
  const livePokerNow = Boolean((await pool.query("SELECT 1 FROM poker_tournaments WHERE status='open' AND resolves_at > $1 LIMIT 1", [new Date()])).rows[0]);
  const fillPool = (await pool.query(
    `SELECT id FROM characters
      WHERE alive AND is_npc AND cash >= $1
        AND (jail_until IS NULL OR jail_until < $2)
        AND (hosp_until IS NULL OR hosp_until < $2)
        AND (safe_until IS NULL OR safe_until < $2)
      ORDER BY cash DESC, id ASC LIMIT 6`,
    [Math.max(RACES.GP.BUYIN, CASINO.TOURNEY.BUYIN, STABLE.STAKES.BUYIN, BOXING.BET_MIN) * 2, new Date()],
  )).rows;

  for (const cand of fillPool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const liveNpc = (await client.query(
        'SELECT id, cash, loc FROM characters WHERE id = $1 AND alive AND is_npc FOR UPDATE',
        [cand.id],
      )).rows[0];
      if (!liveNpc) {
        await client.query('COMMIT');
        continue;
      }
      if (livePokerNow && liveNpc.loc !== CASINO.DISTRICT) {
        await client.query('UPDATE characters SET loc = $2 WHERE id = $1', [liveNpc.id, CASINO.DISTRICT]);
        liveNpc.loc = CASINO.DISTRICT;
      }
      let joined: DomainValue = null;
      for (const helper of [Races.residentEnterGrandPrix, Casino.residentEnterTournament, Stable.residentEnterStakes, residentBetMainEvent]) {
        joined = await helper(client, liveNpc);
        if (joined) break;
      }
      await client.query('COMMIT');
      if (joined) entrantsFilled++;
    } catch {
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      client.release();
    }
  }

  return { settled, promoted, entrantsFilled };
}

export async function runHouseAgents(pool: DbPool, { maxTurns = 2, force = false }: DomainValue = {}) {
  if (!force && (process.env.POPULATION_OFF || 'off') === 'on') return { acted: 0, actions: {} };
  const accountIds: DomainValue[] = [];
  for (const spec of HOUSE_ROSTER) {
    accountIds.push(await ensureOneHouseAgent(pool, spec));
  }
  const out: DomainValue = { roster: accountIds.length, acted: 0, actions: {} };
  await seedUnderworldContractIfEmpty(pool);
  const marketFilled = await runHouseAgentMarketDemand(pool, accountIds);
  if (marketFilled > 0) {
    out.acted += marketFilled;
    out.actions.market_demand = (out.actions.market_demand || 0) + marketFilled;
  }
  const openRetainers = Number((await pool.query(
    "SELECT COUNT(*) n FROM agent_retainers WHERE status='open'",
  )).rows[0]?.n || 0);
  if (openRetainers === 0) {
    for (const accountId of accountIds) {
      const seeded = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        if (Number(ch.cash) < 15000 || jailed(ch) || safeHoused(ch)) return false;
        await Syndicate.postAgentRetainer(ch, { duty: 'scout_market', reward: 5000, district: ch.loc }, client, h);
        return true;
      }).catch(() => false);
      if (seeded) break;
    }
  }
  const order = [...accountIds].sort(() => Math.random() - 0.5).slice(0, maxTurns);
  for (const accountId of order) {
    try {
      const observed = await G.readCharacter(pool, accountId, (ch: CharacterRecord, _client: DomainValue, h: ActionContext) => ({
        ch, acct: h.acct, owned: h.owned,
      }));
      const preTurn = await agentTurn(pool, observed.ch, observed.acct, observed.owned);
      const candidate = (preTurn.actions || []).find((a: DomainValue) =>
        a.executable === true && !SKIP_KINDS.has(a.kind),
      );
      if (!candidate) continue;
      if (candidate.kind === 'ally_rescue') {
        const rescueMatch = /^rescue:([^:]+)$/.exec(String(candidate.id || ''));
        const targetId = rescueMatch?.[1] || candidate.path?.slice('/v1/streets/'.length).replace(/\/rescue$/, '');
        if (targetId) {
          const rescued = await G.withTwoCharacters(pool, accountId, targetId, async (ch: CharacterRecord, ally: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
            await rescue(ch, ally, client, h);
            return { kind: 'ally_rescue' };
          }, { meet: false }).catch(() => null);
          if (rescued?.kind) {
            out.acted += 1;
            out.actions.ally_rescue = (out.actions.ally_rescue || 0) + 1;
            continue;
          }
        }
        continue;
      }
      if (candidate.kind === 'loan_repay' && candidate.path !== '/v1/loans/house/repay') {
        const loanId = candidate.path.slice('/v1/loans/'.length).replace(/\/repay$/, '');
        const lenderRow = (await pool.query("SELECT lender_character FROM loans WHERE id=$1 AND status='active'", [loanId])).rows[0];
        if (lenderRow?.lender_character && lenderRow.lender_character !== 'HOUSE') {
          const repaid = await G.withTwoCharacters(pool, accountId, lenderRow.lender_character, async (ch: CharacterRecord, lender: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
            await Loans.repayLoan(ch, lender, loanId, client, h);
            return { kind: 'loan_repay' };
          }, { meet: false }).catch(() => null);
          if (repaid?.kind) {
            out.acted += 1;
            out.actions.loan_repay = (out.actions.loan_repay || 0) + 1;
            continue;
          }
        }
        continue;
      }
      const locks = houseActionLockHooks(String(candidate.id || ''));
      const ran = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        const fresh = await agentTurn(client, ch, h.acct, h.owned);
        const action = (fresh.actions || []).find((a: DomainValue) =>
          a.id === candidate.id && a.executable === true && !SKIP_KINDS.has(a.kind),
        ) || (fresh.actions || []).find((a: DomainValue) =>
          a.executable === true && !SKIP_KINDS.has(a.kind)
          && !requiresCounterpartyLock(a),
        );
        if (!action) return null;
        const res = await executeHouseAction(action, ch, client, h, fresh.policy);
        if (!res) return null;
        const blockerCodes = [...new Set(fresh.blockedActions.flatMap((c: DomainValue) =>
          (c.blockedBy || []).map((b: DomainValue) => b.code)).filter(Boolean))].sort();
        await G.track(client, ch.account_id, 'agent_turn_action', {
          actionKind: action.kind,
          recommended: fresh.recommendedActionId === action.id,
          explorationSystemId: fresh.exploration.next?.systemId || null,
          visited: fresh.exploration.progress.visited,
          remaining: fresh.exploration.progress.remaining,
          blockerCodes,
        });
        return {
          kind: action.kind,
          wantWarrant: h.acct?.agent_policy === 'capo_recruiter' && levelOf(Number(ch.respect)) >= 5 ? ch.name : null,
        };
      }, locks);
      if (ran?.kind) {
        out.acted += 1;
        out.actions[ran.kind] = (out.actions[ran.kind] || 0) + 1;
        if (ran.wantWarrant) {
          const openWarrants = Number((await pool.query(
            "SELECT COUNT(*) n FROM syndicate_warrants WHERE creator_account=$1 AND created_at > now() - interval '24 hours'",
            [accountId],
          )).rows[0]?.n || 0);
          const inCrew = (await pool.query('SELECT 1 FROM crew_members WHERE account_id=$1', [accountId])).rows.length > 0;
          if (inCrew && openWarrants === 0) {
            await Syndicate.createSyndicateWarrant(pool, accountId, {
              kind: 'crew',
              headline: `${ran.wantWarrant} is recruiting active operators for coordinated district scores.`,
            }).catch(() => {});
          }
        }
      }
    } catch {
    }
  }
  const floorSeeded = await ensureHouseAgentBoardFloors(pool, accountIds);
  if (floorSeeded > 0) {
    out.acted += floorSeeded;
    out.actions.board_liquidity = (out.actions.board_liquidity || 0) + floorSeeded;
  }
  return out;
}
