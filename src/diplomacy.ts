import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// ═══ FIVE PILLARS #2 — DIPLOMACY & COALITIONS (the EU4 layer) ═══
import crypto from 'node:crypto';
import { GameError, bus, notify } from './game.ts';
import { DIPLOMACY, HONOR, DISTRICTS, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';
import { bumpHonor, isMadDog } from './honor.ts';
import { commissionStandingOf } from './commission.ts';

const canCommand = (h: ActionContext) => h.owned.gangRole === 'boss' || h.owned.gangRole === 'underboss';

function assertDiplomacyActor(ch: CharacterRecord, verb: string) {
  if (jailed(ch)) throw new GameError('jailed', `Cannot ${verb} from lockup.`);
  if (hospitalized(ch)) throw new GameError('hosp', `Recover from the hospital before you ${verb}.`);
  if (safeHoused(ch)) throw new GameError('safe', `Surface from the safehouse before you ${verb}.`);
  if (witproActive(ch)) throw new GameError('witpro', `Cannot ${verb} under witness protection.`);
}

async function liveGangRole(client: PoolClientLike, gangId: DomainValue, characterId: DomainValue): Promise<string | null> {
  if (!gangId) return null;
  return (await client.query(
    'SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2',
    [gangId, characterId],
  )).rows[0]?.role || null;
}
const isCommandRole = (role: string | null) => role === 'boss' || role === 'underboss';

async function activeNpcWarBetween(client: PoolClientLike, gangA: DomainValue, gangB: DomainValue): Promise<boolean> {
  const row = (await client.query(
    `SELECT 1 FROM npc_wars
      WHERE ((attacker_gang=$1 AND npc_gang=$2) OR (attacker_gang=$2 AND npc_gang=$1))
        AND NOT resolved AND ends_at > now()
      LIMIT 1`,
    [gangA, gangB],
  )).rows[0];
  return Boolean(row);
}
const pair = (a: DomainValue, b: DomainValue) => [a, b].sort();
const active = (r: DomainValue) => Boolean(r && r.accepted && r.until && new Date(r.until) > new Date());

export const ALLIANCE_MAX_PER_FAMILY = 2;
export const ALLIANCE_MS = DIPLOMACY.PACT_MS; // 7-day term
export const ALLIANCE_DEFENSE_BONUS = 0.10; // +10% joint defense when defending allied district

export interface ActiveAllyView {
  gangId: string;
  name: string;
  tag: string;
  until: string | null;
}

// ── reads (unlocked — safe as quotes, the modifier convention) ──
export async function relationBetween(client: Queryable, a: DomainValue, b: DomainValue) {
  if (!a || !b) return null;
  const [ga, gb] = pair(a, b);
  return (await client.query('SELECT * FROM gang_relations WHERE gang_a=$1 AND gang_b=$2', [ga, gb])).rows[0] || null;
}
export const pactActive = async (client: Queryable, a: DomainValue, b: DomainValue) => {
  const r = await relationBetween(client, a, b);
  return Boolean(r && active(r) && (r.kind === 'pact' || r.kind === 'alliance'));
};
export const allianceActive = async (db: Queryable, gangA: unknown, gangB: unknown): Promise<boolean> => {
  const r = await relationBetween(db, gangA, gangB);
  return Boolean(r && active(r) && r.kind === 'alliance');
};
export async function alliesOf(db: Queryable, gangId: unknown): Promise<ActiveAllyView[]> {
  if (!gangId) return [];
  const gid = String(gangId);
  const rels = (await db.query(
    `SELECT gang_a, gang_b, until
       FROM gang_relations
      WHERE kind='alliance' AND accepted AND until > now()
        AND (gang_a=$1 OR gang_b=$1)`,
    [gid],
  )).rows;
  if (!rels.length) return [];
  const untilById = new Map<string, string | null>();
  const allyIds: string[] = [];
  for (const r of rels) {
    const other = String(r.gang_a) === gid ? String(r.gang_b) : String(r.gang_a);
    if (!untilById.has(other)) {
      allyIds.push(other);
      untilById.set(other, r.until ? new Date(String(r.until)).toISOString() : null);
    }
  }
  const placeholders = allyIds.map((_, idx) => `$${idx + 1}`).join(',');
  const gangs = (await db.query(
    `SELECT id, name, tag FROM gangs WHERE id IN (${placeholders}) ORDER BY name`,
    allyIds,
  )).rows;
  return gangs.map((g) => ({
    gangId: String(g.id),
    name: String(g.name || ''),
    tag: String(g.tag || ''),
    until: untilById.get(String(g.id)) ?? null,
  }));
}

export async function coalitionDiscountActive(client: Queryable, gangId: DomainValue, targetGangId: DomainValue) {
  if (!gangId || !targetGangId) return false;
  const mine = (await client.query(
    `SELECT c.id FROM coalitions c JOIN coalition_members m ON m.coalition_id=c.id
      WHERE c.target_gang=$1 AND m.gang_id=$2 AND c.expires_at > now()`, [targetGangId, gangId])).rows;
  if (!mine.length) return false;
  for (const c of mine) {
    const n = Number((await client.query(
      'SELECT COUNT(*) cnt FROM coalition_members WHERE coalition_id=$1', [c.id])).rows[0].cnt);
    if (n >= DIPLOMACY.COALITION_MIN) return true;
  }
  return false;
}

export async function sharedActiveCoalition(
  client: Queryable,
  gangA: DomainValue,
  gangB: DomainValue,
  targetGangId: DomainValue,
) {
  if (!gangA || !gangB || !targetGangId || gangA === gangB) return null;
  const row = (await client.query(
    `SELECT c.id
       FROM coalitions c
       JOIN coalition_members m1 ON m1.coalition_id = c.id AND m1.gang_id = $2
       JOIN coalition_members m2 ON m2.coalition_id = c.id AND m2.gang_id = $3
      WHERE c.target_gang = $1 AND c.expires_at > now()
      LIMIT 1`,
    [targetGangId, gangA, gangB],
  )).rows[0];
  if (!row) return null;
  const cnt = Number((await client.query(
    'SELECT COUNT(*) cnt FROM coalition_members WHERE coalition_id=$1',
    [row.id],
  )).rows[0]?.cnt || 0);
  return cnt >= DIPLOMACY.COALITION_MIN ? row.id : null;
}

export async function dominanceOf(client: Queryable, gangId: DomainValue) {
  const distRows = (await client.query(
    'SELECT holder_gang, COUNT(*) AS c FROM districts WHERE holder_gang IS NOT NULL GROUP BY holder_gang',
  )).rows;
  const sovRows = (await client.query(
    'SELECT gang_id, COUNT(*) AS c FROM sov_structures GROUP BY gang_id',
  )).rows;
  const distMap: Record<string, number> = Object.fromEntries(distRows.map((r: DomainValue) => [String(r.holder_gang), Number(r.c)]));
  const sovMap: Record<string, number> = Object.fromEntries(sovRows.map((r: DomainValue) => [String(r.gang_id), Number(r.c)]));
  const gangs = (await client.query('SELECT id, season_tribute, lifetime_tribute, season_wars, wars_won FROM gangs')).rows
    .map((g: DomainValue) => ({
      id: g.id,
      standing: commissionStandingOf(
        Math.max(Number(g.season_tribute || 0), Number(g.lifetime_tribute || 0)),
        Math.max(Number(g.season_wars || 0), Number(g.wars_won || 0)),
        distMap[String(g.id)] || 0,
        sovMap[String(g.id)] || 0,
      ),
    }))
    .sort((a: DomainValue, b: DomainValue) => b.standing - a.standing);
  const mine = gangs.find((g: DomainValue) => g.id === gangId);
  if (!mine) return { dominant: false, districts: 0, standing: 0 };
  const runnerUp = gangs.filter((g: DomainValue) => g.id !== gangId)[0];
  const districts = distMap[String(gangId)] || 0;
  const byTurf = districts >= DIPLOMACY.DOMINANCE_DISTRICTS;
  const byStanding = mine.standing > 0 && (!runnerUp || mine.standing >= DIPLOMACY.DOMINANCE_STANDING_MULT * Math.max(1, runnerUp.standing));
  return { dominant: byTurf || byStanding, districts, standing: mine.standing, byTurf, byStanding };
}

const oathbroken = (g: DomainValue) => g.oathbreaker_until && new Date(g.oathbreaker_until) > new Date();
const gangsAtWar = (a: DomainValue, b: DomainValue) => {
  const now = Date.now();
  const aWar = a?.war_with === b?.id && a?.war_until && new Date(a.war_until).getTime() > now;
  const bWar = b?.war_with === a?.id && b?.war_until && new Date(b.war_until).getTime() > now;
  return Boolean(aWar || bWar);
};
async function opposingCoalition(client: PoolClientLike, gangA: DomainValue, gangB: DomainValue) {
  const hit = (await client.query(
    `SELECT 1 FROM coalitions c JOIN coalition_members m ON m.coalition_id = c.id
      WHERE c.expires_at > now()
        AND ((c.target_gang=$1 AND m.gang_id=$2) OR (c.target_gang=$2 AND m.gang_id=$1))
      LIMIT 1`,
    [gangA, gangB],
  )).rows[0];
  return Boolean(hit);
}

// ── PACTS ──
export async function proposePact(ch: CharacterRecord, targetGangId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Treaties are family business.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  assertDiplomacyActor(ch, 'propose a pact');
  if (targetGangId === h.owned.gangId) throw new GameError('self', 'A treaty with yourself is called a diary.');
  if (isMadDog(ch)) throw new GameError('mad_dog', 'No family shakes a mad dog\'s hand. Earn some honor first.');
  const [id1, id2] = pair(h.owned.gangId, targetGangId);
  const g1 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
  const g2 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
  const us = g1?.id === h.owned.gangId ? g1 : g2, them = g1?.id === h.owned.gangId ? g2 : g1;
  if (!us || !them) throw new GameError('no_gang', 'That family no longer exists.');
  if (!isCommandRole(await liveGangRole(client, us.id, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  }
  if (us.npc_flag) throw new GameError('npc', 'NPC families handle their own diplomacy.');
  if (oathbroken(us)) throw new GameError('oathbreaker', 'Your family\'s word is mud right now — the mark has to fade first.');
  if (gangsAtWar(us, them) || await activeNpcWarBetween(client, us.id, them.id)) {
    throw new GameError('at_war', "You can't propose a peace treaty while actively at war.");
  }
  if (await opposingCoalition(client, us.id, them.id)) {
    throw new GameError('coalition', "You can't propose a pact while standing in an opposing coalition.");
  }
  const existing = await relationBetween(client, us.id, them.id);
  if (active(existing)) throw new GameError('already', 'A treaty already stands between the families.');
  if (existing && !existing.accepted) {
    throw new GameError('pending', existing.proposed_by === us.id
      ? 'Your offer is already on their table.'
      : 'They already have an offer on your table — accept or break it first.');
  }
  const up = await client.query(
    'UPDATE gang_relations SET kind=$3, proposed_by=$4, accepted=false, until=NULL, created_at=now() WHERE gang_a=$1 AND gang_b=$2',
    [id1, id2, 'pact', us.id]);
  if (!up.rowCount) await client.query(
    'INSERT INTO gang_relations (gang_a, gang_b, kind, proposed_by) VALUES ($1,$2,$3,$4)', [id1, id2, 'pact', us.id]);
  bus.emit(`gang:${them.id}`, { type: 'pact_offered', by: us.name });
  await h.track(client, ch.account_id, 'diplomacy_pact_propose', { gangId: us.id, targetGangId: them.id });
  return { ok: true, pending: true, to: them.name };
}

export async function acceptPact(ch: CharacterRecord, targetGangId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Treaties are family business.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  assertDiplomacyActor(ch, 'accept a pact');
  if (isMadDog(ch)) throw new GameError('mad_dog', "No family shakes a mad dog's hand — accepting the pact doesn't dodge that.");
  const [id1, id2] = pair(h.owned.gangId, targetGangId);
  const g1 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
  const g2 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
  const us = g1?.id === h.owned.gangId ? g1 : g2, them = g1?.id === h.owned.gangId ? g2 : g1;
  if (!us || !them) throw new GameError('no_gang', 'That family no longer exists.');
  if (!isCommandRole(await liveGangRole(client, us.id, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  }
  if (us.npc_flag) throw new GameError('npc', 'NPC families handle their own diplomacy.');
  if (oathbroken(us)) throw new GameError('oathbreaker', "Your family's word is mud right now — the mark has to fade first.");
  if (oathbroken(them)) throw new GameError('oathbreaker', "Their word is mud right now — wait until their mark fades.");
  if (gangsAtWar(us, them) || await activeNpcWarBetween(client, us.id, them.id)) {
    throw new GameError('at_war', "You can't sign a peace treaty while actively at war.");
  }
  if (await opposingCoalition(client, us.id, them.id)) {
    throw new GameError('coalition', "You can't sign a pact while standing in an opposing coalition.");
  }
  const r = (await client.query('SELECT * FROM gang_relations WHERE gang_a=$1 AND gang_b=$2 FOR UPDATE', [id1, id2])).rows[0];
  if (!r || r.kind !== 'pact' || r.proposed_by === h.owned.gangId) throw new GameError('no_offer', 'There\'s no offer on your table from them.');
  if (r.accepted) {
    throw new GameError(active(r) ? 'already' : 'no_offer', active(r) ? 'The treaty already stands.' : 'There\'s no offer on your table from them.');
  }
  const until = new Date(Date.now() + DIPLOMACY.PACT_MS);
  const up = await client.query("UPDATE gang_relations SET accepted=true, until=$3 WHERE gang_a=$1 AND gang_b=$2 AND kind='pact' AND NOT accepted", [id1, id2, until]);
  if (!up.rowCount) throw new GameError('no_offer', 'There\'s no offer on your table from them.');
  bus.emit('streets', { type: 'pact_signed', a: us.name, b: them.name });
  await h.track(client, ch.account_id, 'diplomacy_pact_accept', { gangId: us.id, withGangId: them.id });
  return { ok: true, until, with: them?.name || null };
}

export async function breakPact(ch: CharacterRecord, targetGangId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Treaties are family business.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  assertDiplomacyActor(ch, 'break a pact');
  const [id1, id2] = pair(h.owned.gangId, targetGangId);
  const g1 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
  const g2 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
  const us = g1?.id === h.owned.gangId ? g1 : g2, them = g1?.id === h.owned.gangId ? g2 : g1;
  if (!us) throw new GameError('no_gang', 'That family no longer exists.');
  if (!isCommandRole(await liveGangRole(client, us.id, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  }
  if (us.npc_flag) throw new GameError('npc', 'NPC families handle their own diplomacy.');
  const r = (await client.query('SELECT * FROM gang_relations WHERE gang_a=$1 AND gang_b=$2 FOR UPDATE', [id1, id2])).rows[0];
  if (!r) throw new GameError('no_pact', 'There\'s nothing between the families to break.');
  if (r.kind === 'alliance') throw new GameError('not_pact', 'That is a mutual defense alliance — use the break-alliance route.');
  const sworn = active(r); // breaking a mere pending offer is free; breaking a SWORN pact is the oathbreak
  await client.query('DELETE FROM gang_relations WHERE gang_a=$1 AND gang_b=$2', [id1, id2]);
  if (sworn) {
    await client.query('UPDATE gangs SET oathbreaker_until=$2 WHERE id=$1',
      [us.id, new Date(Date.now() + DIPLOMACY.OATHBREAK_MS)]);
    await bumpHonor(client, ch, HONOR.OATHBREAK);
    bus.emit('streets', { type: 'oathbreak', gang: us.name, on: them?.name });
    if (them) bus.emit(`gang:${them.id}`, { type: 'pact_broken', by: us.name });
  }
  await h.track(client, ch.account_id, 'diplomacy_pact_break', { gangId: us.id, targetGangId: them?.id ?? targetGangId, oathbreak: sworn });
  return { ok: true, oathbreak: sworn, honor: ch.honor };
}

// ── MUTUAL DEFENSE ALLIANCES (§10.4-neutral — status + joint defense + NAP protection) ──
async function activeAllianceCount(client: PoolClientLike, gangId: string): Promise<number> {
  const row = (await client.query(
    `SELECT COUNT(*) AS c FROM gang_relations
      WHERE kind='alliance' AND accepted AND until > now()
        AND (gang_a=$1 OR gang_b=$1)`,
    [gangId],
  )).rows[0];
  return Number(row?.c || 0);
}

export async function proposeOrAcceptAlliance(
  ch: CharacterRecord,
  targetGangId: string,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Alliances are family business.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  assertDiplomacyActor(ch, 'negotiate an alliance');
  if (targetGangId === h.owned.gangId) throw new GameError('self', 'You cannot ally with your own family.');
  if (isMadDog(ch)) throw new GameError('mad_dog', "No family swears mutual defense with a mad dog. Earn some honor first.");
  const [id1, id2] = pair(h.owned.gangId, targetGangId);
  const g1 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
  const g2 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
  const us = g1?.id === h.owned.gangId ? g1 : g2;
  const them = g1?.id === h.owned.gangId ? g2 : g1;
  if (!us || !them) throw new GameError('no_gang', 'That family no longer exists.');
  if (!isCommandRole(await liveGangRole(client, us.id, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  }
  if (us.npc_flag || them.npc_flag) {
    throw new GameError('npc', 'Mutual defense alliances are sworn between player families.');
  }
  if (oathbroken(us)) throw new GameError('oathbreaker', "Your family's word is mud right now — the mark has to fade first.");
  if (gangsAtWar(us, them) || await activeNpcWarBetween(client, us.id, them.id)) {
    throw new GameError('at_war', "You can't form an alliance while actively at war.");
  }
  if (await opposingCoalition(client, us.id, them.id)) {
    throw new GameError('coalition', "You can't form an alliance while standing in an opposing coalition.");
  }
  const existing = (await client.query('SELECT * FROM gang_relations WHERE gang_a=$1 AND gang_b=$2 FOR UPDATE', [id1, id2])).rows[0] || null;
  if (existing && existing.kind === 'alliance') {
    if (active(existing)) throw new GameError('already', 'A mutual defense alliance already stands between the families.');
    if (!existing.accepted && existing.proposed_by === us.id) {
      throw new GameError('pending', 'Your alliance offer is already on their table.');
    }
    if (!existing.accepted && existing.proposed_by !== us.id) {
      if (oathbroken(them)) throw new GameError('oathbreaker', "Their word is mud right now — wait until their mark fades.");
      if (await activeAllianceCount(client, String(us.id)) >= ALLIANCE_MAX_PER_FAMILY) {
        throw new GameError('alliance_cap', `Your family can hold at most ${ALLIANCE_MAX_PER_FAMILY} active mutual defense alliances.`);
      }
      if (await activeAllianceCount(client, String(them.id)) >= ALLIANCE_MAX_PER_FAMILY) {
        throw new GameError('alliance_cap', `That family already holds the maximum of ${ALLIANCE_MAX_PER_FAMILY} active alliances.`);
      }
      const until = new Date(Date.now() + ALLIANCE_MS);
      const up = await client.query(
        "UPDATE gang_relations SET accepted=true, until=$3 WHERE gang_a=$1 AND gang_b=$2 AND kind='alliance' AND NOT accepted",
        [id1, id2, until],
      );
      if (!up.rowCount) throw new GameError('no_offer', "There's no alliance offer on your table from them.");
      bus.emit('streets', { type: 'alliance_signed', a: us.name, b: them.name });
      bus.emit(`gang:${them.id}`, { type: 'alliance_signed', with: us.name });
      const themMembers = (await client.query(
        'SELECT c.id FROM gang_members m JOIN characters c ON c.id=m.character_id AND c.alive AND NOT c.is_npc WHERE m.gang_id=$1',
        [them.id],
      )).rows;
      for (const mem of themMembers) {
        await notify(client, mem.id, 'alliance_signed', { ally: us.name, gangId: us.id });
      }
      await h.track(client, ch.account_id, 'diplomacy_alliance_accept', { gangId: us.id, withGangId: them.id });
      return {
        ok: true,
        kind: 'alliance',
        accepted: true,
        active: true,
        until,
        with: them.name,
        withId: them.id,
        defenseBonusPct: Math.round(ALLIANCE_DEFENSE_BONUS * 100),
      };
    }
  } else if (existing) {
    if (active(existing)) throw new GameError('already', 'A treaty already stands between the families.');
    if (!existing.accepted) {
      throw new GameError('pending', existing.proposed_by === us.id
        ? 'Your pact offer is already on their table.'
        : 'They already have a pact offer on your table — accept or break it first.');
    }
  }
  if (await activeAllianceCount(client, String(us.id)) >= ALLIANCE_MAX_PER_FAMILY) {
    throw new GameError('alliance_cap', `Your family can hold at most ${ALLIANCE_MAX_PER_FAMILY} active mutual defense alliances.`);
  }
  const up = await client.query(
    'UPDATE gang_relations SET kind=$3, proposed_by=$4, accepted=false, until=NULL, created_at=now() WHERE gang_a=$1 AND gang_b=$2',
    [id1, id2, 'alliance', us.id],
  );
  if (!up.rowCount) {
    await client.query(
      'INSERT INTO gang_relations (gang_a, gang_b, kind, proposed_by) VALUES ($1,$2,$3,$4)',
      [id1, id2, 'alliance', us.id],
    );
  }
  bus.emit(`gang:${them.id}`, { type: 'alliance_offered', by: us.name });
  const themLeaders = (await client.query(
    `SELECT c.id FROM gang_members m JOIN characters c ON c.id=m.character_id AND c.alive AND NOT c.is_npc
      WHERE m.gang_id=$1 AND m.role IN ('boss','underboss')`,
    [them.id],
  )).rows;
  for (const leader of themLeaders) {
    await notify(client, leader.id, 'alliance_offered', { by: us.name, gangId: us.id });
  }
  await h.track(client, ch.account_id, 'diplomacy_alliance_propose', { gangId: us.id, targetGangId: them.id });
  return { ok: true, kind: 'alliance', pending: true, to: them.name, toId: them.id };
}

export async function breakAlliance(
  ch: CharacterRecord,
  targetGangId: string,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Alliances are family business.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  assertDiplomacyActor(ch, 'break an alliance');
  const [id1, id2] = pair(h.owned.gangId, targetGangId);
  const g1 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
  const g2 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
  const us = g1?.id === h.owned.gangId ? g1 : g2;
  const them = g1?.id === h.owned.gangId ? g2 : g1;
  if (!us) throw new GameError('no_gang', 'That family no longer exists.');
  if (!isCommandRole(await liveGangRole(client, us.id, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss speaks for the family.');
  }
  if (us.npc_flag) throw new GameError('npc', 'NPC families handle their own diplomacy.');
  const r = (await client.query('SELECT * FROM gang_relations WHERE gang_a=$1 AND gang_b=$2 FOR UPDATE', [id1, id2])).rows[0];
  if (!r || r.kind !== 'alliance') throw new GameError('no_alliance', 'There is no alliance between the families to break.');
  const wasActive = active(r);
  await client.query("DELETE FROM gang_relations WHERE gang_a=$1 AND gang_b=$2 AND kind='alliance'", [id1, id2]);
  if (them) {
    bus.emit(`gang:${them.id}`, { type: 'alliance_broken', by: us.name, active: wasActive });
    if (wasActive) {
      bus.emit('streets', { type: 'alliance_broken', gang: us.name, on: them.name });
      const allyMembers = (await client.query(
        'SELECT c.id FROM gang_members m JOIN characters c ON c.id=m.character_id AND c.alive AND NOT c.is_npc WHERE m.gang_id=$1',
        [them.id],
      )).rows;
      for (const mem of allyMembers) {
        await notify(client, mem.id, 'alliance_broken', { by: us.name, gangId: us.id });
      }
    }
  }
  await h.track(client, ch.account_id, 'diplomacy_alliance_break', { gangId: us.id, targetGangId: them?.id ?? targetGangId, wasActive });
  return { ok: true, kind: 'alliance', broken: true, wasActive, with: them?.name || null };
}

// ── COALITIONS ──
export async function formCoalition(ch: CharacterRecord, targetGangId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Coalitions are family business.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss commits the family.');
  assertDiplomacyActor(ch, 'form a coalition');
  if (targetGangId === h.owned.gangId) throw new GameError('self', 'You can\'t coalition against yourself.');
  if (isMadDog(ch)) throw new GameError('mad_dog', 'Nobody follows a mad dog into a coalition.');
  const [id1, id2] = pair(h.owned.gangId, targetGangId);
  const g1 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
  const g2 = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
  const us = g1?.id === h.owned.gangId ? g1 : g2;
  const them = g1?.id === h.owned.gangId ? g2 : g1;
  if (!us || !them) throw new GameError('no_gang', 'That family no longer exists.');
  if (!isCommandRole(await liveGangRole(client, us.id, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss commits the family.');
  }
  if (us.npc_flag || them.npc_flag) throw new GameError('npc', 'NPC families sit outside player coalitions.');
  if (oathbroken(us)) throw new GameError('oathbreaker', 'An oathbreaker family can\'t rally the city.');
  if (await pactActive(client, h.owned.gangId, targetGangId))
    throw new GameError('pact', 'You have a sworn treaty with them — break it first (and wear the mark).');
  const dom = await dominanceOf(client, targetGangId);
  if (!dom.dominant) throw new GameError('not_dominant', 'The city only rallies against a DOMINANT family (2+ districts, or standing 2× the runner-up).');
  const existing = (await client.query('SELECT * FROM coalitions WHERE target_gang=$1 AND expires_at > now()', [targetGangId])).rows[0];
  if (existing) throw new GameError('exists', 'A coalition against them already stands — join it.');
  const id = crypto.randomUUID();
  await client.query('INSERT INTO coalitions (id, target_gang, formed_by, expires_at) VALUES ($1,$2,$3,$4)',
    [id, targetGangId, h.owned.gangId, new Date(Date.now() + DIPLOMACY.COALITION_MS)]);
  await client.query('INSERT INTO coalition_members (coalition_id, gang_id) VALUES ($1,$2)', [id, h.owned.gangId]);
  bus.emit('streets', { type: 'coalition_formed', against: them.name, by: us.name });
  await h.track(client, ch.account_id, 'diplomacy_coalition_form', { gangId: us.id, targetGangId: them.id, coalitionId: id });
  return { ok: true, id, against: them.name, needed: DIPLOMACY.COALITION_MIN };
}

export async function joinCoalition(ch: CharacterRecord, coalitionId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId) throw new GameError('no_gang', 'Coalitions are family business.');
  if (!canCommand(h)) throw new GameError('rank', 'Only the boss or underboss commits the family.');
  assertDiplomacyActor(ch, 'join a coalition');
  if (isMadDog(ch)) throw new GameError('mad_dog', "Nobody stands beside a mad dog — joining doesn't dodge that.");
  const us = (await client.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!us) throw new GameError('no_gang', 'Coalitions are family business.');
  if (!isCommandRole(await liveGangRole(client, us.id, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss commits the family.');
  }
  if (us.npc_flag) throw new GameError('npc', 'NPC families handle their own diplomacy.');
  if (oathbroken(us)) throw new GameError('oathbreaker', 'An oathbreaker family cannot stand in a coalition until the mark fades.');
  const c = (await client.query('SELECT * FROM coalitions WHERE id=$1 AND expires_at > now() FOR UPDATE', [coalitionId])).rows[0];
  if (!c) throw new GameError('no_coalition', 'That coalition has dissolved.');
  if (c.target_gang === h.owned.gangId) throw new GameError('self', 'It\'s aimed at YOU.');
  if (await pactActive(client, h.owned.gangId, c.target_gang))
    throw new GameError('pact', 'You have a sworn treaty with the target — break it first.');
  const dup = (await client.query('SELECT 1 FROM coalition_members WHERE coalition_id=$1 AND gang_id=$2', [coalitionId, h.owned.gangId])).rows[0];
  if (dup) throw new GameError('already', 'Your family already stands in it.');
  await client.query('INSERT INTO coalition_members (coalition_id, gang_id) VALUES ($1,$2)', [coalitionId, h.owned.gangId]);
  const n = Number((await client.query('SELECT COUNT(*) c FROM coalition_members WHERE coalition_id=$1', [coalitionId])).rows[0].c);
  if (n === DIPLOMACY.COALITION_MIN) bus.emit('streets', { type: 'coalition_armed', coalition: coalitionId });
  await h.track(client, ch.account_id, 'diplomacy_coalition_join', { gangId: us.id, coalitionId, members: n, armed: n >= DIPLOMACY.COALITION_MIN });
  return { ok: true, members: n, armed: n >= DIPLOMACY.COALITION_MIN };
}

export async function leaveCoalition(ch: CharacterRecord, coalitionId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!h.owned.gangId || !canCommand(h)) throw new GameError('rank', 'Only the boss or underboss walks the family out.');
  assertDiplomacyActor(ch, 'leave a coalition');
  const us = (await client.query('SELECT id, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [h.owned.gangId])).rows[0];
  if (!us) throw new GameError('no_gang', 'That family no longer exists.');
  if (!isCommandRole(await liveGangRole(client, us.id, ch.id))) {
    throw new GameError('rank', 'Only the boss or underboss walks the family out.');
  }
  if (us.npc_flag) throw new GameError('npc', 'NPC families handle their own diplomacy.');
  const co = (await client.query(
    'SELECT c.id, c.formed_by, g.name FROM coalitions c LEFT JOIN gangs g ON g.id=c.target_gang WHERE c.id=$1 FOR UPDATE OF c',
    [coalitionId],
  )).rows[0];
  const r = await client.query('DELETE FROM coalition_members WHERE coalition_id=$1 AND gang_id=$2', [coalitionId, h.owned.gangId]);
  if (!r.rowCount) throw new GameError('no_coalition', 'You weren\'t in it.');
  if (co) {
    const remaining = (await client.query(
      'SELECT gang_id FROM coalition_members WHERE coalition_id=$1 ORDER BY gang_id',
      [coalitionId],
    )).rows;
    if (!remaining.length) {
      await client.query('DELETE FROM coalitions WHERE id=$1', [coalitionId]);
    } else if (co.formed_by === h.owned.gangId) {
      await client.query('UPDATE coalitions SET formed_by=$2 WHERE id=$1', [coalitionId, remaining[0].gang_id]);
    }
  }
  await h.track(client, ch.account_id, 'diplomacy_coalition_leave', { gangId: us.id, coalitionId });
  return { ok: true, leftCoalition: true, against: co?.name || null };
}

// ── the public board ──
export async function diplomacyBoard(client: PoolClientLike, h: DomainValue, { limit }: DomainValue = {}) {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) throw new TypeError('Invalid diplomacy board limit');
  const bounded = limit !== undefined;
  const gid = h.owned.gangId || null;
  let rel = gid ? (await client.query(
    'SELECT * FROM gang_relations WHERE gang_a=$1 OR gang_b=$1 ORDER BY created_at DESC'
      + (bounded ? ',gang_a,gang_b LIMIT $2' : ''), bounded ? [gid, limit + 1] : [gid])).rows : [];
  let coalRows = (await client.query(
    'SELECT * FROM coalitions WHERE expires_at > now() ORDER BY created_at DESC'
      + (bounded ? ',id LIMIT $1' : ''), bounded ? [limit + 1] : [])).rows;
  const truncated = bounded ? { relations: rel.length > limit, coalitions: coalRows.length > limit, dominant: true } : null;
  if (bounded) { rel = rel.slice(0, limit); coalRows = coalRows.slice(0, limit); }
  const familyIds = [...new Set([...rel.flatMap((r: DomainValue) => [r.gang_a, r.gang_b]), ...coalRows.map((r: DomainValue) => r.target_gang)])];
  const names = Object.fromEntries((bounded
    ? familyIds.length ? (await client.query(`SELECT id,name,tag FROM gangs
      WHERE id IN (${familyIds.map((_: DomainValue, index: DomainValue) => `$${index + 1}`).join(',')})`, familyIds)).rows : []
    : (await client.query('SELECT id, name, tag FROM gangs')).rows).map((g: DomainValue) => [g.id, { name: g.name, tag: g.tag }]));
  const memberCounts: DomainRow = {};
  const coalitionIds = coalRows.map((row: DomainValue) => row.id);
  const coalitionSlots = coalitionIds.map((_: DomainValue, index: DomainValue) => `$${index + 1}`).join(',');
  if (bounded) {
    if (coalitionIds.length) for (const m of (await client.query(`SELECT coalition_id,COUNT(*) n FROM coalition_members
      WHERE coalition_id IN (${coalitionSlots}) GROUP BY coalition_id`, coalitionIds)).rows) memberCounts[m.coalition_id] = Number(m.n);
  } else for (const m of (await client.query('SELECT coalition_id FROM coalition_members')).rows)
    memberCounts[m.coalition_id] = (memberCounts[m.coalition_id] || 0) + 1;
  const coals = coalRows.map((c: DomainValue) => ({ ...c, members: memberCounts[c.id] || 0 }));
  const myMemberships = gid && (!bounded || coalitionIds.length) ? new Set((await client.query(
    'SELECT coalition_id FROM coalition_members WHERE gang_id=$1'
      + (bounded ? ` AND coalition_id IN (${coalitionIds.map((_: DomainValue, index: DomainValue) => `$${index + 2}`).join(',')})` : ''),
    bounded ? [gid, ...coalitionIds] : [gid])).rows.map((r: DomainValue) => r.coalition_id)) : new Set();
  const dom: DomainValue[] = [];
  for (const g of bounded ? [] : Object.keys(names)) { // small N (families) — the commission-seats read precedent
    const d = await dominanceOf(client, g);
    if (d.dominant) dom.push({ gangId: g, ...names[g], districts: d.districts, standing: d.standing });
  }
  const my = gid ? (await client.query('SELECT oathbreaker_until FROM gangs WHERE id=$1', [gid])).rows[0] : null;
  const activeAllies = gid ? await alliesOf(client, gid) : [];
  return {
    relations: rel.map((r: DomainValue) => {
      const other = r.gang_a === gid ? r.gang_b : r.gang_a;
      return { with: names[other]?.name || 'a dissolved family', withId: other, kind: r.kind,
        pending: !r.accepted, mine: r.proposed_by === gid,
        active: active(r), until: r.until,
        seconds: r.until ? Math.max(0, Math.floor((new Date(r.until).getTime() - Date.now()) / 1000)) : null };
    }),
    alliances: activeAllies.map((a) => ({
      ...a,
      defenseBonusPct: Math.round(ALLIANCE_DEFENSE_BONUS * 100),
    })),
    coalitions: coals.map((c: DomainValue) => ({ id: c.id, against: names[c.target_gang]?.name || '?', againstId: c.target_gang,
      members: Number(c.members), armed: Number(c.members) >= DIPLOMACY.COALITION_MIN,
      mine: myMemberships.has(c.id), targetsMe: c.target_gang === gid,
      seconds: Math.max(0, Math.floor((new Date(c.expires_at).getTime() - Date.now()) / 1000)) })),
    dominant: dom,
    oathbreaker: my?.oathbreaker_until && new Date(my.oathbreaker_until) > new Date()
      ? { seconds: Math.floor((new Date(my.oathbreaker_until).getTime() - Date.now()) / 1000) } : null,
    levers: { pactDays: DIPLOMACY.PACT_MS / 86400000, allianceDays: ALLIANCE_MS / 86400000,
      allianceMax: ALLIANCE_MAX_PER_FAMILY, allianceDefenseBonusPct: Math.round(ALLIANCE_DEFENSE_BONUS * 100),
      coalitionMin: DIPLOMACY.COALITION_MIN,
      warMult: DIPLOMACY.COALITION_WAR_MULT, seizeMult: DIPLOMACY.COALITION_SEIZE_MULT },
    ...(bounded ? { truncated } : {}),
  };
}

export async function dissolveDiplomacy(client: PoolClientLike, gangId: DomainValue) {
  await client.query('DELETE FROM gang_relations WHERE gang_a=$1 OR gang_b=$1', [gangId]);
  await client.query('DELETE FROM coalition_members WHERE gang_id=$1', [gangId]);
  await client.query('DELETE FROM coalitions WHERE target_gang=$1 OR id NOT IN (SELECT coalition_id FROM coalition_members)', [gangId]);
  const orphanedFounders = (await client.query('SELECT id FROM coalitions WHERE formed_by=$1 FOR UPDATE', [gangId])).rows;
  for (const co of orphanedFounders) {
    const next = (await client.query(
      'SELECT gang_id FROM coalition_members WHERE coalition_id=$1 ORDER BY gang_id LIMIT 1',
      [co.id],
    )).rows[0];
    if (next) {
      await client.query('UPDATE coalitions SET formed_by=$2 WHERE id=$1', [co.id, next.gang_id]);
    } else {
      await client.query('DELETE FROM coalitions WHERE id=$1', [co.id]);
    }
  }
  await client.query('DELETE FROM coalition_members WHERE coalition_id NOT IN (SELECT id FROM coalitions)');
}

export async function sweepDiplomacy(pool: DbPool) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `WITH expired AS (DELETE FROM coalitions WHERE expires_at <= now() RETURNING id)
       DELETE FROM coalition_members WHERE coalition_id IN (SELECT id FROM expired)`,
    );
    await c.query('DELETE FROM coalition_members WHERE coalition_id NOT IN (SELECT id FROM coalitions)');
    await c.query('DELETE FROM gang_relations WHERE accepted AND until <= now()');
    await c.query('COMMIT');
  } catch (e: DomainValue) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// ═══ NPC-FAMILY DIPLOMACY (2026-08-06) — the board stops being all-human ═══
const npcPairKey = (a: DomainValue, b: DomainValue) => [a, b].sort().join('|');

export async function npcAlliesOf(client: Queryable) {
  const npc: DomainRow = {};
  for (const g of (await client.query('SELECT id, name, tag FROM gangs WHERE npc_flag')).rows) npc[g.id] = g;
  const out: DomainRow = {};
  const rels = (await client.query(
    "SELECT gang_a, gang_b FROM gang_relations WHERE kind='pact' AND accepted AND until > now()")).rows;
  for (const r of rels) {
    if (npc[r.gang_a] && npc[r.gang_b]) { // both sides NPC → an alliance
      (out[r.gang_a] ||= []).push({ name: npc[r.gang_b].name, tag: npc[r.gang_b].tag });
      (out[r.gang_b] ||= []).push({ name: npc[r.gang_a].name, tag: npc[r.gang_a].tag });
    }
  }
  return out;
}

const NPCDIP_LOCK_CLASS = 0x4e44;  // 'ND' — a session advisory lock so the NPC-diplomacy sweep is single-writer

export async function sweepNpcDiplomacy(pool: DbPool) {
  let lockConn: DomainValue = null;
  let locked = false;
  try {
    if (process.env.DATABASE_URL) {
      lockConn = await pool.connect();
      locked = Boolean((await lockConn.query('SELECT pg_try_advisory_lock($1,$2) AS ok', [NPCDIP_LOCK_CLASS, 0])).rows[0]?.ok);
      if (!locked) return { signed: 0, allied: 0, skipped: 'locked' };
    }
    return await sweepNpcDiplomacyInner(pool);
  } finally {
    if (lockConn) {
      if (locked) await lockConn.query('SELECT pg_advisory_unlock($1,$2)', [NPCDIP_LOCK_CLASS, 0]).catch(() => {});
      lockConn.release();
    }
  }
}
async function sweepNpcDiplomacyInner(pool: DbPool) {
  let signed = 0, allied = 0;
  const npcRows = (await pool.query('SELECT id, name FROM gangs WHERE npc_flag')).rows;
  const npc = new Set(npcRows.map((g: DomainValue) => g.id));

  const pending = (await pool.query(
    "SELECT gang_a, gang_b, proposed_by FROM gang_relations WHERE kind='pact' AND NOT accepted")).rows;
  for (const r of pending) {
    const other = r.proposed_by === r.gang_a ? r.gang_b : r.gang_a; // the side that must accept
    if (!npc.has(other) || npc.has(r.proposed_by)) continue;        // only a player→NPC offer signs here
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const [id1, id2] = pair(r.gang_a, r.gang_b);
      const g1 = (await c.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
      const g2 = (await c.query('SELECT * FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
      const otherGang = g1?.id === other ? g1 : g2;
      const propGang = g1?.id === r.proposed_by ? g1 : g2;
      if (!otherGang || !propGang || !otherGang.npc_flag || propGang.npc_flag || oathbroken(otherGang) || oathbroken(propGang) || gangsAtWar(otherGang, propGang) || await activeNpcWarBetween(c, otherGang.id, propGang.id) || await opposingCoalition(c, otherGang.id, propGang.id)) {
        await c.query('ROLLBACK');
        continue;
      }
      const until = new Date(Date.now() + DIPLOMACY.PACT_MS);
      const up = await c.query(
        'UPDATE gang_relations SET accepted=true, until=$3 WHERE gang_a=$1 AND gang_b=$2 AND NOT accepted',
        [r.gang_a, r.gang_b, until]);
      if (up.rowCount) {
        await c.query('DELETE FROM npc_aggression WHERE npc_gang=$1 AND target_gang=$2', [other, r.proposed_by]);
        await c.query(
          'DELETE FROM family_aggro WHERE gang_id=$1 AND target_character IN (SELECT character_id FROM gang_members WHERE gang_id=$2)',
          [other, r.proposed_by],
        );
        bus.emit('streets', { type: 'npc_pact_signed', npc: otherGang.name, family: r.proposed_by });
        for (const mem of (await c.query(
          'SELECT c.id FROM gang_members m JOIN characters c ON c.id=m.character_id AND c.alive AND NOT c.is_npc WHERE m.gang_id=$1', [r.proposed_by])).rows)
          await notify(c, mem.id, 'npc_pact_signed', { family: otherGang.name });
        signed++;
      }
      await c.query('COMMIT');
    } catch (e: DomainValue) { await c.query('ROLLBACK').catch(() => {}); console.error('[sweepNpcDiplomacy sign]', e?.message || e); } finally { c.release(); }
  }

  const allies = await npcAlliesOf(pool);
  const liveAlliances = Object.values(allies).reduce((a: DomainValue, l: DomainValue) => a + l.length, 0) / 2; // each counted twice
  if (npcRows.length >= 2 && liveAlliances < DIPLOMACY.NPC.ALLY_TARGET) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const rel = new Set((await c.query('SELECT gang_a, gang_b FROM gang_relations WHERE until > now() OR NOT accepted')).rows.map((x: DomainValue) => npcPairKey(x.gang_a, x.gang_b)));
      const pool2 = shuffleD(npcRows.slice());
      let a: DomainValue = null, b: DomainValue = null;
      outer: for (let i = 0; i < pool2.length; i++) for (let j = i + 1; j < pool2.length; j++)
        if (!rel.has(npcPairKey(pool2[i].id, pool2[j].id))) { a = pool2[i]; b = pool2[j]; break outer; }
      if (a && b) {
        const [id1, id2] = pair(a.id, b.id);
        const g1 = (await c.query('SELECT id, name, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [id1])).rows[0];
        const g2 = (await c.query('SELECT id, name, npc_flag FROM gangs WHERE id=$1 FOR UPDATE', [id2])).rows[0];
        if (!g1 || !g2 || !g1.npc_flag || !g2.npc_flag) {
          await c.query('ROLLBACK');
        } else {
          const existingRel = (await c.query(
            'SELECT accepted, until FROM gang_relations WHERE gang_a=$1 AND gang_b=$2 FOR UPDATE',
            [id1, id2],
          )).rows[0];
          if (existingRel && (!existingRel.accepted || (existingRel.until && new Date(existingRel.until) > new Date()))) {
            await c.query('ROLLBACK');
          } else {
            const until = new Date(Date.now() + DIPLOMACY.PACT_MS);
            const up = await c.query(
              'UPDATE gang_relations SET kind=$3, proposed_by=$4, accepted=true, until=$5, created_at=now() WHERE gang_a=$1 AND gang_b=$2',
              [id1, id2, 'pact', a.id, until]);
            if (!up.rowCount) await c.query(
              'INSERT INTO gang_relations (gang_a, gang_b, kind, proposed_by, accepted, until) VALUES ($1,$2,$3,$4,true,$5)',
              [id1, id2, 'pact', a.id, until]);
            const nameA = g1.id === a.id ? g1.name : g2.name;
            const nameB = g1.id === b.id ? g1.name : g2.name;
            bus.emit('streets', { type: 'npc_alliance', a: nameA, b: nameB });
            allied++;
            await c.query('COMMIT');
          }
        }
      } else {
        await c.query('COMMIT');
      }
    } catch (e: DomainValue) { await c.query('ROLLBACK').catch(() => {}); console.error('[sweepNpcDiplomacy ally]', e?.message || e); } finally { c.release(); }
  }
  return { signed, allied };
}
function shuffleD(a: DomainValue) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
