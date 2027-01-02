import type { ActionContext, CharacterRecord, DbPool, DomainValue, OwnedState, PoolClientLike } from './types.ts';
// THE DUELING LADDER (slate #5 — the ranked ELO circuit; design
import crypto from 'crypto';
import { GameError, effectiveStat, gainRespect, notify, bumpMastery } from './game.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { assertNotColludingPair } from './casino.ts';
import { recordRival, revengeOwed } from './rivals.ts';
import { recordInfrastructureWarPoints, sleepWindowActive } from './social/shared.ts';
import { recordDeedBenefitEligibility } from './deedbenefits.ts';
import { wearItemDurability } from './items.ts';
import { DUELS, duelRankOf, duelDivisionOf, duelStyleOf, duelTitleRankOf, levelOf, dayOf, gunObjOf, gunConcealOf, pathFx, REGIMEN, disciplineLvlOf, jailed, inHole, hospitalized, safeHoused, witproActive, usd, coolLeft, coolWait } from './rules.ts';

const DUEL_STAKE_MAX = 500_000;

const DUEL_STYLE_CD_MS = 15 * 60 * 1000;
const styleCdMs = () => {
  if (process.env.DUEL_STYLE_CD_MS != null) return Math.max(0, Number(process.env.DUEL_STYLE_CD_MS));
  if (process.env.DUEL_CD_MS === '0') return 0;
  return DUEL_STYLE_CD_MS;
};

const rand = (lo: DomainValue, hi: DomainValue) => lo + Math.random() * (hi - lo);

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

export async function pickStyle(ch: CharacterRecord, styleId: DomainValue, client: PoolClientLike) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no stance drills in solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No changing dueling stance from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No changing dueling stance from a safehouse — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', 'No changing dueling stance under marshal protection.');
  const s = duelStyleOf(styleId);
  if (!s) throw new GameError('style', 'No such fighting style.');
  const cdMs = styleCdMs();
  if (ch.duel_style === s.id) {
    const rem = coolLeft(ch.duel_style_at);
    return { ok: true, style: s.id, name: s.name, ...(rem > 0 ? { cooldownSeconds: rem } : {}) };
  }
  if (cdMs > 0 && ch.duel_style) {
    const cool = coolLeft(ch.duel_style_at);
    if (cool) {
      throw new GameError('cooldown', `Your stance is set — switch fighting styles again in ${coolWait(cool)}.`, { cooldownSeconds: cool });
    }
  }
  const nextAt = cdMs > 0 ? new Date(Date.now() + cdMs) : null;
  await client.query('UPDATE characters SET duel_style=$2, duel_style_at=$3 WHERE id=$1', [ch.id, s.id, nextAt]);
  ch.duel_style = s.id;
  ch.duel_style_at = nextAt;
  return { ok: true, style: s.id, name: s.name, ...(cdMs > 0 ? { cooldownSeconds: Math.ceil(cdMs / 1000) } : {}) };
}

// ── list / unlist yourself on the circuit (consent-by-listing) ──
export async function listDuel(ch: CharacterRecord, limit: DomainValue, client: PoolClientLike) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no calls to the dueling circuit from solitary.");
  if (limit == null || limit === false) {
    await client.query('UPDATE characters SET duel_limit=NULL WHERE id=$1', [ch.id]);
    ch.duel_limit = null; // (red-team) mirror the direct-SQL write — the same response renders the view
    return { ok: true, listed: false };
  }
  if (jailed(ch)) throw new GameError('jailed', 'No listing on the dueling circuit from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to list on the dueling circuit.");
  if (safeHoused(ch)) throw new GameError('safe', 'No listing on the dueling circuit from a safehouse — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', 'No listing on the dueling circuit under marshal protection.');
  const cap = parseStrictInt(limit, 'amount', `List a whole-dollar stake cap of at least ${usd(DUELS.STAKE_MIN)}.`);
  if (cap < DUELS.STAKE_MIN)
    throw new GameError('amount', `List a stake cap of at least ${usd(DUELS.STAKE_MIN)}.`);
  if (cap > DUEL_STAKE_MAX) throw new GameError('amount', `Stake caps max out at ${usd(DUEL_STAKE_MAX)}.`);
  if (levelOf(Number(ch.respect)) < DUELS.MIN_LVL)
    throw new GameError('level', `The circuit takes duelists at level ${DUELS.MIN_LVL}.`);
  await client.query('UPDATE characters SET duel_limit=$2 WHERE id=$1', [ch.id, cap]);
  ch.duel_limit = cap; // (red-team) mirror the direct-SQL write
  return { ok: true, listed: true, limit: cap };
}

// ── the board: open duelists, available first then nearest rival (|elo diff|) ──
export async function duelBoard(pool: DomainValue, ch: CharacterRecord) {
  const viewerAcct = (await pool.query(
    'SELECT duel_titles, COALESCE(agent_flag, false) AS agent_flag FROM account_persistent WHERE account_id=$1',
    [ch.account_id],
  )).rows[0];
  const viewerIsAgent = Boolean(viewerAcct?.agent_flag);
  const rows = (await pool.query(
    `SELECT c.id, c.name, c.respect, c.duel_elo, c.duel_limit, c.duel_style,
            c.jail_until, c.hosp_until, c.safe_until, c.witpro_until, c.sleep_until, c.wanted_until,
            ap.rat, COALESCE(ap.agent_flag, false) AS is_agent, g.tag
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
       LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
      WHERE c.alive AND c.duel_limit IS NOT NULL AND COALESCE(ap.agent_flag, false) = $1`,
    [viewerIsAgent],
  )).rows;
  const mine = Number(ch.duel_elo || DUELS.ELO_START);
  const div = (e: DomainValue) => { const d = duelDivisionOf(e); return { name: d.name, tag: d.tag }; };
  const unavailableReasonOf = (r: Record<string, unknown>): string | null => {
    if (jailed(r)) return 'jailed';
    if (hospitalized(r)) return 'hosp';
    if (safeHoused(r)) return 'safe';
    if (witproActive(r)) return 'witpro';
    if (sleepWindowActive(r, { rat: r.rat })) return 'sleeping';
    return null;
  };
  const duelists = rows
    .map((r: DomainValue) => {
      const unavailableReason = unavailableReasonOf(r);
      return {
        id: r.id, name: r.name, level: levelOf(Number(r.respect)),
        elo: Number(r.duel_elo), rank: duelRankOf(r.duel_elo).title, division: div(Number(r.duel_elo)),
        style: r.id === ch.id ? (r.duel_style || null) : null,
        styleHidden: r.id !== ch.id && Boolean(r.duel_style),
        limit: Math.min(Number(r.duel_limit), DUEL_STAKE_MAX), tag: r.tag || null, me: r.id === ch.id,
        available: unavailableReason === null,
        unavailableReason,
      };
    })
    .sort((a: DomainValue, b: DomainValue) => (Number(b.available) - Number(a.available)) || (Math.abs(a.elo - mine) - Math.abs(b.elo - mine)));
  const champ = (await pool.query(
    `SELECT c.id, c.name, c.duel_elo
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.alive AND c.duel_limit IS NOT NULL AND COALESCE(ap.agent_flag, false) = $1
      ORDER BY c.duel_elo DESC, c.id ASC LIMIT 1`,
    [viewerIsAgent],
  )).rows[0];
  const titles = Number(viewerAcct?.duel_titles || 0);
  return { you: { elo: mine, rank: duelRankOf(mine).title, division: div(mine),
      style: ch.duel_style || null, titles, titleRank: duelTitleRankOf(titles)?.name || null,
      listed: ch.duel_limit != null, limit: ch.duel_limit != null ? Math.min(Number(ch.duel_limit), DUEL_STAKE_MAX) : null },
    belt: champ ? { name: champ.name, elo: Number(champ.duel_elo), mine: champ.id === ch.id } : null,
    stakeMin: DUELS.STAKE_MIN, stakeMax: DUEL_STAKE_MAX, rakeBps: DUELS.RAKE_BPS, minLevel: DUELS.MIN_LVL,
    styles: DUELS.STYLES, divisions: DUELS.DIVISIONS, ranks: DUELS.RANKS, duelists };
}

// ── the duel — one atomic two-party contest (withTwoCharacters holds both char+account locks) ──
export async function challenge(ch: CharacterRecord, opponent: DomainValue, amount: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainValue = {}) {
  if (jailed(ch)) throw new GameError('jailed', 'No duels from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to duel.");
  if (safeHoused(ch)) throw new GameError('safe', 'No dueling from a safehouse — a shield, not a bunker.');
  if (witproActive(ch)) throw new GameError('witpro', 'No dueling under marshal protection — break witpro first.');
  if (jailed(opponent) || hospitalized(opponent)) throw new GameError('unavailable', "They can't answer a challenge right now.");
  if (safeHoused(opponent)) throw new GameError('safe', "They've gone to ground — off the circuit for now.");
  if (sleepWindowActive(opponent, h.victimAcct)) throw new GameError('sleeping', "They're off the clock in their home block — off the circuit until they surface.");
  if (witproActive(opponent)) throw new GameError('witpro', "The marshals have them — they're off the circuit.");
  if (Boolean(h.acct?.agent_flag) !== Boolean(h.victimAcct?.agent_flag)) {
    throw new GameError('agent_market', 'Human and agent duelists compete on separate circuits.');
  }
  await assertNotColludingPair(client, ch, opponent as CharacterRecord, h, {
    family: 'No family matchups — spar off the books.',
    crew: 'No crew matchups — spar off the books.',
    spouse: 'Married spouses cannot duel on the ranked circuit.',
  });
  if (levelOf(Number(ch.respect)) < DUELS.MIN_LVL || levelOf(Number(opponent.respect)) < DUELS.MIN_LVL)
    throw new GameError('level', `The circuit takes duelists at level ${DUELS.MIN_LVL}.`);
  let cdMs = process.env.DUEL_CD_MS != null ? Number(process.env.DUEL_CD_MS) : DUELS.CHALLENGE_CD_MS;
  const duelCool = coolLeft(ch.duel_at);
  if (duelCool) throw new GameError('cooldown', `Catch your breath — the circuit takes ${coolWait(duelCool)} more between bouts.`, { cooldownSeconds: duelCool });
  const grudge = (await client.query(
    `SELECT winner_account FROM duels WHERE (account_a=$1 AND account_b=$2) OR (account_a=$2 AND account_b=$1)
      ORDER BY at DESC LIMIT 1`, [ch.account_id, opponent.account_id])).rows[0];
  const isGrudge = grudge && grudge.winner_account === opponent.account_id;
  if (isGrudge) cdMs = Math.floor(cdMs * DUELS.GRUDGE_CD_MULT);
  const rawLimit = opponent.duel_limit != null ? Math.floor(Number(opponent.duel_limit)) : 0;
  const limit = Math.min(rawLimit, DUEL_STAKE_MAX);
  if (!(limit > 0)) throw new GameError('not_listed', "They're not taking duels.");
  const amt = parseStrictInt(amount, 'amount', `The minimum stake is ${usd(DUELS.STAKE_MIN)}.`);
  if (amt < DUELS.STAKE_MIN) throw new GameError('amount', `The minimum stake is ${usd(DUELS.STAKE_MIN)}.`);
  if (amt > DUEL_STAKE_MAX) throw new GameError('amount', `The maximum duel stake is ${usd(DUEL_STAKE_MAX)}.`);
  if (amt > limit) throw new GameError('limit', `They take duels up to ${usd(limit)}.`);
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not enough pocket cash for the stake.');
  if (Number(opponent.cash) < amt) throw new GameError('their_cash', "They can't cover that stake right now.");

  if (opts?.style != null && String(opts.style).trim()) {
    const picked = duelStyleOf(opts.style);
    if (!picked) throw new GameError('style', 'No such fighting style.');
    if (ch.duel_style !== picked.id) {
      const cd = styleCdMs();
      if (cd > 0 && ch.duel_style) {
        const cool = coolLeft(ch.duel_style_at);
        if (cool) {
          throw new GameError('cooldown', `Your stance is set — switch fighting styles again in ${coolWait(cool)}.`, { cooldownSeconds: cool });
        }
      }
      const nextAt = cd > 0 ? new Date(Date.now() + cd) : null;
      await client.query('UPDATE characters SET duel_style=$2, duel_style_at=$3 WHERE id=$1', [ch.id, picked.id, nextAt]);
      ch.duel_style = picked.id;
      ch.duel_style_at = nextAt;
    }
  }

  const eff = (c: DomainValue, owned: OwnedState) => ['muscle', 'cunning', 'speed']
    .reduce((s: DomainValue, st: DomainValue) => s + effectiveStat(c, st, owned, { pvpScale: 0.5 }), 0);
  const gunEdge = (c: DomainValue) => c?.gun
    ? (Number(gunObjOf(c.gun)?.fp || 0) * 0.25 + Number(gunConcealOf(c.gun) || 0) * 0.5)
    : 0;
  const myStyle = duelStyleOf(ch.duel_style), theirStyle = duelStyleOf(opponent.duel_style);
  const myEdge = myStyle && theirStyle && myStyle.beats === theirStyle.id ? DUELS.STYLE_EDGE : 1;
  const theirEdge = myStyle && theirStyle && theirStyle.beats === myStyle.id ? DUELS.STYLE_EDGE : 1;
  const marks = (owned: OwnedState) => (disciplineLvlOf(Number(owned?.disciplines?.marksmanship || 0)) - 1) * REGIMEN.DUEL_ADD;
  let myCornermanKit = false;
  let theirCornermanKit = false;
  if (ch.account_id) {
    myCornermanKit = (await wearItemDurability(client, { scope: 'account', id: String(ch.account_id) }, 'item:cornerman_kit', 10)).worn
      || (await wearItemDurability(client, { scope: 'character', id: String(ch.id) }, 'item:cornerman_kit', 10)).worn;
  }
  if (opponent.account_id) {
    theirCornermanKit = (await wearItemDurability(client, { scope: 'account', id: String(opponent.account_id) }, 'item:cornerman_kit', 10)).worn
      || (await wearItemDurability(client, { scope: 'character', id: String(opponent.id) }, 'item:cornerman_kit', 10)).worn;
  }
  const myKitMult = myCornermanKit ? 1.03 : 1;
  const theirKitMult = theirCornermanKit ? 1.03 : 1;
  const challengerRevenge = await revengeOwed(client, ch.account_id, opponent.account_id);
  const defenderRevenge = await revengeOwed(client, opponent.account_id, ch.account_id);
  let mine: DomainValue, theirs: DomainValue;
  do {
    mine = (eff(ch, h.owned) + marks(h.owned) + gunEdge(ch) + rand(0, DUELS.VARIANCE)) * myEdge * myKitMult * pathFx(ch, 'contest');       // PATHS v2 — the Ring's edge /
    theirs = (eff(opponent, h.victimOwned) + marks(h.victimOwned) + gunEdge(opponent) + rand(0, DUELS.VARIANCE)) * theirEdge * theirKitMult * pathFx(opponent, 'contest'); // the Shadow's aversion
  } while (mine === theirs);
  const win = mine > theirs;
  const styleClash = myEdge > 1 ? 'you had the style edge' : theirEdge > 1 ? 'they had the style edge' : null;
  await h.rngLog(client, ch.id, 'duel', mine / (mine + theirs), `${win ? 'win' : 'loss'}${styleClash ? ' · ' + styleClash : ''}`);

  const rake = Math.ceil(amt * 2 * DUELS.RAKE_BPS / 10000);
  const winner = win ? ch : opponent, loser = win ? opponent : ch;
  loser.cash = Number(loser.cash) - amt;
  winner.cash = Number(winner.cash) + amt - rake;
  await h.ledger(client, { characterId: loser.id, currency: 'cash', amount: -amt, reason: 'duel:wager', counterparty: winner.id });
  await h.ledger(client, { characterId: winner.id, currency: 'cash', amount: amt - rake, reason: 'duel:wager', counterparty: loser.id });
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(rake / 2)]); // half → the buyback, half burns

  const [pa, pb] = [ch.account_id, opponent.account_id].sort();
  const day = dayOf();
  const prior = Number((await client.query(
    'SELECT COUNT(*) c FROM duels WHERE account_a=$1 AND account_b=$2 AND day=$3', [pa, pb, day])).rows[0].c);
  const kEff = DUELS.ELO_K / (1 + prior);
  const myElo = Number(ch.duel_elo || DUELS.ELO_START), theirElo = Number(opponent.duel_elo || DUELS.ELO_START);
  const winnerElo = win ? myElo : theirElo, loserElo = win ? theirElo : myElo;
  const expected = 1 / (1 + Math.pow(10, (loserElo - winnerElo) / 400));
  const vendettaSettled = Boolean((win && challengerRevenge) || (!win && defenderRevenge));
  const vendettaEloBonus = vendettaSettled && prior === 0 ? 4 : 0;
  const delta = Math.max(0, Math.round(kEff * (1 - expected))) + vendettaEloBonus;
  const winnerNew = winnerElo + delta;
  const loserNew = Math.max(DUELS.ELO_FLOOR, loserElo - Math.max(0, delta - vendettaEloBonus));
  await client.query('UPDATE characters SET duel_elo=$2 WHERE id=$1', [winner.id, winnerNew]);
  await client.query('UPDATE characters SET duel_elo=$2 WHERE id=$1', [loser.id, loserNew]);
  ch.duel_elo = win ? winnerNew : loserNew; opponent.duel_elo = win ? loserNew : winnerNew;
  await client.query('INSERT INTO duels (id, account_a, account_b, winner_account, day) VALUES ($1,$2,$3,$4,$5)',
    [crypto.randomUUID(), pa, pb, winner.account_id, day]);
  await client.query('UPDATE characters SET duel_at=$2 WHERE id=$1', [ch.id, new Date(Date.now() + cdMs)]);
  ch.duel_at = new Date(Date.now() + cdMs);
  await bumpMastery(client, win ? h : null, winner, 'wetwork', 'duel');
  let vendettaRepBonus = 0;
  if (vendettaSettled && prior === 0) {
    vendettaRepBonus = win ? gainRespect(h, ch, 15) : 15;
    if (!win) {
      opponent.respect = Number(opponent.respect || 0) + vendettaRepBonus;
      await client.query('UPDATE characters SET respect=$2 WHERE id=$1', [opponent.id, opponent.respect]);
      await recordDeedBenefitEligibility(client, { id: opponent.id, alive: true, respect: opponent.respect });
    }
  } else if (amt >= 5000 && !loser.is_npc) {
    await recordRival(client, loser.account_id, winner, 'duel', { stake: amt });
  }
  let warOpsPoints = 0;
  const winnerGangId = win ? h.owned?.gangId : h.victimOwned?.gangId;
  const loserGangId = win ? h.victimOwned?.gangId : h.owned?.gangId;
  if (winnerGangId && loserGangId && winnerGangId !== loserGangId && prior === 0) {
    await client.query('SAVEPOINT duel_war_pts');
    try {
      const scored = await recordInfrastructureWarPoints(client, winnerGangId, loserGangId, 8, winner.id);
      if (scored > 0) warOpsPoints = scored;
      await client.query('RELEASE SAVEPOINT duel_war_pts');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT duel_war_pts').catch(() => {});
    }
  }
  let rattled = false;
  if (winner.path === 'ring' && levelOf(Number(winner.respect)) >= 25 && !loser.is_npc) {
    rattled = true;
    const rattledUntil = new Date(Date.now() + 30 * 60 * 1000);
    await client.query(
      `INSERT INTO character_tactical_state (actor_id, rattled_until) VALUES ($1, $2)
       ON CONFLICT (actor_id) DO UPDATE SET rattled_until = EXCLUDED.rattled_until`,
      [loser.id, rattledUntil],
    );
  }
  if (prior === 0 && levelOf(Number(loser.respect)) >= DUELS.LEGEND_MIN_LVL)
    await client.query('UPDATE account_persistent SET duel_wins = duel_wins + 1 WHERE account_id=$1', [winner.account_id]);
  const loserApplied = loserNew - loserElo; // ≤ 0
  await notify(client, opponent.id, 'duel_result', { by: ch.name, win: !win, stake: amt,
    elo: Number(opponent.duel_elo), delta: win ? loserApplied : delta,
    ...(rattled ? { rattled: true } : {}) });
  await h.track(client, ch.account_id, 'duel', { win, stake: amt, kEff: Math.round(kEff) });
  let hotLootDrop: DomainValue = null;
  if (win && prior === 0 && levelOf(Number(loser.respect)) >= DUELS.MIN_LVL) {
    await client.query('SAVEPOINT duel_hl');
    try {
      const hl = await rollActivityHotLoot(client, h, ch, {
        source: 'duel',
        dropChance: 0.28,
        pityDelta: 1,
        isHuman: !h.acct?.agent_flag,
      });
      hotLootDrop = hl.drop;
      await client.query('RELEASE SAVEPOINT duel_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT duel_hl').catch(() => {});
    }
  }
  const stanceEdge = myEdge > 1 ? 'advantage' : theirEdge > 1 ? 'countered' : 'neutral';
  const breakdown = {
    myScore: Math.round(mine),
    theirScore: Math.round(theirs),
    myStyle: ch.duel_style || null,
    theirStyle: opponent.duel_style || null,
    stanceMult: myEdge > 1 ? myEdge : theirEdge > 1 ? +(1 / theirEdge).toFixed(3) : 1,
  };
  return { ok: true, win, stake: amt, rake, myScore: Math.round(mine), theirScore: Math.round(theirs),
    stanceEdge, breakdown, ...(rattled ? { rattled: true } : {}),
    ...(myCornermanKit ? { cornermanKitUsed: true } : {}),
    ...(vendettaSettled ? { vendettaSettled: true, vendettaRepBonus, vendettaEloBonus } : {}),
    ...(warOpsPoints > 0 ? { warOpsPoints } : {}),
    ...(hotLootDrop ? { hotLootDrop } : {}),
    elo: Number(ch.duel_elo), delta: win ? delta : loserApplied,
    rank: duelRankOf(ch.duel_elo).title, pairDuelsToday: prior + 1 };
}

// ── the ladder — top living duelists (agents excluded, the status-board posture) ──
export async function duelLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT c.name, c.respect, c.duel_elo, ap.duel_wins, ap.duel_titles
       FROM characters c
       JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.alive AND NOT ap.agent_flag AND NOT c.is_npc
      ORDER BY c.duel_elo DESC, c.name LIMIT 20`)).rows;
  const titled = (await pool.query(
    `SELECT c.name, ap.duel_titles FROM account_persistent ap
       JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE NOT ap.agent_flag AND NOT c.is_npc AND ap.duel_titles > 0
      ORDER BY ap.duel_titles DESC, c.name LIMIT 10`)).rows;
  return {
    ladder: rows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: r.name, level: levelOf(Number(r.respect)),
      elo: Number(r.duel_elo), rank: duelRankOf(r.duel_elo).title,
      division: duelDivisionOf(r.duel_elo).name, titles: Number(r.duel_titles || 0),
      lifetimeWins: Number(r.duel_wins || 0) })),
    champions: titled.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: r.name, titles: Number(r.duel_titles),
      rank: duelTitleRankOf(r.duel_titles)?.name || null })),
  };
}
