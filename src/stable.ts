import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE STABLE — own the dogs & the ponies (the ownership layer under The Track's betting card).
import crypto from 'node:crypto';
import { recordEventResult } from './events.ts';
import { GameError, bus, effectiveStat, ledger, masteryFx, notify, rngLog, bumpStanding, bumpMastery, bumpDaily, npcMult, npcTier, gainRespect } from './game.ts';
import { estateBonusesOf } from './estate.ts';
import { wearItemDurability } from './items.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { districtSpeakeasySportBonus } from './speakeasy.ts';
import { assertNotColludingPair } from './casino.ts';
import { recordDeedBenefitEligibility } from './deedbenefits.ts';
import { sleepWindowActive } from './social/shared.ts';
import { STABLE, UNDERWORLD, POPULATION, HOT_LOOT_CONFIG, dayOf, stableKindOf, stableMeetOf, racerRankOf, racerLegendOf, levelOf, statPerksOf, jailed, hospitalized, safeHoused, witproActive, usd, art, coolLeft, coolWait, hasMasteryUnlock } from './rules.ts';

export type StableTrackCondition = 'sprint_dirt' | 'turf_distance' | 'mud_clutch';
export type StablePacingTactic = 'balanced' | 'front_run' | 'stalk' | 'closer';

const TRACK_CONDITIONS: readonly StableTrackCondition[] = ['sprint_dirt', 'turf_distance', 'mud_clutch'];
const PACING_TACTICS: readonly StablePacingTactic[] = ['balanced', 'front_run', 'stalk', 'closer'];

const TRACK_WEIGHTS: Record<StableTrackCondition, { speed: number; stamina: number; heart: number }> = {
  sprint_dirt: { speed: 1.35, stamina: 0.8, heart: 0.85 },
  turf_distance: { speed: 0.85, stamina: 1.35, heart: 0.8 },
  mud_clutch: { speed: 0.8, stamina: 0.85, heart: 1.35 },
};

const TRACK_LABELS: Record<StableTrackCondition, string> = {
  sprint_dirt: 'Fast Sprint Dirt',
  turf_distance: 'Turf Distance',
  mud_clutch: 'Heavy Mud Clutch',
};

function trackConditionFromSeed(seed: string): StableTrackCondition {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return TRACK_CONDITIONS[Math.abs(h) % TRACK_CONDITIONS.length] || 'sprint_dirt';
}

function meetTrackCondition(meetId: string): StableTrackCondition {
  if (meetId === 'maiden') return 'sprint_dirt';
  if (meetId === 'graded' || meetId === 'allowance') return 'turf_distance';
  if (meetId === 'derby' || meetId === 'goldcup') return 'mud_clutch';
  return trackConditionFromSeed(`meet:${meetId}`);
}

function parsePacingTactic(raw: unknown): StablePacingTactic {
  if (raw === undefined || raw === null || raw === '') return 'balanced';
  const t = String(raw).trim().toLowerCase();
  if (t === 'balanced' || t === 'front_run' || t === 'stalk' || t === 'closer') return t;
  throw new GameError('bad_tactic', "Pick a pacing tactic: 'front_run', 'stalk', 'closer', or 'balanced'.");
}

function parseStoredPacingTactic(raw: unknown): StablePacingTactic {
  if (raw === 'balanced' || raw === 'front_run' || raw === 'stalk' || raw === 'closer') return raw;
  return 'balanced';
}

async function saveRacerDefenseTactic(client: PoolClientLike, racerId: string, tactic: StablePacingTactic | null): Promise<void> {
  const key = `racer_tactic:${racerId}`;
  if (!tactic || tactic === 'balanced') {
    await client.query('DELETE FROM telemetry WHERE id=$1', [key]);
    return;
  }
  const props = JSON.stringify({ tactic });
  await client.query(
    `INSERT INTO telemetry (id, account_id, event, props) VALUES ($1, NULL, 'racer_tactic', $2)
     ON CONFLICT (id) DO UPDATE SET props = EXCLUDED.props, at = now()`,
    [key, props],
  );
}

async function loadRacerDefenseTactic(client: PoolClientLike, racerId: string): Promise<StablePacingTactic> {
  const row = (await client.query('SELECT props FROM telemetry WHERE id=$1', [`racer_tactic:${racerId}`])).rows[0];
  if (!row?.props) return 'balanced';
  try {
    const parsed = JSON.parse(String(row.props)) as { tactic?: unknown };
    return parseStoredPacingTactic(parsed.tactic);
  } catch {
    return 'balanced';
  }
}

function tacticSurfaceMult(tactic: StablePacingTactic, track: StableTrackCondition): number {
  if (tactic === 'balanced') return 1;
  if (tactic === 'front_run') return track === 'sprint_dirt' ? 1.08 : (track === 'mud_clutch' ? 0.96 : 1);
  if (tactic === 'stalk') return track === 'turf_distance' ? 1.08 : (track === 'sprint_dirt' ? 0.96 : 1);
  return track === 'mud_clutch' ? 1.08 : (track === 'turf_distance' ? 0.96 : 1);
}

function weightedRacerForm(
  r: Record<string, unknown>,
  track: StableTrackCondition,
): number {
  const w = TRACK_WEIGHTS[track];
  return Math.round((Number(r.speed) * w.speed + Number(r.stamina) * w.stamina + Number(r.heart) * w.heart) * 100) / 100;
}

const stakesMs = () => Number(process.env.STAKES_MS) || STABLE.STAKES.REGISTER_MS; // TEST-ONLY env (SEARCH_MS pattern)

const injured = (r: DomainValue) => r.injured_until && new Date(r.injured_until) > new Date();
const onCooldown = (r: DomainValue) => coolLeft(r.circuit_at);
const rand = (a: DomainValue, b: DomainValue) => a + Math.floor(Math.random() * (b - a + 1));
const form = (r: DomainValue) => Number(r.speed) + Number(r.stamina) + Number(r.heart);
const secsTo = (t: DomainValue) => (t && new Date(t) > new Date()) ? Math.ceil((new Date(t).getTime() - Date.now()) / 1000) : 0;

function parseOptionalInt(raw: DomainValue): number | null {
  if (raw == null) return null;
  if (typeof raw === 'boolean' || typeof raw === 'object') return Number.NaN;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t || !/^[+-]?\d+$/.test(t)) return Number.NaN;
    const n = Number(t);
    if (!Number.isSafeInteger(n)) return Number.NaN;
    return n === 0 ? null : n;
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return Number.NaN;
    return raw === 0 ? null : raw;
  }
  return Number.NaN;
}

function parseStrictIntVal(raw: DomainValue): number {
  if (raw == null || typeof raw === 'boolean' || typeof raw === 'object') return Number.NaN;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t || !/^[+-]?\d+$/.test(t)) return Number.NaN;
    const n = Number(t);
    return Number.isSafeInteger(n) ? n : Number.NaN;
  }
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) ? raw : Number.NaN;
  }
  return Number.NaN;
}

const bumpLegend = (client: PoolClientLike, accountId: DomainValue) =>
  client.query('UPDATE account_persistent SET racer_wins = racer_wins + 1 WHERE account_id=$1', [accountId]);

const statCapForGen = (gen: DomainValue) => STABLE.STAT_CAP + 2 * Math.min(3, Math.max(0, Math.floor(Number(gen || 0))));

function rollPedigreeStat(k: DomainValue, sireVal: DomainValue, damVal: DomainValue, parentGen: number) {
  const avg = (Number(sireVal) + Number(damVal)) / 2;
  if (parentGen <= 0) {
    return Math.max(k.statMin, Math.min(STABLE.STAT_CAP, Math.floor(avg * STABLE.BREED_INHERIT) + rand(0, STABLE.BREED_VARIANCE)));
  }
  return Math.max(k.statMin, Math.min(statCapForGen(parentGen + 1), Math.floor(avg * 0.85) + rand(1, 5)));
}

const racerView = (r: DomainValue) => ({
  id: r.id, kind: r.kind, kindName: (typeof r.kind === 'string' ? stableKindOf(r.kind)?.name : null) || r.kind, name: r.name,
  generation: Number(r.generation || 0), statCap: statCapForGen(r.generation),
  speed: Number(r.speed), stamina: Number(r.stamina), heart: Number(r.heart), form: form(r),
  record: `${Number(r.wins)}-${Number(r.losses)}`, wins: Number(r.wins), rank: racerRankOf(r.wins).name,
  raceLimit: r.race_limit == null ? null : Math.floor(Number(r.race_limit)),
  studFee: r.stud_fee == null ? null : Math.floor(Number(r.stud_fee)),
  studCooldownSeconds: secsTo(r.stud_at),
  injured: !!injured(r), injuredSeconds: secsTo(r.injured_until),
  cooldownSeconds: secsTo(r.circuit_at),
});

// ── BUY a racer — level-gated, one of two kinds, stats rolled in the kind's range. A cash SINK. ──
export async function buyRacer(ch: CharacterRecord, kind: DomainValue, name: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "You can't buy stock from a cell.");
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to buy stock.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (levelOf(Number(ch.respect)) < STABLE.MIN_LEVEL)
    throw new GameError('level', `Owning a racer opens up at level ${STABLE.MIN_LEVEL}.`);
  const k = typeof kind === 'string' ? stableKindOf(kind) : null;
  if (!k) throw new GameError('kind', "Buy a 'dog' (greyhound) or a 'horse' (racehorse).");
  const n = String(name || '').trim();
  if (n.length < 3 || n.length > 24) throw new GameError('name', "A racer's name runs 3–24 characters.");
  if (!/^[\w .,'&-]+$/.test(n)) throw new GameError('name', 'Letters, numbers and simple punctuation only.');
  const count = Number((await client.query('SELECT COUNT(*) n FROM racers WHERE character_id=$1', [ch.id])).rows[0].n);
  if (count >= STABLE.STABLE_MAX) throw new GameError('stable_full', `Your stable is full (${STABLE.STABLE_MAX} racers).`);
  if (Number(ch.cash) < k.cost) throw new GameError('cash', `${art(k.name, 'A')} runs ${usd(k.cost)}.`);
  ch.cash = Number(ch.cash) - k.cost;
  const id = crypto.randomUUID();
  const speed = rand(k.statMin, k.statMax), stamina = rand(k.statMin, k.statMax), heart = rand(k.statMin, k.statMax);
  await client.query('INSERT INTO racers (id, character_id, kind, name, speed, stamina, heart) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [id, ch.id, kind, n, speed, stamina, heart]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -k.cost, reason: 'stable:buy' });
  await bumpStanding(client, h, ch, 'cornerman', 3, { action: 'sign' }); // Mickey trains your animals too (the Underworld tie-in)
  await h.track(client, ch.account_id, 'stable_buy', { kind });
  return { ok: true, id, kind, kindName: k.name, name: n, speed, stamina, heart, stable: count + 1, spent: k.cost };
}

async function myRacer(client: PoolClientLike, ch: CharacterRecord, racerId: DomainValue) {
  const r = (await client.query('SELECT * FROM racers WHERE id=$1 FOR UPDATE', [racerId])).rows[0];
  if (!r || r.character_id !== ch.id) throw new GameError('no_racer', "That's not one of your racers.");
  return r;
}

// ── TRAIN — cash + energy → +1 to a stat, capped. A cash SINK. ──
export async function trainRacer(ch: CharacterRecord, racerId: DomainValue, stat: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No morning workouts from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to work the stable.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const s = String(stat || '').toLowerCase();
  if (!STABLE.STATS.includes(s)) throw new GameError('bad_stat', 'Train speed, stamina or heart.');
  const r = await myRacer(client, ch, racerId);
  if (injured(r)) throw new GameError('injured', 'That racer is laid up — let them heal.');
  const cap = statCapForGen(r.generation);
  if (Number(r[s]) >= cap) throw new GameError('maxed', `Their ${s} is already maxed (${cap}).`);
  if (Number(ch.energy) < STABLE.TRAIN_ENERGY) throw new GameError('energy', `Need ${STABLE.TRAIN_ENERGY} energy to work them.`);
  const estate = await estateBonusesOf(client, ch.account_id);
  const kitUsed = ch.account_id
    ? (await wearItemDurability(client, { scope: 'account', id: String(ch.account_id) }, 'item:cornerman_kit', 20)).worn
      || (await wearItemDurability(client, { scope: 'character', id: String(ch.id) }, 'item:cornerman_kit', 20)).worn
    : false;
  const kitMult = kitUsed ? 1.15 : 1;
  const baseCost = Math.round(STABLE.TRAIN_COST * npcMult(h, 'cornerman', 1, UNDERWORLD.FX.CORNER_TRAIN_MULT) * masteryFx(h, 'stables'));
  const cost = Math.round(baseCost / estate.stableFormMult);
  const baseGain = STABLE.TRAIN_GAIN + (npcTier(h, 'cornerman') >= 3 ? UNDERWORLD.FX.CORNER_GAIN : 0);
  const scaledGain = baseGain * estate.stableFormMult * kitMult;
  const bonusGain = (scaledGain - Math.floor(scaledGain)) > 0 && Math.random() < (scaledGain - Math.floor(scaledGain)) ? 1 : 0;
  const gain = Math.floor(scaledGain) + bonusGain;
  if (Number(ch.cash) < cost) throw new GameError('cash', `A session runs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  ch.energy = Number(ch.energy) - STABLE.TRAIN_ENERGY;
  const nv = Math.min(cap, Number(r[s]) + gain); // absolute write (pg-mem INT-arith quirk)
  await client.query(`UPDATE racers SET ${s}=$2 WHERE id=$1`, [r.id, nv]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'stable:train' });
  await bumpStanding(client, h, ch, 'cornerman', 1, { action: 'train' }); // working the animals is the corner's business (his daily lead)
  await bumpMastery(client, h, ch, 'stables', 'stable_train');
  await h.track(client, ch.account_id, 'stable_train', { stat: s, estateMult: estate.stableFormMult, kitUsed });
  return { ok: true, id: r.id, name: r.name, stat: s, value: nv, spent: cost, cap, estateMult: estate.stableFormMult, bonusGain, ...(kitUsed ? { cornermanKitUsed: true } : {}) };
}

export async function listRacer(ch: CharacterRecord, racerId: DomainValue, limit: DomainValue, client: PoolClientLike, _h: ActionContext, tacticInput?: unknown) {
  if (jailed(ch)) throw new GameError('jailed', 'No listing stock from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to list stock.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const r = await myRacer(client, ch, racerId);
  const v = parseOptionalInt(limit);
  if (v != null && !(Number.isSafeInteger(v) && v >= STABLE.MIN_STAKE && v <= STABLE.MAX_STAKE))
    throw new GameError('stake', `Match wagers run ${usd(STABLE.MIN_STAKE)}–${usd(STABLE.MAX_STAKE)} (0 clears).`);
  const defenseTactic = tacticInput !== undefined ? parsePacingTactic(tacticInput) : undefined;
  await client.query('UPDATE racers SET race_limit=$2 WHERE id=$1', [r.id, v]);
  if (v == null) {
    await saveRacerDefenseTactic(client, String(r.id), null);
  } else if (defenseTactic !== undefined) {
    await saveRacerDefenseTactic(client, String(r.id), defenseTactic);
  }
  const activeTactic = v == null ? 'balanced' : (defenseTactic ?? await loadRacerDefenseTactic(client, String(r.id)));
  return { ok: true, id: r.id, name: r.name, raceLimit: v, tactic: activeTactic };
}

async function consumeStableTonic(client: PoolClientLike, ch: CharacterRecord, h: ActionContext): Promise<string> {
  const candidates = ['courage', 'blueplate', 'ration'] as const;
  const pick = candidates.find((id) => Number(h.owned?.items?.[id] || 0) >= 1);
  if (!pick) {
    throw new GameError('no_tonic', 'Conditioning requires 1× Liquid Courage, Blue Plate, or War Ration from a Front or Workshop.');
  }
  const left = Number(h.owned.items[pick] || 0) - 1;
  h.owned.items[pick] = left;
  await client.query('DELETE FROM character_items WHERE character_id=$1 AND item_id=$2', [ch.id, pick]);
  if (left > 0) await client.query('INSERT INTO character_items (character_id, item_id, qty) VALUES ($1,$2,$3)', [ch.id, pick, left]);
  return pick;
}

// ── THE CIRCUIT — your racer vs a server-rolled NPC field. The fee is a cash SINK win or lose; the
export async function raceCircuit(
  ch: CharacterRecord,
  racerId: DomainValue,
  meetId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  tacticInput?: unknown,
  useTonic?: unknown,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No race days from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to run them.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const tactic = parsePacingTactic(tacticInput);
  const r = await myRacer(client, ch, racerId);
  const meet = stableMeetOf(r.kind, meetId);
  if (!meet) throw new GameError('bad_meet', 'No such meet on that card.');
  if (injured(r)) throw new GameError('injured', 'That racer is laid up — let them heal.');
  const rCool = onCooldown(r);
  if (rCool) throw new GameError('cooldown', `${r.name} needs to rest before another race — ${coolWait(rCool)} to go.`, { cooldownSeconds: rCool });
  if (Number(ch.cash) < meet.fee) throw new GameError('cash', `${art(meet.name, 'The')} entry runs ${usd(meet.fee)}.`);
  const tonicUsed = useTonic === true ? await consumeStableTonic(client, ch, h) : null;
  ch.cash = Number(ch.cash) - meet.fee;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -meet.fee, reason: 'stable:fee' });
  const trackCondition = meetTrackCondition(String(meet.id));
  const estate = await estateBonusesOf(client, ch.account_id);
  const houseCorner = await districtSpeakeasySportBonus(client, ch.loc, h.owned?.gangId, ch.id);
  const perks = statPerksOf(effectiveStat(ch, 'muscle', h.owned), effectiveStat(ch, 'cunning', h.owned), effectiveStat(ch, 'speed', h.owned));
  const stableL20Mult = hasMasteryUnlock(h.owned, 'stables', 20) ? 1.05 : 1;
  const tonicMult = tonicUsed ? (hasMasteryUnlock(h.owned, 'stables', 30) ? 1.12 : 1.08) : 1;
  const effectiveForm = weightedRacerForm(r, trackCondition)
    * tacticSurfaceMult(tactic, trackCondition)
    * estate.stableFormMult
    * houseCorner.powerMult
    * tonicMult
    * stableL20Mult
    * perks.stableCraftMult;
  let mine = 0, theirs = 0;
  do {
    mine = Math.round((effectiveForm + rand(0, STABLE.VARIANCE)) * 10) / 10;
    theirs = Math.round((Number(meet.form) + rand(0, STABLE.VARIANCE)) * 10) / 10;
  } while (mine === theirs);
  const win = mine > theirs;
  await client.query('UPDATE racers SET circuit_at=$2 WHERE id=$1', [r.id, new Date(Date.now() + STABLE.CIRCUIT_CD_MS)]);
  if (win) {
    ch.cash = Number(ch.cash) + meet.purse;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: meet.purse, reason: 'stable:purse' });
    await client.query('UPDATE racers SET wins=$2 WHERE id=$1', [r.id, Number(r.wins) + 1]);
    await bumpLegend(client, ch.account_id);
    await bumpMastery(client, h, ch, 'gambling', 'stable');
    await bumpMastery(client, h, ch, 'stables', 'stable_race');
    const meetList = (STABLE.MEETS && STABLE.MEETS[r.kind]) || [];
    const meetIdx = Math.max(0, meetList.findIndex((m: DomainValue) => m.id === meet.id));
    const stableRep = Math.min(85, 10 + meetIdx * 10 + Math.floor(levelOf(Number(ch.respect)) / 2));
    gainRespect(h, ch, stableRep);
  } else {
    await client.query('UPDATE racers SET losses=$2, injured_until=$3 WHERE id=$1', [r.id, Number(r.losses) + 1, new Date(Date.now() + STABLE.INJURY_MS)]);
  }
  await bumpStanding(client, h, ch, 'cornerman', 1, { action: 'race' }); // race day is the corner's business
  await h.bumpDaily(client, ch.id, 'stable', 1);
  await h.rngLog(client, ch.id, `stable:circuit:${meet.id}`, mine, `${win ? 'win' : 'loss'} vs ${meet.name} (${mine} vs ${theirs})`);
  await h.track(client, ch.account_id, 'stable_circuit', { kind: r.kind, meet: meet.id, win, trackCondition, tactic, tonicUsed, houseCorner: houseCorner.active });
  return { ok: true, game: 'circuit', win, meet: meet.name, trackCondition, trackLabel: TRACK_LABELS[trackCondition],
    tactic, estateMult: estate.stableFormMult, effectiveForm: Math.round(effectiveForm * 10) / 10,
    ...(tonicUsed ? { tonicUsed } : {}),
    ...(houseCorner.active ? { houseCorner } : {}),
    ...(perks.stableCraftMult > 1 ? { stableCraftMult: perks.stableCraftMult } : {}),
    fee: meet.fee, purse: win ? meet.purse : 0,
    net: win ? meet.purse - meet.fee : -meet.fee, you: { name: r.name, score: mine }, them: { name: meet.name, score: theirs },
    injuredSeconds: win ? 0 : Math.ceil(STABLE.INJURY_MS / 1000), circuitCdSeconds: Math.ceil(STABLE.CIRCUIT_CD_MS / 1000),
    record: win ? `${Number(r.wins) + 1}-${r.losses}` : `${r.wins}-${Number(r.losses) + 1}` };
}

export async function matchRace(ch: CharacterRecord, opponent: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No race days from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to run them.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (opponent.id === ch.id) throw new GameError('self', "You don't race your own stable against itself.");
  if (Boolean(h.acct?.agent_flag) !== Boolean(h.victimAcct?.agent_flag)) {
    throw new GameError('agent_market', 'Human and agent stables compete on separate tracks.');
  }
  await assertNotColludingPair(client, ch, opponent as CharacterRecord, h, {
    family: "They're family — no family matchups.",
    crew: "They're in your crew — no crew matchups.",
    spouse: 'Married spouses cannot run PvP match races against each other.',
  });
  const amt = parseStrictIntVal(body?.stake);
  if (!(Number.isSafeInteger(amt) && amt >= STABLE.MIN_STAKE)) throw new GameError('min', `The minimum wager is ${usd(STABLE.MIN_STAKE)}.`);
  if (jailed(opponent) || hospitalized(opponent) || safeHoused(opponent) || witproActive(opponent))
    throw new GameError('unavailable', "Their owner can't make a match right now.");
  if (sleepWindowActive(opponent, h.victimAcct))
    throw new GameError('sleeping', "Their owner is off the clock in their home block — wait until they surface.");
  const myRacerId = typeof body?.myRacer === 'string' ? body.myRacer.trim() : '';
  const theirRacerId = typeof body?.theirRacer === 'string' ? body.theirRacer.trim() : '';
  if (!myRacerId) throw new GameError('no_racer', 'Pick one of your own racers.');
  if (!theirRacerId) throw new GameError('no_opponent', "That racer isn't in their stable.");
  const [first, second] = [myRacerId, theirRacerId].sort();
  await client.query('SELECT 1 FROM racers WHERE id=$1 FOR UPDATE', [first]);
  await client.query('SELECT 1 FROM racers WHERE id=$1 FOR UPDATE', [second]);
  const r = (await client.query('SELECT * FROM racers WHERE id=$1', [myRacerId])).rows[0];
  const or = (await client.query('SELECT * FROM racers WHERE id=$1', [theirRacerId])).rows[0];
  if (!r || r.character_id !== ch.id) throw new GameError('no_racer', 'Pick one of your own racers.');
  if (!or || or.character_id !== opponent.id) throw new GameError('no_opponent', "That racer isn't in their stable.");
  if (r.kind !== or.kind) throw new GameError('kind', `A ${r.kind} races ${r.kind}s — match the kind.`);
  const limit = or.race_limit != null ? Math.floor(Number(or.race_limit)) : 0;
  if (!(limit > 0)) throw new GameError('not_listed', "Their racer isn't taking match races.");
  if (amt > limit) throw new GameError('limit', `Their racer takes matches up to ${usd(limit)}.`);
  if (injured(r)) throw new GameError('injured_self', 'Your racer is laid up — let them heal.');
  if (injured(or)) throw new GameError('injured_them', 'Their racer is laid up right now.');
  const myRest = onCooldown(r);
  if (myRest) throw new GameError('cooldown', `${r.name} needs ${coolWait(myRest)} to rest before another race.`,
    { cooldownSeconds: myRest });
  const theirRest = onCooldown(or);
  if (theirRest) throw new GameError('cooldown', `${or.name} needs ${coolWait(theirRest)} to rest before another race.`,
    { cooldownSeconds: theirRest });
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not that much in pocket for the wager.');
  if (Number(opponent.cash) < amt) throw new GameError('their_cash', "They can't cover the wager right now.");
  const myTactic = parsePacingTactic(body?.tactic);
  const theirTactic = await loadRacerDefenseTactic(client, String(or.id));
  const trackCondition = trackConditionFromSeed(`match:${dayOf()}`);
  const myEstate = await estateBonusesOf(client, ch.account_id);
  const theirEstate = opponent.account_id ? await estateBonusesOf(client, String(opponent.account_id)) : null;
  const myCraft = statPerksOf(0, effectiveStat(ch, 'cunning', h.owned), 0).stableCraftMult;
  const theirCraft = statPerksOf(0, effectiveStat(opponent, 'cunning', h.victimOwned), 0).stableCraftMult;
  const myBase = weightedRacerForm(r, trackCondition) * tacticSurfaceMult(myTactic, trackCondition) * myEstate.stableFormMult * myCraft;
  const theirBase = weightedRacerForm(or, trackCondition) * tacticSurfaceMult(theirTactic, trackCondition) * (theirEstate?.stableFormMult ?? 1) * theirCraft;
  let mine = 0, theirs = 0;
  do {
    mine = Math.round((myBase + rand(0, STABLE.VARIANCE)) * 10) / 10;
    theirs = Math.round((theirBase + rand(0, STABLE.VARIANCE)) * 10) / 10;
  } while (mine === theirs);
  const win = mine > theirs;
  const pot = amt * 2;
  const rake = Math.ceil(pot * STABLE.RAKE_BPS / 10000);
  const winner = win ? ch : opponent, loser = win ? opponent : ch;
  const winnerR = win ? r : or, loserR = win ? or : r;
  const restsUntil = new Date(Date.now() + STABLE.MATCH_CD_MS);
  await client.query('UPDATE racers SET circuit_at=$2 WHERE id IN ($1,$3)', [r.id, restsUntil, or.id]);
  loser.cash = Number(loser.cash) - amt;
  winner.cash = Number(winner.cash) + amt - rake; // their own stake never left; net +stake − rake (casino:pvp accounting)
  await h.ledger(client, { characterId: loser.id, currency: 'cash', amount: -amt, reason: 'stable:race', counterparty: winner.id });
  await h.ledger(client, { characterId: winner.id, currency: 'cash', amount: amt - rake, reason: 'stable:race', counterparty: loser.id });
  await client.query('UPDATE racers SET wins=$2 WHERE id=$1', [winnerR.id, Number(winnerR.wins) + 1]);
  await client.query('UPDATE racers SET losses=$2, injured_until=$3 WHERE id=$1', [loserR.id, Number(loserR.losses) + 1, new Date(Date.now() + STABLE.INJURY_MS)]);
  if (win) await bumpMastery(client, h, ch, 'gambling', 'stable');
  if (levelOf(Number(loser.respect)) >= STABLE.LEGEND_MIN_LVL) {
    await bumpLegend(client, winner.account_id);
    if (win) {
      const matchRep = Math.min(110, Math.max(12, Math.round(12 + levelOf(Number(opponent.respect)) * 1.1)));
      gainRespect(h, ch, matchRep);
    }
  }
  await h.bumpDaily(client, ch.id, 'stable', 1);
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(rake / 2)]); // half → the buyback, half burns
  await h.rngLog(client, ch.id, `stable:race:${or.id}`, mine, `${win ? 'win' : 'loss'} $${amt} (${mine} vs ${theirs})`);
  await h.notify(client, opponent.id, 'stable_race', { from: ch.name, yours: or.name, mine: r.name, amount: amt, theyWon: !win });
  bus.emit('streets', { type: 'match_race', by: ch.name, racers: `${r.name} v ${or.name}`, amount: pot, win });
  await h.track(client, ch.account_id, 'stable_race', { amt, win, trackCondition, tactic: myTactic });
  return { ok: true, game: 'race', win, wager: amt, rake, net: win ? amt - rake : -amt,
    trackCondition, trackLabel: TRACK_LABELS[trackCondition], tactic: myTactic, opponentTactic: theirTactic,
    you: { name: r.name, score: mine }, them: { name: or.name, score: theirs },
    injuredSeconds: win ? 0 : Math.ceil(STABLE.INJURY_MS / 1000),
      circuitCdSeconds: Math.ceil(STABLE.MATCH_CD_MS / 1000),
    yourRacer: win ? `${Number(r.wins) + 1}-${r.losses}` : `${r.wins}-${Number(r.losses) + 1}` };
}

export async function breedRacers(ch: CharacterRecord, sireId: DomainValue, damId: DomainValue, name: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No stud farm business from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to run the breeding barn.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const sId = typeof sireId === 'string' ? sireId.trim() : '';
  const dId = typeof damId === 'string' ? damId.trim() : '';
  if (!sId || !dId) throw new GameError('no_racer', 'Both parents must be your own racers.');
  if (sId === dId) throw new GameError('same', 'Breeding takes two different racers.');
  const n = String(name || '').trim();
  if (n.length < 3 || n.length > 24) throw new GameError('name', "A foal's name runs 3–24 characters.");
  if (!/^[\w .,'&-]+$/.test(n)) throw new GameError('name', 'Letters, numbers and simple punctuation only.');
  const [first, second] = [sId, dId].sort();
  await client.query('SELECT 1 FROM racers WHERE id=$1 FOR UPDATE', [first]);
  await client.query('SELECT 1 FROM racers WHERE id=$1 FOR UPDATE', [second]);
  const sire = (await client.query('SELECT * FROM racers WHERE id=$1', [sId])).rows[0];
  const dam = (await client.query('SELECT * FROM racers WHERE id=$1', [dId])).rows[0];
  if (!sire || sire.character_id !== ch.id || !dam || dam.character_id !== ch.id)
    throw new GameError('no_racer', 'Both parents must be your own racers.');
  if (sire.kind !== dam.kind) throw new GameError('kind', 'A dog and a horse cannot be bred — match the kind.');
  if (injured(sire) || injured(dam)) throw new GameError('injured', 'Both parents must be healed before breeding.');
  const sireCool = coolLeft(sire.stud_at);
  if (sireCool) throw new GameError('cooldown', `${sire.name} needs ${coolWait(sireCool)} before breeding again.`, { cooldownSeconds: sireCool });
  const damCool = coolLeft(dam.stud_at);
  if (damCool) throw new GameError('cooldown', `${dam.name} needs ${coolWait(damCool)} before breeding again.`, { cooldownSeconds: damCool });
  const activeTrack = (await client.query(
    'SELECT racer_name FROM track_entries WHERE racer_id IN ($1,$2) AND NOT settled LIMIT 1',
    [sId, dId],
  )).rows[0];
  if (activeTrack) {
    throw new GameError('entered', `${activeTrack.racer_name} is entered in an unsettled Track card — wait until it settles.`);
  }
  const activeFuturity = (await client.query(
    `SELECT fr.racer_name FROM futurity_runners fr
       JOIN futurities f ON f.id = fr.futurity_id
      WHERE fr.racer_id IN ($1,$2) AND f.status='open' LIMIT 1`,
    [sId, dId],
  )).rows[0];
  if (activeFuturity) {
    throw new GameError('entered', `${activeFuturity.racer_name} is nominated in an open Futurity — wait until it settles.`);
  }
  if (Number(ch.cash) < STABLE.BREED_COST) throw new GameError('cash', `The stud fee runs ${usd(STABLE.BREED_COST)}.`);
  const k = typeof sire.kind === 'string' ? stableKindOf(sire.kind) : null;
  if (!k) throw new GameError('kind', 'Unknown racer kind.');
  const parentGen = Math.max(Number(sire.generation || 0), Number(dam.generation || 0));
  const foalGen = parentGen + 1;
  const speed = rollPedigreeStat(k, sire.speed, dam.speed, parentGen);
  const stamina = rollPedigreeStat(k, sire.stamina, dam.stamina, parentGen);
  const heart = rollPedigreeStat(k, sire.heart, dam.heart, parentGen);
  ch.cash = Number(ch.cash) - STABLE.BREED_COST;
  await saveRacerDefenseTactic(client, sId, null);
  await saveRacerDefenseTactic(client, dId, null);
  await client.query('DELETE FROM racers WHERE id IN ($1,$2)', [sId, dId]); // the parents retire to stud
  const id = crypto.randomUUID();
  await client.query('INSERT INTO racers (id, character_id, kind, name, speed, stamina, heart, generation) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [id, ch.id, sire.kind, n, speed, stamina, heart, foalGen]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -STABLE.BREED_COST, reason: 'stable:breed' });
  await bumpStanding(client, h, ch, 'cornerman', 2, { action: 'sign' });
  await h.track(client, ch.account_id, 'stable_breed', { kind: sire.kind });
  return { ok: true, id, kind: sire.kind, name: n, speed, stamina, heart, generation: foalGen, sire: sire.name, dam: dam.name };
}

const STUD_FEE_MIN = 10000;
const STUD_FEE_MAX = 250000;
const STUD_VET_FEE = 30000;
const STUD_CD_MS = 12 * 3600 * 1000;

export async function setStudFee(ch: CharacterRecord, racerId: DomainValue, fee: DomainValue, client: PoolClientLike, _h?: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No stud farm business from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to run the stud barn.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const r = await myRacer(client, ch, racerId);
  const v = parseOptionalInt(fee);
  if (v != null && !(Number.isSafeInteger(v) && v >= STUD_FEE_MIN && v <= STUD_FEE_MAX))
    throw new GameError('fee', `Stud fees run ${usd(STUD_FEE_MIN)}–${usd(STUD_FEE_MAX)} (0 clears).`);
  await client.query('UPDATE racers SET stud_fee=$2 WHERE id=$1', [r.id, v]);
  return { ok: true, op: 'stable_stud_list', id: r.id, name: r.name, studFee: v };
}

export async function breedWithStud(ch: CharacterRecord, sireOwner: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No stud farm business from a cell.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to run the stud barn.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (sireOwner.id === ch.id) throw new GameError('self', 'Use your own breeding barn for two of your own racers.');
  if (Boolean(h.acct?.agent_flag) !== Boolean(h.victimAcct?.agent_flag)) {
    throw new GameError('agent_market', 'Human and agent stables cannot exchange stud services across cohorts.');
  }
  if (jailed(sireOwner) || hospitalized(sireOwner) || safeHoused(sireOwner) || witproActive(sireOwner))
    throw new GameError('unavailable', "Their owner can't run the stud barn right now.");
  if (sleepWindowActive(sireOwner, h.victimAcct))
    throw new GameError('sleeping', "Their owner is off the clock in their home block — wait until they surface.");
  const n = String(body?.name ?? body?.foalName ?? '').trim();
  if (n.length < 3 || n.length > 24) throw new GameError('name', "A foal's name runs 3–24 characters.");
  if (!/^[\w .,'&-]+$/.test(n)) throw new GameError('name', 'Letters, numbers and simple punctuation only.');
  const myCount = Number((await client.query('SELECT COUNT(*) n FROM racers WHERE character_id=$1', [ch.id])).rows[0].n);
  if (myCount >= STABLE.STABLE_MAX) throw new GameError('stable_full', `Your stable is full (${STABLE.STABLE_MAX} racers) — free a stall for the foal first.`);
  const damId = String(body?.dam ?? body?.damId ?? body?.myRacer ?? '');
  const sireId = String(body?.sire ?? body?.sireId ?? body?.theirRacer ?? body?.studId ?? '');
  if (!damId || !sireId || damId === sireId) throw new GameError('no_racer', 'Choose your dam and a listed stud.');
  const [first, second] = [damId, sireId].sort();
  await client.query('SELECT 1 FROM racers WHERE id=$1 FOR UPDATE', [first]);
  await client.query('SELECT 1 FROM racers WHERE id=$1 FOR UPDATE', [second]);
  const dam = (await client.query('SELECT * FROM racers WHERE id=$1', [damId])).rows[0];
  const sire = (await client.query('SELECT * FROM racers WHERE id=$1', [sireId])).rows[0];
  if (!dam || dam.character_id !== ch.id) throw new GameError('no_racer', 'Pick one of your own racers as dam.');
  if (!sire || sire.character_id !== sireOwner.id) throw new GameError('no_opponent', "That stud isn't in their stable.");
  if (dam.kind !== sire.kind) throw new GameError('kind', `A ${dam.kind} breeds with ${dam.kind}s — match the kind.`);
  const studFee = sire.stud_fee != null ? Math.floor(Number(sire.stud_fee)) : 0;
  if (!(studFee >= STUD_FEE_MIN && studFee <= STUD_FEE_MAX)) throw new GameError('not_listed', "That racer isn't standing at stud.");
  if (injured(dam)) throw new GameError('injured_self', 'Your racer is laid up — let them heal.');
  if (injured(sire)) throw new GameError('injured_them', 'Their stud is laid up right now.');
  const damCool = coolLeft(dam.stud_at);
  if (damCool) throw new GameError('cooldown', `${dam.name} needs ${coolWait(damCool)} before breeding again.`, { cooldownSeconds: damCool });
  const sireCool = coolLeft(sire.stud_at);
  if (sireCool) throw new GameError('cooldown', `${sire.name} needs ${coolWait(sireCool)} before standing at stud again.`, { cooldownSeconds: sireCool });
  const totalCost = studFee + STUD_VET_FEE;
  if (Number(ch.cash) < totalCost) throw new GameError('cash', `Stud service plus ${usd(STUD_VET_FEE)} vet fee runs ${usd(totalCost)}.`);
  const rake = Math.ceil(studFee * 0.05);
  const toSireOwner = studFee - rake;
  const k = typeof dam.kind === 'string' ? stableKindOf(dam.kind) : null;
  if (!k) throw new GameError('kind', 'Unknown racer kind.');
  const parentGen = Math.max(Number(sire.generation || 0), Number(dam.generation || 0));
  const foalGen = parentGen + 1;
  const speed = rollPedigreeStat(k, sire.speed, dam.speed, parentGen);
  const stamina = rollPedigreeStat(k, sire.stamina, dam.stamina, parentGen);
  const heart = rollPedigreeStat(k, sire.heart, dam.heart, parentGen);
  const studUntil = new Date(Date.now() + STUD_CD_MS);
  const id = crypto.randomUUID();
  ch.cash = Number(ch.cash) - totalCost;
  sireOwner.cash = Number(sireOwner.cash) + toSireOwner;
  await client.query('UPDATE racers SET stud_at=$2 WHERE id IN ($1,$3)', [dam.id, studUntil, sire.id]);
  await client.query(
    'INSERT INTO racers (id, character_id, kind, name, speed, stamina, heart, generation) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [id, ch.id, dam.kind, n, speed, stamina, heart, foalGen],
  );
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -totalCost, reason: 'stable:breed', counterparty: sireOwner.id });
  await h.ledger(client, { characterId: sireOwner.id, currency: 'cash', amount: toSireOwner, reason: 'stable:breed', counterparty: ch.id });
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [STUD_VET_FEE + Math.floor(rake / 2)]);
  await bumpStanding(client, h, ch, 'cornerman', 2, { action: 'sign' });
  await h.track(client, ch.account_id, 'stable_breed', { kind: dam.kind, stud: true });
  await h.notify(client, sireOwner.id, 'stable_stud', { from: ch.name, sire: sire.name, foal: n, earned: toSireOwner });
  return {
    ok: true,
    op: 'stable_stud_breed',
    id,
    kind: dam.kind,
    name: n,
    speed,
    stamina,
    heart,
    generation: foalGen,
    sire: sire.name,
    dam: dam.name,
    studFee,
    vetFee: STUD_VET_FEE,
    paid: totalCost,
    toSireOwner,
  };
}

export async function enterStakes(
  ch: CharacterRecord,
  racerId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  tacticInput?: unknown,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No racing from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to saddle up.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const tactic = parsePacingTactic(tacticInput);
  const r = await myRacer(client, ch, racerId);
  if (injured(r)) throw new GameError('injured', 'That racer is laid up — let them heal.');
  const buyin = STABLE.STAKES.BUYIN;
  if (Number(ch.cash) < buyin) throw new GameError('cash', `The stakes buy-in is ${usd(buyin)}.`);
  const st = (await client.query('SELECT current FROM stakes_state WHERE id=1 FOR UPDATE')).rows[0];
  let g = st.current ? (await client.query("SELECT * FROM stakes_races WHERE id=$1 AND status='open' FOR UPDATE", [st.current])).rows[0] : null;
  if (!g) {
    const id = crypto.randomUUID();
    const resolvesAt = new Date(Date.now() + stakesMs());
    await client.query('INSERT INTO stakes_races (id, status, resolves_at, pool) VALUES ($1,$2,$3,0)', [id, 'open', resolvesAt]);
    await client.query('UPDATE stakes_state SET current=$1 WHERE id=1', [id]);
    g = { id, status: 'open', resolves_at: resolvesAt, pool: 0 };
  } else if (new Date(g.resolves_at) <= new Date()) {
    throw new GameError('closed', 'The gate is set — this race is about to run. Try again after it settles.');
  }
  if ((await client.query('SELECT 1 FROM stakes_entries WHERE race_id=$1 AND character_id=$2', [g.id, ch.id])).rows[0])
    throw new GameError('entered', "You've already got a runner in this stakes.");
  const trackCondition = trackConditionFromSeed(`stakes:${g.id}`);
  const estate = await estateBonusesOf(client, ch.account_id);
  const f = Math.round(weightedRacerForm(r, trackCondition) * tacticSurfaceMult(tactic, trackCondition) * estate.stableFormMult); // SNAPSHOT the effective track+tactic+estate form at entry
  ch.cash = Number(ch.cash) - buyin;
  await client.query('INSERT INTO stakes_entries (race_id, character_id, buyin, racer_name, kind, form) VALUES ($1,$2,$3,$4,$5,$6)',
    [g.id, ch.id, buyin, r.name, r.kind, f]);
  await client.query('UPDATE stakes_races SET pool = pool + $2 WHERE id=$1', [g.id, buyin]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -buyin, reason: 'stable:stakes:buyin', counterparty: g.id });
  const liveRow = (await client.query(
    'SELECT COUNT(*) n, COALESCE(SUM(e.buyin),0) p FROM stakes_entries e JOIN characters c ON c.id=e.character_id AND c.alive WHERE e.race_id=$1',
    [g.id],
  )).rows[0];
  const entrants = Number(liveRow.n);
  const livePool = Number(liveRow.p);
  await bumpStanding(client, h, ch, 'cornerman', 2, { action: 'race' });
  await h.bumpDaily(client, ch.id, 'stable', 1);
  await h.track(client, ch.account_id, 'stable_stakes', { buyin, trackCondition, tactic });
  bus.emit('streets', { type: 'stakes_entry', who: ch.name, racer: r.name, entrants });
  return { ok: true, stakes: g.id, racer: r.name, form: f, trackCondition, trackLabel: TRACK_LABELS[trackCondition],
    tactic, estateMult: estate.stableFormMult, buyin, pool: livePool, entrants,
    minEntrants: STABLE.STAKES.MIN_ENTRANTS,
    closesSeconds: Math.max(0, Math.ceil((new Date(g.resolves_at).getTime() - Date.now()) / 1000)) };
}

export async function residentEnterStakes(client: PoolClientLike, r: DomainValue) {
  const buyin = STABLE.STAKES.BUYIN;
  if (Number(r.cash) < buyin) return null;
  const st = (await client.query('SELECT current FROM stakes_state WHERE id=1 FOR UPDATE')).rows[0];
  if (!st?.current) return null;                         // REACTIVE: only a stakes a human already opened
  const g = (await client.query("SELECT id, resolves_at FROM stakes_races WHERE id=$1 AND status='open' FOR UPDATE", [st.current])).rows[0];
  if (!g || new Date(g.resolves_at) <= new Date()) return null;
  const entrants = Number((await client.query(
    'SELECT COUNT(*) n FROM stakes_entries e JOIN characters c ON c.id=e.character_id AND c.alive WHERE e.race_id=$1',
    [g.id],
  )).rows[0].n);
  if (entrants >= POPULATION.EVENTS.STAKES_FIELD) return null;
  if ((await client.query('SELECT 1 FROM stakes_entries WHERE race_id=$1 AND character_id=$2', [g.id, r.id])).rows[0]) return null;
  const racer = (await client.query(
    'SELECT id, name, kind, speed, stamina, heart FROM racers WHERE character_id=$1 AND (injured_until IS NULL OR injured_until < now()) ORDER BY id LIMIT 1', [r.id])).rows[0];
  if (!racer) return null;                               // only a resident who owns a fit racer
  const f = Math.round(weightedRacerForm(racer, trackConditionFromSeed(`stakes:${g.id}`)));
  await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [r.id, buyin]);
  await client.query('INSERT INTO stakes_entries (race_id, character_id, buyin, racer_name, kind, form) VALUES ($1,$2,$3,$4,$5,$6)',
    [g.id, r.id, buyin, racer.name, racer.kind, f]);
  await client.query('UPDATE stakes_races SET pool = pool + $2 WHERE id=$1', [g.id, buyin]);
  await ledger(client, { characterId: r.id, currency: 'cash', amount: -buyin, reason: 'stable:stakes:buyin', counterparty: g.id });
  return 'joined_stakes';
}

export async function resolveStakes(client: PoolClientLike, raceId: DomainValue) {
  const g0 = (await client.query('SELECT * FROM stakes_races WHERE id=$1', [raceId])).rows[0];
  if (!g0 || g0.status !== 'open') return null;
  const entChars = (await client.query('SELECT character_id FROM stakes_entries WHERE race_id=$1', [raceId])).rows.map((r: DomainValue) => r.character_id).sort();
  const locked = new Set(entChars.map(String));
  for (const cid of entChars) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
  await client.query('SELECT current FROM stakes_state WHERE id=1 FOR UPDATE');
  const g = (await client.query("SELECT * FROM stakes_races WHERE id=$1 AND status='open' FOR UPDATE", [raceId])).rows[0];
  if (!g) return null;
  const postChars = (await client.query('SELECT character_id FROM stakes_entries WHERE race_id=$1', [raceId])).rows.map((r: DomainValue) => String(r.character_id));
  if (postChars.some((cid: string) => cid && !locked.has(cid))) {
    throw new GameError('contention', 'Stakes roster shifted before lock — retry.');
  }
  const pool = Number(g.pool);
  const entries = (await client.query(
    'SELECT e.character_id, e.buyin, e.form, e.racer_name, c.alive, c.name, c.account_id FROM stakes_entries e LEFT JOIN characters c ON c.id=e.character_id WHERE e.race_id=$1', [raceId])).rows;
  let deadBurn = 0;
  const live: DomainValue[] = [];
  for (const e of entries) {
    if (e.alive) live.push(e);
    else { deadBurn += Number(e.buyin); await ledger(client, { currency: 'cash', amount: -Number(e.buyin), reason: 'stable:stakes:death', counterparty: raceId }); }
  }
  const clearCurrent = async () => { await client.query('UPDATE stakes_state SET current=NULL WHERE id=1 AND current=$1', [raceId]); };
  if (live.length < STABLE.STAKES.MIN_ENTRANTS) { // not a full field — refund the field, burn the dead
    for (const e of live) {
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [e.character_id, Number(e.buyin)]);
      await ledger(client, { characterId: e.character_id, currency: 'cash', amount: Number(e.buyin), reason: 'stable:stakes:refund', counterparty: raceId });
      await notify(client, e.character_id, 'stakes_refund', { buyin: Number(e.buyin) });
    }
    await client.query("UPDATE stakes_races SET status='refunded' WHERE id=$1", [raceId]);
    await clearCurrent();
    return { stakes: raceId, refunded: live.length };
  }
  const ranked = live.map((e: DomainValue) => ({ ...e, score: Number(e.form) + rand(0, STABLE.VARIANCE) })).sort((a: DomainValue, b: DomainValue) => b.score - a.score);
  const livePool = pool - deadBurn;
  const rake = Math.floor(livePool * STABLE.STAKES.RAKE_BPS / 10000);
  const net = livePool - rake;
  const frac = STABLE.STAKES.PAYOUTS.slice(0, ranked.length);
  const denom = frac.reduce((a: DomainValue, b: DomainValue) => a + b, 0) || 1;
  const placeShare = frac.map((f: DomainValue) => Math.floor(net * f / denom));
  const payouts = new Array(ranked.length).fill(0);
  for (let i = 0; i < ranked.length;) { // group ties (equal final score) — split the covered places' shares
    let j = i; while (j + 1 < ranked.length && ranked[j + 1].score === ranked[i].score) j++;
    let sum = 0; for (let p = i; p <= j; p++) sum += placeShare[p] || 0;
    const each = Math.floor(sum / (j - i + 1));
    for (let p = i; p <= j; p++) payouts[p] = each;
    i = j + 1;
  }
  let handedOut = 0;
  for (let i = 0; i < ranked.length; i++) {
    const e = ranked[i], payout = payouts[i];
    if (payout > 0) {
      handedOut += payout;
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [e.character_id, payout]);
      await ledger(client, { characterId: e.character_id, currency: 'cash', amount: payout, reason: 'stable:stakes:win', counterparty: raceId });
    }
    await client.query('UPDATE stakes_entries SET place=$3 WHERE race_id=$1 AND character_id=$2', [raceId, e.character_id, i + 1]);
    await notify(client, e.character_id, 'stakes_result', { place: i + 1, of: ranked.length, payout, racer: e.racer_name });
  }
  const totalTake = rake + (net - handedOut); // the rake + any rounding/unpaid remainder = the house cut
  if (totalTake > 0) {
    await ledger(client, { currency: 'cash', amount: -totalTake, reason: 'stable:stakes:take', counterparty: raceId });
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(totalTake / 2)]); // half → the buyback, half burns
  }
  const trackCondition = trackConditionFromSeed(`stakes:${raceId}`);
  const champ = ranked[0];
  let champHotLoot: unknown = null;
  if (champ) {
    if (champ.account_id) await bumpLegend(client, champ.account_id);
    const updatedChamp = (await client.query(
      'UPDATE characters SET respect = respect + $2 WHERE id=$1 RETURNING id, alive, respect',
      [champ.character_id, 120],
    )).rows[0] as CharacterRecord | undefined;
    if (updatedChamp) await recordDeedBenefitEligibility(client, updatedChamp);
    await client.query('SAVEPOINT stakes_hl');
    try {
      const champRow = (await client.query('SELECT * FROM characters WHERE id=$1', [champ.character_id])).rows[0];
      const champAcct = champRow
        ? (await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [champRow.account_id])).rows[0]
        : null;
      if (champRow) {
        await bumpMastery(client, null, champRow as CharacterRecord, 'gambling', 'stable');
        await bumpDaily(client, champ.character_id, 'stable', 1);
        const hl = await rollActivityHotLoot(client, null, champRow as CharacterRecord, {
          source: 'stable_stakes',
          dropChance: 1.0,
          pityDelta: HOT_LOOT_CONFIG.PITY_MAX,
          minTier: 'rare',
          isHuman: !champAcct?.agent_flag,
        });
        champHotLoot = hl.drop;
      }
      await client.query('RELEASE SAVEPOINT stakes_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT stakes_hl').catch(() => {});
    }
  }
  await client.query("UPDATE stakes_races SET status='resolved' WHERE id=$1", [raceId]);
  await clearCurrent();
  await rngLog(client, ranked[0].character_id, `stable:stakes:${raceId}`, ranked[0].score, `winner ${ranked[0].racer_name} · ${ranked.length} runners · pool $${livePool}`);
  await recordEventResult(client, { kind: 'stakes', icon: '🐎', headline: `${ranked[0].racer_name} wins the Stakes (${ranked.length} ran)`, winnerName: ranked[0].racer_name, pool: livePool, detail: { runners: ranked.length, trackCondition } });
  bus.emit('streets', { type: 'stakes_result', winner: ranked[0].racer_name, pool: livePool, runners: ranked.length });
  return { stakes: raceId, runners: ranked.length, pool: livePool, winner: ranked[0].racer_name, take: totalTake, trackCondition, ...(champHotLoot ? { champHotLoot } : {}) };
}

export async function sweepStakes(pool: DbPool) {
  const due = (await pool.query("SELECT id FROM stakes_races WHERE status='open' AND resolves_at <= now() ORDER BY resolves_at")).rows;
  let resolved = 0;
  for (const { id } of due) {
    const client = await pool.connect();
    try { await client.query('BEGIN'); await resolveStakes(client, id); await client.query('COMMIT'); resolved++; }
    catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepStakes]', id, e?.code || e?.message || e); } // 40P01 / transient → next tick retries; a PERSISTENT throw freezes this stakes' escrow → log it (the sweepAuctions poison-row precedent)
    finally { client.release(); }
  }
  return { resolved };
}

async function stakesInfo(pool: DbPool, characterId: DomainValue) {
  const st = (await pool.query('SELECT current FROM stakes_state WHERE id=1')).rows[0];
  const g = st?.current ? (await pool.query("SELECT * FROM stakes_races WHERE id=$1 AND status='open'", [st.current])).rows[0] : null;
  const base = { buyin: STABLE.STAKES.BUYIN, minEntrants: STABLE.STAKES.MIN_ENTRANTS, payouts: STABLE.STAKES.PAYOUTS };
  if (!g || new Date(g.resolves_at) <= new Date()) return { ...base, open: false };
  const ent = (await pool.query(
    'SELECT e.racer_name, e.kind, e.form, e.buyin, e.character_id FROM stakes_entries e JOIN characters c ON c.id=e.character_id AND c.alive WHERE e.race_id=$1 ORDER BY e.form DESC',
    [g.id],
  )).rows;
  const livePool = ent.reduce((sum: number, e: DomainValue) => sum + Number(e.buyin || 0), 0);
  const trackCondition = trackConditionFromSeed(`stakes:${g.id}`);
  return { ...base, open: true, id: g.id, pool: livePool, trackCondition, trackLabel: TRACK_LABELS[trackCondition],
    entrants: ent.length, mine: ent.some((e: DomainValue) => e.character_id === characterId),
    field: ent.map((e: DomainValue) => ({ racer: e.racer_name, kind: e.kind, form: Number(e.form) })),
    closesSeconds: Math.max(0, Math.ceil((new Date(g.resolves_at).getTime() - Date.now()) / 1000)) };
}

export async function stableBoard(pool: DomainValue, characterId: DomainValue) {
  const legend = (await pool.query(
    'SELECT racer_wins, COALESCE(agent_flag, false) AS agent_flag FROM account_persistent WHERE account_id=(SELECT account_id FROM characters WHERE id=$1)',
    [characterId],
  )).rows[0];
  const viewerIsAgent = Boolean(legend?.agent_flag);
  const rows = (await pool.query(
    `SELECT r.*, c.name AS owner, c.jail_until, c.hosp_until, c.safe_until, c.witpro_until,
            c.sleep_until, c.wanted_until, ap.rat, COALESCE(ap.agent_flag, false) AS agent_flag
       FROM racers r
       JOIN characters c ON c.id = r.character_id AND c.alive
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id`)).rows;
  const ownerReady = (r: DomainValue) =>
    !jailed(r) && !hospitalized(r) && !safeHoused(r) && !witproActive(r) && !sleepWindowActive(r, { rat: r.rat });
  const field = rows.map((r: DomainValue) => ({
    racerId: r.id, ownerId: r.character_id, owner: r.owner, kind: r.kind, name: r.name, form: form(r),
    record: `${Number(r.wins)}-${Number(r.losses)}`, wins: Number(r.wins), rank: racerRankOf(r.wins).name,
    mine: r.character_id === characterId,
    raceLimit: r.race_limit == null ? null : Math.floor(Number(r.race_limit)), injured: !!injured(r),
    taking: r.race_limit != null && !injured(r) && ownerReady(r) && r.character_id !== characterId && Boolean(r.agent_flag) === viewerIsAgent,
  })).sort((a: DomainValue, b: DomainValue) => b.wins - a.wins || b.form - a.form);
  const studMarket = rows
    .filter((r: DomainValue) => r.stud_fee != null && Number(r.stud_fee) > 0 && (r.character_id === characterId || Boolean(r.agent_flag) === viewerIsAgent))
    .map((r: DomainValue) => ({
      racerId: r.id,
      ownerId: r.character_id,
      owner: r.owner,
      kind: r.kind,
      name: r.name,
      generation: Number(r.generation || 0),
      speed: Number(r.speed),
      stamina: Number(r.stamina),
      heart: Number(r.heart),
      form: form(r),
      wins: Number(r.wins),
      studFee: Math.floor(Number(r.stud_fee)),
      vetFee: STUD_VET_FEE,
      injured: !!injured(r),
      studCooldownSeconds: secsTo(r.stud_at),
      mine: r.character_id === characterId,
      available: !injured(r) && ownerReady(r) && secsTo(r.stud_at) === 0 && r.character_id !== characterId && Boolean(r.agent_flag) === viewerIsAgent,
    }))
    .sort((a: DomainValue, b: DomainValue) => b.generation - a.generation || b.form - a.form);
  const lw = Number(legend?.racer_wins || 0);
  const decorateMeet = (m: Record<string, unknown>) => {
    const tc = meetTrackCondition(String(m.id || ''));
    return { ...m, trackCondition: tc, trackLabel: TRACK_LABELS[tc] };
  };
  const matchTrackCondition = trackConditionFromSeed(`match:${dayOf()}`);
  return {
    stable: rows.filter((r: DomainValue) => r.character_id === characterId).sort((a: DomainValue, b: DomainValue) => Number(b.wins) - Number(a.wins)).map(racerView),
    field,
    studMarket,
    meets: {
      dog: (STABLE.MEETS.dog as Record<string, unknown>[]).map(decorateMeet),
      horse: (STABLE.MEETS.horse as Record<string, unknown>[]).map(decorateMeet),
    },
    kinds: STABLE.KINDS,
    tactics: PACING_TACTICS,
    matchTrackCondition,
    matchTrackLabel: TRACK_LABELS[matchTrackCondition],
    minLevel: STABLE.MIN_LEVEL, trainCost: STABLE.TRAIN_COST, trainEnergy: STABLE.TRAIN_ENERGY,
    statCap: STABLE.STAT_CAP, stats: STABLE.STATS, stableMax: STABLE.STABLE_MAX,
    minStake: STABLE.MIN_STAKE, maxStake: STABLE.MAX_STAKE, breedCost: STABLE.BREED_COST,
    legend: { wins: lw, title: racerLegendOf(lw).name },
    stakes: await stakesInfo(pool, characterId),
  };
}

export async function stableLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT r.name, r.kind, r.wins, r.losses, r.speed, r.stamina, r.heart, c.name AS owner
       FROM racers r JOIN characters c ON c.id = r.character_id AND c.alive`)).rows;
  const racers = rows.map((r: DomainValue) => ({ racer: r.name, kind: r.kind, owner: r.owner, record: `${Number(r.wins)}-${Number(r.losses)}`,
    wins: Number(r.wins), form: form(r), rank: racerRankOf(r.wins).name }))
    .filter((x: DomainValue) => x.wins > 0 || x.form > 0).sort((a: DomainValue, b: DomainValue) => b.wins - a.wins || b.form - a.form).slice(0, 15);
  const legend = (await pool.query(
    `SELECT a.racer_wins, c.name FROM account_persistent a JOIN characters c ON c.account_id=a.account_id AND c.alive
      WHERE a.racer_wins > 0 AND NOT a.agent_flag AND NOT a.npc_flag ORDER BY a.racer_wins DESC LIMIT 15`)).rows // agents AND residents excluded from the human status board (residents field racers since step three)
    .map((r: DomainValue) => ({ owner: r.name, wins: Number(r.racer_wins), title: racerLegendOf(r.racer_wins).name }));
  return { racers, legend };
}

export { raceCircuit as enterCircuit };
