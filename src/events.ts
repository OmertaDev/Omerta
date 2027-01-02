import type { DomainValue, PoolClientLike, Queryable } from './types.ts';
// TONIGHT IN THE CITY (omerta-first-contact-and-events-design.md, MOVE 2) — the live-events aggregator.
import crypto from 'node:crypto';
import { HEIST_ASYNC_TTL_MS, HEIST_PLAN_TTL_MS, cityEventOf, cityLawEventOf, dayOf, districtName, heistJobOf, megaMonumentAt } from './rules.ts';
import { primeTimeSummary } from './primetime.ts';   // events.js → primetime.js → game.js is acyclic (game.js imports neither)
import { cityPaperBoard } from './arena.ts';

const secsTo = (ts: DomainValue) => Math.max(0, Math.floor((new Date(ts).getTime() - Date.now()) / 1000));

export async function recordEventResult(client: PoolClientLike, { kind, icon, headline, winnerName = null, pool = 0, detail = {} }: DomainValue) {
  await client.query(
    'INSERT INTO event_results (id, kind, icon, headline, winner_name, pool, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [crypto.randomUUID(), kind, icon, String(headline).slice(0, 200), winnerName, Math.round(Number(pool) || 0), JSON.stringify(detail || {})]);
}

const parseDetail = (raw: DomainValue) => {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return typeof raw === 'object' ? raw : null;
};

export async function resultsBoard(client: Queryable, limit = 12) {
  const rows = (await client.query(
    'SELECT kind, icon, headline, winner_name, pool, detail, resolved_at FROM event_results ORDER BY resolved_at DESC LIMIT $1', [limit])).rows;
  return rows.map((r: DomainValue) => ({
    kind: r.kind, icon: r.icon, headline: r.headline, winner: r.winner_name,
    pool: Number(r.pool) || 0, detail: parseDetail(r.detail),
    agoSeconds: Math.max(0, Math.floor((Date.now() - new Date(r.resolved_at).getTime()) / 1000)),
  }));
}

export async function cityEventBoard(client: Queryable) {
  const events: DomainValue[] = [];
  // Only a checked-out transactional PoolClient supports SAVEPOINT; pools and readOnlyClient(pool)
  // execute standalone read queries directly and can fan out concurrently.
  let canSavepoint = typeof (client as DomainValue)?.release === 'function';
  let savepointSeq = 0;
  const runOptional = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    if (!canSavepoint) {
      try { return await fn(); } catch { return fallback; }
    }
    const sp = `sp_city_evt_${++savepointSeq}`;
    let hasSp = false;
    try {
      await client.query(`SAVEPOINT ${sp}`);
      hasSp = true;
    } catch {
      // Not inside a transaction block (25P01) or savepoints unsupported; fall back to direct queries.
      canSavepoint = false;
    }
    try {
      const res = await fn();
      if (hasSp) await client.query(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
      return res;
    } catch {
      if (hasSp) {
        await client.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
        await client.query(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
      }
      return fallback;
    }
  };
  const q = (sql: DomainValue) => runOptional(() => client.query(sql).then((r: DomainValue) => r.rows), []);

  const queries = [
    "SELECT id, a_name, b_name, resolves_at FROM boxing_bouts WHERE status='booked' AND resolves_at > now() ORDER BY resolves_at LIMIT 4",
    "SELECT id, pool, resolves_at FROM poker_tournaments WHERE status='open' AND resolves_at > now() ORDER BY resolves_at LIMIT 2",
    "SELECT id, pool, resolves_at FROM grand_prix WHERE status='open' AND resolves_at > now() ORDER BY resolves_at LIMIT 2",
    "SELECT id, pool, resolves_at FROM stakes_races WHERE status='open' AND resolves_at > now() ORDER BY resolves_at LIMIT 2",
    "SELECT id, pool, resolves_at FROM futurities WHERE status='open' AND resolves_at > now() ORDER BY resolves_at LIMIT 2",
    "SELECT id, contest_until FROM districts WHERE contest_until > now() ORDER BY contest_until LIMIT 3",
    "SELECT name, war_until FROM gangs WHERE war_with IS NOT NULL AND war_until > now() ORDER BY war_until LIMIT 2",
    "SELECT origin, destination, arrives_at FROM convoys WHERE status='transit' AND arrives_at > now() ORDER BY arrives_at LIMIT 2",
    "SELECT job, created_at, COALESCE(async_window, false) AS async_window FROM crew_heists WHERE status='planning' AND ((COALESCE(async_window, false) AND created_at > now() - interval '48 hours') OR (NOT COALESCE(async_window, false) AND created_at > now() - interval '6 hours')) ORDER BY created_at ASC LIMIT 2",
    "SELECT m.district, m.kind, m.closes_at FROM municipal_concessions m WHERE m.closes_at > now() AND m.settled_at IS NULL AND EXISTS (SELECT 1 FROM cash_auction_bids b WHERE b.concession_id = m.id) ORDER BY m.closes_at LIMIT 2",
    "SELECT monument, seq, target, progress FROM megaprojects WHERE status='building' LIMIT 1",
    'SELECT jackpot FROM den_volume WHERE id=1',
  ];
  const isParallelSafe = !canSavepoint && !(client as DomainValue)?.isSingleClient;
  const rowsList: DomainValue[][] = isParallelSafe
    ? await Promise.all(queries.map((sql) => q(sql)))
    : await (async () => {
      const out: DomainValue[][] = [];
      for (const sql of queries) out.push(await q(sql));
      return out;
    })();
  const [
    boxingRows, pokerRows, gpRows, stakesRows, futurityRows,
    districtRows, warRows, convoyRows, heistRows, concessionRows,
    mpRows, jpRows,
  ] = rowsList;

  for (const b of boxingRows) {
    events.push({ kind: 'boxing', icon: '🥊', title: 'Main Event',
      subtitle: `${b.a_name} vs ${b.b_name} — bet the card`, closesSeconds: secsTo(b.resolves_at), tab: 'boxing' });
  }
  for (const t of pokerRows) {
    events.push({ kind: 'poker', icon: '🃏', title: 'Poker Tournament',
      subtitle: `$${Number(t.pool || 0).toLocaleString()} pool — buy in at the Den`, closesSeconds: secsTo(t.resolves_at), tab: 'den' });
  }
  for (const g of gpRows) {
    events.push({ kind: 'grandprix', icon: '🏁', title: 'The Grand Prix',
      subtitle: `$${Number(g.pool || 0).toLocaleString()} pool — enter a car`, closesSeconds: secsTo(g.resolves_at), tab: 'races' });
  }
  for (const s of stakesRows) {
    events.push({ kind: 'stakes', icon: '🐎', title: 'The Stakes',
      subtitle: `$${Number(s.pool || 0).toLocaleString()} pool — run a racer`, closesSeconds: secsTo(s.resolves_at), tab: 'stable' });
  }
  for (const f of futurityRows) {
    events.push({ kind: 'futurity', icon: '🎠', title: 'The Futurity',
      subtitle: `$${Number(f.pool || 0).toLocaleString()} on the field — bet a runner`, closesSeconds: secsTo(f.resolves_at), tab: 'stable' });
  }
  for (const d of districtRows) {
    const closesSeconds = secsTo(d.contest_until);
    if (closesSeconds > 0) {
      events.push({ kind: 'turf_contest', icon: '🗺', title: 'Turf Contest',
        subtitle: `${districtName(d.id)} is contested — sealed stakes closing`, closesSeconds, tab: 'map' });
    }
  }
  for (const w of warRows) {
    const closesSeconds = secsTo(w.war_until);
    if (closesSeconds > 0) {
      events.push({ kind: 'family_war', icon: '⚔', title: 'Syndicate War',
        subtitle: `${w.name} at war on the streets`, closesSeconds, tab: 'family' });
    }
  }
  for (const c of convoyRows) {
    const closesSeconds = secsTo(c.arrives_at);
    if (closesSeconds > 0) {
      events.push({ kind: 'convoy_transit', icon: '🚚', title: 'Freight Convoy Rolling',
        subtitle: `${districtName(c.origin)} → ${districtName(c.destination)} shipment in transit`, closesSeconds, tab: 'scores' });
    }
  }
  for (const h of heistRows) {
    const ttlMs = h.async_window ? HEIST_ASYNC_TTL_MS : HEIST_PLAN_TTL_MS;
    const closesSeconds = secsTo(new Date(h.created_at).getTime() + ttlMs);
    if (closesSeconds > 0) {
      events.push({ kind: 'crew_heist', icon: '🎭', title: 'Crew Heist Forming',
        subtitle: `${heistJobOf(h.job)?.name || h.job} — open seats at Big Scores`, closesSeconds, tab: 'scores' });
    }
  }
  for (const m of concessionRows) {
    const closesSeconds = secsTo(m.closes_at);
    if (closesSeconds > 0) {
      events.push({ kind: 'concession', icon: '🏛', title: 'Charter Auction',
        subtitle: `${districtName(m.district)} ${String(m.kind || '').replace(/_/g, ' ')} under live bidding`, closesSeconds, tab: 'city' });
    }
  }
  events.sort((a: DomainValue, b: DomainValue) => a.closesSeconds - b.closesSeconds);

  const mp = mpRows[0];
  if (mp) {
    const mon = megaMonumentAt(Number(mp.seq));
    const target = Number(mp.target) || 1, progress = Number(mp.progress) || 0;
    events.push({ kind: 'megaproject', icon: '🏛', title: mon?.name || 'The Monument',
      subtitle: 'the city is building it — chip in', progress: Math.min(1, progress / target),
      pct: Math.round((progress / target) * 100), tab: 'city' });
  }

  const jp = Math.floor(Number(jpRows[0]?.jackpot || 0));
  const daily = [
    { kind: 'numbers', icon: '🔢', title: 'The Numbers', jackpot: jp,
      subtitle: `pick 0–999, pays 600:1 — one ticket a day${jp > 0 ? ` · THE VIG POT rides at $${jp.toLocaleString('en-US')}` : ''}`, tab: 'den' },
    { kind: 'track', icon: '🏇', title: 'The Track', subtitle: "today's dogs & ponies — bet the card", tab: 'den' },
    { kind: 'fight', icon: '🥊', title: 'The Weekly Fight', subtitle: 'back a fighter before the bell', tab: 'den' },
  ];

  const pt = primeTimeSummary();
  if (pt.live) events.unshift({ kind: pt.kind, icon: pt.icon, title: pt.title, subtitle: pt.subtitle, closesSeconds: pt.closesSeconds, tab: pt.tab });

  const nowMs = Date.now();
  const minNow = new Date(nowMs).getUTCMinutes() + new Date(nowMs).getUTCSeconds() / 60;
  const openKinds = new Set(events.map((ev: DomainValue) => ev.kind));
  const marqueeSlots = [
    { minuteOfHour: 0, kind: 'grandprix', icon: '🏁', title: 'Top-of-Hour Grand Prix', tab: 'races' },
    { minuteOfHour: 15, kind: 'boxing', icon: '🥊', title: 'Quarter-Hour Main Event Card', tab: 'boxing' },
    { minuteOfHour: 30, kind: 'poker', icon: '🃏', title: 'Half-Hour High-Roller Tourney', tab: 'den' },
    { minuteOfHour: 45, kind: 'futurity', icon: '🎠', title: 'Three-Quarter Futurity & Stakes', tab: 'stable' },
  ];
  const marqueeClock = marqueeSlots.map((slot: { minuteOfHour: number; kind: string; icon: string; title: string; tab: string }) => {
    const diffMin = slot.minuteOfHour >= minNow ? slot.minuteOfHour - minNow : 60 - minNow + slot.minuteOfHour;
    return {
      ...slot,
      nextInSeconds: Math.max(0, Math.round(diffMin * 60)),
      liveOpen: openKinds.has(slot.kind),
    };
  });

  const paper = await runOptional(() => cityPaperBoard(client), null);
  const today = dayOf();
  return { events, daily, primetime: pt, marqueeClock, paper, event: cityEventOf(today), lawEvent: cityLawEventOf(today) };
}
