import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from '../types.ts';
// Shared predicates and the house take — the leaf of the social package.
import crypto from 'node:crypto';
import { GameError } from '../game.ts';
import { LOAN, M3, levelOf } from '../rules.ts';

export const uid = () => crypto.randomUUID();

export const now = () => new Date();

export { jailed, safeHoused, hospitalized } from '../rules.ts';

export const isWanted = (ch: DomainValue) => ch && ch.wanted_until && new Date(ch.wanted_until) > new Date(); // LOAN step 4: a WANTED defaulter forfeits omertà (the rat precedent)

export const sleepWindowActive = (ch: DomainValue, acct?: DomainValue) =>
  Boolean(
    ch
    && ch.sleep_until
    && new Date(ch.sleep_until).getTime() > Date.now()
    && !isWanted(ch)
    && !acct?.rat,
  );

export const rookieShielded = (victim: DomainValue, victimAcct?: DomainValue) =>
  Boolean(
    victim
    && !victim.is_npc
    && !victimAcct?.npc_flag
    && levelOf(Number(victim.respect || 0)) < M3.ROOKIE_SHIELD_LVL
    && !isWanted(victim)
    && !victimAcct?.rat,
  );

export async function isBleedingOut(q: Queryable, charId: DomainValue): Promise<boolean> {
  if (!charId) return false;
  const r = (await q.query(
    `SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1`,
    [charId],
  )).rows[0];
  return Boolean(r);
}

export const rand = (a: DomainValue, b: DomainValue) => Math.floor(Math.random() * (b - a + 1)) + a;

export async function takeHouse(client: PoolClientLike, tax: DomainValue) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}

// ═══════════════════ GANGS (§5.5) ═══════════════════

export const canCommand = (h: ActionContext) => h.owned.gangRole === 'boss' || h.owned.gangRole === 'underboss';
export const canFieldCommand = (h: ActionContext) => canCommand(h) || h.owned.gangRole === 'capo';

export async function assertNoPendingTruceOffer(client: PoolClientLike, gangId: unknown) {
  if (!gangId) return;
  const row = (await client.query(
    'SELECT truce_bps FROM family_war_ops WHERE truce_by=$1 AND truce_bps > 0 LIMIT 1',
    [gangId],
  )).rows[0];
  if (row) {
    throw new GameError('truce_pending', 'Withdraw or settle your pending war truce reparations offer before spending treasury cash.');
  }
}

// ═══════════════════ WARS (§5.5) ═══════════════════
export const warActive = (g: DomainValue) => g && g.war_with && new Date(g.war_until) > new Date();

export async function gangsAtWar(q: Queryable, gangA: DomainValue, gangB: DomainValue): Promise<boolean> {
  if (!gangA || !gangB || String(gangA) === String(gangB)) return false;
  const g = (await q.query('SELECT war_with, war_until FROM gangs WHERE id=$1', [gangA])).rows[0];
  return Boolean(warActive(g) && String(g.war_with) === String(gangB));
}

export const warPairId = (a: DomainValue, b: DomainValue) => [String(a || ''), String(b || '')].sort().join(':');

export async function recordWarContribution(
  client: PoolClientLike,
  gangId: DomainValue,
  enemyGangId: DomainValue,
  characterId: DomainValue,
  pts: DomainValue,
) {
  const add = Math.floor(Number(pts) || 0);
  if (!gangId || !enemyGangId || gangId === enemyGangId || !characterId || add <= 0) return;
  const wid = warPairId(gangId, enemyGangId);
  await client.query(
    `INSERT INTO family_war_contributions (war_id, gang_id, character_id, points, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (war_id, gang_id, character_id)
     DO UPDATE SET points = family_war_contributions.points + EXCLUDED.points, updated_at = now()`,
    [wid, String(gangId), String(characterId), add],
  );
}

// Wave 7 — Infrastructure War Operations: racket raids (+2), front arson (+2),
// wartime front takeovers (+4), stronghold sieges (+5), and district seizures (+8)
// contribute points to an active war between the two families. `family_war_ops`
// always locks last and stores absolute JS integers.
export async function recordInfrastructureWarPoints(
  client: PoolClientLike,
  attackerGangId: DomainValue,
  defenderGangId: DomainValue,
  pts: DomainValue,
  actorCharId?: DomainValue,
) {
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
  if (actorCharId) {
    await recordWarContribution(client, attackerGangId, defenderGangId, actorCharId, add);
  }
  if (String(attackerGangId) === id1) {
    const nextA = Math.floor(Number(row.pts_a || 0)) + add;
    await client.query('UPDATE family_war_ops SET pts_a=$2, updated_at=now() WHERE war_id=$1', [wid, nextA]);
    return nextA;
  }
  const nextB = Math.floor(Number(row.pts_b || 0)) + add;
  await client.query('UPDATE family_war_ops SET pts_b=$2, updated_at=now() WHERE war_id=$1', [wid, nextB]);
  return nextB;
}
