import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE ROLODEX — people you have met or heard about, using what you last learned.
import { DISCOVERY, CREW, levelOf, districtName } from './rules.ts';
import { playerIntelMap } from './playerintel.ts';
import { openLfgRecruits } from './optin-directory.ts';

export async function discoveryBoard(ch: CharacterRecord, client: PoolClientLike, onlineIds: DomainValue = [], filters: DomainValue = {}) {
  const district = filters.district || null;
  const nofam = !!filters.nofam;
  const onlineOnly = !!filters.online;
  const myLevel = levelOf(Number(ch.respect));
  const myCrew = (await client.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [ch.account_id])).rows[0]?.crew_id || null;
  const intel = await playerIntelMap(client, ch.account_id);
  const ids = [...intel.keys()].filter((id: DomainValue) => id !== ch.id);
  const humans = ids.length ? (await client.query(
    `SELECT c.id FROM characters c JOIN account_persistent a ON a.account_id=c.account_id
      WHERE c.alive AND NOT c.is_npc AND NOT a.agent_flag
        AND c.id IN (${ids.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',')})`, ids)).rows : [];
  const now = Date.now();
  const cards = humans.map((r: DomainValue) => intel.get(r.id)).map((seen: DomainValue) => ({
    id: seen.id, name: seen.name, level: seen.level ?? null,
    district: seen.loc ?? null, districtName: seen.loc ? districtName(seen.loc) : null,
    observedAt: seen.observedAt, learnedAt: seen.learnedAt,
    source: seen.source, sourceName: seen.sourceName,
    gangTag: null,
    lfg: seen.lfg === true && new Date(seen.lfgAt).getTime() + DISCOVERY.LFG_TTL_MS > now ? true : null,
    ...(seen.lfgAt ? { lfgAt: seen.lfgAt } : {}),
    hasCrew: null, online: null, seekingMentor: null, vouches: null,
  })).filter((r: DomainValue) => (!district || r.district === district) && !nofam && !onlineOnly);
  const peers = cards.filter((r: DomainValue) => r.level != null && Math.abs(r.level - myLevel) <= DISCOVERY.BAND)
    .sort((a: DomainValue, b: DomainValue) => Math.abs(a.level - myLevel) - Math.abs(b.level - myLevel))
    .slice(0, DISCOVERY.LIMIT);
  const newcomers = [...cards].sort((a: DomainValue, b: DomainValue) => new Date(b.learnedAt).getTime() - new Date(a.learnedAt).getTime())
    .slice(0, DISCOVERY.LIMIT);
  const looking = cards.filter((r: DomainValue) => r.lfg && r.level != null && Math.abs(r.level - myLevel) <= DISCOVERY.BAND)
    .sort((a: DomainValue, b: DomainValue) => new Date(b.lfgAt).getTime() - new Date(a.lfgAt).getTime()).slice(0, DISCOVERY.LIMIT);

  const crewRows = (await client.query(
    `SELECT cr.id, cr.name, cm.account_id FROM crews cr
       JOIN crew_members cm ON cm.crew_id = cr.id WHERE cr.recruiting`)).rows;
  const byCrew = new Map<DomainValue, DomainValue>();
  for (const r of crewRows) {
    if (r.id === myCrew) continue;
    const crew = byCrew.get(r.id) || { id: r.id, name: r.name, members: 0, minLevel: null, maxLevel: null };
    crew.members += 1;
    byCrew.set(r.id, crew);
  }
  const crews = [...byCrew.values()].filter((r: DomainValue) => r.members < CREW.MAX_MEMBERS)
    .sort((a: DomainValue, b: DomainValue) => b.members - a.members).slice(0, DISCOVERY.LIMIT);
  const openRecruits = await openLfgRecruits(client, ch);
  return {
    me: { level: myLevel, lfg: !!ch.lfg, inCrew: !!myCrew, band: DISCOVERY.BAND, crewMax: CREW.MAX_MEMBERS },
    filters: { district, nofam, online: onlineOnly },
    looking, peers, newcomers, crews, openRecruits,
  };
}
export async function setLfg(ch: CharacterRecord, on: DomainValue, client: PoolClientLike, h: ActionContext) {
  const flag = !!on;
  await client.query('UPDATE characters SET lfg=$2, lfg_at = CASE WHEN $2 THEN now() ELSE lfg_at END WHERE id=$1', [ch.id, flag]);
  return { ok: true, discovery: flag ? 'looking' : 'not_looking', lfg: flag };
}
