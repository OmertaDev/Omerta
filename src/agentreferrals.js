// Agent recruiter cash is intentionally separate from the human referral profile. This module is
// called only inside maybeQualifyReferral's existing sorted two-party transaction and moves no
// character cash itself: it atomically authorizes one amount from an explicit campaign/epoch budget
// and records the unique causal claim. The caller writes the matching character ledger row.

export const AGENT_REFERRAL_QUALIFIER_VERSION = 'agent_human_v1';
export const AGENT_QUALIFIED_MILESTONE = 'qualified_activation';

async function recordHeld(client, {
  recruiterAccountId,
  recruitAccountId,
  campaignId,
  budgetId = null,
  reason,
}) {
  await client.query(
    `INSERT INTO agent_referral_claims
       (recruit_account, milestone, recruiter_account, campaign_id, budget_id,
        qualifier_version, amount, state, hold_reason)
     VALUES ($1,$2,$3,$4,$5,$6,0,'held',$7)
     ON CONFLICT (recruit_account, milestone) DO NOTHING`,
    [recruitAccountId, AGENT_QUALIFIED_MILESTONE, recruiterAccountId, campaignId,
      budgetId, AGENT_REFERRAL_QUALIFIER_VERSION, reason],
  );
  return { amount: 0, state: 'held', holdReason: reason };
}

export async function claimQualifiedAgentReferral(client, {
  recruiterAccountId,
  recruitAccountId,
  campaignId = 'organic',
  reviewHold = false,
  releaseReviewHold = false,
}) {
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
  )).rows.map((row) => row.id);

  let lastBudgetId = null;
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
          qualifier_version, amount, state, paid_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'paid',now())`,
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

export async function provisionAgentAcquisitionBudget(pool, {
  id,
  campaignId = 'organic',
  epochKey = 'live',
  qualifiedCash = 4000,
  retainedCash = 0,
  maxRecruits = 250,
  active = true,
  expiresAt = null,
} = {}) {
  const qCash = Math.floor(Number(qualifiedCash));
  const rCash = Math.floor(Number(retainedCash));
  const maxR = Math.floor(Number(maxRecruits));
  if (!(qCash > 0 && rCash >= 0 && maxR > 0)) {
    const err = new Error('qualifiedCash > 0, retainedCash >= 0, and maxRecruits > 0 are required.');
    err.code = 'bad_budget';
    throw err;
  }
  const reserve = (qCash + rCash) * maxR;
  const budgetId = String(id || `${campaignId}:${epochKey}`).slice(0, 80);
  await pool.query(
    `INSERT INTO agent_acquisition_budgets
       (id, campaign_id, epoch_key, liability_cap, reserved, paid, qualified_cash,
        retained_cash, max_recruits, qualified_claims_paid, retained_claims_paid, active, expires_at)
     VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,0,0,$9,$10)
     ON CONFLICT (id) DO UPDATE SET
       liability_cap = GREATEST(agent_acquisition_budgets.paid, EXCLUDED.liability_cap),
       reserved = GREATEST(agent_acquisition_budgets.paid, EXCLUDED.reserved),
       qualified_cash = EXCLUDED.qualified_cash,
       retained_cash = EXCLUDED.retained_cash,
       max_recruits = GREATEST(agent_acquisition_budgets.qualified_claims_paid, EXCLUDED.max_recruits),
       active = EXCLUDED.active,
       expires_at = EXCLUDED.expires_at`,
    [budgetId, String(campaignId), String(epochKey), reserve, reserve, qCash, rCash, maxR, !!active, expiresAt || null],
  );
  return { ok: true, id: budgetId, campaignId: String(campaignId), epochKey: String(epochKey), reserved: reserve, qualifiedCash: qCash, maxRecruits: maxR, active: !!active };
}

export async function sweepHeldAgentReferrals(pool, { campaignId = 'organic', limit = 25, ledgerFn = null } = {}) {
  const heldRows = (await pool.query(
    `SELECT recruit_account, recruiter_account
       FROM agent_referral_claims
      WHERE state='held' AND hold_reason IN ('budget_unavailable','budget_exhausted')
        AND milestone=$1 AND campaign_id=$2
      ORDER BY earned_at, recruit_account LIMIT $3`,
    [AGENT_QUALIFIED_MILESTONE, campaignId, Math.max(1, Math.min(100, Number(limit) || 25))],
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
      if (!recruiterCh) { await client.query('ROLLBACK'); continue; }
      const sortedAccounts = [row.recruit_account, row.recruiter_account].sort();
      for (const aid of sortedAccounts) {
        await client.query('SELECT 1 FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
      }
      const recruitAcct = (await client.query(
        'SELECT referral_same_ip_hold FROM account_persistent WHERE account_id=$1',
        [row.recruit_account],
      )).rows[0];
      if (!recruitAcct || recruitAcct.referral_same_ip_hold === true) { await client.query('ROLLBACK'); continue; }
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
      )).rows.map((b) => b.id);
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
              SET state='paid', hold_reason=NULL, budget_id=$3, amount=$4, paid_at=now()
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
        if (ledgerFn) {
          await ledgerFn(client, { characterId: recruiterCh.id, currency: 'cash', amount, reason: 'referral:agent_qualified' });
        }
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
