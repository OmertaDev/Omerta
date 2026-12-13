import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE AHA MOMENT — "First Blood". A deep multiplayer mob game's hook is DANGER: the first time the
import crypto from 'node:crypto';
import { AHA, levelOf } from './rules.ts';
import { accountDailyClaims, takeAccountDailyClaim } from './accountdaily.ts';

const uid = () => crypto.randomUUID();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function startFirstBlood(pool: DbPool, accountId: DomainValue) {
  const pre = (await pool.query(
    'SELECT id, respect, aha_stage, is_npc FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
  if (!pre || pre.is_npc || Number(pre.aha_stage) !== 0) return null;
  if (levelOf(Number(pre.respect)) < AHA.MIN_LVL) return null;
  if ((await accountDailyClaims(pool, accountId, 0, 'firstblood')).has('settled')) return null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const me = (await client.query(
      'SELECT id, account_id, respect, aha_stage, loc, is_npc FROM characters WHERE id=$1 AND alive FOR UPDATE', [pre.id])).rows[0];
    if (!me || me.is_npc || Number(me.aha_stage) !== 0) { await client.query('ROLLBACK'); return null; }
    const rival = (await client.query(
      `SELECT id, account_id, name FROM characters
        WHERE is_npc AND alive AND id <> $1 AND respect <= $2
        ORDER BY (loc = $3) DESC, respect ASC LIMIT 1`,
      [me.id, Number(me.respect) + 500, me.loc])).rows[0];
    if (!rival) { await client.query('ROLLBACK'); return null; }
    if (!UUID_RE.test(me.account_id) || !UUID_RE.test(rival.account_id)) { await client.query('ROLLBACK'); return null; }
    await client.query(
      'INSERT INTO rival_events (id, victim_account, aggressor_account, kind, detail) VALUES ($1,$2,$3,$4,$5)',
      [uid(), me.account_id, rival.account_id, 'callout', JSON.stringify({ firstBlood: true })]);
    await client.query(
      'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
      [uid(), me.id, 'first_blood', JSON.stringify({ rival: rival.name })]);
    await client.query('UPDATE characters SET aha_stage=1, aha_rival=$2, aha_rival_name=$3 WHERE id=$1',
      [me.id, rival.id, rival.name]);
    await client.query('COMMIT');
    return { characterId: me.id, payload: { rival: rival.name } };
  } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

export async function settleFirstBlood(client: PoolClientLike, ch: CharacterRecord, victim: CharacterRecord, h: ActionContext, deps: DomainValue) {
  if (Number(ch.aha_stage) !== 1 || ch.aha_rival !== victim.id) return null;
  const claimed = await takeAccountDailyClaim(client, ch.account_id, 0, 'firstblood', 'settled');
  await client.query('UPDATE characters SET aha_stage=2 WHERE id=$1', [ch.id]);
  ch.aha_stage = 2;
  if (!claimed) return null;
  const cash = AHA.REWARD_CASH, rep = AHA.REWARD_RESPECT;
  ch.cash = Number(ch.cash) + cash;
  deps.gainRespect(h, ch, rep);
  await deps.ledger(client, { characterId: ch.id, currency: 'cash', amount: cash, reason: 'firstblood:reward' });
  await client.query(
    `INSERT INTO character_items (character_id, item_id, qty) VALUES ($1, 'flaskitem', 1)
     ON CONFLICT (character_id, item_id) DO UPDATE SET qty = character_items.qty + 1`,
    [ch.id],
  );
  await deps.notify(client, ch.id, 'first_blood_settled', { rival: ch.aha_rival_name || victim.name, cash, rep, bonusItem: 'flaskitem' });
  return { cash, rep, rival: ch.aha_rival_name || victim.name, bonusItem: { id: 'flaskitem', name: 'Hip Flask' } };
}
