// THE CELLPHONE (founder-directed): a personal inbox + player-to-player DIRECT MESSAGES.
// Two halves, both pure talk — ZERO §10.4 surface (no currency ever rides the phone):
//   THE INBOX  — the existing `notifications` stream (every "something happened TO you" event:
//                convoy jacked, contract posted, tribute due, fee credited, …) surfaced as a
//                readable list WITHOUT flipping `delivered` (that flag belongs to the WS backfill —
//                the phone PEEKS; GET /v1/notifications remains the one delivery-marking read).
//   THE LINE   — DMs between players, ACCOUNT-keyed on both sides so a thread survives death and
//                rename (the bloodline keeps its phone; the heir picks it up). Name snapshots per
//                line (the troll-box discipline); the counterpart's CURRENT living street is
//                resolved for display + reply targeting.
// Discipline: cleanText + 240-char clamp + a 2s per-account flood brake (the postChat trio);
// self-DM blocked; a recipient with no living street still receives (the heir reads it later).
// Retention: the worker's 30-day sweep. STEP TWO: BLOCKED LINES — `dm_blocks`, account-level both
// sides (a block outlives death: you blocked the BLOODLINE; the heir stays blocked until you
// relent). A blocked sender gets an honest 'blocked' (no silent drop — this is a mafia game, they
// can know you hung up on them); blocking someone also stops YOU messaging them ('you_blocked',
// unblock to talk). Blocks gate only DMs — game events (a jump, a contract) still notify: you can
// mute a man's mouth, never the city.
import crypto from 'crypto';
import { dbCaps } from './db.js';
import { GameError, cleanText, notify } from './game.js';
import { hasContact, recordContact } from './contacts.js';
import { recordPlayerIntel, readPlayerIntel } from './playerintel.js';

const DM_MAX_LEN = 240;
const DM_BRAKE_MS = 2000;
const lastDmAt = new Map(); // accountId -> ms (in-process flood brake, the lastChatAt twin)
const capMap = (m, cap = 20000) => { while (m.size > cap) m.delete(m.keys().next().value); };

const livingChar = async (pool, accountId) =>
  (await pool.query('SELECT id, name, account_id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];

const UNKNOWN_LINE = 'Unknown caller';
async function knownLineName(pool, accountId, target) {
  const intel = await readPlayerIntel(pool, accountId, target.id);
  if (intel?.name) return intel.name;
  const message = (await pool.query(
    `SELECT from_account, from_name, to_name FROM dm_messages
      WHERE (from_account=$1 AND to_account=$2) OR (from_account=$2 AND to_account=$1)
      ORDER BY at DESC LIMIT 1`, [accountId, target.account_id])).rows[0];
  if (message) return message.from_account === accountId ? message.to_name : message.from_name;
  if (await hasContact(pool, accountId, target.account_id)) {
    const live = await livingChar(pool, target.account_id);
    if (live) return live.name;
    return (await pool.query('SELECT name FROM characters WHERE id=$1', [target.id])).rows[0]?.name || UNKNOWN_LINE;
  }
  return UNKNOWN_LINE;
}

// ── send a DM to the player behind a character id (alive or dead — the ACCOUNT is the line) ──
export async function sendDm(pool, fromAccountId, targetCharacterId, text) {
  const body = cleanText(text ?? '').trim().slice(0, DM_MAX_LEN);
  if (!body) throw new GameError('empty', 'Say something.');
  const me = await livingChar(pool, fromAccountId);
  if (!me) throw new GameError('no_character', 'No living street — no phone.');
  const target = (await pool.query('SELECT id, name, account_id, alive FROM characters WHERE id=$1',
    [targetCharacterId])).rows[0];
  if (!target) throw new GameError('gone', 'Nobody answers that number.');
  if (target.account_id === fromAccountId) throw new GameError('self', 'Talking to yourself again.');
  // BLOCKED LINES (step two) — both directions, before the brake (a gate, not a landed line)
  const blocks = (await pool.query(
    `SELECT blocker_account FROM dm_blocks
      WHERE (blocker_account=$1 AND blocked_account=$2) OR (blocker_account=$2 AND blocked_account=$1)`,
    [target.account_id, fromAccountId])).rows;
  if (blocks.some((b) => b.blocker_account === target.account_id))
    throw new GameError('blocked', "The line is dead — they're not taking your calls.");
  if (blocks.some((b) => b.blocker_account === fromAccountId))
    throw new GameError('you_blocked', 'You blocked this line — unblock it to talk.');
  // STREET LIFE (the black book): numbers are DISCOVERABLE, never free — you can only dial a line
  // you HOLD (met them on the street, tapped them, or they called you first). After the blocks
  // gate (a block is a harder truth than a missing number), before the brake (a gate, not a line).
  if (!(await hasContact(pool, fromAccountId, target.account_id)))
    throw new GameError('no_number', "You don't have their number — meet them on the street, or put a wire on them.");
  // the flood brake LAST — semantic errors surface first, and only a landed line arms it
  const last = lastDmAt.get(fromAccountId) || 0;
  if (Date.now() - last < DM_BRAKE_MS) throw new GameError('slow_down', 'Easy — one message at a time.');
  // to_name: the line's CURRENT holder if the named street is dead (the heir answers the phone)
  let toName = target.name;
  if (!target.alive) {
    const heir = await livingChar(pool, target.account_id);
    if (heir) toName = heir.name;
  }
  const id = crypto.randomUUID();
  if (dbCaps.skipLocked && typeof pool?.connect === 'function') {
    const lockKey = crypto.createHash('sha256').update(`omerta:dm-brake:${fromAccountId}`).digest().readInt32BE(0);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [0x444d4252, lockKey]);
      const recent = (await client.query(
        "SELECT id FROM dm_messages WHERE from_account=$1 AND at > now() - interval '2 seconds' ORDER BY at DESC LIMIT 1",
        [fromAccountId])).rows[0];
      if (recent) throw new GameError('slow_down', 'Easy — one message at a time.');
      await client.query('INSERT INTO dm_messages (id, from_account, to_account, from_name, to_name, body) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, fromAccountId, target.account_id, me.name, toName, body]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { client.release(); }
  } else {
    await pool.query('INSERT INTO dm_messages (id, from_account, to_account, from_name, to_name, body) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, fromAccountId, target.account_id, me.name, toName, body]);
  }
  lastDmAt.set(fromAccountId, Date.now()); capMap(lastDmAt);
  // ringing someone reveals YOUR number to them — the recipient can now call back (best-effort)
  await recordContact(pool, target.account_id, fromAccountId, 'called');
  await recordPlayerIntel(pool, target.account_id, me, { source: 'called', sourceName: me.name, location: false }).catch(() => {});
  // ring the recipient's LIVING street: a normal notification (inbox row + live WS push).
  // notify() only needs a query()-capable handle — the pool works outside a txn (best-effort:
  // the DM row is already committed; a dead line just waits for the heir).
  try {
    const rcpt = await livingChar(pool, target.account_id);
    if (rcpt) await notify(pool, rcpt.id, 'dm', { from: me.name, fromCharacter: me.id, preview: body.slice(0, 80) });
  } catch { /* the ring is decorative — the message stands */ }
  // `phone` names the SYSTEM (the crew:'formed' / exchange:'listed' precedent) — never the absence
  // of a field, which holds exactly until a sibling grows one. `to` is the name this function has
  // already resolved (the heir answers the phone), which describe() has no way to look up itself.
  return { ok: true, id, phone: 'sent', to: toName };
}

// ── the phone board: threads (grouped by counterpart account) + an inbox PEEK ──
export async function phoneBoard(pool, accountId) {
  const me = await livingChar(pool, accountId);
  // flat query, grouped in JS (the /v1/gangs two-flat-queries pg-mem precedent)
  const rows = (await pool.query(
    `SELECT * FROM dm_messages WHERE from_account=$1 OR to_account=$1 ORDER BY at DESC LIMIT 300`,
    [accountId])).rows;
  const threads = new Map(); // counterpart account -> thread
  let unreadDm = 0;
  for (const m of rows) {
    const mine = m.from_account === accountId;
    const other = mine ? m.to_account : m.from_account;
    const unread = !mine && !m.seen;
    if (unread) unreadDm += 1;
    let t = threads.get(other);
    if (!t) {
      t = { account: other, name: mine ? m.to_name : m.from_name,
        last: { text: m.body, at: m.at, fromMe: mine }, unread: 0 };
      threads.set(other, t);
    }
    if (unread) t.unread += 1;
  }
  // resolve each counterpart's CURRENT living street (reply target + fresh name); a line with no
  // living street shows the snapshot name and replyable:false (the heir will pick it up)
  const others = [...threads.keys()];
  if (others.length) {
    const ph = others.map((_, i) => `$${i + 1}`).join(',');
    const live = (await pool.query(
      `SELECT id, name, account_id FROM characters WHERE alive AND account_id IN (${ph})`, others)).rows;
    for (const c of live) {
      const t = threads.get(c.account_id);
      if (t) { t.name = c.name; t.characterId = c.id; }
    }
  }
  // the inbox PEEK — recent notifications WITHOUT flipping delivered (that's the WS backfill's flag)
  let inbox = [], unreadInbox = 0;
  if (me) {
    const ns = (await pool.query(
      'SELECT id, type, payload, delivered, created_at FROM notifications WHERE character_id=$1 ORDER BY created_at DESC LIMIT 30',
      [me.id])).rows;
    inbox = ns.map((n) => ({ id: n.id, type: n.type, payload: JSON.parse(n.payload), unread: !n.delivered, at: n.created_at }));
    unreadInbox = inbox.filter((n) => n.unread).length;
  }
  // account UUIDs are NEVER exposed to clients (the closeSocketsOnKill discipline) — threads are
  // keyed for the client by the counterpart's living characterId; a dead line simply can't be
  // opened until the heir rises (the already-sent messages are waiting for them, not for you).
  const blocks = await blockList(pool, accountId);
  return { threads: [...threads.values()].map(({ account, ...t }) =>
      ({ ...t, replyable: !!t.characterId, blocked: blocks.set.has(account) })),
    blocks: blocks.list, unreadDm, inbox, unreadInbox };
}

// ── STEP TWO: block / unblock a line (by any character id on that bloodline) ──
export async function blockLine(pool, accountId, targetCharacterId) {
  const target = (await pool.query('SELECT id, account_id FROM characters WHERE id=$1',
    [targetCharacterId])).rows[0];
  if (!target) throw new GameError('gone', 'Nobody answers that number.');
  if (target.account_id === accountId) throw new GameError('self', 'You cannot block your own line.');
  // An unfamiliar line can be blocked without turning its ID into a name lookup.
  const name = await knownLineName(pool, accountId, target);
  await pool.query(
    `INSERT INTO dm_blocks (blocker_account, blocked_account, name) VALUES ($1,$2,$3)
     ON CONFLICT (blocker_account, blocked_account) DO NOTHING`,
    [accountId, target.account_id, name]);
  return { ok: true, phone: 'blocked', blocked: name };
}
export async function unblockLine(pool, accountId, targetCharacterId) {
  const target = (await pool.query('SELECT account_id FROM characters WHERE id=$1',
    [targetCharacterId])).rows[0];
  if (!target) throw new GameError('gone', 'Nobody answers that number.');
  const r = await pool.query('DELETE FROM dm_blocks WHERE blocker_account=$1 AND blocked_account=$2 RETURNING name',
    [accountId, target.account_id]);
  if (!r.rowCount) throw new GameError('not_blocked', 'That line was never blocked.');
  return { ok: true, phone: 'unblocked', unblocked: r.rows[0].name };
}
// my block list, client-keyed by the blocked bloodline's LIVING character (the no-UUID discipline);
// a line with no living street still shows (snapshot name) — unblockable once the heir rises.
async function blockList(pool, accountId) {
  const rows = (await pool.query('SELECT blocked_account, name FROM dm_blocks WHERE blocker_account=$1 ORDER BY at',
    [accountId])).rows;
  if (!rows.length) return { list: [], set: new Set() };
  const ph = rows.map((_, i) => `$${i + 1}`).join(',');
  const live = (await pool.query(
    `SELECT id, account_id FROM characters WHERE alive AND account_id IN (${ph})`,
    rows.map((r) => r.blocked_account))).rows;
  const byAcct = new Map(live.map((c) => [c.account_id, c]));
  return {
    list: rows.map((r) => { const c = byAcct.get(r.blocked_account);
      return { name: r.name, characterId: c?.id || null }; }),
    set: new Set(rows.map((r) => r.blocked_account)),
  };
}

// ── read one thread (by the counterpart's character id) — marks their lines to me as seen ──
export async function readThread(pool, accountId, counterpartCharacterId) {
  const target = (await pool.query('SELECT id, name, account_id, alive FROM characters WHERE id=$1',
    [counterpartCharacterId])).rows[0];
  if (!target) throw new GameError('gone', 'Nobody answers that number.');
  if (target.account_id === accountId) throw new GameError('self', 'That is your own line.');
  const rows = (await pool.query(
    `SELECT * FROM dm_messages
      WHERE (from_account=$1 AND to_account=$2) OR (from_account=$2 AND to_account=$1)
      ORDER BY at DESC LIMIT 100`, [accountId, target.account_id])).rows;
  if (!rows.length && !(await hasContact(pool, accountId, target.account_id)))
    throw new GameError('no_number', "You don't have their number — meet them on the street first.");
  await pool.query('UPDATE dm_messages SET seen=true WHERE to_account=$1 AND from_account=$2 AND NOT seen',
    [accountId, target.account_id]);
  const live = await livingChar(pool, target.account_id);
  const iBlocked = (await pool.query('SELECT 1 FROM dm_blocks WHERE blocker_account=$1 AND blocked_account=$2',
    [accountId, target.account_id])).rowCount > 0;
  return { with: { name: live?.name || target.name,
      characterId: live?.id || null, replyable: !!live && !iBlocked, blocked: iBlocked },
    messages: rows.reverse().map((m) => ({ fromMe: m.from_account === accountId,
      who: m.from_name, text: m.body, at: m.at })) };
}
