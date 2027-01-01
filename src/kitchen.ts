import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// M4 — THE KITCHEN (§7.10, §5.3). Fictional period product lines; an economy of
import crypto from 'node:crypto';
import { GameError, bumpFamilyTask, characterStatPerks, effectiveStat, skillMult, trunkCap, bumpMastery, masteryFx } from './game.ts';
import {
  DRUGS, KITCHENS, TRADE_RANKS, CONSTANTS, M4, COMMISSION, SKILLS, KITCHEN,
  drugOf, kitchenOf, tradeRankIdx, cityEventOf, dayOf, priceBlock,
  makingsPriceOf, demandOf, crewWageOwed, crewRehireDebt, crewCold, HONOR,
  labModuleCost, kingpinRankOf, seasonModOf, pathFx, pathAdd , jailed, hospitalized, safeHoused, witproActive, usd, art,
  REGIMEN, disciplineLvlOf, PACING, diaryPerksOf, hasMasteryUnlock, hasTriadSynergy } from './rules.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { activeDecree, activeOrdinance } from './commission.ts';
import { logCollect } from './collection.ts';
import { consumeStreetActionCooldown } from './actioncooldown.ts';
import { ensureWeeklyBulletinSnapshot } from './bulletin.ts';
import { estateBonusesOf } from './estate.ts';

const uid = () => crypto.randomUUID();

function parseStrictInt(raw: unknown, code: string, msg: string): number {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw)) return raw;
    throw new GameError(code, msg);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  throw new GameError(code, msg);
}

const crewPaidThrough = (ch: CharacterRecord, crew: DomainValue, owed: DomainValue, now: DomainValue) => {
  const elapsed = Math.min(Math.max(0, now - new Date(ch.crew_paid_at).getTime()), M4.CREW_WAGE_CAP_MS);
  const paidMs = Math.floor(owed * 3600000 / (crew * M4.CREW_WAGE_PER_HR));
  return new Date(Math.min(now, now - elapsed + paidMs));
};

async function takeHouse(client: PoolClientLike, tax: DomainValue) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}

// ── THE SUPPLIER — makings (§5.3): price drifts ±25% per 4h block, rank-gated ──
const MAX_MAKINGS_QTY = 2147483647;

export async function buyMakings(ch: CharacterRecord, drugId: DomainValue, qty: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No calling the Supplier from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before calling the Supplier.");
  if (safeHoused(ch)) throw new GameError('safe', "No buying makings while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No buying makings under witness protection.');
  const d = drugOf(drugId);
  if (!d) throw new GameError('bad_drug', 'No such line.');
  const n = parseStrictInt(qty, 'amount', 'Quantity must be a positive whole number.');
  if (n <= 0) {
    throw new GameError('amount', 'Quantity must be a positive whole number.');
  }
  const curHave = Number(h.owned.makings[drugId] || 0);
  if (n > MAX_MAKINGS_QTY || curHave + n > MAX_MAKINGS_QTY) {
    throw new GameError('amount', 'Makings shelf capacity exceeded.');
  }
  if (tradeRankIdx(Number(ch.trade_rep || 0)) < d.unlock)
    throw new GameError('rank', `The Supplier doesn't show ${d.name} to ${art(TRADE_RANKS[tradeRankIdx(Number(ch.trade_rep || 0))].name, 'a')}. Move more product first.`);
  const pulseRow = (await client.query(
    'SELECT contraband_landed FROM district_pulse WHERE district=$1 AND price_block=$2',
    ['docks', priceBlock()],
  )).rows[0];
  const contrabandSurge = Number(pulseRow?.contraband_landed || 0) >= 2;
  const unit = Math.max(1, Math.round(makingsPriceOf(drugId) * (cityEventOf(dayOf()).mkMult || 1) * (contrabandSurge ? 0.9 : 1)));
  const cost = unit * n;
  if (!Number.isSafeInteger(cost)) throw new GameError('amount', 'Quantity is too large.');
  if (Number(ch.cash) < cost) throw new GameError('cash', `${n} units of makings run ${usd(cost)} right now.`);
  ch.cash = Number(ch.cash) - cost;
  h.owned.makings[drugId] = curHave + n;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: `makings:${drugId}` });
  return { ok: true, op: 'makings', drug: drugId, name: d.name, unit, qty: n, cost, ...(contrabandSurge ? { contrabandSurgeDiscount: true } : {}) };
}

// ── LAB LADDER (§5.3): sequential tiers; the top two burn $OMR ──
export async function upgradeLab(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No fitting out a Kitchen from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before fitting out the Kitchen.");
  if (safeHoused(ch)) throw new GameError('safe', "No expanding the Kitchen while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No expanding the Kitchen under witness protection.');
  const curIdx = ch.lab ? KITCHENS.findIndex((k: DomainValue) => k.id === ch.lab) : -1;
  const next = KITCHENS[curIdx + 1];
  if (!next) throw new GameError('maxed', 'The Cathedral is as high as chemistry goes.');
  if (Number(ch.cash) < next.cost) throw new GameError('cash', `${art(next.name, 'The')} runs ${usd(next.cost)}.`);
  if (Number(h.acct.omr) < (next.omr || 0)) throw new GameError('omr', `${art(next.name, 'The')} also takes ${next.omr} $OMR.`);
  ch.cash = Number(ch.cash) - next.cost;
  ch.lab = next.id;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -next.cost, reason: `lab:${next.id}` });
  if (next.omr > 0) {
    h.acct.omr = Number(h.acct.omr) - next.omr;
    await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: -next.omr, reason: `lab:${next.id}` });
  }
  return { ok: true, lab: next.id, name: next.name, cap: next.cap, cost: next.cost, omr: next.omr || 0 };
}

async function consumeSmuggledPrecursor(client: PoolClientLike, accountId: DomainValue) {
  if (!accountId) return false;
  const upd = await client.query(
    `UPDATE account_persistent
        SET smuggled_precursors = smuggled_precursors - 1
      WHERE account_id=$1 AND COALESCE(smuggled_precursors, 0) > 0
      RETURNING smuggled_precursors`,
    [accountId],
  );
  return Boolean(upd.rowCount);
}

// ── COOK (§7.10): rank-gated, batch cap by kitchen, 1 📦/20 units, prod = demo×12 ──
export async function cook(ch: CharacterRecord, drugId: DomainValue, qty: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'Nothing cooks while you\'re in county.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — nothing cooks while you're in a bed.");
  if (safeHoused(ch)) throw new GameError('safe', "No firing up the Kitchen while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No cooking under witness protection.');
  const k = kitchenOf(ch.lab);
  if (!k) throw new GameError('no_lab', 'You need a Kitchen first — even a bathtub.');
  if (h.owned.batch) throw new GameError('cooking', "The Kitchen's already working. One batch at a time.");
  const d = drugOf(drugId);
  if (!d) throw new GameError('bad_drug', 'No such line.');
  if (tradeRankIdx(Number(ch.trade_rep || 0)) < d.unlock)
    throw new GameError('rank', `You don't have the standing to move ${d.name} yet.`);
  const have = h.owned.makings[drugId] || 0;
  if (have < 1) throw new GameError('makings', `No ${d.name} makings on the shelf. See The Supplier.`);
  const cap = Math.floor(k.cap * (1 + Number(ch.lab_yield || 0) * KITCHEN.MODULES.yield.step));
  let requested = cap;
  if (qty !== undefined && qty !== null && qty !== '') {
    const parsed = parseStrictInt(qty, 'qty', 'Batch quantity must be a positive whole number.');
    if (parsed <= 0) {
      throw new GameError('qty', 'Batch quantity must be a positive whole number.');
    }
    requested = parsed;
  }
  const n = Math.max(1, Math.min(requested, cap, have));
  const crates = Math.ceil(n / M4.BATCH_CRATE_UNITS);
  if ((Number(ch.cb) || 0) < crates) throw new GameError('cb', `Packaging a batch of ${n} takes ${crates} crate${crates === 1 ? '' : 's'}.`);
  ch.cb = Number(ch.cb) - crates;
  h.owned.makings[drugId] = have - n;
  await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: -crates, reason: `cook:${drugId}` });
  const tierCookScale = ({ bathtub: 4 / 12, cellar: 6 / 12, basement: 8 / 12, facility: 10 / 12, cathedral: 1 } as Record<string, number>)[k.id] ?? 1;
  const doneAt = new Date(Date.now() + Math.max(60000, Math.round(k.mins * CONSTANTS.COOK_MULT * tierCookScale * masteryFx(h, 'chemistry') * pathFx(ch, 'cookTime')) * 60 * 1000));
  const smuggledBonus = await consumeSmuggledPrecursor(client, ch.account_id);
  const estate = ch.account_id ? await estateBonusesOf(client, String(ch.account_id)) : null;
  const wineCellarMult = estate ? Math.max(1, Number(estate.kitchenAndSpeakeasyMult || 1)) : 1;
  const smuggledQty = smuggledBonus ? Math.max(n, Math.floor(n * 1.15)) : n;
  const batchQty = wineCellarMult > 1 ? Math.max(smuggledQty, Math.round(smuggledQty * wineCellarMult)) : smuggledQty;
  const id = uid();
  await client.query('INSERT INTO batches (id, character_id, drug_id, qty, done_at, smuggled) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, ch.id, drugId, batchQty, doneAt, smuggledBonus]);
  h.owned.batch = { id, character_id: ch.id, drug_id: drugId, qty: batchQty, done_at: doneAt, smuggled: smuggledBonus };
  await logCollect(client, ch.account_id, 'drugs', drugId); // THE COLLECTION — first cook of each line
  return {
    ok: true, op: 'cook', drug: drugId, name: d.name, qty: batchQty, crates, readyAt: doneAt,
    ...(smuggledBonus ? { smuggledPrecursorBonus: true } : {}),
    ...(wineCellarMult > 1 ? { wineCellarBonus: true, wineCellarMult } : {}),
  };
}

// ── COLLECT (§7.10): fire roll first, then quality; stash merges weighted-average ──
export async function collect(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No pulling a batch off the burner from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before tending the burner.");
  if (safeHoused(ch)) throw new GameError('safe', "No pulling a batch off the burner while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No pulling a batch off the burner under witness protection.');
  const b = h.owned.batch;
  const k = kitchenOf(ch.lab);
  if (!b || !k) throw new GameError('no_batch', 'Nothing on the burner.');
  if (new Date(b.done_at) > new Date())
    throw new GameError('cooking', `Not done. Chemistry doesn't negotiate — ${Math.ceil((new Date(b.done_at).getTime() - Date.now()) / 60000)} min.`);
  await client.query('DELETE FROM batches WHERE character_id=$1', [ch.id]);
  h.owned.batch = null;
  const fireRoll = Math.random();
  if (fireRoll < k.fire) {
    ch.health = Math.max(1, Number(ch.health) - 20);
    ch.heat = Math.min(100, Number(ch.heat || 0) + 5);
    await h.rngLog(client, ch.id, 'cook:fire', fireRoll, 'batch lost');
    return { ok: true, op: 'collect', fire: true, qty: 0, drug: b.drug_id, name: drugOf(b.drug_id)?.name || b.drug_id };
  }
  const cunning = effectiveStat(ch, 'cunning', h.owned, { pvpScale: 1 });
  // LAB MODULE (Tier-4) — the Purity Rig lifts the quality floor
  const smuggledBonus = Boolean(b.smuggled);
  const chemL30QualityAdd = hasMasteryUnlock(h.owned, 'chemistry', 30) ? 0.08 : 0;
  const velvetAlchQualityAdd = hasTriadSynergy(
    { muscle: effectiveStat(ch, 'muscle', h.owned), cunning, speed: effectiveStat(ch, 'speed', h.owned) },
    h.owned,
    'velvet_alchemist',
  ) ? 0.06 : 0;
  const rawQ = Math.min(1.6, Math.max(0.6,
    0.7 + cunning * 0.004 + k.q + Number(ch.lab_purity || 0) * KITCHEN.MODULES.purity.step
    + pathAdd(ch, 'cookQuality') + chemL30QualityAdd + velvetAlchQualityAdd + (Math.random() * 0.2 - 0.1))); // PATHS v2 + Chemistry L30 + Triad
  const q = smuggledBonus ? Math.min(1.8, rawQ * 1.15) : rawQ;
  const cur = h.owned.stash.find((s: DomainValue) => s.drug_id === b.drug_id);
  if (cur) {
    const total = Number(cur.qty) + Number(b.qty);
    cur.quality = (Number(cur.qty) * Number(cur.quality) + Number(b.qty) * q) / total;
    cur.qty = total;
  } else {
    h.owned.stash.push({ drug_id: b.drug_id, qty: Number(b.qty), quality: q });
  }
  await h.rngLog(client, ch.id, 'cook:collect', fireRoll, `q ${q.toFixed(2)}`);
  await h.bumpDaily(client, ch.id, 'cook');
  await bumpMastery(client, h, ch, 'chemistry', 'cook'); // THE TRADES — a collected batch is the cook's craft
  return { ok: true, op: 'collect', fire: false, drug: b.drug_id, name: drugOf(b.drug_id)?.name || b.drug_id,
    qty: Number(b.qty), quality: Math.round(q * 100) / 100 };
}

// ── DEAL (§7.10): demand × quality × event × trade-rank bonus; heat; nerve 1/10 ──
export async function deal(ch: CharacterRecord, drugId: DomainValue, qty: DomainValue, client: PoolClientLike, h: ActionContext, play?: DomainValue) {
  const d = drugOf(drugId);
  if (!d) throw new GameError('bad_drug', 'No such line.');
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "No corner work while you're to ground — a safehouse hides you, it doesn't move product."); // P1.3 shield-not-bunker
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const s = h.owned.stash.find((x: DomainValue) => x.drug_id === drugId);
  if (!s || Number(s.qty) < 1) throw new GameError('stash', `No ${d.name} in the stash.`);
  const reqQty = parseStrictInt(qty, 'bad_qty', 'Quantity must be a positive whole number.');
  if (reqQty <= 0) throw new GameError('bad_qty', 'Quantity must be a positive whole number.');
  const n = Math.min(reqQty, Number(s.qty));
  const pl = (typeof play === 'string' && Object.hasOwn(M4.DEAL_PLAYS, play)) ? M4.DEAL_PLAYS[play] : M4.DEAL_PLAYS.standard;
  const nerveCost = Math.max(1, Math.ceil(n / 10 * pl.nerveMult));
  if (Number(ch.nerve) < nerveCost) throw new GameError('nerve', `Moving ${n} units ${pl.id === 'careful' ? 'quietly ' : ''}takes ${nerveCost} nerve.`);
  if (Number(ch.energy) < M4.DEAL_ENERGY)
    throw new GameError('energy', `Working the corner takes ${M4.DEAL_ENERGY} energy — it comes back on its own.`);
  await consumeStreetActionCooldown(ch, client);
  const ev = cityEventOf(dayOf());
  const rankIdx = tradeRankIdx(Number(ch.trade_rep || 0));
  const cornerPremiumRate = (rankIdx === 0 && d.unlock === 0) ? (CONSTANTS.KITCHEN_ONRAMP_BONUS || 0) : 0;
  const ordDealMult = (await activeOrdinance(client))?.dealMult || 1;
  const blk = priceBlock();
  const priorDealt = Number((await client.query(
    'SELECT drug_dealt FROM district_pulse WHERE district=$1 AND price_block=$2',
    [ch.loc, blk],
  )).rows[0]?.drug_dealt || 0);
  const effDealt = priorDealt + n / 2;
  const satActive = effDealt >= 150 || (effDealt >= 50 && (Number(ch.trade_rep || 0) > 0 || d.unlock > 0));
  const saturationMult = !satActive
    ? 1
    : Math.max(0.85, 1 - 0.15 * Math.min(1, (effDealt - 40) / 160));
  const baseUnit = d.base * demandOf(drugId, ch.loc) * Number(s.quality || 1) * (ev.drugDemand || 1)
    * (1 + TRADE_RANKS[rankIdx].bonus) * ordDealMult * saturationMult;
  const baseGross = baseUnit * n;
  const onrampHeadroom = cornerPremiumRate > 0
    ? Math.max(0, Number(TRADE_RANKS[1]?.at || 25000) - Number(ch.trade_rep || 0))
    : 0;
  const onrampBonus = cornerPremiumRate > 0
    ? Math.min(baseGross, onrampHeadroom) * cornerPremiumRate
    : 0;
  const gross = Math.floor(baseGross + onrampBonus);
  await client.query(
    `INSERT INTO district_pulse (district, price_block, drug_dealt, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (district, price_block)
     DO UPDATE SET drug_dealt = district_pulse.drug_dealt + EXCLUDED.drug_dealt, updated_at = now()`,
    [ch.loc, blk, n],
  );
  const fee = Math.ceil(gross * 0.01), tax = Math.ceil(gross * 0.01);
  const net = gross - fee - tax;
  const speedHeatMult = characterStatPerks(ch, h.owned).dealHeatCutMult;
  const canalDiaryHeatMult = diaryPerksOf(h.owned?.diaries).canalHeatMult;
  const chemL40HeatMult = hasMasteryUnlock(h.owned, 'chemistry', 40) ? 0.85 : 1;
  const ghostTriadHeatMult = hasTriadSynergy(
    { muscle: effectiveStat(ch, 'muscle', h.owned), cunning: effectiveStat(ch, 'cunning', h.owned), speed: effectiveStat(ch, 'speed', h.owned) },
    h.owned,
    'ghost_operator',
  ) ? 0.90 : 1;
  const heatGain = d.heat * n * 0.1 * (ev.drugHeat || 1) * pathFx(ch, 'dealHeat') * pl.heatMult * speedHeatMult * canalDiaryHeatMult * chemL40HeatMult * ghostTriadHeatMult;
  ch.nerve = Number(ch.nerve) - nerveCost;
  ch.energy = Number(ch.energy) - M4.DEAL_ENERGY;
  ch.cash = Number(ch.cash) + net;
  ch.trade_rep = Number(ch.trade_rep || 0) + Math.floor(gross * pl.repMult);
  ch.heat = Math.min(100, Number(ch.heat || 0) + heatGain);
  s.qty = Number(s.qty) - n;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: net, reason: `deal:${drugId}` });
  await ensureWeeklyBulletinSnapshot(client, ch.account_id, 'product_moved');
  await client.query('UPDATE account_persistent SET product_moved = product_moved + $1 WHERE account_id=$2', [gross, ch.account_id]);
  if (h.acct) h.acct.product_moved = Number(h.acct.product_moved || 0) + gross;
  await bumpFamilyTask(client, h, 'deal', n);
  await h.track(client, ch.account_id, 'deal', { drug: drugId, units: n, heat: Math.round(heatGain * 10) / 10 });
  await h.bumpDaily(client, ch.id, 'deal');
  await bumpMastery(client, h, ch, 'chemistry', 'deal', { units: n }); // THE TRADES — moving product works the same craft
  let hotLootDrop: Record<string, unknown> | null = null;
  if (Number(d.unlock || 0) >= 2 || n >= 20) {
    await client.query('SAVEPOINT deal_hl');
    try {
      const hl = await rollActivityHotLoot(client, h, ch, {
        source: 'kitchen_deal',
        dropChance: Math.min(0.45, 0.16 + Math.max(0, Number(d.unlock || 0) - 1) * 0.04),
        pityDelta: 1,
        minTier: Number(d.unlock || 0) >= 5 ? 'uncommon' : null,
        isHuman: !h.acct?.agent_flag,
      });
      hotLootDrop = hl.drop;
      await client.query('RELEASE SAVEPOINT deal_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT deal_hl').catch(() => {});
    }
  }
  await takeHouse(client, tax);
  return { ok: true, op: 'deal', drug: drugId, name: d.name, units: n, earned: net, heat: Math.round(heatGain * 10) / 10,
    play: pl.id, nerve: nerveCost, cooldownMs: PACING.STREET_ACTION_CD_MS,
    cornerPremium: onrampBonus > 0,
    ...(saturationMult < 1 ? { cornerSaturationMult: Math.round(saturationMult * 1000) / 1000 } : {}),
    ...(hotLootDrop ? { hotLootDrop } : {}),
    tradeRank: tradeRankIdx(Number(ch.trade_rep)) };
}

// ── CREW (§5.3): $50k × (crew+1), max 5 — they sell round the clock via accrual ──
export async function hireCrew(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No hiring corner hands from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before hiring corner hands.");
  if (safeHoused(ch)) throw new GameError('safe', "No hiring corner hands while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No hiring corner hands under witness protection.');
  const crew = Number(ch.crew || 0);
  if (crew >= M4.CREW_MAX) throw new GameError('max', 'Five corners is all one person can keep honest.');
  const cost = M4.CREW_COST_STEP * (crew + 1);
  const now = Date.now();
  const bankedDebt = Math.max(0, Math.floor(Number(ch.crew_wage_debt || 0)));
  const clockOwed = crew > 0 ? Math.max(0, crewWageOwed(ch, now) - bankedDebt) : crewRehireDebt(ch, now);
  const owed = crew > 0 ? bankedDebt + clockOwed : Math.max(bankedDebt, clockOwed);
  const liabilityCrew = crew > 0 ? crew : 1;
  const total = cost + owed;
  if (Number(ch.cash) < total) throw new GameError('cash', owed > 0
    ? `The next hand wants ${usd(cost)} up front, and the existing crew is owed ${usd(owed)}.`
    : `The next crew member wants ${usd(cost)} up front.`);
  if (owed > 0) {
    ch.cash = Number(ch.cash) - owed;
    if (clockOwed > 0 && ch.crew_paid_at) ch.crew_paid_at = crewPaidThrough(ch, liabilityCrew, clockOwed, now);
    else ch.crew_paid_at = new Date(now);
    if (bankedDebt > 0) {
      ch.crew_wage_debt = 0;
      if (typeof client?.query === 'function') await client.query('UPDATE characters SET crew_wage_debt=0 WHERE id=$1', [ch.id]);
    }
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -owed, reason: 'crew:wages' });
  }
  const residualMs = ch.crew_paid_at
    ? Math.max(0, now - new Date(ch.crew_paid_at).getTime()) : 0;
  ch.cash = Number(ch.cash) - cost;
  ch.crew = crew + 1;
  ch.crew_paid_at = new Date(now - Math.ceil(residualMs * liabilityCrew / ch.crew));
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'crew:hire' });
  return { ok: true, crew: ch.crew, cost, settled: owed };
}

export async function payCrewWages(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No squaring crew wages from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before squaring crew wages.");
  if (safeHoused(ch)) throw new GameError('safe', "No squaring crew wages while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No squaring crew wages under witness protection.');
  const crew = Number(ch.crew || 0);
  const bankedDebt = Math.max(0, Math.floor(Number(ch.crew_wage_debt || 0)));
  if (crew <= 0 && bankedDebt <= 0) throw new GameError('none', 'You run no crew — no nut to cover.');
  const now = Date.now();
  const owed = crew > 0 ? crewWageOwed(ch, now) : bankedDebt;
  if (owed <= 0) return { ok: true, paid: 0, message: 'The nut is covered.' };
  if (Number(ch.cash) < owed) throw new GameError('cash', `The nut runs ${usd(owed)} — the corner's short, and so are you.`);
  const clockOwed = Math.max(0, owed - bankedDebt);
  ch.cash = Number(ch.cash) - owed;
  if (crew > 0 && clockOwed > 0 && ch.crew_paid_at) ch.crew_paid_at = crewPaidThrough(ch, crew, clockOwed, now);
  else if (crew > 0) ch.crew_paid_at = new Date(now);
  else ch.crew_paid_at = null;
  if (bankedDebt > 0) {
    ch.crew_wage_debt = 0;
    if (typeof client?.query === 'function') await client.query('UPDATE characters SET crew_wage_debt=0 WHERE id=$1', [ch.id]);
  }
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -owed, reason: 'crew:wages' });
  return { ok: true, paid: owed, crew };
}

export async function layOffCrew(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No laying off corner hands from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before laying off corner hands.");
  if (safeHoused(ch)) throw new GameError('safe', "No laying off corner hands while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No laying off corner hands under witness protection.');
  const crew = Number(ch.crew || 0);
  if (crew <= 0) throw new GameError('none', 'You run no crew.');
  const now = Date.now();
  const cold = crewCold(ch, now);
  const bankedDebt = Math.max(0, Math.floor(Number(ch.crew_wage_debt || 0)));
  const owed = crewWageOwed(ch, now);
  if (!cold && owed > 0) {
    if (Number(ch.cash) < owed) throw new GameError('nut', `Square the nut first — ${usd(owed)} for the time they worked.`);
    const clockOwed = Math.max(0, owed - bankedDebt);
    ch.cash = Number(ch.cash) - owed;
    if (clockOwed > 0 && ch.crew_paid_at) ch.crew_paid_at = crewPaidThrough(ch, crew, clockOwed, now);
    else ch.crew_paid_at = new Date(now);
    if (bankedDebt > 0) {
      ch.crew_wage_debt = 0;
      if (typeof client?.query === 'function') await client.query('UPDATE characters SET crew_wage_debt=0 WHERE id=$1', [ch.id]);
    }
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -owed, reason: 'crew:wages' });
  } else if (cold) {
    // Crystallize the departing hand's accrued cold share into crew_wage_debt while preserving
    // crew_paid_at on any surviving cold crew so shrinking headcount never erases owed wages.
    const elapsed = ch.crew_paid_at
      ? Math.min(Math.max(0, now - new Date(ch.crew_paid_at).getTime()), M4.CREW_WAGE_CAP_MS)
      : M4.CREW_WAGE_CAP_MS;
    const departingShare = Math.floor(M4.CREW_WAGE_PER_HR * elapsed / 3600000);
    const nextBanked = bankedDebt + departingShare;
    ch.crew_wage_debt = nextBanked;
    if (typeof client?.query === 'function') await client.query('UPDATE characters SET crew_wage_debt=$2 WHERE id=$1', [ch.id, nextBanked]);
  }
  const paidAt = ch.crew_paid_at;
  ch.crew = crew - 1;
  ch.crew_paid_at = ch.crew > 0 ? paidAt : (cold ? paidAt : null);
  return { ok: true, crew: ch.crew, settled: cold ? 0 : owed, walked: cold };
}

// ── HEAT MANAGEMENT (§5.3) ──
export async function layLow(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No laying low from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before laying low.");
  if (safeHoused(ch)) throw new GameError('safe', "You're already to ground — surface before working the street to cool heat.");
  if (witproActive(ch)) throw new GameError('witpro', 'No laying low under witness protection.');
  if (Number(ch.heat || 0) < 5) throw new GameError('cold', "You're already a ghost.");
  const amnesty = (await activeDecree(client))?.id === 'amnesty';
  const poiseLvl = disciplineLvlOf(Number(h.owned?.disciplines?.poise || 0));
  const cost = Math.floor(M4.LAYLOW_CASH * (amnesty ? COMMISSION.AMNESTY_MULT : 1)
    * skillMult(h, 'fast_talker', SKILLS.FX.LAYLOW_MULT)
    * (Number(ch.honor || 0) >= HONOR.TRUSTED ? HONOR.LAYLOW_MULT : 1)
    * (seasonModOf().laylowMult || 1)
    * Math.max(REGIMEN.POISE_FLOOR, 1 - REGIMEN.POISE_BPS * (poiseLvl - 1) / 10000));
  if (Number(ch.cash) < cost) throw new GameError('cash', `Laying low takes ${usd(cost)}.`);
  if (Number(ch.energy) < M4.LAYLOW_ENERGY) throw new GameError('energy', `Laying low takes ${M4.LAYLOW_ENERGY} energy.`);
  ch.cash = Number(ch.cash) - cost;
  ch.energy = Number(ch.energy) - M4.LAYLOW_ENERGY;
  const before = Number(ch.heat);
  ch.heat = Math.max(0, before - M4.LAYLOW_COOL);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'laylow' });
  return { ok: true, cooled: Math.round(before - Number(ch.heat)), heatNow: Math.round(Number(ch.heat)),
    cost, ...(amnesty ? { amnesty: true } : {}) };
}

export async function cleanPapers(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No scrubbing papers from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before scrubbing papers.");
  if (safeHoused(ch)) throw new GameError('safe', "No scrubbing papers while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No scrubbing papers under witness protection.');
  if (Number(ch.heat || 0) < 1) throw new GameError('cold', 'Your papers are already spotless.');
  if (Number(h.acct.omr) < M4.CLEANPAPERS_OMR) throw new GameError('omr', `Clean Papers cost ${M4.CLEANPAPERS_OMR} $OMR.`);
  h.acct.omr = Number(h.acct.omr) - M4.CLEANPAPERS_OMR;
  const wiped = Math.round(Number(ch.heat));
  ch.heat = 0;
  await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: -M4.CLEANPAPERS_OMR, reason: 'cleanpapers' });
  return { ok: true, cooled: wiped, heatNow: 0, omr: M4.CLEANPAPERS_OMR };
}

// ═══ THE KITCHEN → Tier 4 ═══

export async function upgradeModule(ch: CharacterRecord, modId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No upgrading the lab from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before upgrading the lab.");
  if (safeHoused(ch)) throw new GameError('safe', "No upgrading the lab while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No upgrading the lab under witness protection.');
  const mod = Object.hasOwn(KITCHEN.MODULES, modId) ? KITCHEN.MODULES[modId] : null;
  if (!mod) throw new GameError('bad_module', 'No such lab module.');
  if (!ch.lab) throw new GameError('no_lab', 'Fit a Kitchen before you soup it up.');
  const col = `lab_${modId}`;
  const level = Number(ch[col] || 0);
  if (level >= KITCHEN.MODULE_MAX) throw new GameError('maxed', `${art(mod.name, 'The')} is as far as it goes.`);
  const labIdx = KITCHENS.findIndex((k: DomainValue) => k.id === ch.lab);
  const { cash, omr } = labModuleCost(modId, level, labIdx);
  if (Number(ch.cash) < cash) throw new GameError('cash', `The next ${mod.name} level runs ${usd(cash)}.`);
  if (omr > 0 && Number(h.acct.omr) < omr) throw new GameError('omr', `It also takes ${omr} $OMR — bench chemistry isn't cheap.`);
  ch.cash = Number(ch.cash) - cash;
  ch[col] = level + 1;
  await client.query(`UPDATE characters SET ${col}=$1 WHERE id=$2`, [level + 1, ch.id]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cash, reason: 'kitchen:module' });
  if (omr > 0) {
    h.acct.omr = Number(h.acct.omr) - omr;
    await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: -omr, reason: 'kitchen:module' });
  }
  return { ok: true, module: modId, name: mod.name, level: level + 1, cash, omr };
}

export async function cutStash(ch: CharacterRecord, drugId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const d = drugOf(drugId);
  if (!d) throw new GameError('bad_drug', 'No such line.');
  if (jailed(ch)) throw new GameError('jailed', "You can't cut product from a cell.");
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before cutting product.");
  if (safeHoused(ch)) throw new GameError('safe', "No cutting product while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No cutting product under witness protection.');
  const s = h.owned.stash.find((x: DomainValue) => x.drug_id === drugId);
  if (!s || Number(s.qty) < 1) throw new GameError('stash', `No ${d.name} in the stash to cut.`);
  const curQty = Number(s.qty);
  const curQuality = Number(s.quality);
  const added = Math.max(1, Math.floor(curQty * KITCHEN.CUT_UNITS));
  const newQty = curQty + added;
  const dilutedQuality = Math.min(curQuality * (1 - KITCHEN.CUT_QUALITY), curQuality * (curQty / newQty));
  if (curQuality <= KITCHEN.CUT_FLOOR || dilutedQuality < KITCHEN.CUT_FLOOR)
    throw new GameError('too_weak', `That ${d.name} is already cut to nothing — step on it more and it's baby powder.`);
  const cutCost = Math.max(KITCHEN.CUT_COST, Math.floor(added * Number(d.base || 0) * 0.05));
  if (Number(ch.cash) < cutCost) throw new GameError('cash', `A cutting agent runs ${usd(cutCost)}.`);
  ch.cash = Number(ch.cash) - cutCost;
  s.qty = newQty;
  s.quality = Math.max(KITCHEN.CUT_FLOOR, dilutedQuality);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cutCost, reason: 'kitchen:cut' });
  return { ok: true, op: 'cut', drug: drugId, name: d.name, added, qty: Number(s.qty), quality: Math.round(s.quality * 100) / 100, cost: cutCost };
}

export async function kingpinLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT c.name, ap.product_moved FROM account_persistent ap
       JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE NOT ap.agent_flag AND NOT c.is_npc AND ap.product_moved > 0
      ORDER BY ap.product_moved DESC, c.name LIMIT 20`)).rows;
  return { kingpins: rows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: r.name, moved: Number(r.product_moved),
    rank: kingpinRankOf(r.product_moved).name })) };
}
