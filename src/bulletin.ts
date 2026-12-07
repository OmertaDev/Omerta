import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE WEEKLY BULLETIN — "the word this week". The weekly-cadence sibling of the daily city event and
import { BULLETIN, bulletinOf, weekOf } from './rules.ts';
import { GameError } from './game.ts';

async function legendRow(client: Queryable, accountId: DomainValue) {
  const r = await client.query(
    `SELECT kills, product_moved, race_wins, boxing_wins, smuggled, heists_pulled, cartel_damage
       FROM account_persistent WHERE account_id=$1`, [accountId]);
  return r.rows[0] || {};
}

export function bulletinPublic(wk = weekOf()) {
  const t = bulletinOf(wk);
  return { week: wk, id: t.id, name: t.name, word: t.word, spotlight: t.spotlight, tab: t.tab,
    challenge: `Rack up ${t.target.toLocaleString()} ${challengeNoun(t.metric)} this week for the title "${t.title}".`,
    title: t.title };
}

function challengeNoun(metric: DomainValue) {
  return ({ kills: 'kills', product_moved: 'in product moved', race_wins: 'race wins', boxing_wins: 'ring wins',
    smuggled: 'in contraband landed', heists_pulled: 'crew scores', cartel_damage: 'in cartel damage' } as DomainValue)[metric] || metric;
}

export async function bulletinBoard(client: Queryable, accountId: DomainValue) {
  const wk = weekOf();
  const t = bulletinOf(wk);
  const legend = await legendRow(client, accountId);
  const now = Number(legend[t.metric] || 0);
  await client.query(
    `INSERT INTO weekly_bulletin (account_id, week, snapshot) VALUES ($1,$2,$3)
       ON CONFLICT (account_id, week) DO NOTHING`, [accountId, wk, now]);
  const row = (await client.query(
    'SELECT snapshot, claimed FROM weekly_bulletin WHERE account_id=$1 AND week=$2', [accountId, wk])).rows[0]
    || { snapshot: now, claimed: false };
  const progress = Math.max(0, now - Number(row.snapshot));
  return {
    ...bulletinPublic(wk),
    metric: t.metric, target: t.target,
    progress, done: progress >= t.target, claimed: !!row.claimed,
    claimable: progress >= t.target && !row.claimed,
  };
}

export async function claimBulletin(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const wk = weekOf();
  const t = bulletinOf(wk);
  const legend = await legendRow(client, ch.account_id);
  const now = Number(legend[t.metric] || 0);
  await client.query(
    `INSERT INTO weekly_bulletin (account_id, week, snapshot) VALUES ($1,$2,$3)
       ON CONFLICT (account_id, week) DO NOTHING`, [ch.account_id, wk, now]);
  const claim = await client.query(
    `UPDATE weekly_bulletin SET claimed=true
       WHERE account_id=$1 AND week=$2 AND NOT claimed AND (snapshot + $3) <= $4
       RETURNING account_id`, [ch.account_id, wk, t.target, now]);
  if (!claim.rows.length) {
    const row = (await client.query('SELECT claimed, snapshot FROM weekly_bulletin WHERE account_id=$1 AND week=$2', [ch.account_id, wk])).rows[0];
    if (row?.claimed) throw new GameError('claimed', "You've already claimed this week's title.");
    throw new GameError('not_done', "You haven't hit this week's target yet.");
  }
  ch.title = t.title;               // status — persisted by withCharacter ($30 title slot)
  return { title: t.title, theme: t.name };
}
