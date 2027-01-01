import type { AccountPersistentRecord, DomainValue, Queryable } from './types.ts';
// §4 social-task verification for the First Week. Three modes via SOCIAL_VERIFY_MODE:
import { GameError } from './game.ts';
import { normalizeSocialPostProof, normalizeLegacySocialPostProof } from './socialproof.ts';
export { normalizeSocialPostProof, normalizeLegacySocialPostProof } from './socialproof.ts';

// ── X-API bulletproofing (the X-integrations hardening pass) ──
const X_TIMEOUT_MS = 8000;
const X_FOLLOW_TOTAL_TIMEOUT_MS = 20_000;
const SOCIAL_POST_REGISTRATION_LOOKBACK_MS = 30 * 60 * 1000;
const SOCIAL_POST_CLOCK_SKEW_MS = 5 * 60 * 1000;
export async function xfetch(url: DomainValue, opts: DomainValue = {}) {
  const { timeoutMs, ...fetchOpts } = opts && typeof opts === 'object' ? opts : {};
  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.min(X_TIMEOUT_MS, Math.floor(Number(timeoutMs)))
    : X_TIMEOUT_MS;
  let res: DomainValue;
  try {
    res = await fetch(url, { ...fetchOpts, signal: AbortSignal.timeout(effectiveTimeout) });
  } catch {
    throw new GameError('verify_busy', 'X is not answering right now — try again in a minute. Nothing is lost.');
  }
  if (res.status === 429 || res.status >= 500)
    throw new GameError('verify_busy', 'X is busy right now — try again in a few minutes. Nothing is lost.');
  return res;
}

// ── WHICH SOCIAL CHECKS THIS SERVER CAN ACTUALLY PERFORM ────────────────────────────────────────
export function socialProviders() {
  const mode = process.env.SOCIAL_VERIFY_MODE || 'off';
  if (mode === 'trust') {
    const prod = process.env.NODE_ENV === 'production';   // trust is refused in production below
    return { mode, x: !prod, posts: !prod };
  }
  if (mode !== 'live') return { mode, x: false, posts: false };
  return {
    mode,
    x: !!(process.env.X_BEARER_TOKEN && process.env.X_TARGET_USER_ID),
    posts: !!process.env.X_BEARER_TOKEN,                  // verifyPostUp needs only the bearer token
  };
}

export const TASK_PROVIDER: DomainValue = { ob_x: 'x' };

export const socialTaskAvailable = (taskId: DomainValue, acct: DomainValue = null) => {
  const p = TASK_PROVIDER[taskId];
  if (!p) return true;                                   // not a social task
  if (!(socialProviders() as DomainValue)[p]) return false;               // server cannot perform the check
  if ((process.env.SOCIAL_VERIFY_MODE || 'off') !== 'live') return true;  // honour system: anyone
  return !!acct && acct.auth_provider === p;             // live: the account must BE that identity
};

// ── THE X CALL BUDGET ───────────────────────────────────────────────────────────────────────────
export const xCheckCdMs = () => {
  const raw = process.env.X_CHECK_CD_MS;
  return raw != null && raw !== '' ? Number(raw) : 30 * 60_000;
};
export const xFollowPages = () => {
  const raw = process.env.X_FOLLOW_PAGES;
  return raw != null && raw !== '' ? Number(raw) : 5;
};

export async function throttleXCheck(client: Queryable, accountId: DomainValue, kind: DomainValue, oob: DomainValue = null) {
  const cd = xCheckCdMs();
  if (!(cd > 0) || !client || !accountId) return;
  const cutoff = new Date(Date.now() - cd);
  const upsertSql = `INSERT INTO x_checks (account_id, kind, checked_at) VALUES ($1,$2,now())
     ON CONFLICT (account_id, kind) DO UPDATE SET checked_at=now()
     WHERE x_checks.checked_at <= $3
     RETURNING checked_at`;
  const runAtomic = async (db: DomainValue) => {
    const claimed = (await db.query(upsertSql, [accountId, kind, cutoff])).rows[0];
    if (claimed) return;
    const prev = (await db.query(
      'SELECT checked_at FROM x_checks WHERE account_id=$1 AND kind=$2', [accountId, kind])).rows[0];
    const age = prev ? Date.now() - new Date(prev.checked_at).getTime() : 0;
    const mins = Math.max(1, Math.ceil((cd - age) / 60000));
    throw new GameError('verify_cooldown',
      `We just checked with X. Give it ${mins} minute${mins === 1 ? '' : 's'} and try again — do the thing first, then come back.`);
  };
  if (oob) {
    try {
      await runAtomic(oob);
      return;
    } catch (e: DomainValue) {
      if (e instanceof GameError) throw e;
      /* fall through */
    }
  }
  await runAtomic(client);
}

export async function verifySocial(taskId: DomainValue, acct: AccountPersistentRecord) {
  const mode = process.env.SOCIAL_VERIFY_MODE || 'off';
  if (mode === 'trust') {
    if (process.env.NODE_ENV === 'production')
      throw new GameError('verify_unavailable', 'Honor-system verification is disabled in production.');
    return true;
  }
  if (mode !== 'live')
    throw new GameError('verify_unavailable', 'Social verification is not configured on this server yet.');

  if (taskId === 'ob_x') {
    if (!process.env.X_BEARER_TOKEN || !process.env.X_TARGET_USER_ID) throw new GameError('verify_unavailable', 'X verification not configured.');
    if (!acct || acct.auth_provider !== 'x' || !acct.auth_subject) throw new GameError('verify_provider', 'Sign in with X to verify the follow.');
    let next: DomainValue = null;
    const deadline = Date.now() + X_FOLLOW_TOTAL_TIMEOUT_MS;
    for (let page = 0; page < xFollowPages(); page++) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new GameError('verify_busy', 'X is not answering right now — try again in a minute. Nothing is lost.');
      }
      const u = new URL(`https://api.x.com/2/users/${encodeURIComponent(String(acct.auth_subject))}/following`);
      u.searchParams.set('max_results', '1000');
      if (next) u.searchParams.set('pagination_token', next);
      const res = await xfetch(u, {
        headers: { authorization: `Bearer ${process.env.X_BEARER_TOKEN}` },
        timeoutMs: Math.min(X_TIMEOUT_MS, remainingMs),
      });
      if (!res.ok) throw new GameError('verify_failed', 'X could not confirm the follow right now.');
      const data = await res.json().catch(() => ({}));
      if ((data.data || []).some((x: DomainValue) => x.id === process.env.X_TARGET_USER_ID)) return true;
      next = data.meta?.next_token;
      if (!next) break;
    }
    throw new GameError('verify_failed', 'Follow not found.');
  }
  throw new GameError('bad_task', 'Unknown social task.');
}

export async function requireLinkedXIdentity(ctx: DomainValue = {}) {
  if (!ctx.client || !ctx.accountId)
    throw new GameError('verify_provider', 'Link and sign in with X before claiming a social reward.');
  const acc = (await ctx.client.query(
    'SELECT auth_provider, auth_subject FROM accounts WHERE id=$1', [ctx.accountId])).rows[0];
  if (!acc || acc.auth_provider !== 'x' || !acc.auth_subject)
    throw new GameError('verify_provider', 'Link and sign in with X before claiming a social reward.');
  return String(acc.auth_subject);
}

const normalizedProofText = (text: DomainValue) => String(text || '').normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const canonicalShareUrl = (raw: DomainValue) => {
  let url: DomainValue;
  try { url = new URL(String(raw || '')); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  url.hash = '';
  url.hostname = url.hostname.toLowerCase();
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  url.search = new URLSearchParams([...url.searchParams.entries()].sort()).toString();
  return url.href;
};
const matchesLegacyReferralUrl = (raw: DomainValue, baseRaw: DomainValue) => {
  let url: DomainValue, base: DomainValue;
  try { url = new URL(String(raw || '')); base = new URL(String(baseRaw || '')); }
  catch { return false; }
  if (!['http:', 'https:'].includes(url.protocol) || url.origin.toLowerCase() !== base.origin.toLowerCase())
    return false;
  const basePath = base.pathname.replace(/\/+$/, '');
  const prefix = `${basePath}/u/`;
  if (!url.pathname.startsWith(prefix) || url.pathname.length <= prefix.length) return false;
  let code: DomainValue;
  try { code = decodeURIComponent(url.pathname.slice(prefix.length)); } catch { return false; }
  const params = [...url.searchParams.entries()];
  return params.length === 1 && params[0][0] === 'ref' && params[0][1] === code;
};

function verifyPostContract(post: DomainValue, contract: DomainValue) {
  if (!contract) return;
  const registeredAt = new Date(contract.registeredAt).getTime();
  const createdAt = new Date(post.created_at).getTime();
  if (!Number.isFinite(registeredAt) || !Number.isFinite(createdAt)
      || createdAt < registeredAt - SOCIAL_POST_REGISTRATION_LOOKBACK_MS
      || createdAt > registeredAt + SOCIAL_POST_CLOCK_SKEW_MS)
    throw new GameError('proof_stale', 'Use the fresh OMERTÀ post you made for this registration.');
  const text = normalizedProofText(post.text);
  const expectedText = normalizedProofText(contract.expectedText);
  const exactShareText = expectedText && (text === expectedText || text.startsWith(`${expectedText} `));
  const expectedUrl = canonicalShareUrl(contract.expectedUrl);
  const sharedRawUrls = (post.entities?.urls || [])
    .flatMap((url: DomainValue) => [url.expanded_url, url.unwound_url]).filter(Boolean);
  const exactUrl = expectedUrl && sharedRawUrls.map(canonicalShareUrl).includes(expectedUrl);
  const legacyUrl = !contract.expectedUrl && sharedRawUrls.some(
    (url: DomainValue) => matchesLegacyReferralUrl(url, contract.expectedBaseUrl));
  if (!exactShareText || (!exactUrl && !legacyUrl))
    throw new GameError('proof_mismatch', 'That post does not contain the OMERTÀ share text for this task.');
}

async function verifyNormalizedPostUp(normalized: DomainValue, ctx: DomainValue, requireLinkedIdentity: DomainValue) {
  let wantAuthor: DomainValue = null;
  if (requireLinkedIdentity) wantAuthor = await requireLinkedXIdentity(ctx);
  else if (ctx.client && ctx.accountId) {
    const acc = (await ctx.client.query(
      'SELECT auth_provider, auth_subject FROM accounts WHERE id=$1', [ctx.accountId])).rows[0];
    if (acc?.auth_provider === 'x' && acc.auth_subject) wantAuthor = String(acc.auth_subject);
  }
  const fields = ['author_id'];
  if (ctx.proofContract) fields.push('text', 'created_at', 'entities');
  const url = `https://api.x.com/2/tweets/${normalized.id}?tweet.fields=${fields.join(',')}`;
  const res = await xfetch(url, { headers: { authorization: `Bearer ${process.env.X_BEARER_TOKEN}` } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.data || j.errors) throw new GameError('post_gone', 'That post is gone — it has to stand to pay.');
  if (wantAuthor && String(j.data.author_id || '') !== wantAuthor)
    throw new GameError('not_your_post', "That post has to come from your linked X account to pay.");
  verifyPostContract(j.data, ctx.proofContract);
  return true;
}

export async function verifyPostUp(proof: DomainValue, ctx: DomainValue = {}) {
  const mode = process.env.SOCIAL_VERIFY_MODE || 'off';
  if (mode === 'trust') {
    if (process.env.NODE_ENV === 'production')
      throw new GameError('verify_unavailable', 'Honor-system verification is disabled in production.');
    return true;
  }
  if (mode !== 'live') throw new GameError('verify_unavailable', 'Social verification is not configured on this server yet.');
  if (!process.env.X_BEARER_TOKEN) throw new GameError('verify_unavailable', 'X verification not configured.');
  const normalized = normalizeSocialPostProof(proof);
  if (!normalized) throw new GameError('need_proof', 'Register the share with a link to your post so it can be verified.');
  return verifyNormalizedPostUp(normalized, ctx, true);
}

export async function verifyLegacyPostUp(proof: DomainValue, ctx: DomainValue = {}) {
  const mode = process.env.SOCIAL_VERIFY_MODE || 'off';
  if (mode === 'trust') {
    if (process.env.NODE_ENV === 'production')
      throw new GameError('verify_unavailable', 'Honor-system verification is disabled in production.');
    return true;
  }
  if (mode !== 'live') throw new GameError('verify_unavailable', 'Social verification is not configured on this server yet.');
  if (!process.env.X_BEARER_TOKEN) throw new GameError('verify_unavailable', 'X verification not configured.');
  const normalized = normalizeLegacySocialPostProof(proof);
  if (!normalized) throw new GameError('need_proof', 'Register the share with a link to your post so it can be verified.');
  return verifyNormalizedPostUp(normalized, ctx, true);
}

const GROWTH_TWEET_LOOKBACK_MS = 60 * 60 * 1000;
const ALLOWED_GROWTH_PATHS = ['/u/', '/path/', '/beef/', '/rivalry/', '/warrant/'];

function matchesGrowthReferralUrl(raw: DomainValue, baseRaw: DomainValue, validRefs: string[]) {
  let url: URL, base: URL;
  try {
    url = new URL(String(raw || ''));
    base = new URL(String(baseRaw || 'https://www.omerta.fun'));
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  const normHost = (host: string) => host.toLowerCase().replace(/^www\./, '');
  if (url.protocol !== base.protocol || url.port !== base.port || normHost(url.hostname) !== normHost(base.hostname)) {
    return false;
  }
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const okPath = path === '/' || ALLOWED_GROWTH_PATHS.some((prefix) => path.startsWith(prefix) && path.length > prefix.length);
  if (!okPath) return false;
  const ref = String(url.searchParams.get('ref') || '').trim().toLowerCase();
  if (!ref) return false;
  return validRefs.some((r) => r && r.toLowerCase() === ref);
}

export async function verifyGrowthTweet(proof: DomainValue, ctx: DomainValue = {}) {
  const mode = process.env.SOCIAL_VERIFY_MODE || 'off';
  if (mode === 'trust') {
    if (process.env.NODE_ENV === 'production')
      throw new GameError('verify_unavailable', 'Honor-system verification is disabled in production.');
    return { ok: true, id: null, normalized: null };
  }
  if (mode !== 'live') throw new GameError('verify_unavailable', 'Social verification is not configured on this server yet.');
  if (!process.env.X_BEARER_TOKEN) throw new GameError('verify_unavailable', 'X verification not configured.');
  const normalized = normalizeSocialPostProof(proof);
  if (!normalized) throw new GameError('need_proof', 'Paste a link to your X post so we can verify it.');
  const wantAuthor = await requireLinkedXIdentity(ctx);
  const url = `https://api.x.com/2/tweets/${normalized.id}?tweet.fields=author_id,text,created_at,entities`;
  const res = await xfetch(url, { headers: { authorization: `Bearer ${process.env.X_BEARER_TOKEN}` } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.data || j.errors) throw new GameError('post_gone', 'That post is gone — it has to stand to pay.');
  if (String(j.data.author_id || '') !== wantAuthor) {
    throw new GameError('not_your_post', 'That post has to come from your linked X account to trigger the boost.');
  }
  const now = Date.now();
  const createdAt = new Date(j.data.created_at).getTime();
  if (!Number.isFinite(createdAt) || createdAt < now - GROWTH_TWEET_LOOKBACK_MS || createdAt > now + SOCIAL_POST_CLOCK_SKEW_MS) {
    throw new GameError('proof_stale', 'Post must be fresh (within the last hour) to trigger a street boost.');
  }
  const handle = String(ctx.xHandle || 'OmertaOnRH').replace(/^@/, '');
  const escapedHandle = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasHandle = new RegExp(`(?:^|[^a-z0-9_])@${escapedHandle}(?=$|[^a-z0-9_])`, 'i').test(String(j.data.text || ''));
  const validRefs = [ctx.characterName, ctx.refCode].map((v) => String(v || '').trim()).filter(Boolean);
  const sharedRawUrls = (j.data.entities?.urls || [])
    .flatMap((entry: DomainValue) => [entry?.expanded_url, entry?.unwound_url])
    .filter(Boolean);
  const hasRefUrl = sharedRawUrls.some((rawUrl: DomainValue) =>
    matchesGrowthReferralUrl(rawUrl, ctx.gameUrl || 'https://www.omerta.fun', validRefs));
  if (!hasHandle || !hasRefUrl) {
    throw new GameError('proof_mismatch', `Include @${handle} and your OMERTÀ referral link in your X post to trigger the boost.`);
  }
  return { ok: true, id: normalized.id, normalized };
}
