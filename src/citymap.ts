import type { CharacterRecord, DomainRow, DomainValue, PoolClientLike } from './types.ts';
// THE MAP — the visible, shared, contested world in one read. Mafia IS territory, and turf was the
import { DISTRICTS, districtNeighbours, worldNpcOf, liberationCost,
  territoryTypeOf, territoryTierOf, SOV, M3, seasonPhaseOf, dayOf } from './rules.ts';
import * as S from './social/gangs.ts';
import * as World from './world.ts';

export async function cityMap(client: PoolClientLike, ch: CharacterRecord, myGangId: DomainValue = null) {
  // ── one flat query per control table, joined in JS (the /v1/gangs pg-mem precedent) ──
  const dr = (await client.query(
    'SELECT id, holder_gang, garrison, npc_holder, watch_hour, contest_until FROM districts')).rows;
  const gangs = new Map<DomainValue, DomainValue>();
  for (const g of (await client.query('SELECT id, name, tag, treasury FROM gangs')).rows) gangs.set(g.id, g);
  const rackets = new Map<DomainValue, DomainValue>();
  for (const r of (await client.query('SELECT district_id, owner_gang, tier, kind FROM territory_rackets')).rows) rackets.set(r.district_id, r);
  const sovs = new Map<DomainValue, DomainValue>();
  for (const s of (await client.query('SELECT district_id, gang_id, tier FROM sov_structures')).rows) sovs.set(s.district_id, s);
  const bidCounts = new Map<DomainValue, DomainValue>();
  for (const b of (await client.query('SELECT district_id FROM district_bids')).rows)
    bidCounts.set(b.district_id, (bidCounts.get(b.district_id) || 0) + 1);
  const deedCounts = new Map<DomainValue, DomainValue>();
  for (const dd of (await client.query('SELECT district FROM street_deeds')).rows)
    deedCounts.set(dd.district, (deedCounts.get(dd.district) || 0) + 1);
  const myDeed = (await client.query('SELECT name, district FROM street_deeds WHERE account_id=$1', [ch.account_id])).rows[0] || null;

  const now = Date.now();
  const districts: DomainValue[] = [];
  const held: DomainRow = {};   // gangId -> count of core districts held (the power ranking basis)
  for (const cat of DISTRICTS) {
    const d = dr.find((x: DomainValue) => x.id === cat.id) || { id: cat.id };
    const holderGang = d.holder_gang ? gangs.get(d.holder_gang) : null;
    if (d.holder_gang) held[d.holder_gang] = (held[d.holder_gang] || 0) + 1;
    const tile: DomainValue = {
      id: cat.id, name: cat.name || cat.id, perk: cat.perk,
      neighbours: districtNeighbours(cat.id),
      garrison: Math.floor(Number(d.garrison || 0)),
      holder: holderGang ? { gangId: d.holder_gang, name: holderGang.name, tag: holderGang.tag, mine: d.holder_gang === myGangId } : null,
      occupier: null, contest: null, watch: null, racket: null, sov: null,
      state: 'open',
      deeds: deedCounts.get(cat.id) || 0,
      myDeed: myDeed && myDeed.district === cat.id ? myDeed.name : null,
    };
    if (d.npc_holder) {
      const fx = worldNpcOf(d.npc_holder);
      const frac = await World.outfitStrengthFrac(client, fx);
      tile.occupier = { npc: d.npc_holder, name: fx?.name || d.npc_holder, strengthPct: Math.round(frac * 100),
        liberationCost: liberationCost(fx, frac) };
      tile.state = 'occupied';
    }
    if (d.holder_gang) {
      tile.watch = { hour: d.watch_hour == null ? null : Number(d.watch_hour),
        windowH: M3.WATCH_WINDOW_H, open: S.onWatch(d) };
      tile.state = tile.holder.mine ? 'mine' : 'held';
      try {
        tile.claimFloor = (await S.turfQuote(client, { respect: 0 }, d, null)).cost;
      } catch { tile.claimFloor = null; }   // a level-gated quote is not a price this viewer can be shown
    }
    if (d.contest_until && new Date(d.contest_until).getTime() > now) {
      tile.contest = { families: bidCounts.get(cat.id) || 0,
        resolvesSeconds: Math.max(0, Math.round((new Date(d.contest_until).getTime() - now) / 1000)) };
      tile.state = 'contested';
    }
    const rk = rackets.get(cat.id);
    if (rk) {
      const ty = territoryTypeOf(rk.kind), tr = territoryTierOf(rk.tier);
      const rg = gangs.get(rk.owner_gang);
      tile.racket = { kind: rk.kind, typeName: ty.name, tier: Number(rk.tier), tierName: tr?.name || null,
        ownerTag: rg?.tag || null };
    }
    const sv = sovs.get(cat.id);
    if (sv) {
      const sg = gangs.get(sv.gang_id);
      tile.sov = { tier: Number(sv.tier), name: SOV.TIERS[Number(sv.tier) - 1]?.name || null, ownerTag: sg?.tag || null };
    }
    districts.push(tile);
  }

  const powers = Object.entries(held)
    .map(([gid, count]: DomainValue) => { const g = gangs.get(gid); return { gangId: gid, name: g?.name || '—', tag: g?.tag || null, districts: count, treasury: Math.floor(Number(g?.treasury || 0)), mine: gid === myGangId }; })
    .sort((a: DomainValue, b: DomainValue) => b.districts - a.districts || b.treasury - a.treasury)
    .slice(0, 8);

  const phase = seasonPhaseOf(dayOf());
  return {
    districts, powers,
    season: { id: phase.id, name: phase.name, reckoning: phase.id === 'reckoning' },
    mine: { gangId: myGangId, districts: myGangId ? (held[myGangId] || 0) : 0 },
    deed: myDeed ? { name: myDeed.name, district: myDeed.district } : null, // your street, for the map header
    total: DISTRICTS.length,
  };
}
