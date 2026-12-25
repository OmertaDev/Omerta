import type { DomainValue } from './types.ts';
// THE CITY WIRE — the organic-marketing loop. For a mafia game the community lives on Discord, and

import { art } from './rules.ts';
import { isRemoteBusEvent } from './cluster.ts';

const hasStr = (v: DomainValue) => typeof v === 'string' && v.trim().length > 0;
const hasVal = (v: DomainValue) => v !== null && v !== undefined && !(typeof v === 'number' && Number.isNaN(v)) && String(v).trim().length > 0;

const WIRE: DomainValue = {
  kill: (e: DomainValue) => (hasStr(e.by) && hasStr(e.victim))
    ? (e.by.startsWith('a ') ? `☠️ **${e.victim}** was found dead in the gutter — ${e.by} did the job.`
      : `☠️ **${e.by}** put **${e.victim}** in the ground.`)
    : null,
  sacked: (e: DomainValue) => (hasStr(e.by) && hasStr(e.on) && hasStr(e.front))
    ? `🏢 **${e.by}** whacked **${e.on}** and seized their ${e.front}.` : null,
  scandal: (e: DomainValue) => (hasStr(e.killer) && hasStr(e.victim))
    ? `🔪 **${e.killer}** murdered their own in-law, **${e.victim}** — the families will not forget it.` : null,
  vendetta_settled: (e: DomainValue) => (hasStr(e.by) && hasStr(e.for) && hasStr(e.on))
    ? `🩸 **${e.by}** settled the blood feud, avenging **${e.for}** on **${e.on}**.` : null,
  family_war_declared: (e: DomainValue) => (hasStr(e.who) && hasStr(e.family))
    ? `⚔️ **${e.who}** declared WAR on the **${e.family}** family.` : null,
  family_war_won: (e: DomainValue) => (hasStr(e.who) && hasStr(e.family))
    ? `🏴 **${e.who}** crushed the **${e.family}** family and took the spoils.` : null,
  ticker_ballot: (e: DomainValue) => hasStr(e.ticker) ? (e.decidedBy === 'chamber'
    ? (hasVal(e.votes) ? `📈 The Commission set the day's buy: **${e.ticker}** (${e.votes} ${e.votes === 1 ? 'family' : 'families'} voted).` : null)
    : `📈 The chamber was silent — the day's buy defaults to **${e.ticker}**.`) : null,
  frontier_seized: (e: DomainValue) => hasStr(e.npc)
    ? (hasStr(e.gang) ? `🌆 The **${e.gang}** family routed ${art(e.npc)} and planted their flag.`
      : `🌆 ${art(e.npc, 'The')} was routed on the frontier.`)
    : null,
  megaproject_complete: (e: DomainValue) => (hasStr(e.monument) && hasStr(e.architect))
    ? `🏛️ The city raised **${e.monument}** — its architect: **${e.architect}**. It stands forever.` : null,
  first_claimed: (e: DomainValue) => (hasStr(e.first) && hasStr(e.who))
    ? `🏆 **${e.who}** is the FIRST in this city to earn *${e.first}* — nobody can take it now.` : null,
  limited_run: (e: DomainValue) => (hasStr(e.name || e.run) && hasStr(e.who) && hasVal(e.serial) && hasVal(e.cap))
    ? `🚗 **${e.who}** boosted *${e.name || e.run}* — number ${e.serial} of ${e.cap}. Only ${e.cap} will ever exist.` : null,
  run_melted: (e: DomainValue) => (hasStr(e.name || e.run) && (e.serial == null || hasVal(e.serial)))
    ? `🔥 *${e.name || e.run}*${e.serial != null ? ` number ${e.serial}` : ''} went to the smelter. ${e.cap - 1 >= 0 ? 'One fewer in the world, forever.' : ''}` : null,
  commissioned: (e: DomainValue) => (hasStr(e.piece) && hasStr(e.who) && hasVal(e.serial))
    ? `✦ **${e.who}** had *${e.piece}* made — number ${e.serial}.` : null,
  shipment_gone: (e: DomainValue) => (hasStr(e.district) && hasStr(e.who))
    ? `📦 The day's shipment is gone. **${e.who}** took the last of it off the ${e.district}.` : null,
  sov_built: (e: DomainValue) => (hasStr(e.gang) && hasStr(e.district))
    ? `🏰 The **${e.gang}** family raised a stronghold over ${e.district}.` : null,
  breakout: (e: DomainValue) => (hasVal(e.crew) && e.crew > 1) ? `🚨 ${e.crew} inmates went over the wall together — a jailbreak.`
    : `🚨 Somebody went over the wall — a prison break.`,
  boxing_title_fight: (e: DomainValue) => hasStr(e.card) ? `🥊 Title fight announced: **${e.card}**.` : null,
  boxing_main_result: (e: DomainValue) => (hasStr(e.card) && hasStr(e.winner))
    ? `🥊 Main event (${e.card}): **${e.winner}** took the decision${e.belt ? ' and the belt' : ''}.` : null,
  gp_result: (e: DomainValue) => (hasStr(e.winner) && hasVal(e.pool))
    ? `🏁 Grand Prix checkered flag: **${e.winner}** swept the $${Number(e.pool).toLocaleString()} pool.` : null,
  stakes_result: (e: DomainValue) => (hasStr(e.winner) && hasVal(e.pool))
    ? `🐎 Stakes winner at the wire: **${e.winner}** took the $${Number(e.pool).toLocaleString()} purse.` : null,
  ring_big_pot: (e: DomainValue) => (hasStr(e.winner) && hasVal(e.pot))
    ? `🃏 High-stakes Ring Poker at Neon Mile: **${e.winner}** dragged a $${Number(e.pot).toLocaleString()} pot.` : null,
  speakeasy_standover: (e: DomainValue) => (e.won && hasStr(e.by) && hasStr(e.at))
    ? `🥃 **${e.by}** shook down **${e.at}**${hasStr(e.from) ? ` (${e.from}'s room)` : ''}.` : null,
  welsher: (e: DomainValue) => (hasStr(e.who) && hasStr(e.by))
    ? `💸 **${e.who}** welshed on **${e.by}**'s paper — marked WANTED across the city.` : null,
  loan_bounty: (e: DomainValue) => (hasStr(e.by) && hasStr(e.on) && hasVal(e.amount))
    ? `🎯 **${e.by}** put **${e.on}**'s defaulted loan paper onto Wet Work ($${Number(e.amount).toLocaleString()} ${e.kind || 'kill'} contract).` : null,
  immortal_loot: (e: DomainValue) => (hasStr(e.item) && hasStr(e.who))
    ? `🔥 **${e.who}** went loud and pulled an IMMORTAL drop: *${e.item}* — permanent street legend.` : null,
};

const MAX_PER_WINDOW = 20;      // at most 20 posts …
const WINDOW_MS = 10 * 60 * 1000; // … per 10 minutes
let bucket: DomainValue[] = [];

let deliver = async (url: DomainValue, content: DomainValue) => {
  try {
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000), body: JSON.stringify({ content }) });
  } catch { /* best-effort: a down webhook must never affect gameplay */ }
};
export function __setDeliver(fn: DomainValue) { deliver = fn; }

export function cityWireLine(ev: DomainValue) {
  if (!ev || typeof ev.type !== 'string') return null;
  const fmt = WIRE[ev.type];
  if (!fmt) return null;
  try {
    const line = fmt(ev.payload || ev);
    if (typeof line !== 'string' || !line.trim()) return null;
    return line;
  } catch { return null; }
}

export function postCityWire(ev: DomainValue) {
  if (isRemoteBusEvent(ev)) return;           // only the originating API replica posts to Discord
  const url = process.env.CITY_WIRE_WEBHOOK_URL;
  if (!url) return;                          // dormant by default
  const line = cityWireLine(ev);
  if (!line) return;                          // not a highlight
  const now = Date.now();
  bucket = bucket.filter((t: DomainValue) => now - t < WINDOW_MS);
  if (bucket.length >= MAX_PER_WINDOW) return; // throttled — drop the overflow
  bucket.push(now);
  deliver(url, line);                          // fire-and-forget
}
