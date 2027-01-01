import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
import { upgradeBoard } from './deed-upgrades.ts';
import crypto from 'node:crypto';
import { GameError, assertStreetActor, bumpMastery, cleanText, ledger } from './game.ts';
import { compoundSynergyOf } from './estate.ts';
import { isBleedingOut } from './social/shared.ts';
import { vaultHistoryFor, vaultLiveBalances, deedTargetRows, deliveryKeeperReady } from './stockdeliver.ts';
import { paintedDeedSvg } from './nft-art.ts';
import { DEED_ALLOCATION, buildingForDeed, reserveDeedBuilding, deedBuildingById } from './deedbuildings.ts';
import { DEED_BENEFITS_MIN_LEVEL, deedBenefitEligibilityAt } from './deedbenefits.ts';
import { discoveryAvailability, prepareDiscoveredDeedClaim, consumeDiscoveredDeedClaim } from './deeddiscovery.ts';
import { DEEDS, DISTRICTS, deedRankOf, deedRenown, deedCornerOwed, deedController,
  deedNeighborhoodsOpen, deedNeighborhoodOf, dayOf,
  effStat, activeGearOf, levelOf, jailed, hospitalized, safeHoused, witproActive, SAFE_STORED, usd, districtName , coolLeft, coolWait } from './rules.ts';

export const MAX_DEED_IDENTITIES = 2500;

export async function deedSupply(client: PoolClientLike, { lock = false }: DomainValue = {}) {
  const state = (lock
    ? await client.query('SELECT issued FROM street_deed_supply WHERE id=1 FOR UPDATE')
    : await client.query('SELECT issued FROM street_deed_supply WHERE id=1')).rows[0];
  if (!state) throw new GameError('deed_supply_unconfigured', 'Street supply is not configured.');
  const existing = Number((await client.query('SELECT COUNT(*) n FROM street_deeds')).rows[0].n);
  const assignments = (await client.query('SELECT building_id FROM street_deed_building_assignments')).rows;
  const issued = Math.max(Number(state.issued), existing, assignments.length);
  const allocations = Object.fromEntries(Object.entries(DEED_ALLOCATION).map(([kind, maximum]: DomainValue) => {
    const count = assignments.filter((row: DomainValue) => deedBuildingById(row.building_id)?.issuanceKind === kind).length;
    return [kind, { maximum, issued: count, remaining: Math.max(0, maximum - count) }];
  }));
  return { maximum: MAX_DEED_IDENTITIES, issued, remaining: Math.max(0, MAX_DEED_IDENTITIES - issued),
    ...allocations };
}

async function livingPlayers(client: PoolClientLike) {
  return Number((await client.query('SELECT COUNT(*) n FROM characters WHERE alive AND NOT is_npc')).rows[0].n);
}

async function loadDeed(client: PoolClientLike, accountId: DomainValue) {
  return (await client.query('SELECT * FROM street_deeds WHERE account_id=$1', [accountId])).rows[0] || null;
}

async function deedHistoryAndRenown(client: PoolClientLike, accountId: DomainValue) {
  const all = (await client.query(
    'SELECT kind, detail, at FROM street_deed_history WHERE account_id=$1 ORDER BY at DESC',
    [accountId],
  )).rows;
  return {
    renown: deedRenown(all),
    history: all.slice(0, DEEDS.HISTORY_MAX).map((r: DomainValue) => ({ kind: r.kind, detail: r.detail || '', at: r.at })),
  };
}

export async function recordDeedEvent(client: PoolClientLike, accountId: DomainValue, kind: DomainValue, detail = '') {
  if (!accountId) return false;
  let sp = false;
  try { await client.query('SAVEPOINT deed_evt'); sp = true; } catch { /* pg-mem: no savepoints */ }
  try {
    const has = (await client.query('SELECT 1 FROM street_deeds WHERE account_id=$1', [accountId])).rowCount;
    if (!has) { if (sp) await client.query('RELEASE SAVEPOINT deed_evt'); return false; }
    await client.query('INSERT INTO street_deed_history (account_id, kind, detail) VALUES ($1,$2,$3)',
      [accountId, String(kind).slice(0, 24), cleanText(String(detail)).slice(0, 200)]);
    if (sp) await client.query('RELEASE SAVEPOINT deed_evt');
    return true;
  } catch {
    if (sp) { try { await client.query('ROLLBACK TO SAVEPOINT deed_evt'); } catch { /* ignore */ } }
    return false;
  }
}

export async function claimDeed(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  const existing = await loadDeed(client, ch.account_id);
  if (existing) throw new GameError('have_deed', `You already hold the deed to ${existing.name}.`);
  const selectedBuilding = deedBuildingById(body?.buildingId);
  const district = String(body?.district || selectedBuilding?.district || '');
  if (!DISTRICTS.find((d: DomainValue) => d.id === district)) throw new GameError('district', 'Pick a district for your street.');
  if (selectedBuilding && selectedBuilding.district !== district)
    throw new GameError('building', 'That building belongs to a different district.');
  const name = cleanText(body?.name || '').replace(/\s+/g, ' ').trim().slice(0, DEEDS.NAME_MAX);
  if (name.length < DEEDS.NAME_MIN)
    throw new GameError('name', `Name your street (${DEEDS.NAME_MIN}–${DEEDS.NAME_MAX} characters, no < > " markup).`);
  if (!/^[\w .,'&-]+$/.test(name))
    throw new GameError('name', 'Street names: letters, numbers and simple punctuation only (no look-alike unicode).');
  const nameLc = name.toLowerCase();
  if ((await client.query('SELECT 1 FROM street_deeds WHERE name_lc=$1', [nameLc])).rowCount)
    throw new GameError('taken', 'That street is already on the map. Pick another name.');
  const eligibility = await prepareDiscoveredDeedClaim(client, ch, body?.buildingId);
  const supply = await deedSupply(client, { lock: true });
  if (!supply.remaining) throw new GameError('deed_supply_exhausted', 'All 2,500 streets have been issued. Buy an existing deed from another player.');
  if (!supply.gameplay.remaining) throw new GameError('deed_gameplay_exhausted', 'All 1,000 gameplay properties have been claimed.');
  let building: DomainValue;
  try { building = await reserveDeedBuilding(client, district, name, eligibility.building.id); }
  catch (err: DomainValue) {
    if (String(err?.code) === '23505') throw new GameError('taken', 'That street is already on the map. Pick another name.');
    throw err;
  }
  if (!building) throw new GameError('deed_building_claimed', 'That building was just claimed. Investigate another property.');
  try {
    await client.query('INSERT INTO street_deeds (account_id, name, name_lc, district, corner_at, home_authority_token, building_id) VALUES ($1,$2,$3,$4,now(),$5,$6)',
      [ch.account_id, name, nameLc, district, crypto.randomUUID(), building.id]);
  } catch (err: DomainValue) {
    if (String(err?.code) === '23505') throw new GameError('taken', 'That street was just claimed. Pick another name.');
    throw err;
  }
  await client.query('UPDATE street_deed_supply SET issued=$1 WHERE id=1', [supply.issued + 1]);
  await consumeDiscoveredDeedClaim(client, ch, name, eligibility);
  const hasOffersTable = Boolean((await client.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='street_deed_offers'",
  )).rows[0]);
  if (hasOffersTable) {
    const openBuyerOffers = (await client.query(
      "SELECT id, amount FROM street_deed_offers WHERE buyer_character=$1 AND status='open' FOR UPDATE",
      [ch.id],
    )).rows;
    for (const o of openBuyerOffers) {
      const refundAmt = Number(o.amount || 0);
      await client.query("UPDATE street_deed_offers SET status='cancelled' WHERE id=$1", [o.id]);
      if (refundAmt > 0) {
        ch.cash = Number(ch.cash) + refundAmt;
        await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: refundAmt, reason: 'deed:offer:refund' });
      }
    }
  }
  await recordDeedEvent(client, ch.account_id, 'claim', `claimed by ${ch.name}`);
  if (h?.track) await h.track(client, ch.account_id, 'deed_claim', { district });
  return { ok: true, name, district, districtName: districtName(district), building, issuanceKind: building.issuanceKind };
}

export async function deedBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const deed = await loadDeed(client, ch.account_id);
  const supply = await deedSupply(client);
  const discovery = await discoveryAvailability(ch, client);
  const acct = (await client.query('SELECT minted, wallet_address FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0] || {};
  const { history, renown } = deed ? await deedHistoryAndRenown(client, ch.account_id) : { history: [], renown: 0 };
  const counts = new Map<DomainValue, DomainValue>();
  for (const r of (await client.query('SELECT district FROM street_deeds')).rows)
    counts.set(r.district, (counts.get(r.district) || 0) + 1);
  const population = await livingPlayers(client);
  const step = DEEDS.EXPANSION_STEP;
  let totalOpen = 0, totalHoods = 0;
  const hoodsFor = (d: DomainValue) => {
    const list = DEEDS.NEIGHBORHOODS[d] || [];
    const open = deedNeighborhoodsOpen(population, d);
    totalOpen += open; totalHoods += list.length;
    return { open: list.slice(0, open), coming: list.slice(open), openCount: open, total: list.length };
  };
  const districtHoods = Object.fromEntries(DISTRICTS.map((d: DomainValue) => [d.id, hoodsFor(d.id)]));
  const nextAt = (population - (population % step)) + step;   // players at which the next neighborhood opens
  const myHood = deed ? deedNeighborhoodOf(deed.name, deed.district, population) : null;
  const now = Date.now();
  const benefitLevel = levelOf(Number(ch.respect)) >= DEED_BENEFITS_MIN_LEVEL;
  const eligibleAt = benefitLevel ? await deedBenefitEligibilityAt(client, ch, now) : null;
  const eligibleOwed = (row: DomainValue) => (eligibleAt && row?.corner_at)
    ? deedCornerOwed({ corner_at: new Date(Math.max(+eligibleAt, new Date(row.corner_at).getTime())) }, now) : 0;
  const iControl = deed && deedController(deed, now) === ch.account_id;
  const seized = deed && deed.controller_account && deed.control_until && new Date(deed.control_until).getTime() > now
    && deed.controller_account !== ch.account_id; // a rival holds your corner
  const rivalCorners = (await client.query(
    'SELECT district, name, corner_at, control_until FROM street_deeds WHERE controller_account=$1 AND control_until > now()',
    [ch.account_id])).rows.map((r: DomainValue) => ({ district: r.district, districtName: districtName(r.district),
      name: r.name, owed: eligibleOwed(r),
      perk: benefitLevel && DEEDS.PERK_TURF ? ((DISTRICTS.find((d: DomainValue) => d.id === r.district) || {}).perk || null) : null,
      controlSeconds: Math.max(0, Math.ceil((new Date(r.control_until).getTime() - now) / 1000)) }));
  const myOwed = deed && iControl && !deed.onchain_token_id ? eligibleOwed(deed) : 0;
  const here = (await client.query(
    `SELECT d.name, d.controller_account, d.control_until, c.id AS char_id, c.name AS steward
       FROM street_deeds d JOIN characters c ON c.account_id = d.account_id AND c.alive
       WHERE d.district=$1 AND d.account_id <> $2 AND d.onchain_token_id IS NULL`, [ch.loc, ch.account_id])).rows
    .map((r: DomainValue) => ({ street: r.name, targetId: r.char_id, steward: r.steward,
      mine: deedController(r, now) === ch.account_id }));
  const corner = {
    perHr: DEEDS.CORNER_PER_HR, capHours: DEEDS.CORNER_CAP_MS / 3600000,
    iControl: !!iControl, seized: !!seized,
    seizedForSeconds: seized ? Math.max(0, Math.ceil((new Date(deed.control_until).getTime() - now) / 1000)) : 0,
    owed: myOwed,                          // what you can collect off your OWN corner right now
    rivalCorners,                          // corners you muscled in on
    collectable: myOwed + rivalCorners.reduce((a: DomainValue, c: DomainValue) => a + c.owed, 0),
    here,                                  // rival corners at your current location you could shake down
    canReclaim: benefitLevel && !!seized && deed && String(ch.loc) === String(deed.district),
    myTargetId: ch.id,                     // the client targets this to reclaim your own corner
    shakedownMinLvl: Math.max(DEEDS.SHAKEDOWN_MIN_LVL, DEED_BENEFITS_MIN_LEVEL), shakedownEnergy: DEEDS.SHAKEDOWN_ENERGY,
    cornerMinLvl: DEED_BENEFITS_MIN_LEVEL,
    canCollect: benefitLevel,
    perkText: DEEDS.PERK_TURF && deed ? ((DISTRICTS.find((d: DomainValue) => d.id === deed.district) || {}).perk || null) : null,
    perkActive: !!(benefitLevel && DEEDS.PERK_TURF && deed && iControl && !deed.onchain_token_id),
    seatBonus: DEEDS.PERK_OP_SLOTS,
    seatActive: !!(benefitLevel && DEEDS.PERK_OP_SLOTS && deed && iControl && !deed.onchain_token_id),
  };
  const forSaleRows = (await client.query(
    `SELECT d.account_id AS acct, d.name, d.district, d.building_id, d.sale_price, c.id AS seller_id, c.name AS seller
       FROM street_deeds d JOIN characters c ON c.account_id = d.account_id AND c.alive AND NOT c.is_npc
       WHERE d.sale_price IS NOT NULL AND d.account_id <> $1 ORDER BY d.sale_price ASC LIMIT 30`, [ch.account_id])).rows;
  const forHist = new Map<DomainValue, DomainValue>();
  for (const r of (await client.query('SELECT account_id, kind FROM street_deed_history')).rows)
    (forHist.get(r.account_id) || forHist.set(r.account_id, []).get(r.account_id)).push({ kind: r.kind });
  const vaults = await vaultHistoryFor(client, [...forSaleRows.map((r: DomainValue) => r.name), ...(deed ? [deed.name] : [])]);
  const forSale = forSaleRows.map((r: DomainValue) => ({ street: r.name, district: r.district, districtName: districtName(r.district),
    building: buildingForDeed(r),
    price: Number(r.sale_price), sellerId: r.seller_id, seller: r.seller,
    renown: deedRenown(forHist.get(r.acct) || []), rank: deedRankOf(deedRenown(forHist.get(r.acct) || [])).name,
    vault: vaults.get(r.name) || null,
    neighborhood: (deedNeighborhoodOf(r.name, r.district, population) || {}).name || null }));
  const offerRows = (await client.query(
    `SELECT o.id, o.buyer_character, o.buyer_account, o.buyer_name, o.street_name_lc,
            o.district, o.amount, o.expires_at, d.name AS street_name, d.onchain_token_id
       FROM street_deed_offers o
       JOIN street_deeds d ON d.name_lc = o.street_name_lc
      WHERE o.status='open' AND o.expires_at > now()
        AND (d.onchain_token_id IS NULL OR o.buyer_character=$1 OR o.buyer_account=$2)
      ORDER BY o.amount DESC, o.created_at ASC
      LIMIT 50`,
    [ch.id, ch.account_id],
  )).rows;
  const offers = offerRows.map((o: DomainValue) => ({
    id: o.id,
    street: o.street_name,
    district: o.district,
    districtName: districtName(o.district),
    amount: Number(o.amount),
    buyerId: o.buyer_character,
    buyer: o.buyer_name,
    incoming: !!(deed && !o.onchain_token_id && deed.name_lc === o.street_name_lc),
    mine: o.buyer_character === ch.id || o.buyer_account === ch.account_id,
    expiresSeconds: Math.max(0, Math.ceil((new Date(o.expires_at).getTime() - now) / 1000)),
  }));
  const market = {
    minPrice: DEEDS.MARKET_MIN,
    listed: !!(deed && deed.sale_price != null),
    salePrice: deed && deed.sale_price != null ? Number(deed.sale_price) : null,
    canBuy: !deed,                          // one deed per account → only a deedless player buys
    forSale,
    offers,
  };
  const chain = {
    configured: !!(process.env.STREET_DEED_ADDRESS && process.env.CHAIN_ID),
    activationPending: !(process.env.STREET_DEED_ADDRESS && process.env.CHAIN_ID),
    minted: !!acct.minted, walletLinked: !!acct.wallet_address,
    extractPending: !!(deed && deed.onchain_token_id),
    tokenId: deed && deed.onchain_token_id ? deed.onchain_token_id : null,
    canExtract: !!(deed && !deed.onchain_token_id && deed.sale_price == null && acct.minted && acct.wallet_address
      && process.env.STREET_DEED_ADDRESS && process.env.CHAIN_ID),
  };
  const compoundSynergy = await compoundSynergyOf(client, ch.account_id);
  return {
    deed: deed ? { name: deed.name, district: deed.district, districtName: districtName(deed.district),
      issuanceKind: buildingForDeed(deed)?.issuanceKind || null,
      claimedAt: deed.claimed_at, building: buildingForDeed(deed), neighborhood: myHood ? myHood.name : null, frontier: myHood ? myHood.frontier : false,
      onChain: !!deed.onchain_token_id, vault: vaults.get(deed.name) || null } : null,
    renown, rank: deedRankOf(renown).name, ranks: DEEDS.RANKS,
    history, corner, compoundSynergy, market, offers, chain,
    rewards: {
      configured: deliveryKeeperReady(),
      targetReady: (await deedTargetRows(client)).some((d: DomainValue) => d.accountId === ch.account_id),
      allocations: (await client.query('SELECT ticker, SUM(units) AS allocated, SUM(delivered_units) AS delivered FROM stock_allocations WHERE account_id=$1 GROUP BY ticker', [ch.account_id])).rows.map((r: DomainValue) => ({
        ticker: r.ticker, allocated: Number(r.allocated), delivered: Number(r.delivered), pending: Math.max(0, Number(r.allocated) - Number(r.delivered)),
      })),
    },
    upgrades: await upgradeBoard(client, ch.account_id, { deedName: deed?.name }),
    city: { population, step, nextExpansionAt: nextAt, openNeighborhoods: totalOpen, totalNeighborhoods: totalHoods },
    districts: DISTRICTS.map((d: DomainValue) => ({ id: d.id, name: d.name, perk: d.perk, deeds: counts.get(d.id) || 0,
      neighborhoods: districtHoods[d.id] })),
    nameMin: DEEDS.NAME_MIN, nameMax: DEEDS.NAME_MAX,
    supply,
    discovery,
    canClaim: !deed && supply.remaining > 0 && supply.gameplay.remaining > 0 && discovery.canClaim,
  };
}

export async function collectCorner(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No working the corner from lockup.',
      safe: "Can't work the corner from a safehouse — it's a shield, not a bunker.",
      witpro: "Can't work the corner from witness protection — surface first.",
      hosp: 'No working the corner from a hospital bed.',
    },
  });
  const holds = Number((await client.query(
    `SELECT COUNT(*) c FROM street_deeds WHERE account_id=$1 OR (controller_account=$1 AND control_until > now())`,
    [ch.account_id])).rows[0].c);
  if (!holds) throw new GameError('no_corner', 'You work no corner — claim a street, or muscle in on somebody else\'s.');
  if (levelOf(Number(ch.respect)) < DEED_BENEFITS_MIN_LEVEL)
    throw new GameError('rookie', `Working a corner takes level ${DEED_BENEFITS_MIN_LEVEL} — the street is yours, the take isn't yet.`);
  const now = Date.now();
  const eligibleAt: DomainValue = await deedBenefitEligibilityAt(client, ch, now);
  const rows = (await client.query(
    `SELECT * FROM street_deeds WHERE (account_id=$1 OR (controller_account=$1 AND control_until > now()))
       AND onchain_token_id IS NULL ORDER BY account_id FOR UPDATE`, [ch.account_id])).rows;
  const compoundSynergy = await compoundSynergyOf(client, ch.account_id);
  const cornerMult = compoundSynergy.active ? compoundSynergy.cornerIncomeMult : 1;
  let total = 0; const collected: DomainValue[] = [];
  for (const d of rows) {
    if (deedController(d, now) !== ch.account_id) continue; // my own deed a rival currently holds → skip
    if (!d.corner_at) continue;
    const baseOwed = deedCornerOwed({ corner_at: new Date(Math.max(+eligibleAt, new Date(d.corner_at).getTime())) }, now);
    if (baseOwed <= 0) continue;
    const owed = d.account_id === ch.account_id && cornerMult > 1 ? Math.round(baseOwed * cornerMult) : baseOwed;
    ch.cash = Number(ch.cash) + owed;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: owed, reason: 'deed:corner' });
    await client.query('UPDATE street_deeds SET corner_at=now() WHERE account_id=$1', [d.account_id]);
    total += owed; collected.push({ name: d.name, district: d.district, owed });
  }
  if (total <= 0) {
    const seized = rows.find((d: DomainValue) => d.account_id === ch.account_id && deedController(d, now) !== ch.account_id);
    if (seized) {
      const left = Math.max(0, Math.ceil((new Date(seized.control_until).getTime() - now) / 1000));
      const hrs = Math.floor(left / 3600), mins = Math.ceil((left % 3600) / 60);
      const when = hrs ? `${hrs}h${mins ? ` ${mins}m` : ''}` : `${Math.max(1, mins)}m`;
      throw new GameError('seized',
        `Somebody else is running ${seized.name} — their hold lapses in ${when}. Take it back, or wait it out.`,
        { street: seized.name, district: seized.district, seizedForSeconds: left });
    }
    throw new GameError('nothing', 'No corner take to collect yet.');
  }
  try { await bumpMastery(client, h, ch, 'empire', 'deed_corner'); } catch { /* non-blocking trade XP */ }
  await h.track(client, ch.account_id, 'deed_corner', { total, deeds: collected.length, compoundSynergyMult: cornerMult });
  return { ok: true, total, collected, compoundSynergyMult: cornerMult };
}

export async function shakedownCorner(ch: CharacterRecord, targetCharacterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No street work from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', "Can't lean on a corner while you're to ground — a safehouse is a shield, not a bunker.");
  if (hospitalized(ch)) throw new GameError('hosp_self', 'No leaning on anyone from a hospital bed.');
  if (witproActive(ch)) throw new GameError('witpro', "Can't lean on a corner from witness protection.");
  const minimumLevel = Math.max(DEEDS.SHAKEDOWN_MIN_LVL, DEED_BENEFITS_MIN_LEVEL);
  if (levelOf(Number(ch.respect)) < minimumLevel)
    throw new GameError('rookie', `Muscling a corner takes level ${minimumLevel}.`);
  if (Number(ch.energy) < DEEDS.SHAKEDOWN_ENERGY) throw new GameError('energy', `Need ${DEEDS.SHAKEDOWN_ENERGY} energy for that.`);
  const target = (await client.query('SELECT account_id FROM characters WHERE id=$1 AND alive', [targetCharacterId])).rows[0];
  if (!target) throw new GameError('gone', 'No such mark.');
  const deed = (await client.query('SELECT * FROM street_deeds WHERE account_id=$1 FOR UPDATE', [target.account_id])).rows[0];
  if (!deed) throw new GameError('no_deed', "They don't hold a street.");
  if (deed.onchain_token_id) throw new GameError('onchain', "That street is on-chain — there's no corner to muscle until someone brings it back into the city.");
  if (String(ch.loc) !== String(deed.district))
    throw new GameError('district', 'You have to be on the block to lean on the corner.', { district: deed.district });
  const now = Date.now();
  const controller = deedController(deed, now);
  if (controller === ch.account_id) throw new GameError('own', 'You already run this corner.');
  if (deed.account_id === ch.account_id && controller === ch.account_id)
    throw new GameError('own', 'This corner is already yours.');
  const cornerCool = coolLeft(new Date(deed.shakedown_at).getTime() + DEEDS.SHAKEDOWN_CD_MS, now);
  if (cornerCool)
    throw new GameError('cooldown', `That corner just changed hands — let the dust settle for ${coolWait(cornerCool)}.`, { cooldownSeconds: cornerCool });
  const failKey = `deed_shake_fail:${ch.account_id}:${deed.account_id}`;
  const failRow = (await client.query('SELECT props FROM telemetry WHERE id=$1', [failKey])).rows[0];
  if (failRow?.props) {
    let failUntil = 0;
    try { failUntil = Number(JSON.parse(String(failRow.props))?.until || 0); } catch { failUntil = 0; }
    const selfCool = coolLeft(failUntil, now);
    if (selfCool)
      throw new GameError('cooldown', `You already bounced off that corner — regroup for ${coolWait(selfCool)}.`, { cooldownSeconds: selfCool });
  }
  const defenderRow = (await client.query(
    'SELECT id, muscle, cunning FROM characters WHERE account_id=$1 AND alive ORDER BY id LIMIT 1', [controller])).rows[0];
  const defender = defenderRow || { muscle: 10, cunning: 10 };
  const notifyTargetId = deed.account_id === ch.account_id ? defenderRow?.id : targetCharacterId;
  const equippedGear = Array.isArray(h.owned?.equippedGear) ? h.owned.equippedGear : activeGearOf(h.owned?.gear || [], ch.gear_loadout, 3);
  const atk = effStat(Number(ch.muscle), 'muscle', h.owned.assets, equippedGear)
    + effStat(Number(ch.cunning), 'cunning', h.owned.assets, equippedGear) * 0.5 + Math.random() * 25;
  const def = Number(defender.muscle) + Number(defender.cunning) * 0.5 + Math.random() * 25;
  const p = Math.max(DEEDS.SHAKE_MIN_P, Math.min(DEEDS.SHAKE_MAX_P,
    DEEDS.SHAKE_BASE_P + (atk - def) / DEEDS.SHAKE_STAT_SCALE));
  const pEff = process.env.DEEDS_SHAKE_P != null ? Number(process.env.DEEDS_SHAKE_P) : p; // TEST-ONLY roll knob
  const win = Math.random() < pEff;
  ch.energy = Number(ch.energy) - DEEDS.SHAKEDOWN_ENERGY;
  ch.heat = Math.min(100, Number(ch.heat || 0) + DEEDS.SHAKEDOWN_HEAT);
  await h.rngLog(client, ch.id, `deed_shakedown:${deed.account_id}`, Math.round(atk * 100) / 100, win ? 'win' : 'loss');
  if (!win) {
    await client.query(
      `INSERT INTO telemetry (id, account_id, event, props, at)
       VALUES ($1, $2, 'deed_shakedown_fail', $3, now())
       ON CONFLICT (id) DO UPDATE SET props=EXCLUDED.props, at=now()`,
      [failKey, ch.account_id, JSON.stringify({ deedAccount: deed.account_id, until: now + DEEDS.SHAKEDOWN_CD_MS })],
    );
    if (notifyTargetId) await h.notify(client, notifyTargetId, 'corner_defended', { from: ch.name, street: deed.name });
    return { ok: true, won: false, street: deed.name };
  }
  const reclaim = deed.account_id === ch.account_id;
  await client.query(
    'UPDATE street_deeds SET shakedown_at=now(), controller_account=$2, control_until=$3, corner_at=now() WHERE account_id=$1',
    [deed.account_id, reclaim ? null : ch.account_id, reclaim ? null : new Date(now + DEEDS.CONTROL_MS)]);
  await client.query('DELETE FROM telemetry WHERE id=$1', [failKey]);
  if (notifyTargetId) await h.notify(client, notifyTargetId, 'corner_seized', { from: ch.name, street: deed.name });
  await h.track(client, ch.account_id, 'deed_shakedown', { street: deed.name, reclaim });
  return { ok: true, won: true, street: deed.name, reclaim,
    controlHours: reclaim ? null : DEEDS.CONTROL_MS / 3600000 };
}

// ══════════ Phase 3 — THE SECONDARY MARKET (off-chain core) ══════════
export async function listDeed(ch: CharacterRecord, price: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No dealing from lockup.',
      safe: 'Step out of the safehouse to list a street.',
      witpro: 'Witness protection bars deed listings.',
      hosp: 'Recover from the hospital before listing a street.',
    },
  });
  const deed = (await client.query('SELECT * FROM street_deeds WHERE account_id=$1 FOR UPDATE', [ch.account_id])).rows[0];
  if (!deed) throw new GameError('no_deed', "You don't hold a street to sell.");
  if (deed.onchain_token_id) throw new GameError('onchain', "That street is on-chain — trade the NFT on a marketplace, or re-import it first.");
  const p = Math.floor(Number(price) || 0);
  if (!Number.isFinite(p) || p < DEEDS.MARKET_MIN)
    throw new GameError('min_price', `The floor for a street is ${usd(DEEDS.MARKET_MIN)}.`);
  if (p > SAFE_STORED) throw new GameError('max_price', 'Name a real price.');
  await client.query('UPDATE street_deeds SET sale_price=$2 WHERE account_id=$1', [ch.account_id, p]);
  return { ok: true, name: deed.name, price: p };
}
export async function unlistDeed(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No dealing from lockup.',
      safe: 'Step out of the safehouse to unlist a street.',
      witpro: 'Witness protection bars deed changes.',
      hosp: 'Recover from the hospital before unlisting a street.',
    },
  });
  const deed = await loadDeed(client, ch.account_id);
  if (!deed) throw new GameError('no_deed', "You don't hold a street.");
  if (deed.sale_price == null) throw new GameError('not_listed', "It's not for sale.");
  await client.query('UPDATE street_deeds SET sale_price=NULL WHERE account_id=$1', [ch.account_id]);
  return { ok: true, street: deed.name, listed: false };
}
export async function deedVaultRecord(client: PoolClientLike, ch: CharacterRecord, sellerCharacterId: DomainValue) {
  const seller = (await client.query('SELECT account_id, name FROM characters WHERE id=$1', [String(sellerCharacterId)])).rows[0];
  if (!seller) throw new GameError('gone', 'That street has no living steward.');
  const deed = (await client.query('SELECT name, sale_price FROM street_deeds WHERE account_id=$1', [seller.account_id])).rows[0];
  if (!deed) throw new GameError('no_deed', "They don't hold a street.");
  const vault = (await vaultHistoryFor(client, [deed.name])).get(deed.name) || null;
  return { street: deed.name, seller: seller.name,
    price: deed.sale_price == null ? null : Number(deed.sale_price), vault };
}
export async function deedVaultLive(street: DomainValue) {
  return vaultLiveBalances(street).catch(() => ({ live: false, holds: [] }));
}

export async function buyDeed(buyer: DomainValue, seller: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(buyer, {
    msgs: {
      jailed: 'No dealing from lockup.',
      safe: 'Step out of the safehouse to buy a street.',
      witpro: 'Witness protection bars deed purchases.',
      hosp: 'Recover from the hospital before buying a street.',
    },
  });
  if (buyer.account_id === seller.account_id) throw new GameError('own', "That's your own street.");
  if (await loadDeed(client, buyer.account_id)) throw new GameError('have_deed', 'You already hold a street — sell it before buying another.');
  const deed = (await client.query('SELECT * FROM street_deeds WHERE account_id=$1 FOR UPDATE', [seller.account_id])).rows[0];
  if (!deed || deed.sale_price == null) throw new GameError('not_listed', "That street isn't for sale.");
  if (deed.onchain_token_id) throw new GameError('onchain', "That street is going on-chain — it can't change hands in the city until it comes back.");
  const price = Number(deed.sale_price);
  if (Number(buyer.cash) < price) throw new GameError('cash', `That street runs ${usd(price)}.`);
  const fee = Math.ceil(price * DEEDS.SALE_FEE_BPS / 10000), tax = Math.ceil(price * DEEDS.SALE_TAX_BPS / 10000);
  const net = price - fee - tax;
  buyer.cash = Number(buyer.cash) - price;
  seller.cash = Number(seller.cash) + net;
  await h.ledger(client, { characterId: buyer.id, currency: 'cash', amount: -price, reason: 'deed:sale', counterparty: seller.id });
  await h.ledger(client, { characterId: seller.id, currency: 'cash', amount: net, reason: 'deed:sale', counterparty: buyer.id });
  await client.query(`UPDATE city_home_activities SET status='closed',close_reason='ownership_changed',closed_at=now()
    WHERE home_key=$1 AND authority_token=$2 AND status='open'`, [deed.name_lc, deed.home_authority_token]);
  await client.query(
    `DELETE FROM city_home_prep_buffs
      WHERE activity_id IN (
        SELECT id FROM city_home_activities WHERE home_key=$1 AND authority_token=$2
      )`,
    [deed.name_lc, deed.home_authority_token],
  );
  await client.query(
    `UPDATE street_deeds SET account_id=$2, sale_price=NULL, controller_account=NULL, control_until=NULL, corner_at=now(), ownership_since_day=$3,
       home_authority_token=$4 WHERE account_id=$1`, [seller.account_id, buyer.account_id, dayOf() + 1, crypto.randomUUID()]);
  await client.query('UPDATE street_deed_history SET account_id=$2 WHERE account_id=$1', [seller.account_id, buyer.account_id]);
  const openBuyerOffers = (await client.query(
    "SELECT id, amount FROM street_deed_offers WHERE buyer_character=$1 AND status='open' FOR UPDATE",
    [buyer.id],
  )).rows;
  for (const o of openBuyerOffers) {
    const refundAmt = Number(o.amount || 0);
    await client.query("UPDATE street_deed_offers SET status='cancelled' WHERE id=$1", [o.id]);
    if (refundAmt > 0) {
      buyer.cash = Number(buyer.cash) + refundAmt;
      await h.ledger(client, { characterId: buyer.id, currency: 'cash', amount: refundAmt, reason: 'deed:offer:refund' });
    }
  }
  await recordDeedEvent(client, buyer.account_id, 'sold', `${seller.name} sold the street to ${buyer.name} for $${price.toLocaleString()}`);
  await h.notify(client, seller.id, 'deed_sold', { street: deed.name, to: buyer.name, price });
  await h.track(client, buyer.account_id, 'deed_buy', { street: deed.name, price });
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
  return { ok: true, street: deed.name, price, net };
}

const DEED_OFFER_TTL_MS = 7 * 86400 * 1000;

export async function postDeedOffer(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No dealing from lockup.',
      safe: 'Step out of the safehouse to make a property bid.',
      witpro: 'Witness protection bars property bids.',
      hosp: 'Recover from the hospital before making a property bid.',
    },
  });
  if (await loadDeed(client, ch.account_id))
    throw new GameError('have_deed', 'You already hold a street — sell it before bidding on another.');
  const rawName = String(body?.streetName ?? body?.street ?? body?.name ?? '').replace(/\s+/g, ' ').trim();
  if (!rawName) throw new GameError('no_deed', 'Name the street you want to bid on.');
  const nameLc = rawName.toLowerCase();
  const deed = (await client.query('SELECT * FROM street_deeds WHERE name_lc=$1 FOR UPDATE', [nameLc])).rows[0];
  if (!deed) throw new GameError('no_deed', 'No such street is on the city register.');
  if (deed.account_id === ch.account_id) throw new GameError('own', "That's your own street.");
  if (deed.onchain_token_id)
    throw new GameError('onchain', 'That street is on-chain — trade the NFT on a marketplace, or wait until it returns to the city.');
  const amt = Math.floor(Number(body?.amount));
  if (!Number.isFinite(amt) || amt < DEEDS.MARKET_MIN)
    throw new GameError('min_price', `The floor for a street offer is ${usd(DEEDS.MARKET_MIN)}.`);
  if (amt > SAFE_STORED) throw new GameError('max_price', 'Name a real price.');

  const priorRows = (await client.query(
    "SELECT id, amount FROM street_deed_offers WHERE buyer_character=$1 AND street_name_lc=$2 AND status='open' FOR UPDATE",
    [ch.id, nameLc],
  )).rows;
  const priorSum = priorRows.reduce((s: number, r: DomainValue) => s + Number(r.amount), 0);
  if (Number(ch.cash) + priorSum < amt) throw new GameError('cash', `That offer runs ${usd(amt)}.`);
  for (const old of priorRows) {
    const oldAmt = Number(old.amount);
    await client.query("UPDATE street_deed_offers SET status='cancelled' WHERE id=$1", [old.id]);
    if (oldAmt > 0) {
      ch.cash = Number(ch.cash) + oldAmt;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: oldAmt, reason: 'deed:offer:refund' });
    }
  }

  ch.cash = Number(ch.cash) - amt;
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + DEED_OFFER_TTL_MS);
  await client.query(
    `INSERT INTO street_deed_offers (id, buyer_character, buyer_account, buyer_name, street_name_lc, district, amount, status, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'open',$8)`,
    [id, ch.id, ch.account_id, ch.name, deed.name_lc, deed.district, amt, expiresAt],
  );
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -amt, reason: 'deed:offer:post' });
  const steward = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [deed.account_id])).rows[0];
  if (steward) {
    await h.notify(client, steward.id, 'deed_offer', { offerId: id, street: deed.name, from: ch.name, amount: amt });
  }
  return { ok: true, op: 'deed_offer_post', id, street: deed.name, district: deed.district, amount: amt, expiresAt };
}

export async function cancelDeedOffer(ch: CharacterRecord, offerId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No pulling property bids from lockup.',
      safe: 'Step out of the safehouse to pull a property bid.',
      witpro: 'Witness protection bars pulling property bids.',
      hosp: 'Recover from the hospital before pulling a property bid.',
    },
  });
  const offer = (await client.query(
    "SELECT * FROM street_deed_offers WHERE id=$1 AND status='open' FOR UPDATE",
    [String(offerId || '')],
  )).rows[0];
  if (!offer) throw new GameError('gone', 'That offer is no longer open.');
  if (offer.buyer_character !== ch.id && offer.buyer_account !== ch.account_id)
    throw new GameError('not_yours', 'Only the bidder can pull that offer.');
  const amt = Number(offer.amount);
  await client.query("UPDATE street_deed_offers SET status='cancelled' WHERE id=$1", [offer.id]);
  if (amt > 0) {
    if (offer.buyer_character === ch.id) {
      ch.cash = Number(ch.cash) + amt;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: amt, reason: 'deed:offer:refund' });
    } else {
      const liv = (await client.query('SELECT id, alive FROM characters WHERE id=$1 FOR UPDATE', [offer.buyer_character])).rows[0];
      if (liv && liv.alive) {
        await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [liv.id, amt]);
        await h.ledger(client, { characterId: liv.id, currency: 'cash', amount: amt, reason: 'deed:offer:refund' });
      } else {
        await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [amt]);
        await h.ledger(client, { characterId: null, currency: 'cash', amount: -amt, reason: 'deed:offer:death' });
      }
    }
  }
  return { ok: true, op: 'deed_offer_cancel', id: offer.id, refunded: amt };
}

export async function acceptDeedOffer(
  ch: CharacterRecord,
  offerId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  lockedBuyer: CharacterRecord | null = null,
) {
  assertStreetActor(ch, {
    msgs: {
      jailed: 'No dealing from lockup.',
      safe: 'Step out of the safehouse to close a deed sale.',
      witpro: 'Witness protection bars deed sales.',
      hosp: 'Recover from the hospital before closing a deed sale.',
    },
  });
  const preOffer = (await client.query(
    "SELECT id, buyer_character, buyer_account, street_name_lc FROM street_deed_offers WHERE id=$1 AND status='open'",
    [String(offerId || '')],
  )).rows[0];
  if (!preOffer) throw new GameError('gone', 'That offer is no longer open.');
  if (preOffer.buyer_account === ch.account_id || preOffer.buyer_character === ch.id)
    throw new GameError('own', "That's your own offer.");

  // Canonical lock order: characters -> street_deeds -> street_deed_offers
  const buyer = (lockedBuyer && lockedBuyer.id === preOffer.buyer_character)
    ? lockedBuyer
    : (await client.query(
        'SELECT id, account_id, name, alive FROM characters WHERE id=$1 FOR UPDATE',
        [preOffer.buyer_character],
      )).rows[0];
  if (!buyer || !buyer.alive) throw new GameError('gone', 'The bidder is no longer among the living.');
  if (await isBleedingOut(client, buyer.id))
    throw new GameError('bleeding', 'That bidder is bleeding out — the deal cannot close right now.');

  const deed = (await client.query('SELECT * FROM street_deeds WHERE account_id=$1 FOR UPDATE', [ch.account_id])).rows[0];
  if (!deed || deed.name_lc !== preOffer.street_name_lc)
    throw new GameError('not_yours', "You don't hold the deed to that street.");
  if (deed.onchain_token_id)
    throw new GameError('onchain', "That street is going on-chain — it can't change hands in the city until it comes back.");

  const offer = (await client.query(
    "SELECT * FROM street_deed_offers WHERE id=$1 AND status='open' FOR UPDATE",
    [String(offerId || '')],
  )).rows[0];
  if (!offer) throw new GameError('gone', 'That offer is no longer open.');
  if (new Date(offer.expires_at).getTime() <= Date.now())
    throw new GameError('expired', 'That offer has expired.');
  if (offer.buyer_character !== buyer.id || deed.name_lc !== offer.street_name_lc)
    throw new GameError('gone', 'That offer is no longer valid.');
  if (await loadDeed(client, buyer.account_id))
    throw new GameError('have_deed', 'That bidder already holds a street.');

  const price = Number(offer.amount);
  const fee = Math.ceil(price * DEEDS.SALE_FEE_BPS / 10000);
  const tax = Math.ceil(price * DEEDS.SALE_TAX_BPS / 10000);
  const take = fee + tax;
  const net = price - take;

  await client.query("UPDATE street_deed_offers SET status='accepted' WHERE id=$1", [offer.id]);
  ch.cash = Number(ch.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: net, reason: 'deed:offer:pay', counterparty: buyer.id });
  if (take > 0) {
    await h.ledger(client, { characterId: null, currency: 'cash', amount: -take, reason: 'deed:offer:take', counterparty: ch.id });
  }

  await client.query(
    `UPDATE city_home_activities SET status='closed', close_reason='ownership_changed', closed_at=now()
      WHERE home_key=$1 AND authority_token=$2 AND status='open'`,
    [deed.name_lc, deed.home_authority_token],
  );
  await client.query(
    `DELETE FROM city_home_prep_buffs
      WHERE activity_id IN (
        SELECT id FROM city_home_activities WHERE home_key=$1 AND authority_token=$2
      )`,
    [deed.name_lc, deed.home_authority_token],
  );
  await client.query(
    `UPDATE street_deeds SET account_id=$2, sale_price=NULL, controller_account=NULL, control_until=NULL,
            corner_at=now(), ownership_since_day=$3, home_authority_token=$4
      WHERE account_id=$1`,
    [ch.account_id, buyer.account_id, dayOf() + 1, crypto.randomUUID()],
  );
  await client.query('UPDATE street_deed_history SET account_id=$2 WHERE account_id=$1', [ch.account_id, buyer.account_id]);
  await recordDeedEvent(client, buyer.account_id, 'sold', `${ch.name} accepted ${buyer.name}'s offer of $${price.toLocaleString()}`);

  const otherOffers = (await client.query(
    "SELECT id, amount FROM street_deed_offers WHERE buyer_character=$1 AND status='open' AND id<>$2 FOR UPDATE",
    [buyer.id, offer.id],
  )).rows;
  for (const o of otherOffers) {
    const refundAmt = Number(o.amount);
    await client.query("UPDATE street_deed_offers SET status='cancelled' WHERE id=$1", [o.id]);
    if (refundAmt > 0) {
      if (lockedBuyer && lockedBuyer.id === buyer.id) {
        lockedBuyer.cash = Number(lockedBuyer.cash) + refundAmt;
      } else {
        await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [buyer.id, refundAmt]);
      }
      await h.ledger(client, { characterId: buyer.id, currency: 'cash', amount: refundAmt, reason: 'deed:offer:refund' });
    }
  }

  await h.notify(client, buyer.id, 'deed_sold', { street: deed.name, from: ch.name, to: buyer.name, price });
  await h.track(client, buyer.account_id, 'deed_buy', { street: deed.name, price });
  if (tax > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
  }
  return { ok: true, op: 'deed_offer_accept', id: offer.id, street: deed.name, buyer: buyer.name, price, net };
}

export async function sweepExpiredDeedOffers(pool: DbPool) {
  const due = (await pool.query(
    "SELECT id, buyer_character FROM street_deed_offers WHERE status='open' AND expires_at <= now() ORDER BY created_at ASC LIMIT 50",
  )).rows;
  let swept = 0, refunded = 0;
  for (const row of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Canonical lock order: characters -> street_deed_offers
      const buyer = (await client.query(
        'SELECT id, alive FROM characters WHERE id=$1 FOR UPDATE',
        [row.buyer_character],
      )).rows[0];
      const offer = (await client.query(
        "SELECT * FROM street_deed_offers WHERE id=$1 AND status='open' AND expires_at <= now() FOR UPDATE",
        [row.id],
      )).rows[0];
      if (!offer) { await client.query('COMMIT'); continue; }
      const amt = Number(offer.amount);
      await client.query("UPDATE street_deed_offers SET status='expired' WHERE id=$1", [offer.id]);
      if (amt > 0) {
        if (buyer && buyer.alive) {
          await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [buyer.id, amt]);
          await ledger(client, { characterId: buyer.id, currency: 'cash', amount: amt, reason: 'deed:offer:refund' });
          refunded += amt;
        } else {
          await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [amt]);
          await ledger(client, { characterId: null, currency: 'cash', amount: -amt, reason: 'deed:offer:death' });
        }
      }
      await client.query('COMMIT');
      swept++;
    } catch (e: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[sweepExpiredDeedOffers]', row.id, e?.message || e);
    } finally { client.release(); }
  }
  return { swept, refunded };
}

// ══════════ THE ON-CHAIN NFT — the block plate (image) + the legend page (external_url) ══════════

export async function deedByToken(pool: DbPool, tokenId: DomainValue) {
  const d = (await pool.query('SELECT account_id, name, district, building_id FROM street_deeds WHERE onchain_token_id=$1', [String(tokenId)])).rows[0];
  if (!d) return null;
  const allHist = (await pool.query('SELECT kind, detail, at FROM street_deed_history WHERE account_id=$1 ORDER BY at DESC', [d.account_id])).rows;
  const renown = deedRenown(allHist);
  return { name: d.name, district: d.district, districtName: districtName(d.district),
    building: buildingForDeed(d),
    renown, rank: deedRankOf(renown).name,
    history: allHist.slice(0, DEEDS.HISTORY_MAX).map((r: DomainValue) => ({ kind: r.kind, detail: r.detail || '', at: r.at })) };
}

const esc = (s: DomainValue) => String(s == null ? '' : s).replace(/[<>&"']/g, (c: DomainValue) =>
  (({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' } as DomainValue)[c]));

export function deedPlateSvg({ name, district, districtName: dn, rank }: DomainValue = {}) {
  const painted = paintedDeedSvg({ name, district, districtName: dn, rank });
  if (painted) return painted;
  const nm = esc(String(name || 'A Street of the City'));
  const dist = esc(String(dn || district || ''));
  const rk = esc(String(rank || ''));
  let h = 2166136261 >>> 0;
  for (const c of String(name || '')) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  const hue = h % 360;
  const long = nm.length > 16;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000" viewBox="0 0 1000 1000">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#0c0b0d"/><stop offset="1" stop-color="#17141a"/>
    </linearGradient>
    <linearGradient id="sign" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="hsl(${hue},42%,26%)"/><stop offset="1" stop-color="hsl(${hue},46%,18%)"/>
    </linearGradient>
    <filter id="soft"><feGaussianBlur stdDeviation="7"/></filter>
  </defs>
  <rect width="1000" height="1000" fill="url(#bg)"/>
  <!-- a low skyline silhouette -->
  <g fill="#000" opacity="0.55">
    <rect x="0" y="820" width="120" height="180"/><rect x="130" y="760" width="90" height="240"/>
    <rect x="235" y="800" width="70" height="200"/><rect x="320" y="700" width="110" height="300"/>
    <rect x="450" y="780" width="80" height="220"/><rect x="545" y="720" width="130" height="280"/>
    <rect x="690" y="800" width="70" height="200"/><rect x="775" y="750" width="100" height="250"/>
    <rect x="885" y="810" width="115" height="190"/>
  </g>
  <!-- the sign post -->
  <rect x="486" y="470" width="28" height="360" rx="6" fill="#2a2530"/>
  <rect x="493" y="470" width="6" height="360" fill="#3a3442"/>
  <!-- the street-name sign -->
  <g transform="translate(500,300)">
    <rect x="-430" y="-70" width="860" height="150" rx="14" fill="url(#sign)" stroke="hsl(${hue},50%,40%)" stroke-width="3"/>
    <rect x="-418" y="-58" width="836" height="126" rx="10" fill="none" stroke="#ffffff" stroke-opacity="0.22" stroke-width="2"/>
    <text x="0" y="12" text-anchor="middle" fill="#f4f1ea" font-family="Georgia,'Times New Roman',serif"
      font-weight="700" font-size="${long ? 62 : 78}" letter-spacing="2" style="text-transform:uppercase">${nm}</text>
  </g>
  <!-- district + rank plaque -->
  <text x="500" y="470" text-anchor="middle" fill="hsl(${hue},30%,66%)" font-family="Georgia,serif"
    font-size="34" letter-spacing="6" style="text-transform:uppercase">${dist}</text>
  ${rk ? `<text x="500" y="700" text-anchor="middle" fill="#8a8290" font-family="Georgia,serif" font-size="30" letter-spacing="3" style="font-style:italic">${rk}</text>` : ''}
  <!-- the house mark -->
  <text x="500" y="930" text-anchor="middle" fill="#6a6472" font-family="Georgia,serif" font-size="26"
    letter-spacing="10">OMERTÀ · STREET DEED</text>
</svg>`;
}

export function deedPage(deed: DomainValue, { gameUrl }: DomainValue = {}) {
  const url = String(gameUrl || 'https://www.omerta.fun');
  if (!deed) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>A Street of OMERTÀ</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;background:radial-gradient(circle at 20% 0%,#16241d 0%,#0b0e0d 55%,#070908 100%);color:#e9e4d5;font-family:Georgia,serif}main{width:min(100%,560px);padding:32px 24px;background:#131816;border:1px solid #4d5e55;border-top:3px solid #cda653;text-align:center;box-shadow:0 18px 40px rgba(0,0,0,.55)}.kicker{margin:0 0 10px;color:#7ef29a;font:700 12px/1.4 ui-monospace,monospace;letter-spacing:.16em;text-transform:uppercase}h1{margin:0 0 12px;color:#f3ecd8;letter-spacing:.04em}p{color:#c9c0b1;line-height:1.6}a{display:inline-flex;align-items:center;min-height:44px;margin-top:12px;padding:0 18px;border:1px solid #f0cf88;background:linear-gradient(180deg,#e0bd72,#b88c3a);color:#110d07;font:700 13px/1 ui-monospace,monospace;letter-spacing:.08em;text-decoration:none;text-transform:uppercase}a:focus-visible{outline:2px solid #7ef29a;outline-offset:4px}</style></head>
<body><main><p class="kicker">OMERTÀ · DEED RECORD</p><h1>A Street of OMERTÀ</h1><p>This deed has no current on-chain record.</p>
<p><a href="${esc(url)}">Enter the city →</a></p></main></body></html>`;
  }
  const rows = (deed.history || []).slice(0, 20).map((e: DomainValue) =>
    `<li><b>${esc(e.kind)}</b><span>${esc(e.detail || '')}</span></li>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(deed.name)} · OMERTÀ</title>
<meta property="og:title" content="${esc(deed.name)} · a Street of OMERTÀ">
<meta property="og:description" content="${esc(deed.districtName || deed.district)} · ${esc(deed.rank)}. Property with a history.">
<style>*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 18% 0%,#16241d 0%,#0b0e0d 55%,#070908 100%);color:#e9e4d5;font-family:Georgia,serif;padding:28px 16px 56px}main{max-width:740px;margin:0 auto;padding:24px;background:#131816;border:1px solid #4d5e55;border-top:3px solid #cda653;box-shadow:0 18px 40px rgba(0,0,0,.55)}.deed-art{max-width:620px;margin:0 auto 24px;line-height:0;border:1px solid #3c4a43;background:#0b0e0d;padding:8px}.deed-art svg{display:block;width:100%;height:auto}.deed-head{text-align:center;border-bottom:1px solid #313d37;padding-bottom:20px;margin-bottom:20px}.kicker{margin:0 0 8px;color:#7ef29a;font:700 11px/1.4 ui-monospace,monospace;letter-spacing:.16em;text-transform:uppercase}.deed-head h1{color:#f3ecd8;letter-spacing:2px;text-transform:uppercase;margin:0;font-size:clamp(26px,5vw,38px)}.deed-dist{color:#e0bd72;font:600 13px/1.5 ui-monospace,monospace;letter-spacing:3px;text-transform:uppercase;margin:8px 0 4px}.deed-rank{color:#c9c0b1;font-style:italic;margin:0}h2{color:#e0bd72;font:700 13px/1.4 ui-monospace,monospace;letter-spacing:2px;text-transform:uppercase;margin:0 0 12px}ul{list-style:none;padding:0;margin:0;border-top:1px solid #2b3530}li{display:flex;flex-wrap:wrap;gap:8px;padding:10px 4px;border-bottom:1px solid #2b3530;color:#d6d0c2;line-height:1.5}li b{color:#7ef29a;font:700 12px/1.5 ui-monospace,monospace;text-transform:uppercase}.cta{text-align:center;margin-top:28px}.cta a{display:inline-flex;align-items:center;min-height:44px;padding:0 20px;border:1px solid #f0cf88;background:linear-gradient(180deg,#e0bd72,#b88c3a);color:#110d07;font:700 13px/1 ui-monospace,monospace;letter-spacing:2px;text-decoration:none;text-transform:uppercase}.cta a:focus-visible{outline:2px solid #7ef29a;outline-offset:4px}.foot{text-align:center;color:#9ea9a2;font-size:13px;margin:18px 0 0}</style></head>
<body><main>
<div class="deed-art">${deedPlateSvg(deed)}</div>
<div class="deed-head">
  <p class="kicker">OMERTÀ · STREET DEED CASE FILE</p>
  <h1>${esc(deed.name)}</h1>
  <p class="deed-dist">${esc(deed.districtName || deed.district)}</p>
  <p class="deed-rank">${esc(deed.rank)}</p>
</div>
<h2>This block's history</h2>
<ul>${rows || '<li><span>Nothing has happened here yet.</span></li>'}</ul>
<p class="cta"><a href="${esc(url)}">ENTER THE CITY →</a></p>
<p class="foot">Players write this street's history. Buyers and sellers set the deed's price.</p>
</main></body></html>`;
}

export async function greatStreetsLeaderboard(pool: DbPool) {
  const deeds = (await pool.query(
    `SELECT d.account_id, d.name, d.district, c.name AS steward FROM street_deeds d
       JOIN account_persistent ap ON ap.account_id = d.account_id AND NOT ap.agent_flag
       JOIN characters c ON c.account_id = d.account_id AND c.alive AND NOT c.is_npc`)).rows;
  const hist = new Map<DomainValue, DomainValue>();
  for (const r of (await pool.query('SELECT account_id, kind FROM street_deed_history')).rows)
    (hist.get(r.account_id) || hist.set(r.account_id, []).get(r.account_id)).push({ kind: r.kind });
  const ranked = deeds.map((d: DomainValue) => {
    const renown = deedRenown(hist.get(d.account_id) || []);
    return { name: d.name, district: d.district, districtName: districtName(d.district),
      steward: d.steward, renown, rank: deedRankOf(renown).name };
  }).sort((a: DomainValue, b: DomainValue) => b.renown - a.renown || String(a.name).localeCompare(String(b.name))).slice(0, 15);
  return { streets: ranked.map((s: DomainValue, i: DomainValue) => ({ pos: i + 1, ...s })) };
}
