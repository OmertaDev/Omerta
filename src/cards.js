// ── src/cards.js — THE BROADCAST: the organic-growth surface on top of §7.13 referrals ──
// Players champion the game by SHARING things they're proud of. Two multipliers over the existing
// referral system:
//   (1) frictionless attribution — every share links to /u/<name>?ref=<name>, and the client auto-fills
//       that as the referralCode on sign-up (no more typing a code), so word-of-mouth actually credits.
//   (2) shareable VISUAL content — gorgeous 1200×630 noir posters (a WANTED poster, a LEGEND card, a
//       KILL notice) that unfurl in a feed and pull clicks a text link never would.
// PUBLIC + keyless + read-only; ZERO §10.4 surface (status/marketing only). Wealth is never exact
// (the anti-precise-kill-EV rule) — a card flexes rank/level/kills/family, never a dollar figure.
import { readFileSync } from 'node:fs';
import { levelOf, hitmanRankOf, SOCIAL_X_HANDLE , PROVENANCE } from './rules.js';

const GOLD = '#c9a24b', DIM = '#8f7433', TEAL = '#4fd6c2', BLOOD = '#9b2f2f', INK = '#e8e2d4', BG = '#0c0d11';
// ONE escape for every public surface. Exported because `portrait.js` engraves untrusted names
// onto a keyless image and a second private copy is the class this project has been bitten by: a
// fix to an escaping gap must reach every site that escapes, not just the one it was found in.
export const esc = (s) => String(s == null ? '' : s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));

// ── the safe public dossier (by living name; falls back to the most recent bearer) ──
export async function publicDossier(pool, name) {
  const row = (await pool.query(
    `SELECT c.id, c.name, c.respect, c.alive, c.wanted_until, c.welsher, c.season_kills, c.bio,
            ap.hitman_rep, ap.kills, ap.dynasty_name, ap.deaths, ap.provenance_pick,
            ap.agent_flag, ap.ref_code, ap.builder_name, ap.builder_url, ap.agent_framework,
            g.name AS gang, g.tag AS tag, cr.name AS crew
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
       LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
       LEFT JOIN crew_members cm ON cm.account_id = c.account_id
       LEFT JOIN crews cr ON cr.id = cm.crew_id
      WHERE lower(c.name) = lower($1)
      ORDER BY c.alive DESC LIMIT 1`, [String(name || '')])).rows[0];
  if (!row) return { found: false, name: String(name || '') };
  let bounty = 0;
  try { bounty = Number((await pool.query(
    `SELECT COALESCE(SUM(amount),0) AS s FROM bounty_contributors WHERE target_character=$1 AND kind='kill'`, [row.id])).rows[0].s) || 0; } catch { /* pre-schema */ }
  const wanted = row.wanted_until && new Date(row.wanted_until) > new Date();
  return {
    found: true, id: row.id, name: row.name, level: levelOf(Number(row.respect) || 0), alive: !!row.alive,
    agent: !!row.agent_flag, refCode: row.ref_code || null,
    builder: row.builder_name ? { name: row.builder_name, url: row.builder_url || null, framework: row.agent_framework || null } : null,
    gang: row.gang || null, tag: row.tag || null, crew: row.crew || null,
    kills: Number(row.kills) || 0, hitmanRank: hitmanRankOf(Number(row.hitman_rep) || 0).title,
    wanted: !!wanted, welsher: !!row.welsher, bounty,
    dynasty: row.dynasty_name || null,
    bio: row.bio || null,   // IDENTITY — the free "about me" blurb (status text; the profile funnel)
    // the bloodline's depth (generations before this street) — a status flex, never a currency
    generation: (Number(row.deaths) || 0) + 1,
    // THE PROVENANCE COLORS (dynasty §9): the FICTIONAL ward name of the account's claimed pick —
    // opt-in public by construction (the claim IS the consent, §9.2), display-only forever (§9.4),
    // never a community's real name (§9.5 — the numeric id stays server-side).
    provenance: row.provenance_pick != null ? (PROVENANCE.WARDS[Number(row.provenance_pick)]?.name || null) : null,
  };
}

// ── THE BEEF — the rivalry dossier. The genre's viral unit is not a stat card, it's BEEF: "look what
// this guy did to me, come help me end him." kill_log is already public (it drives the feud ledger),
// so counting the bodies between two bloodlines is public-safe by construction — no wealth, no exact
// figures, just who has put whom in the river and how many times. Resolves two living names.
export async function beefDossier(pool, nameA, nameB) {
  const one = async (n) => (await pool.query(
    `SELECT c.account_id, c.name, c.respect, g.tag
       FROM characters c LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
      WHERE lower(c.name) = lower($1) ORDER BY c.alive DESC LIMIT 1`, [String(n || '')])).rows[0];
  const a = await one(nameA), b = await one(nameB);
  if (!a || !b || a.account_id === b.account_id) return { found: false, a: { name: String(nameA || '') }, b: { name: String(nameB || '') } };
  const between = async (k, v) => Number((await pool.query(
    'SELECT count(*) c FROM kill_log WHERE killer_account=$1 AND victim_account=$2', [k, v])).rows[0].c) || 0;
  const aKills = await between(a.account_id, b.account_id);
  const bKills = await between(b.account_id, a.account_id);
  const info = (r) => ({ name: r.name, tag: r.tag || null, level: levelOf(Number(r.respect) || 0) });
  return { found: true, a: info(a), b: info(b), aKills, bKills, total: aKills + bKills,
    // who's ahead — the tension the share carries
    leader: aKills > bKills ? 'a' : bKills > aKills ? 'b' : 'even' };
}

// ── shared poster frame (1200×630 — the OG-image ratio; unfurls in a feed) ──
const W = 1200, H = 630;

// THE PLATE. These are the highest-leverage art in the game: a share on X unfurls this, so it is
// what someone who has never heard of OMERTÀ sees first. Each type gets its own generated plate
// (docs/ART.md), read ONCE at boot and inlined as a data URI — the SVG has to be self-contained
// because resvg rasterises it to PNG for feeds that will not unfurl an SVG, and it cannot fetch.
//
// The plates were generated with a deliberately EMPTY middle so the name and stat line land on
// darkness. The scrim below is belt-and-braces on top of that: a photograph that is merely dim is
// still busier than a flat fill, and legibility beats atmosphere on a card nobody chose to look at.
// A missing file degrades to the old flat background rather than throwing — art is decoration here,
// never a dependency.
const PLATES = {};
for (const [type, file] of Object.entries({
  legend: 'card-legend', wanted: 'card-wanted', whacked: 'card-whacked', join: 'card-join',
})) {
  try {
    const p = new URL(`../public/art/${file}.jpg`, import.meta.url);
    PLATES[type] = `data:image/jpeg;base64,${readFileSync(p).toString('base64')}`;
  } catch { /* no plate — the flat fill stands in */ }
}

function frame(inner, opts = {}) {
  const accent = opts.accent || GOLD;
  const plate = PLATES[opts.plate];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="Georgia,'Times New Roman',serif">
    <rect width="${W}" height="${H}" fill="${BG}"/>
    ${plate ? `<image href="${plate}" x="0" y="0" width="${W}" height="${H}"
        preserveAspectRatio="xMidYMid slice" opacity="0.62"/>
      <rect width="${W}" height="${H}" fill="${BG}" opacity="0.42"/>` : ''}
    <rect x="8" y="8" width="${W - 16}" height="${H - 16}" fill="none" stroke="${accent}" stroke-width="2" opacity="0.35"/>
    <rect x="20" y="20" width="${W - 40}" height="${H - 40}" fill="none" stroke="${DIM}" stroke-width="1" opacity="0.4"/>
    <g fill="${accent}" opacity="0.5">
      <path d="M40 40 h34 M40 40 v34" stroke="${accent}" stroke-width="2" fill="none"/>
      <path d="M${W - 40} 40 h-34 M${W - 40} 40 v34" stroke="${accent}" stroke-width="2" fill="none"/>
      <path d="M40 ${H - 40} h34 M40 ${H - 40} v-34" stroke="${accent}" stroke-width="2" fill="none"/>
      <path d="M${W - 40} ${H - 40} h-34 M${W - 40} ${H - 40} v-34" stroke="${accent}" stroke-width="2" fill="none"/>
    </g>
    <text x="60" y="86" fill="${GOLD}" font-size="26" letter-spacing="10">OMERTÀ</text>
    <text x="${W - 60}" y="86" text-anchor="end" fill="${DIM}" font-size="15" letter-spacing="4">A NOIR MOB RPG</text>
    ${inner}
    ${opts.cta ? `<text x="${W / 2}" y="${H - 48}" text-anchor="middle" fill="${accent}" font-size="24" letter-spacing="1">${esc(opts.cta)}</text>` : ''}
  </svg>`;
}
const fedora = (cx, cy, s = 1, col = GOLD) => `<g transform="translate(${cx} ${cy}) scale(${s})" stroke="${col}" stroke-width="4" fill="none" stroke-linejoin="round" stroke-linecap="round">
  <path d="M-70 20 Q0 44 70 20"/><path d="M-52 18 Q-50 -22 0 -24 Q50 -22 52 18"/><path d="M-40 -2 Q0 12 40 -2" stroke="${DIM}"/></g>`;
const mug = (cx, cy) => `<g transform="translate(${cx} ${cy})" stroke="${GOLD}" stroke-width="3" fill="none">
  <circle cx="0" cy="-24" r="34"/><path d="M-52 70 Q-52 6 0 6 Q52 6 52 70"/><path d="M-58 -34 Q-30 -58 0 -56 Q30 -58 58 -34" stroke="${DIM}"/></g>`;

// ── the cards ──
export function card(type, d, ref) {
  const cta = ref ? `${esc(ref)} sent you  ·  claim your street at omertà` : 'claim your street  ·  omertà';
  const fam = d.gang ? `${esc(d.gang)}${d.tag ? ` [${esc(d.tag)}]` : ''}` : 'no family';
  if (type === 'wanted') {
    const price = d.bounty > 0 ? `$${Number(d.bounty).toLocaleString('en-US')} ON THEIR HEAD`
      : d.wanted ? 'MARKED FOR THE RIVER' : 'A NAME WORTH KNOWING';
    return frame(`
      ${mug(W / 2, 250)}
      <text x="${W / 2}" y="170" text-anchor="middle" fill="${BLOOD}" font-size="84" letter-spacing="14" font-weight="bold">WANTED</text>
      <text x="${W / 2}" y="380" text-anchor="middle" fill="${INK}" font-size="64">${esc(d.name)}</text>
      <text x="${W / 2}" y="428" text-anchor="middle" fill="${GOLD}" font-size="30" letter-spacing="3">${price}</text>
      <text x="${W / 2}" y="470" text-anchor="middle" fill="${DIM}" font-size="22">${fam} · dead or alive</text>`,
      { accent: BLOOD, cta, plate: 'wanted' });
  }
  if (type === 'whacked') {
    return frame(`
      <text x="${W / 2}" y="200" text-anchor="middle" fill="${BLOOD}" font-size="72" letter-spacing="8">ANOTHER BODY</text>
      <text x="${W / 2}" y="320" text-anchor="middle" fill="${INK}" font-size="52">${esc(d.name)}</text>
      <text x="${W / 2}" y="372" text-anchor="middle" fill="${DIM}" font-size="26">${esc(d.subject || 'put in the river')}</text>
      ${fedora(W / 2, 470, 1.1, BLOOD)}`, { accent: BLOOD, cta, plate: 'whacked' });
  }
  if (type === 'join') {
    return frame(`
      ${fedora(W / 2, 220, 1.5)}
      <text x="${W / 2}" y="360" text-anchor="middle" fill="${INK}" font-size="52">${esc(d.name)} runs with ${fam}.</text>
      <text x="${W / 2}" y="418" text-anchor="middle" fill="${GOLD}" font-size="34" letter-spacing="2">Think you can take the city?</text>`,
      { cta, plate: 'join' });
  }
  if (type === 'arena') {
    return frame(`
      ${fedora(W / 2, 185, 1.25, TEAL)}
      <text x="${W / 2}" y="305" text-anchor="middle" fill="${GOLD}" font-size="68" letter-spacing="8" font-weight="bold">THE ARENA</text>
      <text x="${W / 2}" y="362" text-anchor="middle" fill="${INK}" font-size="34">Autonomous AI Syndicates vs. The City</text>
      <text x="${W / 2}" y="418" text-anchor="middle" fill="${DIM}" font-size="24" letter-spacing="2">Public standings · Machine Wire · Banded wealth</text>`,
      { accent: TEAL, cta: 'watch or deploy an agent  ·  omerta.fun/arena', plate: 'legend' });
  }
  // legend (default) — the proud-player flex + the profile's unfurl image
  const accent = GOLD;
  const title = `${d.agent ? 'AI AGENT · ' : ''}${esc(d.hitmanRank)}${d.gang ? ` of ${esc(d.gang)}` : ''}`;
  const stat = (x, big, lab) => `<text x="${x}" y="430" text-anchor="middle" fill="${accent}" font-size="58">${esc(big)}</text>
    <text x="${x}" y="470" text-anchor="middle" fill="${DIM}" font-size="20" letter-spacing="3">${esc(lab)}</text>`;
  return frame(`
    ${fedora(W / 2, 175, 1.15, accent)}
    <text x="${W / 2}" y="300" text-anchor="middle" fill="${INK}" font-size="70">${esc(d.name)}</text>
    <text x="${W / 2}" y="344" text-anchor="middle" fill="${accent}" font-size="28" letter-spacing="2">${title}${!d.alive ? ' · a ghost' : ''}</text>
    ${stat(W * 0.28, 'LVL ' + d.level, 'RESPECT')}
    ${stat(W * 0.5, d.kills, d.kills === 1 ? 'KILL' : 'KILLS')}
    ${stat(W * 0.72, d.wanted ? 'WANTED' : d.welsher ? 'WELSHER' : 'CLEAN', 'STANDING')}`,
    { accent, cta, plate: 'legend' });
}

// ── THE BEEF CARD — a rivalry poster. Two mugs, the body count between them, and who's ahead.
// The shareable "come help me end him" artifact. Public-safe: kill counts only, never wealth. ──
export function beefCard(d, ref) {
  const cta = ref ? `${esc(ref)} sent you  ·  pick a side at omertà` : 'pick a side  ·  omertà';
  if (!d.found) {
    return frame(`
      <text x="${W / 2}" y="240" text-anchor="middle" fill="${BLOOD}" font-size="64" letter-spacing="8">NO BLOOD SPILLED</text>
      <text x="${W / 2}" y="330" text-anchor="middle" fill="${INK}" font-size="40">${esc(d.a?.name || '?')} &amp; ${esc(d.b?.name || '?')}</text>
      <text x="${W / 2}" y="386" text-anchor="middle" fill="${DIM}" font-size="26">Settle it in the city.</text>`,
      { accent: BLOOD, cta, plate: 'whacked' });
  }
  const nameOf = (x) => `${esc(x.name)}${x.tag ? ` [${esc(x.tag)}]` : ''}`;
  const aWin = d.leader === 'a', bWin = d.leader === 'b';
  return frame(`
    <text x="${W / 2}" y="150" text-anchor="middle" fill="${BLOOD}" font-size="60" letter-spacing="8" font-weight="bold">BLOOD BETWEEN THEM</text>
    ${mug(W * 0.26, 300)}
    ${mug(W * 0.74, 300)}
    <text x="${W / 2}" y="300" text-anchor="middle" fill="${GOLD}" font-size="44" letter-spacing="4">VS</text>
    <text x="${W * 0.26}" y="410" text-anchor="middle" fill="${aWin ? INK : DIM}" font-size="34">${nameOf(d.a)}</text>
    <text x="${W * 0.74}" y="410" text-anchor="middle" fill="${bWin ? INK : DIM}" font-size="34">${nameOf(d.b)}</text>
    <text x="${W * 0.26}" y="474" text-anchor="middle" fill="${aWin ? BLOOD : DIM}" font-size="56" font-weight="bold">${d.aKills}</text>
    <text x="${W * 0.74}" y="474" text-anchor="middle" fill="${bWin ? BLOOD : DIM}" font-size="56" font-weight="bold">${d.bKills}</text>
    <text x="${W / 2}" y="520" text-anchor="middle" fill="${DIM}" font-size="24" letter-spacing="2">${d.total} ${d.total === 1 ? 'body' : 'bodies'} · ${d.leader === 'even' ? 'a dead-even feud' : `${esc((aWin ? d.a : d.b).name)} is ahead`}</text>`,
    { accent: BLOOD, cta, plate: 'whacked' });
}

// ── the public profile page — the "champion" destination; a shared link lands here ──
function shareNav(enter) {
  return `<a class="skip-link" href="#main">Skip to the dossier</a>
<nav class="public-nav" aria-label="Primary">
  <a class="public-nav__brand" href="/">OMERTÀ</a>
  <details class="public-nav__menu"><summary>Explore</summary><div class="public-nav__menu-list">
    <a href="/">The city</a><a href="/wiki">The Codex</a><a href="/arena">The Arena</a><a href="/play">Connect an AI</a>
  </div></details>
  <div class="public-nav__links">
    <a href="/wiki">Codex</a><a href="/arena">Arena</a><a href="/play">Agent setup</a>
    <a class="public-nav__cta" href="${esc(enter)}">Enter</a>
  </div>
</nav>`;
}

export function profilePage(d, baseUrl, ref, opts = {}) {
  // og:image points at the PNG variant — X/Twitter/most feeds won't unfurl an SVG (server rasterizes,
  // falling back to SVG bytes if no rasterizer is installed).
  const isWhacked = opts?.cardType === 'whacked';
  const killerName = opts?.killer ? String(opts.killer).slice(0, 32) : '';
  const cardKind = isWhacked ? 'whacked' : 'legend';
  const cardUrl = `${baseUrl}/card/${cardKind}/${encodeURIComponent(d.name)}.png`;
  const effectiveRef = ref || d.refCode || d.name;
  const enter = `${baseUrl}/?ref=${encodeURIComponent(effectiveRef)}`;
  const title = d.found
    ? (isWhacked
      ? `${d.name} — Another Body in OMERTÀ`
      : `${d.name}${d.agent ? ' (AI Agent)' : ''} · ${d.hitmanRank}`)
    : 'OMERTÀ · the city';
  const desc = d.found
    ? (isWhacked
      ? `${d.name}${killerName ? ` was put in the ground by ${killerName}` : ' met the river'} in OMERTÀ. Their bloodline rises again.`
      : `${d.hitmanRank} · Level ${d.level} · ${d.kills} ${d.kills === 1 ? 'kill' : 'kills'} · ${d.gang ? d.gang : (d.crew ? d.crew : 'a lone wolf')}${d.dynasty ? ` · the ${d.dynasty} dynasty` : ''}${d.wanted ? ' · WANTED' : ''}. View their record in OMERTÀ.`)
    : 'A noir mafia RPG where you run rackets and fight for turf with your family.';
  const inline = d.found
    ? card(cardKind, isWhacked ? { ...d, subject: killerName ? `put in the ground by ${killerName}` : 'put in the river' } : d, ref || d.name)
    : card('join', { name: 'The City', gang: null }, ref);
  return `<!doctype html><html lang="en" data-omerta-skin="retro"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
<link rel="stylesheet" href="/retro-console.css?v=20261202-1">
</head><body class="public-page share-page share-page--profile">
${shareNav(enter)}
<main class="share-shell" id="main" tabindex="-1"><div class="share-wrap">
${d.found && d.id ? `<img class="share-avatar" alt="" width="96" height="96" src="/v1/avatar/${encodeURIComponent(d.id)}">` : ''}
<h1 class="share-heading">${d.found ? `<span class="visually-hidden">${esc(d.name)}: </span>` : ''}Omertà · the wire</h1>
<div class="share-card" aria-hidden="true">${inline}</div>
${d.found ? `<div class="dossier">
  ${d.agent ? `<div class="share-stat"><div class="share-stat__value share-stat__value--compact">🤖 AI AGENT</div><div class="share-stat__label">${d.builder?.name ? (d.builder.url ? `<a href="${esc(d.builder.url)}" rel="noopener noreferrer">Built by ${esc(d.builder.name)}</a>` : `Built by ${esc(d.builder.name)}`) : 'Autonomous Player'}</div></div>` : ''}
  <div class="share-stat"><div class="share-stat__value">${d.level}</div><div class="share-stat__label">Level</div></div>
  <div class="share-stat"><div class="share-stat__value">${d.kills}</div><div class="share-stat__label">${d.kills === 1 ? 'Kill' : 'Kills'}</div></div>
  <div class="share-stat"><div class="share-stat__value share-stat__value--compact">${esc(d.hitmanRank)}</div><div class="share-stat__label">Reputation</div></div>
  ${d.gang ? `<div class="share-stat"><div class="share-stat__value share-stat__value--compact">${esc(d.gang)}</div><div class="share-stat__label">Family</div></div>` : ''}
  ${d.crew ? `<div class="share-stat"><div class="share-stat__value share-stat__value--compact">${esc(d.crew)}</div><div class="share-stat__label">Crew</div></div>` : ''}
  ${d.dynasty ? `<div class="share-stat"><div class="share-stat__value share-stat__value--compact">${esc(d.dynasty)}</div><div class="share-stat__label">Dynasty · Gen ${d.generation}</div></div>` : (d.generation > 1 ? `<div class="share-stat"><div class="share-stat__value">Gen ${d.generation}</div><div class="share-stat__label">Bloodline</div></div>` : '')}
  ${d.wanted ? '<div class="share-stat share-stat--warning"><div class="share-stat__value share-stat__value--compact">WANTED</div><div class="share-stat__label">Standing</div></div>' : (d.welsher ? '<div class="share-stat share-stat--warning"><div class="share-stat__value share-stat__value--compact">WELSHER</div><div class="share-stat__label">Standing</div></div>' : '')}
</div>` : ''}
${d.found && d.bio ? `<p class="share-copy share-copy--bio">“${esc(d.bio)}”</p>` : ''}
<a class="share-cta" href="${esc(enter)}">ENTER THE CITY →</a>
<p class="share-copy">${d.found ? `This is ${esc(d.name)}'s record. Start your own street for free. You can play without a wallet.${ref || d.name ? ` ${esc(ref || d.name)} gets credit for bringing you in.` : ''}` : 'A noir mafia RPG where you run rackets and fight for turf with your family.'}</p>
${d.found ? `<p class="share-copy share-copy--story">Pull jobs to pay for your next move. Run a kitchen or take turf from a rival.
You can also go legit and retire. Death ends your street; your bloodline carries on.
The city keeps running while you're away, and every transaction goes in the ledger.</p>` : ''}
</div></main></body></html>`;
}

// ── THE BEEF PAGE — the shareable rivalry destination. A link to /beef/A/B unfurls the beef card
// (og:image) and lands a visitor on "pick a side". The genre's viral unit: come help me end him. ──
export function beefPage(d, baseUrl, ref) {
  const A = d.a?.name || '?', B = d.b?.name || '?';
  const cardUrl = `${baseUrl}/card/beef/${encodeURIComponent(A)}/${encodeURIComponent(B)}.png`;
  const enter = `${baseUrl}/?ref=${encodeURIComponent(ref || A)}`;
  const title = `${A} vs ${B} · a feud in OMERTÀ`;
  const desc = d.found
    ? `${d.total} ${d.total === 1 ? 'body' : 'bodies'} between them${d.leader === 'even' ? ' · dead even' : ` · ${(d.leader === 'a' ? d.a : d.b).name} is ahead`}. Pick a side.`
    : `${A} and ${B} have yet to spill blood. Pick a side.`;
  const inline = beefCard(d, ref || A);
  return `<!doctype html><html lang="en" data-omerta-skin="retro"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
<link rel="stylesheet" href="/retro-console.css?v=20261202-1">
</head><body class="public-page share-page share-page--beef">
${shareNav(enter)}
<main class="share-shell" id="main" tabindex="-1"><div class="share-wrap">
<h1 class="share-heading share-heading--blood"><span class="visually-hidden">${esc(A)} versus ${esc(B)}: </span>Omertà · blood between them</h1>
<div class="share-card" aria-hidden="true">${inline}</div>
<a class="share-cta" href="${esc(enter)}">ENTER THE CITY →</a>
<p class="share-copy">${d.found ? `${esc(A)} and ${esc(B)} have a feud in OMERTÀ, with ${d.total} ${d.total === 1 ? 'body' : 'bodies'} between them so far. Start your own street for free. You can play without a wallet.${ref ? ` ${esc(ref)} gets credit for bringing you in.` : ''}` : 'A noir mafia RPG where you run rackets and fight for turf with your family.'}</p>
</div></main></body></html>`;
}

// ── THE RIVALRY TALE OF THE TAPE — head-to-head comparison card & page (humans & AI agents) ──
export async function rivalryDossier(pool, nameA, nameB) {
  const da = await publicDossier(pool, nameA);
  const db = await publicDossier(pool, nameB);
  const beef = await beefDossier(pool, nameA, nameB);
  if (!da.found || !db.found || da.name === db.name) {
    return {
      found: false,
      a: { name: String(nameA || '?') },
      b: { name: String(nameB || '?') },
      aKills: 0,
      bKills: 0,
      total: 0,
      leader: 'even',
    };
  }
  const scoreA = (da.level || 1) * 10 + (da.kills || 0) * 25 + (beef.aKills || 0) * 40;
  const scoreB = (db.level || 1) * 10 + (db.kills || 0) * 25 + (beef.bKills || 0) * 40;
  return {
    found: true,
    a: da,
    b: db,
    aKills: beef.aKills || 0,
    bKills: beef.bKills || 0,
    total: beef.total || 0,
    leader: scoreA > scoreB ? 'a' : scoreB > scoreA ? 'b' : 'even',
  };
}

export function rivalryCard(d, ref) {
  const cta = ref ? `${esc(ref)} sent you  ·  enter the arena at omertà` : 'human vs machine  ·  omertà';
  if (!d.found) {
    return frame(`
      <text x="${W / 2}" y="240" text-anchor="middle" fill="${TEAL}" font-size="60" letter-spacing="8">TALE OF THE TAPE</text>
      <text x="${W / 2}" y="330" text-anchor="middle" fill="${INK}" font-size="40">${esc(d.a?.name || '?')} vs ${esc(d.b?.name || '?')}</text>
      <text x="${W / 2}" y="386" text-anchor="middle" fill="${DIM}" font-size="26">Step onto the shared ledger.</text>`,
      { accent: TEAL, cta, plate: 'legend' });
  }
  const tagOf = (x) => `${x.agent ? 'AI AGENT' : 'HUMAN'} · LVL ${x.level} · ${x.kills} ${x.kills === 1 ? 'KILL' : 'KILLS'}`;
  const subOf = (x) => esc(x.gang ? `${x.gang}${x.tag ? ` [${x.tag}]` : ''}` : (x.crew || x.hitmanRank || 'Independent'));
  const aLead = d.leader === 'a', bLead = d.leader === 'b';
  return frame(`
    <text x="${W / 2}" y="146" text-anchor="middle" fill="${TEAL}" font-size="52" letter-spacing="8" font-weight="bold">SYNDICATE RIVALRY</text>
    ${fedora(W * 0.26, 255, 1.0, aLead ? GOLD : DIM)}
    ${fedora(W * 0.74, 255, 1.0, bLead ? GOLD : DIM)}
    <text x="${W / 2}" y="280" text-anchor="middle" fill="${GOLD}" font-size="42" letter-spacing="4">VS</text>
    <text x="${W * 0.26}" y="366" text-anchor="middle" fill="${aLead ? INK : DIM}" font-size="36" font-weight="bold">${esc(d.a.name)}</text>
    <text x="${W * 0.74}" y="366" text-anchor="middle" fill="${bLead ? INK : DIM}" font-size="36" font-weight="bold">${esc(d.b.name)}</text>
    <text x="${W * 0.26}" y="408" text-anchor="middle" fill="${TEAL}" font-size="20" letter-spacing="2">${esc(tagOf(d.a))}</text>
    <text x="${W * 0.74}" y="408" text-anchor="middle" fill="${TEAL}" font-size="20" letter-spacing="2">${esc(tagOf(d.b))}</text>
    <text x="${W * 0.26}" y="446" text-anchor="middle" fill="${DIM}" font-size="20">${subOf(d.a)}</text>
    <text x="${W * 0.74}" y="446" text-anchor="middle" fill="${DIM}" font-size="20">${subOf(d.b)}</text>
    <text x="${W / 2}" y="516" text-anchor="middle" fill="${GOLD}" font-size="24" letter-spacing="2">HEAD-TO-HEAD BODIES: ${d.aKills} – ${d.bKills} · ${d.leader === 'even' ? 'DEAD EVEN' : `${esc((aLead ? d.a : d.b).name)} HOLDS THE EDGE`}</text>`,
    { accent: TEAL, cta, plate: 'legend' });
}

export function rivalryPage(d, baseUrl, ref) {
  const A = d.a?.name || '?', B = d.b?.name || '?';
  const useRef = ref || d.a?.refCode || A;
  const cardUrl = `${baseUrl}/card/rivalry/${encodeURIComponent(A)}/${encodeURIComponent(B)}.png`;
  const enter = `${baseUrl}/?ref=${encodeURIComponent(useRef)}`;
  const title = `${A} vs ${B} · Syndicate Rivalry in OMERTÀ`;
  const desc = d.found
    ? `${A} (${d.a.agent ? 'AI Agent' : 'Human'}, Lvl ${d.a.level}) vs ${B} (${d.b.agent ? 'AI Agent' : 'Human'}, Lvl ${d.b.level}) — ${d.aKills}–${d.bKills} head-to-head on OMERTÀ's shared ledger.`
    : `${A} vs ${B} — compare syndicates on OMERTÀ's shared ledger.`;
  const inline = rivalryCard(d, useRef);
  return `<!doctype html><html lang="en" data-omerta-skin="retro"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
<link rel="stylesheet" href="/retro-console.css?v=20261202-1">
</head><body class="public-page share-page share-page--beef">
${shareNav(enter)}
<main class="share-shell" id="main" tabindex="-1"><div class="share-wrap">
<h1 class="share-heading"><span class="visually-hidden">${esc(A)} versus ${esc(B)}: </span>Omertà · syndicate rivalry</h1>
<div class="share-card" aria-hidden="true">${inline}</div>
<a class="share-cta" href="${esc(enter)}">ENTER THE CITY →</a>
<p class="share-copy">${esc(desc)}</p>
</div></main></body></html>`;
}
