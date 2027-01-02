import type { DomainValue } from '../types.ts';
// Mod tools — §10.3 moderation, the ops dashboard reads and the chain/revenue levers
import crypto from 'node:crypto';
import { generateInviteCode } from '../invites.ts';
import { runLedgerInvariants, alertDrift, validateInvariantCheckpoint } from '../invariants.ts';
import { TAX, withdrawTaxBps } from '../rules.ts';
import * as A from '../auth.ts';
import { voidAuctionsAtBan } from '../auction.ts';
import * as Bank from '../bank.ts';
import { cancelMainEventsAtDeath, wipeFighterAtDeath } from '../boxing.ts';
import * as Brokers from '../brokers.ts';
import * as Bonds from '../bonds.ts';
import { checkpointCasinoOwnerRemoval } from '../casinorakeback.ts';
import * as Chain from '../chain.ts';
import * as ChainParams from '../chainparams.ts';
import * as Community from '../community.ts';
import { voidConvoysAtBan } from '../convoy.ts';
import * as TokenHealth from '../tokenhealth.ts';
import * as Desk from '../desk.ts';
import * as DexBot from '../dexbot.ts';
import * as Drop from '../drop.ts';
import * as Fees from '../fees.ts';
import * as G from '../game.ts';
import { voidFavorsAtDeath } from '../favors.ts';
import { grantMaterial, releaseMarketEscrowedItem, transferItem } from '../items.ts';
import * as Loans from '../loans.ts';
import { burnBidsAtDeath } from '../market.ts';
import * as Ops from '../ops.ts';
import { economyHealthReport } from '../economy-monitor.ts';
import { opsEngagement } from '../engagement.ts';
import * as Treasury from '../treasury.ts';
import * as StockDeliver from '../stockdeliver.ts';
import * as S from '../social.ts';
import { refundPot } from '../social/contracts.ts';
import { removeMember } from '../social/gangs.ts';
import { preLockVictimDeathCharacters } from '../social/estate.ts';
import { wipeRingAtDeath } from '../ring.ts';
import { wipeSpeakeasyAtDeath } from '../speakeasy.ts';
import { voidConcessionBidsAtBan } from '../syndicate.ts';
import * as Store from '../store.ts';
import * as Router from '../router.ts';
import * as Vig from '../vig.ts';
import { modBanBodySchema, modRevokeBodySchema, modKillBodySchema, modConfiscateBodySchema } from '../schemas.ts';
import * as W from '../growth.ts';

export function register(app: DomainValue, { pool, auth, modAuth, closeAccountSockets }: DomainValue) {
  const modRealTxHash = (req: DomainValue) => {
    if (process.env.ALLOW_MOD_REAL_REVENUE !== 'on') return null;
    const raw = req.body?.txHash;
    if (raw == null) return null;
    if (typeof raw !== 'string') throw new G.GameError('args', 'txHash must be a string.');
    const trimmed = raw.trim();
    return trimmed || null;
  };
  const guardNumericInput = (raw: DomainValue, field: string) => {
    if (raw == null) return raw;
    if ((typeof raw !== 'number' && typeof raw !== 'string') || (typeof raw === 'string' && !raw.trim())) {
      throw new G.GameError('args', `${field} must be a number.`);
    }
    return raw;
  };
  const parseNonNegInt = (raw: DomainValue, field: string) => {
    if (raw == null || typeof raw === 'boolean' || (typeof raw !== 'number' && typeof raw !== 'string')
      || (typeof raw === 'string' && !raw.trim())) {
      throw new G.GameError('args', `${field} must be a non-negative integer.`);
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0) throw new G.GameError('args', `${field} must be a non-negative integer.`);
    return n;
  };

    app.post('/v1/mod/loanhouse/fund', { preHandler: modAuth }, async (req: DomainValue) =>
      Loans.fundLoanHouse(pool, guardNumericInput(req.body?.amount, 'amount')));
    app.post('/v1/mod/ban', { preHandler: modAuth, schema: { body: modBanBodySchema } }, async (req: DomainValue) => {
      const { accountId, reason } = req.body || {};
      if (typeof accountId !== 'string' || !accountId.trim()) throw new G.GameError('args', 'accountId required.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Pre-lock living character + any external counterparties refunded during ban cleanup
        // (boxing bettors, non-gang bounty contributors, guarded bodyguard principals) in canonical
        // characters(id ASC) order BEFORE accounts so ban cleanup never AB-BA deadlocks.
        const peekChar = (await client.query(
          'SELECT id FROM characters WHERE account_id=$1 AND alive',
          [accountId],
        )).rows[0] as { id?: string } | undefined;
        if (peekChar?.id) {
          const cid = String(peekChar.id);
          const [bettorRows, bountyContribRows, guardPrincipalRows, guardedCharRows] = await Promise.all([
            client.query(
              `SELECT DISTINCT bb.bettor_char AS cid
                 FROM boxing_bets bb
                 JOIN boxing_bouts o ON o.id = bb.bout_id
                WHERE o.status='booked' AND (o.a_char=$1 OR o.b_char=$1) AND bb.bettor_char IS NOT NULL`,
              [cid],
            ),
            client.query(
              `SELECT DISTINCT contributor AS cid
                 FROM bounty_contributors
                WHERE target_character=$1 AND NOT funder_gang AND contributor <> 'HOUSE'`,
              [cid],
            ),
            client.query(
              'SELECT DISTINCT principal_id AS cid FROM bodyguard_escrow WHERE guard_id=$1',
              [cid],
            ),
            client.query(
              'SELECT id AS cid FROM characters WHERE guarded_by=$1 AND alive',
              [cid],
            ),
          ]);
          const lockCharIds = [...new Set([
            cid,
            ...bettorRows.rows.map((r: DomainValue) => String(r.cid)),
            ...bountyContribRows.rows.map((r: DomainValue) => String(r.cid)),
            ...guardPrincipalRows.rows.map((r: DomainValue) => String(r.cid)),
            ...guardedCharRows.rows.map((r: DomainValue) => String(r.cid)),
          ].filter(Boolean))].sort();
          for (const lockId of lockCharIds) {
            await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [lockId]);
          }
        }
        const livingChar = (await client.query(
          'SELECT id, name FROM characters WHERE account_id=$1 AND alive FOR UPDATE',
          [accountId],
        )).rows[0] as { id?: string; name?: string } | undefined;
        const updated = await client.query("UPDATE accounts SET status='banned', recovery_code_hash=NULL WHERE id=$1", [accountId]);
        if (!updated.rowCount) throw new G.GameError('not_found', 'No such account.');
        await A.invalidatePendingAuthFlows(client, accountId);
        await client.query('UPDATE agent_gateway_connections SET revoked_at=COALESCE(revoked_at, now()) WHERE account_id=$1 AND revoked_at IS NULL', [accountId]);
        await client.query('UPDATE agent_cloud_shifts SET enabled=false, updated_at=now() WHERE account_id=$1 AND enabled', [accountId]);
        await client.query('UPDATE agent_webhooks SET active=false WHERE account_id=$1 AND active', [accountId]);
        await client.query('DELETE FROM push_subscriptions WHERE account_id=$1', [accountId]);
        await client.query('DELETE FROM alert_channels WHERE account_id=$1', [accountId]);
        await client.query('INSERT INTO bans (account_id, kind, reason, by_mod) VALUES ($1,$2,$3,$4)',
          [accountId, 'ban', reason || null, req.modOperator || 'mod']);
        // R4-H7-010: Cancel queued $OMR withdrawals immediately at ban time (0-drift §10.4).
        await Chain.cancelQueuedWithdrawalsForAccount(client, accountId);

        // Annul active dynasty marriages, consigliere ties & outbound vouches without penalizing innocent partners.
        await client.query('DELETE FROM dynasty_marriages WHERE account_a=$1 OR account_b=$1', [accountId]);
        await client.query('DELETE FROM consiglieri WHERE dynasty_account=$1 OR adviser_account=$1', [accountId]);
        await client.query('DELETE FROM vouches WHERE voucher_account=$1', [accountId]);

        // Vacate crew seat & promote successor (or dissolve empty crew).
        const crewMem = (await client.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [accountId])).rows[0] as { crew_id?: string } | undefined;
        if (crewMem?.crew_id) {
          const crewId = String(crewMem.crew_id);
          const crew = (await client.query('SELECT leader_account, name FROM crews WHERE id=$1 FOR UPDATE', [crewId])).rows[0] as { leader_account?: string; name?: string } | undefined;
          await client.query('UPDATE crew_logistics_links SET revoked_at=now() WHERE crew_id=$1 AND publisher_account_id=$2 AND revoked_at IS NULL', [crewId, accountId]);
          await client.query("DELETE FROM ux_crew_planning WHERE crew_id=$1 AND account_id=$2 AND kind IN ('readiness','pledge','presence')", [crewId, accountId]);
          await client.query('DELETE FROM crew_members WHERE account_id=$1', [accountId]);
          const rest = (await client.query(
            'SELECT account_id FROM crew_members WHERE crew_id=$1 ORDER BY joined_at, account_id',
            [crewId],
          )).rows as Array<{ account_id: string }>;
          let dissolve = !rest.length;
          if (!dissolve && crew && String(crew.name || '').startsWith('[AI CREW]')) {
            const humanLeft = (await client.query(
              `SELECT 1 FROM crew_members cm
                 LEFT JOIN account_persistent ap ON ap.account_id = cm.account_id
                WHERE cm.crew_id=$1 AND NOT COALESCE(ap.agent_flag, false)
                LIMIT 1`,
              [crewId],
            )).rows[0];
            if (!humanLeft) dissolve = true;
          }
          if (dissolve) {
            await client.query('UPDATE crew_logistics_links SET revoked_at=now() WHERE crew_id=$1 AND revoked_at IS NULL', [crewId]);
            await client.query('DELETE FROM crew_members WHERE crew_id=$1', [crewId]);
            await client.query('DELETE FROM crews WHERE id=$1', [crewId]);
            await client.query('DELETE FROM crew_invites WHERE crew_id=$1', [crewId]);
            await client.query('DELETE FROM crew_requests WHERE crew_id=$1', [crewId]);
            await client.query('DELETE FROM crew_objectives WHERE crew_id=$1', [crewId]);
            await client.query('DELETE FROM crew_objective_progress WHERE crew_id=$1', [crewId]);
            await client.query('DELETE FROM crew_targets WHERE crew_id=$1', [crewId]);
            await client.query('DELETE FROM ux_crew_planning WHERE crew_id=$1', [crewId]);
            await client.query('DELETE FROM ux_crew_community WHERE crew_id=$1', [crewId]);
          } else if (crew && crew.leader_account === accountId) {
            await client.query('UPDATE crews SET leader_account=$2 WHERE id=$1', [crewId, rest[0].account_id]);
          }
        }
        await client.query('DELETE FROM crew_invites WHERE account_id=$1', [accountId]);
        await client.query('DELETE FROM crew_requests WHERE account_id=$1', [accountId]);

        // R3-H10-001: Forfeit/cancel open account-scoped cash escrows & WorldGraph market listings so banned assets cannot be laundered post-ban (0-drift §10.4).
        const feudRows = (await client.query(
          'SELECT tribute_cash FROM feud_tribute_escrow WHERE from_account=$1 FOR UPDATE',
          [accountId],
        )).rows;
        const feudBurn = feudRows.reduce((s: number, r: DomainValue) => s + Math.max(0, Math.floor(Number(r.tribute_cash || 0))), 0);
        if (feudBurn > 0) {
          await G.ledger(client, { currency: 'cash', amount: -feudBurn, reason: 'feud:forfeit', counterparty: livingChar?.id || accountId });
        }
        await client.query('DELETE FROM feud_tribute_escrow WHERE from_account=$1', [accountId]);
        await client.query('DELETE FROM feud_peace_offers WHERE from_account=$1', [accountId]);

        const wgOrderRows = (await client.query(
          "SELECT id, escrow_remaining FROM wg_material_orders WHERE buyer_account_id=$1 AND status='open' ORDER BY id FOR UPDATE",
          [accountId],
        )).rows;
        for (const o of wgOrderRows) {
          const rem = Math.max(0, Math.floor(Number(o.escrow_remaining || 0)));
          if (rem > 0) {
            await G.ledger(client, { currency: 'cash', amount: -rem, reason: 'market:wg:death', counterparty: livingChar?.id || accountId });
          }
          await client.query(
            "UPDATE wg_material_orders SET status='cancelled', escrow_remaining=0, cancelled_at=now() WHERE id=$1",
            [o.id],
          );
        }

        const wgMatListings = (await client.query(
          "SELECT id, template_id, qty FROM wg_market_listings WHERE seller_account_id=$1 AND status='open' ORDER BY id FOR UPDATE",
          [accountId],
        )).rows;
        for (const ml of wgMatListings) {
          await client.query(
            "UPDATE wg_market_listings SET status='cancelled', cancelled_at=now() WHERE id=$1",
            [ml.id],
          );
          await grantMaterial(client, { scope: 'account', id: String(accountId) }, String(ml.template_id), Number(ml.qty));
        }

        const wgToolListings = (await client.query(
          "SELECT id, item_id FROM wg_tool_listings WHERE seller_account_id=$1 AND status='open' ORDER BY id FOR UPDATE",
          [accountId],
        )).rows;
        for (const tl of wgToolListings) {
          await releaseMarketEscrowedItem(client, String(tl.id), String(accountId), String(tl.item_id), 'market_tool_cancel');
          await client.query(
            "UPDATE wg_tool_listings SET status='cancelled', cancelled_at=now() WHERE id=$1",
            [tl.id],
          );
        }

        const retRows = (await client.query(
          "SELECT id, reward FROM agent_retainers WHERE employer_account=$1 AND status IN ('open','paused','accepted') ORDER BY id FOR UPDATE",
          [accountId],
        )).rows;
        const retBurn = retRows.reduce((s: number, r: DomainValue) => s + Math.max(0, Math.floor(Number(r.reward || 0))), 0);
        if (retBurn > 0) {
          await G.ledger(client, { currency: 'cash', amount: -retBurn, reason: 'syndicate:retainer:death', counterparty: livingChar?.id || accountId });
        }
        for (const r of retRows) {
          await client.query("UPDATE agent_retainers SET status='forfeited', completed_at=now() WHERE id=$1", [r.id]);
        }

        const b2bRows = (await client.query(
          "SELECT id, price FROM business_b2b_orders WHERE buyer_account=$1 AND status='open' ORDER BY id FOR UPDATE",
          [accountId],
        )).rows;
        const b2bBurn = b2bRows.reduce((s: number, r: DomainValue) => s + Math.max(0, Math.floor(Number(r.price || 0))), 0);
        if (b2bBurn > 0) {
          await G.ledger(client, { currency: 'cash', amount: -b2bBurn, reason: 'b2b:death', counterparty: livingChar?.id || accountId });
        }
        for (const r of b2bRows) {
          await client.query("UPDATE business_b2b_orders SET status='voided' WHERE id=$1", [r.id]);
        }

        // R4-H7-012 / R4-H9-003: Cancel open consignments (refunding innocent bidders) and burn open $OMR/cash auction & concession bids (0-drift §10.4).
        await voidAuctionsAtBan(client, accountId, livingChar?.id || null);
        await voidConcessionBidsAtBan(client, accountId);

        if (livingChar?.id) {
          // Vacate family seat & trigger boss succession (or dissolve solo family).
          const gm = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [livingChar.id])).rows[0] as { gang_id?: string } | undefined;
          if (gm?.gang_id) {
            await removeMember(client, gm.gang_id, livingChar.id);
          }
          // Release exclusive 1-per-district speakeasy slot.
          await wipeSpeakeasyAtDeath(client, livingChar.id);
          await client.query("UPDATE bleed_outs SET status='dead', resolved_at=now() WHERE victim_id=$1 AND status='bleeding'", [livingChar.id]);

          // R4-H2-001: Purge banned character's open casino tickets & blackjack hands (stakes already booked in den_volume.profit; §10.4 0-drift).
          await client.query('DELETE FROM numbers_tickets WHERE character_id=$1', [livingChar.id]);
          await client.query('DELETE FROM fight_bets WHERE character_id=$1', [livingChar.id]);
          await client.query('DELETE FROM track_bets WHERE character_id=$1', [livingChar.id]);
          await client.query('DELETE FROM blackjack_hands WHERE character_id=$1', [livingChar.id]);

          // R4-H2-002: Checkpoint casino rakeback index and remove banned character's businesses so living owners are never diluted.
          await checkpointCasinoOwnerRemoval(client, livingChar.id);
          await client.query('DELETE FROM businesses WHERE character_id=$1', [livingChar.id]);

          // R4-H2-003: Cancel booked Main Events (refunding living bettors) and wipe banned fighter stable / vacate belt & callout.
          await cancelMainEventsAtDeath(client, livingChar.id, null);
          await wipeFighterAtDeath(client, livingChar.id);

          // R4-H2-006: Clear active at-sea boat runs & rendezvous flags so banned boats cannot be farmed via piracy.
          await client.query('DELETE FROM port_intercepts WHERE boat_id IN (SELECT id FROM boats WHERE character_id=$1)', [livingChar.id]);
          await client.query(
            'UPDATE boats SET run_until=NULL, run_route=NULL, run_hold=0, run_cost=0, run_escort=false, rendezvous=false WHERE character_id=$1',
            [livingChar.id],
          );

          // R4-H2-009 / R4-H7-012 / R4-H9-003: Vacate/fold Ring Poker seats and burn escrowed stacks cleanly (§10.4 0-drift).
          await wipeRingAtDeath(client, livingChar.id, { ledger: G.ledger, notify: G.notify } as unknown as DomainValue);

          // R4-H7-012 / R4-H9-003: Forfeit active convoys and burn escrowed convoy_contracts fees (§10.4 0-drift).
          await voidConvoysAtBan(client, livingChar.id);

          // R4-H7-011 / R4-H9-003: Resolve active collateralized loans & open collateral_loan_requests (burning banned collateral without transferring to accomplices).
          await Loans.settleLoansAtBan(client, livingChar.id);

          // R4-H9-003: Cancel open Hot Loot listings and clear listed flag so banned items cannot be purchased post-ban.
          const openHotListings = (await client.query(
            "SELECT id FROM hot_loot_listings WHERE seller_character_id=$1 AND status='open' ORDER BY id ASC FOR UPDATE",
            [livingChar.id],
          )).rows;
          if (openHotListings.length) {
            await client.query(
              "UPDATE hot_loot_listings SET status='cancelled', cancelled_at=now() WHERE seller_character_id=$1 AND status='open'",
              [livingChar.id],
            );
            await client.query('UPDATE character_hot_loot SET listed=false WHERE character_id=$1 AND listed', [livingChar.id]);
          }

          // R4-H9-003: Forfeit banned principal's bodyguard_escrow and refund innocent principals guarded by the banned character (§10.4 0-drift).
          const bgOwn = (await client.query('SELECT bonus FROM bodyguard_escrow WHERE principal_id=$1 FOR UPDATE', [livingChar.id])).rows[0];
          if (bgOwn) {
            const bAmt = Math.max(0, Math.floor(Number(bgOwn.bonus || 0)));
            await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [livingChar.id]);
            if (bAmt > 0) {
              await G.ledger(client, { characterId: null, currency: 'cash', amount: -bAmt, reason: 'bodyguard:escrow:death', counterparty: livingChar.id });
            }
          }
          const bgGuarding = (await client.query(
            'SELECT principal_id, bonus FROM bodyguard_escrow WHERE guard_id=$1 ORDER BY principal_id ASC FOR UPDATE',
            [livingChar.id],
          )).rows;
          for (const row of bgGuarding) {
            const bAmt = Math.max(0, Math.floor(Number(row.bonus || 0)));
            await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [row.principal_id]);
            if (bAmt <= 0) continue;
            const paidP = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [row.principal_id, bAmt]);
            if (paidP.rowCount) {
              await G.ledger(client, { characterId: row.principal_id, currency: 'cash', amount: bAmt, reason: 'bodyguard:escrow:refund', counterparty: livingChar.id });
            } else {
              await G.ledger(client, { characterId: null, currency: 'cash', amount: -bAmt, reason: 'bodyguard:escrow:death', counterparty: livingChar.id });
            }
          }
          await client.query('UPDATE characters SET guarded_by=NULL, guarded_until=NULL, guard_hits_left=0 WHERE guarded_by=$1', [livingChar.id]);

          // Burn banned character's open War Book bets (§10.4 0-drift parity with runEstate).
          const wbRows = (await client.query(
            `SELECT b.id, b.amount FROM war_book_bets b
               JOIN war_book_pools p ON p.id = b.pool_id
              WHERE b.character_id=$1 AND p.status='open' FOR UPDATE OF b`,
            [livingChar.id],
          )).rows;
          const wbBurn = wbRows.reduce((acc: number, r: DomainValue) => acc + Math.max(0, Math.floor(Number(r.amount || 0))), 0);
          if (wbBurn > 0) {
            await G.ledger(client, { characterId: null, currency: 'cash', amount: -wbBurn, reason: 'war_book:death', counterparty: livingChar.id });
          }
          for (const r of wbRows) {
            await client.query('DELETE FROM war_book_bets WHERE id=$1', [r.id]);
          }

          // R4-H7-012: Refund innocent contributors on bounties targeting the banned player, and burn personal bounties posted by the banned player (§10.4 0-drift).
          const targetPots = (await client.query(
            'SELECT kind FROM bounties WHERE target_character=$1 ORDER BY kind ASC FOR UPDATE',
            [livingChar.id],
          )).rows;
          for (const p of targetPots) {
            await refundPot(client, livingChar.id, p.kind);
          }
          const remTargetBounty = Number((await client.query(
            'SELECT COALESCE(SUM(amount),0) s FROM bounties WHERE target_character=$1',
            [livingChar.id],
          )).rows[0].s);
          if (remTargetBounty > 0) {
            await G.ledger(client, { currency: 'cash', amount: -remTargetBounty, reason: 'death:bounty', counterparty: livingChar.id });
          }
          await client.query('DELETE FROM bounties WHERE target_character=$1', [livingChar.id]);
          await client.query('DELETE FROM bounty_contributors WHERE target_character=$1', [livingChar.id]);
          await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1', [livingChar.id]);
          await client.query('UPDATE bounties SET hitman=NULL, opens_at=NULL WHERE hitman=$1', [livingChar.id]);

          const postedBounties = (await client.query(
            `SELECT target_character, kind FROM bounty_contributors
              WHERE contributor=$1 AND NOT funder_gang
              ORDER BY target_character ASC, kind ASC`,
            [livingChar.id],
          )).rows;
          for (const pb of postedBounties) {
            const pot = (await client.query(
              'SELECT amount FROM bounties WHERE target_character=$1 AND kind=$2 FOR UPDATE',
              [pb.target_character, pb.kind],
            )).rows[0];
            const contrib = (await client.query(
              'SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 AND NOT funder_gang FOR UPDATE',
              [pb.target_character, pb.kind, livingChar.id],
            )).rows[0];
            if (!contrib) continue;
            const burnAmt = Math.max(0, Math.floor(Number(contrib.amount || 0)));
            await client.query(
              'DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 AND NOT funder_gang',
              [pb.target_character, pb.kind, livingChar.id],
            );
            if (pot) {
              const rem = Math.max(0, Math.floor(Number(pot.amount || 0)) - burnAmt);
              if (rem > 0) {
                await client.query('UPDATE bounties SET amount=$3 WHERE target_character=$1 AND kind=$2', [pb.target_character, pb.kind, rem]);
              } else {
                await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [pb.target_character, pb.kind]);
                await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2', [pb.target_character, pb.kind]);
              }
              if (burnAmt > 0) {
                await G.ledger(client, { characterId: null, currency: 'cash', amount: -burnAmt, reason: 'death:bounty', counterparty: pb.target_character });
              }
            }
          }

          // R3-H10-001: Forfeit open character-scoped cash & item escrows (0-drift §10.4).
          const openMktOrders = (await client.query(
            "SELECT id, qty, price FROM market_listings WHERE seller_character=$1 AND kind='order' AND status='live' ORDER BY id FOR UPDATE",
            [livingChar.id],
          )).rows;
          const mktOrderBurn = openMktOrders.reduce((s: number, r: DomainValue) => s + Math.max(0, Number(r.qty) * Number(r.price)), 0);
          if (mktOrderBurn > 0) {
            await G.ledger(client, { currency: 'cash', amount: -mktOrderBurn, reason: 'market:death', counterparty: livingChar.id });
          }
          for (const mo of openMktOrders) {
            await client.query("UPDATE market_listings SET status='expired', qty=0 WHERE id=$1", [mo.id]);
          }
          await burnBidsAtDeath(client, livingChar.id);

          const openLoans = (await client.query(
            "SELECT id, principal FROM loans WHERE lender_character=$1 AND status='open' ORDER BY id FOR UPDATE",
            [livingChar.id],
          )).rows;
          const loanBurn = openLoans.reduce((s: number, r: DomainValue) => s + Math.max(0, Math.floor(Number(r.principal || 0))), 0);
          if (loanBurn > 0) {
            await G.ledger(client, { currency: 'cash', amount: -loanBurn, reason: 'loan:death', counterparty: livingChar.id });
          }
          if (openLoans.length) {
            await client.query("DELETE FROM loans WHERE lender_character=$1 AND status='open'", [livingChar.id]);
          }

          const openSabs = (await client.query(
            "SELECT id, reward FROM sabotage_contracts WHERE poster_character=$1 AND status='open' ORDER BY id FOR UPDATE",
            [livingChar.id],
          )).rows;
          const sabBurn = openSabs.reduce((s: number, r: DomainValue) => s + Math.max(0, Math.floor(Number(r.reward || 0))), 0);
          if (sabBurn > 0) {
            await G.ledger(client, { currency: 'cash', amount: -sabBurn, reason: 'sabotage:death', counterparty: livingChar.id });
          }
          for (const sr of openSabs) {
            await client.query("UPDATE sabotage_contracts SET status='dead' WHERE id=$1", [sr.id]);
            await client.query("DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind='sabotage'", [sr.id]);
          }

          const openLobbies = (await client.query(
            "SELECT id, amount FROM commission_lobby_pots WHERE funder_character=$1 AND status='open' ORDER BY id FOR UPDATE",
            [livingChar.id],
          )).rows;
          const lobBurn = openLobbies.reduce((s: number, r: DomainValue) => s + Math.max(0, Math.floor(Number(r.amount || 0))), 0);
          if (lobBurn > 0) {
            await G.ledger(client, { currency: 'cash', amount: -lobBurn, reason: 'lobby:death', counterparty: livingChar.id });
          }
          if (openLobbies.length) {
            await client.query("UPDATE commission_lobby_pots SET status='dead' WHERE funder_character=$1 AND status='open'", [livingChar.id]);
          }

          const openDeedOffers = (await client.query(
            "SELECT id, amount FROM street_deed_offers WHERE buyer_character=$1 AND status='open' ORDER BY id FOR UPDATE",
            [livingChar.id],
          )).rows;
          const doBurn = openDeedOffers.reduce((s: number, r: DomainValue) => s + Math.max(0, Math.floor(Number(r.amount || 0))), 0);
          if (doBurn > 0) {
            await G.ledger(client, { currency: 'cash', amount: -doBurn, reason: 'deed:offer:death', counterparty: livingChar.id });
          }
          if (openDeedOffers.length) {
            await client.query("UPDATE street_deed_offers SET status='dead' WHERE buyer_character=$1 AND status='open'", [livingChar.id]);
          }

          await client.query('SELECT 1 FROM port_rendezvous_offers WHERE owner_id=$1 FOR UPDATE', [String(livingChar.id)]);
          const prBurn = Number((await client.query('SELECT COALESCE(SUM(fee),0) s FROM port_rendezvous_offers WHERE owner_id=$1', [String(livingChar.id)])).rows[0].s);
          if (prBurn > 0) {
            await G.ledger(client, { currency: 'cash', amount: -prBurn, reason: 'port:rendezvous:death', counterparty: livingChar.id });
          }
          await client.query('DELETE FROM port_rendezvous_offers WHERE owner_id=$1', [String(livingChar.id)]);

          await voidFavorsAtDeath(client, livingChar.id, null, 0);

          await client.query("SELECT 1 FROM listings WHERE seller_character=$1 AND item_kind IN ('cb','ammo') FOR UPDATE", [livingChar.id]);
          const exEsc = (await client.query("SELECT item_kind, SUM(qty) q FROM listings WHERE seller_character=$1 AND item_kind IN ('cb','ammo') GROUP BY item_kind", [livingChar.id])).rows;
          for (const e of exEsc) {
            await G.ledger(client, { currency: e.item_kind, amount: -Number(e.q), reason: 'death:escrow', counterparty: livingChar.id });
          }
          await client.query('DELETE FROM listings WHERE seller_character=$1', [livingChar.id]);

          // R3-H10-002: Release character-deposited operation_escrow & transfer active character-scoped item_instances back to account scope before alive=false.
          const opEscrows = (await client.query(
            `SELECT e.item_id, e.operation_id, i.template_id
               FROM operation_escrow e
               JOIN item_instances i ON i.id = e.item_id
              WHERE e.depositor_scope='character' AND e.depositor_id=$1
              ORDER BY e.item_id ASC
              FOR UPDATE`,
            [String(livingChar.id)],
          )).rows;
          for (const esc of opEscrows) {
            await client.query('DELETE FROM operation_escrow WHERE item_id=$1 AND operation_id=$2', [esc.item_id, esc.operation_id]);
            await client.query(
              `UPDATE item_instances
                  SET owner_scope='account', owner_id=$2, state='active', updated_at=now()
                WHERE id=$1 AND owner_scope='operation' AND owner_id=$3 AND state='escrowed'`,
              [esc.item_id, String(accountId), esc.operation_id],
            );
            const eventId = crypto.randomUUID();
            const guardKey = `ban_release:${esc.item_id}:${eventId}`;
            const reqHash = crypto.createHash('sha256').update(guardKey).digest('hex');
            await client.query(
              `INSERT INTO item_mutation_guards
                 (idempotency_key, mutation_kind, owner_scope, owner_id, request_hash, reservation_id, result_json, completed_at)
               VALUES ($1, 'release_escrow', 'account', $2, $3, $4, '{}', now())`,
              [guardKey, String(accountId), reqHash, esc.item_id],
            );
            await client.query(
              `INSERT INTO item_events
                 (id, event_key, event_kind, provenance_kind, item_id, template_id, quality,
                  from_owner_scope, from_owner_id, to_owner_scope, to_owner_id, reason, idempotency_key)
               VALUES ($1, 'released:0', 'released', 'used_in_operation', $2, $3, 'standard',
                       'operation', $4, 'account', $5, 'ban_operation_escrow', $6)`,
              [eventId, esc.item_id, esc.template_id, esc.operation_id, String(accountId), guardKey],
            );
          }
          const charItems = (await client.query(
            "SELECT id FROM item_instances WHERE owner_scope='character' AND owner_id=$1 AND state='active' ORDER BY id FOR UPDATE",
            [String(livingChar.id)],
          )).rows;
          for (const itemRow of charItems) {
            await transferItem(
              client,
              { scope: 'character', id: String(livingChar.id) },
              { scope: 'account', id: String(accountId) },
              String(itemRow.id),
            );
          }

          // Mark character inactive/dead while preserving cash/bank/ammo/cb columns for §10.4 zero-drift ledger conservation.
          await client.query('UPDATE characters SET alive=false WHERE id=$1', [livingChar.id]);
        }

        await client.query('COMMIT');
      } catch (e: DomainValue) {
        await client.query('ROLLBACK').catch(() => {});
        throw G.deadlockToRetry(e);
      } finally {
        client.release();
      }
      closeAccountSockets(accountId, 4003, 'banned'); // red-team R4 F1: cut live WS + Agent SSE + Consigliere SSE now
      return { ok: true };
    });
    app.post('/v1/mod/revoke', { preHandler: modAuth, schema: { body: modRevokeBodySchema } }, async (req: DomainValue) => {
      const { accountId } = req.body || {};
      if (typeof accountId !== 'string' || !accountId.trim()) throw new G.GameError('args', 'accountId required.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const updated = await client.query(
          `UPDATE accounts SET token_version=token_version+1,
             guest_bootstrap_retired_at=COALESCE(guest_bootstrap_retired_at, now()),
             recovery_code_hash=NULL WHERE id=$1`,
          [accountId],
        );
        if (!updated.rowCount) throw new G.GameError('not_found', 'No such account.');
        await A.invalidatePendingAuthFlows(client, accountId);
        await client.query('UPDATE agent_gateway_connections SET revoked_at=COALESCE(revoked_at, now()) WHERE account_id=$1 AND revoked_at IS NULL', [accountId]);
        await client.query('UPDATE agent_cloud_shifts SET enabled=false, updated_at=now() WHERE account_id=$1 AND enabled', [accountId]);
        await client.query('UPDATE agent_webhooks SET active=false WHERE account_id=$1 AND active', [accountId]);
        await client.query('COMMIT');
      } catch (e: DomainValue) {
        await client.query('ROLLBACK').catch(() => {});
        throw G.deadlockToRetry(e);
      } finally {
        client.release();
      }
      closeAccountSockets(accountId, 4008, 'token_revoked'); // cut any live socket + SSE too
      return { ok: true };
    });
    app.post('/v1/mod/kill', { preHandler: modAuth, schema: { body: modKillBodySchema } }, async (req: DomainValue) => {
      const { characterId, reason } = req.body || {};
      if (typeof characterId !== 'string' || !characterId.trim()) throw new G.GameError('args', 'characterId required.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const prelockedCharIds = await preLockVictimDeathCharacters(client, characterId);
        const liveBgPrincipals = (await client.query(
          'SELECT principal_id FROM bodyguard_escrow WHERE guard_id=$1 FOR UPDATE',
          [characterId],
        )).rows.map((r: DomainValue) => String(r.principal_id)).filter(Boolean);
        if (liveBgPrincipals.some((id: string) => !prelockedCharIds.has(id))) {
          throw new G.GameError('contention', 'Bodyguard escrow changed while locking target; retry.');
        }
        const victim = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [characterId])).rows[0];
        if (!victim) throw new G.GameError('no_target', 'No living character by that id.');
        const victimAcct = (await client.query('SELECT * FROM account_persistent WHERE account_id=$1 FOR UPDATE', [victim.account_id])).rows[0];
        if (!victimAcct) throw new G.GameError('no_account', 'Account record unavailable.');
        const victimOwned = await G.loadOwned(client, victim);
        const h = { ledger: G.ledger, notify: G.notify, victimAcct, victimOwned };
        const estate = await S.runEstate(client, h, victim, 'THE COMMISSION', { prelockedCharIds });
        await G.persistAccountFields(client, victim.account_id, victimAcct, G.ESTATE_ACCOUNT_FIELDS);
        if (reason) await G.track(client, victim.account_id, 'mod_kill_reason', { reason });
        await client.query('COMMIT');
        closeAccountSockets(victim.account_id, 4009, 'gang_changed');
        return { ok: true, heirId: estate.heirId };
      } catch (e: DomainValue) {
        await client.query('ROLLBACK').catch(() => {});
        throw G.deadlockToRetry(e);
      } finally {
        client.release();
      }
    });
    app.post('/v1/mod/confiscate', { preHandler: modAuth, schema: { body: modConfiscateBodySchema } }, async (req: DomainValue) => {
      const { characterId, amount } = req.body || {};
      if (typeof characterId !== 'string' || !characterId.trim()) throw new G.GameError('args', 'characterId required.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ch = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [characterId])).rows[0];
        if (!ch) throw new G.GameError('no_target', 'No living character by that id.');
        const pocket = Math.max(0, Math.floor(Number(ch.cash)));
        let want: DomainValue;
        if (amount === undefined || amount === null || amount === '') want = pocket; // "confiscate all"
        else {
          const n = Number(amount);
          want = typeof amount !== 'boolean' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
        }
        const amt = Math.max(0, Math.min(want, pocket));
        await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [characterId, amt]);
        await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [amt]);
        await G.ledger(client, { characterId, currency: 'cash', amount: -amt, reason: 'mod:confiscate' });
        await client.query('COMMIT');
        return { ok: true, confiscated: amt };
      } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw G.deadlockToRetry(e); }
      finally { client.release(); }
    });
    app.post('/v1/mod/invites', { preHandler: modAuth }, async (req: DomainValue) => {
      const parsePosInt = (raw: DomainValue, field: string, max: number) => {
        if (raw == null) return 1;
        if (typeof raw === 'boolean' || (typeof raw !== 'number' && typeof raw !== 'string')
          || (typeof raw === 'string' && !raw.trim())) {
          throw new G.GameError('args', `${field} must be a positive integer.`);
        }
        const n = Number(raw);
        if (!Number.isSafeInteger(n) || n < 1) throw new G.GameError('args', `${field} must be a positive integer.`);
        return Math.min(max, n);
      };
      const count = parsePosInt(req.body?.count, 'count', 100);
      const uses = parsePosInt(req.body?.uses, 'uses', 10000);
      const codes: DomainValue[] = [];
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (let i = 0; i < count; i++) {
          const code = generateInviteCode();
          await client.query('INSERT INTO invite_codes (code, uses_left, created_by) VALUES ($1,$2,$3)', [code, uses, req.modOperator || 'mod']);
          codes.push(code);
        }
        await client.query('COMMIT');
        return { codes, uses };
      } catch (e: DomainValue) {
        await client.query('ROLLBACK').catch(() => {});
        throw G.deadlockToRetry(e);
      } finally {
        client.release();
      }
    });
    app.post('/v1/mod/referral/push', { preHandler: modAuth }, async (req: DomainValue) =>
      G.startReferralPush(pool, req.body?.hours, req.body?.mult));
    app.get('/v1/mod/referral/push', { preHandler: modAuth }, async () => G.referralPushStatus(pool));
    app.get('/v1/mod/invariants', { preHandler: modAuth }, async () => runLedgerInvariants(pool));
    app.post('/v1/mod/alert/test', { preHandler: modAuth }, async () => {
      const configured = !!process.env.INVARIANT_WEBHOOK_URL;
      await alertDrift(pool, [{ name: 'test alert', note: 'fired from /admin — this is a drill, nothing is wrong' }], 'test');
      return { ok: true, configured,
        message: configured ? 'Test alert sent. If nothing arrives within a few seconds the URL is wrong or the channel was deleted — check the service logs for "invariant webhook failed".'
          : 'INVARIANT_WEBHOOK_URL is not set on THIS service, so the alert only reached the log. Set it and redeploy.' };
    });
    app.get('/v1/mod/funnel', { preHandler: modAuth }, async () => W.funnelStats(pool)); // new-player onboarding drop-off
    app.get('/v1/mod/overview', { preHandler: modAuth }, async () => Ops.opsOverview(pool)); // live-ops economy + player snapshot
    app.get('/v1/mod/economy-health', { preHandler: modAuth }, async () => economyHealthReport(pool)); // Wave 11 1-glance faucet:sink & checkpoints digest
    app.get('/v1/mod/activity', { preHandler: modAuth }, async (req: DomainValue) => Ops.opsActivity(pool, req.query?.limit)); // the live event feed
    app.get('/v1/mod/coach', { preHandler: modAuth }, async () => Ops.opsCoach(pool)); // the live coach census — where every active player is stuck
    app.get('/v1/mod/integrations', { preHandler: modAuth }, async () => Ops.integrationsStatus()); // the dormant retention/funnel wiring: live-vs-off + activation steps (env presence only, no secrets)
    app.get('/v1/mod/chain/params', { preHandler: modAuth }, async () => ChainParams.readChainParams());
    app.post('/v1/mod/chain/tx', { preHandler: modAuth }, async (req: DomainValue, reply: DomainValue) => {
      try {
        return await ChainParams.buildParamTx(req.body?.key, req.body?.values || {});
      } catch (e: DomainValue) { return reply.code(400).send({ error: 'bad_param', message: String(e.message || e) }); }
    });
    app.get('/v1/mod/engagement', { preHandler: modAuth }, async (req: DomainValue) => opsEngagement(pool, req.query?.days));
    app.get('/v1/mod/audit', { preHandler: modAuth }, async (req: DomainValue) => {
      const cid = req.query?.characterId;
      const tx = await pool.query('SELECT * FROM transactions WHERE ($1::text IS NULL OR character_id=$1) ORDER BY at DESC LIMIT 100', [cid || null]);
      const rng = await pool.query('SELECT * FROM rng_audit WHERE ($1::text IS NULL OR character_id=$1) ORDER BY at DESC LIMIT 100', [cid || null]);
      return { transactions: tx.rows, rng: rng.rows };
    });
    app.get('/v1/mod/bonds', { preHandler: modAuth }, async () =>
      ({ ...(await Bonds.bondStatus(pool)), oracle: await Chain.bondOracleHealth(pool) }));
    app.get('/v1/mod/treasury', { preHandler: modAuth }, async () => Treasury.runTreasuryInvariants(pool));
    app.get('/v1/mod/treasury/budget', { preHandler: modAuth }, async () => Treasury.stockBudget(pool));
    app.post('/v1/mod/treasury/keeper', { preHandler: modAuth }, async (req: DomainValue) =>
      Treasury.runStockBuyback(pool, { ticker: req.body?.ticker, priceEthPerUnit: guardNumericInput(req.body?.price, 'price'),
        maxEth: guardNumericInput(req.body?.maxEth, 'maxEth'), ref: req.body?.ref, txHash: modRealTxHash(req) }));
    app.post('/v1/mod/treasury/buy', { preHandler: modAuth }, async (req: DomainValue) =>
      Treasury.recordStockBuy(pool, { ref: req.body?.ref, ticker: req.body?.ticker,
        units: req.body?.units, ethSpent: req.body?.ethSpent, txHash: modRealTxHash(req),
        bootstrap: req.body?.bootstrap === true, checkBudget: true }));
    app.post('/v1/mod/treasury/distribute', { preHandler: modAuth }, async (req: DomainValue) =>
      Brokers.distributeBuy(pool, { ref: req.body?.ref }));
    app.get('/v1/mod/treasury/deliveries', { preHandler: modAuth }, async () => ({
      board: await StockDeliver.stockDeliveryBoard(pool), plan: await StockDeliver.planStockDeliveries(pool) }));
    app.post('/v1/mod/treasury/deliver', { preHandler: modAuth }, async (req: DomainValue) =>
      StockDeliver.deliverStock(pool, { epochId: req.body?.epochId, accountId: req.body?.accountId,
        ticker: req.body?.ticker, units: req.body?.units, txHash: modRealTxHash(req) }));
    app.post('/v1/mod/treasury/deliveries/run', { preHandler: modAuth }, async () =>
      StockDeliver.runStockDeliveryKeeper(pool));
    app.post('/v1/mod/treasury/tax', { preHandler: modAuth }, async (req: DomainValue) =>
      Treasury.recordSellTax(pool, { ref: req.body?.ref, omrTaxed: req.body?.omrTaxed, priceOmrPerEth: req.body?.price,
        txHash: modRealTxHash(req), bootstrap: req.body?.bootstrap === true }));
    app.post('/v1/mod/bank/harvest', { preHandler: modAuth }, async (req: DomainValue) =>
      Treasury.recordHarvestFee(pool, { ref: req.body?.ref, asset: req.body?.asset,
        amount: req.body?.amount, payer: req.body?.payer, txHash: modRealTxHash(req) }));
    // ── THE CITY LEG (the Bank's §4.1 distribution, src/bank.js) ────────────────────────────────
    app.get('/v1/mod/bank', { preHandler: modAuth }, async () => Bank.runBankInvariants(pool));
    app.post('/v1/mod/bank/buy', { preHandler: modAuth }, async (req: DomainValue) =>
      Bank.recordBankBuy(pool, { ref: req.body?.ref, asset: req.body?.asset,
        spent: guardNumericInput(req.body?.spent, 'spent'), omrBought: guardNumericInput(req.body?.omr, 'omr'),
        bootstrap: req.body?.bootstrap === true, txHash: modRealTxHash(req) }));
    app.post('/v1/mod/bank/epoch', { preHandler: modAuth }, async (req: DomainValue) => {
      const raw = req.body?.endDay;
      if (raw == null) return Bank.runCityLeg(pool, {});
      if (typeof raw === 'boolean' || (typeof raw === 'string' && !raw.trim())) {
        throw new G.GameError('args', 'endDay must be a non-negative integer.');
      }
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 0) throw new G.GameError('args', 'endDay must be a non-negative integer.');
      return Bank.runCityLeg(pool, { endDay: n });
    });
    // ── THE FAMILY BUYBACK (the treasury→family split's keeper, src/community.js) ───────────────
    app.get('/v1/mod/community', { preHandler: modAuth }, async () => Community.runFamilyBuybackInvariants(pool));
    app.post('/v1/mod/community/buy', { preHandler: modAuth }, async (req: DomainValue) =>
      Community.runFamilyBuyback(pool, { currency: req.body?.currency, priceOmr: guardNumericInput(req.body?.price, 'price'),
        ...(req.body?.maxSpend != null ? { maxSpend: Number(guardNumericInput(req.body.maxSpend, 'maxSpend')) } : {}),
        bootstrap: req.body?.bootstrap === true, txHash: modRealTxHash(req) }));
    // ── THE TOKEN-HEALTH BOARD (src/tokenhealth.js) ────────────────────────────────────────────
    app.get('/v1/mod/tokenhealth', { preHandler: modAuth }, async (req: DomainValue) =>
      TokenHealth.tokenHealth(pool, { ...(req.query?.days != null ? { days: Number(req.query.days) } : {}) }));
    app.get('/v1/mod/desk', { preHandler: modAuth }, async () => Desk.runDeskInvariants(pool));
    app.post('/v1/mod/desk/open', { preHandler: modAuth }, async () => Desk.openAuction(pool));
    app.post('/v1/mod/desk/fill', { preHandler: modAuth }, async (req: DomainValue) =>
      Desk.recordAuctionBuy(pool, { ref: req.body?.ref, accountId: req.body?.account,
        omr: req.body?.omr, txHash: modRealTxHash(req) }));
    app.post('/v1/mod/desk/fees', { preHandler: modAuth }, async (req: DomainValue) =>
      Desk.recordPolFees(pool, { ref: req.body?.ref, eth: req.body?.eth, txHash: modRealTxHash(req) }));
    app.post('/v1/mod/desk/buy', { preHandler: modAuth }, async (req: DomainValue) =>
      Desk.runDeskBuyback(pool, { ref: req.body?.ref, ethToSpend: req.body?.eth,
        priceEthPerOmr: req.body?.price, txHash: modRealTxHash(req) }));
    app.post('/v1/mod/bond/fund', { preHandler: modAuth }, async (req: DomainValue) => Bonds.fundBondTranche(pool, guardNumericInput(req.body?.omr, 'omr'))); // top up the tranche
    app.post('/v1/mod/bond/offer', { preHandler: modAuth }, async (req: DomainValue) => {
      const rawDay = req.body?.day;
      const day = rawDay == null ? null : parseNonNegInt(rawDay, 'day');
      if (day != null && day > 2147483647) {
        throw new G.GameError('day', 'day must be a valid INT4 day number.');
      }
      return Bonds.setBondOffering(pool, guardNumericInput(req.body?.omr, 'omr'), day);
    });
    app.post('/v1/mod/bond/simulate', { preHandler: modAuth }, async (req: DomainValue) => // QA/comp until the paywall (the Store precedent)
      Bonds.recordBond(pool, { nonce: parseNonNegInt(req.body?.nonce, 'nonce'), accountId: req.body?.account, payer: req.body?.payer, principalEth: guardNumericInput(req.body?.principalEth, 'principalEth'), priceOmrPerEth: guardNumericInput(req.body?.price, 'price'), discountBps: guardNumericInput(req.body?.discountBps, 'discountBps'), txHash: modRealTxHash(req) }));
    app.post('/v1/mod/reserve/fund', { preHandler: modAuth }, async (req: DomainValue) => Chain.fundReserve(pool, guardNumericInput(req.body?.amount, 'amount')));
    app.get('/v1/mod/reserve', { preHandler: modAuth }, async () => Chain.reserveStatus(pool));
    app.post('/v1/mod/reserve/claimed', { preHandler: modAuth }, async (req: DomainValue) =>
      Chain.markClaimed(pool, parseNonNegInt(req.body?.nonce, 'nonce')));
    app.get('/v1/mod/deeds/stranded', { preHandler: modAuth }, async () => Chain.strandedDeeds(pool));
    app.get('/v1/mod/items/stranded', { preHandler: modAuth }, async () => Chain.strandedItems(pool));
    app.post('/v1/mod/deeds/recover', { preHandler: modAuth }, async (req: DomainValue) =>
      Chain.recoverStrandedDeed(pool, { street: req.body?.street, tokenId: req.body?.tokenId }));
    app.post('/v1/mod/fees/record', { preHandler: modAuth }, async (req: DomainValue) =>
      Fees.recordFeePayment(pool, { nonce: req.body?.nonce, kind: req.body?.kind,
        payer: req.body?.payer, amountWei: req.body?.amountWei, txHash: modRealTxHash(req) })); // D-MED2: strip caller txHash unless the QA flag is set
    app.get('/v1/mod/vig', { preHandler: modAuth }, async () =>
      ({ status: await Vig.vigStatus(pool), invariants: await Vig.runVigInvariants(pool) }));
    app.post('/v1/mod/vig/buyback', { preHandler: modAuth }, async (req: DomainValue) =>
      Vig.runVigBuyback(pool, { priceOmrPerEth: req.body?.priceOmrPerEth, maxEth: req.body?.maxEth,
        txHash: modRealTxHash(req) }));
    app.post('/v1/mod/vig/prizes', { preHandler: modAuth }, async (req: DomainValue) => {
      const winners = req.body?.winners;
      if (!Array.isArray(winners) || winners.some((w: DomainValue) => !w || typeof w !== 'object' || Array.isArray(w))) {
        throw new G.GameError('args', 'winners must be an array of winner objects.');
      }
      return Vig.payPrizes(pool, winners);
    });
    app.get('/v1/mod/dexbot', { preHandler: modAuth }, async () =>
      ({ board: await DexBot.dexBotBoard(pool), invariants: await DexBot.runDexBotInvariants(pool) }));
    app.post('/v1/mod/dexbot/buyback', { preHandler: modAuth }, async (req: DomainValue) =>
      DexBot.runDexBuyback(pool, { maxEth: req.body?.maxEth }));
    app.post('/v1/mod/dexbot/pol', { preHandler: modAuth }, async (req: DomainValue) =>
      DexBot.runPolPairing(pool, { maxEth: req.body?.maxEth }));
    app.post('/v1/mod/drop/load', { preHandler: modAuth, bodyLimit: 8 * 1024 * 1024 }, async (req: DomainValue) =>
      Drop.loadAllocations(pool, req.body?.rows));
    app.post('/v1/mod/drop/window', { preHandler: modAuth }, async (req: DomainValue) =>
      Drop.setDropWindow(pool, req.body?.opensAt, req.body?.closesAt));
    app.get('/v1/mod/drop', { preHandler: modAuth }, async () => Drop.dropStatus(pool));
    app.get('/v1/mod/revenue', { preHandler: modAuth }, async () => Store.revenueStatus(pool));
    app.get('/v1/mod/router', { preHandler: modAuth }, async () => Router.routerBoard(pool));
    app.post('/v1/mod/store/grant', { preHandler: modAuth }, async (req: DomainValue) =>
      Store.recordStorePurchase(pool, { nonce: parseNonNegInt(req.body?.nonce, 'nonce'), sku: req.body?.sku,
        payer: req.body?.payer, amountWei: req.body?.amountWei, txHash: modRealTxHash(req), routing: { route: 'simulation' } })); // QA-only simulated receipt
    app.get('/v1/mod/dev', { preHandler: modAuth }, async () => {
      const d = (await pool.query('SELECT omr, lifetime FROM dev_fund WHERE id=1')).rows[0] || { omr: 0, lifetime: 0 };
      return { omr: Number(d.omr), lifetime: Number(d.lifetime), taxBps: withdrawTaxBps(), devBps: TAX.DEV_BPS };
    });
    app.post('/v1/mod/dev/claim', { preHandler: modAuth }, async (req: DomainValue) => {
      const rawAccountId = req.body?.accountId;
      if (typeof rawAccountId !== 'string' || !rawAccountId.trim()) throw new G.GameError('account', 'accountId required');
      const accountId = rawAccountId.trim();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const acct = (await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0];
        if (!acct) throw new G.GameError('no_account', 'No such account.');
        const d = (await client.query('SELECT omr FROM dev_fund WHERE id=1 FOR UPDATE')).rows[0];
        const amt = Number(d?.omr || 0);
        if (!(amt > 0)) throw new G.GameError('empty', 'nothing to claim');
        await client.query('UPDATE dev_fund SET omr = 0 WHERE id=1');
        await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, d.omr]);
        await client.query('INSERT INTO transactions (id, account_id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5,$6)',
          [crypto.randomUUID(), accountId, 'omr', d.omr, 'tax:dev:claim', 'dev_fund']);
        await client.query('COMMIT');
        return { claimed: amt };
      } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw G.deadlockToRetry(e); }
      finally { client.release(); }
    });
    app.get('/v1/mod/emission', { preHandler: modAuth }, async () => {
      const sp = (await pool.query('SELECT balance, lifetime_funded, lifetime_paid FROM stake_pool WHERE id=1')).rows[0] || {};
      const staked = Number((await pool.query('SELECT COALESCE(SUM(staked),0) s FROM account_persistent')).rows[0].s);
      const pending = Number((await pool.query('SELECT COALESCE(SUM(rewards),0) s FROM account_persistent')).rows[0].s);
      return { poolBalance: Number(sp.balance || 0), lifetimeFunded: Number(sp.lifetime_funded || 0),
        lifetimePaid: Number(sp.lifetime_paid || 0), totalStaked: staked, pendingRewards: pending,
        backed: pending > 0 ? Math.min(1, Number(sp.balance || 0) / pending) : 1 };
    });
    app.post('/v1/mod/emission/fund', { preHandler: modAuth }, async (req: DomainValue) => {
      const raw = req.body?.amount;
      if (raw == null || typeof raw === 'boolean' || (typeof raw !== 'number' && typeof raw !== 'string')
        || (typeof raw === 'string' && !raw.trim())) {
        throw new G.GameError('amount', 'Positive amounts only.');
      }
      const parsed = Number(raw);
      const amt = Math.round(parsed * 1e6) / 1e6;
      if (!Number.isFinite(parsed) || !(amt >= 1e-6)) throw new G.GameError('amount', 'Positive amounts only.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const f = (await client.query('SELECT fund FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
        if (!f) throw new G.GameError('fund', 'Event fund record unavailable.');
        if (Number(f.fund) < amt) throw new G.GameError('fund', `The event fund holds ${Math.floor(Number(f.fund))} $OMR — not ${amt}.`);
        await client.query('UPDATE street_tax SET fund = fund - $1 WHERE id=1', [amt]);
        const upd = await client.query('UPDATE stake_pool SET balance = balance + $1, lifetime_funded = lifetime_funded + $1 WHERE id=1', [amt]);
        if (!upd.rowCount) throw new G.GameError('fund', 'Stake pool record unavailable.');
        await client.query('COMMIT');
        return { ok: true, funded: amt, fromEventFund: true };
      } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw G.deadlockToRetry(e); } finally { client.release(); }
    });
    app.post('/v1/mod/invariants/checkpoint', { preHandler: modAuth }, async (req: DomainValue) => {
      const name = String(req.body?.name || '').trim();
      const reason = String(req.body?.reason || '').trim().slice(0, 240);
      const rawDrift = req.body?.baselineDrift;
      if (rawDrift == null) {
        throw new G.GameError('args', 'baselineDrift must be a finite number.');
      }
      const baselineDrift = Number(guardNumericInput(rawDrift, 'baselineDrift'));
      if (name !== 'car conservation') {
        throw new G.GameError('bad_checkpoint', 'Only audited car conservation checkpoints are supported.');
      }
      if (!Number.isFinite(baselineDrift)) {
        throw new G.GameError('args', 'baselineDrift must be a finite number.');
      }
      if (reason.length < 8) {
        throw new G.GameError('args', 'Provide an explicit audit reason (at least 8 characters).');
      }
      const checkValid = await validateInvariantCheckpoint(pool, name, baselineDrift, {
        force: Boolean(req.body?.force),
        reason,
        modActor: String(req.modOperator || ''),
      });
      if (!checkValid.ok) {
        throw new G.GameError('bad_checkpoint', checkValid.error || 'Checkpoint validation failed.');
      }
      await pool.query(
        `INSERT INTO invariant_checkpoints (name, baseline_drift, reason, created_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (name) DO UPDATE SET baseline_drift=$2, reason=$3, created_at=now()`,
        [name, baselineDrift, reason],
      );
      const inv = await runLedgerInvariants(pool, { alert: false });
      const check = inv.checks.find((c: DomainValue) => c.name === name) || null;
      return { ok: true, name, baselineDrift, reason, check, allOk: inv.ok };
    });
}
