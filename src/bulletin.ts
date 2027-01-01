import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE WEEKLY BULLETIN — "the word this week". The weekly-cadence sibling of the daily city event and
import { BULLETIN, bulletinOf, hospitalized, inHole, jailed, safeHoused, weekOf, witproActive } from './rules.ts';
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

const METRIC_COLUMN: Record<string, string> = Object.freeze({
  kills: 'kills',
  product_moved: 'product_moved',
  race_wins: 'race_wins',
  boxing_wins: 'boxing_wins',
  smuggled: 'smuggled',
  heists_pulled: 'heists_pulled',
  cartel_damage: 'cartel_damage',
});

export async function ensureWeeklyBulletinSnapshot(
  client: Queryable,
  accountId: DomainValue,
  metric?: string,
  preValue?: number,
) {
  if (!accountId) return;
  const wk = weekOf();
  const t = bulletinOf(wk);
  if (metric && t.metric !== metric) return;
  const col = METRIC_COLUMN[t.metric];
  if (!col) return;
  let snap = preValue;
  if (snap === undefined || !Number.isFinite(Number(snap))) {
    const legend = await legendRow(client, accountId);
    snap = Number(legend[t.metric] || 0);
  }
  await client.query(
    `INSERT INTO weekly_bulletin (account_id, week, snapshot) VALUES ($1,$2,$3)
       ON CONFLICT (account_id, week) DO NOTHING`,
    [accountId, wk, Math.max(0, Number(snap) || 0)],
  );
}

export async function snapshotWeeklyBulletin(pool: Queryable) {
  const wk = weekOf();
  const t = bulletinOf(wk);
  const col = METRIC_COLUMN[t.metric];
  if (!col) return { week: wk, snapshotted: 0 };
  const res = await pool.query(
    `INSERT INTO weekly_bulletin (account_id, week, snapshot)
     SELECT ap.account_id, $1, COALESCE(ap.${col}, 0)
       FROM account_persistent ap
      WHERE NOT ap.npc_flag
     ON CONFLICT (account_id, week) DO NOTHING`,
    [wk],
  );
  return { week: wk, metric: t.metric, snapshotted: res.rowCount || 0 };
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
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no claiming weekly titles from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No claiming weekly titles from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before claiming weekly titles.');
  if (witproActive(ch)) throw new GameError('witpro', 'No claiming weekly titles under witness protection.');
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
