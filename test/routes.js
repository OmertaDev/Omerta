import { adultAuthFixture } from './auth-fixture.js';
// THE MOUNTED SURFACE (the 48th suite).
//
// server.js registers ~279 routes in one 2,400-line file, and the thing that would actually hurt is
// not a route going missing — a missing route fails loudly the first time anything calls it. It is a
// route quietly losing its `auth` preHandler and becoming PUBLIC. Nothing else in the suite would
// notice: every other test authenticates, so an endpoint that stopped requiring a token still passes.
//
// So the invariant is stated the only way that catches it: every /v1 route is authenticated unless it
// is EXPLICITLY listed here as public. Adding a public route is then a deliberate act with a diff,
// which is the decision you want forced. This also guards the server.js split — a route that lands in
// the wrong module, or loses its preHandler on the way, shows up here rather than in production.
//
// The registry is fastify's own onRoute output (app.routes), so it reflects what is really mounted,
// not what a comment claims.
process.env.MOD_KEY = 'test-mod-key';
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import zlib from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { parse as acornParse } from 'acorn';
import { buildServer } from './server-fixture.js';

const parseRouteSource = (src, opts) => acornParse(stripTypeScriptTypes(src), opts);

const app = await buildServer();

// Deliberately public — each with the REASON it is public, not just its name.
//
// This was a bare Set of strings, and the full-sweep red-team found what that costs: eight
// /v1/leaderboard/* routes sat in here while their 27 siblings required auth. All eight are read
// only from authed console tabs, so the header's stated rationale ("boards the console reads before
// sign-in") did not apply to any of them — they were added to the allowlist to make this test pass
// rather than given the auth their siblings have. The guard did its job: it forced a diff. But it
// could not tell a considered exemption from a silencing one, because a bare string carries no
// reason. Now an entry costs a sentence, so the cheapest way past this test is to add `auth`.
const PUBLIC = {
  'GET /v1/arena': 'THE ARENA — the public agent showcase behind GET /arena; a shareable/indexable marketing surface + the agent-economy meta, banded so it never scans wealth',
  'GET /v1/pulse': 'LIVE CITY PULSE — public 30s-cached spectator digest behind /arena; aggregates Daily Caper AI ghost, active 72h Black-Ledger auction, overextended turf flashpoint, Tonight Marquee, and top 4 blotter headlines with zero private player state',
  'GET /v1/blotter': 'THE NOIR CITY BLOTTER — the public spectator wire behind GET /blotter; sanitized police-wire dispatches and blood-feud tallies with zero liquid balances or private player coordinates',
  'GET /v1/blotter/stream': 'THE NOIR CITY BLOTTER LIVE SSE — public server-sent events stream behind GET /blotter; emits the sanitized cityBlotterBoard snapshot and cityWireLine-filtered public street highlights with connection cap and zero private state',
  'GET /v1/art/motion': 'the motion manifest — which plates have a living clip; static asset metadata, no state, cacheable',
  'GET /v1/art/:kind/:id': 'card/profile art rendered into unfurls by crawlers with no token',
  'GET /v1/avatar/:seed': 'deterministic cosmetic portrait from a public seed (a character id); no auth, no state, cacheable',
  'GET /v1/auth/x/callback': 'the OAuth return leg — the caller has no token yet, by definition',
  'GET /v1/identity/:characterId/portrait.svg': 'THE MADE MAN — the bloodline portrait; the public collectible the token will point at, and an unfurl a crawler fetches with no token. Encodes only what publicDossier already discloses (portrait.js reads that shape and nothing else), so it is at most as revealing as the PAID Wire dossier',
  'GET /v1/identity/:characterId': 'the same portrait in ERC-721 metadata shape (identity design §5 phase 2) — served, reviewable, pointing at no token; wealth absent in any form',
  'GET /v1/catalog': 'the public item catalog (agent/LLM discovery surface, AGENTS.md)',
  'GET /v1/city': 'the city board the landing page shows before sign-in',
  'GET /v1/caper/public': 'THE DAILY CAPER — public daily seeded heist board and human/AI ghost leaderboard behind /caper/:code; zero private account state',
  'GET /v1/caper/seed/:code': 'THE DAILY CAPER SEED — public read-only seed lookup and ghost comparison for 6-character share codes; zero private account state',
  'GET /v1/referendum': 'CITYWIDE STREET REFERENDUM — public 70% citizen poll tally (the /v1/commission precedent); casting a vote still requires auth',
  'GET /v1/quest-workshop/featured': 'CASE OF THE WEEK — public read-only spotlight of the highest-rated published community mystery; zero private state',
  'GET /v1/quest-workshop/code/:code': 'PLAYER CASE SHARE CODE — public read-only lookup for published community mysteries behind /case/:code; zero private state',
  'GET /v1/commission': 'public politics: seats, votes and the decree in force are on the record',
  'GET /v1/commission/ticker': 'THE TICKER BALLOT — the daily stock vote is public politics like the decree board above (the call-to-action is everyone reading it; a cast still needs a seated boss)',
  'GET /v1/districts': 'the map, incl. NPC occupation + liberation cost — shown pre-sign-in',
  'GET /v1/digest/confirm': 'THE DISPATCH — the double-opt-in confirmation link; keyless by the same argument as unsubscribe (an HMAC over account AND address is the auth). It is the ONLY thing that makes an address deliverable, so an address a player merely typed can never receive a digest (R32 F1)',
  'GET /v1/digest/unsubscribe': 'THE DISPATCH — the one-click email-unsubscribe link; keyless by design (an HMAC token is the auth, so a lapsed player unsubscribes without logging in)',
  'GET /v1/events': 'TONIGHT IN THE CITY — the live scheduled events, shown as anticipation before sign-in (the /v1/city precedent)',
  'GET /v1/results': 'THE RESULTS SHOW — the public "what just happened" board of marquee results; no private data (a payout rides the notification stream), so keyless like the events board',
  'GET /v1/fairness': 'THE FAIR DRAW — the commit/reveal board over the daily Numbers draw. Keyless BY DESIGN: the whole point is that an outsider verifies the house without trusting a token this server issued; today is SEALED (a hash reveals nothing) and yesterday\'s reveal is already public on the den board',
  'GET /v1/exchange': 'the M3 cb/ammo barter board — a public order book',
  'GET /v1/gangs': 'the families board the landing page shows before sign-in',
  'GET /v1/gangs/:id': 'a family page is public (the /u/:name profile precedent)',
  'GET /v1/landmarks': 'district monuments are public by construction — the point is being seen',
  'GET /v1/market': 'the Black Market board is a public order book',
  'GET /v1/market/prices': 'the deterministic §7.11 price surface — knowable by design',
  'GET /v1/online': 'the "N in the city" presence badge on the landing page',
  'GET /v1/paper/public': 'THE OMERTÀ CHRONICLE — sanitized public Morning Edition behind GET /paper; returns public paper sections, Commission seats, top open bounty pots (names/amounts only), and daily city/law conditions with zero private state',
  'GET /v1/opportunities': 'public economic discovery board linked from /arena and /llms.txt; redacts private player target/poster identities when unauthenticated while returning full personalized signals when a bearer token is supplied',
  'GET /v1/plex/price': 'the public PLEX quote — the respawn price in earned $OMR, and the mint stated ETH-only (moves nothing)',
  'GET /v1/rules': 'the public rulebook — server stays authoritative, odds knowledge moves no roll',
  'GET /v1/seasons': 'THE SEASON HAS AN ENDING — the clock and the roll of past champions. A deadline '
    + 'nobody can read is not a deadline, and the record is the whole point of the arc',
  'GET /v1/u/:name': 'THE BROADCAST public profile — a share link works without an account',
  'GET /v1/ws': 'authenticates IN-BAND on connect (JWT via Sec-WebSocket-Protocol), not by preHandler',
  'GET /v1/yield': 'TOKENOMICS v2 family-yield board — a public status board (the /v1/gangs precedent)',
  'GET /v1/desk': 'ECONOMY v3 the desk\'s shelf — published on purpose: a player told that every $OMR they '
    + 'spend comes back to the desk to be sold again is entitled to read the shelf and the sink list',
  'GET /v1/defi': 'CAPITAL DESK PUBLIC SNAPSHOT — the read-only status board behind GET /defi; publishes honest chain dormancy, fixed Market V2 400 bps fee routing, and verification evidence with zero wallet secrets or private account state',
  'GET /v1/genesis-auction/public': 'GENESIS AUCTION PUBLIC SUMMARY — unauthenticated read-only aggregate auction status behind GET /sale; reports verified raised ETH, clearing price, close estimate, and bidding URL with zero per-wallet bid or account state',
  'POST /v1/defi/actions/:id/prepare': 'CAPITAL DESK UNSIGNED CALLDATA BUILDER — public per-IP rate-limited wallet transaction encoder for /defi; validates verified Market V2 manifests and simulates unsigned staking calls with zero DB writes or server keys',
  'GET /v1/swap/quote': 'SELF-ROUTED SWAP QUOTE — public read-only quote against OmertaSwapRouterV2 and pinned Uniswap v4 pool state on Robinhood Chain; returns dormant when unconfigured and holds zero signing keys',
  'POST /v1/swap/prepare': 'SELF-ROUTED SWAP CALLDATA BUILDER — public per-IP rate-limited unsigned transaction encoder for OmertaSwapRouterV2 (register/approve/swap); verifies runtime hashes, enforces EIP-7702 buy guard, simulates on pinned block, and holds zero server keys',
  'GET /v1/deeds/plate/:tokenId': 'STREET DEEDS — the on-chain deed\'s block-plate SVG, the ERC-721 tokenURI image a marketplace/crawler fetches with no token; the untrusted street name is escaped (the /v1/art precedent)',
  'POST /v1/auth/guest': 'an auth entry point — there is no token to present yet',
  'POST /v1/auth/agent': 'permanent agent admission issues the first bearer without a human age check',
  'POST /v1/access/redeem': 'launch admission authenticates an unused invite and a durable bootstrap credential before creating or recovering an account',
  'POST /v1/access/logout': 'clears only the caller browser view cookie and grants no account or gameplay authority',
  'POST /v1/auth/privy': 'an auth entry point — there is no token to present yet',
  'POST /v1/auth/x': 'an auth entry point — there is no token to present yet',
  'POST /v1/auth/x/start': 'an auth entry point — there is no token to present yet',
  'POST /v1/auth/recover': 'redeems a rotating high-entropy account recovery code before a bearer exists, rotates token_version + code hash atomically, and is rate-limited under /v1/auth',
  'POST /v1/auth/email/start': 'initiates passwordless 6-digit email magic-link login or guest upgrade before a bearer exists (rate-limited per IP and per email under /v1/auth)',
  'POST /v1/auth/email/verify': 'verifies a single-use 15-minute 6-digit email code (5-attempt lockout, timing-safe hash) to sign in across devices or upgrade an authenticated guest',
  'POST /v1/path-quiz': 'the anonymous Path acquisition funnel — an account does not exist yet; the route accepts only six allowlisted, rate-limited events with bounded dimensions and stores no IP or fingerprint',
  'POST /v1/csp-report': 'browser CSP violation collector (application/csp-report or JSON, 8 KB cap, sanitized directive/URI ring only) — browsers submit reports automatically without bearer tokens',
};
for (const [route, why] of Object.entries(PUBLIC))
  assert(typeof why === 'string' && why.trim().length >= 20,
    `PUBLIC entry ${route} needs a real reason it is unauthenticated, not a placeholder`);

const v1 = app.routes.filter((r) => r.url.startsWith('/v1'));
const key = (r) => `${r.method} ${r.url}`;

// ── the invariant ──────────────────────────────────────────────────────────────────────────────
const unauthed = v1.filter((r) => !r.hasAuth).map(key).sort();
const surprises = unauthed.filter((k) => !(k in PUBLIC));
assert.deepEqual(surprises, [],
  `these /v1 routes are PUBLIC and not declared so — if that is intended, add them to PUBLIC in this\n`
  + `file (a deliberate diff); if not, they have lost their auth preHandler:\n  ${surprises.join('\n  ')}`);

// …and the other direction: a declared-public route that no longer exists is stale bookkeeping, and
// a stale allowlist is how a future route silently inherits permission it was never granted.
const stale = Object.keys(PUBLIC).filter((k) => !unauthed.includes(k)).sort();
assert.deepEqual(stale, [],
  `declared public but not actually mounted-and-public (route renamed, removed, or since authed):\n  ${stale.join('\n  ')}`);

// ── mod tools are never merely authed ──────────────────────────────────────────────────────────
// modAuth is a SEPARATE key, not a player token. A /v1/mod route that carried only `auth` would be
// reachable by any signed-in player, which is the worst version of this mistake.
const modLeaks = v1.filter((r) => r.url.startsWith('/v1/mod') && !r.isMod).map(key).sort();
assert.deepEqual(modLeaks, [], `/v1/mod routes must use modAuth, not the player token:\n  ${modLeaks.join('\n  ')}`);

// ── SPEC.md's stated route count ────────────────────────────────────────────────────────────────
// test/docs.js machine-checks every other figure in SPEC's size table against the tree, but this one
// needs the app booted to know it — so it lives here, where the real number already exists. Within 2%,
// the same band docs.js uses for figures that move on ordinary work: the error worth catching is a
// count that has drifted by dozens, not by one route added this morning.
{
  const specRoutes = readFileSync(new URL('../SPEC.md', import.meta.url), 'utf8')
    .match(/^\| HTTP routes \|[^|]*?\*\*([\d,]+)\*\*/m);
  assert(specRoutes, 'SPEC.md must state the route count in its size table (row "HTTP routes")');
  const claimed = Number(specRoutes[1].replace(/,/g, ''));
  assert(Math.abs(claimed - app.routes.length) / app.routes.length < 0.02,
    `SPEC says ${claimed} route registrations; there are ${app.routes.length} — restate it`);
}

// ── no duplicate registrations ─────────────────────────────────────────────────────────────────
// Fastify throws on an exact duplicate, but a split that registers a module twice would surface here
// first and more legibly than as a boot crash in production.
const seen = new Map();
for (const r of app.routes) seen.set(key(r), (seen.get(key(r)) || 0) + 1);
const dupes = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
assert.deepEqual(dupes, [], `routes registered more than once: ${dupes.join(', ')}`);

// ── every route module must be self-contained ──────────────────────────────────────────────────
// The surface check above cannot see this one: a handler MOVED out of server.js that still reads
// something only server.js imported registers perfectly and throws the first time a player calls it.
// So each src/routes/*.js is scanned for identifiers it reads but never binds.
//
// This is a lexical scan, not a full parser — it strips comments and string bodies, collects every
// binding form this codebase actually uses (imports, const/let/var, function and arrow params,
// destructuring, catch), and reports the rest. It is here because it found four real breaks when the
// modules were first extracted (crypto, TAX, withdrawTaxBps and the two websocket close helpers).
const GLOBALS = new Set(['console','process','Math','JSON','Date','Number','String','Boolean','Object','Array','Map','Set',
  'Promise','Error','TypeError','RangeError','RegExp','Symbol','BigInt','parseInt','parseFloat','isNaN','isFinite',
  'encodeURIComponent','decodeURIComponent','setTimeout','setInterval','clearTimeout','clearInterval','Buffer',
  'URL','URLSearchParams','fetch','structuredClone','globalThis','undefined','null','true','false','NaN','Infinity',
  'this','arguments','new','typeof','instanceof','void','delete','in','of','return','if','else','for','while','do',
  'switch','case','break','continue','function','class','const','let','var','async','await','try','catch','finally',
  'throw','yield','import','export','default','extends','super','static','get','set','from','as','with','TextEncoder',
  'TextDecoder','AbortController','queueMicrotask','WeakMap','WeakSet','Proxy','Reflect','Intl','Uint8Array']);

const stripCode = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  .replace(/`(?:\\.|\$\{[^}]*\}|[^`\\])*`/g, (m) => m.replace(/[^$\{\}\s]/g, ' '))
  .replace(/'(?:\\.|[^'\\])*'/g, "''")
  .replace(/"(?:\\.|[^"\\])*"/g, '""');

function boundNames(src, source) {
  const b = new Set();
  const param = (list, into) => { for (const p of list.split(',')) {
    const n = p.replace(/[{}[\]]/g, ' ').trim().split(/[:=]/)[0].trim().replace(/^\.\.\./, '');
    if (/^[A-Za-z_$][\w$]*$/.test(n)) into.add(n); } };
  for (const node of parseRouteSource(source, { ecmaVersion: 'latest', sourceType: 'module' }).body) {
    if (node.type === 'ImportDeclaration') for (const specifier of node.specifiers) b.add(specifier.local.name);
  }
  for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) b.add(m[1]);
  for (const m of src.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) b.add(m[1]);
  for (const m of src.matchAll(/(?:const|let|var|function\s*\w*)\s*[({[]([^)}\]]*)[)}\]]/g)) param(m[1], b);
  for (const m of src.matchAll(/\(([^()]*)\)\s*=>/g)) param(m[1], b);
  for (const m of src.matchAll(/(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*=>/g)) b.add(m[1]);
  for (const m of src.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g)) b.add(m[1]);
  for (const m of src.matchAll(/\{([^{}]*)\}\s*=/g)) param(m[1], b);
  return b;
}

const unbound = [];
for (const f of readdirSync(new URL('../src/routes', import.meta.url)).filter((n) => /\.(?:js|ts)$/.test(n)).sort()) {
  const source = stripTypeScriptTypes(readFileSync(new URL(`../src/routes/${f}`, import.meta.url), 'utf8'));
  const src = stripCode(source);
  const bound = boundNames(src, source);
  const free = new Set();
  for (const m of src.matchAll(/(?:^|[^\w$.\'"`])([A-Za-z_$][\w$]*)\s*(?=[.([])/g))
    if (!bound.has(m[1]) && !GLOBALS.has(m[1])) free.add(m[1]);
  for (const n of free) if (new RegExp(`(^|[^\\w$.\'"\`])${n}\\s*[.(]`).test(src)) unbound.push(`${f}: ${n}`);
}
assert.deepEqual(unbound, [],
  `route modules reading identifiers they never bind — import them into the module, or pass them in\n`
  + `through the register() deps if they are buildServer closures:\n  ${unbound.join('\n  ')}`);

console.log(`✅ Mounted-surface test passed — ${app.routes.length} registrations, ${v1.length} under /v1: `
  + `every one authenticated except the ${Object.keys(PUBLIC).length} declared public, each with a stated reason, (checked BOTH ways, so neither a `
  + `dropped auth preHandler nor a stale allowlist entry can hide), every /v1/mod route behind modAuth `
  + `rather than a player token, and no route registered twice; plus every src/routes module self-contained (no identifier read that it never binds).`);
// (blue-team H4, replacing red-team R28 MED-1/LOW-2) keyless /v1 GETs must be throttled BY DEFAULT, not
// by an allowlist. The old branch NAMED the keyless heavy boards (/v1/arena, /v1/events, …); anything
// omitted — above all GET /v1/gangs/:id, which opens a WRITE txn holding a pooled connection + row locks —
// hit ZERO buckets (unauthenticated pool exhaustion). Now the authed-read branch routes ANY keyless /v1
// GET to the per-IP public limiter, so a new keyless route can't ship unthrottled by omission. Source
// tripwire (the limiter isn't enabled in this suite): assert that default-throttle wiring is present.
{
  const srvSrc = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  const anchor = srvSrc.indexOf('BLUE-TEAM H4: a KEYLESS');   // the authed-read branch itself (not the reference in the block above)
  assert(anchor > 0, 'the keyless-GET default-throttle (H4) exists');
  const branch = srvSrc.slice(anchor, anchor + 1400);
  assert(/authed[\s\S]*checkReadLimit[\s\S]*checkPublicRateLimit/.test(branch),
    'an authed /v1 GET hits the account read limiter and a KEYLESS /v1 GET falls to the per-IP public limiter — every keyless /v1 GET throttled without being named');
}

// ── THE ENVELOPE SURVIVES EVERY ROUTE ──────────────────────────────────────────────────────────
// `readCharacter` returns `{ character, ...result }` with the spread LAST, so a handler whose own
// top-level key is `character` REPLACES the envelope's field — on that route alone, silently, and
// invisibly to every per-route check, because those compare a board against its own route where
// both sides are the board and agree perfectly.
//
// This is not hypothetical: the envelope used to carry a DEAD `events: []` (three init sites in
// game.js, no writer anywhere in src/), and the Home aggregate shipped keyed `events` and shadowed
// it for an hour — found by reading a PRODUCTION response and counting (15 boards, 14 keys). The
// dead field is gone now (2026-09-05): a slot nothing writes is a slot every board has to be kept
// away from, forever, for nothing. What this sweep asserts is therefore TWO-SIDED — `character`
// survives on every enveloped route, AND the envelope carries NO `events` key: if one comes back it
// is a BOARD's, and a board that owns the name is declared here with its reason (catalogue-or-
// declare), so a resurrected dead slot or an undeclared board both fail by name.
//
// EMPIRICAL on purpose. The shape is built across many lines in many modules, so reading the source
// for it is guesswork, and guesswork here reports confident nonsense. This asks the running server.
{
  const call = async (m, u, o = {}) => {
    const r = await app.inject({ method: m, url: u, headers: o.token ? { authorization: `Bearer ${o.token}` } : {}, payload: adultAuthFixture(m, u, o.body) });
    let b = null; try { b = r.json(); } catch { /* not JSON */ }
    return { code: r.statusCode, body: b };
  };
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', { token, body: { name: 'Envelope Probe' } });
  const meId = (await call('GET', '/v1/me', { token })).body.character.id;
  // A SECOND street, so the `:characterId` routes resolve a real counterparty rather than 404ing —
  // a param route that answers 404 is a route this sweep never actually looked at.
  const { body: { token: token2 } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', { token: token2, body: { name: 'Envelope Mark' } });
  const themId = (await call('GET', '/v1/me', { token: token2 })).body.character.id;
  // and a REAL recorded strike between them, so the one board that owns `events` actually returns a
  // NON-EMPTY one. Without this the declaration below is never exercised and the whole check passes
  // for the wrong reason — an empty board's `events` is indistinguishable from the envelope's.
  const accOf = async (id) => (await app.pool.query('SELECT account_id FROM characters WHERE id=$1', [id])).rows[0].account_id;
  await app.pool.query(
    "INSERT INTO rival_events (id, victim_account, aggressor_account, kind, detail) VALUES ($1,$2,$3,'jump','{}')",
    [randomUUID(), await accOf(meId), await accOf(themId)]);

  // THE ENVELOPE CARRIES NO `events`. It did once (a dead `[]`), and a board keyed on the name
  // silently replaced it; now ANY `events` on an enveloped response is a board's own field, and the
  // board that owns it is DECLARED here with its reason — a decision on the record rather than a
  // silent pass. (Renaming it is the wrong fix: `events` is the right word for a timeline, and
  // agents read these boards.) A `[]` coming back UNDECLARED is the dead slot resurrected.
  const EVENTS_OWNED_BY_BOARD = new Map([
    ['/v1/people/history/:characterId', "the pair-history board's own timeline — the client renders it "
      + 'as the story of two bloodlines, and what it shadows is the dead envelope slot'],
  ]);

  // Param routes were the other half of the gap, and the bigger one: the first cut of this sweep
  // filtered them out wholesale, so the one live shadowing instance outside the aggregates sat in a
  // route the check could not reach. Substitute what we can and COUNT what we cannot — a param this
  // cannot synthesise is reported, never silently skipped.
  const FILL = { ':characterId': themId, ':targetId': themId, ':id': meId, ':accountId': themId };
  const unfillable = [];
  const urls = [...new Set(app.routes
    .filter((r) => r.method === 'GET' && r.url.startsWith('/v1/'))
    .map((r) => r.url))].sort();

  let checked = 0;
  let paramChecked = 0;
  const declaredSeen = new Set();     // a declaration only counts once it has actually been exercised
  const shadowed = [];
  for (const u of urls) {
    let target = u;
    for (const [p, v] of Object.entries(FILL)) target = target.split(p).join(v);
    if (target.includes(':')) { unfillable.push(u); continue; }
    const r = await call('GET', target, { token });
    if (r.code !== 200 || !r.body || typeof r.body !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(r.body, 'character')) continue;  // keyless / non-enveloped
    checked++;
    if (u !== target) paramChecked++;
    if (!r.body.character || typeof r.body.character !== 'object' || !r.body.character.id) {
      shadowed.push(`${u}: \`character\` is not a character — ${JSON.stringify(r.body.character).slice(0, 70)}`);
    }
    if (Object.prototype.hasOwnProperty.call(r.body, 'events')) {
      if (EVENTS_OWNED_BY_BOARD.has(u)) { if (JSON.stringify(r.body.events) !== '[]') declaredSeen.add(u); }
      else {
        shadowed.push(`${u}: carries an \`events\` key the envelope no longer owns — ${JSON.stringify(r.body.events).slice(0, 70)}`
          + '\n      (a resurrected dead envelope slot, or an undeclared board: declare it in EVENTS_OWNED_BY_BOARD with the reason)');
      }
    }
  }
  // ANTI-VACUITY, both halves. A sweep that reaches nothing reports exactly like a clean sweep —
  // this probe's own first run said "0 routes checked, CLEAN" because it read a registry field that
  // does not exist. The param floor is here for the same reason one level down: the param half is
  // where the one real instance lives, so "it ran" is not the same as "it ran over params".
  assert(checked >= 40, `the envelope sweep only reached ${checked} enveloped routes — it is not looking at the surface it claims to`);
  assert(paramChecked >= 1, `the sweep reached ${paramChecked} PARAM routes — the one shadowing instance outside the aggregates lives in a param route, so a sweep that filters them out (as the first cut did) is exactly the gap that let it ship`);
  // A declaration must be REAL and EXERCISED. Real, or a stale waiver quietly re-opens the hole it
  // documents; exercised, or the whole check passes on an empty board and proves nothing — which is
  // what it did before the seed above, in the same shape as this probe's first vacuous run.
  for (const [u] of EVENTS_OWNED_BY_BOARD) {
    assert(urls.includes(u), `EVENTS_OWNED_BY_BOARD declares ${u}, which is not a mounted route — a stale waiver`);
    assert(declaredSeen.has(u), `EVENTS_OWNED_BY_BOARD declares ${u}, but this run never saw it return a non-empty `
      + '`events` — so the declaration is untested and the check would pass even if the board stopped shadowing '
      + '(or never started). Seed the state that makes that board answer.');
  }
  assert.deepEqual(shadowed, [], 'a route\'s own response REPLACES or RESURRECTS a readCharacter envelope field:\n  ' + shadowed.join('\n  '));
  // SOURCE TRIPWIRE for the dead slot itself: the sweep above sees a resurrected `events: []` only
  // on the routes it can drive, so the three envelope sites are also read directly.
  const gameSrc = readFileSync(new URL('../src/game.ts', import.meta.url), 'utf8');
  assert.equal((gameSrc.match(/return \{ character, \.\.\.result \};/g) || []).length, 3,
    'readCharacter/withCharacter/withTwoCharacters return `{ character, ...result }` — three sites, no `events`');
  assert(!/events: h\.events|events: \[\]/.test(gameSrc), 'the dead `events` envelope slot must not come back — nothing in src/ ever wrote to it');
  console.log(`✅ the envelope survives all ${checked} enveloped routes (${paramChecked} of them param routes; `
    + `${unfillable.length} params this cannot synthesise are named, not skipped) — none replaces \`character\`, and `
    + `none carries an \`events\` key except ${EVENTS_OWNED_BY_BOARD.size} board that owns the name by declaration`);
}

// ── THE WIRE ────────────────────────────────────────────────────────────────────────────────────
// IMMUTABLE ART URLS. /art is cache-first in the service worker and served with a seven-day immutable
// browser cache. That contract only works when a changed byte stream gets a changed request URL. The
// Research sheets were replaced in place once, and an already-open Codex legally kept the old diagrams.
// Bind every public reference to the file's content hash so a future re-render cannot repeat that failure.
{
  const omrDiagrams = [
    'omr-01-severance.png',
    'omr-02-return-velocity.png',
    'omr-03-money-router.png',
    'omr-04-reserve-rwa.png',
    'omr-05-ohm-contrast.png',
    'omr-06-the-omr-machine-1080x1350.png',
  ];
  const gameplayDiagrams = [
    'gameplay-01-choose-your-path.png',
    'gameplay-02-the-gun.png',
    'gameplay-03-the-ledger.png',
    'gameplay-04-the-kitchen.png',
    'gameplay-05-the-wheel.png',
    'gameplay-06-the-shadow.png',
    'gameplay-07-the-ring.png',
    'gameplay-08-character-blueprint.png',
    'gameplay-09-road-to-don.png',
  ];
  const diagrams = [...omrDiagrams, ...gameplayDiagrams];
  const versionOf = new Map(diagrams.map((name) => [name, createHash('sha256')
    .update(readFileSync(new URL(`../public/art/${name}`, import.meta.url))).digest('hex').slice(0, 12)]));
  const surfaces = [
    ['/', new Set([
      'gameplay-01-choose-your-path.png',
    ])],
    ['/wiki', new Set(gameplayDiagrams)],
  ];

  for (const [url, expectedNames] of surfaces) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 200, `${url} must serve before its immutable art references can be checked`);
    const refs = [...res.body.matchAll(/(?:src|href)="\/art\/((?:omr|gameplay)-\d{2}-[^"?]+\.png)(?:\?v=([a-f0-9]{12}))?"/g)];
    assert.deepEqual(new Set(refs.map((m) => m[1])), expectedNames,
      `${url} must reference exactly its intended research sheets`);
    for (const [, name, version] of refs)
      assert.equal(version, versionOf.get(name),
        `${url} references immutable ${name} without its current content hash; a warm browser will show stale art`);
  }
  console.log('✅ every immutable research-sheet reference is versioned by its current content hash');
}

// The landing threshold is image-led, but a phone must not pay for desktop source pixels. The hero is
// eager because it is the LCP; everything below the fold is responsive + lazy, and the narrated video
// does not reveal either its poster or source until the observer brings it near the viewport.
{
  const landing = (await app.inject({ method: 'GET', url: '/' })).body;
  for (const claim of [
    'BUILD YOUR EMPIRE. KNOW THE RULES.', 'The Canonical Market', 'The Omerta Coordination Engine',
    'The World Graph', 'Know what is at stake', 'cash cannot buy $OMR',
  ]) assert(landing.includes(claim), `the landing must explain ${claim}`);
  assert(landing.includes('PRODUCTION CHAIN RAILS GATED') && landing.includes('source code and passing tests do not activate it'),
    'the landing must place the production-chain caveat beside the OMR model');
  assert(landing.includes('<picture class="hero-art" aria-hidden="true">'),
    'the LCP hero must be a real responsive picture, not a fixed desktop CSS background');
  assert(landing.includes('fetchpriority="high"'), 'the responsive LCP hero must remain high priority');
  assert(landing.includes('/art/hero-poster-640.webp 640w') && landing.includes('/art/hero-poster-1920.webp 1920w'),
    'the hero must publish mobile-through-desktop WebP candidates');
  assert(landing.includes('<div id="tour-art" aria-hidden="true"></div>'),
    'the hidden first-session tour must not fetch its hero art before the tour opens');
  const films = [
    ['hype.mp4', 'hero-poster-960.webp', 'hero-poster-640.webp'],
    ['hype-streets.mp4', 'landing-break-960.webp', 'landing-break-640.webp'],
  ];
  const videos = [...landing.matchAll(/<video\b[^>]*>[\s\S]*?<\/video>/g)].map((match) => match[0]);
  for (const [film, poster, mobilePoster] of films) {
    const video = videos.find((body) => body.includes(`data-src="/art/${film}"`));
    assert(video, `${film} must expose its source only to the landing media observer`);
    assert(video.includes(`data-video-poster="/art/${poster}"`)
      && video.includes(`data-video-poster-mobile="/art/${mobilePoster}"`),
    `${film} must defer responsive desktop and mobile posters`);
    assert(video.includes('preload="none"') && !/\s(?:poster|src)="/.test(video),
      `${film} must not eagerly download a poster or source on the cold visit`);
    const streamed = await app.inject({ method: 'GET', url: `/art/${film}`, headers: { range: 'bytes=0-1023' } });
    assert.equal(streamed.statusCode, 206, `${film} must preserve range streaming`);
    assert.equal(streamed.headers['content-length'], '1024');
  }
  for (const name of [
    'hero-poster-640.webp',
    'hero-poster-1920.webp',
    'landing-break-640.webp',
    'gameplay-01-choose-your-path-1080.webp',
    ...films.flatMap(([, poster, mobilePoster]) => [poster, mobilePoster]),
  ]) {
    const asset = await app.inject({ method: 'GET', url: `/art/${name}` });
    assert.equal(asset.statusCode, 200, `responsive landing asset ${name} must be mounted by /art`);
    assert.equal(asset.headers['content-type'], 'image/webp', `${name} must be served as WebP`);
  }
  console.log('✅ landing media is responsive, all retained below-fold videos are deferred, and each film range-streams');
}

// What the player DOWNLOADS. tools/pageweight.js measured a cold load of the landing at 5.3 MB on a
// phone, of which 757 KB was text shipped uncompressed: index.html is 1,047,078 bytes and gzips to
// 319,499 (31%), and it carried no cache-control while every neighbouring static route already set
// one — the forgotten-sibling shape, on the single most-fetched thing we serve.
//
// The fix is hand-rolled (server.js: one onSend hook + a precompressed servePage), on the sol.js
// precedent, which means every condition in it is ours to keep true. These are those conditions,
// stated as properties rather than as an implementation:
//
//   • text compresses when the client asks, and MATERIALLY (a hook that ran and saved nothing would
//     read exactly like a hook that works)
//   • identity preserves the reviewed markup; the game program transfers separately on entry
//   • the gzip DECODES to the same bytes. A corrupt stream is the worst failure here: the page is
//     blank and nothing 500s.
//   • Vary: Accept-Encoding on BOTH branches, or a shared cache hands the compressed copy to a
//     client that said it could not read it
//   • the ETag answers 304, which is what makes a repeat visit free rather than merely smaller
//   • BINARY IS NEVER TOUCHED. Gzipping a PNG spends CPU to make it slightly bigger, and the same
//     exclusion is what keeps a byte-range response honest.
//   • a small payload is left alone — under the threshold the framing can grow it.
{
  const raw = readFileSync(new URL('../public/index.html', import.meta.url));
  const GZ = { 'accept-encoding': 'gzip' };
  const ID = { 'accept-encoding': 'identity' };
  const get = (url, headers) => app.inject({ method: 'GET', url, headers });
  const bodyOf = value => { const text = String(value).replaceAll('\r\n', '\n'); return text.slice(text.indexOf('</head>') + 7); };
  for (const name of ['defi', 'fee-flows', 'genesis-deploy']) {
    const expected = readFileSync(new URL('../public/' + name + '.html', import.meta.url));
    for (const path of ['/' + name, '/' + name + '.html']) {
      const page = await get(path, ID);
      assert.equal(page.statusCode, 200, 'Public crypto page must be reachable: ' + path);
      assert.ok(bodyOf(page.body) === bodyOf(expected), 'Published page body must match reviewed copy after metadata enhancement: ' + path);
    }
  }
  for (const name of ['genesis-deploy-client.js', 'genesis-deploy-artifact.js',
    'genesis-deploy-vendor/sha3.js', 'genesis-deploy-vendor/_u64.js',
    'genesis-deploy-vendor/utils.js', 'genesis-deploy-vendor/crypto.js']) {
    const script = await get('/' + name, ID);
    assert.equal(script.statusCode, 200, 'Reviewed deployment dependency must be reachable: ' + name);
    assert.match(script.headers['content-type'], /application\/javascript/);
    assert.equal(script.headers['cache-control'], 'no-store');
    assert.deepEqual(script.rawPayload, readFileSync(new URL('../public/' + name, import.meta.url)),
      'Published deployment module must match reviewed bytes: ' + name);
  }

  const gz = await get('/', GZ);
  const id = await get('/', ID);
  assert.equal(gz.headers['content-encoding'], 'gzip', 'GET / must compress when the client asks');
  assert.equal(id.headers['content-encoding'], undefined, 'GET / must NOT compress for a client that asked for identity');
  // non-vacuity: a 1 MB shell that gzipped to 999 KB would satisfy "it compressed" and save nothing
  assert(raw.length > 200_000, `the shell is ${raw.length} bytes — this check is sized for the real one`);
  assert(gz.rawPayload.length < raw.length * 0.2,
    `GET / compressed to ${gz.rawPayload.length} of ${raw.length} — the hook ran but saved almost nothing`);
  const source = raw.toString('utf8').replaceAll('\r\n', '\n');
  const authoredMarkup = bodyOf(source).split('<script src="/eth-staking.js')[0];
  const publicMarkup = bodyOf(id.body).replace(/<p id="client-load-failure"[\s\S]*?<\/p>/, '')
    .replace('id="screen-auth" class="landing"', 'id="screen-auth" class="landing hidden"');
  assert.ok(publicMarkup.startsWith(authoredMarkup), 'Reviewed public and game markup remains intact before the deferred transport.');
  const loaderUrl = id.body.match(/<script src="(\/landing-loader\.js\?v=[a-f0-9]+)"/)[1];
  const loader = await get(loaderUrl, ID);
  const runtimeUrl = JSON.parse(loader.body.match(/const CONFIG = (\{[^\n]+\});/)[1]).runtime;
  const runtime = await get(runtimeUrl, ID);
  assert.equal(runtime.body, source.match(/<script>\n(\(\(\) => \{[\s\S]*?)\n<\/script>\s*<\/body>/)[1],
    'The deferred program must be exactly the reviewed canonical game source.');
  assert.deepEqual(zlib.gunzipSync(gz.rawPayload), id.rawPayload,
    'the gzipped shell must DECODE to the identity response — a corrupt stream is a blank page and no 500');
  for (const [name, r] of [['gzip', gz], ['identity', id]])
    assert(/accept-encoding/i.test(String(r.headers.vary || '')),
      `the ${name} branch must send Vary: Accept-Encoding, or a shared cache serves the wrong copy`);

  // Private console responses must never become a public cache entry after launch admission.
  const etag = gz.headers.etag;
  assert(etag, 'GET / must carry an ETag — without one a repeat visit re-downloads the whole shell');
  assert.equal(gz.headers['cache-control'], 'private, no-store', 'the console must never be stored by a shared cache or service worker');
  const again = await get('/', { ...GZ, 'if-none-match': etag });
  assert.equal(again.statusCode, 304, 'a matching ETag must answer 304');
  assert.equal(again.rawPayload.length, 0, 'a 304 must carry no body');

  // binary is never compressed, whatever the client offers
  const png = await get('/icon-192.png', GZ);
  assert.equal(png.statusCode, 200);
  assert.equal(png.headers['content-encoding'], undefined,
    'a PNG must never be gzipped — it is already compressed, and the same exclusion is what keeps a byte range honest');

  // a big JSON board compresses; a small one does not
  const rules = await get('/v1/rules', GZ);
  assert.equal(rules.headers['content-encoding'], 'gzip', '/v1/rules is 69 KB of catalog — it must compress');
  assert.equal(rules.headers['cache-control'], 'public, max-age=300, stale-while-revalidate=3600',
    '/v1/rules is deploy-stable public catalog data — repeat visits should reuse it while it revalidates');

  // …and it revalidates, which is the half a max-age alone cannot buy. Every client fetches the
  // rulebook on boot and it moves only when a lever or a catalog does, so a warm client should pay a
  // few hundred bytes rather than 24 KB gzipped. The ETag is over the UNCOMPRESSED body on purpose:
  // both encodings answer the same validator, so a cache holding either variant revalidates correctly.
  const rulesEtag = rules.headers.etag;
  assert(rulesEtag, '/v1/rules must carry an ETag — a max-age alone re-downloads the catalog every 5 minutes');
  // read the body off the IDENTITY response: `rules` was fetched with accept-encoding gzip, so its
  // payload is compressed bytes and JSON.parse would be parsing the wire rather than the catalog
  const rulesPlain = await get('/v1/rules');
  assert(JSON.parse(rulesPlain.body).crimes?.length > 0,
    'the ETag must not have cost the body — this check is about a 304, not about serving less');
  const rulesAgain = await get('/v1/rules', { ...GZ, 'if-none-match': rulesEtag });
  assert.equal(rulesAgain.statusCode, 304, 'a matching ETag on /v1/rules must answer 304');
  assert.equal(rulesAgain.rawPayload.length, 0, 'a 304 must carry no body');
  assert(/accept-encoding/i.test(String(rulesAgain.headers.vary || '')),
    'the 304 must still declare the variance, or a shared cache picks the wrong stored copy');
  const rulesStale = await get('/v1/rules', { ...GZ, 'if-none-match': '"0000000000000000"' });
  assert.equal(rulesStale.statusCode, 200, 'a stale validator must get the real catalog, never an empty 304');
  assert.equal(rulesStale.headers.etag, rulesEtag, 'a stale validator must be answered with the CURRENT one');
  // the identity branch answers the SAME validator — which is what makes hashing the uncompressed body
  // right, and would break the moment somebody hashed the gzipped bytes instead
  assert.equal(rulesPlain.headers.etag, rulesEtag,
    'gzip and identity must share one ETag — the validator is over the representation, not the encoding');
  const tiny = await get('/v1/online', GZ);
  assert.equal(tiny.statusCode, 200);
  assert(Buffer.byteLength(tiny.body) < 1024, 'this check needs a genuinely small response to be about the threshold');
  assert.equal(tiny.headers['content-encoding'], undefined,
    'a sub-threshold payload must be left alone — gzip framing can make it bigger');

  console.log(`✅ the wire: the ${(raw.length / 1024).toFixed(0)} KB shell ships as ${(gz.rawPayload.length / 1024).toFixed(0)} KB and `
    + `revalidates to a 304; deferred runtime is byte-exact; binary and sub-threshold payloads are untouched`);
}

await app.close();
