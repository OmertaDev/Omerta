import type { DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE POPULATION — NPC residents of the city. Design: omerta-npc-population-design.md.
import crypto from 'node:crypto';
import { payVig } from './loans.ts';
import { GameError, ledger, notify } from './game.ts';
import { cancelMainEventsAtDeath, wipeFighterAtDeath } from './boxing.ts';
import { residentEnterTournament, residentNominateFuturity } from './casino.ts';
import { residentEnterGrandPrix } from './races.ts';
import { residentEnterStakes } from './stable.ts';
import { consumeGoodsLiquidity, decayedGoodsCount } from './goodsmarket.ts';
import { goodsBuyQuote } from './goodsquote.ts';
import { checkpointCasinoRakeback, checkpointCasinoOwnerRemoval } from './casinorakeback.ts';
import { createGang, joinGang, removeMember } from './social/gangs.ts';
import { clearInboundPointers } from './social/estate.ts';
import { refundPot } from './social/contracts.ts';
import { POPULATION, NPC_FIRST, NPC_LAST, npcBandOf, DISTRICTS, PACING, dayOf, seasonIdxOf,
         LOAN, loanOwed, loanVig, GOODS, goodMinLevelOf, levelOf, BLACK_MARKET, M3, DUELS, CASINO, CARS, RACES, SPEAKEASY, priceBlock,
         BOXING, STABLE, stableKindOf, FIGHTER_MONIKERS, RACER_NAMES, rollRarity, FAMILY_WAR } from './rules.ts';

const uid = () => crypto.randomUUID();
const rnd = (lo: DomainValue, hi: DomainValue) => lo + Math.random() * (hi - lo);
const rndInt = (lo: DomainValue, hi: DomainValue) => Math.floor(rnd(lo, hi + 1));
const pick = (arr: DomainValue) => arr[Math.floor(Math.random() * arr.length)];

const respectFor = (lvl: DomainValue) => PACING.LEVEL_DIVISOR * (lvl - 1) * (lvl - 1);

/**
 * How much `npc:seed` has been emitted in the last rolling 24h — read from the LEDGER, which is the
 * only state that survives a worker restart (the wage epoch's `emittedThisEpoch` discipline).
 *
 * Sums the ledgered DELTAS, which is exactly what the faucet emitted: the `corner` band seeds below
 * the un-ledgered $500 base, so those rows are negative and correctly REFUND budget.
 */
export async function seededToday(client: Queryable) {
  return Number((await client.query(
    `SELECT COALESCE(SUM(amount), 0) n FROM transactions
      WHERE reason='npc:seed' AND at > now() - interval '24 hours'`)).rows[0].n);
}

/** How many residents are currently walking around. */
export async function population(client: Queryable) {
  return Number((await client.query('SELECT COUNT(*) n FROM characters WHERE alive AND is_npc')).rows[0].n);
}

/**
 * Spawn ONE resident. Returns { id, name, level, band } or null if a unique name couldn't be found
 * (living names are unique game-wide — the caller just tries again next tick).
 *
 * Runs inside the caller's transaction so a failed spawn leaves nothing behind.
 */
export async function spawnResident(client: PoolClientLike, opts: DomainValue = {}) {
  const band = opts.band || npcBandOf(Math.random());
  const lvl = opts.level || rndInt(band.lvl[0], band.lvl[1]);
  const cash = Math.round(rnd(band.seed[0], band.seed[1]));

  let name: DomainValue = null;
  for (let i = 0; i < 6 && !name; i++) {
    const cand = `${pick(NPC_FIRST)} ${pick(NPC_LAST)}`;
    await client.query("SELECT pg_advisory_xact_lock(hashtext('char_name:' || LOWER($1::text)))", [cand]);
    const taken = (await client.query('SELECT 1 FROM characters WHERE LOWER(name)=LOWER($1) AND alive LIMIT 1', [cand])).rows.length;
    if (!taken) name = cand;
  }
  if (!name) return null;

  const accountId = uid();
  const charId = uid();
  await client.query('INSERT INTO accounts (id, auth_provider, auth_subject) VALUES ($1,$2,$3)',
    [accountId, 'npc', `npc:${accountId}`]);
  await client.query('INSERT INTO account_persistent (account_id, npc_flag) VALUES ($1,true)', [accountId]);

  const gun = band.id === 'boss' ? 'broom' : band.id === 'capo' ? 'argument' : null;
  const loc = pick(DISTRICTS).id;
  await client.query(
    `INSERT INTO characters (id, account_id, name, is_npc, season, respect, cash, muscle, cunning, speed, gun, loc, health, energy, nerve)
     VALUES ($1,$2,$3,true,$4,$5,$6,$7,$8,$9,$10,$11,100,50,10)`,
    [charId, accountId, name, seasonIdxOf(), respectFor(lvl), cash,
     rndInt(band.stat[0], band.stat[1]), rndInt(band.stat[0], band.stat[1]), rndInt(band.stat[0], band.stat[1]),
     gun, loc]);

  await client.query('UPDATE characters SET npc_seed=$2 WHERE id=$1', [charId, cash]);

  if (cash !== 500) {
    await client.query(
      'INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
      [uid(), charId, 'cash', cash - 500, 'npc:seed']);
  }
  // ═══ STEP TWO of THE STREET WAR — residents OWN things worth taking (POPULATION.MARKS) ═══
  const M = POPULATION.MARKS;
  const P_OF: DomainValue = { car: M.CAR_P, front: M.FRONT_P, boat: M.BOAT_P, fighter: M.FIGHTER_P, racer: M.RACER_P };
  const wants = (key: DomainValue) => (opts.marks ? !!opts.marks[key] : Math.random() < ((P_OF[key] || {})[band.id] || 0));
  if (wants('car')) {
    const [lo, hi] = M.CAR_VAL[band.id] || [800, 2000];
    const models = CARS.filter((c: DomainValue) => c.val >= lo && c.val <= hi);
    if (models.length) {
      const model = pick(models);
      const carId = uid();
      const rrRoll = Math.random();
      const rarity = rollRarity(rrRoll);
      const carStake = Math.floor(cash * M.STAKE_BPS / 10000);
      const carLim = carStake >= RACES.WAGER_MIN ? Math.min(carStake, RACES.WAGER_MAX) : null;
      await client.query('INSERT INTO cars (id, character_id, model_id, trim_id, dmg, rarity, race_limit) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [carId, charId, model.id, 'stock', rndInt(0, 20), rarity, carLim]);
      await client.query('INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,$3,0,$4)',
        [uid(), charId, 'npc:car', 'grant']);
      await client.query('INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,$3,$4,$5)',
        [uid(), charId, 'rarity:car', rrRoll, rarity]);
    }
  }
  if (wants('front') && M.FRONTS[band.id]) {
    const [kind, tier] = M.FRONTS[band.id];
    const rake = kind === 'casino' ? await checkpointCasinoRakeback(client) : null;
    const frontId = uid();
    await client.query('INSERT INTO businesses (id, character_id, kind, tier, district) VALUES ($1,$2,$3,$4,$5)',
      [frontId, charId, kind, tier, loc]);
    if (rake) await client.query('UPDATE businesses SET rake_cursor=$2, rake_index_cursor=$3 WHERE id=$1',
      [frontId, rake.volume, rake.index]);
  }
  if (wants('boat')) {
    const rrRoll = Math.random();
    await client.query('INSERT INTO boats (id, character_id, kind, rarity) VALUES ($1,$2,$3,$4)',
      [uid(), charId, 'dinghy', rollRarity(rrRoll)]);
  }
  // ═══ STEP THREE — the resident's STABLE, so the PvP boards are LIVE in an empty alpha ═══
  const stake = Math.floor(cash * M.STAKE_BPS / 10000);
  if (wants('fighter')) {
    const lim = stake >= BOXING.MIN_STAKE ? Math.min(stake, BOXING.MAX_STAKE) : null;
    await client.query('INSERT INTO fighters (id, character_id, name, power, chin, speed, bout_limit) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [uid(), charId, `${pick(NPC_FIRST)} '${pick(FIGHTER_MONIKERS)}' ${pick(NPC_LAST)}`,
       rndInt(BOXING.STAT_MIN, BOXING.STAT_MAX), rndInt(BOXING.STAT_MIN, BOXING.STAT_MAX), rndInt(BOXING.STAT_MIN, BOXING.STAT_MAX), lim]);
  }
  if (wants('racer')) {
    const kind = Math.random() < 0.5 ? 'dog' : 'horse';
    const k = stableKindOf(kind);
    const lim = stake >= STABLE.MIN_STAKE ? Math.min(stake, STABLE.MAX_STAKE) : null;
    await client.query('INSERT INTO racers (id, character_id, kind, name, speed, stamina, heart, race_limit) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [uid(), charId, kind, `${pick(RACER_NAMES)}`,
       rndInt(k.statMin, k.statMax), rndInt(k.statMin, k.statMax), rndInt(k.statMin, k.statMax), lim]);
  }
  return { id: charId, name, level: lvl, band: band.id, cash };
}

/**
 * Retire ONE resident — the city moves on. Burns whatever cash they were carrying (`npc:retire`, a
 * ledgered SINK) so the §10.4 books close exactly, then marks them dead WITHOUT an estate: a retired
 * resident leaves no heir, which is how headcount makes room for fresh faces.
 */
export async function retireResident(client: PoolClientLike, charId: DomainValue, opts?: DomainValue) {
  const preLenders = (await client.query(
    "SELECT lender_character FROM loans WHERE borrower_character=$1 AND status='active' AND lender_character IS NOT NULL AND lender_character <> 'HOUSE'",
    [charId],
  )).rows.map((r: DomainValue) => String(r.lender_character));
  const preBorrowers = (await client.query(
    "SELECT borrower_character FROM loans WHERE lender_character=$1 AND status='active' AND borrower_character IS NOT NULL AND collateral_omr > 0",
    [charId],
  )).rows.map((r: DomainValue) => String(r.borrower_character));
  const preSabPosters = (await client.query(
    `SELECT sc.poster_character
       FROM sabotage_contracts sc
       JOIN businesses b ON b.id = sc.target_id
      WHERE b.character_id=$1 AND sc.target_kind='front' AND sc.status='open'
        AND sc.poster_gang IS NULL AND sc.poster_character IS NOT NULL`,
    [charId],
  )).rows.map((r: DomainValue) => String(r.poster_character));
  const preBgPrincipals = (await client.query(
    'SELECT principal_id FROM bodyguard_escrow WHERE guard_id=$1',
    [charId],
  )).rows.map((r: DomainValue) => String(r.principal_id));
  const preBountyFunders = (await client.query(
    "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND NOT funder_gang AND contributor <> 'HOUSE'",
    [charId],
  )).rows.map((r: DomainValue) => String(r.contributor));
  const preBoxingBettors = (await client.query(
    `SELECT b.bettor_char
       FROM boxing_bets b
       JOIN boxing_bouts o ON o.id = b.bout_id
      WHERE o.status='booked' AND (o.a_char=$1 OR o.b_char=$1)`,
    [charId],
  )).rows.map((r: DomainValue) => String(r.bettor_char));
  const lockIds = [...new Set([
    String(charId),
    ...preLenders,
    ...preBorrowers,
    ...preSabPosters,
    ...preBgPrincipals,
    ...preBountyFunders,
    ...preBoxingBettors,
  ])].sort();
  let c: DomainValue = null;
  const lockedChars = new Map<string, DomainValue>();
  for (const id of lockIds) {
    if (id === String(charId)) {
      c = (await client.query(
        'SELECT id, account_id, name, cash, bank, ammo, cb FROM characters WHERE id=$1 AND alive AND is_npc FOR UPDATE', [charId])).rows[0];
    } else {
      const cr = (await client.query('SELECT id, account_id, cash, alive, is_npc FROM characters WHERE id=$1 FOR UPDATE', [id])).rows[0];
      lockedChars.set(id, cr || null);
    }
  }
  if (!c) return null;
  // R4-H9-004: Pre-lock distinct account_persistent rows in sorted account_id ASC order immediately
  // after characters (canonical: characters -> account_persistent -> districts -> gangs -> loans)
  // so OMR collateral returns never invert account_persistent -> loans with withCharacter loan routes.
  const acctIdsToLock = [...new Set([
    ...(c.account_id ? [String(c.account_id)] : []),
    ...[...lockedChars.values()]
      .map((cr) => (cr?.account_id ? String(cr.account_id) : ''))
      .filter(Boolean),
  ])].sort();
  const lockedAccounts = new Set<string>();
  for (const aid of acctIdsToLock) {
    await client.query('SELECT 1 FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
    lockedAccounts.add(aid);
  }
  const safeNotify = async (sp: string, targetId: DomainValue, type: string, payload: DomainValue) => {
    await client.query(`SAVEPOINT ${sp}`);
    try {
      await notify(client, targetId, type, payload);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
    } catch {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
      await client.query(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
    }
  };
  if (opts && typeof opts === 'object' && opts.skipActiveLender) {
    const activeLent = (await client.query(
      "SELECT id FROM loans WHERE lender_character=$1 AND status='active' FOR UPDATE",
      [charId],
    )).rows[0];
    if (activeLent) return null;
  }
  await checkpointCasinoOwnerRemoval(client, charId);

  // Canonical lock order: characters -> den_volume -> districts (id ASC) -> gangs (id ASC) -> removeMember -> downstream tables.
  // Pre-lock the resident's own gang (its held districts + war rival) AND all gang funders/posters
  // BEFORE locking sabotage_contracts, bounties, boxing_bouts, or boxing_title so we never invert
  // districts -> gangs -> downstream lock ordering.
  const preOwnMem = (await client.query<{ gang_id: unknown }>(
    'SELECT gang_id FROM gang_members WHERE character_id=$1',
    [charId],
  )).rows[0] || null;
  const preOwnGangId = preOwnMem?.gang_id ? String(preOwnMem.gang_id) : null;
  const lockedOwnDistricts = new Set<string>();
  let preOwnWarWith: string | null = null;
  if (preOwnGangId) {
    const heldDistRows = (await client.query<{ id: unknown }>(
      'SELECT id FROM districts WHERE holder_gang=$1 ORDER BY id ASC FOR UPDATE',
      [preOwnGangId],
    )).rows;
    for (const d of heldDistRows) lockedOwnDistricts.add(String(d.id));
    const warRow = (await client.query<{ war_with: unknown }>(
      'SELECT war_with FROM gangs WHERE id=$1',
      [preOwnGangId],
    )).rows[0];
    if (warRow?.war_with) preOwnWarWith = String(warRow.war_with);
  }
  const preSabPosterGangs = (await client.query<{ poster_gang: unknown }>(
    `SELECT DISTINCT sc.poster_gang
       FROM sabotage_contracts sc
       JOIN businesses b ON b.id = sc.target_id
      WHERE b.character_id=$1 AND sc.target_kind='front' AND sc.status='open'
        AND sc.poster_gang IS NOT NULL`,
    [charId],
  )).rows.map((r) => String(r.poster_gang));
  const preBountyGangFunders = (await client.query<{ contributor: unknown }>(
    'SELECT DISTINCT contributor FROM bounty_contributors WHERE target_character=$1 AND funder_gang ORDER BY contributor ASC',
    [charId],
  )).rows.map((r) => String(r.contributor));
  const lockedGangs = new Set<string>();
  const gangsToLock = [...new Set([
    ...(preOwnGangId ? [preOwnGangId] : []),
    ...(preOwnWarWith ? [preOwnWarWith] : []),
    ...preSabPosterGangs,
    ...preBountyGangFunders,
  ])].sort();
  for (const gid of gangsToLock) {
    await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [gid]);
    lockedGangs.add(gid);
  }
  if (preOwnGangId) {
    const recheckWar = (await client.query<{ war_with: unknown }>(
      'SELECT war_with FROM gangs WHERE id=$1',
      [preOwnGangId],
    )).rows[0];
    if (recheckWar?.war_with && !lockedGangs.has(String(recheckWar.war_with))) {
      const maxLocked = gangsToLock[gangsToLock.length - 1];
      if (!maxLocked || String(recheckWar.war_with) > maxLocked) {
        await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [recheckWar.war_with]);
        lockedGangs.add(String(recheckWar.war_with));
      } else {
        throw new GameError('contention', 'Family war state shifted before retire lock — retry.');
      }
    }
  }
  const liveOwnMem = (await client.query<{ gang_id: unknown }>(
    'SELECT gang_id FROM gang_members WHERE character_id=$1',
    [charId],
  )).rows[0] || null;
  if (liveOwnMem?.gang_id) {
    const liveOwnGangId = String(liveOwnMem.gang_id);
    if (!lockedGangs.has(liveOwnGangId)) {
      throw new GameError('contention', 'Roster shifted before retire lock — retry.');
    }
    const leftCount = Number((await client.query(
      'SELECT COUNT(*) n FROM gang_members WHERE gang_id=$1',
      [liveOwnGangId],
    )).rows[0]?.n || 0);
    if (leftCount <= 1) {
      const nowHeld = (await client.query<{ id: unknown }>(
        'SELECT id FROM districts WHERE holder_gang=$1',
        [liveOwnGangId],
      )).rows;
      if (nowHeld.some((d) => !lockedOwnDistricts.has(String(d.id)))) {
        throw new GameError('contention', 'Family turf changed before retire lock — retry.');
      }
    }
    await removeMember(client, liveOwnGangId, charId, { gangsLocked: true });
  }

  let reclaimed = 0;
  const offers = (await client.query(
    "SELECT id, principal FROM loans WHERE lender_character=$1 AND status='open' FOR UPDATE", [charId])).rows;
  for (const o of offers) {
    await client.query("UPDATE loans SET status='cancelled' WHERE id=$1", [o.id]);
    await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
      [uid(), charId, 'cash', Number(o.principal), 'loan:refund']);
    reclaimed += Number(o.principal);
  }
  const orders = (await client.query(
    "SELECT id, qty, price FROM market_listings WHERE seller_character=$1 AND kind='order' AND status='live' FOR UPDATE", [charId])).rows;
  for (const o of orders) {
    const remaining = Number(o.qty) * Number(o.price);
    await client.query("UPDATE market_listings SET qty=0, status='cancelled' WHERE id=$1", [o.id]);
    if (remaining > 0) {
      await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
        [uid(), charId, 'cash', remaining, 'market:refund']);
      reclaimed += remaining;
    }
  }
  const ownSabotage = (await client.query(
    "SELECT id, reward FROM sabotage_contracts WHERE poster_character=$1 AND status='open' FOR UPDATE",
    [charId],
  )).rows;
  for (const s of ownSabotage) {
    const rew = Math.max(0, Math.floor(Number(s.reward || 0)));
    await client.query("UPDATE sabotage_contracts SET status='cancelled' WHERE id=$1", [s.id]);
    if (rew > 0) {
      await ledger(client, { characterId: null, currency: 'cash', amount: -rew, reason: 'sabotage:death', counterparty: s.id });
    }
  }
  const myFrontIds = (await client.query('SELECT id FROM businesses WHERE character_id=$1', [charId])).rows.map((b: DomainValue) => String(b.id));
  for (const fid of myFrontIds) {
    const targetedSabs = (await client.query(
      "SELECT id, reward, poster_character, poster_gang FROM sabotage_contracts WHERE target_kind='front' AND target_id=$1 AND status='open' FOR UPDATE",
      [fid],
    )).rows;
    for (const ts of targetedSabs) {
      if (ts.poster_gang) {
        if (!lockedGangs.has(String(ts.poster_gang))) {
          throw new GameError('contention', 'Roster shifted before retire lock — retry.');
        }
        const gRow = (await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [ts.poster_gang])).rows[0];
        if (gRow) {
          const rew = Math.max(0, Math.floor(Number(ts.reward || 0)));
          await client.query("UPDATE sabotage_contracts SET status='cancelled' WHERE id=$1", [ts.id]);
          if (rew > 0) {
            await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [gRow.id, rew]);
            await ledger(client, { characterId: null, currency: 'cash', amount: rew, reason: 'sabotage:gang:refund', counterparty: ts.id });
          }
          continue;
        }
      }
      const posterKey = ts.poster_character ? String(ts.poster_character) : '';
      if (posterKey && !lockedChars.has(posterKey)) {
        throw new GameError('contention', 'Roster shifted before retire lock — retry.');
      }
      const posterRow = posterKey ? lockedChars.get(posterKey) : null;
      const rew = Math.max(0, Math.floor(Number(ts.reward || 0)));
      await client.query("UPDATE sabotage_contracts SET status='cancelled' WHERE id=$1", [ts.id]);
      if (posterRow && posterRow.alive && !posterRow.is_npc) {
        if (rew > 0) {
          await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [ts.poster_character, rew]);
          await ledger(client, { characterId: ts.poster_character, currency: 'cash', amount: rew, reason: 'sabotage:refund', counterparty: ts.id });
        }
        await safeNotify('retire_sab_notify', ts.poster_character, 'sabotage_refunded', { contractId: ts.id, reward: rew, reason: 'target_gone' });
        continue;
      }
      if (rew > 0) {
        await ledger(client, { characterId: null, currency: 'cash', amount: -rew, reason: 'sabotage:death', counterparty: ts.id });
      }
    }
  }
  const goodsListings = (await client.query(
    "SELECT id FROM market_listings WHERE seller_character=$1 AND kind='good' AND status='live' FOR UPDATE", [charId])).rows;
  for (const g of goodsListings) {
    await client.query("UPDATE market_listings SET qty=0, status='cancelled' WHERE id=$1", [g.id]);
  }
  const exchListings = (await client.query(
    'SELECT id, item_kind, qty FROM listings WHERE seller_character=$1 FOR UPDATE', [charId])).rows;
  let restoredAmmo = 0, restoredCb = 0;
  for (const el of exchListings) {
    await client.query('DELETE FROM listings WHERE id=$1', [el.id]);
    if (el.item_kind === 'ammo') restoredAmmo += Number(el.qty || 0);
    else if (el.item_kind === 'cb') restoredCb += Number(el.qty || 0);
  }
  if (restoredAmmo > 0 || restoredCb > 0) {
    await client.query('UPDATE characters SET ammo=$2, cb=$3 WHERE id=$1',
      [charId, Number(c.ammo || 0) + restoredAmmo, Number(c.cb || 0) + restoredCb]);
  }
  const bgOwn = (await client.query(
    'SELECT bonus FROM bodyguard_escrow WHERE principal_id=$1 FOR UPDATE',
    [charId],
  )).rows[0];
  if (bgOwn) {
    const bAmt = Math.max(0, Math.floor(Number(bgOwn.bonus || 0)));
    await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [charId]);
    if (bAmt > 0) {
      await ledger(client, { characterId: null, currency: 'cash', amount: -bAmt, reason: 'bodyguard:escrow:death', counterparty: charId });
    }
  }
  const bgGuarding = (await client.query(
    'SELECT principal_id, bonus FROM bodyguard_escrow WHERE guard_id=$1 ORDER BY principal_id FOR UPDATE',
    [charId],
  )).rows;
  for (const row of bgGuarding) {
    const principalKey = String(row.principal_id);
    if (principalKey !== String(charId) && !lockedChars.has(principalKey)) {
      throw new GameError('contention', 'Roster shifted before retire lock — retry.');
    }
    const bAmt = Math.max(0, Math.floor(Number(row.bonus || 0)));
    await client.query('DELETE FROM bodyguard_escrow WHERE principal_id=$1', [row.principal_id]);
    if (bAmt <= 0) continue;
    const pRow = lockedChars.get(principalKey);
    if (pRow?.alive) {
      const paidP = await client.query(
        'UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id',
        [row.principal_id, bAmt],
      );
      if (paidP.rowCount) {
        await ledger(client, { characterId: row.principal_id, currency: 'cash', amount: bAmt, reason: 'bodyguard:escrow:refund', counterparty: charId });
        continue;
      }
    }
    await ledger(client, { characterId: null, currency: 'cash', amount: -bAmt, reason: 'bodyguard:escrow:death', counterparty: charId });
  }
  const targetBounties = (await client.query(
    'SELECT kind, amount FROM bounties WHERE target_character=$1 ORDER BY kind FOR UPDATE',
    [charId],
  )).rows;
  for (const tb of targetBounties) {
    const liveFunders = (await client.query(
      "SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND NOT funder_gang AND contributor <> 'HOUSE'",
      [charId, tb.kind],
    )).rows;
    if (liveFunders.some((f: DomainValue) => String(f.contributor) !== String(charId) && !lockedChars.has(String(f.contributor)))) {
      throw new GameError('contention', 'Roster shifted before retire lock — retry.');
    }
    const liveGangFunders = (await client.query<{ contributor: unknown }>(
      'SELECT contributor FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND funder_gang',
      [charId, tb.kind],
    )).rows;
    if (liveGangFunders.some((f) => !lockedGangs.has(String(f.contributor)))) {
      throw new GameError('contention', 'Roster shifted before retire lock — retry.');
    }
    const potAmt = Math.max(0, Math.floor(Number(tb.amount || 0)));
    const { refunded, selfRefund } = await refundPot(client, charId, tb.kind, charId);
    if (selfRefund > 0) reclaimed += selfRefund;
    const residual = potAmt - refunded;
    if (residual > 0) {
      await ledger(client, { currency: 'cash', amount: -residual, reason: 'death:bounty', counterparty: charId });
    }
  }
  await client.query('UPDATE bounties SET hitman=NULL, opens_at=NULL WHERE hitman=$1', [charId]);
  const fundedTargets = (await client.query(
    `SELECT target_character, kind FROM bounty_contributors
      WHERE contributor=$1 AND NOT funder_gang
      ORDER BY target_character ASC, kind ASC`,
    [charId],
  )).rows;
  for (const ft of fundedTargets) {
    const pot = (await client.query(
      'SELECT amount FROM bounties WHERE target_character=$1 AND kind=$2 FOR UPDATE',
      [ft.target_character, ft.kind],
    )).rows[0];
    const contrib = (await client.query(
      'SELECT amount FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 AND NOT funder_gang FOR UPDATE',
      [ft.target_character, ft.kind, charId],
    )).rows[0];
    if (!contrib) continue;
    const burnAmt = Math.max(0, Math.floor(Number(contrib.amount || 0)));
    await client.query(
      'DELETE FROM bounty_contributors WHERE target_character=$1 AND kind=$2 AND contributor=$3 AND NOT funder_gang',
      [ft.target_character, ft.kind, charId],
    );
    if (pot) {
      const rem = Math.max(0, Math.floor(Number(pot.amount || 0)) - burnAmt);
      if (rem > 0) {
        await client.query('UPDATE bounties SET amount=$3 WHERE target_character=$1 AND kind=$2', [ft.target_character, ft.kind, rem]);
      } else {
        await client.query('DELETE FROM bounties WHERE target_character=$1 AND kind=$2', [ft.target_character, ft.kind]);
        await client.query('DELETE FROM bounty_gang_roster WHERE target_character=$1 AND kind=$2', [ft.target_character, ft.kind]);
      }
      if (burnAmt > 0) {
        await ledger(client, { characterId: null, currency: 'cash', amount: -burnAmt, reason: 'death:bounty', counterparty: ft.target_character });
      }
    }
  }
  await client.query('DELETE FROM bounty_immunities WHERE target_character=$1 OR poster_key=$1', [charId]);
  if (reclaimed > 0) await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, reclaimed]);

  const actives = (await client.query(
    "SELECT id, borrower_character, collateral_car, collateral_omr FROM loans WHERE lender_character=$1 AND status='active' FOR UPDATE", [charId])).rows;
  for (const l of actives) {
    if (l.collateral_car) await client.query('UPDATE cars SET pledged=false WHERE id=$1', [l.collateral_car]);
    const pomr = Math.floor(Number(l.collateral_omr) || 0);
    if (pomr > 0 && l.borrower_character) {
      const bKey = String(l.borrower_character);
      if (!lockedChars.has(bKey)) {
        throw new GameError('contention', 'Roster shifted before retire lock — retry.');
      }
      const bAcct = lockedChars.get(bKey);
      if (bAcct?.account_id) {
        if (!lockedAccounts.has(String(bAcct.account_id))) {
          throw new GameError('contention', 'Borrower account shifted before retire lock — retry.');
        }
        await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [bAcct.account_id, pomr]);
        await ledger(client, { accountId: bAcct.account_id, currency: 'omr', amount: pomr, reason: 'loan:pledge:return', counterparty: charId });
      }
    }
    await client.query('DELETE FROM loans WHERE id=$1', [l.id]);
    if (l.borrower_character) await safeNotify('retire_loan_notify', l.borrower_character, 'loan_voided', { reason: 'lender_gone' });
  }
  let held = Number(c.cash) + Number(c.bank) + reclaimed;
  const activeBorrows = (await client.query(
    "SELECT id, lender_character, principal, rate, collateral_car FROM loans WHERE borrower_character=$1 AND status='active' ORDER BY id ASC FOR UPDATE", [charId])).rows;
  for (const l of activeBorrows) {
    if (l.collateral_car) await client.query('UPDATE cars SET pledged=false WHERE id=$1', [l.collateral_car]);
    if (l.lender_character && l.lender_character !== 'HOUSE') {
      const lenderKey = String(l.lender_character);
      if (!lockedChars.has(lenderKey)) {
        throw new GameError('contention', 'Roster shifted before retire lock — retry.');
      }
      const cachedLender = lockedChars.get(lenderKey);
      const lender = cachedLender?.alive ? cachedLender : null;
      if (lender && held > 0) {
        const owed = loanOwed(Math.floor(Number(l.principal || 0)), Number(l.rate || 0));
        const pay = Math.min(held, owed);
        if (pay > 0) {
          held -= pay;
          await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [lender.id, pay]);
          await client.query(
            'INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5,$6)',
            [uid(), charId, 'cash', -pay, 'loan:repay', lender.id]);
          await client.query(
            'INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5,$6)',
            [uid(), lender.id, 'cash', pay, 'loan:repay', charId]);
          await safeNotify('retire_borrow_notify', lender.id, 'loan_repaid', { by: c.name, amount: pay });
        } else {
          await safeNotify('retire_borrow_notify', lender.id, 'loan_voided', { reason: 'borrower_gone' });
        }
      } else {
        await safeNotify('retire_borrow_notify', l.lender_character, 'loan_voided', { reason: 'borrower_gone' });
      }
    }
    await client.query('DELETE FROM loans WHERE id=$1', [l.id]);
  }
  await client.query('DELETE FROM contact_calls WHERE npc_character=$1', [charId]);
  await client.query('DELETE FROM contacts WHERE owner_account=$1 OR contact_account=$1', [c.account_id]);

  if (held > 0) {
    await client.query(
      'INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
      [uid(), charId, 'cash', -held, 'npc:retire']);
  }
  const carRows = (await client.query('SELECT id FROM cars WHERE character_id=$1', [charId])).rows;
  for (const car of carRows) {
    await client.query('DELETE FROM cars WHERE id=$1', [car.id]);
    await client.query('INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,$3,0,$4)',
      [uid(), charId, 'npc:car', 'retire']);
  }
  await client.query('DELETE FROM boats WHERE character_id=$1', [charId]);
  await client.query('DELETE FROM businesses WHERE character_id=$1', [charId]);
  const openBouts = (await client.query(
    "SELECT id FROM boxing_bouts WHERE status='booked' AND (a_char=$1 OR b_char=$1) ORDER BY id FOR UPDATE",
    [charId],
  )).rows;
  for (const ob of openBouts) {
    const liveBettors = (await client.query(
      'SELECT bettor_char FROM boxing_bets WHERE bout_id=$1',
      [ob.id],
    )).rows;
    if (liveBettors.some((b: DomainValue) => String(b.bettor_char) !== String(charId) && !lockedChars.has(String(b.bettor_char)))) {
      throw new GameError('contention', 'Roster shifted before retire lock — retry.');
    }
  }
  await cancelMainEventsAtDeath(client, charId, null);
  await wipeFighterAtDeath(client, charId);
  await client.query('DELETE FROM racers WHERE character_id=$1', [charId]);
  await client.query('DELETE FROM character_cargo WHERE character_id=$1', [charId]);
  await client.query('DELETE FROM crew_heist_members WHERE character_id=$1', [charId]);
  await client.query('DELETE FROM world_raid_members WHERE character_id=$1', [charId]);
  await clearInboundPointers(client, charId, c.account_id);
  await client.query('DELETE FROM masteries WHERE character_id=$1', [charId]);
  await client.query('UPDATE characters SET alive=false, cash=0, bank=0 WHERE id=$1', [charId]);
  return { id: charId, burned: held };
}

/**
 * THE WORKER TICK — keep the city populated.
 *
 * Tops headcount up to POPULATION.TARGET (at most SPAWN_PER_TICK per tick, so the city fills in
 * visibly rather than appearing all at once), and retires bloodlines past RETIRE_GENERATIONS so no
 * resident line accumulates prestige — and therefore an ever-growing `death:legacy` stake — forever.
 *
 * Each spawn/retire is its own transaction: one bad row can never starve the rest (the worker
 * per-job isolation discipline).
 */
export async function runPopulation(pool: DbPool, { force = false }: DomainValue = {}) {
  if (!force && (process.env.POPULATION_OFF || 'off') === 'on') {
    return { spawned: 0, retired: 0, drained: 0, population: 0, turnoverLeft: 0, skipped: 'population_off' };
  }
  let lockConn: PoolClientLike | null = null, acquisitionKnown = false, acquired = false;
  try {
    if (process.env.DATABASE_URL) {
      lockConn = await pool.connect();
      acquired = Boolean((await lockConn.query('SELECT pg_try_advisory_lock($1,$2) AS ok', [POP_LOCK_CLASS, 0])).rows[0]?.ok);
      acquisitionKnown = true;
      if (!acquired) {
        const conn = lockConn;
        lockConn = null;
        conn.release();
        return { spawned: 0, retired: 0, drained: 0, population: await population(pool), turnoverLeft: 0, skipped: 'locked' };
      }
    }
    return await runPopulationInner(pool);
  } finally {
    if (lockConn) {
      let discard = !acquisitionKnown;
      if (acquired) {
        try { await lockConn.query('SELECT pg_advisory_unlock($1,$2)', [POP_LOCK_CLASS, 0]); }
        catch { discard = true; }
      }
      lockConn.release(discard || undefined);
    }
  }
}

const POP_LOCK_CLASS = 0x504f;  // 'PO' — distinct from the wage epoch's class

const NOT_ON_A_JOB = `AND id NOT IN (SELECT m.character_id FROM crew_heist_members m
                        JOIN crew_heists ch2 ON ch2.id = m.heist_id WHERE ch2.status='planning')
                      AND id NOT IN (SELECT wm.character_id FROM world_raid_members wm
                        JOIN world_raids wr ON wr.id = wm.raid_id WHERE wr.status='planning')
                      AND id NOT IN (SELECT l.borrower_character FROM loans l
                        WHERE l.status='active' AND l.borrower_character IS NOT NULL AND l.lender_character <> 'HOUSE')
                      AND id NOT IN (SELECT l.lender_character FROM loans l
                        WHERE l.status='active' AND l.lender_character IS NOT NULL)
                      AND id NOT IN (SELECT bb.a_char FROM boxing_bouts bb
                        WHERE bb.status='booked' AND bb.a_char IS NOT NULL)
                      AND id NOT IN (SELECT bb.b_char FROM boxing_bouts bb
                        WHERE bb.status='booked' AND bb.b_char IS NOT NULL)
                      AND id NOT IN (SELECT gpe.character_id FROM grand_prix_entries gpe
                        JOIN grand_prix gp ON gp.id = gpe.gp_id WHERE gp.status='open')
                      AND id NOT IN (SELECT se.character_id FROM stakes_entries se
                        JOIN stakes_races sr ON sr.id = se.race_id WHERE sr.status='open')
                      AND id NOT IN (SELECT fr.character_id FROM futurity_runners fr
                        JOIN futurities fu ON fu.id = fr.futurity_id WHERE fu.status='open')
                      AND id NOT IN (SELECT pe.character_id FROM poker_entries pe
                        JOIN poker_tournaments pt ON pt.id = pe.tournament_id WHERE pt.status='open')
                      AND id NOT IN (SELECT bx.bettor_char FROM boxing_bets bx
                        JOIN boxing_bouts bb2 ON bb2.id = bx.bout_id WHERE bb2.status='booked')
                      AND id NOT IN (SELECT bt.holder_char FROM boxing_title bt WHERE bt.holder_char IS NOT NULL)
                      AND id NOT IN (SELECT bt2.callout_char FROM boxing_title bt2 WHERE bt2.callout_char IS NOT NULL)`;

async function runPopulationInner(pool: DbPool) {
  const out: DomainValue = { spawned: 0, retired: 0, drained: 0, population: 0, turnoverLeft: 0 };

  const today = dayOf();
  const st = (await pool.query('SELECT day, retired FROM population_state WHERE id=1')).rows[0]
    || { day: today, retired: 0 };
  const usedToday = Number(st.day) === today ? Number(st.retired) : 0;
  let allowance = Math.max(0, POPULATION.TURNOVER.PER_DAY - usedToday);
  out.turnoverLeft = allowance;

  const room = Math.min(POPULATION.SPAWN_PER_TICK, allowance);
  const oldAll = room <= 0 ? [] : (await pool.query(
    `SELECT id FROM characters WHERE alive AND is_npc AND generation > $1 ${NOT_ON_A_JOB} ORDER BY id LIMIT $2`,
    [POPULATION.RETIRE_GENERATIONS, room])).rows;
  const oldIds = new Set(oldAll.map((r: DomainValue) => r.id));
  const drainedAll = room <= 0 ? [] : (await pool.query(
    `SELECT id FROM characters WHERE alive AND is_npc AND npc_seed > 0
       AND cash < npc_seed * $1 / 10000.0 ${NOT_ON_A_JOB} ORDER BY id LIMIT $2`,
    [POPULATION.TURNOVER.DRAINED_BPS, room])).rows.filter((r: DomainValue) => !oldIds.has(r.id));

  const drained = drainedAll.slice(0, Math.max(1, room - oldAll.length));
  const old = oldAll.slice(0, room - drained.length);
  out.drained = drained.length;
  for (const r of [...old, ...drained]) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const done = await retireResident(client, r.id, { skipActiveLender: true });
      if (done) await client.query(
        `UPDATE population_state SET day=$1, retired = CASE WHEN day=$1 THEN retired + 1 ELSE 1 END WHERE id=1`,
        [today]);
      await client.query('COMMIT');
      if (done) { out.retired++; allowance--; out.turnoverLeft = Math.max(0, allowance); }
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[population] retire failed', r.id, e.message);
    } finally { client.release(); }
  }

  const have = await population(pool);
  const want = Math.max(0, Math.min(POPULATION.SPAWN_PER_TICK, POPULATION.TARGET - have));
  for (let i = 0; i < want; i++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const born = await spawnResident(client);
      await client.query('COMMIT');
      if (born) out.spawned++;
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[population] spawn failed', e.message);
    } finally { client.release(); }
  }
  const jb = POPULATION.JAILBIRDS;
  const inside = Number((await pool.query(
    'SELECT COUNT(*) c FROM characters WHERE alive AND is_npc AND jail_until > now()')).rows[0].c);
  out.jailed = 0;
  for (let i = inside; i < jb.TARGET; i++) {
    const pickable = (await pool.query(
      `SELECT id FROM characters WHERE alive AND is_npc
         AND (jail_until IS NULL OR jail_until < now())
         AND (hosp_until IS NULL OR hosp_until < now()) ORDER BY id LIMIT 24`)).rows;
    if (!pickable.length) break;
    const pick = pickable[Math.floor(Math.random() * pickable.length)];
    const sentenceS = jb.MIN_S + Math.floor(Math.random() * (jb.MAX_S - jb.MIN_S + 1));
    await pool.query('UPDATE characters SET jail_until = $2 WHERE id=$1',
      [pick.id, new Date(Date.now() + sentenceS * 1000)]);
    out.jailed++;
  }
  try { Object.assign(out, await runFamilies(pool)); }
  catch (e: DomainValue) { console.error('[population] families failed', e.message); }

  try { await ensureResidentMarketLiquidity(pool); }
  catch (e: DomainValue) { console.error('[population] liquidity failed', e?.message || e); }

  out.population = await population(pool);
  return out;
}

async function ensureResidentMarketLiquidity(pool: DbPool) {
  const nowDate = new Date();
  // 1. Keep at least 1 living, free NPC car (not in an open Grand Prix, race_limit IS NOT NULL) flagged pink_slip = true
  const pinkCount = Number((await pool.query(
    `SELECT COUNT(*) n FROM cars cr
       JOIN characters c ON c.id = cr.character_id
      WHERE c.alive AND c.is_npc
        AND (c.jail_until IS NULL OR c.jail_until <= now())
        AND (c.hosp_until IS NULL OR c.hosp_until <= now())
        AND (c.safe_until IS NULL OR c.safe_until <= now())
        AND (c.witpro_until IS NULL OR c.witpro_until <= now())
        AND NOT EXISTS (SELECT 1 FROM bleed_outs bo WHERE bo.victim_id = c.id AND bo.status = 'bleeding')
        AND cr.race_limit IS NOT NULL AND cr.pink_slip = true
        AND NOT cr.listed AND NOT cr.pledged AND NOT cr.minted_onchain
        AND NOT EXISTS (
          SELECT 1 FROM grand_prix gp
          JOIN telemetry t ON t.id = 'gp_car:' || gp.id || ':' || cr.id
          WHERE gp.status = 'open'
        )`,
  )).rows[0]?.n || 0);
  if (pinkCount === 0) {
    const candCar = (await pool.query(
      `SELECT cr.id, cr.race_limit, c.cash
         FROM cars cr
         JOIN characters c ON c.id = cr.character_id
        WHERE c.alive AND c.is_npc
          AND (c.jail_until IS NULL OR c.jail_until <= now())
          AND (c.hosp_until IS NULL OR c.hosp_until <= now())
          AND (c.safe_until IS NULL OR c.safe_until <= now())
          AND (c.witpro_until IS NULL OR c.witpro_until <= now())
          AND NOT EXISTS (SELECT 1 FROM bleed_outs bo WHERE bo.victim_id = c.id AND bo.status = 'bleeding')
          AND NOT cr.listed AND NOT cr.pledged AND NOT cr.minted_onchain
          AND NOT EXISTS (
            SELECT 1 FROM grand_prix gp
            JOIN telemetry t ON t.id = 'gp_car:' || gp.id || ':' || cr.id
            WHERE gp.status = 'open'
          )
          AND c.cash >= $1
          AND (cr.race_limit IS NULL OR c.cash >= cr.race_limit)
        ORDER BY (CASE WHEN cr.race_limit IS NOT NULL THEN 0 ELSE 1 END), c.cash DESC, cr.id ASC
        LIMIT 1`,
      [RACES.WAGER_MIN],
    )).rows[0];
    if (candCar) {
      const stakeLim = candCar.race_limit != null
        ? Number(candCar.race_limit)
        : Math.min(Math.max(RACES.WAGER_MIN, bps(candCar.cash, POPULATION.MARKS.STAKE_BPS)), RACES.WAGER_MAX);
      if (Number(candCar.cash) >= stakeLim) {
        await pool.query('UPDATE cars SET race_limit = $2, pink_slip = true WHERE id = $1', [candCar.id, stakeLim]);
      }
    }
  }

  // 2. Keep at least 1 fit living NPC racer with stud_fee = 25000
  const studCount = Number((await pool.query(
    `SELECT COUNT(*) n FROM racers rc
       JOIN characters c ON c.id = rc.character_id
      WHERE c.alive AND c.is_npc
        AND rc.stud_fee = 25000
        AND (rc.injured_until IS NULL OR rc.injured_until < $1)`,
    [nowDate],
  )).rows[0]?.n || 0);
  if (studCount === 0) {
    const candRacer = (await pool.query(
      `SELECT rc.id
         FROM racers rc
         JOIN characters c ON c.id = rc.character_id
        WHERE c.alive AND c.is_npc
          AND (rc.injured_until IS NULL OR rc.injured_until < $1)
        ORDER BY (rc.speed + rc.stamina + rc.heart) DESC, rc.id ASC
        LIMIT 1`,
      [nowDate],
    )).rows[0];
    if (candRacer) {
      await pool.query('UPDATE racers SET stud_fee = 25000 WHERE id = $1', [candRacer.id]);
    }
  }

  // 3. Keep 1 open $15,000 anti-NPC sabotage_contracts bounty when an NPC front & rival boss-band NPC exist
  const openSabCount = Number((await pool.query(
    "SELECT COUNT(*) n FROM sabotage_contracts WHERE status = 'open' AND expires_at > $1",
    [nowDate],
  )).rows[0]?.n || 0);
  if (openSabCount === 0) {
    const targetFront = (await pool.query(
      `SELECT b.id, b.character_id, b.district, gm.gang_id
         FROM businesses b
         JOIN characters c ON c.id = b.character_id AND c.alive AND c.is_npc
         LEFT JOIN gang_members gm ON gm.character_id = c.id
        ORDER BY b.tier DESC, b.id ASC
        LIMIT 1`,
    )).rows[0];
    if (targetFront) {
      const bossFloor = POPULATION.BANDS.find((b: DomainValue) => b.id === 'boss')?.lvl?.[0] || 22;
      const posterCand = (await pool.query(
        `SELECT c.id
           FROM characters c
           LEFT JOIN gang_members gm ON gm.character_id = c.id
          WHERE c.alive AND c.is_npc
            AND c.id <> $1
            AND c.cash >= 45000
            AND (c.npc_seed <= 0 OR (c.cash - 15000) >= c.npc_seed * 0.45)
            AND (c.jail_until IS NULL OR c.jail_until < $2)
            AND (c.hosp_until IS NULL OR c.hosp_until < $2)
            AND (c.safe_until IS NULL OR c.safe_until < $2)
            AND (gm.gang_id IS NULL OR gm.gang_id <> $3)
          ORDER BY (CASE WHEN c.respect >= $4 THEN 0 ELSE 1 END), c.cash DESC, c.id ASC
          LIMIT 1`,
        [targetFront.character_id, nowDate, String(targetFront.gang_id || ''), respectFor(bossFloor)],
      )).rows[0];
      if (posterCand) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const poster = (await client.query(
            'SELECT id, cash, npc_seed FROM characters WHERE id = $1 AND alive AND is_npc FOR UPDATE',
            [posterCand.id],
          )).rows[0];
          const stillZero = Number((await client.query(
            "SELECT COUNT(*) n FROM sabotage_contracts WHERE status = 'open' AND expires_at > $1",
            [new Date()],
          )).rows[0]?.n || 0) === 0;
          const stillFront = (await client.query(
            'SELECT b.id, b.district FROM businesses b JOIN characters c ON c.id = b.character_id AND c.alive AND c.is_npc WHERE b.id = $1',
            [targetFront.id],
          )).rows[0];
          const reward = 15000;
          if (
            poster && stillZero && stillFront
            && Number(poster.cash) >= 45000
            && (Number(poster.npc_seed || 0) <= 0 || Number(poster.cash) - reward >= Number(poster.npc_seed) * 0.45)
          ) {
            const sabId = 'sab_' + uid().replace(/-/g, '').slice(0, 14);
            const expiresAt = new Date(Date.now() + 24 * 3600 * 1000);
            await client.query('UPDATE characters SET cash = cash - $2 WHERE id = $1', [poster.id, reward]);
            await client.query(
              `INSERT INTO sabotage_contracts
                 (id, poster_character, poster_gang, target_kind, target_id, district, reward, status, expires_at)
               VALUES ($1, $2, NULL, 'front', $3, $4, $5, 'open', $6)`,
              [sabId, poster.id, stillFront.id, stillFront.district || 'docks', reward, expiresAt],
            );
            await ledger(client, { characterId: poster.id, currency: 'cash', amount: -reward, reason: 'sabotage:post', counterparty: sabId });
          }
          await client.query('COMMIT');
        } catch {
          await client.query('ROLLBACK').catch(() => {});
        } finally {
          client.release();
        }
      }
    }
  }
}

// ════════════════════ NPC FAMILIES (omerta-npc-families-design.md) ════════════════════

/**
 * The headless context the audited gang functions want. They take an `h` for the ledger and for the
 * caller's loaded state; a resident has neither, so this supplies the ledger and an empty `owned`
 * for them to write into. `createGang` deducts `ch.cash` IN MEMORY and leaves persistence to the
 * caller (the player path's persistCharacter), so writing that back is the one thing owned here.
 */
const stubH = () => ({ owned: {}, ledger: (client: PoolClientLike, row: DomainValue) => ledger(client, row) });

/** Keep POPULATION.FAMILIES.TARGET families alive and populated. One family founded/filled per tick. */
export async function runFamilies(pool: DbPool) {
  const F = POPULATION.FAMILIES;
  const out = { familiesFounded: 0, familiesJoined: 0 };
  if (!F || F.TARGET <= 0) return out;                        // TARGET 0 disables the feature entirely

  const live = (await pool.query('SELECT id, name FROM gangs WHERE npc_flag')).rows;
  if (live.length < F.TARGET) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (await foundNpcFamily(client)) out.familiesFounded++;
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[population] found family failed', e.message);
    } finally { client.release(); }
    if (out.familiesFounded) return out;
  }

  for (const g of live) {
    const n = Number((await pool.query('SELECT COUNT(*) n FROM gang_members WHERE gang_id=$1', [g.id])).rows[0].n);
    if (n >= F.MIN_MEMBERS) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (await recruitIntoFamily(client, g.id)) out.familiesJoined++;
      await client.query('COMMIT');
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[population] recruit failed', g.id, e.message);
    } finally { client.release(); }
    break;
  }
  return out;
}

/** A capo/boss-band resident with the founding fee to spare puts a name up. */
async function foundNpcFamily(client: PoolClientLike) {
  const F = POPULATION.FAMILIES;
  const taken = new Set((await client.query('SELECT name FROM gangs')).rows.map((r: DomainValue) => r.name));
  const free = F.NAMES.filter(([name]: DomainValue) => !taken.has(name));
  if (!free.length) return false;
  const [name, tag] = pick(free);

  const lvls = F.FOUND_BANDS.map((id: DomainValue) => POPULATION.BANDS.find((b: DomainValue) => b.id === id)).filter(Boolean);
  if (!lvls.length) return false;
  const minLvl = Math.min(...lvls.map((b: DomainValue) => b.lvl[0]));
  const inGang = new Set((await client.query('SELECT character_id FROM gang_members')).rows.map((r: DomainValue) => r.character_id));
  const cand = (await client.query(
    `SELECT * FROM characters
      WHERE alive AND is_npc AND respect >= $1
        AND (jail_until IS NULL OR jail_until <= now())
        AND (hosp_until IS NULL OR hosp_until <= now())
        AND (safe_until IS NULL OR safe_until <= now())
        AND (witpro_until IS NULL OR witpro_until <= now())
      ORDER BY cash DESC LIMIT 32`,
    [respectFor(minLvl)])).rows
    .filter((c: DomainValue) => !inGang.has(c.id) && spendable(c.cash, c.npc_seed) >= M3.GANG_FOUND_COST);
  if (!cand.length) return false;

  const ch = (await client.query(
    'SELECT * FROM characters WHERE id=$1 AND alive AND is_npc FOR UPDATE', [cand[0].id])).rows[0];
  if (!ch) return false;
  if (spendable(ch.cash) < M3.GANG_FOUND_COST || spendable(ch.cash, ch.npc_seed) < M3.GANG_FOUND_COST) return false;
  if ((await client.query('SELECT 1 FROM gang_members WHERE character_id=$1', [ch.id])).rows.length) return false;

  const h: DomainValue = stubH();
  await createGang(ch, name, tag, client, h);          // validates, clash-checks, ledgers `gang:found`
  await client.query('UPDATE characters SET cash=$2 WHERE id=$1', [ch.id, ch.cash]);   // createGang deducts in memory
  await client.query('UPDATE gangs SET npc_flag=true, war_pool=$2, war_pool_at=now() WHERE id=$1', [h.owned.gangId, FAMILY_WAR.POOL_MAX]);
  return true;
}

/** Put one more resident on a thin family's roster. */
async function recruitIntoFamily(client: PoolClientLike, gangId: DomainValue) {
  const F = POPULATION.FAMILIES;
  const n = Number((await client.query('SELECT COUNT(*) n FROM gang_members WHERE gang_id=$1', [gangId])).rows[0].n);
  if (n >= F.MAX_MEMBERS) return false;   // never near GANG_MAX_MEMBERS, so a player always has room
  const cand = (await client.query(
    `SELECT id FROM characters
      WHERE alive AND is_npc
        AND (jail_until IS NULL OR jail_until <= now())
        AND (hosp_until IS NULL OR hosp_until <= now())
        AND (safe_until IS NULL OR safe_until <= now())
        AND (witpro_until IS NULL OR witpro_until <= now())
        AND id NOT IN (SELECT character_id FROM gang_members)
      ORDER BY id LIMIT 1`)).rows[0];
  if (!cand) return false;
  const ch = (await client.query(
    'SELECT * FROM characters WHERE id=$1 AND alive AND is_npc FOR UPDATE', [cand.id])).rows[0];
  if (!ch) return false;
  if ((await client.query('SELECT 1 FROM gang_members WHERE character_id=$1', [ch.id])).rows.length) return false;
  await joinGang(ch, gangId, client, stubH() as DomainValue);       // locks the gang row; enforces the count invariant
  return true;
}

// ════════════════════ STEP TWO — THE CITY ACTS ════════════════════

/** Cash a resident is willing to commit — never more than (1 − KEEP_FLOOR) and never below npc_seed * KEEP_FLOOR. */
const spendable = (cash: DomainValue, npcSeed: DomainValue = 0) => {
  const c = Number(cash) || 0;
  const seedFloor = Math.ceil((Number(npcSeed) || 0) * POPULATION.BEHAVIOUR.KEEP_FLOOR);
  return Math.max(0, Math.min(Math.floor(c * (1 - POPULATION.BEHAVIOUR.KEEP_FLOOR)), Math.floor(c - seedFloor)));
};
const bps = (n: DomainValue, b: DomainValue) => Math.floor(Number(n) * b / 10000);

export async function residentBetMainEvent(client: PoolClientLike, r: DomainValue) {
  const cash = Number(r.cash || 0);
  if (spendable(cash, r.npc_seed) < BOXING.BET_MIN) return null;
  const bout = (await client.query(
    `SELECT id, a_char, b_char, a_fighter, b_fighter
       FROM boxing_bouts
      WHERE status = 'booked' AND resolves_at > now() AND a_char <> $1 AND b_char <> $1
      ORDER BY resolves_at ASC
      LIMIT 1
      FOR UPDATE`,
    [r.id],
  )).rows[0];
  if (!bout) return null;
  const existing = Number((await client.query(
    'SELECT COUNT(*) n FROM boxing_bets WHERE bout_id=$1', [bout.id],
  )).rows[0]?.n || 0);
  if (existing >= 4) return null;
  if ((await client.query('SELECT 1 FROM boxing_bets WHERE bout_id=$1 AND bettor_char=$2', [bout.id, r.id])).rows[0]) {
    return null;
  }
  const amt = Math.min(BOXING.BET_MAX, Math.max(BOXING.BET_MIN, Math.min(spendable(cash, r.npc_seed), bps(cash, 600))));
  if (amt < BOXING.BET_MIN || spendable(cash, r.npc_seed) < amt) return null;
  const fighter = Math.random() < 0.5 ? bout.a_fighter : bout.b_fighter;
  await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [r.id, amt]);
  await client.query('INSERT INTO boxing_bets (bout_id, bettor_char, fighter, amount) VALUES ($1,$2,$3,$4)',
    [bout.id, r.id, fighter, amt]);
  await ledger(client, { characterId: r.id, currency: 'cash', amount: -amt, reason: 'boxing:bet', counterparty: bout.id });
  return 'bet_boxing';
}

/**
 * ONE resident takes ONE turn. Returns the action taken (or null). Runs inside the caller's txn.
 *
 * Deliberately at most one thing per turn: the city stirs rather than stampedes, and a single
 * failure can only cost one resident one action.
 */
export async function residentAct(client: PoolClientLike, r: DomainValue) {
  const B = POPULATION.BEHAVIOUR;
  const cash = Number(r.cash);

  if (Number(r.npc_seed || 0) <= 0 && cash > 0)
    await client.query('UPDATE characters SET npc_seed=$2 WHERE id=$1', [r.id, cash]);

  const MK = POPULATION.MARKS;
  const stakeNow = bps(cash, MK.STAKE_BPS);
  await client.query('UPDATE fighters SET bout_limit=$2 WHERE character_id=$1 AND bout_limit > $3',
    [r.id, stakeNow >= BOXING.MIN_STAKE ? Math.min(stakeNow, BOXING.MAX_STAKE) : null, cash]);
  await client.query('UPDATE racers SET race_limit=$2 WHERE character_id=$1 AND race_limit > $3',
    [r.id, stakeNow >= STABLE.MIN_STAKE ? Math.min(stakeNow, STABLE.MAX_STAKE) : null, cash]);
  const carLimNow = stakeNow >= RACES.WAGER_MIN ? Math.min(stakeNow, RACES.WAGER_MAX) : null;
  await client.query('UPDATE cars SET race_limit=$2 WHERE character_id=$1 AND race_limit > $3',
    [r.id, carLimNow, cash]);
  if (carLimNow != null) {
    await client.query('UPDATE cars SET race_limit=$2 WHERE character_id=$1 AND NOT listed AND NOT pledged AND race_limit IS NULL',
      [r.id, carLimNow]);
    const anyPink = (await client.query(
      `SELECT 1 FROM cars cr JOIN characters c ON c.id = cr.character_id
        WHERE c.alive AND c.is_npc
          AND (c.jail_until IS NULL OR c.jail_until <= now())
          AND (c.hosp_until IS NULL OR c.hosp_until <= now())
          AND (c.safe_until IS NULL OR c.safe_until <= now())
          AND (c.witpro_until IS NULL OR c.witpro_until <= now())
          AND NOT EXISTS (SELECT 1 FROM bleed_outs bo WHERE bo.victim_id = c.id AND bo.status = 'bleeding')
          AND cr.race_limit IS NOT NULL AND cr.pink_slip = true
          AND NOT cr.listed AND NOT cr.pledged AND NOT cr.minted_onchain
          AND NOT EXISTS (
            SELECT 1 FROM grand_prix gp
            JOIN telemetry t ON t.id = 'gp_car:' || gp.id || ':' || cr.id
            WHERE gp.status = 'open'
          )
        LIMIT 1`,
    )).rows[0];
    if (!anyPink) {
      const myCar = (await client.query(
        `SELECT cr.id FROM cars cr
           JOIN characters c ON c.id = cr.character_id
          WHERE cr.character_id=$1 AND cr.race_limit IS NOT NULL
            AND NOT cr.listed AND NOT cr.pledged AND NOT cr.minted_onchain
            AND (c.jail_until IS NULL OR c.jail_until <= now())
            AND (c.hosp_until IS NULL OR c.hosp_until <= now())
            AND (c.safe_until IS NULL OR c.safe_until <= now())
            AND (c.witpro_until IS NULL OR c.witpro_until <= now())
            AND NOT EXISTS (SELECT 1 FROM bleed_outs bo WHERE bo.victim_id = c.id AND bo.status = 'bleeding')
            AND NOT EXISTS (
              SELECT 1 FROM grand_prix gp
              JOIN telemetry t ON t.id = 'gp_car:' || gp.id || ':' || cr.id
              WHERE gp.status = 'open'
            )
          ORDER BY cr.id LIMIT 1`,
        [r.id],
      )).rows[0];
      if (myCar) await client.query('UPDATE cars SET pink_slip = true WHERE id = $1', [myCar.id]);
    }
  }
  const anyStud = (await client.query(
    `SELECT 1 FROM racers rc JOIN characters c ON c.id = rc.character_id
      WHERE c.alive AND c.is_npc AND rc.stud_fee = 25000
        AND (rc.injured_until IS NULL OR rc.injured_until < $1) LIMIT 1`,
    [new Date()],
  )).rows[0];
  if (!anyStud) {
    const myRacer = (await client.query(
      'SELECT id FROM racers WHERE character_id=$1 AND (injured_until IS NULL OR injured_until < $2) ORDER BY id LIMIT 1',
      [r.id, new Date()],
    )).rows[0];
    if (myRacer) await client.query('UPDATE racers SET stud_fee = 25000 WHERE id = $1', [myRacer.id]);
  }
  const pokerFadeNow = Math.min(bps(cash, B.FADE_BPS), CASINO.MAX_BET) >= CASINO.MIN_BET
    ? Math.min(bps(cash, B.FADE_BPS), CASINO.MAX_BET) : null;
  await client.query('UPDATE characters SET poker_limit=$2 WHERE id=$1 AND poker_limit > $3',
    [r.id, pokerFadeNow, cash]);

  const duel = bps(cash, B.DUEL_BPS);
  const want = {
    guard: Math.max(M3.BODYGUARD_MIN_PRICE, bps(cash, B.GUARD_BPS)),
    duel: duel >= DUELS.STAKE_MIN ? duel : null,
    fade: Math.min(bps(cash, B.FADE_BPS), CASINO.MAX_BET) >= CASINO.MIN_BET
      ? Math.min(bps(cash, B.FADE_BPS), CASINO.MAX_BET) : null,
  };
  const uncoverable = (r.fade_limit != null && Number(r.fade_limit) > cash)
    || (r.duel_limit != null && Number(r.duel_limit) > cash);
  const newlyAble = (r.guard_price == null && want.guard != null)
    || (r.fade_limit == null && want.fade != null) || (r.duel_limit == null && want.duel != null);
  if (uncoverable || newlyAble) {
    await client.query('UPDATE characters SET guard_price=$2, fade_limit=$3, duel_limit=$4, poker_limit=$5 WHERE id=$1',
      [r.id, want.guard, want.fade, want.duel, want.fade]);
    return 'listed';
  }

  // 1.5 FILL A SCHEDULED FIELD (step four) — a resident standing at the Neon Mile joins a human-started
  //     poker tournament so a solo player gets a real field instead of a refund. Reactive + recycle-only
  //     (the resident's own buy-in into the same escrow; §10.4 untouched), so most turns it's a no-op and
  //     the resident falls through to the boards below. Each helper is REACTIVE (a no-op unless a human has
  //     already opened that event) and gates on its own prereqs (district / a car / a racer), so most turns
  //     these are cheap no-ops. See casino.js:residentEnterTournament & residentNominateFuturity,
  //     races.js:residentEnterGrandPrix, stable.js:residentEnterStakes.
  for (const fill of [residentEnterTournament, residentEnterGrandPrix, residentEnterStakes, residentNominateFuturity, residentBetMainEvent]) {
    const joined = await fill(client, r);
    if (joined) return joined;
  }

  // 1.9 SOLVENT PLAYER-LOAN DEMAND
  const myActiveBorrows = Number((await client.query(
    "SELECT COUNT(*) n FROM loans WHERE borrower_character=$1 AND status='active'", [r.id])).rows[0].n);
  if (myActiveBorrows === 0 && spendable(cash, r.npc_seed) >= 6000) {
    const openPlayerLoan = (await client.query(
      `SELECT l.id, l.lender_character, lender.account_id AS lender_account_id, l.principal, l.rate, l.hours
         FROM loans l
         JOIN characters lender ON lender.id = l.lender_character AND lender.alive AND NOT lender.is_npc
        WHERE l.status = 'open'
          AND l.collateral_min = 0
          AND COALESCE(l.collateral_omr, 0) = 0
          AND l.offered_to IS NULL
          AND l.principal <= 25000
          AND l.rate <= 0.15
          AND l.hours >= 12
          AND l.lender_character <> $1
          AND (
            SELECT COUNT(*) FROM loans l2
            JOIN characters lc2 ON lc2.id = l2.lender_character
            WHERE lc2.account_id = lender.account_id
              AND l2.status = 'active'
          ) < 2
          AND (
            SELECT COUNT(*) FROM loans l2
            JOIN characters lc2 ON lc2.id = l2.lender_character
            WHERE lc2.account_id = lender.account_id
              AND l2.status IN ('active', 'repaid')
              AND GREATEST(l2.offered_at, COALESCE(l2.due_at - (l2.hours * interval '1 hour'), l2.offered_at)) > now() - interval '24 hours'
          ) < 2
          AND (
            SELECT COUNT(*) FROM transactions tx
            JOIN characters lc2 ON lc2.id = tx.counterparty
            WHERE lc2.account_id = lender.account_id
              AND tx.reason = 'loan:take'
              AND tx.at > now() - interval '24 hours'
          ) < 2
        ORDER BY l.rate ASC, l.id ASC
        LIMIT 1
        FOR UPDATE OF l SKIP LOCKED`,
      [r.id],
    )).rows[0];
    if (openPlayerLoan) {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('npc_loan_lender:' || $1::text))",
        [String(openPlayerLoan.lender_account_id)],
      );
      const capCheck = (await client.query(
        `SELECT
           (SELECT COUNT(*)::int FROM loans l2
              JOIN characters lc2 ON lc2.id = l2.lender_character
             WHERE lc2.account_id = $1 AND l2.status = 'active') AS active_cnt,
           (SELECT COUNT(*)::int FROM loans l2
              JOIN characters lc2 ON lc2.id = l2.lender_character
             WHERE lc2.account_id = $1 AND l2.status IN ('active', 'repaid')
               AND GREATEST(l2.offered_at, COALESCE(l2.due_at - (l2.hours * interval '1 hour'), l2.offered_at)) > now() - interval '24 hours') AS recent_loans,
           (SELECT COUNT(*)::int FROM transactions tx
              JOIN characters lc2 ON lc2.id = tx.counterparty
             WHERE lc2.account_id = $1 AND tx.reason = 'loan:take'
               AND tx.at > now() - interval '24 hours') AS recent_takes`,
        [openPlayerLoan.lender_account_id],
      )).rows[0];
      const principal = Math.floor(Number(openPlayerLoan.principal));
      const owed = loanOwed(principal, Number(openPlayerLoan.rate));
      const interestNeed = Math.max(0, owed - principal) + 2500;
      const underCap = Number(capCheck?.active_cnt || 0) < 2
        && Number(capCheck?.recent_loans || 0) < 2
        && Number(capCheck?.recent_takes || 0) < 2;
      if (underCap && spendable(cash, r.npc_seed) >= interestNeed) {
        const dueAt = new Date(Date.now() + Number(openPlayerLoan.hours) * 3600 * 1000);
        await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [r.id, principal]);
        await client.query(
          "UPDATE loans SET borrower_character=$2, status='active', due_at=$3 WHERE id=$1",
          [openPlayerLoan.id, r.id, dueAt],
        );
        await client.query(
          'INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5,$6)',
          [uid(), r.id, 'cash', principal, 'loan:take', openPlayerLoan.lender_character],
        );
        await notify(client, openPlayerLoan.lender_character, 'loan_taken', {
          by: 'a local operator', principal, collateral: false, pledgedOmr: 0,
        });
        return 'borrowed';
      }
    }
  }
  const hasOffer = Number((await client.query(
    "SELECT COUNT(*) n FROM loans WHERE lender_character=$1 AND status='open'", [r.id])).rows[0].n);
  if (!hasOffer && spendable(cash, r.npc_seed) >= LOAN.MIN) {
    const principal = Math.max(LOAN.MIN, Math.min(LOAN.MAX, bps(cash, B.LOAN_BPS), spendable(cash, r.npc_seed)));
    const rate = Math.round(rnd(B.LOAN_RATE[0], B.LOAN_RATE[1]) * 100) / 100;
    const hours = rndInt(B.LOAN_HOURS[0], B.LOAN_HOURS[1]);
    const collateral = Math.floor(loanOwed(principal, rate) * B.LOAN_COLLATERAL_MULT);
    if (collateral > LOAN.COLLATERAL_MAX) return null;
    await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [r.id, principal]);
    await client.query(
      'INSERT INTO loans (id, lender_character, principal, rate, hours, status, collateral_min) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [uid(), r.id, principal, rate, hours, 'open', collateral]);
    await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
      [uid(), r.id, 'cash', -principal, 'loan:offer']);
    return 'lent';
  }

  const rLvl = levelOf(Number(r.respect || 0));
  const unlockedGoods = GOODS.filter((g: DomainValue) => goodMinLevelOf(g.id) <= rLvl);
  const eligibleGoods = unlockedGoods.length ? unlockedGoods : [GOODS[0]];

  const hasOrder = Number((await client.query(
    "SELECT COUNT(*) n FROM market_listings WHERE seller_character=$1 AND kind='order' AND status='live'", [r.id])).rows[0].n);
  if (!hasOrder) {
    const good = pick(eligibleGoods);
    const unit = Math.max(1, bps(good.base, rndInt(B.ORDER_PRICE_BPS[0], B.ORDER_PRICE_BPS[1])));
    const budget = Math.min(spendable(cash, r.npc_seed), bps(cash, B.ORDER_BPS));
    const qty = Math.min(BLACK_MARKET.ORDER_MAX_QTY, Math.floor(budget / unit));
    const escrow = qty * unit;
    const fee = Math.max(BLACK_MARKET.LIST_FEE_MIN, Math.floor(escrow * BLACK_MARKET.LIST_FEE_BPS / 10000));
    if (qty >= 1 && escrow >= BLACK_MARKET.MIN_PRICE && spendable(cash, r.npc_seed) >= escrow + fee) {
      await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [r.id, escrow + fee]);
      await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
        [uid(), r.id, 'cash', -fee, 'market:list']);
      await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
        [uid(), r.id, 'cash', -escrow, 'market:order']);
      await client.query(
        'INSERT INTO market_listings (id, seller_character, kind, good_id, qty, district, price, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [uid(), r.id, 'order', good.id, qty, r.loc, unit,
         new Date(Date.now() + BLACK_MARKET.MAX_TTL_H * 3600 * 1000)]);
      return 'ordered';
    }
  }

  const carrying = Number((await client.query(
    'SELECT COALESCE(SUM(qty),0) n FROM character_cargo WHERE character_id=$1', [r.id])).rows[0].n);
  let skippedExhaustedShop = false;
  if (carrying === 0) {
    const budget = Math.min(spendable(Number(r.cash), r.npc_seed), bps(Number(r.cash), POPULATION.MARKS.GOODS_BPS));
    const block = priceBlock();
    const liqRows = (await client.query(
      'SELECT good_id, bought, updated_at FROM goods_market_liquidity WHERE price_block=$1 AND district=$2',
      [block, r.loc],
    )).rows;
    const depletedByGood = new Map<string, number>();
    const nowMs = Date.now();
    for (const lr of liqRows) {
      depletedByGood.set(String(lr.good_id), decayedGoodsCount(lr.bought, lr.updated_at, nowMs));
    }
    const affordable = eligibleGoods.filter((g: DomainValue) =>
      goodsBuyQuote(g.id, r.loc, 1, {}, block, { depletedUnits: depletedByGood.get(g.id) || 0 }).total <= budget);
    const good = pick(affordable.length ? affordable : eligibleGoods);
    const estDepleted = depletedByGood.get(good.id) || 0;
    let qty = POPULATION.MARKS.GOODS_MAX_UNITS;
    while (qty > 0 && goodsBuyQuote(good.id, r.loc, qty, {}, block, { depletedUnits: estDepleted }).total > budget) qty--;
    if (qty >= 1) {
      await client.query('SAVEPOINT npc_freight');
      try {
        const liq = await consumeGoodsLiquidity(client, good.id, r.loc, 'buy', qty, block, { isAgent: true });
        const quote = goodsBuyQuote(good.id, r.loc, qty, {}, block, { depletedUnits: liq.slippageDepletedBefore });
        if (quote.total > budget || quote.total > Number(r.cash)) {
          await client.query('ROLLBACK TO SAVEPOINT npc_freight');
          await client.query('RELEASE SAVEPOINT npc_freight');
        } else {
          await client.query('RELEASE SAVEPOINT npc_freight');
          await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [r.id, quote.total]);
          await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
            [uid(), r.id, 'cash', -quote.total, `goods:buy:${good.id}`]);
          await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [quote.tax]);
          await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)',
            [r.id, good.id, qty]);
          return 'freighted';
        }
      } catch (error: DomainValue) {
        await client.query('ROLLBACK TO SAVEPOINT npc_freight').catch(() => {});
        await client.query('RELEASE SAVEPOINT npc_freight').catch(() => {});
        if (error?.code !== 'goods_stock') throw error;
        skippedExhaustedShop = true;
      }
    }
  }

  const openExchTotal = !skippedExhaustedShop ? Number((await client.query('SELECT COUNT(*) n FROM listings')).rows[0].n) : 5;
  if (!skippedExhaustedShop && openExchTotal < 5) {
    const myExch = Number((await client.query('SELECT COUNT(*) n FROM listings WHERE seller_character=$1', [r.id])).rows[0].n);
    if (!myExch) {
      const curAmmo = Number((await client.query('SELECT ammo FROM characters WHERE id=$1', [r.id])).rows[0]?.ammo || 0);
      if (curAmmo >= 15) {
        const lotQty = 10;
        const unitPrice = rndInt(44, 58);
        await client.query('UPDATE characters SET ammo=$2 WHERE id=$1', [r.id, curAmmo - lotQty]);
        await client.query(
          'INSERT INTO listings (id, seller_character, item_kind, item_id, qty, unit_price) VALUES ($1,$2,$3,$4,$5,$6)',
          [uid(), r.id, 'ammo', 'ammo', lotQty, unitPrice],
        );
        return 'exchanged';
      }
    }
  }

  const openGoodSales = Number((await client.query(
    "SELECT COUNT(*) n FROM market_listings WHERE kind='good' AND status='live'",
  )).rows[0].n);
  if (openGoodSales < 4 && carrying >= 1) {
    const myLiveMkt = Number((await client.query(
      "SELECT COUNT(*) n FROM market_listings WHERE seller_character=$1 AND kind='good' AND status='live'", [r.id],
    )).rows[0].n);
    if (!myLiveMkt) {
      const cargoRow = (await client.query(
        'SELECT good_id, qty FROM character_cargo WHERE character_id=$1 AND qty >= 1 LIMIT 1', [r.id],
      )).rows[0];
      const gSpec = cargoRow ? GOODS.find((g: DomainValue) => g.id === cargoRow.good_id) : null;
      if (cargoRow && gSpec) {
        const sellQty = Math.max(1, Math.floor(Number(cargoRow.qty) / 2));
        const askUnit = Math.max(Math.ceil(BLACK_MARKET.MIN_PRICE / sellQty), Math.round(gSpec.base * rnd(1.08, 1.22)));
        const askTotal = sellQty * askUnit;
        const listCost = Math.max(BLACK_MARKET.LIST_FEE_MIN, Math.floor(askTotal * BLACK_MARKET.LIST_FEE_BPS / 10000));
        const liveRow = (await client.query('SELECT cash, npc_seed FROM characters WHERE id=$1', [r.id])).rows[0];
        const liveCash = Number(liveRow?.cash || 0);
        if (sellQty >= 1 && askTotal >= BLACK_MARKET.MIN_PRICE && spendable(liveCash, liveRow?.npc_seed) >= listCost) {
          const leftQty = Number(cargoRow.qty) - sellQty;
          await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [r.id, listCost]);
          await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
            [uid(), r.id, 'cash', -listCost, 'market:list']);
          await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [r.id, cargoRow.good_id]);
          if (leftQty > 0) {
            await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)',
              [r.id, cargoRow.good_id, leftQty]);
          }
          await client.query(
            'INSERT INTO market_listings (id, seller_character, kind, good_id, qty, district, price, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
            [uid(), r.id, 'good', cargoRow.good_id, sellQty, r.loc, askUnit,
             new Date(Date.now() + BLACK_MARKET.MAX_TTL_H * 3600 * 1000)],
          );
          return 'stocked';
        }
      }
    }
  }

  const to = pick(DISTRICTS.filter((d: DomainValue) => d.id !== r.loc));
  if (to) { await client.query('UPDATE characters SET loc=$2 WHERE id=$1', [r.id, to.id]); return 'moved'; }
  return null;
}

/**
 * THE WORKER TICK — give a handful of residents a turn.
 *
 * Skips anyone the world has taken out of play (jailed / hospitalized / in a safehouse), so a
 * resident under a player's boot doesn't carry on trading as if nothing happened. One transaction
 * per resident: a poison row can never starve the rest.
 */
export async function settleResidentBorrowerLoans(pool: DbPool) {
  const dueRows = (await pool.query(
    `SELECT l.id, l.borrower_character, l.lender_character
       FROM loans l
       JOIN characters b ON b.id = l.borrower_character AND b.alive AND b.is_npc
       JOIN characters s ON s.id = l.lender_character AND s.alive
      WHERE l.status = 'active'
        AND l.due_at <= $1
      ORDER BY l.due_at ASC
      LIMIT 4`,
    [new Date(Date.now() + 4 * 3600_000)],
  )).rows;
  let repaid = 0;
  for (const row of dueRows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const [firstId, secondId] = [row.borrower_character, row.lender_character].sort();
      const first = (await client.query('SELECT id, cash FROM characters WHERE id=$1 AND alive FOR UPDATE', [firstId])).rows[0];
      const second = firstId === secondId ? first
        : (await client.query('SELECT id, cash FROM characters WHERE id=$1 AND alive FOR UPDATE', [secondId])).rows[0];
      const borrower = first?.id === row.borrower_character ? first : second;
      const lender = first?.id === row.lender_character ? first : second;
      if (!borrower || !lender) { await client.query('COMMIT'); continue; }
      const loan = (await client.query("SELECT * FROM loans WHERE id=$1 AND status='active' FOR UPDATE", [row.id])).rows[0];
      if (!loan || loan.borrower_character !== borrower.id || loan.lender_character !== lender.id) {
        await client.query('COMMIT');
        continue;
      }
      const owed = loanOwed(loan.principal, loan.rate);
      if (Number(borrower.cash) < owed) { await client.query('COMMIT'); continue; }
      const vig = loanVig(owed), toLender = owed - vig;
      await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [borrower.id, owed]);
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [lender.id, toLender]);
      await client.query("UPDATE loans SET status='repaid' WHERE id=$1", [loan.id]);
      if (loan.collateral_car) await client.query('UPDATE cars SET pledged=false WHERE id=$1', [loan.collateral_car]);
      await ledger(client, { characterId: borrower.id, currency: 'cash', amount: -owed, reason: 'loan:repay', counterparty: lender.id });
      await ledger(client, { characterId: lender.id, currency: 'cash', amount: toLender, reason: 'loan:repay', counterparty: borrower.id });
      await payVig(client, ledger, vig);
      await client.query('SAVEPOINT npc_repay_notify');
      try {
        await notify(client, lender.id, 'loan_repaid', { by: 'a local operator', amount: toLender });
        await client.query('RELEASE SAVEPOINT npc_repay_notify');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT npc_repay_notify').catch(() => {});
        await client.query('RELEASE SAVEPOINT npc_repay_notify').catch(() => {});
      }
      await client.query('COMMIT');
      repaid++;
    } catch {
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      client.release();
    }
  }
  return repaid;
}

export async function settleResidentSpeakeasyRounds(pool: DbPool) {
  const round = SPEAKEASY.ROUNDS?.[0];
  if (!round) return 0;
  const candidates = (await pool.query(
    `SELECT s.district_id, s.owner_character, r.id AS patron_id
       FROM speakeasies s
       JOIN characters owner ON owner.id = s.owner_character AND owner.alive AND NOT owner.is_npc
       JOIN characters r ON r.loc = s.district_id AND r.alive AND r.is_npc AND r.id <> s.owner_character
       LEFT JOIN speakeasy_patrons sp ON sp.district_id = s.district_id AND sp.character_id = r.id
      WHERE (s.shut_until IS NULL OR s.shut_until <= now())
        AND r.cash >= $1
        AND (r.jail_until IS NULL OR r.jail_until <= now())
        AND (r.hosp_until IS NULL OR r.hosp_until <= now())
        AND (r.safe_until IS NULL OR r.safe_until <= now())
        AND (r.witpro_until IS NULL OR r.witpro_until <= now())
        AND NOT EXISTS (SELECT 1 FROM bleed_outs bo WHERE bo.victim_id = r.id AND bo.status = 'bleeding')
        AND (sp.last_at IS NULL OR sp.last_at < now() - interval '1 hour')
      ORDER BY r.cash DESC
      LIMIT 2`,
    [round.cost * 3],
  )).rows;
  let bought = 0;
  for (const cand of candidates) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const [firstId, secondId] = [cand.patron_id, cand.owner_character].sort();
      const first = (await client.query('SELECT id, name, cash, npc_seed, loc, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE id=$1 AND alive FOR UPDATE', [firstId])).rows[0];
      const second = firstId === secondId ? first
        : (await client.query('SELECT id, name, cash, npc_seed, loc, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE id=$1 AND alive FOR UPDATE', [secondId])).rows[0];
      const patron = first?.id === cand.patron_id ? first : second;
      const owner = first?.id === cand.owner_character ? first : second;
      if (!patron || !owner || patron.loc !== cand.district_id || spendable(Number(patron.cash), patron.npc_seed) < round.cost) {
        await client.query('COMMIT');
        continue;
      }
      const patronBleeding = Boolean((await client.query(
        "SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1",
        [patron.id],
      )).rows[0]);
      if ((patron.jail_until && new Date(patron.jail_until) > new Date())
        || (patron.hosp_until && new Date(patron.hosp_until) > new Date())
        || (patron.safe_until && new Date(patron.safe_until) > new Date())
        || (patron.witpro_until && new Date(patron.witpro_until) > new Date())
        || patronBleeding) {
        await client.query('COMMIT');
        continue;
      }
      const club = (await client.query('SELECT * FROM speakeasies WHERE district_id=$1 FOR UPDATE', [cand.district_id])).rows[0];
      if (!club || club.owner_character !== owner.id || (club.shut_until && new Date(club.shut_until) > new Date())) {
        await client.query('COMMIT');
        continue;
      }
      const prior = (await client.query(
        'SELECT visits, spent_cash, spent_omr, last_at FROM speakeasy_patrons WHERE district_id=$1 AND character_id=$2 FOR UPDATE',
        [cand.district_id, patron.id],
      )).rows[0];
      if (prior?.last_at && (Date.now() - new Date(prior.last_at).getTime()) < 3600 * 1000) {
        await client.query('COMMIT');
        continue;
      }
      const fee = Math.ceil(round.cost * 0.01), tax = Math.ceil(round.cost * 0.01);
      const net = round.cost - fee - tax;
      await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [patron.id, round.cost]);
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [owner.id, net]);
      await ledger(client, { characterId: patron.id, currency: 'cash', amount: -round.cost, reason: 'speakeasy:round', counterparty: owner.id });
      await ledger(client, { characterId: owner.id, currency: 'cash', amount: net, reason: 'speakeasy:round', counterparty: patron.id });
      await client.query('UPDATE speakeasies SET prestige = prestige + $2 WHERE district_id=$1', [cand.district_id, round.prestige]);
      if (prior) {
        await client.query(
          'UPDATE speakeasy_patrons SET visits=$3, spent_cash=$4, last_at=now() WHERE district_id=$1 AND character_id=$2',
          [cand.district_id, patron.id, Number(prior.visits) + 1, Number(prior.spent_cash) + round.cost],
        );
      } else {
        await client.query(
          'INSERT INTO speakeasy_patrons (district_id, character_id, visits, spent_cash, spent_omr) VALUES ($1,$2,1,$3,0)',
          [cand.district_id, patron.id, round.cost],
        );
      }
      await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
      await client.query('SAVEPOINT npc_speak_notify');
      try {
        await notify(client, owner.id, 'speakeasy_round', { from: patron.name, round: round.name, net });
        await client.query('RELEASE SAVEPOINT npc_speak_notify');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT npc_speak_notify').catch(() => {});
        await client.query('RELEASE SAVEPOINT npc_speak_notify').catch(() => {});
      }
      await client.query('COMMIT');
      bought++;
    } catch {
      await client.query('ROLLBACK').catch(() => {});
    } finally {
      client.release();
    }
  }
  return bought;
}

export async function runResidentBehaviour(pool: DbPool, { force = false }: DomainValue = {}) {
  if (!force && (process.env.POPULATION_OFF || 'off') === 'on') return { acted: 0, actions: {} };
  const out: DomainValue = { acted: 0, actions: {} };
  await settleResidentBorrowerLoans(pool);
  await settleResidentSpeakeasyRounds(pool);
  const selection = await pool.connect();
  let turn: DomainValue;
  try {
    await selection.query('BEGIN');
    const state = (await selection.query('SELECT behaviour_turn FROM population_state WHERE id=1 FOR UPDATE')).rows[0];
    if (!state) {
      await selection.query('COMMIT');
      return out;
    }
    const now = (await selection.query('SELECT now() AS at')).rows[0].at;
    const hour = Math.floor(new Date(now).getTime() / 3600000);
    turn = state.behaviour_turn;
    const initialPending = Array.isArray(turn?.pending) ? turn.pending : [];
    if (!initialPending.length && Number(turn?.hour) >= hour) {
      await selection.query('COMMIT');
      return out;
    }
    if (!initialPending.length) {
      const eligible = (await selection.query(
        `SELECT id, cash, loc, respect, npc_seed, guard_price, fade_limit, duel_limit FROM characters
          WHERE alive AND is_npc
            AND (jail_until IS NULL OR jail_until < now())
            AND (hosp_until IS NULL OR hosp_until < now())
            AND (safe_until IS NULL OR safe_until < now())
            AND (witpro_until IS NULL OR witpro_until <= now())
            AND NOT EXISTS (SELECT 1 FROM bleed_outs bo WHERE bo.victim_id = characters.id AND bo.status = 'bleeding')
            ${NOT_ON_A_JOB}
          ORDER BY id`)).rows;
      const pick_ = eligible
        .map((r: DomainValue) => ({ r, k: Math.random() })).sort((a: DomainValue, b: DomainValue) => a.k - b.k)
        .slice(0, POPULATION.BEHAVIOUR.ACT_PER_TICK).map((x: DomainValue) => x.r);
      turn = { hour, pending: pick_.map((r: DomainValue) => r.id) };
      await selection.query('UPDATE population_state SET behaviour_turn=$1 WHERE id=1', [JSON.stringify(turn)]);
    }
    await selection.query('COMMIT');
  } catch (error: DomainValue) {
    await selection.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { selection.release(); }
  for (const id of (Array.isArray(turn?.pending) ? turn.pending : [])) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const live = (await client.query(
        'SELECT id, cash, loc, respect, npc_seed, guard_price, fade_limit, duel_limit, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE id=$1 AND alive AND is_npc FOR UPDATE',
        [id])).rows[0];
      const current = (await client.query('SELECT behaviour_turn FROM population_state WHERE id=1 FOR UPDATE')).rows[0]?.behaviour_turn;
      const currentPending = Array.isArray(current?.pending) ? current.pending : [];
      if (current?.hour !== turn.hour || !currentPending.includes(id)) {
        await client.query('COMMIT');
        continue;
      }
      const nowMs = Date.now();
      const bleeding = live
        ? Boolean((await client.query("SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1", [id])).rows[0])
        : false;
      const unavailable = !live
        || (live.jail_until && new Date(live.jail_until).getTime() > nowMs)
        || (live.hosp_until && new Date(live.hosp_until).getTime() > nowMs)
        || (live.safe_until && new Date(live.safe_until).getTime() > nowMs)
        || (live.witpro_until && new Date(live.witpro_until).getTime() > nowMs)
        || bleeding;
      const did = unavailable ? null : await residentAct(client, live);
      await client.query('UPDATE population_state SET behaviour_turn=$1 WHERE id=1',
        [JSON.stringify({ hour: current.hour, pending: currentPending.filter((candidate: DomainValue) => candidate !== id) })]);
      await client.query('COMMIT');
      if (did) { out.acted++; out.actions[did] = (out.actions[did] || 0) + 1; }
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      try {
        await client.query('BEGIN');
        const current = (await client.query('SELECT behaviour_turn FROM population_state WHERE id=1 FOR UPDATE')).rows[0]?.behaviour_turn;
        const currentPending = Array.isArray(current?.pending) ? current.pending : [];
        if (current?.hour === turn.hour && currentPending.includes(id))
          await client.query('UPDATE population_state SET behaviour_turn=$1 WHERE id=1',
            [JSON.stringify({ hour: current.hour, pending: currentPending.filter((candidate: DomainValue) => candidate !== id) })]);
        await client.query('COMMIT');
      } catch (acknowledgementError: DomainValue) {
        await client.query('ROLLBACK').catch(() => {});
        throw acknowledgementError;
      }
      console.error('[population] resident action failed', id, e.message);
    } finally { client.release(); }
  }
  return out;
}
