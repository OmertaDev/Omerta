import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from '../types.ts';
// The contract board — bounties, family contracts, escrow, and the assassin ladder.
import { GameError, bus, ledger, track, npcTier, bumpStanding, cleanText } from '../game.ts';
import { DISTRICTS, M3, M8, LOAN, hitmanRankOf, VENDETTA, LAW, hospitalized, inHole, jailed, safeHoused, witproActive, usd, districtName, coolLeft } from '../rules.ts';
import { hasContact } from '../contacts.ts';
import { readPlayerIntel, requireKnownPlayer } from '../playerintel.ts';
import { spendOmr } from '../vanity.ts';
import { fire, jump } from './combat.ts';
import { canCommand, gangsAtWar, isBleedingOut, isWanted, now, rookieShielded, takeHouse, uid } from './shared.ts';
import { ensureWeeklyBulletinSnapshot } from '../bulletin.ts';
import { pactActive } from '../diplomacy.ts';

// ═══════════════════ BOUNTIES / THE CONTRACT BOARD (§5.2, M7 Phase 1) ═══════════════════
const BKINDS = new Set(['hospitalize', 'kill']);

function parseStrictInt(raw: unknown, code: string, msg: string): number {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw)) return raw;
    throw new GameError(code, msg);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  throw new GameError(code, msg);
}

const bountyReason = (r: DomainValue) => (r ? cleanText(r).replace(/\s+/g, ' ').trim().slice(0, 140) || null : null); // strip HTML-injection chars (stored-XSS fix, R6)

// D5-001: enforce player discovery without allowing a self- or own-gang-posted bounty to unlock an unknown target.
export async function assertKnownExcludingOwnBounty(
  q: Queryable,
  ch: CharacterRecord,
  targetId: unknown,
  gangId: unknown = null,
): Promise<void> {
  await requireKnownPlayer(q, ch, targetId);
  if (await readPlayerIntel(q, ch.account_id, targetId)) return;
  const target = (await q.query('SELECT account_id FROM characters WHERE id=$1', [targetId])).rows[0] as { account_id?: string } | undefined;
  if (!target?.account_id) return;
  if (await hasContact(q, ch.account_id, target.account_id)) return;
  const nonBounty = (await q.query(
    `SELECT 1 FROM rival_events WHERE victim_account=$1 AND aggressor_account=$2
     UNION ALL SELECT 1 FROM mentorships WHERE (mentor_account=$1 AND protege_account=$2)
         OR (mentor_account=$2 AND protege_account=$1)
     UNION ALL SELECT 1 FROM mentor_offers WHERE (mentor_account=$1 AND protege_account=$2)
         OR (mentor_account=$2 AND protege_account=$1)
     UNION ALL SELECT 1 FROM crew_members mine JOIN crew_members theirs ON mine.crew_id=theirs.crew_id
       WHERE mine.account_id=$1 AND theirs.account_id=$2
     UNION ALL SELECT 1 FROM gang_members mine JOIN gang_members theirs ON mine.gang_id=theirs.gang_id
       WHERE mine.character_id=$3 AND theirs.character_id=$4
     UNION ALL SELECT 1 FROM dynasty_marriages WHERE (account_a=$1 AND account_b=$2)
         OR (account_a=$2 AND account_b=$1)
     UNION ALL SELECT 1 FROM consiglieri WHERE (dynasty_account=$1 AND adviser_account=$2)
         OR (dynasty_account=$2 AND adviser_account=$1)
     UNION ALL SELECT 1 FROM characters WHERE id=$4 AND alive AND is_npc AND jail_until>now()
     UNION ALL SELECT 1 FROM characters WHERE ((id=$3 AND guarded_by=$4) OR (id=$4 AND guarded_by=$3))
         AND guarded_until>now()
     LIMIT 1`,
    [ch.account_id, target.account_id, ch.id, targetId],
  )).rows.length > 0;
  if (nonBounty) return;
  const activeBounties = (await q.query(
    'SELECT kind, posted_by, posted_by_gang FROM bounties WHERE target_character=$1 AND (expires_at IS NULL OR expires_at>now())',
    [targetId],
  )).rows as Array<{ kind: string; posted_by?: string | null; posted_by_gang?: string | null }>;
  if (!activeBounties.length) {
    throw new GameError('unknown_player', 'Meet them or hear about them before investigating.');
  }
  const myChars = new Set<string>(
    (await q.query('SELECT id FROM characters WHERE account_id=$1', [ch.account_id])).rows
      .map((r) => String((r as { id: string }).id)),
  );
  myChars.add(String(ch.id));
  const myGang = gangId ? String(gangId) : null;
  for (const b of activeBounties) {
    const contribs = (await q.query(
      'SELECT contributor, funder_gang FROM bounty_contributors WHERE target_character=$1 AND kind=$2',
      [targetId, b.kind],
    )).rows as Array<{ contributor: string; funder_gang?: boolean }>;
    if (contribs.length > 0) {
      const hasThirdParty = contribs.some((c) => {
        const cid = String(c.contributor);
        if (c.funder_gang) return !myGang || cid !== myGang;
        if (cid === 'HOUSE') return true;
        return !myChars.has(cid);
      });
      if (hasThirdParty) return;
    } else {
      const byMe = Boolean(b.posted_by && myChars.has(String(b.posted_by)));
      const byMyGang = Boolean(myGang && b.posted_by_gang && String(b.posted_by_gang) === myGang);
      if (!byMe && !byMyGang) return;
    }
  }
  throw new GameError('unknown_player', 'Meet them or hear about them before investigating.');
}

async function assertNoPendingTruceOffer(client: PoolClientLike, gangId: DomainValue) {
  const row = (await client.query(
    'SELECT truce_bps FROM family_war_ops WHERE truce_by=$1 AND truce_bps > 0 LIMIT 1',
    [gangId],
  )).rows[0];
  if (row) {
    throw new GameError('truce_pending', 'Withdraw or settle your pending war truce reparations offer before spending treasury cash.');
  }
}

export async function postBounty(ch: CharacterRecord, targetCharacterId: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no posting contracts from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'Cannot post contracts from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before posting contracts.");
  if (safeHoused(ch)) throw new GameError('safe', "Cannot post contracts while you're to ground.");
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot post contracts under witness protection.');
  if (ch.indicted_at) throw new GameError('indicted', 'Cannot escrow personal cash into bounties while under federal RICO indictment — settle your case first.');
  if (targetCharacterId === ch.id) throw new GameError('self', 'A price on your own head? See the Doc.');
  const kind = opts.kind || 'kill';
  if (!BKINDS.has(kind)) throw new GameError('kind', "A contract is 'hospitalize' or 'kill'.");
  const t = (await client.query('SELECT id, name, account_id, respect, is_npc, welsher, wanted_until, witpro_until FROM characters WHERE id=$1 AND alive', [targetCharacterId])).rows[0];
  if (!t) throw new GameError('no_target', 'Nobody by that name on the streets.');
  if (witproActive(t)) throw new GameError('witpro', 'They vanished into witness protection.');
  if (await isBleedingOut(client, targetCharacterId)) {
    throw new GameError('bleeding', "They're already bleeding out in the street.");
  }
  const imm = (await client.query(
    'SELECT until FROM bounty_immunities WHERE target_character=$1 AND poster_key=$2 AND until > now()',
    [targetCharacterId, ch.id],
  )).rows[0];
  if (imm) {
    throw new GameError('sitdown_immunity', 'A sit-down buyout bars you from putting paper on that mark for 24 hours.', {
      cooldownSeconds: coolLeft(imm.until),
    });
  }
  const targetAcct = (await client.query('SELECT rat, npc_flag FROM account_persistent WHERE account_id=$1', [t.account_id])).rows[0];
  const targetRat = !!targetAcct?.rat;
  const tg = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [targetCharacterId])).rows[0];
  if (tg?.gang_id && tg.gang_id === h.owned.gangId && !targetRat && !isWanted(t)) throw new GameError('family', "They're family. Omertà.");
  if (h.owned.gangId && tg?.gang_id && tg.gang_id !== h.owned.gangId && !targetRat && !isWanted(t)
    && await pactActive(client, h.owned.gangId, tg.gang_id)) {
    throw new GameError('pact', 'A sworn family treaty bars putting paper on their people — break the pact first.');
  }
  const atWar = Boolean(h.owned.gangId && tg?.gang_id && await gangsAtWar(client, h.owned.gangId, tg.gang_id));
  if (!atWar && rookieShielded(t, targetAcct)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }
  if (h.owned.crewId) {
    const tcrew = (await client.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [t.account_id])).rows[0]?.crew_id;
    if (tcrew === h.owned.crewId && !targetRat && !isWanted(t)) throw new GameError('crew', "They run with your crew — no contracts on your own.");
  }
  const amt = parseStrictInt(amount, 'amount', 'Bounty amount must be a whole dollar figure.');
  const activeVendetta = Boolean((await client.query(
    'SELECT 1 FROM vendettas WHERE avenger_account=$1 AND target_account=$2 AND NOT COALESCE(concealed, false) AND expires_at > now()',
    [ch.account_id, t.account_id],
  )).rows[0]);
  const minBounty = activeVendetta ? Math.max(250, Math.floor(M3.BOUNTY_MIN / 2)) : M3.BOUNTY_MIN;
  if (amt < minBounty) throw new GameError('min', `Minimum contract is ${usd(minBounty)}.`);
  const fee = (activeVendetta || npcTier(h, 'fixer') >= 2) ? 0 : Math.ceil(amt * 0.01);
  const tax = activeVendetta ? 0 : Math.ceil(amt * 0.01);
  if (Number(ch.cash) < amt + fee + tax) throw new GameError('cash', `That contract costs ${usd(amt + fee + tax)} with the take.`);
  let ttlH = M3.BOUNTY_DEFAULT_TTL_H;
  if (opts.hours !== undefined && opts.hours !== null && opts.hours !== '') {
    const parsedH = parseStrictInt(opts.hours, 'hours', `Contract duration must be a whole number of hours (1–${M3.BOUNTY_MAX_TTL_H}).`);
    if (parsedH < 1) throw new GameError('hours', `Contract duration must be at least 1 hour.`);
    ttlH = Math.min(M3.BOUNTY_MAX_TTL_H, parsedH);
  }
  let hitmanId: DomainValue = null, opensAt: DomainValue = null;
  if (opts.hitman) {
    if (opts.hitman === targetCharacterId) throw new GameError('bad_hitman', "You can't name the mark as the hitman.");
    if (opts.hitman === ch.id) throw new GameError('bad_hitman', "Name someone else — you can't collect your own contract anyway.");
    const hm = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [opts.hitman])).rows[0];
    if (!hm) throw new GameError('no_hitman', 'No such hitman on the streets.');
    const vendetta = kind === 'kill' && activeVendetta;
    const ratWaiver = kind === 'kill' && targetRat;
    const welsherWaiver = kind === 'kill' && !!t.welsher;
    if (!vendetta && !ratWaiver && !welsherWaiver && amt < M3.DIRECTED_MIN) throw new GameError('directed_min', `Naming a hitman takes a serious stake — ${usd(M3.DIRECTED_MIN)} minimum.`);
    hitmanId = hm.id;
    let exH = 24;
    if (opts.exclusiveHours !== undefined && opts.exclusiveHours !== null && opts.exclusiveHours !== '') {
      const parsedExH = parseStrictInt(opts.exclusiveHours, 'hours', `Exclusive window must be a whole number of hours (1–${M3.DIRECTED_MAX_H}).`);
      if (parsedExH < 1) throw new GameError('hours', 'Exclusive window must be at least 1 hour.');
      exH = parsedExH;
    }
    exH = Math.min(ttlH, M3.DIRECTED_MAX_H, Math.max(1, exH));
    opensAt = new Date(Date.now() + exH * 3600 * 1000);
  }
  ch.cash = Number(ch.cash) - amt - fee - tax;

  const prePot = (await client.query('SELECT expires_at FROM bounties WHERE target_character=$1 AND kind=$2', [targetCharacterId, kind])).rows[0];
  const prelockedCharIds: ReadonlySet<string> | null = opts?.prelockedCharIds || null;
  const lockedCharFunders = new Set<string>([String(ch.id), ...(prelockedCharIds ? prelockedCharIds : [])]);
  const lockedGangFunders = new Set<string>();
  if (prePot && prePot.expires_at && new Date(prePot.expires_at).getTime() <= Date.now() + 5000) {
    if (!prelockedCharIds) {
      const preFunders = (await client.query(
        "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND NOT funder_gang AND contributor <> 'HOUSE'",
        [targetCharacterId, kind],
      )).rows.map((r: DomainValue) => String(r.contributor)).filter((id: string) => id !== String(ch.id)).sort();
      for (const id of preFunders) {
        await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [id]);
        lockedCharFunders.add(id);
      }
    }
    const preGangFunders = (await client.query(
      'SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND funder_gang',
      [targetCharacterId, kind],
    )).rows.map((r: DomainValue) => String(r.contributor)).sort();
    for (const id of preGangFunders) {
      await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [id]);
      lockedGangFunders.add(id);
    }
  }
  const existing = (await client.query('SELECT amount, expires_at FROM bounties WHERE target_character=$1 AND kind=$2 FOR UPDATE', [targetCharacterId, kind])).rows[0];
  const live = existing && !(existing.expires_at && new Date(existing.expires_at) <= new Date());
  if (hitmanId && live) throw new GameError('directed_exists', 'That mark already has a standing contract — only the first poster names the hitman.');
  if (existing && !live) { // clear the lapsed pot first, crediting the poster's own lapsed stake in-memory
    const curFunders = (await client.query(
      'SELECT contributor, funder_gang FROM bounty_contributors WHERE target_character=$1 AND kind=$2',
      [targetCharacterId, kind],
    )).rows;
    for (const f of curFunders) {
      const fid = String(f.contributor);
      if (f.funder_gang) {
        if (!lockedGangFunders.has(fid)) throw new GameError('contention', 'Contract contributors shifted — try again.');
      } else if (fid !== 'HOUSE' && !lockedCharFunders.has(fid)) {
        throw new GameError('contention', 'Contract contributors shifted — try again.');
      }
    }
    const { selfRefund } = await refundPot(client, targetCharacterId, kind, ch.id);
    ch.cash = Number(ch.cash) + selfRefund;
  }
  let finalExpiresAt: Date;
  if (live) {
    const nowMs = Date.now();
    const requestedExpMs = nowMs + ttlH * 3600 * 1000;
    const maxExpMs = nowMs + M3.BOUNTY_MAX_TTL_H * 3600 * 1000;
    const existingMs = existing.expires_at ? new Date(existing.expires_at).getTime() : 0;
    finalExpiresAt = new Date(Math.min(maxExpMs, Math.max(existingMs, requestedExpMs)));
    await client.query('UPDATE bounties SET amount = amount + $3, expires_at = $4 WHERE target_character=$1 AND kind=$2', [targetCharacterId, kind, amt, finalExpiresAt]);
  } else {
    if (opts.anon) await spendOmr(client, h, M8.BOARD_ANON_OMR, 'intel:anon');
    finalExpiresAt = new Date(Date.now() + ttlH * 3600 * 1000);
    await client.query('INSERT INTO bounties (target_character, kind, amount, posted_by, anon, reason, hitman, opens_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [targetCharacterId, kind, amt, ch.id, !!opts.anon, bountyReason(opts.reason), hitmanId, opensAt, finalExpiresAt]);
  }
  const actualExpiresHours = Math.max(1, Math.round((finalExpiresAt.getTime() - Date.now()) / 3600000));
  const mine = (await client.query('SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3', [targetCharacterId, kind, ch.id])).rows[0];
  if (mine) await client.query('UPDATE bounty_contributors SET amount = amount + $4 WHERE target_character=$1 AND kind=$2 AND contributor=$3', [targetCharacterId, kind, ch.id, amt]);
  else await client.query('INSERT INTO bounty_contributors (target_character, kind, contributor, amount) VALUES ($1,$2,$3,$4)', [targetCharacterId, kind, ch.id, amt]);

  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'bounty:post', counterparty: targetCharacterId });
  if (fee + tax > 0) {
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -(fee + tax), reason: 'bounty:take', counterparty: targetCharacterId });
  }
  await takeHouse(client, tax);
  await bumpStanding(client, h, ch, 'fixer', 3, { action: 'post' }); // posting work is doing business with the Match
  bus.emit('streets', { type: 'bounty', on: t.name, amount: amt, kind });
  await h.notify(client, targetCharacterId, 'bounty_on_you', { kind, amount: amt }); // the mark can react (lay low, etc.)
  if (hitmanId && !live) await h.notify(client, hitmanId, 'contract_offer', { target: t.name, kind, amount: amt }); // the named hitman is tapped
  await h.track(client, ch.account_id, 'contract_post', { kind, amount: amt, directed: !!hitmanId });
  return { ok: true, kind, total: (live ? Number(existing.amount) : 0) + amt, take: fee + tax, expiresHours: actualExpiresHours, hitman: hitmanId || undefined, ...(activeVendetta ? { vendettaDiscount: true } : {}) };
}

export async function claimBounty(client: PoolClientLike, h: ActionContext, ch: CharacterRecord, victimId: DomainValue, kinds: DomainValue) {
  const pots = (await client.query('SELECT kind, amount, hitman, opens_at FROM bounties WHERE target_character=$1 AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE', [victimId])).rows;
  let total = 0, directed = false;
  for (const p of pots) {
    if (!kinds.includes(p.kind)) continue;
    if (p.kind !== 'kill' && p.hitman && p.opens_at && new Date(p.opens_at) > new Date() && p.hitman !== ch.id) continue;
    const contributed = (await client.query('SELECT 1 FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND (contributor=$3 OR contributor=$4)',
      [victimId, p.kind, ch.id, h.owned.gangId || ch.id])).rows.length;
    if (contributed) continue;
    const acctContributed = (await client.query(
      `SELECT 1 FROM bounty_contributors bc
         JOIN characters c ON c.id = bc.contributor
        WHERE bc.target_character=$1 AND bc.kind=$2 AND NOT bc.funder_gang AND c.account_id=$3
        LIMIT 1`,
      [victimId, p.kind, ch.account_id],
    )).rows.length;
    if (acctContributed) continue;
    const wasFamily = (await client.query(
      `SELECT 1 FROM bounty_gang_roster bgr
         LEFT JOIN characters c ON c.id = bgr.character_id
        WHERE bgr.target_character=$1 AND bgr.kind=$2
          AND (bgr.character_id=$3 OR c.account_id=$4)
        LIMIT 1`,
      [victimId, p.kind, ch.id, ch.account_id],
    )).rows.length;
    if (wasFamily) continue;
    if (p.hitman === ch.id) directed = true; // fulfilled a contract they were named on
    await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [victimId, p.kind]);
    await client.query('DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2', [victimId, p.kind]);
    await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2', [victimId, p.kind]);
    total += Math.floor(Number(p.amount));
  }
  if (total > 0) {
    ch.cash = Number(ch.cash) + total;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: total, reason: 'bounty:claim', counterparty: victimId });
    await h.track(client, ch.account_id, 'contract_claim', { total, kinds });
  }
  return { total, directed };
}

export async function cancelBounty(ch: CharacterRecord, targetCharacterId: DomainValue, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no calls to pull contracts from solitary.");
  const k = kind || 'kill';
  if (!BKINDS.has(k)) throw new GameError('kind', "A contract is 'hospitalize' or 'kill'.");
  if (await isBleedingOut(client, targetCharacterId)) {
    throw new GameError('bleeding', "Target is bleeding out — you can't pull the contract now.");
  }
  const pot = (await client.query('SELECT amount, posted_by, hitman, opens_at FROM bounties WHERE target_character=$1 AND kind=$2 AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE', [targetCharacterId, k])).rows[0];
  if (!pot) throw new GameError('no_contract', 'No open contract of yours there (a lapsed one refunds itself).');
  const mine = (await client.query('SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 FOR UPDATE', [targetCharacterId, k, ch.id])).rows[0];
  if (!mine || !(Number(mine.amount) > 0)) throw new GameError('no_contract', "You haven't funded that contract.");
  const refund = Math.floor(Number(mine.amount));
  await client.query('DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3', [targetCharacterId, k, ch.id]);
  const remaining = Number(pot.amount) - refund;
  if (remaining > 0) {
    const dropDirection = Boolean(pot.hitman) && (remaining < M3.DIRECTED_MIN || String(pot.posted_by || '') === String(ch.id));
    if (dropDirection) {
      await client.query('UPDATE bounties SET amount=$3, hitman=NULL, opens_at=NULL WHERE target_character=$1 AND kind=$2', [targetCharacterId, k, remaining]);
    } else {
      await client.query('UPDATE bounties SET amount=$3 WHERE target_character=$1 AND kind=$2', [targetCharacterId, k, remaining]);
    }
  } else await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [targetCharacterId, k]);
  ch.cash = Number(ch.cash) + refund;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: refund, reason: 'bounty:refund', counterparty: targetCharacterId });
  return { ok: true, refunded: refund, potRemaining: Math.max(0, remaining) };
}

async function liveGangRole(client: PoolClientLike, gangId: DomainValue, characterId: DomainValue): Promise<string | null> {
  if (!gangId) return null;
  const row = (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [gangId, characterId],
  )).rows[0];
  return row ? String(row.role) : null;
}

export async function postFamilyContract(ch: CharacterRecord, targetCharacterId: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss spends family money.');
  if (jailed(ch)) throw new GameError('jailed', 'Cannot post family contracts from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Recover from the hospital before spending family money.');
  if (safeHoused(ch)) throw new GameError('safe', "Cannot post family contracts while you're to ground.");
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot post family contracts under witness protection.');
  const gangId = h.owned.gangId;
  if (targetCharacterId === ch.id) throw new GameError('self', 'A price on your own head? See the Doc.');
  const kind = opts.kind || 'kill';
  if (!BKINDS.has(kind)) throw new GameError('kind', "A contract is 'hospitalize' or 'kill'.");
  const t = (await client.query(
    `SELECT c.id, c.name, c.account_id, c.respect, c.is_npc, c.wanted_until, c.witpro_until, a.rat, a.npc_flag
       FROM characters c JOIN account_persistent a ON a.account_id=c.account_id
      WHERE c.id=$1 AND c.alive`,
    [targetCharacterId],
  )).rows[0];
  if (!t) throw new GameError('no_target', 'Nobody by that name on the streets.');
  if (witproActive(t)) throw new GameError('witpro', 'They vanished into witness protection.');
  if (await isBleedingOut(client, targetCharacterId)) {
    throw new GameError('bleeding', "They're already bleeding out in the street.");
  }
  const tg = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [targetCharacterId])).rows[0];
  if (tg?.gang_id && tg.gang_id === gangId) throw new GameError('family', "They're family. Omertà.");
  if (gangId && tg?.gang_id && tg.gang_id !== gangId && !t.rat && !isWanted(t)
    && await pactActive(client, gangId, tg.gang_id)) {
    throw new GameError('pact', 'A sworn family treaty bars putting family paper on their people — break the pact first.');
  }
  const atWar = Boolean(gangId && tg?.gang_id && await gangsAtWar(client, gangId, tg.gang_id));
  if (!atWar && rookieShielded(t, t)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }
  const imm = (await client.query(
    'SELECT until FROM bounty_immunities WHERE target_character=$1 AND poster_key IN ($2, $3) AND until > now() ORDER BY until DESC LIMIT 1',
    [targetCharacterId, gangId, ch.id],
  )).rows[0];
  if (imm) {
    throw new GameError('sitdown_immunity', 'A sit-down buyout bars your family from putting paper on that mark for 24 hours.', {
      cooldownSeconds: coolLeft(imm.until),
    });
  }
  const amt = parseStrictInt(amount, 'amount', 'Family contract amount must be a whole dollar figure.');
  if (amt < M3.BOUNTY_MIN) throw new GameError('min', `Minimum contract is ${usd(M3.BOUNTY_MIN)}.`);
  const fee = Math.ceil(amt * 0.01), tax = Math.ceil(amt * 0.01);
  let ttlH = M3.BOUNTY_DEFAULT_TTL_H;
  if (opts.hours !== undefined && opts.hours !== null && opts.hours !== '') {
    const parsedH = parseStrictInt(opts.hours, 'hours', `Contract duration must be a whole number of hours (1–${M3.BOUNTY_MAX_TTL_H}).`);
    if (parsedH < 1) throw new GameError('hours', 'Contract duration must be at least 1 hour.');
    ttlH = Math.min(M3.BOUNTY_MAX_TTL_H, parsedH);
  }
  const prePot = (await client.query('SELECT expires_at FROM bounties WHERE target_character=$1 AND kind=$2', [targetCharacterId, kind])).rows[0];
  const prelockedCharIds: ReadonlySet<string> | null = opts?.prelockedCharIds || null;
  const lockedCharFunders = new Set<string>([String(ch.id), ...(prelockedCharIds ? prelockedCharIds : [])]);
  let preGangFunders: DomainValue[] = [];
  if (prePot && prePot.expires_at && new Date(prePot.expires_at).getTime() <= Date.now() + 5000) {
    if (!prelockedCharIds) {
      const preFunders = (await client.query(
        "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND NOT funder_gang AND contributor <> 'HOUSE'",
        [targetCharacterId, kind],
      )).rows.map((r: DomainValue) => String(r.contributor)).filter((id: string) => id !== String(ch.id)).sort();
      for (const id of preFunders) {
        await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [id]);
        lockedCharFunders.add(id);
      }
    }
    preGangFunders = (await client.query(
      'SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND funder_gang',
      [targetCharacterId, kind],
    )).rows.map((r: DomainValue) => String(r.contributor));
  }
  const gangIdsToLock = [...new Set([String(gangId), ...preGangFunders.map(String)])].sort();
  const lockedGangFunders = new Set<string>(gangIdsToLock);
  for (const id of gangIdsToLock) {
    await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [id]);
  }
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families do not post player bounty contracts.');
  const liveRole = await liveGangRole(client, gangId, ch.id);
  if (liveRole !== 'boss' && liveRole !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss spends family money.');
  }
  await assertNoPendingTruceOffer(client, gangId);
  const existing = (await client.query('SELECT amount, expires_at, anon FROM bounties WHERE target_character=$1 AND kind=$2 FOR UPDATE', [targetCharacterId, kind])).rows[0];
  const live = existing && !(existing.expires_at && new Date(existing.expires_at) <= new Date());
  if (existing && !live) {
    const curFunders = (await client.query(
      'SELECT contributor, funder_gang FROM bounty_contributors WHERE target_character=$1 AND kind=$2',
      [targetCharacterId, kind],
    )).rows;
    for (const f of curFunders) {
      const fid = String(f.contributor);
      if (f.funder_gang) {
        if (!lockedGangFunders.has(fid)) throw new GameError('contention', 'Contract contributors shifted — try again.');
      } else if (fid !== 'HOUSE' && !lockedCharFunders.has(fid)) {
        throw new GameError('contention', 'Contract contributors shifted — try again.');
      }
    }
    const { selfRefund } = await refundPot(client, targetCharacterId, kind, ch.id);
    ch.cash = Number(ch.cash) + selfRefund;
    g.treasury = (await client.query('SELECT treasury FROM gangs WHERE id=$1', [gangId])).rows[0]?.treasury ?? g.treasury;
  }
  const potAnon = live ? !!existing.anon : !!opts.anon;
  if (Number(g.treasury) < amt + fee + tax) throw new GameError('treasury', `That contract takes ${usd(amt + fee + tax)} from the treasury (2% take included).`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [gangId, amt + fee + tax]);
  let finalExpiresAt: Date;
  if (live) {
    const nowMs = Date.now();
    const requestedExpMs = nowMs + ttlH * 3600 * 1000;
    const maxExpMs = nowMs + M3.BOUNTY_MAX_TTL_H * 3600 * 1000;
    const existingMs = existing.expires_at ? new Date(existing.expires_at).getTime() : 0;
    finalExpiresAt = new Date(Math.min(maxExpMs, Math.max(existingMs, requestedExpMs)));
    await client.query('UPDATE bounties SET amount = amount + $3, expires_at = $4 WHERE target_character=$1 AND kind=$2', [targetCharacterId, kind, amt, finalExpiresAt]);
  } else {
    if (opts.anon) await spendOmr(client, h, M8.BOARD_ANON_OMR, 'intel:anon');
    finalExpiresAt = new Date(Date.now() + ttlH * 3600 * 1000);
    await client.query('INSERT INTO bounties (target_character, kind, amount, posted_by, anon, reason, posted_by_gang, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [targetCharacterId, kind, amt, ch.id, !!opts.anon, bountyReason(opts.reason), gangId, finalExpiresAt]);
  }
  const actualExpiresHours = Math.max(1, Math.round((finalExpiresAt.getTime() - Date.now()) / 3600000));
  const mine = (await client.query('SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3', [targetCharacterId, kind, gangId])).rows[0];
  if (mine) await client.query('UPDATE bounty_contributors SET amount = amount + $4 WHERE target_character=$1 AND kind=$2 AND contributor=$3', [targetCharacterId, kind, gangId, amt]);
  else await client.query('INSERT INTO bounty_contributors (target_character, kind, contributor, amount, funder_gang) VALUES ($1,$2,$3,$4,true)', [targetCharacterId, kind, gangId, amt]);
  await client.query(
    `INSERT INTO bounty_gang_roster (target_character, kind, gang_id, character_id)
     SELECT $1, $2, $3, gm.character_id FROM gang_members gm WHERE gm.gang_id=$3
     ON CONFLICT DO NOTHING`, [targetCharacterId, kind, gangId]);

  await h.ledger(client, { currency: 'cash', amount: -amt, reason: 'gang:contract', counterparty: targetCharacterId });
  await h.ledger(client, { currency: 'cash', amount: -(fee + tax), reason: 'gang:contract:take', counterparty: targetCharacterId });
  await takeHouse(client, tax);
  await h.track(client, ch.account_id, 'family_contract', { target: targetCharacterId, kind, amount: amt });
  bus.emit('streets', { type: 'bounty', on: t.name, amount: amt, kind, ...(potAnon ? {} : { family: g.name }) });
  bus.emit(`gang:${gangId}`, { type: 'family_contract', on: t.name, amount: amt, kind });
  await h.notify(client, targetCharacterId, 'bounty_on_you', { kind, amount: amt });
  const treasury = Number((await client.query('SELECT treasury FROM gangs WHERE id=$1', [gangId])).rows[0].treasury);
  if (h.owned.gang) h.owned.gang.treasury = treasury; // keep the view honest
  return { ok: true, kind, total: (live ? Number(existing.amount) : 0) + amt, expiresHours: actualExpiresHours, treasury };
}

export async function cancelFamilyContract(ch: CharacterRecord, targetCharacterId: DomainValue, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no calls to pull family contracts from solitary.");
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss calls off family business.');
  const gangId = h.owned.gangId;
  const k = kind || 'kill';
  if (!BKINDS.has(k)) throw new GameError('kind', "A contract is 'hospitalize' or 'kill'.");
  if (await isBleedingOut(client, targetCharacterId)) {
    throw new GameError('bleeding', "Target is bleeding out — the family can't pull the contract now.");
  }
  const g = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (!g) throw new GameError('no_gang', 'The family is gone.');
  if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own contracts.');
  const liveRole = await liveGangRole(client, gangId, ch.id);
  if (liveRole !== 'boss' && liveRole !== 'underboss') {
    throw new GameError('rank', 'Only the boss or underboss calls off family business.');
  }
  const pot = (await client.query('SELECT amount, posted_by_gang, hitman, opens_at FROM bounties WHERE target_character=$1 AND kind=$2 AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE', [targetCharacterId, k])).rows[0];
  if (!pot) throw new GameError('no_contract', 'No open family contract there (a lapsed one refunds itself).');
  const mine = (await client.query('SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 FOR UPDATE', [targetCharacterId, k, gangId])).rows[0];
  if (!mine || !(Number(mine.amount) > 0)) throw new GameError('no_contract', "The family hasn't funded that contract.");
  const refund = Math.floor(Number(mine.amount));
  await client.query('DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3', [targetCharacterId, k, gangId]);
      await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2 AND gang_id=$3', [targetCharacterId, k, gangId]);
  const remaining = Number(pot.amount) - refund;
  if (remaining > 0) {
    const dropDirection = Boolean(pot.hitman) && (remaining < M3.DIRECTED_MIN || String(pot.posted_by_gang || '') === String(gangId));
    if (dropDirection) {
      await client.query('UPDATE bounties SET amount=$3, hitman=NULL, opens_at=NULL WHERE target_character=$1 AND kind=$2', [targetCharacterId, k, remaining]);
    } else {
      await client.query('UPDATE bounties SET amount=$3 WHERE target_character=$1 AND kind=$2', [targetCharacterId, k, remaining]);
    }
  } else await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [targetCharacterId, k]);
  await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [gangId, refund]);
  await h.ledger(client, { currency: 'cash', amount: refund, reason: 'bounty:refund', counterparty: targetCharacterId });
  if (h.owned.gang) h.owned.gang.treasury = Number(h.owned.gang.treasury) + refund; // keep the view honest
  return { ok: true, refunded: refund, potRemaining: Math.max(0, remaining) };
}

export async function listContracts(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT b.target_character, b.kind, b.amount, b.anon, b.reason, b.expires_at, b.opens_at,
            t.name AS target_name, p.name AS poster_name, hm.name AS hitman_name, fg.name AS family_name
       FROM bounties b
       JOIN characters t ON t.id = b.target_character
       LEFT JOIN characters p ON p.id = b.posted_by
       LEFT JOIN characters hm ON hm.id = b.hitman
       LEFT JOIN gangs fg ON fg.id = b.posted_by_gang
      WHERE t.alive AND (b.expires_at IS NULL OR b.expires_at > now())
      ORDER BY b.amount DESC LIMIT 100`)).rows;
  const secsTo = (t: DomainValue) => (t ? Math.max(0, Math.ceil((new Date(t).getTime() - Date.now()) / 1000)) : null);
  return rows.map((r: DomainValue) => {
    const exclusive = r.hitman_name && r.opens_at && new Date(r.opens_at) > new Date();
    return {
      target: { id: r.target_character, name: r.target_name },
      kind: r.kind, pot: Math.floor(Number(r.amount)), reason: r.reason || null,
      poster: r.anon ? null : (r.family_name || r.poster_name || null),
      family: r.anon ? false : !!r.family_name,
      directedTo: exclusive ? r.hitman_name : null, // only while the exclusive window is open
      opensInSeconds: exclusive ? secsTo(r.opens_at) : null,
      expiresInSeconds: secsTo(r.expires_at),
    };
  });
}

export async function peekContracts(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no word from the street reaches solitary.");
  const pots = (await client.query(
    `SELECT b.kind, b.amount, b.reason, b.expires_at, hm.name AS hitman_name
       FROM bounties b LEFT JOIN characters hm ON hm.id = b.hitman
      WHERE b.target_character=$1 AND (b.expires_at IS NULL OR b.expires_at > now())`, [ch.id])).rows;
  if (!pots.length) throw new GameError('no_contracts', 'Your ear to the ground hears nothing. Nobody has paper on you — today.');
  await spendOmr(client, h, M8.INTEL_PEEK_OMR, 'intel:peek');
  const funders = (await client.query(
    `SELECT bc.contributor, bc.kind, bc.amount, bc.funder_gang, c.name AS char_name, g.name AS gang_name
       FROM bounty_contributors bc
       LEFT JOIN characters c ON c.id = bc.contributor
       LEFT JOIN gangs g ON g.id = bc.contributor
      WHERE bc.target_character=$1`, [ch.id])).rows;
  await h.track(client, ch.account_id, 'intel_peek', { pots: pots.length });
  return { ok: true, omr: M8.INTEL_PEEK_OMR, contracts: pots.map((p: DomainValue) => ({
    kind: p.kind, pot: Math.floor(Number(p.amount)), reason: p.reason || null,
    hitman: p.hitman_name || null,
    expiresInSeconds: p.expires_at ? Math.max(0, Math.ceil((new Date(p.expires_at).getTime() - Date.now()) / 1000)) : null,
    funders: funders.filter((f: DomainValue) => f.kind === p.kind).map((f: DomainValue) => ({
      name: f.funder_gang
        ? `${f.gang_name || 'a dissolved family'} (family)`
        : (f.contributor === 'HOUSE' ? 'The House' : (f.char_name || 'a dead man')),
      amount: Math.floor(Number(f.amount)),
    })),
  })) };
}

export async function refundPot(client: PoolClientLike, target: DomainValue, kind: DomainValue, skipId: DomainValue = null) {
  const funders = (await client.query(
    'SELECT bc.contributor, bc.amount, bc.funder_gang, c.alive FROM bounty_contributors bc LEFT JOIN characters c ON c.id = bc.contributor WHERE bc.target_character=$1 AND bc.kind=$2 ORDER BY bc.contributor',
    [target, kind])).rows;
  let refunded = 0, selfRefund = 0, houseAmt = 0;
  const charFunders = funders.filter((f: DomainValue) => !f.funder_gang && f.contributor !== 'HOUSE');
  const gangFunders = funders.filter((f: DomainValue) => f.funder_gang);
  const houseFunders = funders.filter((f: DomainValue) => !f.funder_gang && f.contributor === 'HOUSE');
  for (const f of charFunders) {
    const amt = Math.floor(Number(f.amount));
    if (amt <= 0) continue;
    if (f.contributor === skipId) {
      selfRefund += amt; // caller applies to the poster's in-memory cash
      await ledger(client, { characterId: f.contributor, currency: 'cash', amount: amt, reason: 'bounty:refund', counterparty: target });
    } else if (f.alive) {
      const paid = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [f.contributor, amt]);
      if (paid.rowCount) {
        await ledger(client, { characterId: f.contributor, currency: 'cash', amount: amt, reason: 'bounty:refund', counterparty: target });
      } else {
        await ledger(client, { currency: 'cash', amount: -amt, reason: 'death:bounty', counterparty: target });
      }
    } else {
      await ledger(client, { currency: 'cash', amount: -amt, reason: 'death:bounty', counterparty: target }); // burn the dead man's stake
    }
    refunded += amt;
  }
  for (const f of gangFunders) {
    const amt = Math.floor(Number(f.amount));
    if (amt <= 0) continue;
    const g = (await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [f.contributor])).rows[0];
    if (g) {
      await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [f.contributor, amt]);
      await ledger(client, { currency: 'cash', amount: amt, reason: 'bounty:refund', counterparty: target });
    } else {
      await ledger(client, { currency: 'cash', amount: -amt, reason: 'death:bounty', counterparty: target });
    }
    refunded += amt;
  }
  for (const f of houseFunders) {
    const amt = Math.floor(Number(f.amount));
    if (amt <= 0) continue;
    houseAmt += amt;
    refunded += amt;
    await ledger(client, { currency: 'cash', amount: amt, reason: 'bounty:wanted:refund', counterparty: target });
  }
  if (houseAmt > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [houseAmt]);
  await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2', [target, kind]);
  await client.query('DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2', [target, kind]);
  await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [target, kind]);
  return { refunded, selfRefund };
}

export async function sweepExpiredBounties(pool: DbPool) {
  const client = await pool.connect();
  let pots = 0, refunded = 0;
  try {
    const expired = (await client.query(
      'SELECT target_character, kind FROM bounties WHERE expires_at IS NOT NULL AND expires_at <= now()')).rows;
    for (const b of expired) {
      for (let attempt = 0; attempt < 2; attempt++) {
        await client.query('BEGIN');
        try {
          const readFunders = async () => (await client.query(
            'SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND NOT funder_gang',
            [b.target_character, b.kind])).rows.map((r: DomainValue) => r.contributor).sort();
          const readGangFunders = async () => (await client.query(
            'SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND funder_gang',
            [b.target_character, b.kind])).rows.map((r: DomainValue) => r.contributor).sort();
          const funderIds = await readFunders();
          for (const id of funderIds)
            await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [id]);
          const gangFunderIds = await readGangFunders();
          for (const id of gangFunderIds)
            await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [id]);
          const pot = (await client.query(
            'SELECT 1 FROM bounties WHERE target_character=$1 AND kind=$2 AND expires_at IS NOT NULL AND expires_at <= now() FOR UPDATE',
            [b.target_character, b.kind])).rows[0];
          if (!pot) { await client.query('COMMIT'); break; }
          const now2 = await readFunders();
          const nowGangs2 = await readGangFunders();
          if (JSON.stringify(now2) !== JSON.stringify(funderIds) || JSON.stringify(nowGangs2) !== JSON.stringify(gangFunderIds)) { await client.query('ROLLBACK'); continue; }
          refunded += (await refundPot(client, b.target_character, b.kind)).refunded;
          pots++;
          await client.query('COMMIT');
          break;
        } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('bounty sweep: pot failed', b.target_character, b.kind, e?.code || e); break; }
      }
    }
    return { pots, refunded };
  } finally { client.release(); }
}

// ═══════════════════ THE ASSASSIN'S REPUTATION (M7 Phase 2) ═══════════════════

// ═══════════════════ THE ASSASSIN'S REPUTATION (M7 Phase 2) ═══════════════════
export async function awardHitmanRep(client: PoolClientLike, h: ActionContext, ch: CharacterRecord, victim: CharacterRecord, vicLvl: DomainValue, directed: DomainValue, vendetta = false, opts: DomainValue = {}) {
  const crossCohort = Boolean(opts?.crossCohort);
  const qualifies = vicLvl >= M3.HITMAN_MIN_TARGET_LVL && !crossCohort; // a real same-cohort target, not rookie/alt/cross-cohort farming
  let repGain = 0;
  if (qualifies) {
    await ensureWeeklyBulletinSnapshot(client, ch.account_id, 'kills', Number(h.acct.kills || 0));
    h.acct.kills = Number(h.acct.kills || 0) + 1;
    ch.season_kills = Number(ch.season_kills || 0) + 1;
    if (!h.acct.agent_flag && !opts?.noRep) {
      const prior = Number((await client.query(
        'SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1 AND victim_account=$2 AND rep > 0', [ch.account_id, victim.account_id])).rows[0].n);
      const mult = Math.max(directed ? M3.HITMAN_DIRECTED_BONUS : 1, vendetta ? VENDETTA.REP_BONUS : 1);
      repGain = Math.max(1, Math.floor(vicLvl * M3.HITMAN_REP_PER_LVL * mult / (prior + 1)));
      const before = Number(h.acct.hitman_rep || 0);
      h.acct.hitman_rep = before + repGain;
      if (hitmanRankOf(before + repGain).title !== hitmanRankOf(before).title)
        await h.notify(client, ch.id, 'hitman_rank', { title: hitmanRankOf(before + repGain).title, rep: before + repGain });
    }
  }
  await client.query('INSERT INTO kill_log (id, killer_account, victim_account, victim_name, rep) VALUES ($1,$2,$3,$4,$5)',
    [uid(), ch.account_id, victim.account_id, victim.name, repGain]);
  const bloodOurs = Number((await client.query(
    'SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1 AND victim_account=$2', [ch.account_id, victim.account_id])).rows[0].n);
  const bloodTheirs = Number((await client.query(
    'SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1 AND victim_account=$2', [victim.account_id, ch.account_id])).rows[0].n);
  return { repGain, qualified: qualifies, kills: Number(h.acct.kills || 0), title: hitmanRankOf(h.acct.hitman_rep).title,
    blood: { ours: bloodOurs, theirs: bloodTheirs } };
}

export async function hitmanLeaderboard(pool: DbPool, limit = 20) {
  const legend = (await pool.query(
    `SELECT a.hitman_rep, a.kills, a.agent_flag, c.name FROM account_persistent a
       JOIN characters c ON c.account_id = a.account_id AND c.alive
      WHERE a.hitman_rep > 0 AND NOT c.is_npc ORDER BY a.hitman_rep DESC LIMIT $1`, [limit])).rows;
  const season = (await pool.query(
    `SELECT c.name, c.season_kills, a.agent_flag FROM characters c
       JOIN account_persistent a ON a.account_id = c.account_id
      WHERE c.alive AND c.season_kills > 0 AND NOT a.agent_flag AND NOT c.is_npc
      ORDER BY c.season_kills DESC LIMIT $1`, [limit])).rows;
  return {
    legend: legend.map((r: DomainValue) => ({ name: r.name, rep: Number(r.hitman_rep), kills: Number(r.kills),
      title: hitmanRankOf(Number(r.hitman_rep)).title, agent: !!r.agent_flag })),
    season: season.map((r: DomainValue) => ({ name: r.name, kills: Number(r.season_kills), agent: !!r.agent_flag })),
  };
}

export async function buyoutContract(
  ch: CharacterRecord,
  kind: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  opts: { prelockedCharIds?: ReadonlySet<string> | null } = {},
) {
  const k = String(kind || 'kill');
  if (!BKINDS.has(k)) throw new GameError('kind', "A contract is 'hospitalize' or 'kill'.");
  if (await isBleedingOut(client, ch.id)) {
    throw new GameError('bleeding', "You're bleeding out — wait for a rescue or the end.");
  }
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no brokering a sit-down from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'Cannot broker a sit-down buyout from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before sitting down to buy out paper.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before sitting down to buy out paper.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot buy out contracts under witness protection.');
  const vend = (await client.query(
    'SELECT 1 FROM vendettas WHERE target_account=$1 AND NOT COALESCE(concealed, false) AND expires_at > now() LIMIT 1',
    [ch.account_id],
  )).rows[0];
  if (vend) {
    throw new GameError('vendetta', 'Blood feuds cannot be bought off through the Fixer — settle the vendetta directly.');
  }
  const prelockedCharIds: ReadonlySet<string> | null = opts?.prelockedCharIds || null;
  let lockedCharFunders: Set<string>;
  if (prelockedCharIds) {
    lockedCharFunders = new Set<string>([String(ch.id), ...prelockedCharIds]);
  } else {
    const preFunders = (await client.query(
      "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND NOT funder_gang AND contributor <> 'HOUSE'",
      [ch.id, k],
    )).rows.map((r: DomainValue) => String(r.contributor)).filter((id: string) => id !== String(ch.id)).sort();
    lockedCharFunders = new Set<string>([String(ch.id), ...preFunders]);
    for (const id of preFunders) {
      await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [id]);
    }
  }
  const preGangFunders = (await client.query(
    'SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND funder_gang',
    [ch.id, k],
  )).rows.map((r: DomainValue) => String(r.contributor)).sort();
  const lockedGangFunders = new Set<string>(preGangFunders);
  for (const id of preGangFunders) {
    await client.query('SELECT 1 FROM gangs WHERE id=$1 FOR UPDATE', [id]);
  }
  const pot = (await client.query(
    'SELECT * FROM bounties WHERE target_character=$1 AND kind=$2 AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE',
    [ch.id, k],
  )).rows[0];
  if (!pot) throw new GameError('no_contract', 'No open contract of that kind on your head.');
  const potAmt = Math.floor(Number(pot.amount));
  const fixerTier = npcTier(h, 'fixer');
  const mult = fixerTier >= 1 ? 1.30 : 1.40;
  const cost = Math.ceil(potAmt * mult);
  if (Number(ch.cash) < cost) {
    throw new GameError('cash', `Buying out that ${usd(potAmt)} contract runs ${usd(cost)}.`);
  }
  const funders = (await client.query(
    'SELECT bc.contributor, bc.amount, bc.funder_gang, c.alive FROM bounty_contributors bc LEFT JOIN characters c ON c.id = bc.contributor WHERE bc.target_character=$1 AND bc.kind=$2 ORDER BY bc.contributor',
    [ch.id, k],
  )).rows;
  for (const f of funders) {
    const fid = String(f.contributor);
    if (f.funder_gang) {
      if (!lockedGangFunders.has(fid)) throw new GameError('contention', 'Contract contributors changed — retry the sit-down.');
    } else if (fid !== 'HOUSE' && !lockedCharFunders.has(fid)) {
      throw new GameError('contention', 'Contract contributors changed — retry the sit-down.');
    }
  }

  ch.cash = Number(ch.cash) - cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'bounty:buyout', counterparty: ch.id });

  const { refunded } = await refundPot(client, ch.id, k, ch.id);
  await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2', [ch.id, k]);
  if (potAmt > refunded) {
    const rem = potAmt - refunded;
    await h.ledger(client, { currency: 'cash', amount: rem, reason: 'bounty:wanted:refund', counterparty: ch.id });
    await takeHouse(client, rem);
  }

  const profitPool = Math.floor(potAmt * 0.15);
  let paidProfit = 0;
  const denom = Math.max(1, potAmt);
  for (const f of funders) {
    if (!f.funder_gang && f.contributor !== 'HOUSE' && f.alive && f.contributor !== ch.id) {
      const share = Math.floor(profitPool * Number(f.amount) / denom);
      if (share > 0) {
        const paid = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [f.contributor, share]);
        if (paid.rowCount) {
          await h.ledger(client, { characterId: f.contributor, currency: 'cash', amount: share, reason: 'bounty:buyout:pay', counterparty: ch.id });
          paidProfit += share;
        }
      }
    }
  }
  const houseCut = cost - paidProfit;
  if (houseCut > 0) await takeHouse(client, houseCut);

  const until = new Date(Date.now() + 24 * 3600 * 1000);
  const posterKeys = new Set<string>();
  for (const f of funders) {
    if (f.contributor && f.contributor !== 'HOUSE') posterKeys.add(String(f.contributor));
  }
  if (pot.posted_by) posterKeys.add(String(pot.posted_by));
  if (pot.posted_by_gang) posterKeys.add(String(pot.posted_by_gang));
  for (const pk of posterKeys) {
    await client.query(
      `INSERT INTO bounty_immunities (target_character, poster_key, until)
       VALUES ($1, $2, $3)
       ON CONFLICT (target_character, poster_key) DO UPDATE SET until = EXCLUDED.until`,
      [ch.id, pk, until],
    );
  }

  return {
    ok: true,
    op: 'contract_buyout',
    kind: k,
    pot: potAmt,
    cost,
    fixerDiscount: fixerTier >= 1,
    contributorsPaid: paidProfit,
    immunityHours: 24,
  };
}

// ═══════════════════ INFRASTRUCTURE SABOTAGE CONTRACTS (Wave 8 Pillar 7) ═══════════════════
const SABOTAGE_KINDS = new Set(['racket', 'front']);
const SABOTAGE_MIN_REWARD = 25000;
const SABOTAGE_MAX_REWARD = 5000000;

export async function sabotageBoard(db: Queryable, viewerCharId: DomainValue = null, viewerGangId: DomainValue = null) {
  const rows = (await db.query(
    `SELECT sc.*, g.name AS gang_name, g.tag AS gang_tag
       FROM sabotage_contracts sc
       LEFT JOIN gangs g ON g.id = sc.poster_gang
      WHERE sc.status='open' AND sc.expires_at > now()
        AND (
          (sc.target_kind='front' AND EXISTS (
            SELECT 1 FROM businesses b JOIN characters c ON c.id = b.character_id AND c.alive WHERE b.id = sc.target_id
          ))
          OR (sc.target_kind='racket' AND EXISTS (
            SELECT 1 FROM territory_rackets tr WHERE tr.district_id = sc.target_id
          ))
        )
      ORDER BY sc.reward DESC, sc.created_at DESC
      LIMIT 50`,
  )).rows;
  const nowMs = Date.now();
  return {
    minReward: SABOTAGE_MIN_REWARD,
    maxReward: SABOTAGE_MAX_REWARD,
    takeBps: 300,
    contracts: rows.map((r: DomainRow) => ({
      id: r.id,
      targetKind: r.target_kind,
      targetId: r.target_id,
      district: r.district,
      districtName: districtName(r.district),
      reward: Math.floor(Number(r.reward)),
      status: r.status,
      posterGang: r.gang_name || null,
      posterGangTag: r.gang_tag || null,
      isMine: Boolean(
        (viewerCharId && r.poster_character === viewerCharId)
        || (viewerGangId && r.poster_gang === viewerGangId),
      ),
      expiresSeconds: Math.max(0, Math.ceil((new Date(r.expires_at).getTime() - nowMs) / 1000)),
      createdAt: r.created_at,
    })),
  };
}

export async function postSabotageContract(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no posting sabotage contracts from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'Cannot post sabotage contracts from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before posting sabotage contracts.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before posting sabotage contracts.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot post sabotage contracts under witness protection.');
  const targetKind = String(body?.targetKind || '').trim();
  if (!SABOTAGE_KINDS.has(targetKind)) {
    throw new GameError('bad_kind', "Sabotage targetKind must be 'racket' or 'front'.");
  }
  const targetId = String(body?.targetId || '').trim();
  if (!targetId) throw new GameError('bad_target', 'Specify targetId.');
  const reward = parseStrictInt(body?.reward, 'amount', `Sabotage contract reward must be a whole dollar figure (${usd(SABOTAGE_MIN_REWARD)}–${usd(SABOTAGE_MAX_REWARD)}).`);
  if (reward < SABOTAGE_MIN_REWARD || reward > SABOTAGE_MAX_REWARD) {
    throw new GameError('amount', `Sabotage contract reward must run ${usd(SABOTAGE_MIN_REWARD)} to ${usd(SABOTAGE_MAX_REWARD)}.`);
  }

  let district = 'docks';
  if (targetKind === 'front') {
    const biz = (await client.query(
      `SELECT b.id, b.character_id, b.district, gm.gang_id, c.account_id, c.wanted_until, ap.rat
         FROM businesses b
         JOIN characters c ON c.id = b.character_id AND c.alive
         LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
         LEFT JOIN gang_members gm ON gm.character_id = c.id
        WHERE b.id=$1`,
      [targetId],
    )).rows[0];
    if (!biz) throw new GameError('no_target', 'No such active front.');
    if (biz.character_id === ch.id) throw new GameError('self', 'Cannot post sabotage against your own front.');
    if (h.owned.gangId && biz.gang_id === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
    if (h.owned.crewId && !biz.rat && !isWanted(biz)) {
      const tcrew = (await client.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [biz.account_id])).rows[0]?.crew_id;
      if (tcrew && tcrew === h.owned.crewId) {
        throw new GameError('crew', "They run with your crew — no sabotage contracts on your own.");
      }
    }
    if (h.owned.gangId && biz.gang_id && biz.gang_id !== h.owned.gangId
      && await pactActive(client, h.owned.gangId, biz.gang_id)) {
      throw new GameError('pact', 'A sworn family treaty bars posting sabotage against their fronts — break the pact first.');
    }
    district = biz.district || 'docks';
  } else {
    if (!DISTRICTS.find((d: DomainValue) => d.id === targetId)) {
      throw new GameError('bad_district', 'No such district for a territory racket contract.');
    }
    const rk = (await client.query(
      'SELECT district_id, owner_gang FROM territory_rackets WHERE district_id=$1',
      [targetId],
    )).rows[0];
    if (!rk) throw new GameError('no_target', 'No territory racket operates in that district.');
    if (h.owned.gangId && rk.owner_gang === h.owned.gangId) throw new GameError('family', "That's your own family's racket.");
    if (h.owned.gangId && rk.owner_gang && rk.owner_gang !== h.owned.gangId
      && await pactActive(client, h.owned.gangId, rk.owner_gang)) {
      throw new GameError('pact', 'A sworn family treaty bars posting sabotage against their rackets — break the pact first.');
    }
    district = rk.district_id;
  }

  let ttlH = 72;
  if (body?.hours !== undefined && body?.hours !== null && body?.hours !== '') {
    const parsedH = parseStrictInt(body.hours, 'hours', 'Sabotage contract duration must be a whole number of hours (1–168).');
    if (parsedH < 1) throw new GameError('hours', 'Sabotage contract duration must be at least 1 hour.');
    ttlH = Math.min(168, parsedH);
  }
  const expiresAt = new Date(Date.now() + ttlH * 3600 * 1000);
  const fromTreasury = Boolean(body?.fromTreasury);
  const id = 'sab_' + uid().replace(/-/g, '').slice(0, 14);

  if (fromTreasury) {
    if (!canCommand(h) || !h.owned.gangId) {
      throw new GameError('rank', 'Only the boss or underboss posts family treasury sabotage contracts.');
    }
    const g = (await client.query('SELECT id, treasury, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
    if (!g) throw new GameError('no_gang', 'The family is gone.');
    if (g.npc_flag) throw new GameError('npc', 'NPC families do not fund player sabotage contracts.');
    const liveRole = await liveGangRole(client, h.owned.gangId, ch.id);
    if (liveRole !== 'boss' && liveRole !== 'underboss') {
      throw new GameError('rank', 'Only the boss or underboss posts family treasury sabotage contracts.');
    }
    await assertNoPendingTruceOffer(client, h.owned.gangId);
    if (!g || Number(g.treasury) < reward) {
      throw new GameError('treasury', `The family treasury needs ${usd(reward)}.`);
    }
    await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [h.owned.gangId, reward]);
    if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) - reward;
    await client.query(
      `INSERT INTO sabotage_contracts (id, poster_character, poster_gang, target_kind, target_id, district, reward, status, expires_at)
       VALUES ($1, NULL, $2, $3, $4, $5, $6, 'open', $7)`,
      [id, h.owned.gangId, targetKind, targetId, district, reward, expiresAt],
    );
    await client.query(
      `INSERT INTO bounty_gang_roster (target_character, kind, gang_id, character_id)
       SELECT $1, 'sabotage', $2, gm.character_id FROM gang_members gm WHERE gm.gang_id=$2
       ON CONFLICT DO NOTHING`,
      [id, h.owned.gangId],
    );
    await h.ledger(client, { characterId: null, currency: 'cash', amount: -reward, reason: 'sabotage:gang:post', counterparty: id });
  } else {
    if (ch.indicted_at) {
      throw new GameError('indicted', 'Cannot escrow personal cash into sabotage contracts while under federal RICO indictment.');
    }
    if (Number(ch.cash) < reward) {
      throw new GameError('cash', `Posting that sabotage contract requires ${usd(reward)} escrow.`);
    }
    ch.cash = Number(ch.cash) - reward;
    await client.query(
      `INSERT INTO sabotage_contracts (id, poster_character, poster_gang, target_kind, target_id, district, reward, status, expires_at)
       VALUES ($1, $2, NULL, $3, $4, $5, $6, 'open', $7)`,
      [id, ch.id, targetKind, targetId, district, reward, expiresAt],
    );
    if (h.owned.gangId) {
      await client.query(
        `INSERT INTO bounty_gang_roster (target_character, kind, gang_id, character_id)
         SELECT $1, 'sabotage', $2, gm.character_id FROM gang_members gm WHERE gm.gang_id=$2
         ON CONFLICT DO NOTHING`,
        [id, h.owned.gangId],
      );
    }
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -reward, reason: 'sabotage:post', counterparty: id });
  }

  return {
    ok: true,
    op: 'sabotage_post',
    id,
    targetKind,
    targetId,
    district,
    districtName: districtName(district),
    reward,
    fromTreasury,
    expiresHours: ttlH,
  };
}

export async function cancelSabotageContract(ch: CharacterRecord, id: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no calls to pull sabotage contracts from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'Cannot cancel sabotage contracts from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before pulling sabotage contracts.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before pulling sabotage contracts.');
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot cancel sabotage contracts under witness protection.');
  const ownGang = h.owned?.gangId
    ? (await client.query('SELECT id, treasury, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0]
    : null;
  const row = (await client.query('SELECT * FROM sabotage_contracts WHERE id=$1 FOR UPDATE', [String(id || '')])).rows[0];
  if (!row || row.status !== 'open') throw new GameError('no_contract', 'That sabotage contract is no longer open.');
  const reward = Math.floor(Number(row.reward));
  if (row.poster_gang) {
    if (!canCommand(h) || h.owned.gangId !== row.poster_gang) {
      throw new GameError('rank', 'Only the boss or underboss of the posting family cancels that contract.');
    }
    const g = ownGang;
    if (!g) throw new GameError('no_gang', 'Posting family no longer exists.');
    if (g.npc_flag) throw new GameError('npc', 'NPC families manage their own sabotage contracts.');
    const liveRole = await liveGangRole(client, row.poster_gang, ch.id);
    if (liveRole !== 'boss' && liveRole !== 'underboss') {
      throw new GameError('rank', 'Only the boss or underboss of the posting family cancels that contract.');
    }
    await client.query("UPDATE sabotage_contracts SET status='cancelled' WHERE id=$1", [row.id]);
    await client.query("DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind='sabotage'", [row.id]);
    await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [row.poster_gang, reward]);
    if (h.owned.gang) h.owned.gang.treasury = Number(g.treasury) + reward;
    await h.ledger(client, { characterId: null, currency: 'cash', amount: reward, reason: 'sabotage:gang:refund', counterparty: row.id });
  } else {
    if (row.poster_character !== ch.id) throw new GameError('not_yours', 'That is not your sabotage contract.');
    await client.query("UPDATE sabotage_contracts SET status='cancelled' WHERE id=$1", [row.id]);
    await client.query("DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind='sabotage'", [row.id]);
    ch.cash = Number(ch.cash) + reward;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: reward, reason: 'sabotage:refund', counterparty: row.id });
  }
  return {
    ok: true,
    op: 'sabotage_cancel',
    id: row.id,
    refunded: reward,
    fromTreasury: !!row.poster_gang,
  };
}

export async function claimMatchingSabotage(
  client: PoolClientLike,
  mercCh: CharacterRecord,
  h: ActionContext,
  targetKind: string,
  targetId: string,
  _district: string,
) {
  const rows = (await client.query(
    `SELECT * FROM sabotage_contracts
      WHERE status='open' AND target_kind=$1 AND target_id=$2 AND expires_at > now()
      ORDER BY created_at ASC, id ASC FOR UPDATE`,
    [targetKind, targetId],
  )).rows;
  let claimed = 0;
  let paid = 0;
  for (const row of rows) {
    if (row.poster_character) {
      if (row.poster_character === mercCh.id) continue;
      const pChar = (await client.query('SELECT account_id FROM characters WHERE id=$1', [row.poster_character])).rows[0];
      if (pChar?.account_id && String(pChar.account_id) === String(mercCh.account_id)) continue;
    }
    let posterGang = row.poster_gang || null;
    if (!posterGang && row.poster_character) {
      posterGang = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [row.poster_character])).rows[0]?.gang_id || null;
    }
    if (posterGang && h.owned?.gangId && posterGang === h.owned.gangId) continue;
    const wasPosterFamily = (await client.query(
      `SELECT 1 FROM bounty_gang_roster bgr
         LEFT JOIN characters c ON c.id = bgr.character_id
        WHERE bgr.target_character=$1 AND bgr.kind='sabotage'
          AND (bgr.character_id=$2 OR c.account_id=$3)
        LIMIT 1`,
      [row.id, mercCh.id, mercCh.account_id],
    )).rows.length;
    if (wasPosterFamily) continue;
    const reward = Math.floor(Number(row.reward));
    const take = Math.ceil(reward * 0.03);
    const net = reward - take;
    await client.query("UPDATE sabotage_contracts SET status='claimed', claimed_by=$2 WHERE id=$1", [row.id, mercCh.id]);
    await client.query("DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind='sabotage'", [row.id]);
    mercCh.cash = Number(mercCh.cash) + net;
    await h.ledger(client, { characterId: mercCh.id, currency: 'cash', amount: net, reason: 'sabotage:pay', counterparty: row.id });
    if (take > 0) {
      await h.ledger(client, { characterId: null, currency: 'cash', amount: -take, reason: 'sabotage:take', counterparty: row.id });
      await takeHouse(client, take);
    }
    if (row.poster_character) {
      await client.query('SAVEPOINT sab_claim_notify');
      try {
        await h.notify(client, row.poster_character, 'sabotage_fulfilled', {
          by: mercCh.name,
          targetKind,
          targetId,
          reward,
        });
        await client.query('RELEASE SAVEPOINT sab_claim_notify');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT sab_claim_notify').catch(() => {});
        await client.query('RELEASE SAVEPOINT sab_claim_notify').catch(() => {});
      }
    }
    claimed++;
    paid += net;
  }
  return { claimed, paid };
}

export async function sweepExpiredSabotage(pool: DbPool) {
  const due = (await pool.query(
    "SELECT id, poster_character, poster_gang FROM sabotage_contracts WHERE status='open' AND expires_at <= now()",
  )).rows;
  let swept = 0;
  let refunded = 0;
  for (const item of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let charAlive = false;
      let gangAlive = false;
      if (item.poster_character) {
        const c = (await client.query('SELECT id, alive FROM characters WHERE id=$1 FOR UPDATE', [item.poster_character])).rows[0];
        charAlive = Boolean(c?.alive);
      } else if (item.poster_gang) {
        const g = (await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [item.poster_gang])).rows[0];
        gangAlive = Boolean(g);
      }
      const row = (await client.query(
        "SELECT * FROM sabotage_contracts WHERE id=$1 AND status='open' AND expires_at <= now() FOR UPDATE",
        [item.id],
      )).rows[0];
      if (!row) {
        await client.query('COMMIT');
        continue;
      }
      const reward = Math.floor(Number(row.reward));
      await client.query("UPDATE sabotage_contracts SET status='expired' WHERE id=$1", [row.id]);
      await client.query("DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind='sabotage'", [row.id]);
      if (row.poster_gang) {
        if (gangAlive) {
          await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [row.poster_gang, reward]);
          await ledger(client, { characterId: null, currency: 'cash', amount: reward, reason: 'sabotage:gang:refund', counterparty: row.id });
          refunded += reward;
        } else {
          await ledger(client, { characterId: null, currency: 'cash', amount: -reward, reason: 'sabotage:death', counterparty: row.id });
        }
      } else if (row.poster_character) {
        if (charAlive) {
          await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [row.poster_character, reward]);
          await ledger(client, { characterId: row.poster_character, currency: 'cash', amount: reward, reason: 'sabotage:refund', counterparty: row.id });
          refunded += reward;
        } else {
          await ledger(client, { characterId: null, currency: 'cash', amount: -reward, reason: 'sabotage:death', counterparty: row.id });
        }
      } else {
        await ledger(client, { characterId: null, currency: 'cash', amount: -reward, reason: 'sabotage:death', counterparty: row.id });
      }
      swept++;
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[sweepExpiredSabotage]', item.id, e?.code || e?.message || e);
    } finally {
      client.release();
    }
  }
  return { swept, refunded };
}

export async function refundTargetedSabotage(
  client: PoolClientLike,
  targetKind: string,
  targetId: DomainValue,
  opts: {
    killerCh?: CharacterRecord | null;
    skipCharIds?: string[];
    prelockedCharIds?: ReadonlySet<string> | null;
    prelockedGangIds?: ReadonlySet<string> | null;
  } = {},
) {
  const preRows = (await client.query(
    "SELECT id, poster_character, poster_gang FROM sabotage_contracts WHERE status='open' AND target_kind=$1 AND target_id=$2",
    [targetKind, String(targetId)],
  )).rows;
  const skipChars = new Set<string>([
    ...(opts?.killerCh?.id ? [String(opts.killerCh.id)] : []),
    ...(opts?.skipCharIds || []).map(String),
  ]);
  const prelockedChars: ReadonlySet<string> | null = opts?.prelockedCharIds || null;
  const prelockedGangs: ReadonlySet<string> | null = opts?.prelockedGangIds || null;
  let lockedCharSet: Set<string>;
  if (prelockedChars) {
    lockedCharSet = new Set<string>([...skipChars, ...prelockedChars]);
  } else {
    const charIds = [...new Set(preRows.map((r: DomainValue) => r.poster_character).filter(Boolean).map(String))]
      .filter((id) => !skipChars.has(id))
      .sort();
    for (const cid of charIds) {
      await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
    }
    lockedCharSet = new Set<string>([...skipChars, ...charIds]);
  }
  const gangIds = [...new Set(preRows.map((r: DomainValue) => r.poster_gang).filter(Boolean).map(String))].sort();
  let lockedGangSet: Set<string>;
  const aliveGangSet = new Set<string>();
  if (prelockedGangs) {
    lockedGangSet = new Set<string>(prelockedGangs);
    const checkGangs = gangIds.filter((gid) => lockedGangSet.has(gid));
    if (checkGangs.length) {
      const gRows = (await client.query('SELECT id FROM gangs WHERE id = ANY($1::text[])', [checkGangs])).rows;
      for (const g of gRows) aliveGangSet.add(String(g.id));
    }
  } else {
    lockedGangSet = new Set<string>(gangIds);
    for (const gid of gangIds) {
      const g = (await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [gid])).rows[0];
      if (g) aliveGangSet.add(String(g.id));
    }
  }
  const rows = (await client.query(
    `SELECT * FROM sabotage_contracts
      WHERE status='open' AND target_kind=$1 AND target_id=$2
      ORDER BY id ASC FOR UPDATE`,
    [targetKind, String(targetId)],
  )).rows;
  if (!rows.length) return { cancelled: 0, refunded: 0 };
  // R2-H4-013 & R4-H9-005: Reject newly-posted contracts whose poster_gang or poster_character was not pre-locked before sabotage_contracts.
  for (const row of rows) {
    if (row.poster_gang && !lockedGangSet.has(String(row.poster_gang))) {
      throw new GameError('contention', 'Sabotage contracts shifted while settling — try again.');
    }
    if (row.poster_character && !lockedCharSet.has(String(row.poster_character))) {
      throw new GameError('contention', 'Sabotage contracts shifted while settling — try again.');
    }
  }
  let refunded = 0;
  for (const row of rows) {
    const reward = Math.max(0, Math.floor(Number(row.reward || 0)));
    await client.query("UPDATE sabotage_contracts SET status='cancelled' WHERE id=$1", [row.id]);
    await client.query("DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind='sabotage'", [row.id]);
    if (reward <= 0) continue;
    if (row.poster_gang) {
      if (aliveGangSet.has(String(row.poster_gang))) {
        await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [row.poster_gang, reward]);
        await ledger(client, { characterId: null, currency: 'cash', amount: reward, reason: 'sabotage:gang:refund', counterparty: row.id });
        refunded += reward;
      } else {
        await ledger(client, { characterId: null, currency: 'cash', amount: -reward, reason: 'sabotage:death', counterparty: row.id });
      }
    } else if (row.poster_character) {
      if (opts?.killerCh && row.poster_character === opts.killerCh.id) {
        opts.killerCh.cash = Number(opts.killerCh.cash) + reward;
        await ledger(client, { characterId: opts.killerCh.id, currency: 'cash', amount: reward, reason: 'sabotage:refund', counterparty: row.id });
        refunded += reward;
      } else {
        const paid = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [row.poster_character, reward]);
        if (paid.rowCount) {
          await ledger(client, { characterId: row.poster_character, currency: 'cash', amount: reward, reason: 'sabotage:refund', counterparty: row.id });
          refunded += reward;
        } else {
          await ledger(client, { characterId: null, currency: 'cash', amount: -reward, reason: 'sabotage:death', counterparty: row.id });
        }
      }
    } else {
      await ledger(client, { characterId: null, currency: 'cash', amount: -reward, reason: 'sabotage:death', counterparty: row.id });
    }
  }
  return { cancelled: rows.length, refunded };
}

// ═══════════════════ HIT CONTRACTS (§7.7) ═══════════════════
