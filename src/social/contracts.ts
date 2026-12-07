import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from '../types.ts';
// The contract board — bounties, family contracts, escrow, and the assassin ladder.
import { GameError, bus, ledger, track, npcTier, bumpStanding, cleanText } from '../game.ts';
import { M3, M8, LOAN, hitmanRankOf, VENDETTA, LAW, usd } from '../rules.ts';
import { spendOmr } from '../vanity.ts';
import { fire, jump } from './combat.ts';
import { canCommand, isWanted, now, takeHouse, uid } from './shared.ts';

// ═══════════════════ BOUNTIES / THE CONTRACT BOARD (§5.2, M7 Phase 1) ═══════════════════
const BKINDS = new Set(['hospitalize', 'kill']);

const bountyReason = (r: DomainValue) => (r ? cleanText(r).replace(/\s+/g, ' ').trim().slice(0, 140) || null : null); // strip HTML-injection chars (stored-XSS fix, R6)

export async function postBounty(ch: CharacterRecord, targetCharacterId: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (targetCharacterId === ch.id) throw new GameError('self', 'A price on your own head? See the Doc.');
  const kind = opts.kind || 'kill';
  if (!BKINDS.has(kind)) throw new GameError('kind', "A contract is 'hospitalize' or 'kill'.");
  const t = (await client.query('SELECT id, name, account_id, welsher, wanted_until FROM characters WHERE id=$1 AND alive', [targetCharacterId])).rows[0];
  if (!t) throw new GameError('no_target', 'Nobody by that name on the streets.');
  const targetRat = !!(await client.query('SELECT rat FROM account_persistent WHERE account_id=$1', [t.account_id])).rows[0]?.rat;
  const tg = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [targetCharacterId])).rows[0];
  if (tg?.gang_id && tg.gang_id === h.owned.gangId && !targetRat && !isWanted(t)) throw new GameError('family', "They're family. Omertà.");
  if (h.owned.crewId) {
    const tcrew = (await client.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [t.account_id])).rows[0]?.crew_id;
    if (tcrew === h.owned.crewId && !targetRat && !isWanted(t)) throw new GameError('crew', "They run with your crew — no contracts on your own.");
  }
  const amt = Math.floor(Number(amount) || 0);
  if (amt < M3.BOUNTY_MIN) throw new GameError('min', `Minimum contract is ${usd(M3.BOUNTY_MIN)}.`);
  const fee = npcTier(h, 'fixer') >= 2 ? 0 : Math.ceil(amt * 0.01), tax = Math.ceil(amt * 0.01);
  if (Number(ch.cash) < amt + fee + tax) throw new GameError('cash', `That contract costs ${usd(amt + fee + tax)} with the take.`);
  const ttlH = Math.min(M3.BOUNTY_MAX_TTL_H, Math.max(1, Math.floor(Number(opts.hours) || M3.BOUNTY_DEFAULT_TTL_H)));
  let hitmanId: DomainValue = null, opensAt: DomainValue = null;
  if (opts.hitman) {
    if (opts.hitman === targetCharacterId) throw new GameError('bad_hitman', "You can't name the mark as the hitman.");
    if (opts.hitman === ch.id) throw new GameError('bad_hitman', "Name someone else — you can't collect your own contract anyway.");
    const hm = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [opts.hitman])).rows[0];
    if (!hm) throw new GameError('no_hitman', 'No such hitman on the streets.');
    const vendetta = kind === 'kill' ? (await client.query(
      'SELECT 1 FROM vendettas WHERE avenger_account=$1 AND target_account=$2 AND expires_at > now()',
      [ch.account_id, t.account_id])).rows[0] : null;
    const ratWaiver = kind === 'kill' && targetRat;
    const welsherWaiver = kind === 'kill' && !!t.welsher;
    if (!vendetta && !ratWaiver && !welsherWaiver && amt < M3.DIRECTED_MIN) throw new GameError('directed_min', `Naming a hitman takes a serious stake — ${usd(M3.DIRECTED_MIN)} minimum.`);
    hitmanId = hm.id;
    const exH = Math.min(ttlH, M3.DIRECTED_MAX_H, Math.max(1, Math.floor(Number(opts.exclusiveHours) || 24)));
    opensAt = new Date(Date.now() + exH * 3600 * 1000);
  }
  ch.cash = Number(ch.cash) - amt - fee - tax;

  const existing = (await client.query('SELECT amount, expires_at FROM bounties WHERE target_character=$1 AND kind=$2 FOR UPDATE', [targetCharacterId, kind])).rows[0];
  const live = existing && !(existing.expires_at && new Date(existing.expires_at) <= new Date());
  if (hitmanId && live) throw new GameError('directed_exists', 'That mark already has a standing contract — only the first poster names the hitman.');
  if (existing && !live) { // clear the lapsed pot first, crediting the poster's own lapsed stake in-memory
    const { selfRefund } = await refundPot(client, targetCharacterId, kind, ch.id);
    ch.cash = Number(ch.cash) + selfRefund;
  }
  if (live) {
    await client.query('UPDATE bounties SET amount = amount + $3 WHERE target_character=$1 AND kind=$2', [targetCharacterId, kind, amt]);
  } else {
    if (opts.anon) await spendOmr(client, h, M8.BOARD_ANON_OMR, 'intel:anon');
    const expiresAt = new Date(Date.now() + ttlH * 3600 * 1000);
    await client.query('INSERT INTO bounties (target_character, kind, amount, posted_by, anon, reason, hitman, opens_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [targetCharacterId, kind, amt, ch.id, !!opts.anon, bountyReason(opts.reason), hitmanId, opensAt, expiresAt]);
  }
  const mine = (await client.query('SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3', [targetCharacterId, kind, ch.id])).rows[0];
  if (mine) await client.query('UPDATE bounty_contributors SET amount = amount + $4 WHERE target_character=$1 AND kind=$2 AND contributor=$3', [targetCharacterId, kind, ch.id, amt]);
  else await client.query('INSERT INTO bounty_contributors (target_character, kind, contributor, amount) VALUES ($1,$2,$3,$4)', [targetCharacterId, kind, ch.id, amt]);

  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'bounty:post', counterparty: targetCharacterId });
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -(fee + tax), reason: 'bounty:take', counterparty: targetCharacterId });
  await takeHouse(client, tax);
  await bumpStanding(client, h, ch, 'fixer', 3, { action: 'post' }); // posting work is doing business with the Match
  bus.emit('streets', { type: 'bounty', on: t.name, amount: amt, kind });
  await h.notify(client, targetCharacterId, 'bounty_on_you', { kind, amount: amt }); // the mark can react (lay low, etc.)
  if (hitmanId && !live) await h.notify(client, hitmanId, 'contract_offer', { target: t.name, kind, amount: amt }); // the named hitman is tapped
  await h.track(client, ch.account_id, 'contract_post', { kind, amount: amt, directed: !!hitmanId });
  return { ok: true, kind, total: (live ? Number(existing.amount) : 0) + amt, take: fee + tax, expiresHours: ttlH, hitman: hitmanId || undefined };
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
    const wasFamily = (await client.query('SELECT 1 FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2 AND character_id=$3',
      [victimId, p.kind, ch.id])).rows.length;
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
  const k = kind || 'kill';
  if (!BKINDS.has(k)) throw new GameError('kind', "A contract is 'hospitalize' or 'kill'.");
  const pot = (await client.query('SELECT amount FROM bounties WHERE target_character=$1 AND kind=$2 AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE', [targetCharacterId, k])).rows[0];
  if (!pot) throw new GameError('no_contract', 'No open contract of yours there (a lapsed one refunds itself).');
  const mine = (await client.query('SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 FOR UPDATE', [targetCharacterId, k, ch.id])).rows[0];
  if (!mine || !(Number(mine.amount) > 0)) throw new GameError('no_contract', "You haven't funded that contract.");
  const refund = Math.floor(Number(mine.amount));
  await client.query('DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3', [targetCharacterId, k, ch.id]);
  const remaining = Number(pot.amount) - refund;
  if (remaining > 0) await client.query('UPDATE bounties SET amount=$3 WHERE target_character=$1 AND kind=$2', [targetCharacterId, k, remaining]);
  else await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [targetCharacterId, k]);
  ch.cash = Number(ch.cash) + refund;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: refund, reason: 'bounty:refund', counterparty: targetCharacterId });
  return { ok: true, refunded: refund, potRemaining: Math.max(0, remaining) };
}

export async function postFamilyContract(ch: CharacterRecord, targetCharacterId: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss spends family money.');
  const gangId = h.owned.gangId;
  if (targetCharacterId === ch.id) throw new GameError('self', 'A price on your own head? See the Doc.');
  const kind = opts.kind || 'kill';
  if (!BKINDS.has(kind)) throw new GameError('kind', "A contract is 'hospitalize' or 'kill'.");
  const t = (await client.query('SELECT id, name FROM characters WHERE id=$1 AND alive', [targetCharacterId])).rows[0];
  if (!t) throw new GameError('no_target', 'Nobody by that name on the streets.');
  const tg = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [targetCharacterId])).rows[0];
  if (tg?.gang_id && tg.gang_id === gangId) throw new GameError('family', "They're family. Omertà.");
  const amt = Math.floor(Number(amount) || 0);
  if (amt < M3.BOUNTY_MIN) throw new GameError('min', `Minimum contract is ${usd(M3.BOUNTY_MIN)}.`);
  const fee = Math.ceil(amt * 0.01), tax = Math.ceil(amt * 0.01);
  const ttlH = Math.min(M3.BOUNTY_MAX_TTL_H, Math.max(1, Math.floor(Number(opts.hours) || M3.BOUNTY_DEFAULT_TTL_H)));
  const existing = (await client.query('SELECT amount, expires_at, anon FROM bounties WHERE target_character=$1 AND kind=$2 FOR UPDATE', [targetCharacterId, kind])).rows[0];
  const live = existing && !(existing.expires_at && new Date(existing.expires_at) <= new Date());
  if (existing && !live) {
    const { selfRefund } = await refundPot(client, targetCharacterId, kind, ch.id);
    ch.cash = Number(ch.cash) + selfRefund;
  }
  const potAnon = live ? !!existing.anon : !!opts.anon;
  const g = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [gangId])).rows[0];
  if (Number(g.treasury) < amt + fee + tax) throw new GameError('treasury', `That contract takes ${usd(amt + fee + tax)} from the treasury (2% take included).`);
  await client.query('UPDATE gangs SET treasury = treasury - $2 WHERE id=$1', [gangId, amt + fee + tax]);
  if (live) {
    await client.query('UPDATE bounties SET amount = amount + $3 WHERE target_character=$1 AND kind=$2', [targetCharacterId, kind, amt]);
  } else {
    if (opts.anon) await spendOmr(client, h, M8.BOARD_ANON_OMR, 'intel:anon');
    const expiresAt = new Date(Date.now() + ttlH * 3600 * 1000);
    await client.query('INSERT INTO bounties (target_character, kind, amount, posted_by, anon, reason, posted_by_gang, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [targetCharacterId, kind, amt, ch.id, !!opts.anon, bountyReason(opts.reason), gangId, expiresAt]);
  }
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
  return { ok: true, kind, total: (live ? Number(existing.amount) : 0) + amt, expiresHours: ttlH, treasury };
}

export async function cancelFamilyContract(ch: CharacterRecord, targetCharacterId: DomainValue, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss calls off family business.');
  const gangId = h.owned.gangId;
  const k = kind || 'kill';
  if (!BKINDS.has(k)) throw new GameError('kind', "A contract is 'hospitalize' or 'kill'.");
  const pot = (await client.query('SELECT amount FROM bounties WHERE target_character=$1 AND kind=$2 AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE', [targetCharacterId, k])).rows[0];
  if (!pot) throw new GameError('no_contract', 'No open family contract there (a lapsed one refunds itself).');
  const mine = (await client.query('SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 FOR UPDATE', [targetCharacterId, k, gangId])).rows[0];
  if (!mine || !(Number(mine.amount) > 0)) throw new GameError('no_contract', "The family hasn't funded that contract.");
  const refund = Math.floor(Number(mine.amount));
  await client.query('DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3', [targetCharacterId, k, gangId]);
      await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2 AND gang_id=$3', [targetCharacterId, k, gangId]);
  const remaining = Number(pot.amount) - refund;
  if (remaining > 0) await client.query('UPDATE bounties SET amount=$3 WHERE target_character=$1 AND kind=$2', [targetCharacterId, k, remaining]);
  else await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [targetCharacterId, k]);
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
      WHERE b.expires_at IS NULL OR b.expires_at > now()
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
  const pots = (await client.query(
    `SELECT b.kind, b.amount, b.reason, b.expires_at, hm.name AS hitman_name
       FROM bounties b LEFT JOIN characters hm ON hm.id = b.hitman
      WHERE b.target_character=$1 AND (b.expires_at IS NULL OR b.expires_at > now())`, [ch.id])).rows;
  if (!pots.length) throw new GameError('no_contracts', 'Your ear to the ground hears nothing. Nobody has paper on you — today.');
  await spendOmr(client, h, M8.INTEL_PEEK_OMR, 'intel:peek');
  const funders = (await client.query(
    `SELECT bc.kind, bc.amount, bc.funder_gang, c.name AS char_name, g.name AS gang_name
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
      name: f.funder_gang ? `${f.gang_name} (family)` : (f.char_name || 'a dead man'),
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
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [f.contributor, amt]);
      await ledger(client, { characterId: f.contributor, currency: 'cash', amount: amt, reason: 'bounty:refund', counterparty: target });
    } else {
      await ledger(client, { currency: 'cash', amount: -amt, reason: 'death:bounty', counterparty: target }); // burn the dead man's stake
    }
    refunded += amt;
  }
  for (const f of gangFunders) {
    const amt = Math.floor(Number(f.amount));
    if (amt <= 0) continue;
    const g = (await client.query('SELECT id FROM gangs WHERE id=$1', [f.contributor])).rows[0];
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
          const funderIds = await readFunders();
          for (const id of funderIds)
            await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [id]);
          const pot = (await client.query(
            'SELECT 1 FROM bounties WHERE target_character=$1 AND kind=$2 AND expires_at IS NOT NULL AND expires_at <= now() FOR UPDATE',
            [b.target_character, b.kind])).rows[0];
          if (!pot) { await client.query('COMMIT'); break; }
          const now2 = await readFunders();
          if (JSON.stringify(now2) !== JSON.stringify(funderIds)) { await client.query('ROLLBACK'); continue; }
          refunded += (await refundPot(client, b.target_character, b.kind)).refunded;
          pots++;
          await client.query('COMMIT');
          break;
        } catch (e: DomainValue) { await client.query('ROLLBACK'); console.error('bounty sweep: pot failed', b.target_character, b.kind, e?.code || e); break; }
      }
    }
    return { pots, refunded };
  } finally { client.release(); }
}

// ═══════════════════ THE ASSASSIN'S REPUTATION (M7 Phase 2) ═══════════════════

// ═══════════════════ THE ASSASSIN'S REPUTATION (M7 Phase 2) ═══════════════════
export async function awardHitmanRep(client: PoolClientLike, h: ActionContext, ch: CharacterRecord, victim: CharacterRecord, vicLvl: DomainValue, directed: DomainValue, vendetta = false) {
  const qualifies = vicLvl >= M3.HITMAN_MIN_TARGET_LVL; // a real target, not rookie/alt farming
  let repGain = 0;
  if (qualifies) {
    h.acct.kills = Number(h.acct.kills || 0) + 1;
    ch.season_kills = Number(ch.season_kills || 0) + 1;
    if (!h.acct.agent_flag) {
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

// ═══════════════════ HIT CONTRACTS (§7.7) ═══════════════════
