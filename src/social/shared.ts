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
export const canFieldCommand = (h: ActionContext) => canCommand(h) || h.owned.gangRole === 'capo';

// ═══════════════════ WARS (§5.5) ═══════════════════
export const warActive = (g: DomainValue) => g && g.war_with && new Date(g.war_until) > new Date();

export const warPairId = (a: DomainValue, b: DomainValue) => [String(a || ''), String(b || '')].sort().join(':');

// Wave 7 — Infrastructure War Operations: racket raids (+2), front arson (+2),
// wartime front takeovers (+4), stronghold sieges (+5), and district seizures (+8)
// contribute points to an active war between the two families. `family_war_ops`
// always locks last and stores absolute JS integers.
export async function recordInfrastructureWarPoints(client: PoolClientLike, attackerGangId: DomainValue, defenderGangId: DomainValue, pts: DomainValue) {
  const add = Math.floor(Number(pts) || 0);
  if (!attackerGangId || !defenderGangId || attackerGangId === defenderGangId || add <= 0) return 0;
  const g = (await client.query('SELECT war_with, war_until FROM gangs WHERE id=$1', [attackerGangId])).rows[0];
  if (!warActive(g) || g.war_with !== defenderGangId) return 0;
  const [id1, id2] = [String(attackerGangId), String(defenderGangId)].sort();
  const wid = `${id1}:${id2}`;
  await client.query(
    `INSERT INTO family_war_ops (war_id, mode, pts_a, pts_b, updated_at)
     VALUES ($1, 'skirmish', 0, 0, now())
     ON CONFLICT (war_id) DO NOTHING`,
    [wid],
  );
  const row = (await client.query('SELECT * FROM family_war_ops WHERE war_id=$1 FOR UPDATE', [wid])).rows[0];
  if (!row) return 0;
  if (String(attackerGangId) === id1) {
    const nextA = Math.floor(Number(row.pts_a || 0)) + add;
    await client.query('UPDATE family_war_ops SET pts_a=$2, updated_at=now() WHERE war_id=$1', [wid, nextA]);
    return nextA;
  }
  const nextB = Math.floor(Number(row.pts_b || 0)) + add;
  await client.query('UPDATE family_war_ops SET pts_b=$2, updated_at=now() WHERE war_id=$1', [wid, nextB]);
  return nextB;
}
