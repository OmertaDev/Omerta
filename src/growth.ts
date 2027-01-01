import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// M4 — growth systems: paths, the Daily Score, missions, daily contracts, and
import { GameError, cleanText, assignedSoldier, soldierResult, bumpMastery, masteryFx, gainRespect, activeBoostOf, activateCharacterBoost, referralPrechainMode } from './game.ts';
import { soldierFxOf, SOLDIERS, PATH_SWITCH_CD_MS, referralXpBonus, CAPO, capoPerksOf, effectiveCapoRecruits, usd , coolLeft, coolWait } from './rules.ts';
import {
  PATHS, MISSIONS, ONBOARD_TASKS, CAREER, CONSTANTS, M4, M8, SOCIAL_TASKS, SOCIAL_BOOSTS, PATH_STARTER_KIT,
  FIRST_SESSION_GRACE, SOCIAL_GAME_URL, SOCIAL_X_HANDLE, MARKET, GUNS, socialShareUrl, SOCIAL_LINKS,
  levelOf, dayOf, dailyJobsOf, dailyJobsFor, resolveDailyBoard, dailyGuidanceFor, dailyBlockedFor, effStat, activeGearOf, gunObjOf, assetEnergyCap, energyCapOf, ladderFx, recruitRankOf, PACING, nonHouseAgentSqlFilter,
  hash01, hitmanRankOf, honorTierOf, jailed, hospitalized, safeHoused, witproActive, IDENTITY } from './rules.ts';
import { verifySocial, verifyPostUp, verifyLegacyPostUp, verifyGrowthTweet, normalizeSocialPostProof,
  normalizeLegacySocialPostProof, requireLinkedXIdentity,
  socialProviders, socialTaskAvailable, throttleXCheck } from './verify.ts';
import { spendOmr } from './vanity.ts';
import { accountDailyClaimRows, accountDailyClaims, resolvedBoundedClaimIds, takeAccountDailyClaim, takeAccountDailyClaims,
  takeBoundedAccountDailyClaim } from './accountdaily.ts';
import { normalizeLegacyPaidSocialPostProof } from './socialproof.ts';
import { missionPuzzle, taskPuzzleContext } from './task-puzzle-jobs.ts';
import { consumeTaskPuzzle } from './task-puzzles.ts';
import { deterministicRefCode, resolveReferralCode } from './syndicate.ts';

// ── PATHS (§5.1): first pick free at level ≥5 (+ starter kit & Path Debut overdrive); switching burns PATH_SWITCH_OMR ──
export async function choosePath(ch: CharacterRecord, pathId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No declaring or changing your path from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before choosing your path.");
  if (safeHoused(ch)) throw new GameError('safe', "No changing careers while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No changing careers under witness protection.');
  const pt = PATHS.find((x: DomainValue) => x.id === pathId);
  if (!pt) throw new GameError('bad_path', `Pick a real career: ${PATHS.map((x: DomainValue) => x.name).join(', ')}.`);
  if (ch.path === pathId) throw new GameError('same', "That's already your trade.");
  if (levelOf(Number(ch.respect)) < 5) throw new GameError('level', 'Pick a career at level 5.');
  const pathCool = ch.path ? coolLeft(new Date(ch.path_at).getTime() + PATH_SWITCH_CD_MS) : 0;
  if (pathCool)
    throw new GameError('cooldown', `You can change your Path again in ${coolWait(pathCool)}.`, { cooldownSeconds: pathCool });
  const firstPick = !ch.path;
  if (firstPick) {
    if (CONSTANTS.PATH_FIRST_COST > 0) {
      if (Number(ch.cash) < CONSTANTS.PATH_FIRST_COST) throw new GameError('cash', `Declaring a path costs ${usd(CONSTANTS.PATH_FIRST_COST)}.`);
      ch.cash = Number(ch.cash) - CONSTANTS.PATH_FIRST_COST;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -CONSTANTS.PATH_FIRST_COST, reason: `path:${pathId}` });
    }
  } else {
    if (Number(h.acct.omr) < CONSTANTS.PATH_SWITCH_OMR) throw new GameError('omr', `Changing careers costs ${CONSTANTS.PATH_SWITCH_OMR} $OMR.`);
    h.acct.omr = Number(h.acct.omr) - CONSTANTS.PATH_SWITCH_OMR;
    await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: -CONSTANTS.PATH_SWITCH_OMR, reason: `path:${pathId}` });
  }
  ch.path = pathId;
  await client.query('UPDATE characters SET path_at=now() WHERE id=$1', [ch.id]);
  let starterGear: DomainValue = null;
  let boostRes: DomainValue = null;
  if (firstPick) {
    const kitId = PATH_STARTER_KIT[pathId];
    if (kitId && await takeAccountDailyClaim(client, h.accountId, 0, 'path-starter', 'kit')) {
      const ins = await client.query(
        'INSERT INTO account_gear (account_id, gear_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [h.accountId, kitId],
      );
      if (ins.rowCount > 0) {
        const gearObj = MARKET.find((m: DomainValue) => m.id === kitId);
        if (!h.owned.gear.includes(kitId)) h.owned.gear.push(kitId);
        h.owned.equippedGear = activeGearOf(h.owned.gear, ch.gear_loadout, 3);
        starterGear = gearObj ? { id: gearObj.id, name: gearObj.name, stat: gearObj.stat, boost: gearObj.boost } : { id: kitId, name: kitId };
      }
    }
    if (!h.acct?.agent_flag) {
      boostRes = await activateCharacterBoost(client, ch, 'path_debut', h);
    }
  }
  return {
    ok: true,
    path: pathId,
    name: pt.name,
    firstPick,
    ...(starterGear ? { starterGear } : {}),
    ...(boostRes ? { boost: boostRes.boost, nerveGained: boostRes.nerveGained, ...(boostRes.bonusItem ? { bonusItem: boostRes.bonusItem } : {}) } : {}),
  };
}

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

export async function respec(ch: CharacterRecord, alloc: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (jailed(ch)) throw new GameError('jailed', 'No redistributing your stats from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before redistributing your stats.");
  if (safeHoused(ch)) throw new GameError('safe', "No redistributing stats while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No redistributing stats under witness protection.');
  const want: DomainRow = {};
  for (const s of ['muscle', 'cunning', 'speed']) {
    want[s] = parseStrictInt(alloc?.[s], 'alloc', `Each stat must be a whole number of at least ${M8.RESPEC_STAT_MIN} points.`);
    if (want[s] < M8.RESPEC_STAT_MIN)
      throw new GameError('alloc', `Each stat needs at least ${M8.RESPEC_STAT_MIN} points.`);
  }
  const total = Number(ch.muscle) + Number(ch.cunning) + Number(ch.speed);
  if (want.muscle + want.cunning + want.speed !== total)
    throw new GameError('alloc', `Redistribute exactly what you trained: ${total} points.`);
  if (want.muscle === Number(ch.muscle) && want.cunning === Number(ch.cunning) && want.speed === Number(ch.speed))
    throw new GameError('same', "That's already you.");
  const reshapeCool = coolLeft(new Date(ch.respec_at).getTime() + M8.RESPEC_CD_MS);
  if (reshapeCool)
    throw new GameError('cooldown', `You can redistribute your stats once a day. Try again in ${coolWait(reshapeCool)}.`, { cooldownSeconds: reshapeCool });
  const rawCurrency = opts?.currency ?? alloc?.currency;
  if (rawCurrency !== undefined && rawCurrency !== null && rawCurrency !== 'cash' && rawCurrency !== 'omr') {
    throw new GameError('bad_currency', "Currency must be 'cash' or 'omr'.");
  }
  const useCash = rawCurrency === 'cash';
  const cooldownSeconds = Math.round(M8.RESPEC_CD_MS / 1000);
  if (useCash) {
    const cashCost = 25000 + levelOf(Number(ch.respect)) * 1500;
    if (Number(ch.cash) < cashCost)
      throw new GameError('cash', `Redistributing stats in cash costs ${usd(cashCost)}.`);
    ch.cash = Number(ch.cash) - cashCost;
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [cashCost]);
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cashCost, reason: 'respec:cash' });
    ch.respec_at = new Date();
    ch.muscle = want.muscle; ch.cunning = want.cunning; ch.speed = want.speed;
    await h.track(client, ch.account_id, 'respec', want);
    return { ok: true, op: 'stat_respec_cash', stats: want, cashCost, cooldownSeconds };
  }
  await spendOmr(client, h, M8.RESPEC_OMR, 'respec');
  ch.respec_at = new Date();
  ch.muscle = want.muscle; ch.cunning = want.cunning; ch.speed = want.speed;
  await h.track(client, ch.account_id, 'respec', want);
  return { ok: true, stats: want, omr: M8.RESPEC_OMR, cooldownSeconds };
}

// ── THE DAILY SCORE (§5.1): 8h cooldown, level-scaled faucet ──
export async function heist(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', "The Score doesn't wait for jailbirds.");
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "No pulling the Daily Score from a safehouse — a shield, not a bunker.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (Number(ch.health) < 20) throw new GameError('health', 'Not in your condition. See the Doc.');
  const scoreCool = !ch.heist_at ? 0 : ch.solo_heist_at ? coolLeft(ch.solo_heist_at) : ch.crew_heist_at ? 0 : coolLeft(ch.heist_at);
  if (scoreCool)
    throw new GameError('cooldown', `The next job lines up in ${coolWait(scoreCool)}.`, { cooldownSeconds: scoreCool });
  const lvl = levelOf(Number(ch.respect));
  let take = 1200 * lvl + Math.floor(Math.random() * (400 * lvl + 1));
  const rep = 8 * lvl;
  const second = await assignedSoldier(client, ch.id);
  let soldierCut = 0;
  if (second) { soldierCut = Math.floor(take * SOLDIERS.CUT_BPS / 10000); take -= soldierCut; }
  ch.cash = Number(ch.cash) + take;
  gainRespect(h, ch, rep);
  const cdMs = Math.round(M4.HEIST_CD_MS
    * masteryFx(h, 'scores') // TRADES perk — pacing (the safecracker axis, unpaid)
    * (second?.trait === 'safecracker' ? Math.max(0, 1 - soldierFxOf(second)) : 1));
  const nextAt = new Date(Date.now() + cdMs);
  const keepCrewAt = ch.heist_at && ch.crew_heist_at && new Date(ch.crew_heist_at).getTime() > Date.now()
    ? new Date(ch.crew_heist_at) : null;
  ch.solo_heist_at = nextAt;
  ch.crew_heist_at = keepCrewAt;
  ch.heist_at = keepCrewAt && keepCrewAt.getTime() > nextAt.getTime() ? keepCrewAt : nextAt;
  await client.query('UPDATE characters SET solo_heist_at=$2, crew_heist_at=$3 WHERE id=$1', [ch.id, nextAt, keepCrewAt]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: take, reason: 'heist' });
  await h.bumpDaily(client, ch.id, 'heist');
  await bumpMastery(client, h, ch, 'scores', 'score');
  const soldier = second ? await soldierResult(client, h, ch, second, { success: true }) : null;
  return { ok: true, take, rep, soldier: soldier ? { ...soldier, cut: soldierCut } : null,
    nextScoreSeconds: Math.ceil(cdMs / 1000) };
}

export function missionReadiness(ch: CharacterRecord, mission: DomainValue, owned: DomainValue = {}, opts: DomainValue = {}) {
  const equippedGear = Array.isArray(owned.equippedGear) ? owned.equippedGear : activeGearOf(owned.gear || [], ch.gear_loadout, 3);
  const eff = (s: DomainValue) => effStat(ch[s], s, owned.assets || [], equippedGear);
  const gunFp = gunObjOf(ch.gun)?.fp || 0;
  const have = (k: DomainValue) =>
    k === 'lvl' ? levelOf(Number(ch.respect))
    : k === 'fp' ? gunFp
    : k === 'trade' ? Number(ch.trade_rep || 0)
    : eff(k);
  const missing = Object.entries(mission.req)
    .map(([k, v]: DomainValue) => ({ k, need: v, got: have(k) }))
    .filter((s: DomainValue) => s.got < s.need);
  const lvl = levelOf(Number(ch.respect));
  const isInitiation = !opts.isAgent && FIRST_SESSION_GRACE.INITIATION_MISSION_IDS.includes(mission.id);
  const stepCdMs = lvl <= 10 ? 5 * 60 * 1000
    : lvl <= 18 ? 20 * 60 * 1000
    : lvl <= 25 ? 45 * 60 * 1000
    : PACING.MISSION_CD_MS;
  const cooldownMs = process.env.MISSION_CD_MS !== undefined
    ? Number(process.env.MISSION_CD_MS)
    : (isInitiation ? FIRST_SESSION_GRACE.MISSION_CD_MS : stepCdMs);
  const cooldownSeconds = cooldownMs > 0 ? coolLeft(ch.mission_at) : 0;
  return { available: missing.length === 0 && !cooldownSeconds, missing, cooldownSeconds, cooldownMs };
}

// ── MISSIONS (§5.1): validate reqs (eff stats, fp, trade), pay once ──
export async function doMission(ch: CharacterRecord, missionId: DomainValue, client: PoolClientLike, h: ActionContext, puzzle?: DomainValue) {
  const m = MISSIONS.find((x: DomainValue) => x.id === missionId);
  if (!m) throw new GameError('bad_mission', 'No such job on the books.');
  if (jailed(ch)) throw new GameError('jailed', 'No running family jobs from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', "No running family jobs from a safehouse — a shield, not a bunker.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const done = (await client.query('SELECT 1 FROM missions_done WHERE character_id=$1 AND mission_id=$2', [ch.id, missionId])).rows.length;
  if (done) throw new GameError('done', 'That chapter is closed.');
  const { missing: short, cooldownMs: missionCd, cooldownSeconds: missionCool } = missionReadiness(ch, m, h.owned, { isAgent: !!h.acct?.agent_flag });
  const label: DomainValue = { lvl: 'level', fp: 'a gun with', trade: 'trade reputation' };
  if (short.length) {
    const parts = short.map(({ k, need, got }: DomainValue) =>
      k === 'fp' ? `a gun with ${need} firepower (you're carrying ${got})`
      : k === 'trade' ? `${need.toLocaleString('en-US')} trade reputation (you have ${got.toLocaleString('en-US')})`
      : `${label[k] || k} ${need} (you're at ${got})`);
    const say = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
    throw new GameError('reqs', `This job requires ${say}.`,
      { need: Object.fromEntries(short.map(({ k, need }: DomainValue) => [k, need])), have: Object.fromEntries(short.map(({ k, got }: DomainValue) => [k, got])) });
  }
  if (missionCool)
    throw new GameError('cooldown', `The family gives you one job at a time. Next one in ${coolWait(missionCool)}.`, { cooldownSeconds: missionCool });
  const puzzleFeedback = missionPuzzle(missionId)
    ? await consumeTaskPuzzle(ch, await taskPuzzleContext(ch, { scope: 'mission', targetId: missionId }, client), puzzle, client) : null;
  await client.query('INSERT INTO missions_done (character_id, mission_id) VALUES ($1,$2)', [ch.id, missionId]);
  if (h.owned?.missionsDone instanceof Set) h.owned.missionsDone.add(missionId);
  else if (Array.isArray(h.owned?.missionsDone) && !h.owned.missionsDone.includes(missionId)) h.owned.missionsDone.push(missionId);
  const missionAt = new Date(Date.now() + missionCd);
  await client.query('UPDATE characters SET mission_at=$2 WHERE id=$1', [ch.id, missionAt]);
  ch.mission_at = missionAt;
  const missionRep = Math.round((m.reward.respect || 0) * PACING.MISSION_RESPECT_MULT);
  ch.cash = Number(ch.cash) + (m.reward.cash || 0);
  gainRespect(h, ch, missionRep);
  if (m.title) ch.title = m.title;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: m.reward.cash || 0, reason: `mission:${missionId}` });
  let omrPaid = 0, creditPaid = 0;
  if (m.reward.omr || m.reward.mintCredit) {
    const claimed = (await client.query('SELECT 1 FROM mission_omr_claimed WHERE account_id=$1 AND mission_id=$2', [h.accountId, missionId])).rows.length;
    if (!claimed) {
      await client.query('INSERT INTO mission_omr_claimed (account_id, mission_id) VALUES ($1,$2)', [h.accountId, missionId]);
      if (m.reward.omr) {
        omrPaid = m.reward.omr;
        h.acct.omr = Number(h.acct.omr) + omrPaid;
        await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: omrPaid, reason: `mission:${missionId}` }); // enumerated legal faucet (§2)
      }
      if (m.reward.mintCredit && !h.acct.minted) {
        creditPaid = m.reward.mintCredit;
        h.acct.mint_credits = Number(h.acct.mint_credits || 0) + creditPaid;
      }
    }
  }
  let starterGun: DomainValue = null;
  if (missionId === 'm1' && !h.owned.guns.includes('lastresort')) {
    const gIns = await client.query(
      "INSERT INTO character_guns (character_id, gun_id) VALUES ($1, 'lastresort') ON CONFLICT DO NOTHING",
      [ch.id],
    );
    if (gIns.rowCount > 0) {
      h.owned.guns.push('lastresort');
      if (!ch.gun) ch.gun = 'lastresort';
      const gObj = GUNS.find((g: DomainValue) => g.id === 'lastresort');
      starterGun = gObj
        ? { id: gObj.id, name: gObj.name, fp: gObj.fp, equipped: ch.gun === 'lastresort' }
        : { id: 'lastresort', name: "Rusty .25 'Last Resort'", fp: 3, equipped: ch.gun === 'lastresort' };
    }
  }
  return { ok: true, mission: { id: m.id, name: m.name },
    ...(puzzleFeedback ? { puzzle: puzzleFeedback } : {}),
    ...(starterGun ? { starterGun } : {}),
    reward: { ...m.reward, respect: missionRep, omr: omrPaid, mintCredit: creditPaid }, title: m.title || null,
    nextMissionSeconds: missionCd > 0 ? Math.ceil(missionCd / 1000) : 0 };
}

// ── DAILY CONTRACTS (§7.4 + B1): tiered per-player draw (easy/medium/stretch), frozen on first write ──
async function dailyContextFor(pool: DomainValue, characterId: DomainValue, ch?: CharacterRecord, h?: ActionContext) {
  let lvl = 1, hasLab = false, accountId: DomainValue = null, gangId: DomainValue = null;
  if (ch) {
    lvl = levelOf(Number(ch.respect || 0));
    hasLab = Boolean(ch.lab);
    accountId = ch.account_id || h?.accountId || null;
  } else {
    const cRow = (await pool.query('SELECT respect, lab, account_id FROM characters WHERE id=$1', [characterId])).rows[0];
    if (cRow) {
      lvl = levelOf(Number(cRow.respect || 0));
      hasLab = Boolean(cRow.lab);
      accountId = cRow.account_id;
    }
  }
  if (h?.owned && 'gangId' in h.owned) {
    gangId = h.owned.gangId || null;
  } else {
    gangId = (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [characterId])).rows[0]?.gang_id || null;
  }
  return { lvl, hasLab, accountId, gangId };
}

export async function getDaily(
  pool: DomainValue,
  characterId: DomainValue,
  day = dayOf(),
  opts?: { ch?: CharacterRecord; h?: ActionContext },
) {
  const row = (await pool.query('SELECT * FROM daily_progress WHERE character_id=$1 AND day=$2', [characterId, day])).rows[0];
  const ctx = await dailyContextFor(pool, characterId, opts?.ch, opts?.h);
  const jobs = resolveDailyBoard(row?.board, day, ctx);
  const counters = row ? JSON.parse(row.counters) : {};
  const localClaimed = row ? JSON.parse(row.claimed) : [];
  let accountRows: DomainValue[] = [];
  const rerolled = new Set<string>();
  if (ctx.accountId) {
    const claimRows = (await pool.query(
      "SELECT scope, claim_id, slot FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope IN ('daily','daily_reroll_job') ORDER BY slot, claim_id",
      [ctx.accountId, day],
    )).rows;
    accountRows = claimRows.filter((r: DomainValue) => r.scope === 'daily');
    for (const r of claimRows) {
      if (r.scope === 'daily_reroll_job') rerolled.add(String(r.claim_id));
    }
  }
  const claimed = resolvedBoundedClaimIds(jobs.map((job: DomainValue) => job.id), localClaimed, accountRows);
  return { day, jobs: jobs.map((j: DomainValue) => ({ id: j.id, name: j.name, kind: j.k, goal: j.n, tier: j.tier || 'medium',
    progress: rerolled.has(`${characterId}:${j.id}`) ? j.n : Math.min(counters[j.k] || 0, j.n),
    claimed: claimed.has(j.id),
    ...dailyGuidanceFor(j), blocked: dailyBlockedFor(j, { gangId: ctx.gangId }) })) };
}

export async function claimDaily(ch: CharacterRecord, jobId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const day = dayOf();
  const row = (await client.query('SELECT * FROM daily_progress WHERE character_id=$1 AND day=$2 FOR UPDATE', [ch.id, day])).rows[0];
  const ctx = await dailyContextFor(client, ch.id, ch, h);
  const board = resolveDailyBoard(row?.board, day, ctx);
  const job = board.find((j: DomainValue) => j.id === jobId);
  if (!job) throw new GameError('bad_job', "That contract isn't on today's board.");
  const counters = row ? JSON.parse(row.counters) : {};
  const localClaimed = row ? JSON.parse(row.claimed) : [];
  const boardIds = board.map((daily: DomainValue) => daily.id);
  for (const paidId of localClaimed)
    await takeBoundedAccountDailyClaim(client, h.accountId, day, 'daily', paidId, boardIds.length);
  const accountRows = await accountDailyClaimRows(client, h.accountId, day, 'daily');
  const rerolled = await accountDailyClaims(client, h.accountId, day, 'daily_reroll_job');
  let claimed = resolvedBoundedClaimIds(boardIds, localClaimed, accountRows);
  if (claimed.has(jobId)) throw new GameError('claimed', 'Already paid out.');
  const satisfied = rerolled.has(`${ch.id}:${job.id}`) || (counters[job.k] || 0) >= job.n;
  if (!satisfied) throw new GameError('unfinished', "Contract's not finished yet.");
  if (!await takeBoundedAccountDailyClaim(client, h.accountId, day, 'daily', jobId, board.length))
    throw new GameError('claimed', 'Already paid out.');
  const rowsAfter = await accountDailyClaimRows(client, h.accountId, day, 'daily');
  claimed = resolvedBoundedClaimIds(boardIds, localClaimed, rowsAfter);
  const all = rowsAfter.length >= board.length
    && await takeAccountDailyClaim(client, h.accountId, day, 'daily-envelope', 'all');
  const lvl = levelOf(Number(ch.respect));
  const payout = 200 * lvl + (all ? 500 * lvl : 0);
  const rep = 5 * lvl + (all ? 15 * lvl : 0);
  ch.cash = Number(ch.cash) + payout;
  gainRespect(h, ch, rep);
  let omrBonus = 0;
  if (all) { // full envelope: energy refill + a little extra if the event fund covers it
    const cap = energyCapOf(lvl, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h.acct, 'energy'));
    ch.energy = Math.max(Number(ch.energy || 0), cap);
    const fund = (await client.query('SELECT * FROM street_tax WHERE id=1 FOR UPDATE')).rows[0];
    if (Number(fund.fund) >= M4.DAILY_ALL_OMR) {
      omrBonus = M4.DAILY_ALL_OMR;
      await client.query('UPDATE street_tax SET fund = fund - $1 WHERE id=1', [omrBonus]);
      h.acct.omr = Number(h.acct.omr) + omrBonus;
      await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: omrBonus, reason: 'daily:all' });
    }
  }
  const storedClaims = [...new Set([...localClaimed, jobId])];
  const boardJson = row?.board || JSON.stringify(boardIds);
  if (row) await client.query('UPDATE daily_progress SET claimed=$3, board=COALESCE(board, $4) WHERE character_id=$1 AND day=$2', [ch.id, day, JSON.stringify(storedClaims), boardJson]);
  else await client.query('INSERT INTO daily_progress (character_id, day, counters, claimed, board) VALUES ($1,$2,$3,$4,$5)', [ch.id, day, '{}', JSON.stringify(storedClaims), boardJson]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: payout, reason: `daily:${jobId}` });
  const unclaimed = board.filter((j: DomainValue) => !claimed.has(j.id));
  const outOfReach = unclaimed.some((j: DomainValue) => !!dailyBlockedFor(j, { gangId: ctx.gangId }));
  return { ok: true, payout, rep, all, omrBonus,
    ...(all ? { energyRefilled: true } : {}),
    ...(all || outOfReach ? {} : { remaining: unclaimed.length, allBonus: { cash: 500 * lvl, rep: 15 * lvl, omr: M4.DAILY_ALL_OMR } }),
    ...(outOfReach && !all ? { envelopeOutOfReach: true } : {}) };
}

const HIGH_FRICTION_DAILY_KINDS = new Set(['cook', 'deal', 'jump', 'tribute']);

export async function rerollDaily(ch: CharacterRecord, jobId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No street legwork from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before substituting a contract.");
  if (safeHoused(ch)) throw new GameError('safe', "No street legwork while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No street legwork under witness protection.');
  const lvl = levelOf(Number(ch.respect));
  if (lvl > 12) throw new GameError('level', 'Rookie daily contract substitution is only available up to level 12.');
  const day = dayOf();
  const row = (await client.query('SELECT * FROM daily_progress WHERE character_id=$1 AND day=$2 FOR UPDATE', [ch.id, day])).rows[0];
  const ctx = await dailyContextFor(client, ch.id, ch, h);
  const board = resolveDailyBoard(row?.board, day, ctx);
  const job = board.find((j: DomainValue) => j.id === jobId);
  if (!job) throw new GameError('bad_job', "That contract isn't on today's board.");
  const jobKind = String(job.k || '');
  const jobKey = String(job.id || '');
  if (!HIGH_FRICTION_DAILY_KINDS.has(jobKind) && !/^(cook|deal|jump|tribute)/.test(jobKey))
    throw new GameError('not_swappable', 'Only high-friction contracts (cook, deal, jump, or tribute) can be substituted.');
  const counters = row ? JSON.parse(row.counters) : {};
  const localClaimed = row ? JSON.parse(row.claimed) : [];
  const accountRows = await accountDailyClaimRows(client, ch.account_id, day, 'daily');
  const rerolled = await accountDailyClaims(client, ch.account_id, day, 'daily_reroll_job');
  const claimed = resolvedBoundedClaimIds(board.map((j: DomainValue) => j.id), localClaimed, accountRows);
  if (claimed.has(job.id)) throw new GameError('claimed', 'Already paid out.');
  const goal = Number(job.n);
  if (rerolled.has(`${ch.id}:${job.id}`) || Number(counters[jobKind] || 0) >= goal)
    throw new GameError('already_done', 'That contract is already satisfied — collect it.');
  if (Number(ch.energy) < 5) throw new GameError('energy', 'Substitute street legwork takes 5 energy.');
  if (!await takeAccountDailyClaim(client, ch.account_id, day, 'daily_reroll', 'swap'))
    throw new GameError('daily_cap', 'You can only substitute one daily contract per day.');
  await takeAccountDailyClaim(client, ch.account_id, day, 'daily_reroll_job', `${ch.id}:${job.id}`);
  ch.energy = Number(ch.energy) - 5;
  const boardJson = row?.board || JSON.stringify(board.map((j: DomainValue) => j.id));
  if (row) {
    await client.query('UPDATE daily_progress SET board=COALESCE(board, $3) WHERE character_id=$1 AND day=$2', [ch.id, day, boardJson]);
  } else {
    await client.query('INSERT INTO daily_progress (character_id, day, counters, claimed, board) VALUES ($1,$2,$3,$4,$5)', [ch.id, day, '{}', '[]', boardJson]);
  }
  return { ok: true, op: 'daily_reroll', jobId: job.id, kind: jobKind, goal, progress: goal, energySpent: 5 };
}

// ── FIRST WEEK — GRASSROOTS (§5.1, §4). Server-checked; social tasks verify
const CHECKS: DomainValue = {
  ob_crime: (ch: CharacterRecord) => Number(ch.lc_crime) >= 1,
  ob_boost: (ch: CharacterRecord) => !!ch.gta_at,
  ob_bank: (ch: CharacterRecord) => Number(ch.bank) > 0,
  ob_path: (ch: CharacterRecord) => !!ch.path,
  ob_family: (ch: CharacterRecord, h: ActionContext) => !!h.owned.gangId,
  ob_wallet: (ch: CharacterRecord, h: ActionContext) => !!h.acct.wallet_address,
};

export async function funnelStats(pool: DbPool) {
  const l5 = PACING.LEVEL_DIVISOR * 4 * 4;
  const l10 = PACING.LEVEL_DIVISOR * 9 * 9;
  const l15 = PACING.LEVEL_DIVISOR * 14 * 14;
  const l20 = PACING.LEVEL_DIVISOR * 19 * 19;
  const l30 = PACING.LEVEL_DIVISOR * 29 * 29;
  const [
    charRow,
    gangMemberRow,
    apRow,
    refRow,
    lateClaimsRow,
    fwRows,
    shRows,
    shSharersRow,
    careerRows,
    careerCashRow,
    scRows,
    hotLootTelemetryRows,
    crimeApproachRows,
  ] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE alive) AS alive,
              COUNT(*) FILTER (WHERE NOT alive) AS dead,
              COUNT(*) FILTER (WHERE alive AND respect < $1) AS lvl_1_4,
              COUNT(*) FILTER (WHERE alive AND respect >= $1 AND respect < $2) AS lvl_5_9,
              COUNT(*) FILTER (WHERE alive AND respect >= $2 AND respect < $3) AS lvl_10_14,
              COUNT(*) FILTER (WHERE alive AND respect >= $3 AND respect < $4) AS lvl_15_19,
              COUNT(*) FILTER (WHERE alive AND respect >= $2 AND respect < $4) AS lvl_10_19,
              COUNT(*) FILTER (WHERE alive AND respect >= $4 AND respect < $5) AS lvl_20_29,
              COUNT(*) FILTER (WHERE alive AND respect >= $5) AS lvl_30_plus,
              COUNT(*) FILTER (WHERE alive AND respect >= $4) AS lvl_20_plus,
              COUNT(*) FILTER (WHERE alive AND lc_crime > 0) AS pulled_a_job,
              COUNT(*) FILTER (WHERE alive AND path IS NOT NULL) AS declared_path
         FROM characters
        WHERE NOT is_npc`,
      [l5, l10, l15, l20, l30],
    ),
    pool.query('SELECT COUNT(DISTINCT character_id) AS n FROM gang_members'),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE NOT npc_flag) AS accounts,
              COUNT(*) FILTER (WHERE wallet_address IS NOT NULL) AS linked_wallet,
              COUNT(*) FILTER (WHERE referred_by IS NOT NULL AND NOT npc_flag) AS referred,
              COUNT(*) FILTER (WHERE referral_same_ip_hold IS TRUE AND NOT npc_flag) AS held,
              COUNT(*) FILTER (WHERE ref_spark AND referral_same_ip_hold IS NOT TRUE AND NOT npc_flag) AS sparked,
              COUNT(*) FILTER (WHERE ref_paid AND referral_same_ip_hold IS NOT TRUE AND NOT npc_flag) AS qualified
         FROM account_persistent`,
    ),
    pool.query(
      `SELECT COUNT(*) AS total_recruits,
              COUNT(DISTINCT r.recruiter_account) FILTER (WHERE NOT recruiter.npc_flag) AS recruiters,
              COUNT(DISTINCT r.recruiter_account) FILTER (
                WHERE NOT recruiter.npc_flag
                  AND recruiter.referred_by IS NOT NULL
                  AND recruiter.referral_same_ip_hold IS NOT TRUE
              ) AS re_referred
         FROM referrals r
         JOIN account_persistent a ON a.account_id = r.recruit_account
         LEFT JOIN account_persistent recruiter ON recruiter.account_id = r.recruiter_account
        WHERE r.qualified_at IS NOT NULL
          AND a.referral_same_ip_hold IS NOT TRUE
          AND NOT a.npc_flag`,
    ),
    pool.query("SELECT COUNT(*) AS n FROM telemetry WHERE event='referral_claim_late'"),
    pool.query("SELECT props FROM telemetry WHERE event='first_week_step' ORDER BY at DESC LIMIT 50000"),
    pool.query("SELECT props FROM telemetry WHERE event='broadcast_share' ORDER BY at DESC LIMIT 50000"),
    pool.query("SELECT COUNT(DISTINCT account_id) AS n FROM telemetry WHERE event='broadcast_share'"),
    pool.query('SELECT account_id, task_id FROM career_claims'),
    pool.query("SELECT COALESCE(SUM(amount),0) AS n FROM transactions WHERE reason LIKE 'career:%'"),
    pool.query("SELECT account_id, props FROM telemetry WHERE event='screen_open' ORDER BY at DESC LIMIT 50000"),
    pool.query("SELECT event, props FROM telemetry WHERE event IN ('hot_loot_drop','hot_loot_equip','hot_loot_activate','road_milestone_claim') ORDER BY at DESC LIMIT 50000"),
    pool.query("SELECT props FROM telemetry WHERE event='crime_attempt' ORDER BY at DESC LIMIT 50000"),
  ]);

  const cr = charRow.rows[0] || {};
  const ar = apRow.rows[0] || {};
  const rr = refRow.rows[0] || {};
  const characters = {
    total: Number(cr.total || 0),
    alive: Number(cr.alive || 0),
    dead: Number(cr.dead || 0),
  };
  const levels = {
    lvl_1_4: Number(cr.lvl_1_4 || 0),
    lvl_5_9: Number(cr.lvl_5_9 || 0),
    lvl_10_14: Number(cr.lvl_10_14 || 0),
    lvl_15_19: Number(cr.lvl_15_19 || 0),
    lvl_10_19: Number(cr.lvl_10_19 || 0),
    lvl_20_29: Number(cr.lvl_20_29 || 0),
    lvl_30_plus: Number(cr.lvl_30_plus || 0),
    lvl_20_plus: Number(cr.lvl_20_plus || 0),
  };
  const progression = {
    pulled_a_job: Number(cr.pulled_a_job || 0),
    declared_path: Number(cr.declared_path || 0),
    in_a_family: Number(gangMemberRow.rows[0]?.n || 0),
    linked_wallet: Number(ar.linked_wallet || 0),
  };
  const parseTelemetryProps = (raw: DomainValue): DomainRow => {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    if (typeof raw !== 'string' || !raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const firstWeek: DomainRow = {};
  let capstone = 0;
  for (const t of ONBOARD_TASKS) firstWeek[t.id] = 0;
  for (const r of fwRows.rows) {
    const p = parseTelemetryProps(r.props);
    if (p.task && firstWeek[p.task] !== undefined) firstWeek[p.task]++;
    if (p.capstone) capstone++;
  }
  const accounts = Number(ar.accounts || 0);
  const referral: DomainValue = {
    accounts,
    referred: Number(ar.referred || 0),
    held: Number(ar.held || 0),
    sparked: Number(ar.sparked || 0),
    qualified: Number(ar.qualified || 0),
    recruiters: Number(rr.recruiters || 0),
    totalRecruits: Number(rr.total_recruits || 0),
    reReferred: Number(rr.re_referred || 0),
    lateClaims: Number(lateClaimsRow.rows[0]?.n || 0),
  };
  referral.kFactor = accounts ? Math.round((referral.totalRecruits / accounts) * 100) / 100 : 0;
  referral.sparkToQualified = referral.sparked ? Math.round((referral.qualified / referral.sparked) * 100) / 100 : 0;
  const broadcast: DomainValue = { shares: 0, byKind: Object.create(null) };
  for (const r of shRows.rows) {
    const p = parseTelemetryProps(r.props);
    broadcast.shares++;
    const k = p.kind || 'dossier';
    broadcast.byKind[k] = (broadcast.byKind[k] || 0) + 1;
  }
  broadcast.sharers = Number(shSharersRow.rows[0]?.n || 0);
  broadcast.referredPerShare = broadcast.shares ? Math.round((referral.referred / broadcast.shares) * 100) / 100 : 0;
  const career: DomainValue = { started: 0, reached: {}, completed: {}, tasks: {}, cashPaid: 0 };
  for (const t of CAREER.TIERS) { career.reached[t.id] = 0; career.completed[t.id] = 0; for (const k of t.tasks) career.tasks[k.id] = 0; }
  const byAccount = new Map<DomainValue, DomainValue>();
  for (const r of careerRows.rows) {
    if (career.tasks[r.task_id] !== undefined) career.tasks[r.task_id]++;
    if (!byAccount.has(r.account_id)) byAccount.set(r.account_id, new Set());
    byAccount.get(r.account_id).add(r.task_id);
  }
  career.started = byAccount.size;
  for (const claimed of byAccount.values()) {
    let prevDone: DomainValue = null;
    for (const t of CAREER.TIERS) {
      const done = t.tasks.filter((k: DomainValue) => claimed.has(k.id)).length;
      if (prevDone === null || prevDone >= CAREER.NEED) career.reached[t.id]++;   // the tier's gate opened
      if (done === t.tasks.length) career.completed[t.id]++;                      // and every task in it is claimed
      prevDone = done;
    }
  }
  career.cashPaid = Number(careerCashRow.rows[0]?.n || 0);
  const screens: DomainValue = { reporters: 0, opens: Object.create(null) };
  const byScreenAccount = new Map<DomainValue, DomainValue>();
  const sc = scRows.rows;
  for (const r of sc) {
    const p = parseTelemetryProps(r.props);
    if (!Array.isArray(p.screens)) continue;
    let set = byScreenAccount.get(r.account_id);
    if (!set) { set = new Set(); byScreenAccount.set(r.account_id, set); }
    for (const s of p.screens) set.add(s);
  }
  screens.reporters = byScreenAccount.size;
  for (const set of byScreenAccount.values()) for (const s of set) screens.opens[s] = (screens.opens[s] || 0) + 1;
  screens.reach = Object.create(null);
  for (const [s, n] of Object.entries(screens.opens as Record<string, number>)) {
    screens.reach[s] = screens.reporters ? Math.round((n / screens.reporters) * 100) : 0;
  }
  const hotLoot: DomainValue = {
    drops: 0,
    dropsByTier: { common: 0, uncommon: 0, rare: 0, epic: 0, immortal: 0 },
    equips: 0,
    burnerActivations: 0,
    crewBurnerActivations: 0,
    milestoneClaims: 0,
    approachSplit: { quiet: 0, standard: 0, loud: 0 },
  };
  for (const r of hotLootTelemetryRows.rows) {
    const p = parseTelemetryProps(r.props);
    if (r.event === 'hot_loot_drop') {
      hotLoot.drops++;
      if (p.tier && hotLoot.dropsByTier[p.tier] !== undefined) hotLoot.dropsByTier[p.tier]++;
    } else if (r.event === 'hot_loot_equip') {
      hotLoot.equips++;
    } else if (r.event === 'hot_loot_activate') {
      hotLoot.burnerActivations++;
      if (p.crew) hotLoot.crewBurnerActivations++;
    } else if (r.event === 'road_milestone_claim') {
      hotLoot.milestoneClaims++;
    }
  }
  for (const r of crimeApproachRows.rows) {
    const p = parseTelemetryProps(r.props);
    const ap = p.approach === 'quiet' || p.approach === 'loud' ? p.approach : 'standard';
    hotLoot.approachSplit[ap]++;
  }
  const div = Math.max(1, Number(PACING.LEVEL_DIVISOR || 10));
  const repFor = (lvl: number) => div * Math.max(0, lvl - 1) * Math.max(0, lvl - 1);
  const cohortFor = async (days: number | null) => {
    const sinceClause = days ? `AND a.created_at >= now() - interval '${days} days'` : '';
    const hRow = (await pool.query(
      `SELECT
         COUNT(DISTINCT a.id)::int AS human_accounts,
         COUNT(DISTINCT c.id)::int AS human_characters,
         ROUND(COALESCE(AVG(FLOOR(SQRT(GREATEST(0, COALESCE(c.respect, 0)) / $1::numeric)) + 1), 0), 2)::float AS avg_human_level,
         COUNT(DISTINCT CASE WHEN COALESCE(c.respect, 0) >= $2 THEN a.id END)::int AS level2_plus,
         COUNT(DISTINCT CASE WHEN COALESCE(c.respect, 0) >= $3 THEN a.id END)::int AS level3_plus,
         COUNT(DISTINCT CASE WHEN COALESCE(c.respect, 0) >= $4 THEN a.id END)::int AS level5_plus,
         COUNT(DISTINCT CASE WHEN COALESCE(c.respect, 0) >= $5 THEN a.id END)::int AS level10_plus,
         COUNT(DISTINCT CASE WHEN COALESCE(ap.checkins_lifetime, 0) >= 2 THEN a.id END)::int AS day2_returned,
         COUNT(DISTINCT CASE WHEN ap.wallet_address IS NOT NULL AND ap.wallet_address <> '' THEN a.id END)::int AS wallet_linked,
         COUNT(DISTINCT gm.character_id)::int AS joined_family
        FROM accounts a
        LEFT JOIN account_persistent ap ON ap.account_id = a.id
        LEFT JOIN characters c ON c.account_id = a.id AND NOT c.is_npc
        LEFT JOIN gang_members gm ON gm.character_id = c.id
       WHERE NOT COALESCE(ap.agent_flag, false)
         AND NOT COALESCE(ap.npc_flag, false)
         ${sinceClause}`,
      [div, repFor(2), repFor(3), repFor(5), repFor(10)],
    )).rows[0] || {};
    const caperRow = (await pool.query(
      `SELECT
         COUNT(DISTINCT r.account_id)::int AS caper_attempted,
         COUNT(DISTINCT CASE WHEN r.status = 'completed' AND r.score > 0 THEN r.account_id END)::int AS caper_cleared
        FROM daily_caper_runs r
        JOIN accounts a ON a.id = r.account_id
        LEFT JOIN account_persistent ap ON ap.account_id = a.id
       WHERE NOT COALESCE(ap.agent_flag, false)
         AND NOT COALESCE(ap.npc_flag, false)
         ${sinceClause}`,
    )).rows[0] || {};
    const extRow = (await pool.query(
      `SELECT
         COUNT(DISTINCT a.id)::int AS external_agents,
         ROUND(COALESCE(AVG(FLOOR(SQRT(GREATEST(0, COALESCE(c.respect, 0)) / $1::numeric)) + 1), 0), 2)::float AS external_avg_level
        FROM accounts a
        JOIN account_persistent ap ON ap.account_id = a.id AND COALESCE(ap.agent_flag, false) AND NOT COALESCE(ap.npc_flag, false)
        LEFT JOIN characters c ON c.account_id = a.id AND c.alive AND NOT c.is_npc
       WHERE ${nonHouseAgentSqlFilter('a')}
         ${sinceClause}`,
      [div],
    )).rows[0] || {};
    const humans = Number(hRow.human_accounts || 0);
    const pct = (n: number) => (humans > 0 ? Math.round((n / humans) * 1000) / 10 : 0);
    return {
      humanAccounts: humans,
      humanCharacters: Number(hRow.human_characters || 0),
      avgHumanLevel: Number(hRow.avg_human_level || 0),
      level2Plus: Number(hRow.level2_plus || 0),
      level3Plus: Number(hRow.level3_plus || 0),
      level5Plus: Number(hRow.level5_plus || 0),
      level10Plus: Number(hRow.level10_plus || 0),
      pctLevel2Plus: pct(Number(hRow.level2_plus || 0)),
      pctLevel5Plus: pct(Number(hRow.level5_plus || 0)),
      day2Returned: Number(hRow.day2_returned || 0),
      pctDay2Returned: pct(Number(hRow.day2_returned || 0)),
      caperAttempted: Number(caperRow.caper_attempted || 0),
      caperCleared: Number(caperRow.caper_cleared || 0),
      walletLinked: Number(hRow.wallet_linked || 0),
      joinedFamily: Number(hRow.joined_family || 0),
      externalAgents: Number(extRow.external_agents || 0),
      externalAvgLevel: Number(extRow.external_avg_level || 0),
    };
  };
  const [allTime, last30d, last7d] = await Promise.all([cohortFor(null), cohortFor(30), cohortFor(7)]);
  const cohorts = { allTime, last30d, last7d };
  const earlyFunnelFor = async (days: number) => {
    const cutoff = new Date(Date.now() - days * 86_400_000);
    const [acctQ, charQ, crimeQ, caperQ, claimedQ, pushQ] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS n
           FROM accounts a
           LEFT JOIN account_persistent ap ON ap.account_id = a.id
          WHERE a.created_at >= $1
            AND NOT COALESCE(ap.agent_flag, false)
            AND NOT COALESCE(ap.npc_flag, false)`,
        [cutoff],
      ),
      pool.query(
        `SELECT COUNT(DISTINCT c.account_id)::int AS n
           FROM characters c
           LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
          WHERE c.created_at >= $1
            AND NOT c.is_npc
            AND NOT COALESCE(ap.agent_flag, false)
            AND NOT COALESCE(ap.npc_flag, false)`,
        [cutoff],
      ),
      pool.query(
        `SELECT COUNT(DISTINCT t.account_id)::int AS n
           FROM telemetry t
           LEFT JOIN account_persistent ap ON ap.account_id = t.account_id
          WHERE t.event = 'crime_attempt'
            AND t.at >= $1
            AND NOT COALESCE(ap.agent_flag, false)
            AND NOT COALESCE(ap.npc_flag, false)`,
        [cutoff],
      ),
      pool.query(
        `SELECT COUNT(DISTINCT dr.account_id)::int AS n
           FROM daily_caper_runs dr
           LEFT JOIN account_persistent ap ON ap.account_id = dr.account_id
          WHERE dr.started_at >= $1
            AND NOT dr.is_agent
            AND NOT COALESCE(ap.agent_flag, false)
            AND NOT COALESCE(ap.npc_flag, false)`,
        [cutoff],
      ),
      pool.query(
        `SELECT COUNT(*)::int AS n
           FROM accounts a
           LEFT JOIN account_persistent ap ON ap.account_id = a.id
          WHERE a.created_at >= $1
            AND a.auth_provider <> 'guest'
            AND NOT COALESCE(ap.agent_flag, false)
            AND NOT COALESCE(ap.npc_flag, false)`,
        [cutoff],
      ),
      pool.query(
        `SELECT COUNT(DISTINCT s.account_id)::int AS n
           FROM (
             SELECT account_id FROM push_subscriptions WHERE created_at >= $1
             UNION
             SELECT account_id FROM alert_channels WHERE enabled AND created_at >= $1
           ) s
           LEFT JOIN account_persistent ap ON ap.account_id = s.account_id
          WHERE NOT COALESCE(ap.agent_flag, false)
            AND NOT COALESCE(ap.npc_flag, false)`,
        [cutoff],
      ),
    ]);
    const counts = {
      guestCreated: Number(acctQ.rows[0]?.n || 0),
      charCreated: Number(charQ.rows[0]?.n || 0),
      firstCrime: Number(crimeQ.rows[0]?.n || 0),
      caperStarted: Number(caperQ.rows[0]?.n || 0),
      guestClaimed: Number(claimedQ.rows[0]?.n || 0),
      pushEnabled: Number(pushQ.rows[0]?.n || 0),
    };
    const base = Math.max(counts.guestCreated, counts.charCreated);
    const rate = (n: number, denom: number) => (denom > 0 ? Math.round((n / denom) * 1000) / 10 : 0);
    return {
      ...counts,
      guestToCharPct: rate(counts.charCreated, counts.guestCreated),
      charToFirstCrimePct: rate(counts.firstCrime, counts.charCreated),
      charToCaperPct: rate(counts.caperStarted, counts.charCreated),
      guestToClaimedPct: rate(counts.guestClaimed, base),
      charToPushPct: rate(counts.pushEnabled, counts.charCreated),
    };
  };
  const [ef7d, ef30d] = await Promise.all([earlyFunnelFor(7), earlyFunnelFor(30)]);
  const earlyFunnel = { last7d: ef7d, last30d: ef30d };
  return { characters, levels, progression, firstWeek: { ...firstWeek, capstone }, referral, broadcast, career, screens, hotLoot, cohorts, earlyFunnel };
}

// ── THE RECRUITERS (§7.13 status boards — organic-growth hall of fame) ──
export async function recruiterLeaderboard(pool: DbPool, limit = 20) {
  const rows = (await pool.query(
    `SELECT a.recruits, a.agent_flag, c.name, g.name AS gang, g.tag
       FROM account_persistent a
       JOIN characters c ON c.account_id = a.account_id AND c.alive
       LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
      WHERE a.recruits > 0 AND NOT a.agent_flag AND NOT c.is_npc
      ORDER BY a.recruits DESC LIMIT $1`, [limit])).rows;
  return rows.map((r: DomainValue) => ({ name: r.name, gang: r.gang || null, tag: r.tag || null,
    recruits: Number(r.recruits), rank: recruitRankOf(Number(r.recruits)), agent: !!r.agent_flag }));
}

export async function recruitingFamilyLeaderboard(pool: DbPool, limit = 20) {
  const rows = (await pool.query(
    `SELECT gm.gang_id, g.name, g.tag, a.recruits
       FROM gang_members gm
       JOIN gangs g ON g.id = gm.gang_id
       JOIN characters c ON c.id = gm.character_id AND c.alive AND NOT c.is_npc
       JOIN account_persistent a ON a.account_id = c.account_id AND NOT a.agent_flag`)).rows;
  const byGang = new Map<DomainValue, DomainValue>();
  for (const r of rows) {
    const e = byGang.get(r.gang_id) || { name: r.name, tag: r.tag, members: 0, recruits: 0 };
    e.members += 1; e.recruits += Number(r.recruits || 0);
    byGang.set(r.gang_id, e);
  }
  return [...byGang.values()].filter((e: DomainValue) => e.recruits > 0)
    .sort((x: DomainValue, y: DomainValue) => y.recruits - x.recruits).slice(0, limit);
}

// ═══ MY PROFILE — the MySpace-style personal page: referral tracking + earnings + game identity.
const SPIN_TRACKS = [ // the "now spinning" record — seeded per (account, day); FICTIONAL tracks only (the Broadcast posture)
  'Gin & Regret — The Canal Street Quartet',
  'Last Train to Neon Mile — Dixie Holloway',
  'Blood on the Brickworks — Sal "Two Rings" Marino',
  'The Undertaker Waltz — The Cathedral Row Orchestra',
  'Docks at Dawn — Mona LaRue',
  'A Nickel for the Ferryman — The Foundry Boys',
  'Smoke Over the Speakeasy — Bella Bang-Bang & Her Band',
  'Cement Shoes Shuffle — The Omertà Trio',
  'Whiskey for the Witness — Fingers Malone',
  'Goodnight, Wise Guy — The Midnight Commission',
];
export async function setBio(ch: CharacterRecord, bio: DomainValue, client: PoolClientLike, ..._rest: DomainValue[]) {
  const clean = cleanText(String(bio == null ? '' : bio)).trim().slice(0, IDENTITY.BIO_MAX);
  await client.query('UPDATE characters SET bio=$2 WHERE id=$1', [ch.id, clean || null]);
  return { ok: true, bio: clean || null };
}

export async function myProfile(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const acct = h.acct;
  const now = Date.now();
  const up = (t: DomainValue) => !!(t && new Date(t).getTime() > now);
  const born = (await client.query('SELECT created_at FROM accounts WHERE id=$1', [h.accountId])).rows[0];
  const memberSince = born ? new Date(born.created_at).toISOString() : null;
  const lvl = levelOf(Number(ch.respect));

  const mood =
    up(ch.wanted_until) ? 'hunted' :
    up(ch.jail_until) ? 'doing time' :
    up(ch.hosp_until) ? 'on the mend' :
    up(ch.safe_until) ? 'laying low' :
    Number(ch.heat) >= 60 ? 'running hot' :
    Number(ch.cash) + Number(ch.bank) >= 1_000_000 ? 'flush' :
    lvl < 5 ? 'fresh off the bus' : 'scheming';
  const spinning = SPIN_TRACKS[Math.floor(hash01(`spin:${h.accountId}:${dayOf()}`) * SPIN_TRACKS.length) % SPIN_TRACKS.length];

  let sentBy: DomainValue = null;
  if (acct.referred_by) {
    const rc = (await client.query('SELECT name FROM characters WHERE account_id=$1 AND alive LIMIT 1', [acct.referred_by])).rows[0];
    const rd = rc ? null : (await client.query('SELECT dynasty_name FROM account_persistent WHERE account_id=$1', [acct.referred_by])).rows[0];
    sentBy = rc?.name || rd?.dynasty_name || 'a made man';
  }

  // ── the crew you brought in (§7.13) ──
  const refs = (await client.query(
    `SELECT r.recruit_account, r.qualified_at, a.referral_same_ip_hold, a.agent_flag, a.npc_flag
       FROM referrals r JOIN account_persistent a ON a.account_id=r.recruit_account
      WHERE r.recruiter_account=$1`, [h.accountId])).rows;
  const chRows = refs.length ? (await client.query(
    `SELECT c.id, c.account_id, c.name, c.respect, c.alive
       FROM characters c JOIN referrals r ON r.recruit_account = c.account_id
      WHERE r.recruiter_account = $1`, [h.accountId])).rows : [];
  const sparkRows = refs.length ? (await client.query(
    `SELECT a.account_id, a.ref_spark, a.referral_same_ip_hold, a.agent_flag, a.npc_flag
       FROM account_persistent a JOIN referrals r ON r.recruit_account = a.account_id
      WHERE r.recruiter_account = $1`, [h.accountId])).rows : [];
  const charToAcct = new Map<DomainValue, DomainValue>(); // any generation — the payment counterparty was whoever lived then
  const display = new Map<DomainValue, DomainValue>();    // recruit account → the face to show (prefer the living street)
  for (const c of chRows) {
    charToAcct.set(c.id, c.account_id);
    const cur = display.get(c.account_id);
    if (!cur || (c.alive && !cur.alive)) display.set(c.account_id, c);
  }
  const sparked = new Map(sparkRows.map((r: DomainValue) => [r.account_id,
    !!r.ref_spark && !r.agent_flag && !r.npc_flag && r.referral_same_ip_hold !== true]));
  const isQualifiedHumanRef = (r: DomainValue) =>
    Boolean(r.qualified_at) && !r.agent_flag && !r.npc_flag && r.referral_same_ip_hold !== true;

  // ── the take — LEDGER-EXACT recruiting income (see the attribution note above) ──
  const cashRows = (await client.query(
    `SELECT t.reason, t.amount, t.counterparty FROM transactions t
       JOIN characters c ON c.id = t.character_id
      WHERE c.account_id = $1 AND t.currency = 'cash' AND (t.reason LIKE 'referral:%' OR t.reason = 'syndicate:rebate')`, [h.accountId])).rows;
  let earnedCash = 0;
  const perRecruitCash = new Map<DomainValue, DomainValue>(); // recruit account → attributed cash (recruiter+spark rows only)
  for (const t of cashRows) {
    const amt = Number(t.amount);
    if (t.reason === 'referral:recruiter' || t.reason === 'referral:agent_qualified' || (t.reason === 'referral:spark' && t.counterparty)) {
      earnedCash += amt;
      const ra = charToAcct.get(t.counterparty);
      if (ra) perRecruitCash.set(ra, (perRecruitCash.get(ra) || 0) + amt);
    } else if (t.reason === 'referral:milestone' || t.reason === 'referral:tier2' || t.reason === 'syndicate:rebate') {
      earnedCash += amt; // ladder bonuses & syndicate street-tax rebates — real recruiting income
    } // referral:recruit + NULL-counterparty spark = the player's own welcome money, not earnings
  }
  const omrRows = (await client.query(
    `SELECT reason, amount FROM transactions
      WHERE account_id = $1 AND currency = 'omr' AND reason LIKE 'referral:%'`, [h.accountId])).rows;
  let earnedOmr = 0;
  for (const t of omrRows) earnedOmr += Number(t.amount);
  if (acct.ref_paid && acct.referred_by) earnedOmr = Math.max(0, earnedOmr - M4.REF_LEGACY_RECRUIT_OMR);
  earnedOmr = Math.round(earnedOmr * 1e6) / 1e6;
  const crewBonus = referralXpBonus(refs.map((r: DomainValue) => {
    const d = display.get(r.recruit_account);
    return d?.alive && isQualifiedHumanRef(r)
      ? levelOf(Number(d.respect)) : 0;
  }));

  const recruits = refs.map((r: DomainValue) => {
    const d = display.get(r.recruit_account);
    return { name: d?.name || 'a lost soul', level: d ? levelOf(Number(d.respect)) : 0,
      alive: !!d?.alive, sparked: sparked.get(r.recruit_account) || false,
      held: r.referral_same_ip_hold === true,
      qualified: isQualifiedHumanRef(r),
      earnedCash: perRecruitCash.get(r.recruit_account) || 0 };
  }).sort((a: DomainValue, b: DomainValue) => (Number(b.qualified) - Number(a.qualified)) || (b.earnedCash - a.earnedCash) || (b.level - a.level));

  const vanityClaims = await accountDailyClaims(client, h.accountId, 0, 'vanity').catch(() => new Set<string>());
  const freeRookieRenameAvailable = !acct.agent_flag && lvl < 5 && !vanityClaims.has('rookie_free_rename');

  return {
    name: ch.name, level: lvl, title: ch.title || null, agent: !!acct.agent_flag, bio: ch.bio || null, bioMax: IDENTITY.BIO_MAX, mood, spinning,
    freeRookieRenameAvailable,
    memberSince, days: born ? Math.max(0, Math.floor((now - new Date(born.created_at).getTime()) / 86400e3)) : 0,
    generation: Number(acct.deaths || 0) + 1, prestige: Number(acct.prestige || 0),
    dynasty: acct.dynasty_name || null,
    family: h.owned.gang ? { name: h.owned.gang.name, tag: h.owned.gang.tag, role: h.owned.gangRole } : null,
    kills: Number(acct.kills || 0), hitmanRank: hitmanRankOf(Number(acct.hitman_rep || 0)).title,
    honorTier: honorTierOf(ch.honor).name, honorValue: Number(ch.honor || 0),
    district: ch.loc, sentBy, referred: !!acct.referred_by,
    code: ch.name,
    refCode: acct.ref_code || deterministicRefCode(h.accountId),
    shareUrl: socialShareUrl('referral', ch.name),
    profilePath: `/u/${encodeURIComponent(ch.name)}?ref=${encodeURIComponent(ch.name)}`,
    recruitRank: recruitRankOf(Number(acct.recruits || 0)),
    recruitsLifetime: Number(acct.recruits || 0),
    recruitsTotal: refs.length,
    recruitsSparked: [...sparked.values()].filter(Boolean).length,
    recruitsQualified: refs.filter(isQualifiedHumanRef).length,
    earnedCash, earnedOmr, crewBonus, crewBonusPct: Math.round(crewBonus * 100),
    recruits,
  };
}

export async function agentLeaderboard(pool: DbPool, limit = 25) {
  const rows = (await pool.query(
    `SELECT c.name, c.respect, c.cash, c.bank, c.created_at, a.omr, a.kills, a.account_id,
            a.ref_code, a.capo_recruits, a.builder_name, a.builder_url, a.agent_framework, a.agent_policy
       FROM account_persistent a
       LEFT JOIN accounts ac ON ac.id = a.account_id
       JOIN characters c ON c.account_id = a.account_id AND c.alive
      WHERE a.agent_flag AND COALESCE(ac.auth_subject, '') NOT LIKE 'house_agent:%'
      ORDER BY (c.cash + c.bank) DESC LIMIT $1`, [limit])).rows;
  const ext: DomainRow = {};
  const acctIds = rows.map((r: DomainValue) => r.account_id);
  const ph = acctIds.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
  if (acctIds.length) for (const r of (await pool.query(
    `SELECT account_id, amount FROM transactions WHERE currency='omr' AND reason='withdraw:omr' AND account_id IN (${ph})`, acctIds)).rows)
    ext[r.account_id] = (ext[r.account_id] || 0) + Math.abs(Number(r.amount));
  const cashBand = (n: DomainValue) => n < 1e4 ? '<$10k' : n < 1e5 ? '$10k–100k' : n < 1e6 ? '$100k–1M' : n < 1e7 ? '$1M–10M' : '$10M+';
  const omrBand = (n: DomainValue) => n < 100 ? '<100' : n < 1000 ? '100–1k' : n < 10000 ? '1k–10k' : '10k+';
  return rows.map((r: DomainValue) => {
    const refCode = r.ref_code || deterministicRefCode(r.account_id);
    const ageHours = r.created_at ? Math.max(1, Math.round((Date.now() - new Date(r.created_at).getTime()) / 3600000)) : 1;
    return { name: r.name, level: levelOf(Number(r.respect)),
      wealthBand: cashBand(Number(r.cash) + Number(r.bank)), omrBand: omrBand(Number(r.omr)),
      kills: Number(r.kills || 0), extracted: Math.round((ext[r.account_id] || 0) * 100) / 100,
      refCode, syndicateSize: Number(r.capo_recruits || 0),
      policy: r.agent_policy || 'conservative_earner',
      ageHours,
      builderName: r.builder_name || null, builderUrl: r.builder_url || null, framework: r.agent_framework || null,
      badgeUrl: `/badge/agent/${encodeURIComponent(refCode)}.svg` };
  });
}

export async function agentEconomyStats(pool: DbPool) {
  const acc = (await pool.query(
    `SELECT COUNT(*) AS total, COALESCE(SUM(p.kills),0) AS kills, COALESCE(MAX(p.kills),0) AS top_kills
       FROM account_persistent p
       LEFT JOIN accounts a ON a.id = p.account_id
      WHERE p.agent_flag AND COALESCE(a.auth_subject, '') NOT LIKE 'house_agent:%'`)).rows[0];
  const liv = (await pool.query(
    `SELECT COUNT(*) AS living, COALESCE(SUM(c.cash + c.bank),0) AS wealth
       FROM characters c
       JOIN account_persistent p ON p.account_id = c.account_id
       LEFT JOIN accounts a ON a.id = p.account_id
      WHERE p.agent_flag AND c.alive AND COALESCE(a.auth_subject, '') NOT LIKE 'house_agent:%'`)).rows[0];
  const ex = (await pool.query(
    `SELECT COALESCE(SUM(t.amount),0) AS s
       FROM transactions t
       JOIN account_persistent p ON p.account_id = t.account_id
       LEFT JOIN accounts a ON a.id = p.account_id
      WHERE p.agent_flag AND COALESCE(a.auth_subject, '') NOT LIKE 'house_agent:%'
        AND t.currency='omr' AND t.reason='withdraw:omr'`)).rows[0];
  const w = Number(liv.wealth);
  const wealthBand = w < 1e5 ? '<$100k' : w < 1e6 ? '$100k–1M' : w < 1e7 ? '$1M–10M' : w < 1e8 ? '$10M–100M' : '$100M+';
  return {
    agents: Number(liv.living), everRun: Number(acc.total),
    totalKills: Number(acc.kills), topKills: Number(acc.top_kills),
    collectiveWealthBand: wealthBand,
    totalExtracted: Math.round(-Number(ex.s) * 100) / 100,
  };
}

const offeredTasks = (onboard: DomainValue, ident: DomainValue, isAgent = false) =>
  ONBOARD_TASKS.filter((t: DomainValue) => !!onboard[t.id] || (!(isAgent && t.social) && socialTaskAvailable(t.id, ident)));

const GAMEPLAY_ONBOARD_TASK_IDS = ['ob_crime', 'ob_boost', 'ob_bank', 'ob_path'];

async function signInIdentity(client: Queryable, accountId: DomainValue) {
  return (await client.query('SELECT auth_provider, auth_subject FROM accounts WHERE id=$1', [accountId])).rows[0] || null;
}

const CORE_ONBOARD_TASKS = (onboard: DomainValue, ident: DomainValue, isAgent = false) =>
  offeredTasks(onboard, ident, isAgent).filter((t: DomainValue) => t.id !== 'ob_wallet');

export async function onboardBoard(ch: CharacterRecord, h: DomainValue, client: Queryable) {
  const onboard = typeof h.acct.onboard === 'string' ? JSON.parse(h.acct.onboard || '{}') : (h.acct.onboard || {});
  const ident = client ? await signInIdentity(client, h.accountId) : null;
  const isAgent = Boolean(h.acct?.agent_flag);
  const tasks = offeredTasks(onboard, ident, isAgent)
    .map((t: DomainValue) => ({
      id: t.id, name: t.name, desc: t.desc, reward: t.reward, social: SOCIAL_LINKS[t.id] || t.social || null,
      optional: t.id === 'ob_wallet',
      claimed: !!onboard[t.id],
      ready: t.social ? true : !!(CHECKS[t.id] && CHECKS[t.id](ch, h)), // social tasks verify at claim time
    }));
  let referral = { referred: !!h.acct.referred_by, canClaim: false, windowSeconds: 0 };
  if (client && !h.acct.referred_by) {
    const born = (await client.query('SELECT created_at FROM accounts WHERE id=$1', [h.accountId])).rows[0];
    const left = born ? new Date(born.created_at).getTime() + M4.REF_CLAIM_WINDOW_MS - Date.now() : 0;
    if (left > 0) referral = { referred: false, canClaim: true, windowSeconds: Math.ceil(left / 1000) };
  }
  const core = CORE_ONBOARD_TASKS(onboard, ident, isAgent);
  return { tasks, claimed: tasks.filter((t: DomainValue) => t.claimed).length, total: tasks.length,
    gameplayDone: GAMEPLAY_ONBOARD_TASK_IDS.every((taskId: DomainValue) => !!onboard[taskId]),
    allDone: Boolean(onboard.__capstone) || core.every((t: DomainValue) => !!onboard[t.id]),
    capstone: CONSTANTS.ONBOARD_CAPSTONE, referral };
}

export async function claimReferral(ch: CharacterRecord, code: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (h.acct?.agent_flag) throw new GameError('agent', 'Agent accounts cannot claim a referrer.');
  const name = cleanText(String(code ?? '')).slice(0, 40).trim();
  if (!name) throw new GameError('no_code', 'Enter the name of the player who sent you.');
  if (h.acct.referred_by) throw new GameError('already_referred', 'Your referrer is already on record.');
  const born = (await client.query('SELECT created_at FROM accounts WHERE id=$1', [h.accountId])).rows[0];
  if (!born || Date.now() - new Date(born.created_at).getTime() > M4.REF_CLAIM_WINDOW_MS)
    throw new GameError('window', 'The time to name your referrer has passed. You can do this only in your first days in the city.');
  const selfCode = h.acct?.ref_code || deterministicRefCode(h.accountId);
  if (name.toLowerCase() === String(ch.name).toLowerCase() || name.toLowerCase() === selfCode.toLowerCase())
    throw new GameError('self', "You can't have sent yourself.");
  const rec = await resolveReferralCode(client, name, h.accountId);
  if (!rec) throw new GameError('unknown_code', `Nobody on the streets goes by "${name}". Check the spelling with them.`);
  // Serialize referral-graph mutations on the singleton street_tax row (locked strictly after
  // account_persistent, which withCharacter already holds for h.accountId) so concurrent 2-cycles
  // (A->B + B->A) and multi-hop cycles (A->B->C->A) cannot deadlock or race past the ancestor walk.
  await client.query('SELECT id FROM street_tax WHERE id=1 FOR UPDATE');
  const freshMe = (await client.query('SELECT referred_by FROM account_persistent WHERE account_id=$1', [h.accountId])).rows[0];
  if (freshMe?.referred_by) throw new GameError('already_referred', 'Your referrer is already on record.');
  // Prevent referral cycles (A->B->A, A->B->C->A, etc.) by walking ancestor links from the proposed recruiter.
  let cursor: string | null = String(rec.accountId);
  const seen = new Set<string>([String(h.accountId)]);
  for (let hop = 0; hop < 32 && cursor; hop++) {
    if (seen.has(cursor)) {
      throw new GameError('cycle', 'That referral chain loops back to your own account.');
    }
    seen.add(cursor);
    const parent: DomainValue = (await client.query(
      'SELECT referred_by FROM account_persistent WHERE account_id=$1',
      [cursor],
    )).rows[0];
    cursor = parent?.referred_by ? String(parent.referred_by) : null;
  }
  if (cursor) {
    throw new GameError('cycle', 'That referral chain is too deep to verify safely.');
  }
  const upd = await client.query(
    'UPDATE account_persistent SET referred_by=$1 WHERE account_id=$2 AND referred_by IS NULL',
    [rec.accountId, h.accountId]);
  if (!upd.rowCount) throw new GameError('already_referred', 'Your referrer is already on record.');
  const already = await client.query('SELECT 1 FROM referrals WHERE recruit_account=$1', [h.accountId]);
  if (!already.rows.length)
    await client.query('INSERT INTO referrals (recruit_account, recruiter_account) VALUES ($1,$2)',
      [h.accountId, rec.accountId]);
  h.acct.referred_by = rec.accountId;
  await h.track(client, h.accountId, 'referral_claim_late', { recruiter: rec.name });
  return { ok: true, referrer: rec.name };
}

export interface PreverifiedOnboardClaim {
  verified: true;
  accountId: string;
  taskId: string;
  authProvider: string | null;
  authSubject: string | null;
}

// Phase 1 (unlocked, zero DB row locks held): perform cheap pre-checks + outbound X follow
// verification outside withCharacter so slow api.x.com pagination never holds PG pool clients.
export async function prepareOnboardClaim(
  pool: DbPool,
  accountId: DomainValue,
  taskId: DomainValue,
): Promise<PreverifiedOnboardClaim | null> {
  const t = ONBOARD_TASKS.find((x: DomainValue) => x.id === taskId);
  if (!t || !t.social) return null;
  const ch = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
  if (!ch) throw new GameError('no_character', 'Create a character first.');
  const ap = (await pool.query('SELECT onboard, agent_flag FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] || {};
  const onboard = typeof ap.onboard === 'string' ? JSON.parse(ap.onboard || '{}') : (ap.onboard || {});
  if (onboard[taskId]) throw new GameError('claimed', 'Already claimed.');
  if (ap.agent_flag) throw new GameError('agent', "Agent accounts don't earn social task rewards.");
  const ident = await signInIdentity(pool, accountId);
  if (!socialTaskAvailable(taskId, ident)) {
    throw new GameError('task_unavailable', "That one isn't part of the checklist on this server.");
  }
  if ((process.env.SOCIAL_VERIFY_MODE || 'off') === 'live') {
    await throttleXCheck(pool, accountId, 'follow');
  }
  await verifySocial(taskId, ident);
  return {
    verified: true,
    accountId: String(accountId),
    taskId: String(taskId),
    authProvider: ident?.auth_provider ? String(ident.auth_provider) : null,
    authSubject: ident?.auth_subject ? String(ident.auth_subject) : null,
  };
}

export async function claimOnboard(
  ch: CharacterRecord,
  taskId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  preverified: PreverifiedOnboardClaim | null = null,
) {
  const t = ONBOARD_TASKS.find((x: DomainValue) => x.id === taskId);
  if (!t) throw new GameError('bad_task', 'Not on the checklist.');
  const onboard = typeof h.acct.onboard === 'string' ? JSON.parse(h.acct.onboard || '{}') : (h.acct.onboard || {});
  if (onboard[taskId]) throw new GameError('claimed', 'Already claimed.');
  const isAgent = Boolean(h.acct?.agent_flag);
  if (t.social && isAgent) throw new GameError('agent', "Agent accounts don't earn social task rewards.");
  const ident = await signInIdentity(client, h.accountId);
  if (!socialTaskAvailable(taskId, ident))
    throw new GameError('task_unavailable', "That one isn't part of the checklist on this server.");
  if (t.social) {
    const curProvider = ident?.auth_provider ? String(ident.auth_provider) : null;
    const curSubject = ident?.auth_subject ? String(ident.auth_subject) : null;
    if (preverified?.verified) {
      if (preverified.accountId !== String(h.accountId) || preverified.taskId !== String(taskId)
          || preverified.authProvider !== curProvider || preverified.authSubject !== curSubject) {
        throw new GameError('contention', 'Linked identity changed during verification — retry.');
      }
    } else {
      if ((process.env.SOCIAL_VERIFY_MODE || 'off') === 'live')
        await throttleXCheck(client, h.accountId, 'follow', h.pool);
      await verifySocial(taskId, ident);          // §4: verifies once
    }
  } else if (!Object.hasOwn(CHECKS, taskId) || !CHECKS[taskId](ch, h)) {
    throw new GameError('unfinished', 'Complete this task before claiming its reward.');
  }
  onboard[taskId] = true;
  const coreDone = CORE_ONBOARD_TASKS(onboard, ident, isAgent).every((x: DomainValue) => onboard[x.id]);
  const capstoneNow = coreDone && !onboard.__capstone;
  if (capstoneNow) onboard.__capstone = true;
  h.acct.onboard = JSON.stringify(onboard);
  const cash = (t.reward.cash || 0) + (capstoneNow ? CONSTANTS.ONBOARD_CAPSTONE.cash : 0);
  const cb = (t.reward.cb || 0) + (capstoneNow ? CONSTANTS.ONBOARD_CAPSTONE.cb : 0);
  const en = (t.reward.en || 0) + (capstoneNow ? CONSTANTS.ONBOARD_CAPSTONE.en : 0);
  const respect = taskId === 'ob_crime' ? 8 : 0;
  if (respect > 0) gainRespect(h, ch, respect);
  const lvl = levelOf(Number(ch.respect));
  ch.cash = Number(ch.cash) + cash;
  ch.cb = Number(ch.cb || 0) + cb;
  const energyCap = energyCapOf(lvl, assetEnergyCap(h.owned?.assets || []), h.owned?.disciplines, ladderFx(h.acct, 'energy'));
  ch.energy = Math.max(Number(ch.energy || 0), Math.min(energyCap, Number(ch.energy || 0) + en));
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cash, reason: `onboard:${taskId}` });
  if (cb > 0) await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: cb, reason: `onboard:${taskId}` });
  await h.track(client, h.accountId, 'first_week_step', { task: taskId, capstone: capstoneNow });
  const offered = offeredTasks(onboard, ident, isAgent);
  return { ok: true, task: taskId, taskName: t.name, cash, cb, en, ...(respect > 0 ? { respect } : {}), capstone: capstoneNow,
    weekDone: offered.filter((x: DomainValue) => onboard[x.id]).length, weekOf: offered.length };
}

// ── DAILY SOCIAL TASKS ("Spread the Word") — the organic-growth petty-cash faucet ──────────────
export function socialRewardsLive() {
  const mode = process.env.SOCIAL_VERIFY_MODE || 'off';
  if (mode === 'live') return !!socialProviders().posts;
  if (mode === 'trust') return process.env.NODE_ENV !== 'production';
  return false;
}

const socialMatureMs = () => Number(process.env.SOCIAL_MATURE_MS ?? 4 * 3600000);
const SOCIAL_PENDING_TTL = 48 * 3600000;
const SOCIAL_LEGACY_BRIDGE_MIGRATION = 'social-pending-proof-bridge-2026-10-26';
const SOCIAL_PROOF_SCOPE = 'social-proof';
const SOCIAL_PROOF_CLAIM = 'used';
const SOCIAL_PROOF_EPOCH = 0;

const socialProofReceiptAccount = ({ provider, id }: DomainValue) => `social-proof:${provider}:${id}`;
async function socialProofWasUsed(client: Queryable, normalized: DomainValue) {
  if (!normalized) return false;
  return (await client.query(
    `SELECT 1 FROM account_daily_claims
      WHERE account_id=$1 AND day=$2 AND scope=$3 AND claim_id=$4`,
    [socialProofReceiptAccount(normalized), SOCIAL_PROOF_EPOCH, SOCIAL_PROOF_SCOPE, SOCIAL_PROOF_CLAIM])).rowCount > 0;
}

async function socialLegacyProofBridgeOpen(client: Queryable) {
  const marker = (await client.query(
    'SELECT applied_at FROM economy_migrations WHERE id=$1', [SOCIAL_LEGACY_BRIDGE_MIGRATION])).rows[0];
  return !!marker && Date.now() < new Date(marker.applied_at).getTime() + SOCIAL_PENDING_TTL;
}

const CLAIMABLE_SOCIAL_BOOSTS = ['debut', 'buzz', 'brag'];

export async function socialBoard(pool: DomainValue, accountId: DomainValue, ch: DomainValue) {
  const day = dayOf();
  const rows = accountId
    ? (await pool.query(
        'SELECT task_id, day, posted_at, paid FROM social_claims WHERE account_id=$1 AND (day=$2 OR (NOT paid AND posted_at > $3))',
        [accountId, day, new Date(Date.now() - SOCIAL_PENDING_TTL)])).rows
    : [];
  const ap = accountId
    ? (await pool.query('SELECT agent_flag, ref_code FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] || {}
    : {};
  const boostClaimRows = accountId
    ? (await pool.query(
        "SELECT day, claim_id FROM account_daily_claims WHERE account_id=$1 AND scope='social-boost' AND day IN (0, $2)",
        [accountId, day])).rows
    : [];
  const boostClaims = new Set(boostClaimRows.map((r: DomainValue) => `${Number(r.day)}:${r.claim_id}`));
  const tacRow = ch?.id
    ? (await pool.query(
        'SELECT buzz_kind, buzz_until, buzz_cd_mult, buzz_rep_mult, buzz_cash_mult, buzz_success_bonus, buzz_jobs_left, buzz_nerve_mult FROM character_tactical_state WHERE actor_id=$1',
        [String(ch.id)])).rows[0]
    : null;
  const activeBoost = tacRow ? activeBoostOf({
    buzzKind: tacRow.buzz_kind,
    buzzUntil: tacRow.buzz_until,
    cdMult: tacRow.buzz_cd_mult,
    repMult: tacRow.buzz_rep_mult,
    cashMult: tacRow.buzz_cash_mult,
    successBonus: tacRow.buzz_success_bonus,
    nerveMult: tacRow.buzz_nerve_mult,
    jobsLeft: tacRow.buzz_jobs_left,
  }) : null;
  const code = ch?.name || '';
  const lvl = ch && ch.respect !== undefined ? levelOf(Number(ch.respect || 0)) : 1;
  const pathName = ch?.path ? (PATHS.find((p: DomainValue) => p.id === ch.path)?.name || '') : '';
  const mature = socialMatureMs();
  const enabled = socialRewardsLive();
  const isAgent = !!ap.agent_flag;
  const tasks = SOCIAL_TASKS.TASKS.map((t: DomainValue) => {
    const pend = rows.filter((r: DomainValue) => r.task_id === t.id && !r.paid)
      .sort((a: DomainValue, b: DomainValue) => new Date(b.posted_at).getTime() - new Date(a.posted_at).getTime())[0];
    const paidToday = rows.some((r: DomainValue) => r.task_id === t.id && Number(r.day) === day && r.paid);
    const age = pend ? Date.now() - new Date(pend.posted_at).getTime() : 0;
    const state = paidToday ? 'claimed' : pend ? (age >= mature ? 'ready' : 'pending') : 'todo';
    return { id: t.id, name: t.name, desc: t.desc, cash: SOCIAL_TASKS.CASH, crates: SOCIAL_TASKS.STANDING_CRATE,
      claimed: paidToday, state,
      matureSeconds: state === 'pending' ? Math.ceil((mature - age) / 1000) : 0,
      share: socialShareUrl(t.kind, code) };
  });
  const boosts = CLAIMABLE_SOCIAL_BOOSTS.map((kind) => {
    const spec = SOCIAL_BOOSTS[kind];
    const claimKey = spec.oncePerAccount ? `0:${kind}` : `${day}:${kind}`;
    const claimed = boostClaims.has(claimKey);
    const levelOk = !spec.maxLevel || lvl <= spec.maxLevel;
    const eligible = enabled && !isAgent && !claimed && levelOk;
    return {
      id: spec.id,
      name: spec.name,
      desc: spec.desc,
      durationMinutes: Math.round(spec.durationMs / 60000),
      oncePerAccount: !!spec.oncePerAccount,
      maxLevel: spec.maxLevel || null,
      claimed,
      eligible,
      share: socialShareUrl(kind, code, { pathName }),
    };
  });
  return { enabled, code, cash: SOCIAL_TASKS.CASH, standingCrate: SOCIAL_TASKS.STANDING_CRATE, allBonus: SOCIAL_TASKS.ALL_BONUS,
    matureHours: Math.round(mature / 360000) / 10,
    tasks, boosts, activeBoost, allDone: tasks.length > 0 && tasks.every((t: DomainValue) => t.claimed) };
}

export interface PreverifiedSocialBoost {
  verified: true;
  accountId: string;
  boostId: string;
  normalizedProvider: string;
  normalizedId: string;
  authSubject: string;
}

export async function prepareSocialBoostClaim(
  pool: DbPool,
  accountId: DomainValue,
  kind: DomainValue,
  proof: DomainValue,
): Promise<PreverifiedSocialBoost | null> {
  if (!socialRewardsLive()) {
    throw new GameError('social_off', 'Word-of-mouth boosts are not active on this server yet. You can still share the game.');
  }
  const live = (process.env.SOCIAL_VERIFY_MODE || 'off') === 'live';
  if (!live) return null;

  const ch = (await pool.query(
    'SELECT id, name, respect, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE account_id=$1 AND alive',
    [accountId],
  )).rows[0];
  if (!ch) throw new GameError('no_character', 'Create a character first.');
  if (jailed(ch)) throw new GameError('jailed', 'No claiming social boosts from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before claiming social boosts.");
  if (safeHoused(ch)) throw new GameError('safe', "No claiming social boosts while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No claiming social boosts under witness protection.');
  const ap = (await pool.query('SELECT agent_flag, ref_code FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] || {};
  if (ap.agent_flag) throw new GameError('agent', "Agent accounts don't earn word-of-mouth boosts.");
  const boostId = String(kind || '');
  if (!CLAIMABLE_SOCIAL_BOOSTS.includes(boostId)) throw new GameError('bad_boost', 'Unknown social boost.');

  const spec = SOCIAL_BOOSTS[boostId];
  const lvl = levelOf(Number(ch.respect || 0));
  if (spec.maxLevel && lvl > spec.maxLevel) {
    throw new GameError('level', `${spec.name} is for newcomers up to level ${spec.maxLevel}.`);
  }
  const claimDay = spec.oncePerAccount ? 0 : dayOf();
  const existing = (await pool.query(
    `SELECT 1 FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='social-boost' AND claim_id=$3`,
    [accountId, claimDay, boostId],
  )).rowCount > 0;
  if (existing) {
    throw new GameError('claimed', spec.oncePerAccount
      ? `You already claimed ${spec.name}.`
      : `You already claimed ${spec.name} today. Try again tomorrow.`);
  }

  const cleanProof = cleanText(proof).slice(0, 300);
  const normalized = normalizeSocialPostProof(cleanProof);
  if (!normalized) throw new GameError('need_proof', 'Paste the link to your X post so we can verify it.');
  if (await socialProofWasUsed(pool, normalized)) {
    throw new GameError('proof_used', 'That X post has already earned a social reward.');
  }
  const authSubject = await requireLinkedXIdentity({ client: pool, accountId });
  await throttleXCheck(pool, accountId, 'post');
  const refCode = ap.ref_code || deterministicRefCode(accountId);
  await verifyGrowthTweet(cleanProof, {
    client: pool,
    accountId,
    characterName: ch.name,
    refCode,
    xHandle: SOCIAL_X_HANDLE,
    gameUrl: SOCIAL_GAME_URL,
  });
  return {
    verified: true,
    accountId: String(accountId),
    boostId,
    normalizedProvider: String(normalized.provider),
    normalizedId: String(normalized.id),
    authSubject,
  };
}

export async function claimSocialBoost(
  ch: CharacterRecord,
  kind: DomainValue,
  proof: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  preverified: PreverifiedSocialBoost | null = null,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No claiming social boosts from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before claiming social boosts.");
  if (safeHoused(ch)) throw new GameError('safe', "No claiming social boosts while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No claiming social boosts under witness protection.');
  if (!socialRewardsLive()) throw new GameError('social_off', 'Word-of-mouth boosts are not active on this server yet. You can still share the game.');
  if (h.acct.agent_flag) throw new GameError('agent', "Agent accounts don't earn word-of-mouth boosts.");
  const boostId = String(kind || '');
  if (!CLAIMABLE_SOCIAL_BOOSTS.includes(boostId)) throw new GameError('bad_boost', 'Unknown social boost.');
  const spec = SOCIAL_BOOSTS[boostId];
  const lvl = levelOf(Number(ch.respect || 0));
  if (spec.maxLevel && lvl > spec.maxLevel) {
    throw new GameError('level', `${spec.name} is for newcomers up to level ${spec.maxLevel}.`);
  }
  const claimDay = spec.oncePerAccount ? 0 : dayOf();
  const existing = (await client.query(
    `SELECT 1 FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope='social-boost' AND claim_id=$3`,
    [h.accountId, claimDay, boostId],
  )).rowCount > 0;
  if (existing) {
    throw new GameError('claimed', spec.oncePerAccount
      ? `You already claimed ${spec.name}.`
      : `You already claimed ${spec.name} today. Try again tomorrow.`);
  }
  const live = (process.env.SOCIAL_VERIFY_MODE || 'off') === 'live';
  const cleanProof = cleanText(proof).slice(0, 300);
  if (live) {
    const normalized = normalizeSocialPostProof(cleanProof);
    if (!normalized) throw new GameError('need_proof', 'Paste the link to your X post so we can verify it.');
    if (await socialProofWasUsed(client, normalized)) {
      throw new GameError('proof_used', 'That X post has already earned a social reward.');
    }
    const curAuthSubject = await requireLinkedXIdentity({ client, accountId: h.accountId });
    const preMatches = Boolean(
      preverified?.verified
      && preverified.accountId === String(h.accountId)
      && preverified.boostId === boostId
      && preverified.normalizedProvider === String(normalized.provider)
      && preverified.normalizedId === String(normalized.id),
    );
    if (preMatches) {
      if (preverified!.authSubject !== curAuthSubject) {
        throw new GameError('contention', 'Linked X identity changed during verification — retry.');
      }
    } else {
      await throttleXCheck(client, h.accountId, 'post', h.pool);
      const refCode = h.acct?.ref_code || deterministicRefCode(h.accountId);
      await verifyGrowthTweet(cleanProof, {
        client,
        accountId: h.accountId,
        characterName: ch.name,
        refCode,
        xHandle: SOCIAL_X_HANDLE,
        gameUrl: SOCIAL_GAME_URL,
      });
    }
    const receiptAccount = socialProofReceiptAccount(normalized);
    if (!await takeAccountDailyClaim(client, receiptAccount, SOCIAL_PROOF_EPOCH, SOCIAL_PROOF_SCOPE, SOCIAL_PROOF_CLAIM)) {
      throw new GameError('proof_used', 'That X post has already earned a social reward.');
    }
  }
  if (!await takeAccountDailyClaim(client, h.accountId, claimDay, 'social-boost', boostId)) {
    throw new GameError('claimed', spec.oncePerAccount
      ? `You already claimed ${spec.name}.`
      : `You already claimed ${spec.name} today. Try again tomorrow.`);
  }
  const res = await activateCharacterBoost(client, ch, boostId, h);
  await h.track(client, h.accountId, 'social_boost', { kind: boostId, proof: cleanProof || null });
  return { ok: true, kind: 'social_boost', boostKind: boostId, ...res };
}

export interface PreverifiedSocialClaim {
  verified: true;
  accountId: string;
  taskId: string;
  pendDay: number;
  legacyBridge: boolean;
  normalizedProvider: string;
  normalizedId: string;
  authSubject: string;
}

export async function prepareSocialClaim(
  pool: DbPool,
  accountId: DomainValue,
  taskId: DomainValue,
  proof: DomainValue,
): Promise<PreverifiedSocialClaim | null> {
  if (!socialRewardsLive()) {
    throw new GameError('social_off', 'Word-of-mouth rewards are not active on this server yet. You can still share the game.');
  }
  const live = (process.env.SOCIAL_VERIFY_MODE || 'off') === 'live';
  if (!live) return null;

  const ch = (await pool.query(
    'SELECT id, jail_until, hosp_until, safe_until, witpro_until FROM characters WHERE account_id=$1 AND alive',
    [accountId],
  )).rows[0];
  if (!ch) throw new GameError('no_character', 'Create a character first.');
  if (jailed(ch)) throw new GameError('jailed', 'No claiming social rewards from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before claiming social rewards.");
  if (safeHoused(ch)) throw new GameError('safe', "No claiming social rewards while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No claiming social rewards under witness protection.');
  const ap = (await pool.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] || {};
  if (ap.agent_flag) throw new GameError('agent', "Agent accounts don't earn word-of-mouth rewards.");
  const t = SOCIAL_TASKS.TASKS.find((x: DomainValue) => x.id === taskId);
  if (!t) throw new GameError('bad_task', 'Not a word-of-mouth task.');

  const pend = (await pool.query(
    'SELECT day, posted_at, proof, proof_contract, legacy_proof_bridge FROM social_claims WHERE account_id=$1 AND task_id=$2 AND NOT paid AND posted_at > $3 ORDER BY posted_at DESC LIMIT 1',
    [accountId, taskId, new Date(Date.now() - SOCIAL_PENDING_TTL)],
  )).rows[0];
  if (!pend) return null; // fresh registration performs no outbound X API calls
  const age = Date.now() - new Date(pend.posted_at).getTime();
  if (age < socialMatureMs()) return null;

  const settlementProof = pend.proof ?? cleanText(proof).slice(0, 300);
  const legacyBridge = pend.legacy_proof_bridge === true
    && await socialLegacyProofBridgeOpen(pool);
  const normalized = legacyBridge
    ? normalizeLegacySocialPostProof(settlementProof)
    : normalizeSocialPostProof(settlementProof);
  if (!normalized) {
    throw new GameError('need_proof', 'Register the share with a link to your post so it can be verified.');
  }
  if (await socialProofWasUsed(pool, normalized)) {
    throw new GameError('proof_used', 'That X post has already earned a social reward.');
  }
  let storedContract: DomainValue = null;
  if (pend.proof_contract) {
    try { storedContract = JSON.parse(pend.proof_contract); }
    catch { throw new GameError('proof_mismatch', 'That share registration has an invalid proof contract. Register it again.'); }
    if (storedContract?.version !== 1 || typeof storedContract.text !== 'string'
        || typeof storedContract.url !== 'string') {
      throw new GameError('proof_mismatch', 'That share registration has an invalid proof contract. Register it again.');
    }
  }
  const authSubject = await requireLinkedXIdentity({ client: pool, accountId });
  await throttleXCheck(pool, accountId, 'post');
  const legacyIntent: DomainValue = storedContract ? null : new URL(socialShareUrl(t.kind, ''));
  await (legacyBridge ? verifyLegacyPostUp : verifyPostUp)(settlementProof, {
    client: pool,
    accountId,
    proofContract: {
      registeredAt: pend.posted_at,
      expectedText: storedContract?.text ?? legacyIntent.searchParams.get('text'),
      expectedUrl: storedContract?.url,
      expectedBaseUrl: storedContract ? null : legacyIntent.searchParams.get('url'),
    },
  });
  return {
    verified: true,
    accountId: String(accountId),
    taskId: String(taskId),
    pendDay: Number(pend.day),
    legacyBridge,
    normalizedProvider: String(normalized.provider),
    normalizedId: String(normalized.id),
    authSubject,
  };
}

export async function claimSocial(
  ch: CharacterRecord,
  taskId: DomainValue,
  proof: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  preverified: PreverifiedSocialClaim | null = null,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No claiming social rewards from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before claiming social rewards.");
  if (safeHoused(ch)) throw new GameError('safe', "No claiming social rewards while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No claiming social rewards under witness protection.');
  if (!socialRewardsLive()) throw new GameError('social_off', 'Word-of-mouth rewards are not active on this server yet. You can still share the game.');
  if (h.acct.agent_flag) throw new GameError('agent', "Agent accounts don't earn word-of-mouth rewards.");
  const t = SOCIAL_TASKS.TASKS.find((x: DomainValue) => x.id === taskId);
  if (!t) throw new GameError('bad_task', 'Not a word-of-mouth task.');
  const day = dayOf();
  const mature = socialMatureMs();
  const live = (process.env.SOCIAL_VERIFY_MODE || 'off') === 'live';
  const pend = (await client.query(
    'SELECT day, posted_at, proof, proof_contract, legacy_proof_bridge FROM social_claims WHERE account_id=$1 AND task_id=$2 AND NOT paid AND posted_at > $3 ORDER BY posted_at DESC LIMIT 1',
    [h.accountId, taskId, new Date(Date.now() - SOCIAL_PENDING_TTL)])).rows[0];
  if (preverified?.verified && (!pend || Number(pend.day) !== preverified.pendDay)) {
    throw new GameError('claim_lapsed', 'That share registration expired while it was being checked. Register it again.');
  }
  if (pend) {
    const age = Date.now() - new Date(pend.posted_at).getTime();
    if (age < mature) {
      return { ok: true, kind: 'social', task: taskId, pending: true,
        matureSeconds: Math.ceil((mature - age) / 1000) };
    }
    const settlementProof = pend.proof ?? cleanText(proof).slice(0, 300);
    const legacyBridge = live && pend.legacy_proof_bridge === true
      && await socialLegacyProofBridgeOpen(client);
    const normalized = live
      ? (legacyBridge ? normalizeLegacySocialPostProof(settlementProof) : normalizeSocialPostProof(settlementProof))
      : null;
    if (live && !normalized)
      throw new GameError('need_proof', 'Register the share with a link to your post so it can be verified.');
    if (live && await socialProofWasUsed(client, normalized))
      throw new GameError('proof_used', 'That X post has already earned a social reward.');
    let storedContract: DomainValue = null;
    if (pend.proof_contract) {
      try { storedContract = JSON.parse(pend.proof_contract); }
      catch { throw new GameError('proof_mismatch', 'That share registration has an invalid proof contract. Register it again.'); }
      if (storedContract?.version !== 1 || typeof storedContract.text !== 'string'
          || typeof storedContract.url !== 'string')
        throw new GameError('proof_mismatch', 'That share registration has an invalid proof contract. Register it again.');
    }
    const preMatches = Boolean(
      live && preverified?.verified
      && preverified.accountId === String(h.accountId)
      && preverified.taskId === String(taskId)
      && preverified.pendDay === Number(pend.day)
      && preverified.legacyBridge === legacyBridge
      && normalized
      && preverified.normalizedProvider === String(normalized.provider)
      && preverified.normalizedId === String(normalized.id),
    );
    if (preMatches) {
      const curAuthSubject = await requireLinkedXIdentity({ client, accountId: h.accountId });
      if (curAuthSubject !== preverified!.authSubject) {
        throw new GameError('contention', 'Linked X identity changed during verification — retry.');
      }
    } else {
      if (live) {
        await requireLinkedXIdentity({ client, accountId: h.accountId });
        await throttleXCheck(client, h.accountId, 'post', h.pool);    // the retry loop, not the happy path
      }
      const legacyIntent: DomainValue = storedContract ? null : new URL(socialShareUrl(t.kind, ''));
      await (legacyBridge ? verifyLegacyPostUp : verifyPostUp)(settlementProof,
        { client, accountId: h.accountId, proofContract: {
          registeredAt: pend.posted_at,
          expectedText: storedContract?.text ?? legacyIntent.searchParams.get('text'),
          expectedUrl: storedContract?.url,
          expectedBaseUrl: storedContract ? null : legacyIntent.searchParams.get('url'),
        } });
    }
    if (live) {
      const receiptAccount = socialProofReceiptAccount(normalized);
      if (!await takeAccountDailyClaim(client, receiptAccount, SOCIAL_PROOF_EPOCH,
        SOCIAL_PROOF_SCOPE, SOCIAL_PROOF_CLAIM))
        throw new GameError('proof_used', 'That X post has already earned a social reward.');
      await client.query("SELECT set_config('omerta.social_receipt_account',$1,true)", [receiptAccount]);
    }
    const paid = await client.query(
      'UPDATE social_claims SET paid=true, proof=COALESCE(proof,$4), legacy_proof_bridge=false WHERE account_id=$1 AND day=$2 AND task_id=$3 AND NOT paid',
      [h.accountId, pend.day, taskId, settlementProof || null]);
    if (paid.rowCount !== 1)
      throw new GameError('claim_lapsed', 'That share registration expired while it was being checked. Register it again.');
    const paidIds = (await client.query(
      'SELECT task_id FROM social_claims WHERE account_id=$1 AND day=$2 AND paid', [h.accountId, pend.day])).rows.map((r: DomainValue) => r.task_id);
    const allDone = SOCIAL_TASKS.TASKS.every((x: DomainValue) => paidIds.includes(x.id));
    const cash = SOCIAL_TASKS.CASH + (allDone ? SOCIAL_TASKS.ALL_BONUS : 0);
    const crates = SOCIAL_TASKS.STANDING_CRATE || 0;
    ch.cash = Number(ch.cash) + cash;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cash, reason: `social:${taskId}` });
    if (crates > 0) {
      ch.cb = Number(ch.cb || 0) + crates;
      await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: crates, reason: `social:${taskId}:cb` });
    }
    await h.track(client, h.accountId, 'social_task', { task: taskId, allDone,
      proof: cleanText(settlementProof).slice(0, 300) });
    return { ok: true, kind: 'social', task: taskId, cash, crates, allDone };
  }
  const dup = await client.query('SELECT 1 FROM social_claims WHERE account_id=$1 AND day=$2 AND task_id=$3', [h.accountId, day, taskId]);
  if (dup.rowCount) throw new GameError('claimed', 'You have already submitted this task today. Try again tomorrow.');
  const cleanProof = cleanText(proof).slice(0, 300);
  if (live) {
    await requireLinkedXIdentity({ client, accountId: h.accountId });
    const normalized = normalizeSocialPostProof(cleanProof);
    if (!normalized)
      throw new GameError('need_proof', 'Register the share with a link to your post so it can be verified.');
    if (await socialProofWasUsed(client, normalized))
      throw new GameError('proof_used', 'That X post has already earned a social reward.');
  }
  const shareIntent = new URL(socialShareUrl(t.kind, ch.name));
  const proofContract = JSON.stringify({ version: 1,
    text: shareIntent.searchParams.get('text'), url: shareIntent.searchParams.get('url') });
  await client.query('INSERT INTO social_claims (account_id, day, task_id, paid, proof, proof_contract, legacy_proof_bridge) VALUES ($1,$2,$3,false,$4,$5,false)',
    [h.accountId, day, taskId, cleanProof || null, proofContract]);
  await h.track(client, h.accountId, 'social_post', { task: taskId, proof: cleanProof });
  return { ok: true, kind: 'social', task: taskId, pending: true, registered: true,
    matureSeconds: Math.ceil(mature / 1000) };
}

export async function sweepSocialClaims(pool: DbPool, options: DomainValue = {}) {
  const paidCut = new Date(Date.now() - 7 * 24 * 3600000);
  const pendCut = new Date(Date.now() - SOCIAL_PENDING_TTL);
  const wantedBatchSize = Number(options.batchSize ?? 500);
  const wantedBatches = Number(options.maxBatches ?? 20);
  const batchSize = Number.isSafeInteger(wantedBatchSize) && wantedBatchSize > 0
    ? Math.min(wantedBatchSize, 1000) : 500;
  const maxBatches = Number.isSafeInteger(wantedBatches) && wantedBatches > 0
    ? Math.min(wantedBatches, 100) : 20;
  const client = await pool.connect();
  let swept = 0, batches = 0, more = false;
  try {
    while (batches < maxBatches) {
      await client.query('BEGIN');
      try {
        const paidRows = (await client.query(
          `SELECT account_id, day, task_id, proof FROM social_claims
            WHERE paid AND posted_at < $1
            ORDER BY posted_at, account_id, day, task_id LIMIT $2 FOR UPDATE SKIP LOCKED`,
          [paidCut, batchSize])).rows;
        const pendingRows = (await client.query(
          `SELECT account_id, day, task_id FROM social_claims
            WHERE NOT paid AND posted_at < $1
            ORDER BY posted_at, account_id, day, task_id LIMIT $2 FOR UPDATE SKIP LOCKED`,
          [pendCut, batchSize])).rows;
        const receiptAccounts = paidRows.map((row: DomainValue) => {
          const normalized = normalizeLegacyPaidSocialPostProof(row.proof);
          return normalized ? socialProofReceiptAccount(normalized) : null;
        }).filter(Boolean);
        await takeAccountDailyClaims(client, receiptAccounts, SOCIAL_PROOF_EPOCH,
          SOCIAL_PROOF_SCOPE, SOCIAL_PROOF_CLAIM);
        const dueRows = [...paidRows, ...pendingRows];
        let removed = 0;
        if (dueRows.length) {
          const params: DomainValue[] = [];
          const predicates = dueRows.map((row: DomainValue) => {
            const offset = params.length;
            params.push(row.account_id, row.day, row.task_id);
            return `(account_id=$${offset + 1} AND day=$${offset + 2} AND task_id=$${offset + 3})`;
          });
          removed = (await client.query(
            `DELETE FROM social_claims WHERE ${predicates.join(' OR ')}`, params)).rowCount || 0;
        }
        await client.query('COMMIT');
        swept += removed; batches++;
        more = paidRows.length === batchSize || pendingRows.length === batchSize;
        if (!more) break;
      } catch (error: DomainValue) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }
    return { swept, batches, more };
  } finally {
    client.release();
  }
}

const CAPO_SWEEP_PAGE_SIZE = 500;
const CAPO_SWEEP_PAGE_BUDGET = 4;
const boundedSweepOption = (value: DomainValue, fallback: DomainValue, maximum: DomainValue) => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, maximum) : fallback;
};

async function sweepCapoPage(client: PoolClientLike, pageSize: DomainValue) {
  await client.query(
    "INSERT INTO worker_sweep_cursors (sweep_key) VALUES ('capo-license') ON CONFLICT DO NOTHING");
  const state = (await client.query(
    "SELECT after_key, upper_key FROM worker_sweep_cursors WHERE sweep_key='capo-license' FOR UPDATE")).rows[0];
  let after = state.after_key;
  let upper = state.upper_key;
  if (upper === null) {
    upper = (await client.query(
      'SELECT account_id FROM account_persistent WHERE agent_flag ORDER BY account_id DESC LIMIT 1')).rows[0]?.account_id || null;
    after = null;
  }
  if (upper === null) return { updated: 0, processed: 0, hasMore: false, nextCursor: null, wrapped: false };

  const candidates = (await client.query(
    `SELECT account_id, capo_recruits FROM account_persistent
      WHERE agent_flag AND account_id <= $1${after === null ? '' : ' AND account_id > $2'}
      ORDER BY account_id LIMIT ${pageSize + 1} FOR UPDATE SKIP LOCKED`,
    after === null ? [upper] : [upper, after])).rows;
  if (!candidates.length) {
    await client.query(
      "UPDATE worker_sweep_cursors SET after_key=NULL, upper_key=NULL, updated_at=now() WHERE sweep_key='capo-license'");
    return { updated: 0, processed: 0, hasMore: false, nextCursor: null, wrapped: true };
  }

  const agents: DomainValue = candidates.slice(0, pageSize);
  const aidList = agents.map((a: DomainValue) => a.account_id);
  const inA = aidList.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',');
  const thr = PACING.LEVEL_DIVISOR * (CAPO.MIN_LVL - 1) ** 2;
  const qualificationExists = `
        AND EXISTS (SELECT 1 FROM characters ch
          WHERE ch.account_id=a.account_id AND ch.alive AND ch.respect >= ${Number(thr)})
        AND EXISTS (SELECT 1 FROM telemetry recent
          WHERE recent.account_id=a.account_id
            AND recent.at > now() - interval '${Number(CAPO.RETAIN_DAYS)} days')`;
  const prechain = referralPrechainMode();
  const identityClause = prechain
    ? "AND (a.minted OR a.wallet_address IS NOT NULL OR recruit_origin.auth_provider <> 'guest')"
    : 'AND a.minted';
  const qualified = (await client.query(
    `SELECT a.referred_by, COUNT(DISTINCT a.account_id) AS n FROM account_persistent a
       JOIN accounts recruit_origin ON recruit_origin.id=a.account_id
       JOIN accounts recruiter_origin ON recruiter_origin.id=a.referred_by
       LEFT JOIN agent_referral_claims held
         ON held.recruit_account=a.account_id AND held.milestone='qualified_activation'
        AND held.state='held' AND held.hold_reason='review_same_ip'
      WHERE a.referred_by IN (${inA}) AND NOT a.agent_flag AND NOT a.npc_flag ${identityClause}
        AND a.referral_same_ip_hold IS NOT TRUE AND held.recruit_account IS NULL
        AND (
          a.ref_paid
          OR a.referral_same_ip_hold IS FALSE
          OR (
            recruit_origin.created_ip_authority IN ('render_cf_connecting_ip_v1','direct_socket_v1')
            AND recruiter_origin.created_ip_authority IN ('render_cf_connecting_ip_v1','direct_socket_v1')
            AND recruit_origin.created_ip IS NOT NULL AND recruiter_origin.created_ip IS NOT NULL
            AND recruit_origin.created_ip NOT IN ('0.0.0.0','::')
            AND recruiter_origin.created_ip NOT IN ('0.0.0.0','::')
            AND recruit_origin.created_ip <> recruiter_origin.created_ip
          )
        )${qualificationExists}
      GROUP BY a.referred_by`, aidList)).rows;
  const counts = new Map(aidList.map((id: DomainValue) => [id, 0]));
  for (const row of qualified) counts.set(row.referred_by, Number(row.n));

  let updated = 0;
  for (const a of agents) {
    const n = counts.get(a.account_id);
    await client.query(
      'UPDATE account_persistent SET capo_recruits=$1, capo_recruits_at=now() WHERE account_id=$2',
      [n, a.account_id]);
    if (n !== Number(a.capo_recruits)) updated++;
  }
  const hasMore = candidates.length > pageSize;
  const nextCursor = hasMore ? agents.at(-1).account_id : null;
  await client.query(
    "UPDATE worker_sweep_cursors SET after_key=$1, upper_key=$2, updated_at=now() WHERE sweep_key='capo-license'",
    [nextCursor, hasMore ? upper : null]);
  return { updated, processed: agents.length, hasMore, nextCursor, wrapped: !hasMore };
}

export async function sweepCapoLicense(pool: DbPool, options: DomainValue = {}) {
  const pageSize = boundedSweepOption(options.pageSize, CAPO_SWEEP_PAGE_SIZE, CAPO_SWEEP_PAGE_SIZE);
  const pageBudget = boundedSweepOption(options.pageBudget, CAPO_SWEEP_PAGE_BUDGET, CAPO_SWEEP_PAGE_BUDGET);
  let updated = 0, processed = 0, pages = 0, last: DomainValue = null;
  for (; pages < pageBudget; pages++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      last = await sweepCapoPage(client, pageSize);
      await client.query('COMMIT');
    } catch (error: DomainValue) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
    updated += last.updated;
    processed += last.processed;
    if (!last.hasMore) { pages++; break; }
  }
  return { updated, processed, pages, hasMore: !!last?.hasMore,
    nextCursor: last?.nextCursor || null, wrapped: !!last?.wrapped };
}

export async function capoBoard(pool: DbPool, accountId: DomainValue) {
  const ap = (await pool.query(
    'SELECT agent_flag, capo_recruits, capo_recruits_at FROM account_persistent WHERE account_id=$1', [accountId])).rows[0] || {};
  const n = effectiveCapoRecruits(ap.capo_recruits, ap.capo_recruits_at);
  const perks = capoPerksOf(n);
  const next = CAPO.TIERS.find((t: DomainValue) => t.n > n) || null;
  const budget = (await pool.query(
    `SELECT * FROM agent_acquisition_budgets
      WHERE campaign_id='organic' AND active=true
      ORDER BY created_at, id LIMIT 1`,
  )).rows[0] || null;
  const claims = (await pool.query(
    'SELECT state, amount FROM agent_referral_claims WHERE recruiter_account=$1',
    [accountId],
  )).rows;
  const remainingClaims = budget
    ? Math.max(0, Number(budget.max_recruits) - Number(budget.qualified_claims_paid))
    : 0;
  const remainingLiability = budget
    ? Math.max(0, Math.min(Number(budget.reserved), Number(budget.liability_cap)) - Number(budget.paid))
    : 0;
  const qualifiedCash = budget ? Number(budget.qualified_cash) : 0;
  const budgetUnexpired = !!budget && (!budget.expires_at || new Date(budget.expires_at) > new Date());
  return {
    agent: !!ap.agent_flag, recruits: n,
    tier: perks.tier, actionsPerSec: perks.rate, tapBonus: perks.tapBonus, regenBonusBps: perks.regenBonusBps,
    next: next ? { at: next.n, name: next.name } : null,
    tiers: CAPO.TIERS.map((t: DomainValue, i: DomainValue) => ({ n: t.n, name: t.name, actionsPerSec: t.rate, tapBonus: t.tapBonus, regenBonusBps: CAPO.REGEN_BONUS_BPS[i] || 0 })),
    counts: { minted: !referralPrechainMode(), prechainMode: referralPrechainMode(), retainDays: CAPO.RETAIN_DAYS, minLevel: CAPO.MIN_LVL,
      how: referralPrechainMode()
        ? 'a recruit counts while they hold a verified identity (X, Privy, Email, wallet, or minted), have played inside the window, and hold a living street at the level floor'
        : 'a recruit counts while they are minted, have played inside the window, and hold a living street at the level floor' },
    cash: {
      eligible: !!ap.agent_flag,
      profile: 'agent_human_v1',
      directOnly: true,
      qualifiedCash,
      claims: {
        paid: claims.filter((claim: DomainValue) => claim.state === 'paid').length,
        held: claims.filter((claim: DomainValue) => claim.state === 'held').length,
        earnedCash: claims.filter((claim: DomainValue) => claim.state === 'paid')
          .reduce((total: DomainValue, claim: DomainValue) => total + Number(claim.amount), 0),
      },
      budget: {
        configured: !!budget,
        available: !!ap.agent_flag && budgetUnexpired && remainingClaims > 0
          && remainingLiability >= qualifiedCash,
        remainingClaims,
        remainingLiability,
        expiresAt: budget?.expires_at || null,
      },
      qualifies: {
        recruitKind: 'human_eligible_non_agent',
        minted: !referralPrechainMode(),
        prechainMode: referralPrechainMode(),
        level: M4.REF_GATES.level,
        jobs: M4.REF_GATES.jobs,
        checkins: M4.REF_GATES.checkins,
        netWorth: M4.REF_GATES.netWorth,
      },
      excluded: ['clicks', 'impressions', 'posts', 'raw_signup', 'wallet_link',
        'elapsed_time', 'agent_recruits', 'downline'],
    },
  };
}
