// Shared predicates and the house take — the leaf of the social package.
//
// Everything else in src/social/ imports from here and nothing here imports back, so this is
// the bottom of the layering. These are the one-line predicates the PvP gates are written in
// (jailed / hospitalized / safeHoused / isWanted), the rank check every family command runs, and
// takeHouse, which is the only place the street-tax pool is credited from this package.
//
// Split out of the 2,003-line src/social.js; every function below is byte-identical to what was
// there. Import from '../social.js' — it re-exports this package's public surface unchanged.
import crypto from 'node:crypto';
import { LOAN } from '../rules.js';

export const uid = () => crypto.randomUUID();

export const now = () => new Date();

// jailed / safeHoused / hospitalized MOVED to rules.tail.js — the universal leaf, beside their five
// siblings (penSafe, inHole, witproActive, crewCold, isMade). They were defined here, which reads
// wrong from outside the social package, so sixteen modules hand-rolled the date comparison instead
// of importing across; the gate matrix named every copy. Re-exported so this package's ~100 call
// sites are untouched — `import { jailed } from './shared.js'` still resolves.
export { jailed, safeHoused, hospitalized } from '../rules.js';

export const isWanted = (ch) => ch && ch.wanted_until && new Date(ch.wanted_until) > new Date(); // LOAN step 4: a WANTED defaulter forfeits omertà (the rat precedent)

export const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;


export async function takeHouse(client, tax) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}

// ═══════════════════ GANGS (§5.5) ═══════════════════

export const canCommand = (h) => h.owned.gangRole === 'boss' || h.owned.gangRole === 'underboss';
export const canFieldCommand = (h) => canCommand(h) || h.owned.gangRole === 'capo';


// ═══════════════════ WARS (§5.5) ═══════════════════
export const warActive = (g) => g && g.war_with && new Date(g.war_until) > new Date();

export const warPairId = (a, b) => [String(a || ''), String(b || '')].sort().join(':');

// Wave 7 — Infrastructure War Operations: racket raids (+2), front arson (+2),
// wartime front takeovers (+4), stronghold sieges (+5), and district seizures (+8)
// contribute points to an active war between the two families. `family_war_ops`
// always locks last and stores absolute JS integers (pg-mem INTEGER discipline).
export async function recordInfrastructureWarPoints(client, attackerGangId, defenderGangId, pts) {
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

// Lazy war resolution: first touch after war_until settles it — winner takes 20%
// of the loser's treasury and a standing bump (wars_won). Locks both gang rows in
// stable id order (same discipline as character locks, §10.1).
