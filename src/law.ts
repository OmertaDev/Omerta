import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE LAW / RICO / INFORMANTS — the state-run PvE antagonist (design omerta-law-rico-design.md).
import crypto from 'node:crypto';
import { GameError, ledger, rngLog, notify, track, bus, npcTier } from './game.ts';
import { bumpHonor } from './honor.ts';
import { LAW, M3, rapStageOf, bribeCostOf, retainerActive, witproActive, envelopeActive, bustProbOf,
         cityLawEventOf, dayOf, cityHourOf, HONOR, jailed, inHole, hospitalized, safeHoused, usd } from './rules.ts';
import { spendOmr } from './vanity.ts';
import { decayedScrutiny } from './business.ts';
import { activeEscrowedCashOf } from './hotloot.ts';
import { unwindPortRendezvousOffersForLaw } from './port.ts';
import { rookieShielded, sleepWindowActive } from './social/shared.ts';
import { assertKnownExcludingOwnBounty } from './social/contracts.ts';

async function familyFoundationTier(client: PoolClientLike, characterId: DomainValue, indictedAt: DomainValue = null) {
  const r = (await client.query(
    'SELECT g.foundation, gm.joined_at FROM gang_members gm JOIN gangs g ON g.id = gm.gang_id WHERE gm.character_id=$1', [characterId])).rows[0];
  if (!r) return 0;
  if (indictedAt && r.joined_at && new Date(r.joined_at) > new Date(indictedAt)) return 0;
  return Number(r.foundation || 0);
}

function appliedFoundationTier(ch: CharacterRecord, h: ActionContext) {
  const tier = Number(h.owned?.gang?.foundation || 0);
  const joinedAt = h.owned?.gangJoinedAt;
  if (ch.indicted_at && joinedAt && new Date(joinedAt) > new Date(ch.indicted_at)) return 0;
  return tier;
}

// ── GET /v1/law — the public rap sheet + docket ──
export function lawBoard(ch: CharacterRecord, h: DomainValue, escrowedCash = 0) {
  const acct = h.acct || {};
  const exposure = Number(ch.heat_exposure || 0);
  const escrowed = Math.max(0, Math.floor(Number(escrowedCash || h?.escrowedCash || 0)));
  const ev = cityLawEventOf(dayOf());
  const indicted = !!ch.indicted_at;
  const foundationTier = appliedFoundationTier(ch, h); // THE FOUNDATION: the family charity softens the trial (freeload-gated)
  const ricoSeals = Number(acct.rico_seals || 0);
  const sealCut = 0.03 * Math.min(5, Math.max(0, ricoSeals));
  const rawConvictionP = indicted ? bustProbOf(ch, Date.now(), foundationTier) : 0;
  const effConvictionP = indicted ? (sealCut > 0 ? Math.min(rawConvictionP, Math.max(0.05, rawConvictionP - sealCut)) : rawConvictionP) : 0;
  const maxFrontScrutiny = (h.owned?.businesses || []).reduce(
    (mx: number, b: DomainValue) => Math.max(mx, Math.round(decayedScrutiny(b))),
    0,
  );
  return {
    stage: rapStageOf(exposure, ch.indicted_at),
    exposure: Math.round(exposure),
    ricoSeals,
    maxFrontScrutiny,
    thresholds: { watched: LAW.WATCHED_AT, investigation: LAW.INVESTIGATE_AT, indict: LAW.INDICT_AT },
    watch: LAW.WATCH,                                   // heat above this feeds the case
    bribeCost: indicted ? null : bribeCostOf(exposure, Number(ch.cash || 0) + Number(ch.bank || 0) + escrowed), // the beat cop can't drop a filed case
    bribeClears: LAW.BRIBE_CLEAR,
    retainer: { cost: LAW.RETAINER_COST,
      active: retainerActive(ch),
      seconds: retainerActive(ch) ? Math.max(0, Math.ceil((new Date(ch.retainer_until).getTime() - Date.now()) / 1000)) : 0 },
    envelope: { cost: LAW.ENVELOPE_OMR, gainMult: LAW.ENVELOPE_GAIN_MULT, bleedMult: LAW.ENVELOPE_BLEED_MULT,
      active: envelopeActive(ch),
      seconds: envelopeActive(ch) ? Math.max(0, Math.ceil((new Date(ch.envelope_until).getTime() - Date.now()) / 1000)) : 0 },
    indicted,
    graceSeconds: indicted ? Math.max(0, Math.ceil((new Date(ch.indicted_at).getTime() + LAW.INDICT_GRACE_MS - Date.now()) / 1000)) : 0,
    convictionOdds: indicted ? Math.round(effConvictionP * 100) : null,
    forfeitRate: LAW.FORFEIT_RATE,
    plea: indicted ? { forfeitRate: LAW.PLEA_FORFEIT_RATE, jailSeconds: LAW.PLEA_JAIL_S } : null,
    jury: { bought: !!ch.jury_bought, cost: LAW.JURY_COST_OMR, cashCost: 75000, fixerTier: npcTier(h, 'fixer'), fixerStandingGoal: 3, cuts: LAW.JURY_BUST_MULT },
    rat: !!acct.rat,
    witpro: { active: witproActive(ch),
      seconds: witproActive(ch) ? Math.max(0, Math.ceil((new Date(ch.witpro_until).getTime() - Date.now()) / 1000)) : 0,
      available: !!acct.rat && !ch.witpro_until },
    cityEvent: { id: ev.id, name: ev.name, exposureMult: LAW.EXPOSURE_EVENT[ev.id] ?? 1 },
    patrol: cityHourOf().patrol,
  };
}

async function trimInformantsToExposure(client: PoolClientLike, targetId: DomainValue, exposure: number) {
  const cap = Math.max(0, Math.floor(exposure));
  if (cap <= 0) {
    await client.query('DELETE FROM informants WHERE target_character=$1', [targetId]);
    return;
  }
  const rows = (await client.query(
    'SELECT id, seed FROM informants WHERE target_character=$1 ORDER BY created_at DESC, id DESC FOR UPDATE',
    [targetId],
  )).rows;
  let budget = cap;
  for (const row of rows) {
    const seed = Math.max(0, Math.floor(Number(row.seed || 0)));
    if (budget <= 0) {
      await client.query('DELETE FROM informants WHERE id=$1', [row.id]);
    } else if (seed > budget) {
      await client.query('UPDATE informants SET seed=$2 WHERE id=$1', [row.id, budget]);
      budget = 0;
    } else {
      budget -= seed;
    }
  }
}

// ── Phase 1 — the bribe (knock the case down a band) ──
export async function bribe(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no reaching the beat cop from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No reaching the beat cop from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before squaring up with the precinct.");
  if (ch.indicted_at) throw new GameError('indicted', 'The case is filed — the beat cop is off it. See a lawyer.');
  if (safeHoused(ch)) throw new GameError('safe', "You won't meet a cop while you're to ground.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no meeting beat cops under marshal cover.");
  const exposure = Number(ch.heat_exposure || 0);
  if (exposure < LAW.WATCH) throw new GameError('clean', "Nothing to bribe away — you're not on anyone's radar.");
  const escrowed = await activeEscrowedCashOf(client, ch);
  const cost = bribeCostOf(exposure, Number(ch.cash || 0) + Number(ch.bank || 0) + escrowed);
  if (Number(ch.cash) < cost) throw new GameError('cash', `The envelope needs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  ch.heat_exposure = Math.max(0, exposure - LAW.BRIBE_CLEAR);
  await trimInformantsToExposure(client, ch.id, ch.heat_exposure);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cost]); // seized cash → the buyback pool
  await ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'law:bribe' });
  return { ok: true, cost, exposure: Math.round(ch.heat_exposure), stage: rapStageOf(ch.heat_exposure, ch.indicted_at) };
}

// ── Phase 1 — the lawyer (a time-boxed retainer that softens the bust) ──
export async function retainer(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no calling a lawyer from solitary.");
  const cost = LAW.RETAINER_COST;
  if (Number(ch.cash) < cost) throw new GameError('cash', `The retainer is ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  const base = retainerActive(ch) ? new Date(ch.retainer_until).getTime() : Date.now();
  ch.retainer_until = new Date(base + LAW.RETAINER_MS);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cost]);
  await ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'law:retainer' });
  return { ok: true, cost, retainerSeconds: Math.ceil((new Date(ch.retainer_until).getTime() - Date.now()) / 1000) };
}

// ── THE ENVELOPE — the standing graft: pay $OMR to keep the cops burying your file ──
export async function payEnvelope(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no reaching the precinct from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No reaching the precinct from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before paying the precinct.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before dropping an envelope at the precinct.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no precinct envelopes under marshal cover.");
  await spendOmr(client, h, LAW.ENVELOPE_OMR, 'law:envelope'); // gates on h.acct.omr, debits in-memory, ledgers the burn
  const base = envelopeActive(ch) ? new Date(ch.envelope_until).getTime() : Date.now();
  ch.envelope_until = new Date(base + LAW.ENVELOPE_MS);
  await track(client, ch.account_id, 'envelope', { omr: LAW.ENVELOPE_OMR });
  return { ok: true, spent: LAW.ENVELOPE_OMR, gainMult: LAW.ENVELOPE_GAIN_MULT,
    envelopeSeconds: Math.ceil((new Date(ch.envelope_until).getTime() - Date.now()) / 1000) };
}

// Cancel/refund open refundable cash escrows owned by `ch` until the RICO forfeiture shortfall is covered.
// Each cancelled escrow posts its exact §10.4 refund ledger row into `ch.cash`, then the caller immediately
// seizes from `ch.cash` via a single `law:forfeit`/`law:plea` sink into `street_tax`, keeping 0 drift.
async function collectLawForfeiture(
  client: PoolClientLike,
  ch: DomainValue,
  rate: number,
  reason: 'law:forfeit' | 'law:plea',
  opts: { failClosedOnShortfall?: boolean } = {},
): Promise<number> {
  const escrowed = await activeEscrowedCashOf(client, ch);
  const want = Math.floor((Number(ch.cash || 0) + Number(ch.bank || 0) + escrowed) * rate);
  if (want <= 0) return 0;

  let seized = 0;
  const pullLiquid = () => {
    const need = want - seized;
    if (need <= 0) return;
    const fromPocket = Math.min(need, Math.max(0, Math.floor(Number(ch.cash || 0))));
    if (fromPocket > 0) {
      ch.cash = Number(ch.cash) - fromPocket;
      seized += fromPocket;
    }
    const remNeed = want - seized;
    if (remNeed > 0) {
      const fromBank = Math.min(remNeed, Math.max(0, Math.floor(Number(ch.bank || 0))));
      if (fromBank > 0) {
        ch.bank = Number(ch.bank) - fromBank;
        ch.bank_intransit = Math.min(Number(ch.bank_intransit || 0), Number(ch.bank));
        seized += fromBank;
      }
    }
  };

  pullLiquid();

  if (seized < want) {
    const charId = String(ch.id);
    const acctId = String(ch.account_id || '');
    const releaseToPocket = async (amt: number, refundReason: string, counterparty?: string) => {
      const cleanAmt = Math.max(0, Math.floor(amt));
      if (cleanAmt <= 0) return;
      ch.cash = Number(ch.cash) + cleanAmt;
      await ledger(client, {
        characterId: charId,
        currency: 'cash',
        amount: cleanAmt,
        reason: refundReason,
        ...(counterparty ? { counterparty } : {}),
      });
      pullLiquid();
    };

    // 1. WG Material Buy Orders
    if (seized < want) {
      const wgRows = (await client.query(
        `SELECT id, escrow_remaining FROM wg_material_orders
          WHERE status='open' AND (buyer_character_id=$1 OR buyer_account_id=$2)
          ORDER BY escrow_remaining DESC, id ASC FOR UPDATE`,
        [charId, acctId],
      )).rows;
      for (const r of wgRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.escrow_remaining || 0)));
        await client.query(
          "UPDATE wg_material_orders SET status='cancelled', escrow_remaining=0, cancelled_at=now() WHERE id=$1",
          [r.id],
        );
        await releaseToPocket(amt, 'market:wg:refund');
      }
    }

    // 2. Open Sabotage Contracts (personal cash only — never gang treasury)
    if (seized < want) {
      const sabRows = (await client.query(
        `SELECT id, reward FROM sabotage_contracts
          WHERE status='open' AND poster_character=$1
          ORDER BY reward DESC, id ASC FOR UPDATE`,
        [charId],
      )).rows;
      for (const r of sabRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.reward || 0)));
        await client.query("UPDATE sabotage_contracts SET status='cancelled' WHERE id=$1", [r.id]);
        await client.query("DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind='sabotage'", [r.id]);
        await releaseToPocket(amt, 'sabotage:refund', String(r.id));
      }
    }

    // 3. Bodyguard Hazard Escrow
    if (seized < want) {
      const bgRow = (await client.query(
        'SELECT bonus FROM bodyguard_escrow WHERE principal_id=$1 FOR UPDATE',
        [charId],
      )).rows[0];
      if (bgRow) {
        const amt = Math.max(0, Math.floor(Number(bgRow.bonus || 0)));
        await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [charId]);
        await releaseToPocket(amt, 'bodyguard:escrow:refund');
      }
    }

    // 4. Open Loan Offers
    if (seized < want) {
      const loanRows = (await client.query(
        `SELECT id, principal FROM loans
          WHERE status='open' AND lender_character=$1
          ORDER BY principal DESC, id ASC FOR UPDATE`,
        [charId],
      )).rows;
      for (const r of loanRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.principal || 0)));
        await client.query("UPDATE loans SET status='cancelled' WHERE id=$1", [r.id]);
        await releaseToPocket(amt, 'loan:refund');
      }
    }

    // 5. Open Front B2B Supply Orders
    if (seized < want) {
      const b2bRows = (await client.query(
        `SELECT id, price FROM business_b2b_orders
          WHERE status='open' AND (buyer_character=$1 OR buyer_account=$2)
          ORDER BY price DESC, id ASC FOR UPDATE`,
        [charId, acctId],
      )).rows;
      for (const r of b2bRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.price || 0)));
        await client.query("UPDATE business_b2b_orders SET status='cancelled' WHERE id=$1", [r.id]);
        await releaseToPocket(amt, 'b2b:refund', String(r.id));
      }
    }

    // 6. Open Market Buy Orders (kind='order' — cash-only buyer escrows)
    if (seized < want) {
      const mktRows = (await client.query(
        `SELECT id, qty, price FROM market_listings
          WHERE status='live' AND kind='order' AND seller_character=$1
          ORDER BY (qty * price) DESC, id ASC FOR UPDATE`,
        [charId],
      )).rows;
      for (const r of mktRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.qty || 0) * Number(r.price || 0)));
        await client.query("UPDATE market_listings SET qty=0, status='cancelled' WHERE id=$1", [r.id]);
        await releaseToPocket(amt, 'market:refund');
      }
    }

    // 7. Open Favors
    if (seized < want) {
      const favRows = (await client.query(
        `SELECT id, pay FROM favors
          WHERE status='open' AND poster_character=$1
          ORDER BY pay DESC, id ASC FOR UPDATE`,
        [charId],
      )).rows;
      for (const r of favRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.pay || 0)));
        await client.query("UPDATE favors SET status='cancelled' WHERE id=$1", [r.id]);
        await client.query('DELETE FROM public_favors WHERE favor_id=$1', [r.id]);
        await client.query('DELETE FROM family_favors WHERE favor_id=$1', [r.id]);
        await releaseToPocket(amt, 'favor:refund');
      }
    }

    // 8. Open/Paused Agent Retainers
    if (seized < want) {
      const retRows = (await client.query(
        `SELECT id, reward FROM agent_retainers
          WHERE status IN ('open', 'paused') AND (employer_character=$1 OR employer_account=$2)
          ORDER BY reward DESC, id ASC FOR UPDATE`,
        [charId, acctId],
      )).rows;
      for (const r of retRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.reward || 0)));
        await client.query("UPDATE agent_retainers SET status='cancelled', completed_at=now() WHERE id=$1", [r.id]);
        await releaseToPocket(amt, 'syndicate:retainer:cancel');
      }
    }

    // 9. Feud Peace Tribute Escrows (also clears peace offer to avoid leaving a $0 bait offer)
    if (seized < want && acctId) {
      const feudRows = (await client.query(
        `SELECT target_account, tribute_cash FROM feud_tribute_escrow
          WHERE from_account=$1
          ORDER BY tribute_cash DESC, target_account ASC FOR UPDATE`,
        [acctId],
      )).rows;
      for (const r of feudRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.tribute_cash || 0)));
        await client.query('DELETE FROM feud_tribute_escrow WHERE from_account=$1 AND target_account=$2', [acctId, r.target_account]);
        await client.query('DELETE FROM feud_peace_offers WHERE from_account=$1 AND target_account=$2', [acctId, r.target_account]);
        await releaseToPocket(amt, 'feud:refund');
      }
    }

    // 10. Open Street Deed Buy Offers
    if (seized < want) {
      const deedRows = (await client.query(
        `SELECT id, amount FROM street_deed_offers
          WHERE status='open' AND (buyer_character=$1 OR buyer_account=$2)
          ORDER BY amount DESC, id ASC FOR UPDATE`,
        [charId, acctId],
      )).rows;
      for (const r of deedRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.amount || 0)));
        await client.query("UPDATE street_deed_offers SET status='cancelled' WHERE id=$1", [r.id]);
        await releaseToPocket(amt, 'deed:offer:refund', String(r.id));
      }
    }

    // 11. Open Commission Lobby Pots (personal cash only)
    if (seized < want) {
      const lobRows = (await client.query(
        `SELECT id, amount FROM commission_lobby_pots
          WHERE status='open' AND funder_character=$1
          ORDER BY amount DESC, id ASC FOR UPDATE`,
        [charId],
      )).rows;
      for (const r of lobRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.amount || 0)));
        await client.query("UPDATE commission_lobby_pots SET status='cancelled' WHERE id=$1", [r.id]);
        await releaseToPocket(amt, 'lobby:refund', String(r.id));
      }
    }

    // 12. Idle Ring Poker Table Stacks (street IS NULL only — never breaks a live hand)
    if (seized < want) {
      const seatRows = (await client.query(
        'SELECT table_id, seat FROM poker_ring_seats WHERE character_id=$1 ORDER BY table_id ASC',
        [charId],
      )).rows;
      for (const sr of seatRows) {
        if (seized >= want) break;
        const tbl = (await client.query('SELECT id, street FROM poker_tables WHERE id=$1 FOR UPDATE', [sr.table_id])).rows[0];
        if (!tbl || tbl.street) continue;
        const liveSeat = (await client.query(
          'SELECT seat, stack FROM poker_ring_seats WHERE table_id=$1 AND seat=$2 AND character_id=$3',
          [tbl.id, sr.seat, charId],
        )).rows[0];
        if (!liveSeat) continue;
        const amt = Math.max(0, Math.floor(Number(liveSeat.stack || 0)));
        await client.query('DELETE FROM poker_ring_seats WHERE table_id=$1 AND seat=$2', [tbl.id, liveSeat.seat]);
        const rem = (await client.query('SELECT 1 FROM poker_ring_seats WHERE table_id=$1 LIMIT 1', [tbl.id])).rows[0];
        if (!rem) await client.query('DELETE FROM poker_tables WHERE id=$1', [tbl.id]);
        await releaseToPocket(amt, 'casino:ring:leave', String(tbl.id));
      }
    }

    // 13. Port Rendezvous Offers (R4-H9-002 — refund every released offer to preserve §10.4 zero-drift)
    if (seized < want) {
      const portReleased = await unwindPortRendezvousOffersForLaw(client, charId);
      for (const pr of portReleased) {
        await releaseToPocket(pr.amount, 'port:rendezvous:refund', pr.boatId);
      }
    }

    // 14. Municipal Concession Bids (settled/outbid first, then live bids owned by this character)
    if (seized < want && acctId) {
      const myBidIds = (await client.query(
        'SELECT concession_id FROM cash_auction_bids WHERE account_id=$1 AND (bidder_character IS NULL OR bidder_character=$2) ORDER BY concession_id ASC',
        [acctId, charId],
      )).rows.map((r: DomainValue) => String(r.concession_id));
      const liveOwned: Array<{ cid: string; amt: number }> = [];
      for (const cid of myBidIds) {
        if (seized >= want) break;
        const conc = (await client.query('SELECT id, settled_at FROM municipal_concessions WHERE id=$1 FOR UPDATE', [cid])).rows[0];
        const allBids = (await client.query(
          'SELECT account_id, bidder_character, amount FROM cash_auction_bids WHERE concession_id=$1 ORDER BY amount DESC, updated_at ASC FOR UPDATE',
          [cid],
        )).rows;
        const mine = allBids.find((b: DomainValue) => String(b.account_id) === acctId && (!b.bidder_character || String(b.bidder_character) === charId));
        if (!mine) continue;
        const amt = Math.max(0, Math.floor(Number(mine.amount || 0)));
        const top = allBids[0];
        const isOutbidOrSettled = Boolean(conc?.settled_at) || Boolean(top && String(top.account_id) !== acctId);
        if (isOutbidOrSettled) {
          await client.query('DELETE FROM cash_auction_bids WHERE concession_id=$1 AND account_id=$2', [cid, acctId]);
          await releaseToPocket(amt, 'concession:refund', cid);
        } else if (amt > 0) {
          liveOwned.push({ cid, amt });
        }
      }
      for (const item of liveOwned) {
        if (seized >= want) break;
        const deleted = await client.query(
          'DELETE FROM cash_auction_bids WHERE concession_id=$1 AND account_id=$2 AND (bidder_character IS NULL OR bidder_character=$3) RETURNING amount',
          [item.cid, acctId, charId],
        );
        if (deleted.rowCount) {
          await releaseToPocket(Math.max(0, Math.floor(Number(deleted.rows[0]?.amount || 0))), 'concession:refund', item.cid);
        }
      }
    }

    // 15. Live 72h Black-Ledger Cash Auction Lead Bid
    if (seized < want) {
      const caRows = (await client.query(
        `SELECT lot_id, current_bid FROM cash_auctions
          WHERE status='live' AND closes_at > now() AND bidder_character=$1 AND current_bid > 0
          ORDER BY current_bid DESC, lot_id ASC FOR UPDATE`,
        [charId],
      )).rows;
      for (const r of caRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.current_bid || 0)));
        await client.query(
          'UPDATE cash_auctions SET current_bid=0, bidder_account=NULL, bidder_character=NULL, bidder_name=NULL WHERE lot_id=$1',
          [r.lot_id],
        );
        await releaseToPocket(amt, 'cash_auction:refund', String(r.lot_id));
      }
    }

    // 16. Live Black Market Car Auction Bids
    if (seized < want) {
      const bidRows = (await client.query(
        `SELECT id, bid FROM market_listings
          WHERE status='live' AND kind='car' AND bidder=$1 AND bid > 0 AND expires_at > now()
          ORDER BY bid DESC, id ASC FOR UPDATE`,
        [charId],
      )).rows;
      for (const r of bidRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.bid || 0)));
        await client.query('UPDATE market_listings SET bid=NULL, bidder=NULL WHERE id=$1', [r.id]);
        await releaseToPocket(amt, 'market:refund');
      }
    }

    // 17. Unclaimed Convoy Escort Escrow (only when no escort has accepted yet)
    if (seized < want) {
      const cvRows = (await client.query(
        `SELECT cc.convoy_id, cc.escort_reward
           FROM convoy_contracts cc
           JOIN convoys c ON c.id = cc.convoy_id
          WHERE cc.shipper_id=$1 AND cc.escort_id IS NULL AND cc.escort_reward > 0
            AND c.status IN ('loading', 'transit')
          ORDER BY cc.escort_reward DESC, cc.convoy_id ASC FOR UPDATE OF cc`,
        [charId],
      )).rows;
      for (const r of cvRows) {
        if (seized >= want) break;
        const amt = Math.max(0, Math.floor(Number(r.escort_reward || 0)));
        await client.query('UPDATE convoy_contracts SET escort_reward=0 WHERE convoy_id=$1', [r.convoy_id]);
        await releaseToPocket(amt, 'convoy:escort:refund', String(r.convoy_id));
      }
    }
  }

  if (opts.failClosedOnShortfall && seized < want) {
    throw new GameError(
      'escrow_locked',
      'Too much of your wealth is tied up in active hands, bounties, or accepted escrows to cover the plea forfeiture — settle or clear them first.',
    );
  }

  if (seized > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [seized]);
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: -seized, reason });
  }
  return seized;
}

// ── the §10.4 heart: a conviction seizes pocket+bank (and parked escrows if short) into the confiscation buffer ──
async function resolveBust(client: PoolClientLike, h: DomainValue, ch: DomainValue, { forced = false }: DomainValue = {}) {
  const foundationTier = await familyFoundationTier(client, ch.id, ch.indicted_at); // the family charity softens the trial (freeload-gated; covers the offline whale)
  const ricoSeals = h?.acct && 'rico_seals' in h.acct
    ? Number(h.acct.rico_seals || 0)
    : Number((await client.query('SELECT rico_seals FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0]?.rico_seals || 0);
  const sealCut = 0.03 * Math.min(5, Math.max(0, ricoSeals));
  const rawP = bustProbOf(ch, Date.now(), foundationTier);
  const p = process.env.LAW_BUST_P != null ? Number(process.env.LAW_BUST_P) : (sealCut > 0 ? Math.min(rawP, Math.max(0.05, rawP - sealCut)) : rawP);
  const roll = Math.random();
  const convicted = roll < p;
  await rngLog(client, ch.id, 'rico', roll, convicted ? `convicted (P ${p.toFixed(3)})` : `acquitted (P ${p.toFixed(3)})`);
  ch.indicted_at = null;            // the case resolves either way
  ch.jury_bought = false;           // a bought jury is spent on this trial
  await client.query('DELETE FROM informants WHERE target_character=$1', [ch.id]);
  if (!convicted) {
    ch.heat_exposure = Math.min(Number(ch.heat_exposure || 0), LAW.ACQUIT_TO);
    await notify(client, ch.id, 'acquitted', {});
    await track(client, ch.account_id, 'rico', { convicted: false, forced });
    return { convicted: false, forfeited: 0, roll, p, jailSeconds: 0 };
  }
  const rate = LAW.FORFEIT_RATE * (retainerActive(ch) ? LAW.RETAINER_FORFEIT_MULT : 1);
  const total = await collectLawForfeiture(client, ch, rate, 'law:forfeit');
  ch.heat_exposure = 0;             // the sheet is spent (they can be built up and busted again)
  const bustBase = Math.max(Date.now(), ch.jail_until ? new Date(ch.jail_until).getTime() : 0);
  ch.jail_until = new Date(bustBase + LAW.BUST_JAIL_S * 1000);
  ch.safe_until = null;
  ch.sleep_until = null;
  await notify(client, ch.id, 'busted', { forfeited: total, jailSeconds: LAW.BUST_JAIL_S });
  bus.emit('streets', { type: 'busted', who: ch.name });
  await track(client, ch.account_id, 'rico', { convicted: true, forfeited: total, forced });
  return { convicted: true, forfeited: total, roll, p, jailSeconds: LAW.BUST_JAIL_S };
}

// ── Phase 3 — plea: settle for a certain, smaller loss + a short stretch ──
export async function plea(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no courtroom deals from solitary.");
  if (!ch.indicted_at) throw new GameError('not_indicted', 'No case to settle.');
  const total = await collectLawForfeiture(client, ch, LAW.PLEA_FORFEIT_RATE, 'law:plea', { failClosedOnShortfall: true });
  ch.indicted_at = null; ch.heat_exposure = 0; ch.jury_bought = false;
  await client.query('DELETE FROM informants WHERE target_character=$1', [ch.id]);
  const pleaBase = Math.max(Date.now(), ch.jail_until ? new Date(ch.jail_until).getTime() : 0);
  ch.jail_until = new Date(pleaBase + LAW.PLEA_JAIL_S * 1000);
  ch.safe_until = null;
  ch.sleep_until = null;
  await track(client, ch.account_id, 'rico', { plea: true, forfeited: total });
  return { ok: true, forfeited: total, jailSeconds: LAW.PLEA_JAIL_S };
}

// ── Phase 3 — buy the jury (a $OMR sink, or $75,000 cash at Fixer T3, that cuts conviction odds once) ──
const JURY_CASH_COST = 75000;
export async function buyJury(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no reaching the jury from solitary.");
  const useCash = opts?.currency === 'cash';
  if (!ch.indicted_at) throw new GameError('not_indicted', 'No trial to fix.');
  if (ch.jury_bought) throw new GameError('done', 'The jury is already seen to.');
  const juryOddsOf = () => {
    const ricoSeals = Number(h.acct?.rico_seals || 0);
    const sealCut = 0.03 * Math.min(5, Math.max(0, ricoSeals));
    const raw = bustProbOf(ch, Date.now(), appliedFoundationTier(ch, h));
    return Math.round((sealCut > 0 ? Math.min(raw, Math.max(0.05, raw - sealCut)) : raw) * 100);
  };
  if (useCash) {
    if (npcTier(h, 'fixer') < 3)
      throw new GameError('standing', 'Cash juror tampering takes Fixer tier 3 underworld standing — earn her trust or reach the box with $OMR.');
    if (Number(ch.cash) < JURY_CASH_COST)
      throw new GameError('cash', `Reaching a juror through the Fixer runs ${usd(JURY_CASH_COST)} in pocket cash.`);
    ch.cash = Number(ch.cash) - JURY_CASH_COST;
    ch.jury_bought = true;
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [JURY_CASH_COST]);
    await ledger(client, { characterId: ch.id, currency: 'cash', amount: -JURY_CASH_COST, reason: 'law:jury' });
    return { ok: true, spent: 0, cashSpent: JURY_CASH_COST, convictionOdds: juryOddsOf() };
  }
  const acct = h.acct;
  if (Number(acct.omr) < LAW.JURY_COST_OMR) throw new GameError('omr', `Reaching the jury costs ${LAW.JURY_COST_OMR} $OMR.`);
  acct.omr = Number(acct.omr) - LAW.JURY_COST_OMR;
  ch.jury_bought = true;
  await ledger(client, { accountId: ch.account_id, currency: 'omr', amount: -LAW.JURY_COST_OMR, reason: 'law:jury' });
  return { ok: true, spent: LAW.JURY_COST_OMR, convictionOdds: juryOddsOf() };
}

// ── Phase 3 — demand trial now (resolve the indictment immediately, player agency) ──
export async function demandTrial(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no courtroom appearances from solitary.");
  if (!ch.indicted_at) throw new GameError('not_indicted', 'No case against you.');
  const res = await resolveBust(client, h, ch, { forced: false });
  return { ok: true, ...res };
}

// ── Phase 4 — the flip: turn state's evidence (two-party — names a rival) ──
export async function flip(ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (victim.loc !== ch.loc) await assertKnownExcludingOwnBounty(client, ch, victim.id, h.owned?.gangId);
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no cutting deals from solitary.");
  if (safeHoused(ch)) throw new GameError('safe', "Surface from your safehouse before meeting the prosecutors.");
  if (hospitalized(ch)) throw new GameError('hosp', "Recover from the hospital before cutting a deal.");
  if (witproActive(ch)) throw new GameError('witpro', "You're already under marshal protection.");
  if (!ch.indicted_at) throw new GameError('not_indicted', "You've nothing to trade — no case against you.");
  if (h.acct.rat) throw new GameError('already_rat', "You've already turned. There's no lower to go.");
  if (victim.is_npc) throw new GameError('npc', 'The prosecutors want a real player, not a nobody.');
  if (safeHoused(victim)) throw new GameError('safe', "They're to ground in a safehouse — prosecutors can't pin them down right now.");
  if (witproActive(victim)) throw new GameError('witpro', 'They are already in protective custody — the marshals will not touch them.');
  if (sleepWindowActive(victim, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — prosecutors can't move on them while they're sleeping.");
  if (rookieShielded(victim, h.victimAcct)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }
  ch.indicted_at = null; ch.heat_exposure = 0; ch.jury_bought = false;
  await client.query('DELETE FROM informants WHERE target_character=$1', [ch.id]);
  const flipBase = Math.max(Date.now(), ch.jail_until ? new Date(ch.jail_until).getTime() : 0);
  ch.jail_until = new Date(flipBase + LAW.FLIP_JAIL_S * 1000);
  ch.safe_until = null;
  ch.sleep_until = null;
  h.acct.rat = true; // the permanent badge — follows the bloodline (persistAccount)
  await bumpHonor(client, ch, HONOR.RAT); // #1: the deepest stain there is
  victim.heat_exposure = Number(victim.heat_exposure || 0) + LAW.FLIP_SEED;
  let namedIndicted = false;
  if (victim.heat_exposure >= LAW.INDICT_AT && !victim.indicted_at) {
    victim.indicted_at = new Date(); namedIndicted = true;
    await notify(client, victim.id, 'indicted', { graceHours: Math.round(LAW.INDICT_GRACE_MS / 3600000) });
    bus.emit('agent:indicted', {
      accountId: victim.account_id,
      characterId: victim.id,
      exposure: Math.round(Number(victim.heat_exposure || 0)),
      indictedAt: victim.indicted_at.toISOString(),
      source: 'informant',
    });
  }
  await client.query(
    'INSERT INTO informants (id, witness_character, witness_account, target_character, target_account, seed) VALUES ($1,$2,$3,$4,$5,$6)',
    [crypto.randomUUID(), ch.id, ch.account_id, victim.id, victim.account_id, LAW.FLIP_SEED]);
  await notify(client, victim.id, 'named', { by: ch.name, seed: LAW.FLIP_SEED });
  await notify(client, ch.id, 'flipped', { named: victim.name });
  bus.emit('streets', { type: 'rat', who: ch.name }); // the town learns there's a rat (never the mark's name)
  await track(client, ch.account_id, 'flip', { named: victim.id });
  return { ok: true, named: victim.name, namedIndicted };
}

// ── Phase 4 — witness protection (a one-time untargetable relocation window) ──
export async function enterWitpro(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!h.acct.rat) throw new GameError('not_rat', 'Witness protection is for those who talked.');
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — the marshals collect you when you walk.");
  if (jailed(ch)) throw new GameError('jailed', 'The marshals collect you when you walk, not before.');
  if (hospitalized(ch)) throw new GameError('hosp', "Recover from the hospital before relocating with the marshals.");
  if (safeHoused(ch)) throw new GameError('safe', "Surface from your safehouse before entering witness protection.");
  if (ch.witpro_until) throw new GameError('done', "You've already used your relocation.");
  ch.witpro_until = new Date(Date.now() + LAW.WITPRO_MS);
  await notify(client, ch.id, 'witpro', { hours: Math.round(LAW.WITPRO_MS / 3600000) });
  return { ok: true, witproSeconds: Math.ceil(LAW.WITPRO_MS / 1000) };
}

export async function breakWitpro(ch: CharacterRecord, _client?: PoolClientLike) {
  if (!ch.witpro_until || new Date(ch.witpro_until) <= new Date()) {
    throw new GameError('not_witpro', 'You are not currently under marshal protection.');
  }
  ch.witpro_until = new Date(Date.now() - 1000);
  ch.heat = Math.min(100, Number(ch.heat || 0) + 25);
  return { ok: true, brokeWitpro: true, heatNow: Number(ch.heat) };
}

// ── the worker sweep — force the bust on an indicted player past the grace window ──
export async function sweepLaw(pool: DbPool, opts: DomainValue = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const cutoff = new Date(now.getTime() - LAW.INDICT_GRACE_MS);
  const rows = (await pool.query(
    'SELECT id FROM characters WHERE alive AND indicted_at IS NOT NULL AND indicted_at <= $1 ORDER BY id', [cutoff])).rows;
  let convicted = 0, acquitted = 0, seized = 0;
  for (const { id } of rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ch = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [id])).rows[0];
      if (!ch || !ch.indicted_at || new Date(ch.indicted_at) > cutoff) { await client.query('ROLLBACK'); continue; }
      const h = { ledger, rngLog, notify, track };
      const res = await resolveBust(client, h, ch, { forced: true });
      await client.query(
        `UPDATE characters SET cash=$2, bank=$3, bank_intransit=$4, jail_until=$5,
           heat_exposure=$6, indicted_at=$7, jury_bought=$8, safe_until=$9, sleep_until=$10 WHERE id=$1`,
        [id, ch.cash, ch.bank, ch.bank_intransit ?? 0, ch.jail_until, ch.heat_exposure, ch.indicted_at, ch.jury_bought, ch.safe_until ?? null, ch.sleep_until ?? null]);
      await client.query('COMMIT');
      if (res.convicted) { convicted++; seized += res.forfeited; } else acquitted++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('sweepLaw', id, e?.message || e); }
    finally { client.release(); }
  }
  const staleTargets = (await pool.query(
    `SELECT i.target_character AS id
       FROM informants i
       LEFT JOIN characters c ON c.id = i.target_character
      GROUP BY i.target_character, c.alive, c.heat_exposure
     HAVING c.alive IS NOT TRUE OR COALESCE(SUM(i.seed), 0) > COALESCE(c.heat_exposure, 0)`,
  )).rows;
  for (const { id } of staleTargets) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ch = (await client.query('SELECT id, alive, heat_exposure FROM characters WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!ch || !ch.alive) {
        await client.query('DELETE FROM informants WHERE target_character=$1', [id]);
      } else {
        await trimInformantsToExposure(client, id, Number(ch.heat_exposure || 0));
      }
      await client.query('COMMIT');
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('sweepLaw informants', id, e?.message || e); }
    finally { client.release(); }
  }
  return { convicted, acquitted, seized, cases: rows.length };
}
