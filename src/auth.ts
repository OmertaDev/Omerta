import type { DbPool, DomainValue } from './types.ts';
// §4 — real auth providers alongside guest. Each verifier resolves a provider
import crypto from 'node:crypto';
import { inviteModeEnabled, normalizeInviteCode } from './invites.ts';
import { GameError } from './game.ts';
import { normalizeClientIpAuthority } from './client-ip.ts';
import {
  EMAIL_CONFIRM_LOCK_CLASS,
  emailConfirmLockKey,
  sendTransactionalEmail,
  withEmailOwnershipLock,
} from './dispatch.ts';
import { checkEmailProbeLimit, rateLimitsEnabled } from './ratelimit.ts';

const AUTH_TIMEOUT_MS = 10000;
async function xApiFetch(url: DomainValue, opts: DomainValue = {}) {
  let res: DomainValue;
  try {
    res = await fetch(url, { ...opts, signal: AbortSignal.timeout(AUTH_TIMEOUT_MS) });
  } catch {
    throw new GameError('x_busy', 'X is not answering right now — try again in a minute.');
  }
  if (res.status === 429 || res.status >= 500)
    throw new GameError('x_busy', 'X is busy right now — try again in a few minutes.');
  return res;
}

export async function verifyX(accessToken: DomainValue) {
  if (!accessToken) throw new GameError('token', 'Missing X access token.');
  if (typeof accessToken !== 'string') throw new GameError('token', 'Invalid X access token.');
  for (let i = 0; i < accessToken.length; i++) {
    const c = accessToken.charCodeAt(i);
    if (c < 0x20 || c >= 0x7f) throw new GameError('token', 'Invalid X access token.');
  }
  if ((process.env.X_TRUST_USER_TOKEN || 'off') !== 'on')
    throw new GameError('provider_unavailable', 'X sign-in is not enabled on this server.');
  const res = await xApiFetch('https://api.x.com/2/users/me', {
    headers: { authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new GameError('auth_failed', 'X rejected that token.');
  const data = await res.json().catch(() => ({}));
  if (!data?.data?.id) throw new GameError('auth_failed', 'X returned no identity.');
  return { provider: 'x', subject: String(data.data.id) };
}

let privyJwks: DomainValue = null;
let privyJwksFetchedAt = 0;
const JWKS_REFRESH_COOLDOWN_MS = 60_000;
async function fetchJwks(appId: DomainValue) {
  let res: DomainValue;
  try {
    res = await fetch(`https://auth.privy.io/api/v1/apps/${appId}/jwks.json`, {
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
  } catch {
    throw new GameError('provider_unavailable', 'Privy JWKS unavailable.');
  }
  if (!res.ok) throw new GameError('provider_unavailable', 'Privy JWKS unavailable.');
  let jwks: DomainValue;
  try {
    jwks = await res.json();
  } catch {
    throw new GameError('provider_unavailable', 'Privy JWKS unavailable.');
  }
  if (!jwks || !Array.isArray(jwks.keys)) {
    throw new GameError('provider_unavailable', 'Privy JWKS unavailable.');
  }
  privyJwksFetchedAt = Date.now();
  return jwks;
}
export async function verifyPrivy(token: DomainValue) {
  const appId = process.env.PRIVY_APP_ID;
  if (!appId) throw new GameError('provider_unavailable', 'Privy sign-in is not configured on this server.');
  if (!token) throw new GameError('token', 'Missing Privy token.');
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3) throw new GameError('auth_failed', 'Malformed Privy token.');
  const [h, p, sig] = parts;
  if (!h || !p || !sig) throw new GameError('auth_failed', 'Malformed Privy token.');
  const dec = (seg: DomainValue) => {
    try {
      const parsed = JSON.parse(Buffer.from(seg, 'base64url').toString());
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad_obj');
      return parsed;
    } catch {
      throw new GameError('auth_failed', 'Malformed Privy token.');
    }
  };
  const header = dec(h);
  if (header.alg !== 'ES256') throw new GameError('auth_failed', 'Unexpected Privy token algorithm.');
  if (typeof header.kid !== 'string' || !header.kid) throw new GameError('auth_failed', 'Malformed Privy token.');
  const findKey = async () => {
    if (!privyJwks) privyJwks = await fetchJwks(appId);
    let jwk = (Array.isArray(privyJwks?.keys) ? privyJwks.keys : []).find((k: DomainValue) => k && typeof k.kid === 'string' && k.kid === header.kid);
    if (!jwk && Date.now() - privyJwksFetchedAt >= JWKS_REFRESH_COOLDOWN_MS) {
      privyJwks = await fetchJwks(appId);
      jwk = (Array.isArray(privyJwks?.keys) ? privyJwks.keys : []).find((k: DomainValue) => k && typeof k.kid === 'string' && k.kid === header.kid);
    }
    return jwk;
  };
  const jwk = await findKey();
  if (!jwk) throw new GameError('auth_failed', 'No matching Privy signing key.'); // no blind keys[0] fallback
  let okSig = false;
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    okSig = crypto.verify('sha256', Buffer.from(`${h}.${p}`),
      { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
  } catch {
    throw new GameError('auth_failed', 'Privy signature check failed.');
  }
  if (!okSig) throw new GameError('auth_failed', 'Privy signature check failed.');
  const claims = dec(p);
  const audOk = Array.isArray(claims.aud) ? claims.aud.includes(appId) : claims.aud === appId;
  if (!audOk) throw new GameError('auth_failed', 'Privy token is for another app.');
  if (claims.iss !== 'privy.io') throw new GameError('auth_failed', 'Unexpected or missing Privy issuer.'); // (red-team R12 LOW-1) mandatory iss — was fail-open on an absent claim (Privy always sets 'privy.io')
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 < Date.now()) {
    throw new GameError('auth_failed', 'Privy token expired or non-expiring.');
  }
  if (!claims.sub) throw new GameError('auth_failed', 'Privy token has no subject.');
  return { provider: 'privy', subject: String(claims.sub) };
}

export async function accountForIdentity(pool: DbPool, { provider, subject }: DomainValue, ip: DomainValue, invite: DomainValue, createdIpAuthority: DomainValue = null) {
  const existing = (await pool.query('SELECT id, status FROM accounts WHERE auth_provider=$1 AND auth_subject=$2', [provider, subject])).rows[0];
  if (existing) {
    if (existing.status === 'banned') throw new GameError('banned', 'This account is banned.');
    await pool.query('UPDATE accounts SET last_ip=$2 WHERE id=$1', [existing.id, ip]);
    return { accountId: existing.id, created: false };
  }
  const id = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await consumeInvite(client, invite);
    await client.query(
      `INSERT INTO accounts
         (id, auth_provider, auth_subject, created_ip, last_ip, created_ip_authority)
       VALUES ($1,$2,$3,$4,$4,$5)`,
      [id, provider, subject, ip, normalizeClientIpAuthority(createdIpAuthority)],
    );
    await client.query('INSERT INTO account_persistent (account_id) VALUES ($1)', [id]);
    await client.query('COMMIT');
    return { accountId: id, created: true };
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    const row = (await pool.query('SELECT id, status FROM accounts WHERE auth_provider=$1 AND auth_subject=$2', [provider, subject])).rows[0];
    if (row) { // lost the create race — adopt the winner's row
      if (row.status === 'banned') throw new GameError('banned', 'This account is banned.');
      return { accountId: row.id, created: false };
    }
    throw e;
  } finally { client.release(); }
}

export async function createGuestAccount(pool: DbPool, ip: DomainValue, invite: DomainValue, createdIpAuthority: DomainValue = null) {
  const id = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await consumeInvite(client, invite);
    await client.query(
      `INSERT INTO accounts
         (id, auth_provider, auth_subject, created_ip, last_ip, created_ip_authority)
       VALUES ($1,$2,$1,$3,$3,$4)`,
      [id, 'guest', ip, normalizeClientIpAuthority(createdIpAuthority)],
    );
    await client.query('INSERT INTO account_persistent (account_id) VALUES ($1)', [id]);
    await client.query('COMMIT');
    return id;
  } catch (error: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

const guestBootstrapLocks = new Map<DomainValue, DomainValue>();
async function withGuestBootstrapLock(recoveryHash: DomainValue, operation: DomainValue) {
  const previous = guestBootstrapLocks.get(recoveryHash) || Promise.resolve();
  let release: DomainValue;
  const current = new Promise((resolveCurrent: DomainValue) => { release = resolveCurrent; });
  guestBootstrapLocks.set(recoveryHash, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (guestBootstrapLocks.get(recoveryHash) === current) guestBootstrapLocks.delete(recoveryHash);
  }
}

async function recoverCommittedGuestBootstrap(pool: DbPool, recoveryHash: DomainValue, ip: DomainValue, agent = false) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = (await client.query(
      `SELECT id, status, auth_provider, token_version, guest_bootstrap_token_version,
              guest_bootstrap_retired_at
         FROM accounts WHERE guest_bootstrap_hash=$1 FOR UPDATE`,
      [recoveryHash],
    )).rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return null;
    }
    if (row.status === 'banned') throw new GameError('banned', 'This account is banned.');
    const persistent = (await client.query(
      'SELECT COALESCE(agent_flag,false) AS agent FROM account_persistent WHERE account_id=$1',
      [row.id],
    )).rows[0];
    if (!persistent) {
      throw new GameError('bootstrap_contention', 'Guest bootstrap is still committing.');
    }
    const hasCharacter = (await client.query(
      'SELECT 1 FROM characters WHERE account_id=$1 LIMIT 1', [row.id],
    )).rowCount > 0;
    const originalVersion = row.guest_bootstrap_token_version;
    if (row.guest_bootstrap_retired_at || row.auth_provider !== 'guest' || !!persistent.agent !== agent ||
        hasCharacter || originalVersion === null || originalVersion === undefined ||
        Number(row.token_version) !== Number(originalVersion)) {
      throw new GameError('bootstrap_retired', 'Guest bootstrap recovery is retired.');
    }
    await client.query('UPDATE accounts SET last_ip=$2 WHERE id=$1', [row.id, ip]);
    await client.query('COMMIT');
    return { accountId: row.id, created: false, tokenVersion: Number(originalVersion) };
  } catch (error: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function accountForGuestBootstrap(
  pool: DbPool, recoverySecret: DomainValue, ip: DomainValue, invite: DomainValue, createdIpAuthority: DomainValue = null,
) {
  return accountForBootstrap(pool, recoverySecret, ip, invite, false, createdIpAuthority);
}

export async function accountForAgentBootstrap(pool: DbPool, recoverySecret: DomainValue, ip: DomainValue, invite: DomainValue, createdIpAuthority: DomainValue = null) {
  return accountForBootstrap(pool, recoverySecret, ip, invite, true, createdIpAuthority);
}

async function accountForBootstrap(pool: DbPool, recoverySecret: DomainValue, ip: DomainValue, invite: DomainValue, agent: DomainValue, createdIpAuthority: DomainValue) {
  if (typeof recoverySecret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(recoverySecret)) {
    throw new GameError('bootstrap_credential', 'Invalid guest bootstrap credential.');
  }
  const secretBytes = Buffer.from(recoverySecret, 'base64url');
  if (secretBytes.length !== 32 || secretBytes.toString('base64url') !== recoverySecret) {
    throw new GameError('bootstrap_credential', 'Invalid guest bootstrap credential.');
  }
  const recoveryHash = crypto.createHash('sha256')
    .update(agent ? 'omerta-agent-bootstrap-v1\0' : 'omerta-agent-alpha-guest-bootstrap-v1\0')
    .update(secretBytes)
    .digest('hex');
  return withGuestBootstrapLock(recoveryHash, async () => {
    const existing = await recoverCommittedGuestBootstrap(pool, recoveryHash, ip, agent);
    if (existing) return existing;

    const id = crypto.randomUUID();
    const tokenVersion = 0;
    const client = await pool.connect();
    let failure: DomainValue;
    try {
      await client.query('BEGIN');
      await consumeInvite(client, invite);
      await client.query(
        `INSERT INTO accounts
           (id, auth_provider, auth_subject, created_ip, last_ip, guest_bootstrap_hash,
            guest_bootstrap_token_version, created_ip_authority)
         VALUES ($1, 'guest', $1, $2, $2, $3, $4, $5)`,
        [id, ip, recoveryHash, tokenVersion, normalizeClientIpAuthority(createdIpAuthority)],
      );
      await client.query('INSERT INTO account_persistent (account_id, agent_flag) VALUES ($1,$2)', [id, agent]);
      await client.query('COMMIT');
      return { accountId: id, created: true, tokenVersion };
    } catch (error: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      failure = error;
    } finally {
      client.release();
    }
    const winner = await recoverCommittedGuestBootstrap(pool, recoveryHash, ip, agent);
    if (winner) return winner;
    throw failure;
  });
}

export async function acknowledgeGuestBootstrap(pool: DbPool, accountId: DomainValue) {
  await pool.query(
    `UPDATE accounts
        SET guest_bootstrap_retired_at=COALESCE(guest_bootstrap_retired_at, now())
      WHERE id=$1 AND guest_bootstrap_hash IS NOT NULL`,
    [accountId],
  );
  return { ok: true };
}

export async function invalidatePendingAuthFlows(
  db: DomainValue,
  accountId: DomainValue,
  { preserveRecoveryCode = false }: { preserveRecoveryCode?: boolean } = {},
) {
  if (!accountId) return;
  const acctRow = (await db.query(
    'SELECT auth_provider, auth_subject FROM accounts WHERE id=$1',
    [accountId],
  )).rows[0];
  const persistRow = (await db.query(
    'SELECT email FROM account_persistent WHERE account_id=$1 AND email_verified AND email IS NOT NULL',
    [accountId],
  )).rows[0];
  const emailSet = new Set<string>();
  if (acctRow?.auth_provider === 'email' && typeof acctRow.auth_subject === 'string') {
    const addr = acctRow.auth_subject.trim().toLowerCase();
    if (addr) emailSet.add(addr);
  }
  if (typeof persistRow?.email === 'string') {
    const addr = persistRow.email.trim().toLowerCase();
    if (addr) emailSet.add(addr);
  }
  const emails = [...emailSet];
  if (emails.length > 0) {
    await db.query(
      'UPDATE email_auth_codes SET consumed_at=now() WHERE consumed_at IS NULL AND (account_id=$1 OR lower(email) = ANY($2::text[]))',
      [accountId, emails],
    );
  } else {
    await db.query(
      'UPDATE email_auth_codes SET consumed_at=now() WHERE account_id=$1 AND consumed_at IS NULL',
      [accountId],
    );
  }
  await db.query('DELETE FROM oauth_states WHERE account_id=$1', [accountId]);
  await db.query(
    'UPDATE agent_gateway_connections SET revoked_at=COALESCE(revoked_at, now()) WHERE account_id=$1 AND revoked_at IS NULL',
    [accountId],
  );
  await db.query(
    'UPDATE agent_cloud_shifts SET enabled=false, updated_at=now() WHERE account_id=$1 AND enabled',
    [accountId],
  );
  await db.query(
    'UPDATE agent_webhooks SET active=false WHERE account_id=$1 AND active',
    [accountId],
  );
  if (!preserveRecoveryCode) {
    await db.query(
      'UPDATE accounts SET recovery_code_hash=NULL, recovery_code_issued_at=NULL WHERE id=$1 AND recovery_code_hash IS NOT NULL',
      [accountId],
    );
  }
}

export async function upgradeAccount(
  pool: DomainValue,
  accountId: DomainValue,
  { provider, subject }: DomainValue,
  { rotateToken = true }: { rotateToken?: boolean } = {},
) {
  const acct = (await pool.query('SELECT auth_provider, status FROM accounts WHERE id=$1', [accountId])).rows[0];
  if (!acct) throw new GameError('no_account', 'No such account.');
  if (acct.status === 'banned') throw new GameError('banned', 'This account is banned.');
  if (acct.auth_provider !== 'guest') throw new GameError('not_guest', 'Only guest accounts upgrade.');
  const taken = (await pool.query('SELECT id FROM accounts WHERE auth_provider=$1 AND auth_subject=$2', [provider, subject])).rows[0];
  if (taken) throw new GameError('linked_elsewhere', 'That identity already has an account.');
  let upd: DomainValue;
  try {
    upd = await pool.query(
      `UPDATE accounts SET auth_provider=$2, auth_subject=$3,
         ${rotateToken ? 'token_version = token_version + 1, recovery_code_hash = NULL, recovery_code_issued_at = NULL,' : ''}
         guest_bootstrap_retired_at=COALESCE(guest_bootstrap_retired_at, now())
       WHERE id=$1 AND auth_provider='guest' AND status<>'banned'
       RETURNING token_version`,
      [accountId, provider, subject],
    );
  } catch (e: DomainValue) { // lost the race to another upgrade/sign-in for the same identity
    if (e?.code === '23505') {
      throw new GameError('linked_elsewhere', 'That identity already has an account.');
    }
    throw e;
  }
  if (upd.rowCount !== 1) {
    const cur = (await pool.query('SELECT auth_provider, status FROM accounts WHERE id=$1', [accountId])).rows[0];
    if (!cur) throw new GameError('no_account', 'No such account.');
    if (cur.status === 'banned') throw new GameError('banned', 'This account is banned.');
    throw new GameError('not_guest', 'Only guest accounts upgrade.');
  }
  if (rotateToken) {
    await invalidatePendingAuthFlows(pool, accountId);
  }
  return {
    ok: true,
    provider,
    ...(rotateToken && upd.rows[0]?.token_version !== undefined ? { tokenVersion: Number(upd.rows[0].token_version) } : {}),
  };
}

export async function consumeInvite(pool: DomainValue, code: DomainValue) {
  if (!inviteModeEnabled()) return true;
  const r = await pool.query('UPDATE invite_codes SET uses_left = uses_left - 1 WHERE code=$1 AND uses_left > 0', [normalizeInviteCode(code)]);
  if (r.rowCount !== 1) throw new GameError('invite', 'This launch is invite-only. Enter an unused invite code.');
  return true;
}

// ── ONE-CLICK X SIGN-IN (OAuth2 + PKCE, server-side code exchange) ─────────────────────────────
const b64url = (buf: DomainValue) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const xOAuthConfigured = () => !!(process.env.X_CLIENT_ID && (process.env.PUBLIC_URL || process.env.SOCIAL_GAME_URL));
const xRedirectUri = () => `${(process.env.PUBLIC_URL || process.env.SOCIAL_GAME_URL || '').replace(/\/$/, '')}/v1/auth/x/callback`;

export async function xOAuthStart(pool: DbPool, { accountId = null, invite = null, tokenVersion = null }: DomainValue = {}) {
  if (!xOAuthConfigured()) throw new GameError('oauth_unconfigured', 'One-click X sign-in is not configured on this server.');
  if (invite != null && typeof invite !== 'string') {
    throw new GameError('invite', 'Invalid invite code.');
  }
  let resolvedAccountId: DomainValue = accountId;
  let resolvedTokenVersion: DomainValue = tokenVersion;
  if (resolvedAccountId) {
    const cur = (await pool.query(
      'SELECT auth_provider, status, token_version FROM accounts WHERE id=$1',
      [resolvedAccountId],
    )).rows[0];
    if (!cur || cur.status === 'banned' || cur.auth_provider !== 'guest'
        || (resolvedTokenVersion != null && Number(cur.token_version) !== Number(resolvedTokenVersion))) {
      resolvedAccountId = null;
      resolvedTokenVersion = null;
    }
  }
  const safeInvite = typeof invite === 'string' && invite ? invite.slice(0, 64) : null;
  const state = b64url(crypto.randomBytes(24));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  await pool.query(
    'INSERT INTO oauth_states (state, verifier, purpose, account_id, invite, token_version) VALUES ($1,$2,$3,$4,$5,$6)',
    [state, verifier, resolvedAccountId ? 'upgrade' : 'login', resolvedAccountId, safeInvite, resolvedTokenVersion == null ? null : Number(resolvedTokenVersion)]);
  const u = new URL('https://x.com/i/oauth2/authorize');
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', String(process.env.X_CLIENT_ID || ''));
  u.searchParams.set('redirect_uri', xRedirectUri());
  u.searchParams.set('scope', 'users.read tweet.read');
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return { url: u.toString(), state }; // state returned so the route can browser-bind it (anti-CSRF cookie)
}

export async function xOAuthCallback(pool: DbPool, { code, state }: DomainValue) {
  if (!xOAuthConfigured()) throw new GameError('oauth_unconfigured', 'Not configured.');
  if (typeof state !== 'string' || !state) {
    throw new GameError('oauth_state', 'Sign-in expired or already used — try again.');
  }
  const st = (await pool.query(
    'DELETE FROM oauth_states WHERE state=$1 AND created_at > $2 RETURNING verifier, purpose, account_id, invite, token_version',
    [state, new Date(Date.now() - 15 * 60000)])).rows[0];
  if (!st) throw new GameError('oauth_state', 'Sign-in expired or already used — try again.');
  if (typeof code !== 'string' || !code) {
    throw new GameError('oauth_exchange', 'X refused the sign-in — try again.');
  }
  if (st.purpose === 'upgrade' && st.account_id) {
    const cur = (await pool.query('SELECT auth_provider, status, token_version FROM accounts WHERE id=$1', [st.account_id])).rows[0];
    if (!cur || cur.status === 'banned' || cur.auth_provider !== 'guest'
        || (st.token_version !== null && st.token_version !== undefined && Number(cur.token_version) !== Number(st.token_version))) {
      throw new GameError('oauth_state', 'Sign-in expired or session was revoked — try again.');
    }
  }
  const form = new URLSearchParams({
    grant_type: 'authorization_code', code,
    client_id: String(process.env.X_CLIENT_ID || ''), redirect_uri: xRedirectUri(), code_verifier: st.verifier,
  });
  const headers: DomainValue = { 'content-type': 'application/x-www-form-urlencoded' };
  if (process.env.X_CLIENT_SECRET) {
    headers.authorization = 'Basic ' + Buffer.from(`${process.env.X_CLIENT_ID}:${process.env.X_CLIENT_SECRET}`).toString('base64');
  }
  const tok = await xApiFetch('https://api.x.com/2/oauth2/token', { method: 'POST', headers, body: form });
  const tj = await tok.json().catch(() => ({}));
  if (!tok.ok || !tj.access_token) throw new GameError('oauth_exchange', 'X refused the sign-in — try again.');
  const me = await xApiFetch('https://api.x.com/2/users/me', { headers: { authorization: `Bearer ${tj.access_token}` } });
  const mj = await me.json().catch(() => ({}));
  if (!me.ok || !mj.data?.id) throw new GameError('oauth_me', 'X did not return a profile — try again.');
  return { purpose: st.purpose, accountId: st.account_id, invite: st.invite,
    identity: { provider: 'x', subject: String(mj.data.id) } };
}

function formatRecoveryCode(hex20: DomainValue) {
  const up = hex20.toUpperCase();
  return `OMR-${up.slice(0, 4)}-${up.slice(4, 8)}-${up.slice(8, 12)}-${up.slice(12, 16)}-${up.slice(16, 20)}`;
}

export function normalizeRecoveryCode(raw: DomainValue) {
  if (typeof raw !== 'string') return null;
  const compact = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^OMR[0-9A-F]{20}$/.test(compact)) return null;
  return compact;
}

export function hashRecoveryCode(normalized: DomainValue) {
  return crypto.createHash('sha256').update(`omerta:recovery:v1:${normalized}`).digest('hex');
}

export async function issueAccountRecoveryCode(pool: DbPool, accountId: DomainValue) {
  const hex20 = crypto.randomBytes(10).toString('hex').toUpperCase();
  const recoveryCode = formatRecoveryCode(hex20);
  const hash = hashRecoveryCode(`OMR${hex20}`);
  const row = (await pool.query(
    `UPDATE accounts
        SET recovery_code_hash = $2,
            recovery_code_issued_at = now(),
            guest_bootstrap_retired_at = COALESCE(guest_bootstrap_retired_at, now())
      WHERE id = $1 AND status <> 'banned'
      RETURNING recovery_code_issued_at`,
    [accountId, hash],
  )).rows[0];
  if (!row) throw new GameError('banned', 'Account is not eligible for recovery code issuance.');
  return {
    ok: true,
    recoveryCode,
    issuedAt: new Date(row.recovery_code_issued_at).toISOString(),
  };
}

export async function redeemAccountRecoveryCode(pool: DbPool, body: DomainValue) {
  const normalized = normalizeRecoveryCode(body?.code);
  if (!normalized) {
    throw new GameError('invalid_recovery_code', 'Enter a valid recovery code (OMR-XXXX-XXXX-XXXX-XXXX-XXXX).');
  }
  const hash = hashRecoveryCode(normalized);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = (await client.query(
      `SELECT id, status, token_version
         FROM accounts
        WHERE recovery_code_hash = $1
        FOR UPDATE`,
      [hash],
    )).rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      throw new GameError('invalid_recovery_code', 'Recovery code was not recognized or has already been rotated.');
    }
    if (row.status === 'banned') {
      await client.query('ROLLBACK');
      throw new GameError('banned', 'This account is banned.');
    }
    const apRow = (await client.query(
      'SELECT agent_flag FROM account_persistent WHERE account_id = $1',
      [row.id],
    )).rows[0];
    const nextHex20 = crypto.randomBytes(10).toString('hex').toUpperCase();
    const nextRecoveryCode = formatRecoveryCode(nextHex20);
    const nextHash = hashRecoveryCode(`OMR${nextHex20}`);
    const upd = (await client.query(
      `UPDATE accounts
          SET token_version = token_version + 1,
              recovery_code_hash = $2,
              recovery_code_issued_at = now(),
              guest_bootstrap_retired_at = COALESCE(guest_bootstrap_retired_at, now()),
              last_ip = COALESCE($3, last_ip)
        WHERE id = $1
        RETURNING token_version`,
      [row.id, nextHash, body?.ip || null],
    )).rows[0];
    await invalidatePendingAuthFlows(client, row.id, { preserveRecoveryCode: true });
    await client.query('COMMIT');
    return {
      accountId: row.id,
      tokenVersion: Number(upd.token_version),
      agent: !!apRow?.agent_flag,
      nextRecoveryCode,
    };
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const EMAIL_AUTH_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_CODE_TTL_MS = 15 * 60 * 1000;
const EMAIL_CODE_COOLDOWN_MS = 30 * 1000;
const EMAIL_CODE_MAX_ATTEMPTS = 5;

export function emailAuthConfigured() {
  return !!process.env.EMAIL_API_KEY;
}

function hashEmailCode(email: string, code: string) {
  const secret = process.env.JWT_SECRET || 'dev-secret';
  return crypto.createHmac('sha256', secret)
    .update(`omerta-email-auth-v1:${email}:${code}`)
    .digest('hex');
}

export function signEmailUpgradeBinding(accountId: string, tokenVersion = 0, email = '', ttlMs = EMAIL_CODE_TTL_MS) {
  const secret = process.env.JWT_SECRET || 'dev-secret';
  const payload = Buffer.from(JSON.stringify({
    accountId: String(accountId),
    tv: Number(tokenVersion || 0),
    email: String(email || '').trim().toLowerCase(),
    exp: Date.now() + ttlMs,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret)
    .update(`omerta-email-upgrade-v2:${payload}`)
    .digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyEmailUpgradeBinding(raw: DomainValue, expectedEmail: DomainValue = null): { accountId: string; tv: number; email: string } | null {
  if (typeof raw !== 'string') return null;
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!payload || !sig) return null;
  const secret = process.env.JWT_SECRET || 'dev-secret';
  const expected = crypto.createHmac('sha256', secret)
    .update(`omerta-email-upgrade-v2:${payload}`)
    .digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let parsed: DomainValue;
  try { parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { return null; }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.accountId !== 'string' || !parsed.accountId
      || typeof parsed.tv !== 'number' || !Number.isInteger(parsed.tv)
      || typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) return null;
  const boundEmail = typeof parsed.email === 'string' ? parsed.email.trim().toLowerCase() : '';
  if (expectedEmail != null) {
    const want = typeof expectedEmail === 'string' ? expectedEmail.trim().toLowerCase() : '';
    if (!boundEmail || boundEmail !== want) return null;
  }
  return { accountId: parsed.accountId, tv: parsed.tv, email: boundEmail };
}

const emailAuthLocks = new Map<string, Promise<unknown>>();
async function withEmailAuthLock<T>(addr: string, operation: () => Promise<T>): Promise<T> {
  const previous = emailAuthLocks.get(addr) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  emailAuthLocks.set(addr, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (emailAuthLocks.get(addr) === current) emailAuthLocks.delete(addr);
  }
}

export async function startEmailAuth(
  pool: DbPool,
  { email, accountId = null, inviteCode = null, requireInvite = inviteModeEnabled() }: DomainValue,
) {
  if (!emailAuthConfigured()) {
    throw new GameError('provider_unavailable', 'Email sign-in is not configured on this server yet.');
  }
  const addr = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!addr || addr.length > 254 || !EMAIL_AUTH_RE.test(addr)) {
    throw new GameError('bad_email', 'Enter a valid email address.');
  }
  if (inviteCode != null && typeof inviteCode !== 'string') {
    throw new GameError('invite', 'Invalid invite code.');
  }
  const purpose = accountId ? 'upgrade' : 'login';
  return withEmailAuthLock(addr, async () => {
    if (purpose === 'upgrade') {
      const acct = (await pool.query('SELECT auth_provider, status FROM accounts WHERE id=$1', [accountId])).rows[0];
      if (!acct) throw new GameError('no_account', 'No such account.');
      if (acct.status === 'banned') throw new GameError('banned', 'This account is banned.');
      if (acct.auth_provider !== 'guest') throw new GameError('not_guest', 'Only guest accounts can upgrade to email sign-in.');
      if (rateLimitsEnabled()) {
        const limited = await checkEmailProbeLimit({ accountId: String(accountId) });
        if (limited) {
          throw new GameError(
            'cooldown',
            'Too many email link checks — wait a few minutes and try again.',
            { cooldownSeconds: limited.retryAfter },
          );
        }
      }
      const taken = (await pool.query(
        `SELECT 1 FROM accounts WHERE auth_provider='email' AND lower(auth_subject)=$1 AND id <> $2
         UNION ALL
         SELECT 1 FROM account_persistent WHERE lower(email)=$1 AND email_verified AND account_id <> $2
         LIMIT 1`,
        [addr, accountId],
      )).rows[0];
      if (taken) throw new GameError('linked_elsewhere', 'That email address is already linked to another account.');
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashEmailCode(addr, code);
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + EMAIL_CODE_TTL_MS);
    const normInvite = inviteCode ? normalizeInviteCode(inviteCode) : null;
    if (purpose === 'login' && requireInvite) {
      const existingAcct = (await pool.query(
        "SELECT id FROM accounts WHERE auth_provider='email' AND auth_subject=$1",
        [addr],
      )).rows[0];
      if (!existingAcct) {
        const validInvite = normInvite
          ? (await pool.query('SELECT 1 FROM invite_codes WHERE code=$1 AND uses_left > 0', [normInvite])).rows[0]
          : null;
        if (!validInvite) {
          throw new GameError('invite', 'This launch is invite-only. Enter an unused invite code.');
        }
      }
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const recent = (await client.query(
        'SELECT created_at FROM email_auth_codes WHERE email=$1 AND created_at > $2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE',
        [addr, new Date(Date.now() - EMAIL_CODE_COOLDOWN_MS)],
      )).rows[0];
      if (recent) {
        await client.query('ROLLBACK');
        throw new GameError('cooldown', 'A sign-in code was just sent to that address — check your inbox or wait 30 seconds.', { cooldownSeconds: 30 });
      }
      // Revoke any prior unconsumed codes for this email so old codes cannot extend brute-force attempts.
      await client.query(
        'UPDATE email_auth_codes SET consumed_at=now() WHERE email=$1 AND consumed_at IS NULL',
        [addr],
      );
      await client.query(
        `INSERT INTO email_auth_codes (id, email, code_hash, purpose, account_id, invite_code, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, addr, codeHash, purpose, accountId || null, normInvite, expiresAt],
      );
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    const base = (process.env.PUBLIC_URL || process.env.SOCIAL_GAME_URL || 'https://www.omerta.fun').replace(/\/$/, '');
    const magicLink = `${base}/#emailVerify=${encodeURIComponent(addr)}:${encodeURIComponent(code)}`;
    const subject = purpose === 'upgrade' ? `Your OMERTÀ account link code: ${code}` : `Your OMERTÀ sign-in code: ${code}`;
    const html = `<!doctype html><html><body style="margin:0;background:#0c0b0d;color:#e9e3d6;font-family:Georgia,serif">
      <div style="max-width:520px;margin:0 auto;padding:32px 24px">
        <div style="font-family:monospace;font-size:11px;letter-spacing:.3em;text-transform:uppercase;color:#a89e90">OMERTÀ</div>
        <h1 style="font-size:26px;margin:10px 0 8px">${purpose === 'upgrade' ? 'Save your street permanently' : 'Step back onto the street'}</h1>
        <p style="color:#a89e90">Enter this 6-digit code in OMERTÀ (valid for 15 minutes):</p>
        <div style="font-family:monospace;font-size:32px;letter-spacing:.22em;color:#e8b34b;margin:18px 0">${code}</div>
        <div style="margin:22px 0">
          <a href="${magicLink}" style="display:inline-block;background:#b02a30;color:#fff;text-decoration:none;padding:12px 22px;border-radius:3px;font-family:monospace;letter-spacing:.1em;text-transform:uppercase;font-size:13px">One-click sign in →</a>
        </div>
        <p style="font-family:monospace;font-size:11px;color:#6f675d">Single-use code. If you didn't request this, ignore this message.</p>
      </div></body></html>`;
    const text = `Your OMERTÀ ${purpose === 'upgrade' ? 'account upgrade' : 'sign-in'} code is: ${code}\n\nOr open: ${magicLink}\n\nExpires in 15 minutes.`;
    let delivered = false;
    try {
      delivered = await sendTransactionalEmail({ to: addr, subject, html, text, idempotencyKey: `email-auth:${id}` }) === true;
    } catch {
      delivered = false;
    }
    if (!delivered) {
      await pool.query('DELETE FROM email_auth_codes WHERE id=$1', [id]).catch(() => {});
      throw new GameError('email_failed', 'Could not deliver the sign-in email right now — try again shortly.');
    }
    return { ok: true, purpose, expiresInSeconds: Math.round(EMAIL_CODE_TTL_MS / 1000) };
  });
}

export async function verifyEmailAuth(
  pool: DbPool,
  { email, code, ip, createdIpAuthority = null, callerAccountId = null }: DomainValue,
) {
  const addr = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanCode = typeof code === 'string' ? code.trim().replace(/\s+/g, '') : '';
  if (!addr || !EMAIL_AUTH_RE.test(addr) || !/^\d{6}$/.test(cleanCode)) {
    throw new GameError('bad_code', 'Enter the email address and 6-digit code from your inbox.');
  }
  const wantHash = hashEmailCode(addr, cleanCode);
  return withEmailOwnershipLock(addr, async () => {
    const client = await pool.connect();
    let upgradedAccountId: DomainValue = null;
    let loginResult: { accountId: DomainValue; created: boolean } | null = null;
    try {
      await client.query('BEGIN');
      if (process.env.DATABASE_URL) {
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [EMAIL_CONFIRM_LOCK_CLASS, emailConfirmLockKey(addr)]);
      }
      const row = (await client.query(
        `SELECT * FROM email_auth_codes
          WHERE email=$1 AND consumed_at IS NULL AND expires_at > now()
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [addr],
      )).rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        throw new GameError('bad_code', 'That code is expired or invalid — request a fresh one.');
      }
      if (Number(row.attempts || 0) >= EMAIL_CODE_MAX_ATTEMPTS) {
        await client.query('UPDATE email_auth_codes SET consumed_at=now() WHERE id=$1', [row.id]);
        await client.query('COMMIT');
        throw new GameError('bad_code', 'Too many failed attempts — request a new sign-in code.');
      }
      const equal = row.code_hash.length === wantHash.length
        && crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(wantHash));
      if (!equal) {
        const nextAttempts = Number(row.attempts || 0) + 1;
        await client.query(
          'UPDATE email_auth_codes SET attempts=$2, consumed_at=CASE WHEN $3 THEN now() ELSE NULL END WHERE id=$1',
          [row.id, nextAttempts, nextAttempts >= EMAIL_CODE_MAX_ATTEMPTS],
        );
        await client.query('COMMIT');
        throw new GameError('bad_code', 'That 6-digit code did not match.');
      }
      if (row.purpose === 'upgrade' && row.account_id && callerAccountId !== row.account_id) {
        await client.query('ROLLBACK');
        throw new GameError('upgrade_auth_required', 'Open this upgrade code in the same signed-in guest session that requested it.');
      }
      if (row.purpose === 'upgrade' && row.account_id) {
        const verifiedElsewhere = (await client.query(
          'SELECT 1 FROM account_persistent WHERE lower(email)=$1 AND email_verified AND account_id <> $2 LIMIT 1',
          [addr, row.account_id],
        )).rowCount > 0;
        if (verifiedElsewhere) {
          throw new GameError('linked_elsewhere', 'That email address is already linked to another account.');
        }
        // Perform code consumption + account upgrade + token_version rotation atomically in one transaction.
        await upgradeAccount(client, row.account_id, { provider: 'email', subject: addr }, { rotateToken: true });
        try {
          await client.query(
            'UPDATE account_persistent SET email=$2, email_verified=true WHERE account_id=$1',
            [row.account_id, addr],
          );
        } catch (err: DomainValue) {
          if (err?.code === '23505') {
            throw new GameError('linked_elsewhere', 'That email address is already linked to another account.');
          }
          throw err;
        }
        upgradedAccountId = row.account_id;
      } else {
        // Validate invite and create/resolve the email account atomically before consuming the one-time code.
        const existing = (await client.query(
          'SELECT id, status FROM accounts WHERE auth_provider=$1 AND auth_subject=$2',
          ['email', addr],
        )).rows[0];
        if (existing) {
          if (existing.status === 'banned') throw new GameError('banned', 'This account is banned.');
          await client.query('UPDATE accounts SET last_ip=$2 WHERE id=$1', [existing.id, ip]);
          loginResult = { accountId: existing.id, created: false };
        } else {
          await client.query('SAVEPOINT email_account_create');
          try {
            await consumeInvite(client, row.invite_code);
            const newId = crypto.randomUUID();
            await client.query(
              `INSERT INTO accounts
                 (id, auth_provider, auth_subject, created_ip, last_ip, created_ip_authority)
               VALUES ($1,$2,$3,$4,$4,$5)`,
              [newId, 'email', addr, ip, normalizeClientIpAuthority(createdIpAuthority)],
            );
            await client.query('INSERT INTO account_persistent (account_id) VALUES ($1)', [newId]);
            await client.query('RELEASE SAVEPOINT email_account_create');
            loginResult = { accountId: newId, created: true };
          } catch (err: DomainValue) {
            if (err?.code !== '23505') throw err;
            await client.query('ROLLBACK TO SAVEPOINT email_account_create');
            await client.query('RELEASE SAVEPOINT email_account_create');
            const winner = (await client.query(
              'SELECT id, status FROM accounts WHERE auth_provider=$1 AND auth_subject=$2',
              ['email', addr],
            )).rows[0];
            if (!winner) throw err;
            if (winner.status === 'banned') throw new GameError('banned', 'This account is banned.');
            await client.query('UPDATE accounts SET last_ip=$2 WHERE id=$1', [winner.id, ip]);
            loginResult = { accountId: winner.id, created: false };
          }
        }
        // Only mark email_verified=true when no other account owns this verified email address.
        const verifiedElsewhere = (await client.query(
          'SELECT 1 FROM account_persistent WHERE lower(email)=$1 AND email_verified AND account_id <> $2 LIMIT 1',
          [addr, loginResult.accountId],
        )).rowCount > 0;
        if (!verifiedElsewhere) {
          await client.query('SAVEPOINT email_verify_mark');
          try {
            await client.query(
              `UPDATE account_persistent
                  SET email = COALESCE(email, $2),
                      email_verified = CASE WHEN email IS NULL OR lower(email) = $2 THEN true ELSE email_verified END
                WHERE account_id = $1`,
              [loginResult.accountId, addr],
            );
            await client.query('RELEASE SAVEPOINT email_verify_mark');
          } catch (err: DomainValue) {
            if (err?.code !== '23505') throw err;
            await client.query('ROLLBACK TO SAVEPOINT email_verify_mark');
            await client.query('RELEASE SAVEPOINT email_verify_mark');
          }
        }
      }
      await client.query('UPDATE email_auth_codes SET consumed_at=now() WHERE id=$1', [row.id]);
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }

    if (upgradedAccountId) {
      return { ok: true, accountId: upgradedAccountId, created: false, upgraded: true, email: addr };
    }
    return { ok: true, accountId: loginResult!.accountId, created: loginResult!.created, upgraded: false, email: addr };
  });
}
