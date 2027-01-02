import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// THE REGIMEN — the expanded training system (omerta-training-expansion-design.md,
import { REGIMEN, UNDERWORLD, PACING, FIRST_SESSION_GRACE, levelOf, disciplineLvlOf, drillOf, dayOf, jailed, hospitalized, safeHoused, witproActive, npcOf , coolLeft, coolWait } from './rules.ts';
import { GameError } from './game.ts';
import { accountDailyClaims, takeAccountDailyClaim } from './accountdaily.ts';

const DISC_IDS = REGIMEN.DISCIPLINES.map((d: DomainValue) => d.id);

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

export async function addXp(client: PoolClientLike, characterId: DomainValue, discipline: DomainValue, xp: DomainValue) {
  const row = (await client.query(
    'SELECT xp FROM character_disciplines WHERE character_id=$1 AND discipline=$2', [characterId, discipline])).rows[0];
  const total = Number(row?.xp || 0) + xp;
  if (row) await client.query('UPDATE character_disciplines SET xp=$3 WHERE character_id=$1 AND discipline=$2', [characterId, discipline, total]);
  else await client.query('INSERT INTO character_disciplines (character_id, discipline, xp) VALUES ($1,$2,$3)', [characterId, discipline, xp]);
  return total;
}

// ── train a discipline — the gym's fourth-through-eighth doors, on the gym's ONE clock ──
export async function trainDiscipline(ch: CharacterRecord, id: DomainValue, client: PoolClientLike, h: ActionContext, { fromYard = false, reps }: DomainValue = {}) {
  if (!DISC_IDS.includes(id)) throw new GameError('bad_discipline', 'No such discipline.');
  if (!fromYard && jailed(ch)) throw new GameError('jailed', 'No gym in lockup — but there\'s an iron pile in the yard.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before training.");
  if (safeHoused(ch)) throw new GameError('safe', 'No gym sessions from a safehouse — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep off the gym floor.");
  const setReps = reps === undefined || reps === null
    ? 1
    : parseStrictInt(reps, 'bad_reps', 'Pick 1, 2, or 3 training sets.');
  if (setReps < 1 || setReps > 3) {
    throw new GameError('bad_reps', 'Pick 1, 2, or 3 training sets.');
  }
  const energyCost = REGIMEN.ENERGY * setReps;
  if (Number(ch.energy) < energyCost) throw new GameError('energy', 'Too tired to train.');
  const lvl = levelOf(Number(ch.respect || 0));
  const rookieGymCd = !h.acct?.agent_flag && lvl <= FIRST_SESSION_GRACE.TRAIN_CD_MAX_LVL
    ? FIRST_SESSION_GRACE.TRAIN_CD_MS : PACING.TRAIN_CD_MS;
  const baseCd = Number(process.env.TRAIN_CD_MS ?? rookieGymCd);
  const gymCool = baseCd > 0 ? coolLeft(ch.train_at) : 0;
  if (gymCool)
    throw new GameError('cooldown', `The body needs a minute. Back to the gym in ${coolWait(gymCool)}.`, { cooldownSeconds: gymCool });
  const cur = Number(h.owned.disciplines?.[id] || 0);
  if (disciplineLvlOf(cur) >= REGIMEN.CAP) throw new GameError('capped', 'You\'ve mastered that discipline.');
  const tac = (await client.query('SELECT ancestor_peak_stats FROM character_tactical_state WHERE actor_id=$1', [String(ch.id)])).rows[0];
  const peak = Number(tac?.ancestor_peak_stats || 0);
  const curStats = Number(ch.muscle || 0) + Number(ch.cunning || 0) + Number(ch.speed || 0);
  const ancestorCatchup = peak > 0 && curStats < Math.floor(peak * 0.60);
  const trainCd = baseCd * setReps;
  ch.energy = Number(ch.energy) - energyCost;
  const trainAt = new Date(Date.now() + trainCd);
  await client.query('UPDATE characters SET train_at=$2 WHERE id=$1', [ch.id, trainAt]);
  ch.train_at = trainAt;
  let gain = 0;
  let roll = 0;
  for (let i = 0; i < setReps; i++) {
    roll = Math.random();
    gain += REGIMEN.XP_MIN + Math.floor(roll * (REGIMEN.XP_MAX - REGIMEN.XP_MIN + 1));
  }
  if (ancestorCatchup) gain *= 2;
  const before = disciplineLvlOf(cur);
  const total = await addXp(client, ch.id, id, gain);
  if (!h.owned.disciplines) h.owned.disciplines = {};
  h.owned.disciplines[id] = total;
  const after = disciplineLvlOf(total);
  await h.rngLog(client, ch.id, `regimen:${id}`, roll, `+${gain} xp (${total})`);
  await h.bumpDaily(client, ch.id, 'train', setReps);
  if (after > before) await h.notify(client, ch.id, 'discipline_up', { discipline: id, level: after });
  return { ok: true, discipline: id, ...(setReps > 1 ? { reps: setReps } : {}), ...(ancestorCatchup ? { ancestorCatchup: true } : {}),
    xp: gain, total, level: after, levelUp: after > before,
    nextTrainSeconds: trainCd > 0 ? Math.ceil(trainCd / 1000) : 0 };
}

async function drillProgress(client: PoolClientLike, characterId: DomainValue, day: DomainValue) {
  const row = (await client.query('SELECT counters FROM daily_progress WHERE character_id=$1 AND day=$2', [characterId, day])).rows[0];
  return row ? JSON.parse(row.counters) : {};
}

function trainerDiscipline(npc: DomainValue, disc: DomainValue) {
  const t = REGIMEN.TRAINERS[npc];
  if (t !== 'lowest') return t;
  let low = DISC_IDS[0];
  for (const id of DISC_IDS) if (Number(disc?.[id] || 0) < Number(disc?.[low] || 0)) low = id;
  return low;
}

// ── claim a trainer's daily drill ──
export async function claimDrill(ch: CharacterRecord, npc: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No claiming trainer drills from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before claiming drills.");
  if (safeHoused(ch)) throw new GameError('safe', 'No claiming trainer drills from a safehouse — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — no meeting trainers.");
  if (typeof npc !== 'string' || !Object.hasOwn(REGIMEN.TRAINERS, npc)) throw new GameError('bad_trainer', 'Nobody by that name runs drills.');
  const day = dayOf();
  const d = drillOf(npc, day);
  const counters = await drillProgress(client, ch.id, day);
  if (Number(counters[d.kind] || 0) < d.n) throw new GameError('not_done', `Not yet — ${d.how} (${counters[d.kind] || 0}/${d.n}).`);
  if (!await takeAccountDailyClaim(client, ch.account_id, day, 'drill', npc))
    throw new GameError('claimed', 'You already ran that drill today.');
  const taken = await client.query(
    'INSERT INTO npc_drills (character_id, day, npc) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [ch.id, day, npc]);
  if (!taken.rowCount) throw new GameError('claimed', 'You already ran that drill today.');
  const disc = h.owned.disciplines || {};
  const target = trainerDiscipline(npc, disc);
  const total = await addXp(client, ch.id, target, REGIMEN.DRILL_XP);
  if (!h.owned.disciplines) h.owned.disciplines = {};
  h.owned.disciplines[target] = total;
  const sharpUntil = new Date(Date.now() + 6 * 3600_000);
  await client.query('UPDATE characters SET drill_sharp_until = $2 WHERE id = $1', [ch.id, sharpUntil]);
  ch.drill_sharp_until = sharpUntil;
  const nm = npcOf(npc)?.name || npc;
  await h.notify(client, ch.id, 'drill_done', { npc, npcName: nm, discipline: target, xp: REGIMEN.DRILL_XP });
  return { ok: true, npc, npcName: nm, discipline: target, xp: REGIMEN.DRILL_XP, total, level: disciplineLvlOf(total), drillSharpUntil: sharpUntil.toISOString() };
}

// ── the board: your disciplines + today's six drills with live progress ──
export async function regimenBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const day = dayOf();
  const disc = h.owned.disciplines || {};
  const counters = await drillProgress(client, ch.id, day);
  const claimed = new Set((await client.query(
    'SELECT npc FROM npc_drills WHERE character_id=$1 AND day=$2', [ch.id, day])).rows.map((r: DomainValue) => r.npc));
  for (const id of await accountDailyClaims(client, ch.account_id, day, 'drill')) claimed.add(id);
  const npcName = (id: DomainValue) => (UNDERWORLD.NPCS.find((n: DomainValue) => n.id === id) || {}).name || id;
  return {
    disciplines: REGIMEN.DISCIPLINES.map((d: DomainValue) => {
      const xp = Number(disc[d.id] || 0), lvl = disciplineLvlOf(xp);
      const nextAt = REGIMEN.XP_DIVISOR * lvl * lvl; // xp where the NEXT level lands
      const prevAt = REGIMEN.XP_DIVISOR * (lvl - 1) * (lvl - 1);
      return { id: d.id, name: d.name, desc: d.desc, xp, level: lvl, cap: REGIMEN.CAP,
        nextXp: lvl >= REGIMEN.CAP ? null : nextAt,
        pct: lvl >= REGIMEN.CAP ? 100 : Math.max(0, Math.min(100, Math.floor(((xp - prevAt) / (nextAt - prevAt)) * 100))) };
    }),
    drills: Object.keys(REGIMEN.TRAINERS).map((npc: DomainValue) => {
      const d = drillOf(npc, day);
      return { npc, trainer: npcName(npc), discipline: trainerDiscipline(npc, disc),
        kind: d.kind, n: d.n, how: d.how,
        progress: Math.min(Number(counters[d.kind] || 0), d.n),
        done: Number(counters[d.kind] || 0) >= d.n, claimed: claimed.has(npc), xp: REGIMEN.DRILL_XP };
    }),
    energy: REGIMEN.ENERGY,
    trainSeconds: ch.train_at && new Date(ch.train_at) > new Date()
      ? Math.ceil((new Date(ch.train_at).getTime() - Date.now()) / 1000) : 0,
  };
}
