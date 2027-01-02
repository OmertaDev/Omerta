import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike } from './types.ts';
// CREW HEISTS — THE BIG SCORE (design: omerta-crew-heists-design.md). The game's first co-op
import crypto from 'node:crypto';
import { GameError, bus, bumpMastery, effectiveStat, gainRespect, withCharacter } from './game.ts';
import { HEIST_JOBS, HEIST_ROLES, heistJobOf, HEIST_PLAN_TTL_MS, HEIST_ASYNC_TTL_MS, HEIST_RAT_BPS, HEIST_LEADER_WEIGHT,
         HEIST_INSIDE_CD_MS, HEIST_CASE_ENERGY, HEIST_CASE_STEP, HEIST_CASE_MAX, heistFenceMultOf,
         HEIST_FENCE_HEAT, HEIST_RANKS, heistRankOf, HEIST_FILL_MAX, HEIST_FILL_FEE, HEIST_STANDIN, HEIST_MERC_WAIT_MS, SHIPMENT,
         CONSTANTS, M3, M4, levelOf, jailed, inHole, hospitalized, safeHoused, witproActive, usd, businessOf, districtName, coolLeft, coolWait, crewRankOf, masteryLvlOf, hasMasteryUnlock, hasTriadSynergy } from './rules.ts';
import { recordInfrastructureWarPoints, rookieShielded, sleepWindowActive, warActive } from './social/shared.ts';
import { accrued, decayedScrutiny, npcPendingScale, rowPadCount, upkeepOwed } from './business.ts';
import { pactActive } from './diplomacy.ts';
import { hasActivePrecisionLockTool } from './syndicate.ts';
import { wearItemDurability } from './items.ts';
import { ensureWeeklyBulletinSnapshot } from './bulletin.ts';
import { heistMemberReadiness, recommendHeistRole } from './heist-readiness.ts';
import { aggregateHotLootFx, awardCrewHeistLoot, rollActivityHotLoot } from './hotloot.ts';
import { activeHomePrepBuffOf } from './worldgraph.ts';
import { recordDeedBenefitEligibility } from './deedbenefits.ts';

const uid = () => crypto.randomUUID();
const rand = (a: DomainValue, b: DomainValue) => a + Math.floor(Math.random() * (b - a + 1));
function rejectNulId(val: unknown, code: string, msg: string): string {
  const s = String(val ?? '');
  if (s.includes('\0')) throw new GameError(code, msg);
  return s;
}
const cooling = (ch: DomainValue, now = Date.now()) =>
  !ch?.heist_at ? 0
    : ch.crew_heist_at ? coolLeft(ch.crew_heist_at, now)
    : ch.solo_heist_at ? 0
    : coolLeft(ch.heist_at, now);
const ttlOf = (row: DomainValue) => (row?.async_window ? HEIST_ASYNC_TTL_MS : HEIST_PLAN_TTL_MS);
const stale = (row: DomainValue) => Date.now() - new Date(row.created_at).getTime() > ttlOf(row);

async function activeMembership(client: PoolClientLike, characterId: DomainValue) {
  const rows = (await client.query(
    `SELECT m.heist_id, ch.created_at, ch.async_window
       FROM crew_heist_members m
       JOIN crew_heists ch ON ch.id = m.heist_id
      WHERE m.character_id=$1 AND ch.status='planning'`,
    [characterId],
  )).rows;
  return rows.find((r: DomainValue) => !stale(r)) || null;
}

function gateJoiner(ch: CharacterRecord, job: DomainValue, pulled = 0) {
  if (jailed(ch)) throw new GameError('jailed', 'Nobody plans a score from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition. See the Doc first.");
  if (safeHoused(ch)) throw new GameError('safe', "No jobs from a safehouse — a shield, not a bunker.");
  if (witproActive(ch)) throw new GameError('witpro', 'No jobs while under marshal protection.');
  const jobCool = cooling(ch);
  if (jobCool) throw new GameError('cooldown', `Your next job lines up in ${coolWait(jobCool)} — one Score per window.`, { cooldownSeconds: jobCool });
  if (levelOf(Number(ch.respect)) < job.lvl) throw new GameError('level', `${job.name} wants made players — level ${job.lvl}.`);
  if (job.minPulled && Number(pulled) < job.minPulled)
    throw new GameError('notoriety', `${job.name} only takes proven crews — pull ${job.minPulled} scores first (you have ${pulled}).`);
}
async function pulledOf(client: PoolClientLike, accountId: DomainValue) {
  return Number((await client.query('SELECT heists_pulled FROM account_persistent WHERE account_id=$1', [accountId])).rows[0]?.heists_pulled || 0);
}

function pickRole(job: DomainValue, want: DomainValue, taken: DomainValue) {
  if (want && !job.roles.includes(want))
    throw new GameError('bad_role', `${job.name} needs: ${job.roles.join(', ')}.`);
  const open = job.roles.filter((r: DomainValue) => !taken.includes(r));
  if (want && !open.includes(want)) throw new GameError('role_taken', `Someone already has the ${want} seat.`);
  return want || open[0];
}

const DEPUTY_TRIGGER_WAIT_MS = 10 * 60 * 1000;

async function syncHeistReadyClock(client: PoolClientLike, heistId: DomainValue, job: DomainValue) {
  const crew = (await client.query(
    `SELECT c.id AS character_id, c.alive, c.jail_until, c.hosp_until, c.safe_until, c.witpro_until,
            c.heist_at, c.crew_heist_at, c.solo_heist_at,
            EXISTS (SELECT 1 FROM bleed_outs bo WHERE bo.victim_id = c.id AND bo.status = 'bleeding') AS bleeding,
            m.role, m.hired, m.committed_until
       FROM crew_heist_members m
       JOIN characters c ON c.id = m.character_id
      WHERE m.heist_id=$1`,
    [heistId],
  )).rows;
  const allReady = crew.length >= job.crew && crew.every((c: DomainValue) => heistMemberReadiness(c).ready);
  const cur = (await client.query('SELECT * FROM heist_automation WHERE heist_id=$1 FOR UPDATE', [heistId])).rows[0] || null;
  const autoGo = Boolean(cur?.auto_go);
  let readySince = cur?.ready_since || null;
  if (allReady && !readySince) {
    readySince = new Date();
    await client.query(
      `INSERT INTO heist_automation (heist_id, auto_go, ready_since)
       VALUES ($1, $2, $3)
       ON CONFLICT (heist_id) DO UPDATE SET ready_since = COALESCE(heist_automation.ready_since, $3)`,
      [heistId, autoGo, readySince],
    );
  } else if (!allReady && readySince) {
    readySince = null;
    await client.query('UPDATE heist_automation SET ready_since=NULL WHERE heist_id=$1', [heistId]);
  }
  return { allReady, autoGo, readySince };
}

function heistExecuteLockHooks(heistId: DomainValue) {
  return {
    beforeCharacterLock: async (client: PoolClientLike, accountId: DomainValue) => {
      const hid = String(heistId || '');
      if (!hid || hid.includes('\0')) return { chars: new Set<string>(), accts: new Set<string>() };
      const me = (await client.query('SELECT id, account_id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
      const mems = (await client.query(
        'SELECT m.character_id, c.account_id FROM crew_heist_members m LEFT JOIN characters c ON c.id = m.character_id AND c.alive WHERE m.heist_id=$1',
        [hid],
      )).rows;
      const charIds = [...new Set([
        ...(me ? [String(me.id)] : []),
        ...mems.map((r: DomainValue) => String(r.character_id)),
      ])].sort();
      for (const cid of charIds) {
        await client.query('SELECT id FROM characters WHERE id=$1 AND alive FOR UPDATE', [cid]);
      }
      const acctIds = [...new Set([
        ...(me?.account_id ? [String(me.account_id)] : []),
        ...mems.map((r: DomainValue) => (r.account_id ? String(r.account_id) : '')).filter(Boolean),
      ])].sort();
      for (const aid of acctIds) {
        await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
      }
      return { chars: new Set(charIds), accts: new Set(acctIds) };
    },
    afterAccountLock: async (client: PoolClientLike, _accountId: DomainValue, ch: CharacterRecord, prelocked: DomainValue) => {
      const hid = String(heistId || '');
      if (!hid || hid.includes('\0')) return;
      const heist = (await client.query("SELECT id FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [hid])).rows[0];
      if (!heist) return;
      const current = (await client.query(
        'SELECT m.character_id, c.account_id FROM crew_heist_members m LEFT JOIN characters c ON c.id = m.character_id AND c.alive WHERE m.heist_id=$1',
        [hid],
      )).rows;
      const lockedChars = prelocked?.chars instanceof Set ? prelocked.chars : new Set<string>();
      const lockedAccts = prelocked?.accts instanceof Set ? prelocked.accts : new Set<string>();
      if (
        !lockedChars.has(String(ch.id))
        || current.some((r: DomainValue) => !lockedChars.has(String(r.character_id)) || (r.account_id && !lockedAccts.has(String(r.account_id))))
      ) {
        throw new GameError('contention', 'The heist crew shifted while lining up — try again.');
      }
    },
  };
}

export async function maybeAutoExecuteHeist(pool: DbPool, heistId: DomainValue) {
  if (!pool || !heistId || String(heistId).includes('\0')) return null;
  const row = (await pool.query(
    `SELECT ch.id, ch.leader_character, c.account_id, ha.auto_go
       FROM crew_heists ch
       JOIN characters c ON c.id = ch.leader_character AND c.alive
       LEFT JOIN heist_automation ha ON ha.heist_id = ch.id
      WHERE ch.id=$1 AND ch.status='planning'
        AND NOT EXISTS (SELECT 1 FROM crew_heist_members rm WHERE rm.heist_id = ch.id AND rm.ratted)`,
    [heistId],
  )).rows[0];
  if (!row || !row.auto_go || !row.account_id) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await withCharacter(pool, row.account_id, async (leaderCh: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
        const anyRatted = (await client.query(
          'SELECT 1 FROM crew_heist_members WHERE heist_id=$1 AND ratted LIMIT 1',
          [heistId],
        )).rows[0];
        if (anyRatted) return null;
        const committedRows = (await client.query(
          'SELECT character_id FROM crew_heist_members WHERE heist_id=$1 AND committed_until IS NOT NULL AND NOT COALESCE(hired, false)',
          [heistId],
        )).rows;
        const notifyIds = new Set<string>([String(leaderCh.id), ...committedRows.map((m: DomainValue) => String(m.character_id))]);
        const res: DomainValue = await executeHeist(leaderCh, heistId, client, h, { autoExec: true });
        if (res?.ok) {
          for (const cid of notifyIds) {
            await client.query('SAVEPOINT heist_auto_notify');
            try {
              await h.notify(client, cid, 'heist_auto_done', {
                job: res.name || res.job,
                score: Boolean(res.score),
                blown: Boolean(res.blown),
                share: cid === String(leaderCh.id) ? Number(res.share || 0) : 0,
                hot: cid === String(leaderCh.id) ? Number(res.hot || 0) : 0,
                jailSeconds: Number(res.jailSeconds || 0),
              });
              await client.query('RELEASE SAVEPOINT heist_auto_notify');
            } catch {
              await client.query('ROLLBACK TO SAVEPOINT heist_auto_notify').catch(() => {});
              await client.query('RELEASE SAVEPOINT heist_auto_notify').catch(() => {});
            }
          }
        }
        return res;
      }, heistExecuteLockHooks(heistId));
    } catch (e: DomainValue) {
      if (e?.code === 'contention' && attempt < 2) continue;
      return null;
    }
  }
  return null;
}

async function assertInsideJobTargetEligible(
  client: PoolClientLike,
  biz: DomainValue,
  crewRows: ReadonlyArray<DomainValue>,
  phase: 'plan' | 'execute',
): Promise<{ owner: DomainValue; ownerAcct: DomainValue }> {
  const owner = (await client.query(
    'SELECT id, account_id, loc, respect, is_npc, wanted_until, jail_until, hosp_until, safe_until, witpro_until, sleep_until FROM characters WHERE id=$1 AND alive',
    [biz.character_id],
  )).rows[0];
  if (!owner) {
    throw new GameError(phase === 'plan' ? 'no_mark' : 'mark_gone', 'No active owner stands behind that front.');
  }
  const ownerAcct = (await client.query(
    'SELECT rat, npc_flag FROM account_persistent WHERE account_id=$1',
    [owner.account_id],
  )).rows[0] || {};
  if (hospitalized(owner)) throw new GameError('hosp', "They're under the Doc's care — even we have rules.");
  if (safeHoused(owner)) throw new GameError('safe_target', "They've gone to ground and shuttered the street.");
  if (sleepWindowActive(owner, ownerAcct)) {
    throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  }
  if (witproActive(owner)) throw new GameError('witpro', 'They vanished into witness protection.');
  if (rookieShielded(owner, ownerAcct)) {
    throw new GameError('rookie_shield', `Rookies under level ${M3.ROOKIE_SHIELD_LVL} are off-limits unless wanted or flagged as a rat.`);
  }
  const crewIds = [...new Set(crewRows.map((m) => String(m.id)).filter(Boolean))];
  const crewAcctIds = [...new Set(crewRows.map((m) => String(m.account_id || '')).filter(Boolean))];
  if (crewIds.includes(String(biz.character_id)) || crewAcctIds.includes(String(owner.account_id))) {
    throw new GameError('own_mark', phase === 'plan' ? "Robbing your own till isn't a job, it's an accounting problem." : 'The mark is standing IN your crew.');
  }
  const ownerGang = (await client.query(
    'SELECT gang_id FROM gang_members WHERE character_id=$1',
    [biz.character_id],
  )).rows[0]?.gang_id || null;
  if (ownerGang && crewIds.length > 0) {
    const inList = crewIds.map((_, i) => `$${i + 1}`).join(',');
    const crewGangs = (await client.query(
      `SELECT DISTINCT gang_id FROM gang_members WHERE character_id IN (${inList})`,
      crewIds,
    )).rows.map((r: DomainValue) => String(r.gang_id)).filter(Boolean);
    if (crewGangs.includes(String(ownerGang))) {
      throw new GameError('family', "That front flies the crew's own flag. Omertà.");
    }
    for (const cg of crewGangs) {
      if (await pactActive(client, cg, ownerGang)) {
        throw new GameError('pact', 'A sworn family treaty bars hitting their fronts — break the pact first.');
      }
    }
  }
  if (!ownerAcct.rat && crewAcctIds.length > 0) {
    const ownerCrews = (await client.query(
      'SELECT crew_id FROM crew_members WHERE account_id=$1',
      [owner.account_id],
    )).rows.map((r: DomainValue) => String(r.crew_id)).filter(Boolean);
    if (ownerCrews.length > 0) {
      const aPh = crewAcctIds.map((_, i) => `$${i + 1}`).join(',');
      const memberCrews = (await client.query(
        `SELECT DISTINCT crew_id FROM crew_members WHERE account_id IN (${aPh})`,
        crewAcctIds,
      )).rows.map((r: DomainValue) => String(r.crew_id)).filter(Boolean);
      if (memberCrews.some((cid) => ownerCrews.includes(cid))) {
        throw new GameError('crew', "They're in your crew — no inside jobs on your own.");
      }
    }
  }
  const frontDist = biz.district || owner.loc || crewRows[0]?.loc;
  if (frontDist && crewRows.some((m) => m.loc !== frontDist)) {
    throw new GameError(
      'district',
      phase === 'plan'
        ? `Be in ${districtName(frontDist)} to case that front.`
        : `The whole crew must be in ${districtName(frontDist)} to pull an inside job on that front.`,
      { district: frontDist },
    );
  }
  return { owner, ownerAcct };
}

// PLAN — the leader picks the job and fronts the stake (tools & bribes; sunk once you go).
// Step two: `role` claims the leader's seat; the INSIDE JOB takes a `businessId` mark.
export async function planHeist(
  ch: CharacterRecord,
  jobId: DomainValue,
  optsOrTarget: DomainValue,
  clientOrRole: DomainValue,
  hOrClient: DomainValue,
  maybeH?: DomainValue,
  maybeOpts: DomainValue = {},
) {
  const positional = typeof hOrClient?.query === 'function';
  const client: PoolClientLike = positional ? hOrClient : clientOrRole;
  const h: ActionContext = positional ? maybeH : hOrClient;
  const opts = positional
    ? { ...(maybeOpts || {}), businessId: optsOrTarget ?? maybeOpts?.businessId, role: clientOrRole ?? maybeOpts?.role }
    : (optsOrTarget || {});
  const { role: wantRole, businessId, fence, autoGoWhenReady, commit, openToAgents, asyncWindow: wantAsync } = opts;
  const job = heistJobOf(jobId);
  if (!job) throw new GameError('bad_job', 'No such job on the books.');
  gateJoiner(ch, job, await pulledOf(client, ch.account_id));
  if (await activeMembership(client, ch.id)) throw new GameError('busy', "You're already on a job.");
  if (Number(ch.cash) < job.stake) throw new GameError('cash', `${job.name} takes ${usd(job.stake)} up front — tools and bribes.`);
  let target: DomainValue = null;
  if (job.rateBps) { // the inside job wants a mark — a PLAYER's front
    if (h.acct?.agent_flag) {
      throw new GameError('inside_human_only', 'Inside jobs target a player front and stay restricted to human crews.');
    }
    if (!businessId) throw new GameError('no_mark', 'An inside job needs a mark — name the front.');
    const cleanBizId = rejectNulId(businessId, 'no_mark', 'No such front in town.');
    const biz = (await client.query('SELECT * FROM businesses WHERE id=$1', [cleanBizId])).rows[0];
    if (!biz) throw new GameError('no_mark', 'No such front in town.');
    if (biz.character_id === ch.id) throw new GameError('own_mark', "Robbing your own till isn't a job, it's an accounting problem.");
    await assertInsideJobTargetEligible(client, biz, [ch], 'plan');
    target = cleanBizId;
  }
  const role = pickRole(job, wantRole, []);
  const fenced = !!fence && !job.rateBps;
  const openAgents = (openToAgents === undefined ? Boolean(h.acct?.agent_flag) : Boolean(openToAgents)) && !job.rateBps;
  const autoGo = Boolean(autoGoWhenReady);
  const asyncWindow = Boolean(wantAsync);
  const planTtl = asyncWindow ? HEIST_ASYNC_TTL_MS : HEIST_PLAN_TTL_MS;
  const committedUntil = (commit || autoGo) ? new Date(Date.now() + planTtl) : null;
  ch.cash = Number(ch.cash) - job.stake;
  const id = uid();
  await client.query(
    'INSERT INTO crew_heists (id, job, leader_character, target_business, fenced, open_to_agents, async_window) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [id, job.id, ch.id, target, fenced, openAgents, asyncWindow],
  );
  await client.query(
    'INSERT INTO crew_heist_members (heist_id, character_id, role, committed_until) VALUES ($1,$2,$3,$4)',
    [id, ch.id, role, committedUntil],
  );
  if (autoGo) {
    await client.query('INSERT INTO heist_automation (heist_id, auto_go, ready_since) VALUES ($1, true, NULL)', [id]);
  }
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -job.stake, reason: 'heist:crew:stake' });
  await h.track(client, ch.account_id, 'heist_plan', { job: job.id, autoGo, openToAgents: openAgents, asyncWindow });
  return { ok: true, op: 'heist', id, job: job.id, name: job.name, role, crewNeeded: job.crew - 1, stake: job.stake, fenced, openToAgents: openAgents, autoGoWhenReady: autoGo, asyncWindow, ...(committedUntil ? { committed: true } : {}) };
}

// JOIN — off the open board; the job's gates apply to every member. `role` picks your seat.
export async function joinHeist(ch: CharacterRecord, heistId: DomainValue, wantRole: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainRow = {}) {
  const cleanHeistId = rejectNulId(heistId, 'no_heist', 'That job is gone.');
  const row = (await client.query("SELECT * FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [cleanHeistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  if (stale(row)) throw new GameError('stale', 'That plan went cold.');
  const job = heistJobOf(row.job);
  if (h.acct?.agent_flag) {
    if (row.target_business || job?.rateBps) {
      throw new GameError('inside_human_only', 'Inside jobs target a player front and stay restricted to human crews.');
    }
    if (!row.open_to_agents) {
      throw new GameError('closed_to_agents', 'That heist crew is closed to autonomous agents.');
    }
  }
  gateJoiner(ch, job, await pulledOf(client, ch.account_id));
  if (await activeMembership(client, ch.id)) throw new GameError('busy', "You're already on a job.");
  const existingMembers = (await client.query(
    'SELECT character_id, role, COALESCE(ratted, false) AS ratted FROM crew_heist_members WHERE heist_id=$1',
    [cleanHeistId],
  )).rows as Array<{ character_id: string; role: string; ratted: boolean }>;
  if (existingMembers.some((m) => String(m.character_id) === String(row.leader_character) && m.ratted)) {
    throw new GameError('heist_ratted', 'That heist plan has already been burned.');
  }
  const taken = existingMembers.map((r) => r.role);
  if (taken.length >= job.crew) throw new GameError('full', 'The crew is set.');
  if (row.target_business) { // nobody robs their own till from the inside of the crew
    const biz = (await client.query('SELECT character_id FROM businesses WHERE id=$1', [row.target_business])).rows[0];
    if (biz && biz.character_id === ch.id) throw new GameError('own_mark', "That's YOUR front they're casing.");
  }
  const role = pickRole(job, wantRole, taken);
  const committedUntil = opts?.commit === true ? new Date(Date.now() + ttlOf(row)) : null;
  await client.query(
    'INSERT INTO crew_heist_members (heist_id, character_id, role, committed_until) VALUES ($1,$2,$3,$4)',
    [cleanHeistId, ch.id, role, committedUntil],
  );
  const sync = await syncHeistReadyClock(client, cleanHeistId, job);
  await h.track(client, ch.account_id, 'heist_join', { job: job.id, committed: Boolean(committedUntil) });
  return {
    ok: true,
    op: 'heist',
    id: cleanHeistId,
    job: job.id,
    name: job.name,
    role,
    crew: taken.length + 1,
    crewNeeded: job.crew - taken.length - 1,
    ...(committedUntil ? { committed: true, committedUntil: committedUntil.toISOString() } : {}),
    ...(committedUntil && sync.allReady && sync.autoGo ? { autoGoPending: true } : {}),
  };
}

async function freeHeistHand(client: PoolClientLike, loc: DomainValue) {
  const freeQ = (extra: DomainValue, params: DomainValue) => client.query(
    `SELECT id FROM characters WHERE is_npc AND alive
       AND (jail_until IS NULL OR jail_until < now())
       AND (hosp_until IS NULL OR hosp_until < now())
       AND (safe_until IS NULL OR safe_until < now())
       AND (witpro_until IS NULL OR witpro_until < now())
       AND (heist_at IS NULL
            OR (crew_heist_at IS NOT NULL AND crew_heist_at <= now())
            OR (crew_heist_at IS NULL AND (solo_heist_at IS NOT NULL OR heist_at <= now())))
       AND id NOT IN (SELECT victim_id FROM bleed_outs WHERE status='bleeding')
       AND id NOT IN (SELECT m.character_id FROM crew_heist_members m
                        JOIN crew_heists ch2 ON ch2.id = m.heist_id WHERE ch2.status='planning')
       ${extra} ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`,
    params,
  );
  return (await freeQ('AND loc = $1', [loc])).rows[0] || (await freeQ('', [])).rows[0] || null;
}

export async function fillHeist(ch: CharacterRecord, heistId: DomainValue, wantRole: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (HEIST_FILL_MAX <= 0) throw new GameError('no_fill', 'The crews want real bodies.');
  const cleanHeistId = rejectNulId(heistId, 'no_heist', 'That job is gone.');
  const row = (await client.query("SELECT * FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [cleanHeistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  if (row.leader_character !== ch.id) throw new GameError('not_leader', 'Only the leader hires the crew.');
  if (jailed(ch)) throw new GameError('jailed', 'Nobody hires a crew from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition. See the Doc first.");
  if (safeHoused(ch)) throw new GameError('safe', "No hiring from a safehouse — a shield, not a bunker.");
  if (witproActive(ch)) throw new GameError('witpro', 'No hiring while under marshal protection.');
  if (stale(row)) throw new GameError('stale', 'That plan went cold.');
  const job = heistJobOf(row.job);
  if (job.rateBps || row.target_business) {
    throw new GameError('inside_real_crew', 'Inside jobs target a player front and require real crewmates — no hired hands.');
  }
  const members = (await client.query('SELECT role, hired, COALESCE(family_backup, false) AS family_backup FROM crew_heist_members WHERE heist_id=$1', [cleanHeistId])).rows;
  if (members.length >= job.crew) throw new GameError('full', 'The crew is set.');
  const hiredCount = members.filter((m: DomainValue) => m.hired && !m.family_backup).length;
  if (hiredCount >= HEIST_FILL_MAX)
    throw new GameError('fill_capped', `${job.name} takes at most ${HEIST_FILL_MAX} hired hand${HEIST_FILL_MAX === 1 ? '' : 's'} — the rest are real bodies.`);
  if (Number(ch.cash) < HEIST_FILL_FEE) throw new GameError('cash', `A hand wants ${usd(HEIST_FILL_FEE)} up front — tools and their cut.`);
  const role = pickRole(job, wantRole, members.map((m: DomainValue) => m.role));
  const free = await freeHeistHand(client, ch.loc);
  if (!free) throw new GameError('no_hand', 'Nobody on the street will take the job right now.');
  ch.cash = Number(ch.cash) - HEIST_FILL_FEE;
  await client.query('INSERT INTO crew_heist_members (heist_id, character_id, role, hired) VALUES ($1,$2,$3,true)', [cleanHeistId, free.id, role]);
  const sync = await syncHeistReadyClock(client, cleanHeistId, job);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -HEIST_FILL_FEE, reason: 'heist:hire' });
  await h.track(client, ch.account_id, 'heist_fill', { job: job.id, role });
  return { ok: true, id: cleanHeistId, job: job.id, name: job.name, role, hired: true, fee: HEIST_FILL_FEE,
           crew: members.length + 1, crewMax: job.crew, crewNeeded: job.crew - members.length - 1,
           ...(sync.allReady && sync.autoGo ? { autoGoPending: true } : {}) };
}

export async function standInHeist(ch: CharacterRecord, heistId: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'Nobody manages crew stand-ins from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition. See the Doc first.");
  if (safeHoused(ch)) throw new GameError('safe', "No jobs from a safehouse — a shield, not a bunker.");
  if (witproActive(ch)) throw new GameError('witpro', 'No jobs while under marshal protection.');
  const cleanHeistId = rejectNulId(heistId, 'no_heist', 'That job is gone.');
  const row = (await client.query("SELECT * FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [cleanHeistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  if (row.leader_character !== ch.id) throw new GameError('not_leader', 'Only the leader manages crew stand-ins.');
  if (stale(row)) throw new GameError('stale', 'That plan went cold.');
  const job = heistJobOf(row.job);
  const hasAutoGo = body?.autoGoWhenReady !== undefined;
  const hasOpenToAgents = body?.openToAgents !== undefined;
  const hasRole = body?.role !== undefined && body?.role !== null && String(body.role).trim() !== '';
  const wantsHire = hasRole || (!hasAutoGo && !hasOpenToAgents);
  const settingsResult: DomainRow = {};
  if (hasOpenToAgents) {
    const openNext = Boolean(body.openToAgents);
    if (openNext && job.rateBps) {
      throw new GameError('inside_human_only', 'Inside jobs target a player front and stay restricted to human crews.');
    }
    await client.query('UPDATE crew_heists SET open_to_agents=$2 WHERE id=$1', [cleanHeistId, openNext]);
    settingsResult.openToAgents = openNext;
  }
  if (hasAutoGo) {
    const autoNext = Boolean(body.autoGoWhenReady);
    if (autoNext) {
      const hasRatted = (await client.query(
        'SELECT 1 FROM crew_heist_members WHERE heist_id=$1 AND ratted LIMIT 1',
        [cleanHeistId],
      )).rows[0];
      if (hasRatted) {
        throw new GameError('heist_ratted', 'Auto-execution cannot be enabled on a compromised heist.');
      }
    }
    await client.query(
      `INSERT INTO heist_automation (heist_id, auto_go, ready_since)
       VALUES ($1, $2, NULL)
       ON CONFLICT (heist_id) DO UPDATE SET auto_go = $2`,
      [cleanHeistId, autoNext],
    );
    settingsResult.autoGoWhenReady = autoNext;
  }
  if (!wantsHire) {
    const sync = hasAutoGo ? await syncHeistReadyClock(client, cleanHeistId, job) : null;
    return {
      ok: true,
      op: 'heist_standin',
      id: cleanHeistId,
      job: job.id,
      name: job.name,
      ...settingsResult,
      ...(sync?.allReady && settingsResult.autoGoWhenReady ? { autoGoPending: true } : {}),
    };
  }
  if (job.rateBps || row.target_business) {
    throw new GameError('inside_real_crew', 'Inside jobs target a player front and require real crewmates — no specialist stand-ins.');
  }
  const members = (await client.query('SELECT role, hired, COALESCE(family_backup, false) AS family_backup FROM crew_heist_members WHERE heist_id=$1', [cleanHeistId])).rows;
  if (members.length >= job.crew) throw new GameError('full', 'The crew is already set.');
  const hiredCount = members.filter((m: DomainValue) => m.hired && !m.family_backup).length;
  const lobbyAgeMs = Math.max(0, Date.now() - new Date(row.created_at).getTime());
  const mercUnlocked = lobbyAgeMs >= HEIST_MERC_WAIT_MS;
  const maxStandins = mercUnlocked ? Math.max(HEIST_FILL_MAX, job.crew - 1) : HEIST_FILL_MAX;
  if (hiredCount >= maxStandins) {
    const waitLeft = Math.max(1, Math.ceil((HEIST_MERC_WAIT_MS - lobbyAgeMs) / 1000));
    throw new GameError(
      'fill_capped',
      hiredCount < job.crew - 1
        ? `${job.name} takes at most ${HEIST_FILL_MAX} hired hand immediately — recruit real crew or wait ${waitLeft}s to hire extra Syndicate Mercenaries.`
        : `${job.name} cannot replace the leader seat with a mercenary.`,
      { ...(hiredCount < job.crew - 1 ? { mercUnlockSeconds: waitLeft } : {}) },
    );
  }
  const baseFee = Math.max(HEIST_STANDIN.MIN_FEE, Math.round(job.stake * HEIST_STANDIN.STAKE_MULT));
  const extraMerc = hiredCount >= HEIST_FILL_MAX;
  const fee = extraMerc ? Math.round(baseFee * 1.5) : baseFee;
  if (Number(ch.cash) < fee) {
    throw new GameError('cash', `${extraMerc ? 'An extra Syndicate Mercenary' : 'A specialist stand-in'} demands ${usd(fee)} up front.`);
  }
  const role = pickRole(job, hasRole ? String(body.role).trim() : undefined, members.map((m: DomainValue) => m.role));
  const free = await freeHeistHand(client, ch.loc);
  if (!free) throw new GameError('no_hand', 'No specialist on the street is free to stand in right now.');
  const committedUntil = new Date(Date.now() + ttlOf(row));
  ch.cash = Number(ch.cash) - fee;
  await client.query(
    'INSERT INTO crew_heist_members (heist_id, character_id, role, hired, committed_until) VALUES ($1,$2,$3,true,$4)',
    [cleanHeistId, free.id, role, committedUntil],
  );
  const sync = await syncHeistReadyClock(client, cleanHeistId, job);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'heist:standin', counterparty: cleanHeistId });
  await h.track(client, ch.account_id, 'heist_standin', { job: job.id, role, fee });
  return {
    ok: true,
    op: 'heist_standin',
    id: cleanHeistId,
    job: job.id,
    name: job.name,
    ...settingsResult,
    role,
    standinHired: true,
    fee,
    crew: members.length + 1,
    crewMax: job.crew,
    crewNeeded: job.crew - members.length - 1,
    ...(sync.allReady && sync.autoGo ? { autoGoPending: true } : {}),
  };
}

export async function setHeistStandby(ch: CharacterRecord, ready: boolean, client: PoolClientLike) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no signaling standby from solitary.");
  const next = Boolean(ready);
  await client.query('UPDATE characters SET heist_standby=$2 WHERE id=$1', [ch.id, next]);
  ch.heist_standby = next;
  return { ok: true, op: 'heist_standby', standby: next };
}

export async function recruitFamilyStandbyHeist(
  ch: CharacterRecord,
  heistId: DomainValue,
  body: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
) {
  if (jailed(ch)) throw new GameError('jailed', 'Nobody calls in family crew from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition. See the Doc first.");
  if (safeHoused(ch)) throw new GameError('safe', "No jobs from a safehouse — a shield, not a bunker.");
  if (witproActive(ch)) throw new GameError('witpro', 'No jobs while under marshal protection.');
  const gangId = h.owned?.gangId;
  if (!gangId) throw new GameError('no_gang', 'Join or found a Family to call standby crew.');
  const cleanHeistId = rejectNulId(heistId, 'no_heist', 'That job is gone.');
  const row = (await client.query("SELECT * FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [cleanHeistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  if (row.leader_character !== ch.id) throw new GameError('not_leader', 'Only the leader calls in standby teammates.');
  if (stale(row)) throw new GameError('stale', 'That plan went cold.');
  const job = heistJobOf(row.job);
  const members = (await client.query(
    'SELECT character_id, role, COALESCE(ratted, false) AS ratted FROM crew_heist_members WHERE heist_id=$1',
    [cleanHeistId],
  )).rows as Array<{ character_id: string; role: string; ratted: boolean }>;
  if (members.some((m) => m.ratted)) {
    throw new GameError('heist_ratted', 'Standby family teammates cannot be drafted into a compromised heist.');
  }
  if (members.length >= job.crew) throw new GameError('full', 'The crew is already set.');
  const wantRole = body?.role !== undefined && body?.role !== null && String(body.role).trim() !== ''
    ? String(body.role).trim()
    : undefined;
  const role = pickRole(job, wantRole, members.map((m) => m.role));
  let targetOwnerId: string | null = null;
  if (row.target_business) {
    const tb = (await client.query('SELECT character_id FROM businesses WHERE id=$1', [row.target_business])).rows[0] as { character_id?: string } | undefined;
    targetOwnerId = tb?.character_id ? String(tb.character_id) : null;
  }
  const candRows = (await client.query(
    `SELECT c.id, c.name, c.respect, c.muscle, c.cunning, c.speed,
            c.jail_until, c.hosp_until, c.safe_until, c.witpro_until,
            c.heist_at, c.crew_heist_at, c.solo_heist_at,
            COALESCE(ap.heists_pulled, 0) AS heists_pulled,
            COALESCE(ap.agent_flag, false) AS agent_flag
       FROM gang_members gm
       JOIN characters c ON c.id = gm.character_id AND c.alive
       JOIN accounts a ON a.id = c.account_id AND a.status <> 'banned'
       JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE gm.gang_id = $1
        AND c.id <> $2
        AND COALESCE(c.heist_standby, false) = true
        AND NOT COALESCE(c.is_npc, false)
        AND c.id NOT IN (SELECT victim_id FROM bleed_outs WHERE status='bleeding')
      ORDER BY (COALESCE(c.muscle, 0) + COALESCE(c.cunning, 0) + COALESCE(c.speed, 0)) DESC, c.id ASC`,
    [gangId, ch.id],
  )).rows as Array<Record<string, unknown>>;

  let picked: { id: string; name: string } | null = null;
  for (const c of candRows) {
    if (targetOwnerId && String(c.id) === targetOwnerId) continue;
    if (jailed(c) || hospitalized(c) || safeHoused(c) || witproActive(c) || cooling(c)) continue;
    if (levelOf(Number(c.respect || 0)) < Number(job.lvl || 1)) continue;
    if (job.minPulled && Number(c.heists_pulled || 0) < Number(job.minPulled)) continue;
    if (Boolean(c.agent_flag) && (job.rateBps || row.target_business || !row.open_to_agents)) continue;
    const locked = (await client.query(
      `SELECT id, name, respect, jail_until, hosp_until, safe_until, witpro_until,
              heist_at, crew_heist_at, solo_heist_at, COALESCE(heist_standby, false) AS heist_standby
         FROM characters
        WHERE id=$1 AND alive
        FOR UPDATE SKIP LOCKED`,
      [String(c.id)],
    )).rows[0] as Record<string, unknown> | undefined;
    if (!locked || !locked.heist_standby) continue;
    if (jailed(locked) || hospitalized(locked) || safeHoused(locked) || witproActive(locked) || cooling(locked)) continue;
    const bleeding = (await client.query("SELECT 1 FROM bleed_outs WHERE victim_id=$1 AND status='bleeding' LIMIT 1", [String(locked.id)])).rows[0];
    if (bleeding) continue;
    if (await activeMembership(client, String(locked.id))) continue;
    picked = { id: String(locked.id), name: String(locked.name || 'Teammate') };
    break;
  }
  if (!picked) {
    throw new GameError('no_standby', 'No eligible Family teammates have Standby enabled right now.');
  }
  const candId = picked.id;
  const candName = picked.name;
  const committedUntil = new Date(Date.now() + ttlOf(row));
  await client.query(
    'INSERT INTO crew_heist_members (heist_id, character_id, role, hired, family_backup, committed_until) VALUES ($1,$2,$3,false,true,$4)',
    [cleanHeistId, candId, role, committedUntil],
  );
  const sync = await syncHeistReadyClock(client, cleanHeistId, job);
  await h.notify(client, candId, 'heist_standby_joined', {
    heistId: cleanHeistId,
    job: job.id,
    name: job.name,
    leader: ch.name,
    role,
  });
  return {
    ok: true,
    op: 'heist_recruit_standby',
    id: cleanHeistId,
    job: job.id,
    name: job.name,
    role,
    recruitedId: candId,
    recruitedName: candName,
    crew: members.length + 1,
    crewMax: job.crew,
    crewNeeded: job.crew - members.length - 1,
    ...(sync.allReady && sync.autoGo ? { autoGoPending: true } : {}),
  };
}

// FAMILY SPECIALIST BACKUP — unlocks 1 additional contractor seat on 4- and 5-man Big Scores for
// established Families (holding >=1 district OR 3+ living members), distinct from solo HEIST_FILL_MAX.
export async function familyBackupHeist(ch: CharacterRecord, heistId: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'Nobody dispatches family specialists from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition. See the Doc first.");
  if (safeHoused(ch)) throw new GameError('safe', "No jobs from a safehouse — a shield, not a bunker.");
  if (witproActive(ch)) throw new GameError('witpro', 'No jobs while under marshal protection.');
  const cleanHeistId = rejectNulId(heistId, 'no_heist', 'That job is gone.');
  const row = (await client.query("SELECT * FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [cleanHeistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  if (row.leader_character !== ch.id) throw new GameError('not_leader', 'Only the leader calls in family specialist backup.');
  if (stale(row)) throw new GameError('stale', 'That plan went cold.');
  const job = heistJobOf(row.job);
  if (job.rateBps || row.target_business) {
    throw new GameError('inside_real_crew', 'Inside jobs target a player front and require real crewmates.');
  }
  if (job.crew < 4) {
    throw new GameError('crew_size', 'Family specialist backup is reserved for 4- and 5-man Big Scores.');
  }
  const gangId = h.owned?.gangId;
  if (!gangId) {
    throw new GameError('no_gang', 'Join or found a Family to draw on specialist backup.');
  }
  const heldCount = Number((await client.query('SELECT COUNT(*) c FROM districts WHERE holder_gang=$1', [gangId])).rows[0]?.c || 0);
  const memberCount = Number((await client.query(
    'SELECT COUNT(*) c FROM gang_members gm JOIN characters c ON c.id=gm.character_id AND c.alive WHERE gm.gang_id=$1',
    [gangId],
  )).rows[0]?.c || 0);
  if (heldCount < 1 && memberCount < 3) {
    throw new GameError('family_standing', 'Your Family needs at least 1 held district or 3 living members to dispatch specialist backup.');
  }
  const members = (await client.query('SELECT role, hired, COALESCE(family_backup, false) AS family_backup FROM crew_heist_members WHERE heist_id=$1', [cleanHeistId])).rows;
  if (members.length >= job.crew) throw new GameError('full', 'The crew is already set.');
  if (members.some((m: DomainValue) => m.hired && m.family_backup)) {
    throw new GameError('backup_capped', `${job.name} already has a Family specialist assigned.`);
  }
  const fee = Math.max(HEIST_STANDIN.MIN_FEE, Math.round(job.stake * HEIST_STANDIN.STAKE_MULT * 0.90));
  if (Number(ch.cash) < fee) {
    throw new GameError('cash', `Family specialist backup demands ${usd(fee)} up front.`);
  }
  const wantRole = body?.role !== undefined && body?.role !== null && String(body.role).trim() !== ''
    ? String(body.role).trim()
    : undefined;
  const role = pickRole(job, wantRole, members.map((m: DomainValue) => m.role));
  const free = await freeHeistHand(client, ch.loc);
  if (!free) throw new GameError('no_hand', 'No family specialist is free to roll right now.');
  const committedUntil = new Date(Date.now() + ttlOf(row));
  ch.cash = Number(ch.cash) - fee;
  await client.query(
    'INSERT INTO crew_heist_members (heist_id, character_id, role, hired, family_backup, committed_until) VALUES ($1,$2,$3,true,true,$4)',
    [cleanHeistId, free.id, role, committedUntil],
  );
  const sync = await syncHeistReadyClock(client, cleanHeistId, job);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'heist:standin', counterparty: cleanHeistId });
  await h.track(client, ch.account_id, 'heist_family_backup', { job: job.id, role, fee, gangId });
  return {
    ok: true,
    op: 'heist_family_backup',
    id: cleanHeistId,
    job: job.id,
    name: job.name,
    role,
    familyBackup: true,
    fee,
    crew: members.length + 1,
    crewMax: job.crew,
    crewNeeded: job.crew - members.length - 1,
    ...(sync.allReady && sync.autoGo ? { autoGoPending: true } : {}),
  };
}

export async function leaveHeist(ch: CharacterRecord, heistId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const cleanHeistId = rejectNulId(heistId, 'no_heist', 'That job is gone.');
  const row = (await client.query("SELECT * FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [cleanHeistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  const mine = (await client.query('SELECT 1 FROM crew_heist_members WHERE heist_id=$1 AND character_id=$2', [cleanHeistId, ch.id])).rows[0];
  if (!mine) throw new GameError('not_crew', "You're not on that job.");
  if (row.leader_character === ch.id) {
    const job = heistJobOf(row.job);
    const standinPaid = Number((await client.query(
      "SELECT COALESCE(SUM(-amount),0) s FROM transactions WHERE character_id=$1 AND currency='cash' AND reason='heist:standin' AND counterparty=$2",
      [ch.id, cleanHeistId],
    )).rows[0]?.s || 0);
    ch.cash = Number(ch.cash) + job.stake + standinPaid; // pre-execution disband: stake + specialist stand-in escrow come back whole
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: job.stake, reason: 'heist:crew:stake' });
    if (standinPaid > 0) {
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: standinPaid, reason: 'heist:standin', counterparty: cleanHeistId });
    }
    await client.query("UPDATE crew_heists SET status='abandoned' WHERE id=$1", [cleanHeistId]);
    await client.query('DELETE FROM crew_heist_members WHERE heist_id=$1', [cleanHeistId]);
    await client.query('DELETE FROM heist_automation WHERE heist_id=$1', [cleanHeistId]);
    return { ok: true, op: 'heist', disbanded: true, refunded: job.stake + standinPaid };
  }
  await client.query('DELETE FROM crew_heist_members WHERE heist_id=$1 AND character_id=$2', [cleanHeistId, ch.id]);
  await syncHeistReadyClock(client, cleanHeistId, heistJobOf(row.job));
  return { ok: true, op: 'heist', left: true };
}

export async function commitHeistRole(ch: CharacterRecord, heistId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const cleanHeistId = rejectNulId(heistId, 'no_heist', 'That job is gone.');
  const row = (await client.query("SELECT * FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [cleanHeistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  if (stale(row)) throw new GameError('stale', 'That plan went cold.');
  const mine = (await client.query('SELECT role FROM crew_heist_members WHERE heist_id=$1 AND character_id=$2', [cleanHeistId, ch.id])).rows[0];
  if (!mine) throw new GameError('not_crew', "You're not on that job.");
  if (jailed(ch)) throw new GameError('jailed', 'Nobody locks in a role from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Not in your condition. See the Doc first.');
  if (safeHoused(ch)) throw new GameError('safe', 'No jobs from a safehouse — a shield, not a bunker.');
  if (witproActive(ch)) throw new GameError('witpro', 'No jobs while under marshal protection.');
  const jobCool = cooling(ch);
  if (jobCool) throw new GameError('cooldown', `Your next job lines up in ${coolWait(jobCool)} — one Score per window.`, { cooldownSeconds: jobCool });
  const committedUntil = new Date(Date.now() + ttlOf(row));
  await client.query('UPDATE crew_heist_members SET committed_until=$3 WHERE heist_id=$1 AND character_id=$2',
    [cleanHeistId, ch.id, committedUntil]);
  const sync = await syncHeistReadyClock(client, cleanHeistId, heistJobOf(row.job));
  await h.track(client, ch.account_id, 'heist_commit', { heist: cleanHeistId, role: mine.role });
  return {
    ok: true,
    op: 'heist',
    id: cleanHeistId,
    role: mine.role,
    committed: true,
    committedUntil: committedUntil.toISOString(),
    ...(sync.allReady && sync.autoGo ? { autoGoPending: true } : {}),
  };
}

export async function kickHeistMember(ch: CharacterRecord, heistId: DomainValue, targetCharacterId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'Nobody reshuffles a heist crew from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition. See the Doc first.");
  if (safeHoused(ch)) throw new GameError('safe', 'No managing a heist crew from a safehouse.');
  if (witproActive(ch)) throw new GameError('witpro', 'No managing a heist crew under marshal protection.');
  const cleanHeistId = rejectNulId(heistId, 'no_heist', 'That job is gone.');
  const row = (await client.query("SELECT * FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [cleanHeistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  if (row.leader_character !== ch.id) throw new GameError('not_leader', 'Only the leader replaces a slot on the crew.');
  const wantId = rejectNulId(targetCharacterId, 'bad_request', 'Invalid characterId.').trim();
  if (!wantId) throw new GameError('bad_request', 'Specify characterId to remove.');
  if (wantId === ch.id) throw new GameError('self', 'Use leave to call off your own plan.');
  const target = (await client.query('SELECT role, hired FROM crew_heist_members WHERE heist_id=$1 AND character_id=$2', [cleanHeistId, wantId])).rows[0];
  if (!target) throw new GameError('not_crew', 'Not on that job.');
  await client.query('DELETE FROM crew_heist_members WHERE heist_id=$1 AND character_id=$2', [cleanHeistId, wantId]);
  await syncHeistReadyClock(client, cleanHeistId, heistJobOf(row.job));
  await h.track(client, ch.account_id, 'heist_kick', { heist: cleanHeistId, role: target.role });
  return { ok: true, op: 'heist', id: cleanHeistId, kickedId: wantId, role: target.role, wasHired: !!target.hired };
}

export async function ratHeist(ch: CharacterRecord, heistId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no cutting deals from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'Too late to cut a deal from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition — see the Doc first.");
  if (safeHoused(ch)) throw new GameError('safe', "No tipping off the law from a safehouse.");
  if (witproActive(ch)) throw new GameError('witpro', 'No ratting jobs while under marshal protection.');
  const cleanHeistId = rejectNulId(heistId, 'no_heist', 'That job is gone.');
  const row = (await client.query("SELECT * FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [cleanHeistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  if (stale(row)) throw new GameError('stale', 'That plan went cold.');
  const members = (await client.query(
    'SELECT character_id, COALESCE(hired, false) AS hired, COALESCE(family_backup, false) AS family_backup FROM crew_heist_members WHERE heist_id=$1',
    [cleanHeistId],
  )).rows as Array<{ character_id: string; hired: boolean; family_backup: boolean }>;
  const hasStandbyDrafted = members.some((m) => !m.hired && m.family_backup);
  const otherRealPlayers = members.filter((m) => !m.hired && String(m.character_id) !== String(ch.id));
  if (row.leader_character === ch.id && (hasStandbyDrafted || otherRealPlayers.length > 0)) {
    throw new GameError('leader_rat', 'The leader cannot rat out a heist with real crewmates — leave to disband it instead.');
  }
  if (hasStandbyDrafted) {
    throw new GameError('standby_protected', 'Cannot rat out a heist with auto-drafted family standby teammates.');
  }
  const upd = await client.query('UPDATE crew_heist_members SET ratted=true WHERE heist_id=$1 AND character_id=$2', [cleanHeistId, ch.id]);
  if (!upd.rowCount) throw new GameError('not_crew', "You're not on that job.");
  await client.query('UPDATE heist_automation SET auto_go=false WHERE heist_id=$1', [cleanHeistId]);
  await h.track(client, ch.account_id, 'heist_rat', { job: row.job });
  return { ok: true, op: 'heist', ratted: true, job: row.job, name: heistJobOf(row.job)?.name || row.job };
}

export async function caseJob(ch: CharacterRecord, heistId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'Nobody cases a mark from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition. See the Doc first.");
  if (safeHoused(ch)) throw new GameError('safe', "No casing from a safehouse — a shield, not a bunker.");
  if (witproActive(ch)) throw new GameError('witpro', 'No casing marks while under marshal protection.');
  const cleanHeistId = rejectNulId(heistId, 'no_heist', 'That job is gone.');
  const row = (await client.query("SELECT id, created_at, async_window FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [cleanHeistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  if (stale(row)) throw new GameError('stale', 'That plan went cold.');
  const mine = (await client.query('SELECT cased FROM crew_heist_members WHERE heist_id=$1 AND character_id=$2', [cleanHeistId, ch.id])).rows[0];
  if (!mine) throw new GameError('not_crew', "You're not on that job.");
  if (mine.cased) throw new GameError('cased', "You've already cased this one — you can't case it twice.");
  if (Number(ch.energy) < HEIST_CASE_ENERGY) throw new GameError('energy', `Casing the joint takes ${HEIST_CASE_ENERGY} energy.`);
  ch.energy = Number(ch.energy) - HEIST_CASE_ENERGY; // energy IS persisted positionally — no clobber
  await client.query('UPDATE crew_heist_members SET cased=true WHERE heist_id=$1 AND character_id=$2', [cleanHeistId, ch.id]);
  await h.track(client, ch.account_id, 'heist_case', { heist: cleanHeistId });
  return { ok: true, cased: true, bonusStep: HEIST_CASE_STEP };
}

export async function fenceLoot(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No fencing hot loot from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "Not in your condition — see the Doc first.");
  if (safeHoused(ch)) throw new GameError('safe', "No fence takes a meeting with a ghost — the loot waits until you surface.");
  if (witproActive(ch)) throw new GameError('witpro', 'No fencing hot loot while under marshal protection.');
  const loot = Math.floor(Number(ch.heist_loot || 0));
  if (loot <= 0) throw new GameError('nothing', "You've got no hot loot to move.");
  const mult = heistFenceMultOf();
  const paid = Math.floor(loot * mult);
  ch.cash = Number(ch.cash) + paid;                    // cash + heat ARE persisted positionally
  ch.heat = Math.min(100, Number(ch.heat) + HEIST_FENCE_HEAT);
  ch.heist_loot = 0;                                    // keep the in-memory view honest (direct-SQL column)
  await client.query('UPDATE characters SET heist_loot = 0 WHERE id=$1', [ch.id]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: paid, reason: 'heist:fence' });
  await h.track(client, ch.account_id, 'heist_fence', { loot, paid });
  return { ok: true, loot, mult: +mult.toFixed(3), paid };
}

export async function executeHeist(ch: CharacterRecord, heistId: DomainValue, client: PoolClientLike, h: ActionContext, opts: { autoExec?: boolean } = {}) {
  if (safeHoused(ch)) throw new GameError('safe', "No jobs from a safehouse — a shield, not a bunker.");
  if (witproActive(ch)) throw new GameError('witpro', 'No jobs while under marshal protection.');
  if (!opts.autoExec && jailed(ch)) throw new GameError('jailed', 'Nobody calls a go from lockup.');
  if (!opts.autoExec && hospitalized(ch)) throw new GameError('hosp', "Not in your condition. See the Doc first.");
  if (String(heistId || '').includes('\0')) throw new GameError('no_heist', 'That job is gone.');
  const row = (await client.query("SELECT * FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [heistId])).rows[0];
  if (!row) throw new GameError('no_heist', 'That job is gone.');
  let deputyTrigger = false;
  if (row.leader_character !== ch.id) {
    const preMember = (await client.query(
      'SELECT committed_until FROM crew_heist_members WHERE heist_id=$1 AND character_id=$2',
      [heistId, ch.id],
    )).rows[0];
    const autoRow = (await client.query(
      'SELECT ready_since FROM heist_automation WHERE heist_id=$1 FOR UPDATE',
      [heistId],
    )).rows[0];
    const isCommittedMember = Boolean(preMember?.committed_until && new Date(preMember.committed_until).getTime() > Date.now());
    const readyLongEnough = Boolean(autoRow?.ready_since && (Date.now() - new Date(autoRow.ready_since).getTime() >= DEPUTY_TRIGGER_WAIT_MS));
    if (!isCommittedMember || !readyLongEnough) {
      throw new GameError('not_leader', 'The leader calls the go.');
    }
    deputyTrigger = true;
  }
  if (stale(row)) throw new GameError('stale', 'That plan went cold — walk away and start fresh.');
  const job = heistJobOf(row.job);
  const members = (await client.query('SELECT character_id, ratted, role, cased, hired, COALESCE(family_backup, false) AS family_backup, committed_until FROM crew_heist_members WHERE heist_id=$1', [heistId])).rows;
  const preIds = members.map((r: DomainValue) => r.character_id);
  const others: DomainRow = {};
  for (const id of preIds.filter((id: DomainValue) => id !== ch.id).sort()) {
    const r = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive FOR UPDATE', [id])).rows[0];
    if (!r) throw new GameError('crew_not_ready', 'One of the crew is in the ground. Recrew.');
    others[id] = r;
  }
  const hiredIds = new Set(members.filter((m: DomainValue) => m.hired).map((m: DomainValue) => m.character_id)); // hired hands: forfeit their cut, no legend/xp/rwa/respect (residents-in-crews)
  const committedIds = new Set(members
    .filter((m: DomainValue) => m.committed_until && new Date(m.committed_until).getTime() > Date.now())
    .map((m: DomainValue) => m.character_id));
  if (members.length < job.crew) throw new GameError('crew_short', `${job.name} needs ${job.crew} — you have ${members.length}.`);
  const crewRows = [ch, ...Object.values(others)];
  const crewIds = crewRows.map((m: DomainValue) => m.id);
  const bleedIn = crewIds.map((_: DomainValue, i: number) => `$${i + 1}`).join(',');
  const bleedingCrew = (await client.query(
    `SELECT victim_id FROM bleed_outs WHERE victim_id IN (${bleedIn}) AND status='bleeding' LIMIT 1`,
    crewIds,
  )).rows[0];
  if (bleedingCrew) {
    throw new GameError('crew_not_ready', 'Someone on the crew is bleeding out on the pavement — patch them up or recrew.');
  }
  const realCrewForGate = crewRows.filter((m: DomainValue) => !hiredIds.has(m.id));
  const realAcctIds = [...new Set(realCrewForGate.map((m: DomainValue) => m.account_id).filter(Boolean))];
  if (realAcctIds.length) {
    const acctIn = realAcctIds.map((_: DomainValue, i: number) => `$${i + 1}`).join(',');
    const bannedCrew = (await client.query(
      `SELECT 1 FROM accounts WHERE id IN (${acctIn}) AND status = 'banned' LIMIT 1`,
      realAcctIds,
    )).rows[0];
    if (bannedCrew) {
      throw new GameError('crew_not_ready', 'A crew member is barred from the city — recrew.');
    }
    if (row.target_business || job.rateBps || !row.open_to_agents) {
      const hasAgent = (await client.query(
        `SELECT 1 FROM account_persistent WHERE account_id IN (${acctIn}) AND agent_flag LIMIT 1`,
        realAcctIds,
      )).rows[0];
      if (hasAgent) {
        if (row.target_business || job.rateBps) {
          throw new GameError('inside_human_only', 'Inside jobs target a player front and stay restricted to human crews.');
        }
        if (!row.open_to_agents) {
          throw new GameError('closed_to_agents', 'That heist crew is closed to autonomous agents.');
        }
      }
    }
  }
  for (const m of crewRows) {
    const isCommitted = committedIds.has(m.id);
    const isHired = hiredIds.has(m.id);
    if (safeHoused(m) || witproActive(m) || (!isHired && m.id !== ch.id && cooling(m)) || (!isCommitted && (jailed(m) || hospitalized(m))))
      throw new GameError('crew_not_ready', 'The whole crew shows up clean, healthy, rested, and OUT of hiding — or nobody goes.');
  }
  const goCool = cooling(ch);
  if (goCool) throw new GameError('cooldown', `Your next job lines up in ${coolWait(goCool)}.`, { cooldownSeconds: goCool });

  let biz: DomainValue = null;
  let insideOwner: DomainValue = null;
  if (row.target_business) {
    biz = (await client.query('SELECT * FROM businesses WHERE id=$1 FOR UPDATE', [row.target_business])).rows[0];
    if (!biz) throw new GameError('mark_gone', 'The mark folded — that front is no more. Walk away.');
    if (members.some((m: DomainValue) => m.character_id === biz.character_id))
      throw new GameError('own_mark', "The mark is standing IN your crew.");
    if (biz.inside_at && Date.now() - new Date(biz.inside_at).getTime() < HEIST_INSIDE_CD_MS)
      throw new GameError('mark_hot', 'That front just got hit — the books are locked down. Give it a day.');
    if (Date.now() - new Date(biz.upkeep_at).getTime() >= CONSTANTS.BUSINESS_UPKEEP_COLD_MS)
      throw new GameError('cold', 'That front is cold — unpaid upkeep shut the register down.');
    if (decayedScrutiny(biz) >= CONSTANTS.BUSINESS_RAID_THRESHOLD)
      throw new GameError('feds_watching', 'The Bureau is parked outside that front. No crew goes near it.');
    const checked = await assertInsideJobTargetEligible(client, biz, crewRows, 'execute');
    insideOwner = checked.owner;
  }

  const doneAt = new Date(Date.now() + M4.HEIST_CD_MS);
  const stampCrewClock = (m: DomainValue): [Date, Date | null] => {
    const keepSolo = m.heist_at && m.solo_heist_at && new Date(m.solo_heist_at).getTime() > Date.now()
      ? new Date(m.solo_heist_at) : null;
    const nextHeist = keepSolo && keepSolo.getTime() > doneAt.getTime() ? keepSolo : doneAt;
    return [nextHeist, keepSolo];
  };
  const setMember = async (id: DomainValue, cols: DomainValue, params: DomainValue) => client.query(`UPDATE characters SET ${cols} WHERE id=$1`, [id, ...params]);
  await client.query("UPDATE crew_heists SET status='done' WHERE id=$1", [heistId]);
  await client.query('DELETE FROM heist_automation WHERE heist_id=$1', [heistId]);

  const standbyDraftedIds = new Set(
    members.filter((m: DomainValue) => !m.hired && m.family_backup).map((m: DomainValue) => String(m.character_id)),
  );
  const rats = members.filter((m: DomainValue) => m.ratted).map((m: DomainValue) => m.character_id);
  if (rats.length) {
    const payableRats = rats.filter((id: DomainValue) => String(id) !== String(row.leader_character));
    const payoutTotal = Math.floor(job.stake * HEIST_RAT_BPS / 10000);
    const share = payableRats.length ? Math.floor(payoutTotal / payableRats.length) : 0;
    const baseJailMs = Date.now() + job.jailS * 2 * 1000;
    for (const m of crewRows) {
      const existingJailMs = m.jail_until ? new Date(m.jail_until).getTime() : 0;
      const jailTo = new Date(Math.max(baseJailMs, existingJailMs));
      if (hiredIds.has(m.id)) {
        await setMember(m.id, 'jail_until=$2', [jailTo]);
        continue;
      }
      const isRat = rats.includes(m.id);
      if (!isRat && standbyDraftedIds.has(String(m.id))) {
        await h.notify(client, m.id, 'heist_blown', { job: job.name, standbySpared: true });
        continue;
      }
      const pay = isRat && String(m.id) !== String(row.leader_character) && share > 0 ? share : 0;
      const [nextHeist, keepSolo] = stampCrewClock(m);
      if (m.id === ch.id) {
        ch.heist_at = nextHeist; ch.crew_heist_at = doneAt; ch.solo_heist_at = keepSolo; ch.jail_until = jailTo;
        if (pay) ch.cash = Number(ch.cash) + pay;
        await setMember(ch.id, 'crew_heist_at=$2, solo_heist_at=$3', [doneAt, keepSolo]);
      } else {
        await setMember(m.id, 'cash=$2, jail_until=$3, heist_at=$4, crew_heist_at=$5, solo_heist_at=$6',
          [Number(m.cash) + pay, jailTo, nextHeist, doneAt, keepSolo]);
        await h.notify(client, m.id, 'heist_blown', { job: job.name });
      }
      if (pay) await h.ledger(client, { characterId: m.id, currency: 'cash', amount: pay, reason: 'heist:crew:rat' });
    }
    await h.rngLog(client, ch.id, `heist:${job.id}`, 0, 'blown — somebody talked');
    bus.emit('streets', { type: 'heist_blown', job: job.name });
    return { ok: true, blown: true, job: job.id, name: job.name, message: 'The law was waiting. Somebody talked.' };
  }

  const roleOf = Object.fromEntries(members.map((m: DomainValue) => [m.character_id, m.role]));
  const realCrew = crewRows.filter((m: DomainValue) => !hiredIds.has(m.id));
  const hotLootByChar = new Map<string, DomainValue[]>();
  if (realCrew.length) {
    const placeholders = realCrew.map((_: DomainValue, i: number) => `$${i + 1}`).join(',');
    const hlRows = (await client.query(
      `SELECT character_id, id, item_id, equipped, COALESCE(upgrade_level, 0) AS upgrade_level, expires_at
         FROM character_hot_loot
        WHERE character_id IN (${placeholders}) AND equipped AND NOT consumed AND NOT COALESCE(listed, false)
          AND (expires_at IS NULL OR expires_at > now())`,
      realCrew.map((m: DomainValue) => m.id),
    )).rows;
    for (const r of hlRows) {
      const k = String(r.character_id);
      const list = hotLootByChar.get(k) || [];
      list.push(r);
      hotLootByChar.set(k, list);
    }
  }
  const avgRoleStat = realCrew.reduce((a: DomainValue, m: DomainValue) => {
    const statKey = HEIST_ROLES[roleOf[m.id]] || 'muscle';
    const hlFx = aggregateHotLootFx(hotLootByChar.get(String(m.id)) || []);
    return a + Number(m[statKey]) + Number((hlFx as DomainValue)[statKey] || 0);
  }, 0) / realCrew.length;
  const caseBonus = Math.min(HEIST_CASE_MAX, members.filter((m: DomainValue) => m.cased).length * HEIST_CASE_STEP);
  const humanCrewBonus = Math.min(0.12, Math.max(0, realCrew.length - 1) * 0.04);
  let lockToolBonus = 0;
  let lockToolHolder: DomainValue = null;
  for (const m of realCrew) {
    if (await hasActivePrecisionLockTool(client, m.account_id, m.id)) {
      lockToolBonus = 0.08;
      lockToolHolder = m;
      break;
    }
  }
  if (lockToolBonus > 0 && lockToolHolder) {
    const wornAcct = await wearItemDurability(client, { scope: 'account', id: String(lockToolHolder.account_id) }, 'item:precision_lock_tool', 25);
    if (!wornAcct.worn) {
      await wearItemDurability(client, { scope: 'character', id: String(lockToolHolder.id) }, 'item:precision_lock_tool', 25);
    }
  }
  let crewPactSynergy = false;
  if (realCrew.length >= 2) {
    const uniqAccts = [...new Set(realCrew.map((m: DomainValue) => m.account_id).filter(Boolean))];
    if (uniqAccts.length >= 2) {
      const paddedAccts = Array.from({ length: 5 }, (_, i) => uniqAccts[i] || uniqAccts[0]);
      const crewRowsMatch = (await client.query(
        'SELECT crew_id, COUNT(*) n FROM crew_members WHERE account_id IN ($1, $2, $3, $4, $5) GROUP BY crew_id',
        paddedAccts,
      )).rows;
      crewPactSynergy = crewRowsMatch.some((r: DomainValue) => Number(r.n) >= 2);
    }
  }
  const crewPactBonus = crewPactSynergy ? 0.04 : 0;
  const leaderMember = crewRows.find((m: DomainValue) => m.id === row.leader_character) || ch;
  const leaderAcct = leaderMember?.account_id || ch.account_id;
  const maxCrewObjectives = Number((await client.query(
    'SELECT COALESCE(MAX(cr.objectives_total), 0) m FROM crew_members cm JOIN crews cr ON cr.id = cm.crew_id WHERE cm.account_id = $1',
    [leaderAcct],
  )).rows[0]?.m || 0);
  const crewRankBonus = Number(crewRankOf(maxCrewObjectives)?.heistBonus || 0);
  let vouchBonus = 0;
  const mateAccts = [...new Set(realCrew.map((m: DomainValue) => m.account_id).filter((a: DomainValue) => a && a !== leaderAcct))];
  for (const mateAcct of mateAccts) {
    const vPair = (await client.query(
      `SELECT COUNT(*) n FROM vouches
        WHERE (voucher_account = $1 AND target_account = $2)
           OR (voucher_account = $2 AND target_account = $1)`,
      [leaderAcct, mateAcct],
    )).rows[0];
    if (Number(vPair?.n || 0) >= 2) {
      vouchBonus = 0.04;
      break;
    }
  }
  let homePrepBonus = 0;
  let homePrepMapTable = false;
  const nowTs = new Date();
  for (const m of realCrew) {
    const prep = await activeHomePrepBuffOf(client, String(m.id), String(m.account_id || ''), nowTs);
    if (prep.active && prep.heistOddsBonus > homePrepBonus) {
      homePrepBonus = prep.heistOddsBonus;
      homePrepMapTable = prep.furnishings.includes('map_table');
    }
  }
  let deedBonus = 0;
  await client.query('SAVEPOINT heist_deed_bonus');
  try {
    const deedLvlRow = (await client.query(
      `SELECT COALESCE(MAX(du.level), 0) AS lvl
         FROM street_deeds sd
         JOIN deed_upgrades du ON du.deed_name = sd.name
        WHERE sd.account_id = $1`,
      [leaderAcct],
    )).rows[0];
    const deedLvl = Math.max(0, Math.min(5, Number(deedLvlRow?.lvl || 0)));
    deedBonus = deedLvl * 0.02;
    await client.query('RELEASE SAVEPOINT heist_deed_bonus');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT heist_deed_bonus').catch(() => {});
    await client.query('RELEASE SAVEPOINT heist_deed_bonus').catch(() => {});
    /* pre-schema fallback */
  }
  let espionageBonus = 0;
  await client.query('SAVEPOINT heist_esp_bonus');
  try {
    const crewIds = realCrew.map((m: DomainValue) => String(m.id)).filter(Boolean);
    if (crewIds.length) {
      const espRows = (await client.query(
        `SELECT MAX(xp) AS xp FROM masteries WHERE track_id='espionage' AND character_id = ANY($1::text[])`,
        [crewIds],
      )).rows[0];
      if (masteryLvlOf(Number(espRows?.xp || 0)) >= 20) espionageBonus = 0.05;
    }
    await client.query('RELEASE SAVEPOINT heist_esp_bonus');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT heist_esp_bonus').catch(() => {});
    await client.query('RELEASE SAVEPOINT heist_esp_bonus').catch(() => {});
    /* defensive */
  }
  const scoresSkillBonus = hasMasteryUnlock(h.owned, 'scores', 40) ? 0.05 : hasMasteryUnlock(h.owned, 'scores', 20) ? 0.03 : 0;
  const ghostTriadBonus = hasTriadSynergy(
    { muscle: effectiveStat(ch, 'muscle', h.owned), cunning: effectiveStat(ch, 'cunning', h.owned), speed: effectiveStat(ch, 'speed', h.owned) },
    h.owned,
    'ghost_operator',
  ) ? 0.04 : 0;
  const hasBribeDossier = Number(h.owned?.items?.kit_bribe_dossier || 0) > 0;
  let bribeDossierBonus = 0;
  if (hasBribeDossier) {
    const nextQty = Math.max(0, Number(h.owned.items.kit_bribe_dossier || 0) - 1);
    h.owned.items.kit_bribe_dossier = nextQty;
    if (nextQty <= 0) {
      await client.query('DELETE FROM character_items WHERE character_id=$1 AND item_id=$2', [ch.id, 'kit_bribe_dossier']);
    } else {
      await client.query('UPDATE character_items SET qty=$3 WHERE character_id=$1 AND item_id=$2', [ch.id, 'kit_bribe_dossier', nextQty]);
    }
    bribeDossierBonus = 0.10;
  }
  const totalSynergyBonus = crewPactBonus + crewRankBonus + vouchBonus + homePrepBonus + humanCrewBonus + deedBonus + espionageBonus + scoresSkillBonus + ghostTriadBonus + bribeDossierBonus;
  const p = process.env.HEIST_P != null ? Number(process.env.HEIST_P)
    : Math.min(0.95, Math.max(0.15, job.base + (avgRoleStat * 3 - 30) / 1000 + caseBonus + lockToolBonus + totalSynergyBonus));
  const breakdown = {
    chancePct: Math.round(p * 1000) / 10,
    avgRoleStat: Math.round(avgRoleStat),
    caseBonusPct: Math.round(caseBonus * 100),
    lockToolPct: Math.round(lockToolBonus * 100),
    ...(bribeDossierBonus > 0 ? { bribeDossierPct: Math.round(bribeDossierBonus * 100), bribeDossierUsed: true } : {}),
    deedBonusPct: Math.round(deedBonus * 100),
    homePrepPct: Math.round(homePrepBonus * 1000) / 10,
    homePrepMapTable,
    espionageDossierPct: Math.round(espionageBonus * 100),
    crewSynergyPct: Math.round(((crewPactSynergy ? 0.04 : 0) + crewRankBonus + vouchBonus + homePrepBonus + humanCrewBonus + scoresSkillBonus + ghostTriadBonus) * 100),
  };
  const roll = Math.random();
  await h.rngLog(client, ch.id, `heist:${job.id}`, roll, `${roll < p ? 'score' : 'bust'} (P ${p.toFixed(3)}, crew ${crewRows.length}${caseBonus ? `, cased +${caseBonus.toFixed(2)}` : ''})`);
  if (biz) await client.query('UPDATE businesses SET inside_at=now() WHERE id=$1', [biz.id]);

  if (roll < p) {
    let pot: DomainValue;
    if (biz) {
      const markRow = insideOwner || (await client.query('SELECT is_npc, respect FROM characters WHERE id=$1', [biz.character_id])).rows[0];
      const ownerFronts = (await client.query('SELECT * FROM businesses WHERE character_id=$1', [biz.character_id])).rows;
      const ownerLvl = levelOf(Number(markRow?.respect || 0));
      const grossPending = npcPendingScale(!!markRow?.is_npc, accrued(biz, ownerLvl));
      const unpaidUpkeep = npcPendingScale(!!markRow?.is_npc, upkeepOwed(biz, rowPadCount(biz, ownerFronts), Date.now(), ownerLvl));
      const pending = Math.max(0, grossPending - unpaidUpkeep);
      pot = Math.floor(pending * job.rateBps / 10000);
      if (grossPending > 0 && pot > 0) {
        const stolenFrac = Math.min(1, pot / grossPending);
        const elapsed = Math.min(Date.now() - new Date(biz.last_collect_at).getTime(), CONSTANTS.BUSINESS_CAP_MS);
        await client.query('UPDATE businesses SET last_collect_at=$2 WHERE id=$1',
          [biz.id, new Date(Date.now() - Math.floor(Math.max(0, elapsed) * (1 - stolenFrac)))]);
      }
      await h.notify(client, biz.character_id, 'inside_job', { kind: biz.kind, kindName: businessOf(biz.kind)?.name || biz.kind, pot });
    } else {
      const avgLvl = realCrew.reduce((a: DomainValue, m: DomainValue) => a + levelOf(Number(m.respect)), 0) / realCrew.length; // hired hands don't set the pot's caliber (roll-neutral)
      pot = Math.floor(rand(job.takePerLvl[0], job.takePerLvl[1]) * avgLvl);
    }
    const effCrew = realCrew.length + hiredIds.size * 0.50;
    const unit = pot / (HEIST_LEADER_WEIGHT + Math.max(0, effCrew - 1));
    const shares: DomainRow = {};
    for (const m of crewRows) shares[m.id] = Math.floor(unit * (m.id === row.leader_character ? HEIST_LEADER_WEIGHT : 1));
    const reason = biz ? 'heist:inside' : 'heist:crew';
    const rep = biz && pot === 0 ? 0 : job.rep;
    const hot = row.fenced && !biz;
    const steelPerHead = !biz ? (job.lvl >= 80 ? 3 : job.lvl >= 56 ? 2 : job.lvl >= 40 ? 1 : 0) : 0;
    let crewLootAward: DomainValue = null;
    for (const m of crewRows) {
      if (hiredIds.has(m.id)) continue;
      const [nextHeist, keepSolo] = stampCrewClock(m);
      if (hot) {
        await client.query('UPDATE characters SET heist_loot = heist_loot + $2 WHERE id=$1', [m.id, shares[m.id]]);
        if (m.id === ch.id) {
          gainRespect(h, ch, rep); ch.heist_at = nextHeist; ch.crew_heist_at = doneAt; ch.solo_heist_at = keepSolo;
          await setMember(ch.id, 'crew_heist_at=$2, solo_heist_at=$3', [doneAt, keepSolo]);
        } else {
          const nextRep = Number(m.respect) + rep;
          await setMember(m.id, 'respect=$2, heist_at=$3, crew_heist_at=$4, solo_heist_at=$5',
            [nextRep, nextHeist, doneAt, keepSolo]);
          await recordDeedBenefitEligibility(client, { ...m, alive: true, respect: nextRep });
          await h.notify(client, m.id, 'heist_score', { job: job.name, hot: shares[m.id] });
        }
      } else {
        if (m.id === ch.id) {
          ch.cash = Number(ch.cash) + shares[m.id]; gainRespect(h, ch, rep);
          ch.heist_at = nextHeist; ch.crew_heist_at = doneAt; ch.solo_heist_at = keepSolo;
          await setMember(ch.id, 'crew_heist_at=$2, solo_heist_at=$3', [doneAt, keepSolo]);
        } else {
          const nextRep = Number(m.respect) + rep;
          await setMember(m.id, 'cash=$2, respect=$3, heist_at=$4, crew_heist_at=$5, solo_heist_at=$6',
            [Number(m.cash) + shares[m.id], nextRep, nextHeist, doneAt, keepSolo]);
          await recordDeedBenefitEligibility(client, { ...m, alive: true, respect: nextRep });
          await h.notify(client, m.id, 'heist_score', { job: job.name, share: shares[m.id] });
        }
        await h.ledger(client, { characterId: m.id, currency: 'cash', amount: shares[m.id], reason });
      }
      if (steelPerHead > 0) {
        if (m.id === ch.id) {
          ch.shipment = Number(ch.shipment || 0) + steelPerHead;
        } else {
          await client.query('UPDATE characters SET shipment = COALESCE(shipment, 0) + $2 WHERE id=$1', [m.id, steelPerHead]);
        }
      }
      await ensureWeeklyBulletinSnapshot(client, m.account_id, 'heists_pulled');
      await client.query('UPDATE account_persistent SET heists_pulled = heists_pulled + 1 WHERE account_id=$1', [m.account_id]);
      await bumpMastery(client, m.id === ch.id ? h : null, m, 'scores', 'heist');
      await client.query('SAVEPOINT hl_award');
      try {
        const hlAward = await awardCrewHeistLoot(client, m);
        const mAcct = (await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [m.account_id])).rows[0];
        const actDrop = await rollActivityHotLoot(client, m.id === ch.id ? h : null, m, {
          source: 'crew_heist',
          dropChance: job.lvl >= 68 ? 1.0 : job.lvl >= 40 ? 0.75 : 0.35,
          pityDelta: job.lvl >= 40 ? 2 : 1,
          minTier: job.lvl >= 56 ? 'epic' : job.lvl >= 40 ? 'rare' : null,
          isHuman: !mAcct?.agent_flag,
        });
        const mergedAward = { ...hlAward, drop: actDrop.drop, pity: actDrop.pity };
        if (m.id === ch.id) {
          crewLootAward = mergedAward;
        } else if (hlAward.burner || actDrop.drop) {
          await h.notify(client, m.id, 'heist_crew_burner', {
            job: job.name,
            burner: (actDrop.drop || hlAward.burner)?.name,
            pityGain: hlAward.pityGain,
          });
        }
        await client.query('RELEASE SAVEPOINT hl_award');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT hl_award').catch(() => {});
        await client.query('RELEASE SAVEPOINT hl_award').catch(() => {});
        /* crew heist hot loot bonus is non-blocking */
      }
    }
    let stakeRebate = 0;
    if (crewPactSynergy && job.stake > 0) {
      stakeRebate = Math.floor(job.stake * 0.25);
      if (stakeRebate > 0) {
        if (row.leader_character === ch.id) {
          ch.cash = Number(ch.cash) + stakeRebate;
        } else {
          await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [row.leader_character, stakeRebate]);
        }
        await h.ledger(client, { characterId: row.leader_character, currency: 'cash', amount: stakeRebate, reason: 'heist:crew:stake' });
      }
    }
    let familyWarOpsBonus = 0;
    if (!biz && job.lvl >= 40 && realCrew.length >= 2) {
      await client.query('SAVEPOINT heist_war_ops');
      try {
        const realIds = realCrew.map((m: DomainValue) => String(m.id));
        const inReal = realIds.map((_: string, i: number) => `$${i + 1}`).join(',');
        const gmRows = (await client.query(
          `SELECT gang_id, COUNT(*) AS n FROM gang_members WHERE character_id IN (${inReal}) GROUP BY gang_id`,
          realIds,
        )).rows as Array<{ gang_id: string; n: string | number }>;
        for (const gr of gmRows) {
          if (Number(gr.n || 0) < 2) continue;
          const gRow = (await client.query('SELECT id, war_with, war_until FROM gangs WHERE id=$1', [gr.gang_id])).rows[0];
          if (gRow && warActive(gRow) && gRow.war_with) {
            await recordInfrastructureWarPoints(client, String(gRow.id), String(gRow.war_with), 3);
            familyWarOpsBonus += 3;
          }
        }
        await client.query('RELEASE SAVEPOINT heist_war_ops');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT heist_war_ops').catch(() => {});
        await client.query('RELEASE SAVEPOINT heist_war_ops').catch(() => {});
        /* non-blocking */
      }
    }
    await h.track(client, ch.account_id, 'heist_score', { job: job.id, pot, crew: crewRows.length, hot, deputyTrigger });
    bus.emit('streets', { type: 'heist_score', job: job.name, pot, crew: crewRows.length });
    return { ok: true, score: true, job: job.id, name: job.name, pot, share: hot ? 0 : shares[ch.id], hot: hot ? shares[ch.id] : 0, rep, breakdown,
      ...(steelPerHead > 0 ? { steelBonus: steelPerHead, material: SHIPMENT.MATERIAL } : {}),
      ...(familyWarOpsBonus > 0 ? { familyWarOpsBonus } : {}),
      ...(deputyTrigger ? { deputyTriggered: true } : {}),
      ...(crewPactSynergy ? { crewPactSynergy: true, stakeRebate } : {}),
      ...(crewLootAward ? { hotLootBonus: crewLootAward } : {}) };
  }

  const baseBustJailMs = Date.now() + job.jailS * 1000;
  for (const m of crewRows) {
    const existingJailMs = m.jail_until ? new Date(m.jail_until).getTime() : 0;
    const jailTo = new Date(Math.max(baseBustJailMs, existingJailMs));
    if (hiredIds.has(m.id)) {
      await setMember(m.id, 'jail_until=$2', [jailTo]);
      continue;
    }
    const [nextHeist, keepSolo] = stampCrewClock(m);
    if (m.id === ch.id) {
      ch.jail_until = jailTo; ch.heist_at = nextHeist; ch.crew_heist_at = doneAt; ch.solo_heist_at = keepSolo;
      await setMember(ch.id, 'crew_heist_at=$2, solo_heist_at=$3', [doneAt, keepSolo]);
    } else {
      await setMember(m.id, 'jail_until=$2, heist_at=$3, crew_heist_at=$4, solo_heist_at=$5',
        [jailTo, nextHeist, doneAt, keepSolo]);
      await h.notify(client, m.id, 'heist_bust', { job: job.name, jailS: job.jailS });
    }
  }
  if (biz) await h.notify(client, biz.character_id, 'inside_job_failed', { kind: biz.kind, kindName: businessOf(biz.kind)?.name || biz.kind });
  bus.emit('streets', { type: 'heist_bust', job: job.name, crew: crewRows.length });
  return { ok: true, score: false, job: job.id, name: job.name, jailSeconds: job.jailS, breakdown };
}

export async function heistBoard(pool: DomainValue, characterId: DomainValue) {
  const openRows = (await pool.query(
    `SELECT ch.id, ch.job, ch.created_at, ch.target_business, ch.open_to_agents, ch.async_window, c.name AS leader,
            b.character_id AS target_character
       FROM crew_heists ch JOIN characters c ON c.id = ch.leader_character
       LEFT JOIN businesses b ON b.id = ch.target_business
      WHERE ch.status='planning' ORDER BY ch.created_at DESC LIMIT 30`)).rows;
  const memberRows = (await pool.query(
    `SELECT m.heist_id, m.role FROM crew_heist_members m
       JOIN crew_heists ch2 ON ch2.id = m.heist_id AND ch2.status='planning'`)).rows;
  const rolesOf: DomainRow = {};
  for (const r of memberRows) (rolesOf[r.heist_id] = rolesOf[r.heist_id] || []).push(r.role);
  const mineRows = (await pool.query(
    `SELECT ch.id, ch.job, ch.leader_character, ch.created_at, ch.async_window FROM crew_heists ch
       JOIN crew_heist_members m ON m.heist_id = ch.id
      WHERE m.character_id=$1 AND ch.status='planning'
      ORDER BY ch.created_at DESC`, [characterId])).rows;
  const mine = mineRows.find((r: DomainValue) => !stale(r)) || mineRows[0] || null;
  let my: DomainValue = null;
  if (mine) {
    const crew = (await pool.query(
      `SELECT c.id AS character_id, c.name, c.alive, c.jail_until, c.hosp_until, c.safe_until, c.witpro_until,
              c.heist_at, c.crew_heist_at, c.solo_heist_at,
              EXISTS (SELECT 1 FROM bleed_outs bo WHERE bo.victim_id = c.id AND bo.status = 'bleeding') AS bleeding,
              m.role, m.cased, m.hired, COALESCE(m.family_backup, false) AS family_backup, m.committed_until
         FROM crew_heist_members m JOIN characters c ON c.id = m.character_id WHERE m.heist_id=$1`, [mine.id])).rows;
    const j = heistJobOf(mine.job);
    const row = (await pool.query('SELECT fenced, open_to_agents FROM crew_heists WHERE id=$1', [mine.id])).rows[0];
    const autoRow = (await pool.query('SELECT auto_go, ready_since FROM heist_automation WHERE heist_id=$1', [mine.id])).rows[0];
    const isLeader = mine.leader_character === characterId;
    const hiredNow = crew.filter((c: DomainValue) => c.hired && !c.family_backup).length;
    const familyBackupNow = crew.filter((c: DomainValue) => c.hired && c.family_backup).length;
    const standinFee = Math.max(HEIST_STANDIN.MIN_FEE, Math.round(j.stake * HEIST_STANDIN.STAKE_MULT));
    const familyBackupFee = Math.max(HEIST_STANDIN.MIN_FEE, Math.round(j.stake * HEIST_STANDIN.STAKE_MULT * 0.90));
    const crewReady = !stale(mine) && crew.length === j.crew && crew.every((c: DomainValue) => heistMemberReadiness(c).ready);
    const myMember = crew.find((c: DomainValue) => c.character_id === characterId);
    const myCommitted = Boolean(myMember?.committed_until && new Date(myMember.committed_until).getTime() > Date.now());
    const readyElapsedMs = autoRow?.ready_since ? Math.max(0, Date.now() - new Date(autoRow.ready_since).getTime()) : 0;
    const deputyReadySeconds = autoRow?.ready_since
      ? Math.max(0, Math.ceil((DEPUTY_TRIGGER_WAIT_MS - readyElapsedMs) / 1000))
      : Math.ceil(DEPUTY_TRIGGER_WAIT_MS / 1000);
    const lobbyAgeMs = Math.max(0, Date.now() - new Date(mine.created_at).getTime());
    const mercUnlockSeconds = Math.max(0, Math.ceil((HEIST_MERC_WAIT_MS - lobbyAgeMs) / 1000));
    const maxStandinsNow = mercUnlockSeconds === 0 ? Math.max(HEIST_FILL_MAX, j.crew - 1) : HEIST_FILL_MAX;
    const nextStandinFee = hiredNow >= HEIST_FILL_MAX ? Math.round(standinFee * 1.5) : standinFee;
    my = { id: mine.id, job: mine.job, name: j.name, leader: isLeader, fenced: !!row?.fenced,
      openToAgents: !!row?.open_to_agents, autoGoWhenReady: Boolean(autoRow?.auto_go), asyncWindow: !!mine.async_window,
      readySince: autoRow?.ready_since ? new Date(autoRow.ready_since).toISOString() : null,
      deputyTriggerReady: !isLeader && crewReady && myCommitted && deputyReadySeconds === 0,
      deputyReadySeconds,
      standinFee: nextStandinFee, standinReady: isLeader && crew.length < j.crew && hiredNow < maxStandinsNow,
      mercUnlockSeconds, mercReady: isLeader && crew.length < j.crew && hiredNow >= HEIST_FILL_MAX && mercUnlockSeconds === 0,
      familyBackupFee, familyBackupReady: isLeader && j.crew >= 4 && crew.length < j.crew && familyBackupNow < 1,
      crew: crew.map((c: DomainValue) => ({ characterId: c.character_id, name: c.name, role: c.role, cased: !!c.cased, hired: !!c.hired, familyBackup: Boolean(c.hired && c.family_backup), standbyDrafted: Boolean(!c.hired && c.family_backup), ...heistMemberReadiness(c) })), crewNeeded: j.crew - crew.length,
      expired: stale(mine),
      crewReady,
      canHire: isLeader && crew.length < j.crew && hiredNow < HEIST_FILL_MAX, fillFee: HEIST_FILL_FEE, fillMax: HEIST_FILL_MAX,
      rolesOpen: j.roles.filter((x: DomainValue) => !crew.map((c: DomainValue) => c.role).includes(x)) };
  }
  const meRow = (await pool.query(
    `SELECT c.heist_loot, c.respect, c.muscle, c.cunning, c.speed, c.jail_until, c.hosp_until, c.safe_until, c.witpro_until, c.heist_at, c.crew_heist_at, c.solo_heist_at,
            COALESCE(c.heist_standby, false) AS heist_standby,
            gm.gang_id,
            ap.heists_pulled, ap.agent_flag
       FROM characters c
       JOIN account_persistent ap ON ap.account_id=c.account_id
       LEFT JOIN gang_members gm ON gm.character_id=c.id
      WHERE c.id=$1`, [characterId])).rows[0] || {};
  let familyStandbyCount = 0;
  if (meRow.gang_id) {
    familyStandbyCount = Number((await pool.query(
      `SELECT COUNT(*)::int AS n
         FROM gang_members gm
         JOIN characters c ON c.id = gm.character_id AND c.alive
         JOIN accounts a ON a.id = c.account_id AND a.status <> 'banned'
        WHERE gm.gang_id = $1 AND c.id <> $2 AND COALESCE(c.heist_standby, false) = true
          AND NOT COALESCE(c.is_npc, false)
          AND (c.jail_until IS NULL OR c.jail_until < now())
          AND (c.hosp_until IS NULL OR c.hosp_until < now())
          AND (c.safe_until IS NULL OR c.safe_until < now())
          AND (c.witpro_until IS NULL OR c.witpro_until < now())
          AND c.id NOT IN (
            SELECT m2.character_id FROM crew_heist_members m2
              JOIN crew_heists ch2 ON ch2.id = m2.heist_id
             WHERE ch2.status = 'planning'
          )`,
      [meRow.gang_id, characterId],
    )).rows[0]?.n || 0);
  }
  if (my) {
    my.familyStandbyCount = familyStandbyCount;
    my.familyStandbyReady = Boolean(my.leader && my.crewNeeded > 0 && familyStandbyCount > 0);
  }
  const pulled = Number(meRow.heists_pulled || 0);
  const actorOpen = !mine && !jailed(meRow) && !hospitalized(meRow) && !safeHoused(meRow) && !witproActive(meRow) && !cooling(meRow);
  const actorLevel = levelOf(Number(meRow.respect || 0));
  const open = openRows.filter((r: DomainValue) => !stale(r))
    .map((r: DomainValue) => {
      const j = heistJobOf(r.job);
      const taken = rolesOf[r.id] || [];
      const rolesOpen = j.roles.filter((x: DomainValue) => !taken.includes(x));
      return { id: r.id, job: r.job, name: j.name, leader: r.leader,
        openToAgents: !!r.open_to_agents, asyncWindow: !!r.async_window,
        crew: taken.length, crewNeeded: j.crew - taken.length, rolesOpen, lvl: j.lvl, stake: j.stake,
        recommendedRole: recommendHeistRole(rolesOpen, HEIST_ROLES, meRow),
        canJoin: actorOpen && actorLevel >= j.lvl && (!j.minPulled || pulled >= j.minPulled)
          && taken.length < j.crew && rolesOpen.length > 0
          && (!r.target_business || r.target_character !== characterId)
          && (!meRow.agent_flag || (!!r.open_to_agents && !r.target_business && !j.rateBps)) };
    });
  return { jobs: HEIST_JOBS.map((j: DomainValue) => ({ id: j.id, name: j.name, crew: j.crew, lvl: j.lvl, stake: j.stake,
    base: j.base, takePerLvl: j.takePerLvl || null, rateBps: j.rateBps || null, roles: j.roles, jailS: j.jailS, minPulled: j.minPulled || 0,
    locked: !!(j.minPulled && pulled < j.minPulled) })),
    roleStats: HEIST_ROLES, open, mine: my,
    you: { hotLoot: Math.floor(Number(meRow.heist_loot || 0)), pulled, rank: heistRankOf(pulled).name, standby: Boolean(meRow.heist_standby), familyStandbyCount },
    caseEnergy: HEIST_CASE_ENERGY, ranks: HEIST_RANKS };
}

export async function heistExactAvailability(pool: DomainValue, ch: CharacterRecord, { agent = false, pulled = 0 }: DomainValue = {}) {
  const none = { canJoin: false, policyJoinOnly: false };
  if (jailed(ch) || hospitalized(ch) || safeHoused(ch) || witproActive(ch) || cooling(ch)) return none;
  const rows = (await pool.query(
    `SELECT ch.job, ch.created_at, ch.async_window, ch.open_to_agents, ch.target_business, COUNT(m.character_id) AS crew
       FROM crew_heists ch
       LEFT JOIN crew_heist_members m ON m.heist_id=ch.id
       LEFT JOIN businesses b ON b.id=ch.target_business
      WHERE ch.status='planning' AND ch.created_at >= $2
        AND ch.id NOT IN (SELECT mine.heist_id FROM crew_heist_members mine WHERE mine.character_id=$1)
        AND (b.character_id IS NULL OR b.character_id <> $1)
      GROUP BY ch.id, ch.job, ch.created_at, ch.async_window, ch.open_to_agents, ch.target_business`,
    [ch.id, new Date(Date.now() - Math.max(HEIST_PLAN_TTL_MS, HEIST_ASYNC_TTL_MS))])).rows;
  const level = levelOf(Number(ch.respect || 0));
  const eligible = rows.filter((row: DomainValue) => {
    if (stale(row)) return false;
    const job = heistJobOf(row.job);
    return job && level >= job.lvl && (!job.minPulled || Number(pulled) >= job.minPulled)
      && Number(row.crew) < job.crew;
  });
  const agentBlocked = (row: DomainValue) => Boolean(heistJobOf(row.job).rateBps || row.target_business || !row.open_to_agents);
  const canJoin = eligible.some((row: DomainValue) => !agent || !agentBlocked(row));
  const policyJoinOnly = agent && !canJoin && eligible.some((row: DomainValue) => agentBlocked(row));
  return { canJoin, policyJoinOnly };
}

export function heistAvailability(ch: CharacterRecord, board: DomainValue = {}, { agent = false, exact = null }: DomainValue = {}) {
  if (board.mine) return { ready: true, blocker: null, canLeave: true, canPlan: false, canJoin: false };
  if (jailed(ch) || hospitalized(ch) || safeHoused(ch) || witproActive(ch) || cooling(ch))
    return { ready: false, blocker: 'status', canLeave: false, canPlan: false, canJoin: false };
  const lvl = levelOf(Number(ch.respect));
  const jobs = board.jobs || [];
  const eligible = (job: DomainValue) => job && lvl >= Number(job.lvl || 0)
    && !(Number(job.minPulled || 0) > Number(board.you?.pulled || 0)) && !job.locked;
  const canPlan = jobs.some((job: DomainValue) => eligible(job) && !job.rateBps && Number(ch.cash || 0) >= Number(job.stake || 0));
  const byId = new Map(jobs.map((job: DomainValue) => [job.id, job]));
  const openEligible = (board.open || []).filter((plan: DomainValue) => eligible(byId.get(plan.job) || plan)
    && Number(plan.crewNeeded || 0) > 0 && (plan.rolesOpen || []).length > 0);
  const joinable = openEligible.filter((plan: DomainValue) => plan.canJoin !== false);
  const planAgentBlocked = (plan: DomainValue) => Boolean((byId.get(plan.job) || plan).rateBps || plan.openToAgents === false);
  const canJoin = exact && Object.hasOwn(exact, 'canJoin') ? !!exact.canJoin
    : joinable.some((plan: DomainValue) => !agent || !planAgentBlocked(plan));
  const policyBlocked = agent && !canPlan && (exact && Object.hasOwn(exact, 'policyJoinOnly')
    ? !!exact.policyJoinOnly : openEligible.some((plan: DomainValue) => planAgentBlocked(plan)));
  const ready = canPlan || canJoin;
  return { ready, blocker: ready ? null : policyBlocked ? 'policy' : 'resource', canLeave: false, canPlan, canJoin };
}

export async function heistLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT c.name, ap.heists_pulled FROM account_persistent ap
       JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE NOT ap.agent_flag AND NOT c.is_npc AND ap.heists_pulled > 0
      ORDER BY ap.heists_pulled DESC, c.name LIMIT 20`)).rows;
  return { crews: rows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: r.name, pulled: Number(r.heists_pulled),
    rank: heistRankOf(r.heists_pulled).name })) };
}

export async function sweepStaleHeists(pool: DbPool) {
  const client = await pool.connect();
  let swept = 0;
  try {
    const staleRows = (await client.query(
      `SELECT id, job, leader_character, created_at, async_window FROM crew_heists
        WHERE status='planning' AND created_at < now() - $1::interval`,
      [`${Math.floor(Math.min(HEIST_PLAN_TTL_MS, HEIST_ASYNC_TTL_MS) / 1000)} seconds`])).rows
      .filter((s: DomainValue) => stale(s));
    for (const s of staleRows) {
      await client.query('BEGIN');
      try {
        const leader = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive FOR UPDATE', [s.leader_character])).rows[0];
        const again = (await client.query("SELECT 1 FROM crew_heists WHERE id=$1 AND status='planning' FOR UPDATE", [s.id])).rows[0];
        if (!again) { await client.query('COMMIT'); continue; }
        const job = heistJobOf(s.job);
        if (leader && job) {
          const standinPaid = Number((await client.query(
            "SELECT COALESCE(SUM(-amount),0) s FROM transactions WHERE character_id=$1 AND currency='cash' AND reason='heist:standin' AND counterparty=$2",
            [s.leader_character, s.id],
          )).rows[0]?.s || 0);
          const refunded = job.stake + standinPaid;
          await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [s.leader_character, refunded]);
          await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
            [uid(), s.leader_character, 'cash', job.stake, 'heist:crew:stake']);
          if (standinPaid > 0) {
            await client.query('INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,$3,$4,$5,$6)',
              [uid(), s.leader_character, 'cash', standinPaid, 'heist:standin', s.id]);
          }
          await client.query(
            'INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
            [uid(), s.leader_character, 'heist_expired', JSON.stringify({ id: s.id, job: job.id, name: job.name, refunded })],
          );
        } // a dead leader's stake stays sunk — no corpse refunds
        await client.query("UPDATE crew_heists SET status='abandoned' WHERE id=$1", [s.id]);
        await client.query('DELETE FROM crew_heist_members WHERE heist_id=$1', [s.id]);
        await client.query('DELETE FROM heist_automation WHERE heist_id=$1', [s.id]);
        await client.query('COMMIT');
        swept++;
      } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepStaleHeists] plan', s.id, e?.message || e); } // per-row isolation (AUDIT-full-system-v2 I-LOW): a poison plan no longer aborts the rest of the tick
    }
    return { swept };
  } finally { client.release(); }
}
