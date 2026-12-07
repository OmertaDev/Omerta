import type { DbPool, DomainValue } from './types.ts';
// §4 — real auth providers alongside guest. Each verifier resolves a provider
import crypto from 'node:crypto';
import { inviteModeEnabled, normalizeInviteCode } from './invites.ts';
import { GameError } from './game.ts';
import { normalizeClientIpAuthority } from './client-ip.ts';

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
  if ((process.env.X_TRUST_USER_TOKEN || 'off') !== 'on')
    throw new GameError('provider_unavailable', 'X sign-in is not enabled on this server.');
  const res = await xApiFetch('https://api.x.com/2/users/me', {
    headers: { authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new GameError('auth_failed', 'X rejected that token.');
  const data = await res.json();
  if (!data?.data?.id) throw new GameError('auth_failed', 'X returned no identity.');
  return { provider: 'x', subject: String(data.data.id) };
}

let privyJwks: DomainValue = null;
async function fetchJwks(appId: DomainValue) {
  const res = await fetch(`https://auth.privy.io/api/v1/apps/${appId}/jwks.json`);
  if (!res.ok) throw new GameError('provider_unavailable', 'Privy JWKS unavailable.');
  return res.json();
}
export async function verifyPrivy(token: DomainValue) {
  const appId = process.env.PRIVY_APP_ID;
  if (!appId) throw new GameError('provider_unavailable', 'Privy sign-in is not configured on this server.');
  if (!token) throw new GameError('token', 'Missing Privy token.');
  const [h, p, sig] = String(token).split('.');
  if (!h || !p || !sig) throw new GameError('auth_failed', 'Malformed Privy token.');
  const dec = (seg: DomainValue) => { try { return JSON.parse(Buffer.from(seg, 'base64url').toString()); } catch { throw new GameError('auth_failed', 'Malformed Privy token.'); } };
  const header = dec(h);
  if (header.alg !== 'ES256') throw new GameError('auth_failed', 'Unexpected Privy token algorithm.');
  const findKey = async () => {
    if (!privyJwks) privyJwks = await fetchJwks(appId);
    let jwk = (privyJwks.keys || []).find((k: DomainValue) => k.kid === header.kid);
    if (!jwk) { privyJwks = await fetchJwks(appId); jwk = (privyJwks.keys || []).find((k: DomainValue) => k.kid === header.kid); } // refresh on rotation
    return jwk;
  };
  const jwk = await findKey();
  if (!jwk) throw new GameError('auth_failed', 'No matching Privy signing key.'); // no blind keys[0] fallback
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const okSig = crypto.verify('sha256', Buffer.from(`${h}.${p}`),
    { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
  if (!okSig) throw new GameError('auth_failed', 'Privy signature check failed.');
  const claims = dec(p);
  const audOk = Array.isArray(claims.aud) ? claims.aud.includes(appId) : claims.aud === appId;
  if (!audOk) throw new GameError('auth_failed', 'Privy token is for another app.');
  if (claims.iss !== 'privy.io') throw new GameError('auth_failed', 'Unexpected or missing Privy issuer.'); // (red-team R12 LOW-1) mandatory iss — was fail-open on an absent claim (Privy always sets 'privy.io')
  if (!claims.exp || claims.exp * 1000 < Date.now()) throw new GameError('auth_failed', 'Privy token expired or non-expiring.');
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
    await client.query('ROLLBACK');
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
    await client.query('ROLLBACK');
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
    await client.query('ROLLBACK');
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
      await client.query('ROLLBACK');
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

export async function upgradeAccount(pool: DbPool, accountId: DomainValue, { provider, subject }: DomainValue) {
  const acct = (await pool.query('SELECT auth_provider FROM accounts WHERE id=$1', [accountId])).rows[0];
  if (!acct) throw new GameError('no_account', 'No such account.');
  if (acct.auth_provider !== 'guest') throw new GameError('not_guest', 'Only guest accounts upgrade.');
  const taken = (await pool.query('SELECT id FROM accounts WHERE auth_provider=$1 AND auth_subject=$2', [provider, subject])).rows[0];
  if (taken) throw new GameError('linked_elsewhere', 'That identity already has an account.');
  try {
    await pool.query(
      `UPDATE accounts SET auth_provider=$2, auth_subject=$3,
         guest_bootstrap_retired_at=COALESCE(guest_bootstrap_retired_at, now()) WHERE id=$1`,
      [accountId, provider, subject],
    );
  } catch { // lost the race to another upgrade/sign-in for the same identity
    throw new GameError('linked_elsewhere', 'That identity already has an account.');
  }
  return { ok: true, provider };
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

export async function xOAuthStart(pool: DbPool, { accountId = null, invite = null }: DomainValue = {}) {
  if (!xOAuthConfigured()) throw new GameError('oauth_unconfigured', 'One-click X sign-in is not configured on this server.');
  const state = b64url(crypto.randomBytes(24));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  await pool.query(
    'INSERT INTO oauth_states (state, verifier, purpose, account_id, invite) VALUES ($1,$2,$3,$4,$5)',
    [state, verifier, accountId ? 'upgrade' : 'login', accountId, invite ? String(invite).slice(0, 64) : null]);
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
  const st = (await pool.query(
    'DELETE FROM oauth_states WHERE state=$1 AND created_at > $2 RETURNING verifier, purpose, account_id, invite',
    [String(code ? state : ''), new Date(Date.now() - 15 * 60000)])).rows[0];
  if (!st) throw new GameError('oauth_state', 'Sign-in expired or already used — try again.');
  const form = new URLSearchParams({
    grant_type: 'authorization_code', code: String(code),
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
  const compact = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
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
