import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from '../types.ts';
// Death — the estate, the grudges it settles, and the blood feuds it swears.
import { GameError, assertAccountNotBleeding, bus, cleanText, ledger, notify, npcTier, bumpStanding } from '../game.ts';
import { checkpointCasinoOwnerRemoval } from '../casinorakeback.ts';
import { rememberedSkills } from '../skills.ts';
import { BLOODLINE, CONSTANTS, ELDER_CENTURION_HEIR_LVL, ELDER_CENTURION_MIN_LVL, ELDER_CENTURION_PRESTIGE_BONUS, M3, LOAN, PACING, levelOf, dayOf, seasonIdxOf, VENDETTA, feudTierOf, UNDERWORLD, LAW, MASTERY, estateTierOf, endgameMilestonesOf, dynastyCrownPerksOf, HONOR, seasonModOf, cornerTasksOf, CORNER, businessOf, businessTierOf, hospitalized, jailed, safeHoused, witproActive, usd, safehouseSpentToday } from '../rules.ts';
import { abandonRaidsAtDeath } from '../world.ts';
import { voidListingsAtDeath, burnBidsAtDeath } from '../market.ts';
import { voidLoansAtDeath, settleCollateralLoanRequestsAtDeath } from '../loans.ts';
import { claimPendingCashAuctionRelics, refundOpenAuctionBidsAtDeath, settleCashAuctionBidsAtDeath } from '../auction.ts';
import { voidFavorsAtDeath } from '../favors.ts';
import { wipeSpeakeasyAtDeath } from '../speakeasy.ts';
import { wipeRingAtDeath } from '../ring.ts';
import { wipeFighterAtDeath, cancelMainEventsAtDeath } from '../boxing.ts';
import { recordDeath } from '../bloodline.ts';
import { recordDeedEvent } from '../deeds.ts';
import { checkScandal } from '../dynasty.ts';
import { fire, huntWanted, npcHit } from './combat.ts';
import { claimBounty, postBounty, refundPot, refundTargetedSabotage } from './contracts.ts';
import { bodyguardAbsorbs } from './defense.ts';
import { removeMember } from './gangs.ts';
import { now, uid, warActive, recordInfrastructureWarPoints, recordWarContribution } from './shared.ts';
import { takeAccountDailyClaim, takeBoundedAccountDailyClaim } from '../accountdaily.ts';
import { grantMaterial, releaseMarketEscrowedItem, transferItem } from '../items.ts';
import { recordPlayerIntel } from '../playerintel.ts';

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

export async function bearGrudges(client: PoolClientLike, h: ActionContext, killerCh: DomainValue, victimNpc: DomainValue) {
  const grudges: DomainValue[] = [];
  for (const [npcId, s] of Object.entries(victimNpc || {})) {
    if (npcId === 'fixer') continue;
    if (Number(s) >= UNDERWORLD.STEP3.GRUDGE_MIN) {
      await bumpStanding(client, h, killerCh, npcId, -UNDERWORLD.STEP3.GRUDGE_LOSS);
      const count = Number(h.owned?.grudges?.[npcId] || 0) + 1;
      const upd = await client.query('UPDATE npc_grudges SET count=$3, since=now() WHERE character_id=$1 AND npc_id=$2', [killerCh.id, npcId, count]);
      if (!upd.rowCount) await client.query('INSERT INTO npc_grudges (character_id, npc_id, count) VALUES ($1,$2,$3)', [killerCh.id, npcId, count]);
      if (h.owned?.grudges) h.owned.grudges[npcId] = count; // the cap bites within this very transaction
      grudges.push(npcId);
    }
  }
  return grudges;
}

// ═══════════════════ DEATH — THE ESTATE (§7.9, atomic) ═══════════════════

// ═══════════════════ DEATH — THE ESTATE (§7.9, atomic) ═══════════════════

export async function collectVictimDeathExternalCharIds(
  client: PoolClientLike,
  victimId: string,
): Promise<string[]> {
  const charIds = new Set<string>();
  const bidderRows = (await client.query(
    "SELECT DISTINCT bidder FROM market_listings WHERE seller_character=$1 AND status IN ('live','expired') AND bidder IS NOT NULL",
    [victimId],
  )).rows;
  for (const r of bidderRows) {
    if (r.bidder) charIds.add(String(r.bidder));
  }
  const guardPrincipals = (await client.query(
    'SELECT principal_id FROM bodyguard_escrow WHERE guard_id=$1',
    [victimId],
  )).rows;
  for (const r of guardPrincipals) {
    if (r.principal_id) charIds.add(String(r.principal_id));
  }
  const sabPosters = (await client.query(
    `SELECT DISTINCT sc.poster_character
       FROM sabotage_contracts sc
       JOIN businesses b ON b.id = sc.target_id
      WHERE sc.status='open' AND sc.target_kind='front' AND b.character_id=$1 AND sc.poster_character IS NOT NULL`,
    [victimId],
  )).rows;
  for (const r of sabPosters) {
    if (r.poster_character) charIds.add(String(r.poster_character));
  }
  const bountyFunders = (await client.query(
    `SELECT DISTINCT bc.contributor
       FROM bounty_contributors bc
       JOIN bounties b ON b.target_character = bc.target_character AND b.kind = bc.kind
      WHERE bc.target_character=$1 AND NOT bc.funder_gang AND bc.contributor <> 'HOUSE'
        AND ((b.hitman IS NOT NULL AND b.opens_at > now()) OR (b.expires_at IS NOT NULL AND b.expires_at <= now()))`,
    [victimId],
  )).rows;
  for (const r of bountyFunders) {
    if (r.contributor) charIds.add(String(r.contributor));
  }
  const boxingBettors = (await client.query(
    `SELECT DISTINCT bb.bettor_char
       FROM boxing_bets bb
       JOIN boxing_bouts o ON o.id = bb.bout_id
      WHERE o.status='booked' AND (o.a_char=$1 OR o.b_char=$1) AND bb.bettor_char IS NOT NULL`,
    [victimId],
  )).rows;
  for (const r of boxingBettors) {
    if (r.bettor_char) charIds.add(String(r.bettor_char));
  }
  // R3-H10-006: Include the 4 additional external write targets mutated during runEstate:
  // (1) active loans third-party lenders (OMR seizure / inherited car fence) & borrowers (OMR return if no heir),
  const loanParties = (await client.query(
    `SELECT lender_character, borrower_character
       FROM loans
      WHERE status='active' AND (borrower_character=$1 OR lender_character=$1)`,
    [victimId],
  )).rows;
  for (const r of loanParties) {
    if (r.lender_character && String(r.lender_character) !== 'HOUSE' && String(r.lender_character) !== String(victimId)) {
      charIds.add(String(r.lender_character));
    }
    if (r.borrower_character && String(r.borrower_character) !== String(victimId)) {
      charIds.add(String(r.borrower_character));
    }
  }
  // (2) informants whose witness is victim (updates target_character heat_exposure/indicted_at),
  const infTargets = (await client.query(
    'SELECT DISTINCT target_character FROM informants WHERE witness_character=$1 AND target_character IS NOT NULL',
    [victimId],
  )).rows;
  for (const r of infTargets) {
    if (r.target_character && String(r.target_character) !== String(victimId)) {
      charIds.add(String(r.target_character));
    }
  }
  // (3) 0-bonus bodyguard principals (no bodyguard_escrow row) cleared in clearInboundPointers,
  const guardedPrincipals = (await client.query(
    'SELECT id FROM characters WHERE guarded_by=$1 AND alive',
    [victimId],
  )).rows;
  for (const r of guardedPrincipals) {
    if (r.id && String(r.id) !== String(victimId)) {
      charIds.add(String(r.id));
    }
  }
  // (4) aha_rival targets cleared in clearInboundPointers.
  const ahaRivals = (await client.query(
    'SELECT id FROM characters WHERE aha_rival=$1 AND alive',
    [victimId],
  )).rows;
  for (const r of ahaRivals) {
    if (r.id && String(r.id) !== String(victimId)) {
      charIds.add(String(r.id));
    }
  }
  charIds.delete(String(victimId));
  return [...charIds].sort();
}

export async function preLockVictimDeathCharacters(
  client: PoolClientLike,
  victimId: string,
  extraCharIds: readonly string[] = [],
): Promise<Set<string>> {
  const external = await collectVictimDeathExternalCharIds(client, victimId);
  const sorted = [...new Set([String(victimId), ...external, ...extraCharIds.filter(Boolean).map(String)])].sort();
  const acctIds = new Set<string>();
  for (const cid of sorted) {
    const r = (await client.query('SELECT id, account_id FROM characters WHERE id=$1 FOR UPDATE', [cid])).rows[0];
    if (r?.account_id) acctIds.add(String(r.account_id));
  }
  // Canonical characters -> account_persistent sorted lock order for victim, extra guards, and third-party OMR loan counterparties.
  for (const aid of [...acctIds].sort()) {
    await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
  }
  return new Set(sorted);
}

export async function clearInboundPointers(client: PoolClientLike, charId: DomainValue, accountId: DomainValue) {
  await client.query('UPDATE characters SET guarded_by=NULL, guarded_until=NULL WHERE guarded_by=$1', [charId]);
  await client.query('DELETE FROM wiretaps WHERE watcher_character=$1 OR target_character=$1', [charId]);
  await client.query('DELETE FROM wire_watches WHERE watcher_character=$1 OR target_character=$1', [charId]);
  await client.query('DELETE FROM wire_informants WHERE watcher_character=$1 OR target_character=$1', [charId]);
  await client.query('DELETE FROM family_aggro WHERE target_character=$1', [charId]);
  await client.query('DELETE FROM searches WHERE hunter=$1 OR target=$1', [charId]);
  await client.query(
    'UPDATE characters SET aha_stage=0, aha_rival=NULL, aha_rival_name=NULL WHERE aha_rival=$1', [charId]);
  await client.query('DELETE FROM secrets WHERE holder_character=$1 OR target_account=$2', [charId, accountId]);
  await client.query('DELETE FROM npc_hits WHERE payer=$1 OR target=$1', [charId]);
}

export async function cancelQueuedWithdrawalsAtDeath(
  client: PoolClientLike,
  accountId: DomainValue,
  acct: DomainValue,
  h: DomainValue,
): Promise<number> {
  const peek = (await client.query(
    "SELECT id FROM vouchers WHERE account_id=$1 AND kind='omr' AND status='queued' LIMIT 1",
    [accountId],
  )).rows[0];
  if (!peek) return 0;
  await client.query('SELECT id FROM chain_reserve WHERE id=1 FOR UPDATE');
  const queued = (await client.query(
    "SELECT id, amount FROM vouchers WHERE account_id=$1 AND kind='omr' AND status='queued' ORDER BY id ASC FOR UPDATE",
    [accountId],
  )).rows;
  let refunded = 0;
  const ledgerFn = typeof h?.ledger === 'function' ? h.ledger : ledger;
  for (const v of queued) {
    const amt = Number(v.amount || 0);
    await client.query("UPDATE vouchers SET status='cancelled' WHERE id=$1", [v.id]);
    if (amt > 0) {
      acct.omr = Number(acct.omr) + amt;
      refunded += amt;
      const refundTxId = await ledgerFn(client, { accountId, currency: 'omr', amount: amt, reason: 'withdraw:omr' });
      if (refundTxId) {
        await client.query('UPDATE transactions SET at = $2 WHERE id = $1', [refundTxId, new Date(0)]);
      }
    }
  }
  return refunded;
}

export async function runEstate(client: PoolClientLike, h: DomainValue, victim: DomainValue, killerName: DomainValue, opts: DomainValue = {}) {
  await checkpointCasinoOwnerRemoval(client, victim.id);
  const originalVictim = (await client.query('SELECT account_id,alive,generation FROM characters WHERE id=$1', [victim.id])).rows[0];
  if (!originalVictim?.alive || originalVictim.account_id !== victim.account_id) {
    throw new GameError('estate_scope', 'Only the original living street can enter estate resolution.');
  }
  const prelockedDeathChars: ReadonlySet<string> | null = opts?.prelockedCharIds || null;
  if (prelockedDeathChars) {
    const liveExternal = await collectVictimDeathExternalCharIds(client, String(victim.id));
    for (const cid of liveExternal) {
      if (cid !== String(victim.id) && (!opts.killerCh || cid !== String(opts.killerCh.id)) && !prelockedDeathChars.has(cid)) {
        throw new GameError('contention', 'Estate counterparties shifted — retry.');
      }
    }
  }
  const acct = h.victimAcct;
  const claimDay = dayOf();
  const victimCheckinDay = Number(victim.checkin_day) || 0;
  const accountCheckinDay = Number(acct.checkin_day) || 0;
  if (victimCheckinDay > accountCheckinDay) {
    acct.checkin_day = victimCheckinDay;
    acct.checkin_streak = Number(victim.streak) || 0;
  } else if (victimCheckinDay === accountCheckinDay) {
    acct.checkin_streak = Math.max(Number(acct.checkin_streak) || 0, Number(victim.streak) || 0);
  }
  if (Math.max(victimCheckinDay, accountCheckinDay) === claimDay)
    await takeAccountDailyClaim(client, victim.account_id, claimDay, 'checkin', 'claim');
  const legacyDaily = (await client.query(
    'SELECT claimed FROM daily_progress WHERE character_id=$1 AND day=$2', [victim.id, claimDay])).rows[0];
  if (legacyDaily) {
    let claimed: DomainValue[] = [];
    try { claimed = JSON.parse(legacyDaily.claimed || '[]'); } catch { claimed = []; }
    for (const id of claimed)
      await takeBoundedAccountDailyClaim(client, victim.account_id, claimDay, 'daily', String(id), 3);
    if (claimed.length >= 3)
      await takeAccountDailyClaim(client, victim.account_id, claimDay, 'daily-envelope', 'all');
  }
  const legacyCorners = (await client.query(
    'SELECT district, slot FROM corner_jobs WHERE character_id=$1 AND day=$2 AND claimed',
    [victim.id, claimDay])).rows;
  for (const row of legacyCorners) {
    const kind = cornerTasksOf(row.district, claimDay).find((task: DomainValue) => task.slot === Number(row.slot))?.kind;
    if (kind) await takeBoundedAccountDailyClaim(client, victim.account_id, claimDay, 'corner', kind, CORNER.MAX_DAY);
  }
  const legacyHustle = (await client.query(
    'SELECT 1 FROM hustles WHERE character_id=$1 AND day=$2 AND step>=3', [victim.id, claimDay])).rowCount;
  if (legacyHustle)
    await takeAccountDailyClaim(client, victim.account_id, claimDay, 'hustle', 'payoff');
  const legacyPenTalk = (await client.query(
    'SELECT 1 FROM pen_talks WHERE character_id=$1 AND day=$2', [victim.id, claimDay])).rowCount;
  if (legacyPenTalk)
    await takeAccountDailyClaim(client, victim.account_id, claimDay, 'pen', 'talk');
  if (Number(victim.sleep_used_day || 0) === claimDay)
    await takeAccountDailyClaim(client, victim.account_id, claimDay, 'sleep_window', 'used');
  const carrySafehouseUsed = victim.is_npc ? 0 : Math.floor(safehouseSpentToday(victim));
  const lvl = levelOf(Number(victim.respect));
  const isVoluntaryRetire = Boolean(opts.voluntaryRetire);
  const legacy = Math.floor(lvl / 2) + (isVoluntaryRetire ? 5 : 0);
  const priorPrestige = Number(acct.prestige);  // muscle memory reads the bloodline's ACCUMULATED prestige (pre-death) — a fresh line's skills still fully die
  acct.prestige = Number(acct.prestige) + legacy;
  if (!isVoluntaryRetire) acct.deaths = Number(acct.deaths) + 1;
  const estateLootRate = opts.loot ? Math.min(0.5, M3.CASH_LOOT_RATE * (seasonModOf().lootMult || 1) * (opts.bloodOathMult || 1)) : 0;
  // Wave 27 #37 + Wave 28 #48 + D3-003/D4-001 + R2-H1-001/002 + R2-H2-004 + R2-H3-003:
  // Refund/settle open collateral_loan_requests, live cash_auctions, live auctions/consignments,
  // and queued unsigned $OMR withdrawal vouchers BEFORE computing killer loot, violent deathDuty,
  // or voluntary Elder retireDuty/estate tax so none can shelter cash or $OMR across death/retirement.
  await settleCollateralLoanRequestsAtDeath(client, victim.id, h, opts.killerCh, estateLootRate);
  await settleCashAuctionBidsAtDeath(
    client,
    victim,
    h,
    isVoluntaryRetire ? null : opts.killerCh,
    isVoluntaryRetire ? 0 : estateLootRate,
  );
  await refundOpenAuctionBidsAtDeath(client, victim.account_id, acct);
  const queuedOmrRefunded = await cancelQueuedWithdrawalsAtDeath(client, victim.account_id, acct, h);
  if (queuedOmrRefunded > 0 && !isVoluntaryRetire && opts.killerCh && opts.loot && lvl >= (M3.LOOT_MIN_LVL || 0) && h.acct) {
    const seasonLootMult = seasonModOf().lootMult || 1;
    const idleRate = Math.min(1, M3.OMR_LOOT_IDLE * seasonLootMult);
    const queuedLoot = Math.min(Number(acct.omr || 0), Math.floor(queuedOmrRefunded * idleRate));
    if (queuedLoot > 0) {
      acct.omr = Number(acct.omr) - queuedLoot;
      if (Boolean(h.acct?.agent_flag) !== Boolean(acct?.agent_flag)) {
        await h.ledger(client, { accountId: victim.account_id, currency: 'omr', amount: -queuedLoot, reason: 'death:duty', counterparty: opts.killerCh.id });
      } else {
        h.acct.omr = Number(h.acct.omr) + queuedLoot;
        await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: queuedLoot, reason: 'whack:loot', counterparty: victim.id });
        await h.ledger(client, { accountId: victim.account_id, currency: 'omr', amount: -queuedLoot, reason: 'whack:loot', counterparty: opts.killerCh.id });
      }
    }
  }
  let omrDutyPaid = 0;
  if (!isVoluntaryRetire) {
    // Violent / non-looted death: staked $OMR remains exempt from 25% death:duty per design (docs/WIKI.md:2883).
    const dutyLiquid = Number(acct.omr), dutyUnbond = Number(acct.unbonding || 0);
    const deathDuty = Math.floor((dutyLiquid + dutyUnbond) * (M3.DEATH_DUTY_RATE || 0));
    if (deathDuty > 0) {
      const fromLiquid = Math.min(dutyLiquid, deathDuty);
      acct.omr = dutyLiquid - fromLiquid;
      if (deathDuty > fromLiquid) acct.unbonding = dutyUnbond - (deathDuty - fromLiquid);
      omrDutyPaid = deathDuty;
      await h.ledger(client, { accountId: victim.account_id, currency: 'omr', amount: -deathDuty, reason: 'death:duty' });
    }
  } else {
    // Voluntary Elder Retirement (R2-H3-003): include acct.staked in the 10% RETIRE_OMR_DUTY_RATE base
    // (liquid -> unbonding -> staked) so 0%-fee stake -> retire -> unstake cannot bypass retirement tribute.
    const dutyLiquid = Number(acct.omr || 0);
    const dutyUnbond = Number(acct.unbonding || 0);
    const dutyStaked = Number(acct.staked || 0);
    const retireDuty = Math.floor((dutyLiquid + dutyUnbond + dutyStaked) * (M3.RETIRE_OMR_DUTY_RATE || 0));
    if (retireDuty > 0) {
      let rem = retireDuty;
      const fromLiquid = Math.min(dutyLiquid, rem);
      acct.omr = dutyLiquid - fromLiquid;
      rem -= fromLiquid;
      if (rem > 0) {
        const fromUnbond = Math.min(dutyUnbond, rem);
        acct.unbonding = dutyUnbond - fromUnbond;
        rem -= fromUnbond;
      }
      if (rem > 0) {
        const fromStaked = Math.min(dutyStaked, rem);
        acct.staked = dutyStaked - fromStaked;
      }
      omrDutyPaid = retireDuty;
      await h.ledger(client, { accountId: victim.account_id, currency: 'omr', amount: -retireDuty, reason: 'death:duty' });
    }
  }

  let estateTierNum = 0;
  let estateRow: { tier?: number | string; features?: string } | undefined;
  if (!victim.is_npc) {
    estateRow = (await client.query('SELECT tier, features FROM estates WHERE account_id=$1', [victim.account_id])).rows[0];
    estateTierNum = Math.max(0, Number(estateRow?.tier || 0));
  }
  const initialVictimCars = (h.victimOwned.cars || []).length;
  const heirId = uid();
  let willedBusiness: DomainValue = null;
  let willedTaxPaid = 0;
  let willedDowngraded = false;
  let trustCarry = 0;
  if (!victim.is_npc && victim.will_business_kind) {
    if (victim.will_business_kind !== 'trust') {
      const cand = (await client.query(
        'SELECT * FROM businesses WHERE character_id=$1 AND kind=$2 FOR UPDATE',
        [victim.id, victim.will_business_kind],
      )).rows[0];
      const candTier = cand ? businessTierOf(cand.kind, cand.tier) : null;
      const tax = candTier ? Math.floor(candTier.cost * 0.25) : 0;
      if (cand && candTier && Number(victim.cash) + Number(victim.bank) >= tax) {
        if (tax > 0) {
          const fromPocket = Math.min(tax, Math.max(0, Math.floor(Number(victim.cash))));
          victim.cash = Number(victim.cash) - fromPocket;
          victim.bank = Number(victim.bank) - (tax - fromPocket);
          await h.ledger(client, { characterId: victim.id, currency: 'cash', amount: -tax, reason: 'death:will' });
        }
        willedBusiness = cand;
        willedTaxPaid = tax;
      } else if (cand && Number(cand.tier) > 1) {
        const nextTier = Number(cand.tier) - 1;
        await client.query('UPDATE businesses SET tier=$2 WHERE id=$1', [cand.id, nextTier]);
        cand.tier = nextTier;
        willedBusiness = cand;
        willedDowngraded = true;
      } else if (cand) {
        const drain = Math.max(0, Math.floor(Number(victim.cash) + Number(victim.bank)));
        if (drain > 0) {
          const fromPocket = Math.min(drain, Math.max(0, Math.floor(Number(victim.cash))));
          victim.cash = Number(victim.cash) - fromPocket;
          victim.bank = Number(victim.bank) - (drain - fromPocket);
          await h.ledger(client, { characterId: victim.id, currency: 'cash', amount: -drain, reason: 'death:will' });
        }
        willedBusiness = cand;
        willedTaxPaid = drain;
        willedDowngraded = true;
      }
    }
  }
  if (!victim.is_npc && !isVoluntaryRetire && (victim.will_business_kind || estateTierNum >= 1)) {
    const stillInTransit = (Number(victim.bank_intransit || 0) > 0 && victim.bank_intransit_at
      && Date.now() - new Date(victim.bank_intransit_at).getTime() < CONSTANTS.BANK_CLEAR_MS)
      ? Math.min(Math.floor(Number(victim.bank_intransit)), Math.floor(Number(victim.bank)))
      : 0;
    const clearedBank = Math.max(0, Math.floor(Number(victim.bank)) - stillInTransit);
    // Mid/late death-cliff softener: bank trust cap scales smoothly with level & Estate tier ($250k -> $1.5M),
    // strictly zero-mint (drawn only from victim's own cleared bank balance).
    const trustCap = Math.min(1_500_000, 250_000 + Math.max(0, lvl - 19) * 50_000 + estateTierNum * 150_000);
    trustCarry = Math.min(trustCap, Math.floor(clearedBank * 0.30));
    if (trustCarry > 0) {
      victim.bank = Number(victim.bank) - trustCarry;
      await h.ledger(client, { characterId: victim.id, currency: 'cash', amount: -trustCarry, reason: 'death:trust', counterparty: heirId });
    }
  }
  const exactCash = Number(victim.cash) + Number(victim.bank);
  const crownRetireBonusBps = dynastyCrownPerksOf(h?.victimAcct?.dynasty_crown).retireCarryBonusBps;
  const retireCarryRate = Math.min(0.85, 0.65 + ((endgameMilestonesOf(lvl).retireCarryBonusBps || 0) + crownRetireBonusBps) / 10000);
  const retireCarry = isVoluntaryRetire ? Math.floor(Math.max(0, Math.floor(exactCash)) * retireCarryRate) : 0;
  const estateBurnExact = isVoluntaryRetire ? Math.max(0, exactCash - retireCarry) : exactCash;
  const lostCash = Math.floor(estateBurnExact);
  let heirloomCarId: DomainValue = null;
  let heirloomGun: DomainValue = null;
  if (!victim.is_npc) {
    const hl = (await client.query('SELECT * FROM dynasty_heirlooms WHERE account_id=$1', [victim.account_id])).rows[0];
    const feats = String(estateRow?.features || '').split(',').map((s: string) => s.trim());
    const ef = feats.includes('vault') || feats.includes('trophy_room') || estateTierNum >= 4;
    if (hl && (hl.cash_vault_annex || ef)) {
      if (hl.heirloom_car_id) {
        const matchCar = (h.victimOwned.cars || []).find((c: DomainValue) => String(c.id) === String(hl.heirloom_car_id) && !c.minted_onchain && !c.pledged && !c.listed);
        if (matchCar) heirloomCarId = matchCar.id;
      }
      if (hl.heirloom_gun && (h.victimOwned.guns || []).includes(hl.heirloom_gun)) {
        heirloomGun = hl.heirloom_gun;
      }
    }
    if (hl && (heirloomGun || heirloomCarId)) {
      await client.query('UPDATE dynasty_heirlooms SET generations_held = generations_held + 1 WHERE account_id=$1', [victim.account_id]);
    }
  }
  const preservedHeirloomCars = heirloomCarId ? 1 : 0;
  const victimPeakStats = !victim.is_npc
    ? Math.floor(Number(victim.muscle || 0) + Number(victim.cunning || 0) + Number(victim.speed || 0))
    : 0;
  const estateEchoMult = estateTierNum >= 6 ? 0.40 : estateTierNum >= 5 ? 0.35 : estateTierNum >= 3 ? 0.30 : 0.25;
  const disciplineEchoMult = Math.max(estateEchoMult, Number(opts.disciplineEchoMult) > 0 ? Number(opts.disciplineEchoMult) : 0.25);
  const echoedDisciplines = (!victim.is_npc && Number(acct.prestige) > 0)
    ? (await client.query('SELECT discipline, xp FROM character_disciplines WHERE character_id=$1', [victim.id])).rows
        .map((r: DomainValue) => ({ id: r.discipline, xp: Math.floor(Number(r.xp) * disciplineEchoMult) }))
        .filter((r: DomainValue) => r.xp >= 1)
    : [];
  const report: DomainValue = {
    by: killerName, legacy,
    kept: { omr: Number(acct.omr), staked: Number(acct.staked), rewards: Number(acct.rewards),
            gear: h.victimOwned.gear.length, prestige: acct.prestige,
            estate: h.victimOwned.estate ? (estateTierOf(Number(h.victimOwned.estate.tier || 0))?.name || null) : null,
            deed: h.victimOwned.deed ? h.victimOwned.deed.name : null,
            ...(isVoluntaryRetire ? { retireCarry } : {}) },
    lost: { cash: lostCash, cars: Math.max(0, initialVictimCars - preservedHeirloomCars),
            guns: Math.max(0, h.victimOwned.guns.length - (heirloomGun ? 1 : 0)),
            rackets: h.victimOwned.rackets.length, assets: h.victimOwned.assets.length, lvl },
  };
  if (opts.killerCh && killerName === opts.killerCh.name) {
    const theirs = Number((await client.query(
      'SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1 AND victim_account=$2',
      [opts.killerCh.account_id, victim.account_id])).rows[0].n);
    const ours = Number((await client.query(
      'SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1 AND victim_account=$2',
      [victim.account_id, opts.killerCh.account_id])).rows[0].n);
    report.blood = { theirs, ours };
  }

  await recordDeath(client, victim, {
    cause: killerName, level: lvl, kills: Number(victim.season_kills || 0), honor: Number(victim.honor || 0) });
  await recordDeedEvent(client, victim.account_id,
    isVoluntaryRetire ? 'retired' : 'fell',
    isVoluntaryRetire
      ? `${victim.name} stepped down as an Elder here — Gen ${Number(victim.generation)}`
      : `${victim.name} fell here — Gen ${Number(victim.generation)}, taken by ${killerName}`);
  const scandal = opts.killerCh ? await checkScandal(client, opts.killerCh, victim) : null;
  if (scandal) report.scandal = scandal;

  if (isVoluntaryRetire) {
    if (retireCarry > 0) {
      await h.ledger(client, { characterId: victim.id, currency: 'cash', amount: -retireCarry, reason: 'dynasty:retire', counterparty: heirId });
    }
    if (estateBurnExact > 0) {
      await h.ledger(client, { characterId: victim.id, currency: 'cash', amount: -estateBurnExact, reason: 'death:estate' });
      if (lostCash > 0) {
        await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [lostCash]);
      }
    }
  } else if (exactCash > 0) {
    await h.ledger(client, { characterId: victim.id, currency: 'cash', amount: -exactCash, reason: 'death:estate' });
  }
  if (Number(victim.cb) > 0) await h.ledger(client, { characterId: victim.id, currency: 'cb', amount: -Number(victim.cb), reason: 'death:estate' });
  if (Number(victim.ammo) > 0) await h.ledger(client, { characterId: victim.id, currency: 'ammo', amount: -Number(victim.ammo), reason: 'death:estate' });

  const remembered = Object.entries(h.victimOwned.npc || {})
    .map(([npc, s]: DomainValue) => ({ npc, s: Math.floor(Number(s) * UNDERWORLD.STEP2.MEMORY_BPS / 10000) }))
    .filter((r: DomainValue) => r.s >= 1);
  const rememberedSkillIds = rememberedSkills([...(h.victimOwned.skills || [])], priorPrestige);
  const echoedMastery = Object.entries(h.victimOwned.mastery || {})
    .map(([t, xp]: DomainValue) => ({ t, xp: Math.floor(Number(xp)
      * (h.victimOwned.traits?.[t] === 'dynast' ? MASTERY.TRAIT_HEIR_BPS : MASTERY.HEIR_KEEP_BPS) / 10000) }))
    .filter((r: DomainValue) => r.xp >= 1);
  await client.query('SELECT 1 FROM boats WHERE character_id=$1 ORDER BY id FOR UPDATE', [victim.id]);
  await client.query('DELETE FROM port_intercepts WHERE boat_id IN (SELECT id FROM boats WHERE character_id=$1)', [victim.id]);
  await client.query('UPDATE territory_rackets SET specialist=NULL, spec_power=0 WHERE specialist=$1', [victim.id]);
  await client.query('SELECT 1 FROM port_rendezvous_offers WHERE owner_id=$1 FOR UPDATE', [String(victim.id)]);
  const prBurn = Number((await client.query('SELECT COALESCE(SUM(fee),0) s FROM port_rendezvous_offers WHERE owner_id=$1', [String(victim.id)])).rows[0].s);
  if (prBurn > 0) await h.ledger(client, { currency: 'cash', amount: -prBurn, reason: 'port:rendezvous:death' });
  await client.query('DELETE FROM port_rendezvous_offers WHERE owner_id=$1', [String(victim.id)]);

  const ownConvoyIds = (await client.query(
    'SELECT id FROM convoys WHERE owner_character=$1',
    [victim.id],
  )).rows.map((r: DomainValue) => String(r.id));
  const escortedConvoyIds = (await client.query(
    'SELECT convoy_id FROM convoy_contracts WHERE escort_id=$1',
    [String(victim.id)],
  )).rows.map((r: DomainValue) => String(r.convoy_id));
  const allConvoyIds = [...new Set([...ownConvoyIds, ...escortedConvoyIds])].sort();
  for (const cid of allConvoyIds) {
    await client.query('SELECT id FROM convoys WHERE id=$1 FOR UPDATE', [cid]);
  }
  await client.query('SELECT 1 FROM convoy_contracts WHERE shipper_id=$1 ORDER BY convoy_id ASC FOR UPDATE', [String(victim.id)]);
  const ceBurn = Number((await client.query('SELECT COALESCE(SUM(escort_reward),0) s FROM convoy_contracts WHERE shipper_id=$1', [String(victim.id)])).rows[0].s);
  if (ceBurn > 0) await h.ledger(client, { currency: 'cash', amount: -ceBurn, reason: 'convoy:escort:death' });
  await client.query('DELETE FROM convoy_contracts WHERE shipper_id=$1', [String(victim.id)]);
  const escContracts = (await client.query(
    `SELECT cc.convoy_id
       FROM convoy_contracts cc
       JOIN convoys c ON c.id = cc.convoy_id
      WHERE cc.escort_id=$1 AND c.status='transit' AND c.arrives_at > now()
      ORDER BY cc.convoy_id ASC
      FOR UPDATE OF cc`,
    [String(victim.id)],
  )).rows;
  for (const ec of escContracts) {
    await client.query(
      'UPDATE convoy_contracts SET escort_id=NULL WHERE convoy_id=$1 AND escort_id=$2',
      [ec.convoy_id, String(victim.id)],
    );
  }

  const victimTacRow = (await client.query(
    'SELECT rookie_bail_used FROM character_tactical_state WHERE actor_id=$1',
    [String(victim.id)],
  )).rows[0] as { rookie_bail_used?: boolean } | undefined;
  if (victimTacRow?.rookie_bail_used) {
    await takeAccountDailyClaim(client, victim.account_id, 0, 'rookie_bail', 'used');
  }
  await client.query('DELETE FROM character_tactical_state WHERE actor_id=$1', [String(victim.id)]);
  await client.query('DELETE FROM soldier_guard_duties WHERE actor_id=$1', [String(victim.id)]);
  await client.query('DELETE FROM bounty_immunities WHERE target_character=$1 OR poster_key=$1', [victim.id]);

  // Wave 8 §10.4 death disposition: bodyguard_escrow, sabotage_contracts, commission_lobby_pots, street_deed_offers, war_book_bets.
  const bgOwn = (await client.query('SELECT bonus FROM bodyguard_escrow WHERE principal_id=$1 FOR UPDATE', [victim.id])).rows[0];
  if (bgOwn) {
    const bAmt = Math.max(0, Math.floor(Number(bgOwn.bonus || 0)));
    await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [victim.id]);
    if (bAmt > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -bAmt, reason: 'bodyguard:escrow:death', counterparty: victim.id });
  }
  const bgGuarding = (await client.query(
    'SELECT principal_id, bonus FROM bodyguard_escrow WHERE guard_id=$1 ORDER BY principal_id FOR UPDATE',
    [victim.id],
  )).rows;
  for (const row of bgGuarding) {
    const pid = String(row.principal_id || '');
    if (prelockedDeathChars && pid && pid !== String(victim.id) && (!opts.killerCh || pid !== String(opts.killerCh.id)) && !prelockedDeathChars.has(pid)) {
      throw new GameError('contention', 'Estate bodyguard counterparties shifted — retry.');
    }
  }
  for (const row of bgGuarding) {
    const bAmt = Math.max(0, Math.floor(Number(row.bonus || 0)));
    await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [row.principal_id]);
    if (bAmt <= 0) continue;
    if (opts.killerCh && row.principal_id === opts.killerCh.id) {
      opts.killerCh.cash = Number(opts.killerCh.cash) + bAmt;
      await h.ledger(client, { characterId: opts.killerCh.id, currency: 'cash', amount: bAmt, reason: 'bodyguard:escrow:refund', counterparty: victim.id });
    } else {
      const paidP = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [row.principal_id, bAmt]);
      if (paidP.rowCount) {
        await h.ledger(client, { characterId: row.principal_id, currency: 'cash', amount: bAmt, reason: 'bodyguard:escrow:refund', counterparty: victim.id });
      } else {
        await h.ledger(client, { characterId: null, currency: 'cash', amount: -bAmt, reason: 'bodyguard:escrow:death', counterparty: victim.id });
      }
    }
  }

  const deadSabRows = (await client.query(
    "SELECT id, reward FROM sabotage_contracts WHERE status='open' AND poster_character=$1 ORDER BY id ASC FOR UPDATE",
    [victim.id],
  )).rows;
  const sabBurn = deadSabRows.reduce((acc: number, r: DomainValue) => acc + Math.max(0, Math.floor(Number(r.reward || 0))), 0);
  if (sabBurn > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -sabBurn, reason: 'sabotage:death', counterparty: victim.id });
  await client.query("UPDATE sabotage_contracts SET status='dead' WHERE status='open' AND poster_character=$1", [victim.id]);
  for (const sr of deadSabRows) {
    await client.query("DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind='sabotage'", [sr.id]);
  }

  await client.query("SELECT 1 FROM commission_lobby_pots WHERE status='open' AND funder_character=$1 FOR UPDATE", [victim.id]);
  const lobBurn = Number((await client.query(
    "SELECT COALESCE(SUM(amount),0) s FROM commission_lobby_pots WHERE status='open' AND funder_character=$1",
    [victim.id],
  )).rows[0].s);
  if (lobBurn > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -lobBurn, reason: 'lobby:death', counterparty: victim.id });
  await client.query("UPDATE commission_lobby_pots SET status='dead' WHERE status='open' AND funder_character=$1", [victim.id]);

  await client.query("SELECT 1 FROM street_deed_offers WHERE status='open' AND buyer_character=$1 FOR UPDATE", [victim.id]);
  const doBurn = Number((await client.query(
    "SELECT COALESCE(SUM(amount),0) s FROM street_deed_offers WHERE status='open' AND buyer_character=$1",
    [victim.id],
  )).rows[0].s);
  if (doBurn > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -doBurn, reason: 'deed:offer:death', counterparty: victim.id });
  await client.query("UPDATE street_deed_offers SET status='dead' WHERE status='open' AND buyer_character=$1", [victim.id]);

  const wbRows = (await client.query(
    `SELECT b.id, b.amount FROM war_book_bets b
       JOIN war_book_pools p ON p.id = b.pool_id
      WHERE b.character_id=$1 AND p.status='open' FOR UPDATE OF b`,
    [victim.id],
  )).rows;
  const wbBurn = wbRows.reduce((acc: number, r: DomainValue) => acc + Math.max(0, Math.floor(Number(r.amount || 0))), 0);
  if (wbBurn > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -wbBurn, reason: 'war_book:death', counterparty: victim.id });
  for (const r of wbRows) {
    await client.query('DELETE FROM war_book_bets WHERE id=$1', [r.id]);
  }

  // Void open B2B supply orders belonging to the dead character so escrowed cash cannot be smuggled across permadeath.
  const b2bRows = (await client.query(
    `SELECT id, price FROM business_b2b_orders
      WHERE status='open' AND (buyer_character=$1 OR (buyer_character IS NULL AND buyer_account=$2))
      FOR UPDATE`,
    [victim.id, victim.account_id],
  )).rows;
  const b2bBurn = b2bRows.reduce((acc: number, r: DomainValue) => acc + Math.max(0, Math.floor(Number(r.price || 0))), 0);
  if (b2bBurn > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -b2bBurn, reason: 'b2b:death', counterparty: victim.id });
  for (const r of b2bRows) {
    await client.query("UPDATE business_b2b_orders SET status='voided' WHERE id=$1", [r.id]);
  }

  // Wave 26 #4 / Wave 5: Forfeit open & paused agent retainers posted by the dead character so retainer escrow cannot smuggle cash across permadeath.
  const retRows = (await client.query(
    `SELECT id, reward FROM agent_retainers
      WHERE status IN ('open', 'paused') AND (employer_character=$1 OR (employer_character IS NULL AND employer_account=$2))
      ORDER BY id FOR UPDATE`,
    [victim.id, victim.account_id],
  )).rows;
  const retBurn = retRows.reduce((acc: number, r: DomainValue) => acc + Math.max(0, Math.floor(Number(r.reward || 0))), 0);
  if (retBurn > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -retBurn, reason: 'syndicate:retainer:death', counterparty: victim.id });
  for (const r of retRows) {
    await client.query("UPDATE agent_retainers SET status='forfeited', completed_at=now() WHERE id=$1", [r.id]);
  }

  // Wave 26 #5: Forfeit municipal concession auction bids posted by the dead character so bids cannot smuggle cash across permadeath.
  const concBidIds = (await client.query(
    `SELECT DISTINCT concession_id FROM cash_auction_bids
      WHERE bidder_character=$1 OR (bidder_character IS NULL AND account_id=$2)
      ORDER BY concession_id ASC`,
    [victim.id, victim.account_id],
  )).rows.map((r: DomainValue) => r.concession_id);
  let concBurn = 0;
  for (const cid of concBidIds) {
    await client.query('SELECT 1 FROM municipal_concessions WHERE id=$1 FOR UPDATE', [cid]);
    const deadBid = (await client.query(
      `SELECT amount FROM cash_auction_bids
        WHERE concession_id=$1 AND (bidder_character=$2 OR (bidder_character IS NULL AND account_id=$3))
        FOR UPDATE`,
      [cid, victim.id, victim.account_id],
    )).rows[0];
    if (deadBid) {
      concBurn += Math.max(0, Math.floor(Number(deadBid.amount || 0)));
      await client.query(
        'DELETE FROM cash_auction_bids WHERE concession_id=$1 AND (bidder_character=$2 OR (bidder_character IS NULL AND account_id=$3))',
        [cid, victim.id, victim.account_id],
      );
    }
  }
  if (concBurn > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -concBurn, reason: 'concession:death', counterparty: victim.id });

  // Wave 26 #6: Void active war bonds held by the dead character so war bonds cannot act as a death-proof cash shelter.
  await client.query(
    `UPDATE gang_war_bonds SET status='voided'
      WHERE status='active' AND (holder_character=$1 OR (holder_character IS NULL AND holder_account=$2))`,
    [victim.id, victim.account_id],
  );

  // D2-012: Forfeit unclaimed syndicate_tribute.pending_cash on death/retirement so tribute cannot smuggle cash onto fresh Gen-2 L1 heirs.
  const synTribRow = (await client.query(
    'SELECT pending_cash FROM syndicate_tribute WHERE recruiter_account=$1 FOR UPDATE',
    [victim.account_id],
  )).rows[0];
  const synTribBurn = Math.max(0, Math.floor(Number(synTribRow?.pending_cash || 0)));
  if (synTribBurn > 0) {
    await client.query(
      'UPDATE syndicate_tribute SET pending_cash=0, updated_at=now() WHERE recruiter_account=$1',
      [victim.account_id],
    );
    await h.ledger(client, { characterId: null, currency: 'cash', amount: -synTribBurn, reason: 'syndicate:death', counterparty: victim.id });
  }

  // Revoke any hosted deed home activities, guest invitations, active encounters, and rotate deed room authority on character death/retirement.
  await client.query(
    `UPDATE city_home_activities
        SET status='closed', close_reason='host_dead', closed_at=now()
      WHERE host_character_id=$1 AND status='open'`,
    [victim.id],
  );
  await client.query(
    `UPDATE city_home_invitations
        SET status='revoked', updated_at=now()
      WHERE (guest_character_id=$1 OR guest_account_id=$2) AND status IN ('pending','accepted')`,
    [victim.id, victim.account_id],
  );
  await client.query(
    `UPDATE city_encounters
        SET status='lost', completed_at=now()
      WHERE owner_character_id=$1 AND status='active'`,
    [victim.id],
  );
  await client.query(
    `UPDATE street_deeds
        SET home_authority_token=$2
      WHERE account_id=$1 AND onchain_token_id IS NULL`,
    [victim.account_id, uid()],
  );
  // Defense-in-depth (R2-H1-016): clear stale home prep buffs belonging to or hosted by the deceased character.
  await client.query(
    `DELETE FROM city_home_prep_buffs
      WHERE character_id=$1
         OR activity_id IN (SELECT id FROM city_home_activities WHERE host_character_id=$1)`,
    [victim.id],
  );
  // R2-H3-012: terminate any active Daily Caper run belonging to the dying/retiring character.
  await client.query(
    `UPDATE daily_caper_runs SET status='busted', finished_at=now()
      WHERE account_id=$1 AND character_id=$2 AND status='active'`,
    [victim.account_id, victim.id],
  );

  // Forfeit ALL feud tribute escrows posted by the dying/retiring account (not only the killer pair) so feud escrow cannot act as a death-proof cash vault.
  await client.query(
    'SELECT 1 FROM feud_tribute_escrow WHERE from_account=$1 FOR UPDATE',
    [victim.account_id],
  );
  const allFeudBurn = Number((await client.query(
    'SELECT COALESCE(SUM(tribute_cash),0) s FROM feud_tribute_escrow WHERE from_account=$1',
    [victim.account_id],
  )).rows[0].s);
  if (allFeudBurn > 0) await h.ledger(client, { currency: 'cash', amount: -allFeudBurn, reason: 'feud:forfeit', counterparty: victim.id });
  await client.query('DELETE FROM feud_tribute_escrow WHERE from_account=$1', [victim.account_id]);
  await client.query('DELETE FROM feud_peace_offers WHERE from_account=$1', [victim.account_id]);

  const repoLoanCars = (await client.query(
    `SELECT DISTINCT cr.id
       FROM loans l
       JOIN characters lc ON lc.id = l.lender_character AND lc.alive
       JOIN cars cr ON cr.id = l.collateral_car AND cr.character_id = $1 AND NOT cr.minted_onchain
      WHERE l.borrower_character = $1 AND l.status = 'active'
        AND l.collateral_car IS NOT NULL AND l.lender_character <> 'HOUSE'`,
    [victim.id],
  )).rows.map((r: DomainValue) => String(r.id));
  const keepCarIds = [...new Set([
    ...(heirloomCarId ? [String(heirloomCarId)] : []),
    ...repoLoanCars,
  ])];
  let actualDeletedCars = 0;
  if (keepCarIds.length) {
    const slots = keepCarIds.map((_: string, idx: number) => `$${idx + 2}`).join(',');
    const delRes = await client.query(
      `DELETE FROM cars WHERE character_id=$1 AND NOT minted_onchain AND id NOT IN (${slots}) RETURNING id`,
      [victim.id, ...keepCarIds],
    );
    actualDeletedCars = Number(delRes.rowCount || 0);
  } else {
    const delRes = await client.query(
      'DELETE FROM cars WHERE character_id=$1 AND NOT minted_onchain RETURNING id',
      [victim.id],
    );
    actualDeletedCars = Number(delRes.rowCount || 0);
  }
  await client.query('DELETE FROM boats WHERE character_id=$1 AND NOT minted_onchain', [victim.id]);
  await client.query(
    `UPDATE heist_automation SET ready_since=NULL
      WHERE heist_id IN (
        SELECT ch.id FROM crew_heists ch
          JOIN crew_heist_members m ON m.heist_id = ch.id
         WHERE m.character_id=$1 AND ch.status='planning'
      )`,
    [victim.id],
  );
  for (const table of ['rigs', 'character_rackets', 'character_assets', 'character_cargo', 'character_items', 'character_guns', 'makings', 'stash', 'batches', 'numbers_tickets', 'fight_bets', 'track_bets', 'racers', 'blackjack_hands', 'crew_heist_members', 'gang_invites', 'pen_break_members', 'world_raid_members', 'character_skills', 'npc_standing', 'npc_leads', 'npc_grudges', 'npc_favors', 'npc_errands', 'npc_gain', 'pen_contraband', 'convoy_ambushes', 'port_intercepts', 'route_notoriety', 'daily_progress', 'missions_done', 'wage_snapshots', 'campaign_progress', 'soldiers', 'digs', 'clue_scrolls', 'masteries', 'character_traits', 'character_disciplines', 'npc_drills', 'hustles', 'pen_talks', 'corner_jobs', 'corner_chains', 'contact_calls', 'primetime_rally', 'primetime_happy', 'shipment_takes'])
    await client.query(`DELETE FROM ${table} WHERE character_id=$1`, [victim.id]);
  await client.query('DELETE FROM contact_calls WHERE npc_character=$1', [victim.id]);
  const raidOrphans = (await client.query(
    `SELECT m.character_id FROM world_raids wr JOIN world_raid_members m ON m.raid_id = wr.id
      WHERE wr.leader_character=$1 AND wr.status='planning' AND m.character_id != $1`, [victim.id])).rows;
  await abandonRaidsAtDeath(client, victim.id);
  for (const o of raidOrphans) await h.notify(client, o.character_id, 'raid_abandoned', { reason: 'leader_dead' });
  const orphaned = (await client.query(
    `SELECT m.character_id, ch.job FROM crew_heists ch JOIN crew_heist_members m ON m.heist_id = ch.id
      WHERE ch.leader_character=$1 AND ch.status='planning' AND m.character_id != $1`, [victim.id])).rows;
  const abandonedHeists = (await client.query(
    "UPDATE crew_heists SET status='abandoned' WHERE leader_character=$1 AND status='planning' RETURNING id",
    [victim.id],
  )).rows;
  for (const ah of abandonedHeists) {
    await client.query('DELETE FROM crew_heist_members WHERE heist_id=$1', [ah.id]);
    await client.query('DELETE FROM heist_automation WHERE heist_id=$1', [ah.id]);
  }
  for (const o of orphaned) await h.notify(client, o.character_id, 'heist_abandoned', { job: o.job, reason: 'leader_dead' });
  const brOrphans = (await client.query(
    `SELECT m.character_id FROM pen_breaks b JOIN pen_break_members m ON m.break_id = b.id
      WHERE b.leader_character=$1 AND b.status='planning' AND m.character_id != $1`, [victim.id])).rows;
  await client.query("UPDATE pen_breaks SET status='abandoned' WHERE leader_character=$1 AND status='planning'", [victim.id]);
  await client.query(
    "DELETE FROM pen_break_members WHERE break_id IN (SELECT id FROM pen_breaks WHERE leader_character=$1 AND status='abandoned')", [victim.id]);
  for (const o of brOrphans) await h.notify(client, o.character_id, 'break_abandoned', { reason: 'leader_dead' });
  await clearInboundPointers(client, victim.id, victim.account_id);
  await wipeSpeakeasyAtDeath(client, victim.id);
  await wipeRingAtDeath(client, victim.id, h);
  if (prelockedDeathChars) {
    const boutBettors = (await client.query(
      `SELECT DISTINCT bb.bettor_char
         FROM boxing_bets bb
         JOIN boxing_bouts o ON o.id = bb.bout_id
         JOIN characters c ON c.id = bb.bettor_char AND c.alive
        WHERE o.status='booked' AND (o.a_char=$1 OR o.b_char=$1)`,
      [victim.id],
    )).rows;
    for (const bb of boutBettors) {
      const cid = String(bb.bettor_char || '');
      if (cid && cid !== String(victim.id) && (!opts.killerCh || cid !== String(opts.killerCh.id)) && !prelockedDeathChars.has(cid)) {
        throw new GameError('contention', 'Booked bout bettors shifted — retry.');
      }
    }
  }
  await cancelMainEventsAtDeath(client, victim.id, opts.killerCh);
  await wipeFighterAtDeath(client, victim.id);
  await client.query('DELETE FROM convoy_ambushes WHERE convoy_id IN (SELECT id FROM convoys WHERE owner_character=$1)', [victim.id]);
  await client.query("DELETE FROM convoy_cargo WHERE convoy_id IN (SELECT id FROM convoys WHERE owner_character=$1)", [victim.id]);
  await client.query("UPDATE convoys SET status='lost' WHERE owner_character=$1 AND status IN ('loading','transit')", [victim.id]);
  if (opts.killerCh && opts.killerCh.guarded_by === victim.id) {
    opts.killerCh.guarded_by = null; opts.killerCh.guarded_until = null;
  }
  const seededByHim = (await client.query('SELECT target_character, seed FROM informants WHERE witness_character=$1', [victim.id])).rows;
  const collapsed: DomainValue[] = [];
  for (const s of seededByHim) {
    const upd = await client.query(
      `UPDATE characters SET heat_exposure = GREATEST(0, heat_exposure - $2),
         indicted_at = CASE WHEN heat_exposure - $2 < $3 THEN NULL ELSE indicted_at END,
         jury_bought = CASE WHEN heat_exposure - $2 < $3 THEN false ELSE jury_bought END
       WHERE id=$1 AND alive RETURNING id`, [s.target_character, Number(s.seed), LAW.INDICT_AT]);
    if (opts.killerCh && s.target_character === opts.killerCh.id) {
      const ex = Math.max(0, Number(opts.killerCh.heat_exposure || 0) - Number(s.seed));
      opts.killerCh.heat_exposure = ex;
      if (ex < LAW.INDICT_AT) { opts.killerCh.indicted_at = null; opts.killerCh.jury_bought = false; }
    }
    if (upd.rowCount) collapsed.push(s.target_character); // only LIVING targets got the update (AND alive)
  }
  for (const tid of [...new Set(collapsed)]) await h.notify(client, tid, 'witness_down', {});
  await client.query('DELETE FROM informants WHERE witness_character=$1 OR target_character=$1', [victim.id]);
  await client.query("SELECT 1 FROM listings WHERE seller_character=$1 AND item_kind IN ('cb','ammo') FOR UPDATE", [victim.id]);
  const escrowed = (await client.query("SELECT item_kind, SUM(qty) q FROM listings WHERE seller_character=$1 AND item_kind IN ('cb','ammo') GROUP BY item_kind", [victim.id])).rows;
  for (const e of escrowed)
    await h.ledger(client, { currency: e.item_kind, amount: -Number(e.q), reason: 'death:escrow', counterparty: victim.id });
  await client.query('DELETE FROM listings WHERE seller_character=$1', [victim.id]);
  // F097 / R2-H4-005: Verify pre-locked standing market_listings bidders (fail closed on contention when prelockedCharIds provided).
  const openListingBidders = (await client.query(
    "SELECT DISTINCT bidder FROM market_listings WHERE seller_character=$1 AND status IN ('live','expired') AND bidder IS NOT NULL ORDER BY bidder ASC",
    [victim.id],
  )).rows.map((r: { bidder?: unknown }) => String(r.bidder));
  for (const bid of openListingBidders) {
    if (bid === String(victim.id) || (opts.killerCh && bid === String(opts.killerCh.id))) continue;
    if (prelockedDeathChars) {
      if (!prelockedDeathChars.has(bid)) {
        throw new GameError('contention', 'Market listing bidders shifted — retry.');
      }
    } else {
      await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [bid]);
    }
  }
  const mkt = await voidListingsAtDeath(client, victim.id, opts.killerCh, estateLootRate);
  if (opts.killerCh && mkt.selfRefund) opts.killerCh.cash = Number(opts.killerCh.cash) + mkt.selfRefund;
  await burnBidsAtDeath(client, victim.id);
  const ln = await voidLoansAtDeath(client, victim.id, h, opts.killerCh, estateLootRate, heirId);
  report.lost.cars = actualDeletedCars;
  if (opts.killerCh && ln.looted) report.loanLoot = ln.looted;
  const fv = await voidFavorsAtDeath(client, victim.id, opts.killerCh, estateLootRate);
  if (opts.killerCh && fv.looted) report.favorLoot = fv.looted;

  // Canonical estate lock ordering (F079, F190, R4-H9-005):
  // characters (id ASC) -> districts (id ASC) -> district_bids -> gangs (id ASC) -> child tables.
  const doomedFronts = (willedBusiness
    ? await client.query('SELECT id FROM businesses WHERE character_id=$1 AND id<>$2 ORDER BY id ASC', [victim.id, willedBusiness.id])
    : await client.query('SELECT id FROM businesses WHERE character_id=$1 ORDER BY id ASC', [victim.id])).rows;
  const doomedFrontIds = doomedFronts.map((df: { id?: unknown }) => String(df.id));
  const sackedFrontId = opts?.sackedFrontId ? String(opts.sackedFrontId) : null;
  const sabFrontIds = [...new Set([...doomedFrontIds, ...(sackedFrontId ? [sackedFrontId] : [])])].sort();
  const refundablePots = (await client.query(
    'SELECT kind FROM bounties WHERE target_character=$1 AND ((hitman IS NOT NULL AND opens_at > now()) OR (expires_at IS NOT NULL AND expires_at <= now())) ORDER BY kind ASC',
    [victim.id],
  )).rows;
  const refundableKinds = refundablePots.map((p: { kind?: unknown }) => String(p.kind));

  const externalCharIds = new Set<string>();
  const allEstateGangIds = new Set<string>();
  if (sabFrontIds.length) {
    const sabRows = (await client.query(
      "SELECT poster_character, poster_gang FROM sabotage_contracts WHERE status='open' AND target_kind='front' AND target_id = ANY($1::text[])",
      [sabFrontIds],
    )).rows;
    for (const r of sabRows) {
      if (r.poster_character) externalCharIds.add(String(r.poster_character));
      if (r.poster_gang) allEstateGangIds.add(String(r.poster_gang));
    }
  }
  if (refundableKinds.length) {
    const potFunders = (await client.query(
      'SELECT contributor, funder_gang FROM bounty_contributors WHERE target_character=$1 AND kind = ANY($2::text[])',
      [victim.id, refundableKinds],
    )).rows;
    for (const r of potFunders) {
      if (!r.contributor) continue;
      if (r.funder_gang) allEstateGangIds.add(String(r.contributor));
      else if (String(r.contributor) !== 'HOUSE') externalCharIds.add(String(r.contributor));
    }
  }
  const skipEstateCharIds = new Set<string>([
    String(victim.id),
    ...(opts.killerCh?.id ? [String(opts.killerCh.id)] : []),
  ]);
  for (const cid of [...externalCharIds].filter((id) => !skipEstateCharIds.has(id)).sort()) {
    if (prelockedDeathChars) {
      if (!prelockedDeathChars.has(cid)) {
        throw new GameError('contention', 'Estate counterparties shifted — retry.');
      }
    } else {
      await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
    }
  }
  const estateLockedCharIds = new Set<string>([
    ...skipEstateCharIds,
    ...(prelockedDeathChars ? prelockedDeathChars : externalCharIds),
  ]);

  const lockedDistSet = new Set<string>();
  if (h.victimOwned.gangId) {
    const heldDistRows = (await client.query('SELECT id FROM districts WHERE holder_gang=$1', [h.victimOwned.gangId])).rows;
    const bidDistRows = (await client.query('SELECT DISTINCT district_id AS id FROM district_bids WHERE gang_id=$1', [h.victimOwned.gangId])).rows;
    const contribDistRows = (await client.query('SELECT DISTINCT district_id AS id FROM turf_contest_contributions WHERE contributor_gang_id=$1', [h.victimOwned.gangId])).rows;
    const distIdsToLock = [...new Set([
      ...heldDistRows.map((r: { id?: unknown }) => String(r.id)),
      ...bidDistRows.map((r: { id?: unknown }) => String(r.id)),
      ...contribDistRows.map((r: { id?: unknown }) => String(r.id)),
    ])].sort();
    for (const did of distIdsToLock) {
      await client.query('SELECT id FROM districts WHERE id=$1 FOR UPDATE', [did]);
      lockedDistSet.add(did);
    }
    if (distIdsToLock.length) {
      await client.query(
        'SELECT district_id, gang_id FROM district_bids WHERE district_id = ANY($1::text[]) ORDER BY district_id ASC, gang_id ASC FOR UPDATE',
        [distIdsToLock],
      );
    }
    const peekGang = (await client.query('SELECT war_with FROM gangs WHERE id=$1', [h.victimOwned.gangId])).rows[0];
    allEstateGangIds.add(String(h.victimOwned.gangId));
    if (peekGang?.war_with) allEstateGangIds.add(String(peekGang.war_with));
  }
  const wkAtk = opts.warKillAttackerGangId ? String(opts.warKillAttackerGangId) : null;
  const wkVic = opts.warKillVictimGangId
    ? String(opts.warKillVictimGangId)
    : (h.victimOwned.gangId ? String(h.victimOwned.gangId) : null);
  if (wkAtk && wkVic && wkAtk !== wkVic) {
    allEstateGangIds.add(wkAtk);
    allEstateGangIds.add(wkVic);
  }
  const gangIdsToLock = [...allEstateGangIds].sort();
  const estateLockedGangIds = new Set<string>(gangIdsToLock);
  for (const gid of gangIdsToLock) {
    await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [gid]);
  }
  if (h.victimOwned.gangId) {
    const gCheck = (await client.query('SELECT war_with FROM gangs WHERE id=$1', [h.victimOwned.gangId])).rows[0];
    if (gCheck?.war_with && !gangIdsToLock.includes(String(gCheck.war_with))) {
      const maxLocked = gangIdsToLock[gangIdsToLock.length - 1];
      if (!maxLocked || String(gCheck.war_with) > maxLocked) {
        await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [gCheck.war_with]);
        estateLockedGangIds.add(String(gCheck.war_with));
      } else {
        throw new GameError('contention', 'Family war state shifted — retry.');
      }
    }
  }

  for (const fid of sabFrontIds) {
    await refundTargetedSabotage(client, 'front', fid, {
      killerCh: opts.killerCh,
      skipCharIds: [String(victim.id)],
      prelockedCharIds: estateLockedCharIds,
      prelockedGangIds: estateLockedGangIds,
    });
  }
  if (willedBusiness) {
    await client.query('DELETE FROM businesses WHERE character_id=$1 AND id<>$2', [victim.id, willedBusiness.id]);
  } else {
    await client.query('DELETE FROM businesses WHERE character_id=$1', [victim.id]);
  }
  for (const p of refundablePots) {
    const { selfRefund } = await refundPot(client, victim.id, p.kind, opts.killerCh?.id);
    if (opts.killerCh && selfRefund) opts.killerCh.cash = Number(opts.killerCh.cash) + selfRefund;
  }
  await client.query('SELECT 1 FROM bounties WHERE target_character=$1 FOR UPDATE', [victim.id]);
  const openBounty = Number((await client.query('SELECT COALESCE(SUM(amount),0) s FROM bounties WHERE target_character=$1', [victim.id])).rows[0].s);
  if (openBounty > 0)
    await h.ledger(client, { currency: 'cash', amount: -openBounty, reason: 'death:bounty', counterparty: victim.id });
  await client.query('DELETE FROM bounties WHERE target_character=$1', [victim.id]);
  await client.query('DELETE FROM bounty_contributors WHERE target_character=$1', [victim.id]);
  await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1', [victim.id]);
  await client.query('UPDATE bounties SET hitman=NULL, opens_at=NULL WHERE hitman=$1', [victim.id]);

  // Wave 26 #7: Burn personal bounty contributions funded by the dead character on OTHER marks so bounties cannot smuggle cash across permadeath.
  const fundedTargets = (await client.query(
    `SELECT target_character, kind FROM bounty_contributors
      WHERE contributor=$1 AND NOT funder_gang
      ORDER BY target_character ASC, kind ASC`,
    [victim.id],
  )).rows;
  for (const ft of fundedTargets) {
    const pot = (await client.query(
      'SELECT amount FROM bounties WHERE target_character=$1 AND kind=$2 FOR UPDATE',
      [ft.target_character, ft.kind],
    )).rows[0];
    const contrib = (await client.query(
      'SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 AND NOT funder_gang FOR UPDATE',
      [ft.target_character, ft.kind, victim.id],
    )).rows[0];
    if (!contrib) continue;
    const burnAmt = Math.max(0, Math.floor(Number(contrib.amount || 0)));
    await client.query(
      'DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 AND NOT funder_gang',
      [ft.target_character, ft.kind, victim.id],
    );
    if (pot) {
      const rem = Math.max(0, Math.floor(Number(pot.amount || 0)) - burnAmt);
      if (rem > 0) {
        await client.query('UPDATE bounties SET amount=$3 WHERE target_character=$1 AND kind=$2', [ft.target_character, ft.kind, rem]);
      } else {
        await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [ft.target_character, ft.kind]);
        await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2', [ft.target_character, ft.kind]);
      }
      if (burnAmt > 0) {
        await h.ledger(client, { characterId: null, currency: 'cash', amount: -burnAmt, reason: 'death:bounty', counterparty: ft.target_character });
      }
    }
  }

  let warKillScored = false;
  let warOfficerImpact: {
    victimRole: string;
    garrisonStripped: number;
    districtId: string | null;
    fortifyHalved: number;
    ammoLooted: number;
    bonusWarOps: number;
  } | null = null;
  if (wkAtk && wkVic && wkAtk !== wkVic) {
    const lockedAtk = (await client.query('SELECT id, war_with, war_until FROM gangs WHERE id=$1', [wkAtk])).rows[0];
    if (warActive(lockedAtk) && String(lockedAtk.war_with) === wkVic) {
      await client.query(
        `UPDATE gangs SET war_score_us = war_score_us + CASE WHEN id=$1 THEN $3 ELSE 0 END,
                          war_score_them = war_score_them + CASE WHEN id=$2 THEN $3 ELSE 0 END
          WHERE id IN ($1,$2)`,
        [wkAtk, wkVic, M3.WAR_KILL_POINTS],
      );
      if (opts.killerCh?.id) {
        await recordWarContribution(client, wkAtk, wkVic, opts.killerCh.id, M3.WAR_KILL_POINTS);
      }
      warKillScored = true;
      // Institutional War Stakes: killing a Level 30+ rival Officer (Boss/Underboss/Capo) degrades
      // their turf garrison, halves Stronghold fortify timers, loots enemy armory ammo, and scores War Ops.
      if (lvl >= 30 && !victim.is_npc) {
        const vicRoleRow = (await client.query(
          'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
          [wkVic, victim.id],
        )).rows[0];
        const vRole = String(vicRoleRow?.role || '');
        if (vRole === 'boss' || vRole === 'underboss' || vRole === 'capo') {
          let garrisonStripped = 0;
          let hitDistrictId: string | null = null;
          const heldRows = (await client.query(
            'SELECT id, garrison FROM districts WHERE holder_gang=$1 ORDER BY garrison DESC, id ASC',
            [wkVic],
          )).rows as Array<{ id: string; garrison: string | number }>;
          const topHeld = heldRows.find((d) => lockedDistSet.has(String(d.id)));
          if (topHeld) {
            const curG = Math.max(0, Math.floor(Number(topHeld.garrison || 0)));
            const floorG = Number(M3.SEIZE_BASE || 350_000);
            if (curG > floorG) {
              const nextG = Math.max(floorG, Math.floor(curG * 0.88));
              garrisonStripped = curG - nextG;
              if (garrisonStripped > 0) {
                hitDistrictId = String(topHeld.id);
                await client.query('UPDATE districts SET garrison=$2 WHERE id=$1', [hitDistrictId, nextG]);
              }
            }
          }
          let fortifyHalved = 0;
          const nowMs = Date.now();
          const fortRows = (await client.query(
            'SELECT district_id, siege_cd_until FROM sov_structures WHERE gang_id=$1 AND siege_cd_until IS NOT NULL AND siege_cd_until > now()',
            [wkVic],
          )).rows as Array<{ district_id: string; siege_cd_until: string | Date }>;
          for (const fr of fortRows) {
            const remMs = new Date(fr.siege_cd_until).getTime() - nowMs;
            if (remMs > 60_000) {
              await client.query(
                'UPDATE sov_structures SET siege_cd_until=$2 WHERE district_id=$1',
                [fr.district_id, new Date(nowMs + Math.floor(remMs / 2))],
              );
              fortifyHalved++;
            }
          }
          let ammoLooted = 0;
          const firedWant = Math.min(150, Math.floor(Math.max(0, Number(opts.warKillFired || 0)) * 0.35));
          if (firedWant > 0 && opts.killerCh) {
            const vicGangRow = (await client.query('SELECT ammo_bank FROM gangs WHERE id=$1', [wkVic])).rows[0];
            const availBank = Math.max(0, Math.floor(Number(vicGangRow?.ammo_bank || 0)));
            ammoLooted = Math.min(firedWant, availBank);
            if (ammoLooted > 0) {
              await client.query('UPDATE gangs SET ammo_bank = ammo_bank - $2 WHERE id=$1', [wkVic, ammoLooted]);
              opts.killerCh.ammo = Number(opts.killerCh.ammo || 0) + ammoLooted;
              await h.ledger(client, { currency: 'ammo', amount: -ammoLooted, reason: 'family:war_loot', counterparty: wkVic });
              await h.ledger(client, { characterId: opts.killerCh.id, currency: 'ammo', amount: ammoLooted, reason: 'family:war_loot', counterparty: wkVic });
            }
          }
          await recordInfrastructureWarPoints(client, wkAtk, wkVic, 3, opts.killerCh?.id);
          warOfficerImpact = {
            victimRole: vRole,
            garrisonStripped,
            districtId: hitDistrictId,
            fortifyHalved,
            ammoLooted,
            bonusWarOps: 3,
          };
        }
      }
    }
  }

  let inheritSoloGangId: DomainValue = null;
  let rejoinMultiplayerGangId: DomainValue = null;
  let rejoinRole = 'soldier';
  if (h.victimOwned.gangId) {
    const gRow = (await client.query('SELECT id, name, npc_flag, war_with, treasury, omr_reserve, ammo_bank FROM gangs WHERE id=$1', [h.victimOwned.gangId])).rows[0];
    const mRows = (await client.query('SELECT character_id, role FROM gang_members WHERE gang_id=$1', [h.victimOwned.gangId])).rows;
    const victimMember = mRows.find((m: DomainValue) => String(m.character_id) === String(victim.id));
    if (victimMember) {
      if (!victim.is_npc && gRow && !gRow.npc_flag && mRows.length === 1 && victim.will_business_kind) {
        inheritSoloGangId = gRow.id;
        report.kept.family = gRow.name;
        // Wave 26 #8 + R2-H3-007: Solo-gang inheritance cannot act as a tax-free death/retirement vault for cash, $OMR, or ammo.
        const gCash = Math.max(0, Math.floor(Number(gRow.treasury || 0)));
        const gOmr = Math.max(0, Number(gRow.omr_reserve || 0));
        const gAmmo = Math.max(0, Math.floor(Number(gRow.ammo_bank || 0)));
        const cashBurn = isVoluntaryRetire
          ? Math.floor(gCash * 0.35)
          : Math.max(0, gCash - 250_000);
        const omrBurn = isVoluntaryRetire
          ? Math.floor(gOmr * (M3.RETIRE_OMR_DUTY_RATE || 0))
          : Math.floor(gOmr * (M3.DEATH_DUTY_RATE || 0));
        const ammoBurn = gAmmo;
        if (cashBurn > 0 || omrBurn > 0 || ammoBurn > 0) {
          await client.query(
            'UPDATE gangs SET treasury = treasury - $2, omr_reserve = omr_reserve - $3, ammo_bank = ammo_bank - $4 WHERE id=$1',
            [gRow.id, cashBurn, omrBurn, ammoBurn],
          );
          if (cashBurn > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -cashBurn, reason: 'gang:dissolved', counterparty: gRow.id });
          if (omrBurn > 0) await h.ledger(client, { characterId: null, currency: 'omr', amount: -omrBurn, reason: 'gang:dissolved', counterparty: gRow.id });
          if (ammoBurn > 0) await h.ledger(client, { characterId: null, currency: 'ammo', amount: -ammoBurn, reason: 'gang:dissolved', counterparty: gRow.id });
        }
        // Burn solo-gang open escrows so they cannot shelter cash past death/retirement tax caps.
        const soloSabRows = (await client.query(
          "SELECT id, reward FROM sabotage_contracts WHERE status='open' AND poster_gang=$1 ORDER BY id ASC FOR UPDATE",
          [gRow.id],
        )).rows;
        const soloSabBurn = soloSabRows.reduce((acc: number, r: DomainValue) => acc + Math.max(0, Math.floor(Number(r.reward || 0))), 0);
        if (soloSabBurn > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -soloSabBurn, reason: 'sabotage:death', counterparty: gRow.id });
        await client.query("UPDATE sabotage_contracts SET status='dead' WHERE status='open' AND poster_gang=$1", [gRow.id]);
        for (const sr of soloSabRows) {
          await client.query("DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind='sabotage'", [sr.id]);
        }
        const soloLobRows = (await client.query(
          "SELECT id, amount FROM commission_lobby_pots WHERE status='open' AND funder_gang=$1 ORDER BY id ASC FOR UPDATE",
          [gRow.id],
        )).rows;
        const soloLobBurn = soloLobRows.reduce((acc: number, r: DomainValue) => acc + Math.max(0, Math.floor(Number(r.amount || 0))), 0);
        if (soloLobBurn > 0) await h.ledger(client, { characterId: null, currency: 'cash', amount: -soloLobBurn, reason: 'lobby:death', counterparty: gRow.id });
        await client.query("UPDATE commission_lobby_pots SET status='dead' WHERE status='open' AND funder_gang=$1", [gRow.id]);
        const soloBountyTargets = (await client.query(
          'SELECT target_character, kind FROM bounty_contributors WHERE contributor=$1 AND funder_gang ORDER BY target_character ASC, kind ASC',
          [gRow.id],
        )).rows;
        for (const bt of soloBountyTargets) {
          const pot = (await client.query(
            'SELECT amount FROM bounties WHERE target_character=$1 AND kind=$2 FOR UPDATE',
            [bt.target_character, bt.kind],
          )).rows[0];
          const contrib = (await client.query(
            'SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 AND funder_gang FOR UPDATE',
            [bt.target_character, bt.kind, gRow.id],
          )).rows[0];
          if (!contrib) continue;
          const burnAmt = Math.max(0, Math.floor(Number(contrib.amount || 0)));
          await client.query(
            'DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 AND funder_gang',
            [bt.target_character, bt.kind, gRow.id],
          );
          await client.query(
            'DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2 AND gang_id=$3',
            [bt.target_character, bt.kind, gRow.id],
          );
          if (pot) {
            const rem = Math.max(0, Math.floor(Number(pot.amount || 0)) - burnAmt);
            if (rem > 0) {
              await client.query('UPDATE bounties SET amount=$3 WHERE target_character=$1 AND kind=$2', [bt.target_character, bt.kind, rem]);
            } else {
              await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [bt.target_character, bt.kind]);
              await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2', [bt.target_character, bt.kind]);
            }
            if (burnAmt > 0) {
              await h.ledger(client, { characterId: null, currency: 'cash', amount: -burnAmt, reason: 'death:bounty', counterparty: bt.target_character });
            }
          }
        }
        // F079: Burn solo-gang open turf contest contributions and own district_bids shares so turf escrow cannot shelter cash past death/retirement tax caps.
        let soloTurfBurn = 0;
        const soloContribs = (await client.query(
          'SELECT district_id, lead_gang_id, amount FROM turf_contest_contributions WHERE contributor_gang_id=$1 ORDER BY district_id ASC, lead_gang_id ASC FOR UPDATE',
          [gRow.id],
        )).rows;
        for (const sc of soloContribs) {
          if (!lockedDistSet.has(String(sc.district_id))) {
            throw new GameError('contention', 'District contest state shifted — retry.');
          }
          const cAmt = Math.max(0, Math.floor(Number(sc.amount || 0)));
          await client.query(
            'DELETE FROM turf_contest_contributions WHERE district_id=$1 AND lead_gang_id=$2 AND contributor_gang_id=$3',
            [sc.district_id, sc.lead_gang_id, gRow.id],
          );
          if (cAmt <= 0) continue;
          const leadBid = (await client.query(
            'SELECT amount FROM district_bids WHERE district_id=$1 AND gang_id=$2 FOR UPDATE',
            [sc.district_id, sc.lead_gang_id],
          )).rows[0];
          if (leadBid) {
            const curAmt = Math.max(0, Math.floor(Number(leadBid.amount || 0)));
            const actualBurn = Math.min(curAmt, cAmt);
            const nextAmt = curAmt - actualBurn;
            if (nextAmt > 0) {
              await client.query(
                'UPDATE district_bids SET amount=$3 WHERE district_id=$1 AND gang_id=$2',
                [sc.district_id, sc.lead_gang_id, nextAmt],
              );
            } else {
              await client.query(
                'DELETE FROM district_bids WHERE district_id=$1 AND gang_id=$2',
                [sc.district_id, sc.lead_gang_id],
              );
            }
            soloTurfBurn += actualBurn;
          }
        }
        const soloBids = (await client.query(
          'SELECT district_id, amount FROM district_bids WHERE gang_id=$1 ORDER BY district_id ASC FOR UPDATE',
          [gRow.id],
        )).rows;
        for (const sb of soloBids) {
          if (!lockedDistSet.has(String(sb.district_id))) {
            throw new GameError('contention', 'District contest state shifted — retry.');
          }
          const bidAmt = Math.max(0, Math.floor(Number(sb.amount || 0)));
          const allyContribSum = Math.max(0, Math.floor(Number((await client.query(
            'SELECT COALESCE(SUM(amount), 0) AS s FROM turf_contest_contributions WHERE district_id=$1 AND lead_gang_id=$2 AND contributor_gang_id<>$2',
            [sb.district_id, gRow.id],
          )).rows[0]?.s || 0)));
          const ownShare = Math.max(0, bidAmt - allyContribSum);
          if (ownShare <= 0) continue;
          const nextAmt = bidAmt - ownShare;
          if (nextAmt > 0) {
            await client.query(
              'UPDATE district_bids SET amount=$3 WHERE district_id=$1 AND gang_id=$2',
              [sb.district_id, gRow.id, nextAmt],
            );
          } else {
            await client.query(
              'DELETE FROM district_bids WHERE district_id=$1 AND gang_id=$2',
              [sb.district_id, gRow.id],
            );
          }
          soloTurfBurn += ownShare;
        }
        if (soloTurfBurn > 0) {
          await h.ledger(client, { characterId: null, currency: 'cash', amount: -soloTurfBurn, reason: 'turf:claim:burn', counterparty: gRow.id });
        }
      } else if (!victim.is_npc && gRow && !gRow.npc_flag && mRows.length >= 2) {
        rejoinRole = victimMember.role === 'associate' ? 'associate' : 'soldier';
        await removeMember(client, h.victimOwned.gangId, victim.id, { gangsLocked: true, preserveRivalWarScore: true });
        rejoinMultiplayerGangId = gRow.id;
        report.kept.family = gRow.name;
        report.kept.familyRole = rejoinRole;
      } else {
        if (mRows.length <= 1) {
          const nowHeld = (await client.query('SELECT id FROM districts WHERE holder_gang=$1', [h.victimOwned.gangId])).rows;
          if (nowHeld.some((r: { id?: unknown }) => !lockedDistSet.has(String(r.id)))) {
            throw new GameError('contention', 'Family turf changed — retry.');
          }
        }
        await removeMember(client, h.victimOwned.gangId, victim.id, { gangsLocked: true, preserveRivalWarScore: true });
      }
    }
  }

  victim.alive = false;
  victim.cash = 0;
  victim.bank = 0;
  victim.bank_intransit = 0;
  victim.cb = 0;
  victim.ammo = 0;
  victim.gun = null;
  victim.vest = null;
  await client.query(
    'UPDATE characters SET alive=false, cash=0, bank=0, cb=0, ammo=0, gun=NULL, vest=NULL, welsher_debt=0, welsher_lender=NULL, getaway_car_id=NULL WHERE id=$1',
    [victim.id],
  );
  await client.query(
    "UPDATE bleed_outs SET status='dead', resolved_at=now() WHERE victim_id=$1 AND status='bleeding'",
    [victim.id],
  );
  // Cancel any open Hot Loot marketplace listings held by the deceased character so dead rows never stay buyable
  await client.query(
    "UPDATE hot_loot_listings SET status='cancelled', cancelled_at=now() WHERE seller_character_id=$1 AND status='open'",
    [victim.id],
  );
  await client.query(
    'UPDATE character_hot_loot SET listed=false WHERE character_id=$1 AND listed',
    [victim.id],
  );
  // R4-H7-003: Cancel open account-scoped WorldGraph material & tool listings on death/retirement,
  // restoring escrowed stacks/tools cleanly to account custody (§10.4 zero drift) so pre-death
  // listings cannot settle cash directly into a freshly respawned heir at 0% estate tax.
  const wgMatListings = (await client.query(
    "SELECT id, template_id, qty FROM wg_market_listings WHERE seller_account_id=$1 AND status='open' ORDER BY id FOR UPDATE",
    [victim.account_id],
  )).rows;
  for (const ml of wgMatListings) {
    await client.query(
      "UPDATE wg_market_listings SET status='cancelled', cancelled_at=now() WHERE id=$1",
      [ml.id],
    );
    await grantMaterial(client, { scope: 'account', id: String(victim.account_id) }, String(ml.template_id), Number(ml.qty));
  }
  const wgToolListings = (await client.query(
    "SELECT id, item_id FROM wg_tool_listings WHERE seller_account_id=$1 AND status='open' ORDER BY id FOR UPDATE",
    [victim.account_id],
  )).rows;
  for (const tl of wgToolListings) {
    await releaseMarketEscrowedItem(client, String(tl.id), String(victim.account_id), String(tl.item_id), 'market_tool_cancel');
    await client.query(
      "UPDATE wg_tool_listings SET status='cancelled', cancelled_at=now() WHERE id=$1",
      [tl.id],
    );
  }

  const heirName = opts.heirName ? String(opts.heirName) : victim.name;
  const stake = 500 + 100 * Number(acct.prestige);
  await client.query(
    'INSERT INTO characters (id, account_id, name, generation, season, cash, minted, honor, is_npc, npc_seed, safehouse_used, safehouse_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [heirId, victim.account_id, heirName, Number(victim.generation) + 1, seasonIdxOf(), stake, !!acct.minted,
     Math.round(Number(victim.honor || 0) * HONOR.HEIR_KEEP), !!victim.is_npc, victim.is_npc ? stake : 0,
     carrySafehouseUsed, carrySafehouseUsed > 0 ? new Date() : null]);
  if (stake > 500) await h.ledger(client, { characterId: heirId, currency: 'cash', amount: stake - 500, reason: 'death:legacy' });
  if (isVoluntaryRetire && retireCarry > 0) {
    await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [heirId, retireCarry]);
    await h.ledger(client, { characterId: heirId, currency: 'cash', amount: retireCarry, reason: 'dynasty:retire', counterparty: victim.id });
  }
  if (trustCarry > 0) {
    await client.query('UPDATE characters SET bank=$2 WHERE id=$1', [heirId, trustCarry]);
    await h.ledger(client, { characterId: heirId, currency: 'cash', amount: trustCarry, reason: 'death:trust', counterparty: victim.id });
    report.kept.trustBank = trustCarry;
  }
  if (!victim.is_npc) {
    const heirRow = (await client.query('SELECT * FROM characters WHERE id=$1', [heirId])).rows[0] as CharacterRecord | undefined;
    if (heirRow) {
      const relicRes = await claimPendingCashAuctionRelics(client, heirRow, !acct.agent_flag);
      if (relicRes.claimed > 0) report.kept.claimedRelicCrates = relicRes.claimed;
    }
  }
  const keptImmortal = (await client.query(
    `UPDATE character_hot_loot
        SET character_id=$2, equipped=false, listed=false
      WHERE character_id=$1 AND tier='immortal' AND NOT consumed AND expires_at IS NULL`,
    [victim.id, heirId],
  )).rowCount;
  if (Number(keptImmortal || 0) > 0) report.kept.immortalRelics = Number(keptImmortal);
  await client.query('DELETE FROM character_hot_loot WHERE character_id=$1', [victim.id]);
  await client.query('DELETE FROM character_road_milestones WHERE character_id=$1', [victim.id]);
  if (inheritSoloGangId) {
    await client.query('DELETE FROM gang_members WHERE gang_id=$1 AND character_id=$2', [inheritSoloGangId, victim.id]);
    await client.query('INSERT INTO gang_members (gang_id, character_id, role, post, post_at) VALUES ($1,$2,$3,NULL,NULL)', [inheritSoloGangId, heirId, 'boss']);
  } else if (rejoinMultiplayerGangId) {
    await client.query('INSERT INTO gang_members (gang_id, character_id, role, post, post_at) VALUES ($1,$2,$3,NULL,NULL)', [rejoinMultiplayerGangId, heirId, rejoinRole]);
  }
  for (const d of echoedDisciplines) {
    await client.query('INSERT INTO character_disciplines (character_id, discipline, xp) VALUES ($1,$2,$3)', [heirId, d.id, d.xp]);
  }
  if (echoedDisciplines.length) report.kept.disciplines = echoedDisciplines.length;
  if (!victim.is_npc && Number(acct.prestige) > 0 && victimPeakStats >= 25) {
    await client.query(
      'INSERT INTO character_tactical_state (actor_id, ancestor_peak_stats) VALUES ($1,$2) ON CONFLICT (actor_id) DO UPDATE SET ancestor_peak_stats=EXCLUDED.ancestor_peak_stats',
      [String(heirId), victimPeakStats],
    );
    report.kept.ancestorPeakStats = victimPeakStats;
  }
  if (heirloomCarId) {
    const moved = await client.query(
      'UPDATE cars SET character_id=$2, listed=false, pledged=false, race_limit=NULL, pink_slip=false WHERE id=$1 AND character_id=$3',
      [heirloomCarId, heirId, victim.id],
    );
    if (moved.rowCount) {
      report.kept.heirloomCar = true;
    }
  }
  report.lost.cars = actualDeletedCars;
  const charItems = (await client.query(
    "SELECT id FROM item_instances WHERE owner_scope='character' AND owner_id=$1 AND state='active' ORDER BY id FOR UPDATE",
    [String(victim.id)],
  )).rows;
  for (const itemRow of charItems) {
    await transferItem(
      client,
      { scope: 'character', id: String(victim.id) },
      { scope: 'account', id: String(victim.account_id) },
      String(itemRow.id),
    );
  }
  if (heirloomGun) {
    await client.query('INSERT INTO character_guns (character_id, gun_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [heirId, heirloomGun]);
    report.kept.heirloomGun = heirloomGun;
  }
  if (willedDowngraded) report.kept.willedDowngraded = true;
  if (willedTaxPaid > 0) report.kept.willedTaxPaid = willedTaxPaid;
  for (const m of remembered)
    await client.query('INSERT INTO npc_standing (character_id, npc_id, standing) VALUES ($1,$2,$3)', [heirId, m.npc, m.s]);
  report.kept.memory = remembered.length;
  for (const sid of rememberedSkillIds)
    await client.query('INSERT INTO character_skills (character_id, skill_id) VALUES ($1,$2)', [heirId, sid]);
  report.kept.skills = rememberedSkillIds.length;
  for (const m of echoedMastery)
    await client.query('INSERT INTO masteries (character_id, track_id, xp) VALUES ($1,$2,$3)', [heirId, m.t, m.xp]);
  report.kept.masteries = echoedMastery.length;
  const keptCars = (await client.query('UPDATE cars SET character_id=$2 WHERE character_id=$1 AND minted_onchain', [victim.id, heirId])).rowCount;
  const keptBoats = (await client.query('UPDATE boats SET character_id=$2 WHERE character_id=$1 AND minted_onchain', [victim.id, heirId])).rowCount;
  report.kept.nft = Number(keptCars || 0) + Number(keptBoats || 0);
  if (willedBusiness) {
    const rake = willedBusiness.kind === 'casino' ? await checkpointCasinoOwnerRemoval(client, victim.id) : null;
    await client.query(
      `UPDATE businesses
          SET character_id=$2, last_collect_at=now(), upkeep_at=now(),
              scrutiny=0, scrutiny_at=now(), spec=NULL, spec_at=NULL,
              torched_until=NULL, torch_shield_until=NULL, refuse_protection=false,
              launder_used=0, launder_at=now(), shakedown_at=NULL
        WHERE id=$1`,
      [willedBusiness.id, heirId],
    );
    if (rake) {
      await client.query('UPDATE businesses SET rake_cursor=$2, rake_index_cursor=$3 WHERE id=$1', [willedBusiness.id, rake.volume, rake.index]);
    }
    report.kept.willedBusiness = businessOf(willedBusiness.kind)?.name || willedBusiness.kind;
  }
  await h.notify(client, heirId, 'estate', report);
  if (!victim.is_npc && !isVoluntaryRetire) {
    await client.query(
      'UPDATE account_persistent SET unseen_death_report=$2 WHERE account_id=$1',
      [victim.account_id, JSON.stringify({ ...report, generation: Number(victim.generation || 1) + 1 })],
    );
  }
  if (opts.vendetta && opts.killerCh) {
    const prior = Number((await client.query('SELECT kills FROM vendettas WHERE avenger_account=$1 AND target_account=$2',
      [victim.account_id, opts.killerCh.account_id])).rows[0]?.kills || 0);
    const kills = prior + 1;
    const tier = feudTierOf(kills);
    const until = new Date(Date.now() + VENDETTA.TTL_MS * tier.ttlMult);
    const upd = await client.query('UPDATE vendettas SET sworn=$3, expires_at=$4, kills=$5, concealed=false WHERE avenger_account=$1 AND target_account=$2',
      [victim.account_id, opts.killerCh.account_id, victim.name, until, kills]);
    if (!upd.rowCount) await client.query('INSERT INTO vendettas (avenger_account, target_account, sworn, expires_at, kills, concealed) VALUES ($1,$2,$3,$4,$5,false)',
      [victim.account_id, opts.killerCh.account_id, victim.name, until, kills]);
    await client.query(
      'SELECT 1 FROM feud_tribute_escrow WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1) FOR UPDATE',
      [victim.account_id, opts.killerCh.account_id],
    );
    const feudBurn = Number((await client.query(
      'SELECT COALESCE(SUM(tribute_cash),0) s FROM feud_tribute_escrow WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)',
      [victim.account_id, opts.killerCh.account_id],
    )).rows[0].s);
    if (feudBurn > 0) await h.ledger(client, { currency: 'cash', amount: -feudBurn, reason: 'feud:forfeit' });
    await client.query('DELETE FROM feud_tribute_escrow WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)',
      [victim.account_id, opts.killerCh.account_id]);
    await client.query('DELETE FROM feud_peace_offers WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)',
      [victim.account_id, opts.killerCh.account_id]);
    // Guarantee the heir starts with fresh killer intel so death launches an immediate revenge arc.
    let intelSeeded = false;
    await client.query('SAVEPOINT vendetta_intel');
    try {
      await recordPlayerIntel(client, victim.account_id, opts.killerCh, { source: 'vendetta', sourceName: killerName, location: true });
      intelSeeded = true;
      await client.query('RELEASE SAVEPOINT vendetta_intel');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT vendetta_intel').catch(() => {});
      await client.query('RELEASE SAVEPOINT vendetta_intel').catch(() => {});
    }
    await h.notify(client, heirId, 'vendetta', { against: killerName, for: victim.name, tier: tier.name,
      days: Math.round(VENDETTA.TTL_MS * tier.ttlMult / 86400000), ...(intelSeeded ? { intelSeeded: true } : {}) });
  }
  await client.query('INSERT INTO telemetry (id, account_id, event, props) VALUES ($1,$2,$3,$4)',
    [uid(), victim.account_id, 'death', JSON.stringify({ by: killerName, cars: report.lost.cars, lvl })]);
  return { heirId, report, orderLoot: mkt.looted, retireCarry, estateTax: lostCash, willedTaxPaid, omrDutyPaid, warKill: warKillScored, warOfficerImpact };
}

function defaultHeirName(currentName: string, nextGen: number): string {
  const numerals: string[] = Array.isArray(BLOODLINE?.NUMERALS) && BLOODLINE.NUMERALS.length
    ? BLOODLINE.NUMERALS
    : ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
  const base = String(currentName || 'Heir').replace(/\s+(?:[IVXLCDM]+|\d+)$/i, '').trim() || 'Heir';
  const suffix = numerals[nextGen - 1] || String(nextGen);
  const maxBase = Math.max(2, 24 - 1 - suffix.length);
  const trimmedBase = base.slice(0, maxBase).trim();
  return `${trimmedBase} ${suffix}`.slice(0, 24);
}

export async function retireElder(
  ch: CharacterRecord,
  body: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelockedArg?: ReadonlySet<string> | { prelockedCharIds?: ReadonlySet<string> | null } | null,
) {
  const prelockedCharIds: ReadonlySet<string> | null = prelockedArg instanceof Set
    ? prelockedArg
    : (prelockedArg && typeof prelockedArg === 'object' && 'prelockedCharIds' in prelockedArg ? (prelockedArg.prelockedCharIds || null) : null);
  const lvl = levelOf(Number(ch.respect));
  if (lvl < 40) throw new GameError('level', 'Only a made Elder of Level 40 or higher may step down cleanly.');
  if (jailed(ch)) throw new GameError('jailed', 'Cannot retire from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Recover from the hospital before retiring.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before retiring.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot retire while under witness protection.');
  if (ch.indicted_at) throw new GameError('indicted', 'Clear your federal indictment before retiring.');
  if (ch.wanted_until && new Date(ch.wanted_until).getTime() > Date.now()) {
    throw new GameError('wanted', 'Clear the price on your head before retiring.');
  }
  if (ch.welsher || Number(ch.welsher_debt || 0) > 0) {
    throw new GameError('welsher', 'Settle every welsher stain and debt before retiring.');
  }
  const activeLoan = (await client.query(
    "SELECT 1 FROM loans WHERE (borrower_character=$1 OR lender_character=$1) AND status IN ('open','active') LIMIT 1",
    [ch.id],
  )).rows[0];
  if (activeLoan) throw new GameError('active_debt', 'Settle all active or open loans before retiring.');
  const activeSearch = (await client.query('SELECT 1 FROM searches WHERE target=$1 LIMIT 1', [ch.id])).rows[0];
  if (activeSearch) throw new GameError('hunted', 'Active hitmen are searching for you — survive or outlast the hunt first.');
  const activeBounty = (await client.query(
    'SELECT 1 FROM bounties WHERE target_character=$1 AND (expires_at IS NULL OR expires_at > now()) LIMIT 1',
    [ch.id],
  )).rows[0];
  if (activeBounty) throw new GameError('bounty', 'Clear or survive the open contract on your head before retiring.');
  const openMainEvent = (await client.query(
    "SELECT 1 FROM boxing_bouts WHERE status='booked' AND (a_char=$1 OR b_char=$1) LIMIT 1",
    [ch.id],
  )).rows[0];
  if (openMainEvent) {
    throw new GameError('booked', 'Wait until your booked Main Event settles before retiring.');
  }
  const pendingWithdraw = (await client.query(
    `SELECT 1 FROM vouchers
      WHERE account_id=$1 AND kind='omr'
        AND (status='queued' OR (status='signed' AND deadline > EXTRACT(EPOCH FROM now())))
      LIMIT 1`,
    [ch.account_id],
  )).rows[0];
  if (pendingWithdraw) {
    throw new GameError('pending_withdraw', 'Cancel or settle your pending $OMR withdrawal voucher before retiring.');
  }

  const nextGen = Number(ch.generation || 1) + 1;
  const rawName = typeof body === 'string' ? body : (body?.heirName ?? body?.name ?? null);
  let heirName: string;
  if (rawName !== null && rawName !== undefined && String(rawName).trim() !== '') {
    heirName = cleanText(String(rawName)).trim();
    if (heirName.length < 2 || heirName.length > 24) {
      throw new GameError('name', 'Heir name must be 2–24 characters.');
    }
    if (!/^[\w .,'&-]+$/.test(heirName)) {
      throw new GameError('name', 'Heir name allows letters, numbers, spaces, and simple punctuation.');
    }
    if (/^omr_/i.test(heirName)) {
      throw new GameError('name', 'Names starting with omr_ are reserved for referral codes.');
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtext('char_name:' || LOWER($1::text)))", [heirName]);
    const clash = (await client.query(
      'SELECT 1 FROM characters WHERE LOWER(name)=LOWER($1) AND alive AND id<>$2 LIMIT 1',
      [heirName, ch.id],
    )).rows[0];
    if (clash) throw new GameError('taken', 'Another living character already wears that name.');
    const refClash = (await client.query(
      'SELECT 1 FROM account_persistent WHERE LOWER(ref_code)=LOWER($1) LIMIT 1',
      [heirName],
    )).rows[0];
    if (refClash) throw new GameError('taken', 'That name collides with a reserved referral code.');
  } else {
    let candidate = defaultHeirName(String(ch.name || 'Heir'), nextGen);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('char_name:' || LOWER($1::text)))", [candidate]);
    const clash = (await client.query(
      'SELECT 1 FROM characters WHERE LOWER(name)=LOWER($1) AND alive AND id<>$2 LIMIT 1',
      [candidate, ch.id],
    )).rows[0];
    const refClash = (await client.query(
      'SELECT 1 FROM account_persistent WHERE LOWER(ref_code)=LOWER($1) LIMIT 1',
      [candidate],
    )).rows[0];
    if (clash || refClash || /^omr_/i.test(candidate)) candidate = String(ch.name);
    heirName = candidate;
  }

  const retiredName = String(ch.name);
  const preWillEstate = Math.max(0, Math.floor(Number(ch.cash || 0) + Number(ch.bank || 0)));
  const crownRetireBonusBps = dynastyCrownPerksOf(h?.acct?.dynasty_crown).retireCarryBonusBps;
  const carryRate = Math.min(0.85, 0.65 + ((endgameMilestonesOf(lvl).retireCarryBonusBps || 0) + crownRetireBonusBps) / 10000);
  const carry = Math.floor(preWillEstate * carryRate);
  const estateTax = preWillEstate - carry;

  const acct = h.acct || {};
  acct.retired_elders = Number(acct.retired_elders || 0) + 1;
  const isCenturionElder = lvl >= ELDER_CENTURION_MIN_LVL;
  const bonusPrestige = isCenturionElder ? ELDER_CENTURION_PRESTIGE_BONUS : 0;
  const heirStartLevel = isCenturionElder ? ELDER_CENTURION_HEIR_LVL : 1;
  const estateCtx = {
    ...h,
    victimAcct: acct,
    victimOwned: h.owned,
  };
  const res = await runEstate(client, estateCtx, ch, 'RETIRED ELDER', {
    voluntaryRetire: true,
    heirName,
    retireCarry: carry,
    retireTax: estateTax,
    disciplineEchoMult: 0.35,
    ...(prelockedCharIds ? { prelockedCharIds } : {}),
  });
  if (bonusPrestige > 0) {
    acct.prestige = Number(acct.prestige || 0) + bonusPrestige;
  }
  if (isCenturionElder && res.heirId) {
    const startRespect = Math.ceil(PACING.LEVEL_DIVISOR * heirStartLevel * heirStartLevel) + 5;
    await client.query(
      'UPDATE characters SET respect = GREATEST(respect, $2) WHERE id = $1',
      [res.heirId, startRespect],
    );
  }
  await client.query(
    'UPDATE account_persistent SET retired_elders = COALESCE(retired_elders, 0) + 1, prestige = $2, omr = $3, unbonding = $4, staked = $5 WHERE account_id=$1',
    [ch.account_id, Number(acct.prestige || 0), Number(acct.omr || 0), Number(acct.unbonding || 0), Number(acct.staked || 0)],
  );
  bus.emit('streets', { type: 'elder_retired', elder: retiredName, heir: heirName, level: lvl });
  const totalEstate = res.retireCarry + res.estateTax;
  return {
    ok: true,
    op: 'dynasty_retire',
    retiredName,
    retiredLevel: lvl,
    elderTier: isCenturionElder ? 'centurion' : 'made',
    heirStartLevel,
    bonusPrestige,
    heirId: res.heirId,
    heirName,
    generation: nextGen,
    totalEstate,
    preWillEstate: Math.max(preWillEstate, totalEstate + (res.willedTaxPaid || 0)),
    ...(res.willedTaxPaid > 0 ? { willedTaxPaid: res.willedTaxPaid } : {}),
    carry: res.retireCarry,
    estateTax: res.estateTax,
    retireOmrDuty: res.omrDutyPaid || 0,
    retiredElders: Number(acct.retired_elders),
    prestige: Number(acct.prestige || 0),
    report: res.report,
  };
}

const acctOfTarget = async (client: PoolClientLike, targetCharId: DomainValue) => {
  const row = (await client.query('SELECT id, account_id, name, alive FROM characters WHERE id=$1', [targetCharId])).rows[0];
  if (!row) return null;
  if (row.alive) return { id: row.id, account_id: row.account_id, name: row.name };
  const heir = (await client.query(
    'SELECT id, account_id, name FROM characters WHERE account_id=$1 AND alive LIMIT 1',
    [row.account_id],
  )).rows[0];
  return heir || { id: row.id, account_id: row.account_id, name: row.name };
};

const activeFeudBetween = async (client: PoolClientLike, a: DomainValue, b: DomainValue) => !!(await client.query(
  `SELECT 1 FROM vendettas WHERE ((avenger_account=$1 AND target_account=$2) OR (avenger_account=$2 AND target_account=$1))
     AND NOT COALESCE(concealed, false)
     AND expires_at > now() LIMIT 1`, [a, b])).rows[0];

// POST /v1/feud/:targetId/peace — offer to bury the hatchet with the target's bloodline.
export async function proposePeace(ch: CharacterRecord, targetId: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  const t = await acctOfTarget(client, targetId);
  if (!t) throw new GameError('no_target', 'Nobody by that name.');
  await assertAccountNotBleeding(client, t.account_id, "They're bleeding out — wait until the street settles.");
  if (t.account_id === ch.account_id) throw new GameError('self', 'You are not at war with yourself.');
  const tributeCash = (opts?.tributeCash === undefined || opts?.tributeCash === null || opts?.tributeCash === '')
    ? 0
    : parseStrictInt(opts.tributeCash, 'amount', `Blood-money reparations must be a whole dollar figure between ${usd(0)} and ${usd(100_000_000)}.`);
  if (tributeCash < 0 || tributeCash > 100_000_000) {
    throw new GameError('amount', `Blood-money reparations must be between ${usd(0)} and ${usd(100_000_000)}.`);
  }
  const targetLive = (await client.query(
    `SELECT c.id, COALESCE(a.status, 'active') AS account_status,
            COALESCE(ap.agent_flag, false) AS target_agent_flag
       FROM characters c
       LEFT JOIN accounts a ON a.id = c.account_id
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.account_id=$1 AND c.alive
      LIMIT 1`,
    [t.account_id],
  )).rows[0];
  const targetActive = Boolean(targetLive && targetLive.account_status !== 'banned');
  const hasFeud = targetActive && await activeFeudBetween(client, ch.account_id, t.account_id);
  if (!hasFeud) {
    // Allow refunding any stale expired escrow when tributeCash === 0 so funds are never permanently locked.
    if (tributeCash === 0) {
      const staleEsc = (await client.query(
        'SELECT tribute_cash FROM feud_tribute_escrow WHERE from_account=$1 AND target_account=$2 FOR UPDATE',
        [ch.account_id, t.account_id],
      )).rows[0];
      const staleAmt = Number(staleEsc?.tribute_cash || 0);
      if (staleAmt > 0) {
        if (jailed(ch)) throw new GameError('jailed', 'Cannot settle blood-money escrow from lockup.');
        if (hospitalized(ch)) throw new GameError('hosp', 'Recover from the hospital before settling blood-money escrow.');
        if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before settling blood-money escrow.');
        if (witproActive(ch)) throw new GameError('witpro', 'Cannot settle blood-money escrow under marshal protection.');
        ch.cash = Number(ch.cash) + staleAmt;
        await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: staleAmt, reason: 'feud:refund' });
        await client.query('DELETE FROM feud_tribute_escrow WHERE from_account=$1 AND target_account=$2', [ch.account_id, t.account_id]);
        await client.query('DELETE FROM feud_peace_offers WHERE from_account=$1 AND target_account=$2', [ch.account_id, t.account_id]);
        return { ok: true, proposedTo: t.name, refunded: staleAmt };
      }
    }
    throw new GameError('no_feud', 'No blood between your lines to settle.');
  }
  if (tributeCash > 0 && Boolean(h.acct?.agent_flag) !== Boolean(targetLive.target_agent_flag)) {
    throw new GameError('agent_market', 'Human and agent accounts cannot transfer blood-money reparations across cohorts (offer $0 to settle the feud).');
  }
  if (tributeCash > 0 && tributeCash < 1000) {
    throw new GameError('amount', `Minimum blood-money offer is ${usd(1000)}.`);
  }
  const oldEsc = (await client.query(
    'SELECT tribute_cash FROM feud_tribute_escrow WHERE from_account=$1 AND target_account=$2 FOR UPDATE',
    [ch.account_id, t.account_id],
  )).rows[0];
  const prevTribute = Number(oldEsc?.tribute_cash || 0);
  if (tributeCash > 0 || prevTribute > 0) {
    if (jailed(ch)) throw new GameError('jailed', 'Cannot escrow or refund blood money from lockup.');
    if (hospitalized(ch)) throw new GameError('hosp', 'Cannot escrow or refund blood money from a hospital bed.');
    if (safeHoused(ch)) throw new GameError('safe', 'Cannot escrow or refund blood money from a safehouse.');
    if (witproActive(ch)) throw new GameError('witpro', 'Cannot escrow or refund blood money under marshal protection.');
  }
  const withdrawKey = `feud_withdraw:${ch.account_id}:${t.account_id}`;
  // D5-002: Prevent blood-money bait-and-switch:
  // 1) Withdrawing a standing blood-money offer (tributeCash === 0 when prevTribute > 0) refunds escrow AND deletes feud_peace_offers.
  // 2) Reducing a standing blood-money offer in place (0 < tributeCash < prevTribute) is blocked.
  // 3) Re-offering a lower amount within 5 minutes of withdrawing a blood-money offer is blocked so scripts cannot race victim acceptance.
  if (prevTribute > 0 && tributeCash === 0) {
    ch.cash = Number(ch.cash) + prevTribute;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: prevTribute, reason: 'feud:refund' });
    await client.query('DELETE FROM feud_tribute_escrow WHERE from_account=$1 AND target_account=$2', [ch.account_id, t.account_id]);
    await client.query('DELETE FROM feud_peace_offers WHERE from_account=$1 AND target_account=$2', [ch.account_id, t.account_id]);
    await client.query(
      `INSERT INTO telemetry (id, account_id, event, props, at)
       VALUES ($1, $2, 'feud_peace_withdraw', $3, now())
       ON CONFLICT (id) DO UPDATE SET props=EXCLUDED.props, at=now()`,
      [withdrawKey, ch.account_id, JSON.stringify({ prevTribute, until: Date.now() + 300_000 })],
    );
    await h.notify(client, t.id, 'feud_peace_withdrawn', { from: ch.name, prevTribute });
    return { ok: true, proposedTo: t.name, withdrawn: true, refunded: prevTribute };
  }
  if (prevTribute > 0 && tributeCash < prevTribute) {
    throw new GameError('offer_locked', 'Cannot reduce a standing blood-money offer in place — withdraw it with tributeCash: 0 first.');
  }
  const withdrawRec = (await client.query('SELECT props FROM telemetry WHERE id=$1', [withdrawKey])).rows[0];
  if (withdrawRec?.props) {
    let wPrev = 0;
    let wUntil = 0;
    try {
      const parsed = JSON.parse(String(withdrawRec.props));
      wPrev = Number(parsed?.prevTribute || 0);
      wUntil = Number(parsed?.until || 0);
    } catch { /* ignore */ }
    if (wUntil > Date.now() && tributeCash < wPrev) {
      const waitSec = Math.max(1, Math.ceil((wUntil - Date.now()) / 1000));
      throw new GameError(
        'cooldown',
        `You recently withdrew a ${usd(wPrev)} blood-money offer — wait ${waitSec}s before offering a lower amount.`,
        { cooldownSeconds: waitSec },
      );
    }
  }
  if (Number(ch.cash) + prevTribute < tributeCash) {
    throw new GameError('cash', `Need ${usd(tributeCash)} in pocket to put on the sit-down table.`);
  }
  if (prevTribute > 0) {
    ch.cash = Number(ch.cash) + prevTribute;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: prevTribute, reason: 'feud:refund' });
    await client.query('DELETE FROM feud_tribute_escrow WHERE from_account=$1 AND target_account=$2', [ch.account_id, t.account_id]);
  }
  if (tributeCash > 0) {
    ch.cash = Number(ch.cash) - tributeCash;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -tributeCash, reason: 'feud:escrow' });
    await client.query('INSERT INTO feud_tribute_escrow (from_account, target_account, tribute_cash) VALUES ($1,$2,$3)',
      [ch.account_id, t.account_id, tributeCash]);
  }
  await client.query('DELETE FROM telemetry WHERE id=$1', [withdrawKey]);
  await client.query(
    `INSERT INTO feud_peace_offers (from_account, target_account, at) VALUES ($1,$2,now())
     ON CONFLICT (from_account, target_account) DO UPDATE SET at=now()`,
    [ch.account_id, t.account_id],
  );
  await h.notify(client, t.id, 'feud_peace_offer', { from: ch.name, ...(tributeCash > 0 ? { tributeCash } : {}) });
  return { ok: true, proposedTo: t.name, ...(tributeCash > 0 ? { tributeCash } : {}) };
}

export async function acceptPeace(
  ch: CharacterRecord,
  targetId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  opts: { expectedTributeCash?: number } = {},
) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot sit down for peace from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Recover from the hospital before sitting down for peace.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before sitting down for peace.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot sit down for peace under marshal protection.');
  const t = await acctOfTarget(client, targetId);
  if (!t) throw new GameError('no_target', 'Nobody by that name.');
  const targetLive = (await client.query(
    `SELECT c.id, COALESCE(a.status, 'active') AS account_status,
            COALESCE(ap.agent_flag, false) AS target_agent_flag
       FROM characters c
       LEFT JOIN accounts a ON a.id = c.account_id
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.account_id=$1 AND c.alive
      LIMIT 1`,
    [t.account_id],
  )).rows[0];
  if (!targetLive || targetLive.account_status === 'banned') {
    throw new GameError('no_target', 'That bloodline is no longer active on the street.');
  }
  await assertAccountNotBleeding(client, t.account_id, "They're bleeding out — wait until the street settles.");
  if (!(await activeFeudBetween(client, ch.account_id, t.account_id))) {
    throw new GameError('no_feud', 'No active blood feud between your lines to settle.');
  }
  const offer = (await client.query('SELECT 1 FROM feud_peace_offers WHERE from_account=$1 AND target_account=$2', [t.account_id, ch.account_id])).rows[0];
  if (!offer) throw new GameError('no_offer', "They haven't offered peace.");
  const escRows = (await client.query(
    `SELECT from_account, target_account, tribute_cash FROM feud_tribute_escrow
      WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)
      ORDER BY from_account, target_account FOR UPDATE`,
    [ch.account_id, t.account_id],
  )).rows;
  const theirEscrow = escRows.reduce(
    (sum: number, row: DomainValue) => sum + (row.from_account === t.account_id && row.target_account === ch.account_id ? Number(row.tribute_cash || 0) : 0),
    0,
  );
  if (theirEscrow > 0 && Boolean(h.acct?.agent_flag) !== Boolean(targetLive.target_agent_flag)) {
    throw new GameError('agent_market', 'Human and agent accounts cannot transfer blood-money reparations across cohorts.');
  }
  if (opts?.expectedTributeCash !== undefined && opts.expectedTributeCash !== null) {
    if (
      typeof opts.expectedTributeCash === 'boolean'
      || typeof opts.expectedTributeCash !== 'number'
      || !Number.isSafeInteger(opts.expectedTributeCash)
      || opts.expectedTributeCash < 0
    ) {
      throw new GameError('amount', 'Expected blood-money amount must be a non-negative whole dollar amount.');
    }
    if (theirEscrow !== opts.expectedTributeCash) {
      throw new GameError('offer_changed', `The escrowed reparations changed (now ${usd(theirEscrow)}). Refresh before accepting.`);
    }
  }
  let tributeReceived = 0;
  for (const row of escRows) {
    const amt = Number(row.tribute_cash || 0);
    if (amt <= 0) continue;
    if (row.from_account === t.account_id && row.target_account === ch.account_id) {
      const take = Math.floor(amt * 0.02);
      const net = amt - take;
      ch.cash = Number(ch.cash) + net;
      tributeReceived += net;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: net, reason: 'feud:pay' });
      if (take > 0) await h.ledger(client, { currency: 'cash', amount: -take, reason: 'feud:take' });
    } else if (row.from_account === ch.account_id) {
      ch.cash = Number(ch.cash) + amt;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: amt, reason: 'feud:refund' });
    }
  }
  await client.query(
    'DELETE FROM feud_tribute_escrow WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)',
    [ch.account_id, t.account_id],
  );
  await client.query('DELETE FROM vendettas WHERE (avenger_account=$1 AND target_account=$2) OR (avenger_account=$2 AND target_account=$1)', [ch.account_id, t.account_id]);
  await client.query('DELETE FROM feud_peace_offers WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)', [ch.account_id, t.account_id]);
  await client.query(
    `DELETE FROM searches WHERE (hunter=$1 AND target=$2) OR (hunter=$2 AND target=$1)
       OR (hunter=$1 AND target=$3) OR (hunter=$3 AND target=$1)`,
    [ch.id, t.id, targetId],
  );
  await h.notify(client, t.id, 'feud_peace_made', { with: ch.name, ...(tributeReceived > 0 ? { tributePaid: tributeReceived } : {}) });
  bus.emit('streets', { type: 'vendetta_peace', a: ch.name, b: t.name });
  return { ok: true, peaceWith: t.name, ...(tributeReceived > 0 ? { tributeReceived } : {}) };
}

export async function feudLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT v.avenger_account, v.target_account, v.kills, v.expires_at,
            av.name AS avenger, tg.name AS target
       FROM vendettas v
       JOIN characters av ON av.account_id = v.avenger_account AND av.alive AND NOT av.is_npc
       JOIN characters tg ON tg.account_id = v.target_account AND tg.alive AND NOT tg.is_npc
       LEFT JOIN account_persistent ava ON ava.account_id = v.avenger_account
       LEFT JOIN account_persistent tga ON tga.account_id = v.target_account
      WHERE v.expires_at > now() AND NOT COALESCE(v.concealed, false)
        AND NOT COALESCE(ava.agent_flag, false) AND NOT COALESCE(tga.agent_flag, false)
      ORDER BY v.kills DESC, v.expires_at DESC LIMIT 15`)).rows;
  return { feuds: rows.map((r: DomainValue) => ({ avenger: r.avenger, target: r.target, kills: Number(r.kills),
    tier: feudTierOf(r.kills).name, expiresSeconds: Math.max(0, Math.ceil((new Date(r.expires_at).getTime() - Date.now()) / 1000)) })) };
}

// ═══════════════════ BUSTING (§7.8) ═══════════════════
