import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from '../types.ts';
// Shared predicates and the house take — the leaf of the social package.
import crypto from 'node:crypto';
import { LOAN } from '../rules.ts';

export const uid = () => crypto.randomUUID();

export const now = () => new Date();

export { jailed, safeHoused, hospitalized } from '../rules.ts';

export const isWanted = (ch: DomainValue) => ch && ch.wanted_until && new Date(ch.wanted_until) > new Date(); // LOAN step 4: a WANTED defaulter forfeits omertà (the rat precedent)

export const rand = (a: DomainValue, b: DomainValue) => Math.floor(Math.random() * (b - a + 1)) + a;

export async function takeHouse(client: PoolClientLike, tax: DomainValue) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}

// ═══════════════════ GANGS (§5.5) ═══════════════════

export const canCommand = (h: ActionContext) => h.owned.gangRole === 'boss' || h.owned.gangRole === 'underboss';

// ═══════════════════ WARS (§5.5) ═══════════════════
export const warActive = (g: DomainValue) => g && g.war_with && new Date(g.war_until) > new Date();

