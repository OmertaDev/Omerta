import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE CREW (omerta-crew-design.md) — the lightweight 2-4 player mutual-aid pact.
import crypto from 'node:crypto';
import { GameError, assertStreetActor, cleanText, notify, notifyOnce, bus, gainRespect } from './game.ts';
import { CREW, DISTRICTS, M3, levelOf, weekOf, crewObjectiveOf, crewRankOf, districtName, jailed, inHole, hospitalized, safeHoused, witproActive, coolLeft, coolWait } from './rules.ts';
import { playerIntelMap } from './playerintel.ts';
import { pactActive } from './diplomacy.ts';

const uid = () => crypto.randomUUID();
const inviteCutoff = () => new Date(Date.now() - CREW.INVITE_TTL_MS);

function assertNotInHole(ch: CharacterRecord, verb: string) {
  if (inHole(ch)) throw new GameError('hole', `You're in the hole — cannot ${verb} from solitary.`);
}

async function crewHasBleedingMember(client: Queryable, crewId: DomainValue): Promise<boolean> {
  const row = (await client.query(
    `SELECT 1
       FROM crew_members cm
       JOIN characters c ON c.account_id = cm.account_id AND c.alive
       JOIN bleed_outs bo ON bo.victim_id = c.id AND bo.status = 'bleeding'
      WHERE cm.crew_id = $1
      LIMIT 1`,
    [crewId],
  )).rows[0];
  return Boolean(row);
}

function rejectNul(val: DomainValue, code: string, msg: string): string {
  const s = String(val ?? '');
  if (s.includes('\0')) throw new GameError(code, msg);
  return s;
}

export async function crewIdOf(client: Queryable, accountId: DomainValue) {
  return (await client.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [accountId])).rows[0]?.crew_id || null;
}

async function clearPendingCrewOffers(client: PoolClientLike, accountId: DomainValue) {
  await client.query('DELETE FROM crew_invites WHERE account_id=$1', [accountId]);
  await client.query('DELETE FROM crew_requests WHERE account_id=$1', [accountId]);
}

export const CREW_FIRST_CHARACTER_LOCKS = Object.freeze({
  async beforeCharacterLock(client: PoolClientLike, accountId: DomainValue) {
    const snapshot = (await client.query(
      'SELECT crew_id FROM crew_members WHERE account_id=$1', [accountId],
    )).rows[0];
    if (!snapshot) throw new GameError('no_crew', "You're not in a crew.");
    const crew = (await client.query(
      'SELECT id FROM crews WHERE id=$1 FOR UPDATE', [snapshot.crew_id],
    )).rows[0];
    if (!crew) throw new GameError('no_crew', 'That crew no longer exists.');
    return crew.id;
  },
  async afterAccountLock(client: PoolClientLike, accountId: DomainValue, _character: DomainValue, crewId: DomainValue) {
    const membership = (await client.query(
      'SELECT crew_id FROM crew_members WHERE account_id=$1 FOR UPDATE', [accountId],
    )).rows[0];
    if (!membership || membership.crew_id !== crewId) {
      throw new GameError('crew_changed', 'Your Crew membership changed during this action.');
    }
  },
});

export function agentActionLockHooks(actionId: DomainValue) {
  return /^organization:crew:[^:]{1,200}:(?:recruiting:open|accept:[^:]{1,200})$/.test(String(actionId || ''))
    ? CREW_FIRST_CHARACTER_LOCKS : null;
}

// ── FORM A CREW ────────────────────────────────────────────────────────────────────────────────
export async function createCrew(ch: CharacterRecord, name: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'form a crew');
  if (await crewIdOf(client, ch.account_id)) throw new GameError('in_crew', "You already run with a crew.");
  if (levelOf(Number(ch.respect)) < CREW.MIN_LEVEL) throw new GameError('level', `Level ${CREW.MIN_LEVEL} to start a crew.`);
  name = cleanText(name).trim();   // strip HTML/control chars — the createGang stored-XSS discipline
  if (name.length < 3 || name.length > CREW.NAME_MAX) throw new GameError('name', `A crew name is 3–${CREW.NAME_MAX} characters.`);
  if (!/^[\w .,'&-]+$/.test(name)) throw new GameError('name', 'Crew name: letters, numbers and simple punctuation only.');
  const clash = (await client.query('SELECT id FROM crews WHERE name=$1', [name])).rows[0];
  if (clash) throw new GameError('taken', 'That name is already claimed.');
  const id = uid();
  await client.query('INSERT INTO crews (id, name, leader_account) VALUES ($1,$2,$3)', [id, name, ch.account_id]);
  await client.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3)', [id, ch.account_id, ch.name]);
  await clearPendingCrewOffers(client, ch.account_id);
  return { ok: true, crew: 'formed', id, name, members: 1, max: CREW.MAX_MEMBERS };
}

async function scaleCrewObjectiveForMembers(client: PoolClientLike, crewId: string, newMemberCount: number) {
  const week = weekOf();
  const obj = (await client.query(
    'SELECT kind, target, done FROM crew_objectives WHERE crew_id=$1 AND week=$2 FOR UPDATE',
    [crewId, week],
  )).rows[0];
  if (!obj || obj.done) return;
  const meta = (CREW.OBJECTIVE.KINDS as Array<{ id: string; base: number }>).find((k) => k.id === obj.kind);
  const base = Number(meta?.base || 0);
  if (base <= 0) return;
  const scaled = base * Math.max(1, newMemberCount);
  if (scaled > Number(obj.target)) {
    await client.query(
      'UPDATE crew_objectives SET target=$3 WHERE crew_id=$1 AND week=$2 AND NOT done',
      [crewId, week, scaled],
    );
  }
}

export async function inviteToCrew(ch: CharacterRecord, name: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'send crew invites');
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  const crew = (await client.query('SELECT id, name FROM crews WHERE id=$1 FOR UPDATE', [crewId])).rows[0];
  if (!crew) throw new GameError('no_crew', "You're not in a crew.");
  if (await crewIdOf(client, ch.account_id) !== crewId) throw new GameError('no_crew', "You're not in a crew.");
  if (String(crew.name || '').startsWith('[AI CREW]') && levelOf(Number(ch.respect)) < CREW.MIN_LEVEL) {
    throw new GameError('level', `Reach Level ${CREW.MIN_LEVEL} before inviting other players into your starter crew.`);
  }
  const n = Number((await client.query('SELECT COUNT(*) n FROM crew_members WHERE crew_id=$1', [crewId])).rows[0].n);
  if (n >= CREW.MAX_MEMBERS) throw new GameError('full', `Your crew is full (${CREW.MAX_MEMBERS}).`);
  const who = rejectNul(name, 'name', 'Invalid player name.').trim();
  if (!who) throw new GameError('name', 'Name the player you want to bring in.');
  const t = (await client.query('SELECT id, name, account_id FROM characters WHERE name=$1 AND alive AND NOT is_npc', [who])).rows[0];
  if (!t) throw new GameError('no_target', "Nobody by that name on the streets.");
  if (t.account_id === ch.account_id) throw new GameError('self', "You can't invite yourself.");
  if (await crewIdOf(client, t.account_id)) throw new GameError('has_crew', `${t.name} already runs with a crew.`);
  const cutoff = inviteCutoff();
  await client.query('DELETE FROM crew_invites WHERE crew_id=$1 AND at < $2', [crewId, cutoff]);
  const dup = (await client.query('SELECT 1 FROM crew_invites WHERE crew_id=$1 AND account_id=$2 AND at >= $3', [crewId, t.account_id, cutoff])).rows[0];
  if (dup) throw new GameError('already', `${t.name} has already been asked.`);
  const pending = Number((await client.query("SELECT COUNT(*) n FROM crew_invites WHERE crew_id=$1 AND from_name <> 'The City' AND at >= $2", [crewId, cutoff])).rows[0].n);
  if (pending >= CREW.MAX_MEMBERS) throw new GameError('too_many_pending', 'Too many invites out — wait for some to be answered.');
  await client.query('INSERT INTO crew_invites (crew_id, account_id, from_name) VALUES ($1,$2,$3)', [crewId, t.account_id, ch.name]);
  await notifyOnce(client, t.id, 'crew_invite', { from: ch.name, crewId }).catch(() => {});
  return { ok: true, crew: 'invited', to: t.name, members: n, max: CREW.MAX_MEMBERS, pending: pending + 1 };
}

export async function acceptInvite(ch: CharacterRecord, crewId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'accept crew invites');
  const cleanCrewId = rejectNul(crewId, 'no_invite', "You weren't asked to that crew.");
  if (await crewIdOf(client, ch.account_id)) throw new GameError('in_crew', "Leave your current crew first.");
  const inv = (await client.query('SELECT 1 FROM crew_invites WHERE crew_id=$1 AND account_id=$2 AND at >= $3', [cleanCrewId, ch.account_id, inviteCutoff()])).rows[0];
  if (!inv) throw new GameError('no_invite', "You weren't asked to that crew.");
  const crew = (await client.query('SELECT * FROM crews WHERE id=$1 FOR UPDATE', [cleanCrewId])).rows[0];
  if (!crew) throw new GameError('gone', 'That crew no longer exists.');
  if (await crewHasBleedingMember(client, cleanCrewId)) {
    throw new GameError('bleeding', 'Cannot join a crew while one of its members is actively bleeding out.');
  }
  const n = Number((await client.query('SELECT COUNT(*) n FROM crew_members WHERE crew_id=$1', [cleanCrewId])).rows[0].n);
  if (n >= CREW.MAX_MEMBERS) throw new GameError('full', 'That crew filled up.');
  await client.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3)', [cleanCrewId, ch.account_id, ch.name]);
  await scaleCrewObjectiveForMembers(client, cleanCrewId, n + 1);
  await client.query('DELETE FROM crew_targets WHERE crew_id=$1 AND target_account=$2', [cleanCrewId, ch.account_id]);
  await clearPendingCrewOffers(client, ch.account_id);   // one crew — drop all my offers and requests
  bus.emit(`crew:${cleanCrewId}`, { type: 'crew_joined', who: ch.name });
  return { ok: true, crew: 'joined', name: crew.name, members: n + 1, max: CREW.MAX_MEMBERS };
}

export async function declineInvite(ch: CharacterRecord, crewId: DomainValue, client: PoolClientLike) {
  assertNotInHole(ch, 'decline crew invites');
  const cleanCrewId = rejectNul(crewId, 'no_invite', 'No such invite.');
  const r = await client.query('DELETE FROM crew_invites WHERE crew_id=$1 AND account_id=$2', [cleanCrewId, ch.account_id]);
  if (!r.rowCount) throw new GameError('no_invite', 'No such invite.');
  return { ok: true, crew: 'declined' };
}

export async function leaveCrew(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'leave a crew');
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  await client.query('SELECT id FROM crews WHERE id=$1 FOR UPDATE', [crewId]);   // serialize a concurrent leave/accept
  await client.query('UPDATE crew_logistics_links SET revoked_at=now() WHERE crew_id=$1 AND publisher_account_id=$2 AND revoked_at IS NULL', [crewId, ch.account_id]);
  await client.query("DELETE FROM ux_crew_planning WHERE crew_id=$1 AND account_id=$2 AND kind IN ('readiness','pledge','presence')", [crewId, ch.account_id]);
  await client.query('DELETE FROM crew_members WHERE account_id=$1', [ch.account_id]);
  await settleCrew(client, crewId, ch.account_id);
  bus.emit(`crew:${crewId}`, { type: 'crew_left', who: ch.name });
  return { ok: true, crew: 'left' };
}

// ── KICK — the leader only, and never themselves (leaving is how a leader steps down). ──
export async function kickMember(ch: CharacterRecord, targetCharacterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'kick crew members');
  const cleanTargetId = rejectNul(targetCharacterId, 'no_target', 'No such member.');
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  const crew = (await client.query('SELECT * FROM crews WHERE id=$1 FOR UPDATE', [crewId])).rows[0];
  if (!crew) throw new GameError('no_crew', "You're not in a crew.");
  if (crew.leader_account !== ch.account_id) throw new GameError('not_leader', 'Only the boss of the crew can cut a man loose.');
  const t = (await client.query('SELECT id, name, account_id FROM characters WHERE id=$1', [cleanTargetId])).rows[0];
  if (!t) throw new GameError('no_target', 'No such member.');
  if (t.account_id === ch.account_id) throw new GameError('self', 'Leave the crew to step down.');
  const living = (await client.query('SELECT id, name FROM characters WHERE account_id=$1 AND alive LIMIT 1', [t.account_id])).rows[0];
  const targetId = living?.id || t.id;
  const targetName = living?.name || t.name;
  await client.query('UPDATE crew_logistics_links SET revoked_at=now() WHERE crew_id=$1 AND publisher_account_id=$2 AND revoked_at IS NULL', [crewId, t.account_id]);
  await client.query("DELETE FROM ux_crew_planning WHERE crew_id=$1 AND account_id=$2 AND kind IN ('readiness','pledge','presence')", [crewId, t.account_id]);
  const r = await client.query('DELETE FROM crew_members WHERE crew_id=$1 AND account_id=$2', [crewId, t.account_id]);
  if (!r.rowCount) throw new GameError('not_member', `${targetName} isn't in your crew.`);
  await notify(client, targetId, 'crew_kicked', { crew: crew.name }).catch(() => {});
  bus.emit(`crew:${crewId}`, { type: 'crew_kicked', who: targetName });
  return { ok: true, crew: 'kicked', who: targetName };
}

export async function setRecruiting(ch: CharacterRecord, on: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'change crew recruiting');
  if (typeof on !== 'boolean') throw new GameError('bad_request', 'Pass on as true or false.');
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  const crew = (await client.query('SELECT leader_account, name FROM crews WHERE id=$1', [crewId])).rows[0];
  if (!crew) throw new GameError('no_crew', "You're not in a crew.");
  if (crew.leader_account !== ch.account_id) throw new GameError('not_leader', 'Only the boss opens the crew to new blood.');
  const flag = on;
  if (flag && String(crew.name || '').startsWith('[AI CREW]') && levelOf(Number(ch.respect)) < CREW.MIN_LEVEL) {
    throw new GameError('level', `Reach Level ${CREW.MIN_LEVEL} before opening your starter crew to recruits.`);
  }
  await client.query('UPDATE crews SET recruiting=$2, recruiting_at = CASE WHEN $2 THEN now() ELSE recruiting_at END WHERE id=$1', [crewId, flag]);
  if (!flag) {
    await client.query("DELETE FROM crew_invites WHERE crew_id=$1 AND from_name='The City'", [crewId]);
  }
  return { ok: true, crew: flag ? 'recruiting' : 'closed' };
}

export async function requestJoin(ch: CharacterRecord, crewId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'request to join a crew');
  const cleanCrewId = rejectNul(crewId, 'gone', 'That crew no longer exists.');
  if (await crewIdOf(client, ch.account_id)) throw new GameError('in_crew', 'Leave your current crew first.');
  const crew = (await client.query('SELECT id, name, leader_account, recruiting FROM crews WHERE id=$1 FOR UPDATE', [cleanCrewId])).rows[0];
  if (!crew) throw new GameError('gone', 'That crew no longer exists.');
  if (!crew.recruiting) throw new GameError('closed', "That crew isn't taking requests.");
  const n = Number((await client.query('SELECT COUNT(*) n FROM crew_members WHERE crew_id=$1', [cleanCrewId])).rows[0].n);
  if (n >= CREW.MAX_MEMBERS) throw new GameError('full', 'That crew is full.');
  const cutoff = inviteCutoff();
  await client.query('DELETE FROM crew_requests WHERE crew_id=$1 AND at < $2', [cleanCrewId, cutoff]);
  const dup = (await client.query('SELECT 1 FROM crew_requests WHERE crew_id=$1 AND account_id=$2 AND at >= $3', [cleanCrewId, ch.account_id, cutoff])).rows[0];
  if (dup) throw new GameError('already', "You've already asked to join.");
  await client.query('INSERT INTO crew_requests (crew_id, account_id, from_name) VALUES ($1,$2,$3)', [cleanCrewId, ch.account_id, ch.name]);
  const boss = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [crew.leader_account])).rows[0];
  if (boss) await notifyOnce(client, boss.id, 'crew_request', { from: ch.name, crewId: cleanCrewId }).catch(() => {});
  return { ok: true, crew: 'requested', to: crew.name };
}

export async function acceptRequest(ch: CharacterRecord, targetCharacterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'accept crew requests');
  const cleanTargetId = rejectNul(targetCharacterId, 'no_request', 'No such player.');
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  const crew = (await client.query('SELECT * FROM crews WHERE id=$1 FOR UPDATE', [crewId])).rows[0];
  if (!crew) throw new GameError('no_crew', "You're not in a crew.");
  if (crew.leader_account !== ch.account_id) throw new GameError('not_leader', 'Only the boss lets a man in.');
  if (await crewHasBleedingMember(client, crewId)) {
    throw new GameError('bleeding', 'Cannot add crew members while a crewmate is actively bleeding out.');
  }
  const t = (await client.query('SELECT id, name, account_id FROM characters WHERE id=$1', [cleanTargetId])).rows[0];
  if (!t) throw new GameError('no_request', 'No such player.');
  const targetBleeding = (await client.query(
    `SELECT 1 FROM characters c JOIN bleed_outs bo ON bo.victim_id = c.id AND bo.status='bleeding'
      WHERE c.account_id=$1 AND c.alive LIMIT 1`,
    [t.account_id],
  )).rows[0];
  if (targetBleeding) {
    throw new GameError('bleeding', 'Cannot accept a player into the crew while they are actively bleeding out.');
  }
  const req = (await client.query('SELECT from_name FROM crew_requests WHERE crew_id=$1 AND account_id=$2 AND at >= $3', [crewId, t.account_id, inviteCutoff()])).rows[0];
  if (!req) throw new GameError('no_request', 'No such request.');
  const living = (await client.query('SELECT id, name FROM characters WHERE account_id=$1 AND alive LIMIT 1', [t.account_id])).rows[0];
  const targetId = living?.id || t.id;
  const targetName = living?.name || t.name;
  if (await crewIdOf(client, t.account_id)) { await client.query('DELETE FROM crew_requests WHERE account_id=$1', [t.account_id]); throw new GameError('has_crew', `${targetName} already found a crew.`); }
  const n = Number((await client.query('SELECT COUNT(*) n FROM crew_members WHERE crew_id=$1', [crewId])).rows[0].n);
  if (n >= CREW.MAX_MEMBERS) throw new GameError('full', 'Your crew is full.');
  await client.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3)', [crewId, t.account_id, targetName]);
  await scaleCrewObjectiveForMembers(client, crewId, n + 1);
  await client.query('DELETE FROM crew_targets WHERE crew_id=$1 AND target_account=$2', [crewId, t.account_id]);
  await clearPendingCrewOffers(client, t.account_id);   // one crew — drop all their asks and invites
  await notify(client, targetId, 'crew_accepted', { crew: crew.name }).catch(() => {});
  bus.emit(`crew:${crewId}`, { type: 'crew_joined', who: targetName });
  return { ok: true, crew: 'took_in', who: targetName };
}

export async function declineRequest(ch: CharacterRecord, targetCharacterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'decline crew requests');
  const cleanTargetId = rejectNul(targetCharacterId, 'no_request', 'No such player.');
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  const crew = (await client.query('SELECT leader_account FROM crews WHERE id=$1', [crewId])).rows[0];
  if (!crew) throw new GameError('no_crew', "You're not in a crew.");
  if (crew.leader_account !== ch.account_id) throw new GameError('not_leader', 'Only the boss turns a man away.');
  const t = (await client.query('SELECT account_id FROM characters WHERE id=$1', [cleanTargetId])).rows[0];
  if (!t) throw new GameError('no_request', 'No such player.');
  const r = await client.query('DELETE FROM crew_requests WHERE crew_id=$1 AND account_id=$2', [crewId, t.account_id]);
  if (!r.rowCount) throw new GameError('no_request', 'No such request.');
  return { ok: true, crew: 'turned_away' };
}

async function settleCrew(client: PoolClientLike, crewId: DomainValue, leftAccount: DomainValue) {
  const crew = (await client.query('SELECT leader_account, name FROM crews WHERE id=$1', [crewId])).rows[0];
  const rest = (await client.query(
    `SELECT cm.account_id
       FROM crew_members cm
       LEFT JOIN account_persistent ap ON ap.account_id = cm.account_id
       LEFT JOIN accounts a ON a.id = cm.account_id
      WHERE cm.crew_id=$1
      ORDER BY CASE WHEN COALESCE(ap.agent_flag, false) THEN 1 ELSE 0 END ASC,
               CASE WHEN COALESCE(a.auth_subject, '') LIKE 'house_agent:%' THEN 1 ELSE 0 END ASC,
               cm.joined_at ASC,
               cm.account_id ASC`,
    [crewId],
  )).rows;
  let dissolve = !rest.length;
  if (!dissolve && crew && String(crew.name || '').startsWith('[AI CREW]')) {
    const humanLeft = (await client.query(
      `SELECT 1 FROM crew_members cm
         LEFT JOIN account_persistent ap ON ap.account_id = cm.account_id
         LEFT JOIN accounts a ON a.id = cm.account_id
        WHERE cm.crew_id=$1
          AND NOT COALESCE(ap.agent_flag, false)
          AND COALESCE(a.auth_subject, '') NOT LIKE 'house_agent:%'
        LIMIT 1`,
      [crewId],
    )).rows[0];
    if (!humanLeft) dissolve = true;
  }
  if (dissolve) {
    await client.query('UPDATE crew_logistics_links SET revoked_at=now() WHERE crew_id=$1 AND revoked_at IS NULL', [crewId]);
    await client.query('DELETE FROM crew_members WHERE crew_id=$1', [crewId]);
    await client.query('DELETE FROM crews WHERE id=$1', [crewId]);
    await client.query('DELETE FROM crew_invites WHERE crew_id=$1', [crewId]);
    await client.query('DELETE FROM crew_requests WHERE crew_id=$1', [crewId]);
    await client.query('DELETE FROM crew_objectives WHERE crew_id=$1', [crewId]);
    await client.query('DELETE FROM crew_objective_progress WHERE crew_id=$1', [crewId]);
    await client.query('DELETE FROM crew_targets WHERE crew_id=$1', [crewId]);
    await client.query('DELETE FROM ux_crew_planning WHERE crew_id=$1', [crewId]);
    await client.query('DELETE FROM ux_crew_community WHERE crew_id=$1', [crewId]);
    return;
  }
  if (crew && crew.leader_account === leftAccount)
    await client.query('UPDATE crews SET leader_account=$2 WHERE id=$1', [crewId, rest[0].account_id]);
}

// ── THE BOARD — your crew (members with live public state), plus pending invites both directions.
export async function crewBoard(ch: CharacterRecord, client: Queryable, { limit }: DomainValue = {}) {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) throw new TypeError('Invalid crew board limit');
  const bounded = limit !== undefined;
  const truncated: DomainValue = { invites: false, members: false, requests: false, objectiveContributions: false };
  const cutoff = inviteCutoff();
  const crewId = await crewIdOf(client, ch.account_id);
  let invited = (await client.query(
    `SELECT ci.crew_id, ci.from_name, cr.name AS crew_name FROM crew_invites ci
       JOIN crews cr ON cr.id=ci.crew_id WHERE ci.account_id=$1 AND ci.at >= $2 ORDER BY ci.at DESC`
       + (bounded ? ',ci.crew_id LIMIT $3' : ''), bounded ? [ch.account_id, cutoff, limit + 1] : [ch.account_id, cutoff])).rows;
  if (bounded) { truncated.invites = invited.length > limit; invited = invited.slice(0, limit); }
  const counts = new Map<DomainValue, DomainValue>();
  if (invited.length) {
    const ids = invited.map((row: DomainValue) => row.crew_id);
    const counted = bounded
      ? await client.query(`SELECT crew_id, COUNT(*) n FROM crew_members WHERE crew_id IN (${ids.map((_: DomainValue, index: DomainValue) => `$${index + 1}`).join(',')}) GROUP BY crew_id`, ids)
      : await client.query('SELECT crew_id, COUNT(*) n FROM crew_members GROUP BY crew_id');
    for (const row of counted.rows)
      counts.set(row.crew_id, Number(row.n));
  }
  const invites = invited.map((r: DomainValue) => ({ crewId: r.crew_id, name: r.crew_name, from: r.from_name, members: counts.get(r.crew_id) || 0 }));
  const autoinvite = !ch.crew_autoinvite_opt_out;
  const aiStarterAvailable = !crewId && !ch.is_npc;
  if (!crewId) return { crew: null, invites, autoinvite, aiStarterAvailable, maxMembers: CREW.MAX_MEMBERS, minLevel: CREW.MIN_LEVEL, nameMax: CREW.NAME_MAX, bringOne: CREW.BRING_ONE,
    ...(bounded ? { truncated } : {}) };

  const crew = (await client.query('SELECT * FROM crews WHERE id=$1', [crewId])).rows[0];
  if (!crew) return { crew: null, invites, autoinvite, aiStarterAvailable: !ch.is_npc, maxMembers: CREW.MAX_MEMBERS, minLevel: CREW.MIN_LEVEL, nameMax: CREW.NAME_MAX, bringOne: CREW.BRING_ONE,
    ...(bounded ? { truncated } : {}) };
  const objectivesDone = Number((await client.query(
    'SELECT COUNT(*) n FROM crew_objectives WHERE crew_id=$1 AND done', [crewId],
  )).rows[0].n);
  const objectivesTotal = Math.max(objectivesDone, Number(crew.objectives_total || 0));
  const crewRank = crewRankOf(objectivesTotal);
  const intel = await playerIntelMap(client, ch.account_id);
  let mem = (await client.query(
    `SELECT cm.account_id, cm.name AS snap, cm.joined_at, c.id AS char_id, c.name,
            gm.gang_id, g.name AS gang_name, COALESCE(ap.agent_flag, false) AS agent_flag
       FROM crew_members cm
       LEFT JOIN characters c ON c.account_id=cm.account_id AND c.alive
       LEFT JOIN account_persistent ap ON ap.account_id=cm.account_id
       LEFT JOIN gang_members gm ON gm.character_id=c.id
       LEFT JOIN gangs g ON g.id=gm.gang_id
      WHERE cm.crew_id=$1 ORDER BY cm.joined_at, cm.account_id`
      + (bounded ? ' LIMIT $2' : ''), bounded ? [crewId, limit + 1] : [crewId])).rows;
  if (bounded) { truncated.members = mem.length > limit; mem = mem.slice(0, limit); }
  const fallbackCharIds = new Map<DomainValue, DomainValue>();
  for (const m of mem) {
    if (!m.char_id) {
      const dead = (await client.query('SELECT id FROM characters WHERE account_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1', [m.account_id])).rows[0];
      if (dead) fallbackCharIds.set(m.account_id, dead.id);
    }
  }
  const members = mem.map((m: DomainValue) => {
    const isMe = m.account_id === ch.account_id;
    const seen: DomainValue = intel.get(m.char_id);
    const loc = isMe ? ch.loc : seen?.loc;
    return {
      characterId: m.char_id || fallbackCharIds.get(m.account_id) || null,
      name: isMe ? ch.name : seen?.name || m.name || m.snap,
      level: isMe ? levelOf(Number(ch.respect)) : seen?.level ?? null,
      district: loc || null, districtName: loc ? districtName(loc) : null,
      observedAt: isMe ? null : seen?.observedAt || null,
      source: isMe ? 'self' : seen?.source || null,
      sourceName: isMe ? null : seen?.sourceName || null,
      family: isMe ? m.gang_name || null : null,
      leader: m.account_id === crew.leader_account,
      isAgent: !!m.agent_flag,
      isMe,
    };
  });
  const pending = bounded
    ? Number((await client.query('SELECT COUNT(*) n FROM crew_invites WHERE crew_id=$1 AND at >= $2', [crewId, cutoff])).rows[0].n)
    : (await client.query('SELECT account_id, from_name FROM crew_invites WHERE crew_id=$1 AND at >= $2 ORDER BY at DESC', [crewId, cutoff])).rows.length;
  let requestRows = (await client.query(
    `SELECT c.id AS char_id, COALESCE(c.name, cr.from_name) AS name, c.respect
       FROM crew_requests cr LEFT JOIN characters c ON c.account_id=cr.account_id AND c.alive
      WHERE cr.crew_id=$1 AND cr.at >= $2 ORDER BY cr.at DESC`
      + (bounded ? ',cr.account_id LIMIT $3' : ''), bounded ? [crewId, cutoff, limit + 1] : [crewId, cutoff])).rows;
  if (bounded) { truncated.requests = requestRows.length > limit; requestRows = requestRows.slice(0, limit); }
  const requests = requestRows.map((r: DomainValue) => ({ characterId: r.char_id || null, name: r.name, level: r.respect != null ? levelOf(Number(r.respect)) : null }));
  const target = await crewTargetOf(client, crewId);   // THE CREW HIT — the shared mark, if the leader called one
  const objective = await crewObjective(client, crewId, ch.account_id, limit);   // THE CREW OBJECTIVE — the weekly shared goal
  if (bounded) { truncated.objectiveContributions = objective.truncated; delete objective.truncated; }
  return {
    crew: { id: crewId, name: crew.name, isAiStarter: String(crew.name || '').startsWith('[AI CREW]'), leader: crew.leader_account === ch.account_id, members, pending,
      recruiting: !!crew.recruiting, requests, target, objective, objectivesDone, objectivesTotal, crewRank },
    invites, autoinvite, aiStarterAvailable: false, maxMembers: CREW.MAX_MEMBERS, minLevel: CREW.MIN_LEVEL, nameMax: CREW.NAME_MAX, bringOne: CREW.BRING_ONE,
    ...(bounded ? { truncated } : {}),
  };
}

// ── THE CREW HIT (step two) — the leader calls a shared target the whole crew rallies a contract
const BKINDS = new Set(['kill', 'hospitalize']);
export async function setCrewTarget(ch: CharacterRecord, name: DomainValue, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'call crew targets');
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  const crew = (await client.query('SELECT leader_account FROM crews WHERE id=$1', [crewId])).rows[0];
  if (!crew) throw new GameError('no_crew', "You're not in a crew.");
  if (crew.leader_account !== ch.account_id) throw new GameError('not_leader', 'Only the boss of the crew calls the target.');
  const k = kind == null ? 'kill' : rejectNul(kind, 'kind', "A hit is 'kill' or 'hospitalize'.").trim();
  if (!BKINDS.has(k)) throw new GameError('kind', "A hit is 'kill' or 'hospitalize'.");
  const who = rejectNul(name, 'name', 'Invalid target name.').trim();
  if (!who) throw new GameError('name', 'Name the mark.');
  const t = (await client.query('SELECT id, name, account_id FROM characters WHERE name=$1 AND alive AND NOT is_npc', [who])).rows[0];
  if (!t) throw new GameError('no_target', 'Nobody by that name on the streets.');
  if (t.account_id === ch.account_id) throw new GameError('self', "You can't call a hit on yourself.");
  const tcrew = await crewIdOf(client, t.account_id);
  if (tcrew === crewId) throw new GameError('crew', "They run with your crew. Not them.");
  await client.query('DELETE FROM crew_targets WHERE crew_id=$1', [crewId]);   // one target at a time
  await client.query('INSERT INTO crew_targets (crew_id, target_account, target_name, kind, set_by) VALUES ($1,$2,$3,$4,$5)',
    [crewId, t.account_id, t.name, k, ch.account_id]);
  bus.emit(`crew:${crewId}`, { type: 'crew_target', who: ch.name, target: t.name, kind: k });
  return { ok: true, crew: 'target', target: t.name, kind: k };
}

export async function clearCrewTarget(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'clear crew targets');
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  const crew = (await client.query('SELECT leader_account FROM crews WHERE id=$1', [crewId])).rows[0];
  if (!crew) throw new GameError('no_crew', "You're not in a crew.");
  if (crew.leader_account !== ch.account_id) throw new GameError('not_leader', 'Only the boss calls it off.');
  await client.query('DELETE FROM crew_targets WHERE crew_id=$1', [crewId]);
  return { ok: true, crew: 'target_cleared' };
}

async function crewTargetOf(client: Queryable, crewId: DomainValue) {
  const tg = (await client.query('SELECT * FROM crew_targets WHERE crew_id=$1', [crewId])).rows[0];
  if (!tg) return null;
  const live = (await client.query('SELECT id, name FROM characters WHERE account_id=$1 AND alive AND NOT is_npc', [tg.target_account])).rows[0];
  let pot = 0;
  if (live) {
    const b = (await client.query('SELECT amount FROM bounties WHERE target_character=$1 AND kind=$2', [live.id, tg.kind])).rows[0];
    pot = b ? Number(b.amount) : 0;
  }
  return { name: live?.name || tg.target_name, kind: tg.kind, characterId: live?.id || null, alive: !!live, pot };
}

export async function crewLeaderboard(pool: DbPool, limit = 20) {
  const crews = (await pool.query('SELECT id, name FROM crews')).rows;
  if (!crews.length) return { crews: [] };
  const mem = (await pool.query(
    `SELECT cm.crew_id, COALESCE(ap.kills,0) kills, COALESCE(ap.agent_flag, false) AS is_agent
       FROM crew_members cm
       LEFT JOIN account_persistent ap ON ap.account_id = cm.account_id`)).rows;
  const agg = new Map<DomainValue, { kills: number; members: number; humans: number }>();
  for (const m of mem) {
    const a = agg.get(m.crew_id) || { kills: 0, members: 0, humans: 0 };
    a.members += 1;
    if (!m.is_agent) {
      a.humans += 1;
      a.kills += Number(m.kills);
    }
    agg.set(m.crew_id, a);
  }
  return {
    crews: crews
      .filter((c: DomainValue) => (agg.get(c.id)?.humans || 0) > 0)
      .map((c: DomainValue) => ({ name: c.name, kills: agg.get(c.id)?.kills || 0, members: agg.get(c.id)?.members || 0 }))
      .sort((a: DomainValue, b: DomainValue) => b.kills - a.kills || b.members - a.members).slice(0, limit),
  };
}

// ── THE CREW OBJECTIVE — the weekly shared goal (bumped by a crewmate's own play in game.js

function crewObjectiveRewardFor(lvl = 1, objectivesDone = 0) {
  if (objectivesDone < 2) return CREW.OBJECTIVE.REWARD;
  const lvlBonus = Math.max(0, lvl - 10) * 400;
  const streakBonus = Math.max(0, objectivesDone - 1) * 2500;
  return CREW.OBJECTIVE.REWARD + Math.min(20000, lvlBonus + streakBonus);
}

async function crewObjective(client: Queryable, crewId: DomainValue, accountId: DomainValue, limit: DomainValue) {
  const week = weekOf();
  const row = (await client.query('SELECT kind, target, progress, done FROM crew_objectives WHERE crew_id=$1 AND week=$2', [crewId, week])).rows[0];
  const crewRow = (await client.query('SELECT pivot_week, pivoted_kind FROM crews WHERE id=$1', [crewId])).rows[0];
  const members = Number((await client.query('SELECT COUNT(*) n FROM crew_members WHERE crew_id=$1', [crewId])).rows[0].n) || 1;
  const drawn = crewObjectiveOf(crewId, week, members);
  const pivoted = crewRow && Number(crewRow.pivot_week) === week && crewRow.pivoted_kind ? String(crewRow.pivoted_kind) : null;
  const pivotedMeta = pivoted ? CREW.OBJECTIVE.KINDS.find((k: DomainValue) => k.id === pivoted) : null;
  const kind = row?.kind || (pivotedMeta ? pivotedMeta.id : drawn.kind);
  const target = row ? Number(row.target) : (pivotedMeta ? Number(pivotedMeta.base) * Math.max(1, members) : drawn.target);
  const progress = row ? Number(row.progress) : 0;
  const done = !!row?.done;
  let contrib = (await client.query(
    `SELECT p.account_id, p.n, p.claimed, COALESCE(c.name, cm.name) AS name
       FROM crew_objective_progress p
       JOIN crew_members cm ON cm.crew_id=p.crew_id AND cm.account_id=p.account_id
       LEFT JOIN characters c ON c.account_id=p.account_id AND c.alive
      WHERE p.crew_id=$1 AND p.week=$2 ORDER BY p.n DESC`
      + (limit === undefined ? '' : ',p.account_id LIMIT $3'), limit === undefined ? [crewId, week] : [crewId, week, limit + 1])).rows;
  const truncated = limit !== undefined && contrib.length > limit;
  if (limit !== undefined) contrib = contrib.slice(0, limit);
  const mine = limit === undefined ? contrib.find((r: DomainValue) => r.account_id === accountId)
    : (await client.query('SELECT n,claimed FROM crew_objective_progress WHERE crew_id=$1 AND week=$2 AND account_id=$3', [crewId, week, accountId])).rows[0];
  const weekClaimed = !!mine?.claimed || !!(await client.query(
    'SELECT 1 FROM crew_objective_claims WHERE account_id=$1 AND week=$2',
    [accountId, week],
  )).rows[0];
  const objectivesDone = Number((await client.query(
    'SELECT COUNT(*) n FROM crew_objectives WHERE crew_id=$1 AND done', [crewId],
  )).rows[0].n);
  const callerRow = (await client.query('SELECT respect FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
  const callerLvl = callerRow ? levelOf(Number(callerRow.respect || 0)) : 1;
  const apRow = (await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  const isAgent = !!apRow?.agent_flag;
  const effectiveReward = crewObjectiveRewardFor(callerLvl, objectivesDone);
  const meta: DomainValue = CREW.OBJECTIVE.KINDS.find((k: DomainValue) => k.id === kind) || {};
  return {
    kind, label: meta.label || kind, unit: meta.unit || '', target, progress,
    pct: target ? Math.min(100, Math.round(progress / target * 100)) : 0,
    done, reward: isAgent ? 0 : effectiveReward,
    mine: mine ? Number(mine.n) : 0,
    claimed: weekClaimed,
    claimable: !isAgent && done && !!mine && !weekClaimed,   // you must have contributed to claim (a progress row exists)
    contributions: contrib.map((r: DomainValue) => ({ name: r.name, n: Number(r.n), claimed: !!r.claimed })),
    pivotedThisWeek: Number(crewRow?.pivot_week || 0) === week,
    ...(limit === undefined ? {} : { truncated }),
  };
}

export async function claimObjective(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'collect crew objective payouts');
  assertStreetActor(ch, { msgs: {
    jailed: 'No collecting crew objective payouts from lockup.',
    hosp: "You're laid up under the Doc's care.",
    safe: 'Surface from the safehouse before collecting crew objective payouts.',
    witpro: 'No collecting crew objective payouts under witness protection.',
  } });
  if (h.acct?.agent_flag) throw new GameError('agent', 'Agent accounts do not draw the crew cut.');
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  const week = weekOf();
  const alreadyClaimedThisWeek = (await client.query(
    'SELECT 1 FROM crew_objective_claims WHERE account_id=$1 AND week=$2 UNION ALL SELECT 1 FROM crew_objective_progress WHERE account_id=$1 AND week=$2 AND claimed LIMIT 1',
    [ch.account_id, week],
  )).rows[0];
  if (alreadyClaimedThisWeek) {
    throw new GameError('claimed', 'You already collected your crew objective cut this week.');
  }
  const obj = (await client.query('SELECT done FROM crew_objectives WHERE crew_id=$1 AND week=$2 FOR UPDATE', [crewId, week])).rows[0];
  if (!obj || !obj.done) throw new GameError('not_done', "The week's job isn't cracked yet.");
  const claim = await client.query(
    'UPDATE crew_objective_progress SET claimed=true WHERE crew_id=$1 AND week=$2 AND account_id=$3 AND NOT claimed RETURNING n',
    [crewId, week, ch.account_id]);
  if (!claim.rowCount) {
    const has = (await client.query('SELECT claimed FROM crew_objective_progress WHERE crew_id=$1 AND week=$2 AND account_id=$3', [crewId, week, ch.account_id])).rows[0];
    if (!has) throw new GameError('no_share', "You didn't work this week's job — no cut to collect.");
    throw new GameError('claimed', "You already collected your cut this week.");
  }
  const acctLatch = await client.query(
    'INSERT INTO crew_objective_claims (account_id, week, crew_id) VALUES ($1,$2,$3) ON CONFLICT (account_id, week) DO NOTHING RETURNING account_id',
    [ch.account_id, week, crewId],
  );
  if (!acctLatch.rowCount) {
    throw new GameError('claimed', 'You already collected your crew objective cut this week.');
  }
  const objectivesDone = Number((await client.query(
    'SELECT COUNT(*) n FROM crew_objectives WHERE crew_id=$1 AND done', [crewId],
  )).rows[0].n);
  const reward = crewObjectiveRewardFor(levelOf(Number(ch.respect || 0)), objectivesDone);
  ch.cash = Number(ch.cash) + reward;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: reward, reason: 'crew:objective' });
  return { ok: true, crew: 'objective_claimed', reward };
}

export async function sweepCrewInvites(pool: DbPool) {
  const cut = new Date(Date.now() - CREW.INVITE_TTL_MS);
  const r = await pool.query('DELETE FROM crew_invites WHERE at < $1', [cut]);
  const q = await pool.query('DELETE FROM crew_requests WHERE at < $1', [cut]);   // join requests share the TTL
  return { swept: (r.rowCount || 0) + (q.rowCount || 0) };
}

export async function pivotCrewObjective(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, _h?: ActionContext) {
  assertNotInHole(ch, 'pivot the crew objective');
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  const crew = (await client.query('SELECT * FROM crews WHERE id=$1 FOR UPDATE', [crewId])).rows[0];
  if (!crew) throw new GameError('no_crew', "You're not in a crew.");
  if (crew.leader_account !== ch.account_id) throw new GameError('not_leader', 'Only the crew boss can pivot the weekly objective.');
  const kind = String(typeof body === 'string' ? body : (body?.kind || '')).trim();
  if (kind !== 'crimes' && kind !== 'earn') throw new GameError('bad_kind', "Pivot the crew objective to 'crimes' or 'earn'.");
  const week = weekOf();
  if (Number(crew.pivot_week || 0) === week) throw new GameError('already_pivoted', 'Your crew has already pivoted its objective this week.');
  const curObj = (await client.query('SELECT kind, target, progress, done FROM crew_objectives WHERE crew_id=$1 AND week=$2 FOR UPDATE', [crewId, week])).rows[0];
  if (curObj?.done) throw new GameError('already_done', "This week's objective is already completed.");
  const members = Number((await client.query('SELECT COUNT(*) n FROM crew_members WHERE crew_id=$1', [crewId])).rows[0].n) || 1;
  const drawn = crewObjectiveOf(crewId, week, members);
  const curKind = curObj?.kind || drawn.kind;
  if (curKind === kind) throw new GameError('same', "That's already your crew's objective this week.");
  const meta: DomainValue = CREW.OBJECTIVE.KINDS.find((k: DomainValue) => k.id === kind) || {};
  const target = Number(meta.base || drawn.base || 10) * Math.max(1, members);
  await client.query('DELETE FROM crew_objective_progress WHERE crew_id=$1 AND week=$2', [crewId, week]);
  if (curObj) {
    await client.query('UPDATE crew_objectives SET kind=$3, target=$4, progress=0, done=false WHERE crew_id=$1 AND week=$2', [crewId, week, kind, target]);
  } else {
    await client.query('INSERT INTO crew_objectives (crew_id, week, kind, target, progress, done) VALUES ($1,$2,$3,$4,0,false)', [crewId, week, kind, target]);
  }
  await client.query('UPDATE crews SET pivot_week=$2, pivoted_kind=$3 WHERE id=$1', [crewId, week, kind]);
  return { ok: true, op: 'crew_pivot', crewId, week, kind, label: meta.label || kind, target };
}

export async function sapHegemonTurf(ch: CharacterRecord, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'sap turf');
  assertStreetActor(ch, { msgs: {
    jailed: 'No sapping turf from lockup.',
    hosp: "You're laid up under the Doc's care.",
    safe: "Can't sap turf while hiding in a safehouse.",
    witpro: "You're in witness protection — no running ops against turf.",
  } });
  const distId = String(districtId || ch.loc || '').trim();
  if (!DISTRICTS.some((d: DomainValue) => d.id === distId)) throw new GameError('bad_district', 'No such district.');
  if (ch.loc !== distId) {
    throw new GameError('district', `Travel to ${districtName(distId)} before sapping their garrison.`, { district: distId });
  }
  const sapCdMs = Number(process.env.CREW_SAP_CD_MS ?? 5 * 60 * 1000);
  const sapCool = sapCdMs > 0 ? coolLeft(ch.sap_at) : 0;
  if (sapCool) {
    throw new GameError('cooldown', `Your crew is lying low — ready to sap again in ${coolWait(sapCool)}.`, { cooldownSeconds: sapCool });
  }
  const crewId = await crewIdOf(client, ch.account_id);
  if (!crewId) throw new GameError('no_crew', "You're not in a crew.");
  const memberCount = Number((await client.query('SELECT COUNT(*) n FROM crew_members WHERE crew_id=$1', [crewId])).rows[0].n);
  if (memberCount < 2) throw new GameError('crew_short', 'Sapping hegemon turf takes a crew of at least 2 players.');
  if (Number(ch.energy) < 10) throw new GameError('energy', 'Sapping turf takes 10 energy.');
  if (Number(ch.nerve) < 4) throw new GameError('nerve', 'Sapping turf takes 4 nerve.');
  if (Number(ch.ammo) < 20) throw new GameError('ammo', 'Sapping turf takes 20 rounds of ammo.');
  const d = (await client.query('SELECT * FROM districts WHERE id=$1 FOR UPDATE', [distId])).rows[0];
  if (!d || !d.holder_gang) throw new GameError('unheld', 'No family holds that district.');
  if (h.owned?.gangId && d.holder_gang === h.owned.gangId) throw new GameError('own_family', "You don't sap your own family's garrison.");
  if (h.owned?.gangId && d.holder_gang && d.holder_gang !== h.owned.gangId
    && await pactActive(client, h.owned.gangId, d.holder_gang)) {
    throw new GameError('pact', 'A sworn family treaty bars sapping their garrison — break the pact first.');
  }
  if (d.contest_until && new Date(d.contest_until) > new Date()) {
    throw new GameError('contested', 'A turf contest is already live in that district — let the war settle it.');
  }
  const hegemonCount = Number((await client.query('SELECT COUNT(*) n FROM districts WHERE holder_gang=$1', [d.holder_gang])).rows[0].n);
  if (hegemonCount < 3) throw new GameError('not_hegemon', 'Crew sapping only targets hegemon families holding 3 or more districts.');
  const beforeGarrison = Math.floor(Number(d.garrison || 0));
  const afterGarrison = Math.max(Number(M3.SEIZE_BASE), Math.floor(beforeGarrison * 0.95));
  const shaved = Math.max(0, beforeGarrison - afterGarrison);
  if (shaved <= 0) {
    throw new GameError('floor', 'That garrison is already down to the bare floor — nothing left to sap.');
  }
  ch.energy = Number(ch.energy) - 10;
  ch.nerve = Number(ch.nerve) - 4;
  ch.ammo = Number(ch.ammo) - 20;
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: -20, reason: 'family:sap', counterparty: d.holder_gang });
  await client.query('UPDATE districts SET garrison=$2 WHERE id=$1', [distId, afterGarrison]);
  if (sapCdMs > 0) {
    const nextSap = new Date(Date.now() + sapCdMs);
    await client.query('UPDATE characters SET sap_at=$2 WHERE id=$1', [ch.id, nextSap]);
    ch.sap_at = nextSap;
  }
  const respectGained = gainRespect(h, ch, 15);
  return {
    ok: true,
    op: 'crew_sap',
    district: distId,
    holderGang: d.holder_gang,
    garrisonBefore: beforeGarrison,
    garrisonAfter: afterGarrison,
    shaved,
    respectGained,
  };
}

// ── D1: STARTER CREW OFFER (consent-preserving, opt-out, no auto-join, no AI seats) ─────────────
export async function setCrewAutoinvite(ch: CharacterRecord, on: DomainValue, client: PoolClientLike) {
  assertNotInHole(ch, 'change crew invite preferences');
  if (typeof on !== 'boolean') throw new GameError('bad_request', 'Pass on as true or false.');
  const optOut = !on;
  await client.query('UPDATE characters SET crew_autoinvite_opt_out=$2 WHERE id=$1', [ch.id, optOut]);
  ch.crew_autoinvite_opt_out = optOut;
  return { ok: true, autoinvite: !optOut };
}

export async function offerStarterCrew(pool: Queryable, accountId: DomainValue) {
  const ch = (await pool.query(
    `SELECT c.id, c.account_id, c.respect, c.crew_autoinvite_opt_out, c.is_npc, ap.agent_flag
       FROM characters c
       JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.account_id = $1 AND c.alive
      LIMIT 1`,
    [accountId],
  )).rows[0];
  if (!ch || ch.is_npc || ch.agent_flag || ch.crew_autoinvite_opt_out) return { offered: 0, crews: [] };
  const myLvl = levelOf(Number(ch.respect || 0));
  if (myLvl < CREW.STARTER_LVL) return { offered: 0, crews: [] };
  if (await crewIdOf(pool, accountId)) return { offered: 0, crews: [] };
  const cutoff = inviteCutoff();
  await pool.query('DELETE FROM crew_invites WHERE account_id=$1 AND at < $2', [accountId, cutoff]);
  const hasPending = (await pool.query('SELECT 1 FROM crew_invites WHERE account_id=$1 AND at >= $2 LIMIT 1', [accountId, cutoff])).rows[0];
  if (hasPending) return { offered: 0, crews: [] };

  const rows = (await pool.query(
    `SELECT cr.id, cr.name, cm.account_id, c.respect
       FROM crews cr
       JOIN crew_members cm ON cm.crew_id = cr.id
       LEFT JOIN characters c ON c.account_id = cm.account_id AND c.alive
      WHERE cr.recruiting = true
        AND NOT EXISTS (SELECT 1 FROM crew_targets ct WHERE ct.crew_id = cr.id AND ct.target_account = $1)
        AND NOT EXISTS (
          SELECT 1 FROM crew_members cm2
            JOIN vendettas v ON v.expires_at > now()
             AND ((v.avenger_account = cm2.account_id AND v.target_account = $1)
               OR (v.avenger_account = $1 AND v.target_account = cm2.account_id))
           WHERE cm2.crew_id = cr.id
        )`,
    [accountId],
  )).rows;
  if (!rows.length) return { offered: 0, crews: [] };

  const byCrew = new Map<string, { id: string; name: string; levels: number[] }>();
  for (const r of rows) {
    const id = String(r.id);
    let entry = byCrew.get(id);
    if (!entry) {
      entry = { id, name: String(r.name), levels: [] };
      byCrew.set(id, entry);
    }
    entry.levels.push(levelOf(Number(r.respect || 0)));
  }

  const matched = [...byCrew.values()]
    .filter((c) => c.levels.length > 0 && c.levels.length < CREW.MAX_MEMBERS)
    .map((c) => {
      const avgLvl = c.levels.reduce((a, b) => a + b, 0) / c.levels.length;
      return { id: c.id, name: c.name, members: c.levels.length, diff: Math.abs(avgLvl - myLvl) };
    })
    .filter((c) => c.diff <= CREW.STARTER_BAND)
    .sort((a, b) => a.diff - b.diff || b.members - a.members || a.id.localeCompare(b.id))
    .slice(0, 3);

  const offeredCrews: string[] = [];
  for (const c of matched) {
    const ins = await pool.query(
      `INSERT INTO crew_invites (crew_id, account_id, from_name)
       SELECT $1, $2, $3
        WHERE (SELECT COUNT(*) FROM crew_invites WHERE crew_id=$1 AND at >= $4) < $5
          AND NOT EXISTS (SELECT 1 FROM crew_targets WHERE crew_id=$1 AND target_account=$2)
       ON CONFLICT DO NOTHING`,
      [c.id, accountId, 'The City', cutoff, CREW.MAX_MEMBERS],
    );
    if (ins.rowCount) {
      offeredCrews.push(c.id);
      await notifyOnce(pool as PoolClientLike, ch.id, 'crew_invite', { from: 'The City', crewId: c.id, crew: c.name }).catch(() => {});
    }
  }
  return { offered: offeredCrews.length, crews: offeredCrews };
}

// ── D1b: OPT-IN LABELLED [AI CREW] STARTER PACK FALLBACK (cold-start safety net) ──────────────
export async function joinAiStarterCrew(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertNotInHole(ch, 'form a starter crew');
  if (ch.is_npc || h?.acct?.agent_flag) throw new GameError('no', 'Starter AI crews are for solo human players.');
  if (await crewIdOf(client, ch.account_id)) throw new GameError('in_crew', 'You already run with a crew.');
  const baseTag = `[AI CREW] ${cleanText(ch.name).trim().slice(0, 10) || 'Pack'}`;
  let name = baseTag.slice(0, CREW.NAME_MAX);
  const clash = (await client.query('SELECT id FROM crews WHERE name=$1', [name])).rows[0];
  if (clash) name = `[AI CREW] ${uid().slice(0, 8)}`;
  const id = uid();
  await client.query('INSERT INTO crews (id, name, leader_account, recruiting) VALUES ($1,$2,$3,false)', [id, name, ch.account_id]);
  await client.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3)', [id, ch.account_id, ch.name]);
  const agents = (await client.query(
    `SELECT c.account_id, c.name
       FROM characters c
       JOIN accounts a ON a.id = c.account_id
       JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.alive AND ap.agent_flag AND NOT c.is_npc
        AND a.auth_provider = 'agent' AND a.auth_subject LIKE 'house_agent:%'
        AND NOT EXISTS (SELECT 1 FROM crew_members cm WHERE cm.account_id = c.account_id)
      ORDER BY c.respect ASC
      LIMIT 2
      FOR UPDATE OF c SKIP LOCKED`,
  )).rows;
  let aiMembers = 0;
  for (const ag of agents) {
    const ins = await client.query(
      'INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [id, ag.account_id, ag.name],
    );
    if (ins.rowCount) {
      aiMembers += 1;
    }
  }
  await clearPendingCrewOffers(client, ch.account_id);
  return {
    ok: true,
    op: 'ai_starter_crew',
    id,
    name,
    isAiStarter: true,
    members: 1 + aiMembers,
    aiMembers,
    max: CREW.MAX_MEMBERS,
  };
}

export { crewBoard as myCrew };
