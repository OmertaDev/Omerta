import type { ActionContext, CharacterRecord, DomainRow, DomainValue, PoolClientLike, Queryable } from '../types.ts';
// What a marked man can buy — the safehouse and the bodyguard market.
import { GameError, bus, ledger } from '../game.ts';
import { M3, CONSTANTS, COMMISSION, HONOR, PACING, levelOf, seasonModOf, usd, safehouseSpentToday, safehouseLeftMs, safehouseRefillSeconds } from '../rules.ts';
import { activeDecree } from '../commission.ts';
import { isMadDog } from '../honor.ts';
import { fire, npcHit } from './combat.ts';
import { refundPot } from './contracts.ts';
import { hospitalized, jailed, now, safeHoused } from './shared.ts';

// ═══════════════════ SAFEHOUSE — EARNABLE DEFENSE (M7 Phase 4) ═══════════════════
export async function enterSafehouse(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No safehouse reaches into lockup.');
  if (safeHoused(ch)) throw new GameError('safe', "You're already off the grid.");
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

export async function offerBodyguard(ch: CharacterRecord, price: DomainValue, client: PoolClientLike, h: ActionContext) {
  const p = Math.floor(Number(price) || 0);
  if (p <= 0) { ch.guard_price = null; return { ok: true, offering: false }; }
  if (!Number.isFinite(p)) throw new GameError('price', 'Name a real number.'); // Infinity/NaN → NUMERIC write 500
  if (p < M3.BODYGUARD_MIN_PRICE) throw new GameError('min', `Nobody stands in front of a bullet for less than ${usd(M3.BODYGUARD_MIN_PRICE)}.`);
  ch.guard_price = p;
  return { ok: true, offering: true, price: p };
}

export async function hireBodyguard(ch: CharacterRecord, guard: DomainValue, client: PoolClientLike, h: ActionContext) {
  const price = guard.guard_price != null ? Math.floor(Number(guard.guard_price)) : 0;
  if (!(price > 0)) throw new GameError('not_offering', "They're not in the protection business.");
  if (isMadDog(ch)) throw new GameError('mad_dog', 'No guard alive steps in front of a mad dog. Earn some honor first.');
  if (ch.guarded_by && ch.guarded_until && new Date(ch.guarded_until) > new Date())
    throw new GameError('guarded', 'You already have a shadow. One bullet-catcher at a time.');
  if (jailed(guard) || hospitalized(guard)) throw new GameError('unavailable', "They can't watch your back from where they are.");
  if (Number(ch.cash) < price) throw new GameError('cash', `Their rate is ${usd(price)}.`);
  const fee = Math.ceil(price * 0.01), tax = Math.ceil(price * 0.01);
  const net = price - fee - tax;
  ch.cash = Number(ch.cash) - price;
  guard.cash = Number(guard.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'bodyguard:hire', counterparty: guard.id });
  await h.ledger(client, { characterId: guard.id, currency: 'cash', amount: net, reason: 'bodyguard:hire', counterparty: ch.id });
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
  ch.guarded_by = guard.id;
  ch.guarded_until = new Date(Date.now() + M3.BODYGUARD_MS);
  await h.notify(client, guard.id, 'bodyguard_hired', { by: ch.name, price, hours: M3.BODYGUARD_MS / 3600000 });
  await h.track(client, ch.account_id, 'bodyguard_hire', { guard: guard.id, price });
  return { ok: true, guard: guard.id, price, until: ch.guarded_until, guardSeconds: Math.ceil((ch.guarded_until.getTime() - Date.now()) / 1000) };
}

export async function bodyguardBoard(pool: Queryable, viewerId: DomainValue = null) {
  const rows = (await pool.query(
    `SELECT id, name, respect, path, is_npc, guard_price, health
       FROM characters
      WHERE alive AND guard_price IS NOT NULL AND guard_price > 0
        AND (hosp_until IS NULL OR hosp_until <= now())
        AND (jail_until IS NULL OR jail_until <= now())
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

export async function bodyguardAbsorbs(client: PoolClientLike, h: DomainValue, attacker: CharacterRecord, victim: CharacterRecord) {
  if (!victim.guarded_by || !victim.guarded_until || new Date(victim.guarded_until) <= new Date()) return null;
  if (victim.guarded_by === attacker.id) return null; // the betrayal
  const enforcerRespectFloor = (25 - 1) ** 2 * PACING.LEVEL_DIVISOR;
  const g = (await client.query(
    `UPDATE characters
        SET health = CASE WHEN NOT is_npc AND path = 'gun' AND respect >= $5 AND health > 55 THEN 45 ELSE 10 END,
            hosp_until = CASE WHEN NOT is_npc AND path = 'gun' AND respect >= $5 AND health > 55 THEN hosp_until ELSE $2 END,
            honor = LEAST($3, honor + $4)
      WHERE id=$1 AND alive
        AND (hosp_until IS NULL OR hosp_until <= now()) AND (jail_until IS NULL OR jail_until <= now())
     RETURNING id, name, is_npc, respect, path, hosp_until`,
    [victim.guarded_by, new Date(Date.now() + M3.BODYGUARD_HOSP_MS), HONOR.MAX, HONOR.BODYGUARD_SAVE, enforcerRespectFloor])).rows[0];
  if (!g) return null; // guard gone/jailed/or already took a bullet this instant — nobody between you and it
  const enforcer = !g.is_npc && g.path === 'gun' && levelOf(Number(g.respect || 0)) >= 25;
  const stillStanding = !g.hosp_until || new Date(g.hosp_until) <= new Date();
  if (!stillStanding) {
    victim.guarded_by = null;
    victim.guarded_until = null;
  }
  let counterDamage = 0;
  if (enforcer && attacker?.id && attacker.health != null) {
    counterDamage = 20;
    attacker.health = Math.max(1, Number(attacker.health) - counterDamage);
  }
  await h.notify(client, g.id, 'took_bullet', { for: victim.name });
  await h.notify(client, victim.id, 'guard_saved_you', { guard: g.name });
  await h.track(client, victim.account_id, 'bodyguard_absorb', { guard: g.id });
  bus.emit('streets', { type: 'bodyguard', guard: g.name, saved: victim.name });
  return { name: g.name, stillStanding, counterDamage };
}
