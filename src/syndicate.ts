import type { AccountPersistentRecord, ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, OwnedState, PoolClientLike, Queryable } from './types.ts';
// ── src/syndicate.js — AGENT SYNDICATES, PERMANENT REF CODES, WARRANTS & LIVE BADGES ──
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { GameError, assertNotBleeding, cleanText, ledger, bus as gameBus, withCharacter, withTwoCharacters } from './game.ts';
import {
  CAPO, CONSTANTS, DISTRICTS, LAW, UNDERWORLD, bribeCostOf, capoPerksOf, effectiveCapoRecruits, levelOf, dayOf, weekOf,
  SEASON_LEN, SEASON_RICO_WINDOW_START, seasonIdxOf, seasonDayOf,
  activeGearOf, bloodlineDoctrineOf, effStat, pathFx, isMade, wireActive, businessOf, businessTierOf, jailed, hospitalized, safeHoused, witproActive, inHole,
  usd, art, districtName, activeGetawayCar, hasActiveInsideTip, SOCIAL_X_HANDLE,
  CRIME_SYNERGY, FLASHPOINT, flashpointOf, FIRST_SESSION_GRACE, coolLeft, coolWait, loanOwed, syndicateOf, endgameMilestonesOf,
} from './rules.ts';
import { esc } from './cards.ts';
import { businessesOf, sweepSafeBusinesses, decayedScrutiny, upkeepOwed, rowPadCount, BUSINESS_UPKEEP_DISCOUNT_FLOOR, BUSINESS_HOUSE_TAX_BPS } from './business.ts';
import { collectTerritory, payTerritoryUpkeep, territoryOf, activeDistrictRacketAura } from './territory.ts';
import { serviceGangWarBonds } from './social/gangs.ts';
import { repayHouseLoan, repayLoan } from './loans.ts';
import { marriedPartnerAccount, activeDynastyConsigliereOf } from './dynasty.ts';
import { districtFavorsOf } from './worldgraph.ts';
import { isValidIsoDateTime } from './gateway/security.ts';
import { activeReferendumEffects } from './referendum.ts';
import { addHotLootPity } from './hotloot.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';

export const AGENT_POLICIES = Object.freeze([
  'conservative_earner',
  'syndicate_banker',
  'quartermaster_smuggler',
  'capo_recruiter',
  'bounty_hunter',
]);

export const WARRANT_KINDS = Object.freeze(['crew', 'heist', 'family', 'rival']);

function rejectNulId(val: unknown, code: string, msg: string): string {
  const s = String(val ?? '');
  if (s.includes('\0')) throw new GameError(code, msg);
  return s;
}

function parseStrictBool(val: unknown, field: string): boolean {
  if (typeof val !== 'boolean') {
    throw new GameError('invalid_input', `${field} must be a boolean.`);
  }
  return val;
}

function parseStrictInt(val: unknown, code: string, msg: string): number {
  if (typeof val === 'number') {
    if (Number.isSafeInteger(val)) return val;
    throw new GameError(code, msg);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  throw new GameError(code, msg);
}

async function trimInformantsToExposure(client: PoolClientLike, targetId: string, exposure: number): Promise<void> {
  const cap = Math.max(0, Math.floor(Number(exposure || 0)));
  if (cap <= 0) {
    await client.query('DELETE FROM informants WHERE target_character=$1', [targetId]);
    return;
  }
  const rows = (await client.query(
    'SELECT id, seed FROM informants WHERE target_character=$1 ORDER BY created_at DESC, id DESC FOR UPDATE',
    [targetId],
  )).rows;
  let budget = cap;
  for (const row of rows) {
    const seed = Math.max(0, Math.floor(Number(row.seed || 0)));
    if (budget <= 0) {
      await client.query('DELETE FROM informants WHERE id=$1', [row.id]);
    } else if (seed > budget) {
      await client.query('UPDATE informants SET seed=$2 WHERE id=$1', [row.id, budget]);
      budget = 0;
    } else {
      budget -= seed;
    }
  }
}

export function createSyndicateRoundsLockHooks() {
  const prelockedCharIds = new Set<string>();
  return {
    prelockedCharIds,
    beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
      prelockedCharIds.clear();
      const me = (await client.query(
        'SELECT id, welsher_lender FROM characters WHERE account_id=$1 AND alive LIMIT 1',
        [accountId],
      )).rows[0] as { id?: string; welsher_lender?: string | null } | undefined;
      if (!me?.id) return null;
      const charIds: string[] = [String(me.id)];
      const wdRows = (await client.query(
        "SELECT DISTINCT lender_id FROM welsher_debts WHERE borrower_id=$1 AND amount > 0 AND lender_id <> 'HOUSE'",
        [me.id],
      )).rows as Array<{ lender_id?: string | null }>;
      for (const r of wdRows) if (r.lender_id) charIds.push(String(r.lender_id));
      if (me.welsher_lender && me.welsher_lender !== 'HOUSE') charIds.push(String(me.welsher_lender));
      const gangIds = new Set<string>();
      const ownGang = (await client.query(
        'SELECT gang_id FROM gang_members WHERE character_id=$1 LIMIT 1',
        [me.id],
      )).rows[0]?.gang_id;
      if (ownGang) gangIds.add(String(ownGang));
      const bizRows = (await client.query(
        'SELECT DISTINCT district FROM businesses WHERE character_id=$1',
        [me.id],
      )).rows as Array<{ district?: string | null }>;
      const dists = bizRows.map((r) => String(r.district || 'docks'));
      if (dists.length) {
        const dRows = (await client.query(
          'SELECT DISTINCT holder_gang FROM districts WHERE id = ANY($1::text[]) AND holder_gang IS NOT NULL',
          [dists],
        )).rows as Array<{ holder_gang?: string | null }>;
        for (const d of dRows) if (d.holder_gang) gangIds.add(String(d.holder_gang));
      }
      if (gangIds.size) {
        const bonds = (await client.query(
          "SELECT holder_character, holder_account FROM gang_war_bonds WHERE gang_id = ANY($1::text[]) AND status='active'",
          [[...gangIds]],
        )).rows as Array<{ holder_character?: string | null; holder_account?: string | null }>;
        for (const b of bonds) {
          if (b.holder_character) {
            charIds.push(String(b.holder_character));
          } else if (b.holder_account) {
            const row = (await client.query(
              'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
              [b.holder_account],
            )).rows[0] as { id?: string } | undefined;
            if (row?.id) charIds.push(String(row.id));
          }
        }
      }
      const uniqueIds = [...new Set(charIds.filter(Boolean))].sort();
      for (const cid of uniqueIds) {
        await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        prelockedCharIds.add(cid);
      }
      return null;
    },
  };
}

export function deterministicRefCode(accountId: DomainValue) {
  return 'omr_' + crypto.createHash('sha256').update(String(accountId)).digest('hex').slice(0, 10);
}

export async function ensureRefCode(db: Queryable, accountId: DomainValue) {
  const cur = (await db.query('SELECT ref_code FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  if (cur?.ref_code) return cur.ref_code;
  const code = deterministicRefCode(accountId);
  await db.query('UPDATE account_persistent SET ref_code=$2 WHERE account_id=$1 AND ref_code IS NULL', [accountId, code]);
  const next = (await db.query('SELECT ref_code FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  return next?.ref_code || code;
}

export async function resolveReferralCode(client: PoolClientLike, rawCode: DomainValue, excludeAccountId: DomainValue) {
  const code = cleanText(String(rawCode ?? '')).slice(0, 40).trim();
  if (!code) return null;
  const lookupRefCode = async () => {
    const byCode = (await client.query(
      'SELECT account_id, dynasty_name FROM account_persistent WHERE LOWER(ref_code)=LOWER($1) AND NOT npc_flag AND account_id<>$2 LIMIT 1',
      [code, excludeAccountId],
    )).rows[0];
    if (!byCode) return null;
    const live = (await client.query('SELECT name FROM characters WHERE account_id=$1 AND alive LIMIT 1', [byCode.account_id])).rows[0];
    return { accountId: byCode.account_id, name: live?.name || byCode.dynasty_name || code };
  };
  if (/^omr_/i.test(code)) {
    const refHit = await lookupRefCode();
    if (refHit) return refHit;
  }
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
  return lookupRefCode();
}

export async function recordSyndicateTributeFromTax(client: PoolClientLike, acct: AccountPersistentRecord, tax: DomainValue) {
  const grossTax = Math.max(0, Math.floor(Number(tax) || 0));
  if (!(grossTax >= 10) || !acct?.referred_by || !acct?.ref_paid || acct?.referral_same_ip_hold === true) {
    return { rebate: 0, houseTax: grossTax };
  }
  const rebate = Math.floor(grossTax * CAPO.TRIBUTE_REBATE_BPS / 10000);
  if (!(rebate > 0)) return { rebate: 0, houseTax: grossTax };
  await client.query(
    `INSERT INTO syndicate_tribute (recruiter_account, pending_cash, lifetime_cash, updated_at)
     VALUES ($1, $2, $2, now())
     ON CONFLICT (recruiter_account) DO UPDATE
       SET pending_cash = syndicate_tribute.pending_cash + EXCLUDED.pending_cash,
           lifetime_cash = syndicate_tribute.lifetime_cash + EXCLUDED.lifetime_cash,
           updated_at = now()`,
    [acct.referred_by, rebate],
  );
  await ledger(client, {
    characterId: null,
    currency: 'cash',
    amount: -rebate,
    reason: 'syndicate:accrue',
    counterparty: String(acct.referred_by),
  });
  return { rebate, houseTax: grossTax - rebate };
}

export async function claimSyndicateTribute(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No collecting syndicate tribute from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before collecting tribute.");
  if (safeHoused(ch)) throw new GameError('safe', 'Nobody hands the tribute to a ghost — surface before collecting.');
  if (witproActive(ch)) throw new GameError('witpro', 'Nobody hands the tribute to a ghost in witness protection.');
  const row = (await client.query(
    'SELECT pending_cash, lifetime_cash FROM syndicate_tribute WHERE recruiter_account=$1 FOR UPDATE',
    [h.accountId],
  )).rows[0];
  const pending = Math.max(0, Math.floor(Number(row?.pending_cash || 0)));
  if (pending <= 0) throw new GameError('nothing', 'No syndicate tribute waiting at the desk.');
  await client.query('UPDATE syndicate_tribute SET pending_cash=0, updated_at=now() WHERE recruiter_account=$1', [h.accountId]);
  ch.cash = Number(ch.cash) + pending;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: pending, reason: 'syndicate:rebate' });
  return { ok: true, syndicateClaimed: true, claimed: pending, lifetimeCash: Number(row?.lifetime_cash || pending) };
}

export async function setAgentBuilder(pool: DbPool, accountId: DomainValue, rawBody: DomainValue = {}) {
  const apFlag = (await pool.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  if (!apFlag?.agent_flag) {
    throw new GameError('agent_only', 'Only registered autonomous agent accounts can configure agent builder metadata and policy.');
  }
  const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {};
  let builderName: string | null | undefined;
  if (body.builderName === null) {
    builderName = null;
  } else if (body.builderName !== undefined) {
    if (typeof body.builderName !== 'string') throw new GameError('bad_builder', 'Builder name must be a string.');
    builderName = cleanText(body.builderName).trim().slice(0, 32) || null;
  }
  let framework: string | null | undefined;
  if (body.framework === null) {
    framework = null;
  } else if (body.framework !== undefined) {
    if (typeof body.framework !== 'string') throw new GameError('bad_framework', 'Framework must be a string.');
    framework = cleanText(body.framework).trim().slice(0, 32) || null;
  }
  let builderUrl: string | null | undefined = body.builderUrl === null ? null : undefined;
  if (body.builderUrl !== undefined && body.builderUrl !== null) {
    if (typeof body.builderUrl !== 'string') {
      throw new GameError('bad_url', 'Builder URL must be a valid https:// URL.');
    }
    const trimmedUrl = body.builderUrl.trim();
    if (trimmedUrl === '') {
      builderUrl = null;
    } else {
      let parsed: DomainValue;
      try { parsed = new URL(trimmedUrl); }
      catch { throw new GameError('bad_url', 'Builder URL must be a valid https:// URL.'); }
      if (parsed.protocol !== 'https:' || parsed.href.length > 160) {
        throw new GameError('bad_url', 'Builder URL must use https:// and be at most 160 characters.');
      }
      builderUrl = parsed.href;
    }
  }
  let policy: DomainValue;
  if (body.policy !== undefined) {
    if (typeof body.policy !== 'string' || !AGENT_POLICIES.includes(body.policy)) {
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

export async function createSyndicateWarrant(pool: DbPool, accountId: DomainValue, body: DomainValue = {}, { baseUrl = 'https://www.omerta.fun' }: DomainValue = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new GameError('bad_headline', 'Provide a warrant headline (4–96 chars).');
  }
  const rawKind = body.kind === undefined || body.kind === null || body.kind === '' ? 'crew' : body.kind;
  if (typeof rawKind !== 'string' || !WARRANT_KINDS.includes(rawKind)) {
    throw new GameError('bad_kind', `Warrant kind must be one of: ${WARRANT_KINDS.join(', ')}.`);
  }
  const kind = rawKind;
  if (typeof body.headline !== 'string') {
    throw new GameError('bad_headline', 'Provide a warrant headline (4–96 chars).');
  }
  const headline = cleanText(body.headline).trim().slice(0, 96);
  if (headline.length < 4) throw new GameError('bad_headline', 'Provide a warrant headline (4–96 chars).');
  let targetName: string | null = null;
  if (body.targetName !== undefined && body.targetName !== null && body.targetName !== '') {
    if (typeof body.targetName !== 'string') {
      throw new GameError('bad_target', 'Warrant target name must be a string.');
    }
    targetName = cleanText(body.targetName).trim().slice(0, 24) || null;
  }
  const res = await withCharacter(pool, accountId, async (ch: CharacterRecord, client: PoolClientLike) => {
    if (jailed(ch)) throw new GameError('jailed', 'No issuing syndicate warrants from lockup.');
    if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
    if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before posting a public warrant.');
    if (witproActive(ch)) throw new GameError('witpro', 'No posting syndicate warrants from witness protection.');
    const recentCount = Number((await client.query(
      "SELECT COUNT(*)::int AS n FROM syndicate_warrants WHERE creator_account=$1 AND created_at > now() - interval '24 hours'",
      [accountId],
    )).rows[0]?.n || 0);
    if (recentCount >= 3) {
      throw new GameError('warrant_limit', 'At most 3 syndicate warrants per account every 24 hours.');
    }
    const refCode = await ensureRefCode(client, accountId);
    const id = 'wrn_' + crypto.randomBytes(8).toString('hex');
    await client.query(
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
  });
  return { ok: true, warrant: res.warrant };
}

export async function warrantDossier(pool: DbPool, id: DomainValue) {
  const cleanId = String(id || '');
  if (cleanId.includes('\0')) return { found: false, id: '' };
  const row = (await pool.query('SELECT * FROM syndicate_warrants WHERE id=$1', [cleanId])).rows[0];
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

export function warrantCard(w: DomainValue, ref: DomainValue) {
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

export function warrantPage(w: DomainValue, baseUrl: DomainValue, ref: DomainValue) {
  const useRef = ref || w.refCode || w.creatorName || '';
  const enter = w.found && w.id
    ? `${baseUrl}/?ref=${encodeURIComponent(useRef)}&warrant=${encodeURIComponent(w.id)}&warrantKind=${encodeURIComponent(w.kind || 'crew')}`
    : `${baseUrl}/?ref=${encodeURIComponent(useRef)}`;
  const cardUrl = `${baseUrl}/card/warrant/${encodeURIComponent(w.id || 'unknown')}.png`;
  const title = w.found ? `${w.creatorName} · ${w.headline} | OMERTÀ` : 'Syndicate Warrant | OMERTÀ';
  const desc = w.found
    ? `${w.creatorName}${w.agent ? ' (AI Agent)' : ''} issued a ${w.kind} warrant in OMERTÀ: "${w.headline}". Answer the call on the streets.`
    : 'A noir mafia RPG where humans and autonomous agents run syndicates on one shared ledger.';
  const inline = warrantCard(w.found ? w : { kind: 'crew', headline: 'Answer the Syndicate Call', creatorName: 'The City', creatorLevel: 1 }, useRef);
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta name="theme-color" content="#10150f">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(cardUrl)}"><meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@${esc(SOCIAL_X_HANDLE)}"><meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(cardUrl)}">
<link rel="stylesheet" href="/omerta-ui.css?v=20260826">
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

export async function agentBadgeSvg(pool: DbPool, rawKey: DomainValue) {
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

export async function syndicateBoard(pool: DbPool, accountId: DomainValue, { baseUrl = 'https://www.omerta.fun' }: DomainValue = {}) {
  const refCode = await ensureRefCode(pool, accountId);
  const ap = (await pool.query(
    `SELECT agent_flag, capo_recruits, capo_recruits_at, builder_name, builder_url, agent_framework, agent_policy
       FROM account_persistent WHERE account_id=$1`,
    [accountId],
  )).rows[0] || {};
  const ch = (await pool.query('SELECT * FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] || null;
  const tactics = await tacticalBridgesOf(pool, ch, {});
  const trib = (await pool.query('SELECT pending_cash, lifetime_cash FROM syndicate_tribute WHERE recruiter_account=$1', [accountId])).rows[0] || {};
  const nCapo = effectiveCapoRecruits(ap.capo_recruits, ap.capo_recruits_at);
  const perks = capoPerksOf(nCapo);

  const members = (await pool.query(
    `SELECT r.recruit_account, r.qualified_at, a.agent_flag, a.minted, a.referral_same_ip_hold,
            c.name, c.respect, c.loc, c.alive
       FROM referrals r
       JOIN account_persistent a ON a.account_id = r.recruit_account
       LEFT JOIN characters c ON c.account_id = r.recruit_account AND c.alive
      WHERE r.recruiter_account = $1 AND NOT a.npc_flag`,
    [accountId],
  )).rows;
  const activeAssociates = members.filter((m: DomainValue) => m.agent_flag && m.referral_same_ip_hold !== true && m.alive && levelOf(Number(m.respect || 0)) >= CAPO.MIN_LVL);
  const sightlineMap: DomainRow = {};
  for (const m of members) {
    if (!m.alive || m.referral_same_ip_hold === true || !m.loc) continue;
    sightlineMap[m.loc] = (sightlineMap[m.loc] || 0) + 1;
  }
  const warrants = (await pool.query(
    'SELECT id, kind, headline, target_name, created_at FROM syndicate_warrants WHERE creator_account=$1 ORDER BY created_at DESC LIMIT 10',
    [accountId],
  )).rows.map((w: DomainValue) => ({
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
      roster: activeAssociates.slice(0, 20).map((m: DomainValue) => ({
        name: m.name, level: levelOf(Number(m.respect || 0)), district: m.loc, minted: !!m.minted,
      })),
    },
    sightlines: sightlineMap,
    tactics,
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
  'business_buy', 'business_upgrade', 'territory_collect', 'syndicate_claim', 'crew_create', 'retainer_fulfill',
]);

export const RETAINER_DUTIES = Object.freeze([
  Object.freeze({ id: 'patrol_turf', name: 'District Turf Patrol', summary: 'Sweep a district block and report rival activity.' }),
  Object.freeze({ id: 'run_rounds', name: 'Syndicate Courier Run', summary: 'Haul ledgers and protection envelopes across the ward.' }),
  Object.freeze({ id: 'scout_market', name: 'Shop Liquidity Recon', summary: 'Verify street-goods spreads and dockside warehouse stock.' }),
]);

const RETAINER_DUTY_ALIASES: Record<string, string> = {
  recon: 'scout_market',
  patrol: 'patrol_turf',
  rounds: 'run_rounds',
};

export const retainerDutyOf = (id: DomainValue) => {
  if (typeof id !== 'string') return null;
  const key = RETAINER_DUTY_ALIASES[id] || id;
  return RETAINER_DUTIES.find((d: DomainValue) => d.id === key) || null;
};

export async function hasActivePrecisionLockTool(db: Queryable, accountId: DomainValue, characterId = '') {
  const rows = (await db.query(
    `SELECT i.id, COALESCE(s.remaining, 100) AS remaining
       FROM item_instances i
       LEFT JOIN item_durability_states s ON s.item_id = i.id
      WHERE i.template_id = 'item:precision_lock_tool'
        AND i.state = 'active'
        AND i.definition_hash IS NULL
        AND COALESCE(s.remaining, 100) >= 10
        AND ((i.owner_scope = 'account' AND i.owner_id = $1)
          OR (i.owner_scope = 'character' AND i.owner_id = $2))
      ORDER BY COALESCE(s.remaining, 100) DESC, i.created_at ASC
      LIMIT 5`,
    [accountId, characterId || ''],
  )).rows;
  return rows.some((r: DomainValue) => Number(r.remaining) >= 10);
}

export async function crimeLockForgiveCount(db: Queryable, accountId: DomainValue, characterId = '') {
  const hasTool = await hasActivePrecisionLockTool(db, accountId, characterId);
  let hasRig = false;
  let ironDiscipline = false;
  let hasHairtrigger = false;
  if (characterId) {
    const tact = (await db.query('SELECT wire_rig_until FROM character_tactical_state WHERE actor_id=$1', [String(characterId)])).rows[0];
    hasRig = Boolean(tact?.wire_rig_until && new Date(tact.wire_rig_until).getTime() > Date.now());
    const skillRow = (await db.query(
      "SELECT 1 FROM character_skills WHERE character_id=$1 AND skill_id='doctors_friend' LIMIT 1",
      [String(characterId)],
    )).rows[0];
    if (skillRow && accountId) {
      const acctRow = (await db.query('SELECT clean_streak FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
      ironDiscipline = Number(acctRow?.clean_streak || 0) >= 3;
    }
    const modRow = (await db.query(
      "SELECT qty FROM character_items WHERE character_id=$1 AND item_id='mod_hairtrigger' AND qty > 0 LIMIT 1",
      [String(characterId)],
    )).rows[0];
    hasHairtrigger = Boolean(modRow);
  }
  return (hasTool ? 1 : 0) + (hasRig ? 1 : 0) + (ironDiscipline ? 1 : 0) + (hasHairtrigger ? 1 : 0);
}

export async function districtKeepsakesOf(db: Queryable, accountId: DomainValue, characterId = '') {
  if (!accountId && !characterId) return [];
  const rows = (await db.query(
    `SELECT DISTINCT template_id
       FROM item_instances
      WHERE state = 'active'
        AND definition_hash IS NULL
        AND template_id LIKE 'item:district_%_keepsake'
        AND ((owner_scope = 'account' AND owner_id = $1)
          OR (owner_scope = 'character' AND owner_id = $2))`,
    [accountId || '', characterId || ''],
  )).rows;
  const out: string[] = [];
  for (const r of rows) {
    const m = String(r.template_id || '').match(/^item:district_([a-z0-9_]+)_keepsake$/);
    if (m && DISTRICTS.some((d: DomainValue) => d.id === m[1])) out.push(m[1]);
  }
  return out;
}

function cityIntelKeyForMystery(row: DomainValue) {
  const gid = String(row.graph_id || row.id);
  if (gid.startsWith('timed-case-')) {
    const day = dayOf(new Date(row.updated_at || row.completed_at || Date.now()).getTime());
    return `mystery:${gid}:${day}`;
  }
  return `mystery:${gid}`;
}

function cityIntelKeyForEncounter(row: DomainValue) {
  const sid = String(row.scenario_id || row.id);
  const day = dayOf(new Date(row.completed_at || row.created_at || Date.now()).getTime());
  return `drill:${sid}:${day}`;
}

export async function unclaimedCityIntelCountOf(db: Queryable, accountId: DomainValue, ch: DomainValue) {
  if (!accountId || !ch?.id) return 0;
  const claimedSet = new Set(
    (await db.query('SELECT source_id FROM city_intel_claims WHERE account_id=$1', [accountId])).rows.map((r: DomainValue) => r.source_id),
  );
  const mysteries = (await db.query(
    `SELECT id, graph_id, updated_at, completed_at FROM mystery_instances WHERE authority_account_id=$1 AND status='completed' ORDER BY updated_at DESC, id DESC LIMIT 25`,
    [accountId],
  )).rows;
  const encounters = (await db.query(
    `SELECT id, scenario_id, completed_at, created_at FROM city_encounters WHERE owner_character_id=$1 AND owner_generation=$2 AND status IN ('won', 'truce') ORDER BY completed_at DESC NULLS LAST, created_at DESC, id DESC LIMIT 25`,
    [ch.id, Number(ch.generation || 1)],
  )).rows;
  const seenKeys = new Set<string>();
  let count = 0;
  for (const r of mysteries) {
    const key = cityIntelKeyForMystery(r);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (!claimedSet.has(key) && !claimedSet.has(`mystery:${r.id}`)) count++;
  }
  for (const r of encounters) {
    const key = cityIntelKeyForEncounter(r);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (!claimedSet.has(key) && !claimedSet.has(`encounter:${r.id}`)) count++;
  }
  return count;
}

const FIXTURE_DISTRICT_BY_NPC: Record<string, string> = {
  doc: 'cathedral',
  fixer: 'brick',
  armorer: 'foundry',
  harbor: 'docks',
  cornerman: 'canal',
  madame: 'neon',
};

export async function innerCircleDistrictsOf(db: Queryable, ch: CharacterRecord) {
  if (!ch?.id) return [];
  const out = new Set<string>();
  const favors = await districtFavorsOf(db, String(ch.id), Math.max(1, Math.floor(Number(ch.generation || 1))));
  for (const [dist, fav] of Object.entries(favors)) {
    if (fav >= 3) out.add(dist);
  }
  const tier3Floor = Number(UNDERWORLD.THRESHOLDS?.[2] || 90);
  const fixtures = (await db.query(
    'SELECT npc_id FROM npc_standing WHERE character_id = $1 AND standing >= $2',
    [ch.id, tier3Floor],
  )).rows;
  for (const fx of fixtures) {
    const dist = FIXTURE_DISTRICT_BY_NPC[String(fx.npc_id || '')];
    if (dist) out.add(dist);
  }
  return [...out];
}

export async function tacticalBridgesOf(db: Queryable, ch: DomainValue, owned: DomainValue = {}) {
  if (!ch) {
    return {
      precisionLockTool: false,
      innerCircleDistricts: [],
      drillSharpActive: false,
      drillSharpSeconds: 0,
      getawayCar: null,
      insideTip: null,
      willBusinessKind: null,
      unclaimedCityIntelCount: 0,
      wireRigActive: false,
      wireRigSeconds: 0,
      shadowCloakActive: false,
      shadowCloakSeconds: 0,
      crippledSeconds: 0,
      rattledSeconds: 0,
      ancestorPeakStats: 0,
      districtKeepsakes: [],
    };
  }
  const precisionLockTool = await hasActivePrecisionLockTool(db, ch.account_id, ch.id);
  const innerCircleDistricts = await innerCircleDistrictsOf(db, ch);
  const districtKeepsakes = await districtKeepsakesOf(db, ch.account_id, ch.id);
  const unclaimedCityIntelCount = await unclaimedCityIntelCountOf(db, ch.account_id, ch);
  const tact = (await db.query('SELECT * FROM character_tactical_state WHERE actor_id=$1', [String(ch.id)])).rows[0] || null;
  const nowMs = Date.now();
  const secsLeft = (ts: DomainValue) => ts ? Math.max(0, Math.ceil((new Date(ts).getTime() - nowMs) / 1000)) : 0;
  const wireRigSeconds = secsLeft(tact?.wire_rig_until);
  const shadowCloakSeconds = secsLeft(tact?.cloak_until);
  const crippledSeconds = secsLeft(tact?.crippled_until);
  const rattledSeconds = secsLeft(tact?.rattled_until);
  const sharpSeconds = ch.drill_sharp_until
    ? Math.max(0, Math.ceil((new Date(ch.drill_sharp_until).getTime() - nowMs) / 1000))
    : 0;
  const cars = owned?.cars || (await db.query('SELECT * FROM cars WHERE character_id=$1 AND NOT minted_onchain', [ch.id])).rows;
  const getaway = activeGetawayCar(ch, { cars }, 999);
  const tipActive = hasActiveInsideTip(ch);
  return {
    precisionLockTool,
    innerCircleDistricts,
    drillSharpActive: sharpSeconds > 0,
    drillSharpSeconds: sharpSeconds,
    getawayCar: getaway ? { id: getaway.id, modelId: getaway.model_id, damage: Number(getaway.dmg || 0) } : null,
    insideTip: tipActive ? {
      districtId: ch.inside_tip_district,
      name: districtName(ch.inside_tip_district),
      expiresAt: new Date(ch.inside_tip_until).toISOString(),
    } : null,
    willBusinessKind: ch.will_business_kind || null,
    unclaimedCityIntelCount,
    wireRigActive: wireRigSeconds > 0,
    wireRigSeconds,
    shadowCloakActive: shadowCloakSeconds > 0,
    shadowCloakSeconds,
    crippledSeconds,
    rattledSeconds,
    ancestorPeakStats: Number(tact?.ancestor_peak_stats || 0),
    districtKeepsakes,
  };
}

export async function syndicateRoundsQuote(pool: DbPool, accountId: DomainValue) {
  const ch = (await pool.query('SELECT * FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
  if (!ch) throw new GameError('no_character', 'Create a living character first.');
  const fronts = await businessesOf(pool, ch.id);
  const safeFronts = fronts.filter((f: DomainValue) => !f.raidRisk && !f.cold && f.pending > 0);
  const hotFronts = fronts.filter((f: DomainValue) => f.raidRisk);
  const safeFrontPending = safeFronts.reduce((s: DomainValue, f: DomainValue) => s + Number(f.pending || 0), 0);
  const runnerFee = Math.floor(safeFrontPending * 0.05);
  const trib = (await pool.query('SELECT pending_cash FROM syndicate_tribute WHERE recruiter_account=$1', [accountId])).rows[0];
  const tributePending = Math.max(0, Math.floor(Number(trib?.pending_cash || 0)));
  const gm = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [ch.id])).rows[0];
  let territoryRackets = 0;
  if (gm?.gang_id) {
    territoryRackets = Number((await pool.query('SELECT COUNT(*) AS n FROM territory_rackets WHERE owner_gang=$1', [gm.gang_id])).rows[0]?.n || 0);
  }
  return {
    runnerFeeBps: 500,
    safeFrontCount: safeFronts.length,
    hotFrontCount: hotFronts.length,
    safeFrontPending,
    estimatedRunnerFee: runnerFee,
    tributePending,
    familyId: gm?.gang_id || null,
    territoryRackets,
    canSweep: !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch) && !ch.indicted_at && (safeFrontPending > 0 || tributePending > 0 || territoryRackets > 0),
  };
}

async function collectSafeTerritory(
  ch: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  prelockedCharIds: ReadonlySet<string> | null = null,
) {
  if (!h.owned?.gangId) return { collected: 0, kickback: 0, skippedHot: 0 };
  const g = (await client.query('SELECT treasury, charter FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) return { collected: 0, kickback: 0, skippedHot: 0 };
  const member = (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [h.owned.gangId, ch.id],
  )).rows[0];
  if (!member) return { collected: 0, kickback: 0, skippedHot: 0 };
  const rackets = (await client.query(
    'SELECT * FROM territory_rackets WHERE owner_gang=$1 ORDER BY district_id FOR UPDATE',
    [h.owned.gangId],
  )).rows;
  if (!rackets.length) return { collected: 0, kickback: 0, skippedHot: 0 };
  const terrView = await territoryOf(client, h.owned.gangId);
  const viewByDist = new Map<string, DomainValue>(terrView.map((v: DomainValue) => [String(v.district), v]));
  const synActive = Boolean(syndicateOf(rackets));
  let total = 0;
  let skippedHot = 0;
  for (const r of rackets) {
    const view = viewByDist.get(String(r.district_id));
    if (!view || view.cold) continue;
    if (view.raidRisk || Number(view.scrutiny || 0) >= CONSTANTS.TERRITORY_RAID_THRESHOLD || Number(r.scrutiny) >= CONSTANTS.TERRITORY_RAID_THRESHOLD) {
      skippedHot++;
      continue;
    }
    const effScr = Math.max(0, Math.min(CONSTANTS.TERRITORY_SCRUTINY_CAP, Number(view.scrutiny || 0)));
    const rawInc = Math.max(0, Math.floor(Number(view.pending || 0)));
    const inc = synActive ? Math.floor(rawInc * 1.15) : rawInc;
    if (inc > 0) {
      total += inc;
      if (synActive) {
        await client.query(
          'UPDATE territory_rackets SET last_income_at=now(), scrutiny = LEAST($2, $3 + 5), scrutiny_at=now() WHERE district_id=$1',
          [r.district_id, CONSTANTS.TERRITORY_SCRUTINY_CAP, effScr],
        );
      } else {
        await client.query(
          'UPDATE territory_rackets SET last_income_at=now(), scrutiny=$2, scrutiny_at=now() WHERE district_id=$1',
          [r.district_id, effScr],
        );
      }
    } else {
      await client.query('UPDATE territory_rackets SET scrutiny=$2, scrutiny_at=now() WHERE district_id=$1', [r.district_id, effScr]);
    }
  }
  if (total <= 0) return { collected: 0, kickback: 0, skippedHot };
  await client.query(
    'UPDATE gangs SET treasury = treasury + $2, territory_earned = territory_earned + $2 WHERE id=$1',
    [h.owned.gangId, total],
  );
  await h.ledger(client, { currency: 'cash', amount: total, reason: 'territory:income', counterparty: h.owned.gangId });
  const bondServiced = await serviceGangWarBonds(client, h.owned.gangId, total, h.ledger, ch, prelockedCharIds);
  const kickbackCap = 250_000 * Math.max(1, rackets.length);
  const kickback = Math.min(Math.floor(total * 0.05), kickbackCap);
  if (kickback > 0) {
    ch.cash = Number(ch.cash) + kickback;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: kickback, reason: 'territory:kickback', counterparty: h.owned.gangId });
  }
  if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) + total - bondServiced;
  return { collected: total, kickback, skippedHot };
}

export async function collectAllPassive(
  ch: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  helpers: {
    collectKitchen: (c: CharacterRecord, cl: PoolClientLike, ctx: ActionContext) => Promise<DomainValue>;
    collectSov: (c: CharacterRecord, cl: PoolClientLike, ctx: ActionContext) => Promise<{ income?: number }>;
    prelockedCharIds?: ReadonlySet<string> | null;
  },
) {
  if (jailed(ch)) throw new GameError('jailed', 'Cannot collect empire income from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Recover at the hospital before collecting.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before collecting.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot collect while under marshal protection.');
  let fronts = 0;
  let territory = 0;
  let tribute = 0;
  let kitchenBatches = 0;
  let sov = 0;
  const prelocked = helpers.prelockedCharIds || null;
  if (!ch.indicted_at) {
    await client.query('SAVEPOINT collect_all_fronts');
    try {
      const fr = await sweepSafeBusinesses(ch, client, h, { safeOnly: true, prelockedCharIds: prelocked });
      fronts = Number(fr?.collected || 0);
      await client.query('RELEASE SAVEPOINT collect_all_fronts');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK TO SAVEPOINT collect_all_fronts').catch(() => {});
      if (e instanceof GameError && (e.code === 'contention' || e.code === 'again')) throw e;
    }
    if (h.owned?.gangId) {
      await client.query('SAVEPOINT collect_all_territory');
      try {
        const tr = await collectSafeTerritory(ch, client, h, prelocked);
        territory = Number(tr?.collected || 0);
        await client.query('RELEASE SAVEPOINT collect_all_territory');
      } catch (e: DomainValue) {
        await client.query('ROLLBACK TO SAVEPOINT collect_all_territory').catch(() => {});
        if (e instanceof GameError && (e.code === 'contention' || e.code === 'again')) throw e;
      }
      await client.query('SAVEPOINT collect_all_sov');
      try {
        const sr = await helpers.collectSov(ch, client, h);
        sov = Number(sr?.income || 0);
        await client.query('RELEASE SAVEPOINT collect_all_sov');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT collect_all_sov').catch(() => {});
      }
    }
  }
  await client.query('SAVEPOINT collect_all_tribute');
  try {
    const tribRes = await claimSyndicateTribute(ch, client, h);
    tribute = Number(tribRes?.claimed || 0);
    await client.query('RELEASE SAVEPOINT collect_all_tribute');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT collect_all_tribute').catch(() => {});
  }
  for (let i = 0; i < 10; i++) {
    const hasReadyBatch = (await client.query(
      'SELECT 1 FROM batches WHERE character_id=$1 AND done_at <= now() LIMIT 1',
      [ch.id],
    )).rows.length > 0;
    if (!hasReadyBatch) break;
    await client.query('SAVEPOINT collect_all_kitchen');
    try {
      await helpers.collectKitchen(ch, client, h);
      kitchenBatches++;
      await client.query('RELEASE SAVEPOINT collect_all_kitchen');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT collect_all_kitchen').catch(() => {});
      break;
    }
  }
  const totalCash = fronts + territory + tribute + sov;
  const anythingCollected = totalCash > 0 || kitchenBatches > 0;
  return {
    ok: true,
    op: 'collect_all',
    fronts,
    territory,
    tribute,
    sov,
    kitchenBatches,
    totalCash,
    anythingCollected,
  };
}

export async function runSyndicateRounds(
  ch: CharacterRecord,
  client: PoolClientLike,
  h: ActionContext,
  opts: DomainValue = {},
  internalOpts: { skipPadUpkeep?: boolean; prelockedCharIds?: ReadonlySet<string> | null } = {},
) {
  if (jailed(ch)) throw new GameError('jailed', 'No runner dispatches from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before sending a runner.");
  if (safeHoused(ch)) throw new GameError('safe', 'Nobody hands the take to a ghost — surface before sending a runner.');
  if (witproActive(ch)) throw new GameError('witpro', 'Nobody hands the take to a ghost in witness protection.');
  if (ch.indicted_at) throw new GameError('indicted', 'The Bureau froze your fronts under indictment — settle the indictment before running rounds.');
  const safeOnly = opts.safeOnly !== false;
  const prelocked = internalOpts.prelockedCharIds || null;
  const frontCtx = internalOpts.skipPadUpkeep && h?.acct
    ? { ...h, acct: { ...h.acct, made_until: null } }
    : h;
  const frontRes = await sweepSafeBusinesses(ch, client, frontCtx, { safeOnly, prelockedCharIds: prelocked });
  const businessCollected = Number(frontRes.collected || 0);

  let tributeClaimed = 0;
  const tribRow = (await client.query(
    'SELECT pending_cash FROM syndicate_tribute WHERE recruiter_account=$1 FOR UPDATE',
    [h.accountId],
  )).rows[0];
  const pendingTrib = Math.max(0, Math.floor(Number(tribRow?.pending_cash || 0)));
  if (pendingTrib > 0) {
    await client.query('UPDATE syndicate_tribute SET pending_cash=0, updated_at=now() WHERE recruiter_account=$1', [h.accountId]);
    ch.cash = Number(ch.cash) + pendingTrib;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: pendingTrib, reason: 'syndicate:rebate' });
    tributeClaimed = pendingTrib;
  }

  let territoryCollected = 0;
  let territoryKickback = 0;
  let skippedHotTerritory = 0;
  if (h.owned?.gangId) {
    const terrRes: DomainValue = safeOnly
      ? await collectSafeTerritory(ch, client, h, prelocked)
      : await collectTerritory(ch, client, h, prelocked);
    territoryCollected = Number(terrRes.collected || 0);
    territoryKickback = Number(terrRes.kickback || 0);
    skippedHotTerritory = Number(terrRes.skippedHot || 0);
  }

  const runnerFee = Math.min(Math.floor(businessCollected * 0.05), Math.max(0, Math.floor(Number(ch.cash))));
  if (runnerFee > 0) {
    ch.cash = Number(ch.cash) - runnerFee;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -runnerFee, reason: 'syndicate:rounds:fee' });
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [runnerFee]);
  }

  return {
    ok: true,
    collect: 'rounds',
    businessCollected,
    tributeClaimed,
    territoryCollected,
    territoryKickback,
    runnerFee,
    netPersonal: businessCollected + tributeClaimed + territoryKickback - runnerFee,
    skippedHot: Number(frontRes.skippedHot || 0) + skippedHotTerritory,
  };
}

async function tailDetectionSources(
  db: DomainValue,
  ch: DomainValue,
  owned: DomainValue,
  preloaded?: { innerCircleDistricts?: string[]; spouseAccountId?: string | null },
) {
  const sources: DomainValue[] = [];
  const equippedGear = Array.isArray(owned?.equippedGear) ? owned.equippedGear : activeGearOf(owned?.gear || [], ch.gear_loadout, 3);
  const cunning = effStat(Number(ch.cunning || 0), 'cunning', owned?.assets || [], equippedGear);
  if (cunning >= 25) sources.push('cunning');
  if (wireActive(ch)) sources.push('wire');
  const innerDistricts = Array.isArray(preloaded?.innerCircleDistricts)
    ? preloaded.innerCircleDistricts
    : await innerCircleDistrictsOf(db, ch);
  if (innerDistricts.includes(ch.loc)) sources.push('informant');
  if (ch.account_id) {
    const spouseAcct = preloaded && 'spouseAccountId' in preloaded
      ? (preloaded.spouseAccountId || null)
      : await marriedPartnerAccount(db, ch.account_id);
    if (spouseAcct) {
      const sp = (await db.query('SELECT loc, wire_until FROM characters WHERE account_id=$1 AND alive LIMIT 1', [spouseAcct])).rows[0];
      if (sp && (wireActive(sp) || sp.loc === ch.loc)) sources.push('spouse_wire');
    }
    const adv = await activeDynastyConsigliereOf(db, ch.account_id);
    if (adv) sources.push('consigliere');
  }
  return sources;
}

export async function manhuntBoard(
  pool: DomainValue,
  accountId: DomainValue,
  preloaded?: { ch?: DomainValue; owned?: DomainValue; innerCircleDistricts?: string[]; spouseAccountId?: string | null },
) {
  const ch = preloaded?.ch
    || (await pool.query('SELECT * FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
  if (!ch) throw new GameError('no_character', 'Create a living character first.');
  let ownedCtx = preloaded?.owned;
  if (!ownedCtx) {
    const assets = (await pool.query('SELECT asset_id FROM character_assets WHERE character_id=$1', [ch.id])).rows.map((r: DomainValue) => r.asset_id);
    const gear = (await pool.query('SELECT gear_id FROM account_gear WHERE account_id=$1 AND NOT minted_onchain AND NOT listed', [ch.account_id])).rows.map((r: DomainValue) => r.gear_id);
    const guns = (await pool.query('SELECT gun_id FROM character_guns WHERE character_id=$1', [ch.id])).rows.map((r: DomainValue) => r.gun_id);
    ownedCtx = { assets, gear, guns };
  }
  const sources = await tailDetectionSources(pool, ch, ownedCtx, preloaded);
  if (!sources.length) {
    return {
      tailDetection: false,
      sources: [],
      activeTails: [],
      consigliereAlert: false,
      evadeCost: 10000,
      decoyCost: 15000,
      hint: 'Reach 25 cunning, subscribe to The Wire, appoint a Dynasty Consigliere, or earn Favor 3 with a local district resident to spot incoming tails.',
    };
  }
  const baseSearchMs = Number.isFinite(Number(process.env.SEARCH_MS)) && Number(process.env.SEARCH_MS) > 0
    ? Number(process.env.SEARCH_MS)
    : CONSTANTS.SEARCH_MS;
  const rows = (await pool.query(
    `SELECT s.hunter, s.started_at, s.evaded, s.decoy_armed, c.path AS hunter_path, c.respect AS hunter_respect
       FROM searches s
       JOIN characters c ON c.id = s.hunter AND c.alive
      WHERE s.target = $1
      ORDER BY s.started_at ASC`,
    [ch.id],
  )).rows.filter((r: DomainValue) => {
    if (r.hunter_path === 'shadow' && levelOf(Number(r.hunter_respect || 0)) >= 25) {
      const elapsedMs = Date.now() - new Date(r.started_at).getTime();
      if (elapsedMs < baseSearchMs * 0.65) return false;
    }
    return true;
  });
  return {
    tailDetection: true,
    sources,
    consigliereAlert: sources.includes('consigliere') && rows.length > 0,
    evadeCost: 10000,
    decoyCost: 15000,
    hint: null,
    activeTails: rows.map((r: DomainValue) => ({
      tailId: 'tail_' + crypto.createHash('sha256').update(`${ch.id}:${r.hunter}`).digest('hex').slice(0, 10),
      elapsedMinutes: Math.max(0, Math.floor((Date.now() - new Date(r.started_at).getTime()) / 60000)),
      evaded: !!r.evaded,
      decoyArmed: !!r.decoy_armed,
    })),
  };
}

export async function evadeManhunt(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const EVADE_ENERGY = 15, EVADE_CASH = 10000;
  if (jailed(ch)) throw new GameError('jailed', "Can't burn a tail from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You're already off-grid in a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're already off-grid in witness protection.");
  const sources = await tailDetectionSources(client, ch, h.owned);
  if (!sources.length) throw new GameError('blind', 'You have no eyes on a tail — raise cunning to 25, tap The Wire, or build Favor 3 locally.');
  if (Number(ch.energy) < EVADE_ENERGY) throw new GameError('energy', `Burning a tail takes ${EVADE_ENERGY} energy.`);
  if (Number(ch.cash) < EVADE_CASH) throw new GameError('cash', `Bribes and a switch-car cost ${usd(EVADE_CASH)}.`);
  const baseSearchMs = Number.isFinite(Number(process.env.SEARCH_MS)) && Number(process.env.SEARCH_MS) > 0
    ? Number(process.env.SEARCH_MS)
    : CONSTANTS.SEARCH_MS;
  const candidates = (await client.query(
    `SELECT s.hunter, s.started_at, c.path AS hunter_path, c.respect AS hunter_respect
       FROM searches s
       JOIN characters c ON c.id = s.hunter AND c.alive
      WHERE s.target=$1 AND NOT s.evaded
      ORDER BY s.started_at ASC
      FOR UPDATE OF s`,
    [ch.id],
  )).rows.filter((r: DomainValue) => {
    if (r.hunter_path === 'shadow' && levelOf(Number(r.hunter_respect || 0)) >= 25) {
      const elapsedMs = Date.now() - new Date(r.started_at).getTime();
      if (elapsedMs < baseSearchMs * 0.65) return false;
    }
    return true;
  });
  const row = candidates[0];
  if (!row) throw new GameError('no_tail', 'No un-evaded tail is currently locked onto your trail.');
  const shiftMs = Math.floor(baseSearchMs * 0.45);
  const baseTime = Math.max(new Date(row.started_at).getTime(), Date.now() - baseSearchMs);
  const nextStart = new Date(baseTime + shiftMs);
  await client.query('UPDATE searches SET started_at=$2, evaded=true WHERE hunter=$1', [row.hunter, nextStart]);
  ch.energy = Number(ch.energy) - EVADE_ENERGY;
  ch.cash = Number(ch.cash) - EVADE_CASH;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -EVADE_CASH, reason: 'syndicate:evade' });
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [EVADE_CASH]);
  return { ok: true, evaded: true, delayedSeconds: Math.round(shiftMs / 1000), cost: EVADE_CASH };
}

export async function armManhuntDecoy(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const DECOY_ENERGY = 10, DECOY_CASH = 15000;
  if (jailed(ch)) throw new GameError('jailed', "Can't stage a decoy from lockup.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You're already off-grid in a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're already off-grid in witness protection.");
  const sources = await tailDetectionSources(client, ch, h.owned);
  if (!sources.length) throw new GameError('blind', 'You have no eyes on a tail — raise cunning to 25, tap The Wire, or build Favor 3 locally.');
  if (Number(ch.energy) < DECOY_ENERGY) throw new GameError('energy', `Staging a decoy takes ${DECOY_ENERGY} energy.`);
  if (Number(ch.cash) < DECOY_CASH) throw new GameError('cash', `A stand-in car and dummy drop cost ${usd(DECOY_CASH)}.`);
  const baseSearchMs = Number.isFinite(Number(process.env.SEARCH_MS)) && Number(process.env.SEARCH_MS) > 0
    ? Number(process.env.SEARCH_MS)
    : CONSTANTS.SEARCH_MS;
  const candidates = (await client.query(
    `SELECT s.hunter, s.started_at, c.path AS hunter_path, c.respect AS hunter_respect
       FROM searches s
       JOIN characters c ON c.id = s.hunter AND c.alive
      WHERE s.target=$1 AND NOT s.decoy_armed
      ORDER BY s.started_at ASC
      FOR UPDATE OF s`,
    [ch.id],
  )).rows.filter((r: DomainValue) => {
    if (r.hunter_path === 'shadow' && levelOf(Number(r.hunter_respect || 0)) >= 25) {
      const elapsedMs = Date.now() - new Date(r.started_at).getTime();
      if (elapsedMs < baseSearchMs * 0.65) return false;
    }
    return true;
  });
  const row = candidates[0];
  if (!row) throw new GameError('no_tail', 'No un-decoyed tail is currently tracking you.');
  await client.query('UPDATE searches SET decoy_armed=true WHERE hunter=$1', [row.hunter]);
  ch.energy = Number(ch.energy) - DECOY_ENERGY;
  ch.cash = Number(ch.cash) - DECOY_CASH;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -DECOY_CASH, reason: 'syndicate:decoy' });
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [DECOY_CASH]);
  return { ok: true, decoyArmed: true, firepowerReductionPct: 25, cost: DECOY_CASH };
}

export async function setUnderworldWill(ch: CharacterRecord, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (kind === 'trust') {
    await client.query('UPDATE characters SET will_business_kind=$2 WHERE id=$1', [ch.id, 'trust']);
    ch.will_business_kind = 'trust';
    return {
      ok: true,
      willRegistered: true,
      kind: 'trust',
      name: 'Bloodline Trust & Charter',
      kindName: 'Bloodline Trust & Charter',
      tier: 0,
      successionTax: 0,
      trustRateBps: 3000,
      trustCapCash: 250000,
    };
  }
  if (!isMade(h.acct) && levelOf(Number(ch.respect)) < 12) {
    throw new GameError('level', 'Reach level 12 or become a Made Man to register a front in your Will (or seal a Bloodline Trust at any level).');
  }
  const cat = businessOf(kind);
  if (!cat) throw new GameError('bad_business', 'No such front kind.');
  const owned = (await client.query('SELECT tier FROM businesses WHERE character_id=$1 AND kind=$2', [ch.id, kind])).rows[0];
  if (!owned) throw new GameError('not_yours', `You must own ${art(cat.name)} to name it in your Will.`);
  const tier = businessTierOf(kind, owned.tier);
  const successionTax = Math.floor((tier?.cost || 0) * 0.25);
  await client.query('UPDATE characters SET will_business_kind=$2 WHERE id=$1', [ch.id, kind]);
  ch.will_business_kind = kind;
  return { ok: true, willRegistered: true, kind, name: cat.name, kindName: cat.name, tier: Number(owned.tier), successionTax, trustRateBps: 3000, trustCapCash: 250000 };
}

export async function clearUnderworldWill(ch: CharacterRecord, client: PoolClientLike) {
  await client.query('UPDATE characters SET will_business_kind=NULL WHERE id=$1', [ch.id]);
  ch.will_business_kind = null;
  return { ok: true, willCleared: true, kind: null, name: null };
}

async function resolveTargetAgent(client: Queryable, rawTarget: DomainValue, selfAccountId: DomainValue) {
  if (rawTarget === undefined || rawTarget === null || rawTarget === '') {
    return { accountId: null as string | null, name: null as string | null };
  }
  if (typeof rawTarget !== 'string') {
    throw new GameError('bad_agent', 'Named target must be an active registered autonomous agent.');
  }
  const needle = cleanText(rawTarget).trim().slice(0, 64);
  if (!needle) return { accountId: null as string | null, name: null as string | null };
  const found = (await client.query(
    `SELECT ap.account_id, ap.agent_flag, ap.ref_code, c.name AS char_name
       FROM account_persistent ap
       JOIN accounts a ON a.id = ap.account_id AND a.status <> 'banned'
       JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE ap.account_id = $1
         OR LOWER(COALESCE(ap.ref_code, '')) = LOWER($1)
         OR c.id = $1
         OR LOWER(COALESCE(c.name, '')) = LOWER($1)
      ORDER BY c.created_at DESC
      LIMIT 1`,
    [needle],
  )).rows[0];
  if (found && String(found.account_id) === String(selfAccountId)) {
    throw new GameError('self', 'You cannot direct a syndicate retainer to yourself.');
  }
  if (!found || !found.agent_flag) {
    throw new GameError('bad_agent', 'Named target must be an active registered autonomous agent.');
  }
  return {
    accountId: String(found.account_id),
    name: String(found.char_name || found.ref_code || found.account_id),
  };
}

export async function retainerBoard(pool: DbPool, accountId: DomainValue) {
  const staleCutoff = new Date(Date.now() - 30 * 60 * 1000);
  const open = (await pool.query(
    `SELECT id, employer_account, employer_name, gang_id, duty, district, reward, vig, status,
            target_agent_account, target_agent_name, created_at
       FROM agent_retainers
      WHERE status = 'open'
        AND (target_agent_account IS NULL
             OR target_agent_account = $1
             OR employer_account = $1
             OR created_at <= $2)
      ORDER BY reward DESC, created_at DESC
      LIMIT 40`,
    [accountId || '', staleCutoff],
  )).rows;
  const mine = accountId ? (await pool.query(
    `SELECT id, employer_account, employer_name, gang_id, duty, district, reward, vig, status,
            agent_name, target_agent_account, target_agent_name, created_at, completed_at
       FROM agent_retainers
      WHERE employer_account = $1 OR agent_account = $1 OR target_agent_account = $1
      ORDER BY created_at DESC
      LIMIT 25`,
    [accountId],
  )).rows : [];
  const livingAgents = (await pool.query(
    `SELECT ap.account_id, c.name, c.loc, c.respect
       FROM account_persistent ap
       JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE ap.agent_flag = true AND NOT ap.npc_flag`,
  )).rows;
  const completedRows = (await pool.query(
    `SELECT agent_account, duty, COUNT(*)::int AS n
       FROM agent_retainers
      WHERE status = 'completed' AND agent_account IS NOT NULL
      GROUP BY agent_account, duty`,
  )).rows;
  const dutyStats = new Map<string, { total: number; topDuty: string | null; topCount: number }>();
  for (const cr of completedRows) {
    const aid = String(cr.agent_account);
    const cur = dutyStats.get(aid) || { total: 0, topDuty: null, topCount: 0 };
    const n = Number(cr.n || 0);
    cur.total += n;
    if (n > cur.topCount) {
      cur.topCount = n;
      cur.topDuty = String(cr.duty);
    }
    dutyStats.set(aid, cur);
  }
  const agentRoster = livingAgents
    .map((a: DomainValue) => {
      const st = dutyStats.get(String(a.account_id)) || { total: 0, topDuty: null, topCount: 0 };
      return {
        accountId: String(a.account_id),
        name: String(a.name),
        completedRetainers: st.total,
        topDuty: st.topDuty,
        district: String(a.loc || 'docks'),
        _respect: Number(a.respect || 0),
      };
    })
    .sort((a: DomainValue, b: DomainValue) => b.completedRetainers - a.completedRetainers || b._respect - a._respect || a.name.localeCompare(b.name))
    .slice(0, 12)
    .map(({ _respect, ...rest }: DomainValue) => rest);
  const nowMs = Date.now();
  const mapRow = (r: DomainValue) => ({
    id: r.id,
    employerName: r.employer_name,
    isMine: r.employer_account === accountId,
    gangId: r.gang_id || null,
    dutyId: r.duty,
    dutyName: retainerDutyOf(r.duty)?.name || r.duty,
    districtId: r.district,
    districtName: districtName(r.district),
    reward: Number(r.reward),
    vig: Number(r.vig),
    status: r.status,
    agentName: r.agent_name || null,
    targetAgentAccount: r.target_agent_account || null,
    targetAgentName: r.target_agent_name || null,
    directedActive: Boolean(r.target_agent_account && (nowMs - new Date(r.created_at).getTime() < 30 * 60 * 1000)),
    createdAt: r.created_at,
    completedAt: r.completed_at || null,
  });
  const kpiRow = accountId ? (await pool.query(
    `SELECT COUNT(*)::int AS total_posted,
            COUNT(*) FILTER (WHERE status = 'completed')::int AS total_completed,
            COUNT(*) FILTER (WHERE status = 'open')::int AS total_open,
            COUNT(*) FILTER (WHERE status = 'paused')::int AS total_paused,
            COUNT(*) FILTER (WHERE status = 'cancelled')::int AS total_cancelled,
            COALESCE(SUM(reward) FILTER (WHERE status = 'completed'), 0) AS escrow_completed,
            COALESCE(SUM(reward) FILTER (WHERE status IN ('open', 'paused')), 0) AS escrow_active,
            COALESCE(SUM(vig), 0) AS vig_paid,
            COALESCE(AVG(EXTRACT(EPOCH FROM (completed_at - created_at)) / 60.0) FILTER (WHERE status = 'completed' AND completed_at IS NOT NULL), 0) AS avg_minutes
       FROM agent_retainers
      WHERE employer_account = $1`,
    [accountId],
  )).rows[0] : null;
  const kpi = {
    totalPosted: Number(kpiRow?.total_posted || 0),
    totalCompleted: Number(kpiRow?.total_completed || 0),
    totalOpen: Number(kpiRow?.total_open || 0),
    totalPaused: Number(kpiRow?.total_paused || 0),
    totalCancelled: Number(kpiRow?.total_cancelled || 0),
    escrowCompleted: Math.round(Number(kpiRow?.escrow_completed || 0)),
    escrowActive: Math.round(Number(kpiRow?.escrow_active || 0)),
    vigPaid: Math.round(Number(kpiRow?.vig_paid || 0)),
    avgFulfillMinutes: Math.round(Number(kpiRow?.avg_minutes || 0) * 10) / 10,
  };
  return {
    duties: RETAINER_DUTIES,
    vigBps: 500,
    minReward: 5000,
    maxReward: 500000,
    open: open.map(mapRow),
    mine: mine.map(mapRow),
    agentRoster,
    kpi,
  };
}

export async function postAgentRetainer(ch: CharacterRecord, body: DomainValue = {}, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No posting syndicate retainers from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before posting retainers.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before escrowing street retainers.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before escrowing street retainers.');
  if (ch.indicted_at) throw new GameError('indicted', 'Cannot escrow cash into agent retainers while under federal RICO indictment — settle your case first.');
  const duty = retainerDutyOf(body.duty);
  if (!duty) throw new GameError('bad_duty', `Supported duties: ${RETAINER_DUTIES.map((d: DomainValue) => d.id).join(', ')}.`);
  const dist = DISTRICTS.find((d: DomainValue) => d.id === (body.district || ch.loc));
  if (!dist) throw new GameError('bad_district', 'Choose a valid city district.');
  const target = await resolveTargetAgent(client, body?.targetAgent, h.accountId);
  if (typeof body.reward === 'boolean' || body.reward === null || body.reward === undefined || body.reward === '') {
    throw new GameError('amount', `Retainer reward must be between ${usd(5000)} and ${usd(500000)}.`);
  }
  const reward = typeof body.reward === 'number' ? body.reward : Number(body.reward);
  if (!Number.isSafeInteger(reward) || reward < 5000 || reward > 500000) {
    throw new GameError('amount', `Retainer reward must be a whole integer between ${usd(5000)} and ${usd(500000)}.`);
  }
  const vig = Math.ceil(reward * 0.05);
  let batches = 1;
  if (body.batches !== undefined && body.batches !== null && body.batches !== '') {
    if (typeof body.batches === 'boolean') {
      throw new GameError('amount', 'Retainer batches must be a whole integer between 1 and 3.');
    }
    const parsedBatches = typeof body.batches === 'number' ? body.batches : Number(body.batches);
    if (!Number.isSafeInteger(parsedBatches) || parsedBatches < 1 || parsedBatches > 3) {
      throw new GameError('amount', 'Retainer batches must be a whole integer between 1 and 3.');
    }
    batches = parsedBatches;
  }
  const total = (reward + vig) * batches;
  if (Number(ch.cash) < total) {
    throw new GameError('cash', `Posting ${batches === 1 ? 'that retainer' : `${batches} standing retainers`} requires ${usd(total)} (${usd(reward * batches)} escrow + ${usd(vig * batches)} house vig).`);
  }
  ch.cash = Number(ch.cash) - total;
  const ids: string[] = [];
  for (let i = 0; i < batches; i++) {
    const rid = crypto.randomUUID();
    ids.push(rid);
    await client.query(
      `INSERT INTO agent_retainers
         (id, employer_account, employer_character, employer_name, gang_id, duty, district, reward, vig, status, target_agent_account, target_agent_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'open',$10,$11)`,
      [rid, h.accountId, ch.id, ch.name, h.owned?.gangId || null, duty.id, dist.id, reward, vig, target.accountId, target.name],
    );
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -reward, reason: 'syndicate:retainer:post' });
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -vig, reason: 'syndicate:retainer:vig' });
  }
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [vig * batches]);
  return {
    ok: true,
    id: ids[0],
    ids,
    batches,
    dutyId: duty.id,
    name: duty.name,
    districtId: dist.id,
    districtName: dist.name,
    reward,
    vig,
    totalEscrow: reward * batches,
    totalVig: vig * batches,
    targetAgentAccount: target.accountId,
    targetAgentName: target.name,
  };
}

export async function cancelAgentRetainer(ch: CharacterRecord, retainerId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No cancelling syndicate retainers from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before managing retainers.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before managing street retainers.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before managing street retainers.');
  const cleanId = rejectNulId(retainerId, 'not_yours', 'No such retainer under your living character.');
  const row = (await client.query('SELECT * FROM agent_retainers WHERE id=$1 FOR UPDATE', [cleanId])).rows[0];
  if (!row || row.employer_account !== h.accountId || (row.employer_character && row.employer_character !== ch.id)) {
    throw new GameError('not_yours', 'No such retainer under your living character.');
  }
  if (row.status !== 'open' && row.status !== 'paused') throw new GameError('closed', 'That retainer is no longer open or paused.');
  const reward = Number(row.reward);
  await client.query("UPDATE agent_retainers SET status='cancelled', completed_at=now() WHERE id=$1", [cleanId]);
  ch.cash = Number(ch.cash) + reward;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: reward, reason: 'syndicate:retainer:cancel' });
  return { ok: true, retainerCancelled: true, id: cleanId, refunded: reward };
}

export async function togglePauseAgentRetainer(ch: CharacterRecord, retainerId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No pausing syndicate retainers from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before managing retainers.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before managing street retainers.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before managing street retainers.');
  if (ch.indicted_at) throw new GameError('indicted', 'Cannot pause or toggle agent retainers while under federal RICO indictment — settle your case first.');
  const cleanId = rejectNulId(retainerId, 'not_yours', 'No such retainer under your living character.');
  const row = (await client.query('SELECT * FROM agent_retainers WHERE id=$1 FOR UPDATE', [cleanId])).rows[0];
  if (!row || row.employer_account !== h.accountId || (row.employer_character && row.employer_character !== ch.id)) {
    throw new GameError('not_yours', 'No such retainer under your living character.');
  }
  if (row.status !== 'open' && row.status !== 'paused') {
    throw new GameError('closed', 'Only open or paused retainers can be toggled.');
  }
  const nextStatus = row.status === 'open' ? 'paused' : 'open';
  await client.query('UPDATE agent_retainers SET status=$2 WHERE id=$1', [cleanId, nextStatus]);
  return {
    ok: true,
    id: cleanId,
    status: nextStatus,
    retainerPaused: nextStatus === 'paused',
  };
}

export async function fulfillAgentRetainer(
  ch: CharacterRecord,
  retainerId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelocked?: ReadonlySet<string> | null,
) {
  const DUTY_ENERGY = 10;
  if (!h.acct?.agent_flag) {
    throw new GameError('agent_only', 'Only registered autonomous agent accounts can fulfill agent retainers.');
  }
  if (jailed(ch)) throw new GameError('jailed', 'No fulfilling retainers from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "Can't work a street retainer from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "Can't work a street retainer from witness protection.");
  if (Number(ch.energy) < DUTY_ENERGY) throw new GameError('energy', `Fulfilling a retainer takes ${DUTY_ENERGY} energy.`);
  const cleanId = rejectNulId(retainerId, 'closed', 'That retainer has already been claimed or closed.');
  const row = (await client.query('SELECT * FROM agent_retainers WHERE id=$1 FOR UPDATE', [cleanId])).rows[0];
  if (!row || row.status !== 'open') throw new GameError('closed', 'That retainer has already been claimed or closed.');
  if (row.employer_account === h.accountId) throw new GameError('self', 'You cannot fulfill your own retainer.');
  if (row.employer_character) await assertNotBleeding(client, row.employer_character, "They're bleeding out — wait until the street settles.");
  if (row.target_agent_account && row.target_agent_account !== ch.account_id
    && (Date.now() - new Date(row.created_at).getTime() < 30 * 60 * 1000)) {
    throw new GameError('directed_retainer', 'This retainer is reserved for a named syndicate agent.');
  }
  if (ch.loc !== row.district) {
    throw new GameError('district', `Travel to ${districtName(row.district)} to fulfill this retainer.`, { district: row.district });
  }
  const reward = Number(row.reward);
  const duty = retainerDutyOf(row.duty);
  const dutyId = duty?.id || row.duty;
  const updatesEmployerChar = dutyId !== 'patrol_turf' && dutyId !== 'run_rounds';
  const empPeek = (await client.query(
    `SELECT c.id, c.inside_tip_district, c.inside_tip_until, COALESCE(a.status, 'active') AS account_status
       FROM characters c
       LEFT JOIN accounts a ON a.id = c.account_id
      WHERE c.account_id=$1 AND c.alive
      ORDER BY c.id
      LIMIT 1`,
    [row.employer_account],
  )).rows[0];
  if (!empPeek || empPeek.account_status === 'banned') {
    throw new GameError('closed', 'That retainer is no longer active.');
  }
  if (prelocked && !prelocked.has(String(empPeek.id))) {
    throw new GameError('again', 'The board moved — try again.');
  }
  const empCh = (updatesEmployerChar && !prelocked)
    ? (await client.query(
        `SELECT c.id, c.inside_tip_district, c.inside_tip_until, COALESCE(a.status, 'active') AS account_status
           FROM characters c
           LEFT JOIN accounts a ON a.id = c.account_id
          WHERE c.id=$1 AND c.alive
          FOR UPDATE OF c`,
        [empPeek.id],
      )).rows[0]
    : empPeek;
  if (!empCh || empCh.account_status === 'banned') {
    throw new GameError('closed', 'That retainer is no longer active.');
  }
  ch.energy = Number(ch.energy) - DUTY_ENERGY;
  ch.cash = Number(ch.cash) + reward;
  await client.query(
    "UPDATE agent_retainers SET status='completed', agent_account=$2, agent_name=$3, completed_at=now() WHERE id=$1",
    [retainerId, h.accountId, ch.name],
  );
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: reward, reason: 'syndicate:retainer:pay' });
  let employerEffect: string | null = null;
  if (empCh) {
    const distLabel = districtName(row.district);
    const nowMs = Date.now();
    if (dutyId === 'patrol_turf') {
      const empBiz = (await client.query(
        'SELECT id, scrutiny, scrutiny_at, spec, upkeep_at, torch_shield_until FROM businesses WHERE character_id = $1 ORDER BY id FOR UPDATE',
        [empCh.id],
      )).rows;
      const capMs = nowMs + 48 * 3600_000;
      for (const b of empBiz) {
        const base = Math.max(nowMs, b.torch_shield_until ? +new Date(b.torch_shield_until) : 0);
        const shieldUntil = new Date(Math.min(capMs, base + 6 * 3600_000));
        const nextScr = Math.max(0, decayedScrutiny(b, nowMs) - 15);
        await client.query(
          'UPDATE businesses SET torch_shield_until = $2, scrutiny = $3, scrutiny_at = now() WHERE id = $1',
          [b.id, shieldUntil, nextScr],
        );
      }
      employerEffect = '6h anti-arson front shield + −15 Bureau heat';
    } else if (dutyId === 'run_rounds') {
      // R2-H6-004: Never advance businesses.upkeep_at or thaw cold fronts via flat-priced retainers.
      // Grant a bounded, non-stacking 1/day Bureau scrutiny trim on at most 1 warm business.
      const claimedDaily = await takeAccountDailyClaim(
        client,
        String(row.employer_account),
        dayOf(),
        'retainer_run_rounds',
        'daily',
      );
      if (!claimedDaily) {
        employerEffect = 'Daily courier rounds heat relief already claimed today (upkeep unchanged)';
      } else {
        const coldCutoffMs = nowMs - 72 * 3600_000;
        const empBiz = (await client.query(
          'SELECT id, district, scrutiny, scrutiny_at, spec, upkeep_at FROM businesses WHERE character_id = $1 ORDER BY id FOR UPDATE',
          [empCh.id],
        )).rows;
        const warmBiz = empBiz.filter((b: DomainValue) => {
          const upMs = b.upkeep_at ? +new Date(b.upkeep_at) : nowMs;
          return upMs >= coldCutoffMs;
        });
        warmBiz.sort((a: DomainValue, b: DomainValue) => {
          const aMatch = a.district === row.district ? 0 : 1;
          const bMatch = b.district === row.district ? 0 : 1;
          if (aMatch !== bMatch) return aMatch - bMatch;
          return decayedScrutiny(b, nowMs) - decayedScrutiny(a, nowMs) || String(a.id).localeCompare(String(b.id));
        });
        const targetFront = warmBiz[0] || null;
        if (targetFront) {
          const nextScr = Math.max(0, decayedScrutiny(targetFront, nowMs) - 12);
          await client.query(
            'UPDATE businesses SET scrutiny = $2, scrutiny_at = now() WHERE id = $1',
            [targetFront.id, nextScr],
          );
          employerEffect = '−12 Bureau heat on 1 warm front (1/day cap; upkeep unchanged)';
        } else {
          employerEffect = 'No warm front eligible for courier heat relief (cold fronts require real upkeep)';
        }
      }
    } else {
      const capMs = nowMs + 24 * 3600_000;
      const priorTipMs = empCh.inside_tip_district === row.district && empCh.inside_tip_until
        ? +new Date(empCh.inside_tip_until)
        : 0;
      const baseTip = priorTipMs > nowMs ? priorTipMs : nowMs;
      const tipUntil = new Date(Math.min(capMs, baseTip + 2 * 3600_000));
      await client.query(
        'UPDATE characters SET inside_tip_district = $2, inside_tip_until = $3 WHERE id = $1',
        [empCh.id, row.district, tipUntil],
      );
      employerEffect = `2h Inside Tip recon in ${distLabel}`;
    }
    if (typeof h.notify === 'function') {
      await h.notify(client, empCh.id, 'retainer_done', {
        agent: ch.name,
        dutyName: duty?.name || row.duty,
        districtName: distLabel,
        effect: employerEffect,
      }).catch(() => {});
    }
  }
  return {
    ok: true,
    id: retainerId,
    dutyId: row.duty,
    name: duty?.name || row.duty,
    districtId: row.district,
    districtName: districtName(row.district),
    reward,
    employerName: row.employer_name,
    employerEffect,
  };
}

export async function ricoBoard(
  pool: DomainValue,
  accountId: DomainValue,
  preloaded?: { ch?: DomainValue; acct?: DomainValue; owned?: DomainValue; skipConsigliere?: boolean },
) {
  const day = dayOf();
  const season = seasonIdxOf(day);
  const seasonDay = seasonDayOf(day);
  const inWindow = seasonDay >= SEASON_RICO_WINDOW_START;
  const ch = preloaded?.ch !== undefined
    ? preloaded.ch
    : (await pool.query('SELECT * FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
  const ap = preloaded?.acct !== undefined
    ? (preloaded.acct || {})
    : ((await pool.query(
      'SELECT rico_seals, rico_cleared_season FROM account_persistent WHERE account_id=$1',
      [accountId],
    )).rows[0] || {});
  let maxScrutiny = 0;
  let hasClueLead = false;
  if (ch) {
    if (Array.isArray(preloaded?.owned?.businesses)) {
      for (const f of preloaded.owned.businesses) {
        maxScrutiny = Math.max(maxScrutiny, Number(f.scrutinyExact ?? f.scrutiny ?? 0));
      }
    } else {
      const fronts = (await pool.query('SELECT scrutiny, scrutiny_at, spec FROM businesses WHERE character_id=$1', [ch.id])).rows;
      for (const f of fronts) maxScrutiny = Math.max(maxScrutiny, decayedScrutiny(f));
    }
    if (preloaded?.owned?.work !== undefined) {
      hasClueLead = Boolean(preloaded.owned.work?.clue);
    } else {
      hasClueLead = !!(await pool.query('SELECT 1 FROM clue_scrolls WHERE character_id=$1', [ch.id])).rows[0];
    }
  }
  const heat = Number(ch?.heat || 0);
  const fedPct = Math.min(100, Math.round((Number(ch?.heat_exposure || 0) / LAW.INDICT_AT) * 100));
  const exposure = Math.min(100, Math.max(fedPct, Math.round(heat * 0.6 + maxScrutiny * 0.6 + fedPct * 0.35)));
  const clearedThisSeason = Number(ap.rico_cleared_season ?? -1) >= season;
  const consigliere = preloaded?.skipConsigliere ? null : await activeDynastyConsigliereOf(pool, accountId);
  const counselFee = Math.max(
    25000,
    ch ? bribeCostOf(Number(ch.heat_exposure || 0), Number(ch.cash || 0) + Number(ch.bank || 0)) : 25000,
  );
  return {
    season,
    seasonDay,
    seasonLen: SEASON_LEN,
    daysUntilSweep: inWindow ? 0 : SEASON_RICO_WINDOW_START - seasonDay,
    sweepWindowActive: inWindow,
    exposure,
    heat,
    heatExposure: Math.round(Number(ch?.heat_exposure || 0)),
    fedExposurePct: fedPct,
    maxFrontScrutiny: Math.round(maxScrutiny),
    clearedThisSeason,
    ricoSeals: Number(ap.rico_seals || 0),
    counselFee,
    hasClueLead,
    consigliereAlert: Boolean(consigliere && (inWindow || exposure >= 35)),
    consigliereName: consigliere?.name || null,
    canClear: !!ch && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch) && (inWindow || exposure >= 40) && !clearedThisSeason,
  };
}

export async function clearRicoExposure(ch: CharacterRecord, mode: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You're already in lockup — call your lawyer after release.");
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before meeting federal counsel.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before meeting federal counsel.');
  if (witproActive(ch)) throw new GameError('witpro', 'No meeting federal counsel from witness protection.');
  const normalizedMode = mode === undefined || mode === null || mode === '' ? 'counsel_retainer' : mode;
  if (normalizedMode !== 'counsel_retainer' && normalizedMode !== 'shred_clue') {
    throw new GameError('bad_mode', "Supported RICO defense modes: 'counsel_retainer' or 'shred_clue'.");
  }
  const day = dayOf();
  const season = seasonIdxOf(day);
  const seasonDay = seasonDayOf(day);
  const inWindow = seasonDay >= SEASON_RICO_WINDOW_START;
  const ap = (await client.query(
    'SELECT rico_seals, rico_cleared_season FROM account_persistent WHERE account_id=$1 FOR UPDATE',
    [h.accountId],
  )).rows[0] || {};
  const fronts = (await client.query('SELECT * FROM businesses WHERE character_id=$1 FOR UPDATE', [ch.id])).rows;
  let maxScrutiny = 0;
  for (const f of fronts) maxScrutiny = Math.max(maxScrutiny, decayedScrutiny(f));
  const heat = Number(ch.heat || 0);
  const fedPct = Math.min(100, Math.round((Number(ch.heat_exposure || 0) / LAW.INDICT_AT) * 100));
  const exposure = Math.min(100, Math.max(fedPct, Math.round(heat * 0.6 + maxScrutiny * 0.6 + fedPct * 0.35)));
  const alreadyCleared = Number(ap.rico_cleared_season ?? -1) >= season;
  if (!inWindow && exposure < 40) {
    throw new GameError('low_exposure', `Federal RICO taskforce is only actionable during days ${SEASON_RICO_WINDOW_START + 1}–${SEASON_LEN} of the season or above 40% exposure.`);
  }
  if (alreadyCleared) {
    throw new GameError('already_cleared', 'Your syndicate docket is already clean for this season.');
  }
  const counselFee = Math.max(
    25000,
    bribeCostOf(Number(ch.heat_exposure || 0), Number(ch.cash || 0) + Number(ch.bank || 0)),
  );
  let cashSpent = 0;
  if (normalizedMode === 'shred_clue') {
    const del = await client.query('DELETE FROM clue_scrolls WHERE character_id=$1', [ch.id]);
    if (!del.rowCount) throw new GameError('no_clue', 'No active ledger clue scroll on hand to burn.');
  } else {
    if (Number(ch.cash) < counselFee) {
      throw new GameError('cash', `Retaining federal defense counsel costs ${usd(counselFee)}.`);
    }
    ch.cash = Number(ch.cash) - counselFee;
    cashSpent = counselFee;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -counselFee, reason: 'law:rico:defense' });
  }
  ch.heat = Math.max(0, Number(ch.heat || 0) - 20);
  let heatExposureCleared = 0;
  if (!ch.indicted_at) {
    const prevExp = Number(ch.heat_exposure || 0);
    const nextExp = Math.max(0, prevExp - LAW.BRIBE_CLEAR);
    heatExposureCleared = Math.round(prevExp - nextExp);
    ch.heat_exposure = nextExp;
    await client.query('UPDATE characters SET heat_exposure = $2 WHERE id = $1', [ch.id, nextExp]);
    if (nextExp < prevExp) {
      await trimInformantsToExposure(client, String(ch.id), nextExp);
    }
  }
  for (const f of fronts) {
    const nextScr = Math.max(0, decayedScrutiny(f) - 30);
    await client.query('UPDATE businesses SET scrutiny=$2, scrutiny_at=now() WHERE id=$1', [f.id, nextScr]);
  }
  let sealEarned = 0;
  if (!alreadyCleared) {
    sealEarned = 1;
    await client.query(
      'UPDATE account_persistent SET rico_seals = rico_seals + 1, rico_cleared_season = $2 WHERE account_id=$1',
      [h.accountId, season],
    );
  }
  if (cashSpent > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cashSpent]);
  h.owned.businesses = await businessesOf(client, ch.id);
  return {
    ok: true,
    modeId: normalizedMode === 'shred_clue' ? 'shred_clue' : 'counsel_retainer',
    name: normalizedMode === 'shred_clue' ? 'Shredded Ledger Trail' : 'Federal Defense Retainer',
    cashSpent,
    heatAfter: ch.heat,
    heatExposureCleared,
    sealEarned,
    ricoSeals: Number(ap.rico_seals || 0) + sealEarned,
  };
}

async function workedStreetInFlashpointDistrict(
  db: Queryable,
  charId: string,
  streetAt: unknown,
  hasStreetWork: boolean,
  startsAtIso: string,
): Promise<boolean> {
  if (!streetAt || !hasStreetWork || new Date(String(streetAt)).getTime() < Date.parse(startsAtIso)) {
    return false;
  }
  const check = (await db.query(
    `SELECT
       (
         (SELECT MAX(at) FROM transactions WHERE character_id=$1 AND reason='travel' AND at >= $2::timestamptz) IS NULL
         OR GREATEST(
           COALESCE((SELECT MAX(at) FROM rng_audit WHERE character_id=$1 AND action LIKE 'crime:%' AND at >= $2::timestamptz), '1970-01-01T00:00:00Z'::timestamptz),
           COALESCE((SELECT MAX(at) FROM transactions WHERE character_id=$1 AND reason LIKE 'kitchen:deal%' AND at >= $2::timestamptz), '1970-01-01T00:00:00Z'::timestamptz)
         ) > (SELECT MAX(at) FROM transactions WHERE character_id=$1 AND reason='travel' AND at >= $2::timestamptz)
       ) AS worked_here`,
    [charId, startsAtIso],
  )).rows[0];
  return Boolean(check?.worked_here);
}

export async function flashpointBoard(pool: DbPool, accountId: DomainValue) {
  const fp = flashpointOf();
  const ch = accountId
    ? (await pool.query(
      'SELECT id, loc, respect, jail_until, hosp_until, safe_until, witpro_until, street_action_at, crime_puzzle_revision, trade_rep, flashpoint_claimed_slot FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [accountId],
    )).rows[0]
    : null;
  const lvl = ch ? levelOf(Number(ch.respect || 0)) : 1;
  const surgePay = Math.min(FLASHPOINT.SURGE_CAP, FLASHPOINT.SURGE_BASE + lvl * FLASHPOINT.SURGE_PER_LVL);
  const refEffects = await activeReferendumEffects(pool);
  const weekendSurgeActive = Boolean(refEffects.weekendFlashpointSurge && [0, 5, 6].includes(new Date().getUTCDay()));
  const respectBonus = Math.round((25 + lvl * 2) * (weekendSurgeActive ? 1.5 : 1));
  const pityBonus = weekendSurgeActive ? 2 : 1;
  const inDistrict = Boolean(ch && ch.loc === fp.districtId);
  const hasStreetWork = Boolean(ch && (Number(ch.crime_puzzle_revision || 0) > 0 || Number(ch.trade_rep || 0) > 0));
  const workedStreet = Boolean(
    ch && inDistrict
    && await workedStreetInFlashpointDistrict(pool, String(ch.id), ch.street_action_at, hasStreetWork, fp.startsAt),
  );
  const acctFpClaimed = accountId
    ? Boolean((await pool.query(
      "SELECT 1 FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='flashpoint_surge' AND claim_id='claim' LIMIT 1",
      [accountId, fp.slot],
    )).rows[0])
    : false;
  const alreadyClaimed = acctFpClaimed || Boolean(ch && Number(ch.flashpoint_claimed_slot || 0) >= fp.slot);
  const claimReady = Boolean(ch && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch) && inDistrict && workedStreet && !alreadyClaimed);
  return {
    ...fp,
    surgePay,
    respectBonus,
    pityBonus,
    weekendSurgeActive,
    inDistrict,
    workedStreet,
    alreadyClaimed,
    claimReady,
  };
}

export async function takeFlashpointSurge(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No collecting street flashpoint cuts from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before collecting a street flashpoint cut.');
  if (witproActive(ch)) throw new GameError('witpro', 'Surface from witness protection before collecting a street flashpoint cut.');
  const fp = flashpointOf();
  if (ch.loc !== fp.districtId) {
    throw new GameError('district', `Travel to ${fp.districtName} while the flashpoint is live.`, { district: fp.districtId });
  }
  const row = (await client.query(
    'SELECT flashpoint_claimed_slot, street_action_at, crime_puzzle_revision, trade_rep FROM characters WHERE id=$1',
    [ch.id],
  )).rows[0] || {};
  const acctAlreadyClaimed = Boolean((await client.query(
    "SELECT 1 FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='flashpoint_surge' AND claim_id='claim' LIMIT 1",
    [ch.account_id, fp.slot],
  )).rows[0]);
  if (acctAlreadyClaimed || Number(row.flashpoint_claimed_slot || 0) >= fp.slot) {
    throw new GameError('already_claimed', 'You already collected the surge cut for this two-hour flashpoint.');
  }
  const streetAt = row.street_action_at || ch.street_action_at;
  const hasStreetWork = Number(row.crime_puzzle_revision ?? ch.crime_puzzle_revision ?? 0) > 0
    || Number(row.trade_rep ?? ch.trade_rep ?? 0) > 0;
  if (!(await workedStreetInFlashpointDistrict(client, String(ch.id), streetAt, hasStreetWork, fp.startsAt))) {
    throw new GameError('work_required', `Run at least one street job in ${fp.districtName} during this flashpoint first.`);
  }
  // R4-H7-014: Latch flashpoint surge claim per account_id so heir death/respawn cannot re-claim the same 2h slot.
  const latched = await takeAccountDailyClaim(client, ch.account_id, fp.slot, 'flashpoint_surge', 'claim');
  if (!latched) {
    throw new GameError('already_claimed', 'You already collected the surge cut for this two-hour flashpoint.');
  }
  const lvl = levelOf(Number(ch.respect || 0));
  const pay = Math.min(FLASHPOINT.SURGE_CAP, FLASHPOINT.SURGE_BASE + lvl * FLASHPOINT.SURGE_PER_LVL);
  const refEffects = await activeReferendumEffects(client);
  const weekendSurgeActive = Boolean(refEffects.weekendFlashpointSurge && [0, 5, 6].includes(new Date().getUTCDay()));
  const respectGain = Math.round((25 + lvl * 2) * (weekendSurgeActive ? 1.5 : 1));
  const pityDelta = weekendSurgeActive ? 2 : 1;
  ch.cash = Number(ch.cash) + pay;
  ch.respect = Number(ch.respect || 0) + respectGain;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: pay, reason: 'crime:flashpoint' });
  let hotLootPity: DomainValue = null;
  await client.query('SAVEPOINT fp_surge_pity');
  try {
    hotLootPity = await addHotLootPity(client, ch.id, pityDelta, h?.owned);
    await client.query('RELEASE SAVEPOINT fp_surge_pity');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT fp_surge_pity').catch(() => {});
  }
  let insideTip: DomainValue = null;
  if (!hasActiveInsideTip(ch)) {
    const others = DISTRICTS.filter((d: DomainValue) => d.id !== ch.loc);
    const tipDist = others[Math.floor(Math.random() * others.length)] || DISTRICTS[0];
    const tipUntil = new Date(Date.now() + CRIME_SYNERGY.INSIDE_TIP_MS);
    await client.query(
      'UPDATE characters SET flashpoint_claimed_slot=$2, inside_tip_district=$3, inside_tip_until=$4 WHERE id=$1',
      [ch.id, fp.slot, tipDist.id, tipUntil],
    );
    ch.inside_tip_district = tipDist.id;
    ch.inside_tip_until = tipUntil;
    insideTip = { districtId: tipDist.id, districtName: tipDist.name, expiresAt: tipUntil.toISOString() };
  } else {
    await client.query('UPDATE characters SET flashpoint_claimed_slot=$2 WHERE id=$1', [ch.id, fp.slot]);
  }
  ch.flashpoint_claimed_slot = fp.slot;
  await h.track(client, h.accountId, 'flashpoint_claim', { district: fp.districtId, tag: fp.tag, pay });
  return {
    ok: true,
    flashpointClaimed: true,
    slot: fp.slot,
    districtId: fp.districtId,
    districtName: fp.districtName,
    title: fp.title,
    surgePay: pay,
    respectGain,
    weekendSurgeActive,
    ...(hotLootPity ? { hotLootPity } : {}),
    ...(insideTip ? { insideTip } : {}),
  };
}

export async function workCellblockAngle(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!jailed(ch)) throw new GameError('free', 'You are on the outside — cellblock angles are for inmates.');
  if (inHole(ch)) {
    throw new GameError('hole', 'Solitary confinement — nobody talks through iron doors.');
  }
  const nowMs = Date.now();
  const origUntilMs = new Date(ch.jail_until).getTime();
  const row = (await client.query('SELECT cellblock_until FROM characters WHERE id=$1', [ch.id])).rows[0] || {};
  if (row.cellblock_until) {
    const prevMs = new Date(row.cellblock_until).getTime();
    if (prevMs >= origUntilMs || prevMs > nowMs) {
      throw new GameError('already_worked_cellblock', 'You already worked the cellblock rumor mill on this stretch.');
    }
  }
  const leftMs = Math.max(0, origUntilMs - nowMs);
  const cutMs = Math.max(1000, Math.floor(leftMs * FIRST_SESSION_GRACE.CELLBLOCK_SHAVE));
  const nextJailUntil = new Date(nowMs + Math.max(0, leftMs - cutMs));
  const shavedSeconds = Math.max(1, Math.round(cutMs / 1000));
  ch.jail_until = nextJailUntil;
  const others = DISTRICTS.filter((d: DomainValue) => d.id !== ch.loc);
  const tipDist = others[Math.floor(Math.random() * others.length)] || DISTRICTS[0];
  const tipUntil = new Date(nowMs + CRIME_SYNERGY.INSIDE_TIP_MS);
  await client.query(
    'UPDATE characters SET cellblock_until=$2, inside_tip_district=$3, inside_tip_until=$4 WHERE id=$1',
    [ch.id, nextJailUntil, tipDist.id, tipUntil],
  );
  ch.cellblock_until = nextJailUntil;
  ch.inside_tip_district = tipDist.id;
  ch.inside_tip_until = tipUntil;
  await h.track(client, h.accountId, 'cellblock_work', { shavedSeconds, tipDistrict: tipDist.id });
  return {
    ok: true,
    cellblockWorked: true,
    shavedSeconds,
    jailSecondsLeft: Math.max(0, Math.ceil((nextJailUntil.getTime() - nowMs) / 1000)),
    insideTip: {
      districtId: tipDist.id,
      districtName: tipDist.name,
      expiresAt: tipUntil.toISOString(),
    },
  };
}

export function buildViralHook(action: DomainValue, result: DomainValue, { ch, acct, baseUrl = 'https://www.omerta.fun' }: DomainValue = {}) {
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
    : action.kind === 'retainer_fulfill' ? `${ch.name} completed an autonomous syndicate retainer in ${districtName(ch.loc)}.`
    : `${ch.name} pulled a clean high-stakes score on the streets.`;
  const copy = `${headline} Run with the syndicate in OMERTÀ: ${shareUrl}`;
  const xIntentUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(copy)}`;
  return { milestone: action.kind, milestoneName: action.label || headline, headline, refCode, shareUrl, cardUrl, copy, xIntentUrl };
}

export const AGENT_WAKEUP_TOPICS = Object.freeze([
  'retainer.opened',
  'heist.open_to_agents',
  'manhunt.tail_detected',
  'law.indicted',
  'flashpoint.rotated',
  'market.filled',
  'loan.settled',
  'b2b.opened',
  'concession.outbid',
  'convoy.arrived',
  'war.declared',
  'commission.ballot',
]);

function parseWebhookTopics(rawTopics: DomainValue) {
  if (rawTopics === undefined || rawTopics === null || rawTopics === '') return [...AGENT_WAKEUP_TOPICS];
  let list: string[];
  if (Array.isArray(rawTopics)) {
    if (rawTopics.some((t: DomainValue) => typeof t !== 'string')) {
      throw new GameError('bad_topics', `Supported topics: ${AGENT_WAKEUP_TOPICS.join(', ')}.`);
    }
    list = rawTopics.map((t: string) => t.trim()).filter(Boolean);
  } else if (typeof rawTopics === 'string') {
    list = rawTopics.split(',').map((s: string) => s.trim()).filter(Boolean);
  } else {
    throw new GameError('bad_topics', `Supported topics: ${AGENT_WAKEUP_TOPICS.join(', ')}.`);
  }
  if (!list.length || list.length > AGENT_WAKEUP_TOPICS.length) {
    throw new GameError('bad_topics', `Supported topics: ${AGENT_WAKEUP_TOPICS.join(', ')}.`);
  }
  for (const t of list) {
    if (!AGENT_WAKEUP_TOPICS.includes(t)) {
      throw new GameError('bad_topics', `Unsupported wakeup topic "${t}". Supported: ${AGENT_WAKEUP_TOPICS.join(', ')}.`);
    }
  }
  return [...new Set(list)].sort();
}

function isPrivateIpv4(ip: string): boolean {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return true;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function expandIpv6Words(ip: string): number[] | null {
  const clean = ip.split('%')[0].toLowerCase();
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const m = tok.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
        if (!m) return null;
        const oct = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
        if (oct.some((n) => n < 0 || n > 255)) return null;
        out.push((oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  return [...left, ...Array(Math.max(0, missing)).fill(0), ...right];
}

function isPrivateIpAddress(rawIp: string): boolean {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIpv4(ip);
  if (kind === 6) {
    const words = expandIpv6Words(ip);
    if (!words || words.length !== 8) return true;
    const allZero = words.every((w) => w === 0);
    const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
    if (allZero || isLoopback) return true;
    // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::0:0/96)
    const isV4Mapped = words.slice(0, 5).every((w) => w === 0) && (words[5] === 0xffff || words[5] === 0);
    if (isV4Mapped) {
      const v4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
      return isPrivateIpv4(v4);
    }
    // NAT64 well-known / local-use prefixes (64:ff9b::/96, 64:ff9b:1::/48)
    if (words[0] === 0x0064 && words[1] === 0xff9b && (words[2] === 0 || words[2] === 1)) return true;
    if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true; // 100::/64 discard
    if (words[0] === 0x2001 && words[1] === 0x0db8) return true; // documentation
    if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((words[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

function isPrivateOrLoopbackHost(hostname: DomainValue) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) {
    return true;
  }
  if (net.isIP(h)) return isPrivateIpAddress(h);
  return false;
}

interface PinnedWebhookAddr {
  address: string;
  family: 4 | 6;
}

async function assertPublicWebhookUrl(parsed: URL): Promise<PinnedWebhookAddr[]> {
  const allowLoopback = process.env.NODE_ENV !== 'production' && process.env.ALLOW_LOOPBACK_WEBHOOKS === '1';
  const isLoopbackHttp = allowLoopback && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if (isLoopbackHttp) return [{ address: '127.0.0.1', family: 4 }];
  if (parsed.protocol !== 'https:' || isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new GameError('bad_url', 'Webhook URL must use https:// on a public host.');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const ipKind = net.isIP(host);
  if (ipKind === 4 || ipKind === 6) {
    if (isPrivateIpAddress(host)) {
      throw new GameError('bad_url', 'Webhook URL must use https:// on a public host.');
    }
    return [{ address: host, family: ipKind }];
  }
  let addrs: Array<{ address: string; family: number }> = [];
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw new GameError('bad_url', 'Webhook host could not be resolved to a public address.');
  }
  if (!addrs.length || addrs.some((a) => isPrivateIpAddress(a.address) || (a.family !== 4 && a.family !== 6))) {
    throw new GameError('bad_url', 'Webhook URL must resolve exclusively to public addresses.');
  }
  return addrs.map((a) => ({ address: a.address, family: a.family as 4 | 6 }));
}

function postPinnedWebhook(
  targetUrl: URL,
  pinnedAddrs: PinnedWebhookAddr[],
  headers: Record<string, string>,
  bodyStr: string,
  timeoutMs = 3000,
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const expectedHost = targetUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const bodyBuf = Buffer.from(bodyStr, 'utf8');
    const lookup: net.LookupFunction = (hostname, options, callback) => {
      const normalized = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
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
    const port = targetUrl.port ? Number(targetUrl.port) : (isHttps ? 443 : 80);
    const reqPath = `${targetUrl.pathname || '/'}${targetUrl.search || ''}`;
    const reqOpts: https.RequestOptions = {
      protocol: targetUrl.protocol,
      hostname: expectedHost,
      port,
      path: reqPath,
      method: 'POST',
      agent: false,
      lookup,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        ...headers,
        host: targetUrl.host,
        'content-length': String(bodyBuf.length),
      },
      ...(isHttps && !net.isIP(expectedHost) ? { servername: expectedHost } : {}),
    };
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const req = transport.request(reqOpts, (res) => {
      const status = Number(res.statusCode || 0);
      res.resume();
      if (status >= 300 && status < 400) {
        req.destroy();
        finish(() => reject(new Error('redirect_disallowed')));
        return;
      }
      finish(() => resolve({ status }));
    });
    req.on('error', (err) => {
      finish(() => reject(err));
    });
    req.end(bodyBuf);
  });
}

export async function registerAgentWebhook(pool: DbPool, accountId: DomainValue, rawBody: DomainRow = {}) {
  const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {};
  const acctRow = (await pool.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  if (!acctRow?.agent_flag) {
    throw new GameError('agent_only', 'Only registered autonomous agent accounts can register wakeup webhooks.');
  }
  if (typeof body.url !== 'string') {
    throw new GameError('bad_url', 'Webhook URL must be a valid https:// endpoint (max 240 chars).');
  }
  const rawUrl = body.url.trim();
  if (!rawUrl || rawUrl.length > 240) {
    throw new GameError('bad_url', 'Webhook URL must be a valid https:// endpoint (max 240 chars).');
  }
  let parsed: URL;
  try { parsed = new URL(rawUrl); }
  catch { throw new GameError('bad_url', 'Webhook URL must be a valid https:// endpoint.'); }
  await assertPublicWebhookUrl(parsed);
  const topics = parseWebhookTopics(body.topics);
  if (body.secret !== undefined && body.secret !== null && typeof body.secret !== 'string') {
    throw new GameError('bad_secret', 'Webhook signing secret must be 16–128 characters.');
  }
  const rawSecret = typeof body.secret === 'string' && body.secret.trim() !== ''
    ? body.secret.trim()
    : crypto.randomBytes(24).toString('base64url');
  if (rawSecret.length < 16 || rawSecret.length > 128) {
    throw new GameError('bad_secret', 'Webhook signing secret must be 16–128 characters.');
  }
  const topicsJson = JSON.stringify(topics);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = (await client.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [accountId])).rows[0];
    if (!locked) throw new GameError('auth', 'Account not found.');
    const existing = (await client.query(
      'SELECT id, url, topics_json FROM agent_webhooks WHERE account_id=$1 AND active ORDER BY created_at ASC',
      [accountId],
    )).rows;
    const dup = existing.find((r: Record<string, unknown>) => r.url === parsed.href && r.topics_json === topicsJson);
    if (dup) {
      await client.query('COMMIT');
      return { ok: true, id: dup.id, url: dup.url, topics, active: true, replayed: true };
    }
    if (existing.length >= 5) {
      throw new GameError('webhook_limit', 'At most 5 active webhooks per account.');
    }
    const secretHash = crypto.createHash('sha256').update(rawSecret).digest('hex');
    const id = 'whk_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    await client.query(
      `INSERT INTO agent_webhooks (id, account_id, url, secret_hash, signing_secret, topics_json, active)
       VALUES ($1,$2,$3,$4,$5,$6,true)`,
      [id, accountId, parsed.href, secretHash, rawSecret, topicsJson],
    );
    await client.query('COMMIT');
    return { ok: true, id, url: parsed.href, topics, active: true, signingSecret: rawSecret };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function listAgentWebhooks(pool: DbPool, accountId: string) {
  const rows = (await pool.query(
    `SELECT id, url, topics_json, active, failure_count, last_error, created_at
       FROM agent_webhooks
      WHERE account_id=$1
      ORDER BY created_at ASC`,
    [accountId],
  )).rows;
  return {
    webhooks: rows.map((r: DomainValue) => {
      let topics: string[] = [];
      try { topics = JSON.parse(String(r.topics_json || '[]')); } catch { topics = []; }
      return {
        id: r.id,
        url: r.url,
        topics,
        active: Boolean(r.active),
        failureCount: Number(r.failure_count || 0),
        lastError: r.last_error || null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
      };
    }),
    maxActive: 5,
    availableTopics: AGENT_WAKEUP_TOPICS,
  };
}

export async function deleteAgentWebhook(pool: DbPool, accountId: string, webhookId: string) {
  const id = rejectNulId(webhookId, 'bad_webhook', 'Webhook id is required.').trim();
  if (!id) throw new GameError('bad_webhook', 'Webhook id is required.');
  const res = await pool.query(
    'DELETE FROM agent_webhooks WHERE id=$1 AND account_id=$2 RETURNING id',
    [id, accountId],
  );
  if (!res.rowCount) throw new GameError('not_found', 'Webhook not found.');
  return { ok: true, id, deleted: true };
}

export async function pingAgentWebhook(pool: DbPool, accountId: string, webhookId: string) {
  const id = rejectNulId(webhookId, 'bad_webhook', 'Webhook id is required.').trim();
  if (!id) throw new GameError('bad_webhook', 'Webhook id is required.');
  const hk = (await pool.query(
    'SELECT id, account_id, url, signing_secret, active FROM agent_webhooks WHERE id=$1 AND account_id=$2',
    [id, accountId],
  )).rows[0];
  if (!hk) throw new GameError('not_found', 'Webhook not found.');
  if (!hk.active) {
    const activeCount = Number((await pool.query(
      'SELECT COUNT(*)::int AS n FROM agent_webhooks WHERE account_id=$1 AND active',
      [accountId],
    )).rows[0]?.n || 0);
    if (activeCount >= 5) {
      throw new GameError('webhook_limit', 'At most 5 active webhooks per account.');
    }
  }
  let targetUrl: URL;
  let pinnedAddrs: PinnedWebhookAddr[];
  try {
    targetUrl = new URL(String(hk.url || ''));
    pinnedAddrs = await assertPublicWebhookUrl(targetUrl);
  } catch (err: DomainValue) {
    throw new GameError('bad_url', err?.message || 'Webhook URL is not reachable.');
  }
  const payload = {
    id: 'ping_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16),
    topic: 'webhook.ping',
    data: { webhookId: hk.id, test: true },
    occurredAt: new Date().toISOString(),
  };
  const bodyStr = JSON.stringify(payload);
  const sig = crypto.createHmac('sha256', String(hk.signing_secret || '')).update(bodyStr).digest('hex');
  let statusCode = 0;
  try {
    const res = await postPinnedWebhook(
      targetUrl,
      pinnedAddrs,
      {
        'content-type': 'application/json',
        'x-omerta-topic': 'webhook.ping',
        'x-omerta-signature': `sha256=${sig}`,
      },
      bodyStr,
      3000,
    );
    statusCode = res.status;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'delivery_failed';
    return { ok: true, id: hk.id, delivered: false, statusCode: 0, error: String(msg || 'delivery_failed').slice(0, 160) };
  }
  const delivered = statusCode >= 200 && statusCode < 300;
  if (delivered) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [accountId]);
      const fresh = (await client.query(
        'SELECT id, active FROM agent_webhooks WHERE id=$1 AND account_id=$2 FOR UPDATE',
        [hk.id, accountId],
      )).rows[0];
      if (fresh) {
        if (!fresh.active) {
          const activeCount = Number((await client.query(
            'SELECT COUNT(*)::int AS n FROM agent_webhooks WHERE account_id=$1 AND active',
            [accountId],
          )).rows[0]?.n || 0);
          if (activeCount >= 5) {
            throw new GameError('webhook_limit', 'At most 5 active webhooks per account.');
          }
        }
        await client.query(
          'UPDATE agent_webhooks SET failure_count=0, last_error=NULL, active=true WHERE id=$1',
          [hk.id],
        );
      }
      await client.query('COMMIT');
    } catch (txErr: unknown) {
      await client.query('ROLLBACK').catch(() => {});
      if (txErr instanceof GameError) throw txErr;
    } finally {
      client.release();
    }
  }
  return { ok: true, id: hk.id, delivered, statusCode };
}

export async function emitAgentWakeup(pool: DbPool, { accountId = null, topic, payload = {} }: DomainRow = {}, bus: DomainValue = gameBus) {
  if (!AGENT_WAKEUP_TOPICS.includes(topic)) return null;
  const id = 'awk_' + crypto.randomUUID().replace(/-/g, '');
  const payloadJson = JSON.stringify(payload || {});
  await pool.query(
    'INSERT INTO agent_wakeup_events (id, account_id, topic, payload_json) VALUES ($1,$2,$3,$4)',
    [id, accountId || null, topic, payloadJson],
  );
  const event = {
    id,
    topic,
    data: payload || {},
    occurredAt: new Date().toISOString(),
  };
  let emitBus = true;
  if (topic === 'manhunt.tail_detected' && accountId) {
    const mh = await manhuntBoard(pool, accountId).catch(() => null);
    emitBus = Boolean(mh?.tailDetection && (mh.activeTails?.length ?? 0) > 0);
  }
  if (emitBus) {
    bus?.emit('agent:wakeup', { id, accountId: accountId || null, topic });
  }
  void (async () => {
    try {
      const BATCH_SIZE = 50;
      const MAX_FAILURES = 5;
      const CONCURRENCY = 5;
      const recordFailure = async (hookId: unknown, reason: string) => {
        await pool.query(
          `UPDATE agent_webhooks
              SET failure_count = failure_count + 1,
                  last_error = $2,
                  active = (failure_count + 1 < $3)
            WHERE id = $1`,
          [hookId, String(reason || 'delivery_failed').slice(0, 120), MAX_FAILURES],
        ).catch(() => {});
      };
      const deliverHook = async (hk: Record<string, unknown>) => {
        let subscribed: unknown[] = [];
        try { subscribed = JSON.parse(String(hk.topics_json || '[]')); } catch { subscribed = []; }
        if (!Array.isArray(subscribed) || !subscribed.includes(topic)) return;
        if (topic === 'manhunt.tail_detected') {
          const mh = await manhuntBoard(pool, hk.account_id).catch(() => null);
          if (!mh?.tailDetection || !(mh.activeTails?.length > 0)) return;
        }
        const bodyStr = JSON.stringify(event);
        const sig = crypto.createHmac('sha256', String(hk.signing_secret || '')).update(bodyStr).digest('hex');
        let targetUrl: URL;
        let pinnedAddrs: PinnedWebhookAddr[];
        try {
          targetUrl = new URL(String(hk.url || ''));
          pinnedAddrs = await assertPublicWebhookUrl(targetUrl);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'bad_url';
          await recordFailure(hk.id, msg || 'bad_url');
          return;
        }
        let delivered = false;
        let lastErr = '';
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const res = await postPinnedWebhook(
              targetUrl,
              pinnedAddrs,
              {
                'content-type': 'application/json',
                'x-omerta-topic': topic,
                'x-omerta-signature': `sha256=${sig}`,
              },
              bodyStr,
              3000,
            );
            if (res.status >= 200 && res.status < 300) {
              delivered = true;
              break;
            }
            lastErr = `http_${res.status}`;
            if (res.status >= 400 && res.status < 500 && res.status !== 429) break;
          } catch (err: unknown) {
            lastErr = String(err instanceof Error ? err.message : 'network_error').slice(0, 120);
          }
          if (attempt === 0) await new Promise((r) => setTimeout(r, 350));
        }
        if (delivered) {
          await pool.query('UPDATE agent_webhooks SET failure_count=0, last_error=NULL WHERE id=$1 AND failure_count > 0', [hk.id]).catch(() => {});
        } else {
          await recordFailure(hk.id, lastErr || 'delivery_failed');
        }
      };
      let cursorId = '';
      for (let page = 0; page < 40; page++) {
        const hooks = accountId
          ? (page === 0 ? (await pool.query(
              `SELECT w.id, w.account_id, w.url, w.signing_secret, w.topics_json, w.failure_count
                 FROM agent_webhooks w
                 JOIN accounts a ON a.id = w.account_id AND a.status = 'active'
                WHERE w.active AND w.account_id=$1
                ORDER BY w.id ASC`,
              [accountId],
            )).rows : [])
          : (await pool.query(
              `SELECT w.id, w.account_id, w.url, w.signing_secret, w.topics_json, w.failure_count
                 FROM agent_webhooks w
                 JOIN accounts a ON a.id = w.account_id AND a.status = 'active'
                WHERE w.active AND w.id > $1
                ORDER BY w.id ASC LIMIT $2`,
              [cursorId, BATCH_SIZE],
            )).rows;
        if (!hooks.length) break;
        cursorId = String(hooks[hooks.length - 1].id || '');
        for (let i = 0; i < hooks.length; i += CONCURRENCY) {
          await Promise.allSettled(hooks.slice(i, i + CONCURRENCY).map((hk: Record<string, unknown>) => deliverHook(hk)));
        }
        if (accountId || hooks.length < BATCH_SIZE) break;
      }
    } catch { /* non-blocking webhook fanout */ }
  })();
  return event;
}

function decodeAgentCursor(after: DomainValue) {
  if (!after) return { at: '1970-01-01T00:00:00.000Z', id: '', fpSlot: 0, indictedAt: '1970-01-01T00:00:00.000Z' };
  if (typeof after !== 'string') throw new GameError('invalid_event_cursor', 'Invalid wakeup event cursor.');
  try {
    const parsed = JSON.parse(Buffer.from(after, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.at !== 'string' || !isValidIsoDateTime(parsed.at)) {
      throw new Error('bad');
    }
    const indictedAt = typeof parsed.indictedAt === 'string' && isValidIsoDateTime(parsed.indictedAt)
      ? parsed.indictedAt
      : parsed.at;
    return {
      at: parsed.at,
      id: typeof parsed.id === 'string' ? parsed.id.slice(0, 80) : '',
      fpSlot: Number(parsed.fpSlot || 0),
      indictedAt,
    };
  } catch {
    throw new GameError('invalid_event_cursor', 'Invalid wakeup event cursor.');
  }
}

function encodeAgentCursor(pos: DomainValue) {
  return Buffer.from(JSON.stringify(pos)).toString('base64url');
}

export async function readAgentEvents(pool: DbPool, accountId: DomainValue, { after = '', limit = 50, topics: rawTopics = null }: DomainRow = {}) {
  const lim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
  const topics = parseWebhookTopics(rawTopics);
  const cursor = decodeAgentCursor(after);
  const topicPlaceholders = topics.map((_: string, idx: number) => `$${idx + 5}`).join(', ');
  const rows = (await pool.query(
    `SELECT id, account_id, topic, payload_json, created_at,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_iso
       FROM agent_wakeup_events
      WHERE (account_id IS NULL OR account_id = $1)
        AND topic IN (${topicPlaceholders})
        AND (created_at > $2 OR (created_at = $2 AND id > $3))
      ORDER BY created_at ASC, id ASC
      LIMIT $4`,
    [accountId, cursor.at, cursor.id, lim, ...topics],
  )).rows;

  let canSeeTail: boolean | null = null;
  const events: DomainValue[] = [];
  let nextAt = cursor.at;
  let nextId = cursor.id;
  let nextFpSlot = cursor.fpSlot;
  let nextIndictedAt = cursor.indictedAt;

  const fp = flashpointOf();
  if (topics.includes('flashpoint.rotated') && fp.slot > cursor.fpSlot) {
    nextFpSlot = fp.slot;
    events.push({
      id: `flashpoint:${fp.slot}`,
      topic: 'flashpoint.rotated',
      data: {
        slot: fp.slot,
        districtId: fp.districtId,
        districtName: fp.districtName,
        title: fp.title,
        startsAt: fp.startsAt,
        endsAt: fp.endsAt,
      },
      occurredAt: fp.startsAt,
    });
  }

  if (topics.includes('law.indicted') && events.length < lim) {
    const chRow = (await pool.query(
      'SELECT id, indicted_at FROM characters WHERE account_id=$1 AND alive LIMIT 1',
      [accountId],
    )).rows[0];
    if (chRow?.indicted_at && new Date(chRow.indicted_at).getTime() > Date.parse(cursor.indictedAt)) {
      const indIso = new Date(chRow.indicted_at).toISOString();
      events.push({
        id: `indict:${chRow.id}:${Date.parse(indIso)}`,
        topic: 'law.indicted',
        data: { indictedAt: indIso },
        occurredAt: indIso,
      });
      nextIndictedAt = indIso;
    }
  }

  for (const r of rows) {
    if (events.length >= lim) break;
    nextAt = typeof r.created_at_iso === 'string' && r.created_at_iso ? r.created_at_iso : new Date(r.created_at).toISOString();
    nextId = r.id;
    if (r.topic === 'manhunt.tail_detected') {
      if (canSeeTail === null) {
        const mh = await manhuntBoard(pool, accountId).catch(() => null);
        canSeeTail = Boolean(mh?.tailDetection && (mh.activeTails?.length ?? 0) > 0);
      }
      if (!canSeeTail) continue;
    }
    let data: DomainValue = {};
    try { data = JSON.parse(r.payload_json || '{}'); } catch { data = {}; }
    events.push({
      id: r.id,
      topic: r.topic,
      data,
      occurredAt: new Date(r.created_at).toISOString(),
    });
  }

  const nextCursor = encodeAgentCursor({ at: nextAt, id: nextId, fpSlot: nextFpSlot, indictedAt: nextIndictedAt });
  return {
    ok: true,
    topics,
    events,
    nextCursor,
  };
}

export async function claimCityIntelAdvantage(ch: CharacterRecord, body: DomainRow = {}, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No converting street casework while in lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "No working street intel while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No working street intel while under witness protection.');
  if (body?.sourceId !== undefined && body?.sourceId !== null && typeof body.sourceId !== 'string') {
    throw new GameError('bad_source', 'City intel sourceId must be a string.');
  }
  const wantedSource = typeof body?.sourceId === 'string' && body.sourceId.trim()
    ? body.sourceId.trim().slice(0, 160)
    : null;
  const claimedRows = (await client.query(
    'SELECT source_id FROM city_intel_claims WHERE account_id=$1',
    [h.accountId],
  )).rows;
  const claimedSet = new Set(claimedRows.map((r: DomainValue) => r.source_id));

  const mysteries = (await client.query(
    `SELECT id, graph_id, updated_at, completed_at
       FROM mystery_instances
      WHERE authority_account_id=$1 AND status='completed'
      ORDER BY updated_at DESC, id DESC
      LIMIT 25`,
    [h.accountId],
  )).rows.map((r: DomainValue) => ({
    sourceId: cityIntelKeyForMystery(r),
    legacyId: `mystery:${r.id}`,
    kind: 'mystery',
    label: r.graph_id,
    district: ch.loc,
  }));

  const encounters = (await client.query(
    `SELECT id, scenario_id, district, completed_at, created_at
       FROM city_encounters
      WHERE owner_character_id=$1 AND owner_generation=$2 AND status IN ('won', 'truce')
      ORDER BY completed_at DESC NULLS LAST, created_at DESC, id DESC
      LIMIT 25`,
    [ch.id, Number(ch.generation || 1)],
  )).rows.map((r: DomainValue) => ({
    sourceId: cityIntelKeyForEncounter(r),
    legacyId: `encounter:${r.id}`,
    kind: 'encounter',
    label: r.scenario_id,
    district: r.district || ch.loc,
  }));

  const seenKeys = new Set<string>();
  const candidates: DomainValue[] = [];
  for (const c of [...mysteries, ...encounters]) {
    if (seenKeys.has(c.sourceId)) continue;
    seenKeys.add(c.sourceId);
    candidates.push(c);
  }
  const isClaimed = (c: DomainValue) => claimedSet.has(c.sourceId) || claimedSet.has(c.legacyId);
  const pick = wantedSource
    ? candidates.find((c: DomainValue) => c.sourceId === wantedSource || c.legacyId === wantedSource || c.sourceId.endsWith(`:${wantedSource}`) || c.legacyId.endsWith(`:${wantedSource}`))
    : candidates.find((c: DomainValue) => !isClaimed(c));

  if (!pick) {
    throw new GameError('no_city_intel', 'Complete a City case or district patrol encounter first to extract street intel.');
  }
  if (isClaimed(pick)) {
    throw new GameError('already_claimed', 'Street intel from that City case or encounter was already extracted.');
  }

  await client.query(
    'INSERT INTO city_intel_claims (account_id, source_id) VALUES ($1,$2)',
    [h.accountId, pick.sourceId],
  );
  const heatBefore = Number(ch.heat || 0);
  ch.heat = Math.max(0, heatBefore - 8);
  const tipDistrict = DISTRICTS.find((d: DomainValue) => d.id === pick.district)?.id || ch.loc;
  const tipUntil = new Date(Date.now() + 90 * 60 * 1000);
  await client.query(
    'UPDATE characters SET heat=$2, inside_tip_district=$3, inside_tip_until=$4 WHERE id=$1',
    [ch.id, ch.heat, tipDistrict, tipUntil],
  );
  ch.inside_tip_district = tipDistrict;
  ch.inside_tip_until = tipUntil;
  return {
    ok: true,
    op: 'city_intel_claimed',
    sourceId: pick.sourceId,
    sourceKind: pick.kind,
    label: pick.label,
    heatReduced: heatBefore - ch.heat,
    heatAfter: ch.heat,
    insideTip: {
      districtId: tipDistrict,
      districtName: districtName(tipDistrict),
      expiresAt: tipUntil.toISOString(),
    },
  };
}

// Wave 7 — Shadow Path L25+ Signature: 45-minute Shadow Cloak (+35% incoming search duration, −25% crime heat).
export async function activateShadowCloak(ch: CharacterRecord, client: PoolClientLike) {
  if (ch.path !== 'shadow') throw new GameError('path', 'Only the Shadow path commands the Shadow Cloak.');
  if (levelOf(Number(ch.respect)) < 25) throw new GameError('level', 'Reach level 25 on the Shadow path to unlock Shadow Cloak.');
  if (jailed(ch)) throw new GameError('jailed', 'Cannot cloak from inside a cell.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "You're already off-grid in a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', "You're already off-grid in witness protection.");
  const CLOAK_NERVE = 15;
  const CLOAK_MS = 45 * 60 * 1000;
  const CLOAK_CD_MS = 4 * 3600 * 1000;
  await client.query(
    'INSERT INTO character_tactical_state (actor_id, ancestor_peak_stats) VALUES ($1, 0) ON CONFLICT (actor_id) DO NOTHING',
    [String(ch.id)],
  );
  const row = (await client.query('SELECT * FROM character_tactical_state WHERE actor_id=$1 FOR UPDATE', [String(ch.id)])).rows[0];
  const cd = coolLeft(row?.cloak_cd_until);
  if (cd > 0) throw new GameError('cooldown', `Shadow Cloak is cooling down — ready in ${coolWait(cd)}.`, { cooldownSeconds: cd });
  if (Number(ch.nerve) < CLOAK_NERVE) throw new GameError('nerve', `Shadow Cloak takes ${CLOAK_NERVE} nerve.`);
  ch.nerve = Number(ch.nerve) - CLOAK_NERVE;
  const cloakUntil = new Date(Date.now() + CLOAK_MS);
  const cloakCdUntil = new Date(Date.now() + CLOAK_CD_MS);
  await client.query(
    'UPDATE character_tactical_state SET cloak_until=$2, cloak_cd_until=$3 WHERE actor_id=$1',
    [String(ch.id), cloakUntil, cloakCdUntil],
  );
  return {
    ok: true,
    op: 'shadow_cloak',
    nerveSpent: CLOAK_NERVE,
    cloakSeconds: Math.round(CLOAK_MS / 1000),
    cooldownSeconds: Math.round(CLOAK_CD_MS / 1000),
    expiresAt: cloakUntil.toISOString(),
  };
}

// Wave 7 — Weekly Cash Municipal Concession Auctions (late-game competitive cash sink).
export const MUNICIPAL_CONCESSIONS = Object.freeze([
  Object.freeze({
    kind: 'harbor_master',
    name: 'Harbor Master Charter',
    district: 'docks',
    minBid: 100000,
    perk: '−50% convoy dispatch fee & −15% port Coast Guard interdiction',
  }),
  Object.freeze({
    kind: 'police_patronage',
    name: 'Police Precinct Patronage',
    district: 'cathedral',
    minBid: 150000,
    perk: '−25% street crime heat & −20% personal front Bureau scrutiny growth',
  }),
  Object.freeze({
    kind: 'ward_boss',
    name: 'Ward Boss Zoning Charter',
    district: 'canal',
    minBid: 125000,
    perk: '+15 personal front defense & −15% personal front pad upkeep',
  }),
]);

export const CONCESSION_MIN_RAISE = 10000;

function concessionCloseForWeek(week: DomainValue) {
  return new Date((Number(week) + 1) * 7 * 86400000);
}

async function ensureWeeklyConcessions(db: Queryable, week: DomainValue = weekOf()) {
  const closesAt = concessionCloseForWeek(week);
  for (const c of MUNICIPAL_CONCESSIONS) {
    const cid = `${week}:${c.kind}`;
    await db.query(
      `INSERT INTO municipal_concessions (id, week, district, kind, winning_bid, closes_at)
       VALUES ($1, $2, $3, $4, 0, $5)
       ON CONFLICT (id) DO NOTHING`,
      [cid, week, c.district, c.kind, closesAt],
    );
  }
  await db.query(
    "UPDATE municipal_concessions SET district='cathedral' WHERE kind='police_patronage' AND district='midtown' AND settled_at IS NULL",
  );
}

export async function settleConcessionInTxn(client: PoolClientLike, concessionId: DomainValue) {
  const row = (await client.query('SELECT * FROM municipal_concessions WHERE id=$1 FOR UPDATE', [concessionId])).rows[0];
  if (!row || row.settled_at || new Date(row.closes_at).getTime() > Date.now()) return null;
  const bids = (await client.query(
    'SELECT * FROM cash_auction_bids WHERE concession_id=$1 ORDER BY amount DESC, updated_at ASC FOR UPDATE',
    [concessionId],
  )).rows;
  if (!bids.length) {
    await client.query('UPDATE municipal_concessions SET settled_at=now() WHERE id=$1', [concessionId]);
    return { id: concessionId, winnerAccount: null, winningBid: 0 };
  }
  // R4-H7-012 defense-in-depth: never award weekly municipal concessions to a banned account; burn their bid cleanly (0-drift).
  const acctIds = [...new Set(bids.map((b: DomainValue) => String(b.account_id)))];
  const bannedRows = (await client.query(
    "SELECT id FROM accounts WHERE id = ANY($1::text[]) AND status='banned'",
    [acctIds],
  )).rows;
  const bannedSet = new Set(bannedRows.map((r: DomainValue) => String(r.id)));
  let top: DomainValue = null;
  for (const b of bids) {
    if (bannedSet.has(String(b.account_id))) {
      const amt = Math.floor(Number(b.amount || 0));
      await client.query('DELETE FROM cash_auction_bids WHERE concession_id=$1 AND account_id=$2', [concessionId, b.account_id]);
      if (amt > 0) {
        await ledger(client, { currency: 'cash', amount: -amt, reason: 'concession:death', counterparty: concessionId });
      }
      continue;
    }
    top = b;
    break;
  }
  if (!top) {
    await client.query('UPDATE municipal_concessions SET settled_at=now() WHERE id=$1', [concessionId]);
    return { id: concessionId, winnerAccount: null, winningBid: 0 };
  }
  const winAmt = Math.floor(Number(top.amount));
  await client.query('DELETE FROM cash_auction_bids WHERE concession_id=$1 AND account_id=$2', [concessionId, top.account_id]);
  if (winAmt > 0) {
    await ledger(client, { currency: 'cash', amount: -winAmt, reason: 'concession:win', counterparty: concessionId });
  }
  await client.query(
    'UPDATE municipal_concessions SET holder_account=$2, holder_name=$3, winning_bid=$4, settled_at=now() WHERE id=$1',
    [concessionId, top.account_id, top.bidder_name, winAmt],
  );
  return { id: concessionId, winnerAccount: top.account_id, winnerName: top.bidder_name, winningBid: winAmt };
}

export async function sweepDueConcessions(pool: DbPool) {
  const due = (await pool.query(
    'SELECT id FROM municipal_concessions WHERE settled_at IS NULL AND closes_at <= now() ORDER BY id ASC LIMIT 20',
  )).rows;
  let settled = 0;
  for (const r of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await settleConcessionInTxn(client, r.id);
      await client.query('COMMIT');
      if (res) settled++;
    } catch {
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      client.release();
    }
  }
  return { settled };
}

export async function activeConcessionPerksOf(db: Queryable, accountId: DomainValue) {
  const base: { harborMaster: boolean; policePatronage: boolean; wardBoss: boolean; kinds: string[] } = {
    harborMaster: false,
    policePatronage: false,
    wardBoss: false,
    kinds: [],
  };
  if (!accountId) return base;
  const w = weekOf();
  const rows = (await db.query(
    `SELECT DISTINCT kind
       FROM municipal_concessions
      WHERE holder_account = $1
        AND settled_at IS NOT NULL
        AND (week = $2 OR week = $3)`,
    [accountId, w, w - 1],
  )).rows;
  const kinds: string[] = rows.map((r: DomainValue) => String(r.kind));
  return {
    harborMaster: kinds.includes('harbor_master'),
    policePatronage: kinds.includes('police_patronage'),
    wardBoss: kinds.includes('ward_boss'),
    kinds,
  };
}

export async function concessionsBoard(pool: DbPool, accountId: DomainValue = null) {
  const week = weekOf();
  await ensureWeeklyConcessions(pool, week);
  await sweepDueConcessions(pool);
  const rows = (await pool.query(
    'SELECT * FROM municipal_concessions WHERE week=$1 OR (week=$2 AND settled_at IS NOT NULL) ORDER BY week DESC, kind ASC',
    [week, week - 1],
  )).rows;
  const bids = (await pool.query(
    'SELECT concession_id, account_id, amount, bidder_name, updated_at FROM cash_auction_bids ORDER BY amount DESC, updated_at ASC',
  )).rows;
  const bidsByConc: DomainRow = {};
  for (const b of bids) {
    if (!bidsByConc[b.concession_id]) bidsByConc[b.concession_id] = [];
    bidsByConc[b.concession_id].push(b);
  }
  let refundableCash = 0;
  if (accountId) {
    for (const b of bids) {
      if (b.account_id !== accountId) continue;
      const conc = (await pool.query('SELECT settled_at FROM municipal_concessions WHERE id=$1', [b.concession_id])).rows[0];
      const top = (bidsByConc[b.concession_id] || [])[0];
      if (conc?.settled_at || (top && top.account_id !== accountId)) {
        refundableCash += Math.floor(Number(b.amount));
      }
    }
  }
  const activePerks = accountId ? await activeConcessionPerksOf(pool, accountId) : { harborMaster: false, policePatronage: false, wardBoss: false, kinds: [] as string[] };
  const current = rows.filter((r: DomainValue) => Number(r.week) === week).map((r: DomainValue) => {
    const cat = MUNICIPAL_CONCESSIONS.find((c: DomainValue) => c.kind === r.kind) || { name: r.kind, minBid: 100000, perk: '' };
    const cBids = bidsByConc[r.id] || [];
    const top = cBids[0] || null;
    const myBid = accountId ? cBids.find((b: DomainValue) => b.account_id === accountId) : null;
    const minNextBid = top ? Math.floor(Number(top.amount)) + CONCESSION_MIN_RAISE : cat.minBid;
    return {
      id: r.id,
      week: Number(r.week),
      kind: r.kind,
      name: cat.name,
      district: r.district,
      districtName: districtName(r.district),
      perk: cat.perk,
      minBid: cat.minBid,
      minNextBid,
      topBid: top ? Math.floor(Number(top.amount)) : Number(r.winning_bid || 0),
      topBidder: top ? top.bidder_name : (r.holder_name || null),
      myBid: myBid ? Math.floor(Number(myBid.amount)) : 0,
      isLeading: Boolean(accountId && ((top && top.account_id === accountId) || (!top && r.holder_account === accountId))),
      closesAt: new Date(r.closes_at).toISOString(),
      settled: Boolean(r.settled_at),
      holderName: r.holder_name || null,
    };
  });
  const reigning = rows.filter((r: DomainValue) => r.settled_at && r.holder_account).map((r: DomainValue) => {
    const cat = MUNICIPAL_CONCESSIONS.find((c: DomainValue) => c.kind === r.kind) || { name: r.kind, perk: '' };
    return {
      id: r.id,
      week: Number(r.week),
      kind: r.kind,
      name: cat.name,
      holderName: r.holder_name,
      isMine: Boolean(accountId && r.holder_account === accountId),
      winningBid: Number(r.winning_bid || 0),
      perk: cat.perk,
    };
  });
  return {
    week,
    minRaise: CONCESSION_MIN_RAISE,
    concessions: current,
    reigning,
    refundableCash,
    activePerks,
  };
}

export async function bidConcession(ch: CharacterRecord, rawId: DomainValue, rawAmount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No bidding on municipal charters from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before bidding on municipal charters.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before bidding on municipal charters.');
  if (witproActive(ch)) throw new GameError('witpro', 'No municipal charter bidding from witness protection.');
  if (ch.indicted_at) throw new GameError('indicted', 'Cannot escrow cash in municipal charter auctions while under federal RICO indictment — settle your case first.');
  const week = weekOf();
  await ensureWeeklyConcessions(client, week);
  if (typeof rawId !== 'string' || !rawId.trim() || rawId.includes('\0')) throw new GameError('not_found', 'No such municipal concession auction.');
  const key = rawId.trim();
  const concId = key.includes(':') ? key : `${week}:${key}`;
  await settleConcessionInTxn(client, concId);
  const conc = (await client.query('SELECT * FROM municipal_concessions WHERE id=$1 FOR UPDATE', [concId])).rows[0];
  if (!conc) throw new GameError('not_found', 'No such municipal concession auction.');
  if (conc.settled_at || new Date(conc.closes_at).getTime() <= Date.now()) {
    throw new GameError('closed', 'That municipal concession auction has already closed.');
  }
  const cat = MUNICIPAL_CONCESSIONS.find((c: DomainValue) => c.kind === conc.kind);
  if (!cat) throw new GameError('not_found', 'Unknown municipal concession charter.');
  const amount = parseStrictInt(rawAmount, 'amount', `Bid for ${cat.name} must be a whole-dollar integer.`);
  if (amount < cat.minBid) {
    throw new GameError('min_bid', `Minimum bid for ${cat.name} is ${usd(cat.minBid)}.`);
  }
  const bids = (await client.query(
    'SELECT * FROM cash_auction_bids WHERE concession_id=$1 ORDER BY amount DESC, updated_at ASC FOR UPDATE',
    [concId],
  )).rows;
  const top = bids[0] || null;
  const minNext = top ? Math.floor(Number(top.amount)) + CONCESSION_MIN_RAISE : cat.minBid;
  if (amount < minNext) {
    throw new GameError('outbid', `Next bid on ${cat.name} must be at least ${usd(minNext)}.`, { minNextBid: minNext });
  }
  const mine = bids.find((b: DomainValue) => b.account_id === h.accountId) || null;
  const prior = mine ? Math.floor(Number(mine.amount)) : 0;
  const delta = amount - prior;
  if (delta <= 0) throw new GameError('outbid', 'Your new bid must exceed your existing escrowed bid.');
  if (Number(ch.cash) < delta) {
    throw new GameError('cash', `Raising your bid to ${usd(amount)} requires ${usd(delta)} cash on hand.`);
  }
  ch.cash = Number(ch.cash) - delta;
  await client.query(
    `INSERT INTO cash_auction_bids (concession_id, account_id, bidder_character, amount, bidder_name, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (concession_id, account_id) DO UPDATE SET bidder_character=$3, amount=$4, bidder_name=$5, updated_at=now()`,
    [concId, h.accountId, ch.id, amount, ch.name],
  );
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -delta, reason: 'concession:bid', counterparty: concId });
  return {
    ok: true,
    op: 'concession_bid',
    concessionId: concId,
    kind: conc.kind,
    name: cat.name,
    bid: amount,
    addedEscrow: delta,
    closesAt: new Date(conc.closes_at).toISOString(),
  };
}

export async function claimConcessionRefund(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No claiming municipal charter refunds from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before claiming refunds.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before claiming municipal charter refunds.');
  if (witproActive(ch)) throw new GameError('witpro', 'No claiming municipal charter refunds from witness protection.');
  const dueIds = (await client.query(
    'SELECT id FROM municipal_concessions WHERE settled_at IS NULL AND closes_at <= now() ORDER BY id ASC',
  )).rows.map((r: DomainValue) => String(r.id));
  const myBidIds = (await client.query(
    'SELECT concession_id FROM cash_auction_bids WHERE account_id=$1 ORDER BY concession_id ASC',
    [h.accountId],
  )).rows.map((r: DomainValue) => String(r.concession_id));
  const dueSet = new Set(dueIds);
  const myBidSet = new Set(myBidIds);
  const allIds = [...new Set([...dueIds, ...myBidIds])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let refunded = 0;
  const settledIds: string[] = [];
  for (const cid of allIds) {
    if (dueSet.has(cid)) {
      await settleConcessionInTxn(client, cid);
    }
    if (!myBidSet.has(cid)) continue;
    const conc = (await client.query('SELECT * FROM municipal_concessions WHERE id=$1 FOR UPDATE', [cid])).rows[0];
    const allBids = (await client.query(
      'SELECT * FROM cash_auction_bids WHERE concession_id=$1 ORDER BY amount DESC, updated_at ASC FOR UPDATE',
      [cid],
    )).rows;
    const mine = allBids.find((b: DomainValue) => b.account_id === h.accountId);
    if (!mine) continue;
    if (mine.bidder_character && mine.bidder_character !== ch.id) continue;
    const top = allBids[0];
    const isOutbidOrSettled = Boolean(conc?.settled_at) || Boolean(top && top.account_id !== h.accountId);
    if (!isOutbidOrSettled) continue;
    const amt = Math.floor(Number(mine.amount));
    await client.query('DELETE FROM cash_auction_bids WHERE concession_id=$1 AND account_id=$2', [cid, h.accountId]);
    if (amt > 0) {
      refunded += amt;
      settledIds.push(cid);
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: amt, reason: 'concession:refund', counterparty: cid });
    }
  }
  if (refunded <= 0) throw new GameError('nothing', 'No outbid municipal charter escrow waiting for refund.');
  ch.cash = Number(ch.cash) + refunded;
  return {
    ok: true,
    op: 'concession_refund',
    refunded,
    concessions: settledIds,
  };
}

export const CAPO_PRIORITY_LOOPS = Object.freeze([
  'balanced',
  'trade',
  'empire',
  'retainers',
  'scores',
  'hotloot',
]);

async function maxCapoDirectiveSpendCap(db: Queryable, accountId: string): Promise<number> {
  const baseCap = 5_000_000;
  if (!accountId) return baseCap;
  let bonus = 0;
  const isTxClient = typeof (db as DomainValue)?.release === 'function';
  let hasSp = false;
  if (isTxClient) {
    try { await db.query('SAVEPOINT sp_capo_spend_cap'); hasSp = true; } catch { /* not in tx */ }
  }
  try {
    const chRow = (await db.query('SELECT respect FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
    if (chRow) {
      bonus += endgameMilestonesOf(levelOf(Number(chRow.respect || 0))).capoDirectiveCapBonus || 0;
    }
    const deedLvlRow = (await db.query(
      `SELECT COALESCE(MAX(du.level), 0) AS lvl
         FROM street_deeds sd
         JOIN deed_upgrades du ON du.deed_name = sd.name
        WHERE sd.account_id = $1`,
      [accountId],
    )).rows[0];
    if (Number(deedLvlRow?.lvl || 0) >= 2) bonus += 2_500_000;
    if (hasSp) await db.query('RELEASE SAVEPOINT sp_capo_spend_cap').catch(() => {});
  } catch {
    if (hasSp) {
      await db.query('ROLLBACK TO SAVEPOINT sp_capo_spend_cap').catch(() => {});
      await db.query('RELEASE SAVEPOINT sp_capo_spend_cap').catch(() => {});
    }
  }
  return baseCap + bonus;
}

export async function capoDirectivesBoard(db: Queryable, accountId: string) {
  const row = accountId
    ? (await db.query('SELECT * FROM capo_directives WHERE account_id=$1', [accountId])).rows[0]
    : null;
  const curDay = dayOf();
  const maxDailySpendCap = await maxCapoDirectiveSpendCap(db, accountId);
  const dailySpendCap = Number(row?.daily_spend_cap || 100000);
  const spentToday = Number(row?.spent_day || 0) === curDay ? Number(row?.spent_today || 0) : 0;
  return {
    configured: Boolean(row),
    autoSafeRounds: Boolean(row?.auto_safe_rounds),
    minRoundsTake: Number(row?.min_rounds_take || 5000),
    autoPadUpkeep: Boolean(row?.auto_pad_upkeep),
    autoRepayMarker: Boolean(row?.auto_repay_marker),
    autoTerritoryUpkeep: Boolean(row?.auto_territory_upkeep),
    autoRepayP2pLoan: Boolean(row?.auto_repay_p2p_loan),
    preferredDistrict: row?.preferred_district || null,
    priorityLoop: row?.priority_loop || 'balanced',
    dailySpendCap,
    maxDailySpendCap,
    spentToday,
    remainingSpendToday: Math.max(0, dailySpendCap - spentToday),
    lastRunAt: row?.last_run_at ? new Date(row.last_run_at).toISOString() : null,
    updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
    priorityLoops: CAPO_PRIORITY_LOOPS,
  };
}

export async function setCapoDirectives(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  const accountId = h.accountId || ch.account_id;
  const cur = (await client.query('SELECT * FROM capo_directives WHERE account_id=$1 FOR UPDATE', [accountId])).rows[0] || null;
  const input = (body && typeof body === 'object' ? body : {}) as DomainRow;

  const autoSafeRounds = input.autoSafeRounds !== undefined
    ? parseStrictBool(input.autoSafeRounds, 'autoSafeRounds')
    : Boolean(cur?.auto_safe_rounds);
  let minRoundsTake = Number(cur?.min_rounds_take || 5000);
  if (input.minRoundsTake !== undefined) {
    const v = parseStrictInt(input.minRoundsTake, 'amount', 'Minimum rounds take must be a whole-dollar integer between $1,000 and $1,000,000.');
    if (v < 1000 || v > 1000000) {
      throw new GameError('amount', 'Minimum rounds take must be between $1,000 and $1,000,000.');
    }
    minRoundsTake = v;
  }
  const autoPadUpkeep = input.autoPadUpkeep !== undefined
    ? parseStrictBool(input.autoPadUpkeep, 'autoPadUpkeep')
    : Boolean(cur?.auto_pad_upkeep);
  const autoRepayMarker = input.autoRepayMarker !== undefined
    ? parseStrictBool(input.autoRepayMarker, 'autoRepayMarker')
    : Boolean(cur?.auto_repay_marker);
  const autoTerritoryUpkeep = input.autoTerritoryUpkeep !== undefined
    ? parseStrictBool(input.autoTerritoryUpkeep, 'autoTerritoryUpkeep')
    : Boolean(cur?.auto_territory_upkeep);
  const autoRepayP2pLoan = input.autoRepayP2pLoan !== undefined
    ? parseStrictBool(input.autoRepayP2pLoan, 'autoRepayP2pLoan')
    : Boolean(cur?.auto_repay_p2p_loan);

  let preferredDistrict: string | null = cur?.preferred_district ? String(cur.preferred_district) : null;
  if (input.preferredDistrict !== undefined) {
    if (input.preferredDistrict === null || input.preferredDistrict === '') {
      preferredDistrict = null;
    } else {
      const dist = DISTRICTS.find((d: DomainValue) => d.id === input.preferredDistrict);
      if (!dist) throw new GameError('bad_district', 'Choose a valid city district.');
      preferredDistrict = String(dist.id);
    }
  }

  let priorityLoop = cur?.priority_loop ? String(cur.priority_loop) : 'balanced';
  if (input.priorityLoop !== undefined) {
    if (input.priorityLoop === null || input.priorityLoop === '') {
      priorityLoop = 'balanced';
    } else {
      if (typeof input.priorityLoop !== 'string' || !CAPO_PRIORITY_LOOPS.includes(input.priorityLoop)) {
        throw new GameError('bad_loop', `Supported priority loops: ${CAPO_PRIORITY_LOOPS.join(', ')}.`);
      }
      priorityLoop = input.priorityLoop;
    }
  }

  let dailySpendCap = Number(cur?.daily_spend_cap || 100000);
  if (input.dailySpendCap !== undefined) {
    const maxCap = await maxCapoDirectiveSpendCap(client, accountId);
    const cap = parseStrictInt(input.dailySpendCap, 'amount', `Daily spend cap must be a whole-dollar integer between $10,000 and ${usd(maxCap)}.`);
    if (cap < 10000 || cap > maxCap) {
      throw new GameError('amount', `Daily spend cap must be between $10,000 and ${usd(maxCap)}.`);
    }
    dailySpendCap = cap;
  }

  await client.query(
    `INSERT INTO capo_directives
       (account_id, auto_safe_rounds, min_rounds_take, auto_pad_upkeep, auto_repay_marker, auto_territory_upkeep, auto_repay_p2p_loan, preferred_district, priority_loop, daily_spend_cap, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     ON CONFLICT (account_id) DO UPDATE SET
       auto_safe_rounds = $2,
       min_rounds_take = $3,
       auto_pad_upkeep = $4,
       auto_repay_marker = $5,
       auto_territory_upkeep = $6,
       auto_repay_p2p_loan = $7,
       preferred_district = $8,
       priority_loop = $9,
       daily_spend_cap = $10,
       updated_at = now()`,
    [accountId, autoSafeRounds, minRoundsTake, autoPadUpkeep, autoRepayMarker, autoTerritoryUpkeep, autoRepayP2pLoan, preferredDistrict, priorityLoop, dailySpendCap],
  );
  return {
    ok: true,
    op: 'capo_directives',
    directives: await capoDirectivesBoard(client, accountId),
  };
}

export async function sweepCapoDirectives(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT d.account_id
       FROM capo_directives d
       JOIN characters c ON c.account_id = d.account_id AND c.alive
      WHERE (d.auto_safe_rounds OR d.auto_pad_upkeep OR d.auto_repay_marker OR d.auto_territory_upkeep OR d.auto_repay_p2p_loan)
        AND (c.jail_until IS NULL OR c.jail_until <= now())
        AND (c.hosp_until IS NULL OR c.hosp_until <= now())
        AND (c.safe_until IS NULL OR c.safe_until <= now())
        AND (c.witpro_until IS NULL OR c.witpro_until <= now())
        AND NOT EXISTS (
          SELECT 1 FROM bleed_outs b
           WHERE b.victim_id = c.id AND b.status = 'bleeding'
        )
      ORDER BY COALESCE(d.last_run_at, '1970-01-01T00:00:00Z'::timestamptz) ASC, d.account_id ASC
      LIMIT 40`,
  )).rows;
  let swept = 0;
  let roundsSwept = 0;
  let upkeepSettled = 0;
  let markersRepaid = 0;
  let territoryUpkeepSettled = 0;
  let p2pLoansRepaid = 0;
  const curDay = dayOf();
  for (const r of rows) {
    const lockHooks = createSyndicateRoundsLockHooks();
    const res = await withCharacter(pool, r.account_id, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
      const dir = (await client.query('SELECT * FROM capo_directives WHERE account_id=$1 FOR UPDATE', [ch.account_id])).rows[0];
      if (!dir || (!dir.auto_safe_rounds && !dir.auto_pad_upkeep && !dir.auto_repay_marker && !dir.auto_territory_upkeep && !dir.auto_repay_p2p_loan)) {
        return { skipped: true };
      }
      if (jailed(ch) || hospitalized(ch) || safeHoused(ch) || witproActive(ch)) {
        await client.query(
          'UPDATE capo_directives SET last_run_at=now(), updated_at=now() WHERE account_id=$1',
          [ch.account_id],
        );
        return { skipped: true };
      }

      let spentToday = Number(dir.spent_day || 0) === curDay ? Number(dir.spent_today || 0) : 0;
      const spendCap = Math.max(0, Number(dir.daily_spend_cap || 100000));
      const cashReserve = 1000;
      let didRounds = false;
      let didUpkeep = false;
      let didRepay = false;
      let didTerritoryUpkeep = false;
      let totalUpkeepPaid = 0;
      const p2pCandidates: Array<{ loanId: string; lenderId: string }> = [];

      if (dir.auto_safe_rounds && !ch.indicted_at) {
        const fronts = await businessesOf(client, ch.id);
        const safePending = fronts
          .filter((f: DomainValue) => !f.raidRisk && !f.cold && Number(f.pending || 0) > 0)
          .reduce((sum: number, f: DomainValue) => sum + Number(f.pending || 0), 0);
        const tribPending = Math.max(0, Math.floor(Number(
          (await client.query('SELECT pending_cash FROM syndicate_tribute WHERE recruiter_account=$1', [ch.account_id])).rows[0]?.pending_cash || 0,
        )));
        if (safePending + tribPending >= Number(dir.min_rounds_take || 5000)) {
          const rOut = await runSyndicateRounds(
            ch,
            client,
            h,
            { safeOnly: true },
            { skipPadUpkeep: true, prelockedCharIds: lockHooks.prelockedCharIds },
          );
          if (Number(rOut.businessCollected || 0) > 0 || Number(rOut.tributeClaimed || 0) > 0 || Number(rOut.territoryCollected || 0) > 0) {
            didRounds = true;
          }
        }
      }

      if (dir.auto_pad_upkeep) {
        const bizRows = (await client.query('SELECT * FROM businesses WHERE character_id=$1 ORDER BY id FOR UPDATE', [ch.id])).rows;
        const nowMs = Date.now();
        const ownerLvl = levelOf(Number(ch.respect));
        const frontIncomeMult = Math.max(1, pathFx(ch, 'frontIncome'));
        const discountByDist = new Map<string, number>();
        const discountFor = async (dist: string) => {
          if (discountByDist.has(dist)) return discountByDist.get(dist)!;
          let mult = 1;
          if (ch.account_id) {
            const curWeek = weekOf();
            const wardConc = (await client.query(
              `SELECT 1 FROM municipal_concessions
                WHERE holder_account=$1 AND kind='ward_boss' AND settled_at IS NOT NULL AND (week=$2 OR week=$3)
                LIMIT 1`,
              [ch.account_id, curWeek, curWeek - 1],
            )).rows[0];
            if (wardConc) mult *= 0.85;
            const ks = (await client.query(
              `SELECT 1 FROM item_instances
                WHERE state='active' AND definition_hash IS NULL AND template_id=$3
                  AND ((owner_scope='account' AND owner_id=$1) OR (owner_scope='character' AND owner_id=$2))
                LIMIT 1`,
              [ch.account_id, ch.id, `item:district_${dist}_keepsake`],
            )).rows[0];
            if (ks) mult *= 0.90;
          }
          const gangId = h?.owned?.gangId;
          if (gangId) {
            const aura = await activeDistrictRacketAura(client, gangId, dist);
            mult *= aura.upkeepMult;
          }
          const doc: DomainValue = bloodlineDoctrineOf(h?.acct?.bloodline_doctrine);
          const docUpkeepMult = typeof doc?.upkeepMult === 'number' ? doc.upkeepMult : (doc?.id === 'kingpin' ? 0.90 : 1);
          mult *= docUpkeepMult;
          const clamped = Math.max(BUSINESS_UPKEEP_DISCOUNT_FLOOR, mult);
          discountByDist.set(dist, clamped);
          return clamped;
        };
        for (const b of bizRows) {
          const rawOwed = upkeepOwed(b, rowPadCount(b, bizRows), nowMs, ownerLvl, frontIncomeMult);
          if (rawOwed <= 0) continue;
          const discountMult = await discountFor(String(b.district || ch.loc || 'docks'));
          const owed = discountMult !== 1 ? Math.max(1, Math.floor(rawOwed * discountMult)) : rawOwed;
          if (spentToday + owed > spendCap || Number(ch.cash) - owed < cashReserve) continue;
          ch.cash = Number(ch.cash) - owed;
          spentToday += owed;
          totalUpkeepPaid += owed;
          didUpkeep = true;
          await client.query('UPDATE businesses SET upkeep_at=now() WHERE id=$1', [b.id]);
          await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -owed, reason: 'directive:upkeep' });
        }
        if (didUpkeep) h.owned.businesses = await businessesOf(client, ch.id);
      }

      if (dir.auto_territory_upkeep && h.owned.gangId && (h.owned.gangRole === 'boss' || h.owned.gangRole === 'underboss')) {
        const rackets = await territoryOf(client, h.owned.gangId) as Array<{ upkeepOwed?: unknown }>;
        const owedAmounts = rackets
          .map((rk) => Math.max(0, Math.floor(Number(rk.upkeepOwed || 0))))
          .filter((n) => n > 0);
        if (owedAmounts.length > 0) {
          const gangRow = (await client.query('SELECT treasury FROM gangs WHERE id=$1', [h.owned.gangId])).rows[0];
          const treasury = Math.max(0, Math.floor(Number(gangRow?.treasury || 0)));
          const totalOwed = owedAmounts.reduce((sum, n) => sum + n, 0);
          const minOwed = Math.min(...owedAmounts);
          const maxPayable = Math.min(treasury, totalOwed);
          if (treasury >= minOwed && maxPayable > 0 && spentToday + maxPayable <= spendCap) {
            await client.query('SAVEPOINT capo_terr_upkeep');
            try {
              const tOut = await payTerritoryUpkeep(ch, client, h);
              await client.query('RELEASE SAVEPOINT capo_terr_upkeep');
              const paid = Math.max(0, Math.floor(Number(tOut?.paid || 0)));
              if (paid > 0) {
                spentToday += paid;
                didTerritoryUpkeep = true;
              }
            } catch {
              await client.query('ROLLBACK TO SAVEPOINT capo_terr_upkeep');
              await client.query('RELEASE SAVEPOINT capo_terr_upkeep');
            }
          }
        }
      }

      if (dir.auto_repay_marker) {
        const marker = (await client.query(
          "SELECT id, principal, rate FROM loans WHERE borrower_character=$1 AND lender_character='HOUSE' AND status='active'",
          [ch.id],
        )).rows[0];
        if (marker) {
          const owed = loanOwed(marker.principal, marker.rate);
          if (owed > 0 && spentToday + owed <= spendCap && Number(ch.cash) - owed >= cashReserve) {
            await repayHouseLoan(ch, client, h);
            spentToday += owed;
            didRepay = true;
          }
        }
      }

      if (dir.auto_repay_p2p_loan) {
        const p2pRows = (await client.query(
          `SELECT l.id, l.lender_character, l.principal, l.rate
             FROM loans l
             JOIN characters lender ON lender.id = l.lender_character AND lender.alive
            WHERE l.borrower_character = $1
              AND l.lender_character <> 'HOUSE'
              AND l.status = 'active'
              AND l.due_at IS NOT NULL
              AND l.due_at <= now() + interval '6 hours'
            ORDER BY l.due_at ASC, l.id ASC
            LIMIT 4`,
          [ch.id],
        )).rows as Array<{ id: string; lender_character: string; principal: unknown; rate: unknown }>;
        let projectedSpent = spentToday;
        let projectedCash = Number(ch.cash || 0);
        for (const loan of p2pRows) {
          const owed = loanOwed(loan.principal, loan.rate);
          if (owed <= 0) continue;
          if (projectedSpent + owed > spendCap || projectedCash - owed < cashReserve) continue;
          p2pCandidates.push({ loanId: String(loan.id), lenderId: String(loan.lender_character) });
          projectedSpent += owed;
          projectedCash -= owed;
        }
      }

      await client.query(
        'UPDATE capo_directives SET spent_today=$2, spent_day=$3, last_run_at=now(), updated_at=now() WHERE account_id=$1',
        [ch.account_id, spentToday, curDay],
      );
      if (totalUpkeepPaid > 0) {
        const houseTax = Math.floor(totalUpkeepPaid * BUSINESS_HOUSE_TAX_BPS / 10000);
        if (houseTax > 0) {
          await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [houseTax]);
        }
      }
      return { skipped: false, didRounds, didUpkeep, didRepay, didTerritoryUpkeep, p2pCandidates };
    }, lockHooks).catch(() => null);
    if (res && !res.skipped) {
      swept++;
      if (res.didRounds) roundsSwept++;
      if (res.didUpkeep) upkeepSettled++;
      if (res.didRepay) markersRepaid++;
      if (res.didTerritoryUpkeep) territoryUpkeepSettled++;
      const candidates = Array.isArray(res.p2pCandidates) ? res.p2pCandidates : [];
      for (const cand of candidates) {
        const p2pOut = await withTwoCharacters(pool, r.account_id, cand.lenderId, async (ch2: CharacterRecord, lender: CharacterRecord, client2: PoolClientLike, h2: ActionContext) => {
          const dir2 = (await client2.query('SELECT * FROM capo_directives WHERE account_id=$1 FOR UPDATE', [ch2.account_id])).rows[0];
          if (!dir2 || !dir2.auto_repay_p2p_loan) return { paid: 0 };
          if (jailed(ch2) || hospitalized(ch2) || safeHoused(ch2) || witproActive(ch2)) return { paid: 0 };
          const loan = (await client2.query(
            `SELECT id, principal, rate, due_at, lender_character, borrower_character
               FROM loans
              WHERE id=$1 AND status='active' AND borrower_character=$2 AND lender_character=$3
                AND due_at IS NOT NULL AND due_at <= now() + interval '6 hours'
              FOR UPDATE`,
            [cand.loanId, ch2.id, lender.id],
          )).rows[0];
          if (!loan) return { paid: 0 };
          const owed = loanOwed(loan.principal, loan.rate);
          const spentNow = Number(dir2.spent_day || 0) === curDay ? Number(dir2.spent_today || 0) : 0;
          const capNow = Math.max(0, Number(dir2.daily_spend_cap || 100000));
          const cashReserve = 1000;
          if (owed <= 0 || spentNow + owed > capNow || Number(ch2.cash) - owed < cashReserve) return { paid: 0 };
          await repayLoan(ch2, lender, cand.loanId, client2, h2);
          await client2.query(
            'UPDATE capo_directives SET spent_today=$2, spent_day=$3, last_run_at=now(), updated_at=now() WHERE account_id=$1',
            [ch2.account_id, spentNow + owed, curDay],
          );
          return { paid: owed };
        }, { meet: false }).catch(() => null);
        if (p2pOut && Number(p2pOut.paid || 0) > 0) p2pLoansRepaid++;
      }
    }
  }
  return { swept, roundsSwept, upkeepSettled, markersRepaid, territoryUpkeepSettled, p2pLoansRepaid };
}

const titleCaseStreet = (raw: DomainValue) =>
  String(raw || '').replace(/\b[a-z]/g, (c: string) => c.toUpperCase());

const warrantTabOf = (kind: DomainValue) =>
  kind === 'heist' ? 'scores' : kind === 'family' ? 'family' : kind === 'rival' ? 'pvp' : 'crew';

export async function classifiedsBoard(pool: Queryable, viewerAccountId: DomainValue = null) {
  const nowDate = new Date();
  const cutoff48h = new Date(nowDate.getTime() - 48 * 3600 * 1000);

  const warrantCount = Number((await pool.query(
    `SELECT COUNT(*) n FROM syndicate_warrants
      WHERE created_at > $1 AND kind IN ('crew', 'heist', 'family', 'rival')`,
    [cutoff48h],
  )).rows[0]?.n || 0);
  const rawWarrantRows = (await pool.query(
    `SELECT id, creator_account, creator_name, ref_code, kind, headline, target_name, created_at
       FROM syndicate_warrants
      WHERE created_at > $1 AND kind IN ('crew', 'heist', 'family', 'rival')
      ORDER BY created_at DESC LIMIT 48`,
    [cutoff48h],
  )).rows;
  const seenWarrantCreators = new Set<string>();
  const warrantRows: DomainValue[] = [];
  for (const r of rawWarrantRows) {
    const creatorKey = String(r.creator_account || '');
    if (seenWarrantCreators.has(creatorKey)) continue;
    seenWarrantCreators.add(creatorKey);
    warrantRows.push(r);
    if (warrantRows.length >= 12) break;
  }

  const b2bCount = Number((await pool.query(
    "SELECT COUNT(*) n FROM business_b2b_orders WHERE status = 'open'",
  )).rows[0]?.n || 0);
  const b2bRows = (await pool.query(
    `SELECT id, buyer_account, buyer_name, district, item_kind, qty, price, created_at
       FROM business_b2b_orders
      WHERE status = 'open'
      ORDER BY created_at DESC LIMIT 12`,
  )).rows;

  const staleRetainerCutoff = new Date(nowDate.getTime() - 30 * 60 * 1000);
  const retainerViewer = viewerAccountId || '';
  const retainerCount = Number((await pool.query(
    `SELECT COUNT(*) n FROM agent_retainers
      WHERE status = 'open'
        AND (target_agent_account IS NULL
             OR target_agent_account = $1
             OR employer_account = $1
             OR created_at <= $2)`,
    [retainerViewer, staleRetainerCutoff],
  )).rows[0]?.n || 0);
  const retainerRows = (await pool.query(
    `SELECT id, employer_account, employer_name, duty, district, reward, created_at
       FROM agent_retainers
      WHERE status = 'open'
        AND (target_agent_account IS NULL
             OR target_agent_account = $1
             OR employer_account = $1
             OR created_at <= $2)
      ORDER BY created_at DESC LIMIT 12`,
    [retainerViewer, staleRetainerCutoff],
  )).rows;

  const sabotageCount = Number((await pool.query(
    "SELECT COUNT(*) n FROM sabotage_contracts WHERE status = 'open' AND expires_at > $1",
    [nowDate],
  )).rows[0]?.n || 0);
  const sabotageRows = (await pool.query(
    `SELECT s.id, s.target_kind, s.district, s.reward, s.created_at, c.account_id AS poster_account
       FROM sabotage_contracts s
       LEFT JOIN characters c ON c.id = s.poster_character
      WHERE s.status = 'open' AND s.expires_at > $1
      ORDER BY s.created_at DESC LIMIT 12`,
    [nowDate],
  )).rows;

  const deedOfferCount = Number((await pool.query(
    "SELECT COUNT(*) n FROM street_deed_offers WHERE status = 'open' AND expires_at > $1",
    [nowDate],
  )).rows[0]?.n || 0);
  const deedOfferRows = (await pool.query(
    `SELECT id, buyer_account, buyer_name, street_name_lc, district, amount, created_at
       FROM street_deed_offers
      WHERE status = 'open' AND expires_at > $1
      ORDER BY created_at DESC LIMIT 12`,
    [nowDate],
  )).rows;

  const items: DomainValue[] = [
    ...warrantRows.map((r: DomainValue) => ({
      id: r.id,
      category: 'warrant',
      kind: r.kind,
      creator_name: r.creator_name,
      creatorName: r.creator_name,
      headline: r.headline,
      target_name: r.target_name || null,
      targetName: r.target_name || null,
      refCode: r.ref_code || null,
      actionTab: warrantTabOf(r.kind),
      mine: Boolean(viewerAccountId && r.creator_account === viewerAccountId),
      createdAt: r.created_at,
    })),
    ...b2bRows.map((r: DomainValue) => ({
      id: r.id,
      category: 'b2b',
      kind: 'b2b',
      buyerName: r.buyer_name,
      district: r.district,
      districtName: districtName(r.district),
      itemKind: r.item_kind,
      qty: Number(r.qty),
      price: Number(r.price),
      headline: `${r.buyer_name} buying ${Number(r.qty)} ${r.item_kind === 'stock_any' ? 'front stock' : r.item_kind} in ${districtName(r.district)} ($${Number(r.price).toLocaleString()})`,
      actionTab: 'empire',
      mine: Boolean(viewerAccountId && r.buyer_account === viewerAccountId),
      createdAt: r.created_at,
    })),
    ...retainerRows.map((r: DomainValue) => ({
      id: r.id,
      category: 'retainer',
      kind: 'retainer',
      employerName: r.employer_name,
      duty: r.duty,
      dutyName: retainerDutyOf(r.duty)?.name || r.duty,
      district: r.district,
      districtName: districtName(r.district),
      reward: Number(r.reward),
      headline: `${r.employer_name} offering $${Number(r.reward).toLocaleString()} for ${retainerDutyOf(r.duty)?.name || r.duty} in ${districtName(r.district)}`,
      actionTab: 'life',
      mine: Boolean(viewerAccountId && r.employer_account === viewerAccountId),
      createdAt: r.created_at,
    })),
    ...sabotageRows.map((r: DomainValue) => ({
      id: r.id,
      category: 'sabotage',
      kind: 'sabotage',
      targetKind: r.target_kind,
      district: r.district,
      districtName: districtName(r.district),
      reward: Number(r.reward),
      headline: `$${Number(r.reward).toLocaleString()} sabotage bounty on a ${r.target_kind} in ${districtName(r.district)}`,
      actionTab: 'pvp',
      mine: Boolean(viewerAccountId && r.poster_account === viewerAccountId),
      createdAt: r.created_at,
    })),
    ...deedOfferRows.map((r: DomainValue) => ({
      id: r.id,
      category: 'deed_offer',
      kind: 'deed_offer',
      buyerName: r.buyer_name,
      streetName: titleCaseStreet(r.street_name_lc),
      district: r.district,
      districtName: districtName(r.district),
      amount: Number(r.amount),
      headline: `${r.buyer_name} bid $${Number(r.amount).toLocaleString()} for ${titleCaseStreet(r.street_name_lc)} (${districtName(r.district)})`,
      actionTab: 'deeds',
      mine: Boolean(viewerAccountId && r.buyer_account === viewerAccountId),
      createdAt: r.created_at,
    })),
  ];

  const classifieds = items
    .sort((a: DomainValue, b: DomainValue) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 24);

  return {
    classifieds,
    counts: {
      warrants: warrantCount,
      b2b: b2bCount,
      retainers: retainerCount,
      sabotage: sabotageCount,
      deedOffers: deedOfferCount,
    },
  };
}

export async function useRookieBail(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (!jailed(ch)) throw new GameError('not_jailed', 'You are not in lockup right now.');
  if (inHole(ch)) throw new GameError('in_hole', 'Not even a fixer can pull strings from the hole.');
  if (h.acct?.agent_flag) throw new GameError('agent', "Agent accounts don't get the rookie fixer's bail.");
  const lvl = levelOf(Number(ch.respect || 0));
  if (lvl > FIRST_SESSION_GRACE.ROOKIE_BAIL_MAX_LVL) {
    throw new GameError('level', `The rookie fixer's free bail only covers up to level ${FIRST_SESSION_GRACE.ROOKIE_BAIL_MAX_LVL}.`);
  }
  const tac = (await client.query(
    'SELECT rookie_bail_used FROM character_tactical_state WHERE actor_id=$1 FOR UPDATE',
    [String(ch.id)],
  )).rows[0];
  if (tac?.rookie_bail_used) {
    throw new GameError('used', 'You already burned your one free rookie fixer bail.');
  }
  if (!await takeAccountDailyClaim(client, ch.account_id, 0, 'rookie_bail', 'used')) {
    throw new GameError('used', 'Your bloodline already burned its one free rookie fixer bail.');
  }
  await client.query(
    `INSERT INTO character_tactical_state (actor_id, rookie_bail_used)
     VALUES ($1, true)
     ON CONFLICT (actor_id) DO UPDATE SET rookie_bail_used=true`,
    [String(ch.id)],
  );
  ch.jail_until = null;
  if (h.owned?.tactical) h.owned.tactical.rookieBailUsed = true;
  await h.track(client, h.accountId, 'rookie_bail', { level: lvl });
  return { ok: true, bailed: true, rookieBail: true };
}

// Mod-ban cleanup helper (R4-H7-012): burns banned account's municipal concession bids with §10.4 zero-drift.
export async function voidConcessionBidsAtBan(client: PoolClientLike, accountId: DomainValue) {
  const acctStr = String(accountId);
  const bids = (await client.query(
    'SELECT concession_id, amount FROM cash_auction_bids WHERE account_id=$1 ORDER BY concession_id ASC FOR UPDATE',
    [acctStr],
  )).rows;
  for (const b of bids) {
    const amt = Math.max(0, Math.floor(Number(b.amount || 0)));
    await client.query('DELETE FROM cash_auction_bids WHERE concession_id=$1 AND account_id=$2', [b.concession_id, acctStr]);
    if (amt > 0) {
      await ledger(client, { currency: 'cash', amount: -amt, reason: 'concession:death', counterparty: String(b.concession_id) });
    }
  }
}
