import type { ActionContext, CharacterRecord, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// WORD ON THE STREET (STREET LIFE, task #318 — founder-directed "more tasks located in each area
import crypto from 'node:crypto';
import { GameError, dailyCounterAdvanced, gainRespect } from './game.ts';
import { CORNER, DISTRICTS, cornerTasksOf, dayOf, jailed, hospitalized, safeHoused, witproActive, districtName } from './rules.ts';
import { accountDailyClaims, takeBoundedAccountDailyClaim } from './accountdaily.ts';

async function countersOf(client: Queryable, chId: DomainValue, day: DomainValue) {
  const row = (await client.query('SELECT counters FROM daily_progress WHERE character_id=$1 AND day=$2', [chId, day])).rows[0];
  return row ? JSON.parse(row.counters) : {};
}

export async function cornerBoard(ch: CharacterRecord, client: Queryable) {
  const day = dayOf();
  const tasks = cornerTasksOf(ch.loc, day);
  const canParallel = (typeof (client as DomainValue)?.connect === 'function' || (client as DomainValue)?.isSingleClient === false)
    && typeof (client as DomainValue)?.release !== 'function';
  let jobs: DomainValue[];
  let claimedKinds: Set<string>;
  let counters: DomainValue;
  let chain: DomainValue;
  if (canParallel) {
    const [jobsRes, kindsRes, countersRes, chainRes] = await Promise.all([
      client.query('SELECT district, slot, claimed, baseline FROM corner_jobs WHERE character_id=$1 AND day=$2', [ch.id, day]),
      accountDailyClaims(client, ch.account_id, day, 'corner'),
      countersOf(client, ch.id, day),
      client.query('SELECT step, last_day FROM corner_chains WHERE character_id=$1 AND district=$2', [ch.id, ch.loc]),
    ]);
    jobs = jobsRes.rows;
    claimedKinds = kindsRes;
    counters = countersRes;
    chain = chainRes.rows[0];
  } else {
    jobs = (await client.query(
      'SELECT district, slot, claimed, baseline FROM corner_jobs WHERE character_id=$1 AND day=$2', [ch.id, day])).rows;
    claimedKinds = await accountDailyClaims(client, ch.account_id, day, 'corner');
    counters = await countersOf(client, ch.id, day);
    chain = (await client.query(
      'SELECT step, last_day FROM corner_chains WHERE character_id=$1 AND district=$2', [ch.id, ch.loc])).rows[0];
  }
  const here = new Map(jobs.filter((j: DomainValue) => j.district === ch.loc).map((j: DomainValue) => [Number(j.slot), j]));
  for (const job of jobs.filter((j: DomainValue) => j.claimed)) {
    const kind = cornerTasksOf(job.district, day).find((task: DomainValue) => task.slot === Number(job.slot))?.kind;
    if (kind) claimedKinds.add(kind); // pre-account-latch rows remain authoritative until estate migration
  }
  const claimedToday = claimedKinds.size;
  return {
    district: ch.loc, districtName: districtName(ch.loc),
    cash: CORNER.CASH, respect: CORNER.RESPECT,
    maxDay: CORNER.MAX_DAY, claimedToday, leftToday: Math.max(0, CORNER.MAX_DAY - claimedToday),
    tasks: tasks.map((t: DomainValue) => {
      const job = here.get(t.slot);
      const accepted = !!job;
      const claimed = !!job?.claimed || claimedKinds.has(t.kind);
      const actorOpen = !jailed(ch) && !hospitalized(ch) && !safeHoused(ch) && !witproActive(ch);
      const claimOpen = actorOpen && claimedToday < CORNER.MAX_DAY && !claimedKinds.has(t.kind);
      let baseline: DomainRow = {};
      try { baseline = job?.baseline ? JSON.parse(job.baseline) : {}; } catch { baseline = {}; }
      return {
        ...t, accepted, claimed,
        canAccept: !accepted && actorOpen && !claimedKinds.has(t.kind),
        canClaim: accepted && !claimed && claimOpen
          && dailyCounterAdvanced(counters[t.kind], baseline[t.kind]),
      };
    }),
    chain: {
      step: Number(chain?.step || 0), steps: CORNER.CHAIN_STEPS,
      advancedToday: Number(chain?.last_day || -1) === day,
      bonus: CORNER.CHAIN_BONUS, respectBonus: CORNER.CHAIN_RESPECT,
    },
  };
}

async function advanceChain(client: PoolClientLike, ch: CharacterRecord, day: DomainValue) {
  const row = (await client.query(
    'SELECT step, last_day FROM corner_chains WHERE character_id=$1 AND district=$2 FOR UPDATE',
    [ch.id, ch.loc])).rows[0];
  if (row && Number(row.last_day) === day) return null;   // already showed up here today
  const step = Number(row?.step || 0) + 1;
  if (step >= CORNER.CHAIN_STEPS) {
    if (row) await client.query(
      'UPDATE corner_chains SET step=0, last_day=$3, started_day=$3 WHERE character_id=$1 AND district=$2',
      [ch.id, ch.loc, day]);
    else await client.query(   // only reachable if CHAIN_STEPS is ever tuned to 1 — the lever is a lever
      'INSERT INTO corner_chains (character_id, district, step, last_day, started_day) VALUES ($1,$2,0,$3,$3)',
      [ch.id, ch.loc, day]);
    return { done: true, step: CORNER.CHAIN_STEPS, cash: CORNER.CHAIN_BONUS, respect: CORNER.CHAIN_RESPECT };
  }
  if (row) await client.query(
    'UPDATE corner_chains SET step=$3, last_day=$4 WHERE character_id=$1 AND district=$2', [ch.id, ch.loc, step, day]);
  else await client.query(
    'INSERT INTO corner_chains (character_id, district, step, last_day, started_day) VALUES ($1,$2,$3,$4,$4)',
    [ch.id, ch.loc, step, day]);
  return { done: false, step, of: CORNER.CHAIN_STEPS };
}

export async function acceptCorner(ch: CharacterRecord, slot: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No working the corner from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No working the corner from a safehouse — a shield, not a bunker.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const day = dayOf();
  const tasks = cornerTasksOf(ch.loc, day);
  const t = tasks.find((x: DomainValue) => x.slot === Number(slot));
  if (!t) throw new GameError('bad_slot', "No such job on this corner today.");
  if ((await accountDailyClaims(client, ch.account_id, day, 'corner')).has(t.kind))
    throw new GameError('done_kind', 'The corner already paid you for that kind of work today — different job, different envelope.');
  const counters = await countersOf(client, ch.id, day);
  const ins = await client.query(
    `INSERT INTO corner_jobs (character_id, day, district, slot, baseline)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [ch.id, day, ch.loc, t.slot, JSON.stringify(counters)]);
  if (!ins.rowCount) throw new GameError('taken', 'You already took that job.');
  return { ok: true, corner: 'accepted', kind: t.kind, how: t.how, district: ch.loc };
}

export async function claimCorner(ch: CharacterRecord, slot: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No collecting from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No collecting the corner from a safehouse — a shield, not a bunker.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const day = dayOf();
  const tasks = cornerTasksOf(ch.loc, day);
  const t = tasks.find((x: DomainValue) => x.slot === Number(slot));
  if (!t) throw new GameError('bad_slot', 'No such job on this corner today.');
  const job = (await client.query(
    'SELECT * FROM corner_jobs WHERE character_id=$1 AND day=$2 AND district=$3 AND slot=$4 FOR UPDATE',
    [ch.id, day, ch.loc, t.slot])).rows[0];
  if (!job) throw new GameError('not_taken', 'Take the job first — then do the work.');
  if (job.claimed) throw new GameError('claimed', 'That envelope is already in your pocket.');
  const claimedRows = (await client.query(
    'SELECT district, slot FROM corner_jobs WHERE character_id=$1 AND day=$2 AND claimed', [ch.id, day])).rows;
  const claimedKinds = await accountDailyClaims(client, ch.account_id, day, 'corner');
  for (const claimed of claimedRows) {
    const kind = cornerTasksOf(claimed.district, day).find((x: DomainValue) => x.slot === Number(claimed.slot))?.kind;
    if (kind) claimedKinds.add(kind);
  }
  const claimedToday = claimedKinds.size;
  if (claimedToday >= CORNER.MAX_DAY)
    throw new GameError('capped', `The corner pays ${CORNER.MAX_DAY} envelopes a day — fresh work tomorrow.`);
  if (claimedKinds.has(t.kind))
    throw new GameError('done_kind', 'The corner already paid you for that kind of work today — different job, different envelope.');
  const counters = await countersOf(client, ch.id, day);
  const base = JSON.parse(job.baseline || '{}');
  if (!dailyCounterAdvanced(counters[t.kind], base[t.kind]))
    throw new GameError('not_done', `The work comes first — ${t.how}.`);
  if (!await takeBoundedAccountDailyClaim(client, ch.account_id, day, 'corner', t.kind, CORNER.MAX_DAY)) {
    const claimsAfterRace = await accountDailyClaims(client, ch.account_id, day, 'corner');
    const capped = claimsAfterRace.size >= CORNER.MAX_DAY;
    throw new GameError(capped ? 'capped' : 'done_kind',
      capped
        ? `The corner pays ${CORNER.MAX_DAY} envelopes a day — fresh work tomorrow.`
        : 'The corner already paid you for that kind of work today — different job, different envelope.');
  }
  await client.query(
    'UPDATE corner_jobs SET claimed=true WHERE character_id=$1 AND day=$2 AND district=$3 AND slot=$4',
    [ch.id, day, ch.loc, t.slot]);
  const chain = await advanceChain(client, ch, day);
  if (chain?.done && DISTRICTS.some((d: DomainValue) => d.id === ch.loc)) {
    await client.query(
      `INSERT INTO city_encounters
         (id, owner_character_id, owner_generation, scenario_id, district, revision, status, model_json, completed_at)
       VALUES ($1, $2, $3, $4, $5, 1, 'won', $6, $7)`,
      [
        crypto.randomUUID(),
        ch.id,
        Math.max(1, Math.floor(Number(ch.generation || 1))),
        `${ch.loc}-patrol`,
        ch.loc,
        JSON.stringify({ source: 'corner_chain', district: ch.loc }),
        new Date(),
      ],
    );
  }
  const cash = CORNER.CASH + (chain?.done ? chain.cash : 0);
  const respect = CORNER.RESPECT + (chain?.done ? chain.respect : 0);
  ch.cash = Number(ch.cash) + cash;
  gainRespect(h, ch, respect);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cash, reason: 'corner:job' });
  await h.track(client, ch.account_id, 'corner', { kind: t.kind, district: ch.loc, chain: chain?.done || false });
  return { ok: true, corner: 'claimed', kind: t.kind, cash, respect,
    claimedToday: claimedToday + 1, maxDay: CORNER.MAX_DAY,
    ...(chain ? { chain: chain.done ? { done: true, district: ch.loc, bonus: chain.cash, respectBonus: chain.respect } : { step: chain.step, of: chain.of } } : {}) };
}
