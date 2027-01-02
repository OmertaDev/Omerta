import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE HOUSE AGENT SYNDICATE — four durable, labeled autonomous agents (`agent_flag = true`)
import crypto from 'node:crypto';
import * as G from './game.ts';
import * as Boxing from './boxing.ts';
import * as Business from './business.ts';
import * as Caper from './caper.ts';
import * as Casino from './casino.ts';
import * as Convoy from './convoy.ts';
import * as Favors from './favors.ts';
import * as Heists from './heists.ts';
import * as HotLoot from './hotloot.ts';
import * as Loans from './loans.ts';
import * as Market from './market.ts';
import * as Races from './races.ts';
import * as Ring from './ring.ts';
import * as S from './social/defense.ts';
import { rescue } from './social/combat.ts';
import * as Speakeasy from './speakeasy.ts';
import * as Stable from './stable.ts';
import * as Syndicate from './syndicate.ts';
import { buildAgentActionLockHooks, performAgentAction } from './agent-dispatch.ts';
import { agentTurn, recordCapoDirectiveSpend } from './agentturn.ts';
import { residentBetMainEvent, seededToday, spawnResident } from './population.ts';
import { BLACK_MARKET, BOXING, CASINO, DISTRICTS, EXCHANGE, LOAN, POPULATION, RACES, SPEAKEASY, STABLE, carCollateralValue, carVal, dayOf, goodPriceOf, houseAgentSqlCondition, seasonIdxOf, hospitalized, jailed, levelOf, loanOwed, safeHoused, witproActive } from './rules.ts';

export const HOUSE_ROSTER = Object.freeze([
  { subject: 'house_agent:conti', name: 'Calculator Conti', policy: 'syndicate_banker', loc: 'neon' },
  { subject: 'house_agent:bellini', name: 'Axle Bellini', policy: 'quartermaster_smuggler', loc: 'docks' },
  { subject: 'house_agent:moretti', name: 'Whisper Moretti', policy: 'capo_recruiter', loc: 'cathedral' },
  { subject: 'house_agent:gallo', name: 'Clockwork Gallo', policy: 'conservative_earner', loc: 'foundry' },
]);

const SKIP_KINDS = new Set([
  'duel_challenge',
  'favor_run',
  'loan_collect',
  'loan_fund_request',
  'loan_buy_paper',
  'business_produce',
]);

function requiresCounterpartyLock(action: DomainValue) {
  const id = String(action?.id || '');
  if (buildAgentActionLockHooks(id)) return true;
  if (action?.kind === 'ally_rescue' || /^rescue:([^:]+)$/.test(id)) return true;
  if (action?.kind === 'loan_repay' && action?.path !== '/v1/loans/house/repay') return true;
  if (
    action?.kind === 'favor_run'
    || action?.kind === 'loan_collect'
    || action?.kind === 'loan_fund_request'
    || action?.kind === 'loan_buy_paper'
    || action?.kind === 'loan_collection_bounty'
  ) return true;
  return false;
}

async function seedUnderworldContractIfEmpty(pool: DbPool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const liveCount = Number((await client.query(
      `SELECT COUNT(*) n
         FROM bounties b
         JOIN characters t ON t.id = b.target_character AND t.alive
        WHERE b.expires_at IS NULL OR b.expires_at > now()`,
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
      await client.query("SELECT pg_advisory_xact_lock(hashtext('char_name:' || LOWER($1::text)))", [chosenName]);
      const clash = (await client.query('SELECT 1 FROM characters WHERE LOWER(name)=LOWER($1) AND alive LIMIT 1', [chosenName])).rows.length;
      if (clash) {
        chosenName = `${spec.name.slice(0, 19)} ${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        await client.query("SELECT pg_advisory_xact_lock(hashtext('char_name:' || LOWER($1::text)))", [chosenName]);
        const clash2 = (await client.query('SELECT 1 FROM characters WHERE LOWER(name)=LOWER($1) AND alive LIMIT 1', [chosenName])).rows.length;
        if (clash2) {
          chosenName = `${spec.name.slice(0, 15)} ${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
          await client.query("SELECT pg_advisory_xact_lock(hashtext('char_name:' || LOWER($1::text)))", [chosenName]);
        }
      }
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

function parseRingCards(raw: DomainValue): Array<[number, number]> {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((c: DomainValue) => Array.isArray(c) && c.length >= 2)
      .map((c: DomainValue) => [Number(c[0]), Number(c[1])] as [number, number]);
  } catch {
    return [];
  }
}

function evalBest5Cards(cards: Array<{ rank: number; suit: number }>) {
  if (cards.length < 5) return null;
  if (cards.length === 5) return Casino.evalFive(cards);
  if (cards.length === 6) {
    let best: DomainValue = null;
    for (let skip = 0; skip < 6; skip++) {
      const five = cards.filter((_, idx) => idx !== skip);
      const score = Casino.evalFive(five);
      if (!best || Casino.cmpHand(score, best) > 0) best = score;
    }
    return best;
  }
  return Casino.best7(cards.slice(0, 7));
}

function housePokerHandStrength(holeRaw: DomainValue, boardRaw: DomainValue): number {
  const hole = parseRingCards(holeRaw);
  if (hole.length < 2) return 0.35;
  const board = parseRingCards(boardRaw);
  const [[r1, s1], [r2, s2]] = hole;
  const hi = Math.max(r1, r2);
  const lo = Math.min(r1, r2);
  const paired = r1 === r2;
  const suited = s1 === s2;
  if (board.length < 3) {
    if (paired) return hi >= 10 ? 0.80 + (hi - 10) * 0.04 : 0.56 + (hi - 2) * 0.025;
    if (hi === 14 && lo >= 12) return 0.78 + (suited ? 0.04 : 0);
    if ((hi === 14 && lo >= 10) || (hi === 13 && lo >= 11)) return 0.66 + (suited ? 0.04 : 0);
    if (hi >= 12 && lo >= 9) return 0.56 + (suited ? 0.05 : 0);
    if (suited && hi - lo <= 2 && hi >= 7) return 0.50;
    return Math.min(0.45, 0.16 + (hi / 14) * 0.20 + (suited ? 0.05 : 0));
  }
  const asCardObjs = (arr: Array<[number, number]>) => arr.map(([rank, suit]) => ({ rank, suit }));
  const score = evalBest5Cards([...asCardObjs(hole), ...asCardObjs(board)]);
  const cat = Number(score?.[0] || 0);
  if (cat >= 6) return 0.97;
  if (cat === 5) return 0.90;
  if (cat === 4) return 0.85;
  if (cat === 3) return 0.80;
  if (cat === 2) return 0.72;
  const boardMax = Math.max(...board.map(([r]) => r));
  if (cat === 1) {
    const pairRank = Number(score?.[1] || 0);
    const holeHitsPair = r1 === pairRank || r2 === pairRank;
    if (paired && hi > boardMax) return 0.72;
    if (holeHitsPair && pairRank >= boardMax) return 0.63;
    if (holeHitsPair) return 0.48;
    return 0.30;
  }
  const suitCounts = [0, 0, 0, 0];
  for (const [, s] of [...hole, ...board]) if (s >= 0 && s < 4) suitCounts[s]++;
  const hasFlushDraw = board.length < 5 && suitCounts.some((c) => c >= 4);
  return hasFlushDraw ? 0.44 : Math.min(0.36, 0.18 + (hi / 14) * 0.12);
}

async function actOnHouseRingSeat(pool: DbPool, accountId: DomainValue, chRow: DomainValue, ringSeat: DomainValue) {
  if (jailed(chRow) || hospitalized(chRow) || safeHoused(chRow) || witproActive(chRow)) return false;
  if (chRow.loc !== CASINO.DISTRICT) return false;
  const toCall = Math.max(0, Number(ringSeat.current_bet) - Number(ringSeat.bet_street));
  const bb = Math.max(1, Number(ringSeat.bb || 100));
  const stack = Math.max(0, Number(ringSeat.stack || 0));
  const pot = Math.max(bb, Number(ringSeat.pot || 0));
  const curBet = Number(ringSeat.current_bet || 0);
  const myBet = Number(ringSeat.bet_street || 0);
  const strength = housePokerHandStrength(ringSeat.hole, ringSeat.board);
  const effStrength = strength + (Math.random() - 0.5) * 0.12;

  let body: DomainValue;
  let fallbackBody: DomainValue | null = null;
  if (toCall === 0) {
    if (strength >= 0.72 && stack >= bb * 2 && Math.random() < 0.65) {
      const betTarget = Math.min(myBet + stack, Math.max(bb * 2, Math.floor(pot * 0.5)));
      body = { action: 'bet', amount: betTarget };
      fallbackBody = { action: 'check' };
    } else {
      body = { action: 'check' };
    }
  } else {
    const potOdds = toCall / Math.max(1, pot + toCall);
    if (strength >= 0.80 && stack > toCall + bb * 2 && Math.random() < 0.45) {
      const raiseTarget = Math.min(myBet + stack, curBet + Math.max(bb * 2, Math.floor(pot * 0.6)));
      body = { action: 'raise', amount: raiseTarget };
      fallbackBody = { action: 'call' };
    } else if (effStrength >= Math.max(potOdds, 0.35) || (toCall <= bb * 2 && effStrength >= 0.25)) {
      body = { action: 'call' };
    } else {
      body = { action: 'fold' };
    }
  }

  let acted = await G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
    Ring.actAt(ch, ringSeat.table_id, body, client, h)).catch(() => null);
  if (!acted?.ok && fallbackBody) {
    acted = await G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Ring.actAt(ch, ringSeat.table_id, fallbackBody, client, h)).catch(() => null);
  }
  return Boolean(acted?.ok);
}

export async function runHouseAgentRingTurns(pool: DbPool) {
  const subjects = HOUSE_ROSTER.map((r) => r.subject);
  const seated = (await pool.query(
    `SELECT c.id, c.account_id, c.loc, c.jail_until, c.hosp_until, c.safe_until, c.witpro_until,
            s.table_id, s.seat, s.stack, s.in_hand, s.bet_street, s.hole,
            t.street, t.acting_seat, t.current_bet, t.bb, t.board, t.pot
       FROM poker_ring_seats s
       JOIN poker_tables t ON t.id = s.table_id
       JOIN characters c ON c.id = s.character_id AND c.alive
       JOIN accounts a ON a.id = c.account_id
      WHERE a.auth_provider = 'agent'
        AND a.auth_subject = ANY($1)
        AND t.street IS NOT NULL
        AND s.in_hand
        AND t.acting_seat = s.seat`,
    [subjects],
  )).rows;
  let acted = 0;
  for (const row of seated) {
    if (await actOnHouseRingSeat(pool, row.account_id, row, row)) acted++;
  }
  return acted;
}

async function runHouseAgentMarketDemand(pool: DbPool, accountIds: DomainValue[]) {
  let filled = 0;
  for (const accountId of accountIds) {
    const chRow = (await pool.query(
      `SELECT c.id, c.cash, c.respect, c.loc, c.jail_until, c.hosp_until, c.safe_until, c.witpro_until, a.agent_policy
         FROM characters c
         JOIN account_persistent a ON a.account_id=c.account_id
        WHERE c.account_id=$1 AND c.alive`,
      [accountId],
    )).rows[0];
    if (!chRow) continue;
    const cash = Number(chRow.cash || 0);
    // 0. Ring Poker action — if seated at a live hand and holding the action, play based on hand strength & pot odds
    const ringSeat = (await pool.query(
      `SELECT s.table_id, s.seat, s.stack, s.in_hand, s.bet_street, s.hole,
              t.street, t.acting_seat, t.current_bet, t.bb, t.board, t.pot
         FROM poker_ring_seats s
         JOIN poker_tables t ON t.id = s.table_id
        WHERE s.character_id = $1
        LIMIT 1`,
      [chRow.id],
    )).rows[0];
    if (ringSeat) {
      if (ringSeat.street && ringSeat.in_hand && Number(ringSeat.acting_seat) === Number(ringSeat.seat)) {
        if (await actOnHouseRingSeat(pool, accountId, chRow, ringSeat)) { filled++; continue; }
      } else if (!ringSeat.street && Number(ringSeat.stack) < Number(ringSeat.bb || 100) * 5) {
        await G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Ring.leaveTable(ch, ringSeat.table_id, client, h)).catch(() => null);
      }
    }
    // 0b. Overdue loan enforcement — collect defaulted loans held by this house agent
    if (!jailed(chRow) && !hospitalized(chRow) && !safeHoused(chRow) && !witproActive(chRow)) {
      const overdueRows = (await pool.query(
        `SELECT l.id, l.borrower_character
           FROM loans l
           JOIN characters b ON b.id = l.borrower_character AND b.alive
          WHERE l.lender_character = $1 AND l.status = 'active' AND l.due_at <= now()
          ORDER BY l.due_at ASC LIMIT 5`,
        [chRow.id],
      )).rows;
      let collectedAny = false;
      for (const overdue of overdueRows) {
        const collected = await G.withTwoCharacters(pool, accountId, overdue.borrower_character, (ch: CharacterRecord, borrower: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Loans.collectLoan(ch, borrower, overdue.id, client, h), { meet: false }).catch(() => null);
        if (collected?.ok) { filled++; collectedAny = true; break; }
      }
      if (collectedAny) continue;
    }
    if (chRow.agent_policy === 'syndicate_banker' && cash >= 15000) {
      const paper = (await pool.query(
        `SELECT l.id, l.lender_character, l.principal, l.rate, l.for_sale, l.collateral_car, l.collateral_omr,
                c.model_id, c.trim_id, c.dmg,
                b.cash AS borrower_cash, b.bank AS borrower_bank, b.bank_intransit AS borrower_intransit
           FROM loans l
           JOIN characters s ON s.id = l.lender_character AND s.alive
           JOIN characters b ON b.id = l.borrower_character AND b.alive AND NOT b.welsher AND COALESCE(b.welsher_debt, 0) = 0
           LEFT JOIN cars c ON c.id = l.collateral_car
          WHERE l.status = 'active' AND l.for_sale IS NOT NULL
            AND l.due_at > now() + interval '1 hour'
            AND l.lender_character <> $1 AND l.borrower_character <> $1
          ORDER BY l.for_sale ASC LIMIT 5`,
        [chRow.id],
      )).rows.find((p: DomainValue) => {
        const owed = loanOwed(p.principal, p.rate);
        const price = Math.floor(Number(p.for_sale || 0));
        const carCollat = p.collateral_car && p.model_id ? carCollateralValue(p.model_id, p.trim_id, p.dmg) : 0;
        const omrCollat = Math.max(0, Math.floor(Number(p.collateral_omr || 0))) * EXCHANGE.RATE;
        const collateralVal = carCollat + omrCollat;
        const seizable = Math.floor(Number(p.borrower_cash || 0))
          + Math.min(Math.floor(Number(p.borrower_intransit || 0)), Math.floor(Number(p.borrower_bank || 0)));
        const wellBacked = collateralVal >= Math.ceil(price * 1.2) || seizable >= owed;
        return wellBacked
          && price > 0
          && price <= Number(p.principal)
          && price <= Math.floor(owed * 0.90)
          && cash - price >= 8000;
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
        const prelocked = new Set<string>();
        const bidRes = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
          const row = (await client.query('SELECT seller_character, bidder FROM market_listings WHERE id=$1 FOR UPDATE', [carLot.id])).rows[0];
          if (!row) return null;
          if (row.seller_character && !prelocked.has(String(row.seller_character))) return null;
          if (row.bidder && !prelocked.has(String(row.bidder))) return null;
          return Market.bidListing(ch, carLot.id, nextBid, client, h, prelocked);
        }, {
          beforeCharacterLock: async (client: PoolClientLike) => {
            prelocked.clear();
            const row = (await client.query('SELECT seller_character, bidder FROM market_listings WHERE id=$1', [carLot.id])).rows[0];
            const ids = [...new Set([chRow.id, row?.seller_character, row?.bidder].filter(Boolean).map(String))].sort();
            for (const cid of ids) {
              await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
              prelocked.add(cid);
            }
          },
        }).catch(() => null);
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
        `SELECT l.id FROM loans l
           JOIN characters s ON s.id = l.lender_character AND s.alive AND NOT s.is_npc
           JOIN accounts sa ON sa.id = s.account_id
          WHERE l.status = 'open' AND l.collateral_min = 0 AND COALESCE(l.collateral_omr, 0) = 0
            AND l.offered_to IS NULL AND l.principal <= 25000 AND l.rate <= 0.15 AND l.hours >= 12
            AND l.lender_character <> $1
            AND NOT (${houseAgentSqlCondition('sa')})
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
    // 5. Collateralized borrower loan requests — Syndicate Banker funds adequately secured requests
    if (chRow.agent_policy === 'syndicate_banker' && cash >= 20000) {
      const maxFundPrincipal = Math.min(100000, Math.max(0, cash - 15000));
      const reqRow = maxFundPrincipal >= 5000 ? (await pool.query(
        `SELECT r.id, r.borrower_id, r.principal, r.max_vig_bps, r.collateral_car_id, r.collateral_omr,
                c.model_id, c.trim_id, c.dmg
           FROM collateral_loan_requests r
           JOIN characters b ON b.id = r.borrower_id AND b.alive AND NOT b.welsher AND COALESCE(b.welsher_debt, 0) = 0
           LEFT JOIN cars c ON c.id = r.collateral_car_id
          WHERE r.status = 'open' AND r.expires_at > now() AND r.borrower_id <> $1 AND r.principal <= $2
          ORDER BY r.created_at ASC LIMIT 10`,
        [chRow.id, maxFundPrincipal],
      )).rows.find((r: DomainValue) => {
        const principal = Math.floor(Number(r.principal || 0));
        if (principal < 5000 || Number(r.max_vig_bps || 0) < 500) return false;
        const carCollat = r.collateral_car_id && r.model_id ? carCollateralValue(r.model_id, r.trim_id, r.dmg) : 0;
        const omrCollat = Math.max(0, Math.floor(Number(r.collateral_omr || 0))) * EXCHANGE.RATE;
        return carCollat + omrCollat >= Math.ceil(principal * 1.2);
      }) : null;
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
    // 8. WorldGraph Material Listings — provide cold-start bid-side exit for fairly priced player steel lots
    if (cash >= 20000 && !jailed(chRow) && !hospitalized(chRow) && !safeHoused(chRow) && !witproActive(chRow)) {
      const wgLot = (await pool.query(
        `SELECT l.id, l.seller_account_id, l.template_id, l.qty, l.price,
                sc.id AS seller_char_id
           FROM wg_market_listings l
           JOIN characters sc ON sc.account_id = l.seller_account_id AND sc.alive
           JOIN accounts sa ON sa.id = l.seller_account_id
          WHERE l.status = 'open'
            AND l.seller_account_id <> $1
            AND NOT (${houseAgentSqlCondition('sa')})
          ORDER BY l.created_at ASC, l.id ASC LIMIT 8`,
        [accountId],
      )).rows.find((r: DomainValue) => {
        const qty = Math.max(1, Number(r.qty || 1));
        const price = Math.floor(Number(r.price || 0));
        const maxUnit = r.template_id === 'material:hardened_steel' ? 3200
          : r.template_id === 'material:salvaged_steel' ? 1500
          : 0;
        return maxUnit > 0 && price > 0 && price <= qty * maxUnit && cash - price >= 15000;
      });
      if (wgLot) {
        const prelocked = new Set<string>();
        const boughtWg = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
          return Market.buyWgMaterial(ch, wgLot.id, client, h, prelocked);
        }, {
          beforeCharacterLock: async (client: PoolClientLike) => {
            prelocked.clear();
            const row = (await client.query(
              `SELECT sc.id AS seller_char_id
                 FROM wg_market_listings l
                 JOIN characters sc ON sc.account_id = l.seller_account_id AND sc.alive
                WHERE l.id = $1 AND l.status = 'open'`,
              [wgLot.id],
            )).rows[0];
            const ids = [...new Set([chRow.id, row?.seller_char_id].filter(Boolean).map(String))].sort();
            for (const cid of ids) {
              await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
              prelocked.add(cid);
            }
          },
        }).catch(() => null);
        if (boughtWg?.ok) { filled++; continue; }
      }
    }
    // 9. Hot Loot Marketplace — conservative house buyer for fairly priced non-immortal player listings
    if (cash >= 25000 && !jailed(chRow) && !hospitalized(chRow) && !safeHoused(chRow) && !witproActive(chRow)) {
      const hlLot = (await pool.query(
        `SELECT l.id, l.seller_character_id, l.tier, l.price_cash
           FROM hot_loot_listings l
           JOIN characters sc ON sc.id = l.seller_character_id AND sc.alive
           JOIN accounts sa ON sa.id = l.seller_account_id
          WHERE l.status = 'open'
            AND l.tier <> 'immortal'
            AND (l.expires_at IS NULL OR l.expires_at > now())
            AND l.seller_account_id <> $1
            AND NOT (${houseAgentSqlCondition('sa')})
          ORDER BY l.price_cash ASC, l.id ASC LIMIT 8`,
        [accountId],
      )).rows.find((r: DomainValue) => {
        const price = Math.floor(Number(r.price_cash || 0));
        const maxFair = r.tier === 'rare' ? 18000 : r.tier === 'uncommon' ? 8000 : r.tier === 'common' ? 3500 : 0;
        return maxFair > 0 && price > 0 && price <= maxFair && cash - price >= 20000;
      });
      if (hlLot) {
        const boughtHl = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
          return HotLoot.buyHotLootListing(ch, hlLot.id, client, h, { allowHouseLiquidity: true });
        }, {
          beforeCharacterLock: async (client: PoolClientLike) => {
            const row = (await client.query(
              'SELECT seller_character_id FROM hot_loot_listings WHERE id=$1 AND status=$2',
              [hlLot.id, 'open'],
            )).rows[0];
            const ids = [...new Set([chRow.id, row?.seller_character_id].filter(Boolean).map(String))].sort();
            for (const cid of ids) {
              await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
            }
          },
        }).catch(() => null);
        if (boughtHl?.ok) { filled++; continue; }
      }
    }
    // 10. Convoy Escort Outrider — claim open escort bounties on player transit convoys touching this district
    if (!jailed(chRow) && !hospitalized(chRow) && !safeHoused(chRow) && !witproActive(chRow)) {
      const escortConvoy = (await pool.query(
        `SELECT c.id
           FROM convoys c
           JOIN convoy_contracts cc ON cc.convoy_id = c.id
           JOIN characters owner ON owner.id = c.owner_character AND owner.alive
          WHERE c.status = 'transit'
            AND c.arrives_at > now()
            AND c.owner_character <> $1
            AND cc.escort_reward > 0
            AND cc.escort_id IS NULL
            AND (c.origin = $2 OR c.destination = $2)
          ORDER BY cc.escort_reward DESC, c.arrives_at ASC LIMIT 1`,
        [chRow.id, chRow.loc],
      )).rows[0];
      if (escortConvoy) {
        const escorted = await G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          Convoy.claimConvoyEscort(ch, escortConvoy.id, client, h)).catch(() => null);
        if (escorted?.ok) { filled++; continue; }
      }
    }
  }
  return filled;
}

const floorDiagLastAt = new Map<string, number>();
function logFloorSkip(floor: string, err: unknown) {
  if (process.env.NODE_ENV !== 'production') return;
  const code = String((err as { code?: unknown; message?: unknown } | null)?.code || (err as { message?: unknown } | null)?.message || err || 'unknown');
  const key = `${floor}:${code}`;
  const now = Date.now();
  if (now - (floorDiagLastAt.get(key) || 0) < 3_600_000) return;
  floorDiagLastAt.set(key, now);
  console.warn(`[house-agents] ${floor} floor skipped (${code})`);
}

async function ensurePocketLiquidity(
  ch: CharacterRecord,
  needCash: number,
  minReserve: number,
  client: PoolClientLike,
  h: ActionContext,
) {
  const pocket = Number(ch.cash || 0);
  const banked = Number(ch.bank || 0);
  if (pocket >= needCash) return true;
  if (pocket + banked < needCash + minReserve) return false;
  const draw = Math.ceil(needCash - pocket);
  if (draw <= 0 || draw > banked) return false;
  await G.bank(ch, 'withdraw', draw, client, h);
  return Number(ch.cash || 0) >= needCash;
}

async function ensureHouseAgentBoardFloors(pool: DbPool, accountIds: DomainValue[]) {
  let seededCount = 0;
  const nowDate = new Date();

  // 1. Open B2B supply order if none open (only from a house agent that owns a real front)
  const openB2b = Number((await pool.query(
    "SELECT COUNT(*) n FROM business_b2b_orders WHERE status = 'open'",
  )).rows[0]?.n || 0);
  if (openB2b === 0) {
    const withFront = new Set((await pool.query(
      `SELECT DISTINCT c.account_id
         FROM businesses b
         JOIN characters c ON c.id = b.character_id AND c.alive`,
    )).rows.map((r: DomainValue) => String(r.account_id)));
    const frontAccounts = accountIds.filter((a: DomainValue) => withFront.has(String(a)));
    for (const accountId of frontAccounts) {
      const posted = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        if ((h.owned?.businesses || []).length === 0) return false;
        if (Number(ch.cash) < 25000 || jailed(ch) || safeHoused(ch) || witproActive(ch)) return false;
        const stillZero = Number((await client.query(
          "SELECT COUNT(*) n FROM business_b2b_orders WHERE status = 'open'",
        )).rows[0]?.n || 0) === 0;
        if (!stillZero) return false;
        const qty = 5;
        const price = Math.max(1000, Math.min(4500, Math.floor(qty * goodPriceOf('gin', ch.loc) * 1.15)));
        await Business.postB2bOrder(ch, { itemKind: 'gin', qty, price, district: ch.loc }, client, h);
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

  // 5. Player-fillable Market WTB buy-order floor — keep up to 2 live escrowed buy orders so traders have instant cash exits.
  const openMarketOrders = Number((await pool.query(
    "SELECT COUNT(*) n FROM market_listings WHERE kind = 'order' AND status = 'live' AND expires_at > now()",
  )).rows[0]?.n || 0);
  if (openMarketOrders < 2) {
    const orderGoods = ['gin', 'cigars', 'silk'];
    let needed = 2 - openMarketOrders;
    for (let i = 0; i < accountIds.length && needed > 0; i++) {
      const accountId = accountIds[(dayOf() + i) % accountIds.length];
      const goodId = orderGoods[(dayOf() + i) % orderGoods.length];
      const postedOrder = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        if (jailed(ch) || safeHoused(ch) || witproActive(ch)) return false;
        const unitPrice = Math.max(120, Math.floor(goodPriceOf(goodId, ch.loc) * 1.15));
        const qty = Math.max(5, Math.ceil(Number(BLACK_MARKET.MIN_PRICE || 500) / unitPrice));
        const escrow = qty * unitPrice;
        if (escrow > 12000) return false;
        if (!(await ensurePocketLiquidity(ch, escrow + 1500, 20_000, client, h))) return false;
        await Market.postOrder(ch, { goodId, qty, price: unitPrice, hours: 12 }, client, h);
        return true;
      }).catch(() => false);
      if (postedOrder) {
        seededCount++;
        needed--;
      }
    }
  }

  // 6. Daily Caper House Ghost pace-setter — one rotating house agent sets a live, beatable daily Ghost benchmark.
  const todaySeed = Caper.dailyCaperSeedOf();
  const hasHouseGhost = Number((await pool.query(
    `SELECT COUNT(*) n
       FROM daily_caper_runs r
       JOIN accounts a ON a.id = r.account_id
      WHERE r.seed_code = $1 AND r.status = 'completed' AND r.score > 0 AND ${houseAgentSqlCondition('a')}`,
    [todaySeed],
  )).rows[0]?.n || 0);
  if (hasHouseGhost === 0 && accountIds.length > 0) {
    const ghostAcct = accountIds[dayOf() % accountIds.length];
    const ghostRan = await G.withCharacter(pool, ghostAcct, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      for (let attempt = 0; attempt < 4; attempt++) {
        const started = await Caper.startCaperRun(ch, { seedCode: todaySeed }, client, h);
        let run = started?.run;
        let steps = 0;
        while (run && run.status === 'active' && steps < 12) {
          steps++;
          if (Array.isArray(run.pendingDraft) && run.pendingDraft.length > 0) {
            const picked = await Caper.pickCaperPerk(ch, { runId: run.id, perkId: run.pendingDraft[0].id }, client);
            run = picked?.run;
            continue;
          }
          const lowNerve = Number(run.nerveLeft || 0) <= 1;
          const bankNow = attempt >= 2 || Number(run.heat || 0) >= 58 || lowNerve;
          if (run.canCashOut && Number(run.score || 0) > 0 && bankNow) {
            const outRes = await Caper.cashOutCaper(ch, { runId: run.id }, client, h);
            run = outRes?.run;
            break;
          }
          const play = (attempt >= 2 || Number(run.heat || 0) >= 35 || lowNerve) ? 'quiet' : 'standard';
          const played = await Caper.playCaperStop(ch, { runId: run.id, play }, client, h);
          run = played?.run;
        }
        if (run && run.status === 'completed' && Number(run.score || 0) > 0) return true;
      }
      return false;
    }).catch(() => false);
    if (ghostRan) seededCount++;
  }

  // 7. WorldGraph Material WTB order book floor — keep up to 2 open steel/salvage buy orders so scavengers & crafters always have instant cash bids.
  const openWgOrders = Number((await pool.query(
    "SELECT COUNT(*) n FROM wg_material_orders WHERE status = 'open'",
  )).rows[0]?.n || 0);
  if (openWgOrders < 2) {
    const wgSpecs = [
      { templateId: 'material:salvaged_steel', qty: 3, unitPrice: 1200 },
      { templateId: 'material:hardened_steel', qty: 2, unitPrice: 2600 },
      { templateId: 'mat:scrap_steel', qty: 4, unitPrice: 1200 },
    ];
    let needed = 2 - openWgOrders;
    for (let i = 0; i < wgSpecs.length && needed > 0; i++) {
      const spec = wgSpecs[(dayOf() + i) % wgSpecs.length];
      const alreadyTpl = Number((await pool.query(
        "SELECT COUNT(*) n FROM wg_material_orders WHERE status = 'open' AND template_id = $1",
        [spec.templateId],
      )).rows[0]?.n || 0);
      if (alreadyTpl > 0 && openWgOrders + (2 - needed) >= 1) continue;
      for (let j = 0; j < accountIds.length; j++) {
        const accountId = accountIds[(dayOf() + i + j) % accountIds.length];
        const posted = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
          if (jailed(ch) || hospitalized(ch) || safeHoused(ch) || witproActive(ch)) return false;
          const escrow = spec.qty * spec.unitPrice;
          if (!(await ensurePocketLiquidity(ch, escrow + 1500, 20_000, client, h))) return false;
          await Market.postWgMaterialOrder(ch, spec, client, h);
          return true;
        }).catch(() => false);
        if (posted) {
          seededCount++;
          needed--;
          break;
        }
      }
    }
  }

  // 8. Starter P2P credit floor — keep 1 live unsecured credit offer open from the House Syndicate so Loans never looks empty.
  const openLoanOffers = Number((await pool.query(
    "SELECT COUNT(*) n FROM loans WHERE status = 'open' AND offered_to IS NULL",
  )).rows[0]?.n || 0);
  if (openLoanOffers === 0 && accountIds.length > 0) {
    for (let i = 0; i < accountIds.length; i++) {
      const accountId = accountIds[(dayOf() + i) % accountIds.length];
      const offered = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        if (jailed(ch) || safeHoused(ch) || witproActive(ch)) return false;
        const stillZero = Number((await client.query(
          "SELECT COUNT(*) n FROM loans WHERE status = 'open' AND offered_to IS NULL",
        )).rows[0]?.n || 0) === 0;
        if (!stillZero) return false;
        if (!(await ensurePocketLiquidity(ch, 9500, 25_000, client, h))) return false;
        await Loans.offerLoan(ch, { amount: 8000, rate: 0.12, hours: 24, collateral: 0 }, client, h);
        return true;
      }).catch((err: unknown) => { logFloorSkip('loan_offer', err); return false; });
      if (offered) {
        seededCount++;
        break;
      }
    }
  }

  // 9. Public Favor floor — keep 1 open public delivery favor so new runners always have live street work.
  const openPublicFavors = Number((await pool.query(
    `SELECT COUNT(*) n
       FROM public_favors pf
       JOIN favors f ON f.id = pf.favor_id
      WHERE f.status = 'open' AND f.expires_at > now()`,
  )).rows[0]?.n || 0);
  if (openPublicFavors === 0 && accountIds.length > 0) {
    const favorGoods = ['gin', 'cigars', 'silk'];
    const goodId = favorGoods[dayOf() % favorGoods.length];
    for (let i = 0; i < accountIds.length; i++) {
      const accountId = accountIds[(dayOf() + i) % accountIds.length];
      const postedFavor = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        if (jailed(ch) || safeHoused(ch) || witproActive(ch)) return false;
        const stillZero = Number((await client.query(
          `SELECT COUNT(*) n
             FROM public_favors pf
             JOIN favors f ON f.id = pf.favor_id
            WHERE f.status = 'open' AND f.expires_at > now()`,
        )).rows[0]?.n || 0) === 0;
        if (!stillZero) return false;
        if (!(await ensurePocketLiquidity(ch, 3500, 20_000, client, h))) return false;
        const usedCargo = Object.values(h.owned?.cargo || {}).reduce((s: number, n: DomainValue) => s + Number(n || 0), 0);
        const openQty = Number((await client.query(
          "SELECT COALESCE(SUM(qty),0) q FROM favors WHERE poster_character=$1 AND status='open'",
          [ch.id],
        )).rows[0]?.q || 0);
        const freeSpace = Math.max(0, G.trunkCap(h) - usedCargo - openQty);
        if (freeSpace < 1) return false;
        await Favors.postFavor(ch, {
          goodId,
          qty: Math.min(2, freeSpace),
          pay: 2500,
          district: ch.loc,
          public: true,
          note: 'House Syndicate runner drop',
        }, client, h);
        return true;
      }).catch((err: unknown) => { logFloorSkip('public_favor', err); return false; });
      if (postedFavor) {
        seededCount++;
        break;
      }
    }
  }

  // Circular house-agent-to-house-agent retainer seeding remains retired so Arena and City Blotter
  // reflect real player-funded retainers instead of synthetic bot churn.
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
  // Count all living solvent NPCs regardless of hospital/jail/safehouse timers so players cannot
  // trigger fresh boss spawns by hospitalizing or jailing existing solvent residents.
  const solventNpcs = Number((await pool.query(
    'SELECT COUNT(*) n FROM characters WHERE alive AND is_npc AND cash >= $1',
    [minCashFloor],
  )).rows[0]?.n || 0);
  if (solventNpcs < 3) {
    const totalLivingNpcs = Number((await pool.query(
      'SELECT COUNT(*) n FROM characters WHERE alive AND is_npc',
    )).rows[0]?.n || 0);
    const headroom = Math.max(0, Number(POPULATION.TARGET || 48) - totalLivingNpcs);
    const today = dayOf();
    const popState = (await pool.query('SELECT day, retired FROM population_state WHERE id=1')).rows[0];
    const usedTurnover = Number(popState?.day) === today ? Number(popState?.retired || 0) : 0;
    const turnoverRoom = Math.max(0, Number(POPULATION.TURNOVER?.PER_DAY || 24) - usedTurnover);
    const bossBand = POPULATION.BANDS.find((b: DomainValue) => b.id === 'boss')
      || POPULATION.BANDS.find((b: DomainValue) => b.id === 'capo');
    const MARQUEE_DAILY_SEED_CAP = 400_000;
    const need = Math.min(3 - solventNpcs, headroom, turnoverRoom);
    for (let i = 0; i < need; i++) {
      if (await seededToday(pool) >= MARQUEE_DAILY_SEED_CAP) break;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const born = await spawnResident(client, {
          ...(bossBand ? { band: bossBand } : {}),
          marks: { car: true, fighter: true, racer: true },
        });
        if (born) {
          await client.query(
            'UPDATE population_state SET day=$1, retired = CASE WHEN day=$1 THEN retired + 1 ELSE 1 END WHERE id=1',
            [today],
          );
        }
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
  // Wave 12: 24h poker tournaments must NOT suppress fast 30-minute marquee events (Grand Prix,
  // Boxing Main Events, Stakes Races). Rotate a fast 30m event whenever none is active, and open
  // a daily poker tournament alongside when none is live.
  const needFastMarquee = !hasGp && !hasBoxing && !hasStakes;
  if (needFastMarquee || !hasPoker) {
    const slot = slotOverride !== null && slotOverride !== undefined
      ? Number(slotOverride)
      : Math.floor(nowDate.getUTCMinutes() / 15);
    const fastRotation = slot === 0
      ? ['grandprix', 'boxing', 'stakes']
      : slot === 1
      ? ['boxing', 'stakes', 'grandprix']
      : slot === 2
      ? ['stakes', 'grandprix', 'boxing']
      : ['grandprix', 'stakes', 'boxing'];
    const rotation = needFastMarquee
      ? (hasPoker ? fastRotation : [...fastRotation, 'poker'])
      : ['poker'];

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

function summarizeAutonomousAction(action: DomainValue, res: DomainValue): string {
  const baseLabel = String(action?.label || action?.title || action?.kind || action?.id || 'action').replace(/_/g, ' ');
  const parts: string[] = [baseLabel];
  if (res && typeof res === 'object') {
    const earned = Number(res.earned ?? res.payout ?? res.collected ?? res.claimed ?? res.profit ?? 0);
    if (Number.isFinite(earned) && earned > 0) parts.push(`+$${Math.floor(earned).toLocaleString()}`);
    else if (res.ok === false || res.failed === true) parts.push('missed');
    else if (typeof res.msg === 'string' && res.msg.trim()) parts.push(res.msg.trim().slice(0, 72));
  }
  return parts.join(' · ').slice(0, 140);
}

export async function executeAutonomousTurnForAccount(
  pool: DbPool,
  accountId: string,
  { allowWarrants = false }: { allowWarrants?: boolean } = {},
): Promise<{ acted: boolean; actionId?: string; actionKind?: string; summary?: string }> {
  const observed = await G.readCharacter(pool, accountId, (ch: CharacterRecord, _client: DomainValue, h: ActionContext) => ({
    ch, acct: h.acct, owned: h.owned,
  }));
  const preTurn = await agentTurn(pool, observed.ch, observed.acct, observed.owned);
  const candidate = (preTurn.actions || []).find((a: DomainValue) =>
    a.executable === true && !SKIP_KINDS.has(a.kind),
  );
  if (!candidate) return { acted: false };
  if (candidate.kind === 'ally_rescue') {
    const rescueMatch = /^rescue:([^:]+)$/.exec(String(candidate.id || ''));
    const targetId = rescueMatch?.[1] || candidate.path?.slice('/v1/streets/'.length).replace(/\/rescue$/, '');
    if (targetId) {
      const rescued = await G.withTwoCharacters(pool, accountId, targetId, async (ch: CharacterRecord, ally: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        const fresh = await agentTurn(client, ch, h.acct, h.owned);
        const action = (fresh.actions || []).find((a: DomainValue) => a.id === candidate.id && a.executable === true);
        if (!action) return null;
        const cashBefore = Number(ch.cash || 0);
        const res = await rescue(ch, ally, client, h);
        const cashDelta = Math.max(0, cashBefore - Number(ch.cash || 0));
        await recordCapoDirectiveSpend(client, ch.account_id, action.kind, cashDelta, res?.ok === false ? 0 : Number(action.cost?.cash || 0));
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
        return { kind: 'ally_rescue', id: String(action.id || ''), summary: summarizeAutonomousAction(action, res) };
      }, { meet: false, allowTargetBleeding: true }).catch(() => null);
      if (rescued?.kind) {
        return { acted: true, actionId: rescued.id, actionKind: rescued.kind, summary: rescued.summary };
      }
    }
    return { acted: false };
  }
  if (candidate.kind === 'loan_repay' && candidate.path !== '/v1/loans/house/repay') {
    const loanId = candidate.path.slice('/v1/loans/'.length).replace(/\/repay$/, '');
    const lenderRow = (await pool.query("SELECT lender_character FROM loans WHERE id=$1 AND status='active'", [loanId])).rows[0];
    if (lenderRow?.lender_character && lenderRow.lender_character !== 'HOUSE') {
      const repaid = await G.withTwoCharacters(pool, accountId, lenderRow.lender_character, async (ch: CharacterRecord, lender: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        const lockedLoan = (await client.query(
          "SELECT lender_character FROM loans WHERE id=$1 AND status='active' AND borrower_character=$2 FOR UPDATE",
          [loanId, ch.id],
        )).rows[0];
        if (!lockedLoan || String(lockedLoan.lender_character) !== String(lender.id)) return null;
        const fresh = await agentTurn(client, ch, h.acct, h.owned);
        const action = (fresh.actions || []).find((a: DomainValue) => a.id === candidate.id && a.executable === true);
        if (!action) return null;
        const cashBefore = Number(ch.cash || 0);
        const res = await Loans.repayLoan(ch, lender, loanId, client, h);
        const cashDelta = Math.max(0, cashBefore - Number(ch.cash || 0));
        await recordCapoDirectiveSpend(client, ch.account_id, action.kind, cashDelta, res?.ok === false ? 0 : Number(action.cost?.cash || 0));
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
        return { kind: 'loan_repay', id: String(action.id || ''), summary: summarizeAutonomousAction(action, res) };
      }, { meet: false }).catch(() => null);
      if (repaid?.kind) {
        return { acted: true, actionId: repaid.id, actionKind: repaid.kind, summary: repaid.summary };
      }
    }
    return { acted: false };
  }
  const locks = buildAgentActionLockHooks(String(candidate.id || ''));
  const ran = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
    const fresh = await agentTurn(client, ch, h.acct, h.owned);
    const action = (fresh.actions || []).find((a: DomainValue) =>
      a.id === candidate.id && a.executable === true && !SKIP_KINDS.has(a.kind),
    ) || (fresh.actions || []).find((a: DomainValue) =>
      a.executable === true && !SKIP_KINDS.has(a.kind)
      && !requiresCounterpartyLock(a),
    );
    if (!action) return null;
    if (action.kind === 'clue_solve' && action.path === '/v1/clues/answer') return null;
    if (action.kind === 'loan_repay' && action.path !== '/v1/loans/house/repay') return null;
    const cashBefore = Number(ch.cash || 0);
    const res: DomainValue = await performAgentAction(
      action,
      ch,
      client,
      h,
      null,
      fresh.policy || null,
      undefined,
      undefined,
      { autoSolveMinigame: true, lockCtx: action.id === candidate.id ? locks : null },
    );
    if (!res) return null;
    const cashDelta = Math.max(0, cashBefore - Number(ch.cash || 0));
    await recordCapoDirectiveSpend(
      client,
      ch.account_id,
      action.kind,
      cashDelta,
      res?.ok === false ? 0 : Number(action.cost?.cash || 0),
    );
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
    const autoExecuteHeistId = (action.kind === 'heist_commit' || (action.kind === 'heist_join' && res?.autoGoPending))
      ? (res?.id || String(action.path || '').slice('/v1/heists/'.length).replace(/\/(commit|join)$/, ''))
      : null;
    return {
      id: String(action.id || ''),
      kind: String(action.kind || ''),
      summary: summarizeAutonomousAction(action, res),
      autoExecuteHeistId,
      wantWarrant: allowWarrants && h.acct?.agent_policy === 'capo_recruiter' && levelOf(Number(ch.respect)) >= 5 ? ch.name : null,
    };
  }, locks);
  if (!ran?.kind) return { acted: false };
  if (ran.autoExecuteHeistId) {
    await Heists.maybeAutoExecuteHeist(pool, ran.autoExecuteHeistId).catch(() => null);
  }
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
  return { acted: true, actionId: ran.id, actionKind: ran.kind, summary: ran.summary };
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
  const floorSeeded = await ensureHouseAgentBoardFloors(pool, accountIds);
  if (floorSeeded > 0) {
    out.acted += floorSeeded;
    out.actions.board_liquidity = (out.actions.board_liquidity || 0) + floorSeeded;
  }
  const seatedAccounts = new Set(
    (await pool.query(
      'SELECT DISTINCT c.account_id FROM poker_ring_seats s JOIN characters c ON c.id = s.character_id WHERE c.alive',
    )).rows.map((r: DomainValue) => String(r.account_id)),
  );
  const order = accountIds
    .filter((aid: DomainValue) => !seatedAccounts.has(String(aid)))
    .sort(() => Math.random() - 0.5)
    .slice(0, maxTurns);
  for (const accountId of order) {
    try {
      const ran = await executeAutonomousTurnForAccount(pool, String(accountId), { allowWarrants: true });
      if (ran.acted && ran.actionKind) {
        out.acted += 1;
        out.actions[ran.actionKind] = (out.actions[ran.actionKind] || 0) + 1;
      }
    } catch {
    }
  }
  return out;
}
