import type { DbPool } from './types.ts';
import Fastify from 'fastify';
import {
  type ActionContext,
  type CharacterRecord,
  type DomainRow,
  type DomainValue,
  type PoolClientLike,
} from './types.ts';
import jwt from '@fastify/jwt';
import websocket from '@fastify/websocket';
import crypto from 'node:crypto';
import { clientIpContextForRequest } from './client-ip.ts';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { monitorEventLoopDelay } from 'node:perf_hooks';
const gzipAsync = promisify(zlib.gzip);
import { makeDb } from './db.ts';
import { createClusterCoordinator } from './cluster.ts';
import { isDbDown, pingDb } from './dbhealth.ts';
import { finalizeHttpIdempotency, readHttpIdempotency } from './http-idempotency.ts';
import { publicCacheTtlMs, sendCachedJson } from './public-cache.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';
import { preflight } from './preflight.ts';
import * as G from './game.ts';
import * as K from './kitchen.ts';
import * as W from './growth.ts';
import * as RG from './regimen.ts';
import * as Hustle from './hustle.ts';
import * as Corner from './corner.ts';
import * as Invites from './invites.ts';
import { accessCookie, clearAccessCookie, readAccessCookie } from './access.ts';
import { legalPage } from './legal.ts';
import { enhancePage, canonicalOrigin, siteRobots, siteSitemap } from './site-seo.ts';
import { registerSiteAnalytics } from './site-analytics.ts';
import { prepareClientShell } from './client-shell.ts';
import * as Streak from './streak.ts';
import * as CityMap from './citymap.ts';
import * as Day from './day.ts';
import * as Payroll from './payroll.ts';
import * as Qualification from './qualification.ts';
import * as Home from './home.ts';
import * as Block from './streets.ts';
import * as Citywide from './citywide.ts';
import * as Drop from './drop.ts';
import * as Push from './push.ts';
import * as Dispatch from './dispatch.ts';
import * as A from './auth.ts';
import * as Chain from './chain.ts';
import * as Brokers from './brokers.ts';
import * as Sov from './sov.ts';
import * as Business from './business.ts';
import * as Heists from './heists.ts';
import * as Convoy from './convoy.ts';
import * as Commission from './commission.ts';
import * as Market from './market.ts';
import * as Season from './season.ts';
import * as Desk from './desk.ts';
import * as Exchange from './exchange.ts';
import { register as registerCasino } from './routes/casino.ts';
import { register as registerGenesisAuction } from './routes/genesisauction.ts';
import { register as registerEthStaking } from './routes/ethstaking.ts';
import { register as registerPen } from './routes/pen.ts';
import { register as registerSpeakeasy } from './routes/speakeasy.ts';
import { register as registerPort } from './routes/port.ts';
import { register as registerKitchen } from './routes/kitchen.ts';
import { register as registerTerritory } from './routes/territory.ts';
import { register as registerBoxing } from './routes/boxing.ts';
import { register as registerRaces } from './routes/races.ts';
import { register as registerLaw } from './routes/law.ts';
import { register as registerEstate } from './routes/estate.ts';
import { register as registerDeeds } from './routes/deeds.ts';
import { register as registerStable } from './routes/stable.ts';
import { register as registerConvoy } from './routes/convoy.ts';
import { register as registerHeists } from './routes/heists.ts';
import { register as registerUnderworld } from './routes/underworld.ts';
import { register as registerDiplomacy } from './routes/diplomacy.ts';
import { register as registerSov } from './routes/sov.ts';
import { register as registerLeaderboards } from './routes/leaderboards.ts';
import { register as registerModTools } from './routes/modtools.ts';
import { register as registerContent } from './routes/content.ts';
import { register as registerCommands } from './routes/commands.ts';
import { register as registerWorldGraph, WORLD_GRAPH_CAPABILITIES } from './routes/worldgraph.ts';
import { register as registerGateway } from './routes/gateway.ts';
import { register as registerWire } from './routes/wire.ts';
import { register as registerMarket } from './routes/market.ts';
import { register as registerAlerts } from './routes/alerts.ts';
import { register as registerSocialHub } from './routes/social-hub.ts';
import { register as registerAdminTelemetry } from './routes/admin-telemetry.ts';
import { register as registerFlashpoints } from './routes/flashpoints.ts';
import { register as registerWarRoom } from './routes/war-room.ts';
import { register as registerDefi } from './routes/defi.ts';
import { register as registerUx } from './routes/ux.ts';
import { register as registerHotLoot } from './routes/hotloot.ts';
import { register as registerCaper } from './routes/caper.ts';
import { register as registerWorkshop } from './routes/workshop.ts';
import { register as registerBusinesses } from './routes/businesses.ts';
import { register as registerWorldOps } from './routes/world-ops.ts';
import { register as registerGangs } from './routes/gangs.ts';
import { register as registerCommission } from './routes/commission.ts';
import { register as registerLoans } from './routes/loans.ts';
import { register as registerSyndicate } from './routes/syndicate.ts';
import { register as registerCrew } from './routes/crew.ts';
import { register as registerDynasty } from './routes/dynasty.ts';
import { register as registerChainEconomy } from './routes/chain-economy.ts';
import { register as registerStreets } from './routes/streets.ts';
import { publicCaperSeedBoard } from './caper.ts';
import { communityMysteryByCode } from './ux.ts';
import {
  fastifyLoggerConfig,
  reportUnhandledError,
  recordCspViolation,
  requestLogContext,
  formatPrometheusMetrics,
} from './observability.ts';
import {
  emailAuthStartBodySchema,
  emailAuthVerifyBodySchema,
  broadcastSharedBodySchema,
  screensBodySchema,
  createCharacterBodySchema,
  amountBodySchema,
} from './schemas.ts';
import * as Mega from './megaproject.ts';
import { CRIME_MINIGAME_MIN_LEVEL, crimeChallenge, crimeRequiresMinigame, verifyCrimeMinigame, crimeSparkChallenge, verifyCrimeSpark } from './crime-minigame.ts';
import { jobTaskPuzzle, missionPuzzle, crimePuzzle } from './task-puzzle-jobs.ts';
import * as Auction from './auction.ts';
import * as Store from './store.ts';
import * as Pass from './pass.ts';
import * as Ops from './ops.ts';
import { itemArt } from './assets.ts';
import { avatarSvg } from './avatar.ts';
import { portraitSvg, portraitStateOf, portraitTraits, identityRowFor } from './portrait.ts';
import { canRevealPortrait, unrevealedPortraitSvg } from './portrait-access.ts';
import * as Deeds from './deeds.ts';
import * as Cards from './cards.ts';
import { renderPng } from './cardpng.ts';
import { renderPathQuizPage, renderPathResultPage } from './path-pages.ts';
import { PATH_IDS, PATH_QUIZ_QUESTIONS, scorePathQuiz } from './path-funnel.ts';
import { buildOpenApi, buildOpenApiSlice, llmsTxt } from './agentgateway.ts';
import { canonical as canonicalJson } from './gateway/security.ts';
import * as Syndicate from './syndicate.ts';
import { opportunityBoard } from './opportunities.ts';
import { arenaBoard, cityBlotterBoard, cityPaperBoard, cityPulseBoard } from './arena.ts';
import {
  type AgentActionLockHooks,
  buildAgentActionLockHooks,
  performAgentAction,
  welsherDebtsLockHooks,
} from './agent-dispatch.ts';
import { agentTurn, characterStateFingerprint, characterStructuralFingerprint, fastPathResourcesMatch, forgetTurnToken, invalidateCityBoardCache, lookupTurnToken, recordCapoDirectiveSpend, rememberTurnToken, verifyTurnToken } from './agentturn.ts';
import { cityWireLine, postCityWire } from './citywire.ts';
import { bulletinPublic } from './bulletin.ts';
import { rateLimitsEnabled, initRateLimiter, closeRateLimiter, checkRateLimit, checkAuthRateLimit, checkReadLimit, checkPublicRateLimit, checkObservationLimit } from './ratelimit.ts';
import { alertDrift } from './invariants.ts';
import { dayOf, cityEventOf, priceBlock, goodPriceOf, demandOf, makingsPriceOf,
         levelOf, GOODS, DRUGS, DISTRICTS, CONSTANTS, sealOf, CRIMES, GUNS, VESTS, CARS, KITCHENS, CONSUMABLES, TRADE_RANKS, M3, M4, M8, PATHS,
         RANKS,
         cityLawEventOf, cityForecast, regionShockOf, cityHourOf, ESTATE, AUCTION, MEGAPROJECT, CLUES, DUELS, DUEL_TITLE_RANKS, SEASON_LEN, SEASON_MODS, seasonModOf, seasonIdxOf, seasonDayOf, seasonDaysLeft, SEASON_PHASES, seasonPhaseOf, seasonPhaseLeft, SEASON_ACTS, seasonActOf, seasonActLeft, COMBAT_MODS, TACTICAL_KITS, EFFECTIVE_LEVEL_CAP,
         foundationOf, foundationBustMult, foundationBleedMult, CHARTERS, familyCharterOf, FAMILY_CHARTER, FOUNDATION, LAW, WIRE, STORE, PASS, PATRON, BONDS, SPEAKEASY, BOXING, RARITY,
         RACKETS, ASSETS, MARKET, MISSIONS, GANG_SEALS, VANITY, SOCIAL_GAME_URL, SOCIAL_X_HANDLE, territoryRankOf, syndicateOf, TERRITORY_TYPES, TERRITORY_RACKETS,
         worldNpcOf, liberationCost, RACES, PORT, CASINO, rollStats, feudTierOf, STABLE, NOTORIETY, MAP, DISTRICT_ADJ, districtNeighbours,
         TAX, withdrawTaxBps,
         HONOR, DIPLOMACY, SOV, CAMPAIGNS, CAMPAIGN_MIN_STANDING, MARRIAGE, SOLDIERS, SECRETS, KITCHEN, RACKET_EMPIRE, OPERATIONS, BUSINESS_EMPIRE, PACING, MASTERY,
         PATH_FX, PATH_XP_HOME, PATH_XP_RIVAL, PATH_SWITCH_CD_MS, PATH_STARTER_KIT, REGIMEN, HUSTLE, CAREER, BOOK, RIVALS,
         SLEEP_WINDOW, CATCHUP, DYNASTY_CROWN,
         FIRST_SESSION_GRACE, CRIME_STREAK, SOCIAL_BOOSTS,
         CORNER, CONTACTS, FAVOR, DISCOVERY, MENTOR, STREAK, MADE, MADE_LADDER, ACCESS_STAKE, ROSTER_POSTS, effectiveCapoRecruits, inHole, jailed, hospitalized, GOODS_MIN_LVL } from './rules.ts';
import { readFileSync, readdirSync, createReadStream, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const uid = () => crypto.randomUUID();

class AgentTurnConflict extends Error {}

// ── WS BACKPRESSURE — the slow-consumer guard (bulletproof audit, Backpressure) ─────────────────
export const WS_MAX_BUFFER = Number(process.env.WS_MAX_BUFFER || 256 * 1024);
export const wsSendable = (socket: DomainValue) => !!socket && (socket.bufferedAmount || 0) < WS_MAX_BUFFER;

export const WORKER_STALE_SEC = Number(process.env.WORKER_STALE_SEC || 5400);

export function startWorkerWatch(pool: DbPool, {
  staleSec = WORKER_STALE_SEC,
  everyMs = Number(process.env.WORKER_WATCH_MS || 15 * 60 * 1000),
  alert = alertDrift,
}: DomainValue = {}) {
  let workerDarkAlerted = false;
  const check = async () => {
    try {
      const hb = await pool.query('SELECT beat_at FROM worker_heartbeat WHERE id = 1');
      if (!hb.rows[0]) return null;                  // no row yet: a fresh database, not a dead worker
      const ageSec = Math.round((Date.now() - new Date(hb.rows[0].beat_at).getTime()) / 1000);
      const dark = ageSec > staleSec;
      if (dark && !workerDarkAlerted) {
        workerDarkAlerted = true;
        await alert(pool, [{ name: 'worker heartbeat', ok: false,
          detail: `the worker has not beaten in ${Math.round(ageSec / 60)} minutes (hourly tick). Every `
            + 'timed settlement and every proactive alarm — the nightly §10.4 drift monitor included — '
            + 'is stopped. Check the worker service logs for a tick that never returned, and restart it.' }],
        'worker');
        return 'dark';
      }
      if (!dark && workerDarkAlerted) {
        workerDarkAlerted = false;
        await alert(pool, [{ name: 'worker heartbeat', ok: true,
          detail: `recovered — the worker beat ${ageSec}s ago.` }], 'worker');
        return 'recovered';
      }
      return null;
    } catch {
      return null;   // a DB blip is its own alarm (and /health's db half); never throw into the loop
    }
  };
  const timer = setInterval(check, everyMs);
  timer.unref?.();
  return { timer, check };
}

export async function buildServer() {
  // ── PREFLIGHT (src/preflight.js) ────────────────────────────────────────────────────────────
  const { errors: preflightErrors, warnings: preflightWarnings } = preflight();
  if (preflightErrors.length)
    throw new Error(`Refusing to boot — deploy preflight failed:\n  - ${preflightErrors.join('\n  - ')}`);
  for (const w of preflightWarnings) console.warn(`⚠️  preflight: ${w}`);

  const trustRenderProxy = process.env.TRUST_PROXY === 'on';
  const isRender = process.env.RENDER === 'true';
  const rawMediaBase = String(process.env.MEDIA_BASE_URL || '').trim().replace(/\/+$/, '');
  const mediaBaseUrl = /^https:\/\/[^/\s]+(?:\/[^\s]*)?$/.test(rawMediaBase) ? rawMediaBase : null;
  let mediaOrigin: string | null = null;
  if (mediaBaseUrl) {
    try { mediaOrigin = new URL(mediaBaseUrl).origin; } catch { mediaOrigin = null; }
  }
  const app = Fastify({ logger: fastifyLoggerConfig(), trustProxy: false,
    forceCloseConnections: false, ajv: { customOptions: { removeAdditional: false } } });
  app.addContentTypeParser('application/csp-report', { parseAs: 'string', bodyLimit: 8192 }, (_req, body, done) => {
    try { done(null, JSON.parse(String(body || '{}'))); } catch { done(null, {}); }
  });
  app.decorateRequest('clientIp', null);
  app.decorateRequest('clientIpAuthority', null);
  const hasNulByte = (val: unknown, depth = 0): boolean => {
    if (depth > 20) return false;
    if (typeof val === 'string') return val.includes('\0');
    if (Array.isArray(val)) return val.some((v) => hasNulByte(v, depth + 1));
    if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (k.includes('\0') || hasNulByte(v, depth + 1)) return true;
      }
    }
    return false;
  };
  const urlHasNulByte = (rawUrl: unknown): boolean => {
    if (typeof rawUrl !== 'string') return false;
    if (rawUrl.includes('\0') || /%00/i.test(rawUrl)) return true;
    try {
      if (decodeURIComponent(rawUrl).includes('\0')) return true;
    } catch { /* malformed percent encoding handled downstream */ }
    return false;
  };
  app.addHook('onRequest', async (req: DomainValue, reply: DomainValue) => {
    const clientIp = clientIpContextForRequest(req, { trustRenderProxy, isRender });
    req.clientIp = clientIp.ip;
    req.clientIpAuthority = clientIp.authority;
    if (urlHasNulByte(req.url)) {
      return reply.code(400).send({ error: 'invalid_input', message: 'Invalid NUL byte in request.' });
    }
  });
  app.addHook('preValidation', async (req: DomainValue, reply: DomainValue) => {
    if (urlHasNulByte(req.url) || hasNulByte(req.params) || hasNulByte(req.query) || hasNulByte(req.body)) {
      return reply.code(400).send({ error: 'invalid_input', message: 'Invalid NUL byte in request.' });
    }
  });
  Push.initPush();   // WEB PUSH — arm VAPID signing if VAPID_* is configured; dormant otherwise.

  const injectCspNonce = (sourceHtml: string, nonce: string) =>
    sourceHtml.replace(/<(script|style)(?=\s|>)(?![^>]*\bnonce=)/gi, `<$1 nonce="${nonce}"`);

  app.addHook('onSend', async (req: DomainValue, reply: DomainValue, payload: DomainValue) => {
    if (reply.raw.headersSent) return payload;
    if (req.launchPrivate) {
      reply.header('Cache-Control', 'private, no-store');
      reply.header('Vary', 'Cookie, Authorization, Accept-Encoding');
    }
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    if (process.env.NODE_ENV === 'production')
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    const ct = String(reply.getHeader('content-type') || '');
    if (ct.startsWith('text/html')) {
      if (!reply.getHeader('x-frame-options')) reply.header('X-Frame-Options', 'DENY');
      if (!reply.getHeader('referrer-policy')) reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
      if (!reply.getHeader('content-security-policy')) {
        const cspHeader = process.env.CSP_ENFORCE === 'on'
          ? 'Content-Security-Policy'
          : 'Content-Security-Policy-Report-Only';
        const nonceClause = req.cspNonce ? ` 'nonce-${req.cspNonce}'` : '';
        const styleAttrClause = req.cspNonce ? "; style-src-attr 'unsafe-inline'" : '';
        const imgSrc = mediaOrigin ? `img-src 'self' ${mediaOrigin} data: blob:;` : "img-src 'self' data: blob:;";
        const mediaSrc = mediaOrigin ? `media-src 'self' ${mediaOrigin};` : "media-src 'self';";
        const fontSrc = mediaOrigin ? `font-src 'self' ${mediaOrigin};` : "font-src 'self';";
        const connectOrigin = mediaOrigin ? ` ${mediaOrigin}` : '';
        reply.header(cspHeader,
          "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; "
          + `script-src 'self'${nonceClause} 'unsafe-inline'; style-src 'self'${nonceClause} 'unsafe-inline'${styleAttrClause}; `
          + `${imgSrc} ${mediaSrc} ${fontSrc} connect-src 'self'${connectOrigin} https://api.web3modal.org https://rpc.walletconnect.org https://verify.walletconnect.org https://relay.walletconnect.com https://relay.walletconnect.org wss://relay.walletconnect.com wss://relay.walletconnect.org; `
          + "manifest-src 'self'; worker-src 'self' blob:; report-uri /v1/csp-report");
      }
      if (req.cspNonce && !reply.getHeader('content-encoding')) {
        reply.header('Cache-Control', 'private, no-store');
        if (typeof payload === 'string') {
          reply.removeHeader('content-length');
          return injectCspNonce(payload, String(req.cspNonce));
        }
        if (Buffer.isBuffer(payload)) {
          reply.removeHeader('content-length');
          return Buffer.from(injectCspNonce(payload.toString('utf8'), String(req.cspNonce)), 'utf8');
        }
      }
    } else if (ct.startsWith('image/svg')) {
      if (!reply.getHeader('x-frame-options')) reply.header('X-Frame-Options', 'DENY');
      reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'; img-src data:");
    } else if (ct.startsWith('application/json') && !reply.getHeader('content-security-policy')) {
      reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    }
    return payload;
  });

  const routeRegistry: DomainValue[] = [];
  // Wave 35 (#45): O(1) route metadata lookup map replacing linear scans on every mutating request.
  const routeRegistryMap = new Map<string, DomainValue>();
  app.addHook('onRoute', (r: DomainValue) => {
    const pre = [].concat(r.preHandler || []);
    const names = pre.map((f: DomainValue) => (f && f.name) || '');
    const isMod = names.includes('modAuth');
    const playerAuth = names.includes('auth');
    const gatewayAuth = names.includes('gatewayAuth');
    const hasAuth = playerAuth || gatewayAuth || isMod;
    const authKind = isMod ? 'modAuth' : gatewayAuth ? 'gatewayAuth' : playerAuth ? 'auth' : null;
    const methods = Array.isArray(r.method) ? r.method : [r.method];
    for (const m of methods) {
      if (m !== 'HEAD' && m !== 'OPTIONS') {
        const entry = {
          method: m, url: r.url, hasAuth, isMod, isRwaReviewer: false, authKind,
          ...(r.schema ? { schema: r.schema } : {}),
        };
        routeRegistry.push(entry);
        routeRegistryMap.set(`${m} ${r.url}`, entry);
      }
    }
  });
  app.decorate('routes', routeRegistry);
  const baseUrl = canonicalOrigin(process.env.PUBLIC_URL || SOCIAL_GAME_URL);

  // Compression hook is registered AFTER HTTP idempotency onSend so idempotency captures raw JSON without gunzipSync.
  const GZIP_MIN = 1024;
  const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|manifest\+json|xml)|image\/svg)/;

  const analyticsRevision = crypto.createHash('sha256').update(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'site-analytics.js'))).digest('hex').slice(0, 16);
  // Wave 35 (#47): Rewrite /art/* image & video attributes directly to MEDIA_BASE_URL when configured,
  // eliminating Node 302 redirects on public pages while keeping local .woff2/.json untouched.
  const rewriteMediaUrls = (html: string) => {
    if (!mediaBaseUrl) return html;
    return html.replace(
      /\b(src|poster|srcset)="(\/art\/[^"]+\.(?:webp|png|jpe?g|mp4|m4a)(?:\?[^"]*)?)"/gi,
      (_m, attr, assetUrl) => `${attr}="${mediaBaseUrl}${assetUrl}"`,
    );
  };
  const publicPageHtml = (html: DomainValue, path: DomainValue) => rewriteMediaUrls(
    enhancePage(html, { baseUrl, path })
      .replace('</head>', `<script src="/site-analytics.js?v=${analyticsRevision}" defer></script></head>`),
  );
  const servePage = (html: DomainValue, extra: DomainValue = {}, path: DomainValue = null) => {
    if (path) html = publicPageHtml(html, path);
    const htmlStr = String(html);
    const raw = Buffer.from(htmlStr, 'utf8');
    const gz = zlib.gzipSync(raw, { level: 9 });   // level 9: paid once at boot, saved on every hit
    const etag = '"' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16) + '"';
    return async (req: DomainValue, reply: DomainValue) => {
      if (req.cspNonce) {
        const stamped = Buffer.from(injectCspNonce(htmlStr, String(req.cspNonce)), 'utf8');
        reply.type('text/html; charset=utf-8').header('cache-control', 'private, no-store').header('Vary', 'Accept-Encoding');
        for (const [k, v] of Object.entries(extra)) {
          if (k.toLowerCase() !== 'cache-control') reply.header(k, v);
        }
        if (/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
          return reply.header('content-encoding', 'gzip').send(await gzipAsync(stamped, { level: 6 }));
        }
        return reply.send(stamped);
      }
      reply.type('text/html; charset=utf-8').header('etag', etag)
        .header('cache-control', 'no-cache').header('Vary', 'Accept-Encoding');
      for (const [k, v] of Object.entries(extra)) reply.header(k, v);
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      if (/\bgzip\b/i.test(String(req.headers['accept-encoding'] || '')))
        return reply.header('content-encoding', 'gzip').send(gz);
      return reply.send(raw);
    };
  };

  // ── the playable console: one static file, no build step, no new deps (public/index.html) ──
  let clientHtml = '<!doctype html><title>OMERTA</title><p>API up. Client file missing (public/index.html).</p>';
  try { clientHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'index.html'), 'utf8'); } catch { /* headless */ }
  const inviteHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'invite.html'), 'utf8');
  const privateHeaders = { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Authorization, Accept-Encoding',
    'Referrer-Policy': 'no-referrer' };
  const invitePage = servePage(inviteHtml, privateHeaders, '/');
  const clientPublicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
  const clientShell = prepareClientShell(clientHtml, (asset: DomainValue) => {
    try { return readFileSync(join(clientPublicDir, asset.slice(1))); } catch { return null; } // optional interface assets may be absent
  }, { bundle: true });
  const distGzCache = new Map<string, { raw: Buffer; gz: Buffer; etag: string; contentType: string }>();
  app.get('/dist/:file', async (req: DomainValue, reply: DomainValue) => {
    const file = String(req.params?.file || '');
    if (!/^[a-z0-9][a-z0-9._-]*\.(?:js|css)$/i.test(file) || file.includes('..')) {
      return reply.code(404).send({ error: 'asset_unavailable' });
    }
    let entry = distGzCache.get(file);
    if (!entry) {
      const virtual = clientShell.virtualBundles?.get(file);
      let raw: Buffer | null = null;
      let contentType = file.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8';
      if (virtual) {
        raw = Buffer.from(virtual.content, 'utf8');
        contentType = virtual.contentType;
      } else {
        try { raw = readFileSync(join(clientPublicDir, 'dist', file)); } catch { raw = null; }
      }
      if (!raw) return reply.code(404).send({ error: 'asset_unavailable' });
      const gz = zlib.gzipSync(raw, { level: 9 });
      const etag = '"' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16) + '"';
      entry = { raw, gz, etag, contentType };
      if (distGzCache.size < 128) distGzCache.set(file, entry);
    }
    reply.type(entry.contentType)
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .header('etag', entry.etag)
      .header('Vary', 'Accept-Encoding');
    if (req.headers['if-none-match'] === entry.etag) return reply.code(304).send();
    return /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))
      ? reply.header('content-encoding', 'gzip').send(entry.gz) : reply.send(entry.raw);
  });
  const gamePage = servePage(clientShell.html, privateHeaders, '/');
  const serveClientAsset = (source: DomainValue, revision: DomainValue, contentType = 'application/javascript; charset=utf-8') => {
    const raw = Buffer.from(source), gz = zlib.gzipSync(raw, { level: 9 });
    const etag = '"' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16) + '"';
    return async (req: DomainValue, reply: DomainValue) => {
      reply.header('Cache-Control', 'no-store').header('Vary', 'Accept-Encoding');
      if (req.query.v !== revision) return reply.code(409).header('Cache-Control', 'no-store').send({ error: 'client_version_changed' });
      reply.type(contentType).header('etag', etag);
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      return /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))
        ? reply.header('content-encoding', 'gzip').send(gz) : reply.send(raw);
    };
  };
  app.get('/game-runtime.js', serveClientAsset(clientShell.runtime, clientShell.revision));
  app.get('/game-styles.css', serveClientAsset(clientShell.gameStyles, clientShell.revision, 'text/css; charset=utf-8'));
  app.get('/landing-loader.js', serveClientAsset(clientShell.loader, clientShell.loaderRevision));
  app.get('/site-entry.json', async (_req: DomainValue, reply: DomainValue) => reply.header('Cache-Control', 'no-store').send({ xOAuth: A.xOAuthConfigured() }));
  const notFoundHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', '404.html'), 'utf8');
  app.setNotFoundHandler(async (req: DomainValue, reply: DomainValue) => {
    const path = req.url.split('?')[0];
    const accept = String(req.headers.accept || '');
    const navigation = ['GET', 'HEAD'].includes(req.method)
      && !/^\/(?:v1|site-analytics|art|vendor)(?:\/|$)/.test(path)
      && (accept.includes('text/html') || (!accept && !/\.[a-z0-9]+$/i.test(path)));
    reply.code(404).header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex');
    if (navigation) return reply.type('text/html; charset=utf-8').send(notFoundHtml);
    return reply.send({ statusCode: 404, error: 'Not Found', message: 'Route not found' });
  });
  const hasViewAccess = async (req: DomainValue) => {
    let claims = readAccessCookie(req);
    if (!claims && req.headers.authorization) {
      try { await req.jwtVerify(); claims = req.user; } catch { return false; }
    }
    if (!claims) return false;
    const a = (await pool.query('SELECT status, token_version FROM accounts WHERE id=$1', [claims.sub])).rows[0];
    return !!a && a.status !== 'banned' && (claims.tv === undefined || Number(claims.tv) === Number(a.token_version));
  };
  async function serveLaunchPage(req: DomainValue, reply: DomainValue) {
    return Invites.inviteModeEnabled() && !await hasViewAccess(req) ? invitePage(req, reply) : gamePage(req, reply);
  }
  app.get('/', async (req: DomainValue, reply: DomainValue) => serveLaunchPage(req, reply));
  let adminHtml = '<!doctype html><title>OMERTA ops</title><p>Ops console file missing (public/admin.html).</p>';
  try { adminHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'admin.html'), 'utf8'); } catch { /* headless */ }
  app.get('/admin', servePage(enhancePage(adminHtml, { baseUrl, path: '/admin', indexable: false }),
    { 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' }));
  let wikiHtml = '<!doctype html><title>OMERTA codex</title><p>Codex file missing (public/wiki.html).</p>';
  try { wikiHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'wiki.html'), 'utf8'); } catch { /* headless */ }
  app.get('/wiki', servePage(wikiHtml, {}, '/wiki'));
  let wikiProtocolHtml = '<!doctype html><title>OMERTA protocol specification</title><p>Protocol specification missing (public/wiki-protocol.html).</p>';
  try { wikiProtocolHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'wiki-protocol.html'), 'utf8'); } catch { /* headless */ }
  app.get('/wiki/protocol', servePage(wikiProtocolHtml, {}, '/wiki/protocol'));
  let arenaHtml = '<!doctype html><title>OMERTA arena</title><p>Arena file missing (public/arena.html).</p>';
  try { arenaHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'arena.html'), 'utf8'); } catch { /* headless */ }
  app.get('/arena', servePage(arenaHtml, {}, '/arena'));

  let blotterHtml = '<!doctype html><title>OMERTA blotter</title><p>Blotter file missing (public/blotter.html).</p>';
  try { blotterHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'blotter.html'), 'utf8'); } catch { /* headless */ }
  app.get('/blotter', servePage(blotterHtml, {}, '/blotter'));

  let paperHtml = '<!doctype html><title>Tonight in the City | OMERTA</title><p>Paper file missing (public/paper.html).</p>';
  try { paperHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'paper.html'), 'utf8'); } catch { /* headless */ }
  app.get('/paper', servePage(paperHtml, {}, '/paper'));

  let playHtml = '<!doctype html><title>Play OMERTA with Claude</title><p>Walkthrough file missing (public/play.html).</p>';
  try { playHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'play.html'), 'utf8'); } catch { /* headless */ }
  app.get('/play', servePage(playHtml, {}, '/play'));
  const gettingStartedHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'getting-started.html'), 'utf8');
  app.get('/guides/getting-started', servePage(gettingStartedHtml, {}, '/guides/getting-started'));
  let saleHtml = '<!doctype html><title>$OMR token sale | OMERTÀ</title><p>Token sale page unavailable.</p>';
  try { saleHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sale.html'), 'utf8'); } catch { /* headless */ }
  app.get('/sale', servePage(saleHtml, {}, '/sale'));
  for (const [url, kind] of Object.entries({ '/privacy': 'privacy', '/terms': 'terms', '/dmca': 'dmca', '/resources': 'resources' })) {
    app.get(url, async (req: DomainValue, reply: DomainValue) => {
      const page = legalPage(kind, { nonce: req.cspNonce ? String(req.cspNonce) : '' });
      const html = page.ready ? publicPageHtml(page.html, url)
        : enhancePage(page.html, { baseUrl, path: url, indexable: false });
      if (!page.ready) reply.header('X-Robots-Tag', 'noindex');
      return reply.code(page.ready ? 200 : 503).header('Cache-Control', 'no-store').type('text/html; charset=utf-8').send(html);
    });
  }
  const serveStaticAsset = (relPath: DomainValue, contentType: DomainValue, cacheControl = 'no-cache') => {
    let raw: Buffer | null = null;
    try { raw = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', relPath)); } catch { /* headless */ }
    const etag = raw ? '"' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16) + '"' : null;
    let gzPromise: Promise<Buffer> | null = null;
    return async (req: DomainValue, reply: DomainValue) => {
      if (!raw || !etag) return reply.code(404).send({ error: 'asset_unavailable' });
      const effCache = (req.query?.client || (req.query?.v && /^[a-f0-9]{10,}$/i.test(String(req.query.v))))
        ? 'public, max-age=31536000, immutable'
        : cacheControl;
      reply.type(contentType).header('Cache-Control', effCache).header('etag', etag).header('Vary', 'Accept-Encoding');
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      if (raw.length >= GZIP_MIN && COMPRESSIBLE.test(contentType) && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
        gzPromise ||= gzipAsync(raw, { level: 9 });
        const gz = await gzPromise;
        return reply.header('content-encoding', 'gzip').send(gz);
      }
      return reply.send(raw);
    };
  };
  app.get('/vendor/walletconnect.js', serveStaticAsset('vendor/walletconnect.js', 'application/javascript; charset=utf-8', 'public, max-age=86400'));
  app.get('/vendor/walletconnect-manifest.json', serveStaticAsset('vendor/walletconnect-manifest.json', 'application/json; charset=utf-8', 'public, max-age=3600'));
  app.get('/vendor/walletconnect.js.LEGAL.txt', serveStaticAsset('vendor/walletconnect.js.LEGAL.txt', 'text/plain; charset=utf-8', 'public, max-age=3600'));
  const pathQuizPage = servePage(renderPathQuizPage({ baseUrl }), {}, '/path');
  app.get('/path', async (req: DomainValue, reply: DomainValue) => {
    if (req.cspNonce) {
      const html = publicPageHtml(renderPathQuizPage({ baseUrl, nonce: String(req.cspNonce) }), '/path');
      return reply.type('text/html; charset=utf-8').header('Cache-Control', 'private, no-store').send(html);
    }
    return pathQuizPage(req, reply);
  });
  const pathPages = new Map(PATH_IDS.map((id: DomainValue) => [id, servePage(renderPathResultPage(id, { baseUrl }), {}, `/path/${id}`)]));
  app.get('/path/:id', async (req: DomainValue, reply: DomainValue) => {
    const id = String(req.params.id || '').toLowerCase();
    const page = pathPages.get(id);
    if (!page) return reply.callNotFound();
    if (req.cspNonce) {
      const rendered = renderPathResultPage(id, { baseUrl, nonce: String(req.cspNonce) });
      if (!rendered) return reply.callNotFound();
      const html = publicPageHtml(rendered, `/path/${id}`);
      return reply.type('text/html; charset=utf-8').header('Cache-Control', 'private, no-store').send(html);
    }
    return page(req, reply);
  });
  app.get('/game-core.css', serveStaticAsset('game-core.css', 'text/css; charset=utf-8', 'no-cache'));
  app.get('/omerta-ui.css', serveStaticAsset('omerta-ui.css', 'text/css; charset=utf-8', 'no-cache'));
  for (const [file, type] of [
    ['noir-ui.css', 'text/css'], ['noir-landing.css', 'text/css'], ['noir-shell.js', 'application/javascript'],
    ['strategy-command.css', 'text/css'], ['strategy-command.js', 'application/javascript'],
    ['strategy-atmosphere.css', 'text/css'], ['strategy-atmosphere.js', 'application/javascript'],
    ['vendor/strategy-city-renderer.js', 'application/javascript'], ['vendor/strategy-city-renderer.js.LEGAL.txt', 'text/plain'],
    ['vendor/strategy-city-renderer.LICENSE.txt', 'text/plain'],
    ['site-analytics.js', 'application/javascript'],
    ['agent-launcher.js', 'application/javascript'],
    ['world-fieldwork.js', 'application/javascript'], ['world-fieldwork.css', 'text/css'],
    ['city-adventure-ui.js', 'application/javascript'], ['city-home-ui.js', 'application/javascript'],
    ['ux-feedback.js', 'application/javascript'], ['ux-feedback.css', 'text/css'],
    ['ux-progression.js', 'application/javascript'], ['ux-progression.css', 'text/css'],
    ['ux-social.js', 'application/javascript'], ['ux-social.css', 'text/css'],
    ['ux-navigation.js', 'application/javascript'], ['ux-navigation.css', 'text/css'],
    ['ux-session.js', 'application/javascript'], ['ux-flavor.js', 'application/javascript'], ['ux-interconnect.js', 'application/javascript'], ['ui-hubs.js', 'application/javascript'], ['screens/start-helpers.js', 'application/javascript'],
    ...['feel', 'tools', 'identity', 'story', 'community', 'quests', 'clues', 'task-puzzles', 'crime-minigame'].flatMap((name: DomainValue) => [[`ux-${name}.js`, 'application/javascript'], [`ux-${name}.css`, 'text/css']]),
    ['ux-workspace.js', 'application/javascript'], ['ux-world.js', 'application/javascript'], ['ux-world.css', 'text/css'],
    ['ux-investigation.js', 'application/javascript'], ['ux-investigation.css', 'text/css'],
    ['ux-coordination.js', 'application/javascript'], ['ux-coordination.css', 'text/css'],
  ].filter(([f]: DomainValue, idx: DomainValue, arr: DomainValue) => arr.findIndex(([x]: DomainValue) => x === f) === idx)) {
    app.get('/' + file, serveStaticAsset(file, type + '; charset=utf-8', 'no-cache'));
  }
  let swJs = '';
  try { swJs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sw.js'), 'utf8'); } catch { /* headless */ }
  app.get('/sw.js', async (req: DomainValue, reply: DomainValue) =>
    reply.type('application/javascript; charset=utf-8').header('Service-Worker-Allowed', '/').header('cache-control', 'no-cache').send(swJs));
  const pub = (f: DomainValue) => join(dirname(fileURLToPath(import.meta.url)), '..', 'public', f);
  const defiPage = servePage(readFileSync(pub('defi.html'), 'utf8'), {}, '/defi');
  app.get('/defi', defiPage);
  app.get('/defi.html', defiPage);
  const feeflowsPage = servePage(readFileSync(pub('fee-flows.html'), 'utf8'), {}, '/fee-flows');
  app.get('/fee-flows', feeflowsPage);
  app.get('/fee-flows.html', feeflowsPage);
  const genesisdeployPage = servePage(enhancePage(readFileSync(pub('genesis-deploy.html'), 'utf8'),
    { baseUrl, path: '/genesis-deploy', indexable: false }), { 'X-Robots-Tag': 'noindex' });
  app.get('/genesis-deploy', genesisdeployPage);
  app.get('/genesis-deploy.html', genesisdeployPage);
  const reviewedModule = (name: DomainValue) => {
    const raw = Buffer.from(readFileSync(pub(name), 'utf8'), 'utf8');
    const gz = zlib.gzipSync(raw, { level: 9 });
    const etag = '"' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16) + '"';
    return async (req: DomainValue, reply: DomainValue) => {
      const effCache = req.query?.client ? 'public, max-age=31536000, immutable' : 'no-store';
      reply.type('application/javascript; charset=utf-8').header('cache-control', effCache).header('etag', etag).header('Vary', 'Accept-Encoding');
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      return /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))
        ? reply.header('content-encoding', 'gzip').send(gz) : reply.send(raw);
    };
  };
  app.get('/genesis-deploy-client.js', reviewedModule('genesis-deploy-client.js'));
  app.get('/inventory-bond-client.js', reviewedModule('inventory-bond-client.js'));
  app.get('/player-experience.js', reviewedModule('player-experience.js'));
  app.get('/genesis-snapshot-rpc.js', reviewedModule('genesis-snapshot-rpc.js'));
  app.get('/genesis-deploy-artifact.js', reviewedModule('genesis-deploy-artifact.js'));
  app.get('/eth-staking.js', reviewedModule('eth-staking.js'));
  app.get('/genesis-deploy-vendor/sha3.js', reviewedModule('genesis-deploy-vendor/sha3.js'));
  app.get('/genesis-deploy-vendor/_u64.js', reviewedModule('genesis-deploy-vendor/_u64.js'));
  app.get('/genesis-deploy-vendor/utils.js', reviewedModule('genesis-deploy-vendor/utils.js'));
  app.get('/genesis-deploy-vendor/crypto.js', reviewedModule('genesis-deploy-vendor/crypto.js'));
  let manifestJson = ''; try { manifestJson = readFileSync(pub('manifest.json'), 'utf8'); } catch { /* headless */ }
  const serveManifest = async (req: DomainValue, reply: DomainValue) => reply.type('application/manifest+json; charset=utf-8').header('cache-control', 'public, max-age=3600').send(manifestJson);
  app.get('/manifest.json', serveManifest);
  app.get('/manifest.webmanifest', serveManifest);   // some platforms probe this name
  const PWA_ICONS = new Map<DomainValue, DomainValue>();
  for (const f of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'site-share.png']) {
    try { PWA_ICONS.set(f, readFileSync(pub(f))); } catch { /* headless */ }
  }
  for (const [name, buf] of PWA_ICONS) {
    app.get('/' + name, async (req: DomainValue, reply: DomainValue) => reply.type('image/png').header('cache-control', 'public, max-age=604800').send(buf));
  }
  const FAVICON = PWA_ICONS.get('icon-192.png');
  if (FAVICON) app.get('/favicon.ico', async (req: DomainValue, reply: DomainValue) =>
    reply.type('image/png').header('cache-control', 'public, max-age=604800').send(FAVICON));
  const artDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'art');
  const ART_FILES = new Map<DomainValue, DomainValue>();
  const registerArtFile = (key: string, filePath: string, type: string) => {
    try {
      const st = statSync(filePath);
      if (!st.isFile()) return;
      const etag = `"art-${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
      ART_FILES.set(key, { path: filePath, size: st.size, etag, type });
    } catch { /* optional art file */ }
  };
  try {
    for (const name of readdirSync(artDir)) {
      const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
      const type = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
        '.woff2': 'font/woff2' }[ext]; // the self-hosted display face rides the same allowlist as the art
      if (type) registerArtFile(name, join(artDir, name), type);
    }
  } catch { /* no art shipped — the flat fills stand in */ }
  const ART_VIDEOS = new Map<DomainValue, DomainValue>();
  try {
    const MEDIA_TYPES: DomainValue = { '.mp4': 'video/mp4', '.m4a': 'audio/mp4' };
    const mediaType = (n: DomainValue) => MEDIA_TYPES[n.toLowerCase().slice(n.lastIndexOf('.'))];
    for (const name of readdirSync(artDir))
      if (mediaType(name)) ART_VIDEOS.set(name, { path: join(artDir, name), size: statSync(join(artDir, name)).size, type: mediaType(name) });
    const hypeDir = join(artDir, 'hype');
    for (const name of readdirSync(hypeDir))
      if (mediaType(name)) ART_VIDEOS.set('hype/' + name, { path: join(hypeDir, name), size: statSync(join(hypeDir, name)).size, type: mediaType(name) });
  } catch { /* no motion shipped — the still plates stand in */ }
  for (const district of ['docks', 'neon', 'foundry', 'brick', 'canal', 'cathedral']) {
    const name = `nft/deed-${district}.jpg`;
    registerArtFile(name, join(artDir, name), 'image/jpeg');
  }
  const sendArtFile = (hit: DomainValue, req: DomainValue, reply: DomainValue, cacheControl: string) => {
    reply.header('cache-control', cacheControl).header('etag', hit.etag);
    if (req.headers['if-none-match'] === hit.etag) return reply.code(304).send();
    return reply.type(hit.type).header('content-length', String(hit.size)).send(createReadStream(hit.path));
  };
  const sendVideo = (key: DomainValue, req: DomainValue, reply: DomainValue, cacheControl = 'public, max-age=604800, immutable') => {
    const hit = ART_VIDEOS.get(key);
    if (!hit) return reply.code(404).send({ error: 'not_found' });
    reply.header('accept-ranges', 'bytes').header('cache-control', hit.cacheControl || cacheControl);
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] !== '' || m[2] !== '')) {
      const start = m[1] === '' ? Math.max(0, hit.size - Number(m[2])) : Number(m[1]);
      const end = (m[1] !== '' && m[2] !== '') ? Math.min(Number(m[2]), hit.size - 1) : hit.size - 1;
      if (start >= hit.size || start > end)
        return reply.code(416).header('content-range', `bytes */${hit.size}`).send();
      return reply.code(206).type(hit.type || 'video/mp4')
        .header('content-range', `bytes ${start}-${end}/${hit.size}`)
        .header('content-length', String(end - start + 1))
        .send(createReadStream(hit.path, { start, end }));
    }
    return reply.type(hit.type || 'video/mp4').header('content-length', String(hit.size)).send(createReadStream(hit.path));
  };
  const strategyArtDir = join(artDir, 'grand-strategy');
  const strategyScenes = ['city-atlas', 'council-chamber', ...['foundry', 'cathedral', 'neon', 'brick', 'canal', 'docks'].map((id: DomainValue) => `district-${id}`)];
  const strategyVariants = ['ambient', 'h3', 'rain', 'mist', 'night', 'dawn', 'streetlife', 'cinematic', 'snow', 'cinematic-take2'];
  const strategyFiles = new Map<DomainValue, DomainValue>();
  for (const name of ['scene-library.json', 'city-seal.webp', ...strategyScenes.map((id: DomainValue) => `${id}.webp`),
    ...strategyScenes.map((id: DomainValue) => `${id}.mp4`), ...strategyScenes.flatMap((id: DomainValue) => strategyVariants.map((variant: DomainValue) => `motion/${id}-${variant}.mp4`))]) {
    try {
      const path = join(strategyArtDir, name), stat = statSync(path);
      if (!stat.isFile()) continue;
      if (name.endsWith('.mp4')) ART_VIDEOS.set('grand-strategy/' + name, { path, size: stat.size, type: 'video/mp4', cacheControl: 'public, max-age=31536000, immutable' });
      else strategyFiles.set(name, { path, size: stat.size, type: name.endsWith('.webp') ? 'image/webp' : 'application/json; charset=utf-8' });
    } catch { /* The still view remains available while optional atmosphere exports are absent. */ }
  }
  const safeMediaFile = (file: DomainValue) => /^[A-Za-z0-9._-]+$/.test(String(file || '')) && !String(file).includes('..');
  const maybeRedirectMedia = (req: DomainValue, reply: DomainValue, file: DomainValue) => {
    if (!mediaBaseUrl) return null;
    if (!safeMediaFile(file)) return reply.code(404).send({ error: 'not_found' });
    const name = String(file || '').toLowerCase();
    // Keep same-origin fonts and JSON manifests local so CORS/fetch and font-src never fail across CDN redirects.
    if (name.endsWith('.woff2') || name.endsWith('.woff') || name.endsWith('.json')) return null;
    const pathname = String(req.url || '').split('?')[0];
    return reply.code(302)
      .header('cache-control', 'public, max-age=3600')
      .header('location', `${mediaBaseUrl}${pathname}`)
      .send();
  };
  app.get('/art/grand-strategy/:file', async (req: DomainValue, reply: DomainValue) => {
    const redirected = maybeRedirectMedia(req, reply, req.params.file);
    if (redirected) return redirected;
    const key = 'grand-strategy/' + req.params.file;
    if (ART_VIDEOS.has(key)) return sendVideo(key, req, reply, 'public, max-age=31536000, immutable');
    const hit = strategyFiles.get(req.params.file);
    if (!hit) return reply.code(404).send({ error: 'not_found' });
    const cc = String(req.params.file).endsWith('.webp') ? 'public, max-age=31536000, immutable' : 'public, max-age=300';
    return reply.type(hit.type).header('cache-control', cc).header('content-length', String(hit.size)).send(createReadStream(hit.path));
  });
  app.get('/art/grand-strategy/motion/:file', async (req: DomainValue, reply: DomainValue) => {
    const redirected = maybeRedirectMedia(req, reply, req.params.file);
    if (redirected) return redirected;
    return sendVideo('grand-strategy/motion/' + req.params.file, req, reply, 'public, max-age=31536000, immutable');
  });
  app.get('/art/:file', async (req: DomainValue, reply: DomainValue) => {
    const redirected = maybeRedirectMedia(req, reply, req.params.file);
    if (redirected) return redirected;
    const reqFile = String(req.params.file || '');
    const cacheHdr = req.query?.v ? 'public, max-age=31536000, immutable' : 'public, max-age=604800, immutable';
    // Wave 35 (#47): Serve matching .webp derivative automatically on Accept: image/webp for heavy PNG/JPG plates.
    if (/\.(?:png|jpe?g)$/i.test(reqFile) && /\bimage\/webp\b/i.test(String(req.headers.accept || ''))) {
      const webpKey = reqFile.replace(/\.(?:png|jpe?g)$/i, '.webp');
      const webpHit = ART_FILES.get(webpKey);
      if (webpHit) {
        reply.header('vary', 'Accept');
        return sendArtFile(webpHit, req, reply, cacheHdr);
      }
    }
    const hit = ART_FILES.get(reqFile);
    if (hit) return sendArtFile(hit, req, reply, cacheHdr);
    if (ART_VIDEOS.has(reqFile)) return sendVideo(reqFile, req, reply, cacheHdr);
    return reply.code(404).send({ error: 'not_found' });
  });
  app.get('/art/hype/:file', async (req: DomainValue, reply: DomainValue) => {
    const redirected = maybeRedirectMedia(req, reply, req.params.file);
    if (redirected) return redirected;
    return sendVideo('hype/' + req.params.file, req, reply);
  });
  app.get('/art/nft/:file', async (req: DomainValue, reply: DomainValue) => {
    const redirected = maybeRedirectMedia(req, reply, req.params.file);
    if (redirected) return redirected;
    const hit = ART_FILES.get('nft/' + req.params.file);
    if (!hit) return reply.code(404).send({ error: 'not_found' });
    return sendArtFile(hit, req, reply, 'public, max-age=604800');
  });
  const wikiEconomyDir = join(artDir, 'wiki-economy');
  const wikiEconomyFiles = new Map<DomainValue, DomainValue>();
  const wikiDiagramIds = ['economy-map', 'fee-split', 'deed-lifecycle', 'stock-rewards', 'token-supply', 'technology-stack'];
  const wikiEconomyTypes = new Map<string, string>([
    ...wikiDiagramIds.flatMap((id: DomainValue): Array<[string, string]> => ['', '-panel'].flatMap((suffix: DomainValue): Array<[string, string]> => [
      [`${id}${suffix}.png`, 'image/png'], [`${id}${suffix}.svg`, 'image/svg+xml; charset=utf-8'],
    ])),
    ['omerta-wiki-economy-poster.jpg', 'image/jpeg'],
    ['gallery.html', 'text/html; charset=utf-8'],
    ['captions.vtt', 'text/vtt; charset=utf-8'],
    ['transcript.md', 'text/plain; charset=utf-8'],
  ]);
  for (const [name, type] of wikiEconomyTypes) {
    try {
      const path = join(wikiEconomyDir, name), stat = statSync(path);
      if (stat.isFile()) wikiEconomyFiles.set(name, { path, size: stat.size, type });
    } catch { /* optional until the completed explainer ships */ }
  }
  const wikiMovieName = 'omerta-wiki-economy-1080p.mp4';
  const wikiMovieKey = 'wiki-economy/' + wikiMovieName;
  try {
    const path = join(wikiEconomyDir, wikiMovieName), stat = statSync(path);
    if (stat.isFile()) ART_VIDEOS.set(wikiMovieKey, { path, size: stat.size, type: 'video/mp4', cacheControl: 'no-cache' });
  } catch { /* no film player until the completed export ships */ }
  app.get('/art/wiki-economy/:file', async (req: DomainValue, reply: DomainValue) => {
    const name = req.params.file;
    if (name === wikiMovieName) return sendVideo(wikiMovieKey, req, reply, 'no-cache');
    const hit = wikiEconomyFiles.get(name);
    if (!hit) return reply.code(404).send({ error: 'not_found' });
    if (hit.type.startsWith('text/html')) reply.header('Content-Security-Policy',
      "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'; "
      + "style-src 'unsafe-inline'; img-src 'self'; media-src 'self'");
    return reply.type(hit.type).header('cache-control', 'no-cache').header('content-length', String(hit.size))
      .send(createReadStream(hit.path));
  });
  const MOTION_KEYS = [...ART_VIDEOS.keys()].filter((k: DomainValue) => k.startsWith('hype/')).map((k: DomainValue) => k.slice(5));
  app.get('/v1/art/motion', async (req: DomainValue, reply: DomainValue) => reply
    .header('cache-control', 'public, max-age=3600')
    .send({ clips: MOTION_KEYS.filter((k: DomainValue) => k.endsWith('.mp4')).map((k: DomainValue) => k.slice(0, -4)),
            beds: MOTION_KEYS.filter((k: DomainValue) => k.endsWith('.m4a')).map((k: DomainValue) => k.slice(0, -4)),
            ...(mediaBaseUrl ? { mediaBaseUrl } : {}) }));
  // ── ITEM ART: a generated photo per catalog entry when one shipped (public/art/<kind>-<id>.jpg —
  const ART_CATALOGS: DomainValue = { car: CARS, boat: PORT.BOATS, drug: DRUGS, gun: GUNS, vest: VESTS, good: GOODS };
  app.get('/v1/art/:kind/:id', async (req: DomainValue, reply: DomainValue) => {
    const photo = ART_FILES.get(`${req.params.kind}-${req.params.id}.jpg`);
    if (photo) {
      return sendArtFile(photo, req, reply, 'public, max-age=604800, immutable');
    }
    const list = Object.prototype.hasOwnProperty.call(ART_CATALOGS, req.params.kind) ? ART_CATALOGS[req.params.kind] : null;
    const item = list && list.find((x: DomainValue) => x.id === req.params.id);
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=604800, immutable');
    return reply.send(itemArt(req.params.kind, item));
  });
  app.get('/v1/avatar/:seed', async (req: DomainValue, reply: DomainValue) => {
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=604800, immutable');
    return reply.send(avatarSvg(String(req.params.seed || '').slice(0, 128)));
  });
  // ── THE MADE MAN — the bloodline portrait. The confirmed character-creation fee gates reveal;
  app.get('/v1/identity/:characterId/portrait.svg', async (req: DomainValue, reply: DomainValue) => {
    const identity = await identityRowFor(pool, req.params.characterId);
    const { row, frozen } = identity;
    if (!await canRevealPortrait(pool, identity)) {
      return reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'no-store')
        .send(unrevealedPortraitSvg());
    }
    reply.type('image/svg+xml; charset=utf-8')
      .header('cache-control', frozen ? 'public, max-age=86400' : 'public, max-age=300');
    return reply.send(portraitSvg(portraitStateOf(row)));
  });
  app.get('/v1/identity/:characterId', async (req: DomainValue, reply: DomainValue) => {
    const id = String(req.params.characterId || '').slice(0, 64);
    const identity = await identityRowFor(pool, id);
    const { row, frozen } = identity;
    if (!row) return reply.code(404).send({ error: 'not_found' });
    if (!await canRevealPortrait(pool, identity)) {
      reply.header('cache-control', 'no-store');
      return {
        name: 'Unrevealed OMERTA identity', status: 'locked',
        description: 'Artwork is sealed until the character-creation fee is confirmed. Free mint credits do not reveal artwork.',
        image: `${baseUrl}/v1/identity/${encodeURIComponent(id)}/portrait.svg`, attributes: [],
      };
    }
    const st = portraitStateOf(row);
    reply.header('cache-control', frozen ? 'public, max-age=86400' : 'public, max-age=300');
    return {
      name: `${row.name} — Generation ${row.generation}`,
      status: 'revealed',
      description: frozen
        ? 'A portrait of a bloodline in OMERTÀ, frozen when its first transfer was confirmed and indexed. '
          + 'It preserves the bloodline observed at that time. The entitlement never travels with the token.'
        : 'A soulbound portrait of a bloodline in OMERTÀ. The frame deepens with every generation '
          + 'buried; the insignia climbs with the street\'s rank. Held by the account, not by the token.',
      image: `${baseUrl}/v1/identity/${encodeURIComponent(id)}/portrait.svg`,
      attributes: portraitTraits(st),
    };
  });
  app.get('/v1/deeds/plate/:tokenId', async (req: DomainValue, reply: DomainValue) => {
    const tokenId = String(req.params.tokenId || '').replace(/\.svg$/i, '').slice(0, 128);
    const d = /^[0-9]+$/.test(tokenId) ? await Deeds.deedByToken(pool, tokenId) : null;
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=300');
    return reply.send(Deeds.deedPlateSvg(d || {}));
  });
  app.get('/deed/:tokenId', async (req: DomainValue, reply: DomainValue) => {
    const tokenId = String(req.params.tokenId || '').replace(/\.svg$/i, '').slice(0, 128);
    const d = /^[0-9]+$/.test(tokenId) ? await Deeds.deedByToken(pool, tokenId) : null;
    reply.type('text/html; charset=utf-8').header('cache-control', 'public, max-age=120');
    return reply.send(Deeds.deedPage(d, { gameUrl: baseUrl }));
  });
  const CARD_TYPES = new Set(['legend', 'wanted', 'whacked', 'join', 'arena', 'blotter', 'paper']);
  const clip = (s: DomainValue) => String(s || '').slice(0, 48);
  const renderWarrantSvg = async (rawName: DomainValue, rawRef: DomainValue) => {
    const w = await Syndicate.warrantDossier(pool, rawName);
    return Syndicate.warrantCard(w.found ? w : { kind: 'crew', headline: 'Syndicate Warrant', creatorName: 'The City', creatorLevel: 1 }, rawRef ? clip(rawRef) : w.refCode);
  };
  app.get('/v1/u/:name', async (req: DomainValue, reply: DomainValue) =>            // the safe public dossier (JSON)
    Cards.publicDossier(pool, clip(req.params.name)));
  app.get('/card/:type/:name', async (req: DomainValue, reply: DomainValue) => {    // the shareable 1200×630 poster (.png for feeds, else SVG)
    const wantPng = req.params.name.endsWith('.png');     // X/Twitter won't unfurl an SVG — /card/legend/<name>.png
    const rawName = clip(wantPng ? req.params.name.slice(0, -4) : req.params.name);
    const ref = clip(req.query.ref || rawName);
    const by = req.query.by ? clip(req.query.by) : '';
    let svg: DomainValue;
    if (req.params.type === 'warrant') {
      svg = await renderWarrantSvg(rawName, req.query.ref);
    } else if (req.params.type === 'arena') {
      const ab = await arenaBoard(pool, { baseUrl }).catch(() => null);
      svg = Cards.card('arena', {
        livingAgents: ab?.humansVsMachines?.machines?.living ?? ab?.economy?.agents ?? 0,
        topLeader: ab?.leaderboard?.[0]?.name || '',
        headline: ab?.activity?.[0]?.summary || '',
      }, ref);
    } else if (req.params.type === 'blotter') {
      const bb = await cityBlotterBoard(pool, { baseUrl, limit: 3 }).catch(() => null);
      svg = Cards.card('blotter', {
        headline: bb?.blotter?.[0]?.headline || '',
        livingPlayers: bb?.pulse?.livingPlayers ?? 0,
        livingAgents: bb?.pulse?.livingAgents ?? 0,
        openWarrants: bb?.pulse?.openWarrants ?? 0,
      }, ref);
    } else if (req.params.type === 'paper') {
      const pb = await cityPaperBoard(pool).catch(() => null);
      const ev = cityEventOf(dayOf());
      svg = Cards.card('paper', {
        headline: pb?.headline || '',
        total: pb?.total ?? 0,
        cityEvent: ev?.name || 'Evening Edition',
      }, ref);
    } else {
      const type = CARD_TYPES.has(req.params.type) ? req.params.type : 'legend';
      const d = await Cards.publicDossier(pool, rawName);
      const payload: DomainValue = d.found ? { ...d } : { name: rawName, gang: null, level: 1, kills: 0 };
      if (type === 'whacked' && by) payload.subject = `put in the ground by ${by}`;
      svg = Cards.card(type, payload, ref);
    }
    if (wantPng) {
      const png = await renderPng(svg);                   // null when no rasterizer is installed → fall back to SVG
      if (png) { reply.type('image/png').header('cache-control', 'public, max-age=60'); return reply.send(png); }
    }
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=60');
    return reply.send(svg);
  });
  app.get('/card/beef/:a/:b', async (req: DomainValue, reply: DomainValue) => {
    const wantPng = req.params.b.endsWith('.png');
    const nameB = clip(wantPng ? req.params.b.slice(0, -4) : req.params.b);
    const nameA = clip(req.params.a);
    const ref = clip(req.query.ref || nameA);
    const d = await Cards.beefDossier(pool, nameA, nameB);
    const svg = Cards.beefCard(d, ref);
    if (wantPng) {
      const png = await renderPng(svg);
      if (png) { reply.type('image/png').header('cache-control', 'public, max-age=300'); return reply.send(png); }
    }
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=300');
    return reply.send(svg);
  });
  app.get('/u/:name', async (req: DomainValue, reply: DomainValue) => {             // the public profile page (the champion destination)
    const name = clip(req.params.name);
    const d = await Cards.publicDossier(pool, name);
    reply.type('text/html; charset=utf-8');
    return reply.send(Cards.profilePage(d, baseUrl, clip(req.query.ref || name), {
      cardType: req.query.card === 'whacked' ? 'whacked' : 'legend',
      killer: req.query.by ? clip(req.query.by) : '',
    }));
  });
  app.get('/beef/:a/:b', async (req: DomainValue, reply: DomainValue) => {          // the shareable rivalry page (og:image = the beef card)
    const nameA = clip(req.params.a), nameB = clip(req.params.b);
    const d = await Cards.beefDossier(pool, nameA, nameB);
    reply.type('text/html; charset=utf-8');
    return reply.send(Cards.beefPage(d, baseUrl, clip(req.query.ref || nameA)));
  });
  app.get('/card/rivalry/:a/:b', async (req: DomainValue, reply: DomainValue) => {
    const wantPng = req.params.b.endsWith('.png');
    const nameB = clip(wantPng ? req.params.b.slice(0, -4) : req.params.b);
    const nameA = clip(req.params.a);
    const ref = clip(req.query.ref || nameA);
    const d = await Cards.rivalryDossier(pool, nameA, nameB);
    const svg = Cards.rivalryCard(d, ref);
    if (wantPng) {
      const png = await renderPng(svg);
      if (png) { reply.type('image/png').header('cache-control', 'public, max-age=300'); return reply.send(png); }
    }
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=300');
    return reply.send(svg);
  });
  app.get('/rivalry/:a/:b', async (req: DomainValue, reply: DomainValue) => {
    const nameA = clip(req.params.a), nameB = clip(req.params.b);
    const d = await Cards.rivalryDossier(pool, nameA, nameB);
    reply.type('text/html; charset=utf-8');
    return reply.send(Cards.rivalryPage(d, baseUrl, clip(req.query.ref || nameA)));
  });
  app.get('/card/caper/:code', async (req: DomainValue, reply: DomainValue) => {
    const raw = String(req.params.code || '');
    const wantPng = raw.endsWith('.png');
    const code = clip(wantPng ? raw.slice(0, -4) : raw);
    const ghost = req.query?.ghost ? clip(req.query.ghost) : undefined;
    const ref = req.query?.ref ? clip(req.query.ref) : ghost;
    const board = await publicCaperSeedBoard(pool, code, ghost);
    const svg = Cards.caperCard(board, ref || null);
    if (wantPng) {
      const png = await renderPng(svg);
      if (png) { reply.type('image/png').header('cache-control', 'public, max-age=180'); return reply.send(png); }
    }
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=180');
    return reply.send(svg);
  });
  app.get('/caper/:code', async (req: DomainValue, reply: DomainValue) => {
    const code = clip(req.params.code);
    const ghost = req.query?.ghost ? clip(req.query.ghost) : undefined;
    const ref = req.query?.ref ? clip(req.query.ref) : ghost;
    const board = await publicCaperSeedBoard(pool, code, ghost);
    reply.type('text/html; charset=utf-8');
    return reply.send(Cards.caperPage(board, baseUrl, ref || null));
  });
  app.get('/card/case/:code', async (req: DomainValue, reply: DomainValue) => {
    const raw = String(req.params.code || '');
    const wantPng = raw.endsWith('.png');
    const code = clip(wantPng ? raw.slice(0, -4) : raw);
    const ref = req.query?.ref ? clip(req.query.ref) : undefined;
    const mystery = await communityMysteryByCode(pool, code);
    const svg = Cards.caseCard(mystery, ref || null);
    if (wantPng) {
      const png = await renderPng(svg);
      if (png) { reply.type('image/png').header('cache-control', 'public, max-age=300'); return reply.send(png); }
    }
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=300');
    return reply.send(svg);
  });
  app.get('/case/:code', async (req: DomainValue, reply: DomainValue) => {
    const code = clip(req.params.code);
    const ref = req.query?.ref ? clip(req.query.ref) : undefined;
    const mystery = await communityMysteryByCode(pool, code);
    reply.type('text/html; charset=utf-8');
    return reply.send(Cards.casePage(mystery, baseUrl, ref || null));
  });
  app.get('/card/skills/:name', async (req: DomainValue, reply: DomainValue) => {
    const raw = String(req.params.name || '');
    const wantPng = raw.endsWith('.png');
    const name = clip(wantPng ? raw.slice(0, -4) : raw);
    const ref = req.query?.ref ? clip(req.query.ref) : name;
    const d = await Cards.skillsDossier(pool, name);
    const svg = Cards.skillsCard(d, ref || null);
    if (wantPng) {
      const png = await renderPng(svg);
      if (png) { reply.type('image/png').header('cache-control', 'public, max-age=120'); return reply.send(png); }
    }
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=120');
    return reply.send(svg);
  });
  app.get('/skills/:name', async (req: DomainValue, reply: DomainValue) => {
    const name = clip(req.params.name);
    const ref = req.query?.ref ? clip(req.query.ref) : undefined;
    const d = await Cards.skillsDossier(pool, name);
    reply.type('text/html; charset=utf-8');
    return reply.send(Cards.skillsPage(d, baseUrl, ref || null));
  });
  const serveWireCard = async (req: DomainValue, reply: DomainValue, wantPng: boolean) => {
    const ref = req.query?.ref ? clip(req.query.ref) : null;
    const d = await Cards.wireDossier(pool);
    const svg = Cards.wireCard(d, ref);
    if (wantPng) {
      const png = await renderPng(svg);
      if (png) { reply.type('image/png').header('cache-control', 'public, max-age=60'); return reply.send(png); }
    }
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=60');
    return reply.send(svg);
  };
  app.get('/card/wire', async (req: DomainValue, reply: DomainValue) => serveWireCard(req, reply, false));
  app.get('/card/wire.png', async (req: DomainValue, reply: DomainValue) => serveWireCard(req, reply, true));
  app.get('/wire', async (req: DomainValue, reply: DomainValue) => {
    const ref = req.query?.ref ? clip(req.query.ref) : null;
    const d = await Cards.wireDossier(pool);
    reply.type('text/html; charset=utf-8');
    return reply.send(Cards.wirePage(d, baseUrl, ref));
  });
  app.get('/warrant/:id', async (req: DomainValue, reply: DomainValue) => {
    const id = clip(req.params.id);
    const w = await Syndicate.warrantDossier(pool, id);
    reply.type('text/html; charset=utf-8');
    return reply.send(Syndicate.warrantPage(w, baseUrl, req.query.ref ? clip(req.query.ref) : w.refCode));
  });
  app.get('/badge/agent/:code', async (req: DomainValue, reply: DomainValue) => {
    const svg = await Syndicate.agentBadgeSvg(pool, clip(req.params.code));
    reply.type('image/svg+xml; charset=utf-8').header('cache-control', 'public, max-age=300');
    return reply.send(svg);
  });
  let agentsMd = '# OMERTÀ — Agent Player Guide\n\nSee GET /openapi.json and GET /v1/rules.';
  try { agentsMd = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'AGENT-PLAYER-GUIDE.md'), 'utf8'); } catch {
    try { agentsMd = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'AGENTS.md'), 'utf8'); } catch { /* headless */ }
  }
  const sendCachedText = (req: DomainValue, reply: DomainValue, contentType: string, body: string, maxAgeSec = 300) => {
    const etag = `W/"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
    reply.header('cache-control', `public, max-age=${maxAgeSec}`).header('etag', etag);
    if (String(req.headers?.['if-none-match'] || '').trim() === etag) return reply.code(304).send();
    return reply.type(contentType).send(body);
  };
  const serveAgents = async (req: DomainValue, reply: DomainValue) =>
    sendCachedText(req, reply, 'text/markdown; charset=utf-8', agentsMd, 300);
  app.get('/agents', serveAgents);            // the clean external agent player guide
  app.get('/AGENTS.md', serveAgents);         // the conventional filename agents look for
  app.get('/.well-known/oauth-protected-resource', async (req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'public, max-age=3600');
    return {
      resource: `${baseUrl}/mcp`,
      bearer_methods_supported: ['header'],
      resource_documentation: `${baseUrl}/agents`,
      scopes_supported: [
        'omerta.player.read', 'omerta.inventory.read', 'omerta.world.read',
        'omerta.mysteries.read', 'omerta.social.read', 'omerta.economy.read',
        'omerta.actions.prepare',
      ],
    };
  });
  let llmsCache: string | null = null;
  app.get('/llms.txt', async (req: DomainValue, reply: DomainValue) =>
    sendCachedText(req, reply, 'text/markdown; charset=utf-8', (llmsCache ||= llmsTxt({ baseUrl })), 300));
  app.get('/robots.txt', async (req: DomainValue, reply: DomainValue) => reply.type('text/plain; charset=utf-8').send(siteRobots(baseUrl)));
  app.get('/sitemap.xml', async (req: DomainValue, reply: DomainValue) => reply.type('application/xml; charset=utf-8')
    .header('cache-control', 'public, max-age=3600').send(
      siteSitemap(baseUrl, { legalReady: { terms: legalPage('terms').ready, dmca: legalPage('dmca').ready } })));
  app.get('/openapi.json', async (req: DomainValue, reply: DomainValue) =>
    sendCachedJson(req, reply, {
      key: `openapi:full:${baseUrl}`,
      ttlMs: 300_000,
      cacheControl: 'public, max-age=300, stale-while-revalidate=3600',
      compute: () => buildOpenApi(routeRegistry, { baseUrl }),
    }));
  app.get('/openapi/core.json', async (req: DomainValue, reply: DomainValue) =>
    sendCachedJson(req, reply, {
      key: `openapi:core:${baseUrl}`,
      ttlMs: 300_000,
      cacheControl: 'public, max-age=300, stale-while-revalidate=3600',
      compute: () => buildOpenApiSlice(routeRegistry, 'core', { baseUrl }),
    }));
  app.get('/openapi/syndicate.json', async (req: DomainValue, reply: DomainValue) =>
    sendCachedJson(req, reply, {
      key: `openapi:syndicate:${baseUrl}`,
      ttlMs: 300_000,
      cacheControl: 'public, max-age=300, stale-while-revalidate=3600',
      compute: () => buildOpenApiSlice(routeRegistry, 'syndicate', { baseUrl }),
    }));
  app.get('/openapi/markets.json', async (req: DomainValue, reply: DomainValue) =>
    sendCachedJson(req, reply, {
      key: `openapi:markets:${baseUrl}`,
      ttlMs: 300_000,
      cacheControl: 'public, max-age=300, stale-while-revalidate=3600',
      compute: () => buildOpenApiSlice(routeRegistry, 'markets', { baseUrl }),
    }));
  const pool = await makeDb();
  app.decorate('pool', pool);
  const BLEED_BLOCKED_DIRECT_POST_ROUTES = new Set([
    '/v1/character/mint',
    '/v1/character/reroll',
    '/v1/character/forge',
    '/v1/bonds/:id/claim',
    '/v1/identity/mint',
  ]);
  const BUILD_RESHAPE_DIRECT_POST_ROUTES = new Set([
    '/v1/character/reroll',
    '/v1/character/forge',
  ]);
  app.addHook('onRoute', (r: DomainValue) => {
    const methods = Array.isArray(r.method) ? r.method : [r.method];
    if (!methods.includes('POST') || typeof r.handler !== 'function') return;
    if (r.url === '/v1/streets/:targetId/rescue') {
      const orig = r.handler;
      r.handler = function rescueAllowTargetBleedingHandler(this: DomainValue, ...args: DomainValue[]) {
        return G.runAllowingTargetBleeding(() => orig.apply(this, args));
      };
      return;
    }
    if (BLEED_BLOCKED_DIRECT_POST_ROUTES.has(r.url)) {
      const orig = r.handler;
      const requireStreetActor = BUILD_RESHAPE_DIRECT_POST_ROUTES.has(r.url);
      r.handler = async function directRouteBleedGateHandler(this: DomainValue, req: DomainValue, reply: DomainValue) {
        const sub = req?.user?.sub;
        if (sub) {
          await G.settleBleedIfDue(pool, sub);
          await G.assertAccountNotBleeding(pool, sub);
          if (requireStreetActor) {
            const chRow = (await pool.query(
              'SELECT jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE account_id=$1 AND alive LIMIT 1',
              [sub],
            )).rows[0];
            if (chRow) {
              G.assertStreetActor(chRow as unknown as CharacterRecord, {
                hospCode: 'hosp',
                msgs: {
                  jailed: 'Cannot reshape your build from lockup.',
                  safe: 'Surface from the safehouse before reshaping your build.',
                  witpro: 'Cannot reshape your build under witness protection.',
                },
              });
            }
          }
        }
        return orig.call(this, req, reply);
      };
    }
  });
  await app.register(jwt, {
    secret: process.env.JWT_SECRET || 'dev-secret-change-me',
    verify: { algorithms: ['HS256'] },
  });

  app.setErrorHandler((err: DomainValue, req: DomainValue, reply: DomainValue) => {
    if (err instanceof G.GameError) return reply.code(400).send({ error: err.code, message: err.message, ...(err.data || {}) });
    if (err?.code === '22021') {
      return reply.code(400).send({ error: 'invalid_input', message: 'Invalid NUL byte in request.' });
    }
    if (/^(FAST_JWT_|FST_JWT_)/.test(String(err.code || '')) || err.statusCode === 401)
      return reply.code(401).send({ error: 'auth' });
    if (isDbDown(err)) {
      req.log?.error?.({ err }, 'database unreachable');
      console.error('[db] unreachable:', err.message);
      return reply.code(503).header('retry-after', '15').send({ error: 'db_down' });
    }
    if (err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: 'bad_request', code: err.code || null, message: err.message });
    }
    const retry = G.deadlockToRetry(err);
    if (retry !== err && retry instanceof G.GameError)
      return reply.code(400).send({ error: retry.code, message: retry.message });
    req.log?.error?.(err); console.error(`[500] ${req.method} ${req.url}`, err);
    void reportUnhandledError(err, {
      service: 'omerta-api',
      surface: 'http',
      method: req.method,
      url: req.url,
      reqId: req.reqId,
      statusCode: 500,
    });
    return reply.code(500).send({ error: 'internal' });
  });
  const elLoopDelay = monitorEventLoopDelay({ resolution: 20 });
  elLoopDelay.enable();
  const reqRing = new Array(4096); let reqRingI = 0;
  let totalReqCount = 0; let totalErr4xx = 0; let totalErr5xx = 0;
  const minuteBuckets = new Map<DomainValue, DomainValue>(); // minute-epoch → { n, e4, e5 }
  // Wave 35 (#48): Track cumulative count + rolling 64-sample latency ring per mounted route without 128-route silent eviction.
  const routeMetrics = new Map<string, { count: number; samples: number[] }>();
  app.addHook('onRequest', async (req: DomainValue, reply: DomainValue) => {
    const incomingId = typeof req.headers['x-request-id'] === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(req.headers['x-request-id'])
      ? req.headers['x-request-id'] : uid();
    req.reqId = incomingId;
    const cspNonceEnabled = process.env.CSP_NONCE === 'on'
      || (process.env.CSP_ENFORCE === 'on' && process.env.CSP_NONCE !== 'off');
    if (cspNonceEnabled) {
      req.cspNonce = crypto.randomBytes(16).toString('base64');
    }
    requestLogContext.enterWith({
      reqId: incomingId,
      method: req.method,
      url: String(req.url || '').split('?')[0],
    });
    reply.header('x-request-id', incomingId);
  });
  app.addHook('onResponse', async (req: DomainValue, reply: DomainValue) => {
    const ms = reply.elapsedTime || 0;
    reqRing[reqRingI] = ms; reqRingI = (reqRingI + 1) % reqRing.length;
    totalReqCount++;
    if (reply.statusCode >= 500) totalErr5xx++;
    else if (reply.statusCode >= 400) totalErr4xx++;
    const min = Math.floor(Date.now() / 60_000);
    let b = minuteBuckets.get(min);
    if (!b) { minuteBuckets.set(min, b = { n: 0, e4: 0, e5: 0 }); for (const k of minuteBuckets.keys()) if (k < min - 6) minuteBuckets.delete(k); }
    b.n++; if (reply.statusCode >= 500) b.e5++; else if (reply.statusCode >= 400) b.e4++;
    const routePath = req.routeOptions?.url;
    if (routePath && routePath.startsWith('/v1/')) {
      const rKey = `${req.method} ${routePath}`;
      let entry = routeMetrics.get(rKey);
      if (!entry) {
        entry = { count: 0, samples: [] };
        routeMetrics.set(rKey, entry);
      }
      entry.count++;
      entry.samples.push(ms);
      if (entry.samples.length > 64) entry.samples.shift();
    }
    if (ms > 1000) console.warn(JSON.stringify({ level: 'warn', event: 'slow_request', reqId: req.reqId, method: req.method, url: req.routeOptions?.url || req.url.split('?')[0], statusCode: reply.statusCode, ms: Math.round(ms) }));
  });
  const routeStatsSummary = () => [...routeMetrics.entries()]
    .map(([route, entry]) => {
      const sorted = [...entry.samples].sort((a, b) => a - b);
      const p95Ms = sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]) : 0;
      return { route, count: entry.count, p95Ms };
    });
  const loadStats = () => {
    const nowMin = Math.floor(Date.now() / 60_000);
    let n = 0, e4 = 0, e5 = 0;
    for (const [k, b] of minuteBuckets) if (k > nowMin - 5) { n += b.n; e4 += b.e4; e5 += b.e5; }
    const xs = reqRing.filter((v: DomainValue) => v !== undefined).sort((a: DomainValue, b: DomainValue) => a - b);
    const slowestRoutes = routeStatsSummary()
      .filter((r) => (routeMetrics.get(r.route)?.samples.length || 0) >= 3)
      .sort((a, b) => b.p95Ms - a.p95Ms)
      .slice(0, 5)
      .map(({ route, p95Ms }) => ({ route, p95Ms }));
    return { req5m: n, err4xx5m: e4, err5xx5m: e5,
      p95Ms: xs.length ? Math.round(xs[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))]) : 0,
      maxMs: xs.length ? Math.round(xs[xs.length - 1]) : 0,
      eventLoopLagP95Ms: Math.round((elLoopDelay.percentile(95) || 0) / 1e6),
      pgPool: {
        total: Number((pool as DomainValue).totalCount || 0),
        idle: Number((pool as DomainValue).idleCount || 0),
        waiting: Number((pool as DomainValue).waitingCount || 0),
      },
      slowestRoutes };
  };

  const healthTtl = () => Number(process.env.HEALTH_TTL_MS ?? 2000);
  let healthAt = 0, healthBody: DomainValue = null, healthCode = 200, healthInFlight: DomainValue = null, clusterRef: DomainValue = null;
  const checkHealth = async () => {
    const db = await pingDb(pool);
    const body: DomainValue = {
      ok: db.ok,
      db: db.ok ? 'up' : (db.down ? 'unreachable' : 'error'),
      dbLatencyMs: db.ms,
      uptimeSeconds: Math.round(process.uptime()),
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
      clientBundles: { ready: Boolean(clientShell.distBundlesReady), revision: clientShell.revision },
      load: loadStats(),
      ...(clusterRef ? { cluster: clusterRef.health() } : {}),
      at: new Date().toISOString(),
    };
    const code = db.ok ? 200 : 503;
    if (!db.ok) body.error = db.error;
    if (db.ok) try {
      const hb = await pool.query('SELECT beat_at FROM worker_heartbeat WHERE id = 1');
      if (hb.rows[0]) {
        const ageSec = Math.round((Date.now() - new Date(hb.rows[0].beat_at).getTime()) / 1000);
        body.worker = { beatAgoSeconds: ageSec, stale: ageSec > WORKER_STALE_SEC };
      }
    } catch { /* the worker_heartbeat read failing is itself a DB issue, already covered by body.db */ }
    return { body, code };
  };
  app.get('/health', { logLevel: 'silent' }, async (req: DomainValue, reply: DomainValue) => {
    reply.header('cache-control', 'no-store');
    if (Date.now() - healthAt >= healthTtl()) {
      healthInFlight ||= checkHealth()
        .then((r: DomainValue) => { healthAt = Date.now(); healthBody = r.body; healthCode = r.code; })
        .catch(() => { healthAt = Date.now(); healthBody = { ok: false, db: 'error' }; healthCode = 503; })
        .finally(() => { healthInFlight = null; });
      await healthInFlight;
    }
    if (healthCode !== 200) {
      app.log.warn({ statusCode: healthCode, health: healthBody }, 'health check degraded');
      reply.code(healthCode).header('retry-after', '15');
    }
    return healthBody;
  });
  const cachedJwtVerified = Symbol('cachedJwtVerified');
  const cachedJwtError = Symbol('cachedJwtError');
  const cachedAuthAccount = Symbol('cachedAuthAccount');
  const verifyJwtOnce = async (req: DomainValue) => {
    if (req[cachedJwtVerified] !== undefined) {
      if (!req[cachedJwtVerified]) {
        throw req[cachedJwtError] || Object.assign(new Error('jwt_invalid'), { statusCode: 401, code: 'FST_JWT_AUTHORIZATION_TOKEN_INVALID' });
      }
      return;
    }
    try {
      const authHeader = req.headers?.authorization;
      if (typeof authHeader === 'string' && /^bearer\s*$/i.test(authHeader.trim())) {
        throw Object.assign(new Error('Missing authorization token'), { statusCode: 401, code: 'FST_JWT_NO_AUTHORIZATION_IN_HEADER' });
      }
      await req.jwtVerify();
      req[cachedJwtVerified] = true;
    } catch (err: DomainValue) {
      const authErr = (err && typeof err === 'object' && (/^(FAST_JWT_|FST_JWT_)/.test(String(err.code || '')) || err.statusCode === 401))
        ? err
        : Object.assign(new Error('Invalid authorization header'), { statusCode: 401, code: 'FST_JWT_AUTHORIZATION_TOKEN_INVALID' });
      req[cachedJwtVerified] = false;
      req[cachedJwtError] = authErr;
      throw authErr;
    }
  };
  const loadAuthAccountOnce = async (req: DomainValue) => {
    if (req[cachedAuthAccount] !== undefined) return req[cachedAuthAccount];
    const row = (await pool.query(
      'SELECT a.status, a.token_version, ap.agent_flag, ap.capo_recruits, ap.capo_recruits_at FROM accounts a LEFT JOIN account_persistent ap ON ap.account_id=a.id WHERE a.id=$1',
      [req.user.sub])).rows[0] || null;
    req[cachedAuthAccount] = row;
    return row;
  };
  const auth = async (req: DomainValue, reply: DomainValue) => {
    await verifyJwtOnce(req);
    const a = await loadAuthAccountOnce(req);
    if (!a || a.status === 'banned') return reply.code(403).send({ error: 'banned' });
    if (req.user.tv !== undefined && Number(req.user.tv) !== Number(a.token_version))
      return reply.code(401).send({ error: 'token_revoked' });
    if (rateLimitsEnabled() && a.agent_flag && (req.method === 'GET' || req.method === 'HEAD')) {
      const routeUrl = req.routeOptions?.url || req.url;
      const limited = await checkRateLimit({ accountId: req.user.sub, agent: true, path: routeUrl,
        capoRecruits: effectiveCapoRecruits(a.capo_recruits, a.capo_recruits_at),
        turnObservation: routeUrl === '/v1/agent/turn',
        crimeChallenge: routeUrl === '/v1/crimes/:id/challenge',
        agentRead: true });
      if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
        .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
    }
  };
  const timingMatch = (secret: DomainValue, given: DomainValue) => {
    if (!secret || typeof secret !== 'string' || typeof given !== 'string') return false;
    const a = Buffer.from(given), b = Buffer.from(secret);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const parseNamedModKeys = (): Array<{ operator: string; secret: string }> => {
    const raw = String(process.env.MOD_KEYS || '').trim();
    if (!raw) return [];
    const out: Array<{ operator: string; secret: string }> = [];
    for (const part of raw.split(',')) {
      const idx = part.indexOf(':');
      if (idx <= 0) continue;
      const operator = part.slice(0, idx).trim().slice(0, 64);
      const secret = part.slice(idx + 1).trim();
      if (operator && secret) out.push({ operator, secret });
    }
    return out;
  };
  const modKeyOk = (given: DomainValue, readOnly = false): { role: 'write' | 'read'; operator: string } | false => {
    for (const entry of parseNamedModKeys()) {
      if (timingMatch(entry.secret, given)) return { role: 'write', operator: entry.operator };
    }
    if (timingMatch(process.env.MOD_KEY, given)) return { role: 'write', operator: 'mod' };
    if (readOnly && timingMatch(process.env.MOD_READ_KEY, given)) return { role: 'read', operator: 'mod-read' };
    return false;
  };
  const moderatorAuthenticated = Symbol('moderatorAuthenticated');
  const modAuth = async (req: DomainValue, reply: DomainValue) => {
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if (req[moderatorAuthenticated] === 'write' || (isRead && req[moderatorAuthenticated] === 'read')) return;
    const match = modKeyOk(req.headers['x-mod-key'], isRead);
    if (!match) {
      if (rateLimitsEnabled()) {
        const limited = await checkAuthRateLimit({ ip: 'mod:' + req.clientIp });
        if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
          .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
      }
      return reply.code(401).send({ error: 'mod_auth' });
    }
    if (rateLimitsEnabled()) {
      const limited = isRead
        ? await checkReadLimit({ accountId: 'mod-read:' + req.clientIp })
        : await checkAuthRateLimit({ ip: 'mod-write:' + req.clientIp });
      if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
        .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
    }
    req[moderatorAuthenticated] = match.role;
    req.modOperator = match.operator;
    if (!isRead) {
      const concretePath = String(req.url || req.routeOptions?.url || '').split('?')[0] || (req.routeOptions?.url || '/');
      // Wave 35 (#49): Fail-closed attributed mod_actions audit insert before destructive mod mutations.
      await pool.query('INSERT INTO mod_actions (id, ip, method, path, by_mod) VALUES ($1,$2,$3,$4,$5)',
        [uid(), req.clientIp, req.method, concretePath, match.operator]);
    }
  };
  app.addHook('onRequest', async (req: DomainValue, reply: DomainValue) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const route = routeRegistryMap.get(`${req.method} ${req.routeOptions.url}`);
      if (route?.authKind === 'modAuth') await modAuth(req, reply);
    }
  });
  registerSiteAnalytics(app, { pool, modAuth, baseUrl });
  registerAdminTelemetry(app, { pool, modAuth });
  registerFlashpoints(app, { pool, auth });
  registerWarRoom(app, { pool, auth });
  app.get('/v1/mod/actions', { preHandler: modAuth }, async (req: DomainValue) => {
    const rawLimit = Number(req.query?.limit);
    const n = Math.min(200, Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 100));
    const [rows, recentBans] = await Promise.all([
      pool.query('SELECT id, at, ip, method, path, by_mod FROM mod_actions ORDER BY at DESC LIMIT $1', [n]),
      pool.query('SELECT account_id, kind, reason, by_mod, created_at FROM bans ORDER BY created_at DESC LIMIT $1', [Math.min(50, n)]),
    ]);
    return { actions: rows.rows, recentBans: recentBans.rows };
  });
  // Wave 35 (#48): Prometheus text-format metrics endpoint behind modAuth.
  app.get('/metrics', { preHandler: modAuth }, async (_req: DomainValue, reply: DomainValue) => {
    const stats = loadStats();
    const mem = process.memoryUsage();
    const text = formatPrometheusMetrics({
      uptimeSeconds: Math.round(process.uptime()),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      eventLoopLagP95Ms: stats.eventLoopLagP95Ms,
      pgPool: stats.pgPool,
      http: {
        total: totalReqCount,
        err4xx: totalErr4xx,
        err5xx: totalErr5xx,
        p95Ms: stats.p95Ms,
        maxMs: stats.maxMs,
      },
      routes: routeStatsSummary().sort((a, b) => b.count - a.count),
      cluster: clusterRef ? clusterRef.health() : undefined,
    });
    return reply.type('text/plain; version=0.0.4; charset=utf-8').header('cache-control', 'no-store').send(text);
  });

  // ── the live intel-feed socket & SSE registries ────────────────────────────────────────────────
  const wsClients = new Map<DomainValue, DomainValue>(); // accountId -> Set<socket>
  const wsCoverage = new Map<DomainValue, DomainValue>(); // accountId -> { accountId, characterId, loc, gangId, agent, npc }
  const agentSseStreams = new Map<string, Set<() => void>>(); // accountId -> Set<closeFn>
  const blotterSseStreams = new Set<() => void>();
  const AGENT_SSE_MAX_PER_ACCOUNT = 4;
  const localCloseSockets = (accountId: DomainValue, code: DomainValue, reason: DomainValue) => {
    const s = wsClients.get(accountId);
    if (s) {
      for (const sock of [...s]) { try { sock.close(code, reason); } catch { /* already gone */ } }
    }
    const sse = agentSseStreams.get(String(accountId));
    if (sse) {
      for (const closeFn of [...sse]) { try { closeFn(); } catch { /* already gone */ } }
    }
  };
  const cluster = createClusterCoordinator({
    bus: G.bus,
    wsClients,
    wsCoverage,
    localCloseSockets,
    onRemoteProjectionHint: () => {},
  });
  clusterRef = cluster;
  app.decorate('cluster', cluster);
  const onAgentIndicted = (ev: DomainValue) => {
    if (!ev?.accountId) return;
    void Syndicate.emitAgentWakeup(pool, {
      accountId: String(ev.accountId),
      topic: 'law.indicted',
      payload: {
        characterId: ev.characterId || null,
        exposure: Number(ev.exposure || 0),
        indictedAt: ev.indictedAt || new Date().toISOString(),
        ...(ev.source ? { source: ev.source } : {}),
      },
    }).catch(() => {});
  };
  G.bus.on('agent:indicted', onAgentIndicted);
  app.addHook('preClose', async () => {
      for (const s of [...wsClients.values()]) {
        for (const sock of [...s]) { try { sock.close(1001, 'shutdown'); } catch { /* already gone */ } }
      }
      for (const s of [...agentSseStreams.values()]) {
        for (const closeFn of [...s]) { try { closeFn(); } catch { /* already gone */ } }
      }
      for (const closeFn of [...blotterSseStreams]) { try { closeFn(); } catch { /* already gone */ } }
    });
  app.addHook('onClose', async () => {
      G.bus.off('agent:indicted', onAgentIndicted);
      elLoopDelay.disable();
      await closeRateLimiter();
      await cluster.close();
      if (pool.isPglite) await pool.end();
    });
  const closeAccountSockets = (accountId: DomainValue, code: DomainValue, reason: DomainValue) => cluster.closeAccountSockets(accountId, code, reason);
  const closeSocketsOnKill = async (result: DomainValue, victimCharId: DomainValue) => {
    try {
      if (!(result && (result.kill === true || result.killed === true)) || !victimCharId) return;
      const acc = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [victimCharId])).rows[0];
      if (acc) closeAccountSockets(acc.account_id, 4009, 'gang_changed');
    } catch (e: DomainValue) { console.error('kill socket-close (post-commit, non-fatal)', e?.code || e); }
  };

  // ── M5 hardening hooks: §10.2 rate limits + §5 idempotency keys ──
  const publicLaunchReads = new Set(['/v1/rules', '/v1/catalog', '/v1/fairness', '/v1/opportunities', '/v1/ws']);
  app.addHook('preHandler', async (req: DomainValue, reply: DomainValue) => {
    if (!Invites.inviteModeEnabled() || !['GET', 'HEAD'].includes(req.method)) return;
    const path = req.routeOptions?.url || req.url.split('?')[0];
    const isView = ['/wiki', '/wiki/protocol', '/arena', '/blotter', '/paper', '/wire'].includes(path)
      || /^\/(?:u|beef|rivalry|card|deed|caper|case|skills|warrant|badge)\//.test(path);
    const route = routeRegistry.find((r: DomainValue) => r.method === 'GET' && r.url === path);
    const isBoard = path.startsWith('/v1/') && route && !route.hasAuth && !publicLaunchReads.has(path)
      && !/^\/v1\/(?:auth|access|art|avatar|identity|digest|rwa|deeds\/plate)\//.test(path);
    if (!isView && !isBoard) return;
    req.launchPrivate = true;
    reply.header('Cache-Control', 'private, no-store').header('Vary', 'Cookie, Authorization, Accept-Encoding');
    if (await hasViewAccess(req)) return;
    if (isView && !/^\/(?:card|deed|badge)\//.test(path)) return invitePage(req, reply);
    return reply.code(403).send({ error: 'invite_required', message: 'An invite is required to view the city. Sign in to continue.' });
  });
  await initRateLimiter();
  const safeDecodePathname = (rawUrl: DomainValue) => {
    const raw = String(rawUrl || '').split('?')[0];
    try { return decodeURIComponent(raw); } catch { return raw; }
  };
  const canonicalUrlPath = (req: DomainValue) => String(req.routeOptions?.url || safeDecodePathname(req.url));
  const isGatewayAuthRoute = (req: DomainValue, p: string) => {
    const m = req.method === 'HEAD' ? 'GET' : req.method;
    return routeRegistry.some((r: DomainValue) => r.method === m && r.url === p && r.authKind === 'gatewayAuth');
  };
  const guarded = (req: DomainValue) => {
    const p = canonicalUrlPath(req);
    return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
      && p.startsWith('/v1') && p !== '/v1/path-quiz' && p !== '/v1/csp-report'
      && !p.startsWith('/v1/auth') && !p.startsWith('/v1/access') && !p.startsWith('/v1/mod')
      && !isGatewayAuthRoute(req, p);
  };
  app.addHook('preHandler', async (req: DomainValue, reply: DomainValue) => {
    const p = canonicalUrlPath(req);
    if (rateLimitsEnabled() && req.method === 'POST' && (p.startsWith('/v1/auth') || p.startsWith('/v1/access'))) {
      const limited = await checkAuthRateLimit({ ip: req.clientIp });
      if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
        .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
    }
    if (rateLimitsEnabled() && (req.method === 'GET' || req.method === 'HEAD')
      && (p.startsWith('/card/') || p.startsWith('/u/') || p.startsWith('/beef/')
        || p.startsWith('/rivalry/') || p.startsWith('/warrant/') || p.startsWith('/badge/') || p.startsWith('/deed/')
        || p.startsWith('/caper/') || p.startsWith('/case/')
        || p.startsWith('/skills/') || p === '/wire')) {
      const limited = await checkPublicRateLimit({ ip: req.clientIp });
      if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
        .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
    }
    // BLUE-TEAM H4: a KEYLESS /v1 GET (no valid token) — and R3-H3-003: keyless public /v1/* GET
    // routes (!route?.hasAuth) ALWAYS enforce per-IP checkPublicRateLimit so rotating free guest JWTs
    // cannot amplify public route budgets.
    if (rateLimitsEnabled() && (req.method === 'GET' || req.method === 'HEAD')
      && p.startsWith('/v1') && !p.startsWith('/v1/mod') && !isGatewayAuthRoute(req, p)) {
      const route = routeRegistryMap.get(`GET ${p}`);
      if (!route?.hasAuth) {
        const pubLimited = await checkPublicRateLimit({ ip: req.clientIp });
        if (pubLimited) return reply.code(429).header('retry-after', pubLimited.retryAfter)
          .send({ error: 'rate_limited', retryAfter: pubLimited.retryAfter });
        return;
      }
      let authed = true;
      try { await verifyJwtOnce(req); } catch { authed = false; }
      if (authed) {
        const acct = await loadAuthAccountOnce(req);
        if (!acct || acct.status === 'banned'
          || (req.user.tv !== undefined && Number(req.user.tv) !== Number(acct.token_version))) {
          authed = false;
        }
      }
      const limited = authed
        ? await checkReadLimit({ accountId: req.user.sub })
        : await checkPublicRateLimit({ ip: req.clientIp });
      if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
        .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
      if (!authed) return; // keyless or banned/revoked GET: throttled on shared IP bucket
    }
    if (!guarded(req)) return;
    try {
      await verifyJwtOnce(req);
    } catch {
      if (rateLimitsEnabled()) {
        const limited = await checkAuthRateLimit({ ip: 'badauth:' + req.clientIp });
        if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
          .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
      }
      return; // unauthenticated → the route 401s
    }
    const acct = await loadAuthAccountOnce(req);
    if (!acct || acct.status === 'banned') {
      if (rateLimitsEnabled()) {
        const limited = await checkAuthRateLimit({ ip: 'badauth:' + req.clientIp });
        if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
          .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
      }
      return reply.code(403).send({ error: 'banned' });
    }
    if (req.user.tv !== undefined && Number(req.user.tv) !== Number(acct.token_version)) {
      if (rateLimitsEnabled()) {
        const limited = await checkAuthRateLimit({ ip: 'badauth:' + req.clientIp });
        if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
          .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
      }
      return reply.code(401).send({ error: 'token_revoked' });
    }
    const idem = req.headers['idempotency-key'];
    let idemKey: string | null = null;
    let idemBodyHash: string | null = null;
    if (idem) {
      idemKey = String(idem);
      if (idemKey.length > 200) {
        return reply.code(400).send({ error: 'bad_idempotency_key', message: 'Idempotency-Key must be at most 200 characters.' });
      }
    }
    if (rateLimitsEnabled()) {
      const limited = ['/v1/commands/observations', '/v1/screens'].includes(p)
        ? await checkObservationLimit({ accountId: req.user.sub })
        : await checkRateLimit({ accountId: req.user.sub, agent: !!acct.agent_flag,
          path: p,
          capoRecruits: effectiveCapoRecruits(acct.capo_recruits, acct.capo_recruits_at) });
      if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
        .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
    }
    if (idemKey) {
      const qIdx = String(req.url || '').indexOf('?');
      const canonicalRawUrl = safeDecodePathname(req.url) + (qIdx >= 0 ? String(req.url).slice(qIdx) : '');
      idemBodyHash = crypto.createHash('sha256')
        .update(req.method + '\n' + canonicalRawUrl + '\n' + String(canonicalJson(req.body ?? null))).digest('hex');
      const existing = (await readHttpIdempotency(pool, req.user.sub, idemKey)).rows[0];
      if (existing) {
        if (existing.body_hash !== idemBodyHash)
          return reply.code(422).send({ error: 'idempotency_key_reuse', message: 'This Idempotency-Key was used with a different request.' });
        if (existing.status === 0)
          return reply.code(409).header('retry-after', 1).send({ error: 'in_progress', message: 'A request with this key is still processing.' });
        if (existing.status === 204)
          return reply.code(204).header('x-idempotent-replay', 'true').send();
        return reply.code(existing.status).header('x-idempotent-replay', 'true').type('application/json').send(existing.response);
      }
    }
    if (idemKey && idemBodyHash) {
      const key = idemKey;
      const bodyHash = idemBodyHash;
      for (let attempt = 0; attempt < 5; attempt++) {
        const reservationToken = crypto.randomUUID();
        let reserved = false;
        try {
          await pool.query('INSERT INTO idempotency (account_id, key, status, body_hash, response) VALUES ($1,$2,0,$3,$4)',
            [req.user.sub, key, bodyHash, reservationToken]);
          reserved = true;
        } catch (error: DomainValue) {
          if (error?.code !== '23505' && !isDbDown(error)) throw error;
        }
        if (reserved) { req._idem = { key, bodyHash, reservationToken }; return; }
        const row = (await readHttpIdempotency(pool, req.user.sub, key)).rows[0];
        if (!row) continue; // released between our INSERT and this SELECT — loop and re-reserve, never proceed unreserved
        if (row.body_hash !== bodyHash)
          return reply.code(422).send({ error: 'idempotency_key_reuse', message: 'This Idempotency-Key was used with a different request.' });
        if (row.status === 0 && row.response === reservationToken) {
          req._idem = { key, bodyHash, reservationToken };
          return;
        }
        if (row.status === 0)
          return reply.code(409).header('retry-after', 1).send({ error: 'in_progress', message: 'A request with this key is still processing.' });
        if (row.status === 204)
          return reply.code(204).header('x-idempotent-replay', 'true').send();
        return reply.code(row.status).header('x-idempotent-replay', 'true').type('application/json').send(row.response);
      }
      return reply.code(409).header('retry-after', 1).send({ error: 'in_progress', message: 'Key contention — retry.' });
    }
  });
  app.addHook('onSend', async (req: DomainValue, reply: DomainValue, payload: DomainValue) => {
    if (!req._idem || reply.getHeader('x-idempotent-replay')) return payload;
    const { key, bodyHash, reservationToken } = req._idem;
    const reservation = { accountId: req.user.sub, key, bodyHash, reservationToken };
    if (reply.statusCode >= 200 && reply.statusCode < 300) {
      let storedPayload: DomainValue;
      try {
        if (reply.statusCode === 204 || payload == null) {
          storedPayload = '';
        } else {
          storedPayload = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
        }
      } catch (e: DomainValue) {
        console.error('idempotency: response decode failed — key left in-progress, value may have committed', e?.message);
        return payload;
      }
      // R3-H3-012: never persist one-time webhook signingSecret in the 24h idempotency replay table.
      if (req.method === 'POST' && canonicalUrlPath(req) === '/v1/agent/webhooks' && storedPayload) {
        try {
          const parsed = JSON.parse(storedPayload);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'signingSecret' in parsed) {
            const { signingSecret: _redacted, ...safeBody } = parsed;
            storedPayload = JSON.stringify({ ...safeBody, replayed: true });
          }
        } catch {
          // non-JSON payload left unchanged
        }
      }
      await finalizeHttpIdempotency(pool, reservation, { status: reply.statusCode, response: storedPayload })
        .catch((e: DomainValue) => console.error('idempotency: store UPDATE failed — key left in-progress, value may have committed', e?.message));
    } else {
      await finalizeHttpIdempotency(pool, reservation, { status: reply.statusCode })
        .catch((e: DomainValue) => console.error('idempotency: release DELETE failed — key left in-progress', e?.message));
    }
    return payload;
  });
  // ── THE WIRE — response compression runs AFTER idempotency so raw JSON is stored without gunzipSync ──
  app.addHook('onSend', async (req: DomainValue, reply: DomainValue, payload: DomainValue) => {
    if (reply.raw.headersSent) return payload;
    if (req.method === 'HEAD') return payload;
    if (reply.statusCode === 204 || reply.statusCode === 304 || reply.statusCode === 206) return payload;
    if (reply.getHeader('content-encoding')) return payload;
    if (!COMPRESSIBLE.test(String(reply.getHeader('content-type') || ''))) return payload;
    const vary = [...new Set(String(reply.getHeader('Vary') || '').split(',').map((v: DomainValue) => v.trim()).filter(Boolean).concat('Accept-Encoding'))].join(', ');
    if (!/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
      reply.header('Vary', vary);
      return payload;
    }
    const buf = typeof payload === 'string' ? Buffer.from(payload)
      : Buffer.isBuffer(payload) ? payload : null;
    if (!buf || buf.length < GZIP_MIN) { reply.header('Vary', vary); return payload; }
    const gz = await gzipAsync(buf, { level: 6 });
    reply.header('content-encoding', 'gzip').header('Vary', vary)
      .header('content-length', gz.length);
    return gz;
  });

  // ── auth (§4): guest, X, Privy — all behind the invite gate when INVITE_MODE=on ──
  const signFor = async (accountId: DomainValue, extra: DomainValue = {}, expiresIn = '30d', knownTv?: DomainValue) => {
    const row = (await pool.query(
      'SELECT a.token_version, COALESCE(ap.agent_flag,false) AS agent FROM accounts a LEFT JOIN account_persistent ap ON ap.account_id=a.id WHERE a.id=$1',
      [accountId],
    )).rows[0];
    const tv = knownTv ?? (row?.token_version ?? 0);
    const agentClaim = row?.agent ? { agent: true } : {};
    return app.jwt.sign({ sub: accountId, tv, ...agentClaim, ...extra }, { expiresIn });
  };
  const pathQuestionById = new Map(PATH_QUIZ_QUESTIONS.map((question: DomainValue) => [question.id, question]));
  const pathEvents = new Set(['start', 'answer', 'complete', 'result_view', 'cta_click', 'share']);
  const validPathSession = (value: DomainValue) => typeof value === 'string' && /^[a-z0-9_-]{8,64}$/i.test(value);
  const publicPathQuizRateLimit = async function publicPathQuizRateLimit(req: DomainValue, reply: DomainValue) {
    if (!rateLimitsEnabled()) return;
    const limited = await checkPublicRateLimit({ ip: req.clientIp });
    if (limited) return reply.code(429).header('retry-after', limited.retryAfter)
      .send({ error: 'rate_limited', retryAfter: limited.retryAfter });
  };
  app.post('/v1/path-quiz', { preHandler: publicPathQuizRateLimit }, async (req: DomainValue, reply: DomainValue) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const event = body.event;
    if (!pathEvents.has(event)) return reply.code(400).send({ error: 'quiz_event' });
    if (body.session !== undefined && !validPathSession(body.session)) return reply.code(400).send({ error: 'quiz_session' });

    if (event === 'start') {
      return { ok: true };
    }
    if (event === 'answer') {
      const question = pathQuestionById.get(body.question);
      const option = question?.options.find((entry: DomainValue) => entry.id === body.option);
      if (!question || !option) return reply.code(400).send({ error: 'quiz_answer' });
      const step = Number(body.step);
      if (!Number.isInteger(step) || step < 1 || step > PATH_QUIZ_QUESTIONS.length)
        return reply.code(400).send({ error: 'quiz_step' });
      return { ok: true };
    }
    if (event === 'complete') {
      let result: DomainValue;
      try { result = scorePathQuiz(body.answers); }
      catch { return reply.code(400).send({ error: 'quiz_answers' }); }
      if (!result.complete) return reply.code(400).send({ error: 'quiz_incomplete' });
      return {
        ok: true,
        primary: result.primary,
        secondary: result.secondary,
        url: `/path/${result.primary}?secondary=${result.secondary}`,
      };
    }

    if (!PATH_IDS.includes(body.path)) return reply.code(400).send({ error: 'quiz_path' });

    if (event === 'result_view') {
      const secondary = body.secondary == null ? null : body.secondary;
      if (secondary !== null && (!PATH_IDS.includes(secondary) || secondary === body.path))
        return reply.code(400).send({ error: 'quiz_secondary' });
      return { ok: true };
    }
    if (event === 'cta_click') {
      if (!['play', 'codex', 'retake', 'download_portrait', 'download_vertical'].includes(body.cta))
        return reply.code(400).send({ error: 'quiz_cta' });
      return { ok: true };
    }
    if (!['native', 'clipboard'].includes(body.channel)) return reply.code(400).send({ error: 'quiz_channel' });
    return { ok: true };
  });

  const guestLogin = async (req: DomainValue) => {
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body) &&
        Object.prototype.hasOwnProperty.call(req.body, 'bootstrapSecret')) {
      const { accountId, tokenVersion } = await A.accountForGuestBootstrap(
        pool, req.body.bootstrapSecret, req.clientIp, req.body.inviteCode,
        req.clientIpAuthority,
      );
      return { token: await signFor(accountId, {}, '30d', tokenVersion) };
    }
    const id = await A.createGuestAccount(pool, req.clientIp, req.body?.inviteCode, req.clientIpAuthority);
    return { token: await signFor(id, {}, '30d', 0) };
  };
  app.post('/v1/auth/guest', guestLogin);
  app.post('/v1/auth/agent', async (req: DomainValue) => {
    const { accountId, tokenVersion } = await A.accountForAgentBootstrap(
      pool, req.body?.bootstrapSecret, req.clientIp, req.body?.inviteCode, req.clientIpAuthority,
    );
    return { token: await signFor(accountId, { agent: true }, '90d', tokenVersion), agent: true };
  });
  app.post('/v1/access/redeem', async (req: DomainValue, reply: DomainValue) => {
    if (!req.body?.bootstrapSecret) throw new G.GameError('bootstrap_credential', 'A recovery credential is required. Reload and try again.');
    const result = await guestLogin(req);
    const claims: DomainValue = app.jwt.verify(result.token);
    reply.header('Cache-Control', 'no-store').header('Set-Cookie', accessCookie(claims.sub, claims.tv));
    return result;
  });
  app.post('/v1/access/session', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    const tv = req.user.tv ?? (await pool.query('SELECT token_version FROM accounts WHERE id=$1', [req.user.sub])).rows[0].token_version;
    reply.header('Cache-Control', 'no-store').header('Set-Cookie', accessCookie(req.user.sub, tv));
    return { ok: true };
  });
  app.post('/v1/access/logout', async (_req: DomainValue, reply: DomainValue) => {
    reply.header('Cache-Control', 'no-store').header('Set-Cookie', clearAccessCookie());
    return { ok: true };
  });
  app.post('/v1/auth/guest/bootstrap/ack', { preHandler: auth }, async (req: DomainValue) =>
    A.acknowledgeGuestBootstrap(pool, req.user.sub));
  const providerLogin = (verify: DomainValue) => async (req: DomainValue) => {
    const identity = await verify(req.body?.token);
    const { accountId, created } = await A.accountForIdentity(
      pool, identity, req.clientIp, req.body?.inviteCode, req.clientIpAuthority,
    );
    return { token: await signFor(accountId, {}, '30d', created ? 0 : undefined), created };
  };
  app.post('/v1/auth/x', providerLogin(A.verifyX));
  app.post('/v1/auth/privy', providerLogin(A.verifyPrivy));
  // ── ONE-CLICK X SIGN-IN (founder: no manual token pasting) — OAuth2 PKCE, server-side exchange.
  const cookieVal = (req: DomainValue, name: DomainValue) => (req.headers.cookie || '').split(';')
    .map((c: DomainValue) => c.trim().split('=')).find(([k]: DomainValue) => k === name)?.[1];
  app.post('/v1/auth/x/start', async (req: DomainValue, reply: DomainValue) => {
    let accountId: DomainValue = null;
    let tokenVersion: DomainValue = null;
    try { await req.jwtVerify(); accountId = req.user.sub; } catch { /* unauthed start = a fresh sign-in */ }
    if (accountId) {
      const a = (await pool.query(
        'SELECT auth_provider, status, token_version FROM accounts WHERE id=$1', [accountId])).rows[0];
      const revoked = req.user.tv !== undefined && Number(req.user.tv) !== Number(a?.token_version);
      if (!a || a.status === 'banned' || revoked || a.auth_provider !== 'guest') accountId = null;
      else tokenVersion = Number(a.token_version ?? 0);
    }
    const { url, state } = await A.xOAuthStart(pool, { accountId, invite: req.body?.inviteCode, tokenVersion });
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    reply.header('Set-Cookie', `omerta_oauth=${state}; Path=/v1/auth/x; HttpOnly; SameSite=Lax; Max-Age=900${secure}`);
    return { url };
  });
  app.get('/v1/auth/x/callback', async (req: DomainValue, reply: DomainValue) => {
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
    reply.header('Set-Cookie', `omerta_oauth=; Path=/v1/auth/x; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
    try {
      if (!req.query?.state || cookieVal(req, 'omerta_oauth') !== req.query.state) {
        return reply.redirect('/#autherr=oauth_session'); // no matching browser binding → refuse (CSRF guard)
      }
      const r = await A.xOAuthCallback(pool, { code: req.query?.code, state: req.query?.state });
      if (r.purpose === 'upgrade' && r.accountId) {
        const up = await A.upgradeAccount(pool, r.accountId, r.identity, { rotateToken: true });
        closeAccountSockets(r.accountId, 4008, 'token_revoked');
        const token = await signFor(r.accountId, {}, '30d', up.tokenVersion);
        const claims: DomainValue = app.jwt.verify(token);
        reply.header('Set-Cookie', [reply.getHeader('Set-Cookie'), accessCookie(r.accountId, claims.tv)]);
        return reply.redirect(`/#claimed=x&token=${encodeURIComponent(token)}`);
      }
      const { accountId } = await A.accountForIdentity(
        pool, r.identity, req.clientIp, r.invite, req.clientIpAuthority,
      );
      const token = await signFor(accountId);
      const claims: DomainValue = app.jwt.verify(token);
      reply.header('Set-Cookie', [reply.getHeader('Set-Cookie'), accessCookie(accountId, claims.tv)]);
      return reply.redirect(`/#token=${encodeURIComponent(token)}`);
    } catch (e: DomainValue) {
      const code = e instanceof G.GameError ? e.code : 'oauth_failed';
      if (!(e instanceof G.GameError)) console.error('x oauth callback', e);
      return reply.redirect(`/#autherr=${encodeURIComponent(code)}`);
    }
  });
  app.post('/v1/auth/upgrade', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    const verify = req.body?.provider === 'x' ? A.verifyX
      : req.body?.provider === 'privy' ? A.verifyPrivy : null;
    if (!verify) throw new G.GameError('bad_provider', 'Providers: x, privy.');
    const identity = await verify(req.body?.token);
    const up = await A.upgradeAccount(pool, req.user.sub, identity, { rotateToken: true });
    closeAccountSockets(req.user.sub, 4008, 'token_revoked');
    const token = await signFor(req.user.sub, {}, '30d', up.tokenVersion);
    const claims: DomainValue = app.jwt.verify(token);
    reply.header('Cache-Control', 'no-store').header('Set-Cookie', accessCookie(req.user.sub, claims.tv));
    return { ok: true, provider: up.provider, token };
  });
  app.post('/v1/auth/agent-key', { preHandler: auth }, async (req: DomainValue) => {
    await A.acknowledgeGuestBootstrap(pool, req.user.sub);
    let nextTv: number | undefined;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const tvRes = await client.query(
        `UPDATE accounts
            SET token_version = token_version + 1,
                guest_bootstrap_retired_at = COALESCE(guest_bootstrap_retired_at, now())
          WHERE id = $1
          RETURNING token_version`,
        [req.user.sub],
      );
      if (tvRes.rows[0]?.token_version !== undefined) {
        nextTv = Number(tvRes.rows[0].token_version);
      }
      await client.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [req.user.sub]);
      await client.query('DELETE FROM vouches WHERE target_account=$1', [req.user.sub]);
      await A.invalidatePendingAuthFlows(client, req.user.sub);
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    closeAccountSockets(req.user.sub, 4009, 'agent_converted');
    cluster.markAgentPresence(req.user.sub);
    return { token: await signFor(req.user.sub, { agent: true }, '90d', nextTv), agent: true };
  });
  app.post('/v1/auth/logout-all', { preHandler: auth }, async (req: DomainValue) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE accounts
            SET token_version = token_version + 1,
                recovery_code_hash = NULL,
                recovery_code_issued_at = NULL,
                guest_bootstrap_retired_at = COALESCE(guest_bootstrap_retired_at, now())
          WHERE id = $1`,
        [req.user.sub],
      );
      await A.invalidatePendingAuthFlows(client, req.user.sub);
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    closeAccountSockets(req.user.sub, 4008, 'token_revoked');
    return { ok: true };
  });
  app.post('/v1/auth/recovery-code', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    reply.header('Cache-Control', 'no-store');
    return A.issueAccountRecoveryCode(pool, req.user.sub);
  });
  app.post('/v1/auth/recover', async (req: DomainValue, reply: DomainValue) => {
    const res = await A.redeemAccountRecoveryCode(pool, { code: req.body?.code, ip: req.clientIp });
    closeAccountSockets(res.accountId, 4008, 'token_revoked');
    if (res.agent) cluster.markAgentPresence(res.accountId);
    const token = await signFor(res.accountId, res.agent ? { agent: true } : {}, res.agent ? '90d' : '30d', res.tokenVersion);
    reply.header('Cache-Control', 'no-store').header('Set-Cookie', accessCookie(res.accountId, res.tokenVersion));
    return { ok: true, token, agent: res.agent, nextRecoveryCode: res.nextRecoveryCode };
  });
  app.post('/v1/csp-report', { bodyLimit: 8192 }, async (req: DomainValue, reply: DomainValue) => {
    if (rateLimitsEnabled()) {
      const limited = await checkPublicRateLimit({ ip: 'csp:' + req.clientIp });
      if (limited) return reply.code(429).header('retry-after', limited.retryAfter).send({ error: 'rate_limited' });
    }
    recordCspViolation(req.body || {});
    return reply.code(204).send();
  });
  const emailSendWindow = new Map<string, number[]>();
  const EMAIL_SEND_WINDOW_MS = 15 * 60 * 1000;
  const EMAIL_SEND_MAX_PER_IP = 5;
  const checkEmailStartIpLimit = (ip: string): number | null => {
    const now = Date.now();
    const cutoff = now - EMAIL_SEND_WINDOW_MS;
    const prev = (emailSendWindow.get(ip) || []).filter((ts) => ts > cutoff);
    if (prev.length >= EMAIL_SEND_MAX_PER_IP) {
      emailSendWindow.set(ip, prev);
      return Math.max(1, Math.ceil((prev[0] + EMAIL_SEND_WINDOW_MS - now) / 1000));
    }
    prev.push(now);
    emailSendWindow.delete(ip);
    emailSendWindow.set(ip, prev);
    if (emailSendWindow.size > 10_000) {
      const oldest = emailSendWindow.keys().next().value;
      if (oldest !== undefined) emailSendWindow.delete(oldest);
    }
    return null;
  };
  app.post('/v1/auth/email/start', { schema: { body: emailAuthStartBodySchema } }, async (req: DomainValue, reply: DomainValue) => {
    if (rateLimitsEnabled()) {
      const retryAfter = checkEmailStartIpLimit(String(req.clientIp || req.ip || 'unknown'));
      if (retryAfter !== null) {
        return reply.code(429).header('retry-after', retryAfter).send({
          error: 'rate_limited',
          message: 'Too many sign-in emails requested from this address — wait a few minutes and try again.',
          retryAfter,
        });
      }
    }
    let accountId: DomainValue = null;
    let accountTv = 0;
    try { await req.jwtVerify(); accountId = req.user.sub; } catch { /* unauthed start = cross-device login */ }
    if (accountId) {
      const a = (await pool.query('SELECT status, token_version FROM accounts WHERE id=$1', [accountId])).rows[0];
      const revoked = req.user.tv !== undefined && Number(req.user.tv) !== Number(a?.token_version);
      if (!a || a.status === 'banned' || revoked) accountId = null;
      else accountTv = Number(a.token_version ?? 0);
    }
    const started = await A.startEmailAuth(pool, {
      email: req.body?.email,
      accountId,
      inviteCode: req.body?.inviteCode,
    });
    if (started.purpose === 'upgrade' && accountId) {
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      const binding = A.signEmailUpgradeBinding(String(accountId), accountTv, req.body?.email);
      reply.header('Set-Cookie', `omerta_email_up=${binding}; Path=/v1/auth/email; HttpOnly; SameSite=Lax; Max-Age=900${secure}`);
    }
    return started;
  });
  app.post('/v1/auth/email/verify', { schema: { body: emailAuthVerifyBodySchema } }, async (req: DomainValue, reply: DomainValue) => {
    let callerAccountId: DomainValue = null;
    try {
      await req.jwtVerify();
      const a = (await pool.query('SELECT status, token_version FROM accounts WHERE id=$1', [req.user.sub])).rows[0];
      const revoked = req.user.tv !== undefined && Number(req.user.tv) !== Number(a?.token_version);
      if (a && a.status !== 'banned' && !revoked) callerAccountId = req.user.sub;
    } catch { /* no bearer — fall back to HttpOnly upgrade cookie if present */ }
    if (!callerAccountId) {
      const cookieBinding = A.verifyEmailUpgradeBinding(cookieVal(req, 'omerta_email_up'), req.body?.email);
      if (cookieBinding) {
        const a = (await pool.query('SELECT status, token_version FROM accounts WHERE id=$1', [cookieBinding.accountId])).rows[0];
        if (a && a.status !== 'banned' && Number(a.token_version ?? 0) === cookieBinding.tv) {
          callerAccountId = cookieBinding.accountId;
        }
      }
    }
    const res = await A.verifyEmailAuth(pool, {
      email: req.body?.email,
      code: req.body?.code,
      ip: req.clientIp,
      createdIpAuthority: req.clientIpAuthority,
      callerAccountId,
    });
    if (res.upgraded) closeAccountSockets(res.accountId, 4008, 'token_revoked');
    const token = await signFor(res.accountId, {}, '30d', res.created ? 0 : undefined);
    const claims: DomainValue = app.jwt.verify(token);
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    reply.header('Cache-Control', 'no-store').header('Set-Cookie', [
      accessCookie(res.accountId, claims.tv),
      `omerta_email_up=; Path=/v1/auth/email; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
    ]);
    return { ok: true, token, created: res.created, upgraded: res.upgraded, email: res.email };
  });

  // ── character ──
  app.post('/v1/character', { preHandler: auth, schema: { body: createCharacterBodySchema } }, async (req: DomainValue) => {
    const name = G.cleanText(req.body?.name).trim().slice(0, 24); // strip HTML-injection chars (stored-XSS fix)
    if (name.length < 2) throw new G.GameError('name', 'Pick a name (2–24 chars).');
    if (!/^[\w .,'&-]+$/.test(name)) throw new G.GameError('name', "Letters, numbers and simple punctuation only (no look-alike unicode).");
    const season = seasonIdxOf();
    const id = uid();
    const st = rollStats();
    let referral: DomainValue; // 'credited' | 'unknown' | undefined — did a supplied referral code land?
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM account_persistent WHERE account_id=$1 FOR UPDATE', [req.user.sub]);
      const existing = await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub]);
      if (existing.rows.length) throw new G.GameError('exists', 'One living character per account.');
      if (/^omr_/i.test(name)) throw new G.GameError('name', 'Names starting with omr_ are reserved for referral codes.');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('char_name:' || LOWER($1::text)))", [name]);
      const nameClash = await client.query('SELECT 1 FROM characters WHERE LOWER(name)=LOWER($1) AND alive', [name]);
      if (nameClash.rows.length) throw new G.GameError('name_taken', 'Someone on the streets already goes by that name.');
      const refClash = await client.query('SELECT 1 FROM account_persistent WHERE LOWER(ref_code)=LOWER($1)', [name]);
      if (refClash.rows.length) throw new G.GameError('name_taken', 'That name collides with a reserved referral code.');
      await client.query('INSERT INTO characters (id, account_id, name, season, muscle, cunning, speed) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [id, req.user.sub, name, season, st.muscle, st.cunning, st.speed]);
      await client.query('INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,$3,$4,$5)',
        [uid(), id, 'roll_stats', Math.random(), `${st.muscle}/${st.cunning}/${st.speed}`]);
      await client.query(
        `UPDATE accounts SET guest_bootstrap_retired_at=COALESCE(guest_bootstrap_retired_at, now())
          WHERE id=$1`,
        [req.user.sub],
      );
      await client.query(
        'UPDATE account_persistent SET ref_code=COALESCE(ref_code, $2) WHERE account_id=$1',
        [req.user.sub, Syndicate.deterministicRefCode(req.user.sub)],
      );
      await Store.claimPendingWire(client, req.user.sub, id);
      {
        const acctMeta = (await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [req.user.sub])).rows[0];
        await Auction.claimPendingCashAuctionRelics(client, { id, account_id: req.user.sub, name } as CharacterRecord, !acctMeta?.agent_flag);
      }
      if (req.body?.referralCode) {
        if (typeof req.body.referralCode !== 'string') {
          referral = 'unknown';
        } else {
          const born = (await client.query('SELECT created_at FROM accounts WHERE id=$1', [req.user.sub])).rows[0];
          const inWindow = born && Date.now() - new Date(born.created_at).getTime() <= M4.REF_CLAIM_WINDOW_MS;
          if (!inWindow) {
            referral = 'window';
          } else {
            const rec = await Syndicate.resolveReferralCode(client, req.body.referralCode, req.user.sub);
            if (rec) {
              // Serialize referral-graph mutations on street_tax (strictly after account_persistent)
              // and reject cycles identically to claimReferral().
              await client.query('SELECT id FROM street_tax WHERE id=1 FOR UPDATE');
              let cursor: string | null = String(rec.accountId);
              const seen = new Set<string>([String(req.user.sub)]);
              for (let hop = 0; hop < 32 && cursor; hop++) {
                if (seen.has(cursor)) {
                  throw new G.GameError('cycle', 'That referral chain loops back to your own account.');
                }
                seen.add(cursor);
                const parent: DomainValue = (await client.query(
                  'SELECT referred_by FROM account_persistent WHERE account_id=$1',
                  [cursor],
                )).rows[0];
                cursor = parent?.referred_by ? String(parent.referred_by) : null;
              }
              if (cursor) {
                throw new G.GameError('cycle', 'That referral chain loops back to your own account.');
              }
              const upd = await client.query(
                'UPDATE account_persistent SET referred_by=$1 WHERE account_id=$2 AND referred_by IS NULL',
                [rec.accountId, req.user.sub],
              );
              if (upd.rowCount) {
                const already = await client.query('SELECT 1 FROM referrals WHERE recruit_account=$1', [req.user.sub]);
                if (!already.rows.length)
                  await client.query('INSERT INTO referrals (recruit_account, recruiter_account) VALUES ($1,$2)', [req.user.sub, rec.accountId]);
                referral = 'credited';
              }
            } else referral = 'unknown';
          }
        }
      }
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      if (e?.code === '23505') throw new G.GameError('name_taken', 'Someone on the streets already goes by that name.'); // name-index race backstop
      throw e;
    } finally { client.release(); }
    return { ok: true, id, ...(referral ? { referral } : {}) };
  });

  app.get('/v1/me', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, async () => ({})));

  app.get('/v1/session', { preHandler: auth }, async (req: DomainValue) => {
    const a = (await pool.query('SELECT minted, mint_credits, respawn_tokens, wallet_address, agent_flag FROM account_persistent WHERE account_id=$1', [req.user.sub])).rows[0] || {};
    const acct = (await pool.query('SELECT auth_provider FROM accounts WHERE id=$1', [req.user.sub])).rows[0] || {};
    const ch = (await pool.query('SELECT id, name, generation FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0] || null;
    return { authed: true, accountId: req.user.sub, hasCharacter: !!ch, character: ch ? { id: ch.id, name: ch.name, generation: ch.generation } : null,
      provider: acct.auth_provider || 'guest',
      minted: !!a.minted, mintCredits: Number(a.mint_credits || 0), respawnTokens: Number(a.respawn_tokens || 0),
      wallet: a.wallet_address || null, agent: !!a.agent_flag,
      canWithdraw: !!a.minted && !!a.wallet_address };
  });

  // ── M1 actions (crimes/gym/doc/checkin/bank/travel) ──
  app.get('/v1/crimes/:id/challenge', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const forgiveMistake = await Syndicate.crimeLockForgiveCount(client, ch.account_id, ch.id);
      const autoCrack = await G.crimeAutoCrackStatus(client, ch.account_id, ch.id, req.params.id, Boolean(h.acct?.agent_flag));
      return {
        ...crimeChallenge(ch, req.params.id, req.query?.approach, { forgiveMistake }),
        autoCrack,
      };
    }));
  app.get('/v1/crimes/:id/spark', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, async (ch: CharacterRecord) =>
      crimeSparkChallenge(ch, String(req.params.id || ''), req.query?.approach)));
  app.post('/v1/crimes/push-luck', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => G.pushYourLuck(ch, client, h)));
  app.post('/v1/crimes/:id', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const wantAutoCrack = Boolean(req.body?.autoCrack === true || req.body?.minigame?.autoCrack === true);
      if (wantAutoCrack) {
        return G.doCrime(ch, req.params.id, client, h, req.body?.approach, req.body?.puzzle,
          { autoCrack: true },
          verifyCrimeSpark(ch, String(req.params.id || ''), req.body?.approach, req.body?.spark));
      }
      const forgiveMistake = await Syndicate.crimeLockForgiveCount(client, ch.account_id, ch.id);
      return G.doCrime(ch, req.params.id, client, h, req.body?.approach, req.body?.puzzle,
        verifyCrimeMinigame(ch, req.params.id, req.body?.approach, req.body?.minigame, { forgiveMistake, isAgent: !!h.acct?.agent_flag }),
        verifyCrimeSpark(ch, String(req.params.id || ''), req.body?.approach, req.body?.spark));
    }));
  app.post('/v1/task-puzzles', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => jobTaskPuzzle(ch, req.body, client, true)));
  app.get('/v1/task-puzzles', { preHandler: auth }, async (req: DomainValue) => {
    const { puzzle } = await G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => jobTaskPuzzle(ch, req.query, client));
    return { puzzle };
  });
  app.post('/v1/train', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => G.train(ch, req.body?.stat, client, h, { reps: req.body?.reps })));
  app.post('/v1/train/:stat', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => G.train(ch, req.params.stat, client, h, { reps: req.body?.reps })));
  // THE REGIMEN — the expanded gym: five disciplines on the SAME train_at clock + NPC trainer drills
  app.get('/v1/regimen', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => RG.regimenBoard(ch, client, h)));
  app.post('/v1/regimen/:id', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => RG.trainDiscipline(ch, req.params.id, client, h, { reps: req.body?.reps })));
  app.post('/v1/regimen/drill/:npc', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => RG.claimDrill(ch, req.params.npc, client, h)));
  // THE HUSTLE — the daily three-stop job chain (crime-loop interactivity: travel, talk, work, collect)
  app.get('/v1/hustle', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Hustle.hustleBoard(ch, client)));
  app.post('/v1/hustle/advance', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Hustle.advanceHustle(ch, client, h, req.body?.puzzle)));
  // WORD ON THE STREET — each district's seed-drawn daily quest board (accept where you stand,
  // do the work, claim the envelope; the counter DELTA proves it — the hustle rule)
  app.get('/v1/corner', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike) => Corner.cornerBoard(ch, client)));
  app.post('/v1/corner/:slot/accept', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Corner.acceptCorner(ch, req.params.slot, client, h)));
  app.post('/v1/corner/:slot/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Corner.claimCorner(ch, req.params.slot, client, h)));
  app.post('/v1/heal', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => G.heal(ch, client, h)));
  app.post('/v1/checkin', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => G.checkin(ch, client, h)));
  app.post('/v1/daily/checkin', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      let checkinRes: DomainValue = null;
      let streakRes: DomainValue = null;
      if (!h.acct?.agent_flag) {
        const today = dayOf();
        const freezeUsedEarlier = Boolean((await client.query(
          "SELECT 1 FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='streak_freeze' AND claim_id='used' LIMIT 1",
          [ch.account_id, today],
        )).rows[0]);
        const needFreezeCover = freezeUsedEarlier
          && Number(h.acct.login_day || 0) === today - 2
          && Number(h.acct.login_streak || 0) > 0;
        if (needFreezeCover) {
          await client.query('SAVEPOINT daily_checkin_streak_sp');
          await client.query(
            'UPDATE account_persistent SET streak_freezes = COALESCE(streak_freezes, 0) + 1 WHERE account_id=$1',
            [ch.account_id],
          );
        }
        try {
          streakRes = await Streak.claimStreak(ch, client, h);
          if (streakRes?.streakFreezes != null) h.acct.streak_freezes = Number(streakRes.streakFreezes);
          if (streakRes?.freezeUsed && !needFreezeCover) {
            await takeAccountDailyClaim(client, ch.account_id, today, 'streak_freeze', 'used');
          }
          if (needFreezeCover) {
            await client.query('RELEASE SAVEPOINT daily_checkin_streak_sp');
          }
        } catch (e: DomainValue) {
          if (e instanceof G.GameError && (e.code === 'claimed' || e.code === 'agent')) {
            if (needFreezeCover) {
              await client.query('ROLLBACK TO SAVEPOINT daily_checkin_streak_sp');
              await client.query('RELEASE SAVEPOINT daily_checkin_streak_sp');
            }
          } else {
            throw e;
          }
        }
      }
      try { checkinRes = await G.checkin(ch, client, h, { freezeCovered: Boolean(streakRes?.freezeUsed) }); }
      catch (e: DomainValue) { if (!(e instanceof G.GameError) || e.code !== 'done') throw e; }
      if (!checkinRes && !streakRes) {
        throw new G.GameError('done', 'You already claimed your daily check-in and streak today.');
      }
      const totalCash = Number(checkinRes?.pay || 0)
        + Number(streakRes?.cash || 0)
        + Number(streakRes?.milestone?.bonus || 0);
      return {
        ok: true,
        unified: true,
        totalCash,
        energyGained: Number(checkinRes?.energyGained || 0),
        ...(checkinRes ? { checkin: checkinRes } : {}),
        ...(streakRes ? { streak: streakRes } : {}),
      };
    }));
  app.post('/v1/streets/diner', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => G.buyDinerCoffee(ch, client, h)));
  app.post('/v1/streets/second-wind', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => G.claimSecondWind(ch, client, h)));
  // Older clients can acknowledge shares without recording marketing analytics.
  app.post('/v1/broadcast/shared', { preHandler: auth, schema: { body: broadcastSharedBodySchema } }, async (req: DomainValue) => {
    if (req.body?.kind && !['dossier', 'win', 'wanted', 'whacked'].includes(req.body.kind))
      throw new G.GameError('bad_share', 'Unknown share kind.');
    return { ok: true };
  });
  app.post('/v1/screens', { preHandler: auth, schema: { body: screensBodySchema } }, async (req: DomainValue) => {
    const raw = Array.isArray(req.body?.screens) ? req.body.screens : [];
    const seen = new Set<DomainValue>();
    for (const s of raw) {
      if (typeof s !== 'string') continue;
      const id = s.trim().slice(0, 24);
      if (id) seen.add(id);
      if (seen.size >= 40) break;                       // more than the console has; a cap, not a filter
    }
    if (!seen.size) return { ok: true, counted: 0 };
    return { ok: true, counted: 0 };
  });
  app.post('/v1/bank/:dir', { preHandler: auth, schema: { body: amountBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => G.bank(ch, req.params.dir, req.body?.amount, client, h),
      req.params.dir === 'deposit' ? welsherDebtsLockHooks : null));
  app.post('/v1/travel/:district', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => G.travel(ch, req.params.district, client, h)));

  // ── M2–M3: garage, workshop, goods, rackets, assets, gear, armory ──
  registerWorkshop(app, { pool, auth });
  registerLeaderboards(app, { pool, auth, modAuth });

  // ── TOKENOMICS v2 — THE EXCHANGE (the one-way window) + THE FAMILY YIELD ──
  app.get('/v1/window', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Exchange.exchangeBoard(client, h)));
  app.post('/v1/window/redeem', { preHandler: auth, schema: { body: amountBodySchema } }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Exchange.redeem(ch, req.body?.amount, client, h)));
  app.get('/v1/yield', async () => Exchange.yieldBoard(pool));           // public: who draws the family yield
  app.get('/v1/desk', async () => Desk.deskBoard(pool));                 // public: the shelf a spent $OMR lands on
  app.get('/v1/mod/exchange', { preHandler: modAuth }, async () => ({
    exchange: await Exchange.exchangePool(pool), familyYield: await Exchange.familyYieldPool(pool),
    invariants: await Exchange.runExchangeInvariants(pool),
  }));

  const bountyRefundLockHooks = (targetId: DomainValue, rawKind: DomainValue, accountId: DomainValue) => {
    const prelockedCharIds = new Set<string>();
    return {
      prelockedCharIds,
      beforeCharacterLock: async (client: PoolClientLike) => {
        prelockedCharIds.clear();
        if (rawKind != null && rawKind !== 'kill' && rawKind !== 'hospitalize') return;
        const kind = rawKind || 'kill';
        const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
        const prePot = (await client.query(
          'SELECT expires_at FROM bounties WHERE target_character=$1 AND kind=$2',
          [targetId, kind],
        )).rows[0];
        const funderIds = prePot && prePot.expires_at && new Date(prePot.expires_at).getTime() <= Date.now() + 5000
          ? (await client.query(
            "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND NOT funder_gang AND contributor <> 'HOUSE'",
            [targetId, kind],
          )).rows.map((r: DomainValue) => String(r.contributor))
          : [];
        const ids = [...new Set([meRow?.id, ...funderIds].filter(Boolean).map(String))].sort();
        for (const cid of ids) {
          await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelockedCharIds.add(cid);
        }
      },
    };
  };

  // ── M3: family (§5.5) ──
  registerGangs(app, { pool, auth, closeAccountSockets, bountyRefundLockHooks });
  registerTerritory(app, { pool, auth });

  app.get('/v1/catalog', async () => ({
    businesses: Business.catalog(),
    worldGraph: WORLD_GRAPH_CAPABILITIES,
  }));
  // ── the public rulebook (client discoverability — the /v1/catalog precedent, read-only) ──
  app.get('/v1/rules', async (req: DomainValue, reply: DomainValue) => {
    const rulesKey = `v1:rules:${process.env.WALLETCONNECT_PROJECT_ID || ''}:${process.env.CHAIN_ID || ''}:${A.xOAuthConfigured() ? 1 : 0}:${A.emailAuthConfigured() ? 1 : 0}`;
    return sendCachedJson(req, reply, {
      key: rulesKey,
      ttlMs: 300_000,
      cacheControl: 'public, max-age=300, stale-while-revalidate=3600',
      compute: () => ({
    crimes: CRIMES.map((c: DomainValue) => ({ id: c.id, name: c.name, lvl: c.lvl, nerve: c.nerve, cash: c.cash, base: c.base, jail: c.jail, minigameRequired: crimeRequiresMinigame(c), puzzle: crimePuzzle(c.id) })),
    crimeMinigameMinLevel: CRIME_MINIGAME_MIN_LEVEL,
    respecOmr: M8.RESPEC_OMR, // stat respec cost — so The Life tab can price the tradeoff before you commit
    respecStatMin: M8.RESPEC_STAT_MIN,
    respecCdHours: Math.round(M8.RESPEC_CD_MS / 3600000), // ...and the CADENCE, which the card priced nowhere
    consumables: CONSUMABLES.map((c: DomainValue) => ({ id: c.id, name: c.name, cost: c.cost, cb: c.cb, effect: c.effect, desc: c.desc })),
    combatMods: COMBAT_MODS.map((m) => ({
      id: m.id, name: m.name, minLvl: m.minLvl, cash: m.cash, cb: m.cb, steel: m.steel, effect: m.effect, desc: m.desc,
    })),
    tacticalKits: TACTICAL_KITS.map((k) => ({
      id: k.id, name: k.name, minLvl: k.minLvl, cash: k.cash, cb: k.cb, steel: k.steel, maxStack: k.maxStack, effect: k.effect, desc: k.desc,
    })),
    effectiveLevelCap: EFFECTIVE_LEVEL_CAP,
    seasonActs: SEASON_ACTS.map((a) => ({
      id: a.id, name: a.name, from: a.from + 1, to: a.to + 1, blurb: a.blurb,
      cartelRoutPityBonus: a.cartelRoutPityBonus, cartelRoutDropBonus: a.cartelRoutDropBonus,
      uprisingDefBonus: a.uprisingDefBonus, highTierExposureMult: a.highTierExposureMult, sovPointsMult: a.sovPointsMult,
    })),
    pacing: { levelDivisor: PACING.LEVEL_DIVISOR,
      energyRegenPerMin: PACING.ENERGY_REGEN_PER_MIN, energyRegenRankBonus: PACING.ENERGY_REGEN_RANK_BONUS,
      nerveRegenPerMin: PACING.NERVE_REGEN_PER_MIN, nerveRegenRankBonus: PACING.NERVE_REGEN_RANK_BONUS,
      nerveRegenPer20Lvl: PACING.NERVE_REGEN_PER_20_LVL, nerveRegenLvlBonusMax: PACING.NERVE_REGEN_LVL_BONUS_MAX,
      cathedralNerveBonus: PACING.CATHEDRAL_NERVE_BONUS,
      travelEnergy: CONSTANTS.TRAVEL_ENERGY, stimMaxDay: PACING.STIM_MAX_DAY,
      jumpCooldownSeconds: Math.round(M3.JUMP_CD_MS / 1000),
      goodsMinLevel: GOODS_MIN_LVL,
      trainEnergy: PACING.TRAIN_ENERGY,
      trainCooldownSeconds: Math.round(PACING.TRAIN_CD_MS / 1000),
      streetActionCooldownSeconds: Math.round(PACING.STREET_ACTION_CD_MS / 1000),
      missionCooldownSeconds: Math.round(PACING.MISSION_CD_MS / 1000),
      respectFormula: 'levelDivisor * (level - 1)^2',
      levelUpRefill: PACING.LEVEL_UP_REFILL, ranks: RANKS },
    crimeApproaches: Object.values(M3.CRIME_APPROACHES).map((a: DomainValue) => ({ id: a.id, name: a.name,
      successMult: a.successMult, payMult: a.payMult, heat: a.heat, jailMult: a.jailMult })),
    regimen: { disciplines: REGIMEN.DISCIPLINES, cap: REGIMEN.CAP,
      drillXp: REGIMEN.DRILL_XP, trainers: REGIMEN.TRAINERS, energy: REGIMEN.ENERGY },
    hustle: { payPerLvl: HUSTLE.PAY_PER_LVL, payMin: HUSTLE.PAY_MIN, puzzle: { required: true, scope: 'hustle', targetId: 'legwork', step: 1 } },
    corner: { perDay: CORNER.PER_DAY, maxDay: CORNER.MAX_DAY, cash: CORNER.CASH, respect: CORNER.RESPECT,
      chainSteps: CORNER.CHAIN_STEPS, chainBonus: CORNER.CHAIN_BONUS, chainRespect: CORNER.CHAIN_RESPECT },
    contacts: { callTtlHours: Math.round(CONTACTS.CALL_TTL_MS / 3600000), visitTip: CONTACTS.VISIT_TIP,
      freightPremiumBps: CONTACTS.CALL_FREIGHT_PREMIUM_BPS,
      ranks: CONTACTS.RANKS, standingTiers: CONTACTS.STANDING_TIERS },
    favors: { maxOpen: FAVOR.MAX_OPEN, minPay: FAVOR.MIN_PAY, maxPay: FAVOR.MAX_PAY, maxQty: FAVOR.MAX_QTY,
      takeBps: FAVOR.TAKE_BPS, ttlHours: Math.round(FAVOR.TTL_MS / 3600000) },
    discovery: { band: DISCOVERY.BAND },
    mentor: { minLvl: MENTOR.MIN_LVL, protegeMaxLvl: MENTOR.PROTEGE_MAX_LVL, activeMax: MENTOR.ACTIVE_MAX,
      milestones: MENTOR.MILESTONES.map((m: DomainValue) => ({ lvl: m.lvl, cash: m.cash, graduate: !!m.graduate })) },
    streak: { rewards: STREAK.REWARDS, maxDay: STREAK.MAX_DAY },
    push: { publicKey: Push.pushPublicKey() },
    digest: { available: Dispatch.digestConfigured() },
    rivals: { robRateBps: RIVALS.ROB_RATE_BPS, robEnergy: RIVALS.ROB_ENERGY, robJailS: RIVALS.ROB_JAIL_S,
      trunkEnergy: RIVALS.TRUNK.ENERGY, trunkJailS: RIVALS.TRUNK.JAIL_S,
      boatEnergy: RIVALS.BOAT_THEFT.ENERGY, boatJailS: RIVALS.BOAT_THEFT.JAIL_S,
      sabotageEnergy: RIVALS.SABOTAGE.ENERGY, sabotageInjuryHours: Math.round(RIVALS.SABOTAGE.INJURY_MS / 3600000),
      revengeHonor: RIVALS.REVENGE_HONOR, wireRivalMult: RIVALS.WIRE_RIVAL_MULT,
      theftEnergy: RIVALS.CAR_THEFT.ENERGY, theftJailS: RIVALS.CAR_THEFT.JAIL_S,
      victimMinLvl: RIVALS.VICTIM_MIN_LVL, victimShieldHours: Math.round(RIVALS.CAR_THEFT.VICTIM_SHIELD_MS / 3600000),
      retentionDays: RIVALS.RETENTION_D },
    career: { need: CAREER.NEED, tiers: CAREER.TIERS.map((t: DomainValue) => ({ id: t.id, name: t.name, capstone: t.capstone,
      tasks: t.tasks.map((k: DomainValue) => ({ id: k.id, name: k.name, cash: k.cash })) })) },
    book: BOOK,
    jumpIntents: Object.values(M3.JUMP_INTENTS).map((i: DomainValue) => ({ id: i.id, name: i.name,
      stealMult: i.stealMult, repMult: i.repMult, dmgMult: i.dmgMult, hospMult: i.hospMult, heat: i.heat })),
    pvp: {
      rookieShieldLevel: M3.ROOKIE_SHIELD_LVL,
      levelGapMax: M3.LEVEL_GAP_MAX,
      revengeWindowMinutes: Math.round(M3.REVENGE_WINDOW_MS / 60000),
      bleedOutSeconds: Math.round(M3.BLEED_OUT_MS / 1000),
      sleepWindowHours: Math.round(SLEEP_WINDOW.MS / 3600000),
    },
    catchup: {
      minSeasonDay: CATCHUP.MIN_SEASON_DAY,
      gapLevels: CATCHUP.GAP_LEVELS,
      maxMult: CATCHUP.MAX_MULT,
    },
    dealPlays: Object.values(M4.DEAL_PLAYS).map((p: DomainValue) => ({ id: p.id, name: p.name,
      heatMult: p.heatMult, nerveMult: p.nerveMult, repMult: p.repMult })),
    districts: DISTRICTS,
    travelCost: CONSTANTS.TRAVEL_COST,
    stats: ['muscle', 'cunning', 'speed'],
    paths: PATHS,
    pathFirstCost: CONSTANTS.PATH_FIRST_COST,
    pathStarterKit: Object.fromEntries(Object.entries(PATH_STARTER_KIT).map(([pid, gid]: DomainValue) => {
      const g = MARKET.find((m: DomainValue) => m.id === gid);
      return [pid, g ? { id: g.id, name: g.name, stat: g.stat, boost: g.boost } : { id: gid, name: gid, stat: null, boost: 0 }];
    })),
    pathFx: { matrix: PATH_FX, xpHome: PATH_XP_HOME, xpRival: PATH_XP_RIVAL,
      switchCdSeconds: Math.round(PATH_SWITCH_CD_MS / 1000) },
    firstSessionGrace: {
      earlyMaxLvl: FIRST_SESSION_GRACE.STREET_CD_EARLY_MAX_LVL,
      midMaxLvl: FIRST_SESSION_GRACE.STREET_CD_MID_MAX_LVL,
      streetCdEarlySeconds: Math.round(FIRST_SESSION_GRACE.STREET_CD_EARLY_MS / 1000),
      streetCdMidSeconds: Math.round(FIRST_SESSION_GRACE.STREET_CD_MID_MS / 1000),
      trainCdEarlySeconds: Math.round(FIRST_SESSION_GRACE.TRAIN_CD_MS / 1000),
      initiationMissionCdSeconds: Math.round(FIRST_SESSION_GRACE.MISSION_CD_MS / 1000),
      noJailMaxLvl: FIRST_SESSION_GRACE.NO_JAIL_MAX_LVL,
      rookieBailMaxLvl: FIRST_SESSION_GRACE.ROOKIE_BAIL_MAX_LVL,
    },
    crimeStreak: {
      hotAt: CRIME_STREAK.HOT_AT,
      fireAt: CRIME_STREAK.FIRE_AT,
      hotCashMult: CRIME_STREAK.HOT_CASH_MULT,
      hotRepBonus: CRIME_STREAK.HOT_REP_BONUS,
      fireCashMult: CRIME_STREAK.FIRE_CASH_MULT,
      fireRepBonus: CRIME_STREAK.FIRE_REP_BONUS,
    },
    socialBoosts: Object.values(SOCIAL_BOOSTS).map((b: DomainValue) => ({
      id: b.id, name: b.name, desc: b.desc,
      durationMinutes: Math.round(b.durationMs / 60000),
      oncePerAccount: !!b.oncePerAccount, maxLevel: b.maxLevel || null,
    })),
    share: { gameUrl: SOCIAL_GAME_URL, xHandle: SOCIAL_X_HANDLE, rewardsLive: W.socialRewardsLive() }, // brag-on-X: prefilled intents carry the player's name as a referral code
    emission: { faucet: null, note: 'No $OMR is minted in game. Every $OMR in the city was bought or taken.' },
    made: { omr: MADE.OMR, days: Math.round(MADE.MS / 86400000), estateTier: MADE.ESTATE_TIER,
      buysPower: true, ceilingOmr: MADE_LADDER.RUNGS[MADE_LADDER.RUNGS.length - 1].min,
      noCombatPower: true },
    accessStake: { highOmr: ACCESS_STAKE.HIGH_OMR },
    ladder: { rungs: MADE_LADDER.RUNGS, madeRungs: MADE_LADDER.MADE_RUNGS,
      note: 'The ladder runs on $OMR you HOLD (staked), not what you spend. Being made climbs it — it never raises the top.' },
    loot: { omrIdle: M3.OMR_LOOT_IDLE, omrCommitted: M3.OMR_LOOT_COMMITTED, cash: M3.CASH_LOOT_RATE,
      minLevel: M3.LOOT_MIN_LVL,
      note: 'A loose or unbonding balance is IDLE and is looted deepest. A staked balance is COMMITTED and is looted less — but nothing is safe.' },
    mastery: { tracks: MASTERY.TRACKS, xpDivisor: MASTERY.XP_DIVISOR, maxLvl: MASTERY.MAX_LVL,
      xp: MASTERY.XP, ranks: MASTERY.RANKS, heirKeepBps: MASTERY.HEIR_KEEP_BPS, legendRanks: MASTERY.LEGEND_RANKS,
      milestones: MASTERY.MILESTONES, perks: MASTERY.PERKS, traits: MASTERY.TRAITS,
      traitHeirBps: MASTERY.TRAIT_HEIR_BPS, gamblerMinStake: MASTERY.GAMBLER_MIN_STAKE,
      statUse: MASTERY.STAT_USE },
    honor: { tiers: HONOR.TIERS, trusted: HONOR.TRUSTED, dreaded: HONOR.DREADED },
    diplomacy: { pactDays: DIPLOMACY.PACT_MS / 86400000, coalitionMin: DIPLOMACY.COALITION_MIN,
      warMult: DIPLOMACY.COALITION_WAR_MULT, seizeMult: DIPLOMACY.COALITION_SEIZE_MULT,
      dominance: { districts: DIPLOMACY.DOMINANCE_DISTRICTS, standingMult: DIPLOMACY.DOMINANCE_STANDING_MULT } },
    sov: { tiers: SOV.TIERS, windowH: SOV.WINDOW_H, siegeCost: SOV.SIEGE_COST, ranks: SOV.RANKS,
      overextBps: SOV.OVEREXT_BPS },
    campaigns: CAMPAIGNS.map((c: DomainValue) => ({ id: c.id, npc: c.npc, name: c.name, blurb: c.blurb,
      steps: c.steps.length, minStanding: CAMPAIGN_MIN_STANDING, reward: c.reward })),
    marriage: { proposeCost: MARRIAGE.PROPOSE_COST, acceptCost: MARRIAGE.ACCEPT_COST,
      consigliereCost: MARRIAGE.CONSIGLIERE_COST, scandal: MARRIAGE.SCANDAL, divorce: MARRIAGE.DIVORCE },
    soldiers: { max: SOLDIERS.MAX, hireCost: SOLDIERS.HIRE_COST, cutBps: SOLDIERS.CUT_BPS,
      deathP: SOLDIERS.DEATH_P, traits: Object.entries(SOLDIERS.TRAITS).map(([id, t]: DomainValue) => ({ id, name: t.name, desc: t.desc })) },
    secrets: { digOmr: SECRETS.DIG_OMR, maxHeld: SECRETS.MAX_HELD, ttlDays: SECRETS.TTL_MS / 86400e3,
      windowHours: SECRETS.EXTORT_WINDOW_MS / 3600e3,
      kinds: Object.entries(SECRETS.KINDS).map(([id, k]: DomainValue) => ({ id, name: k.name, hushCap: k.hushCap, exposeHeat: k.exposeHeat })) },
    walletConnect: process.env.WALLETCONNECT_PROJECT_ID
      ? { projectId: process.env.WALLETCONNECT_PROJECT_ID, chainId: Number(process.env.CHAIN_ID) || 57073 }
      : null,
    auth: { xOAuth: A.xOAuthConfigured(), emailAuth: A.emailAuthConfigured() },

    rackets: RACKETS.map((r: DomainValue) => ({ id: r.id, name: r.name, lvl: r.lvl, cost: r.cost, income: r.income, desc: r.desc })),
    assets: ASSETS.map((a: DomainValue) => ({ id: a.id, name: a.name, cat: a.cat, price: a.price, stat: a.stat, boost: a.boost, cargo: a.cargo, desc: a.desc })),
    operations: { base: OPERATIONS.SLOTS_BASE, perLevel: OPERATIONS.SLOTS_PER_LEVEL, max: OPERATIONS.SLOTS_MAX,
      meteredCat: OPERATIONS.INCOME_ASSET_CAT, retireBps: OPERATIONS.RACKET_RETIRE_BPS,
      note: 'Rackets and Legit Fronts share your operation seats — you can only run so many at once. Wheels and Property don\'t take a seat.' },
    turf: { watchWindowH: M3.WATCH_WINDOW_H, surpriseMult: M3.WATCH_SURPRISE_MULT,
      contestMinutes: Math.round(M3.CONTEST_MS / 60000), contestLossBps: M3.CONTEST_LOSS_BPS,
      roster: { posts: ROSTER_POSTS, minLevel: M3.ROSTER_MIN_LEVEL,
        reassignSeconds: Math.round(M3.ROSTER_REASSIGN_CD_MS / 1000), powerMax: M3.ROSTER_POWER_MAX,
        note: 'One post per made man, one man per post — and a post is dead while its holder is dead, in lockup or in the hospital.' },
      charters: { list: CHARTERS, changeOmr: FAMILY_CHARTER.CHANGE_OMR,
        changeAfterH: Math.round(FAMILY_CHARTER.CHANGE_CD_MS / 3600000),
        note: 'What your family is good at, and what it gives up for it. Free the first time; after that it costs the reserve. Running no charter is a real answer — you get neither side.' },
      note: 'A district a family holds changes hands only through a sealed contest: every stake is secret until it closes, the highest takes it, the holder wins ties, and a loser forfeits part of what they put up.' },
    empire: { upMax: RACKET_EMPIRE.UP_MAX, upStep: RACKET_EMPIRE.UP_STEP, tycoonRanks: RACKET_EMPIRE.TYCOON_RANKS,
      sets: RACKET_EMPIRE.SETS.map((s: DomainValue) => ({ id: s.id, name: s.name })),
      launderer: BUSINESS_EMPIRE.LAUNDERER_RANKS, specs: BUSINESS_EMPIRE.SPECS, specOmr: BUSINESS_EMPIRE.SPEC_OMR,
      takeover: { fee: BUSINESS_EMPIRE.TAKEOVER.FEE, minLevel: BUSINESS_EMPIRE.TAKEOVER.MIN_LEVEL } },
    missions: MISSIONS.map((m: DomainValue) => ({ id: m.id, name: m.name, req: m.req, reward: m.reward, brief: m.brief, puzzle: missionPuzzle(m.id) })),
    seals: { ladder: GANG_SEALS, colorOmr: VANITY.GANG_COLOR_OMR, renameOmr: VANITY.GANG_RENAME_OMR },
    vanity: { nameOmr: VANITY.NAME_CHANGE_OMR, titleOmr: VANITY.TITLE_OMR, plateOmr: VANITY.PLATE_OMR },
    contracts: { anonOmr: M8.BOARD_ANON_OMR, peekOmr: M8.INTEL_PEEK_OMR },
    guns: GUNS.map((g: DomainValue) => ({ id: g.id, name: g.name, cash: g.cash, crates: g.crates, fp: g.fp, desc: g.desc })),
    races: { minLevel: RACES.MIN_LEVEL, tiers: RACES.TIERS.map((t: DomainValue) => ({ id: t.id, name: t.name, minLvl: t.minLvl, fee: t.fee, purse: t.purse })), tune: { cost: RACES.TUNE_COST, max: RACES.TUNE_MAX }, wager: { min: RACES.WAGER_MIN, max: RACES.WAGER_MAX }, nos: { cost: RACES.NOS_COST, max: RACES.NOS_MAX, power: RACES.NOS_POWER }, pinkSlips: true, grandPrix: { buyin: RACES.GP.BUYIN, minLevel: RACES.GP.MIN_LEVEL, minEntrants: RACES.GP.MIN_ENTRANTS, payouts: RACES.GP.PAYOUTS } },
    port: { minLevel: PORT.MIN_LEVEL, district: PORT.DISTRICT, boats: PORT.BOATS.map((b: DomainValue) => ({ id: b.id, name: b.name, cost: b.cost, hold: b.hold, speed: b.speed })), routes: PORT.ROUTES.map((r: DomainValue) => ({ id: r.id, name: r.name, minLvl: r.minLvl, minSpeed: r.minSpeed, buy: r.buy, sell: r.sell })), upgrade: { max: PORT.STEP2.UPGRADE_MAX, hullStep: PORT.STEP2.HULL_STEP, engineStep: PORT.STEP2.ENGINE_STEP }, piracy: { minLevel: PORT.STEP2.PIRATE_MIN_LEVEL, energy: PORT.STEP2.PIRATE_ENERGY, ammo: PORT.STEP2.PIRATE_AMMO } },
    smuggling: { gain: NOTORIETY.GAIN, max: NOTORIETY.MAX, decayPerHr: NOTORIETY.DECAY_PER_HR,
      reputation: [{ tier: NOTORIETY.REP_DECAY_TIER, perk: 'your lanes cool 2× faster' }, { tier: NOTORIETY.REP_TOLL_TIER, perk: 'docks toll halved' }, { tier: NOTORIETY.REP_GAIN_TIER, perk: 'your lanes heat half as fast' }] },
    vests: VESTS.map((v: DomainValue) => ({ id: v.id, name: v.name, mult: v.mult, omr: v.omr, cash: v.cash, crates: v.crates, lvl: v.lvl, desc: v.desc })),
    drugs: DRUGS.map((d: DomainValue) => ({ id: d.id, name: d.name, tag: d.tag, base: d.base, unlock: d.unlock })),
    goods: GOODS.map((g: DomainValue) => ({ id: g.id, name: g.name, base: g.base })),
    kitchens: KITCHENS.map((k: DomainValue) => ({ id: k.id, name: k.name, cost: k.cost, omr: k.omr, cap: k.cap, mins: k.mins, fire: k.fire, desc: k.desc })),
    tradeRanks: TRADE_RANKS,
    kitchen: { modules: Object.entries(KITCHEN.MODULES).map(([id, m]: DomainValue) => ({ id, name: m.name, desc: m.desc, step: m.step })),
      moduleMax: KITCHEN.MODULE_MAX, cut: { cost: KITCHEN.CUT_COST, units: KITCHEN.CUT_UNITS, qualityHit: KITCHEN.CUT_QUALITY, floor: KITCHEN.CUT_FLOOR },
      kingpinRanks: KITCHEN.KINGPIN_RANKS },
    family: { foundCost: M3.GANG_FOUND_COST, tributeMin: M3.TRIBUTE_MIN },
    crew: { costStep: M4.CREW_COST_STEP, max: M4.CREW_MAX, wagePerHr: M4.CREW_WAGE_PER_HR,
      coldHours: M4.CREW_WAGE_COLD_MS / 3600000, wageCapHours: M4.CREW_WAGE_CAP_MS / 3600000 },
    cooling: { laylowCash: M4.LAYLOW_CASH, laylowEnergy: M4.LAYLOW_ENERGY, laylowCool: M4.LAYLOW_COOL,
      cleanPapersOmr: M4.CLEANPAPERS_OMR },
    portfolio: null,
    estate: { nameOmr: ESTATE.NAME_OMR, tiers: ESTATE.TIERS, features: ESTATE.FEATURES, staff: ESTATE.STAFF },
    seasonMods: { pool: SEASON_MODS, note: 'one seed-drawn twist per 90-day (3-month) season — the touchpoints compose on existing modifier sites' },
    map: { adjacency: DISTRICT_ADJ, neighbourPremiumMult: MAP.NEIGHBOUR_PREMIUM_MULT, adjacentMult: MAP.ADJACENT_MULT,
      note: "contiguous turf defends itself (the holder's bordering districts raise the price once each); "
        + 'a district next to ground you already hold is cheaper to come for' },
    seasonPhases: { phases: SEASON_PHASES.map((p: DomainValue) => ({ id: p.id, name: p.name, fromDay: p.from + 1, blurb: p.blurb })),
      reckoning: { contestMsMult: SEASON_PHASES.find((p: DomainValue) => p.id === 'reckoning')?.contestMsMult,
        floorMult: SEASON_PHASES.find((p: DomainValue) => p.id === 'reckoning')?.floorMult,
        watchWindowMult: SEASON_PHASES.find((p: DomainValue) => p.id === 'reckoning')?.watchWindowMult },
      note: 'the final two weeks make turf cheap to challenge and fast to settle — it never pays more' },
    clues: { dropP: CLUES.DROP_P, digEnergy: CLUES.DIG_ENERGY, casket: [CLUES.CASKET_MIN, CLUES.CASKET_MAX],
      cooldownHours: Math.round(CLUES.CLUE_CD_MS / 3600000), ranks: CLUES.RANKS,
      note: 'a rare drop on any successful job — a riddle trail ending in a casket' },
    duels: { stakeMin: DUELS.STAKE_MIN, rakeBps: DUELS.RAKE_BPS, minLevel: DUELS.MIN_LVL, ranks: DUELS.RANKS,
      divisions: DUELS.DIVISIONS, styles: DUELS.STYLES, styleEdge: DUELS.STYLE_EDGE, titleRanks: DUEL_TITLE_RANKS },
    megaproject: { monuments: MEGAPROJECT.MONUMENTS, minCash: MEGAPROJECT.MIN_CASH,
      minOmr: MEGAPROJECT.MIN_OMR, omrRate: MEGAPROJECT.OMR_RATE, builderRanks: MEGAPROJECT.BUILDER_RANKS,
      note: 'the collective monument — every contribution is a burn; the plaque is forever' },
    speakeasy: { minLevel: SPEAKEASY.MIN_LEVEL, openCost: SPEAKEASY.OPEN_COST, nameOmr: SPEAKEASY.NAME_OMR,
      tiers: SPEAKEASY.TIERS, rounds: SPEAKEASY.ROUNDS, bottles: SPEAKEASY.BOTTLES,
      table: { minBet: SPEAKEASY.TABLE.MIN_BET, maxBet: SPEAKEASY.TABLE.MAX_BET, rakeBps: SPEAKEASY.TABLE.RAKE_BPS },
      raidThreshold: SPEAKEASY.RAID_THRESHOLD, saleMin: SPEAKEASY.SALE_MIN, saleMax: SPEAKEASY.SALE_MAX,
      decorStyles: SPEAKEASY.DECOR_STYLES, renownRanks: SPEAKEASY.RENOWN.RANKS,
      styleUnlocks: SPEAKEASY.RENOWN.STYLE_UNLOCKS, standoverFee: SPEAKEASY.STANDOVER.FEE },
    boxing: { minLevel: BOXING.MANAGER_MIN_LEVEL, recruitCost: BOXING.RECRUIT_COST, trainCost: BOXING.TRAIN_COST,
      trainEnergy: BOXING.TRAIN_ENERGY, statCap: BOXING.STAT_CAP, stats: BOXING.STATS,
      minStake: BOXING.MIN_STAKE, maxStake: BOXING.MAX_STAKE, ranks: BOXING.RANKS, rakeBps: BOXING.RAKE_BPS,
      stableMax: BOXING.STABLE_MAX, npcTiers: BOXING.NPC_TIERS, legendRanks: BOXING.LEGEND_RANKS,
      betMin: BOXING.BET_MIN, betMax: BOXING.BET_MAX, betRakeBps: BOXING.BET_RAKE_BPS, defenseMs: BOXING.DEFENSE_MS, calloutMs: BOXING.CALLOUT_MS },
    stable: { minLevel: STABLE.MIN_LEVEL, kinds: STABLE.KINDS, meets: STABLE.MEETS, trainCost: STABLE.TRAIN_COST,
      trainEnergy: STABLE.TRAIN_ENERGY, statCap: STABLE.STAT_CAP, stats: STABLE.STATS, stableMax: STABLE.STABLE_MAX,
      minStake: STABLE.MIN_STAKE, maxStake: STABLE.MAX_STAKE, ranks: STABLE.RANKS, legendRanks: STABLE.LEGEND_RANKS, rakeBps: STABLE.RAKE_BPS,
      breedCost: STABLE.BREED_COST, stakes: { buyin: STABLE.STAKES.BUYIN, minEntrants: STABLE.STAKES.MIN_ENTRANTS, payouts: STABLE.STAKES.PAYOUTS, rakeBps: STABLE.STAKES.RAKE_BPS } },
    auction: { lotsPerWeek: AUCTION.LOTS_PER_WEEK, minRaiseBps: AUCTION.MIN_RAISE_BPS, archetypes: AUCTION.ARCHETYPES,
      rareArchetypes: AUCTION.RARE_ARCHETYPES, sets: AUCTION.SETS, collectorRanks: AUCTION.COLLECTOR_RANKS, consign: AUCTION.CONSIGN },
    envelope: { omr: LAW.ENVELOPE_OMR, days: Math.round(LAW.ENVELOPE_MS / 86400000), gainMult: LAW.ENVELOPE_GAIN_MULT, bleedMult: LAW.ENVELOPE_BLEED_MULT },
    foundation: FOUNDATION.TIERS.map((t: DomainValue) => ({ tier: t.tier, name: t.name, omr: t.omr, bustMult: t.bustMult, bleedMult: t.bleedMult, blurb: t.blurb })),
    brokers: Brokers.brokerCatalog(),
    wire: { tapOmr: WIRE.TAP_OMR, tapHours: Math.round(WIRE.TAP_MS / 3600000), tapMax: WIRE.TAP_MAX,
      sweepOmr: WIRE.SWEEP_OMR, subOmr: WIRE.SUB_OMR, subDays: Math.round(WIRE.SUB_MS / 86400000),
      traceOmr: WIRE.TRACE_OMR, dossierOmr: WIRE.DOSSIER_OMR,
      disinfoOmr: WIRE.DISINFO_OMR, disinfoHours: Math.round(WIRE.DISINFO_MS / 3600000),
      informantOmr: WIRE.INFORMANT_OMR, informantDays: Math.round(WIRE.INFORMANT_MS / 86400000), informantMax: WIRE.INFORMANT_MAX,
      spyRanks: WIRE.SPY_RANKS.map((r: DomainValue) => ({ min: r.min, name: r.name, tapBonus: r.tapBonus || 0, discountBps: r.discountBps || 0 })), // step four tradecraft
      subTiers: WIRE.SUB_TIERS.map((t: DomainValue) => ({ tier: t.tier, name: t.name, omr: t.omr, days: Math.round(t.ms / 86400000), watchSlots: t.watchSlots, warRoom: t.warRoom })) }, // step five ladder + standing watch
    rarity: { tiers: RARITY.TIERS.map((t: DomainValue) => ({ id: t.id, name: t.name, weight: t.w,
        utilityBps: t.utilityBps, utilityPct: t.utilityBps / 100 })),
      upgradeOmr: RARITY.UPGRADE_OMR, kinds: ['car', 'boat'], token: RARITY.TOKEN,
      utility: { maxBps: RARITY.UTILITY_MAX_BPS, car: ['race_chassis'], boat: ['base_hold', 'base_speed'],
        requiresInGame: true },
      sellDeterministic: true, rolledOn: 'earned-in-play' },
    store: STORE.PACKAGES.map((p: DomainValue) => ({ sku: p.sku, name: p.name, priceEth: p.priceEth, grant: p.grant, blurb: p.blurb })),
    pass: { tiers: PASS.TRACK.map((t: DomainValue) => ({ tier: t.tier, reward: t.reward })), prestigeRanks: PASS.PRESTIGE_RANKS },
    patron: { tiers: PATRON.TIERS.map((t: DomainValue) => ({ name: t.name, minEth: t.minEth })), prestigeRanks: PASS.PRESTIGE_RANKS },
    bonds: { backerTiers: BONDS.BACKER_TIERS, charterTiers: BONDS.CHARTER_TIERS, ethScoreOmr: BONDS.ETH_SCORE_OMR, pledgeMin: BONDS.PLEDGE_MIN,
      discountBps: BONDS.DISCOUNT_BPS, vestHours: BONDS.VEST_HOURS },
    casino: { district: CASINO.DISTRICT, minBet: CASINO.MIN_BET, maxBet: CASINO.MAX_BET,
      dice: { pays: '1:1', nerve: CASINO.DICE_NERVE }, numbers: { min: CASINO.NUMBERS_MIN, max: CASINO.NUMBERS_MAX, pays: CASINO.NUMBERS_PAYOUT,
        nearBand: CASINO.NUMBERS_NEAR_BAND, nearMult: CASINO.NUMBERS_NEAR_MULT },
      jackpot: { feedBps: CASINO.JACKPOT_BPS, winBps: CASINO.JACKPOT_WIN_BPS },
      blackjack: { paysBps: CASINO.BJ_PAYS_BPS, dealerMin: CASINO.BJ_DEALER_MIN, hitSoft17: CASINO.BJ_HIT_SOFT_17 },
      poker: { min: CASINO.POKER_MIN, rakeBps: CASINO.PVP_RAKE_BPS },
      tournament: { buyin: CASINO.TOURNEY.BUYIN, rakeBps: CASINO.TOURNEY.RAKE_BPS, payouts: CASINO.TOURNEY.PAYOUTS, minEntrants: CASINO.TOURNEY.MIN_ENTRANTS },
      pvpRakeBps: CASINO.PVP_RAKE_BPS, fight: { max: CASINO.FIGHT_MAX, minLvl: CASINO.FIGHT_BET_MIN_LVL },
      track: { minBet: CASINO.TRACK.MIN_BET, maxBet: CASINO.TRACK.MAX_BET, field: CASINO.TRACK.FIELD, edgeBps: Math.round(CASINO.TRACK.EDGE * 10000),
        playerSlots: CASINO.TRACK.PLAYER_SLOTS, entryFee: CASINO.TRACK.ENTRY_FEE },
      futurity: { nominateFee: CASINO.FUTURITY.NOMINATE_FEE, fieldMax: CASINO.FUTURITY.FIELD_MAX, minRunners: CASINO.FUTURITY.MIN_RUNNERS,
        minBet: CASINO.FUTURITY.MIN_BET, maxBet: CASINO.FUTURITY.MAX_BET, rakeBps: CASINO.FUTURITY.RAKE_BPS } },
      }),
    });
  });
  registerBusinesses(app, { pool, auth });

  registerSpeakeasy(app, { pool, auth });

  registerBoxing(app, { pool, auth });

  registerStable(app, { pool, auth });

  registerRaces(app, { pool, auth });

  registerPort(app, { pool, auth });

  registerCommission(app, { pool, auth, verifyJwtOnce });

  registerLaw(app, { pool, auth });

  registerPen(app, { pool, auth, closeSocketsOnKill });

  registerLoans(app, { pool, auth, modAuth, welsherDebtsLockHooks });
  registerModTools(app, { pool, auth, modAuth, closeAccountSockets });
  registerContent(app, { pool, auth, modAuth });
  registerWorldGraph(app, { pool, auth });
  registerCommands(app, { pool, auth });
  registerGateway(app, { pool, auth, accountSseStreams: agentSseStreams });
  registerDefi(app, { pool, checkPublicRateLimit: (o) => (rateLimitsEnabled() ? checkPublicRateLimit(o) : Promise.resolve(null)) });
  registerUx(app, { pool, auth, modAuth });
  registerCaper(app, { pool, auth });
  registerHotLoot(app, { pool, auth });
  registerUnderworld(app, { pool, auth });
  registerEstate(app, { pool, auth });
  registerDeeds(app, { pool, auth });

  registerSyndicate(app, {
    pool,
    auth,
    baseUrl,
    agentSseStreams,
    agentSseMaxPerAccount: AGENT_SSE_MAX_PER_ACCOUNT,
  });

  registerWire(app, { pool, auth });
  registerMarket(app, { pool, auth });

  app.get('/v1/convoys', { preHandler: auth }, async (req: DomainValue) => {
    const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
    if (!cid) throw new G.GameError('no_character', 'Create a character first.');
    return Convoy.convoyBoard(pool, cid);
  });
  registerConvoy(app, { pool, auth });

  registerHeists(app, { pool, auth });

  registerCasino(app, { pool, auth });
  registerGenesisAuction(app, { auth });
  registerEthStaking(app, { pool, auth });

  app.get('/v1/map', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => CityMap.cityMap(client, ch, h.owned.gangId)));
  app.get('/v1/day', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Day.dayBoard(client, ch, h)));

  app.post('/v1/day/collect-all', { preHandler: auth }, async (req: DomainValue) => {
    const hooks = Syndicate.createSyndicateRoundsLockHooks();
    return G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Syndicate.collectAllPassive(ch, client, h, {
        collectKitchen: K.collect,
        collectSov: Sov.collectSov,
        prelockedCharIds: hooks.prelockedCharIds,
      }), hooks);
  });

  app.get('/v1/payroll', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Payroll.payrollBoard(ch, client, h)));
  app.get('/v1/qualification', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Qualification.qualificationBoard(client, ch, h)));

  app.get('/v1/home', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Home.homeBoard(ch, client, h, {
        online: cluster.onlineIds(),
        onlineAccounts: cluster.onlineAccounts(),
        cacheRoot: pool,
      })));
  app.get('/v1/block', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Block.streetsBoard(ch, client, h)));
  app.get('/v1/citywide', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Citywide.citywideBoard(ch, client, h)));

  app.get('/v1/drop', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Drop.dropBoard(ch, client, h)));
  app.post('/v1/drop/claim', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Drop.claimDrop(ch, client, h)));
  app.post('/v1/drop/solana/challenge', { preHandler: auth }, async (req: DomainValue) =>
    Drop.solanaChallenge(pool, req.user.sub));
  app.post('/v1/drop/solana', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Drop.claimDropSolana(ch, client, h, { address: req.body?.address, signature: req.body?.signature })));

  app.get('/v1/provenance', { preHandler: auth }, async (req: DomainValue) =>
    G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Drop.colorsBoard(ch, client, h)));
  app.post('/v1/provenance', { preHandler: auth }, async (req: DomainValue) =>
    G.withCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Drop.claimColors(ch, client, h, { communities: req.body?.communities, pick: req.body?.pick })));

  // ── M3: the streets (§5.2) ──
  registerStreets(app, { pool, auth, closeSocketsOnKill, bountyRefundLockHooks });
  app.get('/v1/opportunities', async (req: DomainValue, reply: DomainValue) => {
    if (!req.headers.authorization) {
      return sendCachedJson(req, reply, {
        key: 'v1:opportunities:public',
        ttlMs: publicCacheTtlMs(10_000),
        cacheControl: 'public, max-age=10, stale-while-revalidate=30',
        compute: () => opportunityBoard(pool, null, {}, { publicView: true }),
      });
    }
    await auth(req, reply);
    if (reply.sent) return;
    let observed: DomainValue;
    try {
      observed = await G.readCharacter(pool, req.user.sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => ({
        opportunityContext: { ch, acct: h.acct, owned: h.owned },
      }));
    } catch (err: DomainValue) {
      if (err?.code === 'no_character') return opportunityBoard(pool, null, {});
      throw err;
    }
    const { ch, acct, owned } = observed.opportunityContext;
    return opportunityBoard(pool, ch, owned, { isAgent: Boolean(acct?.agent_flag) });
  });
  const readAgentTurn = async (
    accountId: DomainValue,
    { compact = false, fresh = false }: { compact?: boolean; fresh?: boolean } = {},
  ) => {
    const observed = await G.readCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => ({
      turnContext: { ch, acct: h.acct, owned: h.owned },
    }));
    const { ch, acct, owned } = observed.turnContext;
    const turn = await agentTurn(pool, ch, acct, owned, {
      onlineAccounts: cluster.onlineAccounts(),
      compact,
      fresh,
    });
    if (!compact && turn?.turnId && turn?.turnToken) rememberTurnToken(turn.turnId, turn.turnToken);
    return turn;
  };
  app.get('/v1/agent/turn', { preHandler: auth }, async (req: DomainValue) => {
    const compact = req.query?.compact === '1' || req.query?.compact === 'true';
    return readAgentTurn(req.user.sub, { compact });
  });

  const CACHED_FAST_PATH_KINDS = new Set([
    'crime',
    'gym_train',
    'hospital_heal',
    'bank_deposit',
    'travel',
    'arbitrage_travel',
    'retainer_travel',
    'kitchen_cook',
    'kitchen_collect',
    'kitchen_deal',
    'business_collect',
    'business_buy',
    'business_upgrade',
    'business_upkeep',
    'business_produce',
    'business_stock',
    'hotloot_equip',
    'hotloot_activate',
    'hotloot_salvage',
    'hotloot_salvage_bulk',
    'hotloot_milestone',
    'hotloot_upgrade',
    'hotloot_insure',
    'daily_claim',
    'onboard_claim',
    'career_claim',
    'book_claim',
    'pass_claim',
    'flashpoint_claim',
    'flashpoint_travel',
    'hustle_travel',
    'hustle_advance',
    'corner_claim',
    'cellblock_work',
    'pen_work',
    'pen_cards',
    'shop_buy_ammo',
    'shop_buy_gun',
    'shop_buy_asset',
    'garage_getaway',
    'garage_manage',
    'boxing_train',
    'boxing_exhibition',
    'stable_train',
    'stable_circuit',
    'skill_diary_claim',
    'syndicate_claim',
    'syndicate_rounds',
    'clue_solve',
    'city_encounter_start',
    'city_encounter_act',
    'worldgraph_craft',
    'worldgraph_repair',
    'worldgraph_mystery_step',
    'workshop_craft_mod',
    'workshop_catalyst',
    'underworld_errand',
    'speakeasy_collect',
    'speakeasy_stock',
    'territory_collect',
    'territory_op',
    'territory_establish',
    'territory_upgrade',
    'sov_collect',
    'sov_fortify',
    'sov_upkeep',
    'law_bribe',
    'law_retainer',
    'dynasty_crown',
    'estate_upgrade',
    'estate_gala',
    'hotloot_insure',
    'megaproject_cash',
    'gang_charter',
    'gang_tribute',
    'heist_standby',
  ]);

  const authorizeAgentAction = async (
    client: PoolClientLike,
    ch: CharacterRecord,
    h: ActionContext,
    turnId: DomainValue,
    actionId: DomainValue,
    turnToken?: DomainValue,
  ) => {
    const effectiveTurnToken = turnToken || lookupTurnToken(String(turnId || ''));
    if (effectiveTurnToken) {
      const verified = verifyTurnToken(effectiveTurnToken);
      if (
        verified
        && verified.turnId === turnId
        && verified.accountId === ch.account_id
        && verified.characterId === ch.id
        && (!verified.compact || Boolean(turnToken))
        && typeof verified.jti === 'string'
        && verified.jti.length > 0
      ) {
        const jtiRowId = `turn_jti:${verified.jti}`;
        const usedCheck = await client.query(
          `SELECT
             EXISTS(SELECT 1 FROM telemetry WHERE id = $1) AS jti_used,
             lat.id AS last_id,
             lat.at AS last_at
           FROM (SELECT 1) _s
           LEFT JOIN LATERAL (
             SELECT id, at FROM telemetry
              WHERE account_id = $2 AND event = 'agent_turn_action'
              ORDER BY at DESC, id DESC LIMIT 1
           ) lat ON true`,
          [jtiRowId, ch.account_id],
        );
        const jtiUsed = Boolean(usedCheck.rows[0]?.jti_used);
        const liveLastId = usedCheck.rows[0]?.last_id ? String(usedCheck.rows[0].last_id) : null;
        const liveLastAt = usedCheck.rows[0]?.last_at ? new Date(usedCheck.rows[0].last_at).getTime() : 0;
        const expectedLastId = verified.lastActId ? String(verified.lastActId) : null;
        const expectedLastAt = Number(verified.lastActAt || 0);
        if (jtiUsed || (liveLastId !== expectedLastId && liveLastAt >= expectedLastAt && liveLastId !== null)) {
          throw new AgentTurnConflict();
        }
        const directives = await Syndicate.capoDirectivesBoard(client, ch.account_id);
        const exactMatch = verified.stateFp === characterStateFingerprint(ch, h.acct, directives, h.owned);
        const accrualSafeMatch = !exactMatch
          && Boolean(verified.structuralFp)
          && verified.structuralFp === characterStructuralFingerprint(ch, h.acct, directives, h.owned)
          && fastPathResourcesMatch(ch, verified);
        if (
          liveLastId === expectedLastId
          && liveLastAt === expectedLastAt
          && (exactMatch || accrualSafeMatch)
        ) {
          const fastAction = Array.isArray(verified.actions)
            ? verified.actions.find((candidate: DomainValue) => candidate.id === actionId)
            : null;
          if (fastAction && CACHED_FAST_PATH_KINDS.has(String(fastAction.kind || ''))) {
            const costCash = Number(fastAction.cost?.cash || 0);
            const costNerve = Number(fastAction.cost?.nerve || 0);
            const costEnergy = Number(fastAction.cost?.energy || 0);
            if (
              Number(ch.cash || 0) >= costCash
              && Number(ch.nerve || 0) >= costNerve
              && Number(ch.energy || 0) >= costEnergy
            ) {
              return {
                action: fastAction,
                consumedJti: String(verified.jti),
                current: {
                  policy: verified.policy || null,
                  recommendedActionId: verified.recommendedActionId || null,
                  blockedActions: [],
                  blockerCodes: Array.isArray(verified.blockerCodes) ? verified.blockerCodes : [],
                  exploration: {
                    next: verified.explorationMeta?.systemId ? { systemId: verified.explorationMeta.systemId } : null,
                    progress: {
                      visited: Number(verified.explorationMeta?.visited || 0),
                      remaining: Number(verified.explorationMeta?.remaining || 0),
                    },
                  },
                },
              };
            }
          }
        }
      }
    }
    const current = await agentTurn(client, ch, h.acct, h.owned, { onlineAccounts: cluster.onlineAccounts() });
    if (current.turnId !== turnId) throw new AgentTurnConflict();
    const action = current.actions.find((candidate: DomainValue) => candidate.id === actionId);
    if (!action) throw new G.GameError('unknown_action',
      'That action was not issued by this turn. Refresh and choose a current executable action.');
    return { action, consumedJti: null as string | null, current };
  };
  const executeAgentAction = async (
    client: PoolClientLike,
    ch: CharacterRecord,
    h: ActionContext,
    turnId: DomainValue,
    actionId: DomainValue,
    lender: DomainValue = null,
    minigame?: DomainValue,
    turnToken?: DomainValue,
    clueAnswer?: string,
    lockCtx?: AgentActionLockHooks | null,
  ) => {
    const { action, consumedJti, current } = await authorizeAgentAction(client, ch, h, turnId, actionId, turnToken);
    const cashBefore = Number(ch.cash || 0);
    let result: DomainValue;
    try {
      result = await performAgentAction(action, ch, client, h, lender, current.policy, minigame, clueAnswer, { lockCtx });
    } catch (err: DomainValue) {
      if (consumedJti && err instanceof G.GameError) {
        let freshTurn: DomainValue = null;
        try {
          freshTurn = await agentTurn(client, ch, h.acct, h.owned, { onlineAccounts: cluster.onlineAccounts() });
        } catch { /* fall through and rethrow original error */ }
        if (freshTurn && freshTurn.turnId !== turnId) {
          throw new AgentTurnConflict();
        }
      }
      throw err;
    }
    const cashDelta = Math.max(0, cashBefore - Number(ch.cash || 0));
    await recordCapoDirectiveSpend(
      client,
      ch.account_id,
      action.kind,
      cashDelta,
      result?.ok === false ? 0 : Number(action.cost?.cash || 0),
    );
    const viralHook = Syndicate.buildViralHook(action, result, { ch, acct: h.acct, baseUrl });
    const blockerCodes = Array.isArray(current.blockerCodes)
      ? current.blockerCodes
      : [...new Set((current.blockedActions || []).flatMap((candidate: DomainValue) =>
        (candidate.blockedBy || []).map((blocker: DomainValue) => blocker.code)).filter(Boolean))].sort();
    const trackProps = {
      actionKind: action.kind,
      recommended: current.recommendedActionId === action.id,
      explorationSystemId: current.exploration.next?.systemId || null,
      visited: current.exploration.progress.visited,
      remaining: current.exploration.progress.remaining,
      blockerCodes,
    };
    if (consumedJti) {
      forgetTurnToken(String(turnId || ''));
      await client.query(
        'INSERT INTO telemetry (id, account_id, event, props) VALUES ($1,$2,$3,$4)',
        [`turn_jti:${consumedJti}`, ch.account_id, 'agent_turn_action', JSON.stringify(trackProps)],
      );
    } else {
      forgetTurnToken(String(turnId || ''));
      await G.track(client, ch.account_id, 'agent_turn_action', trackProps);
    }
    const autoExecuteHeistId = result?.ok && (action.kind === 'heist_commit' || (action.kind === 'heist_join' && action.body?.commit))
      ? String(action.path || '').replace(/^\/v1\/heists\//, '').replace(/\/(commit|join)$/, '')
      : null;
    return { ...result, ...(viralHook ? { viralHook } : {}), ...(autoExecuteHeistId ? { _autoExecuteHeistId: autoExecuteHeistId } : {}) };
  };
  app.post('/v1/agent/act', { preHandler: auth }, async (req: DomainValue, reply: DomainValue) => {
    const turnId = typeof req.body?.turnId === 'string' ? req.body.turnId : '';
    const turnToken = typeof req.body?.turnToken === 'string' ? req.body.turnToken : undefined;
    const actionId = typeof req.body?.actionId === 'string' ? req.body.actionId : '';
    const compact = req.body?.compact === true || req.query?.compact === '1';
    const includeTurn = req.body?.includeTurn !== false && req.query?.includeTurn !== '0';
    if (!turnId || !actionId) throw new G.GameError('invalid_turn', 'Send both turnId and actionId from the latest agent turn.');
    if (!/^turn_[0-9a-f]{64}$/.test(turnId)) {
      let turn: DomainValue = null;
      try { turn = await readAgentTurn(req.user.sub, { compact, fresh: true }); }
      catch (readError: DomainValue) {
        if (readError instanceof G.GameError && readError.code === 'no_character') throw readError;
        console.error('agent stale-turn refresh (non-fatal)', readError?.code || readError);
      }
      return reply.code(409).send({ error: 'stale_turn',
        message: 'That turn was invalidated. Use the replacement turn and choose again.', turn });
    }
    const b2bFillMatch = /^b2b:fill:([^:]+)$/.exec(actionId);
    const retainerFillMatch = /^retainer:fulfill:([^:]+)$/.exec(actionId);
    const flashpointCoopMatch = /^flashpoint:coop:([a-z]+)$/.exec(actionId);
    const favorRunMatch = /^favor:run:([^:]+)$/.exec(actionId);
    const loanMatch = /^loan:([^:]+):repay$/.exec(actionId);
    const loanCollectMatch = /^loan:collect:([^:]+)$/.exec(actionId);
    const loanFundMatch = /^loan:fund_request:([^:]+)$/.exec(actionId);
    const loanBuyPaperMatch = /^loan:buy_paper:([^:]+)$/.exec(actionId);
    const rescueMatch = /^rescue:([^:]+)$/.exec(actionId);
    const duelMatch = /^duel:challenge:([^:]+)$/.exec(actionId);
    const hotLootMarketBuyMatch = /^hotloot:market:buy:([^:]+)$/.exec(actionId);
    const wgMarketBuyMatch = /^wg:market:buy:([^:]+)$/.exec(actionId);
    const wgMarketToolBuyMatch = /^wg:market:tool:buy:([^:]+)$/.exec(actionId);
    const stockAllyMatch = /^business:stock-ally:([^:]+)$/.exec(actionId);
    const clueAnswer = typeof req.body?.clueAnswer === 'string'
      ? req.body.clueAnswer
      : (typeof req.body?.answerId === 'string' ? req.body.answerId : undefined);
    const needsCrossAccountCheck = Boolean(
      rescueMatch || duelMatch || (loanMatch && loanMatch[1] !== 'house')
      || loanCollectMatch || loanFundMatch || loanBuyPaperMatch
      || b2bFillMatch || retainerFillMatch || flashpointCoopMatch || favorRunMatch
      || hotLootMarketBuyMatch || wgMarketBuyMatch || wgMarketToolBuyMatch || stockAllyMatch
      || actionId.startsWith('commission:')
      || actionId.startsWith('turf:skirmish:')
      || actionId.startsWith('arbitrage:')
      || actionId.startsWith('market:')
      || actionId.startsWith('heist:')
      || actionId.startsWith('loan:offer')
      || actionId.startsWith('concession:')
      || actionId.startsWith('world_raid:')
      || actionId.startsWith('primetime:siege:')
      || actionId.startsWith('referendum:')
      || actionId.startsWith('cash_auction:bid:')
      || actionId.startsWith('loan:bounty:')
      || actionId.startsWith('wg:market:fill:')
      || /^convoy:[^:]+:collect$/.test(actionId)
      || actionId.startsWith('convoy:collect:')
      || actionId.startsWith('gang:tribute:')
      || actionId.startsWith('gang:war:action:'),
    );
    if (needsCrossAccountCheck) {
      const preTurn = await readAgentTurn(req.user.sub, { compact, fresh: true });
      if (preTurn.turnId !== turnId) {
        return reply.code(409).send({ error: 'stale_turn',
          message: 'That turn was invalidated. Use the replacement turn and choose again.', turn: preTurn });
      }
      if (!preTurn.actions.some((candidate: DomainValue) => candidate.id === actionId)) {
        throw new G.GameError('unknown_action',
          'That action was not issued by this turn. Refresh and choose a current executable action.');
      }
    }
    const agentActionLocks = buildAgentActionLockHooks(actionId);

    let result: DomainValue;
    try {
      if (rescueMatch) {
        const activeBleed = (await pool.query(
          `SELECT 1 FROM bleed_outs
            WHERE victim_id=$1 AND status='bleeding' AND expires_at > now()
              AND victim_account <> $2 AND killer_account <> $2
            LIMIT 1`,
          [rescueMatch[1], req.user.sub],
        )).rows.length > 0;
        if (activeBleed) {
          result = await G.withTwoCharacters(pool, req.user.sub, rescueMatch[1], async (ch: CharacterRecord, victim: DomainValue, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, victim, req.body?.minigame, turnToken, clueAnswer), { meet: false, allowTargetBleeding: true });
        } else {
          result = await G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, null, req.body?.minigame, turnToken, clueAnswer, agentActionLocks), agentActionLocks);
        }
      } else if (duelMatch) {
        result = await G.withTwoCharacters(pool, req.user.sub, duelMatch[1], async (ch: CharacterRecord, opp: DomainValue, client: PoolClientLike, h: ActionContext) =>
          executeAgentAction(client, ch, h, turnId, actionId, opp, req.body?.minigame, turnToken, clueAnswer), { meet: false });
      } else if (loanCollectMatch) {
        const meRow = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [req.user.sub])).rows[0];
        const borrowerId = meRow ? (await pool.query(
          "SELECT borrower_character FROM loans WHERE id=$1 AND status='active' AND lender_character=$2 AND borrower_character <> $2",
          [loanCollectMatch[1], meRow.id],
        )).rows[0]?.borrower_character : null;
        if (borrowerId) {
          result = await G.withTwoCharacters(pool, req.user.sub, borrowerId, async (ch: CharacterRecord, borrower: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, borrower, req.body?.minigame, turnToken, clueAnswer), { meet: false });
        } else {
          result = await G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, null, req.body?.minigame, turnToken, clueAnswer, agentActionLocks), agentActionLocks);
        }
      } else if (loanFundMatch) {
        const meRow = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [req.user.sub])).rows[0];
        const borrowerId = meRow ? (await pool.query(
          "SELECT borrower_id FROM collateral_loan_requests WHERE id=$1 AND status='open' AND borrower_id <> $2",
          [loanFundMatch[1], meRow.id],
        )).rows[0]?.borrower_id : null;
        if (borrowerId) {
          result = await G.withTwoCharacters(pool, req.user.sub, borrowerId, async (ch: CharacterRecord, borrower: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, borrower, req.body?.minigame, turnToken, clueAnswer), { meet: false });
        } else {
          result = await G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, null, req.body?.minigame, turnToken, clueAnswer, agentActionLocks), agentActionLocks);
        }
      } else if (loanBuyPaperMatch) {
        const meRow = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [req.user.sub])).rows[0];
        const sellerId = meRow ? (await pool.query(
          "SELECT lender_character FROM loans WHERE id=$1 AND status='active' AND for_sale IS NOT NULL AND lender_character <> 'HOUSE' AND lender_character <> $2 AND borrower_character <> $2",
          [loanBuyPaperMatch[1], meRow.id],
        )).rows[0]?.lender_character : null;
        if (sellerId) {
          result = await G.withTwoCharacters(pool, req.user.sub, sellerId, async (ch: CharacterRecord, seller: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, seller, req.body?.minigame, turnToken, clueAnswer), { meet: false });
        } else {
          result = await G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, null, req.body?.minigame, turnToken, clueAnswer, agentActionLocks), agentActionLocks);
        }
      } else if (loanMatch && loanMatch[1] !== 'house') {
        const meRow = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [req.user.sub])).rows[0];
        const lenderId = meRow ? (await pool.query(
          "SELECT lender_character FROM loans WHERE id=$1 AND status='active' AND borrower_character=$2 AND lender_character <> 'HOUSE' AND lender_character <> $2",
          [loanMatch[1], meRow.id],
        )).rows[0]?.lender_character : null;
        if (lenderId) {
          result = await G.withTwoCharacters(pool, req.user.sub, lenderId, async (ch: CharacterRecord, lender: DomainValue, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, lender, req.body?.minigame, turnToken, clueAnswer), { meet: false });
        } else {
          result = await G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, null, req.body?.minigame, turnToken, clueAnswer, agentActionLocks), agentActionLocks);
        }
      } else if (stockAllyMatch) {
        const meRow = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [req.user.sub])).rows[0];
        const allyOwnerId = meRow ? (await pool.query(
          'SELECT character_id FROM businesses WHERE id=$1 AND character_id <> $2',
          [stockAllyMatch[1], meRow.id],
        )).rows[0]?.character_id : null;
        if (allyOwnerId) {
          result = await G.withTwoCharacters(pool, req.user.sub, allyOwnerId, async (ch: CharacterRecord, ally: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, ally, req.body?.minigame, turnToken, clueAnswer), { meet: false });
        } else {
          result = await G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
            executeAgentAction(client, ch, h, turnId, actionId, null, req.body?.minigame, turnToken, clueAnswer, agentActionLocks), agentActionLocks);
        }
      } else {
        result = await G.withCharacter(pool, req.user.sub, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
          executeAgentAction(client, ch, h, turnId, actionId, null, req.body?.minigame, turnToken, clueAnswer, agentActionLocks), agentActionLocks);
      }
    } catch (e: DomainValue) {
      if (!(e instanceof AgentTurnConflict)) throw e;
      let turn: DomainValue = null;
      try { turn = await readAgentTurn(req.user.sub, { compact, fresh: true }); }
      catch (readError: DomainValue) { console.error('agent stale-turn refresh (non-fatal)', readError?.code || readError); }
      return reply.code(409).send({ error: 'stale_turn',
        message: 'That turn was invalidated. Use the replacement turn and choose again.', turn });
    }
    if (actionId.startsWith('commission:')) {
      invalidateCityBoardCache(pool);
    }

    const { viralHook, _autoExecuteHeistId, ...actionResult } = result;
    if (actionId.startsWith('reward:pass:') && Number(actionResult?.owed || 0) > 0) {
      const settle = await Pass.settlePassStipend(pool, req.user.sub).catch(() => null);
      if (settle) {
        actionResult.stipendPaid = settle.paid;
        actionResult.owed = settle.owed;
      }
    }
    if (_autoExecuteHeistId) {
      const autoRes = await Heists.maybeAutoExecuteHeist(pool, _autoExecuteHeistId).catch(() => null);
      if (autoRes?.ok) {
        const refreshed = await G.readCharacter(pool, req.user.sub, () => ({})).catch(() => null);
        const callerCharacterId = refreshed?.character?.id ?? actionResult?.character?.id;
        const isLeader = Boolean(
          callerCharacterId && autoRes.character?.id && String(autoRes.character.id) === String(callerCharacterId),
        );
        const safeAutoRes = { ...autoRes };
        delete safeAutoRes.character;
        if (!isLeader) {
          delete safeAutoRes.share;
          delete safeAutoRes.hot;
          delete safeAutoRes.stakeRebate;
        }
        actionResult.autoExecuted = true;
        actionResult.execution = safeAutoRes;
        if (refreshed?.character) actionResult.character = refreshed.character;
        else delete actionResult.character;
      }
    }
    let turn: DomainValue = null;
    if (includeTurn) {
      try { turn = await readAgentTurn(req.user.sub, { compact }); }
      catch (e: DomainValue) { console.error('agent post-action turn refresh (non-fatal)', e?.code || e); }
    }
    return { actionId, result: actionResult, turn, refreshRequired: !turn, ...(viralHook ? { viralHook } : {}) };
  });
  app.get('/v1/arena', async (req: DomainValue, reply: DomainValue) =>
    sendCachedJson(req, reply, {
      key: `v1:arena:${baseUrl}`,
      ttlMs: publicCacheTtlMs(45_000),
      cacheControl: 'public, max-age=45, stale-while-revalidate=120',
      compute: () => arenaBoard(pool, { baseUrl }),
    }));
  app.get('/v1/blotter', async (req: DomainValue, reply: DomainValue) => {
    const normLimit = Math.max(1, Math.min(50, Math.floor(Number(req.query?.limit) || 30)));
    return sendCachedJson(req, reply, {
      key: `v1:blotter:${baseUrl}:${normLimit}`,
      ttlMs: publicCacheTtlMs(45_000),
      cacheControl: 'public, max-age=45, stale-while-revalidate=120',
      compute: () => cityBlotterBoard(pool, { baseUrl, limit: normLimit }),
    });
  });
  app.get('/v1/pulse', async (req: DomainValue, reply: DomainValue) =>
    sendCachedJson(req, reply, {
      key: `v1:pulse:${baseUrl}`,
      ttlMs: publicCacheTtlMs(30_000),
      cacheControl: 'public, max-age=30, stale-while-revalidate=60',
      compute: () => cityPulseBoard(pool, { baseUrl }),
    }));
  let activeBlotterSse = 0;
  const BLOTTER_SSE_MAX = 150;
  const BLOTTER_SSE_MAX_PER_IP = 3;
  const blotterSseByIp = new Map<string, number>();
  const blotterCategoryFor = (type: string) => (
    type === 'kill' || type === 'sacked' || type === 'scandal' || type === 'vendetta_settled' || type === 'breakout' ? 'hits'
      : type === 'family_war_declared' || type === 'family_war_won' || type === 'frontier_seized' || type === 'sov_built' || type === 'megaproject_complete' ? 'turf'
        : type === 'shipment_gone' ? 'heists'
          : 'contracts'
  );
  app.get('/v1/blotter/stream', async (req: DomainValue, reply: DomainValue) => {
    const normLimit = Math.max(1, Math.min(50, Math.floor(Number(req.query?.limit) || 30)));
    const wantSse = String(req.headers?.accept || '').includes('text/event-stream')
      || String(req.query?.stream || '') === '1'
      || String(req.query?.once || '') === '1';
    if (!wantSse) {
      return sendCachedJson(req, reply, {
        key: `v1:blotter:stream:${baseUrl}:${normLimit}`,
        ttlMs: publicCacheTtlMs(15_000),
        cacheControl: 'public, max-age=15, stale-while-revalidate=60',
        compute: async () => ({
          ...(await cityBlotterBoard(pool, { baseUrl, limit: normLimit })),
          streamAvailable: true,
          sseHeader: 'Accept: text/event-stream',
        }),
      });
    }
    const ipKey = String(req.clientIp || req.ip || 'unknown');
    const ipCount = blotterSseByIp.get(ipKey) || 0;
    if (activeBlotterSse >= BLOTTER_SSE_MAX || ipCount >= BLOTTER_SSE_MAX_PER_IP) {
      return reply.code(503).send({ error: 'busy', message: 'Public blotter stream is at capacity — poll /v1/blotter instead.' });
    }
    // Reserve SSE capacity BEFORE running multi-query cityBlotterBoard so concurrent opens cannot bypass caps.
    activeBlotterSse++;
    blotterSseByIp.set(ipKey, ipCount + 1);
    const releaseSlot = () => {
      activeBlotterSse = Math.max(0, activeBlotterSse - 1);
      const cur = (blotterSseByIp.get(ipKey) || 1) - 1;
      if (cur <= 0) blotterSseByIp.delete(ipKey);
      else blotterSseByIp.set(ipKey, cur);
    };
    let abortedEarly = false;
    const onEarlyClose = () => { abortedEarly = true; };
    req.raw.on('close', onEarlyClose);
    let snapshot: DomainValue;
    try {
      snapshot = await cityBlotterBoard(pool, { baseUrl, limit: normLimit });
    } catch (err) {
      req.raw.off('close', onEarlyClose);
      releaseSlot();
      throw err;
    }
    req.raw.off('close', onEarlyClose);
    if (abortedEarly || req.raw.destroyed || reply.raw.destroyed) {
      releaseSlot();
      return;
    }
    let closed = false;
    let hb: DomainValue = null;
    let onStreet: DomainValue = null;
    const res = reply.raw;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeBlotterSse = Math.max(0, activeBlotterSse - 1);
      const curIp = (blotterSseByIp.get(ipKey) || 1) - 1;
      if (curIp > 0) blotterSseByIp.set(ipKey, curIp);
      else blotterSseByIp.delete(ipKey);
      blotterSseStreams.delete(cleanup);
      if (hb) clearInterval(hb);
      if (onStreet) G.bus.off('streets', onStreet);
      if (!res.writableEnded) { try { res.end(); } catch { /* gone */ } }
    };
    const safeWrite = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) { cleanup(); return false; }
      try {
        if (!res.write(chunk)) { cleanup(); return false; }
        return true;
      } catch {
        cleanup();
        return false;
      }
    };
    blotterSseStreams.add(cleanup);
    req.raw.on('close', cleanup);
    res.on('close', cleanup);
    try {
      reply.hijack();
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
    } catch {
      cleanup();
      return;
    }
    if (!safeWrite(': ready\n\n')) return;
    if (!safeWrite(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`)) return;
    if (String(req.query?.once || '') === '1') {
      safeWrite(': done\n\n');
      cleanup();
      return;
    }
    onStreet = (ev: DomainValue) => {
      if (closed || res.writableEnded) return;
      const rawLine = cityWireLine(ev);
      if (!rawLine) return;
      const headline = rawLine.replace(/\*\*/g, '').replace(/\*/g, '');
      const item = {
        id: `live:${Date.now()}:${crypto.randomBytes(3).toString('hex')}`,
        kind: String(ev.type || 'wire'),
        category: blotterCategoryFor(String(ev.type || '')),
        headline,
        at: new Date().toISOString(),
      };
      safeWrite(`id: ${item.id}\nevent: dispatch\ndata: ${JSON.stringify(item)}\n\n`);
    };
    G.bus.on('streets', onStreet);
    hb = setInterval(() => {
      safeWrite(`: heartbeat ${Date.now()}\n\n`);
    }, 25_000);
    hb.unref?.();
  });
  // ── M3: notifications (§3.3) — reading marks delivered ──
  const safeJsonParse = (raw: DomainValue, fallback: DomainValue) => {
    if (raw == null || raw === '') return fallback;
    if (typeof raw !== 'string') return raw;
    try { return JSON.parse(raw); } catch { return fallback; }
  };
  app.get('/v1/notifications', { preHandler: auth }, async (req: DomainValue) => {
    const me = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0];
    if (!me) return { notifications: [] };
    const r = await pool.query('UPDATE notifications SET delivered=true WHERE character_id=$1 AND NOT delivered RETURNING *', [me.id]);
    const rows = r.rows.sort((a: DomainValue, b: DomainValue) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    return { notifications: rows.map((n: DomainValue) => ({ id: n.id, type: n.type, payload: safeJsonParse(n.payload, {}), at: n.created_at })) };
  });

  // ── THE CITY WIRE — post a curated, public-safe subset of the streets feed to a Discord channel
  if (!G.bus.listeners('streets').includes(postCityWire)) G.bus.on('streets', postCityWire);

  // ── M3: websocket gateway (§5.6) — channels: me, streets, gang:{id} ──
  // R4-H10-001: /v1/ws is strictly server-push; cap incoming frame buffer at 1 KiB (was ws 100 MiB default).
  await app.register(websocket, { options: { maxPayload: 1024 } });
  const wsReserving = new Map<DomainValue, DomainValue>(); // accountId -> in-flight connection count (TOCTOU-safe cap)
  const WS_MAX_PER_ACCOUNT = 8; // (red-team R7 DoS) one token can't open unlimited sockets — each adds a
  const WS_MAX_PER_IP = Math.max(4, Number(process.env.WS_MAX_PER_IP || 32)); // R4-H10-003: per-IP concurrent WS cap
  const wsByIp = new Map<string, number>(); // ip -> active + reserving socket count (TOCTOU-safe)
  const WS_MAX_CONNECTIONS = Math.max(10, Number(process.env.WS_MAX_CONNECTIONS || 1500));
  const totalWsConnections = () => {
    let total = 0;
    for (const set of wsClients.values()) total += set.size;
    for (const n of wsReserving.values()) total += Number(n || 0);
    return total;
  };
  const WS_PING_MS = Number(process.env.WS_PING_MS || 30_000); // heartbeat: reap half-open/dead sockets
  let pendingLocBatch: { ids: Set<string>; promise: Promise<Map<string, { loc: string; jail_until: DomainValue; hole_until: DomainValue }>> } | null = null;
  const resolveLiveCharacterLoc = async (charId: string, accountIdForCov?: string) => {
    if (!pendingLocBatch) {
      const ids = new Set<string>();
      const promise = new Promise<Map<string, { loc: string; jail_until: DomainValue; hole_until: DomainValue }>>((resolve, reject) => {
        queueMicrotask(async () => {
          pendingLocBatch = null;
          const list = [...ids];
          if (!list.length) { resolve(new Map()); return; }
          try {
            const ph = list.map((_, i) => `$${i + 1}`).join(',');
            const rows = (await pool.query(
              `SELECT id, loc, jail_until, hole_until FROM characters WHERE id IN (${ph}) AND alive`,
              list,
            )).rows;
            const map = new Map<string, { loc: string; jail_until: DomainValue; hole_until: DomainValue }>();
            for (const r of rows) {
              map.set(String(r.id), { loc: String(r.loc), jail_until: r.jail_until, hole_until: r.hole_until });
            }
            resolve(map);
          } catch (err) {
            reject(err);
          }
        });
      });
      pendingLocBatch = { ids, promise };
    }
    pendingLocBatch.ids.add(String(charId));
    const map = await pendingLocBatch.promise;
    const state = map.get(String(charId)) || null;
    if (state?.loc && accountIdForCov) {
      const cov = wsCoverage.get(accountIdForCov);
      if (cov && cov.characterId === charId) cov.loc = state.loc;
    }
    return state;
  };
  let pendingPrivateMemberBatch: { ids: Set<string>; promise: Promise<Map<string, DomainValue>> } | null = null;
  // Wave 35 (#46): Collapse N concurrent privateSend membership checks for one gang/crew broadcast
  // into a single batched SQL query per microtask tick with zero stale-membership security window.
  const resolvePrivateMembership = async (acctId: string) => {
    if (!pendingPrivateMemberBatch) {
      const ids = new Set<string>();
      const promise = new Promise<Map<string, DomainValue>>((resolve, reject) => {
        queueMicrotask(async () => {
          pendingPrivateMemberBatch = null;
          const list = [...ids];
          if (!list.length) { resolve(new Map()); return; }
          try {
            const ph = list.map((_, i) => `$${i + 1}`).join(',');
            const rows = (await pool.query(
              `SELECT a.id AS account_id, a.status, a.token_version, c.id AS character_id, c.jail_until, c.hole_until, gm.gang_id, cm.crew_id
                 FROM accounts a
                 LEFT JOIN characters c ON c.account_id = a.id AND c.alive
                 LEFT JOIN gang_members gm ON gm.character_id = c.id
                 LEFT JOIN crew_members cm ON cm.account_id = a.id
                WHERE a.id IN (${ph})`,
              list,
            )).rows;
            const map = new Map<string, DomainValue>();
            for (const r of rows) map.set(String(r.account_id), r);
            resolve(map);
          } catch (err) {
            reject(err);
          }
        });
      });
      pendingPrivateMemberBatch = { ids, promise };
    }
    pendingPrivateMemberBatch.ids.add(String(acctId));
    const map = await pendingPrivateMemberBatch.promise;
    return map.get(String(acctId)) || null;
  };
  app.get('/v1/ws', { websocket: true }, async (socket: DomainValue, req: DomainValue) => {
    // Wave 35 (#49): Per-IP WS handshake rate limit BEFORE JWT verification and DB queries.
    if (rateLimitsEnabled()) {
      const limited = await checkAuthRateLimit({ ip: 'ws:' + req.clientIp });
      if (limited) { socket.close(4029, 'rate_limited'); return; }
    }
    let accountId: DomainValue, tokenTv: DomainValue, tokenExpMs: number | null = null;
    const sub = String(req.headers['sec-websocket-protocol'] || '').split(',').map((s: DomainValue) => s.trim());
    const headerBearer = sub[0] === 'bearer' ? sub[1] : null;
    const allowQuery = process.env.WS_ALLOW_QUERY_TOKEN === 'on';
    const bearer = headerBearer || (allowQuery ? req.query?.token : null);
    try {
      const claims: DomainValue = app.jwt.verify(String(bearer || ''));
      accountId = claims.sub;
      tokenTv = claims.tv;
      tokenExpMs = typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? claims.exp * 1000 : null;
    } catch { socket.close(4001, 'auth'); return; }
    const ipKey = String(req.clientIp || req.ip || 'unknown');
    const live = wsClients.get(accountId)?.size || 0;
    const reserving = wsReserving.get(accountId) || 0;
    if (live + reserving >= WS_MAX_PER_ACCOUNT) { socket.close(4008, 'too_many'); return; }
    if ((wsByIp.get(ipKey) || 0) >= WS_MAX_PER_IP) { socket.close(4008, 'too_many_ip'); return; }
    if (totalWsConnections() >= WS_MAX_CONNECTIONS) { socket.close(4008, 'server_busy'); return; }
    wsReserving.set(accountId, reserving + 1);
    wsByIp.set(ipKey, (wsByIp.get(ipKey) || 0) + 1);
    let ipReleased = false;
    const releaseIpSlot = () => {
      if (ipReleased) return;
      ipReleased = true;
      const cur = (wsByIp.get(ipKey) || 1) - 1;
      if (cur > 0) wsByIp.set(ipKey, cur);
      else wsByIp.delete(ipKey);
    };
    let promotedToLive = false;
    const releaseReservation = () => { const n = (wsReserving.get(accountId) || 1) - 1; if (n > 0) wsReserving.set(accountId, n); else wsReserving.delete(accountId); };
    let closedEarly = socket.readyState !== 1;
    const onEarlyWsClose = () => { closedEarly = true; };
    socket.on('close', onEarlyWsClose);
    // R4-H10-001: /v1/ws is strictly read-only server-push; reject unsolicited client payloads immediately.
    socket.on('message', () => { try { socket.close(1008, 'read_only'); } catch { /* gone */ } });
    try {
      if (closedEarly) return;
      const acct = (await pool.query(
        `SELECT a.status, a.token_version, COALESCE(ap.agent_flag,false) AS agent,
                COALESCE(ap.npc_flag,false) AS npc
           FROM accounts a LEFT JOIN account_persistent ap ON ap.account_id=a.id WHERE a.id=$1`, [accountId])).rows[0];
      if (closedEarly || socket.readyState !== 1) return;
      if (!acct || acct.status === 'banned') { socket.close(4003, 'banned'); return; }
      if (tokenTv !== undefined && Number(tokenTv) !== Number(acct.token_version)) { socket.close(4008, 'token_revoked'); return; }
      const me = (await pool.query('SELECT id, loc, is_npc FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
      if (closedEarly || socket.readyState !== 1) return;
      if (!me) { socket.close(4004, 'no_character'); return; }
      const gm = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [me.id])).rows[0];
      const cm = (await pool.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [accountId])).rows[0];
      if (closedEarly || socket.readyState !== 1) return;
      socket.off?.('close', onEarlyWsClose);
      const send = (channel: DomainValue) => (event: DomainValue) => { try { if (wsSendable(socket)) socket.send(JSON.stringify({ channel, ...event })); } catch { /* gone */ } };
      const privateSend = (kind: DomainValue, groupId: DomainValue, channel: DomainValue) => async (event: DomainValue) => {
        try {
          const row = await resolvePrivateMembership(String(accountId));
          const valid = row && row.status === 'active'
            && (tokenTv === undefined || Number(tokenTv) === Number(row.token_version))
            && row.character_id === me.id
            && (kind === 'family' ? row.gang_id === groupId : row.crew_id === groupId);
          if (!valid) { try { socket.close(4009, 'membership_changed'); } catch { /* gone */ } return; }
          if (inHole(row)) return;
          send(channel)(event);
        } catch { /* transient DB blip: drop live frame */ }
      };
      const chatSend = async (event: DomainValue) => {
        try {
          const st = await resolveLiveCharacterLoc(me.id, accountId);
          if (!st) { try { socket.close(4009, 'character_dead'); } catch { /* gone */ } return; }
          if (inHole(st)) return;
          send('chat')(event);
        } catch { /* transient DB blip: drop live frame */ }
      };
      const subs: Array<[string, (...args: DomainValue[]) => void]> = [[`me:${me.id}`, send('me')], ['streets', send('streets')],
        ['activity', send('activity')], ['chat', chatSend]]; // the public wire: town-wide action ticker + the troll box
      if (gm?.gang_id) subs.push([`gang:${gm.gang_id}`, privateSend('family', gm.gang_id, 'gang')]);
      if (cm?.crew_id) subs.push([`crew:${cm.crew_id}`, privateSend('crew', cm.crew_id, 'crew')]); // THE CREW ROOM — the small-group live feed
      for (const d of DISTRICTS) {
        subs.push([`district:${d.id}`, async (event: DomainValue) => {
          try {
            const st = await resolveLiveCharacterLoc(me.id, accountId);
            if (!st) { try { socket.close(4009, 'character_dead'); } catch { /* gone */ } return; }
            if (st.loc === d.id && !inHole(st) && !jailed(st)) send('district')(event);
          } catch { /* transient DB blip: drop live frame */ }
        }]);
      }
      for (const [ev, fn] of subs) G.bus.on(ev, fn);
      let set = wsClients.get(accountId); if (!set) wsClients.set(accountId, set = new Set()); set.add(socket);
      promotedToLive = true;
      wsCoverage.set(accountId, { accountId, characterId: me.id, loc: me.loc, gangId: gm?.gang_id || null,
        agent: !!acct.agent, npc: !!acct.npc || !!me.is_npc });
      cluster.onPresenceChanged();
      let alive = true;
      socket.on('pong', () => { alive = true; });
      const hb = setInterval(() => {
        if (tokenExpMs && Date.now() >= tokenExpMs) { try { socket.close(4001, 'token_expired'); } catch { /* gone */ } return; }
        if (!alive) { try { socket.terminate(); } catch { /* gone */ } return; }
        alive = false;
        // R4-H10-002: Periodically re-verify account status, token_version, and living character liveness (batched).
        void resolvePrivateMembership(String(accountId)).then((row) => {
          if (!wsSendable(socket)) return;
          if (!row || row.status !== 'active') { try { socket.close(4003, 'banned'); } catch { /* gone */ } return; }
          if (tokenTv !== undefined && Number(tokenTv) !== Number(row.token_version)) { try { socket.close(4008, 'token_revoked'); } catch { /* gone */ } return; }
          if (row.character_id !== me.id) { try { socket.close(4009, 'character_dead'); } catch { /* gone */ } return; }
          try { socket.ping(); } catch { /* gone */ }
        }).catch(() => {
          try { socket.ping(); } catch { /* gone */ }
        });
      }, WS_PING_MS);
      hb.unref?.();
      socket.on('close', () => {
        clearInterval(hb);
        releaseIpSlot();
        for (const [ev, fn] of subs) G.bus.off(ev, fn);
        const s = wsClients.get(accountId);
        if (s) {
          s.delete(socket);
          if (!s.size) { wsClients.delete(accountId); wsCoverage.delete(accountId); cluster.onPresenceChanged(); }
        }
      });
      socket.send(JSON.stringify({ channel: 'hello', characterId: me.id }));
    } finally {
      releaseReservation();
      if (!promotedToLive) releaseIpSlot();
    }
  });

  // ── PRESENCE — who's on the wire right now (founder: "display of all users online") ──
  let onlineCache = { at: 0, active15m: 0 };
  app.get('/v1/online', async () => {
    if (Date.now() - onlineCache.at > 15000) {
      const r = await pool.query('SELECT COUNT(DISTINCT account_id) c FROM telemetry WHERE at > $1',
        [new Date(Date.now() - 15 * 60000)]);
      onlineCache = { at: Date.now(), active15m: Number(r.rows[0].c) };
    }
    const liveOnline = cluster.onlineCount();
    return { online: liveOnline, active15m: Math.max(liveOnline, onlineCache.active15m) };
  });

  // ── THE ACTION WIRE — a public, color-coded ticker of PUBLIC-SAFE acts (founder: "activity feed
  const ACTIVITY_WIRE: DomainValue = {
    'POST /v1/crimes/:id': ['crime', (req: DomainValue) => {
      const c = CRIMES.find((x: DomainValue) => x.id === req.params?.id);
      return c ? `pulled a job — ${c.name}` : 'pulled a job';
    }],
    'POST /v1/heist': ['crime', 'pulled a score'],
    'POST /v1/travel/:district': ['move', 'is on the move'],
    'POST /v1/casino/dice': ['den', 'is rolling dice at the den'],
    'POST /v1/casino/numbers': ['den', 'played the numbers'],
    'POST /v1/casino/blackjack': ['den', 'sat down at the blackjack table'],
    'POST /v1/casino/track': ['den', 'bet the races at the track'],
    'POST /v1/casino/tournament': ['den', 'entered the poker tournament'],
    'POST /v1/races/npc': ['race', 'ran the street circuit'],
    'POST /v1/races/challenge/:ownerId': ['race', 'raced for money on the strip'],
    'POST /v1/races/pinks/:ownerId': ['race', 'raced for pink slips'],
    'POST /v1/races/gp': ['race', 'entered the Grand Prix'],
    'POST /v1/stable/circuit/:racerId': ['race', 'raced an animal on the circuit'],
    'POST /v1/boxing/exhibition': ['fights', 'put a fighter in the ring'],
    'POST /v1/boxing/fight/:opponentId': ['fights', 'staked a fighter in a bout'],
    'POST /v1/boxing/recruit': ['fights', 'signed a contender'],
    'POST /v1/duels/:targetId': ['fights', 'fought a ranked duel'],
    'POST /v1/market': ['market', 'posted a Black Market listing'],
    'POST /v1/market/order': ['market', 'posted a buy order'],
    'POST /v1/auction/:lotId/bid': ['flex', 'bid on the Auction Block'],
    'POST /v1/speakeasy/:districtId/round': ['vice', 'bought a round at a speakeasy'],
    'POST /v1/speakeasy/:districtId/bottle': ['vice', 'ordered bottle service'],
    'POST /v1/world/:npcId/raid': ['world', 'raided a cartel outfit'],
    'POST /v1/world/raids/:id/go': ['world', 'led a crew raid on a cartel'],
  };
  const capMap = (m: DomainValue, cap = 20000) => { while (m.size > cap) m.delete(m.keys().next().value); };
  const actorNames = new Map<DomainValue, DomainValue>(); // accountId -> { name, at } (60s cache — one indexed read per miss)
  const actorName = async (accountId: DomainValue) => {
    const hit = actorNames.get(accountId);
    if (hit && Date.now() - hit.at < 60000) return hit.name;
    const r = (await pool.query('SELECT name FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
    const name = r?.name || null;
    actorNames.set(accountId, { name, at: Date.now() }); capMap(actorNames);
    return name;
  };
  app.addHook('onResponse', async (req: DomainValue, reply: DomainValue) => {
    try {
      if (reply.statusCode < 200 || reply.statusCode >= 300 || !req.user?.sub
        || reply.getHeader('x-idempotent-replay')) return;
      const key = `${req.method} ${req.routeOptions?.url || ''}`;
      const hit = Object.hasOwn(ACTIVITY_WIRE, key) ? ACTIVITY_WIRE[key] : null;
      if (!hit) return;
      const who = await actorName(req.user.sub);
      const text = typeof hit[1] === 'function' ? hit[1](req) : hit[1];
      if (who) G.bus.emit('activity', { type: 'act', cat: hit[0], who, text });
    } catch { /* the wire is decorative — never fail a request for it */ }
  });

  // ── THE TROLL BOX — public city chat + a family-only room (founder request). Pure talk:
  const lastChatAt = new Map<DomainValue, DomainValue>(); // accountId -> ms (in-process flood brake)
  const chatChar = async (accountId: DomainValue) => (await pool.query(
    `SELECT c.id, c.name, c.loc, c.jail_until, c.hole_until, c.sleep_until, gm.gang_id, gm.joined_at, cm.crew_id, cm.joined_at AS crew_joined FROM characters c
       LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN crew_members cm ON cm.account_id = c.account_id
      WHERE c.account_id=$1 AND c.alive`, [accountId])).rows[0];
  // room ∈ 'city' | 'family' | 'crew' | 'district'. The channel + emit target + read floor all key off it.
  const chatChannel = (ch: DomainValue, room: DomainValue) => room === 'family' ? ch.gang_id : room === 'crew' ? `crew:${ch.crew_id}` : room === 'district' ? `district:${ch.loc}` : 'city';
  const postChat = async (req: DomainValue, room = 'city') => {
    const body = G.cleanText(req.body?.text ?? '').trim().slice(0, 240);
    if (!body) throw new G.GameError('empty', 'say something');
    const ch = await chatChar(req.user.sub);
    if (!ch) throw new G.GameError('no_character', 'no living street');
    if (inHole(ch)) throw new G.GameError('hole', "You're in the hole — no calls, no chat.");
    if (room === 'district' && jailed(ch)) throw new G.GameError('jailed', 'No shouting on the street district wire from lockup.');
    if (room === 'family' && !ch.gang_id) throw new G.GameError('no_gang', 'you need a family for the family room');
    if (room === 'crew' && !ch.crew_id) throw new G.GameError('no_crew', 'you need a crew for the crew room');
    const last = lastChatAt.get(req.user.sub) || 0;
    if (Date.now() - last < 2000) throw new G.GameError('slow_down', 'easy — one line at a time');
    const channel = chatChannel(ch, room);
    const id = crypto.randomUUID();
    const wakeSleeper = Boolean(ch.sleep_until && new Date(ch.sleep_until).getTime() > Date.now());
    if (typeof pool?.connect === 'function') {
      const lockKey = crypto.createHash('sha256').update(`omerta:chat-brake:${req.user.sub}`).digest().readInt32BE(0);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [0x43484252, lockKey]);
        const recent = (await client.query(
          "SELECT id FROM chat_messages WHERE channel=$1 AND character_id=$2 AND at > now() - interval '2 seconds' ORDER BY at DESC LIMIT 1",
          [channel, ch.id])).rows[0];
        if (recent) throw new G.GameError('slow_down', 'easy — one line at a time');
        await client.query('INSERT INTO chat_messages (id, channel, character_id, name, body) VALUES ($1,$2,$3,$4,$5)',
          [id, channel, ch.id, ch.name, body]);
        if (wakeSleeper) {
          await client.query('UPDATE characters SET sleep_until=NULL WHERE id=$1', [ch.id]);
        }
        await client.query('COMMIT');
      } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
      finally { client.release(); }
    } else {
      await pool.query('INSERT INTO chat_messages (id, channel, character_id, name, body) VALUES ($1,$2,$3,$4,$5)',
        [id, channel, ch.id, ch.name, body]);
      if (wakeSleeper) {
        await pool.query('UPDATE characters SET sleep_until=NULL WHERE id=$1', [ch.id]);
      }
    }
    lastChatAt.set(req.user.sub, Date.now()); capMap(lastChatAt);
    const ev = { type: 'chat', who: ch.name, text: body, at: Date.now() };
    if (room === 'family') G.bus.emit(`gang:${ch.gang_id}`, ev);
    else if (room === 'crew') G.bus.emit(`crew:${ch.crew_id}`, ev);
    else if (room === 'district') G.bus.emit(`district:${ch.loc}`, { ...ev, district: ch.loc });
    else G.bus.emit('chat', ev);
    return { ok: true };
  };
  const readChat = async (req: DomainValue, room = 'city') => {
    const ch = await chatChar(req.user.sub);
    if (!ch) throw new G.GameError('no_character', 'no living street');
    if (inHole(ch)) throw new G.GameError('hole', "You're in the hole — no calls, no chat.");
    if (room === 'district' && jailed(ch)) throw new G.GameError('jailed', 'No listening in on the street district wire from lockup.');
    if (room === 'family' && !ch.gang_id) return { messages: [] };
    if (room === 'crew' && !ch.crew_id) return { messages: [] };
    const channel = chatChannel(ch, room);
    const since = room === 'family' ? (ch.joined_at || new Date(0))
      : room === 'crew' ? (ch.crew_joined || new Date(0)) : new Date(0);
    const rows = (await pool.query(
      'SELECT name, body, at FROM chat_messages WHERE channel=$1 AND at >= $2 ORDER BY at DESC LIMIT 50',
      [channel, since])).rows;
    return { messages: rows.reverse().map((r: DomainValue) => ({ who: r.name, text: r.body, at: r.at })) };
  };
  app.post('/v1/chat', { preHandler: auth }, async (req: DomainValue) => postChat(req, 'city'));
  app.get('/v1/chat', { preHandler: auth }, async (req: DomainValue) => readChat(req, 'city'));
  app.post('/v1/gangs/chat', { preHandler: auth }, async (req: DomainValue) => postChat(req, 'family'));
  app.get('/v1/gangs/chat', { preHandler: auth }, async (req: DomainValue) => readChat(req, 'family'));
  app.post('/v1/crew/chat', { preHandler: auth }, async (req: DomainValue) => postChat(req, 'crew'));
  app.get('/v1/crew/chat', { preHandler: auth }, async (req: DomainValue) => readChat(req, 'crew'));
  app.post('/v1/chat/district', { preHandler: auth }, async (req: DomainValue) => postChat(req, 'district'));
  app.get('/v1/chat/district', { preHandler: auth }, async (req: DomainValue) => readChat(req, 'district'));

  // ── Cellphone, Contacts, Favors, Crew & Invites ──
  registerCrew(app, { pool, auth, closeAccountSockets });

  registerSocialHub(app, { pool, auth, cluster });
  registerAlerts(app, { pool, auth });

  registerKitchen(app, { pool, auth });

  registerDiplomacy(app, { pool, auth });
  registerSov(app, { pool, auth });
  // ── M4: Growth, Skills, Mastery, Campaigns, Dynasty, Soldiers, Secrets & Collections ──
  registerDynasty(app, { pool, auth, closeAccountSockets });
  // ── M6-B: On-Chain Economy, Bonds, Wallet, Withdrawals, NFTs, Fees, Forge, Plex, Store & Pass ──
  registerChainEconomy(app, { pool, auth });

  // ── M2: deterministic market board (§7.11) — public, server-computed ──
  app.get('/v1/market/prices', async () => Block.marketPrices(pool));

  app.get('/v1/seasons', async (req: DomainValue, reply: DomainValue) =>
    sendCachedJson(req, reply, {
      key: 'v1:seasons',
      ttlMs: publicCacheTtlMs(15_000),
      cacheControl: 'public, max-age=15, stale-while-revalidate=60',
      compute: () => Season.seasonBoard(pool),
    }));
  app.get('/v1/season/recap', { preHandler: auth }, async (req: DomainValue) => Season.seasonRecaps(pool, req.user.sub));

  app.get('/v1/city', async (req: DomainValue, reply: DomainValue) =>
    sendCachedJson(req, reply, {
      key: 'v1:city',
      ttlMs: publicCacheTtlMs(15_000),
      cacheControl: 'public, max-age=15, stale-while-revalidate=60',
      compute: async () => {
        const day = dayOf(), block = priceBlock(), hr = cityHourOf();
        return {
          day, event: cityEventOf(day), lawEvent: cityLawEventOf(day),
          clock: hr,
          forecast: cityForecast(day),
          weather: Object.fromEntries(DISTRICTS.map((d: DomainValue) => [d.id, Math.round(regionShockOf(d.id, Math.floor(block / 6)) * 1000) / 1000])),
          season: (() => { const m = seasonModOf(), p = seasonPhaseOf(), a = seasonActOf();
            return { idx: seasonIdxOf(), day: seasonDayOf() + 1, of: SEASON_LEN, daysLeft: seasonDaysLeft(),
              mod: { id: m.id, name: m.name, blurb: m.blurb },
              phase: { id: p.id, name: p.name, blurb: p.blurb, daysLeft: seasonPhaseLeft() },
              act: { id: a.id, name: a.name, blurb: a.blurb, daysLeft: seasonActLeft(),
                cartelRoutPityBonus: a.cartelRoutPityBonus, cartelRoutDropBonus: a.cartelRoutDropBonus,
                highTierExposureMult: a.highTierExposureMult, sovPointsMult: a.sovPointsMult },
              reckoning: p.id === 'reckoning' }; })(),
          crownEscalation: await cachedCrownEscalation(),
          skyline: await cachedSkyline(),
          bulletin: bulletinPublic(),
          tickerBallot: await cachedTickerBallot(),
        };
      },
    }));
  let crownEscCache: DomainRow = { at: 0, v: null };
  const cachedCrownEscalation = async () => {
    const ttl = publicCacheTtlMs(30_000);
    if (ttl === 0 || Date.now() - crownEscCache.at > ttl) {
      try { crownEscCache = { at: Date.now(), v: await Season.activeCrownEscalation(pool) }; }
      catch { crownEscCache = { at: Date.now(), v: null }; }
    }
    return crownEscCache.v;
  };
  let tickerBallotCache: DomainRow = { at: 0, v: null };
  const cachedTickerBallot = async () => {
    if (Date.now() - tickerBallotCache.at > 30000) {
      try { tickerBallotCache = { at: Date.now(), v: await Commission.tickerBallotBoard(pool) }; }
      catch { tickerBallotCache = { at: Date.now(), v: null }; }
    }
    return tickerBallotCache.v;
  };
  let skylineCache: DomainRow = { at: 0, v: [] };
  const cachedSkyline = async () => {
    if (Date.now() - skylineCache.at > 30_000)
      skylineCache = { at: Date.now(), v: await Mega.skylineOf(pool) };
    return skylineCache.v;
  };
  registerWorldOps(app, { pool, auth });
  return app;
}

if (process.argv[1] && /server\.[jt]s$/.test(process.argv[1])) {
  const app: DomainValue = await buildServer();
  await Chain.assertChainId();
  const port = Number(process.env.PORT || 8787);
  await app.listen({ port, host: '0.0.0.0' });
  console.log(`OMERTÀ backend (M1–M5) listening on :${app.server.address().port}`);

  startWorkerWatch(app.pool);

  let draining = false;
  const drain = (sig: DomainValue) => {
    if (draining) return;
    draining = true;
    const windowMs = Number(process.env.DRAIN_MS || 10_000);
    console.log(`[${sig}] draining — listener closed, in-flight requests get ${windowMs}ms to finish`);
    const hard = setTimeout(() => { console.error('[drain] window expired with requests still in flight — exiting'); process.exit(1); }, windowMs);
    hard.unref?.();
    const reap = setInterval(() => { try { app.server.closeIdleConnections?.(); } catch { /* closing */ } }, 250);
    reap.unref?.();
    app.close().then(() => process.exit(0), (e: DomainValue) => { console.error('[drain] close failed:', e.message); process.exit(1); });
  };
  process.on('SIGTERM', () => drain('SIGTERM'));
  process.on('SIGINT', () => drain('SIGINT'));
}
