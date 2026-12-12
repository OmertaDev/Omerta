import type { DbPool, DomainValue } from './types.ts';
import crypto from 'node:crypto';
import { CALLBACKS, CRIME_SYNERGY, DISTRICTS, districtName, levelOf } from './rules.ts';
import { accountDailyClaims, takeAccountDailyClaim } from './accountdaily.ts';
import { generateContactCalls, recordContact } from './contacts.ts';

const uid = () => crypto.randomUUID();
const MIN_LVL = CALLBACKS.reduce((m: number, c: DomainValue) => Math.min(m, Number(c.minLvl)), 25);
const MAX_LVL = CALLBACKS.reduce((m: number, c: DomainValue) => Math.max(m, Number(c.maxLvl)), 35);

interface SignalMatch {
  npc: { id: string; account_id: string; name: string; loc: string } | null;
}

async function findSignal(pool: DbPool, pre: DomainValue, source: string): Promise<SignalMatch | null> {
  if (source === 'first_blood') {
    if (Number(pre.aha_stage) < 2) return null;
    if (pre.aha_rival) {
      const npc = (await pool.query(
        'SELECT id, account_id, name, loc FROM characters WHERE id=$1 AND alive AND is_npc',
        [pre.aha_rival],
      )).rows[0];
      if (npc) return { npc };
    }
    return { npc: null };
  }
  if (source === 'contact_jobs') {
    const row = (await pool.query(
      `SELECT ct.contact_account, n.id AS npc_id, n.account_id AS npc_account, n.name AS npc_name, n.loc AS npc_loc
         FROM contacts ct
         LEFT JOIN characters n ON n.account_id = ct.contact_account AND n.is_npc AND n.alive
        WHERE ct.owner_account=$1 AND ct.jobs >= 1
        ORDER BY ct.jobs DESC LIMIT 1`,
      [pre.account_id],
    )).rows[0];
    if (!row) return null;
    return {
      npc: row.npc_id
        ? { id: row.npc_id, account_id: row.npc_account, name: row.npc_name, loc: row.npc_loc }
        : null,
    };
  }
  if (source === 'npc_favor') {
    const row = (await pool.query(
      `SELECT f.npc_character_id, n.id AS npc_id, n.account_id AS npc_account, n.name AS npc_name, n.loc AS npc_loc
         FROM city_npc_favors f
         LEFT JOIN characters n ON n.id = f.npc_character_id AND n.alive AND n.is_npc
        WHERE f.owner_character_id=$1 AND f.favor >= 1
        ORDER BY f.favor DESC LIMIT 1`,
      [pre.id],
    )).rows[0];
    if (row) {
      return {
        npc: row.npc_id
          ? { id: row.npc_id, account_id: row.npc_account, name: row.npc_name, loc: row.npc_loc }
          : null,
      };
    }
    const fav = (await pool.query(
      `SELECT f.poster_character, n.id AS npc_id, n.account_id AS npc_account, n.name AS npc_name, n.loc AS npc_loc
         FROM favors f
         LEFT JOIN characters n ON n.id = f.poster_character AND n.alive AND n.is_npc
        WHERE f.runner_character=$1 AND f.status='filled'
        LIMIT 1`,
      [pre.id],
    )).rows[0];
    if (!fav) return null;
    return {
      npc: fav.npc_id
        ? { id: fav.npc_id, account_id: fav.npc_account, name: fav.npc_name, loc: fav.npc_loc }
        : null,
    };
  }
  if (source === 'rival_settled') {
    const row = (await pool.query(
      `SELECT id FROM rival_events
        WHERE (victim_account=$1 OR aggressor_account=$1)
          AND kind IN ('kill', 'jump', 'shakedown', 'callout')
        LIMIT 1`,
      [pre.account_id],
    )).rows[0];
    if (!row) return null;
    return { npc: null };
  }
  return null;
}

export async function maybeCallback(pool: DbPool, accountId: DomainValue) {
  const pre = (await pool.query(
    'SELECT id, account_id, respect, loc, aha_stage, aha_rival, aha_rival_name, is_npc FROM characters WHERE account_id=$1 AND alive',
    [accountId],
  )).rows[0];
  if (!pre || pre.is_npc) return null;
  const lvl = levelOf(Number(pre.respect || 0));
  if (lvl < MIN_LVL || lvl > MAX_LVL) return null;

  const claimed = await accountDailyClaims(pool, accountId, 0, 'callback');
  const eligible = CALLBACKS.filter((c: DomainValue) => lvl >= c.minLvl && lvl <= c.maxLvl && !claimed.has(c.id));
  if (!eligible.length) return null;

  let chosen: DomainValue = null;
  let signal: SignalMatch | null = null;
  for (const entry of eligible) {
    const match = await findSignal(pool, pre, entry.source);
    if (match) {
      chosen = entry;
      signal = match;
      break;
    }
  }
  if (!chosen || !signal) return null;

  const client = await pool.connect();
  let wantCall = chosen.reward === 'call' && Boolean(signal.npc);
  const tipDist = DISTRICTS.find((d: DomainValue) => d.id !== pre.loc) || DISTRICTS[0];
  const tipUntil = new Date(Date.now() + CRIME_SYNERGY.INSIDE_TIP_MS);
  const payload: Record<string, DomainValue> = {
    id: chosen.id,
    source: chosen.source,
    beat: chosen.beat,
    reward: wantCall ? 'call' : 'tip',
    ...(wantCall && signal.npc
      ? { from: signal.npc.name }
      : { district: tipDist.id, districtName: districtName(tipDist.id) }),
  };

  try {
    await client.query('BEGIN');
    const me = (await client.query(
      'SELECT id, account_id, respect, loc, is_npc FROM characters WHERE id=$1 AND alive FOR UPDATE',
      [pre.id],
    )).rows[0];
    if (!me || me.is_npc) { await client.query('ROLLBACK'); return null; }
    const latched = await takeAccountDailyClaim(client, accountId, 0, 'callback', chosen.id);
    if (!latched) { await client.query('ROLLBACK'); return null; }

    if (wantCall && signal.npc) {
      await recordContact(client, accountId, signal.npc.account_id, 'callback');
    } else {
      wantCall = false;
      await client.query(
        'UPDATE characters SET inside_tip_district=$2, inside_tip_until=$3 WHERE id=$1',
        [me.id, tipDist.id, tipUntil],
      );
    }

    await client.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
      [uid(), me.id, 'callback', JSON.stringify(payload)],
    );
    await client.query('COMMIT');
  } catch (e: DomainValue) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }

  if (wantCall && signal.npc) {
    const cc = await generateContactCalls(pool, {
      characterId: pre.id,
      npcCharacterId: signal.npc.id,
    }).catch(() => ({ placed: 0 }));
    if (!cc?.placed) {
      await pool.query(
        'UPDATE characters SET inside_tip_district=$2, inside_tip_until=$3 WHERE id=$1 AND alive',
        [pre.id, tipDist.id, tipUntil],
      ).catch(() => {});
      payload.reward = 'tip';
      payload.district = tipDist.id;
      payload.districtName = districtName(tipDist.id);
    }
  }

  return { characterId: pre.id, payload };
}
