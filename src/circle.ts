import type { AccountPersistentRecord, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE CIRCLE — the ambient stream of the people you KNOW (the connective tissue the social layer lacked).
import { playerIntelMap } from './playerintel.ts';
import { circleHighlights } from './circle-highlights.ts';

export async function circleAccounts(client: PoolClientLike, meAccount: DomainValue) {
  const rel = new Map<DomainValue, DomainValue>();   // account → relation label (never includes ME)
  const add = (acct: AccountPersistentRecord, label: DomainValue) => { if (acct && acct !== meAccount && !rel.has(acct)) rel.set(acct, label); };
  const mine = (await client.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [meAccount])).rows[0];
  if (mine) for (const r of (await client.query('SELECT account_id FROM crew_members WHERE crew_id=$1', [mine.crew_id])).rows) add(r.account_id, 'crew');
  const mentor = (await client.query('SELECT mentor_account FROM mentorships WHERE protege_account=$1', [meAccount])).rows[0];
  if (mentor) add(mentor.mentor_account, 'mentor');
  for (const r of (await client.query('SELECT protege_account FROM mentorships WHERE mentor_account=$1', [meAccount])).rows) add(r.protege_account, 'protégé');
  for (const r of (await client.query(
    'SELECT account_a, account_b FROM dynasty_marriages WHERE accepted AND (account_a=$1 OR account_b=$1)', [meAccount])).rows) {
    add(r.account_a === meAccount ? r.account_b : r.account_a, 'spouse');
  }
  return rel;
}

export async function circleBoard(client: PoolClientLike, ch: CharacterRecord, online: DomainValue) {
  const me = ch.account_id;
  const rel = await circleAccounts(client, me);
  if (!rel.size) return { people: [], feed: [], highlights: await circleHighlights(client, ch), empty: true };
  const intel = await playerIntelMap(client, me);
  const accts = [...rel.keys()];
  const inList = accts.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');

  const chars = (await client.query(
    `SELECT id, account_id, name
       FROM characters WHERE account_id IN (${inList}) AND alive`, accts)).rows;
  const people = chars.map((c: DomainValue) => {
    const seen: DomainValue = intel.get(c.id);
    return {
      charId: c.id,
      name: seen?.name || c.name, level: seen?.level ?? null,
      district: seen?.loc ?? null, relation: rel.get(c.account_id),
      observedAt: seen?.observedAt || null, source: seen?.source || null,
      sourceName: seen?.sourceName || null,
      online: null, jailed: null, hospital: null, wanted: null,
    };
  }).sort((a: DomainValue, b: DomainValue) => (b.level ?? -1) - (a.level ?? -1));

  const inA = accts.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
  const inB = accts.map((_: DomainValue, i: DomainValue) => `$${accts.length + i + 1}`).join(',');
  const kills = (await client.query(
    `SELECT k.killer_account, k.victim_account, k.victim_name, k.at,
            kc.name AS killer_name
       FROM kill_log k
       LEFT JOIN characters kc ON kc.account_id=k.killer_account AND kc.alive
      WHERE (k.killer_account IN (${inA}) OR k.victim_account IN (${inB}))
      ORDER BY k.at DESC LIMIT 20`, [...accts, ...accts])).rows;
  const feed = kills.map((k: DomainValue) => {
    const killerIn = rel.get(k.killer_account), victimIn = rel.get(k.victim_account);
    return {
      at: k.at,
      who: killerIn ? (k.killer_name || 'someone in your circle') : k.victim_name,
      relation: killerIn || victimIn,
      kind: killerIn ? 'whacked' : 'fell',
      other: killerIn ? k.victim_name : (k.killer_name || 'someone'),
    };
  });
  return { people, feed, highlights: await circleHighlights(client, ch, accts) };
}
