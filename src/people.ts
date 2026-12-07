import type { CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// ── THE CAST & THE STORY — the interpersonal cohesion layer ──────────────────────────────────────
import { GameError } from './game.ts';
import { marriageOf } from './dynasty.ts';
import { FLASHPOINT, flashpointOf, levelOf, districtName } from './rules.ts';
import { vouchCounts } from './vouch.ts';
import { hasContact } from './contacts.ts';
import { playerIntelMap } from './playerintel.ts';

async function faceOf(client: PoolClientLike, accountId: DomainValue, intel: DomainValue, fallbackName: DomainValue = null) {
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

async function bloodBetween(client: PoolClientLike, mine: DomainValue, theirs: DomainValue) {
  const ours = Number((await client.query(
    'SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1 AND victim_account=$2', [mine, theirs])).rows[0].n);
  const theirsN = Number((await client.query(
    'SELECT COUNT(*) n FROM kill_log WHERE killer_account=$1 AND victim_account=$2', [theirs, mine])).rows[0].n);
  return { ours, theirs: theirsN, bloodOwed: theirsN - ours };
}

// ── THE CAST ─────────────────────────────────────────────────────────────────────────────────────
export async function peopleBoard(client: PoolClientLike, ch: CharacterRecord) {
  const me = ch.account_id;
  const intel = await playerIntelMap(client, me);
  const top = (await client.query(
    `SELECT aggressor_account AS acct, COUNT(*) n, MAX(at) last_at
       FROM rival_events WHERE victim_account = $1
      GROUP BY aggressor_account ORDER BY COUNT(*) DESC, MAX(at) DESC LIMIT 1`, [me])).rows[0] || null;
  let nemesis: DomainValue = null;
  if (top) {
    const blood = await bloodBetween(client, me, top.acct);
    const vend = (await client.query(
      `SELECT avenger_account FROM vendettas
        WHERE ((avenger_account=$1 AND target_account=$2) OR (avenger_account=$2 AND target_account=$1))
          AND expires_at > now()`, [me, top.acct])).rows;
    nemesis = {
      street: await faceOf(client, top.acct, intel), total: Number(top.n), lastAt: top.last_at,
      kills: { ours: blood.ours, theirs: blood.theirs }, bloodOwed: blood.bloodOwed,
      vendetta: { mine: vend.some((v: DomainValue) => v.avenger_account === me),
                  theirs: vend.some((v: DomainValue) => v.avenger_account === top.acct) },
    };
  }
  const m = await marriageOf(client, me);
  const spouseAcct = m ? (m.account_a === me ? m.account_b : m.account_a) : null;
  const spouse = spouseAcct ? {
    street: await faceOf(client, spouseAcct, intel),
    dynasty: (await client.query('SELECT dynasty_name FROM account_persistent WHERE account_id=$1', [spouseAcct])).rows[0]?.dynasty_name || null,
    since: m.created_at,
  } : null;
  const adv = (await client.query(
    'SELECT adviser_account FROM consiglieri WHERE dynasty_account=$1 AND accepted', [me])).rows[0];
  const consigliere = adv ? { street: await faceOf(client, adv.adviser_account, intel) } : null;
  const advising = Number((await client.query(
    'SELECT COUNT(*) n FROM consiglieri WHERE adviser_account=$1 AND accepted', [me])).rows[0].n);
  const fam = (await client.query(
    `SELECT g.name, g.tag, gm.role FROM gang_members gm JOIN gangs g ON g.id = gm.gang_id
      WHERE gm.character_id=$1`, [ch.id])).rows[0] || null;
  const guardedBy = (ch.guarded_by && ch.guarded_until && new Date(ch.guarded_until) > new Date())
    ? (await client.query('SELECT id, name FROM characters WHERE id=$1', [ch.guarded_by])).rows[0] || null : null;
  const guarding = (await client.query(
    'SELECT id, name FROM characters WHERE guarded_by=$1 AND guarded_until > now() AND alive', [ch.id])).rows;
  const bonds = (await client.query(
    `SELECT ct.jobs, c.id, c.name FROM contacts ct
       JOIN characters c ON c.account_id = ct.contact_account AND c.alive
      WHERE ct.owner_account=$1 AND ct.jobs > 0 ORDER BY ct.jobs DESC LIMIT 5`, [me])).rows
    .map((b: DomainValue) => ({ id: b.id, name: b.name, jobs: Number(b.jobs) }));
  const vendettas = Number((await client.query(
    'SELECT COUNT(*) n FROM vendettas WHERE avenger_account=$1 AND expires_at > now()', [me])).rows[0].n);
  const faceIds = [nemesis?.street?.id, spouse?.street?.id, consigliere?.street?.id,
    guardedBy?.id, ...guarding.map((g: DomainValue) => g.id), ...bonds.map((b: DomainValue) => b.id)].filter(Boolean);
  const vch = await vouchCounts(client, faceIds);
  const withVouch = (o: DomainValue, id: DomainValue) => (o ? { ...o, vouches: vch.get(id) || 0 } : o);
  return {
    nemesis: nemesis ? { ...nemesis, street: withVouch(nemesis.street, nemesis.street?.id) } : null,
    spouse: spouse ? { ...spouse, street: withVouch(spouse.street, spouse.street?.id) } : null,
    consigliere: consigliere ? { ...consigliere, street: withVouch(consigliere.street, consigliere.street?.id) } : null,
    advising,
    family: fam ? { name: fam.name, tag: fam.tag, role: fam.role } : null,
    guardedBy: guardedBy ? { id: guardedBy.id, name: guardedBy.name, vouches: vch.get(guardedBy.id) || 0 } : null,
    guarding: guarding.map((g: DomainValue) => ({ id: g.id, name: g.name, vouches: vch.get(g.id) || 0 })),
    bonds: bonds.map((b: DomainValue) => ({ ...b, vouches: vch.get(b.id) || 0 })),
    vendettas,
  };
}

// ── THE STORY OF YOU AND THEM ────────────────────────────────────────────────────────────────────
export async function pairHistory(client: PoolClientLike, ch: CharacterRecord, targetCharacterId: DomainValue) {
  const t = (await client.query(
    'SELECT id, account_id, name FROM characters WHERE id=$1', [targetCharacterId])).rows[0];
  if (!t) throw new GameError('gone', 'No such soul in the city, living or dead.');
  const me = ch.account_id, them = t.account_id;
  if (them === me) throw new GameError('self', 'Your own story you already know.');
  const intel = await playerIntelMap(client, me);
  const ev: DomainValue[] = [];
  const strikes = (await client.query(
    `SELECT kind, at, aggressor_account AS agg FROM rival_events
      WHERE (victim_account=$1 AND aggressor_account=$2)
         OR (victim_account=$2 AND aggressor_account=$1)
      ORDER BY at DESC LIMIT 40`, [me, them])).rows;
  for (const s of strikes) ev.push({ at: s.at, kind: s.kind, who: s.agg === me ? 'me' : 'them' });
  const kills = (await client.query(
    `SELECT killer_account, victim_name, at FROM kill_log
      WHERE (killer_account=$1 AND victim_account=$2) OR (killer_account=$2 AND victim_account=$1)
      ORDER BY at DESC LIMIT 40`, [me, them])).rows;
  for (const k of kills) ev.push({ at: k.at, kind: 'kill', who: k.killer_account === me ? 'me' : 'them', fell: k.victim_name });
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
  const met = (await client.query(
    "SELECT met_at FROM contacts WHERE owner_account=$1 AND contact_account=$2 AND how='met'", [me, them])).rows[0];
  if (met) ev.push({ at: met.met_at, kind: 'met', who: 'us' });
  if (!intel.has(t.id) && !ev.length && !(await hasContact(client, me, them)))
    throw new GameError('unknown_player', 'Meet them or hear about them before opening their story.');
  ev.sort((x: DomainValue, y: DomainValue) => new Date(y.at).getTime() - new Date(x.at).getTime());
  const blood = await bloodBetween(client, me, them);
  return {
    them: { id: t.id, name: intel.get(t.id)?.name || t.name, face: await faceOf(client, them, intel, t.name) },
    kills: { ours: blood.ours, theirs: blood.theirs }, bloodOwed: blood.bloodOwed,
    events: ev.slice(0, 60),
  };
}

// ── THE MORNING PAPER — the while-you-were-gone digest ───────────────────────────────────────────
const PAPER_MAX_MS = 7 * 24 * 3600 * 1000;      // the digest window never reaches back past a week
const PAPER_FRESH_MS = 30 * 60 * 1000;          // 30m away prints a digest when real activity occurred
export async function paperBoard(client: PoolClientLike, ch: CharacterRecord) {
  const now = Date.now();
  const marked = ch.paper_at ? new Date(ch.paper_at).getTime() : now - 24 * 3600 * 1000;
  const since = new Date(Math.max(marked, now - PAPER_MAX_MS));
  const headlines = (await client.query(
    `SELECT type, COUNT(*) n, MAX(created_at) latest FROM notifications
      WHERE character_id=$1 AND created_at > $2 GROUP BY type ORDER BY COUNT(*) DESC LIMIT 12`,
    [ch.id, since])).rows.map((r: DomainValue) => ({ type: r.type, n: Number(r.n), latest: r.latest }));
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
  const inFold = new Map<DomainValue, DomainValue>(), outFold = new Map<DomainValue, DomainValue>();
  for (const r of rows) {
    const k = String(r.reason).split(':')[0], s = Number(r.s);
    if (s > 0) inFold.set(k, (inFold.get(k) || 0) + s);
    else if (s < 0) outFold.set(k, (outFold.get(k) || 0) - s);
  }
  const earned = [...inFold].sort((a: DomainValue, b: DomainValue) => b[1] - a[1]).slice(0, 6)
    .map(([what, total]: DomainValue) => ({ what, total: Math.floor(total) }));
  const spent = [...outFold].sort((a: DomainValue, b: DomainValue) => b[1] - a[1]).slice(0, 6)
    .map(([what, total]: DomainValue) => ({ what, total: Math.floor(total) }));
  const totalIn = earned.reduce((a: DomainValue, e: DomainValue) => a + e.total, 0);
  const totalOut = spent.reduce((a: DomainValue, e: DomainValue) => a + e.total, 0);
  const awaySeconds = Math.floor((now - since.getTime()) / 1000);
  const pendingBusinesses = Number(bizCountRow?.n || 0);
  const retainersDone = Number(retainerRow?.n || 0);
  const lvl = levelOf(Number(ch.respect || 0));
  const surgePay = Math.min(FLASHPOINT.SURGE_CAP, FLASHPOINT.SURGE_BASE + lvl * FLASHPOINT.SURGE_PER_LVL);
  const chronicle: DomainValue[] = [];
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
  chronicle.sort((a: DomainValue, b: DomainValue) => new Date(b.at).getTime() - new Date(a.at).getTime());
  return {
    awaySeconds,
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
export async function foldPaper(client: PoolClientLike, ch: CharacterRecord) {
  await client.query('UPDATE characters SET paper_at = now() WHERE id=$1', [ch.id]);
  return { ok: true, folded: true };
}
