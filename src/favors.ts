import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable, DomainRow } from './types.ts';
// THE FAVOR (STREET LIFE step two, task #320) — the PLAYER-posted call.
import crypto from 'node:crypto';
import { GameError, bus, gainRespect, notify, trunkCap } from './game.ts';
import { FAVOR, GOODS, DISTRICTS, M3, dayOf, jailed, hospitalized, safeHoused, witproActive, usd, districtName } from './rules.ts';
import { takeBoundedAccountDailyClaim } from './accountdaily.ts';
import { recordDeedBenefitEligibility } from './deedbenefits.ts';

const uid = () => crypto.randomUUID();
const cargoCount: DomainValue = (cargo: DomainValue) => Object.values(cargo).reduce((a: DomainValue, n: DomainValue) => a + (n || 0), 0);
const SQL_BATCH = 50;
const sqlBatches = (values: DomainValue) => Array.from({ length: Math.ceil(values.length / SQL_BATCH) }, (_: DomainValue, index: DomainValue) => {
  const batch = values.slice(index * SQL_BATCH, (index + 1) * SQL_BATCH);
  return [...batch, ...Array(SQL_BATCH - batch.length).fill(null)];
});

async function posterTrunkCap(client: PoolClientLike, charId: DomainValue, accountId: DomainValue = null) {
  const assets = (await client.query('SELECT asset_id FROM character_assets WHERE character_id=$1', [charId])).rows.map((r: DomainValue) => r.asset_id);
  const skills = new Set((await client.query('SELECT skill_id FROM character_skills WHERE character_id=$1', [charId])).rows.map((r: DomainValue) => r.skill_id));
  const acctId = accountId || (await client.query('SELECT account_id FROM characters WHERE id=$1', [charId])).rows[0]?.account_id;
  const acct = acctId
    ? (await client.query('SELECT staked, stake_lock_mult, stake_lock_until, made_until FROM account_persistent WHERE account_id=$1', [acctId])).rows[0] || null
    : null;
  return trunkCap({ acct, owned: { assets, skills } });
}

async function runnableFavorRows(ch: CharacterRecord, client: Queryable, h: ActionContext, rows: DomainValue) {
  const runnable = new Set<DomainValue>();
  if (!h || !rows.length || jailed(ch) || hospitalized(ch) || safeHoused(ch) || witproActive(ch)) return runnable;
  const posterIds = [...new Set(rows.map((row: DomainValue) => row.poster_character))];
  const loads: DomainRow = { rows: [] }, assets: DomainValue = { rows: [] }, skills: DomainValue = { rows: [] }, accts: DomainValue = { rows: [] };
  for (const batch of sqlBatches(posterIds)) {
    loads.rows.push(...(await client.query(
      `SELECT character_id, COALESCE(SUM(qty),0) n FROM character_cargo
        WHERE character_id IN ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47,$48,$49,$50)
        GROUP BY character_id`, batch)).rows);
    assets.rows.push(...(await client.query(
      `SELECT character_id, asset_id FROM character_assets
        WHERE character_id IN ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47,$48,$49,$50)`, batch)).rows);
    skills.rows.push(...(await client.query(
      `SELECT character_id, skill_id FROM character_skills
        WHERE character_id IN ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47,$48,$49,$50)`, batch)).rows);
    accts.rows.push(...(await client.query(
      `SELECT c.id AS character_id, a.staked, a.stake_lock_mult, a.stake_lock_until, a.made_until
         FROM characters c LEFT JOIN account_persistent a ON a.account_id = c.account_id
        WHERE c.id IN ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47,$48,$49,$50)`, batch)).rows);
  }
  const loadByPoster = new Map(loads.rows.map((row: DomainValue) => [row.character_id, Number(row.n)]));
  const assetsByPoster = new Map<DomainValue, DomainValue[]>(posterIds.map((id: DomainValue) => [id, []]));
  for (const row of assets.rows) assetsByPoster.get(row.character_id)?.push(row.asset_id);
  const skillsByPoster = new Map(posterIds.map((id: DomainValue) => [id, new Set()]));
  for (const row of skills.rows) skillsByPoster.get(row.character_id)?.add(row.skill_id);
  const acctByPoster = new Map(accts.rows.map((row: DomainValue) => [row.character_id, row]));
  for (const row of rows) {
    const cap = trunkCap({
      acct: acctByPoster.get(row.poster_character) || null,
      owned: {
        assets: assetsByPoster.get(row.poster_character) || [],
        skills: skillsByPoster.get(row.poster_character) || new Set(),
      },
    });
    const posterState = {
      jail_until: row.poster_jail_until,
      hosp_until: row.poster_hosp_until,
      safe_until: row.poster_safe_until,
      witpro_until: row.poster_witpro_until,
    };
    if (row.district === ch.loc && row.poster_loc === row.district
        && !jailed(posterState) && !hospitalized(posterState) && !safeHoused(posterState) && !witproActive(posterState)
        && Number(h.owned?.cargo?.[row.good_id] || 0) >= Number(row.qty)
        && Number(loadByPoster.get(row.poster_character) || 0) + Number(row.qty) <= cap)
      runnable.add(row);
  }
  return runnable;
}

async function payRunner(client: PoolClientLike, h: ActionContext, ch: CharacterRecord, pay: DomainValue) {
  const take = Math.ceil(pay * FAVOR.TAKE_BPS / 10000);
  const net = pay - take;
  ch.cash = Number(ch.cash) + net;                       // the runner IS the actor — in memory, never SQL
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: net, reason: 'favor:pay' });
  await h.ledger(client, { currency: 'cash', amount: -take, reason: 'favor:take' });
  if (take > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(take / 2)]);
  return { net, take };
}

// ── POST — escrow the pay, put the word out to everyone holding your number ──
export async function postFavor(ch: CharacterRecord, opts: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No putting the word out from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition — see the Doc before putting work out.");
  if (safeHoused(ch)) throw new GameError('safe', "Can't put work out while you're to ground — a safehouse is a shield, not a bank.");
  if (witproActive(ch)) throw new GameError('witpro', 'No putting street work out under witness protection.');
  const good = GOODS.find((g: DomainValue) => g.id === opts.goodId);
  if (!good) throw new GameError('bad_good', 'No such trade good.');
  const parseWholeInt = (v: DomainValue) => {
    if (typeof v === 'boolean' || v === null || v === undefined) return NaN;
    if (typeof v === 'string' && v.trim() === '') return NaN;
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : NaN;
  };
  const qty = parseWholeInt(opts?.qty);
  if (!Number.isSafeInteger(qty) || qty < 1 || qty > FAVOR.MAX_QTY)
    throw new GameError('qty', `Ask for 1–${FAVOR.MAX_QTY} units.`);
  const pay = parseWholeInt(opts?.pay);
  if (!Number.isSafeInteger(pay) || pay < FAVOR.MIN_PAY || pay > FAVOR.MAX_PAY)
    throw new GameError('pay', `The pay runs ${usd(FAVOR.MIN_PAY)}–${usd(FAVOR.MAX_PAY)}.`);
  const district = DISTRICTS.find((d: DomainValue) => d.id === (opts.district || ch.loc))?.id;
  if (!district) throw new GameError('bad_district', 'No such district.');
  const book = (await client.query(
    "SELECT COUNT(*) n, COALESCE(SUM(qty),0) q FROM favors WHERE poster_character=$1 AND status='open'", [ch.id])).rows[0];
  if (Number(book.n) >= FAVOR.MAX_OPEN) throw new GameError('max_open', `You've got ${FAVOR.MAX_OPEN} favors out already.`);
  const space = Math.max(0, trunkCap(h) - cargoCount(h.owned.cargo) - Number(book.q));
  if (qty > space)
    throw new GameError('room', `You've room for ${space} more in the trunk — ask for that or less.`);
  if (Number(ch.cash) < pay) throw new GameError('cash', `You need ${usd(pay)} in your pocket to put it up front.`);

  const isPublic = opts?.public === true;
  const isFamily = opts?.family === true;
  if (isFamily && !h.owned?.gangId)
    throw new GameError('no_family', 'Join a family before posting a family favor.');
  ch.cash = Number(ch.cash) - pay;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -pay, reason: 'favor:post' });
  const id = uid();
  const note = String(opts.note || '').replace(/[<>]/g, '').slice(0, FAVOR.NOTE_MAX) || null;
  await client.query(
    `INSERT INTO favors (id, poster_character, good_id, qty, pay, district, note, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, ch.id, good.id, qty, pay, district, note, new Date(Date.now() + FAVOR.TTL_MS)]);
  if (isPublic) {
    await client.query('INSERT INTO public_favors (favor_id) VALUES ($1) ON CONFLICT (favor_id) DO NOTHING', [id]);
  }
  if (isFamily) {
    await client.query('INSERT INTO family_favors (favor_id, gang_id) VALUES ($1,$2) ON CONFLICT (favor_id) DO NOTHING', [id, h.owned.gangId]);
  }
  // tell the people who hold your number — that is what the black book BUYS you
  const holders = (await client.query(
    `SELECT c.id FROM contacts ct
       JOIN characters c ON c.account_id = ct.owner_account AND c.alive AND NOT c.is_npc
      WHERE ct.contact_account = $1 LIMIT 50`, [ch.account_id])).rows;
  const notified = new Set<string>();
  for (const holder of holders) {
    notified.add(String(holder.id));
    await notify(client, holder.id, 'favor_posted', { from: ch.name, good: good.id, qty, pay, district }).catch(() => {});
  }
  if (isFamily && h.owned?.gangId) {
    const famMembers = (await client.query(
      `SELECT c.id FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive AND NOT c.is_npc
        WHERE gm.gang_id = $1 AND c.id <> $2 LIMIT 50`,
      [h.owned.gangId, ch.id],
    )).rows;
    for (const member of famMembers) {
      if (notified.has(String(member.id))) continue;
      notified.add(String(member.id));
      await notify(client, member.id, 'favor_posted', { from: ch.name, good: good.id, qty, pay, district, family: true }).catch(() => {});
    }
  }
  bus.emit('streets', { type: 'favor', by: ch.name, good: good.id, qty, district, public: isPublic, family: isFamily });
  return { ok: true, favor: 'posted', id, good: good.id, qty, pay, district, public: isPublic, family: isFamily,
    expiresSeconds: Math.floor(FAVOR.TTL_MS / 1000) };
}

// ── THE BOARD — what the people whose numbers you hold are asking for, plus your own book ──
export async function favorBoard(ch: CharacterRecord, client: Queryable, h: DomainValue = null) {
  const acct = (await client.query('SELECT account_id FROM characters WHERE id=$1', [ch.id])).rows[0]?.account_id;
  const gangId = h?.owned?.gangId
    ?? (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [ch.id])).rows[0]?.gang_id
    ?? '';
  const open = (await client.query(
    `SELECT f.*, c.name AS poster_name, c.loc AS poster_loc,
            c.jail_until AS poster_jail_until, c.hosp_until AS poster_hosp_until,
            c.safe_until AS poster_safe_until, c.witpro_until AS poster_witpro_until,
            pf.favor_id AS public_id, ff.favor_id AS family_id
       FROM favors f
       JOIN characters c ON c.id = f.poster_character AND c.alive
       LEFT JOIN contacts ct ON ct.contact_account = c.account_id AND ct.owner_account = $1
       LEFT JOIN public_favors pf ON pf.favor_id = f.id
       LEFT JOIN family_favors ff ON ff.favor_id = f.id AND ff.gang_id = $3
       LEFT JOIN gang_members pgm ON pgm.character_id = f.poster_character AND pgm.gang_id = ff.gang_id
      WHERE f.status='open' AND f.expires_at > now() AND f.poster_character <> $2
        AND (ct.owner_account IS NOT NULL OR pf.favor_id IS NOT NULL OR (ff.favor_id IS NOT NULL AND pgm.gang_id IS NOT NULL))
      ORDER BY f.pay DESC LIMIT 40`, [acct, ch.id, gangId])).rows;
  const mine = (await client.query(
    `SELECT *, (SELECT favor_id FROM public_favors pf WHERE pf.favor_id = favors.id) AS public_id,
            (SELECT ff.favor_id FROM family_favors ff
               JOIN gang_members pgm ON pgm.character_id = favors.poster_character AND pgm.gang_id = ff.gang_id
              WHERE ff.favor_id = favors.id) AS family_id
       FROM favors WHERE poster_character=$1 AND status='open' ORDER BY posted_at DESC`, [ch.id])).rows;
  const shape = (f: DomainValue) => ({
    id: f.id, good: f.good_id, qty: Number(f.qty), pay: Number(f.pay), district: f.district,
    districtName: districtName(f.district), note: f.note || null, public: Boolean(f.public_id),
    family: Boolean(f.family_id),
    expiresSeconds: Math.max(0, Math.ceil((new Date(f.expires_at).getTime() - Date.now()) / 1000)),
  });
  const canRun = await runnableFavorRows(ch, client, h, open);
  const outstanding = mine.reduce((sum: DomainValue, row: DomainValue) => sum + Number(row.qty || 0), 0);
  const canPost = !!h && !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch) && mine.length < FAVOR.MAX_OPEN
    && Number(ch.cash || 0) >= FAVOR.MIN_PAY
    && trunkCap(h) - cargoCount(h.owned?.cargo || {}) - outstanding >= 1;
  return {
    takeBps: FAVOR.TAKE_BPS, maxOpen: FAVOR.MAX_OPEN, minPay: FAVOR.MIN_PAY, maxPay: FAVOR.MAX_PAY,
    maxQty: FAVOR.MAX_QTY,
    canPost,
    open: open.map((f: DomainValue) => ({ ...shape(f), from: f.poster_name, here: f.district === ch.loc,
      ...(h ? { canRun: canRun.has(f) } : {}) })),
    mine: mine.map(shape),
  };
}

export async function favorExactAvailability(ch: CharacterRecord, client: Queryable, h: DomainValue = {}) {
  if (jailed(ch) || hospitalized(ch) || safeHoused(ch) || witproActive(ch)) return { canRun: false };
  const gangId = h?.owned?.gangId
    ?? (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [ch.id])).rows[0]?.gang_id
    ?? '';
  const rows = (await client.query(
    `SELECT f.poster_character, f.good_id, f.qty, f.district, c.loc AS poster_loc,
            c.jail_until AS poster_jail_until, c.hosp_until AS poster_hosp_until,
            c.safe_until AS poster_safe_until, c.witpro_until AS poster_witpro_until
       FROM favors f
       JOIN characters c ON c.id=f.poster_character AND c.alive
       LEFT JOIN contacts ct ON ct.contact_account=c.account_id AND ct.owner_account=$1
       LEFT JOIN public_favors pf ON pf.favor_id=f.id
       LEFT JOIN family_favors ff ON ff.favor_id=f.id AND ff.gang_id=$4
       LEFT JOIN gang_members pgm ON pgm.character_id = f.poster_character AND pgm.gang_id = ff.gang_id
       JOIN character_cargo cargo ON cargo.character_id=$2
        AND cargo.good_id=f.good_id AND cargo.qty >= f.qty
      WHERE f.status='open' AND f.expires_at > now() AND f.poster_character <> $2
        AND (ct.owner_account IS NOT NULL OR pf.favor_id IS NOT NULL OR (ff.favor_id IS NOT NULL AND pgm.gang_id IS NOT NULL))
        AND f.district=$3 AND c.loc=f.district`, [ch.account_id, ch.id, ch.loc, gangId])).rows;
  return { canRun: (await runnableFavorRows(ch, client, h, rows)).size > 0 };
}

// ── RUN IT — deliver the goods where they're wanted, take the money ──
export async function runFavor(ch: CharacterRecord, favorId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No running errands from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', "Can't run handoffs from a safehouse — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No street handoffs under witness protection.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition — see the Doc first.");
  const pre = (await client.query('SELECT poster_character FROM favors WHERE id=$1', [favorId])).rows[0];
  if (!pre) throw new GameError('no_favor', 'No such favor.');
  if (pre.poster_character === ch.id) throw new GameError('own', "It's your own favor.");
  const poster = (await client.query(
    'SELECT id, account_id, name, loc, alive, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE id=$1 FOR UPDATE', [pre.poster_character])).rows[0];
  if (!poster || !poster.alive) throw new GameError('gone', 'Whoever put that word out is no longer on the street.');
  const f = (await client.query('SELECT * FROM favors WHERE id=$1 FOR UPDATE', [favorId])).rows[0];
  if (!f) throw new GameError('no_favor', 'No such favor.');
  if (f.status !== 'open' || new Date(f.expires_at) <= new Date())
    throw new GameError('gone', 'Somebody else already ran that one.');
  if (f.poster_character === ch.id) throw new GameError('own', "It's your own favor.");
  const runnerGangId = h?.owned?.gangId
    ?? (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [ch.id])).rows[0]?.gang_id
    ?? '';
  const posterGangId = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [poster.id])).rows[0]?.gang_id ?? '';
  const sharedGangId = runnerGangId && posterGangId && runnerGangId === posterGangId ? runnerGangId : '';
  const canSee = (await client.query(
    `SELECT 1 FROM public_favors WHERE favor_id=$1
     UNION ALL
     SELECT 1 FROM contacts WHERE owner_account=$2 AND contact_account=$3
     UNION ALL
     SELECT 1 FROM family_favors WHERE favor_id=$1 AND gang_id=$4
     LIMIT 1`,
    [f.id, ch.account_id, poster.account_id, sharedGangId],
  )).rows[0];
  if (!canSee) throw new GameError('private', 'That favor is private — hold their number first.');
  if (ch.loc !== f.district)
    throw new GameError('district', `They want it at ${districtName(f.district)} — travel there first.`, { district: f.district });
  const qty = Number(f.qty);
  const have = Number(h.owned.cargo[f.good_id] || 0);
  if (have < qty) throw new GameError('short', `They want ${qty} ${f.good_id} — you're carrying ${have}.`);

  if (poster.loc !== f.district)
    throw new GameError('poster_away', `${poster.name} isn't at ${districtName(f.district)} to take it — the handoff is face to face.`);
  if (jailed(poster) || hospitalized(poster) || safeHoused(poster) || witproActive(poster))
    throw new GameError('poster_away', `${poster.name} isn't reachable on the street right now — the handoff is face to face.`);
  const theirCap = await posterTrunkCap(client, poster.id, poster.account_id);
  const theirLoad = Number((await client.query(
    'SELECT COALESCE(SUM(qty),0) n FROM character_cargo WHERE character_id=$1', [poster.id])).rows[0].n);
  if (theirLoad + qty > theirCap)
    throw new GameError('poster_full', `${poster.name} has no room for ${qty} more — their trunk is full.`);

  const mineLeft = have - qty;
  await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [ch.id, f.good_id]);
  if (mineLeft > 0) await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [ch.id, f.good_id, mineLeft]);
  h.owned.cargo[f.good_id] = mineLeft;
  const bumped = await client.query(
    'UPDATE character_cargo SET qty = qty + $3 WHERE character_id=$1 AND good_id=$2', [f.poster_character, f.good_id, qty]);
  if (!bumped.rowCount) await client.query(
    'INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [f.poster_character, f.good_id, qty]);

  const famRow = (await client.query('SELECT gang_id FROM family_favors WHERE favor_id=$1', [f.id])).rows[0];
  const activeFamilyFavor = Boolean(famRow && sharedGangId && famRow.gang_id === sharedGangId);
  const { net, take } = await payRunner(client, h, ch, Number(f.pay));
  let familyRespect = 0;
  let posterRespect = 0;
  if (activeFamilyFavor && poster.account_id !== ch.account_id) {
    const today = dayOf();
    if (await takeBoundedAccountDailyClaim(client, ch.account_id, today, 'family_favor_rep', `run:${f.id}`, FAVOR.FAMILY_RESPECT_DAY_CAP)) {
      familyRespect = gainRespect(h, ch, FAVOR.FAMILY_RESPECT);
    }
    if (await takeBoundedAccountDailyClaim(client, poster.account_id, today, 'family_favor_rep', `post:${f.id}`, FAVOR.FAMILY_RESPECT_DAY_CAP)) {
      const updatedPoster = (await client.query<CharacterRecord>(
        'UPDATE characters SET respect = respect + $2 WHERE id=$1 AND alive RETURNING id, respect, alive',
        [poster.id, FAVOR.FAMILY_RESPECT],
      )).rows[0];
      if (updatedPoster) await recordDeedBenefitEligibility(client, updatedPoster);
      posterRespect = FAVOR.FAMILY_RESPECT;
    }
  }
  await client.query("UPDATE favors SET status='filled', runner_character=$2 WHERE id=$1", [f.id, ch.id]);
  await client.query('DELETE FROM public_favors WHERE favor_id=$1', [f.id]);
  await client.query('DELETE FROM family_favors WHERE favor_id=$1', [f.id]);
  await notify(client, f.poster_character, 'favor_filled', { by: ch.name, good: f.good_id, qty, pay: Number(f.pay) }).catch(() => {});
  await h.track(client, ch.account_id, 'favor_run', { good: f.good_id, qty, pay: Number(f.pay), family: activeFamilyFavor });
  return { ok: true, favor: 'ran', good: f.good_id, qty, pay: Number(f.pay), net, take, for: f.poster_character,
    ...(activeFamilyFavor ? { family: true, familyRespect, posterRespect } : {}) };
}

// ── PULL IT — the poster takes the word back, escrow returns ──
export async function cancelFavor(ch: CharacterRecord, favorId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No pulling street favors from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition — see the Doc before pulling favors.");
  if (safeHoused(ch)) throw new GameError('safe', "Can't pull escrowed favors from a safehouse — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No pulling street favors under witness protection.');
  const f = (await client.query('SELECT * FROM favors WHERE id=$1 FOR UPDATE', [favorId])).rows[0];
  if (!f) throw new GameError('no_favor', 'No such favor.');
  if (f.poster_character !== ch.id) throw new GameError('not_yours', 'Not your favor to pull.');
  if (f.status !== 'open') throw new GameError('gone', 'That one is already settled.');
  ch.cash = Number(ch.cash) + Number(f.pay);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: Number(f.pay), reason: 'favor:refund' });
  await client.query("UPDATE favors SET status='cancelled' WHERE id=$1", [f.id]);
  await client.query('DELETE FROM public_favors WHERE favor_id=$1', [f.id]);
  await client.query('DELETE FROM family_favors WHERE favor_id=$1', [f.id]);
  return { ok: true, favor: 'pulled', refund: Number(f.pay) };
}

// ── the worker sweep — nobody ran it, the money goes home. Per-favor txn (poster row locked before
export async function sweepFavors(pool: DbPool) {
  const stale = (await pool.query(
    "SELECT id, poster_character FROM favors WHERE status='open' AND expires_at < now() ORDER BY id")).rows;
  let refunded = 0;
  for (const { id, poster_character } of stale) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [poster_character]);
      const f = (await client.query("SELECT pay, status FROM favors WHERE id=$1 FOR UPDATE", [id])).rows[0];
      if (!f || f.status !== 'open') { await client.query('ROLLBACK'); continue; }
      const paid = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [poster_character, Number(f.pay)]);
      if (paid.rowCount) {
        await client.query(
          'INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
          [uid(), poster_character, 'cash', Number(f.pay), 'favor:refund']);
      } else {
        await client.query(
          'INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,NULL,$2,$3,$4)',
          [uid(), 'cash', -Number(f.pay), 'favor:death']);
      }
      await client.query("UPDATE favors SET status='expired' WHERE id=$1", [id]);
      await client.query('DELETE FROM public_favors WHERE favor_id=$1', [id]);
      await client.query('DELETE FROM family_favors WHERE favor_id=$1', [id]);
      await notify(client, poster_character, 'favor_expired', { refund: Number(f.pay) }).catch(() => {});
      await client.query('COMMIT');
      refunded++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[favors] sweep failed', id, e.message); }
    finally { client.release(); }
  }
  return { refunded };
}

// ── DEATH — a dead poster's open escrow is the loot surface (the market-order / loan-offer
export async function voidFavorsAtDeath(client: PoolClientLike, victimId: DomainValue, killerCh: DomainValue, lootRate = 0) {
  const rows = (await client.query(
    "SELECT id, pay FROM favors WHERE poster_character=$1 AND status='open' FOR UPDATE", [victimId])).rows;
  let looted = 0;
  for (const f of rows) {
    const pay = Number(f.pay);
    const loot = killerCh && lootRate > 0 ? Math.floor(pay * lootRate) : 0;
    if (loot > 0) {
      killerCh.cash = Number(killerCh.cash) + loot;      // the killer is the in-memory actor (persist-clobber rule)
      looted += loot;
      await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5,$6)',
        [uid(), killerCh.id, 'cash', loot, 'whack:loot', victimId]);
      await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,NULL,$2,$3,$4,$5)',
        [uid(), 'cash', -loot, 'favor:loot', victimId]);
    }
    const burn = pay - loot;
    if (burn > 0) await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,NULL,$2,$3,$4,$5)',
      [uid(), 'cash', -burn, 'favor:death', victimId]);
    await client.query("UPDATE favors SET status='cancelled' WHERE id=$1", [f.id]);
    await client.query('DELETE FROM public_favors WHERE favor_id=$1', [f.id]);
    await client.query('DELETE FROM family_favors WHERE favor_id=$1', [f.id]);
  }
  return { looted };
}
