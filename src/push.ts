import type { DbPool, DomainRow, DomainValue } from './types.ts';
// src/push.js — WEB PUSH (so a returning player learns what happened while away, tab closed).
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import webpush from 'web-push';
import { GameError } from './game.ts';
import { dailyCaperSeedOf } from './caper.ts';
import { businessOf, heistJobOf, primeTimeOf, weekOf } from './rules.ts';
import { uid } from './social/shared.ts';

function parseIpv4(raw: string): [number, number, number, number] | null {
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out.push(n);
  }
  return [out[0], out[1], out[2], out[3]];
}

function isPrivateIpv4(o: readonly [number, number, number, number]): boolean {
  return o[0] === 0 || o[0] === 127 || o[0] === 10 || o[0] >= 224
    || (o[0] === 172 && o[1] >= 16 && o[1] <= 31)
    || (o[0] === 192 && o[1] === 168)
    || (o[0] === 169 && o[1] === 254)
    || (o[0] === 100 && o[1] >= 64 && o[1] <= 127)
    // RFC 6890 special-use / 6to4 anycast / benchmark / documentation ranges
    || (o[0] === 192 && o[1] === 0 && (o[2] === 0 || o[2] === 2))
    || (o[0] === 192 && o[1] === 88 && o[2] === 99)
    || (o[0] === 198 && (o[1] === 18 || o[1] === 19))
    || (o[0] === 198 && o[1] === 51 && o[2] === 100)
    || (o[0] === 203 && o[1] === 0 && o[2] === 113);
}

function parseIpv6ToBigInt(raw: string): bigint | null {
  if (!raw || raw.includes('%')) return null; // fail closed on empty or zone-qualified IPv6
  const halves = raw.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string, allowEmbeddedV4: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (!allowEmbeddedV4 || i !== tokens.length - 1) return null;
        const v4 = parseIpv4(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };
  let groups: number[];
  if (halves.length === 1) {
    const parsed = parseSide(halves[0], true);
    if (!parsed || parsed.length !== 8) return null;
    groups = parsed;
  } else {
    const left = parseSide(halves[0], false);
    const right = parseSide(halves[1], true);
    if (!left || !right || left.length + right.length >= 8) return null;
    const fill = 8 - left.length - right.length;
    groups = [...left, ...new Array<number>(fill).fill(0), ...right];
  }
  let val = 0n;
  for (const h of groups) val = (val << 16n) | BigInt(h);
  return val;
}

const IPV6_BLOCKED_CIDRS: ReadonlyArray<readonly [bigint, number]> = [
  [0x00000000000000000000000000000000n, 96],  // ::/96 (covers ::/128, ::1/128, deprecated IPv4-compatible ::w.x.y.z)
  [0x0000000000000000ffff000000000000n, 96],  // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated)
  [0x0064ff9b000000000000000000000000n, 96],  // 64:ff9b::/96 (RFC 6052 NAT64 well-known prefix)
  [0x0064ff9b000100000000000000000000n, 48],  // 64:ff9b:1::/48 (RFC 8215 NAT64 local-use prefix)
  [0x01000000000000000000000000000000n, 64],  // 100::/64 (RFC 6666 discard-only)
  [0x20010000000000000000000000000000n, 32],  // 2001::/32 (RFC 4380 Teredo tunneling)
  [0x20010002000000000000000000000000n, 48],  // 2001:2::/48 (RFC 5180 benchmarking)
  [0x20010010000000000000000000000000n, 28],  // 2001:10::/28 (RFC 4843 deprecated ORCHID)
  [0x20010020000000000000000000000000n, 28],  // 2001:20::/28 (RFC 7343 ORCHIDv2)
  [0x20010db8000000000000000000000000n, 32],  // 2001:db8::/32 (RFC 3849 documentation)
  [0x20020000000000000000000000000000n, 16],  // 2002::/16 (RFC 3056 6to4 tunneling)
  [0x3fff0000000000000000000000000000n, 20],  // 3fff::/20 (RFC 9637 documentation)
  [0xfc000000000000000000000000000000n, 7],   // fc00::/7 (RFC 4193 unique local addresses)
  [0xfe800000000000000000000000000000n, 10],  // fe80::/10 (RFC 4291 link-local)
  [0xfec00000000000000000000000000000n, 10],  // fec0::/10 (RFC 3879 deprecated site-local)
  [0xff000000000000000000000000000000n, 8],   // ff00::/8 (RFC 4291 multicast)
];

function inCidr6(addr: bigint, prefix: bigint, prefixLen: number): boolean {
  const shift = BigInt(128 - prefixLen);
  return (addr >> shift) === (prefix >> shift);
}

export function isPrivateAddr(ip: DomainValue) {
  const s = String(ip ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!s) return true;
  if (s.includes(':')) {
    const addr = parseIpv6ToBigInt(s);
    if (addr === null) return true; // malformed IPv6 fails closed
    // IPv4-mapped IPv6 (::ffff:0:0/96): recurse on embedded IPv4 address
    if (inCidr6(addr, 0x00000000000000000000ffff00000000n, 96)) {
      const v4 = Number(addr & 0xffffffffn);
      return isPrivateIpv4([(v4 >>> 24) & 255, (v4 >>> 16) & 255, (v4 >>> 8) & 255, v4 & 255]);
    }
    for (const [prefix, len] of IPV6_BLOCKED_CIDRS) {
      if (inCidr6(addr, prefix, len)) return true;
    }
    return false;
  }
  const o = parseIpv4(s);
  if (!o) return true; // not clean IPv4 -> refuse
  return isPrivateIpv4(o);
}

let configured = false;
export function initPush() {
  const pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  const subj = process.env.VAPID_SUBJECT || 'mailto:ops@omerta.fun';
  configured = false;
  if (pub && priv) { try { webpush.setVapidDetails(subj, pub, priv); configured = true; } catch { configured = false; } }
  return configured;
}
export const pushConfigured = () => configured;
export const pushPublicKey = () => (configured ? process.env.VAPID_PUBLIC_KEY || null : null);

export const PUSH_TITLES: DomainValue = {
  whacked: 'You were killed',
  indicted: 'The Bureau indicted you',
  bounty_on_you: 'A contract is out on you',
  sacked: 'You took over their front',
  extortion: "You're being extorted",
  protege_attacked: 'Your protégé needs you',
  npc_aggression: 'An outfit opened hostilities',
  loan_defaulted: 'A debt has come due',
  robbed: 'Your business was hit',
  car_stolen: 'Your car was stolen',
  convoy_arrived: 'Your convoy made port',
  kitchen_ready: 'Kitchen batch ready to collect',
  boat_arrived: 'Your boat returned to port',
  heist_ready: 'Crew heist is ready to roll',
  till_capped: 'Business register is full',
  streak_at_risk: 'Keep your street streak alive',
  prime_time: 'Prime Time just opened in the city',
  front_cooling: 'A business front is about to go cold',
  crew_idle_wages: 'Your Kitchen crew is draining wages with no stash',
  sunday_wire: 'The Sunday Wire — the city kept moving',
  outbid: 'You were outbid at auction',
  market_outbid: 'You were outbid on the Black Market',
  daily_caper_reset: 'Fresh Daily Caper seed is live',
  nerve_full_rested: 'Full nerve & Rested 2× Respect ready',
  caper_ghost_beaten: 'Someone topped your Daily Caper score',
};

function bodyFor(type: DomainValue, p: DomainValue) {
  switch (type) {
    case 'whacked': return `${p.from || p.by || 'Someone'} put you in the ground — your heir is up.`;
    case 'indicted': return 'The clock is ticking — square it or stand trial.';
    case 'bounty_on_you': return p.amount
      ? `$${Number(p.amount).toLocaleString('en-US')} on your head. Lie low or square your name.`
      : `There's a price on your head. Lie low or square your name.`;
    case 'sacked': return `You seized ${p.name || 'a front'} off ${p.from || 'them'} — the ${p.kind || 'business'} is yours.`;
    case 'extortion': return `${p.from || 'Someone'} wants a cut — pay up or expose it.`;
    case 'protege_attacked': return `${p.protege || 'Your protégé'} got ${p.what || 'hit'} by ${p.from || 'someone'}.`;
    case 'npc_aggression': return `${p.family || 'An outfit'} sent their guns at your family.`;
    case 'loan_defaulted': return 'You defaulted — the shark is collecting.';
    case 'robbed': return `${p.from || 'Someone'} hit the register at your ${p.kind || 'business'}.`;
    case 'car_stolen': return `${p.from || 'Someone'} stole your ${p.model || 'ride'}.`;
    case 'convoy_arrived': return `Your freight convoy arrived${p.to ? ` at ${p.to}` : ''} — collect the payout before rivals notice.`;
    case 'kitchen_ready': return `Your ${p.drug || 'product'} cook finished — bag it and put the crew back to work.`;
    case 'boat_arrived': return `Your ${p.boat || 'vessel'} docked — unload the cargo at the Port.`;
    case 'heist_ready': return `Every seat on ${p.job || 'the score'} is filled — pull the trigger.`;
    case 'till_capped': return `Your ${p.kind || 'front'} hit its 24h cash cap — empty the register so income keeps flowing.`;
    case 'streak_at_risk': return 'Check in before the day turns over to protect your streak multiplier.';
    case 'prime_time': return `${p.label || 'Prime Time'} is live for the next hour — bonus payouts on the street.`;
    case 'front_cooling': return `Your ${p.kind || 'front'} has unpaid upkeep and goes cold in under 24h — pay the pad to keep it running.`;
    case 'crew_idle_wages': return `Your Kitchen crew is burning wages with an empty stash — cook a batch or lay them off.`;
    case 'sunday_wire': return `Your fronts and city standings moved while you were away${p.fronts ? ` (${p.fronts} front${p.fronts === 1 ? '' : 's'} waiting)` : ''} — check The Book and collect.`;
    case 'outbid': return `Someone beat your bid on ${p.name || 'an auction lot'}${p.by ? ` at ${p.by} $OMR` : ''} — your escrow was refunded.`;
    case 'market_outbid': return p.buyNow
      ? 'A Black Market listing you bid on was bought out — your escrow was refunded.'
      : `Someone topped your Black Market bid${p.bid ? ` at $${Number(p.bid).toLocaleString('en-US')}` : ''} — your cash is back in pocket.`;
    case 'daily_caper_reset': return p.ghostName && p.ghostScore
      ? `Seed ${p.seedCode || 'today'} is live — beat ${p.ghostName}'s ${Number(p.ghostScore).toLocaleString('en-US')}-pt ghost in 60 seconds.`
      : `Today's Daily Caper seed${p.seedCode ? ` (${p.seedCode})` : ''} is open — 5 stops, 60 seconds.`;
    case 'nerve_full_rested': return 'Your nerve is topped off and Rested 2× Respect is banked — drop in for a quick street run.';
    case 'caper_ghost_beaten': return p.byName && p.score
      ? `${p.byName} posted ${Number(p.score).toLocaleString('en-US')} pts on CAPER-${p.seedCode || 'today'} — reclaim the board.`
      : `Someone topped your score on today's Daily Caper — run it back and reclaim the board.`;
    default: return 'Something happened in the city.';
  }
}

interface PinnedPushAddr {
  address: string;
  family: 4 | 6;
}

async function resolvePinnedPushEndpoint(endpoint: DomainValue, { requireResolved = false } = {}): Promise<{ host: string; addrs: PinnedPushAddr[] } | null> {
  let host = '';
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    if (u.port && u.port !== '443') return null;
    host = u.hostname;
  } catch { return null; }
  const bare = host.replace(/^\[|\]$/g, '');
  const normalizedHost = bare.toLowerCase().replace(/\.+$/, '');
  const isIpLiteral = net.isIP(bare) !== 0
    || bare.includes(':')
    || /^\d+\.\d+\.\d+\.\d+$/.test(bare)
    || /^\d+$/.test(normalizedHost)
    || /^0x[0-9a-f]+$/i.test(normalizedHost);
  if (isIpLiteral) return null;
  if (!normalizedHost || !normalizedHost.includes('.') || normalizedHost === 'localhost' || normalizedHost.endsWith('.localhost')
    || normalizedHost.endsWith('.local') || normalizedHost.endsWith('.internal') || normalizedHost.endsWith('.home.arpa')) return null;
  try {
    const rawAddrs = await dns.lookup(host, { all: true });
    if (!rawAddrs.length || rawAddrs.some((a: DomainValue) => isPrivateAddr(a.address))) return null;
    const addrs: PinnedPushAddr[] = rawAddrs.map((a: DomainValue) => ({
      address: String(a.address),
      family: Number(a.family) === 6 ? 6 : 4,
    }));
    return { host: normalizedHost, addrs };
  } catch {
    if (process.env.NODE_ENV === 'production' || requireResolved) return null;
    /* In dev/test without external DNS (e.g. push.example), fall back to the literal guard on subscribe */
    return { host: normalizedHost, addrs: [] };
  }
}

// ── "MAY WE POST TO THIS ENDPOINT?" — ONE implementation, asked TWICE (bulletproof audit, SSRF) ──
export async function endpointAllowed(endpoint: DomainValue) {
  return Boolean(await resolvePinnedPushEndpoint(endpoint, { requireResolved: false }));
}

function createPinnedPushAgent(expectedHost: string, pinnedAddrs: PinnedPushAddr[]): https.Agent {
  const lookup: net.LookupFunction = (hostname, options, callback) => {
    const normalized = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
    if (normalized !== expectedHost || !pinnedAddrs.length) {
      callback(Object.assign(new Error('Pinned DNS host mismatch'), { code: 'ENOTFOUND' }), '', 4);
      return;
    }
    const opts = typeof options === 'object' && options !== null ? options : {};
    const matching = opts.family === 4 || opts.family === 6
      ? pinnedAddrs.filter((a) => a.family === opts.family)
      : pinnedAddrs;
    const chosen = matching.length ? matching : pinnedAddrs;
    if (opts.all) {
      callback(null, chosen.map((a) => ({ address: a.address, family: a.family })));
      return;
    }
    callback(null, chosen[0].address, chosen[0].family);
  };
  return new https.Agent({ keepAlive: false, lookup });
}

const MAX_PUSH_SUBS_PER_ACCOUNT = 5;
export async function saveSubscription(pool: DbPool, accountId: DomainValue, sub: DomainValue) {
  const endpoint = typeof sub?.endpoint === 'string' ? sub.endpoint.trim() : '';
  const p256dh = typeof sub?.keys?.p256dh === 'string' ? sub.keys.p256dh.trim() : '';
  const auth = typeof sub?.keys?.auth === 'string' ? sub.keys.auth.trim() : '';
  if (!endpoint || endpoint.length > 2048 || !p256dh || p256dh.length > 512 || !auth || auth.length > 512) {
    throw new GameError('bad_sub', 'Invalid push subscription.');
  }
  if (!(await endpointAllowed(endpoint))) throw new GameError('bad_sub', 'Invalid push subscription.');
  const run = async (db: DomainValue, inTx: boolean) => {
    if (inTx) {
      await db.query("SELECT pg_advisory_xact_lock(hashtext('push_sub:' || $1::text))", [accountId]);
    }
    const existing = (await db.query(
      'SELECT endpoint FROM push_subscriptions WHERE account_id=$1',
      [accountId],
    )).rows;
    if (existing.length >= MAX_PUSH_SUBS_PER_ACCOUNT && !existing.some((r: DomainValue) => r.endpoint === endpoint)) {
      throw new GameError('max_subs', `You can keep at most ${MAX_PUSH_SUBS_PER_ACCOUNT} push devices per account.`);
    }
    // R4-H8-001: On a shared browser after logout, the Service Worker reuses the device's push
    // endpoint for the newly signed-in account. Cleanly replace ownership + cryptographic keys so
    // the prior account stops receiving pushes on this device without leaking cross-account state.
    const saved = (await db.query(
      `INSERT INTO push_subscriptions (id, account_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (endpoint) DO UPDATE SET id=$1, account_id=$2, p256dh=$4, auth=$5, created_at=now()
         RETURNING id`,
      [uid(), accountId, endpoint, p256dh, auth],
    )).rows;
    if (!saved.length) {
      throw new GameError('bad_sub', 'Invalid push subscription.');
    }
  };
  if (typeof (pool as DomainValue).connect === 'function') {
    const client = await (pool as DomainValue).connect();
    try {
      await client.query('BEGIN');
      await run(client, true);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  } else {
    await run(pool, false);
  }
  return { ok: true, subscribed: true };
}
export async function removeSubscription(pool: DbPool, accountId: DomainValue, endpoint: DomainValue) {
  if (endpoint) await pool.query('DELETE FROM push_subscriptions WHERE account_id=$1 AND endpoint=$2', [accountId, endpoint]);
  else await pool.query('DELETE FROM push_subscriptions WHERE account_id=$1', [accountId]);
  return { ok: true, subscribed: false };
}

const DISCORD_WEBHOOK_RE = /^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\/\d{15,24}\/[A-Za-z0-9._-]{20,160}$/;
const TELEGRAM_BOT_TOKEN_RE = /^\d{6,16}:[A-Za-z0-9_-]{20,80}$/;
const TELEGRAM_CHAT_ID_RE = /^-?\d{4,20}$/;

function maskChannelEndpoint(kind: string, endpoint: string, target?: string | null) {
  if (kind === 'telegram') {
    const t = String(target || '');
    return `telegram:chat:${t.length > 4 ? `***${t.slice(-4)}` : '***'}`;
  }
  const tail = String(endpoint || '').slice(-6);
  return `discord:webhook:...${tail}`;
}

export async function listAlertChannels(pool: DbPool, accountId: DomainValue) {
  const rows = (await pool.query(
    'SELECT kind, endpoint, target, enabled, created_at FROM alert_channels WHERE account_id=$1 ORDER BY kind',
    [accountId],
  )).rows;
  return {
    channels: rows.map((r: DomainValue) => ({
      kind: r.kind,
      enabled: !!r.enabled,
      masked: maskChannelEndpoint(String(r.kind), String(r.endpoint), r.target),
      createdAt: r.created_at,
    })),
    supported: ['discord', 'telegram'],
  };
}

export async function saveAlertChannel(pool: DbPool, accountId: DomainValue, body: DomainValue = {}) {
  const kind = String(body?.kind || '').trim().toLowerCase();
  if (kind === 'discord') {
    const webhookUrl = String(body?.webhookUrl || body?.url || '').trim();
    if (!DISCORD_WEBHOOK_RE.test(webhookUrl) || !(await endpointAllowed(webhookUrl))) {
      throw new GameError('bad_channel', 'Supply a valid https://discord.com/api/webhooks/... URL.');
    }
    await pool.query(
      `INSERT INTO alert_channels (id, account_id, kind, endpoint, target, enabled)
       VALUES ($1,$2,'discord',$3,NULL,true)
       ON CONFLICT (account_id, kind) DO UPDATE SET endpoint=$3, target=NULL, enabled=true`,
      [uid(), accountId, webhookUrl],
    );
    return { ok: true, kind: 'discord', enabled: true, masked: maskChannelEndpoint('discord', webhookUrl) };
  }
  if (kind === 'telegram') {
    const botToken = String(body?.botToken || '').trim();
    const chatId = String(body?.chatId || '').trim();
    if (!TELEGRAM_BOT_TOKEN_RE.test(botToken) || !TELEGRAM_CHAT_ID_RE.test(chatId)) {
      throw new GameError('bad_channel', 'Supply a valid Telegram botToken and numeric chatId.');
    }
    const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`;
    await pool.query(
      `INSERT INTO alert_channels (id, account_id, kind, endpoint, target, enabled)
       VALUES ($1,$2,'telegram',$3,$4,true)
       ON CONFLICT (account_id, kind) DO UPDATE SET endpoint=$3, target=$4, enabled=true`,
      [uid(), accountId, endpoint, chatId],
    );
    return { ok: true, kind: 'telegram', enabled: true, masked: maskChannelEndpoint('telegram', endpoint, chatId) };
  }
  throw new GameError('bad_channel', 'Supported alert channels: discord, telegram.');
}

export async function removeAlertChannel(pool: DbPool, accountId: DomainValue, kind: DomainValue) {
  const k = String(kind || '').trim().toLowerCase();
  if (k && k !== 'discord' && k !== 'telegram') {
    throw new GameError('bad_channel', 'Supported alert channels: discord, telegram.');
  }
  if (k) await pool.query('DELETE FROM alert_channels WHERE account_id=$1 AND kind=$2', [accountId, k]);
  else await pool.query('DELETE FROM alert_channels WHERE account_id=$1', [accountId]);
  return { ok: true, removed: k || 'all' };
}

let deliver = async (pool: DbPool, sub: DomainValue, payload: DomainValue) => {
  const pinned = await resolvePinnedPushEndpoint(sub.endpoint, { requireResolved: true });
  if (!pinned || !pinned.addrs.length) return false;
  const agent = createPinnedPushAgent(pinned.host, pinned.addrs);
  try {
    await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, { timeout: 8_000, agent });
    return true;
  } catch (e: DomainValue) {
    const code = e && e.statusCode;
    if (code === 404 || code === 410) await pool.query('DELETE FROM push_subscriptions WHERE endpoint=$1', [sub.endpoint]).catch(() => {});
    return false;
  } finally {
    agent.destroy();
  }
};
export function __setDeliver(fn: DomainValue) { deliver = fn; }   // test seam only

let deliverChannel = async (pool: DbPool, channel: DomainValue, title: string, body: string) => {
  try {
    const text = `**OMERTÀ — ${title}**\n${body}`;
    const payload = channel.kind === 'telegram'
      ? { chat_id: channel.target, text: `OMERTÀ — ${title}\n${body}`, disable_web_page_preview: true }
      : { content: text, allowed_mentions: { parse: [] } };
    const res = await fetch(channel.endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify(payload),
    });
    if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410
      || (channel.kind === 'telegram' && res.status === 400)) {
      await pool.query('UPDATE alert_channels SET enabled=false WHERE id=$1', [channel.id]).catch(() => {});
    }
    return Boolean(res.ok);
  } catch { /* best-effort: never stall the worker */ return false; }
};
export function __setChannelDeliver(fn: DomainValue) { deliverChannel = fn; }   // test seam only

async function pushToAccount(pool: DbPool, accountId: DomainValue, title: DomainValue, body: DomainValue, url: DomainValue) {
  const acct = (await pool.query('SELECT status FROM accounts WHERE id=$1', [accountId])).rows[0] as { status?: string } | undefined;
  if (!acct || acct.status !== 'active') return 0;
  let sent = 0;
  if (configured) {
    const subs = (await pool.query(
      'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE account_id=$1 LIMIT $2',
      [accountId, MAX_PUSH_SUBS_PER_ACCOUNT],
    )).rows;
    if (subs.length) {
      const payload = JSON.stringify({ title, body, url: url || '/' });
      const results = await Promise.allSettled(subs.map(async (s: DomainValue) => {
        if (!(await endpointAllowed(s.endpoint))) return 0;
        return (await deliver(pool, s, payload)) === false ? 0 : 1;
      }));
      for (const r of results) if (r.status === 'fulfilled') sent += r.value;
    }
  }
  const channels = (await pool.query(
    'SELECT id, kind, endpoint, target FROM alert_channels WHERE account_id=$1 AND enabled LIMIT 5',
    [accountId],
  )).rows;
  const chResults = await Promise.allSettled(channels.map(async (ch: DomainValue) => {
    if (ch.kind === 'discord' && (!DISCORD_WEBHOOK_RE.test(String(ch.endpoint)) || !(await endpointAllowed(ch.endpoint)))) return 0;
    if (ch.kind === 'telegram' && !String(ch.endpoint || '').startsWith('https://api.telegram.org/bot')) return 0;
    return (await deliverChannel(pool, ch, String(title || 'OMERTÀ'), String(body || ''))) === false ? 0 : 1;
  }));
  for (const r of chResults) if (r.status === 'fulfilled') sent += r.value;
  return sent;
}

export function urlForPush(claimed: DomainValue): string {
  if (!Array.isArray(claimed) || claimed.length !== 1) return '/?tab=start';
  const n = claimed[0];
  let p: DomainRow = {};
  try { p = typeof n?.payload === 'string' ? JSON.parse(n.payload) : (n?.payload || {}); } catch { p = {}; }
  switch (String(n?.type || '')) {
    case 'daily_caper_reset':
    case 'caper_ghost_beaten': {
      const seed = typeof p.seedCode === 'string' && /^[A-Z0-9]{6}$/i.test(p.seedCode.trim())
        ? p.seedCode.trim().toUpperCase()
        : '';
      return seed ? `/?tab=start&caper=${encodeURIComponent(seed)}&caperAuto=1` : '/?tab=start&caperAuto=1';
    }
    case 'nerve_full_rested':
      return '/?tab=streets';
    case 'kitchen_ready':
    case 'crew_idle_wages':
      return '/?tab=kitchen';
    case 'till_capped':
    case 'front_cooling':
    case 'robbed':
    case 'sacked':
      return '/?tab=empire';
    case 'convoy_arrived':
    case 'heist_ready':
      return '/?tab=scores';
    case 'boat_arrived':
      return '/?tab=port';
    case 'whacked':
    case 'bounty_on_you':
    case 'extortion':
    case 'protege_attacked':
    case 'npc_aggression':
      return '/?tab=pvp';
    case 'car_stolen':
      return '/?tab=garage';
    case 'indicted':
      return '/?tab=law';
    case 'loan_defaulted':
      return '/?tab=loans';
    case 'outbid':
    case 'market_outbid':
      return '/?tab=market';
    case 'streak_at_risk':
    case 'prime_time':
    case 'sunday_wire':
    default:
      return '/?tab=start';
  }
}

function digest(claimed: DomainValue) {
  if (claimed.length === 1) {
    const n = claimed[0]; let p: DomainRow = {}; try { p = JSON.parse(n.payload); } catch { /* keep {} */ }
    return { title: PUSH_TITLES[n.type] || 'OMERTÀ', body: bodyFor(n.type, p) };
  }
  const heads: DomainValue[] = [];
  for (const n of claimed) { const t = PUSH_TITLES[n.type]; if (t && !heads.includes(t)) heads.push(t); }
  const shown = heads.slice(0, 3).join(' · ');
  const more = heads.length > 3 ? ` +${heads.length - 3} more` : '';
  return { title: `${claimed.length} things need you`, body: `${shown}${more}. Open OMERTÀ.` };
}

const SUBSCRIBED_ACCOUNTS_SQL = `(SELECT DISTINCT ps.account_id FROM push_subscriptions ps JOIN accounts a ON a.id = ps.account_id AND a.status = 'active' UNION SELECT DISTINCT ac.account_id FROM alert_channels ac JOIN accounts a ON a.id = ac.account_id AND a.status = 'active' WHERE ac.enabled)`;
const ALERT_CHANNEL_ACCOUNTS_SQL = `(SELECT DISTINCT ac.account_id FROM alert_channels ac JOIN accounts a ON a.id = ac.account_id AND a.status = 'active' WHERE ac.enabled)`;

export async function enqueueMaturedPullNotifications(
  pool: DbPool,
  opts: { nowMs?: number; forceCaper?: boolean; includeWebPush?: boolean } = {},
) {
  const activeSubsSql = opts?.includeWebPush === false ? ALERT_CHANNEL_ACCOUNTS_SQL : SUBSCRIBED_ACCOUNTS_SQL;
  const subs = (await pool.query(`SELECT account_id FROM ${activeSubsSql} s LIMIT 1`)).rows;
  if (!subs.length) return 0;
  let inserted = 0;
  const nowMs = Number(opts?.nowMs || Date.now());
  const nowDate = new Date(nowMs);
  const utcHour = nowDate.getUTCHours();
  const today = Math.floor(nowMs / 86400000);

  const readyBatches = (await pool.query(
    `SELECT b.id AS item_id, b.drug_id, c.id AS character_id
       FROM batches b
       JOIN characters c ON c.id = b.character_id AND c.alive
       JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
      WHERE b.done_at <= now()
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.character_id = c.id
             AND n.type = 'kitchen_ready'
             AND n.payload LIKE '%' || b.id || '%'
        )
      LIMIT 100`,
  )).rows;
  for (const r of readyBatches) {
    await pool.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
      [uid(), r.character_id, 'kitchen_ready', JSON.stringify({ batchId: r.item_id, drug: r.drug_id })],
    );
    inserted++;
  }

  const readyConvoys = (await pool.query(
    `SELECT cv.id AS item_id, cv.destination, c.id AS character_id
       FROM convoys cv
       JOIN characters c ON c.id = cv.owner_character AND c.alive
       JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
      WHERE cv.status = 'transit' AND cv.arrives_at <= now()
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.character_id = c.id
             AND n.type = 'convoy_arrived'
             AND n.payload LIKE '%' || cv.id || '%'
        )
      LIMIT 100`,
  )).rows;
  for (const r of readyConvoys) {
    await pool.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
      [uid(), r.character_id, 'convoy_arrived', JSON.stringify({ convoyId: r.item_id, to: r.destination })],
    );
    inserted++;
  }

  const readyBoats = (await pool.query(
    `SELECT bt.id AS item_id, bt.kind, bt.run_route, floor(extract(epoch from bt.run_until))::bigint AS run_epoch, c.id AS character_id
       FROM boats bt
       JOIN characters c ON c.id = bt.character_id AND c.alive
       JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
      WHERE bt.run_until IS NOT NULL AND bt.run_until <= now()
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.character_id = c.id
             AND n.type = 'boat_arrived'
             AND n.payload LIKE '%' || bt.id || ':' || floor(extract(epoch from bt.run_until))::bigint || '%'
        )
      LIMIT 100`,
  )).rows;
  for (const r of readyBoats) {
    const dedupeKey = `${r.item_id}:${r.run_epoch}`;
    await pool.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
      [uid(), r.character_id, 'boat_arrived', JSON.stringify({ key: dedupeKey, boatId: r.item_id, boat: r.kind, route: r.run_route })],
    );
    inserted++;
  }

  // 4) 24-hour capped business registers (`till_capped`) — exclude cold/torched fronts and deduplicate in SQL
  const cappedFronts = (await pool.query(
    `SELECT b.id AS item_id, b.kind, floor(extract(epoch from b.last_collect_at))::bigint AS epoch_s, c.id AS character_id
       FROM businesses b
       JOIN characters c ON c.id = b.character_id AND c.alive
       JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
      WHERE b.last_collect_at <= $1::timestamptz - interval '24 hours'
        AND (b.upkeep_at IS NULL OR b.upkeep_at > now() - interval '72 hours')
        AND (b.torched_until IS NULL OR b.torched_until <= now())
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.character_id = c.id
             AND n.type = 'till_capped'
             AND n.payload LIKE '%' || b.id || ':' || floor(extract(epoch from b.last_collect_at))::bigint || '%'
        )
      LIMIT 100`,
    [nowDate.toISOString()],
  )).rows;
  for (const r of cappedFronts) {
    const dedupeKey = `${r.item_id}:${r.epoch_s}`;
    const bizName = businessOf(r.kind)?.name || r.kind;
    await pool.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
      [uid(), r.character_id, 'till_capped', JSON.stringify({ key: dedupeKey, businessId: r.item_id, kind: bizName })],
    );
    inserted++;
  }

  // 5) Full crew heist rosters (`heist_ready`)
  const planningHeists = (await pool.query(
    `SELECT h.id AS heist_id, h.job, c.id AS character_id, COUNT(m.character_id)::int AS seat_count
       FROM crew_heists h
       JOIN characters c ON c.id = h.leader_character AND c.alive
       JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
       LEFT JOIN crew_heist_members m ON m.heist_id = h.id
      WHERE h.status = 'planning'
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.character_id = c.id
             AND n.type = 'heist_ready'
             AND n.payload LIKE '%' || h.id || '%'
        )
      GROUP BY h.id, h.job, c.id
      HAVING COUNT(m.character_id) >= CASE h.job
        WHEN 'corner' THEN 2
        WHEN 'payroll' THEN 2
        WHEN 'inside' THEN 2
        WHEN 'casino' THEN 4
        WHEN 'fedtrain' THEN 4
        WHEN 'diamond' THEN 4
        WHEN 'museum' THEN 5
        WHEN 'goldvault' THEN 5
        WHEN 'thefed' THEN 5
        ELSE 3
      END
      LIMIT 100`,
  )).rows;
  for (const r of planningHeists) {
    const jobSpec = heistJobOf(r.job);
    const needed = Array.isArray(jobSpec?.roles) && jobSpec.roles.length > 0 ? jobSpec.roles.length : 3;
    if (Number(r.seat_count || 0) < needed) continue;
    await pool.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
      [uid(), r.character_id, 'heist_ready', JSON.stringify({ heistId: r.heist_id, job: jobSpec?.name || r.job })],
    );
    inserted++;
  }

  // 6) Expiring login streaks (including Day-1 → Day-2 rookies) in the final 4 hours of the UTC day (`streak_at_risk`)
  if (utcHour >= 20) {
    const streakKey = `streak:${today}`;
    const atRisk = (await pool.query(
      `SELECT c.id AS character_id, ap.login_streak
         FROM account_persistent ap
         JOIN characters c ON c.account_id = ap.account_id AND c.alive
         JOIN ${activeSubsSql} ps ON ps.account_id = ap.account_id
        WHERE NOT COALESCE(ap.agent_flag, false)
          AND NOT COALESCE(ap.npc_flag, false)
          AND ap.login_day = $1
          AND ap.login_streak >= 1
          AND NOT EXISTS (
            SELECT 1 FROM notifications n
             WHERE n.character_id = c.id
               AND n.type = 'streak_at_risk'
               AND n.payload LIKE $2
          )
        LIMIT 100`,
      [today - 1, `%${streakKey}%`],
    )).rows;
    for (const r of atRisk) {
      await pool.query(
        'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
        [uid(), r.character_id, 'streak_at_risk', JSON.stringify({ key: streakKey, streak: Number(r.login_streak) })],
      );
      inserted++;
    }
  }

  // 7) Live Prime Time opening hour (supports all 3 daily global windows, deduped once per UTC day)
  const pt = primeTimeOf(today);
  const ptHours: number[] = pt ? (Array.isArray(pt.hours) && pt.hours.length ? pt.hours : [pt.hour]) : [];
  if (pt && ptHours.includes(utcHour)) {
    const ptKey = `pt:${today}`;
    const ptLabel = `Prime Time (${String(pt.mechanic || 'the rally').replace(/_/g, ' ')})`;
    const ptSubs = (await pool.query(
      `SELECT c.id AS character_id
         FROM account_persistent ap
         JOIN characters c ON c.account_id = ap.account_id AND c.alive
         JOIN ${activeSubsSql} ps ON ps.account_id = ap.account_id
        WHERE NOT COALESCE(ap.agent_flag, false)
          AND NOT COALESCE(ap.npc_flag, false)
          AND NOT EXISTS (
            SELECT 1 FROM notifications n
             WHERE n.character_id = c.id
               AND n.type = 'prime_time'
               AND n.payload LIKE $1
          )
        LIMIT 100`,
      [`%${ptKey}%`],
    )).rows;
    for (const r of ptSubs) {
      await pool.query(
        'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
        [uid(), r.character_id, 'prime_time', JSON.stringify({ key: ptKey, day: today, label: ptLabel })],
      );
      inserted++;
    }
  }

  // 8) Business fronts approaching cold state (48h–72h unpaid upkeep, `front_cooling`)
  const coolingFronts = (await pool.query(
    `SELECT b.id, b.kind, floor(extract(epoch from b.upkeep_at) / 3600)::bigint AS upkeep_hour, c.id AS character_id
       FROM businesses b
       JOIN characters c ON c.id = b.character_id AND c.alive
       JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
      WHERE b.upkeep_at IS NOT NULL
        AND b.upkeep_at < now() - interval '48 hours'
        AND b.upkeep_at >= now() - interval '72 hours'
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.character_id = c.id
             AND n.type = 'front_cooling'
             AND n.payload LIKE '%cool:' || b.id || ':' || floor(extract(epoch from b.upkeep_at) / 3600)::bigint || '%'
        )
      LIMIT 100`,
  )).rows;
  for (const r of coolingFronts) {
    const key = `cool:${r.id}:${r.upkeep_hour}`;
    await pool.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
      [uid(), r.character_id, 'front_cooling', JSON.stringify({ key, businessId: r.id, kind: r.kind })],
    );
    inserted++;
  }

  // 9) Kitchen crew draining wages with empty stash (`crew_idle_wages`)
  const idleKey = `idlecrew:${today}`;
  const idleCrews = (await pool.query(
    `SELECT c.id AS character_id, c.crew
       FROM characters c
       JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
      WHERE c.alive AND COALESCE(c.crew, 0) > 0
        AND c.crew_paid_at IS NOT NULL
        AND c.crew_paid_at < now() - interval '24 hours'
        AND NOT EXISTS (SELECT 1 FROM stash s WHERE s.character_id = c.id AND s.qty > 0)
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.character_id = c.id
             AND n.type = 'crew_idle_wages'
             AND n.payload LIKE $1
        )
      LIMIT 100`,
    [`%${idleKey}%`],
  )).rows;
  for (const r of idleCrews) {
    await pool.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
      [uid(), r.character_id, 'crew_idle_wages', JSON.stringify({ key: idleKey, crew: Number(r.crew) })],
    );
    inserted++;
  }

  // 10) Weekly Sunday Wire re-engagement digest (Sundays UTC, subscribed humans inactive >48h, once per week)
  if (nowDate.getUTCDay() === 0) {
    const sunKey = `sunday:${weekOf(today)}`;
    const lapsed = (await pool.query(
      `SELECT c.id AS character_id,
              (SELECT COUNT(*) FROM businesses b WHERE b.character_id = c.id) AS fronts
         FROM characters c
         JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
         JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.alive AND NOT c.is_npc AND NOT ap.agent_flag
          AND c.last_accrued_at < now() - interval '48 hours'
          AND c.last_accrued_at > now() - interval '30 days'
          AND NOT EXISTS (
            SELECT 1 FROM notifications n
             WHERE n.character_id = c.id
               AND n.type = 'sunday_wire'
               AND n.payload LIKE $1
          )
        LIMIT 100`,
      [`%${sunKey}%`],
    )).rows;
    for (const r of lapsed) {
      await pool.query(
        'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
        [uid(), r.character_id, 'sunday_wire', JSON.stringify({ key: sunKey, fronts: Number(r.fronts || 0) })],
      );
      inserted++;
    }
  }

  // 11) Daily Caper reset nudge (once per UTC day after 08:00 UTC for subscribed away humans who haven't finished today's seed)
  if (utcHour >= 8 || opts?.forceCaper) {
    const todaySeed = dailyCaperSeedOf(today);
    const caperKey = `caper:${today}`;
    const forceCaper = Boolean(opts?.forceCaper);
    const ghostRow = (await pool.query(
      `SELECT character_name, score FROM daily_caper_runs
        WHERE seed_code = $1 AND status = 'completed' AND score > 0
        ORDER BY is_agent DESC, score DESC LIMIT 1`,
      [todaySeed],
    )).rows[0] as { character_name?: string; score?: number } | undefined;
    const caperTargets = (await pool.query(
      `SELECT c.id AS character_id
         FROM characters c
         JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
         JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.alive AND NOT c.is_npc AND NOT COALESCE(ap.agent_flag, false) AND NOT COALESCE(ap.npc_flag, false)
          AND ($3::boolean OR c.last_accrued_at < now() - interval '2 hours')
          AND NOT EXISTS (
            SELECT 1 FROM daily_caper_runs r
             WHERE r.account_id = c.account_id AND r.seed_code = $1 AND r.status IN ('completed', 'busted')
          )
          AND NOT EXISTS (
            SELECT 1 FROM notifications n
             WHERE n.character_id = c.id
               AND n.type = 'daily_caper_reset'
               AND n.payload LIKE $2
          )
        LIMIT 100`,
      [todaySeed, `%${caperKey}%`, forceCaper],
    )).rows;
    for (const r of caperTargets) {
      await pool.query(
        'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
        [uid(), r.character_id, 'daily_caper_reset', JSON.stringify({
          key: caperKey,
          seedCode: todaySeed,
          ...(ghostRow?.character_name ? { ghostName: ghostRow.character_name, ghostScore: Number(ghostRow.score || 0) } : {}),
        })],
      );
      inserted++;
    }
  }

  // 12) Rookie full nerve & Rested 2× Respect pull (`nerve_full_rested`, L1-L10 idle 3h–48h, once/day)
  const restedKey = `rested:${today}`;
  const restedTargets = (await pool.query(
    `SELECT c.id AS character_id
       FROM characters c
       JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
       JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.alive AND NOT c.is_npc AND NOT COALESCE(ap.agent_flag, false) AND NOT COALESCE(ap.npc_flag, false)
        AND COALESCE(c.respect, 0) < 1000
        AND c.last_accrued_at < now() - interval '3 hours'
        AND c.last_accrued_at > now() - interval '48 hours'
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.character_id = c.id
             AND n.type = 'nerve_full_rested'
             AND n.payload LIKE $1
        )
      LIMIT 100`,
    [`%${restedKey}%`],
  )).rows;
  for (const r of restedTargets) {
    await pool.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
      [uid(), r.character_id, 'nerve_full_rested', JSON.stringify({ key: restedKey, day: today })],
    );
    inserted++;
  }

  // 13) Daily Caper ghost beaten alert (`caper_ghost_beaten`, once/day when a newer run tops a subscribed human's best run today)
  const seedToday = dailyCaperSeedOf(today);
  const beatenKey = `caperbeat:${today}`;
  const beatenRows = (await pool.query(
    `WITH my_best AS (
       SELECT r.account_id, MAX(r.score)::int AS best_score, MAX(r.finished_at) AS best_at
         FROM daily_caper_runs r
         JOIN ${activeSubsSql} ps ON ps.account_id = r.account_id
         JOIN account_persistent ap ON ap.account_id = r.account_id
        WHERE r.seed_code = $1 AND r.status IN ('completed', 'busted') AND r.score > 0
          AND NOT COALESCE(ap.agent_flag, false) AND NOT COALESCE(ap.npc_flag, false)
        GROUP BY r.account_id
     ),
     topper AS (
       SELECT mb.account_id, r2.character_name AS by_name, r2.score AS top_score,
              ROW_NUMBER() OVER (PARTITION BY mb.account_id ORDER BY r2.score DESC, r2.finished_at DESC) AS rn
         FROM my_best mb
         JOIN daily_caper_runs r2
           ON r2.seed_code = $1 AND r2.account_id <> mb.account_id
          AND r2.status IN ('completed', 'busted') AND r2.score > mb.best_score
          AND r2.finished_at > mb.best_at
     )
     SELECT c.id AS character_id, t.by_name, t.top_score
       FROM topper t
       JOIN characters c ON c.account_id = t.account_id AND c.alive AND NOT c.is_npc
      WHERE t.rn = 1
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.character_id = c.id
             AND n.type = 'caper_ghost_beaten'
             AND n.payload LIKE $2
        )
      LIMIT 100`,
    [seedToday, `%${beatenKey}%`],
  )).rows;
  for (const r of beatenRows) {
    await pool.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1, $2, $3, $4)',
      [uid(), r.character_id, 'caper_ghost_beaten', JSON.stringify({
        key: beatenKey,
        seedCode: seedToday,
        byName: r.by_name,
        score: Number(r.top_score || 0),
      })],
    );
    inserted++;
  }

  return inserted;
}

export async function sweepPush(pool: DbPool) {
  if (!configured && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    initPush();
  }
  if (!configured) {
    const hasChannel = (await pool.query('SELECT 1 FROM alert_channels WHERE enabled LIMIT 1')).rows.length > 0;
    if (!hasChannel) return 0;
  }
  await enqueueMaturedPullNotifications(pool, { includeWebPush: configured });
  const types = Object.keys(PUSH_TITLES);
  const inList = types.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
  const activeSubsSql = configured ? SUBSCRIBED_ACCOUNTS_SQL : ALERT_CHANNEL_ACCOUNTS_SQL;
  const activeMin = Number(process.env.PUSH_SKIP_ACTIVE_MIN ?? 3);
  const params: Array<string | Date> = [...types];
  let activeFilterSql = '';
  if (activeMin > 0) {
    params.push(new Date(Date.now() - activeMin * 60000));
    activeFilterSql = `\n        AND NOT EXISTS (SELECT 1 FROM telemetry t WHERE t.account_id = c.account_id AND t.at > $${params.length})`;
  }
  const rows = (await pool.query(
    `SELECT n.id, n.type, n.payload, c.account_id
       FROM notifications n
       JOIN characters c ON c.id=n.character_id AND (c.alive OR n.type = 'whacked')
       JOIN ${activeSubsSql} ps ON ps.account_id = c.account_id
      WHERE NOT n.pushed AND NOT n.delivered AND n.type IN (${inList})
        AND n.created_at > now() - interval '2 hours'${activeFilterSql}
      ORDER BY c.account_id, n.created_at LIMIT 200`, params)).rows;
  if (!rows.length) return 0;
  const byAcct = new Map<string, typeof rows>();
  for (const n of rows) {
    const acctId = String(n.account_id);
    let g = byAcct.get(acctId); if (!g) byAcct.set(acctId, g = []);
    g.push(n);
  }
  let pushed = 0;
  for (const [accountId, ns] of byAcct) {
    const ids = ns.map((n: DomainValue) => n.id);
    const ph = ids.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
    const claimed = (await pool.query(
      `UPDATE notifications SET pushed=true WHERE id IN (${ph}) AND NOT pushed RETURNING id, type, payload`, ids)).rows;
    if (!claimed.length) continue;   // another worker won them all
    const { title, body } = digest(claimed);
    const url = urlForPush(claimed);
    try {
      const sent = await pushToAccount(pool, accountId, title, body, url);
      if (sent > 0) pushed++;
    }
    catch { /* a bad account/sub never stalls the sweep (the claims stand — no re-buzz) */ }
  }
  return pushed;
}
