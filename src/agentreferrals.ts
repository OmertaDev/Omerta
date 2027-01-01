import type { DbPool, DomainValue, PoolClientLike } from './types.ts';
import { GameError, ledger as defaultLedger } from './game.ts';
// Agent recruiter cash is intentionally separate from the human referral profile. This module is

export const AGENT_REFERRAL_QUALIFIER_VERSION = 'agent_human_v1';
export const AGENT_QUALIFIED_MILESTONE = 'qualified_activation';

async function recordHeld(client: PoolClientLike, {
  recruiterAccountId,
  recruitAccountId,
  campaignId,
  budgetId = null,
  reason,
}: DomainValue) {
  await client.query(
    `INSERT INTO agent_referral_claims
       (recruit_account, milestone, recruiter_account, campaign_id, budget_id,
        qualifier_version, amount, state, hold_reason, recruit_agent_at_claim)
     VALUES ($1,$2,$3,$4,$5,$6,0,'held',$7,false)
     ON CONFLICT (recruit_account, milestone) DO NOTHING`,
    [recruitAccountId, AGENT_QUALIFIED_MILESTONE, recruiterAccountId, campaignId,
      budgetId, AGENT_REFERRAL_QUALIFIER_VERSION, reason],
  );
  return { amount: 0, state: 'held', holdReason: reason };
}

export async function claimQualifiedAgentReferral(client: PoolClientLike, {
  recruiterAccountId,
  recruitAccountId,
  campaignId = 'organic',
  reviewHold = false,
  releaseReviewHold = false,
}: DomainValue) {
  const existing = (await client.query(
    'SELECT amount, state, hold_reason FROM agent_referral_claims WHERE recruit_account=$1 AND milestone=$2 FOR UPDATE',
    [recruitAccountId, AGENT_QUALIFIED_MILESTONE],
  )).rows[0];
  if (existing) {
    if (releaseReviewHold && existing.state === 'held' && existing.hold_reason === 'review_same_ip') {
      await client.query(
        `DELETE FROM agent_referral_claims
          WHERE recruit_account=$1 AND milestone=$2 AND state='held' AND hold_reason='review_same_ip'`,
        [recruitAccountId, AGENT_QUALIFIED_MILESTONE],
      );
    } else {
      return { amount: 0, state: existing.state, holdReason: existing.hold_reason || null, duplicate: true };
    }
  }

  if (reviewHold) {
    return recordHeld(client, {
      recruiterAccountId,
      recruitAccountId,
      campaignId,
      reason: 'review_same_ip',
    });
  }

  const candidateIds = (await client.query(
    `SELECT id FROM agent_acquisition_budgets
      WHERE campaign_id=$1 AND active=true
        AND (expires_at IS NULL OR expires_at > now())
      ORDER BY created_at, id`,
    [campaignId],
  )).rows.map((row: DomainValue) => row.id);

  let lastBudgetId: DomainValue = null;
  let sawInvalidBudget = false;
  for (const budgetId of candidateIds) {
    const budget = (await client.query(
      'SELECT * FROM agent_acquisition_budgets WHERE id=$1 FOR UPDATE',
      [budgetId],
    )).rows[0];
    lastBudgetId = budgetId;
    if (!budget || !budget.active || (budget.expires_at && new Date(budget.expires_at) <= new Date())) continue;
    const amount = Number(budget.qualified_cash);
    const retainedAmount = Number(budget.retained_cash);
    const paid = Number(budget.paid);
    const reserved = Number(budget.reserved);
    const liabilityCap = Number(budget.liability_cap);
    const reserve = Math.min(reserved, liabilityCap);
    const maxRecruits = Number(budget.max_recruits);
    const claimsPaid = Number(budget.qualified_claims_paid);
    const retainedClaimsPaid = Number(budget.retained_claims_paid);
    const validBudget = [amount, retainedAmount, paid, reserved, liabilityCap,
      maxRecruits, claimsPaid, retainedClaimsPaid].every(Number.isSafeInteger)
      && amount > 0 && retainedAmount >= 0 && paid >= 0
      && reserved > 0 && reserved <= liabilityCap && paid <= reserved
      && maxRecruits > 0 && claimsPaid >= 0 && retainedClaimsPaid >= 0
      && claimsPaid <= maxRecruits && retainedClaimsPaid <= maxRecruits
      && (amount + retainedAmount) * maxRecruits <= reserved;
    if (!validBudget) { sawInvalidBudget = true; continue; }
    if (paid + amount > reserve || claimsPaid >= maxRecruits) continue;

    await client.query(
      `INSERT INTO agent_referral_claims
         (recruit_account, milestone, recruiter_account, campaign_id, budget_id,
          qualifier_version, amount, state, paid_at, recruit_agent_at_claim)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'paid',now(),false)`,
      [recruitAccountId, AGENT_QUALIFIED_MILESTONE, recruiterAccountId, campaignId,
        budget.id, AGENT_REFERRAL_QUALIFIER_VERSION, amount],
    );
    await client.query(
      `UPDATE agent_acquisition_budgets
          SET paid=paid+$2, qualified_claims_paid=qualified_claims_paid+1
        WHERE id=$1`,
      [budget.id, amount],
    );
    return { amount, state: 'paid', budgetId: budget.id };
  }

  return recordHeld(client, {
    recruiterAccountId,
    recruitAccountId,
    campaignId,
    budgetId: lastBudgetId,
    reason: sawInvalidBudget ? 'budget_invalid'
      : candidateIds.length ? 'budget_exhausted' : 'budget_unavailable',
  });
}

const MAX_INT4 = 2147483647;

function parseBudgetInt(raw: DomainValue): number {
  if (typeof raw === 'boolean' || raw === null || raw === undefined) return NaN;
  if (typeof raw === 'string' && raw.trim() === '') return NaN;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : NaN;
}

export async function provisionAgentAcquisitionBudget(pool: DbPool, {
  id,
  campaignId = 'organic',
  epochKey = 'live',
  qualifiedCash = 4000,
  retainedCash = 0,
  maxRecruits = 250,
  active = true,
  expiresAt = null,
}: DomainValue = {}) {
  const qCash = parseBudgetInt(qualifiedCash);
  const rCash = parseBudgetInt(retainedCash);
  const maxR = parseBudgetInt(maxRecruits);
  const reserve = (qCash + rCash) * maxR;
  if (!(Number.isSafeInteger(qCash) && Number.isSafeInteger(rCash) && Number.isSafeInteger(maxR)
      && qCash > 0 && rCash >= 0 && maxR > 0 && maxR <= MAX_INT4
      && Number.isSafeInteger(reserve) && reserve > 0)) {
    throw new GameError('bad_budget', `qualifiedCash > 0, retainedCash >= 0, and 1 <= maxRecruits <= ${MAX_INT4} must be finite safe integers.`);
  }
  let parsedExpiresAt: Date | null = null;
  if (expiresAt !== null && expiresAt !== undefined && expiresAt !== '') {
    if (expiresAt instanceof Date) {
      if (!Number.isFinite(expiresAt.getTime())) {
        throw new GameError('bad_budget', 'expiresAt must be a valid timestamp.');
      }
      parsedExpiresAt = expiresAt;
    } else if (typeof expiresAt === 'string') {
      const ms = Date.parse(expiresAt);
      if (!Number.isFinite(ms)) {
        throw new GameError('bad_budget', 'expiresAt must be a valid ISO timestamp.');
      }
      parsedExpiresAt = new Date(ms);
    } else {
      throw new GameError('bad_budget', 'expiresAt must be a valid ISO timestamp.');
    }
  }
  const budgetId = String(id || `${campaignId}:${epochKey}`).slice(0, 80);
  const normCampaign = String(campaignId);
  const normEpoch = String(epochKey);
  const client = await pool.connect();
  let effectiveReserved = reserve;
  let effectiveMaxRecruits = maxR;
  try {
    await client.query('BEGIN');
    const existing = (await client.query(
      'SELECT campaign_id, epoch_key, paid, qualified_claims_paid, retained_claims_paid FROM agent_acquisition_budgets WHERE id=$1 FOR UPDATE',
      [budgetId],
    )).rows[0];
    if (existing && String(existing.campaign_id) !== normCampaign) {
      throw new GameError(
        'budget_campaign_mismatch',
        `Budget "${budgetId}" belongs to campaign "${existing.campaign_id}", not "${normCampaign}".`,
      );
    }
    if (existing && String(existing.epoch_key) !== normEpoch) {
      throw new GameError(
        'budget_epoch_mismatch',
        `Budget "${budgetId}" is bound to epoch "${existing.epoch_key}", not "${normEpoch}".`,
      );
    }
    const epochConflict = (await client.query(
      'SELECT id FROM agent_acquisition_budgets WHERE campaign_id=$1 AND epoch_key=$2 AND id <> $3 FOR UPDATE',
      [normCampaign, normEpoch, budgetId],
    )).rows[0];
    if (epochConflict) {
      throw new GameError(
        'budget_epoch_exists',
        `Campaign "${normCampaign}" epoch "${normEpoch}" already exists under budget "${epochConflict.id}".`,
      );
    }
    const paid = Number(existing?.paid || 0);
    const qPaid = Number(existing?.qualified_claims_paid || 0);
    const rPaid = Number(existing?.retained_claims_paid || 0);
    effectiveMaxRecruits = Math.max(maxR, qPaid, rPaid);
    const remainingQ = Math.max(0, effectiveMaxRecruits - qPaid);
    const remainingR = Math.max(0, effectiveMaxRecruits - rPaid);
    const remainingHeadroom = paid + (qCash + rCash) * remainingQ;
    const remainingSplitHeadroom = paid + qCash * remainingQ + rCash * remainingR;
    const worstCase = (qCash + rCash) * effectiveMaxRecruits;
    effectiveReserved = Math.max(paid, remainingHeadroom, remainingSplitHeadroom, worstCase);
    if (effectiveMaxRecruits > MAX_INT4
        || !Number.isSafeInteger(worstCase)
        || !Number.isSafeInteger(remainingHeadroom)
        || !Number.isSafeInteger(remainingSplitHeadroom)
        || !Number.isSafeInteger(effectiveReserved)
        || effectiveReserved <= 0) {
      throw new GameError('bad_budget', 'Budget reserve exceeds safe integer bounds.');
    }
    if (active) {
      await client.query(
        'UPDATE agent_acquisition_budgets SET active=false WHERE campaign_id=$1 AND active=true AND id <> $2',
        [normCampaign, budgetId],
      );
    }
    await client.query(
      `INSERT INTO agent_acquisition_budgets
         (id, campaign_id, epoch_key, liability_cap, reserved, paid, qualified_cash,
          retained_cash, max_recruits, qualified_claims_paid, retained_claims_paid, active, expires_at)
       VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,0,0,$9,$10)
       ON CONFLICT (id) DO UPDATE SET
         liability_cap = $4,
         reserved = $5,
         qualified_cash = $6,
         retained_cash = $7,
         max_recruits = $8,
         active = $9,
         expires_at = $10`,
      [budgetId, normCampaign, normEpoch, effectiveReserved, effectiveReserved,
        qCash, rCash, effectiveMaxRecruits, !!active, parsedExpiresAt],
    );
    await client.query('COMMIT');
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    if (e?.code === '23505') {
      throw new GameError('budget_conflict', `Campaign "${normCampaign}" epoch "${normEpoch}" conflicts with an existing budget.`);
    }
    throw e;
  } finally {
    client.release();
  }
  return {
    ok: true,
    id: budgetId,
    campaignId: String(campaignId),
    epochKey: String(epochKey),
    reserved: effectiveReserved,
    qualifiedCash: qCash,
    maxRecruits: effectiveMaxRecruits,
    active: !!active,
  };
}

export async function sweepHeldAgentReferrals(pool: DbPool, { campaignId = 'organic', limit = 25, ledgerFn = defaultLedger }: DomainValue = {}) {
  const heldRows = (await pool.query(
    `SELECT recruit_account, recruiter_account
       FROM agent_referral_claims
      WHERE state='held' AND hold_reason IN ('budget_unavailable','budget_exhausted')
        AND milestone=$1 AND campaign_id=$2
      ORDER BY earned_at, recruit_account LIMIT $3`,
    [AGENT_QUALIFIED_MILESTONE, campaignId, Math.max(1, Math.min(100, Math.floor(Number(limit)) || 25))],
  )).rows;
  if (!heldRows.length) return { released: 0, totalPaid: 0 };
  let released = 0, totalPaid = 0;
  for (const row of heldRows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const recruiterCh = (await client.query(
        'SELECT id, cash FROM characters WHERE account_id=$1 AND alive FOR UPDATE',
        [row.recruiter_account],
      )).rows[0];
      const recruitCh = (await client.query(
        'SELECT id FROM characters WHERE account_id=$1 ORDER BY alive DESC, created_at DESC LIMIT 1',
        [row.recruit_account],
      )).rows[0];
      const sortedAccounts = [row.recruit_account, row.recruiter_account].sort();
      const lockedAccts: Record<string, DomainValue> = {};
      for (const aid of sortedAccounts) {
        lockedAccts[aid] = (await client.query(
          'SELECT agent_flag, npc_flag, referral_same_ip_hold FROM account_persistent WHERE account_id=$1 FOR UPDATE',
          [aid],
        )).rows[0];
      }
      const acctStatuses = new Map<string, string>(
        (await client.query(
          'SELECT id, status FROM accounts WHERE id IN ($1, $2)',
          [row.recruit_account, row.recruiter_account],
        )).rows.map((a: DomainValue) => [String(a.id), String(a.status || '')]),
      );
      const recruitStatus = acctStatuses.get(String(row.recruit_account));
      const recruiterStatus = acctStatuses.get(String(row.recruiter_account));
      if (!recruitStatus || recruitStatus === 'banned' || !recruiterStatus || recruiterStatus === 'banned') {
        const terminalReason = !recruitStatus || recruitStatus === 'banned' ? 'banned_recruit' : 'banned_recruiter';
        await client.query(
          `UPDATE agent_referral_claims
              SET hold_reason=$3
            WHERE recruit_account=$1 AND milestone=$2
              AND state='held' AND hold_reason IN ('budget_unavailable','budget_exhausted')`,
          [row.recruit_account, AGENT_QUALIFIED_MILESTONE, terminalReason],
        );
        await client.query('COMMIT');
        continue;
      }
      if (!recruiterCh) { await client.query('ROLLBACK'); continue; }
      const recruitAcct = lockedAccts[row.recruit_account];
      const recruiterAcct = lockedAccts[row.recruiter_account];
      if (!recruitAcct || !recruiterAcct || !recruiterAcct.agent_flag || recruiterAcct.npc_flag
        || recruitAcct.agent_flag || recruitAcct.npc_flag || recruitAcct.referral_same_ip_hold === true) {
        await client.query('ROLLBACK');
        continue;
      }
      const claim = (await client.query(
        `SELECT * FROM agent_referral_claims
          WHERE recruit_account=$1 AND milestone=$2
            AND state='held' AND hold_reason IN ('budget_unavailable','budget_exhausted')
          FOR UPDATE`,
        [row.recruit_account, AGENT_QUALIFIED_MILESTONE],
      )).rows[0];
      if (!claim) { await client.query('ROLLBACK'); continue; }
      const budgetIds = (await client.query(
        `SELECT id FROM agent_acquisition_budgets
          WHERE campaign_id=$1 AND active=true
            AND (expires_at IS NULL OR expires_at > now())
          ORDER BY created_at, id`,
        [campaignId],
      )).rows.map((b: DomainValue) => b.id);
      let settled = false;
      for (const bid of budgetIds) {
        const b = (await client.query('SELECT * FROM agent_acquisition_budgets WHERE id=$1 FOR UPDATE', [bid])).rows[0];
        if (!b || !b.active || (b.expires_at && new Date(b.expires_at) <= new Date())) continue;
        const amount = Number(b.qualified_cash), retainedAmount = Number(b.retained_cash);
        const paid = Number(b.paid), reserved = Number(b.reserved), cap = Number(b.liability_cap);
        const maxR = Number(b.max_recruits), cPaid = Number(b.qualified_claims_paid), rPaid = Number(b.retained_claims_paid);
        const valid = [amount, retainedAmount, paid, reserved, cap, maxR, cPaid, rPaid].every(Number.isSafeInteger)
          && amount > 0 && retainedAmount >= 0 && paid >= 0 && reserved > 0 && reserved <= cap && paid <= reserved
          && maxR > 0 && cPaid < maxR && rPaid <= maxR && (amount + retainedAmount) * maxR <= reserved
          && paid + amount <= Math.min(reserved, cap);
        if (!valid) continue;
        await client.query(
          `UPDATE agent_referral_claims
              SET state='paid', hold_reason=NULL, budget_id=$3, amount=$4, paid_at=now(), recruit_agent_at_claim=false
            WHERE recruit_account=$1 AND milestone=$2`,
          [row.recruit_account, AGENT_QUALIFIED_MILESTONE, bid, amount],
        );
        await client.query(
          `UPDATE agent_acquisition_budgets
              SET paid=paid+$2, qualified_claims_paid=qualified_claims_paid+1
            WHERE id=$1`,
          [bid, amount],
        );
        await client.query('UPDATE characters SET cash=$2 WHERE id=$1', [recruiterCh.id, Number(recruiterCh.cash) + amount]);
        const writeLedger = typeof ledgerFn === 'function' ? ledgerFn : defaultLedger;
        await writeLedger(client, {
          characterId: recruiterCh.id,
          currency: 'cash',
          amount,
          reason: 'referral:agent_qualified',
          counterparty: recruitCh?.id || row.recruit_account,
        });
        settled = true;
        released++;
        totalPaid += amount;
        break;
      }
      if (settled) await client.query('COMMIT');
      else await client.query('ROLLBACK');
    } catch {
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      client.release();
    }
  }
  return { released, totalPaid };
}
