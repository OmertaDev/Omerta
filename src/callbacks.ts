import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
import crypto from 'node:crypto';
import { GameError, ledger } from './game.ts';
import { CALLBACKS, CRIME_SYNERGY, DISTRICTS, EARLY_CALLBACKS, districtName, levelOf, pickHotLootItem } from './rules.ts';
import { accountDailyClaims, takeAccountDailyClaim } from './accountdaily.ts';
import { generateContactCalls, recordContact } from './contacts.ts';
import { bumpHonor } from './honor.ts';
import { grantHotLootItem } from './hotloot.ts';
import { districtFavorsOf } from './worldgraph.ts';

export const CHAPTER1_DILEMMA = Object.freeze({
  id: 'dockhand_witness',
  minLvl: 3,
  title: 'The Dockhand Witness',
  prompt: 'A night-shift dockhand saw you pull a job on Pier 4. Nobody else was around. How do you handle it?',
  choices: Object.freeze([
    Object.freeze({ id: 'spare', label: 'Cut him loose', desc: 'Let him walk and keep your name off the pier.' }),
    Object.freeze({ id: 'lean', label: 'Lean on him', desc: 'Make sure he remembers your face — and stays quiet.' }),
  ]),
});

export async function dilemmaState(db: Queryable, ch: CharacterRecord) {
  const lvl = levelOf(Number(ch.respect || 0));
  const claims = await accountDailyClaims(db, ch.account_id, 0, 'dilemma');
  const chosen = claims.has('spare') ? 'spare' : claims.has('lean') ? 'lean' : null;
  const acct = (await db.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0];
  return {
    ...CHAPTER1_DILEMMA,
    available: !ch.is_npc && !acct?.agent_flag && lvl >= CHAPTER1_DILEMMA.minLvl && !chosen,
    chosen,
  };
}

export async function chooseDilemma(ch: CharacterRecord, choiceRaw: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (ch.is_npc || h?.acct?.agent_flag) throw new GameError('no', 'Only human street characters face this choice.');
  const lvl = levelOf(Number(ch.respect || 0));
  if (lvl < CHAPTER1_DILEMMA.minLvl) {
    throw new GameError('level', `Reach level ${CHAPTER1_DILEMMA.minLvl} before the dockhand crosses your path.`);
  }
  const choice = String(choiceRaw || '').trim().toLowerCase();
  if (choice !== 'spare' && choice !== 'lean') {
    throw new GameError('bad_choice', "Choose 'spare' or 'lean'.");
  }
  const existing = await accountDailyClaims(client, ch.account_id, 0, 'dilemma');
  if (existing.has('spare') || existing.has('lean')) {
    throw new GameError('already', 'You already settled that business on Pier 4.');
  }
  const latched = await takeAccountDailyClaim(client, ch.account_id, 0, 'dilemma', choice);
  if (!latched) throw new GameError('already', 'You already settled that business on Pier 4.');
  const effects: Record<string, DomainValue> = {};
  if (choice === 'spare') {
    await bumpHonor(client, ch, 15);
    const prevHeat = Number(ch.heat || 0);
    ch.heat = Math.max(0, prevHeat - 5);
    const tipDist = DISTRICTS.find((d: DomainValue) => d.id !== ch.loc) || DISTRICTS[0];
    const tipUntil = new Date(Date.now() + CRIME_SYNERGY.INSIDE_TIP_MS);
    await client.query(
      'UPDATE characters SET inside_tip_district=$2, inside_tip_until=$3 WHERE id=$1',
      [ch.id, tipDist.id, tipUntil],
    );
    ch.inside_tip_district = tipDist.id;
    ch.inside_tip_until = tipUntil;
    effects.honorDelta = 15;
    effects.heatDelta = ch.heat - prevHeat;
    effects.insideTip = { districtId: tipDist.id, name: districtName(tipDist.id), expiresAt: tipUntil.toISOString() };
  } else {
    await bumpHonor(client, ch, -15);
    const prevHeat = Number(ch.heat || 0);
    ch.heat = Math.min(100, prevHeat + 6);
    const cashGain = 2500;
    ch.cash = Number(ch.cash) + cashGain;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cashGain, reason: 'crime:dilemma_lean' });
    effects.honorDelta = -15;
    effects.heatDelta = ch.heat - prevHeat;
    effects.cash = cashGain;
  }
  const note = choice === 'spare'
    ? 'You let the dockhand walk into the fog (+15 Honor, -5 Heat, and a 2-hour Inside Tip on a clean district).'
    : 'You made your name clear under the pier lamps (-15 Honor, +6 Heat, and $2,500 hush money in your pocket).';
  return { ok: true, op: 'dilemma', id: CHAPTER1_DILEMMA.id, choice, effects, note };
}

const uid = () => crypto.randomUUID();
const ALL_CALLBACKS = [...EARLY_CALLBACKS, ...CALLBACKS];
const MIN_LVL = ALL_CALLBACKS.reduce((m: number, c: DomainValue) => Math.min(m, Number(c.minLvl)), 6);
const MAX_LVL = ALL_CALLBACKS.reduce((m: number, c: DomainValue) => Math.max(m, Number(c.maxLvl)), 35);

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
      if (npc) {
        return {
          npc: {
            id: String(npc.id),
            account_id: String(npc.account_id),
            name: String(npc.name),
            loc: String(npc.loc),
          },
        };
      }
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
    const ownerGen = Math.max(1, Math.floor(Number(pre.generation || 1)));
    const row = (await pool.query(
      `SELECT f.npc_character_id, n.id AS npc_id, n.account_id AS npc_account, n.name AS npc_name, n.loc AS npc_loc
         FROM city_npc_favors f
         INNER JOIN characters n ON n.id = f.npc_character_id AND n.alive AND n.is_npc AND n.generation = f.npc_generation
        WHERE f.owner_character_id=$1 AND f.owner_generation=$2 AND f.favor >= 1
        ORDER BY f.favor DESC LIMIT 1`,
      [pre.id, ownerGen],
    )).rows[0];
    if (row) {
      return {
        npc: { id: row.npc_id, account_id: row.npc_account, name: row.npc_name, loc: row.npc_loc },
      };
    }
    const distFavors = await districtFavorsOf(pool, String(pre.id), ownerGen);
    const topDistrict = Object.entries(distFavors)
      .filter(([, fav]) => fav >= 1)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
    if (topDistrict) {
      const localNpc = (await pool.query(
        'SELECT id, account_id, name, loc FROM characters WHERE alive AND is_npc AND loc=$1 AND id<>$2 ORDER BY id LIMIT 1',
        [topDistrict, pre.id],
      )).rows[0];
      return {
        npc: localNpc
          ? { id: String(localNpc.id), account_id: String(localNpc.account_id), name: String(localNpc.name), loc: String(localNpc.loc) }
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
  if (source === 'dilemma_spare' || source === 'dilemma_lean') {
    const claims = await accountDailyClaims(pool, pre.account_id, 0, 'dilemma');
    const want = source === 'dilemma_spare' ? 'spare' : 'lean';
    return claims.has(want) ? { npc: null } : null;
  }
  return null;
}

export async function maybeCallback(pool: DbPool, accountId: DomainValue) {
  const pre = (await pool.query(
    'SELECT id, account_id, generation, respect, loc, aha_stage, aha_rival, aha_rival_name, is_npc FROM characters WHERE account_id=$1 AND alive',
    [accountId],
  )).rows[0];
  if (!pre || pre.is_npc) return null;
  const lvl = levelOf(Number(pre.respect || 0));
  if (lvl < MIN_LVL || lvl > MAX_LVL) return null;

  const claimed = await accountDailyClaims(pool, accountId, 0, 'callback');
  const eligible = ALL_CALLBACKS.filter((c: DomainValue) => lvl >= c.minLvl && lvl <= c.maxLvl && !claimed.has(c.id));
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

  const notifId = uid();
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

    if (chosen.id === 'dilemma_spare_echo') {
      await client.query(
        'UPDATE characters SET heat_exposure = GREATEST(0, COALESCE(heat_exposure, 0) - 25) WHERE id=$1',
        [me.id],
      );
      payload.heatExposureReduced = 25;
    } else if (chosen.id === 'dilemma_lean_echo') {
      const bonusCash = 5000;
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [me.id, bonusCash]);
      await ledger(client, { characterId: me.id, currency: 'cash', amount: bonusCash, reason: 'crime:callback', counterparty: chosen.id });
      const burnerDef = pickHotLootItem('rare', Math.random(), { kind: 'burner', level: lvl });
      const burnerDrop = await grantHotLootItem(client, me as CharacterRecord, burnerDef, { source: 'dilemma_lean_echo' });
      payload.cash = bonusCash;
      payload.hotLootDrop = { id: burnerDrop.id, itemId: burnerDrop.itemId, name: burnerDrop.name, tier: burnerDrop.tier };
    }

    await client.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
      [notifId, me.id, 'callback', JSON.stringify(payload)],
    );
    await client.query('COMMIT');
  } catch (e: DomainValue) {
    await client.query('ROLLBACK').catch(() => {});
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
      delete payload.from;
      payload.district = tipDist.id;
      payload.districtName = districtName(tipDist.id);
      await pool.query(
        'UPDATE notifications SET payload=$2 WHERE id=$1',
        [notifId, JSON.stringify(payload)],
      ).catch(() => {});
    }
  }

  return { characterId: pre.id, payload };
}
