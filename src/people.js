// ── THE CAST & THE STORY — the interpersonal cohesion layer ──────────────────────────────────────
// The game already REMEMBERS every relationship a street has — rival_events (who moved on you),
// kill_log (the blood between two bloodlines), dynasty_marriages/consiglieri (the alliances),
// contacts (whose number you hold and what you've done for them), vendettas, the bodyguard pair,
// the family roster — but it remembered them into eight separate boards, so a rivalry never read
// as a RELATIONSHIP, only as rows. This module is the one place all of it is read TOGETHER:
//
//   GET /v1/people                       — THE CAST: your nemesis, your spouse, your adviser,
//                                          your family, who you guard and who guards you, the
//                                          contacts you've worked for, the open vendettas
//   GET /v1/people/history/:characterId — THE STORY OF YOU AND THEM: one merged, chronological
//                                          timeline of everything recorded between your bloodline
//                                          and theirs
//
// PURE READS — zero §10.4 surface (nothing moves, nothing is written), no locks beyond the
// caller's own readCharacter. Two rules are load-bearing:
//   * ACCOUNT UUIDs never leave (the rivals/contacts posture) — every party resolves to its
//     bloodline's CURRENT living street, or to a name snapshot when the line is dead.
//   * THE INFO-ECONOMY RULE: the story only surfaces what the game already TOLD both parties.
//     rival_events is recorded only from acts whose notify names the aggressor; kill_log names the
//     killer at the estate; a marriage/divorce/peace offer is mutual by construction; a `met`
//     contact line is a mutual meeting. The `detail` JSONB is deliberately NOT surfaced (it can
//     carry amounts), and nothing here pierces anonymity — the $OMR peek/trace stay the piercers.
import { GameError } from './game.js';
import { marriageOf } from './dynasty.js';
import { FLASHPOINT, flashpointOf, levelOf, districtName } from './rules.js';
import { vouchCounts } from './vouch.js';
import { hasContact } from './contacts.js';
import { playerIntelMap } from './playerintel.js';

// a bloodline's face: its current LIVING street, else the freshest name the record holds
async function faceOf(client, accountId, intel, fallbackName = null) {
  const live = (await client.query(
    'SELECT id, name FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
  if (live) {
    const seen = intel.get(live.id);
    return { id: live.id, name: seen?.name || live.name, level: seen?.level ?? null,
      loc: seen?.loc ?? null, alive: true, observedAt: seen?.observedAt || null,
      source: seen?.source || null, sourceName: seen?.sourceName || null };
  }
  if (fallbackName) return { id: null, name: fallbackName, level: null, loc: null, alive: false };
  const last = (await client.query(
    'SELECT name FROM characters WHERE account_id=$1 ORDER BY created_at DESC LIMIT 1', [accountId])).rows[0];
  return last ? { id: null, name: last.name, level: null, loc: null, alive: false } : null;
}

// the blood ledger between two bloodlines — the feud route's counts, shared here so the nemesis
// card and the history read the same numbers (kill_log accounts are TEXT in this schema)
async function bloodBetween(client, mine, theirs) {
  const ours = Number((await client.query(
    'SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1 AND victim_account=$2', [mine, theirs])).rows[0].n);
  const theirsN = Number((await client.query(
    'SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1 AND victim_account=$2', [theirs, mine])).rows[0].n);
  return { ours, theirs: theirsN, bloodOwed: theirsN - ours };
}

// ── THE CAST ─────────────────────────────────────────────────────────────────────────────────────
export async function peopleBoard(client, ch) {
  const me = ch.account_id;
  const intel = await playerIntelMap(client, me);
  // THE NEMESIS — the bloodline with the most recorded malice against you (the rivals board's #1,
  // re-aggregated here as a top-1 because the enrichment needs the aggressor ACCOUNT internally,
  // which rivalsBoard rightly never returns), enriched with the blood ledger + the vendetta state.
  // Both sides TEXT since THE ACCOUNT-ID UNIFICATION (2026-09-05, schema.sql) — the `$1::uuid`
  // parameter cast that bridged the old UUID column would now fail to parse as `text = uuid`.
  const top = (await client.query(
    `SELECT aggressor_account AS acct, COUNT(*) n, MAX(at) last_at
       FROM rival_events WHERE victim_account = $1
      GROUP BY aggressor_account ORDER BY COUNT(*) DESC, MAX(at) DESC LIMIT 1`, [me])).rows[0] || null;
  let nemesis = null;
  if (top) {
    const blood = await bloodBetween(client, me, top.acct);
    const vend = (await client.query(
      `SELECT avenger_account FROM vendettas
        WHERE ((avenger_account=$1 AND target_account=$2) OR (avenger_account=$2 AND target_account=$1))
          AND expires_at > now()`, [me, top.acct])).rows;
    nemesis = {
      street: await faceOf(client, top.acct, intel), total: Number(top.n), lastAt: top.last_at,
      kills: { ours: blood.ours, theirs: blood.theirs }, bloodOwed: blood.bloodOwed,
      vendetta: { mine: vend.some((v) => v.avenger_account === me),
                  theirs: vend.some((v) => v.avenger_account === top.acct) },
    };
  }
  // THE SPOUSE — the accepted marriage, faced as the other house's current steward
  const m = await marriageOf(client, me);
  const spouseAcct = m ? (m.account_a === me ? m.account_b : m.account_a) : null;
  const spouse = spouseAcct ? {
    street: await faceOf(client, spouseAcct, intel),
    dynasty: (await client.query('SELECT dynasty_name FROM account_persistent WHERE account_id=$1', [spouseAcct])).rows[0]?.dynasty_name || null,
    since: m.created_at,
  } : null;
  // THE CONSIGLIERE — the adviser this dynasty named (accepted), and how many houses I counsel
  const adv = (await client.query(
    'SELECT adviser_account FROM consiglieri WHERE dynasty_account=$1 AND accepted', [me])).rows[0];
  const consigliere = adv ? { street: await faceOf(client, adv.adviser_account, intel) } : null;
  const advising = Number((await client.query(
    'SELECT COUNT(*) n FROM consiglieri WHERE adviser_account=$1 AND accepted', [me])).rows[0].n);
  // THE FAMILY — name/tag/role off the roster (null when running solo)
  const fam = (await client.query(
    `SELECT g.name, g.tag, gm.role FROM gang_members gm JOIN gangs g ON g.id = gm.gang_id
      WHERE gm.character_id=$1`, [ch.id])).rows[0] || null;
  // THE MUSCLE — both directions of the bodyguard pair, resolved to NAMES (the view carries only
  // a raw id one way and nothing the other — the scout's gap this board closes)
  const guardedBy = (ch.guarded_by && ch.guarded_until && new Date(ch.guarded_until) > new Date())
    ? (await client.query('SELECT id, name FROM characters WHERE id=$1', [ch.guarded_by])).rows[0] || null : null;
  const guarding = (await client.query(
    'SELECT id, name FROM characters WHERE guarded_by=$1 AND guarded_until > now() AND alive', [ch.id])).rows;
  // THE BONDS — the contacts you've actually WORKED for (jobs > 0), deepest standing first
  const bonds = (await client.query(
    `SELECT ct.jobs, c.id, c.name FROM contacts ct
       JOIN characters c ON c.account_id = ct.contact_account AND c.alive
      WHERE ct.owner_account=$1 AND ct.jobs > 0 ORDER BY ct.jobs DESC LIMIT 5`, [me])).rows
    .map((b) => ({ id: b.id, name: b.name, jobs: Number(b.jobs) }));
  // open vendettas sworn by YOUR bloodline (the view carries the detail; this is the count)
  const vendettas = Number((await client.query(
    'SELECT COUNT(*) n FROM vendettas WHERE avenger_account=$1 AND expires_at > now()', [me])).rows[0].n);
  // THE VOUCHED-BY CHIP — how many peers publicly stake their name on each person on the board.
  // A read of the account-level `vouches` (reputation survives death); keyed by the living face's
  // character id. One batched `vouchCounts` over every id the board carries, then attach `.vouches`.
  const faceIds = [nemesis?.street?.id, spouse?.street?.id, consigliere?.street?.id,
    guardedBy?.id, ...guarding.map((g) => g.id), ...bonds.map((b) => b.id)].filter(Boolean);
  const vch = await vouchCounts(client, faceIds);
  const withVouch = (o, id) => (o ? { ...o, vouches: vch.get(id) || 0 } : o);
  return {
    nemesis: nemesis ? { ...nemesis, street: withVouch(nemesis.street, nemesis.street?.id) } : null,
    spouse: spouse ? { ...spouse, street: withVouch(spouse.street, spouse.street?.id) } : null,
    consigliere: consigliere ? { ...consigliere, street: withVouch(consigliere.street, consigliere.street?.id) } : null,
    advising,
    family: fam ? { name: fam.name, tag: fam.tag, role: fam.role } : null,
    guardedBy: guardedBy ? { id: guardedBy.id, name: guardedBy.name, vouches: vch.get(guardedBy.id) || 0 } : null,
    guarding: guarding.map((g) => ({ id: g.id, name: g.name, vouches: vch.get(g.id) || 0 })),
    bonds: bonds.map((b) => ({ ...b, vouches: vch.get(b.id) || 0 })),
    vendettas,
  };
}

// ── THE STORY OF YOU AND THEM ────────────────────────────────────────────────────────────────────
// One merged, chronological record of everything the game has told BOTH parties about each other.
// Keyed by a CHARACTER id (living or dead — a story outlives a street) resolved to its bloodline.
export async function pairHistory(client, ch, targetCharacterId) {
  const t = (await client.query(
    'SELECT id, account_id, name FROM characters WHERE id=$1', [targetCharacterId])).rows[0];
  if (!t) throw new GameError('gone', 'No such soul in the city, living or dead.');
  const me = ch.account_id, them = t.account_id;
  if (them === me) throw new GameError('self', 'Your own story you already know.');
  const intel = await playerIntelMap(client, me);
  const ev = [];
  // recorded malice, both directions — kind + when + which way, never the detail JSONB
  const strikes = (await client.query(
    `SELECT kind, at, aggressor_account AS agg FROM rival_events
      WHERE (victim_account=$1 AND aggressor_account=$2)
         OR (victim_account=$2 AND aggressor_account=$1)
      ORDER BY at DESC LIMIT 40`, [me, them])).rows;
  for (const s of strikes) ev.push({ at: s.at, kind: s.kind, who: s.agg === me ? 'me' : 'them' });
  // the blood — every kill either bloodline landed on the other, with the fallen street's name
  const kills = (await client.query(
    `SELECT killer_account, victim_name, at FROM kill_log
      WHERE (killer_account=$1 AND victim_account=$2) OR (killer_account=$2 AND victim_account=$1)
      ORDER BY at DESC LIMIT 40`, [me, them])).rows;
  for (const k of kills) ev.push({ at: k.at, kind: 'kill', who: k.killer_account === me ? 'me' : 'them', fell: k.victim_name });
  // the alliances — a marriage (or the tombstone of one) and standing peace offers are mutual acts
  const [a, b] = [me, them].sort();
  const mar = (await client.query(
    'SELECT accepted, created_at FROM dynasty_marriages WHERE account_a=$1 AND account_b=$2', [a, b])).rows[0];
  if (mar) ev.push({ at: mar.created_at, kind: mar.accepted ? 'married' : 'proposed', who: 'us' });
  const div = (await client.query(
    'SELECT at FROM dynasty_divorces WHERE account_a=$1 AND account_b=$2', [a, b])).rows[0];
  if (div) ev.push({ at: div.at, kind: 'divorced', who: 'us' });
  const peace = (await client.query(
    `SELECT from_account, at FROM feud_peace_offers
      WHERE (from_account=$1 AND target_account=$2) OR (from_account=$2 AND target_account=$1)`,
    [me, them])).rows;
  for (const p of peace) ev.push({ at: p.at, kind: 'peace_offer', who: p.from_account === me ? 'me' : 'them' });
  // the first meeting — the moment their number entered your book (a mutual `met` line only)
  const met = (await client.query(
    "SELECT met_at FROM contacts WHERE owner_account=$1 AND contact_account=$2 AND how='met'", [me, them])).rows[0];
  if (met) ev.push({ at: met.met_at, kind: 'met', who: 'us' });
  if (!intel.has(t.id) && !ev.length && !(await hasContact(client, me, them)))
    throw new GameError('unknown_player', 'Meet them or hear about them before opening their story.');
  ev.sort((x, y) => new Date(y.at) - new Date(x.at));
  const blood = await bloodBetween(client, me, them);
  return {
    them: { id: t.id, name: intel.get(t.id)?.name || t.name, face: await faceOf(client, them, intel, t.name) },
    kills: { ours: blood.ours, theirs: blood.theirs }, bloodOwed: blood.bloodOwed,
    events: ev.slice(0, 60),
  };
}

// ── THE MORNING PAPER — the while-you-were-gone digest ───────────────────────────────────────────
// A lazy-accrual game means things HAPPEN to an absent player — fronts earn, rivals rob, contracts
// land — and a returning player used to reconstruct it from a raw 20-item notification backfill.
// This is the digest: everything since the paper was last FOLDED (characters.paper_at), capped at a
// week back, defaulting to the last day for a street that has never read one. PURE READ — the GET
// deliberately does NOT stamp the mark (the notifications-peek rule: a read that consumes its own
// window would zero itself on every render); folding is an explicit POST. §10.4 untouched — the
// take/bleed sums READ the ledger, they never write it.
const PAPER_MAX_MS = 7 * 24 * 3600 * 1000;      // the digest window never reaches back past a week
const PAPER_FRESH_MS = 30 * 60 * 1000;          // 30m away prints a digest when real activity occurred
export async function paperBoard(client, ch) {
  const now = Date.now();
  const marked = ch.paper_at ? new Date(ch.paper_at).getTime() : now - 24 * 3600 * 1000;
  const since = new Date(Math.max(marked, now - PAPER_MAX_MS));
  // the headlines: what the city already TOLD this street (its own notifications), grouped
  const headlines = (await client.query(
    `SELECT type, COUNT(*) n, MAX(created_at) latest FROM notifications
      WHERE character_id=$1 AND created_at > $2 GROUP BY type ORDER BY COUNT(*) DESC LIMIT 12`,
    [ch.id, since])).rows.map((r) => ({ type: r.type, n: Number(r.n), latest: r.latest }));
  // the take and the bleed: this street's OWN ledger over the window, folded to reason PREFIXES in
  // JS (GROUP BY reason in SQL, no split_part — the pg-mem posture)
  const rows = (await client.query(
    `SELECT reason, SUM(amount) s FROM transactions
      WHERE character_id=$1 AND at > $2 AND currency='cash' GROUP BY reason`, [ch.id, since])).rows;
  const bizCountRow = (await client.query(
    'SELECT COUNT(*) n FROM businesses WHERE character_id=$1', [ch.id])).rows[0];
  const retainerRow = (await client.query(
    `SELECT COUNT(*) n FROM agent_retainers
      WHERE employer_account=$1 AND status='completed' AND completed_at > $2`,
    [ch.account_id, since])).rows[0];
  const readyBatchRow = (await client.query(
    'SELECT 1 FROM batches WHERE character_id=$1 AND done_at <= now() LIMIT 1', [ch.id])).rows[0];
  const readyBatch = Boolean(readyBatchRow);
  const fp = flashpointOf(now);
  // the take and the bleed fold SEPARATELY — a front that earned $5,000 and billed $1,200 of pad
  // reads as both, not as a net $3,800 that hides the pad (the very number the pad complaints were
  // about not seeing)
  const inFold = new Map(), outFold = new Map();
  for (const r of rows) {
    const k = String(r.reason).split(':')[0], s = Number(r.s);
    if (s > 0) inFold.set(k, (inFold.get(k) || 0) + s);
    else if (s < 0) outFold.set(k, (outFold.get(k) || 0) - s);
  }
  const earned = [...inFold].sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([what, total]) => ({ what, total: Math.floor(total) }));
  const spent = [...outFold].sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([what, total]) => ({ what, total: Math.floor(total) }));
  const totalIn = earned.reduce((a, e) => a + e.total, 0);
  const totalOut = spent.reduce((a, e) => a + e.total, 0);
  const awaySeconds = Math.floor((now - since.getTime()) / 1000);
  const pendingBusinesses = Number(bizCountRow?.n || 0);
  const retainersDone = Number(retainerRow?.n || 0);
  const lvl = levelOf(Number(ch.respect || 0));
  const surgePay = Math.min(FLASHPOINT.SURGE_CAP, FLASHPOINT.SURGE_BASE + lvl * FLASHPOINT.SURGE_PER_LVL);
  const chronicle = [];
  const dayAgo = new Date(now - 24 * 3600 * 1000);
  const evRows = (await client.query(
    'SELECT kind, icon, headline, resolved_at FROM event_results WHERE resolved_at > $1 ORDER BY resolved_at DESC LIMIT 5',
    [dayAgo],
  )).rows;
  for (const r of evRows) {
    chronicle.push({ kind: r.kind, icon: r.icon || '🏆', headline: r.headline, at: r.resolved_at });
  }
  const warRows = (await client.query(
    `SELECT ga.name AS gang_a, gb.name AS gang_b, ga.war_score_us, ga.war_score_them, ga.war_until
       FROM gangs ga
       JOIN gangs gb ON gb.id = ga.war_with
      WHERE ga.war_with IS NOT NULL AND ga.war_until > now() AND ga.id < ga.war_with
      LIMIT 3`,
  )).rows;
  for (const w of warRows) {
    chronicle.push({
      kind: 'war',
      icon: '⚔️',
      headline: `${w.gang_a} and ${w.gang_b} are at war (${Number(w.war_score_us)}–${Number(w.war_score_them)})`,
      at: new Date(now).toISOString(),
    });
  }
  const concRows = (await client.query(
    `SELECT kind, district, holder_name, settled_at FROM municipal_concessions
      WHERE holder_name IS NOT NULL AND settled_at > $1 ORDER BY settled_at DESC LIMIT 3`,
    [dayAgo],
  )).rows;
  for (const c of concRows) {
    chronicle.push({
      kind: 'concession',
      icon: '🏛',
      headline: `${c.holder_name} secured the ${c.kind.replace(/_/g, ' ')} charter in ${districtName(c.district)}`,
      at: c.settled_at,
    });
  }
  const obits = (await client.query(
    'SELECT victim_name, at FROM kill_log WHERE at > $1 ORDER BY at DESC LIMIT 3',
    [dayAgo],
  )).rows;
  for (const o of obits) {
    chronicle.push({
      kind: 'obituary',
      icon: '🕯',
      headline: `${o.victim_name} was found laid out on the pavement`,
      at: o.at,
    });
  }
  chronicle.sort((a, b) => new Date(b.at) - new Date(a.at));
  return {
    awaySeconds,
    // fresh = there is a paper worth printing: a real absence AND something in it
    fresh: (now - since.getTime()) >= PAPER_FRESH_MS
      && (headlines.length > 0 || totalIn > 0 || totalOut > 0 || retainersDone > 0 || readyBatch),
    headlines, earned, spent, totalIn, totalOut,
    pendingBusinesses,
    readyBatch,
    retainersDone,
    chronicle: chronicle.slice(0, 10),
    flashpoint: fp ? { district: fp.districtId, districtName: fp.districtName, surgePay, tipBonusPct: Math.round(FLASHPOINT.INSIDE_TIP_BONUS_P * 100) } : null,
  };
}
// folding the paper stamps the mark — an explicit act, never a side effect of reading
export async function foldPaper(client, ch) {
  await client.query('UPDATE characters SET paper_at = now() WHERE id=$1', [ch.id]);
  return { ok: true, folded: true };
}
