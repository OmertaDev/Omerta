import type { DbPool, DomainValue } from './types.ts';
// THE CELLPHONE (founder-directed): a personal inbox + player-to-player DIRECT MESSAGES.
import crypto from 'crypto';
import { GameError, cleanText, notify } from './game.ts';
import { inHole } from './rules.ts';
import { hasContact, recordContact } from './contacts.ts';
import { recordPlayerIntel, readPlayerIntel } from './playerintel.ts';

const DM_MAX_LEN = 240;
const DM_BRAKE_MS = 2000;
const lastDmAt = new Map<DomainValue, DomainValue>(); // accountId -> ms (in-process flood brake, the lastChatAt twin)
const capMap = (m: DomainValue, cap = 20000) => { while (m.size > cap) m.delete(m.keys().next().value); };

const livingChar = async (pool: DbPool, accountId: DomainValue) =>
  (await pool.query('SELECT id, name, account_id, jail_until, hole_until, sleep_until FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];

const UNKNOWN_LINE = 'Unknown caller';
async function knownLineName(pool: DbPool, accountId: DomainValue, target: DomainValue) {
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
export async function sendDm(pool: DbPool, fromAccountId: DomainValue, targetCharacterId: DomainValue, text: DomainValue) {
  const body = cleanText(text ?? '').trim().slice(0, DM_MAX_LEN);
  if (!body) throw new GameError('empty', 'Say something.');
  const me = await livingChar(pool, fromAccountId);
  if (!me) throw new GameError('no_character', 'No living street — no phone.');
  if (inHole(me)) throw new GameError('hole', "You're in the hole — no phone calls from solitary.");
  const target = (await pool.query('SELECT id, name, account_id, alive, is_npc FROM characters WHERE id=$1',
    [targetCharacterId])).rows[0];
  if (!target) throw new GameError('gone', 'Nobody answers that number.');
  if (target.is_npc) throw new GameError('npc', 'That line belongs to a street regular — they do not take DMs.');
  if (target.account_id === fromAccountId) throw new GameError('self', 'Talking to yourself again.');
  const blocks = (await pool.query(
    `SELECT blocker_account FROM dm_blocks
      WHERE (blocker_account=$1 AND blocked_account=$2) OR (blocker_account=$2 AND blocked_account=$1)`,
    [target.account_id, fromAccountId])).rows;
  if (blocks.some((b: DomainValue) => b.blocker_account === target.account_id))
    throw new GameError('blocked', "The line is dead — they're not taking your calls.");
  if (blocks.some((b: DomainValue) => b.blocker_account === fromAccountId))
    throw new GameError('you_blocked', 'You blocked this line — unblock it to talk.');
  if (!(await hasContact(pool, fromAccountId, target.account_id)))
    throw new GameError('no_number', "You don't have their number — meet them on the street, or put a wire on them.");
  const last = lastDmAt.get(fromAccountId) || 0;
  if (Date.now() - last < DM_BRAKE_MS) throw new GameError('slow_down', 'Easy — one message at a time.');
  let toName = target.name;
  if (!target.alive) {
    const heir = await livingChar(pool, target.account_id);
    if (heir) toName = heir.name;
  }
  const waking = Boolean(me.sleep_until && new Date(me.sleep_until).getTime() > Date.now());
  const id = crypto.randomUUID();
  if (typeof pool?.connect === 'function') {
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
      if (waking) await client.query('UPDATE characters SET sleep_until=NULL WHERE id=$1', [me.id]);
      await client.query('COMMIT');
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { client.release(); }
  } else {
    await pool.query('INSERT INTO dm_messages (id, from_account, to_account, from_name, to_name, body) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, fromAccountId, target.account_id, me.name, toName, body]);
    if (waking) await pool.query('UPDATE characters SET sleep_until=NULL WHERE id=$1', [me.id]);
  }
  lastDmAt.set(fromAccountId, Date.now()); capMap(lastDmAt);
  await recordContact(pool, target.account_id, fromAccountId, 'called');
  await recordPlayerIntel(pool, target.account_id, me, { source: 'called', sourceName: me.name, location: false }).catch(() => {});
  try {
    const rcpt = await livingChar(pool, target.account_id);
    if (rcpt) await notify(pool, rcpt.id, 'dm', { from: me.name, fromCharacter: me.id, preview: body.slice(0, 80) });
  } catch { /* the ring is decorative — the message stands */ }
  return { ok: true, id, phone: 'sent', to: toName };
}

// ── the phone board: threads (grouped by counterpart account) + an inbox PEEK ──
export async function phoneBoard(pool: DbPool, accountId: DomainValue) {
  const me = await livingChar(pool, accountId);
  const rows = (await pool.query(
    `SELECT * FROM dm_messages WHERE from_account=$1 OR to_account=$1 ORDER BY at DESC LIMIT 300`,
    [accountId])).rows;
  const threads = new Map<DomainValue, DomainValue>(); // counterpart account -> thread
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
  const others = [...threads.keys()];
  if (others.length) {
    const ph = others.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
    const live = (await pool.query(
      `SELECT id, name, account_id FROM characters WHERE alive AND account_id IN (${ph})`, others)).rows;
    for (const c of live) {
      const t = threads.get(c.account_id);
      if (t) { t.name = c.name; t.characterId = c.id; t.alive = true; }
    }
    const deadOthers = others.filter((acct: DomainValue) => !threads.get(acct)?.characterId);
    if (deadOthers.length) {
      const dph = deadOthers.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
      const dead = (await pool.query(
        `SELECT id, name, account_id, created_at FROM characters WHERE account_id IN (${dph}) ORDER BY created_at DESC`,
        deadOthers)).rows;
      for (const c of dead) {
        const t = threads.get(c.account_id);
        if (t && !t.characterId) { t.characterId = c.id; t.alive = false; }
      }
    }
  }
  let inbox: DomainValue[] = [], unreadInbox = 0;
  if (me) {
    const parsePayload = (raw: DomainValue): Record<string, DomainValue> => {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
      if (typeof raw !== 'string' || !raw) return {};
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    };
    const ns = (await pool.query(
      'SELECT id, type, payload, delivered, created_at FROM notifications WHERE character_id=$1 ORDER BY created_at DESC LIMIT 30',
      [me.id])).rows;
    inbox = ns.map((n: DomainValue) => ({ id: n.id, type: n.type, payload: parsePayload(n.payload), unread: !n.delivered, at: n.created_at }));
    unreadInbox = inbox.filter((n: DomainValue) => n.unread).length;
  }
  const blocks = await blockList(pool, accountId);
  return { threads: [...threads.values()].map(({ account, alive, ...t }: DomainValue) => {
      const blocked = blocks.set.has(account);
      return { ...t, replyable: !!alive && !blocked, blocked };
    }),
    blocks: blocks.list, unreadDm, inbox, unreadInbox };
}

// ── STEP TWO: block / unblock a line (by any character id on that bloodline) ──
export async function blockLine(pool: DbPool, accountId: DomainValue, targetCharacterId: DomainValue) {
  const target = (await pool.query('SELECT id, account_id FROM characters WHERE id=$1',
    [targetCharacterId])).rows[0];
  if (!target) throw new GameError('gone', 'Nobody answers that number.');
  if (target.account_id === accountId) throw new GameError('self', 'You cannot block your own line.');
  const name = await knownLineName(pool, accountId, target);
  await pool.query(
    `INSERT INTO dm_blocks (blocker_account, blocked_account, name) VALUES ($1,$2,$3)
     ON CONFLICT (blocker_account, blocked_account) DO NOTHING`,
    [accountId, target.account_id, name]);
  return { ok: true, phone: 'blocked', blocked: name };
}
export async function unblockLine(pool: DbPool, accountId: DomainValue, targetCharacterId: DomainValue) {
  const target = (await pool.query('SELECT account_id FROM characters WHERE id=$1',
    [targetCharacterId])).rows[0];
  if (!target) throw new GameError('gone', 'Nobody answers that number.');
  const r = await pool.query('DELETE FROM dm_blocks WHERE blocker_account=$1 AND blocked_account=$2 RETURNING name',
    [accountId, target.account_id]);
  if (!r.rowCount) throw new GameError('not_blocked', 'That line was never blocked.');
  return { ok: true, phone: 'unblocked', unblocked: r.rows[0].name };
}
async function blockList(pool: DbPool, accountId: DomainValue) {
  const rows = (await pool.query('SELECT blocked_account, name FROM dm_blocks WHERE blocker_account=$1 ORDER BY at',
    [accountId])).rows;
  if (!rows.length) return { list: [], set: new Set() };
  const ph = rows.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
  const accts = rows.map((r: DomainValue) => r.blocked_account);
  const live = (await pool.query(
    `SELECT id, account_id FROM characters WHERE alive AND account_id IN (${ph})`,
    accts)).rows;
  const byAcct = new Map(live.map((c: DomainValue) => [c.account_id, c]));
  const deadAccts = accts.filter((a: DomainValue) => !byAcct.has(a));
  if (deadAccts.length) {
    const dph = deadAccts.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
    const dead = (await pool.query(
      `SELECT id, account_id, created_at FROM characters WHERE account_id IN (${dph}) ORDER BY created_at DESC`,
      deadAccts)).rows;
    for (const c of dead) {
      if (!byAcct.has(c.account_id)) byAcct.set(c.account_id, c);
    }
  }
  return {
    list: rows.map((r: DomainValue) => { const c = byAcct.get(r.blocked_account);
      return { name: r.name, characterId: c?.id || null }; }),
    set: new Set(rows.map((r: DomainValue) => r.blocked_account)),
  };
}

// ── read one thread (by the counterpart's character id) — marks their lines to me as seen ──
export async function readThread(pool: DbPool, accountId: DomainValue, counterpartCharacterId: DomainValue) {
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
    messages: rows.reverse().map((m: DomainValue) => ({ fromMe: m.from_account === accountId,
      who: m.from_name, text: m.body, at: m.at })) };
}
