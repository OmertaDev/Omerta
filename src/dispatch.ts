import type { ActionContext, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE DISPATCH — the opt-in "while you were gone" email digest.
import crypto from 'node:crypto';
import { GameError } from './game.ts';
import { sendDailyCashReminders } from './dailyreminder.ts';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX_LEN = 254;
const CONFIRM_TOKEN_TTL_S = 7 * 86400;
const UNSUB_TOKEN_TTL_S = 30 * 86400;
const day = 24 * 3600 * 1000;

export function digestConfigured() { return !!process.env.EMAIL_API_KEY && !!process.env.LEGAL_POSTAL_ADDRESS?.trim(); }
const cfg = {
  lapseDays: () => Number(process.env.DIGEST_LAPSE_DAYS ?? 1.5),
  cooldownDays: () => Number(process.env.DIGEST_COOLDOWN_DAYS ?? 5),
  maxLapseDays: () => Number(process.env.DIGEST_MAX_LAPSE_DAYS ?? 30),
  from: () => process.env.EMAIL_FROM || 'OMERTA <noreply@omerta.fun>',
  apiUrl: () => process.env.EMAIL_API_URL || 'https://api.resend.com/emails',
  base: () => {
    const raw = (process.env.SOCIAL_GAME_URL || process.env.PUBLIC_URL || 'https://www.omerta.fun').replace(/\/$/, '');
    return raw === 'https://omerta.fun' ? 'https://www.omerta.fun' : raw;
  },
};

function signDigestMac(payload: string): string {
  const secret = process.env.JWT_SECRET || 'dev-secret';
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url').slice(0, 24);
}

export function unsubToken(accountId: DomainValue, opts: { tokenVersion?: number; expSec?: number } = {}) {
  const tv = Number.isInteger(opts.tokenVersion) ? Number(opts.tokenVersion) : 0;
  const expSec = Number.isFinite(opts.expSec) ? Math.floor(Number(opts.expSec)) : Math.floor(Date.now() / 1000) + UNSUB_TOKEN_TTL_S;
  const mac = signDigestMac(`digest-unsub-v2:${accountId}:${expSec}:${tv}`);
  return `${expSec}.${tv}.${mac}`;
}
export function verifyUnsub(
  accountId: DomainValue,
  token: DomainValue,
  opts: { tokenVersion?: number | null; nowMs?: number } = {},
) {
  const raw = String(token || '');
  const parts = raw.split('.');
  if (parts.length !== 3) return false;
  const expSec = Number(parts[0]);
  const tv = Number(parts[1]);
  const sig = parts[2];
  if (!Number.isSafeInteger(expSec) || !Number.isSafeInteger(tv) || !sig) return false;
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  if (expSec <= nowSec) return false;
  if (opts.tokenVersion !== undefined && opts.tokenVersion !== null && tv !== Number(opts.tokenVersion)) return false;
  const want = signDigestMac(`digest-unsub-v2:${accountId}:${expSec}:${tv}`);
  try { return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig)); }
  catch { return false; }
}

// ── THE CONFIRMATION TOKEN — expiring, token_version-bound HMAC over (account, ADDRESS, exp, tv)
export function confirmToken(
  accountId: DomainValue,
  email: DomainValue,
  opts: { tokenVersion?: number; expSec?: number } = {},
) {
  const addr = String(email).trim().toLowerCase();
  const tv = Number.isInteger(opts.tokenVersion) ? Number(opts.tokenVersion) : 0;
  const expSec = Number.isFinite(opts.expSec) ? Math.floor(Number(opts.expSec)) : Math.floor(Date.now() / 1000) + CONFIRM_TOKEN_TTL_S;
  const mac = signDigestMac(`digest-confirm-v2:${accountId}:${addr}:${expSec}:${tv}`);
  return `${expSec}.${tv}.${mac}`;
}
export function verifyConfirm(
  accountId: DomainValue,
  email: DomainValue,
  token: DomainValue,
  opts: { tokenVersion?: number | null; nowMs?: number } = {},
) {
  const addr = String(email || '').trim().toLowerCase();
  const raw = String(token || '');
  const parts = raw.split('.');
  if (parts.length !== 3) return false;
  const expSec = Number(parts[0]);
  const tv = Number(parts[1]);
  const sig = parts[2];
  if (!Number.isSafeInteger(expSec) || !Number.isSafeInteger(tv) || !sig) return false;
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  if (expSec <= nowSec) return false;
  if (opts.tokenVersion !== undefined && opts.tokenVersion !== null && tv !== Number(opts.tokenVersion)) return false;
  const want = signDigestMac(`digest-confirm-v2:${accountId}:${addr}:${expSec}:${tv}`);
  try { return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig)); }
  catch { return false; }
}

// ── SET / READ preferences (the player's own account, via withCharacter's account row) ──
const CONFIRM_COOLDOWN_MS = 24 * 3600 * 1000;

export async function setDigestPrefs(pool: DbPool, accountId: DomainValue, { email, optin }: DomainValue) {
  const on = !!optin;
  let addr = email == null ? undefined : String(email).trim().toLowerCase();
  if (addr !== undefined && addr !== '' && (addr.length > EMAIL_MAX_LEN || !EMAIL_RE.test(addr))) {
    throw new GameError('bad_email', "That doesn't look like an email address.");
  }
  const cur = (await pool.query(
    'SELECT email, email_verified FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] || {};
  if (on && (addr === '' || (addr === undefined && !cur.email))) {
    throw new GameError('no_email', 'Add an email address to turn on the digest.');
  }
  const targetEmail = addr !== undefined ? addr : String(cur.email || '').trim().toLowerCase();
  const curEmailNorm = String(cur.email || '').trim().toLowerCase();
  if (on && targetEmail !== '' && (!cur.email_verified || targetEmail !== curEmailNorm)) {
    const taken = (await pool.query(
      `SELECT 1 FROM account_persistent WHERE lower(email)=$1 AND email_verified AND account_id <> $2
       UNION ALL
       SELECT 1 FROM accounts WHERE auth_provider='email' AND lower(auth_subject)=$1 AND id <> $2
       LIMIT 1`,
      [targetEmail, accountId])).rowCount;
    if (taken) throw new GameError('email_taken', 'That address is already confirmed on another account.');
  }
  if (addr !== undefined) {
    const same = addr !== '' && addr === cur.email;
    await pool.query('UPDATE account_persistent SET email=$2, digest_optin=$3, email_verified=$4 WHERE account_id=$1',
      [accountId, addr === '' ? null : addr, on && addr !== '', same ? !!cur.email_verified : false]);
  } else {
    await pool.query('UPDATE account_persistent SET digest_optin=$2 WHERE account_id=$1', [accountId, on]);
  }
  const after = await getDigestPrefs(pool, accountId);
  if (after.optin && after.email && !after.verified) await sendConfirmation(pool, accountId, after.email);
  return getDigestPrefs(pool, accountId);
}
export async function getDigestPrefs(pool: DbPool, accountId: DomainValue) {
  const r = (await pool.query(
    'SELECT email, digest_optin, email_verified FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] || {};
  return { available: digestConfigured(), email: r.email || null, optin: !!r.digest_optin, verified: !!r.email_verified };
}

export async function sendConfirmation(pool: DbPool, accountId: DomainValue, email: DomainValue) {
  if (!digestConfigured()) return false;
  const addr = String(email).trim().toLowerCase();
  if (!addr || addr.length > EMAIL_MAX_LEN || !EMAIL_RE.test(addr)) return false;
  const acctRow = (await pool.query('SELECT token_version FROM accounts WHERE id=$1', [accountId])).rows[0];
  const tokenVersion = Number(acctRow?.token_version ?? 0);
  const cutoff = new Date(Date.now() - CONFIRM_COOLDOWN_MS);
  const upd = await pool.query('UPDATE email_confirm_sent SET at=now() WHERE email=$1 AND at < $2', [addr, cutoff]);
  if (!upd.rowCount) {
    try { await pool.query('INSERT INTO email_confirm_sent (email) VALUES ($1)', [addr]); }
    catch { return false; }   // a row exists and is inside the cooldown — already asked, recently
  }
  const base = cfg.base();
  const link = `${base}/v1/digest/confirm?a=${encodeURIComponent(accountId)}&e=${encodeURIComponent(addr)}&t=${confirmToken(accountId, addr, { tokenVersion })}`;
  const subject = 'Confirm your OMERTÀ digest';
  const html = `<!doctype html><html><body style="margin:0;background:#0c0b0d;color:#e9e3d6;font-family:Georgia,serif">
    <div style="max-width:520px;margin:0 auto;padding:32px 24px">
      <div style="font-family:monospace;font-size:11px;letter-spacing:.3em;text-transform:uppercase;color:#a89e90">OMERTÀ</div>
      <h1 style="font-size:26px;margin:10px 0 8px">Confirm this address</h1>
      <p style="color:#a89e90">Somebody asked us to send the OMERTÀ digest here. If that was you, confirm below.
        If it wasn't, ignore this — nothing is sent until you do, and you won't hear from us again.</p>
      <div style="margin:24px 0">
        <a href="${link}" style="display:inline-block;background:#b02a30;color:#fff;text-decoration:none;padding:12px 22px;border-radius:3px;font-family:monospace;letter-spacing:.1em;text-transform:uppercase;font-size:13px">Confirm →</a>
      </div>
      <p style="font-family:monospace;font-size:11px;color:#6f675d">You are not subscribed until you click.</p>
    </div></body></html>`;
  const text = `Somebody asked us to send the OMERTÀ digest to this address.\n\nIf that was you, confirm: ${link}\n\nIf it wasn't, ignore this — nothing is sent until you do, and you won't hear from us again.`;
  let sent = false;
  try { sent = !!(await sender(addr, subject, html, text)); } catch { sent = false; }
  if (!sent) {
    await pool.query('DELETE FROM email_confirm_sent WHERE email=$1', [addr]).catch(() => {});
  }
  return sent;
}

export const EMAIL_CONFIRM_LOCK_CLASS = 0x4543; // 'EC'

export function emailConfirmLockKey(email: string): number {
  const addr = String(email || '').trim().toLowerCase();
  return crypto.createHash('sha256').update(addr).digest().readInt32BE(0);
}

const emailOwnershipLocks = new Map<string, Promise<unknown>>();
export async function withEmailOwnershipLock<T>(email: string, operation: () => Promise<T>): Promise<T> {
  const addr = String(email || '').trim().toLowerCase();
  const previous = emailOwnershipLocks.get(addr) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  emailOwnershipLocks.set(addr, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (emailOwnershipLocks.get(addr) === current) emailOwnershipLocks.delete(addr);
  }
}

export async function confirmEmail(pool: DbPool, accountId: DomainValue, email: DomainValue, token: DomainValue) {
  const addr = String(email || '').trim().toLowerCase();
  if (!accountId || !addr || addr.length > EMAIL_MAX_LEN) return { ok: false };
  const acctRow = (await pool.query('SELECT token_version, status FROM accounts WHERE id=$1', [accountId])).rows[0];
  if (!acctRow || acctRow.status === 'banned') return { ok: false };
  if (!verifyConfirm(accountId, addr, token, { tokenVersion: Number(acctRow.token_version ?? 0) })) return { ok: false };
  return withEmailOwnershipLock(addr, async () => {
    if (typeof pool.connect !== 'function') {
      const taken = (await pool.query(
        `SELECT 1 FROM account_persistent WHERE lower(email)=$1 AND email_verified AND account_id <> $2
         UNION ALL
         SELECT 1 FROM accounts WHERE auth_provider='email' AND lower(auth_subject)=$1 AND id <> $2
         LIMIT 1`,
        [addr, accountId])).rowCount;
      if (taken) return { ok: false };
      try {
        const upd = await pool.query(
          'UPDATE account_persistent SET email_verified=true WHERE account_id=$1 AND lower(email)=$2', [accountId, addr]);
        return { ok: !!upd.rowCount };
      } catch (e: DomainValue) {
        if (e?.code === '23505') return { ok: false };
        throw e;
      }
    }
    const lockKey = emailConfirmLockKey(addr);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (process.env.DATABASE_URL) {
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [EMAIL_CONFIRM_LOCK_CLASS, lockKey]);
      }
      const taken = (await client.query(
        `SELECT 1 FROM account_persistent WHERE lower(email)=$1 AND email_verified AND account_id <> $2
         UNION ALL
         SELECT 1 FROM accounts WHERE auth_provider='email' AND lower(auth_subject)=$1 AND id <> $2
         LIMIT 1`,
        [addr, accountId])).rowCount;
      if (taken) {
        await client.query('ROLLBACK');
        return { ok: false };
      }
      const upd = await client.query(
        'UPDATE account_persistent SET email_verified=true WHERE account_id=$1 AND lower(email)=$2', [accountId, addr]);
      await client.query('COMMIT');
      return { ok: !!upd.rowCount };
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      if (e?.code === '23505') return { ok: false };
      throw e;
    } finally {
      client.release();
    }
  });
}

// ── the unsubscribe landing (public, keyless — the link in every email) ──
export async function unsubscribe(pool: DbPool, accountId: DomainValue, token: DomainValue) {
  if (!accountId) return { ok: false };
  const acctRow = (await pool.query('SELECT token_version FROM accounts WHERE id=$1', [accountId])).rows[0];
  if (!acctRow) return { ok: false };
  if (!verifyUnsub(accountId, token, { tokenVersion: Number(acctRow.token_version ?? 0) })) return { ok: false };
  await pool.query('UPDATE account_persistent SET digest_optin=false WHERE account_id=$1', [accountId]);
  return { ok: true };
}

async function digestFor(client: Queryable, charId: DomainValue, since: DomainValue) {
  const headlines = (await client.query(
    `SELECT type, COUNT(*) n FROM notifications WHERE character_id=$1 AND created_at > $2 AND type <> 'daily_cash_reminder'
      GROUP BY type ORDER BY COUNT(*) DESC LIMIT 10`, [charId, since])).rows.map((r: DomainValue) => ({ type: r.type, n: Number(r.n) }));
  const rows = (await client.query(
    `SELECT reason, SUM(amount) s FROM transactions WHERE character_id=$1 AND at > $2 AND currency='cash'
      GROUP BY reason`, [charId, since])).rows;
  const inFold = new Map<DomainValue, DomainValue>(), outFold = new Map<DomainValue, DomainValue>();
  for (const r of rows) {
    const k = String(r.reason).split(':')[0], s = Number(r.s);
    if (s > 0) inFold.set(k, (inFold.get(k) || 0) + s);
    else if (s < 0) outFold.set(k, (outFold.get(k) || 0) - s);
  }
  const earned = [...inFold].sort((a: DomainValue, b: DomainValue) => b[1] - a[1]).slice(0, 5).map(([what, total]: DomainValue) => ({ what, total: Math.floor(total) }));
  const spent = [...outFold].sort((a: DomainValue, b: DomainValue) => b[1] - a[1]).slice(0, 5).map(([what, total]: DomainValue) => ({ what, total: Math.floor(total) }));
  const totalIn = earned.reduce((a: DomainValue, e: DomainValue) => a + e.total, 0);
  return { headlines, earned, totalIn, worth: headlines.length > 0 || totalIn > 0 };
}

const HEAD: DomainValue = {
  whacked: 'your street was killed — your heir is up', indicted: 'the Bureau indicted you',
  bounty_on_you: 'a contract was put on your head', sacked: 'you seized a rival front',
  robbed: 'your business got hit', car_stolen: 'your car was stolen', attack: 'you were jumped',
  extortion: "you're being extorted", npc_aggression: 'a family opened hostilities', first_blood: 'someone called you out',
  loan_defaulted: 'a debt came due', protege_attacked: 'your protégé was attacked', made: 'you got made',
};
const headLine = (t: DomainValue) => (Object.hasOwn(HEAD, t) ? HEAD[t] : String(t).replace(/_/g, ' '));
const money = (n: DomainValue) => '$' + Number(n || 0).toLocaleString('en-US');

function renderEmail(name: DomainValue, d: DomainValue, accountId: DomainValue, tokenVersion = 0) {
  const base = cfg.base();
  const unsub = `${base}/v1/digest/unsubscribe?a=${encodeURIComponent(accountId)}&t=${unsubToken(accountId, { tokenVersion })}`;
  const heads = d.headlines.slice(0, 6).map((h: ActionContext) => `${headLine(h.type)}${h.n > 1 ? ` (×${h.n})` : ''}`);
  const subject = heads.length
    ? `While you were gone: ${heads[0]}${heads.length > 1 ? ` (+${heads.length - 1} more)` : ''}`
    : `The city moved without you`;
  const takeLine = d.totalIn > 0 ? `Your operations booked ${money(d.totalIn)} while you were away.` : '';
  const bullets = heads.map((h: ActionContext) => `<li style="margin:6px 0">${h}</li>`).join('');
  const html = `<!doctype html><html><body style="margin:0;background:#0c0b0d;color:#e9e3d6;font-family:Georgia,serif">
    <div style="max-width:520px;margin:0 auto;padding:32px 24px">
      <div style="font-family:monospace;font-size:11px;letter-spacing:.3em;text-transform:uppercase;color:#a89e90">The Morning Paper</div>
      <h1 style="font-size:30px;margin:10px 0 4px;color:#e9e3d6">While you were gone, ${escapeHtml(name)}.</h1>
      ${takeLine ? `<p style="color:#c9a24a;margin:8px 0 16px">${takeLine}</p>` : ''}
      ${bullets ? `<p style="color:#a89e90;margin:16px 0 6px">Here's what the city got up to:</p><ul style="color:#e9e3d6;padding-left:18px;margin:0">${bullets}</ul>` : `<p style="color:#a89e90">${takeLine ? 'Otherwise quiet' : "It's quiet"} — but it won't stay that way. Come see who's on the wire.</p>`}
      <div style="margin:28px 0">
        <a href="${base}/?tab=start" style="display:inline-block;background:#b02a30;color:#fff;text-decoration:none;padding:12px 22px;border-radius:3px;font-family:monospace;letter-spacing:.1em;text-transform:uppercase;font-size:13px">Back to the city →</a>
      </div>
      <hr style="border:0;border-top:1px solid rgba(233,227,214,.13);margin:24px 0">
      <p style="font-family:monospace;font-size:11px;color:#6f675d;line-height:1.7">
        You're getting this because you turned on the digest in OMERTÀ. Figures are in-game currency only.<br>
        <a href="${unsub}" style="color:#a89e90">Unsubscribe</a> — one click, no questions.<br>
        ${escapeHtml(process.env.LEGAL_OPERATOR_NAME || 'OMERTÀ')} · ${escapeHtml(process.env.LEGAL_POSTAL_ADDRESS)}
      </p>
    </div></body></html>`;
  const text = `While you were gone, ${name}.\n\n${takeLine ? takeLine + '\n\n' : ''}${heads.length ? heads.map((h: ActionContext) => '· ' + h).join('\n') : `${takeLine ? 'Otherwise quiet' : "It's quiet"} — but it won't stay that way.`}\n\nBack to the city: ${base}/?tab=start\n\nFigures are in-game currency only.\n\nUnsubscribe: ${unsub}\n\n${process.env.LEGAL_OPERATOR_NAME || 'OMERTÀ'}\n${process.env.LEGAL_POSTAL_ADDRESS}`;
  return { subject, html, text };
}
function escapeHtml(s: DomainValue) { return String(s).replace(/[&<>"']/g, (c: DomainValue) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as DomainValue)[c])); }

let sender = async (to: DomainValue, subject: DomainValue, html: DomainValue, text: DomainValue, idempotencyKey?: DomainValue) => {
  const res = await fetch(cfg.apiUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.EMAIL_API_KEY}`,
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ from: cfg.from(), to: [to], subject, html, text }),
  });
  return res.ok;
};
export function __setSender(fn: DomainValue) { sender = fn; }   // test seam only

export async function sendTransactionalEmail({ to, subject, html, text, idempotencyKey }: DomainValue) {
  if (!process.env.EMAIL_API_KEY) return false;
  return !!(await sender(to, subject, html, text, idempotencyKey));
}

export async function sweepDispatch(pool: DbPool) {
  try { await sendDailyCashReminders(pool); }
  catch (error: DomainValue) { console.error('daily cash reminders failed:', error.message); }
  if (!digestConfigured()) return 0;
  const now = Date.now();
  const cooldownBefore = new Date(now - cfg.cooldownDays() * day);
  const activeSince = new Date(now - cfg.maxLapseDays() * day);   // not gone TOO long
  const lapsedBefore = new Date(now - cfg.lapseDays() * day);     // gone at least this long

  const PAGE_SIZE = 500;
  let sent = 0;
  let cursor = '';
  for (;;) {
    const cands = (await pool.query(
      `SELECT ap.account_id, ap.email, a.token_version, c.id char_id, c.name
         FROM account_persistent ap
         JOIN characters c ON c.account_id = ap.account_id AND c.alive AND NOT c.is_npc
         JOIN accounts a ON a.id = ap.account_id AND a.status <> 'banned'
        WHERE ap.digest_optin AND ap.email IS NOT NULL AND ap.email_verified
          AND NOT ap.agent_flag AND NOT ap.npc_flag
          AND (ap.digest_at IS NULL OR ap.digest_at < $1)
          AND ap.account_id > $2
        ORDER BY ap.account_id
        LIMIT 500`, [cooldownBefore, cursor])).rows;
    if (!cands.length) break;
    cursor = String(cands[cands.length - 1].account_id);

    const candIds = cands.map((c: DomainValue) => c.account_id);
    const acts = await pool.query('SELECT account_id, MAX(at) last FROM telemetry WHERE account_id = ANY($1::text[]) GROUP BY account_id', [candIds]);
    const lastActive = new Map(acts.rows.map((r: DomainValue) => [r.account_id, new Date(r.last).getTime()]));

    for (const c of cands) {
      if (sent >= PAGE_SIZE) break;
      const la = lastActive.get(c.account_id);
      if (!la || la > lapsedBefore.getTime() || la < activeSince.getTime()) continue;
      const claim = await pool.query(
        'UPDATE account_persistent SET digest_at=now() WHERE account_id=$1 AND digest_optin AND email_verified AND (digest_at IS NULL OR digest_at < $2)',
        [c.account_id, cooldownBefore]);
      if (!claim.rowCount) continue;
      const since = new Date(Math.max(la, activeSince.getTime()));
      const d = await digestFor(pool, c.char_id, since);
      if (!d.worth) continue;   // nothing happened worth an email (the cooldown stamp stands — no empty nag)
      const { subject, html, text } = renderEmail(c.name, d, c.account_id, Number(c.token_version ?? 0));
      try { if (await sender(c.email, subject, html, text)) sent++; }
      catch { /* a bad address never stalls the sweep (the stamp stands — no retry-storm) */ }
    }
    if (sent >= PAGE_SIZE || cands.length < PAGE_SIZE) break;
  }
  return sent;
}
