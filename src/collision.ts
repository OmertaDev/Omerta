import type { CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE COLLISION — last-known places of people you have met or heard about.
import { DISCOVERY, levelOf, districtName, priceBlock } from './rules.ts';
import { playerIntelMap } from './playerintel.ts';

export async function collisionBoard(client: PoolClientLike, ch: CharacterRecord, onlineIds: DomainValue = []) {
  const you = { district: ch.loc || null, districtName: ch.loc ? districtName(ch.loc) : null };
  const myLevel = levelOf(Number(ch.respect));
  const intel = await playerIntelMap(client, ch.account_id);
  const ids = [...intel.keys()].filter((id: DomainValue) => id !== ch.id);
  const humans = ids.length ? (await client.query(
    `SELECT c.id FROM characters c JOIN account_persistent a ON a.account_id = c.account_id
      WHERE c.alive AND NOT c.is_npc AND NOT a.agent_flag
        AND c.id IN (${ids.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',')})`, ids)).rows : [];
  const cards = humans.map((r: DomainValue) => intel.get(r.id)).map((seen: DomainValue) => ({
    id: seen.id, name: seen.name, level: seen.level ?? null,
    district: seen.loc ?? null, districtName: seen.loc ? districtName(seen.loc) : null,
    observedAt: seen.observedAt, learnedAt: seen.learnedAt,
    source: seen.source, sourceName: seen.sourceName,
    gangTag: null, hasCrew: null, wanted: null, sameFamily: null, online: null,
  }));
  const closest = (a: DomainValue, b: DomainValue) => Math.abs((a.level ?? myLevel) - myLevel) - Math.abs((b.level ?? myLevel) - myLevel);
  const here = ch.loc ? cards.filter((r: DomainValue) => r.district === ch.loc).sort(closest).slice(0, 12) : [];
  const nearby = cards.filter((r: DomainValue) => r.district !== ch.loc && r.level != null && Math.abs(r.level - myLevel) <= DISCOVERY.BAND)
    .sort(closest).slice(0, 8);
  const byDistrict = new Map<DomainValue, DomainValue>();
  for (const r of cards) {
    if (!r.district || r.district === ch.loc) continue;
    const group = byDistrict.get(r.district) || { district: r.district, districtName: r.districtName,
      count: 0, observedAt: r.observedAt };
    group.count += 1;
    if (new Date(r.observedAt) > new Date(group.observedAt)) group.observedAt = r.observedAt;
    byDistrict.set(r.district, group);
  }
  const hotDistricts = [...byDistrict.values()].sort((a: DomainValue, b: DomainValue) => b.count - a.count).slice(0, 6);

  const now = Date.now();
  let convoysRollingHere = 0;
  let openRetainersHere = 0;
  let openB2bHere = 0;
  let recentDistrictChat1h = 0;
  let freightLandedBlock = 0;
  let drugDealtBlock = 0;
  if (ch.loc) {
    convoysRollingHere = Number((await client.query(
      "SELECT COUNT(*)::int AS n FROM convoys WHERE status='transit' AND arrives_at > $2 AND (origin=$1 OR destination=$1)",
      [ch.loc, new Date(now)],
    )).rows[0]?.n || 0);
    openRetainersHere = Number((await client.query(
      "SELECT COUNT(*)::int AS n FROM agent_retainers WHERE status='open' AND target_agent_account IS NULL AND district=$1",
      [ch.loc],
    )).rows[0]?.n || 0);
    openB2bHere = Number((await client.query(
      "SELECT COUNT(*)::int AS n FROM business_b2b_orders WHERE status='open' AND district=$1",
      [ch.loc],
    )).rows[0]?.n || 0);
    recentDistrictChat1h = Number((await client.query(
      'SELECT COUNT(*)::int AS n FROM chat_messages WHERE channel=$1 AND at > $2',
      [`district:${ch.loc}`, new Date(now - 3600 * 1000)],
    )).rows[0]?.n || 0);
    const pulseRow = (await client.query(
      'SELECT freight_landed, drug_dealt FROM district_pulse WHERE district=$1 AND price_block=$2',
      [ch.loc, priceBlock(now)],
    )).rows[0];
    freightLandedBlock = Number(pulseRow?.freight_landed || 0);
    drugDealtBlock = Number(pulseRow?.drug_dealt || 0);
  }
  const districtPulse = {
    district: ch.loc || null,
    convoysRollingHere,
    openRetainersHere,
    openB2bHere,
    recentDistrictChat1h,
    freightLandedBlock,
    drugDealtBlock,
  };

  return { onlineNow: 0, here, nearby, hotDistricts, you, districtPulse };
}
