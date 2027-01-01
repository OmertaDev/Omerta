import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// NAMED LANDMARKS — one dedicable plaque per district, held by the highest $OMR flex. Pure STATUS
import { GameError } from './game.ts';
import { LANDMARKS, landmarkOf, inHole, jailed, hospitalized, safeHoused, witproActive } from './rules.ts';
import { spendOmr } from './vanity.ts';

export async function dedicateLandmark(ch: CharacterRecord, districtId: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', 'No dedicating landmarks from solitary.');
  if (jailed(ch)) throw new GameError('jailed', 'No dedicating landmarks from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'No dedicating landmarks from a hospital bed.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before dedicating landmarks.');
  if (witproActive(ch)) throw new GameError('witpro', 'No dedicating landmarks under witness protection.');
  const place = landmarkOf(districtId);
  if (!place) throw new GameError('district', 'No landmark in that district.');
  const amt = Math.floor(Number(amount));
  if (!Number.isFinite(amt) || amt < LANDMARKS.MIN_DEDICATE)
    throw new GameError('amount', `A dedication runs at least ${LANDMARKS.MIN_DEDICATE} $OMR.`);
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtext('landmark:' || $1::text))",
    [String(districtId)],
  );
  const cur = (await client.query('SELECT amount, holder_name, holder_account FROM landmarks WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (cur && amt <= Number(cur.amount))
    throw new GameError('outbid', `The current flex is ${Math.floor(Number(cur.amount))} $OMR — beat it to take the plaque.`);
  const maxPerAcct = Math.max(1, Number(LANDMARKS.MAX_PER_ACCOUNT || 2));
  const alreadyHoldsThis = Boolean(cur && String(cur.holder_account) === String(ch.account_id));
  if (!alreadyHoldsThis) {
    const heldCount = Number((await client.query(
      'SELECT COUNT(*) n FROM landmarks WHERE holder_account=$1 AND district_id<>$2',
      [ch.account_id, districtId],
    )).rows[0]?.n || 0);
    if (heldCount >= maxPerAcct) {
      throw new GameError('landmark_cap', `A single house can patronize at most ${maxPerAcct} city landmarks at once — reinforce an existing plaque or let rivals contest another district.`);
    }
  }
  await spendOmr(client, h, amt, 'vanity:landmark'); // gates h.acct.omr, debits in-memory, ledgers the burn (vanity:% term)
  const acct = (await client.query('SELECT dynasty_name FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0];
  const name = (acct?.dynasty_name || ch.name || 'A nameless outfit').slice(0, 40);
  if (cur) {
    await client.query('UPDATE landmarks SET holder_account=$2, holder_name=$3, amount=$4, dedicated_at=now() WHERE district_id=$1', [districtId, ch.account_id, name, amt]);
  } else {
    const ins = await client.query(
      'INSERT INTO landmarks (district_id, holder_account, holder_name, amount) VALUES ($1,$2,$3,$4) ON CONFLICT (district_id) DO NOTHING RETURNING district_id',
      [districtId, ch.account_id, name, amt],
    );
    if (!ins.rowCount) {
      throw new GameError('outbid', 'Another house just claimed that landmark — check the board and outbid them.');
    }
  }
  await h.track(client, ch.account_id, 'landmark', { district: districtId, omr: amt });
  return { ok: true, district: districtId, place, name, amount: amt, spent: amt,
    took: cur && cur.holder_account !== ch.account_id ? cur.holder_name : null };
}

export async function landmarkBoard(pool: Queryable) {
  const held = Object.fromEntries((await pool.query('SELECT district_id, holder_name, amount FROM landmarks')).rows
    .map((r: DomainValue) => [r.district_id, { name: r.holder_name, amount: Math.floor(Number(r.amount)) }]));
  return {
    minDedicate: LANDMARKS.MIN_DEDICATE,
    maxPerAccount: Math.max(1, Number(LANDMARKS.MAX_PER_ACCOUNT || 2)),
    landmarks: Object.entries(LANDMARKS.PLACES).map(([district, place]: DomainValue) => {
      const entry = held[district];
      const nextMin = entry ? Math.max(LANDMARKS.MIN_DEDICATE, entry.amount + 1) : LANDMARKS.MIN_DEDICATE;
      return {
        district, place,
        holder: entry?.name || null,
        amount: entry?.amount || 0,
        nextMin,
        legacySubFloor: Boolean(entry && entry.amount < LANDMARKS.MIN_DEDICATE),
        patronPerk: '-10% local front scrutiny & +15 seasonal standing',
      };
    }),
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
