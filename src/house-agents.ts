import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE HOUSE AGENT SYNDICATE — four durable, labeled autonomous agents (`agent_flag = true`)
import crypto from 'node:crypto';
import * as G from './game.ts';
import * as E from './economy.ts';
import * as K from './kitchen.ts';
import * as W from './growth.ts';
import * as Business from './business.ts';
import * as Career from './career.ts';
import * as Convoy from './convoy.ts';
import * as Crew from './crew.ts';
import * as Heists from './heists.ts';
import * as Loans from './loans.ts';
import * as Market from './market.ts';
import * as Skills from './skills.ts';
import * as Syndicate from './syndicate.ts';
import * as Territory from './territory.ts';
import { agentTurn } from './agentturn.ts';
import { DISTRICTS, LOAN, dayOf, jailed, levelOf, safeHoused } from './rules.ts';

export const HOUSE_ROSTER = Object.freeze([
  { subject: 'house_agent:conti', name: 'Calculator Conti', policy: 'syndicate_banker', loc: 'neon' },
  { subject: 'house_agent:bellini', name: 'Axle Bellini', policy: 'quartermaster_smuggler', loc: 'docks' },
  { subject: 'house_agent:moretti', name: 'Whisper Moretti', policy: 'capo_recruiter', loc: 'cathedral' },
  { subject: 'house_agent:gallo', name: 'Clockwork Gallo', policy: 'conservative_earner', loc: 'foundry' },
]);

const SKIP_KINDS = new Set([
  'depot_restock', 'depot_receive', 'depot_travel',
  'delivery_accept', 'delivery_buy', 'delivery_depot_buy', 'delivery_travel', 'delivery_deliver',
  'loan_repay',
]);

async function executeHouseAction(action: DomainValue, ch: CharacterRecord, client: PoolClientLike, h: ActionContext, policy: DomainValue) {
  const tail = (prefix: DomainValue) => action.path.startsWith(prefix) ? action.path.slice(prefix.length) : '';
  switch (action.kind) {
    case 'crime':
      return G.doCrime(ch, tail('/v1/crimes/'), client, h, action.body?.approach || 'standard');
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
        [crypto.randomUUID(), acctRow.id, chosenName, Math.floor(dayOf() / 28), loc],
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

export async function runHouseAgents(pool: DbPool, { maxTurns = 2 }: DomainValue = {}) {
  if ((process.env.POPULATION_OFF || 'off') === 'on') return { acted: 0, actions: {} };
  const accountIds: DomainValue[] = [];
  for (const spec of HOUSE_ROSTER) {
    accountIds.push(await ensureOneHouseAgent(pool, spec));
  }
  const out: DomainValue = { roster: accountIds.length, acted: 0, actions: {} };
  await seedUnderworldContractIfEmpty(pool);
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
        a.executable === true && !SKIP_KINDS.has(a.kind) && !a.minigame?.required,
      );
      if (!candidate) continue;
      const locks = Crew.agentActionLockHooks(candidate.id);
      const ran = await G.withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        const fresh = await agentTurn(client, ch, h.acct, h.owned);
        const action = (fresh.actions || []).find((a: DomainValue) =>
          a.id === candidate.id && a.executable === true && !SKIP_KINDS.has(a.kind) && !a.minigame?.required,
        ) || (fresh.actions || []).find((a: DomainValue) =>
          a.executable === true && !SKIP_KINDS.has(a.kind) && !a.minigame?.required
          && !String(a.id || '').startsWith('organization:crew:'),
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
  return out;
}
