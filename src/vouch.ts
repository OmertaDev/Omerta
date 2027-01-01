import type { AccountPersistentRecord, ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE VOUCH (gap #3 — the positive-sum bond between strangers). Discovery finds people and THE CREW binds
import { GameError, notifyOnce } from './game.ts';
import { VOUCH, vouchRankOf, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';

function assertVouchActor(ch: CharacterRecord, label: string) {
  if (jailed(ch)) throw new GameError('jailed', `Cannot ${label} from lockup.`);
  if (hospitalized(ch)) throw new GameError('hosp', `Recover from the hospital before you ${label}.`);
  if (safeHoused(ch)) throw new GameError('safe', `Surface from the safehouse before you ${label}.`);
  if (witproActive(ch)) throw new GameError('witpro', `Cannot ${label} while in protective custody.`);
}

const SQL_BATCH = 50;
const sqlBatches = (values: DomainValue) => Array.from({ length: Math.ceil(values.length / SQL_BATCH) }, (_: DomainValue, index: DomainValue) => {
  const batch = values.slice(index * SQL_BATCH, (index + 1) * SQL_BATCH);
  return [...batch, ...Array(SQL_BATCH - batch.length).fill(null)];
});

async function resolveTarget(client: PoolClientLike, charId: DomainValue, includeDead = false) {
  const r = (await client.query(
    `SELECT c.account_id, c.name, c.is_npc, a.agent_flag
       FROM characters c JOIN account_persistent a ON a.account_id=c.account_id
      WHERE c.id=$1${includeDead ? '' : ' AND c.alive'}`, [charId])).rows[0];
  return r ? { account_id: r.account_id, name: r.name, human: !r.is_npc && !r.agent_flag } : null;
}

const outCount = async (client: PoolClientLike, acct: DomainValue) =>
  Number((await client.query('SELECT COUNT(*) n FROM vouches WHERE voucher_account=$1', [acct])).rows[0].n);

export async function giveVouch(ch: CharacterRecord, targetCharId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertVouchActor(ch, 'vouch for someone');
  if (ch.is_npc || h?.acct?.agent_flag) throw new GameError('agent', 'Only human players can vouch.');
  const t = await resolveTarget(client, targetCharId);
  if (!t) throw new GameError('gone', 'That street is gone.');
  if (t.account_id === ch.account_id) throw new GameError('self', "You can't vouch for yourself.");
  if (!t.human) throw new GameError('not_human', 'You can only vouch for real players.');
  const exists = (await client.query('SELECT 1 FROM vouches WHERE voucher_account=$1 AND target_account=$2', [ch.account_id, t.account_id])).rows[0];
  if (exists) throw new GameError('already', `You already vouch for ${t.name}.`);
  if (await outCount(client, ch.account_id) >= VOUCH.MAX_OUT)
    throw new GameError('maxed', `You can only vouch for ${VOUCH.MAX_OUT} people — pull one to free a slot.`);
  await client.query('INSERT INTO vouches (voucher_account, target_account, from_name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [ch.account_id, t.account_id, ch.name]);
  const mutual = (await client.query('SELECT 1 FROM vouches WHERE voucher_account=$1 AND target_account=$2', [t.account_id, ch.account_id])).rows[0];
  if (typeof h?.notify === 'function') await notifyOnce(client, targetCharId, mutual ? 'vouch_mutual' : 'vouched', { by: ch.name });
  return { ok: true, vouched: t.name, mutual: !!mutual };
}

export async function revokeVouch(ch: CharacterRecord, targetCharId: DomainValue, client: PoolClientLike) {
  assertVouchActor(ch, 'revoke a vouch');
  const t = await resolveTarget(client, targetCharId, true);
  if (!t) throw new GameError('gone', 'That street is gone.');
  const d = await client.query('DELETE FROM vouches WHERE voucher_account=$1 AND target_account=$2 RETURNING 1', [ch.account_id, t.account_id]);
  if (!d.rowCount) throw new GameError('not_vouched', `You don't vouch for ${t.name}.`);
  return { ok: true, pulled: t.name };
}

export async function vouchBoard(client: Queryable, ch: CharacterRecord) {
  const outVouches = (await client.query(
    'SELECT v.target_account FROM vouches v WHERE v.voucher_account=$1 ORDER BY v.at DESC', [ch.account_id])).rows;
  const outTargets = outVouches.map((r: DomainValue) => r.target_account);
  const outChars = new Map<DomainValue, { id: DomainValue; name: DomainValue; alive: boolean }>();
  if (outTargets.length) {
    const charRows = (await client.query(
      `SELECT id, account_id, name, alive
         FROM characters
        WHERE account_id = ANY($1)
        ORDER BY alive DESC, created_at DESC`, [outTargets])).rows;
    for (const c of charRows) {
      if (!outChars.has(c.account_id)) {
        outChars.set(c.account_id, { id: c.id, name: c.name, alive: Boolean(c.alive) });
      }
    }
  }
  const out = outVouches
    .map((r: DomainValue) => {
      const c = outChars.get(r.target_account);
      return c ? { target_account: r.target_account, id: c.id, name: c.name, alive: c.alive } : null;
    })
    .filter(Boolean);
  const inn = (await client.query(
    `SELECT v.voucher_account, c.id, c.name FROM vouches v
       JOIN characters c ON c.account_id=v.voucher_account AND c.alive AND NOT c.is_npc
       LEFT JOIN account_persistent va ON va.account_id=v.voucher_account
       LEFT JOIN accounts va_acc ON va_acc.id=v.voucher_account
      WHERE v.target_account=$1
        AND NOT COALESCE(va.agent_flag, false) AND NOT COALESCE(va.npc_flag, false)
        AND COALESCE(va_acc.status, 'active') <> 'banned'
      ORDER BY v.at DESC`, [ch.account_id])).rows;
  const outSet = new Set(out.map((r: DomainValue) => r.target_account));
  const inSet = new Set(inn.map((r: DomainValue) => r.voucher_account));
  const mutuals = out.filter((r: DomainValue) => r.alive && inSet.has(r.target_account)).map((r: DomainValue) => ({ id: r.id, name: r.name }));
  const vouchedBy = await client.query(
    `SELECT COUNT(*) n FROM vouches WHERE target_account=$1
       AND NOT EXISTS (SELECT 1 FROM account_persistent va WHERE va.account_id=vouches.voucher_account AND (va.agent_flag OR va.npc_flag))
       AND NOT EXISTS (SELECT 1 FROM accounts va_acc WHERE va_acc.id=vouches.voucher_account AND va_acc.status='banned')`, [ch.account_id]);
  const vouched = await client.query('SELECT COUNT(*) n FROM vouches WHERE voucher_account=$1', [ch.account_id]);
  const inboundCount = Number(vouchedBy.rows[0]?.n || 0);
  const outboundCount = Number(vouched.rows[0]?.n || 0);
  return {
    vouchedBy: inboundCount, rank: vouchRankOf(inboundCount).name, cap: VOUCH.MAX_OUT,
    slotsLeft: Math.max(0, VOUCH.MAX_OUT - outboundCount),
    given: out.map((r: DomainValue) => ({ id: r.id, name: r.name, alive: r.alive, mutual: inSet.has(r.target_account) })),
    vouchers: inn.map((r: DomainValue) => ({ id: r.id, name: r.name, mutual: outSet.has(r.voucher_account) })),
    mutuals,
  };
}

export async function vouchCounts(client: PoolClientLike, charIds: DomainValue) {
  if (!charIds.length) return new Map();
  const counts = new Map<DomainValue, DomainValue>();
  for (const batch of sqlBatches([...new Set(charIds)])) {
    const rows = (await client.query(
      `SELECT c.id,
              SUM(CASE
                WHEN v.voucher_account IS NOT NULL
                  AND NOT COALESCE(va.agent_flag, false)
                  AND NOT COALESCE(va.npc_flag, false)
                  AND COALESCE(va_acc.status, 'active') <> 'banned'
                THEN 1 ELSE 0 END) n
         FROM characters c
         LEFT JOIN vouches v ON v.target_account=c.account_id
         LEFT JOIN account_persistent va ON va.account_id=v.voucher_account
         LEFT JOIN accounts va_acc ON va_acc.id=v.voucher_account
        WHERE c.id IN ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47,$48,$49,$50)
        GROUP BY c.id`, batch)).rows;
    for (const row of rows) counts.set(row.id, Number(row.n));
  }
  return counts;
}

export async function vouchLeaderboard(pool: DbPool, limit = 20) {
  const rows = (await pool.query(
    `SELECT c.id, c.name, c.account_id, COUNT(v.voucher_account) n
       FROM vouches v
       JOIN characters c ON c.account_id=v.target_account
       JOIN account_persistent a ON a.account_id=c.account_id
       LEFT JOIN accounts ta_acc ON ta_acc.id=c.account_id
       JOIN account_persistent va ON va.account_id=v.voucher_account
       LEFT JOIN accounts va_acc ON va_acc.id=v.voucher_account
      WHERE c.alive AND NOT c.is_npc
        AND NOT a.agent_flag AND NOT a.npc_flag
        AND COALESCE(ta_acc.status, 'active') <> 'banned'
        AND NOT va.agent_flag AND NOT va.npc_flag
        AND COALESCE(va_acc.status, 'active') <> 'banned'
      GROUP BY c.id, c.name, c.account_id`)).rows;
  return rows
    .map((r: DomainValue) => ({ id: r.id, name: r.name, vouches: Number(r.n) }))
    .sort((x: DomainValue, y: DomainValue) => y.vouches - x.vouches || x.name.localeCompare(y.name))
    .slice(0, limit)
    .map((r: DomainValue, i: DomainValue) => ({ rank: i + 1, id: r.id, name: r.name, vouches: r.vouches }));
}

export async function hasMutualVouch(client: Queryable, acctA: DomainValue, acctB: DomainValue): Promise<boolean> {
  if (!acctA || !acctB || acctA === acctB) return false;
  const rows = (await client.query(
    'SELECT voucher_account, target_account FROM vouches WHERE (voucher_account=$1 AND target_account=$2) OR (voucher_account=$2 AND target_account=$1)',
    [acctA, acctB],
  )).rows;
  const aToB = rows.some((r: DomainValue) => r.voucher_account === acctA && r.target_account === acctB);
  const bToA = rows.some((r: DomainValue) => r.voucher_account === acctB && r.target_account === acctA);
  return aToB && bToA;
}

export async function slashVouchOnDefault(client: PoolClientLike, lenderAcct: DomainValue, borrowerAcct: DomainValue): Promise<boolean> {
  if (!borrowerAcct) return false;
  if (!lenderAcct) {
    const res = await client.query('DELETE FROM vouches WHERE target_account=$1', [borrowerAcct]);
    return (res.rowCount || 0) > 0;
  }
  const res = await client.query(
    'DELETE FROM vouches WHERE (voucher_account=$1 AND target_account=$2) OR (voucher_account=$2 AND target_account=$1)',
    [lenderAcct, borrowerAcct],
  );
  return (res.rowCount || 0) > 0;
}
