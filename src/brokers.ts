import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike } from './types.ts';
import { upgradeBoard, upgradeWeights } from './deed-upgrades.ts';
import { GameError } from './game.ts';
import { BROKERS, ACTIVITY, DEED_UPGRADES, brokerTier, brokerActive, activityScore, activityTracks, activityQualifies, dayOf }
  from './rules.ts';
import { allocateStock } from './treasury.ts';
import crypto from 'node:crypto';

const floor6 = (n: DomainValue) => Math.floor(n * 1e6) / 1e6;
const round6 = (n: DomainValue) => Math.round(n * 1e6) / 1e6;

export const brokerCatalog = () => ({
  tiers: BROKERS.TIERS.map((t: DomainValue) => ({ id: t.id, name: t.name, omr: t.omr, mult: t.mult })),
  windowDays: Math.round(BROKERS.ACTIVATION_MS / 86400000),
  epochDays: BROKERS.EPOCH_DAYS,
  activationRequired: false,
  upgradeRequired: false,
  upgrades: DEED_UPGRADES.map((t: DomainValue) => ({ ...t })),
  maxBonusBps: 2500,
  tags: ACTIVITY.TAGS,
  minTracks: ACTIVITY.MIN_TRACKS,
  minScore: ACTIVITY.MIN_SCORE,
});

export async function gainsFor(client: PoolClientLike, accountId: DomainValue, fromDay: DomainValue, toDay: DomainValue) {
  const r = await client.query(
    'SELECT tag, SUM(n) AS n FROM activity_log WHERE account_id=$1 AND day >= $2 AND day <= $3 GROUP BY tag',
    [accountId, fromDay, toDay]);
  const gains: DomainRow = {};
  for (const row of r.rows) gains[row.tag] = Number(row.n);
  return gains;
}

export async function activate(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, tierId: DomainValue) {
  throw new GameError('activation_retired', 'Broker activation and renewal are retired. Gameplay qualifies you for baseline participation; deed upgrades are optional.');
}

export async function brokerBoard(client: PoolClientLike, ch: CharacterRecord) {
  const a = (await client.query(
    'SELECT tier, until, spent_omr FROM broker_activations WHERE account_id=$1', [ch.account_id])).rows[0];
  const active = !!a && brokerActive(a.until);
  const today = dayOf();
  const from = today - (BROKERS.EPOCH_DAYS - 1);
  const gains = await gainsFor(client, ch.account_id, from, today);

  const score = activityScore(gains);
  const qualifies = activityQualifies(gains);
  const tierId = active ? Number(a.tier) : null;
  const upgrade = await upgradeBoard(client, ch.account_id, { fromDay: from });
  const effectiveBonusBps = (await upgradeWeights(client, from)).get(ch.account_id) || 0;
  const acct = (await client.query('SELECT agent_flag, npc_flag FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0] || {};
  const baseEligible = qualifies && !(ACTIVITY.EXCLUDE_AGENTS && acct.agent_flag) && !(ACTIVITY.EXCLUDE_NPC && acct.npc_flag);
  const mult = Math.max(active ? brokerTier(tierId).mult : 1, 1 + effectiveBonusBps / 10000);

  return {
    catalog: brokerCatalog(),
    activation: {
      tier: tierId,
      name: tierId ? brokerTier(tierId).name : null,
      mult: tierId ? brokerTier(tierId).mult : 0,
      active,
      until: a?.until || null,
      secondsLeft: active ? Math.max(0, Math.floor((new Date(a.until).getTime() - Date.now()) / 1000)) : 0,
      spentOmr: Number(a?.spent_omr || 0),
    },
    epoch: { fromDay: from, toDay: today, days: BROKERS.EPOCH_DAYS },
    activity: { gains, score, qualifies, tracks: activityTracks(gains) },
    participation: { baseEligible, activationRequired: false, upgradeRequired: false },
    upgrade: { level: upgrade.level, bonusBps: upgrade.bonusBps, effectiveBonusBps, maxBonusBps: 2500, effectiveFromDay: upgrade.effectiveFromDay },
    weight: baseEligible ? score * mult : 0,
    blocked: !baseEligible ? 'not_enough_play' : null,
  };
}

export async function allocateEpoch(pool: DbPool, { endDay: rawEndDay, days: rawDays }: DomainValue = {}) {
  const today = dayOf();
  const endDay = rawEndDay === undefined
    ? today - 1
    : (typeof rawEndDay === 'number' || (typeof rawEndDay === 'string' && rawEndDay.trim() !== ''))
      ? Number(rawEndDay)
      : NaN;
  const days = rawDays === undefined
    ? BROKERS.EPOCH_DAYS
    : (typeof rawDays === 'number' || (typeof rawDays === 'string' && rawDays.trim() !== ''))
      ? Number(rawDays)
      : NaN;
  if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
    throw new GameError('bad_days', 'Epoch days must be a positive integer between 1 and 365.');
  }
  if (!Number.isSafeInteger(endDay) || endDay < days || endDay > today || endDay > 2147483647) {
    throw new GameError('bad_end_day', 'Epoch endDay must be a valid non-future day.');
  }
  const startDay = endDay - (days - 1);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = (await client.query(
      'SELECT id FROM broker_epochs WHERE start_day=$1 AND end_day=$2', [startDay, endDay])).rows[0];
    if (existing) { await client.query('COMMIT'); return { epochId: existing.id, already: true }; }

    const eligibleMeta = new Map<string, { agent: boolean }>((await client.query(
      `SELECT ap.account_id, COALESCE(ap.agent_flag, false) AS agent_flag, COALESCE(ap.npc_flag, false) AS npc_flag,
              COALESCE(a.auth_subject, '') AS auth_subject, COALESCE(a.status, 'active') AS status
         FROM account_persistent ap
         LEFT JOIN accounts a ON a.id = ap.account_id`)).rows
      .filter((r: DomainValue) => !(ACTIVITY.EXCLUDE_AGENTS && r.agent_flag) && !(ACTIVITY.EXCLUDE_NPC && r.npc_flag)
        && String(r.status || 'active') !== 'banned'
        && !String(r.auth_subject || '').startsWith('house_agent:'))
      .map((r: DomainValue) => [String(r.account_id), { agent: !!r.agent_flag }]));
    const acts = (await client.query(
      'SELECT account_id, tier FROM broker_activations WHERE until > now()')).rows
      .filter((a: DomainValue) => eligibleMeta.has(a.account_id));
    const rows = (await client.query(
      'SELECT account_id, tag, SUM(n) AS n FROM activity_log WHERE day >= $1 AND day <= $2 GROUP BY account_id, tag',
      [startDay, endDay])).rows;

    const byAccount = new Map<DomainValue, DomainValue>();
    for (const r of rows) {
      if (!byAccount.has(r.account_id)) byAccount.set(r.account_id, {});
      byAccount.get(r.account_id)[r.tag] = Number(r.n);
    }

    const bonuses = await upgradeWeights(client, startDay);
    const legacy = new Map(acts.map((a: DomainValue) => [a.account_id, a.tier]));
    const epochId = crypto.randomUUID();
    let humanWeight = 0, agentWeight = 0;
    const out: DomainValue[] = [];
    for (const [accountId, meta] of eligibleMeta) {
      const a = { account_id: accountId, tier: legacy.get(accountId) || 0 };
      const gains = byAccount.get(a.account_id) || {};
      if (!activityQualifies(gains)) continue;
      const score = activityScore(gains);
      const weight = score * Math.max(a.tier ? brokerTier(a.tier).mult : 1, 1 + (bonuses.get(a.account_id) || 0) / 10000);
      if (!(weight >= BROKERS.MIN_WEIGHT)) continue;
      out.push({ accountId: a.account_id, tier: Number(a.tier), score, weight, agent: meta.agent });
      if (meta.agent) agentWeight += weight;
      else humanWeight += weight;
    }
    const humanHolders = out.filter((w) => !w.agent).length;
    const agentHolders = out.filter((w) => w.agent).length;
    // Population-proportional AI cap: bounded in [20%, 50%] when humans qualify.
    const AGENT_MAX_SHARE = humanHolders > 0
      ? Math.min(0.50, Math.max(0.20, agentHolders / (humanHolders + agentHolders)))
      : 0.50;
    let total = humanWeight + agentWeight;
    if (humanWeight === 0 && agentWeight > 0) {
      // Zero-human epoch: keep total_weight at 2× agentWeight so agents stay capped at 50% of any distributed buy.
      total = agentWeight / AGENT_MAX_SHARE;
    } else if (humanWeight > 0 && agentWeight > 0 && agentWeight / total > AGENT_MAX_SHARE) {
      const targetAgentWeight = (humanWeight * AGENT_MAX_SHARE) / (1 - AGENT_MAX_SHARE);
      const scale = targetAgentWeight / agentWeight;
      total = 0;
      for (const w of out) {
        if (w.agent) w.weight = w.weight * scale;
        total += w.weight;
      }
    }

    await client.query(
      'INSERT INTO broker_epochs (id, start_day, end_day, total_weight) VALUES ($1,$2,$3,$4)',
      [epochId, startDay, endDay, total]);
    for (const w of out) {
      await client.query(
        'INSERT INTO broker_weights (epoch_id, account_id, tier, score, weight) VALUES ($1,$2,$3,$4,$5)',
        [epochId, w.accountId, w.tier, w.score, w.weight]);
    }
    await client.query('COMMIT');
    return { epochId, startDay, endDay, holders: out.length, totalWeight: total };
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    if (e?.code === '23505') {
      const committed = (await pool.query(
        'SELECT id FROM broker_epochs WHERE start_day=$1 AND end_day=$2', [startDay, endDay])).rows[0];
      if (committed) return { epochId: committed.id, already: true };
    }
    throw e;
  } finally {
    client.release();
  }
}

export async function distributeBuy(pool: DbPool, { ref }: DomainValue = {}) {
  const key = String(ref || '').trim();
  if (!key) throw new GameError('ref', 'Name the buy to distribute.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const buy = (await client.query(
      'SELECT ref, ticker, units, real, distributed, created_at FROM stock_buys WHERE ref=$1 FOR UPDATE',
      [key])).rows[0];
    if (!buy) throw new GameError('no_buy', 'No such buy.');
    if (!buy.real) throw new GameError('not_real', 'A comp books zero units — there is nothing to distribute.');
    if (buy.distributed) throw new GameError('already', 'This buy has already been distributed.');

    const units = Number(buy.units);
    const epoch = (await client.query(
      'SELECT id, total_weight FROM broker_epochs WHERE computed_at <= $1 ORDER BY end_day DESC, computed_at DESC LIMIT 1',
      [buy.created_at])).rows[0];

    let holders = 0;
    let allocated = 0;
    let reason: DomainValue = null;
    if (!epoch) {
      reason = 'no_frozen_epoch'; // consumed anyway — see the frozen-weights rule above
    } else if (!(Number(epoch.total_weight) > 0)) {
      reason = 'no_weights';      // a silent epoch: the buy stands, the units stay unallocated
    } else {
      const total = Number(epoch.total_weight);
      const weights = (await client.query(
        'SELECT account_id, weight FROM broker_weights WHERE epoch_id=$1 ORDER BY account_id',
        [epoch.id])).rows;
      for (const w of weights) {
        const share = floor6(units * Number(w.weight) / total);
        if (!(share > 0)) continue;
        const got = await allocateStock(client, {
          epochId: epoch.id, accountId: w.account_id, ticker: buy.ticker, units: share });
        if (got.units > 0) { holders += 1; allocated = round6(allocated + got.units); }
      }
    }

    await client.query('UPDATE stock_buys SET distributed=true WHERE ref=$1', [key]);
    await client.query('COMMIT');
    return { ref: key, ticker: String(buy.ticker).toUpperCase(), units,
      epochId: epoch?.id || null, holders, allocated,
      unallocated: round6(units - allocated), ...(reason ? { reason } : {}) };
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function epochBoard(pool: DbPool, { limit = 10 }: DomainValue = {}) {
  const eps = (await pool.query(
    'SELECT id, start_day, end_day, total_weight, computed_at FROM broker_epochs ORDER BY end_day DESC LIMIT $1',
    [limit])).rows;
  return {
    epochs: eps.map((e: DomainValue) => ({
      id: e.id, startDay: e.start_day, endDay: e.end_day,
      totalWeight: Number(e.total_weight), computedAt: e.computed_at,
    })),
    delivered: false,
    note: 'Weights publish, distribution writes the owed ledger only. On-chain delivery is the gated act (design §6, step 7).',
  };
}
