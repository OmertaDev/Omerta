import type { ActionContext, CharacterRecord, DomainValue, Queryable } from './types.ts';
// Player knowledge belongs to the account; observations describe one character at one moment.
import { GameError } from './game.ts';
import { hasContact } from './contacts.ts';
import { levelOf, jailed, hospitalized, inHole, safeHoused, witproActive } from './rules.ts';
import { sleepWindowActive } from './social/shared.ts';

function publicIntel(row: DomainValue) {
  if (!row) return null;
  const facts = row.facts || {};
  const intel: DomainValue = { id: row.target_character, name: typeof facts.name === 'string' ? facts.name : null,
    npc: !!facts.npc };
  if (Number.isFinite(facts.level)) intel.level = facts.level;
  if (typeof facts.loc === 'string') intel.loc = facts.loc;
  if (Number.isFinite(facts.guardPrice)) intel.guardPrice = facts.guardPrice;
  if (facts.lfg === true && typeof facts.lfgAt === 'string' && Number.isFinite(new Date(facts.lfgAt).getTime())) {
    intel.lfg = true;
    intel.lfgAt = new Date(facts.lfgAt).toISOString();
  }
  if (Array.isArray(facts.fronts)) intel.fronts = facts.fronts.map((front: DomainValue) => ({ id: front.id, kind: front.kind }));
  return { ...intel, source: row.source, sourceName: row.source_name || null,
    observedAt: row.observed_at, learnedAt: row.learned_at };
}

function observation(target: DomainValue, location = true) {
  const facts: DomainValue = { id: target.id, name: target.name, npc: !!target.is_npc };
  if (location) {
    facts.level = levelOf(Number(target.respect) || 0);
    facts.loc = target.loc;
    if (target.guard_price != null) facts.guardPrice = Math.floor(Number(target.guard_price));
    const lfgAt = target.lfg_at == null ? NaN : new Date(target.lfg_at).getTime();
    if (target.lfg === true && Number.isFinite(lfgAt)) {
      facts.lfg = true;
      facts.lfgAt = new Date(lfgAt).toISOString();
    }
  }
  return facts;
}

async function saveIntel(q: Queryable, ownerAccount: DomainValue, targetId: DomainValue, facts: DomainValue, source: DomainValue, sourceName: DomainValue, observedAt: DomainValue) {
  const existing = await readPlayerIntel(q, ownerAccount, targetId);
  const mergedFacts = facts.fronts === undefined && Array.isArray(existing?.fronts)
    ? { ...facts, fronts: existing.fronts }
    : facts;
  const locGuard = facts.loc === undefined ? " AND player_intel.facts->>'loc' IS NULL" : '';
  await q.query(
    `INSERT INTO player_intel (owner_account, target_character, facts, source, source_name, observed_at, learned_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (owner_account, target_character) DO UPDATE
       SET facts=EXCLUDED.facts, source=EXCLUDED.source, source_name=EXCLUDED.source_name,
           observed_at=EXCLUDED.observed_at, learned_at=EXCLUDED.learned_at
       WHERE player_intel.observed_at < EXCLUDED.observed_at${locGuard}`,
    [ownerAccount, targetId, JSON.stringify(mergedFacts), source, sourceName || null, observedAt, new Date()]);
  return readPlayerIntel(q, ownerAccount, targetId);
}

export async function recordPlayerIntel(q: Queryable, ownerAccount: DomainValue, target: DomainValue, options: DomainValue = {}) {
  if (!ownerAccount || !target?.id || ownerAccount === target.account_id) return null;
  const facts: DomainValue = observation(target, options.location !== false);
  if (options.source === 'dossier') facts.fronts = (await q.query(
    'SELECT id, kind FROM businesses WHERE character_id=$1', [target.id])).rows;
  return saveIntel(q, ownerAccount, target.id, facts,
    options.source || 'encounter', options.sourceName, options.observedAt || new Date());
}

export async function readPlayerIntel(q: Queryable, ownerAccount: DomainValue, targetId: DomainValue) {
  return publicIntel((await q.query(
    'SELECT target_character, facts, source, source_name, observed_at, learned_at FROM player_intel WHERE owner_account=$1 AND target_character=$2',
    [ownerAccount, targetId])).rows[0]);
}

export async function playerIntelMap(q: Queryable, ownerAccount: DomainValue) {
  const rows = (await q.query(
    'SELECT target_character, facts, source, source_name, observed_at, learned_at FROM player_intel WHERE owner_account=$1 ORDER BY learned_at DESC',
    [ownerAccount])).rows;
  return new Map(rows.map((row: DomainValue) => [row.target_character, publicIntel(row)]));
}

export async function requireKnownPlayer(q: Queryable, ch: CharacterRecord, targetId: DomainValue) {
  const intel = await readPlayerIntel(q, ch.account_id, targetId);
  if (intel) return intel;
  const target = (await q.query('SELECT account_id FROM characters WHERE id=$1', [targetId])).rows[0];
  if (target && (await hasContact(q, ch.account_id, target.account_id) ||
      (await q.query('SELECT 1 FROM rival_events WHERE victim_account=$1 AND aggressor_account=$2 LIMIT 1',
        [ch.account_id, target.account_id])).rows.length)) return true;
  if (target && (await q.query(
    `SELECT 1 FROM mentorships WHERE (mentor_account=$1 AND protege_account=$2)
         OR (mentor_account=$2 AND protege_account=$1)
     UNION ALL SELECT 1 FROM mentor_offers WHERE (mentor_account=$1 AND protege_account=$2)
         OR (mentor_account=$2 AND protege_account=$1)
     UNION ALL SELECT 1 FROM crew_members mine JOIN crew_members theirs ON mine.crew_id=theirs.crew_id
       WHERE mine.account_id=$1 AND theirs.account_id=$2
     UNION ALL SELECT 1 FROM gang_members mine JOIN gang_members theirs ON mine.gang_id=theirs.gang_id
       WHERE mine.character_id=$3 AND theirs.character_id=$4
     UNION ALL SELECT 1 FROM dynasty_marriages WHERE (account_a=$1 AND account_b=$2)
         OR (account_a=$2 AND account_b=$1)
     UNION ALL SELECT 1 FROM consiglieri WHERE (dynasty_account=$1 AND adviser_account=$2)
         OR (dynasty_account=$2 AND adviser_account=$1)
     UNION ALL SELECT 1 FROM characters WHERE id=$4 AND alive AND is_npc AND jail_until>now()
     UNION ALL SELECT 1 FROM characters WHERE ((id=$3 AND guarded_by=$4) OR (id=$4 AND guarded_by=$3))
         AND guarded_until>now() LIMIT 1`, [ch.account_id, target.account_id, ch.id, targetId])).rows.length)
    return true;
  if (target) {
    const activeBounties = (await q.query(
      'SELECT kind, posted_by, posted_by_gang FROM bounties WHERE target_character=$1 AND (expires_at IS NULL OR expires_at>now())',
      [targetId],
    )).rows as Array<{ kind: string; posted_by?: string | null; posted_by_gang?: string | null }>;
    if (activeBounties.length > 0) {
      const myChars = new Set<string>(
        (await q.query('SELECT id FROM characters WHERE account_id=$1', [ch.account_id])).rows
          .map((r) => String((r as { id: string }).id)),
      );
      myChars.add(String(ch.id));
      const myGangRow = (await q.query('SELECT gang_id FROM gang_members WHERE character_id=$1 LIMIT 1', [ch.id])).rows[0] as { gang_id?: string } | undefined;
      const myGang = myGangRow?.gang_id ? String(myGangRow.gang_id) : null;
      for (const b of activeBounties) {
        const contribs = (await q.query(
          'SELECT contributor, funder_gang FROM bounty_contributors WHERE target_character=$1 AND kind=$2',
          [targetId, b.kind],
        )).rows as Array<{ contributor: string; funder_gang?: boolean }>;
        if (contribs.length > 0) {
          const hasThirdParty = contribs.some((c) => {
            const cid = String(c.contributor);
            if (c.funder_gang) return !myGang || cid !== myGang;
            if (cid === 'HOUSE') return true;
            return !myChars.has(cid);
          });
          if (hasThirdParty) return true;
        } else {
          const byMe = Boolean(b.posted_by && myChars.has(String(b.posted_by)));
          const byMyGang = Boolean(myGang && b.posted_by_gang && String(b.posted_by_gang) === myGang);
          if (!byMe && !byMyGang) return true;
        }
      }
    }
  }
  throw new GameError('unknown_player', 'Meet them or hear about them before investigating.');
}

export async function playerIntelBoard(q: Queryable, ch: CharacterRecord) {
  const known: DomainValue = await playerIntelMap(q, ch.account_id);
  if (Number(ch.aha_stage) === 1 && ch.aha_rival && !known.has(ch.aha_rival)) {
    const rival = (await q.query(
      'SELECT id, name FROM characters WHERE id=$1 AND is_npc AND alive', [ch.aha_rival],
    )).rows[0];
    if (rival) known.set(rival.id, { id: rival.id, name: ch.aha_rival_name || rival.name,
      npc: true, source: 'callout', sourceName: null });
  }
  const represented = new Set((await q.query(
    `SELECT c.account_id FROM player_intel i JOIN characters c ON c.id=i.target_character
      WHERE i.owner_account=$1`, [ch.account_id])).rows.map((row: DomainValue) => row.account_id));
  const contacts = (await q.query(
    `SELECT c.id, c.account_id, c.name, c.is_npc, ct.met_at
       FROM contacts ct JOIN characters c ON c.account_id=ct.contact_account AND c.alive
      WHERE ct.owner_account=$1 ORDER BY ct.met_at DESC LIMIT 200`, [ch.account_id])).rows;
  for (const contact of contacts) {
    if (known.has(contact.id) || represented.has(contact.account_id) || contact.id === ch.id) continue;
    known.set(contact.id, { id: contact.id, name: contact.name, npc: !!contact.is_npc,
      source: 'phone', sourceName: null, observedAt: contact.met_at, learnedAt: contact.met_at });
  }
  if (!jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch)) {
    const nearby = (await q.query(
      `SELECT id, is_npc FROM characters WHERE alive AND loc=$1 AND id<>$2
        AND (jail_until IS NULL OR jail_until<=now())
        AND (hosp_until IS NULL OR hosp_until<=now())
        AND (safe_until IS NULL OR safe_until<=now())
        AND (witpro_until IS NULL OR witpro_until<=now())
        AND (sleep_until IS NULL OR sleep_until<=now()) ORDER BY id LIMIT 200`, [ch.loc, ch.id])).rows;
    for (const stranger of nearby) {
      if (known.has(stranger.id)) known.get(stranger.id).nearby = true;
      else known.set(stranger.id, { id: stranger.id, name: null, npc: !!stranger.is_npc, nearby: true });
    }
    const jailbirds = (await q.query(
      `SELECT id, name FROM characters
        WHERE alive AND is_npc AND id<>$1 AND jail_until>now()
        ORDER BY id LIMIT 4`,
      [ch.id],
    )).rows;
    for (const jb of jailbirds) {
      if (known.has(jb.id)) known.get(jb.id).jailed = true;
      else known.set(jb.id, { id: jb.id, name: jb.name, npc: true, jailed: true, source: 'blotter', sourceName: null });
    }
  }
  return { streets: [...known.values()].map((intel: DomainValue) => ({
    level: null, loc: null, gangTag: null, jailed: null, hospitalized: null,
    guardPrice: null, fronts: [], nearby: false, ...intel,
  })) };
}

export async function sharePlayerIntel(ch: CharacterRecord, recipientId: DomainValue, targetId: DomainValue, q: Queryable, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no sharing intel from solitary.");
  const recipient = (await q.query('SELECT id, account_id FROM characters WHERE id=$1 AND alive', [recipientId])).rows[0];
  if (!recipient) throw new GameError('gone', 'Nobody answers that number.');
  if (recipient.account_id === ch.account_id) throw new GameError('self', 'You already have your own notes.');
  const blocks = (await q.query(
    `SELECT blocker_account FROM dm_blocks
      WHERE (blocker_account=$1 AND blocked_account=$2) OR (blocker_account=$2 AND blocked_account=$1)`,
    [recipient.account_id, ch.account_id])).rows;
  if (blocks.some((row: DomainValue) => row.blocker_account === recipient.account_id))
    throw new GameError('blocked', "The line is dead — they're not taking your calls.");
  if (blocks.some((row: DomainValue) => row.blocker_account === ch.account_id))
    throw new GameError('you_blocked', 'You blocked this line — unblock it to talk.');
  if (!await hasContact(q, ch.account_id, recipient.account_id))
    throw new GameError('contact', 'Meet them or get their number before passing along gossip.');
  const intel: DomainValue = await readPlayerIntel(q, ch.account_id, targetId);
  if (!intel) throw new GameError('unknown_player', 'You have no information about them to share.');
  const target = (await q.query('SELECT account_id FROM characters WHERE id=$1', [targetId])).rows[0];
  if (target?.account_id === recipient.account_id)
    throw new GameError('self', 'They already know their own business.');
  const facts: DomainValue = { id: intel.id, name: intel.name, npc: intel.npc };
  if (intel.level !== undefined) facts.level = intel.level;
  if (intel.loc !== undefined) facts.loc = intel.loc;
  if (intel.guardPrice !== undefined) facts.guardPrice = intel.guardPrice;
  if (intel.fronts !== undefined) facts.fronts = intel.fronts;
  if (intel.lfg === true) { facts.lfg = true; facts.lfgAt = intel.lfgAt; }
  const previous: DomainValue = await readPlayerIntel(q, recipient.account_id, targetId);
  const improves = !previous || (new Date(previous.observedAt) < new Date(intel.observedAt)
    && (intel.loc !== undefined || previous.loc === undefined));
  if (improves) await saveIntel(q, recipient.account_id, targetId, facts, 'gossip', ch.name, intel.observedAt);
  if (improves && typeof h?.notify === 'function')
    await h.notify(q, recipient.id, 'intel_shared', {
    from: ch.name, target: intel.id, name: intel.name });
  return { ok: true, op: 'intel_share', intel: { ...intel, source: 'gossip', sourceName: ch.name } };
}

export async function meetPlayer(ch: CharacterRecord, victim: CharacterRecord, _client?: Queryable, h?: ActionContext) {
  if (ch.id === victim.id) throw new GameError('self', "You already know yourself.");
  if (jailed(ch)) throw new GameError('jailed', 'No introductions from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to meet anyone.");
  if (safeHoused(ch)) throw new GameError('safe', "No introductions from a safehouse — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', "No introductions while under marshal protection.");
  if (!victim.alive || jailed(victim) || hospitalized(victim) || safeHoused(victim) || witproActive(victim)
    || sleepWindowActive(victim, h?.victimAcct) || victim.loc !== ch.loc)
    throw new GameError('unavailable', 'They are not here to meet.');
  return { ok: true, op: 'intel_meet', met: observation(victim) };
}
