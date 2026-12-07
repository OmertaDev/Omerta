import type { DomainValue, PoolClientLike, Queryable } from './types.ts';
// TONIGHT IN THE CITY (omerta-first-contact-and-events-design.md, MOVE 2) — the live-events aggregator.
import crypto from 'node:crypto';
import { megaMonumentAt } from './rules.ts';
import { primeTimeSummary } from './primetime.ts';   // events.js → primetime.js → game.js is acyclic (game.js imports neither)

const secsTo = (ts: DomainValue) => Math.max(0, Math.floor((new Date(ts).getTime() - Date.now()) / 1000));

export async function recordEventResult(client: PoolClientLike, { kind, icon, headline, winnerName = null, pool = 0, detail = {} }: DomainValue) {
  await client.query(
    'INSERT INTO event_results (id, kind, icon, headline, winner_name, pool, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [crypto.randomUUID(), kind, icon, String(headline).slice(0, 200), winnerName, Math.round(Number(pool) || 0), JSON.stringify(detail || {})]);
}

export async function resultsBoard(client: Queryable, limit = 12) {
  const rows = (await client.query(
    'SELECT kind, icon, headline, winner_name, pool, resolved_at FROM event_results ORDER BY resolved_at DESC LIMIT $1', [limit])).rows;
  return rows.map((r: DomainValue) => ({
    kind: r.kind, icon: r.icon, headline: r.headline, winner: r.winner_name,
    pool: Number(r.pool) || 0, agoSeconds: Math.max(0, Math.floor((Date.now() - new Date(r.resolved_at).getTime()) / 1000)),
  }));
}

export async function cityEventBoard(client: Queryable) {
  const events: DomainValue[] = [];
  const q = (sql: DomainValue) => client.query(sql).then((r: DomainValue) => r.rows).catch(() => []);

  for (const b of await q("SELECT id, a_name, b_name, resolves_at FROM boxing_bouts WHERE status='booked' AND resolves_at > now() ORDER BY resolves_at LIMIT 4")) {
    events.push({ kind: 'boxing', icon: '🥊', title: 'Main Event',
      subtitle: `${b.a_name} vs ${b.b_name} — bet the card`, closesSeconds: secsTo(b.resolves_at), tab: 'boxing' });
  }
  for (const t of await q("SELECT id, pool, resolves_at FROM poker_tournaments WHERE status='open' AND resolves_at > now() ORDER BY resolves_at LIMIT 2")) {
    events.push({ kind: 'poker', icon: '🃏', title: 'Poker Tournament',
      subtitle: `$${Number(t.pool || 0).toLocaleString()} pool — buy in at the Den`, closesSeconds: secsTo(t.resolves_at), tab: 'den' });
  }
  for (const g of await q("SELECT id, pool, resolves_at FROM grand_prix WHERE status='open' AND resolves_at > now() ORDER BY resolves_at LIMIT 2")) {
    events.push({ kind: 'grandprix', icon: '🏁', title: 'The Grand Prix',
      subtitle: `$${Number(g.pool || 0).toLocaleString()} pool — enter a car`, closesSeconds: secsTo(g.resolves_at), tab: 'races' });
  }
  for (const s of await q("SELECT id, pool, resolves_at FROM stakes_races WHERE status='open' AND resolves_at > now() ORDER BY resolves_at LIMIT 2")) {
    events.push({ kind: 'stakes', icon: '🐎', title: 'The Stakes',
      subtitle: `$${Number(s.pool || 0).toLocaleString()} pool — run a racer`, closesSeconds: secsTo(s.resolves_at), tab: 'stable' });
  }
  for (const f of await q("SELECT id, pool, resolves_at FROM futurities WHERE status='open' AND resolves_at > now() ORDER BY resolves_at LIMIT 2")) {
    events.push({ kind: 'futurity', icon: '🎠', title: 'The Futurity',
      subtitle: `$${Number(f.pool || 0).toLocaleString()} on the field — bet a runner`, closesSeconds: secsTo(f.resolves_at), tab: 'stable' });
  }
  events.sort((a: DomainValue, b: DomainValue) => a.closesSeconds - b.closesSeconds);

  const mp = (await q("SELECT monument, seq, target, progress FROM megaprojects WHERE status='building' LIMIT 1"))[0];
  if (mp) {
    const mon = megaMonumentAt(Number(mp.seq));
    const target = Number(mp.target) || 1, progress = Number(mp.progress) || 0;
    events.push({ kind: 'megaproject', icon: '🏛', title: mon?.name || 'The Monument',
      subtitle: 'the city is building it — chip in', progress: Math.min(1, progress / target),
      pct: Math.round((progress / target) * 100), tab: 'city' });
  }

  const jp = Math.floor(Number((await client.query('SELECT jackpot FROM den_volume WHERE id=1')).rows[0]?.jackpot || 0));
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

  return { events, daily, primetime: pt, marqueeClock };
}
