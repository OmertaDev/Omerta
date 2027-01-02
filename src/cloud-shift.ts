import type { DbPool, DomainValue, Queryable } from './types.ts';
// Bounded 24h renewable server Cloud Shifts for autonomous agents (~90s cadence vs. 3s external AI).
// Lets non-technical players launch an agent in one click on /play, close their phone/browser tab,
// and return to live progress — while preserving a 30x cadence edge for external MCP / custom AI bots.
import { assertNotBleeding, GameError, settleBleedIfDue } from './game.ts';
import { isHouseAgentAccount } from './rules.ts';
import { normalizeClientIp } from './client-ip.ts';
import { executeAutonomousTurnForAccount } from './house-agents.ts';

export const CLOUD_SHIFT_DURATION_HOURS = 24;
export const CLOUD_SHIFT_DURATION_MS = CLOUD_SHIFT_DURATION_HOURS * 60 * 60 * 1000;
const CLOUD_SHIFT_LOCK_KEY = 730192841;

const EXPIRE_STALE_SHIFTS_SQL = `
  UPDATE agent_cloud_shifts s
     SET enabled = false, updated_at = now()
   WHERE s.enabled
     AND (
       s.expires_at <= now()
       OR NOT EXISTS (
         SELECT 1
           FROM accounts a
           JOIN characters c ON c.account_id = a.id AND c.alive
          WHERE a.id = s.account_id AND a.status <> 'banned'
       )
     )
`;

export function cloudShiftCadenceMs(): number {
  const raw = Number(process.env.AGENT_CLOUD_SHIFT_INTERVAL_MS || 90_000);
  return Math.max(10_000, Number.isFinite(raw) ? Math.floor(raw) : 90_000);
}

export function cloudShiftMaxPerIp(): number {
  const raw = Number(process.env.AGENT_CLOUD_SHIFT_MAX_PER_IP || 3);
  return Math.max(1, Number.isFinite(raw) ? Math.floor(raw) : 3);
}

export function cloudShiftMaxGlobal(): number {
  const raw = Number(process.env.AGENT_CLOUD_SHIFT_MAX_GLOBAL || 250);
  return Math.max(1, Number.isFinite(raw) ? Math.floor(raw) : 250);
}

function formatShiftRow(row: DomainValue, { hasLivingCharacter = true, nowMs = Date.now() } = {}) {
  const cadenceSeconds = Math.round(cloudShiftCadenceMs() / 1000);
  const expiresMs = row?.expires_at ? new Date(row.expires_at).getTime() : 0;
  const remainingSeconds = row?.enabled && expiresMs > nowMs
    ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1000))
    : 0;
  const active = Boolean(row?.enabled && remainingSeconds > 0 && hasLivingCharacter);
  return {
    supported: true,
    active,
    enabled: Boolean(row?.enabled),
    expired: Boolean(row?.enabled && expiresMs > 0 && expiresMs <= nowMs),
    expiresAt: row?.expires_at ? new Date(row.expires_at).toISOString() : null,
    remainingSeconds,
    cadenceSeconds,
    ticksExecuted: Number(row?.ticks_executed || 0),
    lastTickAt: row?.last_tick_at ? new Date(row.last_tick_at).toISOString() : null,
    lastActionId: row?.last_action_id || null,
    lastActionKind: row?.last_action_kind || null,
    lastSummary: row?.last_summary || null,
    durationHours: CLOUD_SHIFT_DURATION_HOURS,
    limits: {
      maxPerIp: cloudShiftMaxPerIp(),
      maxGlobal: cloudShiftMaxGlobal(),
    },
  };
}

export async function cloudShiftStatus(db: Queryable, accountId: string) {
  const [shiftRes, charRes] = await Promise.all([
    db.query('SELECT * FROM agent_cloud_shifts WHERE account_id=$1', [accountId]),
    db.query('SELECT 1 FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId]),
  ]);
  return formatShiftRow(shiftRes.rows[0] || null, {
    hasLivingCharacter: charRes.rows.length > 0,
  });
}

export async function startCloudShift(
  pool: DbPool,
  accountId: string,
  { ip = null }: { ip?: string | null } = {},
) {
  await settleBleedIfDue(pool, accountId);
  const normIp = normalizeClientIp(ip);
  const maxPerIp = cloudShiftMaxPerIp();
  const maxGlobal = cloudShiftMaxGlobal();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [CLOUD_SHIFT_LOCK_KEY]);
    const acct = (await client.query(
      `SELECT a.status, a.auth_provider, a.auth_subject,
              COALESCE(ap.agent_flag, false) AS agent_flag,
              COALESCE(ap.npc_flag, false) AS npc_flag
         FROM accounts a
         LEFT JOIN account_persistent ap ON ap.account_id = a.id
        WHERE a.id = $1`,
      [accountId],
    )).rows[0];
    if (!acct || acct.status === 'banned') {
      throw new GameError('banned', 'This account cannot run a Cloud Shift.');
    }
    if (!acct.agent_flag || acct.npc_flag || isHouseAgentAccount(acct)) {
      throw new GameError('agent_only', 'Cloud Shift is available for autonomous agent accounts only.');
    }
    const living = (await client.query(
      'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [accountId],
    )).rows[0];
    if (!living) {
      throw new GameError('no_character', 'Create a living character before starting a Cloud Shift.');
    }
    await assertNotBleeding(client, living.id);

    // Expire stale, dead-character, or banned-account shifts first so freed slots are immediately reusable.
    await client.query(EXPIRE_STALE_SHIFTS_SQL);

    const existing = (await client.query(
      'SELECT * FROM agent_cloud_shifts WHERE account_id=$1 FOR UPDATE',
      [accountId],
    )).rows[0];
    const alreadyActive = Boolean(existing?.enabled && existing?.expires_at && new Date(existing.expires_at).getTime() > Date.now());

    if (!alreadyActive) {
      const globalActive = Number((await client.query(
        `SELECT COUNT(*)::int AS n
           FROM agent_cloud_shifts s
           JOIN accounts a ON a.id = s.account_id AND a.status <> 'banned'
          WHERE s.enabled AND s.expires_at > now() AND s.account_id <> $1
            AND EXISTS (SELECT 1 FROM characters c WHERE c.account_id = s.account_id AND c.alive)`,
        [accountId],
      )).rows[0]?.n || 0);
      if (globalActive >= maxGlobal) {
        throw new GameError(
          'cloud_shift_capacity',
          'All server Cloud Shift slots are full right now. Keep the browser tab open or connect Claude, Cursor, or terminal autopilot for 3-second turns.',
        );
      }
    }
    if (normIp && (!alreadyActive || String(existing?.started_ip || '') !== normIp)) {
      const ipActive = Number((await client.query(
        `SELECT COUNT(*)::int AS n
           FROM agent_cloud_shifts s
           JOIN accounts a ON a.id = s.account_id AND a.status <> 'banned'
          WHERE s.enabled AND s.expires_at > now() AND s.started_ip = $1 AND s.account_id <> $2
            AND EXISTS (SELECT 1 FROM characters c WHERE c.account_id = s.account_id AND c.alive)`,
        [normIp, accountId],
      )).rows[0]?.n || 0);
      if (ipActive >= maxPerIp) {
        throw new GameError(
          'cloud_shift_ip_limit',
          `Up to ${maxPerIp} active Cloud Shifts can run from the same network at once. Pause an older shift or run unlimited turns locally with npx -y omerta-mcp --autopilot --forever.`,
        );
      }
    }

    const expiresAt = new Date(Date.now() + CLOUD_SHIFT_DURATION_MS);
    const saved = (await client.query(
      `INSERT INTO agent_cloud_shifts (account_id, enabled, expires_at, started_ip, updated_at)
       VALUES ($1, true, $2, $3, now())
       ON CONFLICT (account_id) DO UPDATE SET
         enabled = true,
         expires_at = EXCLUDED.expires_at,
         started_ip = COALESCE(EXCLUDED.started_ip, agent_cloud_shifts.started_ip),
         updated_at = now()
       RETURNING *`,
      [accountId, expiresAt, normIp],
    )).rows[0];
    await client.query('COMMIT');
    return { ok: true, ...formatShiftRow(saved, { hasLivingCharacter: true }) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function stopCloudShift(pool: DbPool, accountId: string) {
  const updated = (await pool.query(
    `UPDATE agent_cloud_shifts
        SET enabled = false, updated_at = now()
      WHERE account_id = $1
      RETURNING *`,
    [accountId],
  )).rows[0] || null;
  const charRes = await pool.query('SELECT 1 FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId]);
  return {
    ok: true,
    ...formatShiftRow(updated, { hasLivingCharacter: charRes.rows.length > 0 }),
  };
}

export async function runCloudShiftAgents(
  pool: DbPool,
  { maxAgents = 12, force = false }: { maxAgents?: number; force?: boolean } = {},
) {
  if (!force && (process.env.CLOUD_SHIFT_OFF || 'off') === 'on') {
    return { checked: 0, acted: 0, expired: 0, actions: {} as Record<string, number> };
  }
  const expRes = await pool.query(EXPIRE_STALE_SHIFTS_SQL);
  const expired = Number(expRes.rowCount || 0);
  const limit = Math.max(1, Math.min(50, Math.floor(Number(maxAgents) || 12)));
  const cutoff = force ? new Date(Date.now() + 86_400_000) : new Date(Date.now() - cloudShiftCadenceMs());

  const rows = (await pool.query(
    `SELECT s.account_id
       FROM agent_cloud_shifts s
       JOIN accounts a ON a.id = s.account_id AND a.status <> 'banned'
       JOIN account_persistent ap ON ap.account_id = s.account_id AND ap.agent_flag AND NOT ap.npc_flag
       JOIN characters c ON c.account_id = s.account_id AND c.alive
      WHERE s.enabled
        AND s.expires_at > now()
        AND NOT (a.auth_provider = 'agent' AND a.auth_subject LIKE 'house_agent:%')
        AND (s.last_tick_at IS NULL OR s.last_tick_at <= $1)
        AND NOT EXISTS (
          SELECT 1 FROM poker_ring_seats ps WHERE ps.character_id = c.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM bleed_outs b WHERE b.victim_id = c.id AND b.status = 'bleeding'
        )
      ORDER BY s.last_tick_at ASC NULLS FIRST, s.account_id ASC
      LIMIT $2`,
    [cutoff, limit],
  )).rows;

  const actions: Record<string, number> = {};
  let acted = 0;
  for (const row of rows) {
    const accountId = String(row.account_id);
    try {
      const stillActive = (await pool.query(
        `SELECT 1 FROM agent_cloud_shifts s
           JOIN accounts a ON a.id = s.account_id
          WHERE s.account_id = $1 AND s.enabled AND s.expires_at > now() AND a.status <> 'banned'`,
        [accountId],
      )).rows.length > 0;
      if (!stillActive) continue;
      const ran = await executeAutonomousTurnForAccount(pool, accountId, { allowWarrants: false });
      if (ran.acted && ran.actionKind) {
        acted += 1;
        actions[ran.actionKind] = (actions[ran.actionKind] || 0) + 1;
        await pool.query(
          `UPDATE agent_cloud_shifts
              SET last_tick_at = now(),
                  last_action_id = $2,
                  last_action_kind = $3,
                  last_summary = $4,
                  ticks_executed = ticks_executed + 1,
                  updated_at = now()
            WHERE account_id = $1 AND enabled`,
          [accountId, ran.actionId || null, ran.actionKind, ran.summary || null],
        );
      } else {
        await pool.query(
          'UPDATE agent_cloud_shifts SET last_tick_at = now(), updated_at = now() WHERE account_id = $1 AND enabled',
          [accountId],
        );
      }
    } catch {
      await pool.query(
        'UPDATE agent_cloud_shifts SET last_tick_at = now(), updated_at = now() WHERE account_id = $1 AND enabled',
        [accountId],
      ).catch(() => {});
    }
  }
  return { checked: rows.length, acted, expired, actions };
}
