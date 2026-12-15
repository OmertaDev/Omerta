import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// NAMED LANDMARKS — one dedicable plaque per district, held by the highest $OMR flex. Pure STATUS
import { GameError } from './game.ts';
import { LANDMARKS, landmarkOf, jailed, hospitalized, witproActive } from './rules.ts';
import { spendOmr } from './vanity.ts';

export async function dedicateLandmark(ch: CharacterRecord, districtId: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No dedicating landmarks from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No dedicating landmarks from a hospital bed.');
  if (witproActive(ch)) throw new GameError('witpro', 'No dedicating landmarks under witness protection.');
  const place = landmarkOf(districtId);
  if (!place) throw new GameError('district', 'No landmark in that district.');
  const amt = Math.floor(Number(amount));
  if (!Number.isFinite(amt) || amt < LANDMARKS.MIN_DEDICATE)
    throw new GameError('amount', `A dedication runs at least ${LANDMARKS.MIN_DEDICATE} $OMR.`);
  const cur = (await client.query('SELECT amount, holder_name, holder_account FROM landmarks WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (cur && amt <= Number(cur.amount))
    throw new GameError('outbid', `The current flex is ${Math.floor(Number(cur.amount))} $OMR — beat it to take the plaque.`);
  await spendOmr(client, h, amt, 'vanity:landmark'); // gates h.acct.omr, debits in-memory, ledgers the burn (vanity:% term)
  const acct = (await client.query('SELECT dynasty_name FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0];
  const name = (acct?.dynasty_name || ch.name || 'A nameless outfit').slice(0, 40);
  if (cur) await client.query('UPDATE landmarks SET holder_account=$2, holder_name=$3, amount=$4, dedicated_at=now() WHERE district_id=$1', [districtId, ch.account_id, name, amt]);
  else await client.query('INSERT INTO landmarks (district_id, holder_account, holder_name, amount) VALUES ($1,$2,$3,$4)', [districtId, ch.account_id, name, amt]);
  await h.track(client, ch.account_id, 'landmark', { district: districtId, omr: amt });
  return { ok: true, district: districtId, place, name, amount: amt, spent: amt,
    took: cur && cur.holder_account !== ch.account_id ? cur.holder_name : null };
}

export async function landmarkBoard(pool: Queryable) {
  const held = Object.fromEntries((await pool.query('SELECT district_id, holder_name, amount FROM landmarks')).rows
    .map((r: DomainValue) => [r.district_id, { name: r.holder_name, amount: Math.floor(Number(r.amount)) }]));
  return {
    minDedicate: LANDMARKS.MIN_DEDICATE,
    landmarks: Object.entries(LANDMARKS.PLACES).map(([district, place]: DomainValue) => ({
      district, place,
      holder: held[district]?.name || null,
      amount: held[district]?.amount || 0,
      nextMin: held[district] ? held[district].amount + 1 : LANDMARKS.MIN_DEDICATE,
      patronPerk: '-10% local front scrutiny & +15 seasonal standing',
    })),
  };
}

export async function hasDistrictLandmark(client: Queryable, accountId: DomainValue, districtId: DomainValue): Promise<boolean> {
  if (!accountId || !districtId) return false;
  const row = (await client.query(
    'SELECT 1 FROM landmarks WHERE district_id=$1 AND holder_account=$2 LIMIT 1',
    [districtId, accountId],
  )).rows[0];
  return Boolean(row);
}

export { landmarkBoard as landmarksBoard };
