import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from '../types.ts';
// What a marked man can buy — the safehouse and the bodyguard market.
import { GameError, assertStreetActor, bus, ledger, loadOwned, accrueAndLedger, persistCharacter, persistKitchen, persistAccountFields } from '../game.ts';
import { M3, CONSTANTS, COMMISSION, HONOR, PACING, levelOf, seasonModOf, usd, safehouseSpentToday, safehouseLeftMs, safehouseRefillSeconds, witproActive, inHole } from '../rules.ts';
import { activeDecree } from '../commission.ts';
import { isMadDog } from '../honor.ts';
import { fire, npcHit } from './combat.ts';
import { refundPot } from './contracts.ts';
import { hospitalized, jailed, now, safeHoused } from './shared.ts';

// ═══════════════════ SAFEHOUSE — EARNABLE DEFENSE (M7 Phase 4) ═══════════════════
export async function enterSafehouse(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no safehouse reaches solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No safehouse reaches into lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're already under the Doc's care — recover before going to ground.");
  if (safeHoused(ch)) throw new GameError('safe', "You're already off the grid.");
  if (witproActive(ch)) throw new GameError('witpro', "You're already under marshal protection — no stacking a safehouse.");
  const cost = Math.max(M3.SAFEHOUSE_COST, Math.floor(Math.max(M3.SAFEHOUSE_COST,
    Math.floor((Number(ch.cash) + Number(ch.bank)) * CONSTANTS.SAFEHOUSE_NW_BPS / 10000))
    * (seasonModOf().safehouseMult || 1)));
  if (Number(ch.cash) < cost) throw new GameError('cash', `A safehouse runs ${usd(cost)} for a man of your means (1% of liquid wealth, ${usd(M3.SAFEHOUSE_COST)} minimum) — in pocket cash.`);
  const decree = await activeDecree(client);
  const ms = Math.floor(M3.SAFEHOUSE_MS * (decree?.id === 'open_season' ? COMMISSION.OPEN_SEASON_MULT : 1));
  const cap = M3.SAFEHOUSE_DAILY_CAP_MS;
  if (cap > 0) {
    const used = safehouseSpentToday(ch);
    if (used + ms > cap) {
      const leftMs = safehouseLeftMs(ch);
      const wait = safehouseRefillSeconds(ch, ms);
      throw new GameError('safe_cap', leftMs >= 60000
        ? `You've been off the grid too long — ${Math.floor(leftMs / 60000)} min of safehouse time left today, short of the ${Math.floor(ms / 60000)} min a stay takes. It refills as the day runs: ${Math.ceil(wait / 60)}m until a full stay is open again.`
        : `You've been off the grid too long — the day's shelter is spent. It refills as the day runs: ${Math.ceil(wait / 60)}m until a stay is open again.`,
      { leftMs, stayMs: ms, capMs: cap, refillSeconds: wait });
    }
    ch.safehouse_used = used + ms;
    ch.safehouse_at = new Date();
  }
  ch.cash = Number(ch.cash) - cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'safehouse' });
  ch.safe_until = new Date(Date.now() + ms);
  await h.track(client, ch.account_id, 'safehouse', { cost });
  return { ok: true, safeUntil: ch.safe_until, cost, ...(decree?.id === 'open_season' ? { openSeason: true } : {}) };
}

// ═══════════════════ BODYGUARDS — TWO-PARTY PROTECTION (M7 Phase 4) ═══════════════════

// ═══════════════════ BODYGUARDS — TWO-PARTY PROTECTION (M7 Phase 4) ═══════════════════

export const MAX_BODYGUARD_PRICE = 1_000_000;

export function maxBodyguardPriceOf(ch: CharacterRecord): number {
  const lvl = Math.max(1, levelOf(Number(ch.respect || 0)));
  const enforcerBonus = !ch.is_npc && lvl >= 25 && ch.path === 'gun' ? 150_000 : 0;
  const combatStats = Math.max(0, Number(ch.muscle || 0)) + Math.max(0, Number(ch.speed || 0));
  const statBonus = Math.min(100_000, Math.floor(combatStats * 250));
  return Math.min(MAX_BODYGUARD_PRICE, 50_000 + (lvl - 1) * 10_000 + enforcerBonus + statBonus);
}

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

export async function offerBodyguard(ch: CharacterRecord, price: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no calls to the protection board from solitary.");
  if (price === null || price === undefined || price === '') {
    ch.guard_price = null;
    return { ok: true, offering: false };
  }
  const maxPrice = maxBodyguardPriceOf(ch);
  const p = parseStrictInt(price, 'price', `Protection rates must be a whole dollar figure up to ${usd(maxPrice)}.`);
  if (p <= 0) {
    ch.guard_price = null;
    return { ok: true, offering: false };
  }
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No advertising bodyguard services from lockup.',
      hosp: "You're laid up under the Doc's care — recover before offering protection.",
      safe: 'Surface from the safehouse before offering protection on the board.',
      witpro: 'No advertising bodyguard services under marshal protection.',
    },
  });
  if (p < M3.BODYGUARD_MIN_PRICE) throw new GameError('min', `Nobody stands in front of a bullet for less than ${usd(M3.BODYGUARD_MIN_PRICE)}.`);
  if (p > maxPrice) {
    throw new GameError('price', `At your street standing, protection rates cap at ${usd(maxPrice)} (hard ceiling ${usd(MAX_BODYGUARD_PRICE)}).`);
  }
  ch.guard_price = p;
  return { ok: true, offering: true, price: p, maxPrice };
}

export async function hireBodyguard(ch: CharacterRecord, guard: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no hiring street muscle from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'Cannot hire a street shadow from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before hiring a bodyguard.");
  if (safeHoused(ch)) throw new GameError('safe', "Cannot hire a bodyguard while you're to ground.");
  if (witproActive(ch)) throw new GameError('witpro', 'No private guards under marshal protection.');
  const price = guard.guard_price != null ? Math.floor(Number(guard.guard_price)) : 0;
  if (!(price > 0)) throw new GameError('not_offering', "They're not in the protection business.");
  if (isMadDog(ch)) throw new GameError('mad_dog', 'No guard alive steps in front of a mad dog. Earn some honor first.');
  if (ch.guarded_by && ch.guarded_until && new Date(ch.guarded_until) > new Date()) {
    const curGuard = (await client.query(
      `SELECT id FROM characters
        WHERE id=$1 AND alive
          AND (hosp_until IS NULL OR hosp_until <= now())
          AND (jail_until IS NULL OR jail_until <= now())
          AND (safe_until IS NULL OR safe_until <= now())
          AND (witpro_until IS NULL OR witpro_until <= now())`,
      [ch.guarded_by],
    )).rows[0];
    const curHitsLeft = ch.guard_hits_left != null ? Math.floor(Number(ch.guard_hits_left)) : 1;
    if (curGuard && curHitsLeft > 0) {
      throw new GameError('guarded', 'You already have a shadow. One bullet-catcher at a time.');
    }
  }
  if (jailed(guard) || hospitalized(guard) || safeHoused(guard) || witproActive(guard))
    throw new GameError('unavailable', "They can't watch your back from where they are.");
  const guardCap = maxBodyguardPriceOf(guard as CharacterRecord);
  if (!guard.is_npc && price > guardCap) {
    throw new GameError('price', `That guard's listed rate exceeds the ${usd(guardCap)} ceiling for their standing.`);
  }
  const maxHazard = Math.max(50_000, guardCap);
  let hazardBonus = 0;
  if (opts?.hazardBonus !== undefined && opts?.hazardBonus !== null && opts?.hazardBonus !== '') {
    hazardBonus = parseStrictInt(opts.hazardBonus, 'amount', `Hazard escrow bonus must be a whole dollar figure up to ${usd(maxHazard)}.`);
    if (hazardBonus < 0 || hazardBonus > maxHazard) {
      throw new GameError('amount', `Hazard escrow bonus must run ${usd(0)} to ${usd(maxHazard)}.`);
    }
  }
  if (hazardBonus > 0 && ch.indicted_at) {
    throw new GameError('indicted', 'Cannot park cash in bodyguard hazard escrow while under federal RICO indictment.');
  }
  const priorEsc = (await client.query('SELECT bonus FROM bodyguard_escrow WHERE principal_id=$1 FOR UPDATE', [ch.id])).rows[0];
  const priorBonus = Math.max(0, Math.floor(Number(priorEsc?.bonus || 0)));
  if (Number(ch.cash) + priorBonus < price + hazardBonus) {
    throw new GameError('cash', `Their rate is ${usd(price)}${hazardBonus > 0 ? ` + ${usd(hazardBonus)} hazard escrow` : ''}.`);
  }
  if (priorEsc) {
    await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [ch.id]);
    if (priorBonus > 0) {
      ch.cash = Number(ch.cash) + priorBonus;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: priorBonus, reason: 'bodyguard:escrow:refund' });
    }
  }
  const fee = Math.ceil(price * 0.01), tax = Math.ceil(price * 0.01);
  const net = price - fee - tax;
  ch.cash = Number(ch.cash) - price;
  guard.cash = Number(guard.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'bodyguard:hire', counterparty: guard.id });
  await h.ledger(client, { characterId: guard.id, currency: 'cash', amount: net, reason: 'bodyguard:hire', counterparty: ch.id });
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
  ch.guarded_by = guard.id;
  ch.guarded_until = new Date(Date.now() + M3.BODYGUARD_MS);
  const guardEnforcer = !guard.is_npc && levelOf(Number(guard.respect || 0)) >= 25 && guard.path === 'gun';
  const guardHitsLeft = guardEnforcer ? 2 : 1;
  ch.guard_hits_left = guardHitsLeft;
  await client.query('UPDATE characters SET guard_hits_left=$2 WHERE id=$1', [ch.id, guardHitsLeft]);
  if (hazardBonus > 0) {
    ch.cash = Number(ch.cash) - hazardBonus;
    await client.query(
      'INSERT INTO bodyguard_escrow (principal_id, guard_id, bonus, expires_at) VALUES ($1,$2,$3,$4)',
      [ch.id, guard.id, hazardBonus, ch.guarded_until],
    );
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -hazardBonus, reason: 'bodyguard:escrow:post', counterparty: guard.id });
  }
  await h.notify(client, guard.id, 'bodyguard_hired', { by: ch.name, price, ...(hazardBonus > 0 ? { hazardBonus } : {}), hours: M3.BODYGUARD_MS / 3600000 });
  await h.track(client, ch.account_id, 'bodyguard_hire', { guard: guard.id, price });
  return {
    ok: true,
    guard: guard.id,
    price,
    ...(hazardBonus > 0 ? { hazardBonus } : {}),
    until: ch.guarded_until,
    guardSeconds: Math.ceil((ch.guarded_until.getTime() - Date.now()) / 1000),
  };
}

export async function dismissBodyguard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no calls out from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'Cannot dismiss a street bodyguard from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before dismissing your bodyguard.");
  if (safeHoused(ch)) throw new GameError('safe', "Cannot dismiss a bodyguard while you're to ground.");
  if (witproActive(ch)) throw new GameError('witpro', 'Cannot dismiss a bodyguard under marshal protection.');
  if (!ch.guarded_by || !ch.guarded_until || new Date(ch.guarded_until) <= new Date()) {
    throw new GameError('no_guard', 'You have no active bodyguard to dismiss.');
  }
  const prevGuardId = String(ch.guarded_by);
  const priorEsc = (await client.query('SELECT bonus FROM bodyguard_escrow WHERE principal_id=$1 FOR UPDATE', [ch.id])).rows[0] as { bonus?: number | string } | undefined;
  const priorBonus = Math.max(0, Math.floor(Number(priorEsc?.bonus || 0)));
  if (priorEsc) {
    await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [ch.id]);
    if (priorBonus > 0) {
      ch.cash = Number(ch.cash) + priorBonus;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: priorBonus, reason: 'bodyguard:escrow:refund' });
    }
  }
  ch.guarded_by = null;
  ch.guarded_until = null;
  ch.guard_hits_left = 0;
  await client.query('UPDATE characters SET guarded_by=NULL, guarded_until=NULL, guard_hits_left=0 WHERE id=$1', [ch.id]);
  const prevAlive = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [prevGuardId])).rows[0];
  if (prevAlive) {
    await client.query('SAVEPOINT bg_dismiss_notify');
    try {
      await h.notify(client, prevGuardId, 'bodyguard_dismissed', { by: ch.name });
      await client.query('RELEASE SAVEPOINT bg_dismiss_notify');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT bg_dismiss_notify').catch(() => {});
      await client.query('RELEASE SAVEPOINT bg_dismiss_notify').catch(() => {});
    }
  }
  await h.track(client, ch.account_id, 'bodyguard_dismiss', { guard: prevGuardId, escrowRefunded: priorBonus });
  return {
    ok: true,
    op: 'bodyguard_dismiss',
    releasedGuard: prevGuardId,
    escrowRefunded: priorBonus,
  };
}

export async function bodyguardBoard(pool: Queryable, viewerId: DomainValue = null) {
  const rows = (await pool.query(
    `SELECT id, name, respect, path, is_npc, guard_price, health
       FROM characters
      WHERE alive AND guard_price IS NOT NULL AND guard_price > 0
        AND (hosp_until IS NULL OR hosp_until <= now())
        AND (jail_until IS NULL OR jail_until <= now())
        AND (safe_until IS NULL OR safe_until <= now())
        AND (witpro_until IS NULL OR witpro_until <= now())
      ORDER BY guard_price ASC, respect DESC, id ASC
      LIMIT 40`,
  )).rows;
  return {
    windowHours: M3.BODYGUARD_MS / 3600000,
    minPrice: M3.BODYGUARD_MIN_PRICE,
    guards: rows.map((r: DomainRow) => {
      const lvl = levelOf(Number(r.respect || 0));
      const enforcer = !r.is_npc && lvl >= 25 && r.path === 'gun';
      const remainingHits = enforcer ? (Number(r.health || 0) > 55 ? 2 : 1) : 1;
      return {
        id: r.id,
        name: r.name,
        level: lvl,
        path: r.path || null,
        isNpc: !!r.is_npc,
        price: Math.floor(Number(r.guard_price)),
        hitsAbsorbed: remainingHits,
        counterDamage: enforcer ? 20 : 0,
        mine: viewerId ? r.id === viewerId : false,
      };
    }),
  };
}

export async function preLockBodyguardForCombat(
  client: PoolClientLike,
  victimId: string,
  extraCharIds: readonly string[] = [],
  extraAcctIds: readonly string[] = [],
): Promise<{ charIds: Set<string>; acctIds: Set<string> }> {
  const vRow = (await client.query(
    'SELECT id, account_id, guarded_by, guarded_until FROM characters WHERE id=$1 AND alive',
    [victimId],
  )).rows[0];
  const guardId = (vRow?.guarded_by && vRow.guarded_until && new Date(vRow.guarded_until) > new Date())
    ? String(vRow.guarded_by)
    : null;
  const charIds = [...new Set([
    String(victimId),
    ...(guardId ? [guardId] : []),
    ...extraCharIds.filter(Boolean).map(String),
  ])].sort();
  const extraCharSet = new Set(extraCharIds.filter(Boolean).map(String));
  const acctIds = new Set<string>(extraAcctIds.filter(Boolean).map(String));
  for (const cid of charIds) {
    const row = (await client.query('SELECT account_id FROM characters WHERE id=$1 FOR UPDATE', [cid])).rows[0];
    if (row?.account_id && (cid === String(victimId) || cid === guardId || extraCharSet.has(cid))) {
      acctIds.add(String(row.account_id));
    }
  }
  const sortedAccts = [...acctIds].sort();
  for (const aid of sortedAccts) {
    await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
  }
  return { charIds: new Set(charIds), acctIds: new Set(sortedAccts) };
}

export async function bodyguardAbsorbs(client: PoolClientLike, h: DomainValue, attacker: CharacterRecord, victim: CharacterRecord, opts: DomainValue = {}) {
  if (!victim.guarded_by || !victim.guarded_until || new Date(victim.guarded_until) <= new Date()) return null;
  if (victim.guarded_by === attacker.id) return null; // the betrayal
  const prelockedChars: ReadonlySet<string> | null = opts?.prelockedCharIds || null;
  const prelockedAccts: ReadonlySet<string> | null = opts?.prelockedAcctIds || null;
  if (prelockedChars && !prelockedChars.has(String(victim.guarded_by))) {
    throw new GameError('contention', 'Bodyguard changed — retry.');
  }
  const gRow = (await client.query(
    `SELECT *
       FROM characters
      WHERE id=$1 AND alive
        AND (hosp_until IS NULL OR hosp_until <= now())
        AND (jail_until IS NULL OR jail_until <= now())
        AND (safe_until IS NULL OR safe_until <= now())
        AND (witpro_until IS NULL OR witpro_until <= now())
      ${prelockedChars ? '' : 'FOR UPDATE'}`,
    [victim.guarded_by],
  )).rows[0];
  if (!gRow) return null; // guard gone/jailed/safehoused/witpro/or already took a bullet this instant
  if (prelockedAccts && gRow.account_id && !prelockedAccts.has(String(gRow.account_id))) {
    throw new GameError('contention', 'Bodyguard account changed — retry.');
  }
  // R4-H4-001: Settle guard's pre-hit passive accrual & advance last_accrued_at before writing injury/hosp_until,
  // so stale idle time cannot instant-heal HP back to 100 or let Private Chapel wipe the new 15m hosp_until.
  const gAcct = gRow.account_id
    ? (await client.query(
        `SELECT * FROM account_persistent WHERE account_id=$1${prelockedAccts ? '' : ' FOR UPDATE'}`,
        [gRow.account_id],
      )).rows[0] || null
    : null;
  let gOwned: DomainValue = null;
  if (gAcct) {
    gOwned = await loadOwned(client, gRow);
    await accrueAndLedger(client, gRow, gAcct, gOwned);
  }
  const enforcer = !gRow.is_npc && gRow.path === 'gun' && levelOf(Number(gRow.respect || 0)) >= 25;
  const curHitsLeft = victim.guard_hits_left != null
    ? Math.max(0, Math.floor(Number(victim.guard_hits_left)))
    : (enforcer ? 2 : 1);
  if (curHitsLeft <= 0) {
    victim.guarded_by = null;
    victim.guarded_until = null;
    victim.guard_hits_left = 0;
    await client.query(
      'UPDATE characters SET guarded_by=NULL, guarded_until=NULL, guard_hits_left=0 WHERE id=$1',
      [victim.id],
    );
    return null;
  }
  const nextHitsLeft = curHitsLeft - 1;
  const stillStanding = enforcer && nextHitsLeft > 0 && Number(gRow.health || 0) > 55;
  const nextHealth = stillStanding ? 45 : 10;
  const nextHosp = stillStanding ? null : new Date(Date.now() + M3.BODYGUARD_HOSP_MS);
  gRow.health = nextHealth;
  if (nextHosp) gRow.hosp_until = nextHosp;
  gRow.last_accrued_at = new Date();
  if (gAcct && gOwned) {
    await persistCharacter(client, gRow);
    await persistKitchen(client, gRow, gOwned);
    await persistAccountFields(client, gRow.account_id, gAcct, ['omr', 'unbonding', 'unbond_at']);
  }
  const g = (await client.query(
    `UPDATE characters
        SET health = $2,
            hosp_until = COALESCE($3, hosp_until),
            honor = LEAST($4, honor + $5),
            last_accrued_at = now()
      WHERE id=$1 AND alive
     RETURNING id, account_id, name, is_npc, respect, path, hosp_until, honor`,
    [gRow.id, nextHealth, nextHosp, HONOR.MAX, HONOR.BODYGUARD_SAVE],
  )).rows[0];
  if (!g) return null;
  if (g.account_id) {
    await client.query(
      'UPDATE account_persistent SET honor_peak = GREATEST(honor_peak, $2) WHERE account_id=$1',
      [g.account_id, Number(g.honor)],
    );
  }
  victim.guard_hits_left = stillStanding ? nextHitsLeft : 0;
  await client.query('UPDATE characters SET guard_hits_left=$2 WHERE id=$1', [victim.id, victim.guard_hits_left]);
  if (!stillStanding) {
    victim.guarded_by = null;
    victim.guarded_until = null;
  }
  let counterDamage = 0;
  if (enforcer && !opts?.remote && attacker?.id && attacker.health != null) {
    counterDamage = 20;
    attacker.health = Math.max(1, Number(attacker.health) - counterDamage);
  }
  let hazardPaid = 0;
  const esc = (await client.query(
    'SELECT bonus FROM bodyguard_escrow WHERE principal_id=$1 AND guard_id=$2 FOR UPDATE',
    [victim.id, g.id],
  )).rows[0];
  if (esc) {
    await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [victim.id]);
    const bonus = Math.max(0, Math.floor(Number(esc.bonus || 0)));
    if (bonus > 0) {
      const take = Math.ceil(bonus * 0.02);
      const net = bonus - take;
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [g.id, net]);
      await h.ledger(client, { characterId: g.id, currency: 'cash', amount: net, reason: 'bodyguard:escrow:pay', counterparty: victim.id });
      if (take > 0) {
        await h.ledger(client, { characterId: null, currency: 'cash', amount: -take, reason: 'bodyguard:escrow:take', counterparty: victim.id });
        await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [take]);
      }
      hazardPaid = net;
    }
  }
  await h.notify(client, g.id, 'took_bullet', { for: victim.name, ...(hazardPaid > 0 ? { hazardPaid } : {}) });
  await h.notify(client, victim.id, 'guard_saved_you', { guard: g.name, ...(hazardPaid > 0 ? { hazardPaid } : {}) });
  await h.track(client, victim.account_id, 'bodyguard_absorb', { guard: g.id });
  bus.emit('streets', { type: 'bodyguard', guard: g.name, saved: victim.name });
  return { name: g.name, stillStanding, counterDamage, ...(hazardPaid > 0 ? { hazardPaid } : {}) };
}

export async function sweepExpiredBodyguardEscrow(pool: DbPool) {
  const due = (await pool.query('SELECT principal_id FROM bodyguard_escrow WHERE expires_at <= now()')).rows;
  let swept = 0;
  let refunded = 0;
  for (const r of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const p = (await client.query('SELECT id, alive FROM characters WHERE id=$1 FOR UPDATE', [r.principal_id])).rows[0];
      const esc = (await client.query(
        'SELECT bonus FROM bodyguard_escrow WHERE principal_id=$1 AND expires_at <= now() FOR UPDATE',
        [r.principal_id],
      )).rows[0];
      if (!esc) {
        await client.query('COMMIT');
        continue;
      }
      await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [r.principal_id]);
      const bonus = Math.max(0, Math.floor(Number(esc.bonus || 0)));
      if (bonus > 0) {
        if (p?.alive) {
          await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [p.id, bonus]);
          await ledger(client, { characterId: p.id, currency: 'cash', amount: bonus, reason: 'bodyguard:escrow:refund' });
          refunded += bonus;
        } else {
          await ledger(client, { characterId: null, currency: 'cash', amount: -bonus, reason: 'bodyguard:escrow:death', counterparty: r.principal_id });
        }
      }
      swept++;
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[sweepExpiredBodyguardEscrow]', r.principal_id, e?.code || e?.message || e);
    } finally {
      client.release();
    }
  }
  return { swept, refunded };
}
