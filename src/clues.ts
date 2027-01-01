import type { AccountPersistentRecord, ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// CLUE SCROLLS (slate #4 — the RuneScape treasure trail; design
import { GameError, notify, bumpMastery, gainRespect } from './game.ts';
import { CLUES, clueRankOf, clueTierOf, cityHourOf , jailed, hospitalized, safeHoused, witproActive } from './rules.ts';
import { logCollect } from './collection.ts';
import { claimFirst } from './firsts.ts';
import { cluePuzzleOf, publicCluePuzzle } from './clue-puzzles.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { grantMaterial } from './items.ts';

const CLUE_HOT_LOOT_ODDS: Record<string, { chance: number; minTier: string | null }> = {
  easy: { chance: 0.20, minTier: null },
  medium: { chance: 0.30, minTier: null },
  hard: { chance: 0.45, minTier: 'uncommon' },
  elite: { chance: 0.75, minTier: 'rare' },
  master: { chance: 1.0, minTier: 'epic' },
};

const CLUE_RESPECT_BY_TIER: Record<string, number> = {
  easy: 8,
  medium: 15,
  hard: 35,
  elite: 80,
  master: 180,
};

const CLUE_STEEL_BY_TIER: Record<string, number> = {
  elite: 1,
  master: 2,
};

const CLUE_MATERIALS_BY_TIER: Readonly<Record<string, ReadonlyArray<{ templateId: string; qty: number }>>> = Object.freeze({
  hard: [{ templateId: 'mat:wire', qty: 1 }],
  elite: [{ templateId: 'mat:salvage_parts', qty: 1 }, { templateId: 'mat:wire', qty: 1 }],
  master: [{ templateId: 'material:hardened_steel', qty: 1 }, { templateId: 'mat:salvage_parts', qty: 1 }],
});

// ── the board: your scroll + the riddle + the legend ──
export async function clueBoard(pool: DomainValue, ch: CharacterRecord, acct: AccountPersistentRecord) {
  const s = (await pool.query('SELECT * FROM clue_scrolls WHERE character_id=$1', [ch.id])).rows[0];
  const caskets = Number(acct?.caskets || 0);
  const cdMs = ch.clue_at ? new Date(ch.clue_at).getTime() - Date.now() : 0;
  const relics = Number((await pool.query(
    "SELECT COUNT(*) n FROM collection_log WHERE account_id=$1 AND category='relics'", [ch.account_id])).rows[0]?.n || 0);
  let scroll: DomainValue = null;
  if (s) { const step: DomainValue = cluePuzzleOf(s.salt, Number(s.step)); const t = clueTierOf(s.tier);
    scroll = { step: Number(s.step), of: Number(s.steps), riddle: step.riddle, kind: step.kind,
      tier: t.id, tierName: t.name, casketBand: [t.casketMin, t.casketMax],
      ...(step.version === 2 ? { interaction: publicCluePuzzle(step) } : {}) }; }
  return {
    scroll,
    cooldownSeconds: Math.max(0, Math.ceil(cdMs / 1000)),
    digEnergy: CLUES.DIG_ENERGY,
    legend: { caskets, rank: clueRankOf(caskets).title, relics, relicsMax: CLUES.RELICS.length },
    ranks: CLUES.RANKS, tiers: CLUES.TIERS,
  };
}

// ── the dig — stand on the right ground (inside the window if timed), pay the shovel work ──
export async function dig(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  return attempt(ch, client, h, null);
}

export async function answer(ch: CharacterRecord, input: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'step') || !Object.hasOwn(input, 'answerId')
      || !Number.isSafeInteger(input.step) || input.step < 1 || input.step > 7
      || typeof input.answerId !== 'string' || !/^[a-f0-9]{20}$/.test(input.answerId)) {
    throw new GameError('bad_clue_answer', 'Choose one of the current clue’s supplied answers.');
  }
  return attempt(ch, client, h, input);
}

async function attempt(ch: CharacterRecord, client: PoolClientLike, h: ActionContext, input: DomainValue) {
  if (jailed(ch)) throw new GameError('jailed', 'No digging from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'No digging while you are off the grid — surface first.');
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const s = (await client.query('SELECT * FROM clue_scrolls WHERE character_id=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!s) throw new GameError('no_scroll', 'No scroll in hand — clues turn up on jobs.');
  const step: DomainValue = cluePuzzleOf(s.salt, Number(s.step));
  if (step.version === 2) {
    if (!input) throw new GameError('clue_answer_required', 'This trail needs a deduction. Read its observations and choose an answer.');
    if (input.step !== Number(s.step) || !step.choices.some((choice: DomainValue) => choice.id === input.answerId))
      throw new GameError('stale_clue_answer', 'The trail moved on. Refresh its current clue before answering.');
  } else if (input) throw new GameError('clue_dig_required', 'This older scroll is completed by digging in the right district.');
  if (Number(ch.energy) < CLUES.DIG_ENERGY) throw new GameError('energy', `Digging takes ${CLUES.DIG_ENERGY} energy.`);
  ch.energy = Number(ch.energy) - CLUES.DIG_ENERGY;   // the shovel is paid win or lose (pacing)
  if (ch.loc !== step.district)
    return { ok: false, cold: true, riddle: step.riddle, energy: CLUES.DIG_ENERGY, hint: 'Cold ground. Read it again — this is not the place.' };
  if (step.window) {
    const hr = cityHourOf().hour;
    if (hr < step.window.lo || hr > step.window.hi)
      return { ok: false, cold: true, riddle: step.riddle, energy: CLUES.DIG_ENERGY, hint: `Right ground, wrong hour — come ${step.window.text} (h${step.window.lo}–${step.window.hi}).` };
  }
  if (step.version === 2 && input.answerId !== step.answerId)
    return { ok: false, cold: true, riddle: step.riddle, energy: CLUES.DIG_ENERGY,
      hint: 'That deduction does not fit all of the observations. Read the evidence again.' };
  const done = Number(s.step) >= Number(s.steps);
  if (!done) {
    const next = Number(s.step) + 1;
    await client.query('UPDATE clue_scrolls SET step=$2 WHERE character_id=$1', [ch.id, next]);
    const nextPuzzle: DomainValue = cluePuzzleOf(s.salt, next);
    return { ok: true, step: next, of: Number(s.steps), riddle: nextPuzzle.riddle,
      ...(nextPuzzle.version === 2 ? { interaction: publicCluePuzzle(nextPuzzle) } : {}) };
  }
  const tier = clueTierOf(s.tier);
  const roll = Math.random();
  const hasRelicCurator = Boolean(h.owned?.curator100?.has?.('relics'));
  const hasGearCurator = Boolean(h.owned?.curator100?.has?.('gear'));
  const baseTake = Math.floor(tier.casketMin + roll * (tier.casketMax - tier.casketMin));
  const take = hasRelicCurator ? Math.floor(baseTake * 1.05) : baseTake;
  const baseRespect = CLUE_RESPECT_BY_TIER[String(tier.id)] || 8;
  const steelBonus = CLUE_STEEL_BY_TIER[String(tier.id)] || 0;
  ch.cash = Number(ch.cash) + take;
  const respectGain = gainRespect(h, ch, baseRespect);
  if (steelBonus > 0) ch.shipment = Number(ch.shipment || 0) + steelBonus;
  const matDrops = CLUE_MATERIALS_BY_TIER[String(tier.id)] || [];
  const materialsGained: Array<{ templateId: string; qty: number }> = [];
  if (matDrops.length && ch.account_id) {
    const owner = { scope: 'account' as const, id: String(ch.account_id) };
    for (const drop of matDrops) {
      await grantMaterial(client, owner, drop.templateId, drop.qty);
      materialsGained.push({ templateId: drop.templateId, qty: drop.qty });
    }
  }
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: take, reason: 'clue:casket' });
  await h.rngLog(client, ch.id, 'clue:casket', roll, `${tier.id} casket $${take}`);
  let relic: DomainValue = null;
  const relicP = process.env.CLUE_RELIC_P != null ? Number(process.env.CLUE_RELIC_P) : Math.min(1, tier.relicP + (hasGearCurator ? 0.03 : 0));
  const relicRoll = Math.random();
  if (relicRoll < relicP) {
    relic = CLUES.RELICS[Math.floor(Math.random() * CLUES.RELICS.length)];
    await logCollect(client, ch.account_id, 'relics', relic.id);
    await h.rngLog(client, ch.id, 'clue:relic', relicRoll, `relic ${relic.id}`);
  }
  await client.query('DELETE FROM clue_scrolls WHERE character_id=$1', [ch.id]);
  await client.query('UPDATE characters SET clue_at=$2 WHERE id=$1', [ch.id, new Date(Date.now() + CLUES.CLUE_CD_MS)]);
  ch.clue_at = new Date(Date.now() + CLUES.CLUE_CD_MS);
  await client.query('UPDATE account_persistent SET caskets = caskets + 1 WHERE account_id=$1', [ch.account_id]);
  await bumpMastery(client, h, ch, 'larceny', 'casket');
  if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'clue', 1);
  if (tier.id === CLUES.TIERS[CLUES.TIERS.length - 1].id) {
    await claimFirst(client, ch.account_id, 'clue:master', { name: ch.name });
  }
  let hotLootDrop: Record<string, unknown> | null = null;
  const hlSpec = CLUE_HOT_LOOT_ODDS[String(tier.id)] || CLUE_HOT_LOOT_ODDS.easy;
  await client.query('SAVEPOINT clue_hl');
  try {
    const hl = await rollActivityHotLoot(client, h, ch, {
      source: `clue_${tier.id}`,
      dropChance: hlSpec.chance,
      pityDelta: 1,
      minTier: hlSpec.minTier,
      isHuman: !h.acct?.agent_flag,
    });
    hotLootDrop = hl.drop;
    await client.query('RELEASE SAVEPOINT clue_hl');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT clue_hl').catch(() => {});
  }
  await h.track(client, ch.account_id, 'clue_casket', { take, tier: tier.id, steps: Number(s.steps), relic: relic?.id });
  const caskets = Number((await client.query(
    'SELECT caskets FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0]?.caskets || 0);
  return { ok: true, casket: true, take, respectGain, tier: tier.id, caskets, rank: clueRankOf(caskets).title,
    ...(steelBonus > 0 ? { steelBonus } : {}),
    ...(materialsGained.length ? { materialsGained } : {}),
    ...(relic ? { relic: { id: relic.id, name: relic.name } } : {}),
    ...(hotLootDrop ? { hotLootDrop } : {}) };
}

// ── the diggers' leaderboard (lifetime caskets — agents excluded, the status-board posture) ──
export async function clueLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT ap.account_id, ap.caskets, c.name, c.respect
       FROM account_persistent ap
       JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE ap.caskets > 0 AND NOT ap.agent_flag AND NOT c.is_npc
      ORDER BY ap.caskets DESC, c.name LIMIT 15`)).rows;
  const relicRows = (await pool.query("SELECT account_id, COUNT(*) n FROM collection_log WHERE category='relics' GROUP BY account_id")).rows;
  const relicsBy = Object.fromEntries(relicRows.map((r: DomainValue) => [r.account_id, Number(r.n)]));
  return { diggers: rows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: r.name,
    caskets: Number(r.caskets), rank: clueRankOf(r.caskets).title, relics: relicsBy[r.account_id] || 0 })) };
}
