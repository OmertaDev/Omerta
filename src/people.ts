import type { CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// ── THE CAST & THE STORY — the interpersonal cohesion layer ──────────────────────────────────────
import { GameError } from './game.ts';
import { marriageOf } from './dynasty.ts';
import { DUELS, FLASHPOINT, M3, flashpointOf, levelOf, districtName, businessOf, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';
import { allianceActive, pactActive } from './diplomacy.ts';
import { vouchCounts } from './vouch.ts';
import { hasContact } from './contacts.ts';
import { playerIntelMap } from './playerintel.ts';
import { activeReferendumEffects } from './referendum.ts';
import { sleepWindowActive } from './social/shared.ts';
import { featuredCommunityCase } from './ux.ts';

const LIVE_INTEL_FRESH_MS = 15 * 60 * 1000;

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
          AND NOT COALESCE(concealed, false)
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
    'SELECT COUNT(*) n FROM vendettas WHERE avenger_account=$1 AND NOT COALESCE(concealed, false) AND expires_at > now()', [me])).rows[0].n);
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
    `SELECT c.id, c.account_id, c.name, c.alive, c.respect, c.is_npc,
            c.jail_until, c.hosp_until, c.safe_until, c.witpro_until, c.wanted_until, c.sleep_until,
            COALESCE(ap.rat, false) AS rat, COALESCE(ap.npc_flag, false) AS npc_flag
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.id=$1`,
    [targetCharacterId],
  )).rows[0];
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

  const myGm = (await client.query<{ gang_id: string; role: string; war_with: string | null; war_until: string | null }>(
    `SELECT gm.gang_id, gm.role, g.war_with, g.war_until
       FROM gang_members gm JOIN gangs g ON g.id = gm.gang_id
      WHERE gm.character_id=$1`,
    [ch.id],
  )).rows[0] || null;
  const targetGm = t.alive
    ? ((await client.query<{ gang_id: string; name: string; war_with: string | null; war_until: string | null }>(
        `SELECT gm.gang_id, g.name, g.war_with, g.war_until
           FROM gang_members gm JOIN gangs g ON g.id = gm.gang_id
          WHERE gm.character_id=$1`,
        [t.id],
      )).rows[0] || null)
    : null;
  const myCrew = (await client.query<{ crew_id: string }>(
    'SELECT crew_id FROM crew_members WHERE account_id=$1',
    [me],
  )).rows[0] || null;
  const targetCrew = (await client.query<{ crew_id: string }>(
    'SELECT crew_id FROM crew_members WHERE account_id=$1',
    [them],
  )).rows[0] || null;

  const nowMs = Date.now();
  const sameGang = Boolean(myGm?.gang_id && targetGm?.gang_id && myGm.gang_id === targetGm.gang_id);
  const sameCrew = Boolean(myCrew?.crew_id && targetCrew?.crew_id && myCrew.crew_id === targetCrew.crew_id);
  const myAlive = ch.alive !== false;
  const targetAlive = Boolean(t.alive);
  const myFree = myAlive && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch);
  const seen = intel.get(t.id);
  const freshIntel = Boolean(seen?.observedAt && (nowMs - new Date(seen.observedAt).getTime()) <= LIVE_INTEL_FRESH_MS);
  const activeWire = Boolean(
    (await client.query(
      `SELECT 1 FROM wiretaps WHERE watcher_character=$1 AND target_character=$2 AND expires_at > now()
       UNION ALL
       SELECT 1 FROM wire_informants WHERE watcher_character=$1 AND target_character=$2 AND paid_until > now()
       LIMIT 1`,
      [ch.id, t.id],
    )).rows[0],
  );
  const canSeeLiveStatus = freshIntel || activeWire;
  const targetSleeping = sleepWindowActive(t, { rat: t.rat });
  const targetFree = canSeeLiveStatus
    ? (targetAlive && !jailed(t) && !hospitalized(t) && !safeHoused(t) && !witproActive(t) && !targetSleeping)
    : targetAlive;
  const atWar = Boolean(
    myGm?.gang_id && targetGm?.gang_id && !sameGang
    && myGm.war_with === targetGm.gang_id
    && myGm.war_until && new Date(String(myGm.war_until)).getTime() > nowMs,
  );
  const hasPact = Boolean(myGm?.gang_id && targetGm?.gang_id && !sameGang && await pactActive(client, myGm.gang_id, targetGm.gang_id));
  const hasAlliance = Boolean(myGm?.gang_id && targetGm?.gang_id && !sameGang && await allianceActive(client, myGm.gang_id, targetGm.gang_id));
  const targetWantedOrRat = canSeeLiveStatus
    ? Boolean(t.rat || (t.wanted_until && new Date(String(t.wanted_until)).getTime() > nowMs))
    : false;
  const myLvl = levelOf(Number(ch.respect || 0));
  const targetLvl = levelOf(Number(t.respect || 0));
  const targetRookieShield = canSeeLiveStatus
    ? (!t.is_npc && !t.npc_flag && !targetWantedOrRat && targetLvl < M3.ROOKIE_SHIELD_LVL)
    : false;
  const targetDuelEligible = canSeeLiveStatus ? (targetLvl >= DUELS.MIN_LVL) : true;
  const isCommand = myGm?.role === 'boss' || myGm?.role === 'underboss';

  const actions = {
    canPvp: Boolean(
      myFree && targetFree
      && (!sameGang || targetWantedOrRat)
      && (!sameCrew || targetWantedOrRat)
      && (!hasPact || targetWantedOrRat)
      && (atWar || !targetRookieShield),
    ),
    canWire: Boolean(myAlive && targetAlive && (!canSeeLiveStatus || !witproActive(t))),
    canDuel: Boolean(
      myFree && targetFree
      && myLvl >= DUELS.MIN_LVL && targetDuelEligible
      && !sameGang && !sameCrew,
    ),
    canPact: Boolean(myGm?.gang_id && isCommand && targetGm?.gang_id && !sameGang && !atWar && !hasPact),
    canAlliance: Boolean(myGm?.gang_id && isCommand && targetGm?.gang_id && !sameGang && !atWar && !hasAlliance),
    targetGangId: targetGm?.gang_id ? String(targetGm.gang_id) : null,
    targetGangName: targetGm?.name ? String(targetGm.name) : null,
  };

  return {
    them: { id: t.id, name: intel.get(t.id)?.name || t.name, face: await faceOf(client, them, intel, t.name) },
    kills: { ours: blood.ours, theirs: blood.theirs }, bloodOwed: blood.bloodOwed,
    events: ev.slice(0, 60),
    actions,
  };
}

// ── THE MORNING PAPER — the while-you-were-gone digest ───────────────────────────────────────────
const PAPER_MAX_MS = 7 * 24 * 3600 * 1000;      // the digest window never reaches back past a week
const PAPER_FRESH_MS = 30 * 60 * 1000;          // 30m away prints a digest when real activity occurred
const PAPER_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const cleanIncidentText = (val: DomainValue, maxLen = 48): string | null => {
  if (typeof val !== 'string') return null;
  const stripped = val.replace(PAPER_UUID_RE, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  return stripped || null;
};

const parseIncidentPayload = (raw: DomainValue): Record<string, DomainValue> => {
  let parsed: DomainValue = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return {}; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const base: Record<string, DomainValue> = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
    ? { ...parsed.data, ...parsed }
    : { ...parsed };
  delete base.account_id;
  delete base.accountId;
  delete base.data;
  return base;
};

const formatPaperIncident = (row: DomainValue, nowMs: number) => {
  const t = String(row.type || 'notice');
  const p = parseIncidentPayload(row.payload);
  const agoSeconds = Math.max(0, Math.floor((nowMs - new Date(row.created_at).getTime()) / 1000));
  const targetName = cleanIncidentText(p.from ?? p.by ?? p.killer ?? p.attacker ?? p.guard ?? p.for ?? p.seller ?? p.buyer ?? p.agent ?? null, 32);
  const frontLabel = cleanIncidentText(p.kindName, 36)
    || (typeof p.kind === 'string' ? (businessOf(p.kind)?.name || cleanIncidentText(p.kind, 32)) : null);
  const distLabel = typeof p.district === 'string' ? districtName(p.district) : cleanIncidentText(p.districtName, 32);
  const stolen = Number(p.stolen || 0);
  const seized = Number(p.seized || p.forfeited || p.lost || 0);
  const fine = Number(p.fine || 0);
  const pot = Number(p.share || p.pot || p.stake || p.net || p.refunded || 0);

  let actionTab = 'empire';
  let summary = `${t.replace(/_/g, ' ')} recorded while away`;

  if (t === 'whacked' || t === 'killed') {
    actionTab = 'pvp';
    summary = targetName
      ? `Whacked by ${targetName}${distLabel ? ` in ${distLabel}` : ''}`
      : `Slain in a street hit${distLabel ? ` in ${distLabel}` : ''}`;
  } else if (t === 'attack' || t === 'attempt' || t === 'jump' || t === 'rob' || t === 'car_theft') {
    actionTab = 'pvp';
    summary = targetName
      ? `Hit by ${targetName}${stolen > 0 ? ` ($${Math.floor(stolen).toLocaleString()} taken)` : ''}`
      : `Ambushed on the street${stolen > 0 ? ` ($${Math.floor(stolen).toLocaleString()} taken)` : ''}`;
  } else if (t === 'duel_result') {
    actionTab = 'pvp';
    summary = targetName
      ? `Duel vs ${targetName} (${p.win ? 'won' : 'lost'}${pot > 0 ? ` $${Math.floor(pot).toLocaleString()}` : ''})`
      : 'Duel settled on the circuit';
  } else if (t === 'took_bullet' || t === 'guard_saved_you' || t === 'bodyguard_hired') {
    actionTab = 'pvp';
    summary = targetName ? `Bodyguard detail involving ${targetName}` : 'Bodyguard protection triggered';
  } else if (t === 'business_torched' || t === 'torch_failed') {
    actionTab = 'empire';
    const verb = t === 'business_torched' ? 'Torched' : 'Arson attempt repelled at';
    summary = `${verb} ${frontLabel || 'your front'}${targetName ? ` by ${targetName}` : ''}`;
  } else if (t === 'raid') {
    actionTab = 'empire';
    summary = `Bureau raided ${frontLabel || 'your front'}${seized > 0 ? ` ($${Math.floor(seized).toLocaleString()} seized)` : ''}`;
  } else if (t === 'inside_job' || t === 'inside_job_failed') {
    actionTab = 'empire';
    summary = t === 'inside_job'
      ? `Inside crew hit ${frontLabel || 'your front'}${pot > 0 ? ` ($${Math.floor(pot).toLocaleString()} skimmed)` : ''}`
      : `Inside crew failed on ${frontLabel || 'your front'}`;
  } else if (t === 'busted' || t === 'indicted' || t === 'rico' || t === 'trial' || t === 'fine') {
    actionTab = 'law';
    const loss = fine > 0 ? fine : seized;
    summary = t === 'busted'
      ? (targetName && !loss
        ? `Busted out of lockup by ${targetName}`
        : `Pinched by the precinct${loss > 0 ? ` ($${Math.floor(loss).toLocaleString()} forfeited)` : ''}`)
      : `Federal docket notice${loss > 0 ? ` ($${Math.floor(loss).toLocaleString()} forfeited)` : ''}`;
  } else if (t.startsWith('heist_') || t.startsWith('convoy_')) {
    actionTab = 'scores';
    const jobName = cleanIncidentText(p.name ?? p.job, 40) || (t.startsWith('convoy_') ? 'Freight convoy' : 'Crew heist');
    summary = t === 'heist_expired'
      ? `${jobName} expired in planning${pot > 0 ? ` ($${Math.floor(pot).toLocaleString()} refunded)` : ''}`
      : t === 'heist_bust' || t === 'heist_blown'
      ? `${jobName} busted by the law`
      : `${jobName} settled${pot > 0 ? ` (+$${Math.floor(pot).toLocaleString()})` : ''}`;
  } else if (t.includes('deed') || t.includes('home') || t === 'evicted') {
    actionTab = 'deeds';
    const street = cleanIncidentText(p.street ?? p.streetName, 40);
    summary = `Deed dispatch${street ? ` on ${street}` : ''}${targetName ? ` (${targetName})` : ''}`;
  } else if (t === 'b2b_filled' || t === 'retainer_done' || t === 'speakeasy_round') {
    actionTab = 'empire';
    summary = targetName
      ? `${t.replace(/_/g, ' ')} by ${targetName}${distLabel ? ` in ${distLabel}` : ''}`
      : `${t.replace(/_/g, ' ')} settled`;
  } else if (t.includes('law') || t.includes('jail')) {
    actionTab = 'law';
  } else if (t.includes('score') || t.includes('heist')) {
    actionTab = 'scores';
  } else if (t.includes('kill') || t.includes('hit') || t.includes('bounty') || t.includes('war')) {
    actionTab = 'pvp';
  }

  return { type: t, agoSeconds, summary, actionTab, targetName };
};

export async function paperBoard(client: PoolClientLike, ch: CharacterRecord) {
  const now = Date.now();
  let marked: number;
  if (ch.paper_at) {
    marked = new Date(ch.paper_at).getTime();
  } else {
    const createdMs = ch.created_at ? new Date(ch.created_at).getTime() : now;
    const lookback = new Date(now - 24 * 3600 * 1000);
    // For brand-new characters, anchor the paper to created_at so they never see "WHILE YOU WERE GONE (1d 0h)"
    // seconds after arriving, while still surfacing any pre-existing or backdated events from the last 24h.
    const oldestNotif = (await client.query(
      `SELECT MIN(created_at) t FROM notifications
        WHERE character_id IN (SELECT id FROM characters WHERE account_id=$1) AND created_at > $2`,
      [ch.account_id, lookback],
    )).rows[0]?.t;
    const oldestTx = (await client.query(
      `SELECT MIN(at) t FROM transactions
        WHERE character_id=$1 AND at > $2 AND currency='cash'`,
      [ch.id, lookback],
    )).rows[0]?.t;
    const earliestEvent = Math.min(
      oldestNotif ? new Date(oldestNotif).getTime() : createdMs,
      oldestTx ? new Date(oldestTx).getTime() : createdMs,
    );
    marked = earliestEvent < createdMs - 60_000 ? Math.max(earliestEvent - 1000, now - 24 * 3600 * 1000) : createdMs;
  }
  const since = new Date(Math.max(marked, now - PAPER_MAX_MS));
  const headlines = (await client.query(
    `SELECT type, COUNT(*) n, MAX(created_at) latest FROM notifications
      WHERE character_id IN (SELECT id FROM characters WHERE account_id=$1)
        AND created_at > $2
      GROUP BY type ORDER BY COUNT(*) DESC LIMIT 12`,
    [ch.account_id, since])).rows.map((r: DomainValue) => ({ type: r.type, n: Number(r.n), latest: r.latest }));
  const incidentRows = (await client.query(
    `SELECT type, payload, created_at FROM notifications
      WHERE character_id IN (SELECT id FROM characters WHERE account_id=$1)
        AND created_at > $2
      ORDER BY created_at DESC LIMIT 10`,
    [ch.account_id, since])).rows;
  const incidents = incidentRows.map((r: DomainValue) => formatPaperIncident(r, now));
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
  const totalIn = [...inFold.values()].reduce((a: number, v: DomainValue) => a + Math.floor(Number(v)), 0);
  const totalOut = [...outFold.values()].reduce((a: number, v: DomainValue) => a + Math.floor(Number(v)), 0);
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
  const refEffects = await activeReferendumEffects(client);
  let featuredWorkshopCase: { title: string; shareCode: string; authorName: string; district: string; rating: number } | null = null;
  if (refEffects.workshopFrontPage) {
    try {
      const topCase = await featuredCommunityCase(client);
      if (topCase) {
        featuredWorkshopCase = {
          title: String(topCase.title),
          shareCode: String(topCase.shareCode || ''),
          authorName: String(topCase.authorName),
          district: String(topCase.sceneLabel || ''),
          rating: Number(topCase.avgRating || 0),
        };
        chronicle.unshift({
          kind: 'workshop_spotlight',
          icon: '🕵️',
          headline: `Front-Page Case: "${featuredWorkshopCase.title}" by ${featuredWorkshopCase.authorName} (Code ${featuredWorkshopCase.shareCode})`,
          at: new Date(now).toISOString(),
        });
      }
    } catch { /* workshop spotlight non-blocking */ }
  }
  return {
    awaySeconds,
    fresh: (now - since.getTime()) >= PAPER_FRESH_MS
      && (headlines.length > 0 || totalIn > 0 || totalOut > 0 || retainersDone > 0 || readyBatch),
    headlines, incidents, earned, spent, totalIn, totalOut,
    pendingBusinesses,
    readyBatch,
    retainersDone,
    chronicle: chronicle.slice(0, 10),
    featuredWorkshopCase,
    flashpoint: fp ? { district: fp.districtId, districtName: fp.districtName, surgePay, tipBonusPct: Math.round(FLASHPOINT.INSIDE_TIP_BONUS_P * 100) } : null,
  };
}
export async function foldPaper(client: PoolClientLike, ch: CharacterRecord) {
  await client.query('UPDATE characters SET paper_at = now() WHERE id=$1', [ch.id]);
  return { ok: true, folded: true };
}
