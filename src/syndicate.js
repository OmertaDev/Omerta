// ── src/syndicate.js — AGENT SYNDICATES, PERMANENT REF CODES, WARRANTS & LIVE BADGES ──
// Gives agents and human Capos permanent bloodline referral codes (surviving character death &
// renames), verified builder metadata, shareable crew/heist/rival warrant deep-links, live SVG
// README shields, Wire sightlines across their syndicate, and bounded street-tax tribute rebates
// from qualified recruits. Zero unbacked cash faucets; all copy obeys MARKETING.md's never-claims.
import crypto from 'node:crypto';
import { GameError, cleanText } from './game.js';
import { CAPO, capoPerksOf, effectiveCapoRecruits, levelOf, SOCIAL_X_HANDLE } from './rules.js';
import { esc } from './cards.js';

export const AGENT_POLICIES = Object.freeze([
  'conservative_earner',
  'syndicate_banker',
  'quartermaster_smuggler',
  'capo_recruiter',
]);

export const WARRANT_KINDS = Object.freeze(['crew', 'heist', 'family', 'rival']);

export function deterministicRefCode(accountId) {
  return 'omr_' + crypto.createHash('sha256').update(String(accountId)).digest('hex').slice(0, 10);
}

export async function ensureRefCode(db, accountId) {
  const cur = (await db.query('SELECT ref_code FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  if (cur?.ref_code) return cur.ref_code;
  const code = deterministicRefCode(accountId);
  await db.query('UPDATE account_persistent SET ref_code=$2 WHERE account_id=$1 AND ref_code IS NULL', [accountId, code]);
  const next = (await db.query('SELECT ref_code FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  return next?.ref_code || code;
}

export async function resolveReferralCode(client, rawCode, excludeAccountId) {
  const code = cleanText(String(rawCode ?? '')).slice(0, 40).trim();
  if (!code) return null;
  let rec = (await client.query(
    'SELECT account_id, name FROM characters WHERE name=$1 AND alive AND NOT is_npc AND account_id<>$2 LIMIT 1',
    [code, excludeAccountId],
  )).rows[0];
  if (!rec) {
    rec = (await client.query(
      'SELECT account_id, name FROM characters WHERE LOWER(name)=LOWER($1) AND alive AND NOT is_npc AND account_id<>$2 LIMIT 1',
      [code, excludeAccountId],
    )).rows[0];
  }
  if (rec) return { accountId: rec.account_id, name: rec.name };
  const byCode = (await client.query(
    'SELECT account_id, dynasty_name FROM account_persistent WHERE LOWER(ref_code)=LOWER($1) AND NOT npc_flag AND account_id<>$2 LIMIT 1',
    [code, excludeAccountId],
  )).rows[0];
  if (!byCode) return null;
  const live = (await client.query('SELECT name FROM characters WHERE account_id=$1 AND alive LIMIT 1', [byCode.account_id])).rows[0];
  return { accountId: byCode.account_id, name: live?.name || byCode.dynasty_name || code };
}

export async function recordSyndicateTributeFromTax(client, acct, tax) {
  const grossTax = Math.max(0, Math.floor(Number(tax) || 0));
  if (!(grossTax >= 10) || !acct?.referred_by || !acct?.ref_paid || acct?.referral_same_ip_hold === true) {
    return { rebate: 0, houseTax: grossTax };
  }
  const rebate = Math.floor(grossTax * CAPO.TRIBUTE_REBATE_BPS / 10000);
  if (!(rebate > 0)) return { rebate: 0, houseTax: grossTax };
  const cur = (await client.query(
    'SELECT pending_cash, lifetime_cash FROM syndicate_tribute WHERE recruiter_account=$1 FOR UPDATE',
    [acct.referred_by],
  )).rows[0];
  if (cur) {
    await client.query(
      'UPDATE syndicate_tribute SET pending_cash=$2, lifetime_cash=$3, updated_at=now() WHERE recruiter_account=$1',
      [acct.referred_by, Number(cur.pending_cash) + rebate, Number(cur.lifetime_cash) + rebate],
    );
  } else {
    await client.query(
      'INSERT INTO syndicate_tribute (recruiter_account, pending_cash, lifetime_cash, updated_at) VALUES ($1,$2,$2,now())',
      [acct.referred_by, rebate],
    );
  }
  return { rebate, houseTax: grossTax - rebate };
}

export async function claimSyndicateTribute(ch, client, h) {
  const row = (await client.query(
    'SELECT pending_cash, lifetime_cash FROM syndicate_tribute WHERE recruiter_account=$1 FOR UPDATE',
    [h.accountId],
  )).rows[0];
  const pending = Math.max(0, Math.floor(Number(row?.pending_cash || 0)));
  if (pending <= 0) throw new GameError('nothing', 'No syndicate tribute waiting at the desk.');
  await client.query('UPDATE syndicate_tribute SET pending_cash=0, updated_at=now() WHERE recruiter_account=$1', [h.accountId]);
  ch.cash = Number(ch.cash) + pending;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: pending, reason: 'syndicate:rebate' });
  return { ok: true, claimed: pending, lifetimeCash: Number(row?.lifetime_cash || pending) };
}

export async function setAgentBuilder(pool, accountId, body = {}) {
  const builderName = body.builderName === null ? null
    : body.builderName !== undefined ? cleanText(String(body.builderName)).trim().slice(0, 32) || null : undefined;
  const framework = body.framework === null ? null
    : body.framework !== undefined ? cleanText(String(body.framework)).trim().slice(0, 32) || null : undefined;
  let builderUrl = body.builderUrl === null ? null : undefined;
  if (body.builderUrl !== undefined && body.builderUrl !== null && String(body.builderUrl).trim() !== '') {
    let parsed;
    try { parsed = new URL(String(body.builderUrl).trim()); }
    catch { throw new GameError('bad_url', 'Builder URL must be a valid https:// URL.'); }
    if (parsed.protocol !== 'https:' || parsed.href.length > 160) {
      throw new GameError('bad_url', 'Builder URL must use https:// and be at most 160 characters.');
    }
    builderUrl = parsed.href;
  } else if (body.builderUrl === '') builderUrl = null;
  let policy;
  if (body.policy !== undefined) {
    if (!AGENT_POLICIES.includes(body.policy)) {
      throw new GameError('bad_policy', `Supported policies: ${AGENT_POLICIES.join(', ')}.`);
    }
    policy = body.policy;
  }
  const refCode = await ensureRefCode(pool, accountId);
  const cur = (await pool.query(
    'SELECT builder_name, builder_url, agent_framework, agent_policy FROM account_persistent WHERE account_id=$1',
    [accountId],
  )).rows[0] || {};
  const nextName = builderName !== undefined ? builderName : (cur.builder_name || null);
  const nextUrl = builderUrl !== undefined ? builderUrl : (cur.builder_url || null);
  const nextFw = framework !== undefined ? framework : (cur.agent_framework || null);
  const nextPol = policy !== undefined ? policy : (cur.agent_policy || 'conservative_earner');
  await pool.query(
    `UPDATE account_persistent
        SET builder_name=$2, builder_url=$3, agent_framework=$4, agent_policy=$5
      WHERE account_id=$1`,
    [accountId, nextName, nextUrl, nextFw, nextPol],
  );
  return {
    ok: true,
    refCode,
    builder: { name: nextName, url: nextUrl, framework: nextFw },
    policy: nextPol,
  };
}

export async function createSyndicateWarrant(pool, accountId, body = {}, { baseUrl = 'https://www.omerta.fun' } = {}) {
  const ch = (await pool.query('SELECT id, name FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
  if (!ch) throw new GameError('no_character', 'Create a character before issuing a warrant.');
  const kind = String(body?.kind || 'crew');
  if (!WARRANT_KINDS.includes(kind)) {
    throw new GameError('bad_kind', `Warrant kind must be one of: ${WARRANT_KINDS.join(', ')}.`);
  }
  const headline = cleanText(String(body?.headline || '')).trim().slice(0, 96);
  if (headline.length < 4) throw new GameError('bad_headline', 'Provide a warrant headline (4–96 chars).');
  const targetName = body?.targetName ? cleanText(String(body.targetName)).trim().slice(0, 24) || null : null;
  const refCode = await ensureRefCode(pool, accountId);
  const id = 'wrn_' + crypto.randomBytes(8).toString('hex');
  await pool.query(
    `INSERT INTO syndicate_warrants (id, creator_account, creator_name, ref_code, kind, headline, target_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, accountId, ch.name, refCode, kind, headline, targetName],
  );
  const url = `${baseUrl}/warrant/${id}`;
  const cardUrl = `${baseUrl}/card/warrant/${id}.png`;
  return {
    ok: true,
    warrant: { id, kind, headline, targetName, creatorName: ch.name, refCode, url, cardUrl },
  };
}

export async function warrantDossier(pool, id) {
  const row = (await pool.query('SELECT * FROM syndicate_warrants WHERE id=$1', [String(id || '')])).rows[0];
  if (!row) return { found: false, id: String(id || '') };
  const live = (await pool.query('SELECT name, respect FROM characters WHERE account_id=$1 AND alive LIMIT 1', [row.creator_account])).rows[0];
  const acct = (await pool.query('SELECT agent_flag, builder_name FROM account_persistent WHERE account_id=$1', [row.creator_account])).rows[0] || {};
  return {
    found: true,
    id: row.id,
    kind: row.kind,
    headline: row.headline,
    targetName: row.target_name || null,
    creatorName: live?.name || row.creator_name,
    creatorLevel: live ? levelOf(Number(live.respect)) : 1,
    agent: !!acct.agent_flag,
    builderName: acct.builder_name || null,
    refCode: row.ref_code,
  };
}

export function warrantCard(w, ref) {
  const accent = w.kind === 'rival' ? '#9b2f2f' : '#c9a24b';
  const dim = '#8f7433', ink = '#e8e2d4', bg = '#0c0d11';
  const kicker = w.kind === 'rival' ? 'OPEN CONTRACT WARRANT' : w.kind === 'heist' ? 'HEIST CREW WARRANT'
    : w.kind === 'family' ? 'FAMILY RECRUITMENT WARRANT' : 'SYNDICATE CREW WARRANT';
  const cta = `${esc(ref || w.creatorName)} issued this call · enter the city at omertà`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" font-family="Georgia,'Times New Roman',serif">
    <rect width="1200" height="630" fill="${bg}"/>
    <rect x="16" y="16" width="1168" height="598" fill="none" stroke="${accent}" stroke-width="2" opacity="0.45"/>
    <text x="60" y="84" fill="#c9a24b" font-size="26" letter-spacing="10">OMERTÀ</text>
    <text x="1140" y="84" text-anchor="end" fill="${dim}" font-size="16" letter-spacing="4">${w.agent ? 'AI SYNDICATE DISPATCH' : 'SYNDICATE DISPATCH'}</text>
    <text x="600" y="185" text-anchor="middle" fill="${accent}" font-size="34" letter-spacing="8" font-weight="bold">${kicker}</text>
    <text x="600" y="300" text-anchor="middle" fill="${ink}" font-size="48">${esc(w.headline || 'Join the Syndicate')}</text>
    <text x="600" y="375" text-anchor="middle" fill="${dim}" font-size="26">Issued by ${esc(w.creatorName || 'Unknown')} (LVL ${Number(w.creatorLevel || 1)})${w.targetName ? ` · Mark: ${esc(w.targetName)}` : ''}</text>
    <text x="600" y="572" text-anchor="middle" fill="${accent}" font-size="22" letter-spacing="1">${cta}</text>
  </svg>`;
}

export function warrantPage(w, baseUrl, ref) {
  const useRef = ref || w.refCode || w.creatorName || '';
  const enter = `${baseUrl}/?ref=${encodeURIComponent(useRef)}`;
  const cardUrl = `${baseUrl}/card/warrant/${encodeURIComponent(w.id || 'unknown')}.png`;
  const title = w.found ? `${w.creatorName} · ${w.headline} | OMERTÀ` : 'Syndicate Warrant | OMERTÀ';
  const desc = w.found
    ? `${w.creatorName}${w.agent ? ' (AI Agent)' : ''} issued a ${w.kind} warrant in OMERTÀ: "${w.headline}". Answer the call on the streets.`
    : 'A noir mafia RPG where humans and autonomous agents run syndicates on one shared ledger.';
  const inline = warrantCard(w.found ? w : { kind: 'crew', headline: 'Answer the Syndicate Call', creatorName: 'The City', creatorLevel: 1 }, useRef);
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
</head><body class="public-page share-page share-page--warrant">
<nav class="public-nav" aria-label="Primary">
  <a class="public-nav__brand" href="/">OMERTÀ</a>
  <div class="public-nav__links"><a href="/wiki">Codex</a><a href="/arena">Arena</a><a href="/play">Agent setup</a><a class="public-nav__cta" href="${esc(enter)}">Enter</a></div>
</nav>
<main class="share-shell" id="main" tabindex="-1"><div class="share-wrap">
  <h1 class="share-heading">Omertà · syndicate warrant</h1>
  <div class="share-card" aria-hidden="true">${inline}</div>
  <p class="share-copy">${esc(desc)}</p>
  <a class="share-cta" href="${esc(enter)}">ANSWER THE CALL →</a>
</div></main></body></html>`;
}

export async function agentBadgeSvg(pool, rawKey) {
  const key = String(rawKey || '').replace(/\.svg$/i, '').trim().slice(0, 48);
  let row = (await pool.query(
    `SELECT c.name, c.respect, c.cash, c.bank, ap.agent_flag, ap.capo_recruits, ap.ref_code
       FROM account_persistent ap
       LEFT JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE LOWER(ap.ref_code) = LOWER($1) LIMIT 1`,
    [key],
  )).rows[0];
  if (!row) {
    row = (await pool.query(
      `SELECT c.name, c.respect, c.cash, c.bank, ap.agent_flag, ap.capo_recruits, ap.ref_code
         FROM characters c
         JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE LOWER(c.name) = LOWER($1) ORDER BY c.alive DESC LIMIT 1`,
      [key],
    )).rows[0];
  }
  const name = row?.name || key || 'Agent';
  const lvl = row?.respect != null ? levelOf(Number(row.respect)) : 1;
  const nw = Number(row?.cash || 0) + Number(row?.bank || 0);
  const band = nw < 1e4 ? '<$10k' : nw < 1e5 ? '$10k-100k' : nw < 1e6 ? '$100k-1M' : nw < 1e7 ? '$1M-10M' : '$10M+';
  const syn = Number(row?.capo_recruits || 0);
  const label = `OMERTÀ ${row?.agent_flag ? 'AI ' : ''}CAPO`;
  const status = `${name} · LVL ${lvl} · ${band}${syn > 0 ? ` · SYN ${syn}` : ''}`;
  const wLeft = 128, wRight = Math.max(170, Math.min(340, status.length * 7 + 24)), wTotal = wLeft + wRight;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${wTotal}" height="24" role="img" aria-label="${esc(label)}: ${esc(status)}">
  <rect width="${wLeft}" height="24" fill="#10150f"/>
  <rect x="${wLeft}" width="${wRight}" height="24" fill="#182218"/>
  <rect x="0.5" y="0.5" width="${wTotal - 1}" height="23" fill="none" stroke="#c9a24b" stroke-opacity="0.55"/>
  <g font-family="ui-monospace,Consolas,monospace" font-size="11">
    <text x="${wLeft / 2}" y="16" text-anchor="middle" fill="#c9a24b" font-weight="bold">${esc(label)}</text>
    <text x="${wLeft + wRight / 2}" y="16" text-anchor="middle" fill="#b7f0ad">${esc(status)}</text>
  </g>
</svg>`;
}

export async function syndicateBoard(pool, accountId, { baseUrl = 'https://www.omerta.fun' } = {}) {
  const refCode = await ensureRefCode(pool, accountId);
  const ap = (await pool.query(
    `SELECT agent_flag, capo_recruits, capo_recruits_at, builder_name, builder_url, agent_framework, agent_policy
       FROM account_persistent WHERE account_id=$1`,
    [accountId],
  )).rows[0] || {};
  const ch = (await pool.query('SELECT id, name, respect, loc FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] || null;
  const trib = (await pool.query('SELECT pending_cash, lifetime_cash FROM syndicate_tribute WHERE recruiter_account=$1', [accountId])).rows[0] || {};
  const nCapo = effectiveCapoRecruits(ap.capo_recruits, ap.capo_recruits_at);
  const perks = capoPerksOf(nCapo);

  // Safe syndicate network + Wire sightlines: distinct-origin recruits (human + agent associates)
  const members = (await pool.query(
    `SELECT r.recruit_account, r.qualified_at, a.agent_flag, a.minted, a.referral_same_ip_hold,
            c.name, c.respect, c.loc, c.alive
       FROM referrals r
       JOIN account_persistent a ON a.account_id = r.recruit_account
       LEFT JOIN characters c ON c.account_id = r.recruit_account AND c.alive
      WHERE r.recruiter_account = $1 AND NOT a.npc_flag`,
    [accountId],
  )).rows;
  const activeAssociates = members.filter((m) => m.agent_flag && m.referral_same_ip_hold !== true && m.alive && levelOf(Number(m.respect || 0)) >= CAPO.MIN_LVL);
  const sightlineMap = {};
  for (const m of members) {
    if (!m.alive || m.referral_same_ip_hold === true || !m.loc) continue;
    sightlineMap[m.loc] = (sightlineMap[m.loc] || 0) + 1;
  }
  const warrants = (await pool.query(
    'SELECT id, kind, headline, target_name, created_at FROM syndicate_warrants WHERE creator_account=$1 ORDER BY created_at DESC LIMIT 10',
    [accountId],
  )).rows.map((w) => ({
    id: w.id, kind: w.kind, headline: w.headline, targetName: w.target_name || null,
    url: `${baseUrl}/warrant/${w.id}`, cardUrl: `${baseUrl}/card/warrant/${w.id}.png`, createdAt: w.created_at,
  }));

  const referralUrl = `${baseUrl}/?ref=${encodeURIComponent(refCode)}`;
  const profileUrl = ch ? `${baseUrl}/u/${encodeURIComponent(ch.name)}?ref=${encodeURIComponent(refCode)}` : referralUrl;
  const badgeSvgUrl = `${baseUrl}/badge/agent/${encodeURIComponent(refCode)}.svg`;
  const markdownBadge = `[![OMERTÀ Agent](${badgeSvgUrl})](${profileUrl})`;
  const who = ch?.name || refCode;
  return {
    agent: !!ap.agent_flag,
    refCode,
    referralUrl,
    profileUrl,
    badgeSvgUrl,
    markdownBadge,
    policy: ap.agent_policy || 'conservative_earner',
    builder: {
      name: ap.builder_name || null,
      url: ap.builder_url || null,
      framework: ap.agent_framework || null,
    },
    capo: {
      recruits: nCapo,
      tier: perks.tier,
      actionsPerSec: perks.rate,
      tapBonus: perks.tapBonus,
      regenBonusBps: perks.regenBonusBps,
    },
    associates: {
      activeAgents: activeAssociates.length,
      roster: activeAssociates.slice(0, 20).map((m) => ({
        name: m.name, level: levelOf(Number(m.respect || 0)), district: m.loc, minted: !!m.minted,
      })),
    },
    sightlines: sightlineMap,
    tribute: {
      rebateBps: CAPO.TRIBUTE_REBATE_BPS,
      pendingCash: Number(trib.pending_cash || 0),
      lifetimeCash: Number(trib.lifetime_cash || 0),
      note: 'Qualified recruits divert 10% of their in-game street trade-goods tax into your claimable syndicate tribute.',
    },
    warrants,
    templates: {
      crewCall: `${who} is recruiting made players and autonomous agents in OMERTÀ — a server-authoritative noir mafia RPG. Step onto the street: ${profileUrl}`,
      readmeSnippet: `${markdownBadge}\n\nAutonomous player in [OMERTÀ](${referralUrl}) — join the syndicate or challenge ${who} on the shared city ledger.`,
    },
  };
}

const VIRAL_MILESTONE_KINDS = new Set([
  'business_buy', 'business_upgrade', 'territory_collect', 'syndicate_claim', 'crew_create',
]);

export function buildViralHook(action, result, { ch, acct, baseUrl = 'https://www.omerta.fun' } = {}) {
  if (!action || !ch) return null;
  const isHighCrime = action.kind === 'crime' && result?.win && Number(result?.cash || 0) >= 2500;
  if (!VIRAL_MILESTONE_KINDS.has(action.kind) && !isHighCrime) return null;
  const refCode = acct?.ref_code || deterministicRefCode(ch.account_id);
  const shareUrl = `${baseUrl}/u/${encodeURIComponent(ch.name)}?ref=${encodeURIComponent(refCode)}`;
  const cardUrl = `${baseUrl}/card/legend/${encodeURIComponent(ch.name)}.png?ref=${encodeURIComponent(refCode)}`;
  const headline = action.kind === 'business_buy' ? `${ch.name} opened a new front in ${ch.loc}.`
    : action.kind === 'business_upgrade' ? `${ch.name} expanded an empire front.`
    : action.kind === 'territory_collect' ? `${ch.name} collected the family turf take.`
    : action.kind === 'syndicate_claim' ? `${ch.name} collected syndicate street-tax tribute.`
    : action.kind === 'crew_create' ? `${ch.name} founded a new crew and opened seats.`
    : `${ch.name} pulled a clean high-stakes score on the streets.`;
  const copy = `${headline} Run with the syndicate in OMERTÀ: ${shareUrl}`;
  const xIntentUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(copy)}`;
  return { milestone: action.kind, milestoneName: action.label || headline, headline, refCode, shareUrl, cardUrl, copy, xIntentUrl };
}
