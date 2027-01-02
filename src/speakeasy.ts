import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE SPEAKEASY — the social hub (omerta-speakeasy-design.md). ONE club per district, opened by a made
import crypto from 'node:crypto';
import { GameError, assertStreetActor, bus, cleanText, skillMult, bumpMastery, effectiveStat, masteryFx } from './game.ts';
import { publicCaperSeedBoard } from './caper.ts';
import { featuredCommunityCase } from './ux.ts';
import { SPEAKEASY, DISTRICTS, MASTERY, dayOf, speakeasyTierOf, speakeasyRoundOf, speakeasyBottleOf, levelOf, renownRankOf, decorStyleOf, styleUnlockOf, assessedValueOf, SKILLS, isMade, jailed, hospitalized, safeHoused, witproActive, usd, art , coolLeft, coolWait, energyCapOf, assetEnergyCap, nerveCapOf, ladderFx, diaryPerksOf, hasMasteryUnlock, hasTriadSynergy, masteryLvlOf } from './rules.ts';
import { spendOmr } from './vanity.ts';
import { pactActive } from './diplomacy.ts';
import { sleepWindowActive } from './social/shared.ts';
import { estateBonusesOf } from './estate.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { takeBoundedAccountDailyClaim } from './accountdaily.ts';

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

function assertSpeakeasyActor(ch: CharacterRecord, label: string) {
  if (jailed(ch)) throw new GameError('jailed', `Cannot ${label} from lockup.`);
  if (hospitalized(ch)) throw new GameError('hosp', `Recover from the hospital before you ${label}.`);
  if (safeHoused(ch)) throw new GameError('safe', `Surface from the safehouse before you ${label}.`);
  if (witproActive(ch)) throw new GameError('witpro', `Cannot ${label} while in protective custody.`);
}

export type TableBetType = 'classic' | 'high_roller' | 'safe_hand';

const TABLE_BET_MODES: Record<TableBetType, { winP: number; payoutMult: number; label: string }> = {
  classic: { winP: Number(SPEAKEASY.TABLE.WIN_P), payoutMult: 2, label: 'Classic (2x)' },
  high_roller: { winP: 0.32, payoutMult: 3, label: 'High Roller (3x)' },
  safe_hand: { winP: 0.64, payoutMult: 1.5, label: 'Safe Hand (1.5x)' },
};

function parseTableBetType(raw: unknown): TableBetType {
  if (raw === undefined || raw === null || raw === '') return 'classic';
  const s = String(raw).trim().toLowerCase();
  if (s === 'classic' || s === 'high_roller' || s === 'safe_hand') return s;
  throw new GameError('bad_bet_type', "Pick a table play: 'classic', 'high_roller', or 'safe_hand'.");
}

const rand = (a: DomainValue, b: DomainValue) => a + Math.floor(Math.random() * (b - a + 1));

async function clubIncomeMult(
  db: DbPool | PoolClientLike,
  row: { cellar_units?: unknown; owner_character?: unknown },
  ownerAccountId?: string | null,
): Promise<{ mult: number; cellarStocked: boolean; wineCellarActive: boolean }> {
  const cellarStocked = Math.max(0, Number(row.cellar_units || 0)) > 0;
  let acctId = ownerAccountId ? String(ownerAccountId) : '';
  if (!acctId && row.owner_character) {
    const r = (await db.query('SELECT account_id FROM characters WHERE id=$1', [row.owner_character])).rows[0];
    if (r?.account_id) acctId = String(r.account_id);
  }
  const estate = acctId ? await estateBonusesOf(db, acctId) : null;
  const wineCellarActive = Boolean(estate && estate.kitchenAndSpeakeasyMult > 1);
  const cellarMult = cellarStocked ? 1.15 : 1;
  const estateMult = estate ? estate.kitchenAndSpeakeasyMult : 1;
  return {
    mult: Math.round(cellarMult * estateMult * 10000) / 10000,
    cellarStocked,
    wineCellarActive,
  };
}

function accruedIncome(row: DomainValue, mult = 1) {
  const tier = speakeasyTierOf(row.tier);
  if (!tier) return 0;
  const elapsed = Math.min(Date.now() - new Date(row.income_at).getTime(), SPEAKEASY.INCOME_CAP_MS);
  return Math.floor(tier.incomePerHr * mult * Math.max(0, elapsed) / 3600000);
}

// ── step two — the Prohibition raid: NOTORIETY (decays hourly), the raid roll, and the shutter ──
// High-tier venues (T3–T4) carry a baseline notoriety floor & slower decay while open so passive
// endgame Cathedrals stay genuinely exposed to Prohibition scrutiny.
function tierNotorietyFloor(tier: DomainValue) {
  const t = Number(tier || 0);
  if (t >= 4) return 24;
  if (t >= 3) return 12;
  return 0;
}
function tierNotorietyDecayHr(tier: DomainValue) {
  const t = Number(tier || 0);
  const mult = t >= 4 ? 0.55 : t >= 3 ? 0.75 : 1;
  return SPEAKEASY.NOTORIETY_DECAY_HR * mult;
}
function decayedNotoriety(row: DomainValue, now = Date.now()) {
  const hrs = Math.max(0, now - new Date(row.notoriety_at).getTime()) / 3600000;
  const floor = isShut(row, now) ? 0 : tierNotorietyFloor(row.tier);
  return Math.max(floor, Number(row.notoriety) - hrs * tierNotorietyDecayHr(row.tier));
}
const isShut = (row: DomainValue, now = Date.now()) => row.shut_until && new Date(row.shut_until).getTime() > now;

async function bumpNotoriety(client: PoolClientLike, row: DomainValue, amount: DomainValue) {
  const now = Date.now();
  const nn = Math.min(SPEAKEASY.NOTORIETY_MAX, decayedNotoriety(row, now) + amount);
  row.notoriety = nn; row.notoriety_at = new Date(now);
  await client.query('UPDATE speakeasies SET notoriety=$2, notoriety_at=now() WHERE district_id=$1', [row.district_id, nn]);
}

async function resolveRaid(ch: CharacterRecord, row: DomainValue, client: PoolClientLike, h: ActionContext) {
  const now = Date.now();
  const not0 = Number(row.notoriety);
  const elapsedHrs = Math.max(0, now - new Date(row.notoriety_at).getTime()) / 3600000;
  const decayHr = tierNotorietyDecayHr(row.tier);
  const floor = isShut(row, now) ? 0 : tierNotorietyFloor(row.tier);
  const not = Math.max(floor, not0 - elapsedHrs * decayHr);
  if (not0 >= SPEAKEASY.RAID_THRESHOLD && !isShut(row, now)) {
    const hrsAbove = Math.min(elapsedHrs, (not0 - SPEAKEASY.RAID_THRESHOLD) / Math.max(0.1, decayHr));
    const minAbove = Math.min(1440, hrsAbove * 60);
    const p = Number(process.env.SPEAKEASY_RAID_P ?? SPEAKEASY.RAID_P_PER_MIN);
    const pWindow = 1 - Math.pow(1 - p, minAbove);
    const roll = Math.random();
    if (roll < pWindow) {
      const incBoost = await clubIncomeMult(client, row, ch.account_id);
      const seized = accruedIncome(row, incBoost.mult);
      const tier = speakeasyTierOf(row.tier);
      const maxCash = Math.max(0, Math.floor(Number(ch.cash)));
      const maxBank = Math.max(0, Math.floor(Number(ch.bank)));
      const fine = Math.min(Math.floor((SPEAKEASY.OPEN_COST + (tier?.cost || 0)) * SPEAKEASY.RAID_FINE_RATE),
        maxCash + maxBank);
      const fromPocket = Math.min(fine, maxCash);
      ch.cash = Number(ch.cash) - fromPocket;
      ch.bank = Number(ch.bank) - (fine - fromPocket);
      ch.bank_intransit = Math.max(0, Math.min(Number(ch.bank_intransit || 0), Number(ch.bank)));
      const shut = new Date(now + SPEAKEASY.RAID_SHUT_MS);
      row.notoriety = 0; row.notoriety_at = new Date(now); row.income_at = shut; row.shut_until = shut;
      await client.query('UPDATE speakeasies SET notoriety=0, notoriety_at=now(), income_at=$2, shut_until=$2 WHERE district_id=$1', [row.district_id, shut]);
      if (fine > 0) await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fine, reason: 'speakeasy:raid' });
      await h.rngLog(client, ch.id, `speakeasy:raid:${row.district_id}`, Math.round(roll * 1e4) / 1e4, `raided (P ${pWindow.toFixed(4)}, seized $${seized}, fined $${fine})`);
      await h.notify(client, ch.id, 'speakeasy_raid', { district: row.district_id, seized, fine });
      await h.track(client, ch.account_id, 'speakeasy_raid', { district: row.district_id, seized, fine });
      return { raided: true, seized, fine, shutSeconds: Math.ceil(SPEAKEASY.RAID_SHUT_MS / 1000) };
    }
  }
  row.notoriety = not; row.notoriety_at = new Date(now);
  await client.query('UPDATE speakeasies SET notoriety=$2, notoriety_at=now() WHERE district_id=$1', [row.district_id, not]);
  return { raided: false };
}

export async function openSpeakeasy(ch: CharacterRecord, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertSpeakeasyActor(ch, 'open a club');
  if (!DISTRICTS.find((d: DomainValue) => d.id === districtId)) throw new GameError('bad_district', 'No such district.');
  if (levelOf(Number(ch.respect)) < SPEAKEASY.MIN_LEVEL)
    throw new GameError('level', `A club of your own opens up at level ${SPEAKEASY.MIN_LEVEL}.`);
  if (!isMade(h.acct)) throw new GameError('made', 'The room only hands a house to a made man. Pay your dues first.');
  const mine = (await client.query('SELECT district_id FROM speakeasies WHERE owner_character=$1', [ch.id])).rows[0];
  if (mine) throw new GameError('own', 'You already run a house — a man can only be in one place at a time.');
  const existing = (await client.query('SELECT owner_character FROM speakeasies WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (existing) throw new GameError('taken', 'Someone already runs the club in that district.');
  if (Number(ch.cash) < SPEAKEASY.OPEN_COST) throw new GameError('cash', `Opening a club runs ${usd(SPEAKEASY.OPEN_COST)}.`);
  ch.cash = Number(ch.cash) - SPEAKEASY.OPEN_COST;
  await client.query('INSERT INTO speakeasies (district_id, owner_character, tier, prestige) VALUES ($1,$2,0,$3)',
    [districtId, ch.id, speakeasyTierOf(0).prestige]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -SPEAKEASY.OPEN_COST, reason: 'speakeasy:open' });
  await h.bumpDaily(client, ch.id, 'speakeasy', 1);
  await h.track(client, ch.account_id, 'speakeasy_open', { district: districtId });
  bus.emit('streets', { type: 'speakeasy_open', by: ch.name, district: districtId });
  return { ok: true, district: districtId, tier: 0, name: speakeasyTierOf(0).name, spent: SPEAKEASY.OPEN_COST, opened: true };
}

export async function collectSpeakeasy(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertSpeakeasyActor(ch, 'collect club income');
  const row = (await client.query('SELECT * FROM speakeasies WHERE owner_character=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!row) throw new GameError('no_club', "You don't run a house.");
  const raid = await resolveRaid(ch, row, client, h);
  if (raid.raided) return { ok: true, collect: 'club', collected: 0, raid, district: row.district_id };
  const incBoost = await clubIncomeMult(client, row, ch.account_id);
  const inc = accruedIncome(row, incBoost.mult); // 0 while shut (income_at was pushed to shut_until by the raid)
  if (inc <= 0) return { ok: true, collect: 'club', collected: 0, ...(isShut(row) ? { shutSeconds: Math.ceil((new Date(row.shut_until).getTime() - Date.now()) / 1000) } : {}) };
  const upkeep = Math.floor(inc * SPEAKEASY.UPKEEP_BPS / 10000);
  const net = inc - upkeep;
  ch.cash = Number(ch.cash) + net;
  await client.query('UPDATE speakeasies SET income_at=now() WHERE district_id=$1', [row.district_id]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: inc, reason: 'speakeasy:income' });
  if (upkeep > 0) await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -upkeep, reason: 'speakeasy:upkeep' });
  await h.bumpDaily(client, ch.id, 'speakeasy', 1);
  return { ok: true, collect: 'club', collected: net, gross: inc, upkeep, district: row.district_id,
    incomeMult: incBoost.mult, cellarBoostActive: incBoost.cellarStocked, wineCellarActive: incBoost.wineCellarActive };
}

export async function upgradeSpeakeasy(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertSpeakeasyActor(ch, 'renovate your club');
  const row = (await client.query('SELECT * FROM speakeasies WHERE owner_character=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!row) throw new GameError('no_club', "You don't run a house.");
  const next = speakeasyTierOf(Number(row.tier) + 1);
  if (!next) throw new GameError('maxed', 'The Cathedral is the top of the world — no finer room in the city.');
  const raid = await resolveRaid(ch, row, client, h);
  if (raid.raided) return { ok: true, district: row.district_id, raid };
  if (isShut(row)) throw new GameError('shut', 'The place is dark — wait out the shutter before you renovate.');
  const incBoost = await clubIncomeMult(client, row, ch.account_id);
  const gross = accruedIncome(row, incBoost.mult);
  const upkeep = gross > 0 ? Math.floor(gross * SPEAKEASY.UPKEEP_BPS / 10000) : 0;
  const pending = gross - upkeep;
  if (Number(ch.cash) + pending < next.cost) throw new GameError('cash', `${art(next.name, 'The')} runs ${usd(next.cost)} to build out.`);
  ch.cash = Number(ch.cash) + pending - next.cost;
  const prestige = Math.max(Number(row.prestige), next.prestige);
  await client.query('UPDATE speakeasies SET tier=$2, prestige=$3, income_at=now() WHERE district_id=$1',
    [row.district_id, next.tier, prestige]);
  if (gross > 0) await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: gross, reason: 'speakeasy:income' });
  if (upkeep > 0) await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -upkeep, reason: 'speakeasy:upkeep' });
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -next.cost, reason: 'speakeasy:decor' });
  await h.track(client, ch.account_id, 'speakeasy_upgrade', { district: row.district_id, tier: next.tier });
  return { ok: true, district: row.district_id, tier: next.tier, name: next.name, collected: pending, gross, upkeep, spent: next.cost };
}

export async function nameSpeakeasy(ch: CharacterRecord, name: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertSpeakeasyActor(ch, 'name your club');
  const row = (await client.query('SELECT * FROM speakeasies WHERE owner_character=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!row) throw new GameError('no_club', "You don't run a house to name.");
  const n = String(name || '').trim();
  if (n.length < 3 || n.length > 24) throw new GameError('name', 'A club name runs 3–24 characters.');
  if (!/^[\w .,'&-]+$/.test(n)) throw new GameError('name', 'Letters, numbers and simple punctuation only.');
  if (n === (row.name || null)) throw new GameError('same', 'The club already carries that name.'); // no-op re-burn guard (changeName precedent)
  await spendOmr(client, h, SPEAKEASY.NAME_OMR, 'vanity:speakeasy');
  await client.query('UPDATE speakeasies SET name=$2 WHERE district_id=$1', [row.district_id, n]);
  await h.track(client, ch.account_id, 'speakeasy_name', { district: row.district_id });
  return { ok: true, district: row.district_id, name: n, spent: SPEAKEASY.NAME_OMR, currency: 'omr' };
}

async function bumpPatron(client: PoolClientLike, districtId: DomainValue, charId: DomainValue, { cash = 0, omr = 0 }: DomainValue) {
  const isCashRound = Number(cash) > 0;
  const cur = (await client.query('SELECT visits, spent_cash, spent_omr, last_at FROM speakeasy_patrons WHERE district_id=$1 AND character_id=$2 FOR UPDATE', [districtId, charId])).rows[0];
  if (cur) {
    if (isCashRound) {
      await client.query('UPDATE speakeasy_patrons SET visits=$3, spent_cash=$4, spent_omr=$5, last_at=now() WHERE district_id=$1 AND character_id=$2',
        [districtId, charId, Number(cur.visits) + 1, Number(cur.spent_cash) + cash, Number(cur.spent_omr) + omr]);
    } else {
      await client.query('UPDATE speakeasy_patrons SET visits=$3, spent_cash=$4, spent_omr=$5 WHERE district_id=$1 AND character_id=$2',
        [districtId, charId, Number(cur.visits) + 1, Number(cur.spent_cash) + cash, Number(cur.spent_omr) + omr]);
    }
    return { visits: Number(cur.visits) + 1, prior: cur.last_at };
  }
  if (isCashRound) {
    await client.query('INSERT INTO speakeasy_patrons (district_id, character_id, visits, spent_cash, spent_omr) VALUES ($1,$2,1,$3,$4)',
      [districtId, charId, cash, omr]);
  } else {
    await client.query('INSERT INTO speakeasy_patrons (district_id, character_id, visits, spent_cash, spent_omr, last_at) VALUES ($1,$2,1,$3,$4,to_timestamp(0))',
      [districtId, charId, cash, omr]);
  }
  return { visits: 1, prior: null };
}

async function chargeNotoriety(client: PoolClientLike, districtId: DomainValue, row: DomainValue, charId: DomainValue, want: DomainValue) {
  const now = Date.now();
  const cur = (await client.query('SELECT noto_used, noto_at FROM speakeasy_patrons WHERE district_id=$1 AND character_id=$2 FOR UPDATE', [districtId, charId])).rows[0];
  const refill = cur ? (now - new Date(cur.noto_at).getTime()) / (24 * 3600 * 1000) * SPEAKEASY.PATRON_NOTORIETY_CAP : SPEAKEASY.PATRON_NOTORIETY_CAP;
  const usedAfter = Math.max(0, Number(cur?.noto_used || 0) - Math.max(0, refill));
  const allowed = Math.max(0, Math.min(want, SPEAKEASY.PATRON_NOTORIETY_CAP - usedAfter));
  const newUsed = usedAfter + allowed;
  if (cur) await client.query('UPDATE speakeasy_patrons SET noto_used=$3, noto_at=now() WHERE district_id=$1 AND character_id=$2', [districtId, charId, newUsed]);
  else if (allowed > 0) await client.query('INSERT INTO speakeasy_patrons (district_id, character_id, noto_used, noto_at) VALUES ($1,$2,$3,now())', [districtId, charId, newUsed]);
  if (allowed > 0) await bumpNotoriety(client, row, allowed);
  return allowed;
}

export async function visitSpeakeasy(ch: CharacterRecord, owner: DomainValue, districtId: DomainValue, roundId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const round = speakeasyRoundOf(roundId);
  if (!round) throw new GameError('bad_round', 'No such round on the menu.');
  if (jailed(ch)) throw new GameError('jailed', 'No nights out from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to be out on the town.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't be seen at the club while you're supposed to be to ground.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== districtId) throw new GameError('travel', "You're not in that district — go there first.");
  if (owner.id === ch.id) throw new GameError('own_club', "You don't buy rounds at your own joint.");
  const row = (await client.query('SELECT * FROM speakeasies WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!row || row.owner_character !== owner.id) throw new GameError('gone', 'The club changed hands — try again.');
  if (isShut(row)) throw new GameError('shut', 'The place is dark — the Prohibition boys shut it down. Come back later.');
  if (Number(ch.cash) < round.cost) throw new GameError('cash', `That round runs ${usd(round.cost)}.`);
  const prior = (await client.query('SELECT visits, spent_cash, last_at FROM speakeasy_patrons WHERE district_id=$1 AND character_id=$2', [districtId, ch.id])).rows[0];
  const roundCool = prior && Number(prior.visits) > 0 && Number(prior.spent_cash) > 0 ? coolLeft(new Date(prior.last_at).getTime() + SPEAKEASY.VISIT_CD_MS) : 0;
  if (roundCool)
    throw new GameError('cooldown', `You were just here — give the room ${coolWait(roundCool)}.`, { cooldownSeconds: roundCool });
  const fee = Math.ceil(round.cost * 0.01), tax = Math.ceil(round.cost * 0.01);
  const net = round.cost - fee - tax;
  ch.cash = Number(ch.cash) - round.cost;
  owner.cash = Number(owner.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -round.cost, reason: 'speakeasy:round', counterparty: owner.id });
  await h.ledger(client, { characterId: owner.id, currency: 'cash', amount: net, reason: 'speakeasy:round', counterparty: ch.id });
  const cellarBefore = Math.max(0, Number(row.cellar_units || 0));
  const useCellar = cellarBefore > 0;
  const neonDiaryMult = diaryPerksOf(h.owned?.diaries).neonPatronageMult;
  const hostMasteryMult = masteryFx(h, 'hospitality');
  const prestigeGain = Math.round((useCellar ? Number(round.prestige) * 1.5 : Number(round.prestige)) * neonDiaryMult * hostMasteryMult);
  if (useCellar) {
    await client.query(
      'UPDATE speakeasies SET prestige = prestige + $2, cellar_units = GREATEST(0, cellar_units - 1) WHERE district_id=$1',
      [districtId, prestigeGain],
    );
  } else {
    await client.query('UPDATE speakeasies SET prestige = prestige + $2 WHERE district_id=$1', [districtId, prestigeGain]); // club row already locked
  }
  const lvl = levelOf(Number(ch.respect));
  const guestEstate = await estateBonusesOf(client, ch.account_id);
  const hostEstate = useCellar && owner.account_id ? await estateBonusesOf(client, String(owner.account_id)) : null;
  const sommelierMult = 1 + (hostEstate?.speakeasyGuestBonus || 0);
  const tonicEnergyGain = useCellar ? Math.round(10 * sommelierMult) : 0;
  const tonicNerveGain = useCellar ? Math.round(5 * sommelierMult) : 0;
  const maxE = energyCapOf(lvl, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h.acct, 'energy')) + guestEstate.energyCapBonus;
  const maxN = nerveCapOf(lvl, h.owned?.disciplines, ladderFx(h.acct, 'nerve')) + (h.owned?.curator100?.has?.('crimes') ? 2 : 0);
  const energyBefore = Number(ch.energy || 0);
  if (tonicEnergyGain > 0) {
    ch.energy = Math.max(energyBefore, Math.min(maxE, energyBefore + tonicEnergyGain));
  }
  const energyRestored = Math.max(0, Math.round(Number(ch.energy || 0) - energyBefore));
  const nerveBefore = Number(ch.nerve || 0);
  ch.nerve = Math.max(nerveBefore, Math.min(maxN, nerveBefore + 8 + tonicNerveGain));
  const nerveRestored = Math.max(0, Math.round(Number(ch.nerve) - nerveBefore));
  const heatBefore = Number(ch.heat || 0);
  ch.heat = Math.max(0, heatBefore - 4);
  const heatCooled = Math.max(0, Math.round(heatBefore - Number(ch.heat)));
  const p = await bumpPatron(client, districtId, ch.id, { cash: round.cost }); // the patron leaf row (ensures it exists)
  await chargeNotoriety(client, districtId, row, ch.id, SPEAKEASY.ROUND_NOTORIETY); // a busy bar draws heat — capped per patron (anti-grief)
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]); // singleton LAST (audit LOW-1: keep the canonical characters→leaves→singletons order — no latent deadlock trap)
  await h.bumpDaily(client, ch.id, 'speakeasy', 1);
  await bumpMastery(client, h, ch, 'hospitality', 'speakeasy_pour');
  let hotLoot: unknown = null;
  await client.query('SAVEPOINT speakeasy_visit_hl');
  try {
    const hl = await rollActivityHotLoot(client, h, ch, {
      source: 'speakeasy_visit',
      dropChance: Math.min(0.95, 0.15 * guestEstate.hotLootLuckMult),
      pityDelta: 1,
      isHuman: !h.acct?.agent_flag,
    });
    hotLoot = hl.drop;
    await client.query('RELEASE SAVEPOINT speakeasy_visit_hl');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT speakeasy_visit_hl').catch(() => {});
  }
  const regular = p.visits >= SPEAKEASY.REGULAR_VISITS;
  await h.notify(client, owner.id, 'speakeasy_round', { from: ch.name, round: round.name, net });
  bus.emit('streets', { type: 'speakeasy_round', by: ch.name, at: row.name || districtId });
  await h.track(client, ch.account_id, 'speakeasy_round', { district: districtId, round: roundId, cost: round.cost, cellarTonic: useCellar });
  return {
    ok: true, district: districtId, round: round.name, paid: round.cost, toOwner: net, visits: p.visits, regular,
    energyRestored, nerveRestored, heatCooled,
    tonic: useCellar ? { energy: energyRestored, nerveBonus: tonicNerveGain, sommelierBoosted: (hostEstate?.speakeasyGuestBonus || 0) > 0 } : null,
    ...(hotLoot ? { hotLoot } : {}),
  };
}

export async function districtSpeakeasySportBonus(
  client: PoolClientLike,
  districtId: DomainValue,
  actorGangId: DomainValue,
  actorCharId: DomainValue,
): Promise<{ active: boolean; powerMult: number; allied: boolean; clubName: string | null; ownerName: string | null; district: string }> {
  const dist = String(districtId || '');
  if (!dist) return { active: false, powerMult: 1, allied: false, clubName: null, ownerName: null, district: dist };
  const row = (await client.query(
    `SELECT s.district_id, s.owner_character, s.name, s.cellar_units, s.shut_until,
            c.name AS owner_name, gm.gang_id AS owner_gang
       FROM speakeasies s
       JOIN characters c ON c.id = s.owner_character
       LEFT JOIN gang_members gm ON gm.character_id = s.owner_character
      WHERE s.district_id=$1`,
    [dist],
  )).rows[0] as {
    district_id?: string;
    owner_character?: string;
    name?: string | null;
    cellar_units?: number | string;
    shut_until?: string | Date | null;
    owner_name?: string | null;
    owner_gang?: string | null;
  } | undefined;
  if (!row || isShut(row) || Number(row.cellar_units || 0) <= 0) {
    return { active: false, powerMult: 1, allied: false, clubName: null, ownerName: null, district: dist };
  }
  const ownClub = Boolean(actorCharId && String(row.owner_character) === String(actorCharId));
  const sameGang = Boolean(actorGangId && row.owner_gang && String(actorGangId) === String(row.owner_gang));
  const pact = !ownClub && !sameGang && actorGangId && row.owner_gang
    ? Boolean(await pactActive(client, actorGangId, row.owner_gang))
    : false;
  const allied = ownClub || sameGang || pact;
  let ownerHospLvl = 1;
  try {
    const hRow = (await client.query(
      "SELECT xp FROM masteries WHERE character_id=$1 AND track_id='hospitality'",
      [row.owner_character],
    )).rows[0];
    ownerHospLvl = masteryLvlOf(Number(hRow?.xp || 0));
  } catch { ownerHospLvl = 1; }
  const powerMult = allied ? (ownerHospLvl >= 30 ? 1.10 : 1.08) : 1.05;
  const prestigeGain = ownClub ? 2 : 5;
  await client.query(
    'UPDATE speakeasies SET prestige = prestige + $2 WHERE district_id=$1',
    [row.district_id, prestigeGain],
  );
  return {
    active: true,
    powerMult,
    allied,
    clubName: row.name ? String(row.name) : `${dist} Speakeasy`,
    ownerName: row.owner_name ? String(row.owner_name) : null,
    district: dist,
  };
}

export async function neonSpeakeasyCompOf(
  db: Queryable,
): Promise<{
  active: boolean;
  district: 'neon';
  clubName: string | null;
  ownerName: string | null;
  cellarUnits: number;
  energyComp: number;
}> {
  const row = (await db.query(
    `SELECT s.district_id, s.owner_character, s.name, s.cellar_units, s.shut_until,
            c.name AS owner_name
       FROM speakeasies s
       JOIN characters c ON c.id = s.owner_character
      WHERE s.district_id='neon'`,
  )).rows[0] as {
    name?: string | null;
    cellar_units?: number | string;
    shut_until?: string | Date | null;
    owner_name?: string | null;
  } | undefined;
  const units = Math.max(0, Number(row?.cellar_units || 0));
  if (!row || isShut(row) || units <= 0) {
    return { active: false, district: 'neon', clubName: null, ownerName: null, cellarUnits: 0, energyComp: 0 };
  }
  return {
    active: true,
    district: 'neon',
    clubName: row.name ? String(row.name) : 'Neon Mile Speakeasy',
    ownerName: row.owner_name ? String(row.owner_name) : null,
    cellarUnits: units,
    energyComp: 1,
  };
}

export async function recordNeonDenPatronage(
  client: PoolClientLike,
): Promise<{ active: boolean; clubName: string | null; ownerName: string | null; energyComp: number }> {
  const upd = await client.query<{ name?: string | null; owner_character?: string | null }>(
    `UPDATE speakeasies
        SET prestige = prestige + 1,
            cellar_units = cellar_units - 1
      WHERE district_id = 'neon'
        AND cellar_units > 0
        AND (shut_until IS NULL OR shut_until <= now())
      RETURNING name, owner_character`,
  );
  const row = upd.rows[0];
  if (!row) return { active: false, clubName: null, ownerName: null, energyComp: 0 };
  const ownerRow = row.owner_character
    ? (await client.query<{ name?: string | null }>('SELECT name FROM characters WHERE id=$1', [row.owner_character])).rows[0]
    : null;
  return {
    active: true,
    clubName: row.name ? String(row.name) : 'Neon Mile Speakeasy',
    ownerName: ownerRow?.name ? String(ownerRow.name) : null,
    energyComp: 1,
  };
}

export async function stockSpeakeasyCellar(ch: CharacterRecord, districtId: DomainValue, goodId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertSpeakeasyActor(ch, 'stock the cellar');
  const good = String(goodId || '').trim().toLowerCase();
  const isFrontReserve = good === 'courage' || good === 'cellar_reserve';
  const isStash = good === 'stash';
  if (good !== 'gin' && good !== 'shine' && !isFrontReserve && !isStash) {
    throw new GameError('bad_good', "Stock the speakeasy cellar with 'gin', 'shine', 'courage' (cellar_reserve), or 'stash'.");
  }
  const row = districtId
    ? (await client.query('SELECT * FROM speakeasies WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0]
    : (await client.query('SELECT * FROM speakeasies WHERE owner_character=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!row || row.owner_character !== ch.id) throw new GameError('no_club', "You don't run that house.");
  if (ch.loc !== row.district_id) throw new GameError('travel', "You're not in that district — bring the crates to the door.");
  const curUnits = Math.max(0, Number(row.cellar_units || 0));
  if (curUnits >= 50) throw new GameError('full', 'The cellar is already stocked to capacity (50 units).');
  let consumed = 5;
  let unitsAdded = 10;
  let sourceKind = 'cargo';
  if (isFrontReserve) {
    const have = Number(h.owned?.items?.courage || 0);
    if (have < 1) throw new GameError('no_item', 'Stocking a Double Cellar Reserve takes 1× Liquid Courage (crafted at a Nightclub Front).');
    const left = have - 1;
    if (h.owned?.items) h.owned.items.courage = left;
    await client.query('DELETE FROM character_items WHERE character_id=$1 AND item_id=$2', [ch.id, 'courage']);
    if (left > 0) await client.query('INSERT INTO character_items (character_id, item_id, qty) VALUES ($1,$2,$3)', [ch.id, 'courage', left]);
    consumed = 1;
    unitsAdded = 20;
    sourceKind = 'front_reserve';
  } else if (isStash) {
    const candidates = (h.owned?.stash || [])
      .filter((s: DomainValue) => Number(s.qty || 0) >= 2)
      .sort((a: DomainValue, b: DomainValue) => Number(b.quality || 0) - Number(a.quality || 0));
    const chosen = candidates[0];
    if (!chosen) throw new GameError('stash', 'Stocking a House Reserve from the Kitchen takes at least 2 units of cooked stash.');
    chosen.qty = Number(chosen.qty) - 2;
    consumed = 2;
    unitsAdded = 20;
    sourceKind = 'kitchen_stash';
  } else {
    const have = Number(h.owned?.cargo?.[good] || 0);
    if (have < 5) throw new GameError('cargo', `Stocking the cellar takes 5 units of ${good} (you carry ${have}).`);
    const left = have - 5;
    await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [ch.id, good]);
    if (left > 0) await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [ch.id, good, left]);
    if (h.owned?.cargo) h.owned.cargo[good] = left;
  }
  const cellarMasterBonus = hasMasteryUnlock(h.owned, 'hospitality', 20) ? 5 : 0;
  const velvetAlchBonus = hasTriadSynergy(
    { muscle: effectiveStat(ch, 'muscle', h.owned), cunning: effectiveStat(ch, 'cunning', h.owned), speed: effectiveStat(ch, 'speed', h.owned) },
    h.owned,
    'velvet_alchemist',
  ) ? 5 : 0;
  const totalAdded = unitsAdded + cellarMasterBonus + velvetAlchBonus;
  const nextUnits = Math.min(50, curUnits + totalAdded);
  await client.query('UPDATE speakeasies SET cellar_units=$2 WHERE district_id=$1', [row.district_id, nextUnits]);
  await h.bumpDaily(client, ch.id, 'speakeasy', 1);
  await bumpMastery(client, h, ch, 'hospitality', 'cellar_stock');
  return {
    ok: true, op: 'speakeasy_stock', district: row.district_id, good, sourceKind, consumed, unitsAdded: totalAdded, cellarUnits: nextUnits, cellarCap: 50,
    ...(cellarMasterBonus + velvetAlchBonus > 0 ? { hospitalityBonusUnits: cellarMasterBonus + velvetAlchBonus } : {}),
    effects: { incomeBonusPct: 15, standoverDefBonusPct: 20, sportCornerBonusPct: 5, visitorTonic: '+10 energy / +5 nerve' },
  };
}

export async function bottleService(ch: CharacterRecord, districtId: DomainValue, bottleId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const bottle = speakeasyBottleOf(bottleId);
  if (!bottle) throw new GameError('bad_bottle', 'No such bottle on the list.');
  if (jailed(ch)) throw new GameError('jailed', 'No bottle service from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to be out on the town.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't be seen at the club while you're supposed to be to ground.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== districtId) throw new GameError('travel', "You're not in that district — go there first.");
  const row = (await client.query('SELECT * FROM speakeasies WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!row) throw new GameError('no_club', "There's no club in that district.");
  if (isShut(row)) throw new GameError('shut', 'The place is dark — the Prohibition boys shut it down. Come back later.');
  const ownerAcct = row.owner_character
    ? (await client.query(
      `SELECT COALESCE(ap.agent_flag, false) AS agent_flag
         FROM characters c
         LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
        WHERE c.id = $1`,
      [row.owner_character],
    )).rows[0]
    : null;
  if (ownerAcct && Boolean(h.acct?.agent_flag) !== Boolean(ownerAcct.agent_flag)) {
    throw new GameError('agent_market', 'Human and agent accounts cannot run cross-cohort bottle service.');
  }
  await spendOmr(client, h, bottle.omr, 'vanity:speakeasy'); // a $OMR burn (rides vanity:%)
  const p = await bumpPatron(client, districtId, ch.id, { omr: bottle.omr });
  await client.query('UPDATE speakeasies SET prestige = prestige + $2 WHERE district_id=$1', [districtId, bottle.prestige]);
  await h.bumpDaily(client, ch.id, 'speakeasy', 1);
  const guestEstate = await estateBonusesOf(client, ch.account_id);
  let hotLoot: unknown = null;
  await client.query('SAVEPOINT speakeasy_bottle_hl');
  try {
    const hl = await rollActivityHotLoot(client, h, ch, {
      source: 'speakeasy_bottle',
      dropChance: Math.min(0.95, 0.25 * guestEstate.hotLootLuckMult),
      pityDelta: 1,
      isHuman: !h.acct?.agent_flag,
    });
    hotLoot = hl.drop;
    await client.query('RELEASE SAVEPOINT speakeasy_bottle_hl');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT speakeasy_bottle_hl').catch(() => {});
  }
  bus.emit('streets', { type: 'speakeasy_bottle', by: ch.name, at: row.name || districtId, bottle: bottle.name });
  await h.track(client, ch.account_id, 'speakeasy_bottle', { district: districtId, bottle: bottleId, omr: bottle.omr });
  return { ok: true, district: districtId, bottle: bottle.name, spent: bottle.omr, visits: p.visits, ...(hotLoot ? { hotLoot } : {}) };
}

export async function playTable(
  ch: CharacterRecord,
  owner: DomainValue,
  districtId: DomainValue,
  stake: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  betTypeInput?: unknown,
) {
  const stakeObj = stake && typeof stake === 'object' && !Array.isArray(stake) ? stake as Record<string, unknown> : null;
  const rawBet = stakeObj ? stakeObj.bet : stake;
  const bet = parseStrictInt(rawBet, 'amount', 'Enter a whole-dollar table bet.');
  const betType = parseTableBetType(betTypeInput ?? stakeObj?.betType);
  const mode = TABLE_BET_MODES[betType];
  if (bet < SPEAKEASY.TABLE.MIN_BET) throw new GameError('min', `The table takes ${usd(SPEAKEASY.TABLE.MIN_BET)} minimum.`);
  if (bet > SPEAKEASY.TABLE.MAX_BET) throw new GameError('max', `The table caps at ${usd(SPEAKEASY.TABLE.MAX_BET)} a spin.`);
  if (jailed(ch)) throw new GameError('jailed', 'No table from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to be out on the town.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't be seen at the table while you're supposed to be to ground.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (ch.loc !== districtId) throw new GameError('travel', "You're not in that district — go there first.");
  const row = (await client.query('SELECT * FROM speakeasies WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!row || row.owner_character !== owner.id) throw new GameError('gone', 'The club changed hands — try again.');
  if (isShut(row)) throw new GameError('shut', 'The place is dark — the Prohibition boys shut it down. Come back later.');
  if (Number(ch.cash) < bet) throw new GameError('cash', 'Not that much in pocket.');
  const rake = Math.ceil(bet * SPEAKEASY.TABLE.RAKE_BPS / 10000);
  const wager = bet - rake;
  const roll = Math.random();
  const win = roll < mode.winP;
  ch.cash = Number(ch.cash) - bet;              // the patron pays the full bet
  owner.cash = Number(owner.cash) + rake;       // the club's cut, carved from the stake (a transfer, not a mint)
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -bet, reason: 'speakeasy:table:bet' });
  await h.ledger(client, { characterId: owner.id, currency: 'cash', amount: rake, reason: 'speakeasy:table:rake', counterparty: ch.id });
  let payout = 0;
  if (win) { payout = Math.floor(wager * mode.payoutMult); ch.cash = Number(ch.cash) + payout; await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: payout, reason: 'speakeasy:table:win' }); }
  await h.rngLog(client, ch.id, `speakeasy:table:${districtId}`, Math.round(roll * 1e4) / 1e4, win ? `win $${payout} (${betType})` : `loss (${betType})`);
  await chargeNotoriety(client, districtId, row, ch.id, SPEAKEASY.TABLE.NOTORIETY); // gambling draws heat — capped per patron so a rival can't flood a club into a raid (audit HIGH-1)
  const sameFamily = Boolean(h.owned?.gangId && h.victimOwned?.gangId === h.owned.gangId);
  if (bet >= MASTERY.GAMBLER_MIN_STAKE && !sameFamily) {
    const xpSlot = await takeBoundedAccountDailyClaim(
      client,
      String(ch.account_id),
      dayOf(),
      'speakeasy_table_mastery',
      crypto.randomUUID().slice(0, 12),
      10,
    );
    if (xpSlot) await bumpMastery(client, h, ch, 'gambling', 'speakeasy');
  }
  await h.bumpDaily(client, ch.id, 'speakeasy', 1);
  bus.emit('streets', { type: 'speakeasy_table', by: ch.name, at: row.name || districtId, win, betType });
  await h.track(client, ch.account_id, 'speakeasy_table', { district: districtId, bet, win, betType });
  return { ok: true, district: districtId, bet, betType, payoutMult: mode.payoutMult, rake, win, payout, net: (win ? payout : 0) - bet, toOwner: rake };
}

function renownScore(cash: DomainValue, omr: DomainValue, ownPrestige: DomainValue) {
  const R = SPEAKEASY.RENOWN;
  return Math.floor(Number(cash) / R.CASH_PER + Number(omr) * R.OMR_WEIGHT + Number(ownPrestige) * R.OWNER_WEIGHT);
}

async function resetClubToNewOwner(client: PoolClientLike, districtId: DomainValue, newOwnerId: DomainValue, shut: DomainValue) {
  await client.query('DELETE FROM speakeasy_patrons WHERE district_id=$1', [districtId]);
  if (shut)
    await client.query('UPDATE speakeasies SET owner_character=$2, sale_price=NULL, decor_style=NULL, notoriety=0, notoriety_at=now() WHERE district_id=$1', [districtId, newOwnerId]);
  else
    await client.query('UPDATE speakeasies SET owner_character=$2, sale_price=NULL, decor_style=NULL, notoriety=0, notoriety_at=now(), income_at=now() WHERE district_id=$1', [districtId, newOwnerId]);
}

export async function listSpeakeasy(ch: CharacterRecord, price: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertSpeakeasyActor(ch, 'list your club');
  const p = parseStrictInt(price, 'price', 'Enter a whole-dollar asking price.');
  if (p < SPEAKEASY.SALE_MIN) throw new GameError('price', `Ask at least ${usd(SPEAKEASY.SALE_MIN)} for the place.`);
  if (p > SPEAKEASY.SALE_MAX) throw new GameError('price', `The most you can ask is ${usd(SPEAKEASY.SALE_MAX)}.`);
  const row = (await client.query('SELECT district_id FROM speakeasies WHERE owner_character=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!row) throw new GameError('no_club', "You don't run a house to sell.");
  await client.query('UPDATE speakeasies SET sale_price=$2 WHERE district_id=$1', [row.district_id, p]);
  await h.track(client, ch.account_id, 'speakeasy_list', { district: row.district_id, price: p });
  return { ok: true, district: row.district_id, salePrice: p };
}
export async function unlistSpeakeasy(ch: CharacterRecord, client: PoolClientLike, _h: ActionContext) {
  assertSpeakeasyActor(ch, 'unlist your club');
  const row = (await client.query('SELECT district_id, sale_price FROM speakeasies WHERE owner_character=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!row) throw new GameError('no_club', "You don't run a house.");
  if (row.sale_price == null) throw new GameError('not_listed', "The club isn't on the market.");
  await client.query('UPDATE speakeasies SET sale_price=NULL WHERE district_id=$1', [row.district_id]);
  return { ok: true, district: row.district_id, salePrice: null };
}

export async function buySpeakeasy(ch: CharacterRecord, seller: DomainValue, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't take the keys from a cell.");
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to be taking over a club.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't do a public sit-down while you're supposed to be to ground.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (levelOf(Number(ch.respect)) < SPEAKEASY.MIN_LEVEL)
    throw new GameError('level', `Running a house of your own opens up at level ${SPEAKEASY.MIN_LEVEL}.`);
  if (!isMade(h.acct)) throw new GameError('made', 'The room only hands a house to a made man. Pay your dues first.');
  if (ch.loc !== districtId) throw new GameError('travel', "You're not in that district — go there to take over.");
  if (seller.id === ch.id) throw new GameError('own_club', 'You already run that house.');
  const mine = (await client.query('SELECT district_id FROM speakeasies WHERE owner_character=$1', [ch.id])).rows[0];
  if (mine) throw new GameError('own', 'A man runs one house at a time — sell yours first.');
  const row = (await client.query('SELECT * FROM speakeasies WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!row || row.owner_character !== seller.id) throw new GameError('gone', 'The club changed hands — try again.');
  if (row.sale_price == null) throw new GameError('not_for_sale', "That club isn't on the market.");
  const price = Math.floor(Number(row.sale_price));
  if (Number(ch.cash) < price) throw new GameError('cash', `That club runs ${usd(price)}.`);
  const raid = await resolveRaid(seller, row, client, h);
  if (!raid.raided) {
    const incBoost = await clubIncomeMult(client, row, seller.account_id);
    const inc = accruedIncome(row, incBoost.mult);
    if (inc > 0) {
      const upkeep = Math.floor(inc * SPEAKEASY.UPKEEP_BPS / 10000);
      const netInc = inc - upkeep;
      seller.cash = Number(seller.cash) + netInc;
      await h.ledger(client, { characterId: seller.id, currency: 'cash', amount: inc, reason: 'speakeasy:income' });
      if (upkeep > 0) await h.ledger(client, { characterId: seller.id, currency: 'cash', amount: -upkeep, reason: 'speakeasy:upkeep' });
    }
  }
  const fee = Math.ceil(price * 0.01), tax = Math.ceil(price * 0.01);
  const net = price - fee - tax;
  ch.cash = Number(ch.cash) - price;
  seller.cash = Number(seller.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'speakeasy:buyout', counterparty: seller.id });
  await h.ledger(client, { characterId: seller.id, currency: 'cash', amount: net, reason: 'speakeasy:buyout', counterparty: ch.id });
  await resetClubToNewOwner(client, districtId, ch.id, isShut(row)); // a fresh house — see the helper
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]); // singleton LAST (canonical order)
  await h.notify(client, seller.id, 'speakeasy_sold', { district: districtId, net });
  bus.emit('streets', { type: 'speakeasy_buyout', by: ch.name, from: seller.name, district: districtId });
  await h.track(client, ch.account_id, 'speakeasy_buyout', { district: districtId, price });
  return { ok: true, district: districtId, paid: price, toSeller: net, tier: Number(row.tier), name: row.name || null, raid: raid.raided ? raid : undefined };
}

async function renownOfChar(client: PoolClientLike, characterId: DomainValue) {
  const p = (await client.query('SELECT COALESCE(SUM(spent_cash),0) sc, COALESCE(SUM(spent_omr),0) so FROM speakeasy_patrons WHERE character_id=$1', [characterId])).rows[0];
  const c = (await client.query('SELECT COALESCE(SUM(prestige),0) pr FROM speakeasies WHERE owner_character=$1', [characterId])).rows[0];
  return renownScore(p.sc, p.so, c.pr);
}

export async function applyDecor(ch: CharacterRecord, styleId: DomainValue, client: PoolClientLike, _h: ActionContext) {
  assertSpeakeasyActor(ch, 'redecorate your club');
  const style = styleId == null || styleId === '' ? null : String(styleId);
  if (style !== null && !decorStyleOf(style)) throw new GameError('bad_style', 'No such decor style.');
  const row = (await client.query('SELECT district_id FROM speakeasies WHERE owner_character=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!row) throw new GameError('no_club', "You don't run a house to decorate.");
  if (style !== null) {
    const need = styleUnlockOf(style); // a renown threshold → an EARNED style; undefined → a bought (Store) style
    if (need != null) {
      const renown = await renownOfChar(client, ch.id);
      if (renown < need) throw new GameError('renown', `${art(decorStyleOf(style), 'The')} style unlocks at ${need} renown — be seen more.`);
    } else {
      const owned = (await client.query('SELECT 1 FROM store_cosmetics WHERE account_id=$1 AND style=$2', [ch.account_id, style])).rows[0];
      if (!owned) throw new GameError('locked', "You don't own that decor style — buy it in the Store.");
    }
  }
  await client.query('UPDATE speakeasies SET decor_style=$2 WHERE district_id=$1', [row.district_id, style]);
  return { ok: true, district: row.district_id, decor: style, decorName: style ? decorStyleOf(style) : null };
}

export async function standoverSpeakeasy(ch: CharacterRecord, owner: DomainValue, districtId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const S = SPEAKEASY.STANDOVER;
  assertStreetActor(ch, { msgs: {
    jailed: 'No muscle work from lockup.',
    hosp: "You're in no shape to lean on anyone.",
    safe: "You can't run a standover while you're supposed to be to ground.",
    witpro: "You're in protective custody — keep your head down." } });
  if (hospitalized(owner)) throw new GameError('hosp', "They're under the Doc's care — even we have rules."); // audit F1: shakedown parity
  if (safeHoused(owner)) throw new GameError('safe_target', "They've gone to ground and shuttered the street.");
  if (sleepWindowActive(owner, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  if (witproActive(owner)) throw new GameError('witpro', 'They vanished into witness protection.');
  if (levelOf(Number(ch.respect)) < SPEAKEASY.MIN_LEVEL) throw new GameError('level', `Standing over a made man's club takes level ${SPEAKEASY.MIN_LEVEL}.`);
  if (!isMade(h.acct)) throw new GameError('made', 'The room only hands a house to a made man. Pay your dues first.');
  if (ch.loc !== districtId) throw new GameError('travel', "You're not in that district — go there to lean on the place.");
  if (owner.id === ch.id) throw new GameError('own_club', "You don't stand over your own joint.");
  if (h.owned.gangId && h.victimOwned.gangId === h.owned.gangId) throw new GameError('family', "They're family. Omertà.");
  if (h.owned.crewId && h.victimOwned.crewId === h.owned.crewId && !h.victimAcct?.rat) {
    throw new GameError('crew', "They're in your crew.");
  }
  if (h.owned.gangId && h.victimOwned.gangId && h.owned.gangId !== h.victimOwned.gangId
    && await pactActive(client, h.owned.gangId, h.victimOwned.gangId)) {
    throw new GameError('pact', 'A sworn family treaty bars standing over their club — break the pact first.');
  }
  const mine = (await client.query('SELECT district_id FROM speakeasies WHERE owner_character=$1', [ch.id])).rows[0];
  if (mine) throw new GameError('own', 'A man runs one house — you already have yours.');
  const row = (await client.query('SELECT * FROM speakeasies WHERE district_id=$1 FOR UPDATE', [districtId])).rows[0];
  if (!row || row.owner_character !== owner.id) throw new GameError('gone', 'The club changed hands — try again.');
  if (isShut(row)) throw new GameError('shut', 'The place is already dark — nothing to take.');
  const overCool = coolLeft(row.standover_cd_until);
  if (overCool)
    throw new GameError('cooldown', `Someone leaned on this place recently — let it cool off for ${coolWait(overCool)}.`, { cooldownSeconds: overCool });
  const price = assessedValueOf(row.tier);
  if (Number(ch.cash) < S.FEE + price)
    throw new GameError('cash', `A standover runs ${usd(S.FEE)} up front and you'd owe ${usd(price)} for the place on a win — bring ${usd(S.FEE + price)}.`);
  ch.cash = Number(ch.cash) - S.FEE;
  ch.heat = Math.min(100, Number(ch.heat || 0) + S.HEAT);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -S.FEE, reason: 'speakeasy:standover' });
  await client.query('UPDATE speakeasies SET standover_cd_until=$2 WHERE district_id=$1', [districtId, new Date(Date.now() + S.CD_MS)]);
  const defCtx = { owned: h.victimOwned };
  const atk = (effectiveStat(ch, 'muscle', h.owned) + effectiveStat(ch, 'cunning', h.owned) * 0.5)
    * skillMult(h, 'bruiser', SKILLS.FX.BRUISER_MULT)
    * skillMult(h, 'made_man', SKILLS.FX.MADE_MAN_MULT)
    * masteryFx(h, 'muscle');
  const ownerEstate = owner.account_id ? await estateBonusesOf(client, String(owner.account_id)) : null;
  const cellarUnits = Math.max(0, Number(row.cellar_units || 0));
  const cellarDefMult = cellarUnits > 0 ? 1.2 : 1;
  const estateDefMult = ownerEstate ? ownerEstate.defenseCombatMult : 1;
  const def = (effectiveStat(owner, 'muscle', h.victimOwned) + effectiveStat(owner, 'cunning', h.victimOwned) * 0.5)
    * skillMult(defCtx, 'bruiser', SKILLS.FX.BRUISER_MULT)
    * skillMult(defCtx, 'made_man', SKILLS.FX.MADE_MAN_MULT)
    * masteryFx(defCtx, 'muscle')
    * cellarDefMult
    * estateDefMult;
  let p = Math.max(S.MIN_P, Math.min(S.MAX_P, S.BASE_P + (atk - def) / S.STAT_SCALE));
  if (process.env.SPEAKEASY_STANDOVER_P != null) p = Number(process.env.SPEAKEASY_STANDOVER_P); // TEST-ONLY (the raid precedent)
  const roll = Math.random();
  const won = roll < p;
  const chance = Math.round(p * 1000) / 1000;
  await h.bumpDaily(client, ch.id, 'speakeasy', 1);
  await h.rngLog(client, ch.id, `speakeasy:standover:${districtId}`, Math.round(roll * 1e4) / 1e4, won ? `won (p ${p.toFixed(3)})` : `repelled (p ${p.toFixed(3)})`);
  if (!won) {
    ch.health = Math.max(1, Number(ch.health) - rand(10, 25)); // the club's security saw you off
    await h.notify(client, owner.id, 'standover_repelled', { from: ch.name, district: districtId });
    bus.emit('streets', { type: 'speakeasy_standover', by: ch.name, at: row.name || districtId, won: false });
    await h.track(client, ch.account_id, 'speakeasy_standover', { district: districtId, won: false, chance });
    return { ok: true, won: false, feePaid: S.FEE, district: districtId, chance, cellarDefended: cellarUnits > 0 };
  }
  await bumpMastery(client, h, ch, 'muscle', 'standover'); // THE TRADES — the hostile takeover of a whole club
  await resolveRaid(owner, row, client, h); // fines the owner + may shutter the club before handover (isShut carried below)
  const fee = Math.ceil(price * 0.01), tax = Math.ceil(price * 0.01), net = price - fee - tax;
  ch.cash = Number(ch.cash) - price;
  owner.cash = Number(owner.cash) + net;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: 'speakeasy:buyout', counterparty: owner.id });
  await h.ledger(client, { characterId: owner.id, currency: 'cash', amount: net, reason: 'speakeasy:buyout', counterparty: ch.id });
  await resetClubToNewOwner(client, districtId, ch.id, isShut(row)); // the cooldown set above survives this
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]); // singleton LAST
  await h.notify(client, owner.id, 'standover_lost', { from: ch.name, district: districtId, net });
  bus.emit('streets', { type: 'speakeasy_standover', by: ch.name, from: owner.name, at: row.name || districtId, won: true });
  await h.track(client, ch.account_id, 'speakeasy_standover', { district: districtId, won: true, price, chance });
  return { ok: true, won: true, feePaid: S.FEE, paid: price, toOwner: net, tier: Number(row.tier), name: row.name || null, district: districtId, chance, cellarDefended: cellarUnits > 0 };
}

export async function nightlifeLeaderboard(pool: DbPool, characterId: DomainValue) {
  const patrons = (await pool.query(
    `SELECT p.character_id, p.spent_cash, p.spent_omr, c.name FROM speakeasy_patrons p
       JOIN characters c ON c.id = p.character_id AND c.alive AND NOT c.is_npc
       JOIN account_persistent a ON a.account_id = c.account_id AND NOT a.agent_flag`)).rows;
  const clubs = (await pool.query(
    `SELECT s.owner_character, s.prestige, c.name FROM speakeasies s
       JOIN characters c ON c.id = s.owner_character AND c.alive AND NOT c.is_npc
       JOIN account_persistent a ON a.account_id = c.account_id AND NOT a.agent_flag`)).rows;
  const agg = new Map<DomainValue, DomainValue>();
  const bump = (id: DomainValue, name: DomainValue, f: DomainValue) => { const e = agg.get(id) || { name, cash: 0, omr: 0, ownPrestige: 0 }; f(e); if (name && !e.name) e.name = name; agg.set(id, e); };
  for (const p of patrons) bump(p.character_id, p.name, (e: DomainValue) => { e.cash += Number(p.spent_cash); e.omr += Number(p.spent_omr); });
  for (const cl of clubs) bump(cl.owner_character, cl.name, (e: DomainValue) => { e.ownPrestige += Number(cl.prestige); });
  const board = [...agg.entries()].map(([id, e]: DomainValue) => {
    const score = renownScore(e.cash, e.omr, e.ownPrestige);
    return { name: e.name, renown: score, rank: renownRankOf(score).name, you: id === characterId };
  }).filter((x: DomainValue) => x.renown > 0).sort((a: DomainValue, b: DomainValue) => b.renown - a.renown).slice(0, 15);
  return { board };
}

export async function speakeasyOwnedFromRow(pool: DomainValue, row: DomainValue) {
  if (!row) return null;
  const tier = speakeasyTierOf(row.tier), next = speakeasyTierOf(Number(row.tier) + 1);
  const shut = isShut(row);
  const incBoost = await clubIncomeMult(pool, row);
  return { district: row.district_id, name: row.name || null, tier: Number(row.tier), tierName: tier?.name || null,
    incomePerHr: Math.round((tier?.incomePerHr || 0) * incBoost.mult), pending: accruedIncome(row, incBoost.mult),
    incomeMult: incBoost.mult, cellarBoostActive: incBoost.cellarStocked, wineCellarActive: incBoost.wineCellarActive,
    prestige: Math.round(Number(row.prestige)),
    cellarUnits: Math.max(0, Number(row.cellar_units || 0)), cellarCap: 50,
    notoriety: Math.round(decayedNotoriety(row)), raidRisk: decayedNotoriety(row) >= SPEAKEASY.RAID_THRESHOLD,
    shutSeconds: shut ? Math.ceil((new Date(row.shut_until).getTime() - Date.now()) / 1000) : 0,
    salePrice: row.sale_price == null ? null : Math.floor(Number(row.sale_price)),
    decor: row.decor_style || null, decorName: row.decor_style ? decorStyleOf(row.decor_style) : null,
    assessedValue: assessedValueOf(row.tier), // the STANDOVER forced-sale price if a rival leans on you
    standoverCdSeconds: row.standover_cd_until && new Date(row.standover_cd_until) > new Date()
      ? Math.ceil((new Date(row.standover_cd_until).getTime() - Date.now()) / 1000) : 0,
    nextTier: next ? { tier: next.tier, name: next.name, cost: next.cost } : null };
}

export async function speakeasyOwnedOf(pool: DomainValue, characterId: DomainValue) {
  const row = (await pool.query('SELECT * FROM speakeasies WHERE owner_character=$1', [characterId])).rows[0];
  return speakeasyOwnedFromRow(pool, row);
}

export async function speakeasyBoard(pool: DbPool, characterId: DomainValue) {
  const clubs = (await pool.query(
    `SELECT s.district_id, s.owner_character, s.name, s.tier, s.prestige, s.cellar_units, s.shut_until, s.sale_price, s.decor_style, s.standover_cd_until, c.name AS owner_name
       FROM speakeasies s JOIN characters c ON c.id = s.owner_character`)).rows;
  const patrons = (await pool.query(
    `SELECT p.district_id, p.character_id, p.visits, p.spent_cash, p.spent_omr, c.name
       FROM speakeasy_patrons p JOIN characters c ON c.id = p.character_id AND c.alive`)).rows;
  const byClub = new Map<DomainValue, DomainValue>();
  for (const p of patrons) {
    if (Number(p.visits) <= 0) continue; // a pure table-player (no rounds/bottles) isn't "seen" on the guest list
    if (!byClub.has(p.district_id)) byClub.set(p.district_id, []);
    byClub.get(p.district_id).push({ name: p.name, visits: Number(p.visits),
      spent: Math.floor(Number(p.spent_cash)), omr: Math.floor(Number(p.spent_omr)),
      regular: Number(p.visits) >= SPEAKEASY.REGULAR_VISITS, you: p.character_id === characterId });
  }
  const map = clubs.map((s: DomainValue) => {
    const tier = speakeasyTierOf(s.tier);
    const list = (byClub.get(s.district_id) || []).sort((a: DomainValue, b: DomainValue) => (b.spent + b.omr * 500) - (a.spent + a.omr * 500));
    return { district: s.district_id, owner: s.owner_name, name: s.name || null, mine: s.owner_character === characterId,
      tier: Number(s.tier), tierName: tier?.name || null, prestige: Math.round(Number(s.prestige)),
      cellarUnits: Math.max(0, Number(s.cellar_units || 0)),
      cellarBoostActive: Math.max(0, Number(s.cellar_units || 0)) > 0,
      salePrice: s.sale_price == null ? null : Math.floor(Number(s.sale_price)),
      decor: s.decor_style || null, decorName: s.decor_style ? decorStyleOf(s.decor_style) : null,
      assessedValue: assessedValueOf(s.tier), // the STANDOVER forced-sale price a rival would pay to take it
      standoverProtected: !!(s.standover_cd_until && new Date(s.standover_cd_until) > new Date()),
      shut: isShut(s), regulars: list.filter((x: DomainValue) => x.regular).length, guestList: list.slice(0, 8) };
  }).sort((a: DomainValue, b: DomainValue) => b.prestige - a.prestige);
  const open = DISTRICTS.filter((d: DomainValue) => !clubs.find((c: DomainValue) => c.district_id === d.id)).map((d: DomainValue) => d.id);
  let myCash = 0, myOmr = 0, myPrestige = 0;
  for (const p of patrons) if (p.character_id === characterId) { myCash += Number(p.spent_cash); myOmr += Number(p.spent_omr); }
  for (const s of clubs) if (s.owner_character === characterId) myPrestige += Number(s.prestige);
  const myRenown = renownScore(myCash, myOmr, myPrestige);
  return { clubs: map, open, rounds: SPEAKEASY.ROUNDS, bottles: SPEAKEASY.BOTTLES,
    table: {
      minBet: SPEAKEASY.TABLE.MIN_BET, maxBet: SPEAKEASY.TABLE.MAX_BET, rakeBps: SPEAKEASY.TABLE.RAKE_BPS,
      betTypes: Object.entries(TABLE_BET_MODES).map(([id, m]) => ({ id, label: m.label, payoutMult: m.payoutMult, winP: m.winP })),
    },
    yourRenown: { renown: myRenown, rank: renownRankOf(myRenown).name },
    decorStyles: SPEAKEASY.DECOR_STYLES, styleUnlocks: SPEAKEASY.RENOWN.STYLE_UNLOCKS,
    saleMin: SPEAKEASY.SALE_MIN, saleMax: SPEAKEASY.SALE_MAX,
    standover: { fee: SPEAKEASY.STANDOVER.FEE }, // the forced-sale challenge (assessed price is per-club)
    openCost: SPEAKEASY.OPEN_COST, minLevel: SPEAKEASY.MIN_LEVEL };
}

export async function wipeSpeakeasyAtDeath(client: PoolClientLike, characterId: DomainValue) {
  await client.query('DELETE FROM speakeasy_patrons WHERE character_id=$1', [characterId]);
  await client.query("DELETE FROM speakeasy_patrons WHERE district_id IN (SELECT district_id FROM speakeasies WHERE owner_character=$1)", [characterId]);
  await client.query('DELETE FROM speakeasies WHERE owner_character=$1', [characterId]);
}

// ── FOREVER LOOPS: LEVEL-1 RAID-IMMUNE "BACK BOOTH" (Chill Tuesday-Night Third Place) ───────────
const BOOTH_DRINKS: readonly { id: string; label: string }[] = Object.freeze([
  { id: 'rye', label: 'House Rye (on the house)' },
  { id: 'espresso', label: 'Midnight Espresso' },
  { id: 'gin', label: 'Bathtub Gin Fizz' },
  { id: 'seltzer', label: 'Cold Seltzer' },
]);
const BOOTH_TOAST_CD_MS = 10 * 60 * 1000;

export async function speakeasyBackBooth(db: Queryable, districtId: string) {
  const dist = DISTRICTS.find((d: DomainValue) => d.id === districtId) as { id: string; name: string } | undefined;
  if (!dist) throw new GameError('bad_district', 'No such district.');
  const club = (await db.query(
    `SELECT s.name, s.tier, c.name AS owner_name, s.shut_until
       FROM speakeasies s JOIN characters c ON c.id = s.owner_character
      WHERE s.district_id=$1`,
    [districtId],
  )).rows[0] as { name?: string | null; tier?: number; owner_name?: string; shut_until?: string | Date | null } | undefined;

  const toasts = (await db.query(
    `SELECT id, character_name, drink, message, created_at
       FROM speakeasy_booth_toasts
      WHERE district_id=$1
      ORDER BY created_at DESC
      LIMIT 20`,
    [districtId],
  )).rows as Array<{ id: string; character_name: string; drink: string; message: string; created_at: string | Date }>;

  const [caper, featuredCase] = await Promise.all([
    publicCaperSeedBoard(db).catch(() => null),
    featuredCommunityCase(db).catch(() => null),
  ]);

  return {
    districtId: dist.id,
    districtName: dist.name,
    clubName: club?.name || `${dist.name} Back Booth`,
    ownerName: club?.owner_name || null,
    raidImmune: true,
    pvpSafe: true,
    minLevel: 1,
    drinks: BOOTH_DRINKS,
    toasts: toasts.map((t) => ({
      id: t.id,
      by: t.character_name,
      drink: t.drink,
      message: t.message,
      at: new Date(t.created_at).toISOString(),
    })),
    dailyCaper: caper ? {
      seedCode: caper.seedCode,
      topHuman: caper.leaderboard.topHuman,
      topAgent: caper.leaderboard.topAgent,
      totalRunners: caper.leaderboard.totalRunners,
    } : null,
    featuredCase,
  };
}

export async function toastBackBooth(
  ch: CharacterRecord,
  districtId: string,
  body: Record<string, unknown>,
  client: PoolClientLike,
  h: ActionContext,
) {
  assertSpeakeasyActor(ch, 'toast the back booth');
  const dist = DISTRICTS.find((d: DomainValue) => d.id === districtId) as { id: string; name: string } | undefined;
  if (!dist) throw new GameError('bad_district', 'No such district.');
  if (ch.loc !== dist.id) throw new GameError('travel', "You're not in that district — step inside the back booth first.");
  const drinkRaw = String(body.drink || 'rye').trim().toLowerCase();
  const drink = BOOTH_DRINKS.find((d) => d.id === drinkRaw)?.id || 'rye';
  const rawMsg = typeof body.message === 'string' ? cleanText(body.message).trim().slice(0, 120) : '';
  const message = rawMsg || 'Raises a quiet glass to the room.';

  const recent = (await client.query(
    `SELECT created_at FROM speakeasy_booth_toasts
      WHERE account_id=$1 ORDER BY created_at DESC LIMIT 1`,
    [ch.account_id],
  )).rows[0] as { created_at?: string | Date } | undefined;
  if (recent?.created_at) {
    const left = Math.ceil((new Date(recent.created_at).getTime() + BOOTH_TOAST_CD_MS - Date.now()) / 1000);
    if (left > 0) {
      throw new GameError('cooldown', `Slow down — pour another round in ${coolWait(left)}.`, { cooldownSeconds: left });
    }
  }

  const id = crypto.randomUUID();
  await client.query(
    `INSERT INTO speakeasy_booth_toasts (id, district_id, account_id, character_name, drink, message)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, dist.id, ch.account_id, ch.name, drink, message],
  );
  await h.track(client, ch.account_id, 'speakeasy_booth_toast', { district: dist.id, drink });
  const booth = await speakeasyBackBooth(client, dist.id);
  return { ok: true, id, booth };
}

export { playTable as houseTable };
