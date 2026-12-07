import type { DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE ROSTER — the family's made men as a scarce, assignable resource (the strategy package's
import { M3, ROSTER_POSTS, rosterPostOf, rosterPower, rosterMult, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';

// The power of the man holding one post for one family, or 0 if the post is empty OR its holder is
// dead / jailed / hospitalized / bunkered in safehouse or witpro.
export async function postPower(client: Queryable, gangId: DomainValue, postId: DomainValue) {
  const post = rosterPostOf(postId);
  if (!gangId || !post) return 0;
  const r = (await client.query(
    `SELECT c.muscle, c.cunning, c.speed FROM gang_members m JOIN characters c ON c.id = m.character_id
     WHERE m.gang_id = $1 AND m.post = $2 AND c.alive
       AND (c.jail_until IS NULL OR c.jail_until <= now())
       AND (c.hosp_until IS NULL OR c.hosp_until <= now())
       AND (c.safe_until IS NULL OR c.safe_until <= now())
       AND (c.witpro_until IS NULL OR c.witpro_until <= now())`, [gangId, postId])).rows[0];
  return r ? rosterPower(r[post.stat]) : 0;
}

export async function rosterBoard(client: PoolClientLike, gangId: DomainValue) {
  if (!gangId) return [];
  const rows = (await client.query(
    `SELECT m.character_id, m.post, m.post_at, c.name, c.alive, c.jail_until, c.hosp_until, c.safe_until, c.witpro_until, c.muscle, c.cunning, c.speed
     FROM gang_members m JOIN characters c ON c.id = m.character_id
     WHERE m.gang_id = $1 AND m.post IS NOT NULL`, [gangId])).rows;
  const now = Date.now();
  const held = new Map<DomainValue, DomainValue>();
  for (const r of rows) {
    const inCell = jailed(r, now);
    const hurt = hospitalized(r, now);
    const bunkered = safeHoused(r, now);
    const marshals = witproActive(r, now);
    const away = !r.alive ? 'gone' : inCell ? 'in lockup' : hurt ? 'in the hospital' : bunkered ? 'in a safehouse' : marshals ? 'in witness protection' : null;
    held.set(r.post, { characterId: r.character_id, name: r.name, away,
      power: away ? 0 : rosterPower(r[rosterPostOf(r.post)?.stat]),
      sinceSeconds: r.post_at ? Math.max(0, Math.round((now - new Date(r.post_at).getTime()) / 1000)) : null });
  }
  return ROSTER_POSTS.map((p: DomainValue) => ({ id: p.id, name: p.name, stat: p.stat, what: p.what,
    holder: held.get(p.id) || null, power: held.get(p.id)?.power || 0 }));
}

export async function rosterEffects(client: PoolClientLike, gangId: DomainValue) {
  const powers: DomainValue[] = [];
  for (const p of ROSTER_POSTS) powers.push(await postPower(client, gangId, p.id));
  const [enforcer, capo, streetboss, quartermaster, bagman] = powers;
  return {
    enforcer: { power: enforcer, turfPremium: enforcer * M3.ROSTER_ENFORCER_GARRISON },
    capo: { power: capo, scrutinyMult: rosterMult(capo, M3.ROSTER_CAPO_SCRUTINY_PER) },
    streetboss: { power: streetboss, warMult: rosterMult(streetboss, M3.ROSTER_STREETBOSS_WAR_PER) },
    quartermaster: { power: quartermaster, guardDef: quartermaster * M3.ROSTER_QM_GUARD_DEF },
    bagman: { power: bagman, upkeepMult: rosterMult(bagman, M3.ROSTER_BAGMAN_UPKEEP_PER) },
  };
}
