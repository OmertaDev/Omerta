import type { CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// Circle milestones reuse information the viewer can already read: their own inbox, crew shares,
// and public street-record feats (kills, marquee wins, big scores, prize bouts) by living circle peers.
const TYPES = ['mastery_up', 'protege_milestone', 'protege_graduated', 'mentor_accepted', 'crew_objective_done'];
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const scrub = (s: DomainValue, fallback = '') => String(s ?? fallback).replace(UUID_RE, '').replace(/\s+/g, ' ').trim();

export async function circleHighlights(
  client: PoolClientLike,
  chOrAcctIds: CharacterRecord | DomainValue[],
  extraAcctIds?: DomainValue[],
) {
  const highlights: DomainValue[] = [];
  const acctMeta = new Map<string, { relation: string; since: Date }>();
  const remember = (acctId: DomainValue, relation: string, since: DomainValue = 0) => {
    const key = String(acctId || '').trim();
    if (!key || acctMeta.has(key)) return;
    const d = since instanceof Date ? since : new Date(since || 0);
    acctMeta.set(key, { relation, since: Number.isFinite(d.getTime()) ? d : new Date(0) });
  };

  if (Array.isArray(chOrAcctIds)) {
    for (const aid of chOrAcctIds) remember(aid, 'circle', 0);
  } else if (chOrAcctIds && typeof chOrAcctIds === 'object') {
    const ch = chOrAcctIds;
    const rows = (await client.query(
      `SELECT id, type, payload, created_at FROM notifications
        WHERE character_id=$1 AND type IN ($2,$3,$4,$5,$6)
        ORDER BY created_at DESC LIMIT 20`, [ch.id, ...TYPES])).rows;
    for (const row of rows) {
      let p: DomainValue;
      try { p = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload; } catch { continue; }
      if (!p || typeof p !== 'object') continue;
      const base = { id: row.id, at: row.created_at, source: 'inbox', relation: 'you' };
      if (row.type === 'mastery_up') {
        highlights.push({ ...base, kind: 'mastery', who: scrub(ch.name, 'You'),
          text: `${scrub(p.name, 'A trade')} reached ${scrub(p.rank, 'a new rank')} (level ${Number(p.lvl) || 1})` });
      } else if (row.type === 'protege_milestone') {
        highlights.push({ ...base, kind: 'mentor', relation: 'protégé',
          who: scrub(p.protege, 'Your protégé'), text: `reached level ${Number(p.lvl) || 1}` });
      } else if (row.type === 'protege_graduated') {
        highlights.push({ ...base, kind: 'mentor', relation: 'protégé',
          who: scrub(p.protege, 'Your protégé'), text: 'graduated from your mentorship' });
      } else if (row.type === 'mentor_accepted') {
        highlights.push({ ...base, kind: 'mentor', relation: 'protégé',
          who: scrub(p.protege, 'A newcomer'), text: 'began their mentorship with you' });
      } else {
        highlights.push({ ...base, kind: 'objective', relation: 'crew', who: 'Your crew', text: 'completed its shared objective' });
      }
    }
    remember(ch.account_id, 'you', 0);
    const mine = (await client.query('SELECT crew_id, joined_at FROM crew_members WHERE account_id=$1', [ch.account_id])).rows[0];
    if (mine) {
      const joinedAt = mine.joined_at || new Date(0);
      const messages = (await client.query(
        `SELECT id, name, body, at FROM chat_messages
          WHERE channel=$1 AND at >= $2 AND body LIKE $3 ORDER BY at DESC LIMIT 20`,
        [`crew:${mine.crew_id}`, joinedAt, '[Milestone] %'])).rows;
      for (const m of messages) {
        highlights.push({ id: m.id, at: m.at, kind: 'shared', source: 'crew message',
          relation: 'crew', who: scrub(m.name, 'Crewmate'), text: scrub(String(m.body).slice('[Milestone] '.length)) });
      }
      const crewMates = (await client.query('SELECT account_id FROM crew_members WHERE crew_id=$1 LIMIT 20', [mine.crew_id])).rows;
      for (const cm of crewMates) remember(cm.account_id, 'crew', joinedAt);
    }
    const myGang = (await client.query('SELECT gang_id, joined_at FROM gang_members WHERE character_id=$1', [ch.id])).rows[0];
    if (myGang?.gang_id) {
      const famMates = (await client.query(
        'SELECT c.account_id FROM gang_members gm JOIN characters c ON c.id = gm.character_id WHERE gm.gang_id=$1 AND c.alive LIMIT 25',
        [myGang.gang_id],
      )).rows;
      for (const fm of famMates) remember(fm.account_id, 'family', myGang.joined_at || 0);
    }
    const mar = (await client.query(
      'SELECT account_a, account_b, created_at FROM dynasty_marriages WHERE (account_a=$1 OR account_b=$1) AND accepted LIMIT 1',
      [ch.account_id],
    )).rows[0];
    if (mar) {
      remember(mar.account_a === ch.account_id ? mar.account_b : mar.account_a, 'spouse', mar.created_at || 0);
    }
    const contacts = (await client.query(
      'SELECT contact_account, met_at FROM contacts WHERE owner_account=$1 ORDER BY met_at DESC LIMIT 20',
      [ch.account_id],
    )).rows;
    for (const ct of contacts) remember(ct.contact_account, 'contact', ct.met_at || 0);
  }

  if (Array.isArray(extraAcctIds)) {
    for (const aid of extraAcctIds) remember(aid, 'circle', 0);
  }

  const acctIds = [...acctMeta.keys()].slice(0, 40);
  if (acctIds.length > 0) {
    const acctPh = acctIds.map((_, i) => `$${i + 1}`).join(',');
    const liveChars = (await client.query(
      `SELECT id, account_id, name FROM characters WHERE alive AND account_id IN (${acctPh})`,
      acctIds,
    )).rows;
    const charByAcct = new Map<string, string>();
    const acctByName = new Map<string, string>();
    for (const lc of liveChars) {
      const cleanName = scrub(lc.name);
      if (!cleanName) continue;
      charByAcct.set(String(lc.account_id), cleanName);
      acctByName.set(cleanName, String(lc.account_id));
    }
    const liveAccts = [...charByAcct.keys()];
    if (liveAccts.length > 0) {
      const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const livePh = liveAccts.map((_, i) => `$${i + 1}`).join(',');

      const kills = (await client.query(
        `SELECT id, killer_account, victim_name, at FROM kill_log
          WHERE killer_account IN (${livePh}) AND at > $${liveAccts.length + 1}
          ORDER BY at DESC LIMIT 10`,
        [...liveAccts, cutoff],
      )).rows;
      for (const k of kills) {
        const aid = String(k.killer_account);
        const meta = acctMeta.get(aid);
        const who = charByAcct.get(aid);
        if (!meta || !who || new Date(k.at).getTime() < meta.since.getTime()) continue;
        highlights.push({
          id: `kill:${k.id}`,
          at: k.at,
          kind: 'kill',
          source: 'kill log',
          relation: meta.relation,
          who,
          text: `put ${scrub(k.victim_name, 'a rival')} in the ground`,
        });
      }

      const liveNames = [...acctByName.keys()];
      if (liveNames.length > 0) {
        const namePh = liveNames.map((_, i) => `$${i + 1}`).join(',');
        const wins = (await client.query(
          `SELECT id, kind, headline, winner_name, pool, resolved_at FROM event_results
            WHERE winner_name IN (${namePh}) AND resolved_at > $${liveNames.length + 1}
            ORDER BY resolved_at DESC LIMIT 10`,
          [...liveNames, cutoff],
        )).rows;
        for (const w of wins) {
          const wName = scrub(w.winner_name);
          const aid = acctByName.get(wName);
          const meta = aid ? acctMeta.get(aid) : null;
          if (!meta || !wName || new Date(w.resolved_at).getTime() < meta.since.getTime()) continue;
          const poolAmt = Math.floor(Number(w.pool || 0));
          highlights.push({
            id: `event:${w.id}`,
            at: w.resolved_at,
            kind: 'event_win',
            source: 'marquee',
            relation: meta.relation,
            who: wName,
            text: poolAmt > 0
              ? `won ${scrub(w.kind, 'marquee event').replace(/_/g, ' ')} ($${poolAmt.toLocaleString()} pool)`
              : scrub(w.headline, `won ${scrub(w.kind, 'a marquee event')}`),
          });
        }
      }

      const milestones = (await client.query(
        `SELECT id, account_id, event, props, at FROM telemetry
          WHERE account_id IN (${livePh})
            AND event IN ('heist_score', 'boxing_bout')
            AND at > $${liveAccts.length + 1}
          ORDER BY at DESC LIMIT 12`,
        [...liveAccts, cutoff],
      )).rows;
      for (const m of milestones) {
        const aid = String(m.account_id);
        const meta = acctMeta.get(aid);
        const who = charByAcct.get(aid);
        if (!meta || !who || new Date(m.at).getTime() < meta.since.getTime()) continue;
        let p: DomainValue = {};
        try { p = typeof m.props === 'string' ? JSON.parse(m.props) : (m.props || {}); } catch { p = {}; }
        if (m.event === 'heist_score') {
          const pot = Math.floor(Number(p?.pot || 0));
          const jobLabel = scrub(p?.job, 'a crew score');
          highlights.push({
            id: `tel:${m.id}`,
            at: m.at,
            kind: 'heist',
            source: 'big scores',
            relation: meta.relation,
            who,
            text: pot > 0 ? `pulled ${jobLabel} ($${pot.toLocaleString()} score)` : `pulled ${jobLabel} with a crew`,
          });
        } else if (m.event === 'boxing_bout' && p?.win !== false) {
          const purse = Math.floor(Number(p?.amt ?? p?.stake ?? p?.purse ?? 0));
          highlights.push({
            id: `tel:${m.id}`,
            at: m.at,
            kind: 'boxing',
            source: 'prize ring',
            relation: meta.relation,
            who,
            text: purse > 0 ? `won a sanctioned bout ($${purse.toLocaleString()} stake)` : 'won a sanctioned boxing bout',
          });
        }
      }
    }
  }

  return highlights
    .sort((a: DomainValue, b: DomainValue) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 20);
}
