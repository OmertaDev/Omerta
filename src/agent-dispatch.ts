import {
  assertNever,
  err,
  ok,
  type ActionContext,
  type AgentDispatchCommand,
  type CharacterRecord,
  type DomainRow,
  type DomainValue,
  type PoolClientLike,
  type Result,
} from './types.ts';
import * as Auction from './auction.ts';
import * as Book from './book.ts';
import * as Boxing from './boxing.ts';
import * as Business from './business.ts';
import * as Career from './career.ts';
import * as Clues from './clues.ts';
import * as Commission from './commission.ts';
import * as Convoy from './convoy.ts';
import * as Corner from './corner.ts';
import * as Crew from './crew.ts';
import * as Duels from './duels.ts';
import * as Dynasty from './dynasty.ts';
import * as E from './economy.ts';
import * as Estate from './estate.ts';
import * as Favors from './favors.ts';
import * as G from './game.ts';
import * as Heists from './heists.ts';
import * as HotLoot from './hotloot.ts';
import * as Hustle from './hustle.ts';
import * as K from './kitchen.ts';
import * as Law from './law.ts';
import * as Loans from './loans.ts';
import * as Market from './market.ts';
import * as Mastery from './mastery.ts';
import * as Mega from './megaproject.ts';
import * as Pass from './pass.ts';
import * as Pen from './pen.ts';
import * as Port from './port.ts';
import * as PrimeTime from './primetime.ts';
import * as Races from './races.ts';
import * as S from './social.ts';
import { preLockWarBookBettorsForGangs } from './social/gangs.ts';
import * as Skills from './skills.ts';
import * as Sov from './sov.ts';
import * as Speakeasy from './speakeasy.ts';
import * as Stable from './stable.ts';
import * as Syndicate from './syndicate.ts';
import * as Territory from './territory.ts';
import * as Underworld from './underworld.ts';
import * as W from './growth.ts';
import * as World from './world.ts';
import { crimeChallenge, crimeRequiresMinigame, verifyCrimeMinigame } from './crime-minigame.ts';
import { createFlashpointCoopLockHooks, joinFlashpointCoop } from './flashpoints.ts';
import { castReferendumVote } from './referendum.ts';
import { cashAuctionLotOf } from './rules.ts';

export type ExtendedAgentDispatchCommand = AgentDispatchCommand
  | { kind: 'corner_claim'; slot: number }
  | { kind: 'boxing_exhibition'; fighter: string; tier: string; style?: string }
  | { kind: 'boxing_train'; fighter: string; stat: string }
  | { kind: 'stable_circuit'; racerId: string; meet: string; tactic?: string }
  | { kind: 'stable_train'; racerId: string; stat: string }
  | { kind: 'speakeasy_collect' }
  | { kind: 'speakeasy_stock'; districtId: string; goodId: string }
  | { kind: 'clue_dig' }
  | { kind: 'clue_answer'; step: number; answerId: string }
  | { kind: 'pen_work' }
  | { kind: 'pen_cards'; risk?: string }
  | { kind: 'dynasty_crown' }
  | { kind: 'estate_upgrade'; currency: 'cash' | 'omr' }
  | { kind: 'estate_gala'; currency: 'cash' | 'omr' }
  | { kind: 'cash_auction_bid'; amount: number }
  | { kind: 'commission_stipend'; amount: number }
  | { kind: 'hotloot_insure' }
  | { kind: 'underworld_errand'; npcId: string }
  | { kind: 'worldgraph_mystery_step'; graphId: string; nodeId: string; interactionId?: string }
  | { kind: 'city_encounter_start'; drillId: string }
  | { kind: 'city_encounter_act'; encounterId: string; move: string }
  | { kind: 'business_stock'; businessId: string; goodId?: string; drugId?: string }
  | { kind: 'business_stock_ally'; businessId: string; goodId?: string; drugId?: string }
  | { kind: 'megaproject_cash'; amount: number }
  | { kind: 'business_produce'; businessId: string; recipe: string; goodId?: string }
  | { kind: 'territory_op'; district: string }
  | { kind: 'sov_collect' }
  | { kind: 'loan_collect'; loanId: string }
  | { kind: 'loan_collection_bounty'; loanId: string; amount?: number; bountyKind: 'kill' | 'hospitalize' }
  | { kind: 'loan_fund_request'; requestId: string }
  | { kind: 'loan_buy_paper'; loanId: string }
  | { kind: 'book_claim'; chapterId: string }
  | { kind: 'pass_claim' }
  | { kind: 'hotloot_upgrade'; lootId: string; catalystLootId?: string; useMaterials?: boolean }
  | { kind: 'hotloot_salvage_bulk'; maxTier: 'common' | 'uncommon' }
  | { kind: 'hotloot_market_buy'; listingId: string }
  | { kind: 'workshop_craft_mod'; modId: string; useCargo?: boolean; goodId?: string }
  | { kind: 'workshop_catalyst'; mode: string; drugId?: string; carId?: string }
  | { kind: 'worldgraph_craft'; recipeId: string }
  | { kind: 'worldgraph_repair'; itemId: string }
  | { kind: 'wg_market_list'; templateId: string; qty: number; price: number }
  | { kind: 'wg_market_buy'; listingId: string }
  | { kind: 'wg_market_tool_list'; itemId: string; price: number }
  | { kind: 'wg_market_tool_buy'; listingId: string }
  | { kind: 'wg_market_fill'; orderId: string; qty: number }
  | { kind: 'skill_diary_claim'; district: string; tier: string }
  | { kind: 'referendum_vote'; proposalId: string; choice: string }
  | { kind: 'gang_war_action'; actionId: string }
  | { kind: 'sov_upkeep' }
  | { kind: 'sov_fortify'; district: string }
  | { kind: 'commission_vote'; decree: string }
  | { kind: 'commission_ordinance'; ordinance: string }
  | { kind: 'world_raid_join'; raidId: string }
  | { kind: 'heist_standby'; ready: boolean }
  | { kind: 'gang_charter'; charter: string }
  | { kind: 'gang_tribute'; amount: number }
  | { kind: 'territory_establish'; district: string; racketKind: string }
  | { kind: 'territory_upgrade'; district: string }
  | { kind: 'megaproject_treasury'; amount: number }
  | { kind: 'turf_skirmish'; district: string };

export const welsherDebtsLockHooks = {
  beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
    const me = (await client.query(
      'SELECT id, welsher_debt, welsher_lender FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [accountId],
    )).rows[0] as { id?: string; welsher_debt?: number; welsher_lender?: string | null } | undefined;
    if (!me || !(Number(me.welsher_debt || 0) > 0)) return null;
    const wdRows = (await client.query(
      "SELECT DISTINCT lender_id FROM welsher_debts WHERE borrower_id=$1 AND amount > 0 AND lender_id <> 'HOUSE'",
      [me.id],
    )).rows as Array<{ lender_id?: string | null }>;
    const ids = [...new Set([
      String(me.id),
      ...wdRows.map((r) => (r.lender_id ? String(r.lender_id) : '')),
      ...(me.welsher_lender && me.welsher_lender !== 'HOUSE' ? [String(me.welsher_lender)] : []),
    ].filter(Boolean))].sort();
    for (const cid of ids) {
      await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
    }
    return null;
  },
};

export interface AgentActionLockHooks {
  [key: string]: unknown;
  beforeCharacterLock?: (client: PoolClientLike, accountId: string) => Promise<DomainValue>;
  afterAccountLock?: (client: PoolClientLike, accountId: string, character: DomainValue, prelockState: DomainValue) => Promise<DomainValue>;
  prelocked?: Set<string>;
  prelockedAccounts?: Set<string>;
  flashpointSlot?: number;
}

export const collectWarBondLockHooks = ({
  includeBusinesses = false,
  includeOwnGang = false,
  includeWelsher = true,
} = {}): AgentActionLockHooks => {
  const prelocked = new Set<string>();
  return {
    prelocked,
    beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
      prelocked.clear();
      const me = (await client.query(
        'SELECT id, welsher_debt, welsher_lender FROM characters WHERE account_id=$1 AND alive LIMIT 1',
        [accountId],
      )).rows[0] as { id?: string; welsher_debt?: number; welsher_lender?: string | null } | undefined;
      if (!me) return null;
      const charIds: string[] = [String(me.id)];
      if (includeWelsher && Number(me.welsher_debt || 0) > 0) {
        const wdRows = (await client.query(
          "SELECT DISTINCT lender_id FROM welsher_debts WHERE borrower_id=$1 AND amount > 0 AND lender_id <> 'HOUSE'",
          [me.id],
        )).rows as Array<{ lender_id?: string | null }>;
        for (const r of wdRows) if (r.lender_id) charIds.push(String(r.lender_id));
        if (me.welsher_lender && me.welsher_lender !== 'HOUSE') charIds.push(String(me.welsher_lender));
      }
      const gangIds = new Set<string>();
      if (includeOwnGang) {
        const ownGang = (await client.query(
          'SELECT gang_id FROM gang_members WHERE character_id=$1 LIMIT 1',
          [me.id],
        )).rows[0]?.gang_id;
        if (ownGang) gangIds.add(String(ownGang));
      }
      if (includeBusinesses) {
        const bizRows = (await client.query(
          'SELECT DISTINCT district FROM businesses WHERE character_id=$1',
          [me.id],
        )).rows as Array<{ district?: string | null }>;
        const dists = bizRows.map((r) => String(r.district || 'docks'));
        if (dists.length) {
          const dRows = (await client.query(
            'SELECT DISTINCT holder_gang FROM districts WHERE id = ANY($1::text[]) AND holder_gang IS NOT NULL',
            [dists],
          )).rows as Array<{ holder_gang?: string | null }>;
          for (const d of dRows) if (d.holder_gang) gangIds.add(String(d.holder_gang));
        }
      }
      if (gangIds.size) {
        const bonds = (await client.query(
          "SELECT holder_character, holder_account FROM gang_war_bonds WHERE gang_id = ANY($1::text[]) AND status='active'",
          [[...gangIds]],
        )).rows as Array<{ holder_character?: string | null; holder_account?: string | null }>;
        for (const b of bonds) {
          if (b.holder_character) {
            charIds.push(String(b.holder_character));
          } else if (b.holder_account) {
            const row = (await client.query(
              'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
              [b.holder_account],
            )).rows[0] as { id?: string } | undefined;
            if (row?.id) charIds.push(String(row.id));
          }
        }
      }
      const uniqueIds = [...new Set(charIds.filter(Boolean))].sort();
      for (const cid of uniqueIds) {
        await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        prelocked.add(cid);
      }
      return { lockedIds: uniqueIds };
    },
  };
};

export function createConvoyCollectLockHooks(convoyId: string): AgentActionLockHooks {
  const prelocked = new Set<string>();
  return {
    prelocked,
    beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
      prelocked.clear();
      const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
      const ctRow = convoyId
        ? (await client.query('SELECT escort_id FROM convoy_contracts WHERE convoy_id=$1', [convoyId])).rows[0] as { escort_id?: string | null } | undefined
        : null;
      const ids = [...new Set([meRow?.id, ctRow?.escort_id].filter((x): x is string => Boolean(x)).map(String))].sort();
      for (const cid of ids) {
        await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        prelocked.add(cid);
      }
      return { lockedIds: ids };
    },
  };
}

export function createLoanBountyLockHooks(loanId: string): AgentActionLockHooks {
  const prelocked = new Set<string>();
  return {
    prelocked,
    beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
      prelocked.clear();
      const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
      const loanRow = loanId
        ? (await client.query('SELECT borrower_character FROM loans WHERE id=$1', [loanId])).rows[0] as { borrower_character?: string | null } | undefined
        : null;
      const targetId = loanRow?.borrower_character ? String(loanRow.borrower_character) : null;
      const extra: string[] = [];
      if (targetId) {
        extra.push(targetId);
        const expired = (await client.query(
          `SELECT DISTINCT bc.contributor
             FROM bounty_contributors bc
             JOIN bounties b ON b.target_character = bc.target_character AND b.kind = bc.kind
            WHERE bc.target_character = $1
              AND NOT bc.funder_gang
              AND bc.contributor <> 'HOUSE'
              AND b.expires_at IS NOT NULL AND b.expires_at <= now()`,
          [targetId],
        )).rows as Array<{ contributor?: string | null }>;
        for (const r of expired) if (r.contributor) extra.push(String(r.contributor));
      }
      const ids = [...new Set([meRow?.id, ...extra].filter((x): x is string => Boolean(x)).map(String))].sort();
      for (const cid of ids) {
        await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        prelocked.add(cid);
      }
      return { lockedIds: ids };
    },
  };
}

export function buildAgentActionLockHooks(actionId: string): AgentActionLockHooks | null {
  const crewHooks = Crew.agentActionLockHooks(actionId);
  if (crewHooks) return crewHooks as AgentActionLockHooks;

  if (actionId.startsWith('cash_auction:bid:')) {
    const prelocked = new Set<string>();
    return {
      prelocked,
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        prelocked.clear();
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
        const spec = cashAuctionLotOf();
        const liveLot = (await client.query(
          "SELECT bidder_character FROM cash_auctions WHERE lot_id=$1 AND status='live'",
          [spec.lotId],
        )).rows[0] as { bidder_character?: string } | undefined;
        const ids = [...new Set([meRow?.id, liveLot?.bidder_character].filter((x): x is string => Boolean(x)).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelocked.add(cid);
        }
        return { lockedIds: ids };
      },
    };
  }

  const convoyCollectMatch = /^convoy:([^:]+):collect$/.exec(actionId) || /^convoy:collect:([^:]+)$/.exec(actionId);
  if (convoyCollectMatch) {
    return createConvoyCollectLockHooks(convoyCollectMatch[1]);
  }

  const loanBountyMatch = /^loan:bounty:([^:]+)$/.exec(actionId);
  if (loanBountyMatch) {
    return createLoanBountyLockHooks(loanBountyMatch[1]);
  }

  const b2bFillMatch = /^b2b:fill:([^:]+)$/.exec(actionId);
  if (b2bFillMatch) {
    const prelocked = new Set<string>();
    return {
      prelocked,
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        prelocked.clear();
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
        const ordRow = (await client.query(
          "SELECT buyer_account FROM business_b2b_orders WHERE id=$1 AND status='open' AND buyer_account <> $2",
          [b2bFillMatch[1], accountId],
        )).rows[0] as { buyer_account?: string } | undefined;
        const buyerRow = ordRow?.buyer_account
          ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [ordRow.buyer_account])).rows[0] as { id?: string } | undefined
          : null;
        const ids = [...new Set([meRow?.id, buyerRow?.id].filter((x): x is string => Boolean(x)).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelocked.add(cid);
        }
        return { lockedIds: ids };
      },
    };
  }

  const retainerFillMatch = /^retainer:fulfill:([^:]+)$/.exec(actionId);
  if (retainerFillMatch) {
    const prelocked = new Set<string>();
    return {
      prelocked,
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        prelocked.clear();
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
        const retRow = (await client.query(
          "SELECT employer_account FROM agent_retainers WHERE id=$1 AND status='open' AND employer_account <> $2",
          [retainerFillMatch[1], accountId],
        )).rows[0] as { employer_account?: string } | undefined;
        const empRow = retRow?.employer_account
          ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [retRow.employer_account])).rows[0] as { id?: string } | undefined
          : null;
        const ids = [...new Set([meRow?.id, empRow?.id].filter((x): x is string => Boolean(x)).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelocked.add(cid);
        }
        return { lockedIds: ids };
      },
    };
  }

  if (/^flashpoint:coop:([a-z]+)$/.test(actionId)) {
    const fp = createFlashpointCoopLockHooks();
    return {
      prelocked: fp.lockedIds,
      flashpointSlot: fp.slot,
      beforeCharacterLock: fp.beforeCharacterLock,
    };
  }

  const favorRunMatch = /^favor:run:([^:]+)$/.exec(actionId);
  if (favorRunMatch) {
    const prelocked = new Set<string>();
    return {
      prelocked,
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        prelocked.clear();
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
        const fRow = (await client.query("SELECT poster_character FROM favors WHERE id=$1 AND status='open'", [favorRunMatch[1]])).rows[0] as { poster_character?: string } | undefined;
        const ids = [...new Set([meRow?.id, fRow?.poster_character].filter((x): x is string => Boolean(x)).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelocked.add(cid);
        }
        return { lockedIds: ids };
      },
    };
  }

  const hotLootMarketBuyMatch = /^hotloot:market:buy:([^:]+)$/.exec(actionId);
  if (hotLootMarketBuyMatch) {
    const prelocked = new Set<string>();
    return {
      prelocked,
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        prelocked.clear();
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
        const lRow = (await client.query('SELECT seller_character_id FROM hot_loot_listings WHERE id=$1', [hotLootMarketBuyMatch[1]])).rows[0] as { seller_character_id?: string } | undefined;
        const ids = [...new Set([meRow?.id, lRow?.seller_character_id].filter((x): x is string => Boolean(x)).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelocked.add(cid);
        }
        return { lockedIds: ids };
      },
    };
  }

  const wgMarketBuyMatch = /^wg:market:buy:([^:]+)$/.exec(actionId);
  if (wgMarketBuyMatch) {
    const prelocked = new Set<string>();
    return {
      prelocked,
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        prelocked.clear();
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
        const lRow = (await client.query('SELECT seller_account_id FROM wg_market_listings WHERE id=$1', [wgMarketBuyMatch[1]])).rows[0] as { seller_account_id?: string } | undefined;
        const sellerChar = lRow?.seller_account_id
          ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive ORDER BY id LIMIT 1', [lRow.seller_account_id])).rows[0] as { id?: string } | undefined
          : null;
        const ids = [...new Set([meRow?.id, sellerChar?.id].filter((x): x is string => Boolean(x)).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelocked.add(cid);
        }
        return { lockedIds: ids };
      },
    };
  }

  const wgMarketToolBuyMatch = /^wg:market:tool:buy:([^:]+)$/.exec(actionId);
  if (wgMarketToolBuyMatch) {
    const prelocked = new Set<string>();
    return {
      prelocked,
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        prelocked.clear();
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
        const lRow = (await client.query('SELECT seller_account_id FROM wg_tool_listings WHERE id=$1', [wgMarketToolBuyMatch[1]])).rows[0] as { seller_account_id?: string } | undefined;
        const sellerChar = lRow?.seller_account_id
          ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive ORDER BY id LIMIT 1', [lRow.seller_account_id])).rows[0] as { id?: string } | undefined
          : null;
        const ids = [...new Set([meRow?.id, sellerChar?.id].filter((x): x is string => Boolean(x)).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelocked.add(cid);
        }
        return { lockedIds: ids };
      },
    };
  }

  const stockAllyMatch = /^business:stock-ally:([^:]+)$/.exec(actionId);
  if (stockAllyMatch) {
    const prelocked = new Set<string>();
    return {
      prelocked,
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        prelocked.clear();
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
        const bRow = (await client.query('SELECT character_id FROM businesses WHERE id=$1', [stockAllyMatch[1]])).rows[0] as { character_id?: string } | undefined;
        const ids = [...new Set([meRow?.id, bRow?.character_id].filter((x): x is string => Boolean(x)).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelocked.add(cid);
        }
        return { lockedIds: ids };
      },
    };
  }

  if (actionId === 'gang:tribute:seat' || actionId.startsWith('gang:tribute:')) {
    const prelocked = new Set<string>();
    const prelockedAccounts = new Set<string>();
    return {
      prelocked,
      prelockedAccounts,
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        prelocked.clear();
        prelockedAccounts.clear();
        const locked = await preLockWarBookBettorsForGangs(client, [], accountId, [], prelockedAccounts);
        for (const cid of locked) prelocked.add(cid);
        return { lockedIds: [...locked] };
      },
    };
  }

  if (actionId.startsWith('gang:war:action:')) {
    const prelocked = new Set<string>();
    const prelockedAccounts = new Set<string>();
    return {
      prelocked,
      prelockedAccounts,
      beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
        prelocked.clear();
        prelockedAccounts.clear();
        const me = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
        if (!me?.id) return null;
        const gm = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [me.id])).rows[0] as { gang_id?: string } | undefined;
        if (!gm?.gang_id) return null;
        const gRow = (await client.query('SELECT cartel_war_id FROM gangs WHERE id=$1', [gm.gang_id])).rows[0] as { cartel_war_id?: string | null } | undefined;
        if (!gRow?.cartel_war_id) return null;
        const mvpRows = (await client.query(
          `SELECT fwc.character_id, c.account_id
             FROM family_war_contributions fwc
             JOIN characters c ON c.id = fwc.character_id AND c.alive
            WHERE fwc.war_id=$1 AND fwc.gang_id=$2`,
          [gRow.cartel_war_id, gm.gang_id],
        )).rows as Array<{ character_id?: string; account_id?: string }>;
        const charIds = [...new Set([String(me.id), ...mvpRows.map((r) => String(r.character_id || '')).filter(Boolean)])].sort();
        const acctIds = [...new Set([String(accountId), ...mvpRows.map((r) => String(r.account_id || '')).filter(Boolean)])].sort();
        for (const cid of charIds) {
          await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelocked.add(cid);
        }
        for (const aid of acctIds) {
          await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
          prelockedAccounts.add(aid);
        }
        return { lockedIds: charIds };
      },
    };
  }

  if (actionId === 'bank:deposit') return welsherDebtsLockHooks;
  if (actionId === 'business:collect' || actionId.startsWith('business:upgrade:') || actionId.startsWith('business:stock:')) {
    return collectWarBondLockHooks({ includeBusinesses: true, includeWelsher: true });
  }
  if (actionId === 'syndicate:rounds') {
    const hooks = Syndicate.createSyndicateRoundsLockHooks();
    return {
      prelocked: hooks.prelockedCharIds,
      beforeCharacterLock: hooks.beforeCharacterLock,
    };
  }
  if (actionId === 'territory:collect' || actionId.startsWith('territory:upgrade:')) {
    return collectWarBondLockHooks({ includeOwnGang: true, includeWelsher: false });
  }
  return null;
}

export function parseAgentDispatchCommand(
  action: DomainRow,
  policy: DomainRow | null,
  minigame?: DomainValue,
  clueAnswer?: string,
): Result<ExtendedAgentDispatchCommand, 'unsupported_agent_action'> {
  const path = String(action.path || '');
  const tail = (prefix: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : '');
  switch (String(action.kind)) {
    case 'crime':
      return ok({ kind: 'crime', crimeId: tail('/v1/crimes/'), approach: action.body?.approach, puzzle: action.body?.puzzle, minigame });
    case 'business_buy':
      return ok({ kind: 'business_buy', businessKind: tail('/v1/business/').replace(/\/buy$/, '') });
    case 'business_upkeep':
      return ok({ kind: 'business_upkeep', maxCash: Number(action.cost?.cash || 0), minimumReserve: Number(policy?.cashReserve || 0) });
    case 'business_upgrade':
      return ok({ kind: 'business_upgrade', businessId: tail('/v1/business/').replace(/\/upgrade$/, '') });
    case 'business_stock':
      return ok({
        kind: 'business_stock',
        businessId: tail('/v1/business/').replace(/\/stock$/, ''),
        ...(action.body?.goodId ? { goodId: String(action.body.goodId) } : {}),
        ...(action.body?.drugId ? { drugId: String(action.body.drugId) } : {}),
      });
    case 'business_stock_ally':
      return ok({
        kind: 'business_stock_ally',
        businessId: tail('/v1/business/').replace(/\/stock-ally$/, ''),
        ...(action.body?.goodId ? { goodId: String(action.body.goodId) } : {}),
        ...(action.body?.drugId ? { drugId: String(action.body.drugId) } : {}),
      });
    case 'megaproject_cash':
      return ok({
        kind: 'megaproject_cash',
        amount: Number(action.body?.amount || 0),
      });
    case 'business_produce':
      return ok({
        kind: 'business_produce',
        businessId: tail('/v1/business/').replace(/\/produce$/, ''),
        recipe: String(action.body?.recipe || action.body?.product || 'materials'),
        ...(action.body?.goodId ? { goodId: String(action.body.goodId) } : {}),
      });
    case 'market_fill':
      return ok({ kind: 'market_fill', listingId: tail('/v1/market/').replace(/\/fill$/, ''), qty: Number(action.body?.qty) });
    case 'restock_buy':
    case 'arbitrage_buy':
      return ok({ kind: 'goods_buy', goodId: String(action.body?.goodId || ''), qty: Number(action.body?.qty) });
    case 'arbitrage_sell':
      return ok({ kind: 'goods_sell', goodId: String(action.body?.goodId || ''), qty: Number(action.body?.qty) });
    case 'restock_travel':
    case 'arbitrage_travel':
    case 'retainer_travel':
    case 'flashpoint_travel':
    case 'hustle_travel':
    case 'convoy_travel':
      return ok({ kind: 'travel', district: tail('/v1/travel/') });
    case 'gym_train':
      return ok({ kind: 'gym_train', stat: tail('/v1/train/') });
    case 'hospital_heal':
      return ok({ kind: 'hospital_heal' });
    case 'shop_buy_asset':
      return ok({ kind: 'shop_buy_asset', assetId: tail('/v1/assets/').replace(/\/buy$/, '') });
    case 'shop_buy_gun':
      return ok({ kind: 'shop_buy_gun', gunId: tail('/v1/armory/gun/').replace(/\/buy$/, '') });
    case 'shop_buy_ammo':
      return ok({ kind: 'shop_buy_ammo' });
    case 'garage_getaway':
      return ok({ kind: 'garage_getaway', carId: tail('/v1/garage/').replace(/\/getaway$/, '') });
    case 'garage_manage':
      if (path === '/v1/garage/boost') return ok({ kind: 'garage_boost' });
      if (path.endsWith('/melt')) return ok({ kind: 'garage_melt', carId: tail('/v1/garage/').replace(/\/melt$/, '') });
      if (path.endsWith('/fence')) return ok({ kind: 'garage_fence', carId: tail('/v1/garage/').replace(/\/fence$/, '') });
      if (path.endsWith('/repair')) return ok({ kind: 'garage_repair', carId: tail('/v1/garage/').replace(/\/repair$/, '') });
      return err('unsupported_agent_action', 'Unsupported garage action path.');
    case 'empire_growth':
      if (path === '/v1/kitchen/lab/upgrade') return ok({ kind: 'kitchen_lab_upgrade' });
      if (path.startsWith('/v1/kitchen/makings/')) return ok({ kind: 'kitchen_buy_makings', drugId: tail('/v1/kitchen/makings/'), qty: Number(action.body?.qty) });
      if (path.startsWith('/v1/rackets/') && path.endsWith('/buy')) return ok({ kind: 'racket_buy', racketId: tail('/v1/rackets/').replace(/\/buy$/, '') });
      if (path.startsWith('/v1/rackets/') && path.endsWith('/upgrade')) return ok({ kind: 'racket_upgrade', racketId: tail('/v1/rackets/').replace(/\/upgrade$/, '') });
      if (path === '/v1/convoy') return ok({ kind: 'convoy_open', to: String(action.body?.to || ''), goodId: String(action.body?.goodId || ''), qty: Number(action.body?.qty) });
      if (path === '/v1/convoy/load') return ok({ kind: 'convoy_load', goodId: String(action.body?.goodId || ''), qty: Number(action.body?.qty) });
      if (path === '/v1/path') return ok({ kind: 'choose_path', pathId: String(action.body?.path || '') });
      if (path.startsWith('/v1/skills/')) return ok({ kind: 'learn_skill', skillId: tail('/v1/skills/') });
      if (path.startsWith('/v1/missions/')) return ok({ kind: 'do_mission', missionId: tail('/v1/missions/'), puzzle: action.body?.puzzle });
      if (path === '/v1/streets/manhunt/evade') return ok({ kind: 'manhunt_evade' });
      if (path === '/v1/streets/manhunt/decoy') return ok({ kind: 'manhunt_decoy' });
      if (path === '/v1/syndicate/rico/clear') return ok({ kind: 'rico_clear', mode: String(action.body?.mode || '') });
      if (path === '/v1/safehouse') return ok({ kind: 'safehouse_enter' });
      if (path === '/v1/heist') return ok({ kind: 'solo_heist' });
      if (path === '/v1/territory/upkeep') return ok({ kind: 'territory_upkeep' });
      if (path.startsWith('/v1/armory/gun/') && path.endsWith('/equip')) return ok({ kind: 'armory_equip_gun', gunId: tail('/v1/armory/gun/').replace(/\/equip$/, '') });
      if (path.startsWith('/v1/armory/vest/')) return ok({ kind: 'armory_buy_vest', vestId: tail('/v1/armory/vest/') });
      if (path === '/v1/law/bribe') return ok({ kind: 'law_bribe' });
      if (path === '/v1/law/retainer') return ok({ kind: 'law_retainer' });
      if (path === '/v1/law/plea') return ok({ kind: 'law_plea' });
      if (path.startsWith('/v1/port/boat/')) return ok({ kind: 'port_buy_boat', boatKind: tail('/v1/port/boat/') });
      if (path.startsWith('/v1/port/run/')) return ok({ kind: 'port_launch_run', boatId: tail('/v1/port/run/'), route: String(action.body?.route || ''), escort: Boolean(action.body?.escort) });
      if (path.startsWith('/v1/port/collect/')) return ok({ kind: 'port_collect_run', runId: tail('/v1/port/collect/'), warehouseOrOpts: action.body?.precursors ? { precursors: true } : Boolean(action.body?.warehouse) });
      if (path === '/v1/port/fence') return ok({ kind: 'port_fence' });
      if (path === '/v1/syndicate/will') return ok({ kind: 'syndicate_will', willKind: String(action.body?.kind || '') });
      if (path === '/v1/syndicate/city-intel') return ok({ kind: 'syndicate_city_intel' });
      if (path.startsWith('/v1/business/b2b/') && path.endsWith('/fill')) return ok({ kind: 'b2b_fill', orderId: tail('/v1/business/b2b/').replace(/\/fill$/, '') });
      if (path.startsWith('/v1/convoy/') && path.endsWith('/escort')) return ok({ kind: 'convoy_escort', convoyId: tail('/v1/convoy/').replace(/\/escort$/, '') });
      if (path.startsWith('/v1/concessions/') && path.endsWith('/bid')) return ok({ kind: 'concession_bid', concessionId: tail('/v1/concessions/').replace(/\/bid$/, ''), amount: Number(action.body?.amount) });
      if (path === '/v1/concessions/claim-refund') return ok({ kind: 'concession_refund' });
      if (path === '/v1/races/npc') return ok({ kind: 'race_npc', carId: String(action.body?.car || ''), tier: String(action.body?.tier || ''), nos: Boolean(action.body?.nos) });
      if (path.startsWith('/v1/favors/') && path.endsWith('/run')) return ok({ kind: 'favor_run', favorId: tail('/v1/favors/').replace(/\/run$/, '') });
      return err('unsupported_agent_action', 'Unsupported empire growth action path.');
    case 'favor_run':
      return ok({ kind: 'favor_run', favorId: tail('/v1/favors/').replace(/\/run$/, '') });
    case 'corner_claim':
      return ok({ kind: 'corner_claim', slot: Number(tail('/v1/corner/').replace(/\/claim$/, '')) });
    case 'boxing_exhibition':
      return ok({
        kind: 'boxing_exhibition',
        fighter: String(action.body?.fighter || ''),
        tier: String(action.body?.tier || 'clubfighter'),
        ...(action.body?.style ? { style: String(action.body.style) } : {}),
      });
    case 'boxing_train':
      return ok({
        kind: 'boxing_train',
        fighter: String(action.body?.fighter || ''),
        stat: String(action.body?.stat || 'power'),
      });
    case 'stable_circuit': {
      const racerFromPath = path.startsWith('/v1/stable/circuit/') ? tail('/v1/stable/circuit/') : '';
      return ok({
        kind: 'stable_circuit',
        racerId: racerFromPath || String(action.body?.racerId || action.body?.racer || ''),
        meet: String(action.body?.meet || 'maiden'),
        ...(action.body?.tactic ? { tactic: String(action.body.tactic) } : {}),
      });
    }
    case 'stable_train': {
      const racerFromPath = path.startsWith('/v1/stable/train/') ? tail('/v1/stable/train/') : '';
      return ok({
        kind: 'stable_train',
        racerId: racerFromPath || String(action.body?.racerId || action.body?.racer || ''),
        stat: String(action.body?.stat || 'speed'),
      });
    }
    case 'speakeasy_collect':
      return ok({ kind: 'speakeasy_collect' });
    case 'speakeasy_stock':
      return ok({
        kind: 'speakeasy_stock',
        districtId: tail('/v1/speakeasy/').replace(/\/stock$/, ''),
        goodId: String(action.body?.goodId || action.body?.good || ''),
      });
    case 'clue_solve':
      if (path === '/v1/clues/answer') {
        return ok({
          kind: 'clue_answer',
          step: Number(action.body?.step || 0),
          answerId: String(clueAnswer ?? action.body?.answerId ?? ''),
        });
      }
      return ok({ kind: 'clue_dig' });
    case 'pen_work':
      return ok({ kind: 'pen_work' });
    case 'pen_cards':
      return ok({ kind: 'pen_cards', risk: String(action.body?.risk || 'safe') });
    case 'underworld_errand':
      return ok({ kind: 'underworld_errand', npcId: tail('/v1/underworld/').replace(/\/errand$/, '') });
    case 'worldgraph_mystery_step': {
      const m = /^\/v1\/worldgraph\/mysteries\/([^/]+)\/(?:nodes\/([^/]+)\/complete|steps\/([^/]+))$/.exec(path);
      if (!m) return err('unsupported_agent_action', 'Unsupported WorldGraph mystery step path.');
      return ok({
        kind: 'worldgraph_mystery_step',
        graphId: decodeURIComponent(m[1]),
        nodeId: decodeURIComponent(m[2] || m[3] || ''),
        ...(action.body?.interactionId ? { interactionId: String(action.body.interactionId) } : {}),
      });
    }
    case 'city_encounter_start':
      return ok({ kind: 'city_encounter_start', drillId: String(action.body?.drillId || '') });
    case 'city_encounter_act':
      return ok({
        kind: 'city_encounter_act',
        encounterId: tail('/v1/city/encounters/').replace(/\/act$/, ''),
        move: String(action.body?.move || 'strike'),
      });
    case 'territory_op':
      return ok({ kind: 'territory_op', district: tail('/v1/territory/').replace(/\/op$/, '') });
    case 'sov_collect':
      return ok({ kind: 'sov_collect' });
    case 'loan_collect':
      return ok({ kind: 'loan_collect', loanId: tail('/v1/loans/').replace(/\/collect$/, '') });
    case 'loan_collection_bounty': {
      const bKind = String(action.body?.kind || 'hospitalize').trim().toLowerCase() === 'kill' ? 'kill' : 'hospitalize';
      const amt = action.body?.amount != null ? Number(action.body.amount) : undefined;
      return ok({
        kind: 'loan_collection_bounty',
        loanId: tail('/v1/loans/').replace(/\/bounty$/, ''),
        ...(amt !== undefined && Number.isFinite(amt) ? { amount: amt } : {}),
        bountyKind: bKind,
      });
    }
    case 'loan_fund_request': {
      const reqTail = path.startsWith('/v1/loans/requests/')
        ? tail('/v1/loans/requests/').replace(/\/fund$/, '')
        : tail('/v1/loans/request/').replace(/\/fund$/, '');
      return ok({ kind: 'loan_fund_request', requestId: reqTail });
    }
    case 'loan_buy_paper':
      return ok({ kind: 'loan_buy_paper', loanId: tail('/v1/loans/').replace(/\/(?:buy-paper|buy)$/, '') });
    case 'book_claim': {
      const chTail = path.startsWith('/v1/book/chapters/')
        ? tail('/v1/book/chapters/').replace(/\/claim$/, '')
        : tail('/v1/book/claim/');
      return ok({ kind: 'book_claim', chapterId: chTail });
    }
    case 'pass_claim':
      return ok({ kind: 'pass_claim' });
    case 'flashpoint_claim':
      return ok({ kind: 'flashpoint_claim' });
    case 'flashpoint_coop_join':
      return ok({ kind: 'flashpoint_coop_join', roleId: String(action.body?.roleId || '') });
    case 'heist_join':
      return ok({ kind: 'heist_join', heistId: tail('/v1/heists/').replace(/\/join$/, ''), role: String(action.body?.role || '') });
    case 'heist_commit':
      return ok({ kind: 'heist_commit', heistId: tail('/v1/heists/').replace(/\/commit$/, '') });
    case 'cellblock_work':
      return ok({ kind: 'cellblock_work' });
    case 'kitchen_collect':
      return ok({ kind: 'kitchen_collect' });
    case 'kitchen_cook':
      return ok({ kind: 'kitchen_cook', drugId: String(action.body?.drugId || ''), qty: Number(action.body?.qty) });
    case 'kitchen_deal':
      return ok({ kind: 'kitchen_deal', drugId: String(action.body?.drugId || ''), qty: Number(action.body?.qty) });
    case 'convoy_depart':
      return ok({ kind: 'convoy_depart', guards: typeof action.body?.guards === 'number' ? action.body.guards : String(action.body?.guards || 'none'), insure: Boolean(action.body?.insure) });
    case 'convoy_collect':
      return ok({ kind: 'convoy_collect', convoyId: tail('/v1/convoy/').replace(/\/collect$/, '') });
    case 'business_collect':
      return ok({ kind: 'business_collect' });
    case 'syndicate_claim':
      return ok({ kind: 'syndicate_claim' });
    case 'syndicate_rounds':
      return ok({ kind: 'syndicate_rounds', opts: action.body || {} });
    case 'retainer_fulfill':
      return ok({ kind: 'retainer_fulfill', retainerId: tail('/v1/syndicate/retainers/').replace(/\/fulfill$/, '') });
    case 'bank_deposit':
      return ok({ kind: 'bank_deposit', amount: Number(action.body?.amount) });
    case 'crew_create':
      return ok({ kind: 'crew_create', name: String(action.body?.name || '') });
    case 'territory_collect':
      return ok({ kind: 'territory_collect' });
    case 'onboard_claim':
      return ok({ kind: 'onboard_claim', taskId: tail('/v1/onboard/').replace(/\/claim$/, '') });
    case 'daily_claim':
      return ok({ kind: 'daily_claim', jobId: tail('/v1/daily/').replace(/\/claim$/, '') });
    case 'career_claim':
      return ok({ kind: 'career_claim', milestoneId: tail('/v1/career/') });
    case 'loan_repay':
      return path === '/v1/loans/house/repay'
        ? ok({ kind: 'house_loan_repay' })
        : ok({ kind: 'player_loan_repay', loanId: tail('/v1/loans/').replace(/\/repay$/, '') });
    case 'loan_offer':
      return ok({ kind: 'loan_offer', opts: action.body || {} });
    case 'crew_recruiting':
      return ok({ kind: 'crew_recruiting', on: Boolean(action.body?.on) });
    case 'crew_accept':
      return ok({ kind: 'crew_accept', requestId: tail('/v1/crew/request/').replace(/\/accept$/, '') });
    case 'ally_rescue':
      return ok({ kind: 'ally_rescue', targetId: tail('/v1/streets/').replace(/\/rescue$/, '') });
    case 'hotloot_milestone':
      return ok({ kind: 'hotloot_milestone', levelReq: Number(tail('/v1/hot-loot/milestones/').replace(/\/claim$/, '')) });
    case 'hotloot_equip':
      return ok({ kind: 'hotloot_equip', lootId: tail('/v1/hot-loot/').replace(/\/equip$/, '') });
    case 'hotloot_activate':
      return ok({ kind: 'hotloot_activate', lootId: tail('/v1/hot-loot/').replace(/\/activate$/, '') });
    case 'hotloot_salvage':
      return ok({ kind: 'hotloot_salvage', lootId: tail('/v1/hot-loot/').replace(/\/salvage$/, '') });
    case 'hotloot_salvage_bulk':
      return ok({
        kind: 'hotloot_salvage_bulk',
        maxTier: String(action.body?.maxTier || 'common').trim().toLowerCase() === 'uncommon' ? 'uncommon' : 'common',
      });
    case 'hotloot_upgrade':
      return ok({
        kind: 'hotloot_upgrade',
        lootId: tail('/v1/hot-loot/').replace(/\/upgrade$/, ''),
        ...(action.body?.catalystLootId ? { catalystLootId: String(action.body.catalystLootId) } : {}),
        ...(action.body?.useMaterials === true ? { useMaterials: true } : {}),
      });
    case 'hotloot_market_buy':
      return ok({
        kind: 'hotloot_market_buy',
        listingId: tail('/v1/hot-loot/market/').replace(/\/buy$/, ''),
      });
    case 'workshop_craft_mod':
      return ok({
        kind: 'workshop_craft_mod',
        modId: tail('/v1/workshop/craft/'),
        ...(action.body?.useCargo === true ? { useCargo: true } : {}),
        ...(action.body?.goodId ? { goodId: String(action.body.goodId) } : {}),
      });
    case 'workshop_catalyst':
      return ok({
        kind: 'workshop_catalyst',
        mode: String(action.body?.mode || 'tonic'),
        ...(action.body?.drugId ? { drugId: String(action.body.drugId) } : {}),
        ...(action.body?.carId ? { carId: String(action.body.carId) } : {}),
      });
    case 'worldgraph_craft':
      return ok({
        kind: 'worldgraph_craft',
        recipeId: tail('/v1/worldgraph/recipes/').replace(/\/craft$/, ''),
      });
    case 'worldgraph_repair':
      return ok({
        kind: 'worldgraph_repair',
        itemId: tail('/v1/worldgraph/items/').replace(/\/repair$/, ''),
      });
    case 'wg_market_list':
      return ok({
        kind: 'wg_market_list',
        templateId: String(action.body?.templateId || ''),
        qty: Number(action.body?.qty || 1),
        price: Number(action.body?.price || 100),
      });
    case 'wg_market_buy':
      return ok({
        kind: 'wg_market_buy',
        listingId: tail('/v1/market/wg/').replace(/\/buy$/, ''),
      });
    case 'wg_market_tool_list':
      return ok({
        kind: 'wg_market_tool_list',
        itemId: String(action.body?.itemId || ''),
        price: Number(action.body?.price || 1000),
      });
    case 'wg_market_tool_buy':
      return ok({
        kind: 'wg_market_tool_buy',
        listingId: tail('/v1/market/wg/tools/').replace(/\/buy$/, ''),
      });
    case 'wg_market_fill':
      return ok({
        kind: 'wg_market_fill',
        orderId: tail('/v1/market/wg/orders/').replace(/\/fill$/, ''),
        qty: Math.max(1, Number(action.body?.qty || 1)),
      });
    case 'skill_diary_claim': {
      const parts = tail('/v1/diaries/').replace(/\/claim$/, '').split('/');
      return ok({
        kind: 'skill_diary_claim',
        district: parts[0] || '',
        tier: parts[1] || '',
      });
    }
    case 'referendum_vote':
      return ok({
        kind: 'referendum_vote',
        proposalId: String(action.body?.proposalId || ''),
        choice: String(action.body?.choice || 'yes'),
      });
    case 'gang_war_action':
      return ok({
        kind: 'gang_war_action',
        actionId: String(action.body?.actionId || ''),
      });
    case 'sov_upkeep':
      return ok({ kind: 'sov_upkeep' });
    case 'sov_fortify':
      return ok({ kind: 'sov_fortify', district: tail('/v1/sov/').replace(/\/fortify$/, '') });
    case 'commission_vote':
      return ok({ kind: 'commission_vote', decree: String(action.body?.decree || '') });
    case 'commission_ordinance':
      return ok({ kind: 'commission_ordinance', ordinance: String(action.body?.ordinance || '') });
    case 'world_raid_join':
      return ok({ kind: 'world_raid_join', raidId: tail('/v1/world/raids/').replace(/\/join$/, '') });
    case 'heist_standby':
      return ok({ kind: 'heist_standby', ready: action.body?.ready !== false });
    case 'gang_charter':
      return ok({ kind: 'gang_charter', charter: decodeURIComponent(tail('/v1/gangs/charter/')) || String(action.body?.charter || '') });
    case 'gang_tribute':
      return ok({ kind: 'gang_tribute', amount: Number(action.body?.amount || 0) });
    case 'territory_establish':
      return ok({
        kind: 'territory_establish',
        district: tail('/v1/territory/').replace(/\/establish$/, ''),
        racketKind: String(action.body?.kind || 'protection'),
      });
    case 'territory_upgrade':
      return ok({
        kind: 'territory_upgrade',
        district: tail('/v1/territory/').replace(/\/upgrade$/, ''),
      });
    case 'megaproject_treasury':
      return ok({ kind: 'megaproject_treasury', amount: Number(action.body?.amount || 0) });
    case 'hustle_advance':
      return ok({ kind: 'hustle_advance' });
    case 'primetime_siege_join':
      return ok({ kind: 'primetime_siege_join' });
    case 'duel_challenge':
      return ok({ kind: 'duel_challenge', targetId: tail('/v1/duels/'), amount: Number(action.body?.amount || 0) });
    case 'dynasty_crown':
      return ok({ kind: 'dynasty_crown' });
    case 'estate_upgrade':
      return ok({ kind: 'estate_upgrade', currency: String(action.body?.currency || 'cash') === 'omr' ? 'omr' : 'cash' });
    case 'estate_gala':
      return ok({ kind: 'estate_gala', currency: String(action.body?.currency || 'cash') === 'omr' ? 'omr' : 'cash' });
    case 'law_retainer':
      return ok({ kind: 'law_retainer' });
    case 'law_bribe':
      return ok({ kind: 'law_bribe' });
    case 'cash_auction_bid':
      return ok({ kind: 'cash_auction_bid', amount: Number(action.body?.amount || 0) });
    case 'commission_stipend':
      return ok({ kind: 'commission_stipend', amount: Number(action.body?.amount || 0) });
    case 'hotloot_insure':
      return ok({ kind: 'hotloot_insure' });
    case 'turf_skirmish':
      return ok({ kind: 'turf_skirmish', district: tail('/v1/districts/').replace(/\/skirmish$/, '') });
    default:
      return err('unsupported_agent_action', 'That issued action is not supported by the turn executor. Refresh the turn.');
  }
}

export async function performAgentAction(
  action: DomainRow,
  ch: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  lender: CharacterRecord | null = null,
  policy: DomainRow | null = null,
  minigame?: DomainValue,
  clueAnswer?: string,
  opts: { autoSolveMinigame?: boolean; lockCtx?: AgentActionLockHooks | null } = {},
): Promise<DomainRow> {
  const lockCtx = opts.lockCtx || null;
  const parsed = parseAgentDispatchCommand(action, policy, minigame, clueAnswer);
  if (!parsed.ok) throw new G.GameError(parsed.error, parsed.message);
  const cmd = parsed.value;
  switch (cmd.kind) {
    case 'crime': {
      const approach = cmd.approach || 'standard';
      let minigameResult: DomainValue = null;
      if (opts.autoSolveMinigame && !cmd.minigame && crimeRequiresMinigame(cmd.crimeId)) {
        const { minigame: chal } = crimeChallenge(ch, cmd.crimeId, approach);
        const forgiveMistake = await Syndicate.crimeLockForgiveCount(client, ch.account_id, ch.id);
        minigameResult = verifyCrimeMinigame(ch, cmd.crimeId, approach, {
          token: chal.token,
          moves: chal.rounds.flat(),
        }, { forgiveMistake, isAgent: !!h.acct?.agent_flag });
      } else {
        const forgiveMistake = await Syndicate.crimeLockForgiveCount(client, ch.account_id, ch.id);
        minigameResult = verifyCrimeMinigame(ch, cmd.crimeId, approach, cmd.minigame, { forgiveMistake, isAgent: !!h.acct?.agent_flag });
      }
      return G.doCrime(ch, cmd.crimeId, client, h, approach, cmd.puzzle, minigameResult);
    }
    case 'business_buy': return Business.buyBusiness(ch, cmd.businessKind, client, h);
    case 'business_upkeep': return Business.payBusinessUpkeep(ch, client, h, { maxCash: cmd.maxCash, minimumReserve: cmd.minimumReserve });
    case 'business_upgrade': return Business.upgradeBusiness(ch, cmd.businessId, client, h, lockCtx?.prelocked || null);
    case 'business_stock': return Business.stockBusiness(ch, cmd.businessId, { goodId: cmd.goodId, drugId: cmd.drugId }, client, h, lockCtx?.prelocked || null);
    case 'business_stock_ally': {
      const bRow = (await client.query(
        'SELECT character_id FROM businesses WHERE id=$1 FOR UPDATE',
        [cmd.businessId],
      )).rows[0] as { character_id?: string } | undefined;
      if (!bRow?.character_id) throw new G.GameError('bad_business', 'No such front on your ally.');
      const ownerId = String(bRow.character_id);
      if (lender && String(lender.id) !== ownerId) {
        throw new G.GameError('contention', 'Allied front ownership changed; refresh and retry.');
      }
      // Enforce canonical lock ordering (characters sorted ascending -> businesses):
      // never acquire characters FOR UPDATE after businesses FOR UPDATE unless already prelocked.
      const ownerPrelocked = Boolean(
        (lender && String(lender.id) === ownerId)
        || ownerId === String(ch.id)
        || lockCtx?.prelocked?.has(ownerId),
      );
      if (!ownerPrelocked) {
        throw new G.GameError('contention', 'Allied front owner was not prelocked; refresh and retry.');
      }
      const cRow = (lender && String(lender.id) === ownerId)
        ? { id: String(lender.id), account_id: String(lender.account_id || ''), name: String(lender.name || 'Ally') }
        : (await client.query(
            'SELECT id, account_id, name FROM characters WHERE id=$1 AND alive',
            [ownerId],
          )).rows[0] as { id?: string; account_id?: string; name?: string } | undefined;
      if (!cRow?.id) throw new G.GameError('bad_business', 'No such front on your ally.');
      const allyRef = lender || ({ id: String(cRow.id), account_id: String(cRow.account_id || ''), name: String(cRow.name || 'Ally') } as CharacterRecord);
      let allyCtx = h;
      if (!(lender && h.victimOwned)) {
        const gmRow = (await client.query(
          'SELECT gang_id FROM gang_members WHERE character_id=$1 LIMIT 1',
          [cRow.id],
        )).rows[0] as { gang_id?: string | null } | undefined;
        allyCtx = { ...h, victimOwned: { gangId: gmRow?.gang_id || null } } as ActionContext;
      }
      return Business.stockAlliedBusiness(ch, allyRef, cmd.businessId, { goodId: cmd.goodId, drugId: cmd.drugId }, client, allyCtx);
    }
    case 'megaproject_cash': return Mega.giveCash(ch, cmd.amount, client, h);
    case 'business_produce':
      return Business.produceAtFrontInTx(ch, cmd.businessId, { recipe: cmd.recipe, goodId: cmd.goodId }, client, h);
    case 'business_collect': return Business.collectBusiness(ch, client, h, lockCtx?.prelocked || null);
    case 'market_fill': return Market.fillOrder(ch, cmd.listingId, cmd.qty, client, h);
    case 'goods_buy': return E.buyGood(ch, cmd.goodId, cmd.qty, client, h);
    case 'goods_sell': return E.sellGood(ch, cmd.goodId, cmd.qty, client, h);
    case 'travel': return G.travel(ch, cmd.district, client, h);
    case 'gym_train': return G.train(ch, cmd.stat, client, h);
    case 'hospital_heal': return G.heal(ch, client, h);
    case 'shop_buy_asset': return E.buyAsset(ch, cmd.assetId, client, h);
    case 'shop_buy_gun': return E.buyGun(ch, cmd.gunId, client, h);
    case 'shop_buy_ammo': return E.buyAmmo(ch, client, h);
    case 'garage_getaway': return E.stageGetawayCar(ch, cmd.carId, client, h);
    case 'garage_boost': return E.boostCar(ch, client, h);
    case 'garage_melt': return E.meltCar(ch, cmd.carId, client, h);
    case 'garage_fence': return E.fenceCar(ch, cmd.carId, client, h);
    case 'garage_repair': return E.repairCar(ch, cmd.carId, client, h);
    case 'kitchen_lab_upgrade': return K.upgradeLab(ch, client, h);
    case 'kitchen_buy_makings': return K.buyMakings(ch, cmd.drugId, cmd.qty, client, h);
    case 'kitchen_cook': return K.cook(ch, cmd.drugId, cmd.qty, client, h);
    case 'kitchen_collect': return K.collect(ch, client, h);
    case 'kitchen_deal': return K.deal(ch, cmd.drugId, cmd.qty, client, h);
    case 'racket_buy': return E.buyRacket(ch, cmd.racketId, client, h);
    case 'racket_upgrade': return E.upgradeRacket(ch, cmd.racketId, client, h);
    case 'convoy_open': return Convoy.openConvoy(ch, cmd.to, cmd.goodId, cmd.qty, client, h);
    case 'convoy_load': return Convoy.loadConvoy(ch, cmd.goodId, cmd.qty, client, h);
    case 'convoy_depart': return Convoy.departConvoy(ch, cmd.guards, cmd.insure, client, h);
    case 'convoy_collect': {
      if (lockCtx?.prelocked) {
        const ct = (await client.query('SELECT escort_id FROM convoy_contracts WHERE convoy_id=$1', [cmd.convoyId])).rows[0] as { escort_id?: string | null } | undefined;
        if (ct?.escort_id && !lockCtx.prelocked.has(String(ct.escort_id))) {
          throw new G.GameError('contention', 'Convoy escort shifted — retry.');
        }
      }
      return Convoy.collectConvoy(ch, cmd.convoyId, client, h);
    }
    case 'choose_path': return W.choosePath(ch, cmd.pathId, client, h);
    case 'learn_skill': return Skills.learnSkill(ch, cmd.skillId, client, h);
    case 'do_mission': return W.doMission(ch, cmd.missionId, client, h, cmd.puzzle);
    case 'manhunt_evade': return Syndicate.evadeManhunt(ch, client, h);
    case 'manhunt_decoy': return Syndicate.armManhuntDecoy(ch, client, h);
    case 'rico_clear': return Syndicate.clearRicoExposure(ch, cmd.mode, client, h);
    case 'safehouse_enter': return S.enterSafehouse(ch, client, h);
    case 'solo_heist': return W.heist(ch, client, h);
    case 'territory_upkeep': return Territory.payTerritoryUpkeep(ch, client, h);
    case 'territory_op': return Territory.runTerritoryOp(ch, cmd.district, client, h);
    case 'sov_collect': return Sov.collectSov(ch, client, h);
    case 'armory_equip_gun': return E.equipGun(ch, cmd.gunId, client, h);
    case 'armory_buy_vest': return E.buyVest(ch, cmd.vestId, client, h);
    case 'law_bribe': return Law.bribe(ch, client, h);
    case 'law_retainer': return Law.retainer(ch, client, h);
    case 'law_plea': return Law.plea(ch, client, h);
    case 'port_buy_boat': return Port.buyBoat(ch, cmd.boatKind, client, h);
    case 'port_launch_run': return Port.launchRun(ch, cmd.boatId, cmd.route, cmd.escort, client, h);
    case 'port_collect_run': return Port.collectRun(ch, cmd.runId, cmd.warehouseOrOpts, client, h);
    case 'port_fence': return Port.fenceContraband(ch, client, h);
    case 'flashpoint_claim': return Syndicate.takeFlashpointSurge(ch, client, h);
    case 'flashpoint_coop_join': return joinFlashpointCoop(ch, cmd.roleId, client, h, {
      expectedSlot: lockCtx?.flashpointSlot,
      prelockedCharIds: lockCtx?.prelocked,
    });
    case 'heist_join': return Heists.joinHeist(ch, cmd.heistId, cmd.role, client, h, { commit: Boolean(action.body?.commit) });
    case 'heist_commit': return Heists.commitHeistRole(ch, cmd.heistId, client, h);
    case 'cellblock_work': return Syndicate.workCellblockAngle(ch, client, h);
    case 'pen_work': return Pen.workYard(ch, client, h);
    case 'pen_cards': return Pen.yardCards(ch, client, h, { risk: cmd.risk || 'safe' });
    case 'syndicate_claim': return Syndicate.claimSyndicateTribute(ch, client, h);
    case 'syndicate_rounds': return Syndicate.runSyndicateRounds(ch, client, h, cmd.opts, {
      prelockedCharIds: lockCtx?.prelocked || null,
    });
    case 'retainer_fulfill': return Syndicate.fulfillAgentRetainer(ch, cmd.retainerId, client, h);
    case 'bank_deposit': return G.bank(ch, 'deposit', cmd.amount, client, h);
    case 'crew_create': return Crew.createCrew(ch, cmd.name, client, h);
    case 'crew_recruiting': return Crew.setRecruiting(ch, cmd.on, client, h);
    case 'crew_accept': return Crew.acceptRequest(ch, cmd.requestId, client, h);
    case 'territory_collect': return Territory.collectTerritory(ch, client, h, lockCtx?.prelocked || null);
    case 'onboard_claim': return W.claimOnboard(ch, cmd.taskId, client, h);
    case 'daily_claim': return W.claimDaily(ch, cmd.jobId, client, h);
    case 'career_claim': return Career.claimCareer(ch, cmd.milestoneId, client, h);
    case 'book_claim': return Book.claimBookChapter(ch, cmd.chapterId, client, h);
    case 'pass_claim': return Pass.claimPass(ch, client, h);
    case 'house_loan_repay': return Loans.repayHouseLoan(ch, client, h);
    case 'player_loan_repay':
      if (!lender) throw new G.GameError('no_loan', 'No such debt to square.');
      return Loans.repayLoan(ch, lender, cmd.loanId, client, h);
    case 'loan_offer': return Loans.offerLoan(ch, cmd.opts, client, h);
    case 'loan_collect':
      if (!lender) throw new G.GameError('no_loan', 'No such debt to collect.');
      return Loans.collectLoan(ch, lender, cmd.loanId, client, h);
    case 'loan_collection_bounty':
      return Loans.postLoanCollectionBounty(ch, cmd.loanId, {
        ...(cmd.amount != null ? { amount: cmd.amount } : {}),
        kind: cmd.bountyKind,
      }, client, h);
    case 'loan_fund_request':
      if (!lender) throw new G.GameError('gone', 'That loan request is no longer open.');
      return Loans.fundLoanRequest(ch, lender, cmd.requestId, client, h);
    case 'loan_buy_paper':
      if (!lender) throw new G.GameError('gone', 'That paper is off the market.');
      return Loans.buyPaper(ch, lender, cmd.loanId, client, h);
    case 'syndicate_will': return Syndicate.setUnderworldWill(ch, cmd.willKind, client, h);
    case 'syndicate_city_intel': return Syndicate.claimCityIntelAdvantage(ch, {}, client, h);
    case 'b2b_fill': return Business.fillB2bOrder(ch, cmd.orderId, client, h);
    case 'convoy_escort': return Convoy.claimConvoyEscort(ch, cmd.convoyId, client, h);
    case 'concession_bid': return Syndicate.bidConcession(ch, cmd.concessionId, cmd.amount, client, h);
    case 'concession_refund': return Syndicate.claimConcessionRefund(ch, client, h);
    case 'race_npc': return Races.raceNpc(ch, cmd.carId, cmd.tier, cmd.nos, client, h);
    case 'favor_run': return Favors.runFavor(ch, cmd.favorId, client, h);
    case 'corner_claim': return Corner.claimCorner(ch, cmd.slot, client, h);
    case 'boxing_exhibition': return Boxing.exhibitionBout(ch, cmd.fighter, cmd.tier, client, h, cmd.style);
    case 'boxing_train': return Boxing.trainFighter(ch, cmd.fighter, cmd.stat, client, h);
    case 'stable_circuit': return Stable.raceCircuit(ch, cmd.racerId, cmd.meet, client, h, cmd.tactic);
    case 'stable_train': return Stable.trainRacer(ch, cmd.racerId, cmd.stat, client, h);
    case 'speakeasy_collect': return Speakeasy.collectSpeakeasy(ch, client, h);
    case 'speakeasy_stock': return Speakeasy.stockSpeakeasyCellar(ch, cmd.districtId, cmd.goodId, client, h);
    case 'clue_dig': return Clues.dig(ch, client, h);
    case 'clue_answer': return Clues.answer(ch, { step: cmd.step, answerId: cmd.answerId }, client, h);
    case 'underworld_errand': return Underworld.startErrand(ch, cmd.npcId, client, h);
    case 'worldgraph_mystery_step': {
      const wg = await import('./worldgraph.ts');
      return wg.completeMysteryNode(client, ch.account_id, ch, cmd.graphId, cmd.nodeId, cmd.interactionId, h);
    }
    case 'city_encounter_start': {
      const wg = await import('./worldgraph.ts');
      return wg.startCityEncounter(client, ch, { drillId: cmd.drillId }, h);
    }
    case 'city_encounter_act': {
      const wg = await import('./worldgraph.ts');
      return wg.actCityEncounter(client, ch, cmd.encounterId, { move: cmd.move }, h);
    }
    case 'ally_rescue':
      if (!lender) throw new G.GameError('no_target', 'That ally is no longer on the streets.');
      return S.rescue(ch, lender, client, h);
    case 'hotloot_milestone':
      return HotLoot.claimRoadMilestone(ch, cmd.levelReq, client, h);
    case 'hotloot_equip':
      return HotLoot.equipHotGear(ch, cmd.lootId, client, h);
    case 'hotloot_activate':
      return HotLoot.activateHotBurner(ch, cmd.lootId, client, h);
    case 'hotloot_salvage':
      return HotLoot.salvageHotLoot(ch, cmd.lootId, client, h);
    case 'hotloot_salvage_bulk':
      return HotLoot.salvageBulkHotLoot(ch, { maxTier: cmd.maxTier }, client, h);
    case 'hotloot_upgrade':
      return HotLoot.upgradeHotLoot(ch, cmd.lootId, {
        catalystLootId: cmd.catalystLootId || null,
        useMaterials: Boolean(cmd.useMaterials),
      }, client, h);
    case 'hotloot_market_buy': {
      if (lockCtx?.prelocked) {
        const row = (await client.query('SELECT seller_character_id FROM hot_loot_listings WHERE id=$1', [cmd.listingId])).rows[0] as { seller_character_id?: string | null } | undefined;
        if (row?.seller_character_id && !lockCtx.prelocked.has(String(row.seller_character_id))) {
          throw new G.GameError('again', 'The board moved — try again.');
        }
      }
      return HotLoot.buyHotLootListing(ch, cmd.listingId, client, h);
    }
    case 'workshop_craft_mod':
      return E.craft(ch, cmd.modId, client, h, {
        useCargo: Boolean(cmd.useCargo),
        goodId: cmd.goodId || null,
      });
    case 'workshop_catalyst':
      return E.craftKitchenCatalyst(ch, {
        mode: cmd.mode,
        drugId: cmd.drugId,
        carId: cmd.carId,
      }, client, h);
    case 'worldgraph_craft': {
      const wg = await import('./worldgraph.ts');
      return wg.executeCraftRecipe(client, ch.account_id, ch, h, cmd.recipeId);
    }
    case 'worldgraph_repair': {
      const wg = await import('./worldgraph.ts');
      return wg.repairDurableTool(client, ch.account_id, ch, h, cmd.itemId);
    }
    case 'wg_market_list':
      return Market.listWgMaterial(ch, { templateId: cmd.templateId, qty: cmd.qty, price: cmd.price }, client);
    case 'wg_market_buy':
      return Market.buyWgMaterial(ch, cmd.listingId, client, h, lockCtx?.prelocked);
    case 'wg_market_tool_list':
      return Market.listWgTool(ch, { itemId: cmd.itemId, price: cmd.price }, client);
    case 'wg_market_tool_buy':
      return Market.buyWgTool(ch, cmd.listingId, client, h, lockCtx?.prelocked);
    case 'wg_market_fill':
      return Market.fillWgMaterialOrder(ch, cmd.orderId, cmd.qty, client, h);
    case 'skill_diary_claim':
      return Mastery.claimSkillDiary(ch, cmd.district, cmd.tier, client, h);
    case 'referendum_vote':
      return castReferendumVote(ch, { proposalId: cmd.proposalId, choice: cmd.choice }, client, h);
    case 'gang_war_action':
      return S.executeWarAction(ch, cmd.actionId, client, h, {
        prelockedCartelMvpChars: lockCtx?.prelocked || null,
        prelockedCartelMvpAccounts: lockCtx?.prelockedAccounts || null,
      });
    case 'sov_upkeep':
      return Sov.paySovUpkeep(ch, client, h);
    case 'sov_fortify':
      return Sov.fortifySov(ch, cmd.district, client, h);
    case 'commission_vote':
      return Commission.castVote(ch, cmd.decree, client, h);
    case 'commission_ordinance':
      return Commission.castOrdinanceVote(ch, cmd.ordinance, client, h);
    case 'world_raid_join':
      return World.joinRaid(ch, cmd.raidId, client, h);
    case 'heist_standby':
      return Heists.setHeistStandby(ch, cmd.ready, client);
    case 'gang_charter':
      return S.chooseCharter(ch, cmd.charter, client, h);
    case 'gang_tribute':
      return S.tribute(ch, cmd.amount, client, h, lockCtx?.prelocked || null, lockCtx?.prelockedAccounts || null);
    case 'territory_establish':
      return Territory.establishRacket(ch, cmd.district, cmd.racketKind, client, h);
    case 'territory_upgrade':
      return Territory.upgradeRacket(ch, cmd.district, client, h, lockCtx?.prelocked || null);
    case 'megaproject_treasury':
      return Mega.giveTreasury(ch, cmd.amount, client, h);
    case 'hustle_advance':
      return Hustle.advanceHustle(ch, client, h, undefined);
    case 'primetime_siege_join':
      return PrimeTime.joinSiege(ch, client, h);
    case 'duel_challenge':
      if (!lender) throw new G.GameError('no_target', 'That duelist is no longer listed.');
      return Duels.challenge(ch, lender, cmd.amount, client, h);
    case 'dynasty_crown':
      return Dynasty.crownDynasty(ch, client, h);
    case 'estate_upgrade':
      return Estate.upgradeEstate(ch, client, h, cmd.currency);
    case 'estate_gala':
      return Estate.throwGala(ch, client, h, cmd.currency);
    case 'cash_auction_bid':
      return Auction.bidCashAuction(ch, cmd.amount, client, h, lockCtx?.prelocked);
    case 'commission_stipend':
      return Commission.payCommissionStipend(ch, cmd.amount, client, h);
    case 'hotloot_insure':
      return HotLoot.insureLoadout(ch, client, h);
    case 'turf_skirmish':
      return Territory.skirmishDistrict(ch, cmd.district, client, h);
    default:
      return assertNever(cmd);
  }
}
