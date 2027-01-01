import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE BLACK BOOK + THE CALL (STREET LIFE, task #318 — founder-directed).
import crypto from 'node:crypto';
import { GameError, notify } from './game.ts';
import { CONTACTS, GOODS, DISTRICTS, goodPriceOf, goodMinLevelOf, levelOf, contactRankOf, contactNextRank, contactStandingOf, jailed, hospitalized, safeHoused, witproActive, districtName } from './rules.ts';
import { playerIntelMap } from './playerintel.ts';

const uid = () => crypto.randomUUID();

export async function recordContact(client: Queryable, ownerAccount: DomainValue, contactAccount: DomainValue, how: DomainValue) {
  if (!ownerAccount || !contactAccount || ownerAccount === contactAccount) return;
  const insert = () => client.query(
    'INSERT INTO contacts (owner_account, contact_account, how) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
    [ownerAccount, contactAccount, how]);
  try {
    let sp = true;
    try { await client.query('SAVEPOINT ct_ev'); } catch { sp = false; }
    if (!sp) { await insert(); return; }
    try { await insert(); await client.query('RELEASE SAVEPOINT ct_ev'); }
    catch { await client.query('ROLLBACK TO SAVEPOINT ct_ev').catch(() => {}); }
  } catch { /* the book never blocks the street */ }
}

export async function recordMeeting(client: PoolClientLike, aAccount: DomainValue, bAccount: DomainValue) {
  await recordContact(client, aAccount, bAccount, 'met');
  await recordContact(client, bAccount, aAccount, 'met');
}

export async function hasContact(q: Queryable, ownerAccount: DomainValue, contactAccount: DomainValue) {
  return (await q.query('SELECT 1 FROM contacts WHERE owner_account=$1 AND contact_account=$2 LIMIT 1',
    [ownerAccount, contactAccount])).rows.length > 0;
}

export async function contactsBoard(pool: DomainValue, accountId: DomainValue) {
  const intel = await playerIntelMap(pool, accountId);
  const rows = (await pool.query(
    `SELECT ct.contact_account, ct.how, ct.met_at, ct.jobs,
            c.id AS char_id, c.name, c.is_npc
       FROM contacts ct
       LEFT JOIN characters c ON c.account_id = ct.contact_account AND c.alive
      WHERE ct.owner_account=$1 ORDER BY ct.met_at DESC LIMIT 200`, [accountId])).rows;
  const lines = Number((await pool.query(
    'SELECT COUNT(*) n FROM contacts WHERE owner_account=$1', [accountId])).rows[0].n);
  const call = (await pool.query(
    `SELECT cc.*, n.name AS npc_name FROM contact_calls cc
       JOIN characters me ON me.account_id=$1 AND me.alive AND me.id = cc.character_id
       LEFT JOIN characters n ON n.id = cc.npc_character AND n.alive
      WHERE cc.expires_at > now()`, [accountId])).rows[0] || null;
  const next = contactNextRank(lines);
  return {
    lines, rank: contactRankOf(lines),
    nextRank: next ? { title: next.title, at: next.at, need: next.at - lines } : null,
    contacts: rows.map((r: DomainValue) => {
      const seen: DomainValue = intel.get(r.char_id);
      return {
        how: r.how, metAt: r.met_at,
        jobs: Number(r.jobs || 0), standing: contactStandingOf(r.jobs).name,
        street: r.char_id ? { id: r.char_id, name: seen?.name || r.name,
          level: seen?.level ?? null, loc: seen?.loc ?? null, npc: !!r.is_npc,
          observedAt: seen?.observedAt || null, source: seen?.source || null,
          sourceName: seen?.sourceName || null } : null,
      };
    }),
    call: call && call.npc_name ? {
      from: call.npc_name, kind: call.kind, good: call.good_id, qty: call.qty ? Number(call.qty) : null,
      district: call.district, pay: Number(call.pay),
      expiresSeconds: Math.max(0, Math.ceil((new Date(call.expires_at).getTime() - Date.now()) / 1000)),
    } : null,
  };
}

export async function contactsLeaderboard(pool: DbPool, limit = 25) {
  const counts = (await pool.query(
    `SELECT ct.owner_account, COUNT(*)::int n FROM contacts ct
       JOIN account_persistent ap ON ap.account_id = ct.owner_account AND NOT ap.agent_flag AND NOT ap.npc_flag
      GROUP BY ct.owner_account`)).rows;
  if (!counts.length) return { book: [] };
  const streets = new Map((await pool.query(
    'SELECT account_id, id, name FROM characters WHERE alive AND NOT is_npc')).rows.map((r: DomainValue) => [r.account_id, r]));
  return {
    book: counts
      .map((c: DomainValue) => ({ lines: Number(c.n), street: streets.get(c.owner_account) }))
      .filter((x: DomainValue) => x.street)
      .sort((a: DomainValue, b: DomainValue) => b.lines - a.lines || String(a.street.id).localeCompare(String(b.street.id)))
      .slice(0, limit)
      .map((x: DomainValue, i: DomainValue) => ({ rank: i + 1, name: x.street.name, characterId: x.street.id,
        lines: x.lines, title: contactRankOf(x.lines) })),
  };
}

// ── THE CALL — worker generation. Bounded: at most GEN_PER_TICK placed per tick, ONE open call
export async function generateContactCalls(pool: DbPool, opts: DomainValue = {}) {
  const out = { placed: 0 };
  const candidates = opts.characterId
    ? (await pool.query(
        `SELECT c.id, c.account_id, c.respect FROM characters c
          WHERE c.id=$1 AND c.alive
            AND NOT EXISTS (SELECT 1 FROM contact_calls cc WHERE cc.character_id = c.id AND cc.expires_at > now())`,
        [opts.characterId])).rows
    : (await pool.query(
        `SELECT DISTINCT c.id, c.account_id, c.respect FROM characters c
           JOIN contacts ct ON ct.owner_account = c.account_id
           JOIN characters n ON n.account_id = ct.contact_account AND n.alive AND n.is_npc
          WHERE c.alive AND NOT c.is_npc
            AND NOT EXISTS (SELECT 1 FROM contact_calls cc WHERE cc.character_id = c.id AND cc.expires_at > now())
          LIMIT 50`)).rows;
  const picked = candidates.map((r: DomainValue) => ({ r, k: Math.random() })).sort((a: DomainValue, b: DomainValue) => a.k - b.k)
    .slice(0, CONTACTS.GEN_PER_TICK).map((x: DomainValue) => x.r);
  for (const ch of picked) {
    try {
      const npcs = (await pool.query(
        `SELECT n.id, n.name, n.cash, n.loc, ct.jobs FROM contacts ct
           JOIN characters n ON n.account_id = ct.contact_account AND n.alive AND n.is_npc
          WHERE ct.owner_account=$1 ORDER BY n.id`, [ch.account_id])).rows;
      if (!npcs.length) continue;
      const npc = opts.npcCharacterId ? npcs.find((n: DomainValue) => n.id === opts.npcCharacterId) : npcs[Math.floor(Math.random() * npcs.length)];
      if (!npc) continue;
      const st = contactStandingOf(npc.jobs);
      const favRow = (await pool.query(
        `SELECT COALESCE(MAX(f.favor), 0)::int AS favor
           FROM city_npc_favors f
           JOIN characters ch_me ON ch_me.id=$1 AND ch_me.generation=f.owner_generation
           JOIN characters ch_npc ON ch_npc.id=f.npc_character_id AND ch_npc.alive AND ch_npc.generation=f.npc_generation
          WHERE f.owner_character_id=$1 AND (f.npc_character_id=$2 OR ch_npc.loc=$3)`,
        [ch.id, npc.id, npc.loc],
      )).rows[0];
      const residentFavor = Math.max(0, Math.min(3, Number(favRow?.favor || 0)));
      const favorPayMult = 1 + residentFavor * 0.05; // up to +15% from district resident favor (strictly capped by NPC cash)
      let kind = opts.kind || (Math.random() < 0.6 ? 'freight' : 'visit');
      let good: DomainValue = null, qty: DomainValue = null, pay = 0;
      if (kind === 'freight') {
        const chLvl = levelOf(Number(ch.respect || 0));
        const unlockedGoods = GOODS.filter((g) => goodMinLevelOf(g.id) <= chLvl);
        const poolGoods = unlockedGoods.length ? unlockedGoods : [GOODS[0]];
        good = poolGoods[Math.floor(Math.random() * poolGoods.length)];
        qty = 1 + Math.floor(Math.random() * CONTACTS.CALL_FREIGHT_MAX_QTY);
        if (opts.goodId) { good = GOODS.find((g: DomainValue) => g.id === opts.goodId) || good; }
        if (opts.qty) qty = opts.qty;
        qty = Math.max(1, Math.min(CONTACTS.CALL_FREIGHT_MAX_QTY, Math.round(qty * st.qtyMult)));
        pay = Math.floor(qty * goodPriceOf(good.id, npc.loc) * CONTACTS.CALL_FREIGHT_PREMIUM_BPS * favorPayMult / 10000);
        if (Number(npc.cash) < pay) kind = 'visit'; // they can't cover the freight — just ask you around
      }
      if (kind === 'visit') {
        good = null; qty = null;
        const tip = Math.floor(CONTACTS.VISIT_TIP * st.tipMult * favorPayMult);
        pay = Number(npc.cash) >= tip ? tip : 0;
      }
      if (pay <= 0) continue; // a broke contact asks for nothing
      const ins = await pool.query(
        `INSERT INTO contact_calls (character_id, npc_character, kind, good_id, qty, district, pay, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (character_id) DO UPDATE SET
           npc_character = EXCLUDED.npc_character,
           kind = EXCLUDED.kind,
           good_id = EXCLUDED.good_id,
           qty = EXCLUDED.qty,
           district = EXCLUDED.district,
           pay = EXCLUDED.pay,
           expires_at = EXCLUDED.expires_at
         WHERE contact_calls.expires_at <= now()`,
        [ch.id, npc.id, kind, good?.id || null, qty, npc.loc, pay, new Date(Date.now() + CONTACTS.CALL_TTL_MS)]);
      if (!ins.rowCount) continue;
      await notify(pool, ch.id, 'contact_call', {
        from: npc.name, kind, good: good?.id, qty, district: npc.loc, pay,
        ...(residentFavor > 0 ? { residentFavor } : {}),
      }).catch(() => {});
      out.placed++;
    } catch (e: DomainValue) { console.error('[contacts] call generation failed', ch.id, e.message); }
  }
  return out;
}

// ── fulfil the open call — a TWO-PARTY action (withTwoCharacters on the NPC, so both rows are
export async function fulfillCall(ch: CharacterRecord, npc: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No errands from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', "Can't run handoffs from a safehouse — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No street handoffs under witness protection.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition — see the Doc first.");
  const call = (await client.query(
    'SELECT * FROM contact_calls WHERE character_id=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!call || new Date(call.expires_at) < new Date()) throw new GameError('no_call', 'Nobody is waiting on you.');
  if (call.npc_character !== npc.id) throw new GameError('wrong_contact', 'That is not who called you.');
  if (ch.loc !== call.district)
    throw new GameError('district', `They're waiting at ${districtName(call.district)} — travel there first.`, { district: call.district });
  if (npc.loc !== call.district || jailed(npc) || hospitalized(npc) || safeHoused(npc) || witproActive(npc)) {
    await client.query('DELETE FROM contact_calls WHERE character_id=$1', [ch.id]);
    const message = jailed(npc)
      ? "They got pinched since they called — the job's off."
      : hospitalized(npc)
        ? "They ended up under the Doc's care since they called — the job's off."
        : (safeHoused(npc) || witproActive(npc))
          ? "They went to ground since they called — the job's off."
          : "They moved on since they called — the job's off.";
    return { ok: true, call: true, voided: true, from: npc.name, message };
  }
  let live = Infinity;
  if (call.kind === 'freight') {
    const favRow = (await client.query(
      `SELECT COALESCE(MAX(f.favor), 0)::int AS favor
         FROM city_npc_favors f
         JOIN characters ch_me ON ch_me.id=$1 AND ch_me.generation=f.owner_generation
         JOIN characters ch_npc ON ch_npc.id=f.npc_character_id AND ch_npc.alive AND ch_npc.generation=f.npc_generation
        WHERE f.owner_character_id=$1 AND (f.npc_character_id=$2 OR ch_npc.loc=$3)`,
      [ch.id, npc.id, call.district],
    )).rows[0];
    const residentFavor = Math.max(0, Math.min(3, Number(favRow?.favor || 0)));
    const favorPayMult = 1 + residentFavor * 0.05;
    live = Math.floor(Number(call.qty) * goodPriceOf(call.good_id, call.district) * CONTACTS.CALL_FREIGHT_PREMIUM_BPS * favorPayMult / 10000);
  }
  const npcCash = Math.floor(Number(npc.cash));
  let pay: number;
  if (call.kind === 'freight') {
    const due = Math.min(Number(call.pay), live);
    if (due <= 0 || npcCash < due) {
      await client.query('DELETE FROM contact_calls WHERE character_id=$1', [ch.id]);
      return { ok: true, call: true, voided: true, from: npc.name,
        message: "They got turned over since they called — the job's off." };
    }
    pay = due;
  } else {
    pay = Math.min(Number(call.pay), npcCash);
    if (pay <= 0) {
      await client.query('DELETE FROM contact_calls WHERE character_id=$1', [ch.id]);
      return { ok: true, call: true, voided: true, from: npc.name,
        message: "They got turned over since they called — the job's off." };
    }
  }
  if (call.kind === 'freight') {
    const qty = Number(call.qty);
    const have = Number(h.owned.cargo[call.good_id] || 0);
    if (have < qty) throw new GameError('short', `They want ${qty} ${call.good_id} — you're carrying ${have}.`);
    const mineLeft = have - qty;
    await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [ch.id, call.good_id]);
    if (mineLeft > 0) await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [ch.id, call.good_id, mineLeft]);
    h.owned.cargo[call.good_id] = mineLeft;
    const theirs = Number((await client.query(
      'SELECT COALESCE(SUM(qty),0) n FROM character_cargo WHERE character_id=$1 AND good_id=$2', [npc.id, call.good_id])).rows[0].n);
    await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [npc.id, call.good_id]);
    await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [npc.id, call.good_id, theirs + qty]);
    if (h.victimOwned?.cargo) h.victimOwned.cargo[call.good_id] = theirs + qty;
  }
  npc.cash = Number(npc.cash) - pay;
  ch.cash = Number(ch.cash) + pay;
  const reason = call.kind === 'freight' ? 'contact:freight' : 'contact:visit';
  await h.ledger(client, { characterId: npc.id, currency: 'cash', amount: -pay, reason, counterparty: ch.id });
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: pay, reason, counterparty: npc.id });
  await client.query('DELETE FROM contact_calls WHERE character_id=$1', [ch.id]);
  const bumped = await client.query(
    'UPDATE contacts SET jobs = jobs + 1 WHERE owner_account=$1 AND contact_account=$2 RETURNING jobs',
    [ch.account_id, npc.account_id]);
  const jobs = Number(bumped.rows[0]?.jobs || 0);
  let cityFavor: DomainValue = null;
  if (jobs === 3 || jobs === 7 || jobs === 12 || (jobs > 12 && (jobs - 12) % 3 === 0)) {
    const targetNpc = (npc?.is_npc && npc.alive !== false && npc.id !== ch.id)
      ? npc
      : ((await client.query(
          'SELECT id, generation FROM characters WHERE alive AND is_npc AND loc=$1 AND id<>$2 ORDER BY id LIMIT 1',
          [call.district, ch.id],
        )).rows[0] || (await client.query(
          'SELECT id, generation FROM characters WHERE alive AND is_npc AND id<>$1 ORDER BY id LIMIT 1',
          [ch.id],
        )).rows[0] || null);
    if (targetNpc) {
      const ownerGen = Math.max(1, Math.floor(Number(ch.generation || 1)));
      const npcGen = Math.max(1, Math.floor(Number(targetNpc.generation || 1)));
      const curFavor = (await client.query(
        `SELECT favor FROM city_npc_favors
          WHERE owner_character_id=$1 AND owner_generation=$2 AND npc_character_id=$3 AND npc_generation=$4`,
        [ch.id, ownerGen, targetNpc.id, npcGen],
      )).rows[0];
      if (Number(curFavor?.favor || 0) < 3) {
        const nextFavor = Math.min(3, Math.max(1, Number(curFavor?.favor || 0) + 1));
        if (curFavor) {
          await client.query(
            `UPDATE city_npc_favors SET favor=$5, updated_at=now()
              WHERE owner_character_id=$1 AND owner_generation=$2 AND npc_character_id=$3 AND npc_generation=$4`,
            [ch.id, ownerGen, targetNpc.id, npcGen, nextFavor],
          );
        } else {
          await client.query(
            `INSERT INTO city_npc_favors (owner_character_id, owner_generation, npc_character_id, npc_generation, favor, updated_at)
             VALUES ($1, $2, $3, $4, $5, now())
             ON CONFLICT (owner_character_id, owner_generation, npc_character_id, npc_generation)
             DO UPDATE SET favor = LEAST(3, city_npc_favors.favor + 1), updated_at = now()`,
            [ch.id, ownerGen, targetNpc.id, npcGen, nextFavor],
          );
        }
        cityFavor = { npcId: targetNpc.id, favor: nextFavor };
      }
    }
  }
  await h.track(client, ch.account_id, 'contact_call', { kind: call.kind, pay });
  return { ok: true, call: true, kind: call.kind, from: npc.name, pay,
    jobs, standing: contactStandingOf(jobs).name,
    ...(cityFavor ? { cityFavor } : {}),
    ...(call.kind === 'freight' ? { good: call.good_id, qty: Number(call.qty) } : {}) };
}

export async function declineCall(ch: CharacterRecord, client: PoolClientLike) {
  const del = await client.query('DELETE FROM contact_calls WHERE character_id=$1 RETURNING kind', [ch.id]);
  if (!del.rowCount) throw new GameError('no_call', 'No open contact call on your line.');
  return { ok: true, call: true, declined: true, kind: del.rows[0].kind };
}

export async function sweepCalls(pool: DbPool) {
  const r = await pool.query('DELETE FROM contact_calls WHERE expires_at < now()');
  return { swept: r.rowCount || 0 };
}
export { uid as _uid, fulfillCall as answerCall };
