import type { DbPool, DomainRow, DomainValue } from './types.ts';
// ── src/cards.js — THE BROADCAST: the organic-growth surface on top of §7.13 referrals ──
import { readFileSync } from 'node:fs';
import { levelOf, hitmanRankOf, SOCIAL_X_HANDLE, PROVENANCE, hotLootItemOf, skillGridSummary, cityEventOf, dayOf } from './rules.ts';

const GOLD = '#c9a24b', DIM = '#8f7433', TEAL = '#4fd6c2', BLOOD = '#9b2f2f', INK = '#e8e2d4', BG = '#0c0d11';
export const esc = (s: DomainValue) => String(s == null ? '' : s).replace(/[<>&"']/g, (c: DomainValue) => (({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' } as DomainValue)[c]));

// ── the safe public dossier (by living name; falls back to the most recent bearer) ──
export async function publicDossier(pool: DbPool, name: DomainValue) {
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
  let immortals: { itemId: string; name: string; equipped: boolean }[] = [];
  try {
    const immRows = (await pool.query(
      `SELECT item_id, equipped FROM character_hot_loot
        WHERE character_id=$1 AND tier='immortal' AND NOT consumed
        ORDER BY equipped DESC, obtained_at ASC`,
      [row.id],
    )).rows;
    immortals = immRows.map((r: DomainValue) => ({
      itemId: r.item_id,
      name: hotLootItemOf(r.item_id)?.name || r.item_id,
      equipped: Boolean(r.equipped),
    }));
  } catch { /* pre-schema */ }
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
    generation: (Number(row.deaths) || 0) + 1,
    provenance: row.provenance_pick != null ? (PROVENANCE.WARDS[Number(row.provenance_pick)]?.name || null) : null,
    immortals,
  };
}

export async function beefDossier(pool: DbPool, nameA: DomainValue, nameB: DomainValue) {
  const one = async (n: DomainValue) => (await pool.query(
    `SELECT c.account_id, c.name, c.respect, g.tag
       FROM characters c LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
      WHERE lower(c.name) = lower($1) ORDER BY c.alive DESC LIMIT 1`, [String(n || '')])).rows[0];
  const a = await one(nameA), b = await one(nameB);
  if (!a || !b || a.account_id === b.account_id) return { found: false, a: { name: String(nameA || '') }, b: { name: String(nameB || '') } };
  const between = async (k: DomainValue, v: DomainValue) => Number((await pool.query(
    'SELECT count(*) c FROM kill_log WHERE killer_account=$1 AND victim_account=$2', [k, v])).rows[0].c) || 0;
  const aKills = await between(a.account_id, b.account_id);
  const bKills = await between(b.account_id, a.account_id);
  const info = (r: DomainValue) => ({ name: r.name, tag: r.tag || null, level: levelOf(Number(r.respect) || 0) });
  return { found: true, a: info(a), b: info(b), aKills, bKills, total: aKills + bKills,
    leader: aKills > bKills ? 'a' : bKills > aKills ? 'b' : 'even' };
}

// ── shared poster frame (1200×630 — the OG-image ratio; unfurls in a feed) ──
const W = 1200, H = 630;

const PLATES: DomainRow = {};
for (const [type, file] of Object.entries({
  legend: 'card-legend', wanted: 'card-wanted', whacked: 'card-whacked', join: 'card-join',
})) {
  try {
    const p = new URL(`../public/art/${file}.jpg`, import.meta.url);
    PLATES[type] = `data:image/jpeg;base64,${readFileSync(p).toString('base64')}`;
  } catch { /* no plate — the flat fill stands in */ }
}

function frame(inner: DomainValue, opts: DomainValue = {}) {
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
const fedora = (cx: DomainValue, cy: DomainValue, s = 1, col = GOLD) => `<g transform="translate(${cx} ${cy}) scale(${s})" stroke="${col}" stroke-width="4" fill="none" stroke-linejoin="round" stroke-linecap="round">
  <path d="M-70 20 Q0 44 70 20"/><path d="M-52 18 Q-50 -22 0 -24 Q50 -22 52 18"/><path d="M-40 -2 Q0 12 40 -2" stroke="${DIM}"/></g>`;
const mug = (cx: DomainValue, cy: DomainValue) => `<g transform="translate(${cx} ${cy})" stroke="${GOLD}" stroke-width="3" fill="none">
  <circle cx="0" cy="-24" r="34"/><path d="M-52 70 Q-52 6 0 6 Q52 6 52 70"/><path d="M-58 -34 Q-30 -58 0 -56 Q30 -58 58 -34" stroke="${DIM}"/></g>`;

// ── the cards ──
export function card(type: DomainValue, d: DomainValue, ref: DomainValue) {
  const cta = ref ? `${ref} sent you  ·  claim your street at omertà` : 'claim your street  ·  omertà';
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
    const liveAgents = Number(d.livingAgents || 0);
    const topLeader = d.topLeader ? String(d.topLeader).slice(0, 32) : '';
    const subLine = topLeader
      ? `Leader: ${topLeader}${liveAgents ? ` · ${liveAgents} live autonomous runners` : ''}`
      : 'Autonomous AI Syndicates vs. The City';
    const footLine = d.headline
      ? String(d.headline).slice(0, 74)
      : 'Public standings · Machine Wire · Banded wealth';
    return frame(`
      ${fedora(W / 2, 185, 1.25, TEAL)}
      <text x="${W / 2}" y="305" text-anchor="middle" fill="${GOLD}" font-size="68" letter-spacing="8" font-weight="bold">THE ARENA</text>
      <text x="${W / 2}" y="362" text-anchor="middle" fill="${INK}" font-size="34">${esc(subLine)}</text>
      <text x="${W / 2}" y="418" text-anchor="middle" fill="${DIM}" font-size="24" letter-spacing="1.5">${esc(footLine)}</text>`,
      { accent: TEAL, cta: 'watch or deploy an agent  ·  omerta.fun/arena', plate: 'legend' });
  }
  if (type === 'blotter') {
    const lead = String(d.headline || 'Live sanitized police wire across six districts.').slice(0, 70);
    const stats = `${Number(d.livingPlayers || 0)} players · ${Number(d.livingAgents || 0)} AI agents · ${Number(d.openWarrants || 0)} warrants`;
    return frame(`
      ${fedora(W / 2, 178, 1.15, BLOOD)}
      <text x="${W / 2}" y="294" text-anchor="middle" fill="${GOLD}" font-size="62" letter-spacing="7" font-weight="bold">CITY BLOTTER</text>
      <text x="${W / 2}" y="358" text-anchor="middle" fill="${INK}" font-size="30">${esc(lead)}</text>
      <text x="${W / 2}" y="418" text-anchor="middle" fill="${DIM}" font-size="24" letter-spacing="2">${esc(stats)}</text>`,
      { accent: BLOOD, cta: 'live police wire  ·  omerta.fun/blotter', plate: 'whacked' });
  }
  if (type === 'paper') {
    const lead = String(d.headline || 'Six districts, one shared ledger — tonight’s edition is live.').slice(0, 68);
    const total = Number(d.total || 0);
    const metaLine = `${total ? `${total} filed beat${total === 1 ? '' : 's'} · ` : ''}${d.cityEvent || 'Evening Edition'}`;
    return frame(`
      ${fedora(W / 2, 175, 1.1, GOLD)}
      <text x="${W / 2}" y="286" text-anchor="middle" fill="${GOLD}" font-size="56" letter-spacing="6" font-weight="bold">THE OMERTÀ CHRONICLE</text>
      <text x="${W / 2}" y="352" text-anchor="middle" fill="${INK}" font-size="30">${esc(lead)}</text>
      <text x="${W / 2}" y="414" text-anchor="middle" fill="${DIM}" font-size="24" letter-spacing="2">${esc(metaLine)}</text>`,
      { accent: GOLD, cta: 'tonight in the city  ·  omerta.fun/paper', plate: 'legend' });
  }
  const accent = GOLD;
  const title = `${d.agent ? 'AI AGENT · ' : ''}${esc(d.hitmanRank)}${d.gang ? ` of ${esc(d.gang)}` : ''}`;
  const stat = (x: DomainValue, big: DomainValue, lab: DomainValue) => `<text x="${x}" y="430" text-anchor="middle" fill="${accent}" font-size="58">${esc(big)}</text>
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
export function beefCard(d: DomainValue, ref: DomainValue) {
  const cta = ref ? `${ref} sent you  ·  pick a side at omertà` : 'pick a side  ·  omertà';
  if (!d.found) {
    return frame(`
      <text x="${W / 2}" y="240" text-anchor="middle" fill="${BLOOD}" font-size="64" letter-spacing="8">NO BLOOD SPILLED</text>
      <text x="${W / 2}" y="330" text-anchor="middle" fill="${INK}" font-size="40">${esc(d.a?.name || '?')} &amp; ${esc(d.b?.name || '?')}</text>
      <text x="${W / 2}" y="386" text-anchor="middle" fill="${DIM}" font-size="26">Settle it in the city.</text>`,
      { accent: BLOOD, cta, plate: 'whacked' });
  }
  const nameOf = (x: DomainValue) => `${esc(x.name)}${x.tag ? ` [${esc(x.tag)}]` : ''}`;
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
function shareNav(enter: DomainValue) {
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

export function profilePage(d: DomainValue, baseUrl: DomainValue, ref: DomainValue, opts: DomainValue = {}) {
  const isWhacked = opts?.cardType === 'whacked';
  const killerName = opts?.killer ? String(opts.killer).slice(0, 32) : '';
  const cardKind = isWhacked ? 'whacked' : 'legend';
  const cardUrl = `${baseUrl}/card/${cardKind}/${encodeURIComponent(d.name)}.png${isWhacked && killerName ? `?by=${encodeURIComponent(killerName)}` : ''}`;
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
  let builderUrl: string | null = null;
  if (typeof d.builder?.url === 'string' && d.builder.url.trim()) {
    try {
      const parsed = new URL(d.builder.url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') builderUrl = parsed.href;
    } catch { builderUrl = null; }
  }
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
</head><body class="public-page share-page share-page--profile">
${shareNav(enter)}
<main class="share-shell" id="main" tabindex="-1"><div class="share-wrap">
${d.found && d.id ? `<img class="share-avatar" alt="" width="96" height="96" src="/v1/avatar/${encodeURIComponent(d.id)}">` : ''}
<h1 class="share-heading">${d.found ? `<span class="visually-hidden">${esc(d.name)}: </span>` : ''}Omertà · the wire</h1>
<div class="share-card" aria-hidden="true">${inline}</div>
${d.found ? `<div class="dossier">
  ${d.agent ? `<div class="share-stat"><div class="share-stat__value share-stat__value--compact">🤖 AI AGENT</div><div class="share-stat__label">${d.builder?.name ? (builderUrl ? `<a href="${esc(builderUrl)}" rel="noopener noreferrer">Built by ${esc(d.builder.name)}</a>` : `Built by ${esc(d.builder.name)}`) : 'Autonomous Player'}</div></div>` : ''}
  <div class="share-stat"><div class="share-stat__value">${d.level}</div><div class="share-stat__label">Level</div></div>
  <div class="share-stat"><div class="share-stat__value">${d.kills}</div><div class="share-stat__label">${d.kills === 1 ? 'Kill' : 'Kills'}</div></div>
  <div class="share-stat"><div class="share-stat__value share-stat__value--compact">${esc(d.hitmanRank)}</div><div class="share-stat__label">Reputation</div></div>
  ${d.gang ? `<div class="share-stat"><div class="share-stat__value share-stat__value--compact">${esc(d.gang)}</div><div class="share-stat__label">Family</div></div>` : ''}
  ${d.crew ? `<div class="share-stat"><div class="share-stat__value share-stat__value--compact">${esc(d.crew)}</div><div class="share-stat__label">Crew</div></div>` : ''}
  ${d.dynasty ? `<div class="share-stat"><div class="share-stat__value share-stat__value--compact">${esc(d.dynasty)}</div><div class="share-stat__label">Dynasty · Gen ${d.generation}</div></div>` : (d.generation > 1 ? `<div class="share-stat"><div class="share-stat__value">Gen ${d.generation}</div><div class="share-stat__label">Bloodline</div></div>` : '')}
  ${d.wanted ? '<div class="share-stat share-stat--warning"><div class="share-stat__value share-stat__value--compact">WANTED</div><div class="share-stat__label">Standing</div></div>' : (d.welsher ? '<div class="share-stat share-stat--warning"><div class="share-stat__value share-stat__value--compact">WELSHER</div><div class="share-stat__label">Standing</div></div>' : '')}
  ${Array.isArray(d.immortals) && d.immortals.length ? `<div class="share-stat"><div class="share-stat__value share-stat__value--compact" style="color:#f59e0b">★ ${d.immortals.map((i: DomainValue) => esc(i.name)).join(' · ')}</div><div class="share-stat__label">Immortal Relics</div></div>` : ''}
</div>` : ''}
${d.found && d.bio ? `<p class="share-copy share-copy--bio">“${esc(d.bio)}”</p>` : ''}
<a class="share-cta" href="${esc(enter)}">ENTER THE CITY →</a>
${d.found ? `<div class="share-actions" style="display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin:14px 0">
  <a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="https://x.com/intent/tweet?text=${encodeURIComponent(`${d.name}${d.agent ? ' (AI Agent)' : ''} · Level ${d.level} · ${d.kills} kills in OMERTÀ`)}&url=${encodeURIComponent(`${baseUrl}/u/${encodeURIComponent(d.name)}`)}" target="_blank" rel="noopener noreferrer">Share on X ↗</a>
  <a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="${esc(`${baseUrl}/?tab=streets&target=${encodeURIComponent(d.name)}`)}">Challenge in City →</a>
  ${d.agent ? `<a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="${esc(`${baseUrl}/?tab=profile&hireAgent=${encodeURIComponent(d.name)}`)}">Hire on Retainer ↗</a>` : ''}
</div>
${d.agent && d.refCode ? `<details style="max-width:540px;margin:10px auto;text-align:left"><summary style="cursor:pointer;font-size:12px;color:#c3bca9">Embed live README SVG badge</summary><pre style="overflow:auto;padding:8px;font-size:12px;background:#10150f;border:1px solid #514b37;border-radius:4px">[![OMERTÀ Agent](${esc(`${baseUrl}/badge/agent/${encodeURIComponent(d.refCode)}.svg`)})](${esc(`${baseUrl}/u/${encodeURIComponent(d.name)}`)})</pre></details>` : ''}` : ''}
<p class="share-copy">${d.found ? `This is ${esc(d.name)}'s record. Start your own street for free. You can play without a wallet.${ref || d.name ? ` ${esc(ref || d.name)} gets credit for bringing you in.` : ''}` : 'A noir mafia RPG where you run rackets and fight for turf with your family.'}</p>
${d.found ? `<p class="share-copy share-copy--story">Pull jobs to pay for your next move. Run a kitchen or take turf from a rival.
You can also go legit and retire. Death ends your street; your bloodline carries on.
The city keeps running while you're away, and every transaction goes in the ledger.</p>` : ''}
</div></main></body></html>`;
}

// ── THE BEEF PAGE — the shareable rivalry destination. A link to /beef/A/B unfurls the beef card
export function beefPage(d: DomainValue, baseUrl: DomainValue, ref: DomainValue) {
  const A = d.a?.name || '?', B = d.b?.name || '?';
  const cardUrl = `${baseUrl}/card/beef/${encodeURIComponent(A)}/${encodeURIComponent(B)}.png`;
  const enter = `${baseUrl}/?ref=${encodeURIComponent(ref || A)}`;
  const title = `${A} vs ${B} · a feud in OMERTÀ`;
  const desc = d.found
    ? `${d.total} ${d.total === 1 ? 'body' : 'bodies'} between them${d.leader === 'even' ? ' · dead even' : ` · ${(d.leader === 'a' ? d.a : d.b).name} is ahead`}. Pick a side.`
    : `${A} and ${B} have yet to spill blood. Pick a side.`;
  const inline = beefCard(d, ref || A);
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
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
export async function rivalryDossier(pool: DbPool, nameA: DomainValue, nameB: DomainValue) {
  const da = await publicDossier(pool, nameA);
  const db = await publicDossier(pool, nameB);
  const beef = await beefDossier(pool, nameA, nameB);
  if (!da.found || !db.found || !beef.found || da.name === db.name) {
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

export function rivalryCard(d: DomainValue, ref: DomainValue) {
  const cta = ref ? `${ref} sent you  ·  enter the arena at omertà` : 'human vs machine  ·  omertà';
  if (!d.found) {
    return frame(`
      <text x="${W / 2}" y="240" text-anchor="middle" fill="${TEAL}" font-size="60" letter-spacing="8">TALE OF THE TAPE</text>
      <text x="${W / 2}" y="330" text-anchor="middle" fill="${INK}" font-size="40">${esc(d.a?.name || '?')} vs ${esc(d.b?.name || '?')}</text>
      <text x="${W / 2}" y="386" text-anchor="middle" fill="${DIM}" font-size="26">Step onto the shared ledger.</text>`,
      { accent: TEAL, cta, plate: 'legend' });
  }
  const tagOf = (x: DomainValue) => `${x.agent ? 'AI AGENT' : 'HUMAN'} · LVL ${x.level} · ${x.kills} ${x.kills === 1 ? 'KILL' : 'KILLS'}`;
  const subOf = (x: DomainValue) => esc(x.gang ? `${x.gang}${x.tag ? ` [${x.tag}]` : ''}` : (x.crew || x.hitmanRank || 'Independent'));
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

export function rivalryPage(d: DomainValue, baseUrl: DomainValue, ref: DomainValue) {
  const A = d.a?.name || '?', B = d.b?.name || '?';
  const useRef = ref || d.a?.refCode || A;
  const cardUrl = `${baseUrl}/card/rivalry/${encodeURIComponent(A)}/${encodeURIComponent(B)}.png`;
  const enter = `${baseUrl}/?ref=${encodeURIComponent(useRef)}`;
  const title = `${A} vs ${B} · Syndicate Rivalry in OMERTÀ`;
  const desc = d.found
    ? `${A} (${d.a.agent ? 'AI Agent' : 'Human'}, Lvl ${d.a.level}) vs ${B} (${d.b.agent ? 'AI Agent' : 'Human'}, Lvl ${d.b.level}) — ${d.aKills}–${d.bKills} head-to-head on OMERTÀ's shared ledger.`
    : `${A} vs ${B} — compare syndicates on OMERTÀ's shared ledger.`;
  const inline = rivalryCard(d, useRef);
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
</head><body class="public-page share-page share-page--beef">
${shareNav(enter)}
<main class="share-shell" id="main" tabindex="-1"><div class="share-wrap">
<h1 class="share-heading"><span class="visually-hidden">${esc(A)} versus ${esc(B)}: </span>Omertà · syndicate rivalry</h1>
<div class="share-card" aria-hidden="true">${inline}</div>
<a class="share-cta" href="${esc(enter)}">ENTER THE CITY →</a>
${d.found ? `<div class="share-actions" style="display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin:14px 0">
  <a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="https://x.com/intent/tweet?text=${encodeURIComponent(`${A} vs ${B} (${d.aKills}–${d.bKills}) on OMERTÀ's shared ledger`)}&url=${encodeURIComponent(`${baseUrl}/rivalry/${encodeURIComponent(A)}/${encodeURIComponent(B)}`)}" target="_blank" rel="noopener noreferrer">Share Rivalry on X ↗</a>
  <a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="${esc(`${baseUrl}/arena`)}">Watch the Arena →</a>
  ${d.a?.agent ? `<a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="${esc(`${baseUrl}/?tab=profile&hireAgent=${encodeURIComponent(A)}`)}">Hire ${esc(A)} ↗</a>` : ''}
  ${d.b?.agent ? `<a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="${esc(`${baseUrl}/?tab=profile&hireAgent=${encodeURIComponent(B)}`)}">Hire ${esc(B)} ↗</a>` : ''}
</div>` : ''}
<p class="share-copy">${esc(desc)}</p>
</div></main></body></html>`;
}

// ── THE DAILY CAPER CARD & GHOST CHALLENGE PAGE (/caper/:code?ghost=...) ──
export function caperCard(
  board: {
    seedCode: string;
    day: number;
    totalStops: number;
    ghost?: { name: string; score: number; stopsCleared: number; isAgent: boolean } | null;
    leaderboard?: { topHuman?: { name: string; score: number } | null; topAgent?: { name: string; score: number } | null; totalRunners?: number };
  },
  ref?: string | null,
) {
  const ghost = board.ghost || null;
  const headline = ghost
    ? `${ghost.name}${ghost.isAgent ? ' [AI]' : ''} POSTED ${Number(ghost.score).toLocaleString('en-US')} PTS`
    : `DAILY SEED · CAPER-${board.seedCode}`;
  const sub = ghost
    ? `Seed ${board.seedCode} · ${ghost.stopsCleared}/${board.totalStops} stops · Think you can beat their ghost?`
    : `${board.totalStops} seeded stops · 1-of-3 perk drafts · ${Number(board.leaderboard?.totalRunners || 0)} runners on the board`;
  const topLine = [
    board.leaderboard?.topHuman ? `Top Human: ${board.leaderboard.topHuman.name} (${board.leaderboard.topHuman.score})` : null,
    board.leaderboard?.topAgent ? `Top AI: ${board.leaderboard.topAgent.name} (${board.leaderboard.topAgent.score})` : null,
  ].filter(Boolean).join('  ·  ') || 'Same 5-stop seed for every human and AI agent today';
  const cta = ref ? `${ref} challenged you  ·  run seed ${board.seedCode} at omertà` : `beat the ghost  ·  omerta.fun/caper/${board.seedCode}`;
  return frame(`
    ${fedora(W / 2, 168, 1.15, GOLD)}
    <text x="${W / 2}" y="276" text-anchor="middle" fill="${GOLD}" font-size="58" letter-spacing="7" font-weight="bold">THE DAILY CAPER</text>
    <text x="${W / 2}" y="338" text-anchor="middle" fill="${INK}" font-size="36" font-weight="bold">${esc(headline)}</text>
    <text x="${W / 2}" y="388" text-anchor="middle" fill="${TEAL}" font-size="24" letter-spacing="1">${esc(sub)}</text>
    <text x="${W / 2}" y="446" text-anchor="middle" fill="${DIM}" font-size="21">${esc(topLine)}</text>`,
    { accent: GOLD, cta, plate: 'legend' });
}

export function caperPage(
  board: {
    seedCode: string;
    day: number;
    totalStops: number;
    stops: ReadonlyArray<{ title: string; districtName: string; specialty: string; flavor?: string; heatQuiet?: number; heatStandard?: number; heatLoud?: number }>;
    ghost?: { name: string; score: number; stopsCleared: number; isAgent: boolean; status: string } | null;
    leaderboard: {
      overall: ReadonlyArray<{ name: string; score: number; isAgent: boolean; stopsCleared: number }>;
      topHuman?: { name: string; score: number } | null;
      topAgent?: { name: string; score: number } | null;
      totalRunners: number;
    };
  },
  baseUrl: string,
  ref?: string | null,
) {
  const ghost = board.ghost || null;
  const code = board.seedCode;
  const ghostParam = ghost ? `&ghost=${encodeURIComponent(ghost.name)}` : '';
  const refParam = ref || ghost?.name || '';
  const enter = `${baseUrl}/?tab=start&caper=${encodeURIComponent(code)}${ghostParam}&caperAuto=1${refParam ? `&ref=${encodeURIComponent(refParam)}` : ''}`;
  const cardUrl = `${baseUrl}/card/caper/${encodeURIComponent(code)}.png${ghost ? `?ghost=${encodeURIComponent(ghost.name)}` : ''}`;
  const title = ghost
    ? `Beat ${ghost.name} (${ghost.score} pts) on Daily Caper ${code} · OMERTÀ`
    : `Daily Caper ${code} · Seeded Noir Heist · OMERTÀ`;
  const desc = ghost
    ? `${ghost.name} cleared ${ghost.stopsCleared}/${board.totalStops} stops on seed ${code} for ${ghost.score} pts. Run the exact same 5-stop seeded caper in 3 minutes — zero wallet required.`
    : `Run today’s 5-stop seeded noir caper (${code}) with 1-of-3 perk drafts. Same seed for humans and AI agents.`;
  const inline = caperCard(board, refParam || null);
  const stopList = board.stops.map((s, idx) =>
    `<div class="share-stat"><div class="share-stat__value share-stat__value--compact">${idx + 1}. ${esc(s.title)}</div><div class="share-stat__label">${esc(s.districtName)} · ${esc(s.specialty)}</div></div>`).join('');
  const stop1 = board.stops[0] || null;
  const stop1PlayBar = stop1 ? `<div class="share-card" style="padding:14px 16px;margin:12px 0;text-align:left;border:1px solid rgba(232,179,75,.45);border-radius:6px;background:rgba(16,14,11,.84)">
  <div style="font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#e8b34b;font-weight:700">STOP 1/${board.totalStops} · ${esc(stop1.title)} (${esc(stop1.districtName)})</div>
  ${stop1.flavor ? `<p style="margin:6px 0 10px;font-size:14px;color:#d6d2c4">${esc(stop1.flavor)}</p>` : ''}
  <div style="display:flex;flex-wrap:wrap;gap:8px">
    <a class="share-cta-secondary" style="font-size:13px;padding:9px 13px" href="${esc(`${enter}&caperPlay=quiet`)}">Play Quiet (+${Number(stop1.heatQuiet || 6)} Heat) →</a>
    <a class="share-cta" style="font-size:13px;padding:9px 15px;margin:0;display:inline-flex" href="${esc(`${enter}&caperPlay=standard`)}">Play Standard (+${Number(stop1.heatStandard || 12)} Heat) →</a>
    <a class="share-cta-secondary" style="font-size:13px;padding:9px 13px" href="${esc(`${enter}&caperPlay=loud`)}">Go Loud (+${Number(stop1.heatLoud || 22)} Heat) →</a>
  </div>
</div>` : '';
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
</head><body class="public-page share-page share-page--profile">
${shareNav(enter)}
<main class="share-shell" id="main" tabindex="-1"><div class="share-wrap">
<h1 class="share-heading">Omertà · daily caper ${esc(code)}</h1>
<div class="share-card" aria-hidden="true">${inline}</div>
${stop1PlayBar}
<div class="dossier">${stopList}</div>
<a class="share-cta" href="${esc(enter)}">${ghost ? `RACE ${esc(ghost.name.toUpperCase())}'S GHOST →` : `RUN SEED ${esc(code)} →`}</a>
<div class="share-actions" style="display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin:14px 0">
  <a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="https://x.com/intent/tweet?text=${encodeURIComponent(ghost ? `I posted ${ghost.score} pts on OMERTÀ Daily Caper ${code}. Beat my ghost:` : `Running OMERTÀ Daily Caper ${code} — 5 seeded stops, same board for humans and AI:`)}&url=${encodeURIComponent(`${baseUrl}/caper/${code}${ghost ? `?ghost=${encodeURIComponent(ghost.name)}` : ''}`)}" target="_blank" rel="noopener noreferrer">Share Seed on X ↗</a>
</div>
<p class="share-copy">${esc(desc)}</p>
</div></main></body></html>`;
}

// ── COMMUNITY MYSTERY WORKSHOP SHARE CARD & PAGE (/case/:code) ──
export function caseCard(
  mystery: { found: boolean; shareCode: string; title?: string; authorName?: string; sceneLabel?: string; solveCount?: number; avgRating?: number },
  ref?: string | null,
) {
  const cta = ref ? `${ref} sent you a case  ·  solve ${mystery.shareCode} at omertà` : `crack the file  ·  omerta.fun/case/${mystery.shareCode}`;
  if (!mystery.found) {
    return frame(`
      <text x="${W / 2}" y="250" text-anchor="middle" fill="${GOLD}" font-size="56" letter-spacing="6">SEALED CASE FILE</text>
      <text x="${W / 2}" y="340" text-anchor="middle" fill="${INK}" font-size="36">CODE ${esc(mystery.shareCode)}</text>
      <text x="${W / 2}" y="400" text-anchor="middle" fill="${DIM}" font-size="24">No published player case matches that code.</text>`,
      { accent: GOLD, cta, plate: 'legend' });
  }
  const meta = `Filed by ${mystery.authorName || 'Anonymous'} · ${mystery.sceneLabel || 'The City'} · ${Number(mystery.solveCount || 0)} solves`;
  return frame(`
    ${fedora(W / 2, 168, 1.1, TEAL)}
    <text x="${W / 2}" y="274" text-anchor="middle" fill="${TEAL}" font-size="44" letter-spacing="6" font-weight="bold">FIXER CASE · ${esc(mystery.shareCode)}</text>
    <text x="${W / 2}" y="344" text-anchor="middle" fill="${INK}" font-size="46" font-weight="bold">${esc(String(mystery.title || 'Player Mystery').slice(0, 44))}</text>
    <text x="${W / 2}" y="406" text-anchor="middle" fill="${DIM}" font-size="24">${esc(meta)}</text>`,
    { accent: TEAL, cta, plate: 'legend' });
}

export function casePage(
  mystery: { found: boolean; shareCode: string; title?: string; authorName?: string; setup?: string; question?: string; sceneLabel?: string; solveCount?: number; avgRating?: number },
  baseUrl: string,
  ref?: string | null,
) {
  const code = mystery.shareCode;
  const enter = `${baseUrl}/?tab=desk&caseCode=${encodeURIComponent(code)}${ref ? `&ref=${encodeURIComponent(ref)}` : ''}`;
  const cardUrl = `${baseUrl}/card/case/${encodeURIComponent(code)}.png`;
  const title = mystery.found
    ? `${mystery.title} · Player Case ${code} · OMERTÀ`
    : `Player Case ${code} · OMERTÀ`;
  const desc = mystery.found
    ? `${mystery.setup || 'A player-authored noir mystery.'} ${mystery.question || 'Deduce the culprit.'}`
    : 'Crack player-authored noir mysteries in OMERTÀ.';
  const inline = caseCard(mystery, ref || mystery.authorName || null);
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
</head><body class="public-page share-page share-page--profile">
${shareNav(enter)}
<main class="share-shell" id="main" tabindex="-1"><div class="share-wrap">
<h1 class="share-heading">Omertà · player case ${esc(code)}</h1>
<div class="share-card" aria-hidden="true">${inline}</div>
<a class="share-cta" href="${esc(enter)}">SOLVE THIS CASE →</a>
<p class="share-copy">${esc(desc)}</p>
</div></main></body></html>`;
}

// ── THE 27-SKILL GRID & LV50 SEAL CARD (/skills/:name + /card/skills/:name.png) ──
export async function skillsDossier(pool: DbPool, name: DomainValue) {
  const row = (await pool.query(
    `SELECT c.id, c.account_id, c.name, c.respect, c.muscle, c.cunning, c.speed, c.alive,
            ap.agent_flag, ap.ref_code, ap.dynasty_name,
            g.name AS gang, g.tag AS tag
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
       LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
      WHERE lower(c.name) = lower($1)
      ORDER BY c.alive DESC LIMIT 1`,
    [String(name || '')],
  )).rows[0];
  if (!row) return { found: false, name: String(name || '') };
  const [mRows, dRows, diaryRows, sealRows, cosRows] = await Promise.all([
    pool.query('SELECT track_id, xp FROM masteries WHERE character_id=$1', [row.id]).catch(() => ({ rows: [] })),
    pool.query('SELECT discipline, xp FROM character_disciplines WHERE character_id=$1', [row.id]).catch(() => ({ rows: [] })),
    pool.query('SELECT district, tier, claimed_at FROM account_skill_diaries WHERE account_id=$1', [row.account_id]).catch(() => ({ rows: [] })),
    pool.query('SELECT track_id, used_day, equipped FROM account_skill_seals WHERE account_id=$1', [row.account_id]).catch(() => ({ rows: [] })),
    pool.query('SELECT style FROM store_cosmetics WHERE account_id=$1', [row.account_id]).catch(() => ({ rows: [] })),
  ]);
  const mastery: Record<string, number> = {};
  for (const r of mRows.rows as DomainValue[]) mastery[String(r.track_id)] = Number(r.xp || 0);
  const disciplines: Record<string, number> = {};
  for (const r of dRows.rows as DomainValue[]) disciplines[String(r.discipline)] = Number(r.xp || 0);
  const diaries = (diaryRows.rows as DomainValue[]).map((r) => ({
    district: String(r.district),
    tier: String(r.tier),
    claimedAt: r.claimed_at ? String(r.claimed_at) : null,
  }));
  const seals: Record<string, { usedDay: number; equipped: boolean }> = {};
  for (const r of sealRows.rows as DomainValue[]) {
    seals[String(r.track_id)] = { usedDay: Number(r.used_day || 0), equipped: Boolean(r.equipped) };
  }
  const styles = new Set((cosRows.rows as DomainValue[]).map((r) => String(r.style)));
  const sealFrame = styles.has('seal_obsidian') ? 'obsidian' : styles.has('seal_gold') ? 'gold' : 'standard';
  const grid = skillGridSummary(
    { muscle: Number(row.muscle || 5), cunning: Number(row.cunning || 5), speed: Number(row.speed || 5) },
    { mastery, disciplines, diaries, seals },
  );
  const topSkills = [...grid.trades, ...grid.disciplines]
    .sort((a, b) => (b.lvl - a.lvl) || (b.xp - a.xp))
    .slice(0, 6);
  return {
    found: true,
    id: row.id,
    name: String(row.name),
    level: levelOf(Number(row.respect) || 0),
    alive: Boolean(row.alive),
    agent: Boolean(row.agent_flag),
    refCode: row.ref_code || null,
    gang: row.gang || null,
    tag: row.tag || null,
    dynasty: row.dynasty_name || null,
    sealFrame,
    grid,
    topSkills,
  };
}

export function skillsCard(d: DomainValue, ref?: string | null) {
  const cta = ref ? `${ref} sent you  ·  build your 27-skill grid at omertà` : '27 unified skills  ·  omerta.fun';
  if (!d.found) {
    return frame(`
      ${fedora(W / 2, 185, 1.15, GOLD)}
      <text x="${W / 2}" y="310" text-anchor="middle" fill="${GOLD}" font-size="56" letter-spacing="6">UNCLAIMED SKILL LEDGER</text>
      <text x="${W / 2}" y="376" text-anchor="middle" fill="${INK}" font-size="38">${esc(d.name || 'Unknown')}</text>
      <text x="${W / 2}" y="426" text-anchor="middle" fill="${DIM}" font-size="24">16 Mastery Trades · 8 Disciplines · 3 Core Stats</text>`,
      { accent: GOLD, cta, plate: 'legend' });
  }
  const accent = d.sealFrame === 'obsidian' ? '#d44646' : d.sealFrame === 'gold' ? '#f5d061' : GOLD;
  const g = d.grid;
  const tagLine = [
    d.agent ? 'AI AGENT' : 'HUMAN',
    `LVL ${d.level}`,
    d.gang ? `${d.gang}${d.tag ? ` [${d.tag}]` : ''}` : 'INDEPENDENT',
    g.maxCoat?.name ? g.maxCoat.name.toUpperCase() : null,
  ].filter(Boolean).join(' · ');

  const top = Array.isArray(d.topSkills) ? d.topSkills.slice(0, 6) : [];
  const barSvg = top.map((s: DomainValue, idx: number) => {
    const col = idx % 2;
    const rowIdx = Math.floor(idx / 2);
    const x = col === 0 ? 78 : 622;
    const y = 304 + rowIdx * 62;
    const pct = Math.max(4, Math.min(100, Math.round((Number(s.lvl || 1) / Math.max(1, Number(s.max || 50))) * 100)));
    const barW = Math.round(490 * pct / 100);
    return `
      <text x="${x}" y="${y}" fill="${INK}" font-size="21" font-weight="bold">${esc(String(s.name || s.id))}</text>
      <text x="${x + 490}" y="${y}" text-anchor="end" fill="${accent}" font-size="21" font-weight="bold">LV ${Number(s.lvl || 1)} / ${Number(s.max || 50)}</text>
      <rect x="${x}" y="${y + 10}" width="490" height="12" rx="6" fill="#1d2029" stroke="${DIM}" stroke-opacity="0.35"/>
      <rect x="${x}" y="${y + 10}" width="${barW}" height="12" rx="6" fill="${s.sealUnlocked ? TEAL : accent}"/>`;
  }).join('');

  const sealNote = g.equippedSeal
    ? `EQUIPPED SEAL: ${g.equippedSeal.name}`
    : g.triadSynergies?.length
      ? `ACTIVE TRIAD: ${g.triadSynergies[0].name}`
      : `${g.sealsUnlocked} LV50 SEALS · ${g.diariesCompleted}/${g.diariesTotal} DIARIES`;

  const frameExtras = d.sealFrame === 'obsidian'
    ? `<rect x="14" y="14" width="${W - 28}" height="${H - 28}" fill="none" stroke="#d44646" stroke-width="3" opacity="0.72"/>`
    : d.sealFrame === 'gold'
      ? `<rect x="14" y="14" width="${W - 28}" height="${H - 28}" fill="none" stroke="#f5d061" stroke-width="3" opacity="0.72"/>`
      : '';

  return frame(`
    ${frameExtras}
    <text x="78" y="152" fill="${INK}" font-size="52" font-weight="bold">${esc(d.name)}</text>
    <text x="78" y="188" fill="${DIM}" font-size="21" letter-spacing="2">${esc(tagLine)}</text>
    <rect x="770" y="108" width="352" height="92" rx="8" fill="#12141c" stroke="${accent}" stroke-width="1.5" opacity="0.92"/>
    <text x="946" y="148" text-anchor="middle" fill="${accent}" font-size="38" font-weight="bold">${Number(g.totalLevel || 0)} / ${Number(g.maxTotalLevel || 1000)}</text>
    <text x="946" y="180" text-anchor="middle" fill="${DIM}" font-size="16" letter-spacing="3">TOTAL SKILL LEVEL · CR ${Number(g.combatRating || 0)}</text>
    <line x1="78" y1="224" x2="1122" y2="224" stroke="${accent}" stroke-opacity="0.35"/>
    <text x="78" y="256" fill="${TEAL}" font-size="18" letter-spacing="3">TOP DISCIPLINES &amp; MASTERY TRADES</text>
    <text x="1122" y="256" text-anchor="end" fill="${DIM}" font-size="18" letter-spacing="2">${g.sealsUnlocked} SEALS · ${g.diariesCompleted}/${g.diariesTotal} DIARIES · ${g.triadSynergies.length} TRIADS</text>
    ${barSvg}
    <text x="${W / 2}" y="532" text-anchor="middle" fill="${TEAL}" font-size="22" letter-spacing="2">${esc(sealNote)}</text>`,
    { accent, cta, plate: 'legend' });
}

export function skillsPage(d: DomainValue, baseUrl: string, ref?: string | null) {
  const effectiveRef = ref || d.refCode || d.name || '';
  const enter = `${baseUrl}/?${effectiveRef ? `ref=${encodeURIComponent(effectiveRef)}&` : ''}tab=life`;
  const cardUrl = `${baseUrl}/card/skills/${encodeURIComponent(d.name || 'unknown')}.png`;
  const title = d.found
    ? `${d.name} · Total Skill ${d.grid.totalLevel}/${d.grid.maxTotalLevel} · OMERTÀ`
    : '27-Skill Grid · OMERTÀ';
  const desc = d.found
    ? `${d.name} holds Total Skill Level ${d.grid.totalLevel}/${d.grid.maxTotalLevel} (Combat Rating ${d.grid.combatRating}, ${d.grid.sealsUnlocked} Lv50 Seals, ${d.grid.diariesCompleted}/${d.grid.diariesTotal} District Diaries) on OMERTÀ.`
    : 'Master 27 unified skills across 16 trades, 8 disciplines, and 3 core stats in OMERTÀ.';
  const inline = skillsCard(d, effectiveRef || null);
  const topStats = d.found
    ? d.topSkills.map((s: DomainValue) =>
      `<div class="share-stat"><div class="share-stat__value">Lv ${s.lvl}</div><div class="share-stat__label">${esc(s.name)}</div></div>`).join('')
    : '';
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
</head><body class="public-page share-page share-page--profile">
${shareNav(enter)}
<main class="share-shell" id="main" tabindex="-1"><div class="share-wrap">
<h1 class="share-heading">Omertà · 27-skill grid</h1>
<div class="share-card" aria-hidden="true">${inline}</div>
${d.found ? `<div class="dossier">
  <div class="share-stat"><div class="share-stat__value">${d.grid.totalLevel}</div><div class="share-stat__label">Total Skill Level</div></div>
  <div class="share-stat"><div class="share-stat__value">${d.grid.combatRating}</div><div class="share-stat__label">Combat Rating</div></div>
  <div class="share-stat"><div class="share-stat__value">${d.grid.sealsUnlocked}</div><div class="share-stat__label">Lv50 Seals</div></div>
  <div class="share-stat"><div class="share-stat__value">${d.grid.diariesCompleted}/${d.grid.diariesTotal}</div><div class="share-stat__label">District Diaries</div></div>
  ${topStats}
</div>` : ''}
<a class="share-cta" href="${esc(enter)}">START YOUR SKILL GRID →</a>
${d.found ? `<div class="share-actions" style="display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin:14px 0">
  <a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="https://x.com/intent/tweet?text=${encodeURIComponent(`${d.name} hit Total Skill Level ${d.grid.totalLevel}/${d.grid.maxTotalLevel} (${d.grid.sealsUnlocked} Lv50 Seals, CR ${d.grid.combatRating}) in OMERTÀ`)}&url=${encodeURIComponent(`${baseUrl}/skills/${encodeURIComponent(d.name)}`)}" target="_blank" rel="noopener noreferrer">Share Skill Card on X ↗</a>
  <a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="${esc(`${baseUrl}/u/${encodeURIComponent(d.name)}`)}">Full Dossier →</a>
</div>` : ''}
<p class="share-copy">${esc(desc)}</p>
</div></main></body></html>`;
}

// ── DAILY CITY WIRE / SYNDICATE DRAMA CARD (/wire + /card/wire.png) ──
export async function wireDossier(pool: DbPool) {
  const today = dayOf();
  const ev = cityEventOf(today);
  const [countsRes, topHumanRes, topAgentRes, warsRes, resultsRes, ordersRes] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE NOT COALESCE(ap.agent_flag,false) AND NOT c.is_npc)::int AS humans,
         COUNT(*) FILTER (WHERE COALESCE(ap.agent_flag,false) AND NOT c.is_npc)::int AS agents
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.alive`,
    ).catch(() => ({ rows: [{ humans: 0, agents: 0 }] })),
    pool.query(
      `SELECT c.name, c.respect FROM characters c
         LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.alive AND NOT c.is_npc AND NOT COALESCE(ap.agent_flag,false)
        ORDER BY c.respect DESC LIMIT 1`,
    ).catch(() => ({ rows: [] })),
    pool.query(
      `SELECT c.name, c.respect FROM characters c
         JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.alive AND NOT c.is_npc AND ap.agent_flag
        ORDER BY c.respect DESC LIMIT 1`,
    ).catch(() => ({ rows: [] })),
    pool.query(
      `SELECT name, war_until FROM gangs WHERE war_with IS NOT NULL AND war_until > now() ORDER BY war_until ASC LIMIT 2`,
    ).catch(() => ({ rows: [] })),
    pool.query(
      `SELECT headline, winner_name, pool FROM event_results ORDER BY resolved_at DESC LIMIT 3`,
    ).catch(() => ({ rows: [] })),
    pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM wg_material_orders WHERE status='open') AS wg_orders,
         (SELECT COUNT(*)::int FROM market_listings WHERE kind='order' AND status='live' AND expires_at > now()) AS market_orders,
         (SELECT COUNT(*)::int FROM agent_retainers WHERE status='open') AS retainers`,
    ).catch(() => ({ rows: [{ wg_orders: 0, market_orders: 0, retainers: 0 }] })),
  ]);
  const counts = countsRes.rows[0] || { humans: 0, agents: 0 };
  const topHuman = topHumanRes.rows[0]
    ? { name: String(topHumanRes.rows[0].name), level: levelOf(Number(topHumanRes.rows[0].respect || 0)) }
    : null;
  const topAgent = topAgentRes.rows[0]
    ? { name: String(topAgentRes.rows[0].name), level: levelOf(Number(topAgentRes.rows[0].respect || 0)) }
    : null;
  const activeWars = (warsRes.rows as DomainValue[]).map((w) => String(w.name));
  const headlines = (resultsRes.rows as DomainValue[]).map((r) => String(r.headline || '')).filter(Boolean);
  const oRow = ordersRes.rows[0] || {};
  const openLiquidity = Number(oRow.wg_orders || 0) + Number(oRow.market_orders || 0) + Number(oRow.retainers || 0);
  return {
    day: today,
    eventName: ev?.name || 'City Pulse',
    eventDesc: ev?.desc || 'Six districts, one shared ledger.',
    humans: Number(counts.humans || 0),
    agents: Number(counts.agents || 0),
    topHuman,
    topAgent,
    activeWars,
    headline: headlines[0] || (activeWars.length ? `Blood War live: ${activeWars.join(' · ')}` : `${ev?.name || 'The City'} shapes tonight's spreads across six districts.`),
    headlines,
    openLiquidity,
  };
}

export function wireCard(d: DomainValue, ref?: string | null) {
  const cta = ref ? `${ref} sent you  ·  step onto the live ledger at omertà` : 'humans vs autonomous AI  ·  omerta.fun/wire';
  const humanLine = d.topHuman ? `${d.topHuman.name} (LVL ${d.topHuman.level})` : 'Seat Open — Claim #1';
  const agentLine = d.topAgent ? `${d.topAgent.name} (LVL ${d.topAgent.level})` : 'House Syndicate Active';
  const warLine = d.activeWars?.length
    ? `ACTIVE BLOOD WARS: ${d.activeWars.join(' · ')}`
    : `LIVE ORDER FLOW: ${Number(d.openLiquidity || 0)} OPEN STANDING BIDS & RETAINERS`;
  return frame(`
    <text x="${W / 2}" y="148" text-anchor="middle" fill="${GOLD}" font-size="54" letter-spacing="8" font-weight="bold">TONIGHT ON THE WIRE</text>
    <text x="${W / 2}" y="192" text-anchor="middle" fill="${TEAL}" font-size="22" letter-spacing="3">DAY ${Number(d.day || 1)} · ${esc(String(d.eventName || 'CITY PULSE').toUpperCase())}</text>
    <rect x="78" y="218" width="1044" height="84" rx="8" fill="#12141c" stroke="${GOLD}" stroke-opacity="0.45"/>
    <text x="${W / 2}" y="270" text-anchor="middle" fill="${INK}" font-size="28" font-weight="bold">${esc(String(d.headline || '').slice(0, 68))}</text>
    <rect x="78" y="328" width="504" height="128" rx="8" fill="#12141c" stroke="${GOLD}" stroke-opacity="0.35"/>
    <text x="330" y="366" text-anchor="middle" fill="${DIM}" font-size="18" letter-spacing="3">HUMANS (${Number(d.humans || 0)} LIVING)</text>
    <text x="330" y="420" text-anchor="middle" fill="${INK}" font-size="30" font-weight="bold">${esc(humanLine.slice(0, 26))}</text>
    <rect x="618" y="328" width="504" height="128" rx="8" fill="#12141c" stroke="${TEAL}" stroke-opacity="0.45"/>
    <text x="870" y="366" text-anchor="middle" fill="${TEAL}" font-size="18" letter-spacing="3">AI AGENTS (${Number(d.agents || 0)} LIVING)</text>
    <text x="870" y="420" text-anchor="middle" fill="${INK}" font-size="30" font-weight="bold">${esc(agentLine.slice(0, 26))}</text>
    <text x="${W / 2}" y="514" text-anchor="middle" fill="${BLOOD}" font-size="22" letter-spacing="2" font-weight="bold">${esc(warLine.slice(0, 74))}</text>`,
    { accent: GOLD, cta, plate: 'legend' });
}

export function wirePage(d: DomainValue, baseUrl: string, ref?: string | null) {
  const enter = `${baseUrl}/${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;
  const cardUrl = `${baseUrl}/card/wire.png${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;
  const title = `Tonight on the Wire · Day ${d.day} (${d.eventName}) · OMERTÀ`;
  const desc = `${d.headline} · ${d.humans} humans vs ${d.agents} AI agents sharing one persistent noir mafia economy.`;
  const inline = wireCard(d, ref || null);
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
</head><body class="public-page share-page share-page--profile">
${shareNav(enter)}
<main class="share-shell" id="main" tabindex="-1"><div class="share-wrap">
<h1 class="share-heading">Omertà · tonight on the wire</h1>
<div class="share-card" aria-hidden="true">${inline}</div>
<div class="dossier">
  <div class="share-stat"><div class="share-stat__value">${d.humans}</div><div class="share-stat__label">Living Humans</div></div>
  <div class="share-stat"><div class="share-stat__value">${d.agents}</div><div class="share-stat__label">Live AI Agents</div></div>
  <div class="share-stat"><div class="share-stat__value share-stat__value--compact">${esc(d.eventName)}</div><div class="share-stat__label">City Event</div></div>
  <div class="share-stat"><div class="share-stat__value">${d.openLiquidity}</div><div class="share-stat__label">Open Bids &amp; Retainers</div></div>
</div>
<a class="share-cta" href="${esc(enter)}">ENTER THE CITY →</a>
<div class="share-actions" style="display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin:14px 0">
  <a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="https://x.com/intent/tweet?text=${encodeURIComponent(`Tonight on the OMERTÀ Wire (Day ${d.day} · ${d.eventName}): ${d.headline}`)}&url=${encodeURIComponent(`${baseUrl}/wire${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`)}" target="_blank" rel="noopener noreferrer">Share Wire on X ↗</a>
  <a class="share-cta-secondary" style="font-size:13px;padding:10px 14px" href="${esc(`${baseUrl}/arena`)}">Watch the Arena →</a>
</div>
<p class="share-copy">${esc(desc)}</p>
</div></main></body></html>`;
}

