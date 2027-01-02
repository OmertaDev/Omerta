import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// M8 — the TAILOR & ENGRAVER: the vanity/identity shop. Every purchase here is pure STATUS —
import { GameError, cleanText } from './game.ts';
import { VANITY, GANG_SEALS, sealOf, FOUNDATION, foundationOf, carOf, art, levelOf, inHole, jailed, hospitalized, safeHoused, usd, witproActive } from './rules.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';

function parseDecimal(value: unknown): { coeff: bigint; scale: number } {
  const s = String(value ?? 0).trim();
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(s);
  if (!match) throw new GameError('amount', 'Invalid $OMR amount.');
  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = match[2];
  const fracPart = match[3] || '';
  const exp = Number(match[4] || 0);
  const rawScale = fracPart.length - exp;
  if (rawScale >= 0) {
    return { coeff: sign * BigInt(intPart + fracPart), scale: rawScale };
  }
  return { coeff: sign * BigInt(intPart + fracPart) * 10n ** BigInt(-rawScale), scale: 0 };
}

function formatDecimal(coeff: bigint, scale: number): string {
  if (coeff === 0n) return '0';
  const neg = coeff < 0n;
  const abs = neg ? -coeff : coeff;
  if (scale <= 0) return `${neg ? '-' : ''}${abs.toString()}`;
  const digits = abs.toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, -scale);
  const frac = digits.slice(-scale).replace(/0+$/, '');
  return `${neg ? '-' : ''}${frac ? `${whole}.${frac}` : whole}`;
}

export function exactDecimalSub(a: unknown, b: unknown): string {
  const pa = parseDecimal(a);
  const pb = parseDecimal(b);
  const scale = Math.max(pa.scale, pb.scale);
  const va = pa.coeff * 10n ** BigInt(scale - pa.scale);
  const vb = pb.coeff * 10n ** BigInt(scale - pb.scale);
  return formatDecimal(va - vb, scale);
}

export function exactDecimalAdd(a: unknown, b: unknown): string {
  const pa = parseDecimal(a);
  const pb = parseDecimal(b);
  const scale = Math.max(pa.scale, pb.scale);
  const va = pa.coeff * 10n ** BigInt(scale - pa.scale);
  const vb = pb.coeff * 10n ** BigInt(scale - pb.scale);
  return formatDecimal(va + vb, scale);
}

export function exactDecimalGte(a: unknown, b: unknown): boolean {
  const pa = parseDecimal(a);
  const pb = parseDecimal(b);
  const scale = Math.max(pa.scale, pb.scale);
  const va = pa.coeff * 10n ** BigInt(scale - pa.scale);
  const vb = pb.coeff * 10n ** BigInt(scale - pb.scale);
  return va >= vb;
}

export function floorDecimalMicros(value: unknown): bigint {
  const p = parseDecimal(value);
  if (p.coeff <= 0n) return 0n;
  if (p.scale <= 6) return p.coeff * 10n ** BigInt(6 - p.scale);
  return p.coeff / 10n ** BigInt(p.scale - 6);
}

function assertGangVanityActor(ch: CharacterRecord) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no family business from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No family business from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No family business from a safehouse — come out first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
}

function assertPersonalVanityActor(ch: CharacterRecord, label: string) {
  if (inHole(ch)) throw new GameError('hole', `You're in the hole — no ${label} from solitary.`);
  if (jailed(ch)) throw new GameError('jailed', `No ${label} from lockup.`);
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', `No ${label} from a safehouse — come out first.`);
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
}

export async function spendOmr(client: PoolClientLike, h: ActionContext, cost: DomainValue, reason: DomainValue) {
  if (!(Number.isFinite(cost) && cost > 0)) throw new GameError('amount', 'Invalid amount.');
  if (!exactDecimalGte(h.acct.omr, cost)) throw new GameError('omr', `That costs ${cost} $OMR. Come back flush.`);
  h.acct.omr = exactDecimalSub(h.acct.omr, cost);
  await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: -cost, reason });
}

export async function changeName(
  ch: CharacterRecord,
  name: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  opts: { rookieFree?: boolean } = {},
) {
  assertPersonalVanityActor(ch, 'changing your name');
  name = cleanText(name).trim().slice(0, 24); // strip HTML-injection chars (stored-XSS fix, R6)
  if (name.length < 2) throw new GameError('name', 'Pick a name (2–24 chars).');
  if (!/^[\w .,'&-]+$/.test(name)) throw new GameError('name', 'Letters, numbers and simple punctuation only (no look-alike unicode).'); // R8: no homoglyph impersonation
  if (/^omr_/i.test(name)) throw new GameError('name', 'Names starting with omr_ are reserved for referral codes.');
  if (name === ch.name) throw new GameError('name', "That's already what they call you.");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('char_name:' || LOWER($1::text)))", [name]);
  const clash = await client.query('SELECT 1 FROM characters WHERE LOWER(name)=LOWER($1) AND alive AND id<>$2', [name, ch.id]);
  if (clash.rows.length) throw new GameError('name_taken', 'Someone on the streets already goes by that name.');
  const refClash = await client.query('SELECT 1 FROM account_persistent WHERE LOWER(ref_code)=LOWER($1)', [name]);
  if (refClash.rows.length) throw new GameError('name_taken', 'That name collides with a reserved referral code.');
  let isFreeRookieRename = false;
  if (opts?.rookieFree) {
    if (h.acct?.agent_flag) throw new GameError('agent', 'Autonomous agents use standard name changes.');
    if (levelOf(Number(ch.respect || 0)) >= 5) throw new GameError('level', 'Free rookie rename is available before level 5.');
    const claimed = await takeAccountDailyClaim(client, h.accountId, 0, 'vanity', 'rookie_free_rename');
    if (!claimed) throw new GameError('claimed', 'Your one-time free rookie rename has already been used.');
    isFreeRookieRename = true;
  }
  const omrCost = isFreeRookieRename ? 0 : VANITY.NAME_CHANGE_OMR;
  if (omrCost > 0) await spendOmr(client, h, omrCost, 'vanity:name');
  await client.query('UPDATE characters SET name=$2 WHERE id=$1', [ch.id, name]);
  const was = ch.name;
  ch.name = name;
  await h.track(client, ch.account_id, 'vanity_name', { was, now: name, ...(isFreeRookieRename ? { freeRookie: true } : {}) });
  return { ok: true, name, referralCodeChanged: true, omr: omrCost, ...(isFreeRookieRename ? { freeRookieRename: true } : {}) };
}

export async function setTitle(ch: CharacterRecord, title: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertPersonalVanityActor(ch, 'changing your title');
  const t = cleanText(title).replace(/\s+/g, ' ').trim().slice(0, VANITY.TITLE_MAX); // stored-XSS fix (R6)
  if (!t) { ch.title = null; return { ok: true, title: null }; }
  if (t === ch.title) throw new GameError('same', 'You already carry that title.');
  await spendOmr(client, h, VANITY.TITLE_OMR, 'vanity:title');
  ch.title = t;
  return { ok: true, title: t, omr: VANITY.TITLE_OMR };
}

export async function setPlate(ch: CharacterRecord, carId: DomainValue, plate: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertPersonalVanityActor(ch, 're-plating a car');
  const p = String(plate || '').toUpperCase().replace(/\s+/g, ' ').trim();
  if (!/^[A-Z0-9 -]{2,8}$/.test(p) || p.length > VANITY.PLATE_MAX)
    throw new GameError('plate', `A plate is 2–${VANITY.PLATE_MAX} characters: letters, digits, space, dash.`);
  const car = (await client.query(
    'SELECT id, character_id, model_id, plate, listed, pledged, minted_onchain FROM cars WHERE id=$1 FOR UPDATE',
    [carId],
  )).rows[0];
  if (!car || String(car.character_id) !== String(ch.id)) throw new GameError('no_car', 'No such car in your garage.');
  if (car.listed) throw new GameError('listed', 'Pull that car off the market before changing its plate.');
  if (car.pledged) throw new GameError('pledged', 'A pledged collateral car cannot be re-plated.');
  if (car.minted_onchain) throw new GameError('minted', 'An extracted on-chain car cannot be re-plated.');
  if (String(car.plate || '').toUpperCase() === p) throw new GameError('same', 'That iron already wears that plate.');
  await spendOmr(client, h, VANITY.PLATE_OMR, 'vanity:plate');
  const upd = await client.query('UPDATE cars SET plate=$2 WHERE id=$1 AND character_id=$3', [carId, p, ch.id]);
  if (upd.rowCount !== 1) throw new GameError('contention', 'Car ownership changed — retry.');
  const cached = (h.owned.cars || []).find((c: DomainValue) => c.id === carId);
  if (cached) cached.plate = p; // keep this transaction's view fresh
  return { ok: true, carId, plate: p, car: carOf(car.model_id)?.name || null, omr: VANITY.PLATE_OMR };
}

async function liveGangRole(client: PoolClientLike, gangId: DomainValue, characterId: DomainValue): Promise<string | null> {
  if (!gangId) return null;
  return (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [gangId, characterId],
  )).rows[0]?.role || null;
}

export async function recolorGang(ch: CharacterRecord, color: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangRole !== 'boss') throw new GameError('rank', 'Only the boss picks the family colors.');
  assertGangVanityActor(ch);
  const c = String(color || '').trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(c)) throw new GameError('color', "A crest color is '#rrggbb'.");
  const g = (await client.query('SELECT id, color, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'Cannot alter an NPC family.');
  if (await liveGangRole(client, g.id, ch.id) !== 'boss') {
    throw new GameError('rank', 'Only the boss picks the family colors.');
  }
  if (String(g.color || '').toLowerCase() === c)
    throw new GameError('same', 'The family already flies those colors.');
  await spendOmr(client, h, VANITY.GANG_COLOR_OMR, 'vanity:gang:color');
  await client.query('UPDATE gangs SET color=$2 WHERE id=$1', [g.id, c]);
  if (h.owned.gang) h.owned.gang.color = c;
  return { ok: true, color: c, omr: VANITY.GANG_COLOR_OMR };
}

export async function buySeal(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, rawCurrency?: unknown) {
  if (h.owned.gangRole !== 'boss') throw new GameError('rank', 'Only the boss commissions the family seal.');
  assertGangVanityActor(ch);
  const currency = String(rawCurrency || 'omr').trim().toLowerCase() === 'cash' ? 'cash' : 'omr';
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'Cannot alter an NPC family.');
  if (await liveGangRole(client, g.id, ch.id) !== 'boss') {
    throw new GameError('rank', 'Only the boss commissions the family seal.');
  }
  const next = GANG_SEALS.find((s: DomainValue) => s.tier === Number(g.seal || 0) + 1);
  if (!next) throw new GameError('maxed', 'The family already bears the highest seal there is.');
  if (currency === 'cash') {
    const cashCost = Number((next as DomainValue).cashCost || 0);
    if (!(cashCost > 0)) throw new GameError('omr_only', `${art(next.name, 'The')} requires $OMR.`);
    if (Number(g.treasury || 0) < cashCost) {
      throw new GameError('treasury', `${art(next.name, 'The')} takes ${usd(cashCost)} from the family treasury (${usd(Math.floor(Number(g.treasury || 0)))} on hand).`);
    }
    await client.query('UPDATE gangs SET treasury = treasury - $2, seal = $3 WHERE id=$1', [g.id, cashCost, next.tier]);
    await h.ledger(client, { currency: 'cash', amount: -cashCost, reason: 'vanity:gang:seal', counterparty: g.id });
    if (h.owned.gang) { h.owned.gang.seal = next.tier; h.owned.gang.treasury = Number(g.treasury) - cashCost; }
    await h.track(client, ch.account_id, 'gang_seal', { tier: next.tier, currency: 'cash', cash: cashCost });
    return {
      ok: true,
      op: 'gang_seal',
      currency: 'cash',
      cash: cashCost,
      seal: { tier: next.tier, name: next.name },
      treasury: Math.floor(Number(g.treasury) - cashCost),
      reserve: Number(g.omr_reserve),
      nextSeal: sealOf(next.tier + 1) || null,
    };
  }
  if (Number(g.omr_reserve) < next.omr)
    throw new GameError('reserve', `${art(next.name, 'The')} takes ${next.omr} $OMR from the family reserve (${Math.floor(Number(g.omr_reserve))} on hand). Tribute $OMR to fill it.`);
  await client.query('UPDATE gangs SET omr_reserve = omr_reserve - $2, seal = $3 WHERE id=$1', [g.id, next.omr, next.tier]);
  await h.ledger(client, { currency: 'omr', amount: -next.omr, reason: 'vanity:gang:seal', counterparty: g.id });
  if (h.owned.gang) { h.owned.gang.seal = next.tier; h.owned.gang.omr_reserve = Number(g.omr_reserve) - next.omr; }
  await h.track(client, ch.account_id, 'gang_seal', { tier: next.tier, omr: next.omr });
  return { ok: true, currency: 'omr', seal: { tier: next.tier, name: next.name }, reserve: Number(g.omr_reserve) - next.omr,
           nextSeal: sealOf(next.tier + 1) || null };
}

// ── THE FOUNDATION — the family charity: a tiered institution bought SEQUENTIALLY by the boss/
export async function buyFoundation(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, rawCurrency?: unknown) {
  if (h.owned.gangRole !== 'boss' && h.owned.gangRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss endows the family foundation.');
  assertGangVanityActor(ch);
  const currency = String(rawCurrency || 'omr').trim().toLowerCase() === 'cash' ? 'cash' : 'omr';
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'No family to endow.');
  if (g.npc_flag) throw new GameError('npc', 'Cannot alter an NPC family.');
  const liveRole = await liveGangRole(client, g.id, ch.id);
  if (liveRole !== 'boss' && liveRole !== 'underboss')
    throw new GameError('rank', 'Only the boss or underboss endows the family foundation.');
  const next = FOUNDATION.TIERS.find((t: DomainValue) => t.tier === Number(g.foundation || 0) + 1);
  if (!next) throw new GameError('maxed', 'The family is already the highest pillar of the community there is.');
  if (currency === 'cash') {
    const cashCost = Number((next as DomainValue).cashCost || 0);
    if (!(cashCost > 0)) throw new GameError('omr_only', `${art(next.name, 'The')} requires $OMR.`);
    if (Number(g.treasury || 0) < cashCost) {
      throw new GameError('treasury', `${art(next.name, 'The')} takes ${usd(cashCost)} from the family treasury (${usd(Math.floor(Number(g.treasury || 0)))} on hand).`);
    }
    await client.query('UPDATE gangs SET treasury = treasury - $2, foundation = $3 WHERE id=$1', [g.id, cashCost, next.tier]);
    await h.ledger(client, { currency: 'cash', amount: -cashCost, reason: 'foundation:tier', counterparty: g.id });
    if (h.owned.gang) { h.owned.gang.foundation = next.tier; h.owned.gang.treasury = Number(g.treasury) - cashCost; }
    await h.track(client, ch.account_id, 'gang_foundation', { tier: next.tier, currency: 'cash', cash: cashCost });
    return {
      ok: true,
      op: 'gang_foundation',
      currency: 'cash',
      cash: cashCost,
      foundation: { tier: next.tier, name: next.name, bustMult: next.bustMult },
      treasury: Math.floor(Number(g.treasury) - cashCost),
      reserve: Number(g.omr_reserve),
      nextFoundation: foundationOf(next.tier + 1) || null,
    };
  }
  if (Number(g.omr_reserve) < next.omr)
    throw new GameError('reserve', `${art(next.name, 'The')} takes ${next.omr} $OMR from the family reserve (${Math.floor(Number(g.omr_reserve))} on hand). Tribute $OMR to fill it.`);
  await client.query('UPDATE gangs SET omr_reserve = omr_reserve - $2, foundation = $3 WHERE id=$1', [g.id, next.omr, next.tier]);
  await h.ledger(client, { currency: 'omr', amount: -next.omr, reason: 'foundation:tier', counterparty: g.id });
  if (h.owned.gang) { h.owned.gang.foundation = next.tier; h.owned.gang.omr_reserve = Number(g.omr_reserve) - next.omr; }
  await h.track(client, ch.account_id, 'gang_foundation', { tier: next.tier, omr: next.omr });
  return { ok: true, currency: 'omr', foundation: { tier: next.tier, name: next.name, bustMult: next.bustMult },
           reserve: Number(g.omr_reserve) - next.omr, nextFoundation: foundationOf(next.tier + 1) || null };
}

export async function foundationLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    'SELECT id, name, tag, foundation FROM gangs WHERE foundation > 0 ORDER BY foundation DESC, name ASC LIMIT 25')).rows;
  return { board: rows.map((g: DomainValue) => ({ name: g.name, tag: g.tag, tier: Number(g.foundation),
    foundation: foundationOf(g.foundation)?.name || null })) };
}

export async function renameGang(ch: CharacterRecord, name: DomainValue, tag: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (h.owned.gangRole !== 'boss') throw new GameError('rank', 'Only the boss renames the family.');
  assertGangVanityActor(ch);
  const rawName = name != null ? String(name).trim() : '';
  const newName = rawName ? cleanText(rawName).trim() : null; // stored-XSS fix (R6)
  const rawTag = tag != null ? String(tag).trim().toUpperCase() : '';
  const newTag = rawTag || null;
  if (newName == null && newTag == null) throw new GameError('nothing', 'Give the engraver a name or a tag.');
  if (newName != null && (newName.length < 3 || newName.length > 24)) throw new GameError('name', 'Family name must be 3–24 characters.');
  if (newName != null && !/^[\w .,'&-]+$/.test(newName)) throw new GameError('name', 'Family name: letters, numbers and simple punctuation only (no look-alike unicode).'); // R8
  if (newTag != null && !/^[A-Z0-9]{2,4}$/.test(newTag)) throw new GameError('tag', 'Tag must be 2–4 letters or numbers.');
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'That family no longer exists.');
  if (g.npc_flag) throw new GameError('npc', 'Cannot alter an NPC family.');
  if (await liveGangRole(client, g.id, ch.id) !== 'boss') {
    throw new GameError('rank', 'Only the boss renames the family.');
  }
  const finalName = newName ?? g.name, finalTag = newTag ?? g.tag;
  if (finalName === g.name && finalTag === g.tag)
    throw new GameError('same', 'The family already goes by that name and tag.');
  await client.query("SELECT pg_advisory_xact_lock(hashtext('gang_name:' || LOWER($1::text)))", [finalName]);
  await client.query("SELECT pg_advisory_xact_lock(hashtext('gang_tag:' || LOWER($1::text)))", [finalTag]);
  const clash = await client.query('SELECT id FROM gangs WHERE (LOWER(name)=LOWER($1) OR LOWER(tag)=LOWER($2)) AND id<>$3', [finalName, finalTag, h.owned.gangId]);
  if (clash.rows.length) throw new GameError('taken', 'That name or tag is already claimed.');
  await spendOmr(client, h, VANITY.GANG_RENAME_OMR, 'vanity:gang:name');
  await client.query('UPDATE gangs SET name=$2, tag=$3 WHERE id=$1', [h.owned.gangId, finalName, finalTag]);
  if (h.owned.gang) { h.owned.gang.name = finalName; h.owned.gang.tag = finalTag; }
  await h.track(client, ch.account_id, 'vanity_gang_name', { was: g.name, now: finalName });
  return { ok: true, name: finalName, tag: finalTag, omr: VANITY.GANG_RENAME_OMR };
}
