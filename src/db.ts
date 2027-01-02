import type { DomainRow, DomainValue, Queryable } from './types.ts';
// Database layer: PostgreSQL via `pg` when DATABASE_URL is set, or embedded WASM PostgreSQL via PGlite otherwise.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ensureDeedBuildings } from './deedbuildings.ts';
import { migrateDeedBenefitStorage } from './deedbenefits.ts';
import { enforceDatabaseRls, verifyDatabaseRls } from './db-rls.ts';
import { takeAccountDailyClaim, takeAccountDailyClaims, takeBoundedAccountDailyClaim } from './accountdaily.ts';
import { normalizeClientIp, normalizeClientIpAuthority } from './client-ip.ts';
import { normalizeLegacyPaidSocialPostProof } from './socialproof.ts';
import { assertNever, type DatabaseEngine, type DbPool } from './types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = fs.readFileSync(path.join(here, '..', 'schema.sql'), 'utf8');
const SCHEMA_LOCK_KEY = 918273645;
const SQL_MIGRATIONS_LOCK_KEY = 918273646;

/**
 * R4-H9-007: Execute an optional/best-effort SQL callback inside a PostgreSQL SAVEPOINT so a
 * caught SQL error never leaves an enclosing transaction in 25P02 (aborted) state.
 * Safe both inside BEGIN blocks and on autocommit pools / minimal mock Queryables.
 */
export async function withSavepoint<T>(
  client: Queryable,
  name: string,
  fn: () => Promise<T>,
  fallback: T,
): Promise<T> {
  const safeName = name.replace(/[^a-zA-Z0-9_]/g, '_') || 'sp_opt';
  let sp = false;
  try {
    await client.query(`SAVEPOINT ${safeName}`);
    sp = true;
  } catch {
    /* autocommit pool or mock client without transaction savepoints */
  }
  try {
    const result = await fn();
    if (sp) await client.query(`RELEASE SAVEPOINT ${safeName}`);
    return result;
  } catch {
    if (sp) {
      try {
        await client.query(`ROLLBACK TO SAVEPOINT ${safeName}`);
        await client.query(`RELEASE SAVEPOINT ${safeName}`);
      } catch { /* enclosing transaction already aborted or closed */ }
    }
    return fallback;
  }
}

const newerVersion = (a: DomainValue, b: DomainValue) => {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
};

export async function stampSchema(q: Queryable) {
  const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
  const appVer = pkg.version || '0.0.0';
  const sha = createHash('sha256').update(SCHEMA).digest('hex').slice(0, 16);
  const prev = (await q.query('SELECT app_version FROM schema_meta WHERE id=1')).rows[0];
  if (prev && newerVersion(prev.app_version, appVer)) {
    console.warn(`[db] build v${appVer} is older than database v${prev.app_version} — additive-only rollback.`);
    return { appVer, sha, rolledBack: true };
  }
  const upd = await q.query('UPDATE schema_meta SET app_version=$1, schema_sha=$2, applied_at=now() WHERE id=1', [appVer, sha]);
  if (!upd.rowCount) await q.query('INSERT INTO schema_meta (id, app_version, schema_sha) VALUES (1,$1,$2)', [appVer, sha]);
  return { appVer, sha, rolledBack: false };
}

export function columnMigrations(schemaText: DomainValue) {
  const clean = schemaText.replace(/--[^\n]*/g, '');
  const out: DomainValue[] = [];
  const head = /CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let m: DomainValue;
  while ((m = head.exec(clean))) {
    const table = m[1];
    let depth = 1, body = '', i = head.lastIndex;
    for (; i < clean.length && depth > 0; i++) {
      const ch = clean[i];
      if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth === 0) break; }
      body += ch;
    }
    head.lastIndex = i;
    const pieces: DomainValue[] = [];
    let d = 0, cur = '';
    for (const ch of body) {
      if (ch === '(') { d++; cur += ch; }
      else if (ch === ')') { d--; cur += ch; }
      else if (ch === ',' && d === 0) { pieces.push(cur); cur = ''; }
      else cur += ch;
    }
    pieces.push(cur);
    for (const raw of pieces) {
      const line = raw.replace(/\s+/g, ' ').trim();
      if (!line || /^(PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|CONSTRAINT|EXCLUDE|LIKE)\b/i.test(line)) continue;
      const col = line.match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?\s+(.+)$/);
      if (!col) continue;
      const def = col[2]
        .replace(/\s+PRIMARY\s+KEY\b/i, '')
        .replace(/\s+UNIQUE\b/i, '')
        .replace(/\s+REFERENCES\s+[A-Za-z0-9_]+\s*(\([^)]*\))?/i, '')
        .replace(/\s+ON\s+(?:DELETE|UPDATE)\s+(?:NO\s+ACTION|RESTRICT|CASCADE|SET\s+NULL|SET\s+DEFAULT)\b/gi, '')
        .trim();
      if (def) out.push(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col[1]} ${def}`);
    }
  }
  return out;
}

export async function migrateColumns(pool: DbPool, schemaText = SCHEMA) {
  const stmts = columnMigrations(schemaText);
  let failed = 0;
  for (const s of stmts) {
    try { await pool.query(s); }
    catch (e: DomainValue) { failed++; console.error('[migrate] skipped:', s, '—', e?.message?.slice(0, 140)); }
  }
  return { total: stmts.length, failed };
}

const SOCIAL_RECEIPT_MIGRATION_ID = 'social-proof-receipts-2026-10-23';
const SOCIAL_RECEIPT_RETENTION_ID = 'social-proof-receipt-retention-2026-10-27';
const SOCIAL_RECEIPT_PROGRESS_ID = 'social-proof-receipt-retention-progress-2026-10-27';
const SOCIAL_RECEIPT_CURSOR_PREFIX = `${SOCIAL_RECEIPT_PROGRESS_ID}:cursor:`;
const SOCIAL_RECEIPT_EPOCH = '1970-01-01T00:00:00.000Z';
const SOCIAL_RECEIPT_MAX_BATCHES = 100;
const LEGACY_SOCIAL_RECEIPT_GUARD_SOURCE = `
      DECLARE proof_id TEXT; receipt_account TEXT; inserted_count INTEGER;
      BEGIN
        IF OLD.paid OR NOT NEW.paid THEN RETURN NEW; END IF;
        proof_id := substring(COALESCE(NEW.proof,'') FROM '(?i)status(?:es)?/([0-9]{8,25})');
        IF proof_id IS NULL AND btrim(COALESCE(NEW.proof,'')) ~ '^[0-9]{8,25}$' THEN
          proof_id := btrim(NEW.proof);
        END IF;
        proof_id := ltrim(proof_id, '0');
        IF proof_id IS NULL OR proof_id = '' THEN
          RAISE EXCEPTION 'Legacy social payout has no canonical proof id' USING ERRCODE='23514';
        END IF;
        receipt_account := 'social-proof:x:' || proof_id;
        IF current_setting('omerta.social_receipt_account',true) = receipt_account
            AND EXISTS (SELECT 1 FROM account_daily_claims
              WHERE account_id=receipt_account AND day=0 AND scope='social-proof' AND claim_id='used') THEN
          RETURN NEW;
        END IF;
        INSERT INTO account_daily_claims (account_id,day,scope,claim_id)
          VALUES (receipt_account,0,'social-proof','used')
          ON CONFLICT DO NOTHING;
        GET DIAGNOSTICS inserted_count = ROW_COUNT;
        IF inserted_count <> 1 THEN
          RAISE EXCEPTION 'Social proof was already rewarded'
            USING ERRCODE='23505', CONSTRAINT='account_daily_claims_pkey';
        END IF;
        RETURN NEW;
      END
      `;
const LEGACY_SOCIAL_RECEIPT_TRIGGER_DEFINITION =
  'CREATE TRIGGER social_claims_legacy_receipt_guard BEFORE UPDATE OF paid ON social_claims '
  + 'FOR EACH ROW EXECUTE FUNCTION omerta_legacy_social_receipt_guard()';

export async function verifyLegacySocialReceiptGuard(q: Queryable) {
  const guard = (await q.query(`SELECT t.tgenabled AS enabled, t.tgtype AS trigger_type,
          t.tgattr::text AS trigger_columns, p.proname AS function_name, p.prosrc AS function_source,
          pg_get_triggerdef(t.oid,true) AS trigger_definition, a.attnum AS paid_column
        FROM pg_trigger t
        JOIN pg_proc p ON p.oid=t.tgfoid
        JOIN pg_attribute a ON a.attrelid=t.tgrelid AND a.attname='paid' AND NOT a.attisdropped
       WHERE t.tgrelid='social_claims'::regclass
         AND t.tgname='social_claims_legacy_receipt_guard' AND NOT t.tgisinternal`)).rows;
  const row = guard[0];
  const valid = guard.length === 1 && row?.enabled === 'O' && Number(row?.trigger_type) === 19
    && String(row?.trigger_columns ?? '').trim() === String(row?.paid_column)
    && row?.function_name === 'omerta_legacy_social_receipt_guard'
    && row?.function_source === LEGACY_SOCIAL_RECEIPT_GUARD_SOURCE
    && row?.trigger_definition === LEGACY_SOCIAL_RECEIPT_TRIGGER_DEFINITION;
  if (!valid) {
    const error: DomainValue = new Error('Legacy social receipt database guard is missing or invalid');
    error.code = 'social_receipt_guard_invalid';
    throw error;
  }
  return Object.freeze({ enabled: true, triggerType: 19, column: 'paid', functionName: row.function_name });
}

export async function installLegacySocialReceiptGuard(q: Queryable, { compatibility = 'postgres' }: DomainValue = {}) {
  if (compatibility !== 'postgres') return { compatibility, installed: false };
  await q.query('BEGIN');
  try {
    await q.query(`CREATE OR REPLACE FUNCTION omerta_legacy_social_receipt_guard()
      RETURNS trigger LANGUAGE plpgsql AS $guard$${LEGACY_SOCIAL_RECEIPT_GUARD_SOURCE}$guard$`);
    await q.query('DROP TRIGGER IF EXISTS social_claims_legacy_receipt_guard ON social_claims');
    await q.query(`CREATE TRIGGER social_claims_legacy_receipt_guard
      BEFORE UPDATE OF paid ON social_claims FOR EACH ROW
      EXECUTE FUNCTION omerta_legacy_social_receipt_guard()`);
    await verifyLegacySocialReceiptGuard(q);
    await q.query('COMMIT');
    return { compatibility, installed: true };
  } catch (error: DomainValue) {
    await q.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function migrateEconomyDailyClaims(q: Queryable, today = Math.floor(Date.now() / 86400000)) {
  await q.query('BEGIN');
  try {
    const migrationId = 'account-daily-lineage-2026-10-21';
    const alreadyApplied = (await q.query('SELECT 1 FROM economy_migrations WHERE id=$1', [migrationId])).rowCount > 0;
    const from = new Date(today * 86400000), until = new Date((today + 1) * 86400000);
    const checkinFrom = new Date((today - 1) * 86400000);
    const checkins = alreadyApplied
      ? (await q.query(
          `SELECT t.at, c.account_id, c.checkin_day, c.streak
             FROM transactions t JOIN characters c ON c.id=t.character_id
            WHERE t.reason='checkin' AND t.currency='cash' AND t.amount>0 AND t.at >= $1 AND t.at < $2`,
          [checkinFrom, until])).rows
      : (await q.query(
          `SELECT t.at, c.account_id, c.checkin_day, c.streak
             FROM transactions t JOIN characters c ON c.id=t.character_id
            WHERE t.reason='checkin' AND t.currency='cash' AND t.amount>0`)).rows;

    const mirrors = alreadyApplied ? checkins : (await q.query('SELECT account_id, checkin_day, streak FROM characters WHERE checkin_day > 0')).rows;
    const newest = new Map<DomainValue, DomainValue>();
    for (const row of mirrors) {
      const prior = newest.get(row.account_id);
      const day = Number(row.checkin_day) || 0, streak = Number(row.streak) || 0;
      if (!prior || day > prior.day || (day === prior.day && streak > prior.streak)) newest.set(row.account_id, { day, streak });
    }
    for (const [accountId, state] of newest) {
      await q.query(
        `UPDATE account_persistent SET
           checkin_streak=CASE WHEN checkin_day<$2 THEN $3 WHEN checkin_day=$2 THEN GREATEST(checkin_streak,$3) ELSE checkin_streak END,
           checkin_day=GREATEST(checkin_day,$2)
         WHERE account_id=$1`, [accountId, state.day, state.streak]);
    }

    const checkinDays = new Map<DomainValue, DomainValue>();
    for (const row of checkins) {
      const day = Math.floor(new Date(row.at).getTime() / 86400000);
      if (!Number.isFinite(day)) continue;
      const days = checkinDays.get(row.account_id) || new Set();
      days.add(day); checkinDays.set(row.account_id, days);
    }
    for (const [accountId, days] of checkinDays) {
      for (const day of days) await takeAccountDailyClaim(q, accountId, day, 'checkin', 'claim');
      if (!alreadyApplied) await q.query('UPDATE account_persistent SET checkins_lifetime=$2 WHERE account_id=$1', [accountId, days.size]);
    }

    const paid = (await q.query(
      `SELECT t.id, t.reason, c.account_id FROM transactions t JOIN characters c ON c.id=t.character_id
        WHERE t.at >= $1 AND t.at < $2 AND t.amount>0 AND t.currency='cash'
          AND (t.reason LIKE 'daily:%' OR t.reason='corner:job' OR t.reason='hustle:payoff')
        ORDER BY t.at, t.id`, [from, until])).rows;
    const dailyExactByAccount = new Map<DomainValue, DomainValue>(), dailyDuplicates: DomainValue[] = [];
    for (const row of paid) {
      if (!row.reason.startsWith('daily:')) continue;
      const claimId = row.reason.slice('daily:'.length);
      if (claimId === 'all') continue;
      const exact = dailyExactByAccount.get(row.account_id) || new Map();
      if (exact.has(claimId)) dailyDuplicates.push(row);
      else exact.set(claimId, row);
      dailyExactByAccount.set(row.account_id, exact);
    }
    for (const [accountId, claims] of dailyExactByAccount)
      for (const claimId of claims.keys()) await takeBoundedAccountDailyClaim(q, accountId, today, 'daily', claimId, 3);
    for (const row of dailyDuplicates)
      await takeBoundedAccountDailyClaim(q, row.account_id, today, 'daily', `legacy:${row.id}`, 3);

    const cornerKinds = new Map<DomainValue, DomainValue>();
    const cornerEvents = (await q.query(
      `SELECT account_id, props FROM telemetry WHERE at >= $1 AND at < $2 AND event='corner' AND account_id IS NOT NULL`,
      [from, until])).rows;
    for (const row of cornerEvents) {
      let props: DomainValue;
      try { props = JSON.parse(row.props || '{}'); } catch { props = {}; }
      if (typeof props.kind !== 'string' || !props.kind) continue;
      const kinds = cornerKinds.get(row.account_id) || new Set();
      kinds.add(props.kind); cornerKinds.set(row.account_id, kinds);
    }
    const restoredCornerKinds = new Map<DomainValue, DomainValue>();
    for (const [accountId, kinds] of cornerKinds) {
      const restored = new Set<DomainValue>();
      for (const kind of kinds) {
        const inserted = await takeBoundedAccountDailyClaim(q, accountId, today, 'corner', kind, 5);
        const exists = inserted || (await q.query(
          `SELECT 1 FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='corner' AND claim_id=$3`,
          [accountId, today, kind])).rowCount > 0;
        if (exists) restored.add(kind);
      }
      restoredCornerKinds.set(accountId, restored);
    }
    for (const row of paid) {
      if (row.reason === 'corner:job') {
        const restored = restoredCornerKinds.get(row.account_id);
        if (restored?.size) restored.delete(restored.values().next().value);
        else await takeBoundedAccountDailyClaim(q, row.account_id, today, 'corner', `legacy:${row.id}`, 5);
      } else if (row.reason === 'hustle:payoff') {
        await takeAccountDailyClaim(q, row.account_id, today, 'hustle', 'payoff');
      }
    }
    const dailySlots = (await q.query(`SELECT account_id FROM account_daily_claims WHERE day=$1 AND scope='daily'`, [today])).rows;
    const dailyCounts = new Map<DomainValue, DomainValue>();
    for (const row of dailySlots) dailyCounts.set(row.account_id, Number(dailyCounts.get(row.account_id) || 0) + 1);
    for (const [accountId, count] of dailyCounts)
      if (count >= 3) await takeAccountDailyClaim(q, accountId, today, 'daily-envelope', 'all');
    const yardtales = (await q.query("SELECT account_id FROM activity_log WHERE day=$1 AND tag='yardtale' AND n>0", [today])).rows;
    for (const row of yardtales) await takeAccountDailyClaim(q, row.account_id, today, 'pen', 'talk');

    await q.query('INSERT INTO economy_migrations (id) VALUES ($1) ON CONFLICT DO NOTHING', [migrationId]);
    await q.query('COMMIT');
    return { applied: !alreadyApplied };
  } catch (error: DomainValue) {
    await q.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

const encodeSocialReceiptCursor = (state: DomainValue) => Buffer.from(JSON.stringify(state)).toString('base64url');
const decodeSocialReceiptCursor = (id: DomainValue) => {
  if (!id.startsWith(SOCIAL_RECEIPT_CURSOR_PREFIX)) throw new Error('Invalid social receipt cursor');
  let state: DomainValue;
  try { state = JSON.parse(Buffer.from(id.slice(SOCIAL_RECEIPT_CURSOR_PREFIX.length), 'base64url').toString()); }
  catch { throw new Error('Invalid social receipt cursor'); }
  if (!['full', 'catchup', 'tail'].includes(state?.mode) || !['claims', 'telemetry'].includes(state?.stage))
    throw new Error('Invalid social receipt cursor');
  return state;
};
const socialReceiptAccount = (proof: DomainValue) => {
  const normalized = normalizeLegacyPaidSocialPostProof(proof);
  return normalized ? `social-proof:${normalized.provider}:${normalized.id}` : null;
};

async function migrateSocialProofReceiptPage(q: Queryable, { batchSize, timestampText }: DomainValue) {
  await q.query('BEGIN');
  try {
    await q.query("INSERT INTO economy_migrations (id) VALUES ('social-pending-proof-bridge-2026-10-26') ON CONFLICT DO NOTHING");
    const migrationApplied = (await q.query('SELECT 1 FROM economy_migrations WHERE id=$1', [SOCIAL_RECEIPT_MIGRATION_ID])).rowCount > 0;
    const retentionApplied = (await q.query('SELECT 1 FROM economy_migrations WHERE id=$1', [SOCIAL_RECEIPT_RETENTION_ID])).rowCount > 0;
    const fullApplied = migrationApplied && retentionApplied;
    await q.query('INSERT INTO economy_migrations (id, applied_at) VALUES ($1,clock_timestamp()) ON CONFLICT DO NOTHING', [SOCIAL_RECEIPT_PROGRESS_ID]);
    const progress = (await q.query(
      `SELECT ${timestampText ? 'applied_at::text' : 'applied_at'} AS cutoff_at FROM economy_migrations WHERE id=$1 FOR UPDATE`,
      [SOCIAL_RECEIPT_PROGRESS_ID])).rows[0];
    const cursorRows = (await q.query('SELECT id FROM economy_migrations WHERE id LIKE $1 ORDER BY id FOR UPDATE', [`${SOCIAL_RECEIPT_CURSOR_PREFIX}%`])).rows;
    if (cursorRows.length > 1) throw new Error('Multiple social receipt migration cursors');
    let cursorId = cursorRows[0]?.id;
    let state = cursorId ? decodeSocialReceiptCursor(cursorId) : {
      mode: fullApplied ? 'tail' : 'full', stage: 'claims', postedAt: SOCIAL_RECEIPT_EPOCH, accountId: '', day: -2147483648, taskId: '',
    };
    if (!cursorId) {
      cursorId = `${SOCIAL_RECEIPT_CURSOR_PREFIX}${encodeSocialReceiptCursor(state)}`;
      await q.query('INSERT INTO economy_migrations (id) VALUES ($1)', [cursorId]);
    }
    const cutoff = timestampText ? progress.cutoff_at : new Date(progress.cutoff_at);
    let rows: DomainValue, proofs: DomainValue;
    if (state.stage === 'claims') {
      const cursorPostedAt = timestampText ? state.postedAt : new Date(state.postedAt);
      rows = (await q.query(
        `SELECT account_id, day, task_id, proof, ${timestampText ? 'posted_at::text' : 'posted_at'} AS cursor_posted_at
           FROM social_claims
          WHERE paid AND proof IS NOT NULL AND posted_at <= $1
            AND (posted_at > $2 OR (posted_at=$2 AND account_id > $3)
              OR (posted_at=$2 AND account_id=$3 AND day > $4)
              OR (posted_at=$2 AND account_id=$3 AND day=$4 AND task_id > $5))
          ORDER BY posted_at, account_id, day, task_id LIMIT $6`,
        [cutoff, cursorPostedAt, state.accountId, state.day, state.taskId, batchSize])).rows;
      proofs = rows.map((row: DomainValue) => row.proof);
    } else {
      const lower = state.mode !== 'full' ? (timestampText ? cutoff : new Date(cutoff.getTime() - 2 * 86400000)) : new Date(0);
      const cursorAt = timestampText ? state.at : new Date(state.at);
      rows = (await q.query(
        `SELECT id, props, ${timestampText ? 'at::text' : 'at'} AS cursor_at FROM telemetry
          WHERE event='social_task'
            AND at >= ${state.mode !== 'full' && timestampText ? "$1::timestamptz - interval '2 days'" : '$1'}
            AND at <= $2 AND (at > $3 OR (at=$3 AND id > $4))
          ORDER BY at, id LIMIT $5`,
        [lower, cutoff, cursorAt, state.id, batchSize])).rows;
      proofs = rows.map((row: DomainValue) => { try { return JSON.parse(row.props || '{}').proof; } catch { return null; } });
    }
    const receiptAccounts = proofs.map(socialReceiptAccount).filter(Boolean);
    const canonical = new Set(receiptAccounts).size;
    const inserted = await takeAccountDailyClaims(q, receiptAccounts, 0, 'social-proof', 'used');
    if (rows.length === batchSize) {
      const last = rows.at(-1);
      state = state.stage === 'claims'
        ? { ...state, postedAt: timestampText ? last.cursor_posted_at : new Date(last.cursor_posted_at).toISOString(), accountId: last.account_id, day: Number(last.day), taskId: last.task_id }
        : { ...state, at: timestampText ? last.cursor_at : new Date(last.cursor_at).toISOString(), id: last.id };
      const nextCursorId = `${SOCIAL_RECEIPT_CURSOR_PREFIX}${encodeSocialReceiptCursor(state)}`;
      await q.query('DELETE FROM economy_migrations WHERE id=$1', [cursorId]);
      await q.query('INSERT INTO economy_migrations (id) VALUES ($1)', [nextCursorId]);
      await q.query('COMMIT');
      return { complete: false, applied: false, scanned: rows.length, canonical, inserted };
    }
    if (state.stage === 'claims') {
      state = { mode: state.mode, stage: 'telemetry', at: SOCIAL_RECEIPT_EPOCH, id: '' };
      const nextCursorId = `${SOCIAL_RECEIPT_CURSOR_PREFIX}${encodeSocialReceiptCursor(state)}`;
      await q.query('DELETE FROM economy_migrations WHERE id=$1', [cursorId]);
      await q.query('INSERT INTO economy_migrations (id) VALUES ($1)', [nextCursorId]);
      await q.query('COMMIT');
      return { complete: false, applied: false, scanned: rows.length, canonical, inserted };
    }
    if (state.mode === 'full') {
      await q.query('UPDATE economy_migrations SET applied_at=clock_timestamp() WHERE id=$1', [SOCIAL_RECEIPT_PROGRESS_ID]);
      state = { mode: 'catchup', stage: 'claims', postedAt: SOCIAL_RECEIPT_EPOCH, accountId: '', day: -2147483648, taskId: '' };
      const nextCursorId = `${SOCIAL_RECEIPT_CURSOR_PREFIX}${encodeSocialReceiptCursor(state)}`;
      await q.query('DELETE FROM economy_migrations WHERE id=$1', [cursorId]);
      await q.query('INSERT INTO economy_migrations (id) VALUES ($1)', [nextCursorId]);
      await q.query('COMMIT');
      return { complete: false, applied: false, scanned: rows.length, canonical, inserted };
    }
    const applied = state.mode === 'catchup';
    if (applied) {
      await q.query('INSERT INTO economy_migrations (id) VALUES ($1) ON CONFLICT DO NOTHING', [SOCIAL_RECEIPT_MIGRATION_ID]);
      await q.query('INSERT INTO economy_migrations (id) VALUES ($1) ON CONFLICT DO NOTHING', [SOCIAL_RECEIPT_RETENTION_ID]);
    }
    await q.query('DELETE FROM economy_migrations WHERE id=$1', [cursorId]);
    await q.query('DELETE FROM economy_migrations WHERE id=$1', [SOCIAL_RECEIPT_PROGRESS_ID]);
    await q.query('COMMIT');
    return { complete: true, applied, scanned: rows.length, canonical, inserted };
  } catch (error: DomainValue) {
    await q.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function migrateSocialProofReceipts(q: Queryable, options: DomainValue = {}) {
  const wantedBatchSize = Number(options.batchSize ?? 1000);
  const wantedBatches = Number(options.maxBatches ?? SOCIAL_RECEIPT_MAX_BATCHES);
  const batchSize = Number.isSafeInteger(wantedBatchSize) && wantedBatchSize > 0 ? Math.min(wantedBatchSize, 1000) : 1000;
  const maxBatches = Number.isSafeInteger(wantedBatches) && wantedBatches > 0 ? Math.min(wantedBatches, SOCIAL_RECEIPT_MAX_BATCHES) : SOCIAL_RECEIPT_MAX_BATCHES;
  const timestampText = options.timestampText ?? true;
  const total = { applied: false, complete: false, batches: 0, scanned: 0, canonical: 0, inserted: 0 };
  while (!total.complete && total.batches < maxBatches) {
    const page = await migrateSocialProofReceiptPage(q, { batchSize, timestampText });
    total.applied ||= page.applied; total.complete = page.complete; total.batches++;
    total.scanned += page.scanned; total.canonical += page.canonical; total.inserted += page.inserted;
  }
  return total;
}

const CONCURRENT_INDEX_STMT_RE =
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))\s*\.\s*)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))\s+ON\b/i;

function quotePgIdent(ident: string) {
  return `"${ident.replace(/"/g, '""')}"`;
}

export async function runSqlMigrations(
  q: Queryable,
  {
    migrationsDir = path.join(here, '..', 'migrations'),
    concurrent = false,
    onDiscard,
  }: { migrationsDir?: string; concurrent?: boolean; onDiscard?: () => void } = {},
) {
  await q.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    checksum TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  if (!fs.existsSync(migrationsDir)) return { applied: [] as string[], skipped: 0 };
  const files = fs.readdirSync(migrationsDir)
    .filter((f) => /^\d+_[A-Za-z0-9_.-]+\.sql$/.test(f))
    .sort();
  const appliedRows = (await q.query<{ id: unknown; checksum: unknown }>('SELECT id, checksum FROM schema_migrations')).rows;
  const appliedMap = new Map<string, string>(appliedRows.map((r) => [String(r.id), String(r.checksum)]));
  const applied: string[] = [];
  let skipped = 0;
  const pending: Array<{ id: string; rawSql: string; checksum: string }> = [];
  for (const file of files) {
    const id = file.replace(/\.sql$/, '');
    const rawSql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const checksum = createHash('sha256').update(rawSql).digest('hex').slice(0, 16);
    if (appliedMap.has(id)) {
      const recorded = appliedMap.get(id);
      if (recorded && recorded !== checksum) {
        const lfChecksum = createHash('sha256').update(rawSql.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);
        if (recorded !== lfChecksum) {
          throw new Error(`Migration checksum mismatch for ${id}: expected ${recorded}, got ${checksum}`);
        }
      }
      skipped++;
      continue;
    }
    pending.push({ id, rawSql, checksum });
  }
  if (!pending.length) return { applied, skipped };

  const maybePool = q as Queryable & {
    connect?: () => Promise<Queryable & { release: (err?: boolean | Error) => void }>;
    end?: () => Promise<void>;
    release?: unknown;
  };
  const checkedOut = concurrent && typeof maybePool.release !== 'function'
    && typeof maybePool.connect === 'function' && typeof maybePool.end === 'function'
    ? await maybePool.connect()
    : null;
  const execClient: Queryable = checkedOut || q;
  let prevStatementTimeout: string | null = null;
  let prevLockTimeout: string | null = null;
  let statementTimeoutChanged = false;
  let lockTimeoutChanged = false;
  let discardClient = false;
  let primaryError: unknown = null;
  let restoreError: unknown = null;
  try {
    if (concurrent) {
      const cur = await execClient.query<{ st?: unknown; lt?: unknown }>(
        "SELECT current_setting('statement_timeout', true) AS st, current_setting('lock_timeout', true) AS lt",
      );
      const rawSt = cur.rows?.[0]?.st;
      if (typeof rawSt === 'string' && rawSt !== '' && rawSt !== '0') {
        prevStatementTimeout = rawSt;
        await execClient.query("SELECT set_config('statement_timeout', '0', false)");
        statementTimeoutChanged = true;
      }
      const rawLt = cur.rows?.[0]?.lt;
      if (typeof rawLt === 'string' && rawLt !== '' && rawLt !== '0') {
        prevLockTimeout = rawLt;
        await execClient.query("SELECT set_config('lock_timeout', '0', false)");
        lockTimeoutChanged = true;
      }
    }
    for (const { id, rawSql, checksum } of pending) {
      const stmts = rawSql
        .replace(/--[^\n]*/g, '')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const stmt of stmts) {
        const execSql = concurrent ? stmt : stmt.replace(/\bCREATE\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/gi, 'CREATE $1INDEX');
        const idxMatch = concurrent ? CONCURRENT_INDEX_STMT_RE.exec(execSql) : null;
        const schemaName = idxMatch ? (idxMatch[1] || idxMatch[2]?.toLowerCase() || null) : null;
        const idxName = idxMatch ? (idxMatch[3] || idxMatch[4]?.toLowerCase() || null) : null;
        if (idxName) {
          const invalidBefore = await execClient.query(
            `SELECT c.relname
               FROM pg_index i
               JOIN pg_class c ON c.oid = i.indexrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = COALESCE($2::text, current_schema())
                AND c.relname = $1
                AND NOT i.indisvalid`,
            [idxName, schemaName],
          );
          if (invalidBefore.rows.length > 0) {
            const target = schemaName ? `${quotePgIdent(schemaName)}.${quotePgIdent(idxName)}` : quotePgIdent(idxName);
            await execClient.query(`DROP INDEX CONCURRENTLY IF EXISTS ${target}`);
          }
        }
        await execClient.query(execSql);
        if (idxName) {
          const invalidAfter = await execClient.query(
            `SELECT c.relname
               FROM pg_index i
               JOIN pg_class c ON c.oid = i.indexrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = COALESCE($2::text, current_schema())
                AND c.relname = $1
                AND NOT i.indisvalid`,
            [idxName, schemaName],
          );
          if (invalidAfter.rows.length > 0) {
            throw new Error(`Migration ${id} left index ${idxName} invalid`);
          }
        }
      }
      await execClient.query(
        'INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
        [id, checksum],
      );
      applied.push(id);
    }
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    if (statementTimeoutChanged && prevStatementTimeout !== null) {
      await execClient.query("SELECT set_config('statement_timeout', $1, false)", [prevStatementTimeout]).catch((err) => {
        discardClient = true;
        if (!restoreError) restoreError = err;
      });
    }
    if (lockTimeoutChanged && prevLockTimeout !== null) {
      await execClient.query("SELECT set_config('lock_timeout', $1, false)", [prevLockTimeout]).catch((err) => {
        discardClient = true;
        if (!restoreError) restoreError = err;
      });
    }
    if (checkedOut) {
      checkedOut.release(discardClient || undefined);
    } else if (discardClient) {
      onDiscard?.();
    }
  }
  if (!checkedOut && discardClient && !onDiscard && !primaryError && restoreError) {
    throw restoreError;
  }
  return { applied, skipped };
}

// Serialize concurrent SQL migrations using non-blocking pg_try_advisory_lock polling
// AFTER releasing SCHEMA_LOCK_KEY. Sleeping in JS between polls guarantees waiting
// replicas never hold an active Postgres query/virtualxid that blocks
// CREATE INDEX CONCURRENTLY's WaitForLockersMultiple phase.
async function runConcurrentSqlMigrationsWithTryLock(pool: DbPool): Promise<{ applied: string[]; skipped: number }> {
  const deadline = Date.now() + 10 * 60 * 1000;
  for (;;) {
    const client = await pool.connect();
    let locked = false;
    let lockAcquireInFlight = false;
    let discard = false;
    try {
      lockAcquireInFlight = true;
      const res = await client.query<{ ok?: unknown }>('SELECT pg_try_advisory_lock($1) AS ok', [SQL_MIGRATIONS_LOCK_KEY]);
      lockAcquireInFlight = false;
      locked = Boolean(res.rows?.[0]?.ok);
      if (locked) {
        return await runSqlMigrations(client, {
          concurrent: true,
          onDiscard: () => { discard = true; },
        });
      }
    } finally {
      if (lockAcquireInFlight) discard = true;
      if (locked) {
        const unlocked = await client.query<{ ok?: unknown }>('SELECT pg_advisory_unlock($1) AS ok', [SQL_MIGRATIONS_LOCK_KEY])
          .then((r) => Boolean(r.rows?.[0]?.ok ?? true))
          .catch(() => false);
        if (!unlocked) discard = true;
      }
      client.release(discard || undefined);
    }
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for concurrent SQL migration lock');
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function migrateReferralOriginHolds(q: Queryable, { skipIfApplied = false }: { skipIfApplied?: boolean } = {}) {
  await q.query('BEGIN');
  try {
    const migrationId = 'referral-origin-hold-2026-10-23';
    const alreadyApplied = (await q.query('SELECT 1 FROM economy_migrations WHERE id=$1', [migrationId])).rowCount > 0;
    if (skipIfApplied && alreadyApplied) {
      await q.query('COMMIT');
      return { applied: false, normalized: 0, held: 0, skipped: true };
    }
    const accounts = (await q.query(
      `SELECT id, created_ip, last_ip FROM accounts
        WHERE created_ip LIKE '::ffff:%' OR last_ip LIKE '::ffff:%'
           OR created_ip LIKE '% %' OR last_ip LIKE '% %'
           OR created_ip ~ '[A-F]' OR last_ip ~ '[A-F]'`,
    )).rows;
    let normalized = 0;
    for (const row of accounts) {
      const createdIp = normalizeClientIp(row.created_ip), lastIp = normalizeClientIp(row.last_ip);
      const nextCreated = createdIp || row.created_ip, nextLast = lastIp || row.last_ip;
      if (nextCreated === row.created_ip && nextLast === row.last_ip) continue;
      await q.query('UPDATE accounts SET created_ip=$2, last_ip=$3 WHERE id=$1', [row.id, nextCreated, nextLast]);
      normalized++;
    }
    const edges = (await q.query(
      `SELECT recruit.account_id AS recruit_account, recruit.referral_same_ip_hold,
              recruit.agent_flag AS recruit_agent, recruit.npc_flag AS recruit_npc,
              recruiter.agent_flag AS recruiter_agent, recruiter.npc_flag AS recruiter_npc,
              recruit_account.created_ip AS recruit_ip, recruit_account.created_ip_authority AS recruit_ip_authority,
              recruiter_account.created_ip AS recruiter_ip, recruiter_account.created_ip_authority AS recruiter_ip_authority
         FROM account_persistent recruit
         JOIN account_persistent recruiter ON recruiter.account_id=recruit.referred_by
         JOIN accounts recruit_account ON recruit_account.id=recruit.account_id
         JOIN accounts recruiter_account ON recruiter_account.id=recruiter.account_id
        WHERE recruit.referred_by IS NOT NULL
          AND recruit.referral_same_ip_hold IS NULL`)).rows;
    let held = 0;
    for (const edge of edges) {
      if (edge.referral_same_ip_hold !== null && edge.referral_same_ip_hold !== undefined) continue;
      if (edge.recruit_agent || edge.recruiter_agent || edge.recruit_npc || edge.recruiter_npc) continue;
      if (!normalizeClientIpAuthority(edge.recruit_ip_authority) || !normalizeClientIpAuthority(edge.recruiter_ip_authority)) continue;
      const recruitIp = normalizeClientIp(edge.recruit_ip), recruiterIp = normalizeClientIp(edge.recruiter_ip);
      if (!recruitIp || recruitIp === '0.0.0.0' || recruitIp === '::' || recruitIp !== recruiterIp) continue;
      const update = await q.query(
        'UPDATE account_persistent SET referral_same_ip_hold=true WHERE account_id=$1 AND referral_same_ip_hold IS NULL',
        [edge.recruit_account]);
      held += update.rowCount;
    }
    await q.query('INSERT INTO economy_migrations (id) VALUES ($1) ON CONFLICT DO NOTHING', [migrationId]);
    await q.query('COMMIT');
    return { applied: !alreadyApplied, normalized, held };
  } catch (error: DomainValue) {
    await q.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function migrateCrewWageClocks(q: Queryable, now = new Date(), { skipIfApplied = false }: { skipIfApplied?: boolean } = {}) {
  await q.query('BEGIN');
  try {
    const migrationId = 'crew-wage-clock-backfill-2026-10-26';
    if (skipIfApplied) {
      const done = (await q.query('SELECT 1 FROM economy_migrations WHERE id=$1', [migrationId])).rowCount > 0;
      if (done) {
        await q.query('COMMIT');
        return { stamped: 0, skipped: true };
      }
    }
    const stamped = await q.query(
      'UPDATE characters SET crew_paid_at=$1, crew_sale_credit_ms=0 WHERE alive=true AND crew>0 AND crew_paid_at IS NULL',
      [now]);
    await q.query('INSERT INTO economy_migrations (id) VALUES ($1) ON CONFLICT DO NOTHING', [migrationId]);
    await q.query('COMMIT');
    return { stamped: stamped.rowCount };
  } catch (error: DomainValue) {
    await q.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function resetStartingLevels(q: Queryable) {
  await q.query('CREATE TABLE IF NOT EXISTS player_reset_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  await q.query('BEGIN');
  try {
    const applied = await q.query("SELECT id FROM player_reset_migrations WHERE id='starting-levels-2026-10-14'");
    if (!applied.rowCount) {
      await q.query('UPDATE characters SET respect=0 WHERE alive=true AND is_npc=false');
      await q.query("INSERT INTO player_reset_migrations (id) VALUES ('starting-levels-2026-10-14')");
    }
    await q.query('COMMIT');
  } catch (error: DomainValue) {
    await q.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function migrateSchemaUnderLock(
  boot: DomainValue,
  {
    schemaText = SCHEMA,
    compatibility = 'postgres',
    concurrentSqlMigrations = false,
    deferConcurrentSqlMigrations = false,
    onDiscard,
  }: DomainValue = {},
) {
  // Fast-path: when schema_meta already matches the exact app_version + schema_sha AND the legacy receipt
  // trigger + database-wide RLS catalog checks pass via pure read-only SELECTs, skip re-running 2,246
  // ALTER TABLEs and acquiring ACCESS EXCLUSIVE locks across all 347 tables on rolling restarts/deploys.
  let hadSchemaMeta = false;
  if (schemaText === SCHEMA && compatibility === 'postgres') {
    const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
    const expectedVer = pkg.version || '0.0.0';
    const expectedSha = createHash('sha256').update(SCHEMA).digest('hex').slice(0, 16);
    let existing: { app_version?: string; schema_sha?: string } | undefined;
    try {
      existing = (await boot.query('SELECT app_version, schema_sha FROM schema_meta WHERE id=1')).rows[0];
      hadSchemaMeta = Boolean(existing);
    } catch (err: unknown) {
      const code = (err as { code?: unknown } | null)?.code;
      // Only treat undefined_table (42P01) / undefined_column (42703) as a fresh/pre-stamp database.
      if (code !== '42P01' && code !== '42703') throw err;
    }
    if (existing && existing.schema_sha === expectedSha && !newerVersion(existing.app_version, expectedVer)) {
      const deferNow = Boolean(deferConcurrentSqlMigrations && concurrentSqlMigrations);
      const sqlMigrations = deferNow
        ? { applied: [], skipped: 0 }
        : await runSqlMigrations(boot, { concurrent: concurrentSqlMigrations, onDiscard });
      const guardOk = await verifyLegacySocialReceiptGuard(boot).then(() => true, () => false);
      const rls = guardOk ? await verifyDatabaseRls(boot, { compatibility }).catch(() => null) : null;
      if (guardOk && rls?.verified) {
        const stamp = existing.app_version === expectedVer
          ? { appVer: expectedVer, sha: expectedSha, rolledBack: false }
          : await stampSchema(boot);
        return {
          migration: { total: 0, failed: 0, skipped: true },
          sqlMigrations,
          deferredSqlMigrations: deferNow,
          socialReceiptMigration: { applied: false, complete: true, batches: 0, scanned: 0, canonical: 0, inserted: 0 },
          stamp,
          rls,
        };
      }
    }
  }
  await boot.query(schemaText);
  await installLegacySocialReceiptGuard(boot, { compatibility });
  const migration = await migrateColumns(boot, schemaText);
  if (migration.failed) {
    const error: DomainValue = new Error(`Schema migration incomplete: ${migration.failed} of ${migration.total} column statements failed; refusing startup and schema stamp`);
    error.code = 'schema_migration_incomplete';
    throw error;
  }
  // On a brand-new database (!hadSchemaMeta), tables were just created empty (0 rows), so
  // non-concurrent index creation is instantaneous and avoids WaitForLockersMultiple deadlocks
  // with other booters waiting on SCHEMA_LOCK_KEY. On populated upgrades (hadSchemaMeta),
  // defer CONCURRENTLY builds until after SCHEMA_LOCK_KEY is released when requested.
  const deferNow = Boolean(deferConcurrentSqlMigrations && concurrentSqlMigrations && hadSchemaMeta);
  const sqlMigrations = deferNow
    ? { applied: [], skipped: 0 }
    : await runSqlMigrations(boot, { concurrent: hadSchemaMeta ? concurrentSqlMigrations : false, onDiscard });
  await migrateEconomyDailyClaims(boot);
  const socialReceiptMigration = await migrateSocialProofReceipts(boot, { timestampText: true });
  if (!socialReceiptMigration.complete) {
    const error: DomainValue = new Error(`Social proof receipt migration paused after ${socialReceiptMigration.batches} bounded pages; restart to resume before serving traffic`);
    error.code = 'social_receipt_migration_pending';
    error.progress = socialReceiptMigration;
    throw error;
  }
  await migrateReferralOriginHolds(boot, { skipIfApplied: true });
  await migrateCrewWageClocks(boot, new Date(), { skipIfApplied: true });
  await resetStartingLevels(boot);
  await boot.query('BEGIN');
  try { await migrateDeedBenefitStorage(boot); await ensureDeedBuildings(boot); await boot.query('COMMIT'); }
  catch (error: DomainValue) { await boot.query('ROLLBACK').catch(() => {}); throw error; }
  const rls = await enforceDatabaseRls(boot, { compatibility });
  const stamp = await stampSchema(boot);
  return { migration, sqlMigrations, deferredSqlMigrations: deferNow, socialReceiptMigration, stamp, rls };
}

export async function createPglitePool(): Promise<DbPool> {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite({
    parsers: {
      20: (v: DomainValue) => String(v),
      17: (v: DomainValue) => Buffer.from(v.slice(2), 'hex'),
    },
  });

  let closed = false;
  let wireChain: Promise<DomainValue> = Promise.resolve();
  async function execRawUnlocked(sql: DomainValue, params?: DomainValue) {
    if (closed) return { rows: [], rowCount: 0 };
    if (params && params.length > 0) {
      const res = await db.query(sql, params);
      return { rows: res.rows, rowCount: res.affectedRows || res.rows.length };
    }
    if (sql.length > 4000) {
      const arr = await db.exec(sql);
      const last = arr[arr.length - 1] || { rows: [], affectedRows: 0 };
      return { rows: last.rows || [], rowCount: last.affectedRows || (last.rows ? last.rows.length : 0) };
    }
    try {
      const res = await db.query(sql);
      return { rows: res.rows, rowCount: res.affectedRows || res.rows.length };
    } catch (err: DomainValue) {
      if (err?.code === '42601') {
        const arr = await db.exec(sql);
        const last = arr[arr.length - 1] || { rows: [], affectedRows: 0 };
        return { rows: last.rows || [], rowCount: last.affectedRows || (last.rows ? last.rows.length : 0) };
      }
      throw err;
    }
  }
  function execRaw(sql: DomainValue, params?: DomainValue) {
    const next = wireChain.then(() => execRawUnlocked(sql, params), () => execRawUnlocked(sql, params));
    wireChain = next.then(() => undefined, () => undefined);
    return next;
  }

  let txOwner: DomainValue = null;
  const txWaiters: DomainValue[] = [];
  let oobWrites: DomainValue[] = [];
  let oobSpSeq = 0;

  async function waitForTxClear(caller: DomainValue) {
    while (txOwner !== null && txOwner !== caller) {
      await new Promise((resolve: DomainValue) => txWaiters.push(resolve));
    }
  }

  function releaseTx(caller: DomainValue) {
    if (txOwner === caller) {
      txOwner = null;
      oobWrites = [];
      const waiters = txWaiters.splice(0, txWaiters.length);
      for (const next of waiters) next();
    }
  }

  const isBegin = (sql: DomainValue) => /^\s*BEGIN\b/i.test(sql);
  const isRollback = (sql: DomainValue) => /^\s*ROLLBACK\b/i.test(sql) && !/^\s*ROLLBACK\s+TO\b/i.test(sql);
  const isEndTx = (sql: DomainValue) => /^\s*(?:COMMIT|ROLLBACK|END)\b/i.test(sql) && !/^\s*ROLLBACK\s+TO\b/i.test(sql);
  const isReadOnlySelect = (sql: DomainValue) => /^\s*(?:SELECT|WITH)\b/i.test(sql) && !/\b(?:FOR\s+UPDATE|FOR\s+NO\s+KEY\s+UPDATE|FOR\s+SHARE|INSERT|UPDATE|DELETE)\b/i.test(sql);

  return {
    isPglite: true,
    async query(sql: DomainValue, params: DomainValue) {
      const text = typeof sql === 'string' ? sql : sql.text;
      const values = typeof sql === 'string' ? params : sql.values;
      if (txOwner === null) return execRaw(text, values);
      const next = wireChain.then(async () => {
        if (txOwner === null) return execRawUnlocked(text, values);
        const sp = `pglite_oob_${++oobSpSeq}`;
        let saved = false;
        try {
          await execRawUnlocked(`SAVEPOINT ${sp}`);
          saved = true;
        } catch {
          // If SAVEPOINT cannot be created, fall through and execute directly.
        }
        try {
          const res = await execRawUnlocked(text, values);
          if (saved) await execRawUnlocked(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
          if (txOwner !== null && !isReadOnlySelect(text)) oobWrites.push([text, values]);
          return res;
        } catch (err: DomainValue) {
          if (saved) {
            await execRawUnlocked(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
            await execRawUnlocked(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
          }
          throw err;
        }
      });
      wireChain = next.then(() => undefined, () => undefined);
      return next;
    },
    async connect() {
      const token: DomainRow = {};
      let released = false;
      return {
        async query(sql: DomainValue, params: DomainValue) {
          const text = typeof sql === 'string' ? sql : sql.text;
          const values = typeof sql === 'string' ? params : sql.values;
          if (isBegin(text)) {
            await waitForTxClear(token);
            txOwner = token;
            oobWrites = [];
            try { return await execRaw(text, values); }
            catch (err: DomainValue) { releaseTx(token); throw err; }
          }
          await waitForTxClear(token);
          try {
            const pendingOob = isRollback(text) ? [...oobWrites] : null;
            const res = await execRaw(text, values);
            if (pendingOob) {
              for (const [q, v] of pendingOob) await execRaw(q, v).catch(() => {});
            }
            if (isEndTx(text)) releaseTx(token);
            return res;
          } catch (err: DomainValue) {
            if (isEndTx(text)) releaseTx(token);
            throw err;
          }
        },
        release() {
          if (released) return;
          released = true;
          if (txOwner === token) {
            const pendingOob = [...oobWrites];
            execRaw('ROLLBACK').catch(() => {})
              .then(async () => { for (const [q, v] of pendingOob) await execRaw(q, v).catch(() => {}); })
              .finally(() => releaseTx(token));
          }
        },
        on() { return this; },
        once() { return this; },
        removeListener() { return this; },
      };
    },
    async end() {
      if (closed) return;
      closed = true;
      await wireChain;
      await db.close();
    },
    on() { return this; },
  } as DbPool;
}

async function openDatabaseEngine(): Promise<DatabaseEngine> {
  if (process.env.DATABASE_URL) {
    const { Pool } = await import('pg');
    const statementTimeoutMs = Number(process.env.PG_STATEMENT_TIMEOUT_MS || 15000);
    const lockTimeoutMs = Number(process.env.PG_LOCK_TIMEOUT_MS || 8000);
    const timeouts = [
      `statement_timeout=${statementTimeoutMs}`,
      `lock_timeout=${lockTimeoutMs}`,
      `idle_in_transaction_session_timeout=${Number(process.env.PG_IDLE_TX_TIMEOUT_MS || 30000)}`,
    ].join(' -c ');
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.PG_POOL_MAX || 20),
      connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 10000),
      idleTimeoutMillis: Number(process.env.PG_IDLE_TIMEOUT_MS || 30000),
      options: `-c ${timeouts}`,
    });
    pool.on('error', (err: DomainValue) => {
      console.error('[db] idle client error (pool recovers on next checkout):', err.message);
    });
    const HANDLED = Symbol.for('omerta.clientErrorHandled');
    const rawConnect = pool.connect.bind(pool) as (...args: DomainValue[]) => DomainValue;
    pool.connect = ((...args: DomainValue[]) => {
      if (typeof args[0] === 'function') return rawConnect(...args);
      return rawConnect(...args).then((client: DomainValue) => {
        const tagged = client as Record<symbol, boolean> | undefined;
        if (client && tagged && !tagged[HANDLED]) {
          tagged[HANDLED] = true;
          client.on('error', (err: DomainValue) => {
            console.error('[db] in-flight client error (this request fails; the process survives):', err.message);
          });
        }
        return client;
      });
    }) as typeof pool.connect;
    return { kind: 'postgres', pool: pool as unknown as DbPool, statementTimeoutMs, lockTimeoutMs };
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('DATABASE_URL must be set in production — refusing to boot on an ephemeral PGlite database.');
  }
  return { kind: 'pglite', pool: await createPglitePool() };
}

export async function withPostgresBootSchemaLock<T>(
  pool: DbPool,
  {
    statementTimeoutMs,
    lockTimeoutMs,
    restoreTimeoutsBeforeWork = true,
  }: { statementTimeoutMs?: number; lockTimeoutMs?: number; restoreTimeoutsBeforeWork?: boolean },
  fn: (boot: Queryable, markDiscard: () => void) => Promise<T>,
): Promise<T> {
  const boot = await pool.connect();
  let schemaLocked = false;
  let lockAcquireInFlight = false;
  let timeoutsModified = false;
  let timeoutsRestored = false;
  let discardBoot = false;
  const markDiscard = () => { discardBoot = true; };
  try {
    await boot.query("SELECT set_config('statement_timeout','0',false),set_config('lock_timeout','0',false)");
    timeoutsModified = true;
    lockAcquireInFlight = true;
    await boot.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK_KEY]);
    lockAcquireInFlight = false;
    schemaLocked = true;
    if (restoreTimeoutsBeforeWork && statementTimeoutMs !== undefined && lockTimeoutMs !== undefined) {
      await boot.query(
        "SELECT set_config('statement_timeout',$1,false),set_config('lock_timeout',$2,false)",
        [`${statementTimeoutMs}ms`, `${lockTimeoutMs}ms`],
      );
      timeoutsRestored = true;
    }
    return await fn(boot, markDiscard);
  } finally {
    if (lockAcquireInFlight) discardBoot = true;
    if (timeoutsModified && !timeoutsRestored) {
      if (statementTimeoutMs !== undefined && lockTimeoutMs !== undefined) {
        await boot.query(
          "SELECT set_config('statement_timeout',$1,false),set_config('lock_timeout',$2,false)",
          [`${statementTimeoutMs}ms`, `${lockTimeoutMs}ms`],
        ).then(() => {
          timeoutsRestored = true;
        }).catch(() => {
          discardBoot = true;
        });
      } else {
        discardBoot = true;
      }
    }
    if (schemaLocked) {
      const unlocked = await boot.query<{ ok?: unknown }>('SELECT pg_advisory_unlock($1) AS ok', [SCHEMA_LOCK_KEY])
        .then((r) => Boolean(r.rows?.[0]?.ok ?? true))
        .catch(() => false);
      if (!unlocked) discardBoot = true;
    }
    if (timeoutsModified && !timeoutsRestored) discardBoot = true;
    boot.release(discardBoot || undefined);
  }
}

export async function runPreDeployMigrations() {
  const engine = await openDatabaseEngine();
  try {
    let res: Awaited<ReturnType<typeof migrateSchemaUnderLock>>;
    if (engine.kind === 'postgres') {
      res = await withPostgresBootSchemaLock(
        engine.pool,
        {
          statementTimeoutMs: engine.statementTimeoutMs,
          lockTimeoutMs: engine.lockTimeoutMs,
          restoreTimeoutsBeforeWork: false,
        },
        (boot, onDiscard) => migrateSchemaUnderLock(boot, {
          concurrentSqlMigrations: true,
          deferConcurrentSqlMigrations: true,
          onDiscard,
        }),
      );
    } else {
      const boot = await engine.pool.connect();
      try {
        res = await migrateSchemaUnderLock(boot, {
          concurrentSqlMigrations: false,
          deferConcurrentSqlMigrations: false,
        });
      } finally {
        boot.release();
      }
    }
    const sqlMigrations = res.deferredSqlMigrations
      ? await runConcurrentSqlMigrationsWithTryLock(engine.pool)
      : res.sqlMigrations;
    return {
      engine: engine.kind,
      columnMigrations: res.migration,
      sqlMigrations,
      stamp: res.stamp,
      rlsVerified: Boolean(res.rls?.verified),
    };
  } finally {
    await engine.pool.end();
  }
}

export async function makeDb(): Promise<DbPool> {
  const engine = await openDatabaseEngine();
  switch (engine.kind) {
    case 'postgres': {
      if (process.env.SKIP_BOOT_DDL === 'on') {
        await verifyDatabaseRls(engine.pool, { compatibility: 'postgres' });
        console.log('[db] Postgres ready (SKIP_BOOT_DDL=on — verified RLS read-only; schema managed via preDeploy db:migrate).');
        return engine.pool;
      }
      const res = await withPostgresBootSchemaLock(
        engine.pool,
        {
          statementTimeoutMs: engine.statementTimeoutMs,
          lockTimeoutMs: engine.lockTimeoutMs,
          restoreTimeoutsBeforeWork: true,
        },
        (boot, onDiscard) => migrateSchemaUnderLock(boot, {
          concurrentSqlMigrations: true,
          deferConcurrentSqlMigrations: true,
          onDiscard,
        }),
      );
      if (res.deferredSqlMigrations) {
        await runConcurrentSqlMigrationsWithTryLock(engine.pool);
      }
      const mig = res.migration;
      console.log(`[db] Postgres ready — column migration ran ${mig.total} ADD COLUMN IF NOT EXISTS statements${mig.failed ? ` (${mig.failed} skipped)` : ''}.`);
      return engine.pool;
    }
    case 'pglite': {
      const boot = await engine.pool.connect();
      try {
        await migrateSchemaUnderLock(boot, { concurrentSqlMigrations: false });
      } finally {
        boot.release();
      }
      console.log('[db] PGlite embedded PostgreSQL ready (set DATABASE_URL for external Postgres)');
      return engine.pool;
    }
    default:
      return assertNever(engine);
  }
}
